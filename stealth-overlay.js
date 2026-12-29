// planck.ai — Stealth Invisible Teleprompter Overlay
// Uses OS-level capture exclusion (WDA_EXCLUDEFROMCAPTURE on Windows, NSWindowSharingNone on macOS)
// The window is 100% visible on your physical screen, but completely INVISIBLE to Zoom, Meet, Teams screen shares!

const { app, BrowserWindow, WebContentsView, Menu, screen, globalShortcut, session, desktopCapturer, shell, ipcMain, systemPreferences } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { createStealthBallController } = require('./stealth-ball');
const { recognizeImages: recognizeNativeImages } = require('./native_os_ocr');

const TITLEBAR_HEIGHT = 36;
const RELEASES_API_URL = 'https://api.github.com/repos/GURU0007/planck-releases/releases/latest';

function logSnapDiag(msg, data = null) {
  const line = `[${new Date().toISOString()}] [SnapDiag] ${msg}${data !== null && data !== undefined ? ' ' + JSON.stringify(data) : ''}`;
  console.log(line);
  try {
    const logDir = app.getPath('logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, 'snap-diag.log'), line + '\n');
  } catch (e) {}
}

ipcMain.on('planck-snap-diag', (_event, payload) => {
  if (payload && typeof payload === 'object') {
    logSnapDiag(`[Renderer] ${payload.msg || ''}`, payload.data ?? null);
  }
});

ipcMain.handle('planck-native-ocr', async (_event, images) => {
  return recognizeNativeImages(images);
});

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
let contentView = null;
let updateBannerState = null; // { text, ready, fallback, installing, releaseUrl, installerPath }
let isInstallingUpdate = false;
let macAudioTeeInstance = null;

async function stopMacSystemAudioCapture() {
  const inst = macAudioTeeInstance;
  macAudioTeeInstance = null;
  if (!inst) return;
  try { inst.removeAllListeners(); } catch (_) {}
  try { await inst.stop(); } catch (_) {}
}

ipcMain.on('planck-get-version', (event) => {
  event.returnValue = app.getVersion();
});

ipcMain.handle('mac-system-audio-start', async () => {
  if (process.platform !== 'darwin') {
    return { ok: false, error: 'macOS-only CoreAudio Tap helper' };
  }
  await stopMacSystemAudioCapture();
  try {
    let realFs = fs;
    try { realFs = require('original-fs'); } catch (_) {}
    const candidateBins = [
      path.join(process.resourcesPath || '', 'app.asar.unpacked', 'node_modules', 'audiotee', 'bin', 'audiotee'),
      path.join(process.resourcesPath || '', 'app', 'node_modules', 'audiotee', 'bin', 'audiotee'),
      path.join(__dirname, 'node_modules', 'audiotee', 'bin', 'audiotee'),
    ];
    const binaryPath = candidateBins.find((p) => p && !p.includes(`.asar${path.sep}`) && realFs.existsSync(p));
    if (!binaryPath) {
      return { ok: false, error: 'AudioTee binary missing from app bundle' };
    }
    try {
      if ((realFs.statSync(binaryPath).mode & 0o111) === 0) realFs.chmodSync(binaryPath, 0o755);
    } catch (_) {}
    const { AudioTee } = await import('audiotee');
    const tee = new AudioTee({
      sampleRate: 16000,
      chunkDurationMs: 50,
      binaryPath,
    });
    macAudioTeeInstance = tee;
    const recentStderr = [];

    tee.on('data', ({ data }) => {
      if (macAudioTeeInstance !== tee || !data || !data.length) return;
      if (contentView && !contentView.webContents.isDestroyed()) {
        contentView.webContents.send('mac-system-audio-data', data);
      }
    });
    tee.on('error', (err) => {
      const detail = [err?.message || String(err), recentStderr.join(' | ')].filter(Boolean).join(' :: ');
      console.error('[Mac AudioTee] Error:', detail);
      if (macAudioTeeInstance === tee) {
        macAudioTeeInstance = null;
      }
      if (contentView && !contentView.webContents.isDestroyed()) {
        contentView.webContents.send('mac-system-audio-error', detail);
      }
    });

    await tee.start();
    if (tee.process && tee.process.stderr) {
      tee.process.stderr.on('data', (chunk) => {
        const lines = String(chunk || '').split('\n').map((s) => s.trim()).filter(Boolean);
        for (const line of lines) {
          recentStderr.push(line);
          if (recentStderr.length > 4) recentStderr.shift();
        }
      });
    }
    return { ok: true, sampleRate: 16000 };
  } catch (err) {
    console.error('[Mac AudioTee] Failed to start:', err?.message || err);
    await stopMacSystemAudioCapture();
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle('mac-system-audio-stop', async () => {
  await stopMacSystemAudioCapture();
  return { ok: true };
});
let fallbackOpenCooldownUntil = 0;
let restoreStealthWindowOnSecondInstance = null;
let isFlushingCookiesOnQuit = false;

async function flushStealthCookiesBeforeQuit() {
  if (isFlushingCookiesOnQuit) return;
  isFlushingCookiesOnQuit = true;
  let flushPromise = Promise.resolve();
  try {
    flushPromise = session.fromPartition('persist:planck-stealth').cookies.flushStore().catch(() => {});
  } catch (_) {}
  await Promise.race([
    flushPromise,
    new Promise((resolve) => setTimeout(resolve, 1000)),
  ]);
}

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function httpsGetFollow(url, headers = {}, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
        res.resume();
        resolve(httpsGetFollow(res.headers.location, headers, maxRedirects - 1));
        return;
      }
      resolve(res);
    });
    req.on('error', reject);
    req.setTimeout(15000, () => {
      req.destroy(new Error('Request timed out'));
    });
  });
}

function renderUpdateUI() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('overlay-update-status', updateBannerState ? {
      text: updateBannerState.text,
      ready: Boolean(updateBannerState.ready),
      fallback: Boolean(updateBannerState.fallback),
      installing: Boolean(updateBannerState.installing),
    } : null);
  }
}

async function installDownloadedUpdate() {
  if (!updateBannerState || isInstallingUpdate) return;
  const previousState = { ...updateBannerState };

  if (updateBannerState.ready && updateBannerState.installerPath && fs.existsSync(updateBannerState.installerPath)) {
    isInstallingUpdate = true;
    updateBannerState = {
      ...updateBannerState,
      installing: true,
    };
    renderUpdateUI();

    if (process.platform === 'win32') {
      await flushStealthCookiesBeforeQuit();
      try {
        const child = spawn(updateBannerState.installerPath, ['/SILENT', '/CLOSEAPPLICATIONS'], {
          detached: true,
          stdio: 'ignore',
        });
        let settled = false;
        const finishAndQuit = () => {
          if (settled) return;
          settled = true;
          clearTimeout(safetyQuitTimer);
          try { child.unref(); } catch (_) {}
          app.quit();
        };
        const safetyQuitTimer = setTimeout(finishAndQuit, 5000);
        child.once('spawn', finishAndQuit);
        child.once('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(safetyQuitTimer);
          console.error('[Stealth Updater] Failed to launch Windows installer:', err);
          isInstallingUpdate = false;
          isFlushingCookiesOnQuit = false;
          updateBannerState = { ...previousState, installing: false };
          renderUpdateUI();
          if (previousState.releaseUrl) {
            shell.openExternal(previousState.releaseUrl).catch(() => {});
          }
        });
        return;
      } catch (err) {
        console.error('[Stealth Updater] Failed to launch Windows installer:', err);
        isInstallingUpdate = false;
        isFlushingCookiesOnQuit = false;
        updateBannerState = { ...previousState, installing: false };
        renderUpdateUI();
      }
    } else if (process.platform === 'darwin') {
      try {
        const openErr = await shell.openPath(updateBannerState.installerPath);
        isInstallingUpdate = false;
        updateBannerState = { ...previousState, installing: false };
        renderUpdateUI();
        if (!openErr) return;
        console.error('[Stealth Updater] Failed to open macOS installer:', openErr);
      } catch (err) {
        console.error('[Stealth Updater] Failed to open macOS installer:', err);
        isInstallingUpdate = false;
        updateBannerState = { ...previousState, installing: false };
        renderUpdateUI();
      }
    } else {
      isInstallingUpdate = false;
      updateBannerState = { ...previousState, installing: false };
      renderUpdateUI();
    }
  }

  if (updateBannerState.releaseUrl) {
    const now = Date.now();
    if (now < fallbackOpenCooldownUntil) return;
    fallbackOpenCooldownUntil = now + 2000;
    shell.openExternal(updateBannerState.releaseUrl).catch(() => {});
  }
}

async function checkForPlanckUpdates() {
  try {
    const currentVersion = app.getVersion();
    const res = await httpsGetFollow(RELEASES_API_URL, {
      'User-Agent': `Planck-Desktop/${currentVersion}`,
      'Accept': 'application/vnd.github+json',
    });
    if (res.statusCode !== 200) {
      res.resume();
      return;
    }
    let body = '';
    for await (const chunk of res) body += chunk;
    const release = JSON.parse(body);
    const latestTag = String(release.tag_name || '').trim();
    const latestVersion = latestTag.replace(/^v/i, '');
    if (!latestVersion || compareSemver(latestVersion, currentVersion) <= 0) {
      return;
    }

    const wantedAsset = process.platform === 'darwin' ? 'Planck-Mac.dmg' : 'Planck-Setup.exe';
    const asset = Array.isArray(release.assets)
      ? release.assets.find((a) => a && a.name === wantedAsset)
      : null;

    if (!asset || !asset.browser_download_url) {
      updateBannerState = {
        text: `Update v${latestVersion} available`,
        ready: false,
        fallback: true,
        releaseUrl: release.html_url || 'https://github.com/GURU0007/planck-releases/releases/latest',
      };
      renderUpdateUI();
      return;
    }

    updateBannerState = {
      text: `Downloading v${latestVersion}...`,
      ready: false,
      fallback: false,
      releaseUrl: release.html_url,
    };
    renderUpdateUI();

    const destPath = path.join(app.getPath('temp'), `Planck-${latestVersion}-${wantedAsset}`);
    const dlRes = await httpsGetFollow(asset.browser_download_url, {
      'User-Agent': `Planck-Desktop/${currentVersion}`,
    });
    if (dlRes.statusCode !== 200) {
      dlRes.resume();
      throw new Error(`HTTP ${dlRes.statusCode}`);
    }

    const totalBytes = parseInt(dlRes.headers['content-length'] || '0', 10) || asset.size || 0;
    let receivedBytes = 0;
    let lastPct = -1;
    const outStream = fs.createWriteStream(destPath);

    await new Promise((resolve, reject) => {
      dlRes.on('data', (chunk) => {
        receivedBytes += chunk.length;
        if (totalBytes > 0) {
          const pct = Math.min(99, Math.floor((receivedBytes / totalBytes) * 100));
          if (pct >= lastPct + 10) {
            lastPct = pct;
            updateBannerState.text = `Downloading v${latestVersion} (${pct}%)`;
            renderUpdateUI();
          }
        }
      });
      dlRes.on('error', reject);
      outStream.on('error', reject);
      outStream.on('finish', resolve);
      dlRes.pipe(outStream);
    });

    updateBannerState = {
      text: `Update v${latestVersion} ready`,
      ready: true,
      fallback: false,
      releaseUrl: release.html_url,
      installerPath: destPath,
    };
    renderUpdateUI();
  } catch (err) {
    console.warn('[Stealth Updater] Update check failed:', err?.message || err);
    if (updateBannerState && updateBannerState.releaseUrl) {
      updateBannerState = {
        text: 'New update available',
        ready: false,
        fallback: true,
        releaseUrl: updateBannerState.releaseUrl,
      };
      renderUpdateUI();
    }
  }
}

function applyStealthWindowFlags(win) {
  if (!win || win.isDestroyed()) return;
  win.setContentProtection(true);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setSkipTaskbar(true);
  if (process.platform === 'darwin') {
    try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (_) {}
  }
}

function createStealthWindow() {
  Menu.setApplicationMenu(null);
  const primaryDisplay = screen.getPrimaryDisplay();
  const { width, height } = primaryDisplay.workAreaSize;

  const winWidth = Math.min(440, Math.floor(width * 0.37));
  const winHeight = Math.round(Math.min(height || 720, 680) * 0.76);
  const initialBounds = {
    x: Math.floor((width - winWidth) / 2),
    y: Math.min(Math.round(height * 0.10), Math.max(0, height - winHeight)),
    width: winWidth,
    height: winHeight,
  };

  mainWindow = new BrowserWindow({
    ...initialBounds,
    alwaysOnTop: true,
    transparent: false,
    opacity: 0.90,
    frame: false,
    autoHideMenuBar: true,
    title: 'Planck',
    skipTaskbar: true,
    icon: path.join(__dirname, 'icon.ico'),
    hasShadow: true,
    resizable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    minWidth: 320,
    minHeight: TITLEBAR_HEIGHT,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'titlebar-preload.js'),
    },
  });

  contentView = new WebContentsView({
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
      partition: 'persist:planck-stealth',
    },
  });
  mainWindow.contentView.addChildView(contentView);

  let lastSyncedWidth = -1;
  let lastSyncedHeight = -1;

  function syncContentViewBounds(force = false) {
    if (!mainWindow || mainWindow.isDestroyed() || !contentView || contentView.webContents.isDestroyed()) return;
    const [cw, ch] = mainWindow.getContentSize();
    if (!force && cw === lastSyncedWidth && ch === lastSyncedHeight) return;
    lastSyncedWidth = cw;
    lastSyncedHeight = ch;
    const contentH = Math.max(0, ch - TITLEBAR_HEIGHT);
    contentView.setVisible(contentH > 2);
    contentView.setBounds({ x: 0, y: TITLEBAR_HEIGHT, width: cw, height: contentH });
  }

  // Minimize-to-left-middle floating ball & instant click-to-restore (zero taskbar trace)
  let isMinimizedToBall = false;
  let savedExpandedBounds = { ...initialBounds };

  mainWindow.on('resize', () => {
    syncContentViewBounds();
    if (!isMinimizedToBall && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
      const b = mainWindow.getBounds();
      if (b.height > 100) savedExpandedBounds = b;
    }
  });
  mainWindow.on('move', () => {
    if (!isMinimizedToBall && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
      const b = mainWindow.getBounds();
      if (b.height > 100) savedExpandedBounds = b;
    }
  });
  mainWindow.loadFile(path.join(__dirname, 'titlebar.html'));
  syncContentViewBounds(true);

  function syncTitlebarState() {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('overlay-state', { collapsed: isMinimizedToBall });
    }
  }

  function restoreFromBall() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    isMinimizedToBall = false;
    ballCtrl.hideBall();
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (savedExpandedBounds && savedExpandedBounds.width > 100 && savedExpandedBounds.height > 100) {
      mainWindow.setBounds(savedExpandedBounds);
    }
    mainWindow.setMinimumSize(360, 400);
    mainWindow.show();
    syncContentViewBounds(true);
    syncTitlebarState();
    applyStealthWindowFlags(mainWindow);
    mainWindow.focus();
  }

  restoreStealthWindowOnSecondInstance = () => {
    if (isMinimizedToBall) {
      restoreFromBall();
      return;
    }
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    applyStealthWindowFlags(mainWindow);
    mainWindow.focus();
  };

  const ballCtrl = createStealthBallController({
    BrowserWindow,
    ipcMain,
    screen,
    preloadPath: path.join(__dirname, 'preload.js'),
    iconPath: path.join(__dirname, 'icon.ico'),
    stateFilePath: path.join(app.getPath('userData'), 'ball-position.json'),
    getMainBounds: () => savedExpandedBounds,
    onRestore: restoreFromBall,
  });

  function minimizeToBall() {
    if (!mainWindow || mainWindow.isDestroyed() || isMinimizedToBall) return;
    const current = mainWindow.getBounds();
    if (current.height > 100) savedExpandedBounds = current;
    isMinimizedToBall = true;
    syncTitlebarState();
    mainWindow.hide();
    ballCtrl.showBall(savedExpandedBounds);
  }

  ipcMain.removeAllListeners('overlay-refresh');
  ipcMain.removeAllListeners('overlay-minimize');
  ipcMain.removeAllListeners('overlay-maximize');
  ipcMain.removeAllListeners('overlay-toggle-compact');
  ipcMain.removeAllListeners('overlay-close');
  ipcMain.removeAllListeners('overlay-install-update');
  ipcMain.removeAllListeners('overlay-resize-to');
  ipcMain.removeAllListeners('overlay-move-to');

  ipcMain.on('overlay-refresh', () => {
    if (contentView && contentView.webContents && !contentView.webContents.isDestroyed()) {
      contentView.webContents.reload();
    }
  });
  ipcMain.on('overlay-minimize', () => minimizeToBall());
  ipcMain.on('overlay-maximize', () => restoreFromBall());
  ipcMain.on('overlay-toggle-compact', () => (isMinimizedToBall ? restoreFromBall() : minimizeToBall()));
  ipcMain.on('overlay-close', () => app.quit());
  ipcMain.on('overlay-install-update', () => installDownloadedUpdate());
  ipcMain.on('overlay-resize-to', (_e, size) => {
    if (!mainWindow || mainWindow.isDestroyed() || isMinimizedToBall || !size) return;
    const w = Math.max(360, Math.round(Number(size.width) || 440));
    const h = Math.max(400, Math.round(Number(size.height) || 517));
    const cur = mainWindow.getBounds();
    const next = { x: cur.x, y: cur.y, width: w, height: h };
    mainWindow.setBounds(next);
    savedExpandedBounds = mainWindow.getBounds();
    syncContentViewBounds();
  });
  ipcMain.on('overlay-move-to', (_e, pos) => {
    if (!mainWindow || mainWindow.isDestroyed() || !pos) return;
    const cur = mainWindow.getBounds();
    const x = Math.max(0, Math.round(Number(pos.x) || 0));
    const y = Math.max(0, Math.round(Number(pos.y) || 0));
    mainWindow.setBounds({ x, y, width: cur.width, height: cur.height });
    if (!isMinimizedToBall) savedExpandedBounds = mainWindow.getBounds();
  });

  // Dynamic Window Opacity Controller & Proctor Title Camouflage
  let currentStealthOpacity = 0.90;
  contentView.webContents.on('page-title-updated', (event, title) => {
    event.preventDefault();
    if (title && title.startsWith('__OPACITY__:')) {
      const opacity = parseFloat(title.replace('__OPACITY__:', ''));
      if (!isNaN(opacity)) {
        const snapped = Math.min(1.0, Math.max(0.60, Math.round((opacity * 100) / 5) * 5 / 100));
        currentStealthOpacity = snapped;
        mainWindow.setOpacity(snapped);
      }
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
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitle('Planck');
    }
  });

  // Inject Electron stealth environment flags & zero-native-dialog shield into web context
  contentView.webContents.on('dom-ready', () => {
    contentView.webContents.executeJavaScript(`
      window._isElectronStealthApp = true;
      document.documentElement.classList.add('is-stealth-app');
      const b = document.getElementById('mockPracticeNoticeBanner');
      if (b) b.remove();
      window._electronSetWindowOpacity = function(val) {
        document.title = "__OPACITY__:" + val;
      };
      if (window.planckElectron) {
        window.resizeTo = function(w, h) { window.planckElectron.resizeTo(w, h); };
        window.moveTo = function(x, y) { window.planckElectron.moveTo(x, y); };
      }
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
    `).catch(() => {});
  });

  mainWindow.webContents.on('did-finish-load', () => {
    syncTitlebarState();
    if (updateBannerState) renderUpdateUI();
  });

  // Explicitly enforce taskbar/Dock invisibility, capture exclusion & opacity
  mainWindow.once('ready-to-show', () => {
    applyStealthWindowFlags(mainWindow);
    mainWindow.setOpacity(0.90);
    mainWindow.setMinimumSize(360, 400);
    mainWindow.show();
    savedExpandedBounds = mainWindow.getBounds();
    syncContentViewBounds();
    syncTitlebarState();
  });

  // =========================================================================
  // THE SECRET VAULT / GHOST OVERLAY SHIELD:
  // Windows: calls SetWindowDisplayAffinity(hWnd, WDA_EXCLUDEFROMCAPTURE)
  // macOS: calls [window setSharingType:NSWindowSharingNone]
  // Zoom, Google Meet, Microsoft Teams, Slack, and Screen Recorders CANNOT CAPTURE THIS WINDOW!
  // =========================================================================
  applyStealthWindowFlags(mainWindow);

  // Auto-detect: Accept CLI arg URL, or check localhost:3000, otherwise use Render cloud
  const localUrl = 'http://localhost:3000/live?app=stealth&stealth=true';
  const renderUrl = 'https://planck-ai.onrender.com/live?app=stealth&stealth=true';
  const cliUrl = process.argv.slice(1).find(arg => arg && (arg.startsWith('http://') || arg.startsWith('https://')));

  if (cliUrl) {
    const finalUrl = cliUrl.includes('?') ? `${cliUrl}&app=stealth&stealth=true` : `${cliUrl}?app=stealth&stealth=true`;
    console.log('[Stealth Overlay] Using CLI URL:', finalUrl);
    contentView.webContents.loadURL(finalUrl);
  } else if (process.env.PLANCK_URL) {
    console.log('[Stealth Overlay] Using custom PLANCK_URL:', process.env.PLANCK_URL);
    contentView.webContents.loadURL(process.env.PLANCK_URL);
  } else {
    const probeReq = http.get('http://localhost:3000/api/status', (res) => {
      if (res.statusCode === 200) {
        console.log('[Stealth Overlay] Connected to Local Server (0ms latency):', localUrl);
        contentView.webContents.loadURL(localUrl);
      } else {
        console.log('[Stealth Overlay] Connected to Cloud Server:', renderUrl);
        contentView.webContents.loadURL(renderUrl);
      }
    });
    probeReq.on('error', () => {
      console.log('[Stealth Overlay] Connected to Cloud Server:', renderUrl);
      contentView.webContents.loadURL(renderUrl);
    });
    probeReq.setTimeout(600, () => {
      probeReq.destroy();
      console.log('[Stealth Overlay] Connected to Cloud Server:', renderUrl);
      contentView.webContents.loadURL(renderUrl);
    });
  }

  // Enable F5, Ctrl+R to quickly reload, and F12 / Ctrl+Shift+I to open DevTools
  const handleDevShortcuts = (_event, input) => {
    if (!contentView || contentView.webContents.isDestroyed()) return;
    if (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r') || (input.meta && input.key.toLowerCase() === 'r')) {
      console.log('[Stealth] Reloading page...');
      contentView.webContents.reload();
    }
    if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) {
      contentView.webContents.toggleDevTools();
    }
  };
  mainWindow.webContents.on('before-input-event', handleDevShortcuts);
  contentView.webContents.on('before-input-event', handleDevShortcuts);

  // Global Panic Shortcut: Ctrl+Shift+H to immediately hide or unhide overlay
  globalShortcut.register('CommandOrControl+Shift+H', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isVisible() || ballCtrl.isBallVisible()) {
      ballCtrl.hideBall();
      mainWindow.hide();
      console.log('[Stealth] Overlay hidden');
    } else if (isMinimizedToBall) {
      ballCtrl.showBall(savedExpandedBounds);
      console.log('[Stealth] Floating ball restored');
    } else {
      mainWindow.show();
      applyStealthWindowFlags(mainWindow);
      console.log('[Stealth] Overlay restored');
    }
  });

  // Global Smooth Minimize / Restore Ball Toggle: Ctrl+Shift+M
  globalShortcut.register('CommandOrControl+Shift+M', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (isMinimizedToBall) {
      restoreFromBall();
    } else {
      minimizeToBall();
    }
    if (contentView && !contentView.webContents.isDestroyed()) {
      contentView.webContents.executeJavaScript(`
        if (typeof window.showStealthToast === 'function') {
          window.showStealthToast('${isMinimizedToBall ? '🔵 Minimized to Floating Ball' : '🔼 Overlay Restored'}');
        }
      `).catch(() => {});
    }
  });

  // Global Quick Quit: Ctrl+Shift+Q to exit completely
  globalShortcut.register('CommandOrControl+Shift+Q', () => {
    console.log('[Stealth] Quitting overlay...');
    app.quit();
  });

  // Global Stealth Code Snapper Hotkey: Ctrl+Shift+S (Preserves exact mouse cursor position!)
  globalShortcut.register('CommandOrControl+Shift+S', () => {
    if (contentView && !contentView.webContents.isDestroyed()) {
      console.log('[Stealth] Hotkey Ctrl+Shift+S triggered - snapping screen without moving mouse cursor...');
      contentView.webContents.executeJavaScript('if (window.PlanckCodeSnapper) window.PlanckCodeSnapper.snap();').catch(() => {});
    }
  });

  // Global Click-Through Toggle: Ctrl+Shift+X (Allows clicking through the overlay directly into LeetCode / IDE)
  let isClickThrough = false;
  globalShortcut.register('CommandOrControl+Shift+X', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      isClickThrough = !isClickThrough;
      mainWindow.setIgnoreMouseEvents(isClickThrough, { forward: true });
      console.log(`[Stealth] Click-through mode: ${isClickThrough ? 'ENABLED (Clicks pass through)' : 'DISABLED (Interactive)'}`);
      if (contentView && !contentView.webContents.isDestroyed()) {
        contentView.webContents.executeJavaScript(`
          if (typeof window.showStealthToast === 'function') {
            window.showStealthToast('${isClickThrough ? '🛡️ Click-Through Mode ON (Clicks pass through to IDE)' : '🖱️ Interactive Mode ON'}');
          }
        `).catch(() => {});
      }
    }
  });

  // Dynamic Opacity Cycle Hotkeys: Ctrl+Shift+Up (Brighter +5%) / Ctrl+Shift+Down (More Transparent -5%, min 60%)
  globalShortcut.register('CommandOrControl+Shift+Up', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      currentStealthOpacity = Math.min(1.0, Math.round(((currentStealthOpacity * 100) + 5) / 5) * 5 / 100);
      mainWindow.setOpacity(currentStealthOpacity);
      console.log(`[Stealth] Opacity increased to: ${Math.round(currentStealthOpacity * 100)}%`);
      if (contentView && !contentView.webContents.isDestroyed()) {
        contentView.webContents.executeJavaScript(`
          if (typeof window._syncStealthOpacitySlider === 'function') window._syncStealthOpacitySlider(${currentStealthOpacity});
          if (typeof window.showStealthToast === 'function') {
            window.showStealthToast('👁️ Overlay Opacity: ${Math.round(currentStealthOpacity * 100)}%');
          }
        `).catch(() => {});
      }
    }
  });

  globalShortcut.register('CommandOrControl+Shift+Down', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      currentStealthOpacity = Math.max(0.60, Math.round(((currentStealthOpacity * 100) - 5) / 5) * 5 / 100);
      mainWindow.setOpacity(currentStealthOpacity);
      console.log(`[Stealth] Opacity decreased to: ${Math.round(currentStealthOpacity * 100)}%`);
      if (contentView && !contentView.webContents.isDestroyed()) {
        contentView.webContents.executeJavaScript(`
          if (typeof window._syncStealthOpacitySlider === 'function') window._syncStealthOpacitySlider(${currentStealthOpacity});
          if (typeof window.showStealthToast === 'function') {
            window.showStealthToast('👁️ Overlay Opacity: ${Math.round(currentStealthOpacity * 100)}%');
          }
        `).catch(() => {});
      }
    }
  });

  // Open external links (e.g. Google sign-in) in the system browser
  contentView.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    stopMacSystemAudioCapture();
    restoreStealthWindowOnSecondInstance = null;
    ballCtrl.destroyBall();
    mainWindow = null;
    contentView = null;
  });
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (typeof restoreStealthWindowOnSecondInstance === 'function') {
      restoreStealthWindowOnSecondInstance();
    }
  });

  app.whenReady().then(() => {
    // Flush persist:planck-stealth cookies to disk before quit so sessions survive window close
    app.on('before-quit', (event) => {
      if (isFlushingCookiesOnQuit) return;
      event.preventDefault();
      flushStealthCookiesBeforeQuit().finally(() => {
        app.quit();
      });
    });

    // Force ALL webContents popups, window.open calls, and auth navigations across the entire app to open in the user's default system browser (Chrome)
    app.on('web-contents-created', (_event, contents) => {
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

    // Immediately flush auth cookies after login/refresh responses so OAuth sessions survive crashes or restarts
    stealthSession.webRequest.onCompleted(
      {
        urls: [
          'https://*/api/auth/*',
          'https://*/auth/*',
          'http://localhost:*/api/auth/*',
          'http://localhost:*/auth/*',
          'http://127.0.0.1:*/api/auth/*',
          'http://127.0.0.1:*/auth/*'
        ]
      },
      () => {
        stealthSession.cookies.flushStore().catch(() => {});
      }
    );

    // Purge any legacy service workers and stale offline cache traps that cause net::ERR_CACHE_MISS
    stealthSession.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] }).catch(() => {});
    stealthSession.clearCache().catch(() => {});

  const setupSession = (sess) => {
    sess.setPermissionRequestHandler((_webContents, _permission, callback) => callback(true));
    sess.setPermissionCheckHandler(() => true);
    sess.setDevicePermissionHandler(() => true);

    // Enable 1-click display/loopback capture inside Electron (Windows WASAPI loopback + P2P video capture)
    sess.setDisplayMediaRequestHandler(async (_request, callback) => {
      const screenAccess = process.platform === 'darwin' && typeof systemPreferences?.getMediaAccessStatus === 'function'
        ? systemPreferences.getMediaAccessStatus('screen')
        : 'n/a';
      logSnapDiag('setDisplayMediaRequestHandler invoked', {
        platform: process.platform,
        screenAccess,
        audioRequested: Boolean(_request?.audioRequested),
        videoRequested: Boolean(_request?.videoRequested),
        url: _request?.frame?.url || null
      });
      try {
        // ONLY query physical displays ('screen'). Exclude 'window' so the stealth app never captures itself!
        // thumbnailSize: {width:0, height:0} bypasses GDI thumbnail generation for instant <5ms acquisition
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 0, height: 0 },
          fetchWindowIcons: false,
        });
        logSnapDiag('desktopCapturer.getSources result', {
          count: sources ? sources.length : 0,
          sources: (sources || []).map(s => ({ id: s.id, name: s.name }))
        });
        if (sources && sources.length > 0) {
          const mediaResponse = { video: sources[0] };
          if (_request?.audioRequested && process.platform !== 'darwin') {
            mediaResponse.audio = 'loopback';
          }
          logSnapDiag('calling display media callback', {
            videoId: sources[0].id,
            hasAudio: Boolean(mediaResponse.audio)
          });
          callback(mediaResponse);
        } else {
          logSnapDiag('no screen sources returned, calling callback(null)');
          callback(null);
        }
      } catch (err) {
        logSnapDiag('Display media handler error', { name: err?.name, message: err?.message, stack: err?.stack });
        console.error('[Stealth Overlay] Display media handler error:', err);
        callback(null);
      }
    });
  };

  // Configure permissions & loopback audio capture on both default and custom stealth partition
  setupSession(session.defaultSession);
  setupSession(stealthSession);

  if (process.platform === 'darwin' && app.dock && typeof app.dock.hide === 'function') {
    app.dock.hide();
  }

  createStealthWindow();

  // Check GitHub Releases for newer desktop builds in packaged mode (or when PLANCK_CHECK_UPDATES=1)
  if (app.isPackaged || process.env.PLANCK_CHECK_UPDATES === '1') {
    setTimeout(() => {
      checkForPlanckUpdates();
    }, 2500);
  }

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
}

app.on('will-quit', () => {
  stopMacSystemAudioCapture();
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  app.quit();
});
