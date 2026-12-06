const { contextBridge, ipcRenderer } = require('electron');

if (process.isMainFrame && window.location.origin === 'http://127.0.0.1:18740') {
  const isPrimaryWindow = ipcRenderer.sendSync('callflow:primary-window') === true;
  contextBridge.exposeInMainWorld('callflowDesktop', {
    singleUser: true,
    canResumePrimaryDraft: isPrimaryWindow,
    ...(process.platform === 'win32' && isPrimaryWindow && {
      openFileMenu: (x, y) => ipcRenderer.send('callflow:open-file-menu', x, y),
    }),
  });
}
