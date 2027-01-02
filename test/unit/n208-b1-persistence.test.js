/** [N208-B1] 持久化与导入同步基础层回归测试（先 RED 后 GREEN）：
 *  saveDb fail-closed 与防未处理拒绝、applyLoadedData 全键恢复、导入合并重映射、
 *  importData/syncPull 原地回滚与独立 pre-import 快照、retrySyncNow 单飞与后台只重放 push。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createMainBootstrap } = require('../../scripts/main-bootstrap.js');
const { createDataSyncService } = require('../../scripts/data-sync-service.js');
const { writeJsonAtomic } = require('../../scripts/util-lib.js');

const APP_DIR = path.resolve(__dirname, '..', '..');
const ID_LOCAL_SVC = 'aaaaaaaa-1111-4111-8111-111111111111';
const ID_LOCAL_PROF = '11111111-2222-4333-8444-555555555555';
const ID_NEW_PROF = '66666666-2222-4333-8444-555555555555';
const ID_WS_EXIST = '77777777-2222-4333-8444-555555555555';
const ID_WS_NEW = '88888888-2222-4333-8444-555555555555';
const ID_REMOTE_SVC = 'bbbbbbbb-1111-4111-8111-111111111111';
const ID_TERM_OK = '99999999-1111-4111-8111-111111111111';
const ID_TERM_BAD = '22222222-2222-4222-8222-222222222222';
const ID_VALID_RE = /^[0-9a-fA-F-]{8,64}$/;

function mkLogger() {
  const logs = { error: [], warn: [] };
  return { logs, error: (...a) => logs.error.push(a), warn: (...a) => logs.warn.push(a) };
}

function mkBootstrapEnv(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'n208-b1-'));
  const userData = path.join(root, 'userData');
  fs.mkdirSync(userData, { recursive: true });
  const logger = mkLogger();
  let db = null;
  let writeImpl = opts.writeJsonAtomicFn || ((file, text) => writeJsonAtomic(file, text));
  const boot = createMainBootstrap({
    app: { getPath: n => (n === 'userData' ? userData : path.join(root, n)), getLocale: () => 'zh-CN' },
    dialog: { showErrorBox: () => {} },
    __dirname: APP_DIR,
    getDb: () => db,
    setDb: v => { db = v; },
    logger,
    writeJsonAtomicFn: (file, text) => writeImpl(file, text),
  });
  db = boot.defaultDb;
  return {
    root, userData, boot, logger,
    getDb: () => db,
    setWriteImpl: fn => { writeImpl = fn; },
    writeDataFile: obj => fs.writeFileSync(path.join(userData, 'data.json'), JSON.stringify(obj), 'utf8'),
    cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} },
  };
}

function mkSyncDeps(env, extra = {}) {
  const calls = { audit: [], runtime: [], base: 0, sent: [], fetch: [] };
  const state = { openDialogResult: { canceled: true }, fetchImpl: extra.fetchImpl || null };
  const deps = {
    getDb: () => env.getDb(),
    saveDb: extra.saveDb || (imm => env.boot.saveDb(imm)),
    uuid: () => crypto.randomUUID(),
    hasCycle: extra.hasCycle || (() => false),
    t: extra.t || ((k, p) => (p ? `${k}:${JSON.stringify(p)}` : k)),
    auditLog: extra.auditLog || ((...a) => { calls.audit.push(a); env.boot.auditLog(...a); }),
    send: (...a) => { calls.sent.push(a); },
    resolveEnvValue: v => v,
    outboundOk: () => true,
    dialog: { showOpenDialog: async () => state.openDialogResult, showSaveDialog: async () => ({ canceled: true }) },
    getAnyWin: () => null,
    getDownloadsDir: () => env.root,
    userDataDir: env.userData,
    snapshotConfigBase: () => { calls.base++; },
    configPushNow: async () => ({ ok: true }),
    cfgsvcPushNow: async () => ({ ok: true }),
    onSettingsImported: (prev, next) => { calls.runtime.push({ prev, next }); },
    fetchFn: async (url, opts = {}) => {
      calls.fetch.push({ url, method: (opts && opts.method) || 'GET', opts });
      if (state.fetchImpl) return state.fetchImpl(url, opts || {});
      return { ok: true, status: 200, json: async () => ({ services: [], terminals: [] }) };
    },
  };
  if (extra.setIntervalFn) deps.setIntervalFn = extra.setIntervalFn;
  if (extra.clearIntervalFn) deps.clearIntervalFn = extra.clearIntervalFn;
  const svc = createDataSyncService(Object.assign(deps, extra.deps || {}));
  return { svc, calls, state };
}

test('N208-B1-1 saveDb(true) 写失败 reject 可捕获、裸调不触发 unhandledRejection，且日志记录错误', async () => {
  const env = mkBootstrapEnv({ writeJsonAtomicFn: () => Promise.reject(new Error('disk full N208')) });
  try {
    await assert.rejects(env.boot.saveDb(true), /disk full N208/, 'immediate 保存失败必须 reject 供调用方 fail-closed 捕获');

    const unhandled = [];
    const onUnhandled = reason => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      env.boot.saveDb(true);   /* 模拟 config-service 裸调不接管返回值 */
      await new Promise(r => setTimeout(r, 60));
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
    assert.equal(unhandled.length, 0, '裸调 saveDb(true) 不得产生未处理拒绝');
    assert.ok(env.logger.logs.error.some(a => String(a[0]).includes('[LSM] 保存失败')), '写失败仍须记录错误日志');
  } finally { env.cleanup(); }
});

test('N208-B1-2 applyLoadedData/initStorage 恢复 credEvents/fedLeaseStats 并过滤归一 terminals；writeDbToDir 写目标目录', async () => {
  const env = mkBootstrapEnv();
  try {
    env.writeDataFile({
      version: 9,
      services: [],
      settings: {},
      credEvents: [
        { ts: 3, factor: 'lan', ok: true },
        { ts: 2, factor: 'fed', ok: false },
        { ts: 1, factor: 'lan', ok: true },
        'not-an-object',
        null,
      ],
      fedLeaseStats: { conflicts: 4, firstAt: 123456, lastAt: 123999, byDomain: { d1: 2 } },
      terminals: [
        { id: ID_TERM_OK, name: 'GoodTerm', path: 'C:/Tools/pwsh.exe', type: 'pwsh', isDefault: true },
        { id: ID_TERM_BAD, name: 'NoPath', path: '' },
        { id: '../escape-bad', name: '', path: 'C:/Tools/cmd.exe', type: 'cmd' },
      ],
    });
    await env.boot.initStorage();
    const db = env.getDb();
    assert.equal(Array.isArray(db.credEvents), true, 'credEvents 须恢复为数组');
    assert.equal(db.credEvents.length, 3, 'credEvents 保留 3 条有效普通对象并过滤非对象');
    assert.equal(db.fedLeaseStats && db.fedLeaseStats.firstAt, 123456, 'fedLeaseStats.firstAt 不得丢失或重置');
    assert.equal(db.fedLeaseStats.conflicts, 4);
    assert.equal(db.fedLeaseStats.byDomain.d1, 2);

    assert.equal(db.terminals.length, 2, 'path 为空的终端必须剔除，合法终端保留');
    const ids = db.terminals.map(t => t.id);
    assert.ok(ids.every(id => ID_VALID_RE.test(id)), '所有保留/重生成终端 id 必须合法');
    assert.equal(new Set(ids).size, ids.length, '终端 id 不得重复');
    const good = db.terminals.find(t => t.path === 'C:/Tools/pwsh.exe');
    assert.equal(good.id, ID_TERM_OK);
    assert.equal(good.type, 'pwsh');
    assert.equal(good.isDefault, true);
    const regenerated = db.terminals.find(t => t.path === 'C:/Tools/cmd.exe');
    assert.notEqual(regenerated.id, '../escape-bad');
    assert.equal(regenerated.name, 'cmd.exe');

    /* writeDbToDir：写入目标目录 data.json、失败须 reject、不写源目录 .bak */
    assert.equal(typeof env.boot.writeDbToDir, 'function', '须导出 writeDbToDir(targetDir)');
    const targetDir = path.join(env.root, 'target-dir');
    fs.mkdirSync(targetDir, { recursive: true });
    await env.boot.writeDbToDir(targetDir);
    const written = JSON.parse(fs.readFileSync(path.join(targetDir, 'data.json'), 'utf8'));
    assert.equal(written.credEvents.length, 3);
    assert.equal(written.fedLeaseStats.firstAt, 123456);
    env.setWriteImpl(() => Promise.reject(new Error('target dir readonly')));
    await assert.rejects(env.boot.writeDbToDir(path.join(env.root, 'bad-target')), /target dir readonly/);
  } finally { env.cleanup(); }
});

test('N208-B1-3 applyImportedData 同步合并同 id profile/workspaces/templates 与 serviceIds/dependsOn 重映射，返回键不变', () => {
  const env = mkBootstrapEnv();
  try {
    const db = env.getDb();
    db.services = [{ id: ID_LOCAL_SVC, name: 'OldSvc', path: '/old', dependsOn: [], commands: [] }];
    db.profiles = [{ id: ID_LOCAL_PROF, name: 'OldProf', serviceIds: [ID_LOCAL_SVC] }];
    db.workspaces = [{ id: ID_WS_EXIST, name: 'OldWs', query: 'q1', tagFilter: '', statusFilter: 'all', layout: 'grid' }];
    db.templates = [{ id: 'tpl-a', name: 'TplA', cmds: ['a'] }, { name: 'SharedTpl', tag: 'local' }];
    db.terminals = [];
    db.settings = { theme: 'dark' };
    db.audit = [{ ts: 1, action: 'local.keep' }];

    const sync = mkSyncDeps(env);
    try {
      const r = sync.svc.applyImportedData({
        services: [
          { id: ID_LOCAL_SVC, name: 'NewSvc', path: '/updated', dependsOn: ['remote-invalid-id-svc', 'dangling-remote-svc'] },
          { id: 'remote-invalid-id-svc', name: 'RegenSvc', path: '/regen' },
        ],
        terminals: [],
        profiles: [
          { id: ID_LOCAL_PROF, name: 'UpdatedProf', serviceIds: ['remote-invalid-id-svc', 'dangling-remote-svc', ID_LOCAL_SVC] },
          { id: ID_NEW_PROF, name: 'AddedProf', serviceIds: ['remote-invalid-id-svc'] },
        ],
        workspaces: [
          { id: ID_WS_EXIST, name: 'UpdatedWs', query: 'q2' },
          { id: ID_WS_NEW, name: 'AddedWs' },
        ],
        templates: [
          { id: 'tpl-a', name: 'TplA-Renamed', cmds: ['b'] },
          { name: 'SharedTpl', tag: 'remote', extra: 1 },
          { id: 'tpl-c', name: 'TplC' },
          { name: '' },
        ],
        settings: { theme: 'dark' },
        audit: [{ ts: 2, action: 'remote.audit' }],
      });
      assert.equal(typeof r.then, 'undefined', 'applyImportedData 必须保持同步返回');
      assert.deepEqual(r, { ok: true, added: 1, updated: 1, terminals: 0 });

      const regenSvc = db.services.find(s => s.name === 'RegenSvc');
      assert.ok(regenSvc && ID_VALID_RE.test(regenSvc.id), '非法导入服务 id 必须重生成合法 id');
      assert.notEqual(regenSvc.id, 'remote-invalid-id-svc');
      const updSvc = db.services.find(s => s.id === ID_LOCAL_SVC);
      assert.equal(updSvc.name, 'NewSvc');
      assert.deepEqual(updSvc.dependsOn, [regenSvc.id], 'dependsOn 须重映射到新 id 并剔除悬空引用');

      assert.equal(db.profiles.length, 2, '同 id profile 更新不重复 push');
      const pExist = db.profiles.find(p => p.id === ID_LOCAL_PROF);
      assert.equal(pExist.name, 'UpdatedProf');
      assert.deepEqual(pExist.serviceIds, [regenSvc.id, ID_LOCAL_SVC], 'profile.serviceIds 重映射到新服务 id 且不含悬空旧 id');
      const pNew = db.profiles.find(p => p.id === ID_NEW_PROF);
      assert.deepEqual(pNew.serviceIds, [regenSvc.id]);

      assert.equal(db.workspaces.length, 2);
      assert.equal(db.workspaces.find(w => w.id === ID_WS_EXIST).name, 'UpdatedWs');
      assert.equal(db.workspaces.find(w => w.id === ID_WS_EXIST).query, 'q2');
      assert.ok(db.workspaces.some(w => w.id === ID_WS_NEW && w.name === 'AddedWs'));

      assert.equal(db.templates.filter(x => x.name === 'TplA-Renamed').length, 1);
      assert.equal(db.templates.some(x => x.name === 'TplA'), false, '同 id 模板须更新');
      assert.equal(db.templates.filter(x => x.name === 'SharedTpl').length, 1, '同名模板按 name 合并不重复插入');
      assert.equal(db.templates.find(x => x.name === 'SharedTpl').tag, 'remote');
      assert.equal(db.templates.some(x => x.id === 'tpl-c'), true);

      assert.ok(db.audit.some(e => e.action === 'local.keep'), '本机原有 audit 保留');
      assert.equal(db.audit.some(e => e.action === 'remote.audit'), false, '导入不得用远端 audit 覆盖本机 audit');
    } finally { sync.svc.stopAutoRetry(); }
  } finally { env.cleanup(); }
});

test('N208-B1-4 importData 落盘失败原地回滚并保留独立 pre-import；成功后 220ms 防抖不覆盖 pre-import', async () => {
  let failWrite = false;
  const env = mkBootstrapEnv({
    writeJsonAtomicFn: (file, text) => (failWrite ? Promise.reject(new Error('disk full on import')) : writeJsonAtomic(file, text)),
  });
  try {
    env.writeDataFile({
      version: 9,
      services: [{ id: ID_LOCAL_SVC, name: 'LocalSvc', path: '/local', commands: [] }],
      terminals: [],
      settings: { theme: 'dark', language: 'zh-CN', openAtLogin: false },
      profiles: [],
    });
    await env.boot.initStorage();
    const initialDisk = JSON.parse(fs.readFileSync(path.join(env.userData, 'data.json'), 'utf8'));
    const beforeServices = JSON.parse(JSON.stringify(env.getDb().services));
    const beforeSettings = JSON.parse(JSON.stringify(env.getDb().settings));
    const dbRef = env.getDb();

    const failFile = path.join(env.root, 'import-fail.json');
    fs.writeFileSync(failFile, JSON.stringify({
      services: [{ id: ID_REMOTE_SVC, name: 'FailSvc', path: '/fail' }],
      terminals: [],
      settings: { theme: 'light' },
    }));
    const sync = mkSyncDeps(env);
    try {
      sync.state.openDialogResult = { canceled: false, filePaths: [failFile] };
      failWrite = true;
      const rf = await sync.svc.importData();
      assert.equal(rf.ok, false, '写盘失败时 importData 必须返回 ok:false');
      assert.equal(typeof rf.error, 'string');
      assert.equal(env.getDb(), dbRef, '回滚不得替换 db 根引用');
      assert.deepEqual(env.getDb().services, beforeServices, '写盘失败后内存 services 必须原地回滚');
      assert.deepEqual(env.getDb().settings, beforeSettings, '写盘失败后内存 settings 必须原地回滚');

      const preImportNames = () => fs.readdirSync(env.userData).filter(f => f.startsWith('data.json.pre-import-'));
      assert.ok(preImportNames().length >= 1, '导入前必须生成独立 data.json.pre-import-* 文件');

      failWrite = false;
      const okFile = path.join(env.root, 'import-ok.json');
      fs.writeFileSync(okFile, JSON.stringify({
        services: [{ id: ID_REMOTE_SVC, name: 'ImportedOkSvc', path: '/ok' }],
        terminals: [],
        settings: { theme: 'light' },
      }));
      sync.state.openDialogResult = { canceled: false, filePaths: [okFile] };
      const rok = await sync.svc.importData();
      assert.equal(rok.ok, true, '正常导入必须成功: ' + JSON.stringify(rok));

      await new Promise(r => setTimeout(r, 230));   /* 让 auditLog 150ms 防抖写真实执行 */
      const namesAfter = preImportNames();
      assert.ok(namesAfter.length >= 1);
      for (const name of namesAfter) {
        const snap = JSON.parse(fs.readFileSync(path.join(env.userData, name), 'utf8'));
        assert.deepEqual(snap.services, initialDisk.services, 'pre-import 快照 services 在防抖写后仍须是导入前数据');
        assert.deepEqual(snap.settings, initialDisk.settings, 'pre-import 快照 settings 在防抖写后仍须是导入前数据');
      }
      const diskAfter = JSON.parse(fs.readFileSync(path.join(env.userData, 'data.json'), 'utf8'));
      assert.ok(diskAfter.services.some(s => s.name === 'ImportedOkSvc'), '磁盘 data.json 必须包含导入后的新服务');
      assert.equal(diskAfter.settings.theme, 'light');
    } finally { sync.svc.stopAutoRetry(); }
  } finally { env.cleanup(); }
});

test('N208-B1-5 syncPull 保留本机机器键且不因机器键差异触发 onSettingsImported；写盘失败回滚', async () => {
  const env = mkBootstrapEnv();
  let failPullSave = false;
  try {
    const db = env.getDb();
    db.services = [];
    db.terminals = [];
    db.profiles = [];
    db.settings = {
      theme: 'dark', language: 'zh-CN', openAtLogin: false,
      sync: { url: 'https://dav.example.test', username: '', password: '' },
      lan: { enabled: false, port: 9928, token: 'LOCAL-LAN' },
      api: { enabled: false, port: 9929, token: 'LOCAL-API' },
      metrics: { enabled: false, port: 9927 },
      crash: { endpoint: 'http://127.0.0.1:1234/c', enabled: true },
    };
    const sync = mkSyncDeps(env, {
      saveDb: imm => (failPullSave ? Promise.reject(new Error('pull save failed')) : env.boot.saveDb(imm)),
    });
    try {
      const remote = {
        services: [{ id: ID_REMOTE_SVC, name: 'RemoteSvc', path: '/remote', commands: [] }],
        terminals: [],
        settings: {
          theme: 'dark',
          lan: { enabled: true, port: 19999 },
          api: { enabled: true, port: 19998 },
          metrics: { enabled: true, port: 19997 },
          openAtLogin: true,
        },
      };
      sync.state.fetchImpl = async () => ({ ok: true, status: 200, json: async () => remote });
      const r1 = await sync.svc.syncPull();
      assert.equal(r1.ok, true, 'syncPull 成功: ' + JSON.stringify(r1));
      assert.equal(db.settings.openAtLogin, false);
      assert.deepEqual(db.settings.lan, { enabled: false, port: 9928, token: 'LOCAL-LAN' });
      assert.deepEqual(db.settings.api, { enabled: false, port: 9929, token: 'LOCAL-API' });
      assert.deepEqual(db.settings.metrics, { enabled: false, port: 9927 });
      assert.deepEqual(db.settings.crash, { endpoint: 'http://127.0.0.1:1234/c', enabled: true });
      assert.equal(sync.calls.runtime.length, 0, '仅机器键差异不得触发 onSettingsImported 热重挂本机监听');
      assert.ok(db.services.some(s => s.id === ID_REMOTE_SVC));

      /* 写盘失败回滚 */
      const beforeFailServices = JSON.parse(JSON.stringify(db.services));
      const beforeFailSettings = JSON.parse(JSON.stringify(db.settings));
      sync.state.fetchImpl = async () => ({
        ok: true, status: 200,
        json: async () => ({ services: [{ id: 'cccccccc-1111-4111-8111-111111111111', name: 'ShouldRollback', path: '/rb' }], terminals: [], settings: { theme: 'light' } }),
      });
      failPullSave = true;
      const r2 = await sync.svc.syncPull();
      assert.equal(r2.ok, false, 'syncPull 写盘失败须返回 ok:false');
      assert.deepEqual(db.services, beforeFailServices, 'syncPull 写盘失败后 services 原地回滚');
      assert.deepEqual(db.settings, beforeFailSettings, 'syncPull 写盘失败后 settings 原地回滚');
      await new Promise(r => setTimeout(r, 200));
    } finally { sync.svc.stopAutoRetry(); }
  } finally { env.cleanup(); }
});

test('N208-B1-6 retrySyncNow 并发单飞守卫：进行中第二次调用直接 skipped 且不重复发请求', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'n208-b1-retry-'));
  let release = null;
  const gate = new Promise(r => { release = r; });
  let fetchCount = 0;
  const db = {
    services: [], terminals: [], profiles: [],
    settings: { sync: { url: 'https://dav.example.test' } },
    syncQueue: [{ target: 'webdav', dir: 'push', error: 'http 502' }],
  };
  const svc = createDataSyncService({
    getDb: () => db,
    saveDb: () => Promise.resolve(),
    uuid: () => crypto.randomUUID(),
    hasCycle: () => false,
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    auditLog: () => {},
    send: () => {},
    resolveEnvValue: v => v,
    outboundOk: () => true,
    dialog: {},
    getAnyWin: () => null,
    getDownloadsDir: () => root,
    snapshotConfigBase: () => {},
    configPushNow: async () => ({ ok: true }),
    cfgsvcPushNow: async () => ({ ok: true }),
    fetchFn: async () => {
      fetchCount++;
      await gate;
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  try {
    const p1 = svc.retrySyncNow();
    let p2 = Promise.resolve(null);
    try {
      await new Promise(r => setTimeout(r, 10));
      assert.equal(fetchCount, 1);
      p2 = svc.retrySyncNow();
      const r2 = await Promise.race([p2, new Promise(r => setTimeout(() => r({ timeout: true }), 30))]);
      assert.deepEqual(r2, { ok: true, skipped: 'inflight' });
      assert.equal(fetchCount, 1, '并发第二次 retrySyncNow 不得重复发起网络请求');
    } finally {
      release();
    }
    const [r1] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(fetchCount, 1);
    assert.equal(db.syncQueue.length, 0, '成功后队列项正常出队');
  } finally {
    svc.stopAutoRetry();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('N208-B1-7 5 分钟自动重试只重放 push 不发 GET 且不删 pull 队列项；手动 retrySyncNow 仍重放 pull(GET)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'n208-b1-autoretry-'));
  let intervalCb = null;
  let intervalMs = 0;
  const fetchMethods = [];
  const db = {
    services: [], terminals: [], profiles: [],
    settings: { sync: { url: 'https://dav.example.test' } },
    syncQueue: [
      { target: 'webdav', dir: 'pull', error: 'pull down' },
      { target: 'webdav', dir: 'push', error: 'push down' },
    ],
  };
  const svc = createDataSyncService({
    getDb: () => db,
    saveDb: () => {},
    uuid: () => crypto.randomUUID(),
    hasCycle: () => false,
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    auditLog: () => {},
    send: () => {},
    resolveEnvValue: v => v,
    outboundOk: () => true,
    dialog: {},
    getAnyWin: () => null,
    getDownloadsDir: () => root,
    snapshotConfigBase: () => {},
    configPushNow: async () => ({ ok: true }),
    cfgsvcPushNow: async () => ({ ok: true }),
    setIntervalFn: (fn, ms) => { intervalCb = fn; intervalMs = ms; return { unref: () => {} }; },
    clearIntervalFn: () => {},
    fetchFn: async (url, opts = {}) => {
      fetchMethods.push(opts.method || 'GET');
      return { ok: true, status: 200, json: async () => ({ services: [], terminals: [] }) };
    },
  });
  try {
    assert.equal(intervalMs, 5 * 60 * 1000);
    assert.equal(typeof intervalCb, 'function');
    intervalCb();
    await new Promise(r => setTimeout(r, 40));
    assert.deepEqual(fetchMethods, ['PUT'], '后台自动重试只发 push PUT，绝不发 pull GET');
    assert.ok(db.syncQueue.some(q => q.dir === 'pull'), '跳过的 pull 队列项不得被误删');
    assert.equal(db.syncQueue.some(q => q.dir === 'push'), false, '成功的 push 队列项应出队');

    const rManual = await svc.retrySyncNow();
    assert.equal(rManual.ok, true);
    assert.ok(fetchMethods.includes('GET'), '手动 retrySyncNow 仍对 pull 项发起 GET（SOL-008 兼容）');
    assert.equal(db.syncQueue.length, 0);
  } finally {
    svc.stopAutoRetry();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
