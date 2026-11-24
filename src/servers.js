/* ---------- 서버형: Garden이 직접 띄우는 서버 · .server.json · 고정 URL ----------
   Garden 앱(main.js)과 Garden Gate의 문(remote/agent.js)이 함께 쓴다. Garden Gate가 떠 있으면 문이 서버의 주인이 되고(앱은 부탁만),
   끄면 앱이 예전처럼 직접 켜고 끈다(2026-11-24 사용자 결정: 문은 늘 작게 돌고 앱은 켤 때만).

   Garden이 직접 띄우는 서버(managed, 2026-11-04 사용자 결정: 시스템 쪽 규칙을 'server.js는 PORT에서 듣는다' 하나로).
   고정 URL이 없고 폴더에 server.js가 있으면 Garden 안의 Node(ELECTRON_RUN_AS_NODE)로 PORT=시스템마다 고정한 포트, IDLE_MINUTES=0을 주고
   자식 프로세스로 띄운다. 사는 사람 맥에 Node가 없어도 되고, start·stop 스크립트·.server.json·ping이 필요 없다.
   띄운 쪽(앱 또는 문)이 비정상 종료돼도 남지 않게 stdin을 물려 두고, 끊기면(EOF) 서버 스스로 SIGTERM으로 정리하며 꺼지게 한다.
   이미 켜져 있는 서버(예전 방식·SwiftBar·터미널에서 직접)는 .server.json이 살아 있으면 그대로 쓰고, 끌 때는 그 pid를 끈다 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { pathToFileURL } = require('url');

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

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

function isFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

// 시스템마다 포트를 고정한다(2026-11-10): 켤 때마다 빈 포트를 잡으면 주소(origin)가 바뀌어 그 화면의 localStorage가 사실상 초기화됐다.
// 다른 시스템이 쓰던 포트를 받아 그 값을 읽는 일도 없게, 임시 포트 범위(49152~) 밖에서 시스템마다 하나씩 나눠 주고 기기별로 기억한다
const PORT_FIRST = 47100, PORT_LAST = 48999;

/**
 * @param {object} o
 * @param {string} o.portsFile  userData/system-ports.json (앱과 문이 같은 파일을 쓴다)
 * @param {() => object} o.env  서버에 줄 환경변수
 */
function createServers({ portsFile, env }) {
  const owned = new Map(); // 시스템 id → { proc, port, out }
  let systemPorts = null;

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

  function portMap() {
    if (!systemPorts) {
      try { systemPorts = JSON.parse(fs.readFileSync(portsFile, 'utf8')); } catch { systemPorts = {}; }
    }
    return systemPorts;
  }
  // 앱과 문이 같은 파일을 쓰므로 새로 나누기 전에는 파일을 다시 읽는다
  function portMapFresh() { systemPorts = null; return portMap(); }
  async function portFor(id) {
    const map = portMap();
    if (map[id]) {
      for (let i = 0; i < 5; i++) { // 방금 끈 서버가 아직 놓지 않았을 수 있다
        if (await isFree(map[id])) return map[id];
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    portMapFresh();
    const fresh = portMap();
    const taken = new Set(Object.entries(fresh).filter(([k]) => k !== id).map(([, v]) => v));
    for (let p = PORT_FIRST; p <= PORT_LAST; p++) {
      if (taken.has(p)) continue;
      fresh[id] = p; // 기다리기 전에 잡아 둔다: 동시에 켜지는 다른 시스템이 같은 포트를 고르지 않게
      taken.add(p);
      if (!(await isFree(p))) continue;
      try { fs.writeFileSync(portsFile, JSON.stringify(fresh, null, 2) + '\n'); } catch {}
      return p;
    }
    delete fresh[id];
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
    const e = { ...env(), ELECTRON_RUN_AS_NODE: '1', PORT: String(port), IDLE_MINUTES: '0' };
    const proc = spawn(process.execPath, ['-e', boot], { cwd: s.cwd, env: e, stdio: ['pipe', 'pipe', 'pipe'] });
    const o = { proc, port, out: '' };
    owned.set(s.id, o);
    const keep = (d) => { o.out = (o.out + d).slice(-1500); };
    proc.stdout.on('data', keep);
    proc.stderr.on('data', keep);
    proc.on('error', (err) => keep(err.message));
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
      const p = spawn('/bin/zsh', ['-l', '-c', cmd], { cwd, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (d) => { out = (out + d).slice(-1500); });
      p.stderr.on('data', (d) => { out = (out + d).slice(-1500); });
      const timer = setTimeout(() => p.kill(), timeout);
      p.on('exit', (code) => { clearTimeout(timer); resolve({ ok: code === 0, out: out.trim() }); });
      p.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, out: err.message }); });
    });
  }

  const starting = new Map(); // 시스템 id → 진행 중인 start (여러 번 불려도 한 번만)
  function start(s) {
    if (!s?.managed && !s?.start) return Promise.resolve({ ok: false, out: 'settings.json에 start 명령이 없습니다' });
    if (!starting.has(s.id)) starting.set(s.id, (s.managed ? startManaged(s) : runIn(s.cwd, s.start, 60000)).finally(() => starting.delete(s.id)));
    return starting.get(s.id);
  }
  function stop(s, ms = 5000) {
    if (s.managed) return stopManaged(s, ms);
    if (!s.stop) return Promise.resolve({ ok: false });
    return runIn(s.cwd, s.stop, ms + 3000);
  }
  // 켜져 있는 서버를 모두 끈다
  function stopAll(list, ms = 4000) {
    return Promise.all(list.filter((s) => s.kind === 'server' && s.exists && (s.managed || s.stop)).map(async (s) => {
      if (s.managed) return stopManaged(s, ms);
      if (!s.fixedUrl && !serverUrl(s)) return; // .server.json 없음 = 꺼져 있음
      await runIn(s.cwd, s.stop, ms + 1000);
    }));
  }
  // light: 이미 화면이 떠 있으면 HTTP 요청 없이 pid만 본다 (고정 URL은 pid가 없어 항상 요청)
  async function status(s, light) {
    if (!s || s.kind !== 'server') return null;
    const url = serverUrl(s);
    if (url && light && !s.fixedUrl) return url;
    return url && (await probe(url)) ? url : null;
  }

  return { owned, serverJson, serverUrl, portMap, portMapFresh, portFor, startManaged, stopManaged, runIn, start, stop, stopAll, status };
}

module.exports = { createServers, probe, alive };
