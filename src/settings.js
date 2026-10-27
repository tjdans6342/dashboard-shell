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
      { name: 'Life Compass', path: ms('life-compass-system'), kind: 'html', entry: 'life-compass.html' },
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
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // 깨진 파일은 덮어쓰지 않고 옆에 보관
      const backup = `${file}.broken-${Date.now()}`;
      try { fs.renameSync(file, backup); } catch {}
      console.error('설정 파일을 읽지 못해 초기값으로 시작:', err.message, '→', backup);
    }
    data = seed();
    save();
  }
  data.roots = Array.isArray(data.roots) ? data.roots : [];
  data.systems = Array.isArray(data.systems) ? data.systems : [];
  data.groups = Array.isArray(data.groups) ? data.groups : []; // 사이드바 그룹(분류) 순서
  return file;
}

function save() {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// 폴더 이름을 id로 쓴다 (탭·pty·감시의 키). 겹치면 뒤에 번호
function systems() {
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
    return {
      id, name: s.name || dir, kind: s.kind, entry: s.entry || null,
      dir, cwd, cwdLabel: toTilde(cwd),
      rootLabel: path.basename(root || path.dirname(cwd)),
      file,
      // '# JSM'의 '#'·한글·공백 때문에 반드시 pathToFileURL로 변환
      url: file ? pathToFileURL(file).href : null,
      // 서버형: 고정 URL이 있으면 그것을, 없으면 .server.json의 port를 쓴다
      fixedUrl: s.kind === 'server' && s.url ? s.url : null,
      start: s.kind === 'server' ? s.start || null : null,
      stop: s.kind === 'server' ? s.stop || null : null,
      exists: fs.existsSync(cwd),
      // 선택 항목 (비우면 meta()가 자동으로 찾는다)
      icon: s.icon || null, pinned: !!s.pinned, hidden: !!s.hidden, fresh: s.fresh || null, group: s.group || null,
    };
  });
}

/* ---------- 시스템별 자동 정보: 아이콘·이름·갱신 시각 ---------- */
// 앱 전용 파일을 프로젝트에 요구하지 않는다. 대시보드 HTML과 흔한 파일 이름에서 읽어 온다

// 대시보드의 얼굴이 되는 HTML (서버형은 public/index.html 등)
function faceHtml(s) {
  const tries = s.file ? [s.file] : ['public/index.html', 'dashboard/index.html', 'index.html'].map((f) => path.join(s.cwd, f));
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
const PATCHABLE = ['name', 'icon', 'pinned', 'hidden', 'fresh', 'group'];
// 사이드바에서 끌어 옮긴 순서대로 (경로 목록). 목록에 없는 것은 뒤에 그대로
function reorder(paths) {
  const at = (s) => { const i = paths.findIndex((p) => samePath(fromTilde(s.path), p)); return i < 0 ? Infinity : i; };
  data.systems = data.systems.map((s, i) => [s, i]).sort((a, b) => at(a[0]) - at(b[0]) || a[1] - b[1]).map((x) => x[0]);
  save();
}
const groups = () => [...data.groups];
// 그룹 목록을 통째로. 없어진 그룹에 있던 시스템은 그룹에서 뺀다, 이름이 바뀐 것은 rename으로
function setGroups(list, rename = {}) {
  data.groups = [...new Set(list.map((g) => String(g).trim()).filter(Boolean))];
  for (const s of data.systems) {
    if (s.group && rename[s.group]) s.group = rename[s.group];
    if (s.group && !data.groups.includes(s.group)) delete s.group;
  }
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
function upsert({ path: p, name, kind, entry }) {
  const item = { name, path: toTilde(p), kind, ...(kind === 'html' ? { entry } : {}) };
  const i = data.systems.findIndex((s) => samePath(fromTilde(s.path), p));
  if (i >= 0) data.systems[i] = { ...data.systems[i], ...item };
  else data.systems.push(item);
  if (kind !== 'html' && i >= 0) delete data.systems[i].entry;
  save();
}

function remove(p) {
  data.systems = data.systems.filter((s) => !samePath(fromTilde(s.path), p));
  save();
}

module.exports = { init, systems, roots, addRoot, removeRoot, candidates, entries, upsert, remove, meta, patch, reorder, groups, setGroups, nameOf, readHead, get file() { return file; } };
