const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('planckTitlebar', {
  minimize: () => ipcRenderer.send('overlay-minimize'),
  refresh: () => ipcRenderer.send('overlay-refresh'),
  maximize: () => ipcRenderer.send('overlay-maximize'),
  close: () => ipcRenderer.send('overlay-close'),
  triggerUpdate: () => ipcRenderer.send('overlay-install-update'),
  onStateChange: (cb) => ipcRenderer.on('overlay-state', (_e, state) => cb(state)),
  onUpdateStatus: (cb) => ipcRenderer.on('overlay-update-status', (_e, info) => cb(info)),
});
