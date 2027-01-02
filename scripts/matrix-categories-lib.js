'use strict';
/** [N206/S4 + N208-B7/M-P2-11] 需求矩阵四分类单源（产品功能 AC / 政策声明记录 / 工程任务·测试·文档治理台账 / Tauri 实验轨）：
 *  - policy：纯政策、发布节奏或稳定性承诺声明记录（非代码功能交付），ID 显式列出；
 *  - engineering：纯 CI/构建发布辅助/测试基建与门禁脚本/SDK codegen/治理机制/纯文档与 ADR 交付；
 *  - tauri：Tauri 非默认实验轨行（N208 用户拍板冻结新功能追赶，保留源码与手动 workflow，不计入产品功能完成率分母）；
 *  - product：其余全部行（含终端用户功能或混合运行时交付保守留 product）。 */

const POLICY_IDS = Object.freeze([
  'R173',   // 特性冻结声明（政策声明记录行，非代码）
  'R195',   // 发布节奏约定（月/季/年/安全随时，政策约定记录）
  'R270',   // lsmctl 输出稳定性承诺（对外承诺声明文档）
]);

const BASE_ENGINEERING_IDS = [
  // CI 流水线与发布构建 workflow
  'R51', 'R93', 'R141', 'R176',
  // 测试套件、E2E/smoke harness 与 parity 自动化门禁
  'R106', 'R107', 'R125', 'R140', 'R198', 'R243', 'R271', 'R272', 'R273', 'R276',
  // 质量门禁、发布工程/演练、基准 harness 与 scope/surface 治理工具
  'R159', 'R160', 'R174', 'R175', 'R194', 'R226', 'R229', 'R240', 'R259', 'R278', 'R289', 'R290', 'R291', 'R305', 'R311', 'R316',
  // 纯文档、模板、ADR 决策记录与文档站交付
  'R142', 'R161', 'R177', 'R178', 'R201', 'R208', 'R218', 'R227', 'R228', 'R232', 'R242', 'R245', 'R250', 'R257', 'R304', 'R310',
];

const N208_ENGINEERING_IDS = [
  // 构建/发布辅助脚本（N208 从 3.1 移出）
  'R53', 'R105', 'R108',
  // 社区/安全政策与治理文档交付
  'R192', 'R193', 'R209', 'R210',
  // 开发者 SDK/codegen 产物
  'R199', 'R200', 'R258',
  // 测试钩子/测试基建/性能门禁脚本/LTS 形状工具
  'R241', 'R264', 'R296', 'R302', 'R318',
  // 内部弃用/HANDLERS/surface 治理机制
  'R262', 'R277', 'R279',
];

if (N208_ENGINEERING_IDS.some(id => BASE_ENGINEERING_IDS.includes(id))) {
  throw new Error('N208 新增工程 ID 与原有 46 个工程 ID 存在交集');
}

const ENGINEERING_IDS = Object.freeze([...BASE_ENGINEERING_IDS, ...N208_ENGINEERING_IDS]);

const TAURI_IDS = Object.freeze([
  'R75', 'R76', 'R77', 'R92', 'R126', 'R127', 'R191', 'R196',
  'R197', 'R211', 'R212', 'R285', 'R286', 'R298', 'R299', 'R306',
]);

/* N208 用户拍板 Alpha MVP 单源 41 行：R1–R17 + R19–R31 + R34–R39 + R47–R49 + R52 + R103（不含主观 UI 基线 R18，保留 R34 准出阻断项） */
const ALPHA_MVP_41_IDS = Object.freeze([
  'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12', 'R13', 'R14', 'R15', 'R16', 'R17',
  'R19', 'R20', 'R21', 'R22', 'R23', 'R24', 'R25', 'R26', 'R27', 'R28', 'R29', 'R30', 'R31',
  'R34', 'R35', 'R36', 'R37', 'R38', 'R39',
  'R47', 'R48', 'R49', 'R52', 'R103',
]);

const P_SET = new Set(POLICY_IDS);
const E_SET = new Set(ENGINEERING_IDS);
const T_SET = new Set(TAURI_IDS);

for (const [name, arr] of [['POLICY_IDS', POLICY_IDS], ['ENGINEERING_IDS', ENGINEERING_IDS], ['TAURI_IDS', TAURI_IDS], ['ALPHA_MVP_41_IDS', ALPHA_MVP_41_IDS]]) {
  if (new Set(arr).size !== arr.length) throw new Error(name + ' 含重复 ID');
}
for (const id of T_SET) {
  if (P_SET.has(id) || E_SET.has(id)) throw new Error('TAURI_IDS 与政策/工程集合相交：' + id);
}
for (const id of E_SET) {
  if (P_SET.has(id)) throw new Error('ENGINEERING_IDS 与 POLICY_IDS 相交：' + id);
}

function classifyRow(row) {
  const id = String(row && typeof row === 'object' ? row.id : row);
  if (P_SET.has(id)) return 'policy';
  if (E_SET.has(id)) return 'engineering';
  if (T_SET.has(id)) return 'tauri';
  return 'product';
}

function idSortKey(id) {
  const m = /^R(\d+)([a-z]?)$/.exec(String(id));
  return m ? [parseInt(m[1], 10), m[2]] : [Number.MAX_SAFE_INTEGER, String(id)];
}

function compareIds(a, b) {
  const ka = idSortKey(a.id), kb = idSortKey(b.id);
  if (ka[0] !== kb[0]) return ka[0] - kb[0];
  return String(ka[1]).localeCompare(String(kb[1]));
}

function partitionMatrixRows(rows) {
  const out = { product: [], policy: [], engineering: [], tauri: [] };
  for (const r of rows || []) out[classifyRow(r)].push(r);
  for (const k of Object.keys(out)) out[k].sort(compareIds);
  return out;
}

function bucketStats(rows) {
  const total = rows.length;
  const ok = rows.filter(r => r.status === '✅').length;
  const beta = rows.filter(r => r.status.includes('beta')).length;
  const warn = rows.filter(r => r.status.startsWith('⚠')).length;
  const no = rows.filter(r => r.status.startsWith('❌')).length;
  return { total, ok, beta, warn, no, okPct: total ? (ok * 100 / total).toFixed(2) + '%' : '0.00%' };
}

function summarizeMatrixCategories(rowsOrText) {
  const rows = typeof rowsOrText === 'string'
    ? require('./check-capability-matrix.js').parseMatrix(rowsOrText)
    : (rowsOrText || []);
  const part = partitionMatrixRows(rows);
  return {
    product: bucketStats(part.product),
    policy: bucketStats(part.policy),
    engineering: bucketStats(part.engineering),
    tauri: bucketStats(part.tauri),
    overall: bucketStats(rows),
  };
}

module.exports = {
  POLICY_IDS, ENGINEERING_IDS, TAURI_IDS, ALPHA_MVP_41_IDS, classifyRow, partitionMatrixRows, summarizeMatrixCategories,
};
