// 할 일(2026-11-11 사용자 요청: 채팅 한 번이 작업 하나가 아니다. 무엇이 병렬로 돌고, 무엇이 하다 멈췄고, 무엇을 미뤘는지 몰랐다).
// 단위는 대화에서 찾아내지 않는다(요청 줄만 보고 묶었더니 몇 주짜리 줄기 크기로 뭉쳤다). coding-test-educator-business-OS처럼
// 시스템의 Claude가 결정하는 순간 docs/TODO.md 표에 적고(규칙은 .garden/GARDEN.md), Garden은 그 표를 읽어 보이며
// 대화 기록의 요청마다 어느 할 일을 하는지만 Haiku로 골라(목록에서 고르기는 찾아내기보다 정확하다) 진행 중을 붙인다.
// 고른 결과는 userData/tasks/<폴더 슬러그>.json. 시스템 폴더에는 GARDEN.md 사본과 사용자가 고른 판단 칸만 쓴다
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { readLog, oneLine } = require('./claude-log');

/* ---------- Garden 규칙(GARDEN.md): 원본은 앱 안 하나, 시스템마다 사본 .garden/GARDEN.md + CLAUDE.md의 @.garden/GARDEN.md 한 줄 ----------
   프로젝트 밖 파일을 @로 불러오면 처음에 허락을 묻는데 headless(채팅 모드)에서는 답할 곳이 없어 멈췄다(2026-11-11 확인). 그래서 사본을 둔다 */
const GUIDE_DIR = path.join(__dirname, 'garden');
// .garden/에 두는 사본들. GARDEN.md만 CLAUDE.md가 @로 불러오고(대화마다 읽힘), 나머지는 GARDEN.md가 가리켜 필요할 때 읽는다
const GUIDE_FILES = ['GARDEN.md', 'style-guide.md', 'style-guide.html', 'brief.css', 'brief-template.html', 'jobs.md', 'alarms.md', 'workflow-map.js', 'workflow-map.css', 'workflow-map.html', 'phone-check.js']; // jobs.md = 정기 작업 약속(GARDEN.md '서버가 있는 시스템'이 가리킨다), alarms.md = 예정 알림 약속(같은 절), workflow-map = 흐름 지도 틀과 예시(style-guide '흐름 지도'), phone-check = 393px 폰 점검(style-guide '폰')
const GUIDE_LINE = '@.garden/GARDEN.md';
const guidePath = (cwd, f = 'GARDEN.md') => path.join(cwd, '.garden', f);
function writeAtomic(f, text) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f + '.tmp', text);
  fs.renameSync(f + '.tmp', f);
}
const linked = (cwd) => fs.existsSync(guidePath(cwd));
// 연결: 사본을 두고 CLAUDE.md 첫 제목 아래에 한 줄을 넣는다(이미 있으면 그대로). CLAUDE.md가 없으면 그 한 줄로 만든다
function link(cwd) {
  for (const g of GUIDE_FILES) writeAtomic(guidePath(cwd, g), fs.readFileSync(path.join(GUIDE_DIR, g), 'utf8'));
  const f = path.join(cwd, 'CLAUDE.md');
  let s = '';
  try { s = fs.readFileSync(f, 'utf8'); } catch {}
  if (s.split('\n').some((l) => l.trim() === GUIDE_LINE)) return;
  if (!s) return writeAtomic(f, GUIDE_LINE + '\n');
  const L = s.split('\n');
  const h = L.findIndex((l) => /^#\s/.test(l));
  if (h < 0) L.unshift(GUIDE_LINE, '');
  else L.splice(h + 1, 0, '', GUIDE_LINE);
  writeAtomic(f, L.join('\n'));
}
// 원본이 바뀌면(Garden 새 버전) 연결된 시스템(.garden/GARDEN.md가 있음)의 사본을 새로 쓴다. 나중에 더한 파일은 없으면 만든다. 동기화 폴더라 비동기로
async function syncGuides(cwds) {
  const texts = GUIDE_FILES.map((g) => [g, fs.readFileSync(path.join(GUIDE_DIR, g), 'utf8')]);
  for (const cwd of cwds) {
    if (!(await fs.promises.access(guidePath(cwd)).then(() => true, () => false))) continue; // 연결 안 된 시스템
    for (const [g, text] of texts) {
      const f = guidePath(cwd, g);
      try {
        if ((await fs.promises.readFile(f, 'utf8').catch(() => null)) !== text) { await fs.promises.writeFile(f + '.tmp', text); await fs.promises.rename(f + '.tmp', f); }
      } catch {}
    }
  }
}

/* ---------- docs/TODO.md: 첫 표(칸 '할 일'·'판단', 있으면 '흐름'·'이유') ---------- */
const TODO_FILES = ['docs/TODO.md', 'TODO.md'];
const STATES = ['할 일', '보류', '끝남'];
const cells = (line) => {
  const out = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\' && line[i + 1] === '|') { cur += '\\|'; i++; continue; }
    if (line[i] === '|') { out.push(cur); cur = ''; continue; }
    cur += line[i];
  }
  out.push(cur);
  return out; // 맨 앞·맨 뒤는 표 바깥(보통 빈 칸)
};
const plain = (s) => String(s || '').replace(/\\\|/g, '|').replace(/\*\*|`/g, '').trim();
// 이유의 첫 문장 = 언제 다시 볼지
const whenOf = (why) => { const m = plain(why).match(/^(.+?)[.。](\s|$)/); return m ? m[1].trim() : ''; };
function parseTodo(text) {
  const L = text.split('\n');
  for (let i = 0; i < L.length - 1; i++) {
    if (!/^\s*\|/.test(L[i]) || !/^\s*\|[\s:|-]+\|?\s*$/.test(L[i + 1])) continue;
    const head = cells(L[i]).map(plain);
    const col = (n) => head.indexOf(n);
    if (col('할 일') < 0 || col('판단') < 0) continue;
    const items = [];
    for (let j = i + 2; j < L.length && /^\s*\|/.test(L[j]); j++) {
      const c = cells(L[j]);
      const name = plain(c[col('할 일')]);
      if (!name) continue;
      const why = col('이유') >= 0 ? plain(c[col('이유')]) : '';
      items.push({ name, flow: col('흐름') >= 0 ? plain(c[col('흐름')]) : '', state: plain(c[col('판단')]), why, when: whenOf(why), line: j });
    }
    return { items, col: col('판단') };
  }
  return null;
}
async function readTodo(cwd) {
  for (const rel of TODO_FILES) {
    const f = path.join(cwd, rel);
    if (!fs.existsSync(f)) continue;
    // OneDrive '클라우드에만' 파일은 내려받는 동안 오래 걸릴 수 있다: 메인 프로세스를 멈추지 않게 비동기로, 5초까지만
    const text = await Promise.race([fs.promises.readFile(f, 'utf8'), new Promise((r) => setTimeout(() => r(null), 5000))]).catch(() => null);
    if (text == null) return { rel, err: '파일을 읽지 못했어요 (내려받는 중일 수 있어요)' };
    const t = parseTodo(text);
    return t ? { rel, items: t.items } : { rel, items: null };
  }
  return { rel: null, items: null };
}
// 패널에서 판단 칸만 바꾼다(사용자 결정: Claude를 거치지 않고 바로). 다른 칸·줄은 그대로
async function setState(cwd, name, state) {
  if (!STATES.includes(state)) return false;
  for (const rel of TODO_FILES) {
    const f = path.join(cwd, rel);
    if (!fs.existsSync(f)) continue;
    const text = await fs.promises.readFile(f, 'utf8');
    const t = parseTodo(text);
    const it = t?.items.find((x) => x.name === name);
    if (!it) return false;
    const L = text.split('\n'), c = cells(L[it.line]);
    c[t.col] = ` ${state} `;
    L[it.line] = c.join('|');
    await fs.promises.writeFile(f + '.tmp', L.join('\n'));
    await fs.promises.rename(f + '.tmp', f);
    return true;
  }
  return false;
}

/* ---------- 요청마다 어느 할 일인지: Haiku가 목록에서 고른다 ---------- */
const FIRST_DAYS = 3;            // 처음 고를 때 거슬러 읽는 날
const BATCH = 40;                // 한 번에 보내는 요청 수
const TURN_KEEP = 7 * 86400000;  // 고른 요청을 기억하는 기간(펼친 할 일에 보인다)
const REPICK = 12 * 3600000;     // 목록이 바뀌면 다시 고르는 '목록에 없음' 요청의 기간
// 작업이 아닌 Claude Code 명령 (스킬 /deck-maker 같은 건 작업이다)
const NOT_WORK = /^\/(usage|context|clear|model|compact|cost|status|help|config|login|logout|resume|rename|exit|effort|theme|doctor|permissions|memory|agents|mcp|hooks|init|fast|vim)\b/;
const SYSTEM = '너는 사용자가 Claude에게 한 요청이 할 일 목록의 어느 항목을 하는 것인지 고르는 도구다. 설명 없이 JSON만 출력한다.';

function prompt(name, items, before, turns) {
  const conv = new Map();
  const tag = (sid) => { if (!conv.has(sid)) conv.set(sid, String.fromCharCode(65 + (conv.size % 26)) + (conv.size >= 26 ? Math.floor(conv.size / 26) : '')); return conv.get(sid); };
  const at = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const no = new Map(items.map((x, i) => [x.name, i + 1]));
  const list = items.map((x, i) => `${i + 1}. ${x.flow ? `[${x.flow}] ` : ''}${x.name} — ${x.state}${x.why ? ` — ${oneLine(x.why, 140)}` : ''}`);
  const prev = before.map((x) => `[대화 ${tag(x.sid)}] 요청: ${x.ask} → 할 일 ${no.get(x.item) || '없음'}`);
  const lines = turns.map((x, n) => `${n}. [${at(x.at)} · 대화 ${tag(x.sid)}] 요청: ${x.ask}${x.reply ? ` → 답: ${x.reply}` : ''}`);
  return `'${name}' 시스템의 할 일 목록과, 사용자가 Claude에게 한 새 요청들이 있다. 새 요청마다 목록의 어느 할 일을 하는 것인지 번호를 골라 줘.
- 그 할 일을 하거나, 그 일 안의 수정·피드백·확인·질문·커밋이면 그 할 일이다.
- "진행", "ㅇㅇ", "커밋해"처럼 짧게 이어 가는 요청은 같은 대화의 바로 앞 요청과 같은 할 일이다. 다만 그 요청이 새 일을 시키면 아래 규칙을 따른다.
- 판단이 끝남인 할 일은 그 일을 하던 요청이나 결과를 확인·질문하는 요청일 때만 고른다. 끝난 일에 이어 새 일을 시작하거나 범위를 넓히는 요청은 목록에서 그 새 일을 고르고, 없으면 null.
- 목록의 어느 것과도 관계없으면 null.

할 일 목록:
${list.join('\n')}
${prev.length ? `\n같은 대화의 앞 요청(이미 고름, 참고):\n${prev.join('\n')}\n` : ''}
새 요청(시간순):
${lines.join('\n')}

출력(JSON만): {"assign":[{"n":0,"item":3},{"n":1,"item":null}]}
새 요청 번호를 하나도 빠짐없이 적는다.`;
}

// 사용자의 claude를 잠깐 띄워 묻는다: Haiku, 도구·MCP 없음, 사용자 설정(훅)은 읽지 않음, 기록 안 남김, 빈 폴더라 CLAUDE.md도 없음 (약 3초)
function askClaude(dir, env, text, track) {
  return new Promise((resolve) => {
    fs.mkdirSync(dir, { recursive: true });
    const p = spawn('/bin/zsh', ['-l', '-c', 'exec claude -p --model haiku --no-session-persistence --output-format json --tools "" --strict-mcp-config --setting-sources project --system-prompt "$GARDEN_TASK_SYSTEM"'],
      { cwd: dir, env: { ...env, GARDEN_TASK_SYSTEM: SYSTEM } });
    track?.(p);
    let out = '';
    const timer = setTimeout(() => p.kill(), 120000);
    p.stdout.on('data', (d) => { out += d; });
    p.stdin.on('error', () => {});
    p.stdin.end(text);
    p.on('error', () => resolve({ err: 'claude를 실행하지 못했어요' }));
    p.on('exit', () => {
      clearTimeout(timer);
      let j;
      try { j = JSON.parse(out); } catch { return resolve({ err: 'claude 응답을 읽지 못했어요' }); }
      if (j.is_error) return resolve({ err: oneLine(j.result || 'claude 오류', 160) });
      const r = String(j.result || ''), a = r.indexOf('{'), b = r.lastIndexOf('}');
      try { resolve({ data: JSON.parse(r.slice(a, b + 1)) }); } catch { resolve({ err: '고른 결과가 JSON이 아니에요' }); }
    });
  });
}

function createTasks({ dir, env, track }) {
  const runDir = path.join(dir, 'run');
  const file = (cwd) => path.join(dir, cwd.replace(/[^a-zA-Z0-9]/g, '-') + '.json');
  const fresh = () => ({ seen: {}, upto: 0, turns: [], items: {} });
  const load = (cwd) => { try { return { ...fresh(), ...JSON.parse(fs.readFileSync(file(cwd), 'utf8')) }; } catch { return fresh(); } };
  const store = (cwd, s) => writeAtomic(file(cwd), JSON.stringify(s));
  const key = (x) => `${x.sid}@${x.at}`;
  // 끝난 시각(최근 끝남, 2026-11-11 사용자 요청: 방금 끝낸 일이 맨 아래 끝남 더미에 묻혔다): 표의 판단이 끝남으로 바뀌는 것을 본 순간.
  // 처음 보는 표에서 이미 끝남이던 것은 마지막으로 손댄 시각, 없으면 이유의 날짜. 고르기(run)와 따로 저장해 서로 덮어쓰지 않는다
  const doneFile = (cwd) => file(cwd).replace(/\.json$/, '.done.json');
  function doneTimes(cwd, items, map) {
    let st = null;
    try { st = JSON.parse(fs.readFileSync(doneFile(cwd), 'utf8')); } catch {}
    const first = !st, now = Date.now();
    let changed = first;
    st ||= {};
    const guess = (it) => { const d = it.why.match(/(\d{4})-(\d{2})-(\d{2})/); return map[it.name]?.last || (d ? new Date(+d[1], d[2] - 1, d[3], 12).getTime() : 0); };
    for (const it of items) {
      const p = st[it.name];
      if (it.state !== '끝남') { if (p?.state !== it.state) { st[it.name] = { state: it.state }; changed = true; } continue; }
      if (!p) { st[it.name] = { state: '끝남', at: first ? guess(it) : now }; changed = true; } else if (p.state !== '끝남') { st[it.name] = { state: '끝남', at: now }; changed = true; }
    }
    const names = new Set(items.map((x) => x.name));
    for (const n of Object.keys(st)) if (!names.has(n)) { delete st[n]; changed = true; }
    if (changed) try { writeAtomic(doneFile(cwd), JSON.stringify(st)); } catch {}
    return items.map((x) => (x.state === '끝남' ? { ...x, doneAt: st[x.name]?.at || 0 } : x));
  }
  const busy = new Map(); // cwd → 진행 중인 고르기 (같은 시스템은 하나씩. 도중에 또 부르면 끝난 뒤 한 번 더)

  // 할 일마다 마지막으로 손댄 시각·세션. 기억하는 요청에서 다시 계산하고, 기간이 지나 빠진 요청의 시각은 그대로 둔다
  function touch(s) {
    for (const x of s.turns) {
      if (!x.item) continue;
      const it = (s.items[x.item] ||= { last: 0, sid: '' });
      const t = x.end || x.at;
      if (t >= it.last) { it.last = t; it.sid = x.sid; }
    }
  }

  async function run(cwd, name, items) {
    const s = load(cwd);
    const now = Date.now(), since = s.upto ? Math.min(s.upto, now) - 86400000 : now - FIRST_DAYS * 86400000;
    const ses = readLog([cwd], since, 40)[cwd] || [];
    const known = new Map(s.turns.map((x) => [key(x), x]));
    const todo = [];
    for (const x of ses) {
      for (const t of x.turns) {
        const k = known.get(key(t));
        if (k) { k.end = Math.max(k.end || 0, t.end || 0); k.reply = t.reply || k.reply; continue; } // 진행 중이던 요청이 끝났으면 시각을 늘린다
        if (s.seen[key(t)]) continue;
        if (NOT_WORK.test(t.ask)) { s.seen[key(t)] = 1; continue; }
        todo.push(t);
      }
    }
    todo.sort((a, b) => a.at - b.at);
    let err = null;
    // 목록이 없으면 고를 것이 없다. 나중에 목록이 생기면 그때 최근 요청부터 고른다
    if (items?.length) {
      const names = items.map((x) => x.name);
      // 남은 할 일 목록이 바뀌면(Claude가 새 일을 적음 등) 목록에 없던 최근 요청을 다시 고른다.
      // 새 일은 Claude가 일을 시작한 뒤에 적는 일이 많아, 시작할 때 고른 요청이 '목록에 없음'으로 남았다(2026-11-11)
      // 끝난 일에 붙은 세션의 마지막 요청도 다시 고른다(끝난 일 뒤에 시킨 새 일이 그 일로 골라지는 일이 있다. 패널은 이것도 '목록에 없음'으로 보인다)
      const listKey = items.filter((x) => x.state !== '끝남').map((x) => x.name).join('\n');
      const done = new Set(items.filter((x) => x.state === '끝남').map((x) => x.name)), lastAt = {};
      for (const x of s.turns) lastAt[x.sid] = Math.max(lastAt[x.sid] || 0, x.at);
      const again = new Set(s.listKey === listKey ? [] : s.turns.filter((x) => now - x.at < REPICK && (!x.item || (done.has(x.item) && x.at === lastAt[x.sid]))));
      const all = [...again, ...todo].sort((a, b) => a.at - b.at);
      let ok = true;
      for (let i = 0; i < all.length; i += BATCH) {
        const part = all.slice(i, i + BATCH), sids = new Set(part.map((x) => x.sid));
        const before = s.turns.filter((x) => sids.has(x.sid) && !again.has(x) && x.at < part[0].at).slice(-12);
        const r = await askClaude(runDir, env(), prompt(name, items, before, part), track);
        if (r.err) { err = r.err; ok = false; break; }
        const pick = new Map();
        for (const a of Array.isArray(r.data.assign) ? r.data.assign : []) if (Number.isInteger(a?.n)) pick.set(a.n, names[a.item - 1] || null);
        part.forEach((x, n) => {
          if (again.has(x)) { x.item = pick.get(n) || null; return; }
          s.turns.push({ ...x, item: pick.get(n) || null }); s.seen[key(x)] = 1; s.upto = Math.max(s.upto, x.at);
        });
      }
      if (ok) s.listKey = listKey;
    }
    touch(s);
    s.turns = s.turns.filter((x) => now - x.at < TURN_KEEP).sort((a, b) => a.at - b.at);
    for (const k of Object.keys(s.seen)) if (+k.split('@').pop() < s.upto - 2 * 86400000) delete s.seen[k];
    // 목록에서 사라진 할 일은 2주 뒤 잊는다 (이름을 바꿨다 되돌리는 경우를 위해 바로 지우지 않는다)
    const live = new Set((items || []).map((x) => x.name));
    for (const [n, it] of Object.entries(s.items)) if (!live.has(n) && now - it.last > 14 * 86400000) delete s.items[n];
    store(cwd, s);
    return { err, left: items?.length ? todo.filter((x) => !s.seen[key(x)]).length : 0 };
  }

  return {
    // 패널이 읽는 것: 연결 여부, TODO 표, 할 일마다 마지막 손댄 시각·세션, 최근 고른 요청
    async get(cwd) {
      const s = load(cwd), t = await readTodo(cwd);
      const items = t.items && doneTimes(cwd, t.items, s.items);
      return { linked: linked(cwd), file: t.rel, items, err: t.err, map: s.items, turns: s.turns.slice(-200), busy: busy.has(cwd) };
    },
    // 고르기: 새 요청이 없으면 모델을 부르지 않는다
    organize(cwd, name) {
      const b = busy.get(cwd);
      if (b) { b.again = true; return b.p; }
      const job = { again: true };
      job.p = (async () => {
        let r = {};
        while (job.again) {
          job.again = false;
          // 할 일 표가 없으면 기록도 읽지 않는다(세션이 끝날 때마다 모든 시스템에 불린다)
          try { const t = await readTodo(cwd); r = t.items?.length ? await run(cwd, name, t.items) : {}; } catch (e) { r = { err: e.message }; }
        }
        busy.delete(cwd);
        return r;
      })();
      busy.set(cwd, job);
      return job.p;
    },
    setState,
  };
}

module.exports = { createTasks, link, linked, syncGuides, parseTodo, readTodo, setState };
