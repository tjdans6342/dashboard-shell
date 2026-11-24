// .app 빌드 → ad-hoc 서명 → /Applications 설치
//   node scripts/package.js           빌드만 (out/)
//   node scripts/package.js --install 빌드 후 /Applications에 설치
//     앱이 실행 중이면 옆에 새 버전을 준비만 해 두고(STAGE), 앱이 '다시 시작' 버튼을 띄운다. 누르면 앱이 끝난 뒤 바꿔 끼우고 다시 연다
const { packager } = require('@electron/packager');
const { buildGate } = require('./build-gate');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const APP_NAME = 'Garden';
const TARGET = `/Applications/${APP_NAME}.app`;
const LEGACY = '/Applications/Dashboard Shell.app'; // 이름을 바꾸기 전 설치본
const STAGE = `/Applications/.${APP_NAME}-update.app`; // 실행 중일 때 준비해 두는 새 버전 (main.js와 같은 경로)

function running(app = TARGET) {
  try { execFileSync('pgrep', ['-f', `${app}/Contents/MacOS/`]); return true; } catch { return false; }
}

// 맥에 이미 받아 둔 Electron zip이 있으면 그 폴더를 쓴다. 없으면 패키저가 내려받는다
// (캐시가 있어도 패키저는 검증하려고 GitHub에 묻는데, GitHub가 504를 내면 빌드가 통째로 실패했다, 2026-11-08)
function cachedZipDir() {
  const root = path.join(os.homedir(), 'Library/Caches/electron');
  const zip = `electron-v${require('electron/package.json').version}-darwin-${process.arch}.zip`;
  try {
    const d = fs.readdirSync(root).find((x) => fs.existsSync(path.join(root, x, zip)));
    return d ? path.join(root, d) : undefined;
  } catch { return undefined; }
}

// 맥 주인 확인 도우미(src/remote/auth.swift → src/remote/bin/Garden): 지문 → Apple Watch → 맥 암호.
// swiftc(Command Line Tools)가 없는 맥은 건너뛴다. 앱은 도우미가 없으면 Electron 지문 확인(지문만)으로 대신한다
function buildAuthHelper() {
  const src = path.join(ROOT, 'src', 'remote', 'auth.swift'), out = path.join(ROOT, 'src', 'remote', 'bin', 'Garden');
  try {
    if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= fs.statSync(src).mtimeMs) return;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    execFileSync('xcrun', ['swiftc', '-O', '-o', out, src], { stdio: 'inherit' });
    console.log('맥 주인 확인 도우미:', out);
  } catch (e) { console.warn('맥 주인 확인 도우미를 만들지 못했습니다(앱은 Electron 지문 확인으로 대신):', e.message); }
}

(async () => {
  buildAuthHelper();
  const electronZipDir = cachedZipDir();
  const [outDir] = await packager({
    ...(electronZipDir ? { electronZipDir } : {}),
    dir: ROOT,
    name: APP_NAME,
    appBundleId: 'local.ally.dashboard-shell',
    platform: 'darwin',
    arch: process.arch,
    out: path.join(ROOT, 'out'),
    overwrite: true,
    prune: true,
    asar: false, // node-pty 네이티브 모듈·spawn-helper를 그대로 쓰기 위해 asar로 묶지 않는다
    icon: path.join(ROOT, 'build', 'icon', 'icon.icns'), // 원본·만드는 법은 build/icon/README.md
    ignore: [/^\/out($|\/)/, /^\/design($|\/)/, /^\/scripts($|\/)/, /^\/build($|\/)/, /^\/\.git/, /^\/(README|CLAUDE)\.md$/],
  });
  const app = path.join(outDir, `${APP_NAME}.app`);
  // 빌드 시각: 실행 중인 앱이 설치본과 비교해 새 버전인지 안다. Garden 문·Garden Gate도 같은 값으로 버전을 맞춘다
  const builtAt = Date.now();
  fs.writeFileSync(path.join(app, 'Contents', 'Resources', 'app', 'build.json'), JSON.stringify({ builtAt }));
  // Garden Gate(메뉴 막대 앱): Garden.app 안쪽 LoginItems에. 서명은 아래 --deep이 함께 한다
  const items = path.join(app, 'Contents', 'Library', 'LoginItems');
  fs.mkdirSync(items, { recursive: true });
  console.log('Garden Gate:', buildGate(items, String(builtAt)) || '없음(앱이 예전 방식으로 문을 띄운다)');
  // 서명: 키체인의 'Garden Local Signing'(자체 서명 인증서)이 있으면 그것으로. ad-hoc 서명은 macOS가 빌드마다 바뀌는 cdhash로
  // 앱을 알아봐서 새 버전마다 파일·폴더 접근 권한을 다시 물었다(사용자 피드백). 인증서로 서명하면 '이 이름 + 이 인증서'로 알아봐 권한이 남는다.
  // 인증서가 없는 맥(다른 사람)은 예전처럼 ad-hoc (Apple Silicon은 서명 없는 바이너리를 실행하지 않는다)
  let id = '-';
  try { if (/"Garden Local Signing"/.test(execFileSync('security', ['find-identity', '-p', 'codesigning'], { encoding: 'utf8' }))) id = 'Garden Local Signing'; } catch {}
  execFileSync('codesign', ['--force', '--deep', '--sign', id, app], { stdio: 'inherit' });
  console.log('서명:', id === '-' ? 'ad-hoc' : id);
  console.log('빌드:', app);

  if (!process.argv.includes('--install')) return;
  if (running(app)) console.warn('주의: 빌드 폴더(out/)의 앱이 실행 중이었습니다. /Applications의 Garden을 쓰세요.');
  fs.rmSync(STAGE, { recursive: true, force: true });
  if (running()) {
    execFileSync('ditto', [app, STAGE]);
    console.log(`실행 중이라 새 버전을 준비해 뒀습니다: ${STAGE} (앱의 '다시 시작'을 누르면 바뀝니다)`);
    return;
  }
  if (running(LEGACY)) {
    console.error('예전 Dashboard Shell이 실행 중이라 설치하지 않았습니다. 끄고 다시 실행하세요.');
    process.exit(1);
  }
  fs.rmSync(TARGET, { recursive: true, force: true });
  if (fs.existsSync(LEGACY)) { fs.rmSync(LEGACY, { recursive: true, force: true }); console.log('예전 설치본 정리:', LEGACY); }
  execFileSync('ditto', [app, TARGET]);
  console.log('설치:', TARGET);
})().catch((err) => { console.error(err); process.exit(1); });
