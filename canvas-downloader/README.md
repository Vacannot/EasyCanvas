# Canvas course downloader

Saves everything you can see in a Canvas course to your computer, organised like the course:

- **Modules** in course order, with their files in `Modules\01 Week 1\…`
- **Files area** (folder structure kept): everything not already saved through a module
- **Pages**, the **syllabus**, **assignments** (with your own submission, grade and feedback),
  **quiz descriptions**, **discussions** (with replies) and **announcements**, as HTML pages whose
  links and images point at the downloaded files, so they work offline
- **Canvas recordings** (videos uploaded or recorded in Canvas itself) in `Media\`
- **Linked videos** (YouTube, Vimeo, Panopto, Kaltura, Zoom recordings …) listed in `videos.txt`,
  and downloaded into `Videos\` when you add `--videos`
- `index.html`: open this first, it links to everything. `problems.txt` lists anything that couldn't be saved.

Running it again is safe: files already downloaded are skipped, so you can stop (Ctrl+C) and continue
later, or re-run at the end of the course to pick up new material.

Needs only Python 3.8+ (no extra packages, except yt-dlp for linked videos).

## 1. Get an access token (2 minutes)

1. In Canvas, open **Account → Settings**.
2. Under *Approved Integrations*, click **+ New Access Token**. Purpose: e.g. "course download";
   set an expiry date (tomorrow is fine), then **Generate Token**.
3. Copy the token. Treat it like a password: don't share it or paste it into chats.

Button greyed out? Your school has turned tokens off; use your browser login instead,
see [No token button?](#no-token-button) below.

## 2. Run it

Open PowerShell in this folder and run it with your course's address from the browser:

```
python canvas_download.py https://canvas.yourschool.se/courses/12345
```

When asked, paste the token (or the cookie value, see below) and press Enter; nothing is shown while you
paste. You can also leave out the address and paste it when the script asks. Everything is saved to
`Documents\Canvas\<course name>` unless you add `--out "D:\Somewhere"`.

- Don't know the course address? `python canvas_download.py --list --base https://canvas.yourschool.se`
- Several courses at once: put several course addresses after each other.
- Not pasting the token every time: save it in a file and add `--token-file token.txt`, or set it for the
  current PowerShell window with `$env:CANVAS_TOKEN = "your token"`.

## Videos

- Videos uploaded or recorded in Canvas itself are downloaded automatically.
- Kaltura videos (*Play* portals such as play.hig.se, and embedded Kaltura players) are downloaded
  directly when you add `--videos`; no extra programs needed.
- Course already downloaded? `--videos-only "<course folder>"` fetches just the videos listed in its
  `videos.txt`, without signing in again. Add `--skip-youtube` to leave YouTube out.
- For YouTube / Vimeo / Panopto / Zoom links, install yt-dlp once
  (`python -m pip install -U "yt-dlp[default]"`) and add `--videos`. YouTube also needs a JavaScript
  runtime for yt-dlp: `winget install DenoLand.Deno`.
- Videos are saved in `Videos\<module or page they came from>\`, playlists numbered in order,
  at most 720p by default (`--video-height 1080` for sharper, bigger files).
- Videos behind your school login (Panopto, Kaltura, Zoom): also add `--cookies-from-browser firefox`
  so yt-dlp can use your login. Firefox works most reliably on Windows; newer Chrome versions block this.
- With ffmpeg installed (`winget install Gyan.FFmpeg`), yt-dlp can merge the best video and audio quality.
- Videos inside Canvas tools that can't be fetched (e.g. Kaltura "My Media") are listed in `videos.txt`
  and `index.html` with links to watch them online.

## Options

| Option | What it does |
|---|---|
| `--out DIR` | where to save |
| `--videos` | also download linked videos (Kaltura directly, others with yt-dlp) |
| `--videos-only FOLDER` | only download the videos of an already downloaded course folder (no sign-in) |
| `--skip-youtube` | with `--videos`: leave out YouTube |
| `--video-height 720` | highest video resolution to download (default 720) |
| `--cookies-from-browser firefox` | let yt-dlp use your browser login for school-hosted videos |
| `--max-mb 500` | skip files bigger than 500 MB |
| `--only-linked-files` | skip Files-area files that nothing in the course links to |
| `--no-submissions` | don't save your own submissions, grades and feedback |
| `--list` | list your courses and their addresses |
| `--token-file FILE` / `--cookie-file FILE` | read the sign-in from a file |

## No token button?

Many schools grey out *+ New Access Token* for students. The script can use your normal browser login instead:

1. Log in to Canvas and open the course.
2. Press **F12** and open the **Network** tab (*Nätverk* in Swedish). Make sure the filter box at the top
   left of that tab is empty, then press **F5** to reload the page.
3. Click the first row in the list: the course page itself (named after the course number, e.g. `41534`).
4. Copy the cookie:
   - **Firefox:** a panel opens on the right with the **Headers** tab selected. Under **Request Headers**,
     right-click **Cookie** → **Copy**. (Typing `cookie` in its *Filter Headers* box finds it quickly.)
   - **Chrome / Edge:** under **Headers** → **Request Headers**, right-click **cookie** → **Copy value**.
5. Run the script and paste when it asks for the token or cookie value. It notices by itself that it's a cookie.

If that doesn't work, copy only the session cookie: **Storage** tab (Firefox) or **Application** tab
(Chrome/Edge) → **Cookies** → your Canvas address → double-click the value of **canvas_session**, copy it
and paste just that.

The cookie is your logged-in session: anyone who has it can use your Canvas account until it expires.
Don't paste it into chats or share it, and log out of Canvas when you're done. If the script stops because
the login has expired, copy a fresh value and run the same command again; it continues where it stopped.
To avoid pasting, you can save the value in `cookie.txt` and add `--cookie-file cookie.txt`
(delete the file afterwards).

## What can't be downloaded

- Quiz questions: Canvas doesn't give them to students through its API, so only the description is saved.
- Anything locked for you (modules not unlocked yet, hidden files): listed in `problems.txt`.
- Some external tools (publisher platforms, Kaltura/Panopto inside Canvas): listed with online links.

Course material is for your own studying; please don't redistribute it.
