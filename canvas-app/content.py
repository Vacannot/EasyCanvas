"""Canvas HTML: make it safe to show, and find what it links to.

Teachers write task descriptions, pages and announcements as HTML. Before the app shows any of it, clean()
rebuilds it from an allowlist: only harmless tags and attributes survive, links and pictures are checked,
and links to other Canvas items are pointed at the app's own views. The page then shows the result in a
sandboxed frame where scripts can't run, so a mistake here still can't run code.

links() finds what a piece of HTML links to (files, pages, tasks …), for the "material for this task" rules.
"""
import html
import re
from html.parser import HTMLParser
from urllib.parse import parse_qs, unquote, urljoin, urlparse

# ---------- what Canvas links look like ----------
_PATTERNS = [
    ("file", re.compile(r"^(?:/api/v1)?/courses/(\d+)/files/(\d+)")),
    ("file", re.compile(r"^(?:/api/v1)?/(?:users/\d+/|groups/\d+/)?files/(\d+)")),
    ("page", re.compile(r"^(?:/api/v1)?/courses/(\d+)/(?:pages|wiki)/([^/?#]+)")),
    ("assignment", re.compile(r"^(?:/api/v1)?/courses/(\d+)/assignments/(\d+)")),
    ("quiz", re.compile(r"^(?:/api/v1)?/courses/(\d+)/quizzes/(\d+)")),
    ("discussion", re.compile(r"^(?:/api/v1)?/courses/(\d+)/discussion_topics/(\d+)")),
    ("module_item", re.compile(r"^(?:/api/v1)?/courses/(\d+)/modules/items/(\d+)")),
]
_VIDEO = re.compile(r"media_objects_iframe|media_attachments_iframe|/media_download|kaltura|youtube|youtu\.be|vimeo|play\.chalmers")


def parse_link(href, base_url):
    """What a link points to: {"kind": "file", "course_id": 1, "id": 2}, a page ({"kind": "page", "url":
    slug}), or {"kind": "url", "url": absolute address}. None for links that go nowhere useful."""
    href = (href or "").strip()
    if not href or href.startswith("#"):
        return None
    absolute = urljoin(base_url + "/", href)
    u = urlparse(absolute)
    if u.scheme not in ("http", "https", "mailto"):
        return None
    if u.netloc.lower() != urlparse(base_url).netloc.lower():
        return {"kind": "url", "url": absolute}
    if u.path.startswith("/equation_images/"):
        return {"kind": "equation", "url": absolute}
    preview = parse_qs(u.query).get("preview")  # /courses/1/files?preview=2
    if re.match(r"^/courses/\d+/files/?$", u.path) and preview and preview[0].isdigit():
        return {"kind": "file", "course_id": int(u.path.split("/")[2]), "id": int(preview[0])}
    for kind, pattern in _PATTERNS:
        m = pattern.match(u.path)
        if not m:
            continue
        groups = m.groups()
        if kind == "file" and len(groups) == 1:
            return {"kind": "file", "course_id": None, "id": int(groups[0])}
        if kind == "page":
            return {"kind": "page", "course_id": int(groups[0]), "url": unquote(groups[1])}
        return {"kind": kind, "course_id": int(groups[0]), "id": int(groups[1])}
    return {"kind": "url", "url": absolute}


# ---------- reading HTML ----------
class _Links(HTMLParser):
    def __init__(self, base_url):
        super().__init__(convert_charrefs=True)
        self.base_url, self.found = base_url, []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        for name in ("href", "src", "data-api-endpoint"):
            if a.get(name):
                info = parse_link(a[name], self.base_url)
                if info and info["kind"] not in ("equation",):
                    info["as"] = "image" if tag == "img" else "link"
                    self.found.append(info)


def links(body, base_url):
    """Everything the HTML links to, in order, without repeats."""
    parser = _Links(base_url)
    parser.feed(body or "")
    parser.close()
    out, seen = [], set()
    for info in parser.found:
        key = (info["kind"], info.get("id"), info.get("url"))
        if key not in seen:
            seen.add(key)
            out.append(info)
    return out


# ---------- cleaning HTML ----------
_TAGS = {
    "p", "br", "hr", "div", "span", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "dl", "dt", "dd",
    "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "colgroup", "col", "strong", "b", "em",
    "i", "u", "s", "sub", "sup", "small", "big", "blockquote", "pre", "code", "kbd", "samp", "a", "img",
    "figure", "figcaption", "abbr", "mark", "del", "ins", "details", "summary", "center", "font", "address",
    "cite", "q", "time", "section", "article", "header", "footer", "main", "aside",
    # MathML (browsers draw it themselves)
    "math", "mrow", "mi", "mo", "mn", "ms", "mtext", "mspace", "msup", "msub", "msubsup", "mfrac", "msqrt",
    "mroot", "mover", "munder", "munderover", "mtable", "mtr", "mtd", "mstyle", "menclose", "mpadded",
    "mphantom", "semantics", "annotation",
}
_VOID = {"br", "hr", "img", "col", "mspace"}
_DROP_WITH_CONTENT = {"script", "style", "noscript", "template", "svg", "object", "embed", "applet", "head",
                      "title", "select", "textarea", "button", "audio", "video", "canvas", "map"}
_ATTRS = {
    "a": {"href", "title"},
    "img": {"src", "alt", "title", "width", "height"},
    "td": {"colspan", "rowspan", "scope", "align", "valign"}, "th": {"colspan", "rowspan", "scope", "align", "valign"},
    "col": {"span"}, "colgroup": {"span"}, "ol": {"start", "type", "reversed"}, "li": {"value"},
    "table": {"summary"}, "abbr": {"title"}, "time": {"datetime"}, "details": {"open"}, "p": {"align"},
    "div": {"align"},
    "math": {"display"}, "mi": {"mathvariant"}, "mo": {"stretchy", "fence"}, "mtd": {"columnspan", "rowspan"},
    "annotation": {"encoding"},
}
_EVERYWHERE = {"style", "lang", "dir", "title"}
# Only layout and text styles: colours are left out so text stays readable in dark mode, and nothing that
# can load a URL (url(...)) or place things over the app (position).
_STYLES = {"text-align", "font-weight", "font-style", "text-decoration", "vertical-align", "width", "max-width",
           "height", "list-style-type", "white-space", "text-indent", "padding-left", "margin-left"}


def _clean_style(value):
    keep = []
    for part in (value or "").split(";"):
        name, sep, val = part.partition(":")
        name, val = name.strip().lower(), val.strip()
        if sep and name in _STYLES and val and not re.search(r"url\(|expression|javascript|[<>\\@]", val, re.I):
            keep.append(f"{name}: {val}")
    return "; ".join(keep)


class _Cleaner(HTMLParser):
    def __init__(self, base_url, resolve):
        super().__init__(convert_charrefs=True)
        self.base_url, self.resolve = base_url, resolve
        self.out, self.open_tags, self.dropping = [], [], []
        self.depth = 0  # a cleaner inside a cleaner (formulas)

    # links and pictures
    def _href(self, value):
        """(href, opens inside the app) for a link, or (None, False) to drop it."""
        info = parse_link(value, self.base_url)
        if info is None:
            return None, False
        if info["kind"] == "url":
            return info["url"], False
        if info["kind"] == "equation":
            return info["url"], False
        inside = self.resolve(info, "link") if self.resolve else None
        if inside:
            return inside, True
        return urljoin(self.base_url + "/", value.strip()), False

    def _src(self, value):
        value = (value or "").strip()
        if re.match(r"^data:image/(png|jpe?g|gif|webp);base64,", value, re.I):
            return value
        info = parse_link(value, self.base_url)
        if info is None:
            return None
        if info["kind"] in ("equation", "url"):
            return info["url"] if info["url"].startswith("https://") or info["kind"] == "equation" else None
        if info["kind"] == "file" and "verifier=" in value:
            # a teacher's own file (users/N/files/M): Canvas lets page readers open it only through this
            # link. resolve() may keep it on the server; it never goes into the cleaned HTML.
            info["source"] = urljoin(self.base_url + "/", html.unescape(value))
        inside = self.resolve(info, "image") if self.resolve else None
        return inside  # a Canvas picture that the app can't fetch would only show as broken

    def handle_starttag(self, tag, attrs):
        self._start(tag, attrs, closed=False)

    def handle_startendtag(self, tag, attrs):
        self._start(tag, attrs, closed=True)

    def _formula(self, a):
        """Canvas's equation pictures carry the formula as MathML too: show that instead (the browser
        draws it, offline, sharp at any size). Without MathML, keep the picture; without a usable picture,
        show the LaTeX source. True if handled here."""
        if "equation_image" not in (a.get("class") or "") and "/equation_images/" not in (a.get("src") or ""):
            return False
        mathml = a.get("x-canvaslms-safe-mathml") or ""
        if "<math" in mathml and self.depth < 2:
            inner = _Cleaner(self.base_url, None)
            inner.depth = self.depth + 1
            inner.feed(mathml)
            out = inner.result()
            if "<math" in out:
                self.out.append(out)
                return True
        if self._src(a.get("src")):
            return False  # no MathML: Canvas's picture of the formula (its alt text has the LaTeX)
        latex = a.get("data-equation-content") or re.sub(r"^LaTeX:\s*", "", a.get("alt") or "")
        if latex:
            self.out.append(f'<code class="latex">{html.escape(latex, quote=False)}</code>')
            return True
        return False

    def _start(self, tag, attrs, closed):
        if self.dropping:
            if tag in _DROP_WITH_CONTENT and not closed and tag not in _VOID:
                self.dropping.append(tag)
            return
        a = dict((k.lower(), v) for k, v in attrs if v is not None)
        if tag == "iframe":
            src = a.get("src") or ""
            absolute = urljoin(self.base_url + "/", src) if src else ""
            if absolute.startswith(("https://", "http://")):
                label = a.get("title") or ("Video" if _VIDEO.search(absolute) else "Embedded content")
                self.out.append(f'<p class="embed"><a href="{html.escape(absolute)}" target="_blank" '
                                f'rel="noopener noreferrer">{html.escape(label)} (opens in a new tab)</a></p>')
            if not closed:
                self.dropping.append("iframe")
            return
        if tag in _DROP_WITH_CONTENT:
            if not closed and tag not in _VOID:
                self.dropping.append(tag)
            return
        if tag == "img" and self._formula(a):
            return
        if tag not in _TAGS:
            return  # unknown tag: drop the tag, keep its text
        allowed = _ATTRS.get(tag, set()) | _EVERYWHERE
        parts = []
        extra = ""
        for name, value in a.items():
            if name not in allowed:
                continue
            if name == "style":
                value = _clean_style(value)
                if not value:
                    continue
            elif name == "href":
                value, inside = self._href(value)
                if value is None:
                    continue
                extra = ' target="_top"' if inside else ' target="_blank" rel="noopener noreferrer"'
            elif name == "src":
                value = self._src(value)
                if value is None:
                    continue
            elif name in ("width", "height", "colspan", "rowspan", "span", "start", "value"):
                if not re.fullmatch(r"\d{1,5}%?", value.strip()):
                    continue
            parts.append(f'{name}="{html.escape(value, quote=True)}"')
        if tag == "img" and not any(p.startswith("src=") for p in parts):
            alt = a.get("alt") or ""
            if alt:
                self.out.append(f'<span class="missing-picture">[{html.escape(alt)}]</span>')
            return
        if tag == "img":
            parts.append('loading="lazy"')
        self.out.append(f"<{tag}{(' ' + ' '.join(parts)) if parts else ''}{extra}>")
        if closed and tag not in _VOID:
            self.out.append(f"</{tag}>")
        elif tag not in _VOID:
            self.open_tags.append(tag)

    def handle_endtag(self, tag):
        if self.dropping:
            if tag == self.dropping[-1]:
                self.dropping.pop()
            return
        if tag in _VOID or tag not in self.open_tags:
            return
        while self.open_tags:  # close anything left open inside it too
            last = self.open_tags.pop()
            self.out.append(f"</{last}>")
            if last == tag:
                break

    def handle_data(self, data):
        if not self.dropping:
            self.out.append(html.escape(data, quote=False))

    def result(self):
        self.close()
        while self.open_tags:
            self.out.append(f"</{self.open_tags.pop()}>")
        return "".join(self.out)


def clean(body, base_url, resolve=None):
    """Safe HTML to show. resolve(info, "link" or "image") returns the app's own address for a Canvas item
    (see parse_link), or None to link to Canvas instead (links) or leave the picture out (pictures)."""
    cleaner = _Cleaner(base_url, resolve)
    cleaner.feed(body or "")
    return cleaner.result()


class _Text(HTMLParser):
    """Plain text: block tags become spaces, inline tags (<b>, <a>) don't; scripts and styles are dropped."""
    BLOCK = {"p", "div", "br", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "td", "th", "table",
             "blockquote", "pre", "hr", "section", "article", "img"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.skipping = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in _DROP_WITH_CONTENT:
            self.skipping += 1
        elif tag in self.BLOCK:
            self.parts.append(" ")

    def handle_endtag(self, tag):
        if tag in _DROP_WITH_CONTENT:
            self.skipping = max(0, self.skipping - 1)
        elif tag in self.BLOCK:
            self.parts.append(" ")

    def handle_data(self, data):
        if not self.skipping:
            self.parts.append(data)


def text(body):
    """Plain text of Canvas HTML, on one line."""
    parser = _Text()
    parser.feed(body or "")
    parser.close()
    return " ".join("".join(parser.parts).split())
