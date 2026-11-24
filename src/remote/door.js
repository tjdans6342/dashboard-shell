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
const crypto = require('crypto');

const KEY = 'garden_key';
const IDLE_MS = 30 * 86400e3;       // 30일 안 쓰면 열쇠 만료(사용자 결정)
const PAIR_MS = 10 * 60e3;          // '새 기기 연결'을 누른 뒤 받는 시간(홈 화면에 추가하는 데 시간이 걸려 5분에서 늘렸다)
const PAIR_MAX = 3;                 // 한 번 열었을 때 받는 요청 수
const LOG_MONTHS = 12;              // 접속 기록은 1년(사용자 결정)
const SEEN_SAVE_MS = 10 * 60e3;     // 마지막 사용 시각은 10분에 한 번만 저장
const HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer'];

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
  const kind = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Macintosh/.test(ua) ? 'Mac' : '기기';
  const app = /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '브라우저';
  return `${kind} · ${app}`;
}

const isNav = (req) => {
  const d = req.headers['sec-fetch-dest'];
  return d ? d === 'document' || d === 'iframe' : /text\/html/.test(req.headers.accept || '');
};

// 맥 열 단계(macOS ProcessInfo.thermalState)와 안전장치 글. Garden Gate 화면도 같은 말을 쓴다
const HEAT = { nominal: '열 정상', fair: '조금 따뜻함', serious: '뜨거움', critical: '아주 뜨거움' };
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
 */
function createDoor(o) {
  const { dataDir, host, systems, ensure, now = Date.now, onChange = () => {}, touchIcon, macState = () => ({ mac: null, guard: null }), homeInfo = () => null, phonePage = null, stop = async () => ({ ok: false, why: '끌 수 없어요' }), claim = () => ({ ok: true, changed: false }), holderOf = () => null } = o;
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
  const listDevices = () => state.devices.map(({ id, name, created, lastSeen }) => ({ id, name, created, lastSeen }));

  // ---------- 기기 등록: 맥에서 연 5분 동안만, 맥에서 허락해야 열쇠를 준다 ----------
  let pairUntil = 0;
  const pairs = new Map(); // id → { id, code, login, name, ip, created, status, key? }
  const livePairs = () => {
    for (const p of pairs.values()) if (p.status === 'pending' && now() - p.created > PAIR_MS) { p.status = 'expired'; log({ ev: 'pair-expire', pair: p.id }); }
    return [...pairs.values()].filter((p) => p.status === 'pending').map(({ id, code, name, ip, created }) => ({ id, code, name, ip, created }));
  };
  function pairStart(req, ctx) {
    if (now() > pairUntil) return { status: 403, body: { error: "맥 메뉴 막대의 Garden 아이콘에서 '새 기기 연결'을 눌러 주세요" } };
    if (livePairs().length >= PAIR_MAX) return { status: 429, body: { error: '등록 요청이 너무 많아요. 잠시 뒤에 다시 해 주세요' } };
    const taken = new Set([...pairs.values()].map((p) => p.code));
    let code;
    do code = String(crypto.randomInt(0, 10000)).padStart(4, '0'); while (taken.has(code));
    const p = { id: crypto.randomBytes(16).toString('hex'), code, login: ctx.login, name: deviceName(req.headers['user-agent']), ip: ctx.ip, created: now(), status: 'pending' };
    pairs.set(p.id, p);
    log({ ev: 'pair-start', pair: p.id, name: p.name, ip: p.ip, login: p.login });
    onChange('pairs', livePairs());
    return { status: 200, body: { id: p.id, code } };
  }
  function pairStatus(id, ctx, res) {
    const p = pairs.get(id);
    if (!p || p.login !== ctx.login) return { status: 404, body: { status: 'unknown' } };
    livePairs();
    if (p.status === 'approved' && p.key) {
      res.setHeader('Set-Cookie', `${KEY}=${p.key}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=34560000`);
      delete p.key; // 한 번만 건넨다
      p.status = 'delivered';
      return { status: 200, body: { status: 'approved' } };
    }
    return { status: 200, body: { status: p.status === 'delivered' ? 'used' : p.status } };
  }
  const pairing = {
    open() { pairUntil = now() + PAIR_MS; log({ ev: 'pair-open' }); onChange('pairs', livePairs()); return pairUntil; },
    close() { pairUntil = 0; for (const p of pairs.values()) if (p.status === 'pending') p.status = 'expired'; onChange('pairs', livePairs()); },
    until: () => pairUntil,
    list: livePairs,
    // 맥 화면의 허락 카드에서 부른다(맥 주인 확인은 부르는 쪽에서 먼저 받는다)
    approve(id) {
      livePairs();
      const p = pairs.get(id);
      if (!p || p.status !== 'pending') return null;
      if (state.account && p.login !== state.account) return null;
      const key = crypto.randomBytes(32).toString('base64url');
      const dev = { id: crypto.randomBytes(6).toString('hex'), name: p.name, hash: sha(key), created: now(), lastSeen: now() };
      state.account ||= p.login; // 처음 허락한 계정 하나만 받는다(사용자 결정)
      state.devices.push(dev);
      save();
      Object.assign(p, { status: 'approved', key });
      // 하나 허락하면 연결 받기를 닫는다(2026-11-24 사용자 피드백: 허락한 뒤에도 QR·카운트다운이 남았다).
      // 함께 기다리던 다른 요청도 닫는다(내 기기가 아닐 수 있다). 하나 더 하려면 '새 기기 연결'을 다시 누른다
      pairUntil = 0;
      for (const q of pairs.values()) if (q.status === 'pending') q.status = 'expired';
      log({ ev: 'pair-approve', pair: p.id, device: dev.id, name: dev.name });
      onChange('pairs', livePairs());
      onChange('devices', listDevices());
      return { id: dev.id, name: dev.name };
    },
    // 거절 = '내 기기가 아니다'일 수 있어 연결 받기를 닫는다(다시 하려면 맥에서 '새 기기 연결'을 다시 누른다).
    // 2026-11-24 사용자 피드백: 거절해도 폰이 저절로 다시 요청해 새 숫자가 떴다
    reject(id) {
      const p = pairs.get(id);
      if (!p || p.status !== 'pending') return false;
      p.status = 'rejected';
      pairUntil = 0;
      for (const q of pairs.values()) if (q.status === 'pending') q.status = 'expired';
      log({ ev: 'pair-reject', pair: p.id });
      onChange('pairs', livePairs());
      return true;
    },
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

  // ---------- 문 자체의 화면(443): 첫 화면·기기 등록 ----------
  async function doorRoute(req, res, ctx, dev) {
    const p = ctx.path;
    if (req.method === 'POST' && p === '/garden/pair') {
      if (dev) return json(res, 409, { error: '이미 등록된 기기예요' });
      const r = pairStart(req, ctx);
      return json(res, r.status, r.body);
    }
    // 등록 화면이 2초마다 묻는다: 맥에서 '새 기기 연결'을 눌렀나(누르면 폰이 저절로 다음으로 넘어간다)
    if (req.method === 'GET' && p === '/garden/pair/open') return json(res, 200, { open: now() <= pairUntil, registered: !!dev });
    const m = /^\/garden\/pair\/([0-9a-f]{32})$/.exec(p);
    if (req.method === 'GET' && m) {
      const r = pairStatus(m[1], ctx, res);
      return json(res, r.status, r.body);
    }
    if (req.method === 'GET' && p === '/') {
      if (!dev) return page(res, 200, 'Garden', PAIR_PAGE);
      log({ ev: 'open', sys: null, path: p, device: dev.id });
      const hide = new Set(state.hidden);
      const shell = phoneHtml();
      if (shell) {
        // 폰 화면(3단계): 대시보드는 이 화면 안의 틀(iframe)에 띄운다(홈 화면 앱은 다른 포트로 넘어가면 앱 밖 브라우저로 열어서)
        res.writeHead(200, { ...SEC, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': SEC['Content-Security-Policy'].replace("default-src 'none';", `default-src 'none'; frame-src https://${host()}:*; manifest-src 'self';`) });
        return res.end(shell);
      }
      const items = systems().filter((s) => !hide.has(s.id)).map((s) => `<li><a href="${esc(originOf(s.port))}/">${esc(s.name)}</a></li>`).join('');
      return page(res, 200, 'Garden', `<h1>Garden</h1><p>${esc(dev.name)}에서 보고 있어요.</p>${macLine()}<ul>${items}</ul>`);
    }
    // 폰 첫 화면의 데이터(3단계). 등록한 기기만. 숨긴 시스템은 뺀다
    if (req.method === 'GET' && p === '/garden/home') {
      if (!dev) return deny(req, res, ctx, 'device', 403, '등록하지 않은 기기예요');
      const hide = new Set(state.hidden), vis = new Map(systems().filter((s) => !hide.has(s.id)).map((s) => [s.id, s]));
      const info = homeInfo() || {}, st = macState();
      const sec = (info.sections || [{ name: null, ids: [...vis.keys()] }]).map((x) => ({ name: x.name, ids: x.ids.filter((id) => vis.has(id)) })).filter((x) => x.ids.length);
      const listed = new Set(sec.flatMap((x) => x.ids)), more = [...vis.keys()].filter((id) => !listed.has(id));
      if (more.length) sec.push({ name: null, ids: more });
      const icon = (id) => { const i = info.icons?.[id]; return i?.url && /^data:image\//.test(i.url) ? { url: i.url } : i?.emoji ? { emoji: String(i.emoji).slice(0, 4) } : null; };
      return json(res, 200, {
        device: dev.name, mac: st.mac || null, guard: st.guard || null, mode: st.mode || null, app: !!info.app,
        claude: info.app ? (info.claude || []).filter((r) => vis.has(r.id)) : null,
        sections: sec,
        systems: Object.fromEntries([...vis.values()].map((s) => { const h = holderOf(s.id); return [s.id, { name: s.name, url: originOf(s.port) + '/', icon: icon(s.id), on: info.on?.[s.id] ?? null, held: !h ? null : h.who === 'ext:' + dev.id ? 'me' : h.who === 'mac' ? 'mac' : h.name }]; })),
      });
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
      return json(res, 200, claim(id, dev.id, dev.name, q.get('force') === '1'));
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
    // 홈 화면 앱 정보(이름·아이콘·시작 주소). 열쇠 없이도 준다(그림과 이름뿐)
    if (req.method === 'GET' && p === '/manifest.webmanifest') {
      res.writeHead(200, { ...SEC, 'Content-Type': 'application/manifest+json; charset=utf-8' });
      return res.end(JSON.stringify({ name: 'Garden', short_name: 'Garden', start_url: '/', scope: '/', display: 'standalone', background_color: '#f5f5f2', theme_color: '#f5f5f2', icons: [{ src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png', purpose: 'any' }] }));
    }
    // 홈 화면에 추가할 때 아이폰이 찾는 아이콘(apple-touch-icon*.png). 열쇠 없이도 준다(그림 하나, 내 Tailscale 기기만 닿는다)
    if ((req.method === 'GET' || req.method === 'HEAD') && /^\/(apple-touch-icon[\w-]*\.png|favicon\.ico)$/.test(p)) {
      if (touchIcon && iconBuf === undefined) try { iconBuf = fs.readFileSync(touchIcon); } catch { iconBuf = null; }
      if (!iconBuf) { res.writeHead(204, SEC); return res.end(); }
      res.writeHead(200, { ...SEC, 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400', 'Content-Length': iconBuf.length });
      return res.end(req.method === 'HEAD' ? undefined : iconBuf);
    }
    // 모르는 주소로 화면을 열면 첫 화면으로(2026-11-24: Safari가 방문 기록의 옛 시험 주소 /set을 채워 넣어 홈 화면 아이콘이 그 주소로 만들어졌다)
    if (req.method === 'GET' && isNav(req)) { res.writeHead(302, { ...SEC, Location: '/' }); return res.end(); }
    return deny(req, res, ctx, 'not-found', 404, '없는 주소예요');
  }

  // 폰 화면 HTML: 고치면 다음 요청부터(바뀐 시각을 본다)
  let shellCache = { at: 0, html: null };
  function phoneHtml() {
    if (!phonePage) return null;
    try {
      const m = fs.statSync(phonePage).mtimeMs;
      if (m !== shellCache.at) shellCache = { at: m, html: fs.readFileSync(phonePage, 'utf8') };
      return shellCache.html;
    } catch { return null; }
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
  async function proxy(req, res, ctx, sys, dev) {
    // 한 시스템은 한 곳에서만: 이 기기가 잡지 않았으면 여는 동작(nav)일 때 넘겨받기를 해 보고, 다른 곳이 보고 있으면 막는다.
    // 넘어간 뒤 남은 화면의 요청(저장·신호)은 막는다: 옛 화면이 다른 곳에서 고친 것을 덮어쓰지 않게
    const h0 = holderOf(sys.id); // 끊기거나 만료된 기기가 잡고 있던 것은 아무도 안 잡은 것으로
    const h = h0 && h0.who.startsWith('ext:') && !devices.list().some((d) => d.id === h0.who.slice(4)) ? null : h0;
    if (!h || h.who !== 'ext:' + dev.id) {
      if (!h || isNav(req)) {
        const c = claim(sys.id, dev.id, dev.name, false);
        if (!c.ok) return deny(req, res, ctx, 'held', 409, `${c.ask}. Garden 첫 화면에서 '여기서 열기'로 열어 주세요`);
      } else return deny(req, res, ctx, 'held', 409, `${h.name}(으)로 넘어갔어요. 여기서 다시 열어 주세요`);
    }
    let macPort = null;
    try { macPort = await ensure(sys.id, isNav(req)); } catch {}
    if (macPort?.guard) return deny(req, res, ctx, 'guard', 503, guardText(macPort.guard)); // 열 안전장치(5-2)
    if (macPort?.off) return deny(req, res, ctx, 'off', 503, `${macPort.off}에서 껐어요. 화면을 다시 열면 켜져요`); // 누가 직접 끔: 여는 동작으로만 다시
    if (!macPort) return deny(req, res, ctx, 'server', 502, `${sys.name} 서버를 켜지 못했어요`);
    lastUse.set(sys.id, now());
    const pub = originOf(sys.port), local = `http://localhost:${macPort}`;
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
    const ck = withoutCookie(headers.cookie, KEY);
    if (ck) headers.cookie = ck; else delete headers.cookie;
    const unsafe = !['GET', 'HEAD'].includes(req.method);
    if (!unsafe && isNav(req)) log({ ev: 'open', sys: sys.id, path: ctx.path, device: dev.id });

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
      h['content-security-policy'] = [...[].concat(h['content-security-policy'] || []), `frame-ancestors 'self' https://${host()}`];
      if (h['set-cookie']) { // 시스템이 열쇠와 같은 이름의 쿠키를 심지 못하게
        h['set-cookie'] = [].concat(h['set-cookie']).filter((c) => c.split('=')[0].trim() !== KEY);
        if (!h['set-cookie'].length) delete h['set-cookie'];
      }
      res.writeHead(pr.statusCode, pr.statusMessage, h);
      pr.pipe(res);
      if (unsafe) pr.on('end', () => log({ ev: 'save', sys: sys.id, method: req.method, path: ctx.path, status: pr.statusCode, device: dev.id }));
    });
    up.on('error', () => {
      if (!res.headersSent) deny(req, res, ctx, 'upstream', 502, `${sys.name} 서버에 닿지 못했어요`);
      else res.destroy();
    });
    res.on('close', () => { if (!up.destroyed) up.destroy(); });
    req.pipe(up);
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
    const sys = hp.port ? systems().find((s) => s.port === hp.port) : null;
    if (hp.port && !sys) return deny(req, res, ctx, 'port', 404, '없는 시스템이에요');
    if (req.method === 'OPTIONS') return deny(req, res, ctx, 'preflight', 403, '다른 화면에서 보낸 요청은 받지 않아요');
    if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== originOf(hp.port)) {
      return deny(req, res, ctx, 'origin', 403, '다른 화면에서 보낸 요청은 받지 않아요');
    }
    const dev = deviceOf(req);
    if (!sys) return doorRoute(req, res, ctx, dev);
    if (!dev) return deny(req, res, ctx, 'device', 401, '이 기기는 아직 등록되지 않았어요.', `<p><a href="${esc(originOf(null))}/">Garden 첫 화면에서 등록하기</a></p>`);
    if (state.hidden.includes(sys.id)) return deny(req, res, ctx, 'hidden', 404, `${sys.name}은(는) 외부 기기에서 숨겨 두었어요`);
    return proxy(req, res, ctx, sys, dev);
  }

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
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
    flushLog: () => logQ,
    inUse: (id, ms) => now() - (lastUse.get(id) || 0) < ms,
    account: () => state.account,
    pairing, devices, hidden, log,
  };
}

// 등록 화면(사용자와 정함 2026-11-24: QR로 들어온 폰을 맥으로 다시 돌려보내지 않게 한 흐름으로).
// 맥 메뉴 막대 Garden Gate 패널에서 '새 기기 연결'을 누르면 QR이 뜨고 10분 동안 등록을 받는다. 이 화면은 2초마다 그걸 확인해 저절로 넘어간다.
// 브라우저 탭이면 홈 화면에 추가하라고 안내하고(열쇠가 브라우저마다 따로라 쓸 곳에서 등록해야 한다), 홈 화면 앱이면 바로 숫자를 띄운다
const PAIR_PAGE = `<h1>Garden 연결</h1>
<div id="step"></div>
<div class="code" id="code"></div><p id="msg"></p>
<script>
const $ = (id) => document.getElementById(id);
const app = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
let here = app, busy = false, stopped = false, last = '';
const show = (html) => { if (html !== last) { $('step').innerHTML = html; last = html; } };
const WAIT = "<p>맥 메뉴 막대의 <b>Garden 아이콘 → '새 기기 연결'</b>을 눌러 주세요. 누르면 여기서 저절로 이어져요.</p>";
const ADD = "<p><b>홈 화면에 추가해서 쓰세요.</b></p><p>1. 브라우저의 공유 버튼 → '홈 화면에 추가'<br>2. 홈 화면에 생긴 <b>Garden</b> 아이콘으로 열기<br>3. 숫자가 뜨면 맥에서 같은 숫자를 보고 허락</p><p style='margin-top:16px'><a href='#' id='here'>홈 화면에 추가하지 않고 이 브라우저에서 쓰기</a></p>";
async function ask() {
  busy = true;
  $('msg').textContent = '';
  const r = await fetch('/garden/pair', { method: 'POST' }).catch(() => null);
  const j = r ? await r.json().catch(() => ({})) : { error: '맥에 닿지 못했어요' };
  if (!r || !r.ok) { $('msg').textContent = j.error || '등록하지 못했어요'; busy = false; return; }
  show('<p>맥 화면에 같은 숫자가 떴는지 보고, 맥에서 <b>허락</b>을 눌러 주세요.</p>');
  $('code').textContent = j.code;
  for (;;) {
    await new Promise((ok) => setTimeout(ok, 1500));
    const s = await fetch('/garden/pair/' + j.id).then((x) => x.json()).catch(() => ({ status: 'pending' }));
    if (s.status === 'approved') { location.replace('/'); return; }
    if (s.status === 'rejected') { // 거절되면 멈춘다. 다시 요청은 버튼을 눌렀을 때만
      $('code').textContent = '';
      $('msg').textContent = '';
      stopped = true;
      show("<p><b>맥에서 거절했어요.</b></p><p>다시 연결하려면 맥에서 '새 기기 연결'을 다시 누른 뒤 아래 버튼을 눌러 주세요.</p><button id='again'>다시 연결</button>");
      busy = false; return;
    }
    if (s.status !== 'pending') {
      $('code').textContent = '';
      $('msg').textContent = '시간이 지났어요.';
      busy = false; last = ''; return;
    }
  }
}
async function tick() {
  if (!busy && !stopped) {
    const o = await fetch('/garden/pair/open').then((x) => x.json()).catch(() => null);
    if (o?.registered) { location.replace('/'); return; }
    if (!here) show(ADD);
    else if (!o?.open) show(WAIT);
    else ask();
  }
  setTimeout(tick, 2000);
}
document.addEventListener('click', (e) => {
  if (e.target.id === 'here') { e.preventDefault(); here = true; last = ''; }
  if (e.target.id === 'again') { stopped = false; last = ''; }
});
tick();
</script>`;

module.exports = { HEAT, guardText, createDoor, parseHost, deviceName };
