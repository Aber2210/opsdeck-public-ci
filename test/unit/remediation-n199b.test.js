/** N199 补充回归（吸收独立工程审查实测发现且与本批强相关的 S/M 小切口问题）：
 *  1) initStorage 重启不丢 configBase 三方合并基线；2) 便携回滚删除本次新增文件；
 *  3) 更新失败回滚/解压失败自动重拉起原应用并清理 staging；4) Tauri plan 固定目录不无限累积。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMainBootstrap } = require('../../scripts/main-bootstrap.js');
const { applyStagedTree, executeUpdatePlan } = require('../../scripts/portable-update-plan-lib.js');

const ROOT = path.join(__dirname, '..', '..');

test('持久化：initStorage 从 data.json 恢复 configBase 三方合并基准（重启不丢合并基线）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'n199b-boot-'));
  const userData = path.join(root, 'userData');
  const appDir = path.join(root, 'app');
  fs.mkdirSync(path.join(appDir, 'src', 'js'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'src', 'js', 'i18n-strings.json'), JSON.stringify({ 'zh-CN': {}, en: {} }));
  let db = null;
  const boot = createMainBootstrap({
    app: { getPath: n => (n === 'userData' ? userData : root), getLocale: () => 'en-US' },
    dialog: { showErrorBox() {} }, __dirname: appDir, logger: { error() {}, warn() {} },
    getDb: () => db, setDb: v => { db = v; },
    writeJsonAtomicFn: async () => {}, setTimeoutFn: (fn) => ({ fn, unref() {} }), clearTimeoutFn: () => {},
  });
  if (!db) db = boot.defaultDb;
  try {
    const base = { ts: 424242, services: { s1: { id: 's1', name: 'BaseS1' } }, profiles: {} };
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(path.join(userData, 'data.json'), JSON.stringify(Object.assign({}, boot.defaultDb, { configBase: base })));
    await boot.initStorage();
    assert.deepEqual(db.configBase, base, '重启 initStorage 后 configBase 必须完整保留，不被白名单 setDb 丢弃');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('便携回滚完整性：复制中途失败回滚后，本次已复制的新增文件也必须被清除', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'n199b-rb-'));
  try {
    const inst = path.join(tmp, 'install'), staged = path.join(tmp, 'staged'), backup = path.join(tmp, 'backup');
    fs.mkdirSync(inst, { recursive: true }); fs.mkdirSync(staged, { recursive: true });
    fs.writeFileSync(path.join(inst, 'keep.txt'), 'ORIGINAL');
    fs.writeFileSync(path.join(staged, 'a-added.txt'), 'NEW-ADDED-FILE');
    fs.writeFileSync(path.join(staged, 'keep.txt'), 'REPLACED');
    fs.writeFileSync(path.join(staged, 'z-fail.txt'), 'BOOM');
    const r = applyStagedTree(staged, inst, backup, {
      preservePaths: [],
      hooks: { onBeforeCopy: rel => { if (rel === 'z-fail.txt') throw new Error('simulated disk error'); } },
    });
    assert.equal(r.ok, false);
    assert.equal(r.rolledBack, true);
    assert.equal(fs.readFileSync(path.join(inst, 'keep.txt'), 'utf8'), 'ORIGINAL', '已覆盖文件恢复原内容');
    assert.equal(fs.existsSync(path.join(inst, 'a-added.txt')), false, '回滚后本次新增的 a-added.txt 不得残留在安装目录');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('便携更新失败保护：解压失败时自动重拉起原应用并清理 staging 临时目录', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'n199b-fail-'));
  try {
    const inst = path.join(tmp, 'install'), staging = path.join(tmp, 'staging');
    fs.mkdirSync(inst, { recursive: true });
    fs.writeFileSync(path.join(inst, 'keep.txt'), 'KEEP');
    const marker = path.join(tmp, 'relaunched.marker');
    const plan = {
      zipPath: path.join(tmp, 'nonexistent-bad.zip'),
      installDir: inst, parentPid: 0, stagingDir: staging, backupDir: path.join(tmp, 'backup'),
      preservePaths: [],
      relaunch: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ok')`] },
      resultFile: path.join(tmp, 'result.json'),
    };
    const out = executeUpdatePlan(plan);
    assert.equal(out.ok, false, '坏 zip 计划返回失败');
    assert.equal(fs.existsSync(path.join(inst, 'keep.txt')), true, '安装目录原文件未动');
    assert.equal(fs.existsSync(staging), false, '失败后 staging 目录已清理');
    for (let i = 0; i < 60 && !fs.existsSync(marker); i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(fs.existsSync(marker), true, '父应用已退出场景下失败必须重拉起 relaunch 命令');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('Tauri 便携 plan 目录不随时间戳无限累积，且 Rust 回滚清理新增文件与失败重拉起逻辑齐备', () => {
  const ex = fs.readFileSync(path.join(ROOT, 'src-tauri/src/extra.rs'), 'utf8');
  assert.ok(!ex.includes('staging-{}", ts') && !ex.includes('backup-{}", ts'), 'plan 不再每次生成新的 staging-<ts>/backup-<ts> 目录累积整包副本');
  assert.ok(ex.includes('base.join("staging")') && ex.includes('base.join("backup")'), 'plan 使用可复用固定 staging/backup 目录（配合每次清空）');
  const pu = fs.readFileSync(path.join(ROOT, 'src-tauri/src/portable_update.rs'), 'utf8');
  assert.ok(pu.includes('remove_staged_additions_on_rollback'), 'Rust 回滚具备删除本次新增文件逻辑');
  assert.ok(pu.includes('relaunch_best_effort_on_failure'), 'Rust 失败路径具备重拉起保护');
});
