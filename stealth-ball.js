// Shared capture-excluded left-middle floating ball controller for Planck Stealth overlays
const BALL_WINDOW_SIZE = 68;
const BALL_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>Planck</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; -webkit-user-select: none; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  #orb {
    position: relative;
    width: 52px;
    height: 52px;
    border-radius: 50%;
    border: 1.5px solid rgba(56, 189, 248, 0.78);
    background: radial-gradient(circle at 32% 28%, #2a3040 0%, #151822 72%, #0e1017 100%);
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.55), 0 0 12px rgba(56, 189, 248, 0.30), inset 0 1px 1px rgba(255, 255, 255, 0.20);
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    outline: none;
    transition: transform 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
    -webkit-app-region: no-drag;
  }
  #orb:hover {
    transform: scale(1.06);
    border-color: #38bdf8;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.65), 0 0 16px rgba(56, 189, 248, 0.50), inset 0 1px 1px rgba(255, 255, 255, 0.28);
  }
  #orb:active { transform: scale(0.95); }
  svg { width: 22px; height: 22px; fill: #38bdf8; filter: drop-shadow(0 0 6px rgba(56, 189, 248, 0.55)); pointer-events: none; }
  .dot {
    position: absolute;
    right: 2px;
    bottom: 2px;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: #22c55e;
    border: 2px solid #0e1017;
    box-shadow: 0 0 6px #22c55e;
    pointer-events: none;
  }
</style>
</head>
<body>
  <button id="orb" type="button" title="Restore Planck" aria-label="Restore Planck">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 2L4.5 13.5H11L10 22L19.5 10.5H13L13 2Z"/></svg>
    <span class="dot"></span>
  </button>
  <script>
    document.getElementById('orb').addEventListener('click', () => {
      if (window.planckElectron && typeof window.planckElectron.restoreStealthWindow === 'function') {
        window.planckElectron.restoreStealthWindow();
      }
    });
  </script>
</body>
</html>`;

/**
 * Computes screen bounds placing the floating orb vertically centered on the left edge
 * of the display work area matching refBounds (falling back to primary display).
 */
function computeLeftMiddleBallBounds(screen, refBounds) {
  let targetDisplay = null;
  try {
    if (refBounds && typeof refBounds.x === 'number' && typeof refBounds.width === 'number') {
      targetDisplay = screen.getDisplayMatching(refBounds);
    }
  } catch (_) {}
  if (!targetDisplay) targetDisplay = screen.getPrimaryDisplay();
  const wa = (targetDisplay && targetDisplay.workArea) ? targetDisplay.workArea : { x: 0, y: 0, width: 1280, height: 720 };
  return {
    x: wa.x + 12,
    y: wa.y + Math.round((wa.height - BALL_WINDOW_SIZE) / 2),
    width: BALL_WINDOW_SIZE,
    height: BALL_WINDOW_SIZE,
  };
}

/**
 * Manages the frameless, transparent, screen-capture-excluded floating restore ball window.
 */
function createStealthBallController({ BrowserWindow, ipcMain, screen, preloadPath, iconPath, getMainBounds, onRestore }) {
  let ballWindow = null;
  let ballReady = false;
  let pendingBallShow = false;

  ipcMain.removeAllListeners('restore-stealth-window');
  ipcMain.on('restore-stealth-window', () => onRestore());

  function enforceStealthFlags(win) {
    win.setContentProtection(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setSkipTaskbar(true);
  }

  function showBall(refBounds) {
    const bounds = computeLeftMiddleBallBounds(screen, refBounds || getMainBounds());
    pendingBallShow = true;
    if (!ballWindow || ballWindow.isDestroyed()) {
      ballReady = false;
      ballWindow = new BrowserWindow({
        ...bounds,
        alwaysOnTop: true,
        transparent: true,
        backgroundColor: '#00000000',
        opacity: 0.92,
        frame: false,
        hasShadow: false,
        skipTaskbar: true,
        resizable: false,
        maximizable: false,
        minimizable: false,
        fullscreenable: false,
        icon: iconPath,
        show: false,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          preload: preloadPath,
        },
      });
      enforceStealthFlags(ballWindow);
      ballWindow.once('ready-to-show', () => {
        ballReady = true;
        if (pendingBallShow && ballWindow && !ballWindow.isDestroyed()) {
          ballWindow.setBounds(computeLeftMiddleBallBounds(screen, getMainBounds()));
          enforceStealthFlags(ballWindow);
          ballWindow.show();
        }
      });
      ballWindow.on('closed', () => {
        ballWindow = null;
        ballReady = false;
        pendingBallShow = false;
      });
      ballWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(BALL_HTML)}`);
      return;
    }
    ballWindow.setBounds(bounds);
    enforceStealthFlags(ballWindow);
    if (ballReady) ballWindow.show();
  }

  function hideBall() {
    pendingBallShow = false;
    if (ballWindow && !ballWindow.isDestroyed()) {
      ballWindow.hide();
    }
  }

  function destroyBall() {
    pendingBallShow = false;
    if (ballWindow && !ballWindow.isDestroyed()) {
      ballWindow.destroy();
    }
    ballWindow = null;
  }

  function isBallVisible() {
    return Boolean(ballWindow && !ballWindow.isDestroyed() && ballWindow.isVisible());
  }

  return { showBall, hideBall, destroyBall, isBallVisible };
}

module.exports = {
  BALL_WINDOW_SIZE,
  BALL_HTML,
  computeLeftMiddleBallBounds,
  createStealthBallController,
};
