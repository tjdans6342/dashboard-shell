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
const { createDoor, guardText, GUEST_APP, GUEST_SYS } = require('./door');
const { createTermClient } = require('../termclient');
const { execFile, spawn } = require('child_process');
const remote = require('./connect');
const webpush = require('./webpush');
const { createJobs } = require('./jobs');
const { createAlarms } = require('./alarms');
const { createShares } = require('./share');
const { createMemos } = require('../memos');
const { createTasks } = require('../tasks');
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

let cfg = { enabled: false, doorPort: 47099, guestPort: 47098, phonePorts: {}, filePorts: {}, served: [] }; // enabled = 폰 입구가 열려 있음, filePorts = 시스템마다 파일 입구(폰의 파일 보기), guestPort = PC 접속의 손님 입구(열려 있을 때만 듣는다)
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
// 파일 입구: 서버가 없는 시스템도(채팅 답의 브리프 등을 폰에서 본다). 문이 그 시스템 폴더 안 파일만 준다
const fileSystems = () => settings.systems().filter((s) => s.exists && cfg.filePorts[s.id]).map((s) => ({ id: s.id, name: s.name, port: cfg.filePorts[s.id], root: s.cwd }));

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
  // 다른 곳이 잡고 있으면 늘 묻는다('여기서 열기'). 처음엔 잡은 쪽이 5분 안에 안 봤으면 묻지 않고 넘겨받았는데, 폰 목록에 '맥에서 쓰는 중'인데
  // 누르면 바로 가져왔다(2026-11-25 사용자 피드백: 맥과 같은 넘겨받기 화면이 나와야). 잡은 것은 아무도 30분 안 보면 서버가 꺼지며 풀린다.
  // viewing = 지금 보고 있나(말만 다르다: '보고 있어요' / '쓰는 중이에요')
  if (!force) { const viewing = viewingNow(id, h.who); return { ok: false, ask: `${h.name}에서 ${viewing ? '보고 있어요' : '쓰는 중이에요'}`, by: h.name, viewing }; }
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
    if (!j?.pid || !j.cwd || j.entrypoint === 'sdk-cli' || j.kind === 'bg' || j.parkedJobId || !pidAlive(j.pid)) continue; // parkedJobId: SESS_DIR 위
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
// 문이 띄우는 셸의 환경: 문을 돌리는 Electron(ELECTRON_RUN_AS_NODE)·Claude Code·npm 흔적을 걷어 낸다
function cleanEnv() {
  const env = { ...process.env, LANG: 'ko_KR.UTF-8' };
  for (const k of Object.keys(env)) if (k.startsWith('ELECTRON_') || /^(CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_PID|CLAUDE_EFFORT)$/.test(k) || /^npm_/i.test(k)) delete env[k];
  return env;
}
// 외부 기기에서 켜는 터미널의 환경: 맥 앱(main.js shellEnv·gardenEnv)과 같게
function termEnv(id, dark) {
  const env = { ...cleanEnv(), TERM: 'xterm-256color', COLORTERM: 'truecolor', COLORFGBG: dark ? '15;0' : '0;15' };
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
    // 폰 채팅의 답(맥 채팅과 같은 판). marked는 package.json exports에 lib/marked.umd.js를 열어 두지 않아 require.resolve가 실패한다(2026-11-25: 폰에서 표·굵은 글씨가 글자 그대로였다) → 패키지 폴더에서
    'marked.js': [(() => { const p = r('marked/package.json'); return p && path.join(path.dirname(p), 'lib', 'marked.umd.js'); })(), 'text/javascript'],
  };
})();

/* ---------- 폰 채팅(원격 접속 6-2b) ----------
   맥 채팅과 같은 대화를 폰에서 보고 이어 쓴다. 채팅 claude는 채팅 호스트(chat.sock, 맥 앱과 같은 것)가 들고 문도 거기에 붙는다.
   호스트는 붙은 곳 모두에 출력을 보내서 맥 앱이 띄운 대화도 폰이 실시간으로 본다(여는 순간 그 요청의 지난 출력부터: preplay).
   대화 목록은 Claude Code 기록(~/.claude/projects)에서: 맥의 채팅 목록은 앱 화면(localStorage)에만 있어 앱이 꺼져 있으면 읽을 수 없고,
   폰에서는 터미널에서 하던 대화도 채팅으로 이어 보는 게 편하다(2026-11-25 사용자 요청: 대화 옮기기가 폰에서 특히 필요).
   한 대화에 claude는 하나: 폰에서 보낼 때 맥이 띄운 프로세스가 쉬는 중이면 끄고 폰 쪽에서 --resume, 답하는 중이면 보내지 않는다
   (맥도 같은 규칙, main.js chat:send). 터미널에서 열린 대화는 '채팅으로 옮기기'(⌃C 두 번) 뒤에만.
   폰이 띄운 프로세스는 호스트 meta.by = 'phone'(맥 앱이 다시 켜질 때 이어받지 않는다), 쉬는 채로 20분이면 끈다(다음 메시지에 --resume).
   차례(2026-11-25 사용자 결정: 한 차례(요청 → 답)가 진행 중이면 다른 쪽은 점유된 느낌으로 기다리기만, 넘겨받는 버튼 없이):
   답하는 중인 claude는 가진 쪽(meta.by·dev)만 보내고 허락하고 멈춘다. 끝나 쉬는 중이면 먼저 보내는 쪽이 그것을 끄고 자기 쪽에서 --resume.
   모드는 폰에서 고른다(자동·수동·편집 자동 수락·계획, '권한 무시'는 안 된다. meta.perm), 허락에 답할 때 도구 입력은 문이 받은 원래 것만 쓴다(질문 카드의 답만 덧붙임) */
const PHONE_PERMS = ['auto', 'manual', 'acceptEdits', 'plan'];
// PC 접속(손님)의 채팅: 자동(분류기가 허락)·권한 무시는 안 되고, 미리 허락해 둔 규칙도 묻게 띄운다(허락은 폰에서). 2026-12-23 사용자와 정함
const GUEST_PERMS = ['acceptEdits', 'plan', 'manual'];
function guestAsk(s) {
  const out = new Set();
  for (const f of [path.join(os.homedir(), '.claude', 'settings.json'), path.join(s.cwd, '.claude', 'settings.json'), path.join(s.cwd, '.claude', 'settings.local.json')]) {
    try { for (const r of JSON.parse(fs.readFileSync(f, 'utf8'))?.permissions?.allow || []) if (typeof r === 'string' && r.length < 300) out.add(r); } catch {}
  }
  return [...out].slice(0, 200);
}
const CHAT_SOCK = path.join(rDir, 'chat.sock');
const CLAUDE_BIN = process.env.GARDEN_TEST_CLAUDE || 'claude'; // 시험: 가짜 claude
const PHONE_CHAT_IDLE = 20 * 60e3;
const { chatCommand, SID_RE, sessionFile, historyOf, stripTags, recentConvs, termSids, parkedConv, JOB_RE, agentOut, taskSt, usageRows, contextWin, harnessTurn, noteReport, findImage, sniffImage, logImage, IMG_EXT, LOG_MAX } = require('../chat-core');
const { logDirs, logTail, oneLine } = require('../claude-log');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cSubs = new Map(); // 시스템 id → Set(fn(ev, d, end))
const cProc = new Map(); // 호스트 이름(hk) → { sys, sid, busy(차례 진행 중 또는 서브 에이전트가 돎), turn(차례), tasks(도는 서브 에이전트), by, dev, devName, answered, asks, buf, known }
let chatc = null, chatN = 0, cTick = null;
function chatClient() {
  if (!chatc) chatc = createTermClient({ sockPath: CHAT_SOCK, onPout: chatPout, onPexit: chatPexit, log });
  chatTicker();
  return chatc;
}
function cEmit(sys, ev, d, end) { for (const f of cSubs.get(sys) || []) { try { f(ev, d, end); } catch {} } }
function procOf(hk, m = null) {
  let p = cProc.get(hk);
  if (!p) cProc.set(hk, (p = { sys: null, sid: null, busy: false, turn: false, tasks: new Set(), by: 'mac', dev: null, devName: null, perm: null, answered: new Set(), asks: new Map(), buf: '', known: false }));
  if (m?.sys) {
    Object.assign(p, { sys: m.sys, by: m.by === 'phone' ? 'phone' : 'mac', dev: m.dev || null, devName: m.devName || null, perm: m.perm || null, known: true });
    p.sid ||= m.sessionId || null;
    if (!p.seenBusy) p.busy = p.turn = !!m.busy;
    for (const a of m.answered || []) p.answered.add(a);
  }
  return p;
}
const chatStateOf = (hk, p) => ({ hk, sid: p.sid, busy: p.busy, by: p.by, dev: p.dev, devName: p.devName, wait: [...p.asks.keys()].some((rq) => !p.answered.has(rq)) });
// 호스트의 채팅 프로세스(소켓이 없으면 빈 목록: 문이 호스트를 새로 띄우지 않게)
async function chatPlist() {
  if (!fs.existsSync(CHAT_SOCK)) return [];
  const l = (await chatClient().call('plist').catch(() => null)) || [];
  for (const x of l) {
    const was = cProc.get(x.key)?.known, p = procOf(x.key, x.meta);
    // 처음 알게 된 claude는 상태를 한 번 알린다: 맥이 보낼 때 이미 '작업 중'으로 적어 두어 바뀐 것이 없다고 보고 알리지 않아,
    // 폰은 출력은 받으면서도 '맥에서 진행 중'으로 바뀌지 않았다(2026-11-25 사용자 피드백)
    if (!was && p.known && p.sys) cEmit(p.sys, 'state', chatStateOf(x.key, p));
  }
  for (const hk of [...cProc.keys()]) if (!l.some((x) => x.key === hk)) cProc.delete(hk);
  return l;
}
// 폰에 보낼 만큼만: 글자 조각·답·도구·도구 결과(4000자)·허락 요청·끝. 서브 에이전트 안의 말은 빼고 카드용 소식(task)만(기록도 뺀다)
const SMALL = ['command', 'description', 'file_path', 'notebook_path', 'path', 'pattern', 'glob', 'url', 'query', 'prompt', 'skill', 'subagent_type', 'old_string', 'new_string'];
function slimInput(name, input) {
  if (!input || typeof input !== 'object') return {};
  if (name === 'AskUserQuestion' || name === 'ExitPlanMode' || name === 'TodoWrite') return input;
  const o = {};
  for (const k of SMALL) if (typeof input[k] === 'string') o[k] = input[k].length > 600 ? input[k].slice(0, 600) + '…' : input[k];
  if (typeof input.content === 'string') o.content = input.content.slice(0, 300) + (input.content.length > 300 ? '…' : '');
  return o;
}
function slim(o) {
  if (o.type === 'stream_event') {
    const d = o.event?.delta;
    return !o.parent_tool_use_id && o.event?.type === 'content_block_delta' && d?.type === 'text_delta' ? { type: 'delta', text: d.text } : null;
  }
  if (o.type === 'assistant') {
    if (o.parent_tool_use_id) return null;
    const u = o.message?.usage; // 컨텍스트에 든 토큰(폰 채팅의 컨텍스트 %, 맥 채팅과 같은 셈)
    return { type: 'assistant', uuid: o.uuid || null, model: o.message?.model || null, ctx: u ? (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) : null, content: (o.message?.content || []).map((b) => (b.type === 'text' ? { type: 'text', text: b.text } : b.type === 'tool_use' ? { type: 'tool_use', id: b.id, name: b.name, input: slimInput(b.name, b.input) } : { type: 'other' })) };
  }
  if (o.type === 'user') {
    if (o.parent_tool_use_id || harnessTurn(o)) return null; // 서브 에이전트 보고·작업 알림은 내 말풍선이 아니다(보고는 task로)
    const c = o.message?.content;
    if (Array.isArray(c) && c.some((b) => b.type === 'tool_result')) {
      const rs = c.filter((b) => b.type === 'tool_result');
      return { type: 'results', results: rs.map((b) => {
        const out = Array.isArray(b.content) ? b.content.map((x) => x.text || '').join('\n') : String(b.content ?? '');
        const a = agentOut(out, rs.length === 1 ? o.tool_use_result : null); // 에이전트 결과: 백그라운드로 띄움 · 보고(감싼 안내를 뗀다)
        if (a) { const { report, ...agent } = a; return { id: b.tool_use_id, err: !!b.is_error, out: String(report || '').slice(0, 6000), agent }; }
        return { id: b.tool_use_id, err: !!b.is_error, out: out.slice(0, 4000) };
      }) };
    }
    const text = typeof c === 'string' ? c : (c || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    return { type: 'user', uuid: o.uuid || null, replay: !!o.isReplay, text: stripTags(text).slice(0, 20000), pics: Array.isArray(c) ? c.filter((b) => b.type === 'image').length : 0 };
  }
  if (o.type === 'control_request') return o.request?.subtype === 'can_use_tool' ? { type: 'ask', rq: o.request_id, tool: o.request.tool_name, input: slimInput(o.request.tool_name, o.request.input), desc: o.request.description || '' } : null;
  if (o.type === 'control_cancel_request') return { type: 'cancel', rq: o.request_id };
  if (o.type === 'result') return { type: 'result', err: !!o.is_error, sub: o.subtype || null, sid: o.session_id || null, text: o.is_error ? String(o.result || '').slice(0, 500) : '' };
  if (o.type === 'system' && o.subtype === 'init') return { type: 'init', sid: o.session_id || null, model: o.model || null };
  if (o.type === 'system' && o.subtype === 'compact_boundary') return { type: 'note', text: '대화를 요약했습니다', ctx: o.compact_metadata?.post_tokens || null };
  // 서브 에이전트 카드(6-2b 마무리): 시작(백그라운드인지) · 지금 하는 일·도구 수·토큰 · 끝(보고)
  // (서브 에이전트만: 백그라운드로 띄운 셸(개발 서버 등)도 task_started가 오는데 끝나지 않을 수 있다. 끝남 소식에는 종류가 없어 모두 보낸다)
  if (o.type === 'system' && /^task_(started|progress|notification)$/.test(o.subtype || '') && o.tool_use_id && (o.subagent_type || o.subtype === 'task_notification')) {
    const u = o.usage || {}, end = o.subtype === 'task_notification';
    return { type: 'task', id: o.tool_use_id, st: end ? taskSt(o.status) : 'run', bg: o.subtype === 'task_started' ? !!o.is_backgrounded : undefined,
      step: o.subtype === 'task_progress' ? String(o.description || '').slice(0, 200) : undefined, tools: u.tool_uses || null, tokens: u.total_tokens || null, ms: u.duration_ms || null,
      report: end ? noteReport(o).slice(0, 6000) : undefined,
      // 시작 소식의 설명·맡긴 일: SendMessage로 이어서 시킨 것은 도구 줄이라 폰이 카드로 바꾼다
      ...(o.subtype === 'task_started' ? { desc: String(o.description || '').slice(0, 200), prompt: String(o.prompt || '').slice(0, 600), kind: o.subagent_type || null } : {}) };
  }
  return null;
}
// 답하는 중인지는 출력으로 안다(맥이 띄운 것도). 폰이 띄운 것은 호스트 meta에도 적는다(맥 앱이 켜질 때 본다)
function chatTrack(hk, p, raw, ev) {
  if (ev.type === 'ask') p.asks.set(ev.rq, { tool: ev.tool, input: raw.request?.input || {} });
  if (ev.type === 'cancel') p.asks.delete(ev.rq);
  if ((ev.type === 'init' || ev.type === 'result') && ev.sid && p.sid !== ev.sid) { p.sid = ev.sid; if (p.by === 'phone') chatc?.call('pmeta', hk, { sessionId: ev.sid }).catch(() => {}); }
  // 차례(보낸 뒤 result 전까지) + 도는 서브 에이전트: 백그라운드로 띄운 것은 차례가 끝나도 돌아서, 그동안은 진행 중(다른 쪽은 기다린다, 쉬는 채로 끄지 않는다)
  if (ev.type === 'task') { if (ev.st === 'run') p.tasks.add(ev.id); else p.tasks.delete(ev.id); }
  p.turn = ev.type === 'result' ? false : ['delta', 'assistant', 'results', 'ask'].includes(ev.type) || (ev.type === 'user' && ev.replay) ? true : p.turn;
  const busy = p.turn || p.tasks.size > 0;
  if (busy !== p.busy || ev.type === 'ask' || ev.type === 'cancel') {
    p.busy = busy; p.seenBusy = true;
    if (!busy) p.asks.clear();
    if (p.by === 'phone') chatc?.call('pmeta', hk, { busy }).catch(() => {});
    if (p.sys) cEmit(p.sys, 'state', chatStateOf(hk, p));
  }
}
function chatPout(hk, data, end) {
  const p = procOf(hk);
  if (p.known) return chatFeed(hk, p, data, end);
  (p.pend ||= []).push([data, end]); // 맥 앱이 막 띄운 프로세스: 어느 시스템인지 목록을 읽은 뒤에
  if (p.asking) return;
  p.asking = true;
  chatPlist().finally(() => { p.asking = false; const q = p.pend || []; p.pend = null; if (p.known) for (const [d, e] of q) chatFeed(hk, p, d, e); });
}
function chatFeed(hk, p, data, end) {
  p.buf += data;
  for (let i; (i = p.buf.indexOf('\n')) >= 0;) {
    const line = p.buf.slice(0, i);
    p.buf = p.buf.slice(i + 1);
    const lineEnd = end - p.buf.length; // 이 줄 끝까지의 글자 수(여는 순간 받은 지난 출력과 겹치지 않게)
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const ev = slim(o);
    if (!ev) continue;
    chatTrack(hk, p, o, ev);
    cEmit(p.sys, 'e', { hk, sid: p.sid, o: ev }, lineEnd);
  }
  if (p.buf.length > 4 * 1024 * 1024) p.buf = '';
}
function chatPexit(hk, code, err) {
  const p = cProc.get(hk);
  cProc.delete(hk);
  if (p?.sys) cEmit(p.sys, 'state', { hk, sid: p.sid, gone: true, code, err: String(err || '').trim().slice(-300) });
}
// 폰이 띄운 것 중 쉬는 채로 오래된 것은 끄고, 폰이 다 떠났고 폰이 띄운 것도 없으면 호스트에서 떨어진다(호스트가 쉴 수 있게)
function chatTicker() {
  if (cTick) return;
  cTick = setInterval(async () => {
    if (!chatc) { clearInterval(cTick); cTick = null; return; }
    const list = await chatPlist();
    for (const x of list) if (x.meta?.by === 'phone' && !cProc.get(x.key)?.busy && x.idleMs > PHONE_CHAT_IDLE) chatc.call('pkill', x.key).catch(() => {});
    if (!cSubs.size && !list.some((x) => x.meta?.by === 'phone')) { chatc.close(); chatc = null; cProc.clear(); clearInterval(cTick); cTick = null; }
  }, 60e3);
  cTick.unref?.();
}
const psRows = () => new Promise((res) => execFile('ps', ['-A', '-o', 'pid=,ppid='], (e, out) => res(e ? [] : String(out).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number)))));
const sessInfo = (pid) => { try { return JSON.parse(fs.readFileSync(path.join(SESS_DIR, `${pid}.json`), 'utf8')); } catch { return null; } };
// 그 시스템의 Garden 터미널에서 도는 claude(셸의 자손 중 세션 파일이 있는 것, main.js ptyClaude와 같게) → { pid, sid, status, job? }
async function termClaudeIn(tid) {
  if (!fs.existsSync(TERM_SOCK)) return null;
  const t = ((await termCall('list').catch(() => null)) || []).find((x) => x.tid === tid);
  if (!t?.pid) return null;
  const kids = new Map();
  for (const [pid, ppid] of await psRows()) kids.set(ppid, [...(kids.get(ppid) || []), pid]);
  const todo = [...(kids.get(t.pid) || [])];
  while (todo.length) {
    const pid = todo.shift(), j = sessInfo(pid);
    if (j?.sessionId && !j.parkedJobId) return { pid, sid: j.sessionId, status: j.status || 'idle' };
    // 대화를 백그라운드로 보낸 창: 그 대화(새 ID)와 상태는 백그라운드 세션 쪽(job, chat-core parkedConv)
    if (j?.parkedJobId) { const bg = parkedConv(j.parkedJobId); return { pid, sid: bg?.sid || null, status: bg?.status || 'idle', job: j.parkedJobId }; }
    todo.push(...(kids.get(pid) || []));
  }
  return null;
}
// 백그라운드 세션(claude agents) 멈추기: `claude stop <id>`, 대화는 기록에 남는다. 멈췄으면 true
function stopJob(job, cwd) {
  return new Promise((resolve) => {
    if (!JOB_RE.test(job || '')) return resolve(false);
    let p;
    try { p = spawn('/bin/zsh', ['-l', '-c', `exec ${CLAUDE_BIN} stop ${job}`], { cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(), env: cleanEnv(), stdio: 'ignore' }); } catch { return resolve(false); }
    const t = setTimeout(() => p.kill(), 20000);
    p.on('error', () => { clearTimeout(t); resolve(false); });
    p.on('exit', async () => {
      clearTimeout(t);
      for (let i = 0; i < 30 && parkedConv(job); i++) await sleep(100);
      resolve(!parkedConv(job));
    });
  });
}
// 폰에서 보낸 사진(2026-11-27, 맥 채팅과 같은 모양): 글에 [Image #N]을 두고 그 뒤에 그림. 맥 화면·기록이 그 자리에 그림을 보인다.
// 폰이 긴 변 1568px로 줄여 보낸다. 받는 쪽에서는 종류·앞 바이트·크기만 본다(호스트는 한 줄이 8MB를 넘으면 끊는다)
const PHONE_IMG_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const PHONE_IMG_MAX = 5, PHONE_IMG_BYTES = 6 * 1024 * 1024;
function phoneImages(list) {
  if (!Array.isArray(list) || !list.length) return [];
  if (list.length > PHONE_IMG_MAX) return { why: `사진은 한 번에 ${PHONE_IMG_MAX}장까지 보낼 수 있어요` };
  let total = 0;
  for (const im of list) {
    if (!PHONE_IMG_TYPES.includes(im?.type) || typeof im.data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(im.data)) return { why: '사진을 읽지 못했어요' };
    if (sniffImage(Buffer.from(im.data.slice(0, 64), 'base64')) !== im.type) return { why: '사진을 읽지 못했어요' };
    total += im.data.length;
  }
  if (total > PHONE_IMG_BYTES) return { why: '사진이 너무 커요. 장 수를 줄여 주세요' };
  return list.map((im) => ({ type: im.type, data: im.data }));
}
function userContent(text, imgs) {
  if (!imgs.length) return text;
  const c = [];
  imgs.forEach((im, i) => c.push({ type: 'text', text: `${i ? ' ' : ''}[Image #${i + 1}]` }, { type: 'image', source: { type: 'base64', media_type: im.type, data: im.data } }));
  if (text) c.push({ type: 'text', text: '\n' + text });
  return c;
}
const belongs = (s, sid) => { const f = SID_RE.test(sid || '') && sessionFile(sid); return !!f && logDirs(s.cwd).includes(path.dirname(f)); };
async function waitGone(hk) { for (let i = 0; i < 30 && cProc.has(hk); i++) { await sleep(100); if (i % 5 === 4) await chatPlist(); } }
/* 폰 채팅의 컨텍스트 % 분모(2026-12-21 사용자 요청: 폰 채팅에는 맥처럼 컨텍스트 %·사용량이 안 보였다): 맥 채팅과 같은 자동 요약 창.
   그 시스템 폴더에서 대화 없이 /context(모델 호출 없음, 약 3초)를 그 모델로 돌려 읽고 12시간 기억한다.
   못 읽었으면 10분은 다시 띄우지 않고, 컨텍스트가 기억한 창보다 크면(그사이 /autocompact로 창을 올림) 10분에 한 번까지 다시 읽는다 */
const ctxWins = new Map(); // '시스템|모델' → { win, at, tried, run }
function ctxWinOf(sys, model, tokens) {
  const s = systemOf(sys);
  model = String(model || '').replace(/\[.*\]$/, '');
  if (!s?.exists || !/^[\w.-]{1,60}$/.test(model)) return Promise.resolve(null);
  const k = sys + '|' + model, e = ctxWins.get(k) || ctxWins.set(k, { win: 0, at: 0, tried: 0, run: null }).get(k);
  if (e.run) return e.run;
  const over = e.win && tokens > e.win;
  if (e.win && !over && Date.now() - e.at < 12 * 3600e3) return Promise.resolve(e.win);
  if (Date.now() - e.tried < 10 * 60e3) return Promise.resolve(e.win || null);
  e.tried = Date.now();
  e.run = new Promise((resolve) => {
    let out = '', p;
    try { p = spawn('/bin/zsh', ['-l', '-c', `exec ${CLAUDE_BIN} -p --no-session-persistence --output-format json --model ${model} /context`], { cwd: s.cwd, env: cleanEnv(), stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return resolve(null); }
    const timer = setTimeout(() => p.kill(), 30e3);
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => resolve(null));
    p.on('close', () => { clearTimeout(timer); try { resolve(String(JSON.parse(out).result || '')); } catch { resolve(null); } });
  }).then((text) => {
    const d = contextWin(text);
    e.run = null;
    if (d && (!d.model || d.model === model)) { e.win = d.win; e.at = Date.now(); } else log(`컨텍스트 창을 읽지 못함 (${model})`);
    return e.win || null;
  });
  return e.run;
}
const chat = {
  ctxWin: ctxWinOf,
  // 그 시스템의 최근 대화(기록 파일, 최근 30개) + 지금 도는 것 + 그 시스템 터미널의 claude
  async list(sys) {
    const s = systemOf(sys);
    if (!s?.exists) return null;
    await chatPlist();
    const live = new Map();
    for (const [hk, p] of cProc) if (p.sys === sys && p.sid) live.set(p.sid, chatStateOf(hk, p));
    const inTerm = termSids(), convs = [];
    for (const x of await recentConvs(s.cwd)) {
      if (!x.title && !live.has(x.sid)) continue; // 요청이 없는 기록(/usage 확인 등)
      convs.push({ sid: x.sid, title: oneLine(x.title || '새 대화', 80), at: x.at, live: live.get(x.sid) || null, term: inTerm.has(x.sid) });
    }
    const tc = await termClaudeIn(sys).catch(() => null);
    return { convs, term: tc ? { sid: tc.sid, status: tc.status } : null, hasTerm: !!(await terms.list().catch(() => [])).some((t) => t.sys === sys) };
  },
  // 말풍선의 그림(내가 보낸 사진): 기록의 그 메시지에서
  image(sys, sid, uuid, n) {
    const s = systemOf(sys);
    if (!s || !belongs(s, sid)) return null;
    const r = logImage(sid, uuid, Math.max(0, Number(n) | 0));
    return r && sniffImage(r.data) === r.type ? r : null;
  },
  // 답 속 그림(![](경로)): 맥 채팅과 같은 자리(상대 경로 = 시스템 폴더, ~ = 홈). 그림 파일만(앞 바이트로 확인),
  // 시스템 폴더 밖이면 그 대화 기록에 적힌 경로만(폰이 맥의 아무 그림이나 꺼내 보지 못하게). 없으면 같은 이름을 찾는다(맥 chat:findImage)
  async file(sys, sid, want) {
    const s = systemOf(sys);
    if (!s?.exists || (sid && !belongs(s, sid))) return null;
    let p = String(want || '').trim().replace(/^<(.*)>$/, '$1').replace(/\s+"[^"]*"$/, '');
    if (/^file:/i.test(p)) { try { p = require('url').fileURLToPath(p); } catch { return null; } }
    else if (/^[a-z]+:/i.test(p)) return null;
    else { try { p = decodeURIComponent(p); } catch {} }
    if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
    else if (!p.startsWith('/')) p = path.join(s.cwd, p);
    p = path.normalize(p);
    if (!IMG_EXT.test(p)) return null;
    const real = async (x) => fs.promises.realpath(x).catch(() => null);
    const root = (await real(s.cwd)) || s.cwd;
    const inside = (x) => { const r = path.relative(root, x); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };
    let logText = null;
    const inLog = (x) => {
      if (logText == null) { const f = sid && sessionFile(sid); try { logText = f ? logTail(f, LOG_MAX).text : ''; } catch { logText = ''; } } // 끝부분만: 수백 MB 기록은 통째로 글로 못 읽는다
      return !!logText && (logText.includes(x) || logText.includes(x.normalize('NFC')));
    };
    let f = await real(p), g = null;
    if (!f) { g = await findImage(sid, s.cwd, path.basename(p)).catch(() => null); f = g && (await real(g)); }
    if (!f || !IMG_EXT.test(f) || (!inside(f) && ![f, p, g].some((x) => x && inLog(x)))) return null;
    const st = await fs.promises.stat(f).catch(() => null);
    if (!st?.isFile() || st.size > 20 * 1024 * 1024) return null;
    const data = await fs.promises.readFile(f).catch(() => null);
    const type = sniffImage(data);
    return type ? { type, data } : null;
  },
  history(sys, sid) {
    const s = systemOf(sys);
    if (!s || !belongs(s, sid)) return null;
    const h = historyOf(sid, { images: false });
    return h && h.map((x) => (x.role === 'tool' ? { ...x, input: slimInput(x.name, x.input) } : x.role === 'result' ? { ...x, out: String(x.out || '').slice(0, 2000) } : x));
  },
  // 여는 순간: 도는 대화마다 그 요청의 지난 출력(preplay) + 이어지는 출력. 겹치지 않게 줄 끝 글자 수(end)로 거른다
  async open(sys, fn) {
    // 채팅 호스트가 아직 없으면 띄워서 붙는다: 붙지 못한 채 열어 두면 맥이 나중에 띄운 대화의 출력을 못 받아,
    // 폰은 다시 들어가야 '맥에서 진행 중'이 보였다(2026-11-25 사용자 피드백)
    await chatClient().call('hello').catch(() => {});
    const early = [], tmp = (ev, d, end) => early.push([ev, d, end]);
    const set = cSubs.get(sys) || cSubs.set(sys, new Set()).get(sys);
    set.add(tmp);
    const off = () => { set.delete(tmp); set.delete(fn); if (!set.size) cSubs.delete(sys); };
    const procs = [], events = [], ends = new Map();
    try {
      for (const x of await chatPlist()) {
        const p = cProc.get(x.key);
        if (!p || p.sys !== sys) continue;
        const r = await chatc.call('preplay', x.key).catch(() => null);
        ends.set(x.key, r?.end || 0);
        let lastDelta = null;
        for (const line of (r?.data || '').split('\n')) {
          let o;
          try { o = JSON.parse(line); } catch { continue; }
          const ev = slim(o);
          if (!ev) continue;
          if (ev.type === 'ask') p.asks.set(ev.rq, { tool: ev.tool, input: o.request?.input || {} });
          if (ev.type === 'cancel') p.asks.delete(ev.rq);
          if (ev.type === 'delta' && lastDelta) { lastDelta.text += ev.text; continue; } // 이어진 글자 조각은 하나로
          lastDelta = ev.type === 'delta' ? ev : null;
          events.push({ hk: x.key, sid: p.sid, o: ev });
        }
        procs.push(chatStateOf(x.key, p));
      }
    } catch (e) { log('폰 채팅을 열지 못함', sys, e.message); }
    set.delete(tmp);
    set.add(fn);
    for (const [ev, d, end] of early) if (ev !== 'e' || end > (ends.get(d.hk) ?? -1)) fn(ev, d, end);
    const answered = (hk, ev) => ev.type === 'ask' && cProc.get(hk)?.answered.has(ev.rq);
    return { procs, events: events.filter((e) => !answered(e.hk, e.o)), off };
  },
  async send(sys, sid, text, dev, perm = 'acceptEdits', images = []) {
    const pc = dev.id === 'guest'; // PC 접속(손님)
    if (!(pc ? [...GUEST_PERMS, ...(door.guest.autoOk() ? ['auto'] : [])] : PHONE_PERMS).includes(perm)) return { ok: false, why: pc ? 'PC에서는 이 모드를 쓸 수 없어요' : '폰에서는 이 모드를 쓸 수 없어요' }; // PC의 자동 모드는 폰이 허락했을 때만
    const s = systemOf(sys);
    if (!s?.exists) return { ok: false, why: '없는 시스템이에요' };
    text = String(text || '').slice(0, 32000);
    const imgs = phoneImages(images);
    if (imgs.why) return { ok: false, why: imgs.why };
    if (!text.trim() && !imgs.length) return { ok: false, why: '보낼 글이 없어요' };
    if (sid && !belongs(s, sid)) return { ok: false, why: '이 시스템의 대화가 아니에요' };
    // 터미널에서 열린 대화는 보내지 않는다(한 대화에 claude가 둘이면 기록이 갈라진다): 폰이 띄운 프로세스가 있어도
    if (sid && termSids().has(sid)) return { ok: false, term: true, why: '이 대화는 터미널에서 열려 있어요. 채팅으로 옮긴 뒤에 보내 주세요' };
    await chatPlist();
    let hk = sid ? [...cProc].find(([, p]) => p.sid === sid && p.sys === sys)?.[0] || null : null;
    if (hk) {
      const q = cProc.get(hk);
      if (q.by !== 'phone' || q.dev !== dev.id) {
        const who = q.by === 'phone' ? q.devName || '다른 기기' : '맥';
        if (q.busy) return { ok: false, busy: true, by: who, why: `${who}에서 진행 중이에요. 끝나면 이어서 쓸 수 있어요` }; // 그 차례가 끝날 때까지 기다린다
        await chatc.call('pkill', hk).catch(() => {}); // 쉬는 중: 끄고 여기서 이어 간다(맥은 그 대화를 따라 보며 다음 차례를 기다린다)
        await waitGone(hk);
        hk = null;
      } else if (q.perm !== perm) {
        // 모드가 다르면: 쉬는 중이면 끄고 새 모드로 --resume, 답하는 중이면 끝난 뒤에(넘겨받은 맥 프로세스가 권한 무시일 수 있다)
        if (!q.busy) { await chatc.call('pkill', hk).catch(() => {}); await waitGone(hk); hk = null; }
        else if (!PHONE_PERMS.includes(q.perm)) return { ok: false, why: '다른 모드로 답하는 중이에요. 끝난 뒤에 보낼 수 있어요' };
      }
    }
    if (!hk) {
      const key = `${sys}~p${++chatN}`;
      hk = `${key}#${Date.now().toString(36)}`;
      const meta = { key, sys, sessionId: sid || null, busy: false, by: 'phone', dev: dev.id, devName: dev.name, perm };
      procOf(hk, meta);
      const r = await chatClient().call('popen', hk, { file: '/bin/zsh', args: ['-l', '-c', 'exec ' + chatCommand({ perm, ask: pc ? guestAsk(s) : null }, sid, CLAUDE_BIN)], cwd: s.cwd, env: termEnv(sys, false), meta }).catch(() => null);
      if (!r?.pid) { cProc.delete(hk); return { ok: false, why: 'Claude를 켜지 못했어요' }; }
      log('외부 기기에서 채팅을 켬', sys, dev.name);
    }
    const p = cProc.get(hk);
    if (!p.turn) { // 새 차례(서브 에이전트만 도는 중에 보내도): 여기부터 다시 붙을 때 줄 출력
      p.busy = p.turn = true; p.seenBusy = true;
      await chatc.call('pmark', hk).catch(() => {});
      await chatc.call('pmeta', hk, { busy: true, at: Date.now() }).catch(() => {});
      cEmit(sys, 'state', chatStateOf(hk, p));
    }
    await chatc.pwrite(hk, JSON.stringify({ type: 'user', message: { role: 'user', content: userContent(text.trim() ? text : '', imgs) } }) + '\n'); // 긴 줄은 나눠서(termclient)
    if (p.sid) broadcast({ ev: 'chat-phone', d: { sid: p.sid } }, 'app'); // 맥에 같은 대화가 열려 있으면 따라 보게
    return { ok: true, hk };
  },
  // 허락·질문·계획에 답한다. 도구 입력은 문이 받은 원래 것(폰이 바꿔 보내지 못하게), 질문 카드는 답만 덧붙인다.
  // opener = PC 접속을 연 폰: PC가 띄운 claude의 허락은 그 폰이 한다. PC는 질문·계획 카드만(도구 허락은 못 한다)
  async reply(sys, hk, rq, allow, answers, message, dev, opener = false) {
    const p = cProc.get(hk);
    if (!p || p.sys !== sys) return { ok: false, why: '이 대화는 이미 끝났어요' };
    if (p.by !== 'phone' || (p.dev !== dev.id && !(opener && p.dev === 'guest'))) return { ok: false, why: '다른 곳에서 진행 중인 차례예요. 그쪽에서 답할 수 있어요' };
    const a = p.asks.get(rq);
    if (!a || p.answered.has(rq)) return { ok: false, why: '이미 답했거나 끝난 요청이에요' };
    if (dev.id === 'guest' && a.tool !== 'AskUserQuestion' && a.tool !== 'ExitPlanMode') return { ok: false, why: 'PC에서는 허락할 수 없어요. 폰에서 허락해 주세요' };
    let input = a.input;
    if (allow && a.tool === 'AskUserQuestion') {
      const ans = {};
      for (const [k, v] of Object.entries(answers && typeof answers === 'object' ? answers : {}).slice(0, 10)) if (typeof v === 'string') ans[String(k).slice(0, 2000)] = v.slice(0, 4000);
      input = { ...a.input, answers: ans };
    }
    const response = allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: String(message || '사용자가 거부했습니다').slice(0, 1000) };
    p.answered.add(rq);
    await chatc.call('pwrite', hk, JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: rq, response } }) + '\n');
    await chatc.call('pmeta', hk, { answered: [...p.answered].slice(-50) }).catch(() => {});
    cEmit(sys, 'answered', { hk, rq, by: dev.name });
    cEmit(sys, 'state', chatStateOf(hk, p));
    broadcast({ ev: 'chat-answered', d: { hk, rq, by: dev.name } }, 'app'); // 맥 화면의 같은 카드를 닫는다
    return { ok: true, tool: a.tool };
  },
  // 그 시스템 Garden 터미널의 claude만(가볍게, 폰 터미널 줄의 '채팅으로 옮기기'가 3초마다 묻는다)
  async termOf(sys) { const c = await termClaudeIn(sys).catch(() => null); return c ? { sid: c.sid, status: c.status } : null; },
  procOf: (sys, hk) => { const p = cProc.get(hk); return p && p.sys === sys ? chatStateOf(hk, p) : null; },
  async stop(sys, hk, dev, opener = false) {
    const p = cProc.get(hk);
    if (!p || p.sys !== sys) return { ok: false, why: '이미 끝났어요' };
    if (p.by !== 'phone' || (p.dev !== dev.id && !(opener && p.dev === 'guest'))) return { ok: false, why: '다른 곳에서 진행 중인 차례예요' };
    await chatc.call('pkill', hk).catch(() => {});
    return { ok: true };
  },
  // 맥이 답했다(맥 앱이 알린다): 폰의 그 카드를 닫는다
  answeredElsewhere(hk, rq) { const p = cProc.get(hk); if (!p) return; p.answered.add(rq); if (p.sys) { cEmit(p.sys, 'answered', { hk, rq, by: '맥' }); cEmit(p.sys, 'state', chatStateOf(hk, p)); } },
  // 터미널 → 채팅: 터미널의 claude가 쉬는 중이면 ⌃C 두 번으로 끄고(대화는 기록에 남는다) 그 대화를 채팅으로 연다(맥 '채팅으로 옮기기'와 같다)
  async fromTerm(sys, dev) {
    const c = await termClaudeIn(sys);
    if (!c) return { ok: false, why: '터미널에서 도는 Claude가 없어요' };
    if (c.job && !c.sid) return { ok: false, why: '이 대화를 맡은 백그라운드 세션이 끝났어요. 대화 목록에서 열어 주세요' };
    if (c.status !== 'idle') return { ok: false, why: c.status === 'busy' ? 'Claude가 작업 중이에요. 끝난 뒤에 옮길 수 있어요' : 'Claude가 답을 기다리고 있어요. 터미널에서 답한 뒤에 옮겨 주세요' };
    for (let round = 0; round < 3 && pidAlive(c.pid); round++) {
      await termCall('write', sys, '\x03');
      await sleep(150);
      await termCall('write', sys, '\x03');
      for (let i = 0; i < 15 && pidAlive(c.pid); i++) await sleep(100);
    }
    if (pidAlive(c.pid)) return { ok: false, why: '터미널의 Claude를 끄지 못했어요' };
    // 백그라운드로 보낸 대화: 창을 꺼도 백그라운드 세션이 대화를 들고 있어 그것도 멈춘다(대화는 남는다, 맥 claude:stopJob과 같다)
    if (c.job && !(await stopJob(c.job, systemOf(sys)?.cwd))) return { ok: false, why: `백그라운드 세션을 멈추지 못했어요. 터미널에서 claude stop ${c.job}` };
    log('외부 기기에서 대화를 채팅으로 옮김', sys, dev.name);
    return { ok: true, sid: c.sid };
  },
  // 채팅 → 터미널: 채팅 claude를 내리고 터미널 셸에 claude --resume. 터미널이 없으면 폰 크기로 켠다
  async toTerm(sys, sid, dev, cols, rows, dark) {
    const s = systemOf(sys);
    if (!s?.exists || !belongs(s, sid)) return { ok: false, why: '이 시스템의 대화가 아니에요' };
    await chatPlist();
    const hk = [...cProc].find(([, p]) => p.sid === sid && p.sys === sys)?.[0];
    if (hk && cProc.get(hk).busy) return { ok: false, why: 'Claude가 답하는 중이에요. 끝난 뒤에 옮길 수 있어요' };
    if (termSids().has(sid)) return { ok: true, already: true };
    const has = fs.existsSync(TERM_SOCK) && ((await termCall('list').catch(() => null)) || []).some((t) => t.tid === sys);
    if (has) {
      const fg = await termCall('fg', sys).catch(() => null);
      if (fg && !/^-?(zsh|bash|sh|fish)$/.test(fg)) return { ok: false, why: `터미널에서 ${fg}이(가) 돌고 있어요. 끝낸 뒤에 옮겨 주세요` };
    }
    if (hk) { await chatc.call('pkill', hk).catch(() => {}); await waitGone(hk); }
    if (!has) {
      const r = await terms.start(sys, dev.id, dev.name, cols, rows, dark);
      if (!r.ok) return r;
    }
    await termCall('write', sys, `claude --resume ${sid}\r`);
    log('외부 기기에서 대화를 터미널로 옮김', sys, dev.name);
    return { ok: true };
  },
};

/* ---------- 플랜 사용량(폰 첫 화면 CLAUDE 옆 링, 2026-11-26 사용자 요청: 폰에서는 사용량을 볼 수 없었다) ----------
   맥 상단 바와 같은 값. 맥 앱이 읽을 때마다 원문을 넘겨 준다(usage). 문이 직접 읽는 것(claude -p /usage, 모델 호출 없음, 약 4초)은
   폰이 첫 화면을 볼 때만: 값이 없을 때(5분에 한 번 시도), 앱이 꺼져 있고 Claude가 일하는 동안 5분마다(앱이 켜져 있으면 앱이 읽는다:
   둘이 함께 띄우지 않게), 폰에서 카드를 열 때(30초 안에 읽었으면 그대로) */
const usage = { rows: [], at: 0, tried: 0, failed: false, run: null };
const usageInfo = () => ({ rows: usage.rows, at: usage.at, loading: !!usage.run, failed: usage.failed });
function usageSet(text) {
  const rows = usageRows(text);
  usage.failed = !rows.length;
  if (rows.length) { usage.rows = rows; usage.at = Date.now(); }
}
function usageRead() {
  if (usage.run) return usage.run;
  usage.tried = Date.now();
  usage.run = new Promise((resolve) => {
    let out = '', p;
    try { p = spawn('/bin/zsh', ['-l', '-c', `exec ${CLAUDE_BIN} -p --no-session-persistence --output-format json /usage`], { cwd: os.homedir(), env: cleanEnv(), stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return resolve(null); }
    const timer = setTimeout(() => p.kill(), 30e3);
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => resolve(null));
    p.on('close', () => { clearTimeout(timer); try { resolve(String(JSON.parse(out).result || '')); } catch { resolve(null); } });
  }).then((text) => { usageSet(text); usage.run = null; if (usage.failed) log('플랜 사용량을 읽지 못함'); return usageInfo(); });
  return usage.run;
}
// 어디서든(시스템 밖·Garden 밖 포함) Claude가 일하는 중: 사용량은 이때만 오른다(맥 usageWatch와 같은 기준)
function claudeBusyAnywhere() {
  let files = [];
  try { files = fs.readdirSync(SESS_DIR).filter((f) => /^\d+\.json$/.test(f)); } catch {}
  return files.some((f) => { try { const j = JSON.parse(fs.readFileSync(path.join(SESS_DIR, f), 'utf8')); return (j.status === 'busy' || j.status === 'waiting') && !j.parkedJobId && pidAlive(j.pid); } catch { return false; } });
}
const usageApi = {
  info: usageInfo,
  // 폰이 첫 화면을 읽을 때(10초마다)
  tick() {
    if (usage.run || Date.now() - usage.tried < 5 * 60e3) return;
    if (!usage.at || (!hasRole('app') && Date.now() - usage.at > 5 * 60e3 && claudeBusyAnywhere())) usageRead();
  },
  // 폰에서 카드를 열 때: ms 안에 읽은 값이면 그대로, 아니면 다시 읽고 끝나면 답한다
  want: (ms) => (usage.run || Date.now() - Math.max(usage.tried, usage.at) > ms ? usageRead() : Promise.resolve(usageInfo())),
};

// 폰 메모(2026-11-27): 맥 메모와 같은 파일·같은 사본 규칙(src/memos.js). 폰은 마지막으로 받은 글(base)과 함께 보내고,
// 그사이 맥에서 바뀌었으면 덮지 않고 지금 글을 돌려준다(둘이 동시에 고치면 나중에 쓴 쪽이 이기던 것을 폰 쪽에서만이라도 막는다)
let memosObj = null;
const memos = () => (memosObj ||= createMemos({ dir: () => process.env.GARDEN_TEST_MEMOS || path.join(path.dirname(settings.file), 'memos'), // 시험: 임시 폴더
   backupDir: path.join(userData, 'memos'), valid: (id) => !!systemOf(id) }));
const memoApi = {
  async get(id) {
    const r = await memos().get(id);
    return r.error ? { ok: false, why: r.error === 'unknown system' ? '없는 시스템이에요' : '메모 파일을 읽지 못했어요' } : { ok: true, text: r.text };
  },
  async set(id, text, base) {
    if (typeof text !== 'string' || text.length > 200000) return { ok: false, why: '메모가 너무 길어요' };
    const cur = await memos().get(id);
    if (cur.error) return { ok: false, why: '메모 파일을 읽지 못했어요' };
    if (typeof base === 'string' && cur.text !== base && cur.text !== text) return { ok: false, conflict: true, text: cur.text, why: '맥에서 바뀐 메모를 불러왔어요' };
    return memos().write(id, text) ? { ok: true } : { ok: false, why: '저장하지 못했어요' };
  },
};

// 폰 할 일(2026-11-27): 맥 할 일 패널과 같은 판단(app.js taskGroups). 표(docs/TODO.md)와 요청마다 고른 할 일(userData/tasks)은 읽기만,
// 고르기(Haiku)는 맥 앱이 한다. '지금' = 그 할 일이 마지막 요청인 세션이 작업 중·기다림
let tasksObj = null;
const tasksOf = () => (tasksObj ||= createTasks({ dir: path.join(userData, 'tasks'), env: process.env, track: () => {} }));
function liveSessions(s) {
  const out = new Map(); // sessionId → '채팅' | '터미널'
  let files = [];
  try { files = fs.readdirSync(SESS_DIR).filter((f) => /^\d+\.json$/.test(f)); } catch {}
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(SESS_DIR, f), 'utf8')); } catch { continue; }
    if (!j?.pid || !j.sessionId || !j.cwd || j.parkedJobId || !pidAlive(j.pid) || !(j.status === 'busy' || j.status === 'waiting')) continue;
    if (j.cwd !== s.cwd && !j.cwd.startsWith(s.cwd + '/')) continue;
    out.set(j.sessionId, j.entrypoint === 'sdk-cli' ? '채팅' : '터미널');
  }
  return out;
}
const tasksApi = {
  async view(id) {
    const s = systemOf(id);
    if (!s?.exists) return { ok: false, why: '없는 시스템이에요' };
    const d = await tasksOf().get(s.cwd);
    const base = { ok: true, linked: d.linked, file: d.file, err: d.err || null };
    if (!d.items) return { ...base, items: null };
    const live = liveSessions(s), lastOf = {};
    for (const t of d.turns || []) if (!lastOf[t.sid] || t.at >= lastOf[t.sid].at) lastOf[t.sid] = t;
    const turnsOf = (name) => (d.turns || []).filter((t) => t.item === name).slice(-4).reverse().map((t) => ({ at: t.at, ask: String(t.ask || '').slice(0, 200), reply: String(t.reply || '').slice(0, 200), sid: t.sid }));
    const g = { run: [], todo: [], hold: [], done: [] };
    for (const it of d.items) {
      const m = d.map?.[it.name], on = it.state === '끝남' ? [] : [...live.keys()].filter((sid) => lastOf[sid]?.item === it.name);
      const x = { name: it.name, flow: it.flow, state: it.state, why: it.why, when: it.when, last: m?.last || 0, sid: m?.sid || null, now: on.length ? live.get(on[0]) : null, nowSid: on[0] || null, doneAt: it.doneAt || 0, turns: turnsOf(it.name) };
      if (it.state === '끝남') g.done.push(x);
      else if (on.length || (m && it.state === '할 일')) g.run.push(x);
      else if (it.state === '할 일') g.todo.push(x);
      else g.hold.push(x);
    }
    g.run.sort((a, b) => (!!b.now - !!a.now) || b.last - a.last);
    g.done.sort((a, b) => b.doneAt - a.doneAt);
    g.done = g.done.slice(0, 30);
    const names = new Set(d.items.filter((x) => x.state !== '끝남').map((x) => x.name));
    const loose = [...live.keys()].filter((sid) => !names.has(lastOf[sid]?.item)).map((sid) => ({ sid, kind: live.get(sid), ask: String(lastOf[sid]?.ask || '').slice(0, 200) }));
    return { ...base, items: d.items.length, groups: g, loose };
  },
};

// 공유 링크(2026-12-25 사용자 결정): 파일 하나를 링크로 보여 주기. 목록은 userData/remote/shares.json, 손님 입구(8443)가 준다
const shares = createShares({
  dataDir: rDir,
  systems: () => settings.systems().filter((s) => s.exists).map((s) => ({ id: s.id, name: s.name, root: s.cwd })),
  onChange: () => broadcast({ ev: 'shares' }),
});

const door = createDoor({
  shares,
  dataDir: rDir,
  usage: usageApi,
  terms,
  chat,
  memo: memoApi,
  tasks: tasksApi,
  verifyMs: () => (Number(cfg.verifyMinutes) > 0 ? Number(cfg.verifyMinutes) : 10) * 60e3, // Face ID 한 번으로 다시 묻지 않는 시간(마지막으로 쓴 때부터). config.json의 verifyMinutes
  termAssets: TERM_ASSETS,
  host: () => ts.host,
  systems: phoneSystems,
  files: fileSystems,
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
  pushKey: () => VAPID.pub,
  onPushOn: (t) => pushOne(t, { title: 'Garden', body: '알림을 켰어요. Claude가 기다리거나 일을 끝낼 때, 시스템이 알림을 보낼 때 알려 드려요', tag: 'garden-on', url: '/' }),
  // 받을 알림의 '시스템' 칸: 알림을 보낼 수 있는 시스템(예정 알림 목록이 있거나, 정기 작업이 켜져 있음). alarms·jobs는 아래에서 만든다(부를 때는 있다)
  senders: () => {
    const m = new Map();
    for (const a of alarms.info()) m.set(a.id, { id: a.id, name: a.name, alarms: a.n, next: a.next[0] || null, job: false });
    for (const j of jobs.info()) if (!j.off) m.set(j.id, { ...(m.get(j.id) || { id: j.id, name: j.name, alarms: null, next: null }), job: true });
    return [...m.values()];
  },
  onChange: (what, data) => broadcast({ ev: what, d: data }),
  touchIcon: path.join(__dirname, 'touch-icon.png'),
  onGuest: (ev, info) => guestEvent(ev, info),
  guestFunnel: () => gFunnel,
});

// ---------- 손님 입구: PC 접속(2026-12-23)과 공유 링크(2026-12-25)가 쓰는 동안만 듣고 Funnel(인터넷 주소)을 연다 ----------
// PC 접속이 열려 있으면 8443·10000, 공유 링크가 하나라도 있고 외부 기기 연결이 켜져 있으면 8443만. 둘 다 아니면 닫는다.
// 열고 닫기는 한 줄로 차례로(guestSync): 지금 열려 있어야 할 포트를 보고 맞춘다. 끝나면 바로 닫고,
// Garden Gate가 다시 켜지면(문이 죽었다 살아나도) 상태가 없으니 처음에 남은 Funnel부터 정리한다(열린 채 남지 않게)
const GUEST_PORTS = [GUEST_APP, GUEST_SYS];
let gFunnel = { state: 'off' }, sFunnel = { state: 'off' }, gUp = false, gq = Promise.resolve(), sTried = 0;
const fOn = new Set(); // 지금 우리가 열어 둔 Funnel 포트
const guestTarget = () => `http://127.0.0.1:${cfg.guestPort}`;
const shareWant = () => cfg.enabled && !closing && shares.count() > 0;
function guestSync() { gq = gq.then(guestApply).catch((e) => { gFunnel = { state: 'error', why: e.message }; broadcast({ ev: 'guest' }); }); return gq; }
async function guestApply() {
  const pc = door.guest.isOpen(), sh = shareWant();
  const want = new Set([...(pc ? GUEST_PORTS : []), ...(sh ? [GUEST_APP] : [])]);
  if (want.size && !gUp) {
    try { cfg.guestPort = await door.guest.listen(cfg.guestPort); } catch { cfg.guestPort = await door.guest.listen(0); }
    gUp = true;
    saveCfg();
    log('손님 입구 열림', cfg.guestPort);
  }
  const drop = [...fOn].filter((p) => !want.has(p));
  if (drop.length) {
    if (!NO_SERVE) {
      if (!ts.host) ts = await remote.status();
      if (ts.host) { const errs = await remote.funnelOff(ts.host, drop, guestTarget()); if (errs.length) log('인터넷 주소를 닫지 못함', errs.join(' · ')); }
    }
    for (const p of drop) fOn.delete(p);
    log('인터넷 주소 닫음', drop.join(','));
  }
  if (!pc) gFunnel = { state: 'off' };
  if (!sh) sFunnel = { state: 'off' };
  const add = [...want].filter((p) => !fOn.has(p));
  if (add.length) {
    let r = { ok: true };
    if (!NO_SERVE) {
      if (!ts.host) ts = await remote.status();
      if (!ts.host) r = { ok: false, why: 'Tailscale이 꺼져 있어요' };
      else {
        if (pc) gFunnel = { state: 'opening' };
        if (sh && add.includes(GUEST_APP)) sFunnel = { state: 'opening' };
        broadcast({ ev: 'guest' });
        sTried = Date.now();
        r = await remote.funnelOn(ts.host, add, guestTarget());
      }
    }
    if (r.ok) for (const p of add) fOn.add(p);
    log(r.ok ? `인터넷 주소 열림 ${add.join(',')}` : `인터넷 주소를 열지 못함: ${r.why}`);
    const e = r.ok ? null : { state: 'error', why: r.why, enable: r.enable || null };
    if (e && pc) gFunnel = e;
    if (e && sh && add.includes(GUEST_APP)) sFunnel = e;
  }
  if (pc && GUEST_PORTS.every((p) => fOn.has(p))) gFunnel = { state: 'on' };
  if (sh && fOn.has(GUEST_APP)) sFunnel = { state: 'on' };
  if (!want.size && gUp) { await door.guest.close(); gUp = false; log('손님 입구 닫음'); }
  broadcast({ ev: 'guest' });
  if (door.guest.isOpen() !== pc || shareWant() !== sh) return guestApply(); // 여는 사이에 바뀌었으면 바로 맞춘다
}
// 문이 알린다: 열림 → 손님 입구·Funnel, 들어옴·끝남 → 연 폰에 알림. 끝나면 PC가 잡고 있던 시스템을 놓는다(맥 화면의 'PC에서 보고 있어요')
function guestEvent(ev, info) {
  if (ev === 'open') { if (gFunnel.state === 'error') gFunnel = { state: 'off' }; guestSync(); }
  if (ev === 'end') {
    for (const [id, h] of holder) if (h.who === 'ext:guest') holder.delete(id);
    // PC가 띄운 채팅 claude는 연 폰이 이어받는다(하던 일은 끊지 않고, 남은 허락·멈추기는 폰에서)
    const name = door.devices.list().find((d) => d.id === info?.by)?.name || '폰';
    for (const [hk, p] of cProc) {
      if (p.dev !== 'guest') continue;
      Object.assign(p, { dev: info?.by || null, devName: name });
      chatc?.call('pmeta', hk, { dev: p.dev, devName: name }).catch(() => {});
      if (p.sys) cEmit(p.sys, 'state', chatStateOf(hk, p));
    }
    guestSync();
  }
  const t = door.pushTargets().find((x) => x.id === info?.by);
  if (t && ev === 'in') pushOne(t, { title: 'Garden', body: `PC가 들어왔어요 · ${info.name || 'PC'} · 다 쓰면 끝내기를 눌러 주세요`, tag: 'garden-guest', url: '/' });
  if (t && ev === 'end' && info.had) pushOne(t, { title: 'Garden', body: `PC 접속을 끝냈어요 · ${info.text}`, tag: 'garden-guest', url: '/' });
  log('PC 접속', ev, info?.why || info?.name || '');
  broadcast({ ev: 'guest' });
}
// 시작할 때: 지난번에 열어 둔 Funnel이 남아 있으면 닫는다(우리 손님 입구를 가리키는 것만)
async function guestCleanup() {
  if (NO_SERVE) return;
  const st = await remote.status().catch(() => null);
  if (!st?.host) return;
  const errs = await remote.funnelOff(st.host, GUEST_PORTS.filter((p) => !(p === GUEST_APP && shareWant())), guestTarget()).catch((e) => [e.message]); // 공유 링크가 쓰는 8443은 두고 바로 다시 연다
  if (errs.length) log('지난 PC 접속 인터넷 주소를 닫지 못함', errs.join(' · '));
}

async function assignPorts() {
  const used = new Set([443, cfg.doorPort, cfg.guestPort, GUEST_APP, GUEST_SYS, ...Object.values(cfg.phonePorts), ...Object.values(cfg.filePorts)]); // 8443·10000은 PC 접속(Funnel)
  let changed = false;
  // 파일 입구는 47400번부터 시스템마다 하나(Tailscale Serve만 듣는 포트. 맥 안 서버 포트(47100~)와 겹치지 않게)
  let next = 47400;
  for (const s of settings.systems().filter((x) => x.exists)) {
    if (cfg.filePorts[s.id]) continue;
    while (used.has(next)) next++;
    cfg.filePorts[s.id] = next;
    used.add(next);
    changed = true;
  }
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
    const want = [443, ...phoneSystems().map((s) => s.port), ...fileSystems().map((s) => s.port)];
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
  if (shareWant() && sFunnel.state === 'error' && Date.now() - sTried > 5 * 60e3) guestSync(); // 공유 링크의 인터넷 주소를 못 열었으면 5분마다 다시(Tailscale이 다시 켜졌을 수 있다)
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
/* 세션 파일의 parkedJobId = 그 창의 대화를 백그라운드(claude agents)로 보냈다. 그 창의 파일은 보낼 때의 상태(작업 중)에 멈춰 있고
   대화는 백그라운드 세션의 파일이 이어 적는다. Claude Code도 이런 파일은 그 대화의 프로세스로 치지 않는다(2.1.332 코드 확인).
   상태를 보는 곳은 모두 뺀다(2026-11-29: 이 파일이 1시간 반 넘게 '작업 중'으로 남아 메뉴 막대에 1이 붙어 있었다. 맥 main claude:status도 같다) */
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
  // 한 대화를 claude 둘이 열고 있으면 대화마다 가장 바쁜 상태 하나로 본다(알림 pushTick과 같다). 파일마다 따로 보면 3초마다
  // 쉼 ↔ 작업 중을 번갈아 끝남이 하나씩 쌓였다(2026-11-29 사용자 피드백: 메뉴 막대 ✓43이 계속 늘었다. 백그라운드로 보낸 창 + 그 백그라운드 세션)
  const RANK = { wait: 2, busy: 1, idle: 0 }, byKey = new Map();
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(SESS_DIR, f), 'utf8')); } catch { continue; }
    if (!j?.pid || !j.cwd || j.parkedJobId || !pidAlive(j.pid)) continue; // 백그라운드로 보낸 창(SESS_DIR 위)
    const s = sysOf(j.cwd);
    if (!s) continue; // Garden 시스템의 Claude만(메뉴 막대와 같은 사용자 결정)
    const k = j.sessionId || 'pid:' + j.pid, prev = offPrev.get(k);
    let st = j.status === 'busy' ? 'busy' : j.status === 'waiting' ? 'wait' : 'idle';
    if (st === 'wait' && j.waitingFor === 'dialog open' && prev && prev !== 'busy' && prev !== 'wait') st = prev;
    const had = byKey.get(k);
    if (!had || RANK[st] > RANK[had.st]) byKey.set(k, { j, s, st });
  }
  for (const [k, { j, s, st }] of byKey) {
    const prev = offPrev.get(k);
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

/* ---------- 알림(웹 푸시, 원격 접속 6-4) ----------
   그 시스템의 Claude가 허락·답을 기다리게 되거나(작업 중 → 기다림) 일을 끝내면(작업 중·기다림 → 쉼) 알림을 구독한 폰에 보낸다.
   세션 파일(~/.claude/sessions)로 안다: 터미널·맥 채팅·폰 채팅 모두(채팅 claude도 sdk-cli로 적는다).
   언제(2026-11-25 사용자와 정함, 맥의 섬·말풍선과 겹치지 않게): 폰에서 시킨 일(폰이 띄운 채팅 claude·폰이 이어 쓰는 터미널)은 늘,
   맥에서 시킨 일은 맥 앞에 아무도 없을 때만(Gate가 아는 '사람이 쓰는 중'). 폰이 그 시스템의 Claude 화면을 보고 있으면 보내지 않는다(look).
   알림 글은 시스템 이름 + 상태(+ 걸린 시간)만: 명령·대화 내용은 넣지 않는다(푸시 서버를 거친다. 내용은 암호화돼 있어도 최소한만).
   알림을 누르면 그 대화(채팅) 또는 그 터미널이 열린다 */
const VAPID = webpush.vapidKeys(path.join(rDir, 'vapid.json'));
const pushPrev = new Map(); // 세션 → { st, since }
function pushOne(t, payload) {
  webpush.send(t.sub, payload, VAPID, { topic: payload.tag }).then((r) => {
    if (r.status === 404 || r.status === 410) door.pushGone(t.id); // 폰에서 알림을 끄거나 앱을 지웠다
    else if (r.status >= 400) log('알림을 보내지 못함', t.name, r.status);
  }, (e) => log('알림을 보내지 못함', t.name, e.message));
}
function pushTick() {
  const targets = door.pushTargets();
  if (!targets.length) { pushPrev.clear(); return; }
  const hidden = new Set(door.hidden.list()), sys = settings.systems().filter((s) => s.exists && !hidden.has(s.id));
  const sysOf = (cwd) => sys.filter((s) => cwd === s.cwd || cwd.startsWith(s.cwd + '/')).sort((a, b) => b.cwd.length - a.cwd.length)[0];
  let files = [];
  try { files = fs.readdirSync(SESS_DIR).filter((f) => /^\d+\.json$/.test(f)); } catch {}
  const seen = new Set();
  // 한 대화(세션 id)를 claude 둘이 함께 열고 있을 수 있다(폰 채팅의 쉬는 claude + 터미널의 claude --resume). 파일마다 따로 보면 3초마다 쉼 ↔ 작업 중이
  // 번갈아 '끝났어요'가 쌓였다(2026-11-27 사용자 피드백: 폰에 끝났어요 8개). 대화마다 가장 바쁜 상태 하나로 본다(기다림 > 작업 중 > 쉼)
  const RANK = { wait: 2, busy: 1, idle: 0 }, byKey = new Map();
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(SESS_DIR, f), 'utf8')); } catch { continue; }
    if (!j?.pid || !j.cwd || j.parkedJobId || !pidAlive(j.pid)) continue; // 백그라운드로 보낸 창(SESS_DIR 위)
    const s = sysOf(j.cwd);
    if (!s) continue;
    const k = j.sessionId || 'pid:' + j.pid, prev = pushPrev.get(k);
    let st = j.status === 'busy' ? 'busy' : j.status === 'waiting' ? 'wait' : 'idle';
    if (st === 'wait' && j.waitingFor === 'dialog open' && prev?.st !== 'busy') st = prev?.st || 'idle'; // 사용자가 직접 연 /usage 같은 창(앱과 같은 규칙)
    const had = byKey.get(k);
    if (!had || RANK[st] > RANK[had.st]) byKey.set(k, { j, s, st });
  }
  for (const [k, { j, s, st }] of byKey) {
    const prev = pushPrev.get(k);
    seen.add(k);
    pushPrev.set(k, { st, since: prev && prev.st === st ? prev.since : Date.now(), busyAt: st === 'busy' ? (prev?.st === 'busy' || prev?.st === 'wait' ? prev.busyAt : Date.now()) : prev?.busyAt });
    if (!prev) continue; // 처음 본 세션은 알리지 않는다(문이 막 켜졌을 때 쏟아지지 않게)
    const ev = st === 'wait' && prev.st === 'busy' ? 'wait' : st === 'idle' && (prev.st === 'busy' || prev.st === 'wait') ? 'done' : null;
    if (!ev) continue;
    const chat = j.entrypoint === 'sdk-cli';
    const fromPhone = chat ? [...cProc.values()].some((p) => p.sid === j.sessionId && p.by === 'phone') : tHold.has(s.id);
    if (!fromPhone && attended()) continue; // 맥에서 시킨 일은 맥 앞에 아무도 없을 때만
    const mins = prev.busyAt ? Math.round((Date.now() - prev.busyAt) / 60e3) : 0;
    const pcRun = chat && [...cProc.values()].some((p) => p.sid === j.sessionId && p.dev === 'guest'); // PC 접속에서 시킨 일: 허락은 폰에서
    const body = ev === 'wait' ? (pcRun ? `PC에서 시킨 일이 ${WAIT_SAY[WAIT_WHY[j.waitingFor]] || '기다려요'} · 눌러서 답해 주세요` : WAIT_SAY[WAIT_WHY[j.waitingFor]] || '기다려요') : `끝났어요${mins >= 1 ? ` · ${mins}분` : ''}`;
    const url = chat && SID_RE.test(j.sessionId || '') ? `/#${encodeURIComponent(s.id)}:chat:${j.sessionId}` : `/#${encodeURIComponent(s.id)}:${chat ? 'chat' : 'term'}`;
    for (const t of targets) if (!door.lookingAt(t.id, s.id, 15e3) && (pcRun || !t.off.includes(ev))) pushOne(t, { title: s.name, body, tag: k, url }); // 받을 알림에서 끈 종류는 빼고(PC에서 시킨 일의 허락은 이 폰만 할 수 있어 늘)
  }
  for (const k of pushPrev.keys()) if (!seen.has(k)) pushPrev.delete(k);
}
setInterval(pushTick, OFF_TICK).unref();

/* ---------- 정기 작업(src/remote/jobs.js, 2026-11-26 사용자와 정함) ----------
   시스템 폴더의 jobs.mjs를 1시간마다·맥이 깰 때·켜진 뒤 2분에 실행만 한다(언제 무엇을 할지는 스크립트가 정한다).
   서버와 같은 Node·환경, 작업 폴더는 시스템 폴더. 숨긴 시스템도 돌린다(숨기기는 외부 기기 목록에서만, 끄기는 시스템마다 스위치).
   미루기: 뜨거움·배터리 20% 미만(전원 없음)·저전력 모드·플랜 사용량 90% 이상(1시간 안에 읽은 값일 때만: 오래된 값으로 며칠씩 막지 않게).
   알림(@@garden notify): 6-4와 같은 규칙으로 맥 앞에 있으면 맥(말풍선, Garden을 보고 있으면 앱 안 알림), 없으면 폰 푸시.
   macOS 알림 센터는 쓰지 않는다(2026-11-16 사용자 결정: 쌓인다). 숨긴 시스템은 폰으로 열 수 없어 폰에는 보내지 않는다 */
function jobDefer() {
  if (mac?.thermal === 'serious' || mac?.thermal === 'critical') return '맥이 뜨거워요';
  const b = mac?.battery;
  if (b && !b.ac && b.pct < 20) return `배터리 ${b.pct}%`;
  if (mac?.lowPower) return '저전력 모드';
  const hi = Math.max(0, ...usage.rows.map((r) => r.pct || 0));
  if (usage.at && Date.now() - usage.at < 60 * 60e3 && hi >= 90) return `플랜 사용량 ${hi}%`;
  return null;
}
// 그 시스템 알림을 받을 폰: 외부 기기에서 숨긴 시스템은 폰으로 열 수 없어 빼고, 받을 알림에서 그 시스템을 끈 폰도 뺀다
const sysTargets = (s) => (door.hidden.list().includes(s.id) ? [] : door.pushTargets().filter((t) => !t.off.includes('sys:' + s.id)));
function jobNotify(s, n) {
  const targets = sysTargets(s);
  if (hasRole('app') && (attended() || !targets.length)) { broadcast({ ev: 'job-note', d: { id: s.id, name: s.name, ...n } }, 'app'); return; }
  const url = `/#${encodeURIComponent(s.id)}${n.path ? ':page:' + encodeURIComponent(n.path) : ''}`;
  for (const t of targets) pushOne(t, { title: n.title, body: n.body, tag: `job:${s.id}:${n.tag || 'note'}`, url });
}
const testJobs = process.env.GARDEN_TEST_JOBS ? JSON.parse(process.env.GARDEN_TEST_JOBS) : null; // 시험용(test-agent): 가짜 시스템 폴더·빠른 시계
const jobs = createJobs({
  systems: () => testJobs?.systems || settings.systems(), env, exe: process.execPath, stateFile: path.join(rDir, 'jobs.json'),
  defer: jobDefer, notify: jobNotify, log, changed: () => broadcast({ ev: 'jobs' }, 'gate'), statusChanged: () => broadcast({ ev: 'jobs-status' }, 'app'),
  ...(testJobs ? { startDelay: testJobs.start, everyMs: testJobs.every, tickMs: 100 } : {}),
});
/* ---------- 예정 알림(src/remote/alarms.js, 2026-12-25 사용자와 정함) ----------
   시스템 폴더의 alarms.json(지금 원하는 알림 목록 전체)을 보고 그 시각에 보낸다. 맥이 잠든 사이 지난 것은 깨어나서.
   보내는 곳(사용자 결정, 나중에 바뀔 수 있다): 폰은 늘(알림을 켠 폰 모두. 외부 기기에서 숨긴 시스템은 폰으로 열 수 없어 뺀다),
   맥 앞에 사람이 있고 Garden이 켜져 있으면 맥에도(정기 작업 알림과 같은 말풍선·앱 안 알림. 폰이 없으면 맥 앞에 없어도 맥).
   정기 작업 알림(맥 앞이면 맥만)과 달리 폰에도 보낸다: 정해 둔 시각의 알림이라 폰에도 남아 있는 쪽으로 */
function alarmNotify(s, n) {
  const targets = sysTargets(s);
  if (hasRole('app') && (attended() || !targets.length)) broadcast({ ev: 'job-note', d: { id: s.id, name: s.name, title: n.title, body: n.body, path: n.path } }, 'app');
  const url = `/#${encodeURIComponent(s.id)}${n.path ? ':page:' + encodeURIComponent(n.path) : ''}`;
  for (const t of targets) pushOne(t, { title: n.title, body: n.body, tag: `alarm:${s.id}:${n.tag}`, url });
}
const alarms = createAlarms({
  systems: () => testJobs?.systems || settings.systems(), stateFile: path.join(rDir, 'alarms.json'), notify: alarmNotify, log,
  changed: () => broadcast({ ev: 'alarms' }, 'gate'), ...(testJobs ? { tickMs: 100 } : {}),
});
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
  return { sections, icons, on, app: hasRole('app'), claude: trayData?.rows || null, status: jobs.statuses(), jobFails: jobs.failures() };
}
function qrSvg(url) {
  if (!qrcode || !url) return null;
  try { const q = qrcode(0, 'M'); q.addData(url); q.make(); return q.createSvgTag({ cellSize: 2, margin: 2, scalable: true }); } catch { return null; }
}
// 공유 링크 한 줄(앱·Gate에 보이는 것). 주소는 짧은 꼴(/s/<열쇠>) → 문이 파일 경로로 넘긴다
function shareRow(s) {
  const sys = systemOf(s.sys);
  return { id: s.id, sys: s.sys, sysName: sys?.name || s.sys, rel: s.rel, name: path.basename(s.rel), at: s.at, views: s.views || 0, last: s.last || null,
    url: ts.host ? `https://${ts.host}:${GUEST_APP}/s/${s.token}` : null, gone: !sys?.exists || !fs.existsSync(path.join(sys.cwd, s.rel)) };
}
const shareView = () => ({ on: shareWant(), phone: cfg.enabled, funnel: sFunnel, host: ts.host || null, shares: shares.list().map(shareRow) });
function stateOf() {
  return { phone: cfg.enabled, app: hasRole('app'), servers: servers.owned.size, mac, guard, mode: saving() ? 'save' : 'normal', bg: [...bgPid.keys()], gate: { running: hasRole('gate'), build: gateBuild, frame: gateFrame }, up: doorUp, err, ts, doorPort: cfg.doorPort, pairUntil: door.pairing.until(), pair: door.pairing.info(), guest: door.guest.state() && { ...door.guest.state(), funnel: gFunnel }, shares: { n: shares.count(), on: shareWant(), funnel: sFunnel }, devices: door.devices.list(), hidden: door.hidden.list(), systems: serverSystems().map((s) => s.id) };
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
  // 앱 → 문: 상단 바가 읽은 플랜 사용량 원문(/usage). 폰 첫 화면의 링이 같은 값을 보인다
  usage(_c, text) { if (typeof text === 'string' && text.length < 20000) usageSet(text); return true; },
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
  chatAnswered(_c, hk, rq) { chat.answeredElsewhere(String(hk), String(rq)); return true; }, // 맥 채팅에서 허락에 답함 → 폰의 같은 카드를 닫는다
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
  // 정기 작업(Gate 설정 창 '정기 작업' 칸·패널)
  jobsInfo: () => jobs.info(),
  jobsStatus: () => jobs.statuses(), // 맥 전체 보기 카드: 정기 작업이 남긴 상태 한 줄
  jobOff: (_c, id, on) => jobs.setOff(String(id), !!on),
  jobStop: (_c, id) => jobs.stop(String(id)),
  alarmsInfo: () => alarms.info(), // Gate 설정 창 '정기 작업' 칸의 '예정 알림'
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
  async phoneOn() { cfg.enabled = true; saveCfg(); door.log({ ev: 'enable' }); await upOnce(); await guestSync(); return stateOf(); }, // 공유 링크가 있으면 다시 열린다
  async phoneOff() { cfg.enabled = false; saveCfg(); door.pairing.close(); door.guest.end('off'); door.log({ ev: 'disable' }); await upOnce(); await guestSync(); return stateOf(); }, // 공유 링크도 닫힌다(목록은 그대로)
  // PC 접속 끝내기(Gate 패널·설정 창). 끝내는 쪽은 늘 안전해서 맥 주인 확인을 받지 않는다
  async guestEnd() { door.guest.end('mac'); await guestSync(); return stateOf(); },
  // 공유 링크(Garden 파일 패널·Gate 설정 창 '공유'). 만들기 전에 함께 보이는 파일을 보여 준다
  shareList: () => shareView(),
  sharePreview: async (_c, sys, rel) => { const r = await shares.check(String(sys || ''), String(rel || '')); return { ...r, share: r.share ? shareRow(r.share) : null, view: shareView() }; },
  async shareMake(_c, sys, rel) {
    const r = await shares.make(String(sys || ''), String(rel || ''));
    if (r.ok && !r.existing) { door.log({ ev: 'share-make', share: r.share.id, sys: r.share.sys, files: r.files.length }); log('공유 링크 만듦', r.share.sys, r.share.id); }
    if (r.ok) await guestSync();
    return { ...r, share: r.share ? shareRow(r.share) : null, view: shareView() };
  },
  async shareStop(_c, id) {
    const s = shares.stop(String(id || ''));
    if (s) { door.log({ ev: 'share-stop', share: s.id, sys: s.sys }); log('공유 막음', s.sys, s.id); await guestSync(); }
    return { ok: !!s, view: shareView() };
  },
};
for (const k of ['state', 'sync', 'pairOpen', 'pairStop', 'phoneOn', 'phoneOff', 'guestEnd', 'trayGet', 'gateQuit', 'exit', 'systemsInfo', 'logRows', 'gateOpen', 'holders', 'takeGo', 'termHolders', 'jobsInfo', 'jobsStatus', 'alarmsInfo']) { const f = methods[k]; methods[k] = (_c, ...a) => f(...a); }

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
    door.guest.end('restart'); // PC 접속은 끝내고 Funnel을 닫는다(다시 켜지면 상태가 없다)
    const guestDone = Promise.race([guestSync(), new Promise((r) => setTimeout(r, 3500))]);
    alarms.close();
    shares.flush(); // 열어 본 횟수
    const jobsDone = jobs.close(); // 도는 정기 작업도 끈다(SIGTERM, 4초 안에 안 끝나면 강제로. 다시 켜지면 2분 뒤 다시 돈다)
    await Promise.race([servers.stopAll(serverSystems().filter((s) => servers.owned.has(s.id)), 3000), new Promise((r) => setTimeout(r, 4000))]);
    await jobsDone;
    await guestDone;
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
gq = gq.then(guestCleanup).then(guestApply).catch((e) => log('손님 입구를 맞추지 못함', e.message)); // 지난번 PC 접속의 Funnel이 남아 있으면 닫고(문이 강제로 꺼졌을 때), 공유 링크가 있으면 연다
log('Garden Gate 문 시작', process.pid);
