/** [N210-D] Defender 实时防护下生命周期探针纯门禁函数测试（fail-closed 不虚报） */
const { test } = require('node:test');
const assert = require('node:assert/strict');

let mod = null;
try { mod = require('../../scripts/defender-lifecycle-probe.js'); } catch { mod = null; }

const healthy = {
  appLaunched: true, servicesLaunched: 6, servicesStopped: 6,
  stopEnvelopeOk: true, survivingChildProcesses: 0, newDefenderThreats: 0,
  defenderRtpActive: true,
};

test('N210-AVP-1 evaluateDefenderProbeResult 健康完整通过返回 {ok:true,reasons:[]}', () => {
  assert.ok(mod && typeof mod.evaluateDefenderProbeResult === 'function', 'defender-lifecycle-probe 须导出 evaluateDefenderProbeResult');
  assert.deepEqual(mod.evaluateDefenderProbeResult(healthy, {}), { ok: true, reasons: [] });
});

test('N210-AVP-2 子进程残留 / 停止信封非 ok 布尔 / 启动停止次数不足 均被拦截', () => {
  assert.ok(mod && typeof mod.evaluateDefenderProbeResult === 'function');
  const r1 = mod.evaluateDefenderProbeResult({ ...healthy, survivingChildProcesses: 2 }, {});
  assert.equal(r1.ok, false);
  assert.ok(r1.reasons.join(' ').toLowerCase().includes('surviving'));
  const r2 = mod.evaluateDefenderProbeResult({ ...healthy, stopEnvelopeOk: false }, {});
  assert.equal(r2.ok, false);
  assert.ok(r2.reasons.join(' ').toLowerCase().includes('envelope'));
  const r3 = mod.evaluateDefenderProbeResult({ ...healthy, servicesLaunched: 1 }, {});
  assert.equal(r3.ok, false);
});

test('N210-AVP-3 Defender 新增威胁检测数 >0 时 fail-closed 拦截', () => {
  assert.ok(mod && typeof mod.evaluateDefenderProbeResult === 'function');
  const r = mod.evaluateDefenderProbeResult({ ...healthy, newDefenderThreats: 1 }, {});
  assert.equal(r.ok, false);
  assert.ok(r.reasons.join(' ').toLowerCase().includes('threat'));
});

test('N210-AVP-4 Defender RTP 激活要求：默认要求激活（被动态判失败），显式 requireDefenderActive:false 时如实记录但不强拦', () => {
  assert.ok(mod && typeof mod.evaluateDefenderProbeResult === 'function');
  const passive = { ...healthy, defenderRtpActive: false };
  const rDefault = mod.evaluateDefenderProbeResult(passive, {});
  assert.equal(rDefault.ok, false, '默认必须要求 Defender 实时防护激活（用于 Actions 干净 VM）');
  const rOptOut = mod.evaluateDefenderProbeResult(passive, { requireDefenderActive: false });
  assert.deepEqual(rOptOut, { ok: true, reasons: [] }, '本地被动模式探针自检可显式 --no-require-rtp 只验证流程机制');
});

test('N210-AVP-5 parseProbeArgs 解析 --exe/--app/--out/--workdir/--no-require-rtp 及未知参数拒绝', () => {
  assert.ok(mod && typeof mod.parseProbeArgs === 'function');
  const a = mod.parseProbeArgs(['--exe', '/bin/electron', '--out', '/tmp/r.json', '--workdir', '/tmp/w', '--no-require-rtp']);
  assert.equal(a.exe, '/bin/electron');
  assert.equal(a.out, '/tmp/r.json');
  assert.equal(a.workDir, '/tmp/w');
  assert.equal(a.requireDefenderActive, false);
  assert.throws(() => mod.parseProbeArgs(['--bad']), /unknown/i);
  assert.throws(() => mod.parseProbeArgs([]), /exe/i, '缺 --exe 抛错');
});
