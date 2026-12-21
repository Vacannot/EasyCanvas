"""AI help for one course at a time: find which task each file belongs to.

Teachers often put files in odd places: the instructions for "Inlämningsuppgift 4" in a module called
"Week 2", or in a folder nobody looks in. For a course the user has pointed the AI at (and only then), the
user can press "Find where files belong": the app sends the course's task names and file names (with where
each sits in the course) to the AI provider set up in Settings, and stores the links the AI is fairly sure
about. Task pages then show those files under "Material for this task", marked as AI suggestions with the
AI's reason, and each can be removed. A removed link stays removed when the AI is asked again.

Rules:
- The AI only ever sees courses in the opt-in list (data/ai.json, "courses"). Nothing runs in the
  background: a run starts only when the user presses the button.
- Before the first run for a course, the page shows the exact text that will be sent, and the user agrees.
  By default only names are sent; the first lines of each task's description only if the user ticks that.
- Never the token or grades. The files themselves only for courses where the user also turned on "Let the AI read
  files you've downloaded" (a second, separate opt-in, "read_files" in data/ai.json): then the text of files the
  user already downloaded from that course (filetext.py) goes along with their names, here and in "Rank with AI".
  Nothing is downloaded for it.

The HTTP handlers at the bottom are plain functions taking the App (server.py calls handler(app, query,
body)), registered into App.GET/App.POST by app.py.
"""
import json
import threading
import time
from http import HTTPStatus

import ai
import content
import filetext
import zipnames
from concurrent.futures import ThreadPoolExecutor
import relevance
import settings
from server import _int

MAX_TASKS = 80          # tasks sent per course (nearest_tasks picks them when there are more)
MAX_FILES = 200         # files per question; bigger courses are asked in several parts
MAX_CHARS = 12000       # characters of file lines per question (command-line tools get the prompt as text)
MAX_DESC = 300          # characters of a task's description, when the user agrees to send them
MAX_FILE_TEXT = 600     # characters of a downloaded file's text per file, when the user lets the AI read files
MIN_SCORE = 5           # the AI's "maybe" and up are kept (they show under "Maybe related"); below is dropped
SURE = 8                # from here the AI is sure: the file goes in the task's main list, and gets a tab
SURE_POINTS = 60        # where it goes there, in the rules' points: after what the task links to (relevance.LINKED)
NO_REASON = "The AI thinks this belongs here."
ANSWER_TTL = 30 * 86400
ZIP_RETRY = 3 * 86400   # a zip that couldn't be looked inside is tried again after this

SYSTEM = (
    "You help a university student whose teachers often put course files in odd places. You get the "
    "course's tasks (assignments, labs, quizzes, projects) and its files, each with where it sits in the "
    "course. Find files that are clearly material for one specific task: its instructions, a template, "
    "data or code to start from, the lab PM, a hand-out it refers to. Answer with JSON only, no other text: "
    '{"links": [{"task": "t1", "file": "f1", "score": 8, "reason": "one short sentence"}]}. '
    "score: 10 = certainly belongs to this task, 5 = maybe. Include only links scoring 5 or more. A file "
    "may belong to more than one task. Leave out general course material (lecture slides, the syllabus, "
    "old exams) unless a task is clearly about it. Use only ids from the lists. Write each reason in "
    "English, under 20 words."
)


class Error(Exception):
    pass


STOPPED = "You stopped the AI on this course, so its answer wasn't used."
# held while a run saves its answer and while the user turns the AI off, so nothing is saved after Stop
saving = threading.Lock()


# ---------- which courses the AI may work on ----------
def _config():
    return ai._read_json(settings.AI_CONFIG_FILE)


def opted_in():
    """The course ids the user pointed the AI at."""
    return {c for c in _config().get("courses") or [] if isinstance(c, int)}


def set_opted_in(course_id, on):
    data = _config()
    courses = [c for c in data.get("courses") or [] if isinstance(c, int) and c != course_id]
    if on:
        courses.append(course_id)
    data["courses"] = sorted(courses)
    ai._write_json(settings.AI_CONFIG_FILE, data)


def reads_files(course_id):
    """Did the user also let the AI read the files they downloaded from this course? (Only with the course opted in.)"""
    return course_id in opted_in() and course_id in {c for c in _config().get("read_files") or [] if isinstance(c, int)}


def set_reads_files(course_id, on):
    data = _config()
    ids = [c for c in data.get("read_files") or [] if isinstance(c, int) and c != course_id]
    if on:
        ids.append(course_id)
    data["read_files"] = sorted(ids)
    ai._write_json(settings.AI_CONFIG_FILE, data)


def file_texts(cache, local_path, course_id, limit=MAX_FILE_TEXT):
    """{file id: text} of the files you downloaded from a course (empty unless you let the AI read them).
    local_path: Files.local_path (file id -> the downloaded copy, or None)."""
    if not reads_files(course_id) or local_path is None:
        return {}
    out = {}
    for d in cache.downloads().values():
        if d.get("course_id") != course_id or not filetext.readable(d.get("name")):
            continue
        try:
            path = local_path(d["file_id"])
        except Exception:  # a FileError for a path outside the data folder: skip it
            path = None
        t = filetext.text(path, d["name"], limit) if path else ""
        if t:
            out[d["file_id"]] = t
    return out


def zip_version(f):
    return f"{f.get('size')}|{f.get('modified_at') or f.get('updated_at')}"


def look_inside_zips(cache, files, course_id, on_progress=None):
    """Read the names inside the course's zip files that aren't known yet (or changed): from the copy you
    downloaded, or else by asking Canvas for only the zip's table of contents (zipnames.peek). Only called when
    the user starts an AI run on an opted-in course. Returns how many zips were looked at."""
    if files is None:
        return 0
    known = cache.zip_versions()
    now = time.time()
    todo = []
    for f in cache.course_graph(course_id)["files"]:
        if not f["name"].lower().endswith(".zip") or f["locked"]:
            continue
        version, checked, ok = known.get(f["id"], (None, 0, False))
        if version == zip_version(f) and (ok or now - checked < ZIP_RETRY):
            continue
        todo.append(f)
    if not todo:
        return 0
    api = [None]

    def one(f):
        try:
            path = files.local_path(f["id"])
        except Exception:
            path = None
        try:
            if path:
                names = zipnames.local(path)
            else:
                if api[0] is None:
                    api[0] = files.make_api()
                meta = files._meta(api[0], f["id"], course_id)
                if not meta.get("url") or meta.get("locked_for_user"):
                    raise zipnames.ZipNamesError("locked")
                names = zipnames.peek(lambda start, n: api[0].read_range(meta["url"], start, n), meta.get("size"))
        except Exception:  # a broken zip, a locked file, a network error: try again another day
            names = None
        cache.save_zip_names(f["id"], names, zip_version(f))

    done = 0
    with ThreadPoolExecutor(4) as pool:
        for _ in pool.map(one, todo):
            done += 1
            if on_progress:
                on_progress(done, len(todo))
    return len(todo)


def _agreement(course_id, more):
    cfg = ai.load_config()
    files = "|files" if reads_files(course_id) else ""
    # v2: the names inside zip files were added to what's sent, so earlier agreements are asked again
    return f"{ai._scope(cfg['provider'], cfg['base_url'])}|{course_id}|{'descriptions' if more else 'names'}{files}|v2"


def agreed(course_id, more):
    return _agreement(course_id, more) in (_config().get("course_agreed") or [])


def agree(course_id, more):
    data = _config()
    have = [a for a in data.get("course_agreed") or [] if isinstance(a, str)]
    key = _agreement(course_id, more)
    if key not in have:
        data["course_agreed"] = have + [key]
        ai._write_json(settings.AI_CONFIG_FILE, data)


def privacy_note(more, files=False):
    cfg = ai.load_config()
    preset = ai.PROVIDERS.get(cfg["provider"]) or {}
    if preset.get("kind") == "cli":
        where = f"is given to {preset['label'].split(' (')[0]}, which sends it to the AI service it uses"
    elif ai.urlparse(cfg["base_url"] or "").hostname in ai.LOCAL_HOSTS:
        where = "stays on this computer"
    else:
        where = f"is sent to {ai._host(cfg['base_url']) or 'the AI service'}"
    extra = " and the first lines of each task's description" if more else ""
    if files:
        tail = (", and the start of the text of each file you downloaded from this course (PDF, Word, PowerPoint, "
                "Excel, text and code files, and the list of what's in zip files). Your Canvas token and grades "
                "are never sent.")
    else:
        tail = ". Your Canvas token, your grades and your files themselves are never sent."
    return (f"Finding where this course's files belong {where}: the course's name, its task names (with kind, "
            f"due date and module){extra}, and its file names (with their module and folder, and for zip files the "
            f"names of the files inside){tail}")


# ---------- the question ----------
def _when(text):
    return (text or "")[:10]


def nearest_tasks(tasks, limit, now=None):
    """At most `limit` of a course's tasks: those still to come (soonest first), then those with no date, then the
    ones that were due most recently. In the order they came in, so the question stays the same from day to day."""
    if len(tasks) <= limit:
        return list(tasks)
    now = now or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    due = lambda t: t.get("due_at") or ""  # noqa: E731
    coming = sorted((t for t in tasks if due(t) >= now), key=due)
    undated = [t for t in tasks if not due(t)]
    past = sorted((t for t in tasks if due(t) and due(t) < now), key=due, reverse=True)
    keep = {t["id"] for t in (coming + undated + past)[:limit]}
    return [t for t in tasks if t["id"] in keep]


def build_prompts(course_name, graph, tasks, more=False, texts=None):
    """[(prompt text, {"t1": task id}, {"f1": file id})], one per part of a big course."""
    modules = {m["id"]: m["name"] for m in graph["modules"]}
    where = {}  # ("file", id) or ("task", id) -> module names
    task_of_item = {}
    for t in tasks:
        if t.get("quiz_id"):
            task_of_item[("Quiz", t["quiz_id"])] = t["id"]
        if t.get("discussion_id"):
            task_of_item[("Discussion", t["discussion_id"])] = t["id"]
        task_of_item[("Assignment", t["id"])] = t["id"]
    for it in graph["items"]:
        name = modules.get(it["module_id"])
        if not name:
            continue
        if it["type"] == "File":
            key = ("file", it["content_id"])
        elif (it["type"], it["content_id"]) in task_of_item:
            key = ("task", task_of_item[(it["type"], it["content_id"])])
        else:
            continue
        where.setdefault(key, [])
        if name not in where[key]:
            where[key].append(name)

    tasks = sorted(nearest_tasks(tasks, MAX_TASKS), key=lambda t: (t.get("due_at") is None, t.get("due_at") or "", t["name"]))
    tids, task_lines = {}, []
    for n, t in enumerate(tasks, 1):
        tid = f"t{n}"
        tids[tid] = t["id"]
        bits = [tid, t.get("kind") or "assignment", t["name"]]
        if t.get("due_at"):
            bits.append("due " + _when(t["due_at"]))
        if where.get(("task", t["id"])):
            bits.append("module: " + "; ".join(where[("task", t["id"])][:2]))
        if more:
            desc = " ".join(content.text(t.get("description") or "").split())
            if desc:
                bits.append("description: " + (desc[:MAX_DESC] + " …" if len(desc) > MAX_DESC else desc))
        task_lines.append(" | ".join(b.replace("\n", " ") for b in bits))

    files = sorted(graph["files"], key=lambda f: ((f.get("folder") or "").lower(), f["name"].lower()))
    parts, current, chars = [], [], 0
    for f in files:
        bits = [f["name"]]
        if where.get(("file", f["id"])):
            bits.append("module: " + "; ".join(where[("file", f["id"])][:2]))
        if f.get("folder"):
            bits.append("folder: " + f["folder"])
        if f.get("zip_names"):
            bits.append("contains: " + zipnames.summary(f["zip_names"]))
        if texts and texts.get(f["id"]):
            bits.append("text: " + texts[f["id"]])
        line = " | ".join(b.replace("\n", " ") for b in bits)
        if current and (len(current) >= MAX_FILES or chars + len(line) > MAX_CHARS):
            parts.append(current)
            current, chars = [], 0
        current.append((f["id"], line))
        chars += len(line)
    if current:
        parts.append(current)

    out = []
    for part in parts:
        fids, file_lines = {}, []
        for n, (file_id, line) in enumerate(part, 1):
            fid = f"f{n}"
            fids[fid] = file_id
            file_lines.append(f"{fid} | {line}")
        prompt = (f"Course: {course_name}\n\nTasks:\n" + "\n".join(task_lines)
                  + "\n\nFiles:\n" + "\n".join(file_lines))
        out.append((prompt, tids, fids))
    return out if tids else []


def parse_links(text, tids, fids):
    """([(task id, file id, score, reason)], whole) from the AI's answer; unknown ids are ignored. whole: ai.read_rows."""
    data, whole = ai.read_rows(text, ("links", "results"), "file")
    out, seen = [], set()
    for row in data:
        tid, fid = str(row.get("task") or "").strip(), str(row.get("file") or "").strip()
        if tid not in tids or fid not in fids or (tid, fid) in seen:
            continue
        try:
            score = max(0.0, min(10.0, float(row.get("score"))))
        except (TypeError, ValueError):
            continue
        seen.add((tid, fid))
        out.append((tids[tid], fids[fid], score, " ".join(str(row.get("reason") or "").split())[:200]))
    return out, whole


# ---------- running it ----------
class Placer:
    def __init__(self, cache, files=None):
        self.cache = cache
        self.files = files  # files.Files: downloaded copies, and Canvas for peeking inside zips
        self._busy = threading.Lock()
        self.progress = {}  # course id: {"done", "total", "started_at"} while a run is going (for the page's bar)

    def _inputs(self, course_id, more):
        course = next((c for c in self.cache.courses() if c["id"] == course_id), None)
        if not course:
            raise Error("This course isn't in the app. Sync, then try again.")
        look_inside_zips(self.cache, self.files, course_id, self._zip_progress(course_id))
        graph = self.cache.course_graph(course_id)
        tasks = self.cache.ai_course_tasks(course_id)
        if more:
            for t in tasks:
                t["description"] = json.loads(t.get("raw") or "{}").get("description") or ""
        for t in tasks:
            t.pop("raw", None)
        texts = file_texts(self.cache, self.files.local_path if self.files else None, course_id)
        return build_prompts(course["name"], graph, tasks, more, texts), graph

    def _zip_progress(self, course_id):
        def report(done, total):
            p = self.progress.get(course_id)
            if p is not None:
                p["label"] = f"Looking inside zip files: {done} of {total}"
        return report

    def preview(self, course_id, more=False):
        """Exactly what a run would send, for the page to show before the first run."""
        if course_id not in opted_in():
            raise Error("The AI isn't set to work on this course.")
        prompts, _ = self._inputs(course_id, more)
        return {"system": SYSTEM, "prompts": [p for p, _, _ in prompts], "note": privacy_note(more, reads_files(course_id)),
                "agreed": agreed(course_id, more)}

    def run(self, course_id, more=False, fresh=False):
        """Ask the AI about one opted-in course and store the links. Returns what happened."""
        if course_id not in opted_in():  # the one place every run passes: no opt-in, no AI
            raise Error("The AI isn't set to work on this course.")
        cfg = ai.load_config()
        if not self._busy.acquire(timeout=1):
            raise ai.AIError("The AI is already working on a course. Wait for it to finish.")
        try:
            start, found, model, cached = time.time(), [], cfg["model"], True
            self.progress[course_id] = {"done": 0, "total": 1, "started_at": start}
            prompts, graph = self._inputs(course_id, more)  # first looks inside new zip files (shown on the bar)
            if not prompts:
                raise Error("This course has no tasks or no files, so there's nothing to connect.")
            self.progress[course_id] = {"done": 0, "total": len(prompts), "started_at": start}
            for prompt, tids, fids in prompts:
                if course_id not in opted_in():  # stopped meanwhile: the other parts aren't sent
                    raise Error(STOPPED)
                key = ai.answer_key("files", cfg, SYSTEM, prompt)
                saved = None if fresh else self.cache.ai_answer(key, ANSWER_TTL)
                if saved:
                    links, model = saved["links"], saved["model"]
                else:
                    text, model = ai.client().chat(SYSTEM, prompt, 4000)
                    links, whole = parse_links(text, tids, fids)
                    if whole:
                        self.cache.save_ai_answer(key, {"links": links, "model": model})
                    cached = False
                found += [tuple(x) for x in links]
                self.progress[course_id]["done"] += 1
        finally:
            self.progress.pop(course_id, None)
            self._busy.release()
        known_tasks = {t["id"] for t in graph["tasks"]}
        known_files = {f["id"] for f in graph["files"]}
        keep = [(t, f, s, r) for t, f, s, r in found if s >= MIN_SCORE and t in known_tasks and f in known_files]
        info = {"at": time.time(), "model": model, "seconds": round(time.time() - start, 1), "cached": cached,
                "links": len(keep), "parts": len(prompts), "more": bool(more)}
        with saving:
            if course_id not in opted_in():
                raise Error(STOPPED)
            self.cache.save_ai_links(course_id, keep, model)
            self.cache.set_state(f"ai_files:{course_id}", info)
        return info


def status(cache, course_id, placer=None):
    s = ai.public_settings()
    on = course_id in opted_in()
    running = placer.progress.get(course_id) if placer else None
    return {"ready": s["ready"], "provider": s["provider"], "opted_in": on, "reads_files": reads_files(course_id),
            "last_run": cache.get_state(f"ai_files:{course_id}") if on else None,
            "links": len(cache.ai_links(course_id)) if on else 0,
            "running": dict(running, seconds=round(time.time() - running["started_at"])) if running else None}


def add_to_material(cache, task, material, downloads):
    """Put the AI's links for a task into its material lists (only for opted-in courses). Files the AI is sure
    about (SURE) go in the main list; of the others, one the rules already list gets the AI's reason, and the rest go
    in material["ai"]."""
    material["ai"] = []
    listed = {c["id"]: c for c in material["main"] + material["maybe"] if c["type"] == "file"}
    in_main = {c["id"] for c in material["main"] if c["type"] == "file"}
    for ln in sorted(links_for(cache, task), key=lambda ln: -ln["score"]):
        row = listed.get(ln["file_id"]) or {"type": "file", "id": ln["file_id"], "name": ln["name"], "locked": bool(ln["locked"]),
                                            "downloaded": ln["file_id"] in downloads, "score": 0, "reasons": []}
        row["ai_link"] = ln["reason"] or NO_REASON
        if ln["score"] >= SURE and ln["file_id"] not in in_main:
            row["score"] = max(row["score"], SURE_POINTS)
            material["maybe"] = [c for c in material["maybe"] if c is not row]
            material["main"].append(row)
        elif ln["file_id"] not in listed:
            material["ai"].append(row)
    material["main"].sort(key=lambda c: -c["score"])  # keeps the rules' order between equals


def links_for(cache, task):
    """The AI's links for one task, without removed ones (none when the course isn't opted in)."""
    if task["course_id"] not in opted_in():
        return []
    return [ln for ln in cache.ai_links(task["course_id"]) if ln["task_id"] == task["id"]]


# ---------- HTTP handlers (registered by app.py) ----------
def _placer(app):
    if not hasattr(app, "_placer"):
        app._placer = Placer(app.cache, getattr(app, "files", None))
    return app._placer


def api_status(app, query, body=None):
    course_id = _int(query, "id")
    if course_id is None:
        return HTTPStatus.BAD_REQUEST, {"error": "need id"}
    return HTTPStatus.OK, status(app.cache, course_id, _placer(app))


def api_preview(app, query, body=None):
    course_id = _int(query, "id")
    try:
        return HTTPStatus.OK, _placer(app).preview(course_id if course_id is not None else -1,
                                                   (query.get("more") or [""])[0] == "1")
    except Error as e:
        return HTTPStatus.CONFLICT, {"error": str(e)}


def api_opt_in(app, query, body=None):
    body = body or {}
    course_id, on = body.get("course_id"), body.get("on")
    if not isinstance(course_id, int) or not isinstance(on, bool):
        return HTTPStatus.BAD_REQUEST, {"error": "need course_id and on (true or false)"}
    if on and not ai.public_settings()["ready"]:
        return HTTPStatus.CONFLICT, {"error": "Set up an AI provider in Settings first."}
    if on and not any(c["id"] == course_id for c in app.cache.courses()):
        return HTTPStatus.NOT_FOUND, {"error": "This course isn't in the app."}
    with saving:
        set_opted_in(course_id, on)
        if not on:
            set_reads_files(course_id, False)  # turning the AI on again later starts without file reading
            app.cache.clear_ai_obligation(course_id)  # its required / optional labels go too (ai_obligation.py)
    return HTTPStatus.OK, status(app.cache, course_id)


def api_read_files(app, query, body=None):
    """Turn "Let the AI read files you've downloaded" on or off for a course. On needs confirm: true."""
    body = body or {}
    course_id, on = body.get("course_id"), body.get("on")
    if not isinstance(course_id, int) or not isinstance(on, bool):
        return HTTPStatus.BAD_REQUEST, {"error": "need course_id and on (true or false)"}
    if on and course_id not in opted_in():
        return HTTPStatus.CONFLICT, {"error": "Let the AI work on this course first."}
    if on and body.get("confirm") is not True:
        return HTTPStatus.BAD_REQUEST, {"error": "need confirm: true"}
    set_reads_files(course_id, on)
    return HTTPStatus.OK, status(app.cache, course_id)


def api_run(app, query, body=None):
    body = body or {}
    course_id, more = body.get("course_id"), body.get("more") is True
    if not isinstance(course_id, int):
        return HTTPStatus.BAD_REQUEST, {"error": "need course_id"}
    if course_id not in opted_in():
        return HTTPStatus.CONFLICT, {"error": "The AI isn't set to work on this course."}
    if not ai.public_settings()["ready"]:
        return HTTPStatus.CONFLICT, {"error": "Set up an AI provider in Settings first."}
    if not agreed(course_id, more):
        if body.get("agree") is not True:
            return HTTPStatus.CONFLICT, {"needs_agreement": True, "note": privacy_note(more, reads_files(course_id))}
        agree(course_id, more)
    try:
        info = _placer(app).run(course_id, more, fresh=body.get("fresh") is True)
    except Error as e:
        return HTTPStatus.CONFLICT, {"error": str(e)}
    except ai.AIError as e:
        return HTTPStatus.BAD_GATEWAY, {"error": str(e)}
    return HTTPStatus.OK, {**status(app.cache, course_id), "run": info}


def api_remove(app, query, body=None):
    body = body or {}
    task_id, file_id = body.get("task_id"), body.get("file_id")
    if not isinstance(task_id, int) or not isinstance(file_id, int):
        return HTTPStatus.BAD_REQUEST, {"error": "need task_id and file_id"}
    app.cache.remove_ai_link(task_id, file_id)
    return HTTPStatus.OK, {"ok": True}


GET = {"/api/ai/course": api_status, "/api/ai/course/preview": api_preview}
POST = {"/api/ai/course": api_opt_in, "/api/ai/course/read-files": api_read_files, "/api/ai/course/run": api_run, "/api/ai/link/remove": api_remove}
