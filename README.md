# Dashboard Shell

개인 HTML 대시보드들을 한 창에서 열고, 내장 터미널에서 Claude Code·Codex를 실행해 바로 고칠 수 있는 macOS 데스크톱 앱. **터미널 달린 전용 브라우저.**

- 대시보드는 수정 없이 지금 형태 그대로 연다 (`file://` HTML)
- 탭마다 대시보드와 터미널(`zsh -l`) 세션을 따로 유지한다. 터미널은 그 프로젝트 폴더에서 열린다
- 연 파일이 바뀌면 스크롤 위치를 유지한 채 자동으로 새로고침한다

## 요구 사항

- macOS
- Node.js (개발은 v25에서 확인)
- Xcode Command Line Tools (node-pty 네이티브 빌드용)
- 터미널에서 쓸 `claude` / `codex` CLI는 각자 설치·로그인

## 실행

```sh
npm install   # postinstall에서 node-pty를 Electron용으로 리빌드
npm start
```

node-pty 관련 오류가 나면 `npm run rebuild`.

### .app으로 설치

```sh
npm run install-app   # 빌드 → /Applications/Dashboard Shell.app (앱이 켜져 있으면 끄고 실행)
npm run dist          # 빌드만 (out/)
```

소스를 고친 뒤에는 다시 `npm run install-app`을 해야 `.app`에 반영된다.

## 시스템 등록

`⌘K`를 열면 루트 폴더 아래에서 `CLAUDE.md`나 `AGENTS.md`가 있는데 아직 등록하지 않은 폴더가 **등록 안 됨**으로 보인다. 고르면 열 HTML(또는 서버형·터미널만)을 한 번 고른다.

`⌘K`에서 `>`를 입력하면 명령: 루트 폴더 추가·제거, 현재 시스템 이름 바꾸기·열 파일 바꾸기·등록 해제, 설정 파일 위치 열기.

서버형은 앱이 서버를 띄우지 않는다. SwiftBar 등으로 켜면 자동으로 열리고, 꺼져 있으면 3초마다 다시 확인한다. 다른 탭을 보는 중에 서버가 켜지면 탭을 뒤에서 열고 알려 준다. 포트는 프로젝트의 `.server.json`에서 읽고, 고정 포트 서버는 설정 파일의 해당 항목에 `url`을 적는다.

설정은 `# JSM/My System/.dashboard-shell/settings.json`(OneDrive)에 저장된다. 창·터미널 크기 같은 화면 상태는 앱 내부에 저장된다.

## 화면 모드

상단 바 오른쪽에서 시스템 설정 따르기 · 라이트 · 다크를 고른다. 대시보드는 자체 테마 버튼 없이 `prefers-color-scheme`만 따르므로, 여기서 고른 모드가 대시보드에도 바로 적용된다(study-materials는 다크 모드 없음).

## 단축키

| 단축키 | 동작 |
|---|---|
| `⌘K` | 시스템 빠른 검색·열기 (`>` 입력 시 명령) |
| `⌘1`~`9` | 탭 전환 |
| `⌘W` | 탭 닫기 |
| `⌘J` | 터미널 토글 |
| `⌘\` | 터미널 위치: 아래 → 오른쪽 → 플로팅 |
| `⇧⌘Space` | 플로팅 터미널 켜고 끄기 (헤더를 끌어 옮기고, 오른쪽 아래 모서리로 크기 조절) |
| `⌘R` | 대시보드 새로고침 |
| `⌘+` `⌘-` `⌘0` | 확대·축소·원래대로 (터미널에 포커스가 있으면 글자 크기, 아니면 대시보드 배율) |
| `⌥⌘I` | 대시보드 개발자 도구 |
| `⇧⌥⌘I` | 앱 개발자 도구 |

## 구조

```
src/
  main.js        창·메뉴 단축키·pty·파일 감시 (메인 프로세스)
  preload.js     렌더러에 노출하는 최소 API
  settings.js    설정 파일 읽기·쓰기, 루트 폴더 탐색
  renderer/      탭·대시보드(<webview>)·터미널(xterm.js)·⌘K 팔레트
design/
  mockup.html    확정된 레이아웃 목업
scripts/
  package.js     .app 빌드·서명·설치
```

## 진행 상황

- [x] 탭 + 대시보드 + 터미널 (목업 레이아웃)
- [x] `zsh -l` 터미널, 한글 입력
- [x] 연 파일 변경 감지 → 자동 새로고침
- [x] 터미널 토글·크기·위치 전환, 창 크기·위치 복원
- [x] 루트 폴더 자동 탐색, 설정 저장·복원
- [x] 서버형 대시보드(`.server.json`·고정 URL) 연결

## 기술

Electron · xterm.js · node-pty · vanilla JS
