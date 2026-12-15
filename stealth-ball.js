// Shared capture-excluded left-middle floating ball controller for Planck Stealth overlays
const fs = require('fs');
const path = require('path');

const BALL_WINDOW_SIZE = 68;
const LONG_PRESS_DRAG_MS = 220;
const MOVE_CANCEL_PX = 8;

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
    touch-action: none;
    transition: transform 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
    -webkit-app-region: no-drag;
  }
  #orb:hover {
    transform: scale(1.06);
    border-color: #38bdf8;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.65), 0 0 16px rgba(56, 189, 248, 0.50), inset 0 1px 1px rgba(255, 255, 255, 0.28);
  }
  #orb:active { transform: scale(0.95); }
  #orb.is-dragging,
  #orb.is-dragging:hover,
  #orb.is-dragging:active {
    cursor: grabbing;
    transform: scale(1.08);
    border-color: #7dd3fc;
    box-shadow: 0 6px 16px rgba(0, 0, 0, 0.72), 0 0 18px rgba(56, 189, 248, 0.72), inset 0 1px 2px rgba(255, 255, 255, 0.35);
  }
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
  <button id="orb" type="button" title="Click to restore • Hold to drag" aria-label="Restore Planck or hold to drag">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 2L4.5 13.5H11L10 22L19.5 10.5H13L13 2Z"/></svg>
    <span class="dot"></span>
  </button>
  <script>
    (() => {
      const LONG_PRESS_MS = ${LONG_PRESS_DRAG_MS};
      const MOVE_CANCEL_PX = ${MOVE_CANCEL_PX};
      const orb = document.getElementById('orb');
      let activePointerId = null;
      let downX = 0;
      let downY = 0;
      let isDragging = false;
      let movedTooFar = false;
      let pressTimer = null;
      let lastPointerActionAt = 0;

      function clearPressTimer() {
        if (pressTimer) {
          clearTimeout(pressTimer);
          pressTimer = null;
        }
      }

      function finishPointer(allowRestore) {
        clearPressTimer();
        const wasDragging = isDragging;
        const wasCancelled = movedTooFar;
        const ptrId = activePointerId;
        activePointerId = null;
        isDragging = false;
        movedTooFar = false;
        lastPointerActionAt = Date.now();
        orb.classList.remove('is-dragging');
        if (ptrId !== null) {
          try {
            if (orb.hasPointerCapture && orb.hasPointerCapture(ptrId)) {
              orb.releasePointerCapture(ptrId);
            }
          } catch (_) {}
        }
        if (wasDragging) {
          if (window.planckElectron && typeof window.planckElectron.endDragStealthBall === 'function') {
            window.planckElectron.endDragStealthBall();
          }
          return;
        }
        if (allowRestore && !wasCancelled && window.planckElectron && typeof window.planckElectron.restoreStealthWindow === 'function') {
          window.planckElectron.restoreStealthWindow();
        }
      }

      orb.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        clearPressTimer();
        activePointerId = e.pointerId;
        downX = e.screenX;
        downY = e.screenY;
        isDragging = false;
        movedTooFar = false;
        try { orb.setPointerCapture(e.pointerId); } catch (_) {}
        pressTimer = setTimeout(() => {
          pressTimer = null;
          if (activePointerId === null || movedTooFar) return;
          isDragging = true;
          orb.classList.add('is-dragging');
          if (window.planckElectron && typeof window.planckElectron.startDragStealthBall === 'function') {
            window.planckElectron.startDragStealthBall();
          }
        }, LONG_PRESS_MS);
      });

      orb.addEventListener('pointermove', (e) => {
        if (activePointerId !== e.pointerId || isDragging || movedTooFar) return;
        if (Math.hypot(e.screenX - downX, e.screenY - downY) >= MOVE_CANCEL_PX) {
          movedTooFar = true;
          clearPressTimer();
        }
      });

      orb.addEventListener('pointerup', (e) => {
        if (activePointerId !== e.pointerId) return;
        finishPointer(true);
      });

      orb.addEventListener('pointercancel', (e) => {
        if (activePointerId !== e.pointerId) return;
        finishPointer(false);
      });

      orb.addEventListener('lostpointercapture', () => {
        if (activePointerId !== null) finishPointer(false);
      });

      window.addEventListener('blur', () => {
        if (activePointerId !== null) finishPointer(false);
      });

      orb.addEventListener('click', () => {
        if (Date.now() - lastPointerActionAt < 400) return;
        if (window.planckElectron && typeof window.planckElectron.restoreStealthWindow === 'function') {
          window.planckElectron.restoreStealthWindow();
        }
      });
    })();
  </script>
</body>
</html>`;

/**
 * Computes default screen bounds placing the floating orb vertically centered on the left edge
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
 * Clamps a target (x, y) ball position inside the workArea of the display nearest cursorPoint
 * so the ball can move freely across monitors without getting lost off-screen.
 */
function clampBallPositionToWorkArea(screen, x, y, cursorPoint) {
  let disp = null;
  try {
    const pt = (cursorPoint && Number.isFinite(cursorPoint.x) && Number.isFinite(cursorPoint.y))
      ? { x: Math.round(cursorPoint.x), y: Math.round(cursorPoint.y) }
      : { x: Math.round(x), y: Math.round(y) };
    if (typeof screen.getDisplayNearestPoint === 'function') {
      disp = screen.getDisplayNearestPoint(pt);
    }
  } catch (_) {}
  if (!disp) disp = screen.getPrimaryDisplay();
  const wa = (disp && disp.workArea) ? disp.workArea : { x: 0, y: 0, width: 1280, height: 720 };
  const maxX = wa.x + Math.max(0, wa.width - BALL_WINDOW_SIZE);
  const maxY = wa.y + Math.max(0, wa.height - BALL_WINDOW_SIZE);
  return {
    x: Math.min(maxX, Math.max(wa.x, Math.round(x))),
    y: Math.min(maxY, Math.max(wa.y, Math.round(y))),
  };
}

function loadSavedBallPosition(stateFilePath) {
  if (!stateFilePath) return null;
  try {
    if (!fs.existsSync(stateFilePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
    if (parsed && Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
      return { x: Math.round(parsed.x), y: Math.round(parsed.y) };
    }
  } catch (_) {}
  return null;
}

function saveBallPosition(stateFilePath, pos) {
  if (!stateFilePath || !pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
  try {
    fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
    fs.writeFileSync(stateFilePath, JSON.stringify({ x: Math.round(pos.x), y: Math.round(pos.y) }), 'utf8');
  } catch (_) {}
}

/**
 * Manages the frameless, transparent, screen-capture-excluded floating restore ball window,
 * supporting short-click restore and long-press drag with cross-restart position persistence.
 */
function createStealthBallController({
  BrowserWindow,
  ipcMain,
  screen,
  preloadPath,
  iconPath,
  stateFilePath,
  getMainBounds,
  onRestore,
}) {
  let ballWindow = null;
  let ballReady = false;
  let pendingBallShow = false;
  let customBallPosition = loadSavedBallPosition(stateFilePath);
  let dragTimer = null;
  let dragOffset = null;
  let lastDragX = null;
  let lastDragY = null;

  function resolveBallBounds(refBounds) {
    if (customBallPosition) {
      const clamped = clampBallPositionToWorkArea(screen, customBallPosition.x, customBallPosition.y, customBallPosition);
      customBallPosition = clamped;
      return { ...clamped, width: BALL_WINDOW_SIZE, height: BALL_WINDOW_SIZE };
    }
    return computeLeftMiddleBallBounds(screen, refBounds || getMainBounds());
  }

  function stopDrag(persist) {
    if (dragTimer) {
      clearInterval(dragTimer);
      dragTimer = null;
    }
    dragOffset = null;
    lastDragX = null;
    lastDragY = null;
    if (persist && customBallPosition) {
      saveBallPosition(stateFilePath, customBallPosition);
    }
  }

  function startDrag() {
    if (!ballWindow || ballWindow.isDestroyed() || !ballWindow.isVisible()) return;
    stopDrag(false);
    const cursor = screen.getCursorScreenPoint();
    const [wx, wy] = ballWindow.getPosition();
    dragOffset = { dx: cursor.x - wx, dy: cursor.y - wy };
    lastDragX = wx;
    lastDragY = wy;

    dragTimer = setInterval(() => {
      if (!ballWindow || ballWindow.isDestroyed() || !ballWindow.isVisible() || !dragOffset) {
        stopDrag(true);
        return;
      }
      const pt = screen.getCursorScreenPoint();
      const clamped = clampBallPositionToWorkArea(screen, pt.x - dragOffset.dx, pt.y - dragOffset.dy, pt);
      if (clamped.x !== lastDragX || clamped.y !== lastDragY) {
        lastDragX = clamped.x;
        lastDragY = clamped.y;
        customBallPosition = { x: clamped.x, y: clamped.y };
        ballWindow.setBounds({ x: clamped.x, y: clamped.y, width: BALL_WINDOW_SIZE, height: BALL_WINDOW_SIZE });
      }
    }, 8);
  }

  ipcMain.removeAllListeners('restore-stealth-window');
  ipcMain.removeAllListeners('stealth-ball-drag-start');
  ipcMain.removeAllListeners('stealth-ball-drag-end');
  ipcMain.on('restore-stealth-window', () => {
    stopDrag(false);
    onRestore();
  });
  ipcMain.on('stealth-ball-drag-start', () => startDrag());
  ipcMain.on('stealth-ball-drag-end', () => stopDrag(true));

  function enforceStealthFlags(win) {
    win.setContentProtection(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setSkipTaskbar(true);
  }

  function showBall(refBounds) {
    const bounds = resolveBallBounds(refBounds);
    pendingBallShow = true;
    if (!ballWindow || ballWindow.isDestroyed()) {
      ballReady = false;
      ballWindow = new BrowserWindow({
        ...bounds,
        minWidth: BALL_WINDOW_SIZE,
        minHeight: BALL_WINDOW_SIZE,
        maxWidth: BALL_WINDOW_SIZE,
        maxHeight: BALL_WINDOW_SIZE,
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
      ballWindow.on('blur', () => stopDrag(true));
      ballWindow.once('ready-to-show', () => {
        ballReady = true;
        if (pendingBallShow && ballWindow && !ballWindow.isDestroyed()) {
          const fresh = resolveBallBounds(getMainBounds());
          ballWindow.setBounds(fresh);
          enforceStealthFlags(ballWindow);
          ballWindow.show();
        }
      });
      ballWindow.on('closed', () => {
        stopDrag(false);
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
    stopDrag(true);
    pendingBallShow = false;
    if (ballWindow && !ballWindow.isDestroyed()) {
      ballWindow.hide();
    }
  }

  function destroyBall() {
    stopDrag(false);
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
  LONG_PRESS_DRAG_MS,
  MOVE_CANCEL_PX,
  BALL_HTML,
  computeLeftMiddleBallBounds,
  clampBallPositionToWorkArea,
  loadSavedBallPosition,
  saveBallPosition,
  createStealthBallController,
};
