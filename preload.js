const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('planckElectron', {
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
});
