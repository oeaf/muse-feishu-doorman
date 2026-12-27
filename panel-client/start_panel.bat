@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start_panel.ps1" %*
if errorlevel 1 (
  echo.
  echo [ERROR] Failed to start Muse Doorman Panel.
  pause
  exit /b 1
)
exit /b 0
