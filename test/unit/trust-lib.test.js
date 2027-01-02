/** [E-02] 透明链 + 密钥轮换单测（node --test）：scripts/trust-lib.js 语义锁 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { appendEntry, verifyChain, rotationAllowed, verifyRotationAuth, makeRotationAuthPayload } = require('../../scripts/trust-lib.js');

test('appendEntry/verifyChain: 合法链通过', () => {
  const log = [];
  appendEntry(log, { ts: 1, name: 'a', version: '1', pubkey: 'k', sha256: 'h1' });
  appendEntry(log, { ts: 2, name: 'b', version: '1', pubkey: 'k', sha256: 'h2' });
  assert.equal(verifyChain(log), true);
});

test('verifyChain: 篡改检测', () => {
  const log = [];
  appendEntry(log, { ts: 1, name: 'a', version: '1', pubkey: 'k', sha256: 'h1' });
  appendEntry(log, { ts: 2, name: 'b', version: '1', pubkey: 'k', sha256: 'h2' });
  const tampered = JSON.parse(JSON.stringify(log));
  tampered[0].name = 'evil';
  assert.equal(verifyChain(tampered), false);
});

test('rotationAllowed: 仅登记的 from→to 且附旧私钥有效 authSig 放行（UC-009）', () => {
  const kp1 = crypto.generateKeyPairSync('ed25519');
  const kp2 = crypto.generateKeyPairSync('ed25519');
  const pub = kp => crypto.createPublicKey(kp.privateKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  const k1 = pub(kp1), k2 = pub(kp2);
  const authSig = crypto.sign(null, makeRotationAuthPayload(k1, k2), kp1.privateKey).toString('base64');
  assert.equal(verifyRotationAuth(k1, k2, authSig), true);

  const log = [];
  appendEntry(log, { ts: 1, name: 'a', version: '1', pubkey: 'k1', sha256: 'h1' });
  appendEntry(log, { ts: 2, name: 'a', version: '2', pubkey: k2, sha256: 'h2', rotate: { from: k1, to: k2, authSig } });
  assert.equal(rotationAllowed(log, k1, k2), true);
  assert.equal(rotationAllowed(log, k1, 'other-to'), false);
  assert.equal(rotationAllowed(null, k1, k2), false);

  // 安全收紧：仅有 from→to 无 authSig（或链哈希被破坏）一律拒绝
  const noSig = [];
  appendEntry(noSig, { ts: 2, name: 'a', version: '2', pubkey: k2, sha256: 'h2', rotate: { from: k1, to: k2 } });
  assert.equal(rotationAllowed(noSig, k1, k2), false);
  assert.equal(verifyRotationAuth(k1, k2, 'not-base64-sig'), false);
});
