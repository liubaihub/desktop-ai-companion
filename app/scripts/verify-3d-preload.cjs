const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('acceptance', { capture: (name) => ipcRenderer.invoke('acceptance:capture', name), finish: (report) => ipcRenderer.invoke('acceptance:finish', report) });
