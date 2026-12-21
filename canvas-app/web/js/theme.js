"use strict";
// theme.js: the look: light or dark, the ready-made colour themes, and the user's own colours. Loaded in <head>,
// unlike the other scripts, so the saved look is there before the page is drawn. The page to change it is in
// appearance.js. Everything is kept in this browser (localStorage), none of it on the server.

// Every colour in the app: [variable in tokens.css, what it's called in Settings]. Nothing in style.css or
// content.css has a colour of its own.
const COLOURS = [
  ["Surfaces", [["rail", "Menu"], ["panel", "Task list and documents"], ["bg", "Page"], ["raise", "Selected and pointed at"],
                ["field", "Text boxes"], ["line", "Lines and borders"], ["paper", "Behind PDFs and formulas"],
                ["shade", "Shadows and behind pop-ups"]]],
  ["Text", [["text", "Text"], ["muted", "Less important text"], ["accent", "Links and what's due soon"]]],
  ["Main buttons", [["fill", "Button"], ["on-fill", "Text on the button"]]],
  ["Status", [["red", "Overdue, missing and errors"], ["green", "Graded and right"], ["blue", "Handed in"],
              ["amber", "Updated and partly right"]]],
];
const COLOUR_NAMES = COLOURS.flatMap(([, list]) => list.map(([name]) => name));

// The ready-made themes. "workbench" is the one in tokens.css (a test keeps them the same); the others say only
// what differs from it. Must stay plain JSON: test_app.py reads it and checks that the text is readable.
const PRESETS = {
  "workbench": {
    "label": "Workbench",
    "light": { "rail": "#e4e7ec", "panel": "#f1f3f6", "bg": "#ffffff", "raise": "#d5dce7", "field": "#ffffff", "line": "#d3d9e2",
               "paper": "#ffffff", "shade": "#1c2027", "text": "#1c2027", "muted": "#4f5866", "accent": "#7d4e00",
               "fill": "#f0b95a", "on-fill": "#1a1406", "red": "#a8300f", "green": "#1b6b41", "blue": "#28588f", "amber": "#7d4e00" },
    "dark": { "rail": "#14171c", "panel": "#1b1f26", "bg": "#22272f", "raise": "#343b47", "field": "#14171c", "line": "#3a414d",
              "paper": "#ffffff", "shade": "#000000", "text": "#e8eaee", "muted": "#a9b1be", "accent": "#f0b95a",
              "fill": "#f0b95a", "on-fill": "#1a1406", "red": "#ff9c85", "green": "#7fd1a0", "blue": "#8fbcf2", "amber": "#f0b95a" }
  },
  "ocean": {
    "label": "Ocean",
    "light": { "rail": "#dfe8f0", "panel": "#eef3f8", "raise": "#cddceb", "line": "#cbd7e3", "text": "#14212e", "muted": "#465768",
               "accent": "#0b5a8a", "fill": "#0b5a8a", "on-fill": "#ffffff" },
    "dark": { "rail": "#0e1722", "panel": "#14202e", "bg": "#1a2838", "raise": "#2a3d52", "field": "#0e1722", "line": "#33475c",
              "text": "#e4edf5", "muted": "#a5b6c7", "accent": "#7cc4f5", "fill": "#7cc4f5", "on-fill": "#06202f" }
  },
  "forest": {
    "label": "Forest",
    "light": { "rail": "#e0e9e3", "panel": "#eff4f0", "raise": "#cfe0d5", "line": "#cbd8cf", "text": "#16211c", "muted": "#47574e",
               "accent": "#0f6242", "fill": "#0f6b4f", "on-fill": "#ffffff" },
    "dark": { "rail": "#101814", "panel": "#16211b", "bg": "#1c2a23", "raise": "#2c4035", "field": "#101814", "line": "#35493e",
              "text": "#e4eee8", "muted": "#a5b8ad", "accent": "#86d6a9", "fill": "#86d6a9", "on-fill": "#06251a" }
  },
  "plum": {
    "label": "Plum",
    "light": { "rail": "#eae3ee", "panel": "#f4f0f6", "raise": "#dfd2e6", "line": "#dacfe0", "text": "#241a2b", "muted": "#5b4d64",
               "accent": "#7a2e8c", "fill": "#7a2e8c", "on-fill": "#ffffff" },
    "dark": { "rail": "#1a131e", "panel": "#221a28", "bg": "#2b2132", "raise": "#43344d", "field": "#1a131e", "line": "#4b3c55",
              "text": "#efe7f2", "muted": "#baabc2", "accent": "#dfa3f0", "fill": "#dfa3f0", "on-fill": "#2a0f33" }
  },
  "sepia": {
    "label": "Sepia",
    "light": { "rail": "#e8dfcc", "panel": "#f3ecdc", "bg": "#fbf6ea", "raise": "#ddd0b5", "field": "#fffdf7", "line": "#d8ccb2",
               "text": "#2e261a", "muted": "#5b4e37", "accent": "#7a4310", "fill": "#8a4b12", "on-fill": "#ffffff" },
    "dark": { "rail": "#1b1610", "panel": "#241d15", "bg": "#2d251b", "raise": "#463a2b", "field": "#1b1610", "line": "#4d4030",
              "text": "#f0e6d4", "muted": "#bfae92", "accent": "#eab676", "fill": "#eab676", "on-fill": "#2b1a06" }
  },
  "contrast": {
    "label": "High contrast",
    "light": { "rail": "#e6e6e6", "panel": "#f2f2f2", "raise": "#ffe98a", "line": "#000000", "text": "#000000", "muted": "#262626",
               "accent": "#0000c8", "fill": "#000000", "on-fill": "#ffffff", "red": "#9b0000", "green": "#00501e", "blue": "#003a8c",
               "amber": "#5c3a00" },
    "dark": { "rail": "#262626", "panel": "#1a1a1a", "bg": "#000000", "raise": "#4a4300", "field": "#000000", "line": "#ffffff",
              "text": "#ffffff", "muted": "#e0e0e0", "accent": "#ffe600", "fill": "#ffe600", "on-fill": "#000000", "red": "#ff9a9a",
              "green": "#7dffa8", "blue": "#9cc8ff", "amber": "#ffe600" }
  }
};

// ---------- light or dark ----------
function savedTheme() {
  try { return localStorage.getItem("theme") || "system"; } catch (e) { return "system"; }
}

const systemDark = matchMedia("(prefers-color-scheme: dark)");
// the look on screen now: "light" or "dark"
function lookNow() { return document.documentElement.dataset.theme || (systemDark.matches ? "dark" : "light"); }

// ---------- colours ----------
// { preset, light: { name: "#rrggbb" }, dark: {...} }: the theme, and the user's own changes to each look.
// Anything that isn't a colour is dropped, so nothing else can get into the style sheet.
function savedColours() {
  let raw = {};
  try { raw = JSON.parse(localStorage.getItem("colours")) || {}; } catch (e) { /* private window, or not ours */ }
  const clean = (o) => Object.fromEntries(Object.entries(o && typeof o === "object" ? o : {})
    .filter(([k, v]) => COLOUR_NAMES.includes(k) && /^#[0-9a-f]{6}$/i.test(v)));
  return { preset: Object.keys(PRESETS).includes(raw.preset) ? raw.preset : "workbench", light: clean(raw.light), dark: clean(raw.dark) };
}

let colours = savedColours();

function presetColours(preset, look) { return { ...PRESETS.workbench[look], ...PRESETS[preset][look] }; }
function coloursFor(look) { return { ...presetColours(colours.preset, look), ...colours[look] }; }

// The same three rules as tokens.css, with the chosen colours; empty when they are the ones in tokens.css.
function coloursCss() {
  if (colours.preset === "workbench" && !Object.keys(colours.light).length && !Object.keys(colours.dark).length) return "";
  const vars = (look) => Object.entries(coloursFor(look)).map(([k, v]) => `--${k}:${v}`).join(";");
  return `:root{${vars("light")}}@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){${vars("dark")}}}` +
    `:root[data-theme="dark"]{${vars("dark")}}`;
}

// What a Canvas text frame needs in its <html> and <head> to look like the page (contentFrame in core.js)
function frameLook() {
  const theme = document.documentElement.dataset.theme;
  return { attr: theme ? ` data-theme="${theme}"` : "", style: `<style id="colours">${coloursCss()}</style>` };
}

// Puts the look on the page and on the Canvas text already shown, without drawing anything again.
function showLook() {
  const theme = savedTheme(), css = coloursCss();
  const frames = [...document.querySelectorAll("iframe.content")].map((f) => f.contentDocument);
  for (const doc of [document, ...frames]) {
    if (!doc?.head) continue;
    if (theme === "light" || theme === "dark") doc.documentElement.dataset.theme = theme;
    else delete doc.documentElement.dataset.theme;
    let style = doc.getElementById("colours");
    if (!style) {
      style = doc.createElement("style");
      style.id = "colours";
      doc.head.append(style);
    }
    if (style.textContent !== css) style.textContent = css;
  }
}

function saveTheme(theme) {
  try { if (theme === "system") localStorage.removeItem("theme"); else localStorage.setItem("theme", theme); } catch (e) { /* private window */ }
  showLook();
}

function saveColours(next) {
  colours = next;
  try { localStorage.setItem("colours", JSON.stringify(colours)); } catch (e) { /* private window: until it's closed */ }
  showLook();
}

showLook();
addEventListener("storage", (e) => {  // changed in another window of the app
  if (e.key === "theme" || e.key === "colours") { colours = savedColours(); showLook(); }
});
