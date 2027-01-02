/** [N210-D] soak-harness 纯函数门禁/时长解析/斜率计算与真实子进程+FTS mini 端到端 soak 验证 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('path');

let lib = null;
try { lib = require('../../scripts/soak-harness.js'); } catch { lib = null; }

test('N210-SOAK-1 parseDurationMs 支持 --minutes/--hours/durationMs、边界钳制与非法输入拒绝', () => {
  assert.ok(lib && typeof lib.parseDurationMs === 'function', 'soak-harness 须导出 parseDurationMs');
  assert.equal(lib.parseDurationMs({ minutes: 8 }), 8 * 60 * 1000);
  assert.equal(lib.parseDurationMs({ hours: 24 }), 24 * 3600 * 1000);
  assert.equal(lib.parseDurationMs({ durationMs: 5000 }), 5000);
  assert.equal(lib.parseDurationMs({ minutes: 0.01 }), 3000, '低于最小 3s 的时长钳制到下限 3000ms');
  assert.throws(() => lib.parseDurationMs({ minutes: -5 }), /duration|minutes|hours/i, '负时长拒绝抛错');
  assert.throws(() => lib.parseDurationMs({ minutes: 'abc' }), /duration|minutes|hours/i, '非数字时长拒绝抛错');
  assert.throws(() => lib.parseDurationMs({ hours: 25 }), /duration|24|limit|max/i, '超过 24h 单跑上限拒绝抛错');
});

test('N210-SOAK-2 computeLinearSlopePerHour 最小二乘斜率（每小时单位）计算准确', () => {
  assert.ok(lib && typeof lib.computeLinearSlopePerHour === 'function', 'soak-harness 须导出 computeLinearSlopePerHour');
  // 1 小时增长 60 MB：点 [0,100], [1800000,130], [3600000,160] → 斜率 60 MB/h
  const pts = [{ t: 0, v: 100 }, { t: 1800000, v: 130 }, { t: 3600000, v: 160 }];
  const s = lib.computeLinearSlopePerHour(pts);
  assert.ok(Math.abs(s - 60) < 1e-6, `斜率应约 60，实际 ${s}`);
  assert.equal(lib.computeLinearSlopePerHour([{ t: 0, v: 10 }]), 0, '单点斜率为 0');
  assert.equal(lib.computeLinearSlopePerHour([]), 0);
  // 负斜率（内存下降/GC 后回落）如实为负
  const neg = lib.computeLinearSlopePerHour([{ t: 0, v: 200 }, { t: 3600000, v: 150 }]);
  assert.ok(Math.abs(neg - (-50)) < 1e-6);
});

test('N210-SOAK-3 evaluateSoakMetrics 门禁规则：全零故障通过、端口冲突/停止超时/FTS 不一致/泄漏逐项拦截', () => {
  assert.ok(lib && typeof lib.evaluateSoakMetrics === 'function', 'soak-harness 须导出 evaluateSoakMetrics');
  const base = {
    durationMs: 10 * 60 * 1000, cyclesCompleted: 100, minCyclesExpected: 20,
    stopTimeouts: 0, stopErrors: 0, portRebindFailures: 0, launchFailures: 0,
    ftsPersistFailures: 0, ftsSearchFailures: 0, ftsRestartRecoveryFailures: 0,
    unexpectedChildErrors: 0, survivingManagedProcesses: 0,
    rssFirstHalfMeanMb: 120, rssSecondHalfMeanMb: 122, rssGrowthMb: 2, rssSlopeMbPerHour: 12,
  };
  const okR = lib.evaluateSoakMetrics(base, {});
  assert.deepEqual(okR, { ok: true, reasons: [] }, '健康指标全部通过门禁');

  const cases = [
    ['portRebindFailures', 1, 'port'], ['stopTimeouts', 2, 'timeout'], ['launchFailures', 1, 'launch'],
    ['ftsPersistFailures', 1, 'persist'], ['ftsSearchFailures', 1, 'search'], ['ftsRestartRecoveryFailures', 1, 'fts'],
    ['survivingManagedProcesses', 1, 'surviving'], ['unexpectedChildErrors', 1, 'child'],
  ];
  for (const [k, val, expectSub] of cases) {
    const r = lib.evaluateSoakMetrics({ ...base, [k]: val }, {});
    assert.equal(r.ok, false, `${k}=${val} 应判不通过`);
    assert.ok(r.reasons.join(' ').toLowerCase().includes(expectSub), `原因应含 ${expectSub}：${r.reasons.join(',')}`);
  }
  // 长周期 RSS 斜率门（≥20min 启用）：短时不启用斜率门、长时斜率超阈值拦截
  const longBadSlope = { ...base, durationMs: 60 * 60 * 1000, rssSlopeMbPerHour: 250 };
  assert.equal(lib.evaluateSoakMetrics(longBadSlope, {}).ok, false, '1h 长跑 RSS 斜率 250MB/h 超上限应判泄漏趋势不通过');
  const shortHighSlope = { ...base, durationMs: 60 * 1000, rssSlopeMbPerHour: 900, rssGrowthMb: 30 };
  assert.equal(lib.evaluateSoakMetrics(shortHighSlope, {}).ok, true, '1 分钟短跑受 JIT/GC 暖机斜率噪声影响，不误用小时斜率门');
});

test('N210-SOAK-4 buildReport 输出 schemaVersion/ok/reasons 与原始指标一致，纯函数可序列化', () => {
  assert.ok(lib && typeof lib.buildReport === 'function', 'soak-harness 须导出 buildReport');
  const raw = {
    durationMs: 30000, cyclesCompleted: 10, minCyclesExpected: 5,
    stopTimeouts: 0, stopErrors: 0, portRebindFailures: 0, launchFailures: 0,
    ftsPersistFailures: 0, ftsSearchFailures: 0, ftsRestartRecoveryFailures: 0,
    unexpectedChildErrors: 0, survivingManagedProcesses: 0,
    rssFirstHalfMeanMb: 80, rssSecondHalfMeanMb: 82, rssGrowthMb: 4, rssSlopeMbPerHour: 8,
  };
  const rep = lib.buildReport(raw, { startedAt: '2027-01-01T00:00:00Z', mode: 'node-child-process-service' });
  assert.equal(rep.schemaVersion, 1);
  assert.equal(rep.ok, true);
  assert.deepEqual(rep.reasons, []);
  assert.equal(rep.cyclesCompleted, 10);
  assert.equal(rep.mode, 'node-child-process-service');
  const s = JSON.stringify(rep);
  assert.ok(s.length > 100 && JSON.parse(s).ok === true);
});

test('N210-SOAK-5 parseCliArgs 解析 --minutes/--hours/--out/--workdir/--soak-minutes 与非法参数报错', () => {
  assert.ok(lib && typeof lib.parseCliArgs === 'function', 'soak-harness 须导出 parseCliArgs');
  const a = lib.parseCliArgs(['--minutes', '8', '--out', '/tmp/r.json', '--workdir', '/tmp/w']);
  assert.equal(a.minutes, 8);
  assert.equal(a.reportPath, '/tmp/r.json');
  assert.equal(a.workDir, '/tmp/w');
  assert.equal(a.durationMs, 8 * 60 * 1000);
  const b = lib.parseCliArgs(['--hours', '24', '--cleanup']);
  assert.equal(b.durationMs, 24 * 3600 * 1000);
  assert.equal(b.cleanup, true);
  assert.throws(() => lib.parseCliArgs(['--unknown-flag']), /unknown|arg|flag/i);
  assert.throws(() => lib.parseCliArgs(['--minutes']), /value|minutes/i, '缺值参数抛错');
});

test('N210-SOAK-6 真实 mini soak（~6–15s）：固定端口 HTTP 子进程反复停止-端口重绑-重启 + 真实 FTS 写入落盘检索 + 收尾零残留', { timeout: 90000 }, async () => {
  assert.ok(lib && typeof lib.runSoak === 'function', 'soak-harness 须导出 runSoak');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-soak-mini-'));
  try {
    const report = await lib.runSoak({
      durationMs: 9000,   /* 目标轮数模式下作为墙钟安全上限基准（loopWallCapMs = max(durationMs*4, 120s)） */
      targetCycles: 4,
      sampleIntervalMs: 500,
      cycleIntervalMs: 400,
      logLinesPerCycle: 12,
      outDir: tmpRoot,
      label: 'mini-e2e',
      avContext: 'unit-test-local',
    });
    assert.equal(report.ok, true, `mini soak 应整体通过门禁，实际 reasons=${JSON.stringify(report.reasons)} cycles=${report.cyclesCompleted} portFail=${report.portRebindFailures} stopTimeout=${report.stopTimeouts} launchFail=${report.launchFailures} ftsFail=${report.ftsPersistFailures + report.ftsSearchFailures}`);
    assert.equal(report.cyclesCompleted, 4, `目标轮数模式须精确完成 4 轮启停循环（不受并行负载影响），实际 ${report.cyclesCompleted}`);
    assert.ok(report.stops >= 3 && report.starts >= 3, '真实执行了多次停止与启动');
    assert.equal(report.stopTimeouts, 0, 'N210-B 停止原语在 mini soak 中零超时');
    assert.equal(report.portRebindFailures, 0, '端口重绑零失败（无重启端口冲突）');
    assert.ok(report.portFreeWaitMaxMs < 3000, '停止后端口释放重绑等待有界');
    assert.equal(report.ftsSearchFailures, 0, 'FTS canary 检索零失败');
    assert.equal(report.survivingManagedProcesses, 0, '收尾后无残留被管子进程');
    assert.ok(fs.existsSync(path.join(tmpRoot, 'soak-report.json')), '报告文件已写盘');
    assert.ok(fs.existsSync(path.join(tmpRoot, 'soak-samples.jsonl')), 'JSONL 采样文件已写盘');
  } finally { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {} }
});

test('N210-SOAK-7 evaluateSoakMetrics 对 wallCapExceeded:true 硬门禁拦截，wallCapExceeded:false 不误伤', () => {
  assert.ok(lib && typeof lib.evaluateSoakMetrics === 'function');
  const base = {
    durationMs: 10 * 60 * 1000, cyclesCompleted: 50, minCyclesExpected: 5,
    stopTimeouts: 0, stopErrors: 0, portRebindFailures: 0, launchFailures: 0,
    ftsPersistFailures: 0, ftsPersistPartial: 0, ftsSearchFailures: 0, ftsRestartRecoveryFailures: 0,
    logWriteFailures: 0, unexpectedChildErrors: 0, survivingManagedProcesses: 0,
    rssGrowthMb: 1, rssSlopeMbPerHour: 1, aborted: false, wallCapExceeded: false,
  };
  assert.equal(lib.evaluateSoakMetrics(base).ok, true);
  const bad = lib.evaluateSoakMetrics(Object.assign({}, base, { wallCapExceeded: true }));
  assert.equal(bad.ok, false);
  assert.ok(bad.reasons.some(r => /wall cap/i.test(r)), 'reasons 须包含 wallCapExceeded 原因');
});

test('N210-SOAK-8 时间驱动模式（不传 targetCycles）runSoak 正常到期退出且 wallCapExceeded:false、门禁 ok:true', async () => {
  assert.ok(lib && typeof lib.runSoak === 'function');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-soak-time-'));
  try {
    const report = await lib.runSoak({
      durationMs: 4000,
      minCycles: 1,
      sampleIntervalMs: 500,
      cycleIntervalMs: 150,
      logLinesPerCycle: 8,
      outDir: tmpRoot,
      label: 'time-driven',
      avContext: 'unit-test-local',
    });
    assert.equal(report.wallCapExceeded, false, `时间驱动模式正常到期不得置 wallCapExceeded，实际 reasons=${JSON.stringify(report.reasons)}`);
    assert.equal(report.aborted, false);
    assert.ok(report.cyclesCompleted >= 1, `时间驱动模式至少完成 1 轮，实际 ${report.cyclesCompleted}`);
    assert.equal(report.ok, true, `时间驱动模式 soak 门禁须通过，实际 reasons=${JSON.stringify(report.reasons)}`);
  } finally { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {} }
});

test('N210-SOAK-9 CLI 真实子进程 --workdir 驱动采样目录与 workflow 拷贝契约（soak-samples.jsonl 落在指定 workdir）', () => {
  const cp = require('node:child_process');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-soak-cli-wd-'));
  try {
    const workDir = path.join(tmpRoot, 'cli-work');   /* 故意不预建，验证 runSoak 自动创建 */
    const reportDir = path.join(tmpRoot, 'soak-reports');
    fs.mkdirSync(reportDir, { recursive: true });      /* 与 av-soak-verify.yml 预建 soak-reports 一致 */
    const reportFile = path.join(reportDir, 'soak-report.json');
    const script = path.join(__dirname, '..', '..', 'scripts', 'soak-harness.js');
    const r = cp.spawnSync(process.execPath, [
      script, '--duration-ms', '3200', '--min-cycles', '1', '--cycle-ms', '150',
      '--workdir', workDir, '--out', reportFile, '--label', 'cli-workdir-contract', '--av-context', 'unit-cli',
    ], { encoding: 'utf8', timeout: 120000, windowsHide: true });
    assert.equal(r.status, 0, `CLI soak 应 exit 0，实际 status=${r.status} stderr=${String(r.stderr || '').slice(-800)}`);
    const samplesInWork = path.join(workDir, 'soak-samples.jsonl');
    assert.ok(fs.existsSync(samplesInWork), `workflow 约定的 ${samplesInWork} 必须存在（--workdir 不得被忽略）`);
    assert.ok(fs.statSync(samplesInWork).size > 50, 'soak-samples.jsonl 内容非空');
    assert.ok(fs.existsSync(reportFile), '指定 --out 报告文件存在');
    const rep = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
    assert.equal(path.resolve(rep.workDir), path.resolve(workDir), `runSoak 实际工作目录须等于 --workdir（实际 ${rep.workDir}）`);
    assert.equal(rep.ok, true, `CLI soak 报告门禁通过，实际 reasons=${JSON.stringify(rep.reasons)}`);
    assert.equal(fs.existsSync(path.join(workDir, 'soak.lock')), false, 'CLI 结束后 soak.lock 已释放');
  } finally { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {} }
});
