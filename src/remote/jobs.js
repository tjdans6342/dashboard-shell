'use strict';
/* 정기 작업(2026-11-26 사용자와 정함, Notice Tracker 제안 docs/garden-gate-jobs.md에서): Garden Gate가 시스템의 정기 작업을 대신 돌린다.
   시스템 서버는 보는 동안만 켜져서, 화면과 상관없이 돌아야 하는 일(웹에서 새 글 받기 등)이 화면을 열 때만 돌았다.
   계약은 일부러 작게(사용자 결정: 가볍게 시작하고 필요하면 늘린다):
     - 시스템 폴더 맨 위에 jobs.mjs가 있으면 정기 작업이 있는 시스템이다
     - Gate는 1시간마다·맥이 깰 때·Gate가 켜진 뒤 조금 있다가 그 파일을 실행만 한다. 언제 무엇을 할지는 스크립트가 정한다
       (할 차례가 아니면 스크립트가 바로 끝난다). Gate는 일정도 작업 내용도 모른다
     - 스크립트가 표준 출력에 `@@garden {"notify":{…}}` 줄을 내면 Gate가 사용자에게 알린다(한 번 실행에 3개까지)
     - `@@garden {"status":"…"}`는 그 시스템의 지금 상태 한 줄(2026-11-27): 바꾸거나 지울 때까지 남고, 폰 첫 화면·맥 전체 보기 카드에 보인다
   Gate가 아는 것은 어느 시스템을 언제 돌렸고 얼마나 걸렸고 어떻게 끝났는지(성공·실패·시간 초과·멈춤·미룸)뿐이다.
   한 번에 하나씩, 낮은 우선순위(taskpolicy -b: 저전력 코어·디스크·네트워크 뒤로, 자식 프로세스까지).
   시간 제한(2026-12-04 사용자 결정, Job Manager 요청: 매일 받기가 40~70분이라 고정 30분에 끊겼다): 출력(표준 출력·오류)이 10분 동안 없으면
   멈춘 것으로 보고 끄고, 출력이 있어도 3시간이 넘으면 끈다. 작업마다 최대 시간을 적게 하지 않은 것은 받을 양에 따라 길이가 달라져 정할 수 없어서.
   맥이 잠든 동안은 작업도 멈춰 있으니 두 시간에 넣지 않는다. 긴 작업이 도는 동안 다른 시스템은 기다렸다가 끝나면 이어서 돈다(동시에 돌리지 않는다).
   미루기(뜨거움·배터리·저전력 모드·플랜 사용량)는 부르는 쪽(agent)이 defer()로 판단한다. 미룬 작업은 1분마다 다시 보고 풀리면 돈다.
   Electron 없이 도는 모듈이라 시험은 node scripts/test-jobs.js */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const FILE = 'jobs.mjs';
const KEEP = 20; // 시스템마다 남기는 실행 기록
const MAX_NOTES = 3; // 한 번 실행에 보내는 알림(스크립트가 실수로 쏟아내지 않게)
const TAIL = 1500; // 실패·시간 초과일 때 남기는 출력 끝(글자)
const GRACE = 4000; // 끌 때 SIGTERM 뒤 강제로 끄기까지(스크립트가 진행을 저장할 틈. Gate가 꺼질 때 문은 5초 안에 끝나야 한다)

function createJobs(o) {
  const tickMs = o.tickMs || 60e3, everyMs = o.everyMs || 60 * 60e3, startDelay = o.startDelay ?? 2 * 60e3;
  const idleMs = o.idleMs || 10 * 60e3, maxMs = o.maxMs || 3 * 60 * 60e3, checkMs = o.checkMs || 15e3; // 출력 없음·전체 제한, 재는 간격
  const log = o.log || (() => {});
  let st = { off: [], runs: {}, status: {} };
  try { st = { ...st, ...JSON.parse(fs.readFileSync(o.stateFile, 'utf8')) }; } catch {}
  const save = () => {
    try {
      const tmp = o.stateFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(st) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, o.stateFile);
    } catch (e) { log('정기 작업 기록을 쓰지 못함', e.message); }
  };
  const bootAt = Date.now();
  const pending = new Map(); // 시스템 id → 실행 까닭('start'·'wake'·'tick'): 돌 차례가 왔는데 아직 못 돈 것(미룸·다른 작업 중)
  let started = false, lastTick = Date.now(), cur = null, timer = null, closed = false;

  const runsOf = (id) => st.runs[id] || [];
  const lastAt = (id) => runsOf(id).find((r) => r.result !== 'deferred')?.at || 0;
  const add = (id, r) => {
    const list = runsOf(id).filter((x, i) => !(i === 0 && x.result === 'deferred')); // 미룸은 다음 결과가 나오면 바꾼다(1분마다 쌓이지 않게)
    st.runs[id] = [r, ...list].slice(0, KEEP);
    save();
  };
  // 정기 작업이 있는 시스템: 폴더 맨 위에 jobs.mjs
  function list() {
    return (o.systems() || []).filter((s) => s.exists !== false && s.cwd && fs.existsSync(path.join(s.cwd, FILE)));
  }

  function tick() {
    if (closed) return;
    const now = Date.now();
    const woke = now - lastTick > Math.max(3 * tickMs, 3 * 60e3); // 타이머가 오래 멈춰 있었다 = 맥이 잠들었다 깼다
    lastTick = now;
    if (!started && now - bootAt < startDelay) return; // 켜진 직후는 조금 기다린다(로그인 직후 OneDrive 등이 자리 잡게)
    const sys = list(), off = new Set(st.off);
    for (const s of sys) {
      if (off.has(s.id)) { pending.delete(s.id); continue; }
      if (cur?.id === s.id) continue; // 도는 중(기록은 끝나야 남는다)
      if (!started) pending.set(s.id, 'start');
      else if (woke) pending.set(s.id, 'wake');
      else if (!pending.has(s.id) && now - lastAt(s.id) >= everyMs) pending.set(s.id, 'tick');
    }
    started = true;
    for (const id of pending.keys()) if (!sys.some((s) => s.id === id)) pending.delete(id); // jobs.mjs를 지웠거나 등록을 해제함
    if (cur || !pending.size) return;
    const why = o.defer ? o.defer() : null;
    if (why) { // 미룸: 기록은 까닭이 바뀔 때만
      for (const id of pending.keys()) { const r0 = runsOf(id)[0]; if (r0?.result !== 'deferred' || r0.why !== why) add(id, { at: now, result: 'deferred', why, reason: pending.get(id) }); }
      return;
    }
    // 가장 오래 안 돈 것부터
    const id = [...pending.keys()].sort((a, b) => lastAt(a) - lastAt(b))[0];
    const s = sys.find((x) => x.id === id), reason = pending.get(id);
    pending.delete(id);
    run(s, reason);
  }

  function run(s, reason) {
    const file = path.join(s.cwd, FILE), at = Date.now();
    const env = { ...o.env(), ELECTRON_RUN_AS_NODE: '1', GARDEN_JOB_REASON: reason, GARDEN_SYSTEM: s.id };
    const exe = o.exe || process.execPath;
    let p;
    try {
      p = o.lowPrio === false ? spawn(exe, [file], { cwd: s.cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
        : spawn('/usr/sbin/taskpolicy', ['-b', exe, file], { cwd: s.cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }); // 같은 pid로 바뀐다(자식까지 낮은 우선순위)
    } catch (e) { add(s.id, { at, ms: 0, result: 'fail', reason, tail: e.message }); return; }
    const c = cur = { id: s.id, name: s.name, at, reason, p, tail: '', notes: 0, end: null, buf: '', out: at, seen: at, live: 0 };
    log('정기 작업 시작', s.id, reason);
    o.changed?.();
    const keep = (d) => { c.tail = (c.tail + d).slice(-TAIL); };
    p.stdout.setEncoding('utf8');
    p.stderr.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      c.out = Date.now();
      c.buf += d;
      for (let i; (i = c.buf.indexOf('\n')) >= 0;) {
        const line = c.buf.slice(0, i);
        c.buf = c.buf.slice(i + 1);
        if (line.startsWith('@@garden ')) msg(c, s, line.slice(9)); else keep(line + '\n');
      }
      if (c.buf.length > 64e3) { keep(c.buf); c.buf = ''; } // 줄바꿈 없이 길게 쏟아내면 그냥 출력으로
    });
    p.stderr.on('data', (d) => { c.out = Date.now(); keep(d); });
    const kill = (end, limit) => {
      if (c.end) return;
      c.end = end;
      c.limit = limit;
      try { process.kill(-p.pid, 'SIGTERM'); } catch {}
      setTimeout(() => { try { process.kill(-p.pid, 'SIGKILL'); } catch {} }, GRACE).unref();
    };
    c.kill = kill;
    // 시간 제한: 출력이 idleMs 동안 없으면 멈춘 것, 출력이 있어도 도는 시간이 maxMs를 넘으면 끈다
    const watch = setInterval(() => {
      const now = Date.now(), dt = now - c.seen;
      c.seen = now;
      if (dt > Math.max(3 * checkMs, 3 * 60e3)) { c.out += dt; return; } // 타이머가 오래 멈췄다 = 맥이 잠들었다 깸: 그동안은 작업도 멈춰 있었다
      c.live += dt;
      if (now - c.out >= idleMs) kill('timeout', { limit: 'idle', limitMin: Math.round(idleMs / 60e3) });
      else if (c.live >= maxMs) kill('timeout', { limit: 'max', limitMin: Math.round(maxMs / 60e3) });
    }, checkMs);
    watch.unref?.();
    let done = false;
    const finish = (code, sig, err) => {
      if (done) return;
      done = true;
      clearInterval(watch);
      if (c.buf.startsWith('@@garden ')) msg(c, s, c.buf.slice(9)); else if (c.buf) keep(c.buf);
      const result = c.end || (err ? 'fail' : code === 0 ? 'ok' : 'fail');
      const r = { at, ms: Date.now() - at, result, reason, ...(c.notes ? { notes: c.notes } : {}), ...(result === 'timeout' && c.limit ? c.limit : {}) };
      if (result === 'fail') r.code = code ?? sig ?? null;
      if (result === 'fail' || result === 'timeout') r.tail = (err ? err.message + '\n' : '') + c.tail.trim(); // 출력은 실패·시간 초과일 때만 남긴다(작업 내용을 들고 있지 않게, 시간 초과면 어디서 멈췄는지 보이게)
      add(s.id, r);
      if (cur === c) cur = null;
      c.onDone?.();
      log('정기 작업 끝', s.id, result, `${Math.round(r.ms / 100) / 10}초`);
      o.changed?.();
      if (!closed) setImmediate(tick); // 기다리던 다음 시스템
    };
    p.on('error', (e) => finish(null, null, e));
    // 스크립트가 끝나면 1초 뒤 남은 자식(백그라운드로 띄우고 출력을 물고 있는 것)을 끈다: 그래야 close가 오고 시간 제한까지 기다리지 않는다
    let ex = null;
    p.on('exit', (code, sig) => { ex = { code, sig }; setTimeout(() => { try { process.kill(-p.pid, 'SIGKILL'); } catch {} }, 1000).unref(); });
    p.on('close', (code, sig) => finish(ex ? ex.code : code, ex ? ex.sig : sig));
  }

  // @@garden 줄: 알림(notify)·상태 한 줄(status). 모르는 것은 버린다
  const STATUS_MAX = 80;
  function msg(c, s, json) {
    let m;
    try { m = JSON.parse(json); } catch { return; }
    if (m && typeof m === 'object' && 'status' in m) {
      const t = typeof m.status === 'string' ? m.status.replace(/\s+/g, ' ').trim().slice(0, STATUS_MAX) : '';
      const was = st.status[s.id]?.text || '';
      if (t) st.status[s.id] = { text: t, at: Date.now() }; else delete st.status[s.id]; // 빈 글·null = 지우기
      if (t !== was || t) { save(); o.changed?.(); o.statusChanged?.(s); }
    }
    const n = m?.notify;
    if (!n || typeof n !== 'object' || c.notes >= MAX_NOTES) return;
    const str = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
    const note = { title: str(n.title, 60) || s.name, body: str(n.body, 160), path: /^#[^\s]{0,200}$/.test(n.path || '') ? n.path : '', tag: str(n.tag, 60) };
    if (!note.body && !n.title) return;
    c.notes++;
    try { o.notify?.(s, note); } catch (e) { log('정기 작업 알림을 보내지 못함', s.id, e.message); }
  }

  const timerOn = () => { timer = setInterval(tick, tickMs); timer.unref?.(); };
  timerOn();
  return {
    tick,
    // 설정 창·패널용: jobs.mjs가 있는 시스템마다 끔·지금 도는 중·최근 실행
    info() {
      const off = new Set(st.off);
      return list().map((s) => ({ id: s.id, name: s.name, off: off.has(s.id), running: cur?.id === s.id ? { at: cur.at, reason: cur.reason } : null, waiting: pending.has(s.id), runs: runsOf(s.id).slice(0, 10), status: st.status[s.id] || null }));
    },
    // 마지막 실행(미룸·멈춤은 건너뜀)이 실패·시간 초과인 시스템: 폰 첫 화면 '정기 작업'(2026-11-27). 끈 시스템은 뺀다
    failures() {
      const off = new Set(st.off), out = [];
      for (const s of list()) {
        if (off.has(s.id)) continue;
        const done = runsOf(s.id).filter((r) => r.result !== 'deferred' && r.result !== 'stopped');
        let n = 0;
        while (n < done.length && (done[n].result === 'fail' || done[n].result === 'timeout')) n++;
        if (!n) continue;
        const r = done[0];
        out.push({ id: s.id, name: s.name, result: r.result, at: r.at, code: r.code ?? null, limit: r.limit || null, limitMin: r.limitMin || null, tail: String(r.tail || '').slice(-600), n, running: cur?.id === s.id });
      }
      return out;
    },
    // 시스템마다 상태 한 줄 { text, at }: 지금 jobs.mjs가 있고 정기 작업을 끄지 않은 시스템만(지우거나 끄면 안 보인다)
    statuses() {
      const off = new Set(st.off), out = {};
      for (const s of list()) if (!off.has(s.id) && st.status[s.id]) out[s.id] = st.status[s.id];
      return out;
    },
    setOff(id, on) {
      st.off = st.off.filter((x) => x !== id);
      if (on) { st.off.push(id); pending.delete(id); if (cur?.id === id) cur.kill('stopped'); }
      save();
      o.changed?.();
      return true;
    },
    stop(id) { if (cur?.id !== id) return false; cur.kill('stopped'); return true; },
    running: () => (cur ? { id: cur.id, at: cur.at } : null),
    // 끄기(Gate가 꺼질 때): 도는 작업을 멈추고, 끝나거나 강제로 끌 때까지 기다리는 약속을 돌려준다(그래야 기록이 남고 작업이 혼자 남지 않는다)
    close() {
      closed = true;
      clearInterval(timer);
      const c = cur;
      if (!c) return Promise.resolve();
      c.kill('stopped');
      return new Promise((r) => { c.onDone = r; setTimeout(() => { try { process.kill(-c.p.pid, 'SIGKILL'); } catch {} r(); }, GRACE + 500); });
    },
  };
}

module.exports = { createJobs, FILE };
