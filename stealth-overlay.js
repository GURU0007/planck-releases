// planck.ai — Stealth Invisible Teleprompter Overlay
// Uses OS-level capture exclusion (WDA_EXCLUDEFROMCAPTURE on Windows, NSWindowSharingNone on macOS)
// The window is 100% visible on your physical screen, but completely INVISIBLE to Zoom, Meet, Teams screen shares!

const { app, BrowserWindow, Menu, screen, globalShortcut, session, desktopCapturer, shell, ipcMain } = require('electron');
const path = require('path');
const http = require('http');

ipcMain.on('open-external', (_event, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    shell.openExternal(url).catch(() => {});
  }
});

// Prevent Chromium from throttling audio and background timers in the overlay
app.setName('Planck');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

let mainWindow = null;

function createStealthWindow() {
  Menu.setApplicationMenu(null);
  const primaryDisplay = screen.getPrimaryDisplay();
  const { width, height } = primaryDisplay.workAreaSize;

  const winWidth = Math.min(510, Math.floor(width * 0.37));
  const winHeight = Math.min(552, Math.floor(height * 0.62));
  const initialBounds = {
    x: Math.floor((width - winWidth) / 2),
    y: 0,
    width: winWidth,
    height: winHeight,
  };

  mainWindow = new BrowserWindow({
    ...initialBounds,
    alwaysOnTop: true,
    transparent: false,
    opacity: 0.90, // Readable dark stealth overlay over bright backgrounds
    frame: true,
    autoHideMenuBar: true,
    title: 'Planck',
    skipTaskbar: true, // Invisible on taskbar
    icon: path.join(__dirname, 'icon.ico'),
    hasShadow: true,
    resizable: true,
    minimizable: true,
    maximizable: false,
    minWidth: 360,
    minHeight: 480,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
      partition: 'persist:planck-stealth',
    }
  });

  // Collapse-to-bar minimize & restore (keeps native ─ □ × titlebar visible)
  let isCollapsedToBar = false;
  let savedExpandedBounds = { ...initialBounds };
  let animTimer = null;

  function animateBounds(from, to, durationMs, onDone) {
    if (animTimer) {
      clearInterval(animTimer);
      animTimer = null;
    }
    const start = Date.now();
    const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
    animTimer = setInterval(() => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        clearInterval(animTimer);
        animTimer = null;
        return;
      }
      const t = Math.min(1, (Date.now() - start) / durationMs);
      const ease = easeOutCubic(t);
      mainWindow.setBounds({
        x: Math.round(from.x + (to.x - from.x) * ease),
        y: Math.round(from.y + (to.y - from.y) * ease),
        width: Math.round(from.width + (to.width - from.width) * ease),
        height: Math.round(from.height + (to.height - from.height) * ease),
      });
      if (t >= 1) {
        clearInterval(animTimer);
        animTimer = null;
        if (onDone) onDone();
      }
    }, 16);
  }

  function collapseToBar() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!isCollapsedToBar) {
      const current = mainWindow.getBounds();
      if (current.height > 100) {
        savedExpandedBounds = current;
      }
      isCollapsedToBar = true;
    }
    const b = savedExpandedBounds || mainWindow.getBounds();
    // Clear maximumSize before enabling maximizable so Windows DWM enables the □ button
    mainWindow.setMinimumSize(320, 34);
    mainWindow.setMaximumSize(0, 0);
    mainWindow.setMinimizable(false);
    mainWindow.setMaximizable(true);
    animateBounds(b, { x: b.x, y: b.y, width: b.width, height: 34 }, 180, () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setAlwaysOnTop(true, 'screen-saver');
        mainWindow.setSkipTaskbar(true);
      }
    });
  }

  function restoreFromBar() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    if (isCollapsedToBar && savedExpandedBounds) {
      isCollapsedToBar = false;
      const collapsedBounds = {
        x: savedExpandedBounds.x,
        y: savedExpandedBounds.y,
        width: savedExpandedBounds.width,
        height: 34,
      };
      mainWindow.setBounds(collapsedBounds);
      mainWindow.setMaximumSize(0, 0);
      mainWindow.setMaximizable(false);
      mainWindow.setMinimizable(true);
      animateBounds(collapsedBounds, savedExpandedBounds, 180, () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setMinimumSize(360, 480);
          mainWindow.setAlwaysOnTop(true, 'screen-saver');
          mainWindow.setSkipTaskbar(true);
        }
      });
    } else {
      mainWindow.setMaximizable(false);
      if (savedExpandedBounds) mainWindow.setBounds(savedExpandedBounds);
    }
  }

  mainWindow.on('minimize', (event) => {
    event.preventDefault();
    setImmediate(collapseToBar);
  });

  mainWindow.on('maximize', (event) => {
    event.preventDefault();
    setImmediate(restoreFromBar);
  });

  ipcMain.removeAllListeners('overlay-minimize');
  ipcMain.removeAllListeners('overlay-maximize');
  ipcMain.removeAllListeners('overlay-toggle-compact');
  ipcMain.on('overlay-minimize', () => collapseToBar());
  ipcMain.on('overlay-maximize', () => restoreFromBar());
  ipcMain.on('overlay-toggle-compact', () => (isCollapsedToBar ? restoreFromBar() : collapseToBar()));

  // Dynamic Window Opacity Controller & Proctor Title Camouflage
  let currentStealthOpacity = 0.8;
  mainWindow.on('page-title-updated', (event, title) => {
    event.preventDefault();
    if (title && title.startsWith('__OPACITY__:')) {
      const opacity = parseFloat(title.replace('__OPACITY__:', ''));
      if (!isNaN(opacity)) {
        const snapped = Math.min(1.0, Math.max(0.60, Math.round((opacity * 100) / 5) * 5 / 100));
        currentStealthOpacity = snapped;
        mainWindow.setOpacity(snapped);
      }
    } else if (title === '__INSTALL_UPDATE__') {
      try {
        const { autoUpdater } = require('electron-updater');
        autoUpdater.quitAndInstall();
      } catch (_) {}
    }
    if (title && title.startsWith('__OS_INPUT__:')) {
      try {
        const rawJson = title.replace('__OS_INPUT__:', '');
        const inputData = JSON.parse(decodeURIComponent(rawJson));
        const inputSynth = (process.platform === 'darwin')
          ? require('./mac_os_input_synthesizer')
          : require('./electron_os_input_synthesizer');
        const primDisp = screen.getPrimaryDisplay();
        if (primDisp && primDisp.bounds) {
          inputSynth.setScreenBounds(primDisp.bounds.width, primDisp.bounds.height);
        }
        inputSynth.handleInput(inputData);
      } catch (err) {
        console.error('[Stealth OS Input Bridge Error]:', err);
      }
    }
    // Always enforce clean OS window title in Task Manager
    mainWindow.setTitle('Planck');
  });

  // Inject Electron stealth environment flags & zero-native-dialog shield into web context
  mainWindow.webContents.on('dom-ready', () => {
    mainWindow.webContents.executeJavaScript(`
      window._isElectronStealthApp = true;
      document.documentElement.classList.add('is-stealth-app');
      const b = document.getElementById('mockPracticeNoticeBanner');
      if (b) b.remove();
      window._electronSetWindowOpacity = function(val) {
        document.title = "__OPACITY__:" + val;
      };
      // Hard-block native OS dialogs (alert/confirm/prompt) that bypass WDA_EXCLUDEFROMCAPTURE
      window.alert = function(msg) {
        if (typeof window.showStealthToast === 'function') window.showStealthToast(String(msg || ''), 'warn', 4000);
      };
      window.confirm = function(msg) {
        if (typeof window.showStealthToast === 'function') window.showStealthToast(String(msg || ''), 'warn', 4000);
        return false;
      };
      window.prompt = function(msg) {
        if (typeof window.showStealthToast === 'function') window.showStealthToast(String(msg || ''), 'info', 4000);
        return null;
      };
    `);
  });

  // Explicitly enforce taskbar invisibility & default see-through opacity on Windows
  mainWindow.once('ready-to-show', () => {
    mainWindow.setSkipTaskbar(true);
    mainWindow.setOpacity(0.75);
    mainWindow.show();
  });

  // =========================================================================
  // THE SECRET VAULT / GHOST OVERLAY SHIELD:
  // Windows: calls SetWindowDisplayAffinity(hWnd, WDA_EXCLUDEFROMCAPTURE)
  // macOS: calls [window setSharingType:NSWindowSharingNone]
  // Zoom, Google Meet, Microsoft Teams, Slack, and Screen Recorders CANNOT CAPTURE THIS WINDOW!
  // =========================================================================
  mainWindow.setContentProtection(true);

  // Auto-detect: Accept CLI arg URL, or check localhost:3000, otherwise use Render cloud
  const localUrl = 'http://localhost:3000/live?app=stealth&stealth=true';
  const renderUrl = 'https://planck-ai.onrender.com/live?app=stealth&stealth=true';

  const cliUrl = process.argv.slice(1).find(arg => arg && (arg.startsWith('http://') || arg.startsWith('https://')));

  if (cliUrl) {
    const finalUrl = cliUrl.includes('?') ? `${cliUrl}&app=stealth&stealth=true` : `${cliUrl}?app=stealth&stealth=true`;
    console.log('[Stealth Overlay] Using CLI URL:', finalUrl);
    mainWindow.loadURL(finalUrl);
  } else if (process.env.PLANCK_URL) {
    console.log('[Stealth Overlay] Using custom PLANCK_URL:', process.env.PLANCK_URL);
    mainWindow.loadURL(process.env.PLANCK_URL);
  } else {
    const probeReq = http.get('http://localhost:3000/api/status', (res) => {
      if (res.statusCode === 200) {
        console.log('[Stealth Overlay] Connected to Local Server (0ms latency):', localUrl);
        mainWindow.loadURL(localUrl);
      } else {
        console.log('[Stealth Overlay] Connected to Cloud Server:', renderUrl);
        mainWindow.loadURL(renderUrl);
      }
    });
    probeReq.on('error', () => {
      console.log('[Stealth Overlay] Connected to Cloud Server:', renderUrl);
      mainWindow.loadURL(renderUrl);
    });
    probeReq.setTimeout(600, () => {
      probeReq.destroy();
      console.log('[Stealth Overlay] Connected to Cloud Server:', renderUrl);
      mainWindow.loadURL(renderUrl);
    });
  }

  // Enable F5, Ctrl+R to quickly reload, and F12 / Ctrl+Shift+I to open DevTools
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r') || (input.meta && input.key.toLowerCase() === 'r')) {
      console.log('[Stealth] Reloading page...');
      mainWindow.reload();
    }
    if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) {
      mainWindow.webContents.toggleDevTools();
    }
  });

  // Global Panic Shortcut: Ctrl+Shift+H to immediately hide or unhide overlay
  globalShortcut.register('CommandOrControl+Shift+H', () => {
    if (mainWindow.isVisible()) {
      mainWindow.hide();
      console.log('[Stealth] Overlay hidden');
    } else {
      mainWindow.show();
      mainWindow.setSkipTaskbar(true);
      console.log('[Stealth] Overlay restored');
    }
  });

  // Global Smooth Minimize / Maximize Toggle: Ctrl+Shift+M
  globalShortcut.register('CommandOrControl+Shift+M', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (isCollapsedToBar) {
        restoreFromBar();
      } else {
        collapseToBar();
      }
      mainWindow.webContents.executeJavaScript(`
        if (typeof window.showStealthToast === 'function') {
          window.showStealthToast('${isCollapsedToBar ? '🔽 Overlay Minimized' : '🔼 Overlay Maximized'}');
        }
      `);
    }
  });

  // Global Quick Quit: Ctrl+Shift+Q to exit completely
  globalShortcut.register('CommandOrControl+Shift+Q', () => {
    console.log('[Stealth] Quitting overlay...');
    app.quit();
  });

  // Global Stealth Code Snapper Hotkey: Ctrl+Shift+S (Preserves exact mouse cursor position!)
  globalShortcut.register('CommandOrControl+Shift+S', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      console.log('[Stealth] Hotkey Ctrl+Shift+S triggered - snapping screen without moving mouse cursor...');
      mainWindow.webContents.executeJavaScript('if (window.PlanckCodeSnapper) window.PlanckCodeSnapper.snap();');
    }
  });

  // Global Click-Through Toggle: Ctrl+Shift+X (Allows clicking through the overlay directly into LeetCode / IDE)
  let isClickThrough = false;
  globalShortcut.register('CommandOrControl+Shift+X', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      isClickThrough = !isClickThrough;
      mainWindow.setIgnoreMouseEvents(isClickThrough, { forward: true });
      console.log(`[Stealth] Click-through mode: ${isClickThrough ? 'ENABLED (Clicks pass through)' : 'DISABLED (Interactive)'}`);
      mainWindow.webContents.executeJavaScript(`
        if (typeof window.showStealthToast === 'function') {
          window.showStealthToast('${isClickThrough ? '🛡️ Click-Through Mode ON (Clicks pass through to IDE)' : '🖱️ Interactive Mode ON'}');
        } else {
          console.log('[Stealth HUD] Click-through: ${isClickThrough}');
        }
      `);
    }
  });

  // Dynamic Opacity Cycle Hotkeys: Ctrl+Shift+Up (Brighter +5%) / Ctrl+Shift+Down (More Transparent -5%, min 60%)
  globalShortcut.register('CommandOrControl+Shift+Up', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      currentStealthOpacity = Math.min(1.0, Math.round(((currentStealthOpacity * 100) + 5) / 5) * 5 / 100);
      mainWindow.setOpacity(currentStealthOpacity);
      console.log(`[Stealth] Opacity increased to: ${Math.round(currentStealthOpacity * 100)}%`);
      mainWindow.webContents.executeJavaScript(`
        if (typeof window._syncStealthOpacitySlider === 'function') window._syncStealthOpacitySlider(${currentStealthOpacity});
        if (typeof window.showStealthToast === 'function') {
          window.showStealthToast('👁️ Overlay Opacity: ${Math.round(currentStealthOpacity * 100)}%');
        }
      `);
    }
  });

  globalShortcut.register('CommandOrControl+Shift+Down', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      currentStealthOpacity = Math.max(0.60, Math.round(((currentStealthOpacity * 100) - 5) / 5) * 5 / 100);
      mainWindow.setOpacity(currentStealthOpacity);
      console.log(`[Stealth] Opacity decreased to: ${Math.round(currentStealthOpacity * 100)}%`);
      mainWindow.webContents.executeJavaScript(`
        if (typeof window._syncStealthOpacitySlider === 'function') window._syncStealthOpacitySlider(${currentStealthOpacity});
        if (typeof window.showStealthToast === 'function') {
          window.showStealthToast('👁️ Overlay Opacity: ${Math.round(currentStealthOpacity * 100)}%');
        }
      `);
    }
  });

  // Open external links (e.g. Google sign-in, which Google blocks inside embedded webviews) in the system browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  // Check for packaged desktop app updates in the background (no-op in dev)
  if (app.isPackaged) {
    try {
      const { autoUpdater } = require('electron-updater');
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = true;
      const showUpdateBanner = (text, showRestart) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const js = `(() => {
          let b = document.getElementById('planck-autoupdate-banner');
          if (!b) {
            b = document.createElement('div');
            b.id = 'planck-autoupdate-banner';
            b.style.cssText = 'position:fixed;top:6px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#1e1b4b;color:#e0e7ff;border:1px solid #4f46e5;border-radius:8px;padding:6px 12px;font:600 11px/1.3 system-ui,sans-serif;display:flex;align-items:center;gap:8px;box-shadow:0 4px 16px rgba(0,0,0,0.45);';
            document.body.appendChild(b);
          }
          b.innerHTML = '';
          const span = document.createElement('span');
          span.textContent = ${JSON.stringify(text)};
          b.appendChild(span);
          if (${Boolean(showRestart)}) {
            const btn = document.createElement('button');
            btn.textContent = 'Restart & Update';
            btn.style.cssText = 'background:#4f46e5;color:#fff;border:none;border-radius:5px;padding:3px 8px;font:600 11px system-ui,sans-serif;cursor:pointer;';
            btn.onclick = () => { document.title = '__INSTALL_UPDATE__'; };
            b.appendChild(btn);
          }
        })();`;
        mainWindow.webContents.executeJavaScript(js).catch(() => {});
      };
      autoUpdater.on('update-available', (info) => {
        showUpdateBanner(`Downloading update v${info?.version || ''}...`, false);
      });
      autoUpdater.on('update-downloaded', (info) => {
        showUpdateBanner(`Update v${info?.version || ''} ready`, true);
      });
      autoUpdater.checkForUpdatesAndNotify().catch(() => {});
    } catch (_) {}
  }

  // Flush persist:planck-stealth cookies to disk before quit so sessions survive window close
  app.on('before-quit', () => {
    try {
      const { session } = require('electron');
      session.fromPartition('persist:planck-stealth').cookies.flushStore().catch(() => {});
    } catch (_) {}
  });

  // Force ALL webContents popups, window.open calls, and auth navigations across the entire app to open in the user's default system browser (Chrome)
  app.on('web-contents-created', (event, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (url.includes('/api/auth/google') || url.includes('/api/auth/desktop') || url.includes('auth/v1/authorize') || /^https?:\/\//i.test(url)) {
        shell.openExternal(url).catch(() => {});
      }
      return { action: 'deny' };
    });
    contents.on('will-navigate', (event, url) => {
      if (url.includes('/api/auth/google') || url.includes('/api/auth/desktop') || url.includes('auth/v1/authorize')) {
        event.preventDefault();
        shell.openExternal(url).catch(() => {});
      }
    });
  });

  const stealthSession = session.fromPartition('persist:planck-stealth');

  // Purge any legacy service workers and stale offline cache traps that cause net::ERR_CACHE_MISS
  stealthSession.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] }).catch(() => {});
  stealthSession.clearCache().catch(() => {});

  const setupSession = (sess) => {
    sess.setPermissionRequestHandler((webContents, permission, callback) => callback(true));
    sess.setPermissionCheckHandler(() => true);
    sess.setDevicePermissionHandler(() => true);

    // Enable 1-click audio capture inside Electron (captures loopback audio from speakers/headphones)
    sess.setDisplayMediaRequestHandler(async (request, callback) => {
      try {
        // ONLY query physical displays ('screen'). Exclude 'window' so the stealth app never captures itself!
        // thumbnailSize: {width:0, height:0} bypasses GDI thumbnail generation for instant <5ms acquisition
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 0, height: 0 },
          fetchWindowIcons: false
        });
        if (sources && sources.length > 0) {
          callback({ video: sources[0], audio: 'loopback' });
        } else {
          callback(null);
        }
      } catch (err) {
        console.error('[Stealth Overlay] Display media handler error:', err);
        callback(null);
      }
    });
  };

  // Configure permissions & loopback audio capture on both default and custom stealth partition
  setupSession(session.defaultSession);
  setupSession(stealthSession);

  createStealthWindow();
  // Pre-warm OS input synthesizer daemon so the first remote control event executes immediately
  try {
    const inputSynth = (process.platform === 'darwin')
      ? require('./mac_os_input_synthesizer')
      : require('./electron_os_input_synthesizer');
    const primDisp = screen.getPrimaryDisplay();
    if (primDisp && primDisp.bounds) {
      inputSynth.setScreenBounds(primDisp.bounds.width, primDisp.bounds.height);
    }
  } catch (e) {}
  console.log('====================================================');
  console.log('🛡️ PLANCK.AI STEALTH OVERLAY RUNNING');
  console.log('   - Windows Screen Capture Exclusion: ACTIVE');
  console.log('   - Taskbar Invisibility (WS_EX_TOOLWINDOW): ACTIVE');
  console.log('   - Loopback Audio Capture: ENABLED');
  console.log('   - Zoom, Google Meet & Teams see through this window');
  console.log('   - Toggle visibility anytime with: Ctrl+Shift+H');
  console.log('====================================================');
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
