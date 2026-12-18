# Canvas for Claude: setup

This lets the Claude desktop app read your own Chalmers Canvas courses: pages, files and pictures,
assignments (with your grades and feedback), quizzes, discussions, announcements and the syllabus.
It is read-only: it can't hand anything in, post, or change anything in Canvas.
It uses your own Canvas token, which stays on your computer.

You need Windows, the Claude desktop app and Python 3.12.

## Steps

1. **Install Python 3.12** (exactly 3.12: the steps below ask for it). The easiest way is to run this in
   PowerShell:

   ```powershell
   winget install --id Python.Python.3.12 -e
   ```

   Or download the 3.12 Windows installer from python.org (the big button there gives a newer version).

2. **Unzip** the `EasyCanvas` folder somewhere it can stay, for example in Documents. Keep `canvas-mcp`
   (the folder this guide is in) and `canvas-downloader` next to each other: the first uses the second.
3. **Open PowerShell in `canvas-mcp`**: open that folder in File Explorer, click the address bar, type
   `powershell` and press Enter.
4. **Install the server** (takes a few minutes and about 300 MB of disk space):

   ```powershell
   py -3.12 -m venv .venv
   .venv\Scripts\python.exe -m pip install -r requirements.txt
   ```

5. **Make a Canvas token**: in Canvas, go to Account > Settings, scroll down to Approved integrations and
   click **+ New access token**. Give it a name such as "Claude", click **Generate token** and copy it.
   Canvas shows it only once.
6. **Save the token**:

   ```powershell
   .venv\Scripts\python.exe save_token.py
   ```

   Paste the token (nothing shows while you paste) and press Enter. It checks the token with Canvas and
   saves it in your user folder as `.canvas_token`. Never share the token: it can do anything your
   Canvas account can.

7. **Add the server to Claude**. Open the Claude desktop app and sign in at least once before this step,
   so its settings folder exists. Then run:

   ```powershell
   .venv\Scripts\python.exe claude_config.py
   ```

   It prints the settings file it changed, keeps your other Claude settings, and saves a backup first.
   If the Canvas tools don't show up after step 8, open Claude's Settings > Developer > Edit Config and
   check that it opens the same file.

8. **Restart Claude fully**: right-click the Claude icon in the system tray (next to the clock, or under
   the ^ arrow) and choose **Quit**, then start Claude again. Closing the window isn't enough. The first
   time Claude uses each Canvas tool, it asks: click **Allow**.
9. **Try it** in a new chat: "List my Canvas courses", or "What did the teacher announce in (course)
   recently?"

To check the installation without Canvas: `.venv\Scripts\python.exe test_server.py --offline`.

## Good to know

- [README.md](README.md) in this folder lists all the tools, what can't be read (videos, New Quizzes, anonymous
  discussions ...), and how to update or remove the server.
- **Token expired?** Make a new one (step 5) and run `save_token.py` again. Delete old tokens in Canvas
  under Approved integrations.
- **Not at Chalmers?** In `claude_config.py`, change `https://canvas.chalmers.se` to your school's Canvas
  address. Before step 6, run `$env:CANVAS_BASE_URL = "https://canvas.yourschool.se"` (your school's
  address) in the same PowerShell window.
- `canvas-downloader` can also download whole courses to your computer: see its README.
- `canvas-app` is a separate study app that shows your courses in your browser, without Claude: see
  its README.
