// {{NAME}} 로컬 서버. 의존성 없음 (node 내장 모듈만). 내 맥(127.0.0.1)에서만 열린다.
// Garden이 PORT를 주고 띄운다. 혼자 돌릴 때: node server.js → http://localhost:4800
// API는 api.js에 쓴다. 저장하면 다음 요청부터 바로 적용되어 서버를 다시 켤 필요가 없다.

import http from 'node:http';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(ROOT, 'public');
const DATA = join(ROOT, 'data');
const API = join(ROOT, 'api.js');
const PORT = Number(process.env.PORT) || 4800;
const MAX_BODY = 5 * 1024 * 1024;
const LOCAL_HOST = /^(127\.0\.0\.1|localhost)(:\d+)?$/; // 다른 사이트가 주소를 꾸며 들어오는 것을 막는다
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};
const fail = (status, message) => Object.assign(new Error(message), { status });

// ── data/<이름>.json 읽기·쓰기 (api.js가 받아서 쓴다)
const dataFile = (name) => {
  if (!/^[\w-]+$/.test(name)) throw fail(400, `잘못된 데이터 이름: ${name}`);
  return join(DATA, `${name}.json`);
};
async function load(name = 'data', fallback = {}) {
  try {
    return JSON.parse(await readFile(dataFile(name), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
}
let saveSeq = 0;
async function save(value, name = 'data') { // 임시 파일에 쓰고 바꿔치기: 쓰다 끊겨도 원본이 깨지지 않는다
  await mkdir(DATA, { recursive: true });
  const file = dataFile(name), tmp = `${file}.${process.pid}-${saveSeq++}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(tmp, file);
}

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
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
  res.end(body);
}
const sendJson = (res, status, value) => send(res, status, JSON.stringify(value));

async function serveApi(req, res, url) {
  const text = await readBody(req);
  let body;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      throw fail(400, 'JSON 형식이 아니에요');
    }
  }
  const { handle } = await loadApi();
  const result = await handle({ method: req.method, path: url.pathname, query: url.searchParams, body, load, save });
  if (result === undefined) throw fail(404, '없는 API예요');
  sendJson(res, 200, result);
}

async function serveFile(res, pathname) {
  const rel = normalize(decodeURIComponent(pathname)).replace(/^[/\\]+/, '');
  const file = join(PUBLIC, !rel || rel.endsWith(sep) ? join(rel, 'index.html') : rel);
  if (!file.startsWith(PUBLIC + sep)) throw fail(403, '열 수 없는 경로예요');
  try {
    send(res, 200, await readFile(file), TYPES[extname(file).toLowerCase()] || 'application/octet-stream');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'EISDIR') throw fail(404, '없는 파일이에요');
    throw e;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    if (!LOCAL_HOST.test(req.headers.host || '')) throw fail(403, '이 맥에서만 열 수 있어요');
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) await serveApi(req, res, url);
    else await serveFile(res, url.pathname);
  } catch (e) {
    if (!e.status) console.error(e);
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e.message });
    else res.end();
  }
});
server.listen(PORT, '127.0.0.1', () => console.log(`{{NAME}}: http://localhost:${PORT}`));
