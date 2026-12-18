"""Settings and the Canvas sign-in for the study app.

The token and the Canvas address are normally set on the app's own setup screen (first start, or when the
token expires): the token is saved to CANVAS_TOKEN_FILE, the address to data\\settings.json.

Environment variables (all optional; they win over the setup screen):
    CANVAS_BASE_URL        Canvas address (default https://canvas.chalmers.se)
    CANVAS_TOKEN           the access token itself (otherwise read from CANVAS_TOKEN_FILE)
    CANVAS_TOKEN_FILE      where the token is saved (default %USERPROFILE%\\.canvas_token, the same file the
                           Claude server's save_token.py writes)
    CANVAS_APP_DATA        where the app keeps its cache and downloads (default: data\\ next to this file)
    CANVAS_DOWNLOADER_DIR  the downloader's folder (default ..\\canvas-downloader)
    CANVAS_APP_PORT        port of the local web page (default 8765)
"""
import json
import os
import re
import shutil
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

DEFAULT_BASE_URL = "https://canvas.chalmers.se"
TOKEN_FILE = Path(os.environ.get("CANVAS_TOKEN_FILE") or Path.home() / ".canvas_token").expanduser()
DATA_DIR = Path(os.environ.get("CANVAS_APP_DATA") or HERE / "data").expanduser()
CONFIG_FILE = DATA_DIR / "settings.json"  # what the setup screen saved (the Canvas address)


def _saved_config():
    try:
        return json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


BASE_URL = (os.environ.get("CANVAS_BASE_URL") or _saved_config().get("base_url") or DEFAULT_BASE_URL).strip().rstrip("/")
DB_PATH = DATA_DIR / "cache.sqlite3"
AI_CONFIG_FILE = DATA_DIR / "ai.json"  # the AI settings (no keys)
AI_KEY_FILE = TOKEN_FILE.with_name(".canvas_ai_keys")  # AI keys, one per service host, next to the token
PORT = int(os.environ.get("CANVAS_APP_PORT") or 8765)
WEB_DIR = HERE / "web"


class SetupError(Exception):
    """Something the user has to fix (no token, wrong setting). The message says what to do."""


class NoTokenError(SetupError):
    """No token saved yet: the page shows the setup screen."""


def read_token():
    token = os.environ.get("CANVAS_TOKEN", "").strip()
    if not token:
        if not TOKEN_FILE.is_file():
            raise NoTokenError("No Canvas token is saved yet. Open the app's page to set it up.")
        token = TOKEN_FILE.read_text(encoding="utf-8-sig").strip()
    if not token:
        raise NoTokenError("No Canvas token is saved yet. Open the app's page to set it up.")
    return token


def canvas():
    """A Canvas client signed in with the user's token."""
    if urlparse(BASE_URL).scheme != "https":
        raise SetupError(f"CANVAS_BASE_URL must start with https:// (it is {BASE_URL}).")
    return Canvas(BASE_URL, token=read_token(), timeout=30)


# ---------- the setup screen ----------
def token_source():
    """Where the token comes from: "env", "file" or None (not set up yet)."""
    if os.environ.get("CANVAS_TOKEN", "").strip():
        return "env"
    try:
        return "file" if TOKEN_FILE.read_text(encoding="utf-8-sig").strip() else None
    except OSError:
        return None


def clean_base_url(url):
    url = (url or "").strip().rstrip("/")
    if url and "://" not in url:
        url = "https://" + url
    u = urlparse(url)
    if u.scheme != "https" or not u.netloc or u.path not in ("", "/"):
        raise SetupError("The Canvas address must look like https://canvas.yourschool.se (https, no path).")
    return f"https://{u.netloc.lower()}"


def sign_in(base_url, token):
    """Check a token with Canvas, then save it (and the address). Returns your name as Canvas has it. The
    token is never logged or returned."""
    global BASE_URL
    base_url = clean_base_url(base_url)
    token = (token or "").strip()
    if not token:
        raise SetupError("Paste your token first.")
    if re.search(r"\s", token) or len(token) < 20:
        raise SetupError("That doesn't look like a Canvas access token (they look like 1234~AbCd…, with no spaces).")
    try:
        me = Canvas(base_url, token=token, timeout=30).get("users/self")
    except SignInError:
        raise SetupError(f"{base_url} did not accept this token. Copy it again, or make a new one.") from None
    except CanvasError as e:
        if e.status == "network error":
            raise SetupError(f"Couldn't reach {base_url}. Check the address and your internet connection.") from None
        raise SetupError(f"Canvas answered with an error ({e.status}), so the token wasn't saved. "
                         "Check the address, or try again later.") from None
    TOKEN_FILE.parent.mkdir(parents=True, exist_ok=True)
    TOKEN_FILE.write_text(token, encoding="utf-8")
    if os.name != "nt":
        os.chmod(TOKEN_FILE, 0o600)  # only you can read it
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    CONFIG_FILE.write_text(json.dumps({**_saved_config(), "base_url": base_url}, indent=2), encoding="utf-8")
    if not os.environ.get("CANVAS_BASE_URL"):
        BASE_URL = base_url
    return me.get("short_name") or me.get("name") or "you"


def forget():
    """Remove the saved token and everything in the data folder (cache, downloads, pictures, settings)."""
    global BASE_URL
    problems = []
    for secret in (TOKEN_FILE, AI_KEY_FILE):
        if secret.exists():
            try:
                secret.unlink()
            except OSError as e:
                problems.append(f"{secret}: {e.strerror}")
    if DATA_DIR.exists():
        shutil.rmtree(DATA_DIR, onerror=lambda fn, path, exc: problems.append(f"{path}: {exc[1]}"))
    if not os.environ.get("CANVAS_BASE_URL"):
        BASE_URL = DEFAULT_BASE_URL
    return problems
