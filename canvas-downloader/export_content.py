"""Pages, assignments (with your own submission), quizzes, discussions, announcements and the syllabus."""
import html
from urllib.parse import parse_qs, quote, unquote, urlparse

from canvas_api import CanvasError
from canvas_util import (ATTR_URL, FILE_ID, MEDIA_ATTACHMENT, MEDIA_OBJECT, PAGE_SLUG, fmt_date, html_page,
                         looks_like_video, rel_link, safe_name, strip_tags, write_text)


def _canvas_link(url):
    return f'<a href="{html.escape(url)}">Open in Canvas</a>' if url else ""


def _locked(item, default):
    return f"<p><i>{html.escape(strip_tags(item.get('lock_explanation')) or default)}</i></p>"


class ContentMixin:
    # ---------- links inside Canvas HTML ----------
    def localize_html(self, body, html_file, files_dir):
        """Save what the HTML links to (files, images, other pages) and point links at the local copies."""
        if not body:
            return ""
        self.wanted_media.update(MEDIA_OBJECT.findall(body))

        def fix(m):
            prefix, q, raw = m.groups()
            url = html.unescape(raw).strip()
            new = self._local_url(url, html_file, files_dir)
            return m.group(0) if new == url else f"{prefix}{q}{html.escape(new)}{q}"

        return ATTR_URL.sub(fix, body)

    def _local_url(self, url, html_file, files_dir):
        u = urlparse(url)
        if u.scheme not in ("", "http", "https") or not u.path:
            return url  # mailto:, data:, #anchors ...
        if u.netloc and u.netloc.lower() != self.api.host:
            if looks_like_video(url):
                self.add_video("", url, html_file.stem)
            return url
        m = FILE_ID.search(u.path) or MEDIA_ATTACHMENT.search(u.path)
        if m:
            local = self.ensure_file(m.group(1), files_dir)
            return rel_link(local, html_file) if local else self.api.base + u.path
        m = PAGE_SLUG.search(u.path)
        if m and int(m.group(1)) == self.cid:
            slug = unquote(m.group(2))
            self.wanted_pages.add(slug)
            return rel_link(self.page_path(slug), html_file) + (f"#{u.fragment}" if u.fragment else "")
        online = self.api.base + url if url.startswith("/") else url
        if "external_tools/retrieve" in u.path:  # an LTI tool embed, e.g. Kaltura/Panopto/YouTube
            inner = (parse_qs(u.query).get("url") or [""])[0]
            if looks_like_video(inner):
                public = not any(h in inner.lower() for h in ("kaltura", "panopto", "mediasite"))
                self.add_video("", inner if public else online, html_file.stem, downloadable=public)
        return online

    # ---------- pages ----------
    def page_path(self, slug):
        return self.root / "Pages" / (safe_name(slug, 100) + ".html")

    def export_page(self, slug):
        slug = unquote(slug)
        if slug in self.pages_done:
            return self.pages_done[slug]
        path = self.pages_done[slug] = self.page_path(slug)
        try:
            page = self.api.get(f"courses/{self.cid}/pages/{quote(slug, safe='')}")
        except CanvasError as e:
            self.problem(f"Page '{slug}' could not be read: {e}")
            self.pages_done[slug] = None
            return None
        title = page.get("title") or slug
        body = page.get("body") or _locked(page, "This page is empty.")
        bits = [f"Updated {fmt_date(page['updated_at'])}" if page.get("updated_at") else "",
                _canvas_link(page.get("html_url"))]
        body = self.localize_html(body, path, self.root / "Pages" / "_files")
        write_text(path, html_page(title, body, " · ".join(b for b in bits if b)))
        self.remember("Pages", title, path)
        self.stats["pages"] += 1
        return path

    def export_pages(self):
        try:
            pages = self.api.get_all(f"courses/{self.cid}/pages", {"sort": "title"})
        except CanvasError as e:
            self.note(f"The Pages list is closed to students here ({e.status}); linked pages are still saved.")
            pages = []
        self.save_json("pages.json", pages)
        todo = [p["url"] for p in pages if p.get("url") and unquote(p["url"]) not in self.pages_done]
        if todo:
            print(f"\n== Pages: {len(todo)} not already saved via modules")
        for slug in todo:
            self.export_page(slug)
        self.export_wanted_pages()

    def export_wanted_pages(self):
        """Pages that other pages link to (students often can't list pages directly)."""
        while True:
            todo = [s for s in self.wanted_pages if s not in self.pages_done]
            if not todo:
                return
            for slug in todo:
                self.export_page(slug)

    # ---------- assignments, submissions, quizzes ----------
    def export_assignments(self):
        try:
            items = self.api.get_all(f"courses/{self.cid}/assignments", {"order_by": "due_at"})
        except CanvasError as e:
            self.note(f"The assignment list is not available ({e.status}).")
            items = []
        self.save_json("assignments.json", items)
        for a in items:
            self.assignments[a["id"]] = a
        todo = [a["id"] for a in items if a["id"] not in self.assign_done]
        if todo:
            print(f"\n== Assignments: {len(todo)}")
        for aid in todo:
            self.export_assignment(aid)

    def export_assignment(self, aid):
        aid = int(aid)
        if aid in self.assign_done:
            return self.assign_done[aid]
        self.assign_done[aid] = None
        a = self.assignments.get(aid)
        if a is None:
            try:
                a = self.assignments[aid] = self.api.get(f"courses/{self.cid}/assignments/{aid}")
            except CanvasError as e:
                self.problem(f"Assignment {aid} could not be read: {e}")
                return None
        name = a.get("name") or f"Assignment {aid}"
        folder = self.claim(self.root / "Assignments" / safe_name(name, 80), ("assignment", aid))
        path = self.assign_done[aid] = folder / "assignment.html"
        bits = [f"Due {fmt_date(a['due_at'])}" if a.get("due_at") else "No due date",
                f"{a['points_possible']:g} points" if a.get("points_possible") is not None else "",
                "Submit as: " + html.escape(", ".join(a.get("submission_types") or []).replace("_", " ")),
                _canvas_link(a.get("html_url"))]
        body = self.localize_html(a.get("description") or _locked(a, "No description."), path, folder)
        if not self.opts.no_submissions:
            body += self.export_submission(a, folder, path)
        write_text(path, html_page(name, body, " · ".join(b for b in bits if b and b != "Submit as: ")))
        self.remember("Assignments", name, path)
        self.stats["assignments"] += 1
        return path

    def export_submission(self, a, folder, html_file):
        """Your own submission, grade, feedback comments and their files."""
        try:
            sub = self.api.get(f"courses/{self.cid}/assignments/{a['id']}/submissions/self",
                               {"include[]": ["submission_comments"]})
        except CanvasError:
            return ""
        comments = (sub or {}).get("submission_comments") or []
        if not sub or (sub.get("workflow_state") == "unsubmitted" and not comments and sub.get("score") is None):
            return ""
        sdir = folder / "My submission"
        info = [f"Submitted {fmt_date(sub['submitted_at'])}" if sub.get("submitted_at") else "",
                "late" if sub.get("late") else "",
                f"Grade: {html.escape(str(sub['grade']))}" if sub.get("grade") is not None else "",
                f"Score: {sub['score']:g}" if sub.get("score") is not None else ""]
        out = ["<h2>My submission</h2>", f'<p class="meta">{" · ".join(i for i in info if i)}</p>']
        if sub.get("body"):
            out.append(self.localize_html(sub["body"], html_file, sdir))
        if sub.get("url"):
            out.append(f'<p><a href="{html.escape(sub["url"])}">{html.escape(sub["url"])}</a></p>')
        files = "".join(self._file_li(att, sdir, html_file) for att in sub.get("attachments") or [])
        if files:
            out.append(f"<ul>{files}</ul>")
        if comments:
            out.append("<h3>Feedback comments</h3>")
        for c in comments:
            cf = "".join(self._file_li(att, sdir / "Comment files", html_file) for att in c.get("attachments") or [])
            out.append(f'<div class="entry"><p class="meta"><b>{html.escape(c.get("author_name") or "")}</b> · '
                       f'{fmt_date(c.get("created_at"))}</p><p style="white-space:pre-wrap">'
                       f'{html.escape(c.get("comment") or "")}</p>{f"<ul>{cf}</ul>" if cf else ""}</div>')
        self.stats["submissions"] += 1
        return "\n".join(out)

    def _file_li(self, att, folder, html_file):
        if att.get("url"):
            local = self.download_file(att, folder)
        else:
            local = self.ensure_file(att["id"], folder) if att.get("id") else None
        return f'<li><a href="{rel_link(local, html_file)}">{html.escape(local.name)}</a></li>' if local else ""

    def export_quiz(self, qid):
        qid = int(qid)
        if qid in self.quiz_done:
            return self.quiz_done[qid]
        self.quiz_done[qid] = None
        try:
            q = self.api.get(f"courses/{self.cid}/quizzes/{qid}")
        except CanvasError as e:
            self.problem(f"Quiz {qid} could not be read: {e}")
            return None
        title = q.get("title") or f"Quiz {qid}"
        path = self.quiz_done[qid] = self.claim(self.root / "Quizzes" / (safe_name(title, 90) + ".html"),
                                                ("quiz", qid))
        bits = [f"Due {fmt_date(q['due_at'])}" if q.get("due_at") else "",
                f"{q['points_possible']:g} points" if q.get("points_possible") is not None else "",
                f"{q['question_count']} questions" if q.get("question_count") else "",
                f"time limit {q['time_limit']} min" if q.get("time_limit") else "",
                _canvas_link(q.get("html_url"))]
        body = self.localize_html(q.get("description") or "", path, self.root / "Quizzes" / "_files")
        body += ('<p class="meta">Canvas does not give students the quiz questions through its API, '
                 "so only the description is saved here.</p>")
        write_text(path, html_page(title, body, " · ".join(b for b in bits if b)))
        self.remember("Quizzes", title, path)
        return path

    # ---------- discussions and announcements ----------
    def export_discussions(self):
        for announcements in (False, True):
            label = "Announcements" if announcements else "Discussions"
            params = {"only_announcements": "true"} if announcements else {}
            try:
                topics = self.api.get_all(f"courses/{self.cid}/discussion_topics", params)
            except CanvasError as e:
                self.note(f"{label} are not available ({e.status}).")
                continue
            self.save_json(f"{label.lower()}.json", topics)
            todo = [t for t in topics if t["id"] not in self.disc_done]
            if todo:
                print(f"\n== {label}: {len(todo)}")
            for t in todo:
                self.export_discussion(t["id"], t, announcements)

    def export_discussion(self, tid, topic=None, announcement=False):
        tid = int(tid)
        if tid in self.disc_done:
            return self.disc_done[tid]
        self.disc_done[tid] = None
        if topic is None:
            try:
                topic = self.api.get(f"courses/{self.cid}/discussion_topics/{tid}")
            except CanvasError as e:
                self.problem(f"Discussion {tid} could not be read: {e}")
                return None
        section = "Announcements" if announcement or topic.get("is_announcement") else "Discussions"
        title = topic.get("title") or f"Topic {tid}"
        stem = f"{(topic.get('posted_at') or '')[:10]} {title}".strip() if section == "Announcements" else title
        path = self.disc_done[tid] = self.claim(self.root / section / (safe_name(stem, 90) + ".html"),
                                                ("topic", tid))
        files_dir = self.root / section / "_files"
        author = (topic.get("author") or {}).get("display_name") or topic.get("user_name") or ""
        bits = [html.escape(author), fmt_date(topic.get("posted_at")), _canvas_link(topic.get("html_url"))]
        body = self.localize_html(topic.get("message") or _locked(topic, ""), path, files_dir)
        files = "".join(self._file_li(att, files_dir, path) for att in topic.get("attachments") or [])
        if files:
            body += f"<h3>Attachments</h3><ul>{files}</ul>"
        body += self._replies(tid, path, files_dir)
        write_text(path, html_page(title, body, " · ".join(b for b in bits if b)))
        self.remember(section, stem, path)
        self.stats[section.lower()] += 1
        return path

    def _replies(self, tid, path, files_dir):
        try:
            view = self.api.get(f"courses/{self.cid}/discussion_topics/{tid}/view")
        except CanvasError:
            return ""  # e.g. "you must post before you can see replies"
        entries = (view or {}).get("view") or []
        if not entries:
            return ""
        people = {p.get("id"): p.get("display_name") for p in view.get("participants") or []}
        return "<h2>Replies</h2>\n" + self._entries(entries, people, path, files_dir, 0)

    def _entries(self, entries, people, path, files_dir, depth):
        out = []
        for e in entries:
            if e.get("deleted"):
                continue
            who = html.escape(people.get(e.get("user_id")) or e.get("user_name") or "Unknown")
            msg = self.localize_html(e.get("message") or "", path, files_dir)
            atts = e.get("attachments") or ([e["attachment"]] if e.get("attachment") else [])
            files = "".join(self._file_li(a, files_dir, path) for a in atts)
            indent = f' style="margin-left:{min(depth, 6) * 1.5}em"' if depth else ""
            out.append(f'<div class="entry"{indent}><p class="meta"><b>{who}</b> · {fmt_date(e.get("created_at"))}'
                       f'</p>{msg}{f"<ul>{files}</ul>" if files else ""}</div>')
            if e.get("replies"):
                out.append(self._entries(e["replies"], people, path, files_dir, depth + 1))
        return "\n".join(out)

    # ---------- syllabus ----------
    def export_syllabus(self):
        body = self.course.get("syllabus_body")
        if not body:
            return
        path = self.root / "Syllabus.html"
        body = self.localize_html(body, path, self.root / "Files" / "_linked")
        write_text(path, html_page(f"Syllabus: {self.course_name}", body))
        self.syllabus = path
