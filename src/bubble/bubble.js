// 말풍선: main이 보낸 내용을 그리고, 누르기·닫기·마우스 올림을 main에 알린다(bubble-preload.js)
const $ = (id) => document.getElementById(id);
const clock = (t) => { const x = Math.max(0, Math.floor((Date.now() - t) / 1000)); return x < 3600 ? `${Math.floor(x / 60)}:${String(x % 60).padStart(2, '0')}` : `${Math.floor(x / 3600)}시간+`; };
let tick = 0;
window.bubble.onShow((d) => {
  document.body.className = '';
  $('bb').className = 'bb ' + d.kind + (d.ax == null ? ' notail' : '');
  $('bb').style.setProperty('--ax', d.ax == null ? '0%' : d.ax + 'px'); // 꼬리 = 메뉴 막대 아이콘 가운데 (아이콘이 숨어 있으면 꼬리 없이 왼쪽 위에서)
  $('name').textContent = d.name;
  // 기다림은 기다린 시간이 1초마다 (독 섬과 같다)
  const draw = () => { $('s').textContent = d.kind === 'wait' ? `${d.text} · ${clock(d.since)}` : d.text; };
  draw();
  clearInterval(tick);
  if (d.kind === 'wait') tick = setInterval(draw, 1000);
  $('d').textContent = d.detail || '';
  $('d').hidden = !d.detail;
  requestAnimationFrame(() => requestAnimationFrame(() => { document.body.className = 'on'; }));
});
window.bubble.onHide(() => { document.body.className = 'off'; clearInterval(tick); });
$('bb').addEventListener('click', (e) => (e.target.closest('#x') ? window.bubble.close() : window.bubble.go()));
$('bb').addEventListener('mouseenter', () => window.bubble.hover(true));
$('bb').addEventListener('mouseleave', () => window.bubble.hover(false));
