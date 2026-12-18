@echo off
rem Double-click this file to start the Canvas study app. Keep the window open while you use the app.
cd /d "%~dp0"
set PY=
py -3 -c "import sys" >nul 2>nul && set PY=py -3
if not defined PY python -c "import sys" >nul 2>nul && set PY=python
if not defined PY (
  echo Python is not installed on this computer.
  echo Get it from https://www.python.org/downloads/ and tick "Add python.exe to PATH" when installing.
  echo Then double-click this file again.
  pause
  exit /b 1
)
%PY% -c "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)"
if errorlevel 1 (
  echo The app needs Python 3.9 or newer. Get it from https://www.python.org/downloads/
  pause
  exit /b 1
)
%PY% app.py %*
if errorlevel 1 pause
