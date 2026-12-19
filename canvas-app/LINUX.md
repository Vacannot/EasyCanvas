# Running the Canvas study app on Linux

The app is a small Python program that runs on your own computer and shows your Canvas courses in your
web browser. It needs nothing except Python, which most Linux systems already have.

## 1. Check that you have Python 3.9 or newer

Open a terminal and type:

```bash
python3 --version
```

If it says `Python 3.9` or higher (3.10, 3.11, 3.12 …), you're set. Recent versions of Ubuntu, Debian,
Fedora, Mint, Arch and openSUSE all have a new enough Python.

If the command isn't found, install Python:

| System | Command |
|---|---|
| Ubuntu, Debian, Mint | `sudo apt install python3` |
| Fedora | `sudo dnf install python3` |
| Arch, Manjaro | `sudo pacman -S python` |
| openSUSE | `sudo zypper install python3` |

Ubuntu 20.04 and older come with Python 3.8, which is too old. The easiest fix is a newer Ubuntu; another is
the `python3.10` package from the "deadsnakes" PPA, then start the app with `python3.10 app.py`.

## 2. Get the app

Download it into your home folder with Git:

```bash
cd ~
git clone https://github.com/Vacannot/EasyCanvas.git
```

Or without Git: download https://github.com/Vacannot/EasyCanvas/archive/refs/heads/main.zip, then

```bash
cd ~
unzip ~/Downloads/EasyCanvas-main.zip
mv EasyCanvas-main EasyCanvas
```

Either way you end up with `~/EasyCanvas`. Keep the folders inside together: `canvas-app` uses the
`canvas-downloader` folder next to it.

## 3. Start it

```bash
cd ~/EasyCanvas/canvas-app
bash start.command
```

(`python3 app.py` does the same thing.) Your browser opens the app at http://127.0.0.1:8765/. If it doesn't,
open that address yourself.

**Keep the terminal open while you use the app.** Closing it, or pressing Ctrl+C in it, stops the app.
Running the start command again while the app is running just opens the page again.

## 4. Connect your Canvas account (first time only)

The app asks for a Canvas **access token** and shows how to make one: in Canvas, go to **Account →
Settings → New access token**, copy the token, paste it into the app and press **Connect**.

The first sync downloads the list of all your courses, which takes a few minutes. Your current courses
show up as they arrive. After that the app opens instantly and a sync takes about 20 seconds.

## Where your data is kept

| What | Where |
|---|---|
| Your Canvas token | `~/.canvas_token` (only you can read it) |
| AI keys, if you add any | `~/.canvas_ai_keys` |
| Cached courses, downloaded files, pictures | `~/EasyCanvas/canvas-app/data/` |

**Settings → Forget my data** in the app removes all of it. Nothing in Canvas is changed.

## Optional: a menu entry

To start the app from your desktop's app menu instead of a terminal, save this as
`~/.local/share/applications/canvas-study-app.desktop`, changing `/home/you` to your own home folder:

```ini
[Desktop Entry]
Type=Application
Name=Canvas study app
Exec=bash /home/you/EasyCanvas/canvas-app/start.command
Terminal=true
Categories=Education;
```

It opens a terminal window for the app; keep it open while you use it.

## If something goes wrong

- **"Could not start on port 8765"**: another program uses that port. Start with another one:
  `python3 app.py --port 8766`.
- **The browser doesn't open** (for example on a server or in WSL): open http://127.0.0.1:8765/ yourself
  in a browser on the same computer. The app only answers on this computer, never on the network.
- **"Show in folder" says it couldn't open the folder**: your system has no `xdg-open` (minimal systems
  and WSL often don't). The message tells you where the file is. On Ubuntu or Debian,
  `sudo apt install xdg-utils` adds it.
- **An error mentioning `fts5`**: your Python's SQLite was built without full-text search (very rare;
  some hand-built Pythons). Use your system's own `python3` package instead.
