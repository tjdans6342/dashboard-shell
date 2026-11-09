// {{NAME}} 로컬 서버. 의존성 없음 (node 내장 모듈만). 내 맥(127.0.0.1)에서만 열린다.
// Garden이 PORT를 주고 띄운다. 혼자 돌릴 때: node server.js → http://localhost:4800
// API는 api.js에 쓴다. 저장하면 다음 요청부터 바로 적용되어 서버를 다시 켤 필요가 없다.

import http from 'node:http';
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { format } from 'node:util';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(ROOT, 'public');
const DATA = join(ROOT, 'data');
const API = join(ROOT, 'api.js');
const LOG = join(ROOT, 'logs', 'server.log');
const STATE = join(ROOT, '.server.json'); // 켜져 있는 동안 {pid, port}. 터미널에서 지금 포트를 알 수 있고, Garden도 같은 형식을 읽는다
const BACKUP = join(homedir(), 'Library/Application Support/dashboard-shell/system-backups', '{{DIR}}'); // data/의 마지막 사본. 동기화 폴더 밖에 둔다
const PORT = Number(process.env.PORT) || 4800;
const MAX_BODY = 50 * 1024 * 1024;
const LOCAL_HOST = /^(127\.0\.0\.1|localhost)(:\d+)?$/; // 주소를 꾸며 들어오는 요청을 막는다
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.pdf': 'application/pdf',
  '.wasm': 'application/wasm', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.mp4': 'video/mp4',
  '.webm': 'video/webm', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
};
const fail = (status, message) => Object.assign(new Error(message), { status });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try { process.loadEnvFile(join(ROOT, '.env')); } catch { /* .env가 없으면 넘어간다 */ }

// ── 로그: 화면에 찍는 것을 logs/server.log에도 남긴다 (1MB가 넘으면 켤 때 뒷부분만 남긴다)
mkdirSync(dirname(LOG), { recursive: true });
try {
  if (statSync(LOG).size > 1024 * 1024) writeFileSync(LOG, readFileSync(LOG).subarray(-256 * 1024));
} catch { /* 첫 실행 */ }
for (const level of ['log', 'warn', 'error']) {
  const print = console[level].bind(console);
  console[level] = (...args) => {
    print(...args);
    try { appendFileSync(LOG, `${new Date().toISOString()} ${level} ${format(...args)}\n`); } catch { /* 로그 실패로 서버를 멈추지 않는다 */ }
  };
}
// api.js의 작은 실수로 서버가 죽지 않게 로그만 남기고 계속 돈다
process.on('unhandledRejection', (e) => console.error('처리되지 않은 오류:', e));
process.on('uncaughtException', (e) => console.error('처리되지 않은 예외:', e));

// ── data/<이름>.json 읽기·쓰기 (api.js가 받아서 쓴다)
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
async function load(name = 'data', fallback = {}) {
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
// 이름마다 한 번에 하나씩: load → 고치기 → save가 동시에 와도 유실되지 않는다
const queues = new Map();
function enqueue(name, job) {
  const done = (queues.get(name) || Promise.resolve()).then(job, job);
  queues.set(name, done.catch(() => {}));
  return done;
}
async function writeData(value, name) {
  if (value === undefined) throw fail(400, '저장할 값이 없어요');
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await writeAtomic(dataFile(name), text);
  await keepCopy(name, text);
}
const save = (value, name = 'data') => enqueue(name, () => writeData(value, name));
const update = (name = 'data', fallback = {}, fn) => enqueue(name, async () => {
  const current = await load(name, fallback);
  const result = await fn(current);
  const next = result === undefined ? current : result; // fn은 current를 직접 고쳐도 되고 새 값을 돌려줘도 된다
  await writeData(next, name);
  return next;
});
const remove = (name = 'data') => enqueue(name, async () => {
  await rm(dataFile(name), { force: true });
  await rm(join(BACKUP, `${name}.json`), { force: true });
  copied.delete(name);
});

// ── api.js는 파일이 바뀌면 다시 읽는다
let api = null, apiStamp = 0;
async function loadApi() {
  const { mtimeMs } = await stat(API);
  if (mtimeMs !== apiStamp) {
    api = await import(`${pathToFileURL(API).href}?v=${mtimeMs}`);
    apiStamp = mtimeMs;
  }
  return api;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        req.removeAllListeners('data');
        req.resume();
        reject(fail(413, '요청이 너무 커요'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
  res.end(body);
}
const sendJson = (res, status, value) => send(res, status, JSON.stringify(value));

async function serveApi(req, res, url) {
  const raw = await readBody(req);
  let body;
  if (raw.length) {
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      if (/json/i.test(req.headers['content-type'] || '')) throw fail(400, 'JSON 형식이 아니에요');
    }
  }
  const { handle } = await loadApi();
  const result = await handle({ method: req.method, path: url.pathname, query: url.searchParams, headers: req.headers, body, raw, load, save, update, remove, fail });
  if (result === undefined) throw fail(404, '없는 API예요');
  if (result instanceof Response) { // 파일 내려주기 등 JSON이 아닌 응답
    res.writeHead(result.status, { 'Cache-Control': 'no-cache', ...Object.fromEntries(result.headers) });
    res.end(Buffer.from(await result.arrayBuffer()));
    return;
  }
  sendJson(res, 200, result);
}

async function serveFile(res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw fail(400, '잘못된 주소예요');
  }
  if (decoded.includes('\0')) throw fail(400, '잘못된 주소예요');
  const rel = normalize(decoded).replace(/^[/\\]+/, '');
  const file = join(PUBLIC, !rel || rel.endsWith(sep) ? join(rel, 'index.html') : rel);
  if (!file.startsWith(PUBLIC + sep)) throw fail(403, '열 수 없는 경로예요');
  try {
    send(res, 200, await readFile(file), TYPES[extname(file).toLowerCase()] || 'application/octet-stream');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'EISDIR') throw fail(404, '없는 파일이에요');
    throw e;
  }
}

// 다른 사이트가 이 서버로 값을 바꾸는 요청을 보내지 못하게 한다 (읽기 요청은 브라우저가 응답을 막는다)
function checkOrigin(req) {
  const { origin } = req.headers;
  if (!origin || req.method === 'GET' || req.method === 'HEAD') return;
  let host = null;
  try { host = new URL(origin).host; } catch { /* Origin: null 등 */ }
  if (host !== req.headers.host) throw fail(403, '다른 사이트의 요청은 받지 않아요');
}

const server = http.createServer(async (req, res) => {
  try {
    if (!LOCAL_HOST.test(req.headers.host || '')) throw fail(403, '이 맥에서만 열 수 있어요');
    checkOrigin(req);
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      throw fail(400, '잘못된 주소예요');
    }
    if (url.pathname.startsWith('/api/')) await serveApi(req, res, url);
    else await serveFile(res, url.pathname);
  } catch (e) {
    if (!e.status) console.error(`${req.method} ${req.url}:`, e);
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e.message });
    else res.end();
  }
});

server.listen(PORT, '127.0.0.1', () => {
  writeFileSync(STATE, `${JSON.stringify({ pid: process.pid, port: PORT })}\n`);
  console.log(`{{NAME}}: http://localhost:${PORT}`);
});

// ── 끄기: 저장 중인 것을 끝내고 상태 파일을 지운다
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(0), 3000).unref();
  server.close();
  server.closeIdleConnections();
  await Promise.allSettled([...queues.values()]);
  try {
    if (JSON.parse(readFileSync(STATE, 'utf8')).pid === process.pid) rmSync(STATE);
  } catch { /* 없으면 넘어간다 */ }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
