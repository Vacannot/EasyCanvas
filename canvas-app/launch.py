"""Open EasyCanvas like an app: start it in the background if it isn't running, then show it in its own window.

The Windows install script points the "EasyCanvas" shortcut here (run with pythonw.exe, so no console window).
The window is Edge or Chrome in app mode (no tabs or address bar); without either, the normal browser opens.
`python launch.py --background` only starts the app (for starting at log-in), without opening a window.
"""
import os
import shutil
import subprocess
import sys
import time
import webbrowser
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import settings  # noqa: E402
from app import already_running  # noqa: E402


def windowless_python():
    """pythonw.exe next to this Python on Windows (no console window); this Python elsewhere."""
    exe = Path(sys.executable)
    if os.name == "nt" and exe.name.lower() == "python.exe" and exe.with_name("pythonw.exe").exists():
        return str(exe.with_name("pythonw.exe"))
    return sys.executable


def start_in_background(port):
    flags = 0
    if os.name == "nt":
        flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP | 0x08000000  # CREATE_NO_WINDOW
    settings.DATA_DIR.mkdir(parents=True, exist_ok=True)
    with open(settings.DATA_DIR / "app.log", "a", encoding="utf-8") as log:  # what the app says, for when it fails
        subprocess.Popen([windowless_python(), str(HERE / "app.py"), "--no-browser", "--port", str(port)],
                         cwd=str(HERE), stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                         creationflags=flags, start_new_session=os.name != "nt")
    for _ in range(60):  # the first start can take a moment
        if already_running(port):
            return True
        time.sleep(0.5)
    return False


def app_browser():
    """Edge or Chrome, which can show a page as an app window."""
    if os.name == "nt":
        roots = [os.environ.get(k) for k in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA")]
        for rel in (r"Microsoft\Edge\Application\msedge.exe", r"Google\Chrome\Application\chrome.exe"):
            for root in filter(None, roots):
                if Path(root, rel).exists():
                    return str(Path(root, rel))
        return None
    if sys.platform == "darwin":
        for app in ("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"):
            if Path(app).exists():
                return app
        return None
    return next(filter(None, (shutil.which(n) for n in ("google-chrome", "chromium", "chromium-browser",
                                                         "microsoft-edge"))), None)


def open_window(url):
    browser = app_browser()
    if browser:
        try:
            subprocess.Popen([browser, f"--app={url}"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL)
            return
        except OSError:
            pass
    webbrowser.open(url)


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    port = settings.PORT
    if not already_running(port) and not start_in_background(port):
        if "--background" not in argv:
            webbrowser.open(f"http://127.0.0.1:{port}/")  # shows the browser's own error, better than nothing
        return 1
    if "--background" not in argv:
        open_window(f"http://127.0.0.1:{port}/")
    return 0


if __name__ == "__main__":
    sys.exit(main())
