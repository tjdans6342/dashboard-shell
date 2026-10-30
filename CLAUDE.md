# Garden (코드명 dashboard-shell)

앱 이름은 **Garden**(2026-10-27 사용자 결정: 시스템을 매일 보고 가꾸는 곳, 직관적이고 목적이 드러나는 이름). 저장소·`package.json`의 `name`·`userData` 폴더·OneDrive 설정 폴더(`.dashboard-shell`)는 예전 이름 그대로 둔다. `productName`이 Garden이면 `main.js`가 `userData`를 `dashboard-shell`로 고정한다(이름을 따라 바뀌면 화면 상태가 사라진다)

개인 HTML 대시보드들을 한 창에서 열고, 내장 터미널에서 Claude Code·Codex를 실행해 바로 고칠 수 있는 macOS 데스크톱 앱. 한 줄로 **"터미널 달린 전용 브라우저"**.

새로 만드는 것은 대시보드가 아니라 **대시보드와 터미널을 묶는 껍데기**다. 기존 대시보드들은 수정 없이 지금 형태 그대로 연다.

앱 아이콘: 타일 네 칸(내 시스템들) 중 한 칸에서 새싹이 자란다. `.icns`(꺼져 있을 때)는 라이트, 켜져 있는 동안은 화면 모드를 따라 `app.dock.setIcon`으로 라이트·다크를 바꾼다(사용자 결정). `.icns`는 macOS 모드를 따르지 않는다. 원본·색·다시 만드는 법은 `build/icon/README.md` (`logo-design` 스킬로 제작, 사용자 선택)

## 핵심 원칙

- **기존 프로젝트를 수정하지 않는다.** 앱 전용 manifest(`system.json` 등)를 프로젝트에 강제하지 않는다. 앱이 경로로 등록해서 쓴다.
- **AI는 사용자가 설치한 CLI를 그대로 쓴다.** 터미널은 실제 셸(`zsh -l`)에서 `claude`/`codex`를 실행하고, 채팅 모드(실험)도 같은 `claude`를 headless로 띄운다. 로그인·구독은 각 CLI가 처리하고, 앱이 API를 직접 부르지 않는다.
- **빌드 과정을 앱이 알 필요가 없다.** 각 프로젝트의 `CLAUDE.md`에 빌드 규칙이 있다(예: cashflow는 `dashboard.html` 수정 → `sync.js` → `cashflow.html` 생성). 앱은 **연 파일만 감시**하다 바뀌면 새로고침한다.
- **대시보드가 주인공.** 껍데기는 무채색·최소 존재감. 각 대시보드의 자체 색 체계와 부딪히지 않게 한다.

## 기술 구성

- Electron (Chromium 렌더링 + Node). 대시보드는 `<webview>`로 띄우고 `nodeIntegration` 끔, `contextIsolation` 켬 (`will-attach-webview`에서 강제)
  - **대시보드에는 브라우저의 기본 기능을 다 준다. 다만 바깥 웹사이트를 돌아다니는 건 기본 브라우저에 맡긴다**(2026-10-27 사용자 결정). 대시보드를 만들 때 표준 웹 방식(링크·`target="_blank"`·다운로드·`window.print()`)으로 만들면 Garden에서도 된다
    - 같은 창 이동: 같은 출처·내 파일이면 그 자리, 바깥 웹이면 기본 브라우저(`will-navigate`)
    - 새 창(`setWindowOpenHandler`, webview에 `allowpopups` 필수. 없으면 조용히 막힌다): 내 시스템 안(`file:`·localhost)이면 **미리보기 창**(별도 BrowserWindow, 같은 partition, `plugins`로 PDF 뷰어), 바깥 웹이면 기본 브라우저. 처음엔 대시보드 위 고정 카드였는데 옮기거나 크기를 못 바꿔 진짜 창으로 바꿨다(사용자 피드백). esc·⌘W로 닫고, ⌘P·⌘R·⌘+−0은 포커스된 미리보기 창에 쓴다. 메인 창을 닫으면 함께 닫는다. PDF 화면에서 'PDF로 저장'은 원본 파일을 받는다
    - 다운로드: `~/Downloads`에 바로 저장(같은 이름이면 " (1)"), 토스트를 누르면 Finder에서 보기
    - 인쇄 = **PDF로 저장**: 대시보드의 `window.print()`·⌘P·오른쪽 클릭이 `printToPDF` → 저장 위치를 묻는다(기본 `~/Downloads`, 이름은 인쇄 중 바뀐 제목). 프린터가 없으면 Electron 인쇄 창이 "No printers available"로 조용히 실패해서다(브라우저와 다르다). 프린터가 있으면 오른쪽 클릭에 '인쇄…'를 따로 둔다. `beforeprint`·`afterprint`·`@media print`는 그대로 적용된다. `window.print` 바꾸기(dom-ready에 console 신호)는 스크롤바 CSS 외에 대시보드에 넣는 유일한 코드
    - 오른쪽 클릭: 앱 안 메뉴(링크 열기·주소 복사·이미지 저장·복사·붙여넣기·전체 선택·인쇄·새로고침·요소 검사). webview `context-menu`의 좌표는 이미 앱 창 기준
  - `WebContentsView`를 쓰지 않는 이유: DOM 위에 네이티브로 얹혀서 ⌘K 팔레트·토스트가 대시보드 아래로 가려진다
- xterm.js + node-pty (VS Code 내장 터미널과 같은 기반). node-pty는 `@electron/rebuild` 필요
- 앱 UI는 우선 vanilla JS. React 등은 필요해질 때 도입
- 앱에 백업·복구 기능을 넣지 않는다. 앱 코드는 Git, 대상 프로젝트는 OneDrive 버전 기록으로 대체

## 대상 프로젝트

루트 폴더 두 곳 아래에 흩어져 있다. 공통 경로: `~/Library/CloudStorage/OneDrive-개인/# JSM/`

| 루트 | 폴더 | 여는 방식 |
|---|---|---|
| My System | cashflow-system | `cashflow.html` (데이터가 HTML에 내장, file://로 열림) |
| My System | life-compass-system | `life-compass.html` |
| My System | personal-insight-system | `dashboard.html` |
| My System | self-exploration-system | `self-exploration.html` |
| My System | social-thinking-system | `social-thinking.html` |
| My System | book-insight-system | `mockup.html` (폴더 안 `cashflow.html`은 복사본이라 열지 않음, 사용자 확인) |
| My System | self-care-system | 서버형 · 기본 포트 4747 |
| My System | vocal-log-system | 서버형 · 기본 포트 4757 |
| My System | career-manager-system | HTML 없음 → 터미널 전용 |
| Career/Projects | coding-test-educator-business-OS | `dashboard.html` |
| Career/Projects | study-materials-system | 서버형 · 고정 `http://127.0.0.1:8765/dashboard/index.html` (노트·게시 `/api/*` 때문에 서버로 연다, 사용자 결정. start 명령이 빌드 후 띄움) |

등록 방식: 루트 폴더를 지정하면 `CLAUDE.md`/`AGENTS.md`가 있는 하위 폴더를 후보로 보여주고, 열 HTML을 한 번 고르게 한다.

## 반드시 지킬 것

- **경로 → URL은 반드시 `pathToFileURL`로 변환.** `# JSM`의 `#`이 URL fragment로 해석돼 경로가 잘린다. 한글·공백도 인코딩 필요.
- **pty는 `zsh -l`(login shell)로 실행.** Dock에서 실행한 앱은 `.zshrc`의 PATH를 물려받지 못해 `claude`를 못 찾는다. `LANG=ko_KR.UTF-8`, `TERM=xterm-256color` 명시.
  - `npm start`로 띄우면 npm이 `EDITOR=vi`·`npm_*`·`node_modules/.bin` PATH를 넣는다. 그대로 넘기면 zsh가 vi 키 모드가 되므로 pty 환경에서 걷어 낸다
  - ⌥←→·⌘←→·⌥⌫·⌘⌫는 xterm에서 셸 신호(`ESC b` 등)로 바꿔 보낸다. ⇧↩는 ⌥↩와 같은 `ESC CR`(Claude Code·zsh 모두 줄바꿈. 그냥 두면 ↩과 같아 보내진다, 사용자 피드백)
  - pty에 `COLORFGBG`(밝은 바탕 `0;15`, 어두운 바탕 `15;0`)를 넣는다. 켤 때 대시보드 톤 기준. xterm 테마 바탕이 투명이라 OSC 11 질의에 그대로 두면 검정으로 답하므로, 지금 대시보드 바탕색(`--dash-bg`)으로 대신 답한다. 밝기 변경 알림(DEC 2031)도 지원한다: 프로그램이 `CSI ?2031h`로 켜 두면 대시보드 톤이 바뀔 때 `CSI ?997;1n`(다크)·`2n`(라이트)을 보내고, `?996n` 질의에 답한다. Claude Code 자동 테마는 이걸 켜고 들어서 켜진 채로 바뀐다. Claude Code 테마가 `dark`로 고정돼 있으면 밝은 터미널에서 입력 줄이 검은 띠로, 강조색이 흐리게 보인다 → `/theme`에서 Auto (match terminal)
- 터미널·채팅 코드 글꼴은 앱에 넣은 **D2Coding**(`src/renderer/fonts/`, OFL 라이선스 파일 함께. 2026-10-27 사용자 결정: 한글이 정확히 두 칸이라 시스템 글꼴처럼 글자 사이가 벌어지지 않는다). xterm은 만들 때 칸 크기를 재므로 시작할 때 글꼴을 먼저 올린다
- **xterm.js를 올리면 한글 IME 조합 입력을 다시 확인.** 6.0.0에서는 정상이다(자동화로 재현 불가 → 사용자가 직접 확인).
- **서버형은 앱이 켜고 끈다** (SwiftBar 대신 앱으로 통합, 2026-10-27 사용자 결정). `settings.json`의 시스템 항목에 적힌 `start`/`stop` 셸 명령을 그 폴더에서 `zsh -l`로 실행한다. 서버 코드는 새로 만들지 않고 각 프로젝트의 `bin/*.sh`를 부른다
  - 탭을 열었는데 꺼져 있으면 `start`(실패하면 출력과 '다시 시도'). 앱을 끌 때 켜져 있는 서버를 모두 `stop`(최대 6초 기다림)
  - 앱을 끄면(⌘Q·창 닫기·'다시 시작') 터미널·채팅의 claude도 함께 꺼진다. 작업 중인 claude(터미널은 `sessions/<pid>.json`의 `busy`, 채팅은 보낸 뒤 result 전)가 있으면 이름을 보여주고 묻는다(사용자 결정)
  - 명령은 서버를 `nohup … &`로 띄우고 바로 끝나므로 서버는 앱 프로세스와 분리돼 있다. 앱이 비정상 종료돼도 self-care·vocal-log는 10분 뒤 스스로 꺼진다
  - 포트는 서버가 쓰는 `.server.json`의 `port`를 읽는다(포트 충돌 시 +1씩 이동하므로 고정 URL 금지). 꺼져 있으면 빈 상태 화면을 보여주고 주기적으로 재확인해 켜지면 자동으로 연다.
  - self-care·vocal-log: `.server.json`(`{pid, port}`, 켜질 때 쓰고 꺼질 때 지움). 열린 화면이 1분마다 `/api/ping`을 보내고, 10분간 요청이 없으면 서버가 스스로 꺼진다
  - 다른 탭을 보는 중에 서버가 새로 켜지면 탭만 뒤에서 열고 토스트로 알린다. 화면은 바꾸지 않는다(사용자 결정). 앱 시작 시 이미 켜져 있던 서버는 열지 않는다
  - `.server.json`이 없는 고정 포트 서버는 `settings.json`의 시스템 항목에 `url`을 적는다
  - 명령: self-care `bin/selfcare.sh start|stop`, vocal-log `bin/server.sh start|stop`, study-materials는 예전 SwiftBar 플러그인(`self-care-system/swiftbar/my-system.10s.sh`)의 `study_materials_start/stop`과 같은 명령(빌드 → `serve-dashboard.py`, 로그 `~/Library/Logs/my-system/`)
  - SwiftBar를 같이 켜 둬도 같은 스크립트·같은 pid 확인을 쓰므로 이중으로 뜨지 않는다
  - study-materials는 고정 포트라 포트에 다른 프로세스가 있으면 켜진 것으로 보인다. stop은 `serve-dashboard.py`만 끈다
- **내 서버(localhost) 응답은 `Cache-Control: no-cache`로 바꿔 받는다**(`setupLocalCache`, 켤 때 대시보드 캐시도 비운다). 서버가 캐시 헤더를 안 주면 Chromium이 옛 파일을 묻지도 않고 써서, 고친 그림이 브라우저와 달리 옛것으로 보였다(study-materials의 SVG, 2026-10-29). JS가 나중에 넣는 이미지는 ⌘R(캐시 무시)로도 안 바뀐다. 안 바뀌었으면 304라 가볍다
- **파일 감시는 좁게.** OneDrive 동기화 이벤트가 섞이므로 연 파일(서버형은 `public/`)만 보고 `node_modules`는 제외, debounce 적용.

## 저장 위치와 백업

- 앱 코드: 이 폴더(`~/Developer/dashboard-shell`, OneDrive 밖). GitHub private 저장소(`tjdans6342/dashboard-shell`)로 백업
- 앱 설정은 두 곳에 나눠 둔다
  - 무엇을 열지(루트 폴더·시스템별 열 HTML·표시 이름): `# JSM/My System/.dashboard-shell/settings.json` (OneDrive 백업, 사용자 결정). 패키징하면 앱이 소스 폴더와 끊기므로 이 저장소에는 두지 않는다
  - 화면 상태(창 크기·위치, 터미널 크기·위치, 마지막 탭): 기기마다 다르므로 앱 내부(`userData`)
- **이 프로젝트는 commit·push를 Claude가 알아서 한다** (사용자 결정, 전역 규칙의 예외)
  - **main은 기능 단위 commit 하나씩, 자잘한 과정은 `history/detail` 브랜치에**(2026-10-28 사용자 결정. 피드백마다 commit·push하니 이틀에 70개로 기록이 너무 잘게 쪼개졌다. GitHub main 목록에 기능 단위만 보이게. merge commit으로 곁가지를 다는 방식은 GitHub 목록이 가지를 그리지 않고 전부 일렬로 늘어놓아 오히려 길어져서 버렸다)
    - 고치고 동작을 확인하면 main에 commit하고 `npm run install-app`. 이 commit은 **push하지 않고** 로컬에만 둔다(되돌릴 지점용)
    - 사용자가 써 보고 괜찮다고 하거나 다른 주제로 넘어가면 올린다. 두 줄의 코드(tree)는 늘 같으므로 rebase가 충돌하지 않는다
      1. `git branch -f history/detail HEAD && git rebase -q --onto origin/history/detail origin/main history/detail && git push origin history/detail` (자잘한 commit을 상세 줄 끝에 이어 붙인다)
      2. `git checkout -q main && git reset --soft origin/main && git commit` (메시지: 기능 요약 + 본문에 상세 줄의 commit 번호·제목 목록) `&& git push`
      3. 두 브랜치의 tree가 같은지 확인: `git diff --quiet main history/detail`
    - 이미 push한 main을 고쳐 쓰는 것(force push)은 먼저 확인받는다. 2026-10-28 정리 전 상태는 로컬 태그 `backup-before-merge-history`(일직선 70개)·`backup-ladder`(merge commit 사다리)
    - 검증 안 된 중간 상태는 commit하지 않는다
  - commit·push할 때마다 응답에 commit 메시지 요약을 남긴다
  - force push·히스토리 수정·브랜치 삭제 등 되돌리기 어려운 작업은 먼저 확인받는다
- 대상 프로젝트들은 OneDrive 백업만 한다. **Git을 도입하지 않는다** (사용자 결정, 개인 데이터 포함). `git init`을 제안하지 말 것
- 앱 코드를 OneDrive에 두지 않는 이유: `node_modules`가 크고, 파일이 "클라우드에만" 상태가 되면 앱이 깨진다

## 실행과 화면 확인

- `npm install`(postinstall에서 node-pty를 Electron용으로 리빌드) → `npm start`
- `.app`: `npm run dist`(빌드만, `out/`) / `npm run install-app`(빌드 후 `/Applications/Garden.app`에 설치, 예전 `Dashboard Shell.app`이 있으면 지운다). `@electron/packager`, asar 없이, ad-hoc 서명
  - **앱 코드(`src/` 등)를 commit하면 `npm run install-app`까지 한다.** 앱이 실행 중이면 새 버전을 준비만 하므로, 사용자에게 상단 바의 '다시 시작'을 누르라고 알린다
  - 앱이 실행 중이면 설치본을 건드리지 않고 `/Applications/.Garden-update.app`에 새 버전을 준비한다. 앱이 5초마다 확인해 상단 바에 '새 버전 · 다시 시작'을 띄우고, 누르면 앱이 끝난 뒤 바꿔 끼우고 다시 연다(사용자가 쓰는 중에도 바로 반영하려고, 사용자 결정). 비교 기준은 빌드 때 넣는 `build.json`의 `builtAt`
  - 빌드 폴더(`out/`)의 앱을 직접 열어 쓰면 빌드할 때 실행 중인 파일이 덮어써진다. `/Applications`의 Garden을 쓴다
  - `npm start`와 `.app`은 같은 `userData`(`~/Library/Application Support/dashboard-shell`)를 쓴다
- 실행 방법·단축키·구조·진행 상황이 바뀌면 `README.md`도 함께 갱신한다
- 대시보드에 개인 데이터가 나오므로 **스크린샷·화면을 Artifact 등 외부에 게시하지 말 것**
- 앱 화면은 Electron에서 `win.webContents.capturePage()`로 캡처해 확인한다(`screencapture`는 권한이 없다)
- 브라우저로 `file://`을 열 때는 ego-browser를 쓴다. Playwright MCP는 `file://`을 막는다

## UI/UX

`design/mockup.html`이 확정된 레이아웃 기준이다 (사용자 확인 완료). 브라우저로 열어서 확인할 수 있다.

- **상단 독이 탭을 대신한다**(2026-10-28 사용자 결정. 그 전엔 왼쪽 사이드바였는데, 세로 목록·글자 탭은 "브라우저 같아" 보여서 바꿨다. 사이드바는 없앴다). 상단 바 가운데 유리 알약 위 아이콘 줄: 지금 보는 것만 이름이 펼쳐지고, 나머지는 마우스를 올리면 이름·⌘N·상태 이름표(`dockTip`). 맨 왼쪽 Garden 로고 = 전체 보기, 맨 끝 ＋ = 시스템 추가·새 그룹. 그룹 사이에 세로선, 독에 놓지 않고 연 것은 끝에 흐리게. 오른쪽 클릭 = 메뉴. 넘치면 가로 스크롤
  - 구성 데이터는 그대로 `settings.json`의 `sidebar` = `[{ path } | { folder, open, items: [{ path }] }]`(이름은 예전 그대로, `folder` = 그룹, `open`은 이제 안 씀). 사용자가 놓은 것만 독에 보이고, 나머지는 전체 보기의 '독에 없음'과 ⌘K로 연다. 새로 등록한 시스템은 끝에 놓인다
  - 상태 점(아이콘 아래): 파랑 깜빡임 = 작업 중, 초록 = 서버 켜짐, 주황 = 7일 넘게 갱신 안 됨. 예전 "열려 있음" 점은 없앴다(거의 다 열려 있어 정보가 안 됐다)
  - 글자 아이콘(파비콘 없음)은 이름으로 정한 색 그라데이션(`letterBg`). 회색 글자 아이콘끼리 구분이 안 됐다(P·E·S·S·C)
  - 메뉴(`popMenu`)는 네이티브 메뉴가 아니라 앱 화면 안에 그린다(아이콘·하위 메뉴·키보드 이동. 네이티브 메뉴가 앱 톤과 따로 논다는 사용자 피드백): 독에서 빼기·그룹으로 이동·이름·아이콘·열 파일·Finder·링크 복사(열려 있으면 지금 보는 주소, 아니면 처음 여는 주소. 꺼진 서버형은 흐리게)·닫기·등록 해제
- **전체 보기 ("내 정원")**: 로고·`⌘↑`(설정에서 변경. Mission Control `⌃↑`과 비슷하게. 처음엔 `⌃⇧↑`, 그다음 `⌃⌘↑`였다가 2026-10-29 사용자 결정으로 바꿈. 메뉴 단축키라 대시보드의 ⌘↑(맨 위로)·입력창의 ⌘↑(처음으로)는 쓸 수 없다). 모든 시스템을 화면 썸네일 카드로, 그룹(폴더)별 연한 색 판, 그 뒤 '열어 둔 것'·'독에 없음'. Aside Tab Atlas(`~/Developer/aside-tab-atlas`)의 Mission Control 오버뷰 디자인을 따랐다(사용자 요청): 흐린 지금 화면 배경, 썸네일 아래 알약 이름표(+상태 칩), 선택 = 파란 테두리로 떠오름, 지금 것 = 파란 이름표, 아래 키 안내. 방향키(위아래는 화면상 가장 가까운 줄)·↩·esc·빈 곳 클릭. 오른쪽 클릭 = 시스템 메뉴, 그룹 제목 오른쪽 클릭 = 그룹 메뉴
  - 썸네일은 보고 있는 화면을 찍는다: 바꾼 뒤 2.5초, 45초마다, 전체 보기를 열 때. `userData/thumbs/<id>.jpg`(560px)에 저장해 다시 켜도 보인다. 가려지거나 숨은 webview는 그려지지 않아 찍을 수 없으므로 떠나는 순간이 아니라 보는 동안 찍는다. 아직 안 본 것은 아이콘 카드
  - **켜짐·꺼짐 구분**(사용자 피드백: 다 썸네일로 나와 있으면 다 켜진 것처럼 보인다): 켜짐 = 화면이 메모리에 있음·터미널이 돎·서버가 켜짐(`isOn`). 꺼진 카드는 흑백에 가깝게 흐리게, 이름표 앞 빈 원(켜짐은 초록 점), 제목 옆에 '켜짐 N · 꺼짐 N'. 독도 macOS Dock처럼 켜진 것은 아이콘 아래 작은 점, 꺼진 것은 아이콘을 흐리게. 상태 점(작업 중·서버·오래됨)은 아이콘 오른쪽 위로. 메뉴 '끄기' = 화면·터미널 닫기
  - **보관함**: 독에 놓지 않은 시스템은 큰 카드 대신 아래 작은 알약 줄(사용자 피드백: 잘 안 보는 것까지 크게 '독에 없음'으로 나와 거슬렸다). 거기서도 안 보고 싶으면 오른쪽 클릭 '숨기기'(`settings.json`의 `hidden`) → '숨김 N 보기'를 눌러야 보이고, ⌘K로는 항상 열린다
  - **끌어서 정리**: Aside Tab Atlas의 홈 화면식 드래그를 옮겨 왔다. 6px 넘게 움직이면 잡은 카드가 떠올라(1.07배·-1.5°) 커서를 따라오고, 원래 자리는 보이지 않는 빈자리로 남아 옮겨 다니며 다른 카드는 FLIP으로 비켜난다(위치 판정은 비켜나는 중인 요소의 원래 자리로). 카드 왼쪽/오른쪽 절반 = 그 앞/뒤, 줄의 빈 곳 = 끝. 놓으면 화면의 구역 순서대로 독 구성(TREE)을 다시 만든다. 카드 ↔ 보관함 알약처럼 모양이 다른 곳은 그 구역을 강조했다가(보관함은 빨강 = 독에서 빼기) 놓으면 끝에 넣는다. esc = 취소. 끄는 동안 다시 그리기 미룸
  - 키: 방향키·↩ 열기·`⌘⌫` 끄기(화면·터미널, 서버형은 서버도 `server:stop`)·`⌘↓`(설정에서 변경)·esc 닫기. 열 때 `ovIn`에 포커스를 줘야 대시보드(webview)에 있던 포커스가 키를 가져가지 않는다. 보조키가 붙은 방향키(⌘↓ 등)는 건드리지 않는다: 화면이 키를 처리(preventDefault)하면 macOS에서 메뉴 단축키가 실행되지 않는다. 카드가 떠오르는 등장 애니메이션은 열 때만(`.ov-in.enter`), 끄기·끌어 놓기로 다시 그릴 때마다 반짝이지 않게. 보관함은 화면 아래쪽 가운데. 썸네일 이미지는 `draggable=false`(이미지 기본 끌기가 카드 드래그를 취소시킨다). 구조(구역·순서·보관함)가 그대로면 다시 그리지 않고 상태만 바꾼다(`ovPatch`, 다시 그리면 썸네일을 전부 다시 읽어 끄기가 버벅였다). 흑백 필터는 전환하지 않는다(큰 이미지 필터 전환이 무겁다)
  - **접힘·펼침**: 꺼진 카드는 노트북 화면을 덮은 것처럼 낮게(58px) 뒤로 눕고(`rotateX(52deg)`) 흑백에 가깝게. 열면 펼쳐진 뒤(0.28초) 들어가고, `⌘⌫`로 끄면 접힌다(사용자 요청)
  - 그룹: 제목을 잡고 끌면 그룹 통째로(다른 구역의 위/아래 절반 = 앞/뒤). 그룹 제목 오른쪽 클릭 → 색(초록·보라·주황·파랑·분홍·청록·회색, 고르지 않으면 순서대로 자동), `sidebar`의 폴더에 `color`로 저장
- **Claude 현황**(2026-10-30 사용자 요청: Garden 안에서 돌아가는 Claude 세션들을 한눈에): 새 화면 없이 독 점·전체 보기 카드·토스트로. 우선순위 허락 기다림(빨강 깜빡임) > 끝남·안 봄(파랑 점) > 작업 중(파랑 깜빡임, 경과 시간)
  - 터미널·Garden 밖의 claude는 `~/.claude/sessions/<pid>.json`(`claude:status`, 3초마다): `status`가 `busy`·`idle`·`waiting`, `waiting`이면 `waitingFor`(`permission prompt`·`input needed`·`dialog open` 등). 허락 화면에서 `waiting/permission prompt`가 되는 것을 실제 claude로 확인(2.1.314). `cwd`로 시스템을 찾고(하위 폴더 포함), Garden 터미널의 자손이면 그 터미널. 채팅·`/usage`·`/context` 보조 실행은 뺀다(채팅은 화면이 직접 안다: 보내는 중·허락/계획 카드)
  - 하는 일: Claude Code가 바꾸는 터미널 제목(`onTitleChange`, 앞의 ✳ 등 기호는 뗀다). 대화 기록 파일은 허락을 기다리는 동안 그 도구 호출이 아직 안 적혀 있어(허락 뒤에 적힌다) 못 쓴다. Garden 밖은 '/rename'으로 붙인 이름만
  - '안 봄'은 그 시스템을 열면 풀린다. 다른 시스템을 보는 중에 끝나면 토스트(누르면 그 시스템으로)
  - **허락 기다림 알림**(사용자 결정: macOS 알림은 쌓여서 쓰지 않고, 끝남은 너무 잦아 알리지 않는다): Garden이 앞에 없으면 Dock 아이콘을 누를 때까지 튀긴다(`app.dock.bounce('critical')`, 앞으로 오면 macOS가 멈춘다). 화면 안에는 오른쪽 위 카드(`#attn`)가 기다림이 풀리거나·그 시스템으로 가거나·닫을 때까지 남고, 누르면 그 시스템의 터미널·채팅을 연다. 보던 화면을 저절로 바꾸지는 않는다
  - 전체 보기 제목 옆 요약 '기다림 N · 끝남 N · 작업 중 N': 누를 때마다 그 상태의 다음 카드를 고른다
  - **오늘 한 일**: Claude가 끝낼 때마다 시스템·하는 일·걸린 시간을 남겨(localStorage `work-log`, 이 기기에만 7일치) 전체 보기 보관함 앞에 오늘 것을 보인다(8개, 더 보기). Garden이 켜져 있는 동안 끝난 것만. 채팅의 하는 일은 마지막으로 보낸 글
- 오래 안 본 대시보드는 메모리에서 내린다(30분, 화면 하나에 약 100MB였다). 서버형은 열린 화면이 서버를 깨워 두므로 제외. 다시 누르면 다시 연다
- ⚙︎ 설정(`⌘,`): 터미널 처음 위치·형식, 단축키, 화면 모드, 상단 바 크기(90~125%, 상단 바에만 CSS `zoom`. 대시보드 배율과 따로, 사용자 결정), 설정 파일
  - 이름은 대시보드 자체 영어 이름(로고 옆 이름 → `<title>` → 폴더), 아이콘은 대시보드 파비콘(없으면 이름 색 글자). 직접 정하면 `settings.json`의 `name`·`icon`
  - 시스템별 선택 항목(`settings.json`, 비우면 자동): `icon` `fresh`(갱신 기준 파일, 기본 대시보드 HTML). 자동 정보는 `systems:meta`가 1분마다·파일 변경 시 다시 읽는다. 프로젝트에 앱 전용 파일을 요구하지 않는다
- 상단 바: 왼쪽 신호등 자리 · 가운데 독 · 오른쪽 화면 모드(시스템·라이트·다크)·설정·터미널(마우스를 올리면 이름과 단축키). 검색 버튼은 뺐다(⌘K로 충분, 사용자 결정). 빈 곳을 끌면 창 이동
- 시스템마다 대시보드 화면과 터미널 세션을 따로 유지. 전환 시 터미널도 함께 전환
  - 할 일 수는 앱에서 관리하지 않는다(사용자 결정)
  - 터미널을 켰는지도 시스템마다 따로 기억한다. 다른 시스템으로 넘어가면 따라오지 않고, 앱을 켤 때는 모두 닫힌 채로(사용자 결정)
  - 터미널 위치·크기·형식(터미널/채팅)도 시스템마다 따로(`layouts`). 위치·형식의 기본값은 설정의 '처음 위치·형식'(`defs`)이고, 시스템에는 기본값과 다를 때만 저장한다. 그래서 기본값을 바꾸면 따로 정하지 않은 시스템은 함께 바뀐다(설정에서 '모두 이 기본값으로'로 따로 정한 것도 지울 수 있다). 기본값 **적응형**(`auto`, 새 기본. 2026-10-29 사용자 결정): 따로 정하지 않은 시스템은 마지막으로 직접 바꾼 위치·형식(`last`)을 따르고, 시스템에서 직접 바꾼 값(`pinLayout`)만 그 시스템에 저장한다. 설명은 버튼에 마우스를 올린 이름표와 아래 한 줄로. 글자 크기·화면 모드만 앱 공통. 시작할 때 `save()`가 배치를 불러오기 전에 불리면 기본값으로 덮어쓰므로, 상태를 만들자마자 지금 시스템의 배치를 올린다
  - `esc`: 터미널은 맨 앞 프로그램(`pty.process`)이 셸(zsh 등)일 때만 닫고, claude·vim 등이 돌고 있으면 그 프로그램에 넘긴다(Claude Code의 중단 키). 채팅은 어디서든 닫는다
- 터미널 헤더에 현재 프로젝트 이름과 cwd를 항상 표시 (어느 폴더에서 AI가 작업 중인지 혼선 방지)
- 터미널은 대시보드와 한 공간처럼 보여야 한다(사용자 피드백): 영역은 지금 대시보드의 배경색으로 물들이고(틴트), 그 위에 반투명 둥근 카드로 띄운다. 헤더는 카드 안 한 줄, 버튼은 마우스를 올릴 때만. 창은 `vibrancy`로 반투명
- 대시보드에는 스크롤바 스타일만 `insertCSS`로 덧입힌다(얇은 반투명 막대, 트랙 없음). 기본 스크롤바가 터미널과의 사이에 벽처럼 보인다는 사용자 피드백. 파일은 건드리지 않으며, 그 밖의 스타일은 주입하지 않는다
- 터미널 영역은 대시보드 배경색으로 불투명하게 칠한다(반투명이면 대시보드와 이음매가 생긴다). 반투명은 상단 바와 터미널 카드에만
- 대시보드 배경색은 `body`→`html` 순으로 읽고 1.5초마다 다시 읽는다(배경이 늦게 바뀌는 대시보드 대응). 밝기로 터미널 글자 톤을 고른다
- 상단 바도 그 배경색(`--sys-bg`)을 따른다(사용자 결정). 글자색은 앱 화면 모드가 아니라 그 배경 밝기(`data-tone`)로 고른다. 다크 모드가 없는 대시보드(Study Materials)를 다크 앱에서 볼 때도 읽히게
- 다른 탭에서 작업 중이면 탭에 점 표시
- 자동 새로고침 시 스크롤 위치 유지, 토스트로만 알림
- 마지막 탭·터미널 크기·위치·창 크기 복원
- 화면 모드는 상단 바에서 시스템·라이트·다크 중 선택(기본: 시스템, 사용자 결정). `nativeTheme.themeSource`라 대시보드의 `prefers-color-scheme`에도 적용된다. 터미널도 따른다(라이트에서 검은 터미널은 대시보드와 따로 논다는 사용자 피드백)
  - 대시보드 9개는 자체 테마 버튼·localStorage 저장을 없애고 `prefers-color-scheme`만 따르게 고쳤다(2026-10-27, 사용자 결정 — "기존 프로젝트를 수정하지 않는다"의 예외). 바뀌면 `matchMedia` `change`로 즉시 반영한다. 자체 버튼이 저장한 값이 앱 모드를 이기기 때문이다. study-materials는 다크 모드가 없어 그대로

| 단축키 | 동작 |
|---|---|
| `⌘K` | 시스템 빠른 검색·열기 (`>` 입력 시 명령) |
| `⌘1`~`9` | 독 순서대로 시스템 열기 |
| `⌘↑` | 전체 보기 (`⌘↓` 닫기) |
| `⌘E` | 터미널 켜고 끄기 (앱 안에서만. 다른 앱에서도 뜨는 전역 창은 보류, 사용자 결정) |
| `⌘R` `⌘⇧R` | 새로고침 (캐시 무시, 스크롤 위치 유지. ⌘⇧R은 브라우저 습관용으로 같은 동작, 바꿀 수 없음) |
| `⌘P` | PDF로 저장 (지금 대시보드, 미리보기가 열려 있으면 그것) |
| `⌘F` | 지금 대시보드에서 찾기 (오른쪽 위 막대, webview `findInPage`. ↩·`⌘G` 다음, ⇧↩·`⇧⌘G` 이전, esc 닫기. 다른 시스템으로 가면 닫힌다. 미리보기 창에서는 쉰다) |
| `⌘,` | 설정 |
| `⌘+` `⌘-` `⌘0` | 확대·축소 (터미널·채팅에 포커스가 있거나 마지막으로 누른 곳이 그 영역이면 글자 크기, 아니면 대시보드 배율 5%씩. `setZoomFactor`로 %를 저장한다. 확대 레벨은 1.2배씩이라 100→91→83이 된다) |

단축키는 Electron 메뉴 accelerator로 등록한다 (대시보드에 포커스가 있어도 동작해야 함).

- `⌘K` `⌘↑` `⌘↓` `⌘E` `⌘R` `⌘W`는 설정에서 바꾼다(사용자 결정). 화면 상태 `keys`에 기본과 다른 것만 두고, 렌더러가 `keys:set`으로 보내면 main이 메뉴를 다시 만든다
  - 키를 고르는 동안은 main이 `before-input-event`로 누른 키를 가로채 보낸다(페이지·메뉴 단축키로 가지 않게, 메뉴 accelerator도 잠시 뺀다). `input.code`로 읽어 한글 입력 상태와 상관없다
  - ⌘가 꼭 들어가야 한다(F키 제외). ⌃·⌥만이면 터미널 제어 키·글 입력과 겹친다. ⌘1~9·확대·편집(⌘C 등)·터미널 편집(⌘←→⌫) 등 이미 쓰는 키와 다른 동작에 쓴 키는 거절하고 이유를 보여준다

- 터미널 단축키는 `⌘E` 하나만 둔다(`⌘J`·`⌘\`·`⇧⌘Space`는 없앴다, 사용자 결정). 위치는 터미널 헤더의 세그먼트(아래·오른쪽·플로팅)로 고른다. 설정 창의 세그먼트와 같은 모양
- 채팅 모드(실험, 2026-10-27 사용자 결정): 터미널 헤더의 "터미널 | 채팅"으로 바꾼다. 터미널에 익숙하지 않은 사람도 쓰게 해 보는 실험이라 써 보며 다듬는다
  - 탭마다 `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-mode acceptEdits --permission-prompt-tool stdio`를 `zsh -l`로 띄워 두고 메시지를 한 줄씩 보낸다. 중지하면 프로세스를 끄고, 다음 메시지는 `--resume <session_id>`로 이어간다
  - 파일 수정은 자동 허용. 허용 목록에 없는 도구는 `control_request`(`can_use_tool`)로 오므로 허용·거부 카드를 띄우고 `control_response`로 답한다
  - 답변은 `content_block_delta`로 받아 프레임마다 조금씩 드러낸다(밀리면 빨리). 완성된 `assistant` 메시지가 최종 글. 도구 실행은 접히는 한 줄, 결과는 펼쳐서 본다
  - 기준(사용자 결정): 채팅 = 일상적인 요청(글·이미지·`@파일`·스킬/사용자 `/명령`), 터미널 = 설정·관리(`/login` `/resume` `/permissions` 등). init의 `terminal_slash_commands`와 고정 목록으로 거른다
  - 이미지는 Claude Code처럼 커서 자리에 `[Image #N]` 표시로 넣고, 보낼 때 글과 이미지를 쓴 순서대로 content 배열에 섞는다(`"이거 [Image #1]"`, image, `" 처럼"`). 표시를 지우면 이미지도 빠진다. 말풍선·기록 복원에서도 그 자리에 작게 보인다(사용자 피드백: 이미지와 글이 따로 놀아 지시가 불명확). base64, 긴 변 1568px 이하. `@경로`는 claude가 내용을 붙여 준다. init은 첫 메시지 뒤에 오므로 `/` 목록은 `.claude/skills`·`commands`를 직접 읽고, 받은 `slash_commands`는 localStorage에 기억
  - 채팅 사용자는 터미널을 거의 안 쓴다는 전제(사용자 결정). 채팅 대화는 채팅 안에서 관리한다: 탭별 **대화 목록**(채팅으로 만든 세션만, 화면 상태 `chatSessions`), **새 대화**, 세션 ID 복사(터미널에서 `claude --resume <ID>`로 열 수 있음. headless 세션은 `--resume` 목록에는 안 보인다)
  - 다시 열면 `~/.claude/projects/*/<id>.jsonl`을 읽어 말풍선을 되살리고 다음 메시지는 `--resume`. `isCompactSummary`·`isMeta`는 숨기고, `system`의 `local_command`(명령 결과)·`compact_boundary`(요약 경계)는 결과 카드·안내로
  - 기본 명령 `/usage` `/context` `/compact` `/clear` `/model`은 headless에서도 된다. 결과는 `model: "<synthetic>"`인 assistant 메시지(결과 카드로), `/compact`는 `status: compacting` → `compact_boundary`(그 뒤 `isReplay` 메시지는 무시), `/clear`는 `conversation_reset` 후 새 세션 id
  - 기본 명령 결과는 영어 고정 문구라 읽어서 한국어 상태 카드로(`/usage` 사용률 막대·초기화 시각, `/context` 사용률, `/model` 현재 모델·바꾸기 버튼). 원문은 접어 둔다. 채팅 답변처럼 보이지 않게(사용자 피드백)
  - 입력창의 `/명령`·`@파일`은 글자색으로 표시(Claude Code·Codex 방식, 사용자 결정). textarea 뒤 같은 글자 배치의 층이 글자를 그리고 textarea는 글자만 투명(커서·선택·한글 조합은 textarea). 굵기·자간을 바꾸면 어긋난다
  - 대화 목록의 × = '목록에서 빼기'(기록 파일은 남음) 또는 '완전히 지우기'(기록 파일과 같은 이름의 폴더를 휴지통으로 `shell.trashItem`, 되살릴 수 있게 바로 지우지 않는다. 터미널에 열려 있으면 거절). 목록에서만 빼도 기록 파일(`~/.claude/projects/…`)은 남는다. 반대로 Claude Code는 목록과 상관없이 마지막 대화 후 30일(기본 `cleanupPeriodDays`) 지난 기록을 지우므로, 기록이 없어진 대화는 목록을 열 때 자동으로 빠지고 지금 대화였다면 새 대화로 시작한다(사용자 결정). 삭제가 7일 이내로 다가온 대화에는 "N일 후 삭제"를 표시한다(기록 파일 수정 시각 + `~/.claude/settings.json`의 `cleanupPeriodDays`, 없으면 30일)
  - 채팅 하단(Claude 앱 방식, 사용자 요청): 왼쪽 **모드**(자동 `auto`·수동 `manual`·편집 자동 수락 `acceptEdits`(기본)·계획 `plan`·권한 무시 `bypassPermissions`(빨강)), 오른쪽 **모델·노력**(`--model` 별칭 opus·fable·sonnet·haiku, `--effort` low~max)과 **사용량 링**. 모드·모델·노력은 시스템마다(`chatOpts`, 기본과 같으면 저장 안 함). 바꾸면 프로세스만 내리고 다음 메시지부터 새 옵션 + `--resume`. 답하는 중에는 못 바꾼다
    - 모델 메뉴는 Claude 앱 형식(2026-10-29 사용자 요청): 기본(설정 따름) · 버전 이름(`Opus 5.5` 등, 숫자 키 1~4로 고르기) · 노력은 하위 메뉴(설명 한 줄, 최대에 '사용량 많음' 뱃지). 체크는 오른쪽. 별칭의 버전 이름은 init의 모델에서 배워 localStorage `model-ver`에 기억(처음 값은 2026-10 기준). '더 많은 모델'·고속 모드는 Claude Code CLI에 대응이 없어 넣지 않았다
    - 모델 이름은 init의 `model`(대화 기록을 열면 기록의 마지막 모델)에서 읽는다. 처음 메시지 전에는 '기본 모델'
    - 계획 모드의 `ExitPlanMode` 허용 요청은 계획 카드(진행 · 계속 다듬기)로. 진행하면 이 시스템의 모드를 기본(편집 자동 수락)으로 되돌린다
    - 사용량 링: 대화와 따로 `claude -p --no-session-persistence --output-format json /usage`(모델 호출 없음, 기록 안 남음, 약 4초)의 `result`를 `/usage` 카드와 같은 정규식으로 읽는다. 링은 가장 높은 %, 70% 주황·90% 빨강. 채팅을 열 때·답이 끝날 때 5분 지났으면, 링을 누르면 1분 지났으면 다시 읽는다. 영어 고정 문구라 Claude Code가 문구를 바꾸면 깨질 수 있다
  - **대화 옮기기**(사용자 결정: 한 대화는 터미널·채팅 중 한쪽에서만 열린다): 터미널 헤더의 '채팅으로 옮기기'·'터미널로 옮기기'. 터미널의 claude는 셸의 자손 프로세스 중 `~/.claude/sessions/<pid>.json`이 있는 것으로 세션 ID와 `status`(busy·idle)를 읽는다. 작업 중이면 거절, 쉬는 중이면 ⌃C 두 번으로 끈다(자동으로 꺼도 된다, 사용자 결정. 쓰다 만 입력만 사라지고 대화는 기록에 남는다). 채팅 → 터미널은 채팅 claude를 내리고 셸에 `claude --resume <ID>`를 입력한다. 채팅에서 보낼 때 그 대화가 터미널에 열려 있으면 보내지 않고 안내한다
  - 같은 대화를 터미널 등 다른 곳에서 이어갔을 때(권장하지 않는 사용이지만 막을 수는 없어 방어만 한다): 보내기 직전에 기록 파일 수정 시각을 이 앱이 마지막으로 본 시각(결과를 받을 때·기록을 불러올 때 잰다)과 비교해, 늦으면 띄워 둔 claude를 내리고 기록을 다시 불러온 뒤 `--resume`으로 보낸다. 동시에 쓰는 것까지 안전하게 하지는 않는다
  - **그림**(사용자 요청): 답의 `![설명](경로)`는 그 자리에 그림으로(상대 경로는 그 시스템 폴더 기준, `~`는 홈, `file://`로 `#`·한글 인코딩). 누르면 미리보기 창, 경로가 틀리면 '그림을 찾지 못했어요: 경로'. Read 등 도구 결과에 온 그림(`tool_result`의 image)은 도구 줄을 펼치면 보인다(전엔 글만 꺼내 버렸다). Claude Code는 그림을 만들지 못하므로 파일로 만든 그림을 이렇게 보여 준다
  - 복사: 말풍선 아래 동작 줄(Claude 앱처럼, `actRow`)의 28px 아이콘 버튼, 올리면 옅은 배경과 이름표 '복사'→'복사됨'. 말풍선 밖의 실제 한 줄이라 클릭이 가려지지 않는다(전엔 말풍선에 띄운 버튼을 투명 덮개가 가려 눌리지 않았다, 사용자 피드백). 마우스를 올린 말풍선의 줄과 마지막 답의 줄만 보인다. 코드 블록은 오른쪽 위 '복사'. 답은 마크다운 원문 그대로. 클립보드는 main의 `clipboard`로(`navigator.clipboard`는 창에 포커스가 없으면 거절된다)
  - **답하는 중에 보내기**(Claude Code의 대기 메시지, 사용자 요청): 답하는 중에도 ↩로 보낼 수 있다. 바로 claude stdin에 써 두면 다음 틈(도구 실행이 끝난 직후 등)에 지금 작업에 끼어든다(2026-10-29 headless로 확인). 입력창 위에 흐린 말풍선 + '대기 중'으로 두고, `--replay-user-messages`로 전달됐다고 다시 오면(`isReplay`, 글이 같은 것) 대화 흐름의 그 자리로 옮긴다. 답이 거의 끝날 때 보낸 것은 다음 답이 되므로 대기 중인 게 있으면 result가 와도 진행 중을 유지한다. '바로 보내기' = 프로세스를 내리고 대기 메시지들을 하나로 합쳐 `--resume`으로 보낸다. 중지·비정상 종료면 전달 못 한 메시지를 입력창에 돌려놓는다. `/명령`은 대기시키지 않는다. 화면에서 끈 프로세스의 종료(`chat:exit`의 `current` false)는 무시한다(새 프로세스가 이미 돌 수 있다)
  - **컨텍스트 %**(사용자 결정: 숫자만): 모델 이름 옆. 마지막 assistant 메시지의 `usage`(input + cache_read + cache_creation, 보조 에이전트 메시지 제외) / 모델의 컨텍스트 크기(result `modelUsage[모델].contextWindow`, localStorage `ctx-win`에 모델별로 기억). 기록을 열 때는 기록 파일의 마지막 usage. 70% 주황·90% 빨강, 올리면 토큰 수. 누르면 `/context`처럼 **구성**(시스템 프롬프트·도구·MCP·메모리 파일·스킬·대화·남은 공간·자동 요약 여유분, 막대 + 항목별 토큰. 많이 쓴 항목부터, 남은 공간·여유분은 맨 아래). 요약하기·새 대화 메뉴는 뺐다(사용자 피드백: 구성을 보고 싶다). 구성은 대화와 따로 `claude -p --resume <id> --fork-session --no-session-persistence --output-format json /context`(모델 호출 없음, 약 6초, 원래 기록 그대로인 것 확인)로 읽고, 세션·토큰이 그대로면 다시 읽지 않는다. `(deferred)` 항목은 컨텍스트에 안 들어가 뺀다. 컨텍스트 크기를 아직 모르는 모델이면 숨긴다. Claude Code의 자동 요약 시작 지점은 확인하지 못해 전체 대비 %만 보인다
  - 채팅 입력창은 스크롤바를 그리지 않는다: 기본 막대가 글자를 가리고, 막대 폭만큼 줄바꿈이 달라져 글자색을 그리는 뒤 층(`.chl`)과 어긋났다(사용자 피드백)
  - 채팅·터미널 스크롤바도 대시보드처럼 얇은 반투명 막대(트랙 없음)
  - pty·채팅 환경에서 `CLAUDECODE`·`CLAUDE_CODE_*`도 걷어 낸다. Claude Code 안에서 `npm start`하면 물려받아 하위 세션으로 돌고 대화 기록이 저장되지 않는다
- 움직임(사용자 피드백 "한 번에 딱 나온다"): 터미널 카드 켜기·끄기는 배치 방향에서 미끄러지며, 위치 바꾸기는 FLIP(이전 자리 → 새 자리)으로. 말풍선은 살짝 떠오르며 등장. `prefers-reduced-motion`이면 끈다
- 플로팅 카드는 네 변·네 모서리 어디서든 크기를 조절한다(사용자 피드백)
- 터미널 헤더 버튼은 글자 대신 아이콘, 마우스를 올리면 이름(`data-tip`, 사용자 피드백). 순서: 새 대화·대화 목록(채팅만) · 터미널|채팅 · 위치 · 대화 옮기기 · 숨기기. 카드가 640px 이하면 경로를 숨긴다(container query)
- 플로팅 카드는 배경색을 대시보드와 같게 두고, 테두리·헤더 띠·그림자로 떠 있는 창임을 구분한다(사용자 피드백)

## MVP 순서

1. Electron 창: 탭 + 대시보드(cashflow) + 하단 터미널, 목업 레이아웃 그대로
2. xterm.js + node-pty로 `zsh -l` 실행 → `claude` 실행 및 한글 입력 확인
3. 연 파일 변경 감지 → 자동 새로고침
4. ⌘J 토글·크기 조절·위치 전환, 탭별 터미널 세션 유지
5. ⌘K 팔레트, 루트 폴더 자동 탐색, 설정 저장·복원
6. 서버형(self-care) 연결: `.server.json` 읽기, 빈 상태·재확인
