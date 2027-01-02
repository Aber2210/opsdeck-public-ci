/** [RB02] 聚焦修复回归测试（node --test）：UC-007/UC-008/UC-017/UC-018/UC-014/UC-049 + CA-12(UC-040)/CA-13(UC-041)
 *  全部直接 require 仓库 scripts/ 当前真实代码，不使用审查快照脚本。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { mergeShallow, redactText, maskSettings, SECRET_MASK } = require('../../scripts/util-lib.js');
const { createDataSyncService } = require('../../scripts/data-sync-service.js');
const { createSettingsService } = require('../../scripts/settings-service.js');
const { createHistoryService } = require('../../scripts/history-service.js');

function raceTimeout(p, ms = 3000) {
  let timer = null;
  return Promise.race([
    Promise.resolve(p),
    new Promise(resolve => { timer = setTimeout(() => resolve({ __hung: true }), ms); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

function mkSyncHarness(over = {}, dbOver = {}) {
  const db = Object.assign({
    settings: { sync: { url: 'https://dav.example/dav' } },
    services: [], terminals: [], profiles: [], syncQueue: [], history: [], pluginPins: {},
  }, dbOver);
  const calls = { base: 0, audit: [], sent: [], fetch: [] };
  const svc = createDataSyncService(Object.assign({
    getDb: () => db,
    saveDb: () => {},
    uuid: () => '11111111-2222-4333-8444-555555555555',
    hasCycle: () => false,
    t: (k, p) => (p ? k + ':' + JSON.stringify(p) : k),
    auditLog: (...a) => { calls.audit.push(a); },
    send: (...a) => { calls.sent.push(a); },
    resolveEnvValue: v => v,
    outboundOk: () => true,
    dialog: { showSaveDialog: async () => ({ canceled: true }), showOpenDialog: async () => ({ canceled: true }) },
    getAnyWin: () => null,
    getDownloadsDir: () => os.tmpdir(),
    snapshotConfigBase: () => { calls.base++; db.configBase = { ts: Date.now(), marker: 'NEW_BASE' }; },
    configPushNow: async () => ({ ok: true }),
    cfgsvcPushNow: async () => ({ ok: true }),
  }, over));
  return { svc, db, calls };
}

function mkSettingsHarness(initialSettings) {
  const db = { settings: JSON.parse(JSON.stringify(initialSettings)), services: [] };
  const svc = createSettingsService({
    getDb: () => db, saveDb: () => {}, t: k => k, auditLog: () => {},
    app: { getPath: () => os.tmpdir(), setLoginItemSettings: () => {} },
    dialog: {}, shell: {}, getAnyWin: () => null,
    iconsDir: () => os.tmpdir(), crashDir: () => os.tmpdir(),
    rebuildShortcuts: () => [], rebuildTray: () => {},
    startMetricsServer: () => {}, startLanServer: () => {}, startApiServer: () => {},
  });
  return { svc, db };
}

test('UC-008: 导出掩码 maskedDb 与 WebDAV push 不含 opsPin 明文，渲染掩码回传 saveSettings 不清空真实 opsPin', async () => {
  const manual = [
    { url: 'https://p1.example', token: 'tok1', opsPin: '739201', name: 'A' },
    { url: 'https://p2.example', token: 'tok2', name: 'B' },
  ];
  const { svc, db } = mkSyncHarness();
  db.settings.federation = { manual };
  db.settings.api = { token: 'API-SECRET-1' };
  assert.equal(svc.maskedDb().settings.federation.manual[0].opsPin, '');
  assert.equal(Object.prototype.hasOwnProperty.call(svc.maskedDb().settings.federation.manual[1], 'opsPin'), false);
  const exported = JSON.stringify(svc.maskedDb());
  assert.ok(!exported.includes('739201') && !exported.includes('tok1'), 'maskedDb 导出体不得含 opsPin/token 明文');

  /* WebDAV PUT 上行体同样无 opsPin 明文 */
  let putBody = null;
  const pushH = mkSyncHarness({ fetchFn: async (_url, opts) => { putBody = opts.body; return { ok: true, status: 200 }; } });
  pushH.db.settings.federation = { manual };
  const pr = await pushH.svc.webdavPushNow();
  assert.equal(pr.ok, true);
  assert.ok(putBody && !putBody.includes('739201') && !putBody.includes('tok1'), 'WebDAV PUT 不得泄漏 opsPin/token');

  /* 渲染层拿到 maskSettings 掩码（含 opsPin）→ 原样回传 settings:save 不覆盖真实凭据 */
  const masked = maskSettings(db.settings);
  assert.equal(masked.federation.manual[0].opsPin, SECRET_MASK);
  const sh = mkSettingsHarness(db.settings);
  const saved = sh.svc.saveSettings({ federation: { manual: masked.federation.manual } });
  assert.equal(saved.ok, true);
  assert.equal(sh.db.settings.federation.manual[0].opsPin, '739201');
  assert.equal(sh.db.settings.federation.manual[0].token, 'tok1');
  assert.equal(saved.settings.federation.manual[0].opsPin, SECRET_MASK, 'settings:save 响应须保持 opsPin 掩码');
});

test('UC-017: mergeShallow 深合并保 otlp 同级字段（saveSettings 单叶补丁不清空 url/service）+ 数组替换', () => {
  const prev = {
    observability: {
      otlp: { enabled: true, url: 'http://otel.example:4318', service: 'svc', logs: false, metrics: false, traces: true },
      siem: { enabled: true, host: 'siem.local', port: 514, mode: 'syslog' },
    },
    other: { keep: 1 },
    arr: [1, 2, 3],
  };
  const merged = mergeShallow(prev, { observability: { otlp: { metrics: true } } });
  assert.equal(merged.observability.otlp.enabled, true);
  assert.equal(merged.observability.otlp.url, 'http://otel.example:4318');
  assert.equal(merged.observability.otlp.service, 'svc');
  assert.equal(merged.observability.otlp.logs, false);
  assert.equal(merged.observability.otlp.metrics, true);
  assert.equal(merged.other.keep, 1);
  assert.deepEqual(mergeShallow(prev, { arr: [9] }).arr, [9], '数组整体替换不逐元素合并');

  const sh = mkSettingsHarness(prev);
  const r = sh.svc.saveSettings({ observability: { otlp: { enabled: false } } });
  assert.equal(r.ok, true);
  assert.equal(sh.db.settings.observability.otlp.url, 'http://otel.example:4318');
  assert.equal(sh.db.settings.observability.otlp.service, 'svc');
  assert.equal(sh.db.settings.observability.otlp.enabled, false);
});

test('UC-018: mergeShallow 顶层与内层 BAD_KEYS 不触发原型 setter、无污染、非普通对象整体替换', () => {
  const patch = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1},"agent":{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"keep":1,"nested":{"__proto__":{"polluted":2},"ok":2}}}');
  const out = mergeShallow({ agent: { orig: true } }, patch);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf(out.agent), Object.prototype);
  assert.equal(Object.getPrototypeOf(out.agent.nested), Object.prototype);
  assert.equal('polluted' in out.agent, false);
  assert.equal('bad' in out.agent, false);
  assert.deepEqual(Object.keys(out).sort(), ['agent']);
  assert.deepEqual(Object.keys(out.agent).sort(), ['keep', 'nested', 'orig']);
  assert.deepEqual(out.agent.nested, { ok: 2 });
  const now = new Date(1700000000000);
  assert.equal(mergeShallow({ d: new Date(0) }, { d: now }).d, now, 'Date 整体替换');
});

test('UC-049: redactText 不破坏 JSON/引号配对；writeCrash 含 password/token detail 正常上报合法 JSON 且无秘密明文与未处理拒绝', async () => {
  const redactedJson = redactText(JSON.stringify({ password: 'secret123', token: 'abcdef123', other: 'ok' }));
  const parsed = JSON.parse(redactedJson);
  assert.equal(parsed.password, '[REDACTED]');
  assert.equal(parsed.token, '[REDACTED]');
  assert.equal(parsed.other, 'ok');
  assert.ok(!redactedJson.includes('secret123') && !redactedJson.includes('abcdef123'));

  const sq = redactText("login 'password': 'supersecret99' failed");
  assert.ok(!sq.includes('supersecret99') && sq.includes("'[REDACTED]'"), sq);
  assert.equal(redactText('password="abc def"'), 'password="[REDACTED]"');
  assert.equal(redactText('token=abcd1234'), 'token=[REDACTED]');
  assert.ok(!redactText('password=\\"abc\\"').includes('abc'), redactText('password=\\"abc\\"'));
  assert.equal(redactText('password=secret123'), 'password=[REDACTED]');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb02-crash-'));
  const unhandled = [];
  const onU = e => { unhandled.push(e); };
  process.on('unhandledRejection', onU);
  try {
    const posts = [];
    const db = { settings: { crash: { enabled: true, endpoint: 'https://crash.example/report' } }, history: [] };
    const hs = createHistoryService({
      getDb: () => db, saveDb: () => {}, uuid: () => 'u',
      crashDir: () => tmp, getAppVersion: () => '15.0.2', outboundOk: () => true,
      redactText, fetchFn: async (url, opts) => { posts.push({ url, opts }); return { ok: true }; },
    });
    await hs.writeCrash('uncaughtException', { message: 'auth failed', password: 'secret123', token: 'abcdefgh123456' });
    assert.equal(posts.length, 1, '含 token/password 的 detail 必须成功上报 POST');
    assert.ok(!posts[0].opts.body.includes('secret123') && !posts[0].opts.body.includes('abcdefgh123456'));
    const body = JSON.parse(posts[0].opts.body);
    assert.ok(body.detail && body.version === '15.0.2');

    /* 异常输入（循环引用 detail / getDb 抛错 / outboundOk 抛错）均不得 reject */
    const circ = { a: 1 }; circ.self = circ;
    await hs.writeCrash('circular', circ);
    const hsBad = createHistoryService({
      getDb: () => { throw new Error('db gone'); }, saveDb: () => {}, uuid: () => 'u',
      crashDir: () => { throw new Error('no dir'); }, getAppVersion: () => '15.0.2', outboundOk: () => { throw new Error('ssrf err'); },
      redactText, fetchFn: async () => { throw new Error('net err'); },
    });
    await hsBad.writeCrash('bad', { password: 'secret123' });
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(unhandled, [], '不得产生 unhandledRejection');
  } finally {
    process.removeListener('unhandledRejection', onU);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CA-12 (UC-040): webdavPushNow / syncPull / retrySyncNow 超时 signal 生效，超时返回 ok:false 并入队正确方向', async () => {
  const hangOnSignalFetch = (url, init = {}) => new Promise((resolve, reject) => {
    calls.push({ url, init });
    if (!init.signal) return;   /* 旧代码未传 signal → 永久挂起，由 raceTimeout 在 RED 下快速判失败 */
    const abort = () => reject(init.signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (init.signal.aborted) abort();
    else init.signal.addEventListener('abort', abort, { once: true });
  });
  const calls = [];

  /* 1) push 超时（deps.webdavTimeoutMs=1000） */
  const p = mkSyncHarness({ fetchFn: hangOnSignalFetch, webdavTimeoutMs: 1000 });
  const pr = await raceTimeout(p.svc.webdavPushNow(), 4000);
  assert.equal(pr.__hung, undefined, 'webdavPushNow 不得永久挂起');
  assert.equal(pr.ok, false);
  assert.ok(pr.error && typeof pr.error === 'string');
  assert.ok(p.db.syncQueue.some(q => q.target === 'webdav' && q.dir === 'push'), 'push 超时应入 push 队列');

  /* 2) pull 超时（settings.sync.timeoutMs=1000）入 pull 队列 */
  const pl = mkSyncHarness({ fetchFn: hangOnSignalFetch }, { settings: { sync: { url: 'https://dav.example/dav', timeoutMs: 1000 } } });
  const plr = await raceTimeout(pl.svc.syncPull(), 4000);
  assert.equal(plr.__hung, undefined, 'syncPull 不得永久挂起');
  assert.equal(plr.ok, false);
  assert.ok(pl.db.syncQueue.some(q => q.target === 'webdav' && q.dir === 'pull'), 'pull 超时应入 pull 队列');

  /* 3) retrySyncNow 串行重试挂起的 WebDAV 队列项不会永久卡死 */
  pl.db.syncQueue = [{ target: 'webdav', ts: Date.now(), error: 'x', dir: 'pull' }];
  const rr = await raceTimeout(pl.svc.retrySyncNow(), 4000);
  assert.equal(rr.__hung, undefined, 'retrySyncNow 不得永久挂起');
  assert.equal(rr.ok, true);
  assert.deepEqual(rr.results, [{ target: 'webdav', ok: false }]);
  assert.ok(calls.length >= 3 && calls.every(c => c.init.signal instanceof AbortSignal), '每次出站 fetchFn 均须携带 AbortSignal');
});

test('CA-13 (UC-041): syncPull 在读取/限额/JSON解析/导入全部成功后才 snapshotConfigBase，失败保持原 configBase 与 settings', async () => {
  const base0 = { ts: 12345, services: { keep: { id: 'keep', name: 'Orig' } } };
  const settings0 = { sync: { url: 'https://dav.example/dav' }, configSchemaVersion: 2, api: { token: 'KEEP-T' } };

  /* 1) JSON 解析失败（非 JSON 文本）：configBase 不变且不调用 snapshotConfigBase */
  const badJson = mkSyncHarness({ fetchFn: async () => ({ ok: true, status: 200, text: async () => '{not valid json' }) }, {
    configBase: JSON.parse(JSON.stringify(base0)), settings: JSON.parse(JSON.stringify(settings0)),
  });
  const r1 = await badJson.svc.syncPull();
  assert.equal(r1.ok, false);
  assert.equal(badJson.calls.base, 0, 'JSON 解析失败不得推进 configBase');
  assert.deepEqual(badJson.db.configBase, base0);
  assert.deepEqual(badJson.db.settings, settings0);

  /* 2) 8MB 响应限额超限：configBase 不变 */
  const bigBody = 'x'.repeat(8 * 1024 * 1024 + 64);
  const bigRes = mkSyncHarness({ fetchFn: async () => ({ ok: true, status: 200, text: async () => bigBody }) }, {
    configBase: JSON.parse(JSON.stringify(base0)), settings: JSON.parse(JSON.stringify(settings0)),
  });
  const r2 = await bigRes.svc.syncPull();
  assert.equal(r2.ok, false);
  assert.equal(bigRes.calls.base, 0, '超限失败不得推进 configBase');
  assert.deepEqual(bigRes.db.configBase, base0);

  /* 3) 导入被环检测拒绝（applyImportedData 返回 ok:false）：configBase 不变且 snapshotConfigBase 不调用 */
  const cyc = mkSyncHarness({ hasCycle: () => true, fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ services: [{ id: 'aaaaaaaa-1111-4111-8111-111111111111', name: 'Loop', path: '/l' }], terminals: [] }) }) }, {
    configBase: JSON.parse(JSON.stringify(base0)), settings: JSON.parse(JSON.stringify(settings0)),
  });
  const r3 = await cyc.svc.syncPull();
  assert.equal(r3.ok, false);
  assert.equal(cyc.calls.base, 0, '导入失败（环检测）不得推进 configBase');
  assert.deepEqual(cyc.db.configBase, base0);
  assert.deepEqual(cyc.db.settings, settings0);

  /* 4) 成功拉取：snapshotConfigBase 恰调用 1 次且发生在导入完成之后（能读到新服务） */
  let seenNewAtSnapshot = false;
  const okH = mkSyncHarness({
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ services: [{ id: 'bbbbbbbb-1111-4111-8111-111111111111', name: 'RemoteNew', path: '/rn' }], terminals: [] }) }),
    snapshotConfigBase: () => { okH.calls.base++; seenNewAtSnapshot = okH.db.services.some(s => s.name === 'RemoteNew'); },
  }, { configBase: JSON.parse(JSON.stringify(base0)), settings: JSON.parse(JSON.stringify(settings0)) });
  const r4 = await okH.svc.syncPull();
  assert.equal(r4.ok, true);
  assert.equal(okH.calls.base, 1);
  assert.equal(seenNewAtSnapshot, true, 'snapshotConfigBase 必须在 applyImportedData 成功落库后调用');
});

test('UC-014: configureRuntimeConfig 接入 userData/runtime-config.local.json，缓存失效与显式 localOverridePath 并存', () => {
  const lib = require('../../scripts/runtime-config-lib.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb02-rtc-'));
  try {
    const ud = path.join(tmp, 'userData');
    const emptyUd = path.join(tmp, 'empty-ud');
    fs.mkdirSync(ud); fs.mkdirSync(emptyUd);
    const localFile = path.join(ud, 'runtime-config.local.json');
    const otherLocal = path.join(tmp, 'other-local.json');
    fs.writeFileSync(localFile, JSON.stringify({ endpoints: { githubWebBaseUrl: 'https://gh.override-1.example' } }));
    fs.writeFileSync(otherLocal, JSON.stringify({ endpoints: { ntfyDefaultBaseUrl: 'https://ntfy.explicit.example' } }));

    lib.configureRuntimeConfig({ userDataDir: ud });
    const c1 = lib.getRuntimeConfig();
    assert.equal(c1.endpoints.githubWebBaseUrl, 'https://gh.override-1.example');
    assert.equal(c1.endpoints.githubApiBaseUrl, lib.loadRuntimeConfig().endpoints.githubApiBaseUrl, '覆盖单字段不得丢同节其它键');
    /* 命中缓存再次调用一致 */
    assert.equal(lib.getRuntimeConfig().endpoints.githubWebBaseUrl, 'https://gh.override-1.example');

    /* clearRuntimeConfigCache 后重读修改后的本地文件 */
    fs.writeFileSync(localFile, JSON.stringify({ endpoints: { githubWebBaseUrl: 'https://gh.override-2.example' } }));
    lib.clearRuntimeConfigCache();
    assert.equal(lib.getRuntimeConfig().endpoints.githubWebBaseUrl, 'https://gh.override-2.example');

    /* 显式 localOverridePath 仍按显式文件加载且不污染默认缓存 */
    const explicit = lib.getRuntimeConfig({ localOverridePath: otherLocal });
    assert.equal(explicit.endpoints.ntfyDefaultBaseUrl, 'https://ntfy.explicit.example');
    assert.equal(lib.getRuntimeConfig().endpoints.githubWebBaseUrl, 'https://gh.override-2.example');

    /* 无 override 文件时行为与原默认一致 */
    lib.configureRuntimeConfig({ userDataDir: emptyUd });
    const base = lib.loadRuntimeConfig();
    assert.deepEqual(lib.getRuntimeConfig(), base);
  } finally {
    lib.configureRuntimeConfig({});
    lib.clearRuntimeConfigCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
