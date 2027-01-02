/** RB01 / UC-001（T2-012、CA-31）保险库持久化事务回归测试：
 *  setup 失败不得污染内存 vault.key / vault.data / vault.blob；setSecret / deleteSecret 写失败须回滚 secrets。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createVaultService } = require('../../scripts/vault-service.js');

function makeHarness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-rb01-vault-'));
  const file = path.join(dir, 'vault.lsm');
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const state = { failNextWrites: 0, failAllWrites: false, writes: 0, audit: [] };
  const deps = {
    getDb: () => ({ settings: {} }),
    saveDb: () => {},
    t: k => k,
    auditLog: (a, d) => state.audit.push([a, d]),
    vaultFile: () => file,
    writeJsonAtomicFn: async (f, txt) => {
      if (state.failAllWrites || state.failNextWrites > 0) {
        if (state.failNextWrites > 0) state.failNextWrites--;
        throw new Error('simulated disk full');
      }
      state.writes++;
      await fs.promises.writeFile(f, txt, 'utf8');
    },
  };
  const newSvc = async () => {
    const svc = createVaultService(deps);
    await svc.vaultInit();
    return svc;
  };
  return { dir, file, state, deps, newSvc };
}

async function withQuietWarn(fn) {
  const origWarn = console.warn;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = origWarn; }
}

test('RB01 Case 1: setup 重新设密写盘失败不污染 key/blob，后续 setSecret 后重启 pwA 可解锁且 pwB 不可用', async (t) => {
  const env = makeHarness(t);
  await withQuietWarn(async () => {
    const svc = await env.newSvc();
    assert.equal((await svc.setup({ password: 'pwA-123456' })).ok, true);
    assert.equal((await svc.setSecret({ name: 'A1', value: 'secret-v1' })).ok, true);
    const keyBeforeFail = svc.vault.key;
    const blobBeforeFail = svc.vault.blob;
    const diskBeforeFail = fs.readFileSync(env.file);

    env.state.failNextWrites = 1;
    const failedReSetup = await svc.setup({ password: 'pwB-789012' });
    assert.equal(failedReSetup.ok, false, '注入写盘失败的重新 setup 必须返回 ok:false');
    assert.equal(svc.vault.key, keyBeforeFail, '失败 setup 不得替换内存 vault.key');
    assert.equal(svc.vault.blob, blobBeforeFail, '失败 setup 不得提交内存 vault.blob');
    assert.ok(fs.readFileSync(env.file).equals(diskBeforeFail), '失败 setup 不得改变磁盘密文');

    /* 关键触发链：失败后一次无关正常写入，绝不能用错配 salt/key 覆写磁盘 */
    assert.equal((await svc.setSecret({ name: 'A2', value: 'secret-v2' })).ok, true);

    /* 锁定后本实例解锁验证 */
    svc.lock();
    assert.equal(svc.unlock({ password: 'pwB-789012' }).ok, false, '未提交的新密码 pwB 不应解锁');
    assert.equal(svc.unlock({ password: 'pwA-123456' }).ok, true, '失败重新 setup 后旧密码 pwA 必须仍可解锁');
    assert.equal(svc.resolveEnvValue('${SECRET:A1}'), 'secret-v1');
    assert.equal(svc.resolveEnvValue('${SECRET:A2}'), 'secret-v2');

    /* 模拟进程重启：全新实例读同一磁盘文件 */
    const fresh = await env.newSvc();
    assert.equal(fresh.unlock({ password: 'pwB-789012' }).ok, false, '重启后 pwB 不得解锁');
    const uOld = fresh.unlock({ password: 'pwA-123456' });
    assert.equal(uOld.ok, true, '重启后 pwA 必须能解锁保险库');
    assert.equal(fresh.resolveEnvValue('${SECRET:A1}'), 'secret-v1');
    assert.equal(fresh.resolveEnvValue('${SECRET:A2}'), 'secret-v2');

    /* 正向兼容控制：后续真正成功的重新 setup 仍保留既有 secrets 并换用新密码 */
    assert.equal((await fresh.setup({ password: 'pwC-345678' })).ok, true);
    fresh.lock();
    assert.equal(fresh.unlock({ password: 'pwA-123456' }).ok, false);
    assert.equal(fresh.unlock({ password: 'pwC-345678' }).ok, true);
    assert.equal(fresh.resolveEnvValue('${SECRET:A1}'), 'secret-v1');
    assert.equal(fresh.resolveEnvValue('${SECRET:A2}'), 'secret-v2');
  });
});

test('RB01 Case 1b: 首次 setup 写盘失败保持锁定未初始化；corrupt 备份重建失败不破坏内存与 corrupt 保护', async (t) => {
  const env = makeHarness(t);
  await withQuietWarn(async () => {
    const svc = await env.newSvc();
    env.state.failAllWrites = true;
    assert.deepEqual(await svc.setup({ password: 'pw-init' }), { ok: false, error: 'simulated disk full' });
    assert.equal(svc.vault.key, null, '首次 setup 失败后 vault.key 必须为 null（不得伪解锁）');
    assert.deepEqual(svc.vault.data, { secrets: {} });
    assert.equal(svc.vault.blob, null);
    assert.equal(fs.existsSync(env.file), false, '首次 setup 写失败不应产生保险库文件');

    env.state.failAllWrites = false;
    assert.equal((await svc.setup({ password: 'pw-init' })).ok, true);
    assert.equal((await svc.setSecret({ name: 'KEEP', value: 'keep-val' })).ok, true);

    /* 模拟已解锁内存状态下文件损坏被标记 corrupt：失败重建不得清空内存 key/secrets */
    fs.appendFileSync(env.file, 'CORRUPT');
    svc.vault.corrupt = true;
    const prevKey = svc.vault.key;
    env.state.failAllWrites = true;
    const rFail = await svc.setup({ password: 'pw-new', allowCorruptBackup: true });
    assert.equal(rFail.ok, false);
    assert.equal(svc.vault.key, prevKey, 'corrupt 重建失败不得改变原 vault.key');
    assert.equal(svc.resolveEnvValue('${SECRET:KEEP}'), 'keep-val', 'corrupt 重建失败不得清空内存 secrets');
    assert.equal(svc.vault.corrupt, true, 'corrupt 重建失败不得清除 corrupt 标志');

    env.state.failAllWrites = false;
    const rOk = await svc.setup({ password: 'pw-new', allowCorruptBackup: true });
    assert.equal(rOk.ok, true);
    assert.equal(svc.vault.corrupt, false);
    assert.deepEqual(svc.vault.data.secrets, {}, 'corrupt 重建成功应为全新空 secrets');
    svc.lock();
    assert.equal(svc.unlock({ password: 'pw-new' }).ok, true);
  });
});

test('RB01 Case 2: setSecret 写盘失败回滚内存 secrets，后续成功写入不会顺带提交失败值', async (t) => {
  const env = makeHarness(t);
  await withQuietWarn(async () => {
    const svc = await env.newSvc();
    assert.equal((await svc.setup({ password: 'pw-set-123' })).ok, true);
    assert.equal((await svc.setSecret({ name: 'BAR', value: 'bar-old' })).ok, true);

    env.state.failNextWrites = 1;
    assert.deepEqual(await svc.setSecret({ name: 'FOO', value: 'foo-uncommitted' }), { ok: false, error: 'simulated disk full' });
    assert.equal(svc.resolveEnvValue('${SECRET:FOO}'), '', '写失败的 FOO 不得留在内存可解析');
    assert.equal(svc.resolveEnvValue('${SECRET:BAR}'), 'bar-old');

    env.state.failNextWrites = 1;
    assert.equal((await svc.setSecret({ name: 'BAR', value: 'bar-uncommitted' })).ok, false);
    assert.equal(svc.resolveEnvValue('${SECRET:BAR}'), 'bar-old', '覆盖写失败后内存应回滚为旧值');

    assert.equal((await svc.setSecret({ name: 'OTHER', value: 'other-ok' })).ok, true);
    const fresh = await env.newSvc();
    assert.equal(fresh.unlock({ password: 'pw-set-123' }).ok, true);
    assert.equal(fresh.resolveEnvValue('${SECRET:FOO}'), '', '重启后不得看到写失败的 FOO');
    assert.equal(fresh.resolveEnvValue('${SECRET:BAR}'), 'bar-old');
    assert.equal(fresh.resolveEnvValue('${SECRET:OTHER}'), 'other-ok');
  });
});

test('RB01 Case 3: deleteSecret 写盘失败回滚内存删除，内存与磁盘均保留该密钥', async (t) => {
  const env = makeHarness(t);
  await withQuietWarn(async () => {
    const svc = await env.newSvc();
    assert.equal((await svc.setup({ password: 'pw-del-123' })).ok, true);
    assert.equal((await svc.setSecret({ name: 'FOO', value: 'foo-keep' })).ok, true);
    const diskBefore = fs.readFileSync(env.file);

    env.state.failNextWrites = 1;
    assert.deepEqual(await svc.deleteSecret({ name: 'FOO' }), { ok: false, error: 'simulated disk full' });
    assert.equal(svc.resolveEnvValue('${SECRET:FOO}'), 'foo-keep', '删除失败后内存 FOO 必须仍可解析');
    assert.ok(fs.readFileSync(env.file).equals(diskBefore), '删除失败后磁盘密文不应改变');

    const fresh = await env.newSvc();
    assert.equal(fresh.unlock({ password: 'pw-del-123' }).ok, true);
    assert.equal(fresh.resolveEnvValue('${SECRET:FOO}'), 'foo-keep', '重启后磁盘 FOO 仍存在');

    assert.equal((await fresh.deleteSecret({ name: 'FOO' })).ok, true);
    assert.equal(fresh.resolveEnvValue('${SECRET:FOO}'), '');
  });
});
