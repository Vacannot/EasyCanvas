# EasyCanvas, the browser extension

A fast study view of your Canvas courses, in a normal browser tab: what's due, the files and pages each task needs, search,
grades, quizzes and hand-ins. For Firefox (the main target), Chrome and Edge.

- **No token, no Python, nothing to install besides the extension.** It uses the Canvas login your browser already has.
- **Everything stays in your browser**, on your computer. There is no EasyCanvas server. AI is optional and off until you
  set it up.
- It only reads from Canvas, except when you ask it to join or leave a group, take a quiz or hand something in. It asks first.

It isn't in the browsers' add-on stores yet, so for now it's loaded from this folder.

## Try it

**Firefox:** open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on…** and pick
`extension/manifest.json`. Firefox removes a temporary add-on when it closes, so load it again next time. Your data should
still be there, as the extension always has the same id, but that isn't promised for temporary add-ons.

**Chrome or Edge:** open `chrome://extensions` (`edge://extensions`), switch on **Developer mode**, choose **Load
unpacked** and pick the `extension` folder. It stays until you remove it.

The app opens in a tab. Press **Connect**. If you aren't signed in to Canvas it gives you a link to sign in; come back
afterwards. The first sync of all your courses takes a few minutes. After that, the toolbar button opens the app.

**Used the Python app?** There: Settings → *Export for the extension*. Here: Settings → *Choose the export file*. That
brings over your course names, hidden tasks, required / optional choices, quiz answers and downloaded files.

## Good to know

- Your data is stored with the extension. Removing the extension, or Settings → *Forget my data*, deletes it for good.
- Downloaded files are kept inside the browser. *Show in folder* saves a copy in `Downloads/EasyCanvas/<course>`.
- Canvas signs you out about once a day. What's stored stays readable; press *Sign in to Canvas* to go on.
- The app syncs when you open it and when you press Sync, and only while its tab is open.
- A link in a PDF opens in a new tab when you hold Ctrl (⌘ on a Mac) and click it. After an ordinary click, Chrome and Edge ask
  whether to leave the app (choose *Cancel* to stay); in Firefox nothing happens.
- Not supported: Firefox's first-party isolation (`privacy.firstparty.isolate` in `about:config`, off unless you switched it
  on). With it the app can't see your Canvas login, so it keeps saying you're not signed in. Firefox for Android: not tried yet.
- What the Python app can do and this can't: use Claude Code, Codex or agy as the AI (an extension can't start programs),
  and put deleted downloads in the Recycle Bin.

## For developers

No packages and no build step: `extension/` is what the browser loads. [DESIGN.md](DESIGN.md) explains how it works.

```
node --test test/                 offline tests (with Python installed they also compare with canvas-app)
node test/e2e/app.mjs             the whole app in real Firefox and Chrome, against a fake Canvas on this computer
node test/e2e/app.mjs firefox --only quiz --shots some/folder
node tools/icons.mjs              draws the icons again
```

The browser tests start your installed browsers with a throwaway profile. They refuse to start Firefox while it has an update
waiting, because starting it would install that update.
