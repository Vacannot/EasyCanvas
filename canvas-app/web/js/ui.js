"use strict";
// ui.js: The building blocks every view is made of. Use these instead of writing the markup again, so all
// pages look and behave the same: viewHead (a page's top), section, row (one thing in a list), rows, dataTable,
// disclosure (something folded away), statusBadge, loading, failed and empty.

// The top of every page: where you are, what it is, the facts about it and what you can do with it.
//   crumb: { href, text, after }; level: "h2" inside the document pane; facts and actions: lists (nulls are skipped)
function viewHead({ crumb, title, badge, facts, actions, level = "h1", sub }) {
  const some = (list) => (list || []).flat().filter(Boolean);
  return el("div", { class: "view-head" },
    crumb ? el("div", { class: "crumbs" }, el("a", { href: crumb.href }, crumb.text), crumb.after || null) : null,
    el(level, { class: "view-title" }, title, badge || null),
    sub ? el("p", { class: "muted view-sub" }, sub) : null,
    some(facts).length ? el("div", { class: "facts" }, some(facts)) : null,
    some(actions).length ? el("div", { class: "toolbar" }, some(actions)) : null);
}

function section(title, ...children) {
  return el("section", {}, title ? el("h2", {}, title) : null, ...children);
}

// One thing in a list: its name (a link when it has somewhere to go), facts under it, and something at the right.
function row({ title, href, badge, meta, right, body, cls }) {
  return el("div", { class: `row${cls ? ` ${cls}` : ""}` },
    el("div", { class: "row-main" },
      el("div", { class: "name" }, href ? el("a", { href }, title) : title, badge || null),
      meta ? el("div", { class: "meta" }, meta) : null,
      body || null),
    right ? el("div", { class: "right" }, right) : null);
}

function rows(list) { return el("div", { class: "rows" }, list); }

// heads: [text or node, "num" for a right-aligned column]; none: a table without a heading row
function dataTable(label, heads, lines, cls) {
  return scrollBox(label, el("table", { class: `data${cls ? ` ${cls}` : ""}` },
    heads ? el("thead", {}, el("tr", {}, heads.map((h) => {
      const [text, kind] = Array.isArray(h) ? h : [h, null];
      return el("th", { class: kind || null }, text);
    }))) : null,
    el("tbody", {}, lines)));
}

// Folded away until asked for. With a key it stays open or closed while you move around the app.
const unfolded = new Map();
function disclosure(title, { key, open = false, cls } = {}, ...children) {
  const isOpen = key && unfolded.has(key) ? unfolded.get(key) : open;
  const box = el("details", { class: cls || null, open: isOpen }, el("summary", {}, title), ...children);
  if (key) box.querySelector("summary").addEventListener("click", () => unfolded.set(key, !box.open));
  return box;
}

function statusBadge(status) {
  return el("span", { class: `badge s-${status}` }, STATUS_TEXT[status] || status);
}

function loading() { return el("p", { class: "muted" }, "Loading…"); }
function failed(message) { return el("p", { class: "error" }, message); }
function empty(text) { return el("p", { class: "empty" }, text); }

function plural(n, one, many) { return `${n} ${n === 1 ? one : many || `${one}s`}`; }
