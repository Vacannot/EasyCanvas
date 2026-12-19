"""Updating the app from GitHub (decided with the user on 2026-12-19): the header shows when a newer version is on
GitHub, and one press installs it and restarts the app.

- What's installed: in a git clone, `git rev-parse HEAD`; otherwise the commit written to `.installed-version` by
  the last update (a ZIP download from before that has no version, and counts as out of date).
- Checking asks GitHub's public API once when the app starts and when the user asks. Nothing personal is sent.
- Installing: a git clone gets `git fetch` + fast-forward only, and is refused if it has changes that aren't
  committed. Otherwise the ZIP of that exact commit is downloaded and its files are copied over the program files.
  Your data (`canvas-app/data*`), token and downloads are never touched; files the previous update installed that
  the new version no longer has are removed (listed in `.installed-files`).
"""
import io
import json
import logging
import os
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath

log = logging.getLogger("canvas-app.updates")

ROOT = Path(__file__).resolve().parent.parent  # the EasyCanvas folder
REPO = os.environ.get("CANVAS_APP_REPO") or "Vacannot/EasyCanvas"
BRANCH = "main"
VERSION_FILE = ".installed-version"
MANIFEST_FILE = ".installed-files"
MAX_ZIP = 40 * 1024 * 1024
HOSTS = ("https://api.github.com/", "https://codeload.github.com/")
# never written or removed by an update, whatever the download contains
PROTECTED = (".git", "canvas-mcp/.venv", VERSION_FILE, MANIFEST_FILE)


class UpdateError(Exception):
    """Something the user should be told, in plain words."""


def fetch(url, limit=2 * 1024 * 1024):
    """GET from GitHub only. Returns the bytes."""
    if not url.startswith(HOSTS):
        raise UpdateError("Updates only come from GitHub.")
    req = urllib.request.Request(url, headers={"User-Agent": "EasyCanvas-app", "Accept": "application/vnd.github+json"})
    try:
        with urllib.request.build_opener().open(req, timeout=30) as resp:
            data = resp.read(limit + 1)
    except urllib.error.HTTPError as e:
        if e.code in (403, 429):
            raise UpdateError("GitHub is limiting requests right now. Try again in an hour.") from None
        raise UpdateError(f"GitHub answered with error {e.code}.") from None
    except (urllib.error.URLError, OSError) as e:
        raise UpdateError("Couldn't reach GitHub. Are you online?") from None
    if len(data) > limit:
        raise UpdateError("The download from GitHub is larger than expected; not installed.")
    return data


def _protected(rel):
    rel = rel.replace("\\", "/")
    if rel.startswith("canvas-app/data"):  # data, data-fresh, any other profile folder
        return True
    return any(rel == p or rel.startswith(p + "/") for p in PROTECTED)


class Updater:
    def __init__(self, root=ROOT, repo=REPO, get=fetch, run=subprocess.run):
        self.root, self.repo, self.get, self.run = Path(root), repo, get, run
        self.state = {"checking": False, "checked_at": None, "available": False, "error": None,
                      "latest": None, "notes": [], "behind": None}
        self._lock = threading.Lock()
        self._current = None

    # ---------- what's installed ----------
    def is_git(self):
        return (self.root / ".git").exists() and shutil.which("git") is not None

    def _git(self, *args, timeout=120):
        env = dict(os.environ, GIT_TERMINAL_PROMPT="0")
        env.pop("CANVAS_TOKEN", None)
        # CREATE_NO_WINDOW: started from the windowless app (pythonw), git would otherwise flash a console window
        r = self.run(["git", "-C", str(self.root), *args], capture_output=True, text=True, timeout=timeout, env=env,
                     stdin=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if r.returncode != 0:
            raise UpdateError((r.stderr or r.stdout or "git failed").strip().splitlines()[-1][:300])
        return r.stdout.strip()

    def current(self):
        """{"commit", "date", "how"}: the installed version, as far as it's known. Looked up once (the page asks on
        every load); an install forgets it, and the app restarts after one anyway."""
        if self._current is None:
            self._current = self._look_up_current()
        return dict(self._current)

    def _look_up_current(self):
        if self.is_git():
            try:
                return {"commit": self._git("rev-parse", "HEAD", timeout=10),
                        "date": self._git("log", "-1", "--format=%cI", timeout=10), "how": "git"}
            except (UpdateError, OSError, subprocess.SubprocessError) as e:
                log.warning("git version: %s", e)
        try:
            saved = json.loads((self.root / VERSION_FILE).read_text(encoding="utf-8"))
            return {"commit": saved.get("commit"), "date": saved.get("date"), "how": "download"}
        except (OSError, ValueError):
            return {"commit": None, "date": None, "how": "download"}

    # ---------- checking ----------
    def check(self):
        """Asks GitHub for the newest version and compares. Returns the status."""
        with self._lock:
            self.state.update(checking=True, error=None)
        try:
            head = json.loads(self.get(f"https://api.github.com/repos/{self.repo}/commits/{BRANCH}"))
            latest = {"commit": head["sha"], "date": (head.get("commit") or {}).get("committer", {}).get("date"),
                      "message": ((head.get("commit") or {}).get("message") or "").splitlines()[0][:200]}
            mine = self.current()["commit"]
            available, notes, behind = False, [], None
            if mine != latest["commit"]:
                if not mine:
                    available = True
                else:
                    try:
                        cmp = json.loads(self.get(f"https://api.github.com/repos/{self.repo}/compare/{mine}...{latest['commit']}"))
                        behind = cmp.get("ahead_by")
                        available = cmp.get("status") in ("ahead", "diverged") and bool(behind)
                        notes = [((c.get("commit") or {}).get("message") or "").splitlines()[0][:200]
                                 for c in reversed(cmp.get("commits") or [])][:15]
                    except UpdateError:
                        available = False  # GitHub doesn't know this version (changes not pushed): nothing to get
            with self._lock:
                self.state.update(latest=latest, available=available, notes=notes, behind=behind,
                                  checked_at=time.time())
        except UpdateError as e:
            with self._lock:
                self.state.update(error=str(e), checked_at=time.time())
        except (ValueError, KeyError, TypeError):
            with self._lock:
                self.state.update(error="GitHub's answer didn't make sense; try again later.", checked_at=time.time())
        finally:
            with self._lock:
                self.state["checking"] = False
        return self.status()

    def check_in_background(self):
        with self._lock:
            if self.state["checking"]:
                return
            self.state["checking"] = True
        threading.Thread(target=self.check, name="update-check", daemon=True).start()

    def status(self):
        with self._lock:
            out = dict(self.state)
        out.update(current=self.current(), repo=self.repo)
        return out

    # ---------- installing ----------
    def install(self):
        """Installs the version found by the last check. The caller restarts the app afterwards."""
        latest = self.state.get("latest")
        if not latest:
            raise UpdateError("Check for updates first.")
        if self.is_git():
            self._install_git()
        else:
            self._install_zip(latest)
        self._current = None
        return self.current()

    def _install_git(self):
        if self._git("status", "--porcelain", "--untracked-files=no", timeout=30):
            raise UpdateError("This copy has changes that aren't committed, so it wasn't updated. "
                              "Commit or undo them, or update with git yourself.")
        branch = self._git("rev-parse", "--abbrev-ref", "HEAD", timeout=10)
        if branch != BRANCH:
            raise UpdateError(f"This copy is on the branch \"{branch}\", not {BRANCH}; update it with git yourself.")
        self._git("fetch", f"https://github.com/{self.repo}.git", BRANCH)
        try:
            self._git("merge", "--ff-only", "FETCH_HEAD")
        except UpdateError:
            raise UpdateError("This copy has its own commits, so it can't simply move to GitHub's version. "
                              "Update with git yourself.") from None

    def _install_zip(self, latest):
        data = self.get(f"https://codeload.github.com/{self.repo}/zip/{latest['commit']}", limit=MAX_ZIP)
        try:
            archive = zipfile.ZipFile(io.BytesIO(data))
        except zipfile.BadZipFile:
            raise UpdateError("The download from GitHub was damaged; nothing was changed.") from None
        files = {}
        for info in archive.infolist():
            parts = PurePosixPath(info.filename).parts
            if info.is_dir() or len(parts) < 2:
                continue
            rel = PurePosixPath(*parts[1:])  # drop "EasyCanvas-<commit>/"
            if rel.is_absolute() or ".." in rel.parts or ":" in str(rel) or "\\" in info.filename:
                raise UpdateError("The download from GitHub had a strange file name; nothing was changed.")
            if (info.external_attr >> 16) & 0o170000 == 0o120000:
                continue  # links: never followed or made
            if _protected(str(rel)):
                continue
            if info.file_size > MAX_ZIP:
                raise UpdateError("A file in the download is too large; nothing was changed.")
            files[str(rel)] = archive.read(info)
        if "canvas-app/app.py" not in files:
            raise UpdateError("The download doesn't look like this app; nothing was changed.")
        # everything is read and checked: now write, each file replaced in one step
        for rel, content in files.items():
            target = self.root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp = target.with_name(target.name + ".updating")
            tmp.write_bytes(content)
            os.replace(tmp, target)
        try:
            old = set(json.loads((self.root / MANIFEST_FILE).read_text(encoding="utf-8")))
        except (OSError, ValueError):
            old = set()
        for rel in sorted(old - set(files)):
            if not _protected(rel) and ".." not in PurePosixPath(rel).parts:
                try:
                    (self.root / rel).unlink()
                except OSError:
                    pass
        (self.root / MANIFEST_FILE).write_text(json.dumps(sorted(files)), encoding="utf-8")
        (self.root / VERSION_FILE).write_text(json.dumps({"commit": latest["commit"], "date": latest.get("date"),
                                                          "installed_at": time.time()}), encoding="utf-8")
