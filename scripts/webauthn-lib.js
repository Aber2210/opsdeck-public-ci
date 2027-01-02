/** [v13.1] WebAuthn 断言服务端验签（纯函数）：ES256 / P-256、raw r||s→DER、counter 防重放。
 *  信任前提：注册经 PIN 门（LAN 通道），此处只验“该密钥在场且非重放”。
 *  [N127 R248] 增 residentKey 归一、注册/断言选项形状生成与可发现凭据 userHandle 校验。 */
const crypto = require('crypto');
const RK_VALUES = ['discouraged', 'preferred', 'required'];
const UV_VALUES = ['required', 'preferred', 'discouraged'];
function normalizeResidentKey(v, dflt = 'preferred') {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return RK_VALUES.includes(s) ? s : (RK_VALUES.includes(dflt) ? dflt : 'preferred');
}
function normalizeUserVerification(v, dflt = 'preferred') {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return UV_VALUES.includes(s) ? s : (UV_VALUES.includes(dflt) ? dflt : 'preferred');
}
function registrationOptions({ rpId, rpName = 'OpsDeck', challenge, userId, userName, displayName, residentKey = 'required', userVerification = 'preferred', timeout = 60000 } = {}) {
  if (!rpId || !challenge || !userId || !userName) throw new Error('registrationOptions: 缺少 rpId/challenge/userId/userName');
  const rk = normalizeResidentKey(residentKey, 'required');
  const uv = normalizeUserVerification(userVerification);
  return {
    publicKey: {
      challenge: String(challenge),
      rp: { id: String(rpId), name: String(rpName) },
      user: { id: String(userId), name: String(userName), displayName: String(displayName || userName) },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: { residentKey: rk, requireResidentKey: rk === 'required', userVerification: uv },
      attestation: 'none',
      timeout: Number(timeout) > 0 ? Number(timeout) : 60000,
    },
  };
}
function assertionOptions({ rpId, challenge, discoverable = true, allowCredentials = [], userVerification = 'preferred', timeout = 60000 } = {}) {
  if (!rpId || !challenge) throw new Error('assertionOptions: 缺少 rpId/challenge');
  const list = discoverable ? [] : (Array.isArray(allowCredentials) ? allowCredentials : [])
    .filter(id => typeof id === 'string' && id)
    .map(id => ({ type: 'public-key', id }));
  return {
    publicKey: {
      challenge: String(challenge),
      rpId: String(rpId),
      allowCredentials: list,
      userVerification: normalizeUserVerification(userVerification),
      timeout: Number(timeout) > 0 ? Number(timeout) : 60000,
    },
  };
}
function parseAuthData(buf) {
  if (!buf || buf.length < 37) throw new Error('authData 过短');
  return { rpIdHash: buf.subarray(0, 32).toString('hex'), flags: buf[32], signCount: buf.readUInt32BE(33) };
}
function derSigToRaw(sig) {          /* [v15] DER 容错：Node 默认 dsaEncoding='der' 的调用方也能验（真实认证器恒 raw） */
  /* [N165] 64 字节恒为 ES256 raw(P1363)（合法 P-256 DER 长度 68~72B 不可能为 64B），严禁因 raw 首字节恰为 0x30 误判走 DER 解析 */
  if (sig.length === 64 || sig[0] !== 0x30) return Buffer.from(sig);
  let i = 2;
  if (sig[i++] !== 0x02) throw new Error('DER r 非整数');
  const rl = sig[i++]; const r = sig.subarray(i, i + rl); i += rl;
  if (sig[i++] !== 0x02) throw new Error('DER s 非整数');
  const sl = sig[i++]; const s = sig.subarray(i, i + sl);
  const trim = b => { let a = 0; while (a < b.length - 1 && b[a] === 0) a++; return b.subarray(a); };
  const pad = b => b.length === 32 ? Buffer.from(b) : Buffer.concat([Buffer.alloc(32 - b.length), b]);
  const out = Buffer.concat([pad(trim(r)), pad(trim(s))]);
  if (out.length !== 64) throw new Error('DER→raw 转换失败');
  return out;
}
function rawSigToDer(sig) {
  if (sig.length !== 64) throw new Error('签名长度非 64（非 ES256 raw）');
  /* [N165] 先剥离已有前导 0x00 再按最高位补符号零：避免 r/s 首字节为 0x00 时产生非最简 DER INTEGER（OpenSSL 验签拒收导致偶发验签失败） */
  const enc = b => { let x = Buffer.from(b); let k = 0; while (k < x.length - 1 && x[k] === 0) k++; x = x.subarray(k); return (x[0] & 0x80) ? Buffer.concat([Buffer.from([0]), x]) : Buffer.from(x); };
  const r = enc(sig.subarray(0, 32)), s = enc(sig.subarray(32));
  return Buffer.concat([Buffer.from([0x30, r.length + s.length + 4, 0x02, r.length]), r, Buffer.from([0x02, s.length]), s]);
}
function verifyAssertion({ spkiB64, authenticatorDataB64, clientDataJSONB64, signatureB64, expectedChallenge, rpId, prevCount, userHandle, expectedUserHandle, expectedOrigin, expectedType = 'webauthn.get', requireUV = false }) {
  try {
    const authData = Buffer.from(authenticatorDataB64, 'base64url');
    const parsed = parseAuthData(authData);
    if (!(parsed.flags & 0x01)) return { ok: false, error: 'user-present 标志未置位' };
    if (requireUV && !(parsed.flags & 0x04)) return { ok: false, error: 'user-verification 标志未置位' };
    if (parsed.rpIdHash !== crypto.createHash('sha256').update(String(rpId)).digest('hex')) return { ok: false, error: 'rpIdHash 不匹配' };
    const clientRaw = Buffer.from(clientDataJSONB64, 'base64url');
    const client = JSON.parse(clientRaw.toString('utf8'));
    if (client.crossOrigin === true) return { ok: false, error: 'crossOrigin 不被允许' };
    /* [B05/SOL-068] 仪式类型与来源校验（expectedOrigin 非空时强比对 client.origin） */
    if (client.type !== (expectedType || 'webauthn.get')) return { ok: false, error: 'clientData type 不匹配' };
    if (expectedOrigin && String(client.origin || '') !== String(expectedOrigin)) return { ok: false, error: 'origin 不匹配' };
    /* [B05/SOL-031] challenge 编码归一（base64 与 base64url 去填充同字节比较），兼容旧标准 base64 存量挑战与浏览器 b64u client.challenge */
    const normB64 = s => String(s == null ? '' : s).replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
    if (!client.challenge || !expectedChallenge || normB64(client.challenge) !== normB64(expectedChallenge)) return { ok: false, error: 'challenge 不匹配' };
    /* [N127 R248] 可发现凭据：断言携带的 userHandle 必须与凭据登记的 userHandle 一致 */
    if (expectedUserHandle && String(userHandle || '') !== String(expectedUserHandle)) return { ok: false, error: 'userHandle 不匹配' };   /* [B05/SOL-098] expected 非空而实参为空也拒 */
    /* counter：恒 0 的认证器放行（无计数器，如实标注）；>0 必须严格递增 */
    /* [B05/SOL-098] prevCount>0 的凭据出现 signCount 回退到 0 或非递增一律拒绝；仅 prevCount=0（未启用计数器）允许 0 */
    if ((Number(prevCount) || 0) > 0 && parsed.signCount <= (Number(prevCount) || 0)) return { ok: false, error: 'signCount 未递增（疑似重放）' };
    const key = crypto.createPublicKey({ key: Buffer.from(spkiB64, 'base64'), format: 'der', type: 'spki' });
    const clientHash = crypto.createHash('sha256').update(clientRaw).digest();
    const sig = derSigToRaw(Buffer.from(signatureB64, 'base64url'));   /* raw(64) 原样；DER 自动转 raw */
    const ok = crypto.verify('sha256', Buffer.concat([authData, clientHash]), key, rawSigToDer(sig));   /* Node 默认 dsaEncoding=der */
    return ok ? { ok: true, signCount: parsed.signCount } : { ok: false, error: '签名验证失败' };
  } catch (e) { return { ok: false, error: String(e.message || e) }; }
}
/* [N206/S5] 最小严格 CBOR 解码（仅支持定长 major 0..6 与小容量集合，防内存/越界攻击；拒绝不定长与多余尾字节由调用方核对） */
function readCborItem(buf, offset = 0, depth = 0) {
  if (!Buffer.isBuffer(buf)) throw new Error('CBOR 输入非 Buffer');
  if (depth > 16) throw new Error('CBOR 嵌套深度超限');
  if (offset >= buf.length) throw new Error('CBOR 偏移越界');
  const ib = buf[offset], major = ib >> 5, ai = ib & 31;
  let pos = offset + 1, len = 0;
  if (ai < 24) len = ai;
  else if (ai === 24) { if (pos + 1 > buf.length) throw new Error('CBOR 长度截断'); len = buf[pos]; pos += 1; }
  else if (ai === 25) { if (pos + 2 > buf.length) throw new Error('CBOR 长度截断'); len = buf.readUInt16BE(pos); pos += 2; }
  else if (ai === 26) { if (pos + 4 > buf.length) throw new Error('CBOR 长度截断'); len = buf.readUInt32BE(pos); pos += 4; }
  else throw new Error('CBOR 不支持不定长编码');
  if (major === 0) return { value: len, next: pos };
  if (major === 1) return { value: -1 - len, next: pos };
  if (major === 2 || major === 3) {
    if (len > 65536 || pos + len > buf.length) throw new Error('CBOR 字节/字符串长度越界');
    const slice = Buffer.from(buf.subarray(pos, pos + len));
    return { value: major === 2 ? slice : slice.toString('utf8'), next: pos + len };
  }
  if (major === 4) {
    if (len > 1024) throw new Error('CBOR 数组项超限');
    const arr = [];
    for (let i = 0; i < len; i++) { const r = readCborItem(buf, pos, depth + 1); arr.push(r.value); pos = r.next; }
    return { value: arr, next: pos };
  }
  if (major === 5) {
    if (len > 1024) throw new Error('CBOR 映射项超限');
    const m = new Map();
    for (let i = 0; i < len; i++) { const k = readCborItem(buf, pos, depth + 1); pos = k.next; const v = readCborItem(buf, pos, depth + 1); pos = v.next; m.set(k.value, v.value); }
    return { value: m, next: pos };
  }
  if (major === 6) { const inner = readCborItem(buf, pos, depth + 1); return { value: inner.value, next: inner.next }; }
  throw new Error('CBOR 不支持简单值/浮点类型');
}

function b64Bytes(s) {
  return Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function coseEc2ToSpki(coseMap) {
  if (!(coseMap instanceof Map)) throw new Error('COSE 公钥非 CBOR Map');
  const kty = coseMap.get(1), alg = coseMap.get(3), crv = coseMap.get(-1);
  const x = coseMap.get(-2), y = coseMap.get(-3);
  if (kty !== 2 || crv !== 1 || (alg !== undefined && alg !== -7)) throw new Error('仅支持 P-256/ES256（COSE EC2 alg=-7）公钥');
  if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw new Error('COSE x/y 坐标长度非法');
  const point = Buffer.concat([Buffer.from([4]), x, y]);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPublicKey(point);   /* OpenSSL ECDH 校验公钥点确实在 P-256 曲线上 */
  const spki = Buffer.concat([Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex'), point]);
  crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  return spki;
}

/**
 * WebAuthn 注册证明（navigator.credentials.create 响应）服务端强校验：
 *  - clientDataJSON：type === 'webauthn.create'、origin 与期望一致、challenge 与下发值一致、crossOrigin 非 true；
 *  - attestationObject/authData：rpIdHash = SHA256(rpId)、UP 与 AT 位均置位、credentialId 与请求一致；
 *  - credentialPublicKey（COSE EC2 P-256）导出 SPKI 并校验曲线合法性，若客户端同时上报 spki 必须一致；
 *  返回 { ok, spki, credentialId, signCount }（成功时服务端采用从证明提取的 spki/credentialId 入库，绝不盲信裸参数）。
 */
function verifyRegistration({ clientDataJSONB64, attestationObjectB64, expectedChallenge, rpId, expectedOrigin, credentialIdB64 = '', claimedSpkiB64 = '' } = {}) {
  try {
    if (!clientDataJSONB64 || !attestationObjectB64 || !expectedChallenge || !rpId || !expectedOrigin) {
      return { ok: false, error: '缺少 WebAuthn 注册证明必需参数' };
    }
    const client = JSON.parse(b64Bytes(clientDataJSONB64).toString('utf8'));
    if (client.type !== 'webauthn.create') return { ok: false, error: 'clientData type 非 webauthn.create' };
    if (client.crossOrigin === true) return { ok: false, error: 'crossOrigin 跨源注册拒绝' };
    if (String(client.origin || '') !== String(expectedOrigin)) return { ok: false, error: 'origin 不匹配' };
    let originUrl;
    try { originUrl = new URL(String(client.origin || '')); } catch { return { ok: false, error: 'origin 非法 URL' }; }
    if ((originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') || originUrl.username || originUrl.password) {
      return { ok: false, error: 'origin 协议非法或含凭据段' };
    }
    const originHost = originUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
    const rpNorm = String(rpId).toLowerCase().replace(/\.$/, '');
    if (!(originHost === rpNorm || (rpNorm && originHost.endsWith('.' + rpNorm)))) {
      return { ok: false, error: 'origin 主机与 rpId 不匹配（须为 rpId 或其子域）' };
    }
    const normCh = s => String(s == null ? '' : s).replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
    if (!client.challenge || !expectedChallenge || normCh(client.challenge) !== normCh(expectedChallenge)) return { ok: false, error: 'challenge 不匹配' };

    const attBuf = b64Bytes(attestationObjectB64);
    const topRes = readCborItem(attBuf, 0);
    if (topRes.next !== attBuf.length) return { ok: false, error: 'attestationObject 含多余尾部字节' };
    const top = topRes.value;
    if (!(top instanceof Map)) return { ok: false, error: 'attestationObject 非 CBOR Map' };
    const authData = top.get('authData');
    if (!Buffer.isBuffer(authData) || authData.length < 55) return { ok: false, error: 'authData 长度不足或无证明数据' };
    const expectRpHash = crypto.createHash('sha256').update(String(rpId)).digest('hex');
    if (authData.subarray(0, 32).toString('hex') !== expectRpHash) return { ok: false, error: 'rpIdHash 不匹配' };
    const flags = authData[32];
    if (!(flags & 0x01)) return { ok: false, error: 'user-present 标志未置位' };
    if (!(flags & 0x40)) return { ok: false, error: 'attested credential data 缺失（AT 位未置位）' };
    const credIdLen = authData.readUInt16BE(53);
    if (credIdLen === 0 || 55 + credIdLen >= authData.length) return { ok: false, error: '凭据 ID 长度越界' };
    const rawCredId = Buffer.from(authData.subarray(55, 55 + credIdLen));
    if (credentialIdB64 && !b64Bytes(credentialIdB64).equals(rawCredId)) return { ok: false, error: 'credentialId 与证明内凭据 ID 不一致' };
    const coseItem = readCborItem(authData, 55 + credIdLen);
    const spkiBuf = coseEc2ToSpki(coseItem.value);
    if (claimedSpkiB64 && !b64Bytes(claimedSpkiB64).equals(spkiBuf)) return { ok: false, error: '提交的 spki 与证明内公钥不一致' };
    return { ok: true, spki: spkiBuf.toString('base64'), credentialId: rawCredId.toString('base64url'), signCount: authData.readUInt32BE(33) };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}

module.exports = {
  parseAuthData, rawSigToDer, verifyAssertion, verifyRegistration, readCborItem,
  normalizeResidentKey, normalizeUserVerification, registrationOptions, assertionOptions,
};
