"""The local web server: who may talk to it, which addresses it answers, and how files are served.

Safety rules (see AGENTS.md): only Host 127.0.0.1/localhost; requests from other sites are refused; every
POST needs the header X-Canvas-App: 1; downloaded files are served so that nothing in them can run.
The API itself (what each /api/... address answers) is in app.py.
"""
import json
import logging
import mimetypes
import re
import shutil
import tempfile
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, unquote, urlparse

import export
import office
import settings
from files import FileError, view_kind

log = logging.getLogger("canvas-app")


def _int(query, name):
    value = query.get(name, [""])[0]
    return int(value) if value.isdigit() else None


MAX_BODY = 64 * 1024  # POST bodies are small JSON

# The page may load only its own scripts. Pictures may come from Canvas (equations) and https sites. Canvas
# content is shown in sandboxed frames made from srcdoc, which inherit this policy too.
PAGE_POLICY = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
               "img-src 'self' https: data:; frame-src 'self'; object-src 'none'; base-uri 'none'; "
               "form-action 'none'; frame-ancestors 'self'")

_FILE_ROUTE = re.compile(r"^/files/(\d+)/(view|image|zip/(\d+))$")


def make_handler(app):
    class Handler(BaseHTTPRequestHandler):
        server_version = "canvas-app"

        def log_message(self, fmt, *args):  # quiet: only errors are logged
            pass

        def _send(self, status, body, ctype="application/json; charset=utf-8", headers=None):
            data = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            for name, value in (headers or {}).items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(data)

        def _guard(self, allow_navigation=False):
            """Only this computer's own page may use the app: refuse other Host names (DNS rebinding), and
            requests that other web sites make the browser send (they're marked Sec-Fetch-Site: cross-site)."""
            if self.headers.get("Host", "") not in (f"127.0.0.1:{app.port}", f"localhost:{app.port}"):
                self._send(HTTPStatus.FORBIDDEN, {"error": "wrong host"})
                return False
            site = self.headers.get("Sec-Fetch-Site", "")
            navigating = self.headers.get("Sec-Fetch-Mode", "") == "navigate"
            if site == "cross-site" and not (allow_navigation and navigating):
                self._send(HTTPStatus.FORBIDDEN, {"error": "requests from other sites are refused"})
                return False
            return True

        def _api(self, routes, body=None):
            url = urlparse(self.path)
            handler = routes.get(url.path)
            if handler is None:
                # usually a page newer than the running app (updated without restarting it)
                self._send(HTTPStatus.NOT_FOUND, {"error": "The app doesn't know this request. If you've just "
                                                  "updated it, close the app and start it again."})
                return
            try:
                status, out = handler(app, parse_qs(url.query), body)
            except Exception as e:
                log.exception("%s failed", url.path)
                status, out = HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"{type(e).__name__}: {e}"}
            self._send(status, out)

        def do_GET(self):
            path = urlparse(self.path).path
            if path.startswith(("/api/", "/files/")):
                if not self._guard():
                    return
                if path == "/api/export":  # a zip, not JSON
                    self._export()
                elif path.startswith("/api/"):
                    self._api(app.GET)
                else:
                    self._file(path)
            else:
                if self._guard(allow_navigation=True):
                    self._static(path)

        def do_POST(self):
            if not self._guard():
                return
            # Other web sites can't set custom headers on requests to us, so this stops them from
            # making the app do things (cross-site request forgery).
            if self.headers.get("X-Canvas-App") != "1":
                self._send(HTTPStatus.FORBIDDEN, {"error": "missing X-Canvas-App header"})
                return
            length = int(self.headers.get("Content-Length") or 0)
            url = urlparse(self.path)
            if url.path == "/api/handin/file":  # a file to hand in: raw bytes, streamed to handin.py, not JSON
                name = unquote(self.headers.get("X-File-Name") or "")
                task_id = _int(parse_qs(url.query), "task_id")
                if task_id is None:
                    self._send(HTTPStatus.BAD_REQUEST, {"error": "need task_id"})
                    return
                try:
                    status, out = app.api_handin_file(task_id, name, self.rfile, length)
                except Exception as e:
                    log.exception("hand-in file failed")
                    status, out = HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"{type(e).__name__}: {e}"}
                if status != HTTPStatus.OK:
                    self.close_connection = True  # the rest of a refused file may still be on its way
                self._send(status, out)
                return
            if length > MAX_BODY:
                self._send(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": "request too large"})
                return
            body = None
            if length:
                try:
                    body = json.loads(self.rfile.read(length).decode("utf-8"))
                except (ValueError, UnicodeDecodeError):
                    self._send(HTTPStatus.BAD_REQUEST, {"error": "the request body must be JSON"})
                    return
            self._api(app.POST, body)

        def _export(self):
            """Your own things for the browser extension (export.py), as a download."""
            if not app.files:
                self._send(HTTPStatus.NOT_FOUND, b"Not found", "text/plain; charset=utf-8")
                return
            with tempfile.TemporaryFile() as f:
                export.write(app.cache, app.files, f)
                size = f.tell()
                f.seek(0)
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/zip")
                self.send_header("Content-Length", str(size))
                self.send_header("Content-Disposition", 'attachment; filename="easycanvas-export.zip"')
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                shutil.copyfileobj(f, self.wfile)

        def _file(self, path):
            m = _FILE_ROUTE.match(path)
            if not m or not app.files:
                self._send(HTTPStatus.NOT_FOUND, b"Not found", "text/plain; charset=utf-8")
                return
            file_id, what = int(m.group(1)), m.group(2)
            try:
                if what == "image":
                    course = _int(parse_qs(urlparse(self.path).query), "course")
                    found = app.files.picture(file_id, course)
                    if not found:
                        self._send(HTTPStatus.NOT_FOUND, b"No picture", "text/plain; charset=utf-8")
                        return
                    target, ctype = found
                    self._send(HTTPStatus.OK, target.read_bytes(), ctype,
                               {"Content-Security-Policy": "sandbox", "Cache-Control": "private, max-age=86400"})
                    return
                target = app.files.local_path(file_id)
            except (FileError, settings.CanvasError) as e:
                self._send(HTTPStatus.NOT_FOUND, str(e).encode("utf-8"), "text/plain; charset=utf-8")
                return
            except settings.SignInError:
                self._send(HTTPStatus.UNAUTHORIZED, b"Canvas did not accept your token.", "text/plain; charset=utf-8")
                return
            if not target:
                self._send(HTTPStatus.NOT_FOUND, b"This file isn't downloaded.", "text/plain; charset=utf-8")
                return
            if m.group(3) is not None:  # a file inside a downloaded zip
                try:
                    inner, data = office.zip_read(target, int(m.group(3)))
                except office.OfficeError as e:
                    self._send(HTTPStatus.NOT_FOUND, str(e).encode("utf-8"), "text/plain; charset=utf-8")
                    return
                self._serve(inner, data)
            else:
                self._serve(target.name.split("-", 1)[-1], target.read_bytes())

        def _serve(self, filename, data):
            """A downloaded file (or one from inside a zip), served so that nothing in it can run."""
            kind = view_kind(filename)
            name = quote(filename)
            if kind == "pdf":
                ctype, disposition, extra = "application/pdf", "inline", {}
            elif kind == "image":
                ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
                disposition, extra = "inline", {"Content-Security-Policy": "sandbox"}
            elif kind == "text":
                # shown as plain text, never as a web page: a teacher's .html or .svg can't run here
                ctype, disposition, extra = "text/plain; charset=utf-8", "inline", {"Content-Security-Policy": "sandbox"}
            else:
                ctype, disposition = "application/octet-stream", "attachment"
                extra = {"Content-Security-Policy": "sandbox"}
            extra["Content-Disposition"] = f"{disposition}; filename*=UTF-8''{name}"
            self._send(HTTPStatus.OK, data, ctype, extra)

        def _static(self, path):
            name = "index.html" if path in ("", "/") else path.lstrip("/")
            target = (settings.WEB_DIR / name).resolve()
            if settings.WEB_DIR.resolve() not in target.parents or not target.is_file():
                self._send(HTTPStatus.NOT_FOUND, b"Not found", "text/plain; charset=utf-8")
                return
            ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript",):
                ctype += "; charset=utf-8"
            headers = {"Content-Security-Policy": PAGE_POLICY} if ctype.startswith("text/html") else None
            self._send(HTTPStatus.OK, target.read_bytes(), ctype, headers)

    return Handler


class Server(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        """The page stopped waiting (a reload, or leaving the page during a slow AI answer): nothing went wrong,
        so no traceback for that. Anything else is printed as before."""
        import sys
        if isinstance(sys.exc_info()[1], (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)):
            return
        super().handle_error(request, client_address)


def make_server(app):
    server = Server(("127.0.0.1", app.port), make_handler(app))
    app.port = server.server_address[1]  # the real port, when asked for port 0 (any free port)
    return server
