// Garden Gate.app 만들기(메뉴 막대 앱, src/gate/main.swift). scripts/package.js가 Garden.app/Contents/Library/LoginItems/ 에 넣는다.
//   node scripts/build-gate.js <만들 폴더> [빌드 번호]   → <만들 폴더>/Garden Gate.app
// swiftc(Command Line Tools)가 필요하다. 없으면 null을 돌려주고, Garden은 Gate 없이 예전처럼(앱이 메뉴 막대·로그인 항목 방식) 돈다
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const GATE_ID = 'local.ally.dashboard-shell.gate';

function buildGate(outDir, build = String(Date.now())) {
  const app = path.join(outDir, 'Garden Gate.app');
  const contents = path.join(app, 'Contents');
  fs.rmSync(app, { recursive: true, force: true });
  fs.mkdirSync(path.join(contents, 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(contents, 'Resources'), { recursive: true });
  try {
    execFileSync('xcrun', ['swiftc', '-O', '-o', path.join(contents, 'MacOS', 'Garden Gate'), path.join(ROOT, 'src', 'gate', 'main.swift'),
      '-framework', 'AppKit', '-framework', 'IOKit', '-framework', 'LocalAuthentication', '-framework', 'WebKit',
      '-framework', 'CoreLocation', '-framework', 'CoreWLAN', '-framework', 'Network', '-framework', 'SystemConfiguration'], { stdio: ['ignore', 'ignore', 'inherit'] });
  } catch (e) {
    fs.rmSync(app, { recursive: true, force: true });
    console.warn('Garden Gate를 만들지 못했습니다(swiftc):', e.message);
    return null;
  }
  for (const f of ['trayTemplate.png', 'trayTemplate@2x.png', 'trayWaitTemplate.png', 'trayWaitTemplate@2x.png']) {
    fs.copyFileSync(path.join(ROOT, 'src', 'icons', f), path.join(contents, 'Resources', f));
  }
  fs.copyFileSync(path.join(ROOT, 'build', 'icon', 'icon.icns'), path.join(contents, 'Resources', 'AppIcon.icns'));
  fs.writeFileSync(path.join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${GATE_ID}</string>
  <key>CFBundleName</key><string>Garden Gate</string>
  <key>CFBundleDisplayName</key><string>Garden Gate</string>
  <key>CFBundleExecutable</key><string>Garden Gate</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>${build}</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSUIElement</key><true/>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSLocationUsageDescription</key><string>폰에서 맥 상태를 볼 때 맥이 어느 Wi-Fi에 연결돼 있는지 보여 주려고 Wi-Fi 이름을 읽어요. 위치는 읽지 않아요.</string>
  <key>NSLocationWhenInUseUsageDescription</key><string>폰에서 맥 상태를 볼 때 맥이 어느 Wi-Fi에 연결돼 있는지 보여 주려고 Wi-Fi 이름을 읽어요. 위치는 읽지 않아요.</string>
  <key>NSHumanReadableCopyright</key><string>Garden의 메뉴 막대·시스템 서버·아이폰 연결</string>
</dict></plist>
`);
  return app;
}

module.exports = { buildGate, GATE_ID };
if (require.main === module) {
  const out = process.argv[2];
  if (!out) { console.error('만들 폴더를 주세요'); process.exit(2); }
  const app = buildGate(out, process.argv[3]);
  console.log(app || '실패');
  process.exit(app ? 0 : 1);
}
