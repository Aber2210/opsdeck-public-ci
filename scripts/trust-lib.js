/** [v13] Market transparency log (chained hash): shared by market-server & smoke */
const crypto = require('crypto');
const FIELDS = ['ts', 'name', 'version', 'pubkey', 'sha256', 'rotate'];
const canon = e => FIELDS.map(k => JSON.stringify(e[k] ?? null)).join(',');
const entryHash = (prev, e) => crypto.createHash('sha256').update(prev + '|' + canon(e)).digest('hex');
function appendEntry(log, raw) {
  const e = {};
  for (const k of FIELDS) e[k] = raw[k] ?? null;
  const prev = log.length ? log[log.length - 1].hash : '';
  e.prev = prev;
  e.hash = entryHash(prev, e);
  log.push(e);
  return log;
}
function verifyChain(log) {
  let prev = '';
  for (const e of log) {
    if (e.prev !== prev) return false;
    const c = {};
    for (const k of FIELDS) c[k] = e[k] ?? null;
    if (entryHash(prev, c) !== e.hash) return false;
    prev = e.hash;
  }
  return true;
}
/* [UC-009] 密钥轮换持有证明：必须由 fromPub 对应的旧私钥对固定消息签名（ed25519，base64）。
 * 公钥编码与 market-service.js rawPubToKey 完全一致：base64 raw 32 字节 + SPKI DER 前缀。 */
function makeRotationAuthPayload(from, to) {
  return Buffer.from('LSM_ROTATE|' + String(from) + '|' + String(to), 'utf8');
}
function rawEd25519Key(rawB64) {
  try {
    const raw = Buffer.from(String(rawB64 || ''), 'base64');
    if (raw.length !== 32) return null;
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
    return crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  } catch { return null; }
}
function verifyRotationAuth(fromPub, toPub, authSig) {
  try {
    if (!fromPub || !toPub || typeof authSig !== 'string' || !authSig) return false;
    const sigBuf = Buffer.from(authSig, 'base64');
    if (sigBuf.length !== 64) return false;
    const key = rawEd25519Key(fromPub);
    if (!key) return false;
    return crypto.verify(null, makeRotationAuthPayload(fromPub, toPub), key, sigBuf);
  } catch { return false; }
}
function rotationAllowed(chain, fromPub, toPub) {   /* [E-02]/[UC-009] 链完整 + from→to 记录 + 旧私钥 authSig 验签通过 */
  if (!Array.isArray(chain) || !verifyChain(chain)) return false;
  return chain.some(x => x && x.rotate && x.rotate.from === fromPub && x.rotate.to === toPub
    && verifyRotationAuth(fromPub, toPub, x.rotate.authSig));
}
module.exports = { appendEntry, verifyChain, rotationAllowed, verifyRotationAuth, makeRotationAuthPayload, entryHash };
