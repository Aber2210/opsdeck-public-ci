/** N196 G3 batch-2 独立确认缺口补修回归：UC-030、UC-032、UC-108、UC-093、UC-089、UC-101 与端口范围变体 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');

const { createConfigService } = require('../../scripts/config-service.js');
const { downloadPackageStream } = require('../../scripts/update-downloader-lib.js');
const RTC = require('../../scripts/runtime-config-lib.js');
const { parseComposeText } = require('../../scripts/migrate-lib.js');

const ROOT = path.join(__dirname, '..', '..');
const ID_B = 'aaaaaaaa-2222-4222-8222-222222222222';
const mkTmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const rmTmp = d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} };

function mkCfgLocal() {
  const tmp = mkTmp('lsm-n196-cfg-');
  const db = {
    settings: { configRepo: { url: '', branch: 'main' }, configService: {}, configSchemaVersion: undefined },
    services: [], profiles: [], templates: [],
    configBase: { ts: 111, services: {}, profiles: {} }, syncQueue: [],
  };
  delete db.settings.configSchemaVersion;
  let seq = 0;
  const spawnFn = () => {
    const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    setTimeout(() => c.emit('close', 0), 0);
    return c;
  };
  const deps = {
    getDb: () => db, saveDb: () => {},
    uuid: () => `aaaaaaaa-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
    hasCycle: () => false, t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k), auditLog: () => {},
    outboundOk: () => true, resolveEnvValue: v => v,
    maskedDb: () => JSON.parse(JSON.stringify({ services: db.services, terminals: [], profiles: db.profiles, templates: db.templates })),
    gitDir: () => path.join(tmp, 'git-config'),
    rollbackFile: () => path.join(tmp, 'config-rollback.json'),
    runCapture: async () => '', whichSync: () => null, vault: { key: null, data: { secrets: {} } },
    spawnFn, gitTimeoutMs: 5000,
    fetchFn: async () => new globalThis.Response('bad', { status: 503 }),
    enqueueSync: () => {},
  };
  const svc = createConfigService(deps);
  return { svc, db, rbFile: path.join(tmp, 'config-rollback.json'), cleanup: () => rmTmp(tmp) };
}

test('UC-030: configRollback 非 force 冲突守卫覆盖 added 服务本地再修改（及 profile/template added）', async () => {
  const h = mkCfgLocal();
  try {
    const pv = {
      schemaVersion: 2,
      remote: { services: [{ id: ID_B, name: 'AddedByApply', path: '/b' }], profiles: [{ id: 'prof1', name: 'P1' }], templates: [] },
      services: [{ op: 'add', id: ID_B }],
      profiles: [{ op: 'add', id: 'prof1', name: 'P1' }], templates: [],
    };
    const ra = await h.svc.configApplySet({ source: 'svc', preview: pv });
    assert.equal(ra.ok, true);
    assert.ok(h.db.services.some(s => s.id === ID_B));

    // 用户在 apply 后本地修改了 apply 新增的服务
    h.db.services.find(s => s.id === ID_B).name = 'USER-RENAMED-AFTER-APPLY';
    const rb = await h.svc.configRollback();
    assert.equal(rb.ok, false, 'added 项被本地修改后非 force 回滚必须拒绝而非静默删除');
    assert.equal(rb.needsConfirm, true);
    assert.ok((rb.conflicts || []).some(x => String(x).includes(ID_B)), `conflicts 包含 added id: ${JSON.stringify(rb.conflicts)}`);
    assert.ok(h.db.services.some(s => s.name === 'USER-RENAMED-AFTER-APPLY'), '本地修改未丢失');

    const rbForce = await h.svc.configRollback({ force: true });
    assert.equal(rbForce.ok, true, '显式 force:true 仍可按确认覆盖回滚');
  } finally { h.cleanup(); }
});

test('UC-032: 全新安装 prevSchemaVersion 为 undefined 时 apply→rollback 恢复未设置状态', async () => {
  const h = mkCfgLocal();
  try {
    assert.equal('configSchemaVersion' in h.db.settings, false, '初始无 configSchemaVersion 键');
    const pv = {
      schemaVersion: 2,
      remote: { services: [{ id: ID_B, name: 'Added', path: '/b' }], profiles: [], templates: [] },
      services: [{ op: 'add', id: ID_B }], profiles: [], templates: [],
    };
    const ra = await h.svc.configApplySet({ source: 'svc', preview: pv });
    assert.equal(ra.ok, true);
    assert.equal(h.db.settings.configSchemaVersion, 2, 'apply 后写入 SUPPORTED_SCHEMA=2');
    const rb = await h.svc.configRollback();
    assert.equal(rb.ok, true);
    assert.equal(h.db.settings.configSchemaVersion, undefined, '回滚后 configSchemaVersion 恢复为 undefined');
    assert.equal('configSchemaVersion' in h.db.settings, false, '回滚后不残留 configSchemaVersion 键');
  } finally { h.cleanup(); }
});

function waitServerPort(child, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('market-server 启动超时: ' + out.slice(-300))), timeoutMs);
    const onData = d => {
      out += String(d);
      const m = /http:\/\/localhost:(\d+)/.exec(out);
      if (m) { clearTimeout(timer); child.stdout.off('data', onData); resolve(Number(m[1])); }
    };
    child.stdout.on('data', onData);
    child.on('exit', code => { clearTimeout(timer); reject(new Error('market-server 提前退出 ' + code + ': ' + out.slice(-300))); });
  });
}

function ed25519RawPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  return { raw, privateKey };
}

test('UC-108: /rotate 增量追加日志而非全量重写 log.json，/log 保持 O(1) 链有效且重启兼容', async (t) => {
  const msSrc = fs.readFileSync(path.join(ROOT, 'scripts/market-server.js'), 'utf8');
  assert.ok(/function appendChainEntry\(/.test(msSrc), '存在唯一增量链追加函数 appendChainEntry');
  const directFullWrites = (msSrc.match(/atomicWrite\(path\.join\(ROOT, 'log\.json'\), JSON\.stringify\(chain\)\)/g) || []).length;
  assert.ok(directFullWrites <= 1, `全量重写 log.json 仅允许出现在快照合并函数中（实际出现 ${directFullWrites} 次）`);

  const tmp = mkTmp('lsm-n196-mkt-');
  const token = 'n196-market-token';
  const env = Object.assign({}, process.env, { MARKET_TOKEN: token, ROOT: tmp, PORT: '0' });
  const nodeExe = process.execPath;
  const srvPath = path.join(ROOT, 'scripts/market-server.js');
  let c1 = null, c2 = null;
  t.after(() => {
    for (const c of [c1, c2]) if (c && c.exitCode === null) { try { c.kill(); } catch {} }
    rmTmp(tmp);
  });
  c1 = cp.spawn(nodeExe, [srvPath], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const port1 = await waitServerPort(c1);

  const { raw: from, privateKey } = ed25519RawPair();
  const { raw: to } = ed25519RawPair();
  const sig = crypto.sign(null, Buffer.from('LSM_ROTATE|' + from + '|' + to, 'utf8'), privateKey).toString('base64');
  const rRes = await fetch(`http://localhost:${port1}/rotate`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, from, to, authSig: sig }),
  });
  assert.equal(rRes.status, 200);
  assert.equal((await rRes.json()).ok, true);

  const tailFile = path.join(tmp, 'log-tail.ndjson');
  assert.ok(fs.existsSync(tailFile), '追加后存在增量日志段文件 log-tail.ndjson（未整文件重写）');
  const tailLines = fs.readFileSync(tailFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.ok(tailLines.some(l => JSON.parse(l).name === '__rotate__'), '增量段包含本次 rotate 条目');

  const lr = await (await fetch(`http://localhost:${port1}/log`)).json();
  assert.equal(lr.valid, true, '增量验签后 /log valid 为 true');
  assert.ok(lr.log.some(e => e.name === '__rotate__'), '/log 返回新条目');

  // 第二实例读取同一 ROOT（模拟重启）：启动合并 log.json 快照与 log-tail.ndjson 后链完整且 valid=true
  c2 = cp.spawn(nodeExe, [srvPath], { env: Object.assign({}, env, { PORT: '0' }), stdio: ['ignore', 'pipe', 'inherit'] });
  const port2 = await waitServerPort(c2);
  const lr2 = await (await fetch(`http://localhost:${port2}/log`)).json();
  assert.equal(lr2.valid, true, '重启回放增量段后链仍 valid');
  assert.equal(lr2.log.length, lr.log.length, '重启后链长度一致（无重复或丢失）');
});

test('UC-101: 清理残余零消费配置键，checksumTimeoutMs 控制清单拉取超时且 UI 消费 ntfyUrl', async () => {
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'runtime-config.json'), 'utf8'));
  assert.equal(base.uiExamples.terminalPathPlaceholder, undefined, '删除零消费 uiExamples.terminalPathPlaceholder');
  assert.ok(!base.tools || base.tools.signtoolPath === undefined, '删除零消费 tools.signtoolPath');
  RTC.clearRuntimeConfigCache();
  const issues = RTC.validateRuntimeConfig(RTC.getRuntimeConfig({ forceReload: true }));
  RTC.clearRuntimeConfigCache();
  assert.deepEqual(issues, [], '精简后默认配置 validateRuntimeConfig 无 issues');

  const settingsSrc = fs.readFileSync(path.join(ROOT, 'src/js/views/settings.js'), 'utf8');
  const ntfyLine = settingsSrc.split('\n').find(l => l.includes('data-settings="notify.ntfy.url"')) || '';
  assert.ok(ntfyLine.includes("uiEx('ntfyUrl')"), 'settings.js 的 ntfy url 输入框消费 uiEx(\'ntfyUrl\')');

  const docs39 = fs.readFileSync(path.join(ROOT, 'docs/39-update-service-standard-contract.md'), 'utf8');
  assert.ok(!docs39.includes('mockDownloadBaseEnvVar') && !docs39.includes('signtoolPath') && !docs39.includes('terminalPathPlaceholder'),
    'docs/39 配置契约表同步清理已删除死键');

  // 真实消费 checksumTimeoutMs：包体立即下载完成，清单拉取挂起 -> 应在 checksumTimeoutMs 超时抛 ETIMEDOUT
  const tmp = mkTmp('lsm-n196-sumto-');
  const outerAc = new AbortController();
  try {
    const t0 = Date.now();
    let err = null;
    try {
      await downloadPackageStream({
        url: 'http://mock.local/pkg.zip',
        destPath: path.join(tmp, 'pkg.zip'),
        checksumsUrl: 'http://mock.local/SHA256SUMS',
        timeoutMs: 15000,
        checksumTimeoutMs: 120,
        signal: outerAc.signal,
        fetchFn: (u, opts) => {
          if (String(u).includes('SHA256SUMS')) {
            return new Promise((resolve, reject) => {
              opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
            });
          }
          return Promise.resolve(new globalThis.Response(Buffer.from('zip-bytes'), { status: 200, headers: { 'content-length': '9' } }));
        },
      });
    } catch (e) { err = e; }
    const elapsed = Date.now() - t0;
    assert.ok(err, 'checksum 超时必须 reject');
    assert.equal(err.code, 'ETIMEDOUT', `checksum 超时抛 ETIMEDOUT（实际 ${err && err.message}）`);
    assert.ok(elapsed < 4000, `checksumTimeoutMs=120ms 应在数秒内超时而非卡到 download timeout（实际 ${elapsed}ms）`);
  } finally { outerAc.abort(); rmTmp(tmp); }
});

test('UC-093: Tauri 便携更新改用自 exe 原生 helper（--portable-update-helper），不再依赖外部 node', () => {
  const ex = fs.readFileSync(path.join(ROOT, 'src-tauri/src/extra.rs'), 'utf8');
  const pu = fs.readFileSync(path.join(ROOT, 'src-tauri/src/portable_update.rs'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'src-tauri/src/main.rs'), 'utf8');
  assert.ok(pu.includes('pub fn execute_portable_plan(') && !ex.includes('pub fn execute_portable_plan('), '原生便携计划执行函数按 SRP 收敛到 portable_update.rs');
  assert.ok(pu.includes('pub fn run_portable_helper_cli('), '独立 helper 入口位于 portable_update.rs');
  const mIdx = main.indexOf('fn main() {');
  const builderIdx = main.indexOf('tauri::Builder::default()', mIdx);
  assert.ok(mIdx >= 0 && builderIdx > mIdx, '定位 main() 与 Tauri Builder');
  assert.ok(main.slice(mIdx, builderIdx).includes('--portable-update-helper'), 'main() 在初始化 Tauri 之前分流 --portable-update-helper');

  const start = ex.indexOf('pub fn update_center_action_inner(');
  const end = ex.indexOf('pub fn update_center_get(', start);
  const body = ex.slice(start, end);
  assert.ok(body.includes('--portable-update-helper'), 'portable apply 分支通过自 exe --portable-update-helper 启动原生 helper');
  assert.ok(!body.includes('portable-updater.js'), 'portable apply 分支不再调用外部 portable-updater.js 脚本');
  assert.ok(!body.includes('helper_node_candidates()'), 'portable apply 分支不再解析系统/外部 node 解释器');
});

test('UC-089: Tauri log_append 实时路径走 50ms/200 行批量缓冲并发送 service:logBatch 而非逐行 IPC', () => {
  const fts = fs.readFileSync(path.join(ROOT, 'src-tauri/src/fts.rs'), 'utf8');
  const start = fts.indexOf('pub fn log_append(');
  const end = fts.indexOf('pub fn drop_service(', start);
  assert.ok(start >= 0 && end > start);
  const body = fts.slice(start, end);
  assert.ok(!body.includes('append_to_file(app,'), 'log_append 不再每行直接同步写文件');
  assert.ok(!body.includes('"service:log"'), 'log_append 不再逐条发射 service:log 事件');
  assert.ok(/service:logBatch/.test(fts), 'fts.rs 实时批量推送发送与 Electron 同构的 service:logBatch');
  assert.ok(fts.includes('pub fn flush_logs('), '导出 flush_logs 供退出/重建索引前排空缓冲');
});

test('UC-078 附带变体（V-F2-25-RANGE）：compose 主机端口段为范围时提取宿主机范围起点', () => {
  const yml = [
    'services:',
    '  web:',
    '    image: nginx',
    '    ports:',
    '      - "8000-8005:9000-9005"',
    '  plain:',
    '    image: nginx',
    '    ports:',
    '      - "8000-8005:9000"',
  ].join('\n');
  const out = parseComposeText(yml, '/srv/proj');
  const web = out.find(s => s.name === 'web');
  const plain = out.find(s => s.name === 'plain');
  assert.equal(web.port, 8000, `web 宿主机端口段起点应为 8000，实际 ${web.port}`);
  assert.equal(plain.port, 8000, `plain 宿主机端口段起点应为 8000，实际 ${plain.port}`);
});
