"""Course files: the Files area, files linked from modules/pages/assignments, and Canvas-hosted media."""
import time
from pathlib import Path

from canvas_api import CanvasError, SignInError
from canvas_util import safe_name, strip_tags


def _num(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


class FilesMixin:
    def load_file_index(self):
        """Learn folder paths and file details up front; the downloads happen later."""
        try:
            for f in self.api.get_all(f"courses/{self.cid}/folders"):
                parts = (f.get("full_name") or "").split("/")[1:]  # drop the "course files" root
                self.folders[f["id"]] = Path(*[safe_name(p, 80) for p in parts])
        except CanvasError as e:
            self.note(f"Folder list not available ({e.status}).")
        try:
            self.area_files = self.api.get_all(f"courses/{self.cid}/files")
        except CanvasError as e:
            self.note(f"The Files area is closed to students here ({e.status}); files linked from "
                      "modules, pages and assignments are still downloaded.")
            return
        for meta in self.area_files:
            self.file_meta[meta["id"]] = meta
        self.save_json("files.json", self.area_files)
        print(f"   Files area: {len(self.area_files)} files")

    def ensure_file(self, fid, fallback=None, prefer_fallback=False):
        """Download file `fid` once and return its local path (None if it can't be had)."""
        fid = int(fid)
        if fid in self.local_files:
            return self.local_files[fid]
        meta = self.file_meta.get(fid) or self._fetch_file_meta(fid)
        if meta is None:
            self.local_files[fid] = None
            return None
        folder = self.folders.get(meta.get("folder_id"))
        if prefer_fallback and fallback is not None:
            where = fallback
        elif folder is not None:
            where = self.root / "Files" / folder
        else:
            where = fallback or self.root / "Files" / "_linked"
        return self.download_file(meta, where)

    def _fetch_file_meta(self, fid):
        err = None
        for path in (f"courses/{self.cid}/files/{fid}", f"files/{fid}"):
            try:
                meta = self.api.get(path)
            except CanvasError as e:
                err = e
                continue
            self.file_meta[fid] = meta
            return meta
        self.problem(f"File {fid} is not accessible: {err}")
        return None

    def download_file(self, meta, folder):
        """Download one Canvas file object into `folder` (once per file id)."""
        fid = meta.get("id")
        if fid in self.local_files:
            return self.local_files[fid]
        self.local_files[fid] = None
        name = safe_name(meta.get("display_name") or meta.get("filename") or f"file {fid}")
        if meta.get("media_entry_id"):
            self.media_done.add(meta["media_entry_id"])
        size = meta.get("size")
        if not meta.get("url") or meta.get("locked_for_user"):
            why = strip_tags(meta.get("lock_explanation") or "") or "locked or hidden"
            self.problem(f"Not downloadable: {name} ({why})")
            return None
        if self.opts.max_mb and size and size > self.opts.max_mb * 1e6:
            self.problem(f"Skipped, larger than {self.opts.max_mb:g} MB: {name}")
            return None
        dest = self.claim(Path(folder) / name, ("file", fid))
        for attempt in (1, 2, 3):
            try:
                status = self.api.download(meta["url"], dest, size)
                break
            except SignInError:
                raise
            except Exception as e:  # network trouble, expired link ...
                if attempt == 3:
                    self.problem(f"Download failed: {name}: {e}")
                    return None
                if isinstance(e, CanvasError) and e.status in (400, 401, 403, 404):
                    fresh = self._fetch_file_meta(fid)  # links can expire on long runs
                    if not fresh or not fresh.get("url"):
                        self.problem(f"Download failed: {name}: {e}")
                        return None
                    meta = fresh
                else:
                    time.sleep(3 * attempt)
        self.stats[status] += 1
        if status == "downloaded":
            print(f"   [get] {dest.relative_to(self.root)}  ({(size or 0) / 1e6:.1f} MB)")
        self.local_files[fid] = dest
        return dest

    def claim(self, path, key):
        """Give each Canvas item its own local path; a name clash gets ' (2)', ' (3)' ..."""
        path = Path(path)
        candidate, n = path, 2
        while self.claimed.setdefault(str(candidate).lower(), key) != key:
            candidate = path.with_name(f"{path.stem} ({n}){path.suffix}")
            n += 1
        return candidate

    def export_files_area(self):
        todo = [m for m in self.area_files if m["id"] not in self.local_files]
        if not todo:
            return
        print(f"\n== Files area: {len(todo)} files not already saved via modules/pages")
        def order(m):
            return str(self.folders.get(m.get("folder_id"), "")), (m.get("display_name") or "").lower()
        for meta in sorted(todo, key=order):
            folder = self.folders.get(meta.get("folder_id"), Path("_unsorted"))
            self.download_file(meta, self.root / "Files" / folder)

    def export_media(self):
        """Videos/audio recorded or uploaded inside Canvas itself (media recordings, Canvas Studio)."""
        try:
            objs = self.api.get_all(f"courses/{self.cid}/media_objects")
        except CanvasError:
            objs = []
        todo = [o for o in objs if o.get("media_id") and o["media_id"] not in self.media_done]
        if todo:
            print(f"\n== Canvas media: {len(todo)} recordings")
        for o in todo:
            self.download_media(o)
        for mid in sorted(self.wanted_media - self.media_done):  # embedded in a page but not listed
            self.add_video(f"Canvas media {mid}", f"{self.api.base}/media_objects_iframe/{mid}",
                           "embedded in Canvas", downloadable=False)

    def download_media(self, o):
        mid = o["media_id"]
        self.media_done.add(mid)
        title = o.get("user_entered_title") or o.get("title") or mid
        sources = [s for s in o.get("media_sources") or [] if s.get("url")]
        if not sources:
            self.add_video(title, f"{self.api.base}/media_objects_iframe/{mid}", "Canvas media",
                           downloadable=False)
            return
        def rank(s):
            ct = (s.get("content_type") or "").lower()
            return "mp4" in ct, _num(s.get("height")), _num(s.get("bitrate")), _num(s.get("size"))
        best = max(sources, key=rank)
        if ".m3u8" in best["url"] or "mpegurl" in (best.get("content_type") or "").lower():
            self.add_video(title, best["url"], "Canvas media (stream)")
            return
        ext = (best.get("fileExt") or "").strip(".") or "mp4"
        name = title if title.lower().endswith("." + ext.lower()) else f"{title}.{ext}"
        dest = self.claim(self.root / "Media" / safe_name(name), ("media", mid))
        try:
            status = self.api.download(best["url"], dest)
        except SignInError:
            raise
        except Exception as e:
            self.problem(f"Media download failed: {title}: {e}")
            return
        self.stats[status] += 1
        if status == "downloaded":
            print(f"   [get] {dest.relative_to(self.root)}")
        self.remember("Media", title, dest)
