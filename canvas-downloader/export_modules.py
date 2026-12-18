"""Modules in course order, external links, video downloads via yt-dlp, and the offline index.html."""
import html
import os
import shutil
import subprocess
import sys
from datetime import date
from urllib.parse import parse_qs, urlparse

from canvas_api import CanvasError
from canvas_util import html_page, long_path, looks_like_video, rel_link, safe_name, write_text


def _ytdlp():
    exe = shutil.which("yt-dlp")
    if exe:
        return [exe]
    try:
        import yt_dlp  # noqa: F401
    except ImportError:
        return None
    return [sys.executable, "-m", "yt_dlp"]


class ModulesMixin:
    def export_modules(self):
        try:
            modules = self.api.get_all(f"courses/{self.cid}/modules", {"include[]": ["items", "content_details"]})
        except CanvasError as e:
            self.note(f"Modules are not available ({e.status}).")
            return
        for m in modules:
            if m.get("items") is None or len(m["items"]) < (m.get("items_count") or 0):
                try:
                    m["items"] = self.api.get_all(f"courses/{self.cid}/modules/{m['id']}/items",
                                                  {"include[]": ["content_details"]})
                except CanvasError as e:
                    self.problem(f"Items of module '{m.get('name')}' could not be read: {e}")
                    m["items"] = []
        self.modules = modules
        self.save_json("modules.json", modules)
        print(f"\n== Modules: {len(modules)}")
        for i, m in enumerate(modules, 1):
            print(f"   {i:02d} {m.get('name')}")
            folder = self.root / "Modules" / safe_name(f"{i:02d} {m.get('name') or 'Module'}", 80)
            for item in m["items"]:
                item["_local"] = self.export_module_item(item, folder)

    def export_module_item(self, item, folder):
        kind, title = item.get("type"), item.get("title") or ""
        try:
            if kind == "File":
                return self.ensure_file(item["content_id"], folder, prefer_fallback=True)
            if kind == "Page":
                return self.export_page(item["page_url"])
            if kind == "Assignment":
                return self.export_assignment(item["content_id"])
            if kind == "Discussion":
                return self.export_discussion(item["content_id"])
            if kind == "Quiz":
                return self.export_quiz(item["content_id"])
            if kind == "ExternalUrl":
                url = item.get("external_url") or ""
                if looks_like_video(url):
                    self.add_video(title, url, folder.name)
                else:
                    self.add_link(title, url, folder.name)
            elif kind == "ExternalTool":
                self.add_link(title, item.get("html_url") or "", "tool inside Canvas, open while logged in")
        except (CanvasError, KeyError) as e:
            self.problem(f"Module item '{title}' ({kind}) could not be saved: {e}")
        return None

    def add_video(self, title, url, source, downloadable=True):
        if url and url not in self.video_urls:
            self.video_urls[url] = (title, source, downloadable)

    def add_link(self, title, url, source):
        if url and url not in self.links:
            self.links[url] = (title or url, source)

    def export_videos(self):
        if not self.video_urls:
            return
        rows = [f"{url}\t{title}\t{src}\t{'yt-dlp' if ok else 'open in browser'}"
                for url, (title, src, ok) in self.video_urls.items()]
        write_text(self.root / "videos.txt", "url\ttitle\tfound in\thow\n" + "\n".join(rows) + "\n")
        todo = [u for u, (_, _, ok) in self.video_urls.items() if ok]
        print(f"\n== Videos: {len(self.video_urls)} linked/embedded videos (listed in videos.txt)")
        if not todo:
            return
        if not self.opts.videos:
            print("   Add --videos to download them.")
            return
        todo = self.export_kaltura(todo)  # Kaltura videos are fetched directly, without yt-dlp
        if self.opts.skip_youtube:
            todo = [u for u in todo if not urlparse(u).netloc.lower().endswith(("youtube.com", "youtu.be"))]
        if not todo:
            return
        cmd = _ytdlp()
        if not cmd:
            self.problem(f"{len(todo)} videos skipped: yt-dlp is not installed "
                         '(python -m pip install -U "yt-dlp[default]").')
            return
        vdir = self.root / "Videos"
        os.makedirs(long_path(vdir), exist_ok=True)
        if not shutil.which("ffmpeg"):
            print("   note: ffmpeg is not installed, so YouTube videos come in lower quality (often 360p).\n"
                  "         Install it with:  winget install Gyan.FFmpeg   (then open a new terminal)")
        cmd += ["--no-overwrites", "--windows-filenames", "--ignore-errors",
                "-S", f"res:{self.opts.video_height}", "--download-archive", str(vdir / "downloaded.txt")]
        if self.opts.cookies_from_browser:
            cmd += ["--cookies-from-browser", self.opts.cookies_from_browser]
        for url in todo:
            title, source, _ = self.video_urls[url]
            folder = safe_name(source, 80)  # one folder per module/page; playlists keep their order
            out = vdir / folder / "%(playlist_index&{:02d} - |)s%(title).90B [%(id)s].%(ext)s"
            # a teacher's playlist link (list=PL...) means the whole playlist; other lists (mixes) don't
            whole = (parse_qs(urlparse(url).query).get("list") or [""])[0].startswith("PL")
            print(f"   [video] {title or url}  ->  Videos\\{folder}")
            args = ["--yes-playlist" if whole else "--no-playlist", "-o", str(out), url]
            if subprocess.run(cmd + args).returncode != 0:
                self.problem(f"Video not (fully) downloaded, it may need --cookies-from-browser: {url}")
        self.remember("Videos", "Downloaded videos folder", vdir)

    def write_index(self):
        p = self.root / "index.html"

        def link(target, label):
            if target:
                return f'<a href="{rel_link(target, p)}">{html.escape(label)}</a>'
            return f'{html.escape(label)} <span class="meta">(not downloaded)</span>'

        def online(url, label):
            return f'<a href="{html.escape(url)}">{html.escape(label)}</a> <span class="meta">(online)</span>'

        course_url = f"{self.api.base}/courses/{self.cid}"
        out = [f'<p class="meta">Saved {date.today()} from <a href="{course_url}">{course_url}</a></p>']
        top = [link(self.syllabus, "Syllabus")] if self.syllabus else []
        for folder in ("Files", "Modules", "Videos"):
            if os.path.isdir(long_path(self.root / folder)):
                top.append(link(self.root / folder, f"{folder} folder"))
        if top:
            out.append("<p>" + " · ".join(top) + "</p>")
        if self.modules:
            out.append("<h2>Modules</h2>")
        for m in self.modules:
            out.append(f"<h3>{html.escape(m.get('name') or '')}</h3><ul>")
            for it in m.get("items") or []:
                kind, label = it.get("type") or "", it.get("title") or ""
                pad = f' style="margin-left:{(it.get("indent") or 0) * 1.5}em"'
                if kind == "SubHeader":
                    out.append(f"<li{pad}><b>{html.escape(label)}</b></li>")
                    continue
                if kind in ("ExternalUrl", "ExternalTool"):
                    target = online(it.get("external_url" if kind == "ExternalUrl" else "html_url") or "", label)
                else:
                    target = link(it.get("_local"), label)
                out.append(f'<li{pad}><span class="tag">{html.escape(kind)}</span>{target}</li>')
            out.append("</ul>")
        for section in ("Pages", "Assignments", "Quizzes", "Discussions", "Announcements", "Media", "Videos"):
            entries = sorted(self.saved.get(section) or [], key=lambda e: e[0].lower(),
                             reverse=section == "Announcements")
            if entries:
                out.append(f"<h2>{section} ({len(entries)})</h2><ul>")
                out += [f"<li>{link(path, title)}</li>" for title, path in entries]
                out.append("</ul>")
        if self.video_urls or self.links:
            out.append("<h2>Videos and links</h2><ul>")
            for url, (title, src, _) in self.video_urls.items():
                out.append(f'<li><span class="tag">video</span>{online(url, title or url)} '
                           f'<span class="meta">{html.escape(src)}</span></li>')
            for url, (title, src) in self.links.items():
                out.append(f'<li><span class="tag">link</span>{online(url, title)} '
                           f'<span class="meta">{html.escape(src)}</span></li>')
            out.append("</ul>")
        issues = self.notes + self.problems
        if issues:
            out.append("<h2>Notes and things that could not be saved</h2><ul>")
            out += [f"<li>{html.escape(x)}</li>" for x in issues]
            out.append("</ul>")
            write_text(self.root / "problems.txt", "\n".join(issues) + "\n")
        write_text(p, html_page(self.course_name, "\n".join(out)))
