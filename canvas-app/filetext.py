"""Plain text from a downloaded file, for the AI (only when the user lets the AI read a course's files) and for
searching inside your downloads (filesearch.py).

PDF (pdftext.py), Word / PowerPoint / Excel (office.py, then the same text conversion as Canvas pages), plain
text and code, and for zip files the list of what's inside. Everything is read from the copy the user already
downloaded: nothing is fetched for this. Results are remembered per file version while the app runs.
"""
import os
import threading
import zipfile

import content
import office
import pdftext

TEXT_EXTS = {".txt", ".md", ".csv", ".m", ".py", ".c", ".h", ".cpp", ".java", ".js", ".json", ".tex", ".r",
             ".sql", ".xml", ".html", ".htm", ".ipynb", ".asm", ".s", ".v", ".vhd", ".sflisp"}
MAX_TEXT_FILE = 2 * 1024 * 1024
_memo, _lock = {}, threading.Lock()


def kind(name):
    ext = os.path.splitext(name or "")[1].lower()
    if ext == ".pdf":
        return "pdf"
    if ext in (".docx", ".pptx", ".xlsx"):
        return "office"
    if ext == ".zip":
        return "zip"
    if ext in TEXT_EXTS:
        return "text"
    return None


def readable(name):
    """Can the app get text out of this kind of file?"""
    return kind(name) is not None


def _read(path, name, limit):
    k = kind(name)
    if k == "pdf":
        return pdftext.text(path, limit)
    if k == "office":
        return content.text(office.render(str(path)))
    if k == "zip":
        with zipfile.ZipFile(path) as z:
            names = [i.filename for i in z.infolist() if not i.is_dir()]
        shown = names[:60]
        return "Files in this zip: " + "; ".join(shown) + (f" … and {len(names) - 60} more" if len(names) > 60 else "")
    if k == "text":
        with open(path, "rb") as f:
            raw = f.read(min(MAX_TEXT_FILE, limit * 4))
        for enc in ("utf-8", "cp1252"):
            try:
                return raw.decode(enc)
            except UnicodeDecodeError:
                continue
        return raw.decode("latin-1")
    return ""


def text(path, name, limit=4000, remember=True):
    """The file's text, squeezed to single spaces and cut to `limit` characters ("" when there's none or it
    can't be read: a scanned PDF, a damaged or password-protected file). remember=False: not kept in memory
    (for the long texts the search index reads once)."""
    try:
        st = os.stat(path)
    except OSError:
        return ""
    key = (str(path), st.st_mtime, st.st_size, limit)
    with _lock:
        if key in _memo:
            return _memo[key]
    try:
        out = " ".join(_read(path, name, limit).split())[:limit]
    except (pdftext.PDFError, office.OfficeError, zipfile.BadZipFile, OSError, ValueError, KeyError,
            RecursionError, RuntimeError):
        out = ""
    if not remember:
        return out
    with _lock:
        if len(_memo) > 2000:
            _memo.clear()
        _memo[key] = out
    return out
