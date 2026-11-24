// Garden 터미널 호스트: 터미널(pty)만 들고 있는 아주 작은 프로세스(tmux처럼). 맥 앱·Garden Gate가 유닉스 소켓으로 붙는다.
//   node termhost.js <소켓 경로>   (Garden 실행 파일을 ELECTRON_RUN_AS_NODE로: node-pty가 Garden(Electron)용으로 빌드돼 있다)
// 2026-11-24 사용자 결정: 터미널·채팅 세션은 Garden Gate 쪽이 들고, 맥 앱과 폰은 붙어서 화면만 보여 준다.
// 터미널은 Garden Gate의 문(agent.js)이 아니라 이 따로 된 작은 프로세스가 든다: 앱을 업데이트하면 문도 새 코드로 다시 켜지는데,
// 터미널을 문이 들고 있으면 그때 그 안의 Claude도 같이 꺼진다. 이 파일은 작게, 거의 바꾸지 않는다(바꾸면 VERSION을 올리고
// 주고받는 말은 예전 것과 맞게 둔다: 터미널이 살아 있는 동안 예전 버전이 계속 돈다).
// 붙은 쪽(맥 앱·문)이 다시 붙으면 지난 화면을 다시 그릴 수 있게 출력 끝부분(512KB)과 화면 모드(대체 화면·마우스 등)를 기억한다.
// 터미널도 붙은 곳도 없이 10분이 지나면 스스로 끝난다(쓰는 쪽이 다시 띄운다)
// VERSION 3부터 파이프로 주고받는 프로세스도 든다(채팅의 claude -p, 6-1c): 띄우기·쓰기·끄기·출력 기억만 하고 채팅 내용은 모른다.
// 붙은 쪽이 다시 붙을 때 겹치지 않게 출력마다 지금까지의 글자 수(end)를 붙인다. 붙은 곳 없이 30분 동안 출력도 없으면 끈다
'use strict';
const VERSION = 3; // 2: 말이 안 되게 작은 크기 바꿈은 무시 · 3: 파이프 프로세스(popen 등)
const fs = require('fs');
const { spawn } = require('child_process');
const net = require('net');
const pty = require('node-pty');

const sock = process.argv[2];
if (!sock) { console.error('소켓 경로가 필요해요'); process.exit(2); }
const REPLAY_MAX = 512 * 1024;
const IDLE_MS = Number(process.env.GARDEN_TERMHOST_IDLE_MS) || 10 * 60e3;
const MIN_COLS = 20, MIN_ROWS = 5;
// 다시 그릴 때 먼저 켜 둘 화면 모드: 대체 화면, 커서 보임, 마우스 보고, 포커스, 붙여넣기 묶음, 밝기 알림
const MODES = [1049, 1047, 47, 25, 1000, 1002, 1003, 1005, 1006, 1015, 1004, 2004, 2031];

const terms = new Map(); // 터미널 id → { p, chunks, size, modes, cols, rows }
const procs = new Map(); // 프로세스 키 → { p, chunks, size, total, meta, err, lastOut }
const PROC_MAX = 8 * 1024 * 1024; // 다시 붙을 때 줄 출력(마지막 pmark 뒤)
const PROC_IDLE_MS = Number(process.env.GARDEN_TERMHOST_PROC_IDLE_MS) || 30 * 60e3;
const clients = new Set();
const line = (o) => JSON.stringify(o) + '\n';
const broadcast = (o) => { const l = line(o); for (const c of clients) if (!c.destroyed) c.write(l); };

function track(t, data) {
  t.chunks.push(data);
  t.size += data.length;
  while (t.size > REPLAY_MAX && t.chunks.length > 1) t.size -= t.chunks.shift().length;
  for (const m of data.matchAll(/\x1b\[\?([\d;]+)([hl])/g)) {
    for (const n of m[1].split(';')) { const k = Number(n); if (MODES.includes(k)) t.modes.set(k, m[2] === 'h'); }
  }
}
function replayOf(t) {
  let pre = '';
  for (const [k, on] of t.modes) if (k === 25 ? !on : on) pre += `\x1b[?${k}${k === 25 ? 'l' : 'h'}`;
  return pre + t.chunks.join('');
}
// 다시 붙은 화면을 프로그램이 처음부터 다시 그리게: 크기를 한 줄 줄였다가 되돌린다(SIGWINCH)
function nudge(t, cols, rows) {
  try {
    t.p.resize(cols, Math.max(2, rows - 1));
    setTimeout(() => { try { t.p.resize(cols, rows); } catch {} }, 80);
    t.cols = cols; t.rows = rows;
  } catch {}
}
const list = () => [...terms].map(([tid, t]) => ({ tid, pid: t.p.pid, cols: t.cols, rows: t.rows }));

const methods = {
  hello: () => ({ version: VERSION, pid: process.pid, terms: list(), procs: procs.size }),
  list,
  // 있으면 붙고(지난 화면 replay), 없으면 띄운다. env·cwd는 부르는 쪽(맥 앱)이 정한다
  open(tid, o = {}) {
    const t = terms.get(tid);
    if (t) {
      if (o.cols >= MIN_COLS && o.rows >= MIN_ROWS) nudge(t, o.cols, o.rows);
      return { existed: true, replay: replayOf(t), pid: t.p.pid };
    }
    const cols = o.cols || 80, rows = o.rows || 24;
    const p = pty.spawn(o.file || '/bin/zsh', o.args || ['-l'], { name: 'xterm-256color', cols, rows, cwd: o.cwd, env: o.env || process.env });
    const nt = { p, chunks: [], size: 0, modes: new Map(), cols, rows };
    terms.set(tid, nt);
    p.onData((data) => { track(nt, data); broadcast({ ev: 'data', tid, data }); });
    p.onExit(({ exitCode }) => {
      if (terms.get(tid) === nt) terms.delete(tid);
      broadcast({ ev: 'exit', tid, code: exitCode });
      idle();
    });
    return { existed: false, replay: '', pid: p.pid };
  },
  write(tid, data) { terms.get(tid)?.p.write(String(data)); return true; },
  // 20칸 × 5줄보다 작게는 줄이지 않는다: 그만큼 작아지면 Claude Code가 그 자리에서 멈췄다(2026-11-24 시험, 앱이 꺼지며 창이 정리될 때)
  resize(tid, cols, rows) {
    const t = terms.get(tid);
    if (t && cols >= MIN_COLS && rows >= MIN_ROWS) { t.p.resize(cols, rows); t.cols = cols; t.rows = rows; }
    return true;
  },
  kill(tid) {
    const t = terms.get(tid);
    if (!t) return false;
    terms.delete(tid);
    try { t.p.kill(); } catch {}
    idle();
    return true;
  },
  // 지금 맨 앞에서 도는 프로그램 이름(셸이면 zsh)
  fg(tid) { try { return terms.get(tid)?.p.process || null; } catch { return null; } },
  // ---- 파이프 프로세스(VERSION 3) ----
  popen(key, o = {}) {
    const old = procs.get(key);
    if (old) return { existed: true, pid: old.p.pid };
    const p = spawn(o.file, o.args || [], { cwd: o.cwd, env: o.env || process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const pr = { p, chunks: [], size: 0, total: 0, meta: o.meta || {}, err: '', lastOut: Date.now() };
    procs.set(key, pr);
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      pr.total += d.length;
      pr.chunks.push(d);
      pr.size += d.length;
      while (pr.size > PROC_MAX && pr.chunks.length > 1) pr.size -= pr.chunks.shift().length;
      pr.lastOut = Date.now();
      broadcast({ ev: 'pout', key, data: d, end: pr.total });
    });
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', (d) => { pr.err = (pr.err + d).slice(-2000); });
    p.stdin.on('error', () => {}); // 끝난 프로세스에 쓰면 EPIPE
    const done = (code) => {
      if (pr.done) return;
      pr.done = true;
      if (procs.get(key) === pr) procs.delete(key);
      broadcast({ ev: 'pexit', key, code, err: pr.err.trim() });
      idle();
    };
    p.on('exit', (code) => done(code));
    p.on('error', (e) => { pr.err += e.message; done(-1); });
    return { existed: false, pid: p.pid };
  },
  pwrite(key, data) { const pr = procs.get(key); if (!pr) return false; pr.p.stdin.write(String(data)); return true; },
  pkill(key) { const pr = procs.get(key); if (!pr) return false; try { pr.p.kill(); } catch {} return true; },
  // 여기부터 다시 붙을 때 줄 출력으로(쓰는 쪽이 새 요청을 시작할 때 부른다)
  pmark(key) { const pr = procs.get(key); if (pr) { pr.chunks = []; pr.size = 0; } return !!pr; },
  preplay(key) { const pr = procs.get(key); return pr ? { data: pr.chunks.join(''), end: pr.total, meta: pr.meta } : null; },
  pmeta(key, patch) { const pr = procs.get(key); if (pr && patch && typeof patch === 'object') Object.assign(pr.meta, patch); return !!pr; },
  plist() { const now = Date.now(); return [...procs].map(([key, pr]) => ({ key, pid: pr.p.pid, meta: pr.meta, idleMs: now - pr.lastOut })); },
  // 새 버전으로 바꿀 때: 터미널도 프로세스도 없을 때만 끝난다
  quit() { if (terms.size || procs.size) return false; setTimeout(() => process.exit(0), 20); return true; },
};

let idleTimer = null;
function idle() {
  clearTimeout(idleTimer);
  if (terms.size || procs.size || clients.size) return;
  idleTimer = setTimeout(() => { if (!terms.size && !procs.size && !clients.size) { try { fs.unlinkSync(sock); } catch {} process.exit(0); } }, IDLE_MS);
}
// 붙은 곳이 없는 동안 오래(30분) 출력도 없는 파이프 프로세스는 끈다(다 끝나고 다음 요청을 기다리는 채팅 claude 등).
// 일하는 중(meta.busy, 쓰는 쪽이 적는다)이면 6시간까지 둔다: 앱이 꺼진 동안 긴 빌드처럼 오래 조용한 도구를 돌릴 수 있다
setInterval(() => {
  if (clients.size) return;
  for (const pr of procs.values()) if (Date.now() - pr.lastOut > (pr.meta.busy ? 12 : 1) * PROC_IDLE_MS) { try { pr.p.kill(); } catch {} }
}, Math.min(60e3, PROC_IDLE_MS)).unref();

const server = net.createServer((c) => {
  clients.add(c);
  clearTimeout(idleTimer);
  let buf = '';
  c.setEncoding('utf8');
  c.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let q;
      try { q = JSON.parse(l); } catch { continue; }
      let r, e;
      try { const f = methods[q.m]; if (!f) throw new Error('모르는 요청: ' + q.m); r = f(...(q.a || [])); } catch (err) { e = err.message; }
      if (q.id && !c.destroyed) c.write(line(e ? { id: q.id, e } : { id: q.id, r: r ?? null }));
    }
    if (buf.length > 8 * 1024 * 1024) c.destroy(); // 한 줄이 너무 길면 끊는다
  });
  const gone = () => { clients.delete(c); idle(); };
  c.on('close', gone);
  c.on('error', gone);
});

// 이미 다른 호스트가 듣고 있으면 그대로 두고 끝난다(둘이 뜨지 않게). 남은 소켓 파일은 지우고 듣는다
const probe = net.connect(sock);
probe.on('connect', () => { probe.destroy(); process.exit(0); });
probe.on('error', () => {
  try { fs.unlinkSync(sock); } catch {}
  server.listen(sock, () => { try { fs.chmodSync(sock, 0o600); } catch {} idle(); });
});
server.on('error', () => process.exit(1));
process.on('SIGHUP', () => {}); // 띄운 쪽(터미널·앱)이 사라져도 끝나지 않는다
