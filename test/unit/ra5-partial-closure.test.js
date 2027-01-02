/** N200 RA5 独立验收 3 项 partial 补修回归：旧 gh-check 404 不假最新且 {n} 正确插值；quickAdd 同 path 去重与 uv/poetry 准备命令识别；台账 AGENTS §3 完整记录 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const { createUpdateService } = require('../../scripts/update-service.js');

const ROOT = path.join(__dirname, '..', '..');
const readSrc = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

async function importWithStubs(rel, stubs) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-ra5pc-'));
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

test('RA5-P1 updateGhCheck 遇 404 返回 ok:false 非「已是最新」，gh-check 处理器的 st.upLatest 使用 {n} 正确插值', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-ra5gh-'));
  const pkgPath = path.join(tmp, 'package.json');
  fs.writeFileSync(pkgPath, JSON.stringify({ build: { publish: [{ provider: 'github', owner: 'priv', repo: 'repo' }] } }));
  const mkSvc = fetchImpl => createUpdateService({
    getDb: () => ({ settings: { update: { ghToken: '' } } }), t: k => k, app: { getVersion: () => '1.2.3' },
    autoUpdater: null, auditLog: () => {}, resolveEnvValue: v => v, packageJsonPath: pkgPath,
    downloadsDir: () => tmp, fetchFn: fetchImpl,
  });
  try {
    const s404 = mkSvc(async () => ({ status: 404, ok: false }));
    const r404 = await s404.updateGhCheck();
    assert.equal(r404.ok, false, '404 不得返回 ok:true + none:true（私有仓/未授权/无 Release 并非已是最新）');
    assert.ok(!r404.none, '不得返回 none:true 触发已是最新分支');
    assert.match(String(r404.error || ''), /404/);

    const boxes = { ghUpdateBox: { innerHTML: '' } };
    const toasts = [];
    const dlBtn = { disabled: true };
    globalThis.document = {
      getElementById: id => boxes[id] || null,
      querySelector: s => (s === '[data-action="gh-download"]' ? dlBtn : null),
    };
    globalThis.__ra5gh = { r404 };
    const { mod, cleanup } = await importWithStubs('src/js/app-actions-core.js', {
      './ui.js': `export const api = { ghCheckUpdate: async () => globalThis.__ra5gh.r404, centerCheckUpdate: async () => globalThis.__ra5gh.r404 };\nexport const toast = (...a) => globalThis.__ra5gh.toasts.push(a);\nexport const confirmDialog = async () => true;\nexport const promptDialog = async () => null;\nexport const contextMenu = () => {};\nexport const esc = s => String(s ?? '');`,
      './i18n.js': `export const t = (k, p) => { const m = { 'st.upLatest': 'Already latest v{n}' }; let s = m[k] || k; if (p) for (const key of Object.keys(p)) s = s.split('{' + key + '}').join(String(p[key])); return s; };`,
      './store.js': `export const state = { settings: {}, services: [] };\nexport const reload = async () => {};\nexport const svcUrls = () => [];`,
      './components/editor.js': `export const openEditor = () => {};`,
      './views/terminals.js': `export const openTerminalEditor = () => {};`,
      './components/logPanel.js': `export const openAnalysis = () => {};`,
      './app-tools.js': `export const showMigrateWizard = () => {};`,
    });
    try {
      globalThis.__ra5gh.toasts = toasts;
      const h = mod.createCoreActions({});
      await h['gh-check']({});
      assert.ok(boxes.ghUpdateBox.innerHTML.includes('404'), '404 须在 ghUpdateBox 显示真实错误而非已是最新');
      assert.ok(toasts.some(x => x[1] === 'err'), '404 须发 err toast');

      // 200 但确实不更新（版本相同）时 st.upLatest 的 {n} 必须被正确填充
      globalThis.__ra5gh.r404 = { ok: true, latest: '1.2.3', current: '1.2.3', newer: false };
      await h['gh-check']({});
      assert.ok(boxes.ghUpdateBox.innerHTML.includes('1.2.3'), '版本号须填入 upLatest 文案');
      assert.ok(!boxes.ghUpdateBox.innerHTML.includes('{n}'), '不得残留未插值的 {n} 占位符');
    } finally { cleanup(); }
  } finally {
    delete globalThis.document;
    delete globalThis.__ra5gh;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('RA5-P2 quickAdd 同 path 重复条目去重避免命令错绑，isPrepareCommand 覆盖 uv pip install 与 poetry install', async () => {
  const ql = await import(pathToFileURL(path.join(ROOT, 'src/js/quick-add-lib.js')).href);
  assert.equal(ql.isPrepareCommand('uv pip install -r requirements.txt'), true);
  assert.equal(ql.isPrepareCommand('poetry install'), true);

  const layer = { innerHTML: '', _rows: [], classList: { add() {}, remove() {} }, querySelector: () => null, querySelectorAll: sel => (sel === '.qa-row' ? layer._rows : []) };
  globalThis.document = { getElementById: id => (id === 'modalLayer' ? layer : null) };
  const saved = [];
  globalThis.__ra5qa = {
    api: { saveService: async s => { saved.push(s); return { ok: true }; } },
  };
  const { mod, cleanup } = await importWithStubs('src/js/app-events.js', {
    './ui.js': `export const api = globalThis.__ra5qa.api;\nexport const toast = () => {};\nexport const TYPE_META = { generic: { color: '#888888' } };\nexport const esc = s => String(s ?? '');\nexport const debounce = f => f;\nexport const uuid = () => 'id-' + Math.random();\nexport const closeMenu = () => {};`,
    './i18n.js': `export const t = (k, p) => k;\nexport const initI18n = () => {};`,
    './store.js': `export const state = { settings: {}, services: [] };\nexport const refresh = () => {};\nexport const reload = async () => {};\nexport const isRunning = () => false;`,
    './components/editor.js': `export const openEditor = () => {}; export const isDrawerOpen = () => false; export const closeDrawer = () => {};`,
    './components/logPanel.js': `export const openLogPanel = () => {};`,
    './quick-add-lib.js': readSrc('src/js/quick-add-lib.js'),
  });
  try {
    const dir = 'D:\\dup-proj';
    const dupA = { ok: true, path: dir, name: 'app-one', type: 'generic', suggestedCommands: [{ name: 'one', cmd: 'node one.js', cmdType: 'generic' }], message: '' };
    const dupB = { ok: true, path: dir, name: 'app-two', type: 'generic', suggestedCommands: [{ name: 'two', cmd: 'node two.js', cmdType: 'generic' }], message: '' };
    await mod.quickAdd([dupA, dupB]);
    const rowCount = layer.innerHTML.split('<div class="qa-row"').length - 1;
    assert.equal(rowCount, 1, '相同 path 的异常重复输入须去重为 1 行，杜绝重复服务与错绑命令');
    layer._rows = [{ querySelector: s => (s.includes('checkbox') ? { checked: true } : { value: 'app-one' }), dataset: { path: dir } }];
    await layer.onclick({ target: { closest: s => (s === '[data-act=ok]' ? {} : null) } });
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0].commands.map(c => c.cmd), ['node one.js'], '保留行保存的命令必须与该行展示的来源 info 一致，绝不串行错绑');
  } finally {
    cleanup();
    delete globalThis.document;
    delete globalThis.__ra5qa;
  }
});

test('RA5-P3 台账 docs/32 完整记录 runtime-config 豁免理由、精确 RED 计数与本批全部代码提交', () => {
  const ledger = readSrc('docs/32-remediation-ledger.md');
  const idx = ledger.lastIndexOf('## N200 Alpha 邀请内测准入批次');
  assert.ok(idx > 0, 'N200 节点段存在');
  const seg = ledger.slice(idx);
  assert.ok(seg.includes('runtime-config.test.js'), 'AGENTS §3 汇总须包含 runtime-config.test.js 豁免理由');
  assert.ok(/7 fail|7\/8|0\/7/.test(seg) && !seg.includes('RED 0/7 绿前失败'), 'RED 计数须如实写 8 块中 7 fail / 1 pass（不再写误导性的 0/7）');
  for (const h of ['16251fc', '7ff0a5f', '704c7dd', '5839f78', '3cc7abd', 'f8ff5b7']) assert.ok(seg.includes(h), `台账进度须含提交 ${h}`);
});
