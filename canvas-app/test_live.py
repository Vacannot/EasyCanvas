"""Live check: do the Canvas endpoints the app uses still answer the way it expects?

    python test_live.py             check your first current course with tasks
    python test_live.py --all       check every current course

It only reads from Canvas (with your saved token), writes nothing anywhere, and is not part of the offline
tests (test_app.py). Run it when Canvas has been updated or something looks wrong after a sync.
"""
import argparse
import sys
from datetime import datetime, timezone

import settings
import sync
from settings import CanvasError, SetupError, SignInError

results = []


def check(name, ok, detail=""):
    results.append(ok)
    print(f"  {'ok  ' if ok else 'FAIL'}  {name}" + (f": {detail}" if detail else ""))
    return ok


def has_keys(item, keys):
    missing = [k for k in keys if k not in item]
    return not missing, (f"missing {', '.join(missing)}" if missing else "")


def area(api, path, params=None):
    """A list, or None when the course hides it from students (403/404, which the app handles)."""
    try:
        return api.get_all(path, params)
    except CanvasError as e:
        if e.status in (403, 404):
            return None
        raise


def check_course(api, course):
    cid = course["id"]
    print(f"\n{course['name']} ({cid})")
    tasks = api.get_all(f"courses/{cid}/assignments", {"include[]": ["submission"]})
    if tasks:
        ok, why = has_keys(tasks[0], ["id", "name", "submission_types", "due_at", "points_possible", "html_url"])
        check("assignments have what the app reads", ok, why)
        check("assignments include your submission", "submission" in tasks[0])
    subs = area(api, f"courses/{cid}/students/submissions", {"student_ids[]": "self"})
    check("your submissions", subs is not None and all("assignment_id" in s for s in subs),
          "hidden in this course" if subs is None else f"{len(subs)}")
    modules = area(api, f"courses/{cid}/modules", {"include[]": ["items", "content_details"]})
    if modules is None:
        check("modules", True, "hidden in this course (the app copes)")
        modules = []
    else:
        check("modules come with their items", all("items" in m or "items_count" in m for m in modules),
              f"{len(modules)} modules")
    items = [it for m in modules for it in (m.get("items") or [])]
    pages = area(api, f"courses/{cid}/pages")
    check("pages list", True, "hidden (the app uses module pages)" if pages is None else f"{len(pages)} pages")
    page_url = next((p["url"] for p in pages or [] if p.get("url")), None) or \
        next((it.get("page_url") for it in items if it.get("type") == "Page"), None)
    if page_url:
        p = api.get(f"courses/{cid}/pages/{sync.quote_page(page_url)}")
        check("a single page has its text", "body" in p, page_url)
    file_id = next((it.get("content_id") for it in items if it.get("type") == "File"), None)
    if file_id:
        try:
            f = api.get(f"courses/{cid}/files/{file_id}")
            ok, why = has_keys(f, ["id", "display_name", "size", "content-type"])
            check("a single module file has its details", ok, why)
        except CanvasError as e:
            check("a single module file", e.status in (401, 403, 404), f"locked or hidden ({e.status})")
    files = area(api, f"courses/{cid}/files")
    check("files list", True, "closed (the app fetches module files one by one)" if files is None else f"{len(files)} files")
    anns = area(api, f"courses/{cid}/discussion_topics", {"only_announcements": "true"})
    check("announcements", True, "hidden" if anns is None else f"{len(anns)}")
    # the app's own sync code, end to end, for this course
    data = sync.fetch_course(api, cid, settings.BASE_URL, now=datetime.now(timezone.utc))
    check("the app's sync reads this course",
          all(k in data for k in ("tasks", "modules", "pages", "files", "announcements", "links")),
          f"{len(data['tasks'])} tasks, {len(data['pages'])} pages, {len(data['files'])} files")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--all", action="store_true", help="check every current course")
    args = parser.parse_args()
    try:
        api = settings.canvas()
        me = api.get("users/self")
    except (SetupError, SignInError) as e:
        sys.exit(f"Can't sign in: {e}")
    print(f"Signed in to {settings.BASE_URL}")
    check("users/self", "id" in me)
    courses = sync.fetch_courses(api, settings.BASE_URL)
    current = [c for c in courses if not c["finished"]]
    check("course list", bool(courses), f"{len(current)} current, {len(courses) - len(current)} finished")
    check("course list has terms", any(c["term"] for c in courses))
    with_tasks = []
    for c in current:
        try:
            if api.get_all(f"courses/{c['id']}/assignments", {"per_page": 5}):
                with_tasks.append(c)
                if not args.all:
                    break
        except CanvasError:
            continue
    for c in (current if args.all else with_tasks[:1]) or current[:1]:
        try:
            check_course(api, c)
        except CanvasError as e:
            check("course", False, sync.plain_error(e))
    failed = results.count(False)
    print(f"\n{len(results) - failed} ok, {failed} failed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
