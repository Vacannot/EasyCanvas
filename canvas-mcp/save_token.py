"""Save your Canvas access token for canvas-mcp. The downloader can use the same file (--token-file).

    .venv\\Scripts\\python.exe save_token.py

Paste the token when asked: nothing is shown. It is checked with Canvas first and saved only if Canvas
accepts it, to %USERPROFILE%\\.canvas_token (or CANVAS_TOKEN_FILE). It is never printed. Run this again
whenever the token expires.
"""
import getpass
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(Path(os.environ.get("CANVAS_DOWNLOADER_DIR") or HERE.parent / "canvas-downloader")))
from canvas_api import Canvas, CanvasError, SignInError  # noqa: E402  (the downloader's API client)
from canvas_download import _sign_in  # noqa: E402  (the downloader's token-or-cookie check)

BASE_URL = (os.environ.get("CANVAS_BASE_URL") or "https://canvas.chalmers.se").strip().rstrip("/")
TOKEN_FILE = Path(os.environ.get("CANVAS_TOKEN_FILE") or Path.home() / ".canvas_token").expanduser()


def main():
    print(f"Make a token in Canvas: {BASE_URL}/profile/settings > Approved integrations > "
          "+ New access token.\nGive it an expiry date (for example the end of the term), "
          "click Generate token and copy it.\n")
    try:
        secret = getpass.getpass("Paste the token here (nothing is shown) and press Enter: ").strip()
    except (KeyboardInterrupt, EOFError):
        sys.exit("\nStopped; nothing was saved.")
    if not secret:
        sys.exit("Nothing was pasted, so nothing was saved.")
    if "token" not in _sign_in(secret):
        sys.exit("That doesn't look like a Canvas access token (they look like 1234~AbCd...), "
                 "so nothing was saved.")
    try:
        me = Canvas(BASE_URL, token=secret, timeout=30).get("users/self")
    except SignInError:
        sys.exit(f"{BASE_URL} did not accept this token, so nothing was saved. "
                 "Copy it again, or make a new one.")
    except CanvasError as e:
        sys.exit(f"Could not check the token with Canvas ({e}), so nothing was saved. Try again later.")
    TOKEN_FILE.parent.mkdir(parents=True, exist_ok=True)
    TOKEN_FILE.write_text(secret, encoding="utf-8")
    print(f"\nThe token works (signed in as {me.get('name')}) and is saved in {TOKEN_FILE}.")
    print("The Canvas tools read it from there on every call. You can close this tab.")


if __name__ == "__main__":
    main()
