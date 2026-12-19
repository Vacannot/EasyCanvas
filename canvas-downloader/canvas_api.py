"""Small Canvas REST API client using only the Python standard library.

You sign in with an access token (Authorization: Bearer ...) or a browser Cookie header. Either one is
only ever sent to the Canvas host itself, never to the storage servers that downloads redirect to.
"""
import http.client
import json
import os
import re
import time
import urllib.error
import urllib.request
from email.utils import parsedate_to_datetime
from urllib.parse import urlencode, urljoin, urlparse

from canvas_util import long_path

_REDIRECTS = (301, 302, 303, 307, 308)
_RETRY = (429, 500, 502, 503, 504)
_NEXT = re.compile(r'<([^>]+)>\s*;\s*rel="next"')
_SIGNED_OUT = ("unauthenticated", "authorization required", "invalid access token", "expired access token")


class CanvasError(Exception):
    def __init__(self, status, url, detail=""):
        super().__init__(f"HTTP {status} for {url}" + (f": {detail}" if detail else ""))
        self.status = status
        self.url = url


class SignInError(Exception):
    """Canvas no longer accepts the token or cookie (wrong, expired, logged out). Stops the whole run."""


def cookie_jar(text):
    """Cookies from whatever the browser copied: 'a=1; b=2', 'Cookie: a=1; b=2' or {"Cookie": "a=1; b=2"}."""
    text = (text or "").strip().strip("\"'")
    if text.startswith(("{", "[")):
        try:
            text = _cookie_in_json(json.loads(text)) or text
        except ValueError:
            pass
    text = re.sub(r"^\s*cookie\s*:", "", text, flags=re.I)
    jar = {}
    for part in text.split(";"):
        name, sep, value = part.strip().partition("=")
        if sep and name:
            jar[name.strip()] = value.strip().strip('"')
    return jar


def _cookie_in_json(data):
    """The Cookie header's value inside JSON copied from browser dev tools, if any."""
    if isinstance(data, dict):
        if str(data.get("name", "")).lower() == "cookie" and isinstance(data.get("value"), str):
            return data["value"]
        for key, value in data.items():
            if str(key).lower() == "cookie" and isinstance(value, str):
                return value
        data = list(data.values())
    if isinstance(data, list):
        for item in data:
            found = _cookie_in_json(item)
            if found:
                return found
    return None


def _expired(attrs):
    """True if a Set-Cookie header's attributes delete the cookie."""
    for attr in attrs.split(";"):
        key, _, value = attr.strip().partition("=")
        try:
            if key.lower() == "max-age":
                return int(value) <= 0
            if key.lower() == "expires":
                return parsedate_to_datetime(value).timestamp() < time.time()
        except (TypeError, ValueError, OverflowError):
            pass
    return False


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # redirects are followed by hand, see _open_once
        return None


def _clean(url):
    return url.split("?")[0]  # never print download verifiers / signed query strings


def _parse(raw):
    text = raw.decode("utf-8", "replace")
    if text.startswith("while(1);"):  # Canvas adds this to JSON when you use a browser session
        text = text[9:]
    return json.loads(text) if text.strip() else None


def _detail(body):
    try:
        data = _parse(body.encode())
    except ValueError:
        return ""
    if isinstance(data, dict):
        errs = data.get("errors") or data.get("message") or data.get("status") or ""
        if isinstance(errs, list):
            errs = "; ".join(e.get("message", "") if isinstance(e, dict) else str(e) for e in errs)
        return str(errs)[:200]
    return ""


class Canvas:
    def __init__(self, base_url, token=None, cookie=None, timeout=60):
        self.base = base_url.rstrip("/")
        self.host = urlparse(self.base).netloc.lower()
        self.timeout = timeout
        self._token = token.strip() if token else None
        self._cookies = cookie_jar(cookie) if cookie else None
        self._opener = urllib.request.build_opener(_NoRedirect)

    def url(self, path):
        if path.startswith(("http://", "https://")):
            return path
        if path.startswith("/"):
            return self.base + path
        return f"{self.base}/api/v1/{path}"

    def _open_once(self, url, extra=None):
        start = url
        for _ in range(10):
            headers = {"User-Agent": "canvas-course-downloader/1.0", **(extra or {})}
            ours = urlparse(url).netloc.lower() == self.host  # the sign-in only ever goes to Canvas
            if ours and self._token:
                headers["Authorization"] = "Bearer " + self._token
            if ours and self._cookies:
                headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in self._cookies.items())
            try:
                resp = self._opener.open(urllib.request.Request(url, headers=headers), timeout=self.timeout)
            except urllib.error.HTTPError as e:
                resp = e
            if ours:
                self._take_cookies(resp)
            location = resp.headers.get("Location")
            if resp.getcode() in _REDIRECTS and location:
                resp.close()
                url = urljoin(url, location)
                target = urlparse(url)
                if target.netloc.lower() == self.host and target.path.startswith("/login"):
                    if self._cookies is not None:
                        raise SignInError("Canvas sent a request to its login page, so the browser login has expired")
                    raise CanvasError(401, _clean(start), "this link needs a browser login")
                continue
            return resp
        raise CanvasError("redirect loop", _clean(start))

    def _take_cookies(self, resp):
        """Keep the session cookie current, as a browser does (Canvas refreshes it while you use it)."""
        if self._cookies is None:
            return
        for header in resp.headers.get_all("Set-Cookie") or []:
            first, _, attrs = header.partition(";")
            name, sep, value = first.strip().partition("=")
            if not sep or not name:
                continue
            if not value or _expired(attrs):
                self._cookies.pop(name, None)
            else:
                self._cookies[name] = value

    def _open(self, url, extra=None):
        """GET with retries. Returns the open response for success, raises CanvasError otherwise."""
        for attempt in range(6):
            last = attempt == 5
            try:
                resp = self._open_once(url, extra)
            except (urllib.error.URLError, OSError) as e:
                if last:
                    raise CanvasError("network error", _clean(url), str(e)) from None
                time.sleep(2 ** attempt)
                continue
            code = resp.getcode()
            if code < 400:
                return resp
            body = resp.read(4000).decode("utf-8", "replace")
            final_host = urlparse(resp.geturl() or url).netloc.lower()
            resp.close()
            if code == 401 and final_host == self.host and any(s in body.lower() for s in _SIGNED_OUT):
                raise SignInError(f"Canvas no longer accepts the sign-in ({_detail(body) or 'HTTP 401'})")
            if not last and (code in _RETRY or (code == 403 and "rate limit" in body.lower())):
                time.sleep(min(60, 2 ** attempt + 1))
                continue
            raise CanvasError(code, _clean(url), _detail(body))

    def _fetch(self, url):
        """GET and read the whole answer. An answer that stalls or is cut off is asked for again."""
        for attempt in range(3):
            resp = self._open(url)
            try:
                with resp:
                    return resp.read(), resp.headers
            except (OSError, http.client.HTTPException) as e:
                if attempt == 2:
                    raise CanvasError("network error", _clean(url), f"the answer was cut off ({e})") from None
                time.sleep(2 ** attempt)

    def send(self, method, path, data=None, json_body=None):
        """A request that changes something in Canvas (POST, PUT or DELETE): sent once, never retried, and
        never redirected. data goes form-encoded, json_body as JSON (for nested answers). Only the study app
        uses it (joining and leaving groups, taking quizzes); everything else here only reads."""
        if method not in ("POST", "PUT", "DELETE"):
            raise ValueError(f"send() is for changes, not {method}")
        url = self.url(path)
        if urlparse(url).netloc.lower() != self.host:
            raise ValueError("changes are only ever sent to Canvas itself")
        headers = {"User-Agent": "canvas-course-downloader/1.0", "Accept": "application/json"}
        if self._token:
            headers["Authorization"] = "Bearer " + self._token
        if self._cookies:
            headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in self._cookies.items())
        if json_body is not None:
            body = json.dumps(json_body).encode()
            headers["Content-Type"] = "application/json"
        else:
            body = urlencode(data or {}, doseq=True).encode() if data is not None else None
            if body is not None:
                headers["Content-Type"] = "application/x-www-form-urlencoded"
        req = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            resp = self._opener.open(req, timeout=self.timeout)
        except urllib.error.HTTPError as e:
            resp = e
        except (urllib.error.URLError, OSError) as e:
            raise CanvasError("network error", _clean(url), str(e)) from None
        with resp:
            code, text = resp.getcode(), resp.read().decode("utf-8", "replace")
        if code == 401 and any(m in text.lower() for m in _SIGNED_OUT):
            raise SignInError(f"Canvas no longer accepts the sign-in ({_detail(text) or 'HTTP 401'})")
        if code >= 300:
            raise CanvasError(code, _clean(url), _detail(text))
        return _parse(text.encode()) if text.strip() else {}

    def upload_file(self, upload_url, params, filename, path, content_type="application/octet-stream"):
        """Step 2 of Canvas's file upload: a multipart POST of `params` (exactly as Canvas gave them) and then the
        file, to the upload address Canvas handed out. That address is often another server, so the token and
        cookies are NEVER sent here (Canvas's docs: the access token is not sent with this request), and a
        redirect is not followed: the caller confirms it (with the token, only on Canvas itself).
        Returns (status, Location header or None, parsed JSON answer or {}). Sent once, never retried."""
        if urlparse(upload_url).scheme != "https":
            raise ValueError("files are only uploaded over https")
        boundary = "----canvas-app-" + os.urandom(12).hex()

        def part(name, extra=""):
            return (f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"{extra}\r\n").encode()
        head = b"".join(part(k) + b"\r\n" + str(v).encode() + b"\r\n" for k, v in params.items())
        safe = filename.replace('"', "'").replace("\r", " ").replace("\n", " ")
        head += part("file", f'; filename="{safe}"') + f"Content-Type: {content_type}\r\n\r\n".encode()
        tail = f"\r\n--{boundary}--\r\n".encode()
        size = os.path.getsize(path)

        def body():  # the file is streamed, never read into memory whole
            yield head
            with open(path, "rb") as f:
                while True:
                    chunk = f.read(1 << 20)
                    if not chunk:
                        break
                    yield chunk
            yield tail
        headers = {"User-Agent": "canvas-course-downloader/1.0", "Accept": "application/json",
                   "Content-Type": f"multipart/form-data; boundary={boundary}",
                   "Content-Length": str(len(head) + size + len(tail))}
        req = urllib.request.Request(upload_url, data=body(), headers=headers, method="POST")
        try:
            resp = self._opener.open(req, timeout=max(self.timeout, 600))
        except urllib.error.HTTPError as e:
            resp = e
        except (urllib.error.URLError, OSError) as e:
            raise CanvasError("network error", _clean(upload_url), str(e)) from None
        with resp:
            code, text = resp.getcode(), resp.read().decode("utf-8", "replace")
            location = resp.headers.get("Location")
        if code >= 400:
            raise CanvasError(code, _clean(upload_url), _detail(text))
        try:
            parsed = _parse(text.encode()) if text.strip() else {}
        except ValueError:
            parsed = {}
        return code, (urljoin(upload_url, location) if location else None), parsed

    def get(self, path, params=None):
        url = self.url(path)
        if params:
            url += ("&" if "?" in url else "?") + urlencode(params, doseq=True)
        return _parse(self._fetch(url)[0])

    def get_all(self, path, params=None):
        """Every page of a list endpoint, combined."""
        params = dict(params or {})
        params.setdefault("per_page", 100)
        url = self.url(path)
        url += ("&" if "?" in url else "?") + urlencode(params, doseq=True)
        items = []
        while url:
            body, headers = self._fetch(url)
            data = _parse(body)
            link = headers.get("Link") or ""
            items.extend(data if isinstance(data, list) else [])
            m = _NEXT.search(link)
            url = m.group(1) if m else None
        return items

    def read_range(self, url, start, length):
        """Up to `length` bytes of a file from byte `start` (negative: that many bytes from the end), without
        fetching the rest. Returns (bytes, the file's total size or None). Raises CanvasError if the server
        won't send just a part (then nothing more than `length` bytes was read)."""
        rng = f"bytes={start}" if start < 0 else f"bytes={start}-{start + length - 1}"
        with self._open(self.url(url), {"Range": rng}) as resp:
            if resp.getcode() != 206:
                raise CanvasError(resp.getcode(), _clean(url), "the server sent the whole file instead of a part")
            data = resp.read(length + 1)[:length]
            total = (resp.headers.get("Content-Range") or "").rpartition("/")[2]
            return data, int(total) if total.isdigit() else None

    def download(self, url, dest, size=None):
        """Save url to dest. Skips files that already exist with the expected size (so re-runs resume)."""
        target = long_path(dest)
        if os.path.exists(target) and (size is None or os.path.getsize(target) == size):
            return "skipped"
        os.makedirs(os.path.dirname(target), exist_ok=True)
        part = target + ".part"
        with self._open(self.url(url)) as resp, open(part, "wb") as f:
            while True:
                chunk = resp.read(1 << 20)
                if not chunk:
                    break
                f.write(chunk)
        os.replace(part, target)
        return "downloaded"
