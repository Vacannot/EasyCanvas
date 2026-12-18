"""Add, update or remove this server in the Claude desktop app's claude_desktop_config.json.

    .venv\\Scripts\\python.exe claude_config.py          add the "chalmers-canvas" entry (or update it)
    .venv\\Scripts\\python.exe claude_config.py remove   take it out again
    .venv\\Scripts\\python.exe claude_config.py show     print the entry and where the file is

Everything else in the file (your settings, other servers) is kept, and a copy of the file is saved in
config-backups\\ before any change. Afterwards quit Claude completely (also from the system tray) and
start it again.
"""
import json
import os
import shutil
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
NAME = "chalmers-canvas"
ENTRY = {
    "command": str(HERE / ".venv" / "Scripts" / "python.exe"),
    "args": [str(HERE / "canvas_mcp_server.py")],
    "env": {
        "CANVAS_BASE_URL": "https://canvas.chalmers.se",
        "CANVAS_TOKEN_FILE": str(Path.home() / ".canvas_token"),
        "CANVAS_DOWNLOADER_DIR": str(HERE.parent / "canvas-downloader"),
        "PYTHONUTF8": "1",
    },
}


def config_files():
    """The file(s) the app reads. Newer Windows builds keep their data in %LOCALAPPDATA%\\Claude-Data\\<id>\\
    (Settings > Developer > Edit Config opens it); older ones in %APPDATA%\\Claude\\."""
    data = Path(os.environ["LOCALAPPDATA"]) / "Claude-Data"
    found = sorted(data.glob("*/claude_desktop_config.json"))
    if not found:  # the app has run but has no config file yet: make it in the app's own folder
        found = [d / "claude_desktop_config.json" for d in sorted(data.glob("claude_*")) if d.is_dir()]
    return found or [Path(os.environ["APPDATA"]) / "Claude" / "claude_desktop_config.json"]


def main():
    action = (sys.argv[1] if len(sys.argv) > 1 else "add").lower()
    if action not in ("add", "remove", "show"):
        sys.exit(__doc__)
    for path in config_files():
        text = path.read_text(encoding="utf-8-sig") if path.exists() else ""
        data = json.loads(text) if text.strip() else {}
        servers = data.get("mcpServers") or {}
        if action == "show":
            print(f"{path}\n" + json.dumps({NAME: servers.get(NAME, "(not there)")}, indent=2, ensure_ascii=False))
            continue
        if action == "add":
            if servers.get(NAME) == ENTRY:
                print(f"Already up to date: {path}")
                continue
            servers[NAME] = ENTRY
            data["mcpServers"] = servers
        else:
            if NAME not in servers:
                print(f"Nothing to remove in {path}")
                continue
            del servers[NAME]
            if servers:
                data["mcpServers"] = servers
            else:
                data.pop("mcpServers", None)
        if path.exists():
            backups = HERE / "config-backups"
            backups.mkdir(exist_ok=True)
            shutil.copy2(path, backups / f"claude_desktop_config.{time.strftime('%Y%m%d-%H%M%S')}.json")
        path.parent.mkdir(parents=True, exist_ok=True)
        # Written in place (not swapped for a new file), in the app's own style: 2-space indent, UTF-8, LF.
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(data, indent=2, ensure_ascii=False))
        print(f"{'Added' if action == 'add' else 'Removed'} '{NAME}' in {path}")
    if action != "show":
        print("Quit Claude completely (also from the system tray) and start it again.")


if __name__ == "__main__":
    main()
