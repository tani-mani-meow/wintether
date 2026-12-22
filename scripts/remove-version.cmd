
@echo off
setlocal
cd /d "%LOCALAPPDATA%"
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0uninstall-wintether.ps1" -InstallDirectory "%~1"
exit /b %errorlevel%
