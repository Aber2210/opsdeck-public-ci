'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePorcelainPaths, checkContext } = require('../../scripts/context-check.js');

function baseOpts() {
  return {
    snapshotText: '# 策略\n## 当前状态快照\n- ok\n## 历史指针\n',
    state: {
      branch: 'master',
      head: 'abc1234',
      current_phase: 'in_progress',
      current_node: 'N175',
      current_batch: 'N175-CTX',
      uncommitted_files_expected: ['docs/PLAYBOOK-code-audit-tpir.md'],
      items: [{ id: 'N175', status: 'in_progress' }],
    },
    stateBytes: 1024,
    gitBranch: 'master',
    gitHead: 'abcdef999',
    headIsAncestor: true,
    porcelain: '?? docs/PLAYBOOK-code-audit-tpir.md\n',
    ledgerText: '## N175 策略加固 N175-CTX 完成',
  };
}

test('parsePorcelainPaths 解析修改、未跟踪、重命名、引号与 CRLF', () => {
  const text = ' M src/a.js\r\n?? "docs/a b.md"\nR  old.md -> new.md\n?? scripts/ctx.js\n';
  assert.deepEqual(parsePorcelainPaths(text), ['docs/a b.md', 'new.md', 'scripts/ctx.js', 'src/a.js']);
  assert.deepEqual(parsePorcelainPaths(''), []);
  // Git 默认 core.quotepath=true 对中文文件名输出八进制转义
  const octalLine = ' M "docs/03-\\344\\270\\212\\346\\226\\207.md"';
  assert.deepEqual(parsePorcelainPaths(octalLine), ['docs/03-上文.md']);
});

test('健康上下文通过全部检查', () => {
  const r = checkContext(baseOpts());
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.deepEqual(r.errors, []);
  assert.equal(r.metrics.snapshotCount, 1);
});

test('快照堆积或缺失被拦截', () => {
  const multi = checkContext({ ...baseOpts(), snapshotText: '## 当前状态快照\n## 当前状态快照\n' });
  assert.equal(multi.ok, false);
  assert.ok(multi.errors.some((e) => e.startsWith('SNAPSHOT_COUNT')));
  const none = checkContext({ ...baseOpts(), snapshotText: '# none\n' });
  assert.ok(none.errors.some((e) => e.startsWith('SNAPSHOT_COUNT')));
});

test('分支错配与 head 非祖先被拦截（复刻历史 fix/dep-upgrade 残留漂移）', () => {
  const o = baseOpts();
  o.gitBranch = 'fix/dep-upgrade';
  const r1 = checkContext(o);
  assert.ok(r1.errors.some((e) => e.startsWith('BRANCH_MISMATCH')));

  const o2 = baseOpts();
  o2.headIsAncestor = false;
  const r2 = checkContext(o2);
  assert.ok(r2.errors.some((e) => e.startsWith('HEAD_MISMATCH')));
});

test('未提交文件漏登记/多登记被拦截（复刻未跟踪文件未入 uncommitted_files_expected）', () => {
  const missing = checkContext({ ...baseOpts(), porcelain: '?? docs/PLAYBOOK-code-audit-tpir.md\n?? extra.js\n' });
  assert.ok(missing.errors.some((e) => e.startsWith('UNCOMMITTED_MISMATCH') && e.includes('extra.js')));
  const stale = checkContext({ ...baseOpts(), porcelain: '' });
  assert.ok(stale.errors.some((e) => e.startsWith('UNCOMMITTED_MISMATCH')));
  const fieldMissing = checkContext({ ...baseOpts(), state: { ...baseOpts().state, uncommitted_files_expected: undefined } });
  assert.ok(fieldMissing.errors.some((e) => e.startsWith('UNCOMMITTED_FIELD_MISSING')));
});

test('状态机膨胀与台账未同步被拦截', () => {
  const bloatBytes = checkContext({ ...baseOpts(), stateBytes: 440192 });
  assert.ok(bloatBytes.errors.some((e) => e.startsWith('STATE_BLOAT')));
  const manyItems = checkContext({
    ...baseOpts(),
    state: { ...baseOpts().state, items: Array.from({ length: 51 }, (_, i) => ({ id: i })) },
  });
  assert.ok(manyItems.errors.some((e) => e.startsWith('STATE_BLOAT')));

  const noNode = checkContext({ ...baseOpts(), ledgerText: 'other N175 without batch' });
  assert.ok(noNode.errors.some((e) => e.includes('current_batch')));
  const noBatch = checkContext({ ...baseOpts(), ledgerText: '## N999' });
  assert.ok(noBatch.errors.some((e) => e.includes('current_node')));

  const badPhase = checkContext({ ...baseOpts(), state: { ...baseOpts().state, current_phase: 'weird' } });
  assert.ok(badPhase.errors.some((e) => e.startsWith('PHASE_INVALID')));
});

test('background_task_id 产生告警但不误判失败', () => {
  const o = baseOpts();
  o.state.background_task_id = 'bg-1';
  const r = checkContext(o);
  assert.equal(r.ok, true);
  assert.equal(r.warnings.length, 1);
});
