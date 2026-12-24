// background.js: the toolbar button. It shows the app's tab, or opens one. Nothing else runs in the background: the app
// syncs only while its tab is open.
const ext = globalThis.browser ?? globalThis.chrome;

async function openApp() {
  const page = ext.runtime.getURL("index.html");
  // only the app's own tabs have an address the extension may see, so no "tabs" permission is needed
  const [tab] = await ext.tabs.query({ url: `${page}*` });
  if (!tab) { await ext.tabs.create({ url: page }); return; }
  await ext.tabs.update(tab.id, { active: true });
  await ext.windows?.update(tab.windowId, { focused: true }); // Firefox for Android has no windows
}

ext.action.onClicked.addListener(openApp);
ext.runtime.onInstalled.addListener(({ reason }) => { if (reason === "install") openApp(); });
