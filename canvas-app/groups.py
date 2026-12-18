"""Joining and leaving groups: the only things the app changes in Canvas. And the course's people list, which
is fetched only when you ask for it (the lists are long: up to 1,500 people and half a minute per course).

Nothing else in the app may send a change to Canvas: test_app.py checks that `send(` appears only here.
"""
import json
import logging

import sync
from settings import CanvasError

log = logging.getLogger("canvas-app.groups")

ROLE_TEXT = {"StudentEnrollment": "Student", "TeacherEnrollment": "Teacher", "TaEnrollment": "TA",
             "DesignerEnrollment": "Course designer", "ObserverEnrollment": "Observer"}


class GroupError(Exception):
    """Something the user should be told, in plain words."""


class Groups:
    def __init__(self, cache, make_api):
        self.cache = cache
        self.make_api = make_api

    def _change(self, group_id, join):
        group = self.cache.group(group_id)
        if not group:
            raise GroupError("This group isn't in the app. Sync, then try again.")
        if join and not group["joinable"]:
            raise GroupError("You can't join this group yourself: it's full, or the teachers put people in it.")
        if not join and not group["mine"]:
            raise GroupError("You're not in this group.")
        api = self.make_api()
        try:
            if join:
                api.send("POST", f"groups/{group_id}/memberships", {"user_id": "self"})
            else:
                api.send("DELETE", f"groups/{group_id}/memberships/self")
        except CanvasError as e:
            log.warning("group %s: %s", group_id, e)
            what = "join" if join else "leave"
            if e.status in (401, 403):
                raise GroupError(f"Canvas didn't let you {what} this group (error {e.status}).") from None
            raise GroupError(f"Couldn't {what} the group: {sync.plain_error(e)}") from None
        self.refresh(group["course_id"], api)
        return self.cache.group(group_id)

    def join(self, group_id):
        return self._change(group_id, True)

    def leave(self, group_id):
        return self._change(group_id, False)

    def refresh(self, course_id, api=None):
        """Fetch one course's groups again (after a change)."""
        api = api or self.make_api()
        try:
            course_groups = api.get_all(f"courses/{course_id}/groups")
        except CanvasError as e:
            if e.status not in (401, 403, 404):
                raise
            course_groups = None
        my_groups = api.get_all("users/self/groups")

        def get_many(paths, tick=None):
            out = []
            for p in paths:
                try:
                    out.append(api.get_all(p))
                except CanvasError as e:
                    out.append(e)
            return out
        self.cache.replace_groups(course_id, sync.fetch_groups(get_many, course_id, course_groups, my_groups))

    def fetch_people(self, course_id):
        """The course's people (names and roles), saved in the cache."""
        try:
            users = self.make_api().get_all(f"courses/{course_id}/users", {"include[]": ["enrollments"]})
        except CanvasError as e:
            if e.status in (401, 403, 404):
                raise GroupError("This course doesn't show its people list to students.") from None
            raise GroupError(sync.plain_error(e)) from None
        rows = []
        for u in users:
            roles = sorted({ROLE_TEXT.get(e.get("type")) or ROLE_TEXT.get(e.get("role")) or e.get("role") or "Member"
                            for e in u.get("enrollments") or [] if e.get("course_id") in (None, course_id)})
            rows.append({"course_id": course_id, "user_id": u["id"], "name": u.get("name") or "",
                         "sortable_name": u.get("sortable_name") or u.get("name") or "",
                         "roles": json.dumps(roles or ["Member"])})
        self.cache.replace_people(course_id, rows)
        return len(rows)
