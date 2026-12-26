const { app, BrowserWindow, Menu, Tray, WebContentsView, clipboard, dialog, ipcMain, nativeImage, nativeTheme, powerMonitor, screen, session, shell, webContents } = require('electron');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');
const { createTermClient } = require('./termclient');
const settings = require('./settings');
const { readLog } = require('./claude-log');
const { createTasks, link: gardenLink, syncGuides } = require('./tasks');

// 보이는 이름은 Garden(2026-10-27 사용자 결정)이지만 저장 폴더는 예전 이름 그대로 둔다.
// 이름을 따라 바뀌면 창 위치·채팅 대화 목록 같은 화면 상태가 새 폴더로 가며 사라진다
if (app.getName() === 'Garden') app.setPath('userData', path.join(app.getPath('appData'), 'dashboard-shell'));

const systemOf = (id) => settings.systems().find((s) => s.id === id);
const termPids = new Map(); // 탭 id → 터미널 셸 pid(터미널은 터미널 호스트가 든다, 아래 '터미널')
const chats = new Map();    // 대화 키 → 채팅 claude 핸들 { key, hk(호스트 이름), pid, write, call, kill } (프로세스는 채팅 호스트가 든다, 아래 '채팅 모드')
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
/* 전체 보기(⌘↑) 동안은 모든 미리보기 창을 숨긴다(2026-12-17 사용자 피드백: 핀을 꽂은 창은 Garden 창의 자식이라
   전체 보기 위에 그대로 떠 있었다). 닫으면 그때 보는 시스템의 창만 다시 뜬다 */
let ovHold = false;
let pvSeq = 0; // 핀 창을 올린 차례(pvRaise)
function pvSync() {
  for (const w of previews) {
    if (w.isDestroyed()) continue;
    const here = !ovHold && (w._sys == null || w._sys === curSys);
    if (!here) { if (w.isVisible() && !w.isMinimized()) { w._away = true; w.hide(); } }
    else if (w._away) { w._away = false; w.showInactive(); w._top = ++pvSeq; }
  }
  sendPreviews();
}
ipcMain.on('preview:sys', (_e, id) => { curSys = id; pvSync(); });
ipcMain.on('preview:hold', (_e, on) => { ovHold = !!on; pvSync(); });
const PRINT_SIGNAL = '__garden_print__';
const NAV_SIGNAL = '__garden_nav__';
const isPreview = (contents) => [...previews].some((w) => !w.isDestroyed() && w._wc === contents);
// 로그인 팝업(아래 setWindowOpenHandler): 페이지가 직접 다루는 창이라 미리보기 창 목록·머리 줄 없이 보통 창으로.
// 띄운 창(대시보드면 Garden 창, 미리보기 창이면 그 창)의 자식으로 둬 뒤로 숨지 않게 한다. 세션은 띄운 페이지 것을 물려받는다(로그인이 남는다)
const popups = new Set();
const isPopup = (contents) => { const w = BrowserWindow.fromWebContents(contents); return !!w && popups.has(w); };
function popupOpts(contents) {
  const pw = [...previews].find((w) => !w.isDestroyed() && w._wc === contents);
  const parent = pw || BrowserWindow.fromWebContents(contents.getType() === 'webview' ? contents.hostWebContents : contents);
  return { parent: parent && !parent.isDestroyed() ? parent : undefined, backgroundColor: nativeTheme.shouldUseDarkColors ? '#1f1f22' : '#fafaf9' };
}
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
#f{position:absolute;left:50%;transform:translateX(-50%);width:min(420px,calc(100% - 192px));height:26px;display:none;align-items:center;gap:1px;box-sizing:border-box;padding:0 3px 0 9px;border-radius:7px;background:var(--field);color:var(--mute);box-shadow:0 0 0 1px var(--line),0 0 0 3px color-mix(in srgb,var(--on) 35%,transparent);-webkit-app-region:no-drag}
#f input{flex:1;min-width:0;border:0;outline:0;background:none;color:var(--ink);font:12.5px -apple-system,"Apple SD Gothic Neo",sans-serif;padding:0 5px;user-select:text}
#fc{flex:none;padding:0 5px;font-size:11.5px;font-variant-numeric:tabular-nums}
#f.none #fc{color:#d93025}
@media (prefers-color-scheme:dark){#f.none #fc{color:#ff8a80}}
#f button{flex:none;width:22px;height:20px;border-radius:5px}
body.find #t,body.find #u{display:none}body.find #f{display:flex}
.tl{display:flex;gap:8px;-webkit-app-region:no-drag}
.tl i{width:12px;height:12px;border-radius:50%;box-sizing:border-box;display:flex;align-items:center;justify-content:center}
.tl i svg{opacity:0;width:8px;height:8px;stroke:rgba(0,0,0,.6);stroke-width:1.6;stroke-linecap:round;fill:none}
.tl:hover i svg{opacity:1}
#cl{background:#ff5f57;border:.5px solid #e2463f}#mn{background:#febc2e;border:.5px solid #e1a116}#zm{background:#28c840;border:.5px solid #14ae2b}
body.blur .tl:not(:hover) i{background:#d0d0ce !important;border-color:#bdbdbb !important}
@media (prefers-color-scheme:dark){body.blur .tl:not(:hover) i{background:#4b4b4f !important;border-color:#58585c !important}}
.tl i:active{filter:brightness(.85)}
.rt{margin-left:auto;display:flex;gap:1px}.rt [hidden]{display:none}
button{-webkit-app-region:no-drag;width:28px;height:26px;border:0;border-radius:7px;background:none;color:var(--mute);display:flex;align-items:center;justify-content:center;cursor:default}
button:hover{background:var(--hover);color:var(--ink)}
button.on{color:var(--on)}#pin.on svg{fill:currentColor}
</style><div class="tl"><i id="cl" title="닫기"><svg viewBox="0 0 8 8"><path d="M2 2l4 4M6 2L2 6"/></svg></i><i id="mn" title="상단 바 아이콘으로 접기"><svg viewBox="0 0 8 8"><path d="M1.5 4h5"/></svg></i><i id="zm" title="전체 화면"><svg viewBox="0 0 8 8"><path d="M4 1.5v5M1.5 4h5"/></svg></i></div><div id="t"><b id="tt" title="주소 보기·고치기 (⌘L)"></b></div><input id="u" spellcheck="false" autocomplete="off"><div id="f"><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/></svg><input id="fi" placeholder="이 페이지에서 찾기" spellcheck="false" autocomplete="off"><span id="fc"></span><button id="fp" type="button" title="이전 (⇧↩)"><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10l4-4 4 4"/></svg></button><button id="fn" type="button" title="다음 (↩)"><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg></button><button id="fx" type="button" title="닫기 (esc)"><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg></button></div><div class="rt"><button id="sh" type="button" title="웹에 공유" hidden><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M8 7l4-4 4 4"/><path d="M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1"/></svg></button><button id="ext" type="button" title="기본 브라우저로 열기" hidden><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg></button><button id="pin" type="button"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4h6l-1 5 3 3v2H7v-2l3-3z"/><path d="M12 14v6"/></svg></button></div>
<script>
const say = (a) => console.log('${HEAD_SIGNAL}' + a);
pin.onclick = () => say('pin');
cl.onclick = () => say('close');
mn.onclick = () => say('min');
zm.onclick = () => say('full');
document.body.ondblclick = (e) => { if (!e.target.closest('button,.tl,#tt,#u,#f')) say('zoom'); };
ext.onclick = () => say('ext');
// 웹에 공유(2026-12-26): 버튼 아래에 카드를 띄운다(main이 버튼 오른쪽 끝에 맞춘다). 머리 줄의 다른 곳을 누르면 카드를 닫는다
sh.onclick = () => say('share:' + Math.round(sh.getBoundingClientRect().right));
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#sh')) say('hdown'); }, true);
/* 주소(2026-11-11 사용자 요청: 늘 보이지 않아도 되지만 눌러서 보고 고칠 수 있게): 제목을 누르거나 ⌘L → 입력칸, ↩ 이동, esc·바깥 클릭 = 그대로 */
let url = '';
function edit(on) {
  if (on && document.body.classList.contains('find')) find(false, true);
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
/* ⌘F 찾기(2026-11-26 사용자 요청: 미리보기 창에서는 찾기가 안 됐다): 제목 자리에 찾기 칸. 대시보드 찾기와 같은 키(↩ 다음·⇧↩ 이전·⌘G·esc 닫기).
   찾기는 main이 내용 페이지에 findInPage로 하고 몇 번째인지만 받아 보인다. 바깥을 눌러도 닫지 않는다(페이지를 보다 ⌘G로 이어 찾게) */
function find(on, stay) { // stay: 주소 칸으로 바꿀 때. 내용 페이지로 포커스를 넘기지 않는다(넘기면 주소 칸이 바로 닫힌다)
  const was = document.body.classList.contains('find');
  if (on && document.body.classList.contains('edit')) edit(false);
  document.body.classList.toggle('find', on);
  say(on ? 'find:1' : stay ? 'find:0:stay' : 'find:0');
  if (!on) return fcount('');
  fi.focus(); fi.select();
  if (!was && fi.value) say('fq:1:' + fi.value); // 닫았다 다시 열면 지난 검색어로 처음부터
}
const fstep = (d) => say('fq:' + d + ':' + fi.value);
fi.oninput = () => fstep(1);
fi.onkeydown = (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') { e.preventDefault(); fstep(e.shiftKey ? -1 : 1); }
  else if (e.key === 'Escape') { e.preventDefault(); find(false); }
};
for (const b of [fp, fn, fx]) b.onmousedown = (e) => e.preventDefault(); // 눌러도 입력칸에 포커스가 남게
fp.onclick = () => fstep(-1); fn.onclick = () => fstep(1); fx.onclick = () => find(false);
function fcount(t, none) { fc.textContent = t; f.classList.toggle('none', !!none); }
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && e.target !== fi && e.target !== u && document.body.classList.contains('find')) find(false); });
const active = (on) => document.body.classList.toggle('blur', !on);
// 파일이면 파일 이름을 굵게, 페이지 제목은 다르면 옆에 흐리게(사용자 피드백: 제목만 보여 파일 이름과 달라 헷갈렸다)
function set(title, on, file, u, web, share) { // share: 0 = 시스템 폴더 밖(버튼 없음), 1 = 공유 안 함, 2 = 공유 중
  tt.textContent = file || title || u;
  if (file && title && title !== file) { const s = document.createElement('span'); s.textContent = title; tt.append(s); }
  url = u;
  ext.hidden = !web;
  sh.hidden = !share;
  sh.classList.toggle('on', share === 2);
  sh.title = share === 2 ? '웹에 공유 중 · 링크 복사·끄기' : '웹에 공유';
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
  w.webContents.executeJavaScript(`set(${JSON.stringify(w.getTitle())}, ${!!w._pinned}, ${JSON.stringify(pvFile(w))}, ${JSON.stringify(pvShowUrl(u))}, ${isWebUrl(u)}, ${pvShareState(w)}); active(${w.isFocused()}); 0`).catch(() => {});
}
/* 웹에 공유(2026-12-26 사용자 피드백: 파일을 띄운 미리보기 창에는 공유할 곳이 없었다. 노션의 공유 버튼처럼, 그보다 단순하게):
   시스템 폴더 안 파일이면 머리 줄 오른쪽에 공유 버튼 → 그 아래 작은 카드(src/share-pop.html). 카드는 내용 위에 겹친 WebContentsView라
   창과 함께 움직이고, 내용·머리 줄을 누르거나 esc·다른 창으로 가면 닫힌다. 공유하기 = 링크를 만들고 복사, 공유 중이면 링크 복사·공유 끄기.
   목록과 링크는 Garden Gate의 문이 든다(공유 링크, docs/remote-access.md). 버튼 색은 문의 목록(shareCache)으로 */
let shareCache = [];
async function shareCacheLoad() {
  const r = await shareCall('shareList');
  if (!Array.isArray(r?.shares)) return;
  shareCache = r.shares;
  for (const w of previews) pvHeadSync(w);
}
// 지금 보는 파일이 어느 시스템 폴더 안의 무엇인가(가장 깊은 시스템). 아니면 null. 같은 파일이면 다시 재지 않는다
function pvShareTarget(w) {
  let file;
  try { const u = new URL(pvUrl(w)); if (u.protocol !== 'file:') return null; file = fileURLToPath(u); } catch { return null; }
  if (w._shareFor?.file === file) return w._shareFor.t;
  let t = null;
  try {
    const real = fs.realpathSync(file);
    for (const s of settings.systems()) {
      if (!s.exists) continue;
      let root;
      try { root = fs.realpathSync(s.cwd); } catch { continue; }
      const rel = path.relative(root, real);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || (t && t.depth >= root.length)) continue;
      t = { sys: s.id, rel: rel.split(path.sep).join('/'), name: path.basename(real), depth: root.length };
    }
  } catch {}
  w._shareFor = { file, t };
  return t;
}
const pvShareState = (w) => { const t = pvShareTarget(w); return !t ? 0 : shareCache.some((x) => x.sys === t.sys && x.rel.normalize('NFC') === t.rel.normalize('NFC')) ? 2 : 1; };
const POP_SIGNAL = '__garden_pop__:', POP_W = 336;
function pvShareOpen(w, right) {
  if (w._pop) return pvShareClose(w);
  const t = pvShareTarget(w);
  if (!t || w.isFullScreen()) return;
  const v = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  v.setBackgroundColor('#00000000');
  w.contentView.addChildView(v);
  const p = (w._pop = { v, t, right: Number(right) || w.getContentSize()[0] - 40, h: 170, share: null });
  pvPopPlace(w);
  const pc = v.webContents;
  pc.on('console-message', (e, _l, msg) => {
    const m = e.message ?? msg;
    if (!m?.startsWith(POP_SIGNAL) || w._pop !== p) return;
    const a = m.slice(POP_SIGNAL.length);
    if (a.startsWith('h:')) { p.h = Math.max(60, Math.min(420, Number(a.slice(2)) || p.h)); pvPopPlace(w); }
    else if (a === 'close') { pvShareClose(w); w._wc.focus(); }
    else if (a === 'make') pvShareAct(w, 'make');
    else if (a === 'copy') { if (p.share?.url) clipboard.writeText(p.share.url); pvShareFill(w, '링크를 복사했어요'); }
    else if (a === 'stop') pvShareAct(w, 'stop');
  });
  pc.loadFile(path.join(__dirname, 'share-pop.html')).then(() => { if (w._pop === p) { pc.focus(); pvShareFill(w); } }).catch(() => {});
}
function pvPopPlace(w) {
  const p = w._pop;
  if (!p || w.isDestroyed()) return;
  const [cw] = w.getContentSize();
  p.v.setBounds({ x: Math.max(0, Math.min(cw - POP_W, Math.round(p.right - POP_W + 10))), y: PV_HEAD - 6, width: POP_W, height: p.h });
}
function pvShareClose(w) {
  const p = w._pop;
  if (!p) return;
  w._pop = null;
  try { w.contentView.removeChildView(p.v); } catch {}
  if (!p.v.webContents.isDestroyed()) p.v.webContents.close();
}
async function pvShareFill(w, msg = '', bad = false, busy = false) {
  const p = w._pop;
  if (!p) return;
  const r = busy ? { ok: true, share: null, files: p.files, view: p.view } : await shareCall('sharePreview', p.t.sys, p.t.rel);
  if (w._pop !== p || p.v.webContents.isDestroyed()) return;
  p.share = r?.share || null; p.files = r?.files || []; p.view = r?.view || null;
  const d = { name: p.t.name, ok: !!r?.ok, why: r?.why || '', share: p.share, files: p.files, phone: p.view ? !!p.view.phone : true, funnel: p.view?.funnel || null, msg, bad, busy };
  p.v.webContents.executeJavaScript(`fill(${JSON.stringify(d)}); 0`).catch(() => {});
}
async function pvShareAct(w, what) {
  const p = w._pop;
  if (!p) return;
  if (what === 'make') {
    pvShareFill(w, '', false, true);
    const r = await shareCall('shareMake', p.t.sys, p.t.rel);
    if (r?.ok && r.share?.url) clipboard.writeText(r.share.url);
    await shareCacheLoad();
    return pvShareFill(w, r?.ok ? (r.share?.url ? '링크를 복사했어요' : '') : r?.why || '공유하지 못했어요', !r?.ok);
  }
  if (!p.share) return;
  const r = await shareCall('shareStop', p.share.id);
  await shareCacheLoad();
  pvShareFill(w, r?.ok ? '공유를 껐어요 · 그 링크로는 더 열리지 않아요' : r?.why || '끄지 못했어요', !r?.ok);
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
  pvDragDone(w, true);
  w.setParentWindow(on && win && !win.isDestroyed() ? win : null);
  if (on) w._top = ++pvSeq; // 다시 붙이면 핀 창들 중 맨 위로 간다
  pvHeadSync(w);
  sendPreviews();
}
/* 핀 창들의 앞뒤(2026-12-17 사용자 피드백: 창이 많을 때 상단 바 아이콘을 눌러도 뒤의 창이 바로 앞에 안 오고 왔다갔다했다).
   macOS는 자식 창(핀)을 붙인 차례대로 겹쳐 두고 focus()로는 그 차례를 바꾸지 않는다(포커스만 가고 뒤에 남는다, Electron 45로 확인).
   그래서 포커스를 받으면 moveTop으로 올리고(부모에 붙은 채, Garden을 다시 눌러도 그 차례 그대로), 올린 차례를 _top으로 센다.
   다시 보이는 창(show·showInactive)도 맨 위로 가서 같이 센다 */
function pvRaise(w) {
  if (w.isDestroyed()) return;
  w._top = ++pvSeq;
  if (w.getParentWindow()) w.moveTop();
}
/* 지금 맨 앞에 보이는 창인가(아이콘을 누르면 접을 창). 상단 바를 누르는 순간 Garden 창이 먼저 포커스를 가져가
   미리보기 창의 isFocused()는 이미 거짓이다. 핀 창은 Garden 창보다 늘 위라 '가장 나중에 올라온 보이는 핀 창'이 맨 앞,
   핀이 없는 창은 누르기 직전까지 포커스가 있었으면(Garden을 누르면 그 뒤로 가지만 사람이 본 것은 맨 앞이던 창) */
function pvIsFront(w) {
  if (!w.isVisible() || w.isMinimized()) return false;
  if (!w.getParentWindow()) return w.isFocused() || Date.now() - (w._blurAt || 0) < 800;
  // 핀 창은 포커스로 보지 않는다: 다른 시스템에서 돌아와 다시 뜬 창들(showInactive)이 포커스를 가진 창 위에 올 수 있다
  return ![...previews].some((o) => o !== w && !o.isDestroyed() && o.getParentWindow() && o.isVisible() && !o.isMinimized() && (o._top || 0) > (w._top || 0));
}
// 핀 꽂은 창 끌기(2026-11-27 사용자 피드백: 핀을 꽂은 채 끌면 부드럽지 않고 뚝뚝 끊겼다. 핀을 빼면 부드럽다).
// 자식 창(addChildWindow)은 부모와 함께 움직이게 묶여 있어 끌 때도 그 묶음을 맞추느라 보통 창처럼 매끄럽게 끌리지 않는다.
// 끌기 시작하면(will-move) 그동안만 부모에서 떼어 보통 창으로 끌리게 하고, 창이 0.6초 멈추면 다시 붙인다(핀 표시·동작은 그대로)
function pvDragStart(w) {
  if (!w._pinned || w._dragFree || w.isDestroyed() || w.isFullScreen() || !win || win.isDestroyed()) return;
  w._dragFree = true;
  w.setParentWindow(null);
  let last = JSON.stringify(w.getBounds()), still = 0;
  w._dragT = setInterval(() => {
    if (w.isDestroyed()) return pvDragDone(w, true);
    const b = JSON.stringify(w.getBounds());
    if (b !== last) { last = b; still = 0; return; }
    if (++still >= 4) pvDragDone(w); // 150ms × 4: 놓았거나 오래 멈춤
  }, 150);
}
function pvDragDone(w, cancel) {
  if (!w._dragFree) return;
  w._dragFree = false;
  clearInterval(w._dragT);
  if (!cancel && !w.isDestroyed() && w._pinned && win && !win.isDestroyed()) w.setParentWindow(win);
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
// 내용이 시작하는 높이: 머리 줄 아래, 전체 화면이면 맨 위(찾는 동안은 찾기 칸이 보이게 머리 줄을 둔다)
const pvTop = (w) => (w.isFullScreen() && !w._finding ? 0 : PV_HEAD);
// 찾기: ⌘F(dir 0) = 찾기 칸 열기, ⌘G·⇧⌘G(±1) = 다음·이전. 칸이 닫혀 있으면 연다
function pvFind(w, dir) {
  if (w.isDestroyed()) return;
  if (!w._finding || !dir) { w.webContents.focus(); return w.webContents.executeJavaScript('find(true); 0').catch(() => {}); }
  pvFindStep(w, dir, w._findText || '');
}
function pvFindStep(w, dir, q) {
  const wc = w._wc;
  w._findText = q;
  if (!q) { wc.stopFindInPage('clearSelection'); w._findQ = null; return pvFindCount(w, ''); }
  const fresh = w._findQ !== q; // 새 검색어면 처음부터, 같으면 다음·이전
  w._findQ = q;
  wc.findInPage(q, { forward: dir >= 0, findNext: fresh });
}
const pvFindCount = (w, text, none) => w.isDestroyed() || w.webContents.executeJavaScript(`fcount(${JSON.stringify(text)}, ${!!none}); 0`).catch(() => {});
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
  w.on('resize', () => pvPopPlace(w));
  for (const ev of ['blur', 'enter-full-screen']) w.on(ev, () => pvShareClose(w)); // 다른 창·앱으로 가면 공유 카드를 닫는다
  wc.on('enter-html-full-screen', () => { w._htmlFull = true; });
  wc.on('leave-html-full-screen', () => { w._htmlFull = false; });
  w.on('focus', () => pvRaise(w)); // 핀 창은 포커스만으로 앞에 오지 않는다(pvRaise)
  w.on('blur', () => { w._blurAt = Date.now(); });
  w.on('focus', () => { (w._editing || (w._finding && w._headIn) ? w.webContents : wc).focus(); w.webContents.executeJavaScript('active(true); 0').catch(() => {}); }); // 주소를 고치는 중이면 머리 줄에. 찾는 중이면 마지막으로 쓰던 쪽에
  w.webContents.on('focus', () => { w._headIn = true; });
  wc.on('focus', () => { w._headIn = false; pvShareClose(w); }); // 내용을 누르면 공유 카드를 닫는다
  w.on('blur', () => w.isDestroyed() || w.webContents.executeJavaScript('active(false); 0').catch(() => {}));
  w.on('page-title-updated', (e) => e.preventDefault()); // 창 제목은 내용 페이지 제목으로만
  w.on('will-move', () => pvDragStart(w)); // 사람이 끌 때만 온다(setPosition 등은 아님)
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
    else if (a.startsWith('share:')) pvShareOpen(w, a.slice(6));
    else if (a === 'hdown') pvShareClose(w);
    else if (a === 'edit:1') { w._editing = true; w.webContents.focus(); }
    else if (a === 'edit:0') { w._editing = false; if (w.isFocused()) wc.focus(); }
    else if (a.startsWith('go:')) pvGo(w, a.slice(3));
    else if (a === 'find:1') { w._finding = true; w.webContents.focus(); layout(); }
    else if (a.startsWith('find:0')) { w._finding = false; w._findQ = null; wc.stopFindInPage('keepSelection'); layout(); if (a === 'find:0' && w.isFocused()) wc.focus(); }
    else if (a.startsWith('fq:')) { const i = a.indexOf(':', 3); if (w._finding) pvFindStep(w, +a.slice(3, i), a.slice(i + 1)); }
  });
  wc.on('found-in-page', (_e, r) => { if (w._finding && r.finalUpdate) pvFindCount(w, r.matches ? `${r.activeMatchOrdinal}/${r.matches}` : '없음', !r.matches); });
  wc.on('did-navigate', () => { if (w._finding) { w._findQ = null; pvFindCount(w, ''); } }); // 다른 페이지로 가면 다시 처음부터
  wc.on('did-navigate', () => { pvShareClose(w); pvHeadSync(w); });
  wc.on('did-navigate-in-page', () => pvHeadSync(w));
  wc.on('page-title-updated', (_e, t) => { if (!w.isDestroyed()) { w.setTitle(t); pvHeadSync(w); sendPreviews(); } });
  previews.add(w);
  pvPin(w, true); // 기본은 Garden 위에 고정(2026-11-07 사용자 결정: 안 하면 다른 앱에 다녀올 때마다 뒤로 숨는다). 머리 줄 핀으로 풀 수 있다
  w.on('closed', () => { clearInterval(w._dragT); previews.delete(w); sendPreviews(); if (!wc.isDestroyed()) wc.close(); if (w._pop && !w._pop.v.webContents.isDestroyed()) w._pop.v.webContents.close(); });
  // 페이지가 스스로 닫히면(window.close: 한 페이지짜리 창은 닫을 수 있다) 내용만 사라지고 창이 빈 채 남아, 창을 읽던 곳이 멈췄다
  // (2026-12-24 Notion Google 로그인 창, 'Object has been destroyed'). 창도 닫는다
  wc.once('destroyed', () => { if (!w.isDestroyed()) w.close(); });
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
    if (c === w.webContents && (w._editing || w._finding)) return;
    e.preventDefault();
    if (w._finding) return w.webContents.executeJavaScript('find(false); 0').catch(() => {}); // 찾는 중이면 찾기부터 닫는다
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
const { htmlEsc, mdBody, mdDoc, MD_LIMIT } = require('./md-page'); // 마크다운·JSON 문서 페이지(폰의 파일 보기와 같이 쓴다)
async function loadMd(w, file) {
  const src = await fs.promises.readFile(file, 'utf8').catch(() => null);
  if (w.isDestroyed()) return;
  if (src == null || src.length > MD_LIMIT(file)) return w._wc.loadURL(pathToFileURL(file).href); // 못 읽거나 너무 크면 글자 그대로
  const page = (body, raw) => 'data:text/html;charset=utf-8,' + encodeURIComponent(mdDoc({ file, body, raw, meta: true, font: pathToFileURL(path.join(__dirname, 'renderer/fonts/D2Coding.ttf')).href }));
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
  pvTimer = setTimeout(() => send('previews', [...previews].filter((w) => !w.isDestroyed() && !w._wc.isDestroyed()).map((w) => ({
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
// raise = 앞으로 가져오기만(다른 시스템·전체 보기에서 눌러 숨어 있던 창들이 막 다시 뜬 때: 맨 위라도 접지 않는다)
ipcMain.on('preview:toggle', (_e, id, r, tuck, raise) => {
  const w = [...previews].find((p) => p.id === id);
  if (!w || w.isDestroyed() || !win) return;
  const c = win.getContentBounds();
  const icon = { x: Math.round(c.x + r.x), y: Math.round(c.y + r.y), width: Math.max(8, Math.round(r.w)), height: Math.max(8, Math.round(r.h)) };
  if (pvBusy) return; // 움직이는 중에 또 누르면 무시
  const done = () => { pvBusy = false; };
  if (tuck) { if (w.isVisible() && !w.isMinimized()) { pvBusy = true; tuckPreview(w, icon).catch(() => {}).finally(done); } }
  else if (w.isMinimized()) { w.restore(); w.focus(); }
  else if (!w.isVisible()) { pvBusy = true; expandPreview(w, icon).catch(() => {}).finally(done); }
  else if (!raise && pvIsFront(w)) { pvBusy = true; tuckPreview(w, icon).catch(() => {}).finally(done); }
  else { pvRaise(w); w.focus(); }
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
  else if (action === 'find') pvFind(w, arg);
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
/* 채팅 말풍선의 그림(보낸 사진·도구 결과)은 기록에서 꺼낸 data: 주소라 파일이 없다(2026-12-21 사용자 요청: 눌러서 크게 보고 싶다).
   누르는 순간 임시 폴더에 파일로 써서 답 속 그림처럼 미리보기 창으로 연다. 따로 모아 두지 않는다:
   같은 그림은 같은 폴더(내용 해시)라 다시 눌러도 늘지 않고, 오래 안 쓴 임시 파일은 macOS가 지운다 */
const PIC_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
ipcMain.handle('chat:openPic', async (_e, url, n) => {
  url = String(url || '');
  const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,/.exec(url);
  if (!m || url.length > 40e6) return false;
  const buf = Buffer.from(url.slice(m[0].length), 'base64');
  if (!buf.length) return false;
  const hash = require('crypto').createHash('sha1').update(buf).digest('hex').slice(0, 16);
  const dir = path.join(app.getPath('temp'), 'garden-pics', hash);
  const num = String(n ?? '').replace(/\D/g, '').slice(0, 4);
  const file = path.join(dir, `그림${num ? ` ${num}` : ''}.${PIC_EXT[m[1]]}`);
  try {
    if (!fs.existsSync(file)) {
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(file, buf);
    }
  } catch { return false; }
  openLink(pathToFileURL(file).href);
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
  // ⌘클릭(background-tab)은 기본 브라우저로.
  // 로그인 팝업(2026-12-24 사용자 피드백: Notion의 Google 로그인이 '팝업이 차단되어 있을 수 있습니다'로 멈췄다): 웹 페이지가 window.open에
  // 크기를 주어 띄운 창(new-window)은 미리보기 창이 아니라 진짜 팝업으로 열어 원래 페이지와 이어 둔다(opener). 미리보기 창으로 열면
  // window.open이 null이라 사이트가 막힌 줄 알고, 열린 창도 opener가 없어 스스로 닫혔다. 링크·크기 없는 새 창은 그대로 미리보기 창
  contents.setWindowOpenHandler(({ url, disposition }) => {
    const page = contents.getType() === 'webview' || isPreview(contents) || isPopup(contents);
    if (page && disposition === 'new-window' && (isWebUrl(url) || url === 'about:blank')) return { action: 'allow', overrideBrowserWindowOptions: popupOpts(contents) };
    if (page) openLink(url, contents, disposition === 'background-tab');
    else if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('did-create-window', (w) => { popups.add(w); w.once('closed', () => popups.delete(w)); });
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
   저장 규칙(설정 폴더 memos/<id>.md, 사본, 못 읽으면 쓰지 않음)은 src/memos.js: 폰(문)도 같은 것을 쓴다 */
let memos = null;
const memosOf = () => (memos ||= createMemos({ dir: () => path.join(path.dirname(settings.file), 'memos'), backupDir: path.join(app.getPath('userData'), 'memos'), valid: (id) => !!systemOf(id) }));
ipcMain.handle('memo:get', (_e, id) => memosOf().get(id));
ipcMain.handle('memo:set', (_e, id, text) => memosOf().write(id, text));
ipcMain.on('memo:saveSync', (e, id, text) => { e.returnValue = memosOf().write(id, text); }); // 창이 닫힐 때(beforeunload)
ipcMain.handle('memo:list', () => memosOf().list()); // 메모가 있는 시스템들 (상단 바 연필 버튼의 점)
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
   Garden ↔ 셸은 userData의 유닉스 소켓 하나. 터미널은 터미널 호스트가 들어 앱보다 오래 살므로(앱을 다시 켜도 그 셸이 그대로) 늘 같은 주소다.
   앱이 꺼져 있으면 소켓이 없어 셸의 open은 macOS open 그대로. (예전엔 Garden마다 pid로 따로였다: npm start Garden은 이제 설치본의 소켓을 이어받는다) */
let gsh = null;
function gardenShell() {
  if (gsh) return gsh;
  const root = path.join(app.getPath('userData'), 'shell'), bin = path.join(root, 'bin'), zdot = path.join(root, 'zdot');
  const sock = path.join(root, 'open.sock');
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

/* 터미널(2026-11-24 사용자 결정: 터미널·채팅 세션은 Garden Gate 쪽이 들고 맥 앱과 폰은 붙어서 화면만).
   셸(pty)은 따로 도는 작은 터미널 호스트(remote/termhost.js)가 든다. 앱은 붙어서 화면만 그리므로, 앱을 끄거나 다시 켜도(업데이트)
   터미널과 그 안의 Claude가 끊기지 않는다. 다시 붙으면 지난 화면(replay)을 받아 다시 그린다(renderer가 그 사이 답은 보내지 않는다) */
const TERM_SOCK = path.join(app.getPath('userData'), 'remote', 'term.sock'); // rDir()는 아래에서 정의된다
const termc = createTermClient({
  sockPath: TERM_SOCK,
  onData: (id, data) => send('pty:data', id, data),
  onExit: (id, code) => { termPids.delete(id); send('pty:exit', id, code); },
  log: (...a) => console.log('[터미널]', ...a),
});
const termCall = (m, ...a) => termc.call(m, ...a).catch((e) => { console.error('[터미널]', m, e.message); return null; });
// 폰이 이어 쓰는 터미널(원격 접속 6-2a): 터미널 id → 기기 이름. 그동안 맥은 크기 바꾸기·입력을 보내지 않고 '폰에서 쓰는 중'을 덮는다
const termHeld = new Map();
function setTermHeld(tid, by) {
  if (by) termHeld.set(tid, by); else termHeld.delete(tid);
  send('term:held', tid, by || null);
}
ipcMain.handle('term:holders', () => Object.fromEntries(termHeld));
ipcMain.handle('term:back', (_e, tid) => agentCall('termBack', tid).catch(() => false)); // '맥에서 이어 하기'
ipcMain.handle('pty:spawn', async (_e, id, cols, rows, tone) => {
  const cwd = cwdOf(id), env = gardenEnv(shellEnv(), id);
  // 터미널 바탕이 밝은지 어두운지 알려 준다 (Claude Code 테마 'Auto (match terminal)' 등이 읽는다. xterm은 OSC 11 질의에도 답한다)
  env.COLORFGBG = tone === 'dark' ? '15;0' : '0;15';
  // Dock 실행 시 .zshrc PATH를 못 받으므로 login shell로 실행
  // 폰이 이어 쓰는 중이면 크기를 주지 않는다(주면 호스트가 맥 크기로 바꿔 폰 화면이 흐트러진다)
  const size = termHeld.has(id) ? {} : { cols: cols || 80, rows: rows || 24 };
  const r = await termCall('open', id, { cwd, env, ...size, file: '/bin/zsh', args: ['-l'] });
  if (!r) { send('pty:exit', id, -1); return false; }
  termPids.set(id, r.pid);
  if (r.replay) send('pty:replay', id, r.replay); // 앱을 다시 켜서 다시 붙음: 지난 화면
  return true;
});

ipcMain.on('pty:write', (_e, id, data) => { if (!termHeld.has(id)) termCall('write', id, data); });
// 지금 터미널 맨 앞에서 돌고 있는 프로그램 이름 (셸 프롬프트면 zsh)
// 터미널에서 돌고 있는 claude: 셸의 자손 프로세스 중 Claude Code가 ~/.claude/sessions/<pid>.json을 남긴 것
// → { pid, sessionId, status('busy'|'idle') }. 대화를 터미널 ↔ 채팅으로 옮길 때 쓴다
function ptyClaude(id) {
  const shellPid = termPids.get(id);
  if (!shellPid) return null;
  let rows;
  try { rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number)); } catch { return null; }
  const kids = new Map();
  for (const [pid, ppid] of rows) kids.set(ppid, [...(kids.get(ppid) || []), pid]);
  const todo = [...(kids.get(shellPid) || [])];
  while (todo.length) {
    const pid = todo.shift();
    try {
      const info = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'sessions', `${pid}.json`), 'utf8'));
      if (info.sessionId && !info.parkedJobId) return { pid, sessionId: info.sessionId, status: info.status || 'idle' };
      // 대화를 백그라운드로 보낸 창: 그 대화(새 ID)와 상태는 백그라운드 세션 쪽(job). 창을 꺼도 그 세션이 대화를 들고 있다
      if (info.parkedJobId) { const bg = parkedConv(info.parkedJobId); return { pid, sessionId: bg?.sid || null, status: bg?.status || 'idle', job: info.parkedJobId }; }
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
  tray = new Tray(trayIcon(!!trayData.wait));
  if (trayData.title) tray.setTitle(' ' + trayData.title, { fontType: 'monospacedDigit' }); // Gate가 그리다 앱이 이어받을 때
  tray.setToolTip('Garden');
  tray.on('click', trayMenu);
  tray.on('right-click', trayMenu);
}
// 앱이 꺼져 있을 때 Garden Gate 패널에서 누른 Claude 줄: 켜진 화면이 가져가 그 시스템으로 간다
ipcMain.handle('tray:pending', () => (gateRunning() ? agentCall('takeGo').catch(() => null) : null));
ipcMain.on('tray:set', (_e, d) => {
  if (!d) return;
  if (bubbleCur?.kind === 'wait' && !d.rows.some((r) => r.st === 'wait' && r.id === bubbleCur.id)) bubbleHide(); // 기다림이 풀림(다른 데서 허락함 등)
  if (gateRunning() || !tray) { // Garden Gate가 메뉴 막대를 그린다(문을 거쳐 보낸다)
    trayData = d;
    if (gateRunning()) agentCall('tray', d).catch(() => {});
    return;
  }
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
// 정기 작업 알림(Garden Gate가 시스템의 jobs.mjs에서 받아 넘긴다): Garden을 보고 있으면 앱 안 알림, 아니면 말풍선.
// 누르면 그 시스템 대시보드를 알림이 준 해시(#…)로
function jobNote(d) {
  if (!d?.id) return;
  if (BrowserWindow.getFocusedWindow()) { send('job-note', d); return; }
  bubbleShow({ kind: 'note', id: d.id, name: d.name || d.id, text: d.title || '', detail: d.body || '', path: d.path || '' });
}
function jobGo(id, p) {
  if (!win || win.isDestroyed()) return;
  trayGo();
  win.webContents.send('job-go', id, p || '');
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
  // skipTransformProcessType: 그냥 부르면 Electron이 전체 화면 위에 띄우려고 앱을 Dock 없는 앱(UIElement)으로 바꾸고 되돌리지 않는다
  // (2026-11-28 사용자 피드백: Garden이 켜져 있는데 Dock 아이콘 아래 점이 가끔 사라졌다 = 첫 말풍선 뒤로 내내). 패널 창이라 바꾸지 않아도 전체 화면 위에 뜬다(시험 앱으로 확인)
  bubble.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  bubble.loadFile(path.join(__dirname, 'bubble', 'bubble.html'));
  bubble.on('closed', () => { bubble = null; bubbleCur = null; });
  return bubble;
}
function bubbleShow(d) {
  if (!d || BrowserWindow.getFocusedWindow()) return; // Garden(미리보기 창 포함)을 보고 있으면 독의 섬이 알린다
  // 메뉴 막대가 꽉 차면 macOS가 아이콘을 화면 밖에 숨긴다(bounds가 어느 화면에도 없다, 2026-11-16 이 맥에서 x -3217로 확인).
  // 그럴 땐 지금 쓰는 화면(마우스가 있는 곳)의 왼쪽 위에 꼬리 없이(오른쪽 위는 macOS 알림 배너 자리라 겹친다, 같은 날 사용자 결정)
  // 메뉴 막대 아이콘 자리: 앱이 그리면 Tray, Garden Gate가 그리면 Gate가 알려 준 자리
  const b = tray ? tray.getBounds() : agentState?.gate?.frame || { x: 0, y: 0, width: 0, height: 0 }, cx = b.x + b.width / 2, cy = b.y + b.height / 2;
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
  if (!bubbleHover && bubbleCur) bubbleT = setTimeout(bubbleHide, ms ?? (bubbleCur.kind === 'wait' || bubbleCur.kind === 'note' ? 8000 : 4000)); // 기다림·정기 작업 알림은 8초, 끝남은 4초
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
  if (d?.kind === 'note') jobGo(d.id, d.path);
  else if (d) trayGo(d.id, d.kind);
});
ipcMain.on('bubble:close', () => bubbleHide());
ipcMain.on('bubble:hover', (_e, on) => { bubbleHover = on; if (on) clearTimeout(bubbleT); else bubbleTimer(2500); });
ipcMain.handle('claude:status', async () => {
  // 앱을 다시 켠 뒤 아직 안 연 터미널도 Garden 터미널로 보이게: 호스트가 떠 있으면(소켓이 있으면) 붙어서 목록을 받는다
  if (!termc.ready() && fs.existsSync(TERM_SOCK)) await termc.connect().catch(() => {});
  if (termc.ready()) for (const t of (await termCall('list')) || []) termPids.set(t.tid, t.pid);
  const dir = path.join(os.homedir(), '.claude', 'sessions');
  const skip = new Set([...helperPids, ...[...chats.values()].map((w) => w.pid).filter(Boolean)]);
  let list = [];
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!/^\d+\.json$/.test(f)) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        // parkedJobId = 그 창의 대화를 백그라운드(claude agents)로 보냈다: 그 창의 상태는 보낼 때(작업 중)에 멈춰 있어 뺀다(2026-11-29,
        // 1시간 반 넘게 작업 중으로 남았다. Claude Code도 그 대화의 프로세스로 치지 않는다. 문 agent.js SESS_DIR 위와 같다)
        if (j.pid && j.cwd && !j.parkedJobId && !skip.has(j.pid) && alive(j.pid)) list.push(j);
      } catch {}
    }
  } catch { return []; }
  if (!list.length) return [];
  // 어느 Garden 터미널의 자손인지
  const owner = new Map();
  try {
    const up = new Map(execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number)));
    const ptyOf = new Map([...termPids].map(([id, pid]) => [pid, id]));
    for (const j of list) for (let x = j.pid, n = 0; x > 1 && n < 30; x = up.get(x), n++) if (ptyOf.has(x)) { owner.set(j.pid, ptyOf.get(x)); break; }
  } catch {}
  return list.map((j) => ({
    pid: j.pid, sessionId: j.sessionId, cwd: j.cwd, status: j.status || 'idle', waitingFor: j.waitingFor,
    // 이름: /rename·claude agents 세션 이름(자동으로 붙은 'derived'는 폴더 이름이라 뺀다). bg = claude agents가 띄운 세션(데몬 아래라 터미널의 자손이 아니다)
    since: j.statusUpdatedAt || j.startedAt, name: j.nameSource === 'derived' ? undefined : j.name, termId: owner.get(j.pid), bg: j.kind === 'bg',
  }));
});
const imgFound = new Map(); // 키 → { at, p: Promise<경로|null> } (찾기는 chat-core findImage, 폰 문도 함께 쓴다)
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
  if (!termPids.has(id) || !pid) return false;
  for (let round = 0; round < 3 && alive(pid); round++) {
    await termCall('write', id, '\x03');
    await new Promise((r) => setTimeout(r, 150));
    await termCall('write', id, '\x03');
    for (let i = 0; i < 15 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  }
  return !alive(pid);
});
// 백그라운드 세션(claude agents) 멈추기: 대화는 기록에 남는다(`claude stop <id>`, 2.1.332 시험에서 1초 안에 끝남). 대화를 채팅으로 옮길 때
ipcMain.handle('claude:stopJob', (_e, id, job) => new Promise((resolve) => {
  if (!JOB_RE.test(job || '')) return resolve(false);
  const p = spawn('/bin/zsh', ['-l', '-c', `exec claude stop ${job}`], { cwd: cwdOf(id), env: shellEnv(), stdio: 'ignore' });
  const t = setTimeout(() => p.kill(), 20000);
  p.on('error', () => { clearTimeout(t); resolve(false); });
  p.on('exit', async () => {
    clearTimeout(t);
    for (let i = 0; i < 30 && parkedConv(job); i++) await new Promise((r) => setTimeout(r, 100));
    resolve(!parkedConv(job));
  });
}));
ipcMain.handle('pty:fg', (_e, id) => (termPids.has(id) ? termCall('fg', id) : null));
ipcMain.on('pty:resize', (_e, id, cols, rows) => { if (cols > 0 && rows > 0 && termPids.has(id) && !termHeld.has(id)) termCall('resize', id, cols, rows); });
// 터미널 끄기(시스템 끄기·⌘W): 호스트의 셸을 끈다
ipcMain.on('pty:kill', (_e, id) => { termPids.delete(id); termCall('kill', id); });

/* ---------- 채팅 모드 (실험): claude headless를 stream-json으로 주고받는다 ---------- */

// 대화마다 프로세스 하나를 띄워 두고 메시지를 한 줄씩 보낸다. 끊긴 뒤에는 session id로 이어간다
// 키 = '<시스템 id>~c<번호>'(화면이 대화마다 붙인다). 2026-11-14 사용자 요청: 답하는 중에 다른 대화로 넘어가면 하던 일이 끊겼다(시스템마다 프로세스가 하나라서)
// 모드(권한)·모델·노력은 채팅 하단에서 고른다(opts). 바꾸면 프로세스를 내렸다가 다음 메시지에 새 옵션 + --resume으로 이어간다
// 허용 목록에 없는 도구는 --permission-prompt-tool stdio로 control_request(can_use_tool)가 오고, 화면의 허용·거부 카드가 control_response로 답한다
// 띄우는 명령·기록 읽기는 Garden Gate의 문(폰 채팅)과 함께 쓴다(chat-core.js)
const { createMemos } = require('./memos');
const { chatCommand, sessionFile, cleanupDays, tailTitle, historyOf, recentConvs, termSids, parkedConv, JOB_RE, agentOut, harnessTurn, humanIn, findImage } = require('./chat-core');
const sysOfKey = (key) => String(key).replace(/~c\d+$/, '');
/* 채팅 claude도 호스트가 든다(6-1c, 2026-11-24 사용자 결정): userData/remote/chat.sock의 호스트(터미널과 같은 termhost.js, 따로 띄운다).
   앱을 끄거나 다시 켜도 답하는 중인 대화는 호스트에서 계속 돈다. 다시 켜면 화면이 chat:live로 그 대화를 찾아 붙고,
   기록을 그 요청까지만 되살린 뒤 chat:replay로 그 답의 놓친 부분(허락 카드 포함)을 다시 그린다.
   호스트 이름(hk)은 프로세스마다 따로: 옵션을 바꾸거나 '바로 보내기'로 같은 대화의 프로세스를 끄고 바로 새로 띄우면 옛 것과 겹친다 */
const CHAT_SOCK = path.join(app.getPath('userData'), 'remote', 'chat.sock');
const chatByHost = new Map(); // 호스트 이름 → 대화 키
const chatLine = new Map();   // 호스트 이름 → { buf, hold: 다시 붙을 때 replay 전까지 모은 출력, skip: 이미 답한 허락 요청 id }
let chatN = 0;
const chatc = createTermClient({
  sockPath: CHAT_SOCK,
  onPout: (hk, data, end) => chatOut(hk, data, end),
  onPexit: (hk, code, err) => chatGone(hk, code, err),
  log: (...a) => console.log('[채팅 호스트]', ...a),
});
function chatHandle(key, hk, ready) {
  const w = { key, hk, pid: null, q: Promise.resolve(ready).then((r) => { if (r?.pid) w.pid = r.pid; }).catch(() => {}) };
  w.call = (m, ...a) => { w.q = w.q.then(() => chatc.call(m, hk, ...a)).catch(() => {}); return w.q; };
  w.write = (str) => { w.q = w.q.then(() => chatc.pwrite(hk, str)).catch(() => {}); return w.q; }; // 긴 줄은 나눠서(사진 여러 장)
  w.kill = () => { chatc.call('pkill', hk).catch(() => {}); };
  return w;
}
function chatProc(key, sessionId, opts = {}) {
  if (chats.has(key)) return chats.get(key);
  const id = sysOfKey(key);
  const hk = `${key}#${Date.now().toString(36)}${(++chatN).toString(36)}`;
  chatByHost.set(hk, key);
  chatLine.set(hk, { buf: '', hold: null });
  const ready = chatc.call('popen', hk, {
    file: '/bin/zsh', args: ['-l', '-c', 'exec ' + chatCommand(opts, sessionId)], cwd: cwdOf(id), env: gardenEnv(shellEnv(), id),
    meta: { key, sys: id, sessionId: sessionId || null, busy: false, perm: opts.perm || 'acceptEdits' }, // perm: 폰이 넘겨받을 때 권한 무시 프로세스에 보내지 않게
  }).catch((e) => { chatGone(hk, -1, e.message); return null; });
  const w = chatHandle(key, hk, ready);
  chats.set(key, w);
  return w;
}
// 호스트가 보낸 출력 → 줄마다 JSON. 다시 붙은 대화는 replay 전까지 모은다(hold)
function chatOut(hk, data, end) {
  const F = chatFollow.get(hk);
  if (F) { if (F.hold) F.hold.push([data, end]); else followFeed(hk, F, data); return; }
  const L = chatLine.get(hk);
  if (!L) return; // 이 앱이 띄우거나 이어받은 대화가 아님
  if (L.hold) { L.hold.push([data, end]); return; }
  chatFeed(hk, data);
}
function chatFeed(hk, data) {
  const L = chatLine.get(hk), key = chatByHost.get(hk);
  if (!L || !key) return;
  L.buf += data;
  let i;
  while ((i = L.buf.indexOf('\n')) >= 0) {
    const line = L.buf.slice(0, i);
    L.buf = L.buf.slice(i + 1);
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'stream_event') {
      // 글자 단위 조각만 넘긴다 (나머지는 완성된 assistant 메시지로 다시 온다)
      const d = o.event?.delta;
      if (o.event?.type === 'content_block_delta' && d?.type === 'text_delta') send('chat:event', key, { type: 'delta', text: d.text });
      continue;
    }
    if (o.type === 'control_request' && L.skip?.has(o.request_id)) continue; // 다시 그릴 때: 앱이 꺼지기 전에 이미 답한 허락
    agentMark(o);
    send('chat:event', key, o);
    const w = chats.get(key);
    // 서브 에이전트가 도는 동안은 차례가 끝나도(백그라운드) 작업 중: 호스트·앱 종료가 그 claude를 끄지 않게, 폰은 기다리게
    // (서브 에이전트만: 백그라운드로 띄운 셸(개발 서버 등)도 task_started가 오는데 끝나지 않을 수 있다)
    if (o.type === 'system' && (o.subtype === 'task_started' || o.subtype === 'task_progress') && o.tool_use_id && o.subagent_type) agentsOf(key).add(o.tool_use_id);
    if (o.type === 'system' && o.subtype === 'task_notification' && o.tool_use_id && agentsOf(key).delete(o.tool_use_id) && !chatWorking(key) && w?.hk === hk) w.call('pmeta', { busy: false });
    // 보내지 않았는데 일이 이어짐(Claude Code가 백그라운드 작업 알림으로 스스로 다음 차례를 시작함 등): 호스트에도 작업 중으로(2026-11-25: 일하는데 '쉼'이었다)
    if (o.type === 'assistant' && o.message?.model !== '<synthetic>' && !o.parent_tool_use_id && !chatBusy.has(key) && w?.hk === hk) { chatBusy.add(key); w.call('pmeta', { busy: true }); }
    if (o.type === 'system' && o.subtype === 'init' && o.session_id && w?.hk === hk) w.call('pmeta', { sessionId: o.session_id });
    // 이 앱이 본 기록 파일 시각 (기록은 결과 뒤에 조금 늦게 써질 수 있어 잠시 뒤에 잰다)
    if (o.type === 'result' && o.session_id) setTimeout(() => markSeen(key, o.session_id), 1000);
    if (o.type === 'result') {
      chatBusy.delete(key);
      if (w?.hk === hk) w.call('pmeta', { busy: chatWorking(key), sessionId: o.session_id || null });
    }
  }
}
function chatGone(hk, code, err) {
  const F = chatFollow.get(hk);
  if (F) { chatFollow.delete(hk); send('chat:followEnd', F.key); return; } // 폰 쪽 claude가 끝남(멈춤·쉬다 꺼짐·맥에서 보내며 넘겨받음)
  const key = chatByHost.get(hk);
  chatByHost.delete(hk);
  chatLine.delete(hk);
  if (!key) return;
  const current = chats.get(key)?.hk === hk; // 화면에서 끈 것(중지·바로 보내기)은 이미 새 프로세스로 넘어갔을 수 있다
  if (current) { chats.delete(key); chatBusy.delete(key); chatTasks.delete(key); }
  send('chat:exit', key, code, (err || '').trim(), current);
}
// content: 글자만이면 문자열, 이미지가 있으면 [{type:'image',…}, {type:'text',…}]
const chatBusy = new Set(); // 답하는 중인 채팅 키 (보낸 뒤 result 전까지)
const chatTasks = new Map(); // 채팅 키 → 도는 서브 에이전트(도구 id)
const agentsOf = (key) => chatTasks.get(key) || chatTasks.set(key, new Set()).get(key);
const chatWorking = (key) => chatBusy.has(key) || !!chatTasks.get(key)?.size;
// 에이전트 도구 결과를 읽어 화면에 붙여 준다(화면은 chat-core를 못 불러온다): 백그라운드로 띄움·보고·토큰·도구 수
function agentMark(o) {
  if (o.type !== 'user' || o.parent_tool_use_id || !Array.isArray(o.message?.content)) return;
  const rs = o.message.content.filter((b) => b.type === 'tool_result');
  if (rs.length !== 1) return;
  const b = rs[0], text = Array.isArray(b.content) ? b.content.map((x) => x.text || '').join('\n') : String(b.content ?? '');
  const a = agentOut(text, o.tool_use_result);
  if (a) o.garden_agent = a;
}
// 폰이 가진 같은 대화(6-2b, 호스트 meta.by = 'phone'): 진행 중이면 보내지 않고, 쉬는 중이면 끄고 맥 쪽에서 잇는다.
// 한 대화에 claude가 둘 뜨면 기록이 갈라진다
const chatSendQ = new Map(); // 대화 키 → 앞 메시지 처리(순서 지키기)
async function phoneOwned(sessionId) {
  if (!sessionId || !fs.existsSync(CHAT_SOCK)) return null;
  const list = (await chatc.call('plist').catch(() => null)) || [];
  return list.find((x) => x.meta?.by === 'phone' && x.meta.sessionId === sessionId) || null;
}
ipcMain.on('chat:send', (_e, key, content, sessionId, opts) => {
  const prev = chatSendQ.get(key) || Promise.resolve();
  const job = prev.then(async () => {
    if (!chats.has(key)) {
      // 폰이 가진 대화(차례, 2026-11-25 사용자 결정): 진행 중이면 보내지 않고(화면은 기다림으로), 쉬는 중이면 끄고 맥 쪽에서 --resume
      const ph = await phoneOwned(sessionId);
      if (ph?.meta.busy) { send('chat:exit', key, -1, `${ph.meta.devName || '폰'}에서 진행 중이에요. 끝나면 이어서 쓸 수 있어요`, true); send('chat:phone', sessionId); return; }
      if (ph) {
        await chatc.call('pkill', ph.key).catch(() => {});
        for (let i = 0; i < 30 && (await phoneOwned(sessionId)); i++) await new Promise((r) => setTimeout(r, 100));
      }
    }
    const fresh = !chatBusy.has(key); // 새 요청의 시작: 여기부터 다시 붙을 때 줄 출력(호스트의 pmark)
    chatBusy.add(key);
    const had = chats.get(key);
    const line = JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';
    const put = (w) => {
      if (fresh) { w.call('pmark'); w.call('pmeta', { busy: true, at: Date.now() }); }
      return w.write(line);
    };
    // 띄워 둔 claude가 호스트에 없으면(끝난 소식을 놓쳤다) 메시지가 조용히 버려졌다(2026-12-17): 새로 띄워 다시 보낸다.
    // 쓰다 끊긴 것이면 옛 claude는 호스트에 남아 있으니 끈다(2026-12-22: 같은 대화의 claude가 셋 떠 있었다)
    if ((await put(chatProc(key, sessionId, opts || {}))) !== true && had && chats.get(key) === had) {
      had.kill();
      chats.delete(key);
      chatByHost.delete(had.hk);
      chatLine.delete(had.hk);
      await put(chatProc(key, sessionId, opts || {}));
    }
  }).catch(() => {});
  chatSendQ.set(key, job);
  job.finally(() => { if (chatSendQ.get(key) === job) chatSendQ.delete(key); });
});
// 앱을 다시 켰을 때: 호스트에서 답하는 중이던 대화를 이어받는다(쉬던 대화의 claude는 끈다: 다음 메시지 때 --resume으로 다시 띄운다)
ipcMain.handle('chat:live', async () => {
  if (!fs.existsSync(CHAT_SOCK) || !(await chatc.connect().catch(() => false))) return [];
  const out = [];
  for (const x of (await chatc.call('plist').catch(() => null)) || []) {
    if (chatByHost.has(x.key)) continue;
    const m = x.meta || {};
    if (m.by === 'phone') continue; // 폰이 띄운 대화(6-2b): 문이 맡는다. 맥에서 그 대화에 보내면 chat:send가 정리한다
    if (!m.busy || !m.key || !m.sys || chats.has(m.key)) { chatc.call('pkill', x.key).catch(() => {}); continue; }
    chatByHost.set(x.key, m.key);
    chatLine.set(x.key, { buf: '', hold: [], skip: new Set(m.answered || []) });
    const w = chatHandle(m.key, x.key, { pid: x.pid });
    w.answered = [...(m.answered || [])];
    chats.set(m.key, w);
    chatBusy.add(m.key);
    // 그 요청에서 보낸 메시지 수(--replay-user-messages가 다시 알려 준 것): 화면은 기록을 그 앞까지만 되살리고 나머지는 replay로 그린다
    const r = await chatc.call('preplay', x.key).catch(() => null);
    let users = 0;
    for (const l of (r?.data || '').split('\n')) {
      if (!l.includes('"isReplay":true') || !l.startsWith('{"type":"user"')) continue;
      try { const o = JSON.parse(l); if (o.isReplay && !harnessTurn(o) && !(o.message?.content || []).some?.((b) => b.type === 'tool_result')) users++; } catch {} // 서브 에이전트 보고·작업 알림은 보낸 메시지가 아니다
    }
    out.push({ key: m.key, sys: m.sys, sessionId: m.sessionId || null, users });
    setTimeout(() => chatRelease(m.key), 30000); // 화면이 끝내 replay를 부르지 않으면(시스템이 없어짐 등) 모은 것을 풀어 준다
  }
  return out;
});
/* 폰이 쓰는 대화를 맥에서 따라 보기(6-2b, 2026-11-25 사용자 결정: 보기는 여러 곳·쓰기는 한 번에 한 쪽, 맥 채팅도 폰처럼 실시간으로).
   그 대화의 claude가 폰이 띄운 것(호스트 meta.by = 'phone')이면 맥은 붙어서 보기만 한다: 앱을 다시 켰을 때 다시 붙는 것과 같은 길
   (화면이 기록을 그 요청 앞까지 되살리고 chat:followReplay로 그 요청의 출력을 다시 그린 뒤 이어지는 출력).
   차례(같은 날 사용자 결정): 폰의 차례가 진행 중인 동안 맥은 기다리기만(보내기·허락·멈추기 없음, 점유된 테두리). 끝나면 맥에서 보내 이어 쓴다 */
const chatFollow = new Map(); // 호스트 이름 → { key, sid, buf, hold, skip }
function followFeed(hk, F, data) {
  F.buf += data;
  for (let i; (i = F.buf.indexOf('\n')) >= 0;) {
    const line = F.buf.slice(0, i);
    F.buf = F.buf.slice(i + 1);
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'stream_event') {
      const d = o.event?.delta;
      if (o.event?.type === 'content_block_delta' && d?.type === 'text_delta' && !o.parent_tool_use_id) send('chat:event', F.key, { type: 'delta', text: d.text });
      continue;
    }
    if (o.type === 'control_request' && F.skip.has(o.request_id)) continue;
    agentMark(o);
    send('chat:event', F.key, o);
  }
}
// 대화를 터미널로 옮기기 전에 폰이 가진 같은 대화의 claude를 끈다(쉬는 중일 때만). 남겨 두면 한 대화에 claude가 둘이 되어
// 기록이 갈라지고, 폰 알림이 둘의 상태를 번갈아 보며 '끝났어요'를 쌓았다(2026-11-27). 진행 중이면 false
ipcMain.handle('chat:freePhone', async (_e, sid) => {
  const ph = await phoneOwned(sid);
  if (!ph) return true;
  if (ph.meta.busy) return false;
  await chatc.call('pkill', ph.key).catch(() => {});
  for (let i = 0; i < 30 && (await phoneOwned(sid)); i++) await new Promise((r) => setTimeout(r, 100));
  return true;
});
ipcMain.handle('chat:follow', async (_e, key, sid) => {
  if (!sid || chats.has(key)) return null;
  const ph = await phoneOwned(sid);
  if (!ph) return null;
  if (chatFollow.get(ph.key)?.key === key) return { already: true };
  for (const [hk, f] of chatFollow) if (f.key === key) chatFollow.delete(hk);
  const r = await chatc.call('preplay', ph.key).catch(() => null);
  let users = 0; // 그 요청에서 보낸 메시지 수: 화면은 기록을 그 앞까지만 되살린다(chat:live와 같다)
  for (const l of (r?.data || '').split('\n')) {
    if (!l.includes('"isReplay":true') || !l.startsWith('{"type":"user"')) continue;
    try { const o = JSON.parse(l); if (o.isReplay && !harnessTurn(o) && !(o.message?.content || []).some?.((b) => b.type === 'tool_result')) users++; } catch {}
  }
  chatFollow.set(ph.key, { key, sid, buf: '', hold: [], skip: new Set(ph.meta.answered || []) });
  setTimeout(() => followRelease(key, false), 30000); // 화면이 끝내 부르지 않으면 모은 것을 풀어 준다
  return { users, busy: !!ph.meta.busy, by: ph.meta.devName || '폰' };
});
// replay = 그 요청의 지난 출력을 다시 그린다(폰이 답하는 중일 때). 아니면 모은 것 중 새 것만
async function followRelease(key, replay) {
  const e = [...chatFollow].find(([, f]) => f.key === key && f.hold);
  if (!e) return false;
  const [hk, F] = e;
  const r = await chatc.call('preplay', hk).catch(() => null);
  const held = F.hold || [];
  F.hold = null;
  if (r && replay) followFeed(hk, F, r.data);
  for (const [d, end] of held) {
    if (r && end <= r.end) continue;
    const start = end - d.length;
    followFeed(hk, F, r && start < r.end ? d.slice(r.end - start) : d);
  }
  return true;
}
ipcMain.handle('chat:followReplay', (_e, key, replay) => followRelease(key, !!replay));
const followHk = (key) => [...chatFollow].find(([, f]) => f.key === key)?.[0] || null;

// 이어받은 대화의 그 답(마지막 요청 뒤)을 다시 그린다. 그사이 모은 출력은 replay에 든 만큼 빼고 잇는다
async function chatRelease(key) {
  const w = chats.get(key), L = w && chatLine.get(w.hk);
  if (!L?.hold) return false;
  const r = await chatc.call('preplay', w.hk).catch(() => null);
  const held = L.hold || [];
  L.hold = null;
  if (r) chatFeed(w.hk, r.data);
  for (const [d, end] of held) {
    if (r && end <= r.end) continue;
    const start = end - d.length;
    chatFeed(w.hk, r && start < r.end ? d.slice(r.end - start) : d);
  }
  return true;
}
ipcMain.handle('chat:replay', (_e, key) => chatRelease(key));

// 대화 이름 바꾸기: Claude Code의 /rename과 같은 줄을 기록 끝에 붙인다 → 터미널 claude --resume 목록·작업 로그에도 같은 이름
ipcMain.handle('chat:rename', async (_e, sessionId, title) => {
  const f = sessionFile(sessionId), t = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (!f || !t) return false;
  try { await fs.promises.appendFile(f, JSON.stringify({ type: 'custom-title', customTitle: t, sessionId }) + '\n'); return true; } catch { return false; }
});
// 채팅 대화 목록(2026-11-25 사용자와 정함: 폰·터미널에서 시작한 대화도 맥 목록에, 폰 목록과 같은 것):
// 그 시스템의 최근 기록 30개 + 맥 목록에 있던 대화(keep). 터미널에서 열려 있는지·폰이 가진 claude인지(작업 중이면 맥은 따라 보기만)도 함께
ipcMain.handle('chat:list', async (_e, id, keep) => {
  const s = systemOf(id);
  if (!s?.cwd) return null;
  const days = cleanupDays(), inTerm = termSids(), ph = new Map();
  if (fs.existsSync(CHAT_SOCK)) for (const x of (await chatc.call('plist').catch(() => null)) || []) if (x.meta?.by === 'phone' && x.meta.sessionId) ph.set(x.meta.sessionId, { busy: !!x.meta.busy, by: x.meta.devName || '폰' });
  return (await recentConvs(s.cwd, { keep: Array.isArray(keep) ? keep : [] })).map((x) => ({
    id: x.sid, title: x.title, named: x.named, mtime: x.at, left: Math.max(0, Math.ceil((x.at + days * 86400000 - Date.now()) / 86400000)),
    term: inTerm.has(x.sid), phone: ph.get(x.sid) || null,
  }));
});
ipcMain.handle('chat:exists', async (_e, ids) => {
  const days = cleanupDays();
  const out = await Promise.all((ids || []).map(async (id) => {
    const f = sessionFile(id);
    if (!f) return null;
    const mtime = fs.statSync(f).mtimeMs;
    return { id, mtime, left: Math.max(0, Math.ceil((mtime + days * 86400000 - Date.now()) / 86400000)), title: await tailTitle(f) };
  }));
  return out.filter(Boolean);
});
// 저장된 대화 다시 보기: ~/.claude/projects/<폴더>/<세션id>.jsonl을 말풍선용으로(chat-core.js, 폰 채팅도 같은 것)
ipcMain.handle('chat:history', (_e, sessionId) => historyOf(sessionId));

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
  const w = chats.get(key);
  // 답한 허락은 호스트에 적어 둔다: 앱을 다시 켜 그 답을 다시 그릴 때 이미 답한 카드를 띄우지 않게
  if (w) { (w.answered ||= []).push(requestId); w.call('pmeta', { answered: w.answered.slice(-50) }); }
  w?.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } }) + '\n');
  if (w && agentReady()) agentCall('chatAnswered', w.hk, requestId).catch(() => {}); // 폰에 떠 있는 같은 카드를 닫는다(6-2b)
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
// 같은 대화를 터미널 등 다른 곳에서 이어갔는지: 이 앱이 마지막으로 본 뒤 기록 파일에 사람이 보낸 말이 붙었으면
// 띄워 둔 claude(예전 기억 그대로)를 내리고 true. 다음 메시지는 --resume으로 최신 기록부터 잇는다.
// 예전엔 파일 수정 시각만 봐서, 백그라운드 서브 에이전트가 도는 동안 그 claude가 직접 적는 줄(data-flow-records 등)도
// 다른 곳으로 알고 claude를 내렸다. 서브 에이전트가 함께 꺼져 말을 걸 때마다 '이어서'로 다시 시작했다(2026-12-08 사용자 피드백)
const chatSeen = new Map(); // 대화 키 → 기록 파일 크기(기록은 뒤에 붙기만 한다)
const sizeOf = (sid) => { try { const f = sessionFile(sid); return f ? fs.statSync(f).size : 0; } catch { return 0; } };
const markSeen = (key, sid) => { const n = sizeOf(sid); if (n) chatSeen.set(key, n); };
ipcMain.on('chat:seen', (_e, key, sid) => markSeen(key, sid));
ipcMain.handle('chat:stale', async (_e, key, sid) => {
  const f = sessionFile(sid), seen = chatSeen.get(key);
  if (!f || seen == null) return false;
  let size;
  try { size = (await fs.promises.stat(f)).size; } catch { return false; }
  if (size === seen) return false;
  let moved = size < seen || size - seen > 8e6; // 줄었거나(다시 쓰임) 아주 많이 붙었으면 읽지 않고 다른 곳으로 본다
  if (!moved) {
    try {
      const h = await fs.promises.open(f, 'r');
      try { const b = Buffer.alloc(size - seen); await h.read(b, 0, b.length, seen); moved = humanIn(b.toString('utf8')); } finally { await h.close(); }
    } catch { return false; }
  }
  chatSeen.set(key, size);
  if (!moved) return false;
  const p = chats.get(key);
  if (p) { chats.delete(key); chatBusy.delete(key); chatTasks.delete(key); p.kill(); }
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
    let text = null;
    try { text = String(JSON.parse(out).result || ''); } catch {}
    if (text && agentReady()) agentCall('usage', text).catch(() => {}); // 폰 첫 화면의 링도 같은 값(문이 들고 있다)
    resolve(text);
  });
}));
// 컨텍스트 구성: 대화를 갈래로 열어(--fork-session) /context만 실행한다. 기록을 남기지 않아 원래 대화는 그대로 (모델 호출 없음, 약 6초)
// sessionId가 null이면 대화 없이 실행해 자동 요약 창(분모)만 본다(약 3초). 채팅과 같은 폴더·설정으로: MCP를 빼면(--strict-mcp-config) 창이 400k → 1M으로 달라졌다(2.1.341)
ipcMain.handle('chat:context', (_e, id, sessionId, model) => new Promise((resolve) => {
  if (sessionId !== null && !/^[0-9a-f-]{36}$/.test(sessionId || '')) return resolve(null);
  const m = /^[\w.-]{1,40}$/.test(model || '') ? ` --model ${model}` : '';
  const from = sessionId ? ` --resume ${sessionId} --fork-session` : '';
  const p = spawn('/bin/zsh', ['-l', '-c', `exec claude -p${from} --no-session-persistence --output-format json${m} /context`], { cwd: cwdOf(id), env: shellEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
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
  for (const [hk, f] of chatFollow) if (f.key === key) chatFollow.delete(hk); // 따라 보던 것은 떨어지기만(폰 쪽 claude는 그대로)
  const p = chats.get(key);
  if (!p) return;
  chats.delete(key);
  chatBusy.delete(key);
  chatTasks.delete(key);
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

/* ---------- 서버형: Garden이 직접 띄우는 서버 · .server.json · 고정 URL ----------
   켜고 끄는 코드는 servers.js(Garden Gate와 함께 쓴다). 서버의 주인은 늘 켜진 Garden Gate(메뉴 막대 앱이 띄우는 문, remote/agent.js)라
   앱은 "이 시스템 볼게(start) / 이제 안 봐(release)"만 알린다. 끄면 예전처럼 앱이 직접 켜고 끈다 */
const { createServers } = require('./servers');
let localServers = null;
const local = () => (localServers ||= createServers({ portsFile: path.join(app.getPath('userData'), 'system-ports.json'), env: shellEnv }));

// 아이폰 연결이 켜져 있으면 문에게 맡긴다(앱을 막 켰을 때는 문 연결을 3초까지 기다린다). 앱이 이미 직접 켠 서버는 앱이 마저 다룬다
let agentGrace = 0; // 문을 기다렸는데 안 됐으면 30초 동안은 기다리지 않는다(화면이 서버 상태를 자주 묻는다)
async function useAgent(id) {
  if (local().owned.has(id)) return false;
  if (agentReady()) return true;
  if (Date.now() < agentGrace) return false;
  const ok = await agentReadyWait(3000);
  if (!ok) agentGrace = Date.now() + 30000;
  return ok;
}
ipcMain.handle('server:start', async (_e, id) => {
  if (await useAgent(id)) {
    const r = await agentCall('start', id).catch((e) => ({ ok: false, out: e.message }));
    if (r?.ok) return r;
    console.error('Garden Gate가 서버를 켜지 못해 앱이 직접 켬:', id, r?.out); // 문에 문제가 있어도 맥 화면은 열리게
  }
  return local().start(systemOf(id));
});
// 전체 보기에서 끄기(⌘⌫): 그 서버만 끈다. 문이 주인이면 '이제 안 봐'만 알리고, 폰이 10분 안에 썼으면 문이 더 둔다
ipcMain.handle('server:stop', async (_e, id, now) => {
  const s = systemOf(id);
  if (!s?.exists) return { ok: false };
  return (await useAgent(id)) ? agentCall('release', id, !!now) : local().stop(s); // now = 맥에서 직접 끔(외부 기기가 쓰던 중이어도)
});
// 맥에서 사람이 보고 있나(맥·외부 기기 같은 규칙, 2026-11-24): Garden 창이 화면에 떠 있고 키·마우스 입력이 5분 안이고 화면이 안 잠겼다.
// 맥 앱은 이때만 지금 탭을 '본 것'으로 친다(30분 안 보면 내림). 덮개로는 나누지 않는다(외부 모니터로 덮개를 닫고 쓴다)
let screenLocked = false;
powerMonitor.on('lock-screen', () => { screenLocked = true; });
powerMonitor.on('unlock-screen', () => { screenLocked = false; });
ipcMain.handle('mac:seen', () => !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && !screenLocked && powerMonitor.getSystemIdleTime() < 300);
ipcMain.handle('server:seen', (_e, id) => (agentReady() ? agentCall('seen', id).catch(() => false) : false));
// 끄기 전에 묻기: 외부 기기에서 보고 있나·Claude가 일하는 중인가(문이 안다)
ipcMain.handle('jobs:status', () => (agentReady() ? agentCall('jobsStatus').catch(() => ({})) : {})); // 정기 작업이 남긴 상태 한 줄(전체 보기 카드·독 이름표)
ipcMain.handle('server:stopInfo', (_e, id) => (agentReady() ? agentCall('stopInfo', id).catch(() => null) : null));
// 한 시스템은 한 곳에서만: 맥에서 사람이 볼 때 잡는다(force = '여기서 열기'), 외부 기기가 잡고 있는 시스템(독 Handoff 배지)
ipcMain.handle('server:claim', (_e, id, force) => (agentReady() ? agentCall('claim', id, !!force).catch(() => ({ ok: true, changed: false })) : { ok: true, changed: false }));
ipcMain.handle('server:holders', () => (agentReady() ? agentCall('holders').catch(() => ({})) : {}));
// 이 서버를 누가 켰나: 폰이 켠 서버로는 맥에 탭을 저절로 열지 않는다
ipcMain.handle('server:by', (_e, id) => (agentReady() ? agentCall('by', id).catch(() => null) : null));
// 공유 링크(2026-12-25): 목록·만들기 전 확인(함께 보이는 파일)·만들기·막기. 문(Garden Gate)이 들고 손님 입구로 준다
const shareCall = (m, ...a) => (agentReady() ? agentCall(m, ...a).catch((e) => ({ ok: false, why: /모르는 요청/.test(e.message) ? 'Garden Gate를 새 버전으로 다시 켜야 해요' : e.message })) : Promise.resolve({ ok: false, why: 'Garden Gate가 꺼져 있어요' }));
ipcMain.handle('share:list', () => shareCall('shareList'));
ipcMain.handle('share:preview', (_e, sys, rel) => shareCall('sharePreview', String(sys), String(rel)));
ipcMain.handle('share:make', (_e, sys, rel) => shareCall('shareMake', String(sys), String(rel)));
ipcMain.handle('share:stop', (_e, id) => shareCall('shareStop', String(id)));
// 앱을 끌 때: 앱이 직접 켠 서버만 끈다. 문이 켠 서버는 문이 정한다(소켓이 끊기면 앱이 보던 것은 다 놓은 것으로 친다)
function stopServers() {
  if (agentOn()) return Promise.all([...local().owned.keys()].map((id) => systemOf(id)).filter(Boolean).map((s) => local().stopManaged(s, 4000)));
  return local().stopAll(settings.systems());
}
// light: 이미 화면이 떠 있으면 HTTP 요청 없이 pid만 본다 (고정 URL은 pid가 없어 항상 요청)
ipcMain.handle('server:status', async (_e, id, light) => {
  if (await useAgent(id)) return agentCall('status', id, light).catch(() => null);
  return local().status(systemOf(id), light);
});

/* ---------- Garden Gate와 외부 기기 연결 (원격 접속, docs/remote-access.md) ----------
   Garden Gate(메뉴 막대 앱 src/gate + 그 안의 문 remote/agent.js, 2026-11-24 사용자 결정으로 이름을 Garden Gate로)는 앱과 따로 늘 돈다(macOS 로그인 항목, 2026-11-24 사용자 결정: 문이 맨 위에서 맥 앱과 폰을 둘 다 받는다.
   문은 늘 작게, 앱은 켤 때만). 시스템 서버의 주인은 문이고, 앱은 제어 소켓(userData/remote/agent.sock)으로 부탁만 한다.
   '외부 기기 연결'(메뉴 막대 Garden Gate 패널·설정 창, 앱에는 없다)은 문의 외부 입구(문 HTTP + Tailscale Serve)만 연다: 켤 때 Gate가 맥 주인 확인(지문·워치·암호).
   문에 닿지 못하면 앱이 직접 서버를 켠다(맥 화면은 늘 열리게) */
const rDir = () => path.join(app.getPath('userData'), 'remote');
const AGENT_LABEL = 'local.ally.dashboard-shell.door';
const agentPlist = () => path.join(os.homedir(), 'Library', 'LaunchAgents', AGENT_LABEL + '.plist');
const gui = () => `gui/${process.getuid()}`;
let agentState = null; // 문이 알려 준 마지막 상태
const launchctl = (...a) => new Promise((res) => require('child_process').execFile('/bin/launchctl', a, { timeout: 10000 }, (e, out, er) => res({ ok: !e, out: String(out || '') + String(er || '') })));

// 로그인 항목 등록: 이 Garden의 실행 파일로 문을 띄운다(앱을 새 버전으로 바꾸면 경로는 같고 코드만 바뀐다 → 버전이 다르면 다시 켠다)
async function agentInstall() {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key><array>
    <string>${process.execPath}</string>
    <string>${path.join(__dirname, 'remote', 'agent.js')}</string>
    <string>${app.getPath('userData')}</string>
  </array>
  <key>EnvironmentVariables</key><dict><key>ELECTRON_RUN_AS_NODE</key><string>1</string></dict>
  <key>WorkingDirectory</key><string>${rDir()}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${path.join(rDir(), 'agent.log')}</string>
  <key>StandardErrorPath</key><string>${path.join(rDir(), 'agent.log')}</string>
</dict></plist>
`.replace(/&/g, '&amp;');
  fs.mkdirSync(path.dirname(agentPlist()), { recursive: true });
  fs.mkdirSync(rDir(), { recursive: true, mode: 0o700 });
  try { if (fs.statSync(path.join(rDir(), 'agent.log')).size > 1 << 20) fs.truncateSync(path.join(rDir(), 'agent.log'), 0); } catch {}
  let old = '';
  try { old = fs.readFileSync(agentPlist(), 'utf8'); } catch {}
  if (old !== xml) {
    if (old) await launchctl('bootout', `${gui()}/${AGENT_LABEL}`);
    fs.writeFileSync(agentPlist(), xml);
  }
  const r = await launchctl('bootstrap', gui(), agentPlist());
  if (!r.ok) await launchctl('kickstart', `${gui()}/${AGENT_LABEL}`); // 이미 등록돼 있으면 켜기만
}

// Garden Gate(메뉴 막대 앱, Garden.app/Contents/Library/LoginItems): 문을 띄우고 지키며 메뉴 막대 아이콘을 그린다(5-1b, 2026-11-24 사용자 결정).
// macOS 공식 로그인 항목(SMAppService, Electron loginItemService)으로 등록해 Garden.app을 지우면 같이 빠진다.
// Gate가 없으면(개발용 npm start, swiftc 없이 만든 빌드) 5-1a 방식: 문을 LaunchAgent로, 메뉴 막대는 앱이
const GATE_ID = 'local.ally.dashboard-shell.gate';
const gateApp = () => path.resolve(app.getAppPath(), '..', '..', 'Library', 'LoginItems', 'Garden Gate.app');
const hasGate = () => app.isPackaged && fs.existsSync(gateApp());
const gateRunning = () => !!agentState?.gate?.running;
const gateBuildOf = () => { try { return (fs.readFileSync(path.join(gateApp(), 'Contents', 'Info.plist'), 'utf8').match(/<key>CFBundleVersion<\/key>\s*<string>([^<]*)</) || [])[1] || null; } catch { return null; } };
const gateOpen = () => require('child_process').execFile('/usr/bin/open', ['-g', gateApp()], () => {});
let gateLoginStatus = null, gateRelaunched = false;
async function gateInstall() {
  // 5-1a의 임시 로그인 항목(문을 직접 띄우던 LaunchAgent)은 지운다: 이제 Gate가 문을 띄운다
  if (fs.existsSync(agentPlist())) { await launchctl('bootout', `${gui()}/${AGENT_LABEL}`); try { fs.unlinkSync(agentPlist()); } catch {} }
  try {
    app.setLoginItemSettings({ openAtLogin: true, type: 'loginItemService', serviceName: GATE_ID });
    gateLoginStatus = app.getLoginItemSettings({ type: 'loginItemService', serviceName: GATE_ID }).status || null;
  } catch (e) { gateLoginStatus = 'error'; console.error('Garden Gate 로그인 항목 등록 실패:', e.message); }
  // 등록만으로는 다음 로그인부터 켜질 수 있어, 지금 안 떠 있으면 띄운다
  const running = await new Promise((r) => require('child_process').execFile('/usr/bin/pgrep', ['-f', 'Garden Gate.app/Contents/MacOS/Garden Gate'], (e) => r(!e)));
  if (!running) gateOpen();
}
// 새 버전의 Gate: 옛 Gate를 끝내고(옛 Gate가 띄운 문도 같이) 새 Gate를 띄운다. 앱이 켜진 동안 한 번만
function gateCheck() {
  if (!hasGate() || gateRelaunched || !gateRunning()) return;
  const want = gateBuildOf(), have = agentState.gate.build;
  if (!want || !have || String(want) === String(have)) return;
  gateRelaunched = true;
  agentCall('gateQuit').catch(() => {});
  setTimeout(gateOpen, 1500);
}
// 메뉴 막대: Gate가 떠 있으면 Gate가 그리고(앱은 데이터만 보낸다), 아니면 예전처럼 앱이(Gate를 기다리는 처음 8초는 빼고)
const appStartedAt = Date.now();
function trayOwner() {
  if (gateRunning()) {
    if (tray) { tray.destroy(); tray = null; }
    agentCall('tray', trayData).catch(() => {});
  } else if (!tray && !(hasGate() && Date.now() - appStartedAt < 8000)) trayInit();
}

// 제어 소켓 연결: 줄마다 JSON. 요청 {id, m, a} → 답 {id, r | e}, 알림 {ev, d}
let agentSock = null, agentBuf = '', agentSeq = 0, agentTimer = 0, agentDialing = null, agentRestarted = false;
const agentWait = new Map();
const agentOn = () => !!agentSock && !agentSock.destroyed;
const agentReady = () => agentOn() && agentState !== null;
function agentCall(m, ...a) {
  return new Promise((resolve, reject) => {
    if (!agentOn()) return reject(new Error('Garden Gate에 닿지 못했어요'));
    const id = ++agentSeq;
    const t = setTimeout(() => { agentWait.delete(id); reject(new Error('Garden Gate가 답하지 않아요')); }, 30000);
    agentWait.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
    agentSock.write(JSON.stringify({ id, m, a }) + '\n');
  });
}
function agentConnect() {
  clearTimeout(agentTimer);
  if (agentOn() || agentDialing) return; // 이어지는 중이면 또 만들지 않는다
  const sock = net.connect(path.join(rDir(), 'agent.sock'));
  agentDialing = sock;
  sock.setEncoding('utf8');
  sock.on('connect', async () => {
    agentDialing = null;
    agentSock = sock;
    agentBuf = '';
    try {
      const hi = await agentCall('hello');
      const mine = (() => { try { return JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'build.json'), 'utf8')).builtAt || 0; } catch { return 0; } })();
      if (app.isPackaged && hi.build !== mine && !agentRestarted) { // 새 버전을 설치했다: 문도 새 코드로(앱이 켜진 동안 한 번만)
        agentRestarted = true;
        if (hasGate()) await agentCall('exit').catch(() => {}); // Gate가 새 코드로 다시 띄운다
        sock.destroy();
        if (!hasGate()) await launchctl('kickstart', '-k', `${gui()}/${AGENT_LABEL}`);
        return;
      }
      agentState = await agentCall('state');
      trayOwner();
      shareCacheLoad(); // 미리보기 창 공유 버튼이 '공유 중'인지
      // 폰이 이어 쓰는 터미널(앱이 꺼진 동안 잡았을 수 있다)
      const held = await agentCall('termHolders').catch(() => null);
      for (const tid of termHeld.keys()) if (!held?.[tid]) setTermHeld(tid, null);
      for (const [tid, by] of Object.entries(held || {})) setTermHeld(tid, by);
      gateCheck();
    } catch {}
  });
  sock.on('data', (d) => {
    agentBuf += d;
    for (let i; (i = agentBuf.indexOf('\n')) >= 0;) {
      const line = agentBuf.slice(0, i);
      agentBuf = agentBuf.slice(i + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id && agentWait.has(msg.id)) {
        const w = agentWait.get(msg.id);
        agentWait.delete(msg.id);
        if (msg.e) w.reject(new Error(msg.e)); else w.resolve(msg.r);
      } else if (msg.ev) {
        if (msg.ev === 'go') { trayGo(msg.d?.id, msg.d?.st); continue; } // Gate 메뉴의 줄을 누름
        if (msg.ev === 'stopped') { send('server:stopped', msg.d); continue; }
        if (msg.ev === 'job-note') { jobNote(msg.d); continue; } // 정기 작업 알림
        if (msg.ev === 'jobs-status') { send('jobs:status'); continue; } // 정기 작업이 상태 한 줄을 바꿈
        if (msg.ev === 'shares') { send('share:changed'); shareCacheLoad(); continue; } // 공유 링크를 만들거나 막음(Gate 설정 창에서도): 파일 패널·미리보기 창 공유 버튼
        if (msg.ev === 'term') { setTermHeld(msg.d?.tid, msg.d?.by); continue; } // 폰에서 이어 씀 / 맥으로 돌아옴
        if (msg.ev === 'chat-answered') { const key = chatByHost.get(msg.d?.hk) || chatFollow.get(msg.d?.hk)?.key; if (key) send('chat:answered', key, msg.d.rq, msg.d.by); continue; } // 폰에서 허락에 답함: 맥의 그 카드를 닫는다
        if (msg.ev === 'chat-phone') { send('chat:phone', msg.d?.sid); continue; } // 폰이 대화에 보냄: 맥에 열린 같은 대화면 따라 본다
        if (msg.ev === 'taken') { send('server:taken', msg.d); continue; } // 외부 기기로 넘어감: 맥은 대시보드 칸만 닫는다 // 외부 기기에서 끔: 맥 화면에 '꺼졌어요 · 다시 켜기'
        agentCall('state').then((s) => { agentState = s; trayOwner(); gateCheck(); }).catch(() => {});
      }
    }
  });
  const drop = () => {
    if (agentDialing === sock) agentDialing = null;
    if (agentSock === sock) { agentSock = null; agentState = null; trayOwner(); }
    for (const w of agentWait.values()) w.reject(new Error('Garden Gate와 연결이 끊겼어요'));
    agentWait.clear();
    agentTimer = setTimeout(agentConnect, 2000); // 문이 다시 켜지는 중일 수 있다
  };
  sock.on('close', drop);
  sock.on('error', () => {});
}
async function agentReadyWait(ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (agentReady()) return true;
    agentConnect();
    await new Promise((r) => setTimeout(r, 300));
  }
  return agentReady();
}

// 시스템을 더하거나 빼면: 문이 설정 파일을 다시 읽어 폰 포트·Serve를 맞추게 한다
function rSyncSoon() { if (agentReady()) setTimeout(() => agentCall('sync').then((st) => { agentState = st; }).catch(() => {}), 1500); }

// 앱이 켜질 때: 문이 로그인 항목에 있는지 보고(없으면 등록) 연결한다. 개발용 Garden(npm start)은 등록하지 않는다(로그인 항목이 개발 폴더를 가리키게 되므로)
function remoteInit() {
  (hasGate() ? gateInstall() : app.isPackaged ? agentInstall() : Promise.resolve()).then(() => agentConnect()).catch((e) => console.error('Garden Gate·문 준비 실패:', e.message));
  if (hasGate()) setTimeout(trayOwner, 8000); // Gate가 끝내 안 붙으면 앱이 메뉴 막대를 그린다
}
// ⌘K '외부 기기 연결': 메뉴 막대 Garden Gate 패널을 연다(연결 설정은 Gate로 옮겼다, 2026-11-24 사용자 결정)
ipcMain.handle('gate:open', () => (agentReady() ? agentCall('gateOpen').catch(() => false) : false));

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
  const act = (action, arg) => () => {
    const f = BrowserWindow.getFocusedWindow();
    if (f && popups.has(f) && ['closeTab', 'reload', 'nav', 'devtools'].includes(action)) { // 로그인 팝업은 닫기·새로고침·뒤로·개발자 도구만 그 창에
      if (action === 'closeTab') f.close();
      else if (action === 'reload') f.webContents.reload();
      else if (action === 'nav') previewNav(f.webContents, arg);
      else f.webContents.toggleDevTools();
      return;
    }
    const p = focusedPreview(); if (p) previewAction(p, action, arg); else send('menu', action, arg);
  };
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
        { label: '폰 화면으로 보기', accelerator: recordingKeys ? undefined : 'Alt+CmdOrCtrl+R', click: act('phoneView') }, // Safari 반응형 디자인 모드와 같은 키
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
  setupUserAgent();
  buildMenu();
  createWindow();
  if (!hasGate()) trayInit(); // Gate가 있으면 Gate가 메뉴 막대를 그린다(trayOwner)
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
// 폰 화면으로 보기(2026-11-29 사용자 요청): 대시보드 칸을 폰 폭으로 줄이는 건 화면(app.js applyPhone)이, 손가락 화면 흉내는 여기서.
// 개발자 도구 기기 모드와 같은 CDP: 터치(pointer: coarse·hover: none·maxTouchPoints, 'ontouchstart'는 다음에 읽을 때부터)와
// 모바일(meta viewport·겹치는 스크롤바, meta viewport가 없으면 폰처럼 980px로 그려 줄인다). 크기는 그대로(width 0 = 요소 크기).
// 아래 홈 표시줄 자리(env(safe-area-inset-bottom) = 34, iPhone 15)도 흉내 낸다(2026-12-26: 폰 Garden의 틀은 홈 표시줄까지 닿는다.
// 위는 0: 상태 막대·Garden 위 바는 틀 밖이다). Electron 45에서 확인, 모르는 판이면 건너뛴다.
// 붙어 있는 동안은 새로고침·이동해도 이어진다(Electron 45에서 확인)
ipcMain.handle('view:phone', async (_e, guestId, on) => {
  const wc = webContents.fromId(guestId);
  if (!wc || wc.isDestroyed() || wc.getType() !== 'webview') return false;
  const d = wc.debugger;
  try {
    if (on) {
      if (!d.isAttached()) d.attach('1.3');
      await d.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await d.sendCommand('Emulation.setDeviceMetricsOverride', { width: 0, height: 0, deviceScaleFactor: 0, mobile: true });
      await d.sendCommand('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 0, right: 0, bottom: 34 } }).catch(() => {});
    } else if (d.isAttached()) {
      await d.sendCommand('Emulation.setSafeAreaInsetsOverride', { insets: {} }).catch(() => {});
      await d.sendCommand('Emulation.clearDeviceMetricsOverride');
      await d.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: false });
      d.detach();
    }
    return true;
  } catch { return false; }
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

/* 대시보드·미리보기 창은 평범한 Chrome으로 자기를 알린다(2026-12-24, Notion의 Google 로그인): Electron 기본은 'Electron/45'·앱 이름이 붙어
   Google이 앱 안 브라우저로 보고 로그인을 막는 일이 있다. Chrome처럼 버전도 큰 번호만(Chrome/156.0.0.0) */
function setupUserAgent() {
  const ua = app.userAgentFallback.split(' ')
    .filter((t) => !/^[^/()]+\/[\d.]+$/.test(t) || /^(Mozilla|AppleWebKit|Chrome|Safari)\//.test(t))
    .join(' ').replace(/Chrome\/(\d+)\.[\d.]+/, 'Chrome/$1.0.0.0');
  app.userAgentFallback = ua; // 로그인 팝업(window.open으로 만든 창)은 세션 값을 따르지 않아 앱 기본값도 바꾼다(시험: 세션만 바꾸면 팝업에 Electron이 남았다)
  session.fromPartition('persist:dashboards').setUserAgent(ua);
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
// 끄기 전에 묻지 않는다: 터미널은 터미널 호스트가, 답하는 중인 채팅은 채팅 호스트가 들어 앱을 꺼도 계속 돈다(2026-11-24, 6-1).
// 다시 켜면 그대로 이어 붙는다. (전엔 작업 중인 claude가 있으면 '그래도 끄기'를 물었다)
let quitConfirmed = false;
const confirmQuit = () => true;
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
  for (const [key, w] of chats) if (!chatWorking(key)) w.kill(); // 쉬던 대화의 claude만 끈다(답하는 중·서브 에이전트가 도는 것은 호스트에서 계속)
  chats.clear();
  for (const id of [...watchers.keys()]) stopWatch(id);
});

app.on('window-all-closed', () => app.quit());
