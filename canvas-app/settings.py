"""Settings and the Canvas sign-in for the study app.

Environment variables (all optional):
    CANVAS_BASE_URL        Canvas address (default https://canvas.chalmers.se)
    CANVAS_TOKEN           the access token itself (otherwise read from CANVAS_TOKEN_FILE)
    CANVAS_TOKEN_FILE      where the token is saved (default %USERPROFILE%\\.canvas_token, the same file the
                           Claude server's save_token.py writes)
    CANVAS_APP_DATA        where the app keeps its cache and downloads (default: data\\ next to this file)
    CANVAS_DOWNLOADER_DIR  the downloader's folder (default ..\\canvas-downloader)
    CANVAS_APP_PORT        port of the local web page (default 8765)
"""
import os
import sys
from pathlib import Path
from urllib.parse import urlparse

HERE = Path(__file__).resolve().parent
DOWNLOADER_DIR = Path(os.environ.get("CANVAS_DOWNLOADER_DIR") or HERE.parent / "canvas-downloader")
sys.path.insert(0, str(DOWNLOADER_DIR))
try:
    from canvas_api import Canvas, CanvasError, SignInError  # noqa: F401  (re-exported for the app)
except ImportError as e:
    sys.exit(f"canvas-app: could not load the Canvas downloader from {DOWNLOADER_DIR} ({e}). "
             "Keep canvas-app next to canvas-downloader, or set CANVAS_DOWNLOADER_DIR.")

BASE_URL = (os.environ.get("CANVAS_BASE_URL") or "https://canvas.chalmers.se").strip().rstrip("/")
TOKEN_FILE = Path(os.environ.get("CANVAS_TOKEN_FILE") or Path.home() / ".canvas_token").expanduser()
DATA_DIR = Path(os.environ.get("CANVAS_APP_DATA") or HERE / "data").expanduser()
DB_PATH = DATA_DIR / "cache.sqlite3"
PORT = int(os.environ.get("CANVAS_APP_PORT") or 8765)
WEB_DIR = HERE / "web"


class SetupError(Exception):
    """Something the user has to fix (no token, wrong setting). The message says what to do."""


def read_token():
    token = os.environ.get("CANVAS_TOKEN", "").strip()
    if not token:
        if not TOKEN_FILE.is_file():
            raise SetupError(f"No Canvas token is saved yet. Make one in Canvas (Account > Settings > New access "
                             f"token) and save it with canvas-mcp\\save_token.py, or put it in {TOKEN_FILE}.")
        token = TOKEN_FILE.read_text(encoding="utf-8-sig").strip()
    if not token:
        raise SetupError(f"{TOKEN_FILE} is empty. Save your Canvas token there (canvas-mcp\\save_token.py).")
    return token


def canvas():
    """A Canvas client signed in with the user's token."""
    if urlparse(BASE_URL).scheme != "https":
        raise SetupError(f"CANVAS_BASE_URL must start with https:// (it is {BASE_URL}).")
    return Canvas(BASE_URL, token=read_token(), timeout=30)
