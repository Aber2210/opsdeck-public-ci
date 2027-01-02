/** [N208-B6B] 安全纵深与运行时韧性 + 数据辅助/品牌/后台早退收尾回归测试 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { verifyAssertion } = require('../../scripts/webauthn-lib.js');
const { createLanService } = require('../../scripts/lan-service.js');
const { createPluginService } = require('../../scripts/plugin-service.js');
const { verifyPluginDir } = require('../../scripts/plugin-verify-lib.js');
const { stableStringify } = require('../../scripts/canon-lib.js');
const { assertSafeUrl, createSafeFetch, isLoopbackHost } = require('../../scripts/safe-url-lib.js');
const { createAnalysisService } = require('../../scripts/analysis-service.js');
const { loadRuntimeConfig } = require('../../scripts/runtime-config-lib.js');
const { createDataService } = require('../../scripts/data-service.js');
const { createDataSyncService } = require('../../scripts/data-sync-service.js');
const { createFedService } = require('../../scripts/fed-service.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const mkTmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rmTmp = d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} };

function httpJson(port, urlPath, body, hostHeader) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body || {}));
    const req = http.request({
      host: '127.0.0.1', port, path: urlPath, method: 'POST',
      headers: {
        'Content-Type': 'application/json', 'Content-Length': payload.length,
        ...(hostHeader ? { Host: hostHeader } : {}),
      },
    }, res => {
      let txt = '';
      res.on('data', c => { txt += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(txt); } catch {} resolve({ status: res.statusCode, body: j }); });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('B6B-1a: verifyAssertion 恒拒 crossOrigin 且 requireUV 强制 UV 标志', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const rpId = '127.0.0.1', challenge = Buffer.from('b6b-challenge-32-bytes-padding!!').toString('base64url');
  const origin = 'http://127.0.0.1:19999';
  const makeCase = (crossOrigin, flags) => {
    const ad = Buffer.concat([crypto.createHash('sha256').update(rpId).digest(), Buffer.from([flags, 0, 0, 0, 5])]);
    const cj = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin }));
    const sig = crypto.sign('sha256', Buffer.concat([ad, crypto.createHash('sha256').update(cj).digest()]), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    return { spkiB64, authenticatorDataB64: ad.toString('base64url'), clientDataJSONB64: cj.toString('base64url'), signatureB64: sig.toString('base64url'), expectedChallenge: challenge, rpId, expectedOrigin: origin, prevCount: 0 };
  };
  const normal = verifyAssertion(makeCase(false, 0x01));
  assert.equal(normal.ok, true, '正常 UP 断言在 requireUV 默认 false 下应通过: ' + JSON.stringify(normal));
  const cross = verifyAssertion(makeCase(true, 0x05));
  assert.equal(cross.ok, false, 'crossOrigin:true 必须拒绝');
  const noUv = verifyAssertion(Object.assign(makeCase(false, 0x01), { requireUV: true }));
  assert.equal(noUv.ok, false, 'requireUV:true 且 UV 位未置位必须拒绝');
  const withUv = verifyAssertion(Object.assign(makeCase(false, 0x05), { requireUV: true }));
  assert.equal(withUv.ok, true, 'requireUV:true 且 UV 位置位且签名有效应通过');
});

test('B6B-1b: LAN 断言/ops/agent HTTP 入口拒绝伪造 Host 头，合法 loopback Host 不误伤', async () => {
  const tmp = mkTmp('lsm-b6b-lan-');
  const port = await new Promise(r => { const s = require('net').createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const db = { settings: { lan: { enabled: true, port, token: 'abc123b6', ops: true, bioEnabled: true, bioCreds: [{ spki: 'x', credentialId: 'c1', signCount: 0 }], rpIdMode: 'custom', rpIdCustom: '127.0.0.1' } }, services: [], alertHistory: [], credEvents: [], agentProposals: [] };
  const svc = createLanService({
    getDb: () => db, saveDb: () => {}, getUserData: () => tmp, t: k => k, resolvedLang: () => 'zh-CN',
    send() {}, auditLog() {}, sendWebhook() {}, launchServiceById: () => ({ ok: true }), stopServiceById: () => ({}),
    running: new Map(), healthState: new Map(), lastMetrics: new Map(), urlState: new Map(),
    closeHttpServer: s => new Promise(r => { try { s.closeAllConnections(); s.close(() => r()); } catch { r(); } }),
    listenHttp: (s, p) => new Promise((r, j) => { s.once('error', j); s.listen(p, '127.0.0.1', r); }),
    eqToken: (a, b) => String(a) === String(b), scryptVerifyFn: async () => false,
    verifyAssertionFn: () => ({ ok: false, error: 'bad sig' }), writeJsonAtomicFn: async () => {}, opsLimiter: () => true,
  });
  await svc.startLanServer();
  try {
    for (const [ep, payload] of [
      ['/t/abc123b6/api/bio/gate', {}],
      ['/t/abc123b6/api/ops', { confirm: true, serviceId: 's1', op: 'start' }],
      ['/t/abc123b6/api/agent', { confirm: true, id: 'p1', approve: true }],
    ]) {
      const evil = await httpJson(port, ep, payload, 'evil.example');
      assert.equal(evil.status, 400, ep + ' 伪造 Host 应返回 400，实得 ' + JSON.stringify(evil));
      assert.equal(evil.body && evil.body.error, 'Host 头不在允许的 LAN RP 来源内');
      const good = await httpJson(port, ep, payload, `127.0.0.1:${port}`);
      assert.notEqual(good.status, 400, ep + ' 合法 loopback Host 不应触发 Host 头 400');
    }
  } finally {
    try { await svc.stopLanServer(); } catch {}
    rmTmp(tmp);
  }
});

test('B6B-2: PluginSandbox 行缓冲上限防内存膨胀、kill 宽限后 SIGKILL、超时重启清理同代 pending', async () => {
  class FakeChild extends EventEmitter {
    constructor(exitOnTerm = false) {
      super();
      this.pid = 43210;
      this.exitCode = null;
      this.stdout = new EventEmitter();
      this.stderr = new EventEmitter();
      this.stdin = { writes: [], write(s) { this.writes.push(s); } };
      this.signals = [];
      this.exitOnTerm = exitOnTerm;
    }
    kill(sig) {
      const s = sig || 'SIGTERM';
      this.signals.push(s);
      if (s === 'SIGKILL' || this.exitOnTerm) { this.exitCode = 0; this.emit('exit', 0, s); }
    }
  }
  const mkSvc = children => createPluginService({
    getDb: () => ({ pluginPins: {} }), saveDb: () => {}, pluginsDir: () => os.tmpdir(),
    verifyPluginDir: () => ({ status: 'ok' }), spawnFn: () => { const c = new FakeChild(false); children.push(c); return c; },
  });

  /* 1) pbuf 超上限：清理 pending 并终止宿主 */
  const children1 = [];
  const svc1 = mkSvc(children1);
  const sb1 = new svc1.PluginSandbox({ group: 'plain', maxLineBytes: 1024, killGraceMs: 30, timeoutMs: 500 });
  try {
    const p = sb1.call('any', {});
    const c = children1[0];
    c.stdout.emit('data', Buffer.from('x'.repeat(2048)));   /* 无换行持续累积 */
    const r = await Promise.race([p, sleep(250).then(() => 'STILL_PENDING')]);
    assert.notEqual(r, 'STILL_PENDING', '行缓冲超限后挂起请求必须立即 settle');
    assert.equal(r && r.ok, false);
    assert.ok(c.signals.length >= 1, '超限后必须 kill 宿主');
    assert.equal(sb1.pending.size, 0);
  } finally { sb1.kill(); }

  /* 2) kill 忽略 SIGTERM 的宿主在宽限期后收到 SIGKILL；正常退出不补 SIGKILL */
  const children2 = [];
  const sb2 = new (mkSvc(children2).PluginSandbox)({ group: 'plain', killGraceMs: 40 });
  sb2.start();
  sb2.kill();
  await sleep(120);
  assert.ok(children2[0].signals.includes('SIGKILL'), '忽略 SIGTERM 后必须升级 SIGKILL，实得 ' + JSON.stringify(children2[0].signals));
  const children3 = [];
  const sb3 = new (mkSvc(children3).PluginSandbox)({ group: 'plain', killGraceMs: 40 });
  sb3.start();
  children3[0].exitOnTerm = true;
  sb3.kill();
  await sleep(120);
  assert.deepEqual(children3[0].signals, ['SIGTERM'], '正常 SIGTERM 退出后不得再发 SIGKILL');

  /* 3) 超时重启宿主：同代其它残留 pending 立即失败 settle 不悬挂 */
  const children4 = [];
  const sb4 = new (mkSvc(children4).PluginSandbox)({ group: 'plain', timeoutMs: 80 });
  try {
    const p1 = sb4.call('a', {});
    await sleep(50);
    let secondSettled = null;
    const p2 = sb4.call('b', {}).then(r => { secondSettled = r; return r; });
    const r1 = await Promise.race([p1, sleep(400).then(() => 'TIMEOUT_P1')]);
    assert.equal(r1, false, '超时请求本身保留 resolve(false) 布尔约定');
    await sleep(50);
    assert.notEqual(secondSettled, null, '宿主超时重启后同代其它 pending 必须立即 settle，不得悬挂到各自 5s 超时');
    assert.ok(secondSettled === false || (secondSettled && secondSettled.ok === false));
    await p2;
  } finally { sb4.kill(); }
});

test('B6B-3: 签名无 files manifest 首扫不改写字节、二次扫描 ok、改 main.js 判 tampered；main realpath 逃逸拒绝', () => {
  const dir = mkTmp('lsm-b6b-sigp-');
  try {
    fs.writeFileSync(path.join(dir, 'main.js'), 'module.exports = { probe(){ return true; } }');
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const pubB64 = publicKey.export({ type: 'spki', format: 'der' }).slice(-32).toString('base64');
    const mfObj = { name: 'sig-nofiles', version: '1.0.0', main: 'main.js' };
    const sig = crypto.sign(null, Buffer.from(stableStringify(mfObj), 'utf8'), privateKey);
    mfObj.signature = { algo: 'ed25519', pubkey: pubB64, sig: sig.toString('base64') };
    const mf = path.join(dir, 'manifest.json');
    fs.writeFileSync(mf, JSON.stringify(mfObj, null, 2));
    const beforeBytes = fs.readFileSync(mf);
    let pin;
    const persistPin = p => { pin = p; };
    const r1 = verifyPluginDir({ dirAbs: dir, mf, manifest: JSON.parse(beforeBytes.toString('utf8')), pin, persistPin });
    assert.equal(r1.status, 'ok');
    assert.equal(r1.signed, true);
    assert.ok(fs.readFileSync(mf).equals(beforeBytes), '带签名 manifest 绝不可回写 files 导致签名失效');
    const r2 = verifyPluginDir({ dirAbs: dir, mf, manifest: JSON.parse(fs.readFileSync(mf, 'utf8')), pin, persistPin });
    assert.equal(r2.status, 'ok', '二次扫描应保持签名有效且 ok: ' + JSON.stringify(r2));
    fs.writeFileSync(path.join(dir, 'main.js'), 'module.exports = { probe(){ return false; } }');
    const r3 = verifyPluginDir({ dirAbs: dir, mf, manifest: JSON.parse(fs.readFileSync(mf, 'utf8')), pin, persistPin });
    assert.equal(r3.status, 'tampered', 'pin.hash 钉扎下改 main.js 必须判 tampered');

    /* 无签名存量插件仍保留回写兼容 */
    const dir2 = mkTmp('lsm-b6b-legp-');
    try {
      fs.writeFileSync(path.join(dir2, 'index.js'), '1');
      fs.writeFileSync(path.join(dir2, 'manifest.json'), JSON.stringify({ name: 'legacy-nosig' }));
      verifyPluginDir({ dirAbs: dir2, mf: path.join(dir2, 'manifest.json'), manifest: { name: 'legacy-nosig' }, pin: undefined, persistPin: () => {} });
      assert.ok(Array.isArray(JSON.parse(fs.readFileSync(path.join(dir2, 'manifest.json'), 'utf8')).files));
    } finally { rmTmp(dir2); }

    /* main 指向目录外真实文件（路径穿越或符号链接）→ tampered */
    const parent = path.dirname(dir);
    const outsideName = 'outside-b6b-' + path.basename(dir) + '.js';
    const outsidePath = path.join(parent, outsideName);
    fs.writeFileSync(outsidePath, 'global.pwned = true;');
    try {
      const dir3 = mkTmp('lsm-b6b-escp-');
      try {
        fs.writeFileSync(path.join(dir3, 'manifest.json'), '{}');
        const relMain = path.relative(dir3, outsidePath);
        const rm = verifyPluginDir({ dirAbs: dir3, mf: path.join(dir3, 'manifest.json'), manifest: { name: 'esc', main: relMain }, pin: undefined, persistPin: () => {} });
        assert.equal(rm.status, 'tampered', 'main realpath 越出插件目录必须拒绝');
        let symlinkOk = true;
        try { fs.symlinkSync(outsidePath, path.join(dir3, 'link.js'), 'file'); } catch { symlinkOk = false; }
        if (symlinkOk) {
          const rs = verifyPluginDir({ dirAbs: dir3, mf: path.join(dir3, 'manifest.json'), manifest: { name: 'esc2', main: 'link.js' }, pin: undefined, persistPin: () => {} });
          assert.equal(rs.status, 'tampered', 'main 符号链接 realpath 越出目录必须拒绝');
        }
      } finally { rmTmp(dir3); }
    } finally { try { fs.unlinkSync(outsidePath); } catch {} void parent; }
  } finally { rmTmp(dir); }
});

test('B6B-4: settings-panels 渲染对 h.by / h.services / data-prop 的 x.id 做 HTML 转义', async () => {
  const root = path.join(__dirname, '..', '..');
  const boxes = {};
  const prevDoc = globalThis.document;
  globalThis.document = { getElementById: id => (boxes[id] = boxes[id] || { innerHTML: '' }) };
  globalThis.__b6bApi = {
    alertsHistory: async () => ({ ok: true, items: [] }), auditGet: async () => ({ ok: true, items: [] }),
    cfgsvcProposals: async () => ({ ok: true, proposals: [{ id: 'p1" onx="1', ts: 1, by: 'bob', summary: 's', tags: [], status: 'pending' }] }),
    cfgsvcHistory: async () => ({ ok: true, history: [{ ts: 1, by: '<img src=x onerror=alert(1)>', services: '<b>3</b>' }] }),
    calMonth: async () => ({ days: [] }),
  };
  globalThis.__b6bState = { settings: { configService: { url: 'http://cfg.local' } }, cfgProps: [], cfgStats: {}, cfgTag: '' };
  const dataUrl = code => 'data:text/javascript;base64,' + Buffer.from(code, 'utf8').toString('base64');
  const stubs = {
    '../ui.js': `export const api = globalThis.__b6bApi; export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); export const fmtTime = x => String(x); export const roleAllows = () => true;`,
    '../store.js': `export const state = globalThis.__b6bState;`,
    '../i18n.js': `export const t = k => k;`,
    '../app-lib.js': `export const hourlyAlertCounts = () => []; export const cfgProposalStats = () => ({});`,
    '../components/lanSecurityPanel.js': `export const hydrateLanSecurity = () => Promise.resolve();`,
  };
  try {
    let src = fs.readFileSync(path.join(root, 'src/js/views/settings-panels.js'), 'utf8');
    for (const [spec, code] of Object.entries(stubs)) src = src.split(`'${spec}'`).join(`'${dataUrl(code)}'`);
    const mod = await import(dataUrl(src));
    mod.hydrateSettingsPanels({});
    await sleep(50);
    const histHtml = (boxes.cfgHistBox && boxes.cfgHistBox.innerHTML) || '';
    const propHtml = (boxes.cfgPropsBox && boxes.cfgPropsBox.innerHTML) || '';
    assert.ok(histHtml.includes('&lt;img src=x'), 'h.by 必须转义 HTML 标签: ' + histHtml);
    assert.ok(!histHtml.includes('<img src=x'), '不得出现未转义 <img 标签');
    assert.ok(!histHtml.includes('<b>3</b>'), 'h.services 不得注入 HTML 标签');
    assert.ok(!propHtml.includes('data-prop="p1" onx="1"'), 'data-prop 属性值不得引号逃逸: ' + propHtml);
  } finally {
    globalThis.document = prevDoc;
    delete globalThis.__b6bApi; delete globalThis.__b6bState;
  }
});

test('B6B-5: SSRF loopback 窄通道与 analysis isLocal 精确主机判定（真实本机 HTTP 栈，不连外网）', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, choices: [{ message: { content: 'local pong' } }] }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const loopUrl = `http://127.0.0.1:${port}/v1/chat`;
  try {
    assert.equal(typeof isLoopbackHost, 'function');
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('127.42.1.9'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('192.168.1.5'), false);
    assert.equal(assertSafeUrl(loopUrl).ok, false, '默认仍拒 loopback');
    assert.equal(assertSafeUrl(loopUrl, { allowLoopback: true }).ok, true);
    assert.equal(assertSafeUrl(`http://localhost:${port}/v1`, { allowLoopback: true }).ok, true);
    assert.equal(assertSafeUrl('http://192.168.1.5:80', { allowLoopback: true }).ok, false, 'RFC1918 私网绝不因 allowLoopback 放行');

    const sf = createSafeFetch({ allowPrivate: false });
    const defTry = await sf(loopUrl).then(r => ({ ok: r.ok }), e => ({ err: e.code || e.message }));
    assert.equal(defTry.err, 'ERR_SSRF_BLOCKED', '默认 safeFetch 拒 loopback');
    const lbTry = await sf(loopUrl, { allowLoopback: true }).then(async r => ({ ok: r.ok, body: await r.json() }), e => ({ err: e.code || e.message }));
    assert.equal(lbTry.ok, true, 'allowLoopback:true 应成功访问本机临时 server: ' + JSON.stringify(lbTry));
    assert.equal(lbTry.body.ok, true);

    const rebound = createSafeFetch({ allowPrivate: false, lookup: async () => [{ address: '192.168.1.99', family: 4 }] });
    const rebTry = await rebound(`http://localhost:${port}/v1`, { allowLoopback: true }).then(r => ({ ok: r.ok }), e => ({ err: e.code || e.message }));
    assert.equal(rebTry.err, 'ERR_SSRF_BLOCKED', 'allowLoopback 下解析到非 loopback 地址必须拒绝（防 DNS 重绑定）');

    const baseDeps = {
      ensureClusters: () => new Map(), logBuf: new Map(), stripAnsi: s => s, redactText: s => s, sanitizeDeep: o => o,
      isValidServiceId: () => true, t: k => k, resolveEnvValue: v => v, extractLsmAction: () => null, proposeAction: async () => {},
      send() {}, writeJsonAtomic: async () => {}, analysisDir: () => os.tmpdir(),
      getDb: () => ({ settings: { llm: cfgRef.cur }, services: [{ id: 's1', name: 'svc', type: 'bash', commands: [] }] }),
    };
    const cfgRef = { cur: null };
    const analysis = createAnalysisService(Object.assign(baseDeps, {
      outboundOk: (u, o) => assertSafeUrl(u, { allowPrivate: false, allowLoopback: !!(o && o.allowLoopback) }).ok,
      fetchFn: (u, init) => createSafeFetch({ allowPrivate: false })(u, init),
    }));
    cfgRef.cur = { endpoint: 'https://evil.example/api/callback?next=localhost', apiKey: '', stream: false };
    const evilNoKey = await analysis.llmChat({ serviceId: 's1', message: 'hi' });
    assert.deepEqual(evilNoKey, { ok: false, error: 'llm.errKey' }, 'query 里含 localhost 的外域绝非本地免 key');
    cfgRef.cur = { endpoint: loopUrl, apiKey: '', stream: false };
    const localRes = await analysis.llmChat({ serviceId: 's1', message: 'hi' });
    assert.deepEqual(localRes, { ok: true, text: 'local pong', streamed: false }, 'loopback endpoint 默认窄放行无 key 本地推理');
    cfgRef.cur = { endpoint: loopUrl, apiKey: '', stream: false, allowLoopback: false };
    const localOff = await analysis.llmChat({ serviceId: 's1', message: 'hi' });
    assert.equal(localOff.ok, false);
    assert.equal(localOff.error, 'err.llmUrlDenied', 'allowLoopback:false 可显式关闭回环出站');
  } finally {
    await new Promise(r => server.close(r));
  }
});

test('B6B-6: 损坏/校验失败的 runtime-config.local.json 隔离为 .corrupt-* 并回退 base 配置', () => {
  const tmp = mkTmp('lsm-b6b-rtc-');
  try {
    const basePath = path.join(__dirname, '..', '..', 'runtime-config.json');
    const base = JSON.parse(fs.readFileSync(basePath, 'utf8'));
    const cfgFile = path.join(tmp, 'runtime-config.json');
    fs.writeFileSync(cfgFile, JSON.stringify(base));
    const localFile = path.join(tmp, 'runtime-config.local.json');
    fs.writeFileSync(localFile, '{broken local json');
    let out, threw = false;
    try { out = loadRuntimeConfig({ configPath: cfgFile, localOverridePath: localFile, env: {} }); } catch { threw = true; }
    assert.equal(threw, false, '损坏的本地覆盖文件不应让应用启动崩溃');
    assert.deepEqual(out.endpoints, base.endpoints);
    assert.equal(fs.existsSync(localFile), false, '坏文件应被移走');
    const quarantined = fs.readdirSync(tmp).filter(n => n.startsWith('runtime-config.local.json.corrupt-'));
    assert.equal(quarantined.length, 1, '必须保留 .corrupt-* 现场备份');
    assert.equal(fs.readFileSync(path.join(tmp, quarantined[0]), 'utf8'), '{broken local json');

    /* schema 校验失败的覆盖（如 owner 非字符串）同样隔离回退，不静默丢弃安全配置 */
    fs.writeFileSync(localFile, JSON.stringify({ update: { owner: 12345 } }));
    const out2 = loadRuntimeConfig({ configPath: cfgFile, localOverridePath: localFile, env: {} });
    assert.equal(out2.update.owner, base.update.owner);
    assert.equal(fs.readdirSync(tmp).filter(n => n.startsWith('runtime-config.local.json.corrupt-')).length, 2);
  } finally { rmTmp(tmp); }
});

test('B6B-7a: getDataPayload 图标路径回退到当前 icons 目录同名文件（不改 db 原对象）', () => {
  const tmp = mkTmp('lsm-b6b-icon-');
  try {
    const iconsDir = path.join(tmp, 'icons'), logsDirPath = path.join(tmp, 'logs');
    fs.mkdirSync(iconsDir); fs.mkdirSync(logsDirPath);
    const iconFile = path.join(iconsDir, 'pic.png');
    fs.writeFileSync(iconFile, 'PNG');
    const db = { services: [{ id: 's1', icon: { type: 'file', value: path.join(tmp, 'old-moved-dir', 'pic.png') } }], settings: { lan: {} }, profiles: [], workspaces: [], terminals: [], templates: [] };
    const svc = createDataService({
      getDb: () => db, saveDb() {}, hasCycle: () => false, t: k => k, auditLog() {},
      app: { getPath: () => tmp, getVersion: () => '1' }, getPlugins: () => [], BUILTIN_TEMPLATES: [], lanHttpsFingerprint: () => '',
      healthState: new Map(), fts: { ready: true, fatal: false }, vault: {}, running: new Map(), urlState: new Map(), ptyMod: null,
      logBuf: new Map(), logWriteQ: new Map(), logWriteDepth: new Map(), logBatcher: { discard() {} }, errClusters: new Map(), clusterDirty: new Map(),
      llmSessions: new Map(), healthTimers: new Map(), healthTimeouts: new Map(), healthGen: new Map(), healthHistory: new Map(),
      cancelAutoRestart() {}, alertState: new Map(), urlTail: new Map(), lastMetrics: new Map(), metricsHistory: new Map(), metrics: { prev: new Map() },
      exiting: new Map(), stopServiceById() {}, launchServiceById() {}, killTree() {}, broadcastStatus() {}, whichSync: () => null,
      analysisDir: () => tmp, logsDir: () => logsDirPath, iconsDir: () => iconsDir,
    });
    const payload = svc.getDataPayload();
    assert.equal(payload.services[0].icon.value, iconFile, '旧绝对路径不存在时应回退到 iconsDir 同名图标');
    assert.ok(fs.existsSync(payload.services[0].icon.value));
    assert.ok(!db.services[0].icon.value.includes('icons' + path.sep + 'pic.png'), '不直接篡改原 db 对象');
  } finally { rmTmp(tmp); }
});

test('B6B-7b: createExamples 不覆盖已有同名用户文件且目录名去重；saveServiceDirect 同 path 去重', async () => {
  const tmp = mkTmp('lsm-b6b-ex-');
  try {
    const parent = path.join(tmp, 'examples');
    fs.mkdirSync(path.join(parent, 'hello-node'), { recursive: true });
    fs.writeFileSync(path.join(parent, 'hello-node', 'package.json'), '{"userOwned":true}');
    fs.writeFileSync(path.join(parent, 'hello-node', 'index.js'), '// user code keep me');
    const db = { services: [], settings: { lan: {} } };
    const svc = createDataService({
      getDb: () => db, saveDb() {}, hasCycle: () => false, t: k => k, auditLog() {},
      app: { getPath: () => tmp, getVersion: () => '1' }, getPlugins: () => [], BUILTIN_TEMPLATES: [], lanHttpsFingerprint: () => '',
      healthState: new Map(), fts: { ready: true, fatal: false }, vault: {}, running: new Map(), urlState: new Map(), ptyMod: null,
      logBuf: new Map(), logWriteQ: new Map(), logWriteDepth: new Map(), logBatcher: { discard() {} }, errClusters: new Map(), clusterDirty: new Map(),
      llmSessions: new Map(), healthTimers: new Map(), healthTimeouts: new Map(), healthGen: new Map(), healthHistory: new Map(),
      cancelAutoRestart() {}, alertState: new Map(), urlTail: new Map(), lastMetrics: new Map(), metricsHistory: new Map(), metrics: { prev: new Map() },
      exiting: new Map(), stopServiceById() {}, launchServiceById() {}, killTree() {}, broadcastStatus() {},
      whichSync: exe => (exe === 'node' ? '/usr/bin/node' : null),
      analysisDir: () => tmp, logsDir: () => path.join(tmp, 'logs'),
    });
    const r = await svc.createExamples(parent);
    assert.equal(r.ok, true);
    assert.equal(fs.readFileSync(path.join(parent, 'hello-node', 'package.json'), 'utf8'), '{"userOwned":true}');
    assert.equal(fs.readFileSync(path.join(parent, 'hello-node', 'index.js'), 'utf8'), '// user code keep me');
    const altDir = path.join(parent, 'hello-node-2');
    assert.equal(fs.existsSync(path.join(altDir, 'index.js')), true, '冲突时必须写入新的不冲突目录');
    const nodeSvcs = db.services.filter(s => s.type === 'node');
    assert.equal(nodeSvcs.length, 1);
    assert.equal(nodeSvcs[0].path, altDir);

    const beforeLen = db.services.length;
    const dup1 = svc.saveServiceDirect({ name: 'dupA', path: altDir }, { dedupePath: true });
    const dup2 = svc.saveServiceDirect({ name: 'dupB', path: altDir + path.sep + '.' }, { dedupePath: true });
    assert.equal(dup1.ok && dup2.ok, true);
    assert.equal(dup2.service.id, dup1.service.id, '同规范化 path 必须复用已有服务卡片');
    assert.equal(db.services.length, beforeLen, '重复 path 不得新增卡片');
  } finally { rmTmp(tmp); }
});

test('B6B-7c: migrateScan 超时与输出字节上限立即 kill 并失败返回（spawnFn 注入）', async () => {
  class FakeProc extends EventEmitter {
    constructor() { super(); this.pid = 12345; this.stdout = new EventEmitter(); this.stderr = new EventEmitter(); this.kills = []; }
    kill(sig) { this.kills.push(sig || 'SIGTERM'); }
  }
  const mkData = extra => createDataService(Object.assign({
    getDb: () => ({ services: [], settings: {} }), saveDb() {}, hasCycle: () => false, t: k => k, auditLog() {},
    app: { getPath: () => os.tmpdir(), getVersion: () => '1' }, getPlugins: () => [], BUILTIN_TEMPLATES: [], lanHttpsFingerprint: () => '',
    healthState: new Map(), fts: { ready: true, fatal: false }, vault: {}, running: new Map(), urlState: new Map(), ptyMod: null,
    logBuf: new Map(), logWriteQ: new Map(), logWriteDepth: new Map(), logBatcher: { discard() {} }, errClusters: new Map(), clusterDirty: new Map(),
    llmSessions: new Map(), healthTimers: new Map(), healthTimeouts: new Map(), healthGen: new Map(), healthHistory: new Map(),
    cancelAutoRestart() {}, alertState: new Map(), urlTail: new Map(), lastMetrics: new Map(), metricsHistory: new Map(), metrics: { prev: new Map() },
    exiting: new Map(), stopServiceById() {}, launchServiceById() {}, killTree() {}, broadcastStatus() {}, whichSync: () => null,
    analysisDir: () => os.tmpdir(), logsDir: () => os.tmpdir(),
  }, extra));

  const p1 = new FakeProc();
  const s1 = mkData({ spawnFn: () => p1, migrateTimeoutMs: 60 });
  const r1 = await Promise.race([s1.migrateScan({ kind: 'pm2-ecosystem', path: '/tmp/x' }), sleep(400).then(() => 'HUNG')]);
  assert.notEqual(r1, 'HUNG', 'migrateScan 子进程挂起必须超时返回');
  assert.equal(r1.ok, false);
  assert.ok(p1.kills.length >= 1, '超时必须 kill 子进程');

  const p2 = new FakeProc();
  const s2 = mkData({ spawnFn: () => p2, migrateMaxOutput: 1024, migrateTimeoutMs: 2000 });
  const promise2 = s2.migrateScan({ kind: 'pm2-ecosystem', path: '/tmp/x' });
  p2.stdout.emit('data', Buffer.from('x'.repeat(2048)));
  const r2 = await Promise.race([promise2, sleep(300).then(() => 'HUNG')]);
  assert.notEqual(r2, 'HUNG', '输出超字节上限必须立即 settle');
  assert.equal(r2.ok, false);
  assert.ok(p2.kills.length >= 1, '输出超限必须 kill 子进程');

  /* 正常 close 结果仍正常解析且 timer 清理 */
  const p3 = new FakeProc();
  const s3 = mkData({ spawnFn: () => p3, migrateTimeoutMs: 2000 });
  const promise3 = s3.migrateScan({ kind: 'pm2-ecosystem', path: '/tmp/x' });
  p3.stdout.emit('data', Buffer.from('{"ok":true,"items":[]}'));
  p3.emit('close', 0);
  assert.deepEqual(await promise3, { ok: true, items: [] });
});

test('B6B-8a: exportData 明文敏感 env 提醒取消不导出、确认后导出；默认文件名 opsdeck-backup', async () => {
  const tmp = mkTmp('lsm-b6b-dsync-');
  let svc;
  try {
    const db = { services: [{ id: 's1', env: [{ key: 'DB_PASSWORD', value: 'plain-secret' }, { key: 'API_TOKEN', value: '${SECRET:tok}' }, { key: 'EMPTY_SECRET', value: '' }] }], settings: {}, pluginPins: {} };
    let saveCalls = 0, msgCalls = 0, msgResp = 1;
    const target = path.join(tmp, 'out.json');
    const seenDefaultPaths = [];
    const dialog = {
      showSaveDialog: async (w, opts) => { saveCalls++; seenDefaultPaths.push(opts.defaultPath); return { canceled: false, filePath: target }; },
      showMessageBox: async () => { msgCalls++; return { response: msgResp }; },
    };
    svc = createDataSyncService({
      getDb: () => db, saveDb() {}, uuid: () => 'u1', hasCycle: () => false, t: k => k, auditLog() {}, send() {}, resolveEnvValue: v => v,
      outboundOk: () => true, dialog, getAnyWin: () => null, getDownloadsDir: () => tmp,
      snapshotConfigBase() {}, configPushNow: async () => {}, cfgsvcPushNow: async () => {},
    });
    const cancelR = await svc.exportData();
    assert.equal(msgCalls, 1, '1 条非保险库明文敏感 env 应触发 1 次确认提醒');
    assert.equal(cancelR, null, '用户取消提醒后不导出');
    assert.equal(fs.existsSync(target), false);

    msgResp = 0;
    const okR = await svc.exportData();
    assert.equal(okR, target);
    assert.equal(fs.existsSync(target), true);

    db.services = [];
    await svc.exportData();
    assert.equal(msgCalls, 2, '无敏感明文 env 不再弹提醒');
    assert.ok(saveCalls >= 2);
    assert.match(seenDefaultPaths[0], /opsdeck-backup-\d{4}-\d{2}-\d{2}\.json$/);
  } finally { if (svc) svc.stopAutoRetry(); rmTmp(tmp); }
});

test('B6B-9: fedGossipLoop 默认未启用联邦时早退，不做全量 syncGossipLocal 合并', async () => {
  const tmp = mkTmp('lsm-b6b-fed-');
  const db = { settings: { federation: { id: 'self1', discoverable: false, manual: [] } }, services: [], fedProfiles: [], profiles: [], alertHistory: [] };
  let servicesReads = 0;
  Object.defineProperty(db, 'services', { configurable: true, get() { servicesReads++; return []; } });
  const svc = createFedService({
    getDb: () => db, saveDb() {}, uuid: () => 'u1', resolveEnvValue: v => v, outboundOk: () => true, t: k => k,
    send() {}, auditLog() {}, sendWebhook() {}, lanIp: () => '127.0.0.1', appVersion: () => '1', getUserData: () => tmp,
    running: new Map(), lastMetrics: new Map(), launchServiceById: () => ({ ok: true }), stopServiceById: () => ({}),
    ftsSearch: async () => ({ ok: true, results: [] }), fetchFn: async () => ({ ok: false }), sleepFn: async () => {},
    writeJsonAtomicFn: async () => {},
  });
  try {
    const r1 = await svc.fedGossipLoop();
    const r2 = await svc.fedGossipLoop();
    assert.equal(r1.ok, true);
    assert.equal(r1.skipped, 'disabled');
    assert.equal(r2.skipped, 'disabled');
    assert.equal(servicesReads, 0, '默认关闭早退路径不得遍历 db.services 做全量本地 gossip 合并');
  } finally { rmTmp(tmp); }
});

test('B6B-COORD-1: isLoopbackHost 拒绝越界 octet 伪 127 串与后缀域名，assertSafeUrl loopback 窄放行同步拒绝', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('127.42.1.9'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('127.999.1.1'), false, '999 非合法 IPv4 octet 不得判回环');
  assert.equal(isLoopbackHost('127.01.1.1'), false, '前导零八位组非标准 IPv4 字面量不得判回环');
  assert.equal(isLoopbackHost('127.1.1'), false);
  assert.equal(isLoopbackHost('127.0.0.1.evil.com'), false);
  assert.equal(isLoopbackHost('localhost.evil.com'), false);
  const r = assertSafeUrl('http://127.999.1.1:11434/api/tags', { allowLoopback: true });
  assert.equal(r.ok, false, 'allowLoopback=true 不得放行 127.999.1.1 非法主机串');
});
