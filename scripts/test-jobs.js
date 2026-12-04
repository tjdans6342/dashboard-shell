// 정기 작업 시험: node scripts/test-jobs.js
// 가짜 시스템 폴더에 jobs.mjs를 두고 Gate의 실행기(src/remote/jobs.js)를 빠른 시계로 돌린다:
// 켜진 직후·1시간마다(짧게)·맥이 깼을 때 실행, 한 번에 하나, 알림 줄, 실패·시간 초과(출력 없음·전체 제한·잠든 동안은 안 셈)·멈춤, 미루기, 끄기, 낮은 우선순위
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createJobs } = require('../src/remote/jobs');

const fails = [];
let passed = 0;
const check = (name, ok, info) => { if (ok) passed++; else { fails.push(name); console.log(`✗ ${name}${info !== undefined ? '  ← ' + JSON.stringify(info).slice(0, 400) : ''}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (f()) return true; await sleep(20); } return !!f(); };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'garden-jobs-'));
const mk = (id, src) => { const d = path.join(dir, id); fs.mkdirSync(d, { recursive: true }); if (src != null) fs.writeFileSync(path.join(d, 'jobs.mjs'), src); return { id, name: id.toUpperCase(), cwd: d, exists: true }; };
// a: 실행 까닭을 적고 알림 두 줄(하나는 잘못된 줄)과 넘치는 알림, 그리고 우선순위를 적는다
const A = mk('a', `import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
fs.appendFileSync('runs.txt', process.env.GARDEN_JOB_REASON + ' ' + process.env.GARDEN_SYSTEM + '\\n');
fs.writeFileSync('pri.txt', execFileSync('ps', ['-o', 'pri=', '-p', String(process.pid)], { encoding: 'utf8' }).trim());
console.log('그냥 출력');
console.log('@@garden ' + JSON.stringify({ notify: { title: '새 소식', body: '새 추천 4건', path: '#item/1', tag: 't1' } }));
console.log('@@garden 깨진 줄');
console.log('@@garden ' + JSON.stringify({ notify: { body: '둘째', path: 'javascript:alert(1)' } }));
for (let i = 0; i < 5; i++) console.log('@@garden ' + JSON.stringify({ notify: { body: '넘침 ' + i } }));
console.log('@@garden ' + JSON.stringify({ status: fs.existsSync('clear') ? '' : '  새 공고   3건  ' }));
`);
// b: 실패(출력 끝을 남긴다)
const B = mk('b', `console.error('무언가 잘못됐어요'); process.exit(3);`);
// c: 한 줄 쓰고 조용히 멈춤(출력 없음으로 시간 초과), 자식 프로세스도 띄운다(함께 꺼져야 한다)
const C = mk('c', `import { spawn } from 'node:child_process';
import fs from 'node:fs';
console.log('받는 중 2/5');
const k = spawn('sleep', ['60'], { stdio: 'ignore' });
fs.writeFileSync('child.txt', String(k.pid));
setInterval(() => {}, 1000);
`);
// d: jobs.mjs 없음 → 목록에 없다
const D = mk('d', null);

let systems = [A, B, C, D], deferWhy = null;
const notes = [];
const stateFile = path.join(dir, 'jobs.json');
const opts = () => ({ systems: () => systems, env: () => ({ PATH: process.env.PATH }), stateFile, tickMs: 30, everyMs: 60 * 60e3, startDelay: 100, idleMs: 600, checkMs: 30, defer: () => deferWhy, notify: (s, n) => notes.push({ id: s.id, ...n }) });

(async () => {
  let J = createJobs(opts());
  check('목록: jobs.mjs가 있는 시스템만', JSON.stringify(J.info().map((x) => x.id)) === '["a","b","c"]', J.info().map((x) => x.id));
  await sleep(60);
  check('켜진 직후(startDelay 전)에는 돌지 않음', !J.running() && !fs.existsSync(path.join(A.cwd, 'runs.txt')));
  // 켜진 뒤: 셋 다 'start'로 한 번씩, 한 번에 하나
  let overlap = false;
  const watch = setInterval(() => { const r = J.info().filter((x) => x.running); if (r.length > 1) overlap = true; }, 5);
  await until(() => ['a', 'b', 'c'].every((id) => J.info().find((x) => x.id === id).runs.length), 8000);
  clearInterval(watch);
  check('한 번에 하나씩', !overlap);
  const ra = J.info().find((x) => x.id === 'a').runs[0];
  check('a: 켜진 뒤 실행(까닭 start, 시스템 id)', fs.readFileSync(path.join(A.cwd, 'runs.txt'), 'utf8') === 'start a\n' && ra.result === 'ok' && ra.reason === 'start', ra);
  check('낮은 우선순위(taskpolicy -b, pri 4)', fs.readFileSync(path.join(A.cwd, 'pri.txt'), 'utf8') === '4', fs.readFileSync(path.join(A.cwd, 'pri.txt'), 'utf8'));
  check('알림: 첫 줄 그대로', JSON.stringify(notes[0]) === JSON.stringify({ id: 'a', title: '새 소식', body: '새 추천 4건', path: '#item/1', tag: 't1' }), notes[0]);
  check('알림: 제목이 없으면 시스템 이름, 해시가 아닌 주소는 버림', notes[1]?.title === 'A' && notes[1]?.path === '' && notes[1]?.body === '둘째', notes[1]);
  check('알림: 한 번 실행에 3개까지', notes.length === 3 && ra.notes === 3, notes.length);
  check('성공한 실행은 출력을 남기지 않음', !('tail' in ra));
  check('상태 한 줄: 공백을 줄여 남김(실패한 b·상태 없는 c는 없음)', J.statuses().a?.text === '새 공고 3건' && !J.statuses().b && !J.statuses().c && J.info().find((x) => x.id === 'a').status?.text === '새 공고 3건', J.statuses());
  const rb = J.info().find((x) => x.id === 'b').runs[0];
  check('b: 실패(끝 코드·출력 끝)', rb.result === 'fail' && rb.code === 3 && /무언가 잘못됐어요/.test(rb.tail), rb);
  const rc = J.info().find((x) => x.id === 'c').runs[0];
  check('c: 출력이 없어 시간 초과, 마지막 출력을 남김', rc.result === 'timeout' && rc.limit === 'idle' && rc.ms >= 600 && rc.ms < 3000 && /받는 중 2\/5/.test(rc.tail || '') && !('code' in rc), rc);
  const F1 = J.failures();
  check('실패 목록: 실패(끝 코드·출력 끝)·시간 초과(까닭)만, 성공한 a는 없음', F1.length === 2 && F1.find((x) => x.id === 'b')?.code === 3 && /무언가 잘못됐어요/.test(F1.find((x) => x.id === 'b').tail) && F1.find((x) => x.id === 'c')?.result === 'timeout' && F1.find((x) => x.id === 'c')?.limit === 'idle' && !F1.some((x) => x.id === 'a'), F1);
  const kid = +fs.readFileSync(path.join(C.cwd, 'child.txt'), 'utf8');
  await sleep(100);
  let kidAlive = true;
  try { process.kill(kid, 0); } catch { kidAlive = false; }
  check('시간 초과면 자식 프로세스도 꺼짐', !kidAlive, kid);
  // 1시간이 안 지나면 다시 돌지 않는다
  await sleep(200);
  check('1시간 안에는 다시 안 돎', fs.readFileSync(path.join(A.cwd, 'runs.txt'), 'utf8') === 'start a\n');
  // 끄기: 끈 시스템은 돌지 않고, 도는 중이면 멈춘다
  J.setOff('c', true);
  check('끄기 기억', J.info().find((x) => x.id === 'c').off === true);
  // 맥이 깸: 타이머가 오래 멈췄던 것처럼(lastTick을 과거로) → 켜져 있는 a·b만 'wake'
  J.close();
  notes.length = 0;
  J = createJobs({ ...opts(), startDelay: 0 });
  fs.writeFileSync(path.join(A.cwd, 'clear'), '');
  check('다시 켜도 상태 한 줄이 남음', J.statuses().a?.text === '새 공고 3건');
  check('다시 켜도 기록·끄기가 남음', J.info().find((x) => x.id === 'a').runs[0].result === 'ok' && J.info().find((x) => x.id === 'c').off === true);
  await until(() => J.info().find((x) => x.id === 'b').runs.length >= 2, 5000);
  check('빈 상태를 내면 지움', !J.statuses().a, J.statuses());
  const F2 = J.failures();
  check('실패 목록: 연달아 실패한 횟수, 끈 시스템은 뺌', F2.length === 1 && F2[0].id === 'b' && F2[0].n === 2, F2);
  check('Gate가 다시 켜지면 다시 돎(start), 끈 c는 안 돎', fs.readFileSync(path.join(A.cwd, 'runs.txt'), 'utf8') === 'start a\nstart a\n' && J.info().find((x) => x.id === 'c').runs.length === 1);
  // 미루기
  J.close();
  deferWhy = '맥이 뜨거워요';
  J = createJobs({ ...opts(), startDelay: 0 });
  await until(() => J.info().find((x) => x.id === 'a').runs[0].result === 'deferred', 2000);
  await sleep(150);
  const da = J.info().find((x) => x.id === 'a');
  check('미룸: 까닭을 남기고 돌지 않음', da.runs[0].result === 'deferred' && da.runs[0].why === '맥이 뜨거워요' && fs.readFileSync(path.join(A.cwd, 'runs.txt'), 'utf8').split('\n').length === 3, da.runs[0]);
  check('미룸은 1분마다 쌓이지 않음', da.runs.filter((r) => r.result === 'deferred').length === 1, da.runs.map((r) => r.result));
  deferWhy = null;
  await until(() => J.info().find((x) => x.id === 'a').runs[0].result === 'ok', 3000);
  const da2 = J.info().find((x) => x.id === 'a');
  check('풀리면 바로 돌고, 미룸 줄은 결과로 바뀜', da2.runs[0].result === 'ok' && da2.runs[0].reason === 'start' && !da2.runs.some((r) => r.result === 'deferred'), da2.runs.map((r) => r.result));
  // 멈추기
  J.setOff('c', false);
  J.close();
  J = createJobs({ ...opts(), startDelay: 0, idleMs: 30e3 });
  await until(() => J.running()?.id === 'c', 5000);
  check('멈추기', J.stop('c') === true);
  await until(() => J.info().find((x) => x.id === 'c').runs[0].result === 'stopped', 7000);
  check('멈춤으로 남음', J.info().find((x) => x.id === 'c').runs[0].result === 'stopped', J.info().find((x) => x.id === 'c').runs[0]);
  // 맥이 깸: 마지막 tick이 오래전 → 다시 돎
  await until(() => !J.running(), 3000);
  const before = fs.readFileSync(path.join(A.cwd, 'runs.txt'), 'utf8');
  J.close();
  const J2 = createJobs({ ...opts(), startDelay: 0, tickMs: 60e3 }); // 시계를 늦춰 두고 직접 tick
  J2.tick(); // start
  await until(() => !J2.running() && J2.info().every((x) => x.off || !x.waiting), 8000);
  const n0 = fs.readFileSync(path.join(A.cwd, 'runs.txt'), 'utf8').split('\n').length;
  const realNow = Date.now;
  Date.now = () => realNow() + 10 * 60e3; // 10분 동안 타이머가 안 왔다 = 잠들었다 깸
  J2.tick();
  Date.now = realNow;
  await until(() => fs.readFileSync(path.join(A.cwd, 'runs.txt'), 'utf8').split('\n').length > n0, 5000);
  check('맥이 깨면 돎(wake)', fs.readFileSync(path.join(A.cwd, 'runs.txt'), 'utf8').trim().split('\n').at(-1) === 'wake a', fs.readFileSync(path.join(A.cwd, 'runs.txt'), 'utf8').slice(before.length));
  await until(() => !J2.running(), 8000);
  J2.close();
  // 긴 작업: 출력이 이어지면 출력 없음 제한(0.6초)보다 오래 돌아도 끝까지, 계속 출력해도 전체 제한(2.5초)에서 끔
  const E = mk('e', `let i = 0; const t = setInterval(() => { console.log('받는 중 ' + ++i); if (i === 15) { clearInterval(t); } }, 100);`);
  const G = mk('g', `let i = 0; setInterval(() => console.error('도는 중 ' + ++i), 100);`);
  systems = [E, G];
  const J3 = createJobs({ ...opts(), startDelay: 0, maxMs: 2500 });
  await until(() => J3.info().every((x) => x.runs.length), 10000);
  const re = J3.info().find((x) => x.id === 'e').runs[0], rg = J3.info().find((x) => x.id === 'g').runs[0];
  check('출력이 이어지면 출력 없음 제한보다 길어도 끝까지', re.result === 'ok' && re.ms >= 1400, re);
  check('계속 출력해도 전체 제한에서 끔(표준 오류도 출력)', rg.result === 'timeout' && rg.limit === 'max' && rg.ms >= 2500 && rg.ms < 4000 && /도는 중/.test(rg.tail || ''), rg);
  J3.close();
  // 맥이 잠든 동안은 출력 없음에 넣지 않는다: 조용한 작업 중에 시계가 10분 건너뛰어도 바로 끄지 않고, 그 뒤 0.6초 조용하면 끈다
  const H = mk('h', `setInterval(() => {}, 1000);`);
  systems = [H];
  const J4 = createJobs({ ...opts(), startDelay: 0, tickMs: 60e3 });
  J4.tick();
  await until(() => J4.running()?.id === 'h', 3000);
  await sleep(300);
  let off = 0;
  Date.now = () => realNow() + off;
  off = 10 * 60e3; // 타이머가 10분 동안 안 왔다 = 잠들었다 깸
  await sleep(200);
  check('잠들었다 깨도 바로 끄지 않음', J4.running()?.id === 'h');
  await until(() => !J4.running(), 3000);
  const rh = J4.info().find((x) => x.id === 'h').runs[0];
  Date.now = realNow;
  check('깬 뒤 조용하면 출력 없음으로 끔', rh?.result === 'timeout' && rh.limit === 'idle', rh);
  J4.close();
  // Gate가 꺼질 때: SIGTERM을 받은 스크립트는 진행을 저장하고 끝나고, 무시하는 스크립트는 4초 뒤 강제로. 둘 다 멈춤 기록이 남는다
  const I = mk('i', `import fs from 'node:fs'; process.on('SIGTERM', () => { fs.writeFileSync('saved.txt', '3/12'); process.exit(0); }); setInterval(() => {}, 1000);`);
  const K = mk('k', `import fs from 'node:fs'; process.on('SIGTERM', () => {}); fs.writeFileSync('pid.txt', String(process.pid)); setInterval(() => {}, 1000);`);
  for (const [X, name] of [[I, 'SIGTERM을 받으면 저장할 틈'], [K, 'SIGTERM을 무시해도 강제로']]) {
    systems = [X];
    const J5 = createJobs({ ...opts(), startDelay: 0, tickMs: 60e3, idleMs: 30e3 });
    J5.tick();
    await until(() => J5.running()?.id === X.id && (X !== K || fs.existsSync(path.join(K.cwd, 'pid.txt'))), 3000);
    await sleep(200);
    const t0 = Date.now();
    await J5.close();
    const took = Date.now() - t0, rx = J5.info().find((x) => x.id === X.id).runs[0];
    if (X === I) check(`끌 때 ${name}`, fs.readFileSync(path.join(I.cwd, 'saved.txt'), 'utf8') === '3/12' && took < 1500 && rx?.result === 'stopped', { took, rx });
    else {
      let alive = true;
      try { process.kill(+fs.readFileSync(path.join(K.cwd, 'pid.txt'), 'utf8'), 0); } catch { alive = false; }
      check(`끌 때 ${name}`, !alive && took >= 3900 && took < 5000 && rx?.result === 'stopped', { took, rx, alive });
    }
  }
  // 기록 파일 권한
  check('기록 파일은 나만 읽기(600)', (fs.statSync(stateFile).mode & 0o777) === 0o600, (fs.statSync(stateFile).mode & 0o777).toString(8));
  for (const x of ['c', 'g', 'h', 'k']) try { execFileSync('pkill', ['-f', path.join(dir, x)]); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`통과 ${passed} · 실패 ${fails.length}`);
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
