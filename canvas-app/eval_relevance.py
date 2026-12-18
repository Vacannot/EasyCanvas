"""How good are the "material for this task" suggestions? Checks them against your own answers.

    python eval_relevance.py --draft    write data/relevance_labels.json: 15 tasks from your current courses,
                                        each with today's suggestions as a starting point
    (edit that file: for each task, keep only the names of material that really belongs to it,
     and add any that are missing)
    python eval_relevance.py            score the rules against your answers

The answers file stays in data/ (your own course data, not part of the code). The score: for each task, how
many of the right items are in the top 5 suggestions, and how many of the top 5 are wrong.
"""
import argparse
import json
import random
import sys

import relevance
import settings
from cache import Cache

LABELS = settings.DATA_DIR / "relevance_labels.json"


def suggestions(cache, task_id):
    task = cache.task(task_id)
    out = relevance.suggest(task, cache.course_graph(task["course_id"]))
    return task, [c["name"] for c in out["main"]], [c["name"] for c in out["maybe"]]


def draft(cache, n):
    current = {c["id"] for c in cache.courses() if not c["finished"]}
    tasks = [t for t in cache.tasks() if t["course_id"] in current and t["status"] != "closed"]
    random.seed(1)
    picked = random.sample(tasks, min(n, len(tasks)))
    out = []
    for t in picked:
        task, main, maybe = suggestions(cache, t["id"])
        out.append({"task_id": t["id"], "task": f"{t['course_code']}: {t['name']}", "right": main[:8],
                    "suggested_maybe": maybe})
    LABELS.write_text(json.dumps(out, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"Wrote {LABELS} with {len(out)} tasks. Edit 'right' for each task, then run this again without --draft.")


def score(cache):
    if not LABELS.is_file():
        sys.exit(f"No answers yet. Run with --draft first, then edit {LABELS}.")
    labels = json.loads(LABELS.read_text(encoding="utf-8"))
    found = wanted = wrong = shown = 0
    for entry in labels:
        if cache.task(entry["task_id"]) is None:
            print(f"  (skipped, no longer in Canvas) {entry['task']}")
            continue
        _, main, _ = suggestions(cache, entry["task_id"])
        top = main[:5]
        right = set(entry["right"])
        hits = [n for n in top if n in right]
        found += len(hits)
        wanted += min(len(right), 5)
        wrong += len(top) - len(hits)
        shown += len(top)
        missing = [n for n in entry["right"] if n not in top]
        print(f"{len(hits)}/{min(len(right), 5)}  {entry['task']}" + (f"   missing: {', '.join(missing)}" if missing else ""))
    print(f"\nRight items in the top 5: {found} of {wanted}" + (f" ({100 * found // wanted}%)" if wanted else ""))
    print(f"Wrong items in the top 5: {wrong} of {shown}" + (f" ({100 * wrong // shown}%)" if shown else ""))


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--draft", action="store_true", help="write a starting answers file")
    parser.add_argument("-n", type=int, default=15, help="how many tasks in the draft")
    args = parser.parse_args()
    cache = Cache(settings.DB_PATH)
    if args.draft:
        draft(cache, args.n)
    else:
        score(cache)


if __name__ == "__main__":
    main()
