// 말풍선 창 ↔ main (누르기·닫기·마우스 올림, 보이기·숨기기)
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('bubble', {
  go: () => ipcRenderer.send('bubble:go'),
  close: () => ipcRenderer.send('bubble:close'),
  hover: (on) => ipcRenderer.send('bubble:hover', on),
  onShow: (fn) => ipcRenderer.on('bubble-show', (_e, d) => fn(d)),
  onHide: (fn) => ipcRenderer.on('bubble-hide', () => fn()),
});
