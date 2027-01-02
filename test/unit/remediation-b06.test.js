/** B06 数据同步 WebDAV/备份/vault 迁移事务/告警静默冷却与通知渠道/UDP 广播长度回归测试（N147） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dgram = require('dgram');
const { createDataSyncService } = require('../../scripts/data-sync-service.js');
const { createVaultService } = require('../../scripts/vault-service.js');
const { createSettingsService } = require('../../scripts/settings-service.js');
const { createAlertService } = require('../../scripts/alert-service.js');
const { createNotifyService } = require('../../scripts/notify-service.js');
const { createFedService } = require('../../scripts/fed-service.js');
const { normalizeAlert } = require('../../scripts/alert-lib.js');
const { SECRET_MASK } = require('../../scripts/util-lib.js');

const ROOT = path.join(__dirname, '..', '..');

function mkSync(over = {}) {
  const db = Object.assign({
    services: [], terminals: [], profiles: [], settings: { sync: { url: 'https://dav.example/dav' } },
    syncQueue: [], history: [], pluginPins: {}, api: undefined,
  }, over.db || {});
  const fetches = [];
  let handler = over.fetchHandler || (async (_url, _opts) => ({ ok: true, status: 200, json: async () => ({}) }));
  const svc = createDataSyncService({
    getDb: () => db, saveDb: () => {}, t: (k, p) => (p ? k + ':' + JSON.stringify(p) : k), auditLog() {}, send() {},
    outboundOk: () => true, hasCycle: () => false, uuid: () => 'uuid-1', sanitizeDeep: v => v, resolveEnvValue: v => v,
    fetchFn: async (url, opts) => { fetches.push({ url: String(url), opts: opts || {} }); return handler(url, opts || {}); },
    snapshotConfigBase() {}, configPushNow: async () => ({ ok: true }), cfgsvcPushNow: async () => ({ ok: true }),
  });
  return { svc, db, fetches, setHandler: fn => { handler = fn; } };
}

test('B06 SOL-008：WebDAV 拉取失败重试仍走拉取(GET)绝不改发 PUT；推送失败入队 dir:push 重试 PUT 成功后清空', async () => {
  const s = mkSync();
  // 1) 拉取网络异常：入队项方向 pull，retry 后不得发出任何 PUT
  s.setHandler(async (url, opts) => {
    if ((opts.method || 'GET') === 'GET') throw new Error('timeout');
    return { ok: true, status: 200, json: async () => ({}) };
  });
  const rp = await s.svc.syncPull();
  assert.equal(rp.ok, false);
  const pullItem = s.db.syncQueue.find(q => q.target === 'webdav');
  assert.ok(pullItem, '拉取失败保留队列项（兼容既有 syncQueue 契约）');
  assert.equal(pullItem.dir, 'pull', `拉取失败队列项须记 dir:'pull'（实际 ${JSON.stringify(pullItem)}）`);
  const putBefore = s.fetches.filter(f => f.opts.method === 'PUT').length;

  // 恢复网络（GET 成功返回合法备份 JSON）
  s.setHandler(async (_url, _opts) => ({ ok: true, status: 200, json: async () => ({ services: [], terminals: [], settings: {} }) }));
  const rr = await s.svc.retrySyncNow();
  assert.equal(rr.ok, true);
  const putAfter = s.fetches.filter(f => f.opts.method === 'PUT').length;
  assert.equal(putAfter, putBefore, `拉取失败重试绝不能发出 PUT 覆盖远端（retry 前 PUT=${putBefore}，后=${putAfter}）`);
  assert.equal(s.db.syncQueue.length, 0, '拉取重试成功后队列应清空');

  // 2) PUT 推送失败入队 dir:push，重试发 PUT 成功后清空
  const s2 = mkSync();
  let pushOk = false;
  s2.setHandler(async (url, opts) => {
    if ((opts.method || 'GET') === 'PUT') return pushOk ? { ok: true, status: 200, json: async () => ({}) } : { ok: false, status: 412, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ services: [] }) };
  });
  const rPush = await s2.svc.webdavPushNow();
  assert.equal(rPush.ok, false);
  const pushItem = s2.db.syncQueue.find(q => q.target === 'webdav');
  assert.ok(pushItem && pushItem.dir === 'push', 'webdavPushNow 失败必须入队 dir:push 项');
  pushOk = true;
  await s2.svc.retrySyncNow();
  assert.ok(s2.fetches.some(f => f.opts.method === 'PUT'), '推送重试执行 PUT');
  assert.equal(s2.db.syncQueue.length, 0, '推送重试成功后队列清空');
});

test('B06 SOL-011：告警 UDP 广播按 UTF-8 字节长度发送完整数据报（中文+emoji JSON 可解析且签名验真）', async () => {
  const secret = 'b06-fed-psk-secret';
  // 真实 fed-service 的 fedSign/fedVerify（返回 JSON 字符串含 mac）
  const fedDb = { settings: { federation: { secret, id: 'f1', name: '节点甲' } } };
  const fedSvc = createFedService({
    getDb: () => fedDb, saveDb() {}, uuid: () => 'u1', resolveEnvValue: v => v, outboundOk: () => true, t: k => k, send() {},
    auditLog() {}, sendWebhook() {}, lanIp: () => '127.0.0.1', appVersion: () => '15.0.2', getUserData: () => os.tmpdir(),
    running: new Map(), lastMetrics: new Map(), launchServiceById: () => ({ ok: true }), stopServiceById: () => {}, ftsSearch: async () => ({}),
  });
  const realSign = obj => fedSvc.fedSign(obj);

  const al = normalizeAlert({ id: 'u1', name: '中文告警🚨', metric: 'cpu', threshold: 90, serviceId: '*', actions: { notify: false } });
  const sentArgs = [];
  const fakeFedSock = { setBroadcast() {}, send: (...a) => { sentArgs.push(a); } };
  const alertSvc = createAlertService({
    getDb: () => ({ services: [{ id: 's1', name: '服务🚨甲' }], settings: { alerts: [al], federation: { name: '节点甲', discoverable: true } }, alertHistory: [] }),
    saveDb() {}, auditLog() {}, t: (k, p) => (p ? k + JSON.stringify(p) : k), pushLog() {},
    errClusters: new Map(), ensureClusters: () => new Map(), isRunning: () => true, runningIds: () => ['s1'],
    getMetricsHistory: () => new Map(), getLastMetrics: () => new Map(),
    sendWebhook() {}, sendNtfy: () => {}, isQuitting: () => false,
    stopServiceById() {}, launchServiceById: () => ({ ok: true }), getFedSock: () => fakeFedSock, fedSign: realSign, fedSelfName: () => '节点甲',
  });
  alertSvc.fireAlert(al, ['s1'], '服务🚨甲', 'CPU 超阈值🚨');
  assert.equal(sentArgs.length, 1, '触发一次联邦 UDP 广播');
  const a0 = sentArgs[0];
  assert.ok(Buffer.isBuffer(a0[0]), `UDP send 的 msg 必须是 Buffer 字节缓冲（实际 ${typeof a0[0]}）`);
  assert.equal(a0[1], 0, 'offset=0');
  assert.equal(a0[2], a0[0].length, 'length 必须等于 Buffer 字节长度');
  assert.equal(a0[3], 9930);

  // 模拟 UDP 接收端按 (offset, length) 切包：修复前字符串按字符数截断导致 JSON 不完整
  const wire = Buffer.isBuffer(a0[0]) ? a0[0] : Buffer.from(String(a0[0]), 'utf8');
  const received = wire.subarray(a0[1], a0[1] + a0[2]);
  const parsed = JSON.parse(received.toString('utf8'));
  assert.ok(parsed.text && parsed.text.includes('服务🚨甲'), `接收文本含完整中文与 emoji: ${parsed.text}`);
  assert.equal(typeof fedSvc.fedVerify === 'function', true, 'fedVerify 导出可用');
  assert.equal(fedSvc.fedVerify(parsed), true, '接收到的完整报文 fedVerify 签名验真通过');

  // 真实 UDP 回环 socket 投递该 buffer 验证线上字节完整到达
  const rx = dgram.createSocket('udp4');
  const gotPromise = new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('udp timeout')), 4000);
    rx.once('message', m => { clearTimeout(to); resolve(m); });
  });
  await new Promise(r => rx.bind(0, '127.0.0.1', r));
  const rport = rx.address().port;
  const tx = dgram.createSocket('udp4');
  await new Promise((res, rej) => tx.send(a0[0], 0, a0[0].length, rport, '127.0.0.1', e => (e ? rej(e) : res())));
  const got = await gotPromise;
  assert.deepEqual(got, a0[0], 'UDP 实收字节与发送 Buffer 完全一致');
  assert.equal(fedSvc.fedVerify(JSON.parse(got.toString('utf8'))), true);
  tx.close(); rx.close();
});

test('B06 SOL-026：notify.webhook 与 ntfy 在删掩码后深合并保留未改字段，tplAlert 模板映射正常', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b06-set-'));
  const db = {
    settings: {
      language: 'zh-CN',
      notify: {
        webhook: { url: 'https://hooks.example/real-secret-url', provider: 'dingtalk', tplAlert: 'old' },
        ntfy: { url: 'https://ntfy.example', topic: 'ops-alerts', token: 'REAL_NTFY_TOKEN' },
        templates: { alert: 'old' },
      },
    }, services: [],
  };
  const svc = createSettingsService({
    getDb: () => db, saveDb() {}, t: k => k, sanitizeDeep: v => JSON.parse(JSON.stringify(v ?? {})), auditLog() {},
    app: { getPath: () => tmp, setLoginItemSettings() {} }, shell: { openPath: async () => '' },
    dialog: { showOpenDialog: async () => ({ canceled: true }) }, rebuildShortcuts: () => [], rebuildTray() {},
    startMetricsServer() {}, startLanServer() {}, startApiServer() {}, setupOpenTelemetry() {}, syncMarketWatch() {},
    getAnyWin: () => null, DEFAULT_HOTKEYS: {},
  });
  try {
    // 渲染端回传带掩码 url / 掩码 token 的子对象补丁
    svc.saveSettings({ notify: { webhook: { url: SECRET_MASK, provider: 'dingtalk' }, ntfy: { token: SECRET_MASK } } });
    assert.equal(db.settings.notify.webhook.url, 'https://hooks.example/real-secret-url', '带掩码 url 的 webhook 子对象补丁不得抹掉原 url');
    assert.equal(db.settings.notify.ntfy.topic, 'ops-alerts');
    assert.equal(db.settings.notify.ntfy.token, 'REAL_NTFY_TOKEN');

    // 只改 ntfy token：topic/url 不得丢失
    svc.saveSettings({ notify: { ntfy: { token: 'NEW_NTFY_TOKEN' } } });
    assert.equal(db.settings.notify.ntfy.token, 'NEW_NTFY_TOKEN');
    assert.equal(db.settings.notify.ntfy.topic, 'ops-alerts', '只改 ntfy token 时 topic 不得丢失');
    assert.equal(db.settings.notify.ntfy.url, 'https://ntfy.example');

    // 模板映射 tplAlert 与 url 同时保留
    svc.saveSettings({ notify: { webhook: { tplAlert: 'NEW_TPL' } } });
    assert.equal(db.settings.notify.templates.alert, 'NEW_TPL');
    assert.equal(db.settings.notify.webhook.url, 'https://hooks.example/real-secret-url');

    const rsUtil = fs.readFileSync(path.join(ROOT, 'src-tauri/src/util.rs'), 'utf8');
    assert.ok(rsUtil.includes('fn deep_merge_notify') || rsUtil.includes('pub fn deep_merge_notify'), 'Rust util.rs 同步提供 notify 子对象合并保护');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

test('B06 SOL-045：migrateCredentials 落盘失败回滚且不改 db.settings 为悬空 SECRET 引用，成功后才提交引用', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b06-vault-'));
  const file = path.join(dir, 'vault.lsm');
  let failWrite = false;
  const db = { settings: { llm: { apiKey: 'sk-plain-b06' }, notify: { webhook: { url: 'https://secret-hook.example' } }, api: { token: 'keep-api' } } };
  const calls = { save: 0 };
  const svc = createVaultService({
    getDb: () => db, saveDb: () => { calls.save++; }, t: k => k, auditLog() {}, vaultFile: () => file,
    writeJsonAtomicFn: async (f, txt) => { if (failWrite) throw new Error('disk full'); await fs.promises.writeFile(f, txt, 'utf8'); },
  });
  try {
    const sSetup = await svc.setup({ password: 'pass-b06-123' });
    assert.equal(sSetup.ok, true, 'vault setup 成功');
    failWrite = true;
    const saveBefore = calls.save;
    const r = await svc.migrateCredentials();
    assert.equal(r.ok, false, '落盘失败返回 ok:false');
    assert.equal(db.settings.llm.apiKey, 'sk-plain-b06', '落盘失败后 db.settings 凭据必须仍为原明文，不能变成悬空 SECRET 引用');
    assert.equal(db.settings.notify.webhook.url, 'https://secret-hook.example');
    assert.equal(svc.vault.data.secrets['llm.apiKey'], undefined, '落盘失败后 vault.data.secrets 不得残留未持久化密钥');
    assert.equal(calls.save, saveBefore, '迁移失败不得 saveDb 写回');

    failWrite = false;
    const rOk = await svc.migrateCredentials();
    assert.equal(rOk.ok, true);
    assert.equal(rOk.moved, 2);
    assert.equal(db.settings.llm.apiKey, '${SECRET:llm.apiKey}');
    assert.equal(svc.resolveEnvValue('${SECRET:llm.apiKey}'), 'sk-plain-b06', '成功后 SECRET 引用可正常解析');
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
});

test('B06 SOL-058：applyImportedData / syncPull 合并不覆盖本机 settings.crash（远端空 crash 不抹掉本地配置）', async () => {
  const s = mkSync({
    db: {
      services: [], terminals: [], profiles: [], syncQueue: [], history: [], pluginPins: {},
      settings: { sync: { url: 'https://dav.example/dav' }, crash: { endpoint: 'http://127.0.0.1:1234/c', enabled: true } },
    },
  });
  const r = s.svc.applyImportedData({ services: [], settings: { crash: { endpoint: '', enabled: false }, theme: 'light' } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(s.db.settings.crash, { endpoint: 'http://127.0.0.1:1234/c', enabled: true }, '导入/拉取合并不得用远端空 crash 覆写本机 crash');
  assert.equal(s.db.settings.theme, 'light', '非本机专有设置仍正常合并');

  s.setHandler(async () => ({ ok: true, status: 200, json: async () => ({ services: [], settings: { crash: { endpoint: '', enabled: false } } }) }));
  const rp = await s.svc.syncPull();
  assert.equal(rp.ok, true, JSON.stringify(rp));
  assert.deepEqual(s.db.settings.crash, { endpoint: 'http://127.0.0.1:1234/c', enabled: true }, 'WebDAV 拉取后本机 crash 保持不变');
});

function mkAlert(overrides = {}) {
  const logs = [], hooks = [], ntfy = [];
  const db = {
    services: [{ id: 's1', name: 'svc-one' }],
    settings: { alerts: [], federation: { name: 'me' } }, alertHistory: [],
  };
  const errClusters = new Map(), metricsHistory = new Map(), lastMetrics = new Map();
  let runningSet = new Set(['s1']);
  const svc = createAlertService(Object.assign({
    getDb: () => db, saveDb() {}, auditLog() {}, t: (k, p) => (p && p.name ? k + ':' + p.name : k), pushLog: (id, st, m) => logs.push([id, st, m]),
    errClusters, ensureClusters: () => new Map(), isRunning: id => runningSet.has(id), runningIds: () => [...runningSet],
    getMetricsHistory: () => metricsHistory, getLastMetrics: () => lastMetrics,
    sendWebhook: (...a) => hooks.push(a), sendNtfy: (...a) => ntfy.push(a), isQuitting: () => false,
    stopServiceById() {}, launchServiceById: () => ({ ok: true }), getFedSock: () => null, fedSign: o => JSON.stringify(o), fedSelfName: () => 'me',
  }, overrides));
  return { svc, db, logs, hooks, ntfy, metricsHistory, setRunning: a => { runningSet = new Set(a); } };
}

test('B06 SOL-053：actions.notify=false 同时抑制 webhook 与 ntfy（触发+恢复），notify=true 两渠道恢复都送达', () => {
  const al = normalizeAlert({ id: 'n1', name: 'cpu-high', metric: 'cpu', op: '>', threshold: 80, serviceId: 's1', sustain: 5, cooldownSec: 60, actions: { notify: true } });
  const h = mkAlert();
  h.db.settings.alerts = [al];
  // 持续 6 个高负载样本触发阈值告警
  const fillMetrics = v => { for (const id of ['s1']) h.metricsHistory.set(id, Array.from({ length: 6 }, () => ({ cpu: v, mem: 10 }))); };
  fillMetrics(95);
  h.svc.evalThresholdAlerts();
  assert.equal(h.hooks.length, 1, 'notify:true 触发 webhook 1 次');
  assert.equal(h.ntfy.length, 1, 'notify:true 触发 ntfy 1 次');
  // 恢复 → webhook 与 ntfy 都收到恢复
  fillMetrics(10);
  h.svc.evalThresholdAlerts();
  assert.equal(h.hooks.length, 2, '恢复 webhook 送达');
  assert.equal(h.ntfy.length, 2, '恢复也应送达 ntfy（原恢复漏 ntfy）');
  assert.ok(String(h.ntfy[1][1]).includes('al.recovered') || JSON.stringify(h.ntfy[1]).includes('al.recovered'));

  // notify:false：触发与恢复两渠道均为 0
  const h2 = mkAlert();
  const al2 = normalizeAlert({ id: 'n2', name: 'cpu-off', metric: 'cpu', op: '>', threshold: 80, serviceId: 's1', sustain: 5, cooldownSec: 60, actions: { notify: false } });
  h2.db.settings.alerts = [al2];
  for (const id of ['s1']) h2.metricsHistory.set(id, Array.from({ length: 6 }, () => ({ cpu: 95, mem: 10 })));
  h2.svc.evalThresholdAlerts();
  for (const id of ['s1']) h2.metricsHistory.set(id, Array.from({ length: 6 }, () => ({ cpu: 10, mem: 10 })));
  h2.svc.evalThresholdAlerts();
  // 空 targets 退激活恢复也受开关约束
  al2.actions.notify = false;
  h2.svc.alertState.get(al2.id).active = true;
  h2.setRunning([]);
  h2.svc.evalThresholdAlerts();
  assert.equal(h2.hooks.length, 0, 'notify:false webhook 触发与恢复均不发');
  assert.equal(h2.ntfy.length, 0, 'notify:false ntfy 触发与恢复均不发');
});

test('B06 SOL-066：sendWebhook 对 HTTP 4xx/5xx 记 nt.fail 而非 nt.sent，2xx 记 nt.sent', async () => {
  const logs = [];
  let statusMode = 500;
  const db = { settings: { notify: { webhook: { url: 'http://127.0.0.1:9911/hook', provider: 'generic' } }, federation: { name: 'h' } } };
  const svc = createNotifyService({
    getDb: () => db, resolveEnvValue: v => v, outboundOk: () => true, redactText: s => String(s), pushLog: (...a) => logs.push(a), t: k => k,
    fetchFn: async () => ({ ok: statusMode >= 200 && statusMode < 300, status: statusMode }),
  });
  // notify-service 可能用全局 fetch 或 fetchFn：同步覆盖全局 fetch 以兼容两种实现
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: statusMode >= 200 && statusMode < 300, status: statusMode });
  try {
    await svc.sendWebhook('alert', { id: 's1' }, 'hello');
    await new Promise(r => setTimeout(r, 20));
    statusMode = 200;
    await svc.sendWebhook('alert', { id: 's1' }, 'hello2');
    await new Promise(r => setTimeout(r, 20));
    const lastTwo = logs.slice(-2).map(x => x[2]);
    assert.ok(lastTwo[0] !== 'nt.sent' && String(lastTwo[0]).includes('nt.fail'), `HTTP 500 必须记失败日志而非成功（实际 ${JSON.stringify(lastTwo)}）`);
    assert.equal(lastTwo[1], 'nt.sent', 'HTTP 200 记成功 nt.sent');
  } finally { globalThis.fetch = origFetch; }
});

test('B06 SOL-075：事件告警在全局或规则静默期不写 lastFire 不耗冷却，解除静默后立即可触发', async () => {
  const h = mkAlert();
  let now = 1700000000000;
  const origNow = Date.now;
  Date.now = () => now;
  try {
    const al = normalizeAlert({ id: 'al-ev', name: 'crash-rule', metric: 'crash', serviceId: '*', cooldownSec: 300, silenceUntil: now + 3600000, actions: { notify: true } });
    al.astHasEvent = true;
    al.ast = { type: 'event', event: 'crash' };
    h.db.settings.alerts = [al];
    // 使用真实 evalEventAlerts 需要 astHasEvent/evalNodeEvent 匹配 crash：若内部 ast 形状不同，直接借 normalizeAlert event 字段
    const alNorm = normalizeAlert({ id: 'al-ev2', name: 'crash2', metric: 'crash', event: 'crash', serviceId: '*', cooldownSec: 300, silenceUntil: now + 3600000, actions: { notify: true } });
    h.db.settings.alerts = [alNorm];

    const probe = (id, label) => {
      const st = h.svc.alertState.get(id);
      return { st, label };
    };
    void probe;
    h.svc.evalEventAlerts('crash', h.db.services[0]);
    const stSil = h.svc.alertState.get(alNorm.id);
    assert.ok(!stSil || stSil.lastFire === 0, `静默期事件告警不得写入 lastFire（实际 ${JSON.stringify(stSil)}）`);
    assert.equal(h.hooks.length, 0, '静默期不发 webhook');

    // 解除静默且仅推进 10s（远小于 300s 冷却）→ 必须立即触发
    alNorm.silenceUntil = 0;
    now += 10000;
    h.svc.evalEventAlerts('crash', h.db.services[0]);
    assert.equal(h.hooks.length, 1, `解除静默后首个事件立即发出 webhook（不受静默期虚耗冷却影响，hooks=${h.hooks.length}）`);
    assert.equal(h.svc.alertState.get(alNorm.id).lastFire, now, '真正触发时才写 lastFire');

    // 全局 alertsMutedUntil 同样不耗冷却
    const alG = normalizeAlert({ id: 'al-g', name: 'crash-g', metric: 'crash', event: 'crash', serviceId: '*', cooldownSec: 300, silenceUntil: 0, actions: { notify: true } });
    h.db.settings.alerts = [alG];
    h.db.settings.alertsMutedUntil = now + 100000;
    h.svc.evalEventAlerts('crash', h.db.services[0]);
    const stG = h.svc.alertState.get(alG.id);
    assert.ok(!stG || stG.lastFire === 0, '全局静默期间也不写 lastFire');
    h.db.settings.alertsMutedUntil = 0;
    h.svc.evalEventAlerts('crash', h.db.services[0]);
    assert.equal(h.hooks.length, 2, '全局解除静默后立即触发');
  } finally { Date.now = origNow; }
});
