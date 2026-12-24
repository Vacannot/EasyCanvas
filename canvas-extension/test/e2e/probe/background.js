// Chrome runs this as a service worker, Firefox as an event page. It notes which, and opens the page on a click.
const kind = typeof ServiceWorkerGlobalScope !== "undefined" && self instanceof ServiceWorkerGlobalScope
  ? "service worker" : "event page";
chrome.storage.local.set({background: kind});
chrome.action.onClicked.addListener(() => chrome.tabs.create({url: chrome.runtime.getURL("index.html#clicked")}));
