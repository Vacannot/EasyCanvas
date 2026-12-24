// Search inside your downloads: the text of files you've downloaded goes into the cache's `file_search` table.
//
// - Only files already downloaded (the `downloads` table). Nothing is fetched from Canvas for this.
// - Text comes from filetext.js (PDF, Word / PowerPoint / Excel, text and code, zip listings), up to MAX_CHARS
// characters per file. PDFs and Office files are read in a worker, one file at a time.
// - Read after each download, and once at start for downloads not read yet. Which version of each download was read is
//   remembered, so a file is read once per version.
// - A deleted download's text goes with it (Cache.deleteDownload). A sync never touches the table.
import { downloadVersion } from "./cache.js";
import * as filetext from "./filetext.js";

// About 200 KB of text: a 100-page course book or a long set of lecture slides is indexed whole, while one huge PDF
// can't make the cache much bigger (a few hundred downloads stay within tens of MB).
export const MAX_CHARS = 200_000;

export class FileIndex {
  /** files: needs localBlob(fileId) -> Blob or null. */
  constructor(cache, files) {
    this.cache = cache;
    this.files = files;
    this.running = null; // one reader at a time
    this.again = false;
  }

  /** Read the downloads that aren't in the index yet, in the background. Also gets the search itself ready. The promise
   * (for tests) is done when everything is read. */
  kick() {
    this.cache.warmUpSearch();
    this.again = true;
    this.running ??= this._run();
    return this.running;
  }

  async _run() {
    await null; // so that kick() has stored this promise before anything here can end it
    try {
      while (this.again) { // kicked again meanwhile: look once more
        this.again = false;
        await this.catchUp();
      }
    } catch (e) { // the next kick tries again
      console.warn(`Reading downloaded files for search failed (${e.name})`);
    } finally {
      this.running = null;
    }
  }

  /** Read every download whose current version isn't indexed. Returns how many were read. */
  async catchUp() {
    let n = 0;
    for (const dl of await this.cache.fileTextTodo()) {
      const blob = await this.files.localBlob(dl.file_id);
      if (!blob) continue; // the copy is gone: nothing to read
      let text = "";
      if (filetext.readable(dl.name)) {
        try {
          text = await filetext.text(blob, dl.name, MAX_CHARS); // the Blob: of a big zip only the names are read
        } catch (e) { // one damaged file: nothing to find in it, and the rest are still read
          console.warn(`file ${dl.file_id} couldn't be read for search (${e.name})`);
        }
      }
      if (await this.cache.saveFileText(dl.file_id, downloadVersion(dl), text || "")) n++;
    }
    return n;
  }
}
