// 패스키(WebAuthn) 확인: 폰에서 맥에 일을 시키기 전에 Face ID(원격 접속 6-3, docs/remote-access.md).
// 의존성 없이 필요한 만큼만: CBOR 읽기(attestationObject·COSE 키), authenticatorData 읽기, ES256(P-256) 서명 검사.
// attestation은 'none'으로 받는다: 기기 자체는 이미 Tailscale 계정 + 맥에 뜬 숫자로 등록했고, 여기서는 "그 폰의 주인이 지금 Face ID를 했다"만 본다.
// Safari가 Face ID(또는 기기 암호)로 사용자를 확인하고(UV), 문은 그 서명만 검사한다. 비밀번호·생체 정보는 문에 오지 않는다
'use strict';
const crypto = require('crypto');

// CBOR(RFC 8949) 중 WebAuthn에 나오는 것만: 정수·바이트·글자·배열·맵·참거짓
function cbor(buf) {
  let i = 0;
  const need = (n) => { if (i + n > buf.length) throw new Error('CBOR가 잘렸어요'); };
  const len = (ai) => {
    if (ai < 24) return ai;
    if (ai === 24) { need(1); return buf[i++]; }
    if (ai === 25) { need(2); const v = buf.readUInt16BE(i); i += 2; return v; }
    if (ai === 26) { need(4); const v = buf.readUInt32BE(i); i += 4; return v; }
    throw new Error('CBOR 길이를 읽지 못했어요');
  };
  const item = (depth) => {
    if (depth > 8) throw new Error('CBOR가 너무 깊어요');
    need(1);
    const b = buf[i++], mt = b >> 5, ai = b & 31;
    if (mt === 0) return len(ai);
    if (mt === 1) return -1 - len(ai);
    if (mt === 2 || mt === 3) { const n = len(ai); need(n); const v = buf.subarray(i, i + n); i += n; return mt === 2 ? v : v.toString('utf8'); }
    if (mt === 4) { const n = len(ai); if (n > 64) throw new Error('CBOR 배열이 너무 길어요'); return Array.from({ length: n }, () => item(depth + 1)); }
    if (mt === 5) { const n = len(ai); if (n > 64) throw new Error('CBOR 맵이 너무 커요'); const m = new Map(); for (let k = 0; k < n; k++) { const key = item(depth + 1); m.set(key, item(depth + 1)); } return m; }
    if (mt === 7 && ai === 20) return false;
    if (mt === 7 && ai === 21) return true;
    if (mt === 7 && ai === 22) return null;
    throw new Error('모르는 CBOR 값이에요');
  };
  return { value: item(0), end: i };
}

// authenticatorData: rpIdHash(32) · flags(1) · signCount(4) · [aaguid(16) · 길이(2) · 자격 ID · COSE 키]
function authData(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 37) throw new Error('authenticatorData가 짧아요');
  const flags = buf[32];
  const out = { rpIdHash: buf.subarray(0, 32), up: !!(flags & 0x01), uv: !!(flags & 0x04), signCount: buf.readUInt32BE(33) };
  if (flags & 0x40) {
    if (buf.length < 55) throw new Error('자격 정보가 잘렸어요');
    const n = buf.readUInt16BE(53);
    if (buf.length < 55 + n) throw new Error('자격 ID가 잘렸어요');
    out.credId = buf.subarray(55, 55 + n);
    out.cose = cbor(buf.subarray(55 + n)).value;
  }
  return out;
}

// COSE 키 → JWK. ES256(P-256)만 받는다(Apple 패스키가 쓰는 것)
function coseToJwk(m) {
  if (!(m instanceof Map) || m.get(1) !== 2 || m.get(3) !== -7 || m.get(-1) !== 1) throw new Error('ES256(P-256) 키만 받아요');
  const x = m.get(-2), y = m.get(-3);
  if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw new Error('키 좌표가 이상해요');
  return { kty: 'EC', crv: 'P-256', x: x.toString('base64url'), y: y.toString('base64url') };
}

const b64 = (s) => Buffer.from(String(s || ''), 'base64url');
function client(raw, type, want) {
  let c;
  try { c = JSON.parse(raw.toString('utf8')); } catch { throw new Error('clientDataJSON을 읽지 못했어요'); }
  if (c.type !== type) throw new Error('종류가 달라요');
  if (c.challenge !== want.challenge) throw new Error('확인 요청이 달라요(오래됐거나 다른 요청)');
  if (c.origin !== want.origin) throw new Error('다른 화면에서 온 확인이에요');
}
function checkAuth(ad, rpId) {
  if (!crypto.timingSafeEqual(ad.rpIdHash, crypto.createHash('sha256').update(rpId).digest())) throw new Error('다른 주소의 패스키예요');
  if (!ad.up || !ad.uv) throw new Error('Face ID(또는 기기 암호) 확인이 없었어요');
}

/** 등록: navigator.credentials.create의 결과 → 저장할 패스키 { id, jwk, signCount } */
function register(body, want) {
  const raw = b64(body.clientDataJSON);
  client(raw, 'webauthn.create', want);
  const att = cbor(b64(body.attestationObject)).value;
  if (!(att instanceof Map)) throw new Error('attestationObject를 읽지 못했어요');
  const ad = authData(att.get('authData'));
  checkAuth(ad, want.rpId);
  if (!ad.credId) throw new Error('자격 정보가 없어요');
  const jwk = coseToJwk(ad.cose);
  crypto.createPublicKey({ key: jwk, format: 'jwk' }); // 곡선 위의 점인지
  return { id: ad.credId.toString('base64url'), jwk, signCount: ad.signCount };
}

/** 확인: navigator.credentials.get의 결과를 저장한 패스키로 검사 → 새 signCount */
function assert(body, want, pk) {
  if (String(body.id || '') !== pk.id) throw new Error('이 기기의 패스키가 아니에요');
  const raw = b64(body.clientDataJSON), adRaw = b64(body.authenticatorData);
  client(raw, 'webauthn.get', want);
  const ad = authData(adRaw);
  checkAuth(ad, want.rpId);
  const data = Buffer.concat([adRaw, crypto.createHash('sha256').update(raw).digest()]);
  const key = crypto.createPublicKey({ key: pk.jwk, format: 'jwk' });
  if (!crypto.verify('sha256', data, { key, dsaEncoding: 'der' }, b64(body.signature))) throw new Error('서명이 맞지 않아요');
  // 서명 횟수: Apple 패스키는 늘 0이라 둘 다 0이면 넘어간다. 숫자가 있는데 늘지 않았으면 복제된 키일 수 있다
  if ((ad.signCount || pk.signCount) && ad.signCount <= pk.signCount) throw new Error('서명 횟수가 맞지 않아요');
  return ad.signCount;
}

module.exports = { cbor, authData, coseToJwk, register, assert };
