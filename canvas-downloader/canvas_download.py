#!/usr/bin/env python3
"""Download everything you can see in a Canvas course, for offline use.

Saves module files, the Files area, pages, the syllabus, assignments (with your own submission, grade and
feedback), quiz descriptions, discussions, announcements, Canvas recordings and, with --videos, linked
videos (YouTube, Vimeo, Panopto, Kaltura ...) via yt-dlp. Open index.html in the course folder afterwards.

    python canvas_download.py              (asks for the course address and your sign-in)
    python canvas_download.py https://canvas.example.edu/courses/12345
    python canvas_download.py --list --base https://canvas.example.edu
"""
import argparse
import getpass
import json
import os
import re
import sys
from collections import Counter
from pathlib import Path

from canvas_api import Canvas, CanvasError, SignInError
from canvas_util import safe_name, write_text
from export_content import ContentMixin
from export_files import FilesMixin
from export_kaltura import KalturaMixin
from export_modules import ModulesMixin

COURSE_URL = re.compile(r"^(https?://[^/]+)/courses/(\d+)")


class CourseExporter(FilesMixin, ContentMixin, ModulesMixin, KalturaMixin):
    def __init__(self, api, course_id, out_dir, opts, root=None):
        self.api, self.cid, self.opts = api, int(course_id), opts
        if root is None:
            self.course = api.get(f"courses/{self.cid}", {"include[]": ["syllabus_body", "term"]})
            self.course_name = self.course.get("name") or f"Course {self.cid}"
            self.root = Path(out_dir) / safe_name(self.course_name, 80)
        else:  # --videos-only: an already downloaded course folder, no Canvas needed
            self.course, self.root = {}, Path(root)
            self.course_name = self.root.name
        self.folders, self.file_meta, self.local_files, self.area_files = {}, {}, {}, []
        self.media_done, self.wanted_media = set(), set()
        self.pages_done, self.wanted_pages = {}, set()
        self.assignments, self.assign_done, self.quiz_done, self.disc_done = {}, {}, {}, {}
        self.claimed, self.saved, self.modules, self.syllabus = {}, {}, [], None
        self.video_urls, self.links = {}, {}
        self.notes, self.problems, self.stats = [], [], Counter()

    def note(self, msg):
        print(f"   note: {msg}")
        self.notes.append(msg)

    def problem(self, msg):
        print(f"   ! {msg}")
        self.problems.append(msg)

    def remember(self, section, title, path):
        self.saved.setdefault(section, []).append((title, path))

    def save_json(self, name, data):
        write_text(self.root / "_data" / name, json.dumps(data, indent=2, ensure_ascii=False))

    def run(self):
        print(f"\n### {self.course_name}\n    saving to {self.root}")
        self.save_json("course.json", self.course)
        self.load_file_index()
        self.export_modules()
        self.export_syllabus()
        self.export_pages()
        self.export_assignments()
        self.export_discussions()
        self.export_wanted_pages()
        if not self.opts.only_linked_files:
            self.export_files_area()
        self.export_media()
        self.export_videos()
        self.write_index()
        s = self.stats
        print(f"\nDone: {s['downloaded']} files downloaded, {s['skipped']} already there, {s['pages']} pages, "
              f"{s['assignments']} assignments, {s['discussions']} discussions, {s['announcements']} "
              f"announcements, {len(self.problems)} problems" + (" (see problems.txt)" if self.problems else ""))
        print(f"Open: {self.root / 'index.html'}")


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description="Download everything you can see in Canvas course(s).")
    ap.add_argument("courses", nargs="*", help="course address(es), e.g. https://canvas.example.edu/courses/12345")
    ap.add_argument("--base", help="Canvas address, e.g. https://canvas.example.edu (for --list or bare ids)")
    ap.add_argument("--list", action="store_true", help="list your courses with their ids, then stop")
    ap.add_argument("--out", default=str(Path.home() / "Documents" / "Canvas"),
                    help="where to save (default: %(default)s)")
    ap.add_argument("--token-file", help="read the access token from this file (default: CANVAS_TOKEN or a prompt)")
    ap.add_argument("--cookie-file", help="sign in with a browser Cookie header saved in this file instead")
    ap.add_argument("--videos", action="store_true", help="also download linked videos with yt-dlp")
    ap.add_argument("--cookies-from-browser", metavar="BROWSER",
                    help="let yt-dlp use your browser login for school-hosted videos, e.g. firefox")
    ap.add_argument("--skip-youtube", action="store_true", help="with --videos: leave out YouTube videos")
    ap.add_argument("--videos-only", metavar="COURSE_FOLDER",
                    help="only download the videos listed in an already downloaded course folder (no sign-in)")
    ap.add_argument("--video-height", type=int, default=720,
                    help="highest video resolution to download with --videos (default: %(default)s)")
    ap.add_argument("--max-mb", type=float, help="skip files larger than this many MB")
    ap.add_argument("--only-linked-files", action="store_true",
                    help="skip Files-area files that nothing in the course links to")
    ap.add_argument("--no-submissions", action="store_true",
                    help="don't save your own submissions, grades and feedback")
    return ap.parse_args(argv)


def credentials(opts):
    if opts.cookie_file:
        return _sign_in(Path(opts.cookie_file).read_text(encoding="utf-8-sig"), cookie=True)
    if opts.token_file:
        return {"token": Path(opts.token_file).read_text(encoding="utf-8-sig").strip()}
    if os.environ.get("CANVAS_TOKEN"):
        return {"token": os.environ["CANVAS_TOKEN"]}
    print("Paste your Canvas access token, or the cookie value copied from your browser (see README).")
    secret = getpass.getpass("Nothing is shown while you paste; press Enter when done: ").strip()
    if not secret:
        raise SystemExit("Nothing was pasted.")
    return _sign_in(secret)


def _sign_in(secret, cookie=False):
    secret = secret.strip()
    if not cookie and re.match(r"^\d+~\w+$", secret):  # access tokens look like 1234~AbC...
        return {"token": secret}
    if "=" not in secret:  # only the value of the canvas_session cookie (e.g. from the Storage tab)
        secret = "canvas_session=" + secret
    return {"cookie": secret}


def _with_scheme(url):
    return url if url.startswith(("http://", "https://")) else "https://" + url


def list_courses(api):
    found = {}
    for params in ({}, {"enrollment_state": "completed"}):
        try:
            for c in api.get_all("courses", {"include[]": ["term"], **params}):
                if c.get("name"):
                    found[c["id"]] = c
        except CanvasError as e:
            print(f"Could not list courses: {e}")
    for c in sorted(found.values(), key=lambda c: c["id"]):
        term = (c.get("term") or {}).get("name") or ""
        print(f"{c['id']:>9}  {c['name']}" + (f"   [{term}]" if term else ""))
    print(f"\nDownload one with:  python canvas_download.py {api.base}/courses/<id>")


def videos_only(opts):
    """Download the videos listed in an already downloaded course folder. Needs no Canvas sign-in."""
    root = Path(opts.videos_only).expanduser()
    if not (root / "videos.txt").is_file():
        raise SystemExit(f"There is no videos.txt in {root}. Download the course first.")
    opts.videos = True
    ex = CourseExporter(Canvas("https://canvas.invalid"), 0, None, opts, root=root)
    for line in (root / "videos.txt").read_text(encoding="utf-8").splitlines()[1:]:
        url, title, source, how = (line.split("\t") + [""] * 4)[:4]
        if url:
            ex.video_urls[url] = (title, source, how == "yt-dlp")
    try:
        ex.export_videos()
    except KeyboardInterrupt:
        raise SystemExit("\nStopped. Run the same command again to continue where it left off.")
    finally:
        if ex.problems:
            with open(root / "problems.txt", "a", encoding="utf-8") as f:
                f.writelines(f"Videos: {p}\n" for p in ex.problems)
    print(f"\nDone: {ex.stats['downloaded']} videos downloaded, {ex.stats['skipped']} already there, "
          f"{len(ex.problems)} problems" + (" (added to problems.txt)" if ex.problems else ""))


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")  # odd characters in titles must not crash the console
        except AttributeError:
            pass
    opts = parse_args(argv)
    if opts.videos_only:
        return videos_only(opts)
    courses = opts.courses
    if not courses and not opts.base:
        try:
            courses = [input("Paste the course address from your browser "
                             "(like https://canvas.school.se/courses/12345): ")]
        except EOFError:
            courses = []
    base = _with_scheme(opts.base.strip().rstrip("/")) if opts.base else None
    ids = []
    for c in (c.strip() for c in courses):
        if not c:
            continue
        if c.isdigit():
            ids.append(int(c))
            continue
        c = _with_scheme(c)
        m = COURSE_URL.match(c)
        if m:
            base = base or m.group(1)
            ids.append(int(m.group(2)))
        elif re.match(r"^https?://[^/]+/?$", c):
            base = base or c.rstrip("/")
        else:
            raise SystemExit(f"Not a course address: {c}")
    if not base:
        raise SystemExit("Give a course address like https://canvas.example.edu/courses/12345 "
                         "(or: --list --base https://canvas.example.edu).")
    api = Canvas(base, **credentials(opts))
    try:
        me = api.get("users/self")
    except (CanvasError, SignInError) as e:
        raise SystemExit(f"Canvas did not accept the sign-in ({e}).\n"
                         "Check that you pasted the whole token or cookie value, and that the address is right.")
    print(f"Signed in to {base} as {me.get('name')}")
    if opts.list or not ids:
        list_courses(api)
        return
    try:
        for cid in ids:
            try:
                CourseExporter(api, cid, Path(opts.out).expanduser(), opts).run()
            except CanvasError as e:
                print(f"!! Course {cid} could not be downloaded: {e}")
    except KeyboardInterrupt:
        raise SystemExit("\nStopped. Run the same command again to continue where it left off.")
    except SignInError as e:
        raise SystemExit(f"\nStopped: {e}.\nCopy a fresh cookie value (or token) and run the same command again. "
                         "Files already saved are kept and skipped.")


if __name__ == "__main__":
    main()
