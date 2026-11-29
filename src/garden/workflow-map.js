// 흐름 지도(워크플로 지도) 틀 — Garden 공통 부품. 처음엔 Notice Tracker가 만들었다(2026-11-27: 워크플로 전체를 탭에 넣지 않고,
// 확대·축소되는 캔버스에서 마인드맵처럼 보고, 칸을 누르면 설명이 뜨게). 2026-11-28 사용자 요청으로 Garden 공통으로 옮겼다.
// 2026-11-29 보기(lenses)·'계속 흐르기' 스위치를 더했다(사용자가 기획 중인 다른 지도에 붙여 써 보고 틀로 올리자고 한 것).
//
// 언제: 단계가 갈라지고 합쳐지는 흐름(수집 → 거르기 → 판정 → 분류 같은 파이프라인)을 한 장에 보일 때. 화면에 펼치지 않고,
//   그 화면의 카드에는 요약 한두 줄과 '지도 열기' 단추만 두고 지도는 따로 연다(style-guide '무엇을 펼칠지').
// 쓰는 법:
//   1. 이 파일과 workflow-map.css를 시스템의 public/lib/에 복사한다(외부 CDN·npm 없이 파일 그대로. .garden/에서 직접 불러오지 않는다)
//   2. 화면 파일 하나를 만든다(예시: .garden/workflow-map.html): <style>에 색 토큰(:root, 다크 포함. style-guide의 --bg·--surface·--ink 등)
//      + <link rel="stylesheet" href="lib/workflow-map.css"> + <script src="lib/workflow-map.js">
//   3. 그 화면에서 WorkflowMap.mount({ spec, load, sig, back, name, sub, flow })를 부른다
//      spec: 구역·칸·선(아래 WorkflowMap 주석의 형식). 칸의 글은 값이나 (data) => 값
//      load: async () => data  (그 시스템 API에서 받아 칸에 쓸 모양으로 바꾼다)
//      sig: (data) => 문자열  (바뀌었을 때만 다시 그리려고. 없으면 매번 그린다)
//      back: 돌아갈 주소, name·sub: 맨 위 줄 이름(값이나 (data) => 값), every: 다시 받는 간격(ms, 기본 10초)
//      flow: 선이 차례로 켜지는 움직임. 'once'(기본, 열 때 한 번) · 'loop'(계속) · 'off'. 값이나 (data) => 값.
//        'loop'는 실제로 도는 중일 때만(예: (d) => d.running ? 'loop' : 'once'). 계속 도는 효과는 그동안 CPU를 쓴다(style-guide '움직임')
//        보는 사람은 맨 위 줄 '계속 흐르기' 스위치로 계속 흐르게 할 수 있다(그 브라우저에 페이지마다 기억, 기본 꺼짐)
//      돌려주는 지도: zoom('in'|'out'|'reset'|'fit')·focus(칸 id)·lens(보기 id, ''면 전체 흐름)·reload()(바로 다시 받기)·replay()(흐름 한 번 더)
//   설명 창 안의 단추는 그 화면에서 document 클릭으로 받는다(예시의 '다시 확인' 단추)
//
// 움직임: 한 바퀴 6초 동안 칸·선이 col 차례로 켜졌다가 다 같이 꺼진다. Web Animations로 돌려 Garden이 안 볼 때 멈춘다.
// prefers-reduced-motion이면 끈다
// 폰(600px 아래): 캔버스 대신 구역 차례의 세로 목록(2026-11-30, style-guide '폰': 노드·선 그림은 세로 목록). 393px에서 캔버스는 오른쪽이 잘리고
//   '전체'로 담으면 글자가 안 읽혔다(Notice Tracker 점검). 칸마다 앞·다음 칸 이름을 적고, 누르면 같은 설명 창(아래에서 올라온다). 보기를 켜면 그 세부 단계가 맨 위
(function () {

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const val = (v, d) => (typeof v === 'function' ? v(d) : v ?? '');

// ════════════════════════════════════════════════════════════════
// 틀: WorkflowMap — 어느 시스템에나 그대로 쓴다. 데이터(spec)만 바꾼다
//   spec.grid    { x: 290, y: 100 }  (있으면 칸을 at: [열, 줄]로 놓는다: x = 40 + 열 × grid.x, y = 80 + 줄 × grid.y. 0.5 단위도 된다. 40·80은 구역 머리 자리)
//   spec.regions [{ id, x, y, w, h, title, sub }]        큰 묶음(파이프라인·단계). x·y·w·h를 비우면 region이 이 구역인 칸들을 감싸게 정한다
//   spec.nodes   [{ id, x, y | at, w, region, col, kind, title, sub, near, detail }]
//      kind: '' | 'out'(회색) | 'key'(진한 테두리) | 'ghost'(점선)
//      title·sub·near(가까이서만 보이는 HTML, .wm-near·.wm-chip)·detail({ title, sub, html })는 값이나 (data) => 값
//      col: 움직임 차례(0부터). 선도 col을 가진다. 같은 col은 같이 켜진다. 비우면 선을 따라 저절로(칸 = 깊이 × 2, 선 = 그 사이)
//      w 기본 220
//   spec.edges   [{ from, to, col, label, dash, side: 'right'(기본)|'down' }]  label은 갈림길에만(모든 선에 달지 않는다).
//      선은 앞(오른쪽)이나 아래로만 간다. 되돌아가는 선은 칸 위를 가로지르니 두지 않고, 설명 창에 글로 쓴다
//   spec.lenses  [{ id, title, sub, hl: [칸 id], steps: [{ title, sub, at, from, label, detail }] }]  보기(있으면 맨 위 줄 아래 칩 줄)
//      칩을 누르면 hl 칸만 진하게 남고(나머지는 흐리게), 그 과정의 세부 단계가 지도 아래 새 구역(이름 title·sub)에 번호를 달고 생긴다.
//      규칙·원칙을 과정으로 보일 때(검증 순서, 회상 간격처럼 순서·갈림이 있는 것). 순서 없는 기준 몇 개는 칸 설명 창의 목록으로 충분하다
//      steps: at = [열, 줄] 그 구역 안 자리(기본 [몇째, 0]) · from = 들어오는 앞 단계 번호들(0부터, 기본 바로 앞, []면 없음) ·
//        label = 들어오는 선 이름 · detail은 칸과 같다(비우면 sub를 설명 창에, 머리는 '보기 이름 · 2/5'). 움직임은 보기를 켜면 세부 단계에서만
// ════════════════════════════════════════════════════════════════
// 비운 값 채우기: 격자 자리, 움직임 차례(선을 따라 깊이), 칸 폭, 보기의 세부 단계 칸·선
function order(nodes, edges) {
  const depth = new Map(nodes.map((n) => [n.id, 0]));
  for (let i = 0; i < nodes.length; i++) { // 가장 긴 길(되돌아가는 선이 있어도 칸 수만큼만 돈다)
    let moved = false;
    for (const e of edges) if (depth.has(e.from) && depth.has(e.to) && depth.get(e.to) < depth.get(e.from) + 1) { depth.set(e.to, depth.get(e.from) + 1); moved = true; }
    if (!moved) break;
  }
  for (const n of nodes) n.col ??= depth.get(n.id) * 2;
  for (const e of edges) e.col ??= (depth.get(e.from) ?? 0) * 2 + 1;
}
function prepare(spec) {
  const g = spec.grid;
  for (const n of spec.nodes) {
    if (n.at && g) { n.x = 40 + n.at[0] * g.x; n.y = 80 + n.at[1] * g.y; }
    n.w ??= 220;
  }
  order(spec.nodes, spec.edges);
  spec.regions ??= [];
  spec.lenses ??= [];
  const lg = g || { x: 290, y: 100 };
  for (const L of spec.lenses) { // 세부 단계의 위(y)는 그릴 때 지도 맨 아래에 맞춘다(placeLens)
    const id = (i) => `${L.id}~${i}`, count = L.steps.length;
    L.region = { id: `~${L.id}`, title: L.title, sub: L.sub };
    L.nodes = L.steps.map((s, i) => {
      const at = s.at || [i, 0];
      return { id: id(i), step: i + 1, region: L.region.id, x: 40 + at[0] * lg.x, dy: at[1] * lg.y, w: s.w ?? 220, kind: s.kind, title: s.title, sub: s.sub, near: s.near,
        detail: (data) => { const d = val(s.detail, data) || {}; return { title: d.title, sub: d.sub || `${val(L.title, data)} · ${i + 1}/${count}`, html: d.html ?? `<p>${esc(val(s.sub, data))}</p>` }; } };
    });
    L.edges = L.steps.flatMap((s, i) => (s.from ?? (i ? [i - 1] : [])).map((f) => ({ from: id(f), to: id(i), label: s.label, dash: s.dash, side: s.side, step: true })));
    order(L.nodes, L.edges);
  }
  return spec;
}

function WorkflowMap({ canvas, world, stack, panel, zoomLabel, spec, flow = 'once' }) {
  prepare(spec);
  const narrow = matchMedia('(max-width: 600px)');
  document.body.classList.toggle('wm-narrow', narrow.matches);
  const st = { k: 1, x: 0, y: 0, data: null, sel: null, level: '', flow: '', t0: null, lens: null, enter: false, loop: false, rs: [] };
  // 지금 그리는 것: 원래 흐름 + 켠 보기의 구역·세부 단계
  const shown = () => {
    const L = st.lens;
    return L ? { L, regions: [...spec.regions, L.region], nodes: [...spec.nodes, ...L.nodes], edges: [...spec.edges, ...L.edges] }
      : { L, regions: spec.regions, nodes: spec.nodes, edges: spec.edges };
  };
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const KMIN = 0.12, KMAX = 2.4;
  const levelOf = (k) => (k < 0.42 ? 'far' : k < 0.95 ? 'mid' : 'near');

  // 그리기: 구역·칸은 HTML, 선은 SVG 한 장(칸 크기를 잰 뒤 그린다)
  function render(data) {
    st.data = data;
    if (narrow.matches) return renderStack(data);
    const { L, regions, nodes } = shown(), enter = st.enter;
    st.enter = false; st.rs = regions;
    canvas.toggleAttribute('data-lens', !!L);
    // 보기를 켜면: 관련 칸 = is-hl, 세부 단계 = is-step(켠 직전 한 번만 떠오른다 is-in)
    const lensCls = (n) => (!L ? '' : n.step ? ` is-step${enter ? ' is-in' : ''}` : L.hl?.includes(n.id) ? ' is-hl' : '');
    // 구역 이름은 칸 위 층에 따로 둔다(멀리서 크게 키울 때 칸 글자에 가리지 않게)
    world.innerHTML = regions.map((r) => `<section class="wm-region" style="left:${r.x || 0}px;top:${r.y || 0}px;width:${r.w || 0}px;height:${r.h || 0}px"></section>`).join('')
      + '<svg class="wm-edges" id="wmEdges"></svg>'
      + nodes.map((n) => {
        const sub = val(n.sub, data), near = val(n.near, data);
        return `<button type="button" class="wm-node ${esc(val(n.kind, data) || '')}${lensCls(n)}${st.sel === n.id ? ' is-on' : ''}" data-node="${esc(n.id)}" style="left:${n.x}px;top:${n.y ?? 0}px;width:${n.w}px">`
          + `<span class="wm-title">${n.step ? `<i class="wm-step">${n.step}</i>` : ''}${esc(val(n.title, data))}</span>${sub ? `<span class="wm-sub">${esc(sub)}</span>` : ''}${near || ''}<s class="wm-glow" data-col="${n.col ?? 0}"></s></button>`;
      }).join('')
      + regions.map((r) => `<div class="wm-region-h" style="left:${(r.x || 0) + 22}px;top:${(r.y || 0) + 16}px"><b>${esc(val(r.title, data))}</b><span>${esc(val(r.sub, data))}</span></div>`).join('');
    fitRegions(spec.regions);
    if (L) placeLens(L);
    edges();
    if (st.sel) openPanel(st.sel, true);
  }
  // 폰: 구역마다 칸을 차례(col → 위 → 왼쪽)로 세로로. 보기를 켜면 그 세부 단계 구역이 맨 위, 관련 칸은 포인트 색, 나머지는 흐리게
  function renderStack(data) {
    const { L, regions, nodes, edges: es } = shown(), enter = st.enter;
    st.enter = false;
    stack.toggleAttribute('data-lens', !!L);
    const title = (id) => val(nodes.find((x) => x.id === id)?.title, data) || id;
    const links = (n) => {
      const ins = es.filter((e) => e.to === n.id).map((e) => esc(title(e.from)));
      const outs = es.filter((e) => e.from === n.id).map((e) => esc(title(e.to)) + (e.label ? ` <em>(${esc(val(e.label, data))})</em>` : ''));
      return (ins.length ? `<span class="wm-s-link"><i>앞</i>${ins.join(', ')}</span>` : '') + (outs.length ? `<span class="wm-s-link"><i>다음</i>${outs.join(', ')}</span>` : '');
    };
    const cls = (n) => (!L ? '' : n.step ? ` is-step${enter ? ' is-in' : ''}` : L.hl?.includes(n.id) ? ' is-hl' : '');
    const card = (n) => {
      const sub = val(n.sub, data), near = val(n.near, data);
      return `<button type="button" class="wm-s-node ${esc(val(n.kind, data) || '')}${cls(n)}${st.sel === n.id ? ' is-on' : ''}" data-node="${esc(n.id)}">`
        + `<span class="wm-title">${n.step ? `<i class="wm-step">${n.step}</i>` : ''}${esc(val(n.title, data))}</span>${sub ? `<span class="wm-sub">${esc(sub)}</span>` : ''}${near || ''}${links(n)}</button>`;
    };
    const byOrder = (a, b) => (a.step ?? 0) - (b.step ?? 0) || (a.col ?? 0) - (b.col ?? 0) || (a.y ?? 0) - (b.y ?? 0) || (a.x ?? 0) - (b.x ?? 0);
    const groups = (L ? [L.region, ...spec.regions] : regions).map((r) => [r, nodes.filter((n) => n.region === r.id)]);
    const loose = nodes.filter((n) => !regions.some((r) => r.id === n.region));
    if (loose.length) groups.push([null, loose]);
    stack.innerHTML = groups.filter(([, ns]) => ns.length).map(([r, ns]) => `<section class="wm-s-region${L && r === L.region ? ' is-lens' : ''}">`
      + (r ? `<h2><b>${esc(val(r.title, data))}</b>${val(r.sub, data) ? `<span>${esc(val(r.sub, data))}</span>` : ''}</h2>` : '')
      + `<div class="wm-s-nodes">${ns.sort(byOrder).map(card).join('')}</div></section>`).join('');
    if (enter) stack.scrollTo({ top: 0 });
    if (st.sel) openPanel(st.sel, true);
  }
  // 보기의 세부 단계는 원래 흐름(구역·칸) 맨 아래에서 한 칸 띄워 놓고, 그 구역이 감싼다
  function placeLens(L) {
    let bottom = 0;
    for (const r of spec.regions) bottom = Math.max(bottom, (r.y || 0) + (r.h || 0));
    for (const n of spec.nodes) { const b = box(n.id); if (b) bottom = Math.max(bottom, b.y + b.h); }
    const y0 = bottom + 24 + 64; // 구역 사이 24 + 구역 머리 64
    for (const n of L.nodes) { n.y = y0 + n.dy; const el = nodeEl(n.id); if (el) el.style.top = `${n.y}px`; }
    fitRegions([L.region]);
  }
  // 구역 x·y·w·h를 비웠으면 그 구역 칸들을 감싼다(칸 높이는 그린 뒤에 안다). 나란히 놓인(위아래가 겹치는) 구역은 위아래를 맞춘다
  function fitRegions(list) {
    const autos = [];
    for (const r of list) {
      if (r.auto === undefined) r.auto = r.w == null || r.h == null;
      if (!r.auto) continue;
      const bs = shown().nodes.filter((n) => n.region === r.id).map((n) => box(n.id)).filter(Boolean);
      if (!bs.length) continue;
      const PAD = 36, HEAD = 64;
      r.x = Math.min(...bs.map((b) => b.x)) - PAD; r.y = Math.min(...bs.map((b) => b.y)) - HEAD;
      r.w = Math.max(...bs.map((b) => b.x + b.w)) - r.x + PAD; r.h = Math.max(...bs.map((b) => b.y + b.h)) - r.y + PAD;
      autos.push(r);
    }
    for (let moved = true; moved;) {
      moved = false;
      for (const a of autos) for (const b of autos) {
        if (a === b || a.y >= b.y + b.h || b.y >= a.y + a.h) continue;
        const top = Math.min(a.y, b.y), bottom = Math.max(a.y + a.h, b.y + b.h);
        for (const r of [a, b]) if (r.y !== top || r.y + r.h !== bottom) { r.h = bottom - top; r.y = top; moved = true; }
      }
    }
    const els = world.querySelectorAll('.wm-region'), heads = world.querySelectorAll('.wm-region-h');
    for (const r of autos) {
      const i = st.rs.indexOf(r);
      if (i < 0) continue;
      Object.assign(els[i].style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
      Object.assign(heads[i].style, { left: `${r.x + 22}px`, top: `${r.y + 16}px` });
    }
  }
  // 칸의 위치(world 좌표)는 offset으로 잰다. 확대 배율과 상관없다
  const nodeEl = (id) => world.querySelector(`[data-node="${CSS.escape(id)}"]`);
  function box(id) { const el = nodeEl(id); return el && { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight }; }
  function edges() {
    const svg = world.querySelector('#wmEdges'), { L, regions, nodes, edges: es } = shown();
    let W = 0, H = 0;
    for (const r of regions) { W = Math.max(W, r.x + r.w); H = Math.max(H, r.y + r.h); }
    for (const n of nodes) { const b = box(n.id); if (b) { W = Math.max(W, b.x + b.w + 36); H = Math.max(H, b.y + b.h + 36); } }
    svg.setAttribute('width', W); svg.setAttribute('height', H); svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    st.W = W; st.H = H;
    const parts = [];
    for (const e of es) {
      const a = box(e.from), b = box(e.to);
      if (!a || !b) continue;
      let d, hx, hy, ang;
      if (e.side === 'down') {
        const x1 = a.x + a.w / 2, y1 = a.y + a.h, x2 = b.x + b.w / 2, y2 = b.y - 7, dy = Math.max(24, (y2 - y1) / 2);
        d = `M${x1} ${y1} C${x1} ${y1 + dy} ${x2} ${y2 - dy} ${x2} ${y2}`; hx = x2; hy = y2; ang = 90;
      } else {
        const x1 = a.x + a.w, y1 = a.y + a.h / 2, x2 = b.x - 7, y2 = b.y + b.h / 2, dx = Math.max(28, (x2 - x1) / 2);
        d = `M${x1} ${y1} C${x1 + dx} ${y1} ${x2 - dx} ${y2} ${x2} ${y2}`; hx = x2; hy = y2; ang = 0;
      }
      // 선 하나 = 묶음 하나(바탕 선·흐르는 선·화살촉·이름). 보기를 켜면 세부 단계 선 = is-step, 관련 칸끼리 잇는 선 = is-hl
      const c = !L ? '' : e.step ? ' is-step' : L.hl?.includes(e.from) && L.hl.includes(e.to) ? ' is-hl' : '';
      parts.push(`<g class="wm-e${c}"><path class="wm-edge${e.dash ? ' dash' : ''}" d="${d}"/>`
        + (e.dash ? '' : `<path class="wm-lit" data-col="${e.col ?? 0}" d="${d}"/>`)
        + `<path class="wm-head" d="M0 -5 L7 0 L0 5 z" transform="translate(${hx} ${hy}) rotate(${ang})"/>`
        + (e.label ? `<text class="wm-elabel" data-label="${esc(e.label)}" data-d="${d}"></text>` : '') + '</g>');
    }
    svg.innerHTML = parts.join('');
    // 선 이름은 선 가운데 조금 위에
    for (const t of svg.querySelectorAll('.wm-elabel')) {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', t.dataset.d); svg.append(p);
      const m = p.getPointAtLength(p.getTotalLength() / 2); p.remove();
      t.setAttribute('x', m.x); t.setAttribute('y', m.y - 8); t.setAttribute('text-anchor', 'middle'); t.textContent = t.dataset.label;
    }
    animate();
  }
  // 움직임: 한 바퀴 6초, col 차례로 켜졌다가 끝에서 다 같이 꺼진다. Web Animations라 Garden이 안 볼 때 멈춘다.
  // once = 열 때 한 번, loop = 계속, off = 없음. 도는 중에 다시 그려도(데이터·확대 단계가 바뀌어 선을 새로 그림) 같은 박자에서 잇는다.
  // 보는 사람이 '계속 흐르기'를 켜면 loop. 보기를 켜면 세부 단계만 처음부터 돈다(원래 칸·선은 테두리·바탕 선만)
  const DUR = 6000;
  function animate(again) {
    const mode = st.loop ? 'loop' : val(flow, st.data) || 'once', now = document.timeline.currentTime || 0;
    const same = !again && st.flow === mode && st.t0 != null;
    world.querySelectorAll('[data-col]').forEach((el) => el.getAnimations().forEach((a) => a.cancel()));
    if (!same) st.t0 = now;
    st.flow = mode;
    const at = now - st.t0;
    if (still.matches || mode === 'off' || (mode === 'once' && at >= DUR)) return;   // 한 번 다 돈 뒤에는 그대로(선만)
    const iterations = mode === 'loop' ? Infinity : 1;
    const els = [...world.querySelectorAll(st.lens ? '.is-step [data-col]' : '[data-col]')];
    const max = Math.max(1, ...els.map((el) => Number(el.dataset.col)));
    const START = 0.04, STEP = 0.62 / max, ON = Math.max(0.04, STEP * 1.15), HOLD = 0.76, OFF = 0.88;
    for (const el of els) {
      const s = START + Number(el.dataset.col) * STEP, e = Math.min(HOLD - 0.01, s + ON);
      let a;
      if (el.classList.contains('wm-lit')) {
        const len = el.getTotalLength();
        el.style.strokeDasharray = `${len}`;
        a = el.animate([{ offset: 0, strokeDashoffset: len, opacity: 1 }, { offset: s, strokeDashoffset: len, opacity: 1, easing: 'cubic-bezier(.4, 0, .2, 1)' }, { offset: e, strokeDashoffset: 0, opacity: 1 },
          { offset: HOLD, strokeDashoffset: 0, opacity: 1, easing: 'ease-in' }, { offset: OFF, strokeDashoffset: 0, opacity: 0 }, { offset: 1, strokeDashoffset: 0, opacity: 0 }], { duration: DUR, iterations });
      } else {
        a = el.animate([{ offset: 0, opacity: 0 }, { offset: s, opacity: 0, easing: 'ease-out' }, { offset: e, opacity: 1 }, { offset: HOLD, opacity: 1, easing: 'ease-in' }, { offset: OFF, opacity: 0 }, { offset: 1, opacity: 0 }], { duration: DUR, iterations });
      }
      if (at > 0) a.currentTime = at;
    }
  }

  // ── 확대·이동
  function apply() {
    world.style.transform = `translate(${st.x}px, ${st.y}px) scale(${st.k})`;
    world.style.setProperty('--k', st.k);
    const g = 22 * st.k; // 바탕 점 무늬도 같이
    canvas.style.backgroundSize = `${g}px ${g}px`;
    canvas.style.backgroundPosition = `${st.x}px ${st.y}px`;
    zoomLabel.textContent = `${Math.round(st.k * 100)}%`;
    const lv = levelOf(st.k);
    if (lv !== st.level) { st.level = lv; canvas.dataset.z = lv; if (st.data) edges(); } // 보이는 글이 바뀌면 칸 높이가 바뀌어 선을 다시
  }
  function zoomAt(k2, cx, cy) {
    k2 = Math.min(KMAX, Math.max(KMIN, k2));
    st.x = cx - (cx - st.x) * (k2 / st.k); st.y = cy - (cy - st.y) * (k2 / st.k); st.k = k2;
    apply();
  }
  function glide(fn) { // 단추·두 번 누르기로 옮길 때만 부드럽게
    if (!still.matches) { world.classList.add('is-glide'); clearTimeout(glide.t); glide.t = setTimeout(() => world.classList.remove('is-glide'), 340); }
    fn(); apply();
  }
  const center = () => { const r = canvas.getBoundingClientRect(); return [r.width / 2, r.height / 2]; };
  function fit(all) { // all: 전체가 다 들어오게. 아니면 읽을 수 있는 크기(최소 55%)로 시작 부분을 보인다
    const r = canvas.getBoundingClientRect(), pad = 28;
    const k = Math.min((r.width - pad * 2) / st.W, (r.height - pad * 2) / st.H);
    st.k = all ? Math.max(KMIN, Math.min(1.1, k)) : Math.max(0.55, Math.min(1, k));
    st.x = st.W * st.k < r.width ? (r.width - st.W * st.k) / 2 : pad;
    st.y = st.H * st.k < r.height ? (r.height - st.H * st.k) / 2 : pad;
  }
  function focus(id) { // 칸을 화면 가운데로(가까이). 폰 목록이면 그 칸이 보이게 스크롤
    if (narrow.matches) { stack.querySelector(`[data-node="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'center', behavior: still.matches ? 'auto' : 'smooth' }); return; }
    const b = box(id); if (!b) return;
    const r = canvas.getBoundingClientRect(), k = Math.max(st.k, 1.05);
    const panelW = panel.classList.contains('is-open') && r.width > 600 ? 400 : 0;
    glide(() => { st.k = k; st.x = (r.width - panelW) / 2 - (b.x + b.w / 2) * k; st.y = r.height / 2 - (b.y + b.h / 2) * k; });
  }

  // 끌기(손가락 하나)·핀치(손가락 둘). 조금이라도 끌었으면 칸 누르기로 보지 않는다
  const pts = new Map();
  let drag = null, pinch = null;
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    canvas.setPointerCapture(e.pointerId);
    if (pts.size === 1) drag = { x: e.clientX, y: e.clientY, sx: st.x, sy: st.y, moved: false, node: e.target.closest('.wm-node')?.dataset.node };
    if (pts.size === 2) {
      const [p, q] = [...pts.values()], r = canvas.getBoundingClientRect();
      pinch = { d: Math.hypot(p.x - q.x, p.y - q.y), k: st.k, cx: (p.x + q.x) / 2 - r.left, cy: (p.y + q.y) / 2 - r.top, sx: st.x, sy: st.y };
      if (drag) drag.moved = true;
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pts.size >= 2) {
      const [p, q] = [...pts.values()], r = canvas.getBoundingClientRect();
      const k2 = Math.min(KMAX, Math.max(KMIN, pinch.k * Math.hypot(p.x - q.x, p.y - q.y) / pinch.d));
      const mx = (p.x + q.x) / 2 - r.left, my = (p.y + q.y) / 2 - r.top;
      st.x = mx - (pinch.cx - pinch.sx) * (k2 / pinch.k); st.y = my - (pinch.cy - pinch.sy) * (k2 / pinch.k); st.k = k2;
      apply(); return;
    }
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 5) return;
    drag.moved = true; canvas.classList.add('is-drag');
    st.x = drag.sx + dx; st.y = drag.sy + dy; apply();
  });
  const up = (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    if (pts.size < 2) pinch = null;
    if (pts.size === 0) {
      canvas.classList.remove('is-drag');
      if (drag && !drag.moved && e.type === 'pointerup') { if (drag.node) openPanel(drag.node); else closePanel(); }
      drag = null;
    }
  };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  // 트랙패드: 두 손가락 = 이동, 핀치(크롬은 ctrl+휠) = 확대. 마우스 휠은 ⌘·ctrl과 같이 누르면 확대
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey) zoomAt(st.k * Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0085)), e.clientX - r.left, e.clientY - r.top);
    else { st.x -= e.deltaX; st.y -= e.deltaY; apply(); }
  }, { passive: false });
  // Safari·Garden(WebKit)의 트랙패드 핀치는 gesture 이벤트로 온다
  let g0 = null;
  canvas.addEventListener('gesturestart', (e) => { e.preventDefault(); const r = canvas.getBoundingClientRect(); g0 = { k: st.k, x: e.clientX - r.left, y: e.clientY - r.top }; });
  canvas.addEventListener('gesturechange', (e) => { e.preventDefault(); if (g0) zoomAt(g0.k * e.scale, g0.x, g0.y); });
  canvas.addEventListener('gestureend', (e) => { e.preventDefault(); g0 = null; });
  canvas.addEventListener('dblclick', (e) => { const n = e.target.closest('.wm-node'); if (n) focus(n.dataset.node); else { const r = canvas.getBoundingClientRect(); glide(() => zoomAt(st.k * 1.6, e.clientX - r.left, e.clientY - r.top)); } });
  document.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea')) return;
    if (e.key === 'Escape') closePanel();
    else if (e.key === '+' || e.key === '=') zoom('in');
    else if (e.key === '-') zoom('out');
    else if (e.key === '0') zoom('fit');
  });
  function zoom(how) {
    if (narrow.matches) return; // 폰 목록에는 확대가 없다
    const [cx, cy] = center();
    if (how === 'in') glide(() => zoomAt(st.k * 1.3, cx, cy));
    else if (how === 'out') glide(() => zoomAt(st.k / 1.3, cx, cy));
    else if (how === 'reset') glide(() => zoomAt(1, cx, cy));
    else glide(() => fit(true));
  }

  // ── 설명 창
  const pT = panel.querySelector('#wmPanelT'), pS = panel.querySelector('#wmPanelS'), pB = panel.querySelector('#wmPanelB');
  function openPanel(id, keep) {
    const n = shown().nodes.find((x) => x.id === id);
    if (!n) return;
    const d = val(n.detail, st.data) || {};
    st.sel = id;
    document.querySelectorAll('.wm-node, .wm-s-node').forEach((el) => el.classList.toggle('is-on', el.dataset.node === id));
    pT.textContent = d.title || val(n.title, st.data); pS.textContent = d.sub || '';
    const top = keep ? pB.scrollTop : 0;
    const opened = keep ? [...pB.querySelectorAll('details')].map((x) => x.open) : []; // 다시 그려도 편 목록은 그대로
    pB.innerHTML = d.html || '';
    pB.querySelectorAll('details').forEach((x, i) => { if (opened[i]) x.open = true; });
    pB.scrollTop = top;
    panel.classList.add('is-open'); panel.inert = false;
  }
  function closePanel() {
    st.sel = null; panel.classList.remove('is-open'); panel.inert = true;
    document.querySelectorAll('.wm-node.is-on, .wm-s-node.is-on').forEach((el) => el.classList.remove('is-on'));
  }
  panel.querySelector('#wmClose').addEventListener('click', closePanel);
  world.addEventListener('click', (e) => { if (e.detail === 0) { const n = e.target.closest('.wm-node'); if (n) openPanel(n.dataset.node); } }); // 키보드(Enter·Space)로 누를 때
  stack.addEventListener('click', (e) => { const n = e.target.closest('.wm-s-node'); if (n && !e.target.closest('a')) openPanel(n.dataset.node); });
  // 폭이 바뀌어 폰 ↔ 맥 모양이 바뀌면(창 크기·폰 돌리기) 그 모양으로 다시 그린다
  narrow.addEventListener('change', () => {
    document.body.classList.toggle('wm-narrow', narrow.matches);
    if (!st.data) return;
    if (narrow.matches) { world.innerHTML = ''; renderStack(st.data); }
    else { stack.innerHTML = ''; render(st.data); fit(false); st.level = ''; apply(); }
  });

  // 보기 바꾸기: 설명 창을 닫고(다른 보기의 칸 설명이 남지 않게) 세부 단계를 그린 뒤 그 흐름을 처음부터.
  // 맥은 전체가 들어오게, 폰은 목록 맨 위에 그 세부 단계(renderStack)
  function lens(id) {
    const L = spec.lenses.find((x) => x.id === id) || null;
    if (L === st.lens) return;
    st.lens = L; st.enter = !!L; st.t0 = null;
    closePanel();
    if (!st.data) return;
    render(st.data);
    if (!narrow.matches) zoom('fit');
  }
  // 계속 흐르기: 켜면 처음부터 계속, 끄면 그 자리에서 멈춘다(열 때 한 번 도는 것도 다시 돌지 않는다)
  function loop(on) {
    st.loop = !!on;
    if (!st.data) return; // 아직 안 그렸으면 처음 그릴 때 정한다(꺼 둔 채 열어도 한 번은 돈다)
    if (on) st.t0 = null;
    else { st.flow = val(flow, st.data) || 'once'; st.t0 = (document.timeline.currentTime || 0) - DUR; }
    animate();
  }

  return {
    first(data) { render(data); if (!narrow.matches) { fit(false); st.level = ''; apply(); } },
    update(data) { render(data); },
    zoom, focus, lens, loop,
    replay() { animate(true); },
  };
}


// 화면 틀(맨 위 줄·캔버스·설명 창)을 만들고 데이터를 받아 그린다. 보는 동안 every마다 다시 받아, 바뀌었을 때만 다시 그린다
function mount({ spec, load, sig, back = '/', name = '워크플로 지도', sub = '', every = 10000, flow = 'once', hint = '끌어서 이동 · 핀치나 ⌘ 휠로 확대 · 칸을 누르면 설명' }) {
  const lenses = spec.lenses || [];
  document.body.insertAdjacentHTML('afterbegin', `<header class="wm-bar">
  <a class="wm-back" href="${esc(back)}" aria-label="돌아가기">←</a>
  <div class="wm-name"><b class="wm-name-t">${esc(typeof name === 'function' ? '워크플로 지도' : name)}</b><span class="wm-name-s">불러오는 중…</span></div>
  <div class="wm-tools">
    <span class="wm-hint">${esc(hint)}</span>
    <button type="button" class="wm-tool wm-flow" role="switch" aria-checked="false" aria-label="계속 흐르기"><span>계속 흐르기</span><i></i></button>
    <button type="button" class="wm-tool" data-zoom="out" aria-label="축소">−</button>
    <button type="button" class="wm-tool wm-zoom" data-zoom="reset" aria-label="100%로">100%</button>
    <button type="button" class="wm-tool" data-zoom="in" aria-label="확대">+</button>
    <button type="button" class="wm-tool" data-zoom="fit" aria-label="전체 보기">전체</button>
  </div>
</header>
${lenses.length ? `<nav class="wm-lenses" aria-label="보기"><span class="wm-lenses-t">보기</span><button type="button" data-lens="" aria-pressed="true">전체 흐름</button>${lenses.map((L) => `<button type="button" data-lens="${esc(L.id)}" aria-pressed="false">${esc(L.title)}</button>`).join('')}</nav>` : ''}
<main class="wm-canvas" aria-label="워크플로 지도"><div class="wm-world"></div></main>
<main class="wm-stack" aria-label="워크플로 지도 목록"></main>
<aside class="wm-panel" aria-live="polite" inert>
  <div class="wm-panel-h"><div><b id="wmPanelT"></b><span id="wmPanelS"></span></div><button type="button" class="wm-close" id="wmClose" aria-label="닫기">✕</button></div>
  <div class="wm-panel-body" id="wmPanelB"></div>
</aside>`);
  const $ = (s) => document.querySelector(s);
  const map = WorkflowMap({ canvas: $('.wm-canvas'), world: $('.wm-world'), stack: $('.wm-stack'), panel: $('.wm-panel'), zoomLabel: $('.wm-zoom'), spec, flow });
  document.querySelectorAll('[data-zoom]').forEach((b) => b.addEventListener('click', () => map.zoom(b.dataset.zoom)));
  document.body.classList.toggle('wm-has-lenses', lenses.length > 0);
  $('.wm-lenses')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-lens]'); if (!b) return;
    map.lens(b.dataset.lens);
    document.querySelectorAll('.wm-lenses [data-lens]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  });
  // 계속 흐르기: 고른 것은 이 브라우저에 페이지마다 기억한다(기본 꺼짐: 계속 도는 효과는 보는 사람이 고를 때만)
  const FLOW_KEY = `wm-flow:${location.pathname}`, sw = $('.wm-flow');
  const setLoop = (on) => { sw.setAttribute('aria-checked', String(on)); map.loop(on); };
  let looping = false;
  try { looping = localStorage.getItem(FLOW_KEY) === '1'; } catch {}
  setLoop(looping);
  sw.addEventListener('click', () => {
    const on = sw.getAttribute('aria-checked') !== 'true';
    setLoop(on);
    try { localStorage.setItem(FLOW_KEY, on ? '1' : '0'); } catch {}
  });
  let last = null, first = true;
  async function tick() {
    try {
      const data = await load();
      const s = sig ? sig(data) : null;
      if (!first && s !== null && s === last) return;
      last = s;
      $('.wm-name-t').textContent = val(name, data);
      $('.wm-name-s').textContent = val(sub, data);
      document.title = [val(name, data), val(sub, data)].filter(Boolean).join(' · ');
      first ? map.first(data) : map.update(data);
      first = false;
    } catch (x) {
      if (first) { $('.wm-name-s').textContent = ''; document.body.insertAdjacentHTML('beforeend', `<p class="wm-err">불러오지 못했어요 (${esc(x.message)})</p>`); }
    }
  }
  tick();
  setInterval(() => { if (!document.hidden && !first) tick(); }, every);
  map.reload = tick; // 화면에서 무엇을 바꾼 뒤 10초를 기다리지 않고 바로 다시 받을 때
  return map;
}
window.WorkflowMap = { mount, esc, val };
})();
