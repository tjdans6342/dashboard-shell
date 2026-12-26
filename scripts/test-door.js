// Garden 문(src/remote/door.js) 자동 시험: node scripts/test-door.js
// 가짜 시스템 서버 두 개를 띄우고 docs/remote-access.md '만들고 나서 확인할 것' 중 맥 안에서 되는 것을 두드린다.
// 실제 Tailscale·Garden 없이 돈다(시계도 가짜라 30일 만료를 바로 시험한다).
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDoor } = require('../src/remote/door');
const { createShares, refsOf } = require('../src/remote/share');

const fp = require('./lib/fake-passkey');
const HOST = 'garden-mac.example.ts.net';
const ME = 'me@example.com';
let clock = Date.now();
const fails = [];
let passed = 0;
function check(name, ok, info) {
  if (ok) passed++;
  else { fails.push(name); console.log(`✗ ${name}${info !== undefined ? '  ← ' + JSON.stringify(info).slice(0, 300) : ''}`); }
}

// 틀 서버처럼: 주소가 이 맥이 아니면 403, 다른 출처의 저장은 403
function fakeSystem() {
  const seen = [];
  const srv = http.createServer((q, r) => {
    seen.push({ method: q.method, url: q.url, headers: q.headers });
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(q.headers.host || '')) { r.writeHead(403); return r.end('이 맥에서만'); }
    if (q.headers.origin && !['GET', 'HEAD'].includes(q.method)) {
      let h = null;
      try { h = new URL(q.headers.origin).host; } catch {}
      if (h !== q.headers.host) { r.writeHead(403); return r.end('다른 사이트'); }
    }
    const port = srv.address().port;
    if (q.url === '/redirect') { r.writeHead(302, { Location: `http://localhost:${port}/next?a=1` }); return r.end(); }
    if (q.url === '/page') { const b = Buffer.from('<html><body><p>대시보드</p></body></html>'); r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': b.length }); return r.end(b); }
    if (q.url === '/setcookie') { r.writeHead(200, { 'Set-Cookie': ['garden_key=evil; Path=/', 'other=1; Path=/'] }); return r.end('ok'); }
    if (q.url === '/sse') {
      r.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      let i = 0;
      const t = setInterval(() => { r.write(`data: ${i++}\n\n`); if (i > 3) { clearInterval(t); r.end(); } }, 150);
      return;
    }
    let body = '';
    q.on('data', (d) => { body += d; });
    const wait = q.url === '/api/slow' ? 400 : 0; // 오래 걸리는 요청(Life Compass 자동 동기화처럼)
    q.on('end', () => setTimeout(() => { r.writeHead(200, { 'Content-Type': 'application/json' }); r.end(JSON.stringify({ port, url: q.url, body })); }, wait));
  });
  return new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok({ srv, seen, port: srv.address().port })));
}

function send(doorPort, { host = HOST, port = null, method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: doorPort, method, path: p, headers: { host: port ? `${host}:${port}` : host, ...headers } }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: data, json: j });
      });
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'garden-door-test-'));
  const A = await fakeSystem(), B = await fakeSystem();
  const SYS = [{ id: 'a', name: 'Alpha', port: 47001 }, { id: 'b', name: 'Beta', port: 47002 }];
  const macPorts = { a: A.port, b: B.port };
  const events = [];
  let MAC = { mac: null, guard: null }, ENSURE_GUARD = null, ENSURE_OFF = null; // 5-2 맥 상태·열 안전장치
  const HOME_INFO = { sections: [{ name: '그룹', ids: ['b', 'a'] }], icons: { a: { emoji: '💰' }, b: { url: 'javascript:alert(1)' } }, on: { a: true, b: false }, app: true, claude: [{ st: 'busy', id: 'a', name: 'Alpha', since: 1 }, { st: 'wait', id: 'zzz', name: '숨김' }] }; // 3단계 폰 화면
  let STOPPED = null, HOLD = null; // 한 시스템은 한 곳에서만: 가짜 '잡은 곳'
  let TERM_HOLD = null; // 폰 터미널: 가짜 '이어 쓰는 기기'
  let CHAT_CALLS = [];
  const FAKE_CHAT = { list: async () => ({ convs: [], term: null, hasTerm: false }), history: () => [], open: async () => ({ procs: [], events: [], off() {} }), send: async (sys, sid, text, dev, perm) => (CHAT_CALLS.push(['send', sys, text, dev.id, perm]), { ok: true, hk: 'h1' }), reply: async (sys, hk, rq, allow, answers, message, dev, opener) => (CHAT_CALLS.push(['reply', hk, dev.id, opener]), { ok: true, tool: 'Bash' }), stop: async (sys, hk, dev, opener) => (CHAT_CALLS.push(['stop', hk, dev.id, opener]), { ok: true }), procOf: (sys, hk) => (hk === 'mine' ? { dev: door.devices.list()[0].id } : hk === 'mac' ? { dev: null } : hk === 'pcown' ? { dev: 'guest' } : null), fromTerm: async () => ({ ok: true, sid: 'x' }), toTerm: async () => ({ ok: true }) };
  const FAKE_TERMS = { list: async () => [], open: async () => null, write: async () => ({ ok: true }), take: async () => ({ ok: true }), start: async () => ({ ok: true, started: true }), holder: () => TERM_HOLD };
  // 파일 보기: 임시 폴더에 가짜 시스템 폴더(한글·#·공백 경로, 숨김 파일, 폴더 밖을 가리키는 링크)
  const FROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'garden-files-test-'));
  const rootA = path.join(FROOT, '알파 #시스템'), rootB = path.join(FROOT, 'beta');
  const put = (f, d) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, d); };
  put(path.join(rootA, 'docs', 'briefs', '안.html'), '<!doctype html><link rel="stylesheet" href="../../.garden/brief.css"><h1>브리프</h1>');
  put(path.join(rootA, '.garden', 'brief.css'), 'body{color:red}');
  put(path.join(rootA, '.env'), 'KEY=secret');
  put(path.join(rootA, '.private', 'x.txt'), 'secret');
  put(path.join(rootA, 'notes.md'), '# 제목\n\n본문 <b>굵게</b>');
  put(path.join(rootA, 'data.json'), '{"a":1}');
  put(path.join(rootA, 'blob.bin'), Buffer.from([1, 0, 2, 0, 3]));
  put(path.join(rootA, 'code.py'), 'print(1)\n');
  put(path.join(FROOT, 'outside.txt'), 'secret');
  put(path.join(rootB, 'b.html'), '<p>beta</p>');
  fs.symlinkSync(path.join(FROOT, 'outside.txt'), path.join(rootA, 'link-out'));
  fs.symlinkSync(FROOT, path.join(rootA, 'dir-out'));
  // 공유 링크: 고른 파일이 부르는 것만(그림·CSS·스크립트·데이터, CSS가 부르는 CSS), 다른 페이지로 가는 링크·숨김·폴더 밖은 빼야 한다
  put(path.join(rootA, 'share', 'page.html'), `<!doctype html><html><head><meta charset="utf-8"><title>공유</title>
<link rel="stylesheet" href="style.css?v=2"><link rel="canonical" href="other.html"><link rel="icon" href="img/f.png">
<link rel="stylesheet" href="../.garden/brief.css"><script src="app.js"></script><script src="https://cdn.example/x.js"></script></head><body>
<a href="other.html">다른 페이지</a><img src="img/a.png" srcset="img/b.png 2x, img/a.png 1x"><div style="background:url('img/c.png')"></div>
<img src="../../outside.txt"><img src="../.env"><img src="data:image/png;base64,AAAA"><img src="/abs.png"><img src="#x">
<script>localStorage.setItem('k', '1'); fetch('data/d.json'); const nav = 'other.html';</script></body></html>`);
  put(path.join(rootA, 'share', 'style.css'), '@import "more.css"; body{background:url(img/d.png)}');
  put(path.join(rootA, 'share', 'more.css'), 'p{color:blue}');
  put(path.join(rootA, 'share', 'app.js'), "const pic = './img/e.png'; const page = 'other.html';");
  put(path.join(rootA, 'share', 'other.html'), '<p>다른 페이지(공유 안 함)</p>');
  put(path.join(rootA, 'share', 'secret.txt'), '공유 안 한 파일');
  put(path.join(rootA, 'share', 'data', 'd.json'), '{"n":1}');
  put(path.join(rootA, 'share', '노트.md'), '# 공유 노트\n\n![그림](img/a.png)');
  for (const x of 'abcdef') put(path.join(rootA, 'share', 'img', x + '.png'), 'PNG' + x);
  const FILES = [{ id: 'a', name: 'Alpha', port: 47401, root: rootA }, { id: 'b', name: 'Beta', port: 47402, root: rootB }];
  const SHARES = createShares({ dataDir, systems: () => FILES, now: () => clock });
  let PUSH_ON = null;
  const GUEST_EV = []; // PC 접속: 문이 밖(agent)에 알린 것
  const door = createDoor({ shares: SHARES, onGuest: (ev, info) => GUEST_EV.push([ev, info]), dataDir, files: () => FILES, terms: FAKE_TERMS, chat: FAKE_CHAT, pushKey: () => 'BPUBKEY', onPushOn: (t) => { PUSH_ON = t; }, host: () => HOST, systems: () => SYS, holderOf: (id) => (HOLD && HOLD.id === id ? HOLD : null), claim: (id, devId, name, force) => { if (HOLD && HOLD.id === id && HOLD.who !== 'ext:' + devId && HOLD.viewing && !force) return { ok: false, ask: `${HOLD.name}에서 보고 있어요`, by: HOLD.name }; const changed = !!HOLD && HOLD.id === id && HOLD.who !== 'ext:' + devId; HOLD = { id, who: 'ext:' + devId, name }; return { ok: true, changed }; }, stop: async (id, confirm) => { if (id === 'b' && !confirm) return { ok: false, ask: ['맥에서 보고 있어요'] }; STOPPED = id; return { ok: true }; }, ensure: async (id) => (ENSURE_GUARD ? { guard: ENSURE_GUARD } : ENSURE_OFF ? { off: ENSURE_OFF } : macPorts[id] || null), macState: () => MAC, homeInfo: () => HOME_INFO, phonePage: path.join(__dirname, '..', 'src', 'remote', 'phone.html'), now: () => clock, onChange: (w, d) => events.push([w, d]), touchIcon: path.join(__dirname, '..', 'src', 'remote', 'touch-icon.png') });
  const dp = await door.listen(0);
  const id = { 'tailscale-user-login': ME, 'x-forwarded-for': '100.70.0.1' };
  const self = (port) => `https://${HOST}${port ? ':' + port : ''}`;

  // ① 주소 ② 계정
  check('다른 주소(Host) → 421', (await send(dp, { host: 'evil.example' , headers: id })).status === 421);
  check('맥 안에서 직접(localhost Host) → 421', (await send(dp, { host: 'localhost', port: dp, headers: id })).status === 421);
  check('계정 표시 없음 → 403', (await send(dp, {})).status === 403);
  check('없는 포트 → 404', (await send(dp, { port: 47999, headers: id })).status === 404);

  // 등록 전
  const home0 = await send(dp, { headers: { ...id, 'sec-fetch-dest': 'document' } });
  check('등록 전 첫 화면 = 등록 화면', home0.status === 200 && home0.body.includes('Garden 연결') && home0.body.includes('/garden/pair/open'), home0.status);
  check('연결하면 첫 화면으로 가며 Face ID 잠그기를 권함(/?lock=1)', home0.body.includes("location.replace('/?lock=1')"));
  check("'새 기기 연결' 전에는 열림 = false", (await send(dp, { path: '/garden/pair/open', headers: id })).json?.open === false);
  check('문 화면은 다른 사이트 틀에 못 넣음(frame-ancestors)', /frame-ancestors 'none'/.test(home0.headers['content-security-policy'] || ''));
  check('등록 전 시스템 → 401', (await send(dp, { port: 47001, headers: id })).status === 401);
  const stale = await send(dp, { path: '/set', headers: { ...id, 'sec-fetch-dest': 'document' } });
  check('모르는 주소로 화면을 열면 첫 화면으로(302 /)', stale.status === 302 && stale.headers.location === '/', [stale.status, stale.headers.location]);
  check('모르는 주소의 API 요청은 404', (await send(dp, { path: '/nope', headers: id })).status === 404);
  const ic = await send(dp, { path: '/apple-touch-icon-precomposed.png', headers: id });
  check('홈 화면 아이콘(열쇠 없이도)', ic.status === 200 && ic.headers['content-type'] === 'image/png', [ic.status, ic.headers['content-type']]);
  check('등록 화면에 홈 화면 앱 설정(제목 Garden·아이콘)', /apple-mobile-web-app-title" content="Garden"/.test(home0.body) && /apple-touch-icon/.test(home0.body));
  // 기기 등록(2026-11-24 사용자 결정): 맥에 숫자 6자리, 폰의 Garden에서 그 숫자를 넣으면 연결. 맥에서 '허락'을 누르지 않는다
  const ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1';
  const pin = (code, h = {}) => send(dp, { method: 'POST', path: '/garden/pair', headers: { ...id, origin: self(), 'content-type': 'application/json', 'user-agent': ua, ...h }, body: JSON.stringify({ code }) });
  check("'새 기기 연결'을 안 눌렀으면 숫자를 넣어도 → 403", (await pin('123456')).status === 403);
  door.pairing.open();
  const pinfo = door.pairing.info();
  check("'새 기기 연결'을 누르면 맥에 숫자 6자리", /^\d{6}$/.test(pinfo?.code || '') && pinfo.left === 5, pinfo);
  check('열림 = true(폰에 입력칸)', (await send(dp, { path: '/garden/pair/open', headers: id })).json?.open === true);
  check('맥 화면에 알림(onChange pairs)', events.some(([w, d]) => w === 'pairs' && d?.code === pinfo.code));
  check('등록 화면에 숫자 입력칸', home0.body.includes("inputmode='numeric'") && !home0.body.includes('허락을 눌러'));
  check('숫자 넣기에 Origin 없음 → 403', (await send(dp, { method: 'POST', path: '/garden/pair', headers: { ...id, 'content-type': 'application/json' }, body: JSON.stringify({ code: pinfo.code }) })).status === 403);
  check('숫자 넣기를 시스템 화면(다른 포트)에서 → 403', (await pin(pinfo.code, { origin: self(47001) })).status === 403);
  const wrongPin = pinfo.code === '000000' ? '000001' : '000000';
  const w1 = await pin(wrongPin);
  check('틀린 숫자 → 400, 남은 횟수, 열쇠 없음', w1.status === 400 && w1.json?.left === 4 && !w1.headers['set-cookie'], w1.json);
  check('맥에 틀린 시도가 보임', door.pairing.info()?.wrong === 1);
  const okp = await pin(pinfo.code);
  const setc = [].concat(okp.headers['set-cookie'] || [])[0] || '';
  check('맞는 숫자 → 열쇠 쿠키(HttpOnly·Secure·SameSite=Strict)', okp.status === 200 && okp.json?.ok === true && /^garden_key=[\w-]{40,};/.test(setc) && /HttpOnly/.test(setc) && /Secure/.test(setc) && /SameSite=Strict/.test(setc), [okp.status, setc]);
  check('기기 생김(이름은 브라우저로)', door.devices.list().length === 1 && door.devices.list()[0].name === 'iPhone · Safari', door.devices.list());
  check('하나 연결하면 연결 받기를 닫음', door.pairing.until() === 0 && door.pairing.info() === null && (await send(dp, { path: '/garden/pair/open', headers: id })).json?.open === false);
  check('맥에 연결 알림(onChange paired)', events.some(([w, d]) => w === 'paired' && d?.name === 'iPhone · Safari'));
  check('같은 숫자를 또 넣어도 → 403(이미 닫힘)', (await pin(pinfo.code)).status === 403);
  const key = setc.split(';')[0].split('=')[1];
  const state = fs.readFileSync(path.join(dataDir, 'door.json'), 'utf8');
  check('맥에는 열쇠가 아니라 해시만 저장', !state.includes(key) && /"hash": "[0-9a-f]{64}"/.test(state));
  check('저장 파일은 나만 읽기(600)', (fs.statSync(path.join(dataDir, 'door.json')).mode & 0o777) === 0o600);
  check('처음 연결한 계정을 기억', door.account() === ME);
  const kc = { ...id, cookie: `other=1; garden_key=${key}` };

  // ② 다른 계정
  check('다른 Tailscale 계정 → 403', (await send(dp, { port: 47001, headers: { ...kc, 'tailscale-user-login': 'other@example.com' } })).status === 403);

  // 첫 화면·넘기기
  const home = await send(dp, { headers: { ...kc, 'sec-fetch-dest': 'document' } });
  check('등록 뒤 첫 화면 = 폰 화면', home.status === 200 && home.body.includes('id="home"'));
  check('연결 직후 주소(/?lock=1)도 폰 화면', (await send(dp, { path: '/?lock=1', headers: { ...kc, 'sec-fetch-dest': 'document' } })).body?.includes('id="home"'));
  check('폰 화면은 내 시스템 포트만 틀로 띄울 수 있음(CSP frame-src)', String(home.headers['content-security-policy']).includes(`frame-src https://${HOST}:*;`) && /frame-ancestors 'none'/.test(home.headers['content-security-policy']), home.headers['content-security-policy']);
  check('폰 화면은 채팅 사진을 blob:으로 읽을 수 있음(CSP img-src·connect-src)', /img-src 'self' data: blob:/.test(home.headers['content-security-policy']) && /connect-src 'self' blob: data:/.test(home.headers['content-security-policy']), home.headers['content-security-policy']);
  if (process.env.SHOW_CSP) console.log('CSP:', home.headers['content-security-policy']);
  const hd = await send(dp, { path: '/garden/home', headers: kc });
  check('/garden/home: 독 순서·그룹, 폰 주소', hd.status === 200 && JSON.stringify(hd.json?.sections) === '[{"name":"그룹","ids":["b","a"]}]' && hd.json?.systems?.a?.url === self(47001) + '/', hd.json);
  check('/garden/home: 아이콘은 그림(data:)·글자만', hd.json?.systems?.a?.icon?.emoji === '💰' && hd.json?.systems?.b?.icon === null);
  // Claude 현황은 숨긴 시스템만 뺀다(터미널은 서버형이 아닌 시스템에도 있다, 6-2a). 폰 시스템 목록에 없는 것은 이름·아이콘을 others로
  check('/garden/home: 켜짐·Claude 현황(서버형이 아닌 시스템도)', hd.json?.systems?.a?.on === true && hd.json?.claude?.length === 2 && hd.json?.claude[0].id === 'a' && hd.json?.others?.zzz?.name === '숨김' && hd.json?.device === 'iPhone · Safari', hd.json);
  check('/garden/home: 등록 안 된 기기 → 403', (await send(dp, { path: '/garden/home', headers: id })).status === 403);
  check('보는 중 신호 전에는 안 씀', !door.inUse('b', 60e3));
  check('보는 중 신호(폰 화면에서) → 아직 잡고 있음', (await send(dp, { method: 'POST', path: '/garden/seen?sys=b', headers: { ...kc, origin: self() } })).json?.held === true && door.inUse('b', 60e3));
  check('보는 중 신호: 다른 화면에서 → 403', (await send(dp, { method: 'POST', path: '/garden/seen?sys=a', headers: { ...kc, origin: self(47001) } })).status === 403);
  const so = await send(dp, { method: 'POST', path: '/garden/stop?sys=a', headers: { ...kc, origin: self() } });
  check('폰에서 끄기 → 문이 끄고 "보는 중"도 지움', so.json?.ok === true && STOPPED === 'a' && !door.inUse('a', 60e3), so.json);
  check('폰에서 끄기: 맥에서 보고 있으면 먼저 물음', (await send(dp, { method: 'POST', path: '/garden/stop?sys=b', headers: { ...kc, origin: self() } })).json?.ask?.[0]?.includes('맥에서') && STOPPED === 'a');
  check('폰에서 끄기: 확인(confirm=1)하면 끔', (await send(dp, { method: 'POST', path: '/garden/stop?sys=b&confirm=1', headers: { ...kc, origin: self() } })).json?.ok === true && STOPPED === 'b');
  STOPPED = null;
  check('폰에서 끄기: 다른 화면에서 → 403, 안 끔', (await send(dp, { method: 'POST', path: '/garden/stop?sys=a', headers: { ...kc, origin: self(47001) } })).status === 403 && STOPPED === null);
  check('보는 중 신호: 등록 안 된 기기 → 403', (await send(dp, { method: 'POST', path: '/garden/seen?sys=a', headers: { ...id, origin: self() } })).status === 403);
  const mf = await send(dp, { path: '/manifest.webmanifest', headers: id });
  check('홈 화면 앱 정보(manifest)는 열쇠 없이(Tailscale 계정은 그대로 봄)', mf.status === 200 && JSON.parse(mf.body).display === 'standalone' && /manifest\+json/.test(mf.headers['content-type']));
  const g = await send(dp, { port: 47001, path: '/api/x', headers: { ...kc, 'x-forwarded-host': 'x' } });
  check('시스템으로 넘김(GET)', g.status === 200 && g.json?.port === A.port, g);
  const h = A.seen.at(-1).headers;
  check('넘길 때 Host = localhost:맥 포트', h.host === `localhost:${A.port}`, h.host);
  check('열쇠 쿠키는 시스템에 안 넘김(다른 쿠키는 그대로)', h.cookie === 'other=1', h.cookie);
  check('Tailscale·X-Forwarded 헤더는 안 넘김', !Object.keys(h).some((k) => k.startsWith('tailscale-') || k.startsWith('x-forwarded-')), Object.keys(h));
  check('시스템 화면은 Garden 폰 화면의 틀 안에서만(frame-ancestors)', [].concat(g.headers['content-security-policy']).join(',').includes(`frame-ancestors 'self' https://${HOST}`), g.headers['content-security-policy']);

  // 맥 상태·열 안전장치(5-2)
  check('맥 상태를 모르면 폰 화면 데이터에 없음', (await send(dp, { path: '/garden/home', headers: kc })).json?.mac === null);
  MAC = { mac: { lid: 'closed', thermal: 'serious', lowPower: false, battery: { pct: 54, charging: false, ac: false } }, guard: { level: 'hold', why: '맥이 뜨거워요' } };
  const home2 = (await send(dp, { path: '/garden/home', headers: kc })).json;
  check('폰 화면 데이터에 맥 상태·안전장치', home2?.mac?.lid === 'closed' && home2?.mac?.battery?.pct === 54 && home2?.guard?.why === '맥이 뜨거워요', home2);
  const stt = await send(dp, { path: '/garden/status', headers: kc });
  check('/garden/status: 등록한 기기는 맥 상태', stt.status === 200 && stt.json?.mac?.battery?.pct === 54 && stt.json?.guard?.level === 'hold', stt.json);
  check('/garden/status: 등록 안 된 기기 → 403', (await send(dp, { path: '/garden/status', headers: id })).status === 403);
  ENSURE_GUARD = { level: 'stop', why: '맥이 아주 뜨거워요' };
  const gd = await send(dp, { port: 47001, path: '/', headers: { ...kc, 'sec-fetch-dest': 'document' } });
  check('안전장치가 막으면 → 503 안내 화면', gd.status === 503 && gd.body.includes('맥이 아주 뜨거워요. 식을 때까지'), gd.status);
  check('안전장치가 막으면 시스템에 안 넘김', A.seen.at(-1).headers === h);
  ENSURE_GUARD = null; MAC = { mac: null, guard: null };
  // 폰(등록 기기)의 시스템 화면은 그대로 넘긴다: 위 바를 고정해(2026-12-26) 스크롤 알림 코드를 끼우지 않는다. 압축도 시스템이 정한 대로
  const pg = await send(dp, { port: 47001, path: '/page', headers: { ...kc, 'sec-fetch-dest': 'iframe', 'accept-encoding': 'gzip' } });
  check('폰 시스템 화면(HTML)은 고치지 않고 넘김(끼우는 코드 없음·압축 요청 그대로)', pg.status === 200 && pg.body.includes('대시보드') && !pg.body.includes('garden:') && A.seen.at(-1).headers['accept-encoding'] === 'gzip', [pg.status, pg.body.slice(-120), A.seen.at(-1).headers['accept-encoding']]);
  const pj = await send(dp, { port: 47001, path: '/api/x', headers: kc });
  check('페이지가 아닌 요청(JSON)에도 끼우지 않음', pj.status === 200 && !pj.body.includes('garden:'), pj.body.slice(0, 80));
  // 한 시스템은 한 곳에서만
  HOLD = { id: 'a', who: 'mac', name: '맥', viewing: true };
  const hb = await send(dp, { port: 47001, path: '/api/ping', headers: kc });
  check('맥이 잡은 시스템: 남은 화면의 신호·저장 → 409(넘어갔어요)', hb.status === 409 && hb.json?.error?.includes('맥(으)로 넘어갔어요'), hb.json);
  const hn = await send(dp, { port: 47001, path: '/', headers: { ...kc, 'sec-fetch-dest': 'document' } });
  check('맥이 보고 있을 때 화면 열기 → 409(첫 화면에서 여기서 열기)', hn.status === 409 && hn.body.includes('맥에서 보고 있어요'), hn.status);
  const sn = await send(dp, { method: 'POST', path: '/garden/seen?sys=a', headers: { ...kc, origin: self() } });
  check('보는 중 신호: 맥으로 넘어갔으면 held=false', sn.json?.held === false && sn.json?.by === '맥', sn.json);
  const cl = await send(dp, { method: 'POST', path: '/garden/claim?sys=a', headers: { ...kc, origin: self() } });
  check('여기서 열기 전: 맥이 보고 있으면 물음', cl.json?.ok === false && cl.json?.ask === '맥에서 보고 있어요', cl.json);
  const cf = await send(dp, { method: 'POST', path: '/garden/claim?sys=a&force=1', headers: { ...kc, origin: self() } });
  check('여기서 열기 → 넘겨받고 새로 읽기(changed)', cf.json?.ok === true && cf.json?.changed === true && HOLD.who.startsWith('ext:'), cf.json);
  check('넘겨받은 뒤에는 그대로 열림', (await send(dp, { port: 47001, path: '/api/x', headers: kc })).status === 200);
  clock += 6 * 60e3; // 한참 '넘어갔어요' 화면에 있다가
  await send(dp, { method: 'POST', path: '/garden/claim?sys=a&force=1', headers: { ...kc, origin: self() } });
  check('여기서 열기를 누른 순간부터 보는 중(맥이 묻지 않고 되가져가지 않게)', door.inUse('a', 5 * 60e3));
  check('폰 첫 화면 데이터: 이 기기가 잡음 = me', (await send(dp, { path: '/garden/home', headers: kc })).json?.systems?.a?.held === 'me');
  HOLD = { id: 'a', who: 'mac', name: '맥', viewing: false };
  check('폰 첫 화면 데이터: 맥이 잡음 = mac', (await send(dp, { path: '/garden/home', headers: kc })).json?.systems?.a?.held === 'mac');
  check('맥이 안 보고 있으면 화면 열기로 저절로 넘겨받음', (await send(dp, { port: 47001, path: '/', headers: { ...kc, 'sec-fetch-dest': 'document' } })).status === 200 && HOLD.who.startsWith('ext:'));
  HOLD = null;
  ENSURE_OFF = '맥';
  const off = await send(dp, { port: 47001, path: '/api/ping', headers: kc });
  check('직접 끈 서버는 화면의 신호로 안 켬 → 503 이유', off.status === 503 && off.json?.error?.includes('맥에서 껐어요'), off.json);
  ENSURE_OFF = null;

  // ④ 출처·칸막이
  const before = A.seen.length;
  const p1 = await send(dp, { port: 47001, method: 'POST', path: '/api/save', headers: { ...kc, origin: self(47001), 'content-type': 'application/json' }, body: '{"v":1}' });
  check('같은 시스템 화면에서 저장 → 넘김, 시스템의 출처 검사도 통과', p1.status === 200 && p1.json?.body === '{"v":1}', p1);
  check('넘길 때 Origin = http://localhost:맥 포트', A.seen.at(-1).headers.origin === `http://localhost:${A.port}`);
  check('다른 시스템 화면(47002)에서 47001로 저장 → 403', (await send(dp, { port: 47001, method: 'POST', path: '/api/save', headers: { ...kc, origin: self(47002) } })).status === 403);
  check('첫 화면(443)에서 시스템으로 저장 → 403', (await send(dp, { port: 47001, method: 'POST', path: '/api/save', headers: { ...kc, origin: self() } })).status === 403);
  check('다른 사이트에서 저장 → 403', (await send(dp, { port: 47001, method: 'POST', path: '/api/save', headers: { ...kc, origin: 'https://evil.example' } })).status === 403);
  check('Origin 없는 저장 → 403', (await send(dp, { port: 47001, method: 'DELETE', path: '/api/save', headers: kc })).status === 403);
  check('사전 요청(OPTIONS) → 403', (await send(dp, { port: 47001, method: 'OPTIONS', path: '/api/save', headers: { ...kc, origin: self(47002) } })).status === 403);
  check('거절된 저장은 시스템에 닿지 않음', A.seen.length === before + 1, A.seen.length - before);

  // 답을 기다리다 폰이 떠남(틀이 닫힘) ↔ 서버에 정말 못 닿음(2026-11-28)
  await new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: dp, method: 'POST', path: '/api/slow', headers: { host: `${HOST}:47001`, ...kc, origin: self(47001), 'content-type': 'application/json' } }, () => {});
    r.on('error', () => {});
    r.end('{"mode":"full"}');
    setTimeout(() => { r.destroy(); setTimeout(resolve, 150); }, 150);
  });
  check('떠난 요청도 시스템에는 닿음', A.seen.at(-1).url === '/api/slow');
  const deadPort = await new Promise((ok) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
  const livePort = macPorts.a;
  macPorts.a = deadPort;
  const dead = await send(dp, { port: 47001, path: '/api/x', headers: kc });
  macPorts.a = livePort;
  check('서버가 정말 안 받으면 → 502', dead.status === 502 && dead.json?.error?.includes('Alpha 서버에 닿지 못했어요'), dead);

  // 넘긴 응답 다듬기
  const rd = await send(dp, { port: 47001, path: '/redirect', headers: kc });
  check('이동(Location)을 폰 주소로 바꿈', rd.status === 302 && rd.headers.location === `${self(47001)}/next?a=1`, rd.headers.location);
  const sc = await send(dp, { port: 47001, path: '/setcookie', headers: kc });
  const scs = [].concat(sc.headers['set-cookie'] || []);
  check('시스템이 열쇠 이름의 쿠키를 심지 못함', scs.length === 1 && scs[0].startsWith('other='), scs);

  // 실시간 흘려보내기(SSE)
  const sse = await new Promise((resolve) => {
    const t0 = Date.now(), times = [];
    http.get({ host: '127.0.0.1', port: dp, path: '/sse', headers: { host: `${HOST}:47001`, ...kc } }, (res) => {
      res.on('data', () => times.push(Date.now() - t0));
      res.on('end', () => resolve({ times, total: Date.now() - t0 }));
    });
  });
  check('SSE를 모으지 않고 바로 넘김', sse.times.length >= 3 && sse.times[0] < sse.total - 300, sse);

  // 키·기기
  check('틀린 열쇠 → 401', (await send(dp, { port: 47001, headers: { ...id, cookie: 'garden_key=nope' } })).status === 401);
  door.hidden.set('b', true);
  check('숨긴 시스템은 폰 첫 화면 데이터에서도 빠짐', !JSON.stringify((await send(dp, { path: '/garden/home', headers: kc })).json).includes('Beta'));
  check('폰에서 숨긴 시스템 → 404', (await send(dp, { port: 47002, headers: kc })).status === 404);
  check('숨긴 시스템은 첫 화면 목록에서 빠짐', !(await send(dp, { headers: kc })).body.includes('Beta'));
  door.hidden.set('b', false);
  check('숨기기를 풀면 다시 열림', (await send(dp, { port: 47002, headers: kc })).status === 200);

  // 폰의 파일 보기(2026-12-15): 경로 → 그 시스템 파일 입구 주소, 시스템 폴더 안 파일만, 숨김·폴더 밖·링크로 빠져나가기는 거절
  {
    const furl = (sys, p, h = kc) => send(dp, { path: `/garden/file/url?sys=${encodeURIComponent(sys)}&p=${encodeURIComponent(p)}`, headers: h });
    const fget = (port, p, h = {}) => send(dp, { port, path: p, headers: { ...kc, ...h } });
    const u1 = await furl('a', 'docs/briefs/안.html');
    check('파일 주소: 시스템마다 파일 입구 + 폴더 기준 경로', u1.json?.ok && u1.json.url === `${self(47401)}/docs/briefs/%EC%95%88.html` && u1.json.name === '안.html' && u1.json.dir === path.join('docs', 'briefs'), u1.json);
    check('파일 주소: 끝의 :줄 번호는 떼고 #은 남김', (await furl('a', 'docs/briefs/안.html:12#s1')).json?.url === `${self(47401)}/docs/briefs/%EC%95%88.html#s1`);
    check('파일 주소: 시스템 폴더 안 절대 경로·file:// 주소', (await furl('a', path.join(rootA, 'notes.md'))).json?.url === `${self(47401)}/notes.md` && (await furl('a', require('url').pathToFileURL(path.join(rootA, 'data.json')).href)).json?.url === `${self(47401)}/data.json`);
    check('파일 주소: 폴더 이름의 #(# JSM처럼)은 경로로, 없는 파일 뒤 #은 페이지 안 위치로', (await furl('a', path.join(rootA, 'docs/briefs/안.html'))).json?.url === `${self(47401)}/docs/briefs/%EC%95%88.html` && (await furl('a', path.join(rootA, 'notes.md#끝'))).json?.url === `${self(47401)}/notes.md#끝`);
    check('파일 주소: 브리프 모양(.garden)은 줌', (await furl('a', '.garden/brief.css')).json?.ok === true);
    const why = async (p) => (await furl('a', p)).json;
    check('파일 주소: ../로 폴더 밖 → 거절', /밖/.test((await why('../outside.txt'))?.why), await why('../outside.txt'));
    check('파일 주소: 폴더 밖 절대 경로 → 거절', /밖/.test((await why(path.join(FROOT, 'outside.txt')))?.why));
    check('파일 주소: 폴더 밖을 가리키는 링크 → 거절', /밖/.test((await why('link-out'))?.why) && /밖/.test((await why('dir-out/outside.txt'))?.why));
    check('파일 주소: 숨김 파일(.env 등) → 거절', /숨김/.test((await why('.env'))?.why) && /숨김/.test((await why('.private/x.txt'))?.why));
    check('파일 주소: 폴더·없는 파일·다른 주소 → 거절', /폴더/.test((await why('docs'))?.why) && /찾지/.test((await why('없음.html'))?.why) && (await why('javascript:alert(1)'))?.ok === false);
    check('파일 주소: 등록 안 한 기기 → 403', (await furl('a', 'notes.md', id)).status === 403);
    door.hidden.set('b', true);
    check('파일 주소·파일 입구: 숨긴 시스템 → 404', (await furl('b', 'b.html')).status === 404 && (await fget(47402, '/b.html')).status === 404);
    door.hidden.set('b', false);

    const doc = await fget(47401, '/docs/briefs/%EC%95%88.html', { 'sec-fetch-dest': 'iframe' });
    check('파일 입구: HTML을 그대로, 폰 화면 틀 안에서만', doc.status === 200 && /text\/html/.test(doc.headers['content-type']) && doc.body.includes('<h1>브리프</h1>') && doc.headers['content-security-policy'] === `frame-ancestors 'self' https://${HOST}` && doc.headers['x-content-type-options'] === 'nosniff', [doc.status, doc.headers]);
    check('파일 입구: 상대 경로 CSS(.garden)도', (await fget(47401, '/.garden/brief.css', { 'sec-fetch-dest': 'style' })).headers['content-type'] === 'text/css; charset=utf-8');
    check('파일 입구: 등록 안 한 기기 → 401', (await send(dp, { port: 47401, path: '/notes.md', headers: id })).status === 401);
    check('파일 입구: 숨김 파일 → 404', (await fget(47401, '/.env')).status === 404 && (await fget(47401, '/.private/x.txt')).status === 404);
    check('파일 입구: ../(%2e%2e·%2f)로 폴더 밖 → 404', (await fget(47401, '/%2e%2e/outside.txt')).status === 404 && (await fget(47401, '/docs/..%2f..%2f..%2foutside.txt')).status === 404 && (await fget(47401, '/../outside.txt')).status === 404);
    check('파일 입구: 링크로 폴더 밖 → 404', (await fget(47401, '/link-out')).status === 404 && (await fget(47401, '/dir-out/outside.txt')).status === 404);
    check('파일 입구: 다른 시스템 입구로는 그 시스템 파일만', (await fget(47402, '/notes.md')).status === 404 && (await fget(47402, '/b.html')).status === 200);
    check('파일 입구: 보기만(POST → 405)', (await send(dp, { port: 47401, method: 'POST', path: '/notes.md', headers: { ...kc, origin: self(47401) } })).status === 405);
    const md = await fget(47401, '/notes.md', { 'sec-fetch-dest': 'iframe' });
    check('파일 입구: 마크다운은 열 때 문서로 그림', /text\/html/.test(md.headers['content-type']) && /<h1 id="제목">제목<\/h1>/.test(md.body) && md.body.includes('원본 보기') && md.headers['cache-control'] === 'no-store', md.body.slice(0, 200));
    const mdRaw = await fget(47401, '/notes.md', { 'sec-fetch-dest': 'empty' });
    check('파일 입구: 페이지가 읽을 때(fetch)는 원본', mdRaw.body.startsWith('# 제목') && /text\/plain/.test(mdRaw.headers['content-type']));
    const js = await fget(47401, '/data.json', { 'sec-fetch-dest': 'iframe' }), jsRaw = await fget(47401, '/data.json', { 'sec-fetch-dest': 'empty' });
    check('파일 입구: JSON은 열면 정리해서, 읽으면 원본', /class="json"/.test(js.body) && jsRaw.body === '{"a":1}' && /application\/json/.test(jsRaw.headers['content-type']));
    check('파일 입구: 모르는 글 파일은 글자로, 그 밖은 내려받기 종류로', /text\/plain/.test((await fget(47401, '/code.py')).headers['content-type']) && (await fget(47401, '/blob.bin')).headers['content-type'] === 'application/octet-stream');
    const rg = await fget(47401, '/data.json', { 'sec-fetch-dest': 'empty', range: 'bytes=0-3' });
    check('파일 입구: 나눠 받기(Range)', rg.status === 206 && rg.body === '{"a"' && rg.headers['content-range'] === 'bytes 0-3/7', [rg.status, rg.body, rg.headers['content-range']]);
    check('파일 입구: 안 바뀌었으면 304', (await fget(47401, '/data.json', { 'sec-fetch-dest': 'empty', 'if-modified-since': jsRaw.headers['last-modified'] })).status === 304);
    await door.flushLog();
    const logs = fs.readdirSync(path.join(dataDir, 'log')).map((f) => fs.readFileSync(path.join(dataDir, 'log', f), 'utf8')).join('');
    check('파일 입구: 연 파일은 접속 기록에(파일 봄)', logs.includes('"ev":"file"') && logs.includes('"path":"/notes.md"'));
    check('파일 입구: 없는 파일(favicon 등)은 막은 것으로 적지 않음', (await fget(47401, '/favicon.ico')).status === 404 && !(await door.flushLog(), fs.readdirSync(path.join(dataDir, 'log')).map((f) => fs.readFileSync(path.join(dataDir, 'log', f), 'utf8')).join('')).includes('favicon'));
  }

  // 알림(6-4): 서비스 워커·구독은 등록 기기만, 받는 곳은 알려진 푸시 서버만
  {
    const P = { ...kc, origin: self(), 'content-type': 'application/json' };
    const sw = await send(dp, { path: '/sw.js', headers: kc });
    check('서비스 워커(/sw.js): 등록 기기에 JS로', sw.status === 200 && /javascript/.test(sw.headers['content-type']) && sw.body.includes('notificationclick') && !sw.body.includes("addEventListener('fetch'"), sw.status);
    check('서비스 워커·알림 열쇠는 등록 기기만', (await send(dp, { path: '/sw.js', headers: id })).status === 403 && (await send(dp, { path: '/garden/push/key', headers: id })).status === 403);
    check('알림 열쇠·켜짐', (await send(dp, { path: '/garden/push/key', headers: kc })).json?.key === 'BPUBKEY');
    const k65 = Buffer.alloc(65, 4).toString('base64url'), a16 = Buffer.alloc(16, 1).toString('base64url');
    const sub = (endpoint, keys = { p256dh: k65, auth: a16 }) => send(dp, { method: 'POST', path: '/garden/push/subscribe', headers: P, body: JSON.stringify({ endpoint, keys }) });
    check('알려진 푸시 서버가 아니면 구독 거절(문이 아무 주소로나 보내지 않게)', (await sub('https://evil.example/p')).status === 400 && (await sub('http://127.0.0.1:9/p')).status === 400 && !PUSH_ON);
    check('구독 열쇠가 이상하면 거절', (await sub('https://web.push.apple.com/x', { p256dh: 'AAAA', auth: a16 })).status === 400);
    const ok = await sub('https://web.push.apple.com/QGabc');
    check('Apple 푸시 서버 구독 → 저장·켰다는 알림 요청·기기 목록에 표시', ok.json?.ok === true && PUSH_ON?.sub?.endpoint === 'https://web.push.apple.com/QGabc' && door.pushTargets().length === 1 && door.devices.list()[0].push === true);
    check('구독은 다른 화면에서 못 함(origin)', (await send(dp, { method: 'POST', path: '/garden/push/subscribe', headers: { ...P, origin: 'https://evil.example' }, body: '{}' })).status === 403);
    const devId0 = door.devices.list()[0].id;
    check('보는 중(look)이면 lookingAt', (await send(dp, { method: 'POST', path: '/garden/look?sys=a', headers: P })).json?.ok === true && door.lookingAt(devId0, 'a', 15e3) && !door.lookingAt(devId0, 'b', 15e3));
    check('알림 끄기 → 구독 지움', (await send(dp, { method: 'POST', path: '/garden/push/unsubscribe', headers: P, body: '{}' })).json?.ok === true && door.pushTargets().length === 0);
  }

  // Face ID(패스키, 6-3): 맥에 일을 시키는 요청(터미널 입력·이어 쓰기·켜기)은 확인한 뒤에만, 마지막으로 쓴 때부터 10분
  {
    const P = { ...kc, origin: self(), 'content-type': 'application/json' }, origin = self();
    const post = (p, body) => send(dp, { method: 'POST', path: p, headers: P, body: JSON.stringify(body || {}) });
    const opts = async () => (await post('/garden/verify/options')).json;
    const pk = fp.makePasskey(), devId = door.devices.list()[0].id;
    const in0 = await post('/garden/term/input?sys=a', { data: 'x' });
    check('확인 전에는 터미널 입력 → 401 verify', in0.status === 401 && in0.json?.verify === true, in0.json);
    check('확인 전에는 이어 쓰기·켜기도 → 401', (await post('/garden/term/take?sys=a', { cols: 50, rows: 20 })).status === 401 && (await post('/garden/term/start?sys=a', { cols: 50, rows: 20 })).status === 401);
    TERM_HOLD = { dev: devId };
    check('이 기기가 쓰는 터미널의 크기만 맞추는 것은 묻지 않음(키보드)', (await post('/garden/term/take?sys=a', { cols: 50, rows: 12, resize: true })).json?.ok === true);
    TERM_HOLD = { dev: 'other' };
    check('남이 쓰는 터미널은 크기 맞추기도 확인 필요', (await post('/garden/term/take?sys=a', { cols: 50, rows: 12, resize: true })).status === 401);
    TERM_HOLD = null;
    // 폰 채팅(6-2b): 보기는 그대로, 보내기·허락·옮기기는 확인 필요. 내가 띄운 대화를 멈추는 것만 묻지 않는다(급할 때)
    check('채팅 목록·기록은 확인 없이', (await send(dp, { path: '/garden/chat/list?sys=a', headers: kc })).status === 200);
    check('확인 전 채팅 보내기·허락·옮기기 → 401', (await post('/garden/chat/send?sys=a', { text: 'x' })).status === 401 && (await post('/garden/chat/reply?sys=a', { hk: 'h', rq: 'r', allow: true })).status === 401 && (await post('/garden/chat/fromterm?sys=a')).status === 401 && (await post('/garden/chat/toterm?sys=a', { sid: 'x' })).status === 401 && !CHAT_CALLS.length);
    check('내가 띄운 대화 멈추기는 확인 없이, 맥이 띄운 것은 확인 필요', (await post('/garden/chat/stop?sys=a', { hk: 'mine' })).json?.ok === true && (await post('/garden/chat/stop?sys=a', { hk: 'mac' })).status === 401);
    check('채팅은 등록 기기만 · 숨긴 시스템·없는 시스템은 404', (await send(dp, { path: '/garden/chat/list?sys=a', headers: id })).status === 403 && (await send(dp, { path: '/garden/chat/list?sys=nope', headers: kc })).status === 404);
    const o1 = await opts();
    check('패스키가 없으면 만들기 요청(rp = 문 주소, ES256, 사용자 확인 필수, 10분)', o1?.register === true && o1.publicKey.rp.id === HOST && o1.publicKey.pubKeyCredParams[0].alg === -7 && o1.publicKey.authenticatorSelection.userVerification === 'required' && o1.mins === 10, o1);
    check('다른 주소에서 만든 패스키는 거절', (await post('/garden/passkey/register', fp.create(pk, o1, 'https://evil.example'))).status === 400);
    check('Face ID(사용자 확인) 없이 만든 패스키는 거절', (await post('/garden/passkey/register', fp.create(pk, await opts(), origin, { uv: false }))).status === 400);
    const o3 = await opts();
    check('다른 주소(rp)용 패스키는 거절', (await post('/garden/passkey/register', fp.create(pk, o3, origin, { rpId: 'evil.example' }))).status === 400);
    const reg = await post('/garden/passkey/register', fp.create(pk, await opts(), origin));
    check('패스키 만들기 → 확인된 상태(10분)', reg.json?.ok === true && reg.json.left === 10 * 60e3 && door.devices.list()[0].passkey === true, reg.json);
    check('기기 목록에는 공개키를 내보내지 않음', !JSON.stringify(door.devices.list()).includes(pk.jwk.x));
    check('확인하면 터미널 입력이 됨', (await post('/garden/term/input?sys=a', { data: 'x' })).json?.ok === true);
    clock += 6 * 60e3;
    check('쓰는 동안은 이어짐(6분 뒤)', (await post('/garden/term/input?sys=a', { data: 'x' })).json?.ok === true);
    clock += 6 * 60e3;
    check('마지막으로 쓴 때부터 10분 안이면 그대로(또 6분 뒤)', (await post('/garden/term/input?sys=a', { data: 'x' })).json?.ok === true);
    clock += 11 * 60e3;
    check('10분 넘게 안 쓰면 다시 확인', (await post('/garden/term/take?sys=a', { cols: 50, rows: 20 })).status === 401);
    const o4 = await opts();
    check('패스키가 있으면 확인 요청(이 기기의 패스키만)', o4?.register === false && o4.publicKey.allowCredentials[0].id === pk.credId.toString('base64url') && o4.left === 0, o4);
    check('같은 기기에 패스키를 또 만들 수 없음', (await post('/garden/passkey/register', fp.create(fp.makePasskey(), { publicKey: { ...o1.publicKey, challenge: o4.publicKey.challenge } }, origin))).status >= 400);
    check('다른 키로 서명한 확인은 거절', (await post('/garden/verify', fp.get(pk, await opts(), origin, { other: fp.makePasskey() }))).status === 400);
    check('Face ID 없이 한 확인은 거절', (await post('/garden/verify', fp.get(pk, await opts(), origin, { uv: false }))).status === 400);
    const good = fp.get(pk, await opts(), origin);
    const ok = await post('/garden/verify', good);
    check('Face ID로 확인 → 다시 쓸 수 있음', ok.json?.ok === true && (await post('/garden/term/start?sys=a', { cols: 50, rows: 20 })).json?.ok === true, ok.json);
    check('같은 확인을 다시 보내면 거절(한 번만)', (await post('/garden/verify', good)).status === 400);
    check('폰에서 권한 무시 모드로 보내기 → 400', (await post('/garden/chat/send?sys=a', { text: 'x', perm: 'bypassPermissions' })).status === 400);
    check('확인한 뒤에는 채팅 보내기가 문 안쪽(chat.send)까지', (await post('/garden/chat/send?sys=a', { text: '안녕' })).json?.ok === true && CHAT_CALLS.some(([m, s2, t]) => m === 'send' && s2 === 'a' && t === '안녕'));
    check('확인 요청은 등록 기기만', (await send(dp, { method: 'POST', path: '/garden/verify/options', headers: { ...id, origin: self(), 'content-type': 'application/json' } })).status === 403);
    check('다른 화면에서 보낸 확인은 거절(origin)', (await send(dp, { method: 'POST', path: '/garden/verify', headers: { ...P, origin: 'https://evil.example' }, body: '{}' })).status === 403);

    // ---------- PC 접속(손님 입구, 2026-12-23): 폰이 Face ID로 열고, PC 화면의 숫자를 폰에 넣어 그 브라우저만 들인다. 보기만 ----------
    const gp = await door.guest.listen(0);
    const G8 = `https://${HOST}:8443`, G10 = `https://${HOST}:10000`;
    const PCUA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    const pcH = (ip = '203.0.113.5', extra = {}) => ({ 'x-forwarded-for': ip, 'user-agent': PCUA, 'tailscale-funnel-request': '?1', ...extra });
    const gsend = (o = {}) => send(gp, { ...o, port: o.port || 8443 });
    const cookieVal = (r, name) => { const c = [].concat(r.headers['set-cookie'] || []).find((x) => x.startsWith(name + '=')); return c ? c.split(';')[0].slice(name.length + 1) : null; };
    const setc = (r, name) => [].concat(r.headers['set-cookie'] || []).find((x) => x.startsWith(name + '=')) || '';
    const enter = async (ip, ck = '') => { const r = await gsend({ headers: { ...pcH(ip), 'sec-fetch-dest': 'document', ...(ck ? { cookie: ck } : {}) } }); const m = /id="code">(\d{3}) (\d{3})</.exec(r.body); return { r, code: m ? m[1] + m[2] : null, req: cookieVal(r, 'garden_guest_req') }; };
    const verifyNow = async () => (await post('/garden/verify', fp.get(pk, await opts(), origin))).json?.ok === true;
    // 처음부터 끝까지: 폰이 열고 → PC가 숫자 → 폰이 들임 → PC가 열쇠를 받음
    const admitFlow = async (ip = '203.0.113.5', systems = ['a']) => {
      await post('/garden/guest/open', { systems });
      const e = await enter(ip);
      await post('/garden/guest/admit', { code: e.code });
      const w = await gsend({ path: '/garden/guest/wait', headers: { ...pcH(ip), cookie: `garden_guest_req=${e.req}` } });
      return { key: cookieVal(w, 'garden_guest'), e, w };
    };

    check('PC 접속: 처음엔 닫혀 있음(폰 정보 null)', (await send(dp, { path: '/garden/guest', headers: kc })).json?.guest === null);
    const closed0 = await gsend({ headers: { ...pcH(), 'sec-fetch-dest': 'document' } });
    check('PC 접속: 닫혀 있으면 손님 입구는 닫힘 화면(숫자 없음·열쇠 없음)', closed0.status === 403 && closed0.body.includes('닫혀 있어요') && !closed0.headers['set-cookie'], closed0.status);
    check('PC 접속: 닫혀 있을 때 묻기 → closed', (await gsend({ path: '/garden/guest/wait', headers: pcH() })).json?.state === 'closed');
    check('PC 접속: 다른 주소(Host) → 421', (await gsend({ host: 'evil.example', headers: pcH() })).status === 421);
    check('PC 접속: 손님 입구는 8443·10000만(443 주소는 404)', (await send(gp, { headers: pcH() })).status === 404 && (await send(gp, { port: 47001, headers: pcH() })).status === 404);
    clock += 11 * 60e3;
    check('PC 접속 열기는 Face ID 확인 필요(10분 지나면 401)', (await post('/garden/guest/open', { systems: ['a'] })).status === 401 && !door.guest.isOpen());
    check('(다시 Face ID)', await verifyNow());
    check('PC 접속: 볼 시스템 없이 열기 → 400', (await post('/garden/guest/open', { systems: [] })).status === 400 && (await post('/garden/guest/open', { systems: ['nope'] })).status === 400 && !door.guest.isOpen());
    check('PC 접속 열기는 시스템 화면(다른 포트)에서 못 함(origin)', (await send(dp, { method: 'POST', path: '/garden/guest/open', headers: { ...P, origin: self(47001) }, body: JSON.stringify({ systems: ['a'] }) })).status === 403);
    const op = await post('/garden/guest/open', { systems: ['a', 'nope'] });
    check('PC 접속 열기 → 주소(8443)·고른 시스템만·밖에 알림(Funnel 열기)', op.json?.ok === true && op.json.guest?.url === G8 && JSON.stringify(op.json.guest.systems) === '["a"]' && GUEST_EV.at(-1)?.[0] === 'open', op.json);
    const e1 = await enter();
    const reqC = setc(e1.r, 'garden_guest_req');
    check('PC가 들어오면 숫자 6자리 화면 · 기다림 열쇠(창 닫으면 사라짐: HttpOnly·Secure·SameSite=Strict, Max-Age 없음)', e1.r.status === 200 && /^\d{6}$/.test(e1.code || '') && /HttpOnly/.test(reqC) && /Secure/.test(reqC) && /SameSite=Strict/.test(reqC) && !/Max-Age/i.test(reqC), [e1.r.status, reqC]);
    check('숫자 화면은 다른 사이트 틀에 못 넣음', /frame-ancestors 'none'/.test(e1.r.headers['content-security-policy'] || ''));
    const e1b = await enter('203.0.113.5', `garden_guest_req=${e1.req}`);
    check('같은 브라우저로 다시 열면 같은 숫자', e1b.code === e1.code && !e1b.r.headers['set-cookie']);
    const e1c = await enter('198.51.100.9', `garden_guest_req=${e1.req}`);
    check('기다림 열쇠를 다른 IP에서 쓰면 새 숫자(그 열쇠로는 못 들어옴)', e1c.code && e1c.code !== e1.code);
    check('PC 묻기 → 기다림·같은 숫자', (await gsend({ path: '/garden/guest/wait', headers: { ...pcH(), cookie: `garden_guest_req=${e1.req}` } })).json?.code === e1.code);
    check('들어오기 전 PC의 다른 요청 → 401(첫 화면 데이터·채팅·시스템 화면)', (await gsend({ path: '/garden/home', headers: pcH() })).status === 401 && (await gsend({ path: '/garden/chat/list?sys=a', headers: pcH() })).status === 401 && (await gsend({ port: 10000, headers: { ...pcH(), 'sec-fetch-dest': 'document' } })).status === 401);
    const ph = await send(dp, { path: '/garden/home', headers: kc });
    check('폰 첫 화면에 기다리는 중(PC 화면 수)', ph.json?.guest?.mine === true && ph.json.guest.waiting === 2 && !ph.json.guest.session, ph.json?.guest);
    const wrong = e1.code === '000000' ? '000001' : '000000';
    const pw = await post('/garden/guest/peek', { code: wrong });
    check('폰에서 틀린 숫자 → 400·남은 횟수', pw.status === 400 && pw.json?.left === 4, pw.json);
    const pk1 = await post('/garden/guest/peek', { code: e1.code });
    check('폰에서 맞는 숫자 → 그 PC(브라우저 이름·IP)를 보여 줌, 아직 안 들임', pk1.json?.ok === true && pk1.json.name === 'Windows · Chrome' && pk1.json.ip === '203.0.113.5' && !door.guest.state().session, pk1.json);
    check('PC 들이기는 등록 기기만', (await send(dp, { method: 'POST', path: '/garden/guest/admit', headers: { ...id, origin: self(), 'content-type': 'application/json' }, body: JSON.stringify({ code: e1.code }) })).status === 403);
    const ad = await post('/garden/guest/admit', { code: e1.code });
    check('폰에서 들이기 → 접속 시작·밖에 알림(in)', ad.json?.ok === true && door.guest.state()?.session?.name === 'Windows · Chrome' && GUEST_EV.at(-1)?.[0] === 'in', ad.json);
    check('다른 PC 화면(다른 숫자)은 이제 못 들어옴', (await gsend({ path: '/garden/guest/wait', headers: { ...pcH('198.51.100.9'), cookie: `garden_guest_req=${e1.req}` } })).json?.state === 'taken');
    const w1 = await gsend({ path: '/garden/guest/wait', headers: { ...pcH(), cookie: `garden_guest_req=${e1.req}` } });
    const gk = cookieVal(w1, 'garden_guest'), gkc = setc(w1, 'garden_guest');
    check('PC가 다음에 물을 때 접속 열쇠를 받음(창 닫으면 사라지는 쿠키)', w1.json?.state === 'in' && /^[\w-]{40,}$/.test(gk || '') && /HttpOnly/.test(gkc) && /SameSite=Strict/.test(gkc) && !/Max-Age/i.test(gkc), [w1.json, gkc]);
    check('열쇠는 한 번만 받음', !cookieVal(await gsend({ path: '/garden/guest/wait', headers: { ...pcH(), cookie: `garden_guest_req=${e1.req}` } }), 'garden_guest'));
    const PC = pcH('203.0.113.5', { cookie: `garden_guest=${gk}` });
    const shell = await gsend({ headers: { ...PC, 'sec-fetch-dest': 'document' } });
    check('들어온 PC = 폰 화면을 보기만으로(GUEST)·시스템 화면은 10000만 틀로', shell.status === 200 && shell.body.includes('const GUEST = true;') && shell.body.includes('id="home"') && String(shell.headers['content-security-policy']).includes(`frame-src ${G10};`), shell.headers['content-security-policy']);
    const ghd = await gsend({ path: '/garden/home', headers: PC });
    check('PC 첫 화면 데이터: 고른 시스템만·주소는 10000·터미널 없음', ghd.status === 200 && Object.keys(ghd.json?.systems || {}).join() === 'a' && ghd.json.systems.a.url === G10 + '/' && ghd.json.terms.length === 0 && ghd.json.claude.every((r) => r.id === 'a') && ghd.json.pc?.name === 'Windows · Chrome', ghd.json);
    check('PC에서 고르지 않은 시스템은 잡을 수 없음', (await gsend({ method: 'POST', path: '/garden/claim?sys=b', headers: { ...PC, origin: G8 } })).status === 404);
    check('PC 요청도 다른 화면(출처)에서는 막음', (await gsend({ method: 'POST', path: '/garden/claim?sys=a', headers: { ...PC, origin: G10 } })).status === 403);
    HOLD = null;
    const cl = await gsend({ method: 'POST', path: '/garden/claim?sys=a', headers: { ...PC, origin: G8 } });
    check('PC가 시스템을 고름(잡음) → PC로 잡힘', cl.json?.ok === true && HOLD?.who === 'ext:guest' && HOLD.name === 'PC', [cl.json, HOLD]);
    const n0 = A.seen.length;
    const pg = await gsend({ port: 10000, path: '/page', headers: { ...PC, 'sec-fetch-dest': 'iframe' } });
    check('PC의 시스템 화면(10000) → 고른 시스템으로 넘김·이 맥 주소로·열쇠·Funnel 표시는 안 넘김', pg.status === 200 && pg.body.includes('대시보드') && A.seen.length === n0 + 1 && A.seen.at(-1).headers.host === `localhost:${A.port}` && !A.seen.at(-1).headers.cookie?.includes('garden_guest') && !A.seen.at(-1).headers['tailscale-funnel-request'], [pg.status, A.seen.at(-1)?.headers]);
    check('PC 시스템 화면은 손님 입구(8443) 틀에서만 · 쓰는 중 신호를 손님 입구로', String(pg.headers['content-security-policy']).includes(`frame-ancestors 'self' ${G8}`) && pg.body.includes(JSON.stringify(G8)) && pg.body.includes("garden:'active'") && !pg.body.includes("garden:'scroll'") && A.seen.at(-1).headers['accept-encoding'] === 'identity', pg.headers['content-security-policy']);
    const n1 = A.seen.length;
    const wr = await gsend({ port: 10000, method: 'POST', path: '/api/x', headers: { ...PC, origin: G10, 'content-type': 'application/json' }, body: '{}' });
    check('PC 접속 1단계는 보기만: 시스템 화면의 저장 → 403·서버에 안 닿음', wr.status === 403 && A.seen.length === n1, wr.status);
    check('PC 채팅: 고른 시스템은 읽기, 안 고른 시스템은 404', (await gsend({ path: '/garden/chat/list?sys=a', headers: PC })).status === 200 && (await gsend({ path: '/garden/chat/list?sys=b', headers: PC })).status === 404);
    // PC 접속 2단계: 보내기(자동·권한 무시 모드는 안 됨, Face ID 없이: 들일 때 폰에서 받았다), 멈추기는 PC가 띄운 것만, 옮기기는 없음. 도구 허락 거절은 agent가 한다
    const pcp = (path, b) => gsend({ method: 'POST', path, headers: { ...PC, origin: G8, 'content-type': 'application/json' }, body: JSON.stringify(b || {}) });
    const cs0 = CHAT_CALLS.length;
    const cs = await pcp('/garden/chat/send?sys=a', { text: '안녕' });
    check('PC 채팅 보내기 → 맥 안쪽(chat.send)까지 · PC(guest)로 · 기본 모드 편집 자동 수락', cs.status === 200 && cs.json?.ok === true && JSON.stringify(CHAT_CALLS.at(-1)) === JSON.stringify(['send', 'a', '안녕', 'guest', 'acceptEdits']), [cs.status, CHAT_CALLS.at(-1)]);
    check('PC 채팅: 자동·권한 무시 모드 → 400(맥에 안 닿음)', (await pcp('/garden/chat/send?sys=a', { text: 'x', perm: 'auto' })).status === 400 && (await pcp('/garden/chat/send?sys=a', { text: 'x', perm: 'bypassPermissions' })).status === 400 && CHAT_CALLS.length === cs0 + 1);
    check('PC 채팅: 안 고른 시스템에 보내기 → 404', (await pcp('/garden/chat/send?sys=b', { text: 'x' })).status === 404);
    check('PC 채팅: 남이 띄운 대화는 못 멈춤, PC가 띄운 것은 멈춤', (await pcp('/garden/chat/stop?sys=a', { hk: 'mine' })).status === 403 && (await pcp('/garden/chat/stop?sys=a', { hk: 'pcown' })).json?.ok === true && JSON.stringify(CHAT_CALLS.at(-1)) === JSON.stringify(['stop', 'pcown', 'guest', false]));
    check('PC 채팅: 대화 옮기기 → 403', (await pcp('/garden/chat/toterm?sys=a', { sid: 'x' })).status === 403 && (await pcp('/garden/chat/fromterm?sys=a', {})).status === 403);
    const rp0 = await pcp('/garden/chat/reply?sys=a', { hk: 'pcown', rq: 'r', allow: true });
    check('PC 채팅: 허락 답은 PC(guest)로 넘기고 폰 몫(opener)이 아님(도구 허락은 agent가 거절)', rp0.status === 200 && JSON.stringify(CHAT_CALLS.at(-1)) === JSON.stringify(['reply', 'pcown', 'guest', false]), CHAT_CALLS.at(-1));
    // PC의 자동 모드(2026-12-23): 연 폰이 Face ID로 켜야 PC에서 고를 수 있고, 끄면 다시 안 된다. 권한 무시는 늘 안 된다
    check('자동 모드 켜기는 등록 기기만', (await send(dp, { method: 'POST', path: '/garden/guest/auto', headers: { ...id, origin: self(), 'content-type': 'application/json' }, body: JSON.stringify({ on: true }) })).status === 403);
    const au = await post('/garden/guest/auto', { on: true });
    check('PC를 연 폰이 자동 모드를 켬 → 폰·PC 정보에 켜짐', au.json?.ok === true && au.json.guest?.auto === true && (await gsend({ path: '/garden/home', headers: PC })).json?.pc?.auto === true, au.json);
    check('자동 모드를 켜면 PC가 자동 모드로 보냄(권한 무시는 여전히 안 됨)', (await pcp('/garden/chat/send?sys=a', { text: 'y', perm: 'auto' })).json?.ok === true && CHAT_CALLS.at(-1)?.[4] === 'auto' && (await pcp('/garden/chat/send?sys=a', { text: 'x', perm: 'bypassPermissions' })).status === 400);
    check('PC가 자동 모드를 켜지는 못함', (await pcp('/garden/guest/auto?sys=a', { on: true })).status === 404);
    const ao = await post('/garden/guest/auto', { on: false });
    check('자동 모드 끄기(Face ID 없이) → PC는 다시 자동 모드로 못 보냄', ao.json?.ok === true && ao.json.guest?.auto === false && (await pcp('/garden/chat/send?sys=a', { text: 'x', perm: 'auto' })).status === 400);
    check('PC를 연 폰의 허락 답은 opener로 넘김(PC가 띄운 claude에 답할 수 있게)', (await post('/garden/chat/reply?sys=a', { hk: 'pcown', rq: 'r', allow: true })).json?.ok === true && JSON.stringify(CHAT_CALLS.at(-1)) === JSON.stringify(['reply', 'pcown', door.devices.list()[0].id, true]), CHAT_CALLS.at(-1));
    const none = ['/garden/term/stream?sys=a', '/garden/memo?sys=a', '/garden/push/key', '/sw.js', '/garden/pair/open', '/garden/guest'];
    const noneR = await Promise.all(none.map((x) => gsend({ path: x, headers: PC })));
    check('PC에는 폰 입구의 길이 없음(터미널·메모·알림·기기 연결·PC 접속 열기)', noneR.every((r) => r.status === 404), noneR.map((r) => r.status));
    check('PC에서 Face ID·터미널 입력·PC 접속 열기 POST → 404', (await gsend({ method: 'POST', path: '/garden/verify/options', headers: { ...PC, origin: G8 } })).status === 404 && (await gsend({ method: 'POST', path: '/garden/term/input?sys=a', headers: { ...PC, origin: G8 }, body: '{}' })).status === 404 && (await gsend({ method: 'POST', path: '/garden/guest/open', headers: { ...PC, origin: G8 }, body: '{}' })).status === 404);
    check('PC에서 파일 열기는 아직 안 됨(이유와 함께)', (await gsend({ path: '/garden/file/url?sys=a&p=notes.md', headers: PC })).json?.ok === false);
    const pc2 = await enter('198.51.100.20');
    check('들어와 있는 동안 다른 PC → "다른 PC가 쓰는 중"(숫자 없음)', pc2.r.status === 409 && !pc2.code);
    const ph2 = await send(dp, { path: '/garden/home', headers: kc });
    check('폰 첫 화면에 PC 접속 중(이름·IP·끝나는 시각)', ph2.json?.guest?.session?.name === 'Windows · Chrome' && ph2.json.guest.session.ip === '203.0.113.5' && ph2.json.guest.session.end > clock, ph2.json?.guest);
    // 시간: 사람이 쓰는 신호(alive)가 없으면 15분, 길어도 3시간
    clock += 10 * 60e3;
    for (let i = 0; i < 3; i++) await gsend({ path: '/garden/home', headers: PC }); // 저절로 도는 요청은 쓰는 중으로 치지 않는다
    clock += 6 * 60e3;
    door.guest.tick();
    check('PC 접속: 15분 동안 안 쓰면 끝(첫 화면 읽기는 쓰는 것이 아님)', !door.guest.isOpen() && GUEST_EV.at(-1)?.[0] === 'end' && GUEST_EV.at(-1)[1].why === 'idle', GUEST_EV.at(-1));
    check('끝난 뒤 그 열쇠로는 못 들어옴(닫힘 화면)', (await gsend({ path: '/garden/home', headers: PC })).status === 401 && (await gsend({ headers: { ...PC, 'sec-fetch-dest': 'document' } })).body.includes('닫혀 있어요'));
    check('(다시 Face ID)', await verifyNow());
    let f2 = await admitFlow();
    const PC2 = pcH('203.0.113.5', { cookie: `garden_guest=${f2.key}` });
    for (let i = 0; i < 19; i++) { clock += 10 * 60e3; await gsend({ method: 'POST', path: '/garden/guest/alive', headers: { ...PC2, origin: G8 } }); door.guest.tick(); }
    check('PC 접속: 쓰는 중이어도 3시간이면 끝', !door.guest.isOpen() && GUEST_EV.at(-1)?.[1]?.why === 'max', GUEST_EV.at(-1));
    check('(다시 Face ID)', await verifyNow());
    f2 = await admitFlow();
    const stolen = await gsend({ path: '/garden/home', headers: pcH('192.0.2.77', { cookie: `garden_guest=${f2.key}` }) });
    check('PC 접속 열쇠를 다른 IP에서 쓰면 → 그 자리에서 끝(훔친 것으로)', stolen.status === 401 && !door.guest.isOpen() && GUEST_EV.at(-1)?.[1]?.why === 'mismatch', [stolen.status, GUEST_EV.at(-1)]);
    f2 = await admitFlow();
    const ua2 = await gsend({ path: '/garden/home', headers: { ...pcH('203.0.113.5', { cookie: `garden_guest=${f2.key}` }), 'user-agent': 'curl/8' } });
    check('다른 브라우저(UA)에서 써도 → 끝', ua2.status === 401 && !door.guest.isOpen());
    await post('/garden/guest/open', { systems: ['a'] });
    clock += 11 * 60e3;
    door.guest.tick();
    check('PC 접속: 10분 안에 아무도 안 들어오면 닫힘', !door.guest.isOpen() && GUEST_EV.at(-1)?.[1]?.why === 'wait');
    check('(다시 Face ID)', await verifyNow());
    await post('/garden/guest/open', { systems: ['a'] });
    await enter();
    const tr = [];
    for (let i = 0; i < 5; i++) tr.push((await post('/garden/guest/peek', { code: 'abc' })).status);
    check('폰에서 숫자를 5번 틀리면 닫힘', tr.join() === '400,400,400,400,403' && !door.guest.isOpen() && GUEST_EV.at(-1)?.[1]?.why === 'tries', tr);
    f2 = await admitFlow();
    const lv = await gsend({ method: 'POST', path: '/garden/guest/leave', headers: { ...pcH('203.0.113.5', { cookie: `garden_guest=${f2.key}` }), origin: G8 } });
    check("PC에서 '끝내기' → 끝", lv.json?.ok === true && !door.guest.isOpen() && GUEST_EV.at(-1)?.[1]?.why === 'pc');
    await admitFlow();
    check("폰에서 '끝내기' → 끝(Face ID 없이)", (await post('/garden/guest/end', {})).json?.ok === true && !door.guest.isOpen() && GUEST_EV.at(-1)?.[1]?.why === 'phone');
    await admitFlow();
    door.guest.end('mac');
    check('맥(Gate)에서 끝내기 → 끝', !door.guest.isOpen() && GUEST_EV.at(-1)?.[1]?.why === 'mac' && GUEST_EV.at(-1)[1].had === true);

    // ---------- 공유 링크(2026-12-25): 손님 입구 8443의 /s/<열쇠>/…, 고른 파일과 그 파일이 부르는 것만, 보기만 ----------
    const refs = await refsOf(rootA, 'share/page.html');
    const wantRefs = ['.garden/brief.css', 'share/app.js', 'share/data/d.json', 'share/img/a.png', 'share/img/b.png', 'share/img/c.png', 'share/img/d.png', 'share/img/e.png', 'share/img/f.png', 'share/more.css', 'share/style.css'];
    check('공유: 함께 보이는 파일 = 페이지가 부르는 그림·CSS(속 CSS까지)·스크립트·데이터·.garden', JSON.stringify(refs) === JSON.stringify(wantRefs), refs);
    check('공유: 다른 페이지 링크·숨김·폴더 밖·바깥 주소는 빠짐', !refs.some((r) => /other|secret|outside|\.env|abs/.test(r)));
    check('공유 만들기 전 확인: 숨김 파일 거절', /숨김/.test((await SHARES.check('a', '.env')).why || ''));
    check('공유 만들기 전 확인: 폴더 밖 거절(../·밖을 가리키는 링크)', /안 파일만/.test((await SHARES.check('a', '../outside.txt')).why || '') && /안 파일만/.test((await SHARES.check('a', 'link-out')).why || ''), [await SHARES.check('a', 'link-out')]);
    check('공유 만들기 전 확인: 폴더·없는 시스템 거절', !(await SHARES.check('a', 'share')).ok && !(await SHARES.check('zz', 'x.html')).ok);
    const mk = await SHARES.make('a', 'share/page.html');
    const tok = mk.share?.token;
    check('공유 만들기 → 열쇠(24자 이상)·함께 보이는 파일', mk.ok && /^[A-Za-z0-9_-]{24,}$/.test(tok || '') && mk.files.length === wantRefs.length, mk);
    check('같은 파일을 또 공유하면 같은 링크(파일 하나에 링크 하나)', (await SHARES.make('a', './share/page.html')).share?.token === tok);
    const sh = (p, o = {}) => gsend({ path: p, ...o, headers: { ...pcH('198.51.100.20'), ...(o.headers || {}) } });
    const NAV = { 'sec-fetch-dest': 'document' };
    check('PC 접속이 닫혀 있어도 공유 링크는 열림(첫 화면은 닫힘)', !door.guest.isOpen() && (await gsend({ headers: { ...pcH(), ...NAV } })).body.includes('닫혀 있어요'));
    const r0 = await sh(`/s/${tok}`);
    check('짧은 링크 → 파일 경로로 넘김', r0.status === 302 && r0.headers.location === `/s/${tok}/share/page.html`, [r0.status, r0.headers.location]);
    const r1 = await sh(`/s/${tok}/share/page.html`, { headers: NAV });
    check('공유한 페이지: 200 · sandbox · 검색 안 걸림 · 주소를 바깥에 안 넘김 · 출처 없는 페이지가 옆 파일을 읽게(ACAO *)', r1.status === 200 && /^sandbox allow-scripts/.test(r1.headers['content-security-policy'] || '') && !/allow-same-origin/.test(r1.headers['content-security-policy']) && /noindex/.test(r1.headers['x-robots-tag'] || '') && r1.headers['referrer-policy'] === 'no-referrer' && r1.headers['access-control-allow-origin'] === '*', r1.headers);
    check('공유한 페이지: <head> 맨 앞에 저장 공간 대신 쓰는 코드, 원본은 그대로 뒤에', /<head><script>\(\(\)=>\{const mk=/.test(r1.body) && r1.body.includes('<title>공유</title>') && r1.body.startsWith('<!doctype html><html><head><script>') && !fs.readFileSync(path.join(rootA, 'share', 'page.html'), 'utf8').includes('const mk='));
    const r304 = await sh(`/s/${tok}/share/page.html`, { headers: { ...NAV, 'if-modified-since': r1.headers['last-modified'] } });
    check('안 바뀌었으면 304', r304.status === 304);
    const css = await sh(`/s/${tok}/share/style.css`);
    check('함께 보이는 파일(CSS): 200 · sandbox 없음', css.status === 200 && /text\/css/.test(css.headers['content-type']) && !css.headers['content-security-policy'] && css.body.includes('more.css'));
    check('함께 보이는 파일: 속 CSS·.garden·데이터·스크립트 안 그림', (await Promise.all(['share/more.css', '.garden/brief.css', 'share/data/d.json', 'share/img/e.png', 'share/img/b.png'].map((x) => sh(`/s/${tok}/${x}`)))).every((r) => r.status === 200));
    const no = await Promise.all(['share/other.html', 'share/secret.txt', '.env', 'share/..%2F..%2Foutside.txt', 'share/../.env', 'docs/briefs/%EC%95%88.html', 'share/img'].map((x) => sh(`/s/${tok}/${x}`)));
    check('공유하지 않은 파일(다른 페이지·옆 파일·숨김·밖·폴더)은 404', no.every((r) => r.status === 404), no.map((r) => r.status));
    check('공유 링크는 보기만(POST 405)', (await sh(`/s/${tok}/share/page.html`, { method: 'POST', headers: { origin: G8 }, body: 'x' })).status === 405);
    check('틀린 열쇠 → 404 · 짧은 열쇠도', (await sh(`/s/${tok.slice(0, -1)}x/share/page.html`, { headers: NAV })).status === 404 && (await sh('/s/abc/share/page.html')).status === 404);
    check('10000번(PC 접속 시스템 화면)으로는 공유 링크가 안 열림', (await sh(`/s/${tok}/share/page.html`, { port: 10000 })).status !== 200);
    check('HEAD', (await sh(`/s/${tok}/share/style.css`, { method: 'HEAD' })).status === 200);
    const v1 = SHARES.list().find((x) => x.id === mk.share.id);
    await sh(`/s/${tok}/share/page.html`, { headers: NAV });
    check('열어 본 횟수: 같은 곳에서 10분 안에 다시 열면 한 번', v1.views === 1 && SHARES.list().find((x) => x.id === mk.share.id).views === 1);
    clock += 11 * 60e3;
    await sh(`/s/${tok}/share/page.html`, { headers: NAV });
    check('10분 지나 다시 열면 두 번', SHARES.list().find((x) => x.id === mk.share.id).views === 2);
    // 원본을 고치면 함께 보이는 파일도 다시 찾는다
    const shPg = path.join(rootA, "share", "page.html");
    check('(고치기 전엔 secret.txt는 404)', (await sh(`/s/${tok}/share/secret.txt`)).status === 404);
    fs.writeFileSync(shPg, fs.readFileSync(shPg, "utf8").replace('</body>', '<img src="secret.txt"></body>'));
    fs.utimesSync(shPg, new Date(), new Date(Date.now() + 5000));
    clock += 6000;
    check('원본을 고치면 바로 반영(새로 부른 파일도 보임)', (await sh(`/s/${tok}/share/secret.txt`)).status === 200 && (await sh(`/s/${tok}/share/page.html`, { headers: NAV })).body.includes('secret.txt'));
    // 마크다운: 문서로 그려서(sandbox), fetch로 읽으면 원본
    const md = await SHARES.make('a', 'share/노트.md');
    const mdp = `/s/${md.share.token}/share/${encodeURIComponent('노트.md')}`;
    const m1 = await sh(mdp, { headers: NAV }), m2 = await sh(mdp);
    check('마크다운 공유: 열면 문서(sandbox), 읽으면 원본 · 그림도 함께', m1.status === 200 && m1.body.includes('<h1') && /^sandbox/.test(m1.headers['content-security-policy'] || '') && m2.body.startsWith('# 공유 노트') && (await sh(`/s/${md.share.token}/share/img/a.png`)).status === 200 && (await sh(`/s/${md.share.token}/share/img/b.png`)).status === 404);
    check('다른 공유의 열쇠로 이 공유의 파일은 안 열림', (await sh(`/s/${md.share.token}/share/style.css`)).status === 404);
    // 너무 많이 부르면 잠깐 막음
    let st429 = 0;
    for (let i = 0; i < 305; i++) { const r = await gsend({ method: 'HEAD', path: `/s/${tok}/share/style.css`, headers: pcH('198.51.100.99') }); if (r.status === 429) st429++; }
    check('한 곳에서 1분에 300번 넘게 부르면 429', st429 === 5, st429);
    check('다른 곳은 그대로', (await sh(`/s/${tok}/share/style.css`)).status === 200);
    // 막기
    const stopped = SHARES.stop(mk.share.id);
    check('공유 막기 → 그 링크로는 안 열림(다른 공유는 그대로)', stopped?.id === mk.share.id && (await sh(`/s/${tok}/share/page.html`, { headers: NAV })).status === 404 && (await sh(mdp, { headers: NAV })).status === 200);
    const again = await SHARES.make('a', 'share/page.html');
    check('다시 공유하면 새 링크', again.ok && again.share.token !== tok);
    const SH2 = createShares({ dataDir, systems: () => FILES, now: () => clock });
    check('목록은 파일에 남음(600)', SH2.count() === 2 && (fs.statSync(path.join(dataDir, 'shares.json')).mode & 0o777) === 0o600);
    SHARES.stop(again.share.id); SHARES.stop(md.share.id);
    check('다 막으면 목록이 빔', SHARES.count() === 0);
    await door.guest.close();
  }

  // 5번 틀리면 닫힘·시간 지남·다른 계정
  door.pairing.open();
  const c3 = door.pairing.info().code, w3 = c3 === '111111' ? '222222' : '111111';
  const tries = [];
  for (let i = 0; i < 5; i++) tries.push((await pin(w3)).status);
  check('5번 틀리면 연결 받기를 닫음', tries.join() === '400,400,400,400,403' && door.pairing.until() === 0, tries);
  check('닫힌 뒤에는 맞는 숫자도 → 403', (await pin(c3)).status === 403);
  check('등록된 기기는 열림 확인에서 registered = true', (await send(dp, { path: '/garden/pair/open', headers: kc })).json?.registered === true);
  door.pairing.open();
  check('등록된 기기로 또 등록 → 409', (await send(dp, { method: 'POST', path: '/garden/pair', headers: { ...kc, origin: self(), 'content-type': 'application/json' }, body: JSON.stringify({ code: door.pairing.info().code }) })).status === 409);
  check('다른 Tailscale 계정으로 숫자를 넣어도 → 403', (await pin(door.pairing.info().code, { 'tailscale-user-login': 'other@example.com' })).status === 403 && door.devices.list().length === 1);
  const c4 = door.pairing.info().code;
  clock += 11 * 60e3;
  check('10분 지나면 맞는 숫자도 → 403', (await pin(c4)).status === 403 && door.pairing.info() === null);
  door.pairing.open();
  door.pairing.close();
  check("맥에서 '그만' → 닫힘", door.pairing.until() === 0 && (await send(dp, { path: '/garden/pair/open', headers: id })).json?.open === false);

  // 30일 만료·끊기
  clock += 29 * 86400e3;
  check('29일 쉰 뒤에는 열림(쓰면 다시 30일)', (await send(dp, { port: 47001, headers: kc })).status === 200);
  clock += 31 * 86400e3;
  check('30일 넘게 안 쓰면 열쇠 만료 → 401', (await send(dp, { port: 47001, headers: kc })).status === 401 && door.devices.list().length === 0);
  door.pairing.open();
  const r2 = await pin(door.pairing.info().code);
  const k2 = [].concat(r2.headers['set-cookie'])[0].split(';')[0].split('=')[1];
  const d2 = door.devices.list().at(-1);
  check('다시 등록한 기기는 열림', (await send(dp, { port: 47001, headers: { ...id, cookie: `garden_key=${k2}` } })).status === 200);
  door.devices.revoke(d2.id);
  check('맥에서 끊은 기기 → 401', (await send(dp, { port: 47001, headers: { ...id, cookie: `garden_key=${k2}` } })).status === 401);

  // 같은 와이파이의 다른 기기: 문은 127.0.0.1에서만 듣는다
  const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal);
  if (lan) {
    const refused = await new Promise((resolve) => {
      const r = http.get({ host: lan.address, port: dp, path: '/', timeout: 2000 }, () => resolve(false));
      r.on('error', () => resolve(true));
      r.on('timeout', () => { r.destroy(); resolve(true); });
    });
    check(`같은 와이파이 주소(${lan.address}:문 포트)로는 연결 안 됨`, refused);
  }

  // 기록
  await door.flushLog();
  const lines = fs.readdirSync(path.join(dataDir, 'log')).flatMap((f) => fs.readFileSync(path.join(dataDir, 'log', f), 'utf8').trim().split('\n')).map((l) => JSON.parse(l));
  const evs = new Set(lines.map((l) => l.ev + (l.reason ? ':' + l.reason : '')));
  for (const e of ['share-view', 'deny:share', 'deny:share-method', 'deny:share-many', 'guest-open', 'guest-req', 'guest-wrong', 'guest-in', 'guest-mismatch', 'guest-end', 'deny:guest-write', 'deny:guest', 'stop', 'deny:held', 'deny:off', 'deny:guard', 'deny:host', 'deny:no-identity', 'deny:account', 'deny:origin', 'deny:device', 'deny:hidden', 'pair-open', 'paired', 'pair-wrong', 'pair-close', 'open', 'save', 'expire', 'revoke']) check(`기록: ${e}`, evs.has(e), [...evs]);
  check('기록에 열쇠가 남지 않음', !JSON.stringify(lines).includes(key));
  check('기록에 공유 링크 열쇠가 남지 않음', !lines.some((l) => /\/s\/[A-Za-z0-9_-]{8,}/.test(l.path || '')), lines.filter((l) => /^\/s\//.test(l.path || '')).map((l) => l.path).slice(0, 3));
  check('답을 기다리다 떠난 저장은 "응답 전에 떠남"(막음이 아님)', lines.some((l) => l.ev === 'left' && l.sys === 'a' && l.method === 'POST' && l.path === '/api/slow') && !lines.some((l) => l.ev === 'deny' && l.path === '/api/slow'), lines.filter((l) => l.path === '/api/slow'));
  check('서버에 정말 못 닿은 것은 그대로 막음(upstream)', lines.some((l) => l.ev === 'deny' && l.reason === 'upstream' && l.path === '/api/x'));
  check('기록: 패스키 만들기·확인·실패', ['passkey', 'verify', 'verify-fail'].every((e) => evs.has(e)), [...evs]);
  // 1년 지난 달 파일은 지움
  fs.writeFileSync(path.join(dataDir, 'log', '2000-01.jsonl'), '{}\n');
  await door.close();
  const door2 = createDoor({ dataDir, host: () => HOST, systems: () => SYS, ensure: async () => null, now: () => clock });
  check('1년 지난 기록 파일을 지움', !fs.existsSync(path.join(dataDir, 'log', '2000-01.jsonl')));
  check('다시 켜도 등록 계정을 기억', door2.account() === ME);

  A.srv.close(); B.srv.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(FROOT, { recursive: true, force: true });
  console.log(`\n통과 ${passed} · 실패 ${fails.length}`);
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
