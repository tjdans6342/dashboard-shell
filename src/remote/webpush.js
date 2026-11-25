// 웹 푸시 보내기(원격 접속 6-4): 폰(홈 화면 Garden 앱)에 'Claude가 허락을 기다려요·끝났어요' 알림.
// 의존성 없이 표준만: RFC 8291(aes128gcm로 내용 암호화: 푸시 서버(Apple)는 내용을 못 읽는다) + RFC 8292(VAPID: 이 맥이 보낸 것임을 서명).
// 서명 열쇠(VAPID)는 userData/remote/vapid.json(나만 읽기). 받는 곳(endpoint)은 알려진 푸시 서버만: 문이 아무 주소로나 요청을 보내지 않게
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');

const b64u = (b) => Buffer.from(b).toString('base64url');
// 처음 한 번 만들고 그다음부터 같은 것(바꾸면 폰의 구독이 모두 무효가 된다)
function vapidKeys(file) {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j.pub && j.jwk?.d) return j; } catch {}
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const j = { pub: b64u(publicKey.export({ format: 'der', type: 'spki' }).subarray(-65)), jwk: privateKey.export({ format: 'jwk' }) };
  fs.writeFileSync(file, JSON.stringify(j), { mode: 0o600 });
  return j;
}
// 알려진 푸시 서버만(Apple·Google·Mozilla·Microsoft). 시험에서만 이 맥 안 주소
function allowedEndpoint(url) {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  if (process.env.GARDEN_TEST_PUSH === '1' && u.protocol === 'http:' && u.hostname === '127.0.0.1') return true;
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  return /(^|\.)push\.apple\.com$/.test(u.hostname) || u.hostname === 'fcm.googleapis.com' || /(^|\.)push\.services\.mozilla\.com$/.test(u.hostname) || /\.notify\.windows\.com$/.test(u.hostname);
}
const hkdf = (salt, ikm, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));
// RFC 8291: 폰의 공개키(p256dh)·비밀(auth)과 한 번 쓰는 열쇠로 내용을 암호화한다(레코드 하나)
function encrypt(payload, keys) {
  const uaPub = Buffer.from(keys.p256dh, 'base64url'), auth = Buffer.from(keys.auth, 'base64url');
  if (uaPub.length !== 65 || auth.length < 16) throw new Error('구독 열쇠가 이상해요');
  const ecdh = crypto.createECDH('prime256v1');
  const asPub = ecdh.generateKeys();
  const ikm = hkdf(auth, ecdh.computeSecret(uaPub), Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32);
  const salt = crypto.randomBytes(16);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, ct]);
}
// RFC 8292: 받는 푸시 서버 주소(aud)·12시간·연락처(sub)를 ES256으로 서명. sub는 개인 정보가 아닌 자리 표시
function vapidAuth(endpoint, v) {
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:garden@example.com' }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: crypto.createPrivateKey({ key: v.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${v.pub}`;
}
/** 보낸다 → { status }. 404·410이면 구독이 없어진 것(폰에서 알림을 끔·앱을 지움)
 *  @param {{endpoint: string, keys: {p256dh: string, auth: string}}} sub  @param {object} payload  @param {{pub: string, jwk: object}} v
 *  @param {{ttl?: number, topic?: string}} [o]  topic: 같은 것은 폰에 닿기 전이면 새것으로 바뀐다(기다림 → 끝남) */
function send(sub, payload, v, o = {}) {
  return new Promise((resolve, reject) => {
    if (!allowedEndpoint(sub?.endpoint)) return reject(new Error('알 수 없는 푸시 서버예요'));
    const body = encrypt(JSON.stringify(payload), sub.keys), u = new URL(sub.endpoint);
    const headers = { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', 'Content-Length': body.length, TTL: String(o.ttl ?? 3600), Urgency: 'high', Authorization: vapidAuth(sub.endpoint, v) };
    if (o.topic) headers.Topic = crypto.createHash('sha256').update(String(o.topic)).digest('base64url').slice(0, 32);
    const req = (u.protocol === 'http:' ? http : https).request(u, { method: 'POST', headers, timeout: 10000 }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode })); });
    req.on('timeout', () => req.destroy(new Error('푸시 서버가 답하지 않아요')));
    req.on('error', reject);
    req.end(body);
  });
}

module.exports = { vapidKeys, allowedEndpoint, encrypt, vapidAuth, send };
