import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { clean, links, parseLink, text, unquote, urljoin } from "../extension/backend/content.js";
import { escapeHTML, parseHTML, splitSpace, strip, unescapeHTML } from "../extension/backend/html.js";
import { differing, noPython, noRealData, python, seeded } from "./parity.js";

const BASE = "https://canvas.example";

/** Like the app's own resolver, simplified. */
function resolve(info, use) {
  if (info.kind === "file") return use === "image" ? `/files/${info.id}/image` : `/index.html#/file/${info.id}`;
  if (info.kind === "page" && use === "link") return `/index.html#/course/${info.course_id}/page/${info.url}`;
  return null;
}
const cleaned = (body) => clean(body, BASE, resolve);

test("dangerous things removed", () => {
  const out = cleaned('<p onclick="x()">Hi<script>alert(1)</script></p><style>p{}</style>' +
    '<a href="javascript:alert(1)">bad</a><img src="x" onerror="alert(2)">' +
    '<form action="/x"><input name="q"></form><object data="x"></object>' +
    '<svg><script>alert(3)</script></svg><a href="data:text/html,hi">data</a>');
  for (const bad of ["script", "onclick", "onerror", "javascript", "<style", "<form", "<input", "<object", "<svg",
                     "data:text"]) {
    assert.ok(!out.includes(bad), bad);
  }
  assert.ok(out.includes("<p>Hi</p>"));
});

test("tricks to get a script or a foreign attribute through", () => {
  const tricks = [
    '<a href="java\nscript:alert(1)">x</a>', '<a href="\x01javascript:alert(1)">x</a>',
    '<a href=" JaVaScRiPt:alert(1)">x</a>', '<a href="&#106;avascript:alert(1)">x</a>',
    '<a href="vbscript:x">x</a>', '<a href="blob:https://canvas.example/1">x</a>', '<a href="file:///c:/x">x</a>',
    '<img src="data:image/svg+xml;base64,PHN2Zz4=">', '<img src="data:text/html;base64,PHN2Zz4=">',
    '<img src="moz-extension://abc/x.png">', '<a href="chrome-extension://abc/index.html">x</a>',
    '<iframe src="javascript:alert(1)"></iframe>', '<iframe srcdoc="<script>1</script>"></iframe>',
    '<math><mi xlink:href="javascript:alert(1)">x</mi></math>', '<base href="https://evil.example/">',
    '<meta http-equiv="refresh" content="0;url=https://evil.example">', '<link rel="stylesheet" href="//evil.example">',
    '<p style="background:url(https://evil.example)">x</p>', '<p style="width:expression(alert(1))">x</p>',
    '<p style="position:fixed">x</p>', '<p style="width:\\75rl(x)">x</p>', '<p class="app-dialog" id="main">x</p>',
    "<scr<script>ipt>alert(1)</scr</script>ipt>", "<p/onclick=alert(1)>x", "<!--><img src=x onerror=alert(1)>-->",
    '<img data-canvas-file="/files/1/image" alt="">', '<p data-canvas-file="/files/1/image">x</p>',
  ];
  const bad = new RegExp("script|\\son\\w+=|srcdoc|evil|extension:|url\\(|expression|position|class=\"app|\\sid=|" +
    "canvas-file|blob:|file:|data:|<(base|meta|link|iframe)", "i");
  for (const t of tricks) {
    const tags = clean(t, BASE).match(/<[^>]*>/g) || [];
    for (const tag of tags) {
      assert.doesNotMatch(tag, bad, t);
    }
  }
  assert.equal(clean('<a title=\'"><b onclick=x>\' href="https://a.example/&quot;onclick=&quot;x">x</a>', BASE),
    '<a title="&quot;&gt;&lt;b onclick=x&gt;" href="https://a.example/&quot;onclick=&quot;x" target="_blank" ' +
    'rel="noopener noreferrer">x</a>', "values can't break out of their quotes");
});

test("links point into the app", () => {
  const out = cleaned('<a href="/courses/1/files/7/download?wrap=1">notes</a> ' +
    '<a href="https://canvas.example/courses/1/pages/intro">intro</a> ' +
    '<a href="/courses/1/assignments/5">task</a> <a href="https://example.org/x">site</a>');
  assert.ok(out.includes('href="/index.html#/file/7" target="_top"'));
  assert.ok(out.includes('href="/index.html#/course/1/page/intro" target="_top"'));
  assert.ok(out.includes('href="https://canvas.example/courses/1/assignments/5" target="_blank"'),
    "unknown: to Canvas");
  assert.ok(out.includes('href="https://example.org/x" target="_blank" rel="noopener noreferrer"'));
});

test("pictures and videos", () => {
  const out = cleaned('<img src="/courses/1/files/8/preview" alt="graph">' +
    '<img src="/equation_images/x%5E2" alt="x^2">' +
    '<img src="/users/3/files/9/preview" alt="other">' +
    '<img src="http://plain.example/a.png" alt="insecure">' +
    '<img src="data:image/png;base64,AAAA"><img src="https://pics.example/a.png">' +
    '<iframe src="https://play.chalmers.se/embed/1" title="Lecture 3"></iframe>');
  assert.ok(out.includes('<img data-canvas-file="/files/8/image" alt="graph" loading="lazy">'), "never in src");
  assert.ok(out.includes('src="https://canvas.example/equation_images/x%5E2"'));
  assert.ok(out.includes('data-canvas-file="/files/9/image"'));
  assert.ok(out.includes('<img src="data:image/png;base64,AAAA" loading="lazy">'));
  assert.ok(out.includes('<img src="https://pics.example/a.png" loading="lazy">'));
  assert.ok(out.includes("[insecure]"), "a picture that can't be shown keeps its description");
  assert.ok(out.includes("Lecture 3 (opens in a new tab)"));
  assert.ok(!out.includes("<iframe"));
});

test("the verifier goes to resolve() and never into the page", () => {
  const asked = [];
  const out = clean('<img src="/users/3/files/9/preview?verifier=SECRET&amp;amp;x=1">', BASE, (info, use) => {
    asked.push([info, use]);
    return "/files/9/image";
  });
  assert.deepEqual(asked, [[{ kind: "file", course_id: null, id: 9,
    source: "https://canvas.example/users/3/files/9/preview?verifier=SECRET&x=1" }, "image"]]);
  assert.ok(!out.includes("SECRET"));
});

test("styles and broken HTML", () => {
  const out = cleaned('<p style="color:red; text-align:center; background:url(x)">a<b>b<i>c</p><table><tr><td>1');
  assert.ok(out.includes('style="text-align: center"'));
  assert.ok(!out.includes("color"));
  assert.ok(!out.includes("url("));
  assert.equal(out.split("<b>").length, out.split("</b>").length);
  assert.ok(out.endsWith("</table>"));
});

test("links found", () => {
  const found = links('<a href="/courses/1/files/7">a</a><img src="/courses/1/files/8/preview">' +
    '<a href="/courses/1/pages/intro#part">b</a><a href="/courses/1/quizzes/4">c</a>' +
    '<a href="/courses/1/files?preview=9">d</a><a href="/courses/1/files/7/download">again</a>' +
    '<a href="/courses/1/modules/items/55">e</a><a href="https://example.org">f</a>', BASE);
  assert.deepEqual(found.map((f) => [f.kind, f.id || f.url, f.as]), [
    ["file", 7, "link"], ["file", 8, "image"], ["page", "intro", "link"], ["quiz", 4, "link"], ["file", 9, "link"],
    ["module_item", 55, "link"], ["url", "https://example.org", "link"]]);
});

test("equation pictures become MathML", () => {
  const img = '<p>Speed <img class="equation_image" title="v_1" ' +
    'src="https://canvas.example.edu/equation_images/v_1?scale=1" ' +
    'alt="LaTeX: v_1" data-equation-content="v_1" x-canvaslms-safe-mathml="&lt;math xmlns=&quot;' +
    'http://www.w3.org/1998/Math/MathML&quot;&gt;&lt;msub&gt;&lt;mi&gt;v&lt;/mi&gt;&lt;mn&gt;1&lt;/mn&gt;' +
    '&lt;/msub&gt;&lt;script&gt;x&lt;/script&gt;&lt;/math&gt;"> here</p>';
  assert.equal(clean(img, BASE), "<p>Speed <math><msub><mi>v</mi><mn>1</mn></msub></math> here</p>");
  assert.equal(clean('<img class="equation_image" src="javascript:x" alt="LaTeX: \\frac{a}{b} &lt; 1">', BASE),
    '<code class="latex">\\frac{a}{b} &lt; 1</code>', "no usable picture");
  assert.ok(clean('<math display="block"><mi>x</mi></math>', BASE).includes("<math"));
});

test("plain text", () => {
  assert.equal(text("<p>One <b>bold</b>!</p><p>Two</p><script>x()</script>&amp; more"), "One bold! Two & more");
  assert.equal(text(null), "");
});

test("where Python gives an error, the rest is still shown", () => {
  assert.equal(clean('<p>a<![foo bar>b <a href="http://[x">c</a>' +
    '<img src="//[" alt="d"><iframe src="//[x"></iframe></p>',
    BASE), '<p>ab <a>c</a><span class="missing-picture">[d]</span></p>');
  assert.equal(parseLink("http://canvas\u2100.example/x", BASE), null, "a name that turns into another address");
});

// ---------- long and broken texts ----------
const repeated = (part, size) => part.repeat(Math.ceil(size / part.length));
const HOSTILE = ["<!--", "<!-- --", "<![CDATA[", "<![if ", "<?", "<!x", "</", "</a ", "</a<b ", "<", "<a", "<a ", "<a/",
  "<a a ", "<a a=", '<a href="', "<a href='", "<a b='\" c=\"' ", '<a b="x" ', "<a \0", "<b></i>", "<svg>", "<script></",
  "&", "&#1", "&aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", " ", '<p style="a:b;width:1px">', "<table><tr><td>"];

test("a megabyte of broken HTML takes a moment, not minutes", (t) => {
  const texts = new Map(HOSTILE.map((part) => [part, repeated(part, 1e6)]));
  texts.set("<b>…</u>", repeated("<b>", 5e5) + repeated("</u>", 5e5));
  texts.set("<!--…>", repeated("<!--", 1e6) + ">");
  texts.set("<a =…", "<a a" + "=".repeat(1e6));
  texts.set("long address", `<a href="/${"a/../".repeat(2e5)}">x</a>`);
  let slowest = [0];
  for (const [name, body] of texts) {
    for (const read of [cleaned, text, (body) => links(body, BASE)]) {
      const from = performance.now();
      read(body);
      const ms = performance.now() - from;
      if (ms > slowest[0]) slowest = [ms, name];
      // (without its limits, the parser needs from 4 seconds to 6 minutes for these)
      assert.ok(ms < 3000, `${JSON.stringify(name)}: ${Math.round(ms)} ms`);
    }
  }
  t.diagnostic(`the slowest: ${JSON.stringify(slowest[1])}, ${Math.round(slowest[0])} ms`);
});

test("too many attributes for the browser's RegExp: text, not an error", () => {
  const out = cleaned("<b>a</b><a" + " b=1".repeat(3e6) + "><i>c</i>");
  assert.ok(out.startsWith("<b>a</b>&lt;a b=1") && out.endsWith("&gt;<i>c</i>"));
});

test("long broken texts: the same as Python", { skip: noPython }, () => {
  const inputs = HOSTILE.flatMap((part) => ["", ">", "-->", "' x=\"1\">y<b>z"].map((end) => repeated(part, 2000) + end));
  inputs.push("<b>".repeat(500) + "</u>".repeat(500) + "</b><i>x</b></i>", "<!-- a <b>x</b> <!-- b <p title='>'>y</p>",
    "<![CDATA[ <b>x</b> <![CDATA[ y", "<p a='<b>x</b> <i>y</i> <a b=\"1\">z");
  const theirs = python(PYTHON + "out = [results(t, 'https://canvas.example') for t in data]", inputs);
  inputs.forEach((input, i) => theirs[i].forEach((their, k) => {
    if (their !== "python gives an error") {
      assert.ok(isDeepStrictEqual(results(input, BASE)[k], their), `text ${i} (${input.slice(0, 20)}), result ${k}`);
    }
  }));
});

// ---------- the same as Python ----------
const HTML_CASES = [
  "", "<", "a<", "a < b", "<>", "</>", "</ >", "</ p>", "<p", "<p>", "<p ", "<p a", '<p a="', '<p a="b', "<p a=b",
    "</p",
  "<p a='1' b=2 c d = '4'>x</p>", "<a href=/courses/1/files/7>x</a>", "<a href=/x/>y</a>", "<br/><br /><hr/ >", "<p/>x",
  "<p / a=1>x", '<a href="/x"title="t">y</a>', '<a a="1"b=\'2\'c=3>', "<p a==b>x", "<p =a>x", "<p a=\"1\" a=\"2\">x",
  '<p title title="b">x', '<p title="b" title>x', "<P TITLE=x>UP</P>", "<p title='a>b'>x", '<p title="a<b">x',
  '<p "x">y', "<p 'x' title=1>y", "<p\u00a0title=1>x", "<p\x00title=1>x", "<p\x0btitle=1>x", "<p title=\u00a0x>y",
  "<!-- c -->x", "<!-- c", "<!-->x-->y", "<!--->x", "<!-- a -- >b", "<!-- a --!> b --> c", "<!doctype html>x",
    "<!DOCTYPE",
  "<!x>y", "<!>y", "<!", "<!-", "<?php x ?>y", "<?x", "<![CDATA[a<b]]>c", "<![CDATA[a", "<![CDATA", "<![",
    "<![if x]>a<![endif]>b",
  "<![endif]-->", "</p x>", "</p/>", "</1>", "</a:b>", "</p\n>", "</ p >", "x</",
  "<script>a<b</script>c", "<script>a</p></script >c", "<script>a", "<script/>a", "<SCRIPT>x</Script>y",
    "<script>x</script y>z</script>w",
  "<style>a&amp;b</style>c", "<script>x<!-- </script> -->y", "<style>x</\u017ftyle>y",
    "a<script>x</script>b<style>y</style>c",
  "&amp;&lt;&gt;&quot;&#39;&nbsp;", "&amp", "&ampx", "&am", "&", "&&amp;", "&notit;", "&notin;", "&not",
    "&aring;&Auml;&ouml", "&ouml",
  "&#229;&#xe5;&#XE5;&#229x", "&#0;&#13;&#128;&#150;&#x81;&#xD800;&#x110000;&#1;&#xFFFE;&#99999999999;", "&#;", "&#x;",
    "&#", "&#x",
  "&CounterClockwiseContourIntegral;", "&NotEqualTilde;", "&acE;x", "&lt<b>x</b>", "a & b", "a &b", "x&copy2",
    '<a title="&copy=1&amp=2">x</a>',
  "&\u{1f600}\u{1f600};", "&" + "a".repeat(40) + ";", "\u{1f600}<b>\u{1f600}</b>&aring", "\ufeffx \ufeff y",
    "a\x1c\x85b", "\u2028a\u3000b\xa0c",
  "x".repeat(40) + "&amp", "<p>" + "x".repeat(40) + "&aring b", "&" + "x".repeat(40),
  '<img src="/files/7/preview">', '<img alt="x">', "<img>", '<img src="/courses/1/pages/a" alt="p">',
    '<img src="mailto:a@b">',
  '<img src=" data:image/PNG;base64,AA ">', '<img src="data:image/svg+xml;base64,AA">',
    '<img src="DATA:image/jpg;base64,A&quot;B">',
  '<img src="/files/7?verifier=a&amp;b=1" width="10" height="20%" title="t">',
    '<img width="10px" src="https://x.example/a">',
  '<img src="http://canvas.example/files/7">', '<img src="//x.example/a.png">',
  '<a href="">x</a>', '<a href="#a">x</a>', '<a href="?a=1">x</a>', '<a href="../x">y</a>',
    '<a href="./a/../b/./c/..">y</a>',
  '<a href="/a/b;c?d#e">x</a>', '<a href=";c">x</a>', '<a href="//other.example/x">y</a>',
    '<a href="//CANVAS.example/files/3">y</a>',
  '<a href="HTTP://X.example">y</a>', '<a href="https:/a">y</a>', '<a href="https:a">y</a>',
    '<a href="mailto:a@b.example?subject=x y">y</a>',
  '<a href="tel:123">y</a>', '<a href="www.example.org/x">y</a>', '<a href=" https://a.example/å ä ">y</a>',
    '<a href="https://å.example/">y</a>',
  '<a href="/courses/1/pages/a%20b%C3%A5%ff%C3">y</a>', '<a href="/courses/1/wiki/x?a#b">y</a>',
    '<a href="/courses/1/files/?preview=9">y</a>',
  '<a href="/courses/1/files?preview=&preview=x&preview=9">y</a>', '<a href="/courses/1/files?a=1&%70review=9">y</a>',
  '<a href="/courses/1/files/folder/x">y</a>', '<a href="/groups/4/files/5">y</a>',
    '<a href="/users/4/files/5?wrap=1">y</a>',
  '<a href="/api/v1/courses/1/assignments/5" ' +
    'data-api-endpoint="https://canvas.example/api/v1/courses/1/assignments/5">y</a>',
  '<a href="/courses/1/discussion_topics/5">y</a><a href="/courses/1/modules/items/5">y</a>' +
    '<a href="/courses/01/quizzes/005">y</a>',
  '<a href="https://canvas.example:443/files/1">y</a>', '<a href="https://u@canvas.example/files/1">y</a>',
  '<a href="https://a.example/?q=1&copy=2">y</a>', '<a href="java\tscript:x">y</a>', '<a href="\x1fjavascript:x">y</a>',
  '<a title="t">y</a>', "<ol start=3 type=a reversed><li value=2>x</ol>", '<ol start="-1"><li value="123456">x',
    '<ol start=" 3 ">x',
  '<td colspan="2" rowspan=" 3" align="left" class="x">y', '<table summary="s" border="1"><tr><th scope="col">x',
    "<colgroup span=2><col span=2></colgroup>",
  '<p style="TEXT-ALIGN : Center ; width:10px;height:;color:red;margin-left:1px;margin-left">x',
    '<p style="width: URL(x)">x', '<p style="">x', "<p style>x",
  '<p style="text-align:center;width:calc(1px + 2px);max-width:@x;height:a\\b;text-indent:&lt;">x',
    '<p style="width:java\u017fcript">x',
  "<b><i>x</b>y</i>z", "</b>x", "<p><p>x</p></p></p>", "<div><span>x</div>y</span>", "<li>a<li>b", "<br></br>",
    "</br>", "<img></img>",
  "<svg><p>x</p></svg>y", "<svg/>y", "<svg><svg>x</svg>y</svg>z", "<select><option>x</select>y", "<title>x",
    "<object><p></object>x</p>",
  "<select><script>x</select></script>y</select>z", "<button><br>x</button>y", "<video src=x>a</video>b",
    "<map><area></map>c",
  "<form><label>x</label></form>", "<unknown a=1>x</unknown>", "<iframe></iframe>x", '<iframe src="/x">a</iframe>b',
    '<iframe src="/x"/>b',
  '<iframe src="https://www.youtube.com/embed/1">', '<iframe src=" https://a.example">', '<iframe src="mailto:x">',
    '<iframe src="//youtu.be/1" title="&lt;b&gt;">x</iframe>y',
  '<img class="equation_image" src="/equation_images/x" alt="LaTeX: x">',
    '<img src="/equation_images/x" alt="LaTeX:\u00a0 y" title="z">',
  '<img class="equation_image" alt="LaTeX:  x&amp;y">', '<img class="equation_image" data-equation-content="a<b">',
    '<img class="equation_image">',
  '<img class="equation_image" src="/equation_images/x" x-canvaslms-safe-mathml="&lt;math&gt;&lt;mi&gt;x">',
  '<img class="equation_image" src="/equation_images/x" x-canvaslms-safe-mathml="&lt;mathx&gt;y">',
  '<img class="equation_image" x-canvaslms-safe-mathml="&lt;math&gt;' +
    '&lt;img class=&quot;equation_image&quot; x-canvaslms-safe-mathml=&quot;&amp;lt;math&amp;gt;q&quot;&gt;">',
  "<math display=block><mo stretchy=false fence=true>x</mo><mspace width=1em><mtd columnspan=2>",
  '<details open><summary>x</summary>y</details><time datetime="2026">z</time><p lang=sv dir=ltr align=right>å',
];

/** Random broken HTML, the same in every run. */
function nonsense(count) {
  const random = seeded(20261223);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const bits = ["<", ">", "</", "/>", " ", "\n", '"', "'", "=", "&", ";", "#", "-", "--", "<!--", "-->", "<![", "]]>",
    "<!", "<?", "/",
    "p", "a", "b", "img", "script", "style", "svg", "table", "td", "iframe", "math", "br", "<p>", "</p>", "<b>",
      "</b>", "<a ", "<img ",
    "<script>", "</script>", "<style>", "</style>", "<svg>", "</svg>", "<td ", "<br/>", "<select>", "</select>",
      "CDATA[", "if]",
    "href=", "src=", "title=", "style=", "alt=", "width=", "class=equation_image", "href='/courses/1/files/2'",
      'src="/files/3?verifier=x"',
    '"https://a.example/x?a=1&amp;b=2"', "javascript:", "text-align:center;", "&amp;", "&aring", "&#229;", "&#x",
      "&nbsp;", "&notin", "å", "Ö",
    "\u{1f600}", "\xa0", "\x85", "\ufeff", "\x00", "1", "10%", "x", "word", "../", "//", "?preview=4", "[", "]", "\\"];
  return Array.from({ length: count }, () => Array.from({ length: 1 + Math.floor(random() * 14) }, () =>
    pick(bits)).join(""));
}

const PYTHON = `
import content
def resolve(info, use):
    if info["kind"] == "file":
        if use == "image" and info.get("source"):
            return "/kept/" + info["source"]
        return f"/files/{info['id']}/image" if use == "image" else f"/index.html#/file/{info['id']}"
    if info["kind"] == "page" and use == "link":
        return f"/index.html#/course/{info['course_id']}/page/{info['url']}"
def attempt(f, *a):
    try:
        return f(*a)
    except (AssertionError, ValueError):
        return "python gives an error"
def results(t, base):
    return [attempt(content.clean, t, base), attempt(content.clean, t, base, resolve), attempt(content.text, t),
      attempt(content.links, t, base)]
`;
const keepSource = (info, use) => (use === "image" && info.source ? "/kept/" + info.source : resolve(info, use));
const results = (t, base) => [clean(t, base), clean(t, base, keepSource).replaceAll(" data-canvas-file=", " src="),
  text(t), links(t, base)];

test("clean, text and links: the same as Python", { skip: noPython }, (t) => {
  const inputs = [...HTML_CASES, ...nonsense(20000)];
  const theirs = python(PYTHON + "out = [results(t, 'https://canvas.example') for t in data]", inputs);
  let errors = 0;
  inputs.forEach((input, i) => {
    const mine = results(input, BASE); // (must never throw, also where Python does)
    theirs[i].forEach((their, k) => {
      if (their === "python gives an error") errors += 1;
      else assert.deepEqual(mine[k], their, JSON.stringify(input));
    });
  });
  assert.ok(errors < inputs.length * 4 / 10, `most texts are really compared (${errors} errors)`);
  t.diagnostic(`${inputs.length} texts, 4 results each; ${errors} results skipped because Python gives an error`);
});

test("character references, addresses and white space: the same as Python", { skip: noPython }, () => {
  const urls = ["", "a", "/a", "//h", "//h/a", "?q", "#f", ";p", "a;p?q#f", "../..", "../../../x", "./", ".", "..",
    "a//b", "/a//b/../c", "a/", "a/.",
    "http://h", "http:a", "https:a", "https://h/a/../b", "mailto:x", "x:y", "1:2", "a:b/c", "?", "#", "a?b=c/../d",
      "https://", "https:///a", "\ta\n b"];
  const bases = ["https://c.example/", "https://c.example/a/b/c?q=1#f", "https://c.example/a/b/", "https://c.example",
    "https://c.example/a;p/b;p"];
  const pairs = bases.flatMap((b) => urls.map((u) => [b, u]));
  const quoted = ["%41", "%", "%4", "%zz", "%C3%A5", "%c3", "%c3å%a5", "%F0%9F%98%80", "%F0%9F%98", "%ED%A0%80",
    "%EF%BB%BFx", "a%2Fb+c", "%C3x%A5", "%E2%82"];
  const spaces = Array.from({ length: 0x3100 }, (_, i) => String.fromCharCode(i)).concat("\ufeff");
  const theirs = python(`
import html
from html.entities import html5
from urllib.parse import urljoin, unquote
out = {"named": html5, "numbered": [html.unescape(f"&#{i};") for i in data["numbers"]],
       "joined": [urljoin(b, u) for b, u in data["pairs"]], "unquoted": [unquote(q) for q in data["quoted"]],
       "spaces": [not c.strip() for c in data["spaces"]], "split": [("a" + c + "b").split() for c in data["spaces"]],
       "escaped": [html.escape(c, q) for c in data["spaces"][:128] for q in (True, False)]}`,
  { pairs, quoted, spaces, numbers: [...Array(0x3000).keys(), 0xd7ff, 0xd800, 0xdfff, 0xe000, 0xfdcf, 0xfdd0, 0xfdef,
    0xfdf0, 0xfffd,
    0xfffe, 0xffff, 0x10000, 0x1fffd, 0x1fffe, 0x1ffff, 0x10fffd, 0x10fffe, 0x10ffff, 0x110000] });
  assert.equal(Object.keys(theirs.named).length, 2231);
  for (const [name, value] of Object.entries(theirs.named)) assert.equal(unescapeHTML("&" + name), value, name);
  const numbers = [...Array(0x3000).keys(), 0xd7ff, 0xd800, 0xdfff, 0xe000, 0xfdcf, 0xfdd0, 0xfdef, 0xfdf0, 0xfffd,
    0xfffe, 0xffff,
    0x10000, 0x1fffd, 0x1fffe, 0x1ffff, 0x10fffd, 0x10fffe, 0x10ffff, 0x110000];
  assert.deepEqual(numbers.map((i) => unescapeHTML(`&#${i};`)), theirs.numbered);
  assert.deepEqual(pairs.map(([b, u]) => urljoin(b, u)), theirs.joined);
  assert.deepEqual(quoted.map(unquote), theirs.unquoted);
  assert.deepEqual(spaces.map((c) => !strip(c)), theirs.spaces);
  assert.deepEqual(spaces.map((c) => splitSpace("a" + c + "b")), theirs.split);
  assert.deepEqual(spaces.slice(0, 128).flatMap((c) => [escapeHTML(c), escapeHTML(c, false)]), theirs.escaped);
});

test("what the parser reports: the same as Python", { skip: noPython }, () => {
  const inputs = [...HTML_CASES, ...nonsense(3000)];
  const theirs = python(`
from html.parser import HTMLParser
class P(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.seen = []
    def handle_starttag(self, tag, attrs): self.seen.append(["start", tag, attrs])
    def handle_startendtag(self, tag, attrs): self.seen.append(["startend", tag, attrs])
    def handle_endtag(self, tag): self.seen.append(["end", tag])
    def handle_data(self, data): self.seen.append(["data", data])
def read(t):
    p = P()
    try:
        p.feed(t); p.close()
    except AssertionError:
        return None
    return p.seen
out = [read(t) for t in data]`, inputs);
  inputs.forEach((input, i) => {
    if (theirs[i] === null) return;
    const seen = [];
    parseHTML(input, { start: (t, a) => seen.push(["start", t, a]), startend: (t, a) => seen.push(["startend", t, a]),
                       end: (t) => seen.push(["end", t]), data: (d) => seen.push(["data", d]) });
    assert.deepEqual(seen, theirs[i], JSON.stringify(input));
  });
});

test("every real text: the same as Python", { skip: noRealData }, (t) => {
  // Private: only counts and ids may be shown.
  const real = python(PYTHON + `
db = real_db()
row = db.execute("SELECT html_url FROM courses WHERE html_url LIKE 'https://%/courses/%' LIMIT 1").fetchone()
base = row[0].split("/courses/")[0]
sources = {
  "task": "SELECT id, json_extract(raw, '$.description') FROM tasks", "page": "SELECT rowid, body FROM pages",
  "announcement": "SELECT id, message FROM announcements", "discussion": "SELECT id, message FROM discussions",
  "syllabus": "SELECT course_id, syllabus FROM course_info", "quiz": "SELECT id, description FROM quizzes",
}
texts = [(f"{kind} {i}", body) for kind, sql in sources.items() for i, body in db.execute(sql) if body]
def replies(entries):
    for e in entries or []:
        if e.get("message"):
            yield e["message"]
        yield from replies(e.get("replies"))
for i, view in db.execute("SELECT id, view FROM discussions WHERE view != ''"):
    v = json.loads(view)
    texts += [(f"reply in discussion {i}", m) for m in replies(v.get("view") if isinstance(v, dict) else v)]
out = {"base": base, "texts": texts, "results": [results(b, base) for _, b in texts]}`);
  const labels = real.texts.map(([label]) => label);
  const mine = real.texts.map(([, body]) => results(body, real.base));
  assert.ok(real.texts.length > 0);
  ["clean without resolve", "clean with resolve", "text", "links"].forEach((what, k) => {
    assert.ok(real.results.every((r) => r[k] !== "python gives an error"), what);
    assert.deepEqual(differing(mine.map((m) => m[k]), real.results.map((r) => r[k]), labels), [], what);
  });
  t.diagnostic(`${labels.length} real texts, 4 results each: no differences`);
});
