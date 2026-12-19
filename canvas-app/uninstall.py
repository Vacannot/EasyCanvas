"""Uninstall EasyCanvas: stop it, remove what install.py made (shortcuts, the Settings > Apps entry, a copied
program folder), and only if you say so, your token and data too. A git clone is never deleted."""
import json
import os
import shutil
import sys
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
RECORD = ".install.json"
UNINSTALL_KEY = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\EasyCanvas"


def stop_app(port):
    req = urllib.request.Request(f"http://127.0.0.1:{port}/api/quit", data=b'{"confirm": true}', method="POST",
                                 headers={"Content-Type": "application/json", "X-Canvas-App": "1"})
    try:
        urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=5).read()
        return True
    except OSError:
        return False  # not running


def unregister():
    import winreg
    try:
        winreg.DeleteKey(winreg.HKEY_CURRENT_USER, UNINSTALL_KEY)
    except OSError:
        pass


def uninstall(root=ROOT, remove_data=False, say=print, port=None, data_paths=()):
    """Undo install.py. `data_paths`: your token, AI keys and data folder (removed only with remove_data)."""
    record_file = Path(root) / RECORD
    record = json.loads(record_file.read_text(encoding="utf-8")) if record_file.exists() else {}
    if port and stop_app(port):
        say("Stopped EasyCanvas.")
    for link in record.get("shortcuts", []):
        try:
            Path(link).unlink()
        except FileNotFoundError:
            pass
    if record.get("registered") and os.name == "nt":
        unregister()
    if remove_data:
        for p in data_paths:
            p = Path(p)
            if p.is_dir():
                shutil.rmtree(p, ignore_errors=True)
            elif p.exists():
                p.unlink()
        say("Removed your token and the app's data.")
    if record.get("in_place", True):  # a git clone (or no record): leave the program folder alone
        if record_file.exists():
            record_file.unlink()
        say(f"Shortcuts removed. The program folder {root} was left as it is.")
        return
    os.chdir(Path.home())  # a folder can't be removed while it's the current one
    kept = []
    for item in Path(root).iterdir():
        children = list(item.iterdir()) if item.name == "canvas-app" and not remove_data else [item]
        for sub in children:  # inside canvas-app, your data folders (data, data-fresh, ...) stay unless asked
            if sub is not item and sub.name.startswith("data"):
                kept.append(sub)
            elif sub.is_dir():
                shutil.rmtree(sub, ignore_errors=True)
            else:
                sub.unlink(missing_ok=True)
    if not kept:
        shutil.rmtree(root, ignore_errors=True)
        say("EasyCanvas is removed.")
    else:
        say(f"EasyCanvas is removed. Your data is still in {kept[0]} (installing again uses it).")


def main():
    sys.path.insert(0, str(HERE))
    import settings
    print("This removes EasyCanvas from this computer.")
    try:
        if input("Go on? [y/N] ").strip().lower()[:1] not in ("y", "j"):
            print("Nothing was changed.")
            return 0
        remove_data = input("Also remove your Canvas token, AI keys and the app's data (cache, downloaded files)? "
                            "[y/N] ").strip().lower()[:1] in ("y", "j")
    except EOFError:
        return 0
    uninstall(remove_data=remove_data, port=settings.PORT,
              data_paths=(settings.TOKEN_FILE, settings.AI_KEY_FILE, settings.DATA_DIR))
    input("\nPress Enter to close this window.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
