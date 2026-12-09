const { contextBridge, shell } = require('electron');

contextBridge.exposeInMainWorld('planckElectron', {
  openExternal: (url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
  }
});
