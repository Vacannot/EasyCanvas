"""Your own things in one zip, for moving to the browser extension (canvas-extension/, Settings there: "Choose the export
file"). Only what you made or chose: course names, hidden tasks, required / optional choices, quiz answers and
downloaded files. No token, no keys, no AI settings; the courses themselves come from the extension's own sync.
canvas-extension/extension/backend/importer.js reads it.
"""
import json
import zipfile
from pathlib import PurePath


def _shown_name(path):
    return PurePath(path).name.split("-", 1)[-1]  # saved as "<file id>-<name>"


def write(cache, files, target):
    """Writes the zip to `target` (a path). Returns how many downloaded files it holds."""
    with cache.connect() as db:
        rows = lambda sql: [dict(r) for r in db.execute(sql)]
        out = {
            "app": "easycanvas", "version": 1,
            "nicknames": rows("SELECT course_id, name FROM course_nicknames"),
            "hidden": rows("SELECT kind, id FROM hidden"),
            "obligations": rows("SELECT task_id, label FROM task_obligation"),
            "quiz_reviews": [dict(r, review=json.loads(r["review"]))
                             for r in rows("SELECT quiz_id, attempt, review, saved_at FROM quiz_reviews")],
            "downloads": [],
        }
        downloads = rows("SELECT * FROM downloads")
    # stored, not compressed: PDFs and Office files are compressed already
    with zipfile.ZipFile(target, "w", zipfile.ZIP_STORED) as z:
        for d in downloads:
            path = files.local_path(d["file_id"])
            if not path:
                continue  # deleted from the folder by hand
            entry = f"files/{d['file_id']}/0"
            z.write(path, entry)
            row = {k: d[k] for k in ("file_id", "course_id", "name", "size", "updated_at", "modified_at", "fetched_at")}
            row.update(entry=entry, old_copies=[])
            for n, rel in enumerate(json.loads(d["old_copies"] or "[]"), 1):
                old = files._abs(rel)  # refuses anything outside the data folder
                if old.is_file():
                    z.write(old, f"files/{d['file_id']}/{n}")
                    row["old_copies"].append({"entry": f"files/{d['file_id']}/{n}", "name": _shown_name(old)})
            out["downloads"].append(row)
        z.writestr("export.json", json.dumps(out, ensure_ascii=False), zipfile.ZIP_DEFLATED)
    return len(out["downloads"])
