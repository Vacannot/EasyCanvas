"""Canvas study app: a fast local view of your Canvas courses, in your browser.

    python app.py              start, sync once, and open the page
    python app.py --no-browser start without opening the browser
    python app.py --no-sync    start without syncing (use what's already cached)

The page is only reachable from this computer (127.0.0.1). Your Canvas token stays on this computer and is
only ever sent to Canvas.
"""
import argparse
import json
import logging
import mimetypes
import sys
import threading
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import settings
from cache import Cache
from sync import Syncer

log = logging.getLogger("canvas-app")


class App:
    def __init__(self, cache, syncer, port):
        self.cache, self.syncer, self.port = cache, syncer, port

    # each handler returns (status, JSON-able body)
    def api_status(self, query):
        return HTTPStatus.OK, {"sync": self.syncer.status(), "base_url": settings.BASE_URL}

    def api_courses(self, query):
        return HTTPStatus.OK, {"courses": self.cache.courses()}

    def api_tasks(self, query):
        course = query.get("course_id", [None])[0]
        if course is not None and not course.isdigit():
            return HTTPStatus.BAD_REQUEST, {"error": "course_id must be a number"}
        return HTTPStatus.OK, {"tasks": self.cache.tasks(int(course) if course else None)}

    def api_material(self, query):
        course = query.get("course_id", [""])[0]
        if not course.isdigit():
            return HTTPStatus.BAD_REQUEST, {"error": "course_id must be a number"}
        return HTTPStatus.OK, self.cache.material(int(course))

    def api_announcements(self, query):
        limit = query.get("limit", ["50"])[0]
        if not limit.isdigit():
            return HTTPStatus.BAD_REQUEST, {"error": "limit must be a number"}
        since = query.get("since", [None])[0]
        return HTTPStatus.OK, {"announcements": self.cache.announcements(since, min(int(limit), 500))}

    def api_sync(self, query):
        started = self.syncer.start()
        return HTTPStatus.ACCEPTED, {"started": started, "sync": self.syncer.status()}

    GET = {"/api/status": api_status, "/api/courses": api_courses, "/api/tasks": api_tasks,
           "/api/material": api_material, "/api/announcements": api_announcements}
    POST = {"/api/sync": api_sync}


def make_handler(app):
    class Handler(BaseHTTPRequestHandler):
        server_version = "canvas-app"

        def log_message(self, fmt, *args):  # quiet: only errors are logged
            pass

        def _send(self, status, body, ctype="application/json; charset=utf-8"):
            data = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(data)

        def _guard(self):
            """Only this computer's own page may use the app: refuse other Host names (DNS rebinding)."""
            if self.headers.get("Host", "") not in (f"127.0.0.1:{app.port}", f"localhost:{app.port}"):
                self._send(HTTPStatus.FORBIDDEN, {"error": "wrong host"})
                return False
            return True

        def _api(self, routes):
            url = urlparse(self.path)
            handler = routes.get(url.path)
            if handler is None:
                self._send(HTTPStatus.NOT_FOUND, {"error": "not found"})
                return
            try:
                status, body = handler(app, parse_qs(url.query))
            except Exception as e:
                log.exception("%s failed", url.path)
                status, body = HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"{type(e).__name__}: {e}"}
            self._send(status, body)

        def do_GET(self):
            if not self._guard():
                return
            path = urlparse(self.path).path
            if path.startswith("/api/"):
                self._api(app.GET)
            else:
                self._static(path)

        def do_POST(self):
            if not self._guard():
                return
            # Other web sites can't set custom headers on requests to us, so this stops them from
            # making the app do things (cross-site request forgery).
            if self.headers.get("X-Canvas-App") != "1":
                self._send(HTTPStatus.FORBIDDEN, {"error": "missing X-Canvas-App header"})
                return
            self._api(app.POST)

        def _static(self, path):
            name = "index.html" if path in ("", "/") else path.lstrip("/")
            target = (settings.WEB_DIR / name).resolve()
            if settings.WEB_DIR.resolve() not in target.parents or not target.is_file():
                self._send(HTTPStatus.NOT_FOUND, b"Not found", "text/plain; charset=utf-8")
                return
            ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript",):
                ctype += "; charset=utf-8"
            self._send(HTTPStatus.OK, target.read_bytes(), ctype)

    return Handler


def make_server(app):
    server = ThreadingHTTPServer(("127.0.0.1", app.port), make_handler(app))
    app.port = server.server_address[1]  # the real port, when asked for port 0 (any free port)
    return server


def main(argv=None):
    parser = argparse.ArgumentParser(description="Canvas study app")
    parser.add_argument("--port", type=int, default=settings.PORT)
    parser.add_argument("--no-browser", action="store_true", help="don't open the browser")
    parser.add_argument("--no-sync", action="store_true", help="don't sync on start")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.WARNING, format="%(levelname)s %(name)s: %(message)s")
    mimetypes.add_type("application/javascript", ".js")  # Windows' registry sometimes says text/plain

    cache = Cache(settings.DB_PATH)
    syncer = Syncer(cache, settings.canvas)
    app = App(cache, syncer, args.port)
    try:
        server = make_server(app)
    except OSError as e:
        sys.exit(f"Could not start on port {args.port} ({e}). Is the app already running? "
                 f"Otherwise try --port {args.port + 1}.")
    url = f"http://127.0.0.1:{args.port}/"
    print(f"Canvas study app: {url}  (Ctrl+C to stop)")
    if not args.no_sync:
        syncer.start()
    if not args.no_browser:
        threading.Timer(0.5, webbrowser.open, (url,)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
