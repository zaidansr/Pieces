@echo off
setlocal
cd /d "%~dp0"
set "WORK_DIR=%USERPROFILE%\Documents\Codex\2026-12-05\new-chat-4\work"
if exist "..\..\work\electron-45.6.1\electron.exe" (
  start "" "..\..\work\electron-45.6.1\electron.exe" "%~dp0."
  exit /b
)
if exist "%WORK_DIR%\electron-45.6.1\electron.exe" (
  start "" "%WORK_DIR%\electron-45.6.1\electron.exe" "%~dp0."
  exit /b
)
call pnpm start
if errorlevel 1 pause
