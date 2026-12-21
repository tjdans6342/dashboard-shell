// 터미널 호스트(remote/termhost.js)에 붙는 쪽. 맥 앱(main.js)과 Garden Gate의 문(remote/agent.js)이 함께 쓴다.
// 호스트가 없으면 Garden 실행 파일을 Node로 띄운다(detached: 띄운 쪽이 끝나도 호스트와 그 안의 터미널은 남는다).
// 줄마다 JSON: 요청 {id, m, a} → 답 {id, r | e}, 알림 {ev: 'data' | 'exit', tid, ...}
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');

const HOST_VERSION = 3; // 3: 파이프 프로세스(채팅) // termhost.js의 VERSION과 같게. 이보다 옛 호스트는 터미널이 없을 때만 새로 띄운다
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object} o
 * @param {string} o.sockPath  userData/remote/term.sock
 * @param {string} [o.hostPath]  termhost.js 경로
 * @param {string} [o.execPath]  호스트를 띄울 실행 파일(Garden/Electron, ELECTRON_RUN_AS_NODE로 돈다)
 * @param {(tid: string, data: string, n: number) => void} o.onData  n = 이 연결에서 받은 출력 순번(callAt의 ev와 비교)
 * @param {(tid: string, code: number) => void} o.onExit
 * @param {(key: string, data: string, end: number) => void} [o.onPout]  파이프 프로세스 출력(end = 지금까지 글자 수)
 * @param {(key: string, code: number, err: string) => void} [o.onPexit]
 */
function createTermClient({ sockPath, hostPath = path.join(__dirname, 'remote', 'termhost.js'), execPath = process.execPath, onData = () => {}, onExit = () => {}, onPout = () => {}, onPexit = () => {}, log = () => {} }) {
  let sock = null, buf = '', seq = 0, dialing = null, info = null, evN = 0;
  const wait = new Map();

  function attach(s) {
    sock = s;
    buf = '';
    s.setEncoding('utf8');
    s.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        let m;
        try { m = JSON.parse(buf.slice(0, i)); } catch { m = null; }
        buf = buf.slice(i + 1);
        if (!m) continue;
        if (m.id && wait.has(m.id)) { const w = wait.get(m.id); wait.delete(m.id); m.e ? w.rej(new Error(m.e)) : w.res(w.at ? { r: m.r, ev: evN } : m.r); }
        else if (m.ev === 'data') onData(m.tid, m.data, ++evN);
        else if (m.ev === 'exit') onExit(m.tid, m.code);
        else if (m.ev === 'pout') onPout(m.key, m.data, m.end);
        else if (m.ev === 'pexit') onPexit(m.key, m.code, m.err);
      }
    });
    const drop = () => {
      if (sock !== s) return;
      sock = null;
      for (const w of wait.values()) w.rej(new Error('터미널 호스트와 연결이 끊겼어요'));
      wait.clear();
    };
    s.on('close', drop);
    s.on('error', drop);
  }
  const tryConnect = () => new Promise((resolve) => {
    const s = net.connect(sockPath);
    s.once('connect', () => resolve(s));
    s.once('error', () => resolve(null));
  });
  function spawnHost() {
    fs.mkdirSync(path.dirname(sockPath), { recursive: true, mode: 0o700 });
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    const p = spawn(execPath, [hostPath, sockPath], { detached: true, stdio: 'ignore', env, cwd: path.dirname(hostPath) });
    p.unref();
    log('터미널 호스트를 띄움', p.pid);
  }
  const raw = (m, ...a) => rawAt(false, m, ...a);
  const rawAt = (at, m, ...a) => new Promise((res, rej) => {
    if (!sock) return rej(new Error('터미널 호스트에 닿지 못했어요'));
    const id = ++seq;
    wait.set(id, { res, rej, at });
    sock.write(JSON.stringify({ id, m, a }) + '\n');
  });
  async function connect() {
    if (sock) return true;
    if (dialing) return dialing;
    dialing = (async () => {
      let s = await tryConnect();
      if (!s) {
        spawnHost();
        for (let i = 0; i < 60 && !s; i++) { await sleep(100); s = await tryConnect(); }
      }
      if (!s) return false;
      attach(s);
      info = await raw('hello').catch(() => null);
      // 옛 호스트: 터미널이 없으면 새로 띄우고, 있으면 그대로 쓴다(주고받는 말은 예전 것과 맞게 둔다)
      if (info && info.version < HOST_VERSION && !info.terms.length && !(info.procs || 0)) {
        await raw('quit').catch(() => {});
        s.destroy();
        sock = null;
        await sleep(150);
        spawnHost();
        let s2 = null;
        for (let i = 0; i < 60 && !s2; i++) { await sleep(100); s2 = await tryConnect(); }
        if (!s2) return false;
        attach(s2);
        info = await raw('hello').catch(() => null);
      }
      return !!sock;
    })().finally(() => { dialing = null; });
    return dialing;
  }
  async function call(m, ...a) {
    if (!sock && !(await connect())) throw new Error('터미널 호스트에 닿지 못했어요');
    return raw(m, ...a);
  }
  // 답과 함께 그 답 앞에 받은 출력 순번(ev): 지난 화면(open의 replay)과 이어지는 출력이 겹치지도 빠지지도 않게(폰 터미널)
  async function callAt(m, ...a) {
    if (!sock && !(await connect())) throw new Error('터미널 호스트에 닿지 못했어요');
    return rawAt(true, m, ...a);
  }
  // 파이프 프로세스에 긴 글 쓰기: 1MB씩 나눠 차례로. 호스트는 요청 한 줄이 8MB를 넘으면 연결을 끊는데(termhost.js),
  // 사진 여러 장이 든 채팅 메시지가 그 한도를 넘어 Claude에 닿지 않고 사라졌다(2026-12-22). 호스트는 거의 안 바꾸는 쪽이라 여기서 나눈다.
  // 이모지(서로게이트 쌍)는 가르지 않는다. 중간에 실패하면 나머지는 보내지 않고 false(또는 끊김 오류)
  async function pwrite(key, str, size = 1 << 20) {
    str = String(str);
    for (let i = 0; i < str.length;) {
      let j = Math.min(str.length, i + size);
      const h = str.charCodeAt(j - 1);
      if (j < str.length && h >= 0xd800 && h <= 0xdbff) j--;
      if ((await call('pwrite', key, str.slice(i, j))) !== true) return false;
      i = j;
    }
    return true;
  }
  // 붙은 것을 끊는다(호스트와 그 안의 터미널은 그대로. 붙은 곳이 없으면 호스트가 쉴 수 있게)
  function close() {
    const s = sock;
    sock = null;
    for (const w of wait.values()) w.rej(new Error('터미널 호스트와 연결을 닫았어요'));
    wait.clear();
    s?.destroy();
  }
  return { call, callAt, pwrite, connect, close, ready: () => !!sock, info: () => info };
}

module.exports = { createTermClient, HOST_VERSION };
