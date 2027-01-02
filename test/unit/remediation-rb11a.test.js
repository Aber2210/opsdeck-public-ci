/** RB11A 聚焦清理根因簇回归测试：
 *  UC-076 CSS Markdown 污染、UC-083 审计 1000、UC-094 marketSetWitness 空桩清理、
 *  UC-072 子进程 capture 共享实现、UC-097 autoApprove 注释与行为一致、
 *  UC-106 lan:setPin 命名、UC-099 死注入清理、UC-105 注释纠偏、
 *  UC-107 /rate 冷却先于 IP 配额/窗口清理/合并写盘、UC-108 /log 验链缓存。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');

const ROOT = path.join(__dirname, '..', '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(pred, ms = 2500) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return true; await sleep(25); }
  return !!pred();
}

function waitListening(child) {
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('market-server 启动超时: ' + out.slice(-300))), 8000);
    const onData = d => {
      out += String(d);
      const m = /http:\/\/localhost:(\d+)/.exec(out);
      if (m) { cleanup(); resolve(Number(m[1])); }
    };
    const cleanup = () => { clearTimeout(timer); child.stdout.off('data', onData); child.off('exit', onExit); };
    const onExit = c => { cleanup(); reject(new Error('market-server 提前退出 code=' + c + ': ' + out.slice(-300))); };
    child.stdout.on('data', onData);
    child.on('exit', onExit);
  });
}

test('UC-076：style.css 无裸 Markdown 表格行且保留 reduced-motion 媒体查询', () => {
  const css = read('src/css/style.css');
  const tables = css.match(/^\s*\|[^\n]*\|/gm) || [];
  assert.equal(tables.length, 0, 'CSS 中不得残留行首 Markdown 表格行');
  assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'), 'prefers-reduced-motion 规则须保留');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?animation-duration:\s*0\.001s/);
});

test('UC-083：getAudit 返回最多 1000 条且最新在前（与 auditLog 1000 ring 一致）', () => {
  const { createDataService } = require('../../scripts/data-service.js');
  const db = { audit: Array.from({ length: 1005 }, (_, i) => ({ i, ts: i })) };
  const svc = createDataService({ getDb: () => db, saveDb: () => {} });
  const out = svc.getAudit();
  assert.equal(out.length, 1000);
  assert.equal(out[0].i, 0, '最新审计必须在最前');
  assert.equal(out[999].i, 999);
  const bootstrapSrc = read('scripts/main-bootstrap.js');
  assert.match(bootstrapSrc, /db\.audit\.length\s*>\s*1000/);
});

test('UC-094：marketSetWitness 废弃空桩从双桥与 d.ts 对称移除，lanSetPin 仍为真实 invoke', () => {
  const { preloadMap, bridgeMap } = require('../../scripts/parity-report.js');
  const preload = read('preload.js');
  const bridgeSrc = read('src/js/tauri-bridge.js');
  const pm = preloadMap(preload), bm = bridgeMap(bridgeSrc);
  assert.equal(pm.marketSetWitness, undefined, 'preload 不应再有 marketSetWitness 空桩');
  assert.equal(bm.marketSetWitness, undefined, 'tauri-bridge 不应再有 marketSetWitness 空桩');
  assert.ok(!('marketSetWitness' in JSON.parse(JSON.stringify(pm))), 'preloadMap 无 marketSetWitness');
  assert.equal(pm.lanSetPin.kind, 'invoke');
  assert.equal(pm.lanSetPin.channel, 'lan:setPin');
  assert.equal(bm.lanSetPin.kind, 'invoke');
  assert.equal(bm.lanSetPin.command, 'lan_set_pin');
  assert.doesNotMatch(read('sdk/lsm-api.d.ts'), /marketSetWitness\(/);
});

test('UC-072：共享 captureProcess 支持 truncate/discard 两语义且 agent runCapture 委托复用', async () => {
  const { captureProcess, createMetricsService } = require('../../scripts/metrics-service.js');
  assert.equal(typeof captureProcess, 'function', 'metrics-service 须导出共享 captureProcess');
  assert.equal(typeof createMetricsService, 'function');
  const hello = await captureProcess(process.execPath, ['-e', 'process.stdout.write("hello")'], { timeoutMs: 3000, maxBytes: 1024, overflowMode: 'truncate' });
  assert.equal(hello, 'hello');
  const trunc = await captureProcess(process.execPath, ['-e', 'process.stdout.write("x".repeat(100000))'], { timeoutMs: 3000, maxBytes: 65536, overflowMode: 'truncate' });
  assert.ok(trunc.length > 60000 && trunc.length <= 65536, 'truncate 模式保留有界前缀而非整段丢弃: ' + trunc.length);
  const disc = await captureProcess(process.execPath, ['-e', 'process.stdout.write("x".repeat(5000))'], { timeoutMs: 3000, maxBytes: 1024, overflowMode: 'discard' });
  assert.equal(disc, '', 'discard 模式超上限必须丢弃半截快照返回空串');
  const t0 = Date.now();
  const timed = await captureProcess(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 80, maxBytes: 1024, overflowMode: 'discard' });
  assert.equal(timed, '');
  assert.ok(Date.now() - t0 < 3000, '超时 kill 须及时 settle');

  const { createAgentService } = require('../../scripts/agent-service.js');
  const agentSrc = read('scripts/agent-service.js');
  assert.ok(agentSrc.includes('captureProcess'), 'agent-service 须复用共享 captureProcess 而非重复 spawn 循环');
  const agentSvc = createAgentService({});
  const viaAgent = await agentSvc.runCapture(process.execPath, ['-e', 'process.stdout.write("agent-ok")'], 2000);
  assert.equal(viaAgent, 'agent-ok');
});

test('UC-097：autoApprove 注释准确描述 source=user 白名单自动执行，非安全外部来源仍人工确认', async () => {
  const src = read('scripts/agent-service.js');
  assert.doesNotMatch(src, /kill-port\/npm-install 等即便 autoApprove[\s\S]{0,40}强制人工确认/, '注释不得再声称 user 来源也被强制人工确认');

  const { createAgentService } = require('../../scripts/agent-service.js');
  const { sanitizeDeep } = require('../../scripts/util-lib.js');
  const mkChild = () => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.killed = false;
    c.kill = () => { c.killed = true; };
    return c;
  };
  const spawnFn = () => { const c = mkChild(); setTimeout(() => c.emit('close'), 0); return c; };
  const mkSvc = () => {
    const db = { services: [], settings: { agent: { enabled: true, whitelist: ['kill-port'], autoApprove: true } }, agentProposals: [] };
    let seq = 0;
    const svc = createAgentService({
      getDb: () => db, saveDb: () => {}, uuid: () => 'p' + (++seq), sanitizeDeep,
      isValidServiceId: () => true, t: k => k, auditLog: () => {}, send: () => {}, pushLog: () => {},
      running: new Map(), launchServiceById: () => ({ ok: true }), stopServiceById: () => ({ ok: true }), killTree: () => {},
      logBuf: new Map(), logBatcher: { discard: () => {} }, logLimit: 10, fts: {},
      analysisDir: () => os.tmpdir(), logsDir: () => os.tmpdir(), spawnFn, platform: 'win32',
    });
    return { db, svc };
  };
  const hu = mkSvc();
  const ur = await hu.svc.proposeAction('user', 's1', 'kill-port', { port: 59999 }, 'user click');
  assert.deepEqual(ur, { ok: true, result: 'no holder' });
  assert.equal(hu.db.agentProposals[0].status, 'done');
  const hl = mkSvc();
  const lr = await hl.svc.proposeAction('log', 's1', 'kill-port', { port: 59999 }, 'log cluster');
  assert.equal(lr.status, 'pending');
  assert.equal(lr.suppressedAutoApprove, true);
});

test('UC-106：lan:setPin 通道统一 camelCase，双桥与 Rust 命令 parity 映射一致', () => {
  const { preloadMap } = require('../../scripts/parity-report.js');
  const { createLanService } = require('../../scripts/lan-service.js');
  const chans = [];
  createLanService({}).registerIpc((ch, fn) => { chans.push(ch); assert.equal(typeof fn, 'function'); });
  assert.ok(chans.includes('lan:setPin'), 'lan-service 注册 lan:setPin');
  assert.ok(!chans.includes('lan:SetPin'), 'lan-service 不再注册旧 lan:SetPin');
  assert.equal(preloadMap(read('preload.js')).lanSetPin.channel, 'lan:setPin');
});

test('UC-099：main.js 移除 HEADLESS 与 7 个零消费 suiteDeps 死注入，保留活跃键', () => {
  const mainSrc = read('main.js');
  const a = mainSrc.indexOf('createLifecycleService({');
  const b = mainSrc.indexOf('lifecycleSvc.installCrashHandler()', a);
  assert.ok(a > 0 && b > a);
  const block = mainSrc.slice(a, b);
  assert.doesNotMatch(block, /\bHEADLESS\b/, 'lifecycle deps 不再注入未解构的 HEADLESS');
  for (const k of ['sanitizeDeep', 'redactText', 'coercePort', 'toWslPath', 'normalizeFederationManual', 'packageHashOf', 'extractLsmAction'])
    assert.ok(!new RegExp('\\b' + k + '\\b').test(block), 'suiteDeps 不再死注入 ' + k);
  for (const k of ['E2E', 'SMOKE', 'BENCH', 'getDataPayload', 'normalizeService', 'clampNum'])
    assert.ok(new RegExp('\\b' + k + '\\b').test(block), '活跃注入键须保留 ' + k);
  assert.match(mainSrc, /headless:\s*HEADLESS/, 'main.js 顶部 HEADLESS 旗标变量本身保留');
});

test('UC-105：config-server 策略/合并注释反映 validatePolicy 与 resolveApproval 已接线事实', () => {
  const src = read('scripts/config-server.js');
  assert.doesNotMatch(src, /autoMergeProposal\/validatePolicy\/POLICY/, '旧“未接线曾删除”列举注释须清理');
  assert.doesNotMatch(src, /validatePolicy[^\n]{0,60}声明未接线/, 'validatePolicy 不得再被注释声称为未接线');
  assert.match(src, /validatePolicy/);
  assert.match(src, /resolveApproval/);
  assert.match(src, /autoMergeProposal/);
});

test('UC-108：链验证缓存仅在引用/长度/末位 hash 变化时重算 verifyChain，并能识别换引用篡改', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb11a-vcache-'));
  try {
    const msPath = JSON.stringify(path.join(ROOT, 'scripts', 'market-server.js'));
    const trustPath = JSON.stringify(path.join(ROOT, 'scripts', 'trust-lib.js'));
    const script = `
      const ms = require(${msPath});
      const { appendEntry, verifyChain } = require(${trustPath});
      let calls = 0;
      const isValid = ms.createChainVerifierCache((c) => { calls++; return verifyChain(c); });
      const chain = [];
      appendEntry(chain, { ts: 1, name: 'a', version: '1.0.0', pubkey: null, sha256: 's1' });
      if (isValid(chain) !== true || isValid(chain) !== true || calls !== 1) throw new Error('unchanged chain recomputed verify: calls=' + calls);
      appendEntry(chain, { ts: 2, name: 'b', version: '1.0.0', pubkey: null, sha256: 's2' });
      if (isValid(chain) !== true || isValid(chain) !== true || calls !== 2) throw new Error('append after cache did not reverify once: calls=' + calls);
      const tampered = chain.map(x => Object.assign({}, x));
      tampered[0].sha256 = 'tampered-by-external-ref';
      if (isValid(tampered) !== false || calls !== 3) throw new Error('reference-replacement tamper not caught: calls=' + calls + ' valid=' + isValid(tampered));
      ms.server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 300).unref();
    `;
    const r = cp.spawnSync(process.execPath, ['-e', script], {
      env: { ...process.env, MARKET_TOKEN: 'cache-test-token', ROOT: tmp, PORT: '0' },
      encoding: 'utf8', timeout: 10000,
    });
    assert.equal(r.status, 0, '链缓存子进程校验失败: ' + (r.stderr || r.stdout));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('UC-107/108：market-server 冷却先于 IP 配额、冷却拒绝零写盘、rateWindow 清理与合并落盘、/log 稳定', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb11a-rate-'));
  const now = Date.now();
  fs.writeFileSync(path.join(tmp, 'rate-window.json'), JSON.stringify({
    p: { staleDev: now - 90000000, keepDev: now - 1000 },
  }));
  const child = cp.spawn(process.execPath, [path.join(ROOT, 'scripts', 'market-server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: '0', ROOT: tmp, MARKET_TOKEN: 'rb11a-rate-token' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const port = await waitListening(child);
    const base = `http://127.0.0.1:${port}`;
    const postRate = body => fetch(base + '/rate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });

    const first = await postRate({ name: 'p', stars: 5, device: 'd1' });
    assert.equal(first.status, 200);
    for (let i = 0; i < 8; i++) {
      const r = await postRate({ name: 'p', stars: 4, device: 'd1' });
      assert.equal(r.status, 429);
      assert.equal((await r.json()).error, 'cooldown', '冷却拒绝不得变成 IP rate limited（即不得消耗 IP 配额）');
    }
    const rateHitsFile = path.join(tmp, 'rate-hits.json');
    assert.ok(await waitFor(() => {
      try { const o = JSON.parse(fs.readFileSync(rateHitsFile, 'utf8')); return Object.values(o).some(v => v && v.n === 1); }
      catch { return false; }
    }), 'rate-hits 合并写盘应在 2.5s 内落盘且仅计 1 次有效评分');

    const beforeCooldown = fs.readFileSync(rateHitsFile, 'utf8');
    for (let i = 0; i < 10; i++) await postRate({ name: 'p', stars: 3, device: 'd1' });
    await sleep(260);
    assert.equal(fs.readFileSync(rateHitsFile, 'utf8'), beforeCooldown, '纯冷却拒绝不得写 rate-hits 或改变 IP 计数');

    for (let i = 2; i <= 60; i++) {
      const r = await postRate({ name: 'p', stars: 3, device: 'dev-' + i });
      assert.equal(r.status, 200, `第 ${i} 个不同 device 评分应在 IP 配额内通过`);
    }
    const over = await postRate({ name: 'p', stars: 3, device: 'dev-61' });
    assert.equal(over.status, 429);
    assert.equal((await over.json()).error, 'rate limited', '满 60 次后 IP 全局限流仍须生效');

    const winFile = path.join(tmp, 'rate-window.json');
    assert.ok(await waitFor(() => {
      try {
        const w = JSON.parse(fs.readFileSync(winFile, 'utf8'));
        return w.p && w.p['dev-60'] && w.p.d1 && w.p.keepDev;
      } catch { return false; }
    }), 'rate-window 合并写盘须包含有效记录');
    const finalWin = JSON.parse(fs.readFileSync(winFile, 'utf8'));
    assert.equal(finalWin.p.staleDev, undefined, '过期设备时间戳须被清理');
    assert.equal(Object.keys(finalWin.p).length, 61, '60 个新 device + 原有未过期 keepDev，staleDev 已清除');

    const l1 = await fetch(base + '/log', { signal: AbortSignal.timeout(5000) });
    const j1 = await l1.json();
    const l2 = await fetch(base + '/log', { signal: AbortSignal.timeout(5000) });
    const j2 = await l2.json();
    assert.equal(l1.status, 200);
    assert.equal(l2.status, 200);
    assert.deepEqual(j2, j1);
    assert.equal(j1.valid, true);
  } finally {
    child.kill();
    await new Promise(r => { if (child.exitCode !== null) return r(); child.once('exit', r); setTimeout(() => { try { child.kill(); } catch {} r(); }, 1500); });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
