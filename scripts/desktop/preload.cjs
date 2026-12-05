const { contextBridge, ipcRenderer } = require('electron');

if (process.isMainFrame && window.location.origin === 'http://127.0.0.1:18740') {
  contextBridge.exposeInMainWorld('callflowDesktop', {
    singleUser: true,
    canResumePrimaryDraft: ipcRenderer.sendSync('callflow:primary-window') === true,
  });
}
