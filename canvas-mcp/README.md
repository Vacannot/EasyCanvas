# Canvas MCP server (Chalmers)

Lets the Claude desktop app read your Chalmers Canvas courses at https://canvas.chalmers.se.
To install it, follow [SETUP.md](SETUP.md).
It is **read-only**: it can only make GET requests (a guard refuses anything else), so nothing can be
submitted, posted, edited or deleted.

It reuses the Canvas code of the course downloader next to it (`..\canvas-downloader`): its API client
(Link-header pagination, retries when Canvas rate-limits, the token only ever sent to Canvas itself) and
its token check. Keep both folders where they are.

## Tools

| Tool | What it gives Claude |
|---|---|
| `list_courses` | your courses with their `course_id` (newest term first, finished courses last) |
| `list_modules(course_id)` | the modules in course order with every item: pages (`page_url`), files (`file_id`), assignments (`assignment_id`), quizzes (`quiz_id`), discussions (`discussion_id`), links |
| `list_pages(course_id)` | the pages with their `page_url` (the pages in modules, if a course hides its page list) |
| `get_page(course_id, page_url)` | a page as Markdown: headings, links (a link to a Canvas file, page, assignment, quiz, discussion or the syllabus shows the id or tool that opens it), math as `$...$` LaTeX, each picture as a `[Picture ...]` note in its place, videos and embedded tools as links. Long pages are cut with a note; `offset` reads on |
| `list_files(course_id, folder)` | the files by folder with `file_id`, size, type and date; `folder` is optional. Most of your courses hide their Files area from students: then it lists the files the modules link to |
| `get_file_text(file_id, part)` | a file as text. PDFs: page by page plus the page count (`start_page` reads on). Word (.docx), PowerPoint (.pptx, with speaker notes), Excel (.xlsx, every sheet as a table with Excel's column letters and row numbers), MATLAB live scripts (.mlx) and data files (.mat), text files (txt, tex, csv, .m, code, HTML, RTF ...), zip archives (the file list; `part` reads a file inside). Equations come as LaTeX. `offset` reads on. For a file that a quiz or discussion shows, its note also gives the `quiz_id` or `discussion_id` to pass |
| `view_file(file_id, page, part)` | one picture: a PDF page (`page`), a picture file (PNG, JPEG, GIF, WebP, BMP, TIFF, SVG), or a picture inside a Word, PowerPoint or Excel file, live script or zip (`part`); `quiz_id` / `discussion_id` as the note gives them |
| `search_course(course_id, query)` | matches in the titles of modules, module items, pages, files, assignments, quizzes, discussions and announcements, and in the text of assignments, quizzes, discussions, announcements and the syllabus (case and accents ignored; the text of pages and files isn't searched) |
| `list_assignments(course_id)` | the assignments by due date with `assignment_id`, points, how to hand in, and your status (handed in, late, missing, score or grade) |
| `get_assignment(course_id, assignment_id)` | an assignment: description (pictures and links as on pages), dates, points, rubric, and your own submission: status, grade, your text and files, rubric results and comments |
| `list_quizzes(course_id)` | the quizzes with `quiz_id`, kind, due date, points, questions, time limit, attempts (from modules and assignments if a course hides its quiz list) |
| `get_quiz(course_id, quiz_id)` | a quiz: description, settings, your attempts and scores, and the questions of your latest finished attempt with which you got right, when Canvas shows results to students |
| `list_discussions(course_id)` | the discussions with `discussion_id`, replies and unread replies |
| `get_discussion(course_id, discussion_id)` | a discussion or announcement with all replies, numbered by thread (1, 1.1, 2 ...) |
| `get_announcements(course_id)` | all announcements in full, newest first (`offset` reads older ones) |
| `get_syllabus(course_id)` | the Syllabus page as Markdown |

**Pictures.** A picture on a page shows up where it is, as
`[Picture: its alt text — view_file(file_id=N, course_id=C)]`; one inside a document as
`[Picture: ... — view_file(file_id=N, part="word/media/image1.png")]`. Claude calls `view_file` to see it.
In quizzes and discussions the notes also carry the `quiz_id` or `discussion_id`: Canvas gives some of those
files (pictures from question banks, files attached to replies or linked from someone's own files) only
through the quiz or discussion, so the server then fetches them from the address written there, as the
browser does.
Pictures that already fit are passed on unchanged; others (BMP, TIFF, SVG, sideways phone photos, very
large pictures) are turned upright and shrunk to what Claude reads: at most 2576 px on the long side, about
4,800 tokens and 700 KB.

**PDF formulas.** Formulas in PDFs rarely survive as text: in LaTeX PDFs symbols turn into letters (∫
becomes "R"), and in Word-made exams they come out as junk. Scanned or handwritten PDFs have no text at all.
For those, `view_file` shows Claude the page itself, cropped to the content (about 1600×2300 px for an A4
page; PNG, or JPEG for scans).

**What can't be read.** Videos and sound recordings: Claude can't watch or listen, so the server says so
and gives the Canvas link without downloading them. Links to other sites (Box, Zoom, YouTube, Kaltura
videos) and pictures on other sites are shown as links, not fetched. Old Office 97-2003 files (.doc, .ppt,
.xls), EMF/WMF pictures, old Equation Editor objects in Word files, MATLAB v7.3 .mat files and pictures over
60 megapixels (shrinking them would take more memory than is reasonable) get a clear message instead.
Very large sheets are read up to 100,000 rows or 300,000 values, and .mat files up to 50,000 numbers.
Quiz questions: Canvas gives a student only the questions of an attempt they have finished, and only when
the quiz shows results; the options of choice questions are listed, never the accepted answers of fill-in
or number questions. The tools never start, continue or hand in an attempt. New Quizzes, assignments done in
external tools (such as Möbius) and anonymous discussions are only in Canvas's own pages: their text is
shown, with a note and the link.
Files bigger than 100 MB are skipped (`CANVAS_MAX_FILE_MB`).
Reading a page or file counts as viewing it in Canvas, just like opening it in the browser. Reading a
discussion doesn't mark its replies as read.

## Token

- `save_token.py` checks the token with Canvas and saves it to `%USERPROFILE%\.canvas_token`. The server
  reads that file on every call. The token is never printed, logged or returned to Claude.
- **Token expired or revoked?** Make a new one in Canvas (Account > Settings > Approved integrations >
  + New access token) and run `.venv\Scripts\python.exe save_token.py` again. No restart is needed.
- The downloader can use the same file:
  `python canvas_download.py https://canvas.chalmers.se/courses/<id> --token-file $HOME\.canvas_token`
- A Canvas token can do anything your account can (Canvas has no read-only tokens); this server only
  uses it to read. Delete it in Canvas (Approved integrations) when you no longer need it.
- A `CANVAS_TOKEN` environment variable, if the server gets one, is used instead of the file.

## In the Claude desktop app

The server is registered as `chalmers-canvas` in
`%LOCALAPPDATA%\Claude-Data\claude_pzs8sxrjxfjjc\claude_desktop_config.json` (where this version of
the app keeps it; Settings > Developer > Edit Config opens it). It runs
`.venv\Scripts\python.exe canvas_mcp_server.py` with the settings in that entry's `env`.
After any change, quit Claude completely (tray icon > Quit) and start it again.
Settings > Developer shows whether the server is running, and its log.

## Update

- Edited `canvas_mcp_server.py`, or the downloader's `canvas_api.py`? Restart Claude.
- Newer packages: `.venv\Scripts\python.exe -m pip install -U -r requirements.txt`, then
  `.venv\Scripts\python.exe test_server.py`, then restart Claude.
- Moved this folder? Run `.venv\Scripts\python.exe claude_config.py` again, then restart Claude.
  (If you move it, the `.venv` may need recreating:
  `py -3.12 -m venv .venv` and `.venv\Scripts\python.exe -m pip install -r requirements.txt`.)

## Remove

1. `.venv\Scripts\python.exe claude_config.py remove`, then restart Claude. This takes only this
   server out of the config and keeps everything else; a backup goes to `config-backups\`.
2. Delete this folder and `%USERPROFILE%\.canvas_token`.
3. Delete the token in Canvas (Account > Settings > Approved integrations).

## Test

`.venv\Scripts\python.exe test_server.py` runs offline checks, then starts the server the way Claude
does and calls every tool on course 41534 (another course: add its id; `--offline` skips Canvas).
It fails if the token appears in any result or in the server's log output.

## Files

| File | |
|---|---|
| `canvas_mcp_server.py` | the server |
| `save_token.py` | checks and saves your token |
| `claude_config.py` | adds/removes the server in Claude's config (`show` prints the entry) |
| `test_server.py` | the tests |
| `requirements.txt`, `.venv\` | the Python packages: the official MCP Python SDK 2.x (where FastMCP is called MCPServer), markdownify for pages, PyMuPDF for PDF text, page pictures and picture files, striprtf for RTF. Word, PowerPoint, Excel, live scripts, .mat and zip files are read with Python's own zip, XML and zlib code |
| `config-backups\` | copies of `claude_desktop_config.json` from before each change |
