/* 렌더러: 상단 독(내 시스템 = 탭) · 전체 보기 · 대시보드(webview) · 터미널(xterm)·채팅 · ⌘K 팔레트 */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let SYSTEMS = [];
let byId = {};
let META = {}; // 시스템 id → { favicon, autoName, updated } (main이 파일에서 읽어 온다)

/* 상태: 레이아웃·열린 탭은 localStorage에 (5단계에서 OneDrive 설정 파일로 이동 예정) */
// pos: 터미널 배치 bottom | right | float. float: 플로팅 카드 위치·크기 (main 기준 px)
const DEFAULT = { open: ['cashflow-system'], active: 'cashflow-system', term: true, pos: 'bottom', float: null, size: 280, termFont: 13, zoom: {}, theme: 'system', mode: 'term', chats: {}, chatSessions: {}, chatHidden: {}, ui: 1, layouts: {}, defs: null, keys: {}, chatOpts: {}, last: {}, phone: {} };
const st = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem('shell-state') || 'null') || {};
    if (!saved.pos && saved.right) saved.pos = 'right'; // 예전 저장값(right: true) 옮기기
    delete saved.right;
    if (saved.keys) delete saved.keys.toggleSide; // 사이드바를 없애며 ⌘S는 없앴다 (전체 보기는 ⌘↑)
    // 처음 위치·형식이 설정으로 생기기 전의 배치: 예전 기본값(아래·터미널)과 같은 값은 '따로 정하지 않음'으로 본다
    if (!saved.defs) for (const l of Object.values(saved.layouts || {})) { if (l.pos === 'bottom') delete l.pos; if (l.mode === 'term') delete l.mode; }
    return { ...DEFAULT, ...saved, defs: { pos: 'auto', mode: 'auto', ...saved.defs } };
  } catch { return { ...DEFAULT }; }
})();
// 터미널 위치·크기·형식(터미널/채팅)은 시스템마다 따로 (사용자 결정). st.pos 등은 '지금 시스템'의 값이고, 저장할 때 layouts에 넣는다
// 위치·형식은 설정의 '처음 위치·형식'(st.defs)과 다를 때만 저장한다. 같으면 기본값을 따라가서, 기본값을 바꾸면 함께 바뀐다
// 적응형(auto): 따로 바꾸지 않은 시스템은 마지막으로 쓴 위치·형식(st.last)을 따르고, 시스템에서 바꾼 것만 저장한다
const LAYOUT_KEYS = ['pos', 'size', 'float', 'mode'];
const DEF_KEYS = ['pos', 'mode'];
const LAYOUT_DEFAULT = { pos: 'bottom', size: 280, float: null, mode: 'term' };
const defOf = (k) => (st.defs[k] === 'auto' ? st.last[k] || LAYOUT_DEFAULT[k] : st.defs[k]);
// 직접 바꿨을 때: 마지막으로 쓴 값으로 기억하고, 이 시스템의 값으로 굳힌다
function pinLayout(k, v) {
  st.last[k] = v;
  if (st.active) (st.layouts[st.active] ||= {})[k] = v;
}
function loadLayout(id) {
  const l = { ...LAYOUT_DEFAULT, pos: defOf('pos'), mode: defOf('mode'), ...(st.layouts[id] || {}) };
  for (const k of LAYOUT_KEYS) st[k] = l[k];
}
const save = () => {
  try {
    if (st.active) {
      const l = Object.fromEntries(LAYOUT_KEYS.map((k) => [k, st[k]])), prev = st.layouts[st.active] || {};
      for (const k of DEF_KEYS) if (st.defs[k] === 'auto' ? !(k in prev) : l[k] === st.defs[k]) delete l[k];
      st.layouts[st.active] = l;
    }
    const { open, active, termFont, zoom, theme, chats, chatSessions, chatHidden, ui, layouts, defs, keys, chatOpts, last, phone } = st;
    localStorage.setItem('shell-state', JSON.stringify({ open, active, termFont, zoom, theme, chats, chatSessions, chatHidden, ui, layouts, defs, keys, chatOpts, last, phone }));
  } catch {}
};
// 시작하자마자 지금 시스템의 배치를 올린다. 시작 중에 save()가 먼저 불려 기본값으로 덮어쓰지 않게
// (예전처럼 앱 전체 하나로 저장된 값이 있으면 지금 시스템의 배치로 옮긴다)
if (st.active && !st.layouts[st.active]) st.layouts[st.active] = Object.fromEntries(LAYOUT_KEYS.filter((k) => !DEF_KEYS.includes(k)).map((k) => [k, st[k] ?? LAYOUT_DEFAULT[k]]));
if (st.active) loadLayout(st.active);
if (!st.last.pos) st.last = { pos: st.pos, mode: st.mode }; // 적응형의 첫 기준: 지금 시스템의 배치
// 터미널/채팅 버튼을 지금 시스템의 형식에 맞춘다
function syncModeUI() {
  document.querySelectorAll('#modeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === st.mode));
  $('term').classList.toggle('chat', st.mode === 'chat');
  const to = st.mode === 'chat' ? '터미널' : '채팅';
  $('moveSess').dataset.tip = `지금 대화를 ${to}으로 옮기기`;
}

const views = {};  // 탭 id → webview (탭 전환해도 상태 유지)
const terms = {};  // 탭 id → { term, fit, host, dead }
const busy = {};   // 탭 id → 출력이 멎으면 점을 끄는 타이머
// 터미널을 켰는지는 시스템마다 따로 (다른 시스템으로 넘어가도 따라오지 않게, 사용자 결정). 앱을 켤 때는 모두 닫힌 채로
const termShown = {};

/* ---------- 상단 독: 내 시스템 (탭 역할) ----------
   사이드바 대신 상단 바 가운데의 아이콘 줄 (2026-10-28 사용자 결정: 세로 목록·글자 탭은 브라우저처럼 보인다).
   모두 아이콘만(지금 보는 것은 바탕으로 표시, 2026-10-31 사용자 결정), 마우스를 올리면 이름·단축키·상태. 맨 왼쪽 로고 = 전체 보기 */

const STALE_DAYS = 7;
// 아이콘: 직접 정한 것(이모지·글자) → 대시보드 자체 아이콘(파비콘) → 이름 첫 글자(이름으로 정한 색, 글자 아이콘끼리도 구분되게)
function letterBg(name) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `linear-gradient(135deg,hsl(${h} 52% 58%),hsl(${(h + 28) % 360} 52% 46%))`;
}
function iconHtml(s) {
  if (s.icon) return `<span class="ico">${esc(s.icon)}</span>`;
  const fav = META[s.id]?.favicon;
  if (fav) return `<span class="ico"><img src="${esc(fav)}" alt=""></span>`;
  const name = (s.name || s.dir).trim();
  return `<span class="ico letter" style="background:${letterBg(name)}">${esc(name.charAt(0).toUpperCase())}</span>`;
}
const isStale = (id) => META[id]?.updated && Date.now() - META[id].updated > STALE_DAYS * 86400000;
/* 구성: 사용자가 가져다 놓은 것만 (settings.json의 sidebar — 이름은 예전 사이드바 그대로)
   TREE = [{ path } | { folder, open, items: [{ path }] }]. folder = 그룹. 놓지 않은 시스템은 ⌘K·전체 보기로 열고, 연 동안 독 끝에 임시로 보인다 */
let TREE = [];
const idOf = (p) => SYSTEMS.find((s) => s.cwd === p)?.id;
const treePaths = () => TREE.flatMap((e) => (e.folder != null ? e.items.map((x) => x.path) : [e.path]));
const inTree = (id) => treePaths().includes(byId[id]?.cwd);
const tempIds = () => st.open.filter((id) => byId[id] && !inTree(id));
// ⌘1~9: 독에 보이는 순서 (그룹 안 포함), 그다음 임시로 연 것
const sideOrder = () => [...treePaths().map(idOf).filter(Boolean), ...tempIds()];
async function saveTree() {
  TREE = await window.shell.setSidebar(TREE);
  renderSide();
}
// 켜짐 = 화면(webview)이 메모리에 올라가 있거나, 터미널이 돌거나, 서버가 켜져 있다. 30분 안 보면 화면을 내리므로 꺼질 수 있다
const isOn = (id) => !!views[id] || !!(terms[id] && !terms[id].dead) || (byId[id]?.kind === 'server' && !!serverUp[id]);
// 상태 한 줄: Claude(기다림 > 끝남·안 봄 > 작업 중) > 출력 중 > 서버 > 갱신
function statusOf(id) {
  const s = byId[id], cl = CL[id];
  if (cl?.st === 'wait') return { cls: 'wait', text: cl.why, detail: cl.detail };
  if (unseen[id]) return { cls: 'done', text: '끝남 · 안 봄', detail: unseenTxt(id) };
  if (cl?.st === 'busy') return { cls: 'busy', text: `작업 중 · ${agoMin(cl.since)}`, detail: cl.detail };
  if (busy[id]) return { cls: 'busy', text: '작업 중' };
  // 서버는 볼 때만 켜지므로 켜짐 = 화면 켜짐(아래 점)과 같다. 따로 초록 점을 달지 않는다(사용자 결정)
  if (s.kind === 'server') return { cls: '', text: serverUp[id] ? '서버 켜짐' : '서버 꺼짐' };
  if (s.kind === 'term') return { cls: '', text: '터미널 전용' };
  const u = META[id]?.updated;
  if (!u) return { cls: '', text: '' };
  const d = Math.floor((Date.now() - u) / 86400000);
  return { cls: d >= STALE_DAYS ? 'old' : '', text: d < 1 ? '오늘 갱신' : `${d}일 전 갱신` };
}
/* ---------- Claude 현황 ----------
   시스템마다 Claude가 무엇을 하는지: 터미널·Garden 밖의 claude는 세션 파일(~/.claude/sessions, main의 claude:status), 채팅은 화면이 직접 안다.
   허락 기다림 > 끝남(안 봄) > 작업 중. 다른 시스템을 보는 중에 기다리거나 끝나면 토스트로 알리고, 누르면 그 시스템으로 간다.
   '안 봄'은 그 시스템을 열면 풀린다 */
let CL = {};          // 시스템 id → { st: 'wait'|'busy', why, since, detail }
const unseen = {};    // 시스템 id → 끝난 일 [{ text, bg }] (그 시스템을 열 때까지)
const unseenTxt = (id) => { const a = unseen[id] || []; return a.length > 1 ? `${a.length}개 끝남 · 마지막: ${a[a.length - 1].text}` : a[0]?.text || ''; };
/* 세션별로 따라간다(2026-11-05 사용자 요청: claude agents로 한 시스템에서 세션 여러 개를 오가며 쓴다).
   시스템 상태(기다림 > 작업 중)는 그대로 합치지만, 끝남은 세션마다: 다른 세션이 아직 돌아도, 같은 시스템을 보고 있어도
   그 세션을 보고 있지 않으면 알린다. 보고 있다 = 지금 시스템이고(Garden 터미널·채팅·밖 터미널의 claude는 전처럼 시스템 단위),
   claude agents 세션이면 터미널 제목이 그 세션 이름일 때(들어가 있는 세션) */
let SES = {};         // 세션 키 → { id, since, name, detail, bg, chat }
function sessSeen(o) {
  if (o.id !== st.active) return false;
  // 채팅은 대화마다: 같은 시스템이어도 뒤에서 돌던 대화가 끝나면 알린다. 화면을 버린 대화는 보던 중에 끝난 것이다(쉬는 대화만 버린다)
  if (o.key) return !convs[o.key] || chats[o.id] === convs[o.key];
  if (!o.bg) return true;
  return st.term && st.mode === 'term' && !!o.name && terms[o.id]?.title === o.name;
}
function sessDone(o) {
  const id = o.id;
  if (!byId[id]) return;
  // 기록·할 일은 보고 있는 시스템이어도 갱신한다(아래 return은 끝남 알림만 건너뛴다)
  delete LOGS[id]; // 방금 끝난 줄이 로그에 들어가게
  organizeSoon(id); // 방금 끝난 요청을 할 일에 붙인다
  if (sessSeen(o)) {
    // 보던 시스템·대화라도 Garden이 앞에 없으면 말풍선은 띄운다(2026-12-11 사용자 피드백: 시켜 놓고 다른 앱으로 가면 끝나도 아무 알림이 없었다).
    // 돌아오면 그 화면이 그대로 보이므로 '끝남 · 안 봄'(섬·메뉴 막대 ✓)으로는 남기지 않는다
    if (!document.hasFocus()) bubbleSend(id, 'done', o);
    return;
  }
  (unseen[id] ||= []).push({ text: `${o.detail} · ${agoMin(o.since)} 걸림`, bg: o.bg, key: o.key });
  if (o.key && convs[o.key]) convs[o.key].doneUnseen = true;
  fresh[id] = Date.now();
  grown[id] = Date.now();
  setTimeout(() => $('dock').querySelector(`.d[data-id="${id}"]`)?.classList.remove('fresh'), 900);
  if (document.hasFocus()) islOpen(id);
  else { bubbleSend(id, 'done', o); popLater.add(id); }
}
// Garden이 앞에 없을 때: 메뉴 막대 아이콘 아래 말풍선(main이 Garden 창 포커스를 다시 확인한다). Dock을 튀기던 것을 대신한다(2026-11-16 사용자 결정)
function bubbleSend(id, kind, o) {
  const s = byId[id];
  if (!s || !o) return;
  const took = agoMin(o.since);
  window.shell.bubble(kind === 'wait' ? { id, kind, name: s.name, text: WAIT_SAY[o.why] || '기다려요', detail: o.detail || '', since: o.since }
    : { id, kind, name: s.name, text: took === '방금' ? '끝났어요' : `끝났어요 · ${took} 걸림`, detail: o.detail || '' });
}
const SIDKIND = {};   // 세션 id → '터미널' | 'Garden 밖' (켜져 있을 때 본 것, 작업 로그의 세션 이름표)
const agoMin = (t) => { const m = Math.floor((Date.now() - t) / 60000); return m < 1 ? '방금' : m < 60 ? `${m}분` : `${Math.floor(m / 60)}시간 ${m % 60}분`; };
const WAIT_WHY = { 'permission prompt': '허락 기다림', 'input needed': '답 기다림', 'dialog open': '선택 기다림', 'goal proposal': '확인 기다림' };
const WAIT_SAY = { '허락 기다림': '허락을 기다려요', '답 기다림': '답을 기다려요', '선택 기다림': '선택을 기다려요', '확인 기다림': '확인을 기다려요', '계획 확인 기다림': '계획 확인을 기다려요' };
const sysOfCwd = (cwd) => SYSTEMS.filter((s) => cwd === s.cwd || cwd.startsWith(s.cwd + '/')).sort((a, b) => b.cwd.length - a.cwd.length)[0]?.id;
/* '선택 기다림'(waitingFor: dialog open)은 사용자가 직접 연 /usage·/model·/resume·/permissions·/config 화면도 같은 값이다
   (Claude Code는 둘을 구별해 적지 않는다, 2.1.325 확인). 그래서 /usage만 열어도 섬이 뜨고 Dock이 튀었다(2026-11-14 사용자 피드백).
   Claude가 띄우는 것(사용량 소진으로 멈춤·다른 모델로 넘어감 등)은 작업 중에 뜬다 → 직전 상황으로 가린다:
   쉬던 중에 열렸거나 그 Garden 터미널에서 ↩를 누른 직후면 사용자가 연 것으로 보고, 열기 전 상태(쉼·작업 중)로 친다 */
const RAW_ST = {};    // 세션 키 → { status, self } 지난번 상태
const termEnter = {}; // 터미널(시스템 id) → 마지막으로 ↩를 누른 시각
function selfDialog(x, k) {
  if (x.status !== 'waiting' || x.waitingFor !== 'dialog open') return null;
  const p = RAW_ST[k];
  if (!p) return null; // 처음 보는 세션: 모르니 지금처럼 기다림
  if (p.self) return p.self;
  if (p.status === 'waiting') return null;
  if (p.status === 'idle' || (x.termId && Date.now() - (termEnter[x.termId] || 0) < 6000)) return p.status;
  return null;
}
async function pollClaude() {
  let list = [];
  try { list = await window.shell.claudeStatus(); } catch {}
  for (const x of list) {
    const k = x.sessionId || 'pid:' + x.pid;
    x.self = selfDialog(x, k);
    if (x.self) { x.status = x.self; x.waitingFor = undefined; }
    RAW_ST[k] = { status: x.status, self: x.self, seen: Date.now() };
  }
  for (const [k, o] of Object.entries(RAW_ST)) if (Date.now() - o.seen > 60000) delete RAW_ST[k];
  const next = {};
  // sids: 지금 돌고 있는 세션 ID들 (작업 로그에서 '지금' 줄을 찾는다)
  // key: 기다림이 채팅 대화에서 왔으면 그 대화 (섬을 누르면 그 대화로)
  const put = (id, st, why, since, detail, sid, key) => {
    const o = next[id];
    if (!o || (st === 'wait' && o.st !== 'wait')) next[id] = { st, why, since, detail, sids: [...(o?.sids || [])], key };
    else if (st === o.st && since < o.since) o.since = since;
    if (sid) next[id].sids.push(sid);
  };
  for (const x of list) if (x.sessionId) SIDKIND[x.sessionId] = x.termId ? '터미널' : 'Garden 밖';
  const cur = {};
  for (const x of list) {
    const id = x.termId || sysOfCwd(x.cwd);
    if (!id || (x.status !== 'busy' && x.status !== 'waiting')) continue;
    const where = x.termId ? terms[x.termId]?.title || x.name || '터미널' : x.bg ? `세션 · ${x.name || '이름 없음'}` : `Garden 밖 터미널${x.name ? ' · ' + x.name : ''}`;
    put(id, x.status === 'waiting' ? 'wait' : 'busy', WAIT_WHY[x.waitingFor] || '기다림', x.since, where, x.sessionId);
    cur[x.sessionId || 'pid:' + x.pid] = { id, since: x.since, name: x.name, detail: where, bg: !x.termId && x.bg, term: !!x.termId,
      st: x.status === 'waiting' ? 'wait' : 'busy', why: WAIT_WHY[x.waitingFor] || '기다림' };
  }
  // 채팅은 대화마다 (뒤에서 도는 대화도)
  for (const c of Object.values(convs)) {
    if (!c.sending && !bgRun(c)) continue;
    if (!c.sending) c.busySince = c.busySince || agentSince(c); // 백그라운드 서브 에이전트만 도는 중: 처음 맡긴 때부터
    const id = c.id, card = c.list.querySelector('.cperm .cbtns');
    const what = c.lastAsk ? `채팅 · ${c.lastAsk}` : '채팅';
    const why = card?.closest('.cplan') ? '계획 확인 기다림' : card?.closest('.cask') ? '답 기다림' : '허락 기다림';
    if (card) put(id, 'wait', why, c.busySince, what, c.sessionId, c.key);
    else put(id, 'busy', '', c.busySince || Date.now(), what, c.sessionId);
    cur['chat:' + c.key] = { id, since: c.busySince || Date.now(), detail: what, chat: true, key: c.key,
      st: card ? 'wait' : 'busy', why };
  }
  // 세션이 끝남(작업 중·기다림 → 쉼 또는 꺼짐). 걸린 시간은 처음 본 때부터
  for (const [k, o] of Object.entries(SES)) if (!cur[k]) sessDone(o);
  // 세션이 새 요청을 시작함(쉼 → 작업 중): 그 요청도 바로 할 일에 붙인다(사용자 결정: 끝날 때만 고르면 긴 작업 동안 '지금'이 이전 할 일에 붙어 있었다)
  for (const [k, o] of Object.entries(cur)) if (!SES[k]) organizeSoon(o.id);
  for (const [k, o] of Object.entries(cur)) if (SES[k]) o.since = Math.min(o.since, SES[k].since);
  SES = cur;
  usageWatch(list);
  for (const id of new Set([...Object.keys(CL), ...Object.keys(next)])) {
    const was = CL[id]?.st, now = next[id]?.st, s = byId[id];
    if (!s || was === now) continue;
    if (now === 'wait') {
      // 독에서 그 아이콘이 섬으로 늘어나 풀릴 때까지 남는다. 처음엔 섬이 크게 펼쳐져 무엇을 기다리는지 4초 보여 준다.
      // Garden이 앞에 없으면 메뉴 막대 아이콘 아래 말풍선(전엔 Dock이 튀었다), 돌아왔을 때 펼친다
      grown[id] = Date.now();
      if (document.hasFocus()) setTimeout(() => islOpen(id), 650);
      else { bubbleSend(id, 'wait', next[id]); popLater.add(id); }
    }
  }
  const sig = (o) => JSON.stringify(Object.entries(o).map(([k, v]) => [k, v.st, v.why, v.detail, agoMin(v.since)]));
  const changed = sig(CL) !== sig(next);
  CL = next;
  if (changed) renderSide();
  islSweep();
  traySync();
}
/* 메뉴 막대(main의 Tray): 독의 섬과 같은 판단을 시스템별로 보낸다. 바뀔 때만.
   막대 글 = 작업 중 세션 수 · 기다림(이유가 하나면 '허락 1') · ✓끝남(안 봄). 목록 = 기다림 · 작업 중 · 끝남, 시스템마다 한 줄(세션이 여럿이면 (N)) */
let traySig = '';
function traySync() {
  const ses = Object.values(SES).filter((o) => byId[o.id]);
  const rows = [];
  for (const s of SYSTEMS) {
    const id = s.id, c = CL[id], w = ses.filter((o) => o.id === id && o.st === 'wait');
    const b = ses.filter((o) => o.id === id && o.st === 'busy').sort((x, y) => x.since - y.since);
    if (c?.st === 'wait') rows.push({ id, st: 'wait', name: s.name, text: WAIT_SAY[c.why] || '기다려요', detail: c.detail, since: c.since, n: Math.max(1, w.length) });
    if (b.length) rows.push({ id, st: 'busy', name: s.name, detail: b[0].detail, since: b[0].since, n: b.length });
    if (unseen[id]?.length) rows.push({ id, st: 'done', name: s.name, detail: unseenTxt(id), n: unseen[id].length });
  }
  rows.sort((x, y) => (x.since || 0) - (y.since || 0)); // 오래 기다린 것·오래 일한 것부터 (끝남은 시스템 순서 그대로)
  const w = ses.filter((o) => o.st === 'wait'), whys = new Set(w.map((o) => o.why));
  const nb = ses.filter((o) => o.st === 'busy').length, nd = rows.filter((r) => r.st === 'done').reduce((a, r) => a + r.n, 0);
  const title = [nb ? String(nb) : '', w.length ? `${whys.size === 1 ? WAIT_SHORT[[...whys][0]] || '기다림' : '기다림'} ${w.length}` : '', nd ? `✓${nd}` : ''].filter(Boolean).join(' · ');
  const d = { title, wait: w.length > 0, rows };
  const sig = JSON.stringify(d);
  if (sig === traySig) return;
  traySig = sig;
  window.shell.traySet(d);
}
// 섬·메뉴 막대에서 그 시스템으로: 기다림이면 그 대화(채팅) 또는 터미널까지, 끝남이면 끝난 대화(claude agents 세션이면 터미널),
// 작업 중이면 그 대화(채팅) 또는 Garden 터미널
function goClaude(id, kind) {
  const ses = Object.values(SES).filter((o) => o.id === id && o.st === 'busy');
  const ck = kind === 'wait' ? CL[id]?.key : kind === 'busy' ? ses.find((o) => o.chat)?.key : unseen[id]?.findLast((x) => x.key && convs[x.key])?.key;
  const term = kind === 'wait' || (kind === 'busy' ? ses.some((o) => o.term) : unseen[id]?.some((x) => x.bg));
  closeOverview(true); activate(id);
  if (ck && convs[ck]) goConv(ck);
  else if (term) setTerm(true);
}
window.shell.onTrayGo((id, kind) => { if (byId[id]) goClaude(id, kind); });
// 정기 작업 알림(Garden Gate가 시스템의 jobs.mjs에서 받음): 누르면 그 시스템 대시보드를 알림이 준 해시(#…)로.
// 대시보드가 아직 안 열렸으면(서버를 켜는 중) 다 읽힐 때까지 기다렸다가. 해시만 바꾸므로 페이지는 다시 읽지 않는다(시스템은 hashchange로 그 화면을)
function goPage(id, hash) {
  if (!byId[id]) return;
  closeOverview(true);
  activate(id);
  if (!/^#[^\s]{1,200}$/.test(hash || '')) return;
  const t0 = Date.now();
  const tryIt = () => {
    if (st.active !== id) return;
    const v = views[id];
    if (v?.dataset.ready) { v.executeJavaScript(`location.hash = ${JSON.stringify(hash)}; 0`).catch(() => {}); return; }
    if (Date.now() - t0 < 20e3) setTimeout(tryIt, 300);
  };
  tryIt();
}
window.shell.onJobGo((id, p) => goPage(id, p));
window.shell.onJobNote((d) => { if (byId[d?.id]) toast(`<b>${esc(d.title || d.name)}</b>${d.body ? ` · ${esc(d.body)}` : ''}`, () => goPage(d.id, d.path)); });
// 다이내믹 아일랜드처럼(사용자 결정): 나를 기다리는 시스템은 독 아이콘이 검은 섬(아이콘 · ● 허락 · 0:32)으로 늘어나 풀릴 때까지 남는다.
// 펼칠 때는 따로 창을 띄우지 않고 그 섬이 옆으로 넓어지면서 아래로도 자라 둥근 사각형이 된다(사용자 피드백: 옆으로만은 너무 길고, 따로 뜨는 창은 섬 같지 않다).
// 기다림이 시작될 때 4초·섬에 마우스를 올린 동안. 끝난 순간에도 그 아이콘이 잠깐 섬이 되어 3초 펼친다
const fresh = {};       // 시스템 id → 막 끝난 시각 (초록 고리 채우기를 한 번만)
const grown = {};       // 시스템 id → 섬이 된 시각 (늘어나는 움직임을 한 번만)
const bigUntil = {};    // 시스템 id → 펼쳐 두는 시각
const bigT = {};
let islHover = null;
const popLater = new Set(); // Garden이 앞에 없을 때 생긴 기다림·끝남: 돌아오면 펼친다
const WAIT_SHORT = { '허락 기다림': '허락', '답 기다림': '답', '선택 기다림': '선택', '확인 기다림': '확인', '계획 확인 기다림': '계획' };
const clock = (t) => { const x = Math.max(0, Math.floor((Date.now() - t) / 1000)); return x < 3600 ? `${Math.floor(x / 60)}:${String(x % 60).padStart(2, '0')}` : `${Math.floor(x / 3600)}시간+`; };
setInterval(() => $('dock').querySelectorAll('.d time[data-since]').forEach((t) => { t.textContent = clock(+t.dataset.since); }), 1000);
const dockEl = (id) => $('dock').querySelector(`.d[data-id="${id}"]`);
const isBig = (id) => islHover === id || Date.now() < (bigUntil[id] || 0);
// 펼친 섬은 독 아래로 자라므로 그동안 독의 넘침을 보이게 한다(평소엔 가로 스크롤이라 잘린다)
const syncTall = () => $('dock').classList.toggle('tall', !!$('dock').querySelector('.d.big, .d.shrink'));

/* 작업 로그: 그 시스템의 "요청 → 마지막 답"을 시간순으로 쌓아 보인다(사용자 결정: 항목별 카드보다 로그). 지금 시스템 것만 상단 바 '작업 로그'로
   (아이콘마다 펼치면 난잡하다, 사용자 피드백). 대화 기록 파일에서 읽으므로(main claude:log) Garden 밖 터미널·지난 일도 보인다. 진행 중이면 맨 위 줄이 '지금 ▸ 도구' */
const LOGS = {};        // 시스템 id → { at, turns }
const LOG_DAYS = 3;
// 걸린 시간: 1m … 59m, 1h+ (한 시간 넘는 건 자세할 필요 없다, 사용자 결정)
const durTxt = (ms) => { const m = Math.max(1, Math.round(ms / 60000)); return m < 60 ? `${m}m` : '1h+'; };
const hhmm = (t) => new Date(t).toTimeString().slice(0, 5);
function whenTxt(t) {
  const d0 = new Date().setHours(0, 0, 0, 0);
  if (t >= d0) return hhmm(t);
  if (t >= d0 - 86400000) return `어제 ${hhmm(t)}`;
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}
const chatSids = (id) => new Set((st.chatSessions[id] || []).map((x) => x.id));
// 세션별로 묶는다: 돌고 있는 세션이 위에서 펼쳐져 있고, 끝난 세션은 접힌 한 줄(누르면 펼침). 세션 안은 최근 요청부터
const logFold = {};     // 세션 id → true 펼침 / false 접음 (사용자가 누른 것)
function sessLabel(id, ses) {
  const chat = (st.chatSessions[id] || []).find((x) => x.id === ses.sid);
  const kind = chat ? '채팅' : SIDKIND[ses.sid] || '터미널';
  const first = ses.turns[0]?.ask || '';
  return { kind, name: ses.title || chat?.title || first };
}
function logRows(id, sessions, live) {
  const sids = new Set(live ? CL[id]?.sids || [] : []);
  const order = [...sessions].sort((a, b) => (sids.has(b.sid) ? 1 : 0) - (sids.has(a.sid) ? 1 : 0));
  return order.map((ses, i) => {
    const on = sids.has(ses.sid), lab = sessLabel(id, ses), last = ses.turns[ses.turns.length - 1];
    const open = logFold[ses.sid] ?? (on || (i === 0 && !sids.size));
    const rows = !open ? '' : [...ses.turns].reverse().map((x, j) => {
      const now = on && j === 0; // 돌고 있는 세션의 마지막 요청 = 지금
      const sub = now ? `▸ ${esc(x.tool || '생각하는 중')}` : x.reply ? `→ ${esc(x.reply)}` : '';
      return `<span class="lg ${now ? 'now' : ''}"><time>${now ? '지금' : whenTxt(x.at)}</time><span class="lg-t"><b>${esc(x.ask)}</b>${sub ? `<small>${sub}</small>` : ''}</span><em>${durTxt((now ? Date.now() : x.end) - x.at)}</em></span>`;
    }).join('');
    return `<div class="ls ${open ? 'open' : ''} ${on ? 'live' : ''}"><button class="ls-h" data-sid="${ses.sid}"><i class="ls-a"></i><span class="ls-k">${esc(lab.kind)}</span><span class="ls-n">${esc(lab.name)}</span><em>${on ? '지금' : whenTxt(last.at)} · ${ses.turns.length}</em></button>${rows}</div>`;
  }).join('');
}
// 상태 한 줄 (섬 카드·로그 머리)
function stateHtml(id) {
  const stt = statusOf(id), c = CL[id] || {};
  return stt.cls === 'wait' ? `<span class="ib-s wait">${esc(WAIT_SAY[c.why] || '기다려요')} · <time data-since="${c.since}">${clock(c.since)}</time></span>`
    : stt.cls === 'busy' && c.since ? `<span class="ib-s busy">작업 중 · <time data-since="${c.since}">${clock(c.since)}</time></span>`
    : stt.cls === 'done' ? '<span class="ib-s done">끝났어요</span>' : '';
}
// 섬 카드: 이름 / 상태 / 하는 일 (기다림·끝남일 때 그 아이콘에서)
function cardHtml(id) {
  const s = byId[id], stt = statusOf(id), c = CL[id] || {};
  const detail = stt.cls === 'done' ? unseenTxt(id) : c.detail;
  return `<span class="ib-h"><b>${esc(s.name)}</b><i class="ib-x" role="button" aria-label="닫기">${mi('x')}</i></span><span class="ib-st">${stateHtml(id)}</span>${detail ? `<span class="ib-d">${esc(detail)}</span>` : ''}${stt.cls === 'wait' ? '<span class="ib-go">눌러서 이동</span>' : ''}`;
}
// 펼친 카드 내용을 채우고 높이를 맞춘다
function cardFill(id) {
  const d = dockEl(id);
  if (!d) return;
  const box = d.querySelector('.ib-in');
  box.innerHTML = cardHtml(id);
  d.style.setProperty('--ih', box.offsetHeight + 'px');
}
async function loadLog(id, fresh) {
  if (!fresh && LOGS[id] && Date.now() - LOGS[id].at < 5000) return;
  const cwd = byId[id]?.cwd;
  if (!cwd) return;
  try {
    const r = await window.shell.claudeLog([cwd], Date.now() - LOG_DAYS * 86400000, 10);
    LOGS[id] = { at: Date.now(), sessions: r[cwd] || [] };
  } catch { LOGS[id] = { at: Date.now(), sessions: [] }; }
  if (logOpen() && id === st.active) drawLog();
}
/* 할 일(2026-11-11 사용자 요청: 채팅 한 번이 작업 하나가 아니다. 무엇이 병렬로 돌고, 하다 멈췄고, 미뤘는지 몰랐다).
   시스템의 Claude가 docs/TODO.md 표에 적은 할 일(규칙은 시스템 폴더의 .garden/GARDEN.md, 원본은 src/garden)에 Garden이 진행 중을 붙인다.
   요청마다 어느 할 일인지는 main이 Haiku로 목록에서 고른다(tasks.js). 진행 중 = 손댄 할 일: 맨 위에 지금 세션이 하는 일('지금'),
   그 아래 마지막으로 손댄 시각순, 1시간 넘게 쉰 것은 빨갛게(2026-11-11 사용자 결정: 진행 중·멈춤 두 섹션으로 나누니 30분 안에 손댄 일이
   셋씩 진행 중에 떠 지금 하는 일이 안 보였다). 할 일 = 아직 손 안 댐, 보류·끝남 = 표의 판단. 판단은 패널에서 바로 고친다(그 칸만 쓴다) */
const TASKS = {};         // 시스템 id → tasks:get 결과 { linked, file, items, map, turns, busy, err }
const taskErr = {};       // 시스템 id → 마지막 고르기 오류
const taskFold = {};      // 할 일 이름 → 펼침
const organizedAt = {};   // 시스템 id → 마지막으로 고르기를 부탁한 시각
const STALE_MS = 3600000; // 진행 중인데 이만큼 손 안 대면 빨갛게
const TASK_STATES = ['할 일', '보류', '끝남'];
let TASK_ROWS = [];       // 지금 그린 할 일 (data-i)
// 섹션 접기(2026-11-11 사용자 요청: 보류가 길게 쌓여 패널이 넘쳤다). 고른 것을 기억하고, 처음엔 지금 손댈 수 없는 보류를 접어 둔다
const SEC_FOLD = { hold: true };
// 끝난 일은 파일 패널의 '바뀐 파일'처럼 머리의 버튼으로 켜는 왼쪽 칸에 끝난 시각순으로(같은 날 사용자 제안: 맨 아래 끝남 더미에 방금 끝낸 일이 묻혔다).
// 시각은 새것일수록 진하게(12시간 안 = 초록 굵게, 3일 안 = 보통, 그 전 = 흐리게). 칸을 끈 동안 24시간 안에 끝난 일이 있으면 버튼에 초록 점
let doneCol = (() => { try { return localStorage.getItem('todo-done-col') !== '0'; } catch { return true; } })();
const secFold = (() => { try { return JSON.parse(localStorage.getItem('todo-fold')) || {}; } catch { return {}; } })();
const secOpen = (kind) => !(kind in secFold ? secFold[kind] : SEC_FOLD[kind]);
// 남은 할 일 목록(이름). 바뀌면 main이 '목록에 없음'이던 최근 요청을 다시 고른다
const openKey = (d) => (d?.items || []).filter((x) => x.state !== '끝남').map((x) => x.name).join('\n');
async function loadTasks(id, organize) {
  if (!byId[id]) return;
  const was = TASKS[id] && openKey(TASKS[id]);
  try { TASKS[id] = await window.shell.tasks(id); } catch {}
  // 패널을 열어 둔 동안(3초마다 읽음) Claude가 표에 새 일을 적으면 바로 다시 고른다
  if (was != null && TASKS[id]?.items?.length && openKey(TASKS[id]) !== was) organizeSoon(id);
  if (logOpen() && id === st.active && logView === 'todo') drawLog();
  if (organize && TASKS[id]?.items?.length && Date.now() - (organizedAt[id] || 0) > 10000) organizeTasks(id);
}
// 세션이 요청을 시작하거나 끝낼 때: 기록 파일은 조금 늦게 써지므로 5초 뒤, 그 사이에 또 불리면 한 번으로 모은다. 할 일 표가 없으면 main이 바로 돌려준다
const orgTimer = {};
function organizeSoon(id) { clearTimeout(orgTimer[id]); orgTimer[id] = setTimeout(() => organizeTasks(id), 5000); }
// 새 요청을 할 일에 붙인다(새 요청이 없으면 main이 모델을 부르지 않는다)
async function organizeTasks(id) {
  organizedAt[id] = Date.now();
  if (TASKS[id]) TASKS[id].busy = true;
  if (logOpen() && id === st.active && logView === 'todo') drawLog();
  const r = await window.shell.tasksOrganize(id).catch((e) => ({ err: e.message }));
  if (r?.err) taskErr[id] = r.err; else delete taskErr[id];
  loadTasks(id);
}
const sidKind = (id, sid) => sessionsOf(id).some((x) => x.id === sid) ? '채팅' : SIDKIND[sid] || '터미널';
// 할 일마다 어디에 속하나: 세션의 마지막 요청이 그 할 일이고 그 세션이 지금 돌면 진행 중
function taskGroups(id, d) {
  const live = CL[id]?.sids || [];
  const lastOf = {};
  for (const t of d.turns || []) if (!lastOf[t.sid] || t.at >= lastOf[t.sid].at) lastOf[t.sid] = t;
  const g = { run: [], todo: [], hold: [], done: [] };
  // 끝남은 표(Claude·사용자)가 정한 것이 이긴다: 돌고 있는 세션의 마지막 요청이 끝난 일이어도 진행 중으로 올리지 않는다
  // (2026-11-11 사용자 피드백: 끝남을 골라 둔 일이 진행 중에 '지금'으로 떠 있었다. 끝난 일 뒤에 시킨 새 일이 그 일로 골라졌다)
  for (const it of d.items) {
    const m = d.map?.[it.name], on = it.state === '끝남' ? [] : live.filter((sid) => lastOf[sid]?.item === it.name);
    const x = { ...it, m, on };
    if (it.state === '끝남') g.done.push(x);
    else if (on.length || (m && it.state === '할 일')) g.run.push(x);
    else if (it.state === '할 일') g.todo.push(x);
    else g.hold.push(x);
  }
  const byLast = (a, b) => (b.m?.last || 0) - (a.m?.last || 0);
  const byDone = (a, b) => (b.doneAt || 0) - (a.doneAt || 0);
  g.run.sort((a, b) => (b.on.length > 0) - (a.on.length > 0) || byLast(a, b)); g.done.sort(byDone);
  // 돌고 있는데 남은 할 일 어느 것도 아닌(아직 고르지 않음·목록에 없음·끝난 일) 세션
  const names = new Set(d.items.filter((x) => x.state !== '끝남').map((x) => x.name));
  const loose = live.filter((sid) => !names.has(lastOf[sid]?.item)).map((sid) => {
    const ses = LOGS[id]?.sessions.find((x) => x.sid === sid);
    return { sid, ask: lastOf[sid]?.ask || ses?.turns[ses.turns.length - 1]?.ask || '' };
  });
  return { g, loose };
}
function taskRow(id, x, kind) {
  const i = TASK_ROWS.push(x) - 1, open = !!taskFold[x.name];
  const idle = kind === 'run' && !x.on.length ? Date.now() - (x.m?.last || 0) : 0;
  const meta = kind === 'run' ? (x.on.length ? `${sidKind(id, x.on[0])} · 지금` : idle < STALE_MS ? relTime(x.m.last) : whenTxt(x.m.last))
    : kind === 'done' ? (!x.doneAt ? '' : Date.now() - x.doneAt < 3600000 ? relTime(x.doneAt) : whenTxt(x.doneAt))
    : esc(x.when || (kind === 'hold' && x.state !== '보류' ? x.state : ''));
  let body = '';
  if (open) {
    const turns = (TASKS[id].turns || []).filter((t) => t.item === x.name).slice(-4).reverse();
    body = `<div class="tk-b">${x.why ? `<p class="tk-w">${esc(x.why)}</p>` : ''}${turns.map((t) => `<span class="lg"><time>${whenTxt(t.at)}</time><span class="lg-t"><b>${esc(t.ask)}</b>${t.reply ? `<small>→ ${esc(t.reply)}</small>` : ''}</span></span>`).join('')}
      <div class="tk-act">${x.m?.sid ? '<button data-tact="go">그 대화로</button>' : ''}<button data-tact="cont" data-tip="터미널·채팅에 붙여 넣을 요약을 복사해요">이어서 하기 복사</button><span class="sp"></span><span class="tk-st">${TASK_STATES.map((v) => `<button data-tset="${v}" class="${x.state === v ? 'on' : ''}">${v}</button>`).join('')}</span></div></div>`;
  }
  const age = kind === 'run' ? (x.on.length ? 'now' : idle >= STALE_MS ? 'old' : '')
    : kind !== 'done' || !x.doneAt ? '' : Date.now() - x.doneAt < 12 * 3600000 ? 'hot' : Date.now() - x.doneAt < 3 * 86400000 ? 'warm' : '';
  return `<div class="tk ${kind} ${age} ${open ? 'open' : ''}" data-i="${i}"><button class="tk-h"><i class="tk-d"></i><span class="tk-n">${esc(x.name)}</span>${x.flow ? `<span class="tk-f">${esc(x.flow)}</span>` : ''}<em${age === 'old' ? ' data-tip="1시간 넘게 손 안 댔어요"' : ''}>${meta}</em></button>${body}</div>`;
}
// [본문, 바닥 줄, 칸 수]
function todoHtml(id) {
  const d = TASKS[id];
  const foot = `<button class="tk-file" data-tact="file">${esc(d?.file || 'docs/TODO.md')}</button> · 할 일은 Claude가 적고, 진행 중은 Garden이 붙여요${d?.busy ? ' · <span class="tk-busy">고르는 중…</span>' : ''}${taskErr[id] ? ` · <span class="tk-err" title="${esc(taskErr[id])}">고르지 못했어요</span>` : ''}`;
  if (!d) return ['<span class="lg-e">불러오는 중…</span>', foot];
  const empty = (title, text, btn, act) => `<div class="tk-e"><b>${title}</b><p>${text}</p><button data-tact="${act}">${btn}</button></div>`;
  if (!d.linked) return [empty('Garden 규칙이 연결되지 않았어요', '이 시스템의 Claude가 할 일을 <code>docs/TODO.md</code> 표에 적도록 규칙을 연결해요. 폴더에 <code>.garden/GARDEN.md</code>를 두고 <code>CLAUDE.md</code>에 한 줄을 넣어요. 새 대화부터 적용돼요.', 'Garden 규칙 연결', 'link'), foot];
  if (d.err) return [`<span class="lg-e">${esc(d.err)}</span>`, foot];
  if (!d.file) return [empty('아직 할 일 목록이 없어요', 'Claude와 이야기하다 할 일이 생기면 Claude가 <code>docs/TODO.md</code>에 적어요. 지금까지 한 일로 목록을 먼저 만들 수도 있어요.', '목록 만들어 달라고 하기', 'ask-make'), foot];
  if (!d.items) return [empty(`${esc(d.file)}에 할 일 표가 없어요`, "Garden은 '할 일 · 흐름 · 판단 · 이유' 칸이 있는 첫 표를 읽어요.", '표로 바꿔 달라고 하기', 'ask-table'), foot];
  if (!d.items.length) return ['<span class="lg-e">할 일이 없어요</span>', foot];
  TASK_ROWS = [];
  const { g, loose } = taskGroups(id, d);
  const sec = (label, kind, rows, extra = '') => rows.length || extra ? `<div class="tk-s ${kind}"><button class="tk-sh" data-tact="fold" data-sec="${kind}"><i class="ls-a ${secOpen(kind) ? 'on' : ''}"></i>${label}<em>${rows.length + (extra ? loose.length : 0)}</em></button>${secOpen(kind) ? extra + rows.map((x) => taskRow(id, x, kind)).join('') : ''}</div>` : '';
  const looseHtml = loose.map((x) => `<div class="tk run now loose"><button class="tk-h" data-tact="go-sid" data-sid="${esc(x.sid)}"><i class="tk-d"></i><span class="tk-n">${esc(x.ask || '고르는 중…')}</span><span class="tk-f">목록에 없음</span><em>${sidKind(id, x.sid)} · 지금</em></button></div>`).join('');
  const main = sec('진행 중', 'run', g.run, looseHtml) + sec('할 일', 'todo', g.todo) + sec('보류', 'hold', g.hold);
  if (!doneCol) return [main || '<span class="lg-e">남은 할 일이 없어요</span>', foot, 1];
  const done = `<div class="fh">끝난 일 <em>${g.done.length}</em></div>${g.done.length ? g.done.map((x) => taskRow(id, x, 'done')).join('') : '<span class="lg-e">끝낸 일이 여기 끝난 시각순으로 쌓여요</span>'}`;
  return [`<div class="tcol">${done}</div><div class="tcol">${main || '<span class="lg-e">남은 할 일이 없어요</span>'}</div>`, foot, 2];
}
// 채팅 입력창에 글을 채운다(이어서 하기·목록 부탁). 보내는 건 사용자가 ↩로. 새 대화에서 시작한다
function askChat(text) {
  const id = st.active;
  setLog(false);
  setMode('chat');
  if (!chats[id]) return;
  if (chats[id].sessionId || convLive(chats[id])) chatReset(id); // 하던 대화는 뒤에서 계속 돈다
  const c = chats[id];
  c.input.value = c.input.value.trim() ? `${c.input.value.trim()}\n${text}` : text;
  c.input.dispatchEvent(new Event('input'));
  growInput(c);
  c.input.focus();
  c.input.setSelectionRange(c.input.value.length, c.input.value.length);
}
// 이어서 하기 = 요약을 복사만 한다(2026-11-11 사용자 요청: 채팅으로 바로 가지 않고, 터미널·채팅 어디든 원하는 곳에 붙여 넣게)
function copyCont(id, x) {
  window.shell.copy(contText(id, x));
  toast(`<b>${esc(x.name)}</b> 이어서 하기를 복사했어요 · 터미널이나 채팅에 붙여 넣으세요`);
}
function contText(id, x) {
  const recent = (TASKS[id]?.turns || []).filter((t) => t.item === x.name).slice(-3).map((t) => `- ${t.ask}`).join('\n');
  return `docs/TODO.md의 '${x.name}' 이어서 하자.${x.why ? `\n표의 이유: ${x.why}` : ''}${recent ? `\n최근에 한 요청:\n${recent}` : ''}${x.m?.sid ? `\n전에 하던 대화의 세션 ID: ${x.m.sid} (기록은 ~/.claude/projects 아래 ${x.m.sid}.jsonl, 필요하면 읽어 줘)` : ''}`;
}
// 그 할 일을 마지막으로 한 대화로: 채팅 대화면 채팅에서 열고, 터미널 대화면 터미널에서 claude --resume
async function goSession(id, sid) {
  setLog(false);
  if (sessionsOf(id).some((x) => x.id === sid) || convOf(id, sid)) {
    setMode('chat');
    if (chats[id]?.sessionId !== sid) openSession(id, sid);
    return;
  }
  setMode('term');
  for (let i = 0; i < 40 && !(await window.shell.ptyFg(id)); i++) await sleep(100); // 처음 여는 터미널이면 셸이 뜰 때까지
  const info = await window.shell.ptyClaude(id).catch(() => null);
  if (info?.sessionId === sid) return focusTerm();
  if ((CL[id]?.sids || []).includes(sid)) return toast('다른 터미널에서 돌고 있는 대화예요 · 그 터미널에서 이어 가세요');
  if (info) return toast('이 터미널에 다른 Claude가 켜져 있어요 · 끈 뒤 다시 눌러 주세요');
  const fg = await window.shell.ptyFg(id);
  if (!isShell(fg)) return toast(`터미널에서 ${esc(fg || '다른 프로그램')}이(가) 실행 중이에요`);
  ptyWrite(id, `claude --resume ${sid}\r`);
  focusTerm();
}
async function setTaskState(id, x, v) {
  if (x.state === v) return;
  if (!(await window.shell.tasksSet(id, x.name, v))) return toast('TODO.md를 고치지 못했어요 · 표에서 그 줄을 찾지 못했어요');
  toast(`<b>${esc(x.name)}</b> · ${v}`);
  loadTasks(id);
}
async function linkGarden(id) {
  const ok = await window.shell.gardenLink(id);
  toast(ok ? 'Garden 규칙을 연결했어요 · 새 대화부터 Claude가 따라요' : '연결하지 못했어요');
  loadTasks(id, true);
}
function todoClick(e) {
  const a = e.target.closest('[data-tact], [data-tset], .tk-h');
  if (!a) return false;
  const id = st.active, s = byId[id], d = TASKS[id];
  const row = a.closest('.tk[data-i]'), x = row ? TASK_ROWS[+row.dataset.i] : null;
  if (a.dataset.tset) { if (x) setTaskState(id, x, a.dataset.tset); return true; }
  const act = a.dataset.tact;
  if (act === 'link') linkGarden(id);
  else if (act === 'file') { if (d?.file) window.shell.filesOpen(s.cwd, d.file, false); }
  else if (act === 'ask-make') askChat("GARDEN.md의 '할 일' 규칙에 맞춰 docs/TODO.md를 만들어 줘. 이 시스템의 문서와 최근 대화에서 지금 하는 일, 남은 일, 미뤄 둔 일을 찾아 정리해 줘.");
  else if (act === 'ask-table') askChat(`${d.file}를 GARDEN.md의 '할 일' 형식(할 일 · 흐름 · 판단 · 이유 표)으로 바꿔 줘. 표 밖의 메모는 남겨 둬.`);
  else if (act === 'done-col') {
    doneCol = !doneCol;
    try { localStorage.setItem('todo-done-col', doneCol ? '1' : '0'); } catch {}
    drawLog();
  }
  else if (act === 'fold') {
    const k = a.dataset.sec;
    secFold[k] = secOpen(k);
    try { localStorage.setItem('todo-fold', JSON.stringify(secFold)); } catch {}
    drawLog();
  }
  else if (act === 'go-sid') goSession(id, a.dataset.sid);
  else if (act === 'go' && x?.m?.sid) goSession(id, x.m.sid);
  else if (act === 'cont' && x) copyCont(id, x);
  else if (a.classList.contains('tk-h') && x) { taskFold[x.name] = !taskFold[x.name]; drawLog(); }
  else return false;
  return true;
}
async function todoMenu(e) {
  const row = e.target.closest('.tk[data-i]');
  if (!row) return;
  e.preventDefault();
  const id = st.active, x = TASK_ROWS[+row.dataset.i], s = byId[id];
  if (!x) return;
  const pick = await popMenu([
    { type: 'header', label: x.name },
    ...TASK_STATES.map((v) => ({ id: 'set:' + v, label: v, checked: x.state === v })),
    { type: 'separator' },
    ...(x.m?.sid ? [{ id: 'go', label: '그 대화로', icon: 'link' }] : []),
    { id: 'cont', label: '이어서 하기 복사', desc: '터미널·채팅에 붙여 넣을 요약', icon: 'plus' },
    { id: 'file', label: `${TASKS[id]?.file || 'TODO.md'} 열기`, icon: 'file' },
  ]);
  if (pick?.startsWith('set:')) setTaskState(id, x, pick.slice(4));
  else if (pick === 'go') goSession(id, x.m.sid);
  else if (pick === 'cont') copyCont(id, x);
  else if (pick === 'file') window.shell.filesOpen(s.cwd, TASKS[id].file, false);
}

/* 상단 바 시계 버튼 '할 일 · 기록': 지금 시스템의 할 일(위) 또는 작업 기록(세션별 요청 → 답). 열어 둔 동안 3초마다 다시 읽는다 */
const logOpen = () => $('logPop').classList.contains('on');
let logView = (() => { try { return localStorage.getItem('log-view') || 'todo'; } catch { return 'todo'; } })();
function drawLog() {
  const id = st.active, s = byId[id];
  if (!s) return;
  const todo = logView === 'todo';
  let body, foot, cols = 1;
  if (todo) [body, foot, cols = 1] = todoHtml(id);
  else {
    const L = LOGS[id], stt = statusOf(id), live = stt.cls === 'wait' || stt.cls === 'busy';
    body = !L ? '<span class="lg-e">불러오는 중…</span>' : L.sessions.length ? logRows(id, L.sessions, live) : `<span class="lg-e">최근 ${LOG_DAYS}일 동안 이 폴더에서 Claude와 나눈 대화가 없어요</span>`;
    foot = `최근 ${LOG_DAYS}일 · 세션별 요청 → 마지막 답 · Garden 밖·하위 폴더 포함`;
  }
  const seg = `<span class="lp-seg">${[['todo', '할 일'], ['log', '기록']].map(([v, n]) => `<button data-view="${v}" class="${logView === v ? 'on' : ''}">${n}</button>`).join('')}</span>`;
  const d = TASKS[id], hasList = todo && d?.linked && d.items?.length;
  const fresh = hasList && d.items.some((x) => x.state === '끝남' && Date.now() - (x.doneAt || 0) < 86400000);
  const dc = hasList ? `<button class="fp-c ${doneCol ? 'on' : ''}" type="button" data-tact="done-col" data-tip="끝난 일 칸 ${doneCol ? '끄기' : '켜기'}">끝난 일${!doneCol && fresh ? '<i class="tk-dot"></i>' : ''}</button>` : '';
  const keep = $('logPop').querySelector('.lp-log')?.scrollTop || 0, keepCols = [...$('logPop').querySelectorAll('.tcol')].map((c) => c.scrollTop);
  $('logPop').classList.toggle('todo', todo);
  $('logPop').style.setProperty('--cols', cols);
  $('logPop').innerHTML = `<div class="lp-h">${iconHtml(s)}<b>${esc(s.name)}</b>${stateHtml(id)}${dc}${seg}</div><div class="lp-log ${cols > 1 ? 'two' : ''}">${body}</div><div class="lp-f">${foot}</div>`;
  $('logPop').querySelector('.lp-log').scrollTop = keep;
  $('logPop').querySelectorAll('.tcol').forEach((c, i) => { c.scrollTop = keepCols[i] || 0; });
}
let logTimer = 0;
function setLog(on) {
  $('logPop').classList.toggle('on', on);
  $('openLog').classList.toggle('on', on);
  clearInterval(logTimer);
  if (!on) return;
  if (filesOpen()) setFiles(false);
  if ($('usagePop').classList.contains('on')) setUsage(false);
  drawLog();
  loadLog(st.active, true);
  loadTasks(st.active, true);
  logTimer = setInterval(() => { if (!logOpen()) return; if (logView === 'todo') loadTasks(st.active); else loadLog(st.active, true); }, 3000);
}
$('openLog').addEventListener('click', () => setLog(!logOpen()));
$('logPop').addEventListener('click', (e) => {
  const v = e.target.closest('[data-view]');
  if (v) {
    logView = v.dataset.view;
    try { localStorage.setItem('log-view', logView); } catch {}
    drawLog();
    if (logView === 'log') loadLog(st.active, true); else loadTasks(st.active, true);
    return;
  }
  if (logView === 'todo') { todoClick(e); return; }
  const h = e.target.closest('.ls-h');
  if (!h) return;
  logFold[h.dataset.sid] = !h.parentElement.classList.contains('open');
  drawLog();
});
$('logPop').addEventListener('contextmenu', (e) => { if (logView === 'todo') todoMenu(e); });
document.addEventListener('mousedown', (e) => { if (logOpen() && !e.target.closest('#logPop, #openLog, .cm-back, .cm')) setLog(false); });
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && logOpen() && !document.querySelector('.cm-back')) { setLog(false); e.stopPropagation(); } }, true);
/* 메모(상단 바 오른쪽 연필 버튼, 2026-11-15 사용자 요청: 시스템을 보다가 생각난 것을 간단히 적어 두기). 시스템마다 하나.
   처음엔 Garden 전체에 하나였는데 같은 날 시스템별로 바꿨다. 시스템 폴더·공통 규격(GARDEN.md·TODO.md)은 건드리지 않고
   main이 설정 폴더의 memos/<시스템 id>.md에 둔다. 적는 대로 0.4초 뒤 저장, 닫을 때·다른 시스템으로 갈 때·다른 앱으로 갈 때·창이 닫힐 때 바로 저장.
   메모가 있는 시스템이면 연필 버튼에 점 */
const memo = { id: null, loaded: false, dirty: false, timer: 0, file: '', has: new Set() };
const memoOpen = () => $('memoPop').classList.contains('on');
function memoNote(t, err) { const n = $('memoState'); if (!n) return; n.textContent = t; n.classList.toggle('err', !!err); }
function memoDot() { $('openMemo').classList.toggle('has', memo.has.has(st.active)); }
function memoSave() {
  clearTimeout(memo.timer);
  if (!memo.dirty || !memo.id) return;
  memo.dirty = false;
  const id = memo.id, text = $('memoIn').value;
  window.shell.memoSet(id, text).then((ok) => {
    if (ok) { if (text.trim()) memo.has.add(id); else memo.has.delete(id); memoDot(); }
    if (memo.id === id) { memoNote(ok ? '' : '저장하지 못했어요', !ok); if (ok) memoFile(memo.file, true); }
  });
}
function memoFile(file, exists) {
  memo.file = file || '';
  $('memoFileWrap').hidden = !exists;
  $('memoReveal').textContent = memo.file.split('/').pop();
}
async function memoLoad() {
  const id = st.active, s = byId[id], ta = $('memoIn');
  if (!s) return;
  if (memo.id !== id) { // 다른 시스템의 메모로 바꾼다
    memo.id = id; memo.loaded = false; memo.dirty = false;
    ta.value = '';
    $('memoHead').innerHTML = `${iconHtml(s)}<b>${esc(s.name)} 메모</b><span class="mm-s" id="memoState"></span>`;
    memoFile('', false);
  }
  if (!memo.loaded) { ta.disabled = true; memoNote('불러오는 중…'); }
  const r = await window.shell.memoGet(id);
  if (memo.id !== id || memo.dirty) return; // 그사이 다른 시스템으로 갔거나 적기 시작했으면 그대로 둔다
  if (r.error) { if (!memo.loaded) memoNote('메모 파일을 읽지 못했어요', true); return; }
  memoFile(r.file, r.exists);
  if (ta.value !== r.text) { // 다른 곳(편집기·다른 Mac)에서 바뀌었으면 새 내용으로
    const at = memo.loaded ? Math.min(ta.selectionStart, r.text.length) : r.text.length;
    ta.value = r.text;
    ta.setSelectionRange(at, at);
    if (!memo.loaded) ta.scrollTop = ta.scrollHeight;
  }
  if (r.text.trim()) memo.has.add(id); else memo.has.delete(id);
  memoDot();
  memo.loaded = true;
  ta.disabled = false;
  memoNote('');
  if (memoOpen()) ta.focus();
}
function setMemo(on) {
  if (on && !byId[st.active]) return toast('시스템을 열면 그 시스템의 메모를 적을 수 있어요');
  $('memoPop').classList.toggle('on', on);
  $('openMemo').classList.toggle('on', on);
  if (!on) { memoSave(); if (document.activeElement === $('memoIn')) $('memoIn').blur(); return; }
  if (logOpen()) setLog(false);
  if (filesOpen()) setFiles(false);
  if ($('usagePop').classList.contains('on')) setUsage(false);
  if (memo.loaded && memo.id === st.active) $('memoIn').focus();
  if (!memo.dirty || memo.id !== st.active) memoLoad();
}
// 다른 시스템으로 가면: 쓰던 메모를 저장하고, 열려 있으면 그 시스템 메모로 바꾼다. 시스템이 없어지면(빈 화면) 닫는다
function memoFollow() {
  if (memo.id && memo.id !== st.active) memoSave();
  if (memoOpen()) { if (byId[st.active]) memoLoad(); else setMemo(false); }
  memoDot();
}
$('openMemo').addEventListener('click', () => setMemo(!memoOpen()));
$('memoIn').addEventListener('input', () => { memo.dirty = true; clearTimeout(memo.timer); memo.timer = setTimeout(memoSave, 400); });
$('memoReveal').addEventListener('click', () => { if (memo.file) window.shell.showItem(memo.file); });
document.addEventListener('mousedown', (e) => { if (memoOpen() && !e.target.closest('#memoPop, #openMemo, .cm-back, .cm')) setMemo(false); });
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && memoOpen() && !e.isComposing && !document.querySelector('.cm-back')) { setMemo(false); e.stopPropagation(); } }, true);
window.addEventListener('blur', memoSave);
window.addEventListener('beforeunload', () => { if (memo.dirty && memo.id) { clearTimeout(memo.timer); memo.dirty = false; window.shell.memoSaveSync(memo.id, $('memoIn').value); } });
window.shell.memoList().then((ids) => { ids.forEach((id) => memo.has.add(id)); memoDot(); });
/* 파일 패널(상단 바 폴더 버튼, 사용자 요청: 프로젝트 폴더를 Finder처럼 보고 열기): 지금 시스템 폴더의 최근 바뀐 파일 · 폴더 나무 · 이름 찾기.
   보고 여는 것만 한다(옮기기·지우기는 Finder·Claude에게). 누르면 열기(미리보기 창 또는 기본 앱), ⌘클릭 = Finder,
   끌어서 채팅 입력창에 놓거나 오른쪽 클릭 '채팅에 붙이기' = @경로. 열어 둔 동안 10초마다 다시 읽는다.
   새것 알아보기(사용자 요청): 시간은 새것일수록 진하게(12시간 안 = 파랑·이름 굵게, 3일 안 = 보통, 그 전 = 흐리게, 1시간 안은 'N분 전'),
   접힌 폴더는 안에 12시간 안에 바뀐 파일이 있으면 그 시각을, 패널을 마지막으로 닫은 뒤 바뀐 파일(새로)이 있으면 점을 단다.
   '새로'는 그 파일을 누르거나 패널을 닫으면 풀린다(처음 여는 시스템은 모두 본 것으로 시작) */
const FILES = {};          // 시스템 id → { at, list, more }
const fileOpenDirs = {};   // 시스템 id → 펼친 폴더 Set
let fileQ = '', fileTimer = 0, fileFor = null, fileFinding = false;
// 칸(사용자 결정: 넓게·좁게 대신 칸을 켜고 끈다. 폴더는 늘 있고, 최근 바뀐 파일·최근 연 파일을 켤수록 패널이 넓어진다)
const fileCols = (() => {
  try { const v = JSON.parse(localStorage.getItem('files-cols') || 'null'); if (v) return v; } catch {}
  return { chg: true, open: false };
})();
const saveFileCols = () => { try { localStorage.setItem('files-cols', JSON.stringify(fileCols)); } catch {} };
// 숨김 파일(.으로 시작하는 것: .garden·.claude·.server.json 등) 보기(2026-11-16 사용자 요청). Finder처럼 기본은 숨기고, 켜면 흐리게. 켬·끔 기억
let fileHidden = (() => { try { return localStorage.getItem('files-hidden') === '1'; } catch { return false; } })();
const isHiddenPath = (p) => p.split('/').some((x) => x.startsWith('.'));
function setFileHidden(on) {
  fileHidden = on;
  try { localStorage.setItem('files-hidden', on ? '1' : '0'); } catch {}
  for (const k of Object.keys(FILES)) delete FILES[k]; // 다른 시스템도 다음에 열 때 다시 훑는다
  drawFiles();
  loadFiles(st.active, true);
}
// 최근 연 파일: Garden에서 연 것(파일 패널·대시보드 링크·채팅 경로로 뜬 미리보기 창, 파일 패널로 기본 앱에서 연 것). 시스템마다 40개
const fileOpened = (() => { try { return JSON.parse(localStorage.getItem('files-opened') || '{}'); } catch { return {}; } })();
function fileOpenedAdd(id, rel) {
  if (!id || !rel) return;
  const a = (fileOpened[id] || []).filter((x) => x.p !== rel);
  a.unshift({ p: rel, t: Date.now() });
  fileOpened[id] = a.slice(0, 40);
  try { localStorage.setItem('files-opened', JSON.stringify(fileOpened)); } catch {}
  if (filesOpen() && id === st.active && fileCols.open) drawFileBody();
}
const pvSeenIds = new Set();
// 새로 뜬 미리보기 창이 시스템 폴더 안의 파일이면 그 시스템의 '연 파일'로
function fileOpenedFromPreviews(list) {
  for (const w of list) {
    if (pvSeenIds.has(w.id)) continue;
    pvSeenIds.add(w.id);
    if (!/^file:/.test(w.url || '')) continue;
    let p;
    try { p = decodeURIComponent(new URL(w.url).pathname).normalize('NFC'); } catch { continue; }
    const ids = [w.sys, ...Object.keys(byId)].filter((k) => k && byId[k]?.cwd);
    const id = ids.find((k) => p.startsWith(byId[k].cwd.normalize('NFC').replace(/\/$/, '') + '/'));
    if (id) fileOpenedAdd(id, p.slice(byId[id].cwd.normalize('NFC').replace(/\/$/, '').length + 1));
  }
}
const FILE_DAYS = 3, FILE_HOT = 12 * 3600000;
const fileSeen = (() => { try { return JSON.parse(localStorage.getItem('files-seen') || '{}'); } catch { return {}; } })(); // 시스템 id → 마지막으로 패널을 닫은 시각
const fileBase = {};       // 시스템 id → 이번에 열 때의 기준 시각 (이보다 늦게 바뀐 파일 = 새로)
const fileTouched = new Set(); // 이번에 눌러 본 파일 (새로 풀림)
function fileSeenNow(id) {
  if (!id) return;
  fileSeen[id] = Date.now();
  try { localStorage.setItem('files-seen', JSON.stringify(fileSeen)); } catch {}
}
function fileBegin(id) {
  fileBase[id] = fileSeen[id] || Date.now();
  if (!fileSeen[id]) fileSeenNow(id);
  fileTouched.clear();
}
const isNewFile = (f) => !f.d && f.m > (fileBase[st.active] ?? Infinity) && !fileTouched.has(f.p);
const fileTier = (m) => (Date.now() - m < FILE_HOT ? 'hot' : Date.now() - m < FILE_DAYS * 86400000 ? 'warm' : '');
function fileTime(m) {
  const d = Date.now() - m;
  return d < 60000 ? '방금' : d < 3600000 ? `${Math.floor(d / 60000)}분 전` : whenTxt(m);
}
const filesOpen = () => $('filePop').classList.contains('on');
async function loadFiles(id, fresh) {
  const s = byId[id];
  if (!s?.cwd || (!fresh && FILES[id] && Date.now() - FILES[id].at < 10000)) return;
  const hidden = fileHidden;
  try { FILES[id] = { at: Date.now(), ...(await window.shell.filesScan(s.cwd, hidden)) }; } catch { FILES[id] = { at: Date.now(), list: [], more: false }; }
  if (hidden !== fileHidden) return loadFiles(id, true); // 훑는 동안 숨김 보기를 바꿨다
  if (filesOpen() && id === st.active) drawFileBody();
}
const fileName = (p) => p.slice(p.lastIndexOf('/') + 1);
const fileDir = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const fileSize = (n) => (n < 1024 ? n + 'B' : n < 1048576 ? Math.round(n / 1024) + 'KB' : (n / 1048576).toFixed(1) + 'MB');
// roll: 폴더 → { m: 안의 파일 중 가장 늦게 바뀐 시각, n: 새로 바뀐 파일 수 } (접힌 폴더에만 보인다)
// at = 최근 연 파일 칸: 바뀐 시각 대신 연 시각을 보이고 '새로' 점은 달지 않는다
function fileRow(f, depth, name, roll, at) {
  const open = f.d && fileOpenDirs[st.active]?.has(f.p);
  const sub = name ? `<small>${esc(name)}</small>` : '';
  let meta = '', tier = '', fresh = false;
  if (!f.d) {
    const t = at || f.m;
    tier = fileTier(t);
    fresh = !at && isNewFile(f);
    meta = `${shareOf(st.active, f.p) ? `<i class="fsh" title="공유 중 · 링크를 아는 사람은 누구나 볼 수 있어요">${mi('link')}</i>` : ''}${f.c ? '<i class="fc" title="클라우드에만 있음 · 열면 내려받아요">☁︎</i>' : ''}<em class="${tier}" ${at ? 'title="연 시각"' : ''}>${fileTime(t)}</em>`;
  } else if (!open && roll?.has(f.p)) {
    const r = roll.get(f.p);
    fresh = r.n > 0;
    if (Date.now() - r.m < FILE_HOT) { tier = 'hot'; meta = `<em class="hot">${fileTime(r.m)}</em>`; }
  }
  const tip = f.d ? (fresh ? ` · 새로 바뀐 파일 ${roll.get(f.p).n}개` : '') : ` · ${fileSize(f.s)}${fresh ? ' · 새로' : ''}`;
  return `<div class="fr ${f.d ? 'dir' : ''} ${open ? 'open' : ''} ${tier} ${fresh ? 'new' : ''} ${isHiddenPath(f.p) ? 'hid' : ''}" data-p="${esc(f.p)}" draggable="true" style="--dp:${depth}" title="${esc(f.p)}${tip}">`
    + `<i class="fa"></i>${mi(f.d ? (open ? 'folderOpen' : 'folder') : 'file')}<span class="fn"><b>${esc(fileName(f.p))}</b>${sub}</span><i class="fnew"></i>${meta}</div>`;
}
function fileTree(list, dir, depth, kids, roll) {
  return (kids.get(dir) || []).map((f) => fileRow(f, depth, '', roll) + (f.d && fileOpenDirs[st.active]?.has(f.p) ? fileTree(list, f.p, depth + 1, kids, roll) : '')).join('');
}
function fileRoll(list) {
  const roll = new Map();
  for (const f of list) {
    if (f.d) continue;
    const fresh = isNewFile(f);
    for (let d = fileDir(f.p); d; d = fileDir(d)) {
      const r = roll.get(d) || { m: 0, n: 0 };
      r.m = Math.max(r.m, f.m);
      if (fresh) r.n++;
      roll.set(d, r);
    }
  }
  return roll;
}
function drawFileBody() {
  const box = $('filePop').querySelector('.fp-body'), L = FILES[st.active];
  if (!box) return;
  // 켠 칸(최근 바뀐 파일 · 최근 연 파일) + 폴더를 나란히, 칸마다 따로 스크롤. 찾기는 한 칸
  const keep = box.scrollTop, keepCols = [...box.querySelectorAll('.fcol')].map((c) => c.scrollTop);
  box.classList.remove('two');
  if (!L) box.innerHTML = '<span class="lg-e">불러오는 중…</span>';
  else if (fileQ) {
    const q = fileQ.toLowerCase(), hit = L.list.filter((f) => fileName(f.p).toLowerCase().includes(q)).slice(0, 80);
    box.innerHTML = hit.length ? hit.map((f) => fileRow(f, 0, fileDir(f.p))).join('') : '<span class="lg-e">찾는 이름이 없어요</span>';
  } else {
    const since = Date.now() - FILE_DAYS * 86400000;
    const recent = L.list.filter((f) => !f.d && f.m > since).sort((a, b) => b.m - a.m);
    const kids = new Map();
    for (const f of L.list) { const d = fileDir(f.p); if (!kids.has(d)) kids.set(d, []); kids.get(d).push(f); }
    for (const a of kids.values()) a.sort((x, y) => (y.d - x.d) || x.p.localeCompare(y.p, 'ko'));
    const tree = `<div class="fh">폴더</div>${fileTree(L.list, '', 0, kids, fileRoll(L.list))}${L.more ? '<span class="lg-e">파일이 많아 4000개까지만 보여요</span>' : ''}`;
    const cols = [];
    if (fileCols.chg) cols.push(`<div class="fh">최근 바뀐 파일</div>${recent.length ? recent.slice(0, 40).map((f) => fileRow(f, 0, fileDir(f.p))).join('') : '<span class="lg-e">3일 안에 바뀐 파일이 없어요</span>'}`);
    if (fileCols.open) {
      // 지워졌거나 옮긴 파일은 뺀다(목록이 4000개에서 잘렸으면 모르니 둔다)
      const by = new Map(L.list.map((f) => [f.p, f]));
      const op = (fileOpened[st.active] || []).filter((x) => L.more || by.has(x.p));
      cols.push(`<div class="fh">최근 연 파일</div>${op.length ? op.map((x) => fileRow(by.get(x.p) || { p: x.p, m: x.t, s: 0 }, 0, fileDir(x.p), null, x.t)).join('') : '<span class="lg-e">Garden에서 연 파일이 여기 쌓여요</span>'}`);
    }
    cols.push(tree);
    box.classList.add('two');
    box.innerHTML = cols.map((c) => `<div class="fcol">${c}</div>`).join('');
    box.querySelectorAll('.fcol').forEach((c, i) => { c.scrollTop = keepCols[i] || 0; });
    return;
  }
  box.scrollTop = keep;
}
function drawFiles() {
  const s = byId[st.active];
  if (!s) return;
  $('filePop').style.setProperty('--cols', 1 + fileCols.chg + fileCols.open);
  const tg = (k, label, tip) => `<button class="fp-c ${fileCols[k] ? 'on' : ''}" type="button" data-col="${k}" data-tip="${tip} ${fileCols[k] ? '끄기' : '켜기'}">${label}</button>`;
  // 찾기는 머리의 돋보기를 누를 때만 이름 자리에 입력창으로 (사용자 결정: 늘 떠 있는 찾기 줄 대신. 찾기는 두 칸 모두를 대신하므로 머리에)
  const find = fileFinding || fileQ;
  $('filePop').innerHTML = `<div class="lp-h">${iconHtml(s)}${find ? `<label class="fp-q"><input type="text" placeholder="파일 이름 찾기" spellcheck="false" value="${esc(fileQ)}"></label>` : `<b>${esc(s.name)}</b>`}`
    + (find ? '' : tg('chg', '바뀐 파일', '최근 바뀐 파일 칸') + tg('open', '연 파일', '최근 연 파일 칸'))
    + `<button class="fp-fd fp-s ${find ? 'on' : ''}" type="button" data-tip="${find ? '찾기 닫기' : '파일 이름 찾기'}">${mi('search')}</button><button class="fp-fd fp-h ${fileHidden ? 'on' : ''}" type="button" data-tip="숨김 파일 ${fileHidden ? '숨기기' : '보기'} ⌘⇧.">${mi(fileHidden ? 'eye' : 'eyeOff')}</button><button class="fp-fd" type="button" data-tip="Finder에서 열기">${mi('reveal')}</button></div>`
    + `<div class="lp-log fp-body"></div><div class="lp-f">누르면 열기 · ⌘클릭 Finder · 채팅 입력창으로 끌면 @경로</div>`;
  drawFileBody();
}
function fileFind(on) {
  fileFinding = on;
  if (!on) fileQ = '';
  drawFiles();
  if (on) $('filePop').querySelector('.fp-q input')?.focus();
}
function setFiles(on) {
  $('filePop').classList.toggle('on', on);
  $('openFiles').classList.toggle('on', on);
  clearInterval(fileTimer);
  if (!on) return fileSeenNow(fileFor);
  if (logOpen()) setLog(false);
  if ($('usagePop').classList.contains('on')) setUsage(false);
  fileQ = ''; fileFinding = false;
  fileFor = st.active;
  fileBegin(fileFor);
  drawFiles();
  loadFiles(st.active, true);
  shareRefresh();
  fileTimer = setInterval(() => {
    if (!filesOpen()) return;
    if (fileFor !== st.active) { fileSeenNow(fileFor); fileFor = st.active; fileBegin(fileFor); fileQ = ''; fileFinding = false; drawFiles(); }
    loadFiles(st.active, true);
  }, 10000);
}
// 채팅 입력창 커서 자리에 @경로를 넣는다 (채팅이 안 열려 있으면 채팅으로 연다)
function fileToChat(rel) {
  const id = st.active;
  setTerm(true);
  setMode('chat');
  const c = chats[id];
  if (!c) return;
  const v = c.input.value, at = c.input.selectionStart ?? v.length, pre = v.slice(0, at), tag = `@${/\s/.test(rel) ? `"${rel}"` : rel} `;
  c.input.value = pre + (pre && !/\s$/.test(pre) ? ' ' : '') + tag + v.slice(at);
  c.input.dispatchEvent(new Event('input'));
  c.input.focus();
}
/* ---------- 공유 링크(2026-12-25 사용자 결정: 시스템에서 만든 파일 하나를 남에게 보여 주기. 노션의 웹 공유처럼 파일마다 켜고 막는다) ----------
   목록은 Garden Gate의 문이 든다(맥이 켜져 있고 외부 기기 연결이 켜져 있을 때 인터넷 주소로 열린다, 보기만).
   파일 패널: 공유 중인 파일에 링크 표시, 오른쪽 클릭 = 만들기(함께 보이는 파일을 먼저 보인다)·링크 복사·막기. 모아 보고 막기는 Gate 설정 창 '공유' */
let SHARES = [], SHARE_VIEW = null;
const shareOf = (sys, rel) => SHARES.find((x) => x.sys === sys && x.rel.normalize('NFC') === String(rel).normalize('NFC')) || null;
async function shareRefresh() {
  const r = await window.shell.shareList().catch(() => null);
  if (!r || !Array.isArray(r.shares)) return null;
  const before = JSON.stringify(SHARES.map((x) => x.id));
  SHARES = r.shares; SHARE_VIEW = r;
  if (filesOpen() && before !== JSON.stringify(SHARES.map((x) => x.id))) drawFileBody();
  return r;
}
window.shell.onShareChanged(() => shareRefresh());
// 링크가 지금 열리는지(안 열리면 그 까닭을 덧붙인다)
function shareNote(v, head) {
  if (v && !v.phone) return `${esc(head)} · 외부 기기 연결을 켜야 열려요`;
  if (v?.funnel?.state === 'error') return `${esc(head)} · 아직 안 열려요: ${esc(v.funnel.why || '')}`;
  return esc(head);
}
async function shareAsk(sysId, rel) {
  const pv = await window.shell.sharePreview(sysId, rel);
  if (!pv?.ok) return toast(esc(pv?.why || '공유할 수 없어요'));
  if (pv.share) { await shareRefresh(); if (pv.share.url) window.shell.copy(pv.share.url); return toast(shareNote(pv.view, '이미 공유 중이에요 · 링크를 복사했어요')); }
  const files = pv.files || [];
  const pick = await popMenu([
    { type: 'header', label: `'${fileName(rel)}' 공유할까요?` },
    { type: 'note', label: '링크를 아는 사람은 누구나 볼 수 있어요(로그인 없이). 보기만 되고 원본은 바뀌지 않아요.' },
    { type: 'note', label: files.length ? `함께 보이는 파일 ${files.length}개: ${files.slice(0, 4).map(fileName).join(', ')}${files.length > 4 ? ` 외 ${files.length - 4}개` : ''}` : '이 파일 하나만 보여요.' },
    { type: 'note', label: '화면에 안 보여도 파일 안에 든 내용은 볼 수 있어요.' },
    ...(pv.view && !pv.view.phone ? [{ type: 'note', label: '지금은 외부 기기 연결이 꺼져 있어 안 열려요. 메뉴 막대 Garden Gate에서 켜면 열려요.' }] : []),
    { id: 'make', label: '공유 링크 만들기', desc: '만들고 링크를 복사해요', icon: 'link' },
    { id: 'cancel', label: '취소', hint: 'esc' },
  ]);
  if (pick !== 'make') return;
  const r = await window.shell.shareMake(sysId, rel);
  if (!r?.ok) return toast(esc(r?.why || '공유하지 못했어요'));
  await shareRefresh();
  if (!r.share?.url) return toast('공유했어요. Tailscale이 켜지면 링크를 복사할 수 있어요');
  window.shell.copy(r.share.url);
  toast(shareNote(r.view, '공유 링크를 복사했어요'));
}
async function shareStop(sh) {
  const r = await window.shell.shareStop(sh.id);
  if (!r?.ok) return toast(esc(r?.why || '막지 못했어요'));
  await shareRefresh();
  toast(`<b>${esc(sh.name)}</b> 공유를 막았어요 · 그 링크로는 더 열리지 않아요`);
}
$('openFiles').addEventListener('click', () => setFiles(!filesOpen()));
$('filePop').addEventListener('input', (e) => { if (e.target.matches('.fp-q input')) { fileQ = e.target.value.trim(); drawFileBody(); } });
$('filePop').addEventListener('click', (e) => {
  const s = byId[st.active];
  if (e.target.closest('.fp-s')) return fileFind(!(fileFinding || fileQ));
  if (e.target.closest('.fp-h')) return setFileHidden(!fileHidden);
  const c = e.target.closest('.fp-c');
  if (c) { fileCols[c.dataset.col] = !fileCols[c.dataset.col]; saveFileCols(); return drawFiles(); }
  if (e.target.closest('.fp-fd')) return window.shell.filesOpen(s.cwd, '', true);
  const r = e.target.closest('.fr');
  if (!r) return;
  const p = r.dataset.p;
  if (r.classList.contains('dir') && !fileQ && !e.metaKey) {
    const set = (fileOpenDirs[st.active] ||= new Set());
    set.has(p) ? set.delete(p) : set.add(p);
    return drawFileBody();
  }
  if (!r.classList.contains('dir')) { fileTouched.add(p); r.classList.remove('new'); }
  const id = st.active;
  window.shell.filesOpen(s.cwd, p, e.metaKey).then((ok) => {
    if (!ok) return toast(`열지 못했어요: <b>${esc(p)}</b>`);
    if (!r.classList.contains('dir') && !e.metaKey) fileOpenedAdd(id, p);
  });
});
$('filePop').addEventListener('contextmenu', async (e) => {
  const r = e.target.closest('.fr');
  if (!r) return;
  e.preventDefault();
  const s = byId[st.active], p = r.dataset.p, dir = r.classList.contains('dir'), sh = !dir && shareOf(s.id, p);
  const id = await popMenu([
    ...(dir ? [] : [{ id: 'open', label: '열기', icon: 'file' }]),
    { id: 'finder', label: 'Finder에서 보기', icon: 'reveal' },
    { id: 'chat', label: '채팅에 붙이기 (@경로)', icon: 'plus' },
    { id: 'copy', label: '경로 복사', icon: 'text' },
    ...(dir ? [] : sh ? [{ type: 'separator' }, { id: 'shcopy', label: '공유 링크 복사', icon: 'link', enabled: !!sh.url }, { id: 'shstop', label: '공유 막기', desc: '그 링크로는 더 열리지 않아요', icon: 'x', danger: true }]
      : [{ type: 'separator' }, { id: 'share', label: '공유 링크 만들기…', desc: '링크를 아는 사람이 보기만', icon: 'link' }]),
  ]);
  if (id === 'open' || id === 'finder') window.shell.filesOpen(s.cwd, p, id === 'finder');
  else if (id === 'chat') { setFiles(false); fileToChat(p); }
  else if (id === 'copy') { window.shell.copy(`${s.cwd}/${p}`); toast('경로를 복사했어요'); }
  else if (id === 'share') shareAsk(s.id, p);
  else if (id === 'shcopy') { window.shell.copy(sh.url); toast(shareNote(SHARE_VIEW, '공유 링크를 복사했어요')); }
  else if (id === 'shstop') shareStop(sh);
});
$('filePop').addEventListener('dragstart', (e) => {
  const r = e.target.closest('.fr');
  if (!r) return;
  const p = r.dataset.p;
  e.dataTransfer.setData('text/plain', `@${/\s/.test(p) ? `"${p}"` : p} `);
  e.dataTransfer.effectAllowed = 'copy';
});
document.addEventListener('mousedown', (e) => { if (filesOpen() && !e.target.closest('#filePop, #openFiles, .cm, .cm-back')) setFiles(false); });
// esc: 찾는 중이면 찾기만 닫고, 아니면 패널을 닫는다
window.addEventListener('keydown', (e) => {
  // ⌘⇧. = 숨김 파일 보기 켜고 끄기 (Finder와 같은 키, 패널이 열려 있을 때)
  if (filesOpen() && e.metaKey && e.shiftKey && e.code === 'Period') { e.preventDefault(); e.stopPropagation(); return setFileHidden(!fileHidden); }
  if (e.key !== 'Escape' || !filesOpen()) return;
  e.stopPropagation();
  if (fileFinding || fileQ) fileFind(false); else setFiles(false);
}, true);

function islSet(id) {
  const d = dockEl(id);
  if (!d) return;
  const on = isBig(id);
  if (d.classList.contains('big') === on) return;
  if (on) {
    // 칸이 넓어지며 옆 아이콘을 밀어내고, 아래로 자란다. 아이콘은 하나: 그 자리에서 카드 머리(왼쪽 위)로 옮겨 간다
    cardFill(id);
    dockTip(null);
  }
  d.classList.toggle('big', on);
  d.classList.toggle('shrink', !on);
  syncTall();
  if (!on) setTimeout(() => { d.classList.remove('shrink'); syncTall(); }, 520);
}
// 펼친 카드는 5초 보이고 접힌다(× = 먼저 닫기). 누를 때까지 남는 것은 옆으로 늘어난 섬(알약) 쪽(사용자 결정:
// 카드가 계속 펼쳐져 있으면 독을 가린다. 처음엔 기다림 4초·끝남 3초였고, 끝남은 알약 없이 ✓만 남아 놓쳤다)
const ISL_MS = 5000;
const islLive = (id) => ['wait', 'done'].includes(statusOf(id).cls);
function islOpen(id) {
  clearTimeout(bigT[id]);
  requestAnimationFrame(() => requestAnimationFrame(() => { bigUntil[id] = Date.now() + ISL_MS; islSet(id); }));
  bigT[id] = setTimeout(() => islSet(id), ISL_MS + 40);
}
function islClose(id) {
  clearTimeout(bigT[id]);
  bigUntil[id] = 0;
  if (islHover === id) islHover = null;
  islSet(id);
}
// 할 일이 없어진 카드(다른 데서 허락함·그 시스템을 열어 끝남을 봄)는 저절로 닫는다
function islSweep() {
  for (const id of Object.keys(bigUntil)) if (bigUntil[id] > Date.now() && !islLive(id)) islClose(id);
}
window.addEventListener('focus', () => {
  const ids = [...popLater];
  popLater.clear();
  setTimeout(() => ids.forEach((id) => { if (islLive(id)) islOpen(id); }), 400);
});

/* 전체 보기 '오늘 한 일': 오늘 손댄 대화(세션)별로. 열 때 읽는다(대화 기록 파일이라 Garden 밖 터미널도 들어간다).
   2026-12-24 사용자 요청: 요청 한 줄씩이라 어떤 세션들을 했는지가 안 보였다. 세션 한 줄 = 마지막 시각 · 시스템 · 종류 · 세션 이름 ·
   마지막 요청 · 오늘 요청 수. 누르면 오늘 요청들(요청 → 마지막 답)이 펼쳐지고, 그 아래 '그 대화로'(채팅이면 그 대화, 터미널이면 claude --resume) */
let ovAllWork = false, OVLOG = null;
const ovFold = {}; // 세션 id → 펼침
const OV_LOG_N = 5; // 맨 위라 처음엔 5개만(시스템 카드가 첫 화면에 남게), 나머지는 '더 보기'
function workToday() {
  if (!OVLOG?.length) return '';
  const ses = OVLOG, asks = ses.reduce((n, x) => n + x.turns.length, 0);
  const more = ses.length > OV_LOG_N ? `<button class="ov-more" id="ovMore">${ovAllWork ? '접기' : `${ses.length - OV_LOG_N}개 더 보기`}</button>` : '';
  const rows = (ovAllWork ? ses : ses.slice(0, OV_LOG_N)).map((x) => {
    const lab = sessLabel(x.id, x), last = x.turns[x.turns.length - 1], on = (CL[x.id]?.sids || []).includes(x.sid), open = !!ovFold[x.sid];
    const list = !open ? '' : [...x.turns].reverse().map((t) => `<span class="ovs-t"><time>${hhmm(t.at)}</time><span class="wd">${esc(t.ask)}${t.reply ? ` <i>→ ${esc(t.reply)}</i>` : ''}</span><em>${durTxt(t.end - t.at)}</em></span>`).join('')
      + `<span class="ovs-a"><button class="ovs-go" data-ovgo="${x.id}" data-sid="${esc(x.sid)}">그 대화로 ›</button></span>`;
    return `<div class="ovs${open ? ' open' : ''}${on ? ' live' : ''}"><button class="ov-w ovs-h" data-ovs="${esc(x.sid)}" aria-expanded="${open}"><time>${on ? '지금' : hhmm(last.end || last.at)}</time>${iconHtml(byId[x.id])}<b>${esc(byId[x.id].name)}</b><span class="ovs-k">${esc(lab.kind)}</span><span class="wd"><span class="ovs-n">${esc(lab.name)}</span>${last.ask && last.ask !== lab.name ? ` <i>· ${esc(last.ask)}</i>` : ''}</span><em>요청 ${x.turns.length}</em></button>${list}</div>`;
  }).join('');
  return `<section class="ov-log"><div class="gh">오늘 한 일<span>세션 ${ses.length}개 · 요청 ${asks}개</span>${more}</div>${rows}</section>`;
}
function ovLogRedraw() { const old = $('ovIn')?.querySelector('.ov-log'); if (old) old.outerHTML = workToday() || ''; }
async function loadOvLog() {
  const list = SYSTEMS.filter((x) => x.exists && x.cwd);
  try {
    const r = await window.shell.claudeLog(list.map((x) => x.cwd), new Date().setHours(0, 0, 0, 0), 50);
    // 세션마다 한 줄, 마지막으로 손댄 것부터(한 세션의 오늘 요청은 오래된 것부터 turns에)
    OVLOG = list.flatMap((x) => (r[x.cwd] || []).map((ses) => ({ ...ses, id: x.id }))).sort((a, b) => b.turns[b.turns.length - 1].at - a.turns[a.turns.length - 1].at);
  } catch { OVLOG = []; }
  const old = $('ovIn')?.querySelector('.ov-log');
  if (!ovOpen()) return;
  const html = workToday();
  if (old) old.outerHTML = html || '';
  else if (html) renderOverview();
}
// 제목 옆 요약: 누를 때마다 그 상태의 다음 카드로
const OV_SUM = [['wait', '기다림'], ['done', '끝남'], ['busy', '작업 중']];
function ovSum() {
  const n = (cls) => SYSTEMS.filter((s) => statusOf(s.id).cls === cls).length;
  return OV_SUM.map(([cls, label]) => (n(cls) ? `<button class="ov-s ${cls}" data-sum="${cls}"><i></i>${label} ${n(cls)}</button>` : '')).join('');
}
function ovJump(cls) {
  const tiles = [...$('ovIn').querySelectorAll('.ov-t, .ov-chip')].filter((t) => statusOf(t.dataset.id).cls === cls);
  if (!tiles.length) return;
  const t = tiles[(tiles.findIndex((x) => x.dataset.id === ovSel) + 1) % tiles.length];
  ovSel = t.dataset.id;
  $('ov').querySelectorAll('.ov-t, .ov-chip').forEach((x) => x.classList.toggle('sel', x.dataset.id === ovSel));
  t.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
setInterval(pollClaude, 3000);
const GARDEN_MARK = '<svg width="15" height="15" viewBox="0 0 256 256"><g fill="currentColor"><rect x="40" y="40" width="78" height="78" rx="20"/><rect x="138" y="40" width="78" height="78" rx="20"/><rect x="40" y="138" width="78" height="78" rx="20"/></g><g fill="#3f8a52"><path d="M170 166H184V209A7 7 0 0 1 170 209Z"/><path d="M180 180C180 156 164 142 140 140C140 164 154 180 180 180Z"/><path d="M174 168C174 146 190 134 214 132C214 154 200 168 174 168Z"/></g></svg>';
const PLUS = '<svg width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M6 2v8M2 6h8"/></svg>';
// 설정은 내 정원 머리에 (2026-11-20 사용자 결정: 상단 바 왼쪽을 비우려고 화면 모드·설정 버튼을 뺐다. ⌘,는 그대로)
const GEAR = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>';
function dockItem(id, temp) {
  const s = byId[id], on = id === st.active, stt = statusOf(id);
  // 아래 점 = 켜짐 (macOS Dock처럼). 오른쪽 위 점 = 오래됨.
  // Claude 상태는 아이콘 자체로(사용자 결정): 작업 중 = 도는 파란 고리, 허락 기다림 = 통통 튀기 + 주황 빛 + !, 끝남(안 봄) = 초록 고리가 한 번 채워지고 ✓
  const cl = ['busy', 'wait', 'done'].includes(stt.cls) ? stt.cls : '';
  const badge = stt.cls === 'old' ? `<span class="st ${stt.cls}"></span>` : '';

  const flash = cl === 'done' && Date.now() - (fresh[id] || 0) < 900 ? 'fresh' : '';
  // 기다림 = 작은 섬(● 허락 0:32), 끝남(안 봄) = 초록 섬(● 끝남). 누르거나 그 시스템을 열 때까지 남는다.
  // 셋 넘게 기다리면 독이 길어지므로 글자를 빼고 점 · 시간만.
  // .ibox = 모양 하나(아이콘·섬 ↔ 펼친 로그 카드, 버튼은 투명). 아이콘은 버튼의 것을 그대로 카드 머리로 옮긴다
  let isl = '';
  const c = CL[id] || {};
  if (cl === 'wait') {
    const tight = Object.values(CL).filter((x) => x.st === 'wait').length + Object.keys(unseen).length > 3;
    isl = `<span class="iw"><i></i>${tight ? '' : `<b>${esc(WAIT_SHORT[c.why] || '기다림')}</b>`}<time data-since="${c.since || Date.now()}">${clock(c.since || Date.now())}</time></span>`;
  } else if (cl === 'done') isl = `<span class="iw ok"><i></i><b>끝남${unseen[id]?.length > 1 ? ' ' + unseen[id].length : ''}</b></span>`;
  const grow = cl && Date.now() - (grown[id] || 0) < 900 ? 'grow' : '';
  // 외부 기기에서 쓰는 중 = macOS Handoff처럼 아이콘 오른쪽 아래 작은 폰 배지(생길 때 한 번 톡)
  const ho = heldBy[id] ? `<i class="ho${Date.now() - (heldAt[id] || 0) < 900 ? ' new' : ''}" title="${esc(heldBy[id])}에서 쓰는 중"><svg viewBox="0 0 10 14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="1.5" y="1" width="7" height="12" rx="1.8"/><path d="M4 10.5h2"/></svg></i>` : '';
  const big = isBig(id) ? 'big' : '';
  return `<button class="d ${on ? 'on' : ''} ${temp ? 'temp' : ''} ${isOn(id) ? 'run' : 'off'} ${s.exists ? '' : 'missing'} ${cl ? 'cl-' + cl : ''} ${isl ? 'isl' : ''} ${flash} ${grow} ${big}" data-id="${id}" aria-label="${esc(s.name)}"><i class="ring"></i><span class="ibox"><span class="ib-in"></span></span>${iconHtml(s)}${isl}${badge}${ho}<i class="rd"></i></button>`;
}
// 이름은 renderSide 그대로 (여러 곳에서 부른다)
function renderSide() {
  traySync(); // 끝남(안 봄)이 풀리는 것도 메뉴 막대에 바로
  if (dockDrag || ovDrag?.active) { dockDirty = true; return; } // 끄는 동안 다시 그리면 드래그가 끊긴다
  const parts = [];
  let loose = [];
  const flush = () => { if (loose.length) parts.push(loose.join('')); loose = []; };
  for (const e of TREE) {
    if (e.folder == null) { const id = idOf(e.path); if (id) loose.push(dockItem(id)); continue; }
    flush();
    const items = e.items.map((x) => idOf(x.path)).filter(Boolean);
    if (items.length) parts.push(items.map((id) => dockItem(id)).join(''));
  }
  flush();
  const temp = tempIds();
  if (temp.length) parts.push(temp.map((id) => dockItem(id, true)).join(''));
  $('dock').innerHTML = `<button class="d home" id="dockHome" aria-label="전체 보기">${GARDEN_MARK}</button><span class="sep"></span>${parts.join('<span class="sep"></span>')}<button class="d add" id="dockAdd" aria-label="추가">${PLUS}</button>`;
  $('dock').querySelector('.d.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  $('dock').querySelectorAll('.d.big').forEach((d) => cardFill(d.dataset.id));
  placePreviews();
  if (ovOpen()) { if (ovSig() === ovSigLast) ovPatch(); else renderOverview(); }
}
let dockDrag = null, dockDirty = false;
// 마우스를 올리면 이름 · 단축키 · 상태 (즉시, title은 늦게 뜬다)
function dockTip(el) {
  const t = $('dockTip');
  if (!el) { t.classList.remove('on'); return; }
  let html = '';
  if (el.classList.contains('pv')) html = esc(el.dataset.name);
  else if (el.id === 'dockHome') html = `전체 보기 <kbd>${keyLabel(keyOf('overview'))}</kbd>`;
  else if (el.id === 'dockAdd') html = '시스템 추가 · 새 그룹';
  else {
    const id = el.dataset.id, s = byId[id];
    if (!s || el.classList.contains('big')) return; // 섬이 펼쳐져 있으면 그게 이름표 대신
    const n = sideOrder().indexOf(id), stt = statusOf(id);
    html = `<b>${esc(s.name)}</b>${n >= 0 && n < 9 ? ` <kbd>⌘${n + 1}</kbd>` : ''}<span>${isOn(id) ? '켜짐' : '꺼짐'}</span>${stt.text ? `<span class="${stt.cls}">${esc(stt.text)}</span>` : ''}${stt.detail || jobLine(id) ? `<em>${esc(stt.detail || jobLine(id))}</em>` : ''}`;
  }
  t.innerHTML = html;
  const r = el.getBoundingClientRect(); // CSS zoom이 걸린 상단 바도 화면 좌표로 온다
  t.classList.add('on');
  const w = t.offsetWidth;
  t.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + 'px';
  t.style.top = (r.bottom + 8) + 'px';
}

/* ---------- 전체 보기 ("내 정원") ----------
   모든 시스템을 화면 썸네일 카드로. 그룹(폴더)별로 묶고, 독에 없는 것도 보인다. Aside Tab Atlas의 오버뷰 디자인을 따랐다(사용자 요청).
   썸네일은 보고 있는 화면을 가끔 찍어 둔다(바꾼 뒤 2.5초·45초마다·전체 보기를 열 때). 가려진 화면은 그려지지 않아 찍을 수 없다 */
let THUMBS = {};
const ovOpen = () => $('ov').classList.contains('on');
async function captureThumb(id = st.active) {
  const v = views[id];
  if (!v || id !== st.active || !v.classList.contains('on') || document.hidden || phoneOn(id)) return; // 폰 화면은 카드에 좁게 찍힌다
  try { const u = await window.shell.thumbSave(id, v.getWebContentsId()); if (u) THUMBS[id] = u; } catch {}
}
setInterval(() => { if (!ovOpen()) captureThumb(); }, 45000);
// 그룹 색: 고르지 않으면 순서대로 자동
const OV_COLORS = [['green', '초록', '48,164,108'], ['violet', '보라', '94,92,230'], ['amber', '주황', '214,140,40'], ['blue', '파랑', '10,132,255'], ['pink', '분홍', '200,80,140'], ['teal', '청록', '60,150,170'], ['brown', '갈색', '160,105,50'], ['gray', '회색', '120,120,128']]; // 자동은 앞 여섯 개(k % 6)라 갈색·회색은 고를 때만
const tintOf = (color, k) => (OV_COLORS.find(([n]) => n === color) || OV_COLORS[k % 6])[2];
let ovSel = null, ovShowHidden = false;
// 정기 작업이 남긴 상태 한 줄(시스템 jobs.mjs의 @@garden {"status":…}, 2026-11-27): Claude가 하는 일이 없을 때 전체 보기 카드·독 이름표에
let JOBST = {};
async function loadJobStatus() {
  try { JOBST = (await window.shell.jobsStatus()) || {}; } catch { JOBST = {}; }
  if (ovOpen()) ovPatch();
}
const jobLine = (id) => JOBST[id]?.text || '';
window.shell.onJobsStatus?.(() => loadJobStatus());
setTimeout(loadJobStatus, 4000);
function ovTile(id, i, extra = '') {
  const s = byId[id], stt = statusOf(id), th = THUMBS[id];
  const shot = th ? `<div class="ov-shot"><img src="${th}" alt="" draggable="false"></div>` // 이미지 기본 끌기가 카드 드래그를 가로챈다
    : `<div class="ov-shot ph">${iconHtml(s)}<small>${s.kind === 'term' ? '터미널 전용' : s.exists ? '아직 안 봄' : '폴더 없음'}</small></div>`;
  const chip = stt.text && stt.cls !== '' ? `<span class="chip ${stt.cls}">${esc(stt.text)}</span>` : stt.text && s.kind !== 'html' ? `<span class="chip">${esc(stt.text)}</span>` : '';
  const off = !isOn(id);
  return `<div class="ov-t ${id === st.active ? 'cur' : ''} ${id === ovSel ? 'sel' : ''} ${off ? 'off' : ''} ${extra}" data-id="${id}" style="--i:${i}">${shot}<div class="pill"><i class="rd"></i>${iconHtml(s)}<span class="nm">${esc(s.name)}</span>${chip}</div><div class="ov-do">${esc(stt.detail || jobLine(id))}</div></div>`;
}
// 구조(구역·순서·보관함)가 그대로면 다시 그리지 않고 상태만 바꾼다. 다시 그리면 썸네일을 전부 다시 읽어 끄기가 버벅였다
let ovSigLast = '';
const ovSig = () => JSON.stringify([TREE, tempIds(), SYSTEMS.map((s) => [s.id, s.name, s.icon, s.hidden, inTree(s.id)]), ovShowHidden, Object.keys(THUMBS).length]);
function ovPatch() {
  for (const t of $('ovIn').querySelectorAll('.ov-t, .ov-chip')) {
    const id = t.dataset.id;
    if (!byId[id]) continue;
    t.classList.toggle('off', !isOn(id));
    t.classList.toggle('cur', id === st.active);
    t.classList.remove('folding');
    const chip = t.querySelector('.pill .chip'), stt = statusOf(id);
    if (chip) { chip.className = `chip ${stt.cls}`; chip.textContent = stt.text; }
    else if (stt.cls && stt.text) t.querySelector('.pill')?.insertAdjacentHTML('beforeend', `<span class="chip ${stt.cls}">${esc(stt.text)}</span>`);
    const dd = t.querySelector('.ov-do');
    if (dd) dd.textContent = stt.detail || jobLine(id);
  }
  const on = SYSTEMS.filter((s) => isOn(s.id)).length;
  const lg = $('ovIn').querySelector('.ov-head .lg');
  if (lg) lg.innerHTML = `<i class="rd"></i>켜짐 ${on} · 꺼짐 ${SYSTEMS.length - on}`;
  const sum = $('ovIn').querySelector('.ov-sum');
  if (sum) sum.innerHTML = ovSum();
}
function renderOverview() {
  ovSigLast = ovSig();
  let i = 0, html = workToday(), loose = []; // 오늘 한 일은 맨 위(2026-12-24 사용자 요청: 카드보다 더 자주 본다)
  const group = (title, ids, cls, attrs = '', tint) => {
    if (!ids.length && cls !== 'folder' && cls !== 'loose') return '';
    const style = tint ? ` style="--tint:${tint}"` : '';
    const empty = cls === 'folder' ? '<div class="ov-empty">비어 있어요 · 끌어다 넣기</div>' : '<div class="ov-empty drop-only">여기에 놓으면 독에</div>';
    return `<section class="ov-grp ${cls}"${attrs}${style}>${title ? `<div class="gh">${title}</div>` : ''}<div class="ov-row">${ids.length ? ids.map((id) => ovTile(id, i++)).join('') : empty}</div></section>`;
  };
  let looseShown = false;
  const flush = (force) => { if (loose.length || (force && !looseShown)) { html += group('', loose, 'loose'); looseShown = true; } loose = []; };
  let fi = 0;
  TREE.forEach((e, ti) => {
    if (e.folder == null) { const id = idOf(e.path); if (id) loose.push(id); return; }
    flush();
    const ids = e.items.map((x) => idOf(x.path)).filter(Boolean);
    html += group(`<i class="gdot"></i>${esc(e.folder)}<span>${ids.length}</span>`, ids, 'folder', ` data-fi="${ti}"`, tintOf(e.color, fi++));
  });
  flush(true); // 그룹 밖 줄이 하나도 없으면 빈 줄을 하나 둔다 (끌어다 놓을 곳)
  html += group(`열어 둔 것<span>독에 놓지 않음 · 위로 끌면 독에</span>`, tempIds(), 'temp');
  // 독에 없는 것은 큰 카드 대신 아래 작은 알약 줄(보관함). 숨긴 것은 '숨김 N'을 눌러야 보인다(⌘K로는 항상 열린다)
  const out = SYSTEMS.filter((s) => !inTree(s.id) && !st.open.includes(s.id));
  const shelf = out.filter((s) => !s.hidden), hid = out.filter((s) => s.hidden);
  const chipOf = (s) => `<button class="ov-chip ${isOn(s.id) ? '' : 'off'} ${s.id === ovSel ? 'sel' : ''}" data-id="${s.id}">${iconHtml(s)}<span>${esc(s.name)}</span></button>`;
  html += `<section class="ov-shelf"><div class="gh">보관함<span>독에 놓지 않은 시스템</span>${hid.length ? `<button class="ov-hid" id="ovHid">숨김 ${hid.length} ${ovShowHidden ? '닫기' : '보기'}</button>` : ''}</div>
    <div class="ov-chips">${shelf.map(chipOf).join('')}${ovShowHidden ? hid.map((s) => chipOf(s).replace('ov-chip', 'ov-chip hidden')).join('') : ''}<span class="ov-empty drop-only">여기에 놓으면 독에서 빼기</span></div></section>`;
  const on = SYSTEMS.filter((s) => isOn(s.id)).length;
  $('ovIn').innerHTML = `<div class="ov-head"><b>내 정원</b><span>시스템 ${SYSTEMS.length}개</span><span class="lg"><i class="rd"></i>켜짐 ${on} · 꺼짐 ${SYSTEMS.length - on}</span><span class="ov-sum">${ovSum()}</span><button class="ov-add" id="ovAdd">${PLUS} 추가</button><button class="ov-add ov-set" id="ovSet" aria-label="설정" title="설정 ⌘,">${GEAR}</button></div>${html}`;
}
async function openOverview() {
  if (ovOpen()) return;
  closePalette();
  await captureThumb(); // 지금 화면을 새로 찍어 카드와 배경으로
  ovSel = st.active;
  loadJobStatus();
  $('ovBg').style.backgroundImage = THUMBS[st.active] ? `url(${THUMBS[st.active]})` : '';
  renderOverview();
  // 카드가 떠오르는 등장은 열 때만 (끄기·끌어 놓기로 다시 그릴 때마다 반짝이지 않게)
  $('ovIn').classList.add('enter');
  setTimeout(() => $('ovIn').classList.remove('enter'), 700);
  $('ov').classList.remove('closing');
  $('ov').classList.add('on');
  window.shell.previewHold(true); // 미리보기 창(핀을 꽂은 창은 Garden 창 위에 늘 뜬다)이 전체 보기를 가리지 않게
  $('ovIn').focus({ preventScroll: true }); // 대시보드(webview)에 포커스가 있으면 방향키·esc가 그쪽으로 간다
  $('app').classList.add('ov-on');
  renderSide();
  loadOvLog();
}
// immediate: 다른 시스템으로 갈 때는 바로 닫는다 (애니메이션 없이)
function closeOverview(immediate) {
  if (!ovOpen()) return;
  // 미리보기 창은 한 박자 뒤에 되살린다: 바로 이어 다른 시스템을 열면(activate) 그 시스템의 창만 뜨게
  const done = () => { $('ov').classList.remove('on', 'closing'); $('app').classList.remove('ov-on'); setTimeout(() => window.shell.previewHold(ovOpen())); };
  if (immediate || reduceMotion.matches) return done();
  $('ov').classList.add('closing');
  setTimeout(done, 200);
}
const toggleOverview = () => (ovOpen() ? closeOverview() : openOverview());
$('ov').addEventListener('click', (e) => {
  if (e.target.closest('#ovAdd')) return addMenu();
  if (e.target.closest('#ovSet')) return openSettings();
  if (e.target.closest('#ovHid')) { ovShowHidden = !ovShowHidden; return renderOverview(); }
  if (e.target.closest('#ovMore')) { ovAllWork = !ovAllWork; return ovLogRedraw(); }
  const ovs = e.target.closest('[data-ovs]');
  if (ovs) { ovFold[ovs.dataset.ovs] = !ovFold[ovs.dataset.ovs]; return ovLogRedraw(); } // 세션 줄: 오늘 요청 펼치기
  const ovgo = e.target.closest('[data-ovgo]');
  if (ovgo && byId[ovgo.dataset.ovgo]) { closeOverview(true); activate(ovgo.dataset.ovgo); return goSession(ovgo.dataset.ovgo, ovgo.dataset.sid); }
  const sm = e.target.closest('[data-sum]');
  if (sm) return ovJump(sm.dataset.sum);
  const go = e.target.closest('[data-go]');
  if (go && byId[go.dataset.go]) { closeOverview(true); return activate(go.dataset.go); }
  if (ovSuppressClick) return;
  const t = e.target.closest('.ov-t, .ov-chip');
  if (t) return ovOpenTile(t);
  if (!e.target.closest('.ov-grp .gh, .ov-head, .ov-log')) closeOverview(); // 빈 곳 = 닫기
});
$('ov').addEventListener('contextmenu', (e) => {
  const t = e.target.closest('.ov-t, .ov-chip'), g = e.target.closest('.ov-grp.folder');
  if (t && byId[t.dataset.id]) { e.preventDefault(); lastPt = { x: e.clientX, y: e.clientY, el: null }; return systemMenu(byId[t.dataset.id]); }
  if (g) { e.preventDefault(); lastPt = { x: e.clientX, y: e.clientY, el: null }; return folderMenu(+g.dataset.fi); }
});
$('ov').addEventListener('mouseover', (e) => {
  const t = e.target.closest('.ov-t, .ov-chip');
  if (!t || t.dataset.id === ovSel) return;
  ovSel = t.dataset.id;
  $('ov').querySelectorAll('.ov-t, .ov-chip').forEach((x) => x.classList.toggle('sel', x.dataset.id === ovSel));
});
// 방향키: 좌우 = 순서대로, 위아래 = 화면에서 가장 가까운 윗줄·아랫줄 카드
document.addEventListener('keydown', (e) => {
  if (!ovOpen() || ovDrag?.active || cmenu || setOpen() || $('scrim').classList.contains('on') || e.isComposing) return;
  // ⌘↑·⌘↓ 같은 조합은 메뉴 단축키로 보낸다 (화면이 키를 처리하면 macOS에서 메뉴 단축키가 실행되지 않는다)
  if (e.key.startsWith('Arrow') && (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey)) return;
  const tiles = [...$('ov').querySelectorAll('.ov-t, .ov-chip')];
  let k = tiles.findIndex((t) => t.dataset.id === ovSel);
  if (e.key === 'Escape') { closeOverview(); }
  else if (e.key === 'Enter') { if (tiles[k]) ovOpenTile(tiles[k]); }
  else if (e.key === 'Backspace' && e.metaKey) { if (tiles[k]) ovTurnOff(tiles[k]); }
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') k = Math.max(0, Math.min(tiles.length - 1, k + (e.key === 'ArrowRight' ? 1 : -1)));
  else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    const r = tiles[k]?.getBoundingClientRect();
    if (r) {
      const down = e.key === 'ArrowDown', cx = r.left + r.width / 2;
      const cand = tiles.map((t) => [t, t.getBoundingClientRect()]).filter(([, b]) => (down ? b.top > r.bottom - 4 : b.bottom < r.top + 4));
      const rowY = cand.length ? (down ? Math.min(...cand.map(([, b]) => b.top)) : Math.max(...cand.map(([, b]) => b.top))) : null;
      const row = cand.filter(([, b]) => b.top === rowY);
      if (row.length) { row.sort((a, b) => Math.abs(a[1].left + a[1].width / 2 - cx) - Math.abs(b[1].left + b[1].width / 2 - cx)); k = tiles.indexOf(row[0][0]); }
    }
  } else return;
  e.preventDefault();
  e.stopPropagation();
  if (tiles[k]) {
    ovSel = tiles[k].dataset.id;
    tiles.forEach((t) => t.classList.toggle('sel', t === tiles[k]));
    tiles[k].scrollIntoView({ block: 'nearest' });
  }
}, true);

// 켜고 끄기: 꺼진 카드는 접혀 있다가 펼쳐지며 열리고, ⌘⌫로 끄면 접힌다 (사용자 요청)
const OV_FOLD_MS = 280;
function ovOpenTile(t) {
  const id = t.dataset.id;
  if (!byId[id]) return;
  if (t.classList.contains('off') && !reduceMotion.matches) {
    t.classList.add('unfolding');
    setTimeout(() => { closeOverview(true); activate(id); }, OV_FOLD_MS);
    return;
  }
  closeOverview(true);
  activate(id);
}
async function ovTurnOff(t) {
  const id = t.dataset.id;
  if (!byId[id] || !isOn(id)) return;
  if (!(await confirmOff(id))) return;
  // 끄면 다음 카드를 고른 채로 (Atlas의 탭 닫기처럼)
  const tiles = [...$('ov').querySelectorAll('.ov-t, .ov-chip')];
  ovSel = tiles[tiles.indexOf(t) + 1]?.dataset.id || tiles[tiles.indexOf(t) - 1]?.dataset.id || null;
  t.classList.add('folding');
  setTimeout(() => {
    if (st.open.includes(id)) closeTab(id); else { dropView(id); stopServer(id, true); renderSide(); }
    toast(`<b>${esc(byId[id].name)}</b> 를 껐어요`);
  }, reduceMotion.matches ? 0 : OV_FOLD_MS);
}

/* 전체 보기에서 끌어 정리 (Aside Tab Atlas의 홈 화면식 드래그를 옮겨 왔다)
   잡은 카드는 떠올라 커서를 따라오고(ov-float), 원래 자리는 보이지 않는 빈자리(ov-slot)로 남아 실제로 옮겨 다닌다.
   다른 카드는 FLIP으로 비켜난다. 놓으면 화면에 보이는 순서대로 독 구성(TREE)을 다시 만든다.
   카드 ↔ 보관함 알약처럼 모양이 다른 곳으로는 빈자리를 옮기지 않고, 그 구역을 강조했다가 놓으면 끝에 넣는다 */
const SPRING = 'cubic-bezier(.2,.9,.25,1)';
let ovDrag = null, ovSuppressClick = false;
function layoutRect(el) {
  const r = el.getBoundingClientRect();
  const [x = 0, y = 0] = getComputedStyle(el).translate.split(' ').map((v) => parseFloat(v) || 0);
  return { left: r.left - x, right: r.right - x, top: r.top - y, bottom: r.bottom - y, width: r.width, height: r.height };
}
function ovAnimate(change) {
  const movers = [...$('ovIn').querySelectorAll('.ov-grp, .ov-shelf, .ov-t, .ov-chip')].filter((el) => !el.classList.contains('ov-slot'));
  const first = new Map(movers.map((el) => [el, el.getBoundingClientRect()]));
  for (const el of movers) { el.style.transition = 'none'; el.style.translate = 'none'; }
  change();
  const moved = new Map(movers.map((el) => { const a = first.get(el), b = el.getBoundingClientRect(); return [el, { dx: a.left - b.left, dy: a.top - b.top }]; }));
  for (const el of movers) {
    let { dx, dy } = moved.get(el);
    const parent = el.parentElement?.closest('.ov-grp, .ov-shelf');
    if (parent && moved.has(parent)) { dx -= moved.get(parent).dx; dy -= moved.get(parent).dy; }
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) { el.style.translate = ''; el.style.transition = ''; continue; }
    el.style.translate = `${dx}px ${dy}px`;
    el.getBoundingClientRect();
    el.style.transition = `translate .32s ${SPRING}`;
    el.style.translate = '0px 0px';
  }
}
function ovPlaceAt(parent, next) {
  const { el } = ovDrag;
  if (next === el || (el.parentNode === parent && el.nextSibling === next)) return;
  ovAnimate(() => parent.insertBefore(el, next));
}
function ovClearMarks() { $('ovIn').querySelectorAll('.drop-into').forEach((x) => x.classList.remove('drop-into')); }
// 커서 아래: 같은 모양의 카드면 그 앞/뒤(왼쪽·오른쪽 절반), 같은 모양 줄의 빈 곳이면 그 끝, 다른 모양 구역이면 강조
function ovUpdateSlot(x, y) {
  if (!ovDrag?.active) return;
  const inside = (r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  const { el } = ovDrag, chip = el.classList.contains('ov-chip');
  // 그룹 통째로: 다른 구역(그룹·그룹 밖 줄)의 위쪽 절반이면 그 앞, 아래쪽 절반이면 그 뒤
  if (el.classList.contains('ov-grp')) {
    for (const sec of $('ovIn').querySelectorAll('.ov-grp.loose, .ov-grp.folder')) {
      if (sec === el) continue;
      const r = layoutRect(sec);
      if (y < r.top || y > r.bottom) continue;
      return ovPlaceAt(sec.parentNode, y > r.top + r.height / 2 ? sec.nextSibling : sec);
    }
    return;
  }
  const sel = chip ? '.ov-chip' : '.ov-t', rowSel = chip ? '.ov-chips' : '.ov-grp:not(.temp) .ov-row';
  ovClearMarks();
  ovDrag.into = null;
  for (const c of $('ovIn').querySelectorAll(sel)) {
    if (c === el || c.closest('.ov-grp.temp')) continue;
    const r = layoutRect(c);
    if (inside(r)) return ovPlaceAt(c.parentNode, x > r.left + r.width / 2 ? c.nextSibling : c);
  }
  for (const row of $('ovIn').querySelectorAll(rowSel)) {
    if (!inside(layoutRect(row.closest('.ov-grp, .ov-shelf')))) continue;
    if (el.parentNode !== row) ovPlaceAt(row, row.querySelector('.drop-only') || null);
    return;
  }
  // 다른 모양 구역: 카드 → 보관함(독에서 빼기), 알약 → 카드 줄(그 줄 끝에)
  const zones = chip ? $('ovIn').querySelectorAll('.ov-grp:not(.temp)') : $('ovIn').querySelectorAll('.ov-shelf, .ov-grp.temp');
  for (const z of zones) {
    if (!inside(layoutRect(z))) continue;
    z.classList.add('drop-into');
    ovDrag.into = z;
    if (el.parentNode !== ovDrag.origin.parent || el.nextSibling !== ovDrag.origin.next) ovAnimate(() => ovDrag.origin.parent.insertBefore(el, ovDrag.origin.next));
    return;
  }
}
function ovStartDrag(e) {
  ovDrag.active = true;
  const { el } = ovDrag, r = el.getBoundingClientRect();
  const float = el.cloneNode(true);
  float.classList.remove('sel');
  float.classList.add('ov-float');
  float.style.width = `${r.width}px`;
  float.style.translate = `${r.left}px ${r.top}px`;
  $('ov').appendChild(float);
  requestAnimationFrame(() => float.classList.add('lifted'));
  el.classList.add('ov-slot');
  $('ov').classList.add('dragging');
  dockTip(null);
  Object.assign(ovDrag, { float, ox: e.clientX - r.left, oy: e.clientY - r.top, origin: { parent: el.parentNode, next: el.nextSibling } });
}
// 놓은 결과를 독 구성에 반영: 화면의 구역 순서대로 다시 만든다
function ovCommit() {
  const { el, into } = ovDrag, id = el.dataset.id, s = byId[id];
  if (into) {
    removeFromTree(id);
    if (!into.classList.contains('ov-shelf') && !into.classList.contains('temp')) {
      if (into.dataset.fi != null) TREE[+into.dataset.fi].items.push({ path: s.cwd });
      else TREE.push({ path: s.cwd });
    }
    return saveTree();
  }
  if (el.classList.contains('ov-chip')) return; // 보관함 안 순서는 저장하지 않는다
  const tree = [];
  for (const sec of $('ovIn').querySelectorAll('.ov-grp')) {
    const ids = [...sec.querySelectorAll('.ov-t')].map((t) => t.dataset.id).filter((x) => byId[x]);
    if (sec.classList.contains('loose')) ids.forEach((x) => tree.push({ path: byId[x].cwd }));
    else if (sec.classList.contains('folder')) tree.push({ ...TREE[+sec.dataset.fi], items: ids.map((x) => ({ path: byId[x].cwd })) });
  }
  const same = JSON.stringify(tree) === JSON.stringify(TREE);
  if (!same) { TREE = tree; saveTree(); }
}
function ovEndDrag(apply) {
  if (!ovDrag) return;
  const cur = ovDrag;
  cancelAnimationFrame(cur.raf);
  if (!cur.active) { ovDrag = null; return; }
  ovSuppressClick = true;
  setTimeout(() => { ovSuppressClick = false; }, 0);
  const { el, float } = cur;
  if (!apply) { const { parent, next } = cur.origin; if (el.parentNode !== parent || el.nextSibling !== next) parent.insertBefore(el, next); }
  const target = layoutRect(el);
  float.classList.remove('lifted');
  float.style.transition = `translate .26s ${SPRING}, scale .26s ${SPRING}, rotate .26s ${SPRING}, opacity .26s`;
  float.style.translate = `${target.left}px ${target.top}px`;
  if (apply && cur.into) float.style.opacity = '0';
  setTimeout(() => {
    float.remove();
    el.classList.remove('ov-slot');
    $('ov').classList.remove('dragging');
    ovClearMarks();
    if (apply) { ovSel = el.dataset.id || ovSel; ovCommit(); }
    ovDrag = null;
    if (dockDirty) { dockDirty = false; renderSide(); }
  }, 260);
}
$('ov').addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const el = e.target.closest('.ov-grp.folder > .gh') ? e.target.closest('.ov-grp') : e.target.closest('.ov-t, .ov-chip'); // 그룹 제목을 잡으면 그룹 통째로
  if (!el || el.classList.contains('unfolding')) return;
  ovDrag = { el, sx: e.clientX, sy: e.clientY, pid: e.pointerId, active: false };
});
document.addEventListener('pointermove', (e) => {
  if (!ovDrag || e.pointerId !== ovDrag.pid) return;
  if (!ovDrag.active) {
    if (Math.hypot(e.clientX - ovDrag.sx, e.clientY - ovDrag.sy) < 6) return;
    ovStartDrag(e);
  }
  ovDrag.float.style.translate = `${e.clientX - ovDrag.ox}px ${e.clientY - ovDrag.oy}px`;
  const { clientX, clientY } = e;
  cancelAnimationFrame(ovDrag.raf);
  ovDrag.raf = requestAnimationFrame(() => ovUpdateSlot(clientX, clientY));
});
document.addEventListener('pointerup', () => ovEndDrag(true));
document.addEventListener('pointercancel', () => ovEndDrag(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && ovDrag?.active) { e.preventDefault(); e.stopImmediatePropagation(); ovEndDrag(false); } }, true);

/* 오래 안 본 대시보드는 메모리에서 내린다 (화면 하나에 약 100MB). 다시 누르면 다시 연다
   서버형은 서버도 함께 끈다(열린 화면이 1분마다 ping으로 서버를 깨워 두므로). 다시 누르면 서버부터 켠다. 터미널·채팅은 그대로
   '본 것'은 사람이 맥에서 Garden을 보고 있을 때만(창이 떠 있고 입력이 5분 안, 화면 안 잠김): 외부 기기와 같은 규칙(2026-11-24 사용자 결정).
   그래서 지금 탭도 30분 넘게 아무도 안 보면 내린다(전엔 지금 탭은 늘 '본 것'이라 덮개를 닫고 몇 시간 둬도 서버가 켜져 있었다).
   Claude가 그 시스템에서 일하는 중이면 내리지 않는다. 지금 탭을 내렸으면 사람이 돌아올 때 다시 켠다(checkServer의 sleep) */
const UNLOAD_AFTER = 30 * 60000;
const lastSeen = {};
setInterval(async () => {
  const seenNow = await window.shell.macSeen().catch(() => true);
  if (seenNow && st.active) {
    lastSeen[st.active] = Date.now();
    if (byId[st.active]?.kind === 'server') window.shell.serverSeen(st.active).catch(() => {}); // 문에 '맥에서 보고 있음'(외부 기기에서 끌 때 묻는다)
  }
  for (const id of Object.keys(views)) {
    if (busy[id]) continue;
    if (Date.now() - (lastSeen[id] || 0) > UNLOAD_AFTER) {
      dropView(id); stopServer(id);
      if (id === st.active && byId[id]?.kind === 'server') serverStart[id] = { sleep: true };
      renderSide();
    }
  }
}, 60000);

async function loadMeta() {
  try { META = await window.shell.systemsMeta(); } catch { return; }
  renderSide();
}
async function patchSystem(s, fields) {
  setSystems(await window.shell.patchSystem(s.cwd, fields));
  renderSide();
}
/* 폴더·추가 메뉴 */
// 독에 아직 없는 시스템 (fi가 있으면 그 그룹에, 없으면 맨 끝에 넣는다)
async function addMenu(fi) {
  const out = SYSTEMS.filter((s) => !inTree(s.id));
  const id = await popMenu([
    ...(fi == null ? [{ id: 'create', label: '새 시스템 만들기…', icon: 'plus' }, { id: 'folder', label: '새 그룹…', icon: 'folderPlus' }, { type: 'separator' }] : []),
    { type: 'header', label: fi == null ? '독에 놓기' : `${TREE[fi].folder} 에 넣기` },
    ...(out.length ? out.map((s) => ({ id: 'sys:' + s.id, label: s.name, ico: iconHtml(s) })) : [{ id: 'none', label: '모든 시스템이 이미 독에 있어요', enabled: false }]),
    { type: 'separator' },
    { id: 'register', label: '있는 폴더 등록…', icon: 'search', hint: keyLabel(keyOf('palette')) },
  ]);
  if (id === 'create') return newSystem();
  if (id === 'folder') return newFolder();
  if (id === 'register') return openPalette();
  if (!id?.startsWith('sys:')) return;
  const entry = { path: byId[id.slice(4)].cwd };
  if (fi != null && TREE[fi]?.folder != null) { TREE[fi].items.push(entry); TREE[fi].open = true; } else TREE.push(entry);
  saveTree();
}
function newFolder(withId) {
  showText('새 그룹 이름 (예: 생활, 일)', '', (v) => {
    v = v.trim();
    if (!v) return;
    const items = withId ? [{ path: byId[withId].cwd }] : [];
    if (withId) removeFromTree(withId);
    TREE.push({ folder: v, open: true, items });
    saveTree();
  });
}
async function folderMenu(fi) {
  const f = TREE[fi];
  const id = await popMenu([
    { type: 'header', label: f.folder },
    { id: 'add', label: '시스템 넣기…', icon: 'plus' },
    { id: 'rename', label: '이름 바꾸기…', icon: 'pencil' },
    { label: '색', icon: 'smile', submenu: [
      { id: 'c:', label: '자동', checked: !f.color },
      { type: 'separator' },
      ...OV_COLORS.map(([n, label, rgb]) => ({ id: 'c:' + n, label, checked: f.color === n, ico: `<span class="cdot" style="background:rgb(${rgb})"></span>` })),
    ] },
    { type: 'separator' },
    { id: 'del', label: '그룹 풀기', sub: '안의 시스템은 그 자리에 남아요', icon: 'folderOut' },
  ]);
  if (id === 'add') addMenu(fi);
  else if (id === 'rename') showText(`${f.folder} 의 새 이름`, f.folder, (v) => { if (v.trim()) { f.folder = v.trim(); saveTree(); } });
  else if (id === 'del') { TREE.splice(fi, 1, ...f.items); saveTree(); }
  else if (id?.startsWith('c:')) { if (id.length > 2) f.color = id.slice(2); else delete f.color; saveTree(); }
}
function removeFromTree(id) {
  const p = byId[id].cwd;
  TREE = TREE.filter((e) => e.path !== p);
  for (const e of TREE) if (e.folder != null) e.items = e.items.filter((x) => x.path !== p);
}

// 독·전체 보기 항목의 오른쪽 클릭
async function systemMenu(s) {
  const open = st.open.includes(s.id), placed = inTree(s.id);
  const folders = TREE.map((e, i) => [e, i]).filter(([e]) => e.folder != null);
  // 링크: 열려 있으면 지금 보는 주소, 아니면 처음 여는 주소 (서버형은 켜져 있을 때만 안다)
  let link = '';
  try { link = views[s.id]?.getURL() || ''; } catch {}
  if (!link) link = s.kind === 'server' ? (await window.shell.serverStatus(s.id, false)) || '' : s.url || '';
  const id = await popMenu([
    { type: 'header', label: s.name },
    placed ? { id: 'out', label: '독에서 빼기', sub: '전체 보기에는 남아요', icon: 'panelOut' } : { id: 'in', label: '독에 놓기', icon: 'panelIn' },
    { label: '그룹으로 이동', icon: 'folder', submenu: [
      { id: 'top', label: '그룹 없음', checked: TREE.some((e) => e.path === s.cwd) },
      ...(folders.length ? [{ type: 'separator' }] : []),
      ...folders.map(([e, i]) => ({ id: 'f:' + i, label: e.folder, checked: e.items.some((x) => x.path === s.cwd) })),
      { type: 'separator' },
      { id: 'newf', label: '새 그룹…', icon: 'folderPlus' },
    ] },
    { type: 'separator' },
    { id: 'rename', label: '이름 바꾸기…', icon: 'pencil' },
    { id: 'icon', label: '아이콘 바꾸기…', icon: 'smile' },
    { id: 'entry', label: '열 파일 바꾸기…', icon: 'file', sub: s.entry || '' },
    { id: 'reveal', label: 'Finder에서 보기', icon: 'reveal' },
    link ? { id: 'link', label: '링크 복사', icon: 'link', sub: /^https?:/.test(link) ? link.replace(/^https?:\/\//, '') : '' } : { label: '링크 복사', icon: 'link', sub: '서버가 꺼져 있어요', enabled: false },
    { type: 'separator' },
    ...(open || isOn(s.id) ? [{ id: 'close', label: '끄기', sub: s.kind === 'server' ? '화면·터미널·서버를 꺼요' : '화면·터미널을 닫아요', icon: 'x' }] : []),
    ...(!placed ? [s.hidden ? { id: 'unhide', label: '숨김 해제', sub: '보관함에 다시 보여요' } : { id: 'hide', label: '숨기기', sub: '전체 보기에서도 감춤 · ⌘K로는 열려요' }] : []),
    { id: 'unregister', label: '등록 해제…', icon: 'trash', danger: true },
  ]);
  if (id === 'out') { removeFromTree(s.id); saveTree(); }
  else if (id === 'in' || id === 'top') { removeFromTree(s.id); TREE.push({ path: s.cwd }); saveTree(); }
  else if (id?.startsWith('f:')) { removeFromTree(s.id); const f = TREE[+id.slice(2)]; f.items.push({ path: s.cwd }); f.open = true; saveTree(); }
  else if (id === 'newf') newFolder(s.id);
  else if (id === 'rename') renameSystem(s);
  else if (id === 'icon') showText('아이콘: 이모지나 글자 1~2개 (비우면 대시보드 아이콘)', s.icon || '', (v) => patchSystem(s, { icon: v.slice(0, 4) || null }));
  else if (id === 'entry') { openPalette(); pickEntry(s); }
  else if (id === 'reveal') window.shell.reveal(s.cwd);
  else if (id === 'link') { window.shell.copy(link); toast('링크를 복사했어요'); }
  else if (id === 'close') { if (await confirmOff(s.id)) closeTab(s.id); }
  else if (id === 'hide' || id === 'unhide') patchSystem(s, { hidden: id === 'hide' });
  else if (id === 'unregister') showList(`${s.name} 등록을 해제할까요? (폴더는 그대로)`, [{ group: '등록 해제', name: '해제', sub: s.cwdLabel, run: () => unregister(s) }]);
}

function activate(id) {
  if (!byId[id]) return;
  if (id !== st.active) closeFind();
  if (hiding) { hiding.cancel(); hiding = null; }
  st.term = !!termShown[id];
  if (!st.open.includes(id)) st.open.push(id);
  if (st.active && st.active !== id) save(); // 떠나는 시스템의 배치를 남긴다
  if (st.active) lastSeen[st.active] = Date.now();
  st.active = id;
  window.shell.previewSys(id); // 이 시스템의 미리보기 창만 보이게
  lastSeen[id] = Date.now();
  loadLayout(id);
  syncModeUI();
  clearBusy(id);
  delete unseen[id];
  render();
  islSweep();
  if (logOpen()) setLog(true); // 열어 둔 작업 로그는 새 시스템 것으로
  memoFollow(); // 메모도 새 시스템 것으로
  setTimeout(() => { if (st.active === id) captureThumb(id); }, 2500); // 전체 보기 카드용
}

// 서버형은 화면을 끄면 서버도 끈다 (켜 두면 '켜짐'으로 남아 헷갈린다, 사용자 결정). 다시 열면 showView가 켠다
// now = 맥에서 직접 끔(끄기·⌘W·⌘⌫): 외부 기기가 10분 안에 썼어도 바로 끈다(2026-11-24 사용자 피드백: 폰을 닫았는데 맥에서 끈 시스템이 다시 켜졌다).
// 30분 안 봐서 내릴 때는 now 없이: 외부 기기가 쓰는 중이면 Garden Gate가 켜 둔다
function stopServer(id, now = false) {
  if (byId[id]?.kind !== 'server' || !byId[id].stop) return;
  window.shell.serverStop(id, now).then(() => { serverUp[id] = false; if (!serverStart[id]?.sleep) delete serverStart[id]; renderSide(); }); // 오래 안 봐서 내린 표시는 사람이 돌아올 때까지 둔다(checkServer)
}
function closeTab(id) {
  const i = st.open.indexOf(id);
  if (i < 0) return;
  st.open.splice(i, 1);
  dropView(id);
  stopServer(id, true);
  if (terms[id]) { window.shell.ptyKill(id); terms[id].term.dispose(); terms[id].host.remove(); delete terms[id]; }
  Object.values(convs).filter((c) => c.id === id).forEach(dropConv); // 대화 기록(st.chats)은 남겨 다시 열면 이어진다
  clearBusy(id);
  // 지금 보던 것을 끄면 켜져 있는 것 중 마지막으로 본 시스템으로. 탭 순서의 앞 칸으로 가면 꺼져 있던 시스템이 켜졌다(2026-11-14 사용자 피드백).
  // 켜진 게 없으면 빈 화면(독·전체 보기·⌘K에서 고르게)
  if (st.active === id) {
    const next = st.open.filter(isOn).sort((a, b) => (lastSeen[b] || 0) - (lastSeen[a] || 0))[0];
    st.active = null;
    if (next) return activate(next); // 그 시스템의 터미널·배치·미리보기 창까지 함께
    st.term = false;
    memoFollow();
  }
  render();
}
// ⌘W: 바로 끄지 않고 그 시스템의 독 아이콘 아래에서 한 번 묻는다(사용자 요청). ⌘W를 또 눌러도 끄지 않는다(누르고 있으면 키가 반복된다)
let askingClose = false;
// 끄기 전에 묻는다(맥·외부 기기 같은 규칙, 2026-11-24 사용자 결정): ⌘W는 늘(always), 메뉴 '끄기'·⌘⌫·⌘K '탭 닫기'는
// 외부 기기에서 보고 있거나 Claude가 일하는 중일 때만(평소처럼 아무도 안 보면 바로). 끌지 정해지면 true
async function confirmOff(id, always = false) {
  const s = byId[id];
  if (!s || askingClose) return false;
  // Garden 안의 Claude가 일하는 중이면 기본 선택을 취소로: 터미널에 치던 글의 ↩로 꺼지지 않게
  const working = (terms[id] || chats[id]) && (busy[id] || ['busy', 'wait'].includes(CL[id]?.st));
  const info = s.kind === 'server' ? await window.shell.serverStopInfo(id).catch(() => null) : null;
  const phone = !!info?.phone;
  if (!always && !working && !phone) return true;
  askingClose = true;
  const careful = working || phone;
  const items = [
    { type: 'header', label: `${s.name} 끌까요?` },
    ...(working ? [{ type: 'note', label: 'Claude가 작업 중이에요 · 끄면 하던 일이 멈춰요' }] : []),
    ...(phone ? [{ type: 'note', label: '외부 기기에서 보고 있어요 · 끄면 그 화면도 꺼져요' }] : []),
    { id: 'off', label: '끄기', desc: s.kind === 'server' ? '화면·터미널·서버를 꺼요' : '화면·터미널을 닫아요', icon: 'x', danger: true, hint: careful ? '' : '↩' },
    { id: 'cancel', label: '취소', hint: careful ? '↩' : 'esc' },
  ];
  lastPt = { x: innerWidth / 2 - 100, y: 46, el: dockEl(id) };
  const picked = popMenu(items);
  menuSel(0, items.findIndex((x) => x.id === (careful ? 'cancel' : 'off')), false);
  const pick = await picked;
  askingClose = false;
  return pick === 'off';
}
async function askCloseTab(id) { if (await confirmOff(id, true)) closeTab(id); }

/* ---------- 대시보드 ---------- */

function showView() {
  const s = byId[st.active];
  Object.values(views).forEach((v) => v.classList.remove('on'));
  $('empty').classList.remove('on');
  pvSync();
  if (!s) return emptyState(`<div><h2>열린 시스템이 없어요</h2><p>위의 독이나 전체 보기에서 고르거나 <kbd>${keyLabel(keyOf('palette'))}</kbd> 로 찾으세요.</p></div>`);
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
  pvSync();
}

// 대시보드 기본 스크롤바(흰 트랙 + 회색 막대)가 터미널과의 사이에 벽처럼 보인다.
// 파일은 그대로 두고 보이는 모양만 얇은 반투명 막대로 덧입힌다
const DASH_SCROLLBAR_CSS = `
  ::-webkit-scrollbar { width: 10px; height: 10px; background: transparent; }
  ::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-thumb { background: rgba(128, 128, 128, .28); border-radius: 10px; border: 3px solid transparent; background-clip: content-box; }
  ::-webkit-scrollbar-thumb:hover { background-color: rgba(128, 128, 128, .55); }
`;

/* 대시보드·미리보기 화면 공통: 브라우저 기본 기능을 다 준다 (새 창, PDF 보기, 인쇄, 오른쪽 클릭)
   새 창은 main이 나눈다: 내 시스템 안(내 파일·localhost) → 미리보기, 바깥 웹 → 기본 브라우저 */
const PRINT_SIGNAL = '__garden_print__';
const NAV_SIGNAL = '__garden_nav__';
// 대시보드 안에서 마우스를 누름: webview 안의 클릭은 앱 화면의 mousedown으로 오지 않아 파일 패널·작업 로그가 안 닫혔다(사용자 피드백).
// 신호를 받아 webview 요소에서 mousedown을 일으켜 앱 화면을 누른 것과 같게 한다
const DOWN_SIGNAL = '__garden_down__';
// 마우스 뒤로·앞으로 버튼(button 3·4): Chrome은 브라우저가 처리하지만 Electron은 페이지에 이벤트만 온다 → 신호로 받아 뒤로·앞으로
const NAV_JS = `addEventListener('mouseup', (e) => { if (e.button === 3 || e.button === 4) { e.preventDefault(); console.log('${NAV_SIGNAL}' + (e.button === 3 ? '-1' : '1')); } }, true);
addEventListener('mousedown', () => console.log('${DOWN_SIGNAL}'), true); 0`;
function viewNav(v, dir) {
  try { if (dir < 0 ? v?.canGoBack() : v?.canGoForward()) dir < 0 ? v.goBack() : v.goForward(); } catch {}
}
function makeView(url) {
  const v = document.createElement('webview');
  v.setAttribute('partition', 'persist:dashboards'); // 대시보드 localStorage 유지
  v.setAttribute('allowpopups', ''); // 없으면 target="_blank"·window.open이 조용히 막힌다
  v.setAttribute('plugins', ''); // PDF 뷰어
  v.setAttribute('src', url);
  v.dataset.url = url;
  v.addEventListener('dom-ready', () => {
    v.dataset.ready = '1'; // 정기 작업 알림이 해시를 바꿀 수 있는 때(goPage)
    v.insertCSS(DASH_SCROLLBAR_CSS).catch(() => {});
    // window.print()를 앱 인쇄 창(macOS 인쇄 · PDF로 저장)으로 잇는다
    v.executeJavaScript(`window.print = () => console.log(${JSON.stringify(PRINT_SIGNAL)}); 0`).catch(() => {});
    v.executeJavaScript(NAV_JS).catch(() => {});
  });
  v.addEventListener('console-message', (e) => {
    if (e.message === PRINT_SIGNAL) savePdf(v);
    else if (e.message?.startsWith(NAV_SIGNAL)) viewNav(v, +e.message.slice(NAV_SIGNAL.length));
    else if (e.message === DOWN_SIGNAL) v.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  v.addEventListener('context-menu', (e) => viewMenu(v, e.params));
  v.addEventListener('found-in-page', (e) => findResult(v, e.result));
  return v;
}
/* ⌘F 찾기: 지금 대시보드에서 글자 찾기. 브라우저처럼 ↩ 다음 · ⇧↩ 이전 · ⌘G/⇧⌘G · esc 닫기 */
let findView = null;
function openFind() {
  const v = views[st.active];
  if (!v) return toast('찾을 화면이 없어요');
  if (findView && findView !== v) closeFind();
  $('find').hidden = false;
  $('findIn').focus();
  $('findIn').select();
  if ($('findIn').value) findStep(0);
}
function findStep(dir) {
  const v = views[st.active], q = $('findIn').value;
  if ($('find').hidden) return openFind();
  if (!v) return;
  if (!q) { v.stopFindInPage('clearSelection'); findView = null; return findCount(''); }
  // 새 검색어면 처음부터(findNext: true), 같은 검색어면 다음·이전으로
  const fresh = findView !== v || v.findQ !== q;
  findView = v;
  v.findQ = q;
  v.findInPage(q, { forward: dir >= 0, findNext: fresh });
}
function findResult(v, r) {
  if (v !== findView || !r.finalUpdate) return;
  findCount(r.matches ? `${r.activeMatchOrdinal}/${r.matches}` : '없음', !r.matches);
}
function findCount(text, none) {
  $('findCount').textContent = text;
  $('find').classList.toggle('none', !!none);
}
function closeFind() {
  if (findView) { try { findView.stopFindInPage('keepSelection'); } catch {} findView.findQ = null; }
  findView = null;
  findCount('');
  if ($('find').hidden) return;
  $('find').hidden = true;
  if (document.activeElement === $('findIn')) views[st.active]?.focus();
}
$('findIn').addEventListener('input', () => findStep(1));
$('findIn').addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'Enter') { e.preventDefault(); findStep(e.shiftKey ? -1 : 1); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFind(); }
});
$('findPrev').addEventListener('click', () => findStep(-1));
$('findNext').addEventListener('click', () => findStep(1));
$('findClose').addEventListener('click', closeFind);

// 인쇄 요청(window.print·⌘P·메뉴) = PDF로 저장. 프린터가 있으면 메뉴에 '인쇄…'를 따로 둔다
function savePdf(v) {
  if (v) window.shell.savePdf(v.getWebContentsId()).catch(() => {});
}
// 저장이 끝나면 (미리보기 창에서 저장한 것도) 토스트로
window.shell.onPdfSaved((p) => toast(`PDF로 저장했어요 · <b>${esc(p.split('/').pop())}</b> <span class="tlink">Finder에서 보기</span>`, () => window.shell.showItem(p)));
let hasPrinter = false;
window.shell.hasPrinter().then((v) => { hasPrinter = v; });
// 화면 안 오른쪽 클릭: 링크·이미지·선택한 글·입력칸에 맞는 항목만
async function viewMenu(v, p) {
  lastPt = { x: p.x, y: p.y, el: null }; // webview의 context-menu 좌표는 이미 앱 창 기준이다
  const sel = (p.selectionText || '').trim(), link = p.linkURL, img = p.mediaType === 'image' && p.srcURL;
  const f = p.editFlags || {}, vid = Object.keys(views).find((k) => views[k] === v);
  const items = [
    ...(link ? [{ id: 'open', label: '링크 열기', icon: 'reveal' }, ...(/^https?:/i.test(link) && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/i.test(link) ? [{ id: 'openExt', label: '기본 브라우저로 열기' }] : []), { id: 'copyLink', label: '링크 주소 복사' }, { type: 'separator' }] : []),
    ...(img ? [{ id: 'saveImg', label: '이미지 저장', icon: 'file' }, { id: 'copyImg', label: '이미지 주소 복사' }, { type: 'separator' }] : []),
    ...(p.isEditable
      ? [{ id: 'cut', label: '잘라내기', hint: '⌘X', enabled: !!f.canCut }, { id: 'copy', label: '복사', hint: '⌘C', enabled: !!f.canCopy }, { id: 'paste', label: '붙여넣기', hint: '⌘V', enabled: !!f.canPaste }]
      : sel ? [{ id: 'copy', label: '복사', hint: '⌘C' }] : []),
    { id: 'selectAll', label: '전체 선택', hint: '⌘A' },
    { type: 'separator' },
    { id: 'pdf', label: 'PDF로 저장…', hint: '⌘P' },
    ...(hasPrinter ? [{ id: 'print', label: '인쇄…' }] : []),
    { id: 'reload', label: '새로고침' },
    ...(vid ? [{ id: 'phone', label: phoneOn(vid) ? '맥 화면으로 보기' : '폰 화면으로 보기', hint: '⌥⌘R' }] : []),
    { id: 'inspect', label: '요소 검사' },
  ];
  const id = await popMenu(items);
  if (id === 'open' || id === 'openExt') window.shell.openLink(link, id === 'openExt');
  else if (id === 'copyLink' || id === 'copyImg') navigator.clipboard.writeText(id === 'copyLink' ? link : img).then(() => toast('주소를 복사했어요'), () => {});
  else if (id === 'saveImg') v.downloadURL(img);
  else if (id === 'cut') v.cut();
  else if (id === 'copy') v.copy();
  else if (id === 'paste') v.paste();
  else if (id === 'selectAll') v.selectAll();
  else if (id === 'pdf') savePdf(v);
  else if (id === 'print') v.print({ silent: false, printBackground: true }).catch(() => {});
  else if (id === 'reload') v.reload();
  else if (id === 'phone') togglePhone(vid);
  else if (id === 'inspect') v.inspectElement(Math.round(p.x), Math.round(p.y));
}

window.shell.onDownload(({ state, name, path }) => {
  if (state === 'completed') toast(`받았어요 · <b>${esc(name)}</b> <span class="tlink">Finder에서 보기</span>`, () => window.shell.showItem(path));
  else if (state !== 'cancelled') toast(`<b>${esc(name)}</b> 를 받지 못했어요`);
});

function viewFor(s, url = s.url) {
  if (views[s.id]) return views[s.id];
  const v = makeView(url);
  v.addEventListener('did-fail-load', (e) => {
    if (e.errorCode === -3 || !e.isMainFrame) return;
    if (s.kind === 'server') checkServer(s); // 서버가 꺼졌을 수 있다
    else toast(`<b>${esc(s.entry)}</b> 를 열지 못했어요 (${esc(e.errorDescription)})`);
  });
  v.addEventListener('dom-ready', () => {
    if (st.active === s.id) { applyZoom(s.id); refreshTint(); }
    applyPhone(s.id); // 손가락 화면 흉내는 webContents가 생긴 뒤에
  });
  v.classList.toggle('phone', phoneOn(s.id));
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

// 서버형: 켜져 있으면 연다. 꺼져 있으면 앱이 start 명령으로 켜고, 3초마다 재확인해서 켜지면 연다
const serverStart = {}; // 탭 id → 'starting' | { error } (실패하면 '다시 시도'를 누를 때까지 다시 켜지 않는다)
const SLEEP_HTML = `<div><h2>오래 안 봐서 꺼 뒀어요</h2><p>맥으로 돌아오면 다시 켜져요.</p><button class="btn" data-act="restart">지금 켜기</button></div>`;
async function checkServer(s) {
  // 오래 안 봐서 내린 지금 탭: 사람이 돌아올 때까지 서버를 다시 켜지도 화면을 다시 열지도 않는다.
  // 전엔 끄기가 끝나며 이 표시가 지워지거나(stopServer), 아직 꺼지기 전에 켜진 서버를 보고 지워서 3초 뒤 다시 켜고 1분 뒤 또 내렸다
  // (2026-11-25 Gate 기록: 아무도 안 보는 밤새 1분마다 413번)
  if (serverStart[s.id]?.sleep) {
    if (!(await window.shell.macSeen().catch(() => true))) {
      if (st.active === s.id && byId[s.id]) { dropView(s.id); emptyState(SLEEP_HTML); }
      return;
    }
    delete serverStart[s.id]; // 사람이 돌아왔다 → 다시 켠다
  }
  const url = await window.shell.serverStatus(s.id, !!views[s.id]);
  if (st.active !== s.id || !byId[s.id]) return;
  if (url) {
    // 한 시스템은 한 곳에서만(2026-11-24 사용자 결정): 사람이 맥에서 보고 있을 때 잡는다. 외부 기기가 안 보고 있으면 저절로 넘어오고,
    // 보고 있으면 '○○에서 보고 있어요 · 여기서 열기'. 다른 곳에서 쓰다 넘어왔으면 새로 읽는다(옛 화면이 덮어쓰지 않게)
    const away = serverStart[s.id]?.taken || serverStart[s.id]?.heldBy;
    if (await window.shell.macSeen().catch(() => true)) {
      const c = await window.shell.serverClaim(s.id, false).catch(() => null);
      if (st.active !== s.id) return;
      if (c && !c.ok) { dropView(s.id); serverStart[s.id] = { heldBy: c.by }; return handoffState(c.by, c.viewing !== false); } // 다른 곳이 잡고 있으면 늘 묻는다(안 보고 있으면 '쓰는 중이에요')
      if (c?.changed) dropView(s.id);
    } else if (away) return handoffState(away, false);
    if (st.active !== s.id) return;
    delete serverStart[s.id];
    if (views[s.id] && views[s.id].dataset.url !== url) dropView(s.id); // 포트가 바뀜
    viewFor(s, url).classList.add('on');
    $('empty').classList.remove('on');
    return;
  }
  dropView(s.id);
  if (serverStart[s.id]?.taken || serverStart[s.id]?.heldBy) delete serverStart[s.id]; // 서버가 꺼졌으면 아무도 안 잡고 있다
  if (st.active !== s.id) return;
  if (s.start && !serverStart[s.id]) startServer(s);
  const state = serverStart[s.id];
  if (state?.stopped) { // 다른 곳에서 직접 끔: 저절로 다시 켜지 않는다(맥·외부 기기 같은 규칙)
    emptyState(`<div><h2>${esc(state.stopped)}에서 껐어요</h2><p>다시 켜면 열려요.</p><button class="btn" data-act="restart">다시 켜기</button></div>`);
  } else if (state?.sleep) {
    emptyState(SLEEP_HTML);
  } else if (state === 'starting') {
    emptyState(`<div><div class="spin"></div><h2>서버 켜는 중…</h2><p>켜지면 자동으로 열립니다.</p></div>`);
  } else if (state?.error != null) {
    emptyState(`<div><h2>서버를 켜지 못했어요</h2><p><code>${esc(s.start)}</code></p>
      ${state.error ? `<pre class="err">${esc(state.error)}</pre>` : ''}
      <button class="btn" data-act="restart">다시 시도</button></div>`);
  } else {
    const where = s.fixedUrl ? `<code>${esc(s.fixedUrl)}</code>` : `<code>${esc(s.dir)}/.server.json</code> 이 없거나 프로세스가 꺼져 있어요`;
    emptyState(`<div><div class="spin"></div><h2>서버가 꺼져 있어요</h2>
      <p>settings.json에 <code>start</code> 명령을 적으면 앱이 켭니다. 직접 켜면 자동으로 열립니다.</p><p>${where}</p>
      <button class="btn" data-act="recheck">지금 다시 확인</button></div>`);
  }
}
async function startServer(s) {
  serverStart[s.id] = 'starting';
  const r = await window.shell.serverStart(s.id);
  // 명령은 서버를 뒤로 띄우고 바로 끝난다. 실제로 열릴 때까지 몇 초 기다려 본다
  for (let i = 0; r.ok && i < 20; i++) {
    if (await window.shell.serverStatus(s.id, false)) break;
    await new Promise((res) => setTimeout(res, 500));
  }
  const up = await window.shell.serverStatus(s.id, false);
  serverStart[s.id] = up ? null : { error: r.ok ? '명령은 끝났지만 서버가 열리지 않았어요' : r.out };
  if (up) delete serverStart[s.id];
  if (st.active === s.id) checkServer(s);
}
// 외부 기기로 넘어감: 대시보드 칸만 닫는다(서버·터미널·채팅은 그대로). 독에는 Handoff 배지
const heldBy = {}, heldAt = {}; // 시스템 id → 잡고 있는 외부 기기 이름 · 배지가 처음 생긴 시각(한 번만 톡)
window.shell.onServerTaken((d) => {
  const id = d?.id;
  if (!byId[id]) return;
  serverStart[id] = { taken: d.by || '외부 기기' };
  dropView(id);
  if (!heldBy[id]) heldAt[id] = Date.now();
  heldBy[id] = d.by || '외부 기기';
  renderSide();
  if (st.active === id) checkServer(byId[id]);
});
// 외부 기기에서 끔(확인을 받고): 맥 화면은 '외부 기기에서 껐어요 · 다시 켜기'. 저절로 다시 켜지 않는다
window.shell.onServerStopped((d) => {
  const id = d?.id;
  if (!byId[id]) return;
  serverStart[id] = { stopped: d.by || '다른 곳' };
  dropView(id);
  serverUp[id] = false;
  renderSide();
  if (st.active === id) checkServer(byId[id]);
  toast(`<b>${esc(byId[id].name)}</b> 를 ${esc(d.by || '다른 곳')}에서 껐어요`);
});
// 다른 탭을 보는 중에 서버가 새로 켜지면 탭만 뒤에서 열고 알린다 (화면은 그대로)
// 외부 기기(폰)가 켠 서버는 빼고: 폰에서 시스템을 열 때마다 맥에 탭이 생겼다(2026-11-24)
// 앱을 켤 때 이미 켜져 있던 서버는 '켜짐'으로 보지 않는다
const serverUp = {};
async function watchServers() {
  const hb = await window.shell.serverHolders().catch(() => null);
  if (hb) {
    let changed = false;
    for (const id of new Set([...Object.keys(heldBy), ...Object.keys(hb)])) {
      if (heldBy[id] === hb[id]) continue;
      if (hb[id] && !heldBy[id]) heldAt[id] = Date.now();
      if (hb[id]) heldBy[id] = hb[id]; else delete heldBy[id];
      changed = true;
    }
    if (changed) renderSide();
  }
  for (const s of SYSTEMS.filter((x) => x.kind === 'server' && x.exists)) {
    const up = !!(await window.shell.serverStatus(s.id, true));
    const was = serverUp[s.id];
    serverUp[s.id] = up;
    if (was !== up) renderSide();
    if (was !== false || !up || !byId[s.id]) continue;
    if ((await window.shell.serverBy(s.id).catch(() => null)) === 'phone') continue;
    if (!st.open.includes(s.id)) { st.open.push(s.id); renderSide(); save(); }
    if (s.id !== st.active) toast(`<b>${esc(s.name)}</b> 서버가 켜졌어요`);
  }
}
setInterval(() => {
  const s = byId[st.active];
  if (s?.kind === 'server' && s.exists) checkServer(s);
  watchServers();
}, 3000);

// 같은 내용이면 다시 그리지 않는다(3초마다 불려서, 한 번만 도는 움직임이 다시 돌지 않게)
let emptyHtml = '';
function emptyState(html) { if (emptyHtml !== html || !$('empty').innerHTML) { $('empty').innerHTML = html; emptyHtml = html; } $('empty').classList.add('on'); }
// 다른 곳(외부 기기)에서 쓰는 중: 대시보드 칸만 닫혀 있다(터미널·채팅은 그대로). 맥 → 폰으로 화면이 건너가는 움직임을 한 번
function handoffState(by, asking) {
  emptyState(`<div class="handoff"><div class="ho-art" aria-hidden="true"><svg width="38" height="30" viewBox="0 0 38 30" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="3" width="26" height="18" rx="2.5"/><path d="M2 26h34"/></svg><span class="ho-path"><i></i></span><svg width="20" height="30" viewBox="0 0 20 30" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="2" width="15" height="26" rx="3.5"/><path d="M8 24h4"/></svg></div>
    <h2>${esc(by)}에서 ${asking ? '보고 있어요' : '쓰는 중이에요'}</h2><p>한 시스템은 한 곳에서만 열려요. 여기서 열면 ${esc(by)} 화면은 닫혀요.<br>터미널·채팅은 그대로예요.</p><button class="btn" data-act="takeover">여기서 열기</button></div>`);
}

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
const schemeReport = () => `\x1b[?997;${$('term').dataset.tone === 'dark' ? 1 : 2}n`;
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
  // 상단 바도 지금 시스템 색으로 (글자색은 그 배경의 밝기에 맞춘다)
  $('app').style.setProperty('--sys-bg', `rgb(${r}, ${g}, ${b})`);
  $('app').dataset.tone = tone;
  if ($('term').dataset.tone === tone) return;
  $('term').dataset.tone = tone;
  Object.values(terms).forEach((t) => { t.term.options.theme = termTheme(); });
  // 알림을 켜 둔 프로그램(Claude Code 등)에 밝기가 바뀌었다고 알린다
  for (const [id, t] of Object.entries(terms)) if (t.scheme && !t.dead) ptyWrite(id, schemeReport());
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

/* 터미널 화면의 경로·주소를 눌러 열기(2026-11-06 사용자 요청: Claude Code 답에 나온 파일을 바로 열고 싶다).
   경로처럼 보이는 것(/·~/가 있거나 확장자가 있는 이름) 중 실제로 있는 것만 밑줄(상대 경로는 시스템 폴더 기준).
   누르면 채팅의 파일 경로와 같다: HTML·PDF·그림·글은 미리보기 창, 그 밖과 폴더·⌘클릭은 Finder. 웹 주소는 미리보기 창, ⌘클릭은 기본 브라우저.
   프로그램이 OSC 8로 건 링크(file:// 등)도 같은 방식으로 연다 */
const TERM_LINK_RE = /https?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]}]|(?:~|\.{1,2})?[\w.@+\-가-힣]*\/[\w.@+\-\/가-힣]*[\w가-힣\/](?::\d+)?|[\w@+\-가-힣][\w.@+\-가-힣]*\.[A-Za-z][A-Za-z0-9]{0,7}(?::\d+)?/g;
const termPathOk = new Map(); // `${시스템}|${경로}` → { ok, at }
function termOpen(s, text, e) {
  if (/^https?:/i.test(text)) return window.shell.openLink(text, e?.metaKey);
  let p = text;
  if (/^file:/i.test(p)) { try { p = decodeURIComponent(new URL(p).pathname); } catch { return; } }
  window.shell.openFile(p, s.cwd, !!e?.metaKey).then((ok) => { if (!ok) toast('파일을 찾지 못했어요: ' + esc(p)); });
}
function termLinks(term, s) {
  term.options.linkHandler = { allowNonHttpProtocols: true, activate: (e, uri) => termOpen(s, uri, e) };
  term.registerLinkProvider({
    provideLinks(y, done) {
      const line = term.buffer.active.getLine(y - 1);
      if (!line) return done(undefined);
      // 글자 위치 → 칸 위치(한글은 두 칸)
      let str = '';
      const colS = [], colE = [];
      for (let x = 0; x < line.length; x++) {
        const c = line.getCell(x);
        if (!c || c.getWidth() === 0) continue;
        const ch = c.getChars() || ' ';
        for (let k = 0; k < ch.length; k++) { colS.push(x); colE.push(x + c.getWidth() - 1); }
        str += ch;
      }
      const found = [];
      for (const m of str.matchAll(TERM_LINK_RE)) {
        const text = m[0].replace(/[.,;:]+$/, '');
        if (text.length < 3 || /^\/[a-z-]+$/.test(text)) continue; // /usage 같은 명령은 빼기
        found.push({ text, i: m.index });
      }
      if (!found.length) return done(undefined);
      const now = Date.now();
      const need = [...new Set(found.filter((f) => !/^https?:/.test(f.text)).map((f) => f.text))]
        .filter((p) => !(termPathOk.get(s.id + '|' + p)?.at > now - 10000));
      (need.length ? window.shell.termPaths(s.id, need) : Promise.resolve([])).then((oks) => {
        need.forEach((p, k) => termPathOk.set(s.id + '|' + p, { ok: oks[k], at: now }));
        if (termPathOk.size > 2000) termPathOk.clear();
        done(found.filter((f) => /^https?:/.test(f.text) || termPathOk.get(s.id + '|' + f.text)?.ok).map((f) => ({
          text: f.text,
          range: { start: { x: colS[f.i] + 1, y }, end: { x: colE[f.i + f.text.length - 1] + 1, y } },
          decorations: { pointerCursor: true, underline: true },
          activate: (e, text) => termOpen(s, text, e),
        })));
      }).catch(() => done(undefined));
    },
  });
}

/* 고른 글 인용(2026-11-12 사용자 요청: 답의 한 줄을 끌어 고르고 그것에 대해 묻는 일이 많다. 지금은 복사해 붙여 넣는다).
   고르고 놓은 자리 위에 '인용해서 묻기' → 지금 입력칸에 고른 글을 넣고 이어서 묻는다(claude.ai의 답 인용처럼. 터미널 「고른 글」, 채팅 '> 고른 글' + 줄바꿈).
   터미널: Claude Code는 끌어 고른 글을 스스로 칠하고, 놓는 순간 복사하며(copyOnSelect, 기본 켬) pbcopy와 함께 터미널에도
   OSC 52로 보낸다(2.1.322 확인). xterm은 OSC 52를 버리므로 받아서 쓴다. 셸 등에서 xterm이 직접 고른 글(⌥끌기)도 같다.
   넣기는 붙여넣기(bracketed paste)라 Claude Code·zsh 모두 보내지 않고 입력칸에만 들어간다. 채팅: 말풍선에서 고른 글 */
let quoteSel = null;  // { id, mode: 'term'|'chat', text }
let termUp = null;    // 터미널에서 마우스를 놓은 때 { id, x, y, t } (OSC 52가 고르기에서 온 것인지 가린다)
const quoteText = (text) => text.replace(/\s+$/, '').split('\n').map((l) => '> ' + l.replace(/\s+$/, '')).join('\n') + '\n';
// 터미널은 「고른 글」로 묶고 한 칸 띄워 같은 줄에서 이어 묻는다(2026-11-14 사용자 피드백: 줄마다 '> '를 붙이니 어디까지가 인용인지 묶이는 느낌이 없었다.
// 채팅은 말풍선에서 인용 막대로 그려져 그대로 둔다). 줄 끝 공백·앞뒤 빈 줄·공통 들여쓰기(Claude Code 답의 왼쪽 여백)는 뗀다
function termQuoteText(text) {
  const lines = text.split('\n').map((l) => l.replace(/\s+$/, ''));
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines.at(-1)) lines.pop();
  const cut = Math.min(...lines.filter(Boolean).map((l) => l.match(/^ */)[0].length));
  return `「${lines.map((l) => l.slice(cut)).join('\n')}」 `;
}
function showQuote(sel, x, y) {
  if (!sel.text.trim()) return;
  quoteSel = sel;
  const b = $('quoteBtn');
  b.classList.add('on');
  const w = b.offsetWidth, h = b.offsetHeight;
  b.style.left = Math.max(8, Math.min(innerWidth - w - 8, x - w / 2)) + 'px';
  b.style.top = (y - h - 10 < 48 ? y + 14 : y - h - 10) + 'px';
}
function hideQuote() { quoteSel = null; $('quoteBtn').classList.remove('on'); }
function insertQuote() {
  const q = quoteSel;
  hideQuote();
  if (!q) return;
  if (q.mode === 'term') {
    const t = terms[q.id];
    if (!t || t.dead) return;
    t.term.paste(termQuoteText(q.text));
    t.term.focus();
    return;
  }
  const c = chats[q.id];
  if (!c) return;
  // 인용은 입력칸 맨 위 인용 묶음 끝에 차례로 쌓고, 쓰던 질문은 그 아래에 둔다. 커서는 맨 끝(질문 자리)
  const ta = c.input, head = ta.value.match(/^(?:>.*\n)*/)[0];
  ta.value = head + quoteText(q.text) + ta.value.slice(head.length);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}
$('quoteBtn').addEventListener('mousedown', (e) => e.preventDefault()); // 누르는 순간 고른 글·포커스가 풀리지 않게
$('quoteBtn').addEventListener('click', insertQuote);
// 다른 곳을 누르거나 키를 치면 닫는다
document.addEventListener('mousedown', (e) => { if (quoteSel && !e.target.closest('#quoteBtn')) hideQuote(); }, true);
document.addEventListener('keydown', () => { if (quoteSel) hideQuote(); }, true);
addEventListener('blur', () => { if (quoteSel) hideQuote(); });
// 채팅: 말풍선 안에서 고르고 놓으면
document.addEventListener('mouseup', (e) => {
  const c = chats[st.active];
  if (!c || !c.list.contains(e.target)) return;
  const x = e.clientX, y = e.clientY;
  setTimeout(() => {
    const sel = getSelection(), text = sel?.toString() || '';
    if (!text.trim() || !sel.anchorNode || !c.list.contains(sel.anchorNode)) return;
    showQuote({ id: c.id, mode: 'chat', text }, x, y);
  }, 0);
});
function termFor(s) {
  if (terms[s.id]) return terms[s.id];
  const host = document.createElement('div');
  host.className = 'xhost';
  $('termBody').appendChild(host);
  const term = new Terminal({
    fontFamily: 'D2Coding, ui-monospace, SFMono-Regular, Menlo, "Apple SD Gothic Neo", monospace',
    fontSize: st.termFont,
    lineHeight: 1.2,
    allowTransparency: true,
    cursorBlink: true,
    scrollback: 10000,
    macOptionIsMeta: false,
    minimumContrastRatio: 4.5, // 프로그램이 정한 색이 배경과 겹쳐도 읽히게
    theme: termTheme(),
    allowProposedApi: true, // term.unicode(아래)
  });
  // 글자 폭은 유니코드 11로(2026-11-25): 기본(6)은 🤖📊 같은 새 이모지를 1칸으로 세는데 Claude Code는 2칸으로 그려 뒤 글자가 이모지를 덮었다
  term.loadAddon(new Unicode11Addon.Unicode11Addon());
  term.unicode.activeVersion = '11';
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown' || e.isComposing) return true;
    if (e.key === 'Escape' && !e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey) {
      (async () => {
        const fg = t.dead ? 'zsh' : await window.shell.ptyFg(s.id);
        if (/^-?(zsh|bash|sh|fish)$/.test(fg || '')) setTerm(false);
        else ptyWrite(s.id, '\x1b');
      })();
      return false;
    }
    // ⇧↩ = 줄바꿈: ⌥↩와 같은 ESC+CR을 보낸다 (Claude Code·zsh 모두 줄을 바꾼다. 그냥 두면 xterm은 ↩과 똑같이 보낸다)
    if (e.key === 'Enter' && e.shiftKey && !e.metaKey && !e.altKey && !e.ctrlKey) {
      e.preventDefault();
      if (!t.dead) ptyWrite(s.id, '\x1b\r');
      return false;
    }
    const seq = MAC_KEYS[`${e.metaKey ? 'meta' : e.altKey ? 'alt' : ''}+${e.key}`];
    if (!seq || e.ctrlKey || e.shiftKey || (e.metaKey && e.altKey)) return true;
    e.preventDefault();
    if (!t.dead) ptyWrite(s.id, seq);
    return false;
  });
  // OSC 11(바탕색 질의)에 실제 바탕색으로 답한다. xterm 테마 바탕은 투명이라 그대로 두면 검정으로 답해
  // Claude Code 'Auto (match terminal)' 테마가 밝은 터미널에서도 다크를 고른다
  // 고른 글 인용: Claude Code가 고른 글을 OSC 52(클립보드에 쓰기)로 보낸다. 놓은 지 1.5초 안이면 고르기에서 온 것.
  // 읽기 질의(?)에는 답하지 않는다(클립보드를 프로그램에 내주지 않는다). 클립보드는 Claude Code가 pbcopy로 이미 썼다
  host.addEventListener('mouseup', (e) => {
    termUp = { id: s.id, x: e.clientX, y: e.clientY, t: Date.now() };
    setTimeout(() => { if (term.hasSelection()) showQuote({ id: s.id, mode: 'term', text: term.getSelection() }, e.clientX, e.clientY); }, 0); // xterm이 직접 고른 글(셸, ⌥끌기)
  }, true);
  term.parser.registerOscHandler(52, (data) => {
    const b64 = data.slice(data.indexOf(';') + 1);
    if (!data.includes(';') || !b64 || b64 === '?') return true;
    let text = '';
    try { text = new TextDecoder().decode(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))); } catch { return true; }
    if (termUp?.id === s.id && Date.now() - termUp.t < 1500) showQuote({ id: s.id, mode: 'term', text }, termUp.x, termUp.y);
    return true;
  });
  term.parser.registerOscHandler(11, (data) => {
    if (data !== '?') return false;
    const hex = (n) => Math.round(n).toString(16).padStart(2, '0').repeat(2);
    const [r, g, b] = toRgb(getComputedStyle($('main')).getPropertyValue('--dash-bg').trim() || '#fff');
    if (!t.dead) ptyWrite(s.id, `\x1b]11;rgb:${hex(r)}/${hex(g)}/${hex(b)}\x1b\\`);
    return true;
  });
  // 밝기 변경 알림(DEC 2031): 프로그램이 켜 두면 대시보드 톤이 바뀔 때 CSI ?997;1n(다크)·2n(라이트)을 보낸다.
  // Claude Code 자동 테마가 이걸 듣고 켜진 채로 라이트·다크를 바꾼다. ?996n은 지금 값 질의
  const only2031 = (params) => params.length === 1 && params[0] === 2031;
  term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => { if (!only2031(params)) return false; t.scheme = true; return true; });
  term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => { if (!only2031(params)) return false; t.scheme = false; return true; });
  term.parser.registerCsiHandler({ prefix: '?', final: 'n' }, (params) => {
    if (params.length !== 1 || params[0] !== 996) return false;
    if (!t.dead) ptyWrite(s.id, schemeReport());
    return true;
  });
  // 휠: Claude Code(2.1.3xx~)는 대체 화면에 마우스 보고(SGR)를 켜고 스크롤을 직접 한다(터미널 스크롤 기록이 비어 있다).
  // xterm.js는 휠 이벤트 하나에 몇 줄을 굴렸든 보고를 한 번만 보내고 트랙패드면 0.3배로 줄여서 위로 올리기가 힘들었다(사용자 피드백).
  // Ghostty·iTerm처럼 굴린 만큼(글자 한 줄 높이마다 하나) 보낸다. SGR이 아닌 프로그램·마우스를 안 쓰는 곳은 xterm 그대로
  let wheelAcc = 0;
  term.attachCustomWheelEventHandler((e) => {
    if (term.modes.mouseTrackingMode === 'none' || term._core?.coreMouseService?.activeEncoding !== 'SGR' || !e.deltaY || e.shiftKey) return true;
    const scr = host.querySelector('.xterm-screen');
    const r = scr.getBoundingClientRect(), ch = r.height / term.rows || 16;
    if (Math.sign(wheelAcc) === -Math.sign(e.deltaY)) wheelAcc = 0; // 방향을 바꾸면 남은 양을 버린다
    wheelAcc +=e.deltaY * (e.deltaMode === 1 ? ch : e.deltaMode === 2 ? ch * term.rows : 1);
    const n = Math.trunc(wheelAcc / ch);
    wheelAcc -= n * ch;
    if (n && !t.dead) {
      const col = Math.min(term.cols, Math.max(1, Math.floor((e.clientX - r.left) / (r.width / term.cols)) + 1));
      const row = Math.min(term.rows, Math.max(1, Math.floor((e.clientY - r.top) / ch) + 1));
      ptyWrite(s.id, `\x1b[<${n < 0 ? 64 : 65};${col};${row}M`.repeat(Math.min(Math.abs(n), 40)));
    }
    e.preventDefault();
    return false;
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(host);
  termLinks(term, s);
  const t = { term, fit, host, dead: false, attaching: [] };
  terms[s.id] = t;
  if (termHeldBy[s.id]) drawTermHeld(s.id);
  // Claude Code는 터미널 제목을 지금 작업 요약으로 바꾼다("✳ example.com 연결 확인"). 현황의 '하는 일'로 쓴다
  term.onTitleChange((x) => {
    const title = x.replace(/^[^\p{L}\p{N}]+/u, '').trim();
    if (title === t.title) return; // 앞의 진행 기호만 바뀐 것은 다시 그리지 않는다
    t.title = title;
    if (st.active === s.id) drawTermSess();
  });
  term.onData((d) => {
    if (t.dead) { if (d === '\r') restartPty(s.id); return; }
    if (d === '\r') termEnter[s.id] = Date.now(); // 이 뒤에 열린 '선택' 화면은 사용자가 연 것(/usage 등, pollClaude)
    ptyWrite(s.id, d);
  });
  // 크기 바꿈은 보이는 터미널의 말이 되는 크기만 보낸다(2026-11-24 사용자 피드백: 답하는 중에 앱을 끄면 Claude가 멈췄다.
  // 시험해 보니 터미널을 아주 작게(6×2) 줄이면 Claude Code가 그 자리에서 멈췄다. 앱이 꺼지며 창이 정리될 때 그런 크기가 갈 수 있다)
  term.onResize(({ cols, rows }) => { if (!appClosing && cols >= 20 && rows >= 5 && host.offsetWidth && host.offsetHeight) window.shell.ptyResize(s.id, cols, rows); });
  host.classList.add('on');
  safeFit(t);
  window.shell.ptySpawn(s.id, term.cols, term.rows, $('term').dataset.tone).finally(() => flushAttach(t));
  return t;
}

function restartPty(id) {
  const t = terms[id];
  if (!t) return;
  t.dead = false;
  t.term.write('\r\n');
  t.attaching = [];
  window.shell.ptySpawn(id, t.term.cols, t.term.rows, $('term').dataset.tone).finally(() => flushAttach(t));
  showTerm();
}
/* 터미널은 터미널 호스트가 들어 앱을 다시 켜도 그대로다(2026-11-24). 다시 붙으면 main이 지난 화면(pty:replay)을 먼저 보낸다.
   - 붙는 동안 온 출력은 모아 두었다가: 지난 화면이 오면 버리고(그 안에 들어 있다), 안 오면(새로 띄움) 그대로 그린다
   - 지난 화면을 그리는 동안(replaying)은 터미널이 내는 답(색·커서 위치 질의 등에 대한 xterm의 대답)을 보내지 않는다:
     지난 출력 속 질문에 다시 답하면 그 글자가 Claude Code 입력으로 들어간다 */
function ptyWrite(id, d) { if (!terms[id]?.replaying) window.shell.ptyWrite(id, d); }
let appClosing = false; // 앱이 꺼지는 중: 터미널 크기 바꿈을 보내지 않는다(위 onResize)
addEventListener('beforeunload', () => { appClosing = true; });
function flushAttach(t) {
  const q = t.attaching;
  t.attaching = null;
  if (q?.length) t.term.write(q.join(''));
}

function safeFit(t) {
  if (!t || !t.host.offsetWidth || !t.host.offsetHeight) return;
  try { t.fit.fit(); } catch {}
}
/* 폰이 이어 쓰는 터미널(원격 접속 6-2a): 그동안 맥 터미널 위에 '○○에서 쓰는 중 · 맥에서 이어 하기'.
   터미널 크기가 폰에 맞춰져 있어 맥에서는 흐트러져 보이고, 맥의 크기 바꾸기·입력은 main이 보내지 않는다.
   '맥에서 이어 하기' → 문이 폰에서 놓게 하고, 덮개를 걷으며 맥 크기를 다시 보내 프로그램이 맥 화면에 맞춰 다시 그린다 */
const termHeldBy = {}; // 터미널 id → 기기 이름
function drawTermHeld(id) {
  const t = terms[id], by = termHeldBy[id];
  if (!t) return;
  let el = t.host.querySelector('.theld');
  if (!by) {
    if (!el) return;
    el.remove();
    safeFit(t);
    window.shell.ptyResize(id, t.term.cols, t.term.rows);
    return;
  }
  if (!el) { el = document.createElement('div'); el.className = 'theld'; t.host.append(el); }
  el.innerHTML = `<div><b>${esc(by)}에서 쓰는 중이에요</b><small>터미널이 그 화면 크기에 맞춰져 있어요. 여기서 쓰려면 가져오세요</small><button type="button">맥에서 이어 하기</button></div>`;
  el.querySelector('button').onclick = async () => { if (!(await window.shell.termBack(id))) toast('가져오지 못했어요 · Garden Gate가 꺼져 있을 수 있어요'); };
}
window.shell.onTermHeld((id, by) => {
  if (by) termHeldBy[id] = by; else delete termHeldBy[id];
  drawTermHeld(id);
});

/* 터미널 머리의 지금 세션(사용자 요청: 'claude agents'에서 세션을 오갈 때 지금 어느 세션인지 바로 보이게).
   Claude Code가 바꾸는 터미널 제목을 쓴다: 세션에 들어가면 그 세션 이름('improve deck-strcuture'), 목록이면
   '1 awaiting input · claude agents', 그냥 claude면 지금 작업 요약(2.1.318에서 확인). 셸이 앞에 있으면(claude를 끔) 숨긴다 */
async function drawTermSess() {
  const el = $('termSess'), s = byId[st.active], t = s && terms[s.id];
  const hide = () => { el.hidden = true; el.textContent = ''; el.classList.remove('chat'); };
  // 채팅이면 지금 대화 이름(누르면 이름 바꾸기). 이름 바꾸는 중이면 건드리지 않는다
  if (st.term && st.mode === 'chat' && s) {
    if (el.querySelector('input')) return;
    const c = chats[s.id], name = c?.sessionId ? sessionsOf(s.id).find((x) => x.id === c.sessionId)?.title || '(제목 없음)' : '새 대화';
    el.innerHTML = `<b>${esc(name)}</b>`;
    el.title = c?.sessionId ? '누르면 대화 이름 바꾸기' : '';
    el.classList.add('chat');
    el.hidden = false;
    return;
  }
  el.classList.remove('chat');
  if (!st.term || st.mode === 'chat' || !t || t.dead || !t.title) return hide();
  const fg = await window.shell.ptyFg(s.id).catch(() => null);
  if (byId[st.active] !== s || !t.title) return;
  if (/^-?(zsh|bash|sh|fish)$/.test(fg || '')) return hide();
  const m = /^(?:(.+?) · )?claude agents$/.exec(t.title);
  el.innerHTML = m ? `<b>세션 목록</b>${m[1] ? `<small>${esc(m[1])}</small>` : ''}` : `<b>${esc(t.title)}</b>`;
  el.title = m ? 'claude agents' : t.title;
  el.hidden = false;
}
setInterval(drawTermSess, 2000); // claude를 끄고 셸로 돌아온 것은 제목이 안 바뀌므로

function showTerm() {
  const s = byId[st.active];
  Object.values(terms).forEach((t) => t.host.classList.remove('on'));
  Object.values(convs).forEach((c) => c.host.classList.remove('on'));
  drawTermSess();
  if (!s) { $('termProj').textContent = ''; $('termCwd').textContent = ''; return; }
  $('termProj').textContent = s.dir;
  $('termCwd').textContent = s.cwdLabel;
  $('termCwd').title = s.cwd;
  if (!st.term) return; // 숨겨져 있으면 pty를 미리 띄우지 않는다
  if (st.mode === 'chat') {
    $('termProj').classList.remove('dead');
    const c = chatFor(s);
    c.host.classList.add('on');
    if (c.atEnd !== false) c.list.scrollTop = c.list.scrollHeight; // 안 보이는 동안 맨 아래였으면(새로 그린 기록·이어 붙은 답 포함) 맨 아래로
    downSync(c);
    return;
  }
  const t = termFor(s);
  $('termProj').classList.toggle('dead', t.dead);
  t.host.classList.add('on');
  safeFit(t);
}

/* ---------- 채팅 모드 (실험) ---------- */

/* 터미널 대신 말풍선으로 Claude Code를 쓴다. 대화마다 화면(말풍선·입력창)과 claude 프로세스를 따로 둔다
   (2026-11-14 사용자 요청: 답하는 중에 다른 대화로 넘어가면 하던 일이 끊겼다. 전에는 시스템마다 화면·프로세스가 하나였다).
   시스템은 그중 지금 보는 대화 하나를 보인다(chats). 다른 대화로 넘어갈 때 작업 중인 대화는 뒤에서 계속 돌고(끝나면 프로세스만 내린다),
   쉬는 대화는 화면을 버린다(다시 열면 기록에서 되살린다) */
const convs = {}; // 대화 키('<시스템 id>~c<번호>', main의 프로세스 키) → 대화 화면 { id(시스템), key, host, list, input, sessionId, sending, … }
const chats = {}; // 시스템 id → 지금 보는 대화 화면
let convSeq = 0;
const convLive = (c) => !!(c && (c.sending || c.queue.length || bgRun(c))); // 서브 에이전트가 도는 동안도(백그라운드로 띄우면 차례가 끝나도 돈다)

function chatFor(s) {
  if (chats[s.id]) return chats[s.id];
  return (chats[s.id] = newConv(s, st.chats[s.id] || null));
}
function newConv(s, sid, o = {}) {
  const host = document.createElement('div');
  host.className = 'chost';
  host.innerHTML = `<div class="clist"><div class="cempty">이 폴더(<b>${esc(s.dir)}</b>)에서 Claude Code에게 말로 요청하세요.<br>
      이미지는 붙여넣거나 끌어다 놓고, <kbd>@</kbd> 로 파일, <kbd>/</kbd> 로 스킬을 고릅니다.<br>파일 수정은 자동으로 허용되고, 명령 실행처럼 권한이 필요한 작업은 여기서 물어봅니다.</div></div>
    <div class="cbox"><button type="button" class="cdown" aria-label="맨 아래로">${DOWN_SVG}</button><div class="cpop"></div><div class="cqueue"></div>
      <div class="cform"><div class="cattach"></div><div class="cinput"><div class="chl"></div><textarea rows="1" placeholder="무엇을 할까요?  ↵ 보내기 · esc 숨기기"></textarea></div><button type="button">보내기</button></div>
      <div class="cviewbar"><svg class="cvi" width="14" height="20" viewBox="0 0 20 30" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="2" width="15" height="26" rx="3.5"/><path d="M8 24h4"/></svg><span class="cvt"></span></div>
      <div class="cfoot"><button type="button" class="cfb" data-cf="perm"></button><span class="sp"></span><button type="button" class="cfb" data-cf="model"></button><button type="button" class="cctx" data-cf="ctx" hidden></button><div class="cupop" data-pop="ctx"></div></div></div>`;
  $('termBody').appendChild(host);
  const c = {
    id: s.id, key: o.key || `${s.id}~c${++convSeq}`, host, list: host.querySelector('.clist'), input: host.querySelector('textarea'), btn: host.querySelector('.cform > button'),
    pop: host.querySelector('.cpop'), strip: host.querySelector('.cattach'), hl: host.querySelector('.chl'), attach: [], popItems: [], popSel: 0,
    sessionId: sid || null, sending: false, cur: null, queue: [], qbox: host.querySelector('.cqueue'), ctx: null,
  };
  convs[c.key] = c;
  // 맨 아래로: 위로 올려 읽는 동안 입력창 위 가운데에 (2026-11-24 사용자 요청, Claude 앱처럼)
  c.down = host.querySelector('.cdown');
  c.list.addEventListener('scroll', () => {
    if (c.list.clientHeight) c.atEnd = c.list.scrollHeight - c.list.scrollTop - c.list.clientHeight < 40;
    downSync(c);
  }, { passive: true });
  c.down.addEventListener('click', () => c.list.scrollTo({ top: c.list.scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }));
  c.cut = o.cut || 0;
  c.reattach = o.cut || 0;
  if (c.sessionId) c.loaded = loadHistory(c).then(() => followConv(c));
  c.input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (c.popItems.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        c.popSel = (c.popSel + (e.key === 'ArrowDown' ? 1 : -1) + c.popItems.length) % c.popItems.length;
        drawPop(c);
        return e.preventDefault();
      }
      if (e.key === 'Enter' || e.key === 'Tab') { pickPop(c, c.popSel); return e.preventDefault(); }
      if (e.key === 'Escape') { closePop(c); return e.preventDefault(); }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); chatSend(c); }
    else if (e.key === 'ArrowUp' && !c.input.value && takeQueued(c, null, true)) e.preventDefault(); // Claude Code처럼 ↑로 대기 메시지 꺼내기
    else if (e.key === 'Escape') { e.preventDefault(); setTerm(false); }
  });
  c.input.addEventListener('input', () => { growInput(c); updatePop(c); if (c.attach.length) drawAttach(c); });
  c.input.addEventListener('scroll', () => { c.hl.scrollTop = c.input.scrollTop; });
  c.input.addEventListener('click', () => updatePop(c));
  c.input.addEventListener('blur', () => setTimeout(() => closePop(c), 120));
  c.input.addEventListener('paste', (e) => {
    const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    files.forEach((f) => addImage(c, f));
  });
  host.addEventListener('dragover', (e) => { e.preventDefault(); host.classList.add('drop'); });
  host.addEventListener('dragleave', (e) => { if (!host.contains(e.relatedTarget)) host.classList.remove('drop'); });
  host.addEventListener('drop', (e) => {
    e.preventDefault();
    host.classList.remove('drop');
    for (const f of e.dataTransfer.files) {
      if (f.type.startsWith('image/')) { addImage(c, f); continue; }
      // 이미지가 아닌 파일은 @경로로 넣는다 (폴더 안이면 상대 경로)
      let p = window.shell.pathForFile(f);
      if (p && p.startsWith(s.cwd + '/')) p = p.slice(s.cwd.length + 1);
      if (p) insertText(c, `@${p} `);
    }
    c.input.focus();
  });
  c.list.addEventListener('click', (e) => {
    const cp = e.target.closest('.cact button, .cpcopy');
    if (cp) {
      const msg = cp.closest('.cact')?.msg;
      const text = cp.classList.contains('cpcopy') ? cp.parentElement.querySelector('code').innerText : msg?.target ?? msg?.raw ?? msg?.innerText ?? '';
      window.shell.copy(text);
      cp.classList.add('done');
      cp.dataset.tip = '복사됨';
      if (cp.classList.contains('cpcopy')) cp.textContent = '복사됨';
      setTimeout(() => { cp.classList.remove('done'); cp.dataset.tip = '복사'; if (cp.classList.contains('cpcopy')) cp.textContent = '복사'; }, 1400);
      return;
    }
    const m = e.target.closest('[data-model]');
    if (m && !c.sending) { c.input.value = `/model ${m.dataset.model}`; chatSend(c); }
    const pic = e.target.closest('img.cpic, .cinl img, .cthumbs img');
    if (pic) openChatPic(pic);
    mdClick(e, chatBase(c));
  });
  // 경로가 틀린 그림은 같은 이름의 실제 파일을 한 번 찾아보고(그 대화에 나온 경로 → 시스템 폴더), 없으면 깨진 아이콘 대신 경로를 글로
  c.list.addEventListener('error', async (e) => {
    const pic = e.target;
    if (!pic.matches?.('img.cpic') || !/^file:/.test(pic.src)) return;
    const want = decodeURIComponent(new URL(pic.src).pathname);
    if (!pic.dataset.tried) {
      pic.dataset.tried = '1';
      const found = await window.shell.findImage(c.sessionId, chatBase(c), want).catch(() => null);
      if (found) { pic.src = 'file://' + found.split('/').map(encodeURIComponent).join('/'); pic.title = `${pic.alt} (${found})`; return; }
    }
    const t = document.createElement('span');
    t.className = 'cpicbad';
    t.textContent = '그림을 찾지 못했어요: ' + want;
    pic.replaceWith(t);
  }, true);
  c.pop.addEventListener('mousedown', (e) => {
    const it = e.target.closest('.cpi');
    if (it) { e.preventDefault(); pickPop(c, +it.dataset.i); }
  });
  c.btn.onclick = () => (c.sending ? chatStop(c) : chatSend(c));
  host.querySelector('.cfoot').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cf]');
    if (!b) return;
    if (b.dataset.cf === 'perm') permMenu(c);
    else if (b.dataset.cf === 'model') modelMenu(c);
    else if (b.dataset.cf === 'ctx') toggleCtx(c);
  });
  c.qbox.addEventListener('click', (e) => {
    const q = c.queue.find((x) => x.el.contains(e.target));
    if (e.target.closest('[data-now]')) sendNow(c);
    else if (e.target.closest('[data-del]')) takeQueued(c, q, false);
    else if (q && (e.target.closest('[data-edit]') || e.target.closest('.cmsg'))) takeQueued(c, q, true);
  });
  drawFoot(c);
  return c;
}

/* 채팅 대화 목록: 그 시스템의 최근 대화를 Claude Code 기록에서(맥 채팅·폰·터미널에서 시작한 것 모두, 2026-11-25 사용자와 정함.
   처음엔 채팅으로 만든 대화만이었는데, 폰에서 시작한 대화를 맥에서 찾을 수 없었다). chatSessions = 맥 채팅에서 연 대화(작업 로그의 '채팅' 이름표·이름),
   chatHidden = '목록에서 빼기'한 대화(그 뒤 다른 곳에서 이어 쓰면 다시 보인다) */
const sessionsOf = (id) => (st.chatSessions[id] ||= []);
// 대화 이름 바꾸기 (사용자 요청): 목록의 '이름'·헤더의 대화 이름을 누르면 그 자리에서 고친다. ↩ 저장 · esc 취소.
// Garden 목록에 저장하고 기록 파일에도 Claude Code /rename과 같은 줄을 붙인다(터미널 --resume 목록·작업 로그도 같은 이름)
function renameChat(id, sid, title, cur) {
  const e = sessionsOf(id).find((x) => x.id === sid), t = title.replace(/\s+/g, ' ').trim().slice(0, 100);
  if (!t || t === (e?.title ?? cur)) return null;
  if (e) { e.title = t; save(); }
  drawTermSess();
  return window.shell.chatRename(sid, t); // 맥 채팅에서 연 적 없는 대화(폰·터미널)도 기록에 적는다
}
function editName(host, cur, done) {
  const inp = document.createElement('input');
  inp.className = 'name-in';
  inp.value = cur;
  inp.spellcheck = false;
  host.replaceChildren(inp);
  inp.focus();
  inp.select();
  let fin = false;
  const end = (ok) => { if (fin) return; fin = true; done(ok ? inp.value : null); };
  inp.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); end(true); } else if (e.key === 'Escape') { e.preventDefault(); end(false); }
  });
  inp.addEventListener('blur', () => end(true));
  inp.addEventListener('mousedown', (e) => e.stopPropagation());
  inp.addEventListener('click', (e) => e.stopPropagation());
}
function touchSession(c, sid, title) {
  const list = sessionsOf(c.id);
  let e = list.find((x) => x.id === sid);
  if (!e) { e = { id: sid, title: '', at: Date.now() }; list.unshift(e); }
  if (title && !title.startsWith('/') && !e.title) { e.title = title.slice(0, 60); setTimeout(drawTermSess); } // /명령은 제목으로 쓰지 않는다
  e.at = Date.now();
  list.sort((x, y) => y.at - x.at);
  list.splice(50); // 오래된 것은 목록에서만 뺀다 (기록 파일은 그대로)
  if (chats[c.id] === c) st.chats[c.id] = sid; // 다시 열 때 이어 볼 대화 = 지금 보는 대화 (뒤에서 도는 대화는 아니다)
  save();
}

// 지난 대화를 말풍선으로 되살린다 (claude가 남긴 jsonl). 다음 메시지는 --resume으로 이어간다
async function loadHistory(c) {
  const sid = c.sessionId;
  const evs = await window.shell.chatHistory(sid).catch(() => false);
  if (c.sessionId !== sid) return;
  if (evs === false) { c.cut = 0; c.list.innerHTML = `<div class="cempty">지난 대화를 화면에 불러오지 못했어요. 보내면 이 대화에 이어서 보내져요.</div>`; return; } // 기록은 그대로다(빈 화면으로 두면 대화가 사라진 줄 안다)
  window.shell.chatSeen(c.key, sid);
  if (!evs) {
    // 기록이 지워진 대화(Claude Code는 기본 30일 지난 기록을 지운다): 목록에서 빼고 새 대화로
    st.chatSessions[c.id] = sessionsOf(c.id).filter((x) => x.id !== sid);
    c.sessionId = null;
    if (st.chats[c.id] === sid) delete st.chats[c.id];
    save();
    c.list.innerHTML = `<div class="cempty">지난 대화 기록이 만료되어 새 대화로 시작합니다.</div>`;
    return;
  }
  const m = evs.at(-1)?.role === 'model' && evs.pop();
  if (m && !c.model) c.model = m.model;
  const cx = evs.at(-1)?.role === 'ctx' && evs.pop();
  if (cx) c.ctx = cx.tokens;
  const tt = evs.at(-1)?.role === 'title' && evs.pop(); // 기록의 마지막 이름(터미널 /rename·Garden 이름 바꾸기)
  drawFoot(c);
  // 다시 붙은 대화(앱을 끈 동안 답하던 것): 이번 요청부터는 호스트가 다시 그려 주므로 기록은 그 앞까지만
  if (c.cut) {
    let k = c.cut, i = evs.length;
    while (k > 0 && --i >= 0) if (evs[i].role === 'user') k--;
    if (!k) evs.splice(i);
    c.cut = 0;
  }
  const e0 = sessionsOf(c.id).find((x) => x.id === sid);
  // 제목: 기록에 이름이 있으면 그것(어디서 바꾸든 터미널·채팅·작업 로그가 같은 이름, 2026-11-25 사용자 결정), 없으면 첫 요청
  const first = evs.find((e) => e.role === 'user' && e.text && !e.text.startsWith('/'));
  const want = tt ? tt.text.slice(0, 100) : first && (!e0 || !e0.title) ? first.text.slice(0, 60) : null;
  if (want && want !== e0?.title) {
    if (e0) e0.title = want; else sessionsOf(c.id).push({ id: sid, title: want, at: Date.now() });
    save();
    setTimeout(drawTermSess);
  }
  if (!evs.length) return;
  const frag = document.createDocumentFragment();
  const add = (cls, html) => { const el = document.createElement('div'); el.className = cls + ' old'; el.innerHTML = html; frag.appendChild(el); return el; };
  const tools = {};
  for (const e of evs) {
    if (e.role === 'user') {
      // [Image #N]이 글에 있으면 그 자리에, 없으면(예전 방식) 위에 모아서
      // 번호는 대화 전체에서 이어지므로, 이 메시지 안에서 나온 순서대로 이미지를 짝짓는다
      let k = 0;
      const html = userBubble(e.text, () => e.images[k++]);
      const rest = e.images.slice(k);
      const um = add('cmsg user', (rest.length ? `<div class="cthumbs">${rest.map((u) => `<img src="${u}">`).join('')}</div>` : '') + html);
      um.raw = e.text;
      actRow(um);
    }
    else if (e.role === 'ai') { const am = add('cmsg ai', md(e.text, chatBase(c))); am.raw = e.text; actRow(am); }
    else if (e.role === 'out') add('cmsg ai cout', cmdCard(e.text));
    else if (e.role === 'note') add('cnote', esc(e.text));
    else if (e.role === 'tool' && AGENT_TOOLS.includes(e.name)) { tools[e.id] = add('ctool cagent', agentHtml(e)); tools[e.id].dataset.tool = e.id; agentSet(c, e.id, { st: 'left' }, tools[e.id]); }
    else if (e.role === 'tool') tools[e.id] = add('ctool', `<details><summary>${toolLabel(e)}</summary><pre class="cin">${esc(JSON.stringify(e.input, null, 2).slice(0, 4000))}</pre></details>`);
    else if (e.role === 'result' && e.agent && tools[e.id]) agentSet(c, e.id, e.agent.bg ? { bg: true } : { ...e.agent, st: e.err ? 'fail' : e.agent.st, report: e.out }, tools[e.id]);
    else if (e.role === 'task' && tools[e.id]?.classList.contains('cagent')) agentSet(c, e.id, { st: e.st, report: e.report, tokens: e.tokens, tools: e.tools, ms: e.ms }, tools[e.id]);
    else if (e.role === 'result' && tools[e.id]) {
      tools[e.id].classList.toggle('err', e.err);
      tools[e.id].querySelector('details').insertAdjacentHTML('beforeend', `${e.out ? `<pre>${esc(e.out)}</pre>` : ''}${toolPics(e.images)}`);
    }
  }
  c.list.querySelector('.cempty')?.remove();
  c.list.prepend(frag);
  markLastAct(c);
  toEnd(c);
}

// 다른 대화로. sid가 있으면 그 대화(뒤에서 돌던 화면이 있으면 그것), 없으면 새 대화
function openSession(id, sid) {
  const s = byId[id], cur = chats[id];
  if (!s) return;
  if (sid && cur?.sessionId === sid) return closeChatMenu();
  // 아무것도 안 한 새 대화에서 또 새 대화: 그대로 쓴다
  if (!sid && cur && !cur.sessionId && !convLive(cur)) { cur.list.innerHTML = `<div class="cempty">새 대화를 시작합니다.</div>`; closeChatMenu(); return cur.input.focus(); }
  const next = (sid && Object.values(convs).find((x) => x.id === id && x.sessionId === sid)) || newConv(s, sid);
  if (!sid) next.list.innerHTML = `<div class="cempty">새 대화를 시작합니다.</div>`;
  showConv(next);
}
const chatReset = (id) => openSession(id, null);
// 그 대화를 시스템의 지금 대화로 보인다. 떠나는 대화가 작업 중이면 뒤에서 계속 돌고, 쉬는 중이면 화면을 버린다(쓰던 입력은 새 화면으로)
function showConv(next) {
  const id = next.id, cur = chats[id];
  if (cur && cur !== next) {
    if (!convLive(cur)) {
      if (!next.input.value && (cur.input.value.trim() || cur.attach.length)) {
        next.input.value = cur.input.value;
        next.attach = cur.attach;
        cur.attach = [];
        growInput(next);
        drawAttach(next);
      }
      dropConv(cur);
    }
  }
  chats[id] = next;
  next.doneUnseen = false;
  if (unseen[id]) {
    unseen[id] = unseen[id].filter((x) => x.key !== next.key);
    if (!unseen[id].length) delete unseen[id];
    renderSide();
  }
  if (next.sessionId) st.chats[id] = next.sessionId; else delete st.chats[id];
  save();
  showTerm();
  closeChatMenu();
  next.input.focus();
}
// 대화 화면을 버린다 (프로세스도 내린다). 대화 기록은 남아 다시 열면 되살린다
function dropConv(c) {
  window.shell.chatStop(c.key);
  typing.forEach((el) => { if (el.chat === c) typing.delete(el); });
  c.host.remove();
  delete convs[c.key];
  if (chats[c.id] === c) delete chats[c.id];
}
const convOf = (id, sid) => Object.values(convs).find((x) => x.id === id && x.sessionId === sid);
// 섬·목록에서 그 대화로 (다른 시스템이면 그 시스템을 열고 채팅으로)
function goConv(key) {
  const c = convs[key];
  if (!c) return;
  if (st.active !== c.id) activate(c.id);
  setMode('chat');
  if (chats[c.id] !== c) showConv(c);
}
// 대화 목록의 ×: 목록에서만 빼기, 또는 기록 파일까지 휴지통으로 (사용자 요청 '완전히 지우기')
async function deleteSession(id, sid, title) {
  const pick = await popMenu([
    { type: 'header', label: title || '대화' },
    { id: 'list', label: '목록에서 빼기', desc: '기록 파일은 남아요 · 터미널에서 ID로 열 수 있어요', icon: 'x' },
    { id: 'trash', label: '완전히 지우기', desc: '기록 파일을 휴지통으로 (되살리려면 휴지통에서)', icon: 'trash', danger: true },
  ]);
  if (!pick) return;
  const v = convOf(id, sid);
  if (convLive(v)) return toast('작업 중인 대화예요 · 끝난 뒤에 다시 해 주세요');
  if (pick === 'trash') {
    const tc = await window.shell.ptyClaude(id).catch(() => null);
    if (tc?.sessionId === sid) return toast('터미널에서 열려 있는 대화예요 · 터미널의 Claude를 끈 뒤 지워 주세요');
    if (v) window.shell.chatStop(v.key);
    if (!(await window.shell.chatTrash(sid))) toast('기록 파일을 찾지 못했어요 · 목록에서만 뺐어요');
    else toast('대화 기록을 휴지통으로 옮겼어요');
  }
  st.chatSessions[id] = sessionsOf(id).filter((x) => x.id !== sid);
  (st.chatHidden[id] ||= {})[sid] = Date.now();
  save();
  if (v && chats[id] === v) chatReset(id);
  else { if (v) dropConv(v); openChatMenu(); }
}

/* 대화 옮기기: 한 대화는 터미널과 채팅 중 한쪽에서만 열리게 (사용자 결정. 양쪽에서 이어 쓰면 대화가 갈라진다)
   터미널의 claude는 ~/.claude/sessions/<pid>.json으로 세션 ID·작업 중 여부를 안다. 쉬는 중이면 자동으로 끈다(⌃C 두 번) */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isShell = (fg) => /^-?(zsh|bash|sh|fish)$/.test(fg || '');
async function moveSession() {
  if (st.mode === 'chat') return moveToTerm();
  const id = st.active, info = await window.shell.ptyClaude(id);
  if (!info) { toast('터미널에 켜진 Claude가 없어요 · 채팅으로만 바꿉니다'); return setMode('chat'); }
  if (info.status === 'busy') return toast('Claude가 작업 중이에요 · 끝난 뒤 옮길 수 있어요');
  if (info.job && !info.sessionId) return toast('이 대화를 맡은 백그라운드 세션이 끝났어요 · 대화 목록에서 열어 주세요');
  if (info.job && info.status !== 'idle') return toast('Claude가 답을 기다리고 있어요 · 터미널에서 답한 뒤 옮길 수 있어요');
  if (!(await window.shell.ptyExitClaude(id, info.pid))) return toast('터미널의 Claude를 끄지 못했어요');
  // 백그라운드로 보낸 대화: 창을 꺼도 백그라운드 세션이 대화를 들고 있어 그것도 멈춘다(대화는 남는다)
  if (info.job && !(await window.shell.claudeStopJob(id, info.job))) return toast(`백그라운드 세션을 멈추지 못했어요 · 터미널에서 <b>claude stop ${esc(info.job)}</b>`);
  const has = (await window.shell.chatExists([info.sessionId])).length > 0;
  setMode('chat');
  if (!has) return toast('터미널 Claude를 껐어요 · 나눈 대화가 없어 새 대화로 시작합니다');
  openSession(id, info.sessionId);
  chatAdd(chats[id], 'cnote', '터미널에서 하던 대화를 옮겨 왔어요');
}
async function moveToTerm() {
  const id = st.active, c = chats[id], sid = c?.sessionId;
  if (!sid) { toast('채팅에 옮길 대화가 없어요 · 터미널로만 바꿉니다'); return setMode('term'); }
  if (c.sending) return toast('답변이 끝난 뒤 옮길 수 있어요');
  if (bgRun(c)) return toast('에이전트가 일을 끝낸 뒤 옮길 수 있어요');
  if (!(await window.shell.chatFreePhone(sid))) return toast(`${esc(c.follow?.by || '폰')}에서 진행 중이에요 · 끝난 뒤 옮길 수 있어요`);
  window.shell.chatStop(c.key);
  setMode('term');
  for (let i = 0; i < 40 && !(await window.shell.ptyFg(id)); i++) await sleep(100); // 처음 여는 터미널이면 셸이 뜰 때까지
  const info = await window.shell.ptyClaude(id);
  if (info?.sessionId === sid) return toast('이미 터미널에서 열려 있어요');
  if (info) {
    if (info.status === 'busy') return toast('터미널의 다른 Claude가 작업 중이에요 · 끝난 뒤 다시 눌러 주세요');
    if (!(await window.shell.ptyExitClaude(id, info.pid))) return toast('터미널의 Claude를 끄지 못했어요');
  }
  const fg = await window.shell.ptyFg(id);
  if (!isShell(fg)) return toast(`터미널에서 ${esc(fg || '다른 프로그램')}이(가) 실행 중이에요`);
  ptyWrite(id, `claude --resume ${sid}\r`);
  chatAdd(c, 'cnote', '이 대화를 터미널로 옮겼어요 · 다시 여기서 이어가려면 <b>채팅으로 옮기기</b>');
  focusTerm();
}

function relTime(t) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return '방금';
  if (m < 60) return `${m}분 전`;
  if (m < 1440) return `${Math.round(m / 60)}시간 전`;
  return `${Math.round(m / 1440)}일 전`;
}
// 삭제가 7일 이내로 다가온 대화에만 남은 날짜를 표시한다 (이어서 대화하면 다시 늘어난다)
const expiry = (f) => (f && f.left <= 7 ? `<span class="x" title="마지막 대화 후 보관 기간이 지나면 Claude Code가 기록을 지웁니다. 이어서 대화하면 다시 늘어납니다">${f.left ? `${f.left}일 후 삭제` : '곧 삭제'}</span>` : '');
// 일하는 대화(지금 보는 대화도)·뒤에서 끝나고 아직 안 본 대화 표시.
// 지금 보는 대화에도 '작업 중'을 단다(2026-11-30 사용자 결정: 두 대화가 함께 도는데 목록엔 하나만 작업 중으로 보여 하나만 도는 줄 알았다)
function convTag(c, sid) {
  const v = convOf(c.id, sid);
  if (!v) return '';
  const here = v === c;
  if (convLive(v)) return v.list.querySelector('.cperm .cbtns') ? '<span class="run wait" title="허락·확인을 기다려요">기다림</span>' : `<span class="run" title="${here ? '지금 보는 대화가 일하는 중이에요' : '다른 대화를 보는 동안에도 계속 일해요'}">작업 중</span>`;
  return !here && v.doneUnseen ? '<span class="fin">끝남</span>' : '';
}
// 맥 밖에서 하는 중인 대화 표시: 폰이 가진 claude가 작업 중이면(열면 따라 보기만), 터미널에 열려 있으면(채팅에서 보내려면 옮기기)
function whereTag(r) {
  if (r?.phone?.busy) return `<span class="run" title="${esc(r.phone.by)}에서 진행 중이에요 · 열면 따라 봐요">${esc(r.phone.by)}에서 작업 중</span>`;
  if (r?.term) return '<span class="src" title="터미널에서 열려 있어요 · 채팅에서 이어 쓰려면 터미널 머리의 \'채팅으로 옮기기\'">터미널</span>';
  return '';
}
async function openChatMenu() {
  const menu = $('chatMenu'), id = st.active, c = chats[id];
  if (!c) return;
  const mine = sessionsOf(id), hid = (st.chatHidden[id] ||= {});
  const rows = await window.shell.chatList(id, mine.map((x) => x.id)).catch(() => null);
  if (!rows) return toast('대화 목록을 읽지 못했어요'); // 못 읽었을 때 맥 목록을 지우지 않게
  const info = new Map(rows.map((x) => [x.id, x]));
  // 기록 파일이 지워진 대화는 맥 목록에서도 뺀다 (지금 대화는 첫 답 전이라 파일이 아직 없을 수 있어 남긴다)
  let kept = mine.filter((x) => info.has(x.id) || x.id === c.sessionId), changed = kept.length !== mine.length;
  // 기록에 이름이 있으면 그것으로(터미널·폰에서 바꾼 이름도)
  for (const x of kept) { const r = info.get(x.id); if (r?.named && r.title.slice(0, 100) !== x.title) { x.title = r.title.slice(0, 100); changed = true; } }
  for (const [sid, at] of Object.entries(hid)) if (Date.now() - at > 90 * 86400000) { delete hid[sid]; changed = true; } // 기록은 그 전에 지워진다
  if (changed) { st.chatSessions[id] = kept; save(); drawTermSess(); }
  const titleOf = (sid) => kept.find((x) => x.id === sid)?.title || info.get(sid)?.title || '';
  const list = rows.filter((r) => r.id === c.sessionId || (!(hid[r.id] >= r.mtime) && (r.title || convOf(id, r.id))));
  if (c.sessionId && !info.has(c.sessionId)) list.unshift({ id: c.sessionId, mtime: Date.now() }); // 첫 답 전(기록 파일이 아직 없다)
  menu.innerHTML = `<div class="cmi new" data-act="new">＋ 새 대화</div>` + (list.length
    ? list.map((r) => `<div class="cmi ${r.id === c.sessionId ? 'on' : ''}" data-sid="${r.id}" data-title="${esc(titleOf(r.id))}">
        <span class="t">${esc(titleOf(r.id) || '(제목 없음)')}</span>${convTag(c, r.id) || whereTag(r)}${expiry(r)}<span class="d">${relTime(r.mtime)}</span>
        <button data-act="name" title="이름 바꾸기">이름</button><button data-act="copy" title="세션 ID 복사 (터미널에서 claude --resume <ID>)">ID</button><button data-act="del" title="목록에서 빼기 · 완전히 지우기">×</button></div>`).join('')
    : `<div class="cmi empty">아직 이 시스템에서 나눈 대화가 없어요</div>`);
  menu.classList.add('on');
}
function closeChatMenu() { $('chatMenu').classList.remove('on'); }

function growInput(c) {
  c.input.style.height = 'auto';
  c.input.style.height = Math.min(c.input.scrollHeight, 160) + 'px';
  paintInput(c);
}
// 입력창의 /명령·@파일 자리에 배경을 깐다. 글자는 textarea가 그대로 그려서 한글 조합에 영향이 없다
function paintInput(c) {
  const v = c.input.value;
  c.hl.innerHTML = esc(v)
    .replace(/^(\/[\w:-]+)/, '<mark class="tcmd">$1</mark>')
    .replace(/(^|\s)(@[^\s<]+)/g, '$1<mark class="tfile">$2</mark>')
    .replace(/\[Image #\d+\]/g, '<mark class="timg">$&</mark>') + '\n';
  c.hl.scrollTop = c.input.scrollTop;
}
function insertText(c, text) {
  const i = c.input, a = i.selectionStart, b = i.selectionEnd;
  i.value = i.value.slice(0, a) + text + i.value.slice(b);
  i.selectionStart = i.selectionEnd = a + text.length;
  growInput(c);
}

/* 이미지 첨부: 긴 변 1568px 이하로 줄여 base64로 보낸다. 사진 같은 PNG는 그대로면 장당 3~5MB라
   1.6MB(base64)를 넘으면 JPEG로(폰과 같은 규칙: 화면 캡처는 PNG로 남아 글자가 또렷하다. 2026-12-22 사진 세 장 메시지가 Claude에 닿지 않았다) */
async function addImage(c, file) {
  try {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(1, 1568 / Math.max(img.naturalWidth, img.naturalHeight));
    const cv = document.createElement('canvas');
    cv.width = Math.round(img.naturalWidth * k);
    cv.height = Math.round(img.naturalHeight * k);
    const g = cv.getContext('2d');
    g.drawImage(img, 0, 0, cv.width, cv.height);
    let type = file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
    let dataUrl = cv.toDataURL(type, 0.9);
    if (type === 'image/png' && dataUrl.length > 1.6e6) { // JPEG는 투명이 없어 흰 바탕
      g.globalCompositeOperation = 'destination-over';
      g.fillStyle = '#fff';
      g.fillRect(0, 0, cv.width, cv.height);
      type = 'image/jpeg';
      dataUrl = cv.toDataURL(type, 0.85);
    }
    URL.revokeObjectURL(url);
    // Claude Code처럼 커서 자리에 [Image #N]을 넣어 글 사이에서 가리킬 수 있게 한다
    const n = (c.imgSeq = (c.imgSeq || 0) + 1);
    c.attach.push({ n, media_type: type, data: dataUrl.split(',')[1], url: dataUrl });
    const before = c.input.value.slice(0, c.input.selectionStart);
    insertText(c, `${before && !/\s$/.test(before) ? ' ' : ''}[Image #${n}] `);
    drawAttach(c);
  } catch {
    toast('이미지를 읽지 못했어요');
  }
}
const imgToken = (n) => `[Image #${n}]`;
// 글에서 표시를 지우면 그 이미지도 빠진다
function drawAttach(c) {
  c.attach = c.attach.filter((a) => c.input.value.includes(imgToken(a.n)));
  c.strip.innerHTML = c.attach.map((a) => `<span class="cimg"><img src="${a.url}"><i>#${a.n}</i><button data-n="${a.n}" title="빼기 (글 속 표시도 지운다)"><svg viewBox="0 0 8 8"><path d="M1 1l6 6M7 1L1 7"/></svg></button></span>`).join('');
  c.strip.classList.toggle('on', c.attach.length > 0);
  c.strip.querySelectorAll('.cimg img').forEach((im) => { im.onclick = () => openChatPic(im); });
  c.strip.querySelectorAll('button').forEach((b) => {
    b.onclick = () => {
      c.input.value = c.input.value.replace(new RegExp(`\\s?\\[Image #${b.dataset.n}\\]\\s?`), ' ').replace(/^ /, '');
      growInput(c);
      drawAttach(c);
      c.input.focus();
    };
  });
}
// 글과 이미지를 쓴 순서대로: "이거 [Image #1] 처럼" → [글 "이거 [Image #1]", 이미지1, 글 " 처럼"]
function chatContent(text, imgs) {
  const byN = new Map(imgs.map((a) => [String(a.n), a]));
  const out = [];
  let buf = '';
  for (const part of text.split(/(\[Image #\d+\])/)) {
    const a = byN.get((part.match(/^\[Image #(\d+)\]$/) || [])[1]);
    buf += part;
    if (!a) continue;
    if (buf.trim()) out.push({ type: 'text', text: buf });
    out.push({ type: 'image', source: { type: 'base64', media_type: a.media_type, data: a.data } });
    buf = '';
  }
  if (buf.trim()) out.push({ type: 'text', text: buf });
  return out.some((b) => b.type === 'image') ? out : text;
}
// 채팅 속 그림을 누르면 미리보기 창으로(2026-12-21 사용자 요청): 파일 그림은 그 파일,
// 보낸 사진·도구 결과는 data: 주소라 main이 임시 파일로 써서 연다
function openChatPic(img) {
  if (/^file:/.test(img.src)) window.shell.openLink(img.src);
  else if (/^data:image\//.test(img.src)) window.shell.openPic(img.src, img.parentElement?.querySelector('i')?.textContent);
}
// 말풍선: [Image #N] 자리에 그 이미지를 작게
function userBubble(text, imgUrl) {
  return esc(text).replace(/\[Image #(\d+)\]/g, (m, n) => {
    const u = imgUrl(n); // 순서대로 짝짓는 쪽도 있으니 한 번만 부른다
    return u ? `<span class="cinl"><img src="${u}"><i>#${n}</i></span>` : m;
  });
}

/* @파일 · /명령 자동완성 */
// 터미널 화면이 있어야 하는 명령. 채팅에서 보내면 터미널로 안내한다
const TERMINAL_ONLY = new Set(['login', 'logout', 'resume', 'continue', 'permissions', 'theme', 'vim', 'terminal-setup', 'ide', 'exit', 'quit', 'help',
  'status', 'statusline', 'hooks', 'memory', 'bug', 'feedback', 'add-dir', 'release-notes', 'upgrade', 'privacy-settings', 'install-github-app', 'rewind', 'export', 'cost']);
// 채팅에서도 되는 기본 명령 (headless에서 결과가 바로 온다)
const BUILTIN_CMDS = [
  { name: 'usage', desc: '구독 사용량' },
  { name: 'context', desc: '지금 대화가 차지한 컨텍스트' },
  { name: 'compact', desc: '지금까지 대화를 요약해 공간 확보' },
  { name: 'clear', desc: '새 대화로 비우기' },
  { name: 'model', desc: '모델 보기 · 바꾸기 (예: /model sonnet)' },
];
const cmdCache = (() => { try { return JSON.parse(localStorage.getItem('chat-cmds') || 'null') || { names: [], terminal: [] }; } catch { return { names: [], terminal: [] }; } })();
const isTerminalOnly = (name) => cmdCache.terminal.includes(name) || (TERMINAL_ONLY.has(name) && !cmdCache.names.includes(name));

async function updatePop(c) {
  const before = c.input.value.slice(0, c.input.selectionStart);
  const at = before.match(/(?:^|\s)@([^\s@]*)$/);
  const slash = before.match(/^\/([\w:-]*)$/);
  if (at) {
    if (!c.files || Date.now() - c.filesAt > 30000) { c.files = await window.shell.chatFiles(c.id); c.filesAt = Date.now(); }
    const q = at[1].toLowerCase();
    const base = (p) => p.replace(/\/$/, '').split('/').pop().toLowerCase();
    const items = c.files
      .map((p) => ({ p, r: !q ? 2 : base(p).startsWith(q) ? 0 : p.toLowerCase().includes(q) ? 1 : -1 }))
      .filter((x) => x.r >= 0)
      .sort((x, y) => x.r - y.r || x.p.length - y.p.length)
      .slice(0, 8);
    openPop(c, 'file', at[1].length, items.map((x) => ({ value: x.p, label: x.p })));
  } else if (slash) {
    if (!c.cmds) c.cmds = await window.shell.chatCommands(c.id);
    const q = slash[1].toLowerCase();
    const all = [...BUILTIN_CMDS, ...c.cmds.filter((x) => !BUILTIN_CMDS.some((b) => b.name === x.name))];
    for (const n of cmdCache.names) if (!all.some((x) => x.name === n) && !isTerminalOnly(n)) all.push({ name: n, desc: '' });
    const items = all.filter((x) => x.name.toLowerCase().includes(q))
      .sort((x, y) => (x.name.toLowerCase().startsWith(q) ? 0 : 1) - (y.name.toLowerCase().startsWith(q) ? 0 : 1))
      .slice(0, 8);
    openPop(c, 'cmd', slash[1].length, items.map((x) => ({ value: x.name, label: '/' + x.name, desc: x.desc })));
  } else closePop(c);
}
function openPop(c, kind, qlen, items) {
  c.popKind = kind;
  c.popQlen = qlen;
  c.popItems = items;
  c.popSel = 0;
  if (!items.length) return closePop(c);
  drawPop(c);
  c.pop.classList.add('on');
}
function drawPop(c) {
  c.pop.innerHTML = c.popItems.map((x, i) => `<div class="cpi ${i === c.popSel ? 'sel' : ''}" data-i="${i}"><b>${esc(x.label)}</b>${x.desc ? `<span>${esc(x.desc)}</span>` : ''}</div>`).join('');
  c.pop.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}
function closePop(c) { c.popItems = []; c.pop.classList.remove('on'); }
function pickPop(c, i) {
  const x = c.popItems[i];
  if (!x) return;
  const pos = c.input.selectionStart;
  c.input.selectionStart = pos - c.popQlen;
  // 폴더를 고르면 이어서 그 안을 고를 수 있게 공백을 붙이지 않는다
  insertText(c, x.value + (x.value.endsWith('/') ? '' : ' '));
  closePop(c);
  if (x.value.endsWith('/')) updatePop(c);
  c.input.focus();
}

function chatAdd(c, cls, html) {
  c.list.querySelector('.cempty')?.remove();
  const el = document.createElement('div');
  el.className = cls;
  el.innerHTML = html;
  const atBottom = nearEnd(c, 40);
  c.list.appendChild(el);
  if (atBottom) toEnd(c);
  return el;
}
function chatScroll(c) {
  if (nearEnd(c, 120)) toEnd(c);
  else downSync(c); // 올려 읽는 동안 아래에 글이 늘면 '맨 아래로'를 띄운다
}
/* 보이지 않는 동안(채팅 칸이 닫혀 있거나 뒤에서 도는 대화)에는 스크롤을 잴 수도 옮길 수도 없다.
   마지막으로 맨 아래였는지(c.atEnd)를 기억해 두고 보이는 순간 맞춘다(showTerm). 2026-11-25 사용자 피드백:
   답하는 중에 앱을 끄고 다시 켜면 이어 붙은 대화가 맨 위부터 보였다(켤 때 채팅 칸이 닫힌 채로 기록을 그렸다) */
const nearEnd = (c, px) => (c.list.clientHeight ? c.list.scrollHeight - c.list.scrollTop - c.list.clientHeight < px : c.atEnd !== false);
function toEnd(c) {
  c.list.scrollTop = c.list.scrollHeight;
  if (!c.list.clientHeight) c.atEnd = true;
}
const DOWN_SVG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v10M3.5 8.5 8 13l4.5-4.5"/></svg>';
const downSync = (c) => c.down?.classList.toggle('on', c.list.scrollHeight - c.list.scrollTop - c.list.clientHeight > 240);

// 말풍선 아래 동작 줄 (Claude 앱처럼): 복사. 말풍선 밖 바로 아래 한 줄이라 클릭이 가려지지 않는다
// 마우스를 올린 말풍선의 줄만 보이고, 마지막 답의 줄은 늘 보인다
const COPY_SVG = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.8"/><path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/></svg>';
function actRow(msg) {
  const row = document.createElement('div');
  row.className = `cact ${msg.classList.contains('user') ? 'user' : 'ai'}`;
  row.innerHTML = `<button type="button" data-tip="복사" aria-label="복사">${COPY_SVG}</button>`;
  row.msg = msg;
  msg.after(row);
  return row;
}
function markLastAct(c) {
  c.list.querySelectorAll('.cact.last').forEach((r) => r.classList.remove('last'));
  const rows = c.list.querySelectorAll('.cact.ai');
  rows[rows.length - 1]?.classList.add('last');
}
function setSending(c, v) {
  c.sending = v;
  c.busySince = v ? c.busySince || Date.now() : null;
  c.btn.textContent = v ? '중지' : '보내기';
  c.btn.classList.toggle('stop', v);
  c.input.placeholder = v ? '진행 중에도 보낼 수 있어요  ↵ 보내기 · esc 숨기기' : '무엇을 할까요?  ↵ 보내기 · esc 숨기기';
  c.list.querySelector('.cthink')?.remove();
  if (v) chatAdd(c, 'cthink', '<span></span><span></span><span></span>');
  else markLastAct(c);
}

async function chatSend(x) {
  const c = x?.key ? x : chats[x], id = c?.id, text = c?.input.value.trim();
  if (!text || c.syncing) return;
  if (!c.follow && !c.sending && c.sessionId) await followConv(c); // 보내기 직전에도: 폰의 차례가 진행 중이면 기다림으로(놓친 알림이 있어도)
  if (c.follow?.busy) return toast(`<b>${esc(c.follow.by)}</b>에서 진행 중이에요 · 끝나면 이어서 쓸 수 있어요`);
  if (c.sending) return chatQueue(c, text);
  // 같은 대화를 터미널 등에서 이어갔으면 최신 기록을 다시 불러온 뒤 보낸다 (예전 기억으로 이어 쓰면 대화가 갈라진다)
  if (c.sessionId) {
    c.syncing = true;
    // 이 대화가 지금 터미널에 열려 있으면 보내지 않는다 (한 대화는 한쪽에서만)
    const tc = await window.shell.ptyClaude(id).catch(() => null);
    if (tc?.sessionId === c.sessionId) {
      c.syncing = false;
      chatAdd(c, 'cnote warn', '이 대화는 지금 터미널에서 열려 있어요. 헤더의 <b>채팅으로 옮기기</b>로 가져온 뒤 이어가세요');
      return;
    }
    const stale = await window.shell.chatStale(c.key, c.sessionId).catch(() => false);
    if (stale) {
      c.list.innerHTML = '';
      await loadHistory(c);
      chatAdd(c, 'cnote', '다른 곳(터미널 등)에서 이어진 대화를 불러왔어요');
    }
    c.syncing = false;
    if (!convs[c.key]) return; // 확인하는 동안 다른 대화로 넘어가 이 화면을 버렸다
  }
  const cmd = text.match(/^\/([\w:-]+)/);
  if (cmd && isTerminalOnly(cmd[1])) {
    chatAdd(c, 'cnote warn', `<b>/${esc(cmd[1])}</b> 은 터미널 화면이 필요한 명령이에요. 헤더에서 <b>터미널</b>로 바꿔 실행해 주세요`);
    return;
  }
  const imgs = c.attach.filter((a) => text.includes(imgToken(a.n)));
  c.lastAsk = text.replace(/\[Image #\d+\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80); // 현황·작업 기록의 '하는 일'
  c.attach = [];
  c.input.value = '';
  growInput(c);
  drawAttach(c);
  closePop(c);
  const um = chatAdd(c, 'cmsg user', userBubble(text, (n) => imgs.find((a) => String(a.n) === n)?.url));
  um.raw = text;
  actRow(um);
  c.list.scrollTop = c.list.scrollHeight;
  setSending(c, true);
  const content = chatContent(text, imgs);
  if (c.sessionId) touchSession(c, c.sessionId, text || '이미지');
  else c.pendingTitle = text || '이미지';
  c.follow = null; // 폰의 차례가 끝나 쉬는 중이었으면 main이 그것을 끄고 맥 쪽에서 잇는다
  window.shell.chatSend(c.key, content, c.sessionId, chatOpts(id));
  deliverArm(c, { content, text, imgs, um });
}
/* 보낸 메시지가 Claude에 닿았는지(2026-12-17 사용자 피드백: 사진 둘을 넣은 메시지가 말풍선으로만 남았다. Claude 기록에도,
   Claude Code가 받은 그림을 두는 폴더에도 없었고, 생각 중 표시만 돌아 중지하자 Claude는 받은 적이 없다고 답했다. 어디서 끊겼는지는 남은 것이 없어 못 찾았다).
   claude는 메시지를 받으면 바로 무엇이든 내보낸다(622MB 기록을 이어 열어도 0.4초. 시작 훅 소식은 받기 전에도 나와 onChatEvent에서 뺀다).
   2026-12-22 원인: 사진 여러 장이 든 줄이 8MB를 넘어 채팅 호스트가 끊었다(main이 이제 나눠 쓴다). 30초 동안 아무것도 없으면
   그 claude를 내리고 새로 띄워 한 번 더 보내고, 그래도 없으면 메시지를 입력창에 돌려놓는다 */
const DELIVER_MS = 30000;
function deliverArm(c, d) {
  clearTimeout(c.deliver?.timer);
  c.deliver = d;
  d.timer = setTimeout(() => deliverMiss(c), DELIVER_MS);
}
function deliverOk(c) {
  if (!c.deliver) return;
  clearTimeout(c.deliver.timer);
  c.deliver = null;
}
function deliverMiss(c) {
  const d = c.deliver;
  if (!d || convs[c.key] !== c || !c.sending) return deliverOk(c);
  window.shell.chatStop(c.key);
  if (!d.retried) {
    d.retried = true;
    chatAdd(c, 'cnote', 'Claude가 메시지를 받지 않아 새로 띄워 다시 보냈어요');
    const think = c.list.querySelector('.cthink');
    if (think) c.list.append(think);
    window.shell.chatSend(c.key, d.content, c.sessionId, chatOpts(c.id));
    return deliverArm(c, d);
  }
  deliverOk(c);
  endPerms(c);
  c.cur = null;
  setSending(c, false);
  if (d.um?.nextElementSibling?.classList.contains('cact')) d.um.nextElementSibling.remove(); // 닿지 않은 말풍선은 거둔다(기록에도 없다)
  d.um?.remove();
  c.input.value = [d.text, c.input.value].filter(Boolean).join('\n');
  c.attach.push(...d.imgs);
  drawAttach(c);
  growInput(c);
  chatAdd(c, 'cnote warn', 'Claude에 전달되지 않았어요 · 메시지를 입력창에 돌려놨어요. 다시 보내 주세요');
  unqueue(c);
}
function chatStop(x) {
  const c = x?.key ? x : chats[x];
  if (!c) return;
  deliverOk(c);
  window.shell.chatStop(c.key);
  endPerms(c);
  c.cur = null;
  setSending(c, false);
  chatAdd(c, 'cnote', '중지했습니다. 이어서 말하면 같은 대화로 계속합니다');
  unqueue(c);
}
// 끈 claude에는 허용·거부를 답할 수 없다
function endPerms(c) {
  c.list.querySelectorAll('.cperm .cbtns').forEach((b) => { b.outerHTML = '<div class="cdesc">대화가 끝나 답할 수 없습니다</div>'; });
}

/* 답하는 중에 보내기 (Claude Code의 대기 메시지): claude에 써 두면 다음 틈(도구 실행이 끝난 직후 등)에 지금 작업으로 끼어든다.
   한 번 쓴 것은 되돌릴 수 없으므로 Garden이 들고 있다가 도구 실행이 끝날 때(답이 끝나면 그때) 넘긴다. 넘기기 전에는 고치기(입력창으로 꺼내기)·
   취소가 된다(Claude Code의 ↑로 대기 메시지 꺼내기와 같다, 사용자 요청). 입력창이 비었을 때 ↑ = 넘기지 않은 것을 모두 꺼낸다.
   전달되면 --replay-user-messages로 다시 오므로 그때 '대기 중'을 풀고 대화 흐름의 그 자리에 말풍선을 놓는다.
   '바로 보내기' = 지금 작업을 멈추고(프로세스를 내리고) 대기 메시지를 --resume으로 곧장 보낸다 */
const contentText = (ct) => (typeof ct === 'string' ? ct : (ct || []).filter((b) => b.type === 'text').map((b) => b.text).join(''));
function chatQueue(c, text) {
  if (text.startsWith('/')) return toast('/명령은 답이 끝난 뒤에 보낼 수 있어요');
  const imgs = c.attach.filter((a) => text.includes(imgToken(a.n)));
  c.attach = [];
  c.input.value = '';
  growInput(c);
  drawAttach(c);
  closePop(c);
  const content = chatContent(text, imgs);
  const el = document.createElement('div');
  el.className = 'cq';
  el.innerHTML = `<div class="cmsg user">${userBubble(text, (n) => imgs.find((a) => String(a.n) === n)?.url)}</div>
    <div class="cqs"><span>대기 중 · 다음 틈에 전달돼요</span><button type="button" data-edit>고치기</button><button type="button" data-del>취소</button><button type="button" data-now>바로 보내기</button></div>`;
  c.qbox.append(el);
  c.queue.push({ el, text, imgs, content, key: contentText(content), sent: false });
}
// 틈(도구 실행이 끝남·답이 끝남)에 아직 넘기지 않은 대기 메시지를 claude에 넘긴다. 넘긴 것은 고치거나 취소할 수 없다
function flushQueue(c) {
  for (const q of c.queue) {
    if (q.sent) continue;
    q.sent = true;
    q.el.classList.add('sent');
    q.el.querySelector('.cqs span').textContent = '전달하는 중 · 다음 틈에 끼어들어요';
    q.el.querySelectorAll('[data-edit], [data-del]').forEach((b) => b.remove());
    window.shell.chatSend(c.key, q.content, c.sessionId, chatOpts(c.id));
  }
}
// 넘기지 않은 대기 메시지를 입력창으로 꺼낸다(edit) 또는 버린다. q가 없으면 넘기지 않은 것 모두
function takeQueued(c, q, edit) {
  const items = c.queue.filter((x) => !x.sent && (!q || x === q));
  if (!items.length) return false;
  c.queue = c.queue.filter((x) => !items.includes(x));
  items.forEach((x) => x.el.remove());
  if (edit) {
    c.input.value = [...items.map((x) => x.text), c.input.value].filter(Boolean).join('\n');
    c.attach.push(...items.flatMap((x) => x.imgs));
    drawAttach(c);
    growInput(c);
    c.input.focus();
    c.input.setSelectionRange(c.input.value.length, c.input.value.length);
  }
  return true;
}
// 전달된 대기 메시지를 대화 흐름의 지금 자리에 놓는다
function placeQueued(c, q) {
  q.el.remove();
  const um = chatAdd(c, 'cmsg user', userBubble(q.text, (n) => q.imgs.find((a) => String(a.n) === n)?.url));
  um.raw = q.text;
  actRow(um);
  c.cur = null; // 이어지는 답은 새 말풍선으로
  const think = c.list.querySelector('.cthink');
  if (think) c.list.append(think);
  c.list.scrollTop = c.list.scrollHeight;
}
function sendNow(c) {
  const items = c.queue.splice(0);
  if (!items.length) return;
  window.shell.chatStop(c.key);
  endPerms(c);
  typing.forEach((el) => { if (el.chat === c) { el.innerHTML = md(el.target, chatBase(c)); typing.delete(el); } });
  c.cur = null;
  chatAdd(c, 'cnote', '하던 작업을 멈추고 바로 보냈어요');
  items.forEach((q) => placeQueued(c, q));
  // 여러 개면 하나로 합쳐 보낸다 (프로세스를 새로 띄우므로 한 번에 한 메시지)
  const content = items.length === 1 ? items[0].content
    : items.every((q) => typeof q.content === 'string') ? items.map((q) => q.content).join('\n\n')
    : items.flatMap((q, i) => [...(i ? [{ type: 'text', text: '\n\n' }] : []), ...(typeof q.content === 'string' ? [{ type: 'text', text: q.content }] : q.content)]);
  setSending(c, true);
  window.shell.chatSend(c.key, content, c.sessionId, chatOpts(c.id));
}
// 중지·종료로 전달되지 못한 대기 메시지는 입력창에 돌려놓는다
function unqueue(c) {
  const items = c.queue.splice(0);
  if (!items.length) return;
  items.forEach((q) => q.el.remove());
  c.input.value = [...items.map((q) => q.text), c.input.value].filter(Boolean).join('\n');
  c.attach.push(...items.flatMap((q) => q.imgs));
  drawAttach(c);
  growInput(c);
  chatAdd(c, 'cnote', '전달되지 못한 메시지는 입력창에 돌려놨어요');
}
function dropQueue(c) {
  c.queue.splice(0).forEach((q) => q.el.remove());
}

/* 컨텍스트: 마지막 답 때 컨텍스트에 든 토큰 / 자동 요약 창(Claude Code `/context`의 분모)
   Claude Code 2.1.334부터(차례로 적용, 이 맥은 2.1.336 = 2026-12-05부터) 자동 요약은 모델의 전체 크기가 아니라 모델마다 정한 자동 요약 창(auto. Opus 5.5는 1M인데 400k) 근처에서 한다.
   전체 크기(result의 modelUsage.contextWindow)로 나누면 36%에서 저절로 요약하는 것처럼 보였다(2026-12-10 사용자 피드백).
   창은 그 시스템 폴더에서 대화 없이 /context를 돌려 읽는다(모델 호출 없음, 약 3초). 시스템·모델마다 Garden을 켤 때마다 한 번, 그 뒤 12시간마다 읽고 구성 카드를 열 때도 새로 읽는다. 모르면 전체 크기 */
const ctxBoot = Date.now(); // 이번 실행에서 배운 창만 믿는다: /autocompact로 바꾼 뒤 다시 시작하면 맞게
const ctxWin = (() => { try { return JSON.parse(localStorage.getItem('ctx-win') || '{}'); } catch { return {}; } })(); // 모델 → 전체 크기
const ctxAuto = (() => { try { return JSON.parse(localStorage.getItem('ctx-auto') || '{}'); } catch { return {}; } })(); // '시스템|모델' → { win, at }
const ctxAsked = {};
const bareModel = (m) => m.replace(/\[.*\]$/, '');
const autoWinOf = (c) => c.model && ctxAuto[`${c.id}|${bareModel(c.model)}`]?.win;
const ctxWinOf = (c) => c.model && (autoWinOf(c) || ctxWin[c.model] || ctxWin[bareModel(c.model)]);
// /context 결과에서 창을 배워 둔다. 해석한 결과를 돌려준다
function learnCtxAuto(c, text) {
  const d = text && parseContext(text), m = text?.match(/\*\*Model:\*\*\s*(\S+)/);
  if (d && m && tokNum(d.win) > 0) {
    ctxAuto[`${c.id}|${bareModel(m[1])}`] = { win: tokNum(d.win), at: Date.now() };
    try { localStorage.setItem('ctx-auto', JSON.stringify(ctxAuto)); } catch {}
  }
  return d;
}
function probeCtxAuto(c) {
  const k = `${c.id}|${bareModel(c.model)}`, day = 12 * 3600e3, a = ctxAuto[k];
  // 컨텍스트가 기억한 창보다 크면 그사이 /autocompact로 창을 올린 것: 12시간을 기다리지 않고 다시 읽는다(10분에 한 번까지)
  const over = a && c.ctx > a.win;
  if ((!over && a?.at > ctxBoot && Date.now() - a.at < day) || Date.now() - (ctxAsked[k] || 0) < (over ? 600e3 : day)) return;
  ctxAsked[k] = Date.now(); // 대화 모델과 기본 모델이 달라 못 배워도 12시간은 다시 묻지 않는다
  window.shell.chatContext(c.id, null, chatOpts(c.id).model).then((text) => { if (learnCtxAuto(c, text)) drawCtx(c); });
}
const kTok = (n) => (n >= 1e6 ? +(n / 1e6).toFixed(1) + 'M' : Math.round(n / 1000) + 'k');
function drawCtx(c) {
  const b = c.host.querySelector('[data-cf="ctx"]');
  if (c.ctx && c.model) probeCtxAuto(c);
  const win = ctxWinOf(c);
  b.hidden = !(c.ctx && win);
  if (b.hidden) return;
  const pct = Math.min(100, Math.max(1, Math.round((c.ctx / win) * 100)));
  b.textContent = pct + '%';
  b.classList.toggle('warn', pct >= 70 && pct < 90);
  b.classList.toggle('danger', pct >= 90);
  b.dataset.tip = `컨텍스트 ${kTok(c.ctx)} / ${kTok(win)} 토큰${autoWinOf(c) ? ' (자동 요약 기준)' : ''}`;
}
// 누르면 /context처럼 무엇이 컨텍스트를 차지하는지. 대화와 따로 읽어 오고(chat:context), 같은 상태면 다시 읽지 않는다
const CTX_CAT = {
  'System prompt': ['시스템 프롬프트', '#8e8e93'], 'System tools': ['기본 도구', '#5b8def'], 'MCP tools': ['MCP 도구', '#2fa4a9'],
  'MCP server instructions': ['MCP 안내', '#7cc4c0'], 'Custom agents': ['에이전트', '#d46a9f'], 'Memory files': ['메모리 파일', '#e0953a'],
  'Skills': ['스킬', '#9a6ad6'], 'Messages': ['대화', '#4caf6e'],
};
const tokNum = (t) => parseFloat(t) * ({ k: 1e3, m: 1e6 }[t.slice(-1).toLowerCase()] || 1);
function parseContext(text) {
  const tot = text.match(/\*\*Tokens:\*\*\s*([\d.]+[km]?)\s*\/\s*([\d.]+[km]?)\s*\((\d+)%\)/i);
  if (!tot) return null;
  const rows = [...text.matchAll(/^\| ([^|\n]+?) \| ([\d.]+[km]?) \| ([\d.]+)% \|$/gm)]
    .filter((r) => !/deferred/i.test(r[1])).map((r) => ({ name: r[1], tok: r[2], n: tokNum(r[2]), pct: +r[3] }));
  const up = (t) => t.replace(/m$/, 'M');
  return { used: up(tot[1]), win: up(tot[2]), pct: +tot[3], rows };
}
function drawCtxPop(c) {
  const p = c.host.querySelector('.cupop[data-pop="ctx"]'), d = c.ctxInfo?.data;
  const head = d ? `<b>${d.pct}%</b> · ${esc(d.used)} / ${esc(d.win)} 토큰` : c.ctx ? `${esc(c.host.querySelector('[data-cf="ctx"]').textContent)} · ${kTok(c.ctx)} / ${kTok(ctxWinOf(c))} 토큰` : '';
  let body;
  if (!d) body = `<div class="cuempty">${c.ctxInfo?.loading ? '구성을 읽는 중…' : '구성을 읽지 못했어요'}</div>`;
  else {
    const free = d.rows.find((r) => r.name === 'Free space'), buf = d.rows.find((r) => r.name === 'Autocompact buffer');
    const used = d.rows.filter((r) => r !== free && r !== buf && r.n > 0).sort((a, b) => b.n - a.n); // 많이 쓴 것부터(막대도 같은 순서)
    const color = (r) => (CTX_CAT[r.name] || [0, '#a0a0a8'])[1];
    body = `<div class="ccbar">${used.map((r) => `<i style="flex:${r.pct};background:${color(r)}"></i>`).join('')}${free ? `<s style="flex:${free.pct}"></s>` : ''}${buf ? `<u style="flex:${buf.pct}"></u>` : ''}</div>
      ${used.map((r) => `<div class="ccrow"><i style="background:${color(r)}"></i><span>${esc((CTX_CAT[r.name] || [r.name])[0])}</span><b>${esc(r.tok)}</b><em>${r.pct}%</em></div>`).join('')}
      ${free ? `<div class="ccrow"><i class="free"></i><span>남은 공간</span><b>${esc(free.tok)}</b><em>${free.pct}%</em></div>` : ''}
      ${buf ? `<div class="ccrow"><i class="buf"></i><span>자동 요약 여유분</span><b>${esc(buf.tok)}</b><em>${buf.pct}%</em></div>` : ''}
      ${free && buf ? `<div class="cufoot ccnote">남은 공간이 다 차면 Claude가 지난 대화를 자동으로 요약해요</div>` : ''}`;
  }
  p.innerHTML = `<div class="cuhead"><span>컨텍스트</span><span class="cur">${head}${d && c.ctxInfo.loading ? ' · 새로 읽는 중…' : ''}</span></div>${body}`;
}
async function loadCtxInfo(c) {
  const key = `${c.sessionId}:${c.ctx}`;
  if (!c.sessionId || c.ctxInfo?.loading || (c.ctxInfo?.key === key && c.ctxInfo.data)) return;
  c.ctxInfo = { ...c.ctxInfo, key, loading: true };
  drawCtxPop(c);
  const text = await window.shell.chatContext(c.id, c.sessionId, chatOpts(c.id).model);
  const data = learnCtxAuto(c, text); // 자동 요약 창도 이 대화 그대로의 값으로 새로
  c.ctxInfo = { key, loading: false, data: data || (c.ctxInfo.key === key ? null : c.ctxInfo.data) };
  if (!data) c.ctxInfo.key = null; // 실패하면 다음에 열 때 다시
  drawCtx(c);
  drawCtxPop(c);
}
function toggleCtx(c) {
  const p = c.host.querySelector('.cupop[data-pop="ctx"]');
  if (p.classList.toggle('on')) {
    drawCtxPop(c);
    loadCtxInfo(c);
    const close = (e) => {
      if (e.target.closest?.('.cupop[data-pop="ctx"], .cctx')) return;
      p.classList.remove('on');
      document.removeEventListener('mousedown', close, true);
    };
    setTimeout(() => document.addEventListener('mousedown', close, true));
  }
}

// 답변을 받은 대로 한꺼번에 찍지 않고 프레임마다 조금씩 드러낸다. 밀린 글자가 많으면 빨리
const typing = new Set();
function typeInto(c, el, text) {
  el.target = text;
  el.shown = reduceMotion.matches ? text.length : el.shown || 0;
  el.chat = c;
  typing.add(el);
  if (typing.size === 1) requestAnimationFrame(typeTick);
}
function typeTick() {
  for (const el of typing) {
    const left = el.target.length - el.shown;
    if (left > 0) el.shown += Math.max(2, Math.ceil(left / 12));
    const done = el.shown >= el.target.length;
    el.innerHTML = md(el.target.slice(0, el.shown), chatBase(el.chat), done);
    chatScroll(el.chat);
    if (done) typing.delete(el);
  }
  if (typing.size) requestAnimationFrame(typeTick);
}

// 답 속 그림 ![설명](경로): 상대 경로는 그 시스템 폴더 기준, ~는 홈. 누르면 미리보기 창
function imgSrc(src, base = '') {
  src = src.trim().replace(/^<(.*)>$/, '$1').replace(/\s+"[^"]*"$/, '');
  if (/^(https?|file|data):/i.test(src)) return src;
  try { src = decodeURIComponent(src); } catch {}
  if (src.startsWith('~/')) src = (base.match(/^\/Users\/[^/]+/) || [''])[0] + src.slice(1);
  else if (!src.startsWith('/')) src = base + '/' + src;
  return 'file://' + src.split('/').map(encodeURIComponent).join('/');
}
const chatBase = (c) => byId[c.id]?.cwd || '';
/* 답 마크다운: marked(GFM, 한 줄 바꿈도 줄바꿈) + highlight.js (전엔 직접 짠 간이 처리기라 링크·번호 목록·인용·제목 단계가 안 됐다)
   - 답 속 HTML은 글자 그대로 보인다. 대화에 섞인 웹 내용이 앱 화면에 코드로 들어오면 안 된다(렌더러는 터미널 등 강한 IPC를 쥐고 있다)
   - 링크는 href 대신 data-href로 두고 누를 때 연다(내 파일 = 미리보기 창, 바깥 웹 = 기본 브라우저, 그 밖의 주소는 열지 않음)
   - 파일 경로처럼 보이는 `코드`는 눌러서 연다(미리보기 되는 파일은 미리보기 창, 나머지는 Finder)
   - 코드 색칠은 다 받은 뒤에만(흘려 받는 동안 프레임마다 다시 그리므로) */
let mdBase = '', mdHl = true;
const FILE_EXT = /\.(md|mdx|txt|js|mjs|cjs|ts|tsx|jsx|py|json|jsonl|html?|css|scss|svg|png|jpe?g|gif|webp|pdf|sh|zsh|ya?ml|toml|ini|java|kt|swift|c|cc|cpp|h|hpp|go|rs|rb|php|sql|csv|tsv|xlsx?|docx?|pptx?|log)$/i;
function looksPath(t) {
  if (t.length > 300 || /[\n(){}<>=;,`'"|*$]/.test(t) || /^[a-z]+:\/\//i.test(t)) return false;
  const p = t.replace(/:\d+(-\d+)?$/, '');
  if (/^(~|\.{1,2})\//.test(p) || /^\/[^/\s]+\/./.test(p)) return true; // ~/… ./… /a/b (/usage 같은 명령은 아님)
  return !/\s/.test(p) && FILE_EXT.test(p);                              // src/main.js, README.md
}
const mdOut = new marked.Marked({ gfm: true, breaks: true });
mdOut.use({
  renderer: {
    html: ({ text }) => esc(text),
    code({ text, lang }) {
      const l = (lang || '').trim().split(/\s/)[0];
      let body = esc(text);
      if (mdHl && window.hljs) {
        try { body = l && hljs.getLanguage(l) ? hljs.highlight(text, { language: l }).value : text.length < 3000 ? hljs.highlightAuto(text).value : body; } catch {}
      }
      return `<pre><button class="cpcopy" type="button">복사</button><code class="hljs">${body}</code></pre>`;
    },
    codespan: ({ text }) => (looksPath(text) ? `<code class="cfile" data-path="${esc(text)}" data-tip="열기">${esc(text)}</code>` : `<code>${esc(text)}</code>`),
    link({ href, title, tokens }) {
      return `<a class="clink" data-href="${esc(href || '')}" title="${esc(title || href || '')}">${this.parser.parseInline(tokens)}</a>`;
    },
    image: ({ href, text }) => `<img class="cpic" src="${esc(imgSrc(href || '', mdBase))}" alt="${esc(text || '')}" title="${esc(text || '')}">`,
  },
});
function md(text, base = '', hl = true) {
  mdBase = base;
  mdHl = hl;
  try { return `<div class="md">${mdOut.parse(String(text || ''))}</div>`; } catch { return `<div class="md">${esc(text)}</div>`; }
}
// 답 속 링크·파일 경로 누르기
function mdClick(e, base) {
  const a = e.target.closest('a.clink');
  if (a) {
    e.preventDefault();
    const h = a.dataset.href;
    if (/^https?:/i.test(h)) return window.shell.openLink(h, e.metaKey); // 미리보기 창, ⌘클릭 = 기본 브라우저
    if (/^[a-z][\w+.-]*:/i.test(h) && !/^file:/i.test(h)) return; // javascript: 등은 열지 않는다
    return openPathIn(h.replace(/^file:\/\//i, ''), base, e.metaKey);
  }
  const f = e.target.closest('code.cfile');
  if (f && !window.getSelection()?.toString()) openPathIn(f.dataset.path, base, e.metaKey);
}
async function openPathIn(p, base, finder) {
  try { p = decodeURIComponent(p); } catch {}
  const r = await window.shell.openFile(p, base, finder).catch(() => null);
  if (!r) toast(`파일을 찾지 못했어요: <b>${esc(p)}</b>`);
}

/* 기본 명령 결과: Claude Code가 영어 고정 문구로 주므로 읽어서 한국어 상태 카드로. 원문은 접어 둔다 */
const MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
function koReset(s) {
  const m = s.match(/(\w{3}) (\d+) at (\d+)(?::(\d+))?\s*(am|pm)/i);
  if (!m || !MONTHS[m[1]]) return s;
  let h = +m[3] % 12 + (m[5].toLowerCase() === 'pm' ? 12 : 0);
  return `${MONTHS[m[1]]}월 ${m[2]}일 ${String(h).padStart(2, '0')}:${m[4] || '00'}`;
}
const bar = (label, pct, note) => `<div class="cbar"><span class="l">${esc(label)}</span><span class="b"><i style="width:${Math.min(100, +pct)}%"></i></span><span class="v">${pct}%</span><span class="r">${esc(note || '')}</span></div>`;
const rawBox = (text, label = '원문 보기') => `<details class="craw"><summary>${label}</summary><div>${md(text)}</div></details>`;
function cmdCard(text) {
  const usage = [...text.matchAll(USAGE_RE)];
  if (usage.length) {
    const label = (k, sub) => (k === 'session' ? '5시간 한도' : sub === 'all models' ? '주간 한도' : `주간 · ${sub || ''}`);
    return `<div class="ctitle">사용량</div>${usage.map((r) => bar(label(r[1], r[2]), r[3], r[4] ? koReset(r[4]) + ' 초기화' : '')).join('')}${rawBox(text)}`;
  }
  const ctx = text.match(/\*\*Tokens:\*\*\s*([\d.]+[km]?)\s*\/\s*([\d.]+[km]?)\s*\((\d+)%\)/i);
  if (ctx) return `<div class="ctitle">컨텍스트</div>${bar('지금 대화', ctx[3], `${ctx[1]} / ${ctx[2]} 토큰`)}${rawBox(text, '항목별 보기')}`;
  const model = text.match(/^Current model:\s*`?([^`\n]+)`?/m);
  if (model) {
    const avail = ((text.match(/Available:\s*([^\n]+)/) || [])[1] || '').replace(/\.\s*$/, '').split(/,\s*/).filter((x) => x && !/[\[\s]/.test(x));
    return `<div class="ctitle">모델</div><div>지금 <b>${esc(model[1])}</b></div>${avail.length ? `<div class="cchips">${avail.map((m) => `<button data-model="${esc(m)}">${esc(m)}</button>`).join('')}</div>` : ''}`;
  }
  const set = text.match(/^Set model to\s+(.+)$/m);
  if (set) return `<div>모델을 <b>${esc(set[1].replace(/[`*]/g, ''))}</b>(으)로 바꿨습니다</div>`;
  return md(text);
}

// 도구 결과 속 그림(Read로 연 png 등)
const toolPics = (urls) => (urls?.length ? `<div class="cthumbs">${urls.map((u) => `<img class="cpic" src="${u}">`).join('')}</div>` : '');
/* ---------- 서브 에이전트 카드(원격 접속 6-2b 마무리, 2026-11-25) ----------
   Agent·Task 도구 줄 대신 '무엇을 맡겼고 어디까지 했는지'(사용자 피드백: 터미널에서는 서브 에이전트가 보이는데 채팅에서는 돌아가는지조차 몰랐다).
   접힌 카드: 설명·종류·경과 시간 / 지금 하는 일·도구 수·토큰. 펼치면 맡긴 일·한 일·결과. 여럿이 돌면 카드도 여럿.
   소식은 system task_started → task_progress → task_notification(chat-core 주석). 서브 에이전트 안의 말·도구 줄은 대화에 섞지 않는다.
   상태는 대화마다 c.tasks(도구 id → 상태). 백그라운드로 띄운 것은 차례가 끝나도 돈다: 그동안 대화는 작업 중(convLive, 섬) */
const AGENT_TOOLS = ['Agent', 'Task'];
// 함수 선언(끌어올림): convLive가 파일 앞쪽에서 부른다
function tasksOf(c) { return (c.tasks ||= new Map()); }
function bgRun(c) { return !!c && [...tasksOf(c).values()].some((t) => t.st === 'run'); }
function agentSince(c) { return Math.min(Date.now(), ...[...tasksOf(c).values()].filter((t) => t.st === 'run').map((t) => t.since || Date.now())); }
const taskSt = (s) => (s === 'completed' ? 'done' : s === 'failed' ? 'fail' : s === 'killed' || s === 'stopped' || s === 'cancelled' ? 'stop' : 'done');
// 끝남 소식의 보고: 2.1.33x 뒤로는 summary가 '따로 보냈다'는 안내이고 보고는 handback_report에 온다(chat-core noteReport와 같다)
const noteReport = (o) => o.handback_report?.text || (/report was delivered to you as a message/.test(o.summary || '') ? '' : o.summary || '');
// 사람이 친 글이 아닌 사용자 차례(서브 에이전트 보고·작업 알림 등, chat-core harnessTurn과 같다): 말풍선으로 그리지 않는다
const harnessTurn = (o) => !!o?.isSynthetic || (!!o?.origin?.kind && o.origin.kind !== 'human');
const tookMs = (ms) => { const x = Math.max(1, Math.round(ms / 1000)); return x < 60 ? `${x}초` : x < 3600 ? `${Math.floor(x / 60)}분 ${x % 60}초` : `${Math.floor(x / 3600)}시간 ${Math.floor((x % 3600) / 60)}분`; };
function agentHtml(b) {
  const i = b.input || {}, kind = i.subagent_type && i.subagent_type !== 'general-purpose' ? `<span class="cak">${esc(i.subagent_type)}</span>` : '';
  return `<details><summary><span class="cah"><i class="cai"></i><span class="cat"><b>에이전트</b> ${esc(String(i.description || '맡긴 일').replace(/\s+/g, ' ').slice(0, 160))}</span>${kind}<time></time></span><span class="cas"></span></summary>
    <div class="cab">${i.prompt ? `<div class="cal">맡긴 일</div><pre>${esc(String(i.prompt).slice(0, 4000))}</pre>` : ''}<div class="cal" data-k="steps" hidden>한 일</div><ol data-k="steps" hidden></ol><div class="cal" data-k="rep" hidden>결과</div><div class="crep" data-k="rep" hidden></div></div></details>`;
}
// 상태를 바꾸고 카드를 다시 그린다. el: 기록에서 되살리는 중이라 아직 화면에 없는 카드
function agentSet(c, id, patch, el) {
  const T = tasksOf(c);
  el ||= c.list.querySelector(`.cagent[data-tool="${CSS.escape(id)}"]`);
  let t = T.get(id);
  if (!t) { if (!el) return null; T.set(id, (t = { st: 'left', steps: [] })); }
  if (el) t.el = el;
  if (patch.step && patch.step !== t.steps.at(-1)) { t.steps.push(String(patch.step).slice(0, 200)); if (t.steps.length > 40) t.steps.shift(); }
  const newRep = !!patch.report && patch.report !== t.report;
  for (const [k, v] of Object.entries(patch)) if (v != null && k !== 'step') t[k] = v;
  if (patch.step) t.step = patch.step;
  if (t.st !== 'run') t.step = null;
  if (!t.el) return t;
  const e = t.el;
  e.classList.remove('run', 'done', 'fail', 'stop');
  if (t.st !== 'left') e.classList.add(t.st);
  const tm = e.querySelector('time');
  if (t.st === 'run') { tm.dataset.since = t.since || Date.now(); tm.textContent = clock(+tm.dataset.since); }
  else { delete tm.dataset.since; tm.textContent = t.ms ? tookMs(t.ms) : ''; }
  const bits = [t.st === 'run' ? t.step || (t.bg ? '백그라운드에서 일하는 중' : '일하는 중') : t.st === 'left' ? (t.bg ? '백그라운드로 맡김' : '맡김') : { done: '끝남', fail: '실패', stop: '멈춤' }[t.st]];
  if (t.tools) bits.push(`도구 ${t.tools}번`);
  if (t.tokens) bits.push(`${kTok(t.tokens)} 토큰`);
  e.querySelector('.cas').textContent = bits.join(' · ');
  if (t.steps.length) {
    e.querySelectorAll('[data-k="steps"]').forEach((x) => { x.hidden = false; });
    e.querySelector('ol[data-k="steps"]').innerHTML = t.steps.map((x) => `<li>${esc(x)}</li>`).join('');
  }
  if (newRep) {
    e.querySelectorAll('[data-k="rep"]').forEach((x) => { x.hidden = false; });
    e.querySelector('.crep').innerHTML = md(t.report, chatBase(c));
  }
  return t;
}
setInterval(() => document.querySelectorAll('.cagent time[data-since]').forEach((t) => { t.textContent = clock(+t.dataset.since); }), 1000);
// 서브 에이전트 소식(system task_*). 돌던 대화가 뒤에 있고 다 끝났으면: Claude가 스스로 다음 차례를 시작할 틈을 두고 프로세스를 내린다
function agentEvent(c, o) {
  const id = o.tool_use_id, u = o.usage || {};
  if (!id) return;
  if (o.subtype !== 'task_notification' && !o.subagent_type) return; // 백그라운드로 띄운 셸 등은 카드가 아니다
  const run = { st: 'run', tools: u.tool_uses, tokens: u.total_tokens, since: u.duration_ms ? Date.now() - u.duration_ms : null };
  // 멈춘 서브 에이전트를 SendMessage로 이어서 시킴: 소식이 그 도구 id로 오므로 도구 줄을 에이전트 카드로 바꾼다(기록은 chat-core가 같은 모양으로)
  const line = o.subtype === 'task_started' && c.list.querySelector(`.ctool[data-tool="${CSS.escape(id)}"]:not(.cagent)`);
  if (line) { line.className = 'ctool cagent'; line.innerHTML = agentHtml({ input: { description: `${o.description || '맡긴 일'} · 이어서`, subagent_type: o.subagent_type, prompt: o.prompt } }); }
  if (o.subtype === 'task_started') agentSet(c, id, { ...run, bg: !!o.is_backgrounded, since: tasksOf(c).get(id)?.since || Date.now() });
  else if (o.subtype === 'task_progress') agentSet(c, id, { ...run, step: o.description });
  else if (o.subtype === 'task_notification') {
    agentSet(c, id, { st: taskSt(o.status), report: noteReport(o), tools: u.tool_uses, tokens: u.total_tokens, ms: u.duration_ms });
    setTimeout(() => { if (convs[c.key] === c && !convLive(c) && chats[c.id] !== c) window.shell.chatStop(c.key); }, 15000);
  }
}

function toolLabel(t) {
  const i = t.input || {};
  const arg = i.command || i.file_path || i.pattern || i.url || i.query || i.description || '';
  return `<b>${esc(t.name)}</b> ${esc(String(arg).split('\n')[0].slice(0, 160))}`;
}

function onChatEvent(key, o) {
  const c = convs[key];
  if (!c) return;
  // claude가 살아서 받고 있다. 새로 띄운 claude는 메시지를 받기 전에도 시작 훅·명령 목록·제목 소식을 내보내고
  // 쉬는 claude도 명령 목록 소식을 낸다: 그것만으로는 닿은 것으로 보지 않는다(2026-12-22: 닿지 않은 사진 메시지를 닿은 것으로 봐 감시가 꺼졌다)
  if (!(o.type === 'system' && (o.hook_event === 'SessionStart' || o.subtype === 'commands_changed' || o.subtype === 'session_title_changed'))) deliverOk(c);
  const id = c.id;
  if (id !== st.active) markBusy(id);
  if (o.isReplay) {
    if (harnessTurn(o)) return; // 서브 에이전트 보고·작업 알림: 보고는 task_notification으로 카드에 붙는다(2026-11-27 사용자 피드백: 내 말풍선으로 보였다)
    // 답하는 중에 보낸 메시지가 전달됐다 (그 밖의 다시 보내기는 /compact 뒤 지난 메시지 등이라 무시)
    const i = o.type === 'user' ? c.queue.findIndex((q) => q.key === contentText(o.message?.content)) : -1;
    if (i >= 0) placeQueued(c, c.queue.splice(i, 1)[0]);
    // 다시 붙은 대화: 앱을 끄기 전에 보낸 이번 요청의 메시지를 말풍선으로 (기록은 그 앞까지만 되살렸다)
    // 폰이 쓰는 대화를 따라 보는 중(6-2b): 폰에서 보낸 메시지도 말풍선으로, 그때부터 '폰에서 답하는 중'
    else if (o.type === 'user' && (c.reattach > 0 || c.follow) && !(o.message?.content || []).some?.((b) => b.type === 'tool_result')) {
      if (c.reattach > 0) c.reattach--;
      else if (!c.follow.busy) { c.follow.busy = true; setSending(c, true); drawFollow(c); }
      const ct = o.message?.content, text = contentText(ct);
      const imgs = Array.isArray(ct) ? ct.filter((b) => b.type === 'image' && b.source?.data).map((b) => `data:${b.source.media_type};base64,${b.source.data}`) : [];
      let k = 0;
      const um = chatAdd(c, 'cmsg user', userBubble(text, () => imgs[k++]));
      um.raw = text;
      actRow(um);
      const think = c.list.querySelector('.cthink');
      if (think) c.list.append(think);
    }
    return;
  }
  if (o.parent_tool_use_id && (o.type === 'assistant' || o.type === 'user')) return; // 서브 에이전트 안의 말·도구: 카드가 task_progress로 보인다
  if (o.type === 'system' && /^task_(started|progress|notification)$/.test(o.subtype || '')) return agentEvent(c, o);
  // 보내지 않았는데 일이 이어짐(Claude Code가 백그라운드 작업 알림으로 스스로 다음 차례를 시작함, 따라 보는 폰의 차례 등): 작업 중으로
  // (2026-11-25 사용자 피드백: 진행 중인데 생각 중 표시·중지 버튼이 없었다)
  if (!c.sending && (o.type === 'delta' || (o.type === 'assistant' && o.message?.model !== '<synthetic>' && !o.parent_tool_use_id))) {
    if (c.follow) c.follow.busy = true;
    setSending(c, true);
    setView(c);
  }
  if (o.type === 'system' && o.subtype === 'init') {
    // --resume으로 이어도 id가 바뀌면 목록의 같은 대화를 새 id로 옮긴다
    const e = c.sessionId && c.sessionId !== o.session_id && !c.resetPending && sessionsOf(id).find((x) => x.id === c.sessionId);
    if (e) e.id = o.session_id;
    c.resetPending = false;
    c.sessionId = o.session_id;
    if (o.model) { c.model = o.model; learnModel(o.model); drawFoot(c); }
    touchSession(c, o.session_id, c.pendingTitle);
    c.pendingTitle = null;
    // 다음부터는 첫 메시지 전에도 / 목록에 보이도록 기억해 둔다
    cmdCache.names = o.slash_commands || cmdCache.names;
    cmdCache.terminal = o.terminal_slash_commands || cmdCache.terminal;
    try { localStorage.setItem('chat-cmds', JSON.stringify(cmdCache)); } catch {}
  } else if (o.type === 'delta') {
    if (!c.cur) {
      c.cur = chatAdd(c, 'cmsg ai', '');
      actRow(c.cur);
      c.cur.raw = '';
      const think = c.list.querySelector('.cthink');
      if (think) c.list.append(think); // 생각 중 표시는 항상 맨 아래
    }
    c.cur.raw += o.text;
    typeInto(c, c.cur, c.cur.raw);
  } else if (o.type === 'system' && o.subtype === 'status') {
    // 자동 요약 동안 Claude Code는 진행(요약 글자 수)을 담아 'compacting'을 여러 번 보낸다(2.1.33x) → 안내는 하나만(전엔 줄마다 쌓였다)
    if (o.status === 'compacting' && !c.compactNote?.isConnected) c.compactNote = chatAdd(c, 'cnote', '대화를 요약하는 중…');
  } else if (o.type === 'system' && o.subtype === 'compact_boundary') {
    const m = o.compact_metadata || {};
    const k = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : n);
    const text = `대화를 요약했습니다${m.pre_tokens ? ` (${k(m.pre_tokens)} → ${k(m.post_tokens)} 토큰)` : ''}`;
    if (m.post_tokens) { c.ctx = m.post_tokens; drawCtx(c); }
    if (c.compactNote?.isConnected) c.compactNote.textContent = text; else chatAdd(c, 'cnote', text);
    c.compactNote = null;
    c.afterCompact = true;
  } else if (o.type === 'conversation_reset') {
    // /clear: 지금 대화는 목록에 남기고 화면만 새로
    c.resetPending = true;
    c.cur = null;
    c.ctx = null;
    drawCtx(c);
    c.list.innerHTML = `<div class="cnote">새 대화로 비웠습니다 · 지난 대화는 <b>대화 목록</b>에 있어요</div>`;
    setSending(c, true);
  } else if (o.type === 'assistant' && o.message?.model === '<synthetic>') {
    // /usage 같은 기본 명령의 결과 (모델 답이 아님)
    // /compact 직후 지난 명령 결과를 다시 흘려보내는 것은 건너뛴다
    const text = (o.message.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    if (text && !c.afterCompact) chatAdd(c, 'cmsg ai cout', cmdCard(text));
    const think = c.list.querySelector('.cthink');
    if (think) c.list.append(think);
    chatScroll(c);
  } else if (o.type === 'assistant') {
    const u = o.message?.usage;
    if (u && !o.parent_tool_use_id) { c.ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0); drawCtx(c); }
    for (const b of o.message?.content || []) {
      if (b.type === 'text') {
        if (!c.cur) { c.cur = chatAdd(c, 'cmsg ai', ''); actRow(c.cur); }
        typeInto(c, c.cur, b.text);
        c.cur = null;
      } else if (b.type === 'tool_use' && AGENT_TOOLS.includes(b.name)) {
        c.cur = null;
        if (c.list.querySelector(`.cagent[data-tool="${CSS.escape(b.id)}"]`)) continue; // 기록에서 되살린 카드(다시 붙음)
        const el = chatAdd(c, 'ctool cagent', agentHtml(b));
        el.dataset.tool = b.id;
        agentSet(c, b.id, { st: 'run', since: Date.now() }, el);
      } else if (b.type === 'tool_use') {
        c.cur = null;
        const el = chatAdd(c, 'ctool', `<details><summary>${toolLabel(b)}</summary><pre class="cin">${esc(JSON.stringify(b.input, null, 2).slice(0, 4000))}</pre></details>`);
        el.dataset.tool = b.id;
      }
    }
    const think = c.list.querySelector('.cthink');
    if (think) c.list.append(think);
    chatScroll(c);
  } else if (o.type === 'user') {
    if (Array.isArray(o.message?.content) && o.message.content.some((b) => b.type === 'tool_result')) flushQueue(c);
    const out = typeof o.message?.content === 'string' && o.message.content.match(/^<local-command-stdout>([\s\S]*?)<\/local-command-stdout>$/);
    if (out && out[1].trim() && out[1].trim() !== 'Compacted') chatAdd(c, 'cmsg ai cout', cmdCard(out[1].trim()));
    for (const b of Array.isArray(o.message?.content) ? o.message.content : []) {
      if (b.type !== 'tool_result') continue;
      const el = c.list.querySelector(`[data-tool="${CSS.escape(b.tool_use_id)}"]`);
      if (!el) continue;
      if (el.classList.contains('cagent')) {
        // 백그라운드로 띄움: 결과는 나중에(task_notification). 앞에서 돈 것: 보고·토큰·도구 수(main이 읽어 붙인 garden_agent)
        const a = o.garden_agent;
        if (a?.bg) agentSet(c, b.tool_use_id, { bg: true });
        else agentSet(c, b.tool_use_id, { ...(a || {}), st: b.is_error ? 'fail' : a?.st || 'done', report: a?.report || (b.is_error ? contentText(b.content) : null) });
        continue;
      }
      const out = Array.isArray(b.content) ? b.content.map((x) => x.text || '').join('\n') : String(b.content ?? '');
      el.classList.toggle('err', !!b.is_error);
      const pics = Array.isArray(b.content) ? b.content.filter((x) => x.type === 'image' && x.source?.data).map((x) => `data:${x.source.media_type};base64,${x.source.data}`) : [];
      el.querySelector('details').insertAdjacentHTML('beforeend', `${out || !pics.length ? `<pre>${esc(out.slice(0, 4000))}${out.length > 4000 ? '\n…' : ''}</pre>` : ''}${toolPics(pics)}`);
    }
  } else if (o.type === 'control_request' && o.request?.subtype === 'can_use_tool' && o.request.tool_name === 'ExitPlanMode') {
    planCard(c, o);
  } else if (o.type === 'control_request' && o.request?.subtype === 'can_use_tool' && o.request.tool_name === 'AskUserQuestion' && Array.isArray(o.request.input?.questions) && o.request.input.questions.length) {
    askCard(c, o);
  } else if (o.type === 'control_request' && o.request?.subtype === 'can_use_tool') {
    // 허용 목록에 없는 도구: 화면에서 묻는다
    const r = o.request;
    c.cur = null;
    const el = chatAdd(c, 'cperm', `<div class="ctitle">이 작업을 허용할까요?</div>
      <div class="ccmd"><b>${esc(r.tool_name)}</b> ${esc(String(r.input?.command || r.input?.file_path || r.input?.url || JSON.stringify(r.input)).slice(0, 600))}</div>
      ${r.description ? `<div class="cdesc">${esc(r.description)}</div>` : ''}
      <div class="cbtns"><button data-allow="1">허용</button><button data-allow="0">거부</button></div>`);
    el.dataset.rq = o.request_id;
    el.querySelector('.cbtns').onclick = (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const allow = b.dataset.allow === '1';
      window.shell.chatReply(c.key, o.request_id, allow, r.input);
      el.classList.add(allow ? 'allowed' : 'denied');
      el.querySelector('.cbtns').outerHTML = `<div class="cdesc">${allow ? '허용함' : '거부함'}</div>`;
    };
    const think = c.list.querySelector('.cthink');
    if (think) c.list.append(think);
    chatScroll(c);
  } else if (o.type === 'result') {
    c.cur = null;
    c.afterCompact = false;
    // 이 대화 모델의 컨텍스트 크기 (보조로 쓴 다른 모델은 건너뛴다)
    const mu = Object.entries(o.modelUsage || {}).filter(([, v]) => v.contextWindow);
    const hit = mu.find(([k]) => c.model?.startsWith(k)) || mu.sort((a, b) => (b[1].cacheReadInputTokens + b[1].inputTokens) - (a[1].cacheReadInputTokens + a[1].inputTokens))[0];
    if (hit && c.model && ctxWin[c.model] !== hit[1].contextWindow) {
      ctxWin[c.model] = hit[1].contextWindow;
      try { localStorage.setItem('ctx-win', JSON.stringify(ctxWin)); } catch {}
    }
    drawCtx(c);
    // 끼어들 틈 없이 답이 끝났으면 대기 메시지는 다음 답이 된다 → 계속 진행 중
    flushQueue(c);
    if (c.follow) { c.follow.busy = bgRun(c); setView(c); } // 폰 쪽 서브 에이전트가 아직 돌면 계속 기다림(끝나면 Claude가 스스로 다음 차례)
    if (!c.queue.length) setSending(c, false);
    if (!c.sending && !bgRun(c) && chats[c.id] !== c) window.shell.chatStop(c.key); // 뒤에서 돌던 대화가 끝남(서브 에이전트가 도는 동안은 둔다): 프로세스만 내린다(화면은 다시 볼 때까지 두고, 다음 메시지는 --resume)
    const denied = o.permission_denials || [];
    if (denied.length) chatAdd(c, 'cnote warn', `실행하지 않은 작업: ${denied.map((d) => esc(d.tool_name)).join(', ')}`);
    else if (o.is_error) chatAdd(c, 'cnote warn', esc(o.result || o.subtype || '오류'));
    chatScroll(c);
  }
}

/* 채팅 하단: 모드(권한) · 모델·노력 · 사용량 한도 (Claude 앱 방식, 사용자 요청)
   모드·모델·노력은 시스템마다 기억한다(st.chatOpts). 바꾸면 claude를 내렸다가 다음 메시지부터 새 옵션으로 같은 대화를 잇는다 */
const PERMS = [
  ['auto', '자동', 'Claude가 권한 결정을 처리합니다'],
  ['manual', '수동', '변경하기 전에 항상 확인'],
  ['acceptEdits', '편집 자동 수락', '파일 편집은 자동으로 수락'],
  ['plan', '계획', '변경하기 전에 계획부터 세우기'],
];
const PERM_NAMES = { ...Object.fromEntries(PERMS.map(([v, n]) => [v, n])), bypassPermissions: '권한 무시' };
const MODELS = [['opus', 'Opus'], ['fable', 'Fable'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']];
// 별칭이 가리키는 실제 버전 이름: 써 본 모델의 init에서 배워 기억한다 (처음엔 2026-10 기준 최신)
const modelVer = (() => { try { return { opus: 'Opus 5.5', fable: 'Fable 5.1', sonnet: 'Sonnet 5.5', haiku: 'Haiku 5.5', ...JSON.parse(localStorage.getItem('model-ver') || '{}') }; } catch { return {}; } })();
const aliasName = (v) => modelVer[v] || MODELS.find(([a]) => a === v)?.[1] || v;
function learnModel(m) {
  const a = MODELS.find(([v]) => String(m || '').includes(`-${v}-`))?.[0], n = modelName(m);
  if (!a || !n || modelVer[a] === n) return;
  modelVer[a] = n;
  try { localStorage.setItem('model-ver', JSON.stringify(Object.fromEntries(MODELS.map(([v]) => [v, modelVer[v]])))); } catch {}
}
const EFFORTS = [['low', '낮음'], ['medium', '보통'], ['high', '높음'], ['xhigh', '매우 높음'], ['max', '최대']];
const chatOpts = (id) => (st.chatOpts[id] ||= {});
// claude-opus-5-5 → Opus 5.5
function modelName(m) {
  const x = String(m || '').match(/claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?!\d)/);
  return x ? `${x[1][0].toUpperCase()}${x[1].slice(1)} ${x[2]}${x[3] ? '.' + x[3] : ''}` : m || '';
}
function drawFoot(c) {
  const o = chatOpts(c.id), perm = o.perm || 'acceptEdits';
  const foot = c.host.querySelector('.cfoot');
  const pb = foot.querySelector('[data-cf="perm"]');
  pb.textContent = PERM_NAMES[perm];
  pb.classList.toggle('danger', perm === 'bypassPermissions');
  pb.classList.toggle('plan', perm === 'plan');
  const name = o.model && !c.model?.includes(o.model) ? aliasName(o.model) : modelName(c.model) || '기본 모델';
  foot.querySelector('[data-cf="model"]').innerHTML = `${esc(name)}${o.effort ? ` <span>${EFFORTS.find(([v]) => v === o.effort)[1]}</span>` : ''}`;
  drawCtx(c);
}
// 바꾸기: 답하는 중에는 막는다. 쉬는 중이면 프로세스만 내려 두고(다음 메시지에 --resume) 안내를 남긴다
function setChatOpt(c, k, v, note) {
  if (c.sending) return toast('답변이 끝난 뒤에 바꿀 수 있어요');
  if (bgRun(c)) return toast('에이전트가 일을 끝낸 뒤에 바꿀 수 있어요');
  const o = chatOpts(c.id);
  if ((o[k] || null) === (v || null)) return;
  if (v) o[k] = v; else delete o[k];
  if (k === 'model') c.model = null; // 다음 init에서 실제 모델명을 다시 받는다
  save();
  window.shell.chatStop(c.key);
  drawFoot(c);
  if (note) chatAdd(c, 'cnote', note);
}
async function permMenu(c) {
  const cur = chatOpts(c.id).perm || 'acceptEdits';
  const id = await popMenu([
    { type: 'header', label: '모드' },
    ...PERMS.map(([v, n, d]) => ({ id: v, label: n, desc: d, checked: cur === v })),
    { type: 'separator' },
    { id: 'bypassPermissions', label: '권한 무시', desc: '묻지 않고 모든 작업 실행 (주의)', checked: cur === 'bypassPermissions', danger: true },
  ]);
  if (id) setChatOpt(c, 'perm', id === 'acceptEdits' ? null : id, `다음 메시지부터 <b>${PERM_NAMES[id]}</b> 모드`);
}
// Claude 앱처럼: 모델(숫자 키 1~4) · 노력은 하위 메뉴, 체크는 오른쪽
async function modelMenu(c) {
  const o = chatOpts(c.id);
  const effortName = (v) => EFFORTS.find(([x]) => x === v)?.[1] || '기본';
  const id = await popMenu([
    { id: 'm:', label: '기본', desc: `Claude Code 설정을 따름${!o.model && c.model ? ' · ' + modelName(c.model) : ''}`, rcheck: !o.model },
    { type: 'separator' },
    ...MODELS.map(([v], i) => ({ id: 'm:' + v, label: aliasName(v), key: String(i + 1), rcheck: o.model === v })),
    { type: 'separator' },
    { label: '노력', value: effortName(o.effort), submenu: [
      { type: 'note', label: '높을수록 더 꼼꼼하게 답하지만, 시간이 더 걸리고 사용량 한도를 더 빨리 씁니다.' },
      { id: 'e:', label: '기본', desc: 'Claude Code 설정을 따름', rcheck: !o.effort },
      { type: 'separator' },
      ...EFFORTS.map(([v, n]) => ({ id: 'e:' + v, label: n, rcheck: o.effort === v, badge: v === 'max' ? { text: '사용량 많음', warn: true } : null })),
    ] },
  ]);
  if (id?.startsWith('m:')) setChatOpt(c, 'model', id.slice(2), `다음 메시지부터 <b>${esc(id.length > 2 ? aliasName(id.slice(2)) : '기본 모델')}</b>`);
  else if (id?.startsWith('e:')) setChatOpt(c, 'effort', id.slice(2), `다음 메시지부터 노력 <b>${effortName(id.slice(2))}</b>`);
}
// 계획 모드: 계획을 보여주고 진행·다듬기를 고른다. 진행하면 이 대화의 모드는 편집 자동 수락으로
/* 객관식 질문(AskUserQuestion, 2026-11-16 사용자 피드백: 일반 '허용할까요?' 카드에 JSON 그대로 찍혔고, '허용'은 답 없이 갔다).
   질문마다 선택지(설명 포함)와 직접 입력. 답은 updatedInput = 원래 questions + answers { 질문 글: 고른 이름(여럿이면 ', ') | 직접 쓴 글 }
   (Agent SDK 문서 'Handle approvals and user input'). 질문이 하나이고 하나만 고르는 것이면 누르는 즉시 보낸다(Claude Code 터미널과 같다).
   '채팅으로 답하기' = 거부 + 사용자의 다음 메시지를 기다려 달라는 말(계획 카드의 '계속 다듬기'와 같은 방식) */
function askCard(c, o) {
  const r = o.request, qs = r.input.questions;
  c.cur = null;
  const pick = qs.map(() => new Set()), other = qs.map(() => '');
  const quick = qs.length === 1 && !qs[0].multiSelect;
  const el = chatAdd(c, 'cperm cask', `<div class="ctitle">Claude가 묻고 있어요</div>${qs.map((q, i) => `<div class="caq" data-q="${i}">
      ${q.header ? `<span class="caq-h">${esc(q.header)}</span>` : ''}<div class="caq-t">${esc(q.question || '')}${q.multiSelect ? '<small> · 여러 개 고를 수 있어요</small>' : ''}</div>
      ${(q.options || []).map((op, j) => `<button type="button" class="caq-o" data-j="${j}"><b>${esc(op.label)}</b>${op.description ? `<span>${esc(op.description)}</span>` : ''}</button>`).join('')}
      <input class="caq-x" placeholder="직접 입력" spellcheck="false">
    </div>`).join('')}
    <div class="cbtns">${quick ? '' : '<button data-allow="1" disabled>보내기</button>'}<button data-allow="0">채팅으로 답하기</button></div>`);
  el.dataset.rq = o.request_id;
  const answer = (q, i) => {
    const v = [...pick[i]].sort((a, b) => a - b).map((j) => q.options[j].label);
    if (other[i].trim()) v.push(other[i].trim());
    return v.join(', ');
  };
  const ready = () => qs.every((q, i) => answer(q, i));
  const sync = () => {
    el.querySelectorAll('.caq').forEach((b, i) => b.querySelectorAll('.caq-o').forEach((x) => x.classList.toggle('on', pick[i].has(+x.dataset.j))));
    const go = el.querySelector('.cbtns [data-allow="1"]');
    if (go) go.disabled = !ready();
  };
  const done = (allow) => {
    if (!el.querySelector('.cbtns')) return;
    if (allow) {
      const answers = Object.fromEntries(qs.map((q, i) => [q.question, answer(q, i)]));
      window.shell.chatReply(c.key, o.request_id, true, { ...r.input, answers });
      el.querySelectorAll('.caq').forEach((b, i) => { b.querySelectorAll('.caq-o, .caq-x').forEach((x) => x.remove()); b.insertAdjacentHTML('beforeend', `<div class="caq-a">→ ${esc(answers[qs[i].question])}</div>`); });
    } else {
      window.shell.chatReply(c.key, o.request_id, false, r.input, '사용자가 선택지로 답하지 않고 채팅으로 직접 답하기로 했습니다. 짐작해서 진행하지 말고 사용자의 다음 메시지를 기다려 주세요');
      setTimeout(() => c.input.focus(), 0);
    }
    el.classList.add(allow ? 'allowed' : 'denied');
    el.querySelector('.cbtns').outerHTML = `<div class="cdesc">${allow ? '답함' : '채팅으로 답해 주세요'}</div>`;
  };
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !el.querySelector('.cbtns')) return;
    if (b.dataset.allow) return done(b.dataset.allow === '1');
    const i = +b.closest('.caq').dataset.q, j = +b.dataset.j;
    if (qs[i].multiSelect) { if (pick[i].has(j)) pick[i].delete(j); else pick[i].add(j); }
    else { pick[i] = new Set([j]); other[i] = ''; b.closest('.caq').querySelector('.caq-x').value = ''; }
    sync();
    if (quick) done(true);
  });
  el.addEventListener('input', (e) => {
    const x = e.target.closest('.caq-x');
    if (!x) return;
    const i = +x.closest('.caq').dataset.q;
    other[i] = x.value;
    if (!qs[i].multiSelect && x.value.trim()) pick[i].clear(); // 하나만 고르는 질문: 직접 쓰면 고른 것 대신
    sync();
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && e.target.closest('.caq-x') && ready()) { e.preventDefault(); done(true); }
  });
  const think = c.list.querySelector('.cthink');
  if (think) c.list.append(think);
  chatScroll(c);
}
function planCard(c, o) {
  const r = o.request;
  c.cur = null;
  const el = chatAdd(c, 'cperm cplan', `<div class="ctitle">이 계획대로 진행할까요?</div><div class="cplanbody">${md(String(r.input?.plan || ''))}</div>
    <div class="cbtns"><button data-allow="1">진행</button><button data-allow="0">계속 다듬기</button></div>`);
  el.dataset.rq = o.request_id;
  el.querySelector('.cbtns').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const allow = b.dataset.allow === '1';
    window.shell.chatReply(c.key, o.request_id, allow, r.input, allow ? undefined : '아직 진행하지 말고, 사용자의 다음 말을 듣고 계획을 다듬어 주세요');
    el.classList.add(allow ? 'allowed' : 'denied');
    el.querySelector('.cbtns').outerHTML = `<div class="cdesc">${allow ? '진행함' : '계획을 더 다듬어요. 바꿀 점을 말해 주세요'}</div>`;
    if (allow) { delete chatOpts(c.id).perm; save(); drawFoot(c); }
  };
  const think = c.list.querySelector('.cthink');
  if (think) c.list.append(think);
  chatScroll(c);
}
/* 플랜 사용량 한도(상단 바, 2026-11-15 사용자 요청: 계정 전체에 하나라 채팅 아래가 아니라 Garden 상단 바에. 화면 모드 오른쪽 = Garden 전체 것).
   링 = 가장 높은 한도. 평소엔 무채색, 70% 넘으면 주황, 90% 빨강(숫자는 링 옆에 띄우지 않는다: 신경 쓰인다, 사용자 결정). 누르면 한도별 막대 카드.
   읽기(/usage, 모델 호출 없음, 약 4초)는 딱 세 때만(2026-11-17 사용자 결정: 규칙을 단순하게): Garden을 켤 때, Claude가 일하는 동안 5분마다
   (어디서든: 시스템 밖 폴더·Garden 밖·채팅 포함. 사용량은 이때만 오른다), 카드를 열 때(갖고 있던 값을 바로 보이고 뒤에서 다시 읽어 바뀌면 막대가 자란다).
   시계로 계속 돌리지 않는다: 읽을 때마다 zsh -l과 claude를 띄운다 */
const usage = { at: 0, tried: 0, rows: [], loading: false };
// 'Current session: 70% used · 2h 59m of 5h · resets Dec 20 at 2:30pm (Asia/Seoul)': '% used'와 'resets' 사이의 항목(지난 시간 등)은 건너뛴다.
// 2.1.34x에서 그 항목이 생겨 5시간 한도의 초기화 시각을 못 읽었다(2026-12-20 사용자 피드백). 폰은 chat-core.js의 같은 식
const USAGE_RE = /^Current (session|week)(?: \(([^)]+)\))?: (\d+)% used(?: · (?!resets )[^·\n]*[^·\s])*(?: · resets ([^(\n]+)(?:\(([^)\n]+)\))?)?/gm;
const usageOpen = () => $('usagePop').classList.contains('on');
const usageName = (r, short) => (r.kind === 'session' ? (short ? '5시간' : '5시간 한도') : r.sub === 'all models' ? (short ? '주간' : '주간 한도') : short ? `주간(${r.sub})` : `주간 · ${r.sub || ''}`);
// 모델별 주간 한도(Fable 등)는 줄을 따로 두지 않고 주간 한도에 올리면 보인다(2026-12-20 사용자 결정: 잘 안 쓰는 모델이 같은 무게로 나와
// 5시간·주간 한도가 묻혔다). 70%를 넘으면 그때는 줄로(링이 주황인데 카드에 까닭이 안 보이지 않게)
function usageSplit(rows) {
  const week = rows.find((r) => r.kind === 'week' && r.sub === 'all models');
  const side = week ? rows.filter((r) => r.kind === 'week' && r !== week && r.pct < 70) : [];
  const tip = side.map((r) => `${r.sub} 주간 ${r.pct}%${r.reset ? ` · ${r.reset} 초기화` : ''}`).join('\n');
  return { rows: rows.filter((r) => !side.includes(r)), week, tip };
}
async function loadUsage() {
  if (usage.loading) return;
  usage.loading = true;
  usage.tried = Date.now(); // 못 읽어도 다음 시도는 기준 시간 뒤에 (전엔 실패하면 3초마다 다시 띄웠다)
  drawUsageAll();
  const text = await window.shell.chatUsage();
  usage.loading = false;
  const rows = text ? [...text.matchAll(USAGE_RE)] : [];
  usage.failed = !rows.length;
  if (rows.length) {
    usage.rows = rows.map((r) => ({ kind: r[1], sub: r[2] || '', pct: +r[3], reset: r[4] ? koReset(r[4].trim()) : '' }));
    usage.at = Date.now();
  }
  drawUsageAll();
}
function usageSoon(ms) { if (!usage.loading && Date.now() - usage.tried > ms) loadUsage(); }
// pollClaude(3초마다)에서: Claude가 일하는 동안 5분마다. Garden이 시스템으로 묶지 않는 세션(이 저장소 같은 폴더)도 같은 계정 한도를 쓴다
function usageWatch(list) {
  if (list.some((x) => x.status === 'busy' || x.status === 'waiting') || Object.values(convs).some((c) => c.sending)) usageSoon(5 * 60000);
}
// 읽는 동안(약 4초)도 열린 카드에 보인다: 아래 줄이 '확인하는 중…'(값은 그대로). 전엔 끝날 때만 다시 그려 멈춰 있다 갑자기 바뀌었다(사용자 피드백)
function drawUsageAll() { drawUsageBtn(); if (usageOpen()) drawUsage(); }
const usageLevel = (pct) => (pct >= 90 ? 'full' : pct >= 70 ? 'warn' : '');
function drawUsageBtn() {
  const b = $('openUsage');
  const pct = usage.rows.length ? Math.max(...usage.rows.map((r) => r.pct)) : 0;
  const R = 6, L = 2 * Math.PI * R, lv = usageLevel(pct);
  b.classList.toggle('loading', usage.loading && !usage.rows.length);
  b.classList.toggle('warn', lv === 'warn');
  b.classList.toggle('full', lv === 'full');
  b.innerHTML = `<svg width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="${R}" class="trk"/>${pct > 0 ? `<circle cx="8" cy="8" r="${R}" class="val" stroke-dasharray="${((L * Math.min(100, pct)) / 100).toFixed(2)} ${L.toFixed(2)}" transform="rotate(-90 8 8)"/>` : ''}</svg>`;
  b.dataset.tip = usage.rows.length ? `플랜 사용량 · ${usageSplit(usage.rows).rows.map((r) => `${usageName(r, true)} ${r.pct}%`).join(' · ')}`
    : usage.loading ? '플랜 사용량 · 확인하는 중…' : usage.failed ? '플랜 사용량 · 읽지 못했어요' : '플랜 사용량';
}
function drawUsage() {
  const p = $('usagePop');
  const ago = usage.at ? Math.round((Date.now() - usage.at) / 60000) : null;
  const was = {}; // 막대는 예전 길이에서 새 길이로 자라게
  p.querySelectorAll('.us-row').forEach((r) => { was[r.dataset.k] = r.querySelector('.us-bar i').style.width; });
  const when = ago == null ? '' : ago < 1 ? '방금' : ago + '분 전';
  const foot = usage.loading ? '확인하는 중…' : usage.failed ? `다시 읽지 못했어요${when ? ` · ${when} 값` : ''}` : when ? `${when} 확인` : '';
  const sp = usageSplit(usage.rows);
  p.innerHTML = `<div class="lp-h"><b>플랜 사용량 한도</b></div>
    <div class="us-b">${sp.rows.length ? sp.rows.map((r) => {
      const k = r.kind + r.sub;
      return `<div class="us-row ${usageLevel(r.pct)}" data-k="${esc(k)}"${r === sp.week && sp.tip ? ` data-tip="${esc(sp.tip)}"` : ''}><div class="us-top"><span>${esc(usageName(r))}</span><span class="us-v">${r.reset ? esc(r.reset) + ' 초기화 · ' : ''}<b>${r.pct}%</b></span></div><div class="us-bar"><i style="width:${was[k] || Math.min(100, r.pct) + '%'}" data-w="${Math.min(100, r.pct)}"></i></div></div>`;
    }).join('') : `<div class="us-e">${usage.loading ? '확인하는 중…' : '사용량을 읽지 못했어요. Claude Code에 로그인돼 있는지 확인해 주세요'}</div>`}</div>
    <div class="lp-f">Garden 안팎의 모든 Claude 대화 공통${foot ? ' · ' + foot : ''}</div>`;
  void p.offsetWidth; // 예전 길이를 한 번 그려 둬야 새 길이로 넘어가는 움직임이 보인다
  p.querySelectorAll('.us-bar i').forEach((i) => { i.style.width = i.dataset.w + '%'; });
}
function setUsage(on) {
  $('usagePop').classList.toggle('on', on);
  $('openUsage').classList.toggle('on', on);
  if (!on) return;
  if (logOpen()) setLog(false);
  if (filesOpen()) setFiles(false);
  if (memoOpen()) setMemo(false);
  drawUsage();
  // 열 때마다 다시 읽는다: 갖고 있던 값을 바로 보이고, 다 읽으면 바뀐 막대가 자란다. 방금(30초 안) 읽었으면 그대로
  usageSoon(30000);
}
$('openUsage').addEventListener('click', () => setUsage(!usageOpen()));
document.addEventListener('mousedown', (e) => { if (usageOpen() && !e.target.closest('#usagePop, #openUsage')) setUsage(false); });
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && usageOpen() && !document.querySelector('.cm-back')) { setUsage(false); e.stopPropagation(); } }, true);
drawUsageBtn();

setTimeout(loadUsage, 4000);

/* 폰이 쓰는 대화를 따라 보기(6-2b, 2026-11-25 사용자 결정: 보기는 여러 곳·쓰기는 한 번에 한 쪽, 맥 채팅도 폰처럼 실시간으로).
   대화를 열 때와 폰이 그 대화에 보낼 때(chat:phone) 붙는다. 폰이 답하는 중이면 기록을 그 요청 앞까지 다시 그리고 그 요청의 출력부터
   (앱을 다시 켰을 때 다시 붙는 것과 같은 길, c.cut·c.reattach).
   차례(같은 날 사용자 결정: 한 차례가 진행 중이면 다른 쪽은 ego lite의 쓰는 중 카드처럼 점유된 느낌으로 기다리기만, 넘겨받는 버튼 없이):
   폰의 차례가 진행 중인 동안 맥은 테두리로 감싸고 입력칸·허락 버튼 대신 '폰에서 진행 중이에요'(.chost.cview). 끝나면 그대로 이어 쓴다 */
async function followConv(c) {
  if (!c?.sessionId || c.follow || c.following || c.sending || !convs[c.key]) return;
  c.following = true;
  try {
    const f = await window.shell.chatFollow(c.key, c.sessionId).catch(() => null);
    if (!f || f.already || !convs[c.key] || c.sending) return;
    c.follow = { by: f.by, busy: f.busy };
    setView(c);
    if (f.busy) {
      c.list.innerHTML = '';
      c.cut = Math.max(1, f.users || 0);
      c.reattach = c.cut;
      await loadHistory(c);
      setSending(c, true);
      await window.shell.chatFollowReplay(c.key, true).catch(() => {});
      c.reattach = 0;
      drawFollow(c);
    } else await window.shell.chatFollowReplay(c.key, false).catch(() => {});
  } finally { c.following = false; }
}
function drawFollow(c) { setView(c); }
// 기다림: 폰의 차례가 진행 중이면 테두리로 감싸고 입력칸·허락 버튼 대신 한 줄. 끝나면 풀린다
function setView(c) {
  const on = !!c.follow?.busy;
  c.host.classList.toggle('cview', on);
  if (on) c.host.querySelector('.cvt').innerHTML = `<b>${esc(c.follow.by)}</b>에서 진행 중이에요 · 끝나면 이어서 쓸 수 있어요`;
}
// 폰 쪽 claude가 끝남(폰에서 멈춤·쉬다 꺼짐·맥에서 보내며 넘겨받음)
function onChatFollowEnd(key) {
  const c = convs[key];
  if (!c?.follow) return;
  const was = c.follow.busy;
  c.follow = null;
  setView(c);
  if (was && c.sending) { c.cur = null; setSending(c, false); unqueue(c); }
  c.list.querySelectorAll('.cperm .cbtns').forEach((b) => { b.outerHTML = '<div class="cdesc">대화가 끝나 답할 수 없습니다</div>'; });
}
// 폰이 대화에 보냄: 맥에 열린 같은 대화면 따라 본다
function onChatPhone(sid) { for (const c of Object.values(convs)) if (sid && c.sessionId === sid) followConv(c); }
// 다른 곳(폰, 6-2b)에서 이 허락·질문·계획에 답함: 카드를 닫는다(답하지 않은 채 남아 '기다림'으로 보이지 않게)
function onChatAnswered(key, rq, by) {
  const b = convs[key]?.list.querySelector(`.cperm[data-rq="${CSS.escape(String(rq))}"] .cbtns`);
  if (b) b.outerHTML = `<div class="cdesc">${esc(by || '폰')}에서 답했어요</div>`;
}
function onChatExit(key, code, err, current) {
  const c = convs[key];
  if (!c || current === false) return; // 화면에서 끈 것 (중지·바로 보내기·옵션 바꾸기)
  deliverOk(c);
  endPerms(c);
  if (!c.sending) return;
  c.cur = null;
  setSending(c, false);
  chatAdd(c, 'cnote warn', `Claude가 종료되었습니다 (${code})${err ? '<pre>' + esc(err) + '</pre>' : ''}`);
  unqueue(c);
}

// 아래 터미널 영역을 터미널로 쓸지 채팅으로 쓸지
function setMode(mode, byDefault) {
  mode = mode === 'chat' ? 'chat' : 'term';
  if (!byDefault) pinLayout('mode', mode);
  const changed = mode !== st.mode;
  st.mode = mode;
  syncModeUI();
  if (!st.term) return setTerm(true);
  showTerm(); save();
  // 터미널 ↔ 채팅은 살짝 겹쳐 바뀌게
  const host = mode === 'chat' ? chats[st.active]?.host : terms[st.active]?.host;
  if (changed && host && !reduceMotion.matches) host.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: 180, easing: EASE });
  focusTerm();
}

/* ---------- 화면 모드 ---------- */

const THEME_LABEL = { system: '시스템 설정 따르기', light: '라이트', dark: '다크' };
function setTheme(mode, notify) {
  if (!THEME_LABEL[mode]) mode = 'system';
  st.theme = mode;
  window.shell.setTheme(mode);
  refreshTintSoon();
  if (setOpen()) renderSettings();
  save();
  if (notify) toast(`화면 모드 <b>${THEME_LABEL[mode]}</b>`);
}

/* ---------- 확대·축소 ---------- */

// 마지막으로 누른 곳: 채팅 말풍선처럼 포커스를 받지 않는 곳을 눌러도 ⌘+−가 그 영역을 따르게 (사용자 피드백)
let lastZone = null;
document.addEventListener('pointerdown', (e) => { lastZone = e.target.closest?.('#term') ? 'term' : 'app'; }, true);
function zoom(dir) {
  const ae = document.activeElement;
  const inTerm = $('termBody').contains(ae) || ((!ae || ae === document.body) && lastZone === 'term' && st.term);
  if (inTerm || !views[st.active]) {
    st.termFont = dir === 0 ? DEFAULT.termFont : Math.min(24, Math.max(9, st.termFont + dir));
    Object.values(terms).forEach((t) => { t.term.options.fontSize = st.termFont; });
    $('termBody').style.setProperty('--chat-font', st.termFont + 'px');
    safeFit(terms[st.active]);
    toast(`${st.mode === 'chat' ? '채팅' : '터미널'} 글자 크기 <b>${st.termFont}</b>`);
  } else {
    // 배율은 %로 저장하고 5%씩 (예전 확대 레벨 0.5 단위는 1.2배씩이라 100→91→83처럼 움직였다)
    const p = dir === 0 ? 100 : Math.min(200, Math.max(50, zoomPct(st.active) + dir * 5));
    if (p !== 100) st.zoom[st.active] = p; else delete st.zoom[st.active];
    applyZoom(st.active);
    toast(`대시보드 배율 <b>${p}%</b>`);
  }
  save();
}

// 같은 출처(file:// 끼리 등)는 배율을 공유하므로 탭을 보여줄 때마다 그 탭 값으로 다시 맞춘다
// 예전 값(확대 레벨 -5~5)은 가까운 5% 단위로 옮긴다
function zoomPct(id) {
  const z = st.zoom[id];
  if (z == null) return 100;
  return Math.abs(z) <= 5 ? Math.round((Math.pow(1.2, z) * 100) / 5) * 5 : z;
}
function applyZoom(id) {
  const v = views[id];
  if (!v) return;
  try { v.setZoomFactor(zoomPct(id) / 100); } catch {} // 아직 로드 전이면 dom-ready에서 적용
}

/* 폰 화면으로 보기(2026-11-29 사용자 요청: 시스템 화면을 고치며 폰에서 어떻게 보이는지 바로 확인하려고. 대시보드는 webview라
   개발자 도구 기기 모드가 없다): 시스템마다 켜고 기억한다. 켜면 대시보드를 폰 폭(393px, 가이드의 점검 폭)으로 줄여 가운데에,
   높이는 칸에 맞추되 폰 Garden에서 대시보드가 받는 높이 749px까지(위 바 아래, 2026-12-26. 전엔 화면 전체 852px), 아래에 홈 표시줄.
   손가락 화면 흉내(pointer: coarse·hover: none, meta viewport·겹치는 스크롤바, 홈 표시줄 여백 env(safe-area-inset-bottom))는 main이 CDP로.
   마우스는 마우스 그대로라 올리면 뜨는 것은 뜬다(누르기·밀기 같은 손가락 동작은 폰에서). 상단 바 버튼·⌥⌘R·⌘K·오른쪽 클릭 */
// 함수 선언으로 둔다: 시작할 때 이 줄보다 먼저 그려질 수 있다
function phoneOn(id) { return !!(id && st.phone[id]); }
function hasDash(id) { return !!byId[id] && byId[id].exists && byId[id].kind !== 'term'; }
function applyPhone(id) {
  const v = views[id], on = phoneOn(id);
  if (v) {
    v.classList.toggle('phone', on);
    if (v.dataset.ready && v.pv !== on) { v.pv = on; window.shell.phoneView(v.getWebContentsId(), on).catch(() => {}); }
  }
  if (id === st.active) pvSync();
}
function pvSync() {
  const on = phoneOn(st.active) && hasDash(st.active);
  $('view').classList.toggle('phone', on);
  $('pvBar').hidden = $('pvHome').hidden = !on;
  $('phoneView').dataset.tip = `${on ? '맥' : '폰'} 화면으로 보기 ⌥⌘R`;
  if (on) pvSize();
}
function pvSize() {
  const v = views[st.active];
  if (!$('pvBar').hidden) $('pvSize').textContent = `393 × ${v ? Math.round(v.getBoundingClientRect().height) : '…'}`;
}
new ResizeObserver(pvSize).observe($('view'));
function togglePhone(id = st.active) {
  if (!hasDash(id)) return toast('폰으로 볼 화면이 없어요');
  if (phoneOn(id)) delete st.phone[id]; else st.phone[id] = 1;
  save();
  applyPhone(id);
}
$('phoneView').addEventListener('click', () => togglePhone());
$('pvOff').addEventListener('click', () => togglePhone());

// 트랙패드 핀치 = ⌘+−와 같은 대시보드 배율(5%씩, 시스템마다 기억). 대시보드 위의 핀치는 페이지가 아니라
// 이 화면의 webview 요소에 ctrl+휠로 온다(Chromium이 핀치를 바깥 창으로 보낸다. 페이지 확대를 켜면 Garden 창 전체가 커졌다).
// 휠 값의 합 = -100 × ln(핀치 배율). 마우스 ctrl+휠은 한 칸이 커서(±100쯤) 한 번에 10%쯤만
let pinch = null;
document.addEventListener('wheel', (e) => {
  const v = views[st.active];
  if (!e.ctrlKey || !v || e.target !== v) return;
  const now = performance.now();
  if (!pinch || now - pinch.t > 300) pinch = { base: zoomPct(st.active), s: 1 };
  pinch.t = now;
  pinch.s = Math.min(200 / pinch.base, Math.max(50 / pinch.base, pinch.s * Math.exp(-Math.max(-10, Math.min(10, e.deltaY)) / 100)));
  const p = Math.round((pinch.base * pinch.s) / 5) * 5;
  if (p === zoomPct(st.active)) return;
  if (p !== 100) st.zoom[st.active] = p; else delete st.zoom[st.active];
  applyZoom(st.active);
  toast(`대시보드 배율 <b>${p}%</b>`);
  save();
}, { passive: true, capture: true });

function focusTerm() {
  if (!st.term) return;
  if (st.mode === 'chat') chats[st.active]?.input.focus();
  else terms[st.active]?.term.focus();
}

function markBusy(id) {
  if (id === st.active) return;
  const was = !!busy[id];
  clearTimeout(busy[id]);
  busy[id] = setTimeout(() => { delete busy[id]; renderSide(); }, 3000);
  if (!was) renderSide();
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
  document.querySelectorAll('#posSeg button').forEach((b) => b.classList.toggle('on', b.dataset.pos === st.pos));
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

function render() { showView(); renderSide(); layout(); showTerm(); save(); } // 화면을 먼저 만들어야 독의 '켜짐'이 맞다

/* 터미널 카드 움직임: 켜고 끄기·위치 바꾸기를 부드럽게 */
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const EASE = 'cubic-bezier(.2, .8, .2, 1)';
const card = () => document.querySelector('.term-card');
const cardRect = () => (st.term ? card().getBoundingClientRect() : null);
// 나타나고 사라질 때 오는 방향: 아래면 아래에서, 오른쪽이면 오른쪽에서, 플로팅은 제자리에서 살짝 커지며
const enterFrom = () => (st.pos === 'right' ? 'translateX(28px)' : st.pos === 'float' ? 'translateY(10px) scale(.97)' : 'translateY(28px)');

// FLIP: 바꾸기 전 자리를 재고, 바꾼 뒤 그 자리에서 새 자리로 미끄러지게 한다
function morphTerm(apply) {
  const a = cardRect();
  apply();
  const b = cardRect();
  if (reduceMotion.matches || !b || !b.width) return;
  if (!a || !a.width) {
    card().animate([{ opacity: 0, transform: enterFrom() }, { opacity: 1, transform: 'none' }], { duration: 260, easing: EASE });
    return;
  }
  const t = `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(${a.width / b.width}, ${a.height / b.height})`;
  card().animate([{ transformOrigin: '0 0', transform: t }, { transformOrigin: '0 0', transform: 'none' }], { duration: 320, easing: EASE });
}

let hiding = null;
function setTerm(v) {
  if (hiding) { hiding.cancel(); hiding = null; }
  if (v === st.term) { if (v) focusTerm(); return; }
  if (st.active) termShown[st.active] = v;
  if (v) {
    morphTerm(() => { st.term = true; layout(); showTerm(); save(); });
    focusTerm();
    return;
  }
  const done = () => { hiding = null; st.term = false; layout(); showTerm(); save(); };
  if (reduceMotion.matches) return done();
  hiding = card().animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: enterFrom() }], { duration: 170, easing: 'cubic-bezier(.4, 0, 1, 1)' });
  hiding.onfinish = done;
}
// 터미널 헤더의 세그먼트(아래·오른쪽·플로팅)에서 고른다
function setPos(pos, byDefault) {
  if (!byDefault) pinLayout('pos', pos);
  if (hiding) { hiding.cancel(); hiding = null; }
  if (st.active) termShown[st.active] = true;
  morphTerm(() => { st.pos = pos; st.term = true; layout(); showTerm(); save(); });
  focusTerm();
}

let toastTimer;
// onClick이 있으면 누를 수 있는 토스트 (예: 다운로드 → Finder에서 보기). 조금 더 오래 둔다
function toast(html, onClick) {
  const t = $('toast');
  t.innerHTML = html;
  t.classList.add('on');
  t.classList.toggle('act', !!onClick);
  t.onclick = onClick ? () => { t.classList.remove('on'); onClick(); } : null;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), onClick ? 5000 : 2200);
}

/* ---------- ⌘K 팔레트 ---------- */

// 모드: main(시스템·후보·명령) / list(하위 선택) / text(이름 입력)
const pal = { mode: 'main', items: [], sel: 0, all: [], onSubmit: null, candidates: [] };
const activeSys = () => byId[st.active];

const COMMANDS = [
  { name: '터미널 켜고 끄기', key: 'toggleTerm', run: () => setTerm(!st.term) },
  { name: '지금 대화를 채팅으로 옮기기', run: () => moveSession(), when: () => st.mode !== 'chat' && activeSys() },
  { name: '지금 대화를 터미널로 옮기기', run: () => moveSession(), when: () => st.mode === 'chat' && activeSys() },
  { name: '채팅으로 전환 (실험)', run: () => setMode('chat'), when: () => st.mode !== 'chat' },
  { name: '터미널로 전환', run: () => setMode('term'), when: () => st.mode === 'chat' },
  { name: '새 채팅 대화', run: () => { setMode('chat'); chatReset(st.active); }, when: activeSys },
  { name: '채팅 대화 목록', run: () => { setMode('chat'); openChatMenu(); }, when: activeSys },
  { name: '터미널 위치: 아래', run: () => setPos('bottom') },
  { name: '터미널 위치: 오른쪽', run: () => setPos('right') },
  { name: '터미널 위치: 플로팅', run: () => setPos('float') },
  { name: '새로고침', key: 'reload', run: () => reloadView(st.active), when: () => views[st.active] },
  { name: '폰 화면으로 보기', hint: '⌥⌘R', run: () => togglePhone(), when: () => hasDash(st.active) && !phoneOn(st.active) },
  { name: '맥 화면으로 보기', hint: '⌥⌘R', run: () => togglePhone(), when: () => phoneOn(st.active) && hasDash(st.active) },
  { name: '탭 닫기', key: 'closeTab', run: async () => { if (await confirmOff(st.active)) closeTab(st.active); }, when: activeSys },
  { name: '현재 시스템 이름 바꾸기', run: () => renameSystem(activeSys()), when: activeSys, keep: true },
  { name: '현재 시스템 열 파일 바꾸기', run: () => pickEntry(activeSys()), when: activeSys, keep: true },
  { name: '현재 시스템 등록 해제', run: () => unregister(activeSys()), when: activeSys },
  { name: '새 시스템 만들기…', run: () => newSystem(), keep: true },
  { name: '루트 폴더 추가…', run: addRoot },
  { name: '루트 폴더 제거', run: removeRoot, keep: true },
  { name: '화면 모드: 시스템 설정 따르기', run: () => setTheme('system', true) },
  { name: '화면 모드: 라이트', run: () => setTheme('light', true) },
  { name: '화면 모드: 다크', run: () => setTheme('dark', true) },
  { name: '플랜 사용량', run: () => setUsage(true) },
  { name: '외부 기기 연결', run: () => window.shell.gateOpen() }, // 메뉴 막대 Garden Gate 패널(아이폰·아이패드·노트북 등 내 Tailscale 기기)
  { name: '메모', run: () => setMemo(true) },
  { name: '설정…', hint: '⌘,', run: () => openSettings() },
  { name: '설정 파일 위치 열기', run: () => window.shell.revealSettings() },
].map((c) => ({ ...c, group: '명령' }));

function openPalette() {
  if ($('scrim').classList.contains('on') && pal.mode === 'main') return closePalette();
  $('scrim').classList.add('on');
  showMain();
  // 루트 폴더 아래 아직 등록 안 한 폴더는 열 때마다 다시 찾는다
  window.shell.candidates().then((c) => { pal.candidates = c; if (pal.mode === 'main') filter(); });
}
function closePalette() { $('scrim').classList.remove('on'); if (ovOpen()) $('ovIn').focus({ preventScroll: true }); } // 그냥 focus()면 화면보다 긴 내 정원이 위쪽 여백만큼 스크롤된다

function setPalette(mode, placeholder, value = '') {
  $('scrim').classList.add('on'); // 오른쪽 클릭 메뉴에서 바로 부를 때는 팔레트가 닫혀 있다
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

function showText(placeholder, value, onSubmit, hint = '↵ 저장 · esc 취소') {
  pal.onSubmit = onSubmit;
  pal.items = [];
  setPalette('text', placeholder, value);
  $('plist').innerHTML = `<div class="pgroup">${esc(hint)}</div>`;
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
      group: s.rootLabel, name: s.name, ico: iconHtml(s), sub: s.dir + (st.open.includes(s.id) ? ' · 열림' : '') + (s.hidden ? ' · 숨김' : ''),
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
    html += `<div class="pitem ${i === pal.sel ? 'sel' : ''}" data-i="${i}">${x.ico || ''}<span class="t">${esc(x.name)}</span>${badge}${sub}</div>`;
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
    ...(server ? [{ group: '기타', name: '서버형 (server.js를 Garden이 켜고 꺼요)', sub: cur?.kind === 'server' && !cur.managed ? '지금은 설정의 명령으로 켜요 · 고르면 Garden이 직접 띄워요' : mark(cur?.kind === 'server'), run: () => register(target, 'server', undefined, true) }] : []),
    { group: '기타', name: '터미널만 (대시보드 없음)', sub: mark(cur?.kind === 'term'), run: () => register(target, 'term') },
  ]);
}

async function register(target, kind, entry, managed) {
  const old = byId[target.id];
  const name = old ? old.name : (await window.shell.suggestName(target.cwd, entry)) || target.name;
  // 명령 방식 서버 → Garden이 띄우는 서버: 예전 명령으로 켜 둔 서버를 먼저 끈다(설정을 바꾸기 전에 불러야 예전 stop 명령을 쓴다)
  if (managed && old?.kind === 'server' && !old.managed) { window.shell.serverStop(old.id).catch(() => {}); serverUp[old.id] = false; delete serverStart[old.id]; }
  setSystems(await window.shell.upsertSystem({ path: target.cwd, name, kind, entry, managed }));
  loadMeta();
  const s = SYSTEMS.find((x) => x.cwd === target.cwd);
  if (!s) return;
  // 열 파일이 바뀌었으면 기존 화면을 버리고 새로 연다
  if (old && (old.kind !== s.kind || old.entry !== s.entry || old.managed !== s.managed)) dropView(s.id);
  activate(s.id);
  toast(`<b>${esc(s.name)}</b> ${old ? '설정을 바꿨어요' : '등록했어요'}`);
}

function renameSystem(s) {
  showText(`${s.dir} 의 새 이름`, s.name, async (v) => {
    if (!v) return;
    setSystems(await window.shell.upsertSystem({ path: s.cwd, name: v, kind: s.kind, entry: s.entry }));
    renderSide();
  });
}

// 새 시스템: 영어 이름만 받아 시작 틀(서버·대시보드·CLAUDE.md)을 만들고, 채팅을 열어 바로 Claude에게 설명하게 한다 (2026-11-10 사용자 결정)
function newSystem(value = '', problem = '') {
  showText('새 시스템 이름 (영어, 예: Book Tracker)', value, async (v) => {
    if (!v) return;
    const r = await window.shell.createSystem(v);
    if (r.error) return newSystem(v, r.error);
    setSystems(r.systems);
    TREE = await window.shell.sidebar();
    loadMeta();
    const s = SYSTEMS.find((x) => x.cwd === r.path);
    if (!s) return;
    activate(s.id);
    setMode('chat');
    toast(`<b>${esc(s.name)}</b> 시작 틀을 만들었어요 · 만들고 싶은 것을 Claude에게 설명해 보세요`);
    // 무엇을 할 시스템인지 한 줄 받아 첫 메시지로 보낸다(2026-11-13: 빈 채팅에서 "멀 하면 돼?"부터 물었고, Claude는 이름만 보고 짐작했다)
    showText('무엇을 하는 시스템인가요? 한 줄로 (예: 읽은 책과 메모를 모아 보기)', '', (d) => {
      const c = chats[s.id];
      if (!c) return;
      if (d) { c.input.value = d; chatSend(c); }
      c.input.focus();
    }, '↵ Claude에게 보내기 · esc 건너뛰고 채팅에서 직접 설명');
  }, problem || '서버·대시보드·CLAUDE.md까지 만들어 바로 열어요 · ↵ 만들기 · esc 취소');
}

async function unregister(s) {
  closeTab(s.id);
  setSystems(await window.shell.removeSystem(s.cwd));
  toast(`<b>${esc(s.name)}</b> 등록을 해제했어요 · ${keyLabel(keyOf('palette'))} 에서 다시 등록할 수 있어요`);
}

async function addRoot() {
  const p = await window.shell.addRoot();
  if (!p) return;
  toast(`루트 폴더를 추가했어요 · <b>${keyLabel(keyOf('palette'))}</b> 의 "등록 안 됨"에서 고르세요`);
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

// 독: 누르면 열기, 오른쪽 클릭 = 메뉴, 로고 = 전체 보기, ＋ = 추가
$('dock').addEventListener('click', (e) => {
  const b = e.target.closest('.d');
  if (!b) return;
  dockTip(null);
  if (b.id === 'dockHome') return toggleOverview();
  if (b.id === 'dockAdd') return addMenu();
  if (byId[b.dataset.id]) {
    // 펼친 카드의 × = 카드만 닫기(✓·섬은 그대로). 카드를 누르면 접고 그 시스템으로 (기다림이면 터미널·채팅도)
    if (e.target.closest('.ib-x')) return islClose(b.dataset.id);
    if (b.classList.contains('big')) islClose(b.dataset.id);
    // claude agents 세션이 끝난 것이면 터미널도 연다(거기서 그 세션으로 들어간다).
    // 채팅 대화에서 온 기다림·끝남이면 그 대화를 연다(뒤에서 돌던 대화일 수 있다)
    goClaude(b.dataset.id, b.classList.contains('cl-wait') ? 'wait' : 'done');
  }
});
$('dock').addEventListener('contextmenu', (e) => {
  const b = e.target.closest('.d[data-id]');
  if (!b || !byId[b.dataset.id]) return;
  e.preventDefault();
  dockTip(null);
  systemMenu(byId[b.dataset.id]);
});
$('dock').addEventListener('mouseover', (e) => {
  const pv = e.target.closest('.pv');
  if (pv) return dockTip(pvDrag?.on ? null : pv);
  const d = e.target.closest('.d');
  // 기다리는 섬에 올리면 그 자리에서 펼치고, 다른 데로 옮기면 접는다. 나머지 아이콘은 이름표
  const id = d?.classList.contains('isl') ? d.dataset.id : null;
  if (islHover !== id) { const was = islHover; islHover = id; if (was) islSet(was); if (id && !dockDrag) islSet(id); }
  if (id) return;
  dockTip(d);
});
$('dock').addEventListener('mouseleave', () => {
  dockTip(null);
  if (islHover) { const was = islHover; islHover = null; islSet(was); }
});
$('dock').addEventListener('wheel', (e) => { $('dock').scrollLeft += e.deltaY; }, { passive: true }); // 넘치면 휠로 옆으로
/* ---------- 작은 메뉴 (⋯ · 오른쪽 클릭 · ＋) ----------
   네이티브 메뉴 대신 앱 화면 안에 그린다 (앱 톤과 따로 논다는 사용자 피드백).
   items: [{ id, label, icon?, ico?(html), sub?, hint?, checked?, enabled?, danger?, submenu? } | { type: 'separator' } | { type: 'header', label }] → 고른 id (없으면 null) */
const MI = {
  pin: '<path d="M6 2.5h4l-.75 3.5 2.25 2.25V9.5h-7V8.25L6.75 6z"/><path d="M8 9.5v4"/>',
  panelOut: '<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/><path d="M6 3v10M8.75 8h3.5"/>',
  panelIn: '<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/><path d="M6 3v10M10.5 6.25v3.5M8.75 8h3.5"/>',
  folder: '<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.5 1.5h4.9A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/>',
  // 펼친 폴더(파일 패널): 앞판이 기울어 열린 모양 + 옅게 채움. 닫힌 폴더와 구분이 안 됐다(사용자 피드백)
  folderOpen: '<path d="M2 11.5v-7A1.5 1.5 0 0 1 3.5 3h2.6l1.5 1.5h3.9A1.5 1.5 0 0 1 13 6v1"/><path d="M2.6 13h8.9a1.3 1.3 0 0 0 1.2-.85l1.7-4.1A.75.75 0 0 0 13.7 7H5.1a1.3 1.3 0 0 0-1.2.85L2 12.3a.5.5 0 0 0 .6.7z" fill="currentColor" fill-opacity=".22"/>',
  folderPlus: '<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.5 1.5h4.9A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/><path d="M8 7v4M6 9h4"/>',
  folderOut: '<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.5 1.5h4.9A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/><path d="M6 9h4"/>',
  pencil: '<path d="M10.5 2.5l3 3L6 13H3v-3z"/>',
  smile: '<circle cx="8" cy="8" r="6"/><path d="M5.5 9.5c.6.9 1.5 1.3 2.5 1.3s1.9-.4 2.5-1.3M6 6.25h.01M10 6.25h.01"/>',
  file: '<path d="M9 1.75H4.5A1.25 1.25 0 0 0 3.25 3v10a1.25 1.25 0 0 0 1.25 1.25h7A1.25 1.25 0 0 0 12.75 13V5.5z"/><path d="M9 1.75V5.5h3.75"/>',
  page: '<rect x="2" y="2.75" width="12" height="10.5" rx="1.75"/><path d="M2 5.75h12M4 4.25h.01M5.75 4.25h.01"/>',
  text: '<path d="M9 1.75H4.5A1.25 1.25 0 0 0 3.25 3v10a1.25 1.25 0 0 0 1.25 1.25h7A1.25 1.25 0 0 0 12.75 13V5.5z"/><path d="M5.75 8.25h4.5M5.75 10.75h3"/>',
  pdf: '<path d="M9 1.75H4.5A1.25 1.25 0 0 0 3.25 3v10a1.25 1.25 0 0 0 1.25 1.25h7A1.25 1.25 0 0 0 12.75 13V5.5z"/><path d="M9 1.75V5.5h3.75"/><rect x="1.5" y="8.25" width="8" height="4" rx="1" fill="currentColor" stroke="none"/>',
  widen: '<path d="M1.5 8h13M4.5 5L1.5 8l3 3M11.5 5l3 3-3 3"/>',
  narrow: '<path d="M1 8h4.5M15 8h-4.5M3.5 5.5L6 8l-2.5 2.5M12.5 5.5L10 8l2.5 2.5M8 3v10"/>',
  reveal: '<path d="M9 2.5h4.5V7M13.5 2.5L7.5 8.5M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3"/>',
  x: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>',
  trash: '<path d="M2.75 4.25h10.5M6.25 4.25V2.75h3.5v1.5M4 4.25l.6 8.6a1.25 1.25 0 0 0 1.25 1.15h4.3a1.25 1.25 0 0 0 1.25-1.15l.6-8.6"/>',
  plus: '<path d="M8 3v10M3 8h10"/>',
  search: '<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5l3 3"/>',
  eye: '<path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>',
  eyeOff: '<path d="M6.3 3.7A6.5 6.5 0 0 1 8 3.5c4.1 0 6.5 4.5 6.5 4.5a11 11 0 0 1-1.7 2.2M4.2 4.9A11 11 0 0 0 1.5 8s2.4 4.5 6.5 4.5a6.3 6.3 0 0 0 3-.8M2.5 2.5l11 11"/><path d="M6.6 6.6a2 2 0 0 0 2.8 2.8"/>',
  check: '<path d="M3.5 8.5l3 3 6-7"/>',
  auto: '<path d="M7 2.5l1.2 3.3 3.3 1.2-3.3 1.2L7 11.5 5.8 8.2 2.5 7l3.3-1.2zM12.25 10.5v3.5M10.5 12.25H14"/>',
  chev: '<path d="M6 3.5L10.5 8 6 12.5"/>',
  link: '<path d="M6.75 9.25a2.75 2.75 0 0 0 3.9 0l2-2a2.75 2.75 0 0 0-3.9-3.9l-.6.6M9.25 6.75a2.75 2.75 0 0 0-3.9 0l-2 2a2.75 2.75 0 0 0 3.9 3.9l.6-.6"/>',
  warn: '<path d="M8 2.5l6 10.5H2zM8 6.75v2.75M8 11.25h.01"/>',
};
const mi = (name) => `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${MI[name] || ''}</svg>`;
// 메뉴를 어디에 띄울지: 버튼을 눌렀으면 그 버튼 아래, 오른쪽 클릭이면 커서 자리
let lastPt = { x: 0, y: 0, el: null };
document.addEventListener('pointerdown', (e) => { lastPt = { x: e.clientX, y: e.clientY, el: e.button === 0 ? e.target.closest('button') : null }; }, true);
document.addEventListener('contextmenu', (e) => { lastPt = { x: e.clientX, y: e.clientY, el: null }; }, true);
let cmenu = null; // { back, resolve, levels: [{ el, items, sel, from }], focus }
const usable = (x) => x && !x.type && x.enabled !== false;
function popMenu(items) {
  closeMenu(null);
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'cm-back';
    document.body.append(back);
    cmenu = { back, resolve, levels: [], focus: document.activeElement };
    back.addEventListener('mousedown', (e) => { e.preventDefault(); closeMenu(null); });
    back.addEventListener('contextmenu', (e) => { e.preventDefault(); closeMenu(null); });
    const a = lastPt.el?.isConnected ? lastPt.el.getBoundingClientRect() : null;
    menuLevel(items, a ? { x: a.left, y: a.bottom + 4, flipX: a.right, flipY: a.top - 4 } : { x: lastPt.x + 2, y: lastPt.y + 2, flipY: lastPt.y - 2 }, 0);
  });
}
function closeMenu(id) {
  if (!cmenu) return;
  const { back, resolve, levels, focus } = cmenu;
  cmenu = null;
  back.remove();
  levels.forEach((l) => l.el.remove());
  if (focus?.isConnected && document.activeElement !== focus) focus.focus?.({ preventScroll: true });
  resolve(id);
}
function menuLevel(items, pos, depth, from = -1) {
  const L = cmenu.levels;
  while (L.length > depth) L.pop().el.remove();
  const lead = items.some((x) => x.icon || x.ico || x.checked != null);
  const rck = items.some((x) => x.rcheck != null); // 체크를 오른쪽에 (Claude 앱의 모델 메뉴처럼)
  const el = document.createElement('div');
  el.className = 'cm';
  el.tabIndex = -1;
  el.innerHTML = items.map((x, i) => {
    if (x.type === 'separator') return '<div class="cm-sep"></div>';
    if (x.type === 'header') return `<div class="cm-head">${esc(x.label)}</div>`;
    if (x.type === 'note') return `<div class="cm-note">${esc(x.label)}</div>`;
    const l = !lead ? '' : `<span class="cm-l">${x.checked ? mi('check') : x.ico || (x.icon ? mi(x.icon) : '')}</span>`;
    const cls = ['cm-i', x.enabled === false && 'off', x.danger && 'danger', x.submenu && 'sub'].filter(Boolean).join(' ');
    const badge = x.badge ? `<em class="cm-b${x.badge.warn ? ' warn' : ''}">${x.badge.warn ? mi('warn') : ''}${esc(x.badge.text)}</em>` : '';
    const t = x.desc ? `<span class="cm-t two"><span>${esc(x.label)}${badge}</span><span class="cm-d">${esc(x.desc)}</span></span>` : `<span class="cm-t">${esc(x.label)}${badge}${x.sub ? `<small>${esc(x.sub)}</small>` : ''}</span>`;
    const v = x.value != null || x.key ? `<span class="cm-v">${esc(x.value ?? x.key)}</span>` : '';
    const ck = rck && !x.submenu ? `<span class="cm-ck">${x.rcheck ? mi('check') : ''}</span>` : '';
    return `<div class="${cls}" data-i="${i}">${l}${t}${x.hint ? `<kbd>${esc(x.hint)}</kbd>` : ''}${x.rcheck ? '' : v}${ck}${x.submenu ? `<span class="cm-r">${mi('chev')}</span>` : ''}</div>`;
  }).join('');
  document.body.append(el);
  const lv = { el, items, sel: -1, from };
  L.push(lv);
  // 화면 밖으로 나가지 않게: 아래가 모자라면 위로, 오른쪽이 모자라면 왼쪽으로 펼친다
  const r = { width: el.offsetWidth, height: el.offsetHeight }; // getBoundingClientRect는 열리는 애니메이션(scale .97)만큼 작게 잰다
  let x = pos.x, y = pos.y, up = false;
  if (x + r.width > innerWidth - 8) x = pos.flipX != null ? pos.flipX - r.width : innerWidth - 8 - r.width;
  if (y + r.height > innerHeight - 8) { y = pos.flipY != null ? pos.flipY - r.height : innerHeight - 8 - r.height; up = true; }
  el.style.left = Math.max(8, x) + 'px';
  el.style.top = Math.max(8, y) + 'px';
  el.style.transformOrigin = `${x < pos.x ? 'right' : 'left'} ${up ? 'bottom' : 'top'}`;
  el.addEventListener('mousemove', (e) => {
    const it = e.target.closest('.cm-i');
    if (it && +it.dataset.i !== lv.sel) menuSel(depth, +it.dataset.i, true);
  });
  el.addEventListener('click', (e) => { const it = e.target.closest('.cm-i'); if (it) menuPick(depth, +it.dataset.i); });
  el.focus({ preventScroll: true });
  return lv;
}
function menuSel(depth, i, hover) {
  const L = cmenu.levels, lv = L[depth];
  lv.sel = i;
  lv.el.querySelectorAll('.cm-i').forEach((n) => n.classList.toggle('sel', +n.dataset.i === i));
  // 마우스를 올린 항목에 하위 메뉴가 있으면 옆에 펼치고, 아니면 접는다
  const x = lv.items[i];
  if (x?.submenu && usable(x)) { if (hover && L[depth + 1]?.from !== i) openSub(depth, i); }
  else if (hover) while (L.length > depth + 1) L.pop().el.remove();
  if (hover && L.length > depth + 1 && L[depth + 1].from !== i) while (L.length > depth + 1) L.pop().el.remove();
}
function openSub(depth, i) {
  const lv = cmenu.levels[depth];
  const r = lv.el.querySelector(`.cm-i[data-i="${i}"]`).getBoundingClientRect(), pr = lv.el.getBoundingClientRect();
  const sub = menuLevel(lv.items[i].submenu, { x: pr.right - 3, y: r.top - 5, flipX: pr.left + 3, flipY: r.bottom + 5 }, depth + 1, i);
  lv.el.querySelector(`.cm-i[data-i="${i}"]`).classList.add('open');
  return sub;
}
function menuPick(depth, i) {
  const x = cmenu.levels[depth].items[i];
  if (!usable(x)) return;
  if (x.submenu) { const sub = cmenu.levels[depth + 1]?.from === i ? cmenu.levels[depth + 1] : openSub(depth, i); menuMove(sub, 1); return; }
  closeMenu(x.id ?? null);
}
function menuMove(lv, dir) {
  const n = lv.items.length;
  let i = lv.sel;
  for (let k = 0; k < n; k++) { i = (i + dir + n) % n; if (usable(lv.items[i])) break; }
  if (usable(lv.items[i])) menuSel(cmenu.levels.indexOf(lv), i, false);
}
document.addEventListener('keydown', (e) => {
  if (!cmenu || e.isComposing) return;
  const L = cmenu.levels, lv = L[L.length - 1], d = L.length - 1;
  const k = e.key;
  if (k === 'Escape') { if (d > 0) { L.pop().el.remove(); L[d - 1].el.focus(); } else closeMenu(null); }
  else if (k === 'ArrowDown' || k === 'ArrowUp') menuMove(lv, k === 'ArrowDown' ? 1 : -1);
  else if (k === 'ArrowRight') { if (lv.items[lv.sel]?.submenu) menuPick(d, lv.sel); }
  else if (k === 'ArrowLeft') { if (d > 0) { L.pop().el.remove(); L[d - 1].el.focus(); } }
  else if (k === 'Enter' || k === ' ') { if (lv.sel >= 0) menuPick(d, lv.sel); }
  else if (!e.metaKey && !e.ctrlKey && lv.items.some((x) => x.key === k)) menuPick(d, lv.items.findIndex((x) => x.key === k));
  else return;
  e.preventDefault();
  e.stopPropagation();
}, true);
window.addEventListener('blur', () => closeMenu(null));
window.addEventListener('resize', () => closeMenu(null));

/* ---------- 단축키 (설정에서 바꾼다. 메뉴 accelerator는 main이 이 값으로 다시 만든다) ---------- */
const KEY_DEFAULT = { palette: 'Cmd+K', overview: 'Cmd+Up', overviewClose: 'Cmd+Down', toggleTerm: 'Cmd+E', reload: 'Cmd+R', closeTab: 'Cmd+W' };
const KEY_NAMES = { palette: '시스템 찾기', overview: '전체 보기 열기·닫기', overviewClose: '전체 보기 닫기', toggleTerm: '터미널 켜고 끄기', reload: '새로고침', closeTab: '탭 닫기' };
// 바꿀 수 없는 키: 앱·macOS·터미널 편집이 이미 쓴다
const KEY_TAKEN = {
  ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`Cmd+${i + 1}`, '시스템 1~9'])),
  'Cmd+=': '확대', 'Cmd+-': '축소', 'Cmd+0': '실제 크기', 'Cmd+,': '설정', 'Cmd+P': '인쇄', 'Cmd+F': '찾기', 'Shift+Cmd+R': '새로고침', 'Cmd+G': '다음 찾기', 'Cmd+[': '뒤로', 'Cmd+]': '앞으로', 'Shift+Cmd+G': '이전 찾기',
  'Cmd+Q': '앱 끝내기', 'Cmd+H': '가리기', 'Alt+Cmd+H': '다른 앱 가리기', 'Cmd+M': '최소화', 'Ctrl+Cmd+F': '전체 화면',
  'Cmd+C': '복사', 'Cmd+V': '붙여넣기', 'Cmd+X': '잘라내기', 'Cmd+A': '전체 선택', 'Cmd+Z': '실행 취소', 'Shift+Cmd+Z': '다시 실행', 'Shift+Alt+Cmd+V': '서식 없이 붙여넣기',
  'Alt+Cmd+I': '대시보드 개발자 도구', 'Shift+Alt+Cmd+I': '앱 개발자 도구', 'Alt+Cmd+R': '폰 화면으로 보기',
  'Cmd+Left': '줄 처음으로 (터미널)', 'Cmd+Right': '줄 끝으로 (터미널)', 'Cmd+Backspace': '줄 지우기 (터미널)',
};
const keyOf = (a) => st.keys[a] || KEY_DEFAULT[a];
const KEY_SYM = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Cmd: '⌘', Return: '↩', Up: '↑', Down: '↓', Left: '←', Right: '→', Backspace: '⌫', Delete: '⌦', Tab: '⇥', Space: 'Space' };
const keyLabel = (acc) => acc.split('+').map((p) => KEY_SYM[p] || p).join('');
// 키를 바꾸면 메뉴와 화면 곳곳의 안내를 함께 바꾼다
function applyKeys() {
  window.shell.setKeys(Object.fromEntries(Object.keys(KEY_DEFAULT).map((a) => [a, keyOf(a)])));
  const k = (a) => keyLabel(keyOf(a));
  $('ovHintClose').innerHTML = `<b>${k('overviewClose')} · esc</b> 닫기`;
  $('toggleTerm').dataset.tip = `터미널 ${k('toggleTerm')}`;
  $('hideTerm').dataset.tip = `숨기기 ${k('toggleTerm')}`;
  for (const c of COMMANDS) if (c.key) c.hint = k(c.key);
}
function keyProblem(acc, act) {
  const parts = acc.split('+'), key = parts[parts.length - 1];
  // ⌘가 있거나, 보조키 둘 이상(예: ⌃⇧↑)이거나, F키. ⌃·⌥ 하나만이면 터미널 입력(⌃C 등)·글자 입력과 겹친다
  if (!parts.includes('Cmd') && parts.length < 3 && !/^F\d+$/.test(key)) return '⌘와 함께, 또는 보조키 두 개 이상으로 눌러 주세요 (⌃·⌥ 하나만이면 터미널 입력과 겹쳐요)';
  if (KEY_TAKEN[acc]) return `${keyLabel(acc)}는 '${KEY_TAKEN[acc]}'에 쓰고 있어요`;
  const other = Object.keys(KEY_DEFAULT).find((a) => a !== act && keyOf(a) === acc);
  if (other) return `${keyLabel(acc)}는 '${KEY_NAMES[other]}'에 쓰고 있어요`;
  return null;
}

/* ---------- 설정 창 (⚙︎ · ⌘,) ---------- */
const UI_SIZES = [[0.9, '90%'], [1, '100%'], [1.1, '110%'], [1.25, '125%']];
const setUi = (v) => { st.ui = v; $('app').style.setProperty('--ui', v); };
const POS_ICON = Object.fromEntries([...document.querySelectorAll('#posSeg button')].map((b) => [b.dataset.pos, b.innerHTML]));
const setOpen = () => $('setScrim').classList.contains('on');
let rec = null; // { act, mods, err }
function openSettings() {
  closePalette();
  $('setScrim').classList.add('on');
  renderSettings();
  $('setPanel').focus({ preventScroll: true });
}
function closeSettings() {
  if (rec) stopRec();
  $('setScrim').classList.remove('on');
  if (ovOpen()) $('ovIn').focus({ preventScroll: true });
}
const AUTO_TIP = '마지막으로 쓴 위치·형식을 따라가요';
function seg(name, opts, cur) {
  return `<div class="seg wide" data-seg="${name}">${opts.map(([v, label, icon, tip]) => `<button data-v="${v}" class="${String(v) === String(cur) ? 'on' : ''}"${tip ? ` data-tip="${tip}"` : ''}>${icon || ''}${label}</button>`).join('')}</div>`;
}
function renderSettings() {
  const own = Object.values(st.layouts).filter((l) => DEF_KEYS.some((k) => k in l)).length;
  const keyRow = (a) => {
    const r = rec?.act === a, changed = keyOf(a) !== KEY_DEFAULT[a];
    const chip = r ? `<span class="krec">${rec.mods.map((m) => KEY_SYM[m]).join('') || '키를 누르세요…'}</span>` : `<kbd>${esc(keyLabel(keyOf(a)))}</kbd>`;
    return `<div class="srow"><span class="sl">${KEY_NAMES[a]}</span>
      ${changed && !r ? `<button class="sreset" data-kreset="${a}" title="기본(${keyLabel(KEY_DEFAULT[a])})으로">${mi('x')}</button>` : ''}
      <button class="kchip ${r ? 'rec' : ''}" data-key="${a}" title="눌러서 바꾸기">${chip}</button></div>
      ${r && rec.err ? `<div class="serr">${esc(rec.err)}</div>` : ''}`;
  };
  $('setBody').innerHTML = `
    <div class="sh">터미널</div>
    <div class="sgroup">
      <div class="srow"><span class="sl">처음 위치</span>${seg('pos', [['auto', '적응형', mi('auto'), AUTO_TIP], ['bottom', '아래', POS_ICON.bottom], ['right', '오른쪽', POS_ICON.right], ['float', '플로팅', POS_ICON.float]], st.defs.pos)}</div>
      <div class="srow"><span class="sl">처음 형식</span>${seg('mode', [['auto', '적응형', mi('auto'), AUTO_TIP], ['term', '터미널'], ['chat', '채팅']], st.defs.mode)}</div>
    </div>
    <p class="snote">${st.defs.pos === 'auto' || st.defs.mode === 'auto' ? '적응형: 처음 여는 시스템은 마지막으로 쓴 위치·형식으로 열려요. ' : ''}시스템마다 터미널 헤더에서 따로 바꾼 위치·형식은 그대로 둬요.${own ? ` 따로 정한 시스템 ${own}개 · <button class="slink" id="defsAll">모두 이 기본값으로</button>` : ''}</p>
    <div class="sh">단축키</div>
    <div class="sgroup">${Object.keys(KEY_DEFAULT).map(keyRow).join('')}</div>
    <p class="snote">키를 누르고 새 조합을 누르세요 (esc = 취소). 시스템 1~9 <kbd>⌘1</kbd>~<kbd>⌘9</kbd>와 확대·축소 <kbd>⌘+</kbd><kbd>⌘-</kbd><kbd>⌘0</kbd>는 고정</p>
    <div class="sh">화면</div>
    <div class="sgroup">
      <div class="srow"><span class="sl">화면 모드</span>${seg('theme', [['system', '시스템'], ['light', '라이트'], ['dark', '다크']], st.theme)}</div>
      <div class="srow"><span class="sl">상단 바 크기</span>${seg('ui', UI_SIZES.map(([v, n]) => [v, n]), st.ui)}</div>
    </div>
    <div class="sfoot"><button class="slink" id="setFile">설정 파일 위치 열기</button></div>`;
}
// 처음 위치·형식: 지금 시스템이 따로 정하지 않았으면 바로 따른다
function applyDefs(force) {
  const l = st.layouts[st.active] || {};
  const pos = defOf('pos'), mode = defOf('mode');
  if (st.active && (force || !('pos' in l)) && st.pos !== pos) { if (st.term) setPos(pos, true); else { st.pos = pos; layout(); } }
  if (st.active && (force || !('mode' in l)) && st.mode !== mode) { if (st.term) setMode(mode, true); else { st.mode = mode; syncModeUI(); } }
  save();
}
$('setBody').addEventListener('click', (e) => {
  const sb = e.target.closest('[data-seg] button');
  if (sb) {
    const name = sb.parentElement.dataset.seg, v = sb.dataset.v;
    if (name === 'ui') { setUi(+v); save(); }
    else if (name === 'theme') setTheme(v);
    else { st.defs[name] = v; applyDefs(false); }
    return renderSettings();
  }
  const kc = e.target.closest('[data-key]');
  if (kc) { if (rec?.act === kc.dataset.key) stopRec(); else startRec(kc.dataset.key); return; }
  const kr = e.target.closest('[data-kreset]');
  if (kr) { delete st.keys[kr.dataset.kreset]; save(); applyKeys(); return renderSettings(); }
  if (e.target.closest('#defsAll')) {
    for (const l of Object.values(st.layouts)) for (const k of DEF_KEYS) delete l[k];
    applyDefs(true);
    toast('모든 시스템이 처음 위치·형식을 따라요');
    return renderSettings();
  }
  if (e.target.closest('#setFile')) window.shell.revealSettings();
});
function startRec(act) {
  rec = { act, mods: [], err: null };
  window.shell.recordKeys(true);
  renderSettings();
}
function stopRec() {
  rec = null;
  window.shell.recordKeys(false);
  if (setOpen()) renderSettings();
}
// 키를 고르는 동안 누른 키는 main이 가로채 보내 준다 (메뉴 단축키·페이지로 가지 않는다)
window.shell.onKeyRecorded(({ mods, key, esc: isEsc }) => {
  if (!rec) return;
  if (isEsc && !mods.length) return stopRec();
  if (!key) { rec.mods = mods; rec.err = null; return renderSettings(); }
  const acc = [...mods, key].join('+');
  const err = keyProblem(acc, rec.act);
  if (err) { rec.mods = []; rec.err = err; return renderSettings(); }
  if (acc === KEY_DEFAULT[rec.act]) delete st.keys[rec.act]; else st.keys[rec.act] = acc;
  save();
  applyKeys();
  stopRec();
});
// 새 버전: 상단 바에 '다시 시작' (main이 5초마다 확인)
window.shell.onUpdateReady(() => {
  if (!$('updateBtn').hidden) return;
  $('updateBtn').hidden = false;
  toast('새 버전이 설치됐어요 · 상단 바의 <b>다시 시작</b>');
});
$('updateBtn').onclick = () => { save(); window.shell.applyUpdate(); };
$('setClose').onclick = closeSettings;
$('setScrim').addEventListener('mousedown', (e) => { if (e.target === $('setScrim')) closeSettings(); });
$('setPanel').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeSettings(); } });
// 채팅: 입력창이 아니어도(말풍선을 눌렀을 때 등) esc로 닫는다
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.isComposing || !st.term || st.mode !== 'chat' || $('scrim').classList.contains('on') || setOpen() || cmenu) return;
  if (document.activeElement === chats[st.active]?.input) return; // 입력창은 자동완성 닫기부터 처리한다
  setTerm(false);
});
$('empty').addEventListener('click', (e) => {
  if (e.target.closest('[data-act="openTerm"]')) setTerm(true);
  if (e.target.closest('[data-act="recheck"]') && byId[st.active]) checkServer(byId[st.active]);
  if (e.target.closest('[data-act="restart"]') && byId[st.active]) { delete serverStart[st.active]; checkServer(byId[st.active]); }
  if (e.target.closest('[data-act="takeover"]') && byId[st.active]) { // 여기서 열기: 외부 기기에서 넘겨받는다(그쪽 화면은 닫힌다)
    const id = st.active;
    window.shell.serverClaim(id, true).then(() => { delete serverStart[id]; delete heldBy[id]; dropView(id); renderSide(); checkServer(byId[id]); });
  }
});
$('toggleTerm').onclick = () => setTerm(!st.term);
$('hideTerm').onclick = () => setTerm(false);
$('chatNew').onclick = () => chatReset(st.active);
$('moveSess').onclick = () => moveSession();
$('termSess').addEventListener('click', () => {
  const el = $('termSess'), id = st.active, c = chats[id];
  if (!el.classList.contains('chat') || !c?.sessionId || el.querySelector('input')) return;
  const sid = c.sessionId;
  editName(el, sessionsOf(id).find((x) => x.id === sid)?.title || '', (v) => { if (v != null) renameChat(id, sid, v); el.replaceChildren(); drawTermSess(); });
});
$('chatList').onclick = (e) => { e.stopPropagation(); $('chatMenu').classList.contains('on') ? closeChatMenu() : openChatMenu(); };
$('chatMenu').addEventListener('click', (e) => {
  const row = e.target.closest('.cmi'), act = e.target.closest('[data-act]')?.dataset.act;
  if (!row) return;
  e.stopPropagation();
  if (act === 'new') return chatReset(st.active);
  const sid = row.dataset.sid;
  if (!sid) return;
  if (act === 'name') {
    const id = st.active, t = row.querySelector('.t'), cur = row.dataset.title || '';
    return editName(t, cur, async (v) => { if (v != null) await renameChat(id, sid, v, cur); if ($('chatMenu').classList.contains('on')) openChatMenu(); });
  }
  if (row.querySelector('.name-in')) return;
  if (act === 'copy') { navigator.clipboard.writeText(sid); toast('세션 ID 복사됨 · 터미널에서 <b>claude --resume ID</b>'); return; }
  if (act === 'del') return deleteSession(st.active, sid, row.querySelector('.t')?.textContent || '');
  if (sid !== chats[st.active]?.sessionId) openSession(st.active, sid); else closeChatMenu();
});
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#chatMenu, #chatList')) closeChatMenu(); });
$('modeSeg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setMode(b.dataset.mode); });
$('posSeg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setPos(b.dataset.pos); });
$('scrim').addEventListener('mousedown', (e) => { if (e.target === $('scrim')) closePalette(); });
$('plist').addEventListener('click', (e) => { const it = e.target.closest('.pitem'); if (it) choose(+it.dataset.i); });
$('q').addEventListener('input', filter);
$('q').addEventListener('keydown', (e) => {
  if (e.isComposing) return; // 한글 조합 중 Enter 무시
  if (e.key === 'Escape') { e.stopPropagation(); return closePalette(); } // 전체 보기까지 닫히지 않게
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
  if (action === 'quitHint') return toast('<b>⌘Q</b>를 한 번 더 누르면 Garden이 꺼져요'); // main quitKey
  if (setOpen() && action !== 'settings') return; // 설정 창이 열려 있으면 단축키는 쉰다
  if (action === 'palette') openPalette();
  else if (action === 'settings') setOpen() ? closeSettings() : openSettings();
  else if (action === 'toggleTerm') setTerm(!st.term);
  else if (action === 'reload') reloadView(st.active);
  else if (action === 'print') savePdf(views[st.active]);
  else if (action === 'devtools') views[st.active]?.openDevTools();
  else if (action === 'phoneView') togglePhone();
  else if (action === 'closeTab') { if (st.active) askCloseTab(st.active); }
  else if (action === 'tab') { const id = sideOrder()[arg]; if (id) activate(id); }
  else if (action === 'overview') toggleOverview();
  else if (action === 'overviewClose') closeOverview();
  else if (action === 'zoom') zoom(arg);
  else if (action === 'find') arg ? findStep(arg) : openFind();
  else if (action === 'nav') viewNav(views[st.active], arg);
});
// 앱 화면(상단 바·터미널·채팅) 위에서 누른 마우스 뒤로·앞으로도 지금 대시보드에
document.addEventListener('mouseup', (e) => { if (e.button === 3 || e.button === 4) { e.preventDefault(); viewNav(views[st.active], e.button === 3 ? -1 : 1); } });

/* 미리보기 창 표시: 상단 바 신호등 옆에 따로 뜬 창마다 작은 아이콘(파비콘, 없으면 파일 모양). 올리면 이름,
   누르면 앞의 창은 아이콘으로 접히고 접힌 창은 아이콘에서 펼쳐진다. 접힌 창은 흐리게. 오른쪽 클릭 = 닫기 */
// 아이콘은 5개까지(최근 연 것), 나머지는 '+N'을 누르면 목록으로. 이름표가 잘리지 않게 줄을 스크롤시키지 않는다
const PV_MAX = 5;
let PV_LIST = [];
function pvTip(p) {
  let file = '';
  try { file = decodeURIComponent(fileName((p.url || '').split(/[?#]/)[0])); } catch {}
  return file && p.title && p.title !== file ? `${p.title} · ${file}` : p.title || file || '미리보기';
}
// 아이콘 기준: 파비콘이 있으면 그것, 없으면 종류별(그림은 그 그림을 작게, PDF·글·웹 페이지는 모양으로)
function pvKind(p) {
  if (p.icon) return 'fav';
  const ext = ((p.url || '').split(/[?#]/)[0].split('.').pop() || '').toLowerCase();
  return /^(png|jpe?g|gif|webp|svg|avif|bmp)$/.test(ext) ? 'img' : ext === 'pdf' ? 'pdf' : /^(md|markdown|txt|csv|json|log|ya?ml)$/.test(ext) ? 'text' : 'page';
}
function pvIcon(p) {
  const k = pvKind(p);
  if (k === 'fav' || k === 'img') return `<img src="${esc(k === 'fav' ? p.icon : p.url)}" alt="" draggable="false">`;
  return mi(k === 'pdf' ? 'pdf' : k === 'text' ? 'text' : 'page');
}
/* 시스템마다: 독의 그 시스템 아이콘 바로 뒤에 붙인다(사용자 요청: 그 시스템에서 띄운 창이라는 느낌).
   다른 시스템 것도 그 시스템 옆에 보이고(창은 숨어 있다), 누르면 그 시스템으로 가서 그 창을 앞으로.
   시스템이 독에 없으면(닫음 등) 독 끝(＋ 앞)에 모은다. 독은 다시 그려지므로 renderSide 끝에서도 붙인다 */
function pvGroupHtml(list) {
  const more = list.length > PV_MAX ? list.length - PV_MAX + 1 : 0, show = more ? list.slice(-(PV_MAX - 1)) : list;
  return show.map((p) => {
    const tip = pvTip(p);
    const ico = pvIcon(p) + (p.pinned ? '<i class="pv-pin"></i>' : '');
    return `<button class="pv pv-${pvKind(p)} ${p.shown ? 'shown' : ''} ${p.front ? 'front' : ''}" type="button" data-id="${p.id}" data-name="${esc(tip)}" aria-label="${esc(tip)}">${ico}</button>`;
  }).join('') + (more ? `<button class="pv pv-more" type="button" data-name="미리보기 창 ${more}개 더" data-hide="${list.slice(0, more).map((p) => p.id).join(',')}">+${more}</button>` : '');
}
function placePreviews() {
  if (dockDrag) { dockDirty = true; return; } // 아이콘을 끄는 동안 다시 그리면 드래그가 끊긴다
  const dock = $('dock');
  dock.querySelectorAll('.pvg').forEach((g) => g.remove());
  const by = new Map();
  for (const p of PV_LIST) {
    const k = p.sys && dockEl(p.sys) ? p.sys : '';
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(p);
  }
  for (const [k, list] of by) {
    const g = document.createElement('span');
    g.className = 'pvg' + (k && k !== st.active ? ' away' : '');
    g.dataset.sys = k;
    g.innerHTML = pvGroupHtml(list);
    g.querySelectorAll('img').forEach((im) => im.addEventListener('error', () => { im.outerHTML = mi('file'); }));
    if (k) dockEl(k).after(g); else $('dockAdd').before(g);
  }
}
// 끌어서 정한 순서(창 id). 창은 다시 켜면 남지 않으므로 이번 실행 동안만. 정하지 않은 새 창은 뒤에 연 순서대로
let pvOrder = [];
function pvSorted(list) {
  const r = new Map(pvOrder.map((id, i) => [id, i]));
  return list.map((p, i) => [p, r.has(p.id) ? r.get(p.id) : 1e6 + i]).sort((a, b) => a[1] - b[1]).map(([p]) => p);
}
function drawPreviews(list) {
  pvOrder = pvOrder.filter((id) => list.some((p) => p.id === id));
  PV_LIST = pvSorted(list);
  fileOpenedFromPreviews(list);
  placePreviews();
}
window.shell.onPreviews(drawPreviews);
function pvToggle(id, b, tuck, raise) {
  const r = b.getBoundingClientRect(), z = parseFloat(getComputedStyle(document.querySelector('.titlebar')).zoom) || 1;
  window.shell.previewToggle(id, { x: r.x * z, y: r.y * z, w: r.width * z, h: r.height * z }, tuck, raise);
}
// 다른 시스템의 창: 그 시스템으로 간 뒤(숨어 있던 창이 다시 뜬다) 그 창을 앞으로·펼치기
function pvOpen(id, b) {
  const p = PV_LIST.find((x) => x.id === id);
  const away = p?.sys && p.sys !== st.active && byId[p.sys];
  if (!away && !ovOpen()) return pvToggle(id, b);
  closeOverview(true);
  if (away) activate(p.sys);
  // 전체 보기에서 누르면 숨겨 둔 창들이 다시 뜬 뒤에(closeOverview가 미룬 알림 다음). 독을 다시 그렸으면 새 아이콘 자리로
  setTimeout(() => pvToggle(id, $('dock').querySelector(`.pv[data-id="${id}"]`) || b, false, true));
}
// 창의 노란 버튼·⌘M: 그 창 아이콘(목록에 숨어 있으면 '+N') 자리로 접는다
window.shell.onPreviewTuck((id) => {
  const b = $('dock').querySelector(`.pv[data-id="${id}"]`) || [...$('dock').querySelectorAll('.pv-more')].find((m) => m.dataset.hide.split(',').includes(String(id)));
  if (b) pvToggle(id, b, true);
});
$('dock').addEventListener('click', async (e) => {
  const b = e.target.closest('.pv');
  if (!b) return;
  dockTip(null);
  if (!b.classList.contains('pv-more')) return pvOpen(+b.dataset.id, b);
  const hidden = new Set(b.dataset.hide.split(',').map(Number));
  const id = await popMenu(PV_LIST.filter((p) => hidden.has(p.id)).map((p) => ({ id: String(p.id), label: pvTip(p), icon: 'file' })));
  if (id) pvOpen(+id, b);
});
$('dock').addEventListener('contextmenu', async (e) => {
  const b = e.target.closest('.pv[data-id]');
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  dockTip(null);
  const p = PV_LIST.find((x) => x.id === +b.dataset.id);
  const id = await popMenu([{ id: 'pin', label: p?.pinned ? 'Garden 위 고정 풀기' : 'Garden 위에 고정', icon: 'pin' }, { id: 'close', label: '창 닫기', icon: 'x' }]);
  if (id === 'pin') window.shell.previewPin(+b.dataset.id);
  else if (id === 'close') window.shell.previewClose(+b.dataset.id);
}, true);
/* 끌어서 순서 바꾸기(2026-11-15 사용자 요청): 같은 시스템 묶음 안에서만. 4px 넘게 움직이면 아이콘이 떠올라 커서를 따라오고,
   지나간 아이콘 가운데를 넘으면 자리를 바꾼다(다른 아이콘은 비켜나며 미끄러진다). 놓으면 그 순서를 기억한다.
   위치 계산은 transform에 영향받지 않는 offsetLeft로(비켜나는 중인 아이콘의 원래 자리, 상단 바 CSS zoom과 무관) */
let pvDrag = null, pvDropAt = 0;
$('dock').addEventListener('pointerdown', (e) => {
  const b = e.button === 0 && !e.ctrlKey && e.target.closest('.pv[data-id]');
  if (!b || dockDrag || b.parentElement.querySelectorAll('.pv[data-id]').length < 2) return;
  const r = b.getBoundingClientRect(), zf = r.width / b.offsetWidth || 1;
  pvDrag = { b, g: b.parentElement, pid: e.pointerId, x0: e.clientX, zf, off0: b.offsetLeft, grab: (e.clientX - r.left) / zf, on: false };
});
function pvDragMove(e) {
  const d = pvDrag;
  if (!d || e.pointerId !== d.pid) return;
  if (!d.on) {
    if (Math.abs(e.clientX - d.x0) < 4) return;
    d.on = true;
    dockDrag = true;
    dockTip(null);
    d.g.classList.add('dragging');
    d.b.classList.add('drag');
  }
  const P = d.off0 + d.grab + (e.clientX - d.x0) / d.zf; // 커서 자리(offsetLeft 기준)
  const all = [...d.g.querySelectorAll('.pv[data-id]')], sibs = all.filter((x) => x !== d.b);
  const before = sibs.find((x) => x.offsetLeft + x.offsetWidth / 2 > P) || null;
  if (before ? d.b.nextElementSibling !== before : all.at(-1) !== d.b) {
    const was = new Map(sibs.map((x) => [x, x.offsetLeft]));
    if (before) before.before(d.b); else sibs.at(-1).after(d.b);
    for (const x of sibs) { // 비켜나기(FLIP)
      const dx = was.get(x) - x.offsetLeft;
      if (!dx) continue;
      x.style.transition = 'none';
      x.style.transform = `translateX(${dx}px)`;
      void x.offsetWidth;
      x.style.transition = x.style.transform = '';
    }
  }
  const lo = Math.min(...all.map((x) => x.offsetLeft)) - d.b.offsetLeft;
  const hi = Math.max(...all.map((x) => x.offsetLeft)) - d.b.offsetLeft;
  const tx = Math.max(lo - 4, Math.min(hi + 4, P - d.grab - d.b.offsetLeft));
  d.b.style.transform = `translateX(${tx}px) scale(1.1)`;
}
function pvDragEnd(e, cancel) {
  const d = pvDrag;
  if (!d || e.pointerId !== d.pid) return;
  pvDrag = null;
  if (!d.on) return;
  pvDropAt = Date.now();
  if (!cancel) {
    // 이 묶음의 새 순서('+N'에 숨은 것은 앞)를 전체 순서 속 그 묶음 자리들에 차례로 넣는다
    const hid = (d.g.querySelector('.pv-more')?.dataset.hide || '').split(',').filter(Boolean).map(Number);
    const mine = [...hid, ...[...d.g.querySelectorAll('.pv[data-id]')].map((x) => +x.dataset.id)];
    const set = new Set(mine);
    let k = 0;
    pvOrder = PV_LIST.map((p) => (set.has(p.id) ? mine[k++] : p.id));
    PV_LIST = pvSorted(PV_LIST);
  }
  d.b.classList.remove('drag');
  d.b.classList.add('drop');
  d.b.style.transform = '';
  setTimeout(() => {
    dockDrag = null;
    if (dockDirty) { dockDirty = false; renderSide(); } else placePreviews();
  }, 160);
}
window.addEventListener('pointermove', pvDragMove);
window.addEventListener('pointerup', (e) => pvDragEnd(e, false));
window.addEventListener('pointercancel', (e) => pvDragEnd(e, true));
// 끌고 놓은 직후의 click은 창 열기·접기로 보지 않는다
$('dock').addEventListener('click', (e) => { if (Date.now() - pvDropAt < 400 && e.target.closest('.pv')) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);

// Garden이 앞에 없을 때(다른 앱·최소화·숨김)는 터미널 출력을 모아 1초에 한 번 그린다(2026-11-22 사용자 요청: 발열).
// Claude Code의 진행 표시는 0.05초마다 한 줄을 다시 써서, 아무도 안 보는 동안에도 Garden CPU 약 7.5%를 썼다(1초에 한 번이면 약 1.9%).
// 내용·순서는 그대로고 늦어도 1초다. 돌아오면 바로 다 그린다
let ptyAway = false, ptyFlush = null;
const ptyHeld = new Map();
function flushPty() {
  for (const [id, chunks] of ptyHeld) terms[id]?.term.write(chunks.join(''));
  ptyHeld.clear();
}
window.shell.onAway((away) => {
  ptyAway = away;
  clearInterval(ptyFlush);
  if (away) ptyFlush = setInterval(flushPty, 1000);
  else flushPty();
});
window.shell.onPtyData((id, data) => {
  const ta = terms[id];
  if (ta?.attaching) { ta.attaching.push(data); markBusy(id); return; }
  if (ptyAway) (ptyHeld.get(id) || ptyHeld.set(id, []).get(id)).push(data);
  else terms[id]?.term.write(data);
  markBusy(id);
});
window.shell.onPtyReplay((id, data) => {
  const t = terms[id];
  if (!t) return;
  t.attaching = null; // 붙는 동안 모은 출력은 지난 화면 안에 들어 있다
  t.replaying = true;
  t.term.write(data, () => setTimeout(() => { t.replaying = false; }, 60));
});
window.shell.onChatEvent(onChatEvent);
window.shell.onChatExit(onChatExit);
window.shell.onChatAnswered(onChatAnswered);
window.shell.onChatFollowEnd(onChatFollowEnd);
window.shell.onChatPhone(onChatPhone);
// 보고 있는 대화가 폰이 가진 것인지 3초마다(알림을 놓쳐도 보기 모드로)
setInterval(() => {
  const c = chats[st.active];
  if (c && st.term && st.mode === 'chat' && !c.follow && !c.sending && c.sessionId && !document.hidden) followConv(c);
}, 3000);
window.shell.onPtyExit((id, code) => {
  const t = terms[id];
  if (!t) return;
  t.dead = true;
  if (ptyHeld.has(id)) { t.term.write(ptyHeld.get(id).join('')); ptyHeld.delete(id); } // 모아 둔 출력이 종료 안내보다 먼저
  t.term.write(`\r\n\x1b[2m[셸 종료: ${code}] Enter 를 누르면 다시 시작합니다\x1b[0m\r\n`);
  if (id === st.active) $('termProj').classList.add('dead');
});

let metaTimer;
window.shell.onFileChanged((id, name) => {
  reloadView(id, id === st.active ? `<b>${esc(name)}</b> 변경 감지 · 새로고침됨` : null);
  clearTimeout(metaTimer);
  metaTimer = setTimeout(loadMeta, 1500); // 갱신 시각·할 일 수가 바뀌었을 수 있다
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
// mode: 'move' 또는 크기 조절 방향(n s e w ne nw se sw). 위·왼쪽 변을 끌면 반대쪽 변은 제자리에
const RESIZE_CURSOR = { n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize' };
function startFloatDrag(e, mode) {
  e.preventDefault();
  const f0 = { ...clampFloat() }, x0 = e.clientX, y0 = e.clientY;
  document.body.classList.add('dragging', mode === 'move' ? 'moving' : 'sizing');
  document.body.style.setProperty('--drag-cursor', RESIZE_CURSOR[mode] || 'grabbing');
  const move = (ev) => {
    const dx = ev.clientX - x0, dy = ev.clientY - y0;
    if (mode === 'move') { st.float = { ...f0, x: f0.x + dx, y: f0.y + dy }; return layout(); }
    const f = { ...f0 };
    if (mode.includes('e')) f.w = Math.max(320, f0.w + dx);
    if (mode.includes('s')) f.h = Math.max(160, f0.h + dy);
    if (mode.includes('w')) { f.w = Math.max(320, f0.w - dx); f.x = f0.x + f0.w - f.w; }
    if (mode.includes('n')) { f.h = Math.max(160, f0.h - dy); f.y = f0.y + f0.h - f.h; }
    st.float = f;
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
document.querySelectorAll('.fgrip').forEach((g) => g.addEventListener('mousedown', (e) => startFloatDrag(e, g.dataset.dir)));
window.addEventListener('resize', () => { if (st.pos === 'float') layout(); });

// 터미널 영역 크기가 바뀌면 xterm·pty 크기도 맞춘다
let fitRaf;
new ResizeObserver(() => {
  cancelAnimationFrame(fitRaf);
  fitRaf = requestAnimationFrame(() => safeFit(terms[st.active]));
}).observe($('termBody'));

/* ---------- 시작 ---------- */

(async () => {
  // xterm은 만들 때 글자 칸 크기를 잰다. 글꼴이 늦게 오면 다른 글꼴로 재므로 먼저 올려 둔다
  await Promise.all(['400', '700'].map((w) => document.fonts.load(`${w} 13px D2Coding`))).catch(() => {});
  setTheme(st.theme);
  setUi(st.ui || 1);
  applyKeys();
  st.term = false; // 앱을 켤 때 터미널은 닫힌 채로
  $('termBody').style.setProperty('--chat-font', st.termFont + 'px');
  setSystems(await window.shell.systems());
  Object.assign(termHeldBy, await window.shell.termHolders().catch(() => ({}))); // 앱이 꺼진 동안 폰이 잡은 터미널
  // 앱을 끈 동안에도 답하던 채팅: 먼저 받아 대화 번호를 그 뒤로 올려 둔다(새로 만드는 대화가 같은 키를 쓰지 않게)
  const liveChats = await window.shell.chatLive().catch(() => []);
  for (const x of liveChats) convSeq = Math.max(convSeq, Number(String(x.key).match(/~c(\d+)$/)?.[1]) || 0);
  TREE = await window.shell.sidebar();
  THUMBS = await window.shell.thumbAll().catch(() => ({}));
  st.open = st.open.filter((id) => byId[id]);
  if (!st.open.length) st.open = DEFAULT.open.filter((id) => byId[id]);
  if (!byId[st.active]) st.active = st.open[0] || null;
  if (st.active) loadLayout(st.active);
  syncModeUI();
  render();
  loadMeta();
  setInterval(loadMeta, 60000); // 할 일 수·갱신 시각
  await reattachChats(liveChats).catch(() => {});
  const go = await window.shell.trayPending().catch(() => null); // 앱이 꺼져 있을 때 Gate 패널에서 누른 Claude 줄
  if (go && byId[go.id]) goClaude(go.id, go.st);
})();
/* 앱을 끈 동안에도 답하던 채팅(채팅 호스트가 든다, 6-1c)에 다시 붙는다: 기록을 그 요청 앞까지 되살린 뒤 이번 답을 다시 그린다.
   다시 켤 때 이어 볼 대화(st.chats)면 그 시스템의 지금 대화로, 아니면 뒤에서 도는 대화로(끝나면 '끝남') */
async function reattachChats(live) {
  for (const x of live) {
    const s = byId[x.sys];
    if (!s || convs[x.key]) continue;
    const c = newConv(s, x.sessionId, { key: x.key, cut: Math.max(1, x.users || 0) });
    if (!chats[s.id] && (!st.chats[s.id] || st.chats[s.id] === x.sessionId)) chats[s.id] = c;
    await c.loaded;
    setSending(c, true);
    if (chats[s.id] === c && st.active === s.id && st.mode === 'chat') showTerm();
    await window.shell.chatReplay(x.key).catch(() => {});
    c.reattach = 0;
  }
  if (live.length) renderSide();
}
