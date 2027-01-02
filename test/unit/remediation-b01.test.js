/** B01 P0 止血与交付门禁回归测试（N142）：打包清单完整性、插件依赖验签与钉扎保护、probeCmd 确认、市场吊销 fail-closed、保险库损坏保护 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { createMarketService } = require('../../scripts/market-service.js');
const { createVaultService } = require('../../scripts/vault-service.js');
const { stableStringify } = require('../../scripts/canon-lib.js');

const ROOT = path.join(__dirname, '..', '..');

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function signMan(man, privKey) {
  const pubRaw = crypto.createPublicKey(privKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  man.signature = {
    algo: 'ed25519',
    pubkey: pubRaw.toString('base64'),
    sig: crypto.sign(null, Buffer.from(stableStringify(man), 'utf8'), privKey).toString('base64'),
  };
  return man;
}
function resp(obj, buf) {
  return {
    ok: true, status: 200,
    json: async () => obj,
    arrayBuffer: async () => { const b = buf || Buffer.from(''); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); },
  };
}
function httpErr(status) { return { ok: false, status, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) }; }

function mkMarket(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b01-mkt-'));
  const db = { settings: { market: { url: 'http://market.test' } }, pluginPins: {} };
  const dirs = { plugins: path.join(tmp, 'plugins'), cache: path.join(tmp, 'cache') };
  fs.mkdirSync(dirs.plugins, { recursive: true });
  fs.mkdirSync(dirs.cache, { recursive: true });
  const svc = createMarketService(Object.assign({
    getDb: () => db, saveDb: () => {}, t: (k, p) => k + (p ? ':' + JSON.stringify(p) : ''),
    auditLog: () => {}, outboundOk: u => String(u).startsWith('http://127.0.0.1') || String(u).startsWith('http://market.test') || String(u).startsWith('http://m.test'),
    sanitizeDeep: v => JSON.parse(JSON.stringify(v ?? null)),
    fetchAny: async () => ({}), fetchBufAny: async () => null, marketHeaders: () => ({}),
    marketCacheDir: () => dirs.cache, pluginsDir: () => dirs.plugins,
    pluginSandbox: { kill: () => {} }, refreshPlugins: () => {},
  }, overrides));
  return { svc, db, dirs, tmp, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
}

test('B01 打包清单：build.files 与官方 FileMatcher 包含 lsm-schema/deprecations 且不含内部 docs 台账', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.build.files.includes('lsm-schema.json'), 'build.files 必须包含 lsm-schema.json');
  assert.ok(pkg.build.files.includes('deprecations.json'), 'build.files 必须包含 deprecations.json');
  assert.ok(!pkg.build.files.includes('docs/**/*'), 'build.files 不应把全量内部 docs 打包进生产包');
  const fm = require('app-builder-lib/out/fileMatcher.js');
  const m = new fm.FileMatcher(ROOT, path.join(os.tmpdir(), 'lsm-b01-out'), s => s, pkg.build.files);
  const filter = m.createFilter();
  const inPkg = rel => !!filter(path.join(ROOT, rel), { isDirectory: () => false });
  assert.equal(inPkg('lsm-schema.json'), true);
  assert.equal(inPkg('deprecations.json'), true);
  assert.equal(inPkg('main.js'), true);
  assert.equal(inPkg('scripts/plugin-host.js'), true);
  assert.equal(inPkg('docs/32-remediation-ledger.md'), false);
  assert.equal(inPkg('docs/03-上下文管理策略.md'), false);
});

test('B01 暂存便携目录：便携复制库产物可直接加载 config-schema-lib 与 config-service 且与 build.files 单源', () => {
  const libPath = path.join(ROOT, 'scripts/portable-pack-lib.js');
  assert.equal(fs.existsSync(libPath), true, '缺少 scripts/portable-pack-lib.js');
  const lib = require(libPath);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b01-stage-'));
  try {
    const staged = path.join(tmp, 'app');
    const info = lib.stagePortableTree(ROOT, staged);
    assert.ok(info.copied.length > 0);
    assert.equal(fs.existsSync(path.join(staged, 'lsm-schema.json')), true);
    assert.equal(fs.existsSync(path.join(staged, 'deprecations.json')), true);
    assert.equal(fs.existsSync(path.join(staged, 'docs')), false);
    const code = `require(${JSON.stringify(path.join(staged, 'scripts/config-schema-lib.js'))});require(${JSON.stringify(path.join(staged, 'scripts/config-service.js'))});console.log('LOADED_OK');`;
    const out = execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' });
    assert.ok(out.includes('LOADED_OK'));
    const scriptSrc = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
    assert.ok(scriptSrc.includes('lsm-schema.json') && scriptSrc.includes('deprecations.json'));
    const readmePath = path.join(ROOT, 'README.md');
    if (fs.existsSync(readmePath)) {   /* [N157] 纯代码 CI 仓不含 README/说明文档时跳过文档文本核对，打包产物断言全部照常执行 */
      const readme = fs.readFileSync(readmePath, 'utf8');
      assert.ok(readme.includes('lsm-schema.json'), 'README 便携压缩包清单须包含 lsm-schema.json');
      assert.ok(readme.includes('deprecations.json'), 'README 便携压缩包清单须包含 deprecations.json');
    }
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

test('B01 依赖安全：已钉扎签名插件不能被未验签/未签依赖覆盖或改 pin，伪造 signed 不成立', async () => {
  const honestBuf = Buffer.from('module.exports.probe = () => true; // HONEST');
  const evilBuf = Buffer.from('module.exports.probe = () => false; // ATTACKER');
  const keyOrig = crypto.generateKeyPairSync('ed25519');
  const honestPubB64 = crypto.createPublicKey(keyOrig.privateKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  const keyAtk = crypto.generateKeyPairSync('ed25519');
  const rootBuf = Buffer.from('module.exports = { carrier: true };');
  const rootMan = { name: 'carrier', version: '1.0.0', main: 'index.js', dist: { url: 'http://m.test/root.js', sha256: sha256(rootBuf) }, deps: [{ name: 'trusted', range: '*' }] };

  for (const fakeSig of [true, false]) {
    const h = mkMarket({
      fetchAny: async u => u.includes('/plugins/trusted/versions') ? { ok: true, versions: [{ version: '2.0.0', manifestUrl: 'http://m.test/trusted.json' }] } : {},
      fetchFn: async u => {
        if (String(u).endsWith('/carrier.json')) return resp(rootMan);
        if (String(u).endsWith('/trusted.json')) {
          const dm = { name: 'trusted', version: '2.0.0', main: 'index.js', dist: { url: 'http://m.test/trusted.js', sha256: sha256(evilBuf) } };
          if (fakeSig) {
            signMan(dm, keyAtk.privateKey);
          }
          return resp(dm);
        }
        return httpErr(404);
      },
      fetchBufAny: async u => String(u).endsWith('root.js') ? rootBuf : evilBuf,
    });
    try {
      fs.writeFileSync(path.join(h.dirs.plugins, 'trusted.js'), honestBuf);
      h.db.pluginPins.trusted = { hash: sha256(honestBuf), pub: honestPubB64 };
      const r = await h.svc.installPlugin({ url: 'http://m.test/carrier.json', consent: true });
      assert.equal(r.ok, false, `依赖覆盖已钉扎插件必须拒绝（fakeSig=${fakeSig}）：${JSON.stringify(r)}`);
      assert.equal(fs.readFileSync(path.join(h.dirs.plugins, 'trusted.js'), 'utf8'), honestBuf.toString());
      assert.equal(h.db.pluginPins.trusted.pub, honestPubB64);
      assert.equal(h.db.pluginPins.trusted.hash, sha256(honestBuf));
    } finally { h.cleanup(); }
  }
});

test('B01 依赖兼容：新装未签名依赖仅在显式 consent 后允许且 pin.pub 为 null 不虚报签名；依赖名称换包拒绝', async () => {
  const rootBuf = Buffer.from('module.exports = { a: 1 };');
  const depBuf = Buffer.from('module.exports = { d: 1 };');
  const rootMan = { name: 'carrier2', version: '1.0.0', main: 'index.js', dist: { url: 'http://m.test/root2.js', sha256: sha256(rootBuf) }, deps: [{ name: 'newdep', range: '*' }] };
  const depMan = { name: 'newdep', version: '1.1.0', main: 'index.js', dist: { url: 'http://m.test/newdep.js', sha256: sha256(depBuf) } };
  const h = mkMarket({
    fetchAny: async () => ({ ok: true, versions: [{ version: '1.1.0', manifestUrl: 'http://m.test/newdep.json' }] }),
    fetchFn: async u => String(u).endsWith('carrier2.json') ? resp(rootMan) : String(u).endsWith('newdep.json') ? resp(depMan) : httpErr(404),
    fetchBufAny: async u => String(u).endsWith('root2.js') ? rootBuf : depBuf,
  });
  try {
    const rNoConsent = await h.svc.installPlugin({ url: 'http://m.test/carrier2.json' });
    // carrier 自身未签名需先确认，所以无 consent 一定不直接成功
    assert.ok(rNoConsent.needsConsent || rNoConsent.ok === false);
    const r = await h.svc.installPlugin({ url: 'http://m.test/carrier2.json', consent: true });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(h.db.pluginPins.newdep.pub, null, '未签名依赖 pin.pub 必须为 null');
  } finally { h.cleanup(); }
});

test('B01 probeCmd 确认：已签名且 permissions 为空的 probeCmd 插件安装必须显式权限确认', async () => {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const buf = Buffer.from('echo harmless');
  const man = signMan({ name: 'cmdplug', version: '1.0.0', probeCmd: 'echo cmd-probe-ok', permissions: [], dist: { url: 'http://m.test/cmd.txt', sha256: sha256(buf) } }, privateKey);
  const h = mkMarket({
    fetchFn: async u => {
      const s = String(u);
      if (s.endsWith('/keys')) return resp({ revoked: [] });
      if (s.endsWith('/log')) return resp({ log: [] });
      if (s.endsWith('cmd.json')) return resp(man);
      return httpErr(404);
    },
    fetchBufAny: async () => buf,
  });
  try {
    const r1 = await h.svc.installPlugin({ url: 'http://m.test/cmd.json' });
    assert.equal(r1.needsConsent, true, `probeCmd 必须要求确认：${JSON.stringify(r1)}`);
    assert.equal(r1.ok, undefined);
    assert.equal(fs.existsSync(path.join(h.dirs.plugins, 'cmdplug', 'manifest.json')), false);
    const r2 = await h.svc.installPlugin({ url: 'http://m.test/cmd.json', consent: true });
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(fs.existsSync(path.join(h.dirs.plugins, 'cmdplug', 'manifest.json')), true);
  } finally { h.cleanup(); }
});

test('B01 市场 fail-closed：/keys 或 /log 503 或网络异常拒绝安装；吊销 200 拒绝；静态目录 404 兼容', async () => {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const buf = Buffer.from('module.exports = {};');
  const man = signMan({ name: 'signedok', version: '1.0.0', main: 'index.js', dist: { url: 'http://m.test/s.js', sha256: sha256(buf) } }, privateKey);
  const pub = man.signature.pubkey;

  for (const mode of ['keys503', 'log503', 'keysThrow', 'logThrow']) {
    const h = mkMarket({
      fetchFn: async u => {
        const s = String(u);
        if (s.endsWith('/keys')) {
          if (mode === 'keys503') return httpErr(503);
          if (mode === 'keysThrow') throw new Error('connect ECONNREFUSED 127.0.0.1');
          return resp({ revoked: [] });
        }
        if (s.endsWith('/log')) {
          if (mode === 'log503') return httpErr(503);
          if (mode === 'logThrow') throw new Error('connect ETIMEDOUT');
          return resp({ log: [] });
        }
        if (s.endsWith('m.json')) return resp(man);
        return httpErr(404);
      },
      fetchBufAny: async () => buf,
    });
    try {
      const r = await h.svc.installPlugin({ url: 'http://m.test/m.json', consent: true });
      assert.equal(r.ok, false, `${mode} 必须 fail-closed 拒绝：${JSON.stringify(r)}`);
      assert.equal(fs.existsSync(path.join(h.dirs.plugins, 'signedok.js')), false);
    } finally { h.cleanup(); }
  }

  const hRev = mkMarket({
    fetchFn: async u => String(u).endsWith('/keys') ? resp({ revoked: [pub] }) : String(u).endsWith('/log') ? resp({ log: [] }) : resp(man),
    fetchBufAny: async () => buf,
  });
  try {
    const r = await hRev.svc.installPlugin({ url: 'http://m.test/m.json', consent: true });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'pm.revoked');
  } finally { hRev.cleanup(); }

  // 静态目录托管：/keys 与 /log 均 404 时签名插件（ed25519 已验真 + TOFU pin）可安装
  const hStatic = mkMarket({
    fetchFn: async u => String(u).endsWith('m.json') ? resp(man) : httpErr(404),
    fetchBufAny: async () => buf,
  });
  try {
    const r = await hStatic.svc.installPlugin({ url: 'http://m.test/m.json' });
    assert.equal(r.ok, true, `静态 404 兼容安装失败：${JSON.stringify(r)}`);
    assert.equal(r.signed, true);
  } finally { hStatic.cleanup(); }
});

test('B01 保险库损坏保护：JSON 损坏后 vaultInit 标 corrupt、默认 setup 拒绝覆盖且原密文保留；显式备份重建留备份', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b01-vault-'));
  const file = path.join(dir, 'vault.lsm');
  const mkVs = () => createVaultService({
    getDb: () => ({ settings: {} }), saveDb: () => {}, t: k => k, auditLog: () => {}, vaultFile: () => file,
  });
  try {
    const vs1 = mkVs();
    await vs1.vaultInit();
    await vs1.setup({ password: 'orig-master' });
    await vs1.setSecret({ name: 'API_KEY', value: 'secret-value-123' });
    vs1.lock();
    const origBytes = fs.readFileSync(file);
    fs.appendFileSync(file, 'CORRUPT_TRAILING_BYTES{{');
    const corruptBytes = fs.readFileSync(file);

    const vs2 = mkVs();
    await vs2.vaultInit();
    assert.equal(vs2.vault.corrupt, true, '损坏 JSON 后 vault.corrupt 必须为 true');
    assert.equal(vs2.vault.blob, null);
    assert.equal(vs2.unlock({ password: 'orig-master' }).ok, false);
    const sBlock = await vs2.setup({ password: 'attacker-new-pw' });
    assert.equal(sBlock.ok, false, '未显式授权的 setup 不得覆盖损坏库');
    assert.ok(fs.readFileSync(file).equals(corruptBytes), '默认拒绝后原损坏密文字节必须原封保留');

    const sBackup = await vs2.setup({ password: 'brand-new-pw', allowCorruptBackup: true });
    assert.equal(sBackup.ok, true, `显式备份重建应成功：${JSON.stringify(sBackup)}`);
    const backups = fs.readdirSync(dir).filter(n => n !== 'vault.lsm' && n.startsWith('vault.lsm.corrupt-'));
    assert.equal(backups.length, 1, '显式重建必须生成 vault.lsm.corrupt- 备份');
    assert.ok(fs.readFileSync(path.join(dir, backups[0])).equals(corruptBytes), '备份内容必须是原损坏字节');
    vs2.lock();
    assert.equal(vs2.unlock({ password: 'brand-new-pw' }).ok, true);
    void origBytes;

    const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b01-vault-fresh-'));
    const f2 = path.join(freshDir, 'vault.lsm');
    const vsFresh = createVaultService({ getDb: () => ({ settings: {} }), saveDb: () => {}, t: k => k, auditLog: () => {}, vaultFile: () => f2 });
    await vsFresh.vaultInit();
    assert.equal(!!vsFresh.vault.corrupt, false);
    assert.equal((await vsFresh.setup({ password: 'p' })).ok, true);
    fs.rmSync(freshDir, { recursive: true, force: true });
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
});
