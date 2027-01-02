/** N157 CI 与供应链完整性回归测试：更新包 SHA-256 强校验、CI audit-deps 阻断、发布 workflow 路径迁移、覆盖率口径排除、workflow 结构自检 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createUpdateService } = require('../../scripts/update-service.js');
const { Response } = globalThis;

const ROOT = path.join(__dirname, '..', '..');
const sha256Hex = buf => crypto.createHash('sha256').update(buf).digest('hex');

function mkUpdate(fetchImpl) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-n157-upd-'));
  const dlDir = path.join(tmp, 'dl');
  fs.mkdirSync(dlDir, { recursive: true });
  const pkgPath = path.join(tmp, 'package.json');
  fs.writeFileSync(pkgPath, JSON.stringify({ build: { publish: [{ provider: 'github', owner: 'o', repo: 'r' }] } }));
  const audits = [];
  const calls = [];
  const svc = createUpdateService({
    getDb: () => ({ settings: { update: { ghToken: 'TOK' } } }),
    t: k => k, app: { getVersion: () => '1.0.0' }, autoUpdater: null,
    auditLog: (...a) => audits.push(a),
    resolveEnvValue: v => v,
    packageJsonPath: pkgPath,
    downloadsDir: () => dlDir,
    fetchFn: async (url, opts) => { calls.push({ url: String(url), opts }); return fetchImpl(String(url), opts); },
  });
  return { svc, tmp, dlDir, audits, calls, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
}

test('N157 更新包 SHA256 完整性：清单匹配才落盘并标记 sha256Verified', async () => {
  const zipBody = Buffer.from('PK-ZIP-PAYLOAD-BODY-0123456789');
  const goodHash = sha256Hex(zipBody);
  const h = mkUpdate(async url => {
    if (url.includes('/releases/latest')) {
      return new Response(JSON.stringify({ assets: [
        { name: 'OpsDeck-2.0.0-win.zip', url: 'https://gh/assets/zip', size: zipBody.length },
        { name: 'SHA256SUMS', url: 'https://gh/assets/sums' },
      ] }), { status: 200 });
    }
    if (url === 'https://gh/assets/zip') return new Response(zipBody, { status: 200 });
    if (url === 'https://gh/assets/sums') return new Response(`${goodHash}  OpsDeck-2.0.0-win.zip\n`, { status: 200 });
    return new Response('nf', { status: 404 });
  });
  try {
    const r = await h.svc.updateGhDownload();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.sha256Verified, true, '完成 SHA256 校验后须显式返回 sha256Verified=true');
    assert.equal(fs.readFileSync(r.path).compare(zipBody), 0);
  } finally { h.cleanup(); }
});

test('N157 更新包 SHA256 完整性：哈希不匹配拒绝落盘且无 zip/.part 残留', async () => {
  const zipBody = Buffer.from('REAL-ZIP-CONTENT');
  const badHash = sha256Hex(Buffer.from('TAMPERED-OTHER'));
  const h = mkUpdate(async url => {
    if (url.includes('/releases/latest')) {
      return new Response(JSON.stringify({ assets: [
        { name: 'OpsDeck-2.0.0-win.zip', url: 'https://gh/assets/zip' },
        { name: 'SHA256SUMS', url: 'https://gh/assets/sums' },
      ] }), { status: 200 });
    }
    if (url === 'https://gh/assets/zip') return new Response(zipBody, { status: 200 });
    if (url === 'https://gh/assets/sums') return new Response(`${badHash}  OpsDeck-2.0.0-win.zip\n`, { status: 200 });
    return new Response('nf', { status: 404 });
  });
  try {
    const r = await h.svc.updateGhDownload();
    assert.equal(r.ok, false, '哈希不匹配必须拒绝返回 ok:false（旧无校验代码会错误返回 ok:true）');
    assert.match(String(r.error), /sha256|哈希/i);
    assert.deepEqual(fs.readdirSync(h.dlDir), [], '拒绝后下载目录不得残留 zip 或 .part 文件');
    assert.ok(h.audits.some(a => a[0] === 'update.downloadRejected'), '应记录拒绝审计事件');
  } finally { h.cleanup(); }
});

test('N157 更新包 SHA256 完整性：缺清单默认拒绝，显式兼容开关可放行', async () => {
  const zipBody = Buffer.from('ZIP-WITHOUT-SUMS');
  const h = mkUpdate(async url => {
    if (url.includes('/releases/latest')) return new Response(JSON.stringify({ assets: [{ name: 'OpsDeck-win.zip', url: 'https://gh/z' }] }), { status: 200 });
    if (url === 'https://gh/z') return new Response(zipBody, { status: 200 });
    return new Response('nf', { status: 404 });
  });
  try {
    const rDefault = await h.svc.updateGhDownload();
    assert.equal(rDefault.ok, false, '默认不得静默放行无哈希清单的更新包（安全默认）');
    assert.match(String(rDefault.error), /SHA256|清单|checksum/i);
    assert.deepEqual(fs.readdirSync(h.dlDir), []);
    const rAllow = await h.svc.updateGhDownload({ allowMissingChecksum: true });
    assert.equal(rAllow.ok, true, '显式 allowMissingChecksum 兼容开关下允许下载');
  } finally { h.cleanup(); }
});

test('N157 清单资产跨源 302 跟随：跨 origin 剥离 PAT 且校验通过', async () => {
  const zipBody = Buffer.from('ZIP-REDIRECT-TEST');
  const goodHash = sha256Hex(zipBody);
  const h = mkUpdate(async url => {
    if (url.includes('/releases/latest')) return new Response(JSON.stringify({ assets: [
      { name: 'a-win.zip', url: 'https://gh/z' },
      { name: 'SHA256SUMS', url: 'https://gh/sums' },
    ] }), { status: 200 });
    if (url === 'https://gh/z') return new Response(zipBody, { status: 200 });
    if (url === 'https://gh/sums') return new Response('', { status: 302, headers: { location: 'https://objects.example-cdn.test/sums-file' } });
    if (url === 'https://objects.example-cdn.test/sums-file') return new Response(`${goodHash} *a-win.zip\n`, { status: 200 });
    return new Response('nf', { status: 404 });
  });
  try {
    const r = await h.svc.updateGhDownload();
    assert.equal(r.ok, true, JSON.stringify(r));
    const cdnCall = h.calls.find(c => c.url.startsWith('https://objects.example-cdn.test/'));
    assert.ok(cdnCall, '应跟随 302 请求 CDN 清单 URL');
    assert.equal(cdnCall.opts.headers.Authorization, undefined, '跨源跳转不得携带 PAT Authorization 头');
  } finally { h.cleanup(); }
});

test('N157 CI 门禁：audit-deps 不再以 continue-on-error 放宽、发布流水线迁移 release.yml 且覆盖率排除测试文件', () => {
  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const secIdx = ci.indexOf('scripts/audit-deps.js');
  assert.ok(secIdx > 0);
  const block = ci.slice(Math.max(0, secIdx - 260), secIdx + 120);
  assert.ok(!block.includes('continue-on-error: true'), '依赖安全 audit-deps 必须作为阻断门禁，不得 continue-on-error: true');

  if (fs.existsSync(path.join(ROOT, 'docs'))) {   /* 主仓（含内部 docs）严格验证发布流水线迁移完成；纯测试 CI 仓不部署发布流水线，下方同样强校验无旧坏路径 */
    assert.equal(fs.existsSync(path.join(ROOT, '.github', 'workflows', 'release.yml')), true, '发布流水线迁移到干净新路径 .github/workflows/release.yml 以消除坏注册缓存');
  }
  assert.equal(fs.existsSync(path.join(ROOT, '.github', 'workflows', 'build.yml')), false, '任何分支与 CI 镜像均不含旧坏注册路径 build.yml');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.scripts['test:coverage'].includes('--test-coverage-exclude'), 'test:coverage 须排除非被测目标（测试文件自身与 smoke-suite）以获得真实业务覆盖率');
});

test('N157 workflow 静态自检：YAML 缩进无 tab、job 定义完整且 needs 引用闭环', () => {
  const wfDir = path.join(ROOT, '.github', 'workflows');
  const files = fs.readdirSync(wfDir).filter(f => f.endsWith('.yml') || f.endsWith('.yaml'));
  assert.ok(files.length >= 2);
  for (const f of files) {
    const raw = fs.readFileSync(path.join(wfDir, f), 'utf8');
    assert.ok(!raw.charCodeAt(0) || raw.charCodeAt(0) !== 0xFEFF, `${f} 不得含 UTF-8 BOM`);
    const lines = raw.replace(/\r\n/g, '\n').split('\n');
    lines.forEach((ln, i) => {
      assert.ok(!/^\t/.test(ln), `${f}:${i + 1} 不得使用 tab 缩进`);
      assert.ok(!/^\s*[A-Za-z-]+:\s*\{.*\$\{\{/.test(ln), `${f}:${i + 1} flow mapping 内嵌未加引号 \${{ 会导致 GitHub YAML 解析失败（须展开为块状键值），已复现根因`);
    });
    const jStart = lines.findIndex(l => /^jobs:\s*$/.test(l));
    assert.ok(jStart >= 0, `${f} 缺少顶格 jobs:`);
    const ids = [];
    const blocks = [];
    for (let i = jStart + 1; i < lines.length; i++) {
      const ln = lines[i];
      if (/^\S/.test(ln) && ln.trim()) break;
      const m = ln.match(/^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/);
      if (m) { ids.push(m[1]); blocks.push({ id: m[1], lines: [] }); continue; }
      if (blocks.length) blocks[blocks.length - 1].lines.push(ln);
    }
    assert.ok(ids.length > 0, `${f} jobs 非空`);
    assert.equal(new Set(ids).size, ids.length, `${f} job id 不得重复`);
    for (const b of blocks) {
      const body = b.lines.join('\n');
      assert.ok(/^\s{4,}(runs-on|uses):/m.test(body), `${f} job ${b.id} 缺少 runs-on 或 uses`);
      const nm = body.match(/^\s{4,}needs:\s*\[([^\]]*)\]/m);
      const nmScalar = body.match(/^\s{4,}needs:\s*([A-Za-z0-9_-]+)\s*$/m);
      const refs = nm ? nm[1].split(',').map(s => s.trim()).filter(Boolean) : (nmScalar ? [nmScalar[1]] : []);
      for (const r of refs) assert.ok(ids.includes(r), `${f} job ${b.id} needs 引用了不存在的 job: ${r}`);
    }
  }
});
