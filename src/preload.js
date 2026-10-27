// 렌더러에 노출하는 최소 API (nodeIntegration 끔, contextIsolation 켬)
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const on = (channel) => (fn) => ipcRenderer.on(channel, (_e, ...args) => fn(...args));

contextBridge.exposeInMainWorld('shell', {
  systems: () => ipcRenderer.invoke('systems:list'),
  candidates: () => ipcRenderer.invoke('systems:candidates'),
  entries: (dir) => ipcRenderer.invoke('systems:entries', dir),
  upsertSystem: (item) => ipcRenderer.invoke('systems:upsert', item),
  removeSystem: (p) => ipcRenderer.invoke('systems:remove', p),
  systemsMeta: () => ipcRenderer.invoke('systems:meta'),
  patchSystem: (p, fields) => ipcRenderer.invoke('systems:patch', p, fields),
  sidebar: () => ipcRenderer.invoke('sidebar:get'),
  setSidebar: (tree) => ipcRenderer.invoke('sidebar:set', tree),
  suggestName: (dir, entry) => ipcRenderer.invoke('systems:suggestName', dir, entry),
  menu: (items) => ipcRenderer.invoke('ui:menu', items),
  roots: () => ipcRenderer.invoke('roots:list'),
  addRoot: () => ipcRenderer.invoke('roots:add'),
  removeRoot: (p) => ipcRenderer.invoke('roots:remove', p),
  revealSettings: () => ipcRenderer.invoke('settings:reveal'),
  reveal: (p) => ipcRenderer.invoke('shell:reveal', p),
  serverStatus: (id, light) => ipcRenderer.invoke('server:status', id, light),
  serverStart: (id) => ipcRenderer.invoke('server:start', id),

  ptySpawn: (id, cols, rows, tone) => ipcRenderer.invoke('pty:spawn', id, cols, rows, tone),
  ptyWrite: (id, data) => ipcRenderer.send('pty:write', id, data),
  ptyResize: (id, cols, rows) => ipcRenderer.send('pty:resize', id, cols, rows),
  ptyKill: (id) => ipcRenderer.send('pty:kill', id),
  ptyFg: (id) => ipcRenderer.invoke('pty:fg', id),
  onPtyData: on('pty:data'),
  onPtyExit: on('pty:exit'),

  chatSend: (id, content, sessionId, opts) => ipcRenderer.send('chat:send', id, content, sessionId, opts),
  chatUsage: () => ipcRenderer.invoke('chat:usage'),
  chatFiles: (id) => ipcRenderer.invoke('chat:files', id),
  chatHistory: (sessionId) => ipcRenderer.invoke('chat:history', sessionId),
  chatExists: (ids) => ipcRenderer.invoke('chat:exists', ids),
  chatCommands: (id) => ipcRenderer.invoke('chat:commands', id),
  pathForFile: (file) => webUtils.getPathForFile(file),
  chatStop: (id) => ipcRenderer.send('chat:stop', id),
  chatReply: (id, requestId, allow, input, message) => ipcRenderer.send('chat:reply', id, requestId, allow, input, message),
  onChatEvent: on('chat:event'),
  onChatExit: on('chat:exit'),

  watch: (id) => ipcRenderer.send('watch:start', id),
  unwatch: (id) => ipcRenderer.send('watch:stop', id),
  onFileChanged: on('file:changed'),

  setTheme: (mode) => ipcRenderer.send('theme:set', mode),
  onMenu: on('menu'),
  setKeys: (keys) => ipcRenderer.send('keys:set', keys),
  recordKeys: (on) => ipcRenderer.send('keys:record', on),
  onKeyRecorded: on('keys:recorded'),
  checkUpdate: () => ipcRenderer.send('update:check'),
  applyUpdate: () => ipcRenderer.send('update:apply'),
  onUpdateReady: on('update:ready'),
});
