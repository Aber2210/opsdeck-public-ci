/** [E-07/E-02] 主进程通用纯函数单源（sanitize/合并/脱敏/路径/哈希/抽取/密钥引用解析）。node --test 直接可测；修改语义须同步 test/unit/util-lib.test.js */
const crypto = require('crypto');
const util = require('util');
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function sanitizeDeep(v, depth = 0) {
  if (depth > 8) return undefined;
  if (Array.isArray(v)) return v.map(x => sanitizeDeep(x, depth + 1)).filter(x => x !== undefined);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) {
      if (BAD_KEYS.has(k)) continue;
      const s = sanitizeDeep(v[k], depth + 1);
      if (s !== undefined) o[k] = s;
    }
    return o;
  }
  if (typeof v === 'function' || typeof v === 'symbol') return undefined;
  if (typeof v === 'string' && v.length > 200000) return v.slice(0, 200000);
  return v;
}
function coercePort(v, def) { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 1024 && n <= 65535 ? n : def; }
/* [N208-B4] 探活/SSH 连接端口允许 1–65535（80/443 探活与 22 SSH 非监听端口，不套用监听端口 >=1024 钳制） */
function coerceProbePort(v, def) { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 1 && n <= 65535 ? n : def; }
/* [Q-05/UC-017/UC-018] 有界递归深合并（普通对象按键递归合并，深度上限 8；数组、Date 等非普通对象与标量整体替换；
   每层均跳过 BAD_KEYS 并直接写入干净新对象，不触发 __proto__ setter） */
function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
function mergePlainObject(prev, patch, depth) {
  const out = {};
  if (isPlainObject(prev)) {
    for (const k of Object.keys(prev)) if (!BAD_KEYS.has(k)) out[k] = prev[k];
  }
  if (isPlainObject(patch)) {
    for (const k of Object.keys(patch)) {
      if (BAD_KEYS.has(k)) continue;
      const nv = patch[k];
      out[k] = (depth < 8 && isPlainObject(nv))
        ? mergePlainObject(isPlainObject(out[k]) ? out[k] : {}, nv, depth + 1)
        : nv;
    }
  }
  return out;
}
function mergeShallow(prev, patch) {
  return mergePlainObject(isPlainObject(prev) ? prev : {}, isPlainObject(patch) ? patch : {}, 0);
}
/* [v15.0.1] 联邦 manual 列表归一（settings:save / initStorage / 冒烟单源） */
function normalizeFederationManual(list) {
  return (Array.isArray(list) ? list : [])
    .filter(m => m && /^https?:\/\//.test(String(m.url || '')))
    .map(m => {
      const o = { url: String(m.url), token: String(m.token || ''), name: String(m.name || '') };
      if (m.opsPin !== undefined && m.opsPin !== null && String(m.opsPin) !== '') o.opsPin = String(m.opsPin);   /* [UC-008] 归一保留对端执行 PIN（非空才带键） */
      return o;
    });
}
/* [N63] 市场镜像源归一：支持数组/逗号换行文本，保留 http(s) 且无凭据的 URL，去尾斜杠/去重/最多 10 个 */
function normalizeMarketMirrors(list) {
  const arr = Array.isArray(list) ? list : String(list == null ? '' : list).split(/[\s,，]+/);
  const out = [];
  for (const x of arr) {
    const s = String(x || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s]+$/i.test(s)) continue;
    try { const p = new URL(s); if (p.username || p.password) continue; } catch { continue; }
    if (!out.includes(s)) out.push(s);
    if (out.length >= 10) break;
  }
  return out;
}
/* [S-11] ${SECRET:name} 引用解析（与 vault 解锁态联动的字符串部分）；vault 本体在 main.js */
function parseSecretRef(v) {
  const m = /^\$\{SECRET:([\w.-]+)\}$/.exec(String(v ?? ''));
  return m ? m[1] : null;
}
/* [v7] 出站脱敏（D9） */
const REDACT_RULES = [
  [/Bearer\s+[A-Za-z0-9\-._~+/]+=*/g, 'Bearer [REDACTED]'],
  [/\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}/g, '[REDACTED:github]'],
  [/\bsk-[A-Za-z0-9]{16,}/g, '[REDACTED:sk]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED:jwt]'],
  [/([a-z][a-z0-9+.-]*:\/\/[^@\/\s]*:)[^@\/\s]{1,}@/gi, '$1[REDACTED]@'],   /* [F-03] 协议无关：postgres:// redis:// mongodb:// 等带凭据 URL 一并脱敏（原仅 https?）；[^@\/\s]* 容空用户名（redis://:pw@ 形态）——user:pass 与 :pass 两形均命中，scheme://user@h 无冒号不命中防误报 */
  [/Authorization:\s*Basic\s+[A-Za-z0-9+/=]{16,}/gi, 'Authorization: Basic [REDACTED]'],   /* [FC-5] Basic 鉴权头（b64 内嵌 user:pass），原仅 Bearer */
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED:pem]'],   /* [FC-5] PEM 私钥块 */
  [/\b[0-9a-fA-F]{32,}\b/g, '[REDACTED:hex]'],
  [/(?:\b|(?<=_))((?:api[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?access[_-]?key|secret|password|passwd|pwd|pgpassword|token)["']?\\?\s*[:=]\s*)(?:(")(?:\\.|[^"\\])*"|(')(?:\\.|[^'\\])*'|((?:\\.|[^\s"']){4,}))/gi,
    (_m, prefix, dq, sq) => prefix + (dq ? '"[REDACTED]"' : sq ? "'[REDACTED]'" : '[REDACTED]')],   /* [F-03/UC-049] 捕获组外吞值开引号会遗留尾引号破坏 JSON；引号分支保留配对引号，引号内可含空格/转义 */
];
function redactText(s) { let out = String(s ?? ''); for (const [re, rep] of REDACT_RULES) out = out.replace(re, rep); return out; }
function toWslPath(p) {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  return m ? '/mnt/' + m[1].toLowerCase() + '/' + m[2].replaceAll('\\', '/') : p;
}
function packageHashOf(files) {   /* files: [{path, sha256}] 排序聚合 */
  const h = crypto.createHash('sha256');
  for (const f of [...files].sort((a, b) => a.path < b.path ? -1 : 1)) h.update(`${f.path}:${f.sha256}\n`);
  return h.digest('hex');
}
/* [C-06/F-13] 原子写单源（原 main.js 内联）：先写 tmp 再 rename。per-target 单飞链（同目标按到达序
   串行）+ 每次唯一 tmp 名 `.tmp-<pid>-<seq>`——原实现两并发写共享 `file.tmp-<pid>`：败者 rename
   ENOENT 丢写，或目标短暂呈两写交错内容。返回本次写入 promise（失败向上抛，由调用方决定策略）。 */
const fsp = require('fs/promises');
const atomicWriteChains = new Map();   /* 目标路径 → 尾部 promise（吞错链，各写者互不影响） */
let atomicWriteSeq = 0;
function writeJsonAtomic(file, data) {
  const prev = atomicWriteChains.get(file) || Promise.resolve();
  const job = prev.then(async () => {
    const tmp = `${file}.tmp-${process.pid}-${++atomicWriteSeq}`;
    try {
      await fsp.writeFile(tmp, data, 'utf8');
      /* [N200 RA4] Windows Defender/句柄短暂占用导致 rename EPERM/EBUSY：短退避有限重试（最多 4 次尝试）；
         ENOENT/EACCES 等非瞬时错误立即抛出，保持坏路径快速失败与单飞串行语义 */
      for (let attempt = 0; ; attempt++) {
        try { await fsp.rename(tmp, file); break; } catch (re) {
          const code = re && re.code;
          if ((code !== 'EPERM' && code !== 'EBUSY') || attempt >= 3) throw re;
          await new Promise(r => setTimeout(r, 25 * (attempt + 1)));
        }
      }
    } catch (e) {   /* 写/改名失败清理残留 tmp，避免崩溃遗留半截文件占位 */
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  });
  const tail = job.catch(() => {});
  atomicWriteChains.set(file, tail);
  tail.then(() => { if (atomicWriteChains.get(file) === tail) atomicWriteChains.delete(file); });   /* 链空即回收 */
  return job;
}
function extractLsmAction(text) {
  const m = /\{[^{}\n]*"lsm_action"[^{}\n]*\}/.exec(String(text || ''));
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    const a = String(j.lsm_action || '');
    if (!['restart-service', 'docker-restart', 'npm-install', 'kill-port'].includes(a)) return null;
    return { action: a, serviceId: j.serviceId || null, port: j.port || null };
  } catch { return null; }
}
/* [F-02/F-06] 凭据路径单源：settings 内全部敏感标量路径（渲染脱敏 / 导出·上行掩码 / 导入回写 /
   vault 可迁移清单 MIGRATABLE_SECRETS 由此派生）。原 main.js 三处手工清单互不一致：
   maskedDb 漏 update.ghToken/metrics.token（PAT 明文外泄）、keep 列表仅 4 项（导入静默清空凭据）。
   federation.manual[].token 为逐项数组凭据，不进标量清单，由 maskSettings/snapshotSecrets 特判展开。 */
const SECRET_MASK = '••••••••';
const SECRET_PATHS = [
  ['sync', 'password'], ['configRepo', 'token'], ['llm', 'apiKey'], ['api', 'token'],
  ['lan', 'token'], ['lan', 'pinHash'], ['lan', 'pinSalt'], ['federation', 'secret'],
  ['notify', 'webhook', 'url'], ['notify', 'ntfy', 'token'], ['configService', 'token'],
  ['metrics', 'token'], ['update', 'ghToken'], ['market', 'token'],   /* [FC-3] market Bearer 凭据真实在用（main.js marketHeaders），此前导出/上行明文 */
];
/* [F-02] 掩码纯函数：按清单置空（默认渲染掩码 ••••；导出/上行传 '' 保持既有格式）。非真值不动。 */
function maskSettings(settings, mask = SECRET_MASK) {
  const c = JSON.parse(JSON.stringify(settings || {}));
  for (const p of SECRET_PATHS) {
    let o = c;
    for (let i = 0; i < p.length - 1 && o; i++) o = o[p[i]];
    if (o && o[p[p.length - 1]]) o[p[p.length - 1]] = mask;
  }
  if (c.federation && Array.isArray(c.federation.manual))
    c.federation.manual = c.federation.manual.map(m => {
      const src = m || {};
      const o = Object.assign({}, src, { token: src.token ? mask : '' });
      if (src.opsPin) o.opsPin = mask;   /* [UC-008] opsPin 非空才置掩码，无 opsPin 节点不新增键 */
      return o;
    });
  return c;
}
/* [F-06/UC-007/UC-008] 导入保凭：merge 之前取样（manual 逐项 token/opsPin 携带 url 以便按 URL 而非下标回填） */
function snapshotSecrets(settings) {
  const s = settings || {};
  const out = [];
  for (const p of SECRET_PATHS) {
    let o = s;
    for (let i = 0; i < p.length - 1 && o; i++) o = o[p[i]];
    if (o && typeof o === 'object' && o[p[p.length - 1]] !== undefined)
      out.push({ path: p, value: o[p[p.length - 1]] });
  }
  if (s.federation && Array.isArray(s.federation.manual))
    s.federation.manual.forEach((m, i) => {
      if (!m) return;
      if (m.token !== undefined) out.push({ path: ['federation', 'manual', i, 'token'], url: m.url, value: m.token });
      if (m.opsPin !== undefined) out.push({ path: ['federation', 'manual', i, 'opsPin'], url: m.url, value: m.opsPin });
    });
  return out;
}
/* [F-06/UC-007] merge 之后回写：manual 条目按目标 m.url === entry.url 匹配回填（找不到同 URL 绝不写其它下标防跨节点错绑）；
   无 url 的旧格式快照兼容按下标回填并做越界保护；非 manual 路径照旧逐路径回写 */
function restoreSecrets(settings, snap) {
  for (const entry of (Array.isArray(snap) ? snap : [])) {
    const p = entry && entry.path;
    if (!Array.isArray(p)) continue;
    const last = p[p.length - 1];
    if (p[0] === 'federation' && p[1] === 'manual') {
      const list = settings && settings.federation && settings.federation.manual;
      if (!Array.isArray(list) || (last !== 'token' && last !== 'opsPin')) continue;
      let target = null;
      if (entry.url !== undefined) target = list.find(m => m && typeof m === 'object' && m.url === entry.url) || null;
      else if (typeof p[3] === 'number' && p[3] >= 0 && p[3] < list.length) target = list[p[3]] && typeof list[p[3]] === 'object' ? list[p[3]] : null;
      if (target) target[last] = entry.value;
      continue;
    }
    let o = settings;
    for (let i = 0; i < p.length - 1 && o; i++) o = o[p[i]];
    if (!o || typeof o !== 'object') continue;
    if (Array.isArray(o) && typeof last === 'number' && last >= o.length) continue;
    o[last] = entry.value;
  }
}
/* [F-17] PIN/恢复码比较的产品封装（main.js checkLanPin/checkRecoveryCode 单源）：
   scrypt 派生 + 哈希长度前置比较（长度≠32 先拒绝，杜绝 timingSafeEqual 对不等长输入抛错的
   异常路径）+ 常时比较。返回 Promise<boolean>。 */
async function scryptVerify(input, salt, hashB64) {
  const want = Buffer.from(String(hashB64 || ''), 'base64');
  if (want.length !== 32) return false;
  const got = await util.promisify(crypto.scrypt)(String(input ?? ''), String(salt || ''), 32);
  return crypto.timingSafeEqual(got, want);
}

/* [N25] 有界响应体读取：content-length 先拒绝，再流式累计真实字节（防异常/恶意大响应占满主进程内存）。
   超限抛错 code=BODY_TOO_LARGE；调用方负责映射为用户可读错误。 */
async function readBodyCappedBuffer(res, maxBytes) {
  const limit = Number(maxBytes) > 0 ? Number(maxBytes) : 1024 * 1024;
  const tooLarge = () => Object.assign(new Error('response body too large'), { code: 'BODY_TOO_LARGE', statusCode: 413 });
  const hdrGet = k => {
    const h = res && res.headers;
    if (!h) return null;
    if (typeof h.get === 'function') return h.get(k);
    return h[k] != null ? h[k] : (h[String(k).toLowerCase()] != null ? h[String(k).toLowerCase()] : null);
  };
  const declared = Number(hdrGet('content-length')) || 0;
  const closeStream = () => {
    try {
      const b = res && res.body;
      if (!b) return;
      if (typeof b.cancel === 'function') { const p = b.cancel('BODY_TOO_LARGE'); if (p && p.catch) p.catch(() => {}); }
      else if (typeof b.destroy === 'function') b.destroy();
    } catch {}
  };
  if (declared > limit) { closeStream(); throw tooLarge(); }

  const body = res && res.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const r = await reader.read();
        if (!r || r.done) break;
        const b = Buffer.from(r.value || new Uint8Array(0));
        total += b.length;
        if (total > limit) {
          try { await reader.cancel('BODY_TOO_LARGE'); } catch {}
          throw tooLarge();
        }
        chunks.push(b);
      }
    } finally { try { reader.releaseLock(); } catch {} }
    return Buffer.concat(chunks, total);
  }
  if (body && typeof body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    const it = body[Symbol.asyncIterator]();
    while (true) {
      const r = await it.next();
      if (!r || r.done) break;
      const b = Buffer.from(r.value);
      total += b.length;
      if (total > limit) { closeStream(); try { if (it.return) it.return().catch(() => {}); } catch {} throw tooLarge(); }
      chunks.push(b);
    }
    return Buffer.concat(chunks, total);
  }
  /* 兼容只提供 arrayBuffer/text/json 的非流式 mock：仍执行上限校验 */
  if (res && typeof res.arrayBuffer === 'function') {
    const b = Buffer.from(await res.arrayBuffer());
    if (b.length > limit) throw tooLarge();
    return b;
  }
  if (res && typeof res.text === 'function') {
    const b = Buffer.from(String(await res.text()), 'utf8');
    if (b.length > limit) throw tooLarge();
    return b;
  }
  if (res && typeof res.json === 'function') {
    const b = Buffer.from(JSON.stringify(await res.json()), 'utf8');
    if (b.length > limit) throw tooLarge();
    return b;
  }
  return Buffer.alloc(0);
}

async function readBodyCapped(res, maxBytes) {
  return (await readBodyCappedBuffer(res, maxBytes)).toString('utf8');
}

function eqToken(a, b) {
  return crypto.timingSafeEqual(
    crypto.createHash('sha256').update(String(a ?? ''), 'utf8').digest(),
    crypto.createHash('sha256').update(String(b ?? ''), 'utf8').digest());
}
module.exports = { BAD_KEYS, sanitizeDeep, coercePort, coerceProbePort, mergeShallow, normalizeFederationManual, normalizeMarketMirrors, redactText, REDACT_RULES, toWslPath, packageHashOf, extractLsmAction, parseSecretRef, SECRET_MASK, SECRET_PATHS, maskSettings, snapshotSecrets, restoreSecrets, writeJsonAtomic, scryptVerify, readBodyCapped, readBodyCappedBuffer, eqToken };
