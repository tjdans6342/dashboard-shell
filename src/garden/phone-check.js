/* Garden 폰 점검 (style-guide.md '폰'). 393 × 749(폰 Garden에서 시스템 화면이 받는 크기)로 연 화면에서 돌린다. 화면을 바꾸지 않고 읽기만 한다.
     Playwright: await page.addScriptTag({ path: '.garden/phone-check.js' }); console.log(await page.evaluate(() => phoneCheck()));
     브라우저 개발자 도구: 이 파일 내용을 콘솔에 붙여 넣고 phoneCheck()
   찍은 그림만으로는 놓치는 것을 센다: 옆으로 밀리는 칸과 그 안에서 화면 밖에 있는 글(밀어야 보이는 금액·상태 등), 칸 밖으로 잘린 단추,
   한 줄 말줄임(…)으로 잘린 글, 12px 아래 글, 44px 아래 누르는 곳, 16px 아래 입력칸, 마우스를 올려야만 보이는 것,
   화면 아래에 붙었는데 잘리거나 홈 표시줄만큼 띄우지 않은 것.
   결과는 고칠 거리 목록(글). 탭·창마다 열어 다시 돌린다 */
function phoneCheck() {
  const W = innerWidth, out = [];
  const shown = (el) => { const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && +cs.opacity > 0.05; };
  const where = (el) => { const a = []; for (let x = el; x && x !== document.body && a.length < 3; x = x.parentElement) a.unshift(x.tagName.toLowerCase() + (x.id ? '#' + x.id : '') + (x.classList[0] ? '.' + x.classList[0] : '')); return a.join(' > '); };
  const short = (t, n = 18) => { t = (t || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
  const some = (arr, n = 4) => [...new Set(arr)].slice(0, n).join(' / ');
  const all = [...document.querySelectorAll('body *')].filter(shown);
  if (W > 430) out.push(`화면 폭이 ${W}px예요. 393px 폭으로 열고 다시 돌리세요`);

  const pw = document.documentElement.scrollWidth;
  if (pw > W + 1) out.push(`페이지 폭 ${pw}px가 화면(${W}px)보다 넓어요: iPhone이 페이지 전체를 줄여 모든 글자가 작아져요`);

  // 옆으로 밀리는 칸: '밀어도 되는 것'(훑어보는 줄·격자 표·탭 줄)인지, 핵심 값이 그 안에 숨어 있지 않은지 본다
  for (const el of all) {
    const cs = getComputedStyle(el);
    if (!/(auto|scroll)/.test(cs.overflowX) || el.scrollWidth <= el.clientWidth + 8 || el.clientHeight < 20) continue;
    const box = el.getBoundingClientRect();
    const hidden = [...el.querySelectorAll('*')].filter((x) => x.childElementCount === 0 && x.textContent.trim() && x.getBoundingClientRect().left >= box.right - 4).map((x) => short(x.textContent, 12));
    const big = [...el.querySelectorAll('svg, canvas')].some((x) => x.getBoundingClientRect().width > 150);
    const kind = el.querySelector('table') ? '표' : big ? '차트' : el.matches('nav, [role=tablist], [class*=tab]') || el.querySelector('[role=tab]') ? '탭 줄' : '칸';
    const pinned = el.querySelector('table') && [...el.querySelectorAll('td:first-child, th:first-child')].some((x) => getComputedStyle(x).position === 'sticky');
    out.push(`옆으로 밀리는 ${kind} ${where(el)}: 보이는 폭 ${el.clientWidth} / 전체 ${el.scrollWidth}px` +
      (hidden.length ? ` · 밀어야 보이는 글: ${some(hidden, 5)}` : '') + (kind === '표' && !pinned ? ' · 첫 칸이 고정되지 않았어요' : ''));
  }

  // 칸 밖으로 잘려 못 누르는 것: overflow hidden·clip이라 밀 수도 없다(2026-11-29 재생 속도 단추 마지막 칸)
  for (const el of all) {
    const cs = getComputedStyle(el);
    if (!/(hidden|clip)/.test(cs.overflowX) || el.scrollWidth <= el.clientWidth + 4) continue;
    const box = el.getBoundingClientRect();
    const lost = [...el.querySelectorAll('button, a[href], [role=button], [role=tab], input, select')].filter((x) => { const r = x.getBoundingClientRect(); return r.width > 0 && r.right > box.right + 2; });
    if (lost.length) out.push(`칸 밖으로 잘려 못 누르는 것 ${where(el)}: ${some(lost.map((x) => short(x.innerText || x.getAttribute('aria-label') || x.tagName, 10)))} (줄바꿈하거나 메뉴 하나로 모은다)`);
  }

  const cut = all.filter((el) => { const cs = getComputedStyle(el); return cs.textOverflow === 'ellipsis' && cs.whiteSpace === 'nowrap' && el.scrollWidth > el.clientWidth + 1; });
  if (cut.length) out.push(`한 줄 말줄임으로 잘린 글 ${cut.length}개: ${some(cut.map((el) => short(el.textContent)))} (폰은 두 줄까지, 그래도 길면 누르면 전체)`);

  let small = 0; const smallEx = [];
  const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n; (n = tw.nextNode());) {
    const p = n.parentElement, t = n.textContent.trim();
    if (!t || !p || !shown(p)) continue;
    const fs = parseFloat(getComputedStyle(p).fontSize);
    if (fs < 12) { small++; smallEx.push(`${fs}px "${short(t, 10)}"`); }
  }
  if (small) out.push(`12px 아래 글 ${small}곳: ${some(smallEx)}`);

  const taps = all.filter((el) => el.matches('button, [role=button], [role=tab], summary, select, input:not([type=hidden]):not([type=checkbox]):not([type=radio]), a.btn, nav a') && el.getBoundingClientRect().height < 43.5);
  if (taps.length) out.push(`44px 아래 누르는 곳 ${taps.length}개: ${some(taps.map((el) => `${Math.round(el.getBoundingClientRect().width)}×${Math.round(el.getBoundingClientRect().height)} "${short(el.innerText || el.getAttribute('aria-label') || el.title || el.tagName, 10)}"`))} (보이는 크기 기준: ::after 등으로 누르는 곳을 넓혔으면 넘어가도 된다)`);

  const inputs = all.filter((el) => el.matches('input:not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea, select') && parseFloat(getComputedStyle(el).fontSize) < 16);
  if (inputs.length) out.push(`16px 아래 입력칸 ${inputs.length}개: 누를 때마다 iPhone이 화면을 확대해요`);

  const hover = [];
  const walk = (rules, ok) => { for (const r of rules) {
    if (r.cssRules && r.media) walk(r.cssRules, ok || /hover:\s*hover|pointer:\s*fine/.test(r.media.mediaText));
    else if (!ok && r.selectorText && /:hover/.test(r.selectorText) && /(^|;)\s*(opacity|visibility|display)\s*:/.test(r.style.cssText)) hover.push(r.selectorText);
  } };
  for (const ss of document.styleSheets) { try { walk(ss.cssRules, false); } catch {} }
  if (hover.length) out.push(`마우스를 올리면 나타나는 것 ${hover.length}개(${some(hover.map((s) => short(s, 40)), 3)}): 폰에서는 누르면 보이거나 늘 보여야 해요`);

  // 화면 아래에 붙은 것(탭 막대·떠 있는 단추·토스트·아래에서 올라오는 창, 2026-12-26): 폰 Garden에서 화면은 홈 표시줄까지 닿으므로
  // env(safe-area-inset-bottom)만큼 띄워야 한다. 그 값은 맥 브라우저에서 0이라 그려 봐서는 모른다 → 그 요소나 안쪽에 걸린 CSS에 있는지 본다
  const H = innerHeight, safeSel = [];
  const walkSafe = (rules) => { for (const r of rules) { if (r.selectorText && /safe-area-inset-bottom/.test(r.style?.cssText || '')) safeSel.push(r.selectorText); if (r.cssRules?.length) walkSafe(r.cssRules); } }; // 규칙 안 규칙(@media·중첩)도
  for (const ss of document.styleSheets) { try { walkSafe(ss.cssRules); } catch {} }
  const safe = (el) => [el, ...el.querySelectorAll('*')].some((x) => /safe-area-inset-bottom/.test(x.getAttribute('style') || '') || safeSel.some((sel) => { try { return x.matches(sel); } catch { return false; } }));
  const pinned = all.filter((el) => {
    const cs = getComputedStyle(el), r = el.getBoundingClientRect();
    return (cs.position === 'fixed' || (cs.position === 'sticky' && cs.bottom !== 'auto')) && r.bottom >= H - 48 && r.height < H * 0.7;
  });
  const outer = pinned.filter((el) => !pinned.some((o) => o !== el && o.contains(el)));
  const off = outer.filter((el) => el.getBoundingClientRect().bottom > H + 1);
  if (off.length) out.push(`화면 아래로 잘린 것: ${some(off.map(where))} (화면 높이 ${H}px 안에 들어와야 해요)`);
  const noSafe = outer.filter((el) => !off.includes(el) && !safe(el));
  if (noSafe.length) out.push(`화면 아래에 붙었는데 홈 표시줄만큼 띄우지 않은 것: ${some(noSafe.map(where))} (bottom이나 padding-bottom에 env(safe-area-inset-bottom)을 더한다)`);

  return out.length ? out.join('\n') : '고칠 거리 없음';
}
