"use strict";
// theme.js: applies the saved light/dark choice before the page is drawn, so it doesn't flash. Loaded in
// <head>, unlike the other scripts. "System" (nothing saved) follows the computer's setting.
function savedTheme() {
  try { return localStorage.getItem("theme") || "system"; } catch (e) { return "system"; }
}
function applyTheme(theme) {
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
}
applyTheme(savedTheme());
