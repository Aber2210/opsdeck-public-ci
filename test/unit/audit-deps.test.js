'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateAuditResult, runAuditDeps, buildNpmAuditCommand } = require('../../scripts/audit-deps.js');

function validAuditJson({ high = 0, critical = 0, moderate = 6 } = {}) {
  const vulns = {};
  for (let i = 0; i < high; i++) vulns['pkg-high-' + i] = { severity: 'high' };
  for (let i = 0; i < critical; i++) vulns['pkg-crit-' + i] = { severity: 'critical' };
  return JSON.stringify({
    auditReportVersion: 2,
    vulnerabilities: vulns,
    metadata: { vulnerabilities: { info: 0, low: 0, moderate, high, critical, total: moderate + high + critical } },
  });
}

test('NEW-AUDIT-GATE：npm audit 镜像 404 错误 JSON 且无 metadata 时必须 fail-closed（不得当 0 漏洞通过）', () => {
  const out404 = JSON.stringify({ message: '404 Not Found - POST https://registry.npmmirror.com/-/npm/v1/security/audits/quick - [NOT_IMPLEMENTED]' });
  const r = evaluateAuditResult({ status: 1, stdout: out404 }, { allow: new Set() });
  assert.equal(r.ok, false);
  assert.match(r.reason, /不可用|失败|metadata/);
});

test('NEW-AUDIT-GATE：即使 exit 0 但缺失 metadata.vulnerabilities 或 vulnerabilities 也 fail-closed', () => {
  for (const bad of ['{}', '{"metadata":{}}', '{"error":{"summary":"boom"}}']) {
    const r = evaluateAuditResult({ status: 0, stdout: bad }, { allow: new Set() });
    assert.equal(r.ok, false, bad);
  }
});

test('NEW-AUDIT-GATE：非 JSON 输出、spawn error、空 stdout 均 fail-closed', () => {
  assert.equal(evaluateAuditResult({ status: 2, stdout: 'npm ERR!' }, {}).ok, false);
  assert.equal(evaluateAuditResult({ status: null, error: new Error('ENOENT'), stdout: '' }, {}).ok, false);
});

test('合法审计结果按 high/critical 阻断，moderate/low 不阻断（与 README 门禁口径一致），LSM_AUDIT_ALLOW 豁免生效', () => {
  const clean = evaluateAuditResult({ status: 1, stdout: validAuditJson({ high: 0, critical: 0, moderate: 6 }) }, { allow: new Set() });
  assert.equal(clean.ok, true, clean.reason);
  assert.equal(clean.counts.moderate, 6);

  const highRes = evaluateAuditResult({ status: 1, stdout: validAuditJson({ high: 1, critical: 1 }) }, { allow: new Set() });
  assert.equal(highRes.ok, false);
  assert.ok(highRes.bad.length === 2);

  const allowedRes = evaluateAuditResult({ status: 1, stdout: validAuditJson({ high: 1 }) }, { allow: new Set(['pkg-high-0']) });
  assert.equal(allowedRes.ok, true, allowedRes.reason);
});

test('命令构造：优先用 execPath 直调 npm-cli.js（防 PATH 包装器）且支持 LSM_AUDIT_REGISTRY 透传', () => {
  const built = buildNpmAuditCommand({
    env: { LSM_AUDIT_REGISTRY: 'https://registry.npmjs.org' },
    execPath: process.execPath,
    fsExists: () => true,
  });
  assert.equal(built.file, process.execPath);
  assert.equal(built.options.shell, false);
  assert.ok(built.args[0].endsWith('npm-cli.js'));
  assert.ok(built.args.includes('--registry=https://registry.npmjs.org'));

  const r = runAuditDeps({
    spawnImpl: () => ({ status: 0, stdout: validAuditJson({ high: 0 }), stderr: '' }),
    env: {}, execPath: process.execPath,
  });
  assert.equal(r.ok, true, r.reason);
});
