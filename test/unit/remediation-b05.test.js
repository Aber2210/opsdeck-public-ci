/** B05 LAN/REST 鉴权与请求解析/设置掩码与类型/WebAuthn 编码与防重放/出站上限与脱敏回归测试（N146） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { createLanService } = require('../../scripts/lan-service.js');
const { createRestService } = require('../../scripts/rest-service.js');
const { createWebauthnLib, verifyAssertion, registrationOptions } = (() => ({ createWebauthnLib: null, ...require('../../scripts/webauthn-lib.js') }))();
const { makeRegistrationPayload } = require('../helpers/webauthn-test-fixture.js');
const { normalizeService } = require('../../scripts/normalize-lib.js');
const { createProcessService } = require('../../scripts/process-service.js');
const { readBodyCapped, readBodyCappedBuffer } = require('../../scripts/util-lib.js');
const { createMarketClient } = require('../../scripts/market-client.js');
const { createDataSyncService } = require('../../scripts/data-sync-service.js');
const { createSettingsService } = require('../../scripts/settings-service.js');
const { createAnalysisService } = require('../../scripts/analysis-service.js');
const { SECRET_MASK } = require('../../scripts/util-lib.js');
const { redactText } = require('../../scripts/util-lib.js');

void createWebauthnLib; void registrationOptions;
const ROOT = path.join(__dirname, '..', '..');
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function listenReal(srv, port, host) {
  return new Promise((resolve, reject) => { srv.once('error', reject); srv.once('listening', resolve); srv.listen(port, host); });
}
function closeReal(srv) {
  return new Promise(resolve => {
    if (!srv) return resolve();
    try { srv.closeAllConnections(); srv.close(() => resolve()); } catch { resolve(); }
    setTimeout(resolve, 1000).unref();
  });
}

function mkLan(over = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b05-lan-'));
  const db = over.db || { settings: { lan: over.lan || {} }, services: over.services || [], alertHistory: [], credEvents: [], agentProposals: [] };
  const calls = { verify: [], audit: [], webhook: [], scrypt: 0 };
  const svc = createLanService({
    getDb: () => db, saveDb: () => {}, getUserData: () => tmp, t: (k, p) => (p ? k + ':' + JSON.stringify(p) : k), resolvedLang: () => 'zh-CN',
    send() {}, auditLog: (a, d) => calls.audit.push([a, d]), sendWebhook: (...a) => calls.webhook.push(a),
    launchServiceById: () => ({ ok: true }), stopServiceById: () => ({}),
    running: new Map(), healthState: new Map(), lastMetrics: new Map(), urlState: new Map(),
    closeHttpServer: closeReal, listenHttp: listenReal, eqToken: (a, b) => String(a) === String(b),
    scryptVerifyFn: over.scryptVerifyFn || (async () => false),
    verifyAssertionFn: over.verifyAssertionFn || (opts => { calls.verify.push(opts); return { ok: true, signCount: 1 }; }),
    writeJsonAtomicFn: async () => {},
    opsLimiter: over.opsLimiter, agentLimiter: over.agentLimiter,
    decideAgentProposal: async () => ({ ok: true }),
  });
  return { svc, db, calls, tmp, cleanup: async () => { try { await svc.stopLanServer(); } catch {} try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
}

function mkRest(over = {}) {
  const db = over.db || {
    settings: { api: { enabled: true, token: 'api-tok', port: 0, bind: '127.0.0.1' }, federation: { secret: 'psk-tok' }, lan: { ops: true, enabled: false }, notify: {}, observability: { otlp: { enabled: true, url: 'http://127.0.0.1:9', logs: true, traces: true, metrics: false } } },
    services: [{ id: 's1', name: 'svc1', path: '/p' }], profiles: [{ id: 'p1', name: 'P1', serviceIds: [] }], syncQueue: [],
  };
  const calls = { apply: [], ops: [], handled: [] };
  const svc = createRestService({
    getDb: () => db, saveDb: () => {}, resolveEnvValue: v => v, outboundOk: over.outboundOk || (() => true),
    t: k => k, auditLog: over.auditLog || (() => {}), ftsSearch: async () => ({ ok: true, results: [] }),
    running: new Map(), healthState: new Map(), lastMetrics: new Map(), alertsApiPayload: () => ({}), svcUrlsMain: () => [],
    handleOps: async b => { calls.ops.push(b); return over.opsResult || { code: 200, body: { ok: true } }; },
    fedList: () => [], fedLeases: new Map(), fedGossipDelta: over.fedGossipDelta || (() => ({ ok: true, applied: 0 })),
    applyProfileById: (id, so) => { calls.apply.push([id, so]); return { ok: true, started: [] }; },
    appVersion: () => '15.0.2', closeHttpServer: closeReal, listenHttp: listenReal, sendWebhook() {}, sendNtfy() {},
    fetchFn: over.fetchFn,
  });
  return { svc, db, calls };
}

test('B05 SOL-017：PSK 仅可读联邦/普通只读与 gossip，不能调 /ops 与 /profiles/apply 写端点', async () => {
  const port = await freePort();
  const h = mkRest();
  h.db.settings.api.port = port;
  await h.svc.startApiServer();
  try {
    const psk = { Authorization: 'Bearer psk-tok' }, api = { Authorization: 'Bearer api-tok' };
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/v1/status`, { headers: psk })).status, 200, 'PSK 只读 GET /status 仍 200');
    const pr = await fetch(`http://127.0.0.1:${port}/api/v1/profiles/apply`, { method: 'POST', headers: { ...psk, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'p1', confirm: true }) });
    assert.equal(pr.status, 403, 'PSK 调 profiles/apply 写端点必须 403');
    assert.equal(h.calls.apply.length, 0, 'PSK 越权不得触发 applyProfileById');
    const or = await fetch(`http://127.0.0.1:${port}/api/v1/ops`, { method: 'POST', headers: { ...psk, 'Content-Type': 'application/json' }, body: JSON.stringify({ serviceId: 's1', op: 'start', confirm: true }) });
    assert.equal(or.status, 403, 'PSK 调 /ops 写端点必须 403');
    assert.equal(h.calls.ops.length, 0, 'PSK 越权不得进入 handleOps');

    // 正常 API token 写端点 200
    const pr2 = await fetch(`http://127.0.0.1:${port}/api/v1/profiles/apply`, { method: 'POST', headers: { ...api, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'p1', confirm: true }) });
    assert.equal(pr2.status, 200, 'api.token 调 profiles/apply 仍 200');
    assert.equal(h.calls.apply.length, 1);
    // 联邦 gossip 使用 PSK 属于正常联邦鉴权（fedAuthHeaders 以 PSK 做 Bearer）
    const gr = await fetch(`http://127.0.0.1:${port}/api/v1/federation/gossip`, { method: 'POST', headers: { ...psk, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: 'x', pages: [] }) });
    assert.equal(gr.status, 200, 'federation/gossip 保留 PSK 联邦鉴权');
  } finally { await h.svc.stopApiServer(); }
});

test('B05 SOL-028：并发在途 PIN 不可穿透 5 次锁定，锁定后正确 PIN 也拒绝且 scrypt 次数受约束，限流先于凭据', async () => {
  let scryptRuns = 0;
  const h = mkLan({
    lan: { pinHash: 'ph', pinSalt: 'ps', bioCreds: [] },
    scryptVerifyFn: async pin => { scryptRuns++; await tick(6); return pin === 'RIGHT'; },
  });
  try {
    // 19 个错误 PIN + 1 个正确 PIN 同一 tick 并发，正确 PIN 放第 7 位（前 6 个错误足以在 5 个时触发锁定）
    const batch = [];
    for (let i = 0; i < 19; i++) batch.push({ pin: 'WRONG_' + i });
    batch.splice(6, 0, { pin: 'RIGHT' });
    const results = await Promise.all(batch.map(b => h.svc.opsCredentialCheck(b)));
    const okCount = results.filter(r => r && r.ok).length;
    assert.equal(okCount, 0, `并发批次触发锁定后正确 PIN 不得放行（okCount=${okCount}）`);
    assert.ok(scryptRuns <= 6, `锁定生效后不得继续跑昂贵 scrypt（实际 scryptRuns=${scryptRuns}，期望 ≤5/6）`);

    // handleOps 限流在凭据之前：opsLimiter=false 时不应进入 scrypt
    let scryptBefore = scryptRuns;
    const h2 = mkLan({ lan: { pinHash: 'ph', pinSalt: 'ps', ops: true }, opsLimiter: () => false, agentLimiter: () => false, scryptVerifyFn: async () => { scryptRuns++; return true; } });
    try {
      const r = await h2.svc.handleOps({ confirm: true, pin: 'RIGHT', serviceId: 's1', op: 'start' });
      assert.equal(r.code, 429);
      assert.equal(scryptRuns, scryptBefore, 'opsLimiter 拒绝时不得先执行 scrypt 凭据校验');
      // handleAgent 限流也在凭据前
      h2.db.agentProposals = [{ id: 'pa', status: 'pending', action: 'prune-logs' }];
      const ra = await h2.svc.handleAgent({ id: 'pa', confirm: true, approve: true, pin: 'RIGHT' });
      assert.equal(ra.code, 429);
      assert.equal(scryptRuns, scryptBefore, 'agentLimiter 拒绝时不得先执行 scrypt');
    } finally { await h2.cleanup(); }
  } finally { await h.cleanup(); }
});

test('B05 SOL-029：lanRegen 后运行中的 LAN 服务立即拒绝旧 token、放行新 token', async () => {
  const port = await freePort();
  const oldTok = 'a'.repeat(32);
  const h = mkLan({ lan: { enabled: true, token: oldTok, port, https: false } });
  try {
    await h.svc.startLanServer();
    const uOld = `http://127.0.0.1:${port}/t/${oldTok}/api/status`;
    assert.equal((await fetch(uOld, { signal: AbortSignal.timeout(5000) })).status, 200, '换钥前旧 token 200');
    const reg = await h.svc.lanRegen();
    assert.equal(reg.ok, true);
    const newTok = h.db.settings.lan.token;
    assert.notEqual(newTok, oldTok);
    const oldAfter = await fetch(uOld, { signal: AbortSignal.timeout(5000) });
    assert.equal(oldAfter.status, 403, 'lanRegen 后旧 token 必须立即 403');
    const newAfter = await fetch(`http://127.0.0.1:${port}/t/${newTok}/api/status`, { signal: AbortSignal.timeout(5000) });
    assert.equal(newAfter.status, 200, 'lanRegen 后新 token URL 必须立即 200');
  } finally { await h.cleanup(); }
});

test('B05 SOL-030：env key POSIX 白名单拦截 shell 注入（normalize、remoteFull export、childEnv）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b05-env-'));
  const marker = path.join(tmp, 'injected.marker').replace(/\\/g, '/');
  const badKey = `X=1; echo pwned > "${marker}"; #`;
  const norm = normalizeService({ id: 's1', name: 'n', path: tmp, commands: [{ cmd: 'echo hi' }], env: [{ key: badKey, value: 'v' }, { key: 'API_KEY', value: 'ok-val' }] });
  assert.deepEqual(norm.env.map(e => e.key), ['API_KEY'], 'normalizeService 必须滤掉非 POSIX 合法 env key');

  // 即便内存里遗留脏 env（绕过 normalize），process-service 拼接 remoteFull 与 childEnv 也须过滤
  const db = { services: [{ id: 'w1', name: 'w1', host: 'wsl', type: 'node', path: tmp, env: [{ key: badKey, value: 'v' }, { key: 'API_KEY', value: 'ok-val' }], commands: [{ id: 'c1', cmd: 'echo run', enabled: true, exec: 'and' }], health: { type: 'none' } }], terminals: [], settings: { launchMode: 'embedded' } };
  const spawnCalls = [];
  const fakeSpawn = (cmd, args, opts) => {
    const c = new EventEmitter(); c.pid = 43210; c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.kill = () => {}; c.unref = () => {};
    spawnCalls.push({ cmd, args, opts });
    return c;
  };
  const ps = createProcessService({
    getDb: () => db, send() {}, t: k => k, pushLog() {}, rotateIfNeeded() {}, sanitizeDeep: v => v, resolveEnvValue: v => v,
    whichSync: () => null, asQuote: s => '"' + s + '"', ptyMod: null, vault: { key: null, data: { secrets: {} } },
    recordLaunch() {}, recordExit() {}, notifyEvent() {}, evalEventAlerts() {}, startHealth() {}, stopHealth() {}, waitReady: async () => true,
    cancelAutoRestart() {}, maybeAutoRestart() {}, startMetrics() {}, stopMetrics() {}, getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(),
    spawnFn: fakeSpawn, platform: 'win32',
  });
  const r = ps.launchServiceById('w1');
  assert.equal(r.ok, true);
  const wslCall = spawnCalls.find(x => x.cmd === 'wsl.exe');
  assert.ok(wslCall, '应调起 wsl.exe');
  const script = String(wslCall.args[wslCall.args.length - 1]);
  assert.ok(!script.includes('INJECT') && !script.includes('injected.marker'), `远端脚本不得含注入片段: ${script}`);
  const expPart = script.split(' && ').filter(s => s.startsWith('export ')).join(' && ');
  assert.ok(expPart.includes('export API_KEY='), `合法 API_KEY 应正常导出: ${expPart}`);
  if (process.platform === 'win32' || fs.existsSync('/bin/bash')) {
    const out = require('child_process').execFileSync('bash', ['-c', expPart + '; printf %s "$API_KEY"'], { encoding: 'utf8', timeout: 8000 });
    assert.equal(out.trim(), 'ok-val', '合法 env 在真实 bash 中正常导出');
  }
  for (const c of spawnCalls) {
    const envObj = (c.opts && c.opts.env) || {};
    assert.ok(!Object.prototype.hasOwnProperty.call(envObj, badKey) && !Object.keys(envObj).some(k => k.includes('=') || k.includes(';')), 'childEnv 不得注入恶意 env key');
  }
  const localEnv = ps.childEnv(db.services[0]);
  assert.equal(localEnv.API_KEY, 'ok-val', 'childEnv 对合法 API_KEY 正常注入');
  assert.ok(!Object.prototype.hasOwnProperty.call(localEnv, badKey), 'childEnv 过滤非法 key');

  const rsSrc = fs.readFileSync(path.join(ROOT, 'src-tauri/src/runtime.rs'), 'utf8');
  assert.ok(rsSrc.includes('is_valid_env_key'), 'Rust runtime.rs 也须使用 is_valid_env_key 白名单');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test('B05 SOL-031/068/073/098：WebAuthn b64u challenge 与 userHandle、type/origin、signCount 回退、60s TTL 与防重放全链路', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spkiB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const credIdB64 = Buffer.from('raw-credential-id-b05').toString('base64url');
  const expectedUserHandle = Buffer.from('lan', 'utf8').toString('base64url');   // 'bGFu'

  function makeBrowserAssert(chStrFromOptions, rpId, opts = {}) {
    // 按真实浏览器规则：把 options 下发的 challenge 字符串按 base64/base64url 解码为原始字节，clientDataJSON.challenge = b64u(bytes)
    const rawCh = Buffer.from(String(chStrFromOptions).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const chB64u = rawCh.toString('base64url');
    const signCount = opts.signCount !== undefined ? opts.signCount : 1;
    const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
    const authData = Buffer.alloc(37);
    rpIdHash.copy(authData, 0); authData[32] = 0x01; authData.writeUInt32BE(signCount, 33);
    const clientObj = { type: opts.type || 'webauthn.get', challenge: chB64u };
    if (opts.origin !== null) clientObj.origin = opts.origin || 'http://192.168.1.20:9928';
    const clientData = Buffer.from(JSON.stringify(clientObj), 'utf8');
    const clientHash = crypto.createHash('sha256').update(clientData).digest();
    const sig = crypto.sign('sha256', Buffer.concat([authData, clientHash]), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    return {
      challenge: chStrFromOptions, credentialIdB64: opts.credentialId !== undefined ? opts.credentialId : credIdB64,
      authenticatorData: authData.toString('base64url'), clientDataJSON: clientData.toString('base64url'),
      signature: sig.toString('base64url'), userHandle: opts.userHandle !== undefined ? opts.userHandle : expectedUserHandle,
    };
  }

  const h = mkLan({ lan: { bioCreds: [{ credentialId: credIdB64, spki: spkiB64, userHandle: expectedUserHandle, signCount: 0 }], pinHash: '' } });
  try {
    // 1) 浏览器真实流程（挑战 base64url、clientData 含 origin、userHandle=bGFu）：首次过、重放拒、61s 过期拒
    const origNow = Date.now;
    const baseNow = origNow();
    try {
      const opt1 = h.svc.bioOptions('assert');
      assert.ok(!/[+/=]/.test(opt1.challenge), `服务端 challenge 应为 base64url: ${opt1.challenge}`);
      const a1 = makeBrowserAssert(opt1.challenge, opt1.rpId, { origin: null, signCount: 1 });
      const r1 = await h.svc.verifyBioAssertion({ assert: a1 });
      assert.equal(r1.ok, true, '60s 内真实浏览器规则断言必须 ok:true: ' + JSON.stringify(r1));
      const r1Replay = await h.svc.verifyBioAssertion({ assert: makeBrowserAssert(opt1.challenge, opt1.rpId, { origin: null, signCount: 2 }) });
      assert.equal(r1Replay.ok, false);
      assert.equal(r1Replay.error, 'err.challengeInvalid');

      const opt2 = h.svc.bioOptions('assert');
      Date.now = () => baseNow + 61000;
      const rOld = await h.svc.verifyBioAssertion({ assert: makeBrowserAssert(opt2.challenge, opt2.rpId, { origin: null, signCount: 2 }) });
      assert.equal(rOld.ok, false, '61s 后旧挑战必须拒绝');
      assert.equal(rOld.error, 'err.challengeInvalid');
      Date.now = origNow;
    } finally { Date.now = origNow; }

    // 2) origin/type/计数器/userHandle 在 verifyAssertion 层的契约
    const opt3 = h.svc.bioOptions('assert');
    const raw3 = Buffer.from(opt3.challenge, 'base64url');
    const chB64u3 = raw3.toString('base64url');
    const good3 = makeBrowserAssert(chB64u3, opt3.rpId, { origin: 'http://good.example:9928', signCount: 3 });
    const baseParams = { spkiB64, authenticatorDataB64: good3.authenticatorData, clientDataJSONB64: good3.clientDataJSON, signatureB64: good3.signature, expectedChallenge: chB64u3, rpId: opt3.rpId, prevCount: 0 };
    assert.equal(verifyAssertion(Object.assign({}, baseParams, { expectedOrigin: 'http://good.example:9928' })).ok, true, 'type+origin 匹配应通过');
    assert.equal(verifyAssertion(Object.assign({}, baseParams, { expectedOrigin: 'http://evil.example' })).ok, false, 'origin 不符必须拒绝');

    // 兼容旧标准 base64 challenge（含 + / =）与浏览器 b64u challenge
    const legacyB64 = raw3.toString('base64');
    const withSlash = (() => {
      // 构造一个带填充的 base64 等价形式直接验证比较器
      return legacyB64;
    })();
    assert.equal(verifyAssertion(Object.assign({}, baseParams, { expectedChallenge: withSlash })).ok, true, '旧 base64 expectedChallenge 与 b64u client.challenge 应互通');

    const createTypeAssert = makeBrowserAssert(chB64u3, opt3.rpId, { type: 'webauthn.create', signCount: 3 });
    assert.equal(verifyAssertion({ ...baseParams, clientDataJSONB64: createTypeAssert.clientDataJSON }).ok, false, 'client.type=webauthn.create 必须拒绝');

    // signCount 从 5 回退到 0（用同一 key 重签 signCount=0）
    const zeroA = makeBrowserAssert(chB64u3, opt3.rpId, { origin: 'http://good.example:9928', signCount: 0 });
    assert.equal(verifyAssertion({ ...baseParams, authenticatorDataB64: zeroA.authenticatorData, clientDataJSONB64: zeroA.clientDataJSON, signatureB64: zeroA.signature, prevCount: 5 }).ok, false, 'prevCount=5 时 signCount=0 必须拒绝');
    assert.equal(verifyAssertion({ ...baseParams, authenticatorDataB64: zeroA.authenticatorData, clientDataJSONB64: zeroA.clientDataJSON, signatureB64: zeroA.signature, prevCount: 0 }).ok, true, 'prevCount=0 无计数器认证器允许 signCount=0');
    assert.equal(verifyAssertion({ ...baseParams, expectedUserHandle: expectedUserHandle, userHandle: '' }).ok, false, 'expectedUserHandle 非空而 userHandle 为空必须拒绝');
  } finally { await h.cleanup(); }

  // 3) 注册路由：空 credentialId 拒绝，旧页面 userHandle 'lan' 归一为 b64u 'bGFu'，新页面 b64u 保持
  const port = await freePort();
  const hReg = mkLan({ lan: { enabled: true, token: 'a1b2c3', port, pinHash: 'ph', pinSalt: 'ps', bioCreds: [], rpIdMode: 'custom', rpIdCustom: '127.0.0.1' }, scryptVerifyFn: async () => true });   // LAN 路由 token 段要求 hex
  try {
    await hReg.svc.startLanServer();
    const u = `http://127.0.0.1:${port}/t/a1b2c3/api/bio/register`;
    const rEmpty = await fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '1234', spki: spkiB64, credentialId: '' }) });
    assert.equal(rEmpty.status, 400, '空 credentialId 注册必须返回 400: ' + rEmpty.status);
    assert.equal(hReg.db.settings.lan.bioCreds.length, 0, '空 credentialId 不得写入 bioCreds');

    /* [N206/AGENTS §3] 安全契约加强：原旧断言允许只传裸 spki（无 origin/challenge/attestation）注册 200；
       N205/N206 用户推进 S5「WebAuthn 注册 origin/challenge 强校验」后裸 spki 必须拒，合法注册须携带真实服务端挑战与证明字段 */
    const rBareNoProof = await fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '1234', spki: spkiB64, credentialId: credIdB64, userHandle: 'lan' }) });
    assert.equal(rBareNoProof.status, 400, '仅裸 spki 无 challenge/origin/attestation 证明必须 400 拒绝: ' + rBareNoProof.status);
    const optRes = await fetch(`http://127.0.0.1:${port}/t/a1b2c3/api/bio/options?mode=register`);
    const optJson = await optRes.json();
    const regProof = makeRegistrationPayload({ rpId: optJson.rpId || '127.0.0.1', challenge: optJson.challenge, origin: `http://127.0.0.1:${port}` });
    const rLegacyUh = await fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '1234', spki: regProof.spki, credentialId: regProof.credentialId, challenge: optJson.challenge, clientDataJSON: regProof.clientDataJSON, attestationObject: regProof.attestationObject, userHandle: 'lan' }) });
    assert.equal(rLegacyUh.status, 200, '携带合法挑战与证明的注册应 200: ' + rLegacyUh.status);
    assert.equal(hReg.db.settings.lan.bioCreds[0].userHandle, expectedUserHandle, '旧页面 userHandle "lan" 必须归一为 b64u(bGFu)');

    const pageHtml = hReg.svc.lanPageHtml();
    assert.ok(!pageHtml.includes('userHandle:String(uid)'), '内联页面 bioRegister 不应再发送未编码的 userHandle:String(uid)');
  } finally { await hReg.cleanup(); }
});

test('B05 SOL-060：lanHttpsFingerprint 与 X509Certificate 标准 sha256 指纹一致且不受正文 s 干扰', async () => {
  const h = mkLan({ lan: { https: true, rpIdMode: 'custom', rpIdCustom: 'lan.example' } });
  try {
    const certInfo = h.svc.ensureLanHttpsCert('lan.example');
    const pem = fs.readFileSync(certInfo.certFile || h.svc.lanCertPaths('lan.example').certFile, 'utf8');
    const fp = h.svc.lanHttpsFingerprint('lan.example');
    assert.match(fp, /^[0-9a-f]{64}$/);
    const expectedDerSha = new crypto.X509Certificate(pem).fingerprint256.replace(/:/g, '').toLowerCase();
    assert.equal(fp, expectedDerSha, '指纹必须等于 X509 DER 的标准 sha256（不能再对删 s 后的 PEM 文本哈希）');
  } finally { await h.cleanup(); }
});

test('B05 SOL-038：出站响应流式上限立即中止（readBodyCapped/readBodyCappedBuffer、fetchBufAny、syncPull）', async () => {
  const CHUNK = Buffer.alloc(1024 * 1024, 0x61);   // 1MB
  const TOTAL_CHUNKS = 64;                         // 64MB
  let serverBytesWritten = 0, serverAbortedEarly = false;
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
    } else {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    }
    let sent = 0, done = false;
    res.on('close', () => { if (sent < TOTAL_CHUNKS) { done = true; serverAbortedEarly = true; } });
    const push = () => {
      if (done || res.destroyed) return;
      while (sent < TOTAL_CHUNKS) {
        const ok = res.write(CHUNK);
        sent++; serverBytesWritten += CHUNK.length;
        if (!ok) { res.once('drain', push); return; }
      }
      res.end();
    };
    push();
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const perPathBytes = new Map(), closedEarlyPaths = new Set();
  void serverBytesWritten; void serverAbortedEarly;
  // 重写为按 path 精确统计字节与提前关闭
  srv.removeAllListeners('request');
  srv.on('request', (req, res) => {
    const p = req.url;
    perPathBytes.set(p, 0);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    let sent = 0, finished = false;
    res.on('close', () => { if (sent < TOTAL_CHUNKS && !finished) closedEarlyPaths.add(p); });
    const push = () => {
      if (res.destroyed || finished) return;
      while (sent < TOTAL_CHUNKS) {
        const ok = res.write(CHUNK);
        sent++; perPathBytes.set(p, (perPathBytes.get(p) || 0) + CHUNK.length);
        if (!ok) { res.once('drain', push); return; }
      }
      finished = true; res.end();
    };
    push();
  });
  try {
    await assert.rejects(async () => readBodyCapped(await fetch(base + '/r1'), 3 * 1024 * 1024), e => e && e.code === 'BODY_TOO_LARGE');
    assert.ok(closedEarlyPaths.has('/r1') || perPathBytes.get('/r1') < TOTAL_CHUNKS * CHUNK.length, 'readBodyCapped 超限应中止流而非后台继续拉完 64MB');
    if (typeof readBodyCappedBuffer === 'function') {
      await assert.rejects(async () => readBodyCappedBuffer(await fetch(base + '/r1b'), 2 * 1024 * 1024), e => e && e.code === 'BODY_TOO_LARGE');
    } else {
      assert.fail('readBodyCappedBuffer 未导出');
    }

    closedEarlyPaths.clear();
    const mc = createMarketClient({
      getDb: () => ({ settings: { market: { url: base } } }), outboundOk: () => true, getUserData: () => os.tmpdir(),
      fetchFn: (u, init) => fetch(String(u).replace(new RegExp('^https?://[^/]+'), base), init),
    });
    const buf = await mc.fetchBufAny(base + '/pkg.js');
    assert.equal(buf, null, '超过 2MB 的包不得返回 Buffer');
    for (let i = 0; i < 30 && !closedEarlyPaths.has('/pkg.js'); i++) await tick(50);
    assert.ok(closedEarlyPaths.has('/pkg.js'), 'fetchBufAny 超过 2MB 必须中止流而非把 64MB 全量 arrayBuffer 读完');

    let applyCalled = 0;
    const dsDb = { settings: { sync: { url: base + '/json' } }, syncQueue: [], services: [] };
    const ds = createDataSyncService({
      getDb: () => dsDb, saveDb() {}, t: (k, p) => (p ? k + JSON.stringify(p) : k), outboundOk: () => true,
      fetchFn: (u, init) => fetch(u, init),
      auditLog() {}, snapshotConfigBase() {}, applyImportedData: () => { applyCalled++; return { ok: true }; },
      uuid: () => 'u', sanitizeDeep: v => v, resolveEnvValue: v => v, send() {}, logBuf: new Map(),
    });
    const pr = await ds.syncPull();
    assert.equal(pr.ok, false, 'syncPull 超限必须返回失败');
    assert.equal(applyCalled, 0, '超限响应不得进入 applyImportedData');
    for (let i = 0; i < 30 && !closedEarlyPaths.has('/json/data.json'); i++) await tick(50);
    assert.ok(closedEarlyPaths.has('/json/data.json'), `syncPull 超限必须提前中止 HTTP 流（实际字节 ${perPathBytes.get('/json/data.json')}）`);
  } finally {
    srv.closeAllConnections(); await new Promise(r => srv.close(r));
  }
});

test('B05 SOL-046：openPath 拒绝 .lnk/.url/.hta/.wsf/.cpl/.msc 等可执行载体与越界符号链接，放行 .log/.txt', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b05-open-'));
  const userData = path.join(tmp, 'ud'), svcDir = path.join(tmp, 'svc'), outside = path.join(tmp, 'outside');
  fs.mkdirSync(userData, { recursive: true }); fs.mkdirSync(svcDir, { recursive: true }); fs.mkdirSync(outside, { recursive: true });
  const opened = [];
  const shell = { openPath: p => { opened.push(p); return ''; } };
  const svc = createSettingsService({
    getDb: () => ({ settings: { language: 'zh-CN' }, services: [{ id: 's1', path: svcDir }] }), saveDb() {}, t: k => k,
    sanitizeDeep: v => v, auditLog() {}, app: { getPath: () => userData, setLoginItemSettings() {} }, shell,
    dialog: { showOpenDialog: async () => ({ canceled: true }) }, rebuildShortcuts: () => [], rebuildTray() {}, startMetricsServer() {},
    startLanServer() {}, startApiServer() {}, setupOpenTelemetry() {}, syncMarketWatch() {},
    getAnyWin: () => null, DEFAULT_HOTKEYS: {},
  });
  for (const ext of ['.lnk', '.url', '.hta', '.wsf', '.cpl', '.msc', '.pif', '.wsc']) {
    const f = path.join(userData, 'f' + ext);
    fs.writeFileSync(f, 'x');
    const r = svc.openPath(f);
    assert.equal(r.ok, false, `${ext} 必须拒绝打开`);
  }
  assert.equal(opened.length, 0, '被拒绝扩展名不得调用 shell.openPath');

  // junction 指向外部目录的逃逸拒绝（Windows junction 无需管理员权限）
  const junc = path.join(userData, 'junc-out');
  try {
    fs.symlinkSync(outside, junc, 'junction');
    fs.writeFileSync(path.join(outside, 'safe.txt'), 'hi');
    const rj = svc.openPath(path.join(junc, 'safe.txt'));
    assert.equal(rj.ok, false, '指向根目录外的 junction 逃逸路径必须拒绝: ' + JSON.stringify(rj));
  } catch (e) {
    if (e && (e.code === 'EPERM' || e.code === 'EACCES')) console.warn('junction 创建受权限限制跳过该项'); else throw e;
  }

  const okLog = path.join(userData, 'a.log'), okTxt = path.join(svcDir, 'b.txt');
  fs.writeFileSync(okLog, 'l'); fs.writeFileSync(okTxt, 't');
  assert.equal(svc.openPath(okLog).ok, true);
  assert.equal(svc.openPath(okTxt).ok, true);
  assert.deepEqual(opened, [okLog, okTxt]);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test('B05 SOL-047：saveSettings 剔除 metrics/lan/api 非对象补丁且不破坏对象与端口', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b05-set-'));
  const db = { settings: { language: 'zh-CN', metrics: { port: 9927 }, lan: { port: 9928 }, api: { port: 9929 } }, services: [] };
  const restarts = [];
  const svc = createSettingsService({
    getDb: () => db, saveDb() {}, t: k => k, sanitizeDeep: v => JSON.parse(JSON.stringify(v ?? {})), auditLog() {},
    app: { getPath: () => tmp, setLoginItemSettings() {} }, shell: { openPath: async () => '' },
    dialog: { showOpenDialog: async () => ({ canceled: true }) }, rebuildShortcuts: () => [], rebuildTray() {},
    startMetricsServer: () => restarts.push('metrics'), startLanServer: () => restarts.push('lan'), startApiServer: () => restarts.push('api'),
    setupOpenTelemetry() {}, syncMarketWatch() {}, getAnyWin: () => null, DEFAULT_HOTKEYS: {},
  });
  const r = svc.saveSettings({ metrics: true, lan: 'bad', api: 123 });
  assert.equal(r.ok, true);
  for (const k of ['metrics', 'lan', 'api']) assert.ok(db.settings[k] && typeof db.settings[k] === 'object' && !Array.isArray(db.settings[k]), `${k} 必须仍是对象`);
  assert.equal(db.settings.metrics.port, 9927);
  assert.equal(db.settings.lan.port, 9928);
  assert.equal(db.settings.api.port, 9929);
  assert.deepEqual(restarts, [], '非对象补丁被剔除后不应误触发对应服务重启');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test('B05 SOL-099：settings:save 响应回传掩码副本且不泄露真实凭据、不回写覆盖真实值', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b05-mask-'));
  const db = {
    settings: {
      language: 'zh-CN', sync: { password: 'REAL_SYNC_PW' }, api: { token: 'REAL_API_TOKEN', enabled: true },
      federation: { secret: 'REAL_FED_PSK' }, configRepo: { token: 'REAL_GH_TOKEN' },
    }, services: [],
  };
  const svc = createSettingsService({
    getDb: () => db, saveDb() {}, t: k => k, sanitizeDeep: v => JSON.parse(JSON.stringify(v ?? {})), auditLog() {},
    app: { getPath: () => tmp, setLoginItemSettings() {} }, shell: { openPath: async () => '' },
    dialog: { showOpenDialog: async () => ({ canceled: true }) }, rebuildShortcuts: () => [], rebuildTray() {},
    startMetricsServer() {}, startLanServer() {}, startApiServer() {}, setupOpenTelemetry() {}, syncMarketWatch() {},
    getAnyWin: () => null, DEFAULT_HOTKEYS: {},
  });
  const r = svc.saveSettings({ language: 'en' });
  assert.equal(r.ok, true);
  assert.notEqual(r.settings, db.settings, '响应不得返回 db.settings 原引用');
  assert.equal(r.settings.api.token, SECRET_MASK);
  assert.equal(r.settings.sync.password, SECRET_MASK);
  assert.equal(r.settings.federation.secret, SECRET_MASK);
  assert.equal(r.settings.configRepo.token, SECRET_MASK);
  assert.equal(r.settings.language, 'en');
  assert.equal(db.settings.api.token, 'REAL_API_TOKEN', '真实 db 凭据保持不变');
  assert.equal(db.settings.sync.password, 'REAL_SYNC_PW');

  // 渲染端将掩码 state 回传保存也不覆盖真实凭据
  svc.saveSettings(r.settings);
  assert.equal(db.settings.api.token, 'REAL_API_TOKEN');
  assert.equal(db.settings.sync.password, 'REAL_SYNC_PW');
  const rsSrc = fs.readFileSync(path.join(ROOT, 'src-tauri/src/commands.rs'), 'utf8');
  const ssPos = rsSrc.indexOf('let settings_out =');
  assert.ok(rsSrc.slice(ssPos, ssPos + 140).includes('mask_settings'), 'Rust settings_save 也须返回 mask_settings');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test('B05 SOL-061：REST 畸形百分号 URI 返回 400 JSON 不挂起且服务存活', async () => {
  const port = await freePort();
  const h = mkRest(); h.db.settings.api.port = port;
  await h.svc.startApiServer();
  try {
    for (const seg of ['%', '%E0%A4%A', '%ZZ']) {
      const r = await fetch(`http://127.0.0.1:${port}/api/v1/services/${seg}`, { headers: { Authorization: 'Bearer api-tok' }, signal: AbortSignal.timeout(5000) });
      assert.equal(r.status, 400, `畸形路径段 ${seg} 应返回 400 而非 ${r.status}`);
      const j = await r.json(); assert.equal(j.ok, false);
    }
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/v1/status`, { headers: { Authorization: 'Bearer api-tok' } })).status, 200);
  } finally { await h.svc.stopApiServer(); }
});

test('B05 SOL-070：OTLP logs/traces 检查 res.ok 并在 4xx/5xx 或网络失败时回灌缓冲、outboundOk=false 不丢缓冲', async () => {
  const sent = [];
  let mode = '503';   // 503 -> ok -> ok
  const fetchFn = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
    if (mode === '503') return { ok: false, status: 503 };
    return { ok: true, status: 200 };
  };
  let allowOut = true;
  const audits = [];
  const h = mkRest({ fetchFn, outboundOk: () => allowOut, auditLog: (a, d) => audits.push([a, d]) });
  h.db.settings.observability.otlp = { enabled: true, url: 'http://collector.local:4318', logs: true, traces: true, metrics: false };

  // logs：第一次 503 失败应回灌，第二次 200 重发原 3 条
  h.svc.otlpFeed('s1', { ts: Date.now(), stream: 'stderr', text: 'log-alpha' }); h.svc.otlpFeed('s1', { ts: Date.now(), stream: 'stderr', text: 'log-beta' });
  await h.svc.otlpFlush();
  assert.equal(sent.length, 1, '第一次 503 应尝试发送 1 次');
  mode = 'ok';
  await h.svc.otlpFlush();
  assert.equal(sent.length, 2, '503 后缓冲未保留导致第二次未发送');
  const body2 = JSON.stringify(sent[1].body);
  assert.ok(body2.includes('log-alpha') && body2.includes('log-beta'), '重发批次须包含原失败日志');

  // logs：outboundOk=false 不丢缓冲
  h.svc.otlpFeed('s1', { ts: Date.now(), stream: 'system', text: 'log-gamma' });
  allowOut = false;
  await h.svc.otlpFlush();
  assert.equal(sent.length, 2, 'outbound 拒绝时不发请求');
  allowOut = true;
  await h.svc.otlpFlush();
  assert.equal(sent.length, 3, 'outbound 恢复后保留的缓冲应能发出');
  assert.ok(JSON.stringify(sent[2].body).includes('log-gamma'), 'outbound 拒绝不得丢弃已缓冲日志');

  // traces：drain 后 503 也应回灌
  await h.svc.traceSpan('span-b05-alpha', () => 'ok');
  mode = '503';
  await h.svc.otlpTraceFlush();
  const nAfterFirstTrace = sent.length;
  assert.equal(nAfterFirstTrace, 4, '第一次 trace flush 发送一次');
  mode = 'ok';
  await h.svc.otlpTraceFlush();
  assert.equal(sent.length, 5, 'trace 503 后 span 必须回灌并在下次重发');
  assert.ok(JSON.stringify(sent[4].body).includes('span-b05-alpha'), '重发 span 包含原名');
});

test('B05 SOL-079：LLM 首轮与追问及历史均按 redact 开关脱敏，秘密不进请求体也不落会话历史', async () => {
  const bodies = [];
  const fetchFn = async (url, opts) => {
    bodies.push(JSON.parse(String(opts.body)));
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ choices: [{ message: { content: '分析完成' } }] }) };
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b05-llm-'));
  const db = {
    services: [{ id: 'svc-1', name: 'svc1', type: 'node', path: tmp, commands: [] }],
    settings: { llm: { endpoint: 'http://127.0.0.1:9911/v1/chat/completions', model: 'm', stream: false, redact: true } },
  };
  const svc = createAnalysisService({
    getDb: () => db, ensureClusters: () => new Map(), logBuf: new Map(), stripAnsi: s => String(s),
    redactText, sanitizeDeep: v => v, isValidServiceId: () => true, t: k => k, resolveEnvValue: v => v,
    outboundOk: () => true, extractLsmAction: () => null, proposeAction: async () => ({}), send() {},
    writeJsonAtomic: (f, t) => fs.promises.writeFile(f, t, 'utf8'), analysisDir: () => tmp, fetchFn,
  });
  const canary = 'canarySecret123456';
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  try {
    const r1 = await svc.llmChat({ serviceId: 'svc-1' });
    const r2 = await svc.llmChat({ serviceId: 'svc-1', message: `凭据 Authorization: Bearer ${canary}，JWT=${jwt}` });
    assert.equal(r1.ok, true); assert.equal(r2.ok, true);
    assert.equal(bodies.length, 2);
    const secondStr = JSON.stringify(bodies[1]);
    assert.ok(!secondStr.includes(canary), '第二轮请求体不得含 canary 明文: ' + secondStr.slice(0, 300));
    assert.ok(!secondStr.includes(jwt), '第二轮请求体不得含完整 JWT 明文');
    // 会话内保存的用户历史也应已脱敏，避免回读再泄漏/写盘明文
    const hist = svc.llmSessions.get('svc-1') || [];
    assert.ok(!JSON.stringify(hist).includes(canary), 'llmSessions 历史不得残留明文 canary');
    assert.ok(redactText(`Bearer ${canary} ${jwt}`).length > 0, 'redactText 可用');

    // redact:false 开关关闭时尊重配置不脱敏
    db.settings.llm.redact = false;
    await svc.llmChat({ serviceId: 'svc-1', message: `RAW_${canary}` });
    assert.ok(JSON.stringify(bodies.at(-1)).includes('RAW_' + canary), 'redact:false 显式关闭时应保留原文');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});
