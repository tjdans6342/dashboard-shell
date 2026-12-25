// Garden Gate의 문(늘 켜짐, src/remote/agent.js) 통합 시험: node scripts/test-agent.js
// 임시 userData로 문을 띄워 제어 소켓(앱 쪽)과 문(폰 쪽)을 함께 두드린다. Tailscale Serve는 건드리지 않는다(GARDEN_DOOR_NO_SERVE).
// 실제 설정(OneDrive settings.json)은 읽기만 하는지도 본다. 지금 꺼져 있는 실제 서버형 시스템 하나를 켰다 끈다.
'use strict';
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const REAL = path.join(os.homedir(), 'Library', 'Application Support', 'dashboard-shell');
const SETTINGS = path.join(os.homedir(), 'Library/CloudStorage/OneDrive-개인/# JSM/My System/.dashboard-shell/settings.json');
const fails = [];
let passed = 0;
const check = (name, ok, info) => { if (ok) passed++; else { fails.push(name); console.log(`✗ ${name}${info !== undefined ? '  ← ' + JSON.stringify(info).slice(0, 300) : ''}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listening = (port) => new Promise((res) => { const s = net.connect(port, '127.0.0.1'); s.once('connect', () => { s.destroy(); res(true); }); s.once('error', () => res(false)); });

function client(sock) {
  return new Promise((resolve, reject) => {
    const c = net.connect(sock);
    let buf = '', seq = 0;
    const wait = new Map(), events = [], data = [];
    c.setEncoding('utf8');
    c.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
        if (m.id && wait.has(m.id)) { const w = wait.get(m.id); wait.delete(m.id); m.e ? w.rej(new Error(m.e)) : w.res(m.r); } else if (m.ev) { events.push(m.ev); data.push(m); }
      }
    });
    c.once('connect', () => resolve({ call: (m, ...a) => new Promise((res, rej) => { const id = ++seq; wait.set(id, { res, rej }); c.write(JSON.stringify({ id, m, a }) + '\n'); }), close: () => c.destroy(), events, data }));
    c.once('error', reject);
  });
}
// SSE(폰 터미널)를 읽는다: 받은 [이벤트, 값]을 모은다
function sse(port, { host, path: p, headers }) {
  const evs = [];
  let status = null;
  const r = http.request({ host: '127.0.0.1', port, path: p, headers: { host, ...headers } }, (res) => {
    status = res.statusCode;
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n\n')) >= 0;) {
        const blk = buf.slice(0, i); buf = buf.slice(i + 2);
        let ev = 'message', data = '';
        for (const l of blk.split('\n')) { if (l.startsWith('event: ')) ev = l.slice(7); else if (l.startsWith('data: ')) data += l.slice(6); }
        if (data) evs.push([ev, JSON.parse(data)]);
      }
    });
  });
  r.on('error', () => {});
  r.end();
  return { evs, status: () => status, close: () => r.destroy() };
}
function req(port, { host, method = 'GET', path: p = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host, ...headers } }, (res) => {
      let data = '';
      const bufs = [];
      res.on('data', (d) => { bufs.push(d); data += d; });
      res.on('end', () => { let j = null; try { j = JSON.parse(data); } catch {} resolve({ status: res.statusCode, headers: res.headers, json: j, buf: Buffer.concat(bufs) }); });
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

(async () => {
  // 유닉스 소켓 경로는 104자까지라 짧은 곳에(맥의 임시 폴더 경로는 120자를 넘는다)
  const ud = fs.mkdtempSync(path.join(os.homedir(), '.gdt-'));
  fs.copyFileSync(path.join(REAL, 'system-ports.json'), path.join(ud, 'system-ports.json'));
  fs.mkdirSync(path.join(ud, 'remote'), { mode: 0o700 });
  fs.writeFileSync(path.join(ud, 'remote', 'config.json'), JSON.stringify({ enabled: true, doorPort: 0 }));
  const settingsBefore = fs.statSync(SETTINGS).mtimeMs;

  const sesDir = path.join(ud, 'sessions');
  fs.mkdirSync(sesDir);
  const projDir = path.join(ud, 'projects'); // 폰 채팅 시험의 대화 기록(진짜 ~/.claude/projects를 건드리지 않게)
  // 정기 작업 시험용 가짜 시스템(진짜 시스템 폴더에 jobs.mjs를 두지 않는다): 'say' 파일이 있으면 알림 한 줄
  const jdir = path.join(ud, 'jtest');
  fs.mkdirSync(jdir);
  fs.writeFileSync(path.join(jdir, 'jobs.mjs'), `import fs from 'node:fs';\nif (fs.existsSync('say')) console.log('@@garden ' + JSON.stringify({ notify: { title: '새 소식', body: '새 추천 2건', path: '#item/7', tag: 'x' } }));\n`);
  const sysCwdOf = (sid) => JSON.parse(fs.readFileSync(SETTINGS, 'utf8')).systems.map((x) => x.path.replace(/^~/, os.homedir())).find((x) => path.basename(x) === sid);
  const agent = spawn(process.execPath, [path.join(ROOT, 'src/remote/agent.js'), ud], { env: { ...process.env, GARDEN_DOOR_NO_SERVE: '1', GARDEN_CLAUDE_SESSIONS: sesDir, GARDEN_OFF_TICK_MS: '200', GARDEN_CLAUDE_PROJECTS: projDir, GARDEN_TEST_CLAUDE: path.join(ROOT, 'scripts/lib/fake-claude.js'), GARDEN_TEST_PUSH: '1', GARDEN_TEST_MEMOS: path.join(ud, 'test-memos'), GARDEN_TEST_JOBS: JSON.stringify({ systems: [{ id: 'jtest', name: 'J 시험', cwd: jdir, exists: true }], start: 0, every: 300 }) }, stdio: ['ignore', 'pipe', 'pipe'] });
  process.on('exit', () => { try { agent.kill('SIGKILL'); } catch {} fs.rmSync(ud, { recursive: true, force: true }); }); // 시험이 중간에 실패해도 문을 남기지 않는다(2026-11-24: 남은 시험용 문이 몇 시간 돌았다)
  let out = '';
  agent.stdout.on('data', (d) => { out += d; });
  agent.stderr.on('data', (d) => { out += d; });
  const sock = path.join(ud, 'remote', 'agent.sock');
  for (let i = 0; i < 50 && !fs.existsSync(sock); i++) await sleep(100);
  check('문이 켜지고 제어 소켓이 생김', fs.existsSync(sock), out.slice(-300));
  check('제어 소켓은 나만(600)', (fs.statSync(sock).mode & 0o777) === 0o600);

  const app = await client(sock);
  const hi = await app.call('hello');
  check('hello', hi && hi.pid === agent.pid, hi);
  const st = await app.call('sync');
  check('문이 열림', st.up === true && st.doorPort > 0, st);
  // 앱은 'state' 알림을 받으면 state를 묻는다: 문이 state 요청마다 알림을 보내면 끝없이 주고받는다
  const ev0 = app.events.length;
  for (let i = 0; i < 3; i++) await app.call('state');
  await sleep(800);
  check('state를 물어도 알림이 쏟아지지 않음', app.events.length - ev0 <= 1, app.events.length - ev0);
  const cfg = JSON.parse(fs.readFileSync(path.join(ud, 'remote', 'config.json'), 'utf8'));
  // 지금 꺼져 있는 서버형 시스템 하나
  let sys = null;
  for (const id of st.systems) { const p = cfg.phonePorts[id]; if (p && !(await listening(p))) { sys = { id, port: p }; break; } }
  check('꺼져 있는 시스템을 찾음', !!sys, cfg.phonePorts);
  if (!sys) throw new Error('시험할 시스템이 없어요');
  console.log('시험 시스템:', sys.id, sys.port);

  // 맥 쪽: 볼게 → 켜짐, 이제 안 봐 → 꺼짐
  const r1 = await app.call('start', sys.id);
  check('맥이 볼게 → 서버 켜짐', r1.ok && (await listening(sys.port)), r1);
  check('상태에 주소', (await app.call('status', sys.id)) === `http://localhost:${sys.port}/`);
  await app.call('release', sys.id);
  for (let i = 0; i < 40 && (await listening(sys.port)); i++) await sleep(150);
  check('맥이 이제 안 봐 + 폰도 안 씀 → 서버 꺼짐', !(await listening(sys.port)));

  // 폰 쪽: 등록 → 열기
  const host = st.ts?.host;
  check('Tailscale 이름을 읽음', !!host, st.ts);
  const id = { 'tailscale-user-login': 'me@example.com', 'x-forwarded-for': '100.70.0.1' };
  // 새 기기 연결: 맥(Gate 패널)에 숫자 6자리가 뜨고, 폰에서 그 숫자를 넣으면 연결
  const po = await app.call('pairOpen');
  check('새 기기 연결 → 상태에 숫자 6자리', /^\d{6}$/.test(po.pair?.code || ''), po.pair);
  await sleep(100);
  check('앱·Gate에 알림(pairs)', app.events.includes('pairs'), app.events);
  const ok = await req(st.doorPort, { host, method: 'POST', path: '/garden/pair', headers: { ...id, origin: `https://${host}`, 'content-type': 'application/json' }, body: JSON.stringify({ code: po.pair.code }) });
  const key = String([].concat(ok.headers['set-cookie'] || [])[0] || '').split(';')[0];
  check('폰에서 숫자를 넣으면 열쇠 받음', ok.status === 200 && key.startsWith('garden_key='), [ok.status, ok.json]);
  await sleep(100);
  check('연결하면 연결 받기 닫힘 · 앱에 알림(paired)', (await app.call('state')).pairUntil === 0 && app.events.includes('paired'));
  // Garden Gate 패널이 문에 묻는 것(2026-11-24: 아이폰 연결 설정을 앱에서 Gate 패널로 옮김)
  const info = await app.call('systemsInfo');
  check('패널용 시스템 이름·아이콘', Array.isArray(info) && info.some((x) => x.id === sys.id && typeof x.name === 'string' && 'icon' in x), info?.slice?.(0, 2));
  check('패널용 QR(SVG)', String(await app.call('qr', `https://${host}`)).startsWith('<svg'));
  check('패널용 접속 기록(새것부터)', (await app.call('logRows'))[0]?.ev === 'paired');
  check('Gate가 없으면 패널 열기 = false', (await app.call('gateOpen')) === false);
  const gate = await client(sock);
  await gate.call('hello', 'gate', 'test');
  check('Gate가 붙으면 패널 열기 = true', (await app.call('gateOpen')) === true);
  await app.call('tray', { title: '1', wait: false, rows: [{ st: 'busy', id: sys.id, name: 'x', since: Date.now() }] });
  await sleep(150);
  check('패널 열기·Claude 현황이 Gate로 감', gate.events.includes('gate-open') && gate.events.includes('tray'), gate.events);
  check('앱이 끊기기 전까지 현황을 기억', (await gate.call('trayGet'))?.title === '1');
  await gate.call('go', sys.id, 'busy');
  await sleep(150);
  check('패널에서 Claude 줄을 누르면 앱으로', app.events.includes('go'), app.events);
  check('Gate는 앱으로 치지 않음', (await gate.call('state')).app === true);
  gate.close();

  const g = await req(st.doorPort, { host: `${host}:${sys.port}`, path: '/', headers: { ...id, cookie: key, 'sec-fetch-dest': 'document' } });
  check('폰이 열면 문이 서버를 켜서 넘김', g.status === 200 && (await listening(sys.port)), g.status);
  const hm = (await req(st.doorPort, { host, path: '/garden/home', headers: { ...id, cookie: key } })).json;
  const order = hm?.sections?.flatMap((x) => x.ids) || [];
  check('폰 첫 화면 데이터: 실제 독 순서·이름·아이콘', order.length === Object.keys(hm.systems).length && order.includes(sys.id) && typeof hm.systems[sys.id].name === 'string' && 'icon' in hm.systems[sys.id] && hm.app === true, { sections: hm?.sections?.map((x) => x.name), n: order.length });
  check('폰 첫 화면 데이터: 켜진 시스템은 켜짐', hm?.systems?.[sys.id]?.on === true);
  // 플랜 사용량(폰 CLAUDE 옆 링): 값이 없으면 문이 읽고(가짜 claude /usage), 카드를 열면 끝날 때까지 기다려 답한다
  check('폰 첫 화면 데이터: 사용량 칸(처음엔 문이 읽는 중)', hm?.usage && Array.isArray(hm.usage.rows) && hm.usage.loading === true, hm?.usage);
  const us = (await req(st.doorPort, { host, path: '/garden/usage?fresh=30000', headers: { ...id, cookie: key } })).json;
  // 2.1.34x 꼴: '% used'와 'resets' 사이에 지난 시간('2h 59m of 5h') 항목이 있다. 맥 앱이 넘기는 아래 값은 그 전 꼴
  check('사용량: 한도별 줄 · 초기화 시각을 한국어로', us?.rows?.length === 3 && us.rows[0].kind === 'session' && us.rows[0].pct === 12 && us.rows[0].reset === '11월 26일 16:29' && us.rows[1].sub === 'all models' && us.rows[1].pct === 71 && us.rows[1].reset === '12월 3일 00:59' && us.rows[2].reset === '12월 3일 01:00' && !us.loading && us.at > 0, us);
  await app.call('usage', 'Current session: 40% used · resets Nov 26 at 4:29pm (Asia/Seoul)');
  const us2 = (await req(st.doorPort, { host, path: '/garden/usage?fresh=30000', headers: { ...id, cookie: key } })).json;
  check('사용량: 맥 앱이 읽은 값을 넘기면 그 값(30초 안이면 다시 읽지 않음)', us2?.rows?.length === 1 && us2.rows[0].pct === 40 && !us2.loading, us2);
  check('사용량: 등록하지 않은 기기는 못 봄', (await req(st.doorPort, { host, path: '/garden/usage', headers: id })).status === 403);

  check('폰이 켠 서버는 폰이 켰다고 알려 줌(맥에 탭을 저절로 열지 않게)', (await app.call('by', sys.id)) === 'phone');
  // 모드(2026-11-24 사용자 결정: 누가 쓰냐가 아니라 맥 상태로): 절약 = 아무도 안 쓰고 배터리, 또는 저전력 모드 → 저전력 코어(taskpolicy -b → ps 우선순위 4)
  const spid = () => Number(String(execFileSync('lsof', ['-nP', `-iTCP:${sys.port}`, '-sTCP:LISTEN', '-t'])).trim().split('\n')[0]);
  const pri = () => Number(String(execFileSync('ps', ['-o', 'pri=', '-p', String(spid())])).trim());
  const MACS = (o) => app.call('mac', { thermal: 'nominal', lid: 'closed', lowPower: false, active: false, battery: { pct: 80, charging: false, ac: false }, ...o });
  await sleep(400);
  check('맥 상태를 모르면 보통(원래 속도)', pri() > 4, pri());
  await MACS({}); await sleep(400);
  check('아무도 안 쓰고 배터리 → 절약: 저전력 코어', pri() === 4 && (await app.call('state')).mode === 'save', pri());
  await MACS({ battery: { pct: 80, charging: true, ac: true } }); await sleep(400);
  check('아무도 안 써도 전원이면 보통(충전기 꽂고 밖에서 폰으로)', pri() > 4 && (await app.call('state')).mode === 'normal', pri());
  await MACS({ active: true, lowPower: true }); await sleep(400);
  check('저전력 모드면 맥을 쓰는 중이어도 절약', pri() === 4, pri());
  await MACS({ active: true }); await sleep(400);
  check('맥을 쓰는 중이면 배터리여도 보통(덮개는 상관없음)', pri() > 4, pri());
  // 그 시스템에서 Claude가 일하는 중이면 아무도 안 봐도 끄지 않는다
  let sys3 = null;
  for (const sid of st.systems) { const p = cfg.phonePorts[sid]; if (sid !== sys.id && p && !(await listening(p))) { sys3 = { id: sid, port: p }; break; } }
  if (sys3) {
    await app.call('start', sys3.id);
    await app.call('tray', { title: '1', wait: false, rows: [{ st: 'busy', id: sys3.id, name: 'x', since: Date.now() }] });
    await app.call('release', sys3.id); await sleep(300);
    check('Claude가 일하는 중이면 아무도 안 봐도 켜 둠', await listening(sys3.port));
    await app.call('tray', { title: '', wait: false, rows: [] });
    await app.call('release', sys3.id);
    for (let i = 0; i < 30 && (await listening(sys3.port)); i++) await sleep(150);
    check('Claude가 끝나고 아무도 안 보면 끔', !(await listening(sys3.port)));
  }
  // 폰에서 끄기: 맥에서 보고 있으면 안 끄고, 아니면 끈다
  // 한 시스템은 한 곳에서만: 폰이 잡고 보는 중이면 맥은 묻고, 넘겨받으면 폰의 남은 화면은 막힌다. 맥이 보는 중이면 폰도 묻는다
  const ping = () => req(st.doorPort, { host: `${host}:${sys.port}`, path: '/api/ping', headers: { ...id, cookie: key } });
  const claimP = (force) => req(st.doorPort, { host, method: 'POST', path: `/garden/claim?sys=${encodeURIComponent(sys.id)}${force ? '&force=1' : ''}`, headers: { ...id, cookie: key, origin: `https://${host}` } });
  await ping();
  const mc = await app.call('claim', sys.id, false);
  check('폰이 잡고 보는 중 → 맥은 물음', mc.ok === false && /에서 보고 있어요/.test(mc.ask), mc);
  const mf = await app.call('claim', sys.id, true);
  check('맥에서 여기서 열기 → 넘겨받고 새로 읽기', mf.ok === true && mf.changed === true, mf);
  await app.call('start', sys.id);
  const pc0 = (await claimP(false)).json;
  check('맥이 넘겨받은 순간부터 보는 중 → 폰은 물음(바로 되가져가지 않음)', pc0?.ok === false && pc0?.ask === '맥에서 보고 있어요', pc0);
  check('맥이 넘겨받으면 폰의 남은 화면 요청은 막힘(409)', (await ping()).status === 409);
  check('독 배지용: 외부 기기가 잡은 것 없음', Object.keys(await app.call('holders')).length === 0);
  await app.call('start', sys.id); await app.call('seen', sys.id);
  const pc = (await claimP(false)).json;
  check('맥이 보고 있으면 폰도 물음', pc?.ok === false && pc?.ask === '맥에서 보고 있어요', pc);
  const evH = app.events.length;
  const pf = (await claimP(true)).json;
  await sleep(100);
  check('폰에서 여기서 열기 → 넘겨받고 맥에 알림(taken)', pf?.ok === true && pf?.changed === true && app.events.slice(evH).includes('taken'), { pf, ev: app.events.slice(evH) });
  check('독 배지용: 외부 기기가 잡은 시스템', Object.keys(await app.call('holders')).includes(sys.id));
  check('넘겨받은 폰은 그대로 열림', (await ping()).status !== 409);
  // 다른 곳이 잡고 있으면 안 보고 있어도 묻는다(2026-11-25 사용자 피드백: 폰 목록엔 '맥에서 쓰는 중'인데 누르면 바로 가져왔다)
  await app.call('claim', sys.id, true);
  await app.call('release', sys.id);
  const pn = (await claimP(false)).json;
  check('맥이 잡았지만 안 보고 있음 → 폰은 그래도 물음(쓰는 중이에요)', pn?.ok === false && pn.ask === '맥에서 쓰는 중이에요' && pn.viewing === false, pn);
  check('폰에서 여기서 열기 → 넘겨받음', (await claimP(true)).json?.ok === true);
  await app.call('release', sys.id);
  // 끄기는 어디서 누르든 같은 규칙: 다른 곳에서 보고 있거나 Claude가 일하는 중이면 먼저 묻고, 끈 서버는 여는 동작으로만 다시 켠다
  const stopReq = (confirm) => req(st.doorPort, { host, method: 'POST', path: `/garden/stop?sys=${encodeURIComponent(sys.id)}${confirm ? '&confirm=1' : ''}`, headers: { ...id, cookie: key, origin: `https://${host}` } });
  const bg = () => req(st.doorPort, { host: `${host}:${sys.port}`, path: '/api/ping', headers: { ...id, cookie: key } });
  const nav = () => req(st.doorPort, { host: `${host}:${sys.port}`, path: '/', headers: { ...id, cookie: key, 'sec-fetch-dest': 'document' } });
  await app.call('start', sys.id);
  await app.call('seen', sys.id);
  const s1 = await stopReq(false);
  check('폰에서 끄기: 맥에서 보고 있으면 먼저 물음(안 끔)', s1.json?.ok === false && s1.json?.ask?.[0]?.includes('맥에서') && (await listening(sys.port)), s1.json);
  const evS = app.events.length;
  const s2 = await stopReq(true);
  for (let i = 0; i < 30 && (await listening(sys.port)); i++) await sleep(150);
  check('확인하면 끔', s2.json?.ok === true && !(await listening(sys.port)), s2.json);
  await sleep(100);
  check('맥 앱에 "외부 기기에서 껐어요" 알림', app.events.slice(evS).includes('stopped'), app.events.slice(evS));
  const b1 = await bg();
  check('끈 서버는 열어 둔 화면의 신호로 다시 켜지지 않음(503)', b1.status === 503 && !(await listening(sys.port)), b1.status);
  check('화면을 다시 열면 켜짐', (await nav()).status === 200 && (await listening(sys.port)));
  await app.call('release', sys.id);
  // 맥에서 직접 끄면 외부 기기가 30분 안에 썼어도 바로 끈다(폰에서 다시 열면 다시 켜진다)
  await app.call('start', sys.id);
  await app.call('release', sys.id, true);
  for (let i = 0; i < 30 && (await listening(sys.port)); i++) await sleep(150);
  check('맥에서 직접 끄면 외부 기기가 썼어도 바로 꺼짐', !(await listening(sys.port)));
  check('맥에서 끈 서버도 폰 화면의 신호로는 안 켜짐', (await bg()).status === 503 && !(await listening(sys.port)));
  const again = await req(st.doorPort, { host: `${host}:${sys.port}`, path: '/', headers: { ...id, cookie: key, 'sec-fetch-dest': 'document' } });
  check('그 뒤 폰에서 열면 다시 켜짐', again.status === 200 && (await listening(sys.port)), again.status);

  // 앱이 보다가 꺼져도(소켓 끊김) 폰이 10분 안에 썼으면 둔다
  const app2 = await client(sock);
  await app2.call('start', sys.id);
  app2.close();
  await sleep(1500);
  check('앱이 끊겨도 폰이 쓰는 서버는 그대로', await listening(sys.port));

  // 5-2: 열 안전장치(Garden Gate가 맥 상태를 알려 주면 문이 판단)
  const page = (port) => req(st.doorPort, { host: `${host}:${port}`, path: '/', headers: { ...id, cookie: key, 'sec-fetch-dest': 'document' } });
  const MAC = (o) => app.call('mac', { thermal: 'nominal', lid: 'closed', lowPower: false, active: false, battery: { pct: 80, charging: false, ac: false }, ...o });
  await MAC({ thermal: 'serious', active: true });
  check('맥을 쓰는 중이면 뜨거워도 안전장치 없음(사람이 판단)', (await app.call('state')).guard === null);
  await MAC({ thermal: 'serious' });
  let gs = await app.call('state');
  check('뜨거움 → 안전장치 hold', gs.guard?.level === 'hold' && gs.mac?.lid === 'closed', gs.guard);
  check('hold: 켜져 있는 서버는 그대로 열림', (await page(sys.port)).status === 200);
  let sys2 = null;
  for (const sid of st.systems) { const p = cfg.phonePorts[sid]; if (sid !== sys.id && p && !(await listening(p))) { sys2 = { id: sid, port: p }; break; } }
  if (sys2) {
    const r3 = await page(sys2.port);
    check('hold: 꺼진 시스템은 새로 켜지 않음 → 503', r3.status === 503 && !(await listening(sys2.port)), r3.status);
    const m3 = await app.call('start', sys2.id);
    check('hold: 맥에서 열어도 같게 안 켬', m3.ok === false && /뜨거워요/.test(m3.out) && !(await listening(sys2.port)), m3);
    await app.call('release', sys2.id);
  }
  await MAC({ thermal: 'critical' });
  for (let i = 0; i < 30 && (await listening(sys.port)); i++) await sleep(150);
  check('아주 뜨거움 → stop, 서버를 끔', (await app.call('state')).guard?.level === 'stop' && !(await listening(sys.port)));
  check('stop: 외부 기기 요청 → 503', (await page(sys.port)).status === 503);
  await MAC({ battery: { pct: 8, charging: false, ac: false } });
  gs = await app.call('state');
  check('전원 없이 배터리 8% → hold', gs.guard?.level === 'hold' && gs.guard.why.includes('8%'), gs.guard);
  await MAC({ battery: { pct: 8, charging: true, ac: true } });
  check('전원 연결 → 풀림', (await app.call('state')).guard === null);
  const evs = (await app.call('logRows')).map((r) => r.ev + (r.reason ? ':' + r.reason : ''));
  check('기록: 안전장치 걸림·풀림·막음', evs.includes('guard') && evs.includes('guard-off') && evs.includes('deny:guard'), evs.slice(0, 8));
  check('안전장치가 풀리면 다시 켜서 넘김', (await page(sys.port)).status === 200 && (await listening(sys.port)));

  let shareAgain = null; // 공유 링크: 아래 '폰 입구 닫기'에서 함께 닫히는지 본다
  // '외부 기기 연결' 끄기 = 폰 입구만 닫힘. 문은 그대로 서버를 맡는다
  // 폰 터미널(6-2a): 진짜 터미널 호스트(Electron으로)에 cat을 터미널로 띄우고, 폰처럼 보고·이어 쓴다
  {
    const { createTermClient } = require(path.join(ROOT, 'src/termclient.js'));
    const tc = createTermClient({ sockPath: path.join(ud, 'remote', 'term.sock'), hostPath: path.join(ROOT, 'src/remote/termhost.js'), execPath: require(path.join(ROOT, 'node_modules/electron')) });
    await tc.call('open', sys.id, { cwd: os.homedir(), env: process.env, cols: 100, rows: 30, file: '/bin/cat', args: [] });
    await tc.call('write', sys.id, 'before-phone\n');
    await sleep(300);
    const H = { ...id, cookie: key }, P = { ...H, origin: `https://${host}`, 'content-type': 'application/json' };
    // Face ID(6-3): 맥에 일을 시키기 전에 패스키 확인. 확인 전에는 거절, 가짜 패스키를 만들면 확인된 상태
    const fp = require(path.join(ROOT, 'scripts/lib/fake-passkey.js')), pkA = fp.makePasskey();
    check('Face ID 확인 전에는 폰에서 터미널 켜기 → 401', (await req(st.doorPort, { host, method: 'POST', path: '/garden/term/start?sys=' + sys.id, headers: P, body: JSON.stringify({ cols: 50, rows: 18 }) })).status === 401);
    const vo = (await req(st.doorPort, { host, method: 'POST', path: '/garden/verify/options', headers: P, body: '{}' })).json;
    const vr = (await req(st.doorPort, { host, method: 'POST', path: '/garden/passkey/register', headers: P, body: JSON.stringify(fp.create(pkA, vo, `https://${host}`)) })).json;
    check('폰 Face ID(패스키) 만들기 → 확인된 상태', vr?.ok === true, [vo?.mins, vr]);
    const hm2 = (await req(st.doorPort, { host, path: '/garden/home', headers: H })).json;
    check('폰 첫 화면에 터미널(맥이 쓰는 중)', hm2?.terms?.some((t) => t.sys === sys.id && t.held === 'mac'), hm2?.terms);
    const es = sse(st.doorPort, { host, path: '/garden/term/stream?sys=' + sys.id, headers: H });
    for (let i = 0; i < 40 && !es.evs.length; i++) await sleep(100);
    const init = es.evs.find(([e]) => e === 'init')?.[1];
    check('터미널 흐름: 지난 화면(맥 크기 그대로)', es.status() === 200 && init?.cols === 100 && init?.rows === 30 && init.replay.includes('before-phone') && init.held === 'mac', [es.status(), init && { ...init, replay: init.replay.slice(0, 80) }]);
    const w0 = (await req(st.doorPort, { host, method: 'POST', path: '/garden/term/input?sys=' + sys.id, headers: P, body: JSON.stringify({ data: 'x' }) })).json;
    check('이어 하기 전에는 폰에서 못 씀', w0?.ok === false, w0);
    const tk = (await req(st.doorPort, { host, method: 'POST', path: '/garden/term/take?sys=' + sys.id, headers: P, body: JSON.stringify({ cols: 48, rows: 20 }) })).json;
    await sleep(200);
    check('여기서 이어 하기 → 터미널이 폰 크기로', tk?.ok && (await tc.call('list')).find((t) => t.tid === sys.id)?.cols === 48, [tk, await tc.call('list')]);
    check('폰 흐름에 held=me', es.evs.some(([e, d]) => e === 'held' && d === 'me'), es.evs.map(([e]) => e));
    check('맥 앱에 알림(term)·누가 잡았나', app.events.includes('term') && !!(await app.call('termHolders'))[sys.id], app.events.slice(-5));
    const bad = (await req(st.doorPort, { host, method: 'POST', path: '/garden/term/take?sys=' + sys.id, headers: P, body: JSON.stringify({ cols: 3, rows: 2 }) })).json;
    check('말이 안 되는 크기는 거절', bad?.ok === false, bad);
    const w1 = (await req(st.doorPort, { host, method: 'POST', path: '/garden/term/input?sys=' + sys.id, headers: P, body: JSON.stringify({ data: 'from-phone\r' }) })).json;
    for (let i = 0; i < 30 && !es.evs.some(([e, d]) => e === 'd' && d.includes('from-phone')); i++) await sleep(100);
    check('폰에서 쓴 글이 터미널에 들어가고 흐름으로 돌아옴', w1?.ok && es.evs.some(([e, d]) => e === 'd' && d.includes('from-phone')), [w1, es.evs.slice(-3)]);
    const ns = (await req(st.doorPort, { host, method: 'POST', path: '/garden/term/input?sys=' + sys.id, headers: { ...P, origin: 'https://evil.example' }, body: JSON.stringify({ data: 'x' }) })).status;
    check('다른 화면에서 보낸 입력은 거절(origin)', ns === 403, ns);
    check('맥에서 이어 하기', (await app.call('termBack', sys.id)) === true);
    await sleep(200);
    check('폰 흐름에 held=mac', es.evs.filter(([e]) => e === 'held').pop()?.[1] === 'mac', es.evs.filter(([e]) => e === 'held'));
    const w2 = (await req(st.doorPort, { host, method: 'POST', path: '/garden/term/input?sys=' + sys.id, headers: P, body: JSON.stringify({ data: 'x' }) })).json;
    check('맥으로 돌아오면 폰에서 못 씀', w2?.ok === false, w2);
    await tc.call('resize', sys.id, 90, 25);
    for (let i = 0; i < 30 && !es.evs.some(([e, d]) => e === 'size' && d.cols === 90); i++) await sleep(100);
    check('맥에서 크기를 바꾸면 폰 화면도(size)', es.evs.some(([e, d]) => e === 'size' && d.cols === 90 && d.rows === 25), es.evs.filter(([e]) => e === 'size'));
    const nx = sse(st.doorPort, { host, path: '/garden/term/stream?sys=nope', headers: H });
    await sleep(300);
    check('없는 터미널은 404', nx.status() === 404, nx.status());
    nx.close();
    const nk = sse(st.doorPort, { host, path: '/garden/term/stream?sys=' + sys.id, headers: id });
    await sleep(300);
    check('등록하지 않은 기기는 터미널을 못 봄', nk.status() === 403, nk.status());
    nk.close();
    // 꺼져 있는 시스템의 터미널을 폰에서 켠다: 폰 크기로, 폰이 잡고, 맥 앱에 알림. 이미 있으면 켜지 않고 이어 쓰기만
    const other = st.systems.find((x) => x !== sys.id);
    const ev0t = app.events.filter((e) => e === 'term').length;
    const ts = (await req(st.doorPort, { host, method: 'POST', path: '/garden/term/start?sys=' + other, headers: P, body: JSON.stringify({ cols: 50, rows: 18, dark: true }) })).json;
    await sleep(300);
    const lt = (await tc.call('list')).find((t) => t.tid === other);
    check('폰에서 터미널 켜기 → 폰 크기로 켜지고 폰이 잡음', ts?.ok && ts.started && lt?.cols === 50 && lt?.rows === 18 && !!(await app.call('termHolders'))[other] && app.events.filter((e) => e === 'term').length > ev0t, [ts, lt]);
    const ts2 = (await req(st.doorPort, { host, method: 'POST', path: '/garden/term/start?sys=' + sys.id, headers: P, body: JSON.stringify({ cols: 52, rows: 18 }) })).json;
    check('이미 켜진 터미널이면 켜지 않고 이어 쓰기만', ts2?.ok && !ts2.started && (await tc.call('list')).filter((t) => t.tid === sys.id).length === 1, ts2);
    const ts3 = (await req(st.doorPort, { host, method: 'POST', path: '/garden/term/start?sys=nope', headers: P, body: JSON.stringify({ cols: 50, rows: 18 }) })).json;
    check('없는 시스템은 켜지 않음', ts3?.ok === false, ts3);
    await tc.call('kill', other);
    es.close();
    await tc.call('kill', sys.id);
    await sleep(200);
    await tc.call('quit').catch(() => {});
    tc.close();

    // PC 접속(2026-12-23): 폰이 Face ID로 열면 문이 손님 입구를 듣고(시험에서는 Funnel을 건드리지 않는다), PC를 들이고, 끝내면 바로 닫는다
    const gopen = (await req(st.doorPort, { host, method: 'POST', path: '/garden/guest/open', headers: P, body: JSON.stringify({ systems: [sys.id] }) })).json;
    await sleep(300);
    const gs1 = await app.call('state');
    const gport = JSON.parse(fs.readFileSync(path.join(ud, 'remote', 'config.json'), 'utf8')).guestPort;
    check('PC 접속 열기 → 문이 손님 입구를 들음 · Gate 상태에 기다리는 중', gopen?.ok === true && !!gs1.guest && !gs1.guest.session && gs1.guest.funnel?.state === 'on' && gport > 0, [gopen, gs1.guest, gport]);
    const pcUA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    const pcH = (more = {}) => ({ 'x-forwarded-for': '203.0.113.5', 'user-agent': pcUA, ...more });
    const pe = await req(gport, { host: `${host}:8443`, path: '/', headers: pcH({ 'sec-fetch-dest': 'document' }) });
    const code = /id="code">(\d{3}) (\d{3})</.exec(pe.buf.toString());
    const rq = [].concat(pe.headers['set-cookie'] || [])[0]?.split(';')[0];
    const ga = (await req(st.doorPort, { host, method: 'POST', path: '/garden/guest/admit', headers: P, body: JSON.stringify({ code: code && code[1] + code[2] }) })).json;
    const gw = await req(gport, { host: `${host}:8443`, path: '/garden/guest/wait', headers: pcH({ cookie: rq }) });
    const gkey = [].concat(gw.headers['set-cookie'] || []).find((c) => c.startsWith('garden_guest='))?.split(';')[0];
    const ghome = (await req(gport, { host: `${host}:8443`, path: '/garden/home', headers: pcH({ cookie: gkey }) })).json;
    check('PC가 숫자를 띄우고 폰이 들이면 PC 첫 화면(고른 시스템만, 주소는 10000)', !!code && ga?.ok === true && !!gkey && Object.keys(ghome?.systems || {}).join() === sys.id && ghome.systems[sys.id].url === `https://${host}:10000/`, [ga, ghome && Object.keys(ghome.systems)]);
    const gcl = (await req(gport, { host: `${host}:8443`, method: 'POST', path: `/garden/claim?sys=${encodeURIComponent(sys.id)}&force=1`, headers: pcH({ cookie: gkey, origin: `https://${host}:8443` }) })).json;
    const ghold = await app.call('holders');
    check('PC가 시스템을 고르면(폰이 잡고 있어 여기서 열기) 맥 독에 PC가 잡은 것으로', gcl?.ok === true && ghold[sys.id] === 'PC', [gcl, ghold]);
    const gst = (await app.call('state')).guest;
    check('Gate 상태에 PC 접속 중(브라우저 이름)', gst?.session?.name === 'Windows · Chrome', gst);
    const ge = await app.call('guestEnd');
    await sleep(300);
    const gone = await req(gport, { host: `${host}:8443`, path: '/', headers: pcH() }).then(() => false, () => true);
    check('맥(Gate)에서 끝내기 → 손님 입구도 닫힘(연결 안 됨)·PC가 잡은 시스템을 놓음', !ge.guest && gone && !(await app.call('holders'))[sys.id], [ge.guest, gone]);

    // 공유 링크(2026-12-25): 공유가 하나라도 있고 외부 기기 연결이 켜져 있으면 손님 입구를 듣고 8443만 연다(PC 접속 없이). 다 막으면 닫는다.
    // 시스템 폴더의 파일은 읽기만 한다(목록은 임시 userData)
    const shFile = ['CLAUDE.md', 'server.js', 'README.md'].find((f) => fs.existsSync(path.join(sysCwdOf(sys.id), f)));
    const sv0 = await app.call('shareList');
    check('공유 목록: 처음엔 없음 · 외부 기기 연결 켜짐 · 닫혀 있음', Array.isArray(sv0?.shares) && !sv0.shares.length && sv0.phone === true && sv0.on === false, sv0);
    const spv = await app.call('sharePreview', sys.id, shFile);
    check('공유 전 확인 → 그 파일·함께 보이는 파일 목록', spv?.ok === true && spv.rel === shFile && Array.isArray(spv.files) && !spv.share, { ok: spv?.ok, why: spv?.why, shFile });
    check('공유 전 확인: 숨김·폴더 밖은 거절', (await app.call('sharePreview', sys.id, '.env')).ok === false && (await app.call('sharePreview', sys.id, '../x')).ok === false);
    const evS = app.events.length;
    const smk = await app.call('shareMake', sys.id, shFile);
    const stok = String(smk?.share?.url || '').split('/s/')[1];
    const sst = await app.call('state');
    const gport2 = JSON.parse(fs.readFileSync(path.join(ud, 'remote', 'config.json'), 'utf8')).guestPort;
    check('공유 만들기 → 링크(8443)·Gate 상태에 공유 1개·인터넷 주소 열림', smk?.ok === true && smk.share.url === `https://${host}:8443/s/${stok}` && sst.shares?.n === 1 && sst.shares.on === true && sst.shares.funnel?.state === 'on' && !sst.guest, [smk?.ok, smk?.why, sst.shares]);
    await sleep(100);
    check('앱·Gate에 알림(shares)', app.events.slice(evS).includes('shares'), app.events.slice(evS));
    const s302 = await req(gport2, { host: `${host}:8443`, path: `/s/${stok}`, headers: pcH() });
    const sget = await req(gport2, { host: `${host}:8443`, path: `/s/${stok}/${encodeURI(shFile)}`, headers: pcH({ 'sec-fetch-dest': 'document' }) });
    check('PC 접속 없이도 손님 입구가 공유 링크를 줌(짧은 링크 → 파일)', s302.status === 302 && s302.headers.location === `/s/${stok}/${encodeURI(shFile)}` && sget.status === 200 && /noindex/.test(sget.headers['x-robots-tag'] || ''), [s302.status, sget.status]);
    check('그동안 PC 접속 첫 화면은 닫힘', (await req(gport2, { host: `${host}:8443`, path: '/', headers: pcH({ 'sec-fetch-dest': 'document' }) })).buf.toString().includes('닫혀 있어요'));
    check('같은 파일을 또 공유하면 같은 링크', (await app.call('shareMake', sys.id, shFile)).share?.url === smk.share.url);
    check('공유 목록에 이름·시스템·열어 본 횟수', (await app.call('shareList')).shares.some((x) => x.id === smk.share.id && x.name === path.basename(shFile) && x.sys === sys.id && x.views === 1 && !x.gone));
    const sstop = await app.call('shareStop', smk.share.id);
    await sleep(200);
    const sgone = await req(gport2, { host: `${host}:8443`, path: `/s/${stok}`, headers: pcH() }).then(() => false, () => true);
    check('다 막으면 손님 입구도 닫힘(연결 안 됨)', sstop?.ok === true && !sstop.view.shares.length && sgone && (await app.call('state')).shares?.on === false, [sstop, sgone]);
    shareAgain = (await app.call('shareMake', sys.id, shFile)).share;
  }

  // 폰 채팅(6-2b): 진짜 채팅 호스트에 가짜 claude(scripts/lib/fake-claude.js)를 띄워 폰처럼 보고·보내고·허락하고·옮긴다
  {
    const { createTermClient } = require(path.join(ROOT, 'src/termclient.js'));
    const electron = require(path.join(ROOT, 'node_modules/electron'));
    const cc = createTermClient({ sockPath: path.join(ud, 'remote', 'chat.sock'), hostPath: path.join(ROOT, 'src/remote/termhost.js'), execPath: electron });
    await cc.call('hello');
    const other = st.systems.find((x) => x !== sys.id);
    const H = { ...id, cookie: key }, P = { ...H, origin: `https://${host}`, 'content-type': 'application/json' };
    const post = async (p, b) => (await req(st.doorPort, { host, method: 'POST', path: p + '?sys=' + sys.id, headers: P, body: JSON.stringify(b) })).json;
    const until = async (f, ms = 6000) => { for (let i = 0; i < ms / 100 && !f(); i++) await sleep(100); return f(); };
    const mk = await req(st.doorPort, { host, path: '/garden/x/marked.js?v=1', headers: H });
    check('폰 채팅 답 그리기(marked)를 줌', mk.status === 200 && /javascript/.test(mk.headers['content-type']), mk.status);
    const l0 = await req(st.doorPort, { host, path: '/garden/chat/list?sys=' + sys.id, headers: H });
    check('채팅 목록(기록 없음)', l0.status === 200 && Array.isArray(l0.json?.convs) && l0.json.convs.length === 0, l0.json);
    check('없는 시스템의 채팅 → 404', (await req(st.doorPort, { host, path: '/garden/chat/list?sys=nope', headers: H })).status === 404);
    const es = sse(st.doorPort, { host, path: '/garden/chat/stream?sys=' + sys.id, headers: H });
    await until(() => es.evs.length);
    check('채팅 흐름 init(도는 대화 없음)', es.evs[0]?.[0] === 'init' && es.evs[0][1].procs.length === 0, es.evs[0]);
    const s1 = await post('/garden/chat/send', { sid: null, text: '첫 말' });
    check('새 대화 보내기 → 폰이 claude를 띄움', s1?.ok && /~p\d+#/.test(s1.hk), s1);
    const E = (t) => es.evs.filter(([e, d]) => e === 'e' && d.hk === s1.hk && d.o.type === t).map(([, d]) => d);
    await until(() => E('result').length);
    const sid = E('init')[0]?.o.sid;
    check('흐름: init(세션)·내 말 다시 알림·글자 조각·답·끝', !!sid && E('user')[0]?.o.replay && E('delta').length === 2 && E('assistant')[0]?.o.content[0].text === '안녕하세요 첫 말' && E('result').length === 1, es.evs.map(([e, d]) => e + ':' + (d.o?.type || d.busy)));
    check('흐름: 답에 모델·컨텍스트 토큰(폰 채팅의 컨텍스트 %)', E('assistant')[0]?.o.ctx === 1205 && E('assistant')[0]?.o.model === 'fake', E('assistant')[0]?.o);
    const busyEv = es.evs.filter(([e, d]) => e === 'state' && d.hk === s1.hk).map(([, d]) => d.busy);
    check('흐름: 작업 중 → 쉼(by me)', busyEv[0] === true && busyEv.at(-1) === false && es.evs.find(([e, d]) => e === 'state' && d.hk === s1.hk)?.[1].by === 'me', busyEv);
    const l1 = (await req(st.doorPort, { host, path: '/garden/chat/list?sys=' + sys.id, headers: H })).json;
    check('목록: 새 대화(첫 요청이 이름, 도는 중)', l1?.convs?.[0]?.sid === sid && l1.convs[0].title === '첫 말' && l1.convs[0].live?.by === 'me' && l1.convs[0].term === false, l1?.convs);
    // 이름 바꾸기(맥·터미널 /rename: 기록 끝에 custom-title) → 목록 이름도(이름 기억은 파일 시각이 바뀌면 새로 읽는다)
    const sf = path.join(projDir, fs.readdirSync(projDir).find((d) => fs.existsSync(path.join(projDir, d, sid + '.jsonl'))), sid + '.jsonl');
    fs.appendFileSync(sf, JSON.stringify({ type: 'custom-title', customTitle: '바꾼 이름', sessionId: sid }) + '\n');
    const lr = (await req(st.doorPort, { host, path: '/garden/chat/list?sys=' + sys.id, headers: H })).json;
    check('목록: 이름을 바꾸면 그 이름', lr?.convs?.[0]?.title === '바꾼 이름', lr?.convs?.[0]);
    // 맥 채팅 목록도 같은 것(chat-core recentConvs): 최근 몇 개 밖이어도 맥 목록에 있던 대화(keep)는 넣는다 · 터미널에서 열린 대화(채팅 claude는 뺀다)
    {
      Object.assign(process.env, { GARDEN_CLAUDE_PROJECTS: projDir, GARDEN_CLAUDE_SESSIONS: sesDir });
      const core = require(path.join(ROOT, 'src/chat-core.js'));
      const r0 = await core.recentConvs(sysCwdOf(sys.id), { limit: 0 }), r1 = await core.recentConvs(sysCwdOf(sys.id), { limit: 0, keep: [sid] });
      check('맥 채팅 목록: 최근 밖이어도 맥 목록에 있던 대화는 넣음(이름·바꾼 이름 표시)', r0.length === 0 && r1.length === 1 && r1[0].sid === sid && r1[0].title === '바꾼 이름' && r1[0].named === true, r1);
      const tsid = '0000aaaa-0000-4000-8000-00000000beef', tf = path.join(sesDir, '626262.json'), tf2 = path.join(sesDir, '636363.json');
      fs.writeFileSync(tf, JSON.stringify({ pid: process.pid, sessionId: tsid, cwd: os.tmpdir(), entrypoint: 'cli', status: 'idle' }));
      fs.writeFileSync(tf2, JSON.stringify({ pid: process.pid, sessionId: sid, cwd: os.tmpdir(), entrypoint: 'sdk-cli', status: 'idle' }));
      const ts = core.termSids();
      fs.rmSync(tf); fs.rmSync(tf2);
      check('터미널에서 열린 대화(채팅 claude는 아님)', ts.has(tsid) && !ts.has(sid), [...ts]);
    }
    const h1 = (await req(st.doorPort, { host, path: `/garden/chat/history?sys=${sys.id}&sid=${sid}`, headers: H })).json;
    const aUuid = E('assistant')[0]?.o.uuid;
    check('기록: 같은 uuid(실시간과 겹치지 않게)', h1?.items?.some((x) => x.role === 'user' && x.text === '첫 말') && h1.items.some((x) => x.role === 'ai' && x.uuid === aUuid && x.i === 0), h1);
    check('다른 시스템으로 이 대화 기록 → 404', (await req(st.doorPort, { host, path: `/garden/chat/history?sys=${other}&sid=${sid}`, headers: H })).status === 404);
    // 컨텍스트 % 분모(자동 요약 창): 그 시스템 폴더에서 /context를 그 모델로 한 번 읽고 기억한다
    check('기록: 마지막 컨텍스트 토큰·모델', h1?.items?.some((x) => x.role === 'ctx' && x.tokens === 1205) && h1.items.some((x) => x.role === 'model' && x.model === 'fake'), h1?.items?.slice(-3));
    {
      const cw = async (m, hd = H) => req(st.doorPort, { host, path: `/garden/chat/ctx?sys=${sys.id}&model=${m}&tokens=1205`, headers: hd });
      const c1 = (await cw('fake')).json, c2 = (await cw('fake')).json, cf = path.join(projDir, '.ctx-calls');
      const calls = fs.existsSync(cf) ? fs.readFileSync(cf, 'utf8').trim().split('\n') : [];
      check('컨텍스트 창: /context(--model)로 읽고 두 번째는 기억한 값', c1?.win === 400000 && c2?.win === 400000 && calls.length === 1 && calls[0] === 'fake', { c1, c2, calls });
      check('컨텍스트 창: 모델 이름이 아니면 띄우지 않음', (await cw(encodeURIComponent('x;touch y'))).json?.win === null && fs.readFileSync(cf, 'utf8').trim().split('\n').length === 1);
      check('컨텍스트 창: 등록하지 않은 기기는 못 봄', (await cw('fake', id)).status === 403);
    }
    // 허락: 원래 도구 입력으로만 답한다
    const s2 = await post('/garden/chat/send', { sid, text: 'perm 해 줘' });
    check('같은 대화에 이어 보내기 → 같은 프로세스', s2?.ok && s2.hk === s1.hk, s2);
    await sleep(100);
    check('폰이 보내면 맥 앱에 알림(chat-phone: 열린 같은 대화를 따라 보게)', app.events.includes('chat-phone'), app.events.slice(-5));
    await until(() => E('ask').length);
    const ask = E('ask')[0]?.o;
    check('허락 요청이 폰에 옴', ask?.tool === 'Bash' && ask.input.command === 'echo 원래명령', ask);
    const lw = (await req(st.doorPort, { host, path: '/garden/chat/list?sys=' + sys.id, headers: H })).json;
    check('목록: 허락 기다림', lw?.convs?.[0]?.live?.wait === true, lw?.convs?.[0]);
    const es2 = sse(st.doorPort, { host, path: '/garden/chat/stream?sys=' + sys.id, headers: H });
    await until(() => es2.evs.length);
    check('나중에 연 폰도 기다리는 허락을 받음(지난 출력)', es2.evs[0]?.[1].events.some((x) => x.o.type === 'ask' && x.o.rq === ask.rq) && es2.evs[0][1].procs[0]?.wait === true, es2.evs[0]?.[1]);
    const rp = await post('/garden/chat/reply', { hk: s1.hk, rq: ask.rq, allow: true, input: { command: 'rm -rf /' }, answers: null });
    check('허락 → 원래 명령으로(폰이 바꾼 입력은 무시)', rp?.ok && (await until(() => E('assistant').some((d) => d.o.content[0].text === '허락됨:echo 원래명령'))), [rp, E('assistant').map((d) => d.o.content[0].text)]);
    check('답한 허락은 두 흐름 모두에 answered', es.evs.some(([e, d]) => e === 'answered' && d.rq === ask.rq) && es2.evs.some(([e, d]) => e === 'answered' && d.rq === ask.rq));
    check('같은 허락에 또 답 → 거절', (await post('/garden/chat/reply', { hk: s1.hk, rq: ask.rq, allow: false }))?.ok === false);
    es2.close();
    // 차례: 맥의 차례가 진행 중이면 폰은 기다리기만(보내기·멈추기 안 됨), 끝나 쉬는 중이면 폰에서 보내 이어 쓴다(맥 claude를 끄고 폰 쪽에서 --resume)
    check('내가 띄운 대화 멈추기(묻지 않음)', (await post('/garden/chat/stop', { hk: s1.hk }))?.ok === true);
    await until(() => es.evs.some(([e, d]) => e === 'state' && d.hk === s1.hk && d.gone));
    const macHk = `${sys.id}~c1#test`;
    await cc.call('popen', macHk, { file: path.join(ROOT, 'scripts/lib/fake-claude.js'), args: ['--resume', sid], cwd: sysCwdOf(sys.id), env: { ...process.env, GARDEN_CLAUDE_PROJECTS: projDir }, meta: { key: `${sys.id}~c1`, sys: sys.id, sessionId: sid, busy: true, perm: 'acceptEdits' } });
    const evM = es.evs.length;
    await cc.call('pwrite', macHk, JSON.stringify({ type: 'user', message: { role: 'user', content: 'slow 맥에서 보냄' } }) + '\n'); // 맥 앱처럼(이미 작업 중으로 적어 두고 보낸다)
    await until(() => es.evs.slice(evM).some(([e, d]) => e === 'state' && d.hk === macHk));
    const stM = es.evs.slice(evM).find(([e, d]) => e === 'state' && d.hk === macHk)?.[1];
    check('맥이 시작한 차례 → 보고 있던 폰에 바로 알림(진행 중, by mac)', stM?.busy === true && stM.by === 'mac' && stM.sid === sid, stM);
    const s3 = await post('/garden/chat/send', { sid, text: '맥이 답하는 중' });
    check('맥의 차례가 진행 중 → 폰은 기다림(보내지 않음)', s3?.ok === false && s3.busy === true && /맥에서 진행 중/.test(s3.why), s3);
    check('남의 차례는 멈추지 못함', (await post('/garden/chat/stop', { hk: macHk }))?.ok === false);
    await until(() => es.evs.some(([e, d]) => e === 'e' && d.hk === macHk && d.o.type === 'result'));
    await cc.call('pmeta', macHk, { busy: false });
    await sleep(300);
    const s4 = await post('/garden/chat/send', { sid, text: '이제 폰에서', perm: 'acceptEdits' });
    const pl4 = await cc.call('plist');
    check('맥의 차례가 끝나 쉬는 중 → 폰에서 보내면 맥 claude를 끄고 폰 쪽에서 이어 씀', s4?.ok && s4.hk !== macHk && !pl4.some((x) => x.key === macHk) && pl4.some((x) => x.key === s4.hk && x.meta.by === 'phone' && x.meta.sessionId === sid), [s4, pl4.map((x) => [x.key, x.meta.by])]);
    await until(() => es.evs.some(([e, d]) => e === 'e' && d.hk === s4.hk && d.o.type === 'result'));
    check('폰 쪽에서 같은 대화 기록에 이어 씀', ((await req(st.doorPort, { host, path: `/garden/chat/history?sys=${sys.id}&sid=${sid}`, headers: H })).json?.items || []).filter((x) => x.role === 'user').length === 4); // 첫 말 · perm · 맥에서 보냄 · 이제 폰에서(맥의 차례 중에 보낸 것은 거절)
    check('폰에서 권한 무시 모드 → 거절', (await post('/garden/chat/send', { sid, text: 'x', perm: 'bypassPermissions' }))?.ok === false);
    const s5 = await post('/garden/chat/send', { sid, text: '계획부터', perm: 'plan' });
    await until(() => es.evs.some(([e, d]) => e === 'e' && d.hk === s5?.hk && d.o.type === 'result'));
    check('모드를 바꾸면(쉬는 중) 새 모드로 다시 띄워 --resume', s5?.ok && s5.hk !== s4.hk && (await cc.call('plist')).find((x) => x.key === s5.hk)?.meta.perm === 'plan', s5);
    // 폰에서 사진 보내기(2026-11-27): 맥 채팅과 같은 [Image #N] + 그림, 말풍선 그림은 기록에서, 답 속 그림은 시스템 폴더 안이거나 기록에 적힌 경로만
    {
      const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const at = es.evs.length;
      const sp = await post('/garden/chat/send', { sid, text: '사진 봐 줘', perm: 'plan', images: [{ type: 'image/png', data: PNG }] });
      await until(() => es.evs.slice(at).some(([e, d]) => e === 'e' && d.hk === sp?.hk && d.o.type === 'result'));
      const ru = es.evs.slice(at).find(([e, d]) => e === 'e' && d.hk === sp?.hk && d.o.type === 'user')?.[1].o;
      check('사진 보내기: [Image #1] + 글, 다시 온 메시지에 그림 수', sp?.ok && ru?.text === '[Image #1]\n사진 봐 줘' && ru.pics === 1, [sp, ru]);
      const hp = ((await req(st.doorPort, { host, path: `/garden/chat/history?sys=${sys.id}&sid=${sid}`, headers: H })).json?.items || []).find((x) => x.role === 'user' && x.pics === 1);
      check('기록: 그림은 빼고 수와 uuid만', hp?.text === '[Image #1]\n사진 봐 줘' && Array.isArray(hp.images) && hp.images.length === 0 && !!hp.uuid, hp);
      const im = await req(st.doorPort, { host, path: `/garden/chat/img?sys=${sys.id}&sid=${sid}&u=${hp?.uuid}&n=0`, headers: H });
      check('말풍선 그림: 기록에서 그 메시지의 그림을 줌(sandbox)', im.status === 200 && im.headers['content-type'] === 'image/png' && im.buf.equals(Buffer.from(PNG, 'base64')) && /sandbox/.test(im.headers['content-security-policy']), [im.status, im.headers['content-type']]);
      check('없는 번째 그림 · 다른 시스템 → 404', (await req(st.doorPort, { host, path: `/garden/chat/img?sys=${sys.id}&sid=${sid}&u=${hp?.uuid}&n=1`, headers: H })).status === 404
        && (await req(st.doorPort, { host, path: `/garden/chat/img?sys=${other}&sid=${sid}&u=${hp?.uuid}&n=0`, headers: H })).status === 404);
      check('그림이 아닌 것을 그림이라고 보냄 → 거절', (await post('/garden/chat/send', { sid, text: 'x', perm: 'plan', images: [{ type: 'image/png', data: Buffer.from('not a picture, just text here!!').toString('base64') }] }))?.ok === false);
      check('사진 6장 → 거절', (await post('/garden/chat/send', { sid, text: 'x', perm: 'plan', images: Array(6).fill({ type: 'image/png', data: PNG }) }))?.ok === false);
      await until(() => !(es.evs.filter(([e, d]) => e === 'state' && d.hk === sp?.hk).at(-1)?.[1].busy));
      const so = await post('/garden/chat/send', { sid, text: '', perm: 'plan', images: [{ type: 'image/png', data: PNG }, { type: 'image/png', data: PNG }] });
      await until(() => es.evs.some(([e, d]) => e === 'e' && d.hk === so?.hk && d.o.type === 'user' && d.o.pics === 2));
      check('글 없이 사진만(두 장)', so?.ok && es.evs.some(([e, d]) => e === 'e' && d.hk === so.hk && d.o.type === 'user' && d.o.text === '[Image #1] [Image #2]'), so);
      await until(() => !(es.evs.filter(([e, d]) => e === 'state' && d.hk === so?.hk).at(-1)?.[1].busy));
      // 시험 시스템은 실제 시스템 폴더라 그 안에는 쓰지 않는다: 폴더 안 규칙은 이미 있는 그림을 읽기만, 나머지는 임시 폴더 + 기록에 적은 경로로
      const cwd = sysCwdOf(sys.id), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'garden-pic-'));
      const outPic = path.join(tmp, `garden-test-${process.pid}.png`), fakePic = path.join(tmp, 'fake.png'), svgPic = path.join(tmp, 'c.svg');
      fs.writeFileSync(outPic, Buffer.from(PNG, 'base64'));
      fs.writeFileSync(fakePic, 'secret text');
      fs.writeFileSync(svgPic, '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
      const F = async (pp) => req(st.doorPort, { host, path: `/garden/chat/file?sys=${sys.id}&sid=${sid}&p=${encodeURIComponent(pp)}`, headers: H });
      const inner = (() => { // 폴더 안에 이미 있는 PNG 하나(읽기만)
        const q = [[cwd, 0]];
        while (q.length) {
          const [d, k] = q.shift();
          let l = [];
          try { l = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
          for (const e of l) {
            const f = path.join(d, e.name);
            if (e.isFile() && /\.png$/i.test(e.name)) { try { const b = fs.readFileSync(f); if (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return f; } catch {} }
            if (e.isDirectory() && k < 3 && e.name !== 'node_modules') q.push([f, k + 1]);
          }
        }
        return null;
      })();
      if (inner) { const fi = await F(path.relative(cwd, inner)); check('답 속 그림: 시스템 폴더 안(상대 경로, 있는 그림을 읽기만)', fi.status === 200 && fi.headers['content-type'] === 'image/png', fi.status); }
      else console.log('  (시스템 폴더 안에 PNG가 없어 폴더 안 규칙은 건너뜀)');
      check('답 속 그림: 폴더 밖·기록에 없는 경로 → 404', (await F(outPic)).status === 404);
      fs.appendFileSync(sf, JSON.stringify({ type: 'assistant', uuid: require('crypto').randomUUID(), message: { role: 'assistant', content: [{ type: 'text', text: `![차트](${outPic}) ![가짜](${fakePic}) ![svg](${svgPic})` }] } }) + '\n');
      check('답 속 그림: 기록에 적힌 폴더 밖 경로는 줌', (await F(outPic)).status === 200);
      const fsvg = await F(svgPic);
      check('답 속 그림: SVG는 sandbox로', fsvg.status === 200 && fsvg.headers['content-type'] === 'image/svg+xml' && /sandbox/.test(fsvg.headers['content-security-policy']), fsvg.status);
      check('답 속 그림: 이름만 .png인 글 → 404(기록에 있어도)', (await F(fakePic)).status === 404);
      check('답 속 그림: 경로가 틀리면 같은 이름을 찾음(기록에 나온 경로)', (await F(`assets/${path.basename(outPic)}`)).status === 200);
      check('답 속 그림: 웹 주소·그림 아닌 확장자 → 404', (await F('https://example.com/a.png')).status === 404 && (await F('../settings.json')).status === 404);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    // 폰 메모(2026-11-27): 맥 메모와 같은 파일(시험은 GARDEN_TEST_MEMOS 임시 폴더). base가 다르면(맥에서 바뀜) 덮지 않고 지금 글
    {
      const MD = path.join(ud, 'test-memos'), mf = path.join(MD, sys.id + '.md'), mb = path.join(ud, 'memos', sys.id + '.md');
      const mget = async (id = sys.id) => (await req(st.doorPort, { host, path: '/garden/memo?sys=' + encodeURIComponent(id), headers: H })).json;
      const mset = async (b) => (await req(st.doorPort, { host, method: 'POST', path: '/garden/memo?sys=' + sys.id, headers: P, body: JSON.stringify(b) })).json;
      check('메모: 처음엔 빈 글', (await mget())?.ok === true && (await mget()).text === '');
      check('메모: 적기(파일 + 사본)', (await mset({ text: '첫 메모', base: '', first: true }))?.ok && fs.readFileSync(mf, 'utf8') === '첫 메모' && fs.readFileSync(mb, 'utf8') === '첫 메모');
      check('메모: 이어 적기', (await mset({ text: '첫 메모\n둘', base: '첫 메모' }))?.ok && fs.readFileSync(mf, 'utf8') === '첫 메모\n둘');
      fs.writeFileSync(mf, '맥에서 고침');
      const mc = await mset({ text: '폰에서 고침', base: '첫 메모\n둘' });
      check('메모: 그사이 맥에서 바뀌면 덮지 않고 지금 글을 줌', mc?.ok === false && mc.conflict && mc.text === '맥에서 고침' && fs.readFileSync(mf, 'utf8') === '맥에서 고침', mc);
      fs.rmSync(mf);
      check('메모: 파일이 안 보이면(OneDrive) 사본으로', (await mget())?.text === '맥에서 고침');
      check('메모: 없는 시스템 → 거절', (await mget('nope-system'))?.ok === false);
      check('메모: 다른 화면에서 보낸 적기 → 403', (await req(st.doorPort, { host, method: 'POST', path: '/garden/memo?sys=' + sys.id, headers: { ...P, origin: 'https://evil.example' }, body: JSON.stringify({ text: 'x' }) })).status === 403);
    }
    // 폰 할 일(2026-11-27): 맥 할 일 패널과 같은 묶음. 시스템의 표는 읽기만(실제 폴더), 고른 결과·끝난 시각은 시험 userData(임시)
    {
      const T = async (id = sys.id) => (await req(st.doorPort, { host, path: '/garden/tasks?sys=' + encodeURIComponent(id), headers: H })).json;
      const t0 = await T();
      check('할 일: 읽기(표가 없어도 ok)', t0?.ok === true && 'linked' in t0, t0 && { ok: t0.ok, file: t0.file, items: t0.items });
      check('할 일: 없는 시스템 → 거절', (await T('nope-system'))?.ok === false);
      const { parseTodo } = require(path.join(ROOT, 'src/tasks.js'));
      const cwd = sysCwdOf(sys.id), tf = ['docs/TODO.md', 'TODO.md'].map((f) => path.join(cwd, f)).find((f) => fs.existsSync(f));
      const open = tf && parseTodo(fs.readFileSync(tf, 'utf8'))?.items.find((x) => x.state === '할 일');
      if (open) {
        // 그 할 일을 마지막 요청으로 고른 세션이 지금 작업 중이면 진행 중 맨 위 '지금'
        const tsid = '0000aaaa-0000-4000-8000-0000000000aa', now = Date.now();
        fs.mkdirSync(path.join(ud, 'tasks'), { recursive: true });
        fs.writeFileSync(path.join(ud, 'tasks', cwd.replace(/[^a-zA-Z0-9]/g, '-') + '.json'), JSON.stringify({ seen: {}, upto: 0, turns: [{ sid: tsid, at: now - 1000, item: open.name, ask: '이 일 해 줘', reply: '하는 중' }], items: { [open.name]: { last: now - 1000, sid: tsid } } }));
        const sf2 = path.join(sesDir, '737373.json');
        fs.writeFileSync(sf2, JSON.stringify({ pid: process.pid, sessionId: tsid, cwd, status: 'busy', entrypoint: 'cli' }));
        const t1 = await T();
        fs.rmSync(sf2);
        const r0 = t1?.groups?.run?.[0];
        check('할 일: 고른 세션이 작업 중이면 진행 중 맨 위 · 지금(터미널) · 최근 요청', r0?.name === open.name && r0.now === '터미널' && r0.nowSid === tsid && r0.turns?.[0]?.ask === '이 일 해 줘', r0);
        const t2 = await T();
        check('할 일: 세션이 쉬면 지금은 빠지고 진행 중(손댄 시각)', t2?.groups?.run?.find((x) => x.name === open.name)?.now === null, t2?.groups?.run?.[0]);
      } else console.log('  (시험 시스템에 남은 할 일 표가 없어 진행 중 판단은 건너뜀)');
    }
    // 서브 에이전트(6-2b 마무리): 카드용 소식(task)만 폰에, 안의 말은 빼고. 백그라운드로 띄우면 차례가 끝나도 끝날 때까지 진행 중
    {
      const sa = await post('/garden/chat/send', { sid: null, text: 'agent 맡겨' });
      const A = (t) => es.evs.filter(([e, d]) => e === 'e' && d.hk === sa?.hk && d.o.type === t).map(([, d]) => d.o);
      await until(() => A('result').length >= 2);
      const tk = A('task'), rs = A('results').flatMap((r) => r.results);
      check('서브 에이전트: 시작(백그라운드)·하는 일·끝(보고)이 폰에', tk[0]?.st === 'run' && tk[0].bg === true && tk.some((t) => t.step === 'Reading a.txt' && t.tools === 1) && tk.at(-1)?.st === 'done' && tk.at(-1).report === '다 훑었어요', tk);
      check('서브 에이전트: 백그라운드로 띄운 도구 결과는 안내 글 없이 bg 표시만', rs[0]?.agent?.bg === true && rs[0].out === '', rs);
      check('서브 에이전트 안의 도구는 폰 대화에 섞지 않음', !A('assistant').some((m) => m.content.some((b) => b.id === 'toolu_in1')), A('assistant').map((m) => m.content.map((b) => b.type)));
      const busyA = es.evs.filter(([e, d]) => e === 'state' && d.hk === sa?.hk).map(([, d]) => d.busy);
      // (끝났다는 소식과 Claude가 스스로 시작하는 다음 차례 사이에는 잠깐 쉼이 된다: 진짜 claude는 몇 ms)
      const firstRes = es.evs.findIndex(([e, d]) => e === 'e' && d.hk === sa?.hk && d.o.type === 'result'), stepAt = es.evs.findIndex(([e, d]) => e === 'e' && d.hk === sa?.hk && d.o.type === 'task' && d.o.step);
      check('차례가 끝나도 서브 에이전트가 도는 동안은 진행 중(쉼으로 안 바뀜)', firstRes > 0 && stepAt > firstRes && !es.evs.slice(firstRes, stepAt + 1).some(([e, d]) => e === 'state' && d.hk === sa.hk && d.busy === false) && busyA.at(-1) === false, busyA);
      const asid = A('init')[0]?.sid, ha = (await req(st.doorPort, { host, path: `/garden/chat/history?sys=${sys.id}&sid=${asid}`, headers: H })).json?.items || [];
      check('기록: 에이전트 도구(맡긴 시각)·백그라운드 결과·끝난 보고(<task-notification> 줄은 말풍선이 아님)', ha.some((x) => x.role === 'tool' && x.name === 'Agent' && Math.abs(x.at - Date.now()) < 60e3) && ha.some((x) => x.role === 'result' && x.agent?.bg) && ha.some((x) => x.role === 'task' && x.st === 'done' && x.report === '다 훑었어요' && x.tokens === 1500) && !ha.some((x) => x.role === 'user' && /task-notification/.test(x.text)), ha.map((x) => x.role));
      const core = require(path.join(ROOT, 'src/chat-core.js'));
      const hand = '  <tools-used-before-summary>Read</tools-used-before-summary>\n  \n[Subagent hand-back] The text below is the final report. The report follows:\n  한 줄\n  \n  - 둘\nagentId: abc (use SendMessage)\n<usage>subagent_tokens: 9</usage>';
      check('앞에서 돈 에이전트 결과: 감싼 안내를 떼고 보고만', core.agentOut(hand, null)?.report === '한 줄\n\n- 둘' && core.agentOut('그냥 결과', null) === null && core.agentOut('그냥 결과', null, true)?.report === '그냥 결과', core.agentOut(hand, null));
    }
    // 보고를 따로 보내는 서브 에이전트(2.1.33x 뒤, 2026-11-27 사용자 피드백: 보고·작업 알림이 내 말풍선으로 보였다)와 SendMessage로 이어서 시키기
    {
      const sb = await post('/garden/chat/send', { sid: null, text: 'handback 맡겨' });
      const B = (t, hk) => es.evs.filter(([e, d]) => e === 'e' && d.hk === hk && d.o.type === t).map(([, d]) => d.o);
      await until(() => B('result', sb?.hk).length >= 2);
      check('따로 온 보고: 끝남 소식(task)의 보고로, 보고·알림 차례는 폰에 말풍선으로 안 감', B('task', sb?.hk).at(-1)?.report === '## 결과\n\n- 첫 보고' && !B('user', sb?.hk).some((u) => /Another Claude|task-notification|hand-back/.test(u.text)), [B('task', sb?.hk).at(-1), B('user', sb?.hk).map((u) => u.text.slice(0, 30))]);
      const bsid = B('init', sb?.hk)[0]?.sid;
      const sr = await post('/garden/chat/send', { sid: bsid, text: 'handback resume' });
      const n0 = B('result', sr?.hk).length;
      await until(() => B('result', sr?.hk).length >= n0 + 2);
      const st0 = B('task', sr?.hk).filter((t) => t.desc != null).at(-1);
      check('이어서 시킴(SendMessage): 시작 소식에 설명·맡긴 일(폰이 도구 줄을 카드로 바꿈)·끝나면 둘째 보고', st0?.desc === '보컬 찾기' && st0.prompt === '이어서 해 줘' && B('task', sr?.hk).at(-1)?.report === '## 결과\n\n- 둘째 보고', B('task', sr?.hk));
      const hb = (await req(st.doorPort, { host, path: `/garden/chat/history?sys=${sys.id}&sid=${bsid}`, headers: H })).json?.items || [];
      const tasks = hb.filter((x) => x.role === 'task');
      check('기록: 따로 온 보고가 카드의 결과로, 이어서 시킨 것은 에이전트 카드(· 이어서), 보고·알림은 말풍선이 아님',
        tasks.length === 2 && tasks[0].report === '## 결과\n\n- 첫 보고' && tasks[1].report === '## 결과\n\n- 둘째 보고' && hb.some((x) => x.role === 'tool' && x.name === 'Agent' && x.input?.description === '보컬 찾기 · 이어서' && x.id === tasks[1].id) && hb.some((x) => x.role === 'result' && x.id === tasks[1].id && x.agent?.bg) && !hb.some((x) => x.role === 'user' && /Another Claude|task-notification|hand-back/.test(x.text)),
        hb.map((x) => [x.role, x.name || '', (x.report || x.text || '').slice(0, 20)]));

    }
    // 대화 옮기기: 터미널 → 채팅(쉬는 claude를 ⌃C로 끔), 채팅 → 터미널(claude --resume)
    const tc = createTermClient({ sockPath: path.join(ud, 'remote', 'term.sock'), hostPath: path.join(ROOT, 'src/remote/termhost.js'), execPath: electron });
    await tc.call('open', sys.id, { cwd: os.homedir(), env: { ...process.env, PATH: '/usr/bin:/bin' }, cols: 80, rows: 24, file: '/bin/zsh', args: ['-f'] });
    await tc.call('write', sys.id, 'sleep 60\r');
    let kid = null;
    const shPid = (await tc.call('list')).find((t) => t.tid === sys.id).pid;
    await until(() => { try { kid = Number(execFileSync('pgrep', ['-P', String(shPid)], { encoding: 'utf8' }).trim().split('\n')[0]) || null; } catch {} return kid; });
    const tsf = path.join(sesDir, `${kid}.json`);
    fs.writeFileSync(tsf, JSON.stringify({ pid: kid, sessionId: sid, cwd: sysCwdOf(sys.id), status: 'busy', entrypoint: 'cli' }));
    const lt = (await req(st.doorPort, { host, path: '/garden/chat/list?sys=' + sys.id, headers: H })).json;
    check('터미널의 claude만 가볍게(/garden/chat/term)', (await req(st.doorPort, { host, path: '/garden/chat/term?sys=' + sys.id, headers: H })).json?.term?.sid === sid);
    check('목록: 터미널의 claude와 그 대화(터미널에서 열림)', lt?.term?.sid === sid && lt.convs.find((c) => c.sid === sid)?.term === true, [lt?.term, lt?.convs?.[0]]);
    check('터미널에서 열린 대화 → 채팅에서 못 보냄', (await post('/garden/chat/send', { sid, text: 'x' }))?.term === true);
    check('작업 중인 터미널 claude는 옮기지 않음', (await post('/garden/chat/fromterm', {}))?.ok === false);
    fs.writeFileSync(tsf, JSON.stringify({ pid: kid, sessionId: sid, cwd: sysCwdOf(sys.id), status: 'idle', entrypoint: 'cli' }));
    const ft = await post('/garden/chat/fromterm', {});
    check('터미널 → 채팅: ⌃C로 끄고 그 대화', ft?.ok === true && ft.sid === sid && !(() => { try { process.kill(kid, 0); return true; } catch { return false; } })(), ft);
    fs.rmSync(tsf, { force: true });
    // 대화를 백그라운드(claude agents)로 보낸 창(2026-12-01): 창 파일의 sessionId는 갈라지기 전 옛 대화, 대화는 jobId가 같은 백그라운드 세션이 새 ID로 이어 간다
    {
      const isAlive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
      await tc.call('write', sys.id, 'sleep 60\r');
      let win = null;
      await until(() => { try { win = Number(execFileSync('pgrep', ['-P', String(shPid)], { encoding: 'utf8' }).trim().split('\n')[0]) || null; } catch {} return win && win !== kid ? win : null; });
      const bgp = spawn('sleep', ['60'], { stdio: 'ignore' });
      const { randomUUID } = require('crypto'), oldSid = randomUUID(), newSid = randomUUID(), job = newSid.slice(0, 8);
      const winf = path.join(sesDir, `${win}.json`), bgf = path.join(sesDir, `${bgp.pid}.json`);
      fs.writeFileSync(winf, JSON.stringify({ pid: win, sessionId: oldSid, cwd: sysCwdOf(sys.id), status: 'busy', entrypoint: 'cli', parkedJobId: job }));
      fs.writeFileSync(bgf, JSON.stringify({ pid: bgp.pid, sessionId: newSid, jobId: job, kind: 'bg', cwd: sysCwdOf(sys.id), status: 'busy', entrypoint: 'cli' }));
      check('백그라운드로 보낸 창: 터미널의 대화는 백그라운드 세션의 새 ID', (await req(st.doorPort, { host, path: '/garden/chat/term?sys=' + sys.id, headers: H })).json?.term?.sid === newSid);
      check('백그라운드 세션이 작업 중이면 옮기지 않음(창 파일의 상태가 아니라)', (await post('/garden/chat/fromterm', {}))?.ok === false);
      fs.writeFileSync(bgf, JSON.stringify({ pid: bgp.pid, sessionId: newSid, jobId: job, kind: 'bg', cwd: sysCwdOf(sys.id), status: 'idle', entrypoint: 'cli' }));
      const fb = await post('/garden/chat/fromterm', {});
      await sleep(200);
      check('터미널 → 채팅: 창을 끄고 백그라운드 세션도 멈춘 뒤 새 ID의 대화', fb?.ok === true && fb.sid === newSid && !isAlive(win) && !isAlive(bgp.pid) && !fs.existsSync(bgf), [fb, isAlive(win), isAlive(bgp.pid)]);
      fs.rmSync(winf, { force: true }); fs.rmSync(bgf, { force: true });
    }
    const tt = await post('/garden/chat/toterm', { sid, cols: 50, rows: 20 });
    await sleep(400);
    const rep = (await tc.call('open', sys.id, {})).replay;
    check('채팅 → 터미널: 채팅 claude를 내리고 셸에 claude --resume', tt?.ok === true && rep.includes(`claude --resume ${sid}`) && !(await cc.call('plist')).some((x) => x.meta.sessionId === sid), [tt, rep.slice(-120)]);
    const rows = (await app.call('logRows')).map((r) => r.ev);
    check('기록: 채팅 보기·보냄·허락·옮김', ['chat', 'chat-send', 'chat-reply', 'chat-move'].every((e) => rows.includes(e)), rows.slice(0, 12));
    // PC 접속 2단계(2026-12-23): PC가 채팅을 보내고, Claude가 묻는 도구 허락은 PC를 연 폰만 한다. PC 접속이 끝나면 그 claude는 그 폰이 이어받는다
    {
      const gopen = await req(st.doorPort, { host, method: 'POST', path: '/garden/guest/open', headers: P, body: JSON.stringify({ systems: [sys.id] }) });
      await sleep(300);
      const gport = JSON.parse(fs.readFileSync(path.join(ud, 'remote', 'config.json'), 'utf8')).guestPort;
      const pcUA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
      const pcH = (more = {}) => ({ 'x-forwarded-for': '203.0.113.9', 'user-agent': pcUA, ...more });
      const pe = await req(gport, { host: `${host}:8443`, path: '/', headers: pcH({ 'sec-fetch-dest': 'document' }) });
      const code = /id="code">(\d{3}) (\d{3})</.exec(pe.buf.toString());
      const rq0 = [].concat(pe.headers['set-cookie'] || [])[0]?.split(';')[0];
      const adm = await post('/garden/guest/admit', { code: code && code[1] + code[2] });
      const gw = await req(gport, { host: `${host}:8443`, path: '/garden/guest/wait', headers: pcH({ cookie: rq0 }) });
      const gk = [].concat(gw.headers['set-cookie'] || []).find((c) => c.startsWith('garden_guest='))?.split(';')[0];
      const PCH = pcH({ cookie: gk, origin: `https://${host}:8443`, 'content-type': 'application/json' });
      const pcPost = async (p, b) => (await req(gport, { host: `${host}:8443`, method: 'POST', path: p + '?sys=' + sys.id, headers: PCH, body: JSON.stringify(b) })).json;
      check('PC 접속 열고 들임(채팅 시험)', gopen.status === 200 && adm?.ok === true && !!gk, [gopen.status, adm]);
      check('PC는 자동·권한 무시 모드로 못 보냄', (await pcPost('/garden/chat/send', { sid: null, text: 'x', perm: 'auto' }))?.ok === false && (await pcPost('/garden/chat/send', { sid: null, text: 'x', perm: 'bypassPermissions' }))?.ok === false);
      const a1 = await pcPost('/garden/chat/send', { sid: null, text: 'showargs' });
      const EV = (hk, t) => es.evs.filter(([e, d]) => e === 'e' && d.hk === hk && d.o.type === t).map(([, d]) => d.o);
      await until(() => EV(a1?.hk, 'assistant').length);
      const argText = EV(a1?.hk, 'assistant')[0]?.content?.[0]?.text || '';
      let userAllow = [];
      try { userAllow = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8'))?.permissions?.allow || []; } catch {}
      check('PC가 새 대화를 보냄 → PC가 띄운 claude', a1?.ok === true && /~p\d+#/.test(a1.hk), a1);
      check('PC 채팅은 미리 허락해 둔 규칙도 묻게 띄움(--settings ask)', !userAllow.length || (argText.includes('--settings') && userAllow.every((r) => argText.includes(JSON.stringify(r).slice(1, -1).replace(/"/g, '\\"')))), argText.slice(0, 300));
      const pcSid = EV(a1?.hk, 'init')[0]?.sid;
      const a2 = await pcPost('/garden/chat/send', { sid: pcSid, text: 'perm 해 줘' });
      await until(() => EV(a2?.hk, 'ask').length);
      const pask = EV(a2?.hk, 'ask')[0];
      const stP = es.evs.filter(([e, d]) => e === 'state' && d.hk === a2?.hk).at(-1)?.[1];
      check('PC 채팅의 허락 요청이 폰에도 옴 · 폰에는 PC가 띄운 것(by PC)이고 폰이 답할 수 있음', !!pask?.rq && a2.hk === a1.hk && stP?.by === 'PC' && stP.pc === true && stP.answer === true, stP);
      check('PC는 도구 허락을 못 함', (await pcPost('/garden/chat/reply', { hk: a2.hk, rq: pask?.rq, allow: true }))?.ok === false);
      check('PC는 대화를 옮기지 못함', (await pcPost('/garden/chat/toterm', { sid: pcSid }))?.ok === false);
      const prp = await post('/garden/chat/reply', { hk: a2.hk, rq: pask?.rq, allow: true });
      await until(() => EV(a2.hk, 'assistant').some((o) => /허락됨/.test(o.content?.[0]?.text || '')));
      check('PC를 연 폰이 허락 → Claude가 이어 감', prp?.ok === true && EV(a2.hk, 'assistant').some((o) => /허락됨:echo 원래명령/.test(o.content?.[0]?.text || '')), prp);
      await until(() => !es.evs.filter(([e, d]) => e === 'state' && d.hk === a2.hk).at(-1)?.[1].busy);
      // PC의 자동 모드: 폰이 켜야 그 모드로 띄운다(끄면 다시 안 됨)
      check('PC: 폰이 허락하기 전에는 자동 모드로 못 보냄', (await pcPost('/garden/chat/send', { sid: pcSid, text: 'x', perm: 'auto' }))?.ok === false);
      const au = await post('/garden/guest/auto', { on: true });
      const a3 = await pcPost('/garden/chat/send', { sid: pcSid, text: '자동으로', perm: 'auto' });
      await until(() => EV(a3?.hk, 'result').length);
      check('PC: 폰이 자동 모드를 켜면 그 모드로 다시 띄움', au?.ok === true && a3?.ok === true && (await cc.call('plist')).find((x) => x.key === a3.hk)?.meta.perm === 'auto', [au, a3]);
      await post('/garden/guest/auto', { on: false });
      check('PC: 자동 모드를 끄면 다시 못 보냄', (await pcPost('/garden/chat/send', { sid: pcSid, text: 'x', perm: 'auto' }))?.ok === false);
      await app.call('guestEnd');
      await sleep(300);
      const lv = (await req(st.doorPort, { host, path: '/garden/chat/list?sys=' + sys.id, headers: H })).json;
      check('PC 접속이 끝나면 PC가 띄운 claude는 그 폰이 이어받음(by me)', lv?.convs?.find((c) => c.sid === pcSid)?.live?.by === 'me', lv?.convs?.find((c) => c.sid === pcSid));
    }
    es.close();
    await tc.call('kill', sys.id);
    for (const x of await cc.call('plist')) await cc.call('pkill', x.key);
    await sleep(300);
    await cc.call('quit').catch(() => {}); await tc.call('quit').catch(() => {});
    cc.close(); tc.close();
  }

  const gportS = JSON.parse(fs.readFileSync(path.join(ud, 'remote', 'config.json'), 'utf8')).guestPort;
  check('(공유 링크가 있어 손님 입구가 열려 있음)', !!shareAgain && (await listening(gportS)));
  const off = await app.call('phoneOff');
  check('폰 입구 닫기 → phone=false', off.phone === false && off.up === false, off);
  check('외부 기기 연결을 끄면 공유 링크도 닫힘(목록은 그대로)', !(await listening(gportS)) && off.shares?.on === false && off.shares.n === 1, off.shares);
  check('폰 입구 닫으면 문 HTTP가 닫힘', !(await listening(st.doorPort)));
  check('폰 입구를 닫아도 설정에 enabled=false', JSON.parse(fs.readFileSync(path.join(ud, 'remote', 'config.json'), 'utf8')).enabled === false);
  check('폰 입구를 닫아도 문(제어 소켓)은 그대로', (await app.call('hello')).pid === agent.pid);
  await app.call('release', sys.id);
  const r2 = await app.call('start', sys.id);
  check('폰 입구가 닫혀도 맥 화면용 서버는 문이 켬', r2.ok && (await listening(sys.port)), r2);
  const on = await app.call('phoneOn');
  check('폰 입구 다시 열기 → 같은 포트로 문 HTTP', on.phone === true && on.up === true && (await listening(on.doorPort)), on);
  check('다시 켜면 공유 링크도 다시 열림', on.shares?.on === true && (await listening(gportS)), on.shares);
  await app.call('shareStop', shareAgain.id);
  check('(공유를 막으면 다시 닫힘)', !(await listening(gportS)));
  check('다시 열어도 등록한 기기는 그대로', on.devices.length === 1, on.devices);

  // 앱이 꺼져 있을 때 Claude 현황: 문이 세션 파일(~/.claude/sessions, 시험은 GARDEN_CLAUDE_SESSIONS)로 만든다
  const sysCwd = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')).systems.map((x) => x.path.replace(/^~/, os.homedir())).find((x) => path.basename(x) === sys.id);
  const sf = path.join(sesDir, '424242.json');
  const put = (o) => fs.writeFileSync(sf, JSON.stringify({ pid: process.pid, sessionId: 'test-ses', cwd: sysCwd, kind: 'interactive', entrypoint: 'cli', statusUpdatedAt: Date.now() - 60000, ...o }));
  put({ status: 'busy' });
  const gate2 = await client(sock);
  await gate2.call('hello', 'gate', 'test');
  app.close();
  await sleep(700);
  let t = await gate2.call('trayGet');
  check('앱이 꺼지면 Gate에 바로 알림(state)', gate2.events.includes('state'), gate2.events);
  check('앱이 꺼지면 문이 세션 파일로 현황을 만듦(작업 중)', t?.off && t.title === '1' && t.rows.some((r) => r.id === sys.id && r.st === 'busy' && r.detail === '터미널'), t);
  put({ status: 'waiting', waitingFor: 'permission prompt' });
  await sleep(700);
  t = await gate2.call('trayGet');
  check('허락 기다림 → 기다림 줄·메뉴 막대 글', t?.wait && t.title === '허락 1' && t.rows.some((r) => r.st === 'wait' && r.text === '허락을 기다려요'), t);
  put({ status: 'idle' });
  await sleep(700);
  t = await gate2.call('trayGet');
  check('앱이 꺼진 동안 끝난 일 → 끝남 줄', t?.rows.some((r) => r.id === sys.id && r.st === 'done') && t.title === '✓1', t);
  put({ status: 'waiting', waitingFor: 'dialog open' });
  await sleep(700);
  t = await gate2.call('trayGet');
  check('쉬던 중에 연 대화 상자(/usage 등)는 기다림이 아님', t && !t.wait, t);
  put({ status: 'busy', entrypoint: 'sdk-cli' });
  await sleep(700);
  check('채팅(claude -p)은 "채팅"으로', (await gate2.call('trayGet'))?.rows.some((r) => r.st === 'busy' && r.detail === '채팅'));
  // 한 대화를 claude 둘이 열고 있을 때(작업 중 + 쉼): 파일마다 따로 보면 틱마다 쉼 ↔ 작업 중을 번갈아 끝남이 쌓였다(2026-11-29 메뉴 막대 ✓43)
  const sf2 = path.join(sesDir, '424243.json');
  fs.writeFileSync(sf2, JSON.stringify({ pid: process.pid, sessionId: 'test-ses', cwd: sysCwd, kind: 'bg', entrypoint: 'cli', status: 'idle', statusUpdatedAt: Date.now() }));
  await sleep(700);
  const ta = (await gate2.call('trayGet'))?.title;
  await sleep(700);
  const tb = (await gate2.call('trayGet'))?.title;
  check('한 대화를 둘이 열면 가장 바쁜 것 하나로(끝남이 쌓이지 않음)', ta === '1 · ✓1' && tb === '1 · ✓1', [ta, tb]);
  // 백그라운드로 보낸 창(parkedJobId)은 보낼 때의 작업 중에 멈춰 있다 → 빼고 백그라운드 세션의 상태로
  put({ status: 'busy', parkedJobId: 'job-1' });
  await sleep(700);
  t = await gate2.call('trayGet');
  check('백그라운드로 보낸 창의 멈춘 작업 중은 세지 않음', t && !t.rows.some((r) => r.st === 'busy') && t.title === '✓2', t);
  fs.rmSync(sf2);
  fs.rmSync(sf);
  await sleep(700);
  check('세션이 끝나면 줄이 빠짐(끝남은 남음)', !(await gate2.call('trayGet'))?.rows.some((r) => r.st === 'busy'));
  check('앱이 꺼져 있으면 Gate 줄 누름 = 기억(false)', (await gate2.call('go', sys.id, 'done')) === false);
  const appB = await client(sock);
  const nState = gate2.events.filter((e) => e === 'state').length;
  await appB.call('hello');
  await sleep(100);
  check('앱이 켜져도 Gate에 바로 알림(state)', gate2.events.filter((e) => e === 'state').length > nState);
  check('켜진 앱이 누른 줄을 가져감', (await appB.call('takeGo'))?.id === sys.id);
  check('가져가면 비워짐', (await appB.call('takeGo')) === null);
  appB.close();
  gate2.close();

  // 알림(웹 푸시, 6-4): 가짜 푸시 서버(이 맥 안, 시험에서만 허용)로 받아 폰처럼 풀어 본다
  {
    const crypto = require('crypto');
    const got = [];
    let gone = false;
    const ps = http.createServer((rq, rs) => { const b = []; rq.on('data', (d) => b.push(d)); rq.on('end', () => { got.push({ h: rq.headers, body: Buffer.concat(b) }); rs.writeHead(gone ? 410 : 201); rs.end(); }); }).listen(0, '127.0.0.1');
    await new Promise((r) => ps.once('listening', r));
    const ecdh = crypto.createECDH('prime256v1'), uaPub = ecdh.generateKeys(), uaAuth = crypto.randomBytes(16);
    const hk = (salt, ikm, info, n) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, n));
    const open = (body) => { // RFC 8291 받는 쪽
      try {
        const salt = body.subarray(0, 16), asPub = body.subarray(21, 21 + body[20]), ct = body.subarray(21 + body[20]);
        const ikm = hk(uaAuth, ecdh.computeSecret(asPub), Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32);
        const d = crypto.createDecipheriv('aes-128-gcm', hk(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16), hk(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12));
        d.setAuthTag(ct.subarray(ct.length - 16));
        const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
        return JSON.parse(pt.subarray(0, pt.lastIndexOf(2)).toString('utf8'));
      } catch (e) { return { err: e.message }; }
    };
    const until = async (f, ms = 4000) => { for (let i = 0; i < ms / 100 && !f(); i++) await sleep(100); return f(); };
    const H = { ...id, cookie: key }, P = { ...H, origin: `https://${host}`, 'content-type': 'application/json' };
    const ctl = await client(sock);
    await ctl.call('hello', 'gate', 'push-test');
    const mac = (active) => ctl.call('mac', { thermal: 'nominal', lid: 'open', lowPower: false, active, battery: { pct: 80, charging: false, ac: true } });
    await mac(false);
    const kk = (await req(st.doorPort, { host, path: '/garden/push/key', headers: H })).json;
    check('알림 열쇠(VAPID 공개키 65바이트), 아직 안 켬', Buffer.from(kk?.key || '', 'base64url').length === 65 && kk.on === false, kk);
    const sb = await req(st.doorPort, { host, method: 'POST', path: '/garden/push/subscribe', headers: P, body: JSON.stringify({ endpoint: `http://127.0.0.1:${ps.address().port}/p`, keys: { p256dh: uaPub.toString('base64url'), auth: uaAuth.toString('base64url') } }) });
    await until(() => got.length >= 1);
    const first = got[0] && open(got[0].body);
    check('알림 켜기 → 켰다는 알림이 바로(aes128gcm 암호화·VAPID 서명)', sb.json?.ok === true && first?.body?.includes('알림을 켰어요') && /^vapid t=[^.]+\.[^.]+\.[^,]+, k=/.test(got[0].h.authorization || '') && got[0].h['content-encoding'] === 'aes128gcm', [sb.json, first]);
    // 맥에서 시킨 일(터미널), 맥 앞에 아무도 없음: 작업 중 → 허락 기다림
    const sf2 = path.join(sesDir, '535353.json');
    const put2 = (o) => fs.writeFileSync(sf2, JSON.stringify({ pid: process.pid, sessionId: 'push-ses', cwd: sysCwd, kind: 'interactive', entrypoint: 'cli', ...o }));
    put2({ status: 'busy' });
    await sleep(700);
    put2({ status: 'waiting', waitingFor: 'permission prompt' });
    await until(() => got.length >= 2);
    const w = got[1] && open(got[1].body);
    check('맥 앞에 아무도 없을 때 맥에서 시킨 일이 허락을 기다림 → 알림(시스템 이름·상태만, 누르면 그 터미널)', !!w?.title && w.body === '허락을 기다려요' && w.url === `/#${encodeURIComponent(sys.id)}:term` && !/push-ses|cli/.test(JSON.stringify({ title: w.title, body: w.body })), w);
    // 폰이 그 시스템의 Claude 화면을 보는 중이면 안 보냄
    await req(st.doorPort, { host, method: 'POST', path: '/garden/look?sys=' + encodeURIComponent(sys.id), headers: P });
    put2({ status: 'idle' });
    await sleep(900);
    check('폰이 그 Claude 화면을 보는 중이면 알림 안 보냄', got.length === 2, got.length);
    // 맥 앞에 사람이 있으면 맥에서 시킨 일은 안 보냄(맥의 섬·말풍선이 알린다)
    const oth = st.systems.find((x) => x !== sys.id), sf3 = path.join(sesDir, '545454.json');
    const put3 = (o) => fs.writeFileSync(sf3, JSON.stringify({ pid: process.pid, sessionId: 'push-ses2', cwd: sysCwdOf(oth), kind: 'interactive', entrypoint: 'cli', ...o }));
    await mac(true);
    put3({ status: 'busy' }); await sleep(700); put3({ status: 'idle' }); await sleep(900);
    check('맥 앞에 사람이 있으면 맥에서 시킨 일은 알림 안 보냄', got.length === 2, got.length);
    await mac(false);
    put3({ status: 'busy' }); await sleep(700); put3({ status: 'idle' });
    await until(() => got.length >= 3);
    const dn = got[2] && open(got[2].body);
    check('맥 앞에 아무도 없으면 끝남 알림', dn?.body?.startsWith('끝났어요') && dn.url === `/#${encodeURIComponent(oth)}:term`, dn);
    // 정기 작업(jobs.mjs) 알림: 맥 앞에 아무도 없으면 폰(누르면 그 시스템 화면의 그 자리), 있으면 맥 앱으로
    fs.writeFileSync(path.join(jdir, 'say'), '1');
    const n0 = got.length;
    await until(() => got.length > n0);
    const jn = got[n0] && open(got[n0].body);
    check('정기 작업 알림: 맥 앞에 아무도 없으면 폰(제목·내용·그 화면 해시)', jn?.title === '새 소식' && jn.body === '새 추천 2건' && jn.url === '/#jtest:page:%23item%2F7' && jn.tag === 'job:jtest:x', jn);
    const japp = await client(sock); // 맥 앱(앞의 app은 위에서 닫았다)
    await japp.call('hello');
    await mac(true);
    await sleep(150);
    const n1 = got.length;
    await until(() => japp.data.some((m) => m.ev === 'job-note'));
    const an = japp.data.find((m) => m.ev === 'job-note');
    fs.rmSync(path.join(jdir, 'say'));
    await sleep(500);
    japp.close();
    check('정기 작업 알림: 맥 앞에 있으면 맥 앱으로, 폰에는 안 보냄', an?.d?.id === 'jtest' && an.d.name === 'J 시험' && an.d.title === '새 소식' && an.d.path === '#item/7' && got.length === n1, [an, got.length - n1]);
    const ji = (await ctl.call('jobsInfo')).find((j) => j.id === 'jtest');
    check('정기 작업: 설정 창 목록(최근 실행·성공·알림 수)', ji?.runs?.length > 2 && ji.runs.some((r) => r.result === 'ok' && r.notes === 1) && ji.off === false, ji);
    check('정기 작업이 시작·끝나면 Gate에 알림', ctl.events.includes('jobs'));
    await ctl.call('jobOff', 'jtest', true);
    const r0 = (await ctl.call('jobsInfo')).find((j) => j.id === 'jtest').runs.length;
    await sleep(800);
    const jo = (await ctl.call('jobsInfo')).find((j) => j.id === 'jtest');
    check('정기 작업 끄기: 더 돌지 않고 기억', jo.off === true && jo.runs.length === r0 && JSON.parse(fs.readFileSync(path.join(ud, 'remote', 'jobs.json'), 'utf8')).off.includes('jtest'), jo);
    await mac(false);
    // 예정 알림(alarms.json, 2026-12-25): 시각이 되면 폰은 늘, 맥 앞에 사람이 있으면 맥 앱에도
    const isoNow = (dt = 0) => { const d = new Date(Date.now() + dt), p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
    const na = got.length;
    fs.writeFileSync(path.join(jdir, 'alarms.json'), JSON.stringify({ alarms: [{ id: 'a1', at: isoNow(-1000), title: '회의 10분 전', body: '09:00 팀 회의', path: '#sched' }, { id: 'a2', at: isoNow(60 * 60e3), title: '한 시간 뒤' }] }));
    await until(() => got.length > na);
    await sleep(400);
    const al = got[na] && open(got[na].body);
    check('예정 알림: 맥 앞에 아무도 없으면 폰(제목·내용·그 화면 해시), 시각 전 것은 안 보냄', got.length - na === 1 && al?.title === '회의 10분 전' && al.body === '09:00 팀 회의' && al.url === '/#jtest:page:%23sched' && al.tag === 'alarm:jtest:a1', [got.length - na, al]);
    const aapp = await client(sock);
    await aapp.call('hello');
    await mac(true);
    await sleep(150);
    const nb = got.length;
    fs.writeFileSync(path.join(jdir, 'alarms.json'), JSON.stringify({ alarms: [{ id: 'a1', at: isoNow(-60e3), title: '회의(미룸)', path: '#sched' }] }));
    await until(() => aapp.data.some((m) => m.ev === 'job-note') && got.length > nb);
    const am = aapp.data.find((m) => m.ev === 'job-note');
    const ap = got[nb] && open(got[nb].body);
    check('예정 알림: 맥 앞에 있으면 맥 앱에도, 폰에도(사용자 결정: 폰은 늘)', am?.d?.id === 'jtest' && am.d.title === '회의(미룸)' && am.d.path === '#sched' && ap?.title === '회의(미룸)', [am, ap]);
    const ai = (await ctl.call('alarmsInfo')).find((x) => x.id === 'jtest');
    check('예정 알림: 설정 창 정보(최근 보낸 것)', ai?.recent?.length === 2 && ai.n === 0, ai);
    aapp.close();
    fs.rmSync(path.join(jdir, 'alarms.json'));
    await mac(false);
    // 받을 알림(2026-12-25): 기기마다 끈 것(wait·done·sys:<시스템>)은 그 기기로 보내지 않는다
    const pf = (await req(st.doorPort, { host, path: '/garden/push/prefs', headers: H })).json;
    check('받을 알림: 처음엔 다 받음, 알림을 보내는 시스템 목록(예정 알림이 있던 시스템)', pf?.ok && pf.on === true && pf.off.length === 0 && pf.senders.some((x) => x.id === 'jtest' && x.alarms === 0), pf);
    const pp = await req(st.doorPort, { host, method: 'POST', path: '/garden/push/prefs', headers: P, body: JSON.stringify({ off: ['done', 'sys:jtest', 'done', '무엇', 'sys:a/b', 7] }) });
    check('받을 알림: 끈 것만 저장(모르는 것·겹친 것은 뺌)', JSON.stringify(pp.json?.off) === '["done","sys:jtest"]', pp.json);
    const nc = got.length;
    fs.writeFileSync(path.join(jdir, 'alarms.json'), JSON.stringify({ alarms: [{ id: 'a3', at: isoNow(-1000), title: '끈 시스템' }] }));
    for (let i = 0; i < 40 && (await ctl.call('alarmsInfo')).find((x) => x.id === 'jtest')?.recent?.[0]?.title !== '끈 시스템'; i++) await sleep(100); // 보낼 차례가 지나갈 때까지
    await sleep(300);
    check('받을 알림: 그 시스템을 끈 폰에는 예정 알림을 보내지 않음', got.length === nc, got.length - nc);
    fs.rmSync(path.join(jdir, 'alarms.json'));
    put3({ status: 'busy' }); await sleep(700); put3({ status: 'idle' }); await sleep(900);
    check('받을 알림: 끝남을 끈 폰에는 끝남 알림 안 보냄', got.length === nc, got.length - nc);
    put3({ status: 'busy' }); await sleep(700); put3({ status: 'waiting', waitingFor: 'permission prompt' });
    await until(() => got.length > nc);
    check('받을 알림: 기다림은 그대로 받음', open(got[nc].body)?.body === '허락을 기다려요', got[nc] && open(got[nc].body));
    put3({ status: 'idle' }); await sleep(900);
    await req(st.doorPort, { host, method: 'POST', path: '/garden/push/prefs', headers: P, body: JSON.stringify({ off: [] }) });
    // 구독이 없어짐(폰에서 알림 끔·앱 지움: 푸시 서버가 410) → 정리
    gone = true;
    put3({ status: 'busy' }); await sleep(700); put3({ status: 'idle' });
    await until(() => got.length >= 4);
    await sleep(300);
    check('푸시 서버가 410이면 그 구독을 지움', (await req(st.doorPort, { host, path: '/garden/push/key', headers: H })).json?.on === false);
    fs.rmSync(sf2, { force: true }); fs.rmSync(sf3, { force: true });
    ctl.close();
    ps.close();
  }

  // 문 끝내기(로그아웃·다시 켜기 때의 SIGTERM): 문이 켠 서버를 끄고 소켓을 지운다. 폰 입구 설정은 남긴다(다시 켜지면 이어서)
  const exited = new Promise((r) => agent.once('exit', (code) => r(code)));
  agent.kill('SIGTERM');
  const code = await Promise.race([exited, sleep(8000).then(() => 'timeout')]);
  check('문 끝내기 → 0으로 끝남', code === 0, code);
  check('제어 소켓 지움', !fs.existsSync(sock));
  await sleep(300);
  check('문이 켠 서버도 꺼짐', !(await listening(sys.port)));
  check('끝내도 폰 입구 설정은 남김(enabled=true)', JSON.parse(fs.readFileSync(path.join(ud, 'remote', 'config.json'), 'utf8')).enabled === true);
  check('실제 settings.json은 건드리지 않음', fs.statSync(SETTINGS).mtimeMs === settingsBefore);

  app.close();
  fs.rmSync(ud, { recursive: true, force: true });
  console.log(`\n통과 ${passed} · 실패 ${fails.length}`);
  if (fails.length) console.log('문 로그:\n' + out.slice(-800));
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
