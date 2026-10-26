// 렌더러에 노출하는 최소 API (nodeIntegration 끔, contextIsolation 켬)
const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (fn) => ipcRenderer.on(channel, (_e, ...args) => fn(...args));

contextBridge.exposeInMainWorld('shell', {
  systems: () => ipcRenderer.invoke('systems:list'),

  ptySpawn: (id, cols, rows) => ipcRenderer.invoke('pty:spawn', id, cols, rows),
  ptyWrite: (id, data) => ipcRenderer.send('pty:write', id, data),
  ptyResize: (id, cols, rows) => ipcRenderer.send('pty:resize', id, cols, rows),
  ptyKill: (id) => ipcRenderer.send('pty:kill', id),
  onPtyData: on('pty:data'),
  onPtyExit: on('pty:exit'),

  watch: (id) => ipcRenderer.send('watch:start', id),
  unwatch: (id) => ipcRenderer.send('watch:stop', id),
  onFileChanged: on('file:changed'),

  onMenu: on('menu'),
});
