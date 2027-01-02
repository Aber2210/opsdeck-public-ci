/** [N208-B8] 独立验收发现修复回归：
 *  1) extractZipArchive 外部 tar/unzip 分支不得被伪造 uncompSize 头绕过单条/总字节上限（外部工具前实测预膨胀 + 落盘后审计清理）；
 *  2) 落盘目录审计纯函数 verifyExtractedTreeLimits；
 *  3) LAN manifest.webmanifest 与 api/bio/register 200 响应带齐 Content-Type 与安全头；
 *  4) api/bio/register 403/400 错误 JSON 也带 application/json Content-Type 与统一安全头。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');

const UDL = require('../../scripts/update-downloader-lib.js');
const { extractZipArchive, extractZipNodeSync } = UDL;
const { createLanService } = require('../../scripts/lan-service.js');

const mkTmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const rmTmp = d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} };

function crc32(buf) {
  const t = crc32._t || (crc32._t = (() => {
    const tab = new Uint32Array(256);
    for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); tab[i] = c >>> 0; }
    return tab;
  })());
  let c = 0xffffffff;
  for (const b of buf) c = t[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeZip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const ent of entries) {
    const nb = Buffer.from(ent.name, 'utf8');
    const raw = Buffer.isBuffer(ent.raw) ? ent.raw : Buffer.from(String(ent.raw == null ? '' : ent.raw), 'utf8');
    const method = ent.method || 0;
    const payload = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const uncompSize = ent.headerUncompSize != null ? ent.headerUncompSize : raw.length;
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(ent.flags || 0, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(0, 10); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(payload.length, 18); lh.writeUInt32LE(uncompSize, 22);
    lh.writeUInt16LE(nb.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, nb, payload);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(ent.flags || 0, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(0, 12); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(payload.length, 20); ch.writeUInt32LE(uncompSize, 24);
    ch.writeUInt16LE(nb.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(ent.externalAttr || 0, 38); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nb);
    offset += 30 + nb.length + payload.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}

test('B8R-1 ACC-B8-01: extractZipArchive 对 local/central 均伪造小 uncompSize 的炸弹在外部工具前拒绝且不落地炸弹，诚实包仍正常', () => {
  const tmp = mkTmp('b8r-zip-');
  try {
    const big = Buffer.alloc(1024 * 1024, 65); // 1 MiB DEFLATE raw，声明仅 64B
    const forged = path.join(tmp, 'forged.zip');
    fs.writeFileSync(forged, makeZip([
      { name: 'sub/keep.txt', raw: 'keep-me', method: 0 },
      { name: 'bomb.bin', raw: big, method: 8, headerUncompSize: 64 },
    ]));

    const outSingle = path.join(tmp, 'out-single');
    const rSingle = extractZipArchive(forged, outSingle, { maxEntryBytes: 8192 });
    assert.equal(rSingle.ok, false, '伪造小声明头的单条炸弹不得经外部 tar/unzip 分支报 ok:true: ' + JSON.stringify(rSingle));
    assert.equal(fs.existsSync(path.join(outSingle, 'bomb.bin')), false, '超限伪造头炸弹不得完整写出到目标目录');
    assert.equal(fs.existsSync(path.join(outSingle, 'sub', 'keep.txt')), false, '预检拒绝在调用外部工具前完成，同包其它文件也不得被外部工具先行落盘');

    const outTotal = path.join(tmp, 'out-total');
    const rTotal = extractZipArchive(forged, outTotal, { maxTotalBytes: 4096 });
    assert.equal(rTotal.ok, false, 'maxTotalBytes 上限同样不得被伪造 uncompSize 头绕过');
    assert.equal(fs.existsSync(path.join(outTotal, 'bomb.bin')), false);

    // 内置 Node 路径同样拒绝（防外部工具不可用回退时漏防）
    assert.throws(() => extractZipNodeSync(forged, path.join(tmp, 'out-node'), { maxEntryBytes: 8192 }), /上限|字节|不符|maxOutputLength/i);

    // 诚实包（STORED + DEFLATE 混合，含子目录）在外部工具或 Node 兜底路径均正常完整解压且内容与声明一致
    const honest = path.join(tmp, 'honest.zip');
    const bigOk = Buffer.alloc(64 * 1024, 66); // 64 KiB 诚实声明，小于默认/给定上限
    fs.writeFileSync(honest, makeZip([
      { name: 'app/main.txt', raw: 'hello-honest', method: 0 },
      { name: 'app/blob.bin', raw: bigOk, method: 8 },
    ]));
    const outOk = path.join(tmp, 'out-honest');
    const rOk = extractZipArchive(honest, outOk, { maxEntryBytes: 1024 * 1024, maxTotalBytes: 2 * 1024 * 1024 });
    assert.equal(rOk.ok, true, '声明与实际一致的诚实 zip 应正常解压: ' + JSON.stringify(rOk));
    assert.equal(fs.readFileSync(path.join(outOk, 'app', 'main.txt'), 'utf8'), 'hello-honest');
    assert.equal(fs.statSync(path.join(outOk, 'app', 'blob.bin')).size, bigOk.length);
  } finally { rmTmp(tmp); }
});

test('B8R-2 ACC-B8-01 纵深：导出 verifyExtractedTreeLimits 对落盘超限文件/超总量/超条目数 fail-closed', () => {
  assert.equal(typeof UDL.verifyExtractedTreeLimits, 'function', 'update-downloader-lib 须导出 verifyExtractedTreeLimits 供外部解压后实测目录');
  const tmp = mkTmp('b8r-post-');
  try {
    fs.mkdirSync(path.join(tmp, 'd1', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'd1', 'a.txt'), '12345'); // 5B
    fs.writeFileSync(path.join(tmp, 'd1', 'sub', 'b.txt'), '12345678'); // 8B（共 13B）
    const ok = UDL.verifyExtractedTreeLimits(path.join(tmp, 'd1'), { maxEntryBytes: 100, maxTotalBytes: 100, maxEntries: 10 });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    const rEntry = UDL.verifyExtractedTreeLimits(path.join(tmp, 'd1'), { maxEntryBytes: 6, maxTotalBytes: 100, maxEntries: 10 });
    assert.equal(rEntry.ok, false, '存在单文件 8B 超过 maxEntryBytes=6 必须 fail');
    const rTotal = UDL.verifyExtractedTreeLimits(path.join(tmp, 'd1'), { maxEntryBytes: 100, maxTotalBytes: 10, maxEntries: 10 });
    assert.equal(rTotal.ok, false, '两文件合计 13B 超过 maxTotalBytes=10 必须 fail');
    const rCnt = UDL.verifyExtractedTreeLimits(path.join(tmp, 'd1'), { maxEntryBytes: 100, maxTotalBytes: 100, maxEntries: 1 });
    assert.equal(rCnt.ok, false, '条目数超过 maxEntries 必须 fail');
  } finally { rmTmp(tmp); }
});

function httpReq(port, method, urlPath, bodyObj) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj === undefined ? null : Buffer.from(JSON.stringify(bodyObj));
    const r = http.request({
      host: '127.0.0.1', port, path: urlPath, method,
      headers: { Host: `127.0.0.1:${port}`, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}) },
    }, res => {
      let t = '';
      res.on('data', c => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: t }));
    });
    r.on('error', reject);
    r.end(payload || undefined);
  });
}

async function startTestLan(tmp, token) {
  const s0 = require('net').createServer();
  const port = await new Promise(r => { s0.listen(0, '127.0.0.1', () => { const p = s0.address().port; s0.close(() => r(p)); }); });
  const db = {
    settings: { lan: { enabled: true, port, token, ops: true, bioEnabled: false, pinHash: 'ph', pinSalt: 'ps', rpIdMode: 'custom', rpIdCustom: '127.0.0.1', bioCreds: [] } },
    services: [], alertHistory: [], credEvents: [], agentProposals: [],
  };
  const svc = createLanService({
    getDb: () => db, saveDb: () => {}, getUserData: () => tmp, t: k => k, resolvedLang: () => 'zh-CN',
    send() {}, auditLog() {}, sendWebhook() {}, launchServiceById: () => ({ ok: true }), stopServiceById: () => ({}),
    running: new Map(), healthState: new Map(), lastMetrics: new Map(), urlState: new Map(),
    closeHttpServer: s => new Promise(r => { try { s.closeAllConnections(); s.close(() => r()); } catch { r(); } }),
    listenHttp: (s, p, h) => new Promise((r, j) => { s.once('error', j); s.listen(p, h || '127.0.0.1', r); }),
    eqToken: (a, b) => String(a) === String(b), scryptVerifyFn: async p => p === '1234',
    verifyRegistrationFn: () => ({ ok: true, spki: 'c3BraQ==', credentialId: 'b8r-cred-1', signCount: 0 }),
    writeJsonAtomicFn: async () => {}, opsLimiter: () => true,
  });
  await svc.startLanServer();
  return { port, svc };
}

function assertJsonAndSecHeaders(res, label) {
  assert.match(String(res.headers['content-type'] || ''), /^application\/json/, `${label} 必须返回 application/json Content-Type，实得 ${res.headers['content-type']}`);
  assert.equal(res.headers['referrer-policy'], 'no-referrer', `${label} 缺 Referrer-Policy: no-referrer`);
  assert.ok(String(res.headers['cache-control'] || '').includes('no-store'), `${label} 缺 Cache-Control: no-store`);
  assert.equal(res.headers['x-content-type-options'], 'nosniff', `${label} 缺 X-Content-Type-Options: nosniff`);
}

test('B8R-3 ACC-B8-02: 真实 HTTP manifest.webmanifest 与 bio/register 200 响应带正确 Content-Type 与全部安全头', async () => {
  const tmp = mkTmp('b8r-lan3-');
  const token = 'b8c0de33';
  let srv = null;
  try {
    const s = await startTestLan(tmp, token);
    srv = s.svc;
    const rm = await httpReq(s.port, 'GET', `/t/${token}/manifest.webmanifest`);
    assert.equal(rm.status, 200);
    assert.equal(rm.headers['content-type'], 'application/manifest+json', 'manifest MIME 保持 application/manifest+json');
    assert.equal(rm.headers['referrer-policy'], 'no-referrer');
    assert.ok(String(rm.headers['cache-control'] || '').includes('no-store'));
    assert.equal(rm.headers['x-content-type-options'], 'nosniff');

    const ch = JSON.parse((await httpReq(s.port, 'GET', `/t/${token}/api/challenge`)).body).challenge;
    const rReg = await httpReq(s.port, 'POST', `/t/${token}/api/bio/register`, {
      pin: '1234', credentialId: 'b8r-cred-1', spki: 'eA==', challenge: ch, clientDataJSON: 'x', attestationObject: 'y',
    });
    assert.equal(rReg.status, 200, '合法凭据注册应返回 200: ' + rReg.body);
    assert.deepEqual(JSON.parse(rReg.body), { ok: true });
    assertJsonAndSecHeaders(rReg, 'bio/register 200');
  } finally {
    if (srv) { try { await srv.stopLanServer(); } catch {} }
    rmTmp(tmp);
  }
});

test('B8R-4 ACC-B8-02 旁支：bio/register 错误 PIN 403 与无效 challenge 400 JSON 同样带 Content-Type 与安全头', async () => {
  const tmp = mkTmp('b8r-lan4-');
  const token = 'b8c0de44';
  let srv = null;
  try {
    const s = await startTestLan(tmp, token);
    srv = s.svc;
    const rBadPin = await httpReq(s.port, 'POST', `/t/${token}/api/bio/register`, {
      pin: '0000', credentialId: 'b8r-bad', spki: 'eA==', challenge: 'x', clientDataJSON: 'x', attestationObject: 'y',
    });
    assert.equal(rBadPin.status, 403);
    assert.equal(JSON.parse(rBadPin.body).ok, false);
    assertJsonAndSecHeaders(rBadPin, 'bio/register 403 wrong pin');

    const rBadCh = await httpReq(s.port, 'POST', `/t/${token}/api/bio/register`, {
      pin: '1234', credentialId: 'b8r-bad2', spki: 'eA==', challenge: 'missing-ch', clientDataJSON: 'x', attestationObject: 'y',
    });
    assert.equal(rBadCh.status, 400);
    assert.equal(JSON.parse(rBadCh.body).ok, false);
    assertJsonAndSecHeaders(rBadCh, 'bio/register 400 bad challenge');
  } finally {
    if (srv) { try { await srv.stopLanServer(); } catch {} }
    rmTmp(tmp);
  }
});
