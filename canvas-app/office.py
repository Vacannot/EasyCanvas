"""Word, PowerPoint and Excel files (and zip archives) shown in the app, with only the standard library.

.docx, .pptx and .xlsx files are zip archives of XML. These readers turn them into simple HTML: text,
headings, lists, tables and pictures (as data: addresses), not the exact layout. The HTML is built from
escaped text, and app.py still passes it through content.clean before it's shown.

Old binary formats (.doc, .ppt, .xls) aren't read: the page offers "Show in folder" for those.
"""
import base64
from datetime import datetime, timedelta
import html
import posixpath
import re
import zipfile
from xml.etree import ElementTree as ET

NS = {
    "w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
    "rel": "http://schemas.openxmlformats.org/package/2006/relationships",
}
R_ID = f"{{{NS['r']}}}id"
R_EMBED = f"{{{NS['r']}}}embed"

OFFICE_EXTS = {".docx", ".pptx", ".xlsx"}
MAX_PART = 30 * 1024 * 1024       # one XML part or picture, unpacked: more than this isn't read (zip bombs)
MAX_PICTURES = 25 * 1024 * 1024   # all pictures in one file together
MAX_ROWS = 300                    # per Excel sheet
MAX_COLS = 50
# the picture kinds content.clean lets through as data: addresses
PICTURE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
                 ".webp": "image/webp"}


class OfficeError(Exception):
    """The file can't be read; the message says so in plain words."""


def esc(text):
    return html.escape(text or "", quote=True)


class _Package:
    """An Office file: its parts, relationships and pictures."""

    def __init__(self, path):
        try:
            self.zip = zipfile.ZipFile(path)
        except (zipfile.BadZipFile, OSError):
            raise OfficeError("This file is damaged, or not really an Office file.") from None
        self.picture_bytes = 0

    def read(self, name):
        try:
            info = self.zip.getinfo(name)
        except KeyError:
            return None
        if info.file_size > MAX_PART:
            raise OfficeError("This file is too big to show in the app. Use “Show in folder”.")
        return self.zip.read(info)

    def xml(self, name):
        data = self.read(name)
        if data is None:
            return None
        try:
            return ET.fromstring(data)
        except ET.ParseError:
            raise OfficeError("This file is damaged and can't be shown.") from None

    def rels(self, part):
        """{relationship id: target part name} for a part."""
        folder, base = posixpath.split(part)
        root = self.xml(posixpath.join(folder, "_rels", base + ".rels"))
        out = {}
        for r in root if root is not None else []:
            target = r.get("Target") or ""
            if r.get("TargetMode") == "External":
                continue
            out[r.get("Id")] = posixpath.normpath(posixpath.join(folder, target)) if not target.startswith("/") \
                else target.lstrip("/")
        return out

    def picture(self, name, alt=""):
        """An <img> with the picture inside it, or a note when it can't be shown."""
        kind = PICTURE_TYPES.get(posixpath.splitext(name or "")[1].lower())
        if not kind:
            return f"<span>[{esc(alt) or 'picture'}]</span>"
        data = self.read(name)
        if data is None or self.picture_bytes + len(data) > MAX_PICTURES:
            return f"<span>[{esc(alt) or 'picture'}]</span>"
        self.picture_bytes += len(data)
        return f'<img src="data:{kind};base64,{base64.b64encode(data).decode()}" alt="{esc(alt)}">'


# ---------- Word ----------
def _word_runs(p, pkg, rels):
    out = []
    for node in p.iter():
        tag = node.tag.split("}")[-1]
        if tag == "r":
            text = "".join((t.text or "") if t.tag.endswith("}t") else "\t" if t.tag.endswith("}tab")
                           else "\n" if t.tag.endswith("}br") else "" for t in node)
            if not text:
                continue
            props = node.find("w:rPr", NS)
            piece = esc(text).replace("\n", "<br>")
            if props is not None and props.find("w:b", NS) is not None and props.find("w:b", NS).get(f"{{{NS['w']}}}val") not in ("0", "false"):
                piece = f"<strong>{piece}</strong>"
            if props is not None and props.find("w:i", NS) is not None and props.find("w:i", NS).get(f"{{{NS['w']}}}val") not in ("0", "false"):
                piece = f"<em>{piece}</em>"
            out.append(piece)
        elif tag == "blip":
            target = rels.get(node.get(R_EMBED))
            if target:
                out.append(pkg.picture(target))
    return "".join(out)


def _word_block(el, pkg, rels):
    tag = el.tag.split("}")[-1]
    if tag == "tbl":
        rows = []
        for tr in el.findall("w:tr", NS):
            cells = []
            for tc in tr.findall("w:tc", NS):
                inner = "".join(_word_block(c, pkg, rels) for c in tc)
                if inner.startswith("<p>") and inner.endswith("</p>") and inner.count("<p>") == 1:
                    inner = inner[3:-4]  # a cell with one paragraph: just its text
                cells.append(f"<td>{inner}</td>")
            rows.append("<tr>" + "".join(cells) + "</tr>")
        return "<table>" + "".join(rows) + "</table>"
    if tag != "p":
        return ""
    inner = _word_runs(el, pkg, rels)
    style = el.find("w:pPr/w:pStyle", NS)
    style = (style.get(f"{{{NS['w']}}}val") or "").lower() if style is not None else ""
    m = re.match(r"(heading|rubrik)\s*(\d)", style)
    if style == "title":
        return f"<h1>{inner}</h1>" if inner else ""
    if m:
        level = min(int(m.group(2)) + 1, 4)
        return f"<h{level}>{inner}</h{level}>" if inner else ""
    if el.find("w:pPr/w:numPr", NS) is not None or style.startswith(("list", "liststycke")):
        return f"<li>{inner}</li>" if inner else ""
    return f"<p>{inner}</p>" if inner else ""


def word(path):
    pkg = _Package(path)
    doc = pkg.xml("word/document.xml")
    if doc is None:
        raise OfficeError("This doesn't look like a Word document.")
    rels = pkg.rels("word/document.xml")
    body = doc.find("w:body", NS)
    parts, in_list = [], False
    for el in body if body is not None else []:
        block = _word_block(el, pkg, rels)
        if block.startswith("<li>") != in_list:
            parts.append("<ul>" if not in_list else "</ul>")
            in_list = not in_list
        parts.append(block)
    if in_list:
        parts.append("</ul>")
    return "".join(parts)


# ---------- PowerPoint ----------
def _slide_text(root, pkg, rels):
    out = []
    for sp in root.iter():
        tag = sp.tag.split("}")[-1]
        if tag == "sp":
            paras = []
            for p in sp.iter(f"{{{NS['a']}}}p"):
                text = "".join(t.text or "" for t in p.iter(f"{{{NS['a']}}}t"))
                if text.strip():
                    level = p.find("a:pPr", NS)
                    indent = int(level.get("lvl") or 0) if level is not None else 0
                    paras.append((indent, esc(text)))
            if not paras:
                continue
            ph = sp.find(".//p:nvPr/p:ph", NS)
            if ph is not None and (ph.get("type") or "") in ("title", "ctrTitle"):
                out.append("<h3>" + " ".join(t for _, t in paras) + "</h3>")
            elif len(paras) == 1:
                out.append(f"<p>{paras[0][1]}</p>")
            else:
                out.append("<ul>" + "".join(f'<li style="margin-left: {i * 1.2}em">{t}</li>' for i, t in paras) + "</ul>")
        elif tag == "pic":
            blip = sp.find(".//a:blip", NS)
            name = sp.find("p:nvPicPr/p:cNvPr", NS)
            target = rels.get(blip.get(R_EMBED)) if blip is not None else None
            if target:
                out.append(pkg.picture(target, name.get("descr") if name is not None else ""))
        elif tag == "graphicFrame":
            tbl = sp.find(".//a:tbl", NS)
            if tbl is not None:
                rows = ["<tr>" + "".join("<td>" + esc("".join(t.text or "" for t in tc.iter(f"{{{NS['a']}}}t"))) + "</td>"
                                         for tc in tr.findall("a:tc", NS)) + "</tr>" for tr in tbl.findall("a:tr", NS)]
                out.append("<table>" + "".join(rows) + "</table>")
    return "".join(out)


def powerpoint(path):
    pkg = _Package(path)
    pres = pkg.xml("ppt/presentation.xml")
    if pres is None:
        raise OfficeError("This doesn't look like a PowerPoint file.")
    rels = pkg.rels("ppt/presentation.xml")
    slides = [rels[s.get(R_ID)] for s in pres.findall("p:sldIdLst/p:sldId", NS) if s.get(R_ID) in rels]
    out = []
    for n, part in enumerate(slides, 1):
        root = pkg.xml(part)
        if root is None:
            continue
        slide_rels = pkg.rels(part)
        body = _slide_text(root, pkg, slide_rels)
        notes_part = next((t for t in slide_rels.values() if "notesSlide" in t), None)
        notes = ""
        if notes_part:
            nroot = pkg.xml(notes_part)
            if nroot is not None:
                texts = [esc("".join(t.text or "" for t in p.iter(f"{{{NS['a']}}}t")))
                         for sp in nroot.iter(f"{{{NS['p']}}}sp")
                         if (ph := sp.find(".//p:nvPr/p:ph", NS)) is not None and ph.get("type") == "body"
                         for p in sp.iter(f"{{{NS['a']}}}p")]
                texts = [t for t in texts if t.strip()]
                if texts:
                    notes = "<aside><b>Notes</b>" + "".join(f"<p>{t}</p>" for t in texts) + "</aside>"
        # plain tags (content.clean drops classes): content.css draws each slide as a card
        out.append(f'<section><h6>Slide {n}</h6>{body or "<p>(no text)</p>"}{notes}</section>')
    return "".join(out) or "<p>This presentation has no slides.</p>"


# ---------- Excel ----------
def _col(ref):
    letters = re.match(r"[A-Z]+", ref or "")
    n = 0
    for ch in letters.group(0) if letters else "A":
        n = n * 26 + ord(ch) - 64
    return n - 1


_DATE_FORMATS = set(range(14, 23)) | {45, 46, 47}  # Excel's built-in date and time formats


def _date_styles(pkg):
    """The cell styles (by index) that show a number as a date or time."""
    root = pkg.xml("xl/styles.xml")
    if root is None:
        return set()
    custom = {}
    for f in root.findall("s:numFmts/s:numFmt", NS):
        code = re.sub(r'"[^"]*"|\[[^]]*\]|\\.', "", f.get("formatCode") or "").lower()
        custom[int(f.get("numFmtId") or 0)] = bool(re.search(r"[dmyhs]", code))
    out = set()
    for i, xf in enumerate(root.findall("s:cellXfs/s:xf", NS)):
        fid = int(xf.get("numFmtId") or 0)
        if fid in _DATE_FORMATS or custom.get(fid):
            out.add(i)
    return out


def _excel_date(text):
    try:
        days = float(text)
    except ValueError:
        return text
    when = datetime(1899, 12, 30) + timedelta(days=days)
    return when.strftime("%Y-%m-%d %H:%M") if days % 1 else when.strftime("%Y-%m-%d")


def excel(path):
    pkg = _Package(path)
    book = pkg.xml("xl/workbook.xml")
    if book is None:
        raise OfficeError("This doesn't look like an Excel file.")
    rels = pkg.rels("xl/workbook.xml")
    shared = []
    sst = pkg.xml("xl/sharedStrings.xml")
    for si in sst if sst is not None else []:
        shared.append("".join(t.text or "" for t in si.iter(f"{{{NS['s']}}}t")))
    dates = _date_styles(pkg)
    out = []
    for sheet in book.findall("s:sheets/s:sheet", NS):
        part = rels.get(sheet.get(R_ID))
        root = pkg.xml(part) if part else None
        if root is None:
            continue
        rows, more = [], 0
        for row in root.iter(f"{{{NS['s']}}}row"):
            if len(rows) >= MAX_ROWS:
                more += 1
                continue
            cells = {}
            for c in row.findall("s:c", NS):
                col = _col(c.get("r"))
                if col >= MAX_COLS:
                    continue
                kind, v = c.get("t"), c.find("s:v", NS)
                if kind == "s" and v is not None and (v.text or "").isdigit() and int(v.text) < len(shared):
                    text = shared[int(v.text)]
                elif kind == "inlineStr":
                    text = "".join(t.text or "" for t in c.iter(f"{{{NS['s']}}}t"))
                elif v is not None:
                    text = v.text or ""
                    if kind is None and (c.get("s") or "").isdigit() and int(c.get("s")) in dates:
                        text = _excel_date(text)
                    elif kind is None and re.fullmatch(r"-?\d+\.\d{6,}", text):
                        text = f"{float(text):.6g}"  # 0.30000000000000004 → 0.3
                else:
                    text = ""
                cells[col] = text
            if cells:
                width = max(cells) + 1
                rows.append("<tr>" + "".join(f"<td>{esc(cells.get(i, ''))}</td>" for i in range(width)) + "</tr>")
        note = f"<p>… and {more} more rows. Open the file to see them all.</p>" if more else ""
        out.append(f"<h3>{esc(sheet.get('name'))}</h3>" + (f"<table>{''.join(rows)}</table>" if rows else "<p>(empty)</p>") + note)
    return "".join(out) or "<p>This workbook has no sheets.</p>"


def render(path, name=None):
    """HTML for a .docx, .pptx or .xlsx file. path may also be an open file (then name gives the kind)."""
    ext = posixpath.splitext(str(name or path).lower())[1]
    reader = {".docx": word, ".pptx": powerpoint, ".xlsx": excel}.get(ext)
    if not reader:
        raise OfficeError("The app can't show this kind of file.")
    return reader(path)


# ---------- zip archives ----------
def zip_entries(path):
    """The files in a zip archive: [{"index", "name", "size"}]."""
    try:
        with zipfile.ZipFile(path) as z:
            return [{"index": i, "name": info.filename, "size": info.file_size}
                    for i, info in enumerate(z.infolist()) if not info.is_dir()]
    except (zipfile.BadZipFile, OSError):
        raise OfficeError("This zip file is damaged.") from None


def zip_read(path, index):
    """(name, bytes) of one file in a zip archive."""
    try:
        with zipfile.ZipFile(path) as z:
            infos = z.infolist()
            if not 0 <= index < len(infos) or infos[index].is_dir():
                raise OfficeError("There's no such file in this zip.")
            info = infos[index]
            if info.file_size > MAX_PART:
                raise OfficeError("This file is too big to show from inside the zip. Unpack it first.")
            return posixpath.basename(info.filename), z.read(info)
    except (zipfile.BadZipFile, OSError, RuntimeError):  # RuntimeError: password protected
        raise OfficeError("This file inside the zip can't be read.") from None
