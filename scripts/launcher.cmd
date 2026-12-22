@echo off
setlocal
"%~dp0wintether-node.exe" "%~dp0launcher.mjs" %*
exit /b %errorlevel%
