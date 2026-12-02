@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-formpilot.ps1" %*
if errorlevel 1 (
  echo.
  echo FormPilot failed to start. Review the message above.
  if /i not "%~1"=="-NoBrowser" pause
  exit /b 1
)
endlocal
