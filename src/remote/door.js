// Garden 문: 아이폰(Tailscale Serve)에서 온 요청을 확인하고 맥 안의 시스템 서버로 넘긴다.
// 설계와 이유는 docs/remote-access.md '2. Garden 문'. 시스템 서버는 고치지 않는다('이 맥에서만' 그대로 두고 문이 대신 들어간다).
//
// 요청 하나가 지나가는 길
//   ① 주소   Host가 이 맥의 Tailscale 이름인가(DNS 리바인딩·맥 안에서 직접 두드리기 거름)
//   ② 계정   Tailscale이 붙여 준 Tailscale-User-Login이 등록한 계정인가(Serve는 요청에 같은 이름이 있으면 지우고 다시 붙인다)
//   ④ 출처   저장 요청(GET·HEAD 말고)은 그 포트의 화면에서 보냈나(Origin). 열쇠 쿠키는 포트를 가리지 않고 모든 시스템에 붙어서,
//            어느 화면이 보냈는지는 Origin으로만 가린다. 넘길 때 Origin을 "이 맥"으로 바꾸므로 시스템의 같은 검사를 여기서 대신 한다
//   ③ 기기   등록한 기기의 열쇠(HttpOnly 쿠키)가 있나. 맥에는 열쇠의 해시만 둔다. 30일 안 쓰면 만료
//   ⑤ 시스템 포트 번호 → 시스템. 폰에서 숨긴 시스템은 막는다
//   ⑥ 넘기기 서버가 꺼져 있으면 켜고, Host·Origin을 localhost로 바꿔 넘긴다. 열쇠 쿠키와 Tailscale 헤더는 넘기지 않는다
'use strict';
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { mdBody, mdDoc, htmlEsc, MD_LIMIT } = require('../md-page');
const webauthn = require('./webauthn');
const webpush = require('./webpush');

const KEY = 'garden_key';
const IDLE_MS = 30 * 86400e3;       // 30일 안 쓰면 열쇠 만료(사용자 결정)
const PAIR_MS = 10 * 60e3;          // '새 기기 연결'을 누른 뒤 받는 시간(홈 화면에 추가하는 데 시간이 걸려 5분에서 늘렸다)
const PAIR_TRIES = 5;          // 숫자를 이만큼 틀리면 연결 받기를 닫는다
const LOG_MONTHS = 12;              // 접속 기록은 1년(사용자 결정)
const SEEN_SAVE_MS = 10 * 60e3;     // 마지막 사용 시각은 10분에 한 번만 저장
const HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer'];
// PC 접속(손님 입구, 2026-12-23 사용자 결정. docs/remote-access.md 'PC 접속'): PC방처럼 Tailscale을 깔 수 없는 곳에서 설치 없이 잠깐.
// 폰이 Face ID로 열 때만 인터넷 주소(Funnel)가 열리고, PC는 비밀을 하나도 치지 않는다(PC 화면의 숫자를 폰에 넣어 그 브라우저만 들인다)
const GUEST_APP = 8443, GUEST_SYS = 10000; // Funnel이 열 수 있는 포트는 443·8443·10000뿐이고 443은 폰 입구 → 시스템 화면은 10000 하나로 하나씩
const GUEST_WAIT_MS = 10 * 60e3;  // 폰에서 연 뒤 PC가 들어오기를 기다리는 시간
const GUEST_IDLE_MS = 15 * 60e3;  // PC에서 15분 동안 아무것도 안 하면 끝(두고 일어나도 다음 손님이 이어 쓰지 않게)
const GUEST_MAX_MS = 3 * 3600e3;  // 길어도 3시간
const GUEST_TRIES = 5;            // 폰에서 숫자를 이만큼 틀리면 닫는다
const GKEY = 'garden_guest', GREQ = 'garden_guest_req';
const GDEV = { id: 'guest', name: 'PC' }; // 한 시스템은 한 곳에서만: PC는 'ext:guest'로 잡는다
const GUEST_WHY = { phone: '폰에서 끝냈어요', pc: 'PC에서 끝냈어요', mac: '맥에서 끝냈어요', idle: '15분 동안 쓰지 않아서 끝냈어요', max: '3시간이 지나서 끝냈어요', wait: '10분 안에 PC가 들어오지 않아서 닫았어요', tries: '숫자를 여러 번 틀려서 닫았어요', mismatch: '다른 곳에서 PC 열쇠를 써서 끝냈어요', off: '외부 기기 연결을 꺼서 끝냈어요', restart: 'Garden Gate가 다시 켜져서 끝냈어요', funnel: '인터넷 주소를 열지 못해서 닫았어요' };

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function parseHost(h) {
  const m = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(String(h || '').toLowerCase());
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : null;
  return { name: m[1], port: port === 443 ? null : port };
}

function cookieOf(header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
const withoutCookie = (header, name) => String(header || '').split(';').filter((p) => p.split('=')[0].trim() !== name).join(';').trim();

function deviceName(ua = '') {
  const kind = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux' : '기기';
  const app = /Whale\//.test(ua) ? 'Whale' : /Edg(A|iOS)?\//.test(ua) ? 'Edge' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '브라우저';
  return `${kind} · ${app}`;
}

const isNav = (req) => {
  const d = req.headers['sec-fetch-dest'];
  return d ? d === 'document' || d === 'iframe' : /text\/html/.test(req.headers.accept || '');
};

// ---------- 폰의 파일 보기(2026-12-15 사용자 요청: 채팅 답에 나온 HTML 등을 폰에서 못 열었다) ----------
// 시스템마다 파일 입구(포트)가 따로다: 시스템 화면처럼 출처가 달라 한 시스템의 HTML이 다른 시스템의 파일을 읽지 못하고,
// 페이지 안의 저장 공간·옆 파일 읽기(fetch)는 맥에서처럼 된다. 주소 = https://<이름>:<그 시스템의 파일 포트>/<시스템 폴더 기준 경로>라
// HTML의 상대 경로 CSS·그림도 그대로 뜬다. 시스템 폴더 안만(심볼릭 링크로 밖을 가리키면 거절), 숨김(.env 등)은 거절하되 .garden(브리프 모양)은 준다
const FILE_TYPES = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', cjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8', map: 'application/json; charset=utf-8', xml: 'application/xml; charset=utf-8', csv: 'text/csv; charset=utf-8', tsv: 'text/tab-separated-values; charset=utf-8',
  txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', markdown: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp', heic: 'image/heic',
  pdf: 'application/pdf', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', wasm: 'application/wasm',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const PUSH_KIND = /^(wait|done|sys:[^\s/]{1,120})$/; // 받을 알림에서 끌 수 있는 것
const MD_PAGE = /\.(md|markdown|mdown|mkd|json)$/i; // 맥 미리보기 창처럼 문서로 그려 연다(페이지를 열 때만. fetch로 읽으면 원본)
const hiddenIn = (rel) => rel.split(/[\\/]/).some((x) => x.startsWith('.') && x !== '.garden' && x !== '.' && x !== '..');
// 시스템 폴더 안의 실제 파일(심볼릭 링크를 따라간 뒤에도 안인지 본다). 못 주면 { why }
async function fileIn(root, abs) {
  const top = await fsp.realpath(root).catch(() => null);
  if (!top) return { why: '시스템 폴더를 찾지 못했어요' };
  const real = await fsp.realpath(abs).catch(() => null);
  if (!real) return { why: '파일을 찾지 못했어요' };
  const rel = path.relative(top, real);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { why: '시스템 폴더 밖 파일은 맥에서 열어 주세요' };
  if (hiddenIn(rel)) return { why: '숨김 파일은 폰에서 열 수 없어요' };
  const st = await fsp.stat(real).catch(() => null);
  if (!st) return { why: '파일을 찾지 못했어요' };
  if (!st.isFile()) return { why: '폴더는 맥에서 열어 주세요' };
  return { real, rel, st };
}
// 채팅 답의 경로(맥 chat:openFile과 같은 규칙: 상대 경로 = 시스템 폴더, ~ = 홈, 끝의 :줄 번호는 뗀다, file:// 주소도) → 절대 경로 후보.
// 경로 속 #은 폴더 이름일 수 있어('# JSM') 그대로인 경로가 먼저, 그다음 마지막 # 뒤를 페이지 안 위치로 본 것
function fileWant(root, want) {
  let p = String(want || '').trim().replace(/^<(.*)>$/, '$1');
  const out = [];
  const add = (x, hash = '') => {
    x = x.replace(/:\d+(-\d+)?(:\d+)?$/, '');
    if (!x) return;
    if (x === '~' || x.startsWith('~/')) x = path.join(os.homedir(), x.slice(2));
    else if (!path.isAbsolute(x)) x = path.join(root, x);
    out.push({ abs: path.normalize(x), hash: /^#\S*$/.test(hash) ? hash : '' });
  };
  if (/^file:/i.test(p)) { try { const u = new URL(p); add(require('url').fileURLToPath(u), u.hash); } catch {} return out; }
  if (/^[a-z][\w+.-]*:/i.test(p)) return out;
  try { p = decodeURIComponent(p); } catch {}
  add(p);
  const h = p.lastIndexOf('#');
  if (h > 0 && !p.slice(h).includes('/')) add(p.slice(0, h), p.slice(h));
  return out;
}
const encRel = (rel) => rel.split(path.sep).map(encodeURIComponent).join('/');
async function looksText(file) {
  const fh = await fsp.open(file, 'r').catch(() => null);
  if (!fh) return false;
  try { const b = Buffer.alloc(4096); const { bytesRead } = await fh.read(b, 0, b.length, 0); return !b.subarray(0, bytesRead).includes(0); } finally { await fh.close(); }
}

// 맥 열 단계(macOS ProcessInfo.thermalState)와 안전장치 글. Garden Gate 화면도 같은 말을 쓴다
const HEAT = { nominal: '열 정상', fair: '조금 따뜻함', serious: '뜨거움', critical: '아주 뜨거움' };
// 폰의 서비스 워커(알림만): 받은 알림을 띄우고, 누르면 열려 있는 Garden을 앞으로 가져와 그 대화로(없으면 새로 연다)
const SW_JS = `'use strict';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch {}
  e.waitUntil(self.registration.showNotification(d.title || 'Garden', { body: d.body || '', tag: d.tag || undefined, renotify: !!d.tag, data: { url: d.url || '/' } }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin);
  if (url.origin !== self.location.origin) return;
  e.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) { if ('focus' in c) { await c.focus(); c.postMessage({ garden: 'open', url: url.pathname + url.hash }); return; } }
    await self.clients.openWindow(url.pathname + url.hash);
  })());
});
`;
// 공유 링크의 페이지(sandbox라 출처가 없다)는 localStorage·sessionStorage·document.cookie를 읽기만 해도 오류가 나 스크립트가 멈춘다.
// <head> 맨 앞에 그 사람 브라우저의 메모리에만 두는 것으로 바꿔 끼우는 짧은 코드를 넣는다(새로고침하면 사라진다. 파일은 그대로)
const STORAGE_SHIM = `<script>(()=>{const mk=()=>{const m=new Map();return{getItem:k=>m.has(String(k))?m.get(String(k)):null,setItem:(k,v)=>{m.set(String(k),String(v))},removeItem:k=>{m.delete(String(k))},clear:()=>m.clear(),key:i=>[...m.keys()][i]??null,get length(){return m.size}}};for(const k of['localStorage','sessionStorage']){try{window[k].length}catch{try{Object.defineProperty(window,k,{value:mk(),configurable:true})}catch{}}}try{document.cookie}catch{try{Object.defineProperty(document,'cookie',{get:()=>'',set:()=>{},configurable:true})}catch{}}})()</script>`;
function withShim(buf) {
  const top = buf.subarray(0, 65536).toString('latin1'); // 바이트 위치 그대로(찾는 것은 ASCII뿐)
  const m = /<head\b[^>]*>/i.exec(top) || /<html\b[^>]*>/i.exec(top) || /<!doctype[^>]*>/i.exec(top); // doctype 앞에 넣으면 호환 모드가 된다
  const at = m ? m.index + m[0].length : 0;
  return Buffer.concat([buf.subarray(0, at), Buffer.from(STORAGE_SHIM), buf.subarray(at)]);
}
const guardText = (g) => `${g.why}. ${g.level === 'stop' ? '식을 때까지 외부 기기에서는 시스템을 열지 않아요' : '꺼져 있는 시스템은 지금 새로 켜지 않아요'}`;

/**
 * @param {object} o
 * @param {string} o.dataDir  열쇠 해시·등록 계정·기록을 두는 곳(userData/remote). OneDrive에 두지 않는다
 * @param {() => string} o.host  이 맥의 Tailscale 이름(garden-mac.tailbbd470.ts.net)
 * @param {() => {id: string, name: string, port: number}[]} o.systems  폰에 보일 수 있는 시스템과 폰 쪽 포트
 * @param {(id: string, nav: boolean) => Promise<number|null|{guard}|{off}>} o.ensure  서버를 켜고(꺼져 있으면) 맥 쪽 포트를 돌려준다. nav = 화면을 여는 요청
 * @param {(what: string, data: any) => void} [o.onChange]  등록 요청·기기 목록이 바뀌면 맥 화면에 알린다
 * @param {string} [o.touchIcon]  아이폰 홈 화면 아이콘(PNG 180px)
 * @param {() => {mac: object|null, guard: {level: 'hold'|'stop', why: string}|null}} [o.macState]  맥 상태와 열 안전장치(5-2, Garden Gate가 알려 준다)
 * @param {() => {sections: {name: string|null, ids: string[]}[], icons: object, on: object, app: boolean, claude: object[]|null}} [o.homeInfo]  폰 첫 화면(3단계): 독 순서·그룹·아이콘·켜짐·Claude 현황
 * @param {string} [o.phonePage]  폰 화면 HTML(src/remote/phone.html). 없으면 예전 목록 화면
 * @param {(id: string, devId: string, name: string, force: boolean) => {ok: boolean, changed?: boolean, ask?: string}} [o.claim]  한 시스템은 한 곳에서만: 이 기기가 잡는다(안 보는 쪽은 저절로 넘김)
 * @param {(id: string) => {who: string, name: string}|null} [o.holderOf]  지금 그 시스템을 잡은 곳
 * @param {(id: string, confirm: boolean) => Promise<{ok: boolean, ask?: string[], why?: string}>} [o.stop]  외부 기기에서 그 시스템 서버를 끔. 맥에서 보고 있거나 Claude가 일하는 중이면 confirm 없이는 ask(맥과 같은 규칙)
 * @param {{info: () => object, tick: () => void, want: (ms: number) => Promise<object>}} [o.usage]  플랜 사용량(폰 첫 화면 CLAUDE 옆 링): 지금 값 · 첫 화면을 읽을 때 · 카드를 열 때
 * @param {(ev: 'open'|'in'|'end', info: object) => void} [o.onGuest]  PC 접속이 열리고·PC가 들어오고·끝날 때(문 밖에서 Funnel을 열고 닫고, 폰에 알린다)
 * @param {() => {state: 'off'|'opening'|'on'|'error', why?: string, enable?: string}} [o.guestFunnel]  PC 접속의 인터넷 주소(Funnel) 상태
 * @param {object} [o.shares]  공유 링크 목록(share.js createShares). 손님 입구(8443)의 /s/<열쇠>/… 로 그 파일만 보기로 준다
 */
function createDoor(o) {
  const { dataDir, host, systems, ensure, now = Date.now, onChange = () => {}, touchIcon, macState = () => ({ mac: null, guard: null }), homeInfo = () => null, phonePage = null, stop = async () => ({ ok: false, why: '끌 수 없어요' }), claim = () => ({ ok: true, changed: false }), holderOf = () => null, terms = null, chat = null, memo = null, tasks = null, termAssets = {}, verifyMs = () => 10 * 60e3, pushKey = () => null, onPushOn = () => {}, senders = () => [], usage = null, files = () => [], onGuest = () => {}, guestFunnel = () => ({ state: 'on' }), shares = null } = o;
  let iconBuf;
  const stateFile = path.join(dataDir, 'door.json');
  const logDir = path.join(dataDir, 'log');
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });

  let state = { account: null, devices: [], hidden: [] };
  try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch {}
  const save = () => {
    const tmp = stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  };
  let seenDirty = 0;
  const saveSeenSoon = () => { if (now() - seenDirty > SEEN_SAVE_MS) { seenDirty = now(); save(); } };

  // ---------- 접속 기록: 사건만, 달마다 파일 하나, 1년 ----------
  let logQ = Promise.resolve();
  const denyLast = new Map();
  function log(ev) {
    const t = new Date(now());
    const line = JSON.stringify({ t: t.toISOString(), ...ev }) + '\n';
    const file = path.join(logDir, t.toISOString().slice(0, 7) + '.jsonl');
    logQ = logQ.then(() => fsp.appendFile(file, line, { mode: 0o600 })).catch(() => {});
  }
  function prune() {
    const d = new Date(now());
    d.setUTCMonth(d.getUTCMonth() - LOG_MONTHS);
    const cut = d.toISOString().slice(0, 7);
    for (const f of fs.readdirSync(logDir)) {
      if (/^\d{4}-\d{2}\.jsonl$/.test(f) && f.slice(0, 7) < cut) try { fs.unlinkSync(path.join(logDir, f)); } catch {}
    }
  }
  prune();

  // ---------- 기기와 열쇠 ----------
  function deviceOf(req) {
    const key = cookieOf(req.headers.cookie, KEY);
    if (!key) return null;
    const hash = sha(key);
    const dev = state.devices.find((d) => d.hash === hash);
    if (!dev) return null;
    if (now() - dev.lastSeen > IDLE_MS) {
      state.devices = state.devices.filter((d) => d !== dev);
      save();
      log({ ev: 'expire', device: dev.id, name: dev.name });
      onChange('devices', listDevices());
      return null;
    }
    dev.lastSeen = now();
    saveSeenSoon();
    return dev;
  }
  const listDevices = () => state.devices.map(({ id, name, created, lastSeen, passkey, push }) => ({ id, name, created, lastSeen, passkey: !!passkey, push: !!push }));
  const looking = new Map(); // '기기 id|시스템 id' → 그 시스템의 Claude 화면을 마지막으로 본 시각(폰이 5초마다 알린다): 보고 있으면 알림을 보내지 않는다

  // ---------- Face ID(패스키, 원격 접속 6-3): 맥에 일을 시키기 전에 ----------
  // 보기는 그대로, 맥에 무언가를 하게 하는 것(터미널 이어 쓰기·켜기·입력, 나중엔 채팅 보내기·허락)만 확인한다.
  // 한 번 확인하면 마지막으로 쓴 때부터 verifyMs(기본 10분, config.json의 verifyMinutes) 동안 다시 묻지 않는다(sudo처럼 쓰는 동안은 이어진다).
  // 확인 상태는 문이 켜져 있는 동안만 기억한다(문을 다시 켜면 다시 확인). 패스키는 그 기기에 하나, 처음 확인할 때 만든다
  const unlockedUntil = new Map(); // 기기 id → 시각
  const challenges = new Map();    // 기기 id → { c, kind: 'create' | 'get', exp }
  const want = (c) => ({ challenge: c, origin: originOf(null), rpId: String(host()).toLowerCase() });
  const leftOf = (dev) => Math.max(0, (unlockedUntil.get(dev.id) || 0) - now());
  function unlocked(dev) { // 확인한 상태면 이어 늘린다
    if (!leftOf(dev)) return false;
    unlockedUntil.set(dev.id, now() + verifyMs());
    return true;
  }

  // ---------- 기기 등록: 맥에서 '새 기기 연결'(맥 주인 확인)을 누르면 10분 동안 숫자 6자리를 보이고, 폰에서 그 숫자를 넣으면 등록 ----------
  // 2026-11-24 사용자 결정: 폰과 맥에 같은 숫자를 띄워 비교하고 맥에서 '허락'을 누르던 방식은, 습관처럼 누르면 그 10분 사이에 끼어든
  // 남의 요청을 허락할 수 있었다. 맥 화면에 뜬 숫자는 맥 앞에 있는 사람만 본다. 5번 틀리면 닫는다(무작위로 맞힐 확률 20만분의 1)
  let pairUntil = 0, pairCode = null, pairTries = 0;
  const pairOpen = () => now() <= pairUntil && !!pairCode;
  const pairInfo = () => (pairOpen() ? { until: pairUntil, code: pairCode, wrong: pairTries, left: PAIR_TRIES - pairTries } : null);
  function pairClose(why) {
    if (!pairCode) return;
    pairUntil = 0; pairCode = null;
    if (why) log({ ev: 'pair-close', why });
    onChange('pairs', null);
  }
  function pairTry(req, ctx, res, body) {
    if (!pairOpen()) return { status: 403, body: { error: "맥 메뉴 막대의 Garden 아이콘에서 '새 기기 연결'을 눌러 주세요", closed: true } };
    const code = String(body?.code ?? '').replace(/\D/g, '');
    const ok = code.length === 6 && crypto.timingSafeEqual(Buffer.from(code), Buffer.from(pairCode));
    if (!ok) {
      pairTries++;
      const left = PAIR_TRIES - pairTries;
      log({ ev: 'pair-wrong', ip: ctx.ip, login: ctx.login, name: deviceName(req.headers['user-agent']), left });
      if (left <= 0) { pairClose('tries'); return { status: 403, body: { error: "여러 번 틀려서 연결 받기를 닫았어요. 맥에서 '새 기기 연결'을 다시 눌러 주세요", closed: true } }; }
      onChange('pairs', pairInfo());
      return { status: 400, body: { error: `숫자가 맞지 않아요 · ${left}번 남았어요`, left } };
    }
    const key = crypto.randomBytes(32).toString('base64url');
    const dev = { id: crypto.randomBytes(6).toString('hex'), name: deviceName(req.headers['user-agent']), hash: sha(key), created: now(), lastSeen: now() };
    state.account ||= ctx.login; // 처음 등록한 계정 하나만 받는다(사용자 결정)
    state.devices.push(dev);
    save();
    res.setHeader('Set-Cookie', `${KEY}=${key}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=34560000`);
    log({ ev: 'paired', device: dev.id, name: dev.name, ip: ctx.ip, login: ctx.login });
    pairClose(null); // 하나 연결하면 닫는다. 하나 더 하려면 '새 기기 연결'을 다시 누른다
    onChange('paired', { name: dev.name });
    onChange('devices', listDevices());
    return { status: 200, body: { ok: true, name: dev.name } };
  }
  const pairing = {
    // 맥 주인 확인은 부르는 쪽(Garden Gate)에서 먼저 받는다
    open() {
      pairUntil = now() + PAIR_MS;
      pairCode = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
      pairTries = 0;
      log({ ev: 'pair-open' });
      onChange('pairs', pairInfo());
      return pairUntil;
    },
    close: () => pairClose('stop'),
    until: () => (pairOpen() ? pairUntil : 0),
    info: pairInfo,
  };
  const devices = {
    list: listDevices,
    revoke(id) {
      const dev = state.devices.find((d) => d.id === id);
      if (!dev) return false;
      state.devices = state.devices.filter((d) => d !== dev);
      save();
      log({ ev: 'revoke', device: id, name: dev.name });
      onChange('devices', listDevices());
      return true;
    },
    rename(id, name) {
      const dev = state.devices.find((d) => d.id === id);
      if (!dev) return false;
      dev.name = String(name).slice(0, 60);
      save();
      onChange('devices', listDevices());
      return true;
    },
  };
  const hidden = {
    list: () => [...state.hidden],
    set(id, on) {
      state.hidden = state.hidden.filter((x) => x !== id);
      if (on) state.hidden.push(id);
      save();
    },
  };

  // ---------- PC 접속(손님 입구, 2026-12-23 사용자 결정) ----------
  // 폰(등록 기기)이 Face ID로 'PC에서 열기' → 10분 동안 PC를 기다린다(그동안만 문 밖에서 Funnel을 연다).
  // PC가 손님 입구(8443)를 열면 숫자 6자리를 보이고, 폰에 그 숫자를 넣으면(Face ID) 그 브라우저만 들어온다.
  // 숫자는 PC에서 치지 않는다: 누가 PC 화면을 봐도 그 숫자로 다른 브라우저가 들어올 수 없다(허락은 숫자를 띄운 브라우저에만).
  // 들어온 PC의 열쇠는 창을 닫으면 사라지는 쿠키이고, 들어올 때의 IP·브라우저에 묶는다. 한 번에 PC 하나. 상태는 문이 켜져 있는 동안만(다시 켜면 끝)
  let guest = null; // { by, byName, systems, opened, until, tries, reqs: Map(열쇠 해시 → { code, ip, ua, name, at, grant }), session }
  const guestIpOf = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const guestOnly = () => (guest ? guest.systems.filter((id) => !state.hidden.includes(id)) : []);
  const guestEv = () => (guest ? { by: guest.by, systems: guest.systems, until: guest.until, name: guest.session?.name || null, ip: guest.session?.ip || null } : null);
  const guestEnds = (s) => Math.min(s.start + GUEST_MAX_MS, s.last + GUEST_IDLE_MS);
  // 폰 화면에 보일 것(연 폰만 고르고·들이고·끝낸다. 다른 등록 기기에도 열려 있다는 것은 보인다)
  function guestInfo(dev) {
    if (!guest) return null;
    const s = guest.session;
    return { mine: guest.by === dev.id, byName: guest.byName, url: originOf(GUEST_APP), until: guest.until, systems: guest.systems, left: GUEST_TRIES - guest.tries, funnel: guestFunnel(), auto: !!guest.auto,
      waiting: s ? 0 : guest.reqs.size, session: s ? { name: s.name, ip: s.ip, start: s.start, last: s.last, end: guestEnds(s), cur: s.cur } : null };
  }
  function guestOpen(dev, ids) {
    if (guest?.session) return { ok: false, why: '이미 PC가 들어와 있어요. 먼저 끝내 주세요' };
    const vis = new Set(systems().filter((s) => !state.hidden.includes(s.id)).map((s) => s.id));
    const pick = [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter((id) => vis.has(id));
    if (!pick.length) return { ok: false, why: 'PC에서 볼 시스템을 하나 이상 골라 주세요' };
    guest = { by: dev.id, byName: dev.name, systems: pick, opened: now(), until: now() + GUEST_WAIT_MS, tries: 0, reqs: new Map(), session: null, auto: false }; // auto = 폰이 이 접속 동안 PC의 자동 모드를 허락함
    log({ ev: 'guest-open', device: dev.id, systems: pick });
    onGuest('open', guestEv());
    onChange('guest', null);
    return { ok: true };
  }
  function guestEnd(why) {
    if (!guest) return false;
    const g = guest, s = g.session;
    guest = null;
    log({ ev: 'guest-end', why, device: g.by, ...(s ? { name: s.name, ip: s.ip, mins: Math.round((now() - s.start) / 60e3) } : {}) });
    onGuest('end', { why, text: GUEST_WHY[why] || why, by: g.by, had: !!s, name: s?.name || null });
    onChange('guest', null);
    return true;
  }
  function guestTick() {
    if (!guest) return;
    const s = guest.session;
    if (s) { if (now() - s.start > GUEST_MAX_MS) guestEnd('max'); else if (now() - s.last > GUEST_IDLE_MS) guestEnd('idle'); return; }
    if (now() > guest.until) return guestEnd('wait');
    for (const [k, r] of guest.reqs) if (now() - r.at > GUEST_WAIT_MS) guest.reqs.delete(k);
  }
  const gTimer = setInterval(guestTick, 15e3);
  gTimer.unref?.();
  // 폰에서 숫자를 넣음: 틀리면 센다(5번이면 닫는다)
  function guestFind(dev, code) {
    if (!guest || guest.by !== dev.id || guest.session) return { status: 409, body: { ok: false, why: guest?.session ? '이미 PC가 들어와 있어요' : 'PC 접속이 열려 있지 않아요', closed: !guest } };
    guestTick();
    if (!guest) return { status: 409, body: { ok: false, why: GUEST_WHY.wait, closed: true } };
    const c = String(code ?? '').replace(/\D/g, '');
    const hit = c.length === 6 ? [...guest.reqs].find(([, r]) => r.code === c) : null;
    if (hit) return { hit };
    guest.tries++;
    const left = GUEST_TRIES - guest.tries;
    log({ ev: 'guest-wrong', device: dev.id, left });
    if (left <= 0) { guestEnd('tries'); return { status: 403, body: { ok: false, why: GUEST_WHY.tries, closed: true } }; }
    onChange('guest', null);
    return { status: 400, body: { ok: false, why: `숫자가 맞지 않아요 · ${left}번 남았어요`, left } };
  }
  function guestAdmit(dev, code) {
    const f = guestFind(dev, code);
    if (!f.hit) return f;
    const [, r] = f.hit, key = crypto.randomBytes(32).toString('base64url');
    guest.session = { hash: sha(key), ip: r.ip, ua: r.ua, name: r.name, start: now(), last: now(), cur: null };
    guest.reqs = new Map([[f.hit[0], { ...r, grant: key }]]); // 다른 기다림은 버린다. 열쇠는 PC가 다음에 물을 때 한 번 받아 간다
    log({ ev: 'guest-in', device: dev.id, name: r.name, ip: r.ip });
    onGuest('in', guestEv());
    onChange('guest', null);
    return { status: 200, body: { ok: true, name: r.name } };
  }
  // PC의 요청: 들어온 PC면 그 접속(IP·브라우저가 다르면 열쇠를 훔친 것으로 보고 끝낸다)
  function guestSessionOf(req, ctx) {
    const s = guest?.session, key = cookieOf(req.headers.cookie, GKEY);
    if (!s || !key || sha(key) !== s.hash) return null;
    if (s.ip !== ctx.ip || s.ua !== String(req.headers['user-agent'] || '')) { log({ ev: 'guest-mismatch', ip: ctx.ip, was: s.ip }); guestEnd('mismatch'); return null; }
    if (now() - s.start > GUEST_MAX_MS) { guestEnd('max'); return null; }
    if (now() - s.last > GUEST_IDLE_MS) { guestEnd('idle'); return null; }
    return s;
  }
  // 아직 안 들어온 PC: 이 브라우저의 기다림(없으면 만든다). 한 IP에 셋, 모두 30개까지(넘으면 오래된 것부터 버린다)
  function guestReqOf(req, ctx, res = null) {
    const make = !!res;
    const key = cookieOf(req.headers.cookie, GREQ), ua = String(req.headers['user-agent'] || '');
    let r = key ? guest.reqs.get(sha(key)) : null;
    if (r && (r.ip !== ctx.ip || r.ua !== ua)) r = null;
    if (r || !make) return r;
    const old = (ip) => [...guest.reqs].filter(([, x]) => !ip || x.ip === ip).sort((a, b) => a[1].at - b[1].at);
    for (let o = old(ctx.ip); o.length >= 3; o.shift()) guest.reqs.delete(o[0][0]);
    for (let o = old(null); o.length >= 30; o.shift()) guest.reqs.delete(o[0][0]);
    const k = crypto.randomBytes(32).toString('base64url');
    let code;
    do code = String(crypto.randomInt(0, 1e6)).padStart(6, '0'); while ([...guest.reqs.values()].some((x) => x.code === code));
    r = { code, ip: ctx.ip, ua, name: deviceName(ua), at: now(), grant: null };
    guest.reqs.set(sha(k), r);
    res.setHeader('Set-Cookie', `${GREQ}=${k}; Path=/; Secure; HttpOnly; SameSite=Strict`); // 창을 닫으면 사라진다(Max-Age 없음)
    log({ ev: 'guest-req', ip: ctx.ip, name: r.name });
    onChange('guest', null);
    return r;
  }

  // ---------- 응답 ----------
  const originOf = (port) => `https://${host()}${port ? ':' + port : ''}`;
  const SEC = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'none'; base-uri 'none'" };
  function json(res, status, body) {
    res.writeHead(status, { ...SEC, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }
  function page(res, status, title, body) {
    res.writeHead(status, { ...SEC, 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><title>${esc(title)}</title>
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Garden"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>:root{--bg:#F5F6F8;--surface:#fff;--ink:#14171c;--ink-2:#4b5361;--line:#e3e6ea;--accent:#3B5BDB;--warn:#c4483b}
@media (prefers-color-scheme: dark){:root{--bg:#101216;--surface:#181B21;--ink:#eef0f3;--ink-2:#a3aab5;--line:#2a2f37;--accent:#7b93f0;--warn:#ef8a7d}}
.mac{font-size:14px}.warn{color:var(--warn);font-weight:600}
*{box-sizing:border-box;margin:0}body{background:var(--bg);color:var(--ink-2);font:15px/1.6 -apple-system,BlinkMacSystemFont,sans-serif;padding:max(24px,env(safe-area-inset-top)) 20px 32px;word-break:keep-all}
h1{color:var(--ink);font-size:22px;margin:8px 0 10px}p{margin:8px 0}a{color:var(--accent)}
button{font:600 16px/1 inherit;min-height:48px;padding:0 20px;border-radius:12px;border:0;background:var(--accent);color:#fff;margin-top:14px}
.code{font:700 44px/1 ui-monospace,Menlo,monospace;letter-spacing:.12em;color:var(--ink);margin:18px 0 6px}
form{display:flex;flex-direction:column;gap:10px;margin-top:14px}.pin{font:700 34px/1 ui-monospace,Menlo,monospace;letter-spacing:.3em;text-align:center;padding:14px 8px;border-radius:14px;border:1px solid var(--line);background:var(--surface);color:var(--ink);width:100%}form button{margin-top:0}#msg{color:var(--warn);font-weight:600}
ul{list-style:none;padding:0;margin:16px 0}li a{display:flex;min-height:48px;align-items:center;padding:0 16px;background:var(--surface);border:1px solid var(--line);border-radius:12px;margin-bottom:8px;color:var(--ink);text-decoration:none;font-weight:600}</style>
</head><body>${body}</body></html>`);
  }

  function deny(req, res, ctx, reason, status, msg, extra = '') {
    const k = `${reason}|${ctx.ip}|${ctx.path}`;
    if (now() - (denyLast.get(k) || 0) > 5000) { // 같은 거절이 몰려도 5초에 한 줄만
      denyLast.set(k, now());
      if (denyLast.size > 500) denyLast.clear();
      log({ ev: 'deny', reason, status, method: req.method, host: req.headers.host || null, path: ctx.path, ip: ctx.ip, login: ctx.login || null, origin: req.headers.origin || null });
    }
    if (isNav(req)) return page(res, status, 'Garden', `<h1>들어갈 수 없어요</h1><p>${esc(msg)}</p>${extra}`);
    return json(res, status, { error: msg });
  }

  function readBody(req, max) {
    return new Promise((resolve, reject) => {
      const parts = [];
      let n = 0;
      req.on('data', (d) => { n += d.length; if (n > max) { reject(new Error('too big')); req.destroy(); } else parts.push(d); });
      req.on('end', () => resolve(Buffer.concat(parts)));
      req.on('error', reject);
    });
  }

  // 폰 첫 화면의 데이터(3단계): 맥 독 순서·그룹, 이름·주소·아이콘·켜짐, Claude 현황, 맥 상태. 숨긴 시스템은 뺀다.
  // only = PC 접속에서 폰이 고른 시스템만(터미널은 없고, 시스템 화면 주소는 손님 입구의 10000 하나)
  async function homeJson(dev, only) {
    const hide = new Set(state.hidden), pick = (id) => !hide.has(id) && (!only || only.includes(id));
    const vis = new Map(systems().filter((s) => pick(s.id)).map((s) => [s.id, s]));
    const info = homeInfo() || {}, st = macState();
    const sec = (info.sections || [{ name: null, ids: [...vis.keys()] }]).map((x) => ({ name: x.name, ids: x.ids.filter((id) => vis.has(id)) })).filter((x) => x.ids.length);
    const listed = new Set(sec.flatMap((x) => x.ids)), more = [...vis.keys()].filter((id) => !listed.has(id));
    if (more.length) sec.push({ name: null, ids: more });
    const icon = (id) => { const i = info.icons?.[id]; return i?.url && /^data:image\//.test(i.url) ? { url: i.url } : i?.emoji ? { emoji: String(i.emoji).slice(0, 4) } : null; };
    // Claude 현황은 앱이 꺼져 있어도 문이 만든다. 터미널은 서버형이 아닌 시스템에도 있어서 숨긴 것만 뺀다(이름·아이콘은 others)
    const claudeRows = (info.claude || []).filter((r) => pick(r.id));
    const termRows = terms && !only ? (await terms.list().catch(() => [])).filter((t) => !hide.has(t.sys)) : [];
    const others = {};
    for (const x of [...claudeRows.map((r) => ({ id: r.id, name: r.name })), ...termRows.map((t) => ({ id: t.sys, name: t.name }))]) if (!vis.has(x.id)) others[x.id] = { name: x.name, icon: icon(x.id) };
    return {
      device: dev.name, mac: st.mac || null, guard: st.guard || null, mode: st.mode || null, app: !!info.app,
      claude: claudeRows, others, usage: usage ? (usage.tick(), usage.info()) : null,
      jobFails: (info.jobFails || []).filter((f) => pick(f.id)).map((f) => ({ ...f, icon: icon(f.id) })), // 정기 작업이 실패한 시스템(출력 끝 포함, 보기만)
      terms: termRows.map((t) => ({ sys: t.sys, claude: t.claude, held: !t.hold ? 'mac' : t.hold.dev === dev.id ? 'me' : t.hold.name })),
      sections: sec,
      systems: Object.fromEntries([...vis.values()].map((s) => { const h = holderOf(s.id); return [s.id, { name: s.name, url: originOf(only ? GUEST_SYS : s.port) + '/', icon: icon(s.id), on: info.on?.[s.id] ?? null, status: info.status?.[s.id] || null, held: !h ? null : h.who === 'ext:' + dev.id ? 'me' : h.who === 'mac' ? 'mac' : h.name }]; })),
    };
  }
  // 폰 터미널 파일(xterm·글꼴·marked)과 홈 화면 아이콘: 폰 입구와 손님 입구가 같이 쓴다
  async function sendAsset(req, res, p) {
    const a = termAssets[p.slice('/garden/x/'.length)];
    let buf = null;
    if (a?.[0]) try { buf = await fsp.readFile(a[0]); } catch {}
    if (!buf) return json(res, 404, { error: '없는 파일이에요' });
    res.writeHead(200, { ...SEC, 'Content-Type': a[1], 'Cache-Control': 'private, max-age=2592000, immutable', 'Content-Length': buf.length });
    return res.end(req.method === 'HEAD' ? undefined : buf);
  }
  function sendIcon(req, res) {
    if (touchIcon && iconBuf === undefined) try { iconBuf = fs.readFileSync(touchIcon); } catch { iconBuf = null; }
    if (!iconBuf) { res.writeHead(204, SEC); return res.end(); }
    res.writeHead(200, { ...SEC, 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400', 'Content-Length': iconBuf.length });
    return res.end(req.method === 'HEAD' ? undefined : iconBuf);
  }
  const ICON_PATH = /^\/(apple-touch-icon[\w-]*\.png|favicon\.ico)$/;
  // 폰 화면 HTML의 CSP: 대시보드는 틀(frame)로(frameSrc), 터미널 파일은 /garden/x/, 채팅 사진은 blob:으로 줄인다
  function shellCsp(frameSrc) {
    return SEC['Content-Security-Policy'].replace("default-src 'none';", `default-src 'none'; frame-src ${frameSrc}; manifest-src 'self'; font-src 'self';`)
      .replace("script-src 'unsafe-inline'", "script-src 'self' 'unsafe-inline'").replace("style-src 'unsafe-inline'", "style-src 'self' 'unsafe-inline'") // 폰 터미널의 xterm·글꼴(/garden/x/)
      // 채팅 사진: 고른·붙여 넣은 사진을 줄이려고 blob: 그림으로 읽는다(없으면 막혀 '이 사진은 읽지 못했어요', 2026-12-15 사용자 피드백). blob:은 이 화면의 스크립트만 만든다
      .replace("img-src 'self' data:", "img-src 'self' data: blob:").replace("connect-src 'self'", "connect-src 'self' blob: data:");
  }

  // 폰 채팅(원격 접속 6-2b): 맥 채팅과 같은 대화를 보고 이어 쓴다. 보기는 그대로, 보내기·허락·옮기기는 Face ID.
  // only = PC 접속: 폰이 고른 시스템만, 읽기만(1단계)
  async function chatRoute(req, res, ctx, p, dev, only) {
    const q = new URL(req.url, 'http://x').searchParams, sid = q.get('sys');
    const known = only ? only.includes(sid) && systems().some((s) => s.id === sid) : systems().some((s) => s.id === sid) || (await terms?.list?.().catch(() => []))?.some((t) => t.sys === sid);
    if (!chat || !sid || !known || state.hidden.includes(sid)) return json(res, 404, { ok: false, why: '없는 시스템이에요' });
    const rel = (d) => (d.by !== 'phone' ? 'mac' : d.dev === dev.id ? 'me' : d.devName || '다른 기기');
    // pc = PC 접속이 띄운 claude, answer = 이 폰이 그 PC 접속을 열어 허락·멈추기를 할 수 있음
    const st = (d) => (d && !d.gone ? { hk: d.hk, sid: d.sid, busy: d.busy, wait: !!d.wait, by: rel(d), ...(d.dev === 'guest' ? { pc: true, answer: !only && guest?.by === dev.id } : {}) } : d);
    if (req.method === 'GET' && p === '/garden/chat/list') {
      const r = await chat.list(sid).catch(() => null);
      if (!r) return json(res, 404, { ok: false, why: '없는 시스템이에요' });
      return json(res, 200, { ...r, convs: r.convs.map((c) => ({ ...c, live: c.live ? st(c.live) : null })) });
    }
    if (req.method === 'GET' && p === '/garden/chat/term') return json(res, 200, { term: await chat.termOf(sid).catch(() => null) });
    // 컨텍스트 % 분모(자동 요약 창): 보기라 Face ID는 묻지 않는다. 처음엔 /context를 돌려 약 3초
    if (req.method === 'GET' && p === '/garden/chat/ctx') return json(res, 200, { win: (await chat.ctxWin?.(sid, q.get('model'), Number(q.get('tokens')) || 0).catch(() => null)) || null });
    if (req.method === 'GET' && p === '/garden/chat/history') {
      const h = chat.history(sid, q.get('sid'));
      return h ? json(res, 200, { items: h }) : json(res, 404, { ok: false, why: '대화 기록이 없어요' });
    }
    // 도는 대화의 지난 출력(init) 뒤로 이어지는 출력을 흘려 준다(SSE)
    if (req.method === 'GET' && p === '/garden/chat/stream') {
      let ready = false;
      const pend = [];
      const sendEv = (ev, d) => { if (!res.writableEnded && !res.destroyed) res.write(`event: ${ev}\ndata: ${JSON.stringify(d ?? null)}\n\n`); };
      const out = (ev, d) => sendEv(ev, ev === 'state' ? st(d) : d);
      const c = await chat.open(sid, (ev, d) => (ready ? out(ev, d) : pend.push([ev, d])));
      if (req.destroyed || res.destroyed) { c.off(); return; }
      res.writeHead(200, { ...SEC, 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
      sendEv('init', { procs: c.procs.map(st), events: c.events });
      ready = true;
      for (const [ev, d] of pend) out(ev, d);
      const ka = setInterval(() => { if (!res.destroyed) res.write(': k\n\n'); }, 20000);
      log({ ev: 'chat', sys: sid, device: dev.id });
      let done = false;
      const end = () => { if (done) return; done = true; clearInterval(ka); c.off(); };
      req.on('close', end);
      res.on('close', end);
      return;
    }
    // 말풍선의 사진(기록의 내 메시지)·답 속 그림(맥 파일). 보기라 Face ID는 묻지 않는다. SVG가 주소로 직접 열려도 스크립트가 돌지 않게 sandbox
    if (req.method === 'GET' && (p === '/garden/chat/img' || p === '/garden/chat/file')) {
      const r = p === '/garden/chat/img' ? await Promise.resolve(chat.image?.(sid, q.get('sid'), q.get('u'), q.get('n'))).catch(() => null)
        : await Promise.resolve(chat.file?.(sid, q.get('sid'), q.get('p'))).catch(() => null);
      if (!r) return json(res, 404, { ok: false, why: '그림을 찾지 못했어요' });
      res.writeHead(200, { ...SEC, 'Content-Type': r.type, 'Content-Length': r.data.length, 'Cache-Control': 'private, max-age=600', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" });
      return res.end(r.data);
    }
    if (req.method === 'POST' && ['/garden/chat/send', '/garden/chat/reply', '/garden/chat/stop', '/garden/chat/fromterm', '/garden/chat/toterm'].includes(p)) {
      // PC 접속(2단계, 2026-12-23): 보내기·멈추기(PC가 띄운 것만)·질문/계획 카드에 답하기만. 도구 허락은 폰에서(agent reply가 다시 막는다), 대화 옮기기는 없다
      if (only && (p === '/garden/chat/fromterm' || p === '/garden/chat/toterm')) return json(res, 403, { ok: false, why: 'PC에서는 대화를 옮길 수 없어요' });
      let body = null;
      try { body = JSON.parse((await readBody(req, p === '/garden/chat/send' ? 8 * 1024 * 1024 : 64 * 1024)).toString('utf8') || '{}'); } catch { return json(res, 400, { ok: false, why: '읽지 못했어요' }); }
      // 내가 띄운 대화를 멈추는 것만 묻지 않는다(급할 때). 나머지는 맥에 일을 시키는 것이라 Face ID.
      // PC는 들일 때 폰에서 Face ID를 받았다(PC에는 패스키가 없다). opener = PC 접속을 연 폰: PC가 띄운 claude의 허락·멈추기를 그 폰이 한다
      const own = p === '/garden/chat/stop' && chat.procOf(sid, String(body.hk || ''))?.dev === dev.id;
      const opener = !only && guest?.by === dev.id;
      if (only) { if (p === '/garden/chat/stop' && !own) return json(res, 403, { ok: false, why: '다른 곳에서 진행 중인 차례예요' }); }
      else if (!own && !unlocked(dev)) return json(res, 401, { ok: false, verify: true, why: 'Face ID로 확인해 주세요' });
      const fail = () => ({ ok: false, why: '맥에 닿지 못했어요' });
      if (p === '/garden/chat/send') {
        if (body.perm === 'bypassPermissions') return json(res, 400, { ok: false, why: '폰에서는 권한 무시 모드를 쓸 수 없어요' });
        // 자동(Claude Code가 허락을 스스로 정함)은 폰이 이 접속에 허락했을 때만(그동안 허락이 폰으로 오지 않는다)
        if (only && !['acceptEdits', 'plan', 'manual', ...(guest?.auto ? ['auto'] : [])].includes(String(body.perm || 'acceptEdits'))) return json(res, 400, { ok: false, why: body.perm === 'auto' ? '자동 모드는 PC 접속을 연 폰에서 허락해야 써요' : 'PC에서는 이 모드를 쓸 수 없어요' });
        const r = await chat.send(sid, body.sid ? String(body.sid) : null, body.text, dev, body.perm ? String(body.perm) : 'acceptEdits', Array.isArray(body.images) ? body.images : []).catch(fail);
        if (r.ok) log({ ev: 'chat-send', sys: sid, device: dev.id, ...(body.images?.length ? { pics: body.images.length } : {}) });
        return json(res, 200, r);
      }
      if (p === '/garden/chat/reply') {
        const r = await chat.reply(sid, String(body.hk || ''), String(body.rq || ''), !!body.allow, body.answers, body.message, dev, opener).catch(fail);
        if (r.ok) log({ ev: 'chat-reply', sys: sid, device: dev.id, tool: r.tool, allow: !!body.allow });
        return json(res, 200, r);
      }
      if (p === '/garden/chat/stop') return json(res, 200, await chat.stop(sid, String(body.hk || ''), dev, opener).catch(fail));
      if (p === '/garden/chat/fromterm') {
        const r = await chat.fromTerm(sid, dev).catch(fail);
        if (r.ok) log({ ev: 'chat-move', sys: sid, device: dev.id, to: 'chat' });
        return json(res, 200, r);
      }
      const r = await chat.toTerm(sid, String(body.sid || ''), dev, body.cols, body.rows, !!body.dark).catch(fail);
      if (r.ok && !r.already) log({ ev: 'chat-move', sys: sid, device: dev.id, to: 'term' });
      return json(res, 200, r);
    }
    return json(res, 404, { error: '없는 요청이에요' });
  }

  // ---------- 문 자체의 화면(443): 첫 화면·기기 등록 ----------
  async function doorRoute(req, res, ctx, dev) {
    const p = ctx.path;
    // 폰에서 맥에 뜬 숫자 6자리를 넣는다
    if (req.method === 'POST' && p === '/garden/pair') {
      if (dev) return json(res, 409, { error: '이미 등록된 기기예요' });
      let body = null;
      try { body = JSON.parse((await readBody(req, 512)).toString('utf8') || '{}'); } catch { return json(res, 400, { error: '숫자를 읽지 못했어요' }); }
      const r = pairTry(req, ctx, res, body);
      return json(res, r.status, r.body);
    }
    // 등록 화면이 2초마다 묻는다: 맥에서 '새 기기 연결'을 눌렀나(누르면 숫자 입력칸이 뜬다)
    if (req.method === 'GET' && p === '/garden/pair/open') return json(res, 200, { open: pairOpen(), registered: !!dev });
    if (req.method === 'GET' && p === '/') {
      if (!dev) return page(res, 200, 'Garden', PAIR_PAGE);
      log({ ev: 'open', sys: null, path: p, device: dev.id });
      const hide = new Set(state.hidden);
      const shell = phoneHtml();
      if (shell) {
        // 폰 화면(3단계): 대시보드는 이 화면 안의 틀(iframe)에 띄운다(홈 화면 앱은 다른 포트로 넘어가면 앱 밖 브라우저로 열어서)
        res.writeHead(200, { ...SEC, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': shellCsp(`https://${host()}:*`) });
        return res.end(shell);
      }
      const items = systems().filter((s) => !hide.has(s.id)).map((s) => `<li><a href="${esc(originOf(s.port))}/">${esc(s.name)}</a></li>`).join('');
      return page(res, 200, 'Garden', `<h1>Garden</h1><p>${esc(dev.name)}에서 보고 있어요.</p>${macLine()}<ul>${items}</ul>`);
    }
    // 폰 첫 화면의 데이터(3단계). 등록한 기기만. 숨긴 시스템은 뺀다
    if (req.method === 'GET' && p === '/garden/home') {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      return json(res, 200, { ...(await homeJson(dev, null)), guest: guestInfo(dev) });
    }
    // 플랜 사용량: 폰에서 카드를 열 때. fresh(30초 이상) 안에 읽은 값이면 그대로, 아니면 다시 읽고(약 4초) 끝나면 답한다. 보기만이라 Face ID는 묻지 않는다
    if (req.method === 'GET' && p === '/garden/usage') {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      if (!usage) return json(res, 404, { error: '없어요' });
      const ms = Math.max(30e3, Number(new URL(req.url, 'http://x').searchParams.get('fresh')) || 0);
      return json(res, 200, await usage.want(ms));
    }
    // 맥 상태(덮개·배터리·열·안전장치). 등록한 기기만. 3단계 폰 화면이 쓴다
    if (req.method === 'GET' && p === '/garden/status') {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      const st = macState();
      return json(res, 200, { mac: st.mac || null, guard: st.guard || null });
    }
    // 폰 화면이 시스템을 열어 둔 동안 1분마다 "보는 중"(요청 없이 읽기만 해도 서버를 켜 두게). 답 = 아직 이 기기가 잡고 있나(맥으로 넘어갔으면 폰 화면을 닫는다)
    if (req.method === 'POST' && p === '/garden/seen') {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      const id = new URL(req.url, 'http://x').searchParams.get('sys');
      if (!id || !systems().some((s) => s.id === id) || state.hidden.includes(id)) return json(res, 404, { held: false });
      const h = holderOf(id);
      if (!h || h.who === 'ext:' + dev.id) lastUse.set(id, now());
      return json(res, 200, { held: !h || h.who === 'ext:' + dev.id, by: h && h.who !== 'ext:' + dev.id ? h.name : null });
    }
    // 폰에서 시스템을 열 때 먼저 잡는다(한 시스템은 한 곳에서만). force = '여기서 열기'
    if (req.method === 'POST' && p === '/garden/claim') {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      const q = new URL(req.url, 'http://x').searchParams, id = q.get('sys');
      if (!id || !systems().some((s) => s.id === id) || state.hidden.includes(id)) return json(res, 404, { ok: false });
      const r = claim(id, dev.id, dev.name, q.get('force') === '1');
      // 잡은 순간부터 '보는 중'(5분): 안 그러면 넘겨받자마자 맥이 묻지도 않고 되가져갔다(2026-11-25 사용자 피드백: 오래 '넘어갔어요' 화면에 있다가 '여기서 다시 열기'를 눌러도 안 넘어옴)
      if (r?.ok) lastUse.set(id, now());
      return json(res, 200, r);
    }
    // 폰에서 끄기(시스템 화면 위 바의 버튼). 출처(443)는 위에서 확인했다. 다시 열면 문이 다시 켠다
    if (req.method === 'POST' && p === '/garden/stop') {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      const q = new URL(req.url, 'http://x').searchParams, id = q.get('sys');
      if (!id || !systems().some((s) => s.id === id)) return json(res, 404, { ok: false, why: '없는 시스템이에요' });
      const r = await stop(id, q.get('confirm') === '1');
      if (r?.ok) { lastUse.delete(id); log({ ev: 'stop', sys: id, device: dev.id }); }
      return json(res, 200, r || { ok: false });
    }
    // ---------- Face ID(패스키) ----------
    if (req.method === 'POST' && p === '/garden/verify/options') {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      const c = crypto.randomBytes(32).toString('base64url'), w = want(c), mins = Math.round(verifyMs() / 60e3);
      if (!dev.passkey) {
        challenges.set(dev.id, { c, kind: 'create', exp: now() + 5 * 60e3 });
        return json(res, 200, { register: true, left: leftOf(dev), mins, publicKey: {
          challenge: c, rp: { name: 'Garden', id: w.rpId }, user: { id: Buffer.from(dev.id).toString('base64url'), name: dev.name, displayName: dev.name },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' }, attestation: 'none', timeout: 60000,
        } });
      }
      challenges.set(dev.id, { c, kind: 'get', exp: now() + 5 * 60e3 });
      return json(res, 200, { register: false, left: leftOf(dev), mins, publicKey: { challenge: c, rpId: w.rpId, allowCredentials: [{ type: 'public-key', id: dev.passkey.id }], userVerification: 'required', timeout: 60000 } });
    }
    if (req.method === 'POST' && (p === '/garden/passkey/register' || p === '/garden/verify')) {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      const reg = p === '/garden/passkey/register', ch = challenges.get(dev.id);
      challenges.delete(dev.id); // 한 번만 쓴다
      let body = null;
      try { body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}'); } catch { return json(res, 400, { ok: false, why: '읽지 못했어요' }); }
      if (!ch || ch.exp < now() || ch.kind !== (reg ? 'create' : 'get')) return json(res, 400, { ok: false, why: '확인 요청이 오래됐어요. 다시 해 주세요' });
      if (reg && dev.passkey) return json(res, 409, { ok: false, why: '이미 패스키가 있어요' }); // 바꾸려면 맥에서 이 기기를 끊고 다시 연결
      try {
        if (reg) dev.passkey = webauthn.register(body, want(ch.c));
        else dev.passkey.signCount = webauthn.assert(body, want(ch.c), dev.passkey);
      } catch (e) {
        log({ ev: 'verify-fail', device: dev.id, why: e.message });
        return json(res, 400, { ok: false, why: 'Face ID 확인에 실패했어요' });
      }
      save();
      unlockedUntil.set(dev.id, now() + verifyMs());
      log({ ev: reg ? 'passkey' : 'verify', device: dev.id });
      if (reg) onChange('devices', listDevices());
      return json(res, 200, { ok: true, left: leftOf(dev) });
    }
    // ---------- 알림(웹 푸시, 원격 접속 6-4): 폰이 구독을 맡기고, 문이 'Claude가 허락을 기다려요·끝났어요'를 보낸다 ----------
    // 서비스 워커: 알림을 띄우고, 누르면 그 대화를 연다. 페이지를 저장하지 않는다(fetch를 가로채지 않음: 옛 화면이 남지 않게)
    if ((req.method === 'GET' || req.method === 'HEAD') && p === '/sw.js') {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      res.writeHead(200, { ...SEC, 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(req.method === 'HEAD' ? undefined : SW_JS);
    }
    if (req.method === 'GET' && p === '/garden/push/key') {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      return json(res, 200, { key: pushKey(), on: !!dev.push });
    }
    if (req.method === 'POST' && (p === '/garden/push/subscribe' || p === '/garden/push/unsubscribe')) {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      if (p === '/garden/push/unsubscribe') { delete dev.push; save(); log({ ev: 'push-off', device: dev.id }); onChange('devices', listDevices()); return json(res, 200, { ok: true }); }
      let body = null;
      try { body = JSON.parse((await readBody(req, 4096)).toString('utf8') || '{}'); } catch { return json(res, 400, { ok: false, why: '읽지 못했어요' }); }
      const ep = String(body.endpoint || ''), k = body.keys || {};
      // 알려진 푸시 서버만: 문이 아무 주소로나 요청을 보내지 않게
      if (!webpush.allowedEndpoint(ep) || ep.length > 1024 || typeof k.p256dh !== 'string' || typeof k.auth !== 'string' || Buffer.from(k.p256dh, 'base64url').length !== 65 || Buffer.from(k.auth, 'base64url').length < 16) return json(res, 400, { ok: false, why: '알림 구독을 읽지 못했어요' });
      dev.push = { endpoint: ep, keys: { p256dh: k.p256dh, auth: k.auth } };
      save();
      log({ ev: 'push-on', device: dev.id });
      onChange('devices', listDevices());
      onPushOn({ id: dev.id, name: dev.name, sub: dev.push }); // 켰다는 알림을 바로 하나(되는지 바로 안다)
      return json(res, 200, { ok: true });
    }
    // 받을 알림(2026-12-25 사용자 요청: 알림 스위치 하나로는 Claude 알림과 시스템 알림을 함께 받거나 함께 끄기만 됐다): 기기마다 끈 것만 적는다
    // wait = Claude가 허락·답을 기다릴 때, done = 끝났을 때, sys:<시스템> = 그 시스템이 보내는 알림(예정 알림·정기 작업). 적지 않은 것(새 시스템 포함)은 받는다.
    // 내 기기의 알림 고르기라 Face ID는 묻지 않는다. senders = 알림을 보내는 시스템(외부 기기에서 숨긴 시스템은 폰으로 안 보내 뺀다)
    if (p === '/garden/push/prefs' && (req.method === 'GET' || req.method === 'POST')) {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      if (req.method === 'POST') {
        let body = null;
        try { body = JSON.parse((await readBody(req, 16384)).toString('utf8') || '{}'); } catch { return json(res, 400, { ok: false, why: '읽지 못했어요' }); }
        const off = Array.isArray(body.off) ? [...new Set(body.off.filter((x) => typeof x === 'string' && PUSH_KIND.test(x)))].slice(0, 100) : null;
        if (!off) return json(res, 400, { ok: false, why: '읽지 못했어요' });
        if (off.length) dev.pushOff = off; else delete dev.pushOff;
        save();
      }
      let list = [];
      try { list = senders().filter((x) => !state.hidden.includes(x.id)); } catch {}
      return json(res, 200, { ok: true, on: !!dev.push, off: dev.pushOff || [], senders: list });
    }
    // 폰이 그 시스템의 Claude 화면(채팅·터미널)을 보고 있음(5초마다): 그동안은 그 시스템 알림을 보내지 않는다
    if (req.method === 'POST' && p === '/garden/look') {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      const id = new URL(req.url, 'http://x').searchParams.get('sys');
      if (id && id.length < 200) looking.set(`${dev.id}|${id}`, now());
      return json(res, 200, { ok: true });
    }
    // ---------- 폰 터미널(원격 접속 6-2a): 맥의 Garden 터미널을 보고, '여기서 이어 하기'로 이어 쓴다 ----------
    if ((req.method === 'GET' || req.method === 'HEAD') && p.startsWith('/garden/x/')) {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      return sendAsset(req, res, p);
    }
    if (p.startsWith('/garden/term/')) {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      const tid = new URL(req.url, 'http://x').searchParams.get('sys');
      if (!terms || !tid || state.hidden.includes(tid)) return json(res, 404, { error: '터미널이 없어요' });
      const rel = (h) => (!h ? 'mac' : h.dev === dev.id ? 'me' : h.name);
      // 지난 화면(init) 뒤로 이어지는 출력을 흘려 준다(SSE). 출력은 30ms씩 모아서(Claude Code는 진행 표시를 0.05초마다 다시 그린다)
      if (req.method === 'GET' && p === '/garden/term/stream') {
        let ready = false, pend = '', flushT = null;
        const q = [];
        const sendEv = (ev, d) => { if (!res.writableEnded && !res.destroyed) res.write(`event: ${ev}\ndata: ${JSON.stringify(d ?? null)}\n\n`); };
        const flush = () => { flushT = null; if (pend) { const d = pend; pend = ''; sendEv('d', d); } };
        const out = (ev, d) => {
          if (ev === 'data') { pend += d; if (!flushT) flushT = setTimeout(flush, 30); return; }
          flush();
          sendEv(ev, ev === 'held' ? rel(d) : d);
        };
        const t = await terms.open(tid, (ev, d) => (ready ? out(ev, d) : q.push([ev, d])));
        if (!t) return json(res, 404, { error: '터미널이 없어요' });
        if (req.destroyed || res.destroyed) { t.off(); return; }
        res.writeHead(200, { ...SEC, 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
        sendEv('init', { cols: t.cols, rows: t.rows, replay: t.replay, held: rel(t.hold) });
        ready = true;
        for (const [ev, d] of q) out(ev, d);
        const ka = setInterval(() => { if (!res.destroyed) res.write(': k\n\n'); }, 20000); // 중간(Tailscale)에서 조용한 연결을 끊지 않게
        log({ ev: 'term', sys: tid, device: dev.id });
        let done = false;
        const end = () => { if (done) return; done = true; clearInterval(ka); clearTimeout(flushT); t.off(); };
        req.on('close', end);
        res.on('close', end);
        return;
      }
      if (req.method === 'POST' && (p === '/garden/term/take' || p === '/garden/term/input' || p === '/garden/term/start')) {
        let body = null;
        try { body = JSON.parse((await readBody(req, 80 * 1024)).toString('utf8') || '{}'); } catch { return json(res, 400, { ok: false, why: '읽지 못했어요' }); }
        // Face ID(6-3): 맥의 셸에 입력하게 되는 일이라 확인한 상태여야 한다. 이미 이 기기가 쓰는 터미널의 크기만 맞추는 것(키보드가 뜨고 질 때)은 묻지 않는다
        const sizeOnly = p === '/garden/term/take' && body.resize && terms.holder?.(tid)?.dev === dev.id;
        if (!sizeOnly && !unlocked(dev)) return json(res, 401, { ok: false, verify: true, why: 'Face ID로 확인해 주세요' });
        if (p === '/garden/term/input') return json(res, 200, await terms.write(tid, dev.id, typeof body.data === 'string' ? body.data : '').catch(() => ({ ok: false, why: '맥에 닿지 못했어요' })));
        if (p === '/garden/term/start') { // 꺼져 있으면 여기서 켠다(폰 크기로, 이 기기가 잡는다)
          const r = await (terms.start ? terms.start(tid, dev.id, dev.name, body.cols, body.rows, !!body.dark) : { ok: false, why: '이 Garden은 아직 터미널을 켤 수 없어요' }).catch(() => ({ ok: false, why: '맥에 닿지 못했어요' }));
          if (r.ok) log({ ev: 'term-start', sys: tid, device: dev.id });
          return json(res, 200, r);
        }
        const r = await terms.take(tid, dev.id, dev.name, body.cols, body.rows).catch(() => ({ ok: false, why: '맥에 닿지 못했어요' }));
        if (r.ok && !body.resize) log({ ev: 'term-take', sys: tid, device: dev.id });
        return json(res, 200, r);
      }
      return json(res, 404, { error: '없는 요청이에요' });
    }
    // ---------- 할 일(맥 할 일 패널과 같은 판단, 보기만) ----------
    if (req.method === 'GET' && p === '/garden/tasks') {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      const id = new URL(req.url, 'http://x').searchParams.get('sys');
      if (!tasks || !id || state.hidden.includes(id)) return json(res, 404, { ok: false, why: '없는 시스템이에요' });
      return json(res, 200, await tasks.view(id).catch(() => ({ ok: false, why: '할 일을 읽지 못했어요' })));
    }
    // ---------- 메모(시스템마다 하나, 맥 상단 바 연필 버튼과 같은 파일): 기록 넣기와 같은 보기·적기라 Face ID는 묻지 않는다 ----------
    if (p === '/garden/memo') {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      const id = new URL(req.url, 'http://x').searchParams.get('sys');
      if (!memo || !id || state.hidden.includes(id)) return json(res, 404, { ok: false, why: '없는 시스템이에요' });
      if (req.method === 'GET') return json(res, 200, await memo.get(id).catch(() => ({ ok: false, why: '메모를 읽지 못했어요' })));
      if (req.method === 'POST') {
        let body = null;
        try { body = JSON.parse((await readBody(req, 512 * 1024)).toString('utf8') || '{}'); } catch { return json(res, 400, { ok: false, why: '읽지 못했어요' }); }
        const r = await memo.set(id, body.text, body.base).catch(() => ({ ok: false, why: '저장하지 못했어요' }));
        if (r.ok && body.first) log({ ev: 'memo', sys: id, device: dev.id }); // 적기 시작할 때 한 번만(0.4초마다 저장한다)
        return json(res, 200, r);
      }
    }
    // ---------- 폰의 파일 보기: 채팅 답의 경로 → 그 시스템 파일 입구의 주소(보기라 Face ID는 묻지 않는다) ----------
    if (req.method === 'GET' && p === '/garden/file/url') {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      const q = new URL(req.url, 'http://x').searchParams, id = q.get('sys');
      const fsys = files().find((s) => s.id === id);
      if (!fsys || state.hidden.includes(id)) return json(res, 404, { ok: false, why: '없는 시스템이에요' });
      const ws = fileWant(fsys.root, q.get('p'));
      if (!ws.length) return json(res, 200, { ok: false, why: '열 수 없는 주소예요' });
      let f = null, w = null;
      for (const x of ws) { w = x; f = await fileIn(fsys.root, x.abs); if (f.why !== '파일을 찾지 못했어요') break; }
      if (f.why) return json(res, 200, { ok: false, why: f.why });
      return json(res, 200, { ok: true, url: `${originOf(fsys.port)}/${encRel(f.rel)}${w.hash}`, name: path.basename(f.rel), dir: path.dirname(f.rel) === '.' ? '' : path.dirname(f.rel) });
    }

    // ---------- 폰 채팅(원격 접속 6-2b): 맥 채팅과 같은 대화를 보고 이어 쓴다. 보기는 그대로, 보내기·허락·옮기기는 Face ID ----------
    if (p.startsWith('/garden/chat/')) {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      return chatRoute(req, res, ctx, p, dev, null);
    }
    // ---------- PC 접속: 폰에서 열고(Face ID)·PC 화면의 숫자를 넣어 들이고(Face ID)·끝낸다(묻지 않음) ----------
    if (p === '/garden/guest' || p.startsWith('/garden/guest/')) {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      if (req.method === 'GET' && p === '/garden/guest') return json(res, 200, { ok: true, guest: guestInfo(dev) });
      if (req.method !== 'POST') return json(res, 404, { error: '없는 요청이에요' });
      let body = null;
      try { body = JSON.parse((await readBody(req, 4096)).toString('utf8') || '{}'); } catch { return json(res, 400, { ok: false, why: '읽지 못했어요' }); }
      const done = (status, b) => json(res, status, { ...b, guest: guestInfo(dev) });
      if (p === '/garden/guest/end') { if (guest) guestEnd('phone'); return done(200, { ok: true }); } // 끝내기는 어느 등록 기기에서든(닫는 쪽은 늘 안전하다)
      // 인터넷 주소를 여는 일·PC를 들이는 일은 맥 접근을 넓히는 것이라 Face ID
      if ((p === '/garden/guest/open' || p === '/garden/guest/admit') && !unlocked(dev)) return json(res, 401, { ok: false, verify: true, why: 'Face ID로 확인해 주세요' });
      if (p === '/garden/guest/open') { const r = guestOpen(dev, body.systems); return done(r.ok ? 200 : 400, r); }
      // PC의 자동 모드: 켜기는 연 폰이 Face ID로(접근을 넓히는 일), 끄기는 어느 등록 기기에서든 바로. 접속이 끝나면 함께 꺼진다(새로 열면 꺼진 채로)
      if (p === '/garden/guest/auto') {
        if (!guest?.session) return done(409, { ok: false, why: '들어와 있는 PC가 없어요' });
        if (body.on) {
          if (guest.by !== dev.id) return done(403, { ok: false, why: 'PC 접속을 연 폰에서만 켤 수 있어요' });
          if (!unlocked(dev)) return json(res, 401, { ok: false, verify: true, why: 'Face ID로 확인해 주세요' });
        }
        if (guest.auto !== !!body.on) { guest.auto = !!body.on; log({ ev: 'guest-auto', on: guest.auto, device: dev.id }); onChange('guest', null); }
        return done(200, { ok: true });
      }
      if (p === '/garden/guest/retry') { if (guest?.by === dev.id && !guest.session) onGuest('open', guestEv()); return done(200, { ok: !!guest }); } // Tailscale에서 Funnel을 허락한 뒤 다시
      if (p === '/garden/guest/peek') { const f = guestFind(dev, body.code); if (!f.hit) return done(f.status, f.body); const r = f.hit[1]; return done(200, { ok: true, name: r.name, ip: r.ip, at: r.at }); }
      if (p === '/garden/guest/admit') { const r = guestAdmit(dev, body.code); return done(r.status, r.body); }
      return json(res, 404, { error: '없는 요청이에요' });
    }
    // 홈 화면 앱 정보(이름·아이콘·시작 주소). 열쇠 없이도 준다(그림과 이름뿐)
    if (req.method === 'GET' && p === '/manifest.webmanifest') {
      res.writeHead(200, { ...SEC, 'Content-Type': 'application/manifest+json; charset=utf-8' });
      return res.end(JSON.stringify({ name: 'Garden', short_name: 'Garden', start_url: '/', scope: '/', display: 'standalone', background_color: '#f5f5f2', theme_color: '#f5f5f2', icons: [{ src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png', purpose: 'any' }] }));
    }
    // 홈 화면에 추가할 때 아이폰이 찾는 아이콘(apple-touch-icon*.png). 열쇠 없이도 준다(그림 하나, 내 Tailscale 기기만 닿는다)
    if ((req.method === 'GET' || req.method === 'HEAD') && ICON_PATH.test(p)) return sendIcon(req, res);
    // 모르는 주소로 화면을 열면 첫 화면으로(2026-11-24: Safari가 방문 기록의 옛 시험 주소 /set을 채워 넣어 홈 화면 아이콘이 그 주소로 만들어졌다)
    if (req.method === 'GET' && isNav(req)) { res.writeHead(302, { ...SEC, Location: '/' }); return res.end(); }
    return deny(req, res, ctx, 'not-found', 404, '없는 주소예요');
  }

  // 폰 화면 HTML: 고치면 다음 요청부터(바뀐 시각을 본다)
  let shellCache = { at: 0, html: null };
  // asGuest = PC 접속(같은 화면을 보기만으로: 터미널·메모·보내기·Face ID·알림이 없다)
  function phoneHtml(asGuest = false) {
    if (!phonePage) return null;
    try {
      const m = fs.statSync(phonePage).mtimeMs;
      if (m !== shellCache.at) shellCache = { at: m, html: fs.readFileSync(phonePage, 'utf8') };
      const html = shellCache.html.replaceAll('__XV__', assetVer());
      return asGuest ? html.replace('/*__GUEST__*/false', 'true') : html;
    } catch { return null; }
  }
  // 폰 터미널 파일(xterm·글꼴)은 오래 기억하게 주고(글꼴 4MB), 주소에 버전(파일 시각)을 붙여 바뀌면 새로 받게 한다
  let assetV = { at: 0, v: '0' };
  function assetVer() {
    if (now() - assetV.at < 60e3) return assetV.v;
    let v = 0;
    for (const [f] of Object.values(termAssets)) { try { v = Math.max(v, Math.floor(fs.statSync(f).mtimeMs)); } catch {} }
    assetV = { at: now(), v: v.toString(36) };
    return assetV.v;
  }

  // 폰 첫 화면의 맥 상태 한 줄(+ 안전장치가 걸렸으면 그 이유)
  function macLine() {
    const { mac: m, guard: g } = macState();
    if (!m) return '';
    const parts = [m.lid === 'closed' ? '덮개 닫힘' : m.lid === 'open' ? '덮개 열림' : '',
      m.battery ? `배터리 ${m.battery.pct}%${m.battery.charging ? ' 충전 중' : m.battery.ac ? ' 전원 연결' : ''}` : '',
      HEAT[m.thermal] || '', m.lowPower ? '저전력 모드' : ''].filter(Boolean);
    return `<p class="mac">맥: ${esc(parts.join(' · '))}</p>${g ? `<p class="mac warn">${esc(guardText(g))}</p>` : ''}`;
  }

  // ---------- 시스템으로 넘기기 ----------
  const lastUse = new Map();
  // 폰 화면의 틀 안 시스템 화면 → 폰 화면(443)에 스크롤 방향만 알린다(down·up·top). 어느 요소가 스크롤되든(앱형 화면은 안쪽 칸이 스크롤된다)
  // PC 접속(asGuest)이면 손님 입구 화면(8443)에 알리고, 마우스·키를 쓰면 '쓰는 중'도 알린다(15분 안 쓰면 끝나는 기준. 틀 안의 입력은 바깥 화면이 모른다)
  const frameJs = (to = 'https://' + host(), act = false) => `<script>(()=>{if(parent===window)return;const TO=${JSON.stringify(to)};let last='';const tell=(d)=>{if(d!==last){last=d;parent.postMessage({garden:'scroll',d},TO)}};addEventListener('scroll',(e)=>{const el=e.target===document?document.scrollingElement:e.target;if(!el||el.scrollHeight<=el.clientHeight+4)return;const y=el.scrollTop,p=el.__gy??y;el.__gy=y;if(y<8)tell('top');else if(y-p>6)tell('down');else if(p-y>6)tell('up')},{capture:true,passive:true});${act ? "let la=0;const act=()=>{const t=Date.now();if(t-la>20000){la=t;parent.postMessage({garden:'active'},TO)}};for(const k of ['pointerdown','keydown','wheel','touchstart'])addEventListener(k,act,{capture:true,passive:true});" : ''}})()</script>`;
  // 끊기거나 만료된 기기(PC 접속이면 끝난 접속)가 잡고 있던 것은 아무도 안 잡은 것으로
  const holderAlive = (who) => !who.startsWith('ext:') || (who === 'ext:guest' ? !!guest?.session : devices.list().some((d) => 'ext:' + d.id === who));
  async function proxy(req, res, ctx, sys, dev, asGuest = false) {
    // 한 시스템은 한 곳에서만: 이 기기가 잡지 않았으면 여는 동작(nav)일 때 넘겨받기를 해 보고, 다른 곳이 보고 있으면 막는다.
    // 넘어간 뒤 남은 화면의 요청(저장·신호)은 막는다: 옛 화면이 다른 곳에서 고친 것을 덮어쓰지 않게
    const h0 = holderOf(sys.id);
    const h = h0 && !holderAlive(h0.who) ? null : h0;
    if (!h || h.who !== 'ext:' + dev.id) {
      if (!h || isNav(req)) {
        const c = claim(sys.id, dev.id, dev.name, false);
        if (!c.ok) return deny(req, res, ctx, 'held', 409, `${c.ask}. Garden 첫 화면에서 '여기서 열기'로 열어 주세요`);
      } else return deny(req, res, ctx, 'held', 409, `${h.name}(으)로 넘어갔어요. 여기서 다시 열어 주세요`);
    }
    // PC 접속 1단계는 보기만: 시스템 화면의 저장(기록 넣기 등)은 막는다. 시스템 API가 무엇을 하는지 문은 모른다(정기 수집·AI 실행 등)
    if (asGuest && !['GET', 'HEAD'].includes(req.method)) return deny(req, res, ctx, 'guest-write', 403, 'PC 접속은 아직 보기만 돼요. 저장은 폰이나 맥에서 해 주세요');
    let macPort = null;
    try { macPort = await ensure(sys.id, isNav(req)); } catch {}
    if (macPort?.guard) return deny(req, res, ctx, 'guard', 503, guardText(macPort.guard)); // 열 안전장치(5-2)
    if (macPort?.off) return deny(req, res, ctx, 'off', 503, `${macPort.off}에서 껐어요. 화면을 다시 열면 켜져요`); // 누가 직접 끔: 여는 동작으로만 다시
    if (!macPort) return deny(req, res, ctx, 'server', 502, `${sys.name} 서버를 켜지 못했어요`);
    lastUse.set(sys.id, now());
    const pub = originOf(asGuest ? GUEST_SYS : sys.port), local = `http://localhost:${macPort}`;
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (HOP.includes(k) || k.startsWith('tailscale-') || k.startsWith('x-forwarded-') || k === 'forwarded') continue;
      headers[k] = v;
    }
    headers.host = `localhost:${macPort}`;
    if (headers.origin) headers.origin = local; // ④에서 이 포트의 화면인 것을 확인했다
    if (headers.referer) {
      if (headers.referer === pub || headers.referer.startsWith(pub + '/')) headers.referer = local + headers.referer.slice(pub.length);
      else delete headers.referer;
    }
    const ck = [KEY, GKEY, GREQ].reduce((c, k) => withoutCookie(c, k), headers.cookie); // 열쇠(폰·PC 접속)는 시스템에 넘기지 않는다
    if (ck) headers.cookie = ck; else delete headers.cookie;
    const unsafe = !['GET', 'HEAD'].includes(req.method);
    if (!unsafe && isNav(req)) log({ ev: 'open', sys: sys.id, path: ctx.path, device: dev.id });
    const page = req.method === 'GET' && isNav(req);
    if (page) headers['accept-encoding'] = 'identity'; // 스크롤 알림 코드를 끼우려고 압축 없이 받는다(아래 FRAME_JS)

    const up = http.request({ host: '127.0.0.1', port: macPort, method: req.method, path: req.url, headers }, (pr) => {
      const h = {};
      for (const [k, v] of Object.entries(pr.headers)) if (!HOP.includes(k) || k === 'transfer-encoding') h[k] = v;
      if (h.location) {
        try {
          const u = new URL(h.location, local + '/');
          if (u.origin === local || u.origin === `http://127.0.0.1:${macPort}`) h.location = pub + u.pathname + u.search + u.hash;
        } catch {}
      }
      // 시스템 화면은 Garden 폰 화면(443)의 틀 안에서만 띄울 수 있게(다른 사이트가 틀로 감싸지 못하게)
      h['content-security-policy'] = [...[].concat(h['content-security-policy'] || []), `frame-ancestors 'self' ${asGuest ? originOf(GUEST_APP) : 'https://' + host()}`];
      if (h['set-cookie']) { // 시스템이 열쇠와 같은 이름의 쿠키를 심지 못하게
        h['set-cookie'] = [].concat(h['set-cookie']).filter((c) => ![KEY, GKEY, GREQ].includes(c.split('=')[0].trim()));
        if (!h['set-cookie'].length) delete h['set-cookie'];
      }
      // 시스템 화면(HTML)의 맨 끝에 스크롤 알림 코드를 끼운다: 폰 화면이 위 바를 내릴 때 숨기고 올릴 때 보인다(2026-11-25 사용자 요청).
      // 시스템은 고치지 않는다(맥 Garden이 대시보드에 스크롤바 CSS를 덧입히는 것과 같은 결). 4MB가 넘거나 압축돼 있으면 그대로 넘긴다
      if (page && pr.statusCode === 200 && /text\/html/i.test(String(pr.headers['content-type'] || '')) && !/gzip|br|deflate/i.test(String(pr.headers['content-encoding'] || ''))) {
        const parts = [];
        let n = 0, raw = false;
        const onData = (d) => {
          parts.push(d); n += d.length;
          if (n <= 4e6) return;
          raw = true; pr.off('data', onData); pr.off('end', onEnd);
          if (res.headersSent) return;
          res.writeHead(pr.statusCode, pr.statusMessage, h);
          for (const x of parts) res.write(x);
          pr.pipe(res);
        };
        const onEnd = () => {
          if (raw || res.headersSent) return; // 위쪽이 중간에 끊겼으면 이미 오류 화면을 보냈다
          let body = Buffer.concat(parts).toString('utf8');
          const i = body.toLowerCase().lastIndexOf('</body>');
          const fj = asGuest ? frameJs(originOf(GUEST_APP), true) : frameJs();
          body = i >= 0 ? body.slice(0, i) + fj + body.slice(i) : body + fj;
          const buf = Buffer.from(body, 'utf8');
          delete h['transfer-encoding'];
          h['content-length'] = buf.length;
          res.writeHead(pr.statusCode, pr.statusMessage, h);
          res.end(buf);
        };
        pr.on('data', onData);
        pr.on('end', onEnd);
        return;
      }
      res.writeHead(pr.statusCode, pr.statusMessage, h);
      pr.pipe(res);
      if (unsafe) pr.on('end', () => log({ ev: 'save', sys: sys.id, method: req.method, path: ctx.path, status: pr.statusCode, device: dev.id }));
    });
    // 답을 받기 전에 폰이 떠나면(다른 시스템으로·끄기로 틀이 닫힘) 위쪽 요청도 끊는다. 이건 서버 탓이 아니라 '막음(서버에 못 닿음)'으로
    // 적지 않는다(2026-11-28: Life Compass 열 때 자동 동기화(1분)를 기다리다 떠난 것이 '막은 것'에 502로 쌓였다. 동기화는 끝까지 돌았다).
    // 값을 바꾸는 요청만 '응답 전에 떠남'으로 남긴다: 시스템이 그 요청을 끝까지 처리했는지는 문이 모른다
    let left = false;
    up.on('error', () => {
      if (left) { if (unsafe) log({ ev: 'left', sys: sys.id, method: req.method, path: ctx.path, device: dev.id }); return; }
      if (!res.headersSent) deny(req, res, ctx, 'upstream', 502, `${sys.name} 서버에 닿지 못했어요`);
      else res.destroy();
    });
    res.on('close', () => {
      if (!res.headersSent) left = true;
      if (!up.destroyed) up.destroy();
    });
    req.pipe(up);
  }

  // ---------- 파일 입구(시스템마다 포트 하나): 그 시스템 폴더의 파일을 보기만 ----------
  async function sendFile(req, res, ctx, fsys, dev) {
    if (!['GET', 'HEAD'].includes(req.method)) return deny(req, res, ctx, 'method', 405, '파일은 보기만 할 수 있어요');
    let rel;
    try { rel = String(req.url || '/').split(/[?#]/)[0].split('/').slice(1).map(decodeURIComponent); } catch { return deny(req, res, ctx, 'file', 400, '주소를 읽지 못했어요'); }
    if (rel.some((x) => x.includes('\0')) || hiddenIn(rel.join('/'))) return deny(req, res, ctx, 'file', 404, '열 수 없는 파일이에요');
    const f = await fileIn(fsys.root, path.join(fsys.root, ...rel));
    if (f.why === '파일을 찾지 못했어요') { res.writeHead(404, { ...SEC, 'Content-Type': 'text/plain; charset=utf-8' }); return res.end(f.why); } // 없는 파일(favicon 등)은 막은 것으로 적지 않는다
    if (f.why) return deny(req, res, ctx, 'file', 404, f.why);
    const { real, st } = f, nav = isNav(req);
    if (nav) log({ ev: 'file', sys: fsys.id, path: ctx.path, device: dev.id });
    // 폰 화면(443)의 틀 안에서만 띄운다. 주소에 경로가 들어 있어 바깥 사이트로 가는 요청에는 출처만
    const head = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Content-Security-Policy': `frame-ancestors 'self' https://${host()}` };
    if (nav && MD_PAGE.test(real) && st.size <= MD_LIMIT(real)) {
      const src = await fsp.readFile(real, 'utf8').catch(() => null);
      if (src != null) {
        const buf = Buffer.from(mdDoc({ file: real, body: mdBody(real, src), raw: htmlEsc(src) }), 'utf8');
        res.writeHead(200, { ...head, 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length });
        return res.end(req.method === 'HEAD' ? undefined : buf);
      }
    }
    return sendReal(req, res, real, st, head, await typeOf(real));
  }
  const typeOf = async (real) => FILE_TYPES[path.extname(real).slice(1).toLowerCase()] || ((await looksText(real)) ? 'text/plain; charset=utf-8' : 'application/octet-stream');
  const unchanged = (req, st) => { const since = Date.parse(req.headers['if-modified-since'] || ''); return !!since && Math.floor(st.mtimeMs / 1000) * 1000 <= since && !req.headers.range; };
  // 파일 그대로(파일 보기·공유 링크): 늘 다시 묻고 안 바뀌었으면 304, 동영상·큰 PDF는 나눠 받는다(Range)
  function sendReal(req, res, real, st, head, type) {
    head['Cache-Control'] = 'no-cache';
    head['Last-Modified'] = new Date(st.mtimeMs).toUTCString();
    if (unchanged(req, st)) { res.writeHead(304, head); return res.end(); }
    let start = 0, end = st.size - 1, status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
    if (m && (m[1] || m[2]) && st.size) { // 동영상·큰 PDF는 나눠 받는다
      if (!m[1]) start = Math.max(0, st.size - Number(m[2]));
      else { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); }
      if (start > end) { res.writeHead(416, { ...head, 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      status = 206;
      head['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    }
    res.writeHead(status, { ...head, 'Content-Type': type, 'Content-Length': Math.max(0, end - start + 1), 'Accept-Ranges': 'bytes' });
    if (req.method === 'HEAD' || !st.size) return res.end();
    fs.createReadStream(real, { start, end }).on('error', () => res.destroy()).pipe(res);
  }

  // ---------- 공유 링크(2026-12-25 사용자 결정): 손님 입구(8443)의 /s/<열쇠>/<시스템 폴더 기준 경로> ----------
  // 링크를 아는 사람 누구나, 보기만. 고른 파일과 그 파일이 화면에 쓰는 파일만(share.js refs). 주소의 경로가 폴더 구조와 같아 상대 경로 CSS·그림이 뜬다.
  // HTML·SVG·문서로 그린 마크다운은 sandbox로 준다: 출처가 없는 페이지가 되어 PC 접속 화면(같은 출처)의 저장 공간·요청에도,
  // 이 맥 주소의 쿠키(폰 입구 열쇠)에도 닿지 못한다. 대신 페이지의 저장 공간이 막혀 멈추지 않게 메모리에만 두는 것으로 바꿔 끼운다(STORAGE_SHIM).
  // 출처가 없는 페이지가 옆 파일을 fetch로 읽을 수 있게 Access-Control-Allow-Origin: *(어차피 공개한 파일이다). 기록에는 열쇠를 남기지 않는다
  const SHARE_CSP = 'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads allow-pointer-lock';
  const SHARE_LIMIT = 300; // 한 곳(IP)에서 1분에 이만큼 넘게 부르면 잠깐 막는다
  const shareHits = new Map();
  async function shareRoute(req, res, ctx) {
    let parts;
    try { parts = String(req.url || '/').split(/[?#]/)[0].split('/').slice(2).map(decodeURIComponent); } catch { parts = null; }
    const token = parts?.shift() || '';
    ctx.path = `/s/…/${(parts || []).join('/')}`.slice(0, 200);
    if (!parts) return deny(req, res, ctx, 'share', 400, '주소를 읽지 못했어요');
    const t = now(), h = shareHits.get(ctx.ip);
    if (!h || t - h.t > 60e3) { if (shareHits.size > 5000) shareHits.clear(); shareHits.set(ctx.ip, { t, n: 1 }); }
    else if (++h.n > SHARE_LIMIT) return deny(req, res, ctx, 'share-many', 429, '요청이 너무 많아요. 잠시 뒤에 다시 열어 주세요');
    if (!['GET', 'HEAD'].includes(req.method)) return deny(req, res, ctx, 'share-method', 405, '공유 링크는 보기만 돼요');
    const sh = shares.byToken(token), sys = sh && shares.sysOf(sh.sys);
    if (!sh) return deny(req, res, ctx, 'share', 404, '없는 공유 링크예요. 공유를 막았거나 주소가 틀렸어요');
    if (!sys) return deny(req, res, ctx, 'share-file', 404, '공유한 파일을 찾지 못했어요');
    if (!parts.length || (parts.length === 1 && !parts[0])) { res.writeHead(302, { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', Location: `/s/${token}/${sh.rel.split('/').map(encodeURIComponent).join('/')}` }); return res.end(); }
    const rel = parts.join('/').normalize('NFC'), main = rel === sh.rel.normalize('NFC');
    if (rel.includes('\0') || (!main && !(await shares.refs(sh)).has(rel))) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); // favicon 등: 막은 것으로 적지 않는다
      return res.end('공유하지 않은 파일이에요');
    }
    const f = await fileIn(sys.root, path.join(sys.root, ...rel.split('/')));
    if (f.why) return deny(req, res, ctx, 'share-file', 404, '공유한 파일을 찾지 못했어요');
    const { real, st } = f, nav = isNav(req);
    if (main && nav && shares.seen(sh.id, ctx.ip)) log({ ev: 'share-view', share: sh.id, sys: sh.sys, ip: ctx.ip, name: deviceName(String(req.headers['user-agent'] || '')) });
    const head = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow, noarchive', 'Access-Control-Allow-Origin': '*' };
    if (main && nav && MD_PAGE.test(real) && st.size <= MD_LIMIT(real)) {
      const src = await fsp.readFile(real, 'utf8').catch(() => null);
      if (src != null) {
        const buf = Buffer.from(mdDoc({ file: real, body: mdBody(real, src), raw: htmlEsc(src) }), 'utf8');
        res.writeHead(200, { ...head, 'Content-Security-Policy': SHARE_CSP, 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length });
        return res.end(req.method === 'HEAD' ? undefined : buf);
      }
    }
    const type = await typeOf(real);
    if (/^(text\/html|image\/svg)/.test(type)) head['Content-Security-Policy'] = SHARE_CSP;
    if (type.startsWith('text/html') && st.size <= 16 << 20 && !req.headers.range) {
      head['Cache-Control'] = 'no-cache';
      head['Last-Modified'] = new Date(st.mtimeMs).toUTCString();
      if (unchanged(req, st)) { res.writeHead(304, head); return res.end(); }
      const src = await fsp.readFile(real).catch(() => null);
      if (!src) return deny(req, res, ctx, 'share-file', 404, '공유한 파일을 찾지 못했어요');
      const buf = withShim(src);
      res.writeHead(200, { ...head, 'Content-Type': type, 'Content-Length': buf.length });
      return res.end(req.method === 'HEAD' ? undefined : buf);
    }
    return sendReal(req, res, real, st, head, type);
  }

  // ---------- 요청 하나 ----------
  async function handle(req, res) {
    const ctx = { ip: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || ''), path: String(req.url || '/').split('?')[0].slice(0, 200), login: null };
    const hp = parseHost(req.headers.host);
    if (!hp || hp.name !== String(host()).toLowerCase()) return deny(req, res, ctx, 'host', 421, '주소가 맞지 않아요');
    const login = req.headers['tailscale-user-login'];
    if (!login) return deny(req, res, ctx, 'no-identity', 403, 'Tailscale을 거쳐 온 요청만 받아요');
    ctx.login = String(login);
    if (state.account && ctx.login !== state.account) return deny(req, res, ctx, 'account', 403, '등록된 Tailscale 계정이 아니에요');
    const fsys = hp.port ? files().find((s) => s.port === hp.port) : null; // 그 시스템의 파일 입구
    const sys = hp.port && !fsys ? systems().find((s) => s.port === hp.port) : null;
    if (hp.port && !sys && !fsys) return deny(req, res, ctx, 'port', 404, '없는 시스템이에요');
    if (req.method === 'OPTIONS') return deny(req, res, ctx, 'preflight', 403, '다른 화면에서 보낸 요청은 받지 않아요');
    if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== originOf(hp.port)) {
      return deny(req, res, ctx, 'origin', 403, '다른 화면에서 보낸 요청은 받지 않아요');
    }
    const dev = deviceOf(req);
    if (!sys && !fsys) return doorRoute(req, res, ctx, dev);
    if (!dev) return deny(req, res, ctx, 'device', 401, '이 기기는 아직 등록되지 않았어요.', `<p><a href="${esc(originOf(null))}/">Garden 첫 화면에서 등록하기</a></p>`);
    const one = sys || fsys;
    if (state.hidden.includes(one.id)) return deny(req, res, ctx, 'hidden', 404, `${one.name}은(는) 외부 기기에서 숨겨 두었어요`);
    if (fsys) return sendFile(req, res, ctx, fsys, dev);
    return proxy(req, res, ctx, sys, dev);
  }

  // ---------- 손님 입구(PC 접속): 문과 따로 된 작은 서버. Funnel이 8443·10000을 여기로 넘긴다 ----------
  // 폰 입구(443)의 길은 하나도 여기 없다: 기기 연결·설정·터미널·메모·파일 목록·Face ID·알림, 고르지 않은 시스템
  async function handleGuest(req, res) {
    const login = req.headers['tailscale-user-login'];
    const ctx = { ip: guestIpOf(req), path: String(req.url || '/').split('?')[0].replace(/^\/s\/[^/]*/, '/s/…').slice(0, 200), login: login ? String(login) : null }; // 공유 링크의 열쇠는 기록에 남기지 않는다
    const hp = parseHost(req.headers.host);
    if (!hp || hp.name !== String(host()).toLowerCase()) return deny(req, res, ctx, 'host', 421, '주소가 맞지 않아요');
    if (hp.port !== GUEST_APP && hp.port !== GUEST_SYS) return deny(req, res, ctx, 'port', 404, '없는 주소예요');
    if (shares && hp.port === GUEST_APP && String(req.url || '').startsWith('/s/')) return shareRoute(req, res, ctx); // 공유 링크: PC 접속과 따로(열려 있지 않아도)
    if (!guest) return guestClosed(req, res, ctx);
    if (req.method === 'OPTIONS') return deny(req, res, ctx, 'preflight', 403, '다른 화면에서 보낸 요청은 받지 않아요');
    if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== originOf(hp.port)) return deny(req, res, ctx, 'origin', 403, '다른 화면에서 보낸 요청은 받지 않아요');
    const s = guestSessionOf(req, ctx);
    if (!guest) return guestClosed(req, res, ctx); // 방금 끝남(열쇠를 다른 곳에서 씀 등)
    if (hp.port === GUEST_SYS) {
      // 시스템 화면은 한 포트에서 하나씩: PC가 Garden 화면에서 고른(claim) 시스템으로 넘긴다
      if (!s) return deny(req, res, ctx, 'guest', 401, 'PC 접속이 끝났어요. 다시 들어와 주세요');
      const sys = s.cur && guestOnly().includes(s.cur) ? systems().find((x) => x.id === s.cur) : null;
      if (!sys) return deny(req, res, ctx, 'guest-sys', 404, 'Garden 화면에서 시스템을 먼저 골라 주세요');
      if (isNav(req)) s.last = now();
      return proxy(req, res, ctx, sys, GDEV, true);
    }
    return s ? guestRoute(req, res, ctx, s) : guestEntry(req, res, ctx);
  }
  function guestClosed(req, res, ctx) {
    if (req.method === 'GET' && ctx.path === '/garden/guest/wait') return json(res, 200, { state: 'closed' });
    if ((req.method === 'GET' || req.method === 'HEAD') && ICON_PATH.test(ctx.path)) return sendIcon(req, res);
    if (isNav(req)) return page(res, 403, 'Garden', GUEST_CLOSED);
    return deny(req, res, ctx, 'guest-closed', 401, 'PC 접속이 닫혀 있어요');
  }
  // 아직 안 들어온 PC: 숫자 화면과 2초마다 묻기(들였으면 그때 열쇠를 받는다)
  async function guestEntry(req, res, ctx) {
    const p = ctx.path;
    const give = (r) => res.setHeader('Set-Cookie', [`${GKEY}=${r.grant}; Path=/; Secure; HttpOnly; SameSite=Strict`, `${GREQ}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict`]);
    if (req.method === 'GET' && p === '/garden/guest/wait') {
      const r = guestReqOf(req, ctx);
      if (r?.grant) { give(r); guest.reqs.clear(); return json(res, 200, { state: 'in' }); }
      if (guest.session) return json(res, 200, { state: 'taken' });
      return json(res, 200, r ? { state: 'wait', code: r.code, until: guest.until } : { state: 'gone' });
    }
    if (req.method === 'GET' && p === '/') {
      const r0 = guestReqOf(req, ctx);
      if (r0?.grant) { give(r0); guest.reqs.clear(); res.writeHead(302, { ...SEC, Location: '/' }); return res.end(); }
      if (guest.session) return page(res, 409, 'Garden', '<h1>다른 PC가 쓰는 중이에요</h1><p>PC 접속은 한 번에 한 대만 돼요. 다른 PC에서 끝낸 뒤 폰에서 다시 열어 주세요.</p>');
      const r = guestReqOf(req, ctx, res);
      return page(res, 200, 'Garden · PC 접속', guestPage(r.code, guest.until));
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && ICON_PATH.test(p)) return sendIcon(req, res);
    if (req.method === 'GET' && isNav(req)) { res.writeHead(302, { ...SEC, Location: '/' }); return res.end(); }
    return deny(req, res, ctx, 'guest', 401, 'PC 접속이 끝났어요. 다시 들어와 주세요');
  }
  // 들어온 PC: 폰 화면과 같은 화면을 보기만으로(고른 시스템만, 터미널 없음, 채팅은 읽기만)
  async function guestRoute(req, res, ctx, s) {
    const p = ctx.path, only = guestOnly(), q = new URL(req.url, 'http://x').searchParams;
    const sysOk = (id) => !!id && only.includes(id) && systems().some((x) => x.id === id);
    if (req.method === 'GET' && p === '/') {
      const shell = phoneHtml(true);
      if (!shell) return page(res, 500, 'Garden', '<h1>화면을 읽지 못했어요</h1>');
      s.last = now();
      res.writeHead(200, { ...SEC, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': shellCsp(originOf(GUEST_SYS)) });
      return res.end(shell);
    }
    if (req.method === 'GET' && p === '/garden/guest/wait') return json(res, 200, { state: 'in' });
    // 사람이 쓰는 중(마우스·키·틀 안 화면): 15분 안 쓰면 끝나는 기준. 첫 화면·보는 중 신호처럼 저절로 도는 요청은 세지 않는다
    if (req.method === 'POST' && p === '/garden/guest/alive') { s.last = now(); return json(res, 200, { ok: true, end: guestEnds(s) }); }
    if (req.method === 'POST' && p === '/garden/guest/leave') { guestEnd('pc'); return json(res, 200, { ok: true }); }
    if (req.method === 'GET' && p === '/garden/home') return json(res, 200, { ...(await homeJson(GDEV, only)), pc: { name: s.name, by: guest.byName, start: s.start, end: guestEnds(s), max: s.start + GUEST_MAX_MS, auto: !!guest.auto } });
    if (req.method === 'GET' && p === '/garden/usage') {
      if (!usage) return json(res, 404, { error: '없어요' });
      return json(res, 200, await usage.want(Math.max(30e3, Number(q.get('fresh')) || 0)));
    }
    if (req.method === 'GET' && p === '/garden/status') { const st = macState(); return json(res, 200, { mac: st.mac || null, guard: st.guard || null }); }
    if (req.method === 'POST' && p === '/garden/seen') {
      const id = q.get('sys');
      if (!sysOk(id)) return json(res, 404, { held: false });
      const h = holderOf(id), mine = !h || h.who === 'ext:guest';
      if (mine) lastUse.set(id, now());
      return json(res, 200, { held: mine, by: mine ? null : h.name });
    }
    if (req.method === 'POST' && p === '/garden/claim') {
      const id = q.get('sys');
      if (!sysOk(id)) return json(res, 404, { ok: false });
      const r = claim(id, GDEV.id, GDEV.name, q.get('force') === '1');
      if (r?.ok) { s.cur = id; s.last = now(); lastUse.set(id, now()); }
      return json(res, 200, r);
    }
    if (req.method === 'POST' && p === '/garden/look') return json(res, 200, { ok: true });
    if (req.method === 'GET' && p === '/garden/tasks') {
      const id = q.get('sys');
      if (!tasks || !sysOk(id)) return json(res, 404, { ok: false, why: '없는 시스템이에요' });
      return json(res, 200, await tasks.view(id).catch(() => ({ ok: false, why: '할 일을 읽지 못했어요' })));
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && p.startsWith('/garden/x/')) return sendAsset(req, res, p);
    if (p.startsWith('/garden/chat/')) { if (p === '/garden/chat/stream' || req.method === 'POST') s.last = now(); return chatRoute(req, res, ctx, p, GDEV, only); }
    if (req.method === 'GET' && p === '/garden/file/url') return json(res, 200, { ok: false, why: 'PC에서는 아직 파일을 열 수 없어요. 폰이나 맥에서 열어 주세요' });
    if ((req.method === 'GET' || req.method === 'HEAD') && ICON_PATH.test(p)) return sendIcon(req, res);
    if (req.method === 'GET' && isNav(req)) { res.writeHead(302, { ...SEC, Location: '/' }); return res.end(); }
    return deny(req, res, ctx, 'guest-route', 404, 'PC 접속에서는 쓸 수 없는 기능이에요');
  }
  const gserver = http.createServer((req, res) => {
    handleGuest(req, res).catch(() => { if (!res.headersSent) json(res, 500, { error: '문에서 오류가 났어요' }); else res.destroy(); });
  });
  gserver.headersTimeout = 15e3; // 인터넷에서 오는 요청: 머리를 천천히 보내며 연결을 붙잡지 못하게
  gserver.requestTimeout = 30e3;
  gserver.on('upgrade', (_req, socket) => socket.destroy());
  gserver.on('clientError', (_e, socket) => socket.destroy());

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => { if (!res.headersSent) json(res, 500, { error: '문에서 오류가 났어요' }); else res.destroy(); });
  });
  server.on('upgrade', (_req, socket) => socket.destroy()); // 웹소켓은 아직 넘기지 않는다
  server.on('clientError', (_e, socket) => socket.destroy());

  return {
    listen: (port) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server.address().port); });
    }),
    close: () => new Promise((resolve) => {
      try { save(); } catch {} // 마지막 사용 시각
      server.close(() => resolve()); // 손님 입구(PC 접속)는 문 밖(agent)이 guest.close로 닫는다: 폰 입구를 껐다 켜도 PC 접속 시계는 그대로
      server.closeAllConnections?.();
    }),
    // PC 접속: 문 밖(agent)이 열린 동안만 손님 입구를 듣게 하고 Funnel을 연다
    guest: {
      state: () => (guest ? { by: guest.byName, until: guest.until, systems: guest.systems, session: guest.session ? { name: guest.session.name, ip: guest.session.ip, start: guest.session.start, last: guest.session.last, end: guestEnds(guest.session) } : null } : null),
      isOpen: () => !!guest,
      autoOk: () => !!guest?.session && !!guest.auto,
      end: (why) => guestEnd(why),
      tick: guestTick,
      listen: (port) => new Promise((resolve, reject) => {
        if (gserver.listening) return resolve(gserver.address().port);
        gserver.once('error', reject);
        gserver.listen(port, '127.0.0.1', () => { gserver.off('error', reject); resolve(gserver.address().port); });
      }),
      close: () => new Promise((resolve) => {
        if (!gserver.listening) return resolve();
        gserver.close(() => resolve());
        gserver.closeAllConnections?.();
      }),
    },
    flushLog: () => logQ,
    inUse: (id, ms) => now() - (lastUse.get(id) || 0) < ms,
    // 알림을 받을 기기(구독한 것만)와 그 구독이 없어졌을 때(푸시 서버가 404·410)
    pushTargets: () => state.devices.filter((d) => d.push).map((d) => ({ id: d.id, name: d.name, sub: d.push, off: d.pushOff || [] })), // off = 그 기기에서 끈 알림(받을 알림)
    pushGone(devId) { const d = state.devices.find((x) => x.id === devId); if (!d?.push) return; delete d.push; save(); log({ ev: 'push-gone', device: devId }); onChange('devices', listDevices()); },
    lookingAt: (devId, id, ms) => now() - (looking.get(`${devId}|${id}`) || 0) < ms,
    account: () => state.account,
    pairing, devices, hidden, log,
  };
}

// 등록 화면(사용자와 정함 2026-11-24: 맥에 뜬 숫자 6자리를 폰에서 넣으면 연결. 맥에서 '허락'을 누르지 않는다).
// 맥 메뉴 막대 Garden Gate 패널에서 '새 기기 연결'을 누르면(맥 주인 확인) QR과 숫자가 10분 동안 뜬다. 이 화면은 2초마다 그걸 확인해 입력칸을 띄운다.
// 브라우저 탭이면 홈 화면에 추가하라고 안내한다(열쇠가 브라우저마다 따로라 쓸 곳에서 등록해야 한다)
const PAIR_PAGE = `<h1>Garden 연결</h1>
<div id="step"></div><p id="msg"></p>
<script>
const $ = (id) => document.getElementById(id);
const app = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
let here = app, last = '', sending = false;
const show = (html) => { if (html !== last) { $('step').innerHTML = html; last = html; if ($('pin')) $('pin').focus(); } };
const WAIT = "<p>맥 메뉴 막대의 <b>Garden 아이콘 → '새 기기 연결'</b>을 눌러 주세요. 맥에 숫자 6자리가 뜨면 여기에 입력칸이 나타나요.</p>";
const ADD = "<p><b>홈 화면에 추가해서 쓰세요.</b></p><p>1. 브라우저의 공유 버튼 → '홈 화면에 추가'<br>2. 홈 화면에 생긴 <b>Garden</b> 아이콘으로 열기<br>3. 맥에 뜬 숫자 6자리 입력</p><p style='margin-top:16px'><a href='#' id='here'>홈 화면에 추가하지 않고 이 브라우저에서 쓰기</a></p>";
const FORM = "<p>맥에 뜬 <b>숫자 6자리</b>를 입력해 주세요.</p><form id='f'><input id='pin' class='pin' inputmode='numeric' autocomplete='one-time-code' maxlength='6' pattern='[0-9]*' placeholder='······' aria-label='맥에 뜬 숫자 6자리'><button id='go'>연결</button></form>";
async function send() {
  const code = ($('pin')?.value || '').replace(/\\D/g, '');
  if (code.length !== 6 || sending) { $('msg').textContent = code.length !== 6 ? '숫자 6자리를 입력해 주세요' : ''; return; }
  sending = true; $('msg').textContent = '';
  const r = await fetch('/garden/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) }).catch(() => null);
  const j = r ? await r.json().catch(() => ({})) : { error: '맥에 닿지 못했어요' };
  sending = false;
  if (r && r.ok) { location.replace('/?lock=1'); return; } // 첫 화면이 바로 'Face ID를 사용할까요?'를 묻는다
  $('msg').textContent = j.error || '연결하지 못했어요';
  if ($('pin')) { $('pin').value = ''; $('pin').focus(); }
  if (j.closed) last = '';
}
async function tick() {
  if (!sending) {
    const o = await fetch('/garden/pair/open').then((x) => x.json()).catch(() => null);
    if (o?.registered) { location.replace('/'); return; }
    if (!here) show(ADD);
    else if (o?.open) show(FORM);
    else show(WAIT);
  }
  setTimeout(tick, 2000);
}
document.addEventListener('click', (e) => { if (e.target.id === 'here') { e.preventDefault(); here = true; last = ''; } });
document.addEventListener('submit', (e) => { e.preventDefault(); send(); });
document.addEventListener('input', (e) => { if (e.target.id === 'pin' && e.target.value.replace(/\\D/g, '').length === 6) send(); }); // 6자리를 다 넣으면 바로
tick();
</script>`;

// PC 접속: 숫자 화면(아직 안 들어온 PC). 폰에서 그 숫자를 넣고 Face ID로 확인하면 2초 안에 저절로 열린다
const GUEST_CLOSED = `<div style="max-width:560px;margin:6vh auto 0"><h1>PC 접속이 닫혀 있어요</h1><p>폰의 Garden 첫 화면에서 <b>PC에서 열기</b>를 누르면 이 주소로 들어올 수 있어요.</p><p class="mac">다 썼으면 이 창을 닫아 주세요. 창을 닫으면 접속 열쇠도 사라져요.</p></div>`;
function guestPage(code, until) {
  const fmt = (c) => `${c.slice(0, 3)} ${c.slice(3)}`;
  return `<div style="max-width:560px;margin:6vh auto 0">
<h1>Garden · PC 접속</h1>
<p>폰의 Garden에 이 숫자를 넣어 주세요.</p>
<div class="code" id="code">${esc(fmt(code))}</div>
<p id="st">폰에서 Face ID로 확인하면 이 화면이 저절로 열려요 · <span id="left"></span></p>
<p class="mac">이 숫자는 Garden을 연 폰에서만 쓸 수 있고, 이 브라우저만 들어와요. 옆 사람이 봐도 괜찮아요.</p>
<p class="mac">공용 컴퓨터라면 시크릿 창(Ctrl+Shift+N)에서 여는 게 좋아요. 창을 닫으면 접속 열쇠도 사라져요.</p>
</div>
<script>
const $ = (id) => document.getElementById(id);
let until = ${Number(until) || 0}, code = ${JSON.stringify(code)}, stop = false;
const fmt = (c) => c.slice(0, 3) + ' ' + c.slice(3);
function left() { const s = Math.max(0, Math.round((until - Date.now()) / 1000)); $('left').textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') + ' 남음'; }
function end(t, sub) { stop = true; document.body.innerHTML = '<div style="max-width:560px;margin:6vh auto 0"><h1>' + t + '</h1><p>' + sub + '</p></div>'; }
async function tick() {
  if (stop) return;
  const o = await fetch('/garden/guest/wait', { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
  if (!o) $('st').textContent = '맥에 닿지 않아요. 잠시 뒤 다시 물어요';
  else if (o.state === 'in') { location.replace('/'); return; }
  else if (o.state === 'gone') { location.reload(); return; }
  else if (o.state === 'taken') return end('다른 PC가 먼저 들어왔어요', 'PC 접속은 한 번에 한 대만 돼요.');
  else if (o.state === 'closed') return end('PC 접속이 닫혔어요', '폰의 Garden에서 다시 열 수 있어요. 이 창은 닫아 주세요.');
  else if (o.state === 'wait') { if (o.code !== code) { code = o.code; $('code').textContent = fmt(code); } until = o.until || until; }
  setTimeout(tick, 2000);
}
left(); setInterval(left, 1000); setTimeout(tick, 2000);
</script>`;
}

module.exports = { HEAT, guardText, createDoor, parseHost, deviceName, GUEST_APP, GUEST_SYS, fileIn, hiddenIn };
