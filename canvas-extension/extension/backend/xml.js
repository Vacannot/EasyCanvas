// A small XML reader with the shape of Python's ElementTree, for Office files (office.js).
//
// It refuses document type declarations: Office files never have one, and they're how a tiny file makes a reader
// unpack gigabytes ("billion laughs"). Depth and size have limits for the same reason.

const MAX_DEPTH = 1000;
const MAX_ELEMENTS = 4_000_000;
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const ENTITIES = {lt: "<", gt: ">", amp: "&", quot: '"', apos: "'"};

export class XMLError extends Error {
  constructor(message) {
    super(message);
    this.name = "XMLError";
  }
}

const NO_ATTRS = Object.freeze({});

class Element {
  constructor(tag, attrs) {
    this.tag = tag;         // "{namespace}local"
    this.attrs = attrs;
    this.text = null;       // the text before the first child
    this.tail = null;       // the text after this element, up to the next one
    this.children = [];
  }

  /** The tag without its namespace. */
  get local() {
    return this.tag.slice(this.tag.lastIndexOf("}") + 1);
  }

  get(name) {
    return this.attrs[name] ?? null;
  }

  /** This element and everything inside it with that tag (or all of them), in document order. */
  iter(tag = null) {
    const out = [], stack = [this];
    while (stack.length) {
      const el = stack.pop();
      if (tag === null || el.tag === tag) out.push(el);
      for (let i = el.children.length - 1; i >= 0; i--) stack.push(el.children[i]);
    }
    return out;
  }

  /** The elements at a path: "w:pPr/w:pStyle", or ".//a:blip" for any depth. `ns` maps the prefixes. */
  findall(path, ns = {}) {
    const deep = path.startsWith(".//");
    const steps = compile(deep ? path.slice(3) : path, ns);
    let found = deep ? this.iter(steps[0]).filter((el) => el !== this)
      : this.children.filter((c) => c.tag === steps[0]);
    for (let i = 1; i < steps.length; i++) {
      found = found.flatMap((el) => el.children.filter((c) => c.tag === steps[i]));
    }
    return found;
  }

  /** The first of findall(), or null. */
  find(path, ns = {}) {
    if (path.startsWith(".//")) return this.findall(path, ns)[0] ?? null;
    return firstAt(this, compile(path, ns), 0);
  }
}

function firstAt(el, steps, i) {
  for (const child of el.children) {
    if (child.tag !== steps[i]) continue;
    const found = i === steps.length - 1 ? child : firstAt(child, steps, i + 1);
    if (found) return found;
  }
  return null;
}

const compiled = new WeakMap();  // for each prefix map: path -> its tags

function compile(path, ns) {
  let paths = compiled.get(ns);
  if (!paths) compiled.set(ns, paths = new Map());
  let steps = paths.get(path);
  if (!steps) {
    steps = path.split(/\/(?![^{]*\})/).map((step) => {
      const m = /^([^{}:]+):(.+)$/.exec(step);
      if (m && !ns[m[1]]) throw new XMLError(`unknown prefix ${m[1]}`);
      return m ? `{${ns[m[1]]}}${m[2]}` : step;
    });
    paths.set(path, steps);
  }
  return steps;
}

/** The text of an XML file: UTF-8 unless its first bytes or its declaration say something else. */
export function decodeXML(bytes) {
  let encoding = "utf-8";
  if (bytes[0] === 0xFF && bytes[1] === 0xFE || bytes[0] === 0x3C && bytes[1] === 0) encoding = "utf-16le";
  else if (bytes[0] === 0xFE && bytes[1] === 0xFF || bytes[0] === 0 && bytes[1] === 0x3C) encoding = "utf-16be";
  else if (bytes[0] !== 0xEF) {
    const start = String.fromCharCode(...bytes.subarray(0, 200));
    const m = /^<\?xml[^>]*?\sencoding\s*=\s*["']([A-Za-z][\w.-]*)["']/.exec(start);
    if (m && !/^utf-?(8|16)$/i.test(m[1])) encoding = m[1];
  }
  try {
    return new TextDecoder(encoding, {fatal: true}).decode(bytes);
  } catch {
    throw new XMLError("the text isn't valid in its encoding");
  }
}

const isSpace = (c) => c === 32 || c === 10 || c === 9 || c === 13;
// Characters XML doesn't allow at all.
const FORBIDDEN = /[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/;
const DECLARATION = new RegExp("^<\\?xml\\s+version\\s*=\\s*([\"'])[\\w.:-]+\\1"
  + "(\\s+encoding\\s*=\\s*([\"'])[A-Za-z][\\w.-]*\\3)?(\\s+standalone\\s*=\\s*([\"'])(yes|no)\\5)?\\s*\\?>$");
const NAME = /[A-Z_a-z\xc0-\ufffd][-.\w\xb7-\ufffd]*(?::[A-Z_a-z\xc0-\ufffd][-.\w\xb7-\ufffd]*)?/y;

function decodeEntities(text) {
  return text.replace(/&([^&;]*)(;?)/g, (whole, name, semicolon) => {
    if (semicolon) {
      if (Object.hasOwn(ENTITIES, name)) return ENTITIES[name];
      const m = /^#(?:x([0-9A-Fa-f]+)|([0-9]+))$/.exec(name);
      const code = m ? parseInt(m[1] ?? m[2], m[1] ? 16 : 10) : -1;
      if (code === 9 || code === 10 || code === 13 || code >= 32 && code <= 0x10FFFF
          && !(code >= 0xD800 && code < 0xE000) && code !== 0xFFFE && code !== 0xFFFF) {
        return String.fromCodePoint(code);
      }
    }
    throw new XMLError("a character reference the reader doesn't know");
  });
}

/** The root element of an XML document (a string, or the file's bytes). */
export function parseXML(source) {
  let xml = typeof source === "string" ? source : decodeXML(source);
  if (xml.charCodeAt(0) === 0xFEFF) xml = xml.slice(1);
  if (FORBIDDEN.test(xml)) throw new XMLError("a character that isn't allowed");
  if (xml.includes("\r")) xml = xml.replace(/\r\n?/g, "\n");
  const n = xml.length;
  const fail = (why) => {
    throw new XMLError(why);
  };

  let root = null, current = null, lastClosed = null, count = 0, pos = 0;
  const stack = [], rawTags = [];
  // The namespaces in force, with the full names already worked out. A new one only where an element declares some.
  let scope = {uris: new Map([["", ""], ["xml", XML_NS]]), tags: new Map(), names: new Map()};
  const scopes = [];

  function full(raw, isAttr) {
    const memo = isAttr ? scope.names : scope.tags;
    let name = memo.get(raw);
    if (name === undefined) {
      const colon = raw.indexOf(":");
      const uri = colon === -1 ? isAttr ? "" : scope.uris.get("") : scope.uris.get(raw.slice(0, colon));
      if (uri === undefined) fail("a prefix without a namespace");
      name = uri ? `{${uri}}${raw.slice(colon + 1)}` : raw.slice(colon + 1);
      memo.set(raw, name);
    }
    return name;
  }

  function addText(text) {
    if (!text) return;
    if (!current) {
      if (/[^ \t\n]/.test(text)) fail("text outside the document");
    } else if (lastClosed) {
      lastClosed.tail = lastClosed.tail === null ? text : lastClosed.tail + text;
    } else {
      current.text = current.text === null ? text : current.text + text;
    }
  }

  function readName() {
    NAME.lastIndex = pos;
    const m = NAME.exec(xml);
    if (!m) fail("a damaged tag");
    pos += m[0].length;
    return m[0];
  }

  function openTag() {
    const raw = readName();
    let pairs = null, declares = false;
    for (;;) {
      const before = pos;
      while (isSpace(xml.charCodeAt(pos))) pos++;
      const c = xml.charCodeAt(pos);
      if (c === 62 || c === 47) break;  // > or /
      if (pos === before) fail("a damaged tag");
      const name = readName();
      while (isSpace(xml.charCodeAt(pos))) pos++;
      if (xml.charCodeAt(pos++) !== 61) fail("an attribute without a value");
      while (isSpace(xml.charCodeAt(pos))) pos++;
      const quote = xml[pos];
      const end = quote === '"' || quote === "'" ? xml.indexOf(quote, pos + 1) : -1;
      if (end === -1) fail("an attribute without a value");
      let value = xml.slice(pos + 1, end);
      if (value.includes("<")) fail("a damaged attribute");
      if (/[\t\n]/.test(value)) value = value.replace(/[\t\n]/g, " ");
      if (value.includes("&")) value = decodeEntities(value);
      (pairs ??= []).push(name, value);
      if (name.startsWith("xmlns") && (name.length === 5 || name[5] === ":")) declares = true;
      pos = end + 1;
    }
    const empty = xml.charCodeAt(pos) === 47;
    if (empty && xml.charCodeAt(++pos) !== 62) fail("a damaged tag");
    pos++;
    if (!current && root) fail("more than one document in the file");
    if (stack.length >= MAX_DEPTH) fail("nested too deeply");
    if (++count > MAX_ELEMENTS) fail("too many elements");

    scopes.push(scope);
    if (declares) {
      scope = {uris: new Map(scope.uris), tags: new Map(), names: new Map()};
      for (let i = 0; i < pairs.length; i += 2) {
        const name = pairs[i], prefix = name.slice(6);
        if (name === "xmlns") scope.uris.set("", pairs[i + 1]);
        else if (name.startsWith("xmlns:")) {
          if (!pairs[i + 1] || prefix === "xmlns") fail("a damaged namespace");
          scope.uris.set(prefix, pairs[i + 1]);
        }
      }
    }
    let attrs = NO_ATTRS;
    for (let i = 0; pairs && i < pairs.length; i += 2) {
      if (declares && (pairs[i] === "xmlns" || pairs[i].startsWith("xmlns:"))) continue;
      const name = full(pairs[i], true);
      if (attrs === NO_ATTRS) attrs = {};
      else if (Object.hasOwn(attrs, name)) fail("the same attribute twice");
      attrs[name] = pairs[i + 1];
    }
    const el = new Element(full(raw, false), attrs);
    if (current) current.children.push(el);
    else root = el;
    if (empty) {
      scope = scopes.pop();
      lastClosed = el;
    } else {
      stack.push(current);
      rawTags.push(raw);
      current = el;
      lastClosed = null;
    }
  }

  while (pos < n) {
    const lt = xml.indexOf("<", pos), stop = lt === -1 ? n : lt;
    if (stop > pos) {
      let text = xml.slice(pos, stop);
      if (text.includes("]]>")) fail("a stray ]]>");
      if (text.includes("&")) {
        if (!current) fail("text outside the document");
        text = decodeEntities(text);
      }
      addText(text);
      pos = stop;
      if (lt === -1) break;
    }
    pos++;
    const c = xml.charCodeAt(pos);
    if (c === 47) {  // </name>
      pos++;
      const raw = readName();
      while (isSpace(xml.charCodeAt(pos))) pos++;
      if (xml.charCodeAt(pos++) !== 62 || !current || rawTags.pop() !== raw) fail("tags that don't match");
      lastClosed = current;
      current = stack.pop();
      scope = scopes.pop();
    } else if (c === 63) {  // <?…?>
      const start = pos - 1, end = xml.indexOf("?>", ++pos);
      if (end === -1) fail("an instruction without an end");
      const target = readName();
      if (target.toLowerCase() === "xml" ? start || !DECLARATION.test(xml.slice(0, end + 2))
        : target.includes(":") || pos !== end && !isSpace(xml.charCodeAt(pos))) fail("a damaged instruction");
      pos = end + 2;
    } else if (c === 33) {
      if (xml.startsWith("!--", pos)) {
        const end = xml.indexOf("--", pos + 3);
        if (end === -1 || xml[end + 2] !== ">") fail("a damaged comment");
        pos = end + 3;
      } else if (xml.startsWith("![CDATA[", pos)) {
        const end = xml.indexOf("]]>", pos);
        if (end === -1 || !current) fail("a damaged text block");
        addText(xml.slice(pos + 8, end));
        pos = end + 3;
      } else {
        fail("document type declarations aren't read");
      }
    } else {
      openTag();
    }
  }
  if (!root || current) fail("the document ends too early");
  return root;
}
