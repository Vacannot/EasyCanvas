"""Files on your computer: downloads you asked for, and pictures shown inside pages.

- Download: only when you press the button. Saved as data/files/<course id>/<file id>-<name>.
- Never overwritten: when Canvas has a newer version and you fetch it, the copy you had is kept next to it,
  renamed "<name> (old <date>)", and listed with the download.
- Pictures inside pages (Canvas files that need your sign-in) are fetched the first time a page shows them
  and kept in data/images/. They're a cache, not your downloads.

Canvas's download links expire, so they're never stored: each download asks Canvas for a fresh one.
"""
import json
import mimetypes
import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from urllib.parse import urlparse

from canvas_util import safe_name
from filesearch import FileIndex
from settings import CanvasError

MAX_PICTURE = 20 * 1024 * 1024
# SVG is safe here: pictures are shown with <img> (no scripts run) and served with a "sandbox" policy
PICTURE_TYPES = {"image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/svg+xml"}
# shown inside the app as they are (everything else is offered as a download or "show in folder")
VIEW_INLINE = {".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
               ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp"}
TEXT_EXTS = {".txt", ".m", ".py", ".c", ".h", ".cpp", ".hpp", ".java", ".js", ".ts", ".csv", ".tsv", ".md",
             ".json", ".xml", ".tex", ".r", ".jl", ".sql", ".sh", ".bat", ".ps1", ".yaml", ".yml", ".ini",
             ".cfg", ".log", ".asm", ".s", ".vhd", ".vhdl", ".v", ".sv", ".hs", ".rs", ".go", ".kt", ".css",
             ".html", ".htm", ".svg"}


class FileError(Exception):
    """Something about a file the user should be told, in plain words."""


def view_kind(name):
    """How the app shows a downloaded file: pdf, image, text, office (Word, PowerPoint, Excel), zip or other."""
    ext = os.path.splitext(name or "")[1].lower()
    if ext == ".pdf":
        return "pdf"
    if ext in (".docx", ".pptx", ".xlsx"):
        return "office"
    if ext == ".zip":
        return "zip"
    if ext in VIEW_INLINE:
        return "image"
    if ext in TEXT_EXTS:
        return "text"
    return "other"


def sniff_picture(head):
    """The picture type of a file from its first bytes, or None if it isn't a picture we show."""
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if head.startswith(b"BM"):
        return "image/bmp"
    text = head.lstrip(b"\xef\xbb\xbf \t\r\n").lower()
    if text.startswith((b"<svg", b"<?xml")) and b"<svg" in head.lower():
        return "image/svg+xml"
    return None


def move_to_trash(path):
    """Put a file in the Recycle Bin (Windows) or Trash (Mac, Linux desktops). Where there's none, delete it.
    Returns True if it went to the bin."""
    path = Path(path)
    try:
        if os.environ.get("CANVAS_APP_NO_TRASH") == "1":  # the tests: don't fill your real Recycle Bin
            pass
        elif sys.platform == "win32":
            import ctypes
            from ctypes import wintypes

            class SHFILEOPSTRUCTW(ctypes.Structure):
                _fields_ = [("hwnd", wintypes.HWND), ("wFunc", wintypes.UINT), ("pFrom", wintypes.LPCWSTR),
                            ("pTo", wintypes.LPCWSTR), ("fFlags", ctypes.c_ushort), ("fAnyOperationsAborted", wintypes.BOOL),
                            ("hNameMappings", ctypes.c_void_p), ("lpszProgressTitle", wintypes.LPCWSTR)]
            FO_DELETE, FOF_SILENT, FOF_NOCONFIRMATION, FOF_ALLOWUNDO, FOF_NOERRORUI = 3, 4, 0x10, 0x40, 0x400
            op = SHFILEOPSTRUCTW(None, FO_DELETE, str(path.resolve()) + "\0", None,
                                 FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI, False, None, None)
            if ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op)) == 0 and not path.exists():
                return True
        elif sys.platform == "darwin":
            script = 'on run argv\ntell application "Finder" to delete (POSIX file (item 1 of argv))\nend run'
            subprocess.run(["osascript", "-e", script, str(path.resolve())], capture_output=True, timeout=30)
            if not path.exists():
                return True
        elif shutil.which("gio"):
            subprocess.run(["gio", "trash", str(path)], capture_output=True, timeout=30)
            if not path.exists():
                return True
    except (OSError, subprocess.SubprocessError, AttributeError, ValueError):
        pass
    if path.exists():
        path.unlink()
    return False


class Files:
    def __init__(self, cache, make_api, data_dir):
        self.cache, self.make_api, self.data_dir = cache, make_api, Path(data_dir)
        self._lock = threading.Lock()  # one download at a time: simple, and kind to Canvas
        self._sources, self._sources_lock = {}, threading.Lock()  # see remember_source
        self.text_index = FileIndex(cache, self)  # search inside your downloads

    # ---------- paths ----------
    def _abs(self, rel):
        path = (self.data_dir / rel).resolve()
        if self.data_dir.resolve() not in path.parents:
            raise FileError("That file is outside the app's data folder.")
        return path

    def local_path(self, file_id):
        """The downloaded copy of a file, or None."""
        dl = self.cache.file(file_id)
        dl = dl and dl.get("download")
        if not dl:
            return None
        path = self._abs(dl["path"])
        return path if path.is_file() else None

    # ---------- downloads ----------
    def _meta(self, api, file_id, course_id):
        paths = ([f"courses/{course_id}/files/{file_id}"] if course_id else []) + [f"files/{file_id}"]
        last = None
        for path in paths:
            try:
                return api.get(path)
            except CanvasError as e:
                last = e
                if e.status not in (401, 403, 404):
                    raise
        raise FileError("Canvas doesn't let you download this file: it's hidden, locked or removed.") from last

    def download(self, file_id):
        """Fetch a file (or its newer version). Returns the cache's file record."""
        f = self.cache.file(file_id)
        if not f or not f.get("course_id"):
            raise FileError("This file isn't in the app's list. Sync, then try again.")
        with self._lock:
            api = self.make_api()
            meta = self._meta(api, file_id, f["course_id"])
            if not meta.get("url") or meta.get("locked_for_user"):
                raise FileError("Canvas doesn't let you download this file yet (it's locked).")
            old = f.get("download")
            if old and not f["updated"] and self._abs(old["path"]).is_file():
                return self.cache.file(file_id)  # you already have this version
            name = meta.get("display_name") or f["name"]
            rel = Path("files") / str(f["course_id"]) / safe_name(f"{file_id}-{name}", 150)
            target = self._abs(rel)
            old_copies = json.loads((old or {}).get("old_copies") or "[]")
            if target.exists():  # never overwrite: keep the copy you had, renamed
                kept = self._keep_old(target, old)
                old_copies.append(str(kept.relative_to(self.data_dir.resolve())))
            elif old and old["path"] != str(rel) and self._abs(old["path"]).is_file():
                old_copies.append(old["path"])  # renamed in Canvas: the copy you had stays where it is
            api.download(meta["url"], str(target))
            self.cache.save_download({
                "file_id": file_id, "course_id": f["course_id"], "name": name, "path": str(rel),
                "size": meta.get("size") if meta.get("size") is not None else target.stat().st_size,
                "updated_at": meta.get("updated_at"), "modified_at": meta.get("modified_at"),
                "fetched_at": time.time(), "old_copies": json.dumps(old_copies),
            })
        self.text_index.kick()  # its text becomes searchable (read in the background)
        return self.cache.file(file_id)

    def _keep_old(self, path, old):
        when = time.strftime("%Y-%m-%d", time.localtime((old or {}).get("fetched_at") or path.stat().st_mtime))
        stem, ext = path.stem, path.suffix
        for n in range(1, 100):
            label = f" (old {when})" if n == 1 else f" (old {when} {n})"
            kept = path.with_name(f"{stem}{label}{ext}")
            if not kept.exists():
                path.rename(kept)
                return kept.resolve()
        raise FileError("Too many old copies of this file; remove some in its folder first.")

    # ---------- pictures inside pages ----------
    def remember_source(self, file_id, url):
        """The Canvas address (with its verifier) a page used for a picture. Kept in memory only, and
        used only when the API won't describe the file (a teacher's own files)."""
        if urlparse(url).scheme == "https":
            with self._sources_lock:
                self._sources[file_id] = url
                while len(self._sources) > 5000:
                    self._sources.pop(next(iter(self._sources)))

    def _picture_from_source(self, api, file_id):
        with self._sources_lock:
            url = self._sources.get(file_id)
        if not url or urlparse(url).netloc.lower() != getattr(api, "host", None):
            return None  # only ever from Canvas itself
        tmp = self._abs(Path("images") / f"{file_id}.part-img")
        try:
            api.download(url, str(tmp))
        except Exception:
            return None
        head = tmp.read_bytes()[:512] if tmp.is_file() else b""
        ctype = sniff_picture(head)
        if not ctype or tmp.stat().st_size > MAX_PICTURE:
            tmp.unlink(missing_ok=True)
            return None
        rel = Path("images") / f"{file_id}{mimetypes.guess_extension(ctype) or '.img'}"
        os.replace(tmp, self._abs(rel))
        self.cache.save_image(file_id, str(rel), ctype)
        return self._abs(rel), ctype

    def picture(self, file_id, course_id=None):
        """(path, content type) of a picture, fetched the first time. None if Canvas won't give it."""
        known = self.cache.image(file_id)
        if known:
            path = self._abs(known["path"])
            if path.is_file():
                return path, known["content_type"]
        api = self.make_api()
        try:
            meta = self._meta(api, file_id, course_id)
        except FileError:
            return self._picture_from_source(api, file_id)
        ctype = (meta.get("content-type") or meta.get("content_type") or "").lower()
        if ctype not in PICTURE_TYPES or not meta.get("url") or (meta.get("size") or 0) > MAX_PICTURE:
            return None
        ext = mimetypes.guess_extension(ctype) or ".img"
        rel = Path("images") / f"{file_id}{ext}"
        api.download(meta["url"], str(self._abs(rel)))
        self.cache.save_image(file_id, str(rel), ctype)
        return self._abs(rel), ctype

    # ---------- deleting a download ----------
    def delete(self, file_id):
        """Remove your downloaded copy of a file and the older copies the app kept of it: to the Recycle Bin / Trash
        where this computer has one, else deleted. The file stays in the app's list and can be downloaded again.
        Returns {"removed": how many files, "trashed": True if they went to the Recycle Bin / Trash}."""
        f = self.cache.file(file_id)
        dl = f and f.get("download")
        if not dl:
            raise FileError("This file isn't downloaded.")
        with self._lock:
            paths = []
            for rel in [dl["path"]] + json.loads(dl.get("old_copies") or "[]"):
                path = self._abs(rel)  # refuses anything outside the data folder
                if path.is_file():
                    paths.append(path)
            trashed = True
            for path in paths:
                trashed = move_to_trash(path) and trashed
            self.cache.delete_download(file_id)
        return {"removed": len(paths), "trashed": trashed and bool(paths)}

    # ---------- show in folder ----------
    def reveal(self, file_id):
        path = self.local_path(file_id)
        if not path:
            raise FileError("This file isn't downloaded.")
        if sys.platform == "win32":
            command = ["explorer", f"/select,{path}"]
        elif sys.platform == "darwin":
            command = ["open", "-R", str(path)]
        else:  # Linux and others: xdg-open comes with desktop systems, not always with minimal ones or WSL
            command = ["xdg-open", str(path.parent)]
        try:
            subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:
            raise FileError(f"Couldn't open the folder on this computer. The file is in {path.parent}") from None
