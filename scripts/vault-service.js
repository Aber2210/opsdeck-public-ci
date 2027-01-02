/** [N58] 密钥保险库领域服务（自 main.js 迁出）：
 *  AES-256-GCM 加密封装与原子落盘、初始化/解锁/锁定/清零、`${SECRET:path}` 引用解析
 *  `resolveEnvValue`、凭据迁移 `migrateCredentials`（settings 明文 → vault 引用，单源派生 `SECRET_PATHS`）、
 *  密钥增删 `setSecret`/`deleteSecret` 与 `vault:*` IPC 注册。
 *  状态/能力经 deps 注入：getDb/saveDb/t/auditLog/vaultFile；可选 writeJsonAtomicFn 供单测。 */
const fsp = require('fs/promises');
const crypto = require('crypto');
const { SECRET_PATHS, writeJsonAtomic } = require('./util-lib.js');

function createVaultService(deps) {
  const {
    getDb, saveDb, t, auditLog, vaultFile,
    writeJsonAtomicFn = writeJsonAtomic,
  } = deps;

  const vault = { key: null, blob: null, data: { secrets: {} }, corrupt: false };

  /* [B01/R1-A-04] 区分 ENOENT（未初始化）与 JSON/结构损坏（corrupt=true）：损坏态绝不当作未初始化被静默覆盖 */
  async function vaultInit() {
    vault.key = null; vault.data = { secrets: {} };
    try {
      const parsed = JSON.parse(await fsp.readFile(vaultFile(), 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || typeof parsed.salt !== 'string' || typeof parsed.iv !== 'string' || typeof parsed.tag !== 'string' || typeof parsed.ct !== 'string') {
        vault.blob = null; vault.corrupt = true;
        auditLog('vault.corrupt', 'invalid-structure');
        return;
      }
      vault.blob = parsed; vault.corrupt = false;
    } catch (e) {
      vault.blob = null;
      vault.corrupt = !(e && e.code === 'ENOENT');
      if (vault.corrupt) auditLog('vault.corrupt', String(e && e.message || e));
    }
  }

  async function persistVault(saltB64, key, data) {
    const useKey = key || vault.key;
    if (!useKey) return;
    const useData = data || vault.data;
    const salt = saltB64 || (vault.blob ? vault.blob.salt : crypto.randomBytes(16).toString('base64'));
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', useKey, iv);
    const ct = Buffer.concat([cipher.update(JSON.stringify(useData), 'utf8'), cipher.final()]);
    const nextBlob = { salt, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') };
    /* [C-06] 原子写。 [F-13] 持久化失败必须向调用方上抛；[B01] 原子写成功后才提交内存 vault.blob */
    try {
      await writeJsonAtomicFn(vaultFile(), JSON.stringify(nextBlob));
      vault.blob = nextBlob;
      vault.corrupt = false;
    } catch (e) {
      console.warn('[LSM] vault persist failed:', e.message);
      auditLog('vault.persistFail', String(e.message || e));
      throw e;
    }
  }

  /* [S-11 深化] 凭据入库：把可优雅降级的 settings 凭据迁入 vault（${SECRET:路径} 引用）。
     排除锁定态即不可用的鉴权面（api.token/lan.token/federation.secret/pin*）。
     [F-02] 单源派生：MIGRATABLE = util-lib SECRET_PATHS 的可优雅降级子集（剔 api/lan/federation 三组），
     与脱敏/导入回写共用同一清单，杜绝三处手抄漂移。 */
  const MIGRATABLE_SECRETS = SECRET_PATHS.filter(p => !['api', 'lan', 'federation'].includes(p[0]));

  async function migrateCredentials() {
    const db = getDb();
    if (!vault.key) return { ok: false, error: t('va.locked') };
    let moved = 0;
    /* [B06/SOL-045] 事务式迁移：先收集候选引用并暂存密钥入 vault，persistVault 成功后才改写 db.settings；失败回滚 secrets 快照 */
    const prevSecrets = JSON.parse(JSON.stringify(vault.data.secrets || {}));
    const staged = [];
    for (const p of MIGRATABLE_SECRETS) {
      let o = db.settings;
      for (let i = 0; i < p.length - 1 && o; i++) o = o[p[i]];
      const last = p[p.length - 1];
      const v = o ? o[last] : undefined;
      if (v == null || v === '' || String(v).startsWith('${SECRET:')) continue;
      const name = p.join('.');
      vault.data.secrets[name] = String(v);
      staged.push({ o, last, ref: '${SECRET:' + name + '}' });
      moved++;
    }
    try { await persistVault(); } catch (err) {
      vault.data.secrets = prevSecrets;   /* 回滚内存 secrets 至迁移前快照；db.settings 未被触碰 */
      return { ok: false, error: String(err.message || err) };
    }   /* [F-13] */
    for (const s of staged) s.o[s.last] = s.ref;   /* 保险库已落盘后才写引用，杜绝悬空引用 */
    saveDb();
    auditLog('vault.migrate', String(moved));
    return { ok: true, moved };
  }

  function vaultLockZero() { if (vault.key) { try { vault.key.fill(0); } catch {} } vault.key = null; vault.data = { secrets: {} }; }

  async function setup({ password, allowCorruptBackup, allowReset } = {}) {
    if (!password) return { ok: false, error: 'password required' };
    /* [B01/R1-A-04] 损坏保险库默认拒绝 setup 覆盖；仅显式 allowCorruptBackup 时先复制原文件备份再重建 */
    if (vault.corrupt) {
      if (!allowCorruptBackup) { auditLog('vault.setupBlockedCorrupt', ''); return { ok: false, error: t('va.corruptProtected') }; }
      const bakFile = vaultFile() + '.corrupt-' + Date.now();
      try { await fsp.copyFile(vaultFile(), bakFile); } catch (err) { return { ok: false, error: String(err.message || err) }; }
      /* 事务式重建：备份复制成功后用局部候选 key/data 落盘，写成功才替换内存，失败 zero-fill 候选 key 并保留原状态 */
      const saltB = crypto.randomBytes(16).toString('base64');
      const candidateKey = crypto.scryptSync(String(password), Buffer.from(saltB, 'base64'), 32);
      const nextData = { secrets: {} };
      try { await persistVault(saltB, candidateKey, nextData); } catch (err) {
        try { candidateKey.fill(0); } catch {}
        return { ok: false, error: String(err.message || err) };
      }
      vaultLockZero();
      vault.key = candidateKey;
      vault.data = nextData;
      auditLog('vault.corruptRebuiltBackup', bakFile);
      auditLog('vault.setup', '');
      return { ok: true };
    }
    /* [N200 RA4] 忘记密码显式重置：仅在 allowReset===true 时对锁定正常库开放；先复制原密文为 .reset-backup-<ts>，
       再事务式以新 salt/key 与空 secrets 落盘（旧秘密不可恢复，原库备份保留供专业取证，不做伪解密承诺） */
    const isForgotReset = !!(vault.blob && !vault.key && allowReset === true);
    if (vault.blob && !vault.key && !isForgotReset) return { ok: false, error: t('va.locked') };
    if (isForgotReset) {
      try { await fsp.copyFile(vaultFile(), vaultFile() + '.reset-backup-' + Date.now()); }
      catch (err) { return { ok: false, error: String(err.message || err) }; }
    }
    /* 事务式设密：先用显式 salt/candidateKey/nextData 落盘，成功后才提交内存；失败 zero-fill 候选 key，原状态不变 */
    const salt = crypto.randomBytes(16).toString('base64');
    const candidateKey = crypto.scryptSync(String(password), Buffer.from(salt, 'base64'), 32);
    const nextData = isForgotReset ? { secrets: {} } : { secrets: Object.assign({}, (vault.data && vault.data.secrets) || {}) };
    try { await persistVault(salt, candidateKey, nextData); } catch (err) {
      try { candidateKey.fill(0); } catch {}
      return { ok: false, error: String(err.message || err) };
    }
    vaultLockZero();
    vault.key = candidateKey;
    vault.data = nextData;
    if (isForgotReset) auditLog('vault.forgotReset', '');
    auditLog('vault.setup', '');
    return { ok: true };
  }

  function unlock({ password } = {}) {
    if (vault.corrupt || !vault.blob) return { ok: false, error: t(vault.corrupt ? 'va.corruptProtected' : 'va.init') };
    try {
      const key = crypto.scryptSync(String(password ?? ''), Buffer.from(vault.blob.salt, 'base64'), 32);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(vault.blob.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(vault.blob.tag, 'base64'));
      const pt = Buffer.concat([decipher.update(Buffer.from(vault.blob.ct, 'base64')), decipher.final()]);
      if (vault.key) { try { vault.key.fill(0); } catch {} }
      vault.key = key; vault.data = JSON.parse(pt.toString('utf8'));
      if (!vault.data.secrets) vault.data.secrets = {};
      auditLog('vault.unlock', '');
      return { ok: true };
    } catch { return { ok: false, error: t('va.pwWrong') }; }
  }

  function lock() { vaultLockZero(); auditLog('vault.lock', ''); return { ok: true }; }

  async function setSecret({ name, value } = {}) {
    if (!vault.key) return { ok: false, error: t('va.locked') };
    if (!name) return { ok: false, error: t('va.errName') };
    const prevSecrets = Object.assign({}, vault.data.secrets);
    vault.data.secrets[name] = String(value ?? '');
    try { await persistVault(); } catch (err) {
      vault.data.secrets = prevSecrets;
      return { ok: false, error: String(err.message || err) };
    }   /* [F-13] */
    auditLog('vault.setSecret', name);
    return { ok: true };
  }

  async function deleteSecret({ name } = {}) {
    if (!vault.key) return { ok: false, error: t('va.locked') };
    const prevSecrets = Object.assign({}, vault.data.secrets);
    delete vault.data.secrets[name];
    try { await persistVault(); } catch (err) {
      vault.data.secrets = prevSecrets;
      return { ok: false, error: String(err.message || err) };
    }   /* [F-13] */
    auditLog('vault.delSecret', name);
    return { ok: true };
  }

  function resolveEnvValue(v) {
    return String(v ?? '').replace(/\$\{SECRET:([^}]+)\}/g, (all, name) =>
      (vault.key && vault.data.secrets[name] != null) ? vault.data.secrets[name] : '');
  }

  function registerIpc(ipcHandle) {     /* [N58] IPC 注册迁出 main.js */
    ipcHandle('vault:migrateCredentials', () => migrateCredentials());
    ipcHandle('vault:setup', (e, p) => setup(p));
    ipcHandle('vault:unlock', (e, p) => unlock(p));
    ipcHandle('vault:lock', () => lock());
    ipcHandle('vault:setSecret', (e, p) => setSecret(p));
    ipcHandle('vault:deleteSecret', (e, p) => deleteSecret(p));
  }

  return {
    vault, MIGRATABLE_SECRETS, vaultInit, persistVault, vaultLockZero, resolveEnvValue,
    migrateCredentials, setup, unlock, lock, setSecret, deleteSecret, registerIpc,
  };
}

module.exports = { createVaultService };
