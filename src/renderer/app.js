/* 렌더러: 탭 · 대시보드(webview) · 터미널(xterm) · ⌘K 팔레트 */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let SYSTEMS = [];
let byId = {};

/* 상태: 레이아웃·열린 탭은 localStorage에 (5단계에서 OneDrive 설정 파일로 이동 예정) */
// pos: 터미널 배치 bottom | right | float. float: 플로팅 카드 위치·크기 (main 기준 px)
const DEFAULT = { open: ['cashflow-system'], active: 'cashflow-system', term: true, pos: 'bottom', dock: 'bottom', float: null, size: 280, termFont: 13, zoom: {}, theme: 'system' };
const st = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem('shell-state') || 'null') || {};
    if (!saved.pos && saved.right) saved.pos = 'right'; // 예전 저장값(right: true) 옮기기
    delete saved.right;
    return { ...DEFAULT, ...saved };
  } catch { return { ...DEFAULT }; }
})();
const save = () => {
  try {
    const { open, active, term, pos, dock, float, size, termFont, zoom, theme } = st;
    localStorage.setItem('shell-state', JSON.stringify({ open, active, term, pos, dock, float, size, termFont, zoom, theme }));
  } catch {}
};

const views = {};  // 탭 id → webview (탭 전환해도 상태 유지)
const terms = {};  // 탭 id → { term, fit, host, dead }
const busy = {};   // 탭 id → 출력이 멎으면 점을 끄는 타이머

/* ---------- 탭 ---------- */

function renderTabs() {
  $('tabs').innerHTML = st.open.map((id, i) => {
    const s = byId[id];
    const kind = KIND_LABEL[s.kind] || '';
    return `<div class="tab ${id === st.active ? 'on' : ''} ${busy[id] ? 'busy' : ''}" data-id="${id}" title="${esc(s.dir)}  ⌘${i + 1}">
      <span class="dot"></span><span class="name">${esc(s.name)}</span>${kind ? `<span class="kind">${kind}</span>` : ''}
      <span class="x" data-close="${id}">×</span></div>`;
  }).join('');
}

function activate(id) {
  if (!byId[id]) return;
  if (!st.open.includes(id)) st.open.push(id);
  st.active = id;
  clearBusy(id);
  render();
}

function closeTab(id) {
  const i = st.open.indexOf(id);
  if (i < 0) return;
  st.open.splice(i, 1);
  dropView(id);
  if (terms[id]) { window.shell.ptyKill(id); terms[id].term.dispose(); terms[id].host.remove(); delete terms[id]; }
  clearBusy(id);
  if (st.active === id) st.active = st.open[Math.max(0, i - 1)] || null;
  render();
}

/* ---------- 대시보드 ---------- */

function showView() {
  const s = byId[st.active];
  Object.values(views).forEach((v) => v.classList.remove('on'));
  $('empty').classList.remove('on');
  if (!s) return emptyState(`<div><h2>열린 탭이 없어요</h2><p><kbd>⌘K</kbd> 로 시스템을 여세요.</p></div>`);
  if (!s.exists) {
    emptyState(`<div><h2>폴더를 찾을 수 없어요</h2><p>옮겼거나 이름이 바뀌었다면 등록을 해제하고 다시 등록하세요.</p><code>${esc(s.cwdLabel)}</code></div>`);
  } else if (s.kind === 'term') {
    emptyState(`<div><h2>대시보드 없는 프로젝트</h2><p>이 프로젝트는 터미널로만 작업합니다.</p><button class="btn" data-act="openTerm">터미널 열기</button></div>`);
  } else if (s.kind === 'server') {
    if (views[s.id]) views[s.id].classList.add('on'); // 이미 열려 있으면 먼저 보여주고 상태는 뒤에서 확인
    else emptyState(`<div><div class="spin"></div><h2>서버 확인 중…</h2></div>`);
    checkServer(s);
  } else {
    viewFor(s).classList.add('on');
  }
  applyZoom(s.id);
  refreshTint();
}

// 대시보드 기본 스크롤바(흰 트랙 + 회색 막대)가 터미널과의 사이에 벽처럼 보인다.
// 파일은 그대로 두고 보이는 모양만 얇은 반투명 막대로 덧입힌다
const DASH_SCROLLBAR_CSS = `
  ::-webkit-scrollbar { width: 10px; height: 10px; background: transparent; }
  ::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-thumb { background: rgba(128, 128, 128, .28); border-radius: 10px; border: 3px solid transparent; background-clip: content-box; }
  ::-webkit-scrollbar-thumb:hover { background-color: rgba(128, 128, 128, .55); }
`;

function viewFor(s, url = s.url) {
  if (views[s.id]) return views[s.id];
  const v = document.createElement('webview');
  v.setAttribute('partition', 'persist:dashboards'); // 대시보드 localStorage 유지
  v.setAttribute('src', url);
  v.dataset.url = url;
  v.addEventListener('did-fail-load', (e) => {
    if (e.errorCode === -3 || !e.isMainFrame) return;
    if (s.kind === 'server') checkServer(s); // 서버가 꺼졌을 수 있다
    else toast(`<b>${esc(s.entry)}</b> 를 열지 못했어요 (${esc(e.errorDescription)})`);
  });
  v.addEventListener('dom-ready', () => {
    v.insertCSS(DASH_SCROLLBAR_CSS).catch(() => {});
    if (st.active === s.id) { applyZoom(s.id); refreshTint(); }
  });
  views[s.id] = v;
  $('view').appendChild(v);
  window.shell.watch(s.id);
  return v;
}

function dropView(id) {
  if (!views[id]) return;
  views[id].remove();
  delete views[id];
  window.shell.unwatch(id);
}

// 서버형: 켜져 있으면 연다. 꺼져 있으면 빈 상태 → 3초마다 재확인해서 켜지면 자동으로 연다
async function checkServer(s) {
  const url = await window.shell.serverStatus(s.id, !!views[s.id]);
  if (st.active !== s.id || !byId[s.id]) return;
  if (url) {
    if (views[s.id] && views[s.id].dataset.url !== url) dropView(s.id); // 포트가 바뀜
    viewFor(s, url).classList.add('on');
    $('empty').classList.remove('on');
  } else {
    dropView(s.id);
    const where = s.fixedUrl ? `<code>${esc(s.fixedUrl)}</code>` : `<code>${esc(s.dir)}/.server.json</code> 이 없거나 프로세스가 꺼져 있어요`;
    emptyState(`<div><div class="spin"></div><h2>서버가 꺼져 있어요</h2>
      <p>SwiftBar 메뉴에서 켜면 자동으로 열립니다.</p><p>${where}</p>
      <button class="btn" data-act="recheck">지금 다시 확인</button></div>`);
  }
}
// 다른 탭을 보는 중에 서버가 새로 켜지면 탭만 뒤에서 열고 알린다 (화면은 그대로)
// 앱을 켤 때 이미 켜져 있던 서버는 '켜짐'으로 보지 않는다
const serverUp = {};
async function watchServers() {
  for (const s of SYSTEMS.filter((x) => x.kind === 'server' && x.exists)) {
    const up = !!(await window.shell.serverStatus(s.id, true));
    const was = serverUp[s.id];
    serverUp[s.id] = up;
    if (was !== false || !up || !byId[s.id]) continue;
    if (!st.open.includes(s.id)) { st.open.push(s.id); renderTabs(); save(); }
    if (s.id !== st.active) toast(`<b>${esc(s.name)}</b> 서버가 켜졌어요 · 탭 ⌘${st.open.indexOf(s.id) + 1}`);
  }
}
setInterval(() => {
  const s = byId[st.active];
  if (s?.kind === 'server' && s.exists) checkServer(s);
  watchServers();
}, 3000);

function emptyState(html) { $('empty').innerHTML = html; $('empty').classList.add('on'); }

// 새로고침해도 스크롤 위치 유지 (차트 등 늦게 그려지는 콘텐츠를 위해 몇 번 재시도)
async function reloadView(id, toastHtml) {
  const v = views[id];
  if (!v) return;
  let pos = null;
  try { pos = await v.executeJavaScript('[scrollX, scrollY]'); } catch {}
  if (pos && (pos[0] || pos[1])) {
    v.addEventListener('did-finish-load', () => {
      const js = `scrollTo(${pos[0]}, ${pos[1]})`;
      [0, 150, 500, 1200].forEach((ms) => setTimeout(() => v.executeJavaScript(js).catch(() => {}), ms));
    }, { once: true });
  }
  v.reloadIgnoringCache();
  if (toastHtml) toast(toastHtml);
}

/* ---------- 터미널 ---------- */

// 껍데기 톤에 맞춘 터미널 색. 라이트에서는 흰색 계열 글자도 읽히도록 어둡게 둔다
const XTERM_THEMES = {
  light: {
    background: '#00000000', foreground: '#2a2a27', cursor: '#2a2a27', cursorAccent: '#fafaf9',
    selectionBackground: '#3b6fd833',
    black: '#2a2a27', red: '#c0392b', green: '#3d7d47', yellow: '#946200', blue: '#2f5fb3', magenta: '#8e3f99', cyan: '#1f7a83', white: '#6e6e67',
    brightBlack: '#8d8d87', brightRed: '#d9473c', brightGreen: '#4a9555', brightYellow: '#a87412', brightBlue: '#3d72cc', brightMagenta: '#a24fae', brightCyan: '#2a8f99', brightWhite: '#55554f',
    scrollbarSliderBackground: '#0000001a', scrollbarSliderHoverBackground: '#00000033', scrollbarSliderActiveBackground: '#0000004d',
  },
  dark: {
    background: '#00000000', foreground: '#d6d6d0', cursor: '#d6d6d0', cursorAccent: '#1f1f22',
    selectionBackground: '#6d95e844',
    scrollbarSliderBackground: '#ffffff1a', scrollbarSliderHoverBackground: '#ffffff33', scrollbarSliderActiveBackground: '#ffffff4d',
  },
};
const termTheme = () => XTERM_THEMES[$('term').dataset.tone === 'dark' ? 'dark' : 'light'];

/* ---------- 틴트: 터미널이 지금 대시보드의 배경색을 따라간다 ---------- */

// body → html → 오른쪽 아래 요소 순으로 투명하지 않은 배경색을 찾는다
const SAMPLE_BG = `(() => {
  const solid = (el) => { for (; el; el = el.parentElement) { const c = getComputedStyle(el).backgroundColor; if (c && c !== 'transparent' && !/,\\s*0\\)$/.test(c)) return c; } return null; };
  return solid(document.body) || solid(document.documentElement) || solid(document.elementFromPoint(innerWidth - 24, innerHeight - 24));
})()`;

function toRgb(color) {
  const probe = document.createElement('i');
  probe.style.color = color;
  document.body.appendChild(probe);
  const m = getComputedStyle(probe).color.match(/[\d.]+/g) || [255, 255, 255];
  probe.remove();
  return m.slice(0, 3).map(Number);
}

function applyTint(color) {
  const [r, g, b] = toRgb(color);
  const tone = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.5 ? 'dark' : 'light';
  $('main').style.setProperty('--dash-bg', `rgb(${r}, ${g}, ${b})`);
  $('main').style.setProperty('--grip', tone === 'dark' ? 'rgba(255,255,255,.28)' : 'rgba(0,0,0,.22)');
  $('main').style.setProperty('--grip-strong', tone === 'dark' ? 'rgba(255,255,255,.5)' : 'rgba(0,0,0,.4)');
  if ($('term').dataset.tone === tone) return;
  $('term').dataset.tone = tone;
  Object.values(terms).forEach((t) => { t.term.options.theme = termTheme(); });
}

async function refreshTint() {
  const v = views[st.active];
  let color = null;
  if (v && v.classList.contains('on')) { try { color = await v.executeJavaScript(SAMPLE_BG); } catch {} }
  if (v && v !== views[st.active]) return; // 그 사이 탭이 바뀜
  applyTint(color || getComputedStyle(document.documentElement).getPropertyValue('--panel').trim());
}
// 대시보드 자체 테마 버튼으로 바뀌는 경우도 따라가도록 주기적으로 다시 읽는다
setInterval(refreshTint, 1500);
// 화면 모드가 바뀌면 바로 읽고, 색이 서서히 바뀌는 대시보드를 위해 몇 번 더 읽는다
const refreshTintSoon = () => [0, 100, 300, 800].forEach((ms) => setTimeout(refreshTint, ms));
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', refreshTintSoon);

// macOS 편집 키를 셸이 아는 신호로 바꾼다 (⌥←→ 단어 이동, ⌘←→ 줄 처음·끝, ⌥⌫ 단어 지우기, ⌘⌫ 줄 지우기)
const MAC_KEYS = {
  'alt+ArrowLeft': '\x1bb', 'alt+ArrowRight': '\x1bf', 'alt+Backspace': '\x17',
  'meta+ArrowLeft': '\x01', 'meta+ArrowRight': '\x05', 'meta+Backspace': '\x15',
};

function termFor(s) {
  if (terms[s.id]) return terms[s.id];
  const host = document.createElement('div');
  host.className = 'xhost';
  $('termBody').appendChild(host);
  const term = new Terminal({
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, "Apple SD Gothic Neo", monospace',
    fontSize: st.termFont,
    lineHeight: 1.2,
    allowTransparency: true,
    cursorBlink: true,
    scrollback: 10000,
    macOptionIsMeta: false,
    minimumContrastRatio: 4.5, // 프로그램이 정한 색이 배경과 겹쳐도 읽히게
    theme: termTheme(),
  });
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown' || e.isComposing) return true;
    const seq = MAC_KEYS[`${e.metaKey ? 'meta' : e.altKey ? 'alt' : ''}+${e.key}`];
    if (!seq || e.ctrlKey || e.shiftKey || (e.metaKey && e.altKey)) return true;
    e.preventDefault();
    if (!t.dead) window.shell.ptyWrite(s.id, seq);
    return false;
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(host);
  const t = { term, fit, host, dead: false };
  terms[s.id] = t;
  term.onData((d) => {
    if (t.dead) { if (d === '\r') restartPty(s.id); return; }
    window.shell.ptyWrite(s.id, d);
  });
  term.onResize(({ cols, rows }) => window.shell.ptyResize(s.id, cols, rows));
  host.classList.add('on');
  safeFit(t);
  window.shell.ptySpawn(s.id, term.cols, term.rows);
  return t;
}

function restartPty(id) {
  const t = terms[id];
  if (!t) return;
  t.dead = false;
  t.term.write('\r\n');
  window.shell.ptySpawn(id, t.term.cols, t.term.rows);
  showTerm();
}

function safeFit(t) {
  if (!t || !t.host.offsetWidth || !t.host.offsetHeight) return;
  try { t.fit.fit(); } catch {}
}

function showTerm() {
  const s = byId[st.active];
  Object.values(terms).forEach((t) => t.host.classList.remove('on'));
  if (!s) { $('termProj').textContent = ''; $('termCwd').textContent = ''; return; }
  $('termProj').textContent = s.dir;
  $('termCwd').textContent = s.cwdLabel;
  $('termCwd').title = s.cwd;
  if (!st.term) return; // 숨겨져 있으면 pty를 미리 띄우지 않는다
  const t = termFor(s);
  $('termProj').classList.toggle('dead', t.dead);
  t.host.classList.add('on');
  safeFit(t);
}

/* ---------- 화면 모드 ---------- */

const THEME_LABEL = { system: '시스템 설정 따르기', light: '라이트', dark: '다크' };
function setTheme(mode, notify) {
  if (!THEME_LABEL[mode]) mode = 'system';
  st.theme = mode;
  window.shell.setTheme(mode);
  refreshTintSoon();
  document.querySelectorAll('#themeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.theme === mode));
  save();
  if (notify) toast(`화면 모드 <b>${THEME_LABEL[mode]}</b>`);
}
$('themeSeg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setTheme(b.dataset.theme); });

/* ---------- 확대·축소 ---------- */

function zoom(dir) {
  const inTerm = $('termBody').contains(document.activeElement);
  if (inTerm || !views[st.active]) {
    st.termFont = dir === 0 ? DEFAULT.termFont : Math.min(24, Math.max(9, st.termFont + dir));
    Object.values(terms).forEach((t) => { t.term.options.fontSize = st.termFont; });
    safeFit(terms[st.active]);
    toast(`터미널 글자 크기 <b>${st.termFont}</b>`);
  } else {
    const z = dir === 0 ? 0 : Math.min(5, Math.max(-5, (st.zoom[st.active] || 0) + dir * 0.5));
    if (z) st.zoom[st.active] = z; else delete st.zoom[st.active];
    applyZoom(st.active);
    toast(`대시보드 배율 <b>${Math.round(Math.pow(1.2, z) * 100)}%</b>`);
  }
  save();
}

// 같은 출처(file:// 끼리 등)는 배율을 공유하므로 탭을 보여줄 때마다 그 탭 값으로 다시 맞춘다
function applyZoom(id) {
  const v = views[id];
  if (!v) return;
  try { v.setZoomLevel(st.zoom[id] || 0); } catch {} // 아직 로드 전이면 dom-ready에서 적용
}

function focusTerm() { const t = terms[st.active]; if (t && st.term) t.term.focus(); }

function markBusy(id) {
  if (id === st.active) return;
  const was = !!busy[id];
  clearTimeout(busy[id]);
  busy[id] = setTimeout(() => { delete busy[id]; renderTabs(); }, 3000);
  if (!was) renderTabs();
}
function clearBusy(id) { clearTimeout(busy[id]); delete busy[id]; }

/* ---------- 레이아웃 ---------- */

function layout() {
  const m = $('main'), t = $('term');
  m.classList.toggle('right', st.pos === 'right');
  m.classList.toggle('float', st.pos === 'float');
  m.classList.toggle('hide-term', !st.term);
  if (st.pos === 'float') {
    const f = clampFloat();
    Object.assign(t.style, { left: f.x + 'px', top: f.y + 'px', width: f.w + 'px', height: f.h + 'px' });
  } else {
    Object.assign(t.style, { left: '', top: '' });
    t.style.height = st.pos === 'right' ? '' : st.size + 'px';
    t.style.width = st.pos === 'right' ? Math.max(st.size, 320) + 'px' : '';
  }
  $('toggleTerm').classList.toggle('on', st.term);
}

// 플로팅 카드가 창 밖으로 나가지 않게 맞춘다. 처음엔 오른쪽 아래
function clampFloat() {
  const W = $('main').clientWidth, H = $('main').clientHeight;
  const f = st.float || { w: Math.min(560, W - 32), h: Math.min(360, H - 32) };
  if (f.x == null) { f.x = W - f.w - 16; f.y = H - f.h - 16; }
  f.w = Math.min(Math.max(f.w, 320), W - 16);
  f.h = Math.min(Math.max(f.h, 160), H - 16);
  f.x = Math.min(Math.max(f.x, 8), W - f.w - 8);
  f.y = Math.min(Math.max(f.y, 8), H - f.h - 8);
  return (st.float = f);
}

function render() { renderTabs(); showView(); layout(); showTerm(); save(); }

function setTerm(v) {
  st.term = v;
  layout(); showTerm(); save();
  if (v) focusTerm();
}
// ⌘\: 아래 → 오른쪽 → 플로팅 → 아래
function flipTerm() {
  const next = { bottom: 'right', right: 'float', float: 'bottom' }[st.pos] || 'bottom';
  setPos(next);
}
// ⇧⌘Space: 플로팅을 바로 켜고 끈다. 끄면 직전 고정 배치로
function toggleFloat() {
  setPos(st.pos === 'float' && st.term ? st.dock : 'float');
}
function setPos(pos) {
  if (st.pos !== 'float') st.dock = st.pos;
  st.pos = pos;
  st.term = true;
  layout(); showTerm(); save();
  focusTerm();
}

let toastTimer;
function toast(html) {
  const t = $('toast');
  t.innerHTML = html;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 2200);
}

/* ---------- ⌘K 팔레트 ---------- */

// 모드: main(시스템·후보·명령) / list(하위 선택) / text(이름 입력)
const pal = { mode: 'main', items: [], sel: 0, all: [], onSubmit: null, candidates: [] };
const activeSys = () => byId[st.active];

const COMMANDS = [
  { name: '터미널 토글', hint: '⌘J', run: () => setTerm(!st.term) },
  { name: '터미널 위치 전환 (아래 → 오른쪽 → 플로팅)', hint: '⌘\\', run: flipTerm },
  { name: '플로팅 터미널 켜고 끄기', hint: '⇧⌘Space', run: toggleFloat },
  { name: '새로고침', hint: '⌘R', run: () => reloadView(st.active), when: () => views[st.active] },
  { name: '탭 닫기', hint: '⌘W', run: () => closeTab(st.active), when: activeSys },
  { name: '현재 시스템 이름 바꾸기', run: () => renameSystem(activeSys()), when: activeSys, keep: true },
  { name: '현재 시스템 열 파일 바꾸기', run: () => pickEntry(activeSys()), when: activeSys, keep: true },
  { name: '현재 시스템 등록 해제', run: () => unregister(activeSys()), when: activeSys },
  { name: '루트 폴더 추가…', run: addRoot },
  { name: '루트 폴더 제거', run: removeRoot, keep: true },
  { name: '화면 모드: 시스템 설정 따르기', run: () => setTheme('system', true) },
  { name: '화면 모드: 라이트', run: () => setTheme('light', true) },
  { name: '화면 모드: 다크', run: () => setTheme('dark', true) },
  { name: '설정 파일 위치 열기', run: () => window.shell.revealSettings() },
].map((c) => ({ ...c, group: '명령' }));

function openPalette() {
  if ($('scrim').classList.contains('on') && pal.mode === 'main') return closePalette();
  $('scrim').classList.add('on');
  showMain();
  // 루트 폴더 아래 아직 등록 안 한 폴더는 열 때마다 다시 찾는다
  window.shell.candidates().then((c) => { pal.candidates = c; if (pal.mode === 'main') filter(); });
}
function closePalette() { $('scrim').classList.remove('on'); }

function setPalette(mode, placeholder, value = '') {
  pal.mode = mode;
  $('q').placeholder = placeholder;
  $('q').value = value;
  $('q').focus();
  if (mode === 'text') $('q').select();
}

function showMain() {
  setPalette('main', "시스템 이름으로 열기, 또는 '>' 로 명령");
  filter();
}

function showList(placeholder, items) {
  pal.all = items;
  setPalette('list', placeholder);
  filter();
}

function showText(placeholder, value, onSubmit) {
  pal.onSubmit = onSubmit;
  pal.items = [];
  setPalette('text', placeholder, value);
  $('plist').innerHTML = '<div class="pgroup">↵ 저장 · esc 취소</div>';
}

function filter() {
  if (pal.mode === 'text') return;
  const raw = $('q').value.trim(), cmdMode = pal.mode === 'main' && raw.startsWith('>');
  const q = (cmdMode ? raw.slice(1) : raw).trim().toLowerCase();
  const hit = (x) => !q || (x.name + ' ' + (x.sub || '')).toLowerCase().includes(q);
  if (pal.mode === 'list') {
    pal.items = pal.all.filter(hit);
  } else {
    const cmds = COMMANDS.filter((c) => !c.when || c.when());
    const systems = SYSTEMS.map((s) => ({
      group: s.rootLabel, name: s.name, sub: s.dir + (st.open.includes(s.id) ? ' · 열림' : ''),
      badge: !s.exists ? '폴더 없음' : KIND_LABEL[s.kind], run: () => activate(s.id),
    }));
    const cands = pal.candidates.map((c) => ({
      group: `등록 안 됨 · ${c.rootLabel}`, name: c.dir, sub: '열 파일 고르기',
      run: () => pickEntry({ cwd: c.path, dir: c.dir, name: c.dir }), keep: true,
    }));
    pal.items = cmdMode ? cmds.filter(hit) : [...systems, ...cands].filter(hit).concat(q ? cmds.filter(hit) : []);
  }
  pal.sel = 0;
  drawList();
}

function drawList() {
  let html = '', last = null;
  pal.items.forEach((x, i) => {
    if (x.group !== last) { html += `<div class="pgroup">${esc(x.group)}</div>`; last = x.group; }
    const badge = x.badge ? `<span class="badge">${esc(x.badge)}</span>` : '';
    const sub = x.hint ? `<kbd>${esc(x.hint)}</kbd>` : x.sub ? `<span class="s">${esc(x.sub)}</span>` : '';
    html += `<div class="pitem ${i === pal.sel ? 'sel' : ''}" data-i="${i}"><span class="t">${esc(x.name)}</span>${badge}${sub}</div>`;
  });
  $('plist').innerHTML = html || '<div class="pgroup">결과 없음</div>';
  $('plist').querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}

function choose(i) {
  const x = pal.items[i];
  if (!x) return;
  if (!x.keep) closePalette(); // keep: 다음 단계도 팔레트에서 이어진다
  x.run();
}

/* ---------- 시스템 등록·수정 ---------- */

const KIND_LABEL = { server: '서버', term: '터미널' };

function setSystems(list) {
  SYSTEMS = list;
  byId = Object.fromEntries(SYSTEMS.map((s) => [s.id, s]));
}

// 열 HTML·서버형·터미널만 중에서 고른다 (target: { cwd, dir, name })
async function pickEntry(target) {
  const { html, server } = await window.shell.entries(target.cwd);
  const cur = byId[target.id];
  const mark = (on) => (on ? '현재' : '');
  showList(`${target.dir} — 무엇을 열까요?`, [
    ...html.map((h) => ({ group: 'HTML', name: h, sub: mark(cur?.kind === 'html' && cur.entry === h), run: () => register(target, 'html', h) })),
    ...(server ? [{ group: '기타', name: '서버형 (SwiftBar 로 켜는 서버)', sub: mark(cur?.kind === 'server'), run: () => register(target, 'server') }] : []),
    { group: '기타', name: '터미널만 (대시보드 없음)', sub: mark(cur?.kind === 'term'), run: () => register(target, 'term') },
  ]);
}

async function register(target, kind, entry) {
  const old = byId[target.id];
  setSystems(await window.shell.upsertSystem({ path: target.cwd, name: target.name, kind, entry }));
  const s = SYSTEMS.find((x) => x.cwd === target.cwd);
  if (!s) return;
  // 열 파일이 바뀌었으면 기존 화면을 버리고 새로 연다
  if (old && (old.kind !== s.kind || old.entry !== s.entry)) dropView(s.id);
  activate(s.id);
  toast(`<b>${esc(s.name)}</b> ${old ? '설정을 바꿨어요' : '등록했어요'}`);
}

function renameSystem(s) {
  showText(`${s.dir} 의 새 이름`, s.name, async (v) => {
    if (!v) return;
    setSystems(await window.shell.upsertSystem({ path: s.cwd, name: v, kind: s.kind, entry: s.entry }));
    renderTabs();
  });
}

async function unregister(s) {
  closeTab(s.id);
  setSystems(await window.shell.removeSystem(s.cwd));
  toast(`<b>${esc(s.name)}</b> 등록을 해제했어요 · ⌘K 에서 다시 등록할 수 있어요`);
}

async function addRoot() {
  const p = await window.shell.addRoot();
  if (!p) return;
  toast('루트 폴더를 추가했어요 · <b>⌘K</b> 의 "등록 안 됨"에서 고르세요');
  openPalette();
}

async function removeRoot() {
  const roots = await window.shell.roots();
  showList('제거할 루트 폴더 (등록한 시스템은 그대로 남아요)', roots.map((r) => ({
    group: '루트 폴더', name: r.label, sub: r.cwdLabel,
    run: async () => { await window.shell.removeRoot(r.path); toast(`<b>${esc(r.label)}</b> 루트 폴더를 제거했어요`); },
  })));
}

/* ---------- 이벤트 ---------- */

$('tabs').addEventListener('click', (e) => {
  const c = e.target.closest('[data-close]');
  if (c) return closeTab(c.dataset.close);
  const t = e.target.closest('.tab');
  if (t) activate(t.dataset.id);
});
$('empty').addEventListener('click', (e) => {
  if (e.target.closest('[data-act="openTerm"]')) setTerm(true);
  if (e.target.closest('[data-act="recheck"]') && byId[st.active]) checkServer(byId[st.active]);
});
$('openPalette').onclick = openPalette;
$('toggleTerm').onclick = () => setTerm(!st.term);
$('hideTerm').onclick = () => setTerm(false);
$('flipTerm').onclick = flipTerm;
$('scrim').addEventListener('mousedown', (e) => { if (e.target === $('scrim')) closePalette(); });
$('plist').addEventListener('click', (e) => { const it = e.target.closest('.pitem'); if (it) choose(+it.dataset.i); });
$('q').addEventListener('input', filter);
$('q').addEventListener('keydown', (e) => {
  if (e.isComposing) return; // 한글 조합 중 Enter 무시
  if (e.key === 'Escape') return closePalette();
  if (pal.mode === 'text') {
    if (e.key === 'Enter') { closePalette(); pal.onSubmit($('q').value.trim()); }
    return;
  }
  if (e.key === 'ArrowDown') { pal.sel = Math.min(pal.sel + 1, pal.items.length - 1); drawList(); e.preventDefault(); }
  else if (e.key === 'ArrowUp') { pal.sel = Math.max(pal.sel - 1, 0); drawList(); e.preventDefault(); }
  else if (e.key === 'Enter') choose(pal.sel);
  else if (e.key === 'Backspace' && !$('q').value && pal.mode !== 'main') showMain(); // 한 단계 뒤로
});

// 단축키는 메인 프로세스의 메뉴 accelerator가 보내준다
window.shell.onMenu((action, arg) => {
  if (action === 'palette') openPalette();
  else if (action === 'toggleTerm') setTerm(!st.term);
  else if (action === 'flipTerm') flipTerm();
  else if (action === 'floatTerm') toggleFloat();
  else if (action === 'reload') reloadView(st.active);
  else if (action === 'devtools') views[st.active]?.openDevTools();
  else if (action === 'closeTab') { if (st.active) closeTab(st.active); }
  else if (action === 'tab') { const id = st.open[arg]; if (id) activate(id); }
  else if (action === 'zoom') zoom(arg);
});

window.shell.onPtyData((id, data) => {
  terms[id]?.term.write(data);
  markBusy(id);
});
window.shell.onPtyExit((id, code) => {
  const t = terms[id];
  if (!t) return;
  t.dead = true;
  t.term.write(`\r\n\x1b[2m[셸 종료: ${code}] Enter 를 누르면 다시 시작합니다\x1b[0m\r\n`);
  if (id === st.active) $('termProj').classList.add('dead');
});

window.shell.onFileChanged((id, name) => {
  reloadView(id, id === st.active ? `<b>${esc(name)}</b> 변경 감지 · 새로고침됨` : null);
});

// 경계 드래그로 크기 조절
$('resizer').addEventListener('mousedown', (e) => {
  e.preventDefault();
  document.body.classList.add('dragging');
  $('resizer').classList.add('drag');
  const r = $('main').getBoundingClientRect();
  const move = (ev) => {
    st.size = st.pos === 'right'
      ? Math.min(Math.max(r.right - ev.clientX, 240), r.width - 300)
      : Math.min(Math.max(r.bottom - ev.clientY, 120), r.height - 160);
    layout();
  };
  const up = () => {
    document.removeEventListener('mousemove', move);
    document.removeEventListener('mouseup', up);
    document.body.classList.remove('dragging');
    $('resizer').classList.remove('drag');
    save();
  };
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', up);
});

// 플로팅: 헤더를 끌어 옮기고, 오른쪽 아래 모서리로 크기 조절
function startFloatDrag(e, mode) {
  e.preventDefault();
  const f0 = { ...clampFloat() }, x0 = e.clientX, y0 = e.clientY;
  document.body.classList.add('dragging', mode === 'move' ? 'moving' : 'sizing');
  const move = (ev) => {
    const dx = ev.clientX - x0, dy = ev.clientY - y0;
    st.float = mode === 'move' ? { ...f0, x: f0.x + dx, y: f0.y + dy } : { ...f0, w: f0.w + dx, h: f0.h + dy };
    layout();
  };
  const up = () => {
    document.removeEventListener('mousemove', move);
    document.removeEventListener('mouseup', up);
    document.body.classList.remove('dragging', 'moving', 'sizing');
    save();
  };
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', up);
}
document.querySelector('.term-head').addEventListener('mousedown', (e) => {
  if (st.pos === 'float' && !e.target.closest('button')) startFloatDrag(e, 'move');
});
$('termGrip').addEventListener('mousedown', (e) => startFloatDrag(e, 'size'));
window.addEventListener('resize', () => { if (st.pos === 'float') layout(); });

// 터미널 영역 크기가 바뀌면 xterm·pty 크기도 맞춘다
let fitRaf;
new ResizeObserver(() => {
  cancelAnimationFrame(fitRaf);
  fitRaf = requestAnimationFrame(() => safeFit(terms[st.active]));
}).observe($('termBody'));

/* ---------- 시작 ---------- */

(async () => {
  setTheme(st.theme);
  setSystems(await window.shell.systems());
  st.open = st.open.filter((id) => byId[id]);
  if (!st.open.length) st.open = DEFAULT.open.filter((id) => byId[id]);
  if (!byId[st.active]) st.active = st.open[0] || null;
  render();
})();
