// 아이폰 연결의 바깥쪽: Tailscale 상태 읽기, Serve 설정 넣고 빼기, PC 접속 동안만 Funnel(맥 주인 확인은 Garden Gate가 직접 한다).
// 문(door.js)은 맥 안의 일만 하고, 이 파일이 Tailscale·macOS와 이야기한다. 설계는 docs/remote-access.md
'use strict';
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

// Tailscale 명령은 PATH에 없다(Standalone판). 앱 안의 실행 파일을 직접 부른다
const TS = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

// Tailscale 실행 파일은 터미널 흔적(TERM 등)이 없으면 명령이 아니라 화면 앱으로 켜지려다 실패한다
// ("The Tailscale GUI failed to start", 2026-11-24 로그인 항목으로 도는 Garden 문에서). 스크립트용 TAILSCALE_BE_CLI=1을 늘 붙인다
function run(file, args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, maxBuffer: 4 << 20, env: { ...process.env, TAILSCALE_BE_CLI: '1' } }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err?.code ?? 0, out: String(stdout || '').trim(), err: String(stderr || err?.message || '').trim() });
    });
  });
}

// { installed, running, host, online } — host는 이 맥의 Tailscale 이름(끝의 점은 뗀다)
async function status() {
  if (!fs.existsSync(TS)) return { installed: false, running: false, host: null };
  const r = await run(TS, ['status', '--json'], 8000);
  let j = null;
  try { j = JSON.parse(r.out); } catch {}
  if (!j) return { installed: true, running: false, host: null, why: r.err.slice(0, 200) };
  const host = String(j.Self?.DNSName || '').replace(/\.$/, '') || null;
  return { installed: true, running: j.BackendState === 'Running', host, online: !!j.Self?.Online, https: (j.CertDomains || []).includes(host) };
}

// 지금 Serve가 각 HTTPS 포트를 어디로 넘기는지: { 443: 'http://127.0.0.1:47099', … }
async function served(host) {
  const r = await run(TS, ['serve', 'status', '--json'], 8000);
  const out = {};
  try {
    const j = JSON.parse(r.out || '{}');
    for (const [hp, v] of Object.entries(j.Web || {})) {
      const m = /:(\d+)$/.exec(hp);
      if (!m || (host && !hp.startsWith(host + ':'))) continue;
      out[m[1]] = v?.Handlers?.['/']?.Proxy || null;
    }
  } catch {}
  return out;
}

// 우리 포트만 맞춘다: want = 넘길 포트 목록, target = 문 주소. drop = 예전에 우리가 넣었지만 이제 필요 없는 포트
async function reconcile(host, want, target, drop = []) {
  const cur = await served(host);
  const errors = [];
  for (const p of want) {
    if (cur[p] === target) continue;
    const r = await run(TS, ['serve', '--bg', `--https=${p}`, target]);
    if (!r.ok) errors.push(`${p}: ${(r.err || r.out).split('\n')[0]}`);
  }
  for (const p of drop) {
    if (want.includes(p) || !(String(p) in cur)) continue;
    const r = await run(TS, ['serve', `--https=${p}`, 'off']);
    if (!r.ok) errors.push(`${p} 끄기: ${(r.err || r.out).split('\n')[0]}`);
  }
  return errors;
}

async function removeAll(host, ports) {
  const cur = await served(host);
  const errors = [];
  for (const p of ports) {
    if (!(String(p) in cur)) continue;
    const r = await run(TS, ['serve', `--https=${p}`, 'off']);
    if (!r.ok) errors.push(`${p}: ${(r.err || r.out).split('\n')[0]}`);
  }
  return errors;
}

// ---------- PC 접속(손님 입구, 2026-12-23 사용자 결정): 쓰는 동안만 인터넷에 여는 공개 주소(Funnel) ----------
// 우리 손님 입구(target)를 가리키는 포트만 건드린다. 다른 것이 그 포트를 쓰고 있으면 열지 않는다(덮어쓰지 않게).
// Funnel을 tailnet에서 허락하지 않았으면 Tailscale이 허락할 주소(login.tailscale.com/…)를 알려 준다 → 폰에 그대로 보인다
const ENABLE_URL = /https:\/\/login\.tailscale\.com\/\S+/;
async function funnelOff(host, ports, target) {
  const cur = await served(host);
  const errors = [];
  for (const p of ports) {
    if (cur[p] !== target) continue;
    const r = await run(TS, ['funnel', `--https=${p}`, 'off']);
    if (!r.ok) errors.push(`${p}: ${(r.err || r.out).split('\n')[0]}`);
  }
  return errors;
}
async function funnelOn(host, ports, target) {
  const cur = await served(host);
  const busy = ports.find((p) => cur[p] && cur[p] !== target);
  if (busy) return { ok: false, why: `${busy}번 포트를 다른 곳에서 쓰고 있어요` };
  for (const p of ports) {
    // 허락하지 않은 tailnet이면 기다리며 멈출 수 있어 오래 두지 않는다(끊기면 그때까지의 출력에서 허락 주소를 찾는다)
    const r = await run(TS, ['funnel', '--bg', `--https=${p}`, target], 15000);
    if (r.ok) continue;
    const text = `${r.out}\n${r.err}`, enable = ENABLE_URL.exec(text)?.[0]?.replace(/[).,]+$/, '') || null;
    await funnelOff(host, ports, target); // 반만 열린 채로 두지 않는다
    return { ok: false, why: enable || /not enabled|funnel.*(disabled|not allowed)/i.test(text) ? 'Tailscale에서 Funnel을 한 번 허락해야 해요' : text.trim().split('\n')[0].slice(0, 200) || 'Funnel을 열지 못했어요', enable };
  }
  return { ok: true };
}

module.exports = { TS, status, served, reconcile, removeAll, funnelOn, funnelOff };
