const { contextBridge, ipcRenderer } = require('electron');

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('studioAI', {
    save: (model, key) => ipcRenderer.invoke('callflow:save-desktop-ai', model, key),
  });
}
