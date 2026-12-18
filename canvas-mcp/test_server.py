"""Tests for the Canvas MCP server.

    .venv\\Scripts\\python.exe test_server.py            offline checks, then live checks on course 41534
    .venv\\Scripts\\python.exe test_server.py 12345      live checks on another course
    .venv\\Scripts\\python.exe test_server.py --offline  offline checks only

The live part starts the server the way the Claude desktop app does: with the command, args and env of the
"chalmers-canvas" entry in claude_desktop_config.json (or the same defaults before that entry exists), from
another folder, talking MCP over stdio with the official client. It calls every tool, and fails if the
token shows up in any result or in the server's log output (stderr). The token itself is never printed.
"""
import asyncio
import base64
import io
import json
import math
import os
import queue
import re
import struct
import subprocess
import sys
import tempfile
import threading
import urllib.request
import zipfile
import zlib
from pathlib import Path

HERE = Path(__file__).resolve().parent
SERVER_NAME = "chalmers-canvas"
DEFAULT_COURSE = 41534
PICTURE_PAGE = (41095, "bilder-pa-laborationsutrustning")  # a course page with 7 pictures, if you can see it
TOOLS = {"list_courses", "list_modules", "list_pages", "get_page", "list_files", "get_file_text", "view_file",
         "search_course", "list_assignments", "get_assignment", "list_quizzes", "get_quiz", "list_discussions",
         "get_discussion", "get_announcements", "get_syllabus"}
DEFAULT_ENV = {
    "CANVAS_BASE_URL": "https://canvas.chalmers.se",
    "CANVAS_TOKEN_FILE": str(Path.home() / ".canvas_token"),
    "CANVAS_DOWNLOADER_DIR": str(HERE.parent / "canvas-downloader"),
    "PYTHONUTF8": "1",
}
failures = []


def check(ok, label):
    print(("  PASS  " if ok else "  FAIL  ") + label)
    if not ok:
        failures.append(label)
    return ok


def show(text, lines=18):
    rows = text.splitlines()
    for row in rows[:lines]:
        print("    | " + row[:160])
    if len(rows) > lines:
        print(f"    | ... ({len(rows) - lines} more lines)")


def config_files():
    found = sorted((Path(os.environ.get("LOCALAPPDATA", "")) / "Claude-Data").glob("*/claude_desktop_config.json"))
    return found + [Path(os.environ.get("APPDATA", "")) / "Claude" / "claude_desktop_config.json"]


def server_params():
    """command, args and env of the Claude config entry, or the defaults that entry gets."""
    for cfg in config_files():
        try:
            entry = json.loads(cfg.read_text(encoding="utf-8"))["mcpServers"][SERVER_NAME]
        except (OSError, ValueError, KeyError, TypeError):
            continue
        return entry["command"], list(entry.get("args") or []), dict(entry.get("env") or {}), f"config {cfg}"
    return (str(HERE / ".venv" / "Scripts" / "python.exe"), [str(HERE / "canvas_mcp_server.py")], DEFAULT_ENV,
            "defaults (no config entry yet)")


def saved_token(env):
    """The token the server will use, only to check that it never appears in output."""
    if env.get("CANVAS_TOKEN"):
        return env["CANVAS_TOKEN"].strip()
    path = Path(env.get("CANVAS_TOKEN_FILE") or Path.home() / ".canvas_token")
    return path.read_text(encoding="utf-8-sig").strip() if path.is_file() else None


# ---------------------------------------------------------------- offline
def offline():
    print("\n== Offline checks")
    import canvas_mcp_server as s
    from mcp.server.mcpserver.exceptions import ToolError

    html = r'''<h2>Föreläsning 3: Taylor_polynom</h2>
<p>Se \(x_1^2 + y_*\) och $$\int_0^1 f(x)\,dx$$ samt \[ \sum_{k=1}^n k \].</p>
<p><a href="/courses/41534/files/123/download?verifier=SECRETVERIFIER&amp;wrap=1">L3canvas.pdf</a>
 <a href="https://canvas.chalmers.se/courses/41534/pages/kurs-pm">kurs-PM</a>
 <a href="/courses/99/pages/annan">annan</a> <a href="#topp">upp</a></p>
<img src="data:image/png;base64,AAAAAAAAAA" alt="bild"><img src="/courses/41534/files/5/preview?verifier=XYZ">
<img class="equation_image" title="\pm" src="https://canvas.chalmers.se/equation_images/%255Cpm?scale=1"
 alt="LaTeX: \pm" data-equation-content="\pm">
<iframe src="https://www.youtube.com/embed/abc" title="Video: Taylor"></iframe>
<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>x<sup>2</sup></td></tr></table>
<p><math><semantics><mi>x</mi><annotation encoding="application/x-tex">\frac{a}{b}</annotation></semantics></math></p>
<pre><code>kod \(inte matte\)</code></pre><span class="screenreader-only">Extern sida.</span><script>x()</script>'''
    md = s.html_to_markdown(html, 41534)
    check("## Föreläsning 3: Taylor\\_polynom" in md, "page HTML: heading")
    check("$x_1^2 + y_*$" in md and "$$\\int_0^1 f(x)\\,dx$$" in md and "$$\\sum_{k=1}^n k$$" in md,
          "page HTML: typed LaTeX kept exactly as $...$ / $$...$$")
    check("$\\pm$" in md and "$\\frac{a}{b}$" in md, "page HTML: equation images and MathML become LaTeX")
    check("(file_id: 123)" in md and "(page_url: kurs-pm)" in md and "page_url: annan in course 99" in md,
          "page HTML: Canvas links show file_id / page_url")
    check("https://canvas.chalmers.se/courses/41534/files/123/download" in md and "(#topp)" in md,
          "page HTML: links made absolute, anchors kept")
    check("verifier" not in md and "SECRETVERIFIER" not in md and "XYZ" not in md, "page HTML: verifiers removed")
    check("base64" not in md and "[Picture stored inside the page: bild; it can't be shown]" in md,
          "page HTML: pasted data: pictures named, their base64 left out")
    check("[Picture — view_file(file_id=5, course_id=41534)]" in md, "page HTML: a Canvas picture gets its view_file call")
    check("[Video: Taylor](https://www.youtube.com/embed/abc)" in md, "page HTML: an embedded video becomes a link")
    check("| A | B |" in md and "x<sup>2</sup>" in md, "page HTML: table and superscript")
    check("\\(inte matte\\)" in md and "Extern sida" not in md and "x()" not in md,
          "page HTML: code untouched; screen-reader text and scripts removed")

    html = '''<table><tr><td><img src="/courses/41095/files/77/preview" alt="Labbänk"></td><td>text</td></tr></table>
<p><img src="/images/preview.png" alt="Förhandsgranska"> <img src="https://example.com/a.png" alt="extern">
<img src="bilder/lokal.png" alt="lokal"></p>
<iframe src="" style="display: none;"></iframe><iframe src="https://canvas.chalmers.se/" style="display:none"></iframe>
<iframe src="https://play.chalmers.se/embed/secure/iframe/entryId/0_abc" title="Föreläsning 1"></iframe>
<iframe src="https://canvas.chalmers.se/media_attachments_iframe/555?type=video" title="Labbinstruktion"></iframe>
<p><a class="instructure_inline_media_comment video_comment" href="/media_objects/m-abc123">Inspelning</a></p>
<video src="https://canvas.chalmers.se/x.mp4" title="Klipp"></video>'''
    md = s.html_to_markdown(html, 41095)
    show(md, 14)
    check("[Picture: Labbänk — view_file(file_id=77, course_id=41095)] | text |" in md,
          "page HTML: a picture in a table keeps its view_file call (Markdown alone would drop it)")
    check("Förhandsgranska" not in md and "preview.png" not in md, "page HTML: Canvas's own icons left out")
    check("[Picture on another site: extern: https://example.com/a.png]" in md and "[Picture: lokal: bilder/lokal.png]" in md,
          "page HTML: pictures elsewhere named with their address, not fetched")
    check("display" not in md and "](https://canvas.chalmers.se/)" not in md, "page HTML: hidden and empty frames dropped")
    check("[Video: Föreläsning 1](https://play.chalmers.se/embed/secure/iframe/entryId/0_abc)" in md
          and "[Video in Canvas: Labbinstruktion](" in md and "(video in Canvas)" in md and "[Video: Klipp](" in md,
          "page HTML: Kaltura, Canvas media and <video> labelled as videos")

    check(s._decoded("=?utf-8?B?em9vbV8wRsO2Mi5tcDQ=?=") == "zoom_0Fö2.mp4" and s._decoded(" vanlig.pdf ") == "vanlig.pdf"
          and s._decoded("MiHJlbGHMiHNuaW5nIDUubXA0?=") == "MiHJlbGHMiHNuaW5nIDUubXA0?=",
          "file names: MIME-encoded names decoded, broken ones kept")
    kinds = [s._kind("Labb.mlx", "application/octet-stream"), s._kind("fil.m", "text/x-objcsrc"),
             s._kind("data.mat", "application/octet-stream"), s._kind("zoom.mp4", None), s._kind("x", "application/octet-stream"),
             s._kind("Bode.png", "image/png"), s._kind("Rapport.DOCX", ""), s._kind("gammal.ppt", "application/vnd.ms-powerpoint"),
             s._sniff(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 50), s._sniff(b"%PDF-1.7\n"), s._sniff(b"MATLAB 5.0 MAT-file")]
    check(kinds == ["mlx", "text", "mat", "video", None, "image", "docx", "legacy", "video", "pdf", "mat"],
          f"file kinds from name, type and first bytes: {kinds}")
    files_offline(s, ToolError)
    robustness_offline(s, ToolError)
    content_offline(s, ToolError)
    found_offline(s, ToolError)

    text = "\n".join(f"line {i} " + "x" * (i % 70) for i in range(3000))
    parts, offset = [], 0
    while True:
        part = s._window(text, offset, 5000, lambda end: f"offset={end}")
        m = re.search(r"\[Cut at character (\d+) of", part)
        body = re.sub(r"^\[\.\.\.continued from character \d+ of \d+\]\n", "", part)
        parts.append(re.sub(r"\n*\[Cut at character \d+ of \d+\. offset=\d+\]$", "", body))
        if not m:
            break
        offset = int(m.group(1))
    joined = "".join(p if p.endswith("\n") or i == len(parts) - 1 else p + "\n" for i, p in enumerate(parts))
    check(joined.rstrip() == text.rstrip() and len(parts) > 3,
          f"cut + offset: {len(parts)} parts read back to the full text")

    api = s.ReadOnlyCanvas(s.BASE_URL, token="1~offlinetestnotreal")
    refused = 0
    for req in (urllib.request.Request(s.BASE_URL + "/api/v1/x", data=b"a=1"),
                urllib.request.Request(s.BASE_URL + "/api/v1/x", method="DELETE"),
                urllib.request.Request(s.BASE_URL + "/api/v1/x", method="PUT")):
        try:
            api._opener.open(req)
        except PermissionError:
            refused += 1
    check(refused == 3, "read-only guard refuses POST/DELETE/PUT before anything is sent")

    fake = "98765~" + "Q" * 64
    s._secrets.add(fake)
    scrubbed = s._scrub(f"error {fake} and https://x/files/1/download?verifier=abc123&x=1")
    check(fake not in scrubbed and "abc123" not in scrubbed, "scrub hides tokens and verifiers")
    s._secrets.discard(fake)

    paths = {1: "", 2: "1. AL 2026", 3: "1. AL 2026/Föreläsningar", 4: "1. AL 2026/Övningar"}
    check(s._pick_folders("forelasningar", paths) == {3} and s._pick_folders("1. AL 2026", paths) == {2, 3, 4}
          and s._pick_folders("4", paths) == {4}, "folder filter: name, path, id, accents ignored")
    try:
        s._pick_folders("finns inte", paths)
        check(False, "folder filter: unknown folder gives a clear error")
    except ToolError as e:
        check("No folder matches" in str(e), "folder filter: unknown folder gives a clear error")

    check(s._decode("Föreläsning".encode("cp1252")) == "Föreläsning"
          and s._decode("Övning".encode("utf-16")) == "Övning", "text files: UTF-8 / cp1252 / UTF-16")
    check(s._tidy_pdf_text("best¨amma f˚ar ﬁnns id´e x² ¨ 3")
          == "bestämma får finns idé x² ¨ 3", "PDF text: LaTeX accents joined, ligatures spelled out, x² kept")

    pdfs = sorted((HERE.parent).glob("MVE630*/Files/**/*.pdf"))[:2]
    for pdf in pdfs:
        out = s._pdf_pages(pdf.read_bytes(), 0, 1, 2500)
        total = re.search(r"PDF with (\d+) pages", out)
        check(bool(total) and "--- Page 1 of" in out, f"PDF text page by page: {pdf.name} ({total and total.group(1)} pages)")
        show(out, 12)
        whole = s._pdf_pages(pdf.read_bytes(), 0, 1, 100_000)
        check(not re.search("[¨˚] ?[aoAO]", whole), f"no loose LaTeX accents left in {pdf.name} (å, ä, ö joined)")
        if total and int(total.group(1)) > 1 and "start_page=" in out:
            nxt = int(re.search(r"start_page=(\d+)", out).group(1))
            check(f"--- Page {nxt} of" in s._pdf_pages(pdf.read_bytes(), 0, nxt, 2500), f"PDF continues at page {nxt}")
    if not pdfs:
        print("  (no local PDFs found for the PDF check)")
    else:  # a PDF inside a zip, as old exams often come: every call in its notes keeps the part
        part = f"tentor/{pdfs[0].name}"
        inner, kind, _ = s._resolve(make_zip({part: pdfs[0].read_bytes()}), "zip", "tentor.zip", part)
        out = s._pdf_pages(inner, 7, 1, 2500, part)
        calls = re.findall(r"(?:get_file_text|view_file)\(file_id=7[^)]*\)", out)
        check(kind == "pdf" and calls and all(f'part="{part}"' in c for c in calls),
              f"PDF inside a zip: read page by page, and its {len(calls)} continue/view calls keep part=")
    if pdfs:  # Claude may read several PDFs at once; tools run on worker threads and MuPDF isn't thread-safe
        from concurrent.futures import ThreadPoolExecutor
        jobs = [(pdf.read_bytes(), page) for pdf in pdfs for page in (1, 2)] * 4
        alone = [s._pdf_pages(data, 0, page, 2500) for data, page in jobs]
        with ThreadPoolExecutor(8) as pool:
            together = list(pool.map(lambda job: s._pdf_pages(job[0], 0, job[1], 2500), jobs))
        check(together == alone, f"{len(jobs)} PDF reads on 8 threads at once give the same text as one at a time")

        # PDF pages as pictures: as large as Claude reads at full size, small enough to send
        for pdf in pdfs:
            picture, fmt, w, h, total = s._pdf_picture(pdf.read_bytes(), 1)
            tokens = math.ceil(w / 28) * math.ceil(h / 28)
            check(picture[:8] == b"\x89PNG\r\n\x1a\n" and max(w, h) <= 2576 and 4000 <= tokens <= 4784
                  and len(picture) <= s._MAX_IMAGE_BYTES,
                  f"page picture: {pdf.name} page 1 as {fmt}, {w}x{h} px, {tokens} tokens, {len(picture) // 1000} KB")
        check(s._pdf_picture(pdfs[0].read_bytes(), 999)[0] is None, "page picture: no picture past the last page")
        with ThreadPoolExecutor(8) as pool:
            pictures = list(pool.map(lambda job: s._pdf_picture(job[0], job[1])[0], jobs[:8]))
        check(pictures == [s._pdf_picture(data, page)[0] for data, page in jobs[:8]],
              "8 page pictures on 8 threads at once are the same as one at a time")
    import pymupdf  # a scan-like page (random noise) must become a JPEG small enough to send
    noisy = pymupdf.open()
    noisy.new_page().insert_image(pymupdf.Rect(0, 0, 595, 842), pixmap=pymupdf.Pixmap(
        pymupdf.csRGB, 600, 800, os.urandom(600 * 800 * 3), False))
    picture, fmt, w, h, _ = s._pdf_picture(noisy.tobytes(), 1)
    check(fmt == "jpeg" and picture[:3] == b"\xff\xd8\xff" and len(picture) <= s._MAX_IMAGE_BYTES,
          f"page picture: a scan-like page becomes a {fmt} of {len(picture) // 1000} KB ({w}x{h} px)")
    try:
        s._pdf_pages(b"not a pdf at all", 0, 1, 1000)
        check(False, "a damaged PDF gives a clear error")
    except ToolError as e:
        check("could not be opened" in str(e), "a damaged PDF gives a clear error")
    if pdfs:  # MuPDF complains about broken files; none of that may reach stdout, which carries MCP
        probe = subprocess.run(
            [sys.executable, "-c", "import sys, canvas_mcp_server as s\n"
             "data = open(sys.argv[1], 'rb').read()\n"
             "for bad in (data[: len(data) // 2], data[:200] + b'garbage' * 50):\n"
             "    try:\n        s._pdf_pages(bad, 0, 1, 1000)\n    except Exception:\n        pass\n",
             str(pdfs[0])], cwd=str(HERE), capture_output=True, text=True, timeout=120)
        check(probe.stdout == "", f"damaged PDFs write nothing to stdout ({len(probe.stderr)} characters "
                                  "went to stderr instead)")


# ---------------------------------------------------------------- offline: Office, MATLAB, zip and picture files
XMLNS = " ".join(f'xmlns:{k}="{v}"' for k, v in {
    "w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "m": "http://schemas.openxmlformats.org/officeDocument/2006/math",
    "wp": "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "pic": "http://schemas.openxmlformats.org/drawingml/2006/picture",
    "mc": "http://schemas.openxmlformats.org/markup-compatibility/2006",
    "wps": "http://schemas.microsoft.com/office/word/2010/wordprocessingShape",
    "v": "urn:schemas-microsoft-com:vml", "o": "urn:schemas-microsoft-com:office:office",
    "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
    "c": "http://schemas.openxmlformats.org/drawingml/2006/chart",
    "a14": "http://schemas.microsoft.com/office/drawing/2010/main"}.items())
XL = ('xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"')


def rels(*items):
    """A .rels part from (id, type, target) and (id, type, target, 'External') items."""
    rows = "".join(f'<Relationship Id="{i[0]}" Type="http://schemas.openxmlformats.org/officeDocument/2006/'
                   f'relationships/{i[1]}" Target="{i[2]}"' + (' TargetMode="External"' if len(i) > 3 else "") + "/>"
                   for i in items)
    return f'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{rows}</Relationships>'


def make_zip(files):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in files.items():
            z.writestr(name, data)
    return buf.getvalue()


def docx_fixture(png):
    lists = "".join(f'<w:p><w:pPr><w:numPr><w:ilvl w:val="{lvl}"/><w:numId w:val="{num}"/></w:numPr></w:pPr>'
                    f'<w:r><w:t>{text}</w:t></w:r></w:p>' for lvl, num, text in (
                        (0, 1, "första"), (0, 1, "andra"), (1, 1, "under"), (0, 1, "tredje"), (0, 2, "punkt")))
    body = (
        '<w:p><w:pPr><w:pStyle w:val="Rubrik1"/></w:pPr><w:r><w:t>Inledning</w:t></w:r></w:p>'
        '<w:p><w:pPr><w:pStyle w:val="Innehll1"/></w:pPr><w:r><w:t>Innehåll ..... 1</w:t></w:r></w:p>'
        '<w:p><w:r><w:t xml:space="preserve">Text med </w:t></w:r><w:hyperlink r:id="rIdLink"><w:r><w:t>en länk</w:t>'
        '</w:r></w:hyperlink><w:r><w:t xml:space="preserve"> och x</w:t></w:r><w:r><w:rPr><w:vertAlign '
        'w:val="superscript"/></w:rPr><w:t>2</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r><w:del><w:r>'
        '<w:delText>borttaget</w:delText></w:r></w:del><w:ins><w:r><w:t xml:space="preserve"> tillagt</w:t></w:r>'
        '</w:ins></w:p>' + lists +
        '<w:p><m:oMathPara><m:oMath><m:f><m:num><m:r><m:t>a</m:t></m:r></m:num><m:den><m:r><m:t>b</m:t></m:r></m:den>'
        '</m:f><m:r><m:t>+</m:t></m:r><m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup>'
        '</m:sSup><m:r><m:t>+</m:t></m:r><m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr><m:sub><m:r><m:t>k=1</m:t>'
        '</m:r></m:sub><m:sup><m:r><m:t>n</m:t></m:r></m:sup><m:e><m:r><m:t>k</m:t></m:r></m:e></m:nary><m:r><m:t>+'
        '</m:t></m:r><m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e><m:r><m:t>y</m:t></m:r></m:e></m:rad>'
        '<m:r><m:t>+</m:t></m:r><m:func><m:fName><m:r><m:t>sin</m:t></m:r></m:fName><m:e><m:d><m:e><m:r><m:t>t</m:t>'
        '</m:r></m:e></m:d></m:e></m:func></m:oMath></m:oMathPara></w:p>'
        '<w:p><w:r><w:t xml:space="preserve">Grekiska: </w:t></w:r><w:r><w:rPr><w:rFonts w:ascii="Symbol" '
        'w:hAnsi="Symbol"/></w:rPr><w:t>a</w:t></w:r><w:r><w:sym w:font="Symbol" w:char="F062"/></w:r></w:p>'
        '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B|C</w:t></w:r></w:p></w:tc>'
        '</w:tr><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>bred</w:t></w:r></w:p></w:tc></w:tr>'
        '</w:tbl>'
        '<w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="Bild 1" descr="Kretsschema"/><a:graphic>'
        '<a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill></pic:pic></a:graphicData>'
        '</a:graphic></wp:inline></w:drawing></w:r></w:p>'
        '<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor><wp:docPr id="2" name="Ruta"/>'
        '<a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>Rutans text</w:t></w:r></w:p>'
        '</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice>'
        '<mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>Rutans text</w:t></w:r></w:p>'
        '</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>'
        '<w:p><w:r><w:object><v:shape><v:imagedata r:id="rIdWmf"/></v:shape><o:OLEObject ProgID="Equation.3" '
        'r:id="rIdOle"/></w:object></w:r></w:p>')
    return make_zip({
        "_rels/.rels": rels(("rId1", "officeDocument", "word/document.xml")),
        "word/document.xml": f'<w:document {XMLNS}><w:body>{body}<w:sectPr/></w:body></w:document>',
        "word/_rels/document.xml.rels": rels(
            ("rIdStyles", "styles", "styles.xml"), ("rIdNum", "numbering", "numbering.xml"),
            ("rIdFoot", "footnotes", "footnotes.xml"), ("rIdLink", "hyperlink", "https://www.chalmers.se/", "External"),
            ("rIdImg", "image", "media/image1.png"), ("rIdWmf", "image", "media/image2.wmf"),
            ("rIdOle", "oleObject", "embeddings/oleObject1.bin")),
        "word/styles.xml": f'<w:styles {XMLNS}><w:style w:type="paragraph" w:styleId="Rubrik1"><w:name w:val="heading 1"/>'
                           '</w:style><w:style w:type="paragraph" w:styleId="Innehll1"><w:name w:val="toc 1"/>'
                           '</w:style></w:styles>',
        "word/numbering.xml": f'<w:numbering {XMLNS}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start '
                              'w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl><w:lvl w:ilvl="1">'
                              '<w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2)"/></w:lvl>'
                              '</w:abstractNum><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt '
                              'w:val="bullet"/><w:lvlText w:val="•"/></w:lvl></w:abstractNum><w:num w:numId="1">'
                              '<w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/>'
                              '</w:num></w:numbering>',
        "word/footnotes.xml": f'<w:footnotes {XMLNS}><w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t '
                              'xml:space="preserve"> Se kursboken.</w:t></w:r></w:p></w:footnote></w:footnotes>',
        "word/media/image1.png": png, "word/media/image2.wmf": b"\xd7\xcd\xc6\x9a not really a metafile",
        "word/media/image3.png": png, "word/embeddings/oleObject1.bin": b"ole",
    })


def pptx_fixture(png):
    def shape(name, ph, *paragraphs):
        return (f'<p:sp><p:nvSpPr><p:cNvPr id="2" name="{name}"/><p:cNvSpPr/><p:nvPr>{ph}</p:nvPr></p:nvSpPr>'
                f'<p:txBody>{"".join(paragraphs)}</p:txBody></p:sp>')

    def cell(text):
        return f'<a:tc><a:txBody><a:p><a:r><a:t>{text}</a:t></a:r></a:p></a:txBody></a:tc>'

    first = (f'<p:sld {XMLNS}><p:cSld><p:spTree>'
             + shape("Titel", '<p:ph type="title"/>', '<a:p><a:r><a:t>Första bilden</a:t></a:r></a:p>')
             + shape("Innehåll", '<p:ph idx="1"/>', '<a:p><a:r><a:t>Punkt ett</a:t></a:r></a:p>',
                     '<a:p><a:pPr lvl="1"/><a:r><a:t>Underpunkt</a:t></a:r><a:r><a:rPr baseline="30000"/><a:t>2</a:t>'
                     '</a:r></a:p>',
                     '<a:p><mc:AlternateContent><mc:Choice Requires="a14"><a14:m><m:oMathPara><m:oMath><m:sSub><m:e>'
                     '<m:r><m:t>v</m:t></m:r></m:e><m:sub><m:r><m:t>0</m:t></m:r></m:sub></m:sSub></m:oMath>'
                     '</m:oMathPara></a14:m></mc:Choice><mc:Fallback><a:r><a:t>[reservbild]</a:t></a:r></mc:Fallback>'
                     '</mc:AlternateContent></a:p>')
             + '<p:pic><p:nvPicPr><p:cNvPr id="4" name="Bild 3" descr="Graf"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>'
               '<p:blipFill><a:blip r:embed="rId2"/></p:blipFill><p:spPr/></p:pic>'
             + '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="5" name="Tabell"/><p:cNvGraphicFramePr/><p:nvPr/>'
               '</p:nvGraphicFramePr><a:graphic><a:graphicData><a:tbl><a:tr>' + cell("t") + cell("s") + '</a:tr><a:tr>'
             + cell("0") + cell("1,5") + '</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>'
             + '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="6" name="Diagram"/><p:cNvGraphicFramePr/><p:nvPr/>'
               '</p:nvGraphicFramePr><a:graphic><a:graphicData><c:chart r:id="rId3"/></a:graphicData></a:graphic>'
               '</p:graphicFrame>'
             + shape("Nr", '<p:ph type="sldNum"/>', '<a:p><a:fld type="slidenum"><a:t>sidnummer 1</a:t></a:fld></a:p>')
             + '</p:spTree></p:cSld></p:sld>')
    second = (f'<p:sld {XMLNS} show="0"><p:cSld><p:spTree>'
              + shape("Titel", '<p:ph type="ctrTitle"/>', '<a:p><a:r><a:t>Andra bilden</a:t></a:r></a:p>')
              + shape("Textruta", "", '<a:p><a:r><a:t>Fri text</a:t></a:r></a:p>')
              + '</p:spTree></p:cSld></p:sld>')
    chart = (f'<c:chartSpace {XMLNS}><c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t>Hastighet</a:t></a:r></a:p>'
             '</c:rich></c:tx></c:title><c:plotArea><c:lineChart><c:ser><c:tx><c:strRef><c:strCache><c:pt idx="0">'
             '<c:v>v (m/s)</c:v></c:pt></c:strCache></c:strRef></c:tx><c:cat><c:numRef><c:numCache><c:pt idx="0">'
             '<c:v>0</c:v></c:pt><c:pt idx="1"><c:v>1</c:v></c:pt></c:numCache></c:numRef></c:cat><c:val><c:numRef>'
             '<c:numCache><c:pt idx="0"><c:v>2.5</c:v></c:pt><c:pt idx="1"><c:v>4.0000000000000009</c:v></c:pt>'
             '</c:numCache></c:numRef></c:val></c:ser></c:lineChart></c:plotArea></c:chart></c:chartSpace>')
    notes = (f'<p:notes {XMLNS}><p:cSld><p:spTree>'
             + shape("Anteckningar", '<p:ph type="body" idx="1"/>', '<a:p><a:r><a:t>Säg detta</a:t></a:r></a:p>')
             + '</p:spTree></p:cSld></p:notes>')
    return make_zip({
        "_rels/.rels": rels(("rId1", "officeDocument", "ppt/presentation.xml")),
        "ppt/presentation.xml": f'<p:presentation {XMLNS}><p:sldIdLst><p:sldId id="257" r:id="rId9"/><p:sldId id="256" '
                                'r:id="rId8"/></p:sldIdLst></p:presentation>',
        "ppt/_rels/presentation.xml.rels": rels(("rId8", "slide", "slides/slide1.xml"),
                                                ("rId9", "slide", "slides/slide2.xml")),
        "ppt/slides/slide2.xml": first,  # the presentation lists slide2.xml first
        "ppt/slides/_rels/slide2.xml.rels": rels(("rId2", "image", "../media/image1.png"),
                                                 ("rId3", "chart", "../charts/chart1.xml"),
                                                 ("rId4", "notesSlide", "../notesSlides/notesSlide1.xml")),
        "ppt/slides/slide1.xml": second, "ppt/charts/chart1.xml": chart,
        "ppt/notesSlides/notesSlide1.xml": notes, "ppt/media/image1.png": png,
    })


def xlsx_fixture():
    sheet = (f'<worksheet {XL}><sheetData>'
             '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
             '<row r="2"><c r="A2" t="inlineStr"><is><t>pi</t></is></c><c r="B2"><v>3.14159</v></c></row>'
             '<row r="3"><c r="A3" t="s"><v>2</v></c><c r="B3"><v>0.30000000000000004</v></c></row>'
             '<row r="5"><c r="B5" s="1"><v>46343</v></c><c r="C5" s="2"><v>46343.75</v></c><c r="D5" s="3"><v>0.25</v>'
             '</c><c r="E5" s="4"><v>0.5</v></c><c r="F5"><f>B2*2</f><v>6.28318</v></c><c r="G5" t="b"><v>1</v></c>'
             '<c r="H5" t="e"><v>#DIV/0!</v></c></row></sheetData></worksheet>')
    return make_zip({
        "_rels/.rels": rels(("rId1", "officeDocument", "xl/workbook.xml")),
        "xl/workbook.xml": f'<workbook {XL}><workbookPr/><sheets><sheet name="Data" sheetId="1" r:id="rId1"/>'
                           '<sheet name="Dold" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels": rels(("rId1", "worksheet", "worksheets/sheet1.xml"),
                                           ("rId2", "worksheet", "worksheets/sheet2.xml"),
                                           ("rId3", "sharedStrings", "sharedStrings.xml"), ("rId4", "styles", "styles.xml")),
        "xl/worksheets/sheet1.xml": sheet,
        "xl/worksheets/sheet2.xml": f'<worksheet {XL}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>gömd</t>'
                                    '</is></c></row></sheetData></worksheet>',
        "xl/sharedStrings.xml": f'<sst {XL}><si><t>Namn</t></si><si><t>Värde</t></si><si><r><t>A</t></r><r><t>_x0026_B'
                                '</t></r></si></sst>',
        "xl/styles.xml": f'<styleSheet {XL}><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd\\ '
                         'hh:mm"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/>'
                         '<xf numFmtId="9"/><xf numFmtId="20"/></cellXfs></styleSheet>',
    })


def mlx_fixture(png):
    def p(style, inner):
        return f'<w:p><w:pPr><w:pStyle w:val="{style}"/></w:pPr>{inner}</w:p>'

    def t(text):
        return f'<w:r><w:t xml:space="preserve">{text}</w:t></w:r>'

    body = (p("title", t("Labb 2")) + p("TOC1", t("2.1 Listor"))
            + '<w:p><mc:AlternateContent><mc:Choice Requires="R2018a"><w:pPr><w:pStyle w:val="heading3"/></w:pPr>'
              '</mc:Choice><mc:Fallback><w:pPr><w:pStyle w:val="heading"/></w:pPr></mc:Fallback></mc:AlternateContent>'
            + t("Delrubrik") + '</w:p>'
            + p("text", t("En vektor i ") + '<w:customXml w:element="equation"><w:customXmlPr><w:attr w:name='
                '"displayStyle" w:val="false"/></w:customXmlPr>' + t("{\\bf R}^n") + '</w:customXml>' + t("."))
            + p("code", t("x = [1 2 3];")) + p("code", t("   plot(x)"))
            + p("text", '<w:customXml w:element="image"><w:customXmlPr><w:attr w:name="height" w:val="10"/><w:attr '
                'w:name="width" w:val="10"/><w:attr w:name="relationshipId" w:val="rId1"/></w:customXmlPr></w:customXml>'))
    return make_zip({
        "matlab/document.xml": f'<w:document {XMLNS}><w:body>{body}</w:body></w:document>',
        "matlab/_rels/document.xml.rels": rels(("rId1", "image", "../media/image1.png")),
        "media/image1.png": png,
    })


def mat_element(dtype, data):
    """A MAT v5 data element; MATLAB packs data of 1 to 4 bytes into the tag word."""
    if 0 < len(data) <= 4:
        return struct.pack("<I", dtype | len(data) << 16) + data.ljust(4, b"\0")
    return struct.pack("<II", dtype, len(data)) + data + b"\0" * (-len(data) % 8)


def mat_matrix(name, cls, dims, *data, flags=0):
    body = (mat_element(6, struct.pack("<II", cls | flags, 0)) + mat_element(5, struct.pack(f"<{len(dims)}i", *dims))
            + mat_element(1, name.encode()) + b"".join(data))
    return struct.pack("<II", 14, len(body)) + body


def mat_doubles(*values):
    return mat_element(9, struct.pack(f"<{len(values)}d", *values))


def mat_chars(text):
    return mat_element(4, struct.pack(f"<{len(text)}H", *map(ord, text)))


def mat_file(*variables):
    head = b"MATLAB 5.0 MAT-file, Platform: test".ljust(116, b" ") + b"\0" * 8 + struct.pack("<H", 0x0100) + b"IM"
    return head + b"".join(variables)


def mat_fixture():
    """A MATLAB v5 .mat file: a matrix, text, a compressed int32 vector, a cell, a struct, a complex number."""
    vector = mat_matrix("v", 12, [1, 3], mat_element(5, struct.pack("<3i", 7, 8, 9)))
    return mat_file(
        mat_matrix("M", 6, [2, 3], mat_doubles(1, 4, 2, 5, 3, 6)),
        mat_matrix("namn", 4, [1, 3], mat_chars("hej")),
        (lambda packed: struct.pack("<II", 15, len(packed)) + packed)(zlib.compress(vector)),
        mat_matrix("c", 1, [1, 2], mat_matrix("", 6, [1, 1], mat_doubles(42)), mat_matrix("", 4, [1, 2], mat_chars("ok"))),
        mat_matrix("s", 2, [1, 1], mat_element(5, struct.pack("<i", 8)),
                   mat_element(1, b"a".ljust(8, b"\0") + b"b".ljust(8, b"\0")),
                   mat_matrix("", 6, [1, 1], mat_doubles(5)), mat_matrix("", 4, [1, 1], mat_chars("x"))),
        mat_matrix("z", 6, [1, 1], mat_doubles(1), mat_doubles(2), flags=0x800),
        mat_matrix("", 9, [1, 4], mat_element(2, b"\1\2\3\4")),  # MATLAB's own bookkeeping, without a name
    )


def picture_fixtures():
    import pymupdf
    small = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 60, 40), False)
    small.clear_with(200)
    png = small.tobytes("png")
    photo = pymupdf.Pixmap(pymupdf.csRGB, 300, 200, os.urandom(300 * 200 * 3), False).tobytes("jpg", jpg_quality=70)
    exif = b"II*\x00" + struct.pack("<I", 8) + struct.pack("<H", 1) + struct.pack("<HHII", 0x0112, 3, 1, 6) + b"\0" * 4
    sideways = photo[:2] + b"\xff\xe1" + struct.pack(">H", len(exif) + 8) + b"Exif\0\0" + exif + photo[2:]
    big = pymupdf.Pixmap(pymupdf.csRGB, 4000, 1500, os.urandom(4000 * 1500 * 3), False).tobytes("png")
    gif = (b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00"
           b"\x01\x00\x01\x00\x00\x02\x02D\x01\x00;")
    row = b"\x00\x00\xff" * 3 + b"\x00\x00\x00"  # 3 red pixels and padding to 4 bytes
    bmp = (b"BM" + struct.pack("<IHHI", 54 + 2 * len(row), 0, 0, 54)
           + struct.pack("<IiiHHIIiiII", 40, 3, 2, 1, 24, 0, 2 * len(row), 2835, 2835, 0, 0) + row * 2)
    svg = (b'<svg xmlns="http://www.w3.org/2000/svg" width="300" height="150"><rect width="300" height="150" '
           b'fill="#4a8"/><text x="20" y="80" font-size="40">Hej</text></svg>')
    return png, sideways, big, gif, bmp, svg


def files_offline(s, ToolError):
    import pymupdf
    png, sideways, big, gif, bmp, svg = picture_fixtures()

    def tokens(w, h):
        return math.ceil(w / 28) * math.ceil(h / 28)

    data, fmt, w, h = s._image_picture(png, "image", "liten.png")
    check(data == png and (fmt, w, h) == ("png", 60, 40), "picture file: a PNG that fits is passed on unchanged")
    check(s._jpeg_orientation(sideways) == 6, "picture file: EXIF orientation read (6 = stored sideways)")
    data, fmt, w, h = s._image_picture(sideways, "image", "mobil.jpg")
    check((w, h) == (200, 300) and data[:3] == b"\xff\xd8\xff" or data[:4] == b"\x89PNG" and (w, h) == (200, 300),
          f"picture file: a sideways phone photo is turned upright ({w}x{h}, was stored 300x200)")
    data, fmt, w, h = s._image_picture(big, "image", "stor.png")
    check(max(w, h) <= 2576 and tokens(w, h) <= 4784 and len(data) <= s._MAX_IMAGE_BYTES and w / h > 2.6,
          f"picture file: a 4000x1500 picture shrunk to {w}x{h} ({fmt}, {len(data) // 1000} KB), same shape")
    data, fmt, w, h = s._image_picture(gif, "image", "liten.gif")
    check(data == gif and (fmt, w, h) == ("gif", 1, 1), "picture file: a GIF that fits is passed on unchanged")
    data, fmt, w, h = s._image_picture(bmp, "image", "bild.bmp")
    check(fmt == "png" and (w, h) == (3, 2) and pymupdf.Pixmap(data).pixel(0, 0) == (255, 0, 0),
          "picture file: a BMP becomes a PNG, same size and colours, never enlarged")
    data, fmt, w, h = s._image_picture(svg, "svg", "ritning.svg")
    check(fmt == "png" and w >= 300 and tokens(w, h) <= 4784, f"picture file: an SVG drawn as a {w}x{h} PNG")
    try:
        s._image_picture(b"\x89PNG\r\n\x1a\nbroken", "image", "trasig.png")
        check(False, "picture file: a damaged picture gives a clear error")
    except ToolError as e:
        check("could not be opened as a picture" in str(e), "picture file: a damaged picture gives a clear error")

    word = s._file_text(docx_fixture(png), "docx", "rapport.docx", 7)
    show(word, 40)
    check("# Inledning" in word and "Innehåll ....." not in word,
          "Word: headings by style name (also Swedish style ids), table of contents left out")
    check("[en länk](https://www.chalmers.se/)" in word and "x<sup>2</sup>" in word and "tillagt" in word
          and "borttaget" not in word, "Word: links, superscript, tracked changes as accepted")
    check("1. första\n2. andra\n  a) under\n3. tredje" in word and "- punkt" in word,
          "Word: numbered lists numbered as Word shows them (1. 2. a) 3.), bullets as '- '")
    check(r"$$\frac{a}{b}+{x}^{2}+\sum_{k=1}^{n} k+\sqrt{y}+\sin \left( t \right)$$" in word,
          "Word: equations (Office Math) as LaTeX")
    check("Grekiska: αβ" in word, "Word: Greek typed in the Symbol font becomes real Greek letters")
    check("| A | B\\|C |" in word and "| bred |  |" in word, "Word: tables, merged cells kept in their columns")
    check('[Picture: Kretsschema — view_file(file_id=7, part="word/media/image1.png")]' in word,
          "Word: pictures named with alt text and the view_file call")
    check(word.count("Rutans text") == 1 and "[Text box: Rutans text]" in word, "Word: a text box read once")
    check("[^1]" in word and "[^1]: Se kursboken." in word, "Word: footnotes")
    check("Equation.3" in word and "can't be read or shown" in word, "Word: old equation objects named honestly")
    check('part="word/media/image3.png"' in word and "Other pictures in the file" in word,
          "Word: pictures not placed in the text are listed too")

    slides = s._file_text(pptx_fixture(png), "pptx", "bilder.pptx", 7)
    show(slides, 30)
    check(slides.find("## Slide 1: Första bilden") < slides.find("## Slide 2: Andra bilden (hidden slide)") != -1
          and slides.find("## Slide 1: Första bilden") != -1, "PowerPoint: slides in the presentation's order, titles")
    check("- Punkt ett\n  - Underpunkt<sup>2</sup>" in slides and "\nFri text" in slides and "- Fri text" not in slides,
          "PowerPoint: bullet points with levels, plain text boxes without bullets")
    check("${v}_{0}$" in slides and "reservbild" not in slides, "PowerPoint: equations as LaTeX")
    check('[Picture: Graf — view_file(file_id=7, part="ppt/media/image1.png")]' in slides, "PowerPoint: pictures")
    check("| t | s |" in slides and "| 0 | 1,5 |" in slides, "PowerPoint: tables")
    check("[Chart (line): Hastighet. Data: v (m/s): 0: 2.5, 1: 4]" in slides, "PowerPoint: a chart's title and data")
    check("Speaker notes:\nSäg detta" in slides and "sidnummer" not in slides,
          "PowerPoint: speaker notes; slide numbers left out")

    sheet = s._file_text(xlsx_fixture(), "xlsx", "data.xlsx", 7)
    show(sheet, 16)
    check("## Sheet: Data" in sheet and "## Sheet: Dold (hidden sheet)" in sheet and "gömd" in sheet,
          "Excel: every sheet, hidden ones marked")
    check("|  | A | B | C | D | E | F | G | H |" in sheet and "| 1 | Namn | Värde |" in sheet
          and "| 2 | pi | 3.14159 |" in sheet and "| 3 | A&B | 0.3 |" in sheet and "| 4 |" not in sheet,
          "Excel: a table with Excel's column letters and row numbers; rich and escaped text; 0.3, not 0.30000000000000004")
    check("| 5 |  | 2026-11-17 | 2026-11-17 18:00 | 25% | 12:00:00 | 6.28318 | TRUE | #DIV/0! |" in sheet,
          "Excel: dates, date-times, percentages, times, booleans and errors as Excel shows them")
    check("F5: =B2*2" in sheet, "Excel: formulas listed with their cells")

    live = s._file_text(mlx_fixture(png), "mlx", "labb.mlx", 7)
    show(live, 20)
    check(live.startswith("# Labb 2") and "\n#### Delrubrik\n" in live and "2.1 Listor" not in live,
          "MATLAB live script: title and headings (also styles inside mc:AlternateContent), contents list left out")
    check("En vektor i ${\\bf R}^n$." in live and "```matlab\nx = [1 2 3];\n   plot(x)\n```" in live,
          "MATLAB live script: equations as LaTeX, code as one MATLAB block with its indentation")
    check('[Picture — view_file(file_id=7, part="media/image1.png")]' in live, "MATLAB live script: pictures")

    mat = s._file_text(mat_fixture(), "mat", "data.mat", 7)
    show(mat, 24)
    check("M: double, size 2x3:\n  1 2 3\n  4 5 6" in mat, "MATLAB data: a matrix row by row (stored column by column)")
    check('namn: char, size 1x3 = "hej"' in mat and "v: int32, size 1x3:\n  7 8 9" in mat,
          "MATLAB data: text, and a compressed int32 vector")
    check("{1}: double, size 1x1:\n    42" in mat and '{2}: char, size 1x2 = "ok"' in mat, "MATLAB data: cell arrays")
    check("s: struct, size 1x1, fields: a, b" in mat and ".a: double" in mat and '.b: char, size 1x1 = "x"' in mat,
          "MATLAB data: structs")
    check("z: double (complex), size 1x1:\n  1+2i" in mat and "uint8" not in mat,
          "MATLAB data: complex numbers; MATLAB's unnamed bookkeeping left out")
    try:
        s._mat_text(b"MATLAB 7.3 MAT-file, HDF5".ljust(512, b" "))
        check(False, "MATLAB data: v7.3 files get a clear message")
    except ToolError as e:
        check("v7.3" in str(e) and "-v7" in str(e), "MATLAB data: v7.3 files get a clear message")

    archive = bytearray(make_zip({
        "Xvning.txt": "Övning 1: derivera x^2.\n", "kod/labb.m": "x = linspace(0, 1);\n", "bilder/Bode.png": png,
        "rapport.docx": docx_fixture(png), "__MACOSX/._rapport.docx": b"junk", "film.mp4": b"\0\0\0\x18ftypmp42",
        "tom/": b"", "drivrutin.sys": b"MZ\x90\x00\x03" + bytes(300), "LASMIG": "Läs mig först.\n",
        "drivrutin.inf": "\ufeff[Version]\r\nSignature=$Windows NT$\r\n".encode("utf-16-le") + b"\x1a"}))
    archive = bytes(archive).replace(b"Xvning.txt", b"\x99vning.txt")  # an old Windows zip: Ö in code page 437
    listing = s._file_text(archive, "zip", "arkiv.zip", 7)
    show(listing, 14)
    check('- Övning.txt' in listing and 'get_file_text(file_id=7, part="kod/labb.m")' in listing
          and 'view_file(file_id=7, part="bilder/Bode.png")' in listing
          and 'get_file_text(file_id=7, part="rapport.docx")' in listing and "film.mp4" in listing
          and "can't be read here" in listing and "__MACOSX" not in listing and "tom/" not in listing,
          "zip: every file with the call that reads or shows it; old Windows names decoded; clutter left out")
    check("--- kod/labb.m ---\nx = linspace(0, 1);" in listing and "--- Övning.txt ---\nÖvning 1" in listing,
          "zip: small text files shown right away")
    check(re.search(r"^- drivrutin\.sys  \(\d+ B\) — can't be read here$", listing, re.M)
          and 'get_file_text(file_id=7, part="LASMIG")' in listing and "--- LASMIG ---\nLäs mig först." in listing
          and "--- drivrutin.inf ---\n[Version]" in listing,
          "zip: files whose names don't tell are judged by their first bytes (binary: no call offered; text: read,"
          " also UTF-16 with a stray end-of-file byte)")
    data, kind, label = s._resolve(archive, "zip", "arkiv.zip", "rapport.docx/word/media/image1.png")
    check(data == png and kind == "image" and label == "word/media/image1.png in rapport.docx in arkiv.zip",
          "zip: a picture inside a Word file inside a zip, by its part path")
    data, kind, label = s._resolve(archive, "zip", "arkiv.zip", "rapport.docx")
    inner = s._file_text(data, kind, label, 7, "rapport.docx/")
    check(kind == "docx" and 'view_file(file_id=7, part="rapport.docx/word/media/image1.png")' in inner,
          "zip: a Word file inside a zip is read, and its pictures keep the full part path")
    check(s._resolve(archive, "zip", "arkiv.zip", "övning.TXT")[1] == "text", "zip: part names ignore case")
    for part, expect in (("finns-inte.txt", "has no part 'finns-inte.txt'. Its parts are:"),
                         ("kod/labb.m/x", "has no parts")):
        try:
            s._resolve(archive, "zip", "arkiv.zip", part)
            check(False, f"zip: part '{part}' gives a clear error")
        except ToolError as e:
            check(expect in str(e), f"zip: part '{part}' gives a clear error")
    check(s._refine(None, docx_fixture(png), "utan-namn") == "docx"
          and s._refine("legacy", pptx_fixture(png), "gammal.ppt") == "pptx",
          "zip-based files told apart by what is inside, whatever their name says")
    message = s._no_picture(docx_fixture(png), "docx", "rapport.docx", 7, None)
    check('view_file(file_id=7, part="word/media/image1.png")' in message and "get_file_text(file_id=7)" in message,
          "view_file on a Word file lists the pictures inside it")
    old_limit, s._MAX_PART = s._MAX_PART, 1000
    try:
        bomb = make_zip({"noll.txt": b"\0" * 50_000})
        s._resolve(bomb, "zip", "bomb.zip", "noll.txt")
        check(False, "zip: a part that unpacks to more than the limit is refused")
    except ToolError as e:
        check("unpacked" in str(e), "zip: a part that unpacks to more than the limit is refused")
    finally:
        s._MAX_PART = old_limit


def xlsx_sheet(rows, xfs='<xf numFmtId="0"/>', numfmts="", drawing=None):
    """A one-sheet workbook; drawing = (drawing part XML, its .rels items, extra parts)."""
    parts = {
        "_rels/.rels": rels(("rId1", "officeDocument", "xl/workbook.xml")),
        "xl/workbook.xml": f'<workbook {XL}><sheets><sheet name="Blad1" sheetId="1" r:id="rId1"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels": rels(("rId1", "worksheet", "worksheets/sheet1.xml"),
                                           ("rId4", "styles", "styles.xml")),
        "xl/worksheets/sheet1.xml": f'<worksheet {XL}><sheetData>{rows}</sheetData></worksheet>',
        "xl/styles.xml": f'<styleSheet {XL}><numFmts>{numfmts}</numFmts><cellXfs>{xfs}</cellXfs></styleSheet>',
    }
    if drawing:
        xml, items, extra = drawing
        parts["xl/worksheets/_rels/sheet1.xml.rels"] = rels(("rId9", "drawing", "../drawings/drawing1.xml"))
        parts["xl/drawings/drawing1.xml"] = xml
        parts["xl/drawings/_rels/drawing1.xml.rels"] = rels(*items)
        parts.update(extra)
    return make_zip(parts)


def word_doc(body, styles="", numbering="", extra=(), extra_parts=None):
    """A minimal .docx around a body; extra = more relationships of the document."""
    parts = {
        "_rels/.rels": rels(("rId1", "officeDocument", "word/document.xml")),
        "word/document.xml": f'<w:document {XMLNS}><w:body>{body}</w:body></w:document>',
        "word/_rels/document.xml.rels": rels(("rIdS", "styles", "styles.xml"), ("rIdN", "numbering", "numbering.xml"),
                                             *extra),
        "word/styles.xml": f'<w:styles {XMLNS}>{styles}</w:styles>',
        "word/numbering.xml": f'<w:numbering {XMLNS}>{numbering}</w:numbering>',
    }
    parts.update(extra_parts or {})
    return make_zip(parts)


class FakeCanvas:
    """Answers GET paths from a dict: a value, a function of the query parameters, or an HTTP status to fail with."""

    def __init__(self, s, routes, blobs=None, signed_out=()):
        self.s, self.routes, self.blobs, self.signed_out = s, routes, blobs or {}, set(signed_out)

    def fetch(self, url, limit):
        if url in self.signed_out:
            raise self.s.SignInError("Canvas no longer accepts the sign-in (HTTP 401)")
        if url not in self.blobs:
            raise self.s.CanvasError(404, url)
        return self.blobs[url] if len(self.blobs[url]) <= limit else None

    def download(self, url, dest, size=None):
        Path(dest).write_bytes(self.fetch(url, 1 << 40))

    def get(self, path, params=None):
        import copy
        value = self.routes.get(path, 404)
        if callable(value):
            value = value(params or {})
        if isinstance(value, int):
            raise self.s.CanvasError(value, path)
        return copy.deepcopy(value)

    get_all = get


def content_offline(s, ToolError):
    """Assignments, quizzes, discussions, announcements, the syllabus, and links to them."""
    B = "https://canvas.chalmers.se"
    cases = [(f"{B}/courses/41095/quizzes/28193", 41095, "quiz_id: 28193"),
             (f"{B}/courses/41095/quizzes/28193/take", 41095, "quiz_id: 28193"),
             (f"{B}/courses/41095/assignments/syllabus", 41095, "syllabus: get_syllabus"),
             (f"{B}/courses/40809/assignments/133558", 41534, "assignment_id: 133558 in course 40809"),
             (f"{B}/courses/40809/discussion_topics/251456", 40809, "discussion_id: 251456"),
             (f"{B}/courses/4241/modules/104532", 4241, "modules: list_modules"),
             (f"{B}/courses/4241/modules", 4241, "modules: list_modules"),
             (f"{B}/courses/41095/files/folder/L%C3%B6sningar%C3%96vningsuppgifter", 41095,
              "folder: LösningarÖvningsuppgifter"),
             (f"{B}/courses/4241", 4241, ""), (f"{B}/courses/4241", 41534, "course_id: 4241"),
             (f"{B}/courses/11292/grades", 11292, ""),
             (f"{B}/courses/41534/announcements", 41534, "announcements: get_announcements"),
             (f"{B}/courses/41534/pages", 41534, "pages: list_pages"),
             (f"{B}/courses/41534/pages/kurs-pm", 41534, "page_url: kurs-pm"),
             (f"{B}/courses/41534/files/5/download", 41534, "file_id: 5")]
    wrong = [(u, s._canvas_ref(u, c), w) for u, c, w in cases if s._canvas_ref(u, c) != w]
    check(not wrong, f"links: {len(cases)} kinds of Canvas link name the id or tool that opens them" +
          (f"; wrong: {wrong}" if wrong else ""))
    md = s.html_to_markdown('<p><a href="/courses/41095/quizzes/28193">Quiz 2a</a> och '
                            '<a href="/courses/41095/assignments/syllabus">kurs-PM</a></p>', 41095)
    check("[Quiz 2a](https://canvas.chalmers.se/courses/41095/quizzes/28193) (quiz_id: 28193)" in md
          and "(syllabus: get_syllabus)" in md, "page HTML: a link to a quiz or the syllabus says how to open it")

    sb = s._status_bits
    check(sb({"excused": True, "missing": True}) == ["excused"]
          and sb({"missing": True, "workflow_state": "unsubmitted"}) == ["missing"]
          and sb({"workflow_state": "unsubmitted"}, 5, ["none"]) == []
          and sb({"workflow_state": "unsubmitted"}, 5, ["online_upload"]) == ["not handed in"]
          and sb({"workflow_state": "pending_review", "submitted_at": "2026-01-01T10:00:00Z"})[-1] == "waiting to be graded"
          and sb({"workflow_state": "graded", "grade": "complete", "score": 1.0}, 1) == ["grade complete (1/1)"]
          and sb({"workflow_state": "graded", "grade": "8", "score": 8.0}, 10) == ["score 8/10"],
          "assignments: status reads excused, missing, not handed in (only when something is to be handed in), "
          "waiting to be graded, grade and score")

    a = {"id": 5, "name": "Inlämning 1", "html_url": f"{B}/courses/7/assignments/5", "due_at": "2026-11-20T22:59:00Z",
         "unlock_at": "2026-11-01T07:00:00Z", "points_possible": 10.0, "grading_type": "letter_grade",
         "submission_types": ["online_upload", "online_text_entry"], "allowed_extensions": ["pdf"], "allowed_attempts": 2,
         "quiz_id": 9, "locked_for_user": True, "lock_explanation": "<p>Låst sedan 21 nov.</p>",
         "description": '<p>Läs <a href="/courses/7/files/55/download">uppgiften</a>.</p>'
                        '<p><img src="/courses/7/files/56/preview" alt="Krets"></p>',
         "rubric": [{"id": "c1", "description": "Lösning", "long_description": "Korrekt <b>och</b> tydlig", "points": 10.0,
                     "ratings": [{"points": 10, "description": "Full"}, {"points": 1, "description": "Nästan inget"}]}],
         "rubric_settings": {"title": "Bedömning"}}
    sub = {"workflow_state": "graded", "submitted_at": "2026-11-21T10:00:00Z", "late": True, "grade": "B", "score": 8.0,
           "graded_at": "2026-11-25T09:00:00Z", "attempt": 2, "points_deducted": 1.0,
           "attachments": [{"id": 77, "display_name": "svar.pdf"}], "body": "<p>Mitt svar står här</p>",
           "rubric_assessment": {"c1": {"points": 8.0, "comments": "Bra\nmen kort"}},
           "submission_comments": [{"author_name": "Lärare", "created_at": "2026-11-25T09:05:00Z",
                                    "comment": "Bra!\nTänk på enheter.", "attachments": [{"id": 78, "display_name": "k.pdf"}],
                                    "media_comment": {"media_type": "video"}}]}
    out = s._assignment_text(a, sub, 7)
    show(out, 12)
    check(out.startswith("# Inlämning 1\n(course_id: 7; assignment_id: 5;") and "- Hand in: file upload (pdf) or text entry"
          in out and "(graded as letter grade)" in out and "- Attempts allowed: 2" in out
          and "get_quiz(course_id=7, quiz_id=9)" in out and "- Locked: Låst sedan 21 nov." in out,
          "assignment: due and open dates, points and grading, how to hand in, quiz link, why it is locked")
    check("(file_id: 55)" in out and "view_file(file_id=56, course_id=7)" in out
          and "- **Lösning** (10 points): Korrekt och tydlig" in out and "  - 1 point: Nästan inget" in out,
          "assignment: description with its file and picture ids; the rubric with its ratings")
    check("(late); grade B (8/10); 1 point off for lateness" in out and "- Attempt: 2" in out
          and "  - svar.pdf (file_id: 77)" in out and "Mitt svar står här" in out
          and "- Lösning: 8 points — Bra men kort" in out and "Lärare** (" in out and "\n  Tänk på enheter." in out
          and "  - k.pdf (file_id: 78)" in out and "a video comment" in out,
          "assignment: your submission — status, grade, files, text, rubric results and comments with their files")

    q = {"id": 3, "title": "Dugga", "quiz_type": "practice_quiz", "points_possible": 4.0, "question_count": 5,
         "allowed_attempts": -1, "scoring_policy": "keep_highest", "show_correct_answers": True}
    attempts = [{"id": 50, "attempt": 2, "workflow_state": "complete", "score": 3.5, "quiz_points_possible": 4.0,
                 "kept_score": 3.5},
                {"id": 50, "attempt": 1, "workflow_state": "complete", "score": 2.0, "quiz_points_possible": 4.0,
                 "finished_at": "2026-09-05T15:40:00Z", "time_spent": 300, "kept_score": 2.0}]
    questions = [
        {"id": 1, "position": 1, "question_name": "Fråga 1", "question_type": "multiple_choice_question",
         "question_text": "<p>Vad är strömmen?</p>", "answers": [{"id": 1, "text": "1 A"}, {"id": 2, "html": "<p>2 <b>A</b></p>"}],
         "correct": True},
        {"id": 2, "position": 2, "question_type": "short_answer_question", "question_text": "<p>Enhet?</p>",
         "answers": [{"id": 3, "text": "ampere"}], "correct": False},
        {"id": 3, "position": 3, "question_type": "multiple_dropdowns_question", "question_text": "<p>[a] och [b]</p>",
         "answers": [{"id": 4, "text": "x", "blank_id": "a"}, {"id": 5, "text": "y", "blank_id": "a"},
                     {"id": 6, "text": "z", "blank_id": "b"}], "correct": "partial"},
        {"id": 4, "position": 4, "question_type": "matching_question", "question_text": "<p>Para ihop</p>",
         "answers": [{"id": 7, "left": "R"}], "matches": [{"match_id": 1, "text": "ohm"}], "correct": True},
        {"id": 5, "position": 5, "question_type": "text_only_question", "question_text": "<p>Info</p>", "correct": None}]
    out = s._quiz_text(q, attempts, questions, "", 7)
    show(out, 14)
    check("- Attempts: unlimited (your best attempt counts)" in out and "- Attempt 1: 2/4 points" in out
          and "(took 5 min)" in out and out.index("- Attempt 1:") < out.index("- Attempt 2:")
          and "- Score that counts: 3.5" in out and "- Correct answers: shown after an attempt" in out,
          "quiz: settings, your attempts in order with scores and time, the score that counts")
    check("From your attempt 2: 5 questions, 2 of 4 answered right." in out
          and "### 1. Fråga 1 (multiple choice; you answered right)" in out and "- 1 A\n- 2 **A**" in out
          and "ampere" not in out and "(drop-down lists; partly right)" in out and "- [a]: x / y\n- [b]: z" in out
          and "- R" in out and "To match with: ohm" in out and "### 5. Question (text only, no answer)" in out,
          "quiz: questions with their options and your result; accepted answers of fill-in questions never shown")
    hidden = s._quiz_text(q, [], None, "You haven't taken this quiz", 7)
    check("## Your attempts\n\nNone yet." in hidden and "_You haven't taken this quiz_" in hidden,
          "quiz: no attempts, no questions, and it says why")

    class OneAnswer:
        def __init__(self, answer):
            self.answer = answer

        def get(self, path, params=None):
            if isinstance(self.answer, int):
                raise s.CanvasError(self.answer, path)
            return self.answer

    qs, done = s._quiz_questions, [{"id": 1, "attempt": 1, "workflow_state": "complete"}]
    check(qs(OneAnswer({}), [])[0] is None and "haven't taken" in qs(OneAnswer({}), [])[1]
          and "isn't finished" in qs(OneAnswer({}), done + [{"id": 1, "attempt": 2, "workflow_state": "untaken"}])[1]
          and "HTTP 401" in qs(OneAnswer(401), done)[1]
          and qs(OneAnswer({"quiz_submission_questions": [{"id": 9}]}), done)[0] == [{"id": 9}],
          "quiz: questions only from a finished latest attempt; hidden results give a reason, not an error")

    view = {"participants": [{"id": 1, "display_name": "Ada"}, {"id": 2, "display_name": "Bo"}],
            "view": [{"id": 10, "user_id": 1, "created_at": "2026-01-01T10:00:00Z", "message": "<p>Fråga</p>",
                      "replies": [{"id": 11, "user_id": 2, "message": "<p>Svar</p>",
                                   "attachment": {"id": 90, "display_name": "bild.png"}}]},
                     {"id": 12, "deleted": True},
                     {"id": 13, "deleted": True, "replies": [{"id": 14, "user_id": 1, "message": "<p>Kvar</p>"}]}],
            "new_entries": [{"id": 16, "parent_id": None, "user_id": 2, "message": "<p>Ny</p>", "created_at": "2026-01-03"},
                            {"id": 15, "parent_id": 11, "user_id": 1, "message": "<p>Tack</p>", "created_at": "2026-01-02"},
                            {"id": 11, "parent_id": 10, "user_id": 2, "message": "<p>Svar</p>"}]}
    topic = {"id": 5, "title": "Frågor", "message": "<p>Ställ frågor</p>", "author": {"display_name": "Lärare"},
             "posted_at": "2026-01-01T09:00:00Z", "attachments": [{"id": 91, "display_name": "pm.pdf"}], "assignment_id": 8}
    out = s._discussion_text(topic, view, "", 7)
    show(out, 10)
    order = ["**1. Ada**", "Fråga", "**1.1. Bo**", "Attached: bild.png (file_id: 90, discussion_id: 5)",
             "**1.1.1. Ada**", "Tack",
             "**2.** _(deleted)_", "**2.1. Ada**", "Kvar", "**3. Bo**", "Ny"]
    places = [out.find(x) for x in order]
    check("## Replies (5)" in out and -1 not in places and places == sorted(places)
          and "get_assignment(course_id=7, assignment_id=8)" in out and "- pm.pdf (file_id: 91, discussion_id: 5)" in out,
          "discussion: replies threaded and numbered, new ones merged in, deleted ones kept only for their replies")
    deep = first = {"id": 0, "user_id": 1, "message": "x"}
    for i in range(1, 1200):
        deep["replies"] = [{"id": i, "user_id": 1, "message": "x"}]
        deep = deep["replies"][0]
    out = s._discussion_text({"id": 1, "title": "Djup"}, {"view": [first]}, "", 7)
    check("## Replies (1200)" in out, "discussion: a thread 1200 replies deep is read without running out of stack")

    class Groups:
        def get_all(self, path, params=None):
            return [{"id": 1, "group_category_id": 9, "name": "Grupp 1"}, {"id": 2, "group_category_id": 4}]

        def get(self, path, params=None):
            return {"path": path}

    view, name = s._group_view(Groups(), {"group_category_id": 9,
                                          "group_topic_children": [{"id": 11, "group_id": 2}, {"id": 12, "group_id": 1}]})
    check(view == {"path": "groups/1/discussion_topics/12/view"} and name == "Grupp 1"
          and s._group_view(Groups(), {"group_category_id": 5, "group_topic_children": [{"id": 3, "group_id": 1}]})[0] is None,
          "group discussion: the replies of your own group's copy")

    snip = s._snippet("Straße. Inför föreläsning 3 i sal Pascal, läs kapitel 2.", ["forelasning"])
    long = s._snippet("x" * 200 + " Tentamen " + "y" * 200, ["tentamen"])
    check("föreläsning 3" in snip and long.startswith("…") and long.endswith("…") and "Tentamen" in long,
          f"search: a piece of text around the word, found without case or accents ({snip!r})")

    routes = {
        "courses/7/discussion_topics/252131": 404,
        "courses/7/discussion_topics": lambda p: [] if p.get("only_announcements") else [
            {"id": 252131, "title": "Anonym", "message": "<p>Fråga här</p>", "anonymous_state": "full_anonymity",
             "discussion_subentry_count": 1, "html_url": f"{B}/courses/7/discussion_topics/252131"}],
        "courses/7/quizzes": 404,
        "courses/7/modules": [{"id": 1, "name": "Vecka 1", "items_count": 1,
                               "items": [{"type": "Quiz", "content_id": 30, "title": "Enkät"}]}],
        "courses/7/assignments": [{"id": 40, "name": "Dugga 1", "quiz_id": 31},
                                  {"id": 41, "name": "Nytt quiz", "is_quiz_lti_assignment": True,
                                   "submission_types": ["external_tool"]}],
        "courses/7/quizzes/30": {"id": 30, "title": "Enkät", "quiz_type": "survey", "question_count": 5},
        "courses/8/assignments": 403,
        "courses/8/modules": [{"id": 2, "name": "M", "items_count": 1, "items": [
            {"type": "Assignment", "content_id": 50, "title": "Lab", "content_details": {
                "due_at": "2026-12-01T10:00:00Z", "points_possible": 5}}]}],
        "courses/9/modules": [], "courses/9/pages": 404, "courses/9/files": 404, "courses/9/folders": 404,
        "courses/9/quizzes": 404,
        "courses/9/assignments": [{"id": 1, "name": "Inlämning", "description": "<p>Lämna in före tentamen</p>"}],
        "courses/9/discussion_topics": lambda p: [
            {"id": 2, "title": "Tentamen info", "message": "<p>x</p>", "posted_at": "2026-12-01T10:00:00Z"},
            {"id": 3, "title": "Välkommen", "message": "<p>Hej</p>", "posted_at": "2026-12-05T10:00:00Z",
             "discussion_subentry_count": 2, "attachments": [{"id": 5, "display_name": "pm.pdf"}]}]
        if p.get("only_announcements") else [],
        "courses/9": {"name": "Kurs 9", "syllabus_body": "<p>Tentamen den 12 januari</p>"},
        "courses/10": {"name": "Kurs 10", "syllabus_body": "<p> </p>"},
        "courses/11/quizzes": 404, "courses/11/assignments": [],
        "courses/11/modules": [{"id": 3, "name": "Övningar", "items_count": 65, "items": [
            {"type": "Quiz", "content_id": 100 + i, "title": f"Övning {i}"} for i in range(65)]}],
        **{f"courses/11/quizzes/{100 + i}": {"id": 100 + i, "title": f"Övning {i}", "question_count": 3}
           for i in range(65)},
    }
    real_api = s._api
    s._api = lambda: FakeCanvas(s, routes)
    try:
        out = s.get_discussion(course_id=7, discussion_id=252131)
        check("Fråga här" in out and "- Anonymous discussion" in out and "its 1 reply can't be read here" in out,
              "anonymous discussion: Canvas won't open it, so the course list gives its text, and it says why there "
              "are no replies")
        out = s.list_quizzes(course_id=7)
        show(out, 8)
        check("closed to students (HTTP 404)" in out and "quizzes its modules and assignments link to" in out
              and "- Enkät  (quiz_id: 30; survey; 5 questions)" in out and "- Dugga 1  (quiz_id: 31)" in out
              and "New Quizzes" in out and "assignment_id: 41" in out,
              "quiz list closed: quizzes found through modules and assignments; New Quizzes named")
        out = s.list_quizzes(course_id=11)
        check(out.count("quiz_id:") == 65 and "Övning 64  (quiz_id: 164)" in out and "Övning 0  (quiz_id: 100; " in out,
              "quiz list closed: all quizzes listed, past the 60 it reads in detail")
        out = s.list_assignments(course_id=8)
        check("closed to students (HTTP 403)" in out and "- Lab  (assignment_id: 50; due " in out and "5 points" in out,
              "assignment list closed: the assignments its modules link to")
        out = s.search_course(course_id=9, query="tentamen")
        show(out, 12)
        check("Assignments (1):" in out and "text: “Lämna in före tentamen”" in out
              and "- Tentamen info  (discussion_id: 2; posted 2026-12-01)" in out and "Syllabus (1):" in out
              and "Välkommen" not in out, "search: words in assignment, announcement and syllabus text are found")
        out = s.get_announcements(course_id=9)
        check(out.index("## Välkommen") < out.index("## Tentamen info") and "2 replies: get_discussion(course_id=9, "
              "discussion_id=3)" in out and "- pm.pdf (file_id: 5, discussion_id: 3)" in out,
              "announcements: newest first, with replies and attachments named")
        check(s.get_syllabus(course_id=9).startswith("# Syllabus: Kurs 9") and "no syllabus text" in
              s.get_syllabus(course_id=10), "syllabus: read as Markdown; an empty one says so")
    finally:
        s._api = real_api


def found_offline(s, ToolError):
    """Files that a quiz or discussion shows but the files API refuses: question-bank pictures, files attached to
    replies, links to people's own files. They open through the address in the quiz or discussion."""
    B = "https://canvas.chalmers.se"
    du = s._download_url
    check(du("/assessment_questions/5/files/77/download?verifier=abc&wrap=1", 77)
          == f"{B}/assessment_questions/5/files/77/download?verifier=abc"
          and du(f"{B}/users/4/files/88?amp;verifier=v1&wrap=1", 88) == f"{B}/users/4/files/88/download?verifier=v1"
          and du("http://canvas.chalmers.se/courses/1/files/8/preview", 8) == f"{B}/courses/1/files/8/download"
          and du("/api/v1/courses/1/files/8", 8) == f"{B}/courses/1/files/8/download"
          and du("https://example.com/files/8/download?verifier=x", 8) is None
          and du("/courses/1/files/9/download", 8) is None and du(None, 8) is None,
          "content file addresses: the download address with its verifier, on Canvas only, over https")
    md = s.html_to_markdown('<p><img src="/assessment_questions/5/files/77/download?verifier=abc" alt="Krets"> '
                            '<a href="/users/4/files/88?verifier=v1&amp;wrap=1">K.dat.csv</a> '
                            '<a href="/courses/7/pages/intro">Intro</a></p>', 7, {"quiz_id": 3})
    md2 = s.html_to_markdown('<a href="/users/4/files/88?amp;verifier=v1&amp;wrap=1">K</a>', 7)
    check("verifier" not in md2 and "(file_id: 88)" in md2, "a link escaped twice loses its verifier too")
    check("[Picture: Krets — view_file(file_id=77, course_id=7, quiz_id=3)]" in md
          and "(file_id: 88, quiz_id: 3)" in md and "(page_url: intro)" in md and "verifier" not in md,
          "quiz and discussion HTML: file notes carry the quiz_id or discussion_id that opens them")
    token = s._SOURCE.set((77, {"course_id": 7, "discussion_id": 9}))
    try:
        calls = (s._call("view_file", 77, "word/media/image1.png"), s._call("get_file_text", 77, offset=5),
                 s._call("view_file", 78))
    finally:
        s._SOURCE.reset(token)
    check(calls == ('view_file(file_id=77, part="word/media/image1.png", course_id=7, discussion_id=9)',
                    "get_file_text(file_id=77, course_id=7, discussion_id=9, offset=5)", "view_file(file_id=78)")
          and s._call("view_file", 77) == "view_file(file_id=77)",
          "while such a file is read, the calls in its notes keep course_id and discussion_id")

    class Resp:
        def __init__(self, data, length=None):
            self.data, self.headers = data, ({"Content-Length": str(length)} if length is not None else {})

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def read(self, n):
            return self.data[:n]

    class Opens:
        def __init__(self, resp):
            self.resp = resp

        def url(self, u):
            return u

        def _open(self, url):
            return self.resp

    fetch = s.ReadOnlyCanvas.fetch
    check(fetch(Opens(Resp(b"abc")), "u", 3) == b"abc" and fetch(Opens(Resp(b"abcd")), "u", 3) is None
          and fetch(Opens(Resp(b"abc")), "u", 3.0) == b"abc"
          and fetch(Opens(Resp(b"ab", 10)), "u", 3) is None,
          "a download of unknown size stops at the size limit (CANVAS_MAX_FILE_MB)")

    png = picture_fixtures()[0]
    csv = b"".join(b"%d,%.4f,0,0\n" % (i, i * 0.4468) for i in range(400))
    routes = {
        "courses/7/quizzes/3": {"id": 3, "title": "Dugga", "description": "<p>Hej</p>"},
        "courses/7/quizzes/3/submissions": {"quiz_submissions": [{"id": 50, "attempt": 1, "workflow_state": "complete"}]},
        "quiz_submissions/50/questions": {"quiz_submission_questions": [
            {"id": 1, "question_type": "multiple_choice_question", "answers": [],
             "question_text": '<p><img src="/assessment_questions/5/files/77/download?verifier=abc" alt="Krets"></p>'}]},
        "courses/7/discussion_topics/9": {"id": 9, "title": "Frågor", "message": "<p>x</p>",
                                          "discussion_subentry_count": 1},
        "courses/7/discussion_topics/9/view": {"view": [{
            "id": 1, "user_id": 1, "message": '<p><a href="/users/4/files/88?amp;verifier=v1&amp;wrap=1">K.dat.csv</a> '
                                              '<a href="/courses/7/files/91">graf.pdf</a> '
                                              '<img src="/courses/7/files/91/preview?verifier=v3"> '
                                              '<a href="/users/5/files/92?verifier=v4">svar.pdf</a></p>',
            "attachment": {"id": 89, "display_name": "bild.png", "content-type": "image/png", "size": len(png),
                           "url": f"{B}/files/89/download?download_frd=1&verifier=v2"}}]},
    }
    for fid in (77, 88, 89, 90, 91, 92):
        routes[f"courses/7/files/{fid}"] = routes[f"files/{fid}"] = 403
    blobs = {f"{B}/assessment_questions/5/files/77/download?verifier=abc": png,
             f"{B}/users/4/files/88/download?verifier=v1": csv, f"{B}/files/89/download?verifier=v2": png,
             f"{B}/courses/7/files/91/download?verifier=v3": png}
    real_api, real_max = s._api, s.MAX_FILE_MB
    s._api = lambda: FakeCanvas(s, routes, blobs, [f"{B}/users/5/files/92/download?verifier=v4"])
    try:
        out = s.get_quiz(course_id=7, quiz_id=3)
        check("view_file(file_id=77, course_id=7, quiz_id=3)" in out, "get_quiz: a question's picture note has the quiz_id")
        note, picture = s.view_file(file_id=77, course_id=7, quiz_id=3)
        check("a 60x40 picture" in note and picture.data == png,
              "view_file: a picture from a question bank opens through the quiz")
        refused = []
        for args in ({"file_id": 77, "course_id": 7}, {"file_id": 77, "quiz_id": 3},
                     {"file_id": 90, "course_id": 7, "discussion_id": 9}):
            try:
                s.view_file(**args)
                refused.append(None)
            except ToolError as e:
                refused.append(str(e))
        check(refused[0] and "HTTP 403" in refused[0] and "need the course_id" in (refused[1] or "")
              and "HTTP 403" in (refused[2] or ""),
              "without the quiz, or for a file the discussion doesn't show, the files API's refusal stands")
        out = s.get_discussion(course_id=7, discussion_id=9)
        check("Attached: bild.png (file_id: 89, discussion_id: 9)" in out and "(file_id: 88, discussion_id: 9)" in out,
              "get_discussion: attached and linked files carry the discussion_id")
        note, picture = s.view_file(file_id=89, course_id=7, discussion_id=9)
        check(note.startswith("bild.png (file_id: 89)") and picture.data == png,
              "view_file: a picture attached to a reply opens through the discussion")
        note, picture = s.view_file(file_id=91, course_id=7, discussion_id=9)
        check(note.startswith("graf.pdf (file_id: 91): a 60x40 picture") and picture.data == png,
              "a file shown twice: the address with the verifier, and its bytes, not its link text, say what it is")
        try:
            s.view_file(file_id=92, course_id=7, discussion_id=9)
            refusal = ""
        except ToolError as e:
            refusal = str(e)
        check("doesn't give it to these tools" in refusal and "token" not in refusal,
              f"a shown file whose address Canvas refuses isn't taken for an expired token ({refusal})")
        out = s.get_file_text(file_id=88, course_id=7, discussion_id=9, max_chars=1000)
        show(out, 4)
        check(out.startswith("# K.dat.csv\n(file_id: 88; text file;") and "1,0.4468,0,0" in out
              and "get_file_text(file_id=88, course_id=7, discussion_id=9, offset=" in out and "verifier" not in out,
              "get_file_text: a file linked in a reply opens through the discussion, and reads on with it")
        s._cache.clear()
        s.MAX_FILE_MB = 0.001
        try:
            s.get_file_text(file_id=88, course_id=7, discussion_id=9)
            too_big = ""
        except ToolError as e:
            too_big = str(e)
        check("more than this server downloads" in too_big, f"a file of unknown size over the limit is refused ({too_big})")
    finally:
        s._api, s.MAX_FILE_MB = real_api, real_max
        s._cache.clear()


def robustness_offline(s, ToolError):
    """Damaged, odd or very large files: clear results in bounded time and memory, and nothing that the MCP
    connection can't carry."""
    import time

    check(s._scrub("a😀b\ud800c") == "a\U0001F600b�c",
          "output: UTF-16 halves joined or replaced (one unpaired half used to stop the server from answering)")

    md = s.html_to_markdown('<p><img src="images/fig1.png" alt="Fig 1"></p><iframe style="display:none">'
                            '<iframe src="https://example.com/x"></iframe></iframe><p>efter</p>', 41534)
    check("[Picture: Fig 1: images/fig1.png]" in md and "efter" in md and "example.com" not in md,
          "page HTML: a relative picture path is kept (not taken for a Canvas icon); a frame inside a hidden "
          "frame doesn't break the page")

    ole = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + bytes(100)
    check(s._refine("legacy", b"a;b\n1;2\n", "data.csv") == "text" and s._refine("legacy", b"{\\rtf1 hej}", "x.rtf")
          == "rtf" and s._refine("legacy", ole, "gammal.doc") == "legacy" and s._refine("legacy", b"{\\rtf1 x}", "y.doc")
          == "rtf", "file kinds: a .csv or .rtf uploaded with an Excel or Word type isn't taken for old Office")

    png_head = (b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + struct.pack(">II", 9000, 9000)
                + b"\x08\x02\x00\x00\x00" + bytes(4))
    bmp_head = (b"BM" + struct.pack("<IHHI", 0, 0, 0, 54)
                + struct.pack("<IiiHHIIiiII", 40, 10000, -10000, 1, 24, 0, 0, 0, 0, 0, 0))
    refused = []
    for data, name in ((png_head, "enorm.png"), (bmp_head, "enorm.bmp")):
        try:
            s._image_picture(data, "image", name)
        except ToolError as e:
            refused.append("too large" in str(e))
    tiff = (b"II*\x00" + struct.pack("<IH", 8, 2) + struct.pack("<HHI", 256, 3, 1) + struct.pack("<H", 640) + bytes(2)
            + struct.pack("<HHII", 257, 4, 1, 480) + bytes(4))
    check(refused == [True, True] and s._bmp_tiff_size(tiff) == (640, 480),
          "picture file: a picture over 60 megapixels is refused before it is unpacked (81 MP took ~500 MB); "
          "BMP and TIFF sizes read from their headers")

    times = xlsx_sheet('<row r="1"><c r="A1" s="1"><v>45658.75</v></c><c r="B1" s="2"><v>1.0833333333333333</v></c>'
                       '<c r="C1" s="3"><v>1.5</v></c><c r="D1" s="4"><v>1E+308</v></c></row>',
                       '<xf numFmtId="0"/><xf numFmtId="20"/><xf numFmtId="46"/><xf numFmtId="164"/><xf numFmtId="14"/>',
                       '<numFmt numFmtId="164" formatCode="[h]:mm"/>')
    out = s._file_text(times, "xlsx", "tider.xlsx", 7)
    check("| 1 | 18:00:00 | 26:00:00 | 36:00:00 | 1e+308 |" in out,
          "Excel: a date and time shown as h:mm gives the time of day, [h]:mm counts hours past 24, "
          "an impossible date stays a number")
    wide = xlsx_sheet("".join(f'<row r="{r}"><c r="A{r}"><v>{r}</v></c></row>' for r in range(1, 101))
                      + '<row r="101"><c r="XFD101" t="inlineStr"><is><t>långt bort</t></is></c></row>')
    started = time.perf_counter()
    out = s._file_text(wide, "xlsx", "bred.xlsx", 7)
    check("each row's cells by name" in out and "XFD101: långt bort" in out and "A100: 100" in out
          and time.perf_counter() - started < 5,
          "Excel: a sheet with one value far to the right is listed cell by cell, not as a table of 1.6 million cells")
    out = s._file_text(xlsx_sheet('<row r="100001"><c r="A100001"><v>1</v></c></row>'), "xlsx", "sent.xlsx", 7)
    check("(Rows 1 to 100000 are empty; later rows aren't read.)" in out,
          "Excel: a sheet whose values start after the rows read says so")
    chart = (f'<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" {XMLNS} '
             'xmlns:cx="http://schemas.microsoft.com/office/drawing/2014/chartex"><xdr:twoCellAnchor>'
             '<mc:AlternateContent><mc:Choice Requires="cx1"><xdr:graphicFrame><a:graphic><a:graphicData>'
             '<cx:chart r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame></mc:Choice><mc:Fallback>'
             '<xdr:sp><xdr:txBody><a:p><a:r><a:t>This chart isn\'t available in your version of Excel.</a:t></a:r>'
             '</a:p></xdr:txBody></xdr:sp></mc:Fallback></mc:AlternateContent></xdr:twoCellAnchor></xdr:wsDr>')
    chartex = ('<cx:chartSpace xmlns:cx="http://schemas.microsoft.com/office/drawing/2014/chartex" '
               'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><cx:chart><cx:title><cx:tx><cx:txData>'
               '<cx:v>Fördelning</cx:v></cx:txData></cx:tx></cx:title></cx:chart></cx:chartSpace>')
    out = s._file_text(xlsx_sheet('<row r="1"><c r="A1"><v>1</v></c></row>',
                                  drawing=(chart, [("rId1", "chartEx", "../charts/chartEx1.xml")],
                                           {"xl/charts/chartEx1.xml": chartex})), "xlsx", "diagram.xlsx", 7)
    check("[Chart" in out and "isn't available" not in out,
          "Excel: a newer chart type is named once, without its 'not available in your version' stand-in")

    check([s._number_format(n, f) for n, f in ((3, "lowerLetter"), (27, "lowerLetter"), (28, "upperLetter"))]
          == ["c", "aa", "BB"], "Word: lettered lists go on aa, bb after z, as Word numbers them")
    styles = ('<w:style w:type="paragraph" w:styleId="Rubrik1"><w:name w:val="heading 1"/><w:pPr><w:numPr>'
              '<w:numId w:val="3"/></w:numPr></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Rubrik2">'
              '<w:name w:val="heading 2"/><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="3"/></w:numPr></w:pPr>'
              '</w:style>')
    numbering = ('<w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/>'
                 '<w:lvlText w:val="%1"/></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/>'
                 '<w:lvlText w:val="%1.%2"/></w:lvl></w:abstractNum><w:num w:numId="3"><w:abstractNumId w:val="2"/>'
                 '</w:num>')

    def para(style, text):
        return f'<w:p><w:pPr><w:pStyle w:val="{style}"/></w:pPr><w:r><w:t>{text}</w:t></w:r></w:p>'

    def cell(text):
        return f'<w:tc><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:tc>'

    body = (para("Rubrik1", "Inledning") + para("Rubrik2", "Bakgrund") + para("Rubrik2", "Syfte")
            + para("Rubrik1", "Metod")
            + '<w:tbl><w:sdt><w:sdtContent><w:tr>' + cell("A") + cell("B") + '</w:tr></w:sdtContent></w:sdt>'
            + '<w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr><w:sdt><w:sdtContent>' + cell("C")
            + '</w:sdtContent></w:sdt></w:tr><w:tr>' + cell("D").replace("<w:tc>", '<w:tc><w:tcPr><w:gridSpan '
                                                                                   'w:val="999999999"/></w:tcPr>')
            + '</w:tr></w:tbl>'
            + '<w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="Bild" descr="Bild ett"/><a:graphic><a:graphicData>'
              '<pic:pic><pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic>'
              '</wp:inline></w:drawing></w:r></w:p>')
    png = picture_fixtures()[0]
    doc = word_doc(body, styles, numbering, [("rIdImg", "image", "media/bild%20ett.png")],
                   {"word/media/bild ett.png": png})
    started = time.perf_counter()
    out = s._file_text(doc, "docx", "rapport.docx", 7)
    show(out, 16)
    check("# 1 Inledning" in out and "## 1.1 Bakgrund" in out and "## 1.2 Syfte" in out and "# 2 Metod" in out,
          "Word: numbered headings keep their numbers (1, 1.1, 1.2, 2)")
    check("| A | B |" in out and "|  | C |" in out and "| D |" in out and time.perf_counter() - started < 5,
          "Word: table rows and cells inside content controls are read; a row that starts at column 2 stays "
          "in place; an absurd column span is capped")
    check('view_file(file_id=7, part="word/media/bild ett.png")' in out and "Other pictures" not in out
          and s._resolve(doc, "docx", "rapport.docx", "word/media/bild ett.png")[0] == png,
          "Word: a picture whose path is %-encoded gets a view_file call that works, and isn't listed twice")

    def ole(fallback_pic=""):
        return (f'<p:oleObj progId="Equation.3" r:id="rId5"><p:embed/>{fallback_pic}</p:oleObj>')

    slide = (f'<p:sld {XMLNS}><p:cSld><p:spTree><p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="2" name="Objekt"/>'
             '<p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><a:graphic><a:graphicData><mc:AlternateContent>'
             f'<mc:Choice Requires="v">{ole()}</mc:Choice><mc:Fallback>{ole("<p:pic/>")}</mc:Fallback>'
             '</mc:AlternateContent></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>')
    deck = make_zip({"_rels/.rels": rels(("rId1", "officeDocument", "ppt/presentation.xml")),
                     "ppt/presentation.xml": f'<p:presentation {XMLNS}><p:sldIdLst><p:sldId id="256" r:id="rId8"/>'
                                             '</p:sldIdLst></p:presentation>',
                     "ppt/_rels/presentation.xml.rels": rels(("rId8", "slide", "slides/slide1.xml")),
                     "ppt/slides/slide1.xml": slide,
                     "ppt/slides/_rels/slide1.xml.rels": rels(("rId5", "oleObject", "../embeddings/oleObject1.bin"))})
    out = s._file_text(deck, "pptx", "ekvation.pptx", 7)
    check(out.count("Equation.3") == 1, "PowerPoint: an equation object is named once (PowerPoint stores it twice)")

    started = time.perf_counter()
    crafted = mat_file(
        mat_matrix("celler", 1, [65535, 65535], mat_matrix("", 6, [1, 1], mat_doubles(1))),
        mat_matrix("tom", 2, [65535, 65535], mat_element(5, struct.pack("<i", 8)), mat_element(1, b"")),
        mat_matrix("gles", 5, [3, 2], mat_element(5, struct.pack("<2i", 0, 2)),
                   mat_element(5, struct.pack("<3i", 0, 0x7FFFFFFF, 2)), mat_doubles(4, 5), flags=0),
        mat_matrix("komplex", 5, [2, 2], mat_element(5, struct.pack("<i", 1)), mat_element(5, struct.pack("<3i", 0, 1, 1)),
                   mat_doubles(1), mat_doubles(2), flags=0x800),
        mat_matrix("stor", 6, [1, 200_000], mat_doubles(*range(200_000))))
    out = s._mat_text(crafted)
    show(out, 14)
    check(time.perf_counter() - started < 5 and "{1}: double, size 1x1" in out and "{2}" not in out
          and "tom: struct, size 65535x65535" in out,
          "MATLAB data: a cell array or struct whose size claims billions of elements stops where its data does")
    check("gles: sparse, size 3x2, 2 values that aren't 0" in out and "komplex: sparse (complex), size 2x2, 1 values"
          in out and "(2,1) 1+2i" in out, "MATLAB data: sparse matrices with bad column starts end quickly; complex "
                                         "sparse values keep their imaginary parts")
    check("stor: double, size 1x200000:" in out and re.search(r"\(49\d{3} of 200000 values", out),
          "MATLAB data: a big array shows its first values, up to the 50000 budget (only those are unpacked)")


def handshake(command, args, env):
    """Older clients must still be able to connect: raw initialize with several protocol versions."""
    print("\n== MCP handshake with several protocol versions (raw JSON-RPC over stdio)")
    from mcp.client.stdio import get_default_environment
    for version in ("2024-11-05", "2025-06-18", "2025-11-25"):
        proc = subprocess.Popen([command, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, env=get_default_environment() | env, cwd=str(Path.home()))
        lines = queue.Queue()
        threading.Thread(target=lambda: [lines.put(l) for l in iter(proc.stdout.readline, b"")], daemon=True).start()

        def send(msg):
            proc.stdin.write((json.dumps(msg) + "\n").encode())
            proc.stdin.flush()

        def answer(msg_id):
            while True:
                msg = json.loads(lines.get(timeout=30))
                if msg.get("id") == msg_id:
                    return msg
        try:
            send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
                "protocolVersion": version, "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}})
            init = answer(1)
            send({"jsonrpc": "2.0", "method": "notifications/initialized"})
            send({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
            names = {t["name"] for t in answer(2).get("result", {}).get("tools", [])}
            agreed = init.get("result", {}).get("protocolVersion")
            check(agreed == version and names == TOOLS, f"client speaking {version}: server agrees ({agreed}), "
                                                        f"{len(names)} tools")
        except Exception as e:
            check(False, f"client speaking {version}: {type(e).__name__}: {e}")
        finally:
            proc.kill()


# ---------------------------------------------------------------- live
def picture_ok(raw):
    """'png 1533x2392, 396 KB' when raw is one picture within what Claude reads, else ''."""
    import canvas_mcp_server as s
    fmt, w, h = s._image_info(raw)
    fits = w and h and max(w, h) <= 2576 and math.ceil(w / 28) * math.ceil(h / 28) <= 4784
    return f"{fmt} {w}x{h}, {len(raw) // 1000} KB" if fits and len(raw) <= s._MAX_IMAGE_BYTES else ""


async def live(course):
    from mcp import ClientSession
    from mcp.client.stdio import StdioServerParameters, stdio_client

    command, args, env, source = server_params()
    print(f"\n== Live checks on course {course}\n  server started like Claude does, from {source}:\n"
          f"  {command} {' '.join(args)}")
    token = saved_token(env)
    if not token:
        print("  SKIPPED: no token saved yet. Run save_token.py first.")
        failures.append("live checks skipped (no token)")
        return
    texts = []
    with tempfile.TemporaryFile("w+", encoding="utf-8", errors="replace") as errlog:
        params = StdioServerParameters(command=command, args=args, env=env, cwd=str(Path.home()))
        async with stdio_client(params, errlog=errlog) as (read, write):
            async with ClientSession(read, write) as session:
                await session.initialize()

                async def call(tool, quiet=False, **arguments):
                    result = await asyncio.wait_for(session.call_tool(tool, arguments), 180)
                    text = "\n".join(getattr(c, "text", "") for c in result.content)
                    texts.append(text)
                    print(f"\n  > {tool}({', '.join(f'{k}={v!r}' for k, v in arguments.items())})"
                          + ("  [error result]" if result.is_error else ""))
                    if not quiet:
                        show(text)
                    return text, result.is_error

                async def view(**arguments):
                    """view_file: its note, the picture's bytes, and whether it was an error."""
                    result = await asyncio.wait_for(session.call_tool("view_file", arguments), 180)
                    note = "\n".join(getattr(c, "text", "") for c in result.content)
                    texts.append(note)
                    print(f"\n  > view_file({', '.join(f'{k}={v!r}' for k, v in arguments.items())})"
                          + ("  [error result]" if result.is_error else ""))
                    show(note)
                    images = [c for c in result.content if getattr(c, "type", "") == "image"]
                    raw = base64.b64decode(images[0].data) if len(images) == 1 else b""
                    return note, raw, result.is_error

                print("\n== Tools")
                names = {t.name for t in (await session.list_tools()).tools}
                check(names == TOOLS, f"all {len(TOOLS)} tools listed: {sorted(names)}")

                text, err = await call("list_courses")
                check(not err and f"course_id: {course}" in text, f"list_courses includes course {course}")
                other_courses = [int(c) for c in re.findall(r"course_id: (\d+)", text) if int(c) != course]

                text, err = await call("list_modules", course_id=course)
                check(not err and "## 1." in text, "list_modules lists modules with their items")
                page_urls = re.findall(r"page_url: ([^\s;)]+)", text)

                text, err = await call("list_pages", course_id=course)
                check(not err and "page_url:" in text, "list_pages lists pages")
                page_urls = list(dict.fromkeys(re.findall(r"page_url: ([^\s;)]+)", text) + page_urls))

                cut_tested = False
                for url in page_urls[:6]:
                    text, err = await call("get_page", quiet=cut_tested, course_id=course, page_url=url, max_chars=1000)
                    check(not err and text.startswith("# "), f"get_page reads '{url}' as Markdown")
                    m = re.search(r"\[Cut at character (\d+) of (\d+)", text)
                    if m and not cut_tested:
                        cut_tested = True
                        more, err = await call("get_page", course_id=course, page_url=url, offset=int(m.group(1)))
                        check(not err and f"continued from character {m.group(1)}" in more,
                              "get_page: a long page is cut with a note, and offset reads on")
                if not cut_tested:
                    print("  (no page longer than 1000 characters: cut + offset only checked offline)")
                if page_urls:  # a full Canvas address wins over a wrong course_id; other sites are refused
                    full = f"{DEFAULT_ENV['CANVAS_BASE_URL']}/courses/{course}/pages/{page_urls[0]}"
                    text, err = await call("get_page", quiet=True, course_id=1, page_url=full, max_chars=1000)
                    check(not err and f"course_id: {course}" in text, "get_page takes the course from a full address")
                    text, err = await call("get_page", quiet=True, course_id=course,
                                           page_url="https://example.com/courses/1/pages/x")
                    check(err and "another site" in text, "get_page refuses addresses on other sites")

                text, err = await call("list_files", course_id=course)
                check(not err and "file_id:" in text, "list_files lists files by folder")
                lines = text.splitlines()
                files = re.findall(r"^- (.+?)  \(file_id: (\d+);([^\n]*)\)$", text, re.M)
                pdf = next((fid for name, fid, rest in files if "pdf" in rest and "locked" not in rest), None)
                locked = next((fid for name, fid, rest in files if "locked" in rest), None)
                folders = [l[4:].split("  (folder_id")[0] for l in lines if l.startswith("### ") and "top level" not in l]
                if folders:
                    sub = folders[-1].rsplit("/", 1)[-1]
                    text, err = await call("list_files", course_id=course, folder=sub)
                    check(not err and "file_id:" in text and "folder filter" in text,
                          f"list_files with folder='{sub}'")

                if pdf:
                    text, err = await call("get_file_text", file_id=int(pdf), max_chars=3000)
                    pages = re.search(r"PDF with (\d+) pages", text)
                    check(not err and bool(pages) and "--- Page 1 of" in text,
                          f"get_file_text reads a PDF page by page ({pages and pages.group(1)} pages)")
                    nxt = re.search(r"start_page=(\d+)", text)
                    if nxt:
                        text, err = await call("get_file_text", quiet=True, file_id=int(pdf), start_page=int(nxt.group(1)),
                                               max_chars=3000)
                        check(not err and f"--- Page {nxt.group(1)} of" in text, "get_file_text continues with start_page")

                    note, raw, err = await view(file_id=int(pdf))
                    check(not err and picture_ok(raw) and "page 1 of" in note,
                          f"view_file shows a PDF page as a picture ({picture_ok(raw)})")
                    text, err = await call("view_file", file_id=int(pdf), page=999)
                    check(err and "no page 999" in text, "view_file: a page past the end gives a clear error")
                else:
                    check(False, "found an unlocked PDF to read")
                if locked:
                    text, err = await call("get_file_text", file_id=int(locked))
                    check(err and "can't be read" in text, "a locked file gives a clear message")

                # one file of each kind, from the first of your courses that has one
                samples = {"text": r"txt|tex|csv|md|m|py|html?|json|xml", "rtf": r"rtf", "docx": r"docx",
                           "pptx": r"pptx", "xlsx": r"xlsx", "picture": r"png|jpe?g|gif|webp|bmp|svg", "mlx": r"mlx",
                           "mat": r"mat", "zip": r"zip", "video": r"mp4|m4v|mov|wmv|webm|avi",
                           "legacy": r"doc|ppt|xls"}
                found = {}
                for cid in [course] + other_courses:
                    result = await asyncio.wait_for(session.call_tool("list_files", {"course_id": cid}), 180)
                    listing = "\n".join(getattr(c, "text", "") for c in result.content)
                    for kind, exts in samples.items():  # lines end "(file_id: N; ...)" or, from modules, "(file_id: N)"
                        hit = re.search(rf"^- (.+?\.(?:{exts}))  \(file_id: (\d+)[;)](?![^\n]*locked)", listing,
                                        re.M | re.I)
                        if hit and kind not in found:
                            found[kind] = (hit.group(1), int(hit.group(2)), cid)
                    if len(found) == len(samples):
                        break
                print(f"\n  samples: {', '.join(f'{k}: {v[0]}' for k, v in found.items())}")
                missing = [k for k in samples if k not in found]
                if missing:
                    print(f"  (none of your courses has a file of kind {', '.join(missing)}: checked offline only)")
                if "text" in found:
                    name, fid, cid = found["text"]
                    text, err = await call("get_file_text", file_id=fid, max_chars=2000)
                    check(not err and text.startswith("# "), f"get_file_text reads a text file ({name}, course {cid})")
                    text, err = await call("view_file", file_id=fid)
                    check(err and f"get_file_text(file_id={fid})" in text, "view_file on a text file points to get_file_text")
                if "rtf" in found:
                    name, fid, cid = found["rtf"]
                    text, err = await call("get_file_text", file_id=fid, max_chars=2000)
                    check(not err and "{\\rtf" not in text and "\\par" not in text,
                          f"get_file_text turns RTF into plain text ({name}, course {cid})")
                expect = {"docx": "; Word document;", "pptx": "## Slide 1", "xlsx": "## Sheet: ",
                          "mlx": "; MATLAB live script;", "mat": "Variables:", "zip": "Zip archive with"}
                for kind, sign in expect.items():
                    if kind not in found:
                        continue
                    name, fid, cid = found[kind]
                    text, err = await call("get_file_text", file_id=fid, max_chars=6000)
                    check(not err and sign in text, f"get_file_text reads a {kind} file ({name}, course {cid})")
                    inner = re.search(r'view_file\(file_id=(\d+), part="([^"]+)"\)', text)
                    if inner and kind in ("docx", "pptx", "zip") and "inner picture" not in found:
                        found["inner picture"] = inner.groups()
                        note, raw, err = await view(file_id=int(inner.group(1)), part=inner.group(2))
                        check(not err and picture_ok(raw), f"view_file shows a picture inside the {kind} file "
                                                           f"({inner.group(2)}: {picture_ok(raw)})")
                    inner = re.search(r'get_file_text\(file_id=(\d+), part="([^"]+)"\)', text)
                    if inner and kind == "zip":
                        text, err = await call("get_file_text", file_id=int(inner.group(1)), part=inner.group(2))
                        check(not err and f"part: {inner.group(2)}" in text, "get_file_text reads a file inside a zip")
                if "picture" in found:
                    name, fid, cid = found["picture"]
                    text, err = await call("get_file_text", file_id=fid)
                    check(err and f"view_file(file_id={fid})" in text, "get_file_text on a picture points to view_file")
                    note, raw, err = await view(file_id=fid)
                    check(not err and picture_ok(raw), f"view_file shows a picture file ({name}: {picture_ok(raw)})")
                if "video" in found:
                    name, fid, cid = found["video"]
                    text, err = await call("get_file_text", file_id=fid)
                    check(err and "Claude can't watch videos" in text and "It can be opened in Canvas" in text,
                          f"a video gives a clear message, without being downloaded ({name})")
                if "legacy" in found:
                    name, fid, cid = found["legacy"]
                    text, err = await call("get_file_text", file_id=fid)
                    check(err and "Office 97-2003" in text, f"an old Office file gives a clear message ({name})")
                if PICTURE_PAGE[0] in [course] + other_courses:  # pictures on a course page
                    text, err = await call("get_page", course_id=PICTURE_PAGE[0], page_url=PICTURE_PAGE[1])
                    shown = re.findall(r"view_file\(file_id=(\d+), course_id=(\d+)\)", text)
                    check(not err and len(shown) >= 2, f"get_page names the page's {len(shown)} pictures with view_file")
                    if shown:
                        note, raw, err = await view(file_id=int(shown[0][0]), course_id=int(shown[0][1]))
                        check(not err and picture_ok(raw), f"view_file shows a picture from a page ({picture_ok(raw)})")

                text, err = await call("search_course", course_id=course, query="tenta")
                check(not err and re.search(r": \d+ match", text), "search_course finds titles")
                word = next((w for w in re.findall(r"\w{5,}", " ".join(page_urls)) if not w.isdigit()), None)
                if word:
                    text, err = await call("search_course", course_id=course, query=word)
                    check(not err and ": 0 matches" not in text, f"search_course finds '{word}'")

                print("\n== Course work: assignments, quizzes, discussions, announcements, syllabus")
                mine = set([course] + other_courses)
                text, err = await call("list_assignments", course_id=course)
                check(not err and ("assignment_id:" in text or "no assignments" in text), "list_assignments lists assignments")
                aid = re.search(r"assignment_id: (\d+)", text)
                if aid:
                    text, err = await call("get_assignment", course_id=course, assignment_id=int(aid.group(1)))
                    check(not err and "## Description" in text and "## Your submission" in text,
                          "get_assignment reads an assignment with your submission")
                for tool in ("list_quizzes", "list_discussions"):
                    text, err = await call(tool, course_id=course)
                    check(not err, f"{tool} answers for course {course}")
                text, err = await call("get_announcements", course_id=course, max_chars=3000)
                dates = re.findall(r"posted (\d{4}-\d\d-\d\d \d\d:\d\d)", text)
                check(not err and dates == sorted(dates, reverse=True), f"get_announcements: newest first ({len(dates)} shown)")
                title = re.search(r"^## (.+)$", text, re.M)
                word = max(re.findall(r"\w{5,}", title.group(1)), key=len, default=None) if title else None
                if word:
                    text, err = await call("search_course", course_id=course, query=word)
                    check(not err and "Announcements (" in text, f"search_course finds '{word}' among the announcements")

                text, err = await call("get_syllabus", course_id=course, max_chars=100000)
                if not err and "no syllabus text" not in text and "[Cut at" not in text:
                    parts, offset = [], 0
                    for _ in range(40):  # read on in 5000-character steps, and put the parts back together
                        part, err = await call("get_syllabus", quiet=True, course_id=course, offset=offset, max_chars=5000)
                        m = re.search(r"\[Cut at character (\d+) of", part)
                        body = re.sub(r"^\[\.\.\.continued from character \d+ of \d+\]\n", "", part)
                        parts.append(re.sub(r"\n*\[Cut at character \d+ of \d+\. Call [^\]]+\]$", "", body))
                        if err or not m:
                            break
                        offset = int(m.group(1))
                    joined = "\n".join(parts)  # each part ends at a line break, which the cut note trims
                    check(not err and joined.split() == text.split(),
                          f"get_syllabus: read in {len(parts)} parts with offset, the same text as in one piece")
                else:
                    check(not err, "get_syllabus answers")

                checks = {
                    (41095, "quiz"): ("get_quiz", {"course_id": 41095, "quiz_id": 28193},
                                      lambda x: "## Questions" in x and "answered right" in x,
                                      "get_quiz shows the questions of a finished practice quiz, with your results"),
                    (10665, "quiz"): ("get_quiz", {"course_id": 10665, "quiz_id": 6070},
                                      lambda x: "Your attempts" in x and "doesn't show you the questions" in x,
                                      "get_quiz: a quiz whose results are hidden gives your scores and says why"),
                    (18800, "quizzes"): ("list_quizzes", {"course_id": 18800},
                                         lambda x: "closed to students" in x and "quiz_id:" in x,
                                         "list_quizzes: a closed quiz list is filled from modules and assignments"),
                    (40809, "anonymous"): ("get_discussion", {"course_id": 40809, "discussion_id": 252131},
                                           lambda x: "anonymous discussion" in x,
                                           "get_discussion: an anonymous discussion gives its text and says why"),
                }
                for (cid, _), (tool, arguments, ok, label) in checks.items():
                    if cid in mine:
                        text, err = await call(tool, **arguments)
                        check(not err and ok(text), label)
                if 12283 in mine:  # a discussion with threaded replies; reading it must not mark them read
                    before, _ = await call("list_discussions", quiet=True, course_id=12283)
                    text, err = await call("get_discussion", course_id=12283, discussion_id=53601, max_chars=4000)
                    check(not err and "**1.1." in text, "get_discussion: replies threaded and numbered")
                    after, _ = await call("list_discussions", quiet=True, course_id=12283)
                    unread = re.compile(r"discussion_id: 53601;[^)]*")
                    check(unread.search(before) and unread.search(before).group(0) == unread.search(after).group(0),
                          "get_discussion leaves your unread replies unread (read-only)")
                if 4241 in mine:  # an announcement with replies
                    text, err = await call("get_announcements", quiet=True, course_id=4241, max_chars=100000)
                    replies = re.search(r"get_discussion\(course_id=4241, discussion_id=(\d+)\)", text)
                    if replies:
                        text, err = await call("get_discussion", course_id=4241, discussion_id=int(replies.group(1)))
                        check(not err and "announcement" in text and "## Replies (" in text,
                              "get_discussion reads an announcement's replies")
                if 41095 in mine:  # all pictures in a quiz's questions, question banks included
                    text, err = await call("get_quiz", quiet=True, course_id=41095, quiz_id=28193, max_chars=100000)
                    shown = sorted(set(re.findall(r"view_file\(file_id=(\d+), course_id=41095, quiz_id=28193\)", text)))
                    opened = []
                    for fid in shown[:12]:
                        note, raw, err = await view(file_id=int(fid), course_id=41095, quiz_id=28193)
                        opened.append(bool(not err and picture_ok(raw)))
                    check(shown and all(opened), f"view_file opens all {len(shown)} pictures in a quiz's questions")
                if 4241 in mine:  # a picture attached to a reply: Canvas gives it only through the discussion
                    text, err = await call("get_discussion", quiet=True, course_id=4241, discussion_id=160741,
                                           max_chars=100000)
                    attached = re.search(r"Attached: .+ \(file_id: (\d+), discussion_id: 160741\)", text)
                    if attached:
                        note, raw, err = await view(file_id=int(attached.group(1)), course_id=4241,
                                                    discussion_id=160741)
                        check(not err and picture_ok(raw), f"view_file opens a picture attached to a reply "
                                                           f"({picture_ok(raw)})")
                if 12283 in mine:  # a file someone linked from their own files in a reply
                    text, err = await call("get_discussion", quiet=True, course_id=12283, discussion_id=53595,
                                           max_chars=100000)
                    linked = re.search(r"\(file_id: (\d+), discussion_id: 53595\)", text)
                    if linked:
                        text, err = await call("get_file_text", file_id=int(linked.group(1)), course_id=12283,
                                               discussion_id=53595, max_chars=2000)
                        check(not err and "(file_id: " in text, "get_file_text opens a file linked in a reply")
                if 40809 in mine:  # a picture that only an announcement shows
                    note, raw, err = await view(file_id=4946286, course_id=40809)
                    check(not err and picture_ok(raw), f"view_file shows a picture from an announcement ({picture_ok(raw)})")

                print("\n== Errors")
                text, err = await call("get_page", course_id=course, page_url="no-such-page-xyz")
                check(err and "couldn't find" in text, "unknown page: clear error")
                text, err = await call("list_modules", course_id=1)
                check(err and "HTTP" in text, "course you can't see: clear error")
        errlog.seek(0)
        stderr = errlog.read()

    print("\n== Token never shown")
    check(all(token not in t for t in texts), f"token not in any of {len(texts)} tool results")
    check(token not in stderr, f"token not in the server's stderr ({len(stderr)} characters)")
    check(not any(re.search(r"verifier=(?!\[hidden\])\w", t) for t in texts), "no download verifiers in results")


def main():
    arg = sys.argv[1] if len(sys.argv) > 1 else ""
    offline()
    command, args, env, _ = server_params()
    handshake(command, args, env)
    if arg != "--offline":
        asyncio.run(live(int(arg) if arg.isdigit() else DEFAULT_COURSE))
    print("\n" + ("ALL CHECKS PASSED" if not failures else f"{len(failures)} FAILED: " + "; ".join(failures)))
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")
    main()
