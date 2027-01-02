/** [N127 R248] WebAuthn 选项纯函数 + 可发现凭据 userHandle 校验单测 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const {
  normalizeResidentKey, normalizeUserVerification,
  registrationOptions, assertionOptions, verifyAssertion,
} = require('../../scripts/webauthn-lib.js');

test('webauthn [N127 R248]: residentKey/userVerification 归一', () => {
  assert.equal(normalizeResidentKey('required'), 'required');
  assert.equal(normalizeResidentKey(' Preferred '), 'preferred');
  assert.equal(normalizeResidentKey('discouraged'), 'discouraged');
  assert.equal(normalizeResidentKey('bogus'), 'preferred');
  assert.equal(normalizeResidentKey('bogus', 'required'), 'required');
  assert.equal(normalizeResidentKey(undefined, 'required'), 'required');
  assert.equal(normalizeResidentKey(undefined, 'nope'), 'preferred');
  assert.equal(normalizeUserVerification('required'), 'required');
  assert.equal(normalizeUserVerification('DISCOURAGED'), 'discouraged');
  assert.equal(normalizeUserVerification('x', 'required'), 'required');
  assert.equal(normalizeUserVerification(null), 'preferred');
});

test('webauthn [N127 R248]: registrationOptions/assertionOptions 形状', () => {
  const ro = registrationOptions({ rpId: 'lan.example', rpName: 'LSM', challenge: 'ch1', userId: 'lan', userName: 'owner', displayName: 'Owner' });
  assert.equal(ro.publicKey.challenge, 'ch1');
  assert.equal(ro.publicKey.rp.id, 'lan.example');
  assert.equal(ro.publicKey.rp.name, 'LSM');
  assert.equal(ro.publicKey.user.id, 'lan');
  assert.equal(ro.publicKey.user.name, 'owner');
  assert.equal(ro.publicKey.user.displayName, 'Owner');
  assert.deepEqual(ro.publicKey.pubKeyCredParams, [{ type: 'public-key', alg: -7 }]);
  assert.equal(ro.publicKey.authenticatorSelection.residentKey, 'required');
  assert.equal(ro.publicKey.authenticatorSelection.requireResidentKey, true);
  assert.equal(ro.publicKey.attestation, 'none');
  const ro2 = registrationOptions({ rpId: 'r', challenge: 'c', userId: 'u', userName: 'n', residentKey: 'preferred' });
  assert.equal(ro2.publicKey.authenticatorSelection.residentKey, 'preferred');
  assert.equal(ro2.publicKey.authenticatorSelection.requireResidentKey, false);
  assert.equal(ro2.publicKey.user.displayName, 'n');
  assert.throws(() => registrationOptions({ rpId: 'r', challenge: 'c', userId: 'u' }), /缺少/);
  assert.throws(() => registrationOptions({ rpId: 'r', userId: 'u', userName: 'n' }), /缺少/);

  const ao = assertionOptions({ rpId: 'lan.example', challenge: 'ch2' });
  assert.equal(ao.publicKey.challenge, 'ch2');
  assert.equal(ao.publicKey.rpId, 'lan.example');
  assert.deepEqual(ao.publicKey.allowCredentials, []);
  assert.equal(ao.publicKey.userVerification, 'preferred');
  const ao2 = assertionOptions({ rpId: 'r', challenge: 'c', discoverable: false, allowCredentials: ['id1', '', 'id2'], userVerification: 'required' });
  assert.deepEqual(ao2.publicKey.allowCredentials, [{ type: 'public-key', id: 'id1' }, { type: 'public-key', id: 'id2' }]);
  assert.equal(ao2.publicKey.userVerification, 'required');
  assert.throws(() => assertionOptions({ rpId: 'r' }), /缺少/);
});

function signAssertion({ rpId = 'lan.example', challenge, clientChallenge, signCount = 1, tamper = false } = {}) {
  /* [B11/SOL-101] 真实 WebAuthn 编码：服务端挑战为 32 字节随机数的 base64url，clientData.challenge 同为原始字节 base64url（非原样乱塞非规范字符串） */
  const ch = challenge || crypto.randomBytes(32).toString('base64url');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
  const authData = Buffer.alloc(37);
  rpIdHash.copy(authData, 0);
  authData[32] = 0x01;
  authData.writeUInt32BE(signCount, 33);
  const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: clientChallenge !== undefined ? clientChallenge : ch, origin: `https://${rpId}`, crossOrigin: false }), 'utf8');
  const clientHash = crypto.createHash('sha256').update(clientData).digest();
  let sig = crypto.sign('sha256', Buffer.concat([authData, clientHash]), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  if (tamper) sig = Buffer.from(sig).fill(0);
  return {
    spkiB64: spki.toString('base64'),
    authenticatorDataB64: authData.toString('base64url'),
    clientDataJSONB64: clientData.toString('base64url'),
    signatureB64: sig.toString('base64url'),
    expectedChallenge: ch,
  };
}

test('webauthn [N127 R248]: verifyAssertion 验签/counter/userHandle 绑定与真实编码正负例', () => {
  const CH = crypto.randomBytes(32).toString('base64url');   /* 真实 32 字节随机挑战的 base64url */
  const UH = crypto.randomBytes(16).toString('base64url');   /* 真实 16 字节用户句柄的 base64url */
  const base = signAssertion({ challenge: CH });
  const ok = verifyAssertion({ ...base, expectedChallenge: CH, rpId: 'lan.example', prevCount: 0, userHandle: UH, expectedUserHandle: UH });
  assert.equal(ok.ok, true);
  assert.equal(ok.signCount, 1);
  assert.equal(verifyAssertion({ ...base, expectedChallenge: CH, rpId: 'lan.example', prevCount: 1 }).error, 'signCount 未递增（疑似重放）');
  assert.equal(verifyAssertion({ ...base, expectedChallenge: CH, rpId: 'lan.example', prevCount: 0, userHandle: 'u2', expectedUserHandle: UH }).error, 'userHandle 不匹配');
  assert.equal(verifyAssertion({ ...base, expectedChallenge: CH, rpId: 'lan.example', prevCount: 0, userHandle: UH }).ok, true);
  assert.equal(verifyAssertion({ ...base, expectedChallenge: crypto.randomBytes(32).toString('base64url'), rpId: 'lan.example' }).error, 'challenge 不匹配', '另一随机 challenge 被拒');
  assert.equal(verifyAssertion({ ...base, expectedChallenge: CH, rpId: 'other.example' }).error, 'rpIdHash 不匹配');
  assert.equal(verifyAssertion({ ...signAssertion({ challenge: CH, tamper: true }), expectedChallenge: CH, rpId: 'lan.example' }).error, '签名验证失败');
  const zero = verifyAssertion({ ...signAssertion({ challenge: CH, signCount: 0 }), expectedChallenge: CH, rpId: 'lan.example', prevCount: 99 });
  assert.equal(zero.ok, false);   /* [B05 SOL-098] prevCount>0 时 signCount=0 回退必须拒绝（原断言锁错放行） */
  assert.match(String(zero.error), /signCount/);
  assert.equal(verifyAssertion({ ...signAssertion({ challenge: CH, signCount: 0 }), expectedChallenge: CH, rpId: 'lan.example', prevCount: 0 }).ok, true);

  /* [B11/SOL-101] 反例：把服务端 base64url 字符串当原始字节再做 base64url（双重编码）必须判 challenge 不匹配，不能假绿通过 */
  const doubleEncoded = Buffer.from(CH, 'utf8').toString('base64url');
  const badEnc = verifyAssertion({ ...signAssertion({ challenge: CH, clientChallenge: doubleEncoded }), expectedChallenge: CH, rpId: 'lan.example' });
  assert.equal(badEnc.ok, false, '双重编码 challenge（把编码字符串当原始字节）必须拒绝');
  assert.equal(badEnc.error, 'challenge 不匹配');
});
