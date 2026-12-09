@echo off
title Planck.ai Stealth Copilot
set "TARGET_URL=http://localhost:3000/live"

echo ========================================================
echo  [Planck.ai] Launching Invisible Stealth Copilot (Local)...
echo  - Target: %TARGET_URL%
echo  - Invisible to Zoom, Teams ^& Google Meet
echo  - Standalone HUD window
echo ========================================================
cd /d "%~dp0"

:: Start local server in background if not already running
netstat -ano | findstr :3000 >nul
if errorlevel 1 (
    echo [Planck.ai] Starting local server on port 3000...
    start /b node server.js
    timeout /t 2 >nul
)

:: If Electron is locally installed, run the ghost overlay shield with local URL
if exist "%~dp0node_modules\.bin\electron.cmd" (
    call "%~dp0node_modules\.bin\electron.cmd" stealth-overlay.js %TARGET_URL%
    if not errorlevel 1 exit
)

:: Otherwise, launch distraction-free Chrome / Edge / Brave app window directly to local target
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" (
    start "" "%ProgramFiles%\Google\Chrome\Application\chrome.exe" --app="%TARGET_URL%?app=stealth&stealth=true" --window-size=580,640
    exit
)
if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" (
    start "" "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" --app="%TARGET_URL%?app=stealth&stealth=true" --window-size=580,640
    exit
)
if exist "%LocalAppData%\Google\Chrome\Application\chrome.exe" (
    start "" "%LocalAppData%\Google\Chrome\Application\chrome.exe" --app="%TARGET_URL%?app=stealth&stealth=true" --window-size=580,640
    exit
)
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" (
    start "" "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" --app="%TARGET_URL%?app=stealth&stealth=true" --window-size=580,640
    exit
)
if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" (
    start "" "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" --app="%TARGET_URL%?app=stealth&stealth=true" --window-size=580,640
    exit
)

:: Fallback
start "" "%TARGET_URL%?app=stealth&stealth=true"
exit
