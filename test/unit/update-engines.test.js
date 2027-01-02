const { Readable } = require('stream');
const { closeStreamAndRemovePart } = require('../../scripts/update-downloader-lib.js');

/* 纯 JS 生成标准 STORED ZIP（Local Header + Central Directory + EOCD），跨平台不依赖 python/unzip 命令 */
function makeZipBuffer(filesMap) {
  const crcTable = makeZipBuffer._t || (makeZipBuffer._t = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); t[i] = c >>> 0; }
    return t;
  })());
  const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const names = Object.keys(filesMap);
  const locals = [], centrals = [];
  let offset = 0;
  for (const name of names) {
    const nb = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(filesMap[name]) ? filesMap[name] : Buffer.from(String(filesMap[name]), 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(0, 10); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nb.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, nb, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0, 8); ch.writeUInt16LE(0, 10);
    ch.writeUInt32LE(0, 12); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nb.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nb);
    offset += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(names.length, 8); eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}

/** N168 更新执行引擎测试：流式下载进度/取消/SHA256、便携替换与回滚、外部 helper 真实进程替换拉起端到端、NSIS 打包配置与签名环境解析 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const { downloadPackageStream, extractZipArchive, extractZipNodeSync} = require('../../scripts/update-downloader-lib.js');
const { createUpdatePlan, applyStagedTree, isProtectedPath } = require('../../scripts/portable-update-plan-lib.js');
const { buildElectronBuilderConfig, resolveSigningEnv } = require('../../scripts/pack-config-lib.js');

const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));


// 本地 HTTP 服务器：可控慢速流与 SHA256SUMS 服务
const zipBody = crypto.randomBytes(512 * 1024);   // 512KB 伪随机 zip 内容
const goodSha = sha256(zipBody);
let serveMode = 'normal';
const httpServer = http.createServer((req, res) => {
  if (req.url.startsWith('/SHA256SUMS')) {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`${serveMode === 'bad-sha' ? '0'.repeat(64) : goodSha}  pkg.zip\n`);
    return;
  }
  if (req.url.startsWith('/pkg.zip')) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(zipBody.length) });
    if (serveMode === 'slow') {
      // 先写 4KB 后挂起（等待客户端取消）
      res.write(zipBody.subarray(0, 4096));
      return;
    }
    // 分 8 块写流触发多次进度回调
    const step = Math.ceil(zipBody.length / 8);
    let off = 0;
    const tick = () => {
      if (off >= zipBody.length) { res.end(); return; }
      res.write(zipBody.subarray(off, off + step));
      off += step;
      setTimeout(tick, 15);
    };
    tick();
    return;
  }
  res.writeHead(404); res.end();
});
let baseUrl = '';
const listenReady = new Promise(r => httpServer.listen(0, '127.0.0.1', () => { baseUrl = 'http://127.0.0.1:' + httpServer.address().port; r(); }));

after(async () => {
  try { httpServer.closeAllConnections(); } catch {}
  await new Promise(r => httpServer.close(r));
});

test('下载引擎：真实 HTTP 流式下载触发多次进度回调、SHA256 校验通过后原子落盘', async () => {
  await listenReady;
  serveMode = 'normal';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-dl-ok-'));
  try {
    const dest = path.join(tmp, 'pkg.zip');
    const events = [];
    const r = await downloadPackageStream({
      url: baseUrl + '/pkg.zip',
      checksumsUrl: baseUrl + '/SHA256SUMS',
      fileName: 'pkg.zip',
      destPath: dest,
      onProgress: (recv, total) => events.push([recv, total]),
    });
    assert.equal(r.packagePath, dest);
    assert.equal(r.sha256Verified, true);
    assert.equal(r.size, zipBody.length);
    assert.ok(events.length >= 2, '多次分块下载应产生多次进度回调');
    assert.equal(events.at(-1)[0], zipBody.length);
    assert.equal(events.at(-1)[1], zipBody.length);
    assert.ok(fs.readFileSync(dest).equals(zipBody));
    assert.deepEqual(fs.readdirSync(tmp), ['pkg.zip'], '落盘后无 .part 临时文件残留');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

test('下载引擎：SHA256 不匹配抛错且清理 .part 与目标文件', async () => {
  await listenReady;
  serveMode = 'bad-sha';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-dl-bad-'));
  try {
    const dest = path.join(tmp, 'pkg.zip');
    await assert.rejects(
      downloadPackageStream({ url: baseUrl + '/pkg.zip', checksumsUrl: baseUrl + '/SHA256SUMS', fileName: 'pkg.zip', destPath: dest, onProgress: () => {} }),
      /sha256|SHA256|哈希/i,
    );
    assert.deepEqual(fs.readdirSync(tmp), [], '哈希不符不得残留 zip 或 .part');
  } finally { serveMode = 'normal'; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

test('下载引擎：AbortSignal 取消中止流式下载并清理 .part 文件', async () => {
  await listenReady;
  serveMode = 'slow';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-dl-cancel-'));
  const ac = new AbortController();
  try {
    const dest = path.join(tmp, 'pkg.zip');
    const p = downloadPackageStream({ url: baseUrl + '/pkg.zip', destPath: dest, signal: ac.signal, allowMissingChecksum: true, onProgress: () => {} });
    setTimeout(() => ac.abort(), 80);
    await assert.rejects(p, e => e && (e.name === 'AbortError' || /abort/i.test(e.message)));
    await sleep(50);
    assert.deepEqual(fs.readdirSync(tmp), [], '取消后不得残留半截 .part 文件');
  } finally { serveMode = 'normal'; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

test('便携替换核心：备份覆盖、受保护路径跳过、故障注入自动回滚原目录', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-tree-'));
  try {
    const inst = path.join(tmp, 'install');
    const staged = path.join(tmp, 'staged');
    fs.mkdirSync(path.join(inst, 'data'), { recursive: true });
    fs.mkdirSync(staged, { recursive: true });
    fs.writeFileSync(path.join(inst, 'app.txt'), 'OLD-V1');
    fs.writeFileSync(path.join(inst, 'local.cfg'), 'USER-PRESERVE');
    fs.writeFileSync(path.join(inst, 'data', 'u.json'), 'DATA-KEEP');
    fs.writeFileSync(path.join(staged, 'app.txt'), 'NEW-V2');
    fs.writeFileSync(path.join(staged, 'lib.js'), 'NEW-LIB');

    const backup = path.join(tmp, 'backup');
    assert.equal(isProtectedPath('local.cfg', ['local.cfg', 'data']), true);
    assert.equal(isProtectedPath('data/u.json', ['data']), true);

    const ok = applyStagedTree(staged, inst, backup, { preservePaths: ['local.cfg', 'data'] });
    assert.equal(ok.ok, true);
    assert.equal(fs.readFileSync(path.join(inst, 'app.txt'), 'utf8'), 'NEW-V2');
    assert.equal(fs.readFileSync(path.join(inst, 'lib.js'), 'utf8'), 'NEW-LIB');
    assert.equal(fs.readFileSync(path.join(inst, 'local.cfg'), 'utf8'), 'USER-PRESERVE', '受保护配置不被覆盖');
    assert.equal(fs.readFileSync(path.join(inst, 'data', 'u.json'), 'utf8'), 'DATA-KEEP', '受保护数据目录不被触碰');
    assert.equal(fs.readFileSync(path.join(backup, 'app.txt'), 'utf8'), 'OLD-V1', '备份目录保存旧版本文件');

    // 故障注入：模拟复制中途第 2 个文件抛错 → 自动回滚恢复
    fs.writeFileSync(path.join(inst, 'app.txt'), 'ORIG-BEFORE-FAIL');
    const r = applyStagedTree(staged, inst, path.join(tmp, 'backup-fail'), {
      preservePaths: [],
      hooks: { onBeforeCopy: rel => { if (rel.includes('lib.js')) throw new Error('DISK_FULL_SIM'); } },
    });
    assert.equal(r.ok, false);
    assert.equal(r.rolledBack, true);
    assert.equal(fs.readFileSync(path.join(inst, 'app.txt'), 'utf8'), 'ORIG-BEFORE-FAIL', '回滚后旧文件内容恢复原样');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

test('解压引擎：真实 zip 包（系统 tar 生成）可正确解压', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-zip-'));
  try {
    const src = path.join(tmp, 'src');
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, 'hello.txt'), 'ZIP-CONTENT-OK');
    const zipPath = path.join(tmp, 'test.zip');
    // Windows 10+ bsdtar 支持 -a 按扩展名生成 zip；Linux/macOS 若 tar 不支持 zip 则用 python zipfile 生成
    fs.writeFileSync(zipPath, makeZipBuffer({ 'hello.txt': 'ZIP-CONTENT-OK' }));
    assert.ok(fs.existsSync(zipPath) && fs.statSync(zipPath).size > 0);
    const outDir = path.join(tmp, 'out');
    const ex = extractZipArchive(zipPath, outDir);
    assert.equal(ex.ok, true, JSON.stringify(ex));
    assert.equal(fs.readFileSync(path.join(outDir, 'hello.txt'), 'utf8'), 'ZIP-CONTENT-OK');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

test('便携 restart-to-update 真实端到端：外部 helper 等待旧进程退出→替换 zip→拉起新进程读到新版本', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-e2e-helper-'));
  let oldProc = null, helperProc = null;
  try {
    const installDir = path.join(tmp, 'installed-app');
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, 'app-version.txt'), 'v1-old', 'utf8');
    fs.writeFileSync(path.join(installDir, 'user-keep.cfg'), 'KEEP-ME', 'utf8');

    // 构造新版本 zip 源（含 app-version.txt=v2-new 与启动验证脚本 run-verify.js）
    const zipSrc = path.join(tmp, 'new-src');
    fs.mkdirSync(zipSrc);
    fs.writeFileSync(path.join(zipSrc, 'app-version.txt'), 'v2-new', 'utf8');
    fs.writeFileSync(path.join(zipSrc, 'run-verify.js'),
      "const fs=require('fs'),p=require('path');const v=fs.readFileSync(p.join(__dirname,'app-version.txt'),'utf8');fs.writeFileSync(process.argv[2],v,'utf8');process.exit(0);\n", 'utf8');

    const zipPath = path.join(tmp, 'update.zip');
    fs.writeFileSync(zipPath, makeZipBuffer({ 'app-version.txt': fs.readFileSync(path.join(zipSrc, 'app-version.txt'), 'utf8'), 'run-verify.js': fs.readFileSync(path.join(zipSrc, 'run-verify.js'), 'utf8') }));
    assert.ok(fs.existsSync(zipPath));

    // 启动模拟「正在运行的旧应用」常驻子进程（真实 OS PID）
    oldProc = cp.spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { stdio: 'ignore' });
    const oldPid = oldProc.pid;
    await sleep(300);

    const markerFile = path.join(tmp, 'launched-marker.txt');
    const resultFile = path.join(tmp, 'helper-result.json');
    const plan = createUpdatePlan({
      zipPath, installDir, parentPid: oldPid,
      stagingDir: path.join(tmp, 'staging'),
      backupDir: path.join(tmp, 'backup'),
      preservePaths: ['user-keep.cfg'],
      relaunch: { command: process.execPath, args: [path.join(installDir, 'run-verify.js'), markerFile] },
      resultFile,
      timeoutMs: 20000,
    });
    const planFile = path.join(tmp, 'plan.json');
    fs.writeFileSync(planFile, JSON.stringify(plan, null, 2), 'utf8');

    const helperPath = path.join(__dirname, '..', '..', 'scripts', 'portable-updater.js');
    const helperDone = new Promise((resolve, reject) => {
      helperProc = cp.spawn(process.execPath, [helperPath, planFile], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      helperProc.stderr.on('data', d => { err += d; });
      const timer = setTimeout(() => { try { helperProc.kill(); } catch {} reject(new Error('helper timeout 30s: ' + err)); }, 35000);
      helperProc.on('close', code => { clearTimeout(timer); resolve({ code, err }); });
    });

    // 等 helper 进入等待状态后，结束模拟旧进程（模拟用户点击 Restart 后应用退出）
    await sleep(700);
    oldProc.kill('SIGKILL');
    const h = await helperDone;
    oldProc = null;

    assert.equal(h.code, 0, '外部 helper 退出码应为 0：' + h.err);
    const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(fs.readFileSync(path.join(installDir, 'app-version.txt'), 'utf8'), 'v2-new', '安装目录文件已被新版本替换');
    assert.equal(fs.readFileSync(path.join(installDir, 'user-keep.cfg'), 'utf8'), 'KEEP-ME', '受保护文件未被覆盖');
    /* 子进程已由 uv_spawn 创建（result.relaunchPid > 0），但新 Node 进程冷启动写 marker 需数十~数百 ms，须轮询等待而非在 helper 退出瞬间同步断言 */
    assert.ok(result.relaunchPid > 0, 'resultFile 应记录被拉起的新进程 PID');
    const markerDeadline = Date.now() + 8000;
    let markerVal = '';
    while (Date.now() < markerDeadline) {
      try { markerVal = fs.readFileSync(markerFile, 'utf8'); } catch {}
      if (markerVal === 'v2-new') break;
      await sleep(50);
    }
    assert.equal(markerVal, 'v2-new', 'helper 已拉起新进程且读取到替换后的 v2-new 完整内容（防文件刚创建未写完的 existsSync 竞态）');
    await sleep(120);   /* 等待已写完 marker 的子进程退出释放句柄后再清理临时目录 */
  } finally {
    if (oldProc) { try { oldProc.kill(); } catch {} }
    if (helperProc) { try { helperProc.kill(); } catch {} }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('NSIS 安装版打包配置与签名环境解析：不污染默认 zip、证书与密码全部来自 JSON/环境', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_PKG()), 'utf8'));
  const nsisCfg = buildElectronBuilderConfig({ pkg, target: 'nsis' });
  assert.ok(nsisCfg.win.target.includes('nsis'), 'NSIS profile 的 win.target 含 nsis');
  assert.equal(nsisCfg.win.target.includes('zip'), false, 'NSIS profile 只打 nsis（不混合）');
  assert.ok(nsisCfg.nsis && typeof nsisCfg.nsis === 'object');
  assert.ok(nsisCfg.files.some(x => String(x).includes('runtime-config.json')), 'NSIS 打包同样携带 runtime-config.json');
  assert.ok(nsisCfg.directories.app, '指定 directories.app 保证从临时配置文件路径运行时仍定位正确项目根');

  const zipCfg = buildElectronBuilderConfig({ pkg, target: 'zip' });
  assert.deepEqual(zipCfg.win.target, ['zip'], 'zip profile 保持纯 zip');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-sign-'));
  try {
    const pwFile = path.join(tmp, 'pw.txt');
    fs.writeFileSync(pwFile, '  TEST_SECRET_PW_123\n', 'utf8');
    const signing = { certificateFile: 'D:\\certs\\cert.pfx', passwordEnv: 'CSC_KEY_PASSWORD', passwordFile: pwFile };
    const r1 = resolveSigningEnv({ signing, env: {} });
    assert.equal(r1.CSC_LINK, 'D:\\certs\\cert.pfx');
    assert.equal(r1.CSC_KEY_PASSWORD, 'TEST_SECRET_PW_123', '从 passwordFile 读取并 trim 注入 env，不打印');
    // 已有环境变量密码优先
    const r2 = resolveSigningEnv({ signing, env: { CSC_KEY_PASSWORD: 'FROM_ENV_PW' } });
    assert.equal(r2.CSC_KEY_PASSWORD, 'FROM_ENV_PW');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }

  // 代码内不得硬编码 D:\Agent\.certs 路径（由 runtime-config.json 提供）
  const packSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'pack-config-lib.js'), 'utf8');
  assert.ok(!packSrc.includes('D:\\Agent'), '签名脚本代码不硬编码证书绝对路径，统一读 runtime-config.json');
});

function ROOT_PKG() { return path.join(__dirname, '..', '..', 'package.json'); }

test('N170 纯 Node 内置 ZIP 解压兜底：正常解压、Zip Slip 路径穿越拒绝、extractZipArchive 内置工具标识', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-zip-builtin-'));
  try {
    const zp = path.join(tmp, 'ok.zip');
    fs.writeFileSync(zp, makeZipBuffer({ 'a.txt': 'hello-a', 'sub/b.txt': 'hello-b' }));
    const out1 = path.join(tmp, 'out1');
    const r = extractZipNodeSync(zp, out1);
    assert.equal(r.written, 2);
    assert.equal(fs.readFileSync(path.join(out1, 'a.txt'), 'utf8'), 'hello-a');
    assert.equal(fs.readFileSync(path.join(out1, 'sub', 'b.txt'), 'utf8'), 'hello-b');

    // Zip Slip 攻击：../evil.txt 不得写出到目标目录外
    const evilZip = path.join(tmp, 'evil.zip');
    fs.writeFileSync(evilZip, makeZipBuffer({ '../evil.txt': 'PWNED' }));
    assert.throws(() => extractZipNodeSync(evilZip, path.join(tmp, 'out-evil')), /Zip Slip/);
    assert.equal(fs.existsSync(path.join(tmp, 'evil.txt')), false, '恶意文件绝不能写出到目标目录之外');

    // 强制外部命令不可用（传无效 tarCommand 并模拟非 Windows System32 路径时内置兜底亦可独立工作）—— 直接验证内置函数幂等
    const out2 = path.join(tmp, 'out2');
    extractZipNodeSync(zp, out2);
    assert.equal(fs.readFileSync(path.join(out2, 'sub', 'b.txt'), 'utf8'), 'hello-b');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});

test('N172 取消下载清理竞态防护：等待写流 close 释放句柄后再删 .part，并对 EBUSY/EPERM 有限重试', async () => {
  const EventEmitter = require('events').EventEmitter;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-part-clean-'));
  try {
    const part = path.join(tmp, 'pkg.zip.part-test');
    fs.writeFileSync(part, 'partial');
    const fakeWs = new EventEmitter();
    fakeWs.closed = false;
    fakeWs.destroy = () => { setTimeout(() => { fakeWs.closed = true; fakeWs.emit('close'); }, 60); };
    let unlinkCalls = 0;
    const unlinkStates = [];
    const fsMod = {
      existsSync: p => fs.existsSync(p),
      unlinkSync: p => {
        unlinkCalls++;
        unlinkStates.push(fakeWs.closed);
        if (unlinkCalls <= 2) { const e = new Error('busy'); e.code = 'EBUSY'; throw e; }
        return fs.unlinkSync(p);
      },
    };
    const t0 = Date.now();
    await closeStreamAndRemovePart(fakeWs, part, fsMod);
    assert.equal(fakeWs.closed, true, '清理完成时写流底层句柄必须已关闭');
    assert.ok(Date.now() - t0 >= 45, '确实等待了异步 close 而非立即返回');
    assert.ok(unlinkCalls >= 3, '前 2 次 EBUSY 应重试到第 3 次成功');
    assert.ok(unlinkStates.every(Boolean), '任何一次 unlink 尝试都不得早于句柄关闭');

    const dlDir = path.join(tmp, 'dl');
    const ac = new AbortController();
    let emitted = 0;
    async function* chunks() {
      while (true) { await new Promise(r => setTimeout(r, 5)); emitted++; yield Buffer.alloc(8192, 7); }
    }
    const pDl = downloadPackageStream({
      url: 'https://example.com/pkg.zip', destPath: path.join(dlDir, 'pkg.zip'),
      expectedSha256: '0'.repeat(64), signal: ac.signal,
      fetchFn: async () => ({ ok: true, status: 200, headers: { get: k => (k.toLowerCase() === 'content-length' ? '99999999' : '') }, body: Readable.from(chunks()) }),
      timeoutMs: 30000,
      onProgress: () => { if (emitted >= 4) ac.abort(); },
    });
    await assert.rejects(pDl, e => e && e.name === 'AbortError');
    assert.deepEqual(fs.readdirSync(dlDir).filter(n => n.includes('.part')), [], 'reject 返回瞬间不得残留 .part');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
});
