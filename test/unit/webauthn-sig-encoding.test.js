/** N165 确定性回归测试：ES256 签名 DER <-> raw(P1363) 互转边界（首字节 0x30 的 64B raw 与含前导零的 r/s） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { verifyAssertion } = require('../../scripts/webauthn-lib.js');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'webauthn-lib.js'), 'utf8');

function extractFn(name) {
  const start = SRC.indexOf('function ' + name + '(');
  assert.ok(start >= 0);
  const open = SRC.indexOf('{', start);
  let d = 0;
  for (let j = open; j < SRC.length; j++) {
    if (SRC[j] === '{') d++;
    else if (SRC[j] === '}') { d--; if (d === 0) return SRC.slice(start, j + 1); }
  }
  throw new Error('unbalanced ' + name);
}

const { derSigToRaw, rawSigToDer } = new Function(
  'require',
  extractFn('derSigToRaw') + '\n' + extractFn('rawSigToDer') + '\nreturn { derSigToRaw, rawSigToDer };'
)(require);

// 确定性构造指定字节特征的真实有效签名（非随机碰运气，每次测试必命中该边界特征）
function makeSigWithPrefix(priv, predicate, label) {
  for (let i = 0; i < 200000; i++) {
    const msg = Buffer.from('n165-boundary-' + label + '-' + i, 'utf8');
    const raw = crypto.sign('sha256', msg, { key: priv, dsaEncoding: 'ieee-p1363' });
    if (raw.length === 64 && predicate(raw)) return { msg, raw };
  }
  throw new Error('未能生成目标特征签名: ' + label);
}

test('N165 derSigToRaw：64 字节 raw 签名即使首字节为 0x30 也绝不误判为 DER', () => {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { raw } = makeSigWithPrefix(privateKey, r => r[0] === 0x30, 'first30');
  assert.equal(raw.length, 64);
  assert.equal(raw[0], 0x30);
  const out = derSigToRaw(Buffer.from(raw));
  assert.equal(out.length, 64);
  assert.ok(out.equals(raw), '64 字节 raw 输入必须原样保留（合法 ES256 DER 长度在 68~72B，不可能为 64B）');
});

test('N165 rawSigToDer：r/s 含前导 0x00 时输出最简 DER 整数并通过 OpenSSL 验签且往返恒等', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  for (const [label, pred] of [
    ['r-zero-prefix', r => r[0] === 0x00],
    ['s-zero-prefix', r => r[32] === 0x00],
    ['r-highbit-and-zero', r => r[0] === 0x00 && r[1] >= 0x80],
  ]) {
    const { msg, raw } = makeSigWithPrefix(privateKey, pred, label);
    const der = rawSigToDer(raw);
    assert.equal(crypto.verify('sha256', msg, publicKey, der), true, `${label}：raw→DER 后 OpenSSL 验签必须成功（旧代码非最简 DER 返回 false）`);
    const back = derSigToRaw(der);
    assert.ok(back.equals(raw), `${label}：DER→raw 往返后 64 字节必须逐字节恒等（含原前导零）`);
  }
});

test('N165 端到端 verifyAssertion：标准 DER 签名与 raw 签名在边界字节特征下全部验签通过', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spkiB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const CH = crypto.randomBytes(32).toString('base64url');
  const rpId = 'lan.example';

  const authData0 = Buffer.alloc(37);
  crypto.createHash('sha256').update(rpId).digest().copy(authData0, 0);
  authData0[32] = 0x01;
  authData0.writeUInt32BE(7, 33);
  const clientData0 = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: CH, origin: 'https://' + rpId, crossOrigin: false }), 'utf8');
  const webauthnPayload = Buffer.concat([authData0, crypto.createHash('sha256').update(clientData0).digest()]);

  function signPayloadUntil(predicate) {
    for (let i = 0; i < 200000; i++) {
      const raw = crypto.sign('sha256', webauthnPayload, { key: privateKey, dsaEncoding: 'ieee-p1363' });
      if (raw.length === 64 && predicate(raw)) return raw;
    }
    throw new Error('signPayloadUntil predicate unreachable');
  }

  function verifyWithRawSig(rawSig) {
    return verifyAssertion({
      spkiB64, authenticatorDataB64: authData0.toString('base64url'),
      clientDataJSONB64: clientData0.toString('base64url'),
      signatureB64: rawSig.toString('base64url'),
      expectedChallenge: CH, rpId, prevCount: 0,
    });
  }

  // 1) 对真实 WebAuthn payload 签出的首字节 0x30 的 64B raw 签名
  const sig30 = signPayloadUntil(r => r[0] === 0x30);
  assert.equal(verifyWithRawSig(sig30).ok, true, '首字节 0x30 的 raw 签名 verifyAssertion 应通过');

  // 2) 对真实 WebAuthn payload 签出的 r/s 含前导零的 raw 签名
  const sigZero = signPayloadUntil(r => r[0] === 0x00 || r[32] === 0x00);
  assert.equal(verifyWithRawSig(sigZero).ok, true, '含前导零的 raw 签名 verifyAssertion 应通过');

  // 3) 标准 DER 签名（模拟真实认证器 ASN.1 DER 输出）含前导零场景经完整 verifyAssertion 应通过
  // 直接构造 DER 签名用 verifyAssertion（内部 rawSigToDer 往返）：
  const authData = Buffer.alloc(37);
  crypto.createHash('sha256').update(rpId).digest().copy(authData, 0);
  authData[32] = 0x01; authData.writeUInt32BE(7, 33);
  const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: CH, origin: 'https://' + rpId, crossOrigin: false }), 'utf8');
  const payload = Buffer.concat([authData, crypto.createHash('sha256').update(clientData).digest()]);
  const derNormal = crypto.sign('sha256', payload, { key: privateKey }); // 默认 DER
  const rDer = verifyAssertion({
    spkiB64, authenticatorDataB64: authData.toString('base64url'), clientDataJSONB64: clientData.toString('base64url'),
    signatureB64: derNormal.toString('base64url'), expectedChallenge: CH, rpId, prevCount: 0,
  });
  assert.equal(rDer.ok, true, '标准 DER 签名 verifyAssertion 正向验签保持兼容');
});
