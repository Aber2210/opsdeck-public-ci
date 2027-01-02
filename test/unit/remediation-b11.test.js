/** B11 测试真实性/跨模块契约与故障注入/时钟端口注入/冗余 playwright 同步锁文件/ESLint .mjs 与收紧规则/注释与 i18n 整洁/生成器 CI 保鲜 回归测试（N152） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const cp = require('child_process');
const espree = require('espree');
const { createHealthService } = require('../../scripts/health-service.js');
const { createRestService } = require('../../scripts/rest-service.js');
const { createAnalysisService } = require('../../scripts/analysis-service.js');
const { verifyAssertion } = require('../../scripts/webauthn-lib.js');

const ROOT = path.join(__dirname, '..', '..');
const readRel = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const closeHttp = srv => new Promise(resolve => {
  if (!srv) return resolve();
  try { srv.closeAllConnections(); } catch {}
  srv.close(() => resolve());
});

function makeRealWebAuthnAssertion(rawChallengeBytes, userHandleBytes, overrides = {}) {
  const rpId = overrides.rpId || 'lan.example';
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const authData = Buffer.alloc(37);
  crypto.createHash('sha256').update(rpId).digest().copy(authData, 0);
  authData[32] = 0x05;
  authData.writeUInt32BE(7, 33);
  const chB64u = rawChallengeBytes.toString('base64url');
  const challengeInClient = overrides.clientChallenge !== undefined ? overrides.clientChallenge : chB64u;
  const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: challengeInClient, origin: `https://${rpId}`, crossOrigin: false }), 'utf8');
  const sig = crypto.sign('sha256', Buffer.concat([authData, crypto.createHash('sha256').update(clientData).digest()]), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return {
    spkiB64: spki.toString('base64'),
    authenticatorDataB64: authData.toString('base64url'),
    clientDataJSONB64: clientData.toString('base64url'),
    signatureB64: sig.toString('base64url'),
    expectedChallenge: chB64u,
    rpId,
    prevCount: 0,
    userHandle: userHandleBytes.toString('base64url'),
    expectedUserHandle: userHandleBytes.toString('base64url'),
  };
}

test('B11 SOL-101：WebAuthn 测试使用真实随机字节 base64url challenge/真实 userHandle 编码与双重编码反例；health waitReady 测试由真实状态机驱动而非手工 set', () => {
  const wSrc = readRel('test/unit/webauthn-lib.test.js');
  assert.ok(!wSrc.includes("challenge = 'ch-1'"), 'webauthn-lib.test signAssertion 默认 challenge 不再是硬编码非 base64 串 ch-1');
  assert.ok(wSrc.includes('randomBytes(32)') && wSrc.includes('toString(\'base64url\')'), 'signAssertion 使用随机字节 base64url 挑战');
  assert.ok(wSrc.includes('双重编码') || wSrc.includes('double'), 'webauthn-lib.test 含双重编码/非真实 challenge 反例断言');

  const hSrc = readRel('test/unit/health-service.test.js');
  const wStart = hSrc.indexOf("test('waitReady:");
  assert.ok(wStart >= 0);
  const wEnd = hSrc.indexOf('\ntest(', wStart + 5);
  const wBlock = hSrc.slice(wStart, wEnd > 0 ? wEnd : hSrc.length);
  assert.ok(!wBlock.includes('healthState.set('), 'health-service.test 的 waitReady 测试不再手工 healthState.set 伪造 ready 状态，改由 startHealth 状态机驱动');

  // 运行时真实编码契约独立验证：真实 32 字节随机 challenge 与 userHandle（b64u 编码）验签通过；双重编码反例拒绝
  const rawCh = crypto.randomBytes(32), uh = crypto.randomBytes(16);
  const good = makeRealWebAuthnAssertion(rawCh, uh);
  assert.equal(verifyAssertion(good).ok, true, '真实 32 字节 challenge base64url 编码验签通过');
  const doubleEnc = Buffer.from(rawCh.toString('base64url'), 'utf8').toString('base64url');
  const bad = verifyAssertion(makeRealWebAuthnAssertion(rawCh, uh, { clientChallenge: doubleEnc }));
  assert.equal(bad.ok, false, '把服务端 base64url 字符串当原始字节再编码（双重编码）必须被拒');
  assert.equal(bad.error, 'challenge 不匹配');
});

test('B11 SOL-102：fed-service 远程测试 mock 校验 Bearer/confirm 契约；真实 rest-service 抓获删 Bearer 变异；build.files/asar 故障注入被门禁抓获', async () => {
  const fSrc = readRel('test/unit/fed-service.test.js');
  const tStart = fSrc.indexOf("test('fedApplyProfile 远程节点");
  assert.ok(tStart >= 0);
  const tEnd = fSrc.indexOf("\ntest(", tStart + 10);
  const block = fSrc.slice(tStart, tEnd > 0 ? tEnd : fSrc.length);
  assert.ok(!block.includes("if (url.endsWith('/api/v1/ops')) return { ok: true };"), 'fed-service.test 远程测试不再对 /ops 无条件返回假成功 {ok:true}');
  assert.ok(block.includes('opts.headers.Authorization') && block.includes('Bearer '), '远程契约 mock 检查 Authorization Bearer 头');

  // 真实 rest-service HTTP 对端对照：正常 fed-service ready:true，而「删掉健康轮询 Bearer 前缀」的变异版本 ready:false（被真实 apiAuthOk 拦截）
  const port = await new Promise((resolve, reject) => {
    const s = http.createServer(); s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const rDb = { settings: { api: { enabled: true, port, bind: '127.0.0.1', token: 'contract-api-tok' }, federation: {} }, services: [{ id: 'svc-contract-1', name: 'SC', type: 'node', tags: [] }], profiles: [] };
  const rRunning = new Map([['svc-contract-1', { mode: 'embedded' }]]), rHealth = new Map([['svc-contract-1', 'ready']]);
  const restSvc = createRestService({
    getDb: () => rDb, saveDb() {}, resolveEnvValue: v => v, outboundOk: () => true, t: k => k, auditLog() {},
    ftsSearch: async () => ({ ok: true, results: [] }), running: rRunning, healthState: rHealth, lastMetrics: new Map(),
    alertsApiPayload: () => ({}), svcUrlsMain: () => [],
    handleOps: async b => ({ code: b && b.confirm === true ? 200 : 400, body: b && b.confirm === true ? { ok: true } : { ok: false } }),
    fedList: () => [], fedLeases: new Map(), applyProfileById: () => ({ ok: true }),
    appVersion: () => '15.0.2', closeHttpServer: closeHttp, listenHttp: (srv, p, h) => new Promise(r => srv.listen(p, h, r)),
    sendWebhook() {}, sendNtfy() {},
  });
  await restSvc.startApiServer();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b11-mut-'));
  try {
    const liveCode = readRel('scripts/fed-service.js');
    // 故障注入变异：删掉健康轮询 URL 处的 'Bearer ' 前缀（只变异健康轮询那一处）
    const pollLine = "{ headers: { Authorization: 'Bearer ' + tok }";
    assert.ok(liveCode.includes(pollLine), '找到健康轮询头变异锚点');
    // 让临时目录文件 require 仓库依赖：fed-service 内部 require('./util-lib.js') 等相对路径需指向真实 scripts —— 改放到仓库内临时文件名（测试后删除）确保相对 require 解析
    const repoTmpNormal = path.join(ROOT, 'scripts', `.tmp-fed-normal-${process.pid}.js`);
    const repoTmpMutant = path.join(ROOT, 'scripts', `.tmp-fed-mutant-${process.pid}.js`);
    fs.writeFileSync(repoTmpNormal, liveCode, 'utf8');
    fs.writeFileSync(repoTmpMutant, liveCode.replace(pollLine, "{ headers: { Authorization: tok }"), 'utf8');
    try {
      const runWith = async file => {
        const { createFedService: cf } = require(file);
        const svc = cf({
          getDb: () => ({ settings: { federation: { id: 'self-c', name: 'me', domain: '', manual: [{ url: `http://127.0.0.1:${port}`, token: 'contract-api-tok', opsPin: '1234', name: 'NR' }] } }, services: [], fedProfiles: [{ id: 'fp-c-1', name: 'PC', placement: [{ serviceId: 'svc-contract-1', node: 'NR' }] }] }),
          saveDb() {}, uuid: () => 'u', resolveEnvValue: v => v, outboundOk: () => true, t: k => k, send() {}, auditLog() {}, sendWebhook() {},
          lanIp: () => '127.0.0.1', appVersion: () => '1', getUserData: () => tmp, running: new Map(), lastMetrics: new Map(),
          launchServiceById: () => ({ ok: true }), stopServiceById: () => {}, ftsSearch: async () => ({ ok: true }),
          fetchFn: (u, opts) => fetch(u, opts), sleepFn: () => new Promise(r => setTimeout(r, 10)),
        });
        return svc.fedApplyProfile({ id: 'fp-c-1', op: 'start' });
      };
      const rNormal = await runWith(repoTmpNormal);
      assert.equal(rNormal.results[0].ready, true, '正常实现健康轮询带 Bearer 得到 ready:true');
      const rMut = await runWith(repoTmpMutant);
      assert.equal(rMut.results[0].ready, false, '删掉 Bearer 前缀的变异版本健康轮询被真实 rest-service 拒绝 → ready:false（门禁可捕获契约回归）');
    } finally {
      try { fs.unlinkSync(repoTmpNormal); } catch {}
      try { fs.unlinkSync(repoTmpMutant); } catch {}
    }

    // build.files 移除 lsm-schema.json 变异验证：官方 FileMatcher 过滤与 verify-packed 门禁可检出
    const { filterFromBuildFiles, checkAsarEntries } = require('../../scripts/verify-packed.js');
    const pkg = JSON.parse(readRel('package.json'));
    const vDir = path.join(tmp, 'vpkg'); fs.mkdirSync(vDir, { recursive: true });
    fs.writeFileSync(path.join(vDir, 'package.json'), JSON.stringify(pkg), 'utf8');
    const fNormal = filterFromBuildFiles(vDir);
    assert.equal(!!fNormal(path.join(vDir, 'lsm-schema.json'), { isDirectory: () => false }), true, '正常 build.files 包含 lsm-schema.json');

    const pkgBad = JSON.parse(JSON.stringify(pkg));
    pkgBad.build.files = (pkgBad.build.files || []).filter(x => !String(x).includes('lsm-schema.json'));
    fs.writeFileSync(path.join(vDir, 'package.json'), JSON.stringify(pkgBad), 'utf8');
    const fBad = filterFromBuildFiles(vDir);
    assert.equal(!!fBad(path.join(vDir, 'lsm-schema.json'), { isDirectory: () => false }), false, '移除 lsm-schema.json 后过滤结果不再包含该必需文件（坏配置可被检出）');

    // 真实 @electron/asar 归档检查：缺 lsm-schema.json 的 asar 被 checkAsarEntries 判 ok:false
    const asar = require('@electron/asar');
    const goodSrc = path.join(tmp, 'asar-good'), badSrc = path.join(tmp, 'asar-bad');
    for (const [d, includeSchema] of [[goodSrc, true], [badSrc, false]]) {
      fs.mkdirSync(d, { recursive: true });
      for (const fn of ['main.js', 'preload.js', 'deprecations.json']) fs.writeFileSync(path.join(d, fn), '{}');
      if (includeSchema) fs.writeFileSync(path.join(d, 'lsm-schema.json'), '{}');
    }
    const goodAsar = path.join(tmp, 'good.asar'), badAsar = path.join(tmp, 'bad.asar');
    await asar.createPackage(goodSrc, goodAsar);
    await asar.createPackage(badSrc, badAsar);
    assert.equal(checkAsarEntries(goodAsar).ok, true, '齐全 asar 通过 checkAsarEntries');
    const badCheck = checkAsarEntries(badAsar);
    assert.equal(badCheck.ok, false, '缺失 lsm-schema.json 的 asar 被 checkAsarEntries 判不通过');
    assert.ok(badCheck.missing.includes('lsm-schema.json'), 'missing 列表指出 lsm-schema.json');
  } finally {
    await restSvc.stopApiServer();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('B11 SOL-104：health-service 支持 nowFn/定时器/fetchFn 依赖注入用假时钟零 sleep 触发健康超时与 ready 状态机；端口 TOCTOU 与静默 return 假绿清除', async () => {
  const tStart = Date.now();
  const timeouts = new Map(), intervals = new Map();
  let tid = 1, iid = 1, fakeNow = 100000;
  const sent = [];
  const svcDef = { id: 'h1', name: 'svcH', type: 'node', health: { type: 'http', port: 8080, interval: 5, timeout: 10 }, autoRestart: { enabled: false } };
  let probeOk = false;
  const hs = createHealthService({
    send: (ch, p) => sent.push({ ch, p }), getService: () => svcDef, getPlugins: () => [], pluginCall: async () => false,
    isRunning: () => true, isQuitting: () => false, t: k => k, ensureClusters() {}, pushLog() {}, notifyEvent() {},
    evalEventAlerts() {}, proposeAction: async () => ({}), stopServiceById() {}, launchServiceById() {},
    nowFn: () => fakeNow,
    fetchFn: async () => ({ ok: probeOk }),
    setTimeoutFn: (fn, ms) => { const id = 'to-' + (++tid); timeouts.set(id, { fn, ms }); return id; },
    clearTimeoutFn: id => { timeouts.delete(id); },
    setIntervalFn: (fn, ms) => { const id = 'iv-' + (++iid); intervals.set(id, { fn, ms }); return id; },
    clearIntervalFn: id => { intervals.delete(id); },
  });
  hs.startHealth('h1');
  assert.equal(hs.healthState.get('h1'), 'probing');
  assert.ok(timeouts.size >= 1 && intervals.size >= 1, 'startHealth 必须使用注入的 setTimeoutFn/setIntervalFn（RED 时旧代码用全局定时器此处捕获为 0）');

  // 推进假时钟超过 10s 超时阈值，执行捕获的定时 tick → 立即转 timeout 且无真实 sleep
  fakeNow += 12000;
  const firstTimeout = [...timeouts.values()][0];
  assert.ok(firstTimeout, '存在待执行的首次探测 timeout 回调');
  await firstTimeout.fn();
  assert.ok(hs.healthHistory.get('h1').some(x => x.state === 'timeout'), '假时钟推进后状态机真实发生 timeout 迁移（随后 stopHealth 按既有契约置 off）');
  assert.ok(sent.some(x => x.ch === 'service:health' && x.p.h1 === 'timeout'), '真实广播了 timeout 状态');

  // probeOk=true 驱动第二个服务真实进入 ready 并保留
  probeOk = true;
  const svcDef2 = Object.assign({}, svcDef, { id: 'h2' });
  const hs2 = createHealthService({
    send: (ch, p) => sent.push({ ch, p }), getService: () => svcDef2, getPlugins: () => [], pluginCall: async () => false,
    isRunning: () => true, isQuitting: () => false, t: k => k, ensureClusters() {}, pushLog() {}, notifyEvent() {},
    evalEventAlerts() {}, proposeAction: async () => ({}), stopServiceById() {}, launchServiceById() {},
    nowFn: () => fakeNow, fetchFn: async () => ({ ok: probeOk }),
    setTimeoutFn: (fn) => ({ fn }), clearTimeoutFn() {},
    setIntervalFn: fn => ({ fn }), clearIntervalFn() {},
  });
  hs2.startHealth('h2');
  // 直接执行 healthTimers 中存的第一 tick（用注入 setIntervalFn 对象 fn 属性取回）
  // 简单方式：从 healthTimers Map 读回注入句柄
  const h2Timer = hs2.healthTimers.get('h2');
  assert.ok(h2Timer && typeof h2Timer.fn === 'function', '注入 interval 句柄句柄保留 fn');
  await h2Timer.fn();
  assert.equal(hs2.healthState.get('h2'), 'ready', 'mock fetch 2xx 驱动状态机进入 ready');
  hs2.stopHealth('h2', true);
  assert.equal(hs2.healthState.get('h2'), 'ready', 'ready 后 silent 停表保留 ready');
  assert.ok(Date.now() - tStart < 3000, '全部状态机验证零真实等待快速完成');

  // 测试与配置源码：无 freePort TOCTOU、端口 0 自报真实端口、去固定 sleep 与 Rust 静默 return
  const cTest = readRel('test/unit/config-server.test.js');
  assert.ok(!cTest.includes('freePort('), 'config-server.test 不再使用先 find 后 listen 的 freePort TOCTOU');
  const mTest = readRel('test/unit/market-server-http.test.js');
  assert.ok(!mTest.includes('freePort('), 'market-server-http.test 不再使用 freePort TOCTOU');
  assert.ok(readRel('scripts/config-server.js').includes('this.address().port') || readRel('scripts/config-server.js').includes('srv.address().port'), 'config-server 启动日志打印实际 listen 端口（支持 PORT=0）');
  assert.ok(readRel('scripts/market-server.js').includes('this.address().port') || readRel('scripts/market-server.js').includes('srv.address().port'), 'market-server 启动日志打印实际 listen 端口');
  assert.ok(!readRel('test/unit/plugin-service.test.js').includes('setTimeout(r, 150)'), 'plugin-service.test 去掉固定 150ms 盲睡改为条件等待子进程退出');

  const rSrc = readRel('src-tauri/src/runtime.rs');
  const rtPos = rSrc.indexOf('fn plugin_host_executes_probe_in_node_permission_sandbox()');
  assert.ok(rtPos >= 0);
  const rtBody = rSrc.slice(rtPos, rSrc.indexOf('\n    }\n}', rtPos));
  assert.ok(!rtBody.includes('else { return; }'), 'Rust 沙箱测试不再使用 else { return; } 环境缺失静默假绿');
  assert.ok(rtBody.includes('probe: async () => false') && rtBody.includes('throw new Error'), 'Rust 沙箱测试补充 probe false 与抛错插件均判不健康的真实断言');
});

test('B11 SOL-123：package.json 移除冗余直接 devDep playwright，package-lock.json 显式同步仅删根声明且保留传递依赖 playwright@1.65.0', () => {
  const pkg = JSON.parse(readRel('package.json'));
  assert.ok(pkg.devDependencies['@playwright/test'], '@playwright/test 直接依赖保留');
  assert.ok(!('playwright' in pkg.devDependencies), 'package.json devDependencies 不再冗余声明 playwright');
  const lock = JSON.parse(readRel('package-lock.json'));
  assert.ok(!('playwright' in (lock.packages[''].devDependencies || {})), 'package-lock.json 根 devDependencies 同步移除 playwright');
  const nodePlaywright = lock.packages['node_modules/playwright'];
  assert.ok(nodePlaywright && nodePlaywright.version, 'lock 中传递依赖 node_modules/playwright 节点保留');
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const ls = cp.spawnSync(npmBin, ['ls', 'playwright'], { cwd: ROOT, encoding: 'utf8', timeout: 30000, shell: process.platform === 'win32' });
  assert.equal(ls.status, 0, `npm ls playwright 依赖树一致无 invalid/extraneous（status=${ls.status}: ${(ls.stderr || ls.stdout || '').slice(-300)}）`);
  assert.ok(String(ls.stdout).includes('playwright@1.65.0'), `传递依赖 playwright@1.65.0 仍在依赖树中（实际 ${ls.stdout.trim()}）`);
});

test('B11 SOL-126：4 个 .test.mjs 纳入 ESLint 覆盖且 no-undef 为 error（非 ruleCount:0），eslint.config 头注释与实际一致', async () => {
  const { ESLint } = require('eslint');
  const eslint = new ESLint({ cwd: ROOT });
  const mjsFiles = ['test/unit/ansi.test.mjs', 'test/unit/log-render-lib.test.mjs', 'test/unit/app-lib.test.mjs', 'test/unit/dashboard-downsample.test.mjs'];
  for (const rel of mjsFiles) {
    const cfg = await eslint.calculateConfigForFile(path.join(ROOT, rel));
    const rules = (cfg && cfg.rules) || {};
    assert.ok(Object.keys(rules).length > 0, `${rel} 生效规则表非空（不能 ruleCount:0 零规则覆盖）`);
    const noUndef = rules['no-undef'];
    assert.ok(noUndef !== undefined, `${rel} 生效 no-undef 规则`);
    const lvl = Array.isArray(noUndef) ? noUndef[0] : noUndef;
    assert.ok(lvl === 2 || lvl === 'error', `${rel} no-undef 为 error（实际 ${JSON.stringify(noUndef)}）`);
  }
  assert.ok(!readRel('eslint.config.mjs').split(/\r?\n/).slice(0, 3).join('\n').includes('先行 warn'), 'eslint.config 顶部注释不再写「no-unused-vars 先行 warn」');
});

test('B11 SOL-131：no-unused-vars 收紧参数/catch 检查且为 error，全仓 lint 0 error/0 warning，app-actions 无多余裸块', async () => {
  const { ESLint } = require('eslint');
  const eslint = new ESLint({ cwd: ROOT });
  for (const rel of ['src/js/app-actions-core.js', 'main.js']) {
    const cfg = await eslint.calculateConfigForFile(path.join(ROOT, rel));
    const rule = cfg.rules['no-unused-vars'];
    assert.ok(rule !== undefined, `${rel} 启用 no-unused-vars`);
    const [lvl, opts] = Array.isArray(rule) ? rule : [rule, {}];
    assert.ok(lvl === 2 || lvl === 'error', `no-unused-vars 为 error（实际 ${lvl}）`);
    assert.equal(opts.caughtErrors, 'all', 'caughtErrors 改为 all 配忽略前缀');
    assert.ok(opts.args === 'after-used' || opts.args === 'all', `args 不再为 none（实际 ${opts.args}）`);
    assert.ok(opts.argsIgnorePattern || opts.caughtErrorsIgnorePattern, '配置忽略前缀豁免规则');
  }

  // 代表文件在真实项目配置下 lint 0 messages（全仓 0 由 npm run lint 门禁强制）
  const reps = ['src/js/app-actions-core.js', 'src/js/app-actions-config.js', 'src/js/app-actions-ops.js', 'main.js', 'test/unit/ansi.test.mjs'];
  const lintRes = await eslint.lintFiles(reps.map(r => path.join(ROOT, r)));
  const problems = lintRes.flatMap(r => r.messages.map(m => `${path.basename(r.filePath)}:${m.line} ${m.ruleId} ${m.message}`));
  assert.deepEqual(problems, [], '代表文件在项目真实 ESLint 配置下 0 error / 0 warning');

  // AST 断言 app-actions-core.js 不再有「函数体唯一语句是裸块」的冗余包裹
  const src = readRel('src/js/app-actions-core.js');
  const ast = espree.parse(src, { ecmaVersion: 'latest', sourceType: 'module' });
  let bareWraps = 0;
  const visit = node => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ArrowFunctionExpression' && node.body && node.body.type === 'BlockStatement') {
      if (node.body.body.length === 1 && node.body.body[0].type === 'BlockStatement') bareWraps++;
    }
    for (const k of Object.keys(node)) {
      if (k === 'parent' || k === 'loc' || k === 'range') continue;
      const v = node[k];
      if (Array.isArray(v)) for (const x of v) visit(x);
      else if (v && typeof v === 'object' && v.type) visit(v);
    }
  };
  visit(ast);
  assert.equal(bareWraps, 0, `app-actions-core.js handler 内多余裸 {} 块已清理（剩余 ${bareWraps}）`);
});

test('B11 SOL-127：coercePort 单源与 isSafeId 别名、过时注释与 README 修正、LLM prompt 与提案理由迁入 i18n 双语键', () => {
  const utilLib = require('../../scripts/util-lib.js');
  const normLib = require('../../scripts/normalize-lib.js');
  assert.equal(normLib.coercePort, utilLib.coercePort, 'normalize-lib 的 coercePort 复用 util-lib 单源引用而非重复函数');
  assert.ok((readRel('scripts/normalize-lib.js').match(/\^\[0-9a-fA-F-\]\{8,64\}/g) || []).length <= 1, 'isSafeId 不再重复定义一份相同正则');

  const csSrc = readRel('scripts/config-service.js');
  assert.ok(!csSrc.includes('outboundOk 仅校验协议/凭据，不拦局域网/回环'), 'config-service 不再写 outboundOk 不拦内网的错误注释');
  assert.ok(csSrc.includes('assertSafeUrl') && csSrc.includes('ssrf.allowPrivate'), 'config-service 注释准确说明 outboundOk 默认拦私网/回环（受 ssrf.allowPrivate 控制）');

  const migratedFiles = ['agent-service.js', 'analyze-service.js', 'collab-service.js', 'config-service.js', 'data-sync-service.js', 'fed-service.js', 'history-service.js', 'lan-service.js', 'process-service.js', 'rest-service.js', 'settings-service.js', 'terminal-service.js'];
  for (const f of migratedFiles) {
    const head = readRel('scripts/' + f).split(/\r?\n/).slice(0, 10).join('\n');
    assert.ok(!head.includes('仍留 main.js'), `${f} 已在本文件 registerIpc，头注释不再写仍留 main.js`);
  }
  assert.ok(!readRel('scripts/shell-service.js').split(/\r?\n/).slice(0, 10).join('\n').includes('仍留 main.js'), 'shell-service 头注释生命周期编排位置描述修正');

  const readmeP = path.join(ROOT, 'README.md');
  if (fs.existsSync(readmeP)) {   /* [N157] 纯代码 CI 仓无 README 时仅跳过说明文本核对，下方 i18n/代码断言全跑 */
    const readme = fs.readFileSync(readmeP, 'utf8');
    assert.ok(readme.includes('交互式终端输入不可用'), 'README node-pty 降级描述准确说明保留非交互日志采集、交互输入不可用');
    assert.ok(readme.includes('zip 免安装包（非安装器）'), 'README 明确 Windows 为 zip 免安装包非安装器');
    assert.ok(!readme.includes('build.publish.url'), 'README 不再含过时的 build.publish.url 说法');
  }

  // i18n 双语键：LLM prompt 模板与提案理由入 i18n-strings.json，zh/en 键数一致
  const strings = JSON.parse(readRel('src/js/i18n-strings.json'));
  assert.equal(Object.keys(strings['zh-CN']).length, Object.keys(strings.en).length, 'zh-CN 与 en 键数一致');
  assert.ok(strings['zh-CN']['an.llmPrompt'] && strings.en['an.llmPrompt'], 'an.llmPrompt 双语键存在');
  assert.ok(strings['zh-CN']['an.llmPrompt'].includes('{name}') && strings.en['an.llmPrompt'].includes('{name}'), '模板含 {name} 占位符');
  assert.ok(strings['zh-CN']['an.llmPrompt'].includes('服务名') && !strings.en['an.llmPrompt'].includes('服务名'), 'zh 模板中文指令、en 模板英文指令');
  assert.ok(strings['zh-CN']['an.llmSuggestReason'] && strings.en['an.llmSuggestReason'], 'an.llmSuggestReason 双语键存在');

  // 运行时按语言产出中/英 prompt
  const mkPrompt = lang => {
    const dict = strings[lang] || {};
    const svcObj = { id: 's1', name: 'svcEN', type: 'node', commands: [{ cmd: 'npm start' }] };
    const as = createAnalysisService({
      getDb: () => ({ settings: { language: lang, llm: { redact: false } } }), ensureClusters: () => new Map(),
      logBuf: new Map(), stripAnsi: s => String(s), redactText: s => String(s), sanitizeDeep: v => v,
      isValidServiceId: () => true,
      t: (k) => (Object.prototype.hasOwnProperty.call(dict, k) ? dict[k] : k),
      resolveEnvValue: v => v, outboundOk: () => true, extractLsmAction: () => null, proposeAction: async () => ({}),
      send() {}, writeJsonAtomic: async () => {}, analysisDir: () => os.tmpdir(),
    });
    return as.buildLlmContext(svcObj);
  };
  const zhP = mkPrompt('zh-CN'), enP = mkPrompt('en');
  assert.ok(zhP.includes('服务名：svcEN') && !zhP.includes('{name}'), '中文语言产出填入服务名的中文 prompt');
  assert.ok(!enP.includes('服务名') && enP.includes('svcEN') && !enP.includes('{name}'), '英文语言产出英文指令 prompt 且不残留占位符');
});

test('B11 SOL-130（S-1 建议）：package.json 提供 scope:15 / perf:report / --check 脚本且 ci.yml 接入 15.0-scope --check 保鲜门禁', () => {
  const pkg = JSON.parse(readRel('package.json'));
  assert.equal(pkg.scripts['scope:15'], 'node scripts/15.0-scope.js', 'package.json scripts 含 scope:15');
  assert.equal(pkg.scripts['perf:report'], 'node scripts/gen-perf-report.js', 'package.json scripts 含 perf:report');
  assert.ok(Object.entries(pkg.scripts).some(([k, v]) => k.includes('scope') && String(v).includes('--check')), '存在带 --check 的 scope 检查 npm script');

  const ci = readRel('.github/workflows/ci.yml');
  const parityIdx = ci.indexOf('node scripts/parity-report.js');
  const checkIdx = ci.indexOf('node scripts/15.0-scope.js --check');
  assert.ok(checkIdx > 0, 'ci.yml 包含 node scripts/15.0-scope.js --check 门禁');
  assert.ok(parityIdx > 0 && parityIdx < checkIdx, '15.0-scope --check 位于 parity-report 生成步骤之后（先刷新依赖输入再校验）');
  assert.ok(ci.includes('if [ ! -d docs ]'), '15.0-scope --check 步骤带 docs 目录守卫兼容公开代码镜像跳过');

  const scopeGenFile = path.join(ROOT, 'docs', '34-15.0-scope.md');
  if (fs.existsSync(scopeGenFile)) {   /* [N157] docs/34 存在时实测 --check 与 CRLF 副本；纯代码 CI 仓无 docs 生成物则上面静态契约已全测 */
    // 本机真实跑 --check 验证当前工作树生成物新鲜
    const r = cp.spawnSync(process.execPath, [path.join(ROOT, 'scripts/15.0-scope.js'), '--check'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, 0, `本机 15.0-scope.js --check 退出 0: ${r.stdout} ${r.stderr}`);

    // [G3/CI-Win 防回归] core.autocrlf=true 检出的 CRLF 副本 --check 也必须 exit 0（在系统临时目录构造，不触碰工作区文件）
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-scope-crlf-'));
    try {
      const tmpScope = path.join(tmpDir, 'scope.md');
      const curText = fs.readFileSync(scopeGenFile, 'utf8');
      fs.writeFileSync(tmpScope, curText.replace(/\r?\n/g, '\r\n'), 'utf8');
      const rCrlf = cp.spawnSync(process.execPath, [path.join(ROOT, 'scripts/15.0-scope.js'), '--check', '--out', tmpScope], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
      assert.equal(rCrlf.status, 0, `CRLF 检出副本 --check 应通过（防 autocrlf 误报过期）: ${rCrlf.stderr}`);
    } finally { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
  }
});

test('G3/CI-macOS：Tauri plugin_host_call 的 --permission 授权路径与宿主参数统一走 realpath 真实路径解析', () => {
  const rs = fs.readFileSync(path.join(ROOT, 'src-tauri', 'src', 'runtime.rs'), 'utf8');
  assert.ok(rs.includes('fn resolve_perm_path('), 'runtime.rs 须定义 resolve_perm_path 解析符号链接真实路径');
  assert.ok(rs.includes('std::fs::canonicalize('), 'resolve_perm_path 须基于 std::fs::canonicalize 解析 realpath');
  const start = rs.indexOf('fn plugin_host_call(');
  assert.ok(start >= 0);
  const body = rs.slice(start, rs.indexOf('\nfn ', start + 10));
  assert.ok(body.includes('let scripts_real = resolve_perm_path(scripts);') && body.includes('let plugins_real = resolve_perm_path(plugins_dir);'),
    'plugin_host_call 须对 scripts 与 plugins_dir 解析真实路径');
  assert.ok(body.includes('c.arg(&host).arg(&plugins_real).arg(allowed);'), '传给宿主的 plugins_dir 参数须与授权路径同为真实路径（防 macOS /var 软链 ERR_ACCESS_DENIED）');
});
