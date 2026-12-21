// 터미널 호스트(src/remote/termhost.js)·붙는 쪽(src/termclient.js) 시험: node scripts/test-terms.js
// 호스트는 Electron을 Node로 띄운다(node-pty가 Garden(Electron)용으로 빌드돼 있다). 임시 소켓으로, 실제 Garden 터미널은 건드리지 않는다
'use strict';
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const electron = require('electron'); // Node에서 부르면 Electron 실행 파일 경로
const { createTermClient } = require('../src/termclient');

const fails = [];
let passed = 0;
const check = (name, ok, info) => { if (ok) passed++; else { fails.push(name); console.log(`✗ ${name}${info !== undefined ? '  ← ' + JSON.stringify(info).slice(0, 300) : ''}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 4000) => { for (let t = 0; t < ms; t += 50) { if (await f()) return true; await sleep(50); } return false; };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.homedir(), '.gtt-')); // 유닉스 소켓 경로는 104자까지
  const sockPath = path.join(dir, 'term.sock');
  process.env.GARDEN_TERMHOST_IDLE_MS = '800';
  process.env.GARDEN_TERMHOST_PROC_IDLE_MS = '600';
  let hostPid = null;
  process.on('exit', () => { try { if (hostPid) process.kill(hostPid, 'SIGKILL'); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  const out = { A: '', B: '' }, exits = [];
  const mk = (name) => createTermClient({ sockPath, execPath: electron, onData: (tid, d) => { out[name] += d; }, onExit: (tid, code) => exits.push([name, tid, code]) });
  const A = mk('A');

  check('붙으면 호스트를 띄움', await A.connect());
  hostPid = A.info()?.pid;
  check('호스트 버전', A.info()?.version === 3, A.info());
  const env = { ...process.env, PS1: '$ ', LANG: 'ko_KR.UTF-8' };
  const o1 = await A.call('open', 'a', { cwd: dir, env, file: '/bin/sh', args: [], cols: 80, rows: 24 });
  check('처음 열면 띄움', o1.existed === false && o1.pid > 0, o1);
  await A.call('write', 'a', 'echo hello-garden\n');
  check('출력이 붙은 쪽에 옴', await until(() => out.A.includes('hello-garden')), out.A.slice(-200));
  await A.call('write', 'a', "printf '\\033[?1049h\\033[?2004h'; echo mode-set\n");
  check('화면 모드를 바꾼 출력도 옴', await until(() => out.A.includes('mode-set')));
  const fgName = await A.call('fg', 'a');
  check('지금 맨 앞 프로그램', /sh$/.test(fgName || ''), fgName);

  // 다른 쪽(앱을 다시 켠 것처럼)이 붙으면 지난 화면을 받는다
  const B = mk('B');
  const o2 = await B.call('open', 'a', { cols: 100, rows: 30 });
  check('다시 붙으면 같은 터미널(existed)', o2.existed === true && o2.pid === o1.pid, o2);
  check('지난 화면(replay)에 지난 출력', o2.replay.includes('hello-garden'));
  check('replay 앞에 지금 화면 모드(대체 화면·붙여넣기 묶음)', o2.replay.startsWith('\x1b[?1049h') && o2.replay.slice(0, 40).includes('\x1b[?2004h'), JSON.stringify(o2.replay.slice(0, 40)));
  await sleep(250);
  const l1 = await B.call('list');
  check('다시 붙은 쪽 크기로 바뀜(다시 그리기 신호 뒤)', l1[0]?.cols === 100 && l1[0]?.rows === 30, l1);
  await B.call('resize', 'a', 6, 2);
  await sleep(100);
  check('말이 안 되게 작은 크기 바꿈은 무시', (await B.call('list'))[0]?.cols === 100);
  await B.call('write', 'a', 'echo from-b\n');
  check('붙은 두 쪽 모두 출력을 받음', await until(() => out.A.includes('from-b') && out.B.includes('from-b')));

  // 띄운 쪽 프로세스가 끝나도 호스트와 터미널은 남는다
  const child = spawnSync(process.execPath, ['-e', `
    const { createTermClient } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'termclient'))});
    const c = createTermClient({ sockPath: ${JSON.stringify(sockPath)}, execPath: ${JSON.stringify(electron)} });
    c.call('open', 'b', { cwd: ${JSON.stringify(dir)}, file: '/bin/sh', args: [], env: process.env }).then(() => process.exit(0), () => process.exit(1));
  `], { encoding: 'utf8', timeout: 15000 });
  check('다른 프로세스가 터미널을 열고 끝남', child.status === 0, child.stderr);
  check('그 프로세스가 끝나도 터미널이 남음', (await A.call('list')).some((x) => x.tid === 'b'));

  // 호스트가 둘 뜨지 않는다
  const second = spawn(electron, [path.join(__dirname, '..', 'src', 'remote', 'termhost.js'), sockPath], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore' });
  const code2 = await new Promise((r) => { second.on('exit', (c) => r(c)); setTimeout(() => r('timeout'), 5000); });
  check('이미 호스트가 있으면 새 호스트는 바로 끝남', code2 === 0, code2);
  check('그래도 원래 호스트는 그대로', (await A.call('list')).length === 2);

  // 붙은 쪽이 모두 끊겨도 터미널은 남는다
  A.call('quit').catch(() => {}); // 터미널이 있으면 끝나지 않는다
  await sleep(200);
  check('터미널이 있으면 quit을 거절', (await B.call('list')).length === 2);
  const C = mk('A');
  check('새로 붙어도 두 터미널 그대로', (await C.call('list')).map((x) => x.tid).sort().join() === 'a,b');

  // 파이프 프로세스(VERSION 3, 채팅의 claude -p)
  const pouts = [];
  const P = createTermClient({ sockPath, execPath: electron, onPout: (key, d, end) => pouts.push([key, d, end]), onPexit: (key, code) => exits.push(['P', key, code]) });
  const po = await P.call('popen', 'c1', { file: '/bin/cat', args: [], cwd: dir, env: process.env, meta: { sys: 'x', busy: true } });
  check('파이프 프로세스 띄움', po.existed === false && po.pid > 0, po);
  await P.call('pwrite', 'c1', 'line-one\n');
  check('쓰면 출력이 위치(end)와 함께 옴', await until(() => pouts.some(([k, d, end]) => k === 'c1' && d.includes('line-one') && end === 9)), pouts);
  await P.call('pmark', 'c1');
  await P.call('pwrite', 'c1', 'line-two\n');
  await until(() => pouts.some(([, d]) => d.includes('line-two')));
  const rp = await P.call('preplay', 'c1');
  check('다시 붙을 때 줄 출력 = 표시(pmark) 뒤만', rp.data === 'line-two\n' && rp.end === 18, rp);
  await P.call('pmeta', 'c1', { busy: false, sessionId: 's1' });
  const pl = await P.call('plist');
  check('목록에 표시(meta)', pl.length === 1 && pl[0].meta.sessionId === 's1' && pl[0].meta.sys === 'x', pl);
  check('이미 있으면 띄우지 않음', (await P.call('popen', 'c1', { file: '/bin/cat' })).existed === true);
  await P.call('pkill', 'c1');
  check('끄면 끝남 알림', await until(() => exits.some(([w, k]) => w === 'P' && k === 'c1')), exits);
  check('끄면 목록에서 빠짐', (await P.call('plist')).length === 0);

  // 8MB 넘는 한 줄(사진 여러 장이 든 채팅 메시지, 2026-12-22): 그대로 보내면 호스트가 연결을 끊어 사라지고, pwrite는 나눠 보내 그대로 닿는다
  await P.call('popen', 'c3', { file: '/bin/cat', args: [], cwd: dir, env: process.env });
  const big = 'a'.repeat((1 << 20) - 1) + '🙂' + 'b'.repeat(9 * 1024 * 1024) + '한\n'; // 이모지가 1MB 경계에 걸친다
  check('그대로 한 줄로 보내면 끊김', await P.call('pwrite', 'c3', big).then(() => false, () => true));
  check('끊긴 줄은 프로세스에 닿지 않음', !pouts.some(([k]) => k === 'c3'));
  check('나눠 쓰면 성공', (await P.pwrite('c3', big)) === true);
  const got = () => pouts.filter(([k]) => k === 'c3').map(([, d]) => d).join('');
  check('나눠 쓴 글이 그대로 나옴(이모지·한글 포함)', (await until(() => got().length >= big.length, 8000)) && got() === big, got().length);
  check('없는 프로세스면 false', (await P.pwrite('nope', 'x\n')) === false);
  await P.call('pkill', 'c3');
  await until(() => exits.some(([w, k]) => w === 'P' && k === 'c3'));

  // 끄기
  await C.call('kill', 'a');
  await C.call('kill', 'b');
  check('끄면 끝남 알림', await until(() => exits.some(([, tid]) => tid === 'a')), exits);
  check('끄면 목록에서 빠짐', (await C.call('list')).length === 0);

  // 붙은 곳이 없고 오래 조용한 파이프 프로세스는 끈다(시험에서는 0.6초) → 그 뒤 호스트도 끝난다
  await P.call('popen', 'c2', { file: '/bin/cat', args: [], cwd: dir, env: process.env });
  // 터미널도 붙은 곳도 없으면 스스로 끝난다(시험에서는 0.8초)
  for (const s of [A, B, C]) s.call('hello').catch(() => {});
  await sleep(100);
  // 연결을 끊는다: 새 연결을 만들지 않게 내부 소켓을 닫는 대신 프로세스 밖에서 끊긴 것처럼 소켓 파일을 지켜본다
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const conns = [];
  for (const s of [A, B, C]) conns.push(s);
  // termclient는 끊는 메서드가 없으니, 호스트 쪽에서 붙은 곳이 사라진 것과 같게 하려면 이 프로세스의 소켓을 닫아야 한다
  for (const h of process._getActiveHandles()) if (h instanceof net.Socket && h.remotePort === undefined && !h.destroyed) h.destroy();
  check('붙은 곳 없이 조용한 프로세스를 끈 뒤 호스트도 스스로 끝남', await until(() => !alive(hostPid), 8000), hostPid);
  check('끝나면 소켓 파일도 지움', !fs.existsSync(sockPath));

  console.log(`\n통과 ${passed} · 실패 ${fails.length}`);
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
