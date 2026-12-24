"use strict";
// appearance.js: Settings > Appearance: light or dark, the ready-made colour themes, and a colour picker for every
// colour in the app. Changes show at once. The colours and how they're saved are in theme.js.

// How well one colour can be read on another: 1 (not at all) to 21 (black on white); 4.5 is the usual minimum.
function contrast(a, b) {
  const light = (hex) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// [text colour, what's behind it]; page.test.js checks the ready-made themes against the same list
const READABLE = [["text", "bg"], ["text", "panel"], ["text", "rail"], ["text", "raise"], ["text", "field"], ["muted", "bg"], ["muted", "panel"],
                  ["muted", "rail"], ["muted", "raise"], ["accent", "bg"], ["accent", "panel"], ["accent", "raise"], ["on-fill", "fill"],
                  ["red", "bg"], ["red", "panel"], ["green", "bg"], ["blue", "bg"], ["amber", "bg"]];
const MIN_CONTRAST = 4.5;

function appearance() {
  const box = section("Appearance");
  const draw = () => {
    fill(box, el("h2", {}, "Appearance"), lookChoice(draw), themeChoice(draw), colourEditor(draw));
    stayReadable(box);
  };
  draw();
  systemDark.addEventListener("change", function changed() {  // the computer switched to its other look
    if (box.isConnected) draw(); else systemDark.removeEventListener("change", changed);
  });
  return box;
}

const hardToRead = (c) => READABLE.filter(([a, b]) => contrast(c[a], c[b]) < MIN_CONTRAST);

// With colours that are hard to read, this section keeps the theme's own ones, so you can always find your way back.
function stayReadable(box) {
  const look = lookNow(), safe = hardToRead(coloursFor(look)).length > 0;
  box.classList.toggle("theme-colours", safe);
  for (const [name, value] of Object.entries(presetColours(colours.preset, look))) {
    if (safe) box.style.setProperty(`--${name}`, value); else box.style.removeProperty(`--${name}`);
  }
}

function lookChoice(draw) {
  return el("p", {}, el("label", { for: "theme" }, "Light or dark: "),
    el("select", { id: "theme", onchange: (e) => { saveTheme(e.target.value); draw(); document.getElementById("theme").focus(); } },
      [["system", "Same as this computer"], ["light", "Light"], ["dark", "Dark"]].map(([value, text]) =>
        el("option", { value, selected: savedTheme() === value }, text))));
}

const ownChanges = () => Object.keys(colours.light).length + Object.keys(colours.dark).length;

function themeChoice(draw) {
  const look = lookNow();
  const pick = async (id) => {
    const n = ownChanges();
    if (n && !await ask(`Use this theme instead of your own colours?\n\nThe ${plural(n, "colour")} you changed yourself will be replaced.`,
                        { ok: "Use the theme" })) return;
    saveColours({ preset: id, light: {}, dark: {} });
    draw();
    document.querySelector(".theme-card[aria-pressed=true]")?.focus();
  };
  return [
    el("h3", {}, "Colour theme"),
    el("div", { class: "theme-cards", role: "group", "aria-label": "Colour theme" }, Object.entries(PRESETS).map(([id, p]) => {
      const c = presetColours(id, look), on = id === colours.preset;
      const part = (colour, ...inside) => el("span", { style: `background:${colour}` }, inside);
      const bar = (colour) => el("i", { style: `background:${colour}` });
      return el("button", { type: "button", class: "theme-card", "aria-pressed": String(on), onclick: () => pick(id) },
        el("span", { class: "theme-preview", "aria-hidden": "true" },
          part(c.rail, bar(c.text), bar(c.muted)), part(c.panel, bar(c.text), bar(c.accent), bar(c.muted)),
          part(c.bg, bar(c.text), bar(c.muted), bar(c.fill))),
        el("span", { class: "theme-name" }, p.label, on && ownChanges() ? " (changed)" : ""));
    })),
  ];
}

function colourEditor(draw) {
  const look = lookNow();
  const labels = Object.fromEntries(COLOURS.flatMap(([, list]) => list));
  const warning = el("p", { class: "colour-warning", role: "status" });
  const check = () => {
    const bad = hardToRead(coloursFor(look));
    warning.textContent = !bad.length ? ""
      : `Hard to read: ${bad.slice(0, 3).map(([a, b]) => `“${labels[a]}” on “${labels[b]}”`).join(", ")}${bad.length > 3 ? ` and ${bad.length - 3} more` : ""}.`;
  };
  const set = (name, value) => {
    const mine = { ...colours[look] };
    if (value && value !== presetColours(colours.preset, look)[name]) mine[name] = value; else delete mine[name];
    saveColours({ ...colours, [look]: mine });
    check();
    const box = warning.closest("section");
    stayReadable(box);
    box.querySelector(".theme-card[aria-pressed=true] .theme-name").textContent = PRESETS[colours.preset].label + (ownChanges() ? " (changed)" : "");
  };
  const all = button("Undo all my colours", async () => {
    if (!await ask(`Undo all your own colours?\n\nThe theme “${PRESETS[colours.preset].label}” goes back to how it came, in both the light and the dark look.`,
                   { ok: "Undo them" })) return;
    saveColours({ preset: colours.preset, light: {}, dark: {} });
    draw();
  });
  const colourRow = ([name, label]) => {
    const id = `colour-${name}`;
    const input = el("input", { type: "color", id });
    const code = el("code", {});
    const undo = button("Undo", () => { set(name, null); show(); input.focus(); }, "link");
    undo.setAttribute("aria-label", `Undo your change of “${label}”`);
    const show = () => {
      input.value = code.textContent = coloursFor(look)[name];
      undo.hidden = !(name in colours[look]);
      all.disabled = !ownChanges();
    };
    input.addEventListener("input", () => { set(name, input.value); show(); });
    show();
    return el("div", { class: "colour-row" }, input, el("label", { for: id }, label), code, undo);
  };
  check();
  return disclosure("Change single colours", { key: "colours" },
    el("p", { class: "muted" }, `You're changing the ${look} look. The ${look === "dark" ? "light" : "dark"} look has its own colours: `,
      "choose it above to change those. Changes show at once and are kept in this browser."),
    warning,
    el("div", { class: "colour-groups" }, COLOURS.map(([title, list]) =>
      el("fieldset", { class: "colour-group" }, el("legend", {}, title), list.map(colourRow)))),
    el("div", { class: "toolbar" }, all));
}
