#!/usr/bin/env node
/** [N119 R311 + N208-B7/M-P2-12] 15.0 scope 生成器与议程：聚合 docs/01 剩余项、deprecations（弃用执行）、
 *  fedLeaseStats（quorum 证据判据，真实 userData 路径解析）与 docs/09-parity + docs/tauri-evidence.json（Tauri 复评数据与 CI 证据）。
 *  只读生成，不自动切换默认轨、不改代码。 */
const fs = require('fs');
const path = require('path');
const { parseMatrix } = require('./check-capability-matrix.js');
const { summarizeMatrixCategories } = require('./matrix-categories-lib.js');
const { quorumReviewCore, LABEL, resolveQuorumDataFile, readQuorumStats } = require('./quorum-review.js');
const { evaluate } = require('./tauri-eval.js');

function summarizeMatrix(matrixText) {
  const rows = parseMatrix(matrixText);
  const ok = rows.filter(r => r.status === '✅').length;   /* [N203] 纯 ✅ 不折叠 ✅(beta)，beta 单列 */
  const beta = rows.filter(r => r.status.includes('beta')).length;
  const warn = rows.filter(r => r.status.startsWith('⚠')).length;
  const no = rows.filter(r => r.status.startsWith('❌')).length;
  const remaining = rows.filter(r => r.status.startsWith('❌') || r.status.startsWith('⚠'))
    .map(r => ({ id: r.id, title: r.title, status: r.status[0] }));
  return { total: rows.length, ok, beta, warn, no, remaining };
}

function validateDeprecations(deprecations) {
  if (!deprecations || deprecations.entries === undefined) return [];
  if (!Array.isArray(deprecations.entries)) return ['entries 必须为数组'];
  const issues = [];
  const seen = new Set();
  deprecations.entries.forEach((e, i) => {
    if (!e || typeof e !== 'object') { issues.push(`entries[${i}] 非对象`); return; }
    for (const k of ['target', 'field', 'since', 'remove']) if (!e[k]) issues.push(`entries[${i}] 缺少 ${k}`);
    const key = `${e.target}|${e.field}`;
    if (seen.has(key)) issues.push(`entries[${i}] 重复条目 ${key}`);
    seen.add(key);
  });
  return issues;
}

/* 由 docs/tauri-evidence.json 纯映射 buildScope.tauri 入参：CI 证据决定 c3/c4，trackSwitchApproved 决定治理冻结 holdSwitch */
function tauriEvidenceToOptions(ev) {
  const e = ev || {};
  return {
    cargoTestGreen: !!(e.cargoTest && e.cargoTest.ok === true && e.cargoTest.conclusion === 'success'),
    e2eGreen: !!(e.e2e && e.e2e.ok === true && e.e2e.conclusion === 'success'),
    holdSwitch: !(e.trackSwitchApproved === true),
    evidence: e,
  };
}

function loadTauriEvidence(filePath, { readFileSyncImpl = fs.readFileSync } = {}) {
  return JSON.parse(readFileSyncImpl(filePath, 'utf8'));
}

function buildScope({ matrixText = '', deprecations = {}, quorum = { stats: null, days: 0 }, tauri = {}, version = '15.0', now = Date.now() } = {}) {
  const m = summarizeMatrix(matrixText);
  const depIssues = validateDeprecations(deprecations);
  if (depIssues.length) throw new Error('deprecations 校验失败：' + depIssues.join('；'));
  const entries = Array.isArray(deprecations.entries) ? deprecations.entries : [];
  const dep = entries.map(e => ({
    target: e.target || '', field: e.field || '', since: e.since || '', remove: e.remove || '',
    removed: e.removed || '', status: e.removed ? 'removed' : 'pending', message: e.message || '',
  }));
  const qv = quorumReviewCore(quorum.stats, quorum.days);
  const te = evaluate(tauri.parityMd || '', { cargoTestGreen: !!tauri.cargoTestGreen, e2eGreen: !!tauri.e2eGreen });
  const verdictText = tauri.holdSwitch === true ? '维持 Electron 默认轨' : te.verdict;
  const ev = tauri.evidence || null;
  const c3Src = (ev && ev.cargoTest && te.c3)
    ? `（来源：${ev.repo} run ${ev.cargoTest.runId}，sha ${String(ev.cargoTest.headSha || '').slice(0, 8)}，四平台 cargo test 全 success）`
    : '';
  const c4Src = (ev && ev.e2e && te.c4)
    ? `（来源：${ev.repo} run ${ev.e2e.runId}，sha ${String(ev.e2e.headSha || '').slice(0, 8)}（N204 历史提交），三 OS Electron E2E 与 E2E Tauri runtime 全 success）`
    : '';
  const lines = [
    `# ${version} Scope 与议程（自动生成）`,
    '',
    `> 由 \`scripts/15.0-scope.js\` 生成（${new Date(now).toISOString()}）。来源：docs/01 矩阵、\`deprecations.json\`、\`fedLeaseStats\`（quorum-review）、docs/09-parity（tauri-eval）、docs/tauri-evidence.json。`,
    '',
    '## 议程一：弃用执行（deprecations）',
    ...(dep.length
      ? dep.map(d => `- [${d.status === 'removed' ? 'x' : ' '}] ${d.target} ${d.field}（since ${d.since || '—'}；remove ${d.remove || '—'}；removed ${d.removed || '—'}）${d.message ? ` — ${d.message}` : ''}`)
      : ['- （deprecations.json 无条目）']),
    '',
    '## 议程二：quorum 证据判据（fedLeaseStats）',
    `- 结论：**${qv}** —— ${LABEL[qv] || qv}`,
    `- 采集天数：${Number(quorum.days) || 0}（需 ≥90 天）；stats：${quorum.stats ? JSON.stringify(quorum.stats) : '无数据（≠0）'}`,
    '- 判据：<90 天 = insufficient（维持暂缓，不视为零冲突）；conflicts>10 = review（进入 15.0 实装评审）；否则 hold。',
    '',
    '## 议程三：Tauri 默认轨复评数据（docs/09-parity）',
    `- 静态判据：Electron ⛔ ${te.stats.bad}；Rust 实覆盖 ${te.stats.ok}/${te.stats.total}（${(te.stats.ratio * 100).toFixed(0)}%）；桩 ${te.stats.stub}`,
    `- 判据 3（三平台 cargo test）：${te.c3 ? '✅ 已提供' : '⏳ 未提供'}${c3Src}；判据 4（双轨 e2e）：${te.c4 ? '✅ 已提供' : '⏳ 未提供'}${c4Src}`,
    `- 当前裁决：**${verdictText}**（静态判据通过不等于可切默认轨；${tauri.holdSwitch ? 'Tauri 非默认轨已拍板冻结追赶（trackSwitchApproved=false），CI 判据 3/4 绿灯不自动切换默认轨，默认发布轨保持 Electron' : '四项判据全绿且显式证据前默认发布轨保持 Electron'}）`,
    '',
    '## 附：需求矩阵剩余项',
    `- 总行 ${m.total}；纯 ✅ ${m.ok}；✅(beta) ${m.beta}（实验/冻结轨单列，不并入纯 ✅）；⚠ ${m.warn}；❌ ${m.no}；剩余 ${m.remaining.length} 项（⚠/❌ 明细随矩阵更新，当前整改路线与优先级见 docs/38 §10（docs/37 为 N134 历史快照））`,
  ];
  const catSum = summarizeMatrixCategories(parseMatrix(matrixText));   /* [N206/S4 + N208] 四分类独立统计 */
  lines.push(
    '- 矩阵四分类拆分（产品功能 AC 与政策声明/工程治理/Tauri 实验轨分开计，产品完成率分母只含 3.1 产品行）：',
    `  - 产品功能 AC 矩阵：${catSum.product.total} 行，纯 ✅ ${catSum.product.ok}（${catSum.product.okPct}），✅(beta) ${catSum.product.beta}，⚠ ${catSum.product.warn}，❌ ${catSum.product.no}`,
    `  - 政策声明记录：${catSum.policy.total} 行（纯 ✅ ${catSum.policy.ok}；政策/节奏/承诺声明非代码交付）`,
    `  - 工程任务、测试与文档治理台账：${catSum.engineering.total} 行（纯 ✅ ${catSum.engineering.ok}，✅(beta) ${catSum.engineering.beta}）`,
    `  - Tauri 实验轨表：${catSum.tauri.total} 行（纯 ✅ ${catSum.tauri.ok}，✅(beta) ${catSum.tauri.beta}；非默认冻结轨，不计入产品功能完成率分母）`,
  );
  for (const r of m.remaining) lines.push(`- ${r.id} ${r.status} ${r.title}`);
  lines.push('');
  return {
    matrix: m,
    deprecations: dep,
    quorum: { verdict: qv, label: LABEL[qv] || qv, days: Number(quorum.days) || 0 },
    tauri: { verdict: verdictText, evalVerdict: te.verdict, stats: te.stats, c3: te.c3, c4: te.c4 },
    markdown: lines.join('\n'),
  };
}

function argVal(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const root = path.join(__dirname, '..');
  const matrixFile = argVal(args, '--matrix') || path.join(root, 'docs', '01-需求文档.md');
  let matrixText = '';
  try { matrixText = fs.readFileSync(matrixFile, 'utf8'); } catch { console.error('[15.0-scope] 无法读取矩阵：' + matrixFile); process.exit(1); }
  let deprecations = { entries: [] };
  const depFile = argVal(args, '--deprecations') || path.join(root, 'deprecations.json');
  try { deprecations = JSON.parse(fs.readFileSync(depFile, 'utf8')); }
  catch (e) { console.error('[15.0-scope] 无法读取 deprecations：' + depFile + '（' + e.message + '）'); process.exit(1); }
  const depIssues = validateDeprecations(deprecations);
  if (depIssues.length) { for (const x of depIssues) console.error('[15.0-scope] deprecations: ' + x); process.exit(1); }

  const nowArg = argVal(args, '--now');
  const nowMs = nowArg ? Number(nowArg) : Date.now();
  const qr = resolveQuorumDataFile({ explicitPath: argVal(args, '--data') || '' });
  let quorum = { stats: null, days: 0 };
  if (!qr.filePath) {
    console.error('[15.0-scope] 未找到用户数据文件（按无数据处理，不等于零冲突）。已查找：\n' + qr.searched.map(p => '  - ' + p).join('\n'));
  } else {
    console.error('[15.0-scope] quorum 数据源文件：' + qr.filePath);
    const qs = readQuorumStats(qr.filePath, { now: nowMs });
    if (qs.error) console.error('[15.0-scope] 数据文件解析失败（按无数据处理）：' + qs.error);
    quorum = { stats: qs.stats, days: qs.days };
  }

  let parityMd = '';
  try { parityMd = fs.readFileSync(argVal(args, '--parity') || path.join(root, 'docs', '09-parity.md'), 'utf8'); } catch {}
  const evPath = argVal(args, '--tauri-evidence') || path.join(root, 'docs', 'tauri-evidence.json');
  let tauriOpts;
  try {
    tauriOpts = tauriEvidenceToOptions(loadTauriEvidence(evPath));
  } catch (e) {
    console.error('[15.0-scope] 无法读取 docs/tauri-evidence.json，回退临时 env 且治理冻结 holdSwitch=true：' + e.message);
    tauriOpts = {
      cargoTestGreen: process.env.LSM_TAURI_CARGO_OK === '1',
      e2eGreen: process.env.LSM_TAURI_E2E_OK === '1',
      holdSwitch: true,
    };
  }
  const scope = buildScope({
    matrixText, deprecations, quorum,
    tauri: Object.assign({ parityMd }, tauriOpts),
    now: nowMs,
  });
  if (args.includes('--print')) { process.stdout.write(scope.markdown); process.exit(0); }
  const out = argVal(args, '--out') || path.join(root, 'docs', '34-15.0-scope.md');
  /* [G3/CI-Win] 归一 CRLF/LF 换行再比对：core.autocrlf=true 检出的 CRLF 生成物不应被误判为内容过期 */
  const norm = t => String(t || '').replace(/\r\n?/g, '\n').replace(/（\d{4}-\d{2}-\d{2}T[^）]*）/g, '（TS）');
  if (args.includes('--check')) {
    let cur = '';
    try { cur = fs.readFileSync(out, 'utf8'); } catch {}
    if (!cur) { console.error('[15.0-scope] --check：缺少 ' + path.relative(root, out).replace(/\\/g, '/')); process.exit(1); }
    if (norm(cur) !== norm(scope.markdown)) { console.error('[15.0-scope] --check：生成物过期，请重跑 node scripts/15.0-scope.js'); process.exit(1); }
    console.log('[15.0-scope] --check ✓ 与当前矩阵/deprecations/quorum/parity 一致');
    process.exit(0);
  }
  fs.writeFileSync(out, scope.markdown);
  console.log(`[15.0-scope] 写入 ${path.relative(root, out).replace(/\\/g, '/')}：剩余 ${scope.matrix.remaining.length} 项；弃用 ${scope.deprecations.length}；quorum=${scope.quorum.verdict}；tauri=${scope.tauri.verdict}`);
}

module.exports = { summarizeMatrix, validateDeprecations, buildScope, tauriEvidenceToOptions, loadTauriEvidence };
