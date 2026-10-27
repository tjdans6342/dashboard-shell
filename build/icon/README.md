# Garden 앱 아이콘

타일 네 칸 = 내 시스템들, 그중 한 칸에서 새싹이 자란다(지금 가꾸는 중). 2026-10-27 `logo-design` 스킬로 만들고 사용자가 골랐다.

| 파일 | 용도 |
|---|---|
| `garden-mark.svg` | 마크 원본 (256 격자) |
| `garden-mark-small.svg` | 16·32px용. 새싹 줄기·잎을 굵게 |
| `icon.svg` / `icon-small.svg` | macOS 아이콘 원본: 1024 캔버스, 824 둥근 사각형(가장자리 100, 반지름 185), 마크는 가운데보다 살짝 위 |
| `icon.icns` | 패키징에 쓰는 아이콘 (`scripts/package.js`의 `icon`) |
| `icon-1024.png` | `npm start` 때 Dock 아이콘 |

색: 바탕 `#f8f7f3 → #e6e4de`, 타일 `#2b2b28`, 새싹 `#3f8a52`

다시 만들 때: `icon.svg`(64px 이상)와 `icon-small.svg`(16·32px)를 크기별 PNG로 렌더해 `Garden.iconset`에 넣고 `iconutil -c icns Garden.iconset -o icon.icns`.
렌더는 logo-design 스킬의 `scripts/render_png.py --size N`(Chrome)으로 했다.
