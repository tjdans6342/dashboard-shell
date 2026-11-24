// 아이폰 연결의 바깥쪽: Tailscale 상태 읽기, Serve 설정 넣고 빼기, 맥 주인 확인(지문·워치·암호).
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

// 맥 주인 확인: 지문 → Apple Watch → 맥 암호. 도우미(auth.swift)가 없으면 Electron의 지문 확인(지문만)
async function ownerCheck(reason, { helperDirs = [], systemPreferences } = {}) {
  const helper = helperDirs.map((d) => path.join(d, 'Garden')).find((f) => fs.existsSync(f)); // 확인 창에 이 이름이 뜬다
  if (helper) {
    const r = await run(helper, [reason], 120000);
    if (r.out === 'ok') return { ok: true };
    if (r.out.startsWith('unavailable')) return { ok: false, why: '이 맥에서 지문·워치·암호 확인을 쓸 수 없어요' };
    return { ok: false, why: '확인하지 않았어요', cancel: true };
  }
  if (!systemPreferences?.canPromptTouchID?.()) return { ok: false, why: '이 맥에서 지문 확인을 쓸 수 없어요' };
  try { await systemPreferences.promptTouchID(reason); return { ok: true }; } catch { return { ok: false, why: '확인하지 않았어요', cancel: true }; }
}

module.exports = { TS, status, served, reconcile, removeAll, ownerCheck };
