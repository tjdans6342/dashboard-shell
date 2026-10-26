/* 렌더러: 탭 · 대시보드(webview) · 터미널(xterm) · ⌘K 팔레트 */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const ROOT_LABEL = { 'My System': 'My System', 'Career/Projects': 'Career / Projects' };
let SYSTEMS = [];
let byId = {};

/* 상태: 레이아웃·열린 탭은 localStorage에 (5단계에서 OneDrive 설정 파일로 이동 예정) */
const DEFAULT = { open: ['cashflow'], active: 'cashflow', term: true, right: false, size: 280 };
const st = (() => {
  try { return { ...DEFAULT, ...JSON.parse(localStorage.getItem('shell-state') || 'null') }; }
  catch { return { ...DEFAULT }; }
})();
const save = () => {
  try {
    const { open, active, term, right, size } = st;
    localStorage.setItem('shell-state', JSON.stringify({ open, active, term, right, size }));
  } catch {}
};

const views = {};  // 탭 id → webview (탭 전환해도 상태 유지)
const terms = {};  // 탭 id → { term, fit, host, dead }
const busy = {};   // 탭 id → 출력이 멎으면 점을 끄는 타이머

/* ---------- 탭 ---------- */

function renderTabs() {
  $('tabs').innerHTML = st.open.map((id, i) => {
    const s = byId[id];
    const kind = s.server ? '서버' : s.termOnly ? '터미널' : '';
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
  if (views[id]) { views[id].remove(); delete views[id]; window.shell.unwatch(id); }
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
  if (s.termOnly) {
    emptyState(`<div><h2>대시보드 없는 프로젝트</h2><p>이 프로젝트는 터미널로만 작업합니다.</p><button class="btn" data-act="openTerm">터미널 열기</button></div>`);
  } else if (s.server) {
    // 6단계에서 .server.json 읽기 + 빈 상태 재확인으로 구현
    emptyState(`<div><h2>서버형 연결은 아직 준비 중</h2><p>SwiftBar 로 서버를 켠 뒤 브라우저에서 열어 주세요.</p><code>${esc(s.dir)}</code></div>`);
  } else {
    viewFor(s).classList.add('on');
  }
}

function viewFor(s) {
  if (views[s.id]) return views[s.id];
  const v = document.createElement('webview');
  v.setAttribute('partition', 'persist:dashboards'); // 대시보드 localStorage 유지
  v.setAttribute('src', s.url);
  v.addEventListener('did-fail-load', (e) => {
    if (e.errorCode !== -3) toast(`<b>${esc(s.entry)}</b> 를 열지 못했어요 (${esc(e.errorDescription)})`);
  });
  views[s.id] = v;
  $('view').appendChild(v);
  window.shell.watch(s.id);
  return v;
}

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

const XTERM_THEME = {
  background: '#00000000', foreground: '#d6d6d0', cursor: '#d6d6d0', cursorAccent: '#1e1f22',
  selectionBackground: '#4a5a7a88',
  scrollbarSliderBackground: '#ffffff1a',
  scrollbarSliderHoverBackground: '#ffffff33',
  scrollbarSliderActiveBackground: '#ffffff4d',
};

function termFor(s) {
  if (terms[s.id]) return terms[s.id];
  const host = document.createElement('div');
  host.className = 'xhost';
  $('termBody').appendChild(host);
  const term = new Terminal({
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, "Apple SD Gothic Neo", monospace',
    fontSize: 13,
    lineHeight: 1.2,
    allowTransparency: true,
    cursorBlink: true,
    scrollback: 10000,
    macOptionIsMeta: false,
    theme: XTERM_THEME,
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
  m.classList.toggle('right', st.right);
  m.classList.toggle('hide-term', !st.term);
  t.style.height = st.right ? '' : st.size + 'px';
  t.style.width = st.right ? Math.max(st.size, 320) + 'px' : '';
  $('toggleTerm').classList.toggle('on', st.term);
}

function render() { renderTabs(); showView(); layout(); showTerm(); save(); }

function setTerm(v) {
  st.term = v;
  layout(); showTerm(); save();
  if (v) focusTerm();
}
function flipTerm() { st.right = !st.right; layout(); showTerm(); save(); }

let toastTimer;
function toast(html) {
  const t = $('toast');
  t.innerHTML = html;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 2200);
}

/* ---------- ⌘K 팔레트 ---------- */

const COMMANDS = [
  { cmd: true, name: '터미널 토글', hint: '⌘J', run: () => setTerm(!st.term) },
  { cmd: true, name: '터미널 위치 전환 (아래 ⇄ 오른쪽)', hint: '⌘\\', run: flipTerm },
  { cmd: true, name: '새로고침', hint: '⌘R', run: () => reloadView(st.active) },
  { cmd: true, name: '탭 닫기', hint: '⌘W', run: () => st.active && closeTab(st.active) },
];
let pitems = [], psel = 0;

function openPalette() {
  if ($('scrim').classList.contains('on')) return closePalette();
  $('scrim').classList.add('on');
  $('q').value = '';
  filter();
  $('q').focus();
}
function closePalette() { $('scrim').classList.remove('on'); }

function filter() {
  const raw = $('q').value.trim(), cmdMode = raw.startsWith('>');
  const q = (cmdMode ? raw.slice(1) : raw).trim().toLowerCase();
  const hit = (x) => !q || (x.name + ' ' + (x.dir || '')).toLowerCase().includes(q);
  pitems = cmdMode ? COMMANDS.filter(hit) : [...SYSTEMS.filter(hit), ...(q ? COMMANDS.filter(hit) : [])];
  psel = 0;
  drawList();
}

function drawList() {
  let html = '', last = null;
  pitems.forEach((x, i) => {
    const g = x.cmd ? '명령' : ROOT_LABEL[x.root] || x.root;
    if (g !== last) { html += `<div class="pgroup">${esc(g)}</div>`; last = g; }
    const badge = x.server ? '<span class="badge">서버</span>' : x.termOnly ? '<span class="badge">터미널</span>' : '';
    const sub = x.cmd ? (x.hint ? `<kbd>${x.hint}</kbd>` : '') : `<span class="s">${esc(x.dir)}${st.open.includes(x.id) ? ' · 열림' : ''}</span>`;
    html += `<div class="pitem ${i === psel ? 'sel' : ''}" data-i="${i}"><span class="t">${esc(x.name)}</span>${badge}${sub}</div>`;
  });
  $('plist').innerHTML = html || '<div class="pgroup">결과 없음</div>';
  $('plist').querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}

function choose(i) {
  const x = pitems[i];
  if (!x) return;
  closePalette();
  x.cmd ? x.run() : activate(x.id);
}

/* ---------- 이벤트 ---------- */

$('tabs').addEventListener('click', (e) => {
  const c = e.target.closest('[data-close]');
  if (c) return closeTab(c.dataset.close);
  const t = e.target.closest('.tab');
  if (t) activate(t.dataset.id);
});
$('empty').addEventListener('click', (e) => { if (e.target.closest('[data-act="openTerm"]')) setTerm(true); });
$('openPalette').onclick = openPalette;
$('toggleTerm').onclick = () => setTerm(!st.term);
$('hideTerm').onclick = () => setTerm(false);
$('flipTerm').onclick = flipTerm;
$('scrim').addEventListener('mousedown', (e) => { if (e.target === $('scrim')) closePalette(); });
$('plist').addEventListener('click', (e) => { const it = e.target.closest('.pitem'); if (it) choose(+it.dataset.i); });
$('q').addEventListener('input', filter);
$('q').addEventListener('keydown', (e) => {
  if (e.isComposing) return; // 한글 조합 중 Enter 무시
  if (e.key === 'ArrowDown') { psel = Math.min(psel + 1, pitems.length - 1); drawList(); e.preventDefault(); }
  else if (e.key === 'ArrowUp') { psel = Math.max(psel - 1, 0); drawList(); e.preventDefault(); }
  else if (e.key === 'Enter') choose(psel);
  else if (e.key === 'Escape') closePalette();
});

// 단축키는 메인 프로세스의 메뉴 accelerator가 보내준다
window.shell.onMenu((action, arg) => {
  if (action === 'palette') openPalette();
  else if (action === 'toggleTerm') setTerm(!st.term);
  else if (action === 'flipTerm') flipTerm();
  else if (action === 'reload') reloadView(st.active);
  else if (action === 'devtools') views[st.active]?.openDevTools();
  else if (action === 'closeTab') { if (st.active) closeTab(st.active); }
  else if (action === 'tab') { const id = st.open[arg]; if (id) activate(id); }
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
    st.size = st.right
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

// 터미널 영역 크기가 바뀌면 xterm·pty 크기도 맞춘다
let fitRaf;
new ResizeObserver(() => {
  cancelAnimationFrame(fitRaf);
  fitRaf = requestAnimationFrame(() => safeFit(terms[st.active]));
}).observe($('termBody'));

/* ---------- 시작 ---------- */

(async () => {
  SYSTEMS = await window.shell.systems();
  byId = Object.fromEntries(SYSTEMS.map((s) => [s.id, s]));
  st.open = st.open.filter((id) => byId[id]);
  if (!byId[st.active]) st.active = st.open[0] || null;
  render();
})();
