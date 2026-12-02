@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\stop-formpilot.ps1" %*
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)
endlocal
