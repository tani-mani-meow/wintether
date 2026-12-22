
@echo off
setlocal
if /i "%~1"=="uninstall" goto uninstall
if exist "%~dp0runtime\node.exe" (
  "%~dp0runtime\node.exe" "%~dp0host\wintether.js" %*
) else (
  node "%~dp0host\wintether.js" %*
)
exit /b %errorlevel%

:uninstall
"%~dp0runtime\node.exe" "%~dp0host\wintether.js" uninstall --prepare
if errorlevel 1 exit /b 1
"%LOCALAPPDATA%\Wintether\remove-version.cmd" "%~dp0."
