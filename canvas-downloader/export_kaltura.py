"""Kaltura videos (the 'Play' video portals many universities use), fetched through Kaltura's public player API.

Needs no extra programs: the same anonymous session the embedded video player uses lists the available copies
(flavors) of a video, and the one closest to --video-height is downloaded directly.
"""
import json
import os
import re
from urllib.parse import parse_qs, urlencode, urlparse

from canvas_api import CanvasError, SignInError
from canvas_util import long_path, safe_name

ENTRY = re.compile(r"(?<![0-9a-z])[01]_[0-9a-z]{8}(?![0-9a-z])")


def kaltura_ref(url):
    """(server or None, partner id or None, entry id) for a Kaltura player or MediaSpace link, else None."""
    u = urlparse(url)
    host, path, q = u.netloc.lower(), u.path, parse_qs(u.query)
    player = "kaltura" in host or any(p in path for p in ("/embedIframeJs/", "/playManifest/", "/kwidget/"))
    if not player and "/media/" not in path:
        return None
    found = ENTRY.findall(path)
    eid = (q.get("entry_id") or q.get("entryId") or [""])[0] or (found[-1] if found else "")
    if not ENTRY.fullmatch(eid):
        return None
    m = re.search(r"/(?:p|partner_id)/(\d+)", path)
    partner = m.group(1) if m else (q.get("partner_id") or [None])[0]
    server = f"{u.scheme or 'https'}://{re.sub(r'^vod-cache[.]', 'api.', host)}" if player else None
    return server, partner, eid


class KalturaMixin:
    def export_kaltura(self, urls):
        """Download the Kaltura videos among `urls` directly; return the other URLs (for yt-dlp)."""
        entries, rest = {}, []
        for url in urls:
            ref = kaltura_ref(url)
            if ref:
                entries.setdefault(ref[2], (ref, url))
            else:
                rest.append(url)
        if not entries:
            return rest
        known = [(s, p) for (s, p, _), _ in entries.values() if s and p]
        print(f"\n== Kaltura videos: {len(entries)} (downloaded directly, up to {self.opts.video_height}p)")
        sessions = {}
        for n, (eid, ((server, partner, _), url)) in enumerate(entries.items(), 1):
            if not (server and partner):  # e.g. a play.<school>.se page: same server as the course's players
                server, partner = known[0] if known else self._kaltura_server(url)
            try:
                if not (server and partner):
                    raise CanvasError("unknown", "video server")
                self._download_kaltura(n, len(entries), server, partner, eid, url, sessions)
            except SignInError:
                raise
            except Exception as e:  # network trouble, removed video ...
                self.problem(f"Kaltura video {eid} not downloaded ({e}); watch it online: {url}")
        return rest

    def _kaltura_server(self, url):
        """Find the Kaltura server and partner id on a MediaSpace page."""
        try:
            with self.api._open(url) as resp:
                page = resp.read(3_000_000).decode("utf-8", "replace")
        except Exception:
            return None, None
        partner = re.search(r"""partner_?[iI]d["']?\s*[:=]\s*["']?(\d+)""", page)
        server = re.search(r"""service_?[uU]rl["']?\s*[:=]\s*["'](https?:[^"']+)""", page)
        return (server.group(1).replace("\\/", "/").rstrip("/") if server else None,
                partner.group(1) if partner else None)

    def _kaltura_call(self, server, svc, action, **params):
        params.update(service=svc, action=action, format=1)
        with self.api._open(f"{server}/api_v3/?{urlencode(params)}") as resp:
            data = json.loads(resp.read().decode("utf-8", "replace") or "null")
        if isinstance(data, dict) and data.get("objectType") == "KalturaAPIException":
            raise CanvasError(data.get("code") or "error", f"Kaltura {svc}.{action}", data.get("message", ""))
        return data

    def _download_kaltura(self, n, total, server, partner, eid, url, sessions):
        if (server, partner) not in sessions:
            sessions[(server, partner)] = self._kaltura_call(server, "session", "startWidgetSession",
                                                             widgetId=f"_{partner}")["ks"]
        ks = sessions[(server, partner)]
        entry = self._kaltura_call(server, "media", "get", entryId=eid, ks=ks)
        flavors = self._kaltura_call(server, "flavorAsset", "getByEntryId", entryId=eid, ks=ks)
        ready = [f for f in flavors or [] if f.get("status") == 2 and f.get("height") and f.get("id")]
        if not ready:
            raise CanvasError("no playable copy", f"Kaltura {eid}")

        def pref(f):  # web-ready mp4 copies before the uploaded original
            return f.get("fileExt") == "mp4", not f.get("isOriginal")

        fit = [f for f in ready if f["height"] <= self.opts.video_height]
        if fit:
            pick = max(fit, key=lambda f: (f["height"], pref(f), f.get("size") or 0))
        else:
            low = min(f["height"] for f in ready)
            pick = max((f for f in ready if f["height"] == low), key=lambda f: (pref(f), -(f.get("size") or 0)))
        ext = (pick.get("fileExt") or "mp4").lower()
        title = entry.get("name") or eid
        source = (self.video_urls.get(url) or ("", "", True))[1] or "Kaltura"
        dest = self.claim(self.root / "Videos" / safe_name(source, 80) / safe_name(f"{title}.{ext}"), ("kaltura", eid))
        link = (f"{server}/p/{partner}/sp/{partner}00/playManifest/entryId/{eid}"
                f"/flavorId/{pick['id']}/format/url/protocol/https/a.{ext}")
        state = "already there" if os.path.exists(long_path(dest)) else \
            f"{(pick.get('size') or 0) / 1024:.0f} MB, {pick['height']}p ..."
        print(f"   [video {n}/{total}] {dest.relative_to(self.root)}  ({state})", flush=True)
        status = self.api.download(link, dest)
        self.stats[status] += 1
        self.remember("Videos", title, dest)
