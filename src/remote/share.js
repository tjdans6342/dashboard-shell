// 공유 링크(2026-12-25 사용자 결정: 시스템에서 만든 파일 하나를 남에게 보여 주기. 노션의 웹 공유처럼 파일마다 켜고 막는다).
// 보기만, 링크를 아는 사람 누구나(로그인 없이). 맥이 켜져 있고 외부 기기 연결이 켜져 있을 때만 열린다(PC 접속과 같은 손님 입구 · Funnel 8443).
// 주는 것은 고른 파일과 그 파일이 화면에 쓰는 파일뿐이다: HTML·CSS·스크립트·마크다운에서 상대 경로로 부르는 그림·CSS·스크립트·글꼴·데이터.
// 다른 HTML로 가는 링크(<a href>)는 넣지 않는다(그 페이지까지 공유되지 않게). 원본을 그대로 읽으므로 고치면 바로 반영되고, 원본은 바꾸지 않는다.
// 이 파일은 목록(shares.json)과 '함께 보이는 파일' 찾기만 한다. 주소를 받아 파일을 주는 것은 문(door.js shareRoute)
'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { fileIn, hiddenIn } = require('./door');

const MAX_SHARES = 100;
const MAX_REFS = 300;           // 한 공유에 함께 보이는 파일
const SCAN_BYTES = 4 << 20;     // 이보다 큰 파일에서는 부르는 파일을 찾지 않는다
const DEPTH = 4;                // CSS가 부르는 CSS가 부르는 그림…
const SEEN_MS = 10 * 60e3;      // 같은 곳(IP)에서 10분 안에 다시 열면 한 번으로 센다
const TOKEN = /^[A-Za-z0-9_-]{24,64}$/;

// 스크립트 안의 글자 중 파일처럼 보이는 것(HTML은 넣지 않는다: 다른 페이지로 가는 주소일 수 있다)
const ASSET_EXT = 'png|jpe?g|gif|webp|avif|svg|ico|bmp|css|m?js|json|csv|tsv|txt|md|xml|woff2?|ttf|otf|mp4|m4v|webm|mov|mp3|m4a|wav|ogg|pdf|wasm';
const JS_LIT = new RegExp(`(['"\`])([^'"\`\\n\\r<>{}]{1,300}?\\.(?:${ASSET_EXT}))\\1`, 'gi');
const SKIP = /^(?:[a-z][\w+.-]*:|\/\/|#|\/|\$\{)/i; // 다른 주소·data:·페이지 안 위치·맨 위(/)부터인 주소는 이 폴더의 파일이 아니다
const LINK_REL = /\b(stylesheet|icon|preload|prefetch|modulepreload|manifest|apple-touch-icon|mask-icon)\b/i;
const NO_HREF = new Set(['a', 'area', 'base', 'form']);

const nfc = (s) => String(s).normalize('NFC');
const posix = (rel) => rel.split(path.sep).join('/');

function clean(u) {
  u = String(u || '').trim().replace(/&amp;/g, '&');
  if (!u || SKIP.test(u)) return null;
  u = u.split(/[?#]/)[0];
  try { u = decodeURIComponent(u); } catch {}
  return u && !u.includes('\0') ? u : null;
}
const cssRefs = (src) => [...src.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)].map((m) => m[2]).concat([...src.matchAll(/@import\s+(['"])([^'"]+)\1/gi)].map((m) => m[2]));
const jsRefs = (src) => [...src.matchAll(JS_LIT)].map((m) => m[2]);
const mdRefs = (src) => [...src.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g)].map((m) => m[1]);
function htmlRefs(src) {
  const urls = [];
  for (const m of src.matchAll(/<([a-zA-Z][\w:-]*)\b([^>]*)>/g)) {
    const tag = m[1].toLowerCase(), attrs = {};
    for (const a of m[2].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? '';
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'style') urls.push(...cssRefs(v));
      else if (k === 'srcset' || k === 'imagesrcset') for (const part of v.split(',')) urls.push(part.trim().split(/\s+/)[0]);
      else if (['src', 'data-src', 'poster', 'background'].includes(k) || (k === 'data' && tag === 'object')) urls.push(v);
      else if ((k === 'href' || k === 'xlink:href') && !NO_HREF.has(tag) && (tag !== 'link' || LINK_REL.test(attrs.rel || ''))) urls.push(v);
    }
  }
  for (const m of src.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) urls.push(...cssRefs(m[1]));
  for (const m of src.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) if (!/\bsrc\s*=/i.test(m[1])) urls.push(...jsRefs(m[2]));
  return urls;
}
function refsIn(file, src) {
  const ext = path.extname(file).slice(1).toLowerCase();
  if (['html', 'htm', 'svg'].includes(ext)) return htmlRefs(src);
  if (ext === 'css') return cssRefs(src);
  if (['js', 'mjs'].includes(ext)) return jsRefs(src);
  if (['md', 'markdown'].includes(ext)) return [...mdRefs(src), ...htmlRefs(src)];
  return [];
}

// 고른 파일(rel, 시스템 폴더 기준)이 화면에 쓰는 파일들(시스템 폴더 기준 경로, '/'로). 브라우저가 부를 주소와 같게 글자 그대로 잇는다
// (심볼릭 링크는 따라간 실제 위치가 폴더 안인지만 본다). 숨김(.env 등)·폴더 밖·없는 파일은 뺀다(.garden은 넣는다: 브리프 모양)
async function refsOf(root, rel) {
  const top = await fsp.realpath(root).catch(() => null);
  if (!top) return [];
  const found = new Map(); // nfc → 그대로
  const queue = [{ lex: rel, depth: 0 }];
  while (queue.length && found.size < MAX_REFS) {
    const { lex, depth } = queue.shift();
    const abs = path.join(top, lex);
    const st = await fsp.stat(abs).catch(() => null);
    if (!st?.isFile() || st.size > SCAN_BYTES) continue;
    const ext = path.extname(abs).slice(1).toLowerCase();
    if (!['html', 'htm', 'svg', 'css', 'js', 'mjs', 'md', 'markdown'].includes(ext)) continue;
    const src = await fsp.readFile(abs, 'utf8').catch(() => null);
    if (src == null) continue;
    for (const u of refsIn(abs, src)) {
      const c = clean(u);
      if (!c) continue;
      const r = path.relative(top, path.resolve(path.dirname(abs), c));
      if (!r || r.startsWith('..') || path.isAbsolute(r) || hiddenIn(r)) continue;
      const key = nfc(posix(r));
      if (found.has(key) || key === nfc(posix(rel))) continue;
      const f = await fileIn(top, path.join(top, r));
      if (f.why) continue;
      found.set(key, posix(r));
      if (found.size >= MAX_REFS) break;
      if (depth < DEPTH) queue.push({ lex: r, depth: depth + 1 });
    }
  }
  return [...found.values()].sort((a, b) => a.localeCompare(b));
}

/**
 * @param {object} o
 * @param {string} o.dataDir  목록을 두는 곳(userData/remote). 링크 열쇠가 들어 있어 600
 * @param {() => {id: string, name: string, root: string}[]} o.systems  공유할 수 있는 시스템(폴더가 있는 것)
 * @param {() => number} [o.now]
 * @param {() => void} [o.onChange]  목록이 바뀜(만들기·막기·열어 본 횟수)
 */
function createShares({ dataDir, systems, now = Date.now, onChange = () => {} }) {
  const file = path.join(dataDir, 'shares.json');
  let list = [];
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(j.shares)) list = j.shares.filter((s) => s && TOKEN.test(s.token) && typeof s.sys === 'string' && typeof s.rel === 'string');
  } catch {}
  const save = () => {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ shares: list }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  let dirty = null;
  const saveSoon = () => { if (!dirty) dirty = setTimeout(() => { dirty = null; try { save(); } catch {} }, 30e3); dirty.unref?.(); };
  const sysOf = (id) => systems().find((s) => s.id === id) || null;
  const cache = new Map(); // 공유 id → { at, mtime, set }
  const seenAt = new Map(); // `${id}|${ip}` → 시각

  // 공유할 수 있는 파일인지 보고, 함께 보이는 파일을 찾는다(공유 만들기 전에 보여 준다)
  async function check(sysId, rel) {
    const sys = sysOf(sysId);
    if (!sys) return { ok: false, why: '시스템을 찾지 못했어요' };
    rel = posix(path.normalize(String(rel || '')).replace(/^[/\\]+/, ''));
    if (!rel || rel === '.' || rel.startsWith('..')) return { ok: false, why: '시스템 폴더 안 파일만 공유할 수 있어요' };
    const f = await fileIn(sys.root, path.join(sys.root, rel));
    if (f.why) return { ok: false, why: /숨김/.test(f.why) ? '숨김 파일은 공유할 수 없어요' : /밖/.test(f.why) ? '시스템 폴더 안 파일만 공유할 수 있어요' : f.why };
    rel = posix(f.rel); // 심볼릭 링크면 실제 위치로(주소의 경로가 폴더 구조와 같아야 상대 경로 그림·CSS가 뜬다)
    return { ok: true, sys: sys.id, rel, files: await refsOf(sys.root, rel), share: pub(list.find((s) => s.sys === sys.id && nfc(s.rel) === nfc(rel))) };
  }
  const pub = (s) => (s ? { ...s } : null);
  return {
    TOKEN,
    check,
    async make(sysId, rel) {
      const c = await check(sysId, rel);
      if (!c.ok) return c;
      if (c.share) return { ok: true, share: c.share, files: c.files, existing: true }; // 파일 하나에 링크 하나(노션처럼)
      if (list.length >= MAX_SHARES) return { ok: false, why: `공유는 ${MAX_SHARES}개까지예요. 안 쓰는 것을 먼저 막아 주세요` };
      const s = { id: crypto.randomBytes(6).toString('hex'), token: crypto.randomBytes(18).toString('base64url'), sys: c.sys, rel: c.rel, at: now(), views: 0, last: null };
      list.push(s);
      save();
      onChange();
      return { ok: true, share: pub(s), files: c.files };
    },
    stop(id) {
      const s = list.find((x) => x.id === id);
      if (!s) return null;
      list = list.filter((x) => x !== s);
      cache.delete(s.id);
      save();
      onChange();
      return pub(s);
    },
    list: () => list.map(pub),
    count: () => list.length,
    byToken: (t) => (TOKEN.test(String(t || '')) ? list.find((s) => s.token === t) || null : null),
    sysOf,
    // 함께 보이는 파일(nfc 경로). 원본을 고치면 다시 찾는다(5초에 한 번까지 파일 시각을 보고, 1분마다는 새로)
    async refs(s) {
      const sys = sysOf(s.sys);
      if (!sys) return new Set();
      const c = cache.get(s.id), t = now();
      if (c && t - c.at < 5000) return c.set;
      const st = await fsp.stat(path.join(sys.root, s.rel)).catch(() => null);
      if (c && st && c.mtime === st.mtimeMs && t - c.at < 60e3) { c.at = t; return c.set; }
      const set = new Set((await refsOf(sys.root, s.rel)).map(nfc));
      cache.set(s.id, { at: t, mtime: st?.mtimeMs ?? null, set });
      return set;
    },
    // 누가 그 페이지를 열었다: 같은 곳에서 10분 안에 다시 연 것은 세지 않는다. 센 것이면 true(문이 기록에 남긴다)
    seen(id, ip) {
      const s = list.find((x) => x.id === id);
      if (!s) return false;
      const k = `${id}|${ip}`, t = now();
      if (t - (seenAt.get(k) || 0) < SEEN_MS) return false;
      seenAt.set(k, t);
      if (seenAt.size > 2000) seenAt.clear();
      s.views = (s.views || 0) + 1;
      s.last = t;
      saveSoon();
      onChange();
      return true;
    },
    flush() { if (dirty) { clearTimeout(dirty); dirty = null; } try { save(); } catch {} },
  };
}

module.exports = { createShares, refsOf, htmlRefs, cssRefs, jsRefs };
