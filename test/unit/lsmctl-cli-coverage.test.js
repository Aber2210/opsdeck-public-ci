/** N163 lsmctl CLI 全命令真实子进程覆盖：本地 HTTP mock + 异步 spawn（不在同进程阻塞事件循环），覆盖 9 命令与回退环境变量/错误分支 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const LSMCTL = path.join(__dirname, '..', '..', 'scripts', 'lsmctl.js');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-cli-cov-'));

const requests = [];
let routeHandler = null;

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = rawBody ? JSON.parse(rawBody) : null; } catch { body = rawBody; }
    requests.push({ method: req.method, path: u.pathname, query: u.searchParams, auth: req.headers.authorization || null, body, rawBody });
    let out = { status: 200, json: {} };
    try { out = routeHandler(req.method, u, body) || out; } catch (e) { out = { status: 500, json: { error: String(e && e.message || e) } }; }
    res.writeHead(out.status || 200, { 'Content-Type': out.raw !== undefined ? 'text/plain' : 'application/json' });
    res.end(out.raw !== undefined ? out.raw : JSON.stringify(out.json));
  });
});

let baseUrl = '';
let listening = new Promise(resolve => {
  server.listen(0, '127.0.0.1', () => { baseUrl = 'http://127.0.0.1:' + server.address().port; resolve(); });
});

after(async () => {
  try { server.closeAllConnections(); } catch {}
  await new Promise(r => server.close(r));
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

function runCli(args, extraEnv = {}) {
  return new Promise(async (resolve, reject) => {
    await listening;
    const child = cp.spawn(process.execPath, [LSMCTL, ...args], {
      cwd: tmpRoot,
      env: { ...process.env, LSM_API: baseUrl + '/', LSM_TOKEN: 'tok-e2e-123', LSM_OPS_PIN: 'pin-9876', ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 15000);
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

test('lsmctl help / 无参数 / --help 输出全部 9 命令用法且不请求网络', async () => {
  routeHandler = () => { throw new Error('should not call API'); };
  requests.length = 0;
  for (const args of [[], ['help'], ['--help']]) {
    const r = await runCli(args);
    assert.equal(r.code, 0, r.stderr);
    for (const name of ['status', 'services', 'search', 'start', 'stop', 'profiles', 'federation', 'snapshot', 'completions']) {
      assert.ok(r.stdout.includes(name), `help 输出应包含命令 ${name}`);
    }
    assert.ok(r.stdout.includes('LSM_OPS_PIN'));
  }
  assert.equal(requests.length, 0);
});

test('lsmctl status：格式化输出与 Bearer 鉴权头，以及 LSM_API_URL / LSM_API_TOKEN 回退变量', async () => {
  routeHandler = (m, u) => {
    assert.equal(u.pathname, '/api/v1/status');
    return { json: { version: '15.0.2', platform: 'win32', counts: { running: 2, services: 5 } } };
  };
  requests.length = 0;
  const r1 = await runCli(['status']);
  assert.equal(r1.code, 0);
  assert.equal(r1.stdout.trim(), 'v15.0.2 · win32 · 运行 2/5');
  assert.equal(requests[0].auth, 'Bearer tok-e2e-123');

  requests.length = 0;
  const r2 = await runCli(['status'], { LSM_API: '', LSM_API_URL: baseUrl, LSM_TOKEN: '', LSM_API_TOKEN: 'tok-fallback' });
  assert.equal(r2.code, 0);
  assert.equal(requests[0].auth, 'Bearer tok-fallback', '主变量为空时回退到 LSM_API_URL 与 LSM_API_TOKEN');
});

test('lsmctl services：运行/停止圆点、短 id、health 后缀与空列表提示', async () => {
  routeHandler = () => ({ json: { services: [
    { id: 'abcdef123456', name: 'svc-a', type: 'node', running: true, health: 'ready' },
    { id: '1234567890ab', name: 'svc-b', type: 'python', running: false, health: '' },
  ] } });
  const r = await runCli(['services']);
  assert.equal(r.code, 0);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('● abcdef12  svc-a  node  ready'), lines[0]);
  assert.ok(lines[1].startsWith('○ 12345678  svc-b  python'), lines[1]);
  assert.ok(!lines[1].includes('  \n'));

  routeHandler = () => ({ json: { services: [] } });
  assert.equal((await runCli(['services'])).stdout.trim(), '(无服务)');
});

test('lsmctl search：多词拼接编码、hits/results 兼容、空白折叠与 120 字截断及错误分支', async () => {
  let seenQ = '';
  routeHandler = (m, u) => {
    seenQ = u.searchParams.get('q');
    return { json: { results: [
      { service: 'svc-x', snip: 'line1\n  line2\tend' },
      { serviceId: 'svc-y', snippet: 'z'.repeat(150) },
    ] } };
  };
  const r = await runCli(['search', '  错误码', '超时  ']);
  assert.equal(r.code, 0);
  assert.equal(seenQ, '错误码 超时');
  const lines = r.stdout.trim().split('\n');
  assert.ok(lines[0].startsWith('svc-x  line1 line2 end'), lines[0]);
  const snipPart = lines[1].replace(/^svc-y\s+/, '');
  assert.equal(snipPart.length, 120, '摘要截断为 120 字符');

  // hits 优先于 results 与 text/sample 回退字段分支
  routeHandler = () => ({ json: { hits: [{ serviceId: 'h1', text: 'from-text' }], results: [{ service: 'r1', snip: 'from-results' }] } });
  assert.equal((await runCli(['search', 'k'])).stdout.trim(), 'h1  from-text');
  routeHandler = () => ({ json: { hits: [{ service: 'h2', sample: 'from-sample' }] } });
  assert.equal((await runCli(['search', 'k'])).stdout.trim(), 'h2  from-sample');

  routeHandler = () => ({ json: {} });
  assert.equal((await runCli(['search', 'abc'])).stdout.trim(), '(无命中)');

  const noArg = await runCli(['search', '  ']);
  assert.equal(noArg.code, 1);
  assert.ok(noArg.stderr.includes('用法：lsmctl search <q>'));
});

test('lsmctl start/stop：按名称或 id 查找、POST confirm 与 PIN 透传、ops disabled 提示与失败分支', async () => {
  const opsBodies = [];
  routeHandler = (m, u, body) => {
    if (u.pathname === '/api/v1/services') return { json: { services: [{ id: 'svc-id-001', name: 'api-server' }] } };
    if (u.pathname === '/api/v1/ops') {
      opsBodies.push(body);
      if (body.serviceId === 'svc-id-001' && body.op === 'start') return { json: { ok: true } };
      return { status: 403, json: { error: 'ops disabled on node' } };
    }
    return { status: 404, json: { error: 'nf' } };
  };
  const rStart = await runCli(['start', 'api-server']);
  assert.equal(rStart.code, 0, rStart.stderr);
  assert.equal(rStart.stdout.trim(), '✓ start api-server');
  assert.deepEqual(opsBodies[0], { op: 'start', serviceId: 'svc-id-001', confirm: true, pin: 'pin-9876' });

  const rStop = await runCli(['stop', 'svc-id-001']);
  assert.equal(rStop.code, 1);
  assert.ok(rStop.stderr.includes('403 ops disabled on node'));
  assert.ok(rStop.stderr.includes('允许操控'), 'ops disabled 时给出开启操控引导提示');
  assert.equal(opsBodies[1].op, 'stop');

  const notFound = await runCli(['start', 'ghost-svc']);
  assert.equal(notFound.code, 1);
  assert.ok(notFound.stderr.includes('未找到服务：ghost-svc'));

  const noKey = await runCli(['start']);
  assert.equal(noKey.code, 1);
  assert.ok(noKey.stderr.includes('用法：lsmctl start'));

  // 非 ops disabled 错误不加引导后缀
  routeHandler = (m, u) => {
    if (u.pathname === '/api/v1/services') return { json: { services: [{ id: 's1', name: 's1' }] } };
    return { status: 409, json: { error: 'conflict state' } };
  };
  const rOther = await runCli(['stop', 's1'], { LSM_OPS_PIN: '' });
  assert.equal(rOther.code, 1);
  assert.ok(!rOther.stderr.includes('允许操控'));
});

test('lsmctl profiles：列表、apply 应用统计与参数/接口错误', async () => {
  routeHandler = (m, u, body) => {
    if (u.pathname === '/api/v1/profiles') return { json: { profiles: [{ id: 'pf1', name: 'Prod', placement: ['a', 'b'] }] } };
    if (u.pathname === '/api/v1/profiles/apply') {
      if (body.id === 'pf1') return { json: { started: ['a'], stopped: ['x', 'y'] } };
      return { status: 400, json: { error: 'bad profile' } };
    }
    return { status: 404 };
  };
  assert.equal((await runCli(['profiles'])).stdout.trim(), 'pf1  Prod  (2 服务)');
  const ap = await runCli(['profiles', 'apply', 'pf1']);
  assert.equal(ap.code, 0);
  assert.equal(ap.stdout.trim(), '✓ 已应用：+1 启动 / -2 停止');

  const bad = await runCli(['profiles', 'apply', 'bad']);
  assert.equal(bad.code, 1);
  assert.ok(bad.stderr.includes('400 bad profile'));

  const missing = await runCli(['profiles', 'apply']);
  assert.equal(missing.code, 1);
  assert.ok(missing.stderr.includes('用法：lsmctl profiles apply'));

  routeHandler = () => ({ json: { profiles: [] } });
  assert.equal((await runCli(['profiles'])).stdout.trim(), '(无方案)');
});

test('lsmctl federation：节点图标/manual/trust、租约 ISO 时间与空态', async () => {
  routeHandler = () => ({ json: {
    peers: [
      { name: 'p-disc', host: '10.0.0.2', discovered: true, manual: false, trust: 'psk' },
      { name: 'p-man', host: '10.0.0.3', discovered: false, manual: true },
    ],
    leases: [{ serviceId: 's-1', holder: 'node-A', expiresAt: 1767225600000 }],
  } });
  const r = await runCli(['federation']);
  assert.equal(r.code, 0);
  const lines = r.stdout.trim().split('\n');
  assert.ok(lines[0].startsWith('📡 p-disc  10.0.0.2  psk'), lines[0]);
  assert.ok(lines[1].startsWith('🔗 p-man  10.0.0.3  manual'), lines[1]);
  assert.ok(lines[2].startsWith('lease s-1 → node-A (exp ') && lines[2].endsWith('Z)'), lines[2]);

  routeHandler = () => ({ json: {} });
  assert.equal((await runCli(['federation'])).stdout.trim(), '(联邦未启用或无节点)');
});

test('lsmctl snapshot：真实写出非空自包含 HTML 快照与缺参拒绝', async () => {
  routeHandler = () => ({ json: {
    ts: 1767225600000,
    services: [{ id: 's1', name: 'snap-svc', type: 'node', note: 'hello' }],
    running: { s1: { pid: 10 } }, health: { s1: 'ready' },
  } });
  const outFile = path.join(tmpRoot, 'snap-out.html');
  const r = await runCli(['snapshot', outFile]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes('✓ 快照 → ' + outFile));
  const html = fs.readFileSync(outFile, 'utf8');
  assert.ok(html.startsWith('<!DOCTYPE html>') && html.includes('snap-svc'));

  const missing = await runCli(['snapshot']);
  assert.equal(missing.code, 1);
  assert.ok(missing.stderr.includes('用法：lsmctl snapshot'));
});

test('lsmctl completions：bash/zsh 补全脚本均含 9 命令', async () => {
  const b = await runCli(['completions']);
  assert.equal(b.code, 0);
  assert.ok(b.stdout.includes('_lsmctl_completions') && b.stdout.includes('federation') && b.stdout.includes('completions'));
  const z = await runCli(['completions', 'zsh']);
  assert.equal(z.code, 0);
  assert.ok(z.stdout.includes('#compdef lsmctl') && z.stdout.includes('_values'));
});

test('lsmctl 错误处理：未知命令、非 JSON 响应、HTTP 500 错误透传与无 token 头', async () => {
  const unk = await runCli(['bogus-cmd']);
  assert.equal(unk.code, 1);
  assert.ok(unk.stderr.includes('未知命令：bogus-cmd'));

  routeHandler = () => ({ status: 200, raw: '<html>not json</html>' });
  const badJ = await runCli(['status']);
  assert.equal(badJ.code, 1);
  assert.ok(badJ.stderr.includes('非 JSON 响应'));

  routeHandler = () => ({ status: 500, json: { error: 'boom-db' } });
  const e500 = await runCli(['status']);
  assert.equal(e500.code, 1);
  assert.ok(e500.stderr.includes('500 boom-db'));

  requests.length = 0;
  routeHandler = () => ({ json: { version: '1', platform: 'linux', counts: { running: 0, services: 0 } } });
  await runCli(['status'], { LSM_TOKEN: '', LSM_API_TOKEN: '' });
  assert.equal(requests[0].auth, null, '未配置 token 时不携带 Authorization 头');
});
