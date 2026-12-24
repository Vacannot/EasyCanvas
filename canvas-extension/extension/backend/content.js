// Canvas HTML: make it safe to show, and find what it links to. A port of canvas-app/content.py.
//
// Teachers write task descriptions, pages and announcements as HTML. Before the app shows any of it, clean()
// rebuilds it from an allowlist: only harmless tags and attributes survive, links and pictures are checked,
// and links to other Canvas items are pointed at the app's own views. The page then shows the result in a
// sandboxed frame where scripts can't run, so a mistake here still can't run code.
//
// links() finds what a piece of HTML links to (files, pages, tasks ...), for the "material for this task" rules.
//
// Where Python stops with an error on an impossible address (like "http://[x"), such a link is left out here.
import { SPACE, escapeHTML, parseHTML, splitSpace, strip, unescapeHTML } from "./html.js";

// ---------- web addresses, as Python's urllib.parse reads them ----------
// (new URL() repairs and re-encodes addresses; these must come out as they were written)
const RELATIVE = new Set(["", "ftp", "http", "gopher", "nntp", "imap", "wais", "file", "https", "shttp", "mms",
  "prospero", "rtsp", "rtsps", "rtspu", "sftp", "svn", "svn+ssh", "ws", "wss"]);

function checkHost(host) {
  const bad = () => { throw new TypeError("not a web address"); };
  if (host.includes("[") || host.includes("]")) {
    const m = /^(?:.*@)?\[([^[\]]*)\](?::.*)?$/s.exec(host);
    if (!m || !m[1].includes(":") || !URL.canParse(`http://[${m[1]}]/`)) bad();
  }
  if (/[^\x00-\x7f]/.test(host)) {
    // characters that turn into "/" or "@" when the browser normalises the name
    const plain = host.replace(/[@:#?]/g, "");
    const normal = plain.normalize("NFKC");
    if (plain !== normal && /[/?#@:]/.test(normal)) bad();
  }
}

/** urllib.parse.urlsplit: {scheme, host, path, query, fragment}. Throws a TypeError for an impossible host. */
function splitUrl(url, scheme = "") {
  url = url.replace(/^[\x00-\x20]+/, "").replace(/[\t\r\n]/g, "");
  let host = "", query = "", fragment = "";
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url);
  if (m) {
    scheme = m[1].toLowerCase();
    url = url.slice(m[0].length);
  }
  if (url.startsWith("//")) {
    const end = url.slice(2).search(/[/?#]/);
    host = end < 0 ? url.slice(2) : url.slice(2, 2 + end);
    url = end < 0 ? "" : url.slice(2 + end);
  }
  let i = url.indexOf("#");
  if (i >= 0) [url, fragment] = [url.slice(0, i), url.slice(i + 1)];
  i = url.indexOf("?");
  if (i >= 0) [url, query] = [url.slice(0, i), url.slice(i + 1)];
  checkHost(host);
  return { scheme, host, path: url, query, fragment };
}

/** The ";parameters" of the last part of a path (http and the like): [path, parameters]. */
function splitParams(path) {
  const i = path.indexOf(";", path.lastIndexOf("/") + 1);
  return i < 0 ? [path, ""] : [path.slice(0, i), path.slice(i + 1)];
}

function joinParts(scheme, host, path, params, query, fragment) {
  if (params) path += ";" + params;
  if (host) path = "//" + host + (path && path[0] !== "/" ? "/" : "") + path;
  else if (path.startsWith("//") || (scheme && (!path || path[0] === "/"))) path = "//" + path;
  return (scheme ? scheme + ":" : "") + path + (query ? "?" + query : "") + (fragment ? "#" + fragment : "");
}

/** urllib.parse.urljoin, for an http(s) base. Throws a TypeError for an impossible host. */
export function urljoin(base, url) {
  if (!url) return base;
  const b = splitUrl(base);
  const u = splitUrl(url, b.scheme);
  if (u.scheme !== b.scheme || !RELATIVE.has(u.scheme)) return url;
  let [path, params] = splitParams(u.path);
  if (u.host) return joinParts(u.scheme, u.host, path, params, u.query, u.fragment);
  const [basePath, baseParams] = splitParams(b.path);
  if (!path && !params) {
    return joinParts(u.scheme, b.host, basePath, baseParams, u.query || b.query, u.fragment);
  }
  let segments = path.split("/");
  if (path[0] !== "/") {
    const from = basePath.split("/");
    if (from.at(-1) !== "") from.pop();
    segments = [...from, ...segments];
    segments = segments.filter((s, i) => s || i === 0 || i === segments.length - 1);
  }
  const out = [];
  for (const s of segments) {
    if (s === "..") out.pop();
    else if (s !== ".") out.push(s);
  }
  if ([".", ".."].includes(segments.at(-1))) out.push("");
  return joinParts(u.scheme, b.host, out.join("/") || "/", params, u.query, u.fragment);
}

const UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** urllib.parse.unquote: "%C3%A5" -> "å". Never throws: what isn't UTF-8 becomes U+FFFD. */
export function unquote(s) {
  return s.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) =>
    UTF8.decode(Uint8Array.from(run.slice(1).split("%"), (h) => parseInt(h, 16))));
}

/** The first non-empty value of a query parameter, or null. */
function queryValue(query, wanted) {
  for (const pair of query.split("&")) {
    const i = pair.indexOf("=");
    if (i < 0 || i === pair.length - 1) continue;
    const [name, value] = [pair.slice(0, i), pair.slice(i + 1)].map((s) => unquote(s.replaceAll("+", " ")));
    if (name === wanted) return value;
  }
  return null;
}

// ---------- what Canvas links look like ----------
const PATTERNS = [
  ["file", /^(?:\/api\/v1)?\/courses\/([0-9]+)\/files\/([0-9]+)/],
  ["file", /^(?:\/api\/v1)?\/(?:users\/[0-9]+\/|groups\/[0-9]+\/)?files\/([0-9]+)/],
  ["page", /^(?:\/api\/v1)?\/courses\/([0-9]+)\/(?:pages|wiki)\/([^/?#]+)/],
  ["assignment", /^(?:\/api\/v1)?\/courses\/([0-9]+)\/assignments\/([0-9]+)/],
  ["quiz", /^(?:\/api\/v1)?\/courses\/([0-9]+)\/quizzes\/([0-9]+)/],
  ["discussion", /^(?:\/api\/v1)?\/courses\/([0-9]+)\/discussion_topics\/([0-9]+)/],
  ["module_item", /^(?:\/api\/v1)?\/courses\/([0-9]+)\/modules\/items\/([0-9]+)/],
];
const VIDEO = new RegExp("media_objects_iframe|media_attachments_iframe|/media_download|kaltura|youtube|youtu\\.be|" +
  "vimeo|play\\.chalmers");

/** What a link points to: {kind: "file", course_id: 1, id: 2}, a page ({kind: "page", course_id, url: slug}), or
 * {kind: "url", url: absolute address}. null for links that go nowhere useful. */
export function parseLink(href, baseUrl) {
  href = strip(href || "");
  if (!href || href.startsWith("#")) return null;
  let absolute, u, home;
  try {
    absolute = urljoin(baseUrl + "/", href);
    u = splitUrl(absolute);
    home = splitUrl(baseUrl).host;
  } catch {
    return null;
  }
  if (!["http", "https", "mailto"].includes(u.scheme)) return null;
  if (u.host.toLowerCase() !== home.toLowerCase()) return { kind: "url", url: absolute };
  const [path] = splitParams(u.path);
  if (path.startsWith("/equation_images/")) return { kind: "equation", url: absolute };
  const listing = /^\/courses\/([0-9]+)\/files\/?$/.exec(path); // /courses/1/files?preview=2
  const preview = listing && queryValue(u.query, "preview");
  if (preview && /^[0-9]+$/.test(preview)) return { kind: "file", course_id: Number(listing[1]), id: Number(preview) };
  for (const [kind, pattern] of PATTERNS) {
    const m = pattern.exec(path);
    if (!m) continue;
    if (kind === "file" && m.length === 2) return { kind, course_id: null, id: Number(m[1]) };
    if (kind === "page") return { kind, course_id: Number(m[1]), url: unquote(m[2]) };
    return { kind, course_id: Number(m[1]), id: Number(m[2]) };
  }
  return { kind: "url", url: absolute };
}

// ---------- reading HTML ----------
/** Everything the HTML links to, in order, without repeats: parseLink's answers with `as`: "link" or "image". */
export function links(body, baseUrl) {
  const out = [];
  const seen = new Set();
  parseHTML(body || "", {
    start(tag, attrs) {
      const a = new Map(attrs);
      for (const name of ["href", "src", "data-api-endpoint"]) {
        const info = a.get(name) ? parseLink(a.get(name), baseUrl) : null;
        if (!info || info.kind === "equation") continue;
        const key = JSON.stringify([info.kind, info.id ?? null, info.url ?? null]);
        if (seen.has(key)) continue;
        seen.add(key);
        info.as = tag === "img" ? "image" : "link";
        out.push(info);
      }
    },
    end() {},
    data() {},
  });
  return out;
}

// ---------- cleaning HTML ----------
const words = (s) => new Set(s.trim().split(/\s+/));
const TAGS = words(`
  p br hr div span h1 h2 h3 h4 h5 h6 ul ol li dl dt dd
  table thead tbody tfoot tr th td caption colgroup col strong b em
  i u s sub sup small big blockquote pre code kbd samp a img
  figure figcaption abbr mark del ins details summary center font address
  cite q time section article header footer main aside
  math mrow mi mo mn ms mtext mspace msup msub msubsup mfrac msqrt
  mroot mover munder munderover mtable mtr mtd mstyle menclose mpadded
  mphantom semantics annotation`); // the last three lines: MathML (browsers draw it themselves)
const VOID = words("br hr img col mspace");
const DROP_WITH_CONTENT = words(`script style noscript template svg object embed applet head
  title select textarea button audio video canvas map`);
const CELL = words("colspan rowspan scope align valign");
const ATTRS = new Map(Object.entries({
  a: words("href title"), img: words("src alt title width height"),
  td: CELL, th: CELL, col: words("span"), colgroup: words("span"), ol: words("start type reversed"), li: words("value"),
  table: words("summary"), abbr: words("title"), time: words("datetime"), details: words("open"), p: words("align"),
  div: words("align"),
  math: words("display"), mi: words("mathvariant"), mo: words("stretchy fence"), mtd: words("columnspan rowspan"),
  annotation: words("encoding"),
}));
const EVERYWHERE = words("style lang dir title");
const NUMBERS = words("width height colspan rowspan span start value");
// Only layout and text styles: colours are left out so text stays readable in dark mode, and nothing that
// can load a URL (url(...)) or place things over the app (position).
const STYLES = words(`text-align font-weight font-style text-decoration vertical-align width max-width
  height list-style-type white-space text-indent padding-left margin-left`);

function cleanStyle(value) {
  const keep = [];
  for (const part of (value || "").split(";")) {
    const i = part.indexOf(":");
    if (i < 0) continue;
    const name = strip(part.slice(0, i)).toLowerCase();
    const val = strip(part.slice(i + 1));
    if (STYLES.has(name) && val && !/url\(|expression|javascript|[<>\\@]/iu.test(val)) keep.push(`${name}: ${val}`);
  }
  return keep.join("; ");
}

const LATEX_LABEL = new RegExp(`^LaTeX:[${SPACE}]*`);

class Cleaner {
  constructor(baseUrl, resolve, depth = 0) {
    this.baseUrl = baseUrl;
    this.resolve = resolve;
    this.out = [];
    this.open = [];
    this.openTags = new Map(); // how many of each tag are in `open`: looking through it takes too long in a bad text
    this.dropping = [];
    this.depth = depth; // a cleaner inside a cleaner (formulas)
  }

  /** [href, opens inside the app] for a link, or [null, false] to drop it. */
  href(value) {
    const info = parseLink(value, this.baseUrl);
    if (info === null) return [null, false];
    if (info.kind === "url" || info.kind === "equation") return [info.url, false];
    const inside = this.resolve ? this.resolve(info, "link") : null;
    if (inside) return [inside, true];
    return [urljoin(this.baseUrl + "/", strip(value)), false];
  }

  /** [address, whether it's one of the app's own (a Canvas file)] for a picture, or [null, false]. */
  src(value) {
    value = strip(value || "");
    if (/^data:image\/(png|jpe?g|gif|webp);base64,/iu.test(value)) return [value, false];
    const info = parseLink(value, this.baseUrl);
    if (info === null) return [null, false];
    if (info.kind === "equation") return [info.url, false];
    if (info.kind === "url") return [info.url.startsWith("https://") ? info.url : null, false];
    if (info.kind === "file" && value.includes("verifier=")) {
      // a teacher's own file (users/N/files/M): Canvas lets page readers open it only through this
      // link. resolve() may keep it in memory; it never goes into the cleaned HTML.
      try {
        info.source = urljoin(this.baseUrl + "/", unescapeHTML(value));
      } catch { /* not an address after all: the picture is asked for the normal way */ }
    }
    const inside = this.resolve ? this.resolve(info, "image") : null;
    return [inside || null, true]; // a Canvas picture that the app can't fetch would only show as broken
  }

  start(tag, attrs) {
    this.begin(tag, attrs, false);
  }

  startend(tag, attrs) {
    this.begin(tag, attrs, true);
  }

  /** Canvas's equation pictures carry the formula as MathML too: show that instead (the browser
   * draws it, offline, sharp at any size). Without MathML, keep the picture; without a usable picture,
   * show the LaTeX source. True if handled here. */
  formula(a) {
    if (!(a.get("class") || "").includes("equation_image") && !(a.get("src") || "").includes("/equation_images/")) {
      return false;
    }
    const mathml = a.get("x-canvaslms-safe-mathml") || "";
    if (mathml.includes("<math") && this.depth < 2) {
      const inner = new Cleaner(this.baseUrl, null, this.depth + 1);
      parseHTML(mathml, inner);
      const out = inner.result();
      if (out.includes("<math")) {
        this.out.push(out);
        return true;
      }
    }
    if (this.src(a.get("src"))[0]) return false; // no MathML: Canvas's picture of the formula (its alt has the LaTeX)
    const latex = a.get("data-equation-content") || (a.get("alt") || "").replace(LATEX_LABEL, "");
    if (!latex) return false;
    this.out.push(`<code class="latex">${escapeHTML(latex, false)}</code>`);
    return true;
  }

  embed(a) {
    let absolute = "";
    try {
      absolute = a.get("src") ? urljoin(this.baseUrl + "/", a.get("src")) : "";
    } catch { /* not an address: left out */ }
    if (!/^https?:\/\//.test(absolute)) return;
    const label = a.get("title") || (VIDEO.test(absolute) ? "Video" : "Embedded content");
    this.out.push(`<p class="embed"><a href="${escapeHTML(absolute)}" target="_blank" ` +
      `rel="noopener noreferrer">${escapeHTML(label)} (opens in a new tab)</a></p>`);
  }

  begin(tag, attrs, closed) {
    if (this.dropping.length) {
      if (DROP_WITH_CONTENT.has(tag) && !closed) this.dropping.push(tag);
      return;
    }
    const a = new Map(attrs.filter(([, v]) => v !== null));
    if (tag === "iframe") {
      this.embed(a);
      if (!closed) this.dropping.push("iframe");
      return;
    }
    if (DROP_WITH_CONTENT.has(tag)) {
      if (!closed) this.dropping.push(tag);
      return;
    }
    if (tag === "img" && this.formula(a)) return;
    if (!TAGS.has(tag)) return; // unknown tag: drop the tag, keep its text
    const allowed = ATTRS.get(tag);
    const parts = [];
    let extra = "";
    let picture = false;
    for (let [name, value] of a) {
      if (!EVERYWHERE.has(name) && !(allowed && allowed.has(name))) continue;
      if (name === "style") {
        value = cleanStyle(value);
        if (!value) continue;
      } else if (name === "href") {
        let inside;
        [value, inside] = this.href(value);
        if (value === null) continue;
        extra = inside ? ' target="_top"' : ' target="_blank" rel="noopener noreferrer"';
      } else if (name === "src") {
        let ours;
        [value, ours] = this.src(value);
        if (value === null) continue;
        picture = true;
        if (ours) name = "data-canvas-file"; // the page fills in the picture itself from the app's storage
      } else if (NUMBERS.has(name) && !/^[0-9]{1,5}%?$/.test(strip(value))) {
        continue;
      }
      parts.push(` ${name}="${escapeHTML(value)}"`);
    }
    if (tag === "img") {
      if (!picture) {
        if (a.get("alt")) this.out.push(`<span class="missing-picture">[${escapeHTML(a.get("alt"))}]</span>`);
        return;
      }
      parts.push(' loading="lazy"');
    }
    this.out.push(`<${tag}${parts.join("")}${extra}>`);
    if (VOID.has(tag)) return;
    if (closed) this.out.push(`</${tag}>`);
    else {
      this.open.push(tag);
      this.openTags.set(tag, (this.openTags.get(tag) || 0) + 1);
    }
  }

  end(tag) {
    if (this.dropping.length) {
      if (tag === this.dropping.at(-1)) this.dropping.pop();
      return;
    }
    if (VOID.has(tag) || !this.openTags.get(tag)) return;
    let last;
    do { // close anything left open inside it too
      last = this.open.pop();
      this.openTags.set(last, this.openTags.get(last) - 1);
      this.out.push(`</${last}>`);
    } while (last !== tag);
  }

  data(text) {
    if (!this.dropping.length) this.out.push(escapeHTML(text, false));
  }

  result() {
    while (this.open.length) this.out.push(`</${this.open.pop()}>`);
    return this.out.join("");
  }
}

/** Safe HTML to show. resolve(info, "link" or "image") returns the app's own address for a Canvas item
 * (see parseLink), or null to link to Canvas instead (links) or leave the picture out (pictures).
 * A picture's own address goes in data-canvas-file, not src: the page fetches it from the app's storage. */
export function clean(body, baseUrl, resolve = null) {
  const cleaner = new Cleaner(baseUrl, resolve);
  parseHTML(body || "", cleaner);
  return cleaner.result();
}

// ---------- plain text ----------
const BLOCK = words("p div br li ul ol h1 h2 h3 h4 h5 h6 tr td th table blockquote pre hr section article img");

/** Plain text of Canvas HTML, on one line: block tags become spaces, inline tags (<b>, <a>) don't; scripts and
 * styles are dropped. */
export function text(body) {
  const parts = [];
  let skipping = 0;
  parseHTML(body || "", {
    start(tag) {
      if (DROP_WITH_CONTENT.has(tag)) skipping += 1;
      else if (BLOCK.has(tag)) parts.push(" ");
    },
    end(tag) {
      if (DROP_WITH_CONTENT.has(tag)) skipping = Math.max(0, skipping - 1);
      else if (BLOCK.has(tag)) parts.push(" ");
    },
    data(t) {
      if (!skipping) parts.push(t);
    },
  });
  return splitSpace(parts.join("")).join(" ");
}
