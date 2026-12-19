"""Text from a PDF, with Python's standard library only (the user chose this over adding a package, 2026-12-19).

Good enough for what the AI needs to see: course PDFs exported from Word, PowerPoint, LaTeX or a browser. It
reads each page's text drawing commands, follows the fonts' ToUnicode tables (and the simple encodings when a
font has none), unpacks compressed streams and object streams, and form XObjects. Scanned pages (pictures of
text), password-protected files and rare filters give no text; `text()` then returns "" and the caller says so.
"""
import re
import zlib

MAX_BYTES = 40 * 1024 * 1024
MAX_PAGES = 60
MAX_FORM_DEPTH = 3

_WS = b" \t\r\n\x0c\x00"
_DELIM = b"()<>[]{}/%"


class PDFError(Exception):
    pass


class Ref:
    __slots__ = ("num",)

    def __init__(self, num):
        self.num = num

    def __repr__(self):
        return f"Ref({self.num})"


class Name(str):
    pass


class Op(str):
    """An operator in a content stream (Tj, Td, BT, ...)."""


# ---------- the object parser ----------
class Lexer:
    def __init__(self, data, pos=0):
        self.data, self.pos = data, pos

    def skip(self):
        d, n = self.data, len(self.data)
        while self.pos < n:
            c = d[self.pos]
            if c in _WS:
                self.pos += 1
            elif c == 0x25:  # % comment
                end = d.find(b"\n", self.pos)
                self.pos = n if end == -1 else end + 1
            else:
                break

    def token(self):
        """The next object or operator; None at the end."""
        self.skip()
        d = self.data
        if self.pos >= len(d):
            return None
        c = d[self.pos]
        if c == 0x2F:  # /Name
            end = self.pos + 1
            while end < len(d) and d[end] not in _WS and d[end] not in _DELIM:
                end += 1
            raw = d[self.pos + 1:end]
            self.pos = end
            return Name(re.sub(rb"#([0-9A-Fa-f]{2})", lambda m: bytes([int(m.group(1), 16)]), raw)
                        .decode("latin-1"))
        if c == 0x28:  # (literal string)
            return self._literal()
        if c == 0x3C:
            if d[self.pos + 1:self.pos + 2] == b"<":
                self.pos += 2
                return self._dict()
            end = d.find(b">", self.pos)
            end = len(d) if end == -1 else end
            hexs = re.sub(rb"[^0-9A-Fa-f]", b"", d[self.pos + 1:end])
            self.pos = end + 1
            if len(hexs) % 2:
                hexs += b"0"
            return bytes.fromhex(hexs.decode())
        if c == 0x5B:
            self.pos += 1
            out = []
            while True:
                t = self.token()
                if t is None or t == Op("]"):
                    return out
                out.append(t)
        if c in (0x5D, 0x3E):  # ] or >> (closing, returned as operators)
            if c == 0x3E:
                self.pos += 2 if d[self.pos + 1:self.pos + 2] == b">" else 1
                return Op(">>")
            self.pos += 1
            return Op("]")
        if c in (0x7B, 0x7D):
            self.pos += 1
            return Op(chr(c))
        end = self.pos
        while end < len(d) and d[end] not in _WS and d[end] not in _DELIM:
            end += 1
        if end == self.pos:  # a stray delimiter: skip it
            self.pos += 1
            return self.token()
        word = d[self.pos:end]
        self.pos = end
        if re.fullmatch(rb"[+-]?(\d+\.?\d*|\.\d+)", word):
            number = float(word) if b"." in word else int(word)
            if isinstance(number, int) and number >= 0:  # maybe "12 0 R"
                save = self.pos
                m = re.match(rb"\s+(\d+)\s+R(?=[\s/<>\[\]()%]|$)", d[self.pos:self.pos + 24])
                if m:
                    self.pos += m.end()
                    return Ref(number)
                self.pos = save
            return number
        w = word.decode("latin-1")
        return {"true": True, "false": False, "null": None}.get(w, Op(w))

    def _literal(self):
        d, out, depth = self.data, bytearray(), 1
        i = self.pos + 1
        esc = {ord("n"): 10, ord("r"): 13, ord("t"): 9, ord("b"): 8, ord("f"): 12}
        while i < len(d):
            c = d[i]
            if c == 0x5C:  # backslash
                i += 1
                if i >= len(d):
                    break
                e = d[i]
                if e in esc:
                    out.append(esc[e])
                elif 0x30 <= e <= 0x37:
                    j = i
                    while j < i + 3 and j < len(d) and 0x30 <= d[j] <= 0x37:
                        j += 1
                    out.append(int(d[i:j], 8) & 0xFF)
                    i = j - 1
                elif e == 0x0D:  # line continuation
                    if d[i + 1:i + 2] == b"\n":
                        i += 1
                elif e != 0x0A:
                    out.append(e)
            elif c == 0x28:
                depth += 1
                out.append(c)
            elif c == 0x29:
                depth -= 1
                if depth == 0:
                    i += 1
                    break
                out.append(c)
            else:
                out.append(c)
            i += 1
        self.pos = i
        return bytes(out)

    def _dict(self):
        out = {}
        while True:
            key = self.token()
            if key is None or key == Op(">>"):
                return out
            if isinstance(key, Name):
                out[str(key)] = self.token()


# ---------- the file ----------
def _decode(raw, filters, parms):
    if not isinstance(filters, list):
        filters = [filters] if filters else []
    if not isinstance(parms, list):
        parms = [parms] * max(1, len(filters))
    data = raw
    for i, f in enumerate(filters):
        if f in ("FlateDecode", "Fl"):
            d = zlib.decompressobj()
            try:
                data = d.decompress(data)
            except zlib.error:
                data = d.flush() if not data else b""
                if not data:
                    raise PDFError("broken stream")
            p = parms[i] if i < len(parms) and isinstance(parms[i], dict) else {}
            if (p.get("Predictor") or 1) >= 10:
                data = _png_unpredict(data, int(p.get("Columns") or 1))
        elif f in ("ASCIIHexDecode", "AHx"):
            data = bytes.fromhex(re.sub(rb"[^0-9A-Fa-f]", b"", data.split(b">")[0]).decode())
        else:
            raise PDFError(f"filter {f} isn't supported")
    return data


def _png_unpredict(data, columns):
    out, prev, row = bytearray(), bytearray(columns), columns + 1
    for i in range(0, len(data) - row + 1, row):
        kind, line = data[i], bytearray(data[i + 1:i + row])
        for j in range(columns):
            left = line[j - 1] if j else 0
            if kind == 1:
                line[j] = (line[j] + left) & 0xFF
            elif kind == 2:
                line[j] = (line[j] + prev[j]) & 0xFF
            elif kind == 3:
                line[j] = (line[j] + ((left + prev[j]) >> 1)) & 0xFF
            elif kind == 4:
                a, b, c = left, prev[j], prev[j - 1] if j else 0
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                line[j] = (line[j] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 0xFF
        out += line
        prev = line
    return bytes(out)


class Document:
    def __init__(self, data):
        if not data.startswith(b"%PDF") and b"%PDF" not in data[:1024]:
            raise PDFError("not a PDF")
        self.data = data
        self.objects = {}  # num -> (dict or value, stream bytes or None)
        for m in re.finditer(rb"(?<![0-9])(\d+)\s+(\d+)\s+obj\b", data):
            num = int(m.group(1))
            lex = Lexer(data, m.end())
            try:
                value = lex.token()
            except (ValueError, IndexError):
                continue
            stream = None
            lex.skip()
            if isinstance(value, dict) and data.startswith(b"stream", lex.pos):
                start = lex.pos + 6
                if data[start:start + 2] == b"\r\n":
                    start += 2
                elif data[start:start + 1] in (b"\n", b"\r"):
                    start += 1
                length = value.get("Length")
                end = start + length if isinstance(length, int) and data[start + length:start + length + 30].lstrip() \
                    .startswith(b"endstream") else data.find(b"endstream", start)
                stream = data[start:end if end != -1 else len(data)]
            self.objects[num] = (value, stream)  # later copies (incremental updates) win
        if any(isinstance(v, dict) and v.get("Type") == "XRef" and v.get("Encrypt") for v, _ in self.objects.values()) \
                or re.search(rb"/Encrypt\s+\d+\s+\d+\s+R", data[-4096:]) or re.search(rb"trailer[^%]*?/Encrypt", data):
            raise PDFError("this PDF is password-protected")
        for num, (value, stream) in list(self.objects.items()):  # objects packed inside object streams
            if isinstance(value, dict) and value.get("Type") == "ObjStm" and stream is not None:
                try:
                    body = self.stream_data(num)
                except PDFError:
                    continue
                n, first = int(value.get("N") or 0), int(value.get("First") or 0)
                header = Lexer(body[:first])
                pairs = [(header.token(), header.token()) for _ in range(n)]
                for onum, off in pairs:
                    if isinstance(onum, int) and isinstance(off, int) and onum not in self.objects:
                        self.objects[onum] = (Lexer(body, first + off).token(), None)

    def get(self, value):
        seen = 0
        while isinstance(value, Ref) and seen < 20:
            value = (self.objects.get(value.num) or (None, None))[0]
            seen += 1
        return value

    def stream_data(self, ref_or_num):
        num = ref_or_num.num if isinstance(ref_or_num, Ref) else ref_or_num
        value, raw = self.objects.get(num, (None, None))
        if raw is None or not isinstance(value, dict):
            return b""
        return _decode(raw, self.get(value.get("Filter")), self.get(value.get("DecodeParms")))

    def pages(self):
        """Page dictionaries in order (with inherited Resources filled in)."""
        catalog = next((v for v, _ in self.objects.values() if isinstance(v, dict) and v.get("Type") == "Catalog"),
                       None)
        out = []

        def walk(node, resources, depth=0):
            node = self.get(node)
            if not isinstance(node, dict) or depth > 30 or len(out) >= MAX_PAGES:
                return
            res = self.get(node.get("Resources")) or resources
            if node.get("Type") == "Pages" or "Kids" in node:
                for kid in self.get(node.get("Kids")) or []:
                    walk(kid, res, depth + 1)
            else:
                out.append(dict(node, Resources=res))

        if catalog:
            walk(catalog.get("Pages"), None)
        if not out:  # no usable page tree: every page object, in file order
            out = [v for v, _ in self.objects.values() if isinstance(v, dict) and v.get("Type") == "Page"][:MAX_PAGES]
        return out


# ---------- fonts ----------
_WIN_ANSI = {0x80: "€", 0x82: "‚", 0x83: "ƒ", 0x84: "„", 0x85: "…", 0x86: "†", 0x87: "‡", 0x88: "ˆ", 0x89: "‰",
             0x8A: "Š", 0x8B: "‹", 0x8C: "Œ", 0x8E: "Ž", 0x91: "‘", 0x92: "’", 0x93: "“", 0x94: "”", 0x95: "•",
             0x96: "–", 0x97: "—", 0x98: "˜", 0x99: "™", 0x9A: "š", 0x9B: "›", 0x9C: "œ", 0x9E: "ž", 0x9F: "Ÿ"}
_GLYPHS = {"space": " ", "endash": "–", "emdash": "—", "quoteleft": "‘", "quoteright": "’", "quotedblleft": "“",
           "quotedblright": "”", "bullet": "•", "fi": "fi", "fl": "fl", "ff": "ff", "ffi": "ffi", "ffl": "ffl",
           "adieresis": "ä", "odieresis": "ö", "aring": "å", "Adieresis": "Ä", "Odieresis": "Ö", "Aring": "Å",
           "eacute": "é", "udieresis": "ü", "hyphen": "-", "minus": "−", "period": ".", "comma": ",",
           "colon": ":", "semicolon": ";", "parenleft": "(", "parenright": ")", "slash": "/", "quotesingle": "'",
           "ellipsis": "…", "degree": "°", "multiply": "×", "plusminus": "±", "germandbls": "ß"}


def _glyph(name):
    if name in _GLYPHS:
        return _GLYPHS[name]
    if len(name) == 1:
        return name
    m = re.fullmatch(r"uni([0-9A-Fa-f]{4})", name) or re.fullmatch(r"u([0-9A-Fa-f]{4,6})", name)
    if m:
        return chr(int(m.group(1), 16))
    digits = {"zero": "0", "one": "1", "two": "2", "three": "3", "four": "4", "five": "5", "six": "6",
              "seven": "7", "eight": "8", "nine": "9"}
    return digits.get(name, "")


class Font:
    def __init__(self, doc, font):
        font = doc.get(font) or {}
        self.two_bytes = font.get("Subtype") == "Type0"
        self.map = {}
        self.simple = {}
        enc = doc.get(font.get("Encoding"))
        if isinstance(enc, dict):
            code = 0
            for item in doc.get(enc.get("Differences")) or []:
                if isinstance(item, int):
                    code = item
                elif isinstance(item, Name):
                    self.simple[code] = _glyph(str(item))
                    code += 1
        if font.get("ToUnicode") is not None:
            try:
                self._cmap(doc.stream_data(font.get("ToUnicode")) if isinstance(font.get("ToUnicode"), Ref) else b"")
            except PDFError:
                pass

    def _cmap(self, data):
        def uni(b):
            try:
                return b.decode("utf-16-be")
            except UnicodeDecodeError:
                return ""
        widths = set()
        for block in re.findall(rb"begincodespacerange(.*?)endcodespacerange", data, re.S):
            for lo in re.findall(rb"<([0-9A-Fa-f]+)>\s*<[0-9A-Fa-f]+>", block):
                widths.add(len(lo) // 2)
        if widths:
            self.two_bytes = max(widths) >= 2
        for block in re.findall(rb"beginbfchar(.*?)endbfchar", data, re.S):
            for src, dst in re.findall(rb"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>", block):
                self.map[bytes.fromhex(src.decode())] = uni(bytes.fromhex(dst.decode()))
        for block in re.findall(rb"beginbfrange(.*?)endbfrange", data, re.S):
            for lo, hi, rest in re.findall(rb"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<[0-9A-Fa-f]*>|\[[^\]]*\])", block):
                a, b, size = int(lo, 16), int(hi, 16), len(lo) // 2
                if b - a > 5000:
                    continue
                if rest.startswith(b"["):
                    for k, dst in enumerate(re.findall(rb"<([0-9A-Fa-f]*)>", rest)):
                        self.map[(a + k).to_bytes(size, "big")] = uni(bytes.fromhex(dst.decode()))
                else:
                    start = bytes.fromhex(rest[1:-1].decode())
                    base = int.from_bytes(start, "big") if start else 0
                    for k in range(b - a + 1):
                        self.map[(a + k).to_bytes(size, "big")] = uni((base + k).to_bytes(max(2, len(start)), "big"))
        if self.map:  # the entries' own length beats the declared code space, which some writers get wrong
            lengths = [len(k) for k in self.map]
            self.two_bytes = max(set(lengths), key=lengths.count) >= 2

    def decode(self, raw):
        step = 2 if self.two_bytes else 1
        out = []
        for i in range(0, len(raw) - step + 1, step):
            code = raw[i:i + step]
            if code in self.map:
                out.append(self.map[code])
            elif step == 1:
                c = code[0]
                out.append(self.simple.get(c) or _WIN_ANSI.get(c) or (chr(c) if c >= 32 else ""))
        return "".join(out)


# ---------- the text ----------
def _page_text(doc, content, resources, out, depth=0, fonts_cache=None):
    fonts_cache = {} if fonts_cache is None else fonts_cache
    resources = doc.get(resources) or {}
    font_dict = doc.get(resources.get("Font")) or {}
    xobjects = doc.get(resources.get("XObject")) or {}
    lex, stack, font = Lexer(content), [], None
    last_y, size, scale = None, 1.0, 1.0  # font size (Tf) and the text matrix's vertical scale (Tm)
    while True:
        try:
            t = lex.token()
        except (ValueError, IndexError):
            break
        if t is None:
            break
        if not isinstance(t, Op):
            stack.append(t)
            if len(stack) > 200:
                del stack[:100]
            continue
        if t == "Tf" and len(stack) >= 2 and isinstance(stack[-2], Name):
            ref = font_dict.get(str(stack[-2]))
            key = ref.num if isinstance(ref, Ref) else id(ref)
            if key not in fonts_cache:
                fonts_cache[key] = Font(doc, ref)
            font = fonts_cache[key]
            if isinstance(stack[-1], (int, float)) and stack[-1]:
                size = abs(stack[-1])
        elif t in ("Tj", "'", '"') and stack and isinstance(stack[-1], bytes):
            if t != "Tj":
                out.append("\n")
            out.append(font.decode(stack[-1]) if font else stack[-1].decode("latin-1", "ignore"))
        elif t == "TJ" and stack and isinstance(stack[-1], list):
            for part in stack[-1]:
                if isinstance(part, bytes):
                    out.append(font.decode(part) if font else part.decode("latin-1", "ignore"))
                elif isinstance(part, (int, float)) and part < -180:
                    out.append(" ")
        elif t in ("Td", "TD") and len(stack) >= 2 and isinstance(stack[-1], (int, float)):
            # a move of most of a line is a new line; smaller ones (subscripts, kerning) carry on the same line
            if abs(stack[-1]) > 0.7 * size:
                out.append("\n")
        elif t == "Tm" and len(stack) >= 6 and all(isinstance(x, (int, float)) for x in stack[-6:]):
            y, scale = stack[-1], abs(stack[-3]) or 1.0
            if last_y is None or abs(y - last_y) > 0.7 * size * scale:
                out.append("\n")
            elif out and not out[-1].endswith((" ", "\n")):
                out.append(" ")
            last_y = y
        elif t == "T*":
            out.append("\n")
        elif t == "ET":
            out.append("\n")
        elif t == "Do" and stack and isinstance(stack[-1], Name) and depth < MAX_FORM_DEPTH:
            ref = xobjects.get(str(stack[-1]))
            form = doc.get(ref)
            if isinstance(ref, Ref) and isinstance(form, dict) and form.get("Subtype") == "Form":
                try:
                    _page_text(doc, doc.stream_data(ref), form.get("Resources") or resources, out, depth + 1,
                               fonts_cache)
                except PDFError:
                    pass
        elif t == "BI":  # inline picture: skip to its end
            end = content.find(b"EI", lex.pos)
            lex.pos = len(content) if end == -1 else end + 2
        stack.clear()


def text(path, limit=None):
    """The PDF's text ("" when it has none we can read). Raises PDFError for files that aren't readable PDFs."""
    with open(path, "rb") as f:
        data = f.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise PDFError("the PDF is too big to read")
    doc = Document(data)
    pages = []
    for page in doc.pages():
        contents = doc.get(page.get("Contents"))
        refs = contents if isinstance(contents, list) else [page.get("Contents")]
        stream = b""
        for ref in refs:
            if isinstance(ref, Ref):
                try:
                    stream += doc.stream_data(ref) + b"\n"
                except PDFError:
                    continue
        out = []
        _page_text(doc, stream, page.get("Resources"), out)
        page_text = "".join(out)
        page_text = re.sub(r"[ \t\u00a0]+", " ", page_text)
        page_text = re.sub(r" *\n[ \n]*", "\n", page_text).strip()
        pages.append(page_text)
        if limit and sum(len(p) for p in pages) > limit:
            break
    joined = "\n\n".join(p for p in pages if p)
    return joined[:limit] if limit else joined
