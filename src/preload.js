// 렌더러에 노출하는 최소 API (nodeIntegration 끔, contextIsolation 켬)
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const on = (channel) => (fn) => ipcRenderer.on(channel, (_e, ...args) => fn(...args));

contextBridge.exposeInMainWorld('shell', {
  systems: () => ipcRenderer.invoke('systems:list'),
  candidates: () => ipcRenderer.invoke('systems:candidates'),
  entries: (dir) => ipcRenderer.invoke('systems:entries', dir),
  upsertSystem: (item) => ipcRenderer.invoke('systems:upsert', item),
  removeSystem: (p) => ipcRenderer.invoke('systems:remove', p),
  roots: () => ipcRenderer.invoke('roots:list'),
  addRoot: () => ipcRenderer.invoke('roots:add'),
  removeRoot: (p) => ipcRenderer.invoke('roots:remove', p),
  revealSettings: () => ipcRenderer.invoke('settings:reveal'),
  serverStatus: (id, light) => ipcRenderer.invoke('server:status', id, light),
  serverStart: (id) => ipcRenderer.invoke('server:start', id),

  ptySpawn: (id, cols, rows) => ipcRenderer.invoke('pty:spawn', id, cols, rows),
  ptyWrite: (id, data) => ipcRenderer.send('pty:write', id, data),
  ptyResize: (id, cols, rows) => ipcRenderer.send('pty:resize', id, cols, rows),
  ptyKill: (id) => ipcRenderer.send('pty:kill', id),
  onPtyData: on('pty:data'),
  onPtyExit: on('pty:exit'),

  chatSend: (id, content, sessionId) => ipcRenderer.send('chat:send', id, content, sessionId),
  chatFiles: (id) => ipcRenderer.invoke('chat:files', id),
  chatHistory: (sessionId) => ipcRenderer.invoke('chat:history', sessionId),
  chatExists: (ids) => ipcRenderer.invoke('chat:exists', ids),
  chatCommands: (id) => ipcRenderer.invoke('chat:commands', id),
  pathForFile: (file) => webUtils.getPathForFile(file),
  chatStop: (id) => ipcRenderer.send('chat:stop', id),
  chatReply: (id, requestId, allow, input) => ipcRenderer.send('chat:reply', id, requestId, allow, input),
  onChatEvent: on('chat:event'),
  onChatExit: on('chat:exit'),

  watch: (id) => ipcRenderer.send('watch:start', id),
  unwatch: (id) => ipcRenderer.send('watch:stop', id),
  onFileChanged: on('file:changed'),

  setTheme: (mode) => ipcRenderer.send('theme:set', mode),
  onMenu: on('menu'),
});
