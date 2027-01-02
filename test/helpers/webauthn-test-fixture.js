'use strict';
/** 测试专用：WebAuthn attestation CBOR 编码与真实 P-256 密钥合成夹具（仅测试使用，不进运行闭包） */
const crypto = require('crypto');

function cborHead(major, len) {
  if (len < 24) return Buffer.from([(major << 5) | len]);
  if (len < 256) return Buffer.from([(major << 5) | 24, len]);
  if (len < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(len, 1); return b; }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(len, 1); return b;
}

function cborEncode(val) {
  if (typeof val === 'number' && Number.isInteger(val)) {
    return val >= 0 ? cborHead(0, val) : cborHead(1, -1 - val);
  }
  if (val === null || val === undefined) return Buffer.from([0xf6]);
  if (typeof val === 'boolean') return Buffer.from([val ? 0xf5 : 0xf4]);
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    const b = Buffer.from(val);
    return Buffer.concat([cborHead(2, b.length), b]);
  }
  if (typeof val === 'string') {
    const b = Buffer.from(val, 'utf8');
    return Buffer.concat([cborHead(3, b.length), b]);
  }
  if (Array.isArray(val)) return Buffer.concat([cborHead(4, val.length), ...val.map(cborEncode)]);
  const entries = val instanceof Map ? [...val.entries()] : Object.entries(val);
  const parts = [cborHead(5, entries.length)];
  for (const [k, v] of entries) parts.push(cborEncode(k), cborEncode(v));
  return Buffer.concat(parts);
}

function makeRegistrationPayload(opts = {}) {
  const {
    rpId = '127.0.0.1', challenge = crypto.randomBytes(32).toString('base64url'),
    origin = 'http://127.0.0.1:9928', keyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }),
    credIdBytes = crypto.randomBytes(16), flags = 0x41,
    clientType = 'webauthn.create', clientOrigin, clientChallenge, crossOrigin = false,
  } = opts;
  const spkiBuf = keyPair.publicKey.export({ type: 'spki', format: 'der' });
  const jwk = keyPair.publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  const coseMap = new Map([[1, 2], [3, -7], [-1, 1], [-2, x], [-3, y]]);
  const coseBytes = cborEncode(coseMap);
  const rpIdHash = crypto.createHash('sha256').update(String(rpId)).digest();
  const lenBuf = Buffer.alloc(2); lenBuf.writeUInt16BE(credIdBytes.length, 0);
  const authData = Buffer.concat([
    rpIdHash, Buffer.from([flags]), Buffer.from([0, 0, 0, 0]),
    Buffer.alloc(16, 0), lenBuf, credIdBytes, coseBytes,
  ]);
  const attObj = cborEncode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
  const clientData = Buffer.from(JSON.stringify({
    type: clientType,
    challenge: clientChallenge !== undefined ? clientChallenge : challenge,
    origin: clientOrigin !== undefined ? clientOrigin : origin,
    crossOrigin,
  }), 'utf8');
  return {
    spki: spkiBuf.toString('base64'),
    credentialId: credIdBytes.toString('base64url'),
    clientDataJSON: clientData.toString('base64url'),
    attestationObject: attObj.toString('base64url'),
    challenge,
  };
}

module.exports = { cborEncode, makeRegistrationPayload };
