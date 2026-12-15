// 마크다운·JSON 문서 페이지(맥 미리보기 창 main.js loadMd와 폰의 파일 보기 door.js가 함께 쓴다).
// marked + highlight.js(채팅 답과 같은 라이브러리). 오른쪽 위 버튼 = 원본 ↔ 문서
const htmlEsc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
// JSON(2026-11-10 사용자 요청: 기본 앱인 브라우저로 나갔다): 마크다운처럼 그려서 연다. 한 줄로 저장된 파일도 읽히게 들여쓰고 색칠한다
const JSON_EXT = /\.json$/i;
const JSON_COLOR_MAX = 300000; // 이보다 크면 색칠은 뺀다 (main을 오래 막지 않게)
function mdBody(file, src) {
  if (!JSON_EXT.test(file)) return mdRender(src);
  let text = src.replace(/^\uFEFF/, '');
  try { text = JSON.stringify(JSON.parse(text), null, 2); } catch {} // 깨진 JSON은 글자 그대로 보여 준다
  let html = htmlEsc(text);
  if (text.length <= JSON_COLOR_MAX) {
    try { html = require('@highlightjs/cdn-assets/highlight.min.js').highlight(text, { language: 'json' }).value; } catch {}
  }
  return `<pre><code class="hljs">${html}</code></pre>`;
}
let mdLib = null;
function mdRender(src) {
  if (!mdLib) {
    const { Marked } = require('marked');
    const hljs = require('@highlightjs/cdn-assets/highlight.min.js');
    const slug = (t) => t.toLowerCase().replace(/<[^>]+>/g, '').replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s+/g, '-');
    const m = new Marked({ gfm: true });
    m.use({
      renderer: {
        heading({ tokens, depth, text }) { return `<h${depth} id="${htmlEsc(slug(text))}">${this.parser.parseInline(tokens)}</h${depth}>\n`; },
        code({ text, lang }) {
          const l = (lang || '').split(/\s/)[0];
          let html = htmlEsc(text);
          try { if (l && hljs.getLanguage(l)) html = hljs.highlight(text, { language: l }).value; } catch {}
          return `<pre><code class="hljs">${html}</code></pre>\n`;
        },
      },
    });
    mdLib = (s) => m.parse(s);
  }
  return mdLib(src.replace(/^﻿/, ''));
}
const mdCss = (font) => `${font ? `@font-face{font-family:D2Coding;src:url("${font}")}\n` : ''}:root{color-scheme:light dark;--fg:#1f2328;--mute:#656d76;--line:#d9dde3;--soft:#f3f4f6;--zebra:#f8f9fa;--link:#0b63ce;--code:#eff1f3;--mark:#fff3b0;
--c-com:#8a8a85;--c-key:#b0306b;--c-str:#2c7d3f;--c-num:#b35c00;--c-tit:#2f5fbf;--c-att:#6b4fbb;--c-met:#8a6d1f}
@media (prefers-color-scheme:dark){:root{--fg:#e3e3e0;--mute:#9a9a95;--line:#3a3a3e;--soft:#26262a;--zebra:#232327;--link:#7fb0ff;--code:#2a2a2f;--mark:#5a4a12;
--c-com:#7e7e78;--c-key:#f08bb4;--c-str:#8fd19e;--c-num:#f2b36b;--c-tit:#8db7ff;--c-att:#c3a6ff;--c-met:#d9bf6a}}
html{background:Canvas}
body{margin:0;color:var(--fg);font:15.5px/1.75 -apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo",sans-serif;-webkit-font-smoothing:antialiased;word-break:keep-all;overflow-wrap:anywhere}
main{max-width:880px;margin:0 auto;padding:40px 44px 96px}
h1,h2,h3,h4,h5,h6{line-height:1.35;margin:1.9em 0 .6em;font-weight:700;letter-spacing:-.01em}
h1{font-size:1.85em;margin-top:.2em;padding-bottom:.35em;border-bottom:1px solid var(--line)}
h2{font-size:1.4em;padding-bottom:.3em;border-bottom:1px solid var(--line)}
h3{font-size:1.15em}h4,h5,h6{font-size:1em}
p,ul,ol,blockquote,table,pre{margin:0 0 1.05em}
ul,ol{padding-left:1.6em}li{margin:.25em 0}li>ul,li>ol{margin:.25em 0 0}
li:has(>input[type=checkbox]){list-style:none;margin-left:-1.3em}input[type=checkbox]{margin:0 .45em 0 0;vertical-align:-1px}
a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}
strong{font-weight:700}mark{background:var(--mark);color:inherit}
hr{border:0;border-top:1px solid var(--line);margin:2em 0}
blockquote{margin-left:0;padding:.1em 1em;border-left:3px solid var(--line);color:var(--mute)}
code{font-family:D2Coding,ui-monospace,Menlo,monospace;font-size:.9em;background:var(--code);padding:.12em .38em;border-radius:5px}
pre{background:var(--soft);border-radius:10px;padding:14px 16px;overflow:auto;line-height:1.55}
pre code{background:none;padding:0;font-size:.88em}
table{border-collapse:collapse;display:block;width:max-content;max-width:100%;overflow:auto;font-size:.94em;line-height:1.6}
th,td{border:1px solid var(--line);padding:7px 12px;vertical-align:top;text-align:left}
th{background:var(--soft);font-weight:650;white-space:nowrap}
tbody tr:nth-child(even){background:var(--zebra)}
img{max-width:100%;border-radius:6px}
::-webkit-scrollbar{width:10px;height:10px}::-webkit-scrollbar-track{background:transparent}
::-webkit-scrollbar-thumb{background:rgba(128,128,128,.35);border-radius:10px;border:3px solid transparent;background-clip:content-box}
.hljs-comment,.hljs-quote{color:var(--c-com);font-style:italic}
.hljs-keyword,.hljs-selector-tag,.hljs-literal,.hljs-type,.hljs-built_in{color:var(--c-key)}
.hljs-string,.hljs-regexp,.hljs-addition,.hljs-attribute,.hljs-template-tag{color:var(--c-str)}
.hljs-number,.hljs-symbol,.hljs-bullet{color:var(--c-num)}
.hljs-title,.hljs-section{color:var(--c-tit)}
.hljs-attr,.hljs-property,.hljs-variable,.hljs-params,.hljs-name,.hljs-selector-class,.hljs-selector-id{color:var(--c-att)}
.hljs-meta,.hljs-doctag{color:var(--c-met)}
#raw{display:none;margin:0;padding:40px 44px 96px;background:none;border-radius:0;overflow:visible;font:13.5px/1.65 D2Coding,ui-monospace,Menlo,monospace;white-space:pre-wrap;word-break:break-all;tab-size:4}
body.raw main{display:none}body.raw #raw{display:block}
body.json main{max-width:none;padding:32px 40px 80px}body.json main pre{margin:0;padding:0;background:none;border-radius:0;overflow:visible;white-space:pre-wrap;word-break:break-all;font-size:15px}
#mode{position:fixed;top:12px;right:18px;z-index:9;height:28px;padding:0 12px;border:1px solid var(--line);border-radius:14px;
background:color-mix(in srgb,Canvas 85%,transparent);backdrop-filter:blur(8px);color:var(--mute);font:12.5px -apple-system,"Apple SD Gothic Neo",sans-serif;cursor:pointer;opacity:.75}
#mode:hover{opacity:1;color:var(--fg)}
@media (max-width:600px){main,#raw{padding:22px 18px 72px}body.json main{padding:18px 14px 64px}#mode{top:10px;right:12px}}`;
// 같은 문서 안 #링크: 기준 주소가 파일 폴더라 그냥 두면 폴더로 이동해 버린다.
// 오른쪽 위 버튼 = 원본(글자 그대로) ↔ 문서 (사용자 요청). 바꿀 때 문서 높이 비율로 스크롤을 맞춘다
const MD_JS = `const mode = document.getElementById('mode');
mode.onclick = () => {
  const h = document.documentElement, r = h.scrollTop / Math.max(1, h.scrollHeight - h.clientHeight);
  const raw = document.body.classList.toggle('raw');
  mode.textContent = raw ? mode.dataset.doc : '원본 보기';
  h.scrollTop = r * (h.scrollHeight - h.clientHeight);
};
addEventListener('click', (e) => {
  const a = e.target.closest('a[href^="#"]');
  if (!a) return;
  e.preventDefault();
  document.getElementById(decodeURIComponent(a.getAttribute('href').slice(1)))?.scrollIntoView({ behavior: 'smooth' });
});`;

const MD_LIMIT = (file) => (JSON_EXT.test(file) ? 10000000 : 1500000); // 넘으면 글자 그대로

// 한 페이지: meta = 맥이 다 읽힌 뒤 어느 파일인지 읽는 표시(뒤로·앞으로에도 맞게), font = D2Coding 주소(없으면 시스템 고정폭)
function mdDoc({ file, body, raw, font = '', meta = false }) {
  const path = require('path');
  const json = JSON_EXT.test(file);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${meta ? `<meta name="garden-md" content="${htmlEsc(file)}">` : ''}<title>${htmlEsc(path.basename(file))}</title>
<style>${mdCss(font)}</style></head><body${json ? ' class="json"' : ''}><button id="mode" title="원본 ↔ ${json ? '정리' : '문서'}" data-doc="${json ? '정리해서 보기' : '문서로 보기'}">원본 보기</button><main>${body}</main><pre id="raw">${raw}</pre><script>${MD_JS}</script></body></html>`;
}

module.exports = { htmlEsc, mdBody, mdDoc, MD_LIMIT, JSON_EXT };
