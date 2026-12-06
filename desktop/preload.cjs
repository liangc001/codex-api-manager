const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('codexManager', {
  request: (route, data) => ipcRenderer.invoke('manager:request', route, data),
  onTrayAction: callback => { ipcRenderer.on('manager:tray-action', (_event, value) => callback(value)); },
  onAutoSessionRepair: callback => { ipcRenderer.on('manager:auto-session-repair', (_event, value) => callback(value)); },
  onUsageRefreshed: callback => { ipcRenderer.on('manager:usage-refreshed', (_event, client) => callback(client)); },
});
