# Garden 앱 아이콘

타일 네 칸 = 내 시스템들, 그중 한 칸에서 새싹이 자란다(지금 가꾸는 중). 2026-10-27 `logo-design` 스킬로 만들고 사용자가 골랐다.

| 파일 | 용도 |
|---|---|
| `garden-mark.svg` | 마크 원본 (256 격자) |
| `garden-mark-small.svg` | 16·32px용. 새싹 줄기·잎을 굵게 |
| `tray.svg` · `tray-wait.svg` | 메뉴 막대 아이콘(템플릿: 검정 + 투명). 기다림은 오른쪽 위 타일이 동그라미. `src/icons/tray*Template(@2x).png`(18·36px)로 렌더 |
| `icon.svg` / `icon-small.svg` | macOS 아이콘 원본 **(라이트, 기본 = `.icns`)**: 1024 캔버스, 824 둥근 사각형(가장자리 100, 반지름 185), 마크는 가운데보다 살짝 위 |
| `icon-dark.svg` / `icon-small-dark.svg` | 다크 버전 |
| `../../src/icons/dock-light.png` · `dock-dark.png` | 앱이 켜져 있는 동안 화면 모드에 맞춰 `app.dock.setIcon`으로 바꾸는 Dock 아이콘 (1024) |
| `icon.icns` | 패키징에 쓰는 아이콘 (`scripts/package.js`의 `icon`) |
| `icon-1024.png` | README에 쓰는 미리보기 |

색 (라이트, 기본): 바탕 `#f8f7f3 → #e6e4de`, 타일 `#2b2b28`, 새싹 `#3f8a52`
색 (다크): 바탕 `#34343a → #1e1e22`, 타일 `#ecebe5`, 새싹 `#7fcb8f`

켜져 있는 동안 Dock 아이콘은 Garden의 화면 모드를 따른다("시스템"이면 macOS를 따름). 꺼져 있을 때는 `.icns`(라이트)

`.icns`는 macOS 라이트·다크에 따라 바뀌지 않는다. 바뀌게 하려면 Icon Composer(Xcode)로 `.icon`을 만들어야 한다

다시 만들 때: `icon.svg`(64px 이상)와 `icon-small.svg`(16·32px)를 크기별 PNG로 렌더해 `Garden.iconset`에 넣고 `iconutil -c icns Garden.iconset -o icon.icns`.
렌더는 logo-design 스킬의 `scripts/render_png.py --size N`(Chrome)으로 했다.
