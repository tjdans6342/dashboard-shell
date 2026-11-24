// 앱 설정: 루트 폴더와 등록한 시스템 (무엇을 열지)
// OneDrive `My System/.dashboard-shell/settings.json`에 둔다. 경로는 `~/…`로 저장해 다른 Mac에서도 쓴다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const HOME = os.homedir();
const JSM = path.join(HOME, 'Library/CloudStorage/OneDrive-개인/# JSM');
const SKIP_DIRS = new Set(['node_modules', '.git']);

let file = null;
let data = null;
let backup = null;       // 앱 내부의 마지막 정상 설정 사본
let readOnly = false;    // 설정을 못 읽었고 사본도 없을 때: 멀쩡한 파일을 초기값으로 덮지 않는다

const toTilde = (p) => (p.startsWith(HOME + path.sep) ? '~' + p.slice(HOME.length) : p);
const fromTilde = (p) => (p.startsWith('~/') ? path.join(HOME, p.slice(2)) : p);
const samePath = (a, b) => path.resolve(a).normalize('NFC') === path.resolve(b).normalize('NFC');

// 첫 실행 시 초기값 (기획 단계에서 정리한 목록)
function seed() {
  const ms = (dir) => `~/Library/CloudStorage/OneDrive-개인/# JSM/My System/${dir}`;
  const cp = (dir) => `~/Library/CloudStorage/OneDrive-개인/# JSM/Career/Projects/${dir}`;
  // 서버형은 앱이 start/stop 명령으로 켜고 끈다 (각 프로젝트의 bin/*.sh, study-materials는 예전 SwiftBar 플러그인과 같은 명령)
  const smLog = '~/Library/Logs/my-system/study-materials.log';
  return {
    version: 1,
    roots: [ms('').slice(0, -1), cp('').slice(0, -1)],
    systems: [
      { name: 'Cashflow', path: ms('cashflow-system'), kind: 'html', entry: 'cashflow.html' },
      { name: 'Self Care', path: ms('self-care-system'), kind: 'server', start: 'bin/selfcare.sh start', stop: 'bin/selfcare.sh stop' },
      { name: 'Vocal Log', path: ms('vocal-log-system'), kind: 'server', start: 'bin/server.sh start', stop: 'bin/server.sh stop' },
      { name: 'Life Compass', path: ms('life-compass-system'), kind: 'server' },
      { name: 'Personal Insight', path: ms('personal-insight-system'), kind: 'html', entry: 'dashboard.html' },
      { name: 'Self Exploration', path: ms('self-exploration-system'), kind: 'html', entry: 'self-exploration.html' },
      { name: 'Social Thinking', path: ms('social-thinking-system'), kind: 'html', entry: 'social-thinking.html' },
      { name: 'Book Insight', path: ms('book-insight-system'), kind: 'html', entry: 'mockup.html' },
      { name: 'Career Manager', path: ms('career-manager-system'), kind: 'term' },
      { name: 'Business OS', path: cp('coding-test-educator-business-OS'), kind: 'html', entry: 'dashboard.html' },
      {
        name: 'Study Materials', path: cp('study-materials-system'), kind: 'server', url: 'http://127.0.0.1:8765/dashboard/index.html',
        start: `mkdir -p ~/Library/Logs/my-system && python3 dashboard/build-dashboard.py >> ${smLog} 2>&1 && (nohup python3 dashboard/serve-dashboard.py < /dev/null >> ${smLog} 2>&1 &)`,
        stop: 'p=$(lsof -tiTCP:8765 -sTCP:LISTEN | head -1); [ -n "$p" ] && ps -o command= -p "$p" | grep -q serve-dashboard.py && kill "$p"; true',
      },
    ],
  };
}

// OneDrive가 없으면(경로가 다른 Mac 등) 앱 내부 폴더에 둔다
function init(fallbackDir) {
  const dir = fs.existsSync(JSM) ? path.join(JSM, 'My System/.dashboard-shell') : fallbackDir;
  file = path.join(dir, 'settings.json');
  backup = path.join(fallbackDir, 'settings.backup.json');
  // 2026-11-08: 재부팅 직후 OneDrive가 폴더를 다시 훑는 동안 파일이 안 보여(ENOENT) 초기값으로 덮여 독 구성·그룹이 사라졌다.
  // 짧게 다시 시도하고, 그래도 없으면 앱 내부 사본으로 되살린다. 초기값은 사본도 없는 진짜 첫 실행에만 쓴다
  try {
    data = readSettings();
    keepBackup();
  } catch (err) {
    const broken = err instanceof SyntaxError;
    if (broken) { // 깨진 파일은 덮어쓰지 않고 옆에 보관
      try { fs.renameSync(file, `${file}.broken-${Date.now()}`); } catch {}
    }
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(backup, 'utf8')); } catch {}
    console.error('설정 파일을 읽지 못함:', err.message, saved ? '→ 앱 내부 사본으로 복구' : '→ 초기값');
    if (saved) {
      data = saved;
      try { save(); } catch {}
    } else if (broken || err.code === 'ENOENT') {
      data = seed();
      save();
    } else { // 읽기만 잠시 안 되는 경우(권한·동기화): 있는 파일을 초기값으로 덮지 않는다
      data = seed();
      readOnly = true;
    }
  }
  data.roots = Array.isArray(data.roots) ? data.roots : [];
  data.systems = Array.isArray(data.systems) ? data.systems : [];
  if (!Array.isArray(data.sidebar)) migrateSidebar();
  return file;
}

// Garden 문(remote/agent.js)용: 읽기만 한다. 문은 맥에 로그인하자마자 켜져서 OneDrive가 아직 폴더를 훑는 중일 수 있다
// (2026-11-08 사고: 그때 파일이 안 보여 초기값으로 덮였다). 그래서 어떤 경우에도 쓰지 않고, 못 읽으면 앱 내부 사본, 그것도 없으면 빈 목록.
// 파일이 바뀌면(앱에서 시스템을 더하고 빼면) systems()를 부를 때 다시 읽는다
let roMtime = 0, roMode = false; // roMode: 문에서만 (앱의 readOnly는 '못 읽어서 쓰지 않기' 안전장치라 따로 둔다)
function initReadOnly(fallbackDir) {
  const dir = fs.existsSync(JSM) ? path.join(JSM, 'My System/.dashboard-shell') : fallbackDir;
  file = path.join(dir, 'settings.json');
  backup = path.join(fallbackDir, 'settings.backup.json');
  readOnly = true;
  roMode = true;
  roReload(true);
  return file;
}
function roReload(force) {
  let m = 0;
  try { m = fs.statSync(file).mtimeMs; } catch {}
  if (!force && (!m || m === roMtime)) return;
  try { data = readSettings(); roMtime = m; } catch {
    if (force || !data) { try { data = JSON.parse(fs.readFileSync(backup, 'utf8')); } catch { data = { roots: [], systems: [], sidebar: [] }; } }
  }
  data.roots = Array.isArray(data.roots) ? data.roots : [];
  data.systems = Array.isArray(data.systems) ? data.systems : [];
}

// 사이드바 구성(사용자가 가져다 놓은 것만): [{ path } | { folder, open, items: [{ path }] }]
// 예전 고정·그룹·숨김에서 한 번 옮긴다: 고정 → 맨 위, 그룹 → 폴더, 나머지 → 그 아래, 숨김 → 빼 둔다
function migrateSidebar() {
  const sys = data.systems;
  const groups = Array.isArray(data.groups) ? data.groups : [];
  data.sidebar = [
    ...sys.filter((s) => s.pinned && !s.hidden).map((s) => ({ path: s.path })),
    ...groups.map((g) => ({ folder: g, open: true, items: sys.filter((s) => s.group === g && !s.pinned && !s.hidden).map((s) => ({ path: s.path })) })),
    ...sys.filter((s) => !s.pinned && !s.hidden && !groups.includes(s.group)).map((s) => ({ path: s.path })),
  ];
  for (const s of sys) { delete s.pinned; delete s.hidden; delete s.group; }
  delete data.groups;
  save();
}

function save() {
  if (readOnly) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
  keepBackup();
}

function readSettings() {
  for (let i = 0; ; i++) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      if (err instanceof SyntaxError || i >= 5) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    }
  }
}

function keepBackup() {
  try {
    const tmp = backup + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
    fs.renameSync(tmp, backup);
  } catch {}
}

// 폴더 이름을 id로 쓴다 (탭·pty·감시의 키). 겹치면 뒤에 번호
function systems() {
  if (roMode) roReload(false);
  const roots = data.roots.map(fromTilde);
  const used = new Set();
  return data.systems.map((s) => {
    const cwd = fromTilde(s.path);
    const dir = path.basename(cwd);
    let id = dir, n = 2;
    while (used.has(id)) id = `${dir}-${n++}`;
    used.add(id);
    const root = roots.find((r) => samePath(r, path.dirname(cwd)));
    const file = s.kind === 'html' && s.entry ? path.join(cwd, s.entry) : null;
    const managed = s.kind === 'server' && !s.url && fs.existsSync(path.join(cwd, 'server.js'));
    return {
      id, name: s.name || dir, kind: s.kind, entry: s.entry || null,
      dir, cwd, cwdLabel: toTilde(cwd),
      rootLabel: path.basename(root || path.dirname(cwd)),
      file,
      // '# JSM'의 '#'·한글·공백 때문에 반드시 pathToFileURL로 변환
      url: file ? pathToFileURL(file).href : null,
      // 서버형: 고정 URL이 있으면 그것을, 없으면 .server.json의 port를 쓴다
      fixedUrl: s.kind === 'server' && s.url ? s.url : null,
      start: s.kind === 'server' ? (managed ? 'node server.js' : s.start || null) : null,
      stop: s.kind === 'server' ? (managed ? 'Garden이 끈다' : s.stop || null) : null,
      // Garden이 직접 띄우는 서버: 고정 URL이 없고 폴더에 server.js가 있으면 (settings의 start·stop은 쓰지 않는다)
      managed,
      exists: fs.existsSync(cwd),
      // 선택 항목 (비우면 meta()가 자동으로 찾는다)
      icon: s.icon || null, fresh: s.fresh || null,
      hidden: !!s.hidden,
    };
  });
}

/* ---------- 시스템별 자동 정보: 아이콘·이름·갱신 시각 ---------- */
// 앱 전용 파일을 프로젝트에 요구하지 않는다. 대시보드 HTML과 흔한 파일 이름에서 읽어 온다

// 대시보드의 얼굴이 되는 HTML (서버형은 public/index.html 등)
function faceHtml(s) {
  const tries = s.file ? [s.file] : ['public/index.html', 'dashboard/index.html', 'index.html', 'dashboard.html'].map((f) => path.join(s.cwd, f));
  return tries.find((f) => fs.existsSync(f)) || null;
}
function readHead(f) {
  try { return fs.readFileSync(f, 'utf8').slice(0, 300000); } catch { return ''; }
}
// <link rel="icon" href="…"> → img src로 쓸 수 있는 URL (data: 그대로, 상대 경로는 file://)
function faviconOf(htmlFile, html) {
  for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
    if (!/rel\s*=\s*["'][^"']*icon/i.test(tag)) continue;
    const href = (tag.match(/href\s*=\s*"([^"]*)"/i) || tag.match(/href\s*=\s*'([^']*)'/i) || [])[1];
    if (!href) continue;
    if (href.startsWith('data:')) return href;
    if (/^(https?:)?\/\//i.test(href) || href.startsWith('/')) continue; // 서버 경로·웹은 건너뛴다
    const f = path.join(path.dirname(htmlFile), href);
    if (fs.existsSync(f)) return pathToFileURL(f).href;
  }
  return null;
}
// 대시보드가 스스로 쓰는 이름: 로고 옆 이름 → <title>(꼬리 " — Mockup" 등 제외) → 폴더 이름
function nameOf(dir, html) {
  const brand = html.match(/class="[^"]*\bbrand-name\b[^"]*"[^>]*>\s*([^<]+)/i);
  if (brand && brand[1].trim()) return brand[1].trim();
  const title = (html.match(/<title>([^<]*)<\/title>/i) || [])[1];
  if (title && title.trim()) return title.split(/\s+[—–·|-]\s+/)[0].trim();
  return dir.replace(/[-_]system$/i, '').split(/[-_]/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}
function meta(s) {
  const face = faceHtml(s), html = face ? readHead(face) : '';
  // 갱신 시각: 지정한 파일, 없으면 대시보드 파일 (서버형은 기준이 없어 비운다)
  const fresh = s.fresh ? path.join(s.cwd, s.fresh) : s.kind === 'html' ? s.file : null;
  let updated = null;
  if (fresh) { try { updated = fs.statSync(fresh).mtimeMs; } catch {} }
  return { favicon: face ? faviconOf(face, html) : null, autoName: nameOf(s.dir, html), updated };
}

// 선택 항목만 고친다. null이면 지운다
const PATCHABLE = ['name', 'icon', 'fresh', 'hidden']; // hidden: 전체 보기에서도 숨김 (⌘K로만)

// 사이드바: 화면에는 절대 경로로 주고, 저장은 ~/ 경로로. 등록이 해제된 시스템은 빠진다
const known = (p) => data.systems.some((s) => samePath(fromTilde(s.path), fromTilde(p)));
function sidebar() {
  const sys = (e) => (known(e.path) ? [{ path: fromTilde(e.path) }] : []);
  return data.sidebar.flatMap((e) => (e.folder != null ? [{ folder: e.folder, open: e.open !== false, ...(e.color ? { color: e.color } : {}), items: (e.items || []).flatMap(sys) }] : sys(e)));
}
function setSidebar(tree) {
  const sys = (e) => ({ path: toTilde(e.path) });
  // color: 전체 보기의 그룹 색 이름 (green·violet·…, 없으면 순서대로 자동)
  data.sidebar = tree.map((e) => (e.folder != null ? { folder: String(e.folder), open: e.open !== false, ...(/^[a-z]{3,10}$/.test(e.color || '') ? { color: e.color } : {}), items: (e.items || []).map(sys) } : sys(e)));
  save();
}
function patch(p, fields) {
  const s = data.systems.find((x) => samePath(fromTilde(x.path), p));
  if (!s) return;
  for (const [k, v] of Object.entries(fields)) {
    if (!PATCHABLE.includes(k)) continue;
    if (v == null || v === false || v === '') delete s[k]; else s[k] = v;
  }
  save();
}

function roots() {
  return data.roots.map((r) => ({ path: fromTilde(r), label: path.basename(fromTilde(r)), cwdLabel: r }));
}

function addRoot(p) {
  if (!data.roots.some((r) => samePath(fromTilde(r), p))) data.roots.push(toTilde(p));
  save();
}

function removeRoot(p) {
  data.roots = data.roots.filter((r) => !samePath(fromTilde(r), p));
  save();
}

// 루트 바로 아래에서 CLAUDE.md/AGENTS.md가 있는데 아직 등록하지 않은 폴더
function candidates() {
  const registered = data.systems.map((s) => fromTilde(s.path));
  const out = [];
  for (const root of data.roots.map(fromTilde)) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const p = path.join(root, e.name);
      if (registered.some((r) => samePath(r, p))) continue;
      if (!['CLAUDE.md', 'AGENTS.md'].some((f) => fs.existsSync(path.join(p, f)))) continue;
      out.push({ path: p, dir: e.name, rootLabel: path.basename(root) });
    }
  }
  return out.sort((a, b) => a.dir.localeCompare(b.dir));
}

// 열 수 있는 HTML 후보 (2단계 깊이까지, node_modules·숨김 폴더 제외)
function entries(dir) {
  const html = [];
  const walk = (rel, depth) => {
    let list = [];
    try { list = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory() && depth < 2) walk(r, depth + 1);
      else if (e.isFile() && /\.html?$/i.test(e.name)) html.push(r);
    }
  };
  walk('', 0);
  html.sort((a, b) => (a.split('/').length - b.split('/').length) || a.localeCompare(b));
  return { html, server: fs.existsSync(path.join(dir, 'server.js')) };
}

// 등록·수정: path가 같은 항목이 있으면 덮어쓴다
// managed: 열 파일로 '서버형'을 골랐다 = Garden이 server.js를 직접 띄운다. 예전 명령 방식의 url·start·stop을 지운다
// (2026-11-14: study-materials를 server.js 틀로 옮겼는데 남은 url 때문에 managed가 되지 않았고, Garden 안에서 지울 방법이 없었다)
function upsert({ path: p, name, kind, entry, managed }) {
  const item = { name, path: toTilde(p), kind, ...(kind === 'html' ? { entry } : {}) };
  const i = data.systems.findIndex((s) => samePath(fromTilde(s.path), p));
  if (i >= 0) data.systems[i] = { ...data.systems[i], ...item };
  else {
    data.systems.push(item);
    // 새로 등록하면 독 맨 끝에. 등록 해제해도 독 자리는 남으므로, 남아 있으면 그 자리를 쓴다(전엔 다시 등록하면 하나가 더 생겼다)
    const inTree = data.sidebar.some((e) => (e.items || [e]).some((x) => x.path && samePath(fromTilde(x.path), p)));
    if (!inTree) data.sidebar.push({ path: item.path });
  }
  const cur = data.systems[i >= 0 ? i : data.systems.length - 1];
  if (kind !== 'html') delete cur.entry;
  if (kind === 'server' && managed && fs.existsSync(path.join(p, 'server.js'))) { delete cur.url; delete cur.start; delete cur.stop; }
  save();
}

function remove(p) {
  data.systems = data.systems.filter((s) => !samePath(fromTilde(s.path), p));
  save();
}

// 새 시스템: 영어 이름만 받아 첫 번째 루트 폴더 아래에 시작 틀(서버·대시보드·CLAUDE.md)을 복사하고 서버형으로 등록한다
function create(raw, templateDir) {
  const input = String(raw || '').trim();
  if (input.length > 40 || !/^[A-Za-z][A-Za-z0-9]*([ _-]+[A-Za-z0-9]+)*$/.test(input)) return { error: '영어 이름으로 적어 주세요 (예: Book Tracker)' };
  if (readOnly) return { error: '설정 파일을 읽지 못해 지금은 만들 수 없어요' };
  const root = data.roots.map(fromTilde).find((r) => fs.existsSync(r));
  if (!root) return { error: '루트 폴더가 없어요. 먼저 ⌘K에서 >루트 폴더 추가를 해 주세요' };
  const words = input.split(/[ _-]+/);
  if (words.length > 1 && /^system$/i.test(words[words.length - 1])) words.pop(); // 폴더 이름의 -system은 늘 붙인다
  const name = words.map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
  const dir = `${words.join('-').toLowerCase()}-system`;
  const cwd = path.join(root, dir);
  if (fs.existsSync(cwd)) return { error: `이미 같은 이름의 폴더가 있어요: ${dir}` };
  const fill = (text) => text.split('{{NAME}}').join(name).split('{{DIR}}').join(dir);
  const copy = (from, to) => {
    fs.mkdirSync(to);
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      if (e.isDirectory()) copy(path.join(from, e.name), path.join(to, e.name));
      else fs.writeFileSync(path.join(to, e.name), fill(fs.readFileSync(path.join(from, e.name), 'utf8')));
    }
  };
  try {
    copy(templateDir, cwd);
  } catch (err) {
    fs.rmSync(cwd, { recursive: true, force: true }); // 방금 새로 만든 폴더만 치운다 (이미 있으면 위에서 멈췄다)
    return { error: `폴더를 만들지 못했어요: ${err.message}` };
  }
  upsert({ path: cwd, name, kind: 'server' });
  return { path: cwd, name, systems: systems() };
}

module.exports = { init, initReadOnly, systems, roots, addRoot, removeRoot, candidates, entries, upsert, remove, create, meta, patch, sidebar, setSidebar, nameOf, readHead, faceHtml, get file() { return file; } };
