// {{NAME}}의 데이터 읽기·쓰기. server.js(api.js)와 따로 도는 스크립트가 같이 불러 쓴다. 고정 틀이라 웬만하면 고치지 않는다.
// Garden 시작 틀 2026-11-13
//
// import { load, update, save, remove } from './data.js'   (collector/ 같은 하위 폴더면 '../data.js')
// load(이름, 기본값)         data/<이름>.json 읽기. 이름을 생략하면 data/data.json
// update(이름, 기본값, fn)   읽어서 고치고 저장하기. 서버와 스크립트가 동시에 고쳐도 유실되지 않는다
// save(값, 이름)             통째로 덮어쓰기
// remove(이름)               데이터 파일과 사본 지우기

import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = dirname(fileURLToPath(import.meta.url));
export const DATA = join(ROOT, 'data');
// data/의 마지막 사본과 잠금 파일. 동기화 폴더 밖에 둔다(잠금 파일이 폴더 안이면 저장할 때마다 클라우드로 올라간다)
const BACKUP = join(homedir(), 'Library/Application Support/dashboard-shell/system-backups', '{{DIR}}');
const LOCKS = join(BACKUP, '.locks');

export const fail = (status, message) => Object.assign(new Error(message), { status });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dataFile = (name) => {
  if (!/^[\w-]+$/.test(name)) throw fail(400, `잘못된 데이터 이름: ${name}`);
  return join(DATA, `${name}.json`);
};
let tmpSeq = 0;
async function writeAtomic(file, text) { // 임시 파일에 쓰고 바꿔치기: 쓰다 끊겨도 원본이 깨지지 않는다
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}-${tmpSeq++}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, file);
}
const copied = new Map();
async function keepCopy(name, text) {
  if (copied.get(name) === text) return;
  try {
    await writeAtomic(join(BACKUP, `${name}.json`), text);
    copied.set(name, text);
  } catch (e) {
    console.warn('사본을 남기지 못함:', e.message);
  }
}

// 동기화 폴더는 재부팅 직후 파일이 잠깐 안 보일 수 있다. 빈 값을 돌려주면 다음 저장이 진짜 데이터를 덮으므로,
// 사본이 있으면(= 쓴 적 있는 데이터) 다시 시도하고 그래도 없으면 사본을 돌려준다. 기본값은 사본도 없는 첫 사용에만 쓴다
export async function load(name = 'data', fallback = {}) {
  const file = dataFile(name);
  for (let i = 0; ; i++) {
    try {
      const text = await readFile(file, 'utf8');
      const value = JSON.parse(text);
      await keepCopy(name, text);
      return value;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e; // 깨졌거나 못 읽으면 오류로 멈춘다. 기본값을 돌려주면 덮어쓰게 된다
      const copy = await readFile(join(BACKUP, `${name}.json`), 'utf8').catch(() => null);
      if (copy === null) return fallback;
      if (i >= 4) {
        console.warn(`${name}.json이 보이지 않아 사본으로 읽음`);
        return JSON.parse(copy);
      }
      await sleep(400);
    }
  }
}

// 프로세스 사이 잠금: 이름마다 잠금 파일 하나(안에 잡은 프로세스 번호). 잡은 프로세스가 죽었으면 넘겨받는다
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
async function lock(name) {
  const file = join(LOCKS, `${name}.lock`);
  await mkdir(LOCKS, { recursive: true });
  for (const start = Date.now(); ;) {
    try {
      const h = await open(file, 'wx');
      await h.writeFile(String(process.pid));
      await h.close();
      return () => rm(file, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const pid = Number(await readFile(file, 'utf8').catch(() => ''));
    const age = await stat(file).then((s) => Date.now() - s.mtimeMs, () => 0);
    // 프로세스 번호를 아직 못 쓴 순간(빈 파일)은 잠깐 기다린다. 10분 넘은 잠금은 멈춘 것으로 본다
    if ((pid && !alive(pid)) || (!pid && age > 2000) || age > 10 * 60 * 1000) {
      await rm(file, { force: true });
      continue;
    }
    if (Date.now() - start > 60 * 1000) throw fail(503, `${name} 데이터를 다른 작업이 1분 넘게 쓰고 있어요`);
    await sleep(30 + Math.random() * 40);
  }
}

// 이름마다 한 번에 하나씩: 같은 프로세스 안은 순서대로, 다른 프로세스와는 잠금 파일로
const queues = new Map();
function enqueue(name, job) {
  const run = async () => {
    const unlock = await lock(name);
    try { return await job(); } finally { await unlock(); }
  };
  const done = (queues.get(name) || Promise.resolve()).then(run, run);
  queues.set(name, done.catch(() => {}));
  return done;
}
async function writeData(value, name) {
  if (value === undefined) throw fail(400, '저장할 값이 없어요');
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await writeAtomic(dataFile(name), text);
  await keepCopy(name, text);
}
export const save = (value, name = 'data') => enqueue(name, () => writeData(value, name));
export const update = (name = 'data', fallback = {}, fn) => enqueue(name, async () => {
  const current = await load(name, fallback);
  const result = await fn(current);
  const next = result === undefined ? current : result; // fn은 current를 직접 고쳐도 되고 새 값을 돌려줘도 된다
  await writeData(next, name);
  return next;
});
export const remove = (name = 'data') => enqueue(name, async () => {
  await rm(dataFile(name), { force: true });
  await rm(join(BACKUP, `${name}.json`), { force: true });
  copied.delete(name);
});
// 끄기 전에 저장 중인 것을 끝낸다
export const settle = () => Promise.allSettled([...queues.values()]);
