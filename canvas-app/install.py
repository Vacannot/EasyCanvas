"""Install EasyCanvas for this Windows user (no admin rights needed). Run by "Install EasyCanvas.bat".

- A downloaded copy (ZIP) is copied to %LOCALAPPDATA%\\Programs\\EasyCanvas. A git clone is used where it is.
- Shortcuts: Start menu and (if wanted) desktop, which open the app in its own window (launch.py), and
  "Uninstall EasyCanvas" in the Start menu. Optionally a shortcut in the Startup folder that starts the app in the
  background when you log in. EasyCanvas also appears under Settings > Apps, where it can be uninstalled.
- Your data (token, cache, downloads) is never touched: installing again over an older copy keeps it.
What was done is written to `.install.json` in the program folder, so uninstall.py removes exactly that.
"""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

SOURCE = Path(__file__).resolve().parent.parent  # the folder with canvas-app, canvas-downloader, canvas-mcp
NAME = "EasyCanvas"
RECORD = ".install.json"
UNINSTALL_KEY = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\EasyCanvas"
SKIP_DIRS = {".git", ".venv", "venv", "__pycache__", ".claude", ".pytest_cache", "node_modules"}


def default_target():
    return Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "Programs" / NAME


def shell_folder(name):
    """Start menu, Startup and desktop folders of this user."""
    appdata = Path(os.environ.get("APPDATA") or Path.home() / "AppData" / "Roaming")
    programs = appdata / "Microsoft" / "Windows" / "Start Menu" / "Programs"
    if name == "start_menu":
        return programs
    if name == "startup":
        return programs / "Startup"
    if name == "desktop":
        try:  # the real desktop (it may be moved into OneDrive)
            out = subprocess.run(["powershell", "-NoProfile", "-Command", "[Environment]::GetFolderPath('Desktop')"],
                                 capture_output=True, text=True, timeout=20).stdout.strip()
            if out:
                return Path(out)
        except (OSError, subprocess.SubprocessError):
            pass
        return Path.home() / "Desktop"
    raise ValueError(name)


def windowless(python):
    p = Path(python)
    w = p.with_name("pythonw.exe")
    return str(w) if p.name.lower() == "python.exe" and w.exists() else str(p)


def skip(rel):
    parts = Path(rel).parts
    if any(p in SKIP_DIRS for p in parts):
        return True
    if len(parts) >= 2 and parts[0] == "canvas-app" and parts[1].startswith("data"):
        return True  # data, data-fresh: your own data, never copied over
    return rel.endswith((".pyc", ".updating")) or Path(rel).name in (RECORD,)


def copy_program(source, target):
    """Copy the program files (not data, not .git) over `target`; returns how many files."""
    n = 0
    for path in source.rglob("*"):
        rel = path.relative_to(source).as_posix()
        if path.is_dir() or skip(rel):
            continue
        dest = target / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, dest)
        n += 1
    return n


def make_shortcut(link, target, args="", workdir="", description=""):
    """A Windows .lnk file (made through PowerShell; the paths travel in environment variables, never in code)."""
    link.parent.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ, EC_LINK=str(link), EC_TARGET=str(target), EC_ARGS=args, EC_DIR=str(workdir),
               EC_DESC=description)
    script = ("$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:EC_LINK); "
              "$s.TargetPath = $env:EC_TARGET; $s.Arguments = $env:EC_ARGS; $s.WorkingDirectory = $env:EC_DIR; "
              "$s.Description = $env:EC_DESC; $s.Save()")
    subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], env=env, check=True,
                   capture_output=True, timeout=60)
    return str(link)


def register(root, python, uninstall_cmd):
    """List EasyCanvas under Settings > Apps (this user only)."""
    import winreg
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, UNINSTALL_KEY) as key:
        for name, value in (("DisplayName", NAME), ("Publisher", NAME), ("InstallLocation", str(root)),
                            ("UninstallString", uninstall_cmd), ("DisplayIcon", windowless(python))):
            winreg.SetValueEx(key, name, 0, winreg.REG_SZ, value)
        for name in ("NoModify", "NoRepair"):
            winreg.SetValueEx(key, name, 0, winreg.REG_DWORD, 1)


def is_git_clone(folder):
    return (folder / ".git").exists()


def install(source=SOURCE, target=None, python=None, desktop=True, at_login=False, folders=None, registry=True,
            say=print):
    """Install; returns the record that uninstall.py uses. `folders` and `registry` exist for the tests."""
    python = python or sys.executable
    folders = folders or {n: shell_folder(n) for n in ("start_menu", "startup", "desktop")}
    in_place = target is None and is_git_clone(source)
    root = source if in_place else Path(target or default_target())
    if in_place:
        say(f"This is a git clone: EasyCanvas runs from {root} (updates use git).")
    elif root.resolve() != source.resolve():
        root.mkdir(parents=True, exist_ok=True)
        say(f"Copying EasyCanvas to {root} ...")
        say(f"  {copy_program(source, root)} files copied (your data, if any, was kept).")
    app_dir = root / "canvas-app"
    pyw = windowless(python)
    shortcuts = [make_shortcut(folders["start_menu"] / f"{NAME}.lnk", pyw, f'"{app_dir / "launch.py"}"', app_dir,
                               "Open EasyCanvas")]
    if desktop:
        shortcuts.append(make_shortcut(folders["desktop"] / f"{NAME}.lnk", pyw, f'"{app_dir / "launch.py"}"',
                                       app_dir, "Open EasyCanvas"))
    if at_login:
        shortcuts.append(make_shortcut(folders["startup"] / f"{NAME} (background).lnk", pyw,
                                       f'"{app_dir / "launch.py"}" --background', app_dir,
                                       "Start EasyCanvas in the background"))
    shortcuts.append(make_shortcut(folders["start_menu"] / f"Uninstall {NAME}.lnk", python,
                                   f'"{app_dir / "uninstall.py"}"', str(Path.home()), "Uninstall EasyCanvas"))
    record = {"root": str(root), "in_place": in_place, "shortcuts": shortcuts, "python": python,
              "registered": False}
    if registry and os.name == "nt":
        try:
            register(root, python, f'"{python}" "{app_dir / "uninstall.py"}"')
            record["registered"] = True
        except OSError as e:
            say(f"  (Couldn't add EasyCanvas to Settings > Apps: {e}. Use the Start-menu uninstaller instead.)")
    (root / RECORD).write_text(json.dumps(record, indent=1), encoding="utf-8")
    return record


def ask(question, default):
    hint = "[Y/n]" if default else "[y/N]"
    try:
        answer = input(f"{question} {hint} ").strip().lower()
    except EOFError:
        return default
    return default if not answer else answer.startswith(("y", "j"))


def main():
    if os.name != "nt":
        print("This installer is for Windows. On Mac or Linux, see canvas-app/LINUX.md (or run start.command).")
        return 1
    if sys.version_info < (3, 9):
        print("EasyCanvas needs Python 3.9 or newer.")
        return 1
    print(f"Installing {NAME} for {os.environ.get('USERNAME', 'you')} (no admin rights needed).\n")
    desktop = ask("Put a shortcut on the desktop?", True)
    at_login = ask("Start EasyCanvas in the background when you log in? (it then syncs once at log-in, "
                   "and opening it is instant)", False)
    try:
        record = install(desktop=desktop, at_login=at_login)
    except (OSError, subprocess.SubprocessError) as e:
        print(f"\nInstalling didn't work: {e}")
        return 1
    print(f"\nDone. Open {NAME} from the Start menu" + (" or the desktop." if desktop else "."))
    print("To stop it while it runs in the background: Settings in the app > Quit EasyCanvas.")
    print("To remove it: Settings > Apps in Windows, or \"Uninstall EasyCanvas\" in the Start menu.")
    if ask("\nOpen EasyCanvas now?", True):
        app_dir = Path(record["root"]) / "canvas-app"
        subprocess.Popen([windowless(sys.executable), str(app_dir / "launch.py")], cwd=str(app_dir))
    return 0


if __name__ == "__main__":
    sys.exit(main())
