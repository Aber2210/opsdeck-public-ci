/** RB11C 收尾修复回归：UC-080/081/084/085/100/101/102 与 C-MISS-01..10 漏提承诺行为断言（全部调用真实模块/CLI/Worker） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..', '..');
const RTC = require('../../scripts/runtime-config-lib.js');
const { resolveSigningEnv } = require('../../scripts/pack-config-lib.js');
const { createDataService } = require('../../scripts/data-service.js');
const { createAgentService } = require('../../scripts/agent-service.js');
const { createLanService } = require('../../scripts/lan-service.js');
const { verifyAssertion } = require('../../scripts/webauthn-lib.js');
const { parseWinServiceQc, parseScQc } = require('../../scripts/migrate-lib.js');
const { checkSite } = require('../../scripts/check-docs-site.js');
const { sanitizeDeep, isValidServiceId } = (() => {
  const u = require('../../scripts/util-lib.js');
  const n = require('../../scripts/normalize-lib.js');
  return { sanitizeDeep: u.sanitizeDeep, isValidServiceId: n.isValidServiceId };
})();

const readRoot = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const mkTmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rmTmp = dir => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} };
function runNode(args, opts = {}) {
  return cp.spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60000, windowsHide: true, ...opts });
}

function mkDataSvc(over = {}) {
  const tmp = over.tmp || mkTmp('lsm-rb11c-data-');
  const db = over.db || { services: [], terminals: [], audit: [], settings: { lan: {} } };
  const logs = path.join(tmp, 'logs'), analysis = path.join(tmp, 'analysis');
  fs.mkdirSync(logs, { recursive: true }); fs.mkdirSync(analysis, { recursive: true });
  const svc = createDataService({
    getDb: () => db, saveDb: () => {}, hasCycle: () => false, t: k => k, auditLog: () => {},
    app: { getPath: () => tmp, getVersion: () => '15.0.2' },
    fts: { ready: true, fatal: false }, ptyMod: null, urlState: new Map(),
    stopServiceById: () => {}, launchServiceById: () => ({ ok: true }), killTree: () => {},
    whichSync: over.whichSync || (exe => (exe === 'node' ? '/usr/bin/node' : exe === 'python' ? '/usr/bin/python' : null)),
    analysisDir: () => analysis, logsDir: () => logs,
    fetchFn: over.fetchFn || (async () => ({ ok: false })),
    platform: over.platform || 'linux', arch: 'x64',
  });
  return { svc, db, tmp };
}

function mkAgentSvc(over = {}) {
  const tmp = mkTmp('lsm-rb11c-agent-');
  const db = {
    services: over.services || [{ id: 'abcdef12', name: 'svc-a', path: tmp }],
    settings: { agent: over.agent || { enabled: true, whitelist: ['restart-service', 'prune-logs'], autoApprove: false } },
    agentProposals: [],
  };
  const running = new Map(over.running || [['abcdef12', { pid: 1234 }]]);
  const audit = [], launched = [], stopped = [], killed = [], timers = [];
  const svc = createAgentService({
    getDb: () => db, saveDb: () => {}, uuid: (() => { let i = 0; return () => `prop-${++i}`; })(),
    sanitizeDeep, isValidServiceId, t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    auditLog: (a, d) => audit.push([a, d]), send: () => {}, pushLog: () => {},
    running,
    launchServiceById: id => { launched.push(id); return { ok: true }; },
    stopServiceById: id => { stopped.push(id); running.delete(id); return { ok: true }; },
    killTree: pid => killed.push(pid),
    logBuf: new Map(), logBatcher: { discard: () => {} }, logLimit: 50,
    fts: { ready: false, worker: null },
    analysisDir: () => path.join(tmp, 'analysis'), logsDir: () => path.join(tmp, 'logs'),
    now: () => 1700000000000,
    setTimeoutFn: (fn, ms) => { const h = { fn, ms, unref() {} }; timers.push(h); return h; },
    clearTimeoutFn: () => {},
  });
  return { svc, db, running, audit, launched, stopped, killed, timers, cleanup: () => rmTmp(tmp) };
}

test('UC-080：vitepress 已在 devDependencies 声明且真实安装，文档站脚本与断链检查可用', () => {
  const pkg = JSON.parse(readRoot('package.json'));
  assert.ok(pkg.devDependencies && pkg.devDependencies.vitepress, 'package.json devDependencies 必须声明 vitepress');
  assert.equal(pkg.scripts['docs:dev'], 'vitepress dev docs-site');
  assert.ok(pkg.scripts['docs:build'].includes('vitepress build docs-site'));
  const vpPkg = JSON.parse(fs.readFileSync(require.resolve('vitepress/package.json'), 'utf8'));
  assert.match(vpPkg.version, /^1\./, '安装稳定 vitepress 1.x');
  const r = checkSite();
  assert.deepEqual(r.errors, [], 'docs-site 断链/导航/契约检查零错误');
  assert.ok(r.files >= 10 && r.links > 0);
});

test('UC-081：SECURITY.md 使用真实 GitHub 私密安全通告渠道且无占位邮箱/假 PGP 指纹', () => {
  const sec = readRoot('SECURITY.md');
  assert.ok(!sec.includes('<your-domain>'), '不得残留 <your-domain> 占位域名');
  assert.ok(!sec.includes('PGP 指纹占位'), '不得残留 PGP 指纹占位假行');
  assert.ok(!/security@[A-Za-z0-9.-]*<|security@<|security@your/i.test(sec), '不得残留占位 security@ 邮箱');
  assert.ok(sec.includes('https://github.com/Aber2210/deck-compass/security/advisories/new'), '须含主发布仓 GitHub 私密安全通告链接');
  assert.ok(sec.includes('https://github.com/Aber2210/deck-compass/security'), '须含仓库 Security 标签页指引');
  assert.ok(sec.includes('72') && sec.includes('90'), '保留 72h 确认 / 90 天披露窗口目标');
  assert.ok(/PGP/.test(sec) && /未单独公布|未公布/.test(sec), '如实说明未公布 PGP 公钥指纹并优先用 GitHub 加密通告');
});

test('UC-084：docs/05 backport 示例带必填参数且 remediation-state 所有 quote 仍为子串', () => {
  const doc = readRoot('docs/05-使用指南.md');
  const line = doc.split(/\r?\n/).find(l => l.includes('npm run backport')) || '';
  assert.ok(line.includes('--target') && line.includes('--since'), 'backport 文档示例须含 --target 与 --since 参数');
  assert.ok(line.includes('dry') || line.includes('干跑') || line.includes('临时 worktree'), '说明 backport 仅干跑生成计划不直改分支');
  const state = JSON.parse(readRoot('docs/remediation-state.json'));
  for (const item of state.next_round_claims_additions || []) {
    assert.ok(doc.includes(item.quote), `next_round_claims_additions quote 须为 docs/05 子串：${item.quote}`);
  }
});

test('UC-100：validateRuntimeConfig 拒绝非法 signing 字段类型且无 no-op 死循环，合法配置零 issue', () => {
  const libSrc = readRoot('scripts/runtime-config-lib.js');
  assert.ok(!libSrc.includes('void k'), '不得保留 void k 空转死循环');
  const base = JSON.parse(readRoot('runtime-config.json'));
  assert.deepEqual(RTC.validateRuntimeConfig(base), [], '默认 runtime-config.json 必须通过校验');
  for (const bad of [
    { passwordFile: 123 },
    { passwordFile: null },
    { certificateFile: { path: 'x' } },
    { certificateFile: 42 },
    { passwordEnv: false },
    { enabled: 'yes' },
  ]) {
    const cfg = RTC.deepMerge(base, { signing: bad });
    const issues = RTC.validateRuntimeConfig(cfg);
    assert.ok(issues.length > 0, `非法 signing 配置 ${JSON.stringify(bad)} 必须产生 issues`);
  }
});

test('UC-101：publicRuntimeView 用户 uiExamples 自定义优先、缺省回退 endpoints；纯死键已移除', () => {
  const base = JSON.parse(readRoot('runtime-config.json'));
  const custom = RTC.deepMerge(base, {
    endpoints: { llmDefaultEndpoint: 'https://default-llm.example/v1/chat', ntfyDefaultBaseUrl: 'https://default-ntfy.example' },
    uiExamples: { llmEndpoint: 'https://user-llm.example/custom', ntfyUrl: 'https://user-ntfy.example/topic' },
  });
  const pub1 = RTC.publicRuntimeView(custom);
  assert.equal(pub1.uiExamples.llmEndpoint, 'https://user-llm.example/custom');
  assert.equal(pub1.uiExamples.ntfyUrl, 'https://user-ntfy.example/topic');
  const fallback = RTC.publicRuntimeView(RTC.deepMerge(custom, { uiExamples: { llmEndpoint: '', ntfyUrl: '' } }));
  assert.equal(fallback.uiExamples.llmEndpoint, 'https://default-llm.example/v1/chat');
  assert.equal(fallback.uiExamples.ntfyUrl, 'https://default-ntfy.example');
  assert.equal(pub1.signing, undefined, '公开视图不泄露 signing');

  assert.equal(Object.prototype.hasOwnProperty.call(base.update, 'mockDownloadBaseEnvVar'), false, '零消费死键 mockDownloadBaseEnvVar 应移除');
  assert.equal(Object.prototype.hasOwnProperty.call(base.shells, 'posixSh'), false, '零消费死键 shells.posixSh 应移除');
  assert.ok(base.update.mockReleaseEnvVar, '有消费方的 mockReleaseEnvVar 保留');
  assert.ok(Array.isArray(base.shells.posixBash) && Array.isArray(base.shells.posixZsh));
});

test('UC-102：signing 默认关闭且无开发者本机证书路径，env 显式密码仍经 resolveSigningEnv 生效', () => {
  const base = JSON.parse(readRoot('runtime-config.json'));
  assert.equal(base.signing.enabled, false);
  assert.equal(base.signing.certificateFile, '');
  assert.equal(base.signing.passwordFile, '');
  assert.ok(!/D:\\Agent|selfsigned\.pfx|key\.txt/i.test(JSON.stringify(base.signing)), 'signing 不得含开发者机器个人路径');
  const se = resolveSigningEnv({ signing: base.signing, env: { CSC_KEY_PASSWORD: 'explicit-pw-from-env' } });
  assert.equal(se.CSC_KEY_PASSWORD, 'explicit-pw-from-env');
  assert.equal(se.CSC_LINK, undefined, 'certificateFile 为空时 resolveSigningEnv 不注入本机证书路径');
  const loaded = RTC.loadRuntimeConfig({ env: {} });
  assert.equal(loaded.signing.enabled, false);
});

/* ==================== C-MISS-01..10（R1-C-12 漏提承诺回归断言） ==================== */

test('C-MISS-01：PM2 dump/ecosystem、compose、systemd、supervisor 扫描与勾选导入（docs/05:142-143）', async () => {
  const tmp = mkTmp('lsm-cmiss01-');
  try {
    const dir = path.join(tmp, 'proj');
    fs.mkdirSync(dir);
    const pm2Dump = path.join(dir, 'dump.json');
    fs.writeFileSync(pm2Dump, JSON.stringify({ apps: [{ name: 'pm2-api', script: path.join(dir, 'app.js'), cwd: dir, interpreter: 'node' }] }));
    const pm2Eco = path.join(dir, 'ecosystem.config.js');
    fs.writeFileSync(pm2Eco, `module.exports = { apps: [{ name: 'pm2-worker', script: '${path.join(dir, 'worker.js').replace(/\\/g, '/')}', cwd: '${dir.replace(/\\/g, '/')}' }] };`);
    const compose = path.join(dir, 'docker-compose.yml');
    fs.writeFileSync(compose, 'services:\n  web:\n    container_name: web-c\n    ports:\n      - "8080:80"\n');
    const sysDir = path.join(dir, 'systemd');
    fs.mkdirSync(sysDir);
    fs.writeFileSync(path.join(sysDir, 'demo.service'), '[Unit]\nDescription=Demo Unit\n[Service]\nExecStart=/usr/bin/demo --serve\nWorkingDirectory=/opt/demo\n');
    const sup = path.join(dir, 'sup.conf');
    fs.writeFileSync(sup, '[program:sup-worker]\ncommand=/usr/bin/python worker.py\ndirectory=/srv/worker\n');

    const { svc, db } = mkDataSvc({ tmp });
    const kinds = [['pm2-dump', pm2Dump], ['pm2-ecosystem', pm2Eco], ['compose', compose], ['systemd', sysDir], ['supervisor', sup]];
    const allItems = [];
    for (const [kind, p] of kinds) {
      const r = await svc.migrateScan({ kind, path: p });
      assert.equal(r.ok, true, `${kind} 扫描成功: ${JSON.stringify(r)}`);
      assert.ok(r.items.length >= 1, `${kind} 至少解析出一项`);
      for (const it of r.items) assert.ok(it.name && it.cwd && it.cmd, `${kind} 项具备 name/cwd/cmd`);
      allItems.push(...r.items);
    }
    const ports = allItems.filter(x => x.source === 'compose').map(x => x.port);
    assert.deepEqual(ports, [8080], 'compose 宿主机端口映射解析正确');
    // 勾选导入：仅导入其中 2 项
    const chosen = [allItems[0], allItems[3]];
    const imp = svc.migrateImport({ items: chosen });
    assert.deepEqual(imp, { ok: true, n: 2 });
    assert.equal(db.services.length, 2, '仅勾选的条目进入服务列表');
    assert.deepEqual(db.services.map(s => s.commands[0].cmd), chosen.map(x => x.cmd));
  } finally { rmTmp(tmp); }
});

test('C-MISS-02：K8s / launchd / Windows 服务 / Nomad 导入解析（docs/05:156-157，UC-077 非空 cwd）', async () => {
  const tmp = mkTmp('lsm-cmiss02-');
  try {
    const k8sFile = path.join(tmp, 'deploy.yaml');
    fs.writeFileSync(k8sFile, 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: nginx-dep\nspec:\n  template:\n    spec:\n      containers:\n      - name: nginx\n        image: nginx:1.27\n        ports:\n        - containerPort: 8081\n');
    const plistFile = path.join(tmp, 'com.demo.plist');
    fs.writeFileSync(plistFile, '<plist><dict><key>Label</key><string>com.demo.agent</string><key>ProgramArguments</key><array><string>/usr/local/bin/demo</string><string>--run</string></array><key>WorkingDirectory</key><string>/var/demo</string></dict></plist>');
    const nomadFile = path.join(tmp, 'job.json');
    fs.writeFileSync(nomadFile, JSON.stringify({ TaskGroups: [{ Name: 'web', Tasks: [{ Name: 'api-task', Config: { command: '/bin/api', args: ['--port', '9000'] } }] }] }));

    const { svc, db } = mkDataSvc({ tmp });
    const k8s = await svc.migrateScan({ kind: 'k8s', path: k8sFile });
    assert.equal(k8s.ok, true);
    assert.equal(k8s.items.length, 1);
    assert.ok(k8s.items[0].cmd.includes('kubectl apply') && k8s.items[0].port === 8081);
    const ld = await svc.migrateScan({ kind: 'launchd', path: plistFile });
    assert.equal(ld.ok, true);
    assert.equal(ld.items[0].cmd, '/usr/local/bin/demo --run');
    const nom = await svc.migrateScan({ kind: 'nomad-json', path: nomadFile });
    assert.equal(nom.ok, true);
    assert.equal(nom.items[0].cmd, '/bin/api --port 9000');
    const scOut = '[SC] QueryServiceConfig SUCCESS\r\nSERVICE_NAME: MySvc\r\n        BINARY_PATH_NAME   : C:\\svc\\bin.exe -k run\r\n';
    assert.equal(parseScQc(scOut).name, 'MySvc');
    const win = parseWinServiceQc(scOut, tmp);
    assert.ok(win && win.cwd && win.cmd === 'C:\\svc\\bin.exe -k run', 'Windows 服务解析项 cwd 非空可导入（UC-077）');

    const sel = [k8s.items[0], ld.items[0], nom.items[0], win];
    const imp = svc.migrateImport({ items: sel });
    assert.deepEqual(imp, { ok: true, n: 4 });
    assert.equal(db.services.length, 4);
  } finally { rmTmp(tmp); }
});

test('C-MISS-03：lsm-plugin CLI init 起模板 + test 自动本地 mock 跑 3 次探针全过（docs/05:165-166）', () => {
  const tmp = mkTmp('lsm-cmiss03-');
  try {
    const name = 'rb11cprobe';
    const rInit = runNode([path.join(ROOT, 'scripts/lsm-plugin.js'), 'init', name], { cwd: tmp });
    assert.equal(rInit.status, 0, `init 退出码 0: ${rInit.stderr || rInit.stdout}`);
    const pDir = path.join(tmp, name);
    const manifest = JSON.parse(fs.readFileSync(path.join(pDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.name, name);
    const rTest = runNode([path.join(ROOT, 'scripts/lsm-plugin.js'), 'test', pDir], { cwd: tmp, env: Object.assign({}, process.env, { LSM_MOCK_PORT: '' }) });
    assert.equal(rTest.status, 0, `test 退出码 0: ${rTest.stdout}\n${rTest.stderr}`);
    for (const i of [1, 2, 3]) assert.ok(rTest.stdout.includes(`run ${i}: ✓ 健康`), `第 ${i} 次探针健康`);
    assert.ok(rTest.stdout.includes('已使用自动本地 mock'), '未指定端口时自动起本地 HTTP mock');
  } finally { rmTmp(tmp); }
}, { timeout: 60000 });

test('C-MISS-04：docs:dev 脚本与 backport CLI 带参数行为符合手册（docs/05:203-204）', () => {
  const pkg = JSON.parse(readRoot('package.json'));
  assert.equal(pkg.scripts.backport, 'node scripts/backport.js');
  assert.equal(pkg.scripts['docs:dev'], 'vitepress dev docs-site');
  const rNoArg = runNode([path.join(ROOT, 'scripts/backport.js')]);
  assert.equal(rNoArg.status, 1, '缺 --target 时 backport 退出 1');
  assert.ok(rNoArg.stderr.includes('--target') && rNoArg.stderr.includes('--since'), 'stderr 打印用法说明');

  const tmp = mkTmp('lsm-cmiss04-');
  try {
    const gitCwd = path.join(tmp, 'repo');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(gitCwd, { recursive: true });
    const git = args => {
      const r = cp.spawnSync('git', ['-C', gitCwd, ...args], { encoding: 'utf8', windowsHide: true });
      assert.equal(r.status, 0, 'fixture git ' + args.join(' ') + ': ' + (r.stderr || r.stdout));
      return (r.stdout || '').trim();
    };
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    git(['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(gitCwd, 'base.txt'), 'base\n');
    git(['add', '-A']); git(['commit', '-q', '-m', 'init']);
    git(['tag', 'v-base']);
    git(['branch', 'lts/15.x']);
    fs.writeFileSync(path.join(gitCwd, 'base.txt'), 'base\nfix\n');
    git(['add', '-A']); git(['commit', '-q', '-m', 'fix: portable backport entry']);

    const rRun = runNode([path.join(ROOT, 'scripts/backport.js'), '--target', 'lts/15.x', '--since', 'v-base', '--out', outDir, '--json'], { cwd: gitCwd });
    assert.equal(rRun.status, 0, `backport 隔离临时仓 --target lts/15.x --since v-base 成功: ${rRun.stderr}`);
    const plan = JSON.parse(fs.readFileSync(path.join(outDir, 'backport-plan.json'), 'utf8'));
    assert.equal(plan.target, 'lts/15.x');
    assert.equal(plan.summary.total, 1, 'v-base..HEAD 恰好 1 个 fix 提交');
    assert.equal(plan.summary.clean, 1, '该提交在 lts/15.x 可干净回移');
    assert.ok(fs.existsSync(path.join(outDir, 'backport-plan.sh')), '生成 backport-plan.sh');
  } finally { rmTmp(tmp); }
});

function runFtsWorker(dir) {
  return new Promise((res, rej) => {
    const w = new Worker(new URL(pathToFileURL(path.join(ROOT, 'scripts/fts-worker.js')).href), { workerData: { dir } });
    const onErr = e => rej(e);
    w.once('error', onErr);
    w.on('message', function m(msg) { if (msg.cmd === 'ready') { w.off('message', m); w.off('error', onErr); res(w); } });
  });
}
let ftsRef = 0;
function ftsReq(w, msg, waitCmd = 'result') {
  return new Promise((res, rej) => {
    const ref = ++ftsRef;
    const t = setTimeout(() => rej(new Error('fts timeout ' + waitCmd)), 20000);
    w.on('message', function m(r) {
      if (r.cmd === waitCmd && (waitCmd !== 'result' || r.ref === ref)) {
        clearTimeout(t); w.off('message', m); res(r.payload || r);
      }
    });
    w.postMessage(waitCmd === 'result' ? Object.assign({ ref }, msg) : msg);
  });
}

test('C-MISS-05：FTS ≥3 中文字符子串、<3 模糊降级、按服务过滤供跳转重放与 20 万行上限（docs/05:67-68）', { timeout: 60000 }, async () => {
  const tmp = mkTmp('lsm-cmiss05-');
  let w = null;
  try {
    const s1 = 'aaaaaaaa-1111-2222-3333-444444444444', s2 = 'bbbbbbbb-1111-2222-3333-444444444444';
    const rows1 = [
      { text: '数据库连接超时重试中', ts: 1000, stream: 'err' },
      { text: '数据库迁移成功完成', ts: 2000, stream: 'out' },
    ];
    fs.writeFileSync(path.join(tmp, s1 + '.log'), rows1.map(x => JSON.stringify(x)).join('\n') + '\n');
    fs.writeFileSync(path.join(tmp, s2 + '.log'), JSON.stringify({ text: '其他服务数据库告警', ts: 3000, stream: 'err' }) + '\n');
    w = await runFtsWorker(tmp);

    const r3 = await ftsReq(w, { cmd: 'search', p: { q: '数据库' } });
    assert.equal(r3.ok, true);
    assert.equal(r3.results.length, 3, '3 字符中文走 FTS 子串检索命中全部 3 行');
    assert.ok(r3.results.some(r => r.snip.includes('⟦')), 'FTS 检索返回高亮 snippet');

    const r2 = await ftsReq(w, { cmd: 'search', p: { q: '库连' } });
    assert.equal(r2.ok, true);
    assert.equal(r2.results.length, 1, '2 字符（<3）降级模糊 LIKE 命中');
    assert.ok(r2.results[0].snip.includes('库连'), 'LIKE 降级分支 text AS snip 返回原文片段');

    const rSvc = await ftsReq(w, { cmd: 'search', p: { q: '数据库', serviceId: s1 } });
    assert.equal(rSvc.results.length, 2, 'serviceId 过滤限定单服务（支撑点击跳转到该服务）');
    for (const r of rSvc.results) assert.equal(r.service, s1);
    assert.ok(rSvc.results.every(r => typeof r.ts === 'number'), '每条命中携带 ts 供重放到该时间点');
    assert.ok(rSvc.results[0].ts >= rSvc.results[1].ts, '结果按 ts 倒序');

    // 已存在索引外日志行：经真实 insert 消息即时入索引（轮转日志历史入索引与 20 万行 CAP_ROWS 常量核对）
    w.postMessage({ cmd: 'insert', id: s1, entry: { text: '新写入中文日志消息', ts: 9999, stream: 'out' } });
    const rNew = await ftsReq(w, { cmd: 'search', p: { q: '中文日志' } });
    assert.equal(rNew.results.length, 1, '新写入行可被中文子串检索');
    const workerSrc = readRoot('scripts/fts-worker.js');
    assert.ok(/CAP_ROWS\s*=\s*200000\b/.test(workerSrc), 'FTS 单分片容量上限为 20 万行（CAP_ROWS=200000）');
  } finally {
    if (w) await w.terminate();
    rmTmp(tmp);
  }
});

test('C-MISS-06：WebAuthn ES256 验签 + 计数器防重放 + 60 秒一次性挑战（docs/05:198-199）', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spkiB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const credId = Buffer.from('rb11c-cred').toString('base64url');
  const userHandle = Buffer.from('lan', 'utf8').toString('base64url');
  const tmp = mkTmp('lsm-cmiss06-');
  const db = { settings: { lan: { bioCreds: [{ credentialId: credId, spki: spkiB64, userHandle, signCount: 0 }], pinHash: '' } }, services: [], alertHistory: [], credEvents: [], agentProposals: [] };
  const svc = createLanService({
    getDb: () => db, saveDb: () => {}, getUserData: () => tmp,
    t: (k, p) => (p ? k + ':' + JSON.stringify(p) : k), resolvedLang: () => 'zh-CN',
    send() {}, auditLog() {}, sendWebhook() {},
    launchServiceById: () => ({ ok: true }), stopServiceById: () => ({}),
    running: new Map(), healthState: new Map(), lastMetrics: new Map(), urlState: new Map(),
    closeHttpServer: async () => {}, listenHttp: async () => {}, eqToken: (a, b) => String(a) === String(b),
    scryptVerifyFn: async () => false,
    verifyAssertionFn: verifyAssertion,   // 真实 ES256 验签函数，非桩
    writeJsonAtomicFn: async () => {}, opsLimiter: () => true, agentLimiter: () => true,
    decideAgentProposal: async () => ({ ok: true }),
  });
  const buildAssert = (chStr, rpId, signCount) => {
    const chB64u = Buffer.from(chStr, 'base64url').toString('base64url');
    const authData = Buffer.alloc(37);
    crypto.createHash('sha256').update(rpId).digest().copy(authData, 0);
    authData[32] = 0x01; authData.writeUInt32BE(signCount, 33);
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: chB64u, origin: 'http://127.0.0.1:9929' }));
    const clientHash = crypto.createHash('sha256').update(clientData).digest();
    const sig = crypto.sign('sha256', Buffer.concat([authData, clientHash]), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    return { challenge: chStr, credentialIdB64: credId, authenticatorData: authData.toString('base64url'), clientDataJSON: clientData.toString('base64url'), signature: sig.toString('base64url'), userHandle };
  };
  const origNow = Date.now;
  const t0 = origNow();
  try {
    const o1 = svc.bioOptions('assert');
    assert.equal(o1.publicKey.timeout, 60000, '断言选项超时 60 秒');
    const r1 = await svc.verifyBioAssertion({ assert: buildAssert(o1.challenge, o1.rpId, 5) });
    assert.equal(r1.ok, true, 'ES256 签名首次验证通过: ' + JSON.stringify(r1));
    assert.equal(db.settings.lan.bioCreds[0].signCount, 5);
    const rReplay = await svc.verifyBioAssertion({ assert: buildAssert(o1.challenge, o1.rpId, 6) });
    assert.equal(rReplay.ok, false, '同一 challenge 重用被拒（一次性）');
    assert.equal(rReplay.error, 'err.challengeInvalid');

    const o2 = svc.bioOptions('assert');
    const rCounter = await svc.verifyBioAssertion({ assert: buildAssert(o2.challenge, o2.rpId, 5) });
    assert.equal(rCounter.ok, false, 'signCount 未递增被拒（计数器防重放）');
    assert.match(rCounter.error, /signCount/);

    const o3 = svc.bioOptions('assert');
    Date.now = () => t0 + 61000;
    const rOld = await svc.verifyBioAssertion({ assert: buildAssert(o3.challenge, o3.rpId, 7) });
    assert.equal(rOld.ok, false, '超过 60 秒的挑战被拒');
    assert.equal(rOld.error, 'err.challengeInvalid');
  } finally { Date.now = origNow; rmTmp(tmp); }
});

test('C-MISS-07：运维代理 dry-run 描述、执行前快照、PID/命令行取证、done 回滚与白名单（docs/05:138-139,152-153）', async () => {
  const h = mkAgentSvc();
  try {
    assert.equal(await h.svc.proposeAction('health', 'abcdef12', 'npm-install', {}, 'not in whitelist'), null, '非白名单动作不生成提案');
    assert.equal(await h.svc.proposeAction('health', 'abcdef12', 'restart-service', {}, 'port unhealthy').then(p => !!p), true, '白名单内动作生成提案');

    // 另起一个独立实例验证完整 提议→执行→done→回滚 链（避免限频桶串扰）
    const h2 = mkAgentSvc();
    try {
      const pr = await h2.svc.proposeAction('health', 'abcdef12', 'restart-service', {}, '健康超时');
      assert.ok(pr && pr.status === 'pending' && pr.dryDesc.length > 0, '审批前 dry-run 影响描述非空: ' + (pr && pr.dryDesc));
      assert.equal(h2.stopped.length, 0, '未审批前不执行停止动作');
      const d = await h2.svc.decideProposal(pr.id, true);
      assert.equal(d.ok, true);
      assert.equal(pr.status, 'done');
      assert.ok(pr.snapshot && pr.snapshot.running === true, '执行时记录运行态快照');
      assert.ok(h2.stopped.includes('abcdef12'), '重启动作执行了停止受影响服务');

      // PID / 命令行取证真实函数与快照结构
      const cmdline = await h2.svc.procInfoOf(process.pid);
      assert.ok(typeof cmdline === 'string' && cmdline.length > 0, 'procInfoOf 返回真实进程命令行文本');
      const fakeNetstat = 'TCP    127.0.0.1:54321      0.0.0.0:0      LISTENING       4321\r\n';
      assert.equal(h2.svc.parseNetstatPid(fakeNetstat, 54321), 4321, 'parseNetstatPid 解析监听端口真实 PID');
      assert.equal(h2.svc.AGENT_ACTIONS['kill-port'].run({}, { snapshot: { killed: { pid: 4321, cmdline: 'evil.exe' } } }), 'killed pid 4321');
      assert.deepEqual(h2.killed, [4321], 'kill-port 按快照 PID 执行且仅入 mock killTree');

      const rb = h2.svc.rollback({ id: pr.id });
      assert.equal(rb.ok, true);
      assert.ok(h2.audit.some(a => a[0] === 'agent.rollback'), 'done 提议回滚写入审计');
      assert.ok(h2.timers.some(t => t.ms === 800), '回滚调度受影响服务延迟重启');
    } finally { h2.cleanup(); }
  } finally { h.cleanup(); }
});

test('C-MISS-08：首启向导示例服务 hello-node:3100 / hello-python:3200 与自检报告（docs/05:87-88）', async () => {
  const tmp = mkTmp('lsm-cmiss08-');
  try {
    const parent = path.join(tmp, 'examples');
    fs.mkdirSync(parent, { recursive: true });
    const { svc, db } = mkDataSvc({
      tmp,
      whichSync: exe => ({ node: '/usr/bin/node', python: '/usr/bin/python3', git: '/usr/bin/git' })[exe] || null,
    });
    const r = await svc.createExamples(parent);
    assert.equal(r.ok, true);
    assert.deepEqual(r.created, ['hello-node', 'hello-python']);
    assert.equal(db.services.length, 2);
    const ports = db.services.map(s => s.health.port).sort();
    assert.deepEqual(ports, [3100, 3200]);
    assert.ok(fs.readFileSync(path.join(parent, 'hello-node', 'index.js'), 'utf8').includes('3100'));
    assert.ok(fs.readFileSync(path.join(parent, 'hello-python', 'app.py'), 'utf8').includes('3200'));

    const sc = await svc.selfCheck();
    assert.equal(sc.node, '/usr/bin/node');
    assert.equal(sc.python, '/usr/bin/python3');
    assert.equal(sc.git, '/usr/bin/git');
    assert.equal(sc.fts, true);
    assert.equal(typeof sc.pty, 'boolean');
    assert.ok(typeof sc.version === 'string' && sc.platform);
  } finally { rmTmp(tmp); }
});

test('C-MISS-09：设置页审计查询上限 1000 条与审计 ring 上限一致（docs/05:111）', () => {
  const { svc, db } = mkDataSvc();
  db.audit = Array.from({ length: 1250 }, (_, i) => ({ i, action: 'svc.start' }));
  const view = svc.getAudit();
  assert.equal(view.length, 1000, '设置页 getAudit 返回最近 1000 条');
  assert.equal(view[0].i, 0);
  assert.equal(view[999].i, 999);
  const bootSrc = readRoot('scripts/main-bootstrap.js');
  assert.ok(/db\.audit\.length\s*>\s*1000/.test(bootSrc) && /db\.audit\.length\s*=\s*1000/.test(bootSrc), 'auditLog 写入端同样保持 1000 条 ring 上限');
});

test('C-MISS-10：userData runtime-config.local.json 本地覆盖与 release-check / update-test 发布门禁（README:13,62）', () => {
  const tmp = mkTmp('lsm-cmiss10-');
  try {
    const localFile = path.join(tmp, 'runtime-config.local.json');
    fs.writeFileSync(localFile, JSON.stringify({ endpoints: { ntfyDefaultBaseUrl: 'https://ntfy.userdata.local' }, update: { autoDownload: true } }));
    assert.equal(RTC.configureRuntimeConfig({ userDataDir: tmp }), localFile, 'configureRuntimeConfig 以 userData 计算默认本地覆盖路径');
    try {
      const cfg = RTC.getRuntimeConfig({ forceReload: true });
      assert.equal(cfg.endpoints.ntfyDefaultBaseUrl, 'https://ntfy.userdata.local', 'userData runtime-config.local.json 覆盖主配置');
      assert.equal(cfg.update.autoDownload, true);
      assert.equal(cfg.endpoints.githubApiBaseUrl, 'https://api.github.com', '未覆盖字段深合并保留默认');
    } finally {
      RTC.configureRuntimeConfig({});
      RTC.clearRuntimeConfigCache();
    }

    const pkg = JSON.parse(readRoot('package.json'));
    assert.equal(pkg.scripts['release-check'], 'node scripts/release-check.js');
    assert.equal(pkg.scripts['update-test'], 'node scripts/update-test.js');
    const relDir = path.join(tmp, 'release');
    fs.mkdirSync(relDir, { recursive: true });
    const zipName = 'OpsDeck-15.0.2-win.zip';
    const zipFile = path.join(relDir, zipName);
    fs.writeFileSync(zipFile, 'fixture-zip-content-v1');
    const sha512 = crypto.createHash('sha512').update(fs.readFileSync(zipFile)).digest('base64');
    fs.writeFileSync(path.join(relDir, 'latest.yml'), `version: 15.0.2\nfiles:\n  - url: ${zipName}\n    sha512: ${sha512}\n`);
    const rUpd = runNode([path.join(ROOT, 'scripts/update-test.js'), '--dir', relDir], { cwd: tmp });
    assert.equal(rUpd.status, 0, `update-test --dir 校验隔离 latest.yml 与产物 sha512 一致: ${rUpd.stderr || rUpd.stdout}`);
    fs.writeFileSync(zipFile, 'fixture-zip-content-tampered');
    const rUpdBad = runNode([path.join(ROOT, 'scripts/update-test.js'), '--dir', relDir], { cwd: tmp });
    assert.equal(rUpdBad.status, 1, 'update-test 对篡改后 sha512 不匹配的产物判红');
    const rRelBadTag = runNode([path.join(ROOT, 'scripts/release-check.js')], {
      cwd: ROOT,
      env: Object.assign({}, process.env, { GITHUB_REF: 'refs/tags/v0.0.0-mismatch', GITHUB_ACTIONS: 'true', LSM_REPORT_DIR: tmp }),
    });
    assert.equal(rRelBadTag.status, 1, `release-check 对不匹配 tag 判红（前置版本/publish/parity 门禁已过）: ${rRelBadTag.stderr}`);
    assert.ok((rRelBadTag.stdout + rRelBadTag.stderr).includes('版本一致'), 'release-check 已执行版本一致性门禁');
  } finally { rmTmp(tmp); }
});
