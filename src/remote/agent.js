// Garden Gate의 문(늘 켜짐, 메뉴 막대 앱 Garden Gate가 띄운다): 시스템 서버를 켜고 끄고, 아이폰 입구를 맡는다. Garden 앱과 따로 macOS 로그인 항목으로 돈다.
// 2026-11-24 사용자 결정: 문이 맨 위에서 맥 앱과 폰을 둘 다 받는다(아파트 관리실). 문은 늘 작게 돌고(앱을 끄면 저전력), 앱을 켜면 맥 위주로.
// '아이폰 연결'은 문을 만들고 없애는 스위치가 아니라 폰 입구(문의 HTTP와 Tailscale Serve)만 열고 닫는 스위치다(cfg.enabled).
// 실행: ELECTRON_RUN_AS_NODE=1 <Garden 실행 파일> src/remote/agent.js <userData>  (Electron 기능은 쓰지 않는 순수 Node)
//
// 서버의 주인은 문 하나다(앱과 문이 따로 켜면 같은 서버가 둘 뜨거나, 한쪽이 끄면 다른 쪽 화면이 깨진다).
// 앱은 제어 소켓(userData/remote/agent.sock)으로 "이 시스템 볼게(start) / 이제 안 봐(release)"만 알린다.
// 서버는 맥이 보거나(앱이 start하고 release 전) 폰이 10분 안에 썼으면 켜 두고, 둘 다 아니면 끈다.
// 앱이 꺼지거나 죽어 소켓이 끊기면 그 앱이 보던 것은 모두 release로 친다.
'use strict';
const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');
const settings = require('../settings');
const { createServers, probe } = require('../servers');
const { createDoor, guardText } = require('./door');
const { createTermClient } = require('../termclient');
const { execFile } = require('child_process');
const remote = require('./connect');
const qrcode = (() => { try { return require('qrcode-generator'); } catch { return null; } })();

const userData = process.argv[2];
if (!userData) { console.error('userData 경로가 필요해요'); process.exit(2); }
const rDir = path.join(userData, 'remote');
fs.mkdirSync(rDir, { recursive: true, mode: 0o700 });
const cfgFile = path.join(rDir, 'config.json');
const sockFile = path.join(rDir, 'agent.sock');
const NO_SERVE = process.env.GARDEN_DOOR_NO_SERVE === '1'; // 시험할 때: Tailscale 설정을 건드리지 않는다
// 외부 기기가 마지막으로 본 뒤 이만큼 켜 둔다(2026-11-24 사용자 결정: 맥의 '30분 안 보면 내림'과 같게, 널널하게. 처음엔 마지막 요청 뒤 10분)
const PHONE_IDLE = 30 * 60e3;
const VIEW_NOW = 5 * 60e3; // '지금 보고 있음'(끌 때 묻는 기준): 5분 안에 봤다
const seenMac = new Map(); // 시스템 id → 맥에서 사람이 마지막으로 본 시각(맥 앱이 알린다)
// 그 시스템에서 Claude가 일하는 중(작업 중·기다림)이면 끄지 않는다: 일이 끝나자마자 폰에서 결과를 보게(앱이 보낸 현황)
const claudeOn = (id) => !!trayData?.rows?.some((r) => r.id === id && (r.st === 'busy' || r.st === 'wait'));
const log = (...a) => console.log(new Date().toISOString(), ...a);

// 빌드 시각: 앱이 자기 것과 비교해 다르면 문을 새 코드로 다시 켠다
let BUILD = 0;
try { BUILD = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'build.json'), 'utf8')).builtAt || 0; } catch {}

let cfg = { enabled: false, doorPort: 47099, phonePorts: {}, served: [] }; // enabled = 폰 입구가 열려 있음
try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(cfgFile, 'utf8')) }; } catch {}
const saveCfg = () => {
  const tmp = cfgFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, cfgFile);
};

settings.initReadOnly(userData); // 읽기만 한다(로그인 직후 OneDrive가 준비 전일 수 있다)
const env = () => {
  const e = { ...process.env, LANG: 'ko_KR.UTF-8', TERM: 'xterm-256color' };
  for (const k of Object.keys(e)) if (k.startsWith('ELECTRON_') || k.startsWith('GARDEN_DOOR_')) delete e[k];
  return e;
};
const servers = createServers({ portsFile: path.join(userData, 'system-ports.json'), env });
const systemOf = (id) => settings.systems().find((s) => s.id === id);
const serverSystems = () => settings.systems().filter((s) => s.kind === 'server' && s.exists);
const phoneSystems = () => serverSystems().filter((s) => cfg.phonePorts[s.id]).map((s) => ({ id: s.id, name: s.name, port: cfg.phonePorts[s.id] }));

// 켜져 있으면 맥 쪽 포트를. 문이 켠 것·.server.json·그 시스템의 고정 포트에 누가 듣고 있으면 그것을 쓴다
// (앱이 '아이폰 연결'을 켜기 전에 켠 서버가 아직 돌 수 있다: 같은 시스템을 두 번 띄우지 않게)
async function running(s) {
  const o = servers.owned.get(s.id);
  if (o && o.proc.exitCode === null && !o.proc.killed) return o.port;
  const url = servers.serverUrl(s);
  if (url) { try { return Number(new URL(url).port) || null; } catch {} }
  const known = servers.portMap()[s.id];
  if (known && (await probe(`http://localhost:${known}/`))) return known;
  return null;
}
// 외부 기기가 열 때. 열 안전장치가 걸렸으면 { guard }(문이 503 안내 화면으로).
// 누가 직접 끈 서버는 여는 동작(nav: 화면 열기·새로고침)으로만 다시 켠다: 열어 둔 화면이 1분마다 보내는 신호로 슬그머니 다시 켜지면 끈 게 소용없다
async function ensure(id, nav) {
  const s = systemOf(id);
  if (!s || s.kind !== 'server' || !s.exists) return null;
  if (guard?.level === 'stop') return { guard };
  if (offBy.has(id)) { if (!nav) return { off: offBy.get(id) }; offBy.delete(id); }
  let p = await running(s);
  if (!p) {
    if (guard) return { guard }; // 뜨겁거나 배터리가 거의 없으면 새로 켜지 않는다(켜져 있는 것은 그대로 쓴다)
    const r = await servers.start(s);
    if (!r.ok) { log('서버를 켜지 못함', id, r.out); return null; }
    startedBy.set(id, 'phone');
    p = await running(s);
  }
  applyBg(id);
  return p;
}
const startedBy = new Map(); // 시스템 id → 누가 켰나('phone'·'mac'). 맥 앱이 폰이 켠 서버로 탭을 저절로 열지 않게

// ---------- 한 시스템은 한 곳에서만(2026-11-24 사용자 결정) ----------
// 맥과 외부 기기에서 같은 시스템 화면이 동시에 열려 있으면, 한쪽의 옛 화면이 다른 쪽에서 고친 것을 덮어쓸 수 있다.
// 시스템마다 고치지 않고 Garden에서 막는다: 연 곳이 그 시스템을 잡고(holder), 다른 곳에서 열면 넘겨받는다.
// 잡은 쪽이 지금 안 보고 있으면(5분) 묻지 않고 넘기고, 보고 있으면 한 번 묻는다. 넘겨준 쪽은 화면만 닫힌다(서버는 그대로)
const holder = new Map(); // 시스템 id → { who: 'mac' | 'ext:<기기 id>', name }
const viewingNow = (id, who) => (who === 'mac' ? usedByMac(id) && Date.now() - (seenMac.get(id) || 0) < VIEW_NOW : door.inUse(id, VIEW_NOW));
function claim(id, who, name, force) {
  const h = holder.get(id);
  if (!h || h.who === who) {
    holder.set(id, { who, name });
    if (who === 'mac') seenMac.set(id, Date.now()); // 맥은 사람이 볼 때만 잡는다 → 잡는 순간 '보는 중'(1분마다 오는 seen을 기다리면 막 연 시스템을 폰이 묻지 않고 가져갔다)
    return { ok: true, changed: false };
  }
  if (!force && viewingNow(id, h.who)) return { ok: false, ask: `${h.name}에서 보고 있어요`, by: h.name };
  holder.set(id, { who, name });
  if (who === 'mac') seenMac.set(id, Date.now()); // 잡은 순간부터 '보는 중': 넘겨받자마자 반대편이 묻지도 않고 되가져가지 않게(폰 쪽은 문이 적는다)
  log('넘겨받음', id, h.name, '→', name);
  door.log({ ev: 'handover', sys: id, from: h.name, to: name });
  if (h.who === 'mac') broadcast({ ev: 'taken', d: { id, by: name } }, 'app'); // 맥 화면: 대시보드 칸만 닫고 '○○로 넘어갔어요'
  return { ok: true, changed: true }; // changed = 다른 곳에서 쓰다 넘어옴 → 새로 읽기
}
const unhold = (id) => holder.delete(id); // 서버가 꺼지면 아무도 안 잡음
const offBy = new Map(); // 시스템 id → 누가 직접 껐나('맥'·'외부 기기'). 다시 여는 동작이 오면 지운다

// ---------- 맥 상태·모드·열 안전장치(5-2) ----------
// 2026-11-24 사용자 결정: 맥에서 쓰든 외부 기기에서 쓰든 규칙은 같고, 나누는 것은 맥 상태뿐이다(누가 접속했나로 차별하지 않는다).
// Garden Gate가 덮개·배터리·열(macOS thermalState)·저전력 모드·사람이 쓰는 중(active: 입력 5분 안·잠금 아님)을 알려 준다(mac).
//   모드: 절약 = 아무도 안 쓰고 배터리로 돌 때(가방 속), 또는 저전력 모드 → 모든 서버를 저전력 코어로. 그 밖은 보통
//         (덮개로는 나누지 않는다: 외부 모니터로 덮개를 닫고 쓰거나, 충전기를 꽂아 두고 밖에서 폰으로 쓴다)
//   열 안전장치: 아무도 맥을 안 쓸 때만(맥 앞에 사람이 있으면 사람이 판단, 뜨거워지면 macOS도 알아서 줄인다)
//     hold = 서버를 새로 켜지 않음(뜨거움 serious, 또는 전원 없이 배터리 10% 이하)
//     stop = 서버를 다 끄고 새로 켜지 않음(아주 뜨거움 critical)
let mac = null, guard = null;
const attended = () => !mac || mac.active !== false; // 모르면(Gate 없음) 쓰는 중으로
const onPower = () => !mac?.battery || !!mac.battery.ac; // 배터리가 없는 맥(데스크톱)은 늘 전원
const saving = () => !!mac && ((!attended() && !onPower()) || !!mac.lowPower);
function guardOf(m) {
  if (!m || m.active !== false) return null;
  if (m.thermal === 'critical') return { level: 'stop', why: '맥이 아주 뜨거워요' };
  if (m.thermal === 'serious') return { level: 'hold', why: '맥이 뜨거워요' };
  const b = m.battery;
  if (b && !b.ac && b.pct <= 10) return { level: 'hold', why: `맥 배터리가 ${b.pct}% 남았어요` };
  return null;
}
// 절약 모드면 서버를 저전력 코어로(taskpolicy -b = PRIO_DARWIN_BG: E코어·디스크 뒤로), 보통이면 되돌린다(-B)
const bgPid = new Map(); // 시스템 id → 낮춰 둔 pid
function setBg(id, on) {
  const o = servers.owned.get(id), pid = o && o.proc.exitCode === null && !o.proc.killed ? o.proc.pid : null;
  if (!pid) { bgPid.delete(id); return; } // 문이 켠 서버만(.server.json·고정 주소 서버는 남의 것)
  if (on === (bgPid.get(id) === pid)) return;
  if (on) bgPid.set(id, pid); else bgPid.delete(id);
  execFile('/usr/sbin/taskpolicy', [on ? '-b' : '-B', '-p', String(pid)], (e) => { if (e) log('taskpolicy 실패', id, e.message); });
}
const applyBg = (id) => setBg(id, saving());
const applyAllBg = () => { for (const id of servers.owned.keys()) applyBg(id); };

// ---------- 문 ----------
let ts = { installed: false, running: false, host: null }, err = '', doorUp = false, reconciled = '';
/* ---------- 폰 터미널(원격 접속 6-2a) ----------
   폰이 맥의 Garden 터미널을 본다: 문이 터미널 호스트(term.sock)에 붙어 지난 화면(replay)과 이어지는 출력을 폰에 흘려 준다(door의 SSE).
   이어 쓰는 곳은 한 번에 한 곳(2026-11-24 사용자 결정): 폰에서 '여기서 이어 하기' → 터미널 크기를 폰에 맞추고 맥 터미널엔 '폰에서 쓰는 중'.
   맥에서 '맥에서 이어 하기'(termBack) → 맥 크기로 돌아간다. 폰이 보는 동안만 붙어 있고, 다 떠나면 1분 뒤 끊는다(호스트가 쉴 수 있게).
   소켓이 없으면(터미널이 하나도 없음) 붙지 않는다: 문이 호스트를 새로 띄우지 않게 */
const TERM_SOCK = path.join(rDir, 'term.sock');
const tSubs = new Map(); // 터미널(시스템 id) → Set(fn(ev, d, n))
const tHold = new Map(); // 터미널 → { dev, name } 외부 기기가 이어 쓰는 중(없으면 맥)
const tSize = new Map(); // 터미널 → 'cols×rows' 마지막으로 알린 크기
let termc = null, tPoll = null, tClose = null;
function tEmit(tid, ev, d, n) { for (const f of tSubs.get(tid) || []) { try { f(ev, d, n); } catch {} } }
function termClient() {
  clearTimeout(tClose);
  if (!termc) termc = createTermClient({ sockPath: TERM_SOCK, onData: (tid, d, n) => tEmit(tid, 'data', d, n), onExit: (tid) => { tEmit(tid, 'exit'); if (tHold.delete(tid)) holdChanged(tid); }, log });
  return termc;
}
async function termCall(m, ...a) {
  if (!fs.existsSync(TERM_SOCK)) throw new Error('터미널이 없어요');
  return termClient().call(m, ...a);
}
function holdChanged(tid) {
  const h = tHold.get(tid) || null;
  tEmit(tid, 'held', h);
  broadcast({ ev: 'term', d: { tid, by: h?.name || null } }, 'app'); // 맥 터미널에 '폰에서 쓰는 중'을 덮거나 걷는다
}
// 그 시스템의 Claude(터미널 쪽, 채팅·claude agents 세션 제외) 상태: 세션 파일로
function termClaude() {
  const sys = settings.systems().filter((s) => s.exists), out = {};
  let files = [];
  try { files = fs.readdirSync(SESS_DIR).filter((f) => /^\d+\.json$/.test(f)); } catch {}
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(SESS_DIR, f), 'utf8')); } catch { continue; }
    if (!j?.pid || !j.cwd || j.entrypoint === 'sdk-cli' || j.kind === 'bg' || !pidAlive(j.pid)) continue;
    const s = sys.filter((x) => j.cwd === x.cwd || j.cwd.startsWith(x.cwd + '/')).sort((a, b) => b.cwd.length - a.cwd.length)[0];
    if (!s) continue;
    const st = j.status === 'busy' ? 'busy' : j.status === 'waiting' ? 'wait' : 'idle', rank = { wait: 3, busy: 2, idle: 1 };
    if (!out[s.id] || rank[st] > rank[out[s.id].st]) out[s.id] = { st, why: WAIT_WHY[j.waitingFor] || null, since: j.statusUpdatedAt || null };
  }
  return out;
}
const terms = {
  async list() {
    if (!fs.existsSync(TERM_SOCK)) return [];
    const list = (await termCall('list').catch(() => null)) || [];
    const sys = new Map(settings.systems().map((x) => [x.id, x])), icons = Object.fromEntries(systemsInfo().map((x) => [x.id, x.icon])), cl = termClaude();
    termIdle();
    return list.filter((t) => sys.has(t.tid)).map((t) => ({ sys: t.tid, name: sys.get(t.tid).name, icon: icons[t.tid] || null, cols: t.cols, rows: t.rows, claude: cl[t.tid] || null, hold: tHold.get(t.tid) || null }));
  },
  // 지난 화면 + 이어지는 출력. 출력은 붙자마자 모으다가, 지난 화면을 받은 답보다 뒤에 온 것만 넘긴다(callAt의 ev)
  async open(tid, fn) {
    if (!fs.existsSync(TERM_SOCK)) return null;
    const early = [], tmp = (ev, d, n) => early.push([ev, d, n]);
    const set = tSubs.get(tid) || tSubs.set(tid, new Set()).get(tid);
    set.add(tmp);
    const off = () => { set.delete(tmp); set.delete(fn); if (!set.size) tSubs.delete(tid); termIdle(); };
    try {
      const t = ((await termCall('list')) || []).find((x) => x.tid === tid);
      if (!t) { off(); return null; }
      const { r, ev } = await termClient().callAt('open', tid, {}); // 크기를 주지 않으면 맥 화면을 건드리지 않는다(어느 버전의 호스트든)
      if (!r?.existed) { termCall('kill', tid).catch(() => {}); off(); return null; } // 그 사이 터미널이 끝났는데 새로 띄워졌다
      set.delete(tmp);
      set.add(fn);
      for (const [e, d, n] of early) if (e !== 'data' || n > ev) fn(e, d, n);
      tSize.set(tid, `${t.cols}×${t.rows}`);
      termPoll();
      return { cols: t.cols, rows: t.rows, replay: r.replay || '', hold: tHold.get(tid) || null, off };
    } catch (e) { off(); log('폰 터미널을 열지 못함', tid, e.message); return null; }
  },
  async write(tid, devId, data) {
    if (tHold.get(tid)?.dev !== devId) return { ok: false, why: '맥에서 쓰는 중이에요 · 여기서 이어 하기를 눌러 주세요' };
    await termCall('write', tid, String(data).slice(0, 64 * 1024));
    return { ok: true };
  },
  // 외부 기기에서 터미널 켜기(2026-11-25 사용자 피드백: 꺼져 있으면 '맥에서 켜 두라'는 막다른 화면이었다. 맥과 같은 규칙으로 어디서든 켠다).
  // 맥 앱과 같은 셸: 그 시스템 폴더에서 zsh -l, 한글·256색, Garden open 연동(맥 앱이 만든 userData/shell이 있으면). 폰 크기로 켜고 폰이 잡는다.
  // 이미 있으면 켜지 않고 이어 쓰기만. 맥에서 그 시스템의 터미널을 열면 붙어서 '폰에서 쓰는 중'이 보인다
  holder: (tid) => tHold.get(tid) || null,
  async start(tid, devId, name, cols, rows, dark) {
    cols = Math.round(Number(cols)); rows = Math.round(Number(rows));
    if (!(cols >= 20 && cols <= 400 && rows >= 5 && rows <= 200)) return { ok: false, why: '화면 크기를 읽지 못했어요' };
    const s = settings.systems().find((x) => x.id === tid && x.exists);
    if (!s) return { ok: false, why: '없는 시스템이에요' };
    if (fs.existsSync(TERM_SOCK) && ((await termCall('list').catch(() => null)) || []).some((t) => t.tid === tid)) return terms.take(tid, devId, name, cols, rows);
    const r = await termClient().call('open', tid, { cwd: s.cwd, env: termEnv(tid, dark), cols, rows, file: '/bin/zsh', args: ['-l'] }); // 호스트가 없으면 띄운다
    if (!r?.pid) return { ok: false, why: '터미널을 켜지 못했어요' };
    log('외부 기기에서 터미널을 켬', tid, name);
    tHold.set(tid, { dev: devId, name });
    holdChanged(tid);
    return { ok: true, started: true };
  },
  // 여기서 이어 하기(폰 크기로). 이미 이 기기가 잡고 있으면 크기만 맞춘다(키보드가 뜨고 질 때)
  async take(tid, devId, name, cols, rows) {
    cols = Math.round(Number(cols)); rows = Math.round(Number(rows));
    if (!(cols >= 20 && cols <= 400 && rows >= 5 && rows <= 200)) return { ok: false, why: '화면 크기를 읽지 못했어요' };
    const t = ((await termCall('list').catch(() => null)) || []).find((x) => x.tid === tid);
    if (!t) return { ok: false, why: '터미널이 없어요' };
    const was = tHold.get(tid);
    tHold.set(tid, { dev: devId, name });
    await termCall('resize', tid, cols, rows);
    if (was?.dev !== devId) { log('폰에서 터미널을 이어 씀', tid, name); holdChanged(tid); }
    return { ok: true };
  },
};
// 외부 기기에서 켜는 터미널의 환경: 맥 앱(main.js shellEnv·gardenEnv)과 같게
function termEnv(id, dark) {
  const env = { ...process.env, LANG: 'ko_KR.UTF-8', TERM: 'xterm-256color', COLORTERM: 'truecolor', COLORFGBG: dark ? '15;0' : '0;15' };
  for (const k of Object.keys(env)) if (k.startsWith('ELECTRON_') || /^(CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_PID|CLAUDE_EFFORT)$/.test(k) || /^npm_/i.test(k)) delete env[k];
  const root = path.join(userData, 'shell');
  if (fs.existsSync(path.join(root, 'zdot', '.zlogin'))) {
    env.GARDEN_USER_ZDOTDIR = env.ZDOTDIR || os.homedir();
    env.ZDOTDIR = path.join(root, 'zdot');
    env.GARDEN_BIN = path.join(root, 'bin');
    env.GARDEN_SOCK = path.join(root, 'open.sock');
    env.GARDEN_SYS = String(id);
    env.BROWSER = path.join(root, 'bin', 'open');
  }
  return env;
}
// 폰이 보는 동안: 맥에서 창 크기를 바꾸면 폰 화면도 그 크기로(1.5초마다 호스트의 목록을 본다)
function termPoll() {
  if (tPoll) return;
  tPoll = setInterval(async () => {
    if (!tSubs.size) { clearInterval(tPoll); tPoll = null; return; }
    const list = (await termCall('list').catch(() => null)) || [];
    for (const t of list) {
      if (!tSubs.has(t.tid)) continue;
      const k = `${t.cols}×${t.rows}`;
      if (tSize.get(t.tid) !== k) { tSize.set(t.tid, k); tEmit(t.tid, 'size', { cols: t.cols, rows: t.rows }); }
    }
  }, 1500);
  tPoll.unref?.();
}
function termIdle() {
  if (tSubs.size) return;
  clearTimeout(tClose);
  tClose = setTimeout(() => { if (!tSubs.size && termc) { termc.close(); termc = null; } }, 60e3);
}
// 폰에 줄 xterm(맥 터미널과 같은 판)·글꼴(D2Coding: 한글이 정확히 두 칸)
const TERM_ASSETS = (() => {
  const r = (m) => { try { return require.resolve(m); } catch { return null; } };
  return {
    'xterm.js': [r('@xterm/xterm/lib/xterm.js'), 'text/javascript'],
    'xterm.css': [r('@xterm/xterm/css/xterm.css'), 'text/css'],
    'addon-fit.js': [r('@xterm/addon-fit/lib/addon-fit.js'), 'text/javascript'],
    'addon-unicode11.js': [r('@xterm/addon-unicode11/lib/addon-unicode11.js'), 'text/javascript'],
    'D2Coding.ttf': [path.join(__dirname, '..', 'renderer', 'fonts', 'D2Coding.ttf'), 'font/ttf'],
  };
})();

const door = createDoor({
  dataDir: rDir,
  terms,
  verifyMs: () => (Number(cfg.verifyMinutes) > 0 ? Number(cfg.verifyMinutes) : 10) * 60e3, // Face ID 한 번으로 다시 묻지 않는 시간(마지막으로 쓴 때부터). config.json의 verifyMinutes
  termAssets: TERM_ASSETS,
  host: () => ts.host,
  systems: phoneSystems,
  ensure,
  macState: () => ({ mac, guard, mode: saving() ? 'save' : 'normal' }),
  homeInfo: () => homeInfo(),
  claim: (id, devId, name, force) => claim(id, 'ext:' + devId, name, force),
  holderOf: (id) => holder.get(id) || null,
  // 외부 기기에서 끄기: 맥과 같은 규칙. 맥에서 보고 있거나 Claude가 일하는 중이면 먼저 묻고(confirm 없이 오면 ask), 끄면 맥 화면에 '꺼졌어요 · 다시 켜기'
  stop: async (id, confirm) => {
    const ask = [usedByMac(id) && Date.now() - (seenMac.get(id) || 0) < VIEW_NOW && '맥에서 보고 있어요 · 끄면 맥 화면도 꺼져요', claudeOn(id) && 'Claude가 이 시스템에서 일하는 중이에요 · 서버를 꺼도 Claude 일은 계속돼요'].filter(Boolean);
    if (ask.length && !confirm) return { ok: false, ask };
    macUse.delete(id);
    offBy.set(id, '외부 기기');
    const s = systemOf(id);
    if (s && servers.owned.has(id)) { log('서버 끔(외부 기기에서)', id); unhold(id); await servers.stop(s); }
    broadcast({ ev: 'stopped', d: { id, by: '외부 기기' } }, 'app');
    return { ok: true };
  },
  phonePage: path.join(__dirname, 'phone.html'),
  onChange: (what, data) => broadcast({ ev: what, d: data }),
  touchIcon: path.join(__dirname, 'touch-icon.png'),
});

async function assignPorts() {
  const used = new Set([443, cfg.doorPort, ...Object.values(cfg.phonePorts)]);
  let changed = false;
  for (const s of serverSystems()) {
    if (cfg.phonePorts[s.id]) continue;
    let p = servers.portMapFresh()[s.id] || null;
    if (!p && s.fixedUrl) try { p = Number(new URL(s.fixedUrl).port) || null; } catch {}
    if (!p && s.managed) p = await servers.portFor(s.id);
    if (!p || used.has(p)) continue;
    cfg.phonePorts[s.id] = p;
    used.add(p);
    changed = true;
  }
  if (changed) saveCfg();
}

// 폰 입구가 열려 있어야 하면 문(HTTP)을 열고 Tailscale Serve를 맞추고, 닫혀 있어야 하면 둘 다 닫는다
async function up() {
  if (!cfg.enabled) {
    if (doorUp) { await door.close(); doorUp = false; log('폰 입구 닫음'); }
    if (cfg.served.length && !NO_SERVE) {
      if (!ts.host) ts = await remote.status();
      if (ts.host) await remote.removeAll(ts.host, cfg.served);
      cfg.served = [];
      saveCfg();
    }
    err = '';
    reconciled = '';
    const sig0 = JSON.stringify([doorUp, err, false]);
    if (sig0 !== lastSig) { lastSig = sig0; broadcast({ ev: 'state' }); }
    return;
  }
  if (!doorUp) {
    try { cfg.doorPort = await door.listen(cfg.doorPort); } catch { cfg.doorPort = await door.listen(0); }
    doorUp = true;
    saveCfg();
    log('폰 입구 열림', cfg.doorPort);
  }
  ts = await remote.status();
  if (!ts.installed) err = 'Tailscale이 설치돼 있지 않아요';
  else if (!ts.running || !ts.host) err = 'Tailscale이 꺼져 있어요. 메뉴 막대의 Tailscale에서 연결을 켜 주세요';
  else {
    await assignPorts();
    const want = [443, ...phoneSystems().map((s) => s.port)];
    const key = ts.host + '|' + want.join(',') + '|' + cfg.doorPort;
    if (!NO_SERVE && key !== reconciled) {
      const errs = await remote.reconcile(ts.host, want, `http://127.0.0.1:${cfg.doorPort}`, cfg.served);
      cfg.served = want;
      saveCfg();
      err = errs.length ? `Tailscale에 넣지 못한 포트가 있어요: ${errs.join(' · ')}` : '';
      if (!errs.length) reconciled = key;
    } else if (NO_SERVE || key === reconciled) err = '';
  }
  const sig = JSON.stringify([doorUp, err, ts.host, ts.running, true]);
  if (sig !== lastSig) { lastSig = sig; broadcast({ ev: 'state' }); } // 바뀌었을 때만 알린다(앱은 알림을 받으면 state를 묻는다)
}
let lastSig = '';
let upP = null;
const upOnce = () => (upP ||= up().catch((e) => { err = e.message; }).finally(() => { upP = null; }));

// ---------- 서버: 맥이 보거나 폰이 쓰는 동안만 ----------
const macUse = new Map(); // 시스템 id → Set<제어 연결>
const usedByMac = (id) => (macUse.get(id)?.size || 0) > 0;
// 켜 두는 규칙(맥·외부 기기 같음): 맥에 화면이 떠 있거나(맥 앱이 30분 안 보면 내린다) 외부 기기가 30분 안에 봤거나 Claude가 일하는 중. 아주 뜨거우면 다 끈다
async function maybeStop(id) {
  if (!servers.owned.has(id)) return;
  if ((usedByMac(id) || door.inUse(id, PHONE_IDLE) || claudeOn(id)) && guard?.level !== 'stop') { applyBg(id); return; }
  const s = systemOf(id);
  if (s) { log('서버 끔', id); unhold(id); await servers.stop(s); }
}
setInterval(() => {
  for (const id of [...servers.owned.keys()]) maybeStop(id);
  upOnce(); // Tailscale이 켜지거나 시스템이 바뀌면 맞춘다(1분마다)
}, 60e3).unref();

// ---------- 제어 소켓(앱·Garden Gate ↔ 문). userData/remote(나만 읽기) 안, 줄마다 JSON ----------
// 붙는 쪽은 둘: 앱(role app, 맥 화면)과 Garden Gate(role gate, 메뉴 막대). 메뉴 막대 아이콘은 Gate가 그리고,
// Claude 현황은 앱이 보내 문이 Gate에 넘긴다(tray). Gate 메뉴의 줄을 누르면 문이 앱에 넘긴다(go). Gate 아이콘 위치는 앱의 말풍선용(gateFrame)
const conns = new Set();
function broadcast(msg, role) { const line = JSON.stringify(msg) + '\n'; for (const c of conns) if (!role || (c.role || 'app') === role) c.write(line); }
let trayData = null, gateBuild = null, gateFrame = null;
const hasRole = (role) => [...conns].some((c) => (c.role || 'app') === role);

/* ---------- 앱이 꺼져 있을 때의 Claude 현황 ----------
   앱이 켜져 있으면 앱이 보낸 것(tray)을 그대로 넘긴다. 꺼져 있으면 문이 ~/.claude/sessions/<pid>.json을 읽어 같은 모양으로 만든다
   (2026-11-24 사용자 피드백: 터미널·채팅은 앱을 꺼도 호스트에서 계속 도는데 Gate 패널은 '앱이 꺼져 있어요'만 보였다).
   채팅(claude -p)도 세션 파일에 작업 중·허락 기다림·쉼을 적는다(entrypoint sdk-cli, 2026-11-24 확인). .key 파일은 읽지 않는다.
   판단은 앱과 같게: 기다림 > 작업 중 > 끝남. '선택 기다림'(dialog open)은 사용자가 연 /usage 등도 같은 값이라 일하던 중에 뜬 것만 기다림.
   끝남 = 앱이 꺼진 동안 작업 중 → 쉼으로 바뀐 것(앱이 켜지면 앱이 맡는다) */
const SESS_DIR = process.env.GARDEN_CLAUDE_SESSIONS || path.join(os.homedir(), '.claude', 'sessions');
const OFF_TICK = Number(process.env.GARDEN_OFF_TICK_MS) || 3000;
const WAIT_WHY = { 'permission prompt': '허락 기다림', 'input needed': '답 기다림', 'dialog open': '선택 기다림', 'goal proposal': '확인 기다림' };
const WAIT_SAY = { '허락 기다림': '허락을 기다려요', '답 기다림': '답을 기다려요', '선택 기다림': '선택을 기다려요', '확인 기다림': '확인을 기다려요' };
const WAIT_SHORT = { '허락 기다림': '허락', '답 기다림': '답', '선택 기다림': '선택', '확인 기다림': '확인' };
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const offPrev = new Map(); // 세션 → 지난번 상태(busy·wait·idle)
let offDone = {};          // 시스템 id → { n, detail } 앱이 꺼진 동안 끝난 일
let offSig = '';
function offTray() {
  const sys = settings.systems().filter((s) => s.exists);
  const sysOf = (cwd) => sys.filter((s) => cwd === s.cwd || cwd.startsWith(s.cwd + '/')).sort((a, b) => b.cwd.length - a.cwd.length)[0];
  const ses = [], seen = new Set();
  let files = [];
  try { files = fs.readdirSync(SESS_DIR).filter((f) => /^\d+\.json$/.test(f)); } catch {}
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(SESS_DIR, f), 'utf8')); } catch { continue; }
    if (!j?.pid || !j.cwd || !pidAlive(j.pid)) continue;
    const s = sysOf(j.cwd);
    if (!s) continue; // Garden 시스템의 Claude만(메뉴 막대와 같은 사용자 결정)
    const k = j.sessionId || 'pid:' + j.pid, prev = offPrev.get(k);
    let st = j.status === 'busy' ? 'busy' : j.status === 'waiting' ? 'wait' : 'idle';
    if (st === 'wait' && j.waitingFor === 'dialog open' && prev && prev !== 'busy' && prev !== 'wait') st = prev;
    seen.add(k);
    offPrev.set(k, st);
    const detail = j.entrypoint === 'sdk-cli' ? '채팅' : j.kind === 'bg' ? `세션 · ${j.name || '이름 없음'}` : `터미널${j.nameSource !== 'derived' && j.name ? ' · ' + j.name : ''}`;
    if (st === 'idle' && (prev === 'busy' || prev === 'wait')) offDone[s.id] = { n: (offDone[s.id]?.n || 0) + 1, detail };
    if (st !== 'idle') ses.push({ id: s.id, st, why: WAIT_WHY[j.waitingFor] || '기다림', since: j.statusUpdatedAt || j.startedAt || Date.now(), detail });
  }
  for (const k of offPrev.keys()) if (!seen.has(k)) offPrev.delete(k);
  const rows = [];
  for (const s of sys) {
    const w = ses.filter((o) => o.id === s.id && o.st === 'wait'), b = ses.filter((o) => o.id === s.id && o.st === 'busy').sort((x, y) => x.since - y.since);
    if (w.length) rows.push({ id: s.id, st: 'wait', name: s.name, text: WAIT_SAY[w[0].why] || '기다려요', detail: w[0].detail, since: Math.min(...w.map((o) => o.since)), n: w.length });
    if (b.length) rows.push({ id: s.id, st: 'busy', name: s.name, detail: b[0].detail, since: b[0].since, n: b.length });
    if (offDone[s.id]) rows.push({ id: s.id, st: 'done', name: s.name, detail: offDone[s.id].detail, n: offDone[s.id].n });
  }
  rows.sort((x, y) => (x.since || 0) - (y.since || 0));
  const w = ses.filter((o) => o.st === 'wait'), whys = new Set(w.map((o) => o.why));
  const nb = ses.filter((o) => o.st === 'busy').length, nd = rows.filter((r) => r.st === 'done').reduce((a, r) => a + r.n, 0);
  const title = [nb ? String(nb) : '', w.length ? `${whys.size === 1 ? WAIT_SHORT[[...whys][0]] || '기다림' : '기다림'} ${w.length}` : '', nd ? `✓${nd}` : ''].filter(Boolean).join(' · ');
  return { title, wait: w.length > 0, rows, off: true };
}
function offTick() {
  if (hasRole('app')) return;
  let d;
  try { d = offTray(); } catch (e) { log('Claude 현황을 읽지 못함', e.message); return; }
  const sig = JSON.stringify(d);
  if (sig === offSig) return;
  offSig = sig;
  trayData = d;
  broadcast({ ev: 'tray', d }, 'gate');
}
setInterval(offTick, OFF_TICK).unref();
// 앱이 꺼져 있을 때 Gate 패널의 줄을 누르면: 기억해 두었다가 켜진 앱이 가져간다(takeGo)
let pendingGo = null;
// Garden Gate 패널용: 시스템 이름·아이콘(파일 아이콘은 data: 주소로 바꿔 준다. 패널은 자기 폴더 밖 파일을 못 읽는다). 1분 기억
let infoCache = { at: 0, list: [] };
function systemsInfo() {
  if (Date.now() - infoCache.at < 60e3) return infoCache.list;
  const list = settings.systems().map((s) => {
    let icon = s.icon ? { emoji: s.icon } : null;
    if (!icon) {
      let fav = null;
      try { fav = settings.meta(s).favicon; } catch {}
      if (fav?.startsWith('data:')) icon = { url: fav };
      else if (fav?.startsWith('file:')) {
        try {
          const f = require('url').fileURLToPath(fav), buf = fs.readFileSync(f);
          const type = { '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }[path.extname(f).toLowerCase()];
          if (type && buf.length < 200e3) icon = { url: `data:${type};base64,${buf.toString('base64')}` };
        } catch {}
      }
    }
    return { id: s.id, name: s.name, server: s.kind === 'server', icon };
  });
  infoCache = { at: Date.now(), list };
  return list;
}
// 접속 기록: 최근 두 달 파일에서 300줄(새것부터)
function logRows() {
  const dir = path.join(rDir, 'log');
  let rows = [];
  try {
    for (const f of fs.readdirSync(dir).filter((x) => /^\d{4}-\d{2}\.jsonl$/.test(x)).sort().slice(-2)) {
      for (const l of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) { try { if (l) rows.push(JSON.parse(l)); } catch {} }
    }
  } catch {}
  return rows.slice(-300).reverse();
}
// 폰 첫 화면(3단계): 독 순서·그룹, 아이콘, 켜짐, Claude 현황(메뉴 막대와 같은 값)
function homeInfo() {
  const sys = serverSystems(), byCwd = new Map(sys.map((s) => [s.cwd, s.id])), seen = new Set(), sections = [];
  let loose = null;
  for (const e of settings.sidebar()) {
    if (e.folder != null) {
      loose = null;
      const ids = (e.items || []).map((x) => byCwd.get(x.path)).filter((id) => id && !seen.has(id));
      ids.forEach((id) => seen.add(id));
      if (ids.length) sections.push({ name: e.folder, ids });
    } else {
      const id = byCwd.get(e.path);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (!loose) sections.push((loose = { name: null, ids: [] }));
      loose.ids.push(id);
    }
  }
  const rest = sys.map((s) => s.id).filter((id) => !seen.has(id));
  if (rest.length) sections.push({ name: '독에 없음', ids: rest });
  const icons = Object.fromEntries(systemsInfo().map((x) => [x.id, x.icon]));
  const on = Object.fromEntries(sys.map((s) => [s.id, s.fixedUrl ? null : !!servers.serverUrl(s)]));
  return { sections, icons, on, app: hasRole('app'), claude: trayData?.rows || null };
}
function qrSvg(url) {
  if (!qrcode || !url) return null;
  try { const q = qrcode(0, 'M'); q.addData(url); q.make(); return q.createSvgTag({ cellSize: 2, margin: 2, scalable: true }); } catch { return null; }
}
function stateOf() {
  return { phone: cfg.enabled, app: hasRole('app'), servers: servers.owned.size, mac, guard, mode: saving() ? 'save' : 'normal', bg: [...bgPid.keys()], gate: { running: hasRole('gate'), build: gateBuild, frame: gateFrame }, up: doorUp, err, ts, doorPort: cfg.doorPort, pairUntil: door.pairing.until(), pair: door.pairing.info(), devices: door.devices.list(), hidden: door.hidden.list(), systems: serverSystems().map((s) => s.id) };
}
const methods = {
  hello(c, role, build) {
    c.role = role === 'gate' ? 'gate' : 'app';
    if (c.role === 'gate') { gateBuild = build || null; broadcast({ ev: 'state' }, 'app'); }
    else broadcast({ ev: 'state' }, 'gate'); // 앱이 켜짐: Gate·패널의 '앱 켜짐'을 바로 맞춘다
    return { build: BUILD, pid: process.pid };
  },
  // 앱 → Gate: Claude 현황(메뉴 막대 글·기다림·줄)
  tray(_c, d) { trayData = d || null; broadcast({ ev: 'tray', d: trayData }, 'gate'); return true; },
  // 맥 앱: 그 시스템 화면을 사람이 보고 있음(창이 보이고 입력이 5분 안). 끌 때 '맥에서 보고 있어요'를 알리는 데 쓴다
  seen(_c, id) { seenMac.set(id, Date.now()); return true; }, // 1분마다
  // 맥 앱이 끄기 전에 묻는다: 다른 곳(외부 기기)에서 보고 있나, Claude가 일하는 중인가
  stopInfo: (_c, id) => ({ phone: door.inUse(id, VIEW_NOW), claude: claudeOn(id) }),
  // 맥 앱: 그 시스템을 맥에서 보려고 잡는다(사람이 맥에서 보고 있을 때만 부른다). force = '여기서 열기'
  claim: (_c, id, force) => claim(id, 'mac', '맥', !!force),
  // 맥 앱: 외부 기기가 잡고 있는 시스템(독의 Handoff 배지)
  holders: () => Object.fromEntries([...holder].filter(([, h]) => h.who !== 'mac').map(([id, h]) => [id, h.name])),
  // 맥 앱: 이 서버를 누가 켰나(폰이 켠 서버로는 맥에 탭을 저절로 열지 않는다)
  by: (_c, id) => startedBy.get(id) || null,
  // Gate → 문: 맥 상태가 바뀜(5-2). 안전장치가 바뀌면 기록하고, 아주 뜨거우면 외부 기기만 쓰던 서버를 끈다
  mac(_c, d) {
    mac = d && typeof d === 'object' ? { ...d, ts: Date.now() } : null;
    const g = guardOf(mac);
    if (JSON.stringify(g) !== JSON.stringify(guard)) {
      guard = g;
      log('안전장치', g ? `${g.level} ${g.why}` : '풀림');
      door.log({ ev: g ? 'guard' : 'guard-off', level: g?.level, why: g?.why, thermal: mac?.thermal, battery: mac?.battery?.pct });
      if (g?.level === 'stop') for (const id of [...servers.owned.keys()]) maybeStop(id);
    }
    applyAllBg(); // 모드가 바뀌었으면 서버 속도도
    broadcast({ ev: 'mac' }, 'gate');
    return true;
  },
  trayGet: () => trayData,
  // 폰 터미널: 맥 앱이 켜질 때 누가 잡고 있는지, '맥에서 이어 하기'
  termHolders: () => Object.fromEntries([...tHold].map(([tid, h]) => [tid, h.name])),
  termBack(_c, tid) { if (!tHold.delete(tid)) return false; log('맥에서 터미널을 이어 씀', tid); holdChanged(tid); return true; },
  // Gate → 앱: 메뉴의 줄을 누름(그 시스템으로), Gate 아이콘 위치(말풍선)
  go(_c, id, st) {
    if (hasRole('app')) { broadcast({ ev: 'go', d: { id, st } }, 'app'); return true; }
    pendingGo = { id, st, at: Date.now() };
    return false;
  },
  takeGo() { const g = pendingGo; pendingGo = null; return g && Date.now() - g.at < 60e3 ? { id: g.id, st: g.st } : null; },
  gateFrame(_c, f) { gateFrame = f || null; broadcast({ ev: 'gate', d: gateFrame }, 'app'); return true; },
  // 앱이 새 버전의 Gate를 띄우기 전에 옛 Gate를 끝낸다
  gateQuit() { broadcast({ ev: 'gate-quit' }, 'gate'); return true; },
  // Garden Gate 패널용
  systemsInfo: () => systemsInfo(),
  logRows: async () => { await door.flushLog(); return logRows(); }, // 쓰던 기록을 다 쓴 뒤에 읽는다(방금 일어난 일이 빠지지 않게)
  qr: (_c, url) => qrSvg(url),
  gateOpen() { broadcast({ ev: 'gate-open' }, 'gate'); return hasRole('gate'); }, // 앱의 ⌘K '외부 기기 연결'
  // 문 다시 켜기: 끝내면 Gate(또는 로그인 항목)가 다시 띄운다
  exit() { setTimeout(() => shutdown(), 50); return true; },
  state: () => stateOf(),
  sync: async () => { await upOnce(); return stateOf(); }, // Tailscale 상태를 새로 읽고 Serve를 맞춘 뒤
  async start(c, id) {
    if (!macUse.has(id)) macUse.set(id, new Set());
    macUse.get(id).add(c);
    offBy.delete(id); // 맥에서 열었다 = 다시 여는 동작
    const s = systemOf(id);
    if (!s) return { ok: false, out: '없는 시스템이에요' };
    if (guard?.level === 'stop' || (guard && !(await running(s)))) return { ok: false, out: guardText(guard) }; // 맥에서 연 것도 같게
    if (await running(s)) return { ok: true };
    const r = await servers.start(s);
    if (r.ok) { startedBy.set(id, 'mac'); applyBg(id); }
    return r;
  },
  // now = 맥에서 직접 끔: 외부 기기가 10분 안에 썼어도 바로 끈다(다시 열면 2초쯤에 다시 켜진다). 아니면 맥도 외부 기기도 안 쓸 때만
  async release(c, id, now) {
    macUse.get(id)?.delete(c);
    const s = systemOf(id);
    if (now && s && !usedByMac(id) && servers.owned.has(id)) { log('서버 끔(맥에서 직접)', id); offBy.set(id, '맥'); unhold(id); await servers.stop(s); return { ok: true, held: false }; }
    await maybeStop(id);
    return { ok: true, held: door.inUse(id, PHONE_IDLE) };
  },
  async status(_c, id, light) {
    const s = systemOf(id);
    if (!s || s.kind !== 'server') return null;
    const url = await servers.status(s, light);
    if (url) return url;
    const p = await running(s);
    return p ? `http://localhost:${p}/` : null;
  },
  pairOpen: () => { if (doorUp) door.pairing.open(); return stateOf(); },
  pairStop: () => { door.pairing.close(); return stateOf(); },
  revoke: (_c, id) => { door.devices.revoke(id); return stateOf(); },
  hide: (_c, id, on) => { door.hidden.set(id, !!on); broadcast({ ev: 'state' }); return stateOf(); },
  // 폰 입구 열기(맥 주인 확인은 앱이 먼저 받는다)·닫기. 문 자체는 그대로 돈다
  async phoneOn() { cfg.enabled = true; saveCfg(); door.log({ ev: 'enable' }); await upOnce(); return stateOf(); },
  async phoneOff() { cfg.enabled = false; saveCfg(); door.pairing.close(); door.log({ ev: 'disable' }); await upOnce(); return stateOf(); },
};
for (const k of ['state', 'sync', 'pairOpen', 'pairStop', 'phoneOn', 'phoneOff', 'trayGet', 'gateQuit', 'exit', 'systemsInfo', 'logRows', 'gateOpen', 'holders', 'takeGo', 'termHolders']) { const f = methods[k]; methods[k] = (_c, ...a) => f(...a); }

const ctl = net.createServer((c) => {
  c.setEncoding('utf8');
  conns.add(c);
  let buf = '';
  c.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let q;
      try { q = JSON.parse(line); } catch { continue; }
      const f = methods[q.m];
      Promise.resolve(f ? f(c, ...(q.a || [])) : Promise.reject(new Error('모르는 요청: ' + q.m)))
        .then((r) => { if (!c.destroyed) c.write(JSON.stringify({ id: q.id, r: r ?? null }) + '\n'); })
        .catch((e) => { if (!c.destroyed) c.write(JSON.stringify({ id: q.id, e: e.message }) + '\n'); });
    }
  });
  const gone = () => {
    if (!conns.delete(c)) return;
    for (const [id, set] of macUse) if (set.delete(c)) maybeStop(id); // 앱이 꺼지면 앱이 보던 것은 다 release
    if ((c.role || 'app') === 'app' && !hasRole('app')) { offPrev.clear(); offDone = {}; offSig = ''; offTick(); broadcast({ ev: 'state' }, 'gate'); } // 앱이 꺼지면 문이 현황을 만들고, Gate·패널에 '앱 꺼짐'을 알린다
    if (c.role === 'gate') broadcast({ ev: 'state' }, 'app');
  };
  c.on('close', gone);
  c.on('error', gone);
});
ctl.on('error', (e) => log('제어 소켓을 열지 못함(앱과 이야기할 수 없어요, 폰 쪽 문은 그대로)', e.message));
try { fs.unlinkSync(sockFile); } catch {}
ctl.listen(sockFile, () => { try { fs.chmodSync(sockFile, 0o600); } catch {} log('제어 소켓', sockFile, 'build', BUILD); });

// ---------- 끄기 ----------
let closing = false;
// 끝낼 때(로그아웃·다시 켜기): 폰 입구 설정(Tailscale Serve)은 그대로 두고 문이 켠 서버만 끈다. 다시 켜지면 이어서 연다
async function shutdown() {
  if (closing) return;
  closing = true;
  log('끝냄');
  try {
    door.pairing.close();
    await Promise.race([servers.stopAll(serverSystems().filter((s) => servers.owned.has(s.id)), 3000), new Promise((r) => setTimeout(r, 4000))]);
    await door.close();
  } catch (e) { log('끝내는 중 오류', e.message); }
  try { ctl.close(); fs.unlinkSync(sockFile); } catch {}
  process.exit(0);
}
process.on('SIGTERM', () => shutdown());
process.on('SIGINT', () => shutdown());
process.on('uncaughtException', (e) => log('처리 안 된 오류', e.stack || e.message));
process.on('unhandledRejection', (e) => log('처리 안 된 거부', e?.stack || e));

upOnce();
log('Garden Gate 문 시작', process.pid);
