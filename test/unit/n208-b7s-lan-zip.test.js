/** [N208-B7S] M-P1-19 LAN 来源 IP 隔离锁定/lan.bind/安全响应头 + M-P2-05 zip 上限与 symlink 拒绝 + M-P3-02 schema 说明回归 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const zlib = require('zlib');
const { createLanService, normalizeClientIp, resolveLanBindHost } = require('../../scripts/lan-service.js');
const { extractZipNodeSync, extractZipArchive } = require('../../scripts/update-downloader-lib.js');
const { validateSchema, SECTIONS, SUPPORTED_SCHEMA } = require('../../scripts/config-schema-lib.js');
const { SECTIONS: MERGE_SECTIONS } = require('../../scripts/config-merge-lib.js');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function rmTmp(d) {
  try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
}
function closeServer(srv) {
  return new Promise(resolve => {
    if (!srv) return resolve();
    try { srv.closeAllConnections?.(); } catch {}
    try { srv.close(() => resolve()); } catch { resolve(); }
    setTimeout(resolve, 1000).unref();
  });
}
function listenActual(srv, port, host) {
  return new Promise((resolve, reject) => {
    const onErr = e => { srv.off('listening', onOk); reject(e); };
    const onOk = () => { srv.off('error', onErr); resolve(); };
    srv.once('error', onErr);
    srv.once('listening', onOk);
    srv.listen(port, host);
  });
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function mkLan(overrides = {}) {
  const tmp = mkTmp('lsm-b7s-lan-');
  const db = {
    settings: { lan: { pinHash: 'ph', pinSalt: 'ps', ops: true, token: 'b7a7c0de1234', rpIdMode: 'custom', rpIdCustom: '127.0.0.1' } },
    services: [{ id: 's1', name: 'svc1', type: 'node' }],
    alertHistory: [], credEvents: [], agentProposals: [],
  };
  const calls = { audit: [], webhook: [], sent: [], launch: [], saveFile: [] };
  const svc = createLanService(Object.assign({
    getDb: () => db,
    saveDb: () => {},
    getUserData: () => tmp,
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    resolvedLang: () => 'zh-CN',
    send: (...a) => calls.sent.push(a),
    auditLog: (...a) => calls.audit.push(a),
    sendWebhook: (...a) => calls.webhook.push(a),
    launchServiceById: id => { calls.launch.push(id); return { ok: true }; },
    stopServiceById: () => {},
    running: new Map(), healthState: new Map(), lastMetrics: new Map(), urlState: new Map(),
    closeHttpServer: closeServer,
    listenHttp: listenActual,
    eqToken: (a, b) => String(a) === String(b),
    opsLimiter: () => true,
    scryptVerifyFn: async plain => plain === '1234',
    writeJsonAtomicFn: (file, data) => { calls.saveFile.push(JSON.parse(data)); fs.writeFileSync(file, data); return Promise.resolve(); },
  }, overrides));
  return { svc, db, tmp, calls, cleanup: () => rmTmp(tmp) };
}

/* 生成可指定 method / externalAttr / 声明大小的 ZIP */
function makeZip(entries) {
  const crcTable = makeZip._t || (makeZip._t = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); t[i] = c >>> 0; }
    return t;
  })());
  const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const locals = [], centrals = [];
  let offset = 0;
  for (const ent of entries) {
    const name = ent.name;
    const nb = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(ent.raw) ? ent.raw : Buffer.from(String(ent.raw == null ? '' : ent.raw), 'utf8');
    const method = ent.method || 0;
    const payload = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const uncompSize = ent.headerUncompSize != null ? ent.headerUncompSize : raw.length;
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(0, 10); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(payload.length, 18); lh.writeUInt32LE(uncompSize, 22);
    lh.writeUInt16LE(nb.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, nb, payload);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0, 8); ch.writeUInt16LE(method, 10);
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

function httpReq(port, method, urlPath, bodyObj) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj === undefined ? null : Buffer.from(JSON.stringify(bodyObj));
    const req = http.request({
      host: '127.0.0.1', port, path: urlPath, method,
      headers: Object.assign({ Host: `127.0.0.1:${port}` }, payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
    }, res => {
      let txt = '';
      res.on('data', c => { txt += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(txt); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text: txt, body: j });
      });
    });
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

test('B7S-1: M-P1-19 来源 IP 凭据锁定隔离，攻击源锁定不株连其它合法 IP', async () => {
  const h = mkLan();
  try {
    const atkMeta = { ip: '203.0.113.10' };
    for (let i = 0; i < 5; i++) {
      const r = await h.svc.opsCredentialCheck({ pin: 'wrong' }, atkMeta);
      assert.equal(r.ok, false);
    }
    const atkLocked = await h.svc.opsCredentialCheck({ pin: '1234' }, atkMeta);
    assert.equal(atkLocked.ok, false);
    assert.match(atkLocked.error, /^cred\.locked:/);

    const legit = await h.svc.opsCredentialCheck({ pin: '1234' }, { ip: '198.51.100.20' });
    assert.deepEqual(legit, { ok: true, factor: 'pin' });
    const loop = await h.svc.opsCredentialCheck({ pin: '1234' }, { ip: '127.0.0.1' });
    assert.deepEqual(loop, { ok: true, factor: 'pin' });
    assert.equal(h.calls.audit.filter(x => x[0] === 'cred.lockout').length, 1);
    assert.equal(h.calls.webhook.length, 1);
    for (const saved of h.calls.saveFile) {
      assert.equal(saved.fails, 0, 'IP 桶路径不得把桶 fails 写进全局 cred-state.json');
      assert.equal(saved.lockedUntil, 0, 'IP 桶路径不得把桶 lockedUntil 写进全局 cred-state.json');
    }
  } finally { h.cleanup(); }
});

test('B7S-2: IP 归一化、伪造 body.ip 无效与 handleOps meta 透传', async () => {
  assert.equal(normalizeClientIp(' ::ffff:10.1.2.3 '), '10.1.2.3');
  assert.equal(normalizeClientIp(null), '');
  assert.equal(normalizeClientIp(''), '');
  assert.equal(normalizeClientIp('x'.repeat(100)).length, 64);

  const h = mkLan();
  try {
    for (let i = 0; i < 2; i++) await h.svc.opsCredentialCheck({ pin: 'wrong' }, { ip: '::ffff:10.1.2.3' });
    for (let i = 0; i < 3; i++) await h.svc.opsCredentialCheck({ pin: 'wrong' }, { ip: '10.1.2.3' });
    const v4mapped = await h.svc.opsCredentialCheck({ pin: '1234' }, { ip: '10.1.2.3' });
    assert.equal(v4mapped.ok, false);
    assert.match(v4mapped.error, /^cred\.locked:/);

    for (let i = 0; i < 5; i++) {
      const r = await h.svc.handleOps({ confirm: true, pin: 'wrong', serviceId: 's1', op: 'start', ip: '1.2.3.4' }, { ip: '10.0.0.8' });
      assert.equal(r.code, 403);
    }
    const realLocked = await h.svc.opsCredentialCheck({ pin: '1234' }, { ip: '10.0.0.8' });
    assert.equal(realLocked.ok, false);
    assert.match(realLocked.error, /^cred\.locked:/);
    const fakeNotLocked = await h.svc.opsCredentialCheck({ pin: '1234' }, { ip: '1.2.3.4' });
    assert.deepEqual(fakeNotLocked, { ok: true, factor: 'pin' });
  } finally { h.cleanup(); }
});

test('B7S-3: 无 meta.ip 内部直调保持原全局桶语义兼容', async () => {
  const h = mkLan();
  try {
    for (let i = 0; i < 5; i++) {
      const r = await h.svc.opsCredentialCheck({ pin: 'wrong' });
      assert.deepEqual(r, { ok: false, error: 'err.credVerifyFailed' });
    }
    const locked = await h.svc.opsCredentialCheck({ pin: '1234' });
    assert.equal(locked.ok, false);
    assert.match(locked.error, /^cred\.locked:/);
    assert.deepEqual(h.calls.audit.find(x => x[0] === 'cred.lockout'), ['cred.lockout', '']);
    assert.equal(h.calls.webhook[0][0], 'cred-lockout');
    const file = JSON.parse(fs.readFileSync(path.join(h.tmp, 'cred-state.json'), 'utf8'));
    assert.ok(file.lockedUntil > Date.now());
    assert.equal(typeof file.ts, 'number');
  } finally { h.cleanup(); }
});

test('B7S-4: 真实 HTTP LAN 安全响应头、lan.bind 127.0.0.1 绑定与 socket IP 防伪造', async () => {
  const port = await freePort();
  const h = mkLan();
  h.db.settings.lan.enabled = true;
  h.db.settings.lan.bind = '127.0.0.1';
  h.db.settings.lan.port = port;
  try {
    await h.svc.startLanServer();
    const page = await httpReq(port, 'GET', '/t/b7a7c0de1234/');
    assert.equal(page.status, 200);
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    assert.ok(String(page.headers['cache-control'] || '').includes('no-store'));
    assert.equal(page.headers['x-content-type-options'], 'nosniff');

    const st = await httpReq(port, 'GET', '/t/b7a7c0de1234/api/status');
    assert.equal(st.status, 200);
    assert.equal(st.headers['referrer-policy'], 'no-referrer');

    for (let i = 0; i < 5; i++) {
      const r = await httpReq(port, 'POST', '/t/b7a7c0de1234/api/ops', { confirm: true, pin: 'wrong', serviceId: 's1', op: 'start', ip: '203.0.113.99' });
      assert.equal(r.status, 403);
      assert.doesNotMatch(String(r.body && r.body.error || ''), /^cred\.locked:/);
    }
    const after = await httpReq(port, 'POST', '/t/b7a7c0de1234/api/ops', { confirm: true, pin: '1234', serviceId: 's1', op: 'start' });
    assert.equal(after.status, 403);
    assert.match(String(after.body && after.body.error || ''), /^cred\.locked:/, 'HTTP 链必须按真实 socket IP(127.0.0.1) 锁定而非伪造 body.ip');

    const fakeIp = await h.svc.opsCredentialCheck({ pin: '1234' }, { ip: '203.0.113.99' });
    assert.deepEqual(fakeIp, { ok: true, factor: 'pin' }, 'body 里伪造的 IP 桶不应被锁定');
  } finally {
    try { await h.svc.stopLanServer(); } catch {}
    h.cleanup();
  }
});

test('B7S-5: resolveLanBindHost 合法 IP 字面量放行、非法回退 0.0.0.0', () => {
  assert.equal(resolveLanBindHost(undefined), '0.0.0.0');
  assert.equal(resolveLanBindHost(''), '0.0.0.0');
  assert.equal(resolveLanBindHost('localhost'), '0.0.0.0');
  assert.equal(resolveLanBindHost('1.2.3.4;bad'), '0.0.0.0');
  assert.equal(resolveLanBindHost('0.0.0.0;rm'), '0.0.0.0');
  assert.equal(resolveLanBindHost(' 127.0.0.1 '), '127.0.0.1');
  assert.equal(resolveLanBindHost('::1'), '::1');
  assert.equal(resolveLanBindHost('10.0.0.1'), '10.0.0.1');
});

test('B7S-6: M-P2-05 zip 条目数与总字节上限及 extractZipArchive 外部 tar 前预检', () => {
  const tmp = mkTmp('lsm-b7s-zip6-');
  try {
    const zp = path.join(tmp, 'ok.zip');
    fs.writeFileSync(zp, makeZip([{ name: 'a.txt', raw: '12345678' }, { name: 'sub/b.txt', raw: 'abcdefgh' }]));
    const rNode = extractZipNodeSync(zp, path.join(tmp, 'out-default'));
    assert.equal(rNode.written, 2);
    assert.equal(fs.readFileSync(path.join(tmp, 'out-default', 'sub', 'b.txt'), 'utf8'), 'abcdefgh');

    assert.throws(() => extractZipNodeSync(zp, path.join(tmp, 'out-total'), { maxTotalBytes: 10 }), /上限|字节|total/i);
    assert.throws(() => extractZipNodeSync(zp, path.join(tmp, 'out-cnt'), { maxEntries: 1 }), /条目数|上限|entries/i);
    assert.throws(() => extractZipNodeSync(zp, path.join(tmp, 'out-single'), { maxEntryBytes: 4 }), /上限|字节/);

    const out3 = path.join(tmp, 'out-archive');
    const rArc = extractZipArchive(zp, out3, { maxTotalBytes: 10 });
    assert.equal(rArc.ok, false);
    assert.equal(typeof rArc.error, 'string');
    assert.equal(fs.existsSync(path.join(out3, 'a.txt')), false, '预检拒绝时不得先经外部 tar 落盘');

    const okArc = extractZipArchive(zp, path.join(tmp, 'out-archive-ok'), {});
    assert.equal(okArc.ok, true);
  } finally { rmTmp(tmp); }
});

test('B7S-7: DEFLATE 炸弹膨胀期 maxOutputLength 截停与伪造声明大小双保险', () => {
  const tmp = mkTmp('lsm-b7s-zip7-');
  try {
    const bomb = Buffer.alloc(512 * 1024, 65);
    const honest = path.join(tmp, 'honest.zip');
    fs.writeFileSync(honest, makeZip([{ name: 'bomb.bin', raw: bomb, method: 8 }]));
    const outA = path.join(tmp, 'outA');
    assert.throws(() => extractZipNodeSync(honest, outA, { maxEntryBytes: 4096 }), /上限|字节|maxOutputLength/i);
    assert.equal(fs.existsSync(path.join(outA, 'bomb.bin')), false, '超限炸弹不得完整写出');

    const forged = path.join(tmp, 'forged.zip');
    fs.writeFileSync(forged, makeZip([{ name: 'bomb.bin', raw: bomb, method: 8, headerUncompSize: 100 }]));
    const outB = path.join(tmp, 'outB');
    assert.throws(() => extractZipNodeSync(forged, outB, { maxEntryBytes: 4096 }), /上限|字节|maxOutputLength/i);
    assert.equal(fs.existsSync(path.join(outB, 'bomb.bin')), false, '伪造小声明头的炸弹也不得完整写出');

    assert.throws(() => extractZipNodeSync(honest, path.join(tmp, 'outC'), { maxEntryBytes: 1024 * 1024, maxTotalBytes: 100 * 1024 }), /上限|字节|total/i);
    const defR = extractZipNodeSync(honest, path.join(tmp, 'outDefaultFallback'), { maxEntryBytes: 0, maxTotalBytes: -5 });
    assert.equal(defR.written, 1);
  } finally { rmTmp(tmp); }
});

test('B7S-8: zip Unix symlink 条目拒绝（内置与 extractZipArchive 预检）', () => {
  const tmp = mkTmp('lsm-b7s-zip8-');
  try {
    const zp = path.join(tmp, 'sym.zip');
    fs.writeFileSync(zp, makeZip([{ name: 'link.sh', raw: '../../outside.txt', externalAttr: 0xA1FF * 65536 }]));
    const out1 = path.join(tmp, 'out1');
    assert.throws(() => extractZipNodeSync(zp, out1), /符号链接|symlink/i);
    assert.equal(fs.existsSync(path.join(out1, 'link.sh')), false);

    const out2 = path.join(tmp, 'out2');
    const rArc = extractZipArchive(zp, out2);
    assert.equal(rArc.ok, false);
    assert.equal(fs.existsSync(path.join(out2, 'link.sh')), false);
  } finally { rmTmp(tmp); }
});

test('B7S-9: M-P3-02 lsm-schema.json schemaVersion description 契约', () => {
  const file = path.join(__dirname, '..', '..', 'lsm-schema.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const desc = raw.properties && raw.properties.schemaVersion && raw.properties.schemaVersion.description;
  assert.equal(typeof desc, 'string');
  assert.ok(desc.length > 20);
  assert.ok(desc.includes('schemaVersion'));
  assert.ok(desc.includes('default=1'));
  assert.ok(desc.includes('SUPPORTED_SCHEMA') || desc.includes('version'));
  assert.equal(Number.isInteger(raw.version) && raw.version >= 1, true);
  assert.equal(raw.version, SUPPORTED_SCHEMA);
  assert.deepEqual(Object.keys(raw.properties).sort(), ['profiles', 'schemaVersion', 'services', 'templates', 'terminals']);
  assert.ok(raw.description.includes('schemaVersion.default=1'));
  assert.doesNotThrow(() => validateSchema(raw));
  assert.deepEqual(SECTIONS, MERGE_SECTIONS);
});
