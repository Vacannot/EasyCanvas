#!/bin/bash
# Double-click this file (Mac) or run it (Linux: bash start.command, see LINUX.md) to start the Canvas study app.
# Keep the window open while you use the app.
cd "$(dirname "$0")" || exit 1
if command -v python3 >/dev/null 2>&1; then PY=python3
elif command -v python >/dev/null 2>&1; then PY=python
else
  echo "Python is not installed on this computer. Get it from https://www.python.org/downloads/"
  read -r -p "Press Enter to close."
  exit 1
fi
if ! "$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)'; then
  echo "The app needs Python 3.9 or newer. Get it from https://www.python.org/downloads/"
  read -r -p "Press Enter to close."
  exit 1
fi
"$PY" app.py "$@" || read -r -p "Press Enter to close."
