const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('planckElectron', {
  openExternal: (url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      ipcRenderer.send('open-external', url);
    }
  },
  minimizeOverlay: () => ipcRenderer.send('overlay-minimize'),
  maximizeOverlay: () => ipcRenderer.send('overlay-maximize'),
  toggleCompactOverlay: () => ipcRenderer.send('overlay-toggle-compact'),
});
