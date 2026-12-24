"use strict";
// changes.js: "What's new" on the home page (what the last syncs found changed in Canvas), and its setting.

const CHANGE_TEXT = {
  grade: "New grade", comment: "New comment", announcement: "Announcement", file_updated: "File updated",
  file_new: "New file", task: "New task", due: "Due date moved",
};

function changeLink(c) {
  if (["task", "due", "grade", "comment"].includes(c.kind)) return `#/task/${c.item_id}`;
  if (c.kind === "announcement") return `#/course/${c.course_id}/news`;
  return `#/file/${c.item_id}`;
}

function changeDetail(c) {
  const i = c.info || {};
  if (c.kind === "due") {
    if (!i.to) return `no longer has a due date (was ${fmtDate(i.from)})`;
    if (!i.from) return `now due ${fmtDate(i.to)}`;
    return `from ${fmtDate(i.from)} to ${fmtDate(i.to)}`;
  }
  if (c.kind === "grade") {
    const now = i.score !== null && i.score !== undefined && i.points ? `${num(i.score)} / ${num(i.points)}` : (i.grade ?? "");
    const was = i.old_score !== null && i.old_score !== undefined ? num(i.old_score) : (i.old_grade || null);
    return was ? `${now} (was ${was})` : now;
  }
  if (c.kind === "comment") {
    const who = i.author ? `${i.author}: ` : "";
    return `${i.count > 1 ? `${i.count} comments. ` : ""}${who}${i.text || ""}`;
  }
  if (c.kind === "task") return i.due_at ? `due ${fmtDate(i.due_at)}` : "no due date";
  if (c.kind === "announcement") return i.author || "";
  if (c.kind === "file_new") return i.module ? `in ${i.module}` : "";
  if (c.kind === "file_updated") return "the teacher changed a file you downloaded";
  return "";
}

// on the overview: unseen changes (of one course, or grouped by course), with one "Mark as seen"
function whatsNewSection(courseId) {
  const list = (state.changes || []).filter((c) => !courseId || c.course_id === courseId);
  if (!list.length) return null;
  const byCourse = new Map();
  for (const c of list) {
    if (!byCourse.has(c.course_id)) byCourse.set(c.course_id, { name: c.course_name, items: [] });
    byCourse.get(c.course_id).items.push(c);
  }
  return el("section", { class: "whats-new", "aria-labelledby": "whats-new-title" },
    el("div", { class: "whats-new-head" },
      el("h2", { id: "whats-new-title" }, `New since you last looked (${list.length})`),
      action("Mark as seen", async () => {
        await post("/api/changes/seen", { ids: list.map((c) => c.id) });
        const seen = new Set(list.map((c) => c.id));
        state.changes = state.changes.filter((c) => !seen.has(c.id));
        route();
      })),
    [...byCourse].map(([id, g]) => el("div", { class: "whats-new-course" },
      courseId ? null : el("h3", {}, el("a", { href: `#/course/${id}` }, g.name)),
      rows(g.items.map((c) => row({ title: c.title, href: changeLink(c),
        meta: [el("span", { class: `change-${c.kind}` }, CHANGE_TEXT[c.kind] || c.kind),
               changeDetail(c) ? el("span", {}, changeDetail(c)) : null] }))))));
}

// Settings: a notification from the system after a sync finds something new (off by default)
function whatsNewSettings() {
  const msg = el("span", { class: "muted action-msg" });
  const box = el("input", { type: "checkbox", id: "notify-changes", checked: !!state.notifyChanges, onchange: async (e) => {
    try {
      const r = await post("/api/changes/notify", { on: e.target.checked });
      state.notifyChanges = r.notify;
      msg.textContent = r.notify ? "(saved: on)" : "(saved: off)";
    } catch (err) {
      e.target.checked = !e.target.checked;
      msg.textContent = err.message;
    }
  } });
  return section("What's new",
    el("p", {}, "After each sync, Upcoming shows what changed in Canvas: new grades and comments, announcements, new and updated files, new tasks and moved due dates."),
    el("p", {}, box, " ", el("label", { for: "notify-changes" }, "Also show a notification from the system when a sync finds something new"), " ", msg));
}
