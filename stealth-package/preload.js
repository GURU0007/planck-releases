const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('planckElectron', {
  openExternal: (url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      ipcRenderer.send('open-external', url);
    }
  }
});
