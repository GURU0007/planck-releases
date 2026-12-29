const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('planckElectron', {
  platform: process.platform,
  appVersion: ipcRenderer.sendSync('planck-get-version'),
  openExternal: (url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      ipcRenderer.send('open-external', url);
    }
  },
  minimizeOverlay: () => ipcRenderer.send('overlay-minimize'),
  maximizeOverlay: () => ipcRenderer.send('overlay-maximize'),
  restoreStealthWindow: () => ipcRenderer.send('restore-stealth-window'),
  startDragStealthBall: () => ipcRenderer.send('stealth-ball-drag-start'),
  endDragStealthBall: () => ipcRenderer.send('stealth-ball-drag-end'),
  toggleCompactOverlay: () => ipcRenderer.send('overlay-toggle-compact'),
  resizeTo: (width, height) => ipcRenderer.send('overlay-resize-to', { width, height }),
  moveTo: (x, y) => ipcRenderer.send('overlay-move-to', { x, y }),
  ocrImages: (images) => ipcRenderer.invoke('planck-native-ocr', images),
  logSnapDiag: (msg, data) => ipcRenderer.send('planck-snap-diag', { msg, data }),
  startMacSystemAudio: () => ipcRenderer.invoke('mac-system-audio-start'),
  stopMacSystemAudio: () => ipcRenderer.invoke('mac-system-audio-stop'),
  onMacSystemAudioData: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, chunk) => callback(chunk);
    ipcRenderer.on('mac-system-audio-data', listener);
    return () => ipcRenderer.removeListener('mac-system-audio-data', listener);
  },
  onMacSystemAudioError: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('mac-system-audio-error', listener);
    return () => ipcRenderer.removeListener('mac-system-audio-error', listener);
  },
});
