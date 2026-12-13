@echo off
setlocal
where node >nul 2>nul
if errorlevel 1 (
  echo [start-hub.cmd] Node.js not found. Please install Node.js 20+.
  exit /b 1
)
node "%~dp0scripts\hub.mjs" %*
exit /b %ERRORLEVEL%
