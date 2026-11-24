const { app, BrowserWindow, Menu, Tray, WebContentsView, clipboard, dialog, ipcMain, nativeImage, nativeTheme, powerMonitor, screen, session, shell, systemPreferences, webContents } = require('electron');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');
const pty = require('node-pty');
const settings = require('./settings');
const { readLog } = require('./claude-log');
const { createTasks, link: gardenLink, syncGuides } = require('./tasks');
const { createDoor } = require('./remote/door');
const remote = require('./remote/connect');
const qrcode = require('qrcode-generator');

// 보이는 이름은 Garden(2026-10-27 사용자 결정)이지만 저장 폴더는 예전 이름 그대로 둔다.
// 이름을 따라 바뀌면 창 위치·채팅 대화 목록 같은 화면 상태가 새 폴더로 가며 사라진다
if (app.getName() === 'Garden') app.setPath('userData', path.join(app.getPath('appData'), 'dashboard-shell'));

const systemOf = (id) => settings.systems().find((s) => s.id === id);
const ptys = new Map();     // 탭 id → pty
const chats = new Map();    // 탭 id → claude headless 프로세스 (채팅 모드)
const watchers = new Map(); // 탭 id → { watcher, timer, mtime }
let win = null;

function send(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

/* ---------- 창 크기·위치 (기기마다 다르므로 userData에 저장) ---------- */

const windowStateFile = () => path.join(app.getPath('userData'), 'window-state.json');

function loadWindowState() {
  try {
    const st = JSON.parse(fs.readFileSync(windowStateFile(), 'utf8'));
    // 모니터를 뺐을 때 등 화면 밖에 있으면 위치는 버리고 크기만 쓴다
    const visible = screen.getAllDisplays().some(({ workArea: a }) =>
      st.x < a.x + a.width && st.x + st.width > a.x && st.y < a.y + a.height && st.y + st.height > a.y);
    if (!visible) { delete st.x; delete st.y; }
    return st;
  } catch {
    return {};
  }
}

function saveWindowState() {
  if (!win || win.isDestroyed()) return;
  const st = { ...win.getNormalBounds(), maximized: win.isMaximized(), fullscreen: win.isFullScreen() };
  try { fs.writeFileSync(windowStateFile(), JSON.stringify(st)); } catch (err) { console.error('창 상태 저장 실패:', err.message); }
}

function createWindow() {
  const st = loadWindowState();
  win = new BrowserWindow({
    x: st.x,
    y: st.y,
    width: st.width || 1400,
    height: st.height || 900,
    minWidth: 720,
    minHeight: 480,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 13 },
    // 반투명: 창 뒤 바탕화면이 흐리게 비친다. 상단 바·터미널 영역은 반투명 색만 칠한다
    vibrancy: 'under-window',
    visualEffectState: 'active',
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      webviewTag: true,
    },
  });
  win.on('focus', () => bubbleHide()); // Garden으로 돌아오면 말풍선은 닫고 독의 섬이 이어받는다
  if (st.maximized) win.maximize();
  if (st.fullscreen) win.setFullScreen(true);
  win.loadFile(path.join(__dirname, 'renderer/index.html'));
  win.webContents.on('before-input-event', (e, input) => {
    if (!recordingKeys || input.type !== 'keyDown') return;
    e.preventDefault();
    send('keys:recorded', keyOfInput(input));
  });

  let saveTimer;
  const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveWindowState, 500); };
  ['resize', 'move', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'].forEach((ev) => win.on(ev, saveSoon));
  win.on('close', (e) => {
    // 창을 닫으면 앱이 끝나므로(window-all-closed) 여기서도 작업 중인 claude를 확인한다
    if (!quitConfirmed) {
      if (!confirmQuit()) return e.preventDefault();
      quitConfirmed = true;
    }
    clearTimeout(saveTimer);
    saveWindowState();
  });
  win.on('closed', () => { win = null; previews.forEach((w) => w.isDestroyed() || w.close()); if (pvOv && !pvOv.isDestroyed()) pvOv.destroy(); }); // 미리보기 창만 남아 앱이 계속 켜져 있지 않게
  ['minimize', 'restore', 'hide', 'show'].forEach((ev) => win.on(ev, syncAwaySoon));
}

/* 안 볼 때는 애니메이션을 멈춘다(2026-11-22 사용자 요청: 발열). Garden은 다른 앱으로 넘어가거나 창이 가려져도 화면을 계속 그려서,
   끝없는 애니메이션 하나(Job Manager 홈 '준비 중' 막대의 반짝임)만으로 Garden CPU 25~33%·WindowServer +28%p를 썼다.
   시스템 화면은 고치지 않고 Garden이 멈춘다(사용자 결정). 움직이는 것은 포커스가 있는 창뿐이다:
   - 대시보드: Garden 창에 포커스가 있을 때만(미리보기 창을 앞에 띄우면 뒤의 대시보드는 멈춘다)
   - 미리보기 창: 그 창에 포커스가 있을 때만
   - Garden 화면(독 고리 등): Garden 창 중 하나에 포커스가 있을 때
   - 키·마우스를 30초 넘게 안 쓰면 대시보드·미리보기 창은 멈추고, 다시 쓰면 이어서 돈다(보고만 있는 동안).
     Garden 화면은 30초 규칙을 따르지 않는다: Garden이 계속 도는 것은 독 고리·채팅 점처럼 'Claude가 일하는 중' 표시뿐이라
     지켜보는 동안 멈추면 멈춘(먹통) 것처럼 보인다(2026-11-22 사용자 피드백)
   멈추는 것은 끝없이 도는 애니메이션(CSS·스크립트로 만든 Web Animations)뿐. 등장처럼 금방 끝나는 것은 그대로 둔다:
   처음엔 모든 CSS 애니메이션을 멈췄는데, 그사이 새로 붙은 채팅 말풍선·도구 줄이 등장 첫 장면(투명)에 서 있어 채팅이 텅 비어 보였다.
   페이지 파일은 건드리지 않는다. requestAnimationFrame으로 직접 그리는 것은 멈추지 못한다(시스템 쪽 규칙: style-guide.md '움직임').
   Aside의 syncAwayAnimations와 같은 방식 */
const IDLE_SEC = 30;
// 멈출 애니메이션이 붙은 요소에 표시(data-garden-hold: 요소 자체 el, ::before, ::after)를 달고 떼서 멈춘다.
// CSS는 페이지를 읽을 때마다 한 번 넣어 두고 빼지 않는다. 처음엔 멈출 때 CSS를 넣고 돌아올 때 뺐는데,
// 새로고침과 겹치면 옛 페이지에 보낸 CSS가 새 페이지에 남아 돌아와도 멈춘 채였다
const AWAY_CSS = '[data-garden-hold~=el],[data-garden-hold~=before]::before,[data-garden-hold~=after]::after{animation-play-state:paused!important}';
// 지금 도는 끝없는 애니메이션에 표시를 달고, 멈춘 동안 새로 시작하는 것도 animationstart로 잡는다.
// CSS 애니메이션에 pause()를 부르면 그 뒤로 페이지의 animation-play-state가 듣지 않게 되므로 표시(CSS)로, 스크립트로 만든 것만 pause()
const AWAY_PAUSE = `(() => {
  if (window.__gardenHold) return 0;
  const hold = (el, pseudo) => {
    const k = !pseudo ? 'el' : pseudo === '::before' ? 'before' : pseudo === '::after' ? 'after' : '';
    if (!k || !el?.setAttribute) return;
    const v = (el.getAttribute('data-garden-hold') || '').split(' ').filter(Boolean);
    if (!v.includes(k)) el.setAttribute('data-garden-hold', v.concat(k).join(' '));
  };
  const scripted = [];
  for (const a of document.getAnimations()) {
    if (a.playState !== 'running' || a.effect?.getTiming().iterations !== Infinity) continue;
    if (a instanceof CSSAnimation) hold(a.effect.target, a.effect.pseudoElement);
    else if (!(a instanceof CSSTransition)) { a.pause(); scripted.push(a); }
  }
  const onStart = (e) => {
    const cs = getComputedStyle(e.target, e.pseudoElement || null);
    const names = cs.animationName.split(', '), counts = cs.animationIterationCount.split(', ');
    const i = names.indexOf(e.animationName);
    if (i >= 0 && counts[i % counts.length] === 'infinite') hold(e.target, e.pseudoElement);
  };
  document.addEventListener('animationstart', onStart, true);
  window.__gardenHold = { scripted, onStart };
  return 0;
})()`;
const AWAY_RESUME = `(() => {
  const h = window.__gardenHold; window.__gardenHold = null;
  if (h) { document.removeEventListener('animationstart', h.onStart, true); for (const a of h.scripted) if (a.playState === 'paused') a.play(); }
  for (const el of document.querySelectorAll('[data-garden-hold]')) el.removeAttribute('data-garden-hold');
  return 0;
})()`;
const awayOn = new Map(); // 화면(webContents) → 멈춤 표시를 보냈는지
function setAway(wc, on) {
  if ((awayOn.get(wc) || false) === on) return;
  awayOn.set(wc, on);
  wc.executeJavaScript(on ? AWAY_PAUSE : AWAY_RESUME).catch(() => {});
}
let idleTimer = null, termAway = null;
function syncAway() {
  clearTimeout(idleTimer);
  if (!win || win.isDestroyed()) return;
  const focused = BrowserWindow.getFocusedWindow(); // 다른 앱으로 가면 비어 있다
  const idleSec = focused ? powerMonitor.getSystemIdleTime() : 0;
  const idle = idleSec >= IDLE_SEC;
  const shown = !win.isMinimized() && win.isVisible();
  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed()) continue;
    if (wc === win.webContents) setAway(wc, !focused || !shown); // 30초 입력 없음은 빼고(위 설명)
    else if (wc.getType() === 'webview' && wc.hostWebContents === win.webContents) setAway(wc, focused !== win || !shown || idle);
    else {
      const pw = [...previews].find((w) => !w.isDestroyed() && w._wc === wc);
      if (pw) setAway(wc, focused !== pw || idle);
    }
  }
  // 터미널은 Garden이 앞에 없을 때만 모아서 그린다(렌더러 onAway). 보고만 있는 동안(30초)은 Claude가 일하는 것을 지켜보는 중일 수 있어 그대로
  const away = !focused || !shown;
  if (away !== termAway) { termAway = away; send('ui:away', away); }
  // 30초가 차는 때에 다시 보고, 멈춘 뒤에는 키·마우스를 다시 쓰는지 1초마다 본다. Garden이 앞에 없으면 focus 이벤트를 기다린다
  if (focused) idleTimer = setTimeout(syncAway, idle ? 1000 : (IDLE_SEC - idleSec) * 1000 + 500);
}
// 창 사이로 포커스가 옮겨 갈 때는 blur 다음에 focus가 오므로 잠깐 뒤에 본다
let awayTimer = null;
function syncAwaySoon() { clearTimeout(awayTimer); awayTimer = setTimeout(syncAway, 50); }
app.on('browser-window-focus', syncAwaySoon);
app.on('browser-window-blur', syncAwaySoon);

/* 대시보드(webview)에는 브라우저의 기본 기능(링크·새 창·다운로드·인쇄·PDF 보기·오른쪽 클릭)을 다 준다.
   바깥 웹사이트도 미리보기 창에서 연다(2026-11-11 사용자 결정. 처음(10-27)엔 기본 브라우저면 된다고 봤는데, job-manager처럼
   채용 공고 사이트를 시스템과 나란히 관리하며 보는 게 편했다). Garden이 기본, 기본 브라우저도 언제든: ⌘클릭·미리보기 머리 줄 버튼·오른쪽 클릭 */
// 내 시스템 안: 내 파일(file:)과 이 컴퓨터의 서버(localhost)
const isLocalUrl = (url) => {
  try {
    const u = new URL(url);
    return u.protocol === 'file:' || (/^https?:$/.test(u.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname));
  } catch { return false; }
};
const isWebUrl = (url) => /^https?:/i.test(url) && !isLocalUrl(url);
// from: 링크를 연 화면(webContents). 미리보기 창에서 연 것은 그 창의 시스템을 물려받는다. ext: 기본 브라우저로(⌘클릭)
function openLink(url, from, ext) {
  if (ext && isWebUrl(url)) return shell.openExternal(url);
  if (isLocalUrl(url) || isWebUrl(url)) openPreview(url, [...previews].find((w) => !w.isDestroyed() && w._wc === from)?._sys ?? curSys);
}
/* 미리보기 창: 대시보드에서 새 창으로 연 내 파일·로컬 페이지(PDF 원본 등)를 별도 창으로.
   옮기고 크기를 바꿀 수 있게 진짜 창으로 띄운다(사용자 피드백: 대시보드 위 고정 카드는 불편). esc·⌘W로 닫는다 */
const previews = new Set();
/* 미리보기 창은 띄운 시스템에 속한다(사용자 요청: Garden 전체가 아니라 그 시스템에서 띄운 창으로).
   상단 바 아이콘은 독의 그 시스템 아이콘 옆에, 다른 시스템으로 가면 그 창들은 숨고(_away) 돌아오면 다시 뜬다.
   사용자가 접은 창(아이콘으로 접기)은 돌아와도 접힌 그대로. curSys = 지금 보는 시스템(렌더러가 알린다) */
let curSys = null;
ipcMain.on('preview:sys', (_e, id) => {
  curSys = id;
  for (const w of previews) {
    if (w.isDestroyed() || w._sys == null) continue;
    if (w._sys !== id) { if (w.isVisible() && !w.isMinimized()) { w._away = true; w.hide(); } }
    else if (w._away) { w._away = false; w.showInactive(); }
  }
  sendPreviews();
});
const PRINT_SIGNAL = '__garden_print__';
const NAV_SIGNAL = '__garden_nav__';
const isPreview = (contents) => [...previews].some((w) => !w.isDestroyed() && w._wc === contents);
/* 머리 줄(사용자 요청: 따로 뜬 창이 자꾸 Garden 밖으로 나가 다른 앱 뒤로 숨는다): 제목 + 핀.
   핀을 꽂으면 Garden 창의 자식 창이 되어 Garden 안에서는 늘 맨 앞에 있고(Garden을 옮기면 같이 움직인다),
   다른 앱으로 가면 Garden과 함께 뒤로 간다. 풀면 지금처럼 따로 노는 창.
   macOS 기본 제목 줄에는 버튼을 넣을 수 없어 제목 줄을 숨기고(hiddenInset) 머리 줄 페이지를 직접 그린다. 내용은 그 아래 WebContentsView.
   신호등도 직접 그린다(사용자 요청: 노란 버튼을 누르면 Dock이 아니라 Garden 상단 바의 그 창 아이콘으로 접히게. Garden에서 띄운 창은 Garden이 관리한다).
   기본 신호등의 최소화는 동작을 바꿀 수 없어(minimize 이벤트는 Dock으로 간 뒤에 온다) 숨기고 같은 모양으로 그린다. 초록 = 전체 화면, 머리 줄 두 번 클릭 = 화면 채우기(maximize).
   머리 줄은 macOS가 모르는 페이지라 전체 화면에서도 저절로 사라지지 않는다 → 전체 화면이면 내용을 창 맨 위부터 채운다(pvTop) */
const PV_HEAD = 38;
const HEAD_SIGNAL = '__garden_head__:';
const PV_HEAD_HTML = `<!doctype html><meta charset="utf-8"><style>
:root{color-scheme:light dark;--bg:#f2f2f0;--line:#dcdcd8;--ink:#2a2a28;--mute:#8a8a85;--hover:rgba(0,0,0,.06);--on:#2f6fe0;--field:#ffffff}
@media (prefers-color-scheme:dark){:root{--bg:#2a2a2d;--line:#3a3a3e;--ink:#e6e6e2;--mute:#9a9a95;--hover:rgba(255,255,255,.08);--on:#7fb0ff;--field:#1f1f22}}
html,body{margin:0;height:${PV_HEAD}px;overflow:hidden;background:var(--bg);font:12.5px -apple-system,"Apple SD Gothic Neo",sans-serif;color:var(--ink);user-select:none}
body{display:flex;align-items:center;box-sizing:border-box;border-bottom:1px solid var(--line);padding:0 8px 0 14px;-webkit-app-region:drag}
#t{position:absolute;left:96px;right:96px;display:flex;justify-content:center;pointer-events:none}
#tt{max-width:100%;box-sizing:border-box;padding:3px 9px;border-radius:7px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:auto;-webkit-app-region:no-drag}
#tt:hover{background:var(--hover)}
#tt span{font-weight:400;color:var(--mute);margin-left:7px}
body.blur #tt{color:var(--mute)}
#u{position:absolute;left:96px;right:96px;height:26px;display:none;box-sizing:border-box;padding:0 10px;border:0;border-radius:7px;outline:none;background:var(--field);color:var(--ink);box-shadow:0 0 0 1px var(--line),0 0 0 3px color-mix(in srgb,var(--on) 35%,transparent);font:12.5px -apple-system,"Apple SD Gothic Neo",sans-serif;-webkit-app-region:no-drag;user-select:text}
body.edit #t{display:none}body.edit #u{display:block}
.tl{display:flex;gap:8px;-webkit-app-region:no-drag}
.tl i{width:12px;height:12px;border-radius:50%;box-sizing:border-box;display:flex;align-items:center;justify-content:center}
.tl i svg{opacity:0;width:8px;height:8px;stroke:rgba(0,0,0,.6);stroke-width:1.6;stroke-linecap:round;fill:none}
.tl:hover i svg{opacity:1}
#cl{background:#ff5f57;border:.5px solid #e2463f}#mn{background:#febc2e;border:.5px solid #e1a116}#zm{background:#28c840;border:.5px solid #14ae2b}
body.blur .tl:not(:hover) i{background:#d0d0ce !important;border-color:#bdbdbb !important}
@media (prefers-color-scheme:dark){body.blur .tl:not(:hover) i{background:#4b4b4f !important;border-color:#58585c !important}}
.tl i:active{filter:brightness(.85)}
#ext{margin-left:auto}#ext[hidden]{display:none}#ext[hidden]+#pin{margin-left:auto}
button{-webkit-app-region:no-drag;width:28px;height:26px;border:0;border-radius:7px;background:none;color:var(--mute);display:flex;align-items:center;justify-content:center;cursor:default}
button:hover{background:var(--hover);color:var(--ink)}
button.on{color:var(--on)}button.on svg{fill:currentColor}
</style><div class="tl"><i id="cl" title="닫기"><svg viewBox="0 0 8 8"><path d="M2 2l4 4M6 2L2 6"/></svg></i><i id="mn" title="상단 바 아이콘으로 접기"><svg viewBox="0 0 8 8"><path d="M1.5 4h5"/></svg></i><i id="zm" title="전체 화면"><svg viewBox="0 0 8 8"><path d="M4 1.5v5M1.5 4h5"/></svg></i></div><div id="t"><b id="tt" title="주소 보기·고치기 (⌘L)"></b></div><input id="u" spellcheck="false" autocomplete="off"><button id="ext" type="button" title="기본 브라우저로 열기" hidden><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg></button><button id="pin" type="button"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4h6l-1 5 3 3v2H7v-2l3-3z"/><path d="M12 14v6"/></svg></button>
<script>
const say = (a) => console.log('${HEAD_SIGNAL}' + a);
pin.onclick = () => say('pin');
cl.onclick = () => say('close');
mn.onclick = () => say('min');
zm.onclick = () => say('full');
document.body.ondblclick = (e) => { if (!e.target.closest('button,.tl,#tt,#u')) say('zoom'); };
ext.onclick = () => say('ext');
/* 주소(2026-11-11 사용자 요청: 늘 보이지 않아도 되지만 눌러서 보고 고칠 수 있게): 제목을 누르거나 ⌘L → 입력칸, ↩ 이동, esc·바깥 클릭 = 그대로 */
let url = '';
function edit(on) {
  document.body.classList.toggle('edit', on);
  say(on ? 'edit:1' : 'edit:0');
  if (on) { u.value = url; u.focus(); u.select(); }
}
tt.onclick = () => edit(true);
u.onkeydown = (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') { const v = u.value.trim(); edit(false); if (v) say('go:' + v); }
  else if (e.key === 'Escape') { e.preventDefault(); edit(false); }
};
u.onblur = () => { if (document.body.classList.contains('edit')) edit(false); };
const active = (on) => document.body.classList.toggle('blur', !on);
// 파일이면 파일 이름을 굵게, 페이지 제목은 다르면 옆에 흐리게(사용자 피드백: 제목만 보여 파일 이름과 달라 헷갈렸다)
function set(title, on, file, u, web) {
  tt.textContent = file || title || u;
  if (file && title && title !== file) { const s = document.createElement('span'); s.textContent = title; tt.append(s); }
  url = u;
  ext.hidden = !web;
  pin.classList.toggle('on', on);
  pin.title = on ? 'Garden 위에 고정됨 · 누르면 풀기' : 'Garden 위에 고정 (Garden 안에서 늘 맨 앞)';
}
</script>`;
// 지금 보는 파일 이름(file: 주소일 때만, 마크다운은 그린 원본 파일)
function pvFile(w) {
  try {
    const u = new URL(w._src || w._wc.getURL());
    return u.protocol === 'file:' ? path.basename(fileURLToPath(u)) : '';
  } catch { return ''; }
}
// 지금 주소: 마크다운은 그린 원본 파일. 보일 때는 읽기 쉽게(파일은 경로, 웹은 한글을 풀어서)
const pvUrl = (w) => w._src || w._wc.getURL();
function pvShowUrl(u) {
  try { return new URL(u).protocol === 'file:' ? fileURLToPath(u) : decodeURI(u); } catch { return u; }
}
function pvHeadSync(w) {
  if (w.isDestroyed()) return;
  const u = pvUrl(w);
  w.webContents.executeJavaScript(`set(${JSON.stringify(w.getTitle())}, ${!!w._pinned}, ${JSON.stringify(pvFile(w))}, ${JSON.stringify(pvShowUrl(u))}, ${isWebUrl(u)}); active(${w.isFocused()}); 0`).catch(() => {});
}
// 주소 입력칸에서 ↩: localhost·경로·도메인은 그 주소로, 그 밖의 글은 검색. http·https·file만 연다(javascript: 등은 열지 않는다)
function pvGo(w, text) {
  const t = String(text).trim();
  let url;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(t)) url = 'http://' + t;
  else if (/^[a-z][\w+.-]*:\/\//i.test(t)) url = t;
  else if (/^(\/|~\/|~$)/.test(t)) url = pathToFileURL(t.replace(/^~/, os.homedir())).href;
  else if (!/\s/.test(t) && /^[^/]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(t)) url = 'https://' + t;
  else url = 'https://www.google.com/search?q=' + encodeURIComponent(t);
  if (!/^(https?|file):/i.test(url) || w.isDestroyed()) return;
  const md = mdFileOf(url);
  if (md) loadMd(w, md);
  else w._wc.loadURL(url).catch(() => {});
  w._wc.focus();
}
// ⌘L: 주소 입력칸 (머리 줄 페이지에 포커스를 줘야 글자가 들어간다)
function pvEditUrl(w) {
  if (w.isDestroyed() || w.isFullScreen()) return;
  w.webContents.focus();
  w.webContents.executeJavaScript('edit(true); 0').catch(() => {});
}
function pvPin(w, on = !w._pinned) {
  if (w.isDestroyed()) return;
  w._pinned = on;
  w.setParentWindow(on && win && !win.isDestroyed() ? win : null);
  pvHeadSync(w);
  sendPreviews();
}
// 창의 노란 버튼·⌘M: Garden 상단 바의 그 아이콘 자리를 화면에 물어 접는다. Garden 창이 안 보이면(최소화·숨김) Dock으로
function pvTuckFromWindow(w) {
  if (w.isDestroyed()) return;
  if (w.isFullScreen()) return pvExitFull(w); // 전체 화면이면 접기 전에 전체 화면부터 푼다
  if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return w.minimize();
  send('preview-tuck', w.id);
}
// 페이지가 연 전체 화면(덱의 requestFullscreen 등)은 페이지 쪽에서 닫아야 document 상태가 남지 않는다
function pvExitFull(w) {
  if (w._htmlFull) w._wc.executeJavaScript('document.exitFullscreen().catch(() => {}); 0').catch(() => {});
  else w.setFullScreen(false);
}
// 내용이 시작하는 높이: 머리 줄 아래, 전체 화면이면 맨 위
const pvTop = (w) => (w.isFullScreen() ? 0 : PV_HEAD);
// 내용 자리(화면 좌표)
function pvViewRect(w) {
  const c = w.getContentBounds();
  const top = pvTop(w);
  return { x: c.x, y: c.y + top, width: c.width, height: Math.max(1, c.height - top) };
}
function openPreview(url, sys = curSys) {
  const b = win?.getBounds() || { x: 80, y: 60, width: 1400, height: 900 };
  const n = previews.size;
  const w = new BrowserWindow({
    x: b.x + Math.round(b.width * 0.3) + n * 24, y: b.y + 40 + n * 24,
    width: Math.max(640, Math.round(b.width * 0.62)), height: Math.max(480, b.height - 80),
    minWidth: 360, minHeight: 300, title: decodeURIComponent(url.split('/').pop() || url),
    titleBarStyle: 'hiddenInset',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1f1f22' : '#fafaf9',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const view = new WebContentsView({ webPreferences: { partition: 'persist:dashboards', nodeIntegration: false, contextIsolation: true, sandbox: true, plugins: true } });
  w.contentView.addChildView(view);
  w.setWindowButtonVisibility(false); // 신호등은 머리 줄에 직접 그린다
  const wc = view.webContents;
  w._wc = wc;
  w._sys = sys;
  const layout = () => { const [cw, ch] = w.getContentSize(); const top = pvTop(w); view.setBounds({ x: 0, y: top, width: cw, height: Math.max(0, ch - top) }); };
  layout();
  for (const ev of ['resize', 'enter-full-screen', 'leave-full-screen']) w.on(ev, layout);
  wc.on('enter-html-full-screen', () => { w._htmlFull = true; });
  wc.on('leave-html-full-screen', () => { w._htmlFull = false; });
  w.on('focus', () => { (w._editing ? w.webContents : wc).focus(); w.webContents.executeJavaScript('active(true); 0').catch(() => {}); }); // 주소를 고치는 중이면 머리 줄에
  w.on('blur', () => w.isDestroyed() || w.webContents.executeJavaScript('active(false); 0').catch(() => {}));
  w.on('page-title-updated', (e) => e.preventDefault()); // 창 제목은 내용 페이지 제목으로만
  w.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(PV_HEAD_HTML)).then(() => pvHeadSync(w)).catch(() => {});
  w.webContents.on('console-message', (e, _l, msg) => {
    const m = e.message ?? msg;
    if (!m?.startsWith(HEAD_SIGNAL)) return;
    const a = m.slice(HEAD_SIGNAL.length);
    if (a === 'pin') pvPin(w);
    else if (a === 'close') w.close();
    else if (a === 'min') pvTuckFromWindow(w);
    else if (a === 'full') w.setFullScreen(!w.isFullScreen());
    else if (a === 'zoom') w.isMaximized() ? w.unmaximize() : w.maximize();
    else if (a === 'ext') { const u = pvUrl(w); if (isWebUrl(u)) shell.openExternal(u); }
    else if (a === 'edit:1') { w._editing = true; w.webContents.focus(); }
    else if (a === 'edit:0') { w._editing = false; if (w.isFocused()) wc.focus(); }
    else if (a.startsWith('go:')) pvGo(w, a.slice(3));
  });
  wc.on('did-navigate', () => pvHeadSync(w));
  wc.on('did-navigate-in-page', () => pvHeadSync(w));
  wc.on('page-title-updated', (_e, t) => { if (!w.isDestroyed()) { w.setTitle(t); pvHeadSync(w); sendPreviews(); } });
  previews.add(w);
  pvPin(w, true); // 기본은 Garden 위에 고정(2026-11-07 사용자 결정: 안 하면 다른 앱에 다녀올 때마다 뒤로 숨는다). 머리 줄 핀으로 풀 수 있다
  w.on('closed', () => { previews.delete(w); sendPreviews(); if (!wc.isDestroyed()) wc.close(); });
  for (const ev of ['show', 'hide', 'minimize', 'restore', 'focus', 'blur']) w.on(ev, sendPreviews);
  wc.on('did-finish-load', () => { pvHeadSync(w); sendPreviews(); });
  wc.on('page-favicon-updated', (_e, icons) => { w._favicon = icons[0] || ''; sendPreviews(); });
  sendPreviews();
  // esc = 상단 바 아이콘으로 접기 (노란 버튼과 같게, 사용자 결정: 닫기는 ⌘W·빨간 버튼). 전체 화면이면 전체 화면만 푼다.
  // 주소를 고치는 중이면 esc는 입력칸이 받는다(고치기 취소). ⌘L = 주소
  for (const c of [wc, w.webContents]) c.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.meta && !input.control && !input.alt && !input.shift && input.code === 'KeyL') { e.preventDefault(); return pvEditUrl(w); } // 한글 입력 중에도 되게 code로
    if (input.key !== 'Escape' || input.meta || input.control || input.alt || input.shift) return;
    if (c === w.webContents && w._editing) return;
    e.preventDefault();
    pvTuckFromWindow(w);
  });
  // window.print() → PDF로 저장 (대시보드 화면과 같은 방식)
  wc.on('dom-ready', () => {
    wc.executeJavaScript(`window.print = () => console.log(${JSON.stringify(PRINT_SIGNAL)}); 0`).catch(() => {});
    // 마우스 뒤로·앞으로 버튼 (대시보드 화면과 같은 방식)
    wc.executeJavaScript(`addEventListener('mouseup', (e) => { if (e.button === 3 || e.button === 4) { e.preventDefault(); console.log('${NAV_SIGNAL}' + (e.button === 3 ? '-1' : '1')); } }, true); 0`).catch(() => {});
  });
  wc.on('console-message', (e, _level, msg) => {
    const m = e.message ?? msg;
    if (m === PRINT_SIGNAL) savePdfOf(wc);
    else if (m?.startsWith(NAV_SIGNAL)) previewNav(wc, +m.slice(NAV_SIGNAL.length));
  });
  // 마크다운: 그린 화면에서 다른 .md로 가는 링크도 그려서 연다. 파일이 바뀌면 스크롤을 지킨 채 다시 그린다
  wc.on('will-navigate', (e, u) => { const f = mdFileOf(u); if (f) { e.preventDefault(); loadMd(w, f); } });
  wc.on('did-finish-load', () => mdTrack(w));
  w.on('closed', () => w._mdWatch?.close());
  wc.on('context-menu', (_e, p) => {
    const items = [
      ...(p.linkURL ? [{ label: '링크 열기', click: () => openLink(p.linkURL, wc) }, ...(isWebUrl(p.linkURL) ? [{ label: '링크를 기본 브라우저로 열기', click: () => shell.openExternal(p.linkURL) }] : []), { type: 'separator' }] : []),
      ...(p.selectionText ? [{ label: '복사', role: 'copy' }] : []),
      { label: '전체 선택', role: 'selectAll' },
      { type: 'separator' },
      { label: 'PDF로 저장…', click: () => savePdfOf(wc) },
      { label: '기본 브라우저로 열기', click: () => shell.openExternal(pvUrl(w)) },
      { type: 'separator' },
      { label: '요소 검사', click: () => { pvDevTools(wc); wc.inspectElement(p.x, p.y); } },
    ];
    Menu.buildFromTemplate(items).popup({ window: w });
  });
  const md = mdFileOf(url);
  if (md) loadMd(w, md);
  else wc.loadURL(url);
}
/* 마크다운 미리보기(사용자 요청: .md를 열면 글자 그대로라 표·강조가 읽기 불편했다).
   main에서 marked + highlight.js(채팅 답과 같은 라이브러리)로 HTML을 만들어 data: 페이지로 띄운다.
   baseURLForDataURL을 그 파일 폴더로 줘서 상대 경로 그림·링크가 그대로 된다.
   어느 파일인지는 페이지의 meta에 적어 두고 다 읽힌 뒤 읽는다(뒤로·앞으로로 다른 문서에 가도 맞게) */
const MD_EXT = /\.(md|markdown|mdown|mkd|json)$/i;
function mdFileOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'file:' && MD_EXT.test(u.pathname)) return fileURLToPath(u);
  } catch {}
  return null;
}
const htmlEsc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
// JSON(2026-11-10 사용자 요청: 기본 앱인 브라우저로 나갔다): 마크다운처럼 그려서 연다. 한 줄로 저장된 파일도 읽히게 들여쓰고 색칠한다
const JSON_EXT = /\.json$/i;
const JSON_COLOR_MAX = 300000; // 이보다 크면 색칠은 뺀다 (main을 오래 막지 않게)
function mdBody(file, src) {
  if (!JSON_EXT.test(file)) return mdRender(src);
  let text = src.replace(/^\uFEFF/, '');
  try { text = JSON.stringify(JSON.parse(text), null, 2); } catch {} // 깨진 JSON은 글자 그대로 보여 준다
  let html = htmlEsc(text);
  if (text.length <= JSON_COLOR_MAX) {
    try { html = require('@highlightjs/cdn-assets/highlight.min.js').highlight(text, { language: 'json' }).value; } catch {}
  }
  return `<pre><code class="hljs">${html}</code></pre>`;
}
let mdLib = null;
function mdRender(src) {
  if (!mdLib) {
    const { Marked } = require('marked');
    const hljs = require('@highlightjs/cdn-assets/highlight.min.js');
    const slug = (t) => t.toLowerCase().replace(/<[^>]+>/g, '').replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s+/g, '-');
    const m = new Marked({ gfm: true });
    m.use({
      renderer: {
        heading({ tokens, depth, text }) { return `<h${depth} id="${htmlEsc(slug(text))}">${this.parser.parseInline(tokens)}</h${depth}>\n`; },
        code({ text, lang }) {
          const l = (lang || '').split(/\s/)[0];
          let html = htmlEsc(text);
          try { if (l && hljs.getLanguage(l)) html = hljs.highlight(text, { language: l }).value; } catch {}
          return `<pre><code class="hljs">${html}</code></pre>\n`;
        },
      },
    });
    mdLib = (s) => m.parse(s);
  }
  return mdLib(src.replace(/^﻿/, ''));
}
const MD_CSS = `:root{color-scheme:light dark;--fg:#1f2328;--mute:#656d76;--line:#d9dde3;--soft:#f3f4f6;--zebra:#f8f9fa;--link:#0b63ce;--code:#eff1f3;--mark:#fff3b0;
--c-com:#8a8a85;--c-key:#b0306b;--c-str:#2c7d3f;--c-num:#b35c00;--c-tit:#2f5fbf;--c-att:#6b4fbb;--c-met:#8a6d1f}
@media (prefers-color-scheme:dark){:root{--fg:#e3e3e0;--mute:#9a9a95;--line:#3a3a3e;--soft:#26262a;--zebra:#232327;--link:#7fb0ff;--code:#2a2a2f;--mark:#5a4a12;
--c-com:#7e7e78;--c-key:#f08bb4;--c-str:#8fd19e;--c-num:#f2b36b;--c-tit:#8db7ff;--c-att:#c3a6ff;--c-met:#d9bf6a}}
@font-face{font-family:D2Coding;src:url("${pathToFileURL(path.join(__dirname, 'renderer/fonts/D2Coding.ttf')).href}")}
html{background:Canvas}
body{margin:0;color:var(--fg);font:15.5px/1.75 -apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo",sans-serif;-webkit-font-smoothing:antialiased;word-break:keep-all;overflow-wrap:anywhere}
main{max-width:880px;margin:0 auto;padding:40px 44px 96px}
h1,h2,h3,h4,h5,h6{line-height:1.35;margin:1.9em 0 .6em;font-weight:700;letter-spacing:-.01em}
h1{font-size:1.85em;margin-top:.2em;padding-bottom:.35em;border-bottom:1px solid var(--line)}
h2{font-size:1.4em;padding-bottom:.3em;border-bottom:1px solid var(--line)}
h3{font-size:1.15em}h4,h5,h6{font-size:1em}
p,ul,ol,blockquote,table,pre{margin:0 0 1.05em}
ul,ol{padding-left:1.6em}li{margin:.25em 0}li>ul,li>ol{margin:.25em 0 0}
li:has(>input[type=checkbox]){list-style:none;margin-left:-1.3em}input[type=checkbox]{margin:0 .45em 0 0;vertical-align:-1px}
a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}
strong{font-weight:700}mark{background:var(--mark);color:inherit}
hr{border:0;border-top:1px solid var(--line);margin:2em 0}
blockquote{margin-left:0;padding:.1em 1em;border-left:3px solid var(--line);color:var(--mute)}
code{font-family:D2Coding,ui-monospace,Menlo,monospace;font-size:.9em;background:var(--code);padding:.12em .38em;border-radius:5px}
pre{background:var(--soft);border-radius:10px;padding:14px 16px;overflow:auto;line-height:1.55}
pre code{background:none;padding:0;font-size:.88em}
table{border-collapse:collapse;display:block;width:max-content;max-width:100%;overflow:auto;font-size:.94em;line-height:1.6}
th,td{border:1px solid var(--line);padding:7px 12px;vertical-align:top;text-align:left}
th{background:var(--soft);font-weight:650;white-space:nowrap}
tbody tr:nth-child(even){background:var(--zebra)}
img{max-width:100%;border-radius:6px}
::-webkit-scrollbar{width:10px;height:10px}::-webkit-scrollbar-track{background:transparent}
::-webkit-scrollbar-thumb{background:rgba(128,128,128,.35);border-radius:10px;border:3px solid transparent;background-clip:content-box}
.hljs-comment,.hljs-quote{color:var(--c-com);font-style:italic}
.hljs-keyword,.hljs-selector-tag,.hljs-literal,.hljs-type,.hljs-built_in{color:var(--c-key)}
.hljs-string,.hljs-regexp,.hljs-addition,.hljs-attribute,.hljs-template-tag{color:var(--c-str)}
.hljs-number,.hljs-symbol,.hljs-bullet{color:var(--c-num)}
.hljs-title,.hljs-section{color:var(--c-tit)}
.hljs-attr,.hljs-property,.hljs-variable,.hljs-params,.hljs-name,.hljs-selector-class,.hljs-selector-id{color:var(--c-att)}
.hljs-meta,.hljs-doctag{color:var(--c-met)}
#raw{display:none;margin:0;padding:40px 44px 96px;background:none;border-radius:0;overflow:visible;font:13.5px/1.65 D2Coding,ui-monospace,Menlo,monospace;white-space:pre-wrap;word-break:break-all;tab-size:4}
body.raw main{display:none}body.raw #raw{display:block}
body.json main{max-width:none;padding:32px 40px 80px}body.json main pre{margin:0;padding:0;background:none;border-radius:0;overflow:visible;white-space:pre-wrap;word-break:break-all;font-size:15px}
#mode{position:fixed;top:12px;right:18px;z-index:9;height:28px;padding:0 12px;border:1px solid var(--line);border-radius:14px;
background:color-mix(in srgb,Canvas 85%,transparent);backdrop-filter:blur(8px);color:var(--mute);font:12.5px -apple-system,"Apple SD Gothic Neo",sans-serif;cursor:pointer;opacity:.75}
#mode:hover{opacity:1;color:var(--fg)}`;
// 같은 문서 안 #링크: 기준 주소가 파일 폴더라 그냥 두면 폴더로 이동해 버린다.
// 오른쪽 위 버튼 = 원본(글자 그대로) ↔ 문서 (사용자 요청). 바꿀 때 문서 높이 비율로 스크롤을 맞춘다
const MD_JS = `const mode = document.getElementById('mode');
mode.onclick = () => {
  const h = document.documentElement, r = h.scrollTop / Math.max(1, h.scrollHeight - h.clientHeight);
  const raw = document.body.classList.toggle('raw');
  mode.textContent = raw ? mode.dataset.doc : '원본 보기';
  h.scrollTop = r * (h.scrollHeight - h.clientHeight);
};
addEventListener('click', (e) => {
  const a = e.target.closest('a[href^="#"]');
  if (!a) return;
  e.preventDefault();
  document.getElementById(decodeURIComponent(a.getAttribute('href').slice(1)))?.scrollIntoView({ behavior: 'smooth' });
});`;
async function loadMd(w, file) {
  const src = await fs.promises.readFile(file, 'utf8').catch(() => null);
  if (w.isDestroyed()) return;
  const json = JSON_EXT.test(file);
  if (src == null || src.length > (json ? 10000000 : 1500000)) return w._wc.loadURL(pathToFileURL(file).href); // 못 읽거나 너무 크면 글자 그대로
  const page = (body, raw) => 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><html><head><meta charset="utf-8"><meta name="garden-md" content="${htmlEsc(file)}"><title>${htmlEsc(path.basename(file))}</title>
<style>${MD_CSS}</style></head><body${json ? ' class="json"' : ''}><button id="mode" title="원본 ↔ ${json ? '정리' : '문서'}" data-doc="${json ? '정리해서 보기' : '문서로 보기'}">원본 보기</button><main>${body}</main><pre id="raw">${raw}</pre><script>${MD_JS}</script></body></html>`);
  // 주소 길이에 한도(2MB)가 있어 넘으면 빈 창이 된다(한글은 글자마다 9바이트로 늘어난다): 큰 파일은 빈 틀을 띄우고 다 읽힌 뒤 내용을 채운다(mdTrack)
  const full = page(mdBody(file, src), htmlEsc(src));
  w._wc.loadURL(full.length < 1500000 ? full : page('', ''), { baseURLForDataURL: pathToFileURL(path.dirname(file) + path.sep).href }).catch(() => {});
}
// 다 읽힌 페이지가 마크다운이면 그 파일을 감시한다(편집기가 지우고 새로 쓰는 경우가 있어 폴더를 본다)
async function mdTrack(w) {
  if (w.isDestroyed()) return;
  const { file, empty } = await w._wc.executeJavaScript(`({ file: document.querySelector('meta[name=garden-md]')?.content || '', empty: !document.querySelector('main')?.innerHTML })`).catch(() => ({ file: '', empty: false }));
  if (w.isDestroyed()) return;
  w._src = file ? pathToFileURL(file).href : '';
  pvHeadSync(w); // 머리 줄 주소 = 그린 원본 파일 (data: 주소가 아니라)
  if (w._mdFile !== file) {
    w._mdWatch?.close();
    w._mdWatch = null;
    w._mdFile = file;
    if (file) {
      let t = 0;
      try {
        w._mdWatch = fs.watch(path.dirname(file), (_ev, name) => {
          if (name !== path.basename(file)) return;
          clearTimeout(t);
          t = setTimeout(() => mdRefresh(w, file), 250);
        });
      } catch {}
    }
  }
  if (file && empty) mdRefresh(w, file); // 큰 파일: 빈 틀로 띄운 페이지 채우기 (뒤로·앞으로로 돌아왔을 때도)
}
// 다시 그리기: 페이지를 새로 읽지 않고 본문만 바꿔 스크롤 자리를 지키고 뒤로 가기 기록도 늘리지 않는다
async function mdRefresh(w, file) {
  if (w.isDestroyed() || w._mdFile !== file) return;
  const src = await fs.promises.readFile(file, 'utf8').catch(() => null);
  if (src == null || w.isDestroyed()) return;
  w._wc.executeJavaScript(`document.querySelector('main').innerHTML = ${JSON.stringify(mdBody(file, src))}; document.getElementById('raw').textContent = ${JSON.stringify(src)}; 0`).catch(() => {});
}
// 메뉴 단축키(⌘P·⌘W·⌘R·⌘+−0)는 미리보기 창에 포커스가 있으면 그 창에 쓴다
/* 미리보기 창 표시(사용자 요청: 따로 뜬 창이 뭐가 있는지 몰랐다): 상단 바 신호등 옆에 창마다 작은 아이콘.
   누르면 앞에 있는 창은 그 아이콘으로 접히고(숨김), 접힌 창은 아이콘에서 펼쳐진다. Dock 최소화 대신 아이콘으로 오가게 */
let pvTimer = 0;
function sendPreviews() {
  clearTimeout(pvTimer);
  pvTimer = setTimeout(() => send('previews', [...previews].filter((w) => !w.isDestroyed()).map((w) => ({
    id: w.id, title: w.getTitle(), url: w._src || w._wc.getURL(), icon: w._favicon || '', pinned: !!w._pinned, sys: w._sys ?? null,
    shown: w.isVisible() && !w.isMinimized(), front: w.isFocused(),
  }))), 30);
}
/* 접기·펼치기 움직임 = macOS '크기 조절' 최소화처럼: 창 화면을 찍은 그림이 투명한 막 위에서 아이콘 자리로 줄어들고(접기),
   아이콘에서 커진다(펼치기). 진짜 창 크기를 줄이면 페이지가 좁은 폭에 다시 배치돼 뭉개져 보였다(사용자 피드백).
   지니 효과는 macOS 비공개 기능이라 Dock 아닌 곳으로는 못 한다 */
const PV_OV_HTML = `<!doctype html><style>html,body{margin:0;background:transparent;overflow:hidden}
img{position:absolute;transform-origin:0 0;border-radius:10px;box-shadow:0 12px 40px rgba(0,0,0,.3);will-change:transform,opacity}</style><img id="i">
<script>
const T = (s, b) => 'translate(' + (s.x - b.x) + 'px,' + (s.y - b.y) + 'px) scale(' + s.w / b.w + ',' + s.h / b.h + ')';
async function put(src, big, small) {
  i.getAnimations().forEach((a) => a.cancel());
  i.style.cssText = 'left:' + big.x + 'px;top:' + big.y + 'px;width:' + big.w + 'px;height:' + big.h + 'px;transform:' + (small ? T(small, big) : 'none') + ';opacity:' + (small ? .2 : 1);
  i.src = src; await i.decode(); return 1;
}
const frame = () => new Promise((f) => requestAnimationFrame(() => requestAnimationFrame(() => f(1))));
function fly(small, big, tuck) {
  const k = [{ transform: 'none', opacity: 1 }, { transform: T(small, big), opacity: .2 }];
  const a = i.animate(tuck ? k : k.reverse(), { duration: tuck ? 280 : 320, easing: tuck ? 'cubic-bezier(.5,0,.75,.4)' : 'cubic-bezier(.2,.8,.25,1)', fill: 'forwards' });
  return a.finished.then(() => 1);
}
</script>`;
let pvOv = null, pvOvReady = null;
function pvOverlay() {
  if (pvOv && !pvOv.isDestroyed()) return pvOvReady;
  pvOv = new BrowserWindow({
    show: false, frame: false, transparent: true, hasShadow: false, focusable: false, skipTaskbar: true, resizable: false, movable: false,
    enableLargerThanScreen: true, backgroundColor: '#00000000',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  pvOv.setIgnoreMouseEvents(true);
  pvOv.setAlwaysOnTop(true, 'pop-up-menu');
  pvOvReady = pvOv.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(PV_OV_HTML)).catch(() => {});
  return pvOvReady;
}
let pvBusy = false;
async function pvFly(src, big, small, tuck, mid) {
  await pvOverlay();
  const pad = 60, x = Math.min(big.x, small.x) - pad, y = Math.min(big.y, small.y) - pad;
  const box = { x, y, width: Math.max(big.x + big.width, small.x + small.width) + pad - x, height: Math.max(big.y + big.height, small.y + small.height) + pad - y };
  const rel = (r) => JSON.stringify({ x: r.x - box.x, y: r.y - box.y, w: r.width, h: r.height });
  const run = (js) => pvOv.webContents.executeJavaScript(js);
  pvOv.setBounds(box);
  await run(`put(${JSON.stringify(src)}, ${rel(big)}, ${tuck ? 'null' : rel(small)})`);
  pvOv.showInactive();
  await run('frame()');
  if (tuck) mid(); // 그림이 진짜 창을 덮은 뒤에 숨긴다
  await run(`fly(${rel(small)}, ${rel(big)}, ${tuck})`);
  if (!tuck) { mid(); await new Promise((r) => setTimeout(r, 90)); } // 진짜 창이 그려질 틈
  pvOv.hide();
}
async function tuckPreview(w, icon) {
  const big = pvViewRect(w);
  let img = null;
  try { img = await w._wc.capturePage(); } catch {}
  const hide = () => { if (!w.isDestroyed()) w.hide(); win?.focus(); };
  if (!img || img.isEmpty()) return hide();
  w._snap = 'data:image/jpeg;base64,' + img.toJPEG(85).toString('base64');
  await pvFly(w._snap, big, icon, true, hide);
}
async function expandPreview(w, icon) {
  const show = () => { if (!w.isDestroyed()) { w.show(); w.focus(); } };
  if (!w._snap) return show();
  await pvFly(w._snap, pvViewRect(w), icon, false, show);
}
// r: 상단 바 아이콘의 창 안 위치(CSS px). tuck = 창의 노란 버튼(앞에 있든 없든 접기)
ipcMain.on('preview:toggle', (_e, id, r, tuck) => {
  const w = [...previews].find((p) => p.id === id);
  if (!w || w.isDestroyed() || !win) return;
  const c = win.getContentBounds();
  const icon = { x: Math.round(c.x + r.x), y: Math.round(c.y + r.y), width: Math.max(8, Math.round(r.w)), height: Math.max(8, Math.round(r.h)) };
  if (pvBusy) return; // 움직이는 중에 또 누르면 무시
  const done = () => { pvBusy = false; };
  if (tuck) { if (w.isVisible() && !w.isMinimized()) { pvBusy = true; tuckPreview(w, icon).catch(() => {}).finally(done); } }
  else if (w.isMinimized()) { w.restore(); w.focus(); }
  else if (!w.isVisible()) { pvBusy = true; expandPreview(w, icon).catch(() => {}).finally(done); }
  else if (w.isFocused()) { pvBusy = true; tuckPreview(w, icon).catch(() => {}).finally(done); }
  else w.focus();
});
ipcMain.on('preview:pin', (_e, id) => { const w = [...previews].find((p) => p.id === id); if (w && !w.isDestroyed()) pvPin(w); });
ipcMain.on('preview:close', (_e, id) => { const w = [...previews].find((p) => p.id === id); if (w && !w.isDestroyed()) w.close(); });
const focusedPreview = () => { const f = BrowserWindow.getFocusedWindow(); return f && previews.has(f) ? f : null; };
function previewNav(wc, dir) {
  const h = wc.navigationHistory;
  if (dir < 0 ? h.canGoBack() : h.canGoForward()) dir < 0 ? h.goBack() : h.goForward();
}
// 개발자 도구는 창에 붙여 연다: 따로 띄우면 기기 모드(모바일 화면) 버튼이 없다(can_dock)
const pvDevTools = (wc) => { if (!wc.isDevToolsOpened()) wc.openDevTools({ mode: 'right' }); };
function previewAction(w, action, arg) {
  const wc = w._wc;
  if (action === 'print') savePdfOf(wc);
  else if (action === 'devtools') wc.isDevToolsOpened() ? wc.closeDevTools() : pvDevTools(wc);
  else if (action === 'nav') previewNav(wc, arg);
  else if (action === 'closeTab') w.close();
  else if (action === 'reload') wc.reload();
  else if (action === 'find') return; // 미리보기 창(PDF 뷰어 등)에는 찾기 막대가 없다
  else if (action === 'zoom') wc.setZoomFactor(arg === 0 ? 1 : Math.min(3, Math.max(0.3, wc.getZoomFactor() + arg * 0.1)));
  else { win?.focus(); send('menu', action, arg); }
}
ipcMain.on('view:open', (_e, url, ext) => openLink(String(url || ''), null, !!ext));
// 복사: navigator.clipboard는 창에 포커스가 없으면 거절돼서 main의 clipboard로
ipcMain.on('clip:write', (_e, text) => clipboard.writeText(String(text ?? '')));
ipcMain.on('shell:showItem', (_e, p) => { if (p && fs.existsSync(p)) shell.showItemInFolder(p); });
// 채팅 답 속 파일 경로·링크 열기: 상대 경로는 그 시스템 폴더 기준, ~는 홈, 끝의 :줄 번호는 뗀다.
// 미리보기 되는 파일(HTML·PDF·그림·글)은 미리보기 창, 그 밖(코드 등)과 ⌘클릭·폴더는 Finder에서 보이기. 없으면 false
const PREVIEWABLE = /\.(html?|pdf|png|jpe?g|gif|webp|svg|txt|md|markdown|mdown|mkd|json)$/i;
ipcMain.handle('chat:openFile', async (_e, p, base, finder) => {
  p = String(p || '').replace(/:\d+(-\d+)?$/, '');
  if (!p) return false;
  if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
  else if (!path.isAbsolute(p)) { if (!base) return false; p = path.join(base, p); }
  const st = await fs.promises.stat(p).catch(() => null);
  if (!st) return false;
  if (st.isFile() && !finder && PREVIEWABLE.test(p)) openLink(pathToFileURL(p).href);
  else shell.showItemInFolder(p);
  return true;
});

// 파일 패널: 시스템 폴더를 비동기로 훑는다(큰 폴더는 빼고 최대 4000개, 깊이 8). main을 멈추지 않게 동기로 읽지 않는다.
// 숨김(.으로 시작)은 hidden일 때만(패널 머리의 숨김 파일 버튼, 2026-11-16 사용자 요청). 그때도 .git·캐시처럼 크고 볼 일 없는 것은 뺀다.
// cloud = OneDrive '클라우드에만' 파일(자리만 있고 디스크 블록이 없다). 보기만 해서는 내려받지 않고, 열면 내려받는다
const SCAN_SKIP = new Set(['node_modules', '__pycache__', 'venv']);
const SCAN_SKIP_HIDDEN = new Set(['.git', '.DS_Store', '.venv', '.next', '.cache', '.npm', '.Trash', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.turbo', '.parcel-cache']);
ipcMain.handle('files:scan', async (_e, root, hidden) => {
  const out = [];
  let more = false;
  const queue = [['', 0]];
  while (queue.length) {
    const [rel, depth] = queue.shift();
    const ents = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true }).catch(() => []);
    for (const d of ents) {
      if (SCAN_SKIP.has(d.name) || (d.name.startsWith('.') && (!hidden || SCAN_SKIP_HIDDEN.has(d.name)))) continue;
      if (out.length >= 4000) { more = true; break; }
      const r = rel ? rel + '/' + d.name : d.name;
      const st = await fs.promises.lstat(path.join(root, r)).catch(() => null);
      if (!st || st.isSymbolicLink()) continue;
      const dir = st.isDirectory();
      out.push({ p: r, d: dir, m: st.mtimeMs, s: st.size, c: !dir && st.size > 0 && st.blocks === 0 });
      if (dir && depth < 8) queue.push([r, depth + 1]);
    }
  }
  return { list: out, more };
});
// 파일 패널에서 열기: 미리보기 되는 것은 미리보기 창, 실행될 수 있는 것(.app·.command·.sh·실행 권한)은 Finder에서 보이기만, 나머지는 기본 앱.
// ⌘클릭·폴더는 Finder. 시스템 폴더 밖은 열지 않는다
const RUNNABLE = /\.(app|command|sh|zsh|bash|tool|pkg|terminal|workflow|scpt|applescript|jar|py|rb|pl)$/i;
ipcMain.handle('files:open', async (_e, root, rel, finder) => {
  const p = path.resolve(root, String(rel || ''));
  if (p !== root && !p.startsWith(root + path.sep)) return false;
  const st = await fs.promises.stat(p).catch(() => null);
  if (!st) return false;
  if (st.isDirectory() || finder || RUNNABLE.test(p) || (st.mode & 0o111)) shell.showItemInFolder(p);
  else if (PREVIEWABLE.test(p)) openLink(pathToFileURL(p).href);
  else return !(await shell.openPath(p));
  return true;
});

app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (_ev, webPreferences) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.plugins = true; // PDF 뷰어
  });
  // 트랙패드 핀치 확대(Chrome처럼 화면 배치는 그대로 두고 키워 본다). Electron은 기본으로 꺼 둔다. 대시보드·미리보기 창만, Garden 화면은 그대로
  contents.on('dom-ready', () => {
    if (isPreview(contents)) contents.setVisualZoomLevelLimits(1, 3).catch(() => {});
    // 새로 읽은 페이지(새로고침·이동, 안 볼 때 새로 연 화면)에 멈춤 CSS를 넣고 멈춤 상태를 다시 맞춘다
    contents.insertCSS(AWAY_CSS).catch(() => {});
    awayOn.delete(contents);
    if (contents === win?.webContents) termAway = null; // Garden 화면을 다시 읽었으면 터미널 상태도 다시 알린다
    syncAwaySoon();
  });
  contents.once('destroyed', () => awayOn.delete(contents));
  // ⌘클릭(background-tab)은 기본 브라우저로
  contents.setWindowOpenHandler(({ url, disposition }) => {
    if (contents.getType() === 'webview' || isPreview(contents)) openLink(url, contents, disposition === 'background-tab');
    else if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // 대시보드 안의 일반 링크도 다른 곳(바깥 웹 등)이면 미리보기 창으로. 대시보드 자리를 웹사이트가 차지하지 않게 한다
  // (로컬 파일끼리, 같은 서버 안의 이동은 그대로). 미리보기 창은 브라우저처럼 그 자리에서 간다(⌘[ ⌘]로 오간다)
  contents.on('will-navigate', (ev, url) => {
    if (contents.getType() !== 'webview' || !/^https?:/.test(url)) return;
    let from = null;
    try { from = new URL(contents.getURL()).origin; } catch {}
    if (new URL(url).origin === from) return;
    ev.preventDefault();
    openLink(url, contents);
  });
});

/* ---------- 시스템 목록 ---------- */

ipcMain.handle('systems:list', () => settings.systems());
ipcMain.handle('systems:candidates', () => settings.candidates());
ipcMain.handle('systems:entries', (_e, dir) => settings.entries(dir));
ipcMain.handle('systems:upsert', (_e, item) => { settings.upsert(item); rSyncSoon(); return settings.systems(); });
ipcMain.handle('systems:remove', (_e, p) => { settings.remove(p); rSyncSoon(); return settings.systems(); });
ipcMain.handle('systems:create', (_e, name) => {
  const r = settings.create(name, path.join(__dirname, 'system-template'));
  if (r.path) try { gardenLink(r.path); } catch {}
  rSyncSoon();
  return r;
});
ipcMain.handle('systems:meta', () => Object.fromEntries(settings.systems().filter((s) => s.exists).map((s) => [s.id, settings.meta(s)])));
ipcMain.handle('systems:patch', (_e, p, fields) => { settings.patch(p, fields); return settings.systems(); });
ipcMain.handle('sidebar:get', () => settings.sidebar());
ipcMain.handle('sidebar:set', (_e, tree) => { settings.setSidebar(tree); return settings.sidebar(); });
// 이름이 없을 때: 고른 HTML에서 대시보드 자체 이름을 읽어 온다
ipcMain.handle('systems:suggestName', (_e, dir, entry) => settings.nameOf(path.basename(dir), entry ? settings.readHead(path.join(dir, entry)) : ''));
// 작은 메뉴(독 항목 등): [{id, label} | {type:'separator'}] → 고른 id
ipcMain.handle('ui:menu', (_e, items) => new Promise((resolve) => {
  let picked = null;
  const build = (list) => list.map((x) => (x.type === 'separator' ? x
    : x.submenu ? { label: x.label, submenu: build(x.submenu) }
    : { label: x.label, type: x.checked != null ? 'checkbox' : 'normal', checked: !!x.checked, enabled: x.enabled !== false, click: () => { picked = x.id; } }));
  const m = Menu.buildFromTemplate(build(items));
  m.popup({ window: win, callback: () => setTimeout(() => resolve(picked), 0) });
}));

ipcMain.handle('roots:list', () => settings.roots());
ipcMain.handle('roots:add', async () => {
  const r = await dialog.showOpenDialog(win, { title: '루트 폴더 추가', properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  settings.addRoot(r.filePaths[0]);
  return r.filePaths[0];
});
ipcMain.handle('roots:remove', (_e, p) => { settings.removeRoot(p); return settings.roots(); });
// 화면 모드: 앱과 대시보드(prefers-color-scheme) 모두에 적용된다
ipcMain.on('theme:set', (_e, mode) => {
  if (!['system', 'light', 'dark'].includes(mode)) return;
  nativeTheme.themeSource = mode;
});
ipcMain.handle('settings:reveal', () => shell.showItemInFolder(settings.file));

/* ---------- 메모 (상단 바 연필 버튼, 시스템마다 하나) ----------
   시스템 폴더는 건드리지 않고 설정 폴더(OneDrive)의 memos/<시스템 id = 폴더 이름>.md에 둔다(공통 규격을 고치지 않으려고, 사용자 결정).
   2026-11-08 설정 사고처럼 OneDrive가 잠시 파일을 못 보이면 빈 메모로 덮지 않게: 사본(userData/memos/<id>.md)이 있는데
   파일이 없으면 잠깐 다시 시도하고 사본으로 되살린다. 읽지 못했으면 쓰지 않는다 */
const memoDir = () => path.join(path.dirname(settings.file), 'memos');
const memoFile = (id) => path.join(memoDir(), id + '.md');
const memoBackup = (id) => path.join(app.getPath('userData'), 'memos', id + '.md');
const memoOk = new Set(); // 이번 실행에서 제대로 읽은 시스템 (그것만 쓴다)
const memoId = (id) => typeof id === 'string' && !!systemOf(id) && path.basename(id) === id && !id.startsWith('.');
function memoKeep(id, text) {
  try { const b = memoBackup(id); fs.mkdirSync(path.dirname(b), { recursive: true }); fs.writeFileSync(b + '.tmp', text); fs.renameSync(b + '.tmp', b); } catch {}
}
ipcMain.handle('memo:get', async (_e, id) => {
  if (!memoId(id)) return { error: 'unknown system' };
  const file = memoFile(id), saved = await fs.promises.readFile(memoBackup(id), 'utf8').catch(() => null);
  let err;
  for (let i = 0; i < 6; i++) {
    try {
      const text = await fs.promises.readFile(file, 'utf8');
      memoOk.add(id);
      if (text !== saved) memoKeep(id, text);
      return { text, file, exists: true };
    } catch (e) {
      err = e;
      if (e.code === 'ENOENT' && saved == null) break; // 사본도 없으면 처음 쓰는 것
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  if (saved != null) { memoOk.add(id); return { text: saved, file }; }
  if (err.code !== 'ENOENT') { memoOk.delete(id); return { error: err.message, file }; }
  memoOk.add(id);
  return { text: '', file };
});
function memoWrite(id, text) {
  if (!memoId(id) || !memoOk.has(id) || typeof text !== 'string') return false;
  try {
    const f = memoFile(id);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f + '.tmp', text);
    fs.renameSync(f + '.tmp', f);
    memoKeep(id, text);
    return true;
  } catch { return false; }
}
ipcMain.handle('memo:set', (_e, id, text) => memoWrite(id, text));
ipcMain.on('memo:saveSync', (e, id, text) => { e.returnValue = memoWrite(id, text); }); // 창이 닫힐 때(beforeunload)
// 메모가 있는 시스템들 (상단 바 연필 버튼의 점). 빈 칸·줄바꿈만 있으면 없는 것으로
ipcMain.handle('memo:list', async () => {
  const names = await fs.promises.readdir(memoDir()).catch(() => []);
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.md') || n.startsWith('.')) continue;
    const t = await fs.promises.readFile(path.join(memoDir(), n), 'utf8').catch(() => '');
    if (t.trim()) out.push(n.slice(0, -3));
  }
  return out;
});
ipcMain.handle('shell:reveal', (_e, p) => { if (fs.existsSync(p)) shell.openPath(p); });

/* ---------- 터미널 (zsh -l) ---------- */

const cwdOf = (id) => { const s = systemOf(id); return s && fs.existsSync(s.cwd) ? s.cwd : os.homedir(); };

function shellEnv() {
  const env = { ...process.env, LANG: 'ko_KR.UTF-8', TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  for (const k of Object.keys(env)) if (k.startsWith('ELECTRON_')) delete env[k];
  // Claude Code 안에서 npm start로 띄우면 그 세션의 값(CLAUDE_CODE_CHILD_SESSION 등)이 물려와
  // 앱 안의 claude가 하위 세션으로 돌고 대화 기록을 남기지 않는다
  for (const k of Object.keys(env)) if (/^(CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_PID|CLAUDE_EFFORT)$/.test(k)) delete env[k];
  // npm start로 띄우면 npm이 넣은 값이 셸로 새어 나간다. 특히 EDITOR=vi 때문에 zsh가 vi 키 모드가 된다
  // (사용자가 직접 정한 EDITOR는 zsh -l이 rc 파일을 다시 읽으며 되살린다)
  if (env.npm_lifecycle_event || env.npm_config_cache) {
    for (const k of Object.keys(env)) if (/^npm_/i.test(k)) delete env[k];
    delete env.EDITOR;
    delete env.INIT_CWD;
    env.PATH = (env.PATH || '').split(':').filter((p) => !p.includes('node_modules/.bin') && !p.includes('node-gyp-bin')).join(':');
  }
  return env;
}

/* Garden 터미널·채팅의 open (2026-11-06 사용자 요청: 시스템의 Claude가 만든 HTML을 `open`하면 기본 브라우저로 열렸다).
   macOS에는 터미널마다 다른 기본 브라우저가 없어서, Garden이 띄운 셸에서만 PATH 맨 앞에 Garden의 open을 둔다(BROWSER도).
   로컬 HTML·PDF·그림·글·localhost·웹 주소 하나면 Garden 미리보기 창(그 시스템 소속), 그 밖(폴더·옵션·-a 앱·로그인 주소 등)은 진짜 /usr/bin/open.
   로그인 셸은 /etc/zprofile의 path_helper가 PATH 순서를 다시 짜서 앞에 넣은 폴더가 /usr/bin 뒤로 밀린다
   → ZDOTDIR을 Garden 폴더로 돌려 사용자 설정 파일을 그대로 읽게 하고, 마지막(.zlogin)에 PATH 맨 앞에 넣은 뒤 ZDOTDIR을 되돌린다(VS Code 셸 연동과 같은 방식).
   Garden ↔ 셸은 Garden마다 따로인 유닉스 소켓(npm start 확인용 Garden이 설치본의 소켓을 뺏지 않게 pid로) */
let gsh = null;
function gardenShell() {
  if (gsh) return gsh;
  const root = path.join(app.getPath('userData'), 'shell'), bin = path.join(root, 'bin'), zdot = path.join(root, 'zdot');
  const sock = path.join(os.tmpdir(), `garden-${process.pid}.sock`);
  try {
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(zdot, { recursive: true });
    fs.writeFileSync(path.join(bin, 'open'), `#!/bin/sh
# Garden이 만든 파일 · Garden 터미널·채팅의 open: 로컬 HTML·PDF·그림·글·웹 주소 하나면 Garden 미리보기 창, 그 밖(로그인 주소 등)은 macOS open 그대로
if [ $# -eq 1 ] && [ -S "$GARDEN_SOCK" ]; then
  t=$1
  case "$t" in
    -*) t= ;;
    http://*|https://*|file://*) ;;
    *) if [ -f "$t" ]; then t=$(cd "$(dirname "$t")" && pwd -P)/$(basename "$t") || t=; else t=; fi ;;
  esac
  if [ -n "$t" ] && [ "$(printf '%s\\t%s\\n' "$GARDEN_SYS" "$t" | /usr/bin/nc -U -w 3 "$GARDEN_SOCK" 2>/dev/null)" = ok ]; then
    # Claude가 명령 결과로 어디서 열렸는지 알게(그대로 두면 기본 브라우저로 열었다고 여긴다, 사용자 결정)
    echo "Garden 미리보기 창으로 열었어요 (기본 브라우저 아님). 다른 브라우저로: open -a \\"Google Chrome\\" \\"$t\\" · 기본 브라우저로: /usr/bin/open \\"$t\\""
    exit 0
  fi
fi
exec /usr/bin/open "$@"
`, { mode: 0o755 });
    // 사용자 설정 파일을 사용자 ZDOTDIR(없으면 홈)에서 그대로 읽는다. /etc/zshrc가 HISTFILE을 ZDOTDIR 기준으로 정하므로 기록 파일도 되돌린다
    const wrap = (name, tail = '') => `# Garden이 만든 파일: 사용자 ${name}을 그대로 읽는다 (main.js gardenShell)
GARDEN_ZD=$ZDOTDIR; ZDOTDIR=\${GARDEN_USER_ZDOTDIR:-$HOME}
[ "$HISTFILE" = "$GARDEN_ZD/.zsh_history" ] && HISTFILE=$ZDOTDIR/.zsh_history
[ -r "$ZDOTDIR/${name}" ] && . "$ZDOTDIR/${name}"
GARDEN_USER_ZDOTDIR=$ZDOTDIR; ZDOTDIR=$GARDEN_ZD
${tail}`;
    fs.writeFileSync(path.join(zdot, '.zshenv'), wrap('.zshenv'));
    fs.writeFileSync(path.join(zdot, '.zprofile'), wrap('.zprofile'));
    fs.writeFileSync(path.join(zdot, '.zshrc'), wrap('.zshrc'));
    fs.writeFileSync(path.join(zdot, '.zlogin'), wrap('.zlogin', `# 마지막: Garden의 open을 PATH 맨 앞에, ZDOTDIR은 사용자 것으로 되돌린다(그 안에서 띄운 셸은 평소대로)
if [ "$GARDEN_USER_ZDOTDIR" = "$HOME" ]; then unset ZDOTDIR; else export ZDOTDIR=$GARDEN_USER_ZDOTDIR; fi
unset GARDEN_ZD GARDEN_USER_ZDOTDIR
path=("$GARDEN_BIN" \${path:#$GARDEN_BIN}); export PATH
`));
    try { fs.rmSync(sock, { force: true }); } catch {}
    net.createServer((c) => {
      let buf = '';
      c.setEncoding('utf8');
      c.on('error', () => {});
      c.on('data', (d) => {
        buf += d;
        const i = buf.indexOf('\n');
        if (i < 0) { if (buf.length > 8192) c.destroy(); return; }
        const [sys, target] = buf.slice(0, i).split('\t');
        c.end(gardenOpen(sys, target || '') ? 'ok\n' : 'no\n');
      });
    }).on('error', (err) => console.error('garden open 소켓:', err.message)).listen(sock);
    app.on('will-quit', () => { try { fs.rmSync(sock, { force: true }); } catch {} });
    gsh = { bin, zdot, sock, open: path.join(bin, 'open') };
  } catch (err) { console.error('garden shell:', err.message); gsh = {}; }
  return gsh;
}
// 로그인 주소는 기본 브라우저로: claude /login·gh auth login 등도 같은 open(·BROWSER)으로 로그인 페이지를 연다.
// 로그인은 이미 로그인된 기본 브라우저에서 해야 하고, Google 로그인은 앱 안 브라우저를 막기도 한다
const LOGIN_URL = /oauth|authori[sz]e|\/log-?in\b|sign-?in|\/auth\b|\/sso\b|\/device\b|accounts\.google\./i;
// 셸의 open이 넘긴 것: 미리보기 되는 로컬 파일·localhost·웹 주소면 미리보기 창으로 열고 true, 아니면 false(셸이 진짜 open으로)
function gardenOpen(sys, t) {
  let url = t.startsWith('/') ? pathToFileURL(t).href : t;
  if (isWebUrl(url) && LOGIN_URL.test(url)) return false;
  if (!isLocalUrl(url) && !isWebUrl(url)) return false;
  if (url.startsWith('file:')) {
    let p;
    try { p = fileURLToPath(url); } catch { return false; }
    const st = fs.statSync(p, { throwIfNoEntry: false });
    if (!st?.isFile() || !PREVIEWABLE.test(p)) return false;
  }
  openPreview(url, sys || curSys);
  return true;
}
// Garden이 띄우는 셸(터미널·채팅)에만 넣는 환경
function gardenEnv(env, id) {
  const g = gardenShell();
  if (!g.zdot) return env;
  env.GARDEN_USER_ZDOTDIR = env.ZDOTDIR || os.homedir();
  env.ZDOTDIR = g.zdot;
  env.GARDEN_BIN = g.bin;
  env.GARDEN_SOCK = g.sock;
  env.GARDEN_SYS = String(id);
  env.BROWSER = g.open;
  return env;
}
// 터미널 화면의 경로가 실제 파일·폴더인지(눌러 열 수 있게 밑줄): 상대 경로는 그 시스템 폴더 기준, ~는 홈, 끝의 :줄 번호는 뗀다
ipcMain.handle('term:paths', async (_e, id, list) => {
  const base = cwdOf(id);
  return Promise.all((Array.isArray(list) ? list.slice(0, 60) : []).map(async (p) => {
    p = String(p || '').replace(/:\d+(-\d+)?$/, '');
    if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
    else if (!path.isAbsolute(p)) p = path.join(base, p);
    return !!(await fs.promises.stat(p).catch(() => null));
  }));
});

ipcMain.handle('pty:spawn', (_e, id, cols, rows, tone) => {
  if (ptys.has(id)) return true;
  const cwd = cwdOf(id), env = gardenEnv(shellEnv(), id);
  // 터미널 바탕이 밝은지 어두운지 알려 준다 (Claude Code 테마 'Auto (match terminal)' 등이 읽는다. xterm은 OSC 11 질의에도 답한다)
  env.COLORFGBG = tone === 'dark' ? '15;0' : '0;15';
  // Dock 실행 시 .zshrc PATH를 못 받으므로 login shell로 실행
  const p = pty.spawn('/bin/zsh', ['-l'], { name: 'xterm-256color', cols: cols || 80, rows: rows || 24, cwd, env });
  p.onData((data) => send('pty:data', id, data));
  p.onExit(({ exitCode }) => {
    if (ptys.get(id) === p) ptys.delete(id);
    send('pty:exit', id, exitCode);
  });
  ptys.set(id, p);
  return true;
});

ipcMain.on('pty:write', (_e, id, data) => ptys.get(id)?.write(data));
// 지금 터미널 맨 앞에서 돌고 있는 프로그램 이름 (셸 프롬프트면 zsh)
// 터미널에서 돌고 있는 claude: 셸의 자손 프로세스 중 Claude Code가 ~/.claude/sessions/<pid>.json을 남긴 것
// → { pid, sessionId, status('busy'|'idle') }. 대화를 터미널 ↔ 채팅으로 옮길 때 쓴다
function ptyClaude(id) {
  const p = ptys.get(id);
  if (!p) return null;
  let rows;
  try { rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number)); } catch { return null; }
  const kids = new Map();
  for (const [pid, ppid] of rows) kids.set(ppid, [...(kids.get(ppid) || []), pid]);
  const todo = [...(kids.get(p.pid) || [])];
  while (todo.length) {
    const pid = todo.shift();
    try {
      const info = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'sessions', `${pid}.json`), 'utf8'));
      if (info.sessionId) return { pid, sessionId: info.sessionId, status: info.status || 'idle' };
    } catch {}
    todo.push(...(kids.get(pid) || []));
  }
  return null;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
ipcMain.handle('pty:claude', (_e, id) => ptyClaude(id));
// Claude 현황: 살아 있는 Claude Code 세션 전부(~/.claude/sessions/<pid>.json). status는 busy·idle·waiting(waitingFor: 'permission prompt' 등).
// 채팅과 보조 실행(/usage·/context)은 화면이 직접 알거나 셀 필요가 없어 뺀다. Garden 터미널 안이면 termId
const helperPids = new Set();
/* 메뉴 막대(2026-11-16 사용자 요청: Garden에 시켜 놓고 다른 일을 할 때 어느 시스템에서 어떤 Claude가 일하는지 바로 보고 싶다).
   Garden 시스템의 Claude만(Garden 밖 폴더는 뺀다, 사용자 결정). 상태는 렌더러가 독의 섬과 같은 판단으로 보내고(tray:set), 여기서는 그리기만.
   막대에는 아이콘 + 짧은 글(작업 중 수 · 기다림 · ✓끝남), 누르면 시스템별 목록. 줄을 누르면 Garden을 앞으로 가져와 섬을 누를 때처럼 그 시스템으로.
   글자 색은 쓰지 않는다: Electron의 ANSI 색은 터미널 기본 8색(순수 노랑 #ffff00 등)뿐이라 밝은 메뉴 막대에서 안 읽힌다.
   기다림은 글('허락 1')과 아이콘(오른쪽 위 타일이 동그라미)으로. 아이콘은 템플릿(검정 + 투명)이라 메뉴 막대 색을 macOS가 맞춘다 */
let tray = null;
let trayData = { title: '', wait: false, rows: [] };
const trayIcon = (wait) => {
  const i = nativeImage.createFromPath(path.join(__dirname, 'icons', wait ? 'trayWaitTemplate.png' : 'trayTemplate.png'));
  i.setTemplateImage(true);
  return i;
};
function trayInit() {
  if (process.platform !== 'darwin' || tray) return;
  tray = new Tray(trayIcon(false));
  tray.setToolTip('Garden');
  tray.on('click', trayMenu);
  tray.on('right-click', trayMenu);
}
ipcMain.on('tray:set', (_e, d) => {
  if (!tray || !d) return;
  if (bubbleCur?.kind === 'wait' && !d.rows.some((r) => r.st === 'wait' && r.id === bubbleCur.id)) bubbleHide(); // 기다림이 풀림(다른 데서 허락함 등)
  if (!!d.wait !== !!trayData.wait) tray.setImage(trayIcon(d.wait));
  if (d.title !== trayData.title) tray.setTitle(d.title ? ' ' + d.title : '', { fontType: 'monospacedDigit' });
  trayData = d;
});
const trayAgo = (t) => { const m = Math.floor((Date.now() - t) / 60000); return m < 1 ? '방금' : m < 60 ? `${m}분` : `${Math.floor(m / 60)}시간 ${m % 60}분`; };
const trayClock = (t) => { const x = Math.max(0, Math.floor((Date.now() - t) / 1000)); return x < 3600 ? `${Math.floor(x / 60)}:${String(x % 60).padStart(2, '0')}` : `${Math.floor(x / 3600)}시간+`; };
const trayCut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
// 시각은 누르는 순간에 잰다(메뉴를 미리 만들어 두면 경과 시간이 멈춰 있다)
function trayMenu() {
  const items = [];
  for (const [st, head] of [['wait', '기다림'], ['busy', '작업 중'], ['done', '끝남']]) {
    const rows = trayData.rows.filter((r) => r.st === st);
    if (!rows.length) continue;
    if (items.length) items.push({ type: 'separator' });
    items.push({ label: head, enabled: false });
    for (const r of rows) {
      const when = st === 'wait' ? trayClock(r.since) : st === 'busy' ? trayAgo(r.since) : '';
      const label = `${r.name}${r.n > 1 ? ` (${r.n})` : ''}${r.text ? ` · ${r.text}` : ''}${when ? ` · ${when}` : ''}`;
      items.push({ label, sublabel: r.detail ? trayCut(r.detail, 60) : undefined, click: () => trayGo(r.id, st) });
    }
  }
  if (!items.length) items.push({ label: '일하는 Claude가 없어요', enabled: false });
  items.push({ type: 'separator' }, { label: 'Garden 열기', click: () => trayGo() });
  tray.popUpContextMenu(Menu.buildFromTemplate(items));
}
function trayGo(id, st) {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  app.focus({ steal: true });
  win.focus();
  if (id) win.webContents.send('tray-go', id, st);
}
/* 말풍선(2026-11-16 사용자 요청: 메뉴 막대 아이콘 아래에 말풍선처럼). Garden이 앞에 없을 때 기다림(8초)·끝남(4초, 무엇이 끝났는지)을 잠깐 보이고
   아이콘 쪽으로 접힌다. 마우스를 올린 동안은 그대로, 누르면 그 시스템으로(trayGo), ×는 닫기만. Dock 튀기기를 대신한다(쌓이는 macOS 알림은 쓰지 않는다).
   포커스를 뺏지 않는 패널 창(type panel·focusable false)이라 쓰던 앱의 입력이 끊기지 않고, 전체 화면 앱 위에도 뜬다(메뉴 막대·Dock이 숨은 때).
   새 알림이 오면 내용만 바꾼다(쌓지 않는다: 나머지는 메뉴 막대 목록에). 창은 처음 띄울 때 만들고 숨겨 둔다 */
let bubble = null, bubbleCur = null, bubbleT = 0, bubbleHover = false;
const BW = 320, BH = 132;
function bubbleWin() {
  if (bubble && !bubble.isDestroyed()) return bubble;
  bubble = new BrowserWindow({
    width: BW, height: BH, show: false, frame: false, transparent: true, hasShadow: false, resizable: false, movable: false,
    minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, focusable: false, acceptFirstMouse: true, type: 'panel', alwaysOnTop: true,
    webPreferences: { preload: path.join(__dirname, 'bubble', 'bubble-preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  bubble.setAlwaysOnTop(true, 'pop-up-menu');
  bubble.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  bubble.loadFile(path.join(__dirname, 'bubble', 'bubble.html'));
  bubble.on('closed', () => { bubble = null; bubbleCur = null; });
  return bubble;
}
function bubbleShow(d) {
  if (!tray || !d || BrowserWindow.getFocusedWindow()) return; // Garden(미리보기 창 포함)을 보고 있으면 독의 섬이 알린다
  // 메뉴 막대가 꽉 차면 macOS가 아이콘을 화면 밖에 숨긴다(bounds가 어느 화면에도 없다, 2026-11-16 이 맥에서 x -3217로 확인).
  // 그럴 땐 지금 쓰는 화면(마우스가 있는 곳)의 왼쪽 위에 꼬리 없이(오른쪽 위는 macOS 알림 배너 자리라 겹친다, 같은 날 사용자 결정)
  const b = tray.getBounds(), cx = b.x + b.width / 2, cy = b.y + b.height / 2;
  const seen = b.width > 0 && b.height > 0 && screen.getAllDisplays().some(({ bounds: r }) => cx >= r.x && cx < r.x + r.width && cy >= r.y && cy < r.y + r.height);
  const disp = screen.getDisplayNearestPoint(seen ? { x: Math.round(cx), y: Math.round(cy) } : screen.getCursorScreenPoint()), r = disp.bounds;
  const x = Math.round(seen ? Math.min(Math.max(cx - BW / 2, r.x + 4), r.x + r.width - BW - 4) : r.x + 6);
  const y = Math.round(seen ? b.y + b.height : disp.workArea.y);
  const w = bubbleWin();
  w.setBounds({ x, y, width: BW, height: BH });
  bubbleCur = d;
  bubbleHover = false;
  const send = () => { if (bubbleCur !== d || w.isDestroyed()) return; w.webContents.send('bubble-show', { ...d, ax: seen ? Math.round(cx - x - 14) : null }); w.showInactive(); };
  if (w.webContents.isLoading()) w.webContents.once('did-finish-load', send); else send();
  bubbleTimer();
}
function bubbleTimer(ms) {
  clearTimeout(bubbleT);
  if (!bubbleHover && bubbleCur) bubbleT = setTimeout(bubbleHide, ms ?? (bubbleCur.kind === 'wait' ? 8000 : 4000));
}
function bubbleHide() {
  clearTimeout(bubbleT);
  if (!bubbleCur || !bubble || bubble.isDestroyed()) return;
  bubbleCur = null;
  bubbleHover = false;
  bubble.webContents.send('bubble-hide'); // 아이콘 쪽으로 접힌 뒤 숨긴다
  setTimeout(() => { if (!bubbleCur && bubble && !bubble.isDestroyed()) bubble.hide(); }, 260);
}
ipcMain.on('bubble:show', (_e, d) => bubbleShow(d));
ipcMain.on('bubble:go', () => {
  const d = bubbleCur;
  bubbleHide();
  if (d?.phone) { trayGo(); send('remote:pair'); return; } // 새 기기 허락: Garden을 앞으로 가져와 아이폰 연결 패널을 연다
  if (d) trayGo(d.id, d.kind);
});
ipcMain.on('bubble:close', () => bubbleHide());
ipcMain.on('bubble:hover', (_e, on) => { bubbleHover = on; if (on) clearTimeout(bubbleT); else bubbleTimer(2500); });
ipcMain.handle('claude:status', () => {
  const dir = path.join(os.homedir(), '.claude', 'sessions');
  const skip = new Set([...helperPids, ...[...chats.values()].map((p) => p.pid)]);
  let list = [];
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!/^\d+\.json$/.test(f)) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (j.pid && j.cwd && !skip.has(j.pid) && alive(j.pid)) list.push(j);
      } catch {}
    }
  } catch { return []; }
  if (!list.length) return [];
  // 어느 Garden 터미널의 자손인지
  const owner = new Map();
  try {
    const up = new Map(execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number)));
    const ptyOf = new Map([...ptys].map(([id, p]) => [p.pid, id]));
    for (const j of list) for (let x = j.pid, n = 0; x > 1 && n < 30; x = up.get(x), n++) if (ptyOf.has(x)) { owner.set(j.pid, ptyOf.get(x)); break; }
  } catch {}
  return list.map((j) => ({
    pid: j.pid, sessionId: j.sessionId, cwd: j.cwd, status: j.status || 'idle', waitingFor: j.waitingFor,
    // 이름: /rename·claude agents 세션 이름(자동으로 붙은 'derived'는 폴더 이름이라 뺀다). bg = claude agents가 띄운 세션(데몬 아래라 터미널의 자손이 아니다)
    since: j.statusUpdatedAt || j.startedAt, name: j.nameSource === 'derived' ? undefined : j.name, termId: owner.get(j.pid), bg: j.kind === 'bg',
  }));
});
// 답 속 그림의 경로가 틀렸을 때(예: 문서 초안이라 나중 자리 기준 'assets/x.svg'로 적고 실제 파일은 /tmp에 만든 경우) 같은 이름의 실제 파일을 찾는다:
// 1) 그 대화 기록에 나온 절대 경로 중 있는 것(나중 것 우선) 2) 시스템 폴더 안(깊이 6, node_modules·.git 제외)
// 채팅을 다시 그릴 때마다 불리므로 결과를 1분 기억하고, 기록은 이름을 indexOf로 찾아 앞쪽만 본다
// (전에는 기록 전체에 정규식을 돌려 18MB 기록에서 20초 동안 메인 프로세스가 멈췄다: 앱 전체 먹통, 2026-10-31)
const IMG_DELIM = new Set(['"', "'", '\n', '<', '>', '|', '*', '\\']);
const imgFound = new Map(); // 키 → { at, p: Promise<경로|null> }
function pathsInLog(text, name) {
  const out = [], word = /[\w.-]/;
  for (let i = text.indexOf('/' + name); i >= 0; i = text.indexOf('/' + name, i + 1)) {
    if (word.test(text[i + 1 + name.length] || '')) continue;
    let j = i;
    while (j > 0 && i - j < 1024 && !IMG_DELIM.has(text[j - 1])) j--;
    out.push(text.slice(j, i + 1 + name.length));
  }
  return out;
}
async function findImage(sessionId, cwd, name) {
  const ok = (p) => fs.promises.stat(p).then((x) => x.isFile(), () => false);
  const file = sessionFile(sessionId);
  if (file) {
    try {
      const hits = pathsInLog(await fs.promises.readFile(file, 'utf8'), name);
      for (const h of [...new Set(hits)].reverse()) for (let i = h.indexOf('/'); i >= 0; i = h.indexOf('/', i + 1)) if (await ok(h.slice(i))) return path.normalize(h.slice(i));
    } catch {}
  }
  if (!cwd) return null;
  const queue = [[cwd, 0]];
  for (let seen = 0; queue.length && seen < 4000; seen++) {
    const [dir, depth] = queue.shift();
    let list = [];
    try { list = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const d of list) {
      if (d.isFile() && d.name === name) return path.join(dir, d.name);
      if (d.isDirectory() && depth < 6 && !['node_modules', '.git'].includes(d.name) && !d.name.startsWith('.')) queue.push([path.join(dir, d.name), depth + 1]);
    }
  }
  return null;
}
ipcMain.handle('chat:findImage', (_e, sessionId, cwd, want) => {
  const name = path.basename(String(want || ''));
  if (!name || name === '.' || name === '..') return null;
  const key = [sessionId, cwd, name].join('\n'), c = imgFound.get(key);
  if (c && Date.now() - c.at < 60000) return c.p;
  const p = findImage(sessionId, cwd, name);
  imgFound.set(key, { at: Date.now(), p });
  return p;
});
// 작업 로그: 그 시스템 폴더(하위 폴더 포함)의 대화 기록을 세션별 "요청 → 마지막 답"으로 (claude-log.js)
ipcMain.handle('claude:log', (_e, cwds, since = 0, limit = 10) => readLog(cwds, since, limit));
/* 할 일(tasks.js): 시스템의 docs/TODO.md 표 + 요청마다 어느 할 일인지(Haiku로 고름). 고르는 claude는 보조 실행이라 Claude 현황에서 뺀다 */
let tasks = null;
const tasksOf = () => (tasks ||= createTasks({ dir: path.join(app.getPath('userData'), 'tasks'), env: shellEnv, track: (p) => { helperPids.add(p.pid); p.on('exit', () => helperPids.delete(p.pid)); } }));
ipcMain.handle('tasks:get', (_e, id) => { const s = systemOf(id); return s?.exists ? tasksOf().get(s.cwd) : null; });
ipcMain.handle('tasks:organize', (_e, id) => { const s = systemOf(id); return s?.exists ? tasksOf().organize(s.cwd, s.name) : null; });
ipcMain.handle('tasks:set', (_e, id, name, state) => { const s = systemOf(id); return s?.exists ? tasksOf().setState(s.cwd, name, state).catch(() => false) : false; });
// Garden 규칙 연결: 시스템 폴더에 .garden/GARDEN.md 사본을 두고 CLAUDE.md에 @.garden/GARDEN.md 한 줄 (기존 시스템은 사용자가 고를 때만)
ipcMain.handle('garden:link', (_e, id) => { const s = systemOf(id); if (!s?.exists) return false; try { gardenLink(s.cwd); return true; } catch { return false; } });
// 쉬는 중인 claude를 끈다: ⌃C 두 번(입력 중인 글이 있으면 첫 번째가 지운다). 대화는 기록 파일에 남는다
ipcMain.handle('pty:exitClaude', async (_e, id, pid) => {
  const p = ptys.get(id);
  if (!p || !pid) return false;
  for (let round = 0; round < 3 && alive(pid); round++) {
    p.write('\x03');
    await new Promise((r) => setTimeout(r, 150));
    p.write('\x03');
    for (let i = 0; i < 15 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  }
  return !alive(pid);
});
ipcMain.handle('pty:fg', (_e, id) => { try { return ptys.get(id)?.process || null; } catch { return null; } });
ipcMain.on('pty:resize', (_e, id, cols, rows) => {
  if (cols > 0 && rows > 0) ptys.get(id)?.resize(cols, rows);
});
ipcMain.on('pty:kill', (_e, id) => {
  const p = ptys.get(id);
  if (!p) return;
  ptys.delete(id);
  p.kill();
});

/* ---------- 채팅 모드 (실험): claude headless를 stream-json으로 주고받는다 ---------- */

// 대화마다 프로세스 하나를 띄워 두고 메시지를 한 줄씩 보낸다. 끊긴 뒤에는 session id로 이어간다
// 키 = '<시스템 id>~c<번호>'(화면이 대화마다 붙인다). 2026-11-14 사용자 요청: 답하는 중에 다른 대화로 넘어가면 하던 일이 끊겼다(시스템마다 프로세스가 하나라서)
// 모드(권한)·모델·노력은 채팅 하단에서 고른다(opts). 바꾸면 프로세스를 내렸다가 다음 메시지에 새 옵션 + --resume으로 이어간다
// 허용 목록에 없는 도구는 --permission-prompt-tool stdio로 control_request(can_use_tool)가 오고, 화면의 허용·거부 카드가 control_response로 답한다
const CHAT_PERMS = ['auto', 'manual', 'acceptEdits', 'plan', 'bypassPermissions'];
const CHAT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const sysOfKey = (key) => String(key).replace(/~c\d+$/, '');
function chatProc(key, sessionId, opts = {}) {
  if (chats.has(key)) return chats.get(key);
  const id = sysOfKey(key);
  const perm = CHAT_PERMS.includes(opts.perm) ? opts.perm : 'acceptEdits';
  // --replay-user-messages: 답하는 중에 보낸 메시지가 실제로 전달될 때(다음 틈) 다시 알려 준다 → 화면의 '대기 중'을 푼다
  let args = `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --replay-user-messages --permission-mode ${perm} --permission-prompt-tool stdio`;
  if (/^[\w.-]{1,40}$/.test(opts.model || '')) args += ` --model ${opts.model}`;
  if (CHAT_EFFORTS.includes(opts.effort)) args += ` --effort ${opts.effort}`;
  const resume = /^[0-9a-f-]{36}$/.test(sessionId || '') ? ` --resume ${sessionId}` : '';
  const p = spawn('/bin/zsh', ['-l', '-c', 'exec ' + args + resume], { cwd: cwdOf(id), env: gardenEnv(shellEnv(), id) });
  let buf = '', err = '';
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o.type === 'stream_event') {
        // 글자 단위 조각만 넘긴다 (나머지는 완성된 assistant 메시지로 다시 온다)
        const d = o.event?.delta;
        if (o.event?.type === 'content_block_delta' && d?.type === 'text_delta') send('chat:event', key, { type: 'delta', text: d.text });
        continue;
      }
      send('chat:event', key, o);
      // 이 앱이 본 기록 파일 시각 (기록은 결과 뒤에 조금 늦게 써질 수 있어 잠시 뒤에 잰다)
      if (o.type === 'result' && o.session_id) setTimeout(() => markSeen(key, o.session_id), 1000);
      if (o.type === 'result') chatBusy.delete(key);
    }
  });
  p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  p.stdin.on('error', () => {}); // 이미 끝난 프로세스에 쓰면 EPIPE
  p.on('exit', (code) => {
    const current = chats.get(key) === p; // 화면에서 끈 것(중지·바로 보내기)은 이미 새 프로세스로 넘어갔을 수 있다
    if (current) { chats.delete(key); chatBusy.delete(key); }
    send('chat:exit', key, code, err.trim(), current);
  });
  p.on('error', (e) => send('chat:exit', key, -1, e.message));
  chats.set(key, p);
  return p;
}
// content: 글자만이면 문자열, 이미지가 있으면 [{type:'image',…}, {type:'text',…}]
const chatBusy = new Set(); // 답하는 중인 채팅 키 (보낸 뒤 result 전까지)
ipcMain.on('chat:send', (_e, key, content, sessionId, opts) => {
  chatBusy.add(key);
  chatProc(key, sessionId, opts || {}).stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
});

// 저장된 대화 다시 보기: claude가 남긴 ~/.claude/projects/<폴더>/<세션id>.jsonl을 말풍선용으로 줄인다
const stripTags = (s) => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
function sessionFile(sessionId) {
  if (!/^[0-9a-f-]{36}$/.test(sessionId || '')) return null;
  const base = path.join(os.homedir(), '.claude', 'projects');
  try {
    for (const d of fs.readdirSync(base)) {
      const f = path.join(base, d, sessionId + '.jsonl');
      if (fs.existsSync(f)) return f;
    }
  } catch {}
  return null;
}
// Claude Code는 마지막 대화 후 cleanupPeriodDays(기본 30일)가 지난 기록을 지운다.
// 목록에는 기록이 남은 대화만, 남은 날짜와 함께 돌려준다
function cleanupDays() {
  try {
    const n = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8')).cleanupPeriodDays;
    if (Number.isFinite(n) && n > 0) return n;
  } catch {}
  return 30;
}
// 대화 이름 바꾸기: Claude Code의 /rename과 같은 줄을 기록 끝에 붙인다 → 터미널 claude --resume 목록·작업 로그에도 같은 이름
ipcMain.handle('chat:rename', async (_e, sessionId, title) => {
  const f = sessionFile(sessionId), t = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (!f || !t) return false;
  try { await fs.promises.appendFile(f, JSON.stringify({ type: 'custom-title', customTitle: t, sessionId }) + '\n'); return true; } catch { return false; }
});
ipcMain.handle('chat:exists', (_e, ids) => {
  const days = cleanupDays();
  return (ids || []).flatMap((id) => {
    const f = sessionFile(id);
    if (!f) return [];
    const mtime = fs.statSync(f).mtimeMs;
    return [{ id, mtime, left: Math.max(0, Math.ceil((mtime + days * 86400000 - Date.now()) / 86400000)) }];
  });
});
ipcMain.handle('chat:history', (_e, sessionId) => {
  const file = sessionFile(sessionId);
  if (!file) return null;
  const out = [];
  let lastModel = null, ctx = 0; // ctx: 마지막 답 때 컨텍스트에 든 토큰
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.isMeta || o.isSidechain || o.isCompactSummary || o.isVisibleInTranscriptOnly) continue;
    // /usage 같은 기본 명령의 결과, /compact의 경계
    if (o.type === 'system') {
      if (o.subtype === 'compact_boundary') out.push({ role: 'note', text: '대화를 요약했습니다' });
      const m = o.subtype === 'local_command' && String(o.content || '').match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
      if (m && m[1].trim()) out.push({ role: 'out', text: m[1].trim() });
      continue;
    }
    if (o.type !== 'user' && o.type !== 'assistant') continue;
    const content = o.message?.content;
    if (typeof content === 'string') {
      const stdout = content.match(/^<local-command-stdout>([\s\S]*?)<\/local-command-stdout>$/);
      if (stdout) { if (stdout[1].trim() && stdout[1].trim() !== 'Compacted') out.push({ role: 'out', text: stdout[1].trim() }); continue; }
      const cmd = content.match(/<command-name>(\/[^<]+)<\/command-name>/);
      const args = content.match(/<command-args>([^<]*)<\/command-args>/);
      const text = cmd ? `${cmd[1]} ${args ? args[1] : ''}`.trim() : stripTags(content);
      if (!text || text.startsWith('<')) continue;
      // 기록에는 /compact 명령이 요약 경계 뒤에 적히므로 앞으로 옮긴다
      if (text === '/compact' && out.at(-1)?.role === 'note') out.splice(out.length - 1, 0, { role: 'user', text, images: [] });
      else out.push({ role: 'user', text, images: [] });
      continue;
    }
    if (!Array.isArray(content)) continue;
    if (o.type === 'user') {
      // 글 조각은 이미지 사이사이에 오므로 줄바꿈 없이 그대로 잇는다 ("이거 [Image #1]" + " 처럼")
      const text = content.filter((b) => b.type === 'text').map((b) => stripTags(b.text)).join('').trim();
      const images = content.filter((b) => b.type === 'image' && b.source?.data).map((b) => `data:${b.source.media_type};base64,${b.source.data}`);
      if (text || images.length) out.push({ role: 'user', text, images });
      for (const b of content) {
        if (b.type !== 'tool_result') continue;
        const r = Array.isArray(b.content) ? b.content.map((x) => x.text || '').join('\n') : String(b.content ?? '');
        const images = Array.isArray(b.content) ? b.content.filter((x) => x.type === 'image' && x.source?.data).map((x) => `data:${x.source.media_type};base64,${x.source.data}`) : [];
        out.push({ role: 'result', id: b.tool_use_id, out: r.slice(0, 4000), err: !!b.is_error, images });
      }
    } else {
      if (o.message?.model && o.message.model !== '<synthetic>') {
        lastModel = o.message.model;
        const u = o.message.usage;
        if (u) ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      }
      for (const b of content) {
        if (b.type === 'text' && b.text.trim()) out.push({ role: 'ai', text: b.text });
        else if (b.type === 'tool_use') out.push({ role: 'tool', id: b.id, name: b.name, input: b.input });
      }
    }
  }
  const res = out.slice(-400);
  if (ctx) res.push({ role: 'ctx', tokens: ctx });
  if (lastModel) res.push({ role: 'model', model: lastModel }); // 채팅 하단에 이 대화의 모델을 보여준다
  return res;
});

// @ 자동완성용 파일 목록 (폴더는 끝에 /)
const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '_trash', '.DS_Store']);
ipcMain.handle('chat:files', (_e, id) => {
  const root = cwdOf(id), out = [];
  const walk = (rel, depth) => {
    if (out.length >= 4000 || depth > 6) return;
    let ents;
    try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (SKIP_DIRS.has(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { out.push(r + '/'); walk(r, depth + 1); } else out.push(r);
      if (out.length >= 4000) return;
    }
  };
  walk('', 0);
  return out;
});

// / 자동완성용: 프로젝트·사용자 .claude의 스킬과 명령 (claude의 init 목록은 첫 메시지 뒤에야 오므로)
function descOf(file) {
  try {
    const m = fs.readFileSync(file, 'utf8').slice(0, 3000).match(/^description:\s*(.+)$/m);
    return m ? m[1].replace(/^["']|["']$/g, '').trim() : '';
  } catch { return ''; }
}
ipcMain.handle('chat:commands', (_e, id) => {
  const out = [];
  const add = (name, desc) => { if (!out.some((c) => c.name === name)) out.push({ name, desc }); };
  for (const base of [path.join(cwdOf(id), '.claude'), path.join(os.homedir(), '.claude')]) {
    try {
      for (const d of fs.readdirSync(path.join(base, 'skills'))) {
        const f = path.join(base, 'skills', d, 'SKILL.md');
        if (fs.existsSync(f)) add(d, descOf(f));
      }
    } catch {}
    try {
      for (const f of fs.readdirSync(path.join(base, 'commands'))) if (f.endsWith('.md')) add(f.slice(0, -3), descOf(path.join(base, 'commands', f)));
    } catch {}
  }
  return out;
});
ipcMain.on('chat:reply', (_e, key, requestId, allow, input, message) => {
  const response = allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: message || '사용자가 거부했습니다' };
  chats.get(key)?.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } }) + '\n');
});
// 대화 완전히 지우기: 기록 파일(과 같은 이름의 하위 폴더)을 휴지통으로. 되살릴 수 있게 바로 지우지 않는다
ipcMain.handle('chat:trash', async (_e, sid) => {
  const f = sessionFile(sid);
  if (!f) return false;
  await shell.trashItem(f);
  const dir = f.replace(/\.jsonl$/, '');
  if (fs.existsSync(dir)) await shell.trashItem(dir).catch(() => {});
  return true;
});
// 같은 대화를 터미널 등 다른 곳에서 이어갔는지: 기록 파일이 이 앱이 마지막으로 본 뒤에 바뀌었으면
// 띄워 둔 claude(예전 기억 그대로)를 내리고 true. 다음 메시지는 --resume으로 최신 기록부터 잇는다
const chatSeen = new Map(); // 대화 키 → 기록 파일 수정 시각
const mtimeOf = (sid) => { try { const f = sessionFile(sid); return f ? fs.statSync(f).mtimeMs : 0; } catch { return 0; } };
const markSeen = (key, sid) => { const m = mtimeOf(sid); if (m) chatSeen.set(key, m); };
ipcMain.on('chat:seen', (_e, key, sid) => markSeen(key, sid));
ipcMain.handle('chat:stale', (_e, key, sid) => {
  const m = mtimeOf(sid), seen = chatSeen.get(key);
  if (!m || seen == null || m <= seen + 2000) return false;
  chatSeen.set(key, m);
  const p = chats.get(key);
  if (p) { chats.delete(key); chatBusy.delete(key); p.kill(); }
  return true;
});
// 사용량 한도: 대화와 따로 /usage를 실행해 원문을 돌려준다 (모델 호출 없음, 기록 안 남김)
ipcMain.handle('chat:usage', () => new Promise((resolve) => {
  const p = spawn('/bin/zsh', ['-l', '-c', 'exec claude -p --no-session-persistence --output-format json /usage'], { cwd: os.homedir(), env: shellEnv() });
  helperPids.add(p.pid); p.on('exit', () => helperPids.delete(p.pid));
  let out = '';
  const timer = setTimeout(() => p.kill(), 30000);
  p.stdout.on('data', (d) => { out += d; });
  p.on('error', () => resolve(null));
  p.on('exit', () => {
    clearTimeout(timer);
    try { resolve(String(JSON.parse(out).result || '')); } catch { resolve(null); }
  });
}));
// 컨텍스트 구성: 대화를 갈래로 열어(--fork-session) /context만 실행한다. 기록을 남기지 않아 원래 대화는 그대로 (모델 호출 없음, 약 6초)
ipcMain.handle('chat:context', (_e, id, sessionId, model) => new Promise((resolve) => {
  if (!/^[0-9a-f-]{36}$/.test(sessionId || '')) return resolve(null);
  const m = /^[\w.-]{1,40}$/.test(model || '') ? ` --model ${model}` : '';
  const p = spawn('/bin/zsh', ['-l', '-c', `exec claude -p --resume ${sessionId} --fork-session --no-session-persistence --output-format json${m} /context`], { cwd: cwdOf(id), env: shellEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
  helperPids.add(p.pid); p.on('exit', () => helperPids.delete(p.pid));
  let out = '';
  const timer = setTimeout(() => p.kill(), 30000);
  p.stdout.on('data', (d) => { out += d; });
  p.on('error', () => resolve(null));
  p.on('exit', () => {
    clearTimeout(timer);
    try { resolve(String(JSON.parse(out).result || '')); } catch { resolve(null); }
  });
}));
ipcMain.on('chat:stop', (_e, key) => {
  const p = chats.get(key);
  if (!p) return;
  chats.delete(key);
  chatBusy.delete(key);
  p.kill();
});

/* ---------- 연 파일 감시 ---------- */

// 감시 대상: HTML은 연 파일 하나, 서버형은 public/ 아래 (숨김·node_modules 제외), public/이 없으면 화면 파일 하나
function watchTarget(s) {
  if (s.kind === 'html' && s.file) {
    const name = path.basename(s.file).normalize('NFC');
    return { dir: path.dirname(s.file), recursive: false, match: (n) => n === name };
  }
  if (s.kind === 'server') {
    const dir = path.join(s.cwd, 'public');
    if (!fs.existsSync(dir)) {
      // public/이 없으면 화면 파일 하나(아이콘·이름을 읽는 그 파일, 예: cashflow의 dashboard.html)
      const face = settings.faceHtml(s);
      if (!face) return null;
      const name = path.basename(face).normalize('NFC');
      return { dir: path.dirname(face), recursive: false, match: (n) => n === name };
    }
    // public/dev/는 한 번 쓰는 점검·비교 페이지 자리라 바뀌어도 화면을 새로고침하지 않는다(2026-11-13, job-manager에 6개가 쌓였다)
    return { dir, recursive: true, match: (n) => { const p = n.split(path.sep); return p[0] !== 'dev' && !p.some((x) => x.startsWith('.') || x === 'node_modules'); } };
  }
  return null;
}

// 원자적 저장(임시 파일 → rename)에도 끊기지 않도록 폴더를 보고 파일명으로 거른다.
// OneDrive 동기화 이벤트가 섞이므로 debounce 후 mtime이 실제로 바뀐 파일만 알린다.
function startWatch(id) {
  stopWatch(id);
  const s = systemOf(id);
  const t = s && watchTarget(s);
  if (!t) return;
  const mtimeOf = (rel) => { try { return fs.statSync(path.join(t.dir, rel)).mtimeMs; } catch { return 0; } };
  const mtimes = new Map();
  const walk = (rel, depth) => {
    let list = [];
    try { list = fs.readdirSync(path.join(t.dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const r = rel ? path.join(rel, e.name) : e.name;
      if (!t.match(r.normalize('NFC'))) continue;
      if (e.isFile()) mtimes.set(r.normalize('NFC'), mtimeOf(r));
      else if (e.isDirectory() && t.recursive && depth < 5) walk(r, depth + 1);
    }
  };
  walk('', 0);
  const entry = { watcher: null, timer: null, pending: new Set() };
  try {
    entry.watcher = fs.watch(t.dir, { recursive: t.recursive }, (_ev, filename) => {
      if (!filename) return;
      const name = filename.normalize('NFC');
      if (!t.match(name)) return;
      entry.pending.add(name);
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        const changed = [...entry.pending].filter((n) => {
          const m = mtimeOf(n), old = mtimes.get(n);
          if (m) mtimes.set(n, m); else mtimes.delete(n);
          return m ? m !== old : old !== undefined; // 새로 생김·수정·삭제
        });
        entry.pending.clear();
        if (changed.length) send('file:changed', id, path.basename(changed[0]) + (changed.length > 1 ? ` 외 ${changed.length - 1}개` : ''));
      }, 400);
    });
    entry.watcher.on('error', () => stopWatch(id));
  } catch (err) {
    console.error('watch 실패:', t.dir, err.message);
    return;
  }
  watchers.set(id, entry);
}

/* ---------- 서버형: Garden이 직접 띄우는 서버 · .server.json · 고정 URL ---------- */

/* Garden이 직접 띄우는 서버(managed, 2026-11-04 사용자 결정: 시스템 쪽 규칙을 'server.js는 PORT에서 듣는다' 하나로).
   고정 URL이 없고 폴더에 server.js가 있으면 Garden 안의 Node(ELECTRON_RUN_AS_NODE)로 PORT=시스템마다 고정한 포트, IDLE_MINUTES=0을 주고
   자식 프로세스로 띄운다. 사는 사람 맥에 Node가 없어도 되고, start·stop 스크립트·.server.json·ping이 필요 없다.
   Garden이 비정상 종료돼도 남지 않게 stdin을 물려 두고, 끊기면(EOF) 서버 스스로 SIGTERM으로 정리하며 꺼지게 한다.
   이미 켜져 있는 서버(예전 방식·SwiftBar·터미널에서 직접)는 .server.json이 살아 있으면 그대로 쓰고, 끌 때는 그 pid를 끈다 */
const owned = new Map(); // 시스템 id → { proc, port, out }

// .server.json({pid, port}): 서버가 켜질 때 쓰고 꺼질 때 지운다. 비정상 종료로 남은 파일은 pid로 거른다
function serverJson(s) {
  try {
    const { pid, port } = JSON.parse(fs.readFileSync(path.join(s.cwd, '.server.json'), 'utf8'));
    if (!port || (pid && !alive(pid))) return null;
    return { pid, port };
  } catch {
    return null;
  }
}

// 켜져 있으면 URL을, 아니면 null
function serverUrl(s) {
  if (s.fixedUrl) return s.fixedUrl;
  const o = owned.get(s.id);
  if (o && o.proc.exitCode === null && !o.proc.killed) return `http://localhost:${o.port}/`;
  const j = serverJson(s);
  return j ? `http://localhost:${j.port}/` : null;
}

// 포트에 TCP 연결만 해 본다 (페이지를 받아오지 않음)
function probe(url) {
  const { hostname, port, protocol } = new URL(url);
  return new Promise((resolve) => {
    const sock = net.connect({ host: hostname, port: Number(port) || (protocol === 'https:' ? 443 : 80) });
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(1500, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

// 시스템마다 포트를 고정한다(2026-11-10): 켤 때마다 빈 포트를 잡으면 주소(origin)가 바뀌어 그 화면의 localStorage가 사실상 초기화됐다.
// 다른 시스템이 쓰던 포트를 받아 그 값을 읽는 일도 없게, 임시 포트 범위(49152~) 밖에서 시스템마다 하나씩 나눠 주고 기기별로 기억한다
const PORT_FIRST = 47100, PORT_LAST = 48999;
const portsFile = () => path.join(app.getPath('userData'), 'system-ports.json');
let systemPorts = null;
function portMap() {
  if (!systemPorts) {
    try { systemPorts = JSON.parse(fs.readFileSync(portsFile(), 'utf8')); } catch { systemPorts = {}; }
  }
  return systemPorts;
}
function isFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}
async function portFor(id) {
  const map = portMap();
  if (map[id]) {
    for (let i = 0; i < 5; i++) { // 방금 끈 서버가 아직 놓지 않았을 수 있다
      if (await isFree(map[id])) return map[id];
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  const taken = new Set(Object.entries(map).filter(([k]) => k !== id).map(([, v]) => v));
  for (let p = PORT_FIRST; p <= PORT_LAST; p++) {
    if (taken.has(p)) continue;
    map[id] = p; // 기다리기 전에 잡아 둔다: 동시에 켜지는 다른 시스템이 같은 포트를 고르지 않게
    taken.add(p);
    if (!(await isFree(p))) continue;
    try { fs.writeFileSync(portsFile(), JSON.stringify(map, null, 2) + '\n'); } catch {}
    return p;
  }
  delete map[id];
  return freePort();
}

async function startManaged(s) {
  if (serverUrl(s)) return { ok: true };
  const file = path.join(s.cwd, 'server.js');
  const port = await portFor(s.id);
  // argv[1]을 server.js로: '직접 실행했을 때만 listen' 같은 검사가 통하게. import()는 ESM·CommonJS 모두 된다
  const boot = `process.argv[1] = ${JSON.stringify(file)};
process.stdin.on('end', () => process.kill(process.pid, 'SIGTERM'));
process.stdin.on('error', () => {});
process.stdin.resume();
import(${JSON.stringify(pathToFileURL(file).href)}).catch((e) => { console.error(e); process.exit(1); });`;
  const env = { ...shellEnv(), ELECTRON_RUN_AS_NODE: '1', PORT: String(port), IDLE_MINUTES: '0' };
  const proc = spawn(process.execPath, ['-e', boot], { cwd: s.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const o = { proc, port, out: '' };
  owned.set(s.id, o);
  const keep = (d) => { o.out = (o.out + d).slice(-1500); };
  proc.stdout.on('data', keep);
  proc.stderr.on('data', keep);
  proc.on('error', (e) => keep(e.message));
  proc.on('exit', () => { if (owned.get(s.id) === o) owned.delete(s.id); });
  const url = `http://localhost:${port}/`;
  for (let i = 0; i < 75; i++) { // 15초
    if (proc.exitCode !== null || proc.signalCode) return { ok: false, out: o.out.trim() || '서버가 바로 꺼졌어요' };
    if (await probe(url)) return { ok: true };
    await new Promise((r) => setTimeout(r, 200));
  }
  proc.kill('SIGTERM');
  return { ok: false, out: o.out.trim() || '15초 안에 열리지 않았어요' };
}

// SIGTERM → 기다렸다가 안 꺼지면 SIGKILL
function killWait(pid, proc, ms) {
  return new Promise((resolve) => {
    if (proc ? proc.exitCode !== null || proc.signalCode : !alive(pid)) return resolve();
    try { process.kill(pid, 'SIGTERM'); } catch { return resolve(); }
    const t0 = Date.now();
    const tick = setInterval(() => {
      const gone = proc ? proc.exitCode !== null || proc.signalCode : !alive(pid);
      if (gone || Date.now() - t0 > ms) {
        clearInterval(tick);
        if (!gone) try { process.kill(pid, 'SIGKILL'); } catch {}
        resolve();
      }
    }, 100);
  });
}

async function stopManaged(s, ms) {
  const o = owned.get(s.id);
  if (o) { owned.delete(s.id); await killWait(o.proc.pid, o.proc, ms); }
  const j = serverJson(s); // 예전 방식·직접 켠 서버
  if (j?.pid) await killWait(j.pid, null, ms);
  return { ok: true };
}

// 그 밖의 서버형: settings.json의 start/stop 명령(각 프로젝트의 bin/*.sh 등)을 그 폴더에서 zsh -l로 실행한다
function runIn(cwd, cmd, timeout) {
  return new Promise((resolve) => {
    const p = spawn('/bin/zsh', ['-l', '-c', cmd], { cwd, env: shellEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out = (out + d).slice(-1500); });
    p.stderr.on('data', (d) => { out = (out + d).slice(-1500); });
    const timer = setTimeout(() => p.kill(), timeout);
    p.on('exit', (code) => { clearTimeout(timer); resolve({ ok: code === 0, out: out.trim() }); });
    p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, out: e.message }); });
  });
}

const starting = new Map(); // 탭 id → 진행 중인 start (여러 번 불려도 한 번만)
function startServer(id) {
  const s = systemOf(id);
  if (!s?.managed && !s?.start) return Promise.resolve({ ok: false, out: 'settings.json에 start 명령이 없습니다' });
  if (!starting.has(id)) starting.set(id, (s.managed ? startManaged(s) : runIn(s.cwd, s.start, 60000)).finally(() => starting.delete(id)));
  return starting.get(id);
}
ipcMain.handle('server:start', (_e, id) => { phoneHold.delete(id); return startServer(id); });

function stopServer(s) {
  if (s.managed) return stopManaged(s, 5000);
  if (!s.stop) return { ok: false };
  return runIn(s.cwd, s.stop, 8000);
}
// 전체 보기에서 끄기(⌘⌫): 그 서버만 끈다. 아이폰에서 보는 중이면 폰이 10분 쉴 때까지 둔다(아래 '아이폰 연결')
ipcMain.handle('server:stop', async (_e, id) => {
  const s = systemOf(id);
  if (!s?.exists) return { ok: false };
  if (rDoorUp && door?.inUse(id, PHONE_IDLE)) { phoneHold.add(id); return { ok: true, held: true }; }
  return stopServer(s);
});
// 앱을 끌 때 켜져 있는 서버를 모두 끈다 (SwiftBar 대신 앱이 관리, 사용자 결정)
function stopServers() {
  const list = settings.systems().filter((s) => s.kind === 'server' && s.exists && (s.managed || s.stop));
  return Promise.all(list.map(async (s) => {
    if (s.managed) return stopManaged(s, 4000);
    if (!s.fixedUrl && !serverUrl(s)) return; // .server.json 없음 = 꺼져 있음
    await runIn(s.cwd, s.stop, 5000);
  }));
}

// light: 이미 화면이 떠 있으면 HTTP 요청 없이 pid만 본다 (고정 URL은 pid가 없어 항상 요청)
ipcMain.handle('server:status', async (_e, id, light) => {
  const s = systemOf(id);
  if (!s || s.kind !== 'server') return null;
  const url = serverUrl(s);
  if (url && light && !s.fixedUrl) return url;
  return url && (await probe(url)) ? url : null;
});

/* ---------- 아이폰 연결 (원격 접속 2단계, docs/remote-access.md) ----------
   상단 바 왼쪽 폰 아이콘의 패널에서 켜고 끈다. 켜면 맥 주인 확인(지문·워치·암호) 뒤 문(remote/door.js)을 127.0.0.1에 열고,
   Tailscale Serve가 첫 화면(443)과 시스템마다의 폰 포트를 문으로 넘기게 한다. 끄면 Serve에서 뺀다.
   폰 포트 = 맥에서 그 시스템이 쓰는 포트 번호(한 번 정하면 그대로: 폰의 localStorage도 주소마다라).
   폰이 보는 동안은 맥에서 화면을 꺼도 서버를 두고(phoneHold), 폰이 10분 쉬고 맥에서도 안 보면 끈다 */
const PHONE_IDLE = 10 * 60e3;
const phoneHold = new Set();
const rDir = () => path.join(app.getPath('userData'), 'remote');
const rCfgFile = () => path.join(rDir(), 'config.json');
let rCfg = { enabled: false, doorPort: 47099, phonePorts: {}, served: [] };
let door = null, rDoorUp = false, rBusy = false, rErr = '', rTs = { installed: false, running: false, host: null };
const rPairSeen = new Set();

function rSave() {
  fs.mkdirSync(rDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(rCfgFile(), JSON.stringify(rCfg, null, 2) + '\n', { mode: 0o600 });
}
const serverSystems = () => settings.systems().filter((s) => s.kind === 'server' && s.exists);
const phoneSystems = () => serverSystems().filter((s) => rCfg.phonePorts[s.id]).map((s) => ({ id: s.id, name: s.name, port: rCfg.phonePorts[s.id] }));
const ownerCheck = (reason) => remote.ownerCheck(reason, { helperDirs: [path.join(__dirname, 'remote', 'bin')], systemPreferences });

async function rPorts() {
  const used = new Set([443, rCfg.doorPort, ...Object.values(rCfg.phonePorts)]);
  let changed = false;
  for (const s of serverSystems()) {
    if (rCfg.phonePorts[s.id]) continue;
    let p = portMap()[s.id] || null;
    if (!p && s.fixedUrl) try { p = Number(new URL(s.fixedUrl).port) || null; } catch {}
    if (!p && s.managed) p = await portFor(s.id);
    if (!p || used.has(p)) continue;
    rCfg.phonePorts[s.id] = p;
    used.add(p);
    changed = true;
  }
  if (changed) rSave();
}

// 맥 안에서 그 서버를 보고 있나(대시보드·미리보기 창): 폰 때문에 켠 서버를 끄기 전에 본다
function macShows(port) {
  return webContents.getAllWebContents().some((wc) => { try { return new URL(wc.getURL()).port === String(port); } catch { return false; } });
}
// 문이 요청마다 부른다: 켜져 있으면 맥 포트를, 꺼져 있으면 켜고(폰 몫으로 표시) 맥 포트를
async function phoneEnsure(id) {
  const o = owned.get(id);
  if (o && o.proc.exitCode === null && !o.proc.killed) return o.port;
  const s = systemOf(id);
  if (!s || s.kind !== 'server' || !s.exists) return null;
  let url = serverUrl(s);
  if (!url) {
    const r = await startServer(id);
    if (!r.ok) return null;
    url = serverUrl(s);
    if (url) phoneHold.add(id);
  }
  try { return Number(new URL(url).port) || null; } catch { return null; }
}

function rDoor() {
  door ||= createDoor({
    dataDir: rDir(),
    host: () => rTs.host,
    systems: phoneSystems,
    ensure: phoneEnsure,
    onChange: (what, data) => { if (what === 'pairs') rPairs(data); rPush(); },
    touchIcon: path.join(__dirname, 'remote', 'touch-icon.png'),
  });
  return door;
}
// 새 등록 요청: 패널을 연다(사용자 결정: 맥 앞에서 '새 기기 등록'을 누른 5분 동안만 온다). Garden이 앞에 없으면 말풍선
function rPairs(list) {
  const fresh = list.filter((p) => !rPairSeen.has(p.id));
  for (const p of list) rPairSeen.add(p.id);
  if (!fresh.length) return;
  send('remote:pair');
  bubbleShow({ kind: 'wait', phone: true, name: '아이폰 연결', text: '새 기기 허락 기다림', since: Date.now(), detail: `${fresh[0].name} · ${fresh[0].code}` });
}

// 폰 주소 QR(SVG). 우리 주소로만 만든다(흰 바탕·검은 칸이라 다크에서도 읽힌다)
let rQr = { url: null, svg: null };
function qrSvg(url) {
  if (!url) return null;
  if (rQr.url !== url) {
    try { const q = qrcode(0, 'M'); q.addData(url); q.make(); rQr = { url, svg: q.createSvgTag({ cellSize: 2, margin: 2, scalable: true }) }; } catch { rQr = { url, svg: null }; }
  }
  return rQr.svg;
}
function rState() {
  const d = rDoor();
  const url = rTs.host ? `https://${rTs.host}` : null;
  return {
    enabled: rCfg.enabled, up: rDoorUp, busy: rBusy, err: rErr, ts: rTs, url, qr: qrSvg(url),
    pairUntil: d.pairing.until(), pairs: d.pairing.list(), devices: d.devices.list(), hidden: d.hidden.list(),
    systems: serverSystems().map((s) => s.id),
  };
}
const rPush = () => send('remote:changed', rState());

// 켜져 있어야 할 때: 문을 열고 Serve 설정을 맞춘다(확인은 켤 때 한 번 받았다. Garden을 다시 켤 때는 묻지 않는다)
// 켜기·맞추기는 한 번에 하나만(켤 때·패널을 열 때·1분마다·시스템이 바뀔 때가 겹칠 수 있다)
let rUpP = null;
const rUpOnce = () => (rUpP ||= rUp().finally(() => { rUpP = null; }));
async function rUp() {
  rTs = await remote.status();
  if (!rTs.installed) { rErr = 'Tailscale이 설치돼 있지 않아요'; return false; }
  if (!rTs.running || !rTs.host) { rErr = 'Tailscale이 꺼져 있어요. 메뉴 막대의 Tailscale에서 연결을 켜 주세요'; return false; }
  await rPorts();
  const d = rDoor();
  if (!rDoorUp) {
    try { rCfg.doorPort = await d.listen(rCfg.doorPort); } catch { rCfg.doorPort = await d.listen(0); }
    rDoorUp = true;
    rSave();
  }
  const want = [443, ...phoneSystems().map((s) => s.port)];
  const errs = await remote.reconcile(rTs.host, want, `http://127.0.0.1:${rCfg.doorPort}`, rCfg.served);
  rCfg.served = want;
  rSave();
  rErr = errs.length ? `Tailscale에 넣지 못한 포트가 있어요: ${errs.join(' · ')}` : '';
  return !errs.length;
}
async function rDown() {
  if (!rTs.host) rTs = await remote.status();
  const errs = rTs.host ? await remote.removeAll(rTs.host, rCfg.served) : [];
  rCfg.served = [];
  rDoor().pairing.close();
  if (rDoorUp) { await door.close(); rDoorUp = false; }
  rErr = errs.length ? `Tailscale에서 빼지 못한 포트가 있어요: ${errs.join(' · ')}` : '';
}
let rSyncT = 0;
function rSyncSoon() { // 시스템을 더하거나 빼면 Serve 포트도 맞춘다
  clearTimeout(rSyncT);
  rSyncT = setTimeout(() => { if (rCfg.enabled && rDoorUp && !rBusy) rUpOnce().then(rPush).catch(() => {}); }, 1500);
}

function remoteInit() {
  try { rCfg = { ...rCfg, ...JSON.parse(fs.readFileSync(rCfgFile(), 'utf8')) }; } catch {}
  rDoor();
  if (rCfg.enabled) rUpOnce().then(rPush).catch((e) => { rErr = e.message; });
  setInterval(() => {
    for (const id of [...phoneHold]) {
      const s = systemOf(id), port = owned.get(id)?.port;
      if (!s?.exists || (port && macShows(port))) { phoneHold.delete(id); continue; } // 맥에서 보고 있으면 맥 몫
      if (rDoorUp && door.inUse(id, PHONE_IDLE)) continue;
      phoneHold.delete(id);
      stopServer(s);
    }
    if (rCfg.enabled && !rBusy && (!rDoorUp || rErr)) rUpOnce().then(rPush).catch(() => {});
  }, 60e3);
}

ipcMain.handle('remote:state', async () => {
  if (!rBusy) {
    if (rCfg.enabled) await rUpOnce().catch((e) => { rErr = e.message; });
    else rTs = await remote.status();
  }
  return rState();
});
ipcMain.handle('remote:enable', async () => {
  if (rBusy) return rState();
  rBusy = true;
  rPush();
  try {
    rTs = await remote.status();
    if (!rTs.installed) rErr = 'Tailscale이 설치돼 있지 않아요';
    else if (!rTs.running || !rTs.host) rErr = 'Tailscale이 꺼져 있어요. 메뉴 막대의 Tailscale에서 연결을 켜 주세요';
    else {
      const ok = await ownerCheck('아이폰 연결 켜기');
      if (!ok.ok) rErr = ok.cancel ? '' : ok.why;
      else {
        rCfg.enabled = true;
        rSave();
        await rUpOnce();
        rDoor().log({ ev: 'enable' });
      }
    }
  } catch (e) { rErr = e.message; } finally { rBusy = false; rPush(); }
  return rState();
});
ipcMain.handle('remote:disable', async () => {
  if (rBusy) return rState();
  rBusy = true;
  rPush();
  try {
    if (rUpP) await rUpP.catch(() => {}); // 켜는 중이던 게 끝난 뒤에 끈다
    await rDown();
    rCfg.enabled = false;
    rSave();
    rDoor().log({ ev: 'disable' });
  } catch (e) { rErr = e.message; } finally { rBusy = false; rPush(); }
  return rState();
});
ipcMain.handle('remote:pairOpen', () => { if (rDoorUp) rDoor().pairing.open(); return rState(); });
ipcMain.handle('remote:pairStop', () => { rDoor().pairing.close(); return rState(); });
ipcMain.handle('remote:approve', async (_e, id) => {
  const p = rDoor().pairing.list().find((x) => x.id === id);
  if (!p) return { ok: false, why: '시간이 지났어요. 폰에서 다시 눌러 주세요' };
  const ok = await ownerCheck(`새 기기 허락 (${p.name} · ${p.code})`);
  if (!ok.ok) return { ok: false, why: ok.cancel ? '' : ok.why };
  return door.pairing.approve(id) ? { ok: true } : { ok: false, why: '시간이 지났어요. 폰에서 다시 눌러 주세요' };
});
ipcMain.handle('remote:reject', (_e, id) => { rDoor().pairing.reject(id); return rState(); });
ipcMain.handle('remote:revoke', (_e, id) => { rDoor().devices.revoke(id); return rState(); });
ipcMain.handle('remote:hide', (_e, id, on) => { rDoor().hidden.set(id, !!on); rPush(); return rState(); });
ipcMain.handle('remote:copy', () => { if (!rTs.host) return false; clipboard.writeText(`https://${rTs.host}`); return true; });
// 접속 기록: 최근 두 달 파일에서 300줄을 표로 그려 미리보기 창에 연다
ipcMain.handle('remote:log', () => {
  const dir = path.join(rDir(), 'log');
  let rows = [];
  try {
    for (const f of fs.readdirSync(dir).filter((x) => /^\d{4}-\d{2}\.jsonl$/.test(x)).sort().slice(-2)) {
      for (const l of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) { try { if (l) rows.push(JSON.parse(l)); } catch {} }
    }
  } catch {}
  rows = rows.slice(-300).reverse();
  const names = new Map(rDoor().devices.list().map((d) => [d.id, d.name]));
  for (const r of rows) if (r.device && r.name) names.set(r.device, r.name);
  const sysName = new Map(settings.systems().map((s) => [s.id, s.name]));
  const EV = { open: '열기', save: '저장', deny: '거절', enable: '연결 켬', disable: '연결 끔', revoke: '끊기', expire: '열쇠 만료', 'pair-open': '등록 받기 시작', 'pair-start': '등록 요청', 'pair-approve': '허락', 'pair-reject': '거절함', 'pair-expire': '등록 요청 만료' };
  const WHY = { host: '주소가 다름', 'no-identity': 'Tailscale 표시 없음', account: '다른 계정', port: '없는 포트', origin: '다른 화면에서 보냄', preflight: '사전 요청', device: '등록 안 된 기기', hidden: '폰에서 숨긴 시스템', server: '서버를 못 켬', upstream: '서버에 못 닿음', 'not-found': '없는 주소' };
  const e = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const body = rows.map((r) => `<tr class="${r.ev === 'deny' ? 'deny' : ''}"><td>${e(new Date(r.t).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }))}</td><td>${e(EV[r.ev] || r.ev)}</td><td>${e(names.get(r.device) || r.name || '')}</td><td>${e(r.sys ? sysName.get(r.sys) || r.sys : r.ev === 'open' ? '첫 화면' : '')}</td><td>${e([r.method && r.method !== 'GET' ? r.method : '', r.path || '', r.status || ''].filter(Boolean).join(' '))}</td><td>${e(r.reason ? WHY[r.reason] || r.reason : '')}${r.ip ? ` <small>${e(r.ip)}</small>` : ''}</td></tr>`).join('');
  const html = `<!doctype html><meta charset="utf-8"><title>아이폰 접속 기록</title><meta name="color-scheme" content="light dark">
<style>body{font:13px/1.5 -apple-system,sans-serif;margin:20px;color:#1d1d1b;background:#fafaf9}@media (prefers-color-scheme:dark){body{color:#ececea;background:#1f1f22}td,th{border-color:#36363a!important}}
h1{font-size:17px}p{color:#6e6e67}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #e3e3df;vertical-align:top}th{font-size:11.5px;color:#6e6e67}
td:first-child{white-space:nowrap;font-variant-numeric:tabular-nums}tr.deny td{color:#c4483b}small{opacity:.6}</style>
<h1>아이폰 접속 기록</h1><p>최근 ${rows.length}건(새것부터). 맥에만 1년 동안 남아요: ${e(dir)}</p>
<table><tr><th>시각</th><th>일</th><th>기기</th><th>시스템</th><th>내용</th><th>거절 이유</th></tr>${body || '<tr><td colspan="6">아직 기록이 없어요</td></tr>'}</table>`;
  const file = path.join(rDir(), 'log.html');
  fs.writeFileSync(file, html, { mode: 0o600 });
  openPreview(pathToFileURL(file).href);
  return true;
});

function stopWatch(id) {
  const w = watchers.get(id);
  if (!w) return;
  clearTimeout(w.timer);
  w.watcher?.close();
  watchers.delete(id);
}

ipcMain.on('watch:start', (_e, id) => startWatch(id));
ipcMain.on('watch:stop', (_e, id) => stopWatch(id));

/* ---------- 메뉴 (단축키는 accelerator로: 대시보드에 포커스가 있어도 동작) ---------- */

// 바꿀 수 있는 단축키 (설정에서 고른다. 렌더러가 켜질 때·바뀔 때 keys:set으로 보낸다)
const KEY_DEFAULT = { palette: 'Cmd+K', overview: 'Cmd+Up', overviewClose: 'Cmd+Down', toggleTerm: 'Cmd+E', reload: 'Cmd+R', closeTab: 'Cmd+W' };
let userKeys = {};
// 키를 고르는 동안: 메뉴 단축키를 잠시 빼고, 누른 키를 렌더러로 넘긴다 (페이지·메뉴에는 가지 않게)
let recordingKeys = false;
const KEY_NAMES = { Space: 'Space', Enter: 'Return', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backquote: '`' };
// code 기준이라 한글 입력 상태·⌥ 특수문자와 상관없이 같은 키로 읽힌다
function keyOfInput(input) {
  const c = input.code || '';
  const key = /^Key[A-Z]$/.test(c) ? c.slice(3) : /^Digit\d$/.test(c) ? c.slice(5) : /^F\d{1,2}$/.test(c) ? c : KEY_NAMES[c] || null;
  const mods = [input.control && 'Ctrl', input.alt && 'Alt', input.shift && 'Shift', input.meta && 'Cmd'].filter(Boolean);
  return { mods, key, esc: c === 'Escape' };
}
ipcMain.on('keys:set', (_e, keys) => { userKeys = keys && typeof keys === 'object' ? keys : {}; buildMenu(); });
ipcMain.on('keys:record', (_e, on) => { recordingKeys = !!on; buildMenu(); });

function buildMenu() {
  const act = (action, arg) => () => { const p = focusedPreview(); if (p) previewAction(p, action, arg); else send('menu', action, arg); };
  const key = (a) => (recordingKeys ? undefined : (typeof userKeys[a] === 'string' && userKeys[a]) || KEY_DEFAULT[a]);
  const tabItems = Array.from({ length: 9 }, (_, i) => ({
    label: `시스템 ${i + 1}`, accelerator: recordingKeys ? undefined : `CmdOrCtrl+${i + 1}`, click: act('tab', i), // 독 순서
  }));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: app.name,
      submenu: [
        { role: 'about' }, { type: 'separator' }, { role: 'services' }, { type: 'separator' },
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' },
        // ⌘Q는 두 번(또는 누르고 있기) 눌러야 끈다(quitKey). 메뉴를 눌러 고른 것은 바로
        { label: `Quit ${app.name}`, accelerator: 'Cmd+Q', click: (_i, _w, e) => (e?.triggeredByAccelerator ? quitKey() : app.quit()) },
      ],
    },
    { role: 'editMenu' },
    {
      label: '보기',
      submenu: [
        { label: '설정…', accelerator: 'CmdOrCtrl+,', click: act('settings') },
        { type: 'separator' },
        { label: '시스템 찾기…', accelerator: key('palette'), click: act('palette') },
        { label: '전체 보기', accelerator: key('overview'), click: act('overview') },
        { label: '전체 보기 닫기', accelerator: key('overviewClose'), click: act('overviewClose') },
        { label: '터미널 켜고 끄기', accelerator: key('toggleTerm'), click: act('toggleTerm') },
        { type: 'separator' },
        { label: '새로고침', accelerator: key('reload'), click: act('reload') },
        // 브라우저 습관대로 ⌘⇧R도 (⌘R이 이미 캐시를 무시하고 다시 읽으므로 같은 동작)
        { label: '새로고침', accelerator: recordingKeys ? undefined : 'Shift+CmdOrCtrl+R', click: act('reload'), visible: false, acceleratorWorksWhenHidden: true },
        { label: '뒤로', accelerator: recordingKeys ? undefined : 'CmdOrCtrl+[', click: act('nav', -1) },
        { label: '앞으로', accelerator: recordingKeys ? undefined : 'CmdOrCtrl+]', click: act('nav', 1) },
        { label: 'PDF로 저장…', accelerator: recordingKeys ? undefined : 'CmdOrCtrl+P', click: act('print') },
        { label: '찾기…', accelerator: recordingKeys ? undefined : 'CmdOrCtrl+F', click: act('find', 0) },
        { label: '다음 찾기', accelerator: recordingKeys ? undefined : 'CmdOrCtrl+G', click: act('find', 1) },
        { label: '이전 찾기', accelerator: recordingKeys ? undefined : 'Shift+CmdOrCtrl+G', click: act('find', -1) },
        { type: 'separator' },
        // 포커스가 터미널이면 글자 크기, 아니면 대시보드 배율
        { label: '확대', accelerator: 'CmdOrCtrl+=', click: act('zoom', 1) },
        { label: '확대', accelerator: 'CmdOrCtrl+Plus', click: act('zoom', 1), visible: false, acceleratorWorksWhenHidden: true },
        { label: '축소', accelerator: 'CmdOrCtrl+-', click: act('zoom', -1) },
        { label: '실제 크기', accelerator: 'CmdOrCtrl+0', click: act('zoom', 0) },
        { label: '대시보드 개발자 도구', accelerator: 'Alt+CmdOrCtrl+I', click: act('devtools') },
        { label: '앱 개발자 도구', accelerator: 'Shift+Alt+CmdOrCtrl+I', click: () => win?.webContents.toggleDevTools() },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: '탭',
      submenu: [
        { label: '탭 닫기', accelerator: key('closeTab'), click: act('closeTab') },
        { type: 'separator' },
        ...tabItems,
      ],
    },
    {
      label: '윈도우',
      submenu: [
        // 미리보기 창의 ⌘M은 Dock이 아니라 상단 바 아이콘으로 접기 (창의 노란 버튼과 같게)
        { label: '최소화', accelerator: 'CmdOrCtrl+M', click: () => { const p = focusedPreview(); if (p) pvTuckFromWindow(p); else BrowserWindow.getFocusedWindow()?.minimize(); } },
        { role: 'zoom' },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ]));
}

app.whenReady().then(() => {
  // Dock 아이콘: 켜져 있는 동안 화면 모드(라이트·다크)를 따른다. 꺼져 있을 때는 .icns의 라이트 (사용자 결정)
  // .icns는 macOS 모드를 따라 바뀌지 않는다 (그러려면 Icon Composer의 .icon이 필요)
  const dockIcon = () => app.dock?.setIcon(path.join(__dirname, 'icons', nativeTheme.shouldUseDarkColors ? 'dock-dark.png' : 'dock-light.png'));
  dockIcon();
  nativeTheme.on('updated', dockIcon);
  settings.init(app.getPath('userData'));
  syncGuides(settings.systems().filter((s) => s.exists).map((s) => s.cwd));
  setupDownloads();
  setupLocalCache();
  setupPermissions();
  buildMenu();
  createWindow();
  trayInit();
  remoteInit();
  if (app.isPackaged) setInterval(checkUpdate, 5000);
  app.on('activate', () => { if (!win) createWindow(); });
});

let quitting = false;
/* ---------- 새 버전 알림 ----------
   npm run install-app이 실행 중인 앱을 건드리지 않고 STAGE에 새 버전을 준비해 두면(또는 빌드 폴더의 앱을 쓰는 중에 설치본이 더 새로우면)
   상단 바에 '다시 시작'을 띄운다. 누르면 앱이 끝나기를 기다렸다가 바꿔 끼우고 다시 연다 */
const INSTALLED = '/Applications/Garden.app';
const STAGE = '/Applications/.Garden-update.app';
const builtAt = (dir) => { try { return JSON.parse(fs.readFileSync(dir, 'utf8')).builtAt || 0; } catch { return 0; } };
const stampOf = (bundle) => builtAt(path.join(bundle, 'Contents', 'Resources', 'app', 'build.json'));
let updateShown = 0, mine = null;
function checkUpdate() {
  mine ??= builtAt(path.join(app.getAppPath(), 'build.json')); // 켤 때의 값 (빌드 폴더의 앱은 빌드하면 파일이 바뀐다)
  const next = Math.max(stampOf(STAGE), app.getAppPath().startsWith(INSTALLED + '/') ? 0 : stampOf(INSTALLED));
  if (next > mine && next !== updateShown) { updateShown = next; send('update:ready'); }
}
ipcMain.on('update:check', checkUpdate);

// PDF로 저장: 프린터가 없으면 Electron 인쇄 창이 "No printers available"로 조용히 실패한다(브라우저와 다르다).
// 그래서 그 화면을 printToPDF로 만들어 저장 위치를 묻는다. 대시보드의 beforeprint·afterprint·@media print는 그대로 적용된다
// 파일 이름: 인쇄 중 바뀐 제목(예: Vocal Log의 '노래 악보') → 지금 제목
ipcMain.handle('view:savePdf', (_e, guestId) => savePdfOf(webContents.fromId(guestId)));
async function savePdfOf(g) {
  if (!g || g.isDestroyed()) return null;
  // 이미 PDF인 화면(PDF 원본 등)은 다시 찍지 않고 원본 파일을 받는다 (다운로드 → ~/Downloads)
  if (/\.pdf($|[?#])/i.test(g.getURL())) { g.downloadURL(g.getURL()); return null; }
  let title = '';
  const onTitle = (_ev, t) => { if (!title) title = t; };
  g.on('page-title-updated', onTitle);
  let data;
  try { data = await g.printToPDF({ printBackground: true, preferCSSPageSize: true }); } finally { g.off('page-title-updated', onTitle); }
  const name = `${(title || g.getTitle() || 'page').replace(/\.pdf$/i, '').replace(/[\/:*?"<>|]/g, ' ').trim()}.pdf`;
  const r = await dialog.showSaveDialog(BrowserWindow.fromWebContents(g) || win, { defaultPath: path.join(app.getPath('downloads'), name), filters: [{ name: 'PDF', extensions: ['pdf'] }] });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, data);
  send('pdf:saved', r.filePath);
  return r.filePath;
}
// 전체 보기 썸네일: 보고 있는 대시보드를 찍어 userData/thumbs에 JPEG로 (다시 켜도 보이게)
const thumbDir = () => path.join(app.getPath('userData'), 'thumbs');
const thumbFile = (id) => path.join(thumbDir(), `${String(id).replace(/[^\w.-]/g, '_')}.jpg`);
ipcMain.handle('thumb:save', async (_e, id, guestId) => {
  const g = webContents.fromId(guestId);
  if (!g || g.isDestroyed()) return null;
  const img = await g.capturePage();
  if (img.isEmpty()) return null;
  const jpg = img.resize({ width: 560, quality: 'good' }).toJPEG(78);
  fs.mkdirSync(thumbDir(), { recursive: true });
  fs.writeFileSync(thumbFile(id), jpg);
  return `data:image/jpeg;base64,${jpg.toString('base64')}`;
});
ipcMain.handle('thumb:all', () => {
  const out = {};
  for (const s of settings.systems()) {
    try { out[s.id] = `data:image/jpeg;base64,${fs.readFileSync(thumbFile(s.id)).toString('base64')}`; } catch {}
  }
  return out;
});
ipcMain.handle('print:has', async () => { try { return (await win.webContents.getPrintersAsync()).length > 0; } catch { return false; } });

// 내 서버(localhost)의 응답은 쓰기 전에 매번 바뀌었는지 묻게 한다(no-cache, 안 바뀌었으면 304로 가볍다).
// 서버가 Cache-Control을 안 주면 Chromium이 오래된 파일을 한동안 묻지도 않고 캐시에서 써서,
// 고친 그림(JS가 나중에 넣는 이미지는 ⌘R로도 안 바뀐다)이 브라우저와 달리 옛것으로 보였다(study-materials, 사용자 피드백)
function setupLocalCache() {
  const ses = session.fromPartition('persist:dashboards');
  ses.clearCache().catch(() => {}); // 이미 휴리스틱으로 '신선'하게 들어 있는 옛 응답을 버린다
  ses.webRequest.onHeadersReceived({ urls: ['http://127.0.0.1/*', 'http://localhost/*', 'http://127.0.0.1:*/*', 'http://localhost:*/*'] }, (d, cb) => {
    const h = { ...d.responseHeaders };
    for (const k of Object.keys(h)) if (k.toLowerCase() === 'cache-control') delete h[k];
    h['Cache-Control'] = ['no-cache'];
    cb({ responseHeaders: h });
  });
}

/* 권한(알림·카메라·마이크·위치 등): Electron은 처리기가 없으면 모두 허락한다. 바깥 웹사이트도 미리보기 창에서 열게 되어(2026-11-11)
   내 시스템(file·localhost)과 PDF 뷰어만 전처럼 주고, 바깥 웹에는 전체 화면·복사만 준다 */
const WEB_PERMS = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock']);
const permOk = (perm, url) => isLocalUrl(url) || /^chrome-extension:/.test(url) || WEB_PERMS.has(perm);
function setupPermissions() {
  const ses = session.fromPartition('persist:dashboards');
  ses.setPermissionRequestHandler((_wc, perm, cb, d) => cb(permOk(perm, d?.requestingUrl || '')));
  ses.setPermissionCheckHandler((_wc, perm, origin) => permOk(perm, origin || ''));
}

// 대시보드의 다운로드: ~/Downloads에 바로 저장한다(같은 이름이면 " (1)"). 끝나면 렌더러가 토스트로 알린다
function setupDownloads() {
  session.fromPartition('persist:dashboards').on('will-download', (_e, item) => {
    const dir = app.getPath('downloads');
    const name = item.getFilename() || 'download', ext = path.extname(name), base = path.basename(name, ext);
    let p = path.join(dir, name);
    for (let n = 1; fs.existsSync(p); n++) p = path.join(dir, `${base} (${n})${ext}`);
    item.setSavePath(p);
    item.once('done', (_ev, state) => send('download', { state, name: path.basename(p), path: p }));
  });
}
// 끄기 전에: 작업 중인 claude(터미널·채팅)가 있으면 묻는다. 끄면 하던 작업이 중간에 멈춘다 (대화 기록은 남는다)
let quitConfirmed = false;
function confirmQuit() {
  const nameOf = (id) => systemOf(id)?.name || id;
  const busy = [
    ...[...ptys.keys()].filter((id) => ptyClaude(id)?.status === 'busy').map((id) => `${nameOf(id)} (터미널)`),
    ...new Set([...chatBusy].filter((key) => chats.has(key)).map((key) => `${nameOf(sysOfKey(key))} (채팅)`)),
  ];
  if (!busy.length) return true;
  const r = dialog.showMessageBoxSync(win, {
    type: 'warning', buttons: ['그래도 끄기', '취소'], defaultId: 1, cancelId: 1,
    message: 'Claude가 작업 중이에요',
    detail: `${busy.join(', ')}\n\n끄면 하던 작업이 중간에 멈춥니다. 여러 파일을 고치던 중이면 일부만 바뀐 채로 남을 수 있어요. 대화 기록은 남습니다.`,
  });
  return r === 0;
}
// ⌘Q 한 번은 안내만, 2초 안에 한 번 더 누르면 끈다(2026-11-22 사용자 요청: ⌘W·⌘A 옆이라 잘못 눌러 꺼졌다. Chrome의 '⌘Q 길게 누르기'와 같은 목적).
// 누르고 있으면 키 반복이 두 번째 누름이 되어 그대로 꺼진다. 묻는 창은 띄우지 않는다(↩ 습관으로 넘어가고 매번 한 단계가 는다).
// Claude가 작업 중이면 두 번째 누름 뒤 before-quit에서 전처럼 묻는다. Dock 메뉴·로그아웃 등 키가 아닌 종료는 그대로
const QUIT_KEY_MS = 2000;
let quitKeyAt = 0;
function quitKey() {
  const shown = win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
  if (!shown || Date.now() - quitKeyAt < QUIT_KEY_MS) { quitKeyAt = 0; app.quit(); return; } // 안내를 보일 곳이 없으면 바로
  quitKeyAt = Date.now();
  send('menu', 'quitHint');
}
ipcMain.on('update:apply', () => {
  if (!quitConfirmed && !confirmQuit()) return;
  quitConfirmed = true;
  const swap = fs.existsSync(STAGE) ? `rm -rf "${INSTALLED}"; mv "${STAGE}" "${INSTALLED}"; ` : '';
  spawn('/bin/sh', ['-c', `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.2; done; ${swap}open "${INSTALLED}"`], { detached: true, stdio: 'ignore' }).unref();
  app.quit();
});

app.on('before-quit', (e) => {
  if (!quitConfirmed) {
    if (!confirmQuit()) { e.preventDefault(); return; }
    quitConfirmed = true;
  }
  if (!quitting) {
    // 서버를 다 끈 뒤 다시 종료한다 (최대 6초)
    e.preventDefault();
    quitting = true;
    Promise.race([stopServers(), new Promise((r) => setTimeout(r, 6000))]).finally(() => app.quit());
    return;
  }
  for (const p of ptys.values()) p.kill();
  ptys.clear();
  for (const p of chats.values()) p.kill();
  chats.clear();
  for (const id of [...watchers.keys()]) stopWatch(id);
  if (rDoorUp) door.close(); // Tailscale Serve 설정은 남는다(문이 닫혀 폰에서는 안 열린다). 다시 켜면 이어서 연다
});

app.on('window-all-closed', () => app.quit());
