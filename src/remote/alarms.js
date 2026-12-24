'use strict';
/* 예정 알림(2026-12-25 사용자와 정함, 처음 쓸 시스템은 Life Compass): 시스템이 "이때 이 알림을 보내 줘" 목록을 시스템 폴더 맨 위 alarms.json에 적어 두면
   Garden Gate가 그 시각에 보낸다. 시스템 서버는 볼 때만 켜져 있어 정해진 시각에 스스로 알릴 수 없고, 정기 작업(jobs.mjs)은 1시간마다·한 번에 하나라
   시각을 맞출 수 없다(긴 작업이 돌면 다른 시스템은 몇 시간 밀린다). 그래서 알림 시계는 정기 작업과 따로 Gate가 든다.
   목록은 통째로(사용자와 정함: 하나씩 추가·빼기 대신): 시스템은 지금 원하는 알림을 다 적고, 목록에서 빠진 것은 Gate가 지운다.
   빼기를 잊거나 실패해서 끝난 일(이미 한 일·지난 마감)의 알림이 오지 않게. 쓰는 쪽(서버·jobs.mjs·Claude)이 누구든 같은 파일 하나다.
   - 같은 알림(id + 시각)은 한 번만 보낸다. 같은 id의 시각을 바꾸면 새 알림이다(미루기)
   - 맥이 잠들었거나 Gate가 꺼져 있던 사이 지난 알림은 깨어나서 보낸다. 얼마나 늦었든(사용자 결정). 10분 넘게 늦으면 내용 끝에 원래 시각을 붙인다
   - 시각이 지난 뒤에 목록에서 빠진 것도 보낸다: 파일을 고친 시각이 알림 시각보다 뒤면 '시각이 지나서 뺀 것'(못 보냈으면 보낸다),
     앞이면 '취소한 것'(보내지 않는다). 그래서 시스템은 지난 알림을 언제 빼도 된다
   - 파일이 안 보이면(로그인 직후 OneDrive가 준비 전 등, 2026-11-08 설정 사고와 같은 경우) 10분 동안은 앞 목록을 그대로 쓴다. 다 지우려면 빈 목록을 쓴다
   - 알림 폭탄 막기(사용자와 정함): 시스템마다 목록은 안 보낸 것 중 이른 50개까지, 보내기는 24시간에 20개까지. 넘은 것은 보내지 않고 기록만
   Gate가 들고 있는 것은 시스템마다 마지막으로 읽은 목록과 보낸 기록뿐이다(userData/remote/alarms.json, 600).
   언제 보낼지만 정하고, 어디로 보낼지는 부르는 쪽(agent의 notify)이 정한다. Electron 없이 도는 모듈이라 시험은 node scripts/test-alarms.js */
const fs = require('fs');
const path = require('path');

const FILE = 'alarms.json';
const MAX_LIST = 50; // 시스템마다 보는 안 보낸 알림(시각이 이른 것부터)
const MAX_DAY = 20; // 시스템마다 24시간에 보내는 알림
const MAX_BYTES = 256e3; // 이보다 큰 파일은 읽지 않는다
const GONE_MS = 10 * 60e3; // 파일이 이만큼 계속 안 보이면 목록을 비운다
const KEEP_SENT = 7 * 24 * 3600e3; // 목록에서 빠진 뒤에도 보낸 기록을 남기는 기간(잠깐 빠졌다 다시 들어와도 또 보내지 않게)
const KEEP_LOG = 20; // 시스템마다 남기는 최근 보낸 기록(Gate 설정 창)
const LATE_MS = 10 * 60e3; // 이보다 늦게 보내면 원래 시각을 붙인다

const str = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
// 시각: 밀리초 숫자, 또는 시각까지 적은 ISO 글(2026-12-26T09:00 = 맥의 시각대, +09:00·Z도 된다).
// 날짜만(2026-12-26)은 받지 않는다: JavaScript가 UTC 자정(한국 오전 9시)으로 읽어 헷갈린다
function parseAt(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.round(v);
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v.trim())) return null;
  const t = Date.parse(v.trim());
  return Number.isNaN(t) ? null : t;
}
// 파일 내용 → 알림 목록. 형식이 틀리면 null(앞 목록을 그대로 둔다), 틀린 항목은 하나씩 버린다
function clean(raw) {
  const arr = Array.isArray(raw) ? raw : Array.isArray(raw?.alarms) ? raw.alarms : null;
  if (!arr) return null;
  const out = [], ids = new Set();
  for (const a of arr) {
    if (!a || typeof a !== 'object') continue;
    const id = str(a.id, 80), at = parseAt(a.at), title = str(a.title, 60), body = str(a.body, 160);
    if (!id || at == null || ids.has(id) || (!title && !body)) continue;
    ids.add(id);
    out.push({ id, at, title, body, path: typeof a.path === 'string' && /^#[^\s]{0,200}$/.test(a.path) ? a.path : '' });
  }
  return out;
}
const keyOf = (a) => `${a.id}@${a.at}`;
const hm = (t) => { const d = new Date(t), p = (n) => String(n).padStart(2, '0'); return `${p(d.getHours())}:${p(d.getMinutes())}`; };
const whenText = (t, now) => (new Date(t).toDateString() === new Date(now).toDateString() ? hm(t) : `${new Date(t).getMonth() + 1}/${new Date(t).getDate()} ${hm(t)}`);

function createAlarms(o) {
  const tickMs = o.tickMs || 15e3, now = o.now || Date.now, log = o.log || (() => {});
  let st = { sys: {} };
  try { const j = JSON.parse(fs.readFileSync(o.stateFile, 'utf8')); if (j && typeof j.sys === 'object') st = j; } catch {}
  let dirty = false;
  const save = () => {
    if (!dirty) return;
    dirty = false;
    try {
      const tmp = o.stateFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(st) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, o.stateFile);
    } catch (e) { log('예정 알림 기록을 쓰지 못함', e.message); }
  };
  const fresh = () => ({ list: [], sent: {}, day: [], log: [] });

  // 파일이 바뀌었으면 다시 읽는다. 돌려주는 것: 시각이 지난 뒤에 목록에서 빠져서 지금 보내야 하는 것
  function reread(s, file, t) {
    let S = st.sys[s.id], stat = null;
    try { stat = fs.statSync(file); } catch {}
    if (!stat || !stat.isFile()) {
      if (!S) return [];
      if (!S.missingSince) { S.missingSince = t; dirty = true; }
      else if (t - S.missingSince >= GONE_MS && (S.list.length || S.mtime)) { // 정말 없어졌다
        S.list = []; S.mtime = 0; S.size = 0; delete S.over; delete S.bad; dirty = true;
        log('예정 알림 파일이 없어져 목록을 비움', s.id);
      }
      return [];
    }
    if (S?.missingSince) { delete S.missingSince; dirty = true; }
    if (S && stat.mtimeMs === S.mtime && stat.size === S.size) return [];
    if (!S) S = st.sys[s.id] = fresh();
    S.mtime = stat.mtimeMs; S.size = stat.size; dirty = true; // 못 읽은 파일도 바뀔 때까지 다시 읽지 않는다
    if (stat.size > MAX_BYTES) { S.bad = 'big'; log('예정 알림 파일이 너무 큼', s.id, stat.size); return []; }
    let list = null;
    try { list = clean(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch {}
    if (!list) { S.bad = 'format'; log('예정 알림 파일을 읽지 못함(형식)', s.id); return []; } // 쓰는 중이었을 수 있다: 앞 목록 그대로
    delete S.bad;
    const keys = new Set(list.map(keyOf));
    // 시각이 지난 뒤에 빠진 것(파일을 고친 시각이 알림 시각 뒤): 못 보냈으면 보낸다. 앞이면 취소한 것
    const late = S.list.filter((a) => !keys.has(keyOf(a)) && !S.sent[keyOf(a)] && a.at <= stat.mtimeMs && a.at <= t);
    // 폭탄 막기: 안 보낸 것 중 이른 50개만(보낸 것은 남겨 둔다: 다시 보내지 않게 기록을 지키는 데만 쓴다)
    const pend = list.filter((a) => !S.sent[keyOf(a)]).sort((x, y) => x.at - y.at);
    if (pend.length > MAX_LIST) {
      const keep = new Set(pend.slice(0, MAX_LIST).map(keyOf));
      list = list.filter((a) => S.sent[keyOf(a)] || keep.has(keyOf(a)));
      if (S.over !== pend.length - MAX_LIST) log('예정 알림이 50개를 넘어 이른 50개만 봄', s.id, pend.length);
      S.over = pend.length - MAX_LIST;
    } else delete S.over;
    S.list = list;
    for (const k of Object.keys(S.sent)) if (!keys.has(k) && t - S.sent[k] > KEEP_SENT) delete S.sent[k];
    return late;
  }

  function fire(s, S, a, t) {
    S.sent[keyOf(a)] = t;
    S.day = S.day.filter((x) => t - x < 24 * 3600e3);
    const limit = S.day.length >= MAX_DAY;
    if (!limit) S.day.push(t);
    S.log = [{ id: a.id, at: a.at, sent: t, title: a.title || a.body, ...(limit ? { limit: 1 } : {}) }, ...S.log].slice(0, KEEP_LOG);
    dirty = true;
    if (limit) { log('예정 알림: 24시간에 20개를 넘어 보내지 않음', s.id, a.id); return; }
    const late = t - a.at >= LATE_MS ? `${whenText(a.at, t)} 예정` : '';
    const note = { title: a.title || s.name, body: [a.body, late].filter(Boolean).join(' · '), path: a.path, tag: a.id };
    log('예정 알림 보냄', s.id, a.id, late ? `늦게(${Math.round((t - a.at) / 60e3)}분)` : '');
    try { o.notify?.(s, note); } catch (e) { log('예정 알림을 보내지 못함', s.id, e.message); }
  }

  let timer = null, closed = false;
  function tick() {
    if (closed) return;
    const t = now();
    let fired = false;
    for (const s of o.systems() || []) {
      if (!s?.id || !s.cwd || s.exists === false) continue; // 폴더가 안 보이는 시스템(OneDrive 준비 전 등)은 앞 목록 그대로 두고 건너뛴다
      const late = reread(s, path.join(s.cwd, FILE), t);
      const S = st.sys[s.id];
      if (!S) continue;
      const due = [...late, ...S.list.filter((a) => a.at <= t && !S.sent[keyOf(a)])].sort((x, y) => x.at - y.at);
      for (const a of due) { fire(s, S, a, t); fired = true; }
    }
    const was = dirty;
    save();
    if (was) o.changed?.(fired);
  }

  timer = setInterval(tick, tickMs);
  timer.unref?.();
  setImmediate(tick); // 켜지자마자: Gate가 꺼져 있던 사이 지난 알림을 바로(파일이 아직 안 보여도 앞 목록으로)
  return {
    tick,
    // Gate 설정 창: 목록이 있거나 보낸 기록이 있는 시스템마다 다음 알림들·최근 보낸 것
    info() {
      const out = [];
      for (const s of o.systems() || []) {
        const S = st.sys[s?.id];
        if (!S || (!S.list.length && !S.log.length && !S.bad)) continue;
        const next = S.list.filter((a) => !S.sent[keyOf(a)]).sort((x, y) => x.at - y.at);
        out.push({ id: s.id, name: s.name, n: next.length, next: next.slice(0, 10).map((a) => ({ at: a.at, title: a.title || s.name, body: a.body })), over: S.over || 0, recent: S.log.slice(0, 10), bad: S.bad || null, missing: !!S.missingSince });
      }
      return out;
    },
    close() { closed = true; clearInterval(timer); save(); },
  };
}

module.exports = { createAlarms, FILE, clean, parseAt, MAX_LIST, MAX_DAY };
