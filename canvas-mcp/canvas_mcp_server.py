"""Read-only MCP server that lets Claude read your Chalmers Canvas courses.

Tools: list_courses, list_modules, list_pages, get_page, list_files, get_file_text, view_file, search_course,
list_assignments, get_assignment, list_quizzes, get_quiz, list_discussions, get_discussion, get_announcements,
get_syllabus.

get_file_text reads PDFs, Word, PowerPoint and Excel files, MATLAB live scripts and data files, zip archives and
plain text. view_file shows Claude a picture: a PDF page, a picture file, or a picture in a page or document.
Videos and sound recordings can't be read (Claude can't watch or listen); they are named with a link.
Assignments come with your own submission, grade and feedback; quizzes with your attempts and, once an attempt is
finished and Canvas shows results, its questions. Nothing ever starts a quiz attempt or posts anything.

Canvas access reuses the course downloader in ..\\canvas-downloader: its API client (canvas_api.Canvas:
Link-header pagination, retries when Canvas rate-limits or has server errors, the token only ever sent to
the Canvas host) and its token check. Only GET requests are possible: a guard on the HTTP opener refuses
anything else, so nothing can be submitted, posted, edited or deleted.

Token: the CANVAS_TOKEN environment variable if set, otherwise the file CANVAS_TOKEN_FILE (default
%USERPROFILE%\\.canvas_token, written by save_token.py). It is read on every call, so a new token works
without restarting Claude. It is never printed, logged or put in tool results.

Settings (environment variables, normally set in claude_desktop_config.json):
    CANVAS_BASE_URL        Canvas address (default https://canvas.chalmers.se)
    CANVAS_TOKEN_FILE      where the token is saved (default %USERPROFILE%\\.canvas_token)
    CANVAS_DOWNLOADER_DIR  the downloader's folder (default: ..\\canvas-downloader next to this file)
    CANVAS_MAX_FILE_MB     largest file get_file_text downloads (default 100)
"""
import contextlib
import contextvars
import email.header
import functools
import io
import json
import logging
import math
import os
import posixpath
import re
import struct
import sys
import tempfile
import threading
import time
import unicodedata
import urllib.error
import xml.etree.ElementTree as ET
import zipfile
import zlib
from collections import OrderedDict
from datetime import datetime, timedelta
from itertools import zip_longest
from pathlib import Path
from typing import Annotated, Optional
from urllib.parse import parse_qsl, quote, unquote, urlencode, urljoin, urlparse, urlunparse

HERE = Path(__file__).resolve().parent
DOWNLOADER_DIR = Path(os.environ.get("CANVAS_DOWNLOADER_DIR") or HERE.parent / "canvas-downloader")
sys.path.insert(0, str(DOWNLOADER_DIR))
try:
    from canvas_api import Canvas, CanvasError, SignInError  # the downloader's API client
    from canvas_download import _sign_in  # the downloader's check: access token or browser cookie?
    from canvas_util import FILE_ID, MEDIA_ATTACHMENT, MEDIA_OBJECT, PAGE_SLUG, fmt_date, looks_like_video, strip_tags
except ImportError as e:  # stderr only: stdout belongs to the MCP protocol
    sys.exit(f"canvas-mcp: could not load the Canvas downloader from {DOWNLOADER_DIR} ({e}). "
             "Set CANVAS_DOWNLOADER_DIR to the folder that holds canvas_api.py.")

import pymupdf
from bs4 import BeautifulSoup, Comment
from markdownify import MarkdownConverter
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.server.mcpserver.utilities.types import Image
from mcp.types import ToolAnnotations
from pydantic import Field
from striprtf.striprtf import rtf_to_text

pymupdf.set_messages(pylogging=True)  # MuPDF's messages go to logging (stderr), never to stdout: the MCP channel
pymupdf.TOOLS.mupdf_display_warnings(False)

BASE_URL = (os.environ.get("CANVAS_BASE_URL") or "https://canvas.chalmers.se").strip().rstrip("/")
HOST = urlparse(BASE_URL).netloc.lower()
TOKEN_FILE = Path(os.environ.get("CANVAS_TOKEN_FILE") or Path.home() / ".canvas_token").expanduser()
MAX_CHARS = 20_000  # default length of one result; longer pages and files continue with offset/start_page
MAX_CHARS_LIMIT = 100_000
MAX_FILE_MB = float(os.environ.get("CANVAS_MAX_FILE_MB") or 100)
CACHE_BYTES = 200_000_000  # downloaded files kept in memory, so reading a long PDF in parts downloads it once

log = logging.getLogger("canvas-mcp")


class SetupError(Exception):
    """Something the user has to fix (no token saved, wrong setting). The message says what to do."""


# ---------- token: read on every call, never shown ----------
_secrets = set()


def _token():
    token = os.environ.get("CANVAS_TOKEN", "").strip()
    where = "The CANVAS_TOKEN environment variable"
    if not token:
        where = str(TOKEN_FILE)
        if not TOKEN_FILE.is_file():
            raise SetupError(f"No Canvas token is saved yet. Run save_token.py in {HERE} (see README.md "
                             f"there); it saves your token to {TOKEN_FILE}.")
        token = TOKEN_FILE.read_text(encoding="utf-8-sig").strip()  # read like the downloader's --token-file
    if not token:
        raise SetupError(f"{where} is empty. Run save_token.py in {HERE} to save your Canvas token.")
    _secrets.add(token)
    if "token" not in _sign_in(token):  # the downloader's own check: access tokens look like 1234~AbC...
        raise SetupError(f"{where} doesn't hold a Canvas access token (it looks like a browser cookie). "
                         f"Run save_token.py in {HERE} with a token from Canvas > Account > Settings.")
    return token


_TOKENISH = re.compile(r"\b\d{2,}~[A-Za-z0-9]{20,}\b")
_SECRET_PARAM = re.compile(r"(?i)\b(verifier|access_token)=[^&#\s\"'<>)\]]+")


_SURROGATE = re.compile("[\ud800-\udfff]")


def _scrub(text):
    """Last line of defence: no token, and no download verifiers, in anything we return; and no unpaired
    UTF-16 halves (from JSON escapes, Excel's _xD83D_ or MATLAB text), which would stop the server from
    sending anything at all, since its messages must be UTF-8."""
    text = str(text)
    for secret in tuple(_secrets):  # a snapshot: another call may be adding a new token
        text = text.replace(secret, "[hidden]")
    text = _SECRET_PARAM.sub(r"\1=[hidden]", _TOKENISH.sub("[hidden]", text))
    if _SURROGATE.search(text):  # pairs become the character they stand for, lone halves become �
        text = text.encode("utf-16", "surrogatepass").decode("utf-16", "replace")
    return text


# ---------- Canvas client: the downloader's, limited to GET ----------
_slots = threading.BoundedSemaphore(2)  # at most 2 requests at once: Canvas charges extra for parallel ones


def _ease_off(headers):
    """Canvas rate limits with a leaky bucket (X-Rate-Limit-Remaining, about 700 when full): pause when low."""
    try:
        left = float(headers.get("X-Rate-Limit-Remaining"))
    except (TypeError, ValueError, AttributeError):
        return
    if left < 200:
        time.sleep(min(5.0, (200 - left) / 40))


class _GetOnly:
    """Wraps the downloader's urllib opener: lets only GET requests through, and paces them."""

    def __init__(self, opener):
        self._opener = opener

    def open(self, request, *args, **kwargs):
        method = request.get_method() if hasattr(request, "get_method") else "GET"
        if method != "GET" or getattr(request, "data", None) is not None:
            raise PermissionError(f"canvas-mcp is read-only: refused a {method} request")
        error = None
        with _slots:
            try:
                resp = self._opener.open(request, *args, **kwargs)
            except urllib.error.HTTPError as e:  # the downloader's client handles these (retries, sign-in)
                resp = error = e
        _ease_off(resp.headers)
        if error is not None:
            raise error
        return resp


class ReadOnlyCanvas(Canvas):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._opener = _GetOnly(self._opener)

    def fetch(self, url, limit):
        """GET a file whose size isn't known beforehand, through the downloader's own request code (the token
        goes to Canvas only), reading at most limit bytes. Returns the bytes, or None if there are more."""
        limit = int(limit)
        with self._open(self.url(url)) as resp:
            length = resp.headers.get("Content-Length") or ""
            if length.isdigit() and int(length) > limit:
                return None
            data = resp.read(limit + 1)
        return data if len(data) <= limit else None


def _api():
    if not BASE_URL.startswith("https://"):
        raise SetupError(f"CANVAS_BASE_URL must start with https:// (it is {BASE_URL}).")
    return ReadOnlyCanvas(BASE_URL, token=_token(), timeout=30)


def _explain(e):
    hint = {401: "Canvas says you don't have access to this.",
            403: "Canvas doesn't allow this (it may be closed to students).",
            404: "Canvas couldn't find this. Check the id: list_courses, list_pages, list_files, "
                 "list_assignments, list_quizzes, list_discussions and search_course show valid ones."}.get(e.status, "Canvas returned an error.")
    return f"{hint} ({e})"


# ---------- the MCP server ----------
mcp = MCPServer(
    "chalmers-canvas",
    instructions=(
        f"Read-only access to the user's Canvas courses at {BASE_URL} (Chalmers), with their own API token. "
        "Typical use: list_courses for the course_id, then list_modules (the course's structure) or "
        "search_course, then get_page / get_file_text to read content (PDF, Word, PowerPoint, Excel, MATLAB, zip, "
        "text), and view_file to see pictures: a PDF page whose formulas, figures or scans don't come through as "
        "text, a picture file, or a picture that a page or document shows as a [Picture ...] note with the exact "
        "call. Course work: list_assignments / get_assignment (with your submission, grade and feedback), "
        "list_quizzes / get_quiz, list_discussions / get_discussion, get_announcements (newest first, in full) and "
        "get_syllabus. Ids from one tool are what the next one needs (course_id, page_url, file_id, part, "
        "assignment_id, quiz_id, discussion_id); a file that a quiz or discussion shows comes with its quiz_id or "
        "discussion_id, which view_file and get_file_text need for it. Results longer than the limit end with a note that says exactly "
        "how to read the rest. Videos and sound recordings can't be read: they are named with a link to open them "
        "in Canvas. Nothing can be changed in Canvas through these tools: they never hand anything in, post, or "
        "start a quiz."),
    log_level="WARNING",
)
READ_ONLY = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True,
                            open_world_hint=False)


def canvas_tool(title):
    """Register a read-only tool whose failures become short messages without the token."""
    def register(fn):
        @functools.wraps(fn)
        def run(*args, **kwargs):
            try:
                result = fn(*args, **kwargs)
                if isinstance(result, list):  # text and pictures
                    return [_scrub(part) if isinstance(part, str) else part for part in result]
                return _scrub(result)
            except (ToolError, SetupError) as e:
                message = str(e)
            except SignInError:
                message = ("Canvas did not accept the saved token: it has probably expired or been deleted. "
                           "Make a new one in Canvas (Account > Settings > New access token) and save it "
                           f"with save_token.py in {HERE}.")
            except CanvasError as e:
                message = _explain(e)
            except Exception as e:  # keep the server running; say what went wrong
                message = f"Unexpected error ({type(e).__name__}): {e}"
            message = _scrub(message)
            log.warning("%s failed: %s", fn.__name__, message)
            raise ToolError(message)  # raised outside the except blocks, so no traceback is attached

        return mcp.tool(title=title, annotations=READ_ONLY, structured_output=False)(run)
    return register


CourseId = Annotated[int, Field(description="The course's id (course_id) from list_courses.")]
Offset = Annotated[int, Field(description="Where to continue a cut result: the number given in its "
                                          "note. 0 = from the start.", ge=0)]
MaxChars = Annotated[int, Field(description=f"Longest result to return, in characters "
                                            f"(1000-{MAX_CHARS_LIMIT}).", ge=1000, le=MAX_CHARS_LIMIT)]


# ---------- helpers ----------
def _fold(text):
    """Lower case without accents, so 'forelasning' finds 'Föreläsning'."""
    text = unicodedata.normalize("NFKD", str(text or ""))
    return "".join(c for c in text if not unicodedata.combining(c)).casefold()


def _size(n):
    n = float(n or 0)
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1000 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1000


def _limit(max_chars):
    try:
        n = int(max_chars)
    except (TypeError, ValueError):
        n = MAX_CHARS
    return max(1000, min(n, MAX_CHARS_LIMIT))


def _window(text, offset, max_chars, more):
    """At most max_chars of text from offset, ending at a line break if possible, with a note how to go on."""
    n, total = _limit(max_chars), len(text)
    start = max(0, int(offset or 0))
    if total and start >= total:
        return f"[Nothing more to read: the text is {total} characters long.]"
    end = min(total, start + n)
    if end < total:
        cut = text.rfind("\n", start + n // 2, end)
        if cut > start:
            end = cut + 1
    part = text[start:end]
    if start:
        part = f"[...continued from character {start} of {total}]\n" + part
    if end < total:
        part = part.rstrip() + f"\n\n[Cut at character {end} of {total}. {more(end)}]"
    return part


def _clean_url(url):
    """Absolute address, without the verifier/wrap parameters Canvas adds to file links."""
    url = (url or "").strip()
    if not url or url.startswith("#"):
        return url
    u = urlparse(urljoin(BASE_URL + "/", url))
    if u.scheme not in ("http", "https"):
        return url  # mailto:, tel: ...
    if u.netloc.lower() == HOST and u.query:
        query = [(k, v) for k, v in parse_qsl(u.query, keep_blank_values=True)  # 'amp;verifier': escaped twice
                 if k.lower().rsplit(";", 1)[-1] not in ("verifier", "wrap", "download_frd", "access_token",
                                                          "sf_verifier")]
        u = u._replace(query=urlencode(query))
    return urlunparse(u)


_COURSE_LINK = re.compile(r"/courses/(\d+)(?:/(assignments|quizzes|discussion_topics|announcements|modules|pages|"
                          r"files/folder)(?:/(.*))?)?/?$")
_LIST_TOOL = {"assignments": "assignments: list_assignments", "quizzes": "quizzes: list_quizzes",
              "discussion_topics": "discussions: list_discussions", "announcements": "announcements: get_announcements",
              "modules": "modules: list_modules", "pages": "pages: list_pages", "files/folder": "files: list_files"}
_ID_NAME = {"assignments": "assignment_id", "quizzes": "quiz_id", "discussion_topics": "discussion_id",
            "announcements": "discussion_id"}


def _canvas_ref(url, course_id):
    """What a link to Canvas leads to, in the ids the tools take: 'file_id: 123', 'page_url: x',
    'assignment_id: 5', 'quiz_id: 6', 'discussion_id: 7', 'syllabus: get_syllabus' ..."""
    u = urlparse(url)
    if u.netloc.lower() != HOST:
        return ""
    m = FILE_ID.search(u.path)
    if m:
        return f"file_id: {m.group(1)}"
    m = PAGE_SLUG.search(u.path)
    if m:
        other = f" in course {m.group(1)}" if course_id and int(m.group(1)) != int(course_id) else ""
        return f"page_url: {unquote(m.group(2))}{other}"
    m = _COURSE_LINK.search(u.path)
    if not m:
        return ""
    cid, area, rest = m.group(1), m.group(2), unquote(m.group(3) or "").strip("/")
    other = f" in course {cid}" if course_id and int(cid) != int(course_id) else ""
    first = rest.split("/")[0]
    if area is None:
        return f"course_id: {cid}" if other else ""
    if area == "files/folder" and rest:
        return f"folder: {rest}{other}"
    if area == "assignments" and first == "syllabus":
        return f"syllabus: get_syllabus{other}"
    if area == "modules" or not rest:
        return _LIST_TOOL[area] + other
    if first.isdigit() and area in _ID_NAME:
        return f"{_ID_NAME[area]}: {first}{other}"
    return ""


def _equation_latex(img):
    """The LaTeX behind a Canvas equation image."""
    latex = img.get("data-equation-content") or ""
    alt = img.get("alt") or ""
    if not latex and alt.lower().startswith("latex:"):
        latex = alt[6:]
    if not latex:
        m = re.search(r"/equation_images/([^?#]+)", img.get("src") or "")
        latex = unquote(unquote(m.group(1))) if m else (img.get("title") or "")
    return latex.strip()


_TEXT_MATH = re.compile(r"\\\((.+?)\\\)|\\\[(.+?)\\\]|\$\$(.+?)\$\$", re.S)
_MARKDOWN = MarkdownConverter(heading_style="ATX", bullets="-", sub_symbol="<sub>", sup_symbol="<sup>")


def html_to_markdown(html, course_id=None, found_in=None):
    """Canvas HTML as Markdown: headings, lists, tables, links (absolute; Canvas files and pages get their
    file_id / page_url), math as $...$ / $$...$$ LaTeX, pictures as [Picture ...] notes with the view_file call
    that shows them, and embedded videos as labelled links. found_in ({'quiz_id': 5} or {'discussion_id': 6})
    goes into the notes of files, for those that Canvas gives only through that quiz or discussion."""
    soup = BeautifulSoup(html or "", "html.parser")
    for tag in soup(["script", "style", "link", "meta", "noscript", "template"]):
        tag.decompose()
    for comment in soup.find_all(string=lambda s: isinstance(s, Comment)):
        comment.extract()
    for tag in soup.select(".screenreader-only, .hidden-readable"):
        tag.decompose()

    kept = {}  # placeholders for text that Markdown escaping must not touch: LaTeX, and the ids after links

    def keep(text):
        key = f"KEEPPLACEHOLDER{len(kept)}X"
        kept[key] = text
        return key

    def keep_math(latex, display=False):
        latex = latex.strip()
        return keep(f"$${latex}$$" if display else f"${latex}$")

    for img in soup.find_all("img"):  # replaced here: Markdown keeps only the alt text of pictures in tables
        src = (img.get("src") or "").strip()
        alt = " ".join((img.get("alt") or img.get("title") or "").split())
        named = f": {alt}" if alt else ""
        if "equation_image" in (img.get("class") or []) or "/equation_images/" in src:
            latex = _equation_latex(img)
            img.replace_with(keep_math(latex) if latex else alt)
            continue
        if src.startswith("data:"):  # pasted pictures can be megabytes of base64
            img.replace_with(keep(f"[Picture stored inside the page{named}; it can't be shown]"))
            continue
        url = _clean_url(src)
        u = urlparse(url)
        ours = u.netloc.lower() == HOST
        relative = bool(src) and not urlparse(src).scheme and not src.startswith("/")  # next to an HTML file
        m = FILE_ID.search(u.path) if ours and not relative else None
        if m:
            extra = {**({"course_id": course_id} if course_id else {}), **(found_in or {})}
            img.replace_with(keep(f"[Picture{named} — {_call('view_file', m.group(1), **extra)}]"))
        elif not src:
            img.decompose()
        elif relative:  # not reachable from here
            img.replace_with(keep(f"[Picture{named}: {src}]"))
        elif ours and u.path.startswith(("/images/", "/dist/")):
            img.decompose()  # Canvas's own icons, such as the one next to 'preview this document' links
        elif ours:
            img.replace_with(keep(f"[Picture{named}: {url}]"))
        else:  # not fetched: this server reads Canvas only
            img.replace_with(keep(f"[Picture on another site{named}: {url}]"))
    for node in soup.find_all("math"):  # MathML: use its TeX annotation when it has one
        tex = node.find("annotation", attrs={"encoding": re.compile("tex", re.I)})
        latex = tex.get_text() if tex else node.get("alttext")
        node.replace_with(keep_math(latex, node.get("display") == "block") if latex
                          else node.get_text(" ", strip=True))
    for text in soup.find_all(string=True):  # LaTeX typed into the page: \( \), \[ \], $$ $$
        if text.find_parent(["code", "pre"]) or not _TEXT_MATH.search(text):
            continue
        text.replace_with(_TEXT_MATH.sub(
            lambda g: keep_math(g.group(1)) if g.group(1) is not None
            else keep_math(g.group(2) or g.group(3) or "", True),
            str(text)))
    for frame in soup.find_all("iframe"):  # embedded videos and tools become links
        if frame.decomposed:  # was inside a hidden frame
            continue
        src = (frame.get("src") or frame.get("data-src") or "").strip()
        url = _clean_url(src)
        if not src or url.rstrip("/") == BASE_URL or "display:none" in (frame.get("style") or "").replace(" ", ""):
            frame.decompose()  # empty or hidden frames show nothing
            continue
        title = " ".join((frame.get("title") or "").split())
        label = "Embedded"
        if MEDIA_OBJECT.search(url) or MEDIA_ATTACHMENT.search(url):
            label = "Sound recording in Canvas" if "type=audio" in url else "Video in Canvas"
        elif looks_like_video(url) or "kaltura" in unquote(url).lower():
            label = "Video"
        link = soup.new_tag("a", href=url, attrs={"data-labelled": "1"})
        link.string = title if title.lower().startswith(label.lower()) else f"{label}: {title or url}"
        frame.replace_with(link)
    for media in soup.find_all(["video", "audio"]):
        src = media.get("src") or next((s.get("src") for s in media.find_all("source") if s.get("src")), "")
        link = soup.new_tag("a", href=_clean_url(src), attrs={"data-labelled": "1"})
        link.string = ("Video" if media.name == "video" else "Sound recording") + ": " + (media.get("title") or src)
        media.replace_with(link)
    for a in soup.find_all("a", href=True):
        href = a["href"]
        a["href"] = _clean_url(href)
        classes = " ".join(a.get("class") or [])
        if MEDIA_OBJECT.search(href) or MEDIA_ATTACHMENT.search(href) or "media_comment" in classes:
            if not a.get("data-labelled"):
                kind = "sound recording" if "type=audio" in href or "audio" in classes else "video"
                a.insert_after(" " + keep(f"({kind} in Canvas)"))
            continue
        ref = _canvas_ref(a["href"], course_id)
        if ref.startswith("file_id:"):
            ref += _found_text(found_in)
        if ref:
            a.insert_after(" " + keep(f"({ref})"))

    md = _MARKDOWN.convert_soup(soup)
    for key, text in kept.items():
        md = md.replace(key, text)
    md = re.sub(r"[ \t]+\n", "\n", md)
    return re.sub(r"\n{3,}", "\n\n", md).strip()


def _modules(api, course_id):
    """Modules with their items. Canvas leaves out the items of big modules; those are fetched separately,
    as the downloader does."""
    modules = api.get_all(f"courses/{course_id}/modules", {"include[]": ["items", "content_details"]})
    for m in modules:
        if m.get("items") is None or len(m["items"]) < (m.get("items_count") or 0):
            try:
                m["items"] = api.get_all(f"courses/{course_id}/modules/{m['id']}/items",
                                         {"include[]": ["content_details"]})
            except CanvasError as e:
                m["items"], m["_items_error"] = [], str(e)
        m["name"] = (m.get("name") or "").strip()  # titles typed into Canvas often start or end with spaces
        for it in m.get("items") or []:
            it["title"] = _decoded(it.get("title"))
    return modules


def _item_ref(it):
    kind = it.get("type")
    if kind == "Page":
        return f"page_url: {it.get('page_url')}"
    if kind == "File":
        return f"file_id: {it.get('content_id')}"
    if kind in ("Assignment", "Quiz", "Discussion"):
        return f"{kind.lower()}_id: {it.get('content_id')}"
    if kind == "ExternalUrl":
        return f"link: {_clean_url(it.get('external_url'))}"
    if kind == "ExternalTool":
        return f"external tool, open in Canvas: {_clean_url(it.get('html_url'))}"
    return f"id: {it.get('content_id') or it.get('id')}"


def _item_line(it):
    kind, title = it.get("type") or "Item", it.get("title") or ""
    pad = "  " * min(int(it.get("indent") or 0), 5)
    if kind == "SubHeader":
        return f"{pad}- **{title}**"
    bits = [_item_ref(it)]
    details = it.get("content_details") or {}
    if details.get("due_at"):
        bits.append(f"due {fmt_date(details['due_at'])}")
    if details.get("locked_for_user"):
        bits.append("locked")
    return f"{pad}- [{kind}] {title}  ({'; '.join(bits)})"


def _folder_path(folder):
    return "/".join((folder.get("full_name") or "").split("/")[1:])  # drop the "course files" root


def _pick_folders(query, paths):
    """Ids of the folders that `query` names (a folder_id, a path, a folder name or part of one), with
    their subfolders."""
    q = str(query).strip().strip("/")
    if q.isdigit() and int(q) in paths:
        roots = [paths[int(q)]]
    else:
        fq = _fold(q)
        roots = ([p for p in paths.values() if _fold(p) == fq]
                 or [p for p in paths.values() if _fold(p.rsplit("/", 1)[-1]) == fq]
                 or [p for p in paths.values() if fq and fq in _fold(p)])
    if not roots:
        options = "; ".join(sorted((p or "(top level)") for p in paths.values())[:60])
        raise ToolError(f"No folder matches '{query}'. The folders are: {options}")
    return {i for i, p in paths.items() if any(r == "" or p == r or p.startswith(r + "/") for r in roots)}


def _file_line(f, path=None):
    bits = [f"file_id: {f.get('id')}"]
    if f.get("size") is not None:
        bits.append(_size(f["size"]))
    if f.get("mime_class"):
        bits.append(f["mime_class"])
    if f.get("updated_at"):
        bits.append(f"updated {fmt_date(f['updated_at'])[:10]}")
    if path is not None:
        bits.append(f"folder: {path or '(top level)'}")
    if f.get("locked_for_user") or f.get("hidden_for_user"):
        bits.append("locked")
    return f"- {_file_name(f)}  ({'; '.join(bits)})"


def _decoded(name):
    """A file name as people read it: some are stored MIME-encoded ('=?utf-8?B?em9vbV8wRsO2Mi5tcDQ=?=')."""
    name = str(name or "").strip()
    if "=?" in name and "?=" in name:
        try:
            name = str(email.header.make_header(email.header.decode_header(name))).strip()
        except Exception:  # a broken encoding: keep the name as it is
            pass
    return name


def _file_name(meta, file_id=None):
    return _decoded(meta.get("display_name") or meta.get("filename")) or f"file {file_id or meta.get('id')}"


_SOURCE = contextvars.ContextVar("canvas_mcp_source", default=None)  # (file_id, {course_id, quiz_id ...})


def _call(fn, file_id, part=None, **args):
    """The exact tool call to write in a note, e.g. view_file(file_id=12, part="word/media/image1.png"). While a
    file that a quiz or discussion shows is read, calls for it keep its course_id and quiz_id / discussion_id."""
    source = _SOURCE.get()
    if source and str(source[0]) == str(file_id):
        args = {**source[1], **args}
    bits = [f"file_id={file_id}"] + ([f"part={json.dumps(part, ensure_ascii=False)}"] if part else [])
    return f"{fn}({', '.join(bits + [f'{k}={v}' for k, v in args.items()])})"


def _file_meta(api, file_id, course_id=None):
    error = None
    paths = ([f"courses/{course_id}/files/{file_id}"] if course_id else []) + [f"files/{file_id}"]
    for path in paths:  # the course's copy first, as the downloader does
        try:
            return api.get(path)
        except CanvasError as e:
            error = e
    raise error


def _download_url(raw, file_id):
    """A file's address as Canvas content writes it (a picture or link), made the download address the
    browser fetches, with the verifier Canvas put in it. None unless it is that file on Canvas."""
    u = urlparse(urljoin(BASE_URL + "/", (raw or "").strip()))
    m = FILE_ID.search(u.path) if u.scheme in ("http", "https") and u.netloc.lower() == HOST else None
    if not m or m.group(1) != str(file_id):
        return None
    # some replies escape their links twice, so the key arrives as 'amp;verifier'
    verifier = next((v for k, v in parse_qsl(u.query) if k.lower().rsplit(";", 1)[-1] == "verifier"), None)
    path = re.sub(r"^/api/v1(?=/)", "", u.path[:m.end()]) + "/download"
    return urlunparse(("https", u.netloc, path, "", urlencode({"verifier": verifier}) if verifier else "", ""))


def _found_text(found_in):
    """', quiz_id: 5' for the file notes of a quiz or discussion (see html_to_markdown)."""
    return "".join(f", {k}: {v}" for k, v in (found_in or {}).items())


@contextlib.contextmanager
def _source(file_id, course_id, quiz_id, discussion_id):
    """While view_file or get_file_text reads a file that a quiz or discussion shows, the calls in its notes keep
    the course_id and quiz_id / discussion_id that open it."""
    if not (quiz_id or discussion_id):
        yield
        return
    if not course_id:
        raise ToolError("quiz_id and discussion_id need the course_id too.")
    found = {"course_id": course_id, **({"quiz_id": quiz_id} if quiz_id else {}),
             **({"discussion_id": discussion_id} if discussion_id else {})}
    token = _SOURCE.set((file_id, found))
    try:
        yield
    finally:
        _SOURCE.reset(token)


_cache, _cache_lock = OrderedDict(), threading.Lock()


def _file_bytes(api, meta):
    key = (meta["id"], meta.get("updated_at"), meta.get("size"))
    with _cache_lock:
        if key in _cache:
            _cache.move_to_end(key)
            return _cache[key]
    try:
        if meta.get("size") is None:  # an address from a quiz or discussion: its size shows only when it comes
            data = api.fetch(meta["url"], MAX_FILE_MB * 1_000_000)
            if data is None:
                raise ToolError(f"{_file_name(meta)} is more than this server downloads ({MAX_FILE_MB:g} MB; "
                                "the CANVAS_MAX_FILE_MB setting).")
        else:
            with tempfile.TemporaryDirectory(prefix="canvas-mcp-") as tmp:
                dest = Path(tmp) / "download"
                api.download(meta["url"], dest, meta.get("size"))  # the downloader's download: no token off Canvas
                data = dest.read_bytes()
    except SignInError:
        if not meta.get("_found"):
            raise
        # the token has just read the quiz or discussion, so this is Canvas refusing the address, not a dead token
        raise ToolError(f"Canvas shows {_file_name(meta)} in the quiz or discussion but doesn't give it to these "
                        "tools. Open it there in Canvas.") from None
    with _cache_lock:
        _cache[key] = data
        while len(_cache) > 1 and sum(len(v) for v in _cache.values()) > CACHE_BYTES:
            _cache.popitem(last=False)
    return data


_TEXT_TYPES = {"application/json", "application/xml", "application/x-tex", "application/x-latex",
               "application/javascript", "application/x-python", "application/x-ipynb+json", "application/csv",
               "application/x-sh", "application/sql", "application/x-yaml", "application/yaml"}
_TEXT_EXTS = {".txt", ".md", ".markdown", ".csv", ".tsv", ".tex", ".bib", ".sty", ".cls", ".json", ".xml",
              ".py", ".m", ".r", ".jl", ".c", ".h", ".cpp", ".hpp", ".java", ".js", ".ts", ".sql", ".yaml",
              ".yml", ".ini", ".cfg", ".toml", ".log", ".ipynb", ".sh", ".ps1", ".bat", ".srt", ".vtt"}
_OOXML = "application/vnd.openxmlformats-officedocument."
_KIND_BY_TYPE = {
    "application/pdf": "pdf", "text/html": "html", "application/xhtml+xml": "html", "application/rtf": "rtf",
    "text/rtf": "rtf", "image/svg+xml": "svg",
    _OOXML + "wordprocessingml.document": "docx", _OOXML + "wordprocessingml.template": "docx",
    "application/vnd.ms-word.document.macroenabled.12": "docx",
    _OOXML + "presentationml.presentation": "pptx", _OOXML + "presentationml.slideshow": "pptx",
    _OOXML + "presentationml.template": "pptx", "application/vnd.ms-powerpoint.presentation.macroenabled.12": "pptx",
    _OOXML + "spreadsheetml.sheet": "xlsx", _OOXML + "spreadsheetml.template": "xlsx",
    "application/vnd.ms-excel.sheet.macroenabled.12": "xlsx",
    "application/msword": "legacy", "application/vnd.ms-powerpoint": "legacy", "application/vnd.ms-excel": "legacy",
    "application/zip": "zip", "application/x-zip-compressed": "zip", "application/x-zip": "zip",
    "image/x-emf": "metafile", "image/emf": "metafile", "image/x-wmf": "metafile", "image/wmf": "metafile",
    "application/x-msmetafile": "metafile",
}
_KIND_BY_EXT = {
    ".pdf": "pdf", ".html": "html", ".htm": "html", ".rtf": "rtf", ".svg": "svg", ".docx": "docx", ".docm": "docx",
    ".dotx": "docx", ".pptx": "pptx", ".pptm": "pptx", ".ppsx": "pptx", ".potx": "pptx", ".xlsx": "xlsx",
    ".xlsm": "xlsx", ".xltx": "xlsx", ".zip": "zip", ".doc": "legacy", ".dot": "legacy", ".ppt": "legacy",
    ".pps": "legacy", ".xls": "legacy", ".emf": "metafile", ".wmf": "metafile",
    **dict.fromkeys((".png", ".jpg", ".jpeg", ".jfif", ".gif", ".webp", ".bmp", ".tif", ".tiff", ".heic"), "image"),
    **dict.fromkeys((".mp4", ".m4v", ".mov", ".wmv", ".avi", ".mkv", ".webm", ".mpg", ".mpeg", ".flv", ".3gp"),
                    "video"),
    **dict.fromkeys((".mp3", ".wav", ".m4a", ".aac", ".ogg", ".oga", ".flac", ".wma", ".opus"), "audio"),
}
_CONTAINERS = ("docx", "pptx", "xlsx", "mlx", "zip")  # zip-based: they have parts, such as pictures
_WHAT = {"docx": "Word document", "pptx": "PowerPoint presentation", "xlsx": "Excel workbook",
         "mlx": "MATLAB live script", "zip": "zip archive", "pdf": "PDF", "html": "web page (HTML)",
         "rtf": "RTF document", "text": "text file", "mat": "MATLAB data file", "image": "picture",
         "svg": "SVG drawing"}
_READABLE = ("pdf", "html", "rtf", "text", "mat") + _CONTAINERS


def _kind(name, ctype=""):
    """What a file is: pdf, html, rtf, text, docx, pptx, xlsx, mlx, mat, zip, image, svg, metafile (EMF/WMF),
    legacy (Office 97-2003), video, audio; or None when only its first bytes can tell (Canvas often just says
    application/octet-stream)."""
    ctype = (ctype or "").split(";")[0].strip().lower()
    ext = Path(name or "").suffix.lower()
    if ext in (".mlx", ".mat", ".m"):  # MATLAB files come with vague or wrong types (.m as Mathematica, Obj-C)
        return {".mlx": "mlx", ".mat": "mat", ".m": "text"}[ext]
    if ctype in _KIND_BY_TYPE:
        return _KIND_BY_TYPE[ctype]
    for kind in ("image", "video", "audio"):
        if ctype.startswith(kind + "/"):
            return kind
    if ext in _KIND_BY_EXT:
        return _KIND_BY_EXT[ext]
    if ctype.startswith("text/") or ctype in _TEXT_TYPES or ext in _TEXT_EXTS:
        return "text"
    return None


def _sniff(data):
    """What a file is, from its first bytes."""
    if data.startswith(b"%PDF-"):
        return "pdf"
    if data.startswith(b"PK\x03\x04"):
        return "zip"
    if data.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
        return "legacy"
    if data.startswith((b"MATLAB 5.0 MAT-file", b"MATLAB 7.3 MAT-file")):
        return "mat"
    if _image_info(data)[0] or data[:4] in (b"II*\x00", b"MM\x00*") \
            or (data[:2] == b"BM" and int.from_bytes(data[2:6], "little") == len(data)):
        return "image"
    if data[4:8] == b"ftyp":
        return "audio" if data[8:12] in (b"M4A ", b"M4B ") else "video"
    if data[:4] in (b"\x1aE\xdf\xa3", b"0&\xb2u"):  # Matroska/WebM, Windows Media
        return "video"
    if data.startswith((b"ID3", b"fLaC", b"OggS")) or (data[:4] == b"RIFF" and data[8:12] == b"WAVE"):
        return "audio"
    if data.startswith(b"{\\rtf"):
        return "rtf"
    head = data[:2048].lstrip().lower()
    if head.startswith(b"<svg") or (head.startswith(b"<?xml") and b"<svg" in head):
        return "svg"
    if data[:2] in (b"\xff\xfe", b"\xfe\xff") or b"\x00" not in data[:8192]:
        return "text"
    return None


def _file_page(meta, course_id=None):
    return f"{BASE_URL}/courses/{course_id}/files/{meta['id']}" if course_id else f"{BASE_URL}/files/{meta['id']}"


def _open_file(api, file_id, course_id, quiz_id=None, discussion_id=None):
    """A course file's metadata, once it is clear that it can be downloaded: not locked, not a video or sound
    recording, not too big. Returns meta, name, kind (None if only its bytes can tell) and size. A file that the
    files API refuses but a quiz or discussion shows is found through that quiz or discussion."""
    try:
        meta = _file_meta(api, file_id, course_id)
    except CanvasError as e:
        meta = (_found_meta(api, file_id, course_id, quiz_id, discussion_id)
                if (quiz_id or discussion_id) and e.status in (401, 403, 404) else None)
        if meta is None:
            raise
    name = _file_name(meta, file_id)
    if meta.get("locked_for_user") or not meta.get("url"):
        why = strip_tags(meta.get("lock_explanation") or "") or "it is locked or hidden for students"
        raise ToolError(f"{name} can't be read: {why}")
    size = meta.get("size") or 0
    kind = _kind(name, meta.get("content-type"))
    if kind in ("video", "audio"):
        raise ToolError(f"{_not_readable(kind, name)} It can be opened in Canvas: {_file_page(meta, course_id)}")
    if size > MAX_FILE_MB * 1_000_000:
        raise ToolError(f"{name} is {_size(size)}, more than this server downloads ({MAX_FILE_MB:g} MB; "
                        "the CANVAS_MAX_FILE_MB setting).")
    if "content-type" not in meta:  # found in a quiz's or discussion's text: only its bytes tell what it is
        kind = None
    return meta, name, kind, size


def _not_readable(kind, label):
    """Why a file of this kind has no text to read (None if it has)."""
    if kind == "video":
        return f"{label} is a video. Claude can't watch videos, so it can't be read here."
    if kind == "audio":
        return f"{label} is a sound recording. Claude can't listen to audio, so it can't be read here."
    if kind == "legacy":
        return (f"{label} is in the old Office 97-2003 format, which this server can't read. A PDF or a "
                ".docx/.pptx/.xlsx version can be read; or open it in Office.")
    if kind == "metafile":
        return f"{label} is a Windows metafile picture (EMF/WMF), which can't be shown or read here."
    if kind not in _READABLE + ("image", "svg"):
        return f"{label} isn't text, a PDF, an Office or MATLAB file or a picture, so it can't be read here."
    return None


def _decode(data):
    if data[:2] in (b"\xff\xfe", b"\xfe\xff"):  # UTF-16; old Windows files may end in a stray end-of-file byte
        return data[:len(data) & ~1].decode("utf-16", errors="replace")
    if b"\x00" in data[:8192]:
        raise ToolError("This file is binary, not text.")
    for encoding in ("utf-8-sig", "cp1252"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            pass
    return data.decode("latin-1")


_LOOSE_ACCENT = re.compile("([¨˚´ˆ˜ˇ]) ?([A-Za-z])")  # ¨ ˚ ´ ˆ ˜ ˇ before a letter
_COMBINING = {"¨": "̈", "˚": "̊", "´": "́", "ˆ": "̂", "˜": "̃",
              "ˇ": "̌"}
_LIGATURES = str.maketrans({"ﬀ": "ff", "ﬁ": "fi", "ﬂ": "fl", "ﬃ": "ffi", "ﬄ": "ffl",
                            "ﬅ": "st", "ﬆ": "st"})


def _tidy_pdf_text(text):
    """LaTeX PDFs often draw å/ä/ö as an accent next to a letter ('f˚ar', 'best¨amma'): join them back,
    and spell out ligatures ('ﬁnns'). Nothing else is changed, so math like x² stays as it is."""
    def join(m):
        letter = unicodedata.normalize("NFC", m.group(2) + _COMBINING[m.group(1)])
        return letter if len(letter) == 1 else m.group(0)
    return _LOOSE_ACCENT.sub(join, text.translate(_LIGATURES))


_mupdf = threading.Lock()  # MuPDF isn't thread-safe, and tools run on worker threads: one PDF at a time


def _open_pdf(data):
    """Open a PDF from bytes. Only with _mupdf held."""
    try:
        doc = pymupdf.open(stream=data, filetype="pdf")
    except Exception as e:
        raise ToolError(f"This PDF could not be opened ({type(e).__name__}); the file may be damaged.")
    if doc.needs_pass and not doc.authenticate(""):
        doc.close()
        raise ToolError("This PDF is password-protected, so it can't be read.")
    return doc


def _pdf_pages(data, file_id, start_page, max_chars, part=None):
    with _mupdf, _open_pdf(data) as doc:
        return _pdf_window(doc, file_id, start_page, max_chars, part)


def _pdf_window(doc, file_id, start_page, max_chars, part=None):
    total = doc.page_count
    if not total:
        return "This PDF has no pages."
    first = max(1, int(start_page or 1))
    if first > total:
        return f"This PDF has {total} pages, so there is no page {first}."
    out, used, last, empty = [f"PDF with {total} pages. Text page by page:\n"], 0, first - 1, 0
    for i in range(first - 1, total):
        try:
            text = _tidy_pdf_text(doc[i].get_text()).strip()
        except Exception as e:  # one broken page shouldn't stop the rest
            text = f"[Could not extract the text of this page ({type(e).__name__}).]"
        if not text:
            empty += 1
            text = (f"[No text on this page: probably a scan, a picture or handwriting. See it with "
                    f"{_call('view_file', file_id, part, page=i + 1)}.]")
        if len(text) > MAX_CHARS_LIMIT:
            text = text[:MAX_CHARS_LIMIT] + " [rest of this page cut]"
        block = f"--- Page {i + 1} of {total} ---\n{text}\n"
        if used and used + len(block) > max_chars:
            break
        out.append(block)
        used, last = used + len(block), i + 1
    if empty and empty == last - first + 1:
        out.append("[None of these pages has a text layer (a scanned or handwritten PDF): view_file shows them "
                   "as pictures.]")
    else:
        out.append(f"[Formulas, figures and handwriting often don't survive as text. To see a page as it looks, "
                   f"call {_call('view_file', file_id, part, page='N')}.]")
    if last < total:
        out.append(f"[Showing pages {first}-{last} of {total}. Call "
                   f"{_call('get_file_text', file_id, part, start_page=last + 1)} for the next pages.]")
    return "\n".join(out)


# ---------- pictures: PDF pages, picture files ----------
_MAX_EDGE, _MAX_TOKENS = 2576, 4784  # the largest image current Claude models read without shrinking it
_MAX_IMAGE_BYTES = 700_000  # Claude desktop limits how big a tool result may be


def _fits(w, h):
    """Claude reads an image in tiles of 28x28 pixels, one token each."""
    return (math.ceil(w / 28) * 28 <= _MAX_EDGE and math.ceil(h / 28) * 28 <= _MAX_EDGE
            and math.ceil(w / 28) * math.ceil(h / 28) <= _MAX_TOKENS)


def _picture_width(w, h):
    """The widest picture of a w x h area that Claude reads at full size."""
    lo, hi = 1, 4 * _MAX_EDGE  # lo fits, hi doesn't
    while lo + 1 < hi:
        mid = (lo + hi) // 2
        if _fits(mid, max(round(mid * h / w), 1)):
            lo = mid
        else:
            hi = mid
    return lo


def _content_box(page):
    """Where the page has something on it, plus a small margin, so the picture spends its pixels on the
    content (the whole page if that can't be told)."""
    if page.rotation:
        return page.rect
    box = pymupdf.Rect()
    for _kind, rect in page.get_bboxlog():
        box |= pymupdf.Rect(rect)
    box = (box + (-10, -10, 10, 10)) & page.rect
    return box if box.width >= 72 and box.height >= 72 else page.rect


def _render(page, clip, zoom):
    """Draw clip at zoom as a PNG (a JPEG when that would be too big, as for scans and photos), smaller until
    it fits. Only with _mupdf held."""
    while True:
        pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), clip=clip, alpha=False)
        if not _fits(pix.width, pix.height):  # rounding made it a pixel too big
            zoom *= 0.99
            continue
        data, fmt = pix.tobytes("png"), "png"
        if len(data) > _MAX_IMAGE_BYTES:
            data, fmt = pix.tobytes("jpg", jpg_quality=80), "jpeg"
        if len(data) <= _MAX_IMAGE_BYTES or pix.width < 400:
            return data, fmt, pix.width, pix.height
        zoom *= 0.8


def _page_picture(page, most=None):
    """A page (PDF, SVG) as large as Claude reads it, cropped to its content."""
    box = _content_box(page)
    zoom = _picture_width(box.width, box.height) / box.width * 0.995
    return _render(page, box, min(zoom, most) if most else zoom)


def _pdf_picture(data, page):
    """(picture, format, width, height, page count); picture is None when the PDF has no such page."""
    with _mupdf, _open_pdf(data) as doc:
        total = doc.page_count
        if not 1 <= page <= total:
            return None, None, 0, 0, total
        return (*_page_picture(doc[page - 1]), total)


def _image_info(data):
    """(format, width, height) of a PNG, JPEG, GIF or WebP picture from its header; (None, 0, 0) otherwise."""
    try:
        if data[:8] == b"\x89PNG\r\n\x1a\n":
            return ("png", *struct.unpack(">II", data[16:24]))
        if data[:6] in (b"GIF87a", b"GIF89a"):
            return ("gif", *struct.unpack("<HH", data[6:10]))
        if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
            chunk = data[12:16]
            if chunk == b"VP8X":
                return "webp", 1 + int.from_bytes(data[24:27], "little"), 1 + int.from_bytes(data[27:30], "little")
            if chunk == b"VP8L":
                bits = int.from_bytes(data[21:25], "little")
                return "webp", (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
            if chunk == b"VP8 ":
                w, h = struct.unpack("<HH", data[26:30])
                return "webp", w & 0x3FFF, h & 0x3FFF
            return "webp", 0, 0
        if data[:3] == b"\xff\xd8\xff":
            i = 2
            while i + 9 < len(data):
                if data[i] != 0xFF:
                    i += 1
                    continue
                marker = data[i + 1]
                if marker == 0xFF or marker in (0x01, 0xD8) or 0xD0 <= marker <= 0xD7:  # fill byte, no length
                    i += 1 if marker == 0xFF else 2
                    continue
                if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):  # start of frame: the size
                    h, w = struct.unpack(">HH", data[i + 5:i + 9])
                    return "jpeg", w, h
                i += 2 + struct.unpack(">H", data[i + 2:i + 4])[0]
            return "jpeg", 0, 0
    except struct.error:
        pass
    return None, 0, 0


def _jpeg_orientation(data):
    """A JPEG's EXIF orientation: 1 = upright as stored; phones often store photos sideways with 6 or 8."""
    start = data.find(b"Exif\x00\x00", 0, 65536)
    if start < 0:
        return 1
    tiff = data[start + 6:start + 6 + 65536]
    endian = {b"II": "<", b"MM": ">"}.get(tiff[:2], "")
    try:
        ifd = struct.unpack(endian + "I", tiff[4:8])[0]
        for k in range(struct.unpack(endian + "H", tiff[ifd:ifd + 2])[0]):
            entry = ifd + 2 + 12 * k
            if struct.unpack(endian + "H", tiff[entry:entry + 2])[0] == 0x0112:
                return struct.unpack(endian + "H", tiff[entry + 8:entry + 10])[0]
    except struct.error:
        pass
    return 1


_MAX_PIXELS = 60_000_000  # MuPDF unpacks a picture whole before shrinking it, at about 6 bytes a pixel


def _bmp_tiff_size(data):
    """(width, height) of a BMP or TIFF picture from its header; (0, 0) otherwise."""
    try:
        if data[:2] == b"BM":
            if int.from_bytes(data[14:18], "little") == 12:  # the old OS/2 header
                return struct.unpack_from("<HH", data, 18)
            w, h = struct.unpack_from("<ii", data, 18)
            return abs(w), abs(h)
        if data[:4] in (b"II*\x00", b"MM\x00*"):
            e = "<" if data[:2] == b"II" else ">"
            ifd, size = struct.unpack_from(e + "I", data, 4)[0], {}
            for k in range(struct.unpack_from(e + "H", data, ifd)[0]):
                tag, typ, _, value = struct.unpack_from(e + "HHI4s", data, ifd + 2 + 12 * k)
                if tag in (256, 257):  # ImageWidth, ImageLength
                    size[tag] = struct.unpack_from(e + ("H" if typ == 3 else "I"), value)[0]
            return size.get(256, 0), size.get(257, 0)
    except struct.error:
        pass
    return 0, 0


def _image_picture(data, kind, label):
    """A picture file as Claude reads it: passed on unchanged when it already fits, otherwise turned upright,
    shrunk (never enlarged) and re-encoded. Returns (bytes, format, width, height)."""
    fmt, width, height = _image_info(data)
    upright = fmt != "jpeg" or _jpeg_orientation(data) == 1
    if kind == "image" and width and height and upright and _fits(width, height) and len(data) <= _MAX_IMAGE_BYTES:
        return data, fmt, width, height
    if not (width and height):
        width, height = _bmp_tiff_size(data)

    def check_size(w, h):
        if w * h > _MAX_PIXELS:
            raise ToolError(f"{label} is {w}x{h} pixels ({w * h / 1e6:.0f} megapixels): too large to shrink "
                            f"and show here (the limit is {_MAX_PIXELS // 1_000_000} megapixels).")

    check_size(width, height)
    if kind == "svg":
        filetype = "svg"
    elif data[:2] == b"BM":
        filetype = "bmp"
    elif data[:4] in (b"II*\x00", b"MM\x00*"):
        filetype = "tiff"
    else:
        filetype = {"jpeg": "jpg"}.get(fmt, fmt) or Path(label).suffix.lstrip(".").lower() or "png"
    with _mupdf:
        try:
            with pymupdf.open(stream=data, filetype=filetype) as doc:  # MuPDF reads the picture itself lazily
                if not doc.page_count:
                    raise ToolError(f"{label} is an empty picture.")
                page = doc[0]
                if kind == "svg":  # drawn, not pixels: as large as Claude reads it, up to 4 times its own size
                    return _page_picture(page, most=4)
                if not (width and height):  # a format whose size only MuPDF reads: its page is it at 96 dpi
                    width, height = round(page.rect.width * 4 / 3), round(page.rect.height * 4 / 3)
                    check_size(width, height)
                if fmt == "jpeg" and _jpeg_orientation(data) in (5, 6, 7, 8):
                    width, height = height, width  # MuPDF turns it upright
                target = min(width, _picture_width(width, height))  # shrink to fit, never enlarge
                return _render(page, page.rect, target / page.rect.width)
        except ToolError:
            raise
        except Exception as e:
            raise ToolError(f"{label} could not be opened as a picture ({type(e).__name__}); it may be damaged, or "
                            "its format may not be supported.") from None


# ---------- zip-based files: Word, PowerPoint, Excel, MATLAB live scripts, zip archives ----------
_R = ("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}",
      "{http://purl.oclc.org/ooxml/officeDocument/relationships}")
_MAX_PART = int(MAX_FILE_MB * 1_000_000)  # the most one part may unpack to, so a zip bomb stops there
_MAIN = {"docx": "word/document.xml", "pptx": "ppt/presentation.xml", "xlsx": "xl/workbook.xml",
         "mlx": "matlab/document.xml"}
_ON = ("1", "on", "true")
_JUNK = re.compile(r"(^|/)(__MACOSX/|\.DS_Store$|Thumbs\.db$|desktop\.ini$)", re.I)


def _int(value, default=0):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _local(tag):
    return tag.rsplit("}", 1)[-1] if isinstance(tag, str) else ""


def _kids(el, *names):
    """el's children with these local names (all of them if no names are given)."""
    return [c for c in (el if el is not None else ()) if not names or _local(c.tag) in names]


def _first(el, *names):
    kids = _kids(el, *names)
    return kids[0] if kids else None


def _find(el, *names):
    """The first element in el (or el itself) with one of these local names."""
    return next((d for d in el.iter() if _local(d.tag) in names), None) if el is not None else None


def _attr(el, name):
    """An attribute by its local name (w:val, val ...), relationship ids aside."""
    for key, value in (el.attrib.items() if el is not None else ()):
        if (key == name or key.endswith("}" + name)) and not key.startswith(_R):
            return value
    return None


def _rid(el, name="id"):
    """A relationship id attribute: r:id, r:embed, r:link ..."""
    return next((el.get(ns + name) for ns in _R if el.get(ns + name)), None) if el is not None else None


def _choice(alt):
    """What an mc:AlternateContent stands for: its first Choice, else its Fallback."""
    choice = _first(alt, "Choice")
    return choice if choice is not None else _first(alt, "Fallback")


def _walk(el):
    """el and everything in it in document order, like el.iter(), but of each mc:AlternateContent only what
    _choice picks: Office writes many things twice, as a Choice and a Fallback for older versions."""
    stack = [el] if el is not None else []
    while stack:
        node = stack.pop()
        if _local(node.tag) == "AlternateContent":
            node = _choice(node)
            if node is None:
                continue
        yield node
        stack.extend(reversed(node))


def _wrapped(el, name):
    """el's children called name, also those inside content controls (w:sdt) and custom XML."""
    out = []
    for c in _kids(el):
        tag = _local(c.tag)
        if tag == name:
            out.append(c)
        elif tag in ("sdt", "customXml"):
            out += _wrapped(_first(c, "sdtContent") if tag == "sdt" else c, name)
    return out


def _zip(data, label):
    try:
        return zipfile.ZipFile(io.BytesIO(data))
    except Exception as e:
        raise ToolError(f"{label} could not be opened ({type(e).__name__}); the file may be damaged.") from None


def _member_name(info):
    """A zip member's name; old Windows zips store names in code page 437, some tools in unmarked UTF-8."""
    name = info.filename
    if not info.flag_bits & 0x800:
        try:
            name = name.encode("cp437").decode("utf-8")
        except UnicodeError:
            pass
    return name


def _members(z):
    """The files in a zip by name, without folders and system clutter (__MACOSX, .DS_Store ...)."""
    return {name: i for i in z.infolist() if not i.is_dir() and not _JUNK.search(name := _member_name(i))}


def _part_bytes(z, info, label):
    if info.flag_bits & 0x1:
        raise ToolError(f"{label} is password-protected, so it can't be read.")
    if info.file_size > _MAX_PART:
        raise ToolError(f"{label} is {_size(info.file_size)} unpacked, more than this server reads.")
    try:
        with z.open(info) as f:
            data = f.read(_MAX_PART + 1)
    except Exception as e:
        raise ToolError(f"{label} could not be unpacked ({type(e).__name__}).") from None
    if len(data) > _MAX_PART:
        raise ToolError(f"{label} unpacks to more than {_size(_MAX_PART)}, more than this server reads.")
    return data


def _info(z, path):
    """The zip member for a part name (part names ignore case and may be %-encoded)."""
    if not path:
        return None
    for name in (path, unquote(path)):
        try:
            return z.getinfo(name)
        except KeyError:
            pass
    low = unquote(path).lower()
    return next((i for i in z.infolist() if low in (i.filename.lower(), _member_name(i).lower())), None)


def _xml(z, path):
    """A part as XML; None if there is no such part."""
    info = _info(z, path)
    if info is None:
        return None
    try:
        return ET.fromstring(_part_bytes(z, info, path))
    except ET.ParseError as e:
        raise ToolError(f"{path} is damaged ({e}).") from None


def _rels(z, part):
    """A part's relationships: id -> (target, type, external). Internal targets are part paths."""
    folder, base = posixpath.split(part)
    out = {}
    for rel in _kids(_xml(z, posixpath.join(folder, "_rels", base + ".rels")), "Relationship"):
        target, external = rel.get("Target") or "", rel.get("TargetMode") == "External"
        if not external:
            target = posixpath.normpath(target.lstrip("/") if target.startswith("/")
                                        else posixpath.join(folder, target))
            info = _info(z, target)  # the name the zip uses (targets may be %-encoded or differ in case)
            target = _member_name(info) if info is not None else target
        out[rel.get("Id")] = (target, (rel.get("Type") or "").rsplit("/", 1)[-1], external)
    return out


def _office_main(z):
    return next((t for t, typ, ext in _rels(z, "").values() if typ == "officeDocument" and not ext), "")


def _zip_kind(z):
    """docx, pptx, xlsx or mlx for the Office files and MATLAB live scripts that are zips inside, else zip."""
    kind = {"word": "docx", "ppt": "pptx", "xl": "xlsx"}.get(_office_main(z).split("/", 1)[0].lower())
    if kind:
        return kind
    names = {i.filename.lower() for i in z.infolist()}
    return next((k for k, p in _MAIN.items() if p in names), "zip")


def _main(z, kind):
    main = _office_main(z)
    return main if kind != "mlx" and _info(z, main) is not None else _MAIN[kind]


def _related(rels, rtype):
    return next((t for t, typ, ext in rels.values() if typ == rtype and not ext), None)


def _picture_note(path, alt, file_id, prefix=""):
    """[Picture ...] for a picture inside a file, with the view_file call that shows it."""
    named = f": {alt}" if alt else ""
    kind, base = _kind(path), posixpath.basename(path)
    if kind in ("image", "svg"):
        return f"[Picture{named} — {_call('view_file', file_id, prefix + path)}]"
    if kind == "metafile":
        return f"[Picture{named} ({base}: a Windows metafile, which can't be shown here)]"
    if kind in ("video", "audio"):
        return f"[{'Video' if kind == 'video' else 'Sound recording'}{named} ({base}), which can't be played here]"
    return f"[Embedded file {base}{named} — {_call('get_file_text', file_id, prefix + path)}]"


def _md_table(rows, header=None):
    """Rows of cells as a Markdown table; the first row is the header unless one is given."""
    def cell(c):
        return str(c).strip().replace("|", "\\|").replace("\r", "").replace("\n", "<br>")

    rows = [[cell(c) for c in r] for r in rows if any(str(c).strip() for c in r)]
    if not rows:
        return []
    width = max(len(r) for r in rows + ([header] if header else []))
    if header is None and width == 1:  # a one-column table is a box of text
        return [r[0] for r in rows]
    if header is None:
        header, rows = rows[0], rows[1:]

    def line(r):
        return "| " + " | ".join(list(r) + [""] * (width - len(r))) + " |"

    return [line(header), "|" + "---|" * width] + [line(r) for r in rows]


def _num_text(value):
    """A number as people write it: 3 rather than 3.0, 0.3 rather than 0.30000000000000004."""
    try:
        x = float(value)
    except (TypeError, ValueError):
        return str(value)
    if math.isfinite(x) and x == int(x) and abs(x) < 1e15:
        return str(int(x))
    return f"{x:.15g}"


def _chart_note(z, path):
    """A chart's title and data: Office draws charts itself, so there's no picture of them in the file."""
    root = _xml(z, path)
    if root is None:
        return "[Chart]"

    def points(el):
        cache = _find(el, "numCache", "strCache", "numLit", "strLit")
        pts = sorted((_int(_attr(pt, "idx")), _first(pt, "v").text or "") for pt in _kids(cache, "pt")
                     if _first(pt, "v") is not None)
        return [v for _, v in pts]

    title_el = _find(_find(root, "title"), "rich")
    title = " ".join(t.text.strip() for t in (title_el.iter() if title_el is not None else ())
                     if _local(t.tag) == "t" and t.text and t.text.strip())
    kinds = [_local(e.tag)[:-5] for e in _kids(_find(root, "plotArea")) if _local(e.tag).endswith("Chart")]
    series = []
    for ser in (e for e in root.iter() if _local(e.tag) == "ser"):
        name = " ".join(v.text for v in _first(ser, "tx").iter() if v.text and _local(v.tag) in ("v", "t")) \
            if _first(ser, "tx") is not None else "series"
        xs = points(_first(ser, "cat")) or points(_first(ser, "xVal"))
        ys = [_num_text(v) for v in points(_first(ser, "val")) or points(_first(ser, "yVal"))]
        pairs = [f"{x}: {y}" for x, y in zip_longest(xs, ys, fillvalue="")] if xs else ys
        series.append(f"{name or 'series'}: " + ", ".join(pairs[:60])
                      + (f" ... ({len(pairs)} points)" if len(pairs) > 60 else ""))
    head = f"[Chart ({', '.join(kinds) or 'chart'})" + (f": {title}" if title else "")
    return head + (". Data: " + "; ".join(series) if series else "") + "]"


def _diagram_note(z, path):
    """The text of a SmartArt diagram."""
    root = _xml(z, path)
    texts = [t.text.strip() for t in _walk(root) if _local(t.tag) == "t" and t.text and t.text.strip()]
    return f"[Diagram: {' / '.join(texts)}]" if texts else "[Diagram]"


# Office Math (equations in Word and PowerPoint) as LaTeX
_NARY = {"∑": r"\sum", "∏": r"\prod", "∐": r"\coprod", "∫": r"\int", "∬": r"\iint", "∭": r"\iiint",
         "∮": r"\oint", "⋃": r"\bigcup", "⋂": r"\bigcap", "⋁": r"\bigvee", "⋀": r"\bigwedge"}
_ACCENTS = {"\u0302": r"\hat", "\u0303": r"\tilde", "\u0304": r"\bar", "\u0305": r"\bar", "\u20d7": r"\vec",
            "\u0307": r"\dot", "\u0308": r"\ddot", "\u030c": r"\check", "\u0301": r"\acute", "\u0300": r"\grave",
            "\u0306": r"\breve"}
_FUNCTIONS = {"sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh",
              "coth", "log", "ln", "lg", "exp", "lim", "max", "min", "sup", "inf", "det", "dim", "ker", "deg",
              "arg", "gcd"}
_BRACKETS = {"{": r"\{", "}": r"\}", "": ".", "⟨": r"\langle", "⟩": r"\rangle", "〈": r"\langle",
             "〉": r"\rangle", "‖": r"\|", "⌊": r"\lfloor", "⌋": r"\rfloor", "⌈": r"\lceil", "⌉": r"\rceil"}


def _omml(el):
    """LaTeX for an Office Math element."""
    if el is None:
        return ""
    tag = _local(el.tag)

    def part(name):
        return _omml(_first(el, name))

    def prop(name, default=None):
        value = _attr(_find(_first(el, tag + "Pr"), name), "val")
        return default if value is None else value

    if tag == "r":
        text = "".join(t.text or "" for t in _kids(el, "t"))
        return text.replace("{", r"\{").replace("}", r"\}").replace("%", r"\%")
    if tag == "oMathPara":
        return r" \\ ".join(_omml(m) for m in _kids(el, "oMath"))
    if tag == "f":
        num, den = part("num"), part("den")
        if prop("type") == "lin":
            return f"{num}/{den}"
        return rf"{{{num} \atop {den}}}" if prop("type") == "noBar" else rf"\frac{{{num}}}{{{den}}}"
    if tag in ("sSup", "sSub", "sSubSup", "sPre"):
        sub = f"_{{{part('sub')}}}" if tag != "sSup" else ""
        sup = f"^{{{part('sup')}}}" if tag != "sSub" else ""
        return f"{{}}{sub}{sup}{{{part('e')}}}" if tag == "sPre" else f"{{{part('e')}}}{sub}{sup}"
    if tag == "rad":
        degree = "" if prop("degHide") in _ON else part("deg").strip()
        return (rf"\sqrt[{degree}]" if degree else r"\sqrt") + f"{{{part('e')}}}"
    if tag == "nary":
        char = prop("chr", "∫")
        sub = "" if prop("subHide") in _ON else part("sub")
        sup = "" if prop("supHide") in _ON else part("sup")
        return (_NARY.get(char, char) + (f"_{{{sub}}}" if sub else "") + (f"^{{{sup}}}" if sup else "")
                + " " + part("e"))
    if tag == "d":
        begin, end, sep = prop("begChr", "("), prop("endChr", ")"), prop("sepChr", "|")
        inner = f" {sep} ".join(_omml(e) for e in _kids(el, "e"))
        return rf"\left{_BRACKETS.get(begin, begin)} {inner} \right{_BRACKETS.get(end, end)}"
    if tag == "func":
        name = part("fName").strip()
        return ("\\" + name if name in _FUNCTIONS else name) + " " + part("e")
    if tag in ("limLow", "limUpp"):
        base = part("e").strip()
        base = "\\" + base if base in _FUNCTIONS else base
        return base + ("_" if tag == "limLow" else "^") + f"{{{part('lim')}}}"
    if tag == "acc":
        return _ACCENTS.get(prop("chr", "\u0302"), r"\hat") + f"{{{part('e')}}}"
    if tag == "bar":
        return (r"\overline" if prop("pos", "bot") == "top" else r"\underline") + f"{{{part('e')}}}"
    if tag == "groupChr":
        top = prop("pos", "bot") == "top" or prop("chr", "\u23df") == "\u23de"
        return (r"\overbrace" if top else r"\underbrace") + f"{{{part('e')}}}"
    if tag == "m":
        rows = (" & ".join(_omml(e) for e in _kids(row, "e")) for row in _kids(el, "mr"))
        return r"\begin{matrix} " + r" \\ ".join(rows) + r" \end{matrix}"
    if tag == "eqArr":
        return r"\begin{aligned} " + r" \\ ".join(_omml(e) for e in _kids(el, "e")) + r" \end{aligned}"
    if tag.endswith("Pr"):
        return ""
    return "".join(_omml(c) for c in el)


# Old documents type Greek letters and math signs in the Symbol font, and bullets in Wingdings
_SYMBOL = {**dict(zip(range(0x41, 0x5B), "ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ")),
           **dict(zip(range(0x61, 0x7B), "αβχδεφγηιϕκλμνοπθρστυϖωξψζ")),
           0x22: "∀", 0x24: "∃", 0x2D: "−", 0x40: "≅", 0x5E: "⊥", 0x7E: "∼", 0xA2: "′", 0xA3: "≤", 0xA5: "∞",
           0xAB: "↔", 0xAC: "←", 0xAD: "↑", 0xAE: "→", 0xAF: "↓", 0xB0: "°", 0xB1: "±", 0xB2: "″", 0xB3: "≥",
           0xB4: "×", 0xB5: "∝", 0xB6: "∂", 0xB7: "•", 0xB8: "÷", 0xB9: "≠", 0xBA: "≡", 0xBB: "≈", 0xBC: "…",
           0xC6: "∅", 0xC7: "∩", 0xC8: "∪", 0xC9: "⊃", 0xCA: "⊇", 0xCC: "⊂", 0xCD: "⊆", 0xCE: "∈", 0xCF: "∉",
           0xD1: "∇", 0xD6: "√", 0xD7: "⋅", 0xD9: "∧", 0xDA: "∨", 0xDB: "⇔", 0xDC: "⇐", 0xDE: "⇒", 0xE5: "∑",
           0xF2: "∫"}
_WINGDINGS = {0x6C: "●", 0x6E: "■", 0x6F: "□", 0x71: "❑", 0x76: "❖", 0x9F: "•", 0xA7: "▪", 0xA8: "◻",
              0xD8: "➢", 0xE0: "→", 0xE8: "➔", 0xF0: "⇨", 0xFB: "✗", 0xFC: "✓", 0xFE: "☑"}


def _symbol_char(code, font):
    code = code - 0xF000 if code >= 0xF000 else code
    font = (font or "").lower()
    if font == "symbol":
        return _SYMBOL.get(code, chr(code))
    if font.startswith("wingdings"):
        return _WINGDINGS.get(code, "•")
    return chr(code)


def _number_format(n, fmt):
    """A list number as Word shows it: 3, c, C, iii, III or 03."""
    if fmt in ("lowerLetter", "upperLetter") and n > 0:  # after z Word goes on aa, bb, cc
        letters = chr(97 + (n - 1) % 26) * ((n - 1) // 26 + 1)
        return letters.upper() if fmt == "upperLetter" else letters
    if fmt in ("lowerRoman", "upperRoman"):
        roman = ""
        for value, letters in ((1000, "M"), (900, "CM"), (500, "D"), (400, "CD"), (100, "C"), (90, "XC"),
                               (50, "L"), (40, "XL"), (10, "X"), (9, "IX"), (5, "V"), (4, "IV"), (1, "I")):
            while n >= value:
                roman, n = roman + letters, n - value
        return roman if fmt == "upperRoman" else roman.lower()
    return f"{n:02d}" if fmt == "decimalZero" else str(n)


class _Word:
    """A Word document or a MATLAB live script (both are WordprocessingML) as Markdown."""

    def __init__(self, z, part, file_id, prefix="", mlx=False):
        self.z, self.part, self.file_id, self.prefix, self.mlx = z, part, file_id, prefix, mlx
        self.rels = _rels(z, part)
        self.styles, self.numbering, self.counters = {}, {}, {}
        self.notes, self.note_texts, self.pictures = [], {}, set()
        if not mlx:
            self._load_styles()
            self._load_numbering()

    def text(self):
        root = _xml(self.z, self.part)
        if root is None:
            raise ToolError(f"{self.part} is missing, so this file can't be read.")
        body = _first(root, "body")
        lines = self.blocks(body if body is not None else root)
        if self.notes:
            lines += ["", "Notes:"] + self.notes
        folder = "media/" if self.mlx else posixpath.dirname(self.part) + "/media/"
        others = sorted(m for m in _members(self.z)
                        if m.startswith(folder) and m not in self.pictures and _kind(m) in ("image", "svg"))
        if others:
            lines += ["", "Other pictures in the file (in headers and footers, or not placed in the text):"]
            lines += [_picture_note(m, "", self.file_id, self.prefix) for m in others]
        return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()

    def _load_styles(self):
        for s in _kids(_xml(self.z, _related(self.rels, "styles")), "style"):
            name = (_attr(_first(s, "name"), "val") or "").lower()
            m = re.fullmatch(r"heading (\d)", name)
            ppr = _first(s, "pPr")
            outline = _int(_attr(_first(ppr, "outlineLvl"), "val"), 9)
            num = _first(ppr, "numPr")
            self.styles[_attr(s, "styleId")] = {
                "level": int(m.group(1)) if m else 1 if name == "title" else outline + 1 if outline < 9 else None,
                "num": ((_attr(_first(num, "numId"), "val"), _attr(_first(num, "ilvl"), "val"))
                        if num is not None else None),
                "toc": name.startswith("toc") or None,
                "based": _attr(_first(s, "basedOn"), "val")}

    def _style(self, style_id, key):
        """A style's heading level, list or table-of-contents mark, also from the styles it is based on."""
        for _ in range(10):
            s = self.styles.get(style_id)
            if s is None:
                return None
            if s[key] is not None:
                return s[key]
            style_id = s["based"]
        return None

    def _load_numbering(self):
        root = _xml(self.z, _related(self.rels, "numbering"))

        def level(lvl, old=("decimal", "", 1)):
            return (_attr(_first(lvl, "numFmt"), "val") or old[0], _attr(_first(lvl, "lvlText"), "val") or old[1],
                    _int(_attr(_first(lvl, "start"), "val"), old[2]))

        abstract = {_attr(a, "abstractNumId"): {_int(_attr(lvl, "ilvl")): level(lvl) for lvl in _kids(a, "lvl")}
                    for a in _kids(root, "abstractNum")}
        for n in _kids(root, "num"):
            levels = dict(abstract.get(_attr(_first(n, "abstractNumId"), "val"), {}))
            for o in _kids(n, "lvlOverride"):
                i = _int(_attr(o, "ilvl"))
                old = levels.get(i, ("decimal", "", 1))
                if _first(o, "lvl") is not None:
                    old = level(_first(o, "lvl"), old)
                start = _attr(_first(o, "startOverride"), "val")
                levels[i] = old[:2] + (_int(start, old[2]) if start is not None else old[2],)
            self.numbering[_attr(n, "numId")] = levels

    def _list_label(self, num_id, ilvl):
        """'- ', or the number as Word shows it ('2. ', 'b) '), for a list paragraph; None if it isn't one."""
        if num_id in (None, "0"):
            return None
        level = _int(ilvl)
        indent = "  " * min(level, 8)
        levels = self.numbering.get(num_id)
        if levels is None:  # live scripts have no numbering part
            return indent + "- "
        fmt, text, start = levels.get(level, ("bullet", "", 1))
        if fmt == "bullet":
            return indent + "- "
        counts = self.counters.setdefault(num_id, {})
        counts[level] = counts.get(level, start - 1) + 1
        for deeper in [k for k in counts if k > level]:
            del counts[deeper]
        if fmt == "none":
            return indent

        def number(m):
            i = int(m.group(1)) - 1
            f, _, s = levels.get(i, ("decimal", "", 1))
            return _number_format(counts.get(i, s), f)

        return f"{indent}{re.sub(r'%(\d)', number, text).strip() or str(counts[level]) + '.'} "

    def blocks(self, el):
        """Markdown lines for the paragraphs and tables in el."""
        out, code, last = [], [], None

        def flush():
            if code:
                out.extend(["```matlab", *code, "```", ""])
                code.clear()

        for child in _kids(el):
            tag = _local(child.tag)
            if tag == "p":
                kind, text = self.paragraph(child)
                if kind == "code":
                    code.append(text)
                    continue
                flush()
                if kind == "skip":
                    continue
                if last == "list" and kind != "list":
                    out.append("")
                out += [text] if kind == "list" else [text, ""]
                last = kind
            elif tag == "tbl":
                flush()
                out += [""] + self.table(child) + [""]
                last = "table"
            elif tag in ("sdt", "customXml", "ins", "moveTo", "smartTag", "AlternateContent"):
                flush()
                out += self.blocks(_first(child, "sdtContent") if tag == "sdt"
                                   else _choice(child) if tag == "AlternateContent" else child)
        flush()
        return out

    def paragraph(self, p):
        """(kind, text) of a paragraph; kind is heading, list, code, text or skip."""
        ppr = _first(p, "pPr")
        if ppr is None:  # live scripts put some paragraph styles in an mc:AlternateContent
            ppr = _first(_choice(_first(p, "AlternateContent")), "pPr")
        style = _attr(_first(ppr, "pStyle"), "val") or ""
        if self.mlx:
            if style == "code":
                return "code", self.inline(p).rstrip("\r\n")
            if style.startswith("TOC"):
                return "skip", ""
            level = {"title": 1, "heading": 2, "heading2": 3, "heading3": 4}.get(style)
        else:
            if self._style(style, "toc"):
                return "skip", ""
            outline = _int(_attr(_first(ppr, "outlineLvl"), "val"), 9)
            level = outline + 1 if outline < 9 else self._style(style, "level")
        text = self.inline(p).strip()
        if not text:
            return "skip", ""
        num = _first(ppr, "numPr")
        ids = ((_attr(_first(num, "numId"), "val"), _attr(_first(num, "ilvl"), "val")) if num is not None
               else self._style(style, "num") or (None, None))
        label = self._list_label(*ids)
        if level:  # numbered headings ('2.1 Method') keep their number
            number = (label or "").strip()
            return "heading", "#" * min(level, 6) + " " + (number + " " if number not in ("", "-") else "") + \
                " ".join(text.split())
        return ("list", label + text) if label is not None else ("text", text)

    def inline(self, el):
        out = []
        for child in _kids(el):
            tag = _local(child.tag)
            if tag == "r":
                out.append(self.run(child))
            elif tag == "hyperlink":
                text = self.inline(child)
                target = self.rels.get(_rid(child))
                url = target[0] if target and target[2] else _attr(child, "docLocation") or ""
                out.append(f"[{text}]({url})" if url.startswith(("http:", "https:", "mailto:")) and text.strip()
                           else text)
            elif tag in ("oMath", "oMathPara"):
                latex = _omml(child).strip()
                out.append(f"$${latex}$$" if tag == "oMathPara" else f"${latex}$")
            elif tag == "customXml":
                out.append(self.custom(child))
            elif tag == "AlternateContent":
                out.append(self.inline(_choice(child)))
            elif tag in ("ins", "moveTo", "smartTag", "sdt", "sdtContent", "fldSimple", "dir", "bdo"):
                out.append(self.inline(child))
        return "".join(out)

    def custom(self, el):
        """MATLAB's equations and pictures; in Word, custom XML only wraps text."""
        element = _attr(el, "element")
        attrs = {_attr(a, "name"): _attr(a, "val") for a in _kids(_first(el, "customXmlPr"), "attr")}
        if element == "equation":
            latex = self.inline(el).strip()
            return f"$${latex}$$" if attrs.get("displayStyle") == "true" else f"${latex}$"
        if element == "image":
            return self.picture(self.rels.get(attrs.get("relationshipId")), attrs.get("altText") or "") or "[Picture]"
        return self.inline(el)

    def run(self, r):
        rpr = _first(r, "rPr")
        fonts = _first(rpr, "rFonts")
        font = _attr(fonts, "ascii") or _attr(fonts, "hAnsi") or ""
        out = []
        for child in _kids(r):
            tag = _local(child.tag)
            if tag == "t":
                text = child.text or ""
                out.append("".join(_symbol_char(ord(c), font) for c in text) if font.lower() == "symbol" else text)
            elif tag == "tab":
                out.append("\t")
            elif tag in ("br", "cr"):
                out.append("\n")
            elif tag == "noBreakHyphen":
                out.append("-")
            elif tag == "sym":
                try:
                    out.append(_symbol_char(int(_attr(child, "char") or "", 16), _attr(child, "font")))
                except ValueError:
                    pass
            elif tag == "drawing":
                out.append(self.drawing(child))
            elif tag in ("pict", "object"):
                out.append(self.vml(child))
            elif tag in ("footnoteReference", "endnoteReference"):
                out.append(self.note(child, tag[:-len("Reference")]))
            elif tag == "AlternateContent":
                out.append(self.run(_choice(child)))
        text = "".join(out)
        align = _attr(_first(rpr, "vertAlign"), "val")
        if align in ("superscript", "subscript") and text.strip():
            mark = "sup" if align == "superscript" else "sub"
            text = f"<{mark}>{text}</{mark}>"
        return text

    def picture(self, target, alt=""):
        if not target:
            return ""
        path, _, external = target
        if external:
            return f"[Picture{': ' + alt if alt else ''}, linked from outside the file: {path}]"
        self.pictures.add(path)
        return _picture_note(path, alt, self.file_id, self.prefix)

    def drawing(self, d):
        """The pictures, charts, diagrams and text boxes in a w:drawing."""
        doc_pr = _find(d, "docPr")
        alt = " ".join((_attr(doc_pr, "descr") or _attr(doc_pr, "title") or "").split())
        out = []

        def walk(el):
            for c in _kids(el):
                tag = _local(c.tag)
                if tag == "txbxContent":
                    text = " ".join(line for line in self.blocks(c) if line.strip())
                    out.append(f"[Text box: {text}]" if text else "")
                elif tag == "AlternateContent":
                    walk(_choice(c))
                elif tag == "blip":
                    out.append(self.picture(self.rels.get(_rid(c, "embed") or _rid(c, "link")), alt))
                elif tag == "chart":
                    target = self.rels.get(_rid(c))
                    out.append(_chart_note(self.z, target[0]) if target else "[Chart]")
                elif tag == "relIds":
                    target = self.rels.get(_rid(c, "dm"))
                    out.append(_diagram_note(self.z, target[0]) if target else "[Diagram]")
                else:
                    walk(c)

        walk(d)
        return " ".join(x for x in out if x)

    def vml(self, el):
        """Old-style (VML) pictures and text boxes, and embedded objects such as equations."""
        ole = _find(el, "OLEObject")
        prog = _attr(ole, "ProgID") or ""
        if prog.lower().startswith("equation"):
            return f"[Equation ({prog} object), which can't be read or shown here]"
        out = []

        def walk(node):
            for c in _kids(node):
                tag = _local(c.tag)
                if tag == "txbxContent":
                    text = " ".join(line for line in self.blocks(c) if line.strip())
                    out.append(f"[Text box: {text}]" if text else "")
                elif tag == "imagedata":
                    alt = _attr(c, "title") or _attr(node, "alt") or ""
                    out.append(self.picture(self.rels.get(_rid(c) or _rid(c, "pict")), alt))
                else:
                    walk(c)

        walk(el)
        if ole is not None:
            target = self.rels.get(_rid(ole))
            if target and not target[2] and _kind(target[0]) in _CONTAINERS:
                out.append(f"[Embedded {prog or 'file'} — "
                           f"{_call('get_file_text', self.file_id, self.prefix + target[0])}]")
            else:
                out.append(f"[Embedded {prog or 'object'}, which can't be read here]")
        return " ".join(x for x in out if x)

    def note(self, ref, kind):
        """A footnote or endnote mark; the note itself goes to the end."""
        texts = self.note_texts.get(kind)
        if texts is None:
            texts, part = {}, _related(self.rels, kind + "s")
            root = _xml(self.z, part)
            if root is not None:
                rels, self.rels = self.rels, _rels(self.z, part)
                try:
                    for n in _kids(root, kind):
                        texts[_attr(n, "id")] = " ".join(line for line in self.blocks(n) if line.strip())
                finally:
                    self.rels = rels
            self.note_texts[kind] = texts
        self.notes.append(f"[^{len(self.notes) + 1}]: {texts.get(_attr(ref, 'id'), '')}")
        return f"[^{len(self.notes)}]"

    def table(self, tbl):
        def skipped(pr, name):  # grid columns a row leaves out or a cell spans (Word allows 63 columns)
            return min(max(_int(_attr(_first(pr, name), "val")), 0), 63)

        rows = []
        for tr in _wrapped(tbl, "tr"):
            trpr = _first(tr, "trPr")
            cells = [""] * skipped(trpr, "gridBefore")
            for tc in _wrapped(tr, "tc"):
                pr = _first(tc, "tcPr")
                merge = _first(pr, "vMerge")
                below = merge is not None and _attr(merge, "val") != "restart"  # a merged cell's lower part
                cells.append("" if below else "\n".join(line for line in self.blocks(tc) if line.strip()))
                cells += [""] * max(skipped(pr, "gridSpan") - 1, 0)
            rows.append(cells + [""] * skipped(trpr, "gridAfter"))
        return _md_table(rows)


def _drawing_text(p):
    """A DrawingML paragraph's text (PowerPoint, text in charts and Excel drawings)."""
    out = []
    for c in _kids(p):
        tag = _local(c.tag)
        if tag in ("r", "fld"):
            t = _first(c, "t")
            text = (t.text or "") if t is not None else ""
            shift = _int(_attr(_first(c, "rPr"), "baseline"))
            if text.strip() and shift:
                text = f"<sup>{text}</sup>" if shift > 0 else f"<sub>{text}</sub>"
            out.append(text)
        elif tag == "br":
            out.append("\n")
        elif tag == "m":  # an equation (a14:m)
            out.append(f"${_omml(_find(c, 'oMathPara', 'oMath')).strip()}$")
        elif tag == "AlternateContent":
            out.append(_drawing_text(_choice(c)))
    return "".join(out)


def _drawing_lines(body, bullets=False):
    """DrawingML paragraphs as lines, bullet points with '- '."""
    lines = []
    for p in _kids(body, "p"):
        text = _drawing_text(p).strip()
        if not text:
            continue
        ppr = _first(p, "pPr")
        marked = _first(ppr, "buChar") is not None or _first(ppr, "buAutoNum") is not None
        if marked or (bullets and _first(ppr, "buNone") is None):
            text = "  " * min(_int(_attr(ppr, "lvl")), 8) + "- " + text
        lines.append(text)
    return lines


def _slide_lines(z, path, number, file_id, prefix):
    root = _xml(z, path)
    if root is None:
        return [f"## Slide {number}", "(This slide is missing from the file.)"]
    rels = _rels(z, path)
    title, lines = [], []

    def add(*items):
        lines.extend(x for x in items if x is not None)

    def picture(target, alt=""):
        if not target:
            return None
        if target[2]:
            return f"[Picture, linked from outside the file: {target[0]}]"
        return _picture_note(target[0], alt, file_id, prefix)

    def shapes(group):
        for sh in _kids(group):
            tag = _local(sh.tag)
            if tag == "AlternateContent":
                shapes(_choice(sh))
            elif tag == "grpSp":
                shapes(sh)
            elif tag == "sp":
                ph = _find(_first(sh, "nvSpPr"), "ph")
                kind = _attr(ph, "type") if ph is not None else None
                if kind in ("sldNum", "dt", "ftr", "hdr"):
                    continue
                text = _drawing_lines(_first(sh, "txBody"),
                                      bullets=ph is not None and kind not in ("title", "ctrTitle", "subTitle"))
                if kind in ("title", "ctrTitle") and not title:
                    title.append(" ".join(" ".join(text).split()))
                else:
                    add(*text)
                fill = _find(_first(sh, "spPr"), "blip")  # a picture filling a shape
                if fill is not None:
                    add(picture(rels.get(_rid(fill, "embed"))))
            elif tag == "pic":
                cnv = _find(sh, "cNvPr")
                alt = " ".join((_attr(cnv, "descr") or _attr(cnv, "title") or "").split())
                media = _find(_first(sh, "nvPicPr"), "videoFile", "audioFile", "media")
                if media is not None:
                    target = rels.get(_rid(media, "link") or _rid(media, "embed"))
                    what = "Sound recording" if _local(media.tag) == "audioFile" else "Video"
                    add(f"[{what} in the slide{': ' + target[0] if target else ''}, which can't be played here]")
                blip = _find(sh, "blip")
                add(picture(rels.get(_rid(blip, "embed") or _rid(blip, "link")), alt))
            elif tag == "graphicFrame":
                data = _find(sh, "graphicData")
                table = _find(data, "tbl")
                if table is not None:
                    add("", *_md_table([[" ".join(_drawing_lines(_first(tc, "txBody"))) for tc in _kids(tr, "tc")]
                                        for tr in _kids(table, "tr")]), "")
                for el in _walk(data):
                    t = _local(el.tag)
                    target = rels.get(_rid(el, "dm" if t == "relIds" else "id"))
                    if t == "chart":
                        add(_chart_note(z, target[0]) if target else "[Chart]")
                    elif t == "relIds":
                        add(_diagram_note(z, target[0]) if target else "[Diagram]")
                    elif t == "oleObj":
                        prog = _attr(el, "progId") or "object"
                        if prog.lower().startswith("equation"):
                            add(f"[Equation ({prog} object), which can't be read or shown here]")
                        elif target and not target[2] and _kind(target[0]) in _CONTAINERS:
                            add(f"[Embedded {prog} — {_call('get_file_text', file_id, prefix + target[0])}]")
                        else:
                            add(f"[Embedded {prog}, which can't be read here]")

    shapes(_find(_first(root, "cSld"), "spTree"))
    spoken = []
    notes = _xml(z, _related(rels, "notesSlide"))
    for sh in _walk(notes):
        if _local(sh.tag) == "sp" and _attr(_find(_first(sh, "nvSpPr"), "ph"), "type") == "body":
            spoken += _drawing_lines(_first(sh, "txBody"))
    head = (f"## Slide {number}" + (f": {title[0]}" if title and title[0] else "")
            + (" (hidden slide)" if root.get("show") in ("0", "false") else ""))
    return [head] + lines + (["", "Speaker notes:"] + spoken if spoken else [])


def _pptx_text(z, file_id, prefix=""):
    main = _main(z, "pptx")
    root, rels = _xml(z, main), _rels(z, main)
    slides = [rels[r][0] for r in (_rid(s) for s in _kids(_first(root, "sldIdLst"), "sldId")) if r in rels]
    out = [f"PowerPoint presentation with {len(slides)} slide{'' if len(slides) == 1 else 's'}: text, tables, "
           "chart data, pictures and speaker notes, slide by slide. Drawings made of PowerPoint shapes appear "
           "only as their text."]
    for n, path in enumerate(slides, 1):
        out += [""] + _slide_lines(z, path, n, file_id, prefix)
    return "\n".join(out)


_DATE_FORMATS = set(range(14, 18)) | set(range(27, 37)) | set(range(50, 59))
_TIME_FORMATS = {18, 19, 20, 21, 45, 46, 47}
_XL_ESCAPE = re.compile(r"_x([0-9A-Fa-f]{4})_")
_MAX_ROWS = 100_000
_MAX_CELLS = 300_000  # values read from one sheet: more than any reading of it can show
_DENSE_CELLS = 1_000_000  # a sheet whose table would have more cells lists each row's cells instead


def _xl_unescape(text):
    return _XL_ESCAPE.sub(lambda m: chr(int(m.group(1), 16)), text or "")


def _xl_text(el):
    """A string item's text: plain or in rich runs, phonetic hints aside."""
    parts = [t.text or "" for t in _kids(el, "t")] + [t.text or "" for r in _kids(el, "r") for t in _kids(r, "t")]
    return _xl_unescape("".join(parts))


def _format_kind(fid, code):
    """'date', 'time', 'elapsed' ([h]:mm), 'datetime' or 'percent' for an Excel number format; None for plain
    numbers."""
    if code is None:
        return ("date" if fid in _DATE_FORMATS else "elapsed" if fid == 46 else "time" if fid in _TIME_FORMATS
                else "datetime" if fid == 22 else "percent" if fid in (9, 10) else None)
    first = code.split(";")[0]
    elapsed = bool(re.search(r"\[(h+|m+|s+)\]", first, re.I))  # [h]:mm counts hours past 24
    bare = re.sub(r"\[(h+|m+|s+)\]", r"\1", first, flags=re.I)
    bare = re.sub(r'"[^"]*"|\[[^\]]*\]|\\.|[_*].', "", bare).lower()
    has_date = bool(re.search(r"[dy]", bare)) or ("m" in bare and not re.search(r"[hs]", bare))
    has_time = bool(re.search(r"[hs]", bare))
    if has_date or has_time:
        return ("datetime" if has_date and has_time else "date" if has_date
                else "elapsed" if elapsed else "time")
    return "percent" if "%" in bare else None


def _excel_date(x, kind, date1904):
    if not math.isfinite(x) or abs(x) > 2_958_466:  # past the year 9999: Excel shows ####
        return _num_text(x)
    seconds = round(x * 86400)
    if kind in ("time", "elapsed"):
        if kind == "time":
            seconds %= 86400  # the time of day, also of a date and time shown as a time
        return f"{seconds // 3600:02d}:{seconds // 60 % 60:02d}:{seconds % 60:02d}"
    if not date1904 and 1 <= x < 60:  # Excel counts a 29 February 1900 that never was
        seconds += 86400
    try:
        moment = (datetime(1904, 1, 1) if date1904 else datetime(1899, 12, 30)) + timedelta(seconds=seconds)
    except (OverflowError, ValueError):
        return _num_text(x)
    if kind == "date":
        return moment.strftime("%Y-%m-%d")
    return moment.strftime("%Y-%m-%d %H:%M:%S" if moment.second else "%Y-%m-%d %H:%M")


def _column_letters(n):
    letters = ""
    while n > 0:
        n, r = divmod(n - 1, 26)
        letters = chr(65 + r) + letters
    return letters


def _column_number(letters):
    n = 0
    for ch in letters.upper():
        n = n * 26 + ord(ch) - 64
    return n


def _cell_value(c, strings, formats, date1904):
    kind = c.get("t") or "n"
    if kind == "inlineStr":
        return _xl_text(_first(c, "is"))
    v = _first(c, "v")
    raw = v.text if v is not None else None
    if raw is None:
        return ""
    if kind == "s":
        i = _int(raw, -1)
        return strings[i] if 0 <= i < len(strings) else ""
    if kind == "b":
        return "TRUE" if raw.strip() in _ON else "FALSE"
    if kind in ("str", "e", "d"):
        return _xl_unescape(raw)
    style = _int(c.get("s"))
    fmt = formats[style] if 0 <= style < len(formats) else None
    try:
        x = float(raw)
    except ValueError:
        return raw
    if fmt in ("date", "time", "elapsed", "datetime"):
        return _excel_date(x, fmt, date1904)
    return _num_text(x * 100) + "%" if fmt == "percent" else _num_text(x)


def _sheet_rows(z, path):
    """A worksheet's rows one at a time, so that a big sheet is never in memory as a whole."""
    info = _info(z, path)
    if info is None:
        return
    if info.flag_bits & 0x1:
        raise ToolError(f"{path} is password-protected, so it can't be read.")
    parser, total = ET.XMLPullParser(events=("end",)), 0
    with z.open(info) as f:
        while chunk := f.read(1 << 20):
            total += len(chunk)
            if total > _MAX_PART:
                raise ToolError(f"{path} unpacks to more than {_size(_MAX_PART)}, more than this server reads.")
            try:
                parser.feed(chunk)
                events = list(parser.read_events())
            except ET.ParseError as e:
                raise ToolError(f"{path} is damaged ({e}).") from None
            for _, el in events:
                if _local(el.tag) == "row":
                    yield el
                    el.clear()


def _sheet_lines(z, path, strings, formats, date1904):
    """A worksheet as a table with Excel's column letters and row numbers, and its formulas."""
    cells, formulas, row_number, cut = {}, [], 0, None
    for row in _sheet_rows(z, path):
        row_number = _int(_attr(row, "r"), row_number + 1)
        if row_number > _MAX_ROWS:
            cut = f"[Only rows 1 to {_MAX_ROWS} are read.]"
            break
        col = 0
        for c in _kids(row, "c"):
            m = re.fullmatch(r"\$?([A-Za-z]{1,3})\$?\d+", c.get("r") or "")
            col = _column_number(m.group(1)) if m else col + 1
            value = _cell_value(c, strings, formats, date1904)
            if value != "":
                cells[(row_number, col)] = value
            f = _first(c, "f")
            if f is not None and f.text and len(formulas) <= 200:
                formulas.append(f"{_column_letters(col)}{row_number}: ={f.text}")
        if len(cells) >= _MAX_CELLS:
            cut = f"[Only rows 1 to {row_number} are shown: the sheet has more values than one reading can hold.]"
            break
    if not cells:
        return [f"(Rows 1 to {_MAX_ROWS} are empty; later rows aren't read.)" if cut else "(empty)"]
    first, last = min(c for _, c in cells), max(c for _, c in cells)
    rows = sorted({r for r, _ in cells})
    if (last - first + 1) * len(rows) <= _DENSE_CELLS:
        header = [""] + [_column_letters(c) for c in range(first, last + 1)]
        lines = _md_table([[str(r)] + [cells.get((r, c), "") for c in range(first, last + 1)] for r in rows], header)
    else:  # wide and sparse: a table would be mostly empty cells
        by_row = {}
        for (r, c), value in sorted(cells.items()):
            by_row.setdefault(r, []).append(f"{_column_letters(c)}{r}: {value}")
        lines = ["(A wide sheet with few values: each row's cells by name.)"] + ["; ".join(v) for v in by_row.values()]
    if cut:
        lines.append(cut)
    if formulas:
        lines += ["", "Formulas (the table shows their values): " + "; ".join(formulas[:200])
                  + (" ..." if len(formulas) > 200 else "")]
    return lines


def _xl_drawing_lines(z, sheet, file_id, prefix):
    """The pictures, charts and text boxes placed on a sheet."""
    lines = []
    for target, typ, external in _rels(z, sheet).values():
        if typ != "drawing" or external:
            continue
        root, rels = _xml(z, target), _rels(z, target)
        for el in _walk(root):  # not el.iter(): newer charts come with an 'isn't available' text box as Fallback
            tag = _local(el.tag)
            if tag == "pic":
                cnv = _find(el, "cNvPr")
                blip = _find(el, "blip")
                t = rels.get(_rid(blip, "embed"))
                if t and not t[2]:
                    lines.append(_picture_note(t[0], " ".join((_attr(cnv, "descr") or "").split()), file_id, prefix))
            elif tag == "chart":
                t = rels.get(_rid(el))
                lines.append(_chart_note(z, t[0]) if t else "[Chart]")
            elif tag == "sp":
                text = " ".join(_drawing_lines(_first(el, "txBody")))
                if text:
                    lines.append(f"[Text box: {text}]")
    return lines


def _xlsx_text(z, file_id, prefix=""):
    main = _main(z, "xlsx")
    root, rels = _xml(z, main), _rels(z, main)
    date1904 = (_attr(_first(root, "workbookPr"), "date1904") or "").lower() in _ON
    strings = [_xl_text(si) for si in _kids(_xml(z, _related(rels, "sharedStrings")), "si")]
    styles = _xml(z, _related(rels, "styles"))
    codes = {_int(_attr(f, "numFmtId"), -1): _attr(f, "formatCode") or ""
             for f in _kids(_first(styles, "numFmts"), "numFmt")}
    formats = [_format_kind(fid, codes.get(fid))
               for fid in (_int(_attr(xf, "numFmtId")) for xf in _kids(_first(styles, "cellXfs"), "xf"))]
    sheets = _kids(_first(root, "sheets"), "sheet")
    out = [f"Excel workbook with {len(sheets)} sheet{'' if len(sheets) == 1 else 's'}, each as a table with "
           "Excel's column letters and row numbers."]
    for sheet in sheets:
        target = rels.get(_rid(sheet))
        hidden = " (hidden sheet)" if _attr(sheet, "state") in ("hidden", "veryHidden") else ""
        out += ["", f"## Sheet: {_attr(sheet, 'name') or '?'}{hidden}"]
        if not target or target[2]:
            out.append("(This sheet is missing from the file.)")
            continue
        if target[1] == "worksheet":
            out += _sheet_lines(z, target[0], strings, formats, date1904)
        out += _xl_drawing_lines(z, target[0], file_id, prefix)
    return "\n".join(out)


def _peek(z, info):
    """The first bytes of a zip member, or None if it can't be unpacked (encrypted, damaged)."""
    try:
        with z.open(info) as f:
            return f.read(8192)
    except Exception:
        return None


def _zip_text(z, file_id, prefix=""):
    """A zip archive's file list with the call that reads or shows each file, and its small text files."""
    members = _members(z)
    out = [f"Zip archive with {len(members)} file{'' if len(members) == 1 else 's'}:"]
    texts = []
    for name in sorted(members, key=_fold):
        info, kind = members[name], _kind(name)
        if kind is None:  # a name that doesn't tell (README, .sys, .dat ...): its first bytes do
            head = _peek(z, info)
            kind = _sniff(head) if head is not None else None
        if kind in ("image", "svg"):
            how = _call("view_file", file_id, prefix + name)
        elif kind is None or kind in ("video", "audio", "legacy", "metafile"):
            how = "can't be read here"
        else:
            how = _call("get_file_text", file_id, prefix + name)
        out.append(f"- {name}  ({_size(info.file_size)}) — {how}")
        if kind == "text" and info.file_size <= 20_000:
            texts.append(name)
    if texts and sum(members[n].file_size for n in texts) <= 60_000:  # small enough to show right away
        for name in texts:
            try:
                content = _decode(_part_bytes(z, members[name], name))
            except (ToolError, ValueError):  # shown later with get_file_text if at all; never breaks the list
                continue
            out += ["", f"--- {name} ---", content.rstrip()]
    return "\n".join(out)


# ---------- MATLAB data files (.mat, v5 to v7) ----------
_MAT_FORMATS = {1: "b", 2: "B", 3: "h", 4: "H", 5: "i", 6: "I", 7: "f", 9: "d", 12: "q", 13: "Q"}
_MAT_CLASSES = {1: "cell array", 2: "struct", 3: "object", 4: "char", 5: "sparse", 6: "double", 7: "single",
                8: "int8", 9: "uint8", 10: "int16", 11: "uint16", 12: "int32", 13: "uint32", 14: "int64",
                15: "uint64", 16: "function handle", 17: "MATLAB object (string, table, datetime ...)"}
_MAT_MAX_VALUES = 50_000  # numbers, cells and struct elements shown from one file
_MAT_MAX_CHARS = 200_000


def _mat_element(buf, pos, endian):
    """(type, data, position after it) of the MAT data element at pos."""
    first = struct.unpack_from(endian + "I", buf, pos)[0]
    if first >> 16:  # a small element: type and size share one word, the data fits in the next
        return first & 0xFFFF, buf[pos + 4:pos + 4 + min(first >> 16, 4)], pos + 8
    size = struct.unpack_from(endian + "I", buf, pos + 4)[0]
    if pos + 8 + size > len(buf):
        raise ValueError("a data element runs past the end of the file")
    return first, buf[pos + 8:pos + 8 + size], pos + 8 + size + (0 if first == 15 else -size % 8)


def _mat_count(data, dtype):
    code = _MAT_FORMATS.get(dtype)
    return len(data) // struct.calcsize(code) if code else 0


def _mat_values(data, dtype, endian, most=None):
    """The numbers in a MAT data element: all of them, or the first `most`."""
    n = _mat_count(data, dtype)
    if most is not None:
        n = min(n, max(most, 0))
    return list(struct.unpack_from(f"{endian}{n}{_MAT_FORMATS[dtype]}", data)) if n else []


def _mat_number(v):
    if isinstance(v, complex):
        return f"{_num_text(v.real)}{'+' if v.imag >= 0 else '-'}{_num_text(abs(v.imag))}i"
    return _num_text(v)


def _mat_matrix(values, total, dims, indent, budget):
    """A numeric array's values, row by row (MATLAB stores them column by column). values holds the first
    of its total values, as many as the budget allows."""
    if not total:
        return [indent + "(empty)"]
    if budget[0] <= 0 or not values:
        return [indent + "(values left out: this file has more numbers than one answer can hold)"]
    shown = values[:budget[0]]
    budget[0] -= len(shown)
    rows = dims[0] if len(dims) == 2 and dims[0] else 1
    if len(shown) == total and len(dims) == 2 and 1 < rows < total:
        cols = total // rows
        return [indent + " ".join(_mat_number(shown[r + c * rows]) for c in range(cols)) for r in range(rows)]
    text = [_mat_number(v) for v in shown]
    lines = [indent + " ".join(text[i:i + 20]) for i in range(0, len(text), 20)]
    if len(shown) < total or len(dims) > 2:
        lines.append(f"{indent}({len(shown)} of {total} values, in MATLAB's column order)")
    return lines


def _mat_variable(body, endian, budget, name=None, depth=0):
    """Lines for one MATLAB variable: its name, class, size and values."""
    indent = "  " * depth
    if not body:
        return [f"{indent}{name or '?'}: (empty)"]
    _, flags, pos = _mat_element(body, 0, endian)
    _, dims_raw, pos = _mat_element(body, pos, endian)
    _, name_raw, pos = _mat_element(body, pos, endian)
    if name is None and not name_raw.strip(b"\x00"):
        return []  # MATLAB's own bookkeeping, not a variable
    word = struct.unpack_from(endian + "I", flags)[0] if len(flags) >= 4 else 0
    cls, is_complex, is_logical = word & 0xFF, bool(word & 0x800), bool(word & 0x200)
    dims = _mat_values(dims_raw, 5, endian) or [0, 0]
    count = math.prod(dims)
    name = name or name_raw.decode("latin-1").rstrip("\x00")
    head = (f"{indent}{name}: {'logical' if is_logical else _MAT_CLASSES.get(cls, f'class {cls}')}"
            f"{' (complex)' if is_complex else ''}, size {'x'.join(map(str, dims))}")

    def element():
        nonlocal pos
        if pos + 8 > len(body):
            return 0, b""
        dtype, data, pos = _mat_element(body, pos, endian)
        return dtype, data

    if depth > 8:
        return [head + " (nested too deep to show)"]
    if cls == 4:  # text
        dtype, raw = element()
        if dtype == 16:
            chars = raw[:4 * _MAT_MAX_CHARS].decode("utf-8", "replace")[:_MAT_MAX_CHARS]
        elif dtype == 17:
            chars = raw[:2 * _MAT_MAX_CHARS].decode("utf-16-le" if endian == "<" else "utf-16-be", "replace")
        else:
            chars = "".join(chr(v) if 0 <= v < 0x110000 else "?" for v in _mat_values(raw, dtype, endian,
                                                                                      _MAT_MAX_CHARS))
        if len(chars) < count:  # cut short: one run, in the order MATLAB stores it
            return [f"{head}, its first {len(chars)} characters (column by column) = "
                    f"{json.dumps(chars, ensure_ascii=False)}"]
        rows = dims[0] if dims and dims[0] else 1
        lines = [chars[r::rows] for r in range(rows)] if chars else [""]
        if len(lines) == 1:
            return [f"{head} = {json.dumps(lines[0], ensure_ascii=False)}"]
        return [head + ":"] + [f"{indent}  {line}" for line in lines]
    def left_out(k, what):  # True (and a note) when the file ends early or the budget is spent
        if pos + 8 > len(body):
            return True
        if budget[0] <= 0:
            lines.append(f"{indent}  ({what} {k + 1} to {count} left out: this file has more than one answer can "
                         "hold)")
            return True
        budget[0] -= 1
        return False

    if 6 <= cls <= 15:  # numbers
        dtype, raw = element()
        total, values = _mat_count(raw, dtype), _mat_values(raw, dtype, endian, budget[0])
        if is_complex:
            dtype, raw = element()
            values = [complex(a, b) for a, b in zip(values, _mat_values(raw, dtype, endian, budget[0]))]
        return [head + ":"] + _mat_matrix(values, total, dims, indent + "  ", budget)
    if cls == 1:  # cell array
        lines = [head + ":"]
        for k in range(count):
            if left_out(k, "cells"):
                break
            _, cell = element()
            lines += _mat_variable(cell, endian, budget, f"{{{k + 1}}}", depth + 1)
        return lines
    if cls in (2, 3):  # struct, object
        if cls == 3:
            head += f" of class {element()[1].decode('latin-1').rstrip(chr(0))}"
        length = (_mat_values(element()[1], 5, endian) or [0])[0]
        names_raw = element()[1]
        fields = [names_raw[i:i + length].split(b"\x00")[0].decode("latin-1")
                  for i in range(0, len(names_raw), length)] if length > 0 else []
        lines = [f"{head}, fields: {', '.join(fields)}"]
        for k in range(count if fields else 0):
            if left_out(k, "elements"):
                break
            for field in fields:
                _, sub = element()
                lines += _mat_variable(sub, endian, budget, f"({k + 1}).{field}" if count > 1 else f".{field}",
                                       depth + 1)
        return lines
    if cls == 5:  # sparse: row indexes, column starts, values (and imaginary parts)
        most = max(budget[0], 0)
        ir_type, ir = element()
        starts = _mat_values(element()[1], 5, endian)
        rows_at = _mat_values(ir, ir_type, endian, most)
        dtype, raw = element()
        values = _mat_values(raw, dtype, endian, most)
        if is_complex:
            dtype, raw = element()
            values = [complex(a, b) for a, b in zip(values, _mat_values(raw, dtype, endian, most))]
        nonzero = max(min(starts[-1] if starts else 0, _mat_count(ir, ir_type)), 0)
        shown, entries = min(len(rows_at), len(values)), []
        for c in range(len(starts) - 1):
            if starts[c] >= shown:
                break
            entries += [f"({rows_at[k] + 1},{c + 1}) {_mat_number(values[k])}"
                        for k in range(max(starts[c], 0), min(starts[c + 1], shown))]
        budget[0] -= len(entries)
        return ([f"{head}, {nonzero} values that aren't 0" + (f", the first {len(entries)} shown:"
                                                              if len(entries) < nonzero else ":")]
                + [indent + "  " + "  ".join(entries[i:i + 10]) for i in range(0, len(entries), 10)])
    return [head + " (its contents can't be shown here)"]


def _mat_text(data):
    """The variables in a MATLAB .mat file (v5 to v7 format) with their values."""
    if data.startswith(b"MATLAB 7.3 MAT-file"):
        raise ToolError("This .mat file is in MATLAB's v7.3 format (HDF5), which this server can't read. Saved "
                        "again in MATLAB with save(filename, '-v7') it could be read.")
    if len(data) < 136 or not data.startswith(b"MATLAB 5.0 MAT-file"):
        raise ToolError("This isn't a MATLAB .mat file in a format this server reads (v5 to v7).")
    endian = "<" if data[126:128] == b"IM" else ">"
    out = [data[:116].decode("latin-1").rstrip(" \x00"), "", "Variables:"]
    budget, pos = [_MAT_MAX_VALUES], 128
    while pos + 8 <= len(data):
        dtype, body, pos = _mat_element(data, pos, endian)
        if dtype == 15:  # compressed
            unpack = zlib.decompressobj()
            body = unpack.decompress(body, _MAX_PART)
            if unpack.unconsumed_tail:
                raise ToolError("A variable in this .mat file unpacks to more than this server reads.")
            if len(body) < 8:
                continue
            dtype, body, _ = _mat_element(body, 0, endian)
        if dtype == 14:
            out += _mat_variable(body, endian, budget)
    return "\n".join(out)


# ---------- reading any file, or a file inside it ----------
def _refine(kind, data, name):
    """The kind once the bytes are known: sniffed when the name and type don't tell (or the bytes surely
    are a PDF or a zip), and zip-based files told apart by what is inside them."""
    sniffed = _sniff(data)
    if kind == "legacy" and sniffed != "legacy":  # Windows uploads .csv with an Excel type, .rtf with a Word type
        by_name = _kind(name)
        kind = by_name if by_name not in (None, "legacy") else sniffed
    if kind is None or (sniffed in ("pdf", "zip") and kind != sniffed and kind not in _CONTAINERS):
        kind = sniffed
    if kind in _CONTAINERS:
        with _zip(data, name) as z:
            kind = _zip_kind(z)
    return kind


def _resolve(data, kind, name, part):
    """(bytes, kind, label) of the file, or of one of its parts: a file inside a zip archive, Office file or
    live script, such as 'word/media/image1.png'. A part of a part is written 'inner.docx/word/media/image1.png'."""
    kind, label, path = _refine(kind, data, name), name, (part or "").strip().strip("/")
    while path:
        if kind not in _CONTAINERS:
            raise ToolError(f"{label} has no parts: part is for zip archives, Word, PowerPoint and Excel files and "
                            "MATLAB live scripts. Leave it out to read the file itself.")
        with _zip(data, label) as z:
            members = _members(z)
            hit = (path if path in members
                   else next((m for m in sorted(members, key=len, reverse=True) if path.startswith(m + "/")), None)
                   or next((m for m in members if m.lower() == path.lower()), None))
            if hit is None:
                names = sorted(members, key=_fold)
                raise ToolError(f"{label} has no part '{path}'. Its parts are: {', '.join(names[:60])}"
                                + (f" ... ({len(names)} in all)" if len(names) > 60 else ""))
            data = _part_bytes(z, members[hit], f"{hit} in {label}")
        label, path = f"{hit} in {label}", path[len(hit):].strip("/")
        kind = _refine(_kind(hit), data, hit)
    return data, kind, label


def _file_text(data, kind, label, file_id, prefix="", course_id=None):
    """A readable file's text as Markdown."""
    try:
        if kind in _CONTAINERS:
            with _zip(data, label) as z:
                if kind in ("docx", "mlx"):
                    return _Word(z, _main(z, kind), file_id, prefix, mlx=kind == "mlx").text()
                return {"pptx": _pptx_text, "xlsx": _xlsx_text, "zip": _zip_text}[kind](z, file_id, prefix)
        if kind == "mat":
            return _mat_text(data)
    except ToolError:
        raise
    except Exception as e:  # a damaged or unusual file
        raise ToolError(f"{label} could not be read ({type(e).__name__}: {e}); the file may be damaged.") from None
    text = _decode(data)
    if kind == "html":
        return html_to_markdown(text, course_id)
    return rtf_to_text(text, errors="replace") if kind == "rtf" else text


def _no_picture(data, kind, label, file_id, part):
    """Why view_file can't show this file, and what can."""
    if kind in _CONTAINERS:
        with _zip(data, label) as z:
            pictures = sorted((m for m in _members(z) if _kind(m) in ("image", "svg")), key=_fold)
        read = _call("get_file_text", file_id, part)
        if not pictures:
            return f"{label} is a {_WHAT[kind]} without pictures. Read it with {read}."
        prefix = f"{part.strip('/')}/" if part else ""
        calls = "; ".join(_call("view_file", file_id, prefix + m) for m in pictures[:30])
        return (f"{label} is a {_WHAT[kind]}, not a picture: read it with {read} (its text names each picture "
                f"where it appears). Its pictures: {calls}" + (" ..." if len(pictures) > 30 else ""))
    if kind in ("text", "html", "rtf", "mat"):
        return f"{label} is a {_WHAT[kind]}: read it with {_call('get_file_text', file_id, part)}."
    return _not_readable(kind, label) or f"{label} can't be shown as a picture."


# ---------- assignments, quizzes, discussions, announcements, the syllabus ----------
_HAND_IN = {"online_upload": "file upload", "online_text_entry": "text entry", "online_url": "web address",
            "media_recording": "video or sound recording", "online_quiz": "quiz", "discussion_topic": "discussion post",
            "external_tool": "external tool", "on_paper": "on paper", "none": "nothing to hand in",
            "not_graded": "not graded", "student_annotation": "notes on a document in Canvas", "wiki_page": "page"}
_NOTHING_TO_HAND_IN = {"none", "not_graded", "on_paper"}
_QUIZ_KIND = {"assignment": "graded quiz", "practice_quiz": "practice quiz", "graded_survey": "graded survey",
              "survey": "survey"}
_QUESTION_KIND = {"multiple_choice_question": "multiple choice", "true_false_question": "true or false",
                  "short_answer_question": "fill in the blank", "fill_in_multiple_blanks_question": "fill in the blanks",
                  "multiple_answers_question": "multiple answers", "multiple_dropdowns_question": "drop-down lists",
                  "matching_question": "matching", "numerical_question": "number answer",
                  "calculated_question": "calculated answer", "essay_question": "essay",
                  "file_upload_question": "file upload", "text_only_question": "text only, no answer"}
_CHOICES = {"multiple_choice_question", "true_false_question", "multiple_answers_question",
            "multiple_dropdowns_question", "matching_question"}  # the only kinds whose options are listed
_RESULT = {True: "you answered right", False: "you answered wrong", "partial": "partly right"}


def _one_line(text):
    return " ".join(str(text or "").split())


def _replies(n):
    return f"{n} {'reply' if n == 1 else 'replies'}"


def _pts(x):
    return f"{_num_text(x)} point{'' if _num_text(x) == '1' else 's'}"


def _locked_text(item):
    """Why Canvas keeps something closed to you, in its own words ('This assignment is locked until ...')."""
    why = _one_line(strip_tags(item.get("lock_explanation") or ""))
    return why or ("Canvas keeps this closed to you for now." if item.get("locked_for_user") else "")


def _open_span(item):
    """'from 2026-11-01 08:00 until 2026-11-20 23:59', or ''."""
    return " ".join(bit for bit in (f"from {fmt_date(item['unlock_at'])}" if item.get("unlock_at") else "",
                                    f"until {fmt_date(item['lock_at'])}" if item.get("lock_at") else "") if bit)


def _files_lines(files, indent="", found_in=None):
    return [f"{indent}- {_file_name(f)} (file_id: {f.get('id')}{_found_text(found_in)})" for f in files or [] if f]


def _hand_in(a):
    """How an assignment is handed in: 'file upload (pdf, docx) or text entry'."""
    kinds = [_HAND_IN.get(t, str(t).replace("_", " ")) for t in a.get("submission_types") or []]
    if a.get("allowed_extensions") and "file upload" in kinds:
        kinds[kinds.index("file upload")] += f" ({', '.join(map(str, a['allowed_extensions']))})"
    return " or ".join(kinds)


def _status_bits(sub, points=None, types=()):
    """Your status on an assignment: handed in (late), missing, excused, and the grade Canvas shows you
    (Canvas leaves out grades the teacher hasn't released)."""
    if not sub:
        return []
    if sub.get("excused"):
        return ["excused"]
    bits = []
    if sub.get("submitted_at"):
        bits.append(f"handed in {fmt_date(sub['submitted_at'])}" + (" (late)" if sub.get("late") else ""))
    elif sub.get("missing"):
        bits.append("missing")
    elif (sub.get("workflow_state") == "unsubmitted" and sub.get("grade") is None
          and not set(types or ()) & _NOTHING_TO_HAND_IN):
        bits.append("not handed in")
    grade, score = sub.get("grade"), sub.get("score")
    out_of = f"/{_num_text(points)}" if points else ""
    if score is not None and (grade is None or _num_text(grade) == _num_text(score)):
        bits.append(f"score {_num_text(score)}{out_of}")
    elif grade is not None:
        bits.append(f"grade {grade}" + (f" ({_num_text(score)}{out_of})" if score is not None else ""))
    elif sub.get("workflow_state") == "pending_review":
        bits.append("waiting to be graded")
    if sub.get("points_deducted"):
        bits.append(f"{_pts(sub['points_deducted'])} off for lateness")
    return bits


def _assignment_line(a):
    """One assignment in a list."""
    bits = [f"assignment_id: {a.get('id')}"]
    if a.get("quiz_id"):
        bits.append(f"quiz_id: {a['quiz_id']}")
    topic = a.get("discussion_topic") or {}
    if topic.get("id"):
        bits.append(f"discussion_id: {topic['id']}")
    bits.append(f"due {fmt_date(a['due_at'])}" if a.get("due_at") else "no due date")
    if a.get("points_possible"):
        bits.append(_pts(a["points_possible"]))
    if a.get("is_quiz_lti_assignment"):
        bits.append("New Quizzes quiz")
    elif _hand_in(a):
        bits.append(f"hand in: {_hand_in(a)}")
    bits += _status_bits(a.get("submission"), a.get("points_possible"), a.get("submission_types"))
    if a.get("locked_for_user"):
        bits.append("locked")
    return f"- {_one_line(a.get('name')) or 'Assignment'}  ({'; '.join(bits)})"


def _submission_lines(sub, a, course_id):
    """Your own submission: status, grade, what you handed in, rubric results and comments."""
    if not sub:
        return ["Canvas didn't give your submission for this assignment."]
    bits = _status_bits(sub, a.get("points_possible"), a.get("submission_types"))
    out = [f"- Status: {'; '.join(bits) if bits else 'nothing handed in'}"]
    if (sub.get("attempt") or 0) > 1:
        out.append(f"- Attempt: {sub['attempt']}")
    if sub.get("graded_at") and (sub.get("grade") is not None or sub.get("score") is not None):
        out.append(f"- Graded: {fmt_date(sub['graded_at'])}")
    if sub.get("url"):
        out.append(f"- Your web address: {_clean_url(sub['url'])}")
    if sub.get("attachments"):
        out += ["- Your files:"] + _files_lines(sub["attachments"], "  ")
    if sub.get("media_comment"):
        out.append("- You handed in a recording; it can be played in Canvas (Claude can't watch or listen to it).")
    if sub.get("body"):
        out += ["", "Your text:", "", html_to_markdown(sub["body"], course_id)]
    assessment = sub.get("rubric_assessment") or {}
    if assessment:
        names = {c.get("id"): _one_line(c.get("description")) for c in a.get("rubric") or []}
        out += ["", "Rubric results:"]
        for crit, res in assessment.items():
            res = res or {}
            line = f"- {names.get(crit) or crit}: " + (_pts(res["points"]) if res.get("points") is not None
                                                     else "no points")
            if _one_line(res.get("comments")):
                line += f" — {_one_line(res['comments'])}"
            out.append(line)
    comments = sub.get("submission_comments") or []
    if comments:
        out += ["", f"Comments ({len(comments)}):"]
        for c in comments:
            text = (c.get("comment") or "").strip().replace("\r\n", "\n").replace("\n", "\n  ")
            out.append(f"- **{_one_line(c.get('author_name')) or 'Someone'}** ({fmt_date(c.get('created_at'))}): {text}")
            out += _files_lines(c.get("attachments"), "  ")
            media = c.get("media_comment") or {}
            if media:
                kind = "sound" if media.get("media_type") == "audio" else "video"
                out.append(f"  (a {kind} comment, which can be played in Canvas)")
    return out


def _assignment_text(a, sub, course_id):
    """An assignment as Markdown: its facts, description, rubric and your own submission."""
    aid = a.get("id")
    lines = [f"# {_one_line(a.get('name')) or f'Assignment {aid}'}",
             f"(course_id: {course_id}; assignment_id: {aid}" + (f"; {a['html_url']}" if a.get("html_url") else "") + ")",
             "", f"- Due: {fmt_date(a['due_at'])}" if a.get("due_at") else "- Due: no due date"]
    if _open_span(a):
        lines.append(f"- Open: {_open_span(a)}")
    if a.get("points_possible") is not None:
        grading = a.get("grading_type")
        lines.append(f"- Points: {_num_text(a['points_possible'])}"
                     + (f" (graded as {grading.replace('_', ' ')})" if grading and grading != "points" else ""))
    if _hand_in(a) and not a.get("is_quiz_lti_assignment"):
        lines.append(f"- Hand in: {_hand_in(a)}")
    if (a.get("allowed_attempts") or 0) > 0:
        lines.append(f"- Attempts allowed: {a['allowed_attempts']}")
    if a.get("group_category_id"):
        lines.append("- Group assignment")
    if a.get("peer_reviews"):
        lines.append("- Peer reviews: you also review other students' work")
    if _locked_text(a):
        lines.append(f"- Locked: {_locked_text(a)}")
    if a.get("quiz_id"):
        lines.append(f"- This assignment is a quiz: read it with get_quiz(course_id={course_id}, quiz_id={a['quiz_id']})")
    topic = a.get("discussion_topic") or {}
    if topic.get("id"):
        lines.append(f"- This assignment is a discussion: read it with get_discussion(course_id={course_id}, "
                     f"discussion_id={topic['id']})")
    if a.get("is_quiz_lti_assignment"):
        lines.append("- This is a New Quizzes quiz: Canvas doesn't give its questions to these tools, so take or "
                     "review it in Canvas.")
    elif "external_tool" in (a.get("submission_types") or []):
        tool = urlparse((a.get("external_tool_tag_attributes") or {}).get("url") or "").netloc
        lines.append(f"- It is done in an external tool{f' ({tool})' if tool else ''}, which these tools can't "
                     "open: open the assignment in Canvas.")
    lines += ["", "## Description", ""]
    lines.append(html_to_markdown(a["description"], course_id) if a.get("description") else "_No description._")
    rubric = a.get("rubric") or []
    if rubric:
        title = (a.get("rubric_settings") or {}).get("title")
        lines += ["", "## Rubric" + (f": {_one_line(title)}" if title else ""), ""]
        for c in rubric:
            long = _one_line(strip_tags(c.get("long_description") or ""))
            lines.append(f"- **{_one_line(c.get('description')) or 'Criterion'}**"
                         + (f" ({_pts(c['points'])})" if c.get("points") is not None else "")
                         + (f": {long}" if long else ""))
            for r in c.get("ratings") or []:
                long = _one_line(strip_tags(r.get("long_description") or ""))
                lines.append(f"  - {_pts(r.get('points'))}: {_one_line(r.get('description'))}"
                             + (f" — {long}" if long else ""))
    lines += ["", "## Your submission", ""] + _submission_lines(sub, a, course_id)
    return "\n".join(lines).strip() + "\n"


def _quiz_line(q):
    """One quiz in a list."""
    bits = [f"quiz_id: {q.get('id')}"]
    if _QUIZ_KIND.get(q.get("quiz_type")):
        bits.append(_QUIZ_KIND[q["quiz_type"]])
    if q.get("due_at"):
        bits.append(f"due {fmt_date(q['due_at'])}")
    if q.get("points_possible"):
        bits.append(_pts(q["points_possible"]))
    if q.get("question_count"):
        bits.append(f"{q['question_count']} question{'' if q['question_count'] == 1 else 's'}")
    if q.get("time_limit"):
        bits.append(f"time limit {q['time_limit']} min")
    tries = q.get("allowed_attempts")
    if tries == -1:
        bits.append("unlimited attempts")
    elif tries and tries > 1:
        bits.append(f"{tries} attempts")
    if q.get("locked_for_user"):
        bits.append("locked")
    return f"- {_one_line(q.get('title')) or 'Quiz'}  ({'; '.join(bits)})"


def _option_text(option, course_id, found_in=None):
    if option.get("html"):
        return _one_line(html_to_markdown(option["html"], course_id, found_in))
    return _one_line(option.get("text") or option.get("left") or "")


def _question_md(x, n, course_id, found_in=None):
    """One question of a finished attempt: its text, its options for choice questions, and whether you got it
    right. Accepted answers of fill-in and number questions are never listed."""
    kind = x.get("question_type") or ""
    label = _QUESTION_KIND.get(kind) or kind.replace("_question", "").replace("_", " ") or "question"
    result = _RESULT.get(x.get("correct")) if kind != "text_only_question" else None
    out = [f"### {n}. {_one_line(x.get('question_name')) or 'Question'} ({label}" + (f"; {result}" if result else "") + ")",
           "", html_to_markdown(x.get("question_text") or "", course_id, found_in) or "_No text._"]
    if kind in _CHOICES:
        groups = {}
        for option in x.get("answers") or []:
            text = _option_text(option, course_id, found_in)
            if text:
                groups.setdefault(option.get("blank_id"), []).append(text)
        if groups:
            out.append("")
            for blank, texts in groups.items():
                out += ([f"- [{blank}]: " + " / ".join(texts)] if blank else [f"- {t}" for t in texts])
        matches = [_one_line(m.get("text")) for m in x.get("matches") or [] if _one_line(m.get("text"))]
        if matches:
            out += ["", "To match with: " + "; ".join(matches)]
    return "\n".join(out)


def _quiz_text(q, attempts, questions, why, course_id):
    """A quiz as Markdown: its facts, description, your attempts and, when Canvas shows them to you, the
    questions of your latest finished attempt."""
    qid = q.get("id")
    found = {"quiz_id": qid} if qid else None
    lines = [f"# {_one_line(q.get('title')) or f'Quiz {qid}'}",
             f"(course_id: {course_id}; quiz_id: {qid}" + (f"; {q['html_url']}" if q.get("html_url") else "") + ")", ""]
    if _QUIZ_KIND.get(q.get("quiz_type")):
        lines.append(f"- Kind: {_QUIZ_KIND[q['quiz_type']]}"
                     + (f" (assignment_id: {q['assignment_id']})" if q.get("assignment_id") else ""))
    lines.append(f"- Due: {fmt_date(q['due_at'])}" if q.get("due_at") else "- Due: no due date")
    if _open_span(q):
        lines.append(f"- Open: {_open_span(q)}")
    if q.get("points_possible") is not None:
        lines.append(f"- Points: {_num_text(q['points_possible'])}")
    if q.get("question_count"):
        lines.append(f"- Questions: {q['question_count']}")
    lines.append(f"- Time limit: {q['time_limit']} minutes" if q.get("time_limit") else "- Time limit: none")
    tries = q.get("allowed_attempts")
    if tries is not None:
        policy = {"keep_highest": "your best attempt counts", "keep_latest": "your latest attempt counts",
                  "keep_average": "the average of your attempts counts"}.get(q.get("scoring_policy"))
        lines.append(("- Attempts: unlimited" if tries == -1 else f"- Attempts: {tries}")
                     + (f" ({policy})" if policy and tries != 1 else ""))
    if q.get("one_question_at_a_time"):
        lines.append("- One question at a time" + (", without going back" if q.get("cant_go_back") else ""))
    if q.get("has_access_code"):
        lines.append("- Needs an access code from the teacher")
    if q.get("hide_results") == "always":
        lines.append("- Results: hidden from students")
    elif q.get("hide_results") == "until_after_last_attempt":
        lines.append("- Results: shown after your last attempt")
    elif q.get("show_correct_answers") is not None:
        lines.append("- Correct answers: " + ("shown after an attempt" if q["show_correct_answers"] else "not shown"))
    if _locked_text(q):
        lines.append(f"- Locked: {_locked_text(q)}")
    lines += ["", "## Description", "",
              html_to_markdown(q["description"], course_id, found) if q.get("description") else "_No description._",
              "", "## Your attempts", ""]
    attempts = sorted(attempts or [], key=lambda s: s.get("attempt") or 0)
    for s in attempts:
        if s.get("workflow_state") in ("untaken", "preview"):
            lines.append(f"- Attempt {s.get('attempt')}: in progress (started {fmt_date(s.get('started_at'))})")
            continue
        score, total = s.get("score"), s.get("quiz_points_possible")
        line = f"- Attempt {s.get('attempt')}: " + (f"{_num_text(score)}" + (f"/{_num_text(total)}" if total else "")
                                                    + " points" if score is not None else "no score shown")
        if s.get("finished_at"):
            line += f", finished {fmt_date(s['finished_at'])}"
        if s.get("time_spent"):
            line += f" (took {max(1, round(s['time_spent'] / 60))} min)"
        if s.get("workflow_state") == "pending_review":
            line += "; some answers are waiting to be graded"
        lines.append(line)
    if not attempts:
        lines.append("None yet.")
    elif len(attempts) > 1 and attempts[-1].get("kept_score") is not None:
        lines.append(f"- Score that counts: {_num_text(attempts[-1]['kept_score'])}")
    lines += ["", "## Questions", ""]
    if questions is None:
        lines.append(f"_{why}_")
    else:
        questions = sorted(questions, key=lambda x: x.get("position") or 0)
        graded = [x for x in questions if x.get("correct") is not None and x.get("question_type") != "text_only_question"]
        right = sum(1 for x in graded if x.get("correct") is True)
        lines.append(f"From your attempt {attempts[-1].get('attempt') if attempts else ''}: {len(questions)} questions"
                     + (f", {right} of {len(graded)} answered right" if graded else "") + ".")
        for n, x in enumerate(questions, 1):
            lines += ["", _question_md(x, n, course_id, found)]
    return "\n".join(lines).strip() + "\n"


def _quiz_questions(api, attempts):
    """(questions, why): the questions of your latest attempt once it is finished, as Canvas shows them to
    you. Only reads: these tools never start, continue or hand in an attempt."""
    if not attempts:
        return None, ("You haven't taken this quiz, so Canvas shows no questions. These tools never start a quiz "
                      "attempt; take it in Canvas.")
    latest = max(attempts, key=lambda s: s.get("attempt") or 0)
    if latest.get("workflow_state") not in ("complete", "pending_review"):
        return None, ("Your latest attempt isn't finished, so its questions aren't shown here. Finish it in Canvas; "
                      "these tools never start or continue an attempt.")
    try:
        data = api.get(f"quiz_submissions/{latest['id']}/questions")
    except CanvasError as e:
        return None, (f"Canvas doesn't show you the questions of this quiz (HTTP {e.status}); its results are "
                      "probably hidden from students. Your scores are above.")
    return (data or {}).get("quiz_submission_questions") or [], ""


def _count(entries):
    """Replies in a thread, deleted ones left out (their own replies count)."""
    n, stack = 0, list(entries or [])
    while stack:
        e = stack.pop()
        n += not e.get("deleted")
        stack += e.get("replies") or []
    return n


def _thread(view):
    """The reply tree of a discussion view, with the entries Canvas lists separately as new merged in."""
    entries = list((view or {}).get("view") or [])
    seen, stack = {}, list(entries)
    while stack:
        e = stack.pop()
        seen[e.get("id")] = e
        stack += e.get("replies") or []
    for e in sorted((view or {}).get("new_entries") or [], key=lambda e: e.get("created_at") or ""):
        if e.get("id") in seen:
            continue
        parent = seen.get(e.get("parent_id"))
        (parent.setdefault("replies", []) if parent else entries).append(e)
        seen[e.get("id")] = e
    return entries


def _entry_lines(entries, people, course_id, prefix="", found_in=None):
    """Replies as numbered posts (1, 1.1, 1.2, 2 ...): who wrote each, when, and the text."""
    out = []
    stack = [(entries, prefix, 0, 0)]  # (replies, number prefix, next index, how many of them are shown)
    while stack:  # depth first, without recursion: threads can be deep
        items, pre, i, shown = stack.pop()
        if i >= len(items):
            continue
        e, replies = items[i], items[i].get("replies") or []
        if e.get("deleted") and not replies:
            stack.append((items, pre, i + 1, shown))
            continue
        stack.append((items, pre, i + 1, shown + 1))
        num = f"{pre}{shown + 1}"
        if e.get("deleted"):
            out += [f"**{num}.** _(deleted)_", ""]
        else:
            who = _one_line(people.get(e.get("user_id")) or e.get("user_name")) or "Someone"
            out += [f"**{num}. {who}** ({fmt_date(e.get('created_at'))})", "",
                    html_to_markdown(e.get("message") or "", course_id, found_in) or "_No text._"]
            files = e.get("attachments") or ([e["attachment"]] if e.get("attachment") else [])
            out += [f"Attached: {_file_name(f)} (file_id: {f.get('id')}{_found_text(found_in)})" for f in files if f]
            out.append("")
        if replies:
            stack.append((replies, num + ".", 0, 0))
    return out


def _discussion_text(topic, view, why, course_id, group=None):
    """A discussion or announcement with its replies as Markdown."""
    did = topic.get("id")
    found = {"discussion_id": did} if did else None
    author = _one_line((topic.get("author") or {}).get("display_name") or topic.get("user_name"))
    posted = topic.get("posted_at") or topic.get("created_at")
    bits = [f"course_id: {course_id}", f"discussion_id: {did}",
            "announcement" if topic.get("is_announcement") else "discussion"]
    if posted:
        bits.append(f"posted {fmt_date(posted)}" + (f" by {author}" if author else ""))
    if topic.get("html_url"):
        bits.append(topic["html_url"])
    lines = [f"# {_one_line(topic.get('title')) or f'Discussion {did}'}", f"({'; '.join(bits)})", ""]
    facts = []
    if topic.get("assignment_id"):
        facts.append(f"- Graded: get_assignment(course_id={course_id}, assignment_id={topic['assignment_id']}) has "
                     "the due date and points")
    if topic.get("anonymous_state"):
        facts.append("- Anonymous discussion")
    if _locked_text(topic):
        facts.append(f"- Locked: {_locked_text(topic)}")
    lines += facts + ([""] if facts else [])
    lines.append(html_to_markdown(topic.get("message") or "", course_id, found) or "_No text._")
    if topic.get("attachments"):
        lines += ["", "Attachments:"] + _files_lines(topic["attachments"], found_in=found)
    if view is not None:
        entries = _thread(view)
        people = {p.get("id"): p.get("display_name") for p in view.get("participants") or []}
        where = f" in your group, {group}" if group else ""
        lines += ["", f"## Replies{where} ({_count(entries)})", ""] + (_entry_lines(entries, people, course_id,
                                                                                    found_in=found) or ["None yet."])
    elif why:
        lines += ["", "## Replies", "", f"_{why}_"]
    return "\n".join(lines).strip() + "\n"


def _replies_why(topic, error=None):
    """Why the replies of a discussion can't be shown."""
    count = topic.get("discussion_subentry_count")
    n = f"its {_replies(count)}" if count else "its replies"
    link = f" Open it in Canvas: {topic['html_url']}" if topic.get("html_url") else ""
    if topic.get("anonymous_state"):
        return f"This is an anonymous discussion, which Canvas only shows on its own web pages, so {n} can't be read here.{link}"
    if topic.get("user_can_see_posts") is False or (error is not None and error.status == 403):
        return f"Canvas shows {n} only to students who have posted a reply, and these tools can't post.{link}"
    return f"Canvas didn't give {n}" + (f" (HTTP {error.status})" if error is not None else "") + f".{link}"


def _group_view(api, topic):
    """The replies of a group discussion in your own group: (view, group name), or (None, why)."""
    children = topic.get("group_topic_children") or []
    try:
        groups = api.get_all("users/self/groups")
    except CanvasError as e:
        return None, f"your groups could not be read (HTTP {e.status})"
    for g in groups:
        child = next((c for c in children if c.get("group_id") == g.get("id")), None)
        if child and g.get("group_category_id") == topic.get("group_category_id"):
            return api.get(f"groups/{g['id']}/discussion_topics/{child['id']}/view"), _one_line(g.get("name"))
    return None, "you aren't in any of its groups"


def _listed_topic(api, course_id, discussion_id):
    """A topic from the course's lists, for one that Canvas won't open on its own (anonymous discussions)."""
    for params in (None, {"only_announcements": "true"}):
        try:
            rows = api.get_all(f"courses/{course_id}/discussion_topics", params)
        except CanvasError:
            continue
        hit = next((t for t in rows if t.get("id") == int(discussion_id)), None)
        if hit:
            return hit
    return None


def _topic_and_view(api, course_id, discussion_id):
    """A discussion or announcement and its replies as Canvas gives them to you: (topic, view, why, group).
    view is None when the replies can't be read, and why says why; group names your group in a group
    discussion."""
    try:
        topic = api.get(f"courses/{course_id}/discussion_topics/{discussion_id}")
    except CanvasError as e:
        if e.status != 404:
            raise
        topic = _listed_topic(api, course_id, discussion_id)  # Canvas opens anonymous discussions only in its pages
        if topic is None:
            raise
    view, why, group = None, "", None
    count = topic.get("discussion_subentry_count")
    if topic.get("anonymous_state") or topic.get("user_can_see_posts") is False:
        why = _replies_why(topic)
    elif topic.get("group_category_id") and topic.get("group_topic_children"):
        try:
            view, group = _group_view(api, topic)
        except CanvasError as e:
            why = _replies_why(topic, e)
        if view is None and not why:
            why, group = f"This is a group discussion, and {group}, so there are no replies to show here.", None
    elif count or count is None:
        try:
            view = api.get(f"courses/{course_id}/discussion_topics/{topic.get('id')}/view")
        except CanvasError as e:
            why = _replies_why(topic, e)
    else:
        view = {}
    return topic, view, why, group


def _shown_in(api, course_id, quiz_id=None, discussion_id=None):
    """The HTML and attached files that get_quiz or get_discussion shows: a quiz's description and the
    questions of your latest finished attempt, or a discussion's text, attachments and replies."""
    htmls, files = [], []
    if quiz_id:
        htmls.append(api.get(f"courses/{course_id}/quizzes/{quiz_id}").get("description"))
        try:
            attempts = (api.get(f"courses/{course_id}/quizzes/{quiz_id}/submissions") or {}).get("quiz_submissions") or []
        except CanvasError:
            attempts = []
        for x in _quiz_questions(api, attempts)[0] or []:
            htmls += [x.get("question_text")] + [o.get("html") for o in x.get("answers") or []]
    if discussion_id:
        topic, view, _, _ = _topic_and_view(api, course_id, discussion_id)
        htmls.append(topic.get("message"))
        files += topic.get("attachments") or []
        stack = list(_thread(view))
        while stack:
            e = stack.pop()
            stack += e.get("replies") or []
            htmls.append(e.get("message"))
            files += e.get("attachments") or ([e["attachment"]] if e.get("attachment") else [])
    return htmls, files


def _found_meta(api, file_id, course_id, quiz_id=None, discussion_id=None):
    """A file that the files API refuses but a quiz or discussion shows (pictures from question banks, files
    attached to replies or linked from people's own files), with the address the content gives for it: the one
    the browser uses. Metadata like the files API's, or None if the quiz or discussion doesn't show it."""
    try:
        htmls, files = _shown_in(api, course_id, quiz_id, discussion_id)
    except CanvasError:
        return None
    for f in files:
        url = _download_url(f.get("url"), file_id) if f and str(f.get("id")) == str(file_id) else None
        if url:
            return {**f, "url": url, "_found": True}
    found = []
    for html in htmls:
        for tag in BeautifulSoup(html or "", "html.parser").find_all(["img", "a"]):
            url = _download_url(tag.get("src") if tag.name == "img" else tag.get("href"), file_id)
            if url:
                found.append((url, _one_line(tag.get("alt") if tag.name == "img" else tag.get_text())))
    if not found:
        return None
    url = next((u for u, _ in found if "verifier=" in u), found[0][0])  # the address that carries the verifier
    name = next((n for _, n in found if Path(n).suffix and "://" not in n and "?" not in n), None)  # a file name
    return {"id": int(file_id), "display_name": name, "url": url, "_found": True}


def _announcements_text(rows, course_id):
    lines = [f"# Announcements of course {course_id}: {len(rows)}, newest first"]
    for t in rows:
        author = _one_line((t.get("author") or {}).get("display_name") or t.get("user_name"))
        posted = t.get("posted_at") or t.get("created_at")
        bits = [f"discussion_id: {t.get('id')}"]
        if posted:
            bits.append(f"posted {fmt_date(posted)}" + (f" by {author}" if author else ""))
        if t.get("discussion_subentry_count"):
            bits.append(f"{_replies(t['discussion_subentry_count'])}: get_discussion(course_id={course_id}, "
                        f"discussion_id={t.get('id')})")
        found = {"discussion_id": t.get("id")} if t.get("id") else None
        lines += ["", f"## {_one_line(t.get('title')) or 'Announcement'}", f"({'; '.join(bits)})", "",
                  html_to_markdown(t.get("message") or "", course_id, found) or _locked_text(t) or "_No text._"]
        if t.get("attachments"):
            lines += ["", "Attachments:"] + _files_lines(t["attachments"], found_in=found)
    return "\n".join(lines).strip() + "\n"


def _from_modules(api, course_id, kind):
    """The module items of one kind ('Assignment', 'Quiz', 'Discussion') as list rows, for a course that
    closes that list to students."""
    rows, seen = [], set()
    for m in _modules(api, course_id):
        for it in m.get("items") or []:
            if it.get("type") == kind and it.get("content_id") and it["content_id"] not in seen:
                seen.add(it["content_id"])
                details = it.get("content_details") or {}
                rows.append({"id": it["content_id"], "name": it.get("title"), "title": it.get("title"),
                             "due_at": details.get("due_at"), "points_possible": details.get("points_possible"),
                             "locked_for_user": details.get("locked_for_user")})
    return rows


def _closed_note(what, error, source="its modules link to"):
    plural = "quizzes" if what == "quiz" else f"{what}s"
    return (f"(The {what} list of this course is closed to students (HTTP {error.status}), so these are the {plural} "
            f"{source}.)")


def _snippet(text, words, width=90):
    """A short piece of text around the first place a search word occurs (matched as search does: case and
    accents ignored)."""
    flat, starts = [], []
    for i, ch in enumerate(text):
        folded = _fold(ch)
        flat.append(folded)
        starts += [i] * len(folded)
    flat = "".join(flat)
    at = min((k for k in (flat.find(w) for w in words) if k >= 0), default=-1)
    if at < 0:
        return ""
    i = starts[at]
    a, b = max(0, i - width // 3), min(len(text), i + width)
    return ("…" if a else "") + text[a:b].strip() + ("…" if b < len(text) else "")


# ---------- tools ----------
@canvas_tool("List Canvas courses")
def list_courses(
    include_finished: Annotated[bool, Field(description="Also list finished (concluded) courses.")] = True,
) -> str:
    """List your Canvas courses (newest term first, finished courses last) with the course_id that the other
    tools need."""
    api = _api()
    current = [c for c in api.get_all("courses", {"include[]": ["term"]}) if c.get("name")]
    finished = []
    if include_finished:
        seen = {c["id"] for c in current}
        try:
            finished = [c for c in api.get_all("courses", {"include[]": ["term"], "enrollment_state": "completed"})
                        if c.get("name") and c["id"] not in seen]
        except CanvasError:
            pass

    def newest_first(c):
        return (c.get("term") or {}).get("start_at") or c.get("start_at") or "", c["id"]

    def line(c):
        term = (c.get("term") or {}).get("name")
        code = c.get("course_code")
        bits = [f"course_id: {c['id']}"] + ([code] if code and code not in c["name"] else [])
        bits += [f"term: {term}"] if term else []
        return f"- {c['name']}  ({'; '.join(bits)})"

    out = [f"Your courses on {BASE_URL}, newest term first: {len(current)} active in Canvas"]
    out += [line(c) for c in sorted(current, key=newest_first, reverse=True)]
    if finished:
        out += ["", f"Finished (concluded) courses: {len(finished)}"]
        out += [line(c) for c in sorted(finished, key=newest_first, reverse=True)]
    return "\n".join(out)


@canvas_tool("List course modules")
def list_modules(course_id: CourseId, offset: Offset = 0) -> str:
    """List a course's modules in course order with every item in them: pages (page_url, for get_page),
    files (file_id, for get_file_text), assignments (assignment_id, for get_assignment), quizzes (quiz_id, for
    get_quiz), discussions (discussion_id, for get_discussion), links and subheadings. The best overview of
    how a course is organised."""
    api = _api()
    modules = _modules(api, course_id)
    if not modules:
        return f"Course {course_id} has no modules that you can see."
    lines = [f"Modules of course {course_id}: {len(modules)}, in course order"]
    for i, m in enumerate(modules, 1):
        bits = [f"module_id: {m['id']}"]
        if m.get("state") == "locked":
            bits.append("locked")
        if m.get("unlock_at"):
            bits.append(f"opens {fmt_date(m['unlock_at'])}")
        lines.append(f"\n## {i}. {m.get('name') or 'Module'}  ({'; '.join(bits)})")
        lines += [_item_line(it) for it in m.get("items") or []] or ["(no items)"]
        if m.get("_items_error"):
            lines.append(f"(The items could not be read: {m['_items_error']})")
    return _window("\n".join(lines), offset, MAX_CHARS,
                   lambda end: f"Call list_modules(course_id={course_id}, offset={end}) for the rest.")


@canvas_tool("List course pages")
def list_pages(course_id: CourseId, offset: Offset = 0) -> str:
    """List the pages of a course (title, page_url for get_page, last update). If the course hides its page
    list from students, lists the pages its modules link to instead."""
    api = _api()
    note = ""
    try:
        pages = api.get_all(f"courses/{course_id}/pages", {"sort": "title"})
    except CanvasError as e:
        if e.status not in (401, 403, 404):
            raise
        seen, pages = set(), []
        for m in _modules(api, course_id):
            for it in m.get("items") or []:
                if it.get("type") == "Page" and it.get("page_url") and it["page_url"] not in seen:
                    seen.add(it["page_url"])
                    pages.append({"title": it.get("title"), "url": it["page_url"]})
        note = (f"(The page list of this course is closed to students (HTTP {e.status}), so these are the pages "
                "its modules link to.)")
    if not pages:
        return f"Course {course_id} has no pages that you can see." + (f" {note}" if note else "")
    lines = [f"Pages of course {course_id}: {len(pages)}"] + ([note] if note else [])
    for p in pages:
        bits = [f"page_url: {p.get('url')}"]
        if p.get("updated_at"):
            bits.append(f"updated {fmt_date(p['updated_at'])[:10]}")
        if p.get("front_page"):
            bits.append("the course's front page")
        lines.append(f"- {p.get('title')}  ({'; '.join(bits)})")
    return _window("\n".join(lines), offset, MAX_CHARS,
                   lambda end: f"Call list_pages(course_id={course_id}, offset={end}) for the rest.")


@canvas_tool("Read a Canvas page")
def get_page(
    course_id: CourseId,
    page_url: Annotated[str, Field(description="The page's page_url from list_pages, list_modules or "
                                               "search_course (e.g. 'kurs-pm'), its full Canvas address, "
                                               "or 'front_page' for the course's home page.")],
    offset: Offset = 0,
    max_chars: MaxChars = MAX_CHARS,
) -> str:
    """Read one Canvas page as Markdown, keeping headings, lists, tables, links (Canvas file and page links
    show their file_id / page_url) and math as $...$ / $$...$$ LaTeX. Each picture on the page appears where
    it is as a [Picture ...] note; call the view_file it gives to see the picture. Videos and embedded tools
    appear as links. Long pages are cut at max_chars; the note at the end gives the offset to continue from."""
    api = _api()
    raw = (page_url or "").strip()
    u = urlparse(raw)
    if u.netloc and u.netloc.lower() != HOST:
        raise ToolError(f"{u.netloc} is another site: this server reads {BASE_URL} only.")
    m = PAGE_SLUG.search(u.path)
    if m:
        course_id = int(m.group(1))  # a full Canvas address names its own course
    slug = unquote(m.group(2) if m else raw.strip("/"))
    if slug.lower() in ("", "front_page", "front-page", "home"):
        page = api.get(f"courses/{course_id}/front_page")
    else:
        page = api.get(f"courses/{course_id}/pages/{quote(slug, safe='')}")
    url = page.get("url") or slug
    if page.get("body"):
        body = html_to_markdown(page["body"], course_id)
    else:
        body = "_" + (strip_tags(page.get("lock_explanation") or "") or "This page is empty.") + "_"
    bits = [f"course_id: {course_id}", f"page_url: {url}"]
    if page.get("updated_at"):
        bits.append(f"updated {fmt_date(page['updated_at'])}")
    if page.get("html_url"):
        bits.append(page["html_url"])
    text = f"# {page.get('title') or slug}\n({'; '.join(bits)})\n\n{body}\n"
    return _window(text, offset, max_chars,
                   lambda end: f'Call get_page(course_id={course_id}, page_url="{url}", offset={end}) to read on.')


@canvas_tool("List course files")
def list_files(
    course_id: CourseId,
    folder: Annotated[Optional[str], Field(description="Only this folder and its subfolders: a path like "
                                                       "'1. AL 2026/Föreläsningar', a folder name, part of "
                                                       "one, or a folder_id. Leave out for all files.")] = None,
    offset: Offset = 0,
) -> str:
    """List the files in a course's Files area, grouped by folder, with file_id (for get_file_text), size,
    type and date. If the course hides its Files area from students, lists the files its modules link to."""
    api = _api()
    try:
        paths = {f["id"]: _folder_path(f) for f in api.get_all(f"courses/{course_id}/folders")}
    except CanvasError:
        paths = {}
    note = ""
    try:
        files = api.get_all(f"courses/{course_id}/files")
    except CanvasError as e:
        if e.status not in (401, 403, 404):
            raise
        files, seen = [], set()
        for m in _modules(api, course_id):  # grouped by module instead of folder, each file once
            for it in m.get("items") or []:
                if it.get("type") == "File" and it.get("content_id") not in seen:
                    seen.add(it.get("content_id"))
                    files.append({"id": it.get("content_id"), "display_name": it.get("title"),
                                  "_group": f"Module: {m.get('name') or 'Module'}"})
        note = (f"(The Files area of this course is closed to students (HTTP {e.status}), so these are the files "
                "its modules link to, by module" + ("; the folder filter can't be used." if folder else ".") + ")")
    if folder and not note:
        if not paths:
            raise ToolError(f"The folders of course {course_id} can't be listed, so there is no folder filter.")
        wanted = _pick_folders(folder, paths)
        files = [f for f in files if f.get("folder_id") in wanted]
    if not files:
        return f"No files found in course {course_id}" + (f" in folder '{folder}'." if folder else ".") + \
            (f" {note}" if note else "")
    groups = {}
    for f in files:
        groups.setdefault(f.get("_group") or paths.get(f.get("folder_id"), "(folder unknown)"), []).append(f)
    lines = [f"Files of course {course_id}: {len(files)}" + (f" (folder filter: {folder})" if folder else "")]
    lines += [note] if note else []
    for path in (list(groups) if note else sorted(groups, key=_fold)):  # modules, and their files, in course order
        folder_id = None if note else next((i for i, p in paths.items() if p == path), None)
        lines.append(f"\n### {path or '(top level)'}" + (f"  (folder_id: {folder_id})" if folder_id else ""))
        group = groups[path] if note else sorted(groups[path], key=lambda f: _fold(f.get("display_name")))
        lines += [_file_line(f) for f in group]
    return _window("\n".join(lines), offset, MAX_CHARS,
                   lambda end: f"Call list_files(course_id={course_id}" + (f", folder={folder!r}" if folder else "")
                   + f", offset={end}) for the rest.")


FileId = Annotated[int, Field(description="The file's file_id from list_files, list_modules, search_course, "
                                          "a page link or a [Picture ...] note.")]
Part = Annotated[Optional[str], Field(description="Optional: a file inside this one, for zip archives, Word, "
                                                  "PowerPoint and Excel files and MATLAB live scripts, as a "
                                                  "[Picture ...] note or a zip's file list gives it (e.g. "
                                                  "'word/media/image1.png' or 'lab2/data.csv').")]
InCourse = Annotated[Optional[int], Field(description="Optional: the course the file belongs to; helps for "
                                                      "files that only the course shares.")]
InQuiz = Annotated[Optional[int], Field(description="Optional: for a file that a quiz shows, the quiz_id its note "
                                                    "gives (with course_id). Canvas gives some of them, such as "
                                                    "pictures from question banks, only through the quiz.")]
InDiscussion = Annotated[Optional[int], Field(description="Optional: for a file that a discussion or announcement "
                                                          "shows, the discussion_id its note gives (with course_id). "
                                                          "Canvas gives some of them, such as files attached to "
                                                          "replies, only through the discussion.")]


@canvas_tool("Read a course file")
def get_file_text(
    file_id: FileId,
    part: Part = None,
    start_page: Annotated[int, Field(description="PDFs: the first page to read (1 = the start).", ge=1)] = 1,
    offset: Offset = 0,
    max_chars: MaxChars = MAX_CHARS,
    course_id: InCourse = None,
    quiz_id: InQuiz = None,
    discussion_id: InDiscussion = None,
) -> str:
    """Read a course file as text (Markdown). PDFs: page by page with the page count (continue with
    start_page); to see formulas, figures, scans or handwriting as they look, use view_file. Word (.docx),
    PowerPoint (.pptx, with speaker notes) and Excel (.xlsx) files, MATLAB live scripts (.mlx) and data files
    (.mat), text files (txt, tex, csv, Markdown, code, HTML, RTF ...), and zip archives (their file list;
    read a file inside with part). Equations come as LaTeX; pictures inside documents as [Picture ...] notes
    with the view_file call that shows them. Videos and sound recordings can't be read. Long results are cut
    at max_chars; the note at the end says how to continue. A file that a quiz or discussion shows comes with
    its quiz_id or discussion_id: pass it, with course_id."""
    api = _api()
    with _source(file_id, course_id, quiz_id, discussion_id):
        meta, name, kind, _ = _open_file(api, file_id, course_id, quiz_id, discussion_id)
        data, kind, label = _resolve(_file_bytes(api, meta), kind, name, part)
        fid = meta["id"]
        if kind in ("image", "svg"):
            raise ToolError(f"{label} is a picture: see it with {_call('view_file', fid, part)}.")
        why = _not_readable(kind, label)
        if why:
            raise ToolError(why)
        head = (f"# {label}\n(file_id: {fid}" + (f"; part: {part}" if part else "")
                + f"; {_WHAT.get(kind, kind)}; {_size(len(data))}"
                + (f"; updated {fmt_date(meta['updated_at'])}" if meta.get("updated_at") else "") + ")\n")
        if kind == "pdf":
            return head + _pdf_pages(data, fid, start_page, _limit(max_chars), part)
        text = _file_text(data, kind, label, fid, f"{part.strip('/')}/" if part else "", course_id)
        return _window(head + "\n" + text, offset, max_chars,
                       lambda end: f"Call {_call('get_file_text', fid, part, offset=end)} to read on.")


@canvas_tool("See a course file as a picture")
def view_file(
    file_id: FileId,
    page: Annotated[int, Field(description="PDFs: the page to show (1 = the first page).", ge=1)] = 1,
    part: Part = None,
    course_id: InCourse = None,
    quiz_id: InQuiz = None,
    discussion_id: InDiscussion = None,
) -> list:
    """See a course file as a picture: a PDF page (for formulas, figures, tables, scans and handwriting,
    which text extraction loses or garbles), a picture file (PNG, JPEG, GIF, WebP, BMP, TIFF, SVG), or a
    picture inside a Word, PowerPoint or Excel file, a MATLAB live script or a zip archive (part = its path,
    as a [Picture ...] note gives it). One picture per call. A picture that a quiz or discussion shows comes
    with its quiz_id or discussion_id: pass it, with course_id, as its note does."""
    api = _api()
    with _source(file_id, course_id, quiz_id, discussion_id):
        meta, name, kind, _ = _open_file(api, file_id, course_id, quiz_id, discussion_id)
        data, kind, label = _resolve(_file_bytes(api, meta), kind, name, part)
        fid = meta["id"]
        if kind == "pdf":
            picture, fmt, width, height, total = _pdf_picture(data, page)
            if picture is None:
                raise ToolError(f"{label} has {total} page{'' if total == 1 else 's'}, so there is no page {page}.")
            note = f"{label} (file_id: {fid}): page {page} of {total}, as a {width}x{height} picture."
            if page < total:
                note += f" Next: {_call('view_file', fid, part, page=page + 1)}."
        elif kind in ("image", "svg"):
            picture, fmt, width, height = _image_picture(data, kind, label)
            note = f"{label} (file_id: {fid}): a {width}x{height} picture."
        else:
            raise ToolError(_no_picture(data, kind, label, fid, part))
    return [note, Image(data=picture, format=fmt)]


@canvas_tool("Search a course")
def search_course(
    course_id: CourseId,
    query: Annotated[str, Field(description="Word(s) to look for. All words must match; case and accents are "
                                            "ignored.")],
    offset: Offset = 0,
) -> str:
    """Find a word or phrase in a course ('forelasning 3' finds 'Föreläsning 3'): in the titles of its modules,
    module items, pages, files, assignments, quizzes, discussions and announcements, and in the text of its
    assignments, quizzes, discussions, announcements and syllabus. The text of pages and files isn't searched:
    read those with get_page and get_file_text. Returns the ids to open what it finds."""
    words = _fold(query).split()
    if not words:
        raise ToolError("Give a word or phrase to search for.")

    def hit(title):
        title = _fold(title)
        return all(w in title for w in words)

    api = _api()
    found = {"Modules": [], "Module items": [], "Pages": [], "Files": [], "Assignments": [], "Quizzes": [],
             "Discussions": [], "Announcements": [], "Syllabus": []}
    notes = []
    try:
        modules = _modules(api, course_id)
    except CanvasError as e:
        if e.status == 404:
            raise
        modules = []
        notes.append(f"the modules could not be read (HTTP {e.status})")
    for m in modules:
        if hit(m.get("name")):
            found["Modules"].append(f"- {m.get('name')}  (module_id: {m['id']})")
        for it in m.get("items") or []:
            if it.get("type") != "SubHeader" and hit(it.get("title")):
                found["Module items"].append(_item_line(it).strip() + f"  in module '{m.get('name')}'")
    try:
        pages = api.get_all(f"courses/{course_id}/pages", {"sort": "title"})
        found["Pages"] = [f"- {p.get('title')}  (page_url: {p.get('url')})" for p in pages if hit(p.get("title"))]
    except CanvasError as e:
        notes.append(f"the page list is closed to students (HTTP {e.status}); pages in modules are searched "
                     "under Module items")
    try:
        files = [f for f in api.get_all(f"courses/{course_id}/files") if hit(_file_name(f))]
        if files:
            try:
                paths = {f["id"]: _folder_path(f) for f in api.get_all(f"courses/{course_id}/folders")}
            except CanvasError:
                paths = {}
            found["Files"] = [_file_line(f, paths.get(f.get("folder_id"))) for f in files]
    except CanvasError as e:
        notes.append(f"the Files area is closed to students (HTTP {e.status}); files in modules are searched "
                     "under Module items")
    for section, path, params, title_key, text_key, key in (
            ("Assignments", "assignments", None, "name", "description", "assignment_id"),
            ("Quizzes", "quizzes", None, "title", "description", "quiz_id"),
            ("Discussions", "discussion_topics", None, "title", "message", "discussion_id"),
            ("Announcements", "discussion_topics", {"only_announcements": "true"}, "title", "message", "discussion_id")):
        try:
            rows = api.get_all(f"courses/{course_id}/{path}", params)
        except CanvasError as e:
            notes.append(f"the {section.lower()} list is closed to students (HTTP {e.status})"
                         + ("; quizzes in modules are searched under Module items" if section == "Quizzes" else ""))
            continue
        for r in rows:  # all words in the title and text together; a piece of the text when it holds them
            title, text = _one_line(r.get(title_key)), _one_line(strip_tags(r.get(text_key) or ""))
            if not all(w in _fold(title) + "\n" + _fold(text) for w in words):
                continue
            bits = [f"{key}: {r.get('id')}"]
            if section == "Announcements" and r.get("posted_at"):
                bits.append(f"posted {fmt_date(r['posted_at'])[:10]}")
            elif r.get("due_at"):
                bits.append(f"due {fmt_date(r['due_at'])}")
            if not hit(title):
                bits.append(f"text: “{_snippet(text, words)}”")
            found[section].append(f"- {title or section[:-1]}  ({'; '.join(bits)})")
    try:
        course = api.get(f"courses/{course_id}", {"include[]": ["syllabus_body"]})
        text = _one_line(strip_tags(course.get("syllabus_body") or ""))
        if text and all(w in _fold(text) for w in words):
            found["Syllabus"].append(f"- The syllabus  (get_syllabus; text: “{_snippet(text, words)}”)")
    except CanvasError as e:
        notes.append(f"the syllabus could not be read (HTTP {e.status})")
    count = sum(len(v) for v in found.values())
    lines = [f"Search for '{query}' in course {course_id}: {count} match{'' if count == 1 else 'es'}"]
    if notes:
        lines.append("(Note: " + "; ".join(notes) + ".)")
    for section, rows in found.items():
        if rows:
            lines += ["", f"{section} ({len(rows)}):"] + rows
    return _window("\n".join(lines), offset, MAX_CHARS,
                   lambda end: f"Call search_course(course_id={course_id}, query={query!r}, offset={end}) "
                               "for the rest.")


AssignmentId = Annotated[int, Field(description="The assignment's assignment_id from list_assignments, list_modules, "
                                                "search_course or a link in a page.")]
QuizId = Annotated[int, Field(description="The quiz's quiz_id from list_quizzes, list_assignments, list_modules, "
                                          "search_course or a link in a page.")]
DiscussionId = Annotated[int, Field(description="The discussion_id of a discussion or announcement, from "
                                                "list_discussions, get_announcements, list_modules, search_course "
                                                "or a link in a page.")]


@canvas_tool("List course assignments")
def list_assignments(course_id: CourseId, offset: Offset = 0) -> str:
    """List a course's assignments by due date: assignment_id (for get_assignment), due date, points, how each
    is handed in, and your status (handed in, late, missing, excused, score or grade). Assignments that are
    quizzes or discussions also show their quiz_id / discussion_id."""
    api = _api()
    note = ""
    try:
        rows = api.get_all(f"courses/{course_id}/assignments", {"order_by": "due_at", "include[]": ["submission"]})
    except CanvasError as e:
        if e.status not in (401, 403, 404):
            raise
        rows, note = _from_modules(api, course_id, "Assignment"), _closed_note("assignment", e)
    if not rows:
        return f"Course {course_id} has no assignments that you can see." + (f" {note}" if note else "")
    rows.sort(key=lambda a: (a.get("due_at") is None, a.get("due_at") or ""))  # dated first, undated last
    lines = [f"Assignments of course {course_id}: {len(rows)}, by due date (undated last)"] + ([note] if note else [])
    lines += [_assignment_line(a) for a in rows]
    return _window("\n".join(lines), offset, MAX_CHARS,
                   lambda end: f"Call list_assignments(course_id={course_id}, offset={end}) for the rest.")


@canvas_tool("Read an assignment")
def get_assignment(course_id: CourseId, assignment_id: AssignmentId, offset: Offset = 0,
                   max_chars: MaxChars = MAX_CHARS) -> str:
    """Read one assignment: its description as Markdown (pictures as [Picture ...] notes for view_file, links
    with their ids), due and open dates, points, how to hand it in, the rubric, and your own submission:
    status, score or grade, the text and files you handed in, rubric results and comments from teachers."""
    api = _api()
    a = api.get(f"courses/{course_id}/assignments/{assignment_id}")
    try:
        sub = api.get(f"courses/{course_id}/assignments/{assignment_id}/submissions/self",
                      {"include[]": ["submission_comments", "rubric_assessment"]})
    except CanvasError:
        sub = None
    return _window(_assignment_text(a, sub, course_id), offset, max_chars,
                   lambda end: f"Call get_assignment(course_id={course_id}, assignment_id={assignment_id}, "
                               f"offset={end}) to read on.")


@canvas_tool("List course quizzes")
def list_quizzes(course_id: CourseId, offset: Offset = 0) -> str:
    """List a course's quizzes: quiz_id (for get_quiz), kind (graded, practice, survey), due date, points,
    number of questions, time limit and attempts. If the course hides its quiz list from students, lists the
    quizzes its modules and assignments link to. New Quizzes quizzes are listed too; their questions can't be
    read."""
    api = _api()
    try:
        assignments = api.get_all(f"courses/{course_id}/assignments")
    except CanvasError:
        assignments = []
    note = ""
    try:
        quizzes = api.get_all(f"courses/{course_id}/quizzes")
    except CanvasError as e:
        if e.status not in (401, 403, 404):
            raise
        titles = {r["id"]: r.get("title") for r in _from_modules(api, course_id, "Quiz")}
        titles.update({a["quiz_id"]: a.get("name") for a in assignments if a.get("quiz_id") and a["quiz_id"] not in titles})
        quizzes = []
        for n, (qid, title) in enumerate(titles.items()):  # details for the first 60; the rest by title
            try:
                quizzes.append(api.get(f"courses/{course_id}/quizzes/{qid}") if n < 60 else {"id": qid, "title": title})
            except CanvasError:
                quizzes.append({"id": qid, "title": title})
        note = _closed_note("quiz", e, "its modules and assignments link to")
    new = [a for a in assignments if a.get("is_quiz_lti_assignment")]
    if not quizzes and not new:
        return f"Course {course_id} has no quizzes that you can see." + (f" {note}" if note else "")
    lines = [f"Quizzes of course {course_id}: {len(quizzes) + len(new)}"] + ([note] if note else [])
    lines += [_quiz_line(q) for q in quizzes]
    if new:
        lines += ["", "New Quizzes (Canvas doesn't give their questions to these tools; open them in Canvas):"]
        lines += [_assignment_line(a) for a in new]
    return _window("\n".join(lines), offset, MAX_CHARS,
                   lambda end: f"Call list_quizzes(course_id={course_id}, offset={end}) for the rest.")


@canvas_tool("Read a quiz")
def get_quiz(course_id: CourseId, quiz_id: QuizId, offset: Offset = 0, max_chars: MaxChars = MAX_CHARS) -> str:
    """Read a quiz: its description and settings (due and open dates, points, time limit, attempts), your
    attempts and scores, and, once you have finished an attempt and Canvas shows results to students, the
    questions of your latest attempt with which ones you answered right. These tools never start, continue or
    hand in an attempt."""
    api = _api()
    q = api.get(f"courses/{course_id}/quizzes/{quiz_id}")
    try:
        attempts = (api.get(f"courses/{course_id}/quizzes/{quiz_id}/submissions") or {}).get("quiz_submissions") or []
    except CanvasError:
        attempts = []
    questions, why = _quiz_questions(api, attempts)
    return _window(_quiz_text(q, attempts, questions, why, course_id), offset, max_chars,
                   lambda end: f"Call get_quiz(course_id={course_id}, quiz_id={quiz_id}, offset={end}) to read on.")


@canvas_tool("List course discussions")
def list_discussions(course_id: CourseId, offset: Offset = 0) -> str:
    """List a course's discussions (announcements are read with get_announcements): discussion_id (for
    get_discussion), who started each, the number of replies and unread replies, and the latest reply."""
    api = _api()
    note = ""
    try:
        rows = api.get_all(f"courses/{course_id}/discussion_topics")
    except CanvasError as e:
        if e.status not in (401, 403, 404):
            raise
        rows, note = _from_modules(api, course_id, "Discussion"), _closed_note("discussion", e)
    if not rows:
        return f"Course {course_id} has no discussions that you can see." + (f" {note}" if note else "")
    lines = [f"Discussions of course {course_id}: {len(rows)}"] + ([note] if note else [])
    for t in rows:
        bits = [f"discussion_id: {t.get('id')}"]
        author = _one_line((t.get("author") or {}).get("display_name") or t.get("user_name"))
        if author:
            bits.append(f"by {author}")
        if t.get("discussion_subentry_count") is not None:
            bits.append(_replies(t["discussion_subentry_count"])
                        + (f", {t['unread_count']} unread" if t.get("unread_count") else ""))
        if t.get("discussion_subentry_count") and t.get("last_reply_at"):
            bits.append(f"latest reply {fmt_date(t['last_reply_at'])}")
        if t.get("assignment_id"):
            bits.append(f"graded: assignment_id {t['assignment_id']}")
        if t.get("group_category_id"):
            bits.append("group discussion")
        if t.get("anonymous_state"):
            bits.append("anonymous")
        if t.get("locked_for_user") or t.get("locked"):
            bits.append("locked")
        lines.append(f"- {_one_line(t.get('title')) or 'Discussion'}  ({'; '.join(bits)})")
    return _window("\n".join(lines), offset, MAX_CHARS,
                   lambda end: f"Call list_discussions(course_id={course_id}, offset={end}) for the rest.")


@canvas_tool("Read a discussion or announcement")
def get_discussion(course_id: CourseId, discussion_id: DiscussionId, offset: Offset = 0,
                   max_chars: MaxChars = MAX_CHARS) -> str:
    """Read a discussion or an announcement with all its replies, numbered by thread (1, 1.1, 1.2, 2 ...),
    with who wrote each and when. Pictures appear as [Picture ...] notes for view_file, attached files with
    their file_id and discussion_id. For a group discussion, the replies in your own group."""
    topic, view, why, group = _topic_and_view(_api(), course_id, discussion_id)
    return _window(_discussion_text(topic, view, why, course_id, group), offset, max_chars,
                   lambda end: f"Call get_discussion(course_id={course_id}, discussion_id={discussion_id}, "
                               f"offset={end}) to read on.")


@canvas_tool("Read course announcements")
def get_announcements(course_id: CourseId, offset: Offset = 0, max_chars: MaxChars = MAX_CHARS) -> str:
    """Read a course's announcements in full, newest first: title, date, author and text (pictures as
    [Picture ...] notes for view_file, attached files with their file_id). Long results are cut at max_chars;
    the note at the end gives the offset for older announcements. Replies to one: get_discussion."""
    api = _api()
    rows = api.get_all(f"courses/{course_id}/discussion_topics", {"only_announcements": "true"})
    if not rows:
        return f"Course {course_id} has no announcements that you can see."
    rows.sort(key=lambda t: t.get("posted_at") or t.get("created_at") or "", reverse=True)
    return _window(_announcements_text(rows, course_id), offset, max_chars,
                   lambda end: f"Call get_announcements(course_id={course_id}, offset={end}) for older ones.")


@canvas_tool("Read the course syllabus")
def get_syllabus(course_id: CourseId, offset: Offset = 0, max_chars: MaxChars = MAX_CHARS) -> str:
    """Read a course's syllabus (its Syllabus page in Canvas) as Markdown, with pictures as [Picture ...] notes
    for view_file and links with their ids. The list of assignments and dates that Canvas shows under the
    syllabus comes from list_assignments."""
    api = _api()
    course = api.get(f"courses/{course_id}", {"include[]": ["syllabus_body"]})
    name = _one_line(course.get("name")) or f"Course {course_id}"
    if not strip_tags(course.get("syllabus_body") or "") and "<img" not in (course.get("syllabus_body") or ""):
        return (f"{name} (course_id: {course_id}) has no syllabus text in Canvas. list_modules, list_pages and "
                "list_assignments show what the course has.")
    text = (f"# Syllabus: {name}\n(course_id: {course_id}; {BASE_URL}/courses/{course_id}/assignments/syllabus)\n\n"
            + html_to_markdown(course["syllabus_body"], course_id) + "\n")
    return _window(text, offset, max_chars,
                   lambda end: f"Call get_syllabus(course_id={course_id}, offset={end}) to read on.")


if __name__ == "__main__":
    mcp.run()  # stdio
