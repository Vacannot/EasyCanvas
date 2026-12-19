"""Search inside your downloads: the text of files you've downloaded goes into the cache's `file_search` table.

- Only files already downloaded (the `downloads` table). Nothing is fetched from Canvas for this.
- Text comes from filetext.py (PDF, Word / PowerPoint / Excel, text and code, zip listings), up to MAX_CHARS
  characters per file.
- Read in one background thread: after each download, and once at start for downloads not read yet. Which
  version of each download was read is remembered (`file_search_done`), so a file is read once per version.
- A deleted download's text goes with it (`Cache.delete_download`). A sync never touches the table.
"""
import logging
import os
import threading

import filetext
from cache import download_version

log = logging.getLogger("canvas-app")

# About 200 KB of text: a 100-page course book or a long set of lecture slides is indexed whole, while one huge
# PDF can't make the cache much bigger (a few hundred downloads stay within tens of MB).
MAX_CHARS = 200_000


class FileIndex:
    def __init__(self, cache, files):
        self.cache, self.files = cache, files
        self._wake = threading.Event()
        self._run = threading.Lock()  # one reader at a time
        self._start = threading.Lock()
        self._thread = None
        # tests read files right away, so no thread is left reading in a folder they're about to remove
        self.inline = bool(os.environ.get("CANVAS_APP_INDEX_INLINE"))

    def kick(self):
        """Read the downloads that aren't in the index yet, soon (in the background)."""
        if self.inline:
            self.catch_up()
            return
        with self._start:
            if not self._thread:
                self._thread = threading.Thread(target=self._loop, name="file-search", daemon=True)
                self._thread.start()
        self._wake.set()

    def _loop(self):
        while True:
            self._wake.wait()
            self._wake.clear()
            try:
                self.catch_up()
            except Exception:  # never let the thread die; the next kick tries again
                log.exception("Reading downloaded files for search failed")

    def catch_up(self):
        """Read every download whose current version isn't indexed. Returns how many were read."""
        n = 0
        with self._run:
            for dl in self.cache.file_text_todo():
                try:
                    path = self.files._abs(dl["path"])  # refuses anything outside the data folder
                except Exception:
                    continue
                if not path.is_file():
                    continue  # the copy is gone from the folder: nothing to read
                text = filetext.text(path, dl["name"], MAX_CHARS, remember=False) if filetext.readable(dl["name"]) else ""
                if self.cache.save_file_text(dl["file_id"], download_version(dl), text):
                    n += 1
        return n
