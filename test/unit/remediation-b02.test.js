/** B02 插件市场/权限链/宿主沙箱/依赖解析/CLI/SBOM/桥接契约回归测试（N143） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const cp = require('child_process');
const { EventEmitter } = require('events');
const { createMarketService } = require('../../scripts/market-service.js');
const { createPluginService } = require('../../scripts/plugin-service.js');
const { verifyPluginDir } = require('../../scripts/plugin-verify-lib.js');
const { resolveDeps } = require('../../scripts/dep-lib.js');
const { normalizeSbom } = require('../../scripts/plugin-manifest-lib.js');
const { buildApiDts } = require('../../scripts/gen-api-dts.js');
const { appendEntry } = require('../../scripts/trust-lib.js');
const { stableStringify } = require('../../scripts/canon-lib.js');

const ROOT = path.join(__dirname, '..', '..');
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

function signMan(man, privKey) {
  const pubRaw = crypto.createPublicKey(privKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  man.signature = {
    algo: 'ed25519', pubkey: pubRaw.toString('base64'),
    sig: crypto.sign(null, Buffer.from(stableStringify(man), 'utf8'), privKey).toString('base64'),
  };
  return man;
}
function pubB64(kp) { return crypto.createPublicKey(kp.privateKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'); }
function resp(obj, buf) {
  return {
    ok: true, status: 200, json: async () => obj,
    arrayBuffer: async () => { const b = buf || Buffer.from(''); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); },
  };
}
function httpErr(status) { return { ok: false, status, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) }; }

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function waitServer(child) {
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('启动超时: ' + out.slice(-200))), 8000);
    const f = d => { out += String(d); if (out.includes('[market-server] http://localhost:')) { clearTimeout(timer); resolve(); } };
    child.stdout.on('data', f); child.stderr.on('data', f);
    child.once('exit', c => { clearTimeout(timer); reject(new Error('提前退出 ' + c + ' ' + out.slice(-200))); });
  });
}

test('B02 market-server：畸形 URI 400 不崩进程、目录流 404、track 限制与写隔离、owners/quota 真正生效', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b02-ms-'));
  const port = await freePort();
  const token = 'b02-admin-token-123456';
  const child = cp.spawn(process.execPath, [path.join(ROOT, 'scripts/market-server.js')], {
    env: Object.assign({}, process.env, { PORT: String(port), ROOT: tmp, MARKET_TOKEN: token }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitServer(child);
    for (const u of ['/plugins/%E0%A4%A/versions', '/store/%', '/plugins/%/latest', '/plugins/%/track']) {
      const r = await fetch(base + u, { signal: AbortSignal.timeout(5000) });
      assert.equal(r.status, 400, `畸形 URI ${u} 应返回 400，实际 ${r.status}`);
    }
    const dirR = await fetch(base + '/store/.', { signal: AbortSignal.timeout(5000) });
    assert.equal(dirR.status, 404);
    assert.equal((await fetch(base + '/plugins')).status, 200, '异常请求后服务必须仍存活');

    // track 不存在插件 404
    const ghost = await fetch(base + '/plugins/ghost-nope/track');
    assert.equal(ghost.status, 404);
    // 发布两个合法包到默认 personal 命名空间（兼容原 publish）
    const payload = Buffer.from('hello-plugin-code');
    const mkPub = (name, extra = {}) => fetch(base + '/publish', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, manifest: { name, version: '1.0.0', main: 'index.js', dist: { sha256: sha256(payload) } }, distBase64: payload.toString('base64'), ...extra }),
    });
    assert.equal((await mkPub('realp1')).status, 200);
    assert.equal((await mkPub('realp2')).status, 200);
    // 非存在插件 track 与正常 track
    const t1 = await (await fetch(base + '/plugins/realp1/track')).json();
    assert.equal(t1.downloads, 1);
    const keysFile = path.join(tmp, 'keys.json');
    const keysExistedBefore = fs.existsSync(keysFile);
    const keysMtimeBefore = keysExistedBefore ? fs.statSync(keysFile).mtimeMs : 0;
    // 并发/突发 track 限流
    const burst = await Promise.all(Array.from({ length: 75 }, () => fetch(base + '/plugins/realp1/track').then(r => r.status)));
    assert.ok(burst.some(s => s === 429), '突发 track 必须触发限流 429');
    assert.equal(fs.existsSync(keysFile) && keysMtimeBefore !== 0 ? fs.statSync(keysFile).mtimeMs !== keysMtimeBefore : false, false, 'track 不应重写 keys.json');

    // owners/quota 真正被 /publish 消费
    const o = await fetch(base + '/owners', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ namespace: 'teamx', add: ['member-token-1'], quota: { plugins: 1, mb: 10 } }),
    });
    assert.equal(o.status, 200);
    const pA = await fetch(base + '/publish', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'member-token-1', namespace: 'teamx', manifest: { name: 'team-a', version: '1.0.0', main: 'index.js', dist: { sha256: sha256(payload) } }, distBase64: payload.toString('base64') }),
    });
    assert.equal(pA.status, 200, 'owners 内成员在配额内发布应通过: ' + (await pA.clone().text()));
    const pB = await fetch(base + '/publish', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'member-token-1', namespace: 'teamx', manifest: { name: 'team-b', version: '1.0.0', main: 'index.js', dist: { sha256: sha256(payload) } }, distBase64: payload.toString('base64') }),
    });
    assert.ok(pB.status >= 400, '超出命名空间 plugins 配额应拒绝');
    const stranger = await fetch(base + '/publish', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'not-owner', namespace: 'teamx', manifest: { name: 'team-c', version: '1.0.0', main: 'index.js', dist: { sha256: sha256(payload) } }, distBase64: payload.toString('base64') }),
    });
    assert.equal(stranger.status, 403, '非命名空间 owners 成员不得向该命名空间发布');
  } finally {
    child.kill();
    await new Promise(r => { if (child.exitCode !== null) return r(); child.once('exit', r); setTimeout(() => { try { child.kill(); } catch {} r(); }, 1500); });
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('B02 verifyPluginDir：纯 probeCmd 目录篡改 manifest.json 判 tampered', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b02-vdir-'));
  try {
    const mf = path.join(dir, 'manifest.json');
    fs.writeFileSync(mf, JSON.stringify({ name: 'pc1', probeCmd: 'echo safe', version: '1.0.0' }));
    let pin = { hash: 'dist-hash-x', pub: 'PUBKEY' };
    const persist = p => { pin = Object.assign({}, p); };
    const r1 = verifyPluginDir({ dirAbs: dir, mf, manifest: JSON.parse(fs.readFileSync(mf, 'utf8')), pin, persistPin: persist });
    assert.equal(r1.status, 'ok');
    fs.writeFileSync(mf, JSON.stringify({ name: 'pc1', probeCmd: 'echo pwned', version: '1.0.0' }));
    const r2 = verifyPluginDir({ dirAbs: dir, mf, manifest: JSON.parse(fs.readFileSync(mf, 'utf8')), pin, persistPin: persist });
    assert.equal(r2.status, 'tampered', 'probeCmd 变更后必须判 tampered');
    assert.equal(r2.signed !== true, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('B02 权限链闭环：ctx:env/fs:logs 弹窗、manifest 与 pin 持久化、scanPlugins 返回 perms、插件沙箱下发', async () => {
  const key = crypto.generateKeyPairSync('ed25519');
  const jsBuf = Buffer.from('module.exports.probe = () => true;');
  const man = signMan({ name: 'pperm', version: '1.0.0', main: 'index.js', permissions: ['ctx:env', 'fs:logs'], dist: { url: 'http://m.test/pp.js', sha256: sha256(jsBuf) } }, key.privateKey);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b02-perm-'));
  const db = { settings: { market: {} }, pluginPins: {} };
  const psvc = createPluginService({ getDb: () => db, saveDb: () => {}, pluginsDir: () => path.join(tmp, 'plugins'), verifyPluginDir, shell: { openPath() {} } });
  const ms = createMarketService({
    getDb: () => db, saveDb: () => {}, t: (k, p) => k + (p ? ':' + JSON.stringify(p) : ''),
    auditLog: () => {}, outboundOk: () => true, sanitizeDeep: v => v,
    fetchAny: async () => ({}), fetchBufAny: async u => String(u).endsWith('pp.js') ? jsBuf : Buffer.from('x'),
    marketHeaders: () => ({}), marketCacheDir: () => path.join(tmp, 'cache'), pluginsDir: () => path.join(tmp, 'plugins'),
    pluginSandbox: { kill() {} }, refreshPlugins: () => psvc.refreshPlugins(),
    fetchFn: async u => String(u).endsWith('pp.json') ? resp(man) : httpErr(404),
  });
  try {
    const c = await ms.installPlugin({ url: 'http://m.test/pp.json' });
    assert.equal(c.needsConsent, true, '含冒号权限必须触发权限确认');
    assert.deepEqual([...c.permissions].sort(), ['ctx:env', 'fs:logs']);
    const ok = await ms.installPlugin({ url: 'http://m.test/pp.json', consent: true });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    const list = psvc.refreshPlugins();
    const entry = list.find(x => x.name === 'pperm');
    assert.ok(entry && entry.status === 'ok');
    assert.deepEqual([...(entry.perms || [])].sort(), ['ctx:env', 'fs:logs'], '安装后 scanPlugins 应返回已授权 perms');

    // 单文件插件 pin.perms 也应传给宿主扫描结果
    fs.writeFileSync(path.join(tmp, 'plugins', 'singlep.js'), 'module.exports.probe = () => true;');
    db.pluginPins.singlep = { hash: sha256(fs.readFileSync(path.join(tmp, 'plugins', 'singlep.js'))), pub: 'PUBX', perms: ['ctx:env'] };
    const sEntry = psvc.refreshPlugins().find(x => x.name === 'singlep');
    assert.ok(Array.isArray(sEntry.perms) && sEntry.perms.includes('ctx:env'), '单文件插件已授权 perms 不得丢失');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('B02 /rotate 信任链：连续有效轮换允许换钥升级，伪造无轮换记录换钥仍拒绝', async () => {
  const kOld = crypto.generateKeyPairSync('ed25519');
  const kNew = crypto.generateKeyPairSync('ed25519');
  const oldPub = pubB64(kOld), newPub = pubB64(kNew);
  const v2Buf = Buffer.from('module.exports = { v: 2 };');
  const v2Man = signMan({ name: 'rotp', version: '2.0.0', main: 'index.js', dist: { url: 'http://m.test/rot2.js', sha256: sha256(v2Buf) } }, kNew.privateKey);
  const chain = [];
  appendEntry(chain, { ts: 1, name: 'rotp', version: '1.0.0', pubkey: oldPub, sha256: 'a'.repeat(64) });
  const authSig = crypto.sign(null, require('../../scripts/trust-lib.js').makeRotationAuthPayload(oldPub, newPub), kOld.privateKey).toString('base64');
  appendEntry(chain, { ts: 2, name: '__rotate__', version: '', pubkey: newPub, sha256: `${oldPub}>${newPub}`, rotate: { from: oldPub, to: newPub, authSig } });
  appendEntry(chain, { ts: 3, name: 'rotp', version: '2.0.0', pubkey: newPub, sha256: sha256(v2Buf) });

  const mkEnv = (logArr) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b02-rot-'));
    const db = { settings: { market: { url: 'http://mkt.test' } }, pluginPins: { rotp: { hash: 'oldhash', pub: oldPub } } };
    fs.mkdirSync(path.join(tmp, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'plugins', 'rotp.js'), 'v1-old');
    const svc = createMarketService({
      getDb: () => db, saveDb: () => {}, t: k => k, auditLog: () => {}, outboundOk: () => true, sanitizeDeep: v => v,
      fetchAny: async () => ({}), fetchBufAny: async () => v2Buf, marketHeaders: () => ({}),
      marketCacheDir: () => path.join(tmp, 'cache'), pluginsDir: () => path.join(tmp, 'plugins'),
      pluginSandbox: { kill() {} }, refreshPlugins: () => {},
      fetchFn: async u => String(u).endsWith('/log') ? resp({ log: logArr }) : String(u).endsWith('/keys') ? resp({ revoked: [] }) : resp(v2Man),
    });
    return { svc, db, tmp };
  };
  const good = mkEnv(chain);
  try {
    const r = await good.svc.installPlugin({ url: 'http://m.test/rot2.json', consent: true });
    assert.equal(r.ok, true, '有效轮换链换钥应允许: ' + JSON.stringify(r));
    assert.equal(good.db.pluginPins.rotp.pub, newPub);
  } finally { fs.rmSync(good.tmp, { recursive: true, force: true }); }

  const badChain = chain.filter(e => !e.rotate);
  // 去掉 rotate 后需要重建链哈希使 verifyChain 仍合法但无轮换记录：
  const noRot = [];
  appendEntry(noRot, { ts: 1, name: 'rotp', version: '1.0.0', pubkey: oldPub, sha256: 'a'.repeat(64) });
  appendEntry(noRot, { ts: 3, name: 'rotp', version: '2.0.0', pubkey: newPub, sha256: sha256(v2Buf) });
  void badChain;
  const bad = mkEnv(noRot);
  try {
    const r = await bad.svc.installPlugin({ url: 'http://m.test/rot2.json', consent: true });
    assert.equal(r.ok, false, '无轮换记录的换钥仍须拒绝');
    assert.equal(r.error, 'pm.errKeyChange');
  } finally { fs.rmSync(bad.tmp, { recursive: true, force: true }); }
});

test('B02 resolveDeps 后到达冲突约束与二级传递依赖解析/安装闭环', async () => {
  const res = resolveDeps({ x: ['1.5.0', '2.5.0'] }, [{ name: 'a', range: '*' }, { name: 'b', range: '*' }],
    n => n === 'a' ? [{ name: 'x', range: '^1.0.0' }] : n === 'b' ? [{ name: 'x', range: '>=2.0.0' }] : []);
  assert.equal(res.ok, false, 'x 同时要求 ^1 与 >=2 必须判冲突');

  const rootBuf = Buffer.from('module.exports=0;'), aBuf = Buffer.from('module.exports=1;'), bBuf = Buffer.from('module.exports=2;');
  const rootMan = { name: 'rootp', version: '1.0.0', main: 'index.js', dist: { url: 'http://m.test/root.js', sha256: sha256(rootBuf) }, deps: [{ name: 'depA', range: '*' }] };
  const aMan = { name: 'depA', version: '1.2.0', main: 'index.js', dist: { url: 'http://m.test/depA.js', sha256: sha256(aBuf) }, deps: [{ name: 'depB', range: '^1.0.0' }] };
  const bMan = { name: 'depB', version: '1.0.5', main: 'index.js', dist: { url: 'http://m.test/depB.js', sha256: sha256(bBuf) } };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b02-trans-'));
  const db = { settings: { market: {} }, pluginPins: {} };
  const svc = createMarketService({
    getDb: () => db, saveDb: () => {}, t: (k, __p) => k, auditLog: () => {}, outboundOk: () => true, sanitizeDeep: v => v,
    fetchAny: async u => {
      if (u.includes('/plugins/depA/versions')) return { versions: [{ version: '1.2.0', manifestUrl: 'http://m.test/depA.json' }] };
      if (u.includes('/plugins/depB/versions')) return { versions: [{ version: '1.0.5', manifestUrl: 'http://m.test/depB.json' }] };
      return {};
    },
    fetchFn: async u => {
      const s = String(u);
      if (s.endsWith('root.json')) return resp(rootMan);
      if (s.endsWith('depA.json')) return resp(aMan);
      if (s.endsWith('depB.json')) return resp(bMan);
      return httpErr(404);
    },
    fetchBufAny: async u => { const s = String(u); return s.endsWith('root.js') ? rootBuf : s.endsWith('depA.js') ? aBuf : bBuf; },
    marketHeaders: () => ({}), marketCacheDir: () => path.join(tmp, 'cache'), pluginsDir: () => path.join(tmp, 'plugins'),
    pluginSandbox: { kill() {} }, refreshPlugins: () => {},
  });
  try {
    const r = await svc.installPlugin({ url: 'http://m.test/root.json', consent: true });
    assert.equal(r.ok, true, '二级传递依赖 depB 应可解析并安装: ' + JSON.stringify(r));
    assert.equal(fs.existsSync(path.join(tmp, 'plugins', 'depA.js')), true);
    assert.equal(fs.existsSync(path.join(tmp, 'plugins', 'depB.js')), true);

    // SOL-033 原子安装回滚：主包 writePlan 在前、依赖在后；令第 2 次 rename 失败，断言已写主包回滚且 pin 不变
    const rqBuf = Buffer.from('module.exports=9;'), cBuf = Buffer.from('module.exports=3;');
    const rqMan = { name: 'rootq', version: '1.0.0', main: 'index.js', dist: { url: 'http://m.test/rq.js', sha256: sha256(rqBuf) }, deps: [{ name: 'depC', range: '*' }] };
    const cMan = { name: 'depC', version: '1.0.0', main: 'index.js', dist: { url: 'http://m.test/depC.js', sha256: sha256(cBuf) } };
    const svc2 = createMarketService({
      getDb: () => db, saveDb: () => {}, t: k => k, auditLog: () => {}, outboundOk: () => true, sanitizeDeep: v => v,
      fetchAny: async () => ({ versions: [{ version: '1.0.0', manifestUrl: 'http://m.test/depC.json' }] }),
      fetchFn: async u => String(u).endsWith('rootq.json') ? resp(rqMan) : resp(cMan),
      fetchBufAny: async u => String(u).endsWith('rq.js') ? rqBuf : cBuf,
      marketHeaders: () => ({}), marketCacheDir: () => path.join(tmp, 'cache'), pluginsDir: () => path.join(tmp, 'plugins'),
      pluginSandbox: { kill() {} }, refreshPlugins: () => {},
    });
    const fspMod = require('fs/promises');
    const origRename = fspMod.rename;
    let nRename = 0;
    fspMod.rename = async (...args) => { nRename++; if (nRename === 2) throw new Error('injected disk failure'); return origRename(...args); };
    let rb;
    try { rb = await svc2.installPlugin({ url: 'http://m.test/rootq.json', consent: true }); }
    finally { fspMod.rename = origRename; }
    assert.equal(rb.ok, false, '注入写盘失败应返回 ok:false');
    assert.ok(nRename >= 2, '第 1 个文件应已 rename 后才触发失败');
    assert.equal(fs.existsSync(path.join(tmp, 'plugins', 'rootq.js')), false, '回滚后已落盘的 rootq.js 必须清除');
    assert.equal(db.pluginPins.rootq, undefined, '回滚后 pin.rootq 不得残留');
    assert.equal(db.pluginPins.depC, undefined, '回滚后 pin.depC 不得残留');
    assert.equal(fs.existsSync(path.join(tmp, 'plugins', 'rootp.js')), true, '既有已装插件不受失败安装影响');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('B02 PluginSandbox 代次/身份守卫：超时重启后旧进程迟到 exit 不清新宿主与新请求', async () => {
  const children = [];
  const mkChild = () => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    const written = [];
    c.stdin = { write(s) { written.push(String(s)); return true; } };
    c._written = written;
    c.pid = 20000 + children.length;
    c.kill = () => {};
    children.push(c);
    return c;
  };
  const psvc = createPluginService({
    getDb: () => ({ pluginPins: {} }), saveDb: () => {}, pluginsDir: () => os.tmpdir(),
    verifyPluginDir: () => ({ status: 'ok' }), shell: { openPath() {} }, spawnFn: mkChild,
  });
  psvc.refreshPlugins();
  const sb = psvc.pluginSandbox;
  const origST = global.setTimeout;
  global.setTimeout = (fn, ms, ...rest) => origST(fn, ms === 5000 ? 30 : ms, ...rest);
  try {
    void sb.call('p1', { id: 's1' }); // 超时无响应触发 kill+start
    await new Promise(r => origST(r, 100));
    assert.equal(children.length >= 2, true, '超时后应重启新宿主');
    const newProc = sb.proc;
    const p2 = sb.call('p1', { id: 's1' });
    await new Promise(r => origST(r, 10));
    children[0].emit('exit', 1); // 旧宿主迟到 exit
    assert.equal(sb.proc, newProc, '旧进程 exit 不得把新 this.proc 清为 null');
    assert.ok(sb.pending.size >= 1, '旧进程 exit 不得清空新 pending');
    // 新宿主正常应答 p2：
    const lastLine = JSON.parse(children[1]._written[children[1]._written.length - 1]);
    children[1].stdout.emit('data', Buffer.from(JSON.stringify({ id: lastLine.id, ok: true, value: true }) + '\n'));
    const res = await Promise.race([p2, new Promise(r => origST(() => r('TIMEOUT'), 200))]);
    assert.ok(res && res.value === true, '新请求应由新宿主正常应答: ' + JSON.stringify(res));
  } finally { global.setTimeout = origST; }
});

test('B02 plugin CLI：test 真正执行探针、模板 init 默认 mock 自测通过、sign 异常退出码非零', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b02-cli-'));
  const cliPath = path.join(ROOT, 'scripts/lsm-plugin.js');
  try {
    const plugFile = path.join(tmp, 'p.js');
    fs.writeFileSync(plugFile, 'module.exports = { probe: async () => true };\n');
    const rTest = cp.spawnSync(process.execPath, [cliPath, 'test', plugFile], { encoding: 'utf8', timeout: 20000 });
    assert.equal(rTest.status, 0, `plugin test 应 exit 0：${rTest.stderr}\n${rTest.stdout}`);
    assert.ok(String(rTest.stdout).includes('run 3'), 'stdout 应含 3 次自测记录');

    const rInit = cp.spawnSync(process.execPath, [cliPath, 'init', 'myplug'], { cwd: tmp, encoding: 'utf8', timeout: 15000 });
    assert.equal(rInit.status, 0, rInit.stderr);
    const tplDir = path.join(tmp, 'myplug');
    const rSelf = cp.spawnSync(process.execPath, [cliPath, 'test', tplDir], { cwd: tmp, encoding: 'utf8', timeout: 25000 });
    assert.equal(rSelf.status, 0, `模板默认 mock 自测应通过：${rSelf.stdout}\n${rSelf.stderr}`);
    const readme = fs.readFileSync(path.join(tplDir, 'README.md'), 'utf8');
    assert.ok(!readme.includes('../../scripts/lsm-plugin.js'), '生成 README 不应写死错误的 ../../ 路径');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('B02 SBOM：真实 SPDX spdxVersion/packages 输入兼容并归一，子集 CycloneDX 原行为不变', () => {
  const r = normalizeSbom({ bomFormat: 'SPDX', spdxVersion: '2.3', packages: [{ name: 'lodash', versionInfo: '4.17.21', licenseConcluded: 'MIT' }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.value.bomFormat, 'SPDX');
  assert.equal(r.value.specVersion, '2.3');
  assert.equal(r.value.components[0].name, 'lodash');
  assert.equal(r.value.components[0].version, '4.17.21');
  assert.ok(r.summary && r.summary.componentCount === 1);
});

test('B02 SDK 类型与桥接契约：gen-api-dts 包含非 invoke 方法，保留 7 项桥接 API 双端一致（marketSetWitness 空桩已移除）', () => {
  const preload = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
  const parityPath = path.join(ROOT, 'docs/09-parity.md');
  let r;
  if (fs.existsSync(parityPath)) {
    const parity = fs.readFileSync(parityPath, 'utf8');
    r = buildApiDts(preload, parity);
    assert.equal(r.invoke, 126   /* [N168] 新增 5 个更新中心 invoke */);
    assert.equal(r.events, 15);
    assert.match(r.dts, /getPathForFile\(file: any\): string;/);
    assert.doesNotMatch(r.dts, /marketSetWitness\(/, 'marketSetWitness 静默空桩已移除（UC-094）');
    const onDisk = fs.readFileSync(path.join(ROOT, 'sdk/lsm-api.d.ts'), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(onDisk, r.dts, 'sdk/lsm-api.d.ts 须重新生成');
  } else {   /* [N157] 纯代码 CI 仓无 docs/09 时对齐 gen-api-dts.test.js N128 口径：计数与产物结构断言，桥接检查照常执行 */
    r = buildApiDts(preload, '');
    assert.equal(r.invoke, 126   /* [N168] 新增 5 个更新中心 invoke */);
    assert.equal(r.events, 15);
    const onDisk = fs.readFileSync(path.join(ROOT, 'sdk/lsm-api.d.ts'), 'utf8');
    assert.match(onDisk, /export interface OpsDeckApi \{/);
    assert.match(r.dts, /getPathForFile\(file: any\): string;/);
    assert.doesNotMatch(r.dts, /marketSetWitness\(/, 'marketSetWitness 静默空桩已移除（UC-094）');
  }

  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'src/js/tauri-bridge.js'), 'utf8');
  const names = ['lanGenerateRecoveryCodes', 'lanBioCreds', 'onCredEvents', 'installUpdate', 'syncQueueStatus', 'cfgsvcPullAt', 'sloGet'];
  for (const n of names) {
    assert.ok(preload.includes(n + ':'), `preload 缺桥接契约方法 ${n}`);
    assert.ok(bridgeSrc.includes(n + ':'), `tauri-bridge 缺桥接契约方法 ${n}`);
  }

  // SOL-051 verify_core：vm 执行真实 preload 捕获 window.api 全部导出键，与 OpsDeckApi 接口成员逐一比对
  const vm = require('node:vm');
  let exposed = null;
  const sandbox = {
    require(mod) {
      if (mod === 'electron') return {
        contextBridge: { exposeInMainWorld(name, obj) { if (name === 'api') exposed = obj; } },
        ipcRenderer: { invoke: () => Promise.resolve(), on: () => {}, removeListener: () => {} },
        webUtils: { getPathForFile: (f) => String(f && f.fakePath || '/mock/f.js') },
      };
      return require(mod);
    },
    process: { env: {} },
    console,
  };
  vm.runInNewContext(preload, sandbox, { filename: 'preload.js' });
  assert.ok(exposed && typeof exposed === 'object');
  const memberSet = new Set([...r.dts.matchAll(/^ {2}([A-Za-z_$][\w$]*)\(/gm)].map(m => m[1]));
  const missingKeys = Object.keys(exposed).filter(k => !memberSet.has(k));
  assert.deepEqual(missingKeys, [], '所有 window.api 方法必须在 OpsDeckApi 有类型声明');
  assert.equal(exposed.getPathForFile({ fakePath: '/a/b.txt' }), '/a/b.txt');
});
