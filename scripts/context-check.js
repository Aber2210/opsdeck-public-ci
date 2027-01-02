#!/usr/bin/env node
/**
 * 无限上下文断点一致性只读校验（docs/03 策略第 11 条门禁）。
 * 用法：node scripts/context-check.js [--json]
 * 退出码：0 全部通过；1 一致性检查失败；2 读取/执行错误。
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SNAPSHOT_RE = /^## 当前状态快照/gm;
const VALID_PHASES = new Set(['in_progress', 'completed', 'blocked']);

function unquoteGitPath(quoted) {
  const inner = quoted.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const oct = inner.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(parseInt(oct, 8));
        i += 3;
        continue;
      }
      const nxt = inner[++i];
      if (nxt === 'n') bytes.push(10);
      else if (nxt === 't') bytes.push(9);
      else if (nxt === 'r') bytes.push(13);
      else bytes.push(...Buffer.from(nxt, 'utf8'));
    } else {
      bytes.push(...Buffer.from(inner[i], 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function parsePorcelainPaths(porcelainText) {
  const out = new Set();
  const lines = String(porcelainText || '').split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    let p = line.length > 3 ? line.slice(3).trim() : '';
    const arrow = p.lastIndexOf(' -> ');
    if (arrow !== -1) p = p.slice(arrow + 4).trim();
    if (p.startsWith('"') && p.endsWith('"') && p.length >= 2) {
      p = unquoteGitPath(p);
    }
    p = p.replace(/\\/g, '/');
    if (p) out.add(p);
  }
  return [...out].sort();
}

function checkContext(opts) {
  const {
    snapshotText = '',
    state = {},
    stateBytes = 0,
    gitBranch = '',
    gitHead = '',
    headIsAncestor = true,
    porcelain = '',
    ledgerText = '',
    maxStateBytes = 65536,
    maxActiveItems = 50,
  } = opts;
  const errors = [];
  const warnings = [];
  const snapshotCount = (String(snapshotText).match(SNAPSHOT_RE) || []).length;
  if (snapshotCount !== 1) {
    errors.push(`SNAPSHOT_COUNT: docs/03 当前状态快照块数=${snapshotCount}，必须为 1`);
  }
  if (!state.branch || state.branch !== gitBranch) {
    errors.push(`BRANCH_MISMATCH: state.branch=${state.branch || '(空)'} 与 git=${gitBranch} 不一致`);
  }
  if (state.head && !headIsAncestor) {
    errors.push(`HEAD_MISMATCH: state.head=${state.head} 不是当前 HEAD(${String(gitHead).slice(0, 12)}) 的祖先或本身`);
  }
  const expectedUncommitted = Array.isArray(state.uncommitted_files_expected)
    ? [...new Set(state.uncommitted_files_expected.map((p) => String(p).replace(/\\/g, '/')))] : null;
  if (!expectedUncommitted) {
    errors.push('UNCOMMITTED_FIELD_MISSING: uncommitted_files_expected 必须为数组');
  } else {
    const actual = parsePorcelainPaths(porcelain);
    const expSet = new Set(expectedUncommitted);
    const actSet = new Set(actual);
    const missing = actual.filter((p) => !expSet.has(p));
    const extra = expectedUncommitted.filter((p) => !actSet.has(p));
    if (missing.length || extra.length || expectedUncommitted.length !== actual.length) {
      errors.push(`UNCOMMITTED_MISMATCH: 未登记=${missing.slice(0, 10).join(',') || '无'}；多登记=${extra.slice(0, 10).join(',') || '无'}`);
    }
  }
  if (!state.state_bytes_limit_exempt) {
    const bytes = stateBytes || Buffer.byteLength(JSON.stringify(state), 'utf8');
    const itemCount = Array.isArray(state.items) ? state.items.length : 0;
    if (bytes > maxStateBytes) {
      errors.push(`STATE_BLOAT: remediation-state.json 字节=${bytes} 超过上限 ${maxStateBytes}（历史项须迁入 docs/archive/）`);
    }
    if (itemCount > maxActiveItems) {
      errors.push(`STATE_BLOAT: 活跃 items 数=${itemCount} 超过上限 ${maxActiveItems}（仅保留当前任务热项）`);
    }
  }
  if (!state.current_node || !ledgerText.includes(state.current_node)) {
    errors.push(`LEDGER_OUT_OF_SYNC: docs/32 未找到 current_node=${state.current_node || '(空)'}`);
  }
  if (!state.current_batch || !ledgerText.includes(state.current_batch)) {
    errors.push(`LEDGER_OUT_OF_SYNC: docs/32 未找到 current_batch=${state.current_batch || '(空)'}`);
  }
  if (!VALID_PHASES.has(state.current_phase)) {
    errors.push(`PHASE_INVALID: current_phase=${state.current_phase} 不在 ${[...VALID_PHASES].join('/')}`);
  }
  if (state.background_task_id) {
    warnings.push(`BACKGROUND_ACTIVE: 存在登记的 background_task_id=${state.background_task_id}，恢复时须先核实状态`);
  }
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    metrics: { snapshotCount, stateBytes, activeItems: Array.isArray(state.items) ? state.items.length : 0 },
  };
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function main() {
  const root = path.resolve(__dirname, '..');
  const docs = path.join(root, 'docs');
  const snapshotText = fs.readFileSync(path.join(docs, '03-上下文管理策略.md'), 'utf8');
  const stateRaw = fs.readFileSync(path.join(docs, 'remediation-state.json'), 'utf8');
  const state = JSON.parse(stateRaw);
  const ledgerText = fs.readFileSync(path.join(docs, '32-remediation-ledger.md'), 'utf8');
  const gitBranch = git(['rev-parse', '--abbrev-ref', 'HEAD'], root).trim();
  const gitHead = git(['rev-parse', 'HEAD'], root).trim();
  let headIsAncestor = true;
  if (state.head) {
    try {
      git(['merge-base', '--is-ancestor', String(state.head), 'HEAD'], root);
      headIsAncestor = true;
    } catch {
      headIsAncestor = false;
    }
  }
  const porcelain = git(['-c', 'core.quotepath=false', 'status', '--porcelain'], root);
  const result = checkContext({
    snapshotText,
    state,
    stateBytes: Buffer.byteLength(stateRaw, 'utf8'),
    gitBranch,
    gitHead,
    headIsAncestor,
    porcelain,
    ledgerText,
  });
  process.stdout.write(JSON.stringify({ branch: gitBranch, head: gitHead, ...result }, null, 2) + '\n');
  return result.ok ? 0 : 1;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stderr.write('context-check 运行错误: ' + (err && err.message ? err.message : String(err)) + '\n');
    process.exitCode = 2;
  }
}

module.exports = { parsePorcelainPaths, checkContext, VALID_PHASES };
