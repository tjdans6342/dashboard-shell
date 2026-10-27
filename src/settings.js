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
      { name: '가계부', path: ms('cashflow-system'), kind: 'html', entry: 'cashflow.html' },
      { name: '셀프케어', path: ms('self-care-system'), kind: 'server', start: 'bin/selfcare.sh start', stop: 'bin/selfcare.sh stop' },
      { name: '보컬 로그', path: ms('vocal-log-system'), kind: 'server', start: 'bin/server.sh start', stop: 'bin/server.sh stop' },
      { name: '라이프 컴퍼스', path: ms('life-compass-system'), kind: 'html', entry: 'life-compass.html' },
      { name: '퍼스널 인사이트', path: ms('personal-insight-system'), kind: 'html', entry: 'dashboard.html' },
      { name: '자기 탐색', path: ms('self-exploration-system'), kind: 'html', entry: 'self-exploration.html' },
      { name: '소셜 씽킹', path: ms('social-thinking-system'), kind: 'html', entry: 'social-thinking.html' },
      { name: '북 인사이트', path: ms('book-insight-system'), kind: 'html', entry: 'mockup.html' },
      { name: '커리어 매니저', path: ms('career-manager-system'), kind: 'term' },
      { name: '코딩테스트 OS', path: cp('coding-test-educator-business-OS'), kind: 'html', entry: 'dashboard.html' },
      {
        name: '스터디 자료', path: cp('study-materials-system'), kind: 'server', url: 'http://127.0.0.1:8765/dashboard/index.html',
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
    };
  });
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

module.exports = { init, systems, roots, addRoot, removeRoot, candidates, entries, upsert, remove, get file() { return file; } };
