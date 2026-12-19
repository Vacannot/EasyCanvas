"""The names of the files inside a zip, without downloading it (the user allowed this for AI runs, 2026-12-19).

A zip keeps its table of contents (the "central directory") at the very end. `peek` asks Canvas for only the
last 64 KB of the file, finds the table there (asking once more for just the table if it's bigger) and reads the
names. Nothing of the zip is saved; only the list of names goes into the cache. `local` reads a downloaded zip.
"""
import struct
import zipfile

TAIL = 64 * 1024
MAX_DIRECTORY = 1024 * 1024
MAX_NAMES = 300


class ZipNamesError(Exception):
    pass


def _end_record(tail):
    """(entries, directory size, directory offset) from the end-of-directory record in the tail."""
    i = tail.rfind(b"PK\x05\x06")
    if i == -1 or len(tail) - i < 22:
        raise ZipNamesError("no zip table of contents at the end of this file")
    _, _, _, _, entries, size, offset, _ = struct.unpack("<4sHHHHIIH", tail[i:i + 22])
    if offset == 0xFFFFFFFF or size == 0xFFFFFFFF:  # zip64: the real numbers sit in another record
        j = tail.rfind(b"PK\x06\x06", 0, i)
        if j == -1 or len(tail) - j < 56:
            raise ZipNamesError("this zip64 file's table of contents couldn't be found")
        entries, size, offset = struct.unpack("<QQQ", tail[j + 32:j + 56])
    return entries, size, offset


def names_from_directory(data):
    """The file names in a central directory (folders left out)."""
    out, i = [], 0
    while i + 46 <= len(data) and data[i:i + 4] == b"PK\x01\x02" and len(out) < MAX_NAMES:
        flags, = struct.unpack("<H", data[i + 8:i + 10])
        name_len, extra_len, comment_len = struct.unpack("<HHH", data[i + 28:i + 34])
        raw = data[i + 46:i + 46 + name_len]
        name = raw.decode("utf-8" if flags & 0x800 else "cp437", "replace")
        if name and not name.endswith("/") and not name.startswith("__MACOSX/"):
            out.append(name)
        i += 46 + name_len + extra_len + comment_len
    return out


def peek(read_range, size=None):
    """Names inside a zip that isn't downloaded. read_range(start, length) -> (bytes, total size): a Canvas client's
    read_range for the file's download link."""
    tail, total = read_range(-TAIL, TAIL)
    total = total or size
    if not total:
        raise ZipNamesError("the file's size is unknown")
    entries, dir_size, dir_offset = _end_record(tail)
    if dir_size > MAX_DIRECTORY:
        raise ZipNamesError("this zip's table of contents is too big to read")
    tail_start = total - len(tail)
    if dir_offset >= tail_start:  # the whole table is in what we have (the usual case)
        directory = tail[dir_offset - tail_start:dir_offset - tail_start + dir_size]
    else:
        directory, _ = read_range(dir_offset, dir_size)
    return names_from_directory(directory)


def local(path):
    """Names inside a downloaded zip."""
    try:
        with zipfile.ZipFile(path) as z:
            return [i.filename for i in z.infolist()
                    if not i.is_dir() and not i.filename.startswith("__MACOSX/")][:MAX_NAMES]
    except (zipfile.BadZipFile, OSError) as e:
        raise ZipNamesError(str(e)) from None


def summary(names, limit=300):
    """A short line of the names, for the AI: "lab2/main.m; lab2/data.csv; …"."""
    out, n = [], 0
    for name in names:
        if n + len(name) + 2 > limit:
            out.append(f"… and {len(names) - len(out)} more")
            break
        out.append(name)
        n += len(name) + 2
    return "; ".join(out)
