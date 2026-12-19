"""Which files and pages belong to a task: rules, strongest first, each with a reason you can read.

1. linked from the task's description
2. linked from a page the task links to (one step away)
3. in the same module as the task, especially the same part of it (between the same sub-headings), or
   linked from a page in that part; also next to a page the task links to (same part of the same module).
   Small modules count for more than big ones, which are often "general information".
4. matching names: shared words and numbers ("Inl. uppg. 3" and "Uppgift 3.pdf")
5. added in the two weeks before the deadline

Each rule adds points. Material with a strong reason goes in the main list; material with only a weak one
(a name or a date) goes under "maybe related". No database or web code here: suggest() takes plain data
(Cache.course_graph) so it can be tested on its own, and the AI ranking can reuse the candidates later.
"""
import math
import re
import unicodedata
from datetime import datetime, timedelta, timezone

LINKED = 100
ONE_STEP = 60
SAME_PART = 40
SAME_MODULE = (20, 12, 6)  # small module (up to 10 items), medium (up to 25), big
NEXT_TO_LINKED = 25
LINKED_FROM_MODULE_PAGE = 20
NAME_MAX = 30
NUMBER_MATCH = 15
NUMBER_CLASH = -15
RECENT = 8
ZIP_NAMES_MAX = 20  # names inside a zip count a little less than its own name
SAME_FOLDER = (15, 10)  # same Canvas folder as a file already found: small folder (up to 8 files), up to 20; bigger: 0

MAIN = 25     # points needed for the main list
MAYBE = 10    # and for "maybe related"
MAIN_MAX, MAYBE_MAX = 15, 6

# words that mean the same thing (Swedish and English), first letters are enough
_SAME = [
    ("uppg", ("uppg", "uppgift", "uppgifter", "inl", "inlamning", "inlamningsuppgift", "assignment", "hand", "ass")),
    ("lab", ("lab", "labb", "laboration", "laborationer", "laborations", "labs")),
    ("ovn", ("ovn", "ovning", "ovningar", "ovningsuppgifter", "exercise", "exercises", "ex")),
    ("dugga", ("dugga", "duggor", "duggan", "duggorna", "quiz", "test")),
    ("tenta", ("tenta", "tentamen", "tentor", "exam", "omtenta")),
    ("losn", ("losning", "losningar", "losningsforslag", "solution", "solutions", "svar", "answers", "facit")),
    ("fl", ("forelasning", "forelasningar", "fl", "lecture", "lectures", "lect")),
    ("proj", ("projekt", "project")),
    ("rapport", ("rapport", "report")),
    ("sem", ("seminarium", "seminar", "sem")),
    ("pm", ("pm", "instruktioner", "instructions", "anvisningar", "guide", "lab-pm")),
]
_CANON = {word: canon for canon, words in _SAME for word in words}
_STOP = {
    "pdf", "doc", "docx", "ppt", "pptx", "xls", "xlsx", "txt", "zip", "m", "html", "png", "jpg", "jpeg",
    "och", "i", "pa", "av", "for", "till", "med", "om", "en", "ett", "det", "den", "som", "the", "and", "of",
    "to", "in", "a", "an", "on", "for", "with", "del", "part", "version", "ny", "new", "final", "slutlig",
    "vt", "ht", "lp", "kurs", "course", "information", "info", "nr", "no", "uppl", "s", "v", "x",
}


def _fold(text):
    text = unicodedata.normalize("NFKD", (text or "").lower())
    return "".join(ch for ch in text if not unicodedata.combining(ch))


def tokens(name, originals=None):
    """(words, small numbers, years) in a name, with Swedish letters folded and synonyms merged. originals,
    if given (a dict), gets each word's first spelling as written, for showing in reasons."""
    name = re.sub(r"\.[a-z0-9]{1,5}$", "", name or "")  # drop a file extension
    folded = _fold(name)
    if len(folded) != len(name):  # folding changed the length (rare letters): no originals then
        name = folded
    words, numbers, years = set(), set(), set()
    for m in re.finditer(r"[a-z]+|\d+", folded):
        part = m.group()
        if part.isdigit():
            n = int(part)
            if 1900 <= n <= 2100:
                years.add(n)
            elif n < 100:
                numbers.add(n)
            continue
        if part in _STOP or len(part) < 2 and part not in _CANON:
            continue
        canon = _CANON.get(part)
        if canon is None:
            for word, c in _CANON.items():  # "uppgiften", "laborationen": match on the start
                if len(word) >= 5 and part.startswith(word):
                    canon = c
                    break
        words.add(canon or part)
        if originals is not None:
            originals.setdefault(canon or part, name[m.start():m.end()])
    return words, numbers, years


def _when(text):
    if not text:
        return None
    try:
        d = datetime.fromisoformat(text[:19])
    except ValueError:
        return None
    return d.replace(tzinfo=timezone.utc)


def _parts(items):
    """For each module item, which part of the module it's in (parts are separated by sub-headings)."""
    out, part = [], 0
    for it in items:
        if it["type"] == "SubHeader":
            part += 1
        out.append(part)
    return out


def _module_points(items):
    n = sum(1 for it in items if it["type"] != "SubHeader")
    small, medium, big = SAME_MODULE
    return small if n <= 10 else medium if n <= 25 else big


def suggest(task, graph, wide=False):
    """{"main": [...], "maybe": [...]} for a task. Each entry: {"type": "file" or "page", "id" (file id) or
    "url" (page), "name", "score", "reasons": [...], "locked"}. task: id, name, due_at, quiz_id,
    discussion_id. graph: Cache.course_graph(). wide: also return "all", every candidate with points, best first
    (for AI ranking)."""
    files = {f["id"]: f for f in graph["files"]}
    pages = {p["url"]: p for p in graph["pages"]}
    cands = {}

    def cand(kind, key):
        if kind == "file" and key in files:
            k = ("file", key)
            if k not in cands:
                f = files[key]
                cands[k] = {"type": "file", "id": key, "name": f["name"], "score": 0, "reasons": [],
                            "locked": bool(f["locked"]), "_date": f.get("created_at") or f.get("updated_at")}
            return cands[k]
        if kind == "page" and key in pages:
            k = ("page", key)
            if k not in cands:
                p = pages[key]
                cands[k] = {"type": "page", "url": key, "name": p["title"], "score": 0, "reasons": [],
                            "locked": bool(p["locked"]), "_date": p.get("updated_at")}
            return cands[k]
        return None

    def add(c, points, reason):
        if c is not None and reason not in c["reasons"]:
            c["score"] += points
            c["reasons"].append(reason)

    items_by_id = {it["id"]: it for it in graph["items"]}

    def target(to_type, to_id):
        """A link's file or page, following module-item links to what they show."""
        if to_type == "module_item" and to_id.isdigit() and int(to_id) in items_by_id:
            it = items_by_id[int(to_id)]
            if it["type"] == "File":
                return "file", it["content_id"]
            if it["type"] == "Page":
                return "page", it["page_url"]
            return None, None
        if to_type == "file" and to_id.isdigit():
            return "file", int(to_id)
        if to_type == "page":
            return "page", to_id
        return None, None

    links_from = {}
    for ln in graph["links"]:
        links_from.setdefault((ln["from_type"], ln["from_id"]), []).append(ln)

    # 1 and 2: links from the task, and from the pages it links to
    for ln in links_from.get(("task", str(task["id"])), []):
        kind, key = target(ln["to_type"], ln["to_id"])
        c = cand(kind, key)
        add(c, LINKED, "Linked from the task")
        if kind == "page" and key in pages:
            for ln2 in links_from.get(("page", key), []):
                kind2, key2 = target(ln2["to_type"], ln2["to_id"])
                if (kind2, key2) != (kind, key):
                    add(cand(kind2, key2), ONE_STEP, f"Linked from “{pages[key]['title']}”, which the task links to")

    # 3: the task's module, and the part of it between sub-headings
    modules = {m["id"]: m for m in graph["modules"]}
    by_module = {}
    for it in graph["items"]:
        by_module.setdefault(it["module_id"], []).append(it)

    def is_task_item(it):
        return ((it["type"] == "Assignment" and it["content_id"] == task["id"])
                or (it["type"] == "Quiz" and task.get("quiz_id") and it["content_id"] == task["quiz_id"])
                or (it["type"] == "Discussion" and task.get("discussion_id")
                    and it["content_id"] == task["discussion_id"]))

    for module_id, items in by_module.items():
        spots = [i for i, it in enumerate(items) if is_task_item(it)]
        if not spots:
            continue
        mname = (modules.get(module_id) or {}).get("name") or "module"
        module_points = _module_points(items)
        # parts: runs of items between sub-headings
        part_of, part, heading, headings = [], 0, None, {}
        for it in items:
            if it["type"] == "SubHeader":
                part += 1
                headings[part] = it["title"]
            part_of.append(part)
        task_parts = {part_of[i] for i in spots}
        has_parts = bool(headings)
        for i, it in enumerate(items):
            if it["type"] == "File":
                kind, key = "file", it["content_id"]
            elif it["type"] == "Page":
                kind, key = "page", it["page_url"]
            else:
                continue
            c = cand(kind, key)
            if c is None:
                continue
            same_part = has_parts and part_of[i] in task_parts
            if same_part:
                head = headings.get(part_of[i])
                add(c, SAME_PART, f"Same part of module “{mname}”" + (f": “{head}”" if head else ""))
            else:
                add(c, module_points, f"Same module: “{mname}”")
            if kind == "page" and (same_part or not has_parts):
                for ln in links_from.get(("page", key), []):
                    kind2, key2 = target(ln["to_type"], ln["to_id"])
                    if (kind2, key2) != (kind, key):
                        add(cand(kind2, key2), LINKED_FROM_MODULE_PAGE,
                            f"Linked from “{pages[key]['title'] if key in pages else it['title']}”, in the same module")

    # 3b: next to a page the task links to (in the same part of its module)
    linked_pages = {key for (kind, key), c in list(cands.items()) if kind == "page" and "Linked from the task" in c["reasons"]}
    for module_id, items in by_module.items():
        parts = _parts(items)
        for i, it in enumerate(items):
            if it["type"] != "Page" or it["page_url"] not in linked_pages:
                continue
            page_title = pages[it["page_url"]]["title"] if it["page_url"] in pages else it["title"]
            for j, other in enumerate(items):
                if j == i or parts[j] != parts[i]:
                    continue
                kind, key = ("file", other["content_id"]) if other["type"] == "File" else \
                            ("page", other["page_url"]) if other["type"] == "Page" else (None, None)
                points = NEXT_TO_LINKED if len(items) <= 25 or any(x["type"] == "SubHeader" for x in items) else NEXT_TO_LINKED // 2
                add(cand(kind, key), points, f"Next to “{page_title}”, which the task links to")

    # 3c: in the same Canvas folder as a file that's already well found (lab instructions next to the lab's zips).
    # Only small folders count: the top level and big dumping folders say nothing.
    folder_of = {f["id"]: (f.get("folder") or "") for f in graph["files"]}
    in_folder = {}
    for f in graph["files"]:
        in_folder.setdefault(folder_of[f["id"]], []).append(f["id"])
    anchors = {}
    for (kind, key), c in list(cands.items()):
        folder = folder_of.get(key) if kind == "file" else None
        if folder and c["score"] >= MAIN and len(in_folder[folder]) <= 20:
            anchors.setdefault(folder, c["name"])
    for folder, anchor_name in anchors.items():
        points = SAME_FOLDER[0] if len(in_folder[folder]) <= 8 else SAME_FOLDER[1]
        for file_id in in_folder[folder]:
            c = cand("file", file_id)
            if c is not None and c["name"] != anchor_name:
                short = anchor_name if len(anchor_name) <= 50 else anchor_name[:48] + "…"
                add(c, points, f"In the same folder as “{short}”: “{folder}”")

    # 4: names. Rare shared words count for more (idf over all names in the course).
    t_words, t_nums, t_years = tokens(task["name"])
    all_names = [f["name"] for f in graph["files"]] + [p["title"] for p in graph["pages"]]
    df = {}
    for name in all_names:
        for w in tokens(name)[0]:
            df[w] = df.get(w, 0) + 1
    n_docs = max(len(all_names), 1)
    def name_points(text):
        """(points, the words to quote) for how well a name matches the task's name."""
        spelled = {}
        words, nums, years = tokens(text, spelled)
        shared = t_words & words
        points = 0.0
        for w in shared:
            points += min(12.0, 4.0 * math.log(1 + n_docs / df.get(w, 1)))
        # Swedish compounds: "brandsäkerhet" and "säkerhet" share a long part
        for a in t_words - shared:
            for b in words - shared:
                short, long_ = (a, b) if len(a) <= len(b) else (b, a)
                if len(short) >= 6 and short != long_ and short in long_:
                    points += min(10.0, 4.0 * math.log(1 + n_docs / df.get(short, 1)))
                    shared = shared | {short}
        reason_bits = sorted(spelled.get(w) or next((v for k, v in spelled.items() if w in k), w) for w in shared)
        if shared and t_nums and nums:
            if t_nums & nums:
                points += NUMBER_MATCH
                reason_bits += [str(n) for n in sorted(t_nums & nums)]
            else:
                points += NUMBER_CLASH  # "Uppgift 2" for "Inl. uppg. 3"
        if t_years and years and t_years & years:
            points += 3
        return min(NAME_MAX, round(points)), reason_bits

    if t_words or t_nums:
        for kind, rows in (("file", graph["files"]), ("page", graph["pages"])):
            for row in rows:
                key = row["id"] if kind == "file" else row["url"]
                points, reason_bits = name_points(row["name"] if kind == "file" else row["title"])
                if points >= 5:
                    c = cand(kind, key)
                    add(c, points, "Name matches: " + ", ".join(f"“{b}”" for b in reason_bits))
                elif points < 0 and (kind, key) in cands:
                    cands[(kind, key)]["score"] += points  # wrong number: push it down, no reason shown
                elif kind == "file" and row.get("zip_names"):
                    # the zip's own name says nothing: the folders and files inside it may ("lab2/main.m")
                    parts = []
                    for inner in row["zip_names"][:300]:
                        bits = inner.replace("\\", "/").split("/")
                        parts += bits[:-1] + [bits[-1].rsplit(".", 1)[0]]
                    points, reason_bits = name_points(" ".join(dict.fromkeys(parts)))
                    if points >= 5:
                        add(cand("file", key), min(points, ZIP_NAMES_MAX),
                            "Files inside match: " + ", ".join(f"“{b}”" for b in reason_bits))

    # 5: added shortly before the deadline (only adds to something already found, or as a weak hint)
    due = _when(task.get("due_at"))
    if due:
        for kind, rows in (("file", graph["files"]), ("page", graph["pages"])):
            for row in rows:
                when = _when(row.get("created_at") or row.get("updated_at"))
                if when and due - timedelta(days=14) <= when <= due:
                    key = row["id"] if kind == "file" else row["url"]
                    c = cands.get((kind, key))
                    if c is not None and c["score"] > 0:
                        add(c, RECENT, "Added in the two weeks before the deadline")

    ranked, seen = [], set()
    for c in sorted(cands.values(), key=lambda c: (-c["score"], c["name"].lower())):
        c.pop("_date", None)
        key = (c["type"], c["name"].strip().lower())
        if key in seen:  # the same file uploaded twice: show it once (the best-scoring copy)
            continue
        seen.add(key)
        ranked.append(c)
    main = [c for c in ranked if c["score"] >= MAIN][:MAIN_MAX]
    maybe = [c for c in ranked if MAYBE <= c["score"] < MAIN][:MAYBE_MAX]
    out = {"main": main, "maybe": maybe}
    if wide:
        out["all"] = [c for c in ranked if c["score"] > 0]
    return out
