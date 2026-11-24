@echo off
title Planck.ai Stealth HUD Launcher
echo ===================================================
echo     PLANCK.AI STEALTH HUD - 1-CLICK LAUNCHER
echo   OS Screen Capture Immunity: ACTIVE (WDA_EXCLUDEFROMCAPTURE)
echo ===================================================
echo.
echo Hotkey Guide:
echo   - Ctrl+Shift+H     : Toggle Hide / Show Overlay (Panic button)
echo   - Ctrl+Shift+X     : Toggle Click-Through Mode (Interact with IDE underneath)
echo   - Ctrl+Shift+S     : Snap LeetCode Question without moving mouse cursor
echo   - Ctrl+Shift+Up/Dn : Adjust HUD Transparency / Opacity
echo   - Ctrl+Shift+Q     : Quit Overlay
echo.

:: Launch Electron stealth overlay
npx electron stealth-overlay.js
pause
