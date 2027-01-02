// test/e2e/electron.spec.js —— Playwright Electron 驱动（LSM_E2E=1）
/* [v15.0.1 修复] test/expect 仅由 @playwright/test 导出——原从 playwright 包解构恒为 undefined，
   e2e 此前一次都没有真正跑起来过（TypeError: test is not a function → No tests found） */
const { test, expect, _electron } = require('@playwright/test');
const path = require('path'), os = require('os'), fs = require('fs');
const net = require('net');
const { waitSwControl } = require('./pwa-helpers.js');   /* [N127 R272/R276] PWA SW 控制等待 */
function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
/* E2E 每次启动都是全新临时 userData → 空库首启向导必弹，先跳过再继续交互 */
async function dismissWizard(win) {
  const skipBtn = win.locator('#modalLayer [data-wact="skip"]');
  await expect(skipBtn).toBeVisible();
  await skipBtn.click();
  await expect(win.locator('#modalLayer.open')).toHaveCount(0);
}
/* [N113 R271] Web API 前置断言推广：安全上下文在 Electron 渲染进程必须是 true（file:// 安全源） */
async function assertSecureContext(win) {
  const ok = await win.evaluate(() => typeof window.isSecureContext === 'boolean' && window.isSecureContext);
  expect(ok).toBe(true);
}
/* [N208-B6A/S-06] 设置高级分区在 <details class="s-adv-group"> 内默认收起；操作组内控件前显式展开（模拟用户点击展开） */
async function expandAdvSettings(win) {
  await win.evaluate(() => {
    document.querySelectorAll('details.s-adv-group').forEach(d => { d.open = true; });
  });
}

test('应用启动、导航与命令面板', async () => {
  const app = await _electron.launch({ args: [path.join(__dirname, '..', '..'), '--e2e'],
    env: { ...process.env, LSM_E2E: '1' } });
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  await assertSecureContext(win);
  await expect(win.locator('.brand-name')).toBeVisible();
  /* [v15.0.1] 首启向导是真实用户路径：空库启动必然弹出，先跳过再导航 */
  await dismissWizard(win);
  for (const view of ['dashboard', 'depgraph', 'fed', 'terminals', 'settings', 'services']) {
    await win.click(`.nav-item[data-view="${view}"]`);
    await expect(win.locator(`.nav-item[data-view="${view}"]`)).toHaveClass(/active/);
  }
  /* [N121 R290/E-06] 渲染 DOM 基准：3 次采样各 100 次全量渲染取 p50，断言 ≤ render-budget.json，并归档样本供 calibrate / gen-perf-report 使用 */
  const budgetFile = path.join(__dirname, '..', '..', 'test', 'e2e', 'render-budget.json');
  let renderBudget = 200;
  try { renderBudget = Number(JSON.parse(fs.readFileSync(budgetFile, 'utf8')).budget) || 200; } catch {}
  const renderSamples = [];
  for (let s = 0; s < 3; s++) {
    renderSamples.push(await win.evaluate(async () => {
      const t0 = globalThis.performance.now();
      for (let i = 0; i < 100; i++) window.__lsmRender();   /* 均摊：100 次全量渲染取均值（页面计时器 100µs 步进，单次会塌缩为 0） */
      return (globalThis.performance.now() - t0) / 100;
    }));
  }
  const renderMs = [...renderSamples].sort((a, b) => a - b)[1];
  expect(renderMs).toBeLessThanOrEqual(renderBudget);
  fs.mkdirSync(path.join(__dirname, '..', '..', 'test-results'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '..', '..', 'test-results', 'render-last.json'),
    JSON.stringify({ ms: renderMs, samples: renderSamples, budget: renderBudget, ts: Date.now(), sample: 'services render p50' }));
  await win.keyboard.press('Control+k');
  await expect(win.locator('#palette')).toBeVisible();
  await win.keyboard.press('Escape');
  await app.close();
});
test('e2e 种子创建服务并出现在卡片', async () => {
  const app = await _electron.launch({ args: [path.join(__dirname, '..', '..', 'main.js'), '--e2e'],
    env: { ...process.env, LSM_E2E: '1' } });
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  await assertSecureContext(win);
  await dismissWizard(win);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-e2e-'));
  await win.evaluate(async ({ dir }) => {
    const r = await window.api.e2eSeed({ name: 'e2e-svc', path: dir });
    if (!r.ok) throw new Error(r.error);
    await window.__lsmReload();
  }, { dir });
  await win.click('.nav-item[data-view="services"]');
  await expect(win.locator('.card', { hasText: 'e2e-svc' })).toBeVisible();
  /* 编辑器抽屉 */
  await win.locator('.card', { hasText: 'e2e-svc' }).locator('[data-action="edit"]').click();
  await expect(win.locator('.drawer')).toBeVisible();
  await win.locator('.drawer [data-dact="close"]').click();
  /* 自检弹窗（设置页）：标题随 system 语言（zh-CN/en）变化，CI runner 常见 en-US */
  await win.click('.nav-item[data-view="settings"]');
  /* [N74 + N208/S-06] 模板闭合回归与高级区折叠：所有 settings-section 在 .settings-page 内且不被 .settings-row 吞并；S-06 高级组默认收起 */
  const collapsedGroups = await win.locator('details.s-adv-group:not([open])').count();
  expect(collapsedGroups).toBeGreaterThanOrEqual(2);
  const settingsTree = await win.evaluate(() => {
    const page = document.querySelector('.settings-page');
    if (!page) return null;
    const sections = [...document.querySelectorAll('.settings-section')];
    return {
      total: sections.length,
      insidePage: sections.filter(s => page.contains(s)).length,
      nestedInRow: sections.filter(s => s.closest('.settings-row')).length,
      inAdvGroup: sections.filter(s => s.closest('details.s-adv-group')).length,
    };
  });
  expect(settingsTree).not.toBeNull();
  expect(settingsTree.total).toBeGreaterThan(0);
  expect(settingsTree.insidePage).toBe(settingsTree.total);
  expect(settingsTree.nestedInRow).toBe(0);
  expect(settingsTree.inAdvGroup).toBeGreaterThan(0);
  await expandAdvSettings(win);   /* 展开高级组后再测组内 market/selfcheck 控件（模拟真实用户展开） */
  /* [N63 R268/R280] 镜像巡检 UI 可见（选择器与文案语言无关） */
  await expect(win.locator('[data-settings="market.mirrors"]')).toBeVisible();
  await expect(win.locator('label.switch:has([data-settings="market.watch"])')).toBeVisible();
  await expect(win.locator('[data-action="market-mirror-check"]')).toBeVisible();
  await expect(win.locator('[data-action="market-quarantine-refresh"]')).toBeVisible();
  await win.click('[data-action="selfcheck"]');
  await expect(win.locator('.modal', { hasText: /环境自检|Environment Self-check/ })).toBeVisible();
  await app.close();
});

/* [N127 R272/R276] PWA 离线队列端到端 + 批量审批（headless CI 兼容）：
   主 Electron 应用起 LAN 服务（固定 hex token/PIN/ops），第二个最小 Electron 壳加载 PWA 页
   （复用 Electron 自带 Chromium，不依赖 Playwright 额外浏览器安装）：
   停用 LAN 服务模拟断网 POST api/agent → SW 入队 202 + IndexedDB lsm-ops-queue 条目 → 恢复在线 drain 清空且服务端置 rejected；
   再验证单条两击确认与“全部批准”批量批准（prune-logs 安全动作）。 */
test('PWA 离线队列与 headless 批量审批', async () => {
  test.setTimeout(150000);
  const port = await getFreePort();
  const token = 'e2e0abc12345';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-e2e-pwa-'));
  const app = await _electron.launch({ args: [path.join(__dirname, '..', '..'), '--e2e'],
    env: { ...process.env, LSM_E2E: '1' } });
  let pwaApp;
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    const seeded = await win.evaluate(async ({ port, token, dir }) => {
      const settings = await window.api.saveSettings({ lan: { enabled: true, port, token, ops: true, https: false, rpIdMode: 'ip' } });
      const pin = await window.api.lanSetPin('1234');
      const svc = await window.api.e2eSeed({ name: 'pwa-svc', path: dir });
      const props = await window.api.e2eSeedProposals({ n: 6, action: 'prune-logs' });
      const list = ((await window.api.agentProposals()) || {}).items || [];
      return { settingsOk: !!(settings && settings.ok), pin, svc, props,
        pending: (Array.isArray(list) ? list : []).filter(p => p.status === 'pending').map(p => p.id) };
    }, { port, token, dir });
    expect(seeded.settingsOk).toBe(true);
    expect(seeded.pin.ok).toBe(true);
    expect(seeded.svc.ok).toBe(true);
    expect(seeded.props.n).toBe(6);
    expect(seeded.pending.length).toBe(6);
    const base = `http://127.0.0.1:${port}/t/${token}/`;
    await expect.poll(async () => {
      try { const r = await fetch(base + 'api/status'); return r.status; } catch { return 0; }
    }, { timeout: 15000 }).toBe(200);

    pwaApp = await _electron.launch({ args: [path.join(__dirname, 'pwa-window-main.js')],
      env: { ...process.env, LSM_E2E: '1', LSM_E2E_PWA_URL: base, LSM_E2E_PWA_DATA: path.join(dir, 'pwa-userdata') } });
    const page = await pwaApp.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    const sw = await waitSwControl(page);
    expect(sw.ok).toBe(true);
    await page.waitForFunction(() => Array.isArray(window.PENDING_IDS) && window.PENDING_IDS.length === 6);

    const queueItems = () => page.evaluate(() => new Promise((res, rej) => {
      const r = globalThis.indexedDB.open('lsm-ops-queue', 1);
      r.onupgradeneeded = () => { try { r.result.createObjectStore('ops', { autoIncrement: true }); } catch { /* 已存在 */ } };
      r.onsuccess = () => {
        try {
          const db = r.result;
          const g = db.transaction('ops', 'readonly').objectStore('ops').getAll();
          g.onsuccess = () => res(g.result || []);
          g.onerror = () => rej(g.error);
        } catch (e) { rej(e); }
      };
      r.onerror = () => rej(r.error);
    }));

    /* 离线（LAN 服务停用模拟网络不可达）：POST api/agent 由 SW 入队（202 queued + IndexedDB 条目） */
    const lanUp = async () => {
      try { const r = await fetch(base + 'api/status'); return r.status; } catch { return 0; }
    };
    await win.evaluate(() => window.api.saveSettings({ lan: { enabled: false } }));
    await expect.poll(lanUp, { timeout: 10000 }).toBe(0);
    const targetId = seeded.pending[0];
    const offRes = await page.evaluate(async (id) => {
      const r = await fetch('api/agent', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, approve: false, confirm: true, pin: '1234' }) });
      return { status: r.status, body: await r.json() };
    }, targetId);
    expect(offRes.status).toBe(202);
    expect(offRes.body).toEqual({ ok: false, queued: true });
    await expect.poll(async () => (await queueItems()).length, { timeout: 10000 }).toBe(1);
    const queued = (await queueItems())[0];
    expect(queued.url).toBe('api/agent');
    expect(queued.body.id).toBe(targetId);

    /* 恢复在线 + drain：队列清空，服务端拒绝该提案（状态 rejected，待审批不再包含） */
    await win.evaluate(({ port, token }) => window.api.saveSettings({ lan: { enabled: true, port, token, ops: true } }), { port, token });
    await expect.poll(lanUp, { timeout: 15000 }).toBe(200);
    await page.evaluate(() => { const c = globalThis.navigator.serviceWorker.controller; if (c) c.postMessage({ type: 'drain' }); });
    await expect.poll(async () => (await queueItems()).length, { timeout: 15000 }).toBe(0);
    await expect.poll(async () => win.evaluate(async (id) => {
      const list = ((await window.api.agentProposals()) || {}).items || [];
      const it = (Array.isArray(list) ? list : []).find(p => p.id === id);
      return it ? it.status : 'gone';
    }, targetId), { timeout: 15000 }).toBe('rejected');
    await expect.poll(() => page.evaluate(() => window.PENDING_IDS.length), { timeout: 10000 }).toBe(5);

    /* 单条两击确认（arm → confirm）→ 待审批 5→4；随后“全部批准”两击清空 */
    await page.fill('#lanPin', '1234');
    const firstBtn = page.locator('#props [data-pa="ok"]').first();
    await expect(firstBtn).toBeVisible();
    await firstBtn.click();
    await firstBtn.click();
    await expect.poll(() => page.evaluate(() => window.PENDING_IDS.length), { timeout: 10000 }).toBe(4);
    const batchBtn = page.locator('#approveAllBtn');
    await expect(batchBtn).toBeVisible();
    await batchBtn.click();
    await batchBtn.click();
    await expect.poll(() => page.evaluate(() => window.PENDING_IDS.length), { timeout: 15000 }).toBe(0);
    await expect.poll(async () => win.evaluate(async () => {
      const list = ((await window.api.agentProposals()) || {}).items || [];
      return (Array.isArray(list) ? list : []).filter(p => p.status === 'pending').length;
    }), { timeout: 10000 }).toBe(0);
  } finally {
    try { if (pwaApp) await pwaApp.close(); } catch {}
    try { await app.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

/* ================= N158 扩充桌面 GUI 关键旅程 E2E（全部选择器经源码核实，跨平台通用，CI 三平台执行） ================= */
function makeJourneyApp(extraEnv = {}) {
  return _electron.launch({
    args: [path.join(__dirname, '..', '..'), '--e2e'],
    env: { ...process.env, LSM_E2E: '1', ...extraEnv },
  });
}

test('旅程-编辑抽屉修改名称/备注/命令并保存到后端持久化', async () => {
  test.setTimeout(60000);
  const app = await makeJourneyApp();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-e2e-edit-'));
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await dismissWizard(win);
    const seeded = await win.evaluate(async ({ dir }) => {
      const r = await window.api.e2eSeed({ name: 'e2e-edit-before', path: dir, note: 'orig-note' });
      await window.__lsmReload();
      return r;
    }, { dir });
    expect(seeded.ok).toBe(true);
    await win.click('.nav-item[data-view="services"]');
    const card = win.locator('.card', { hasText: 'e2e-edit-before' });
    await expect(card).toBeVisible();
    await card.locator('[data-action="edit"]').click();
    await expect(win.locator('.drawer')).toBeVisible();
    await win.locator('.drawer input[data-field="name"]').fill('e2e-edit-after');
    await win.locator('.drawer textarea[data-field="note"]').fill('NOTE_FROM_GUI_N158');
    await win.locator('.drawer [data-cmdfield="cmd"]').first().fill('echo edited-via-gui');
    await win.locator('.drawer [data-dact="save"]').click();
    await expect(win.locator('.card', { hasText: 'e2e-edit-after' })).toBeVisible({ timeout: 15000 });
    const persisted = await win.evaluate(async () => {
      const d = await window.api.getData();
      const s = d.services.find(x => x.name === 'e2e-edit-after');
      return s ? { name: s.name, note: s.note, cmd: (s.commands[0] || {}).cmd } : null;
    });
    expect(persisted).not.toBeNull();
    expect(persisted.note).toBe('NOTE_FROM_GUI_N158');
    expect(persisted.cmd).toBe('echo edited-via-gui');
  } finally {
    try { await app.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('旅程-点击卡片启动内嵌服务自动开日志面板见真实 stdout 再顶部停止恢复', async () => {
  test.setTimeout(90000);
  const app = await makeJourneyApp();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-e2e-log-'));
  const scriptPath = path.join(dir, 'emit-mark.js');
  fs.writeFileSync(scriptPath, "console.log('LSM_E2E_STDOUT_MARK_9527'); setTimeout(() => {}, 120000);\n", 'utf8');
  let svcId = null;
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await dismissWizard(win);
    const r = await win.evaluate(async ({ dir, scriptPath }) => {
      await window.api.saveSettings({ launchMode: 'embedded' });
      const s = await window.api.e2eSeed({
        name: 'e2e-log-run', path: dir,
        commands: [{ id: 'cmd-log-1', name: 'run-mark', cmd: 'node "' + scriptPath + '"', cmdType: 'npm', enabled: true, exec: 'and' }],
        health: { type: 'none', port: '', path: '/', interval: 5, timeout: 120, pluginName: '' },
      });
      await window.__lsmReload();
      const d = await window.api.getData();
      const sv = d.services.find(x => x.name === 'e2e-log-run');
      return { ok: s && s.ok !== false, id: sv && sv.id };
    }, { dir, scriptPath });
    expect(r.id).toBeTruthy();
    svcId = r.id;
    await win.click('.nav-item[data-view="services"]');
    const card = win.locator(`.card[data-id="${svcId}"]`);
    await expect(card).toBeVisible();
    await card.locator('[data-action="launch"]').click();
    await expect(win.locator('#logpanel')).toBeVisible({ timeout: 10000 });
    // 1) 端到端进程 stdout 经主进程日志链捕获并可由渲染进程 IPC 读回（跨平台与渲染模式无关的真实断言）
    await expect.poll(async () => {
      return await win.evaluate(async id => JSON.stringify(await window.api.getLogs(id)), svcId);
    }, { timeout: 20000 }).toContain('LSM_E2E_STDOUT_MARK_9527');
    // 2) 面板已渲染终端视图或日志视图容器；若日志文本模式切换按钮可用则切到文本模式再断言面板文本包含标记
    await expect(win.locator('#logpanel .term-host, #logpanel .log-body, #logpanel .log-pane').first()).toBeVisible({ timeout: 10000 });
    const modeLogBtn = win.locator('[data-lmode="log"]');
    if (await modeLogBtn.count() && await modeLogBtn.first().isVisible()) {
      await modeLogBtn.first().click();
      await expect(win.locator('#logpanel')).toContainText('LSM_E2E_STDOUT_MARK_9527', { timeout: 10000 });
    }
    // R296：e2e:benchLogs 内存日志环钩子经真实 Electron IPC 写入并可由 getLogs 读回（含返回 n 上限钳制 5000）
    const bench = await win.evaluate(async () => {
      const r = await window.api.e2eBenchLogs({ n: 120, serviceId: 'e2e-bench-ring-1' });
      const logs = ((await window.api.getLogs('e2e-bench-ring-1')) || {}).items || [];
      const capped = await window.api.e2eBenchLogs({ n: 99999, serviceId: 'e2e-bench-ring-cap' });
      const capLogs = ((await window.api.getLogs('e2e-bench-ring-cap')) || {}).items || [];
      return {
        ok: !!(r && r.ok), n: r && r.n, count: logs.length,
        hasBench: logs.some(x => String((x && x.text) || '').includes('[bench] line 0')),
        capN: capped && capped.n, capCount: capLogs.length,
      };
    });
    expect(bench.ok).toBe(true);
    expect(bench.n).toBe(120);
    expect(bench.count).toBe(120);
    expect(bench.hasBench).toBe(true);
    expect(bench.capN).toBe(5000);
    expect(bench.capCount).toBeGreaterThan(0);
    // 顶部停止按钮真实 GUI 停止服务（先断言按钮随状态同步变为可用，再点击）
    await expect(win.locator('[data-action="stop-all"]')).toBeEnabled({ timeout: 10000 });
    await win.locator('[data-action="stop-all"]').click();
    await expect(win.locator(`.card[data-id="${svcId}"] [data-action="launch"]`)).toBeVisible({ timeout: 15000 });
  } finally {
    try {
      const win = app.windows()[0];
      if (win) await win.evaluate(async id => { try { await window.api.stopService(id); } catch {} }, svcId);
    } catch {}
    try { await app.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('旅程-搜索框过滤、状态筛选 chips 与网格/列表布局切换实时生效', async () => {
  test.setTimeout(60000);
  const app = await makeJourneyApp();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-e2e-flt-'));
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await dismissWizard(win);
    await win.evaluate(async ({ dir }) => {
      await window.api.e2eSeed({ name: 'alpha-search-svc', path: dir, tags: ['grpA'] });
      await window.api.e2eSeed({ name: 'beta-other-svc', path: dir, tags: ['grpB'] });
      await window.__lsmReload();
    }, { dir });
    await win.click('.nav-item[data-view="services"]');
    await expect(win.locator('.card', { hasText: 'alpha-search-svc' })).toBeVisible();
    const q = win.locator('input[data-bind="query"]');
    await q.fill('alpha-search');
    await expect(win.locator('.card', { hasText: 'alpha-search-svc' })).toBeVisible();
    await expect(win.locator('.card', { hasText: 'beta-other-svc' })).toHaveCount(0);
    await q.fill('');
    await expect(win.locator('.card', { hasText: 'beta-other-svc' })).toBeVisible();

    await win.locator('[data-filter="stopped"]').click();
    await expect(win.locator('[data-filter="stopped"]')).toHaveClass(/active/);
    await win.locator('[data-filter="all"]').click();
    await expect(win.locator('[data-filter="all"]')).toHaveClass(/active/);

    await win.locator('[data-layout="list"]').click();
    await expect(win.locator('#svcHost .row').first()).toBeVisible();
    await expect(win.locator('#svcHost .card')).toHaveCount(0);
    await win.locator('[data-layout="grid"]').click();
    await expect(win.locator('#svcHost .card').first()).toBeVisible();
  } finally {
    try { await app.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('旅程-归档至已归档列表再恢复、删除确认先取消后确认完整闭环', async () => {
  test.setTimeout(60000);
  const app = await makeJourneyApp();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-e2e-arch-'));
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await dismissWizard(win);
    await win.evaluate(async ({ dir }) => {
      await window.api.e2eSeed({ name: 'e2e-archive-life', path: dir });
      await window.__lsmReload();
    }, { dir });
    await win.click('.nav-item[data-view="services"]');
    await expect(win.locator('.card', { hasText: 'e2e-archive-life' })).toBeVisible();

    await win.locator('.card', { hasText: 'e2e-archive-life' }).locator('[data-action="more"]').click();
    await expect(win.locator('.popover-menu')).toBeVisible();
    await win.locator('.popover-menu .menu-item', { hasText: /归档服务|Archive service/ }).click();
    await expect(win.locator('.card', { hasText: 'e2e-archive-life' })).toHaveCount(0);

    await win.click('.nav-item[data-view="archive"]');
    await expect(win.locator('.nav-item[data-view="archive"]')).toHaveClass(/active/);
    const archRow = win.locator('.row', { hasText: 'e2e-archive-life' });
    await expect(archRow).toBeVisible();
    await archRow.locator('[data-action="restore"]').click();

    await win.click('.nav-item[data-view="services"]');
    await expect(win.locator('.card', { hasText: 'e2e-archive-life' })).toBeVisible({ timeout: 10000 });

    // 删除先点取消验证未删除，再确认删除验证已删除
    for (const choice of ['cancel', 'ok']) {
      await win.locator('.card', { hasText: 'e2e-archive-life' }).locator('[data-action="more"]').click();
      await win.locator('.popover-menu .menu-item', { hasText: /删除服务|Delete service/ }).click();
      await expect(win.locator('#modalLayer .modal')).toBeVisible();
      await win.locator(`#modalLayer [data-act="${choice}"]`).click();
      await expect(win.locator('#modalLayer.open')).toHaveCount(0);
      if (choice === 'cancel') {
        await expect(win.locator('.card', { hasText: 'e2e-archive-life' })).toBeVisible();
      } else {
        await expect(win.locator('.card', { hasText: 'e2e-archive-life' })).toHaveCount(0);
      }
    }
    const remaining = await win.evaluate(async () => (await window.api.getData()).services.filter(s => s.name === 'e2e-archive-life').length);
    expect(remaining).toBe(0);
  } finally {
    try { await app.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('旅程-设置切换中英文语言实时改变界面文案并持久化到 settings', async () => {
  test.setTimeout(60000);
  const app = await makeJourneyApp();
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await dismissWizard(win);
    await win.evaluate(async () => { await window.api.saveSettings({ language: 'zh-CN' }); await window.__lsmReload(); });
    await win.click('.nav-item[data-view="settings"]');
    await expandAdvSettings(win);
    const sel = win.locator('select[data-settings="language"]');
    await expect(sel).toBeVisible();
    await sel.selectOption('en');
    await expect(sel).toHaveValue('en');
    await expect(win.locator('.nav-item[data-view="services"]')).toContainText('Services');
    await win.click('.nav-item[data-view="services"]');
    await expect(win.locator('input[data-bind="query"]')).toHaveAttribute('placeholder', /Search/);
    const langEn = await win.evaluate(async () => (await window.api.getData()).settings.language);
    expect(langEn).toBe('en');

    await win.click('.nav-item[data-view="settings"]');

    await expandAdvSettings(win);
    await win.locator('select[data-settings="language"]').selectOption('zh-CN');
    await expect(win.locator('.nav-item[data-view="services"]')).toContainText('服务');
    const langZh = await win.evaluate(async () => (await window.api.getData()).settings.language);
    expect(langZh).toBe('zh-CN');
  } finally {
    try { await app.close(); } catch {}
  }
});

test('旅程-LAN 恢复码生成/一次性展示/收起、passkey 行内改名与仪表盘 SLO 面板真实可达', async () => {
  test.setTimeout(90000);
  const app = await makeJourneyApp();
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await dismissWizard(win);
    await win.evaluate(async () => { await window.api.saveSettings({ language: 'zh-CN' }); await window.__lsmReload(); });
    await win.click('.nav-item[data-view="settings"]');
    await expandAdvSettings(win);

    // R249：真实点击生成 -> 确认弹窗 -> 5 组一次性码上屏且后端存的是 scrypt 哈希而非明文
    const genBtn = win.locator('button[data-action="lan-gen-recovery"]');
    await expect(genBtn).toBeVisible();
    await genBtn.click();
    await expect(win.locator('#modalLayer [data-act="ok"]')).toBeVisible();
    await win.locator('#modalLayer [data-act="ok"]').click();
    await expect(win.locator('#lanRecoveryBox pre')).toBeVisible({ timeout: 15000 });
    const shown = await win.locator('#lanRecoveryBox pre').innerText();
    const lines = shown.trim().split(/\r?\n/).filter(Boolean);
    expect(lines.length).toBe(5);
    for (const ln of lines) expect(ln).toMatch(/^[0-9a-f]{10}-[0-9a-f]{10}$/);
    const lanPersisted = await win.evaluate(async () => ((await window.api.getData()).settings.lan || {}).recovery || []);
    expect(lanPersisted.length).toBe(5);
    expect(lanPersisted.every(e => e.hash && !shown.includes(e.hash))).toBe(true);

    await win.locator('button[data-action="lan-hide-recovery"]').click();
    await expect(win.locator('#lanRecoveryBox pre')).toHaveCount(0);
    expect((await win.locator('#lanRecoveryBox').innerText()).trim()).toBe('');

    // R297：写入一条测试 passkey 元数据 -> 设置页凭据列表渲染 -> 行内改名经桥保存并刷新
    await win.evaluate(async () => {
      await window.api.saveSettings({ lan: { bioCreds: [{ credentialId: 'e2e-cred-1', name: 'E2E密钥', signCount: 2, ts: Date.now() }] } });
      await window.__lsmReload();
    });
    await win.click('.nav-item[data-view="settings"]');
    await expandAdvSettings(win);
    const nameInput = win.locator('#bioCredBox input[data-bio-name="e2e-cred-1"]');
    await expect(nameInput).toBeVisible({ timeout: 10000 });
    await expect(nameInput).toHaveValue('E2E密钥');
    await nameInput.fill('已改名密钥');
    await win.locator('#bioCredBox button[data-action="bio-cred-rename"][data-cid="e2e-cred-1"]').click();
    await expect(win.locator('#bioCredBox input[data-bio-name="e2e-cred-1"]')).toHaveValue('已改名密钥', { timeout: 10000 });

    // R189：仪表盘 SLO 面板挂载并消费 sloGet 渲染（有健康样本或空态提示），刷新按钮可用
    await win.click('.nav-item[data-view="dashboard"]');
    const sloBox = win.locator('#sloBox');
    await expect(sloBox.locator('[data-action="slo-refresh"]')).toBeVisible({ timeout: 10000 });
    await expect(sloBox).toContainText('可用性（SLO）');
    await sloBox.locator('[data-action="slo-refresh"]').click();
    await expect(sloBox).toContainText('可用性（SLO）');
  } finally {
    /* 有界优雅关闭 + 进程兜底终止，避免 Electron 窗口/context close 偶发挂起拖垮测试预算或遗留僵尸进程 */
    try { await Promise.race([app.close(), new Promise(r => setTimeout(r, 6000))]); } catch {}
    try {
      const proc = app.process();
      if (proc && proc.exitCode === null && proc.signalCode === null) proc.kill();
    } catch {}
  }
});

test('更新中心：Update 胶囊、悬停 Release Notes、详情/进度/Ready 弹窗、Restart dryRun 计划与 Skip 隐藏', async () => {
  test.setTimeout(90000);
  const http = require('http');
  const crypto = require('crypto');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-upd-e2e-'));
  const payload = Buffer.concat([Buffer.from('PK\x03\x04 portable-e2e-payload-'), crypto.randomBytes(12 * 1024 * 1024)]);   /* 12MB 使 MB 一位小数进度标签呈现实数 */
  const sha = crypto.createHash('sha256').update(payload).digest('hex');
  const sumsText = `${sha}  OpsDeck-win.zip\n`;

  const server = http.createServer((req, res) => {
    if (req.url === '/pkg.zip') {
      // 分 5 块间隔 120ms 发送，保证真实流式下载在 E2E 中可稳定观测到下载中 spinner 与进度态
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) });
      const step = Math.ceil(payload.length / 5);
      let sent = 0;
      const timer = setInterval(() => {
        if (res.writableEnded || res.destroyed) { clearInterval(timer); return; }
        const next = payload.subarray(sent, Math.min(payload.length, sent + step));
        sent += step;
        if (next.length) res.write(next);
        if (sent >= payload.length) { clearInterval(timer); res.end(); }
      }, 120);
      res.on('close', () => clearInterval(timer));
      return;
    }
    if (req.url === '/SHA256SUMS') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': String(Buffer.byteLength(sumsText)) });
      res.end(sumsText);
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;

  const mockPath = path.join(tmp, 'mock-release.json');
  fs.writeFileSync(mockPath, JSON.stringify({
    tag_name: 'v99.4.2', published_at: '2026-12-14T08:00:00Z',
    html_url: 'https://github.com/Aber2210/opsdeck/releases/tag/v99.4.2',
    body: '## New Features\n- Conversation actions now support undo and redo\n- A reminder card is shown when a workflow is paused\n\n## Bug Fixes\n- Fixed crash on startup\n',
    assets: [
      { name: 'OpsDeck-win.zip', url: `http://127.0.0.1:${port}/pkg.zip`, size: payload.length },
      { name: 'SHA256SUMS', url: `http://127.0.0.1:${port}/SHA256SUMS`, size: Buffer.byteLength(sumsText) },
    ],
  }), 'utf8');

  const shotDir = path.join(__dirname, '..', '..', 'test-results', 'update-center');
  fs.mkdirSync(shotDir, { recursive: true });

  const app = await _electron.launch({
    args: [path.join(__dirname, '..', '..'), '--e2e'],
    env: Object.assign({}, process.env, {
      LSM_E2E: '1', LSM_UPDATE_MOCK_RELEASE: mockPath, LSM_UPDATE_DRY_RUN: '1',
    }),
  });
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await dismissWizard(win);
    await win.click('.nav-item[data-view="settings"]');
    await expandAdvSettings(win);
    await win.locator('select[data-settings="language"]').selectOption('en');
    await expect(win.locator('.nav-item[data-view="services"]')).toContainText('Services');
    // 显式允许测试本地回环 HTTP 下载（仅本 E2E 临时库；生产默认 ssrf.allowPrivate=false 不变）
    await win.evaluate(async () => {
      const d = await window.api.getData();
      await window.api.saveSettings({ ssrf: Object.assign({}, d.settings.ssrf || {}, { allowPrivate: true }) });
    });

    // [N172] 左上角品牌矢量 Logo 真实加载断言（非占位 emoji）
    const brandLogo = win.locator('.brand-logo img.brand-logo-svg');
    await expect(brandLogo).toBeVisible();
    await expect(brandLogo).toHaveAttribute('src', './assets/brand/logo-mark.svg');
    expect(await brandLogo.evaluate(el => el.complete && el.naturalWidth > 0)).toBe(true);

    // 手动检查触发详情弹窗并点亮左上 Update 胶囊
    await win.evaluate(() => window.api.centerCheckUpdate({ manual: true }));
    const layer = win.locator('.uc-modal-layer');
    const dialog = win.locator('.uc-dialog[role="dialog"]');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('data-mode', 'details');
    const pill = win.locator('[data-role="update-pill"]');
    await expect(pill).toBeVisible();
    await expect(pill).toHaveText('Update');

    // 关闭自动弹出的详情窗，悬停胶囊核对图1 Release Notes 卡片并截图
    await win.locator('[data-action="close"]').click();
    await expect(layer).toBeHidden();
    await pill.hover();
    const hoverCard = win.locator('.uc-hover-card');
    await expect(hoverCard).toBeVisible();
    await expect(hoverCard).toContainText('v99.4.2 Release Notes');
    await expect(hoverCard).toContainText('December 14, 2026');
    await expect(hoverCard).toContainText('New Features');
    await expect(hoverCard).toContainText('Conversation actions now support undo and redo');
    await win.waitForTimeout(150);
    await win.screenshot({ path: path.join(shotDir, 'update-01-hover-notes.png'), clip: { x: 0, y: 0, width: 520, height: 480 } });

    // 点击胶囊重新打开详情弹窗：核对按钮文案、GitHub 按钮存在与截图（图2）
    await pill.click();
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('data-mode', 'details');
    await expect(dialog).toContainText('New version');
    await expect(dialog).toContainText('Automatically download and install updates next time');
    for (const label of ['GitHub', 'Skip this version', 'Later', 'Download update']) {
      await expect(dialog.getByRole('button', { name: label, exact: true })).toBeVisible();
    }
    const tileImg = dialog.locator('.uc-brand-tile img.uc-brand-tile-img');
    await expect(tileImg).toHaveAttribute('src', './assets/brand/logo-mark.svg');
    await expect.poll(() => tileImg.evaluate(el => el.complete && el.naturalWidth > 0), { timeout: 10000 }).toBe(true);   /* [N206/AGENTS §3] 断言目标不变（解码完成且 naturalWidth>0），改有界轮询消除慢解码瞬态竞态 */
    await win.waitForTimeout(280);   /* 等 160ms 入场动画完全结束，截取稳态不透明弹窗 */
    await win.screenshot({ path: path.join(shotDir, 'update-02-details.png') });

    // 点击 Download update -> 进度弹窗（图3）与左上旋转徽章（图4）
    await dialog.getByRole('button', { name: 'Download update', exact: true }).click();
    await expect(dialog).toHaveAttribute('data-mode', 'progress');
    await expect(dialog).toContainText('Download progress');
    await expect(dialog.getByRole('button', { name: 'Download in background', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Cancel download', exact: true })).toBeVisible();
    await expect(win.locator('[data-role="update-spinner"]')).toBeVisible();
    await expect(pill).toHaveCount(0);
    await expect(dialog.locator('.uc-progress-label')).toHaveText(/[1-9]\d*\.\dMB \/ /, { timeout: 3000 }).catch(() => {});   /* 尽量截到真实已下载 MB/总 MB 非零进度（若极快已完成则忽略超时继续 ready 流程） */
    await win.waitForTimeout(120);
    await win.screenshot({ path: path.join(shotDir, 'update-03-progress.png') });

    // 下载完成 -> 自动弹图5 ready 弹窗，左上恢复 Update 胶囊
    await expect(dialog).toHaveAttribute('data-mode', 'ready', { timeout: 20000 });
    await expect(dialog).toContainText('v99.4.2 is ready');
    await expect(dialog.getByRole('button', { name: 'Later', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Restart to update', exact: true })).toBeVisible();
    await expect(pill).toBeVisible();
    await expect(pill).toHaveText('Update');
    await win.screenshot({ path: path.join(shotDir, 'update-04-ready.png') });

    // Restart to update（dryRun）：不退出宿主，真实落盘外部 helper plan JSON
    await dialog.getByRole('button', { name: 'Restart to update', exact: true }).click();
    await expect(win.locator('body')).toContainText('Update plan generated (dry run)', { timeout: 10000 });
    const userDataDir = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const planDir = path.join(userDataDir, 'update-center');
    let planFiles = [];
    for (let i = 0; i < 20; i++) {
      planFiles = fs.existsSync(planDir) ? fs.readdirSync(planDir).filter(n => /^update-plan-.*\.json$/.test(n)) : [];
      if (planFiles.length) break;
      await new Promise(r => setTimeout(r, 100));
    }
    expect(planFiles.length).toBeGreaterThan(0);
    const planJson = JSON.parse(fs.readFileSync(path.join(planDir, planFiles[0]), 'utf8'));
    expect(planJson.zipPath).toBeTruthy();
    expect(fs.existsSync(planJson.zipPath)).toBe(true);
    expect(fs.existsSync(path.join(planDir, path.basename(planFiles[0])))).toBe(true);
    expect(win.isClosed()).toBe(false);   /* [N171] Playwright Page 无 toBeClosed matcher，用 isClosed() 布尔断言 */

    // 再验证 ready 后点胶囊可重看 ready 弹窗，以及重新手动检查可查出并 Skip 隐藏
    await win.locator('.uc-dialog [data-action="close"]').click();
    await expect(layer).toBeHidden();
    await pill.click();
    await expect(dialog).toHaveAttribute('data-mode', 'ready');
    await dialog.getByRole('button', { name: 'Later', exact: true }).click();
    await expect(layer).toBeHidden();
  } finally {
    try { await app.close(); } catch {}
    try { server.close(); } catch {}
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('数据存储位置设置：当前隔离路径与三按钮展示、自定义复制写隔离指针不重启宿主、恢复默认弹窗取消保留与确认清除', async () => {
  const app = await _electron.launch({ args: [path.join(__dirname, '..', '..'), '--e2e'],
    env: { ...process.env, LSM_E2E: '1' } });
  let tmpTargetBase = null, userDataDir = '';
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await dismissWizard(win);
    await win.click('.nav-item[data-view="settings"]');
    await expandAdvSettings(win);
    await expect(win.locator('[data-action="change-data-dir"]')).toBeVisible();
    await expect(win.locator('[data-action="reset-data-dir"]')).toBeVisible();
    await expect(win.locator('[data-action="open-userdata"]')).toBeVisible();

    userDataDir = await app.evaluate(({ app: a }) => a.getPath('userData'));
    expect(path.resolve(userDataDir).startsWith(path.resolve(os.tmpdir()) + path.sep)).toBe(true);
    const d0 = await win.evaluate(async () => window.api.getData());
    expect(d0.dataDirInfo && d0.dataDirInfo.mode).toBe('headless');
    expect(d0.dataDirInfo.dir).toBe(userDataDir);

    fs.mkdirSync(path.join(userDataDir, 'icons'), { recursive: true });
    fs.writeFileSync(path.join(userDataDir, 'icons', 'dd-e2e-marker.txt'), 'ICON-MARKER');
    tmpTargetBase = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-dd-e2e-target-'));
    const targetDir = path.join(tmpTargetBase, 'custom-data');
    const rSet = await win.evaluate(async (t) => window.api.saveSettings({ dataDir: { action: 'set', path: t, copyData: true, restart: true } }), targetDir);
    expect(rSet.ok).toBe(true);
    expect(rSet.dataDirChange && rSet.dataDirChange.ok).toBe(true);
    expect(rSet.dataDirChange.restarting).toBe(false);   /* HEADLESS scheduleRelaunch=null，绝不重启/退出测试宿主 */
    expect(rSet.dataDirChange.needRestart).toBe(true);
    expect(win.isClosed()).toBe(false);

    expect(fs.readFileSync(path.join(targetDir, 'icons', 'dd-e2e-marker.txt'), 'utf8')).toBe('ICON-MARKER');
    expect(fs.existsSync(path.join(targetDir, 'data.json'))).toBe(true);
    const ptrFile = path.join(userDataDir, 'data-location.json');
    expect(fs.existsSync(ptrFile)).toBe(true);   /* 指针写在 E2E 隔离 userData 内，绝不写真实系统 profile */
    expect(JSON.parse(fs.readFileSync(ptrFile, 'utf8')).dataDir).toBe(path.resolve(targetDir));
    const settingsAfter = await win.evaluate(async () => (await window.api.getData()).settings);
    expect(Object.prototype.hasOwnProperty.call(settingsAfter, 'dataDir')).toBe(false);

    // 切视图触发重渲染后点击「恢复默认」：弹窗展示确认 → 取消则保留自定义指针
    await win.click('.nav-item[data-view="services"]');
    await win.click('.nav-item[data-view="settings"]');
    await expandAdvSettings(win);
    await win.locator('[data-action="reset-data-dir"]').click();
    await expect(win.locator('#modalLayer.open [data-modal="data-dir-choice"]')).toBeVisible();
    await expect(win.locator('#ddCopyCheck')).toBeVisible();
    await win.locator('#ddCopyCheck').uncheck();
    await win.locator('#modalLayer [data-act="cancel"]').click();
    await expect(win.locator('#modalLayer.open')).toHaveCount(0);
    expect(fs.existsSync(ptrFile)).toBe(true);

    // 再点「恢复默认」并确定：真实走 UI handler → settings:save → applyDataDirChange 删除指针且宿主存活
    await win.locator('[data-action="reset-data-dir"]').click();
    await expect(win.locator('#modalLayer.open [data-modal="data-dir-choice"]')).toBeVisible();
    await win.locator('#modalLayer [data-act="ok"]').click();
    await expect(win.locator('#modalLayer.open')).toHaveCount(0);
    let removed = false;
    for (let i = 0; i < 40; i++) {
      if (!fs.existsSync(ptrFile)) { removed = true; break; }
      await new Promise(r => setTimeout(r, 100));
    }
    expect(removed).toBe(true);
    expect(win.isClosed()).toBe(false);
  } finally {
    try { await app.close(); } catch {}
    if (tmpTargetBase) { try { fs.rmSync(tmpTargetBase, { recursive: true, force: true }); } catch {} }
  }
});

/* ================= N209 孤儿按钮真实点击 E2E（跨平台 Windows/Ubuntu/macOS，仅末尾追加，不启外部 shell 子进程） ================= */
const N209_I18N = require('../../src/js/i18n-strings.json');

async function closeE2eAppBounded(app) {
  if (!app) return;
  try { await Promise.race([app.close(), new Promise(r => setTimeout(r, 6000))]); } catch {}
  try {
    const proc = app.process();
    if (proc && proc.exitCode === null && proc.signalCode === null) proc.kill();
  } catch {}
}

async function clickSettingsBtnAndReadToast(win, selector, expectedSubstr) {
  await win.evaluate(() => { document.querySelectorAll('#toasts .toast').forEach(n => n.remove()); });
  const btn = win.locator(selector).first();
  await btn.click({ timeout: 20000 });
  const lastToast = win.locator('#toasts .toast').last();
  await expect(lastToast).toContainText(expectedSubstr, { timeout: 10000 });
  return (await lastToast.innerText()).trim();
}

test('N209 孤儿按钮：设置页 cfgsvc 三按钮、config-push-pr 与 plugin-install-lock 真实点击反馈', async () => {
  test.setTimeout(90000);
  const app = await makeJourneyApp();
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await dismissWizard(win);
    /* 固定 zh-CN 文案；显式保持 configRepo.url 为空确保绝不推送任何真实远端 */
    await win.evaluate(async () => {
      const d = await window.api.getData();
      await window.api.saveSettings({ language: 'zh-CN', configRepo: Object.assign({}, (d.settings || {}).configRepo || {}, { url: '' }) });
      await window.__lsmReload();
    });
    const userDataDir = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const plugName = 'n209_e2e_plugin';
    const plugDir = path.join(userDataDir, 'plugins', plugName);
    fs.mkdirSync(plugDir, { recursive: true });
    fs.writeFileSync(path.join(plugDir, 'manifest.json'), JSON.stringify({ name: plugName, version: '1.0.0', main: 'index.js' }), 'utf8');
    fs.writeFileSync(path.join(plugDir, 'index.js'), 'module.exports = {};\n', 'utf8');

    await win.click('.nav-item[data-view="settings"]');
    await expandAdvSettings(win);

    // 1) cfgsvc-test：空库未配置配置服务地址 → 后端 cfgsvc:test 返回 ok:false → 错误 toast
    await clickSettingsBtnAndReadToast(win, 'button[data-action="cfgsvc-test"]', N209_I18N['zh-CN']['cfgsv.errUrl']);
    // 2) cfgsvc-preview：cfgsvcPreview ok:false → showConfigPreview 走 error toast 分支且不打开 modal
    await clickSettingsBtnAndReadToast(win, 'button[data-action="cfgsvc-preview"]', N209_I18N['zh-CN']['cfgsv.errUrl']);
    expect(await win.locator('#modalLayer.open').count()).toBe(0);
    // 3) cfgsvc-push：未配置配置服务 → 错误 toast
    await clickSettingsBtnAndReadToast(win, 'button[data-action="cfgsvc-push"]', N209_I18N['zh-CN']['cfgsv.errUrl']);
    // 4) config-push-pr：configRepo.url 为空 → configPush 立即返回 cf.errUrl 错误 toast（零网络推送）
    await clickSettingsBtnAndReadToast(win, 'button[data-action="config-push-pr"]', N209_I18N['zh-CN']['cf.errUrl']);

    // 5) plugin-install-lock：写入最小只读目录插件（扫描仅读 manifest/TOFU 哈希，不启动插件宿主执行代码）→ rescan → 重展开高级区 → 点击
    const rescanBtn = win.locator('button[data-action="plugins-rescan"]').first();
    await expect(rescanBtn).toBeVisible({ timeout: 8000 });
    await rescanBtn.click();
    const lockSel = `button[data-action="plugin-install-lock"][data-plugin="${plugName}"]`;
    await expect(win.locator(lockSel).first()).toHaveCount(1, { timeout: 15000 });
    await expandAdvSettings(win);   /* rescan 后 reload 重渲染设置页，<details> 可能再次收起，先展开再断言可见 */
    await expect(win.locator(lockSel).first()).toBeVisible({ timeout: 8000 });
    expect(await win.locator('button[data-action="plugin-install-lock"]').count()).toBeGreaterThanOrEqual(1);
    // 无离线 lock 缓存 → installFromLock 返回 { ok:false, error:'no lock' } → 非空错误 toast
    await clickSettingsBtnAndReadToast(win, lockSel, 'no lock');
  } finally {
    await closeE2eAppBounded(app);
  }
});

test('N209 孤儿按钮：日志面板 agent-restore 真实点击返回无备份业务反馈', async () => {
  test.setTimeout(60000);
  const app = await makeJourneyApp();
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await dismissWizard(win);
    const seedName = 'n209-restore-seed';
    const svcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-e2e-n209-r-'));
    const created = await win.evaluate(async ({ seedName, svcDir }) => {
      await window.api.saveSettings({ language: 'zh-CN' });
      const r = await window.api.saveService({
        name: seedName, path: svcDir, type: 'generic',
        commands: [{ label: 'noop', cmd: 'echo n209', enabled: true }],
        autoRestart: { enabled: false },
      });
      await window.__lsmReload();
      const d = await window.api.getData();
      const sv = (d.services || []).find(s => s && s.name === seedName);
      return { ok: !!(r && r.ok !== false), id: sv && sv.id };
    }, { seedName, svcDir });
    expect(created.ok).toBe(true);
    expect(created.id).toBeTruthy();

    /* 通过真实 UI 命令面板打开该服务日志面板 tab（无需启动服务子进程即可让 pane.tab 非空） */
    await win.keyboard.press('Control+k');
    await expect(win.locator('#palette')).toBeVisible({ timeout: 5000 });
    await win.locator('#palette .pal-input').fill('📄 ' + seedName);
    await win.locator('#palette .pal-item', { hasText: '📄 ' + seedName }).first().click();
    await expect(win.locator('#palette')).toHaveCount(0, { timeout: 5000 });
    await expect(win.locator('#logpanel')).toBeVisible({ timeout: 5000 });
    await expect(win.locator('#logpanel')).not.toHaveClass(/collapsed/);
    await expect(win.locator('#logTabs0 .log-tab.active')).toHaveAttribute('data-tab', created.id);

    const restoreBtn = win.locator('button[data-lact="agent-restore"][data-action="agent-restore"]');
    await expect(restoreBtn).toBeVisible({ timeout: 5000 });
    await win.evaluate(() => { document.querySelectorAll('#toasts .toast').forEach(n => n.remove()); });
    await restoreBtn.click();
    const toast = win.locator('#toasts .toast').last();
    await expect(toast).toBeVisible({ timeout: 5000 });
    await expect(toast).toContainText(N209_I18N['zh-CN']['ag.noBackup']);
  } finally {
    await closeE2eAppBounded(app);
  }
});

test('N210-A 126 IPC 统一返回信封契约：真实 Electron window.api 各形状通道均 resolve 带布尔 ok 的对象', async () => {
  test.setTimeout(60000);
  const app = await makeJourneyApp();
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await dismissWizard(win);
    const res = await win.evaluate(async () => {
      const checks = await Promise.all([
        window.api.getData(),
        window.api.getI18n(),
        window.api.alertsHistory(),
        window.api.auditGet(),
        window.api.agentProposals(),
        window.api.syncQueueStatus(),
        window.api.historyGet('__n210_no_such_service__'),
        window.api.loadLogHistory('__n210_no_such_service__'),
        window.api.getLogs('__n210_no_such_service__'),
        window.api.metricsHistory(),
        window.api.centerGetUpdate(),
        window.api.centerCheckUpdate({ manual: false }),
        window.api.selfcheck(),
        window.api.sloGet(),
        window.api.scanTerminals(),
        window.api.stopService('__n210_no_such_service__'),
      ]);
      return checks.map(r => ({
        isObj: !!r && typeof r === 'object' && !Array.isArray(r),
        okType: r && typeof r.ok,
        hasItemsArr: r && Array.isArray(r.items),
        hasServices: r && Array.isArray(r.services),
      }));
    });
    for (let i = 0; i < res.length; i++) {
      expect(res[i].isObj, `channel index ${i} must resolve plain object`).toBe(true);
      expect(res[i].okType, `channel index ${i} must have boolean ok`).toBe('boolean');
    }
    expect(res[0].hasServices).toBe(true);
    for (const idx of [2, 3, 4, 5, 6, 7, 8]) expect(res[idx].hasItemsArr, `list envelope index ${idx}`).toBe(true);
  } finally {
    await closeE2eAppBounded(app);
  }
});
