# EasyCanvas as a browser extension: design

The study app without Python and without tokens: one extension folder for **Firefox (main target)** and
**Chrome/Edge**. It uses the Canvas login the browser already has. Everything stays in the browser on the
student's computer; there is no server of ours. `canvas-app/` (Python) is the reference for behaviour: each
backend module here is a port of the Python file with the same name, and tests compare the two.

## Rules

- **Plain JavaScript. No packages, no build step, no bundled libraries.** `extension/` can be loaded as it is.
- Everything in the root `AGENTS.md` under "Rules and decisions" still holds (tasks, sync only at start and on
  Sync, files never fetched in bulk, downloads never overwritten, read-only except groups / quizzes / hand-ins with
  a confirmation, AI optional and opt-in per course). One rule is replaced: there is no token any more.
- The csrf value, file verifiers, quiz validation tokens and AI keys never reach the page, logs or error texts.
- User-facing text: plain English, the same wording as the Python app unless it's about tokens, Python, the data
  folder or the Recycle Bin.
- Comments say why, briefly, in the style of the existing code. Lines up to 120 characters.

## Layout

```
canvas-extension/
  DESIGN.md  README.md  package.json ("type": "module", no dependencies)
  extension/            what the browser loads
    manifest.json       one manifest (v3) for both browsers
    background.js       toolbar button -> opens or focuses the app's tab. Nothing else runs in the background.
    index.html  tokens.css  style.css  content.css
    js/                 the page: classic scripts, copied from canvas-app/web/js and adapted
    backend/            ES modules, no DOM (they run in Node for the tests, and in the page)
  test/                 node --test (offline), plus browser tests that drive real Firefox and Chrome
```

## How it runs

- The page (`index.html`) loads `backend/main.js` as a module. The page's `api(path, options)` calls
  `backend.request(method, path, body)` in place of HTTP; paths, bodies and answers are the Python app's `/api/...`.
- **Several tabs:** one tab is the leader (Web Lock `easycanvas-backend`) and has the backend; the others send
  their requests to it over a BroadcastChannel. When the leader closes, the next tab takes over.
- **Storage:** IndexedDB. All rows are read into memory at start (about 6 MB for 26 courses) and queries run on
  plain objects. File bytes stay in IndexedDB as Blobs and are read only when needed.
- **Text of PDFs and Office files** is read in a Worker (`backend/textworker.js`), so the page never freezes.

## Data model (names are the Python app's)

Row field names are **exactly the SQLite column names** (snake_case), with the same values (0/1 for flags, ISO
strings, seconds as numbers), with one difference: columns that hold JSON text in SQLite hold the **value itself**:
`tasks.raw`, `tasks.hand_in`, `submissions.raw`, `courses.raw`, `quizzes.results`, `groups.members`, `people.roles`,
`course_sync.notes`, `downloads.old_copies`, `changes.info`, `zip_contents.names`, `quiz_reviews.review`.
`discussions.view` is the thread object, `""` if Canvas won't show it, or null if not fetched.
`downloads.path` and `old_copies` hold blob keys: `file:<id>`, and `file:<id>:2`, `:3` … for newer versions (the old copy
keeps the key it had, so nothing is ever moved or overwritten). old_copies entries are `{key, name, size, fetched_at}`. `images.path` is `image:<id>`.

## Module contracts

JavaScript names are the Python names in camelCase, same argument order, `None` -> `null`. Classes keep their
names. Pure modules are synchronous. Anything that touches the network or stored bytes is async.

### Errors: `errors.js`
`CanvasError(status, url, detail="")` (`.status`, `.url`; message `HTTP <status> for <url>: <detail>`),
`SignInError`, `SetupError`, `FileError`, `GroupError`, `QuizError`, `HandInError`, `AIError(message, status=null)`,
`OfficeError`, `PDFError`, `ZipNamesError`, `AIFilesError`, `AIObligationError`, `StoreError` (the browser can't save or read: its text is
shown as it is, and it ends a sync). All extend `Error`, set `.name`.

### Pure text and rules
- `html.js`: `parseHTML(text, handler)`, a port of what Python's `html.parser.HTMLParser(convert_charrefs=True)`
  reports, in order: `handler.start(tag, attrs)`, `handler.startend(tag, attrs)`, `handler.end(tag)`,
  `handler.data(text)`; attrs is an array of `[name, value|null]`. Also `escapeHTML(s, quote=true)`, `unescapeHTML(s)`.
- `content.js`: `parseLink`, `links`, `clean(body, baseUrl, resolve)`, `text(body)`.
- `rows.js`: every function of `rows.py` (`courseRow`, `courseTotal`, `isFinished`, `isTask`, `kind`, `status`, `taskRow`,
  `moduleRows`, `pageRow`, `submissionRow`, `linkRows`, `fileRow`, `quizRow`, `groupRows`, `discussionRow`,
  `announcementRow`) and its constants; `when(text)` -> ms since 1970 or null. `now` arguments are ms.
- `obligation.js`: `LABELS`, `guess`, `decide`. `relevance.js`: `MAIN`, `suggest(task, graph, wide=false)`, `tokens` …

### Bytes (all take/return `Uint8Array`)
- `inflate.js`: `inflate(bytes, {zlib=true, maxOutput})` -> Uint8Array. Synchronous, tolerant like
  `zlib.decompressobj()`: a cut-off or damaged stream gives what could be read (`{strict:true}` throws instead).
- `zip.js`: `openZip(bytes)` -> `{entries: [{index, name, size, compressed_size, method, encrypted, is_dir}], read(index, maxBytes)}`.
- `xml.js`: `parseXML(text)` -> element tree: `{tag: "{namespace}local", attrs: {"{ns}name"|"name": value}, text, tail,
  children}` with `iter(tag)`, `find(path)`, `findall(path)` as far as office.js needs them (ElementTree's behaviour).
  No DTDs, no entities beyond the five standard ones and numeric ones; depth and size limits.
- `office.js`: `render(bytes, name)`, `zipEntries(bytes)`, `zipRead(bytes, index)` -> `[name, bytes]`.
- `pdftext.js`: `text(bytes, limit)`. `zipnames.js`: `peek(readRange, size)` (async; `readRange(start, length)` ->
  `{data, total}`), `local(bytes)`, `summary(names, limit=300)`.
- `filetext.js`: `readable(name)`, `kind(name)`, `extract(bytes, name, limit)` (sync, used in the worker), and
  `text(bytes, name, limit=4000)` (async: through the worker where there is one, else directly).
- `textworker.js`: a module worker around `filetext.extract`, `office.render`, `office.zipEntries`, `office.zipRead`.
  `textclient.js` is its client with the same functions, async, falling back to direct calls in Node.

### Storage: `store.js`
```
class MemoryStore / class IdbStore (same interface):
  async open()                       async loadAll() -> {table: [[key, value], ...]}
  async commit(ops)                  ops: [{op: "put"|"delete", table, key, value}], all or nothing
  async getBlob(key) -> Blob|null    async putBlob(key, blob)   async deleteBlob(key)   async blobKeys()
  async clear()                      removes everything
```
Tables: `courses` (key id), `coursedata` (key course_id; value `{<COURSE_TABLES name>: [rows]}`: one record per
course, so a sync replaces a course in one write), and one table each, keyed by their SQLite primary key (joined with
`|` when it has several parts), for `course_sync people quiz_reviews ai_answers ai_links zip_contents downloads images
hidden course_nicknames file_search changes task_obligation ai_obligation state`. `people` is one record per course
(`{course_id, rows, fetched_at}`). `file_search` is `{file_id, version, body}`.

### Cache: `cache.js`
`Cache.open(store)` (async) loads everything. The methods of Python's `Cache` in camelCase. **Reads are synchronous and
return fresh copies** (changing them doesn't change the cache; nested raw JSON may be shared and must be treated as
read-only). **Writes are async**: they save first, then update memory, so a failed write leaves the earlier state.
`replaceCourseData(courseId, data, version)` writes the new course record, its `course_sync` and the found changes in one
commit. Differences from Python: no `connect()`; `announcement(id)` returns the row; `isUpdated(f, dl)` and
`downloadVersion(dl)` are exported functions; `clear()` empties everything (Forget my data); `setState/getState`.
Lookups by id (task, file, page, quiz, discussion, module item) use Maps, not scans.
`search.js` holds the index: `new SearchIndex()`, `setCourse(courseId, docs)`, `removeCourse`, `setFile(fileId, body)`,
`removeFile`, `query(text, {courseId, limit})`: every typed word must match the start of a word (accents folded like
FTS5's `remove_diacritics 2`), ranked title 10, place 3, body 1 (bm25-like), with `\x02`/`\x03` marks and snippets as the
Python app returns them. Building it must not slow down the start: index lazily, per course, on the first search.
`changes.js`: `detect(old, data, lastSync)`, `record(...)` as pure functions the cache uses, `unseen`, `markSeen`,
`countSince`, `summary`, `afterSync`, and its routes.

### Canvas: `canvas.js`
```
new Canvas(baseUrl, {fetch, csrf, sleep, timeout=60000})
  .base  .host  url(path)
  async get(path, params)  async getAll(path, params)
  async send(method, path, data, jsonBody)      changes: once, never retried
  async uploadFile(uploadUrl, params, filename, blob, contentType) -> {status, location, answer}
  async readRange(url, start, length) -> {data: Uint8Array, total}
  async download(url, onProgress, {max}) -> Blob        more than max bytes: a CanvasError with .tooBig
```
Same behaviour as `canvas_api.Canvas` (retries, waits, `while(1);`, paging, signed-out detection, clean addresses in
errors), except:
- The browser's login is used: `credentials: "include"` to the Canvas host only through `get/getAll/send/download/readRange`.
- `send` adds `X-CSRF-Token: await csrf()` (the decoded `_csrf_token` cookie). No cookie -> `SignInError`.
- Redirects are followed by the browser. An answer whose final address is on the Canvas host under `/login`, or on another
  site's login page (HTML in place of JSON), is a `SignInError`.
- `uploadFile` uses `credentials: "omit"`, https only (plain http only for localhost and 127.0.0.1, for the tests).
  `location` is the `Location` header, or the final address if the browser followed a redirect: that request had no login,
  so it ends as a 401 and must not count as a failed upload. `HandIn` confirms `location` with `get` (which has the login),
  only when it's on the Canvas host.
- Array parameters repeat (`include[]=a&include[]=b`), as `urlencode(doseq=True)` does.

### Services (constructed once by `main.js`, on one `app` object)
`sync.js` `Syncer(cache, makeApi, baseUrl)`; `files.js` `Files(cache, makeApi, store, textClient)`; `groups.js`; `quizzes.js`;
`handin.js` `HandIn(cache, makeApi)` (picked files are kept as Blobs in memory); `ai.js`; `ai_files.js` `Placer`;
`ai_obligation.js` `Classifier`; `filesearch.js` `FileIndex`.
`Files` differences: bytes go to the store; `localBlob(fileId)` / `oldCopies`; `picture(fileId, courseId)` -> Blob or null;
`savedCopy(fileId)` is what "Show in folder" needs (`{blob, name, course}`; the page saves it with the downloads API and
then shows it). `delete` removes the bytes for good (`trashed: false`).
AI settings live in the cache state: `ai_config` (what `data/ai.json` had) and `ai_keys` (`{host: key}`), never returned to
the page. Command-line tools are gone: an extension can't start programs. `PROVIDERS` has no `cli` entries.
AI requests send `anthropic-dangerous-direct-browser-access: true` to Anthropic, and use `credentials: "omit"`.

### Routes
`app.js`: `class App` with `GET`/`POST` maps `{path: async (app, query /* URLSearchParams */, body) => [status, object]}`
and `async request(method, path, body)` -> `{status, body}`. Other modules export their own `GET`/`POST` maps
(`changes`, `ai`, `ai_files`, `ai_obligation`). An exception that isn't handled becomes a 500 with
`<ErrorName>: <message>`. Gone: `/api/setup` with a token (now `{base_url}`: checks the login), `/api/quit`,
`/api/update*`, `/api/reveal`. New: `/api/import` (data from the Python app).
Bytes for the page: `app.fileBlob("/files/<id>/view" | "/files/<id>/image?course=" | "/files/<id>/zip/<n>" | "/files/<id>/old/<n>")` -> Blob with a
safe type (text and unknown kinds are `text/plain` / `application/octet-stream`, never HTML or SVG outside `<img>`).

### Links in cleaned HTML
Links to the app's own views are `/index.html#/task/1` (Python: `/#/task/1`); pictures from Canvas files are
`<img data-canvas-file="/files/7/image?course=1">`, which the page fills in with a blob address.

## What real browsers do (test/e2e/probe.mjs, Firefox 162 and Chrome 159, 2026-12-23)

- The login cookie goes along with an extension page's requests, whatever its SameSite. `_csrf_token` can be read.
- A redirect to a host missing from `host_permissions` fails with a bare TypeError, so Canvas's file hosts are listed there.
- `response.url` after a download is the file host's address (it can hold a signature): never show or log it.
- Changes carry `Origin: moz-extension://…` / `chrome-extension://…`. Canvas's source doesn't check it, but **no change has been
  tried on the real Canvas yet**. If it's refused: a declarativeNetRequest session rule can remove the header.
- PDFs show in an `<iframe>` with a `blob:` address (Firefox needs `frame-src blob:`; Chrome refuses `blob:` in `object-src`).
- `permissions.request` works only directly in a click.
- A click on a link in a PDF replaces the whole tab. Firefox's viewer works in a sandboxed frame, which stops that; Chrome's
  refuses sandboxed frames, so there a `beforeunload` question is asked while the PDF has the focus (`losesSomething` in `main.js`).
- Both refuse to save files named `.url`, `.lnk`, `.local` or `.scf`. Firefox numbers downloads from 1 again at each start.

## As built (where it differs from the contracts above)

- Python dicts are Maps: `courseNames downloads pageVersions quizVersions discussionVersions zipVersions pageBodies`.
  `fileVersions(courseId)` -> `[Map, Set]`; `people(courseId)` -> `[rows, fetched_at]`; `fileTextTodo()` is async.
- `search(text, courseId, limit)` takes what the user typed. New on Cache: `warmUpSearch`, `unseenChanges`, `markChangesSeen`.
- `TextClient` takes Blobs (preferred: only the needed part of a zip is read), one job at a time, 60 s each. Use `sharedClient()`.
- `filetext.text` remembers nothing between calls; `Files.text(fileId, limit)` keeps results per file version.
- `FileIndex(cache, files)` needs `files.localBlob`; `Files` makes it as `files.textIndex`.
- `content.clean`'s `resolve(info, use)`: `info.source` can hold a verifier: memory only.
- `Quizzes(cache, makeApi)` gets `.clean` from App. `HandIn(cache, makeApi)`: `options(taskId)`, `addFile(taskId, name, blob)`,
  `removeFile(token)`, `submit(taskId, kind, {text, url, files, comment, confirm})`.
- `Syncer(cache, makeApi, baseUrl)`: `start()` (true if it began), `run()`, `status()`, `reset()`, `.afterSync(startedAt)`.
  A `needs_login` status after a sign-out; another Canvas account than state `account` stops the sync with a plain message.
- `Files`: `reload()` (which blobs exist, after start or Forget), `present(id)` (sync), `localBlob(id)`, `text(id, limit)`,
  `download(id)`, `delete(id)`, `picture(id, courseId)`, `rememberSource`, and `adopt(row, blob, old)` for imports
  (`old`: `[{blob, name, size, fetched_at}]`).
- **Who is signed in** (`identity.js`): `checkPerson(cache, api, nothing)` asks users/self right before each upload ticket, hand-in,
  started attempt and group change, and refuses if it isn't the app's person. A sync asks before it stores the course list and each
  course. `isMine(cache, row)`: rows with somebody else's `user_id` are never stored. Anything new that changes Canvas needs this too.
- **Quizzes:** `/api/quiz/answer` and `/api/quiz/turn-in` need `attempt`, the one the page shows; another one is never touched.
  `GET /api/quiz/time?id=&attempt=` always asks Canvas; the page does so before it turns in anything because the time is over. A 409 can
  carry `finished` (the attempt is over), `refused` (Canvas doesn't take this answer) or `unsure` (nobody knows if it went through).
- **Several tabs:** `/api/status` has `data_version`, which goes up when a sync writes; a tab that sees another number loads again.
  State `sync_started` is set while a sync runs, so one that was cut off runs again at the next start (`syncDue`).
- Big files: `zip.openZipBlob(blob)` gives async `read(index, max)` and `blob(index, max)` without reading the whole zip.
- Imported quiz attempts are rebuilt from known fields and cleaned again. What's already here is kept (`Cache.nickname`, `ownObligation`).
- AI: `ai.publicSettings(cache)`, `ai.agree(cache)`, `new Ranker(cache).rank(task, description, candidates, main, fresh)`,
  `aiFiles.addToMaterial / linksFor / readsFiles / NO_REASON`, `new Placer(cache, files)`, `new Classifier(cache, files)`.
  How `app.js`, `main.js` and `importer.js` call the modules is part of the contract.

## Tests
- `test/*.test.js`, run with `node --test test/`. Port the matching cases of `canvas-app/test_app.py`.
- **Parity:** where a function is pure, also run the Python original (`python`, spawned once per file with JSON on
  stdin) on the same inputs and compare. Skip with a message if Python isn't there.
- If `canvas-app/data/cache.sqlite3` exists, parity tests may also read it (read-only, through Python) for real
  inputs. **Real course data must never be written into the repo, printed, or put in a failure message** (it's private
  and the repo is public): report only counts and ids of differing rows. The same goes for files in `canvas-app/data/files`.
- `test/e2e/app.mjs` runs the app in real browsers. `--extension <folder>` tests a copy with a fix taken out: its step must then fail.
- Never contact the real Canvas from tests. Never write to `canvas-app/`.
