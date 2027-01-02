#!/usr/bin/env node
/** [v12 / RB00 NEW-AUDIT-GATE] 依赖安全门禁：npm audit --json → high/critical 阻断；LSM_AUDIT_ALLOW=modA,modB 显式豁免（记录在案）。
 * Fail-closed：npm 执行异常、非 JSON 输出、错误响应 JSON（如无 metadata.vulnerabilities 的 404 message）一律 exit 1 拒绝放行。 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function buildNpmAuditCommand({ env = process.env, execPath = process.execPath, fsExists = fs.existsSync, platform = process.platform } = {}) {
  const npmCli = path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const args = fsExists(npmCli) ? [npmCli, 'audit', '--json'] : ['audit', '--json'];
  const file = fsExists(npmCli) ? execPath : (platform === 'win32' ? 'npm.cmd' : 'npm');
  if (env.LSM_AUDIT_REGISTRY && String(env.LSM_AUDIT_REGISTRY).trim()) {
    args.push('--registry=' + String(env.LSM_AUDIT_REGISTRY).trim());
  }
  if (env.LSM_AUDIT_CACHE && String(env.LSM_AUDIT_CACHE).trim()) {
    args.push('--cache=' + String(env.LSM_AUDIT_CACHE).trim());
  }
  return { file, args, options: { encoding: 'utf8', shell: !fsExists(npmCli) && platform === 'win32' } };
}

function evaluateAuditResult(res = {}, { allow = new Set() } = {}) {
  if (res.error) return { ok: false, reason: 'npm audit 执行异常：' + String(res.error.message || res.error), bad: [] };
  let j;
  try { j = JSON.parse(res.stdout || ''); } catch {
    return { ok: false, reason: 'npm audit 输出非有效 JSON（exit=' + res.status + '）', bad: [] };
  }
  const meta = j && j.metadata && j.metadata.vulnerabilities;
  if (!meta || typeof meta !== 'object' || !j.vulnerabilities || typeof j.vulnerabilities !== 'object') {
    const detail = (j && (j.message || (j.error && (j.error.summary || j.error.message || j.error.code)))) || '响应缺少 metadata.vulnerabilities';
    return { ok: false, reason: 'npm audit 不可用或返回错误（exit=' + res.status + '）：' + String(detail).slice(0, 200), bad: [] };
  }
  if (res.status !== 0 && Number(meta.high || 0) === 0 && Number(meta.critical || 0) === 0 && j.error) {
    return { ok: false, reason: 'npm audit 非零退出且带错误对象：' + String(j.error.summary || j.error).slice(0, 200), bad: [] };
  }
  const counts = {
    critical: Number(meta.critical || 0), high: Number(meta.high || 0),
    moderate: Number(meta.moderate || 0), low: Number(meta.low || 0),
  };
  const bad = [];
  for (const [name, adv] of Object.entries(j.vulnerabilities)) {
    if (adv && (adv.severity === 'high' || adv.severity === 'critical') && !allow.has(name)) bad.push(`${name}(${adv.severity})`);
  }
  if (bad.length) {
    return { ok: false, counts, bad, reason: '高危依赖：' + bad.join(', ') + '（升级或以 LSM_AUDIT_ALLOW 显式豁免）' };
  }
  return { ok: true, counts, bad: [], reason: '' };
}

function runAuditDeps({ spawnImpl = spawnSync, env = process.env, execPath = process.execPath, log = console.log, errorLog = console.error } = {}) {
  const cmd = buildNpmAuditCommand({ env, execPath });
  const r = spawnImpl(cmd.file, cmd.args, cmd.options);
  const allow = new Set(String(env.LSM_AUDIT_ALLOW || '').split(',').map(s => s.trim()).filter(Boolean));
  const verdict = evaluateAuditResult(r, { allow });
  if (verdict.counts) {
    const c = verdict.counts;
    log(`[audit-deps] critical=${c.critical} high=${c.high} moderate=${c.moderate} low=${c.low}`);
  }
  if (!verdict.ok) {
    errorLog('[audit-deps] ✗ ' + verdict.reason);
    if (verdict.bad && verdict.bad.length) {
      for (const name of allow) {
        if (r && r.stdout && r.stdout.includes(name)) log('[audit-deps] 注：LSM_AUDIT_ALLOW 含 ' + name);
      }
    }
    return verdict;
  }
  for (const [name, adv] of Object.entries(JSON.parse(r.stdout).vulnerabilities || {})) {
    if (adv && (adv.severity === 'high' || adv.severity === 'critical') && allow.has(name)) {
      log(`[audit-deps] ⚠ 豁免：${name}(${adv.severity})`);
    }
  }
  log('[audit-deps] ✓ 通过');
  return verdict;
}

if (require.main === module) {
  const v = runAuditDeps();
  process.exitCode = v.ok ? 0 : 1;
}

module.exports = { buildNpmAuditCommand, evaluateAuditResult, runAuditDeps };
