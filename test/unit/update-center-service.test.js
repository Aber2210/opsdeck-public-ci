/** [N168] 更新中心标准契约 IPC 与平台适配器接线测试（createUpdateService 挂载 createUpdateHub） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { createUpdateService, resolveUnpackedScriptPath } = require('../../scripts/update-service.js');
const { Response } = globalThis;

function streamResponse(buf, status = 200, headers = {}) {
  const chunks = [buf];
  return new Response(Readable.from(chunks), { status, headers });
}

function mk(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-upcenter-'));
  const dlDir = path.join(tmp, 'dl');
  fs.mkdirSync(dlDir, { recursive: true });
  const pkgPath = path.join(tmp, 'package.json');
  fs.writeFileSync(pkgPath, JSON.stringify(overrides.pkg || { name: 'opsdeck', build: { publish: [] } }));
  const db = { settings: { update: Object.assign({ ghToken: 'TOK' }, overrides.dbUpdate || {}) } };
  const calls = { fetches: [], sent: [], saves: 0, quit: 0, quitsInstall: 0, audits: [] };
  const app = {
    getVersion: () => overrides.version || '1.2.3',
    isPackaged: !!overrides.isPackaged,
    getPath: (k) => (k === 'downloads' ? dlDir : tmp),
    quit: () => { calls.quit++; },
  };
  const autoUpdater = {
    quitAndInstall: () => { calls.quitsInstall++; },
  };
  const svc = createUpdateService({
    getDb: () => db,
    saveDb: () => { calls.saves++; },
    send: (ch, payload) => calls.sent.push({ ch, payload }),
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    app, autoUpdater,
    auditLog: (...a) => calls.audits.push(a),
    resolveEnvValue: v => v,
    packageJsonPath: pkgPath,
    appDir: path.join(__dirname, '..', '..'),
    downloadsDir: () => dlDir,
    updateDryRun: overrides.updateDryRun !== undefined ? overrides.updateDryRun : true,
    platform: overrides.platform || 'win32',   /* [N171] 单测固定模拟 Windows 目标平台（mode 语义为 Windows 包格式），跨 OS CI 一致 */
    outboundOk: () => true,
    fetchFn: async (url, opts) => {
      calls.fetches.push({ url: String(url), headers: (opts && opts.headers) || {} });
      if (overrides.fetch) return overrides.fetch(String(url), opts || {});
      throw new Error('unexpected fetch: ' + url);
    },
  });
  const handlers = new Map();
  svc.registerIpc((ch, fn) => handlers.set(ch, fn));
  const inv = (ch, p) => handlers.get(ch)(null, p);
  return {
    svc, db, tmp, dlDir, calls, inv, handlers,
    cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} },
  };
}

async function waitFor(fn, timeoutMs = 4000) {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('waitFor timeout');
    await new Promise(r => setTimeout(r, 25));
  }
}

test('N168 hub IPC：工厂空 deps 安全、9 个通道注册、centerGet 初始快照契约', () => {
  assert.doesNotThrow(() => createUpdateService({}));
  const h = mk();
  try {
    const expected = [
      'update:ghCheck', 'update:ghDownload', 'update:check', 'update:install',
      'update:centerGet', 'update:centerCheck', 'update:centerDownload', 'update:centerCancel', 'update:centerAction',
    ];
    for (const ch of expected) assert.equal(typeof h.handlers.get(ch), 'function', ch + ' 未注册');
    const s = h.inv('update:centerGet');
    assert.equal(s.state, 'idle');
    assert.equal(s.badgeVisible, false);
    assert.equal(s.currentVersion, '1.2.3');
    assert.equal(s.mode, 'dev');
    assert.equal(typeof s.repoUrl, 'string');
    assert.ok(s.repoUrl.endsWith('/Aber2210/deck-compass'), 'repoUrl 应来自 runtime-config.json owner/repo');
  } finally { h.cleanup(); }
});

test('N168 hub check：manual 检查返回 available 并广播 hub-state 与 hub-manual-result（URL 读 runtime-config）', async () => {
  const h = mk({
    fetch: async (url) => {
      assert.ok(url.includes('/repos/Aber2210/deck-compass/releases/latest'), 'API 路径应使用配置 owner/repo：' + url);
      return new Response(JSON.stringify({
        tag_name: 'v9.9.9', published_at: '2026-12-14T08:00:00Z',
        html_url: 'https://github.com/Aber2210/deck-compass/releases/tag/v9.9.9',
        body: '## New Features\n- 支持快速部署\n- 性能优化\n', assets: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  try {
    const s = await h.inv('update:centerCheck', { manual: true });
    assert.equal(s.state, 'available');
    assert.equal(s.badgeVisible, true);
    assert.equal(s.version, '9.9.9');
    assert.equal(s.dateText, 'December 14, 2026');
    assert.ok(Array.isArray(s.notesSections) && s.notesSections.length >= 1);
    assert.equal(s.notesSections[0].items.length, 2);
    const states = h.calls.sent.filter(x => x.payload && x.payload.event === 'hub-state');
    const manual = h.calls.sent.filter(x => x.payload && x.payload.event === 'hub-manual-result');
    assert.ok(states.length >= 2, '至少应有 checking 与 available 两次状态广播');
    assert.ok(states.every(x => x.ch === 'update:status'));
    assert.equal(manual.length, 1);
    assert.equal(manual[0].payload.snapshot.version, '9.9.9');
  } finally { h.cleanup(); }
});

test('N168 skip 持久化：跳过后非手动检查保持隐藏（lastNotice=skipped），手动检查仍可查出', async () => {
  const h = mk({
    fetch: async () => new Response(JSON.stringify({
      tag_name: 'v9.9.9', published_at: '2026-12-14T00:00:00Z', body: '', assets: [],
    }), { status: 200 }),
  });
  try {
    await h.inv('update:centerCheck', { manual: true });
    const afterSkip = await h.inv('update:centerAction', { action: 'skip' });
    assert.equal(afterSkip.ok, true);
    assert.equal(afterSkip.snapshot.state, 'idle');
    assert.equal(afterSkip.snapshot.badgeVisible, false);
    assert.equal(h.db.settings.update.skippedVersion, '9.9.9');
    assert.ok(h.calls.saves >= 1, 'skip 应触发 saveDb 持久化');

    const auto = await h.svc.hub.check({ manual: false });
    assert.equal(auto.state, 'idle');
    assert.equal(auto.badgeVisible, false);
    assert.equal(auto.lastNotice, 'skipped');

    const manualAgain = await h.inv('update:centerCheck', { manual: true });
    assert.equal(manualAgain.state, 'available');
  } finally { h.cleanup(); }
});

test('N168 download→ready→apply：流式 SHA256、跨域剥 PAT、便携 dryRun 生成可执行 plan 而不退出宿主', async () => {
  const payload = Buffer.from('PK\x03\x04 fake update package payload for sha256 test');
  const sha = require('crypto').createHash('sha256').update(payload).digest('hex');
  const sumsText = `${sha}  OpsDeck-win.zip\n`;
  const h = mk({
    isPackaged: true,
    pkg: { name: 'opsdeck', build: { win: { target: ['zip'] }, publish: [] } },
    fetch: async (url, _opts) => {
      if (url.endsWith('/releases/latest')) {
        return new Response(JSON.stringify({
          tag_name: 'v3.4.5', published_at: '2026-12-15T00:00:00Z', body: '## Bug Fixes\n- fix one',
          assets: [
            { name: 'OpsDeck-win.zip', url: 'https://api.github.com/repos/Aber2210/deck-compass/releases/assets/1', size: payload.length },
            { name: 'SHA256SUMS', url: 'https://api.github.com/repos/Aber2210/deck-compass/releases/assets/2', size: sumsText.length },
          ],
        }), { status: 200 });
      }
      if (url.includes('/releases/assets/1')) {
        return new Response(null, { status: 302, headers: { location: 'https://objects.example.com/pkg/OpsDeck-win.zip' } });
      }
      if (url === 'https://objects.example.com/pkg/OpsDeck-win.zip') {
        return streamResponse(payload, 200, { 'content-length': String(payload.length) });
      }
      if (url.includes('/releases/assets/2')) return streamResponse(Buffer.from(sumsText), 200);
      throw new Error('unhandled url ' + url);
    },
  });
  try {
    assert.equal(h.svc.hub.getSnapshot().mode, 'portable');
    await h.inv('update:centerCheck', { manual: true });
    const st = h.inv('update:centerDownload');
    assert.equal(st.ok, true);
    assert.equal(st.started, true);
    const ready = await waitFor(() => {
      const s = h.svc.hub.getSnapshot();
      return s.state === 'ready' ? s : null;
    });
    assert.equal(ready.sha256Verified, true);
    assert.ok(fs.existsSync(ready.packagePath), '下载产物应原子落盘');
    assert.equal(ready.progress.percent, 100);
    const objReq = h.calls.fetches.find(f => f.url.startsWith('https://objects.example.com/'));
    assert.ok(objReq, '应跟随 302 到对象存储');
    const authKeys = Object.keys(objReq.headers).filter(k => k.toLowerCase() === 'authorization');
    assert.equal(authKeys.length, 0, '跨 origin 重定向必须剥离 Authorization PAT');
    const sumReq = h.calls.fetches.find(f => f.url.includes('/releases/assets/2'));
    assert.ok(Object.keys(sumReq.headers).some(k => k.toLowerCase() === 'authorization'), '私有仓 checksums API 请求必须携带 PAT');

    const applied = await h.inv('update:centerAction', { action: 'apply' });
    assert.equal(applied.ok, true);
    assert.equal(applied.dryRun, true);
    assert.ok(applied.planPath && fs.existsSync(applied.planPath));
    const plan = JSON.parse(fs.readFileSync(applied.planPath, 'utf8'));
    assert.equal(plan.zipPath, ready.packagePath);
    assert.equal(plan.parentPid, process.pid);
    assert.equal(plan.relaunch.command, process.execPath);
    assert.ok(Array.isArray(plan.preservePaths));
    assert.equal(h.calls.quit, 0, 'dryRun 绝不退出测试宿主进程');
  } finally { h.cleanup(); }
});

test('N168 download 取消：AbortSignal 响应后回到 available(lastNotice=cancelled)，无 .part 残留', async () => {
  const h = mk({
    fetch: async (url) => {
      if (url.endsWith('/releases/latest')) {
        return new Response(JSON.stringify({
          tag_name: 'v5.0.0', published_at: '2026-12-15T00:00:00Z',
          assets: [
            { name: 'OpsDeck-win.zip', url: 'https://example.com/a.zip', size: 999999 },
            { name: 'SHA256SUMS', url: 'https://example.com/sums.txt', size: 70 },
          ],
        }), { status: 200 });
      }
      if (url === 'https://example.com/sums.txt') {
        return streamResponse(Buffer.from('a'.repeat(64) + '  OpsDeck-win.zip\n'), 200);
      }
      async function* slow() {
        for (let i = 0; i < 100; i++) {
          await new Promise(r => setTimeout(r, 30));
          yield Buffer.alloc(64 * 1024, 65);
        }
      }
      return new Response(Readable.from(slow()), { status: 200, headers: { 'content-length': '6553600' } });
    },
  });
  try {
    await h.inv('update:centerCheck', { manual: true });
    h.inv('update:centerDownload');
    await waitFor(() => h.svc.hub.getSnapshot().state === 'downloading' && h.svc.hub.getSnapshot().progress && h.svc.hub.getSnapshot().progress.receivedBytes > 0);
    const c = h.inv('update:centerCancel');
    assert.equal(c.ok, true);
    const s = await waitFor(() => {
      const snap = h.svc.hub.getSnapshot();
      return snap.state === 'available' && snap.lastNotice === 'cancelled' ? snap : null;
    });
    assert.equal(s.badgeVisible, true);
    const leftovers = fs.readdirSync(h.dlDir).filter(n => n.includes('.part'));
    assert.deepEqual(leftovers, [], '取消后不得残留 .part 文件');
  } finally { h.cleanup(); }
});

test('N168 mockReleaseEnvVar：存在本地 mock JSON 时不发网络请求即可检查更新；setAuto 持久化', async () => {
  const tmpF = path.join(os.tmpdir(), `lsm-mock-rel-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(tmpF, JSON.stringify({
    tag_name: 'v8.8.8', published_at: '2026-12-20T12:00:00Z',
    body: '## Fixes\n- mock item', html_url: 'https://example.com/rel', assets: [],
  }));
  process.env.LSM_UPDATE_MOCK_RELEASE = tmpF;
  const h = mk();
  try {
    const s = await h.inv('update:centerCheck', { manual: true });
    assert.equal(s.state, 'available');
    assert.equal(s.version, '8.8.8');
    assert.equal(h.calls.fetches.length, 0, 'mock release 模式不应发起网络请求');
    const r = await h.inv('update:centerAction', { action: 'setAuto', value: true });
    assert.equal(r.ok, true);
    assert.equal(r.snapshot.autoDownload, true);
    assert.equal(h.db.settings.update.autoDownload, true);
  } finally {
    delete process.env.LSM_UPDATE_MOCK_RELEASE;
    try { fs.unlinkSync(tmpF); } catch {}
    h.cleanup();
  }
});

test('N168/N208 NSIS 模式 apply 启动已下载校验的安装器 exe 且不调用未下载的 electron-updater quitAndInstall', async () => {
  const h = mk({ isPackaged: true, pkg: { name: 'opsdeck', build: { win: { target: ['nsis'] } } }, updateDryRun: true });
  const launched = [];
  try {
    assert.equal(h.svc.hub.getSnapshot().mode, 'nsis');
    const exePath = path.join(h.tmp, 'setup.exe');
    fs.writeFileSync(exePath, 'MZ-FAKE-NSIS-INSTALLER');
    const svc2 = createUpdateService({
      getDb: () => ({ settings: { update: {} } }), app: { getVersion: () => '1.0.0', isPackaged: true, getPath: () => h.tmp },
      autoUpdater: { quitAndInstall: () => { h.calls.quitsInstall++; } },
      packageJsonPath: path.join(h.tmp, 'package.json'), downloadsDir: () => h.dlDir,
      updateDryRun: true,
      platform: 'win32',
      launchInstallerFn: p => { launched.push(p); return Promise.resolve({ ok: true }); },
    });
    const nsisRes = await svc2.applyUpdateAdapter({ packagePath: exePath, mode: 'nsis' });
    assert.equal(nsisRes.ok, true);
    assert.deepEqual(launched, [exePath], 'NSIS apply 必须启动已下载的安装器 exe 路径');
    assert.equal(h.calls.quitsInstall, 0, 'hub 下载的安装器不走 electron-updater.quitAndInstall（其缓存为空）');

    // 负例：不存在的 .exe 与非 .exe 后缀均拒绝，且不再启动安装器、不退出安装
    const missRes = await svc2.applyUpdateAdapter({ packagePath: path.join(h.tmp, 'missing.exe'), mode: 'nsis' });
    assert.equal(missRes.ok, false);
    const zipPath = path.join(h.tmp, 'portable.zip');
    fs.writeFileSync(zipPath, 'PK');
    const zipRes = await svc2.applyUpdateAdapter({ packagePath: zipPath, mode: 'nsis' });
    assert.equal(zipRes.ok, false);
    assert.deepEqual(launched, [exePath], '拒绝路径不得追加启动安装器');
    assert.equal(h.calls.quitsInstall, 0);

    // 非 dryRun 时缺文件同样拒绝（防断链空跑）
    const svcReal = createUpdateService({
      getDb: () => ({ settings: { update: {} } }), app: { getVersion: () => '1.0.0', isPackaged: true, getPath: () => h.tmp },
      autoUpdater: { quitAndInstall: () => { h.calls.quitsInstall++; } },
      packageJsonPath: path.join(h.tmp, 'package.json'), downloadsDir: () => h.dlDir,
      updateDryRun: false, platform: 'win32',
      launchInstallerFn: p => { launched.push(p); return Promise.resolve({ ok: true }); },
    });
    const realMiss = await svcReal.applyUpdateAdapter({ packagePath: path.join(h.tmp, 'not-downloaded.exe'), mode: 'nsis' });
    assert.equal(realMiss.ok, false);
    assert.equal(launched.length, 1);
    assert.equal(h.calls.quitsInstall, 0);
  } finally { h.cleanup(); }
});

test('N168 打包契约：helper 及其本地依赖全部 asarUnpack（真实磁盘文件供 ELECTRON_RUN_AS_NODE 执行），路径映射正确', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
  const au = (pkg.build && pkg.build.asarUnpack) || [];
  for (const rel of ['scripts/portable-updater.js', 'scripts/portable-update-plan-lib.js', 'scripts/update-downloader-lib.js']) {
    assert.ok(au.includes(rel), rel + ' 必须在 build.asarUnpack 中');
  }
  assert.ok(pkg.build.files.includes('runtime-config.json'));
  assert.equal(pkg.build.win.target.join(','), 'zip', '默认 build.win.target 仍为 zip（SOL-023）');
  const mapped = resolveUnpackedScriptPath(path.join('C:', 'app', 'resources', 'app.asar'), 'scripts/portable-updater.js');
  assert.ok(mapped.includes('app.asar.unpacked') && mapped.endsWith(path.join('scripts', 'portable-updater.js')));
  const devMapped = resolveUnpackedScriptPath('D:/repo', 'scripts/portable-updater.js');
  assert.ok(devMapped.includes('D:' + path.sep + 'repo') && !devMapped.includes('unpacked'));
});

test('N171 非 Windows 平台契约：非 dryRun 时 portable apply 返回 unsupported 拒绝，dryRun 时仅生成计划 JSON 不退出宿主', async () => {
  const h = mk({ isPackaged: true, platform: 'linux', pkg: { name: 'opsdeck', build: { win: { target: ['zip'] } } } });
  try {
    assert.equal(h.svc.hub.getSnapshot().mode, 'unsupported');
    const res = await h.svc.applyUpdateAdapter({ packagePath: path.join(h.tmp, 'a.zip'), mode: 'unsupported' });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.ok(fs.existsSync(res.planPath));
    assert.equal(h.calls.quit, 0);

    const h2 = mk({ isPackaged: true, platform: 'linux', updateDryRun: false, pkg: { name: 'opsdeck', build: { win: { target: ['zip'] } } } });
    try {
      const r2 = await h2.svc.applyUpdateAdapter({ packagePath: path.join(h2.tmp, 'a.zip'), mode: 'unsupported' });
      assert.equal(r2.ok, false);
    } finally { h2.cleanup(); }
  } finally { h.cleanup(); }
});
