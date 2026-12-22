
@echo off
setlocal
if not exist "%~dp0runtime\node.exe" (
  echo Run install.cmd from the staged Wintether distribution.
  exit /b 1
)
"%~dp0runtime\node.exe" "%~dp0scripts\install-wintether.mjs" %*
exit /b %errorlevel%
