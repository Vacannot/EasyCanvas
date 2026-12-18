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
import subprocess
import sys
import threading
import time
from pathlib import Path

from canvas_util import safe_name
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
    """How the app shows a downloaded file: pdf, image, text or other."""
    ext = os.path.splitext(name or "")[1].lower()
    if ext == ".pdf":
        return "pdf"
    if ext in VIEW_INLINE:
        return "image"
    if ext in TEXT_EXTS:
        return "text"
    return "other"


class Files:
    def __init__(self, cache, make_api, data_dir):
        self.cache, self.make_api, self.data_dir = cache, make_api, Path(data_dir)
        self._lock = threading.Lock()  # one download at a time: simple, and kind to Canvas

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
            return None
        ctype = (meta.get("content-type") or meta.get("content_type") or "").lower()
        if ctype not in PICTURE_TYPES or not meta.get("url") or (meta.get("size") or 0) > MAX_PICTURE:
            return None
        ext = mimetypes.guess_extension(ctype) or ".img"
        rel = Path("images") / f"{file_id}{ext}"
        api.download(meta["url"], str(self._abs(rel)))
        self.cache.save_image(file_id, str(rel), ctype)
        return self._abs(rel), ctype

    # ---------- show in folder ----------
    def reveal(self, file_id):
        path = self.local_path(file_id)
        if not path:
            raise FileError("This file isn't downloaded.")
        if sys.platform == "win32":
            subprocess.Popen(["explorer", f"/select,{path}"])
        elif sys.platform == "darwin":
            subprocess.Popen(["open", "-R", str(path)])
        else:
            subprocess.Popen(["xdg-open", str(path.parent)])
