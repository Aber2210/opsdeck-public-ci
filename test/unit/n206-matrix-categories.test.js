/** N206-C（S4）：需求矩阵产品功能 AC / 政策声明 / 工程治理三表拆分与 main.rs 过时 dead_code 豁免清理测试 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const rowLinesOf = text => text.split(/\r?\n/).filter(l => /^\|\s*R\d+[a-z]?\s*\|/.test(l));
const idOfLine = l => l.split('|')[1].trim();

test('N206-C1 matrix-categories-lib 四分类 ID 集合两两互不相交、Alpha MVP 41 单源且哨兵归类符合口径', () => {
  const C = require('../../scripts/matrix-categories-lib.js');
  assert.equal(C.classifyRow({ id: 'R173' }), 'policy');
  assert.equal(C.classifyRow({ id: 'R195' }), 'policy');
  assert.equal(C.classifyRow({ id: 'R270' }), 'policy');
  for (const id of ['R51', 'R93', 'R140', 'R242']) assert.equal(C.classifyRow({ id }), 'engineering', id + ' 属纯 CI/测试/文档工程台账');
  for (const id of ['R1', 'R248', 'R317']) assert.equal(C.classifyRow({ id }), 'product', id + ' 含产品/运行时能力应归产品功能 AC');
  assert.equal(C.classifyRow({ id: 'R306' }), 'tauri', 'R306 Tauri parity 行归 Tauri 实验轨');
  for (const id of C.TAURI_IDS) assert.equal(C.classifyRow({ id }), 'tauri', id + ' 属 TAURI_IDS 实验轨');

  const pSet = new Set(C.POLICY_IDS), eSet = new Set(C.ENGINEERING_IDS), tSet = new Set(C.TAURI_IDS);
  assert.equal(pSet.size, C.POLICY_IDS.length, 'POLICY_IDS 无重复');
  assert.equal(eSet.size, C.ENGINEERING_IDS.length, 'ENGINEERING_IDS 无重复');
  assert.equal(tSet.size, C.TAURI_IDS.length, 'TAURI_IDS 无重复');
  assert.equal(C.POLICY_IDS.length, 3);
  assert.equal(C.ENGINEERING_IDS.length, 64);
  assert.equal(C.TAURI_IDS.length, 16);
  const sets = [['POLICY', pSet], ['ENGINEERING', eSet], ['TAURI', tSet]];
  for (let i = 0; i < sets.length; i++) {
    for (let j = i + 1; j < sets.length; j++) {
      for (const id of sets[i][1]) assert.ok(!sets[j][1].has(id), `ID ${id} 同时在 ${sets[i][0]} 与 ${sets[j][0]}`);
    }
  }
  for (const id of [...C.POLICY_IDS, ...C.ENGINEERING_IDS, ...C.TAURI_IDS]) assert.match(id, /^R\d+[a-z]?$/);
  assert.equal(C.ALPHA_MVP_41_IDS.length, 41, 'Alpha MVP 单源 41 行');
  assert.ok(!C.ALPHA_MVP_41_IDS.includes('R18'), 'R18 主观 UI 行不在 Alpha MVP 内');
});

test('N206-C2 docs/01 拆为 3.1/3.2/3.3/3.4 四张独立表且分区集合与分类单源一致，共 319 行 306 纯✅+13 beta', () => {
  const C = require('../../scripts/matrix-categories-lib.js');
  const { parseMatrix } = require('../../scripts/check-capability-matrix.js');
  const text = read('docs/01-需求文档.md');
  const h1 = '### 3.1 产品功能 AC 矩阵';
  const h2 = '### 3.2 政策声明记录';
  const h3 = '### 3.3 工程任务、测试与文档治理台账';
  const h4 = '### 3.4 Tauri 实验轨表';
  assert.ok(text.includes(h1) && text.includes(h2) && text.includes(h3) && text.includes(h4), 'docs/01 须含 3.1/3.2/3.3/3.4 四个明确小节标题');
  assert.ok(text.indexOf(h1) < text.indexOf(h2) && text.indexOf(h2) < text.indexOf(h3) && text.indexOf(h3) < text.indexOf(h4), '四小节顺序为产品 → 政策 → 工程 → Tauri');

  const i1 = text.indexOf(h1), i2 = text.indexOf(h2), i3 = text.indexOf(h3), i4 = text.indexOf(h4);
  const l1 = rowLinesOf(text.slice(i1, i2)).map(idOfLine);
  const l2 = rowLinesOf(text.slice(i2, i3)).map(idOfLine);
  const l3 = rowLinesOf(text.slice(i3, i4)).map(idOfLine);
  let seg4 = text.slice(i4);
  const nextH2 = seg4.indexOf('\n## ');
  if (nextH2 >= 0) seg4 = seg4.slice(0, nextH2);
  const l4 = rowLinesOf(seg4).map(idOfLine);

  const allRows = parseMatrix(text);
  assert.equal(allRows.length, 319, 'parseMatrix 仍解析全 319 行');
  assert.equal(l1.length + l2.length + l3.length + l4.length, 319, '四表行数合计 319（无重复无遗漏）');
  assert.equal(new Set([...l1, ...l2, ...l3, ...l4]).size, 319, '四表 ID 互不相交');
  for (const id of l1) assert.equal(C.classifyRow({ id }), 'product');
  for (const id of l2) assert.equal(C.classifyRow({ id }), 'policy');
  for (const id of l3) assert.equal(C.classifyRow({ id }), 'engineering');
  for (const id of l4) assert.equal(C.classifyRow({ id }), 'tauri');
  assert.ok(l2.includes('R173'), 'R173 位于政策声明表');
  assert.ok(l4.includes('R306'), 'R306 位于 Tauri 实验轨表');
  assert.equal(l1.length, 236);
  assert.equal(l2.length, 3);
  assert.equal(l3.length, 64);
  assert.equal(l4.length, 16);

  const pureOk = allRows.filter(r => r.status === '✅').length;
  const beta = allRows.filter(r => r.status.includes('beta')).length;
  assert.equal(pureOk, 306);
  assert.equal(beta, 13);
  assert.ok(text.includes('全部 20 项需求已满足。'), '历史 v1 段注记原文保留可追溯');

  const part = C.partitionMatrixRows(allRows);
  const sortIds = arr => arr.slice().sort();
  assert.deepEqual(sortIds(l1), sortIds(part.product.map(r => r.id)), '3.1 物理行集合与 partitionMatrixRows.product 100% 一致');
  assert.deepEqual(sortIds(l2), sortIds(part.policy.map(r => r.id)), '3.2 物理行集合与 partitionMatrixRows.policy 100% 一致');
  assert.deepEqual(sortIds(l3), sortIds(part.engineering.map(r => r.id)), '3.3 物理行集合与 partitionMatrixRows.engineering 100% 一致');
  assert.deepEqual(sortIds(l4), sortIds(part.tauri.map(r => r.id)), '3.4 物理行集合与 partitionMatrixRows.tauri 100% 一致');
});

test('N206-C3 partitionMatrixRows 与 summarizeMatrixCategories 四分类汇总自洽且产品完成率不含政策/工程/Tauri 分母', () => {
  const C = require('../../scripts/matrix-categories-lib.js');
  const { parseMatrix } = require('../../scripts/check-capability-matrix.js');
  const rows = parseMatrix(read('docs/01-需求文档.md'));
  const part = C.partitionMatrixRows(rows);
  assert.equal(part.policy.length, C.POLICY_IDS.length);
  assert.equal(part.engineering.length, C.ENGINEERING_IDS.length, 'ENGINEERING_IDS 每个 ID 都必须在真实 319 行矩阵中存在');
  assert.equal(part.tauri.length, C.TAURI_IDS.length, 'TAURI_IDS 每个 ID 都必须在真实 319 行矩阵中存在');
  assert.equal(part.product.length + part.policy.length + part.engineering.length + part.tauri.length, 319);

  const sum = C.summarizeMatrixCategories(rows);
  assert.equal(sum.overall.total, 319);
  assert.equal(sum.overall.ok, 306);
  assert.equal(sum.overall.beta, 13);
  assert.equal(sum.policy.total, part.policy.length);
  assert.equal(sum.product.ok + sum.policy.ok + sum.engineering.ok + sum.tauri.ok, 306, '四类纯 ✅ 之和等于全矩阵纯 ✅');
  assert.equal(sum.product.beta + sum.policy.beta + sum.engineering.beta + sum.tauri.beta, 13, '四类 beta 之和等于全矩阵 beta');
  assert.equal(sum.product.total, 236);
  assert.equal(sum.product.ok, 236);
  assert.equal(sum.product.beta, 0);
  assert.equal(sum.tauri.beta, 13);
  assert.ok(sum.product.total < 319, '产品功能完成率分母已剔除政策、工程与 Tauri 实验轨行');
});

test('N206-C4 buildScope 输出四分类口径且旧摘要格式不变，docs/34 已重生成且 scope --check 通过', () => {
  const { buildScope } = require('../../scripts/15.0-scope.js');
  const mat = [
    '| # | 需求 | 状态 | 实现位置 |', '|---|---|---|---|',
    '| R1 | 产品能力 | ✅ | scripts/a.js |',
    '| R51 | CI 打包流水线 | ✅ | .github/workflows/release.yml |',
    '| R173 | 特性冻结声明 | ✅ | docs/03 |',
  ].join('\n');
  const s = buildScope({ matrixText: mat, tauri: {} });
  assert.ok(s.markdown.includes('纯 ✅ 3') && s.markdown.includes('✅(beta) 0'), '保留旧全矩阵纯 ✅/beta 摘要格式兼容');
  assert.ok(s.markdown.includes('产品功能 AC'), 'scope markdown 必须单列产品功能 AC 口径');
  assert.ok(/产品功能 AC[^\n]*纯 ✅ 1/.test(s.markdown) || /产品功能 AC[^\n]*1\/1/.test(s.markdown), `合成样例产品功能应只计 R1（1/1），实得行：${(s.markdown.match(/.*产品功能 AC.*/g) || []).join(' || ')}`);
  assert.ok(s.markdown.includes('政策声明') && s.markdown.includes('工程'), 'scope markdown 同时列出政策声明与工程治理项');

  const doc34 = read('docs/34-15.0-scope.md');
  assert.ok(doc34.includes('产品功能 AC'), 'docs/34 已重生成包含产品功能 AC 分类段');
  assert.ok(doc34.includes('纯 ✅ 306') && doc34.includes('✅(beta) 13'), 'docs/34 旧全矩阵口径随 N208 批准改判更新为 306 纯✅ + 13 beta');
  assert.ok(doc34.includes('52449225691') && doc34.includes('52371790310'), 'docs/34 渲染已核实 CI run ID 来源');
  assert.ok(!doc34.includes('- 当前裁决：**切换 Tauri 默认轨**'), 'Tauri 治理冻结下 docs/34 当前裁决不得自动翻为切换');
  const r = cp.spawnSync(process.execPath, [path.join(ROOT, 'scripts/15.0-scope.js'), '--check'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, '15.0-scope --check 应 exit 0: ' + (r.stdout || '') + (r.stderr || ''));
});

test('N206-C5 S4 main.rs 移除 mod agent_lib 过时模块级 #[allow(dead_code)] 且保留模块声明与生产引用', () => {
  const mainRs = read('src-tauri/src/main.rs');
  const m = /^.*\bmod\s+agent_lib\s*;.*$/m.exec(mainRs);
  assert.ok(m, 'main.rs 仍声明 mod agent_lib;');
  assert.ok(!m[0].includes('allow(dead_code)'), `mod agent_lib 不得再带模块级 #[allow(dead_code)]：${m[0]}`);
  assert.ok(read('src-tauri/src/extra.rs').includes('agent_lib::'), 'agent_lib 已被 extra.rs 生产代码调用，移除豁免不会掩盖死代码');
});
