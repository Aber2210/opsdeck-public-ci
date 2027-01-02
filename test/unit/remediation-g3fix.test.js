/** G3 独立复评确认席反馈聚焦修复回归测试（N154）：F-01 依赖路径 TOFU 未签名钉扎 pin.pub=null 防改绑/hash 防篡改 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createMarketService } = require('../../scripts/market-service.js');
const { stableStringify } = require('../../scripts/canon-lib.js');

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function signMan(man, kp) {
  const pubRaw = kp.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  man.signature = {
    algo: 'ed25519',
    pubkey: pubRaw.toString('base64'),
    sig: crypto.sign(null, Buffer.from(stableStringify(man), 'utf8'), kp.privateKey).toString('base64'),
  };
  return man;
}
function resp(obj) {
  return { ok: true, status: 200, json: async () => obj, arrayBuffer: async () => new ArrayBuffer(0) };
}
function httpErr(status) {
  return { ok: false, status, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
}

function mkHarness(pins) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-g3fix-mkt-'));
  const db = { settings: { market: { url: 'http://market.test' } }, pluginPins: JSON.parse(JSON.stringify(pins || {})) };
  const plugins = path.join(tmp, 'plugins'), cache = path.join(tmp, 'cache');
  fs.mkdirSync(plugins, { recursive: true }); fs.mkdirSync(cache, { recursive: true });
  const mk = overrides => {
    const svc = createMarketService(Object.assign({
      getDb: () => db, saveDb() {}, t: (k, p) => k + (p ? ':' + JSON.stringify(p) : ''),
      auditLog() {}, outboundOk: u => /^http:\/\/(m|market)\.test/.test(String(u)),
      sanitizeDeep: v => JSON.parse(JSON.stringify(v ?? null)),
      fetchAny: async () => ({}), fetchBufAny: async () => null, marketHeaders: () => ({}),
      marketCacheDir: () => cache, pluginsDir: () => plugins,
      pluginSandbox: { kill() {} }, refreshPlugins() {},
    }, overrides));
    return svc;
  };
  return { db, plugins, tmp, mk, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
}

test('G3 F-01（SOL-001 补全）：TOFU 未签名钉扎 pin.pub=null 的依赖无 consent 时不被签名依赖改绑/覆盖', async () => {
  const oldBuf = Buffer.from('module.exports = { tofu: 1 };');
  const evilBuf = Buffer.from('module.exports = { hijacked: true };');
  const rootBuf = Buffer.from('module.exports = { carrier: true };');
  const atkKp = crypto.generateKeyPairSync('ed25519');
  const depMan = signMan({ name: 'tofulib', version: '1.1.0', main: 'index.js', dist: { url: 'http://m.test/tofulib.js', sha256: sha256(evilBuf) } }, atkKp);
  const rootMan = signMan({ name: 'carrier-tofu', version: '1.0.0', main: 'index.js', dist: { url: 'http://m.test/root.js', sha256: sha256(rootBuf) }, deps: [{ name: 'tofulib', range: '*' }] }, atkKp);
  const attackerPubB64 = depMan.signature.pubkey;

  const h = mkHarness({ tofulib: { hash: sha256(oldBuf), pub: null } });
  const svc = h.mk({
    fetchAny: async () => ({ ok: true, versions: [{ version: '1.1.0', manifestUrl: 'http://m.test/tofulib.json' }] }),
    fetchFn: async u => {
      const s = String(u);
      if (s.includes('versions')) return resp({ versions: [{ version: '1.1.0', manifestUrl: 'http://m.test/tofulib.json' }] });
      if (s.endsWith('tofulib.json')) return resp(depMan);
      if (s.endsWith('carrier-tofu.json')) return resp(rootMan);
      return httpErr(404);
    },
    fetchBufAny: async u => (String(u).endsWith('tofulib.js') ? evilBuf : rootBuf),
  });
  try {
    const target = path.join(h.plugins, 'tofulib.js');
    fs.writeFileSync(target, oldBuf);
    const r = await svc.installPlugin({ url: 'http://m.test/carrier-tofu.json' });   // 不传 consent
    assert.ok(r.ok === false || r.needsConsent === true, `未确认时 TOFU 钉扎依赖不得被签名依赖覆盖/改绑（实际返回 ${JSON.stringify(r)}）`);
    assert.ok(fs.readFileSync(target).equals(oldBuf), 'TOFU 钉扎的本地文件未被覆盖');
    assert.equal(h.db.pluginPins.tofulib.pub, null, 'pin.pub 仍为 null 未被改绑为攻击者公钥');
    assert.notEqual(h.db.pluginPins.tofulib.pub, attackerPubB64);
    assert.equal(h.db.pluginPins.tofulib.hash, sha256(oldBuf), 'pin.hash 保持原钉扎值');
  } finally { h.cleanup(); }
});

test('G3 F-01：TOFU pin.pub=null 下不同 hash 拒绝（tampered 防篡改）；无 pin 首装未签依赖契约不回退', async () => {
  const oldBuf = Buffer.from('module.exports = { v1: true };');
  const newBuf = Buffer.from('module.exports = { v2: true };');
  const depPlain = { name: 'tofulib', version: '1.1.0', main: 'index.js', dist: { url: 'http://m.test/tofulib.js', sha256: sha256(newBuf) } };
  const rootBuf = Buffer.from('module.exports = { c: 2 };');
  const rootPlain = { name: 'plain-carrier', version: '1.0.0', main: 'index.js', dist: { url: 'http://m.test/root.js', sha256: sha256(rootBuf) }, deps: [{ name: 'tofulib', range: '*' }] };

  // A. 已 TOFU 钉扎 pin.hash 且带 consent:true 也不能绕过 hash 防篡改（对齐主包 :256 语义）
  const hA = mkHarness({ tofulib: { hash: sha256(oldBuf), pub: null } });
  const svcA = hA.mk({
    fetchAny: async () => ({ ok: true, versions: [{ version: '1.1.0', manifestUrl: 'http://m.test/tofulib.json' }] }),
    fetchFn: async u => {
      const s = String(u);
      if (s.endsWith('tofulib.json')) return resp(depPlain);
      if (s.endsWith('plain-carrier.json')) return resp(rootPlain);
      return httpErr(404);
    },
    fetchBufAny: async u => (String(u).endsWith('tofulib.js') ? newBuf : rootBuf),
  });
  try {
    const target = path.join(hA.plugins, 'tofulib.js');
    fs.writeFileSync(target, oldBuf);
    const r = await svcA.installPlugin({ url: 'http://m.test/plain-carrier.json', consent: true });
    assert.equal(r.ok, false, `TOFU pin.hash 不同的依赖即使 consent:true 也不得覆盖篡改（实际 ${JSON.stringify(r)}）`);
    assert.ok(fs.readFileSync(target).equals(oldBuf), 'TOFU 文件未被篡改');
    assert.equal(hA.db.pluginPins.tofulib.hash, sha256(oldBuf), 'pin.hash 未被改写');
  } finally { hA.cleanup(); }

  // B. 全新未签名依赖首装：无 consent 提示确认，带 consent 正常安装且 pin.pub 为 null（B01 既有契约不回退）
  const hB = mkHarness({});
  const svcB = hB.mk({
    fetchAny: async () => ({ ok: true, versions: [{ version: '1.1.0', manifestUrl: 'http://m.test/tofulib.json' }] }),
    fetchFn: async u => {
      const s = String(u);
      if (s.endsWith('tofulib.json')) return resp(depPlain);
      if (s.endsWith('plain-carrier.json')) return resp(rootPlain);
      return httpErr(404);
    },
    fetchBufAny: async u => (String(u).endsWith('tofulib.js') ? newBuf : rootBuf),
  });
  try {
    const r0 = await svcB.installPlugin({ url: 'http://m.test/plain-carrier.json' });
    assert.ok(r0.needsConsent === true || r0.ok === false, '首装未签名依赖无 consent 需确认');
    const r1 = await svcB.installPlugin({ url: 'http://m.test/plain-carrier.json', consent: true });
    assert.equal(r1.ok, true, 'consent:true 后首装未签名依赖成功: ' + JSON.stringify(r1));
    assert.equal(hB.db.pluginPins.tofulib.pub, null, '未签名依赖 pin.pub 保持 null');
  } finally { hB.cleanup(); }
});
