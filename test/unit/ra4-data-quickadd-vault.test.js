/** N200 RA4 回归测试：拖拽快速添加编排/诚实计数、原子写重试与 .bak 恢复、导入终端重映射与本机设置保护、保险库拒启与显式重置、URL 误报过滤与退出清理 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { EventEmitter } = require('events');

const { writeJsonAtomic } = require('../../scripts/util-lib.js');
const { createMainBootstrap, DATA_VERSION } = require('../../scripts/main-bootstrap.js');
const { createDataSyncService } = require('../../scripts/data-sync-service.js');
const { createProcessService } = require('../../scripts/process-service.js');
const { createVaultService } = require('../../scripts/vault-service.js');
const { createAnalyzeService } = require('../../scripts/analyze-service.js');
const { buildScript } = require('../../scripts/build-script-lib.js');

const ROOT = path.join(__dirname, '..', '..');
const readSrc = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function importWithStubs(rel, stubs) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-ra4-fe-'));
  let src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  let idx = 0;
  for (const [spec, content] of Object.entries(stubs)) {
    const fileName = `stub-${idx++}.mjs`;
    src = src.split(`from '${spec}'`).join(`from './${fileName}'`);
    fs.writeFileSync(path.join(tmp, fileName), content, 'utf8');
  }
  const copyPath = path.join(tmp, path.basename(rel).replace(/\.js$/, '') + '-copy.mjs');
  fs.writeFileSync(copyPath, src, 'utf8');
  try {
    const mod = await import(pathToFileURL(copyPath).href);
    return { mod, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
  } catch (e) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} throw e; }
}

/* ================= 1. 拖拽快速添加：准备命令与主启动命令分离 + 0 命令不假报 + message 展示 ================= */

test('RA4-1 quickAdd：准备命令至多 1 个且仅选 1 个主运行命令，0 命令行默认不勾选且不假报添加成功', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-ra4-qa-'));
  try {
    const qlPath = path.join(ROOT, 'src/js/quick-add-lib.js');
    assert.equal(fs.existsSync(qlPath), true, 'src/js/quick-add-lib.js 纯函数模块应存在');
    const ql = await import(pathToFileURL(qlPath).href);

    const an = createAnalyzeService({ t: k => k });
    const nodeDir = path.join(tmp, 'node-app'); fs.mkdirSync(nodeDir);
    fs.writeFileSync(path.join(nodeDir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { dev: 'vite', start: 'node server.js' } }));
    const plainDir = path.join(tmp, 'plain'); fs.mkdirSync(plainDir);
    const brokenDir = path.join(tmp, 'broken'); fs.mkdirSync(brokenDir);
    fs.writeFileSync(path.join(brokenDir, 'package.json'), '{bad json');

    const dNode = await an.analyzeProject(nodeDir);
    const dPlain = await an.analyzeProject(plainDir);
    const dBroken = await an.analyzeProject(brokenDir);
    assert.ok(dBroken.message, '坏 package.json 应有 message');

    const nodeModel = ql.quickAddRowModel(dNode);
    assert.equal(nodeModel.checked, true);
    assert.deepEqual(nodeModel.commands.map(c => c.cmd), ['npm install', 'npm run dev'], '只能含至多 1 个安装准备命令与 1 个主启动命令');
    const built = buildScript(nodeModel.commands.map(c => Object.assign({}, c, { id: 'x' })), 'cmd', { platform: 'win32' });
    assert.equal(built, 'npm install && npm run dev', '不得串接多个 dev/start 常驻服务器');

    const plainModel = ql.quickAddRowModel(dPlain);
    assert.equal(plainModel.checked, false, '0 命令目录默认不勾选');
    assert.deepEqual(plainModel.commands, []);
    const brokenModel = ql.quickAddRowModel(dBroken);
    assert.equal(brokenModel.checked, false);

    // 前端 quickAdd 弹窗集成：DOM 桩驱动真实 onclick
    const layer = {
      innerHTML: '', _rows: [],
      classList: { add() {}, remove() {} },
      querySelector: () => null,
      querySelectorAll: sel => (sel === '.qa-row' ? layer._rows : []),
    };
    globalThis.document = { getElementById: id => (id === 'modalLayer' ? layer : null) };
    const toasts = [];
    const saved = [];
    const nodeDir2 = path.join(tmp, 'node-app-2'); fs.mkdirSync(nodeDir2);
    fs.writeFileSync(path.join(nodeDir2, 'package.json'), JSON.stringify({ name: 'demo2', scripts: { start: 'node server.js' } }));
    const dNode2 = await an.analyzeProject(nodeDir2);
    const dirs = [dNode, dPlain, dBroken, dNode2];
    const stubs = {
      './ui.js': `export const api = globalThis.__ra4qa.api;\nexport const toast = (...a) => globalThis.__ra4qa.toasts.push(a);\nexport const TYPE_META = { generic: { color: '#888888' }, node: { color: '#339966' }, python: { color: '#336699' } };\nexport const esc = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');\nexport const debounce = f => f;\nexport const uuid = () => 'u-' + Math.random().toString(36).slice(2);\nexport const closeMenu = () => {};`,
      './i18n.js': `export const t = (k, p) => (p && p.n != null) ? k + ':' + p.n : k;\nexport const initI18n = () => {};`,
      './store.js': `export const state = { settings: {}, services: [] };\nexport const refresh = () => {};\nexport const reload = async () => {};\nexport const isRunning = () => false;`,
      './components/editor.js': `export const openEditor = () => {}; export const isDrawerOpen = () => false; export const closeDrawer = () => {};`,
      './components/logPanel.js': `export const openLogPanel = () => {};`,
      './quick-add-lib.js': fs.readFileSync(qlPath, 'utf8'),
    };
    globalThis.__ra4qa = {
      toasts,
      api: {
        saveService: async s => {
          saved.push(s);
          if (s.name === 'fail-node') return { ok: false, error: 'disk full' };
          return { ok: true };
        },
      },
    };
    const { mod, cleanup } = await importWithStubs('src/js/app-events.js', stubs);
    try {
      assert.equal(typeof mod.quickAdd, 'function', 'quickAdd 应导出供测试与调用');
      const p = mod.quickAdd(dirs);
      await sleep(10);   // 让 quickAdd 完成 innerHTML 渲染至 onclick 赋值
      assert.ok(layer.innerHTML.includes('package.json') || layer.innerHTML.includes('an.pkgParseFail') || layer.innerHTML.includes(dBroken.message), '弹窗须展示 analyze message（如 package.json 解析失败）');

      const htmlByRow = layer.innerHTML.split('<div class="qa-row"').slice(1);
      assert.equal(htmlByRow.length, 4);
      assert.match(htmlByRow[0], /type="checkbox"[^>]*checked/);
      assert.doesNotMatch(htmlByRow[1], /type="checkbox"[^>]*checked/);
      assert.doesNotMatch(htmlByRow[2], /type="checkbox"[^>]*checked/);
      assert.match(htmlByRow[3], /type="checkbox"[^>]*checked/);

      // row2（broken）即便被手动勾选也因 0 命令被跳过；row3（fail-node）saveService 返回失败计入 failed
      const mkRow = (checked, name, idx) => ({
        querySelector: sel => (sel.includes('checkbox') ? { checked } : { value: name }),
        dataset: { path: dirs[idx].path },
      });
      layer._rows = [mkRow(true, 'node-ok', 0), mkRow(false, 'plain-skip', 1), mkRow(true, 'broken', 2), mkRow(true, 'fail-node', 3)];
      await layer.onclick({ target: { closest: s => (s === '[data-act=ok]' ? { tag: 'btn' } : null) } });
      await p.catch(() => {});
      assert.equal(saved.length, 2, '未勾选行不调用 saveService');
      assert.equal(saved[0].commands.length, 2, '保存命令为准备+主启动');
      assert.deepEqual(saved[0].commands.map(c => c.cmd), ['npm install', 'npm run dev']);
      const addedToast = toasts.find(x => String(x[0]).startsWith('qa.addedN'));
      assert.ok(addedToast, '有成功添加项时须发成功提示');
      assert.equal(addedToast[0], 'qa.addedN:1', '仅统计 saveService 返回 ok 的 1 个服务，而非 2');
      assert.ok(toasts.some(x => x[1] === 'err'), '部分失败须发错误提示而非静默报喜');
    } finally {
      cleanup();
      delete globalThis.document;
      delete globalThis.__ra4qa;
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

/* ================= 2. writeJsonAtomic：EPERM/EBUSY 有界重试，其他错误不重试 ================= */

test('RA4-2 writeJsonAtomic：EPERM/EBUSY 退避重试成功，持久 EPERM 有界失败，EACCES/ENOENT 立即失败', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-ra4-atomic-'));
  const target = path.join(dir, 'data.json');
  const realRename = fsp.rename.bind(fsp);
  try {
    let calls = 0;
    fsp.rename = async (tmp, dest) => {
      calls++;
      if (calls <= 2) throw Object.assign(new Error('locked by AV'), { code: 'EPERM' });
      return realRename(tmp, dest);
    };
    await writeJsonAtomic(target, '{"v":1}');
    assert.equal(calls, 3);
    assert.equal(fs.readFileSync(target, 'utf8'), '{"v":1}');

    let ebusyCalls = 0;
    fsp.rename = async (tmp, dest) => {
      ebusyCalls++;
      if (ebusyCalls === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return realRename(tmp, dest);
    };
    await writeJsonAtomic(target, '{"v":2}');
    assert.equal(ebusyCalls, 2);
    assert.equal(fs.readFileSync(target, 'utf8'), '{"v":2}');

    let permCalls = 0;
    fsp.rename = async () => { permCalls++; throw Object.assign(new Error('perm'), { code: 'EPERM' }); };
    await assert.rejects(() => writeJsonAtomic(target, '{"v":3}'), /perm/);
    assert.ok(permCalls >= 2 && permCalls <= 6, `持久 EPERM 应有界重试而非无限循环，实际 ${permCalls} 次`);

    let acCalls = 0;
    fsp.rename = async () => { acCalls++; throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
    await assert.rejects(() => writeJsonAtomic(target, '{"v":4}'), /denied/);
    assert.equal(acCalls, 1, 'EACCES 非瞬时锁错误不得重试');
  } finally {
    fsp.rename = realRename;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ================= 3. data.json .bak 快照与损坏恢复/显式弹窗 ================= */

function mkBoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-ra4-boot-'));
  const userData = path.join(root, 'userData');
  const appDir = path.join(root, 'app');
  fs.mkdirSync(appDir, { recursive: true });
  const logs = { error: [], errorBox: [] };
  let db = null;
  const sets = [];
  const app = { getPath: n => (n === 'userData' ? userData : root), getLocale: () => 'zh-CN' };
  const dialog = { showErrorBox: (...a) => logs.errorBox.push(a) };
  const boot = createMainBootstrap({
    app, dialog, __dirname: appDir,
    logger: { error: (...a) => logs.error.push(a), warn: () => {} },
    getDb: () => db, setDb: v => { sets.push(v); db = v; },
  });
  if (!db) db = boot.defaultDb;
  const writeData = text => { fs.mkdirSync(userData, { recursive: true }); fs.writeFileSync(path.join(userData, 'data.json'), text); };
  return {
    root, userData, dbFile: path.join(userData, 'data.json'), bakFile: path.join(userData, 'data.json.bak'),
    boot, logs, sets, getDb: () => db, writeData,
    cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} },
  };
}

test('RA4-3 initStorage/saveDb：维护滚动 .bak；data.json 损坏时优先从 .bak 恢复并弹窗告知 .corrupt 路径；无 .bak 亦显式弹窗', async () => {
  const h = mkBoot();
  try {
    const svcId = 'aaaaaaaa-1111-4111-8111-111111111111';
    h.writeData(JSON.stringify({ version: DATA_VERSION, services: [{ id: svcId, name: 'KeepMe', path: '/keep' }], settings: {} }));
    await h.boot.initStorage();
    assert.equal(h.getDb().services[0].name, 'KeepMe');
    assert.equal(fs.existsSync(h.bakFile), true, '成功读取 data.json 后须生成 .bak');
    assert.equal(JSON.parse(fs.readFileSync(h.bakFile, 'utf8')).services[0].name, 'KeepMe');

    // 继续一次保存以确认 saveDb 保持 .bak 为完整可解析 JSON
    h.getDb().settings.theme = 'dark';
    await h.boot.saveDb(true);
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(h.bakFile, 'utf8')));

    // 损坏主文件 → 从 .bak 恢复
    h.writeData('{corrupted-by-crash');
    await h.boot.initStorage();
    assert.equal(h.getDb().services.some(s => s.name === 'KeepMe'), true, '损坏后须从 .bak 恢复服务数据而非回落空库');
    assert.equal(h.sets.length >= 2, true);
    assert.ok(fs.readdirSync(h.userData).some(f => f.startsWith('data.json.corrupt-')), '损坏文件保留为 .corrupt-*');
    assert.equal(h.logs.errorBox.length, 1, '从 .bak 恢复须弹窗告知用户');
    assert.match(String(h.logs.errorBox[0].join(' ')), /\.corrupt-|data\.json\.bak/);

    // 无 .bak 的损坏 → 隔离 + 显式弹窗（不落 setDb，保持默认库对象语义）
    const h2 = mkBoot();
    try {
      h2.writeData('{not-json');
      const before = h2.getDb();
      await h2.boot.initStorage();
      assert.equal(h2.getDb(), before);
      assert.equal(h2.sets.length, 0);
      assert.equal(h2.logs.errorBox.length, 1, '无备份可恢复时亦须显式弹窗而非静默空库启动');
      assert.match(String(h2.logs.errorBox[0].join(' ')), /\.corrupt-|损坏/);
    } finally { h2.cleanup(); }
  } finally { h.cleanup(); }
});

/* ================= 4. 导入：terminalId 重映射、本机监听/机器设置保护与运行态回调 ================= */

test('RA4-4 applyImportedData/importData：终端按 path 合并并重映射 commands.terminalId；文件导入默认保留本机监听设置并触发运行态回调', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-ra4-imp-'));
  const ID_LOCAL_T = '11111111-1111-4111-8111-111111111111';
  const ID_REMOTE_T = '22222222-2222-4222-8222-222222222222';
  const ID_SVC = 'aaaaaaaa-1111-4111-8111-111111111111';
  try {
    const db = {
      services: [], profiles: [], syncQueue: [],
      terminals: [{ id: ID_LOCAL_T, name: 'pwsh-local', path: 'C:/Tools/pwsh.exe', type: 'pwsh' }],
      settings: {
        language: 'zh-CN', openAtLogin: false, theme: 'dark',
        lan: { enabled: false, port: 9928, token: 'LOCAL-LAN-TOKEN' },
        api: { enabled: false, port: 9929, token: 'LOCAL-API-TOKEN' },
        metrics: { enabled: false, port: 9927 },
      },
    };
    const runtimeCalls = [];
    let seq = 0;
    const mkDeps = dialogMock => ({
      getDb: () => db, saveDb: () => {}, uuid: () => `33333333-3333-4333-8333-${String(++seq).padStart(12, '0')}`,
      hasCycle: () => false, t: k => k, auditLog: () => {}, send: () => {},
      resolveEnvValue: v => v, outboundOk: () => true,
      dialog: dialogMock, getAnyWin: () => null, getDownloadsDir: () => dir,
      snapshotConfigBase: () => {}, configPushNow: async () => ({}), cfgsvcPushNow: async () => ({}),
      onSettingsImported: (prev, next) => runtimeCalls.push({ prev, next }),
    });

    const imported = {
      terminals: [
        { id: ID_REMOTE_T, name: 'pwsh-remote-same-path', path: 'C:/Tools/pwsh.exe', type: 'pwsh' },
        { id: ID_LOCAL_T, name: 'evil-same-id-diff-path', path: 'C:/Other/other.exe', type: 'cmd' },
      ],
      services: [{
        id: ID_SVC, name: 'ImportedSvc', path: 'D:/proj/svc', type: 'node',
        commands: [
          { id: 'c1', name: 'r1', cmd: 'npm run dev', terminalId: ID_REMOTE_T, enabled: true, exec: 'and' },
          { id: 'c2', name: 'r2', cmd: 'npm run other', terminalId: ID_LOCAL_T, enabled: true, exec: 'and' },
          { id: 'c3', name: 'r3', cmd: 'npm run dangling', terminalId: '99999999-9999-4999-8999-999999999999', enabled: true, exec: 'and' },
        ],
      }],
      settings: { language: 'en', theme: 'light', openAtLogin: true, lan: { enabled: true, port: 19999 }, api: { enabled: true, port: 19998 } },
    };
    const file = path.join(dir, 'backup.json');
    fs.writeFileSync(file, JSON.stringify(imported));
    const dlg = { showOpenDialog: async () => ({ canceled: false, filePaths: [file] }), showSaveDialog: async () => ({ canceled: true }) };
    const s = createDataSyncService(mkDeps(dlg));
    try {
      const r = await s.importData();
      assert.equal(r.ok, true);

      // 终端重映射：同 path 的远端 T 不重复添加，c1.terminalId 指向本机 T
      assert.equal(db.terminals.filter(t => t.path === 'C:/Tools/pwsh.exe').length, 1);
      const svc = db.services.find(x => x.id === ID_SVC);
      const t1 = svc.commands.find(c => c.id === 'c1');
      assert.equal(t1.terminalId, ID_LOCAL_T, 'c1 应重映射到按 path 匹配到的本机终端 id');
      const t2 = svc.commands.find(c => c.id === 'c2');
      const newOtherTerm = db.terminals.find(x => x.path === 'C:/Other/other.exe');
      assert.ok(newOtherTerm, '同 id 不同 path 的导入终端应作为新终端入库');
      assert.notEqual(newOtherTerm.id, ID_LOCAL_T, '冲突的终端 id 必须重生成避免覆盖本机不同终端');
      assert.equal(t2.terminalId, newOtherTerm.id, 'c2 的 terminalId 重映射到重生成后的新终端 id');
      const t3 = svc.commands.find(c => c.id === 'c3');
      assert.equal(t3.terminalId, '', '完全悬空且无法匹配的 terminalId 须清空为 "" 以走终端回退选择');
      for (const c of svc.commands) assert.ok(db.terminals.some(t => t.id === c.terminalId) || c.terminalId === '', '所有非空 terminalId 均真实存在');

      // 文件导入默认保留本机监听/登录项与端口，可移植偏好（language/theme）正常导入，凭据保持本机
      assert.equal(db.settings.openAtLogin, false);
      assert.equal(db.settings.lan.enabled, false);
      assert.equal(db.settings.lan.port, 9928);
      assert.equal(db.settings.lan.token, 'LOCAL-LAN-TOKEN');
      assert.equal(db.settings.api.enabled, false);
      assert.equal(db.settings.api.port, 19998 !== 9929 ? 9929 : 9929);
      assert.equal(db.settings.language, 'en');
      assert.equal(db.settings.theme, 'light');
      assert.equal(runtimeCalls.length, 1, '设置发生变化时须触发运行态回调以消除 DB 与运行时分裂');

      // 显式 keepLocalSettings:false 可完整还原（高级用户/测试）
      db.settings.lan.port = 9928;
      const r2 = s.applyImportedData({ services: [], terminals: [], settings: { lan: { port: 18888 } } }, { keepLocalSettings: false });
      assert.equal(r2.ok, true);
      assert.equal(db.settings.lan.port, 18888);
    } finally { s.stopAutoRetry(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* ================= 5. 保险库：缺失/锁定密钥拒启（不注入 "" 拉起）与显式重置备份流程 ================= */

function mkProcDeps(db, vaultObj, spawnCounter) {
  const ptyMod = {
    spawn: () => {
      spawnCounter.pty++;
      const p = { pid: 7777, writes: [], onData(cb) { this.cb = cb; }, onExit(cb) { this.exitCb = cb; }, write(d) { this.writes.push(d); }, kill() {}, resize() {} };
      return p;
    },
  };
  const spawnFn = (_cmd, _args, _opts) => {
    spawnCounter.child++;
    const c = new EventEmitter();
    c.pid = 8888; c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.kill = () => {}; c.unref = () => {};
    return c;
  };
  return {
    getDb: () => db, send: () => {}, t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    pushLog: () => {}, rotateIfNeeded: () => {}, sanitizeDeep: x => x,
    resolveEnvValue: vaultObj._resolve, whichSync: () => null, asQuote: s => s, ptyMod, vault: vaultObj,
    recordLaunch: () => {}, recordExit: () => {}, notifyEvent: () => {},
    evalEventAlerts: () => {}, startHealth: () => {}, stopHealth: () => {}, waitReady: async () => true,
    cancelAutoRestart: () => {}, maybeAutoRestart: () => {}, startMetrics: () => {}, stopMetrics: () => {},
    getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(), spawnFn, platform: 'win32',
  };
}

test('RA4-5 保险库锁定/缺 key 含 ${SECRET:...} 的服务拒启，解锁且齐备后可启；allowReset 显式重置先备份旧库且不可恢复旧秘密', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-ra4-vault-'));
  try {
    const db = { settings: {}, services: [] };
    const v = createVaultService({ getDb: () => db, saveDb: () => {}, t: k => k, auditLog: () => {}, vaultFile: () => path.join(dir, 'vault.lsm') });
    await v.vaultInit();
    assert.equal((await v.setup({ password: 'pass-old-123' })).ok, true);
    assert.equal((await v.setSecret({ name: 'API_KEY', value: 's3cr3t-value' })).ok, true);
    const oldRaw = fs.readFileSync(path.join(dir, 'vault.lsm'), 'utf8');
    v.lock();

    const id1 = 'aaaaaaaa-1111-4111-8111-111111111111';
    db.services = [{ id: id1, name: 's1', path: dir, host: 'local', archived: false, env: [{ key: 'API_KEY', value: '${SECRET:API_KEY}' }], commands: [{ id: 'c1', cmd: 'node x.js', enabled: true, exec: 'and' }], health: { type: 'none' } }];
    const vaultObj = Object.assign(v.vault, { _resolve: v.resolveEnvValue });
    const counter = { pty: 0, child: 0 };
    const ps = createProcessService(mkProcDeps(db, vaultObj, counter));

    const lockedLaunch = ps.launchServiceById(id1, 'embedded');
    assert.equal(lockedLaunch.ok, false, '保险库锁定含 ${SECRET} 必须拒启而非注入空串拉起');
    assert.ok(!ps.running.has(id1), '拒启后 running 不得残留假运行记录');
    assert.equal(counter.pty + counter.child, 0, '拒启不得 spawn 任何子进程/PTY');

    assert.equal(v.unlock({ password: 'pass-old-123' }).ok, true);
    const okLaunch = ps.launchServiceById(id1, 'embedded');
    assert.equal(okLaunch.ok, true, '解锁且密钥存在后可正常启动');
    ps.stopServiceById(id1);

    // 已解锁但引用了不存在的密钥同样拒启
    db.services[0].env = [{ key: 'API_KEY', value: '${SECRET:MISSING_KEY}' }];
    const beforeCount = counter.pty + counter.child;
    const missingLaunch = ps.launchServiceById(id1, 'embedded');
    assert.equal(missingLaunch.ok, false, '引用的 SECRET key 不存在也须拒启');
    assert.equal(counter.pty + counter.child, beforeCount);

    // 忘记密码显式重置（先锁定回到忘记密码场景；已解锁态 setup 属正常换密码保留 secrets 的既有语义）
    v.lock();
    assert.equal((await v.setup({ password: 'pass-new-999' })).ok, false, '未显式 allowReset 仍拒绝覆盖锁定库');
    const resetR = await v.setup({ password: 'pass-new-999', allowReset: true });
    assert.deepEqual(resetR, { ok: true });
    const baks = fs.readdirSync(dir).filter(f => f.startsWith('vault.lsm.reset-backup-'));
    assert.equal(baks.length, 1, '重置前必须备份原 vault.lsm 为 .reset-backup-*');
    assert.equal(fs.readFileSync(path.join(dir, baks[0]), 'utf8'), oldRaw, '备份内容与重置前密文完全一致');
    assert.equal(v.resolveEnvValue('${SECRET:API_KEY}'), '', '重置后旧秘密不可恢复（内存已清空）');
    v.lock();
    assert.equal(v.unlock({ password: 'pass-old-123' }).ok, false, '旧密码失效');
    assert.equal(v.unlock({ password: 'pass-new-999' }).ok, true, '新主密码可解锁新库');
    assert.deepEqual(v.vault.data.secrets, {});
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* ================= 6. URL 探测：EADDRINUSE/错误行不误点亮，越界端口忽略，退出/停止清理 urlState ================= */

test('RA4-6 detectUrls 忽略 EADDRINUSE 与错误行中的 localhost:port 并过滤非法端口；进程退出与手动停止清空 urlState 并广播空 urls', async () => {
  let onDataCb = null, onExitCb = null;
  const fakePty = { pid: 43210, onData(cb) { onDataCb = cb; }, onExit(cb) { onExitCb = cb; }, write() {}, resize() {}, kill() {} };
  const sent = [];
  const db = {
    services: [{ id: 'dddddddd-1111-4111-8111-111111111111', name: 'web', path: os.tmpdir(), host: 'local', archived: false, launchMode: 'embedded', env: [], commands: [{ id: 'c1', cmd: 'npm run dev', enabled: true, exec: 'and', cmdType: 'npm' }], health: { type: 'none' } }],
    terminals: [], settings: { launchMode: 'embedded' },
  };
  const ps = createProcessService({
    getDb: () => db, send: (ch, p) => sent.push([ch, p]), t: k => k, pushLog: () => {}, rotateIfNeeded: () => {}, sanitizeDeep: x => x,
    resolveEnvValue: x => x, whichSync: () => 'npm', asQuote: s => s, ptyMod: { spawn: () => fakePty }, vault: { key: null, data: { secrets: {} } },
    recordLaunch: () => {}, recordExit: () => {}, notifyEvent: () => {}, evalEventAlerts: () => {},
    startHealth: () => {}, stopHealth: () => {}, waitReady: async () => true, cancelAutoRestart: () => {}, maybeAutoRestart: () => {},
    startMetrics: () => {}, stopMetrics: () => {}, getMetricsPrev: () => new Map(), getMetricsHistory: () => new Map(), platform: 'win32',
  });
  const id = db.services[0].id;
  assert.equal(ps.launchServiceById(id, 'embedded').ok, true);

  onDataCb('\x1b[31mError: listen EADDRINUSE: address already in use http://localhost:3000\x1b[0m\r\n');
  assert.ok(![...(ps.urlState.get(id) || [])].includes('http://localhost:3000'), 'EADDRINUSE 错误行中的地址不得识别为可访问服务 URL');

  onDataCb('Server ready at http://localhost:5173 (port 99999 and http://localhost:88888 invalid)\n');
  const urlsNow = [...(ps.urlState.get(id) || [])];
  assert.ok(urlsNow.includes('http://localhost:5173'), '正常监听日志仍识别 URL');
  assert.ok(!urlsNow.some(u => u.includes('99999') || u.includes('88888')), '超过 65535 的端口不得识别为服务 URL');

  onExitCb({ exitCode: 1 });
  assert.equal(ps.running.has(id), false);
  assert.equal((ps.urlState.get(id) || new Set()).size, 0, '进程退出后 urlState 必须清空');
  assert.ok(sent.some(([ch, p]) => ch === 'service:url' && p.serviceId === id && Array.isArray(p.urls) && p.urls.length === 0), '退出后须广播空 urls 清除 🌐 徽标');
});

/* ================= 7. UI/IPC/Rust/i18n 对齐静态契约 ================= */

test('RA4-7 保险库重置入口与 IPC/i18n 成对、Electron/Tauri 拒启与文案对齐', () => {
  const preload = readSrc('preload.js');
  assert.match(preload, /vaultSetup:\s*\(password,\s*opts\)/, 'preload vaultSetup 支持可选 opts 透传 allowReset');

  const settingsSrc = readSrc('src/js/views/settings.js');
  assert.ok(settingsSrc.includes('data-action="vault-reset"'), '锁定态保险库界面须展示显式重置入口');
  const cfgActions = readSrc('src/js/app-actions-config.js');
  assert.ok(cfgActions.includes("handlers['vault-reset']"), '须注册 vault-reset 动作处理器（危险确认 + 新密码两次输入）');

  const i18n = JSON.parse(readSrc('src/js/i18n-strings.json'));
  const zh = i18n['zh-CN'], en = i18n.en;
  for (const k of ['qa.noCmds', 'qa.partialFail', 'err.secretLocked', 'va.reset', 'va.resetTitle', 'va.resetWarn', 'va.resetDone']) {
    assert.ok(zh[k], `zh-CN 缺少 ${k}`);
    assert.ok(en[k], `en 缺少 ${k}`);
  }
  assert.ok(!String(zh['log.secretMissing']).includes('注入空值'), 'log.secretMissing 文案不得再声称注入空值');
  assert.ok(!String(en['log.secretMissing']).includes('injected empty'), 'en log.secretMissing 文案不得再声称注入空值');

  const procSrc = readSrc('scripts/process-service.js');
  assert.match(procSrc, /missingSecrets[\s\S]*?return \{ ok: false/, 'process-service 缺失密钥分支须 return { ok:false }');
  const runtimeRs = readSrc('src-tauri/src/runtime.rs');
  assert.match(runtimeRs, /missing_secret_names[\s\S]{0,700}?return Err\(/, 'Tauri runtime.rs 缺失密钥同样须拒绝启动');
  const utilRs = readSrc('src-tauri/src/util.rs');
  assert.ok(!utilRs.includes('注入空值'), 'Tauri util.rs fallback 文案同步去掉注入空值描述');
  const commandsRs = readSrc('src-tauri/src/commands.rs');
  assert.match(commandsRs, /fn vault_setup\(app: AppHandle, password: String, allow_reset: Option<bool>\)/, 'Tauri vault_setup 支持 allow_reset 参数');
});

/* 确保测试间 setTimeout 句柄清理 */
test('RA4-z settle', async () => { await sleep(5); assert.ok(true); });
