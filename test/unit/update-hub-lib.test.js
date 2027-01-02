/** N167 标准契约更新内核 update-hub-lib 测试（纯状态机 + 纯函数 + 可注入适配器，无 Electron 依赖） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  UPDATE_STATES, compareVersions, isNewerVersion, parseReleaseNotes,
  formatReleaseDate, computeProgress, resolveUpdateMode, reduceSnapshot, createUpdateHub,
} = require('../../scripts/update-hub-lib.js');

function fakeDeps(overrides = {}) {
  const store = { prefs: { autoDownload: false, skippedVersion: '' } };
  const calls = { fetch: 0, download: 0, apply: 0, save: [], abortSeen: false };
  const deps = {
    getCurrentVersion: () => '4.2.0',
    getMode: () => 'portable',
    getRepoUrl: () => 'https://github.com/Aber2210/opsdeck',
    fetchLatestRelease: async ({ signal } = {}) => {
      calls.fetch++;
      if (overrides.onFetch) return overrides.onFetch({ signal, calls });
      return { tagName: 'v4.2.1', publishedAt: '2026-12-14T08:00:00Z', body: '## New Features\n- undo and redo\n- auto update', htmlUrl: 'https://github.com/Aber2210/opsdeck/releases/tag/v4.2.1', assets: [{ name: 'OpsDeck-win.zip' }] };
    },
    downloadAsset: async ({ release, onProgress, signal }) => {
      calls.download++;
      if (overrides.onDownload) return overrides.onDownload({ release, onProgress, signal, calls });
      onProgress(47 * 1024 * 1024, 200 * 1024 * 1024);
      onProgress(200 * 1024 * 1024, 200 * 1024 * 1024);
      return { packagePath: '/tmp/pkg.zip', size: 200 * 1024 * 1024, sha256Verified: true };
    },
    applyUpdate: async ({ packagePath, mode }) => {
      calls.apply++;
      if (overrides.onApply) return overrides.onApply({ packagePath, mode });
      return { ok: true, restartStarted: true };
    },
    prefsStore: {
      load: () => Object.assign({}, store.prefs),
      save: patch => { Object.assign(store.prefs, patch); calls.save.push(patch); },
    },
    ...overrides.extra,
  };
  return { deps, calls, store };
}

test('update-hub 纯函数：语义化版本比较、MB 进度格式化与运行模式分流', () => {
  assert.deepEqual(UPDATE_STATES, ['idle', 'checking', 'available', 'downloading', 'ready', 'error']);
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.2.3-beta.1', '1.2.3'), -1);
  assert.equal(isNewerVersion('4.2.0', 'v4.2.1'), true);
  assert.equal(isNewerVersion('4.2.1', '4.2.1'), false);

  const p = computeProgress(45 * 1024 * 1024, 227.8 * 1024 * 1024);
  assert.equal(p.receivedMB, '45.0');
  assert.equal(p.totalMB, '227.8');
  assert.equal(p.percent, 20);
  assert.equal(p.label, '45.0MB / 227.8MB');
  assert.equal(p.indeterminate, false);
  const ind = computeProgress(10 * 1024 * 1024, 0);
  assert.equal(ind.indeterminate, true);

  assert.equal(formatReleaseDate('2026-12-14T08:00:00Z', 'en-US'), 'December 14, 2026');
  assert.equal(resolveUpdateMode({ platform: 'win32', isPackaged: true, buildConfig: { win: { target: ['zip'] } } }), 'portable');
  assert.equal(resolveUpdateMode({ platform: 'win32', isPackaged: true, buildConfig: { win: { target: ['nsis', 'zip'] } } }), 'nsis');
  assert.equal(resolveUpdateMode({ platform: 'linux', isPackaged: true }), 'unsupported');
  assert.equal(resolveUpdateMode({ platform: 'win32', isPackaged: false }), 'dev');
});

test('update-hub 纯函数：Markdown Release Notes 解析为安全纯文本分节与列表项', () => {
  const md = '## **New Features**\n- Conversation actions support **undo** and [redo](https://x.com)\n* Second item\n## Bug Fixes\n- fix <b>crash</b>\n- line with `code`';
  const r = parseReleaseNotes(md);
  assert.equal(r.sections.length, 2);
  assert.equal(r.sections[0].title, 'New Features');
  assert.equal(r.sections[0].items[0], 'Conversation actions support undo and redo');
  assert.equal(r.sections[0].items[1], 'Second item');
  assert.equal(r.sections[1].title, 'Bug Fixes');
  assert.ok(!r.plainText.includes('<b>'), 'HTML 标签被剥离防注入');
  // 无标题纯列表回退单组
  const single = parseReleaseNotes('- item a\n- item b');
  assert.equal(single.sections.length, 1);
  assert.deepEqual(single.sections[0].items, ['item a', 'item b']);
  assert.deepEqual(parseReleaseNotes('').sections, []);
});

test('update-hub 纯状态机 reduceSnapshot：合法迁移与非法状态拒绝、不可变与 revision 递增', () => {
  const s0 = createUpdateHub({ getCurrentVersion: () => '1.0.0', getMode: () => 'portable', getRepoUrl: () => 'r', fetchLatestRelease: async () => ({}), downloadAsset: async () => ({}), applyUpdate: async () => ({}) }).getSnapshot();
  const s1 = reduceSnapshot(s0, { type: 'CHECK_START' }, 100);
  assert.equal(s1.state, 'checking');
  assert.equal(s1.revision, s0.revision + 1);
  assert.equal(s0.state, 'idle', '原快照不可变');
  // idle 状态收到 DOWNLOAD_PROGRESS 非法事件须忽略（返回原引用）
  const bad = reduceSnapshot(s0, { type: 'DOWNLOAD_PROGRESS', receivedBytes: 1, totalBytes: 2 }, 101);
  assert.equal(bad, s0, '非法状态迁移事件返回原引用忽略');
});

test('update-hub 中心：检测到新版本显示徽标与 notes；正常版本不显示；Skip 后不显示但手动检查可再看', async () => {
  const { deps } = fakeDeps();
  const hub = createUpdateHub(deps);
  assert.equal(hub.getSnapshot().badgeVisible, false, '初始无更新不显示左上角按钮');

  let s = await hub.check({ manual: false });
  assert.equal(s.state, 'available');
  assert.equal(s.badgeVisible, true, '检测到更新时显示左上角 UPDATE 按钮');
  assert.equal(s.version, '4.2.1');
  assert.equal(s.dateText, 'December 14, 2026');
  assert.equal(s.notesSections.length, 1);
  assert.equal(s.notesSections[0].title, 'New Features');
  assert.equal(s.repoUrl, 'https://github.com/Aber2210/opsdeck');

  // Skip this version
  s = await hub.skipVersion();
  assert.equal(s.badgeVisible, false);
  assert.equal(s.state, 'idle');
  // 非手动再次检查同一版本因 skippedVersion 不再显示
  s = await hub.check({ manual: false });
  assert.equal(s.badgeVisible, false, '已跳过版本后台自动检查不再显示按钮');
  // 手动 Check for updates 强制检查仍可查看该版本详情
  s = await hub.check({ manual: true });
  assert.equal(s.badgeVisible, true, '手动 Check for updates 应能重新查看该版本');

  // 无更新分支：fetch 返回相同版本
  const same = fakeDeps({ onFetch: async () => ({ tagName: 'v4.2.0', body: '' }) });
  const hub2 = createUpdateHub(same.deps);
  s = await hub2.check({ manual: false });
  assert.equal(s.state, 'idle');
  assert.equal(s.badgeVisible, false);
});

test('update-hub 中心：下载进度事件广播、完成后 ready 且 badge 恢复、restartToUpdate 调用适配器', async () => {
  const { deps, calls } = fakeDeps();
  const hub = createUpdateHub(deps);
  const events = [];
  const off = hub.subscribe(s => events.push(s.state));
  await hub.check({ manual: true });
  const done = await hub.startDownload();
  assert.equal(done.state, 'ready');
  assert.equal(done.badgeVisible, true, '下载完成后左上角恢复 Update 按钮');
  assert.equal(done.sha256Verified, true);
  assert.equal(done.progress.label, '200.0MB / 200.0MB');
  assert.ok(events.includes('downloading') && events.includes('ready'));

  // ready 状态 startDownload 不会重复下载（防误点）
  const beforeDl = calls.download;
  await hub.startDownload();
  assert.equal(calls.download, beforeDl, 'ready 状态重复 startDownload 不应重新下载');

  const applyRes = await hub.restartToUpdate();
  assert.equal(applyRes.ok, true);
  assert.equal(calls.apply, 1);
  off();
});

test('update-hub 中心：取消下载中止 signal、清理并回到 available 可重新下载', async () => {
  const { deps, calls } = fakeDeps({
    onDownload: ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { calls.abortSeen = true; const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
    }),
  });
  const hub = createUpdateHub(deps);
  await hub.check({ manual: true });
  const p = hub.startDownload();
  // 等待进入 downloading
  await new Promise(r => setTimeout(r, 10));
  assert.equal(hub.getSnapshot().state, 'downloading');
  assert.equal(hub.cancelDownload(), true);
  await p;
  assert.equal(calls.abortSeen, true, 'AbortSignal 必须传递给下载适配器');
  assert.equal(hub.getSnapshot().state, 'available', '取消下载后回到 available 可重新下载');
  assert.equal(hub.getSnapshot().lastNotice, 'cancelled');
  assert.equal(hub.cancelDownload(), false, '非下载中取消幂等返回 false');
});

test('update-hub 中心：autoDownload 持久化与启动自动下载行为、监听器异常隔离', async () => {
  const { deps, store, calls } = fakeDeps();
  const hub = createUpdateHub(deps);
  hub.setAutoDownload(true);
  assert.equal(store.prefs.autoDownload, true);
  assert.ok(calls.save.length >= 1);

  // 非手动检查且 autoDownload=true → 自动开始下载直到 ready
  const s = await hub.check({ manual: false });
  assert.equal(s.state, 'ready', '开启 autoDownload 后自动检查发现更新自动下载');
  assert.equal(calls.download, 1);

  // 订阅者抛错不影响其他订阅者或状态推进
  let goodCalls = 0;
  hub.subscribe(() => { throw new Error('listener boom'); });
  const off = hub.subscribe(() => { goodCalls++; });
  hub.setAutoDownload(false);
  assert.ok(goodCalls >= 1, '后续监听器仍收到通知（抛错隔离）');
  off();
});

test('update-hub 中心：检查接口异常进入 error 且不显示徽标，下载中并发 check 被拒绝', async () => {
  const failing = fakeDeps({ onFetch: async () => { throw new Error('HTTP 503'); } });
  const hub = createUpdateHub(failing.deps);
  const s = await hub.check({ manual: true });
  assert.equal(s.state, 'error');
  assert.match(s.error, /HTTP 503/);
  assert.equal(s.badgeVisible, false);

  // 下载中并发 check 不切换状态
  let releaseDl;
  const slow = fakeDeps({
    onDownload: () => new Promise(r => { releaseDl = r; }),
  });
  const h2 = createUpdateHub(slow.deps);
  await h2.check({ manual: true });
  const dp = h2.startDownload();
  await new Promise(r => setTimeout(r, 10));
  const afterCheck = await h2.check({ manual: true });
  assert.equal(afterCheck.state, 'downloading', '下载中收到 check 不得覆盖 downloading 状态');
  releaseDl({ packagePath: '/tmp/a.zip', size: 10, sha256Verified: true });
  await dp;
});
