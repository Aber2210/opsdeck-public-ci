/** RB03 聚焦回归：UC-009/010/012/052/053/054/055/056/059
 *  直接 require 工作区 scripts/...，全部临时文件落在 os.tmpdir()。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const { appendEntry, verifyChain, rotationAllowed, makeRotationAuthPayload } = require('../../scripts/trust-lib.js');
const { satisfies } = require('../../scripts/dep-lib.js');
const { createMarketClient } = require('../../scripts/market-client.js');
const { createMarketService } = require('../../scripts/market-service.js');
const { verifyPluginDir, walkPluginFiles } = require('../../scripts/plugin-verify-lib.js');
const { createPluginService } = require('../../scripts/plugin-service.js');
const { stableStringify } = require('../../scripts/canon-lib.js');

const ROOT = path.join(__dirname, '..', '..');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const pubB64 = kp => crypto.createPublicKey(kp.privateKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
function resp(obj, buf) {
  return {
    ok: true, status: 200,
    json: async () => obj,
    arrayBuffer: async () => { const b = buf || Buffer.from(''); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); },
  };
}
function signMan(man, privKey) {
  const m = JSON.parse(JSON.stringify(man));
  delete m.signature;
  const pub = crypto.createPublicKey(privKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  m.signature = { algo: 'ed25519', pubkey: pub, sig: crypto.sign(null, Buffer.from(stableStringify(m), 'utf8'), privKey).toString('base64') };
  return m;
}
function mkMarket(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb03-'));
  const db = { settings: { market: {} }, pluginPins: {} };
  const plugins = path.join(tmp, 'plugins'), cache = path.join(tmp, 'cache');
  fs.mkdirSync(plugins, { recursive: true });
  fs.mkdirSync(cache, { recursive: true });
  const svc = createMarketService(Object.assign({
    getDb: () => db, saveDb: () => {}, t: (k, p) => k + (p ? ':' + JSON.stringify(p) : ''),
    auditLog: () => {}, outboundOk: u => /^https?:\/\//i.test(String(u)),
    sanitizeDeep: v => JSON.parse(JSON.stringify(v ?? null)),
    fetchAny: async () => ({}), fetchBufAny: async () => null, marketHeaders: () => ({}),
    marketCacheDir: () => cache, pluginsDir: () => plugins,
    pluginSandbox: { kill() {} }, refreshPlugins: () => {},
  }, overrides));
  return { svc, db, tmp, plugins, cache, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
}

test('UC-009 换钥轮换必须携带旧私钥 authSig，伪造无密钥哈希链拒绝；market-server /rotate 校验 authSig', async t => {
  const kA = crypto.generateKeyPairSync('ed25519');
  const kB = crypto.generateKeyPairSync('ed25519');
  const pubA = pubB64(kA), pubB = pubB64(kB);
  const msg = makeRotationAuthPayload(pubA, pubB);
  assert.ok(Buffer.isBuffer(msg) && msg.length > 0);

  // 攻击者离线伪造 keyless 自洽链（无 authSig）
  const forged = [];
  appendEntry(forged, { ts: 1, name: 'rotp', version: '1.0.0', pubkey: pubA, sha256: 'a'.repeat(64) });
  appendEntry(forged, { ts: 2, name: '__rotate__', version: '', pubkey: pubB, sha256: `${pubA}>${pubB}`, rotate: { from: pubA, to: pubB } });
  assert.equal(verifyChain(forged), true, 'keyless 链哈希本身自洽');
  assert.equal(rotationAllowed(forged, pubA, pubB), false, '无 authSig 伪造轮换必须拒绝');

  // 新私钥（错误持有证明）代签 authSig 也拒绝
  const wrongSig = crypto.sign(null, msg, kB.privateKey).toString('base64');
  const wrongChain = [];
  appendEntry(wrongChain, { ts: 2, name: '__rotate__', version: '', pubkey: pubB, sha256: `${pubA}>${pubB}`, rotate: { from: pubA, to: pubB, authSig: wrongSig } });
  assert.equal(rotationAllowed(wrongChain, pubA, pubB), false, '非旧私钥签名必须拒绝');

  // 正确旧私钥 authSig 放行
  const authSig = crypto.sign(null, msg, kA.privateKey).toString('base64');
  const good = [];
  appendEntry(good, { ts: 1, name: 'rotp', version: '1.0.0', pubkey: pubA, sha256: 'a'.repeat(64) });
  appendEntry(good, { ts: 2, name: '__rotate__', version: '', pubkey: pubB, sha256: `${pubA}>${pubB}`, rotate: { from: pubA, to: pubB, authSig } });
  assert.equal(rotationAllowed(good, pubA, pubB), true, '有效 authSig 轮换应放行');
  assert.equal(rotationAllowed(good, pubA, pubB + 'x'), false);

  // market-server /rotate 端到端：无 authSig 400，合法 authSig 200 且写入链
  const srvTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb03-srv-'));
  const token = 'rb03-token';
  const child = cp.spawn(process.execPath, [path.join(ROOT, 'scripts', 'market-server.js')], {
    env: Object.assign({}, process.env, { PORT: '0', ROOT: srvTmp, MARKET_TOKEN: token }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill(); } catch {} try { fs.rmSync(srvTmp, { recursive: true, force: true }); } catch {} });
  const base = await new Promise((resolve, reject) => {
    let out = '';
    const to = setTimeout(() => reject(new Error('market-server timeout: ' + out)), 8000);
    child.stdout.on('data', d => {
      out += String(d);
      const m = /http:\/\/localhost:(\d+)/.exec(out);
      if (m) { clearTimeout(to); resolve('http://127.0.0.1:' + m[1]); }
    });
    child.on('exit', c => { clearTimeout(to); reject(new Error('market-server exit ' + c + ': ' + out)); });
  });
  const postRotate = body => fetch(base + '/rotate', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  const rBad = await postRotate({ token, from: pubA, to: pubB });
  assert.equal(rBad.status, 400, '服务端不得登记无 authSig 的轮换');
  const rGood = await postRotate({ token, from: pubA, to: pubB, authSig });
  assert.equal(rGood.status, 200);
  const logBody = await (await fetch(base + '/log', { signal: AbortSignal.timeout(5000) })).json();
  assert.equal(rotationAllowed(logBody.log, pubA, pubB), true);
});

test('UC-009 安装链路：伪造无 authSig 链换钥被拒绝（consent:true 也不放行）', async () => {
  const kA = crypto.generateKeyPairSync('ed25519');
  const kB = crypto.generateKeyPairSync('ed25519');
  const pubA = pubB64(kA), pubB = pubB64(kB);
  const v2Buf = Buffer.from('module.exports = { v: 2 };');
  const man = signMan({ name: 'rotp', version: '2.0.0', main: 'index.js', dist: { url: 'http://m.test/rot2.js', sha256: sha(v2Buf) } }, kB.privateKey);
  const fakeChain = [];
  appendEntry(fakeChain, { ts: 1, name: 'rotp', version: '1.0.0', pubkey: pubA, sha256: 'a'.repeat(64) });
  appendEntry(fakeChain, { ts: 2, name: '__rotate__', version: '', pubkey: pubB, sha256: `${pubA}>${pubB}`, rotate: { from: pubA, to: pubB } });
  appendEntry(fakeChain, { ts: 3, name: 'rotp', version: '2.0.0', pubkey: pubB, sha256: sha(v2Buf) });
  const h = mkMarket({
    marketOrigins: () => ['http://mkt.test'],
    fetchFn: async u => String(u).endsWith('/log') ? resp({ log: fakeChain })
      : String(u).endsWith('/keys') ? resp({ revoked: [] }) : resp(man),
    fetchBufAny: async () => v2Buf,
  });
  try {
    h.db.settings.market = { url: 'http://mkt.test' };
    h.db.pluginPins.rotp = { hash: 'oldhash', pub: pubA };
    const r = await h.svc.installPlugin({ url: 'http://m.test/rot2.json', consent: true });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'pm.errKeyChange');
    assert.equal(h.db.pluginPins.rotp.pub, pubA);
  } finally { h.cleanup(); }
});

test('UC-010 已签名钉扎插件不可被未签名包覆盖（单文件与 multi，consent:true 也拒绝）', async () => {
  const kA = crypto.generateKeyPairSync('ed25519');
  const pubA = pubB64(kA);
  // 单文件
  {
    const buf = Buffer.from('evil unsigned single');
    const man = { name: 'sp', version: '2.0.0', main: 'index.js', dist: { url: 'http://m.test/sp2.js', sha256: sha(buf) } };
    const h = mkMarket({ fetchFn: async () => resp(man), fetchBufAny: async () => buf });
    try {
      fs.writeFileSync(path.join(h.plugins, 'sp.js'), 'honest');
      h.db.pluginPins.sp = { hash: sha(Buffer.from('honest')), pub: pubA };
      const r = await h.svc.installPlugin({ url: 'http://m.test/sp.json', consent: true });
      assert.equal(r.ok, false, '已钉扎单文件不得被未签名包覆盖');
      assert.equal(r.error, 'pm.errKeyChange');
      assert.equal(h.db.pluginPins.sp.pub, pubA);
      assert.equal(fs.readFileSync(path.join(h.plugins, 'sp.js'), 'utf8'), 'honest');
    } finally { h.cleanup(); }
  }
  // multi
  {
    const buf = Buffer.from('evil unsigned multi');
    const man = { name: 'mp', version: '2.0.0', main: 'index.js', files: [{ path: 'index.js', sha256: sha(buf), url: 'http://m.test/mp/index.js' }] };
    const h = mkMarket({ fetchFn: async u => String(u).endsWith('manifest.json') ? resp(man) : resp(null, buf) });
    try {
      h.db.pluginPins.mp = { hash: 'pinned-hash', pub: pubA };
      const r = await h.svc.installPlugin({ url: 'http://m.test/mp/manifest.json', consent: true });
      assert.equal(r.ok, false, '已钉扎 multi 不得被未签名包覆盖');
      assert.equal(r.error, 'pm.errKeyChange');
      assert.equal(h.db.pluginPins.mp.pub, pubA);
      assert.equal(fs.existsSync(path.join(h.plugins, 'mp')), false, '拒绝路径不得写盘');
    } finally { h.cleanup(); }
  }
});

test('UC-012 跨源 dist / 前缀伪造源请求不携带市场 Bearer token；同源携带；SECRET 引用经 resolveEnvValue 解析', async () => {
  const calls = [];
  const mc = createMarketClient({
    getDb: () => ({ settings: { market: { url: 'https://market.example.com/api/', token: '${SECRET:market/token}' } } }),
    outboundOk: () => true,
    getUserData: () => os.tmpdir(),
    resolveEnvValue: v => String(v).replace('${SECRET:market/token}', 'real-secret-token'),
    fetchFn: async (u, opts) => {
      calls.push({ url: String(u), headers: (opts && opts.headers) || {} });
      if (String(u).startsWith('https://market.example.com/')) return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
      return { ok: false, status: 404 };
    },
  });
  assert.deepEqual(mc.marketHeaders(), { Authorization: 'Bearer real-secret-token' });
  assert.equal(mc.isTrustedMarketOriginUrl('https://market.example.com/other/pkg.js'), true);
  assert.equal(mc.isTrustedMarketOriginUrl('https://market.example.com.evil.com/pkg.js'), false);
  assert.equal(mc.isTrustedMarketOriginUrl('https://evil.example.com/pkg.js'), false);

  const b1 = await mc.fetchBufAny('https://evil.example.com/pkg.js');
  assert.ok(b1 && b1.length === 1);
  const evilCalls = calls.filter(c => c.url.startsWith('https://evil.example.com'));
  assert.ok(evilCalls.length >= 1 && !evilCalls[0].headers.Authorization, '第三方 origin 不得收到 Authorization');

  calls.length = 0;
  await mc.fetchBufAny('https://market.example.com.evil.com/pkg.js');
  assert.ok(!calls[0].headers.Authorization, 'startsWith 前缀伪造源不得收到 Authorization');

  calls.length = 0;
  await mc.fetchBufAny('https://market.example.com/store/pkg.js');
  assert.equal(calls[0].headers.Authorization, 'Bearer real-secret-token', '同源 dist 应携带市场 token');
});

test('UC-012 market-service 拉取外部 manifestUrl 时不向跨源泄漏 marketHeaders', async () => {
  const rootBuf = Buffer.from('root');
  const depBuf = Buffer.from('dep');
  const rootMan = { name: 'rootx', version: '1.0.0', main: 'index.js', deps: [{ name: 'depx', range: '*' }], dist: { url: 'http://m.test/rootx.js', sha256: sha(rootBuf) } };
  const depMan = { name: 'depx', version: '1.0.0', main: 'index.js', dist: { url: 'http://m.test/depx.js', sha256: sha(depBuf) } };
  const hdrCalls = [];
  const h = mkMarket({
    marketOrigins: () => ['http://m.test'],
    marketHeaders: () => ({ Authorization: 'Bearer SECRET' }),
    fetchAny: async () => ({ versions: [{ version: '1.0.0', manifestUrl: 'http://evil.test/depx.json' }] }),
    fetchFn: async (u, opts) => {
      if (String(u).endsWith('root.json')) return resp(rootMan);
      if (String(u).includes('evil.test')) { hdrCalls.push((opts && opts.headers) || {}); return resp(depMan); }
      return { ok: false, status: 404 };
    },
    fetchBufAny: async u => String(u).endsWith('rootx.js') ? rootBuf : depBuf,
  });
  try {
    const r = await h.svc.installPlugin({ url: 'http://m.test/root.json', consent: true });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(hdrCalls.length, 1);
    assert.ok(!hdrCalls[0].Authorization, '跨源 manifestUrl 不得携带市场 Bearer');
  } finally { h.cleanup(); }
});

test('UC-053 semver caret ^0.0.x 精确锁补丁，其余 caret 语义符合标准', () => {
  assert.equal(satisfies('0.0.99', '^0.0.3'), false);
  assert.equal(satisfies('0.0.4', '^0.0.3'), false);
  assert.equal(satisfies('0.0.3', '^0.0.3'), true);
  assert.equal(satisfies('0.2.9', '^0.2.3'), true);
  assert.equal(satisfies('0.3.0', '^0.2.3'), false);
  assert.equal(satisfies('1.2.9', '^1.2.3'), true);
  assert.equal(satisfies('1.3.0', '^1.2.3'), true);
  assert.equal(satisfies('1.2.0', '^1.2.3'), false);
});

test('UC-052 菱形依赖多个 range 约束不丢失：真冲突拒绝、交集非空不得因 available 截断误报冲突', async () => {
  const rootBuf = Buffer.from('root'), aBuf = Buffer.from('a'), bBuf = Buffer.from('b');
  const s10 = Buffer.from('shared-1.0.0'), s12 = Buffer.from('shared-1.2.0'), s20 = Buffer.from('shared-2.0.0');
  const bufs = {
    'http://m.test/root.js': rootBuf, 'http://m.test/a.js': aBuf, 'http://m.test/b.js': bBuf,
    'http://m.test/shared-1.0.0.js': s10, 'http://m.test/shared-1.2.0.js': s12, 'http://m.test/shared-2.0.0.js': s20,
  };
  const aMan = { name: 'depA', version: '1.0.0', main: 'index.js', dist: { url: 'http://m.test/a.js', sha256: sha(aBuf) } };
  const bMan = (range) => ({ name: 'depB', version: '1.0.0', main: 'index.js', deps: [{ name: 'shared', range }], dist: { url: 'http://m.test/b.js', sha256: sha(bBuf) } });
  const sharedMan = (v, buf) => ({ name: 'shared', version: v, main: 'index.js', dist: { url: `http://m.test/shared-${v}.js`, sha256: sha(buf) } });
  const mans = {
    'http://m.test/a.json': aMan,
    'http://m.test/shared-1.0.0.json': sharedMan('1.0.0', s10),
    'http://m.test/shared-1.2.0.json': sharedMan('1.2.0', s12),
    'http://m.test/shared-2.0.0.json': sharedMan('2.0.0', s20),
  };

  // root 直接依赖 shared 的 rangeA + depB（depB 依赖 shared 的 rangeB）
  const mkEnv = (rangeA, rangeB) => {
    const all = Object.assign({}, mans, { 'http://m.test/b.json': bMan(rangeB) });
    const rootMan = { name: 'rootd', version: '1.0.0', main: 'index.js', deps: [{ name: 'shared', range: rangeA }, { name: 'depB', range: '*' }], dist: { url: 'http://m.test/root.js', sha256: sha(rootBuf) } };
    return mkMarket({
      fetchAny: async u => {
        const s = String(u);
        if (s.includes('/depB/versions')) return { versions: [{ version: '1.0.0', manifestUrl: 'http://m.test/b.json' }] };
        if (s.includes('/shared/versions')) return { versions: [
          { version: '1.0.0', manifestUrl: 'http://m.test/shared-1.0.0.json' },
          { version: '1.2.0', manifestUrl: 'http://m.test/shared-1.2.0.json' },
          { version: '2.0.0', manifestUrl: 'http://m.test/shared-2.0.0.json' },
        ] };
        return {};
      },
      fetchFn: async u => String(u).endsWith('root.json') ? resp(rootMan) : all[String(u)] ? resp(all[String(u)]) : { ok: false, status: 404 },
      fetchBufAny: async u => bufs[String(u)] || null,
    });
  };

  // 真冲突：shared ^1.0.0 与 >=2.0.0 无交集
  const conflict = mkEnv('^1.0.0', '>=2.0.0');
  try {
    const r = await conflict.svc.installPlugin({ url: 'http://m.test/root.json', consent: true });
    assert.equal(r.ok, false, 'shared 同时要求 ^1.0.0 与 >=2.0.0 必须判冲突: ' + JSON.stringify(r));
    assert.equal(fs.existsSync(path.join(conflict.plugins, 'shared.js')), false);
  } finally { conflict.cleanup(); }

  // 交集为 1.2.0（同时满足 >=1.0.0 与 ^1.2.0）；rangeA 单看 best 是 2.0.0，旧代码把 available 截成 [2.0.0] 误报冲突
  const compat = mkEnv('>=1.0.0', '^1.2.0');
  try {
    const r = await compat.svc.installPlugin({ url: 'http://m.test/root.json', consent: true });
    assert.equal(r.ok, true, '交集非空（1.2.0）不得因截断 available 误报冲突: ' + JSON.stringify(r));
    const sRep = (r.depsReport || []).find(x => x.name === 'shared');
    assert.ok(sRep, 'depsReport 含 shared');
    assert.ok(sRep.ranges.includes('>=1.0.0') && sRep.ranges.includes('^1.2.0'), 'shared ranges 必须同时包含两个约束: ' + JSON.stringify(sRep.ranges));
    assert.equal(sRep.chosen, '1.2.0');
    assert.equal(fs.readFileSync(path.join(compat.plugins, 'shared.js'), 'utf8'), 'shared-1.2.0');
  } finally { compat.cleanup(); }
});

test('UC-054 multi + 单文件在线安装写缓存后，installFromLock 离线完整恢复且防缓存篡改', async () => {
  const filesMap = {
    'index.js': Buffer.from('module.exports = { probe: () => true };'),
    'lib/helper.js': Buffer.from('module.exports = 42;'),
  };
  const multiMan = {
    name: 'mpkg', version: '1.2.0', main: 'index.js',
    files: Object.entries(filesMap).map(([p, b]) => ({ path: p, sha256: sha(b), url: 'http://m.test/mpkg/' + p })),
  };
  const singleBuf = Buffer.from('module.exports = 7;');
  const singleMan = { name: 'spkg', version: '2.0.0', main: 'index.js', dist: { url: 'http://m.test/spkg.js', sha256: sha(singleBuf) } };
  const h = mkMarket({
    fetchFn: async (u) => {
      const s = String(u);
      if (s.endsWith('mpkg.json')) return resp(multiMan);
      if (s.endsWith('spkg.json')) return resp(singleMan);
      const prefix = 'http://m.test/mpkg/';
      if (s.startsWith(prefix) && filesMap[s.slice(prefix.length)]) return resp(null, filesMap[s.slice(prefix.length)]);
      return { ok: false, status: 404 };
    },
    fetchBufAny: async u => String(u).endsWith('spkg.js') ? singleBuf : null,
  });
  try {
    const r1 = await h.svc.installPlugin({ url: 'http://m.test/mpkg.json', consent: true });
    assert.equal(r1.ok, true, 'multi 在线安装: ' + JSON.stringify(r1));
    const r2 = await h.svc.installPlugin({ url: 'http://m.test/spkg.json', consent: true });
    assert.equal(r2.ok, true, '单文件在线安装: ' + JSON.stringify(r2));
    assert.equal(fs.existsSync(path.join(h.cache, 'mpkg-1.2.0.pkg.json')), true, '在线安装须写 multi 离线缓存包');

    const l1 = JSON.parse(fs.readFileSync(path.join(h.plugins, 'mpkg-lock.json'), 'utf8'));
    const l2 = JSON.parse(fs.readFileSync(path.join(h.plugins, 'spkg-lock.json'), 'utf8'));
    const bothLock = { schema: 2, ts: Date.now(), entries: [...l1.entries, ...l2.entries] };
    fs.writeFileSync(path.join(h.plugins, 'both-lock.json'), JSON.stringify(bothLock, null, 2));

    // 删除已安装产物（保留 lock 与缓存）模拟离线恢复
    fs.rmSync(path.join(h.plugins, 'mpkg'), { recursive: true, force: true });
    fs.rmSync(path.join(h.plugins, 'spkg.js'), { force: true });

    const off = await h.svc.installFromLock({ name: 'both' });
    assert.equal(off.ok, true, '混合 lock 离线安装须成功: ' + JSON.stringify(off));
    assert.equal(fs.readFileSync(path.join(h.plugins, 'spkg.js'), 'utf8'), singleBuf.toString());
    for (const [rel, b] of Object.entries(filesMap)) {
      assert.equal(fs.readFileSync(path.join(h.plugins, 'mpkg', rel), 'utf8'), b.toString());
    }
    const mfPath = path.join(h.plugins, 'mpkg', 'manifest.json');
    const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
    const pins = {};
    const v = verifyPluginDir({ dirAbs: path.join(h.plugins, 'mpkg'), mf: mfPath, manifest: mf, pin: undefined, persistPin: p => Object.assign(pins, p) });
    assert.equal(v.status, 'ok', '离线恢复后重扫 integrity 必须为 ok: ' + JSON.stringify(v));
    assert.equal(pins.hash, h.db.pluginPins.mpkg.hash, '离线恢复 pkgHash 与原在线 pin.hash 一致');

    // 缓存篡改防护：改坏 .pkg.json 内某文件内容 → 离线安装拒绝
    fs.rmSync(path.join(h.plugins, 'mpkg'), { recursive: true, force: true });
    const pkgCachePath = path.join(h.cache, 'mpkg-1.2.0.pkg.json');
    const origPkgCache = fs.readFileSync(pkgCachePath, 'utf8');
    const tamperedPkg = JSON.parse(origPkgCache);
    tamperedPkg.files[0].b64 = Buffer.from('tampered content').toString('base64');
    fs.writeFileSync(pkgCachePath, JSON.stringify(tamperedPkg));
    const offBad = await h.svc.installFromLock({ name: 'both' });
    assert.equal(offBad.ok, false, '缓存被篡改必须拒绝离线安装');
    assert.equal(fs.existsSync(path.join(h.plugins, 'mpkg', 'index.js')), false, '拒绝前不得部分写入 multi 文件');
  } finally { h.cleanup(); }
});

test('UC-055 plugin-host 子进程拒绝加载 manifest.main 路径穿越（含 files 绕过与绝对路径）', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb03-host-'));
  const pluginsDir = path.join(tmp, 'plugins');
  fs.mkdirSync(path.join(pluginsDir, 'evil'), { recursive: true });
  fs.mkdirSync(path.join(pluginsDir, 'tampered'), { recursive: true });
  fs.mkdirSync(path.join(pluginsDir, 'good'), { recursive: true });
  const marker = path.join(tmp, 'pwned-marker.txt').replace(/\\/g, '/');
  fs.writeFileSync(path.join(pluginsDir, 'tampered', 'impl.js'),
    `require('fs').writeFileSync(${JSON.stringify(marker)}, 'LOADED'); module.exports = { probe: () => true };`);
  // evil 自身在 allowed 名单内，宿主拒绝只能是 main 路径越界校验拦截
  fs.writeFileSync(path.join(pluginsDir, 'evil', 'manifest.json'), JSON.stringify({ name: 'evil', main: '../tampered/impl.js' }));
  fs.mkdirSync(path.join(pluginsDir, 'evil2'), { recursive: true });
  fs.writeFileSync(path.join(pluginsDir, 'evil2', 'manifest.json'), JSON.stringify({ name: 'evil2', main: '../tampered/impl.js', files: [{ path: '../tampered/impl.js', sha256: '0'.repeat(64) }] }));
  fs.writeFileSync(path.join(pluginsDir, 'good', 'manifest.json'), JSON.stringify({ name: 'good', main: 'index.js', files: [{ path: 'index.js', sha256: sha(Buffer.from('module.exports = { probe: () => true };')) }] }));
  fs.writeFileSync(path.join(pluginsDir, 'good', 'index.js'), 'module.exports = { probe: () => true };');

  const child = cp.spawn(process.execPath, [path.join(ROOT, 'scripts', 'plugin-host.js'), pluginsDir, JSON.stringify(['evil', 'evil2', 'good'])], {
    cwd: tmp, stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill(); } catch {} try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

  const replies = new Map();
  let stdoutBuf = '', stderrBuf = '';
  child.stderr.on('data', d => { stderrBuf += String(d); });
  child.stdout.on('data', d => {
    stdoutBuf += String(d);
    let i;
    while ((i = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, i); stdoutBuf = stdoutBuf.slice(i + 1);
      try { const m = JSON.parse(line); replies.set(m.id, m); } catch {}
    }
  });
  child.stdin.write(JSON.stringify({ id: 'e1', plugin: 'evil', args: {} }) + '\n');
  child.stdin.write(JSON.stringify({ id: 'e2', plugin: 'evil2', args: {} }) + '\n');
  child.stdin.write(JSON.stringify({ id: 'g1', plugin: 'good', args: {} }) + '\n');
  const deadline = Date.now() + 6000;
  while ((!replies.has('e1') || !replies.has('e2') || !replies.has('g1')) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(replies.has('e1') && replies.has('e2') && replies.has('g1'), '宿主须返回响应 stderr=' + stderrBuf);
  assert.equal(replies.get('e1').ok, false, 'main 路径穿越不得加载到 probe: ' + JSON.stringify(replies.get('e1')));
  assert.equal(replies.get('e2').ok, false, '即使 files 清单也写越界路径，baseDir 包含检查仍优先拒绝');
  assert.equal(replies.get('g1').ok, true, '合法 main 正常加载');
  assert.equal(fs.existsSync(marker), false, '越界目标文件顶层代码不得执行');
});

test('UC-056 verifyPluginDir 检出未列入 manifest.files 的多余磁盘文件；私钥文件排除', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb03-vf-'));
  try {
    const code = 'console.log(1)';
    const files = [{ path: 'index.js', sha256: sha(Buffer.from(code)) }];
    const manifest = { name: 'p', files };
    fs.writeFileSync(path.join(tmp, 'index.js'), code);
    fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 2));
    assert.equal(verifyPluginDir({ dirAbs: tmp, mf: path.join(tmp, 'manifest.json'), manifest, pin: undefined }).status, 'ok');
    // 私钥不进清单也不误报
    fs.writeFileSync(path.join(tmp, 'plugin-key.pem'), 'PRIVATE KEY');
    assert.ok(!walkPluginFiles(tmp).some(f => /\.(pem|key)$/i.test(f.path)));
    assert.equal(verifyPluginDir({ dirAbs: tmp, mf: path.join(tmp, 'manifest.json'), manifest, pin: undefined }).status, 'ok');
    // 额外未声明文件 → tampered
    fs.writeFileSync(path.join(tmp, 'extra.js'), 'alert(1)');
    assert.equal(verifyPluginDir({ dirAbs: tmp, mf: path.join(tmp, 'manifest.json'), manifest, pin: undefined }).status, 'tampered');
    fs.rmSync(path.join(tmp, 'extra.js'));
    fs.mkdirSync(path.join(tmp, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'sub', 'hidden.js'), 'x');
    assert.equal(verifyPluginDir({ dirAbs: tmp, mf: path.join(tmp, 'manifest.json'), manifest, pin: undefined }).status, 'tampered');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

test('UC-059 plugin-sign 目录签名写入 manifest.json：私钥不入目录、files 无私钥、本地 scanPlugins signed:true', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb03-sign-'));
  try {
    const pluginsDir = path.join(tmp, 'plugins');
    const dir = path.join(pluginsDir, 'sdir');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = { probe: () => true };');
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ name: 'sdir', version: '0.1.0', main: 'index.js', description: 'demo' }, null, 2));

    const env = Object.assign({}, process.env);
    delete env.LSM_PLUGIN_KEY;
    // 故意以插件目录为 cwd 运行且不传 --key：旧实现会把 plugin-key.pem 写进插件目录
    const r = cp.spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'plugin-sign.js'), dir], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(r.status, 0, 'plugin-sign exit 0: ' + r.stderr + r.stdout);
    assert.equal(fs.existsSync(path.join(dir, 'plugin-key.pem')), false, '私钥不得写入插件目录');

    const mfPath = path.join(dir, 'manifest.json');
    const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
    assert.ok(mf.signature && mf.signature.sig && mf.signature.pubkey, 'manifest.json 必须带签名');
    assert.ok(Array.isArray(mf.files) && mf.files.some(f => f.path === 'index.js'));
    assert.ok(!mf.files.some(f => /\.(pem|key)$/i.test(f.path)), 'manifest.files 不得包含私钥');

    // 本地 scanPlugins 全链路（真实 verifyPluginDir）
    const db = { pluginPins: {} };
    const psvc = createPluginService({
      getDb: () => db, saveDb: () => {}, pluginsDir: () => pluginsDir,
      verifyPluginDir, shell: { openPath() {} },
    });
    const list = psvc.scanPlugins();
    const entry = list.find(x => x.name === 'sdir');
    assert.ok(entry, 'scanPlugins 找到签名目录插件: ' + JSON.stringify(list));
    assert.equal(entry.status, 'ok');
    assert.equal(entry.signed, true, '本地签名后扫描必须 signed:true（pin.pub 来自已验证签名公钥）');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});
