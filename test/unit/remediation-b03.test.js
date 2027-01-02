/** B03 配置中心/会签策略/三方合并/Git 安全与挂起/OIDC/文档契约/claims 谓词回归测试（N144） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const cp = require('child_process');
const { EventEmitter } = require('events');
const { createConfigService } = require('../../scripts/config-service.js');
const { createOidcService, oidcConfig } = require('../../scripts/oidc-service.js');
const { fetchDiscovery } = require('../../scripts/oidc-lib.js');
const { createRestService } = require('../../scripts/rest-service.js');
const { createDataService } = require('../../scripts/data-service.js');
const { resolveApproval, mergeSection } = require('../../scripts/config-merge-lib.js');
const { autoMergeProposal, diffFields } = require('../../scripts/merge-lib.js');
const { validatePolicy } = require('../../scripts/policy-lib.js');
const { parseQuorum, quorumInfo, approvalStats } = require('../../scripts/approval-lib.js');
const { normalizeService } = require('../../scripts/normalize-lib.js');

const ROOT = path.join(__dirname, '..', '..');
const DOC05 = path.join(ROOT, 'docs/05-使用指南.md');
const ID_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const ID_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function startConfigServer(dir, extraEnv = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const port = await freePort();
  const env = Object.assign({}, process.env, { PORT: String(port), ROOT: dir, ADMIN_USER: 'admin', ADMIN_PASSWORD: 'admin-pass' }, extraEnv);
  delete env.LSM_APPROVAL_QUORUM;
  const child = cp.spawn(process.execPath, [path.join(ROOT, 'scripts/config-server.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const token = await new Promise((resolve, reject) => {
    let tk = null, listening = false, done = false;
    const timer = setTimeout(() => { if (!done) { done = true; reject(new Error('cfg timeout: ' + out.slice(-400))); } }, 12000);
    const onData = d => {
      out += String(d);
      const m = /token=([0-9a-f]{32})/.exec(out);
      if (m) tk = m[1];
      if (out.includes('[config-server] http://localhost:')) listening = true;
      if (!done && tk && listening) { done = true; clearTimeout(timer); resolve(tk); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', d => { out += String(d); });
    child.once('exit', c => { if (!done) { done = true; clearTimeout(timer); reject(new Error('cfg early exit ' + c + ': ' + out.slice(-400))); } });
  });
  const base = `http://127.0.0.1:${port}`;
  return {
    child, port, base, adminToken: token,
    call: async (method, p, tk, body, rawText) => {
      const r = await fetch(base + p, {
        method,
        headers: { ...(tk ? { Authorization: 'Bearer ' + tk } : {}), ...((body !== undefined || rawText !== undefined) ? { 'Content-Type': 'application/json' } : {}) },
        body: rawText !== undefined ? rawText : (body !== undefined ? JSON.stringify(body) : undefined),
        signal: AbortSignal.timeout(12000),
      });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json, headers: r.headers };
    },
    stop: async () => {
      if (child.exitCode === null && !child.signalCode) { child.kill('SIGKILL'); await new Promise(r => { child.once('exit', r); setTimeout(r, 2000); }); }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    },
  };
}
function mkCfgService(over = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b03-cfg-'));
  const db = over.db || { settings: { configRepo: {}, configService: {} }, services: [], profiles: [], templates: [], configBase: null };
  let seq = 0;
  const svc = createConfigService(Object.assign({
    getDb: () => db, saveDb: () => {}, uuid: () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
    hasCycle: () => false, t: (k, p) => p ? k + ':' + JSON.stringify(p) : k, auditLog: () => {}, outboundOk: () => true,
    resolveEnvValue: v => v, maskedDb: () => db, gitDir: () => path.join(tmp, 'git'), rollbackFile: () => path.join(tmp, 'rollback.json'),
    runCapture: async () => '', whichSync: () => null, vault: { key: null, data: { secrets: {} } },
  }, over.deps || {}));
  return { svc, db, tmp, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
}

test('B03 SOL-010：schemaVersion 高于支持版本拒绝应用，不改库不改 configSchemaVersion', async () => {
  const localOrig = { id: ID_A, name: 'local-1', path: '/local', tags: [], health: { type: 'none' }, commands: [] };
  const h = mkCfgService({ db: { settings: { configRepo: {}, configService: {} }, services: [JSON.parse(JSON.stringify(localOrig))], profiles: [], templates: [], configBase: null } });
  try {
    const remote = { schemaVersion: 99, services: [{ id: ID_A, name: 'local-1', path: '/remote-new-path' }, { id: ID_B, name: 'remote-added', path: '/r2' }] };
    const pv = h.svc.buildPreview(remote, null);
    assert.equal(pv.ok, true);
    assert.equal(pv.schemaVersion, 99);
    // 与 config-preview-modal / D 席 r1-a-10 完全一致的调用形状（preview 未显式带 schemaVersion）
    const rr = await h.svc.configApplySet({
      selected: ['s:' + ID_A, 's:' + ID_B],
      preview: { services: pv.services, profiles: pv.profiles, templates: pv.templates, remote: pv.remote },
      resolutions: {}, source: 'svc',
    });
    assert.equal(rr.ok, false, 'schemaVersion=99 不得应用成功: ' + JSON.stringify(rr));
    assert.ok(String(rr.error).includes('cf.schemaNewer'), '应返回 schemaNewer 文案: ' + rr.error);
    assert.equal(h.db.services.length, 1);
    assert.equal(h.db.services[0].path, '/local');
    assert.equal(h.db.settings.configSchemaVersion, undefined);

    // 显式携带 schemaVersion=99 时同样拒绝（不依赖前一次 buildPreview）
    const h2 = mkCfgService();
    try {
      const pv2 = h2.svc.buildPreview(remote, null);
      const rr2 = await h2.svc.configApplySet({
        preview: { schemaVersion: 99, services: pv2.services, profiles: pv2.profiles, templates: pv2.templates, remote: pv2.remote },
        source: 'svc',
      });
      assert.equal(rr2.ok, false);
      assert.equal(h2.db.services.length, 0);
    } finally { h2.cleanup(); }

    // 支持版本 2 正常应用
    const pvOk = h.svc.buildPreview({ schemaVersion: 2, services: [{ id: ID_A, name: 'local-1', path: '/v2' }] }, null);
    const rrOk = await h.svc.configApplySet({ preview: { schemaVersion: 2, services: pvOk.services, profiles: pvOk.profiles, templates: pvOk.templates, remote: pvOk.remote }, source: 'svc' });
    assert.equal(rrOk.ok, true);
    assert.equal(h.db.services[0].path, '/v2');
  } finally { h.cleanup(); }
});

test('B03 SOL-081：被阻断 modify 跳过不改库，skipped 与实际阻断一致，UI 传 schemaVersion', async () => {
  const h = mkCfgService({ db: { settings: { configRepo: {}, configService: {} }, services: [{ id: ID_A, name: 'A', path: '/a' }, { id: ID_B, name: 'B', path: '/b' }], profiles: [], templates: [], configBase: null } });
  try {
    const preview = {
      schemaVersion: 2,
      remote: { services: [{ id: ID_A, name: 'A-blocked-no-path' }, { id: ID_B, name: 'B-ok', path: '/b2' }], profiles: [], templates: [] },
      services: [{ op: 'modify', id: ID_A }, { op: 'modify', id: ID_B }], profiles: [], templates: [],
    };
    const r = await h.svc.configApplySet({ source: 'svc', preview });
    assert.equal(r.ok, true);
    assert.deepEqual(r.skipped, [ID_A], 'skipped 必须包含被阻断 modify 且仅含它');
    assert.equal(r.counts.services, 1, '被跳过的 modify 不计入应用 counts');
    assert.deepEqual(h.db.services.find(s => s.id === ID_A), { id: ID_A, name: 'A', path: '/a' });
    assert.equal(h.db.services.find(s => s.id === ID_B).name, 'B-ok');
    assert.equal(h.db.services.find(s => s.id === ID_B).path, '/b2');

    const modalSrc = fs.readFileSync(path.join(ROOT, 'src/js/modals/config-preview-modal.js'), 'utf8');
    assert.match(modalSrc, /preview:\s*\{[^}]*schemaVersion\s*:\s*r\.schemaVersion/, 'config-preview-modal 传给 configApplySet 的 preview 须带 schemaVersion');
    if (fs.existsSync(DOC05)) {   /* [N157] 纯代码 CI 仓不含内部 docs/ 时跳过手册文本比对，代码断言全保留 */
      const doc05 = fs.readFileSync(DOC05, 'utf8');
      assert.ok(/新增与修改.*阻断|阻断.*新增与修改/.test(doc05), 'docs/05 须明确新增与修改阻断项均会跳过');
    }
  } finally { h.cleanup(); }
});

test('B03 SOL-022 + SOL-063 + SOL-128：字段级三方合并保留本地改动、勾选应用与模板真实 id 回滚', async () => {
  const h = mkCfgService();
  try {
    h.db.services = [normalizeService({ id: ID_A, name: 'old', note: 'LOCAL_EDIT', path: '/p' })];
    h.db.configBase = { services: { [ID_A]: normalizeService({ id: ID_A, name: 'old', note: 'base', path: '/p' }) } };
    const remote = { schemaVersion: 2, services: [normalizeService({ id: ID_A, name: 'remote-name', note: 'base', path: '/p' })] };
    const pv = h.svc.buildPreview(remote, null);
    const rr = await h.svc.configApplySet({ selected: ['s:' + ID_A], preview: Object.assign({ schemaVersion: pv.schemaVersion }, { services: pv.services, profiles: pv.profiles, templates: pv.templates, remote: pv.remote }), resolutions: {}, source: 'svc' });
    assert.equal(rr.ok, true);
    const after = h.db.services.find(s => s.id === ID_A);
    assert.equal(after.note, 'LOCAL_EDIT', '本地改过而远端未改的 note 必须保留');
    assert.equal(after.name, 'remote-name', '本地未改而远端改过的 name 应采用远端');

    // 勾选子集应用 + 一键回滚（含非法 id 模板重生成 tid）
    h.db.services = [{ id: ID_A, name: 'A0', path: '/a' }, { id: ID_B, name: 'B0', path: '/b' }];
    h.db.templates = [{ id: 'keep-t', name: 'Keep' }];
    h.db.configBase = { services: { [ID_A]: { id: ID_A, name: 'A0', path: '/a' }, [ID_B]: { id: ID_B, name: 'B0', path: '/b' } } };
    const pv2 = h.svc.buildPreview({ schemaVersion: 2, services: [{ id: ID_A, name: 'A-remote', path: '/a' }, { id: ID_B, name: 'B-remote', path: '/b' }], templates: [{ id: 'bad-tpl', name: 'T-new' }] }, null);
    const r2 = await h.svc.configApplySet({
      selected: ['s:' + ID_A, 't:bad-tpl'],
      preview: { schemaVersion: 2, services: pv2.services, profiles: pv2.profiles, templates: pv2.templates, remote: pv2.remote },
      resolutions: {}, source: 'svc',
    });
    assert.equal(r2.ok, true);
    assert.equal(h.db.services.find(s => s.id === ID_A).name, 'A-remote');
    assert.equal(h.db.services.find(s => s.id === ID_B).name, 'B0', '未勾选服务不得应用');
    const addedTpl = h.db.templates.find(t => t.name === 'T-new');
    assert.ok(addedTpl && addedTpl.id !== 'bad-tpl');
    const rb = await h.svc.configRollback();
    assert.equal(rb.ok, true);
    assert.deepEqual(h.db.services.map(s => s.name).sort(), ['A0', 'B0'], '回滚须恢复服务');
    assert.deepEqual(h.db.templates, [{ id: 'keep-t', name: 'Keep' }], '模板回滚须删除按重生成 tid 入库的模板');
  } finally { h.cleanup(); }
});

test('B03 SOL-034：真实 git HTTP 裸仓 clone/fetch URL 与 .git/config 不含 PAT、换钥即生效、stderr 脱敏', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b03-git-'));
  const gitExec = (args, cwd) => cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const bare = path.join(tmp, 'bare.git');
  gitExec(['init', '--bare', '-b', 'main', bare]);
  gitExec(['--git-dir=' + bare, 'config', 'http.uploadpack', 'true']);
  fs.writeFileSync(path.join(bare, 'git-daemon-export-ok'), '');
  gitExec(['--git-dir=' + bare, 'config', 'http.receivepack', 'true']);
  const seed = path.join(tmp, 'seed');
  gitExec(['init', '-b', 'main', seed]);
  fs.writeFileSync(path.join(seed, 'services.json'), JSON.stringify({ services: [{ id: 's1', name: 'git-svc', path: '/g' }] }));
  gitExec(['add', 'services.json'], seed);
  gitExec(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'init'], seed);
  gitExec(['push', bare, 'main'], seed);

  const execPathDir = cp.execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  const backendBin = path.join(execPathDir, process.platform === 'win32' ? 'git-http-backend.exe' : 'git-http-backend');
  const TOK1 = 'TOK_ONE_abc123secret', TOK2 = 'TOK_TWO_def456secret';
  const b64 = t => 'Basic ' + Buffer.from('x-access-token:' + t).toString('base64');
  const validAuth = new Set([b64(TOK1), b64(TOK2)]);
  let authSeen = [];

  const server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || '');
    if (!validAuth.has(auth)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }); res.end('unauthorized'); return; }
    authSeen.push(auth);
    const u = new URL(req.url, 'http://x');
    const env = Object.assign({}, process.env, {
      GIT_PROJECT_ROOT: tmp, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: u.pathname, QUERY_STRING: u.search.replace(/^\?/, ''),
      REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'] || '',
      CONTENT_LENGTH: String(req.headers['content-length'] || ''), REMOTE_ADDR: '127.0.0.1', REMOTE_USER: 'x-access-token',
    });
    const c = cp.spawn(backendBin, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [], errs = [];
    c.stdout.on('data', d => chunks.push(d));
    c.stderr.on('data', d => errs.push(d));
    c.on('error', e => { try { res.writeHead(500); res.end(String(e)); } catch {} });
    c.on('close', () => {
      const buf = Buffer.concat(chunks);
      let sep = buf.indexOf('\r\n\r\n'), sepLen = 4;
      if (sep < 0) { sep = buf.indexOf('\n\n'); sepLen = 2; }
      const head = buf.subarray(0, sep).toString('utf8'), body = buf.subarray(sep + sepLen);
      const headers = {}; let code = 200;
      for (const line of head.split(/\r?\n/)) {
        const m = /^([^:]+):\s*(.*)$/.exec(line);
        if (!m) continue;
        if (m[1].toLowerCase() === 'status') code = parseInt(m[2], 10) || 200;
        else headers[m[1]] = m[2];
      }
      try { res.writeHead(code, headers); res.end(body); } catch {}
      void errs;
    });
    req.pipe(c.stdin);
  });
  const port = await new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const url = `http://127.0.0.1:${port}/bare.git`;
  const workDir = path.join(tmp, 'work');
  const db = { settings: { configRepo: { url, branch: 'main', token: TOK1 }, configService: {} }, services: [], profiles: [], templates: [] };
  const svc = createConfigService({
    getDb: () => db, saveDb: () => {}, uuid: () => crypto.randomUUID(), hasCycle: () => false,
    t: k => k, auditLog: () => {}, outboundOk: () => true, resolveEnvValue: v => v, maskedDb: () => db,
    gitDir: () => workDir, rollbackFile: () => path.join(tmp, 'rb.json'),
    runCapture: async () => '', whichSync: () => null, vault: { key: null, data: { secrets: {} } },
  });
  try {
    const r1 = await svc.gitEnsureRemote();
    assert.equal(r1.ok, true, '首次 clone 应成功: ' + JSON.stringify(r1));
    const cfgText = fs.readFileSync(path.join(workDir, '.git', 'config'), 'utf8');
    assert.ok(!cfgText.includes(TOK1) && !cfgText.includes('x-access-token'), '.git/config 不得含 PAT: ' + cfgText);
    assert.ok(authSeen.length > 0 && authSeen.every(a => a === b64(TOK1)), 'clone 应使用首个 token 认证');

    authSeen = [];
    db.settings.configRepo.token = TOK2;
    const r2 = await svc.gitEnsureRemote();
    assert.equal(r2.ok, true, '换钥后 fetch 应成功: ' + JSON.stringify(r2));
    const authCalls = authSeen.filter(Boolean);
    assert.ok(authCalls.length > 0, '换钥后 fetch 应带认证请求到远端');
    assert.ok(authCalls.every(a => a === b64(TOK2)), '换钥后 fetch 必须使用新 token，不再使用 .git/config 旧凭据: ' + JSON.stringify(authCalls.slice(0, 3)));
    assert.equal(svc.gitRemoteUrl(), url, 'gitRemoteUrl 返回干净 URL 不拼 token');

    // stderr 回显脱敏（模拟远端把凭据回显到 stderr）
    const leakTok = 'SUPER_SECRET_LEAK_999';
    const h2 = mkCfgService({ db: { settings: { configRepo: { url: 'https://git.example.com/o/r.git', token: leakTok }, configService: {} }, services: [], profiles: [], templates: [] },
      deps: { spawnFn: () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); setTimeout(() => { c.stderr.emit('data', Buffer.from('fatal: auth failed token=' + leakTok)); c.emit('close', 128); }, 0); return c; } } });
    try {
      const rr = await h2.svc.gitEnsureRemote();
      assert.equal(rr.ok, false);
      assert.ok(!String(rr.error).includes(leakTok), '失败 stderr 回显不得含明文 token: ' + rr.error);
    } finally { h2.cleanup(); }
  } finally {
    try { server.closeAllConnections(); } catch {}
    await new Promise(r => server.close(r));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('B03 SOL-088：runGit 禁交互/关 stdin/超时终止与同目录互斥串行且不卡死队列', async () => {
  let active = 0, maxActive = 0, spawns = 0, kills = 0;
  const optsSeen = [];
  const fakeSpawn = (cmd, args, opts) => {
    spawns++; active++; maxActive = Math.max(maxActive, active);
    optsSeen.push(opts);
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    let closed = false;
    const done = () => { if (!closed) { closed = true; active--; } };
    c.kill = () => { kills++; setTimeout(() => { done(); c.emit('close', null, 'SIGKILL'); }, 0); };
    return c;
  };
  const h = mkCfgService({ deps: { spawnFn: fakeSpawn, gitTimeoutMs: 90 } });
  try {
    const work = h.svc.runGit(['fetch', 'origin', 'main'], path.join(h.tmp, 'work'));
    const race = Promise.race([
      Promise.all([work, h.svc.runGit(['status'], path.join(h.tmp, 'work'))]),
      new Promise(r => setTimeout(() => r('STILL_HANGING'), 1500)),
    ]);
    const res = await race;
    assert.notEqual(res, 'STILL_HANGING', '永不退出的 git 子进程必须在超时阈值内结束');
    assert.ok(Array.isArray(res) && res.length === 2);
    for (const r of res) { assert.notEqual(r.code, 0); assert.match(String(r.err), /timeout/i); }
    assert.equal(spawns, 2, '互斥队列在首个任务超时后仍须放行后续 git 任务');
    assert.equal(maxActive, 1, '同一目录 git 操作必须串行互斥不重叠');
    assert.ok(kills >= 2);
    assert.equal(optsSeen[0].stdio[0], 'ignore', 'stdin 必须关闭/ignore');
    assert.equal(optsSeen[0].env.GIT_TERMINAL_PROMPT, '0', '必须设置 GIT_TERMINAL_PROMPT=0');
  } finally { h.cleanup(); }
});

test('B03 SOL-036：合并与 diff 对原型键 id/字段安全处理且不丢项、无污染', () => {
  const cur = [{ id: 'constructor', name: 'ctor' }, { id: 'normal1', name: 'n1' }];
  const base = [{ id: 'constructor', name: 'ctor' }, { id: 'normal1', name: 'n1' }];
  const prop = [{ id: 'constructor', name: 'ctor-mod' }, { id: '__proto__', name: 'proto' }, { id: 'toString', name: 'ts' }, { id: 'normal1', name: 'n1-new' }];
  const viol = [];
  const out = mergeSection(cur, base, prop, viol, 'services');
  const ids = out.map(x => x && x.id);
  for (const expected of ['constructor', 'normal1', '__proto__', 'toString']) assert.ok(ids.includes(expected), `mergeSection 不得丢 ${expected}: ${JSON.stringify(out)}`);
  assert.equal(out.find(x => x.id === 'constructor').name, 'ctor-mod');
  assert.equal(out.find(x => x.id === 'normal1').name, 'n1-new');
  for (const x of out) assert.equal(typeof x, 'object');

  const r = resolveApproval({ services: cur, terminals: [], profiles: [], templates: [] }, { services: base, terminals: [], profiles: [], templates: [] },
    { services: prop, terminals: [], profiles: [], templates: [] }, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.merged.services.length, 4, '四种 id（含原型名）合并后应全部存在');
  assert.equal(r.merged.services.find(x => x.id === 'constructor').name, 'ctor-mod');

  const cm = JSON.parse('{"__proto__":{"v":2},"toString":{"v":3}}');
  const pm = JSON.parse('{"__proto__":{"v":9},"constructor":{"v":7}}');
  const am = autoMergeProposal(cm, cm, pm);
  assert.equal(Object.getPrototypeOf(am.auto), Object.prototype, 'auto 保持普通对象形状');
  assert.ok(Object.prototype.hasOwnProperty.call(am.auto, '__proto__') && am.auto.__proto__.v === 9, 'auto.__proto__ 为自有数据属性而非原型引用');
  assert.equal(am.auto.constructor.v, 7);

  const df = diffFields(JSON.parse('{"__proto__":0}'), JSON.parse('{"__proto__":0}'), JSON.parse('{"__proto__":5}'));   // 本地未改 → 采纳提案的 __proto__ 字段
  assert.ok(Object.prototype.hasOwnProperty.call(df.auto, '__proto__') && df.auto.__proto__ === 5);
  assert.equal(({}).v, undefined, 'Object.prototype 未被污染');
});

test('B03 SOL-037：OIDC discovery issuer 严格一致校验与本地 cfg.issuer 锚定，阻断 issuer mix-up', async () => {
  const cfgIssuer = 'https://idp-good.example/tenant';
  const evilIssuer = 'https://idp-evil.example';
  await assert.rejects(fetchDiscovery(cfgIssuer, {
    fetchFn: async () => ({ ok: true, json: async () => ({ issuer: evilIssuer, authorization_endpoint: evilIssuer + '/auth', token_endpoint: evilIssuer + '/token', jwks_uri: evilIssuer + '/jwks' }) }),
  }), /issuer/i);

  // 完整 OIDC 登录链路：discovery 返回不同 issuer → login 502，不 302 跳攻击者端点
  const mkRes = () => { const r = { status: 0, headers: null, body: '' }; r.writeHead = (c, h) => { r.status = c; r.headers = h || {}; }; r.end = b => { r.body = b ? String(b) : ''; }; return r; };
  const fetchEvil = async u => {
    if (String(u).includes('/.well-known/openid-configuration')) return { ok: true, json: async () => ({ issuer: evilIssuer, authorization_endpoint: evilIssuer + '/authorize', token_endpoint: evilIssuer + '/token', jwks_uri: evilIssuer + '/jwks' }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const badSvc = createOidcService({
    policy: { oidc: { issuer: cfgIssuer, clientId: 'lsm-app', clientSecret: 'sec', redirectUri: 'https://app.example/callback' } },
    env: {}, getUsers: () => ({ list: [] }), saveUsers: () => {}, logAudit: () => {}, fetchFn: fetchEvil,
  });
  const rBad = mkRes();
  await badSvc.handle({ method: 'GET', url: '/api/auth/login', headers: {} }, rBad, '/api/auth/login', new URLSearchParams());
  assert.equal(rBad.status, 502, 'discovery issuer 与配置不一致必须拒绝登录: ' + rBad.status + ' ' + JSON.stringify(rBad.headers));
  assert.ok(!(rBad.headers.Location || '').includes('idp-evil.example'), '不得跳转攻击者 authorization_endpoint');

  // 正向+iss 伪造回调对照：discovery 与 cfg 一致时正确签名 token 通过、伪造 iss 拒绝
  const kp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubJwk = kp.publicKey.export({ format: 'jwk' });
  pubJwk.kid = 'k1'; pubJwk.alg = 'RS256'; pubJwk.use = 'sig';
  const signJwt = payload => {
    const b64u = x => Buffer.from(JSON.stringify(x)).toString('base64url');
    const si = b64u({ alg: 'RS256', typ: 'JWT', kid: 'k1' }) + '.' + b64u(payload);
    return si + '.' + crypto.sign('RSA-SHA256', Buffer.from(si), kp.privateKey).toString('base64url');
  };
  let tokenIss = cfgIssuer;
  const fetchGood = async (u) => {
    const s = String(u);
    if (s.includes('/.well-known/openid-configuration')) return { ok: true, status: 200, json: async () => ({ issuer: cfgIssuer, authorization_endpoint: cfgIssuer + '/authorize', token_endpoint: cfgIssuer + '/token', jwks_uri: cfgIssuer + '/jwks' }) };
    if (s === cfgIssuer + '/token') {
      const nowSec = Math.floor(Date.now() / 1000);
      return { ok: true, status: 200, json: async () => ({ access_token: 'at-1', token_type: 'Bearer', id_token: signJwt({ iss: tokenIss, sub: 'u-1', aud: 'lsm-app', exp: nowSec + 300, iat: nowSec - 10, nonce: global.__lsmNonce || undefined }) }) };
    }
    if (s === cfgIssuer + '/jwks') return { ok: true, status: 200, json: async () => ({ keys: [pubJwk] }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  void oidcConfig;
  // 使用包含 nonce 的 token 生成：通过 fetchFn 闭包捕获最近一次 nonce
  let lastNonce = '';
  const fetchGood2 = async (u, init) => {
    void init;
    const s = String(u);
    if (s.endsWith('/token')) {
      const nowSec = Math.floor(Date.now() / 1000);
      return { ok: true, status: 200, json: async () => ({ access_token: 'at-1', token_type: 'Bearer', id_token: signJwt({ iss: tokenIss, sub: 'u-1', aud: 'lsm-app', exp: nowSec + 300, iat: nowSec - 10, nonce: lastNonce }) }) };
    }
    return fetchGood(u);
  };
  const goodSvc = createOidcService({
    policy: { oidc: { issuer: cfgIssuer, clientId: 'lsm-app', clientSecret: 'sec', redirectUri: 'https://app.example/callback' } },
    env: {}, getUsers: () => ({ list: [] }), saveUsers: () => {}, logAudit: () => {}, fetchFn: fetchGood2,
  });
  const runLoginCb = async issToUse => {
    tokenIss = issToUse;
    const rl = mkRes();
    await goodSvc.handle({ method: 'GET', url: '/api/auth/login', headers: {} }, rl, '/api/auth/login', new URLSearchParams());
    assert.equal(rl.status, 302, '正常 discovery 应 302');
    const u = new URL(rl.headers.Location);
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(u.searchParams.get('code_challenge'));
    lastNonce = u.searchParams.get('nonce');
    const state = u.searchParams.get('state');
    const setCookies = Array.isArray(rl.headers['Set-Cookie']) ? rl.headers['Set-Cookie'] : [rl.headers['Set-Cookie']];
    const cookieHeader = setCookies.map(c => String(c).split(';')[0]).join('; ');
    const rc = mkRes();
    await goodSvc.handle({ method: 'GET', url: '/api/auth/callback', headers: { cookie: cookieHeader } }, rc, '/api/auth/callback', new URLSearchParams('state=' + encodeURIComponent(state) + '&code=abc'));
    return rc;
  };
  const okCb = await runLoginCb(cfgIssuer);
  assert.equal(okCb.status, 302, '合法 iss 的 token 应登录成功: ' + okCb.status + ' ' + okCb.body);
  tokenIss = evilIssuer;
  const forgeCb = await runLoginCb(evilIssuer);
  assert.notEqual(forgeCb.status, 302, '伪造 iss 的 token 绝不能换取会话: ' + forgeCb.status);
  void sha256; void global.__lsmNonce;
});

test('B03 SOL-014 + SOL-041：策略双读/approvals.count/不降票/提案期明文 env 拦截与严格 SECRET 规则', async () => {
  assert.equal(parseQuorum({}, { approvals: { count: 2 } }), 2);
  assert.equal(parseQuorum({ LSM_APPROVAL_QUORUM: '4' }, { approvalQuorum: 3, approvals: { count: 2 } }), 4);
  assert.equal(parseQuorum({}, { approvalQuorum: 3, approvals: { count: 2 } }), 3);
  assert.equal(parseQuorum({}, { approvals: { count: 2 }, quorum: 5 }), 2);
  assert.equal(parseQuorum({}, { quorum: 5 }), 5);
  const users3 = [{ user: 'a', role: 'approver' }, { user: 'b', role: 'approver' }, { user: 'c', role: 'approver' }];
  assert.equal(quorumInfo(users3, { approvalQuorum: 5 }).required, 5, '合格人 3 不足 5 票时不得静默降为 3 票');
  assert.equal(quorumInfo(users3.slice(0, 1), { approvalQuorum: 2 }).required, 2, '只有 1 名合格人也不得降为 1 票自批');

  // 大写策略键与严格 SECRET 引用
  assert.equal(validatePolicy([{ id: 's1', name: 's1', env: [{ key: 'api_key', value: 'plain' }] }], { forbiddenEnvKeys: ['API_KEY'] }).ok, false);
  assert.equal(validatePolicy([{ id: 's1', name: 's1', env: [{ key: 'api_key', value: '${SECRET:A}suffix' }] }], { forbiddenEnvKeys: ['API_KEY'] }).ok, false);
  assert.equal(validatePolicy([{ id: 's1', name: 's1', env: [{ key: 'api_key', value: 'pre${SECRET:A}' }] }], { forbiddenEnvKeys: ['api_key'] }).ok, false);
  assert.equal(validatePolicy([{ id: 's1', name: 's1', env: [{ key: 'api_key', value: '${SECRET:my-key.1}' }] }], { forbiddenEnvKeys: ['API_KEY'] }).ok, true);
  assert.equal(validatePolicy([{ id: 's1', name: 's1', env: [{ key: 'normal', value: 'x' }] }], { forbiddenEnvKeys: [''] }).ok, true, '空策略键不得匹配一切');

  // 子进程集成：config-policy.json + approvals.count:2 首票 pending:true required:2 第二票才通过；违规明文 env 提案期拒绝
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b03-a05-'));
  fs.writeFileSync(path.join(tmp, 'config-policy.json'), JSON.stringify({ approvals: { count: 2 }, forbiddenEnvKeys: ['API_KEY'] }));
  const srv = await startConfigServer(tmp);
  try {
    const tks = [];
    for (const u of ['appr1', 'appr2', 'appr3']) {
      const m = await srv.call('POST', '/api/members', srv.adminToken, { user: u, password: 'pw12345678', role: 'approver' });
      assert.equal(m.status, 200);
      tks.push(m.json.token);
    }
    // 大写策略键 SMALL 写 api_key 明文 + SECRET 后缀拼接 均在提案期拒绝
    const badEnv1 = await srv.call('POST', '/api/proposal', tks[0], { services: [{ id: 's1', name: 'svc1', path: '/x', env: [{ key: 'api_key', value: 'plaintext-secret' }] }] });
    assert.ok(badEnv1.status === 409 || badEnv1.status === 400, '提案期明文敏感 env 必须拒绝(409/400): ' + badEnv1.status);
    const badEnv2 = await srv.call('POST', '/api/proposal', tks[0], { services: [{ id: 's1', name: 'svc1', path: '/x', env: [{ key: 'API_KEY', value: '${SECRET:A}tail' }] }] });
    assert.ok(badEnv2.status === 409 || badEnv2.status === 400);

    const pr = await srv.call('POST', '/api/proposal', tks[0], { services: [{ id: 's2', name: 'svc2', path: '/y', env: [{ key: 'api_key', value: '${SECRET:API1}' }] }] });
    assert.equal(pr.status, 200);
    const id = pr.json.id;
    const v1 = await srv.call('POST', `/api/proposals/${id}/approve`, tks[1]);
    assert.equal(v1.status, 200, JSON.stringify(v1.json));
    assert.equal(v1.json.pending, true, '两票会签第一票后必须仍 pending');
    assert.equal(v1.json.required, 2);
    const v2 = await srv.call('POST', `/api/proposals/${id}/approve`, tks[2]);
    assert.equal(v2.status, 200, JSON.stringify(v2.json));
    assert.equal(v2.json.pending, false);
    assert.equal(v2.json.status, 'approved');
  } finally { await srv.stop(); }

  // 合格审批人仅 1 人时，2 票会签即使只有他自己批准也不能通过
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b03-a05b-'));
  fs.writeFileSync(path.join(tmp2, 'policy.json'), JSON.stringify({ approvals: { count: 2 }, approvalApprovers: ['soleApprover'] }));
  const srv2 = await startConfigServer(tmp2);
  try {
    const m = await srv2.call('POST', '/api/members', srv2.adminToken, { user: 'soleApprover', password: 'pw12345678', role: 'approver' });
    const pr = await srv2.call('POST', '/api/proposal', srv2.adminToken, { services: [{ id: 's1', name: 'x', path: '/p' }] });
    const v = await srv2.call('POST', `/api/proposals/${pr.json.id}/approve`, m.json.token);
    assert.equal(v.json.pending, true, '不足合格人数时不得因降票而自批通过');
    assert.equal(v.json.required, 2);
  } finally { await srv2.stop(); }
});

test('B03 SOL-015：ACL 读掩码受限提案合并保留不可见服务', async () => {
  // 纯函数层
  const r = resolveApproval(
    { services: [{ id: 'web-1', name: 'W', path: '/w', tags: ['web'] }, { id: 'hidden-1', name: 'H', path: '/h', tags: ['internal'] }] },
    { services: [{ id: 'web-1', name: 'W', path: '/w', tags: ['web'] }, { id: 'hidden-1', name: 'H', path: '/h', tags: ['internal'] }] },
    { services: [{ id: 'web-1', name: 'W', path: '/w2', tags: ['web'] }] },
    { allowTagsPerUser: { alice: ['web'] } },
    { user: 'alice', role: 'operator' },
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.merged.services.map(s => s.id).sort(), ['hidden-1', 'web-1'], '纯函数合并层保留提交者不可见服务');

  // 服务端完整链路（对应 r1-a-06）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b03-a06-'));
  fs.writeFileSync(path.join(tmp, 'policy.json'), JSON.stringify({ allowTagsPerUser: { alice: ['web'] } }));
  const srv = await startConfigServer(tmp);
  try {
    const mk = await srv.call('POST', '/api/members', srv.adminToken, { user: 'alice', password: 'pw12345678', role: 'operator' });
    const aliceTk = mk.json.token;
    const init = [{ id: 'web-1', name: 'Web1', path: '/w1', tags: ['web'] }, { id: 'hidden-1', name: 'Hidden1', path: '/h1', tags: ['internal'] }];
    const p0 = await srv.call('POST', '/api/proposal', srv.adminToken, { services: init });
    await srv.call('POST', `/api/proposals/${p0.json.id}/approve`, srv.adminToken);
    const view = (await srv.call('GET', '/api/config', aliceTk)).json.config;
    const mod = JSON.parse(JSON.stringify(view.services)).map(s => s.id === 'web-1' ? Object.assign({}, s, { path: '/w1-edited' }) : s);
    const p1 = await srv.call('POST', '/api/proposal', aliceTk, Object.assign({}, view, { services: mod }));
    assert.equal(p1.status, 200);
    const ap = await srv.call('POST', `/api/proposals/${p1.json.id}/approve`, srv.adminToken);
    assert.equal(ap.status, 200, JSON.stringify(ap.json));
    const after = (await srv.call('GET', '/api/config', srv.adminToken)).json.config.services;
    assert.ok(after.some(s => s.id === 'hidden-1'), 'admin 不可见服务 hidden-1 绝不可被 alice 子集提案删掉');
    assert.equal(after.find(s => s.id === 'web-1').path, '/w1-edited');
    let disk = null;
    for (let i = 0; i < 40; i++) {
      try { const d = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8')); if (d.services.some(s => s.id === 'hidden-1') && d.services.some(s => s.id === 'web-1')) { disk = d; break; } } catch {}
      await new Promise(r => setTimeout(r, 75));
    }
    assert.ok(disk && disk.services.some(s => s.id === 'hidden-1'), '磁盘 config.json 落盘后仍含 hidden-1');
  } finally { await srv.stop(); }
});

test('B03 SOL-048：提案队列不挤掉 pending，单用户 pending 超限返回 429 且首条可审批', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b03-pend-'));
  const srv = await startConfigServer(tmp);
  try {
    const m = await srv.call('POST', '/api/members', srv.adminToken, { user: 'proposer1', password: 'pw12345678', role: 'operator' });
    const tk = m.json.token;
    const ids = [], codes = [];
    for (let i = 1; i <= 55; i++) {
      const r = await srv.call('POST', '/api/proposal', tk, { services: [{ id: 's' + i, name: 'p' + i, path: '/p/' + i }], tags: ['bulk'] });
      codes.push(r.status);
      if (r.json && r.json.id) ids.push(r.json.id);
    }
    assert.equal(codes[0], 200);
    assert.ok(codes.slice(1).every(c => c === 200 || c === 429), '提案超限须返回 429 而非 500/200 静默挤掉: ' + JSON.stringify(codes));
    const pend = (await srv.call('GET', '/api/proposals?status=pending', srv.adminToken)).json.proposals;
    for (const pid of ids) assert.ok(pend.some(x => x.id === pid), '成功返回 id 的 pending 提案必须在列表中保留: ' + pid);
    assert.ok(pend.some(x => x.id === ids[0]), '第 1 条 pending 提案必须仍在队列');
    const ap = await srv.call('POST', `/api/proposals/${ids[0]}/approve`, srv.adminToken);
    assert.equal(ap.status, 200, '第 1 条 pending 仍可审批: ' + JSON.stringify(ap.json));
    assert.equal(ap.json.ok, true);
  } finally { await srv.stop(); }
});

test('B03 SOL-049：审计 CSV 导出公式注入加单引号前缀且保留哈希头', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b03-csv-'));
  const srv = await startConfigServer(tmp);
  try {
    for (const u of ['=2+2', '+cmd-1']) {
      const r = await srv.call('POST', '/api/members', srv.adminToken, { user: u, password: 'pw12345678', role: 'viewer' });
      assert.equal(r.status, 200, 'member 创建成功以便 detail 以公式字符开头');
    }
    const rawRes = await fetch(srv.base + '/api/audit/export?format=csv', { headers: { Authorization: 'Bearer ' + srv.adminToken } });
    assert.equal(rawRes.status, 200);
    const rawBuf = Buffer.from(await rawRes.arrayBuffer());
    const text = rawBuf.toString('utf8');
    assert.ok(text.includes('"' + "'=2+2" + '"'), '以 = 开头的 detail 必须加 \' 前缀: ' + text.slice(-300));
    assert.ok(text.includes('"' + "'+cmd-1" + '"'), '以 + 开头的 detail 必须加 \' 前缀');
    assert.equal(rawRes.headers.get('x-lsm-export-sha256'), crypto.createHash('sha256').update(rawBuf).digest('hex'), '导出哈希头须与实际字节一致');
  } finally { await srv.stop(); }
});

test('B03 SOL-067：approvalStats 对 __proto__ 用户/裁决人不污染原型且分桶正确', () => {
  const s = approvalStats([
    { id: '1', by: '__proto__', status: 'pending' },
    { id: '2', by: '__proto__', status: 'approved', decidedBy: '__proto__' },
    { id: '3', by: 'constructor', status: 'rejected', decidedBy: 'constructor' },
  ]);
  assert.equal({}.propose, undefined, 'Object.prototype.propose 不得被污染');
  assert.equal({}.approve, undefined);
  assert.ok(Object.prototype.hasOwnProperty.call(s.byUser, '__proto__'));
  assert.equal(s.byUser.__proto__.propose, 2);
  assert.equal(s.byUser.__proto__.approve, 1);
  assert.equal(s.byDecider.__proto__.approve, 1);
  assert.equal(s.byUser.constructor.reject, 1);
  assert.deepEqual(s.byUser.normal || { propose: 0 }, { propose: 0 }, '普通键结构兼容');
});

function rawSplitPost(port, pathStr, headersObj, bodyBuf, splitAt) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    const chunks = [];
    s.setTimeout(6000, () => { s.destroy(); });
    s.on('data', d => chunks.push(Buffer.from(d)));
    s.once('error', reject);
    s.once('connect', () => {
      const h = Object.entries(headersObj).map(([k, v]) => `${k}: ${v}`).join('\r\n');
      s.write(`POST ${pathStr} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n${h}\r\n\r\n`);
      s.write(bodyBuf.subarray(0, splitAt));
      setTimeout(() => s.write(bodyBuf.subarray(splitAt, splitAt + 1)), 25);
      setTimeout(() => { s.write(bodyBuf.subarray(splitAt + 1)); }, 50);
      setTimeout(() => s.end(), 75);
    });
    s.on('close', () => {
      try {
      const buf = Buffer.concat(chunks);
      const nlIdx = buf.indexOf('\r\n\r\n');
      const head = buf.subarray(0, Math.max(0, nlIdx)).toString('latin1');
      let raw = nlIdx >= 0 ? buf.subarray(nlIdx + 4) : Buffer.alloc(0);
      if (head.toLowerCase().includes('transfer-encoding: chunked')) {
        const out = [];
        let pos = 0;
        while (pos < raw.length) {
          const nl = raw.indexOf('\r\n', pos);
          if (nl < 0) break;
          const n = parseInt(raw.subarray(pos, nl).toString('latin1'), 16);
          if (!Number.isFinite(n) || n <= 0) break;
          out.push(raw.subarray(nl + 2, nl + 2 + n));
          pos = nl + 2 + n + 2;
        }
        raw = Buffer.concat(out);
      }
      const m = head.split(' '); const codeNum = Number(m[1]) || 0;
      resolve({ status: codeNum, body: raw.toString('utf8') });
      } catch (e) { reject(e); }
    });
  });
}

test('B03 SOL-069：UTF-8 跨 chunk 不损坏、超限返回 413 且连接不悬挂（config-server 与 rest-service）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b03-body-'));
  const srv = await startConfigServer(tmp);
  const marker = '服务甲🚀乙';
  try {
    const bodyObj = { services: [{ id: 'utf1', name: marker, path: '/u' }] };
    const buf = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const byteIdx = buf.indexOf(Buffer.from(marker, 'utf8')) + 3; // 落在首个 3 字节汉字内部
    const r = await rawSplitPost(srv.port, '/api/proposal', { Authorization: 'Bearer ' + srv.adminToken, 'Content-Type': 'application/json', 'Content-Length': String(buf.length) }, buf, byteIdx);
    assert.equal(r.status, 200, '跨包 UTF-8 请求应 200: ' + JSON.stringify(r));
    const id = JSON.parse(r.body).id;
    const detail = (await srv.call('GET', '/api/proposals/' + id, srv.adminToken)).json;
    assert.equal(detail.proposal.config.services[0].name, marker, '跨 TCP 分片的 UTF-8 字符必须完整解析');

    // 超限 body（>5MB）返回 413 JSON，服务后续健康
    const big = JSON.stringify({ services: [{ id: 'b', name: 'b', path: '/b' }], pad: 'a'.repeat(5.3 * 1024 * 1024 | 0) });
    const rb = await srv.call('POST', '/api/proposal', srv.adminToken, undefined, big);
    assert.equal(rb.status, 413, '超限 body 应返回 413 而非连接重置/悬挂: ' + rb.status);
    assert.equal((await srv.call('GET', '/api/config', srv.adminToken)).status, 200);
  } finally { await srv.stop(); }

  // rest-service /api/v1/ops 超限 413 与 UTF-8 跨包
  const db = { settings: { api: { enabled: true, token: 'rest-token-123', port: 0 }, federation: {}, notify: {}, observability: {} }, services: [], profiles: [] };
  const closeServer = s => new Promise(res => { try { s.closeAllConnections(); s.close(res); } catch { res(); } });
  const listenServer = (s, p, h) => new Promise(res => { s.once('listening', res); s.listen(p, h); });
  const rs = createRestService({
    getDb: () => db, saveDb: () => {}, resolveEnvValue: v => v, outboundOk: () => true, t: k => k, auditLog: () => {}, ftsSearch: async () => ({}),
    running: new Map(), healthState: new Map(), lastMetrics: new Map(), alertsApiPayload: () => ({}), svcUrlsMain: () => [],
    handleOps: async b => ({ code: 200, body: { ok: true, echo: b } }), fedList: () => [], fedLeases: new Map(), applyProfileById: () => ({ ok: true }),
    appVersion: () => '15.0.2', closeHttpServer: closeServer, listenHttp: listenServer, sendWebhook: () => {}, sendNtfy: () => {},
  });
  await rs.startApiServer();
  // startApiServer 绑定在 settings.api.port=0 上，从返回内部无法直接拿端口 → 改用明确空闲端口
  await rs.stopApiServer();
  const p = await freePort();
  db.settings.api.port = p;
  await rs.startApiServer();
  try {
    const opPayload = Buffer.from(JSON.stringify({ action: 'stop', id: marker }), 'utf8');
    const cut = opPayload.indexOf(Buffer.from(marker, 'utf8')) + 2;
    const rr = await rawSplitPost(p, '/api/v1/ops', { Authorization: 'Bearer rest-token-123', 'Content-Type': 'application/json', 'Content-Length': String(opPayload.length) }, opPayload, cut);
    assert.equal(rr.status, 200, 'rest ops 跨包 UTF-8 应 200: ' + JSON.stringify(rr));
    assert.ok(rr.body.includes(marker), 'rest ops 解析出的汉字完整');
    const over = await fetch(`http://127.0.0.1:${p}/api/v1/ops`, { method: 'POST', headers: { Authorization: 'Bearer rest-token-123', 'Content-Type': 'application/json' }, body: '{"x":"' + 'b'.repeat(6000) + '"}', signal: AbortSignal.timeout(8000) });
    assert.equal(over.status, 413, 'rest 超限应返回 413');
    assert.equal((await fetch(`http://127.0.0.1:${p}/api/v1/status`, { headers: { Authorization: 'Bearer rest-token-123' } })).status, 200);
  } finally { await rs.stopApiServer(); }
});

test('B03 SOL-042：手册与注释不再把 ?token= 写成默认可用，且运行时默认拒绝', () => {
  if (fs.existsSync(DOC05)) {
    const doc05 = fs.readFileSync(DOC05, 'utf8');
    assert.ok(!doc05.includes('或 `?token=`'), 'docs/05 不得把 ?token= 写为默认可用替代');
    assert.ok(doc05.includes('LSM_ALLOW_QUERY_TOKEN=1'), 'docs/05 应说明紧急逃生环境变量');
  }
  const restSrc = fs.readFileSync(path.join(ROOT, 'scripts/rest-service.js'), 'utf8');
  assert.ok(!restSrc.includes('Bearer 头或 ?token= 均可'), 'rest-service 注释不得声称 ?token= 默认可用');

  // 运行时契约直接断言：默认拒绝 ?token=、Bearer 200 语义通过（复用 rest-service apiAuthOk）
  let okCalls = 0;
  const db = { settings: { api: { token: 'tk-123' }, federation: {} } };
  const rs = createRestService({
    getDb: () => db, saveDb: () => {}, resolveEnvValue: v => v, outboundOk: () => true, t: k => k, auditLog: () => { okCalls++; }, ftsSearch: () => ({}),
    running: new Map(), healthState: new Map(), lastMetrics: new Map(), alertsApiPayload: () => ({}), svcUrlsMain: () => [],
    handleOps: async () => ({}), fedList: () => [], fedLeases: new Map(), applyProfileById: () => ({}), appVersion: () => '1',
    closeHttpServer: async () => {}, listenHttp: async () => {}, sendWebhook: () => {}, sendNtfy: () => {},
  });
  assert.equal(rs.apiAuthOk({ url: '/api/v1/status?token=tk-123', headers: {} }), false);
  assert.equal(rs.apiAuthOk({ url: '/api/v1/status', headers: { authorization: 'Bearer tk-123' } }), true);
  assert.ok(okCalls >= 1, '默认拒绝 ?token= 应记录审计');
});

test('B03 SOL-074 + SOL-078：OIDC 手册对齐真实契约并支持 /api/oidc/login 兼容跳转', async () => {
  if (fs.existsSync(DOC05)) {
    const doc05 = fs.readFileSync(DOC05, 'utf8');
    assert.ok(!doc05.includes('配 `oidc.json`') && !doc05.includes('`/api/oidc/login` 走'), '手册不得再写不存在的 oidc.json 与主路径 /api/oidc/login');
    assert.ok(doc05.includes('/api/auth/login') && doc05.includes('clientSecret'), '手册须写明 /api/auth/login 与 clientSecret');
  }

  // 本地 mock IdP + 临时 ROOT policy.json oidc 节
  const portIdp = await freePort();
  const issuer = `http://127.0.0.1:${portIdp}`;
  const idp = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token', jwks_uri: issuer + '/jwks' }));
  });
  await new Promise(r => idp.listen(portIdp, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b03-oidc-'));
  fs.writeFileSync(path.join(tmp, 'policy.json'), JSON.stringify({ oidc: { issuer, clientId: 'lsm-cli', clientSecret: 's3cr3t', redirectUri: 'http://127.0.0.1/cb' } }));
  const srv = await startConfigServer(tmp);
  try {
    const r = await fetch(srv.base + '/api/auth/login', { redirect: 'manual', signal: AbortSignal.timeout(8000) });
    assert.equal(r.status, 302, '手册写的 /api/auth/login 应 302 跳 IdP');
    const loc = r.headers.get('location');
    const u = new URL(loc);
    assert.equal(u.origin + u.pathname, issuer + '/authorize');
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(u.searchParams.get('code_challenge').length >= 43);
    assert.ok(u.searchParams.get('state'));

    const alias = await fetch(srv.base + '/api/oidc/login', { redirect: 'manual', signal: AbortSignal.timeout(8000) });
    assert.equal(alias.status, 302, '旧书签 /api/oidc/login 应 302 兼容');
    assert.ok((alias.headers.get('location') || '').includes('/api/auth/login'));
  } finally {
    await srv.stop();
    try { idp.closeAllConnections(); } catch {}
    await new Promise(r => idp.close(r));
  }
});

test('B03 SOL-129 + SOL-128（claims 谓词登记与行为核验）：方案切换停外启内可执行验证', () => {
  const stateJson = path.join(ROOT, 'docs/remediation-state.json');
  const doc38Path = path.join(ROOT, 'docs/38-remediation-plan.md');
  if (fs.existsSync(stateJson) && fs.existsSync(DOC05) && fs.existsSync(doc38Path)) {   /* [N157] 文档/台账存在时严格核对 A2D 登记，下方可执行行为断言任何环境均全跑 */
    const state = JSON.parse(fs.readFileSync(stateJson, 'utf8'));
    const adds = state.next_round_claims_additions || [];
    assert.ok(Array.isArray(adds) && adds.length >= 3, 'remediation-state.json 须登记下一轮 claims 补充谓词（R1-C-16 两条 + R1-C-17）');
    const doc05 = fs.readFileSync(DOC05, 'utf8');
    for (const a of adds) assert.ok(a.quote && doc05.includes(a.quote), `登记的 claims 原文必须真实存在于 docs/05: ${a.quote}`);
    const srcs = JSON.stringify(adds.map(a => a.claim_ref || a.source || a.title || ''));
    assert.ok(srcs.includes('R1-C-16') && srcs.includes('R1-C-17'), '须标明来源 R1-C-16 / R1-C-17');
    const d38 = fs.readFileSync(doc38Path, 'utf8');
    assert.ok(d38.includes('R1-C-16') && d38.includes('R1-C-17') && d38.includes('下一轮 claims'), 'docs/38 须记录下一轮 claims 模板补充');
  }

  // SOL-129 可执行谓词：applyProfileById(stopOthers=true) 停止方案外运行服务并按依赖拓扑启动方案内服务
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-b03-pf-'));
  const maps = { running: new Map(), urlState: new Map() };
  for (const k of ['logBuf', 'logWriteQ', 'logWriteDepth', 'errClusters', 'clusterDirty', 'llmSessions', 'healthState', 'healthTimers', 'healthTimeouts', 'healthGen', 'healthHistory', 'alertState', 'lastMetrics', 'metricsHistory', 'metricsPrev', 'exiting']) maps[k] = new Map();
  maps.running.set('outside-svc', { pid: 1 });
  const db = {
    services: [{ id: 'base-svc' }, { id: 'app-svc', dependsOn: ['base-svc'] }, { id: 'outside-svc' }],
    profiles: [{ id: 'pf1', name: 'Prod', serviceIds: ['app-svc', 'base-svc'] }], workspaces: [], terminals: [], lastRunning: [], templates: [], settings: { lan: {} },
  };
  const stopped = [], launched = [];
  const svc = createDataService({
    getDb: () => db, saveDb: () => {}, hasCycle: () => false, t: k => k, auditLog: () => {},
    app: { getPath: () => tmp, getVersion: () => '1' }, getPlugins: () => [], BUILTIN_TEMPLATES: [], lanHttpsFingerprint: () => '',
    healthState: maps.healthState, fts: { ready: true, fatal: false }, vault: { key: null, data: { secrets: {} } }, running: maps.running, urlState: maps.urlState,
    ptyMod: null, logBuf: maps.logBuf, logWriteQ: maps.logWriteQ, logWriteDepth: maps.logWriteDepth, logBatcher: { discard() {} },
    errClusters: maps.errClusters, clusterDirty: maps.clusterDirty, llmSessions: maps.llmSessions, healthTimers: maps.healthTimers, healthTimeouts: maps.healthTimeouts,
    healthGen: maps.healthGen, healthHistory: maps.healthHistory, cancelAutoRestart: () => {}, alertState: maps.alertState, urlTail: maps.urlTail,
    lastMetrics: maps.lastMetrics, metricsHistory: maps.metricsHistory, metrics: { prev: maps.metricsPrev }, exiting: maps.exiting,
    stopServiceById: id => { stopped.push(id); maps.running.delete(id); },
    launchServiceById: id => { launched.push(id); maps.running.set(id, { pid: 2 }); return { ok: true }; },
    killTree: () => {}, broadcastStatus: () => {}, whichSync: () => null, analysisDir: () => tmp, logsDir: () => tmp, fetchFn: async () => ({ ok: true }),
    platform: 'win32', arch: 'x64',
  });
  try {
    const r = svc.applyProfileById('pf1', true);
    assert.equal(r.ok, true);
    assert.deepEqual(r.stopped, ['outside-svc'], '方案外运行服务必须被停止');
    assert.deepEqual(r.started, ['base-svc', 'app-svc'], '方案内服务按依赖拓扑顺序启动（base 先于 app）');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});
