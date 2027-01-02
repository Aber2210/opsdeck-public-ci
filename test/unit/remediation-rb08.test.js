/** [RB08] 配置中心 git 选项注入/askpass/输出上限/锁域、提案语义/幂等/ACL/损坏备份/ID 防碰撞、
 *  apply 互斥/stale preview/回滚保护、重试入队与 5min 自动重试、OIDC issuer 口径、backport/release-check 回归测试。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const { EventEmitter } = require('events');
const { Response, setImmediate } = globalThis;

const ROOT = path.join(__dirname, '..', '..');
const { createConfigService, validateGitBranch, validateGitRemoteUrl } = require('../../scripts/config-service.js');
const { createDataSyncService } = require('../../scripts/data-sync-service.js');
const oidcLib = require('../../scripts/oidc-lib.js');
const { buildShellPlan } = require('../../scripts/backport-lib.js');

const ID_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const ID_B = 'aaaaaaaa-2222-4222-8222-222222222222';
const ID_C = 'aaaaaaaa-3333-4333-8333-333333333333';

function mkTmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function rmTmp(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch {} }
function tokenHashOf(tk) { return crypto.createHash('sha256').update(tk).digest('hex'); }
const flushMicro = () => new Promise(r => setTimeout(r, 20));

function gitSync(cwd, args) {
  return cp.execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
}

function mkCfg(over = {}) {
  const tmp = mkTmp('lsm-rb08-cfg-');
  const db = over.db || {
    settings: { configRepo: { url: 'https://github.com/o/r.git', branch: 'main' }, configService: {}, configSchemaVersion: 1 },
    services: [], profiles: [], templates: [],
    configBase: { ts: 111, services: {}, profiles: {} },
    syncQueue: [],
  };
  if (!db.syncQueue) db.syncQueue = [];
  const calls = { git: [], envs: [], fetch: [], audit: [], enqueue: [], saves: [] };
  let seq = 0;
  const spawnFn = over.spawnFn || ((cmd, args, opts) => {
    calls.git.push({ cmd, args: args.slice(), cwd: opts && opts.cwd });
    calls.envs.push(opts && opts.env);
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    const res = (over.git && over.git(args, opts)) || { code: 0, out: '', err: '' };
    setImmediate(() => {
      if (over.emitChunks) { over.emitChunks(c, args); return; }
      if (res.out) c.stdout.emit('data', Buffer.from(String(res.out)));
      if (res.err) c.stderr.emit('data', Buffer.from(String(res.err)));
      c.emit('close', res.code);
    });
    return c;
  });
  const deps = {
    getDb: () => db,
    saveDb: (...a) => calls.saves.push(a),
    uuid: over.uuid || (() => `aaaaaaaa-0000-4000-8000-${String(++seq).padStart(12, '0')}`),
    hasCycle: over.hasCycle || (() => false),
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    auditLog: (...a) => calls.audit.push(a),
    outboundOk: () => true,
    resolveEnvValue: v => v,
    maskedDb: () => JSON.parse(JSON.stringify({ services: db.services, terminals: [], profiles: db.profiles, templates: db.templates })),
    gitDir: () => path.join(tmp, 'git-config'),
    rollbackFile: () => path.join(tmp, 'config-rollback.json'),
    runCapture: async () => '',
    whichSync: () => null,
    vault: { key: null, data: { secrets: {} } },
    spawnFn,
    gitTimeoutMs: 5000,
    fetchFn: async (url, opts) => {
      calls.fetch.push({ url, opts });
      if (over.fetch) return over.fetch(url, opts);
      return new Response('{}', { status: 200 });
    },
    enqueueSync: (...a) => { calls.enqueue.push(a); if (over.onEnqueue) over.onEnqueue(...a); },
  };
  if (over.deps) Object.assign(deps, over.deps);
  const svc = createConfigService(deps);
  return { svc, db, tmp, tmpGit: path.join(tmp, 'git-config'), rbFile: path.join(tmp, 'config-rollback.json'), calls, cleanup: () => rmTmp(tmp) };
}

async function startServer(root, opts = {}) {
  fs.mkdirSync(root, { recursive: true });
  const users = [{ user: 'admin', role: 'admin', tokenHash: tokenHashOf('admin-tok') }, ...(opts.users || [])];
  if (!fs.existsSync(path.join(root, 'users.json'))) {
    fs.writeFileSync(path.join(root, 'users.json'), JSON.stringify({ list: users }));
  }
  if (opts.policy) fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify(opts.policy));
  const child = cp.spawn(process.execPath, [path.join(ROOT, 'scripts', 'config-server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: '0', ROOT: root, ADMIN_USER: 'admin', ADMIN_PASSWORD: 'admin-pass', ...(opts.env || {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', done = false, port = null;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { if (!done) { done = true; try { child.kill(); } catch {} reject(new Error('server start timeout: ' + out.slice(-300))); } }, 10000);
    const onData = d => {
      out += String(d);
      const m = /http:\/\/localhost:(\d+)/.exec(out);
      if (m && !done) { done = true; port = Number(m[1]); clearTimeout(timer); resolve(); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', d => { out += String(d); });
    child.on('exit', code => { if (!done) { done = true; clearTimeout(timer); reject(new Error('server exited ' + code + ': ' + out.slice(-400))); } });
  });
  const base = `http://127.0.0.1:${port}`;
  const call = (method, pathname, body, token = 'admin-tok') => fetch(base + pathname, {
    method,
    headers: { Authorization: 'Bearer ' + token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise(r => { child.once('exit', r); setTimeout(r, 1500); });
    }
    rmTmp(root);
  };
  return { child, port, base, root, call, stop };
}

/* ---------------- 1. UC-002 git url / branch 选项注入 ---------------- */
test('UC-002: git branch/url 白名单与前导 - 选项注入拦截（marker 不生成，spawn 前拒绝）', async () => {
  assert.equal(typeof validateGitBranch, 'function');
  assert.equal(typeof validateGitRemoteUrl, 'function');
  assert.equal(validateGitBranch(''), 'main');
  assert.equal(validateGitBranch('main'), 'main');
  assert.equal(validateGitBranch('feature/x-1.0'), 'feature/x-1.0');
  for (const bad of ['--upload-pack=touch /tmp/x', '-ufoo', 'a..b', 'a@{b', 'a b', 'a.lock', '/lead', 'trail/', 'a//b']) {
    assert.equal(validateGitBranch(bad), null, '非法 branch 应拒绝: ' + bad);
  }
  assert.ok(validateGitRemoteUrl('http://127.0.0.1:8080/o/r.git'));
  assert.ok(validateGitRemoteUrl('https://github.com/o/r.git'));
  assert.ok(validateGitRemoteUrl('ssh://git@github.com/o/r.git'));
  assert.ok(validateGitRemoteUrl('git@github.com:o/r.git'));
  assert.ok(validateGitRemoteUrl('file:///D:/bare.git'));
  for (const bad of ['--upload-pack=touch x', '-ufoo', 'ext::sh -c id', 'https://a b/r.git', 'https://a\nb/r.git', '']) {
    assert.equal(validateGitRemoteUrl(bad), null, '非法 url 应拒绝: ' + JSON.stringify(bad));
  }

  // 真实 git + 本地 bare 仓库 fetch 场景（对应 Track2 PoC），再验证 url 选项注入与 spawnFn 零调用
  const tmp = mkTmp('lsm-rb08-gitinj-');
  try {
    const bare = path.join(tmp, 'origin.git'), seed = path.join(tmp, 'seed'), gitDir = path.join(tmp, 'work');
    gitSync(tmp, ['init', '-q', '--bare', bare]);
    gitSync(tmp, ['init', '-q', seed]);
    gitSync(seed, ['config', 'user.email', 't@t']); gitSync(seed, ['config', 'user.name', 'T']);
    fs.writeFileSync(path.join(seed, 'a.txt'), 'hi');
    gitSync(seed, ['add', 'a.txt']); gitSync(seed, ['commit', '-q', '-m', 'init']);
    gitSync(seed, ['branch', '-M', 'main']);
    gitSync(seed, ['remote', 'add', 'origin', bare]); gitSync(seed, ['push', '-q', 'origin', 'main']);
    gitSync(tmp, ['init', '-q', gitDir]); gitSync(gitDir, ['remote', 'add', 'origin', bare]);

    const db = { services: [], terminals: [], profiles: [], settings: { configRepo: { url: bare, branch: 'main' } } };
    const ds = createDataSyncService({
      getDb: () => db, saveDb: () => {}, uuid: () => crypto.randomUUID(), hasCycle: () => false, t: k => k, auditLog: () => {}, send: () => {},
      resolveEnvValue: x => x, outboundOk: () => true, dialog: {}, getAnyWin: () => null, getDownloadsDir: () => tmp,
      snapshotConfigBase: () => {}, configPushNow: async () => ({}), cfgsvcPushNow: async () => ({}),
    });
    const marker1 = path.join(tmp, 'pwn-branch.txt').replace(/\\/g, '/');
    const badBranch = '--upload-pack=touch ' + marker1;
    assert.equal(ds.applyImportedData({ services: [], settings: { configRepo: { url: bare, branch: badBranch } } }).ok, true);
    const cs = createConfigService({
      getDb: () => db, saveDb: () => {}, uuid: () => crypto.randomUUID(), hasCycle: () => false, t: k => k, auditLog: () => {},
      outboundOk: () => true, resolveEnvValue: x => x, maskedDb: () => ({ services: [] }), gitDir: () => gitDir,
      rollbackFile: () => path.join(tmp, 'rb.json'), runCapture: async () => '', whichSync: () => null, vault: {}, gitTimeoutMs: 10000,
    });
    const rb = await cs.gitEnsureRemote();
    assert.equal(rb.ok, false, '恶意 branch 必须失败');
    assert.equal(fs.existsSync(marker1), false, '恶意 branch 不得执行 upload-pack 命令生成 marker');

    const marker2 = path.join(tmp, 'pwn-url.txt').replace(/\\/g, '/');
    db.settings.configRepo.branch = 'main';
    db.settings.configRepo.url = '--upload-pack=touch ' + marker2;
    const ru = await cs.gitEnsureRemote();
    assert.equal(ru.ok, false, '恶意 url 必须失败');
    assert.equal(fs.existsSync(marker2), false, '恶意 url 不得执行命令');
  } finally { rmTmp(tmp); }

  // 合法 http url + clone `--` 分隔；非法时 spawnFn 完全未被调用
  const hBad = mkCfg({ db: { settings: { configRepo: { url: '--upload-pack=id', branch: 'main' } }, services: [], profiles: [], templates: [] } });
  try {
    const r = await hBad.svc.gitEnsureRemote();
    assert.equal(r.ok, false);
    assert.equal(hBad.calls.git.length, 0, '非法 url 在 spawn 前拒绝');
  } finally { hBad.cleanup(); }

  const hOk = mkCfg({ git: () => ({ code: 0, out: '', err: '' }) });
  try {
    hOk.db.settings.configRepo.url = 'http://127.0.0.1:12345/o/r.git';
    hOk.db.settings.configRepo.branch = 'feature/x-1.0';
    const r = await hOk.svc.gitEnsureRemote();
    assert.equal(r.ok, true);
    const cloneArgs = hOk.calls.git[0].args;
    const sep = cloneArgs.indexOf('--');
    assert.ok(sep > 0 && cloneArgs[sep + 1] === 'http://127.0.0.1:12345/o/r.git', 'clone argv 中 `--` 紧邻 url 前: ' + JSON.stringify(cloneArgs));
  } finally { hOk.cleanup(); }
});

/* ---------------- 2. UC-037 / UC-038 askpass 与输出上限 ---------------- */
test('UC-037/UC-038: GIT_ASKPASS 指向 noop 脚本而非 Electron，stdout/stderr 超限截断带标记', async () => {
  const big = 'x'.repeat(600 * 1024);
  const h = mkCfg({
    emitChunks: (c, args) => {
      if (args[0] === 'clone') { c.stdout.emit('data', Buffer.from('ok')); c.emit('close', 0); return; }
      c.stdout.emit('data', Buffer.from(big)); c.stdout.emit('data', Buffer.from(big)); c.stdout.emit('data', Buffer.from(big));
      c.stderr.emit('data', Buffer.from(big)); c.stderr.emit('data', Buffer.from(big));
      c.emit('close', 0);
    },
  });
  try {
    await h.svc.runGit(['show', 'origin/main:big.json'], h.tmpGit);
    const env = h.calls.envs[0];
    assert.ok(env.GIT_ASKPASS, '应设置 noop askpass 脚本');
    assert.notEqual(env.GIT_ASKPASS, process.execPath, 'GIT_ASKPASS 不得指向 process.execPath');
    assert.notEqual(path.resolve(env.GIT_ASKPASS), path.resolve(process.execPath));
    assert.ok(fs.existsSync(env.GIT_ASKPASS), 'askpass 脚本文件存在');
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    const r = await h.svc.runGit(['status'], h.tmpGit);
    assert.ok(r.out.length <= 1024 * 1024 + 128, 'stdout 长度受限: ' + r.out.length);
    assert.ok(r.out.includes('truncated'), 'stdout 截断标记存在');
    assert.ok(r.err.length <= 1024 * 1024 + 128, 'stderr 长度受限: ' + r.err.length);
    assert.ok(r.err.includes('truncated'), 'stderr 截断标记存在');
  } finally { h.cleanup(); }
});

/* ---------------- 3. UC-036 工作区写删与 git 命令锁域一致 ---------------- */
test('UC-036: push 工作区写文件到 commit/push 与 apply reset 在同一 git 队列不交错', async () => {
  const tmp = mkTmp('lsm-rb08-lock-');
  const gitDir = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(gitDir, 'templates'), { recursive: true });
  fs.mkdirSync(path.join(gitDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(gitDir, '.git', 'config'), '[remote "origin"]\n');
  const events = [];
  const origWriteFile = fsp.writeFile;
  let startedResolve = null, unblockWrite = null;
  const startedP = new Promise(r => { startedResolve = r; });
  const gate = new Promise(r => { unblockWrite = r; });
  let holdNext = true;
  fsp.writeFile = async (p, ...rest) => {
    if (String(p).endsWith('.json') && String(p).includes('templates') && holdNext) {
      holdNext = false;
      events.push('push:tpl-write-start'); startedResolve();
      await gate;
      events.push('push:tpl-write-resume');
    }
    return origWriteFile(p, ...rest);
  };
  const spawnFn = (file, args) => {
    const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.stdin = null;
    events.push(String(args[0]) === 'reset' ? 'apply:git-reset-hard' : 'git:' + args[0]);
    process.nextTick(() => c.emit('close', 0));
    return c;
  };
  const db = { settings: { configRepo: { url: 'https://github.com/o/r.git', branch: 'main' } }, services: [], profiles: [], templates: [{ id: '12345678-1234-1234-1234-123456789012', name: 't1' }], configBase: {} };
  const cs = createConfigService({
    getDb: () => db, saveDb: () => {}, uuid: () => '12345678-1234-1234-1234-123456789012', hasCycle: () => false, t: k => k, auditLog: () => {},
    outboundOk: () => true, resolveEnvValue: x => x, maskedDb: () => ({ services: [], terminals: [], profiles: [], templates: db.templates }),
    gitDir: () => gitDir, rollbackFile: () => path.join(tmp, 'rb.json'), runCapture: async () => '', whichSync: () => null, vault: {}, spawnFn, gitTimeoutMs: 5000,
  });
  try {
    const p1 = cs.configPushNow(false);
    await startedP;
    const p2 = cs.configApplySet({ source: 'git', preview: { schemaVersion: 1, services: [], profiles: [], templates: [] } });
    await new Promise(r => setTimeout(r, 60));
    unblockWrite();
    await Promise.all([p1, p2]);
    const seq = events.filter(e => /reset|push:tpl|git:add/.test(e));
    assert.ok(seq.indexOf('apply:git-reset-hard') > seq.indexOf('push:tpl-write-resume'), 'reset 不得在 push 工作区写入块中途插入: ' + JSON.stringify(seq));
    const addIdx = seq.indexOf('git:add');
    const resetIdx = seq.indexOf('apply:git-reset-hard');
    assert.ok(addIdx > seq.indexOf('push:tpl-write-resume') && addIdx < resetIdx, 'git add 紧随 push 文件写入且在 reset 前: ' + JSON.stringify(seq));
  } finally {
    fsp.writeFile = origWriteFile;
    rmTmp(tmp);
  }
});

/* ---------------- 4. UC-016 cfgsvcPushNow 提案语义 + 服务端幂等 clientMutationId ---------------- */
test('UC-016: cfgsvcPushNow pending 返回不推 configBase，真实 config-server 按 clientMutationId 幂等', async () => {
  const origBase = { ts: 42, services: { keep: { id: 'keep' } }, profiles: {} };
  // 1) mock pending 响应
  const hPend = mkCfg({ fetch: async () => new Response(JSON.stringify({ ok: true, id: 'abc123', status: 'pending', pending: true }), { status: 200 }) });
  try {
    hPend.db.configBase = JSON.parse(JSON.stringify(origBase));
    hPend.db.settings.configService = { url: 'https://svc.example', token: 'T' };
    const r = await hPend.svc.cfgsvcPushNow();
    assert.deepEqual(r, { ok: true, pending: true, proposalId: 'abc123' });
    assert.deepEqual(hPend.db.configBase, origBase, 'pending 提案未生效绝不推进 configBase');
    assert.equal(typeof hPend.calls.enqueue, 'object');
  } finally { hPend.cleanup(); }

  // 2) 明确 applied 响应才推进 configBase
  const hApplied = mkCfg({ fetch: async () => new Response(JSON.stringify({ ok: true, applied: true }), { status: 200 }) });
  try {
    hApplied.db.configBase = null;
    hApplied.db.services = [{ id: ID_A, name: 'S', path: '/s' }];
    hApplied.db.settings.configService = { url: 'https://svc.example' };
    const r = await hApplied.svc.cfgsvcPushNow();
    assert.deepEqual(r, { ok: true, applied: true });
    assert.ok(hApplied.db.configBase && hApplied.db.configBase.services[ID_A], '直接生效时推进 configBase');
  } finally { hApplied.cleanup(); }

  // 3) 真实 config-server 集成：push 两次相同 mutationId 仅 1 个 pending 提案，/api/config 未变
  const tmp = mkTmp('lsm-rb08-srv-push-');
  const srv = await startServer(tmp);
  try {
    const db = {
      settings: { configService: { url: srv.base, token: 'admin-tok' }, configSchemaVersion: 1 },
      services: [{ id: ID_A, name: 'Svc1', path: '/tmp/svc1' }], profiles: [], terminals: [], templates: [],
      configBase: JSON.parse(JSON.stringify(origBase)),
    };
    const cs = createConfigService({
      getDb: () => db, saveDb: () => {}, uuid: () => crypto.randomUUID(), hasCycle: () => false, t: k => k, auditLog: () => {},
      outboundOk: () => true, resolveEnvValue: x => x,
      maskedDb: () => ({ services: db.services, terminals: [], profiles: [], templates: [] }),
      gitDir: () => path.join(tmp, 'git'), rollbackFile: () => path.join(tmp, 'rb.json'),
      runCapture: async () => '', whichSync: () => null, vault: {}, fetchFn: (u, o) => fetch(u, o),
    });
    const r1 = await cs.cfgsvcPushNow();
    assert.equal(r1.ok, true);
    assert.equal(r1.pending, true);
    assert.ok(r1.proposalId, '返回提案 id');
    // 显式携带相同 mutationId 的重试（含重试队列重放）命中同一提案
    const r3 = await cs.cfgsvcPushNow({ mutationId: 'mut-fixed-1' });
    const r4 = await cs.cfgsvcPushNow({ mutationId: 'mut-fixed-1' });
    assert.equal(r3.ok && r4.ok, true);
    assert.equal(r3.proposalId, r4.proposalId, '同 clientMutationId 重试命中同一提案');
    const r5 = await cs.cfgsvcPushNow('mut-fixed-1');
    assert.equal(r5.proposalId, r3.proposalId, '字符串 mutationId 参数同样幂等');

    const props = (await (await srv.call('GET', '/api/proposals')).json()).proposals;
    const sameMutProps = props.filter(p => p.id === r3.proposalId);
    assert.equal(sameMutProps.length, 1);
    assert.equal(props.filter(p => p.id === r1.proposalId).length, 1);
    const cfgAfter = (await (await srv.call('GET', '/api/config')).json()).config;
    assert.equal(cfgAfter.services.length, 0, '服务端配置仍是未批准原值');
    assert.deepEqual(db.configBase, origBase, '真实服务端 pending 后本地 configBase 不变');
    assert.match(r1.proposalId, /^[0-9a-f]{32}$/, '提案 ID 为 16 字节(32 hex)');
  } finally { await srv.stop(); }
});

/* ---------------- 5/6/7. UC-033 reject ACL + UC-034 损坏备份 + UC-035 ID 防碰撞 ---------------- */
test('UC-033/034/035: reject 越权 ACL 403、损坏 JSON .corrupt 原字节备份、32hex ID 批量无碰撞', async () => {
  // A) 损坏 config.json / proposals.json 启动后生成 .corrupt-* 且备份字节等于原损坏字节
  const tmpCorrupt = mkTmp('lsm-rb08-corrupt-');
  const badCfgBytes = '{"services":[broken-json!!!\n';
  const badPropsBytes = '[{"id":"p1",BROKEN';
  fs.writeFileSync(path.join(tmpCorrupt, 'config.json'), badCfgBytes);
  fs.writeFileSync(path.join(tmpCorrupt, 'proposals.json'), badPropsBytes);
  const srvC = await startServer(tmpCorrupt);
  try {
    // 触发状态写（创建提案写 proposals.json；审批写 config.json）
    let r = await srvC.call('POST', '/api/proposal', { services: [{ id: 's1', name: 'S1', path: '/s1' }] });
    assert.equal(r.status, 200);
    const pid = (await r.json()).id;
    r = await srvC.call('POST', `/api/proposals/${pid}/approve`);
    assert.equal(r.status, 200);
    await new Promise(r2 => setTimeout(r2, 200));
    const files = fs.readdirSync(tmpCorrupt);
    const cfgBak = files.find(f => f.startsWith('config.json.corrupt-'));
    const propBak = files.find(f => f.startsWith('proposals.json.corrupt-'));
    assert.ok(cfgBak, '存在 config.json.corrupt-* 备份');
    assert.ok(propBak, '存在 proposals.json.corrupt-* 备份');
    assert.equal(fs.readFileSync(path.join(tmpCorrupt, cfgBak), 'utf8'), badCfgBytes, '备份保留原始损坏字节');
    assert.equal(fs.readFileSync(path.join(tmpCorrupt, propBak), 'utf8'), badPropsBytes);
  } finally { await srvC.stop(); }

  // B) ACL reject 403 与 ID 批量唯一
  const tmpAcl = mkTmp('lsm-rb08-acl-');
  const srvA = await startServer(tmpAcl, {
    users: [
      { user: 'app1', role: 'approver', tokenHash: tokenHashOf('appr-tok') },
      { user: 'app2', role: 'approver', tokenHash: tokenHashOf('appr2-tok') },
    ],
    policy: { allowTagsPerUser: { app1: ['A'], app2: ['B'] } },
  });
  try {
    let r = await srvA.call('POST', '/api/proposal', { services: [{ id: 'b1', name: 'secretB', path: '/b1', tags: ['B'] }] });
    const pidB = (await r.json()).id;
    const ap = await srvA.call('POST', `/api/proposals/${pidB}/approve`, undefined, 'appr-tok');
    const rj = await srvA.call('POST', `/api/proposals/${pidB}/reject`, undefined, 'appr-tok');
    assert.equal(ap.status, 403);
    assert.equal(rj.status, 403, '受限 approver reject 越权提案也必须 403');
    assert.equal((await rj.json()).error, 'acl.denied');

    // 同标签正常 approver 可 reject
    const pidB2 = (await (await srvA.call('POST', '/api/proposal', { services: [{ id: 'b2', name: 'B2', path: '/b2', tags: ['B'] }] })).json()).id;
    const rjOk = await srvA.call('POST', `/api/proposals/${pidB2}/reject`, undefined, 'appr2-tok');
    assert.equal(rjOk.status, 200, '有标签权限 approver 正常 reject 不受影响');

    // 批量提案 ID 32 hex 且无重复
    const ids = new Set([pidB, pidB2]);
    for (let i = 0; i < 80; i++) {
      const pr = await srvA.call('POST', '/api/proposal', { services: [{ id: 'u' + i, name: 'U' + i, path: '/u' + i }] });
      assert.equal(pr.status, 200);
      const id = (await pr.json()).id;
      assert.match(id, /^[0-9a-f]{32}$/);
      assert.ok(!ids.has(id), '提案 ID 不得碰撞');
      ids.add(id);
      await srvA.call('POST', `/api/proposals/${id}/approve`);   /* 及时裁决避免触发单用户 50 pending 上限 */
    }
  } finally { await srvA.stop(); }
});

/* ---------------- 8. UC-030 互斥与 add 查重、UC-031 stale preview、UC-032 回滚保护 ---------------- */
test('UC-030/031: configApplySet 并发互斥、add 查重、应用最新远端快照而非过期 preview', async () => {
  // A) 并发互斥：git fetch 延迟 60ms，第二次并发进入返回 busy
  const tmp = mkTmp('lsm-rb08-mutex-');
  const dbM = { settings: { configRepo: { url: 'https://github.com/o/r.git', branch: 'main' }, configService: {}, configSchemaVersion: 1 }, services: [], profiles: [], templates: [], configBase: null, syncQueue: [] };
  fs.mkdirSync(path.join(tmp, 'git-config', '.git'), { recursive: true });
  const csM = createConfigService({
    getDb: () => dbM, saveDb: () => {}, uuid: () => crypto.randomUUID(), hasCycle: () => false, t: k => k, auditLog: () => {},
    outboundOk: () => true, resolveEnvValue: x => x, maskedDb: () => ({ services: dbM.services, terminals: [], profiles: [], templates: [] }),
    gitDir: () => path.join(tmp, 'git-config'), rollbackFile: () => path.join(tmp, 'rb.json'), runCapture: async () => '', whichSync: () => null, vault: {},
    spawnFn: (cmd, args) => {
      const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
      const wait = args[0] === 'fetch' ? 60 : 0;
      setTimeout(() => { c.emit('close', 0); }, wait);
      return c;
    },
  });
  try {
    const pv = { schemaVersion: 1, services: [], profiles: [], templates: [], remote: { services: [], profiles: [], templates: [] } };
    const p1 = csM.configApplySet({ source: 'git', preview: pv });
    const r2 = await csM.configApplySet({ source: 'git', preview: pv });
    assert.equal(r2.ok, false, '并发第二次 apply 被拒');
    assert.ok(r2.error, 'busy 返回 error 文案');
    const r1 = await p1;
    assert.equal(r1.ok, true);
    const r3 = await csM.configApplySet({ source: 'git', preview: pv });
    assert.equal(r3.ok, true, '锁在 finally 释放');
  } finally { rmTmp(tmp); }

  // B) add 查重：preview 中重复 add 同一 id 或本地已有同 id → 仅 1 条
  const hDup = mkCfg({ fetch: async () => new Response('bad', { status: 502 }) });
  try {
    hDup.db.services = [{ id: ID_A, name: 'Local', path: '/local' }];
    hDup.db.configService = {};
    const pv = {
      schemaVersion: 1,
      remote: { services: [{ id: ID_A, name: 'R', path: '/r' }, { id: ID_B, name: 'B', path: '/b' }], profiles: [], templates: [] },
      services: [{ op: 'add', id: ID_A }, { op: 'add', id: ID_B }, { op: 'add', id: ID_B }],
      profiles: [], templates: [],
    };
    // source svc 且 configService.url 空 -> 走本地 preview 兜底
    const r = await hDup.svc.configApplySet({ source: 'svc', preview: pv });
    assert.equal(r.ok, true);
    assert.equal(hDup.db.services.filter(s => s.id === ID_A).length, 1);
    assert.equal(hDup.db.services.filter(s => s.id === ID_B).length, 1);
  } finally { hDup.cleanup(); }

  // C) stale preview：preview 后远端又改服务/加新服务 → apply 用最新远端；schemaVersion 升高硬阻断
  let remoteSvc = { services: [{ id: ID_A, name: 'V1', path: '/v1' }] };
  let remoteSchema = { version: 2 };
  const hFresh = mkCfg({
    git: args => {
      if (args[0] === 'show' && String(args[1]).endsWith(':services.json')) return { code: 0, out: JSON.stringify(remoteSvc) };
      if (args[0] === 'show' && String(args[1]).endsWith(':profiles.json')) return { code: 0, out: '[]' };
      if (args[0] === 'show' && String(args[1]).endsWith(':lsm-schema.json')) return { code: 0, out: JSON.stringify(remoteSchema) };
      if (args[0] === 'ls-tree') return { code: 0, out: '' };
      return { code: 0, out: '', err: '' };
    },
  });
  try {
    fs.mkdirSync(path.join(hFresh.tmpGit, '.git'), { recursive: true });
    const pv1 = await hFresh.svc.configPreview();
    assert.equal(pv1.ok, true);
    remoteSvc = { services: [{ id: ID_A, name: 'V2-latest', path: '/v2' }, { id: ID_C, name: 'AddedLater', path: '/c' }] };
    const ra = await hFresh.svc.configApplySet({ source: 'git', preview: pv1 });
    assert.equal(ra.ok, true);
    assert.equal(hFresh.db.services.find(s => s.id === ID_A).name, 'V2-latest', 'apply 应用最新远端修改');
    assert.ok(hFresh.db.services.some(s => s.id === ID_C), 'apply 应用预览后远端新增的服务');

    remoteSchema = { version: 99 };
    const rb = await hFresh.svc.configApplySet({ source: 'git', preview: pv1 });
    assert.equal(rb.ok, false, '最新远端 schemaVersion 超限同样硬阻断');
  } finally { hFresh.cleanup(); }
});

test('UC-032: configRollback 默认保护应用后本地编辑，force/无冲突恢复 configBase 与 schemaVersion', async () => {
  const prevBase = { ts: 777, services: { [ID_A]: { id: ID_A, name: 'Orig', path: '/orig' } }, profiles: {} };
  const h = mkCfg({ fetch: async () => new Response('bad', { status: 503 }) });
  try {
    h.db.services = [{ id: ID_A, name: 'Orig', path: '/orig' }];
    h.db.configBase = JSON.parse(JSON.stringify(prevBase));
    h.db.settings.configSchemaVersion = 1;
    const mkPv = () => ({
      schemaVersion: 2,
      remote: { services: [{ id: ID_A, name: 'Remote', path: '/remote' }, { id: ID_B, name: 'Added', path: '/b' }], profiles: [], templates: [] },
      services: [{ op: 'modify', id: ID_A }, { op: 'add', id: ID_B }], profiles: [], templates: [],
    });
    const ra = await h.svc.configApplySet({ source: 'svc', preview: mkPv() });
    assert.equal(ra.ok, true);
    assert.equal(h.db.settings.configSchemaVersion, 2);
    assert.notDeepEqual(h.db.configBase, prevBase);

    // 应用后本地又修改 → 默认拒绝回滚且不丢修改
    h.db.services.find(s => s.id === ID_A).name = 'USER-LOCAL-EDIT';
    const rb1 = await h.svc.configRollback();
    assert.equal(rb1.ok, false);
    assert.equal(rb1.needsConfirm, true);
    assert.ok(Array.isArray(rb1.conflicts) && rb1.conflicts.some(x => String(x).includes(ID_A)));
    assert.equal(h.db.services.find(s => s.id === ID_A).name, 'USER-LOCAL-EDIT');
    assert.ok(fs.existsSync(h.rbFile), '拒绝回滚不删快照文件');

    // force:true 覆盖本地修改并完整恢复基线
    const rb2 = await h.svc.configRollback({ force: true });
    assert.equal(rb2.ok, true);
    assert.deepEqual(h.db.services.map(s => s.name).sort(), ['Orig']);
    assert.deepEqual(h.db.configBase, prevBase, '回滚恢复 prevConfigBase');
    assert.equal(h.db.settings.configSchemaVersion, 1, '回滚恢复 prevSchemaVersion');
    assert.equal(fs.existsSync(h.rbFile), false);

    // 无本地编辑冲突时普通回滚直接成功并恢复基线
    const ra2 = await h.svc.configApplySet({ source: 'svc', preview: mkPv() });
    assert.equal(ra2.ok, true);
    const rb3 = await h.svc.configRollback();
    assert.equal(rb3.ok, true);
    assert.deepEqual(h.db.configBase, prevBase);
    assert.equal(h.db.settings.configSchemaVersion, 1);
  } finally { h.cleanup(); }
});

/* ---------------- 9. UC-042 OIDC issuer 尾斜杠统一口径 ---------------- */
test('UC-042: OIDC issuer 尾斜杠在 discovery 与 id_token iss 比对中口径一致，异域名仍拒', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const sign = (iss) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify({ iss, sub: 'u1', aud: 'cid', exp: nowSec + 300, iat: nowSec, nonce: 'n1' })).toString('base64url');
    return h + '.' + p + '.' + crypto.sign('RSA-SHA256', Buffer.from(h + '.' + p), privateKey).toString('base64url');
  };
  const base = 'https://idp.example.com/realm';
  for (const [cfgIss, tokIss] of [[base + '/', base], [base, base + '/'], [base, base], [base + '/', base + '/']]) {
    const claims = oidcLib.validateIdToken(sign(tokIss), { issuer: cfgIss, clientId: 'cid', nonce: 'n1', jwks: [jwk] });
    assert.equal(claims.sub, 'u1', `尾斜杠组合通过: cfg=${cfgIss} iss=${tokIss}`);
  }
  assert.throws(() => oidcLib.validateIdToken(sign('https://evil.example.com/realm'), { issuer: base + '/', clientId: 'cid', nonce: 'n1', jwks: [jwk] }), /iss/);

  const mkDisc = docIssuer => ({
    ok: true, status: 200, json: async () => ({
      issuer: docIssuer, authorization_endpoint: base + '/auth', token_endpoint: base + '/token', jwks_uri: base + '/jwks',
    }),
  });
  const d1 = await oidcLib.fetchDiscovery(base + '/', { fetchFn: async () => mkDisc(base) });
  assert.equal(d1.issuer, base);
  const d2 = await oidcLib.fetchDiscovery(base, { fetchFn: async () => mkDisc(base + '/') });
  assert.ok(d2.issuer);
  await assert.rejects(oidcLib.fetchDiscovery(base + '/', { fetchFn: async () => mkDisc('https://evil.example.com') }), /mismatch/);
});

/* ---------------- 10. UC-039 git/cfgsvc 入队、retrySyncNow 分发与 5min 自动重试 ---------------- */
test('UC-039: git/cfgsvc 推送网络/5xx 入队（4xx 不入）、retrySyncNow 分发、5min 定时器触发', async () => {
  // A) cfgsvc 503 / 网络入队，400 不入队；git push 失败入队 git
  const eqCalls = [];
  const h503 = mkCfg({
    fetch: async () => new Response('down', { status: 503 }),
    deps: { enqueueSync: (...a) => eqCalls.push(a) },
  });
  try {
    h503.db.settings.configService = { url: 'https://svc.example' };
    const r = await h503.svc.cfgsvcPushNow({ mutationId: 'mut-503' });
    assert.equal(r.ok, false);
    assert.equal(eqCalls.length, 1);
    assert.equal(eqCalls[0][0], 'cfgsvc');
    assert.equal(eqCalls[0][2], 'push');
    assert.equal(eqCalls[0][3].mutationId, 'mut-503');
  } finally { h503.cleanup(); }

  eqCalls.length = 0;
  const h400 = mkCfg({ fetch: async () => new Response('bad req', { status: 400 }), deps: { enqueueSync: (...a) => eqCalls.push(a) } });
  try {
    h400.db.settings.configService = { url: 'https://svc.example' };
    assert.equal((await h400.svc.cfgsvcPushNow()).ok, false);
    assert.equal(eqCalls.length, 0, '4xx 业务拒绝不入自动重试');
  } finally { h400.cleanup(); }

  eqCalls.length = 0;
  const hGitFail = mkCfg({
    git: args => (args[0] === 'push' ? { code: 1, out: '', err: 'fatal: unable to access remote: Could not resolve host' } : { code: 0, out: 'committed', err: '' }),
    deps: { enqueueSync: (...a) => eqCalls.push(a) },
  });
  try {
    fs.mkdirSync(path.join(hGitFail.tmpGit, '.git'), { recursive: true });
    const r = await hGitFail.svc.configPushNow(false);
    assert.equal(r.ok, false);
    assert.equal(eqCalls.length, 1, 'git push 失败入队');
    assert.equal(eqCalls[0][0], 'git');
    assert.equal(eqCalls[0][2], 'push');
  } finally { hGitFail.cleanup(); }

  // B) data-sync enqueueSync extra 保留 mutationId + retrySyncNow 分发 handlers + 5min 定时器
  const db = { settings: {}, services: [], terminals: [], profiles: [], syncQueue: [], history: [], pluginPins: {} };
  const timers = [];
  const handled = [];
  const ds = createDataSyncService({
    getDb: () => db, saveDb: () => {}, uuid: () => 'u1', hasCycle: () => false, t: k => k, auditLog: () => {}, send: () => {},
    resolveEnvValue: x => x, outboundOk: () => true,
    dialog: { showSaveDialog: async () => ({ canceled: true }) }, getAnyWin: () => null, getDownloadsDir: () => os.tmpdir(),
    snapshotConfigBase: () => {},
    configPushNow: async () => ({ ok: true }), cfgsvcPushNow: async () => ({ ok: true }),
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    setIntervalFn: (fn, ms) => { const h = { fn, ms, unrefCalled: false, unref() { this.unrefCalled = true; } }; timers.push(h); return h; },
    getSyncRetryHandlers: () => ({
      cfgsvc: async q => { handled.push(['cfgsvc', q && q.mutationId]); return { ok: true, pending: true, proposalId: 'p1' }; },
      git: async () => { handled.push(['git']); return { ok: true }; },
    }),
  });
  ds.enqueueSync('cfgsvc', 'HTTP 503', 'push', { mutationId: 'm-123' });
  assert.equal(db.syncQueue.length, 1);
  assert.equal(db.syncQueue[0].mutationId, 'm-123');
  assert.equal(db.syncQueue[0].dir, 'push');
  ds.enqueueSync('git', 'net down', 'push');

  const fiveMin = timers.find(t => t.ms === 5 * 60 * 1000);
  assert.ok(fiveMin, '注册了 5 分钟自动重试定时器');
  assert.ok(fiveMin.unrefCalled, '定时器 unref 不阻塞退出');

  // 手动触发 5min 回调 -> 调用 retrySyncNow 分发 cfgsvc/git handlers 并出队（pending 受理也视为送达成功）
  fiveMin.fn();
  await flushMicro();
  assert.deepEqual(handled, [['cfgsvc', 'm-123'], ['git']]);
  assert.deepEqual(db.syncQueue, [], '重试成功后清空队列');
  if (typeof ds.stopAutoRetry === 'function') ds.stopAutoRetry();

  // 兼容无 handlers 时原有 git/svc 注入回退（由 data-sync-service.test.js 覆盖，另验证 cfgsvc target 回退）
  let legacySvc = 0;
  const ds2 = createDataSyncService({
    getDb: () => ({ settings: {}, syncQueue: [{ target: 'cfgsvc', dir: 'push' }] }), saveDb: () => {}, uuid: () => 'u', hasCycle: () => false,
    t: k => k, auditLog: () => {}, send: () => {}, resolveEnvValue: x => x, outboundOk: () => true, dialog: {}, getAnyWin: () => null, getDownloadsDir: () => os.tmpdir(),
    snapshotConfigBase: () => {}, configPushNow: async () => ({ ok: true }), cfgsvcPushNow: async () => { legacySvc++; return { ok: true }; },
    setIntervalFn: () => ({ unref() {} }),
  });
  await ds2.retrySyncNow();
  assert.equal(legacySvc, 1, 'target=cfgsvc 无 handlers 时回退 cfgsvcPushNow');
  if (typeof ds2.stopAutoRetry === 'function') ds2.stopAutoRetry();
});

/* ---------------- 11. backport ref 校验与引号 + release-check 单次 parity ---------------- */
test('backport/release-check: target ref 白名单与单引号包裹，release-check 仅跑一次 parity-report', () => {
  const sh = buildShellPlan('release/13.x', [{ sha: 'aaa', subject: 'fix', status: 'clean' }]);
  assert.ok(sh.includes("git checkout 'release/13.x'"));
  for (const bad of ['--orphan x', '-b x', 'a..b', "x'; touch /tmp/pwn; '", 'a b']) {
    assert.throws(() => buildShellPlan(bad, []), /ref|target|branch|invalid/i, '非法 target 拒绝: ' + bad);
  }
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'release-check.js'), 'utf8');
  assert.equal((src.match(/parity-report\.js/g) || []).length, 1, 'parity-report.js 只出现一次（不重复 spawnSync）');
});
