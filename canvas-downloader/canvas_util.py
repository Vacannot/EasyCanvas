"""Shared helpers: safe file names, long Windows paths, HTML output and Canvas link patterns."""
import html
import os
import re
from datetime import datetime
from urllib.parse import quote, urlparse

_BAD = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_RESERVED = {"CON", "PRN", "AUX", "NUL"} | {f"{p}{i}" for p in ("COM", "LPT") for i in range(1, 10)}


def safe_name(name, max_len=120, fallback="untitled"):
    """Turn a Canvas title into a file/folder name that works on Windows, macOS and Linux."""
    name = re.sub(r"\s+", " ", _BAD.sub("_", str(name or ""))).strip().rstrip(". ")
    if not name:
        name = fallback
    if name.split(".")[0].upper() in _RESERVED:
        name = "_" + name
    if len(name) > max_len:
        root, ext = os.path.splitext(name)
        if len(ext) > 12:
            root, ext = name, ""
        name = root[: max_len - len(ext)].rstrip(". ") + ext
    return name


def long_path(path):
    """Absolute path string; on Windows, long paths get the \\\\?\\ prefix so they still work."""
    p = os.path.abspath(str(path))
    if os.name == "nt" and len(p) > 240 and not p.startswith("\\\\?\\"):
        p = "\\\\?\\" + p
    return p


def write_text(path, text):
    target = long_path(path)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(target, "w", encoding="utf-8") as f:
        f.write(text)


def rel_link(target, from_file):
    """Relative, URL-encoded link from a local HTML file to another local file or folder."""
    rel = os.path.relpath(os.path.abspath(str(target)), os.path.dirname(os.path.abspath(str(from_file))))
    return quote(rel.replace(os.sep, "/"))


def strip_tags(text):
    return html.unescape(re.sub(r"<[^>]+>", " ", text or "")).strip()


def fmt_date(iso):
    """Canvas UTC timestamp -> local 'YYYY-MM-DD HH:MM'."""
    if not iso:
        return ""
    try:
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone().strftime("%Y-%m-%d %H:%M")
    except ValueError:
        return iso


_CSS = (
    "body{font-family:system-ui,-apple-system,'Segoe UI',sans-serif;max-width:920px;margin:2rem auto;"
    "padding:0 1rem;line-height:1.55;color:#1d1d1f;background:#fff}img,video,iframe{max-width:100%}"
    "table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:.3rem .5rem}"
    ".meta{color:#666;font-size:.9rem}.entry{border-left:3px solid #ddd;padding:.2rem .8rem;margin:.8rem 0}"
    ".tag{display:inline-block;min-width:6rem;font-size:.75rem;color:#777}li{margin:.15rem 0}"
    "@media (prefers-color-scheme:dark){body{background:#161618;color:#e6e6e6}a{color:#8ab4ff}"
    ".meta,.tag{color:#aaa}.entry{border-color:#444}}"
)


def html_page(title, body, meta_html=""):
    t = html.escape(title or "")
    meta = f'<p class="meta">{meta_html}</p>' if meta_html else ""
    return (f'<!doctype html>\n<html><head><meta charset="utf-8"><title>{t}</title><style>{_CSS}</style>'
            f"</head>\n<body><h1>{t}</h1>{meta}\n{body or ''}\n</body></html>\n")


# Links inside Canvas HTML (pages, assignment descriptions, discussion posts ...)
ATTR_URL = re.compile(r"""(\b(?:href|src|data)\s*=\s*)(["'])(.*?)\2""", re.I | re.S)
FILE_ID = re.compile(r"/(?:api/v1/)?(?:(?:courses|users|groups)/\d+/)?files/(\d+)(?=/|$)")
MEDIA_ATTACHMENT = re.compile(r"/media_attachments_iframe/(\d+)")
MEDIA_OBJECT = re.compile(
    r"""(?:/media_objects(?:_iframe)?/|data-media_comment_id=["']?)([0-9a-z]_[0-9a-z]+|m-[0-9a-z]+)""", re.I)
PAGE_SLUG = re.compile(r"/courses/(\d+)/(?:pages|wiki)/([^/?#]+)")


def looks_like_video(url):
    """True for links that are probably one video (or a playlist) that yt-dlp can fetch."""
    try:
        u = urlparse(url)
    except ValueError:
        return False
    host, path = (u.netloc or "").lower(), (u.path or "").lower()
    if host.endswith("youtu.be"):
        return True
    if "youtube" in host:
        return path.startswith(("/watch", "/embed/", "/shorts/", "/live/", "/playlist", "/v/"))
    if "vimeo.com" in host:
        return bool(re.search(r"/\d{5,}", path))
    if "panopto" in host:
        return "viewer.aspx" in path or "embed.aspx" in path
    if "zoom.us" in host:
        return "/rec/" in path
    if "loom.com" in host:
        return path.startswith(("/share/", "/embed/"))
    if "kaltura" in host or "mediasite" in host or host.startswith(("play.", "video.", "videos.")):
        return True
    if "/embediframejs/" in path or "/playmanifest/" in path:  # Kaltura player on the school's own domain
        return True
    return path.endswith((".mp4", ".m4v", ".mov", ".webm", ".mkv", ".m3u8"))
