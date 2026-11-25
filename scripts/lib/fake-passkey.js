// 시험용 가짜 패스키: 진짜 패스키처럼 P-256 키로 WebAuthn 등록·확인 응답을 만든다(문이 Face ID 확인을 검사하는지 시험, 원격 접속 6-3)
'use strict';
const crypto = require('crypto');

function enc(v) {
  const head = (mt, n) => {
    if (n < 24) return Buffer.from([(mt << 5) | n]);
    if (n < 256) return Buffer.from([(mt << 5) | 24, n]);
    if (n < 65536) return Buffer.from([(mt << 5) | 25, n >> 8, n & 255]);
    const b = Buffer.alloc(5); b[0] = (mt << 5) | 26; b.writeUInt32BE(n, 1); return b;
  };
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([head(3, b.length), b]); }
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(enc)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [enc(k), enc(x)])]);
  throw new Error('못 바꾸는 값');
}
const sha = (b) => crypto.createHash('sha256').update(b).digest();

function makePasskey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { privateKey, jwk: publicKey.export({ format: 'jwk' }), credId: crypto.randomBytes(16), count: 0 };
}
function authData(pk, rpId, { uv = true, cred = false, count = 0 } = {}) {
  const flags = 0x01 | (uv ? 0x04 : 0) | (cred ? 0x40 : 0), c = Buffer.alloc(4);
  c.writeUInt32BE(count);
  const parts = [sha(rpId), Buffer.from([flags]), c];
  if (cred) {
    const cose = enc(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(pk.jwk.x, 'base64url')], [-3, Buffer.from(pk.jwk.y, 'base64url')]]));
    const n = Buffer.alloc(2); n.writeUInt16BE(pk.credId.length);
    parts.push(Buffer.alloc(16), n, pk.credId, cose);
  }
  return Buffer.concat(parts);
}
const cd = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

/** navigator.credentials.create의 결과처럼 */
function create(pk, opts, origin, o = {}) {
  const ad = authData(pk, o.rpId || opts.publicKey.rp.id, { uv: o.uv !== false, cred: true });
  return {
    id: pk.credId.toString('base64url'),
    clientDataJSON: cd('webauthn.create', o.challenge || opts.publicKey.challenge, origin).toString('base64url'),
    attestationObject: enc(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', ad]])).toString('base64url'),
  };
}
/** navigator.credentials.get의 결과처럼 */
function get(pk, opts, origin, o = {}) {
  const ad = authData(pk, o.rpId || opts.publicKey.rpId, { uv: o.uv !== false, count: o.count || 0 });
  const client = cd('webauthn.get', o.challenge || opts.publicKey.challenge, origin);
  let sig = crypto.sign('sha256', Buffer.concat([ad, sha(client)]), { key: (o.other || pk).privateKey, dsaEncoding: 'der' });
  return { id: pk.credId.toString('base64url'), clientDataJSON: client.toString('base64url'), authenticatorData: ad.toString('base64url'), signature: sig.toString('base64url') };
}

module.exports = { makePasskey, create, get };
