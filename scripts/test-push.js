// 웹 푸시(원격 접속 6-4) 시험: node scripts/test-push.js
// 문이 만든 알림을 폰(받는 쪽, RFC 8291)처럼 따로 풀어 보고, VAPID 서명(RFC 8292)을 공개키로 검사한다. 받는 곳 허용 목록도
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const wp = require('../src/remote/webpush');

const fails = [];
let passed = 0;
const check = (name, ok, info) => { if (ok) passed++; else { fails.push(name); console.log(`✗ ${name}${info !== undefined ? '  ← ' + JSON.stringify(info).slice(0, 300) : ''}`); } };
const hkdf = (salt, ikm, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));

// 폰(브라우저) 쪽: 구독 열쇠를 만들고, 받은 본문을 RFC 8291대로 푼다
function makeUA() {
  const ecdh = crypto.createECDH('prime256v1'), pub = ecdh.generateKeys(), auth = crypto.randomBytes(16);
  return { ecdh, keys: { p256dh: pub.toString('base64url'), auth: auth.toString('base64url') } };
}
function decrypt(body, ua) {
  const salt = body.subarray(0, 16), rs = body.readUInt32BE(16), idlen = body[20], asPub = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  const uaPub = Buffer.from(ua.keys.p256dh, 'base64url'), auth = Buffer.from(ua.keys.auth, 'base64url');
  const ikm = hkdf(auth, ua.ecdh.computeSecret(asPub), Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16), nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  let end = pt.length - 1;
  while (end >= 0 && pt[end] === 0) end--;
  if (pt[end] !== 2) throw new Error('마지막 레코드 표시가 없어요');
  return { rs, idlen, text: pt.subarray(0, end).toString('utf8') };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpush-'));
const vf = path.join(dir, 'vapid.json');
const v = wp.vapidKeys(vf);
check('VAPID 열쇠: 공개키 65바이트(압축 안 한 점), 파일은 나만 읽기(600)', Buffer.from(v.pub, 'base64url').length === 65 && Buffer.from(v.pub, 'base64url')[0] === 4 && (fs.statSync(vf).mode & 0o777) === 0o600);
check('VAPID 열쇠: 다시 읽으면 같은 것(바뀌면 폰 구독이 무효)', wp.vapidKeys(vf).pub === v.pub);

const ua = makeUA();
const msg = { title: 'Notice Tracker', body: '허락을 기다려요', url: '/#a:chat' };
const body = wp.encrypt(JSON.stringify(msg), ua.keys);
let got = null;
try { got = decrypt(body, ua); } catch (e) { got = { err: e.message }; }
check('암호화: 폰처럼 풀면 같은 내용(한글 포함)', got?.text === JSON.stringify(msg) && got.rs === 4096 && got.idlen === 65, got);
check('암호화: 매번 다른 결과(한 번 쓰는 열쇠·salt)', !wp.encrypt('x', ua.keys).equals(wp.encrypt('x', ua.keys)));
const other = makeUA();
let bad = null;
try { decrypt(wp.encrypt('비밀', ua.keys), other); bad = 'decrypted'; } catch { bad = 'fail'; }
check('암호화: 다른 폰의 열쇠로는 못 품', bad === 'fail');

const ep = 'https://web.push.apple.com/QGxxxx';
const auth = wp.vapidAuth(ep, v), m = auth.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/);
const claims = m && JSON.parse(Buffer.from(m[2], 'base64url'));
const pubKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: Buffer.from(v.pub, 'base64url').subarray(1, 33).toString('base64url'), y: Buffer.from(v.pub, 'base64url').subarray(33).toString('base64url') }, format: 'jwk' });
check('VAPID: 공개키로 서명이 맞음(ES256)', !!m && crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key: pubKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3], 'base64url')) && m[4] === v.pub);
check('VAPID: aud = 푸시 서버 주소, 24시간 안에 만료, 연락처는 개인 정보 아닌 자리 표시', claims?.aud === 'https://web.push.apple.com' && claims.exp > Date.now() / 1000 && claims.exp < Date.now() / 1000 + 24 * 3600 && claims.sub === 'mailto:garden@example.com', claims);

check('받는 곳: Apple·Google·Mozilla 푸시 서버는 됨', ['https://web.push.apple.com/x', 'https://api.push.apple.com/x', 'https://fcm.googleapis.com/fcm/send/x', 'https://updates.push.services.mozilla.com/wpush/v2/x'].every(wp.allowedEndpoint));
check('받는 곳: 그 밖(이 맥 안·http·가짜 이름·주소에 계정)은 안 됨', !['http://web.push.apple.com/x', 'https://127.0.0.1/x', 'http://127.0.0.1:9/x', 'https://evil.com/web.push.apple.com', 'https://push.apple.com.evil.com/x', 'https://u:p@web.push.apple.com/x', 'file:///etc/passwd', 'nope'].some(wp.allowedEndpoint));
let rej = null;
wp.send({ endpoint: 'https://evil.com/x', keys: ua.keys }, msg, v).then(() => { rej = 'sent'; }, (e) => { rej = e.message; }).finally(() => {
  check('받는 곳이 허용 목록 밖이면 보내지 않음', rej === '알 수 없는 푸시 서버예요', rej);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`통과 ${passed} · 실패 ${fails.length}`);
  process.exit(fails.length ? 1 : 0);
});
