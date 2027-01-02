/** RB09 聚焦修复回归测试：UC-043 / UC-044 / UC-045 / UC-050 / UC-051 / UC-109 / UC-110 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const cp = require('child_process');
const { EventEmitter } = require('events');
const { createLanService } = require('../../scripts/lan-service.js');
const { createRestService } = require('../../scripts/rest-service.js');
const { createFedService } = require('../../scripts/fed-service.js');

const ROOT = path.join(__dirname, '..', '..');

function closeServer(srv) {
  return new Promise(resolve => {
    if (!srv) return resolve();
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    try { srv.closeIdleConnections?.(); srv.closeAllConnections?.(); srv.close(fin); } catch { fin(); }
    setTimeout(fin, 1000).unref?.();
  });
}
function listenServer(srv, port, host) {
  return new Promise((resolve, reject) => {
    const onErr = e => { srv.off('listening', onOk); reject(e); };
    const onOk = () => { srv.off('error', onErr); resolve(); };
    srv.once('error', onErr);
    srv.once('listening', onOk);
    srv.listen(port, host);
  });
}
async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function mkLan(over = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb09-lan-'));
  const db = { settings: { lan: {} }, services: [], alertHistory: [], credEvents: [], agentProposals: [] };
  const calls = { audit: [], launch: [], stop: [], verify: [] };
  const running = new Map(), healthState = new Map(), lastMetrics = new Map(), urlState = new Map();
  const svc = createLanService(Object.assign({
    getDb: () => db,
    saveDb: () => {},
    getUserData: () => tmp,
    t: k => k,
    resolvedLang: () => 'zh-CN',
    send: () => {},
    auditLog: (...a) => calls.audit.push(a),
    sendWebhook: () => {},
    opsLimiter: () => true,
    launchServiceById: id => { calls.launch.push(id); return { ok: true }; },
    stopServiceById: id => calls.stop.push(id),
    running, healthState, lastMetrics, urlState,
    closeHttpServer: closeServer,
    listenHttp: listenServer,
    eqToken: (a, b) => String(a) === String(b),
    scryptVerifyFn: async pin => pin === '1234',
    verifyAssertionFn: opts => { calls.verify.push(opts); return { ok: false, error: 'bad sig' }; },
    writeJsonAtomicFn: (file, data) => { fs.writeFileSync(file, data); return Promise.resolve(); },
  }, over));
  return {
    svc, db, tmp, calls, running,
    cleanup: async () => {
      try { await svc.stopLanServer(); } catch {}
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    },
  };
}

test('UC-043: 生物门开启/遗留 spki 但 bioCreds 为空或缺 assert 时 fail-closed；显式关闭与未开启正常 PIN 流程可用', async () => {
  const h = mkLan();
  try {
    h.db.services = [{ id: 's1', name: 'S1' }];
    h.db.settings.lan = { ops: true, pinHash: 'ph', pinSalt: 'ps', bioCreds: [] };
    /* 未开启生物门：verifyBioAssertion 允许 passthrough（供 bioGateCheck 直接放行未启用门） */
    assert.deepEqual(await h.svc.verifyBioAssertion({}), { ok: true, passthrough: true });
    assert.deepEqual(await h.svc.handleOps({ confirm: true, pin: '1234', serviceId: 's1', op: 'start' }), { code: 200, body: { ok: true } });
    assert.equal((await h.svc.handleOps({ confirm: true, pin: '9999', serviceId: 's1', op: 'start' })).code, 403);
  } finally { await h.cleanup(); }

  const h2 = mkLan();
  try {
    h2.db.services = [{ id: 's1', name: 'S1' }];
    /* 遗留导入 spki + 空 bioCreds：verifyBioAssertion 直接拒绝 */
    h2.db.settings.lan = { ops: true, pinHash: 'ph', pinSalt: 'ps', bioCreds: [], bio: { spki: 'LEGACY_SPKI' } };
    assert.equal((await h2.svc.verifyBioAssertion({})).ok, false);
    assert.equal((await h2.svc.verifyBioAssertion({ assert: null })).ok, false);
    assert.deepEqual(await h2.svc.verifyBioAssertion({}), { ok: false, error: 'err.noCredential' });
    /* 伪造 assert 不能绕过 PIN 启动服务 */
    const rForge = await h2.svc.handleOps({ confirm: true, serviceId: 's1', op: 'start', assert: { note: 'forged' } });
    assert.equal(rForge.code, 403);
    assert.equal(h2.calls.launch.length, 0);
    /* 生物页面门同样 fail-closed */
    assert.equal((await h2.svc.bioGateCheck({})).ok, false);
    /* 显式开启 bioEnabled 但凭据被清空/删光 */
    h2.db.settings.lan = { ops: true, pinHash: 'ph', pinSalt: 'ps', bioCreds: [], bioEnabled: true };
    assert.deepEqual(await h2.svc.verifyBioAssertion({}), { ok: false, error: 'err.noCredential' });
    assert.equal((await h2.svc.bioGateCheck({})).ok, false);
    /* 有遗留标记时错 PIN 仍 403 */
    h2.db.settings.lan = { ops: true, pinHash: 'ph', pinSalt: 'ps', bioCreds: [], bio: { spki: 'LEGACY_SPKI' } };
    assert.equal((await h2.svc.handleOps({ confirm: true, pin: '9999', serviceId: 's1', op: 'start' })).code, 403);
    assert.equal(h2.calls.launch.length, 0);
    /* 显式关闭生物门后正常 PIN 可用、错 PIN 拒绝 */
    h2.db.settings.lan = { ops: true, pinHash: 'ph', pinSalt: 'ps', bioCreds: [], bioEnabled: false, bio: { spki: 'LEGACY_SPKI', enabled: false } };
    assert.equal((await h2.svc.handleOps({ confirm: true, pin: '1234', serviceId: 's1', op: 'start' })).code, 200);
    assert.equal((await h2.svc.handleOps({ confirm: true, pin: 'bad', serviceId: 's1', op: 'start' })).code, 403);
  } finally { await h2.cleanup(); }
});

test('UC-044: ?token= 逃生口每次使用均 warn+审计；正常请求无 ?token= 告警；默认拒绝分支保持告警审计', async () => {
  const oldEnv = process.env.LSM_ALLOW_QUERY_TOKEN;
  const audit = [];
  const warns = [];
  const origWarn = console.warn;
  console.warn = m => warns.push(String(m));
  const db = { settings: { api: { token: 'tok123' }, federation: {} } };
  const svc = createRestService({
    getDb: () => db, saveDb: () => {}, resolveEnvValue: v => v, outboundOk: () => true,
    t: k => k, auditLog: (...a) => audit.push(a), ftsSearch: async () => ({ ok: true, results: [] }),
    running: new Map(), healthState: new Map(), lastMetrics: new Map(),
    alertsApiPayload: () => ({}), svcUrlsMain: () => [], handleOps: async () => ({}),
    fedList: () => [], fedLeases: new Map(), applyProfileById: () => ({}),
    appVersion: () => '1', closeHttpServer: closeServer, listenHttp: listenServer,
    sendWebhook: () => {}, sendNtfy: () => {},
  });
  const qReq = { headers: {}, url: '/api/v1/status?token=tok123' };
  const bReq = { headers: { authorization: 'Bearer tok123' }, url: '/api/v1/status' };
  try {
    process.env.LSM_ALLOW_QUERY_TOKEN = '1';
    assert.equal(svc.apiAuthOk(qReq), true);
    assert.equal(svc.apiAuthOk(qReq), true);
    const escapeWarns = warns.filter(x => x.includes('LSM-DEPRECATED'));
    const escapeAudits = audit.filter(x => String(x[0]).startsWith('rest.query-token-escape') || x[0] === 'rest.query-token-rejected');
    assert.ok(escapeWarns.length >= 2, `逃生口两次请求应产生 >=2 告警，实际 ${escapeWarns.length}`);
    assert.ok(escapeAudits.length >= 2, `逃生口两次请求应产生 >=2 审计，实际 ${escapeAudits.length}`);

    const wBefore = warns.length, aBefore = audit.length;
    assert.equal(svc.apiAuthOk(bReq), true);
    assert.equal(warns.length, wBefore, '正常 Bearer 请求不得产生 ?token= 告警');
    assert.equal(audit.length, aBefore);

    process.env.LSM_ALLOW_QUERY_TOKEN = '0';
    assert.equal(svc.apiAuthOk(qReq), false);
    assert.ok(warns.length > wBefore);
    assert.ok(audit.some(x => x[0] === 'rest.query-token-rejected'));
  } finally {
    console.warn = origWarn;
    if (oldEnv === undefined) delete process.env.LSM_ALLOW_QUERY_TOKEN; else process.env.LSM_ALLOW_QUERY_TOKEN = oldEnv;
  }
});

function httpSplitPost(port, pathStr, bodyBuf, splitAt, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: pathStr, method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': bodyBuf.length, Connection: 'close' }, extraHeaders),
    }, res => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', d => { s += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: s }));
    });
    req.on('error', reject);
    req.write(bodyBuf.subarray(0, splitAt));
    setTimeout(() => { req.write(bodyBuf.subarray(splitAt)); req.end(); }, 60);
  });
}

test('UC-045 LAN: 多字节 UTF-8 跨 TCP 分片完整解析，超 4096 返回 HTTP 413 JSON 而非断连', async () => {
  const port = await freePort();
  const h = mkLan();
  try {
    h.db.services = [{ id: 'svc-中文配置', name: '中文配置' }];
    h.db.settings.lan = { enabled: true, token: 'abc123', port, ops: true, pinHash: 'ph', pinSalt: 'ps' };
    await h.svc.startLanServer();
    const obj = { serviceId: 'svc-中文配置', op: 'start', confirm: true, pin: '1234' };
    const buf = Buffer.from(JSON.stringify(obj), 'utf8');
    const cut = buf.indexOf(Buffer.from('中', 'utf8')) + 1; /* 切在「中」3 字节序列第 1/2 字节之间 */
    assert.ok(cut > 1);
    const r1 = await httpSplitPost(port, '/t/abc123/api/ops', buf, cut);
    assert.equal(r1.status, 200, `跨分片请求应 200，实际 ${r1.status}: ${r1.body}`);
    assert.equal(JSON.parse(r1.body).ok, true);
    assert.deepEqual(h.calls.launch, ['svc-中文配置']);
    assert.ok(!r1.body.includes('�'));

    const big = Buffer.from(JSON.stringify(Object.assign({ pad: 'x'.repeat(6000) }, obj)), 'utf8');
    const r2 = await httpSplitPost(port, '/t/abc123/api/ops', big, 10);
    assert.equal(r2.status, 413, `超限应返回 413 而非 RST，实际 ${r2.status}`);
    const j2 = JSON.parse(r2.body);
    assert.equal(j2.ok, false);

    /* 超限后服务仍可正常处理后续请求 */
    const r3 = await httpSplitPost(port, '/t/abc123/api/ops', buf, 5);
    assert.equal(r3.status, 200);
  } finally { await h.cleanup(); }
});

function spawnNodeServer(script, env) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(process.execPath, [path.join(ROOT, 'scripts', script)], {
      cwd: ROOT, env: Object.assign({}, process.env, env), stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error(`${script} 启动超时: ${out}`)); }, 10000);
    const onData = d => {
      out += String(d);
      const m = /http:\/\/(?:localhost|127\.0\.0\.1):(\d+)/.exec(out);
      if (m) { clearTimeout(timer); resolve({ child, port: Number(m[1]), out: () => out }); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', d => { out += String(d); });
    child.on('exit', () => { clearTimeout(timer); });
    child.once('error', e => { clearTimeout(timer); reject(e); });
  });
}
async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise(resolve => {
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
    child.once('exit', () => { clearTimeout(t); resolve(); });
    try { child.kill(); } catch { clearTimeout(t); resolve(); }
  });
}

test('UC-045 market-server: /publish 跨分片中文描述无损、/owners 超 1e5 回 413 JSON', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb09-mkt-'));
  const token = 'rb09-market-token';
  const srv = await spawnNodeServer('market-server.js', { PORT: '0', ROOT: tmp, MARKET_TOKEN: token });
  const base = `http://127.0.0.1:${srv.port}`;
  try {
    const payload = Buffer.from('plugin-js');
    const sha = crypto.createHash('sha256').update(payload).digest('hex');
    const body = Buffer.from(JSON.stringify({
      token, manifest: { name: 'utf8-p', version: '1.0.0', description: '中文配置', main: 'index.js', dist: { sha256: sha } },
      distBase64: payload.toString('base64'),
    }), 'utf8');
    const cut = body.indexOf(Buffer.from('中', 'utf8')) + 2;
    /* fetch 不支持分块延迟发送，用 http.request 发到解析出的端口 */
    const rPub = await httpSplitPost(srv.port, '/publish', body, cut);
    assert.equal(rPub.status, 200, `publish 应 200: ${rPub.body}`);
    const list = await (await fetch(base + '/plugins')).json();
    assert.equal(list.plugins['utf8-p'].title, '中文配置');
    assert.ok(!list.plugins['utf8-p'].title.includes('�'));

    const big = Buffer.from(JSON.stringify({ namespace: 'ns1', pad: 'x'.repeat(110000) }), 'utf8');
    const rBig = await httpSplitPost(srv.port, '/owners', big, 20, { Authorization: `Bearer ${token}` });
    assert.equal(rBig.status, 413, `/owners 超限应 413，实际 ${rBig.status}`);
    assert.equal(JSON.parse(rBig.body).ok, false);
  } finally {
    await stopChild(srv.child);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

function mkFed(over = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb09-fed-'));
  const db = { settings: { federation: {} }, services: [], fedProfiles: [] };
  const calls = { audit: [], launch: [], stop: [], fetch: [] };
  const running = new Map(), lastMetrics = new Map();
  const svc = createFedService(Object.assign({
    getDb: () => db,
    saveDb: () => {},
    uuid: () => crypto.randomUUID(),
    resolveEnvValue: v => String(v || '').replace(/^\$\{ENV:(.+)\}$/, ''),
    outboundOk: () => true,
    t: k => `t:${k}`,
    send: () => {},
    auditLog: (...a) => calls.audit.push(a),
    sendWebhook: () => {},
    lanIp: () => '192.168.1.10',
    appVersion: () => '15.0.2',
    getUserData: () => tmp,
    running, lastMetrics,
    launchServiceById: id => { calls.launch.push(id); return { ok: true }; },
    stopServiceById: id => { calls.stop.push(id); },
    ftsSearch: async () => ({ ok: true, results: [] }),
    fetchFn: async (url, opts) => { calls.fetch.push({ url, opts }); return { ok: false, status: 500, json: async () => ({}) }; },
    sleepFn: async () => {},
    writeJsonAtomicFn: (file, data) => { fs.writeFileSync(file, data); return Promise.resolve(); },
  }, over));
  return { svc, db, tmp, calls, running, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
}

test('UC-050: 快照发现节点不在 manual 时回放按发现节点 URL 与 PSK 发起远程请求（含旧快照仅 node 名）', async () => {
  const fetchCalls = [];
  const fetchFn = async (url, opts = {}) => {
    fetchCalls.push({ url, opts });
    if (url.endsWith('/api/v1/status')) return { ok: true, status: 200, json: async () => ({ origin: 'AutoNode', counts: {} }) };
    if (url.endsWith('/api/v1/services')) return { ok: true, status: 200, json: async () => ({ services: [{ id: 'rsvc1', name: 'RSvc', running: true }] }) };
    if (url.endsWith('/api/v1/ops')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
    if (url.includes('/api/v1/services/')) return { ok: true, status: 200, json: async () => ({ running: true, health: 'ready' }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const h = mkFed({ fetchFn });
  try {
    h.db.settings.federation = { id: 'self-id', name: 'me', secret: 'psk-secret', manual: [] };
    h.svc.fedPeers.set('peer-1', { id: 'peer-1', trust: 'psk', info: { name: 'AutoNode', host: '10.0.0.21', version: '15.0.2', apiPort: 9929 }, lastSeen: Date.now() });
    await h.svc.fedRefresh();
    const snap = h.svc.fedProfileSnapshot();
    assert.equal(snap.ok, true);
    assert.ok(snap.profile.placement.some(x => x.serviceId === 'rsvc1' && x.node === 'AutoNode'));

    const r = await h.svc.fedApplyProfile({ id: snap.profile.id, op: 'start' });
    const res = r.results.find(x => x.serviceId === 'rsvc1');
    assert.ok(res, `缺少 rsvc1 结果: ${JSON.stringify(r.results)}`);
    assert.equal(res.ok, true, `发现节点回放不应失败: ${JSON.stringify(res)}`);
    assert.notEqual(res.error, 't:fed.noManual');
    const opsCall = fetchCalls.find(c => c.url === 'http://10.0.0.21:9929/api/v1/ops' && c.opts.method === 'POST');
    assert.ok(opsCall, `应向发现节点 URL 发起 /api/v1/ops POST: ${JSON.stringify(fetchCalls.map(c => c.url))}`);
    assert.equal(opsCall.opts.headers.Authorization, 'Bearer psk-secret');
    assert.equal(JSON.parse(opsCall.opts.body).serviceId, 'rsvc1');

    /* 兼容旧快照：placement 只有显示名 node，无 nodeId/nodeUrl */
    h.db.fedProfiles.push({ id: 'legacy-p', name: 'Legacy', placement: [{ serviceId: 'rsvc2', node: 'AutoNode' }] });
    const r2 = await h.svc.fedApplyProfile({ id: 'legacy-p', op: 'start' });
    const res2 = r2.results.find(x => x.serviceId === 'rsvc2');
    assert.ok(res2 && res2.error !== 't:fed.noManual');
    assert.ok(fetchCalls.some(c => c.url === 'http://10.0.0.21:9929/api/v1/ops' && JSON.parse(c.opts.body || '{}').serviceId === 'rsvc2'));

    /* 完全未知的节点仍保留 noManual */
    h.db.fedProfiles.push({ id: 'ghost-p', name: 'Ghost', placement: [{ serviceId: 'x', node: 'NoSuchNode' }] });
    const rg = await h.svc.fedApplyProfile({ id: 'ghost-p', op: 'start' });
    assert.equal(rg.results[0].error, 't:fed.noManual');
  } finally { h.cleanup(); }
});

test('UC-051: 租约 holderId 互斥防同名绕过、HMAC 保护 holderId、改名后仍识别自有租约', () => {
  const fakeSock = new EventEmitter();
  fakeSock.bind = () => {};
  fakeSock.send = () => {};
  fakeSock.setBroadcast = () => {};
  const hA = mkFed();
  const hB = mkFed({ dgramMod: { createSocket: () => fakeSock } });
  const hC = mkFed();
  try {
    hA.db.settings.federation = { id: 'uuid-A', name: 'SameName', secret: 'psk-1', manual: [] };
    hB.db.settings.federation = { id: 'uuid-B', name: 'SameName', secret: 'psk-1', manual: [], guard: true };

    /* A 广播带 holderId 的签名 claim，B 通过 UDP 消息入口接收 */
    const wire = hA.svc.fedSign({ app: 'lsm-claim', v: 1, serviceId: 'svc-x', holder: 'SameName', holderId: 'uuid-A', expiresAt: Date.now() + 60000, domain: '' });
    hB.svc.startFed();
    fakeSock.emit('message', Buffer.from(wire, 'utf8'), { address: '127.0.0.1' });
    const leaseB = hB.svc.fedLeases.get(hB.svc.leaseKey('svc-x'));
    assert.ok(leaseB, 'B 应已记录 A 的租约');
    assert.equal(leaseB.holderId, 'uuid-A', '接收 lsm-claim 必须保存 holderId');
    assert.equal(hB.svc.fedClaimLocal('svc-x'), false, '同名不同 id 的 B 不得把 A 的租约视为自有而双跑');

    /* HMAC 覆盖 holderId：篡改 holderId 验签失败 */
    const parsed = JSON.parse(wire);
    parsed.holderId = 'uuid-B';
    assert.equal(hB.svc.fedVerify(parsed), false);

    /* 直接注入带 holderId 的租约同样按 holderId 判他人 */
    const hB2 = mkFed();
    try {
      hB2.db.settings.federation = { id: 'uuid-B', name: 'SameName', manual: [], guard: true };
      hB2.svc.fedLeases.set(hB2.svc.leaseKey('svc-z'), { serviceId: 'svc-z', holder: 'SameName', holderId: 'uuid-A', expiresAt: Date.now() + 60000, domain: '' });
      assert.equal(hB2.svc.fedClaimLocal('svc-z'), false);
      const g = hB2.svc.fedGuardCheck({ name: 'svc-z' });
      assert.ok(g.conflicts.length >= 1, '同名异 ID 租约应判为冲突而非自有');
      hB2.cleanup();
    } catch (e) { try { hB2.cleanup(); } catch {} throw e; }

    /* 同 ID 改名后仍识别自有租约 */
    hC.db.settings.federation = { id: 'uuid-C', name: 'OldName', manual: [] };
    assert.equal(hC.svc.fedClaimLocal('svc-y'), true);
    hC.db.settings.federation.name = 'NewName';
    assert.equal(hC.svc.fedClaimLocal('svc-y'), true, '改名后 holderId 不变，仍应识别自有租约');
    hC.db.settings.federation.guard = true;
    assert.equal(hC.svc.fedGuardCheck({ name: 'svc-y' }).conflicts.length, 0);
  } finally { hA.cleanup(); hB.cleanup(); hC.cleanup(); }
});

test('UC-109/UC-110 crash-server: CRASH_TOKEN 保护全部接口；超限按最旧淘汰而非清空且清理明细文件；超限 POST 413', async () => {
  const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb09-crash1-'));
  const s1 = await spawnNodeServer('crash-server.js', { PORT: String(await freePort()), ROOT: tmp1, CRASH_TOKEN: 'test-secret-123' });
  const base1 = `http://127.0.0.1:${s1.port}`;
  try {
    for (const [method, p] of [['POST', '/crash'], ['GET', '/api/summary'], ['GET', '/']]) {
      const r = await fetch(base1 + p, { method, body: method === 'POST' ? '{}' : undefined });
      assert.equal(r.status, 403, `无 token ${method} ${p} 应 403，实际 ${r.status}`);
      assert.equal((await r.json()).ok, false);
    }
    const postBody = { kind: 'Error', version: '1.0.0', time: '2026-12-27T00:00:01.000Z', detail: { message: 'Secret stack detail 中文堆栈' } };
    const rp = await fetch(base1 + '/crash', { method: 'POST', headers: { Authorization: 'Bearer test-secret-123', 'Content-Type': 'application/json' }, body: JSON.stringify(postBody) });
    assert.equal(rp.status, 200);
    const sumRes = await fetch(base1 + '/api/summary?token=test-secret-123');
    assert.equal(sumRes.status, 200);
    const sum = await sumRes.json();
    assert.equal(sum.length, 1);
    assert.equal(sum[0].message, 'Secret stack detail 中文堆栈');
    const key = sum[0].key;
    const det = await fetch(base1 + `/detail/${key}?token=test-secret-123`);
    assert.equal(det.status, 200);
    assert.equal((await det.json()).detail.message, 'Secret stack detail 中文堆栈');
    const htmlRes = await fetch(base1 + '/', { headers: { Authorization: 'Bearer test-secret-123' } });
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /Secret stack detail/);

    /* UTF-8 跨分片到 /crash 中文 detail.message 完整 + 超 2e6 返回 413 JSON */
    const splitBody = Buffer.from(JSON.stringify({ kind: 'TypeError', time: '2026-12-27T00:00:02.000Z', detail: { message: '中文字符串切半测试' } }), 'utf8');
    const cut = splitBody.indexOf(Buffer.from('中', 'utf8')) + 2;
    const rSplit = await httpSplitPost(s1.port, '/crash?token=test-secret-123', splitBody, cut);
    assert.equal(rSplit.status, 200);
    const rBig = await httpSplitPost(s1.port, '/crash?token=test-secret-123', Buffer.from(JSON.stringify({ kind: 'Big', pad: 'x'.repeat(2100000) })), 100);
    assert.equal(rBig.status, 413, `crash 超限应 413 而非断连，实际 ${rBig.status}`);
    assert.equal(JSON.parse(rBig.body).ok, false);
  } finally {
    await stopChild(s1.child);
    try { fs.rmSync(tmp1, { recursive: true, force: true }); } catch {}
  }

  /* 未设置 CRASH_TOKEN 保持无鉴权 */
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb09-crash2-'));
  const s2 = await spawnNodeServer('crash-server.js', { PORT: String(await freePort()), ROOT: tmp2, CRASH_TOKEN: '', CRASH_MAX_GROUPS: '20' });
  const base2 = `http://127.0.0.1:${s2.port}`;
  try {
    assert.equal((await fetch(base2 + '/api/summary')).status, 200);
    const keys = [];
    for (let i = 0; i < 25; i++) {
      const body = { kind: 'Kind' + i, version: '1.0.0', time: `2026-12-27T00:00:${String(i).padStart(2, '0')}.000Z`, detail: { message: 'evict-msg-' + i } };
      const r = await fetch(base2 + '/crash', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(r.status, 200);
      keys.push(i);
    }
    const sum = await (await fetch(base2 + '/api/summary')).json();
    assert.ok(sum.length <= 20, `组数应 <=20，实际 ${sum.length}`);
    const msgs = new Set(sum.map(x => x.message));
    /* 最旧组被淘汰，最新 20 组保留且未被全部清空 */
    assert.equal(msgs.has('evict-msg-0'), false, '最旧组应被淘汰');
    for (let i = 5; i < 25; i++) assert.ok(msgs.has('evict-msg-' + i), `较新组 evict-msg-${i} 必须保留（不得清空全部）`);
    /* 被淘汰组磁盘明细文件已清理，存活组明细文件存在 */
    const idxOnDisk = JSON.parse(fs.readFileSync(path.join(tmp2, 'index.json'), 'utf8'));
    const evictedEntry = Object.values(idxOnDisk).find(x => x.message === 'evict-msg-0');
    assert.equal(evictedEntry, undefined);
    const remainingFiles = fs.readdirSync(tmp2).filter(f => /^crash-[0-9a-f]+\.json$/.test(f));
    assert.ok(remainingFiles.length >= 20, `磁盘明细文件应保留存活组（>=20），实际 ${remainingFiles.length}`);
    assert.equal(remainingFiles.length, sum.length, '磁盘明细文件数应与存活组数一致，淘汰文件已 unlink');
  } finally {
    await stopChild(s2.child);
    try { fs.rmSync(tmp2, { recursive: true, force: true }); } catch {}
  }
});
