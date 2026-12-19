@echo off
rem Double-click this file to install EasyCanvas for you (no admin rights needed).
title Install EasyCanvas
cd /d "%~dp0"
call :find_python
if not defined PY (
  echo EasyCanvas needs Python 3.9 or newer, which isn't on this computer yet.
  where winget >nul 2>nul
  if errorlevel 1 goto manual_python
  choice /m "Install Python now (from Microsoft's app installer, about 30 MB)"
  if errorlevel 2 goto manual_python
  winget install -e --id Python.Python.3.12 --scope user --source winget
  rem the new Python isn't on this window's PATH yet, so look in its usual place too
  set "PATH=%LOCALAPPDATA%\Programs\Python\Python312;%LOCALAPPDATA%\Programs\Python\Launcher;%PATH%"
  call :find_python
  if not defined PY goto manual_python
)
%PY% canvas-app\install.py
if errorlevel 1 pause
exit /b

:find_python
set PY=
py -3 -c "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>nul && set PY=py -3
if not defined PY python -c "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>nul && set PY=python
exit /b

:manual_python
echo.
echo Get Python from https://www.python.org/downloads/ and tick "Add python.exe to PATH" when installing.
echo Then double-click this file again.
start "" https://www.python.org/downloads/
pause
exit /b 1
