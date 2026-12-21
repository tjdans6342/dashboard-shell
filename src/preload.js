// 렌더러에 노출하는 최소 API (nodeIntegration 끔, contextIsolation 켬)
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const on = (channel) => (fn) => ipcRenderer.on(channel, (_e, ...args) => fn(...args));

contextBridge.exposeInMainWorld('shell', {
  systems: () => ipcRenderer.invoke('systems:list'),
  candidates: () => ipcRenderer.invoke('systems:candidates'),
  entries: (dir) => ipcRenderer.invoke('systems:entries', dir),
  upsertSystem: (item) => ipcRenderer.invoke('systems:upsert', item),
  createSystem: (name) => ipcRenderer.invoke('systems:create', name),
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
  memoGet: (id) => ipcRenderer.invoke('memo:get', id),
  memoSet: (id, text) => ipcRenderer.invoke('memo:set', id, text),
  memoSaveSync: (id, text) => ipcRenderer.sendSync('memo:saveSync', id, text),
  memoList: () => ipcRenderer.invoke('memo:list'),
  reveal: (p) => ipcRenderer.invoke('shell:reveal', p),
  serverStatus: (id, light) => ipcRenderer.invoke('server:status', id, light),
  serverStart: (id) => ipcRenderer.invoke('server:start', id),
  serverStop: (id, now) => ipcRenderer.invoke('server:stop', id, now),
  macSeen: () => ipcRenderer.invoke('mac:seen'),
  serverSeen: (id) => ipcRenderer.invoke('server:seen', id),
  serverStopInfo: (id) => ipcRenderer.invoke('server:stopInfo', id),
  serverBy: (id) => ipcRenderer.invoke('server:by', id),
  onServerStopped: on('server:stopped'),
  serverClaim: (id, force) => ipcRenderer.invoke('server:claim', id, force),
  serverHolders: () => ipcRenderer.invoke('server:holders'),
  onServerTaken: on('server:taken'),
  jobsStatus: () => ipcRenderer.invoke('jobs:status'),
  onJobsStatus: on('jobs:status'),
  gateOpen: () => ipcRenderer.invoke('gate:open'), // 메뉴 막대 Garden Gate 패널(아이폰 연결)

  ptySpawn: (id, cols, rows, tone) => ipcRenderer.invoke('pty:spawn', id, cols, rows, tone),
  ptyWrite: (id, data) => ipcRenderer.send('pty:write', id, data),
  ptyResize: (id, cols, rows) => ipcRenderer.send('pty:resize', id, cols, rows),
  ptyKill: (id) => ipcRenderer.send('pty:kill', id),
  ptyFg: (id) => ipcRenderer.invoke('pty:fg', id),
  termPaths: (id, list) => ipcRenderer.invoke('term:paths', id, list),
  ptyClaude: (id) => ipcRenderer.invoke('pty:claude', id),
  bubble: (d) => ipcRenderer.send('bubble:show', d),
  traySet: (d) => ipcRenderer.send('tray:set', d),
  onTrayGo: on('tray-go'),
  onJobNote: on('job-note'), // 정기 작업 알림(Garden을 보고 있을 때)
  onJobGo: on('job-go'),     // 정기 작업 알림(말풍선)을 누름
  claudeStatus: () => ipcRenderer.invoke('claude:status'),
  claudeLog: (cwds, since, limit) => ipcRenderer.invoke('claude:log', cwds, since, limit),
  tasks: (id) => ipcRenderer.invoke('tasks:get', id),
  tasksOrganize: (id) => ipcRenderer.invoke('tasks:organize', id),
  tasksSet: (id, name, state) => ipcRenderer.invoke('tasks:set', id, name, state),
  gardenLink: (id) => ipcRenderer.invoke('garden:link', id),
  ptyExitClaude: (id, pid) => ipcRenderer.invoke('pty:exitClaude', id, pid),
  claudeStopJob: (id, job) => ipcRenderer.invoke('claude:stopJob', id, job),
  onPtyData: on('pty:data'),
  onPtyReplay: on('pty:replay'), // 다시 붙은 터미널의 지난 화면
  onTermHeld: on('term:held'),    // 폰이 이어 쓰는 터미널(원격 접속 6-2a)
  termHolders: () => ipcRenderer.invoke('term:holders'),
  termBack: (id) => ipcRenderer.invoke('term:back', id), // 맥에서 이어 하기
  onAway: on('ui:away'), // Garden이 앞에 없음(다른 앱·최소화·숨김)
  onPtyExit: on('pty:exit'),

  chatSend: (id, content, sessionId, opts) => ipcRenderer.send('chat:send', id, content, sessionId, opts),
  chatUsage: () => ipcRenderer.invoke('chat:usage'),
  chatContext: (id, sessionId, model) => ipcRenderer.invoke('chat:context', id, sessionId, model),
  chatTrash: (sessionId) => ipcRenderer.invoke('chat:trash', sessionId),
  chatSeen: (id, sessionId) => ipcRenderer.send('chat:seen', id, sessionId),
  chatStale: (id, sessionId) => ipcRenderer.invoke('chat:stale', id, sessionId),
  chatFiles: (id) => ipcRenderer.invoke('chat:files', id),
  chatHistory: (sessionId) => ipcRenderer.invoke('chat:history', sessionId),
  findImage: (sessionId, cwd, want) => ipcRenderer.invoke('chat:findImage', sessionId, cwd, want),
  openPic: (url, n) => ipcRenderer.invoke('chat:openPic', url, n), // 말풍선 속 data: 그림을 미리보기 창으로
  chatExists: (ids) => ipcRenderer.invoke('chat:exists', ids),
  chatList: (id, keep) => ipcRenderer.invoke('chat:list', id, keep),
  chatRename: (sessionId, title) => ipcRenderer.invoke('chat:rename', sessionId, title),
  chatCommands: (id) => ipcRenderer.invoke('chat:commands', id),
  pathForFile: (file) => webUtils.getPathForFile(file),
  chatStop: (id) => ipcRenderer.send('chat:stop', id),
  chatFreePhone: (sid) => ipcRenderer.invoke('chat:freePhone', sid), // 터미널로 옮기기 전: 폰이 가진 쉬는 claude를 끈다
  trayPending: () => ipcRenderer.invoke('tray:pending'), // 앱이 꺼져 있을 때 Gate 패널에서 누른 줄
  chatLive: () => ipcRenderer.invoke('chat:live'),        // 앱을 다시 켰을 때 채팅 호스트에서 답하는 중이던 대화
  chatReplay: (key) => ipcRenderer.invoke('chat:replay', key), // 그 대화의 이번 답을 다시 그린다
  chatFollow: (key, sid) => ipcRenderer.invoke('chat:follow', key, sid), // 폰이 쓰는 대화를 따라 보기(6-2b)
  chatFollowReplay: (key, replay) => ipcRenderer.invoke('chat:followReplay', key, replay),
  onChatFollowEnd: on('chat:followEnd'),
  onChatPhone: on('chat:phone'),
  chatReply: (id, requestId, allow, input, message) => ipcRenderer.send('chat:reply', id, requestId, allow, input, message),
  onChatEvent: on('chat:event'),
  onChatExit: on('chat:exit'),
  onChatAnswered: on('chat:answered'),

  watch: (id) => ipcRenderer.send('watch:start', id),
  unwatch: (id) => ipcRenderer.send('watch:stop', id),
  onFileChanged: on('file:changed'),

  setTheme: (mode) => ipcRenderer.send('theme:set', mode),
  onMenu: on('menu'),
  onPreviews: on('previews'),
  previewToggle: (id, r, tuck, raise) => ipcRenderer.send('preview:toggle', id, r, !!tuck, !!raise),
  onPreviewTuck: on('preview-tuck'),
  previewSys: (id) => ipcRenderer.send('preview:sys', id),
  previewHold: (on) => ipcRenderer.send('preview:hold', !!on), // 전체 보기 동안 미리보기 창 숨기기
  previewClose: (id) => ipcRenderer.send('preview:close', id),
  previewPin: (id) => ipcRenderer.send('preview:pin', id),
  openLink: (url, ext) => ipcRenderer.send('view:open', url, !!ext), // ext: 웹 주소를 기본 브라우저로(⌘클릭)
  showItem: (p) => ipcRenderer.send('shell:showItem', p),
  openFile: (p, base, finder) => ipcRenderer.invoke('chat:openFile', p, base, finder),
  filesScan: (root, hidden) => ipcRenderer.invoke('files:scan', root, hidden),
  filesOpen: (root, rel, finder) => ipcRenderer.invoke('files:open', root, rel, finder),
  copy: (text) => ipcRenderer.send('clip:write', text),
  onPdfSaved: on('pdf:saved'),
  onDownload: on('download'),
  savePdf: (guestId) => ipcRenderer.invoke('view:savePdf', guestId),
  thumbSave: (id, guestId) => ipcRenderer.invoke('thumb:save', id, guestId),
  phoneView: (guestId, on) => ipcRenderer.invoke('view:phone', guestId, on),
  thumbAll: () => ipcRenderer.invoke('thumb:all'),
  hasPrinter: () => ipcRenderer.invoke('print:has'),
  setKeys: (keys) => ipcRenderer.send('keys:set', keys),
  recordKeys: (on) => ipcRenderer.send('keys:record', on),
  onKeyRecorded: on('keys:recorded'),
  checkUpdate: () => ipcRenderer.send('update:check'),
  applyUpdate: () => ipcRenderer.send('update:apply'),
  onUpdateReady: on('update:ready'),
});
