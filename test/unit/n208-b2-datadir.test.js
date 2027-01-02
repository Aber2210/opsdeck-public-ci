/** [N208-B2] 数据目录切换 P0 数据一致性四重缺陷闭环行为测试（真实临时目录，junction 清理先 unlink 链接本身） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { applyDataDirChange } = require('../../scripts/data-dir-lib.js');
const { createSettingsService } = require('../../scripts/settings-service.js');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTmp(tmp, links = []) {
  for (const link of links) {
    try { fs.unlinkSync(link); } catch {}
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

function setupCase(tmp, srcData) {
  const cur = path.join(tmp, 'current-ud');
  fs.mkdirSync(cur, { recursive: true });
  fs.writeFileSync(path.join(cur, 'data.json'), JSON.stringify(srcData || { version: 1, services: [{ id: 'src-svc' }], lastRunning: [] }), 'utf8');
  const ptrDir = path.join(tmp, 'sys-default');
  fs.mkdirSync(ptrDir, { recursive: true });
  const pointerFile = path.join(ptrDir, 'data-location.json');
  fs.writeFileSync(pointerFile, JSON.stringify({ version: 1, dataDir: path.join(tmp, 'prev-dir') }), 'utf8');
  return { cur, pointerFile, beforePtr: fs.readFileSync(pointerFile, 'utf8') };
}

function makeFsFailOn(failBaseName) {
  const fsImpl = Object.create(fs);
  fsImpl.copyFileSync = (src, dst, flags) => {
    if (path.basename(src) === failBaseName) {
      const e = new Error('EACCES: permission denied, copyfile ' + src);
      e.code = 'EACCES';
      throw e;
    }
    return fs.copyFileSync(src, dst, flags);
  };
  return fsImpl;
}

test('B2-1 saveDb 拒绝或返回 {ok:false} 时 fail-closed：不改指针、不重启、不复制生效', async () => {
  const tmp = mkTmp('n208-b2-savedb-');
  try {
    const { cur, pointerFile, beforePtr } = setupCase(tmp);
    let relaunches = 0;
    const r1 = await applyDataDirChange({
      spec: { action: 'set', path: path.join(tmp, 'dst-reject'), copyData: true, restart: true },
      currentDir: cur, resetDefaultDir: cur, pointerFile,
      saveDb: () => Promise.reject(new Error('ENOSPC: simulated disk full')),
      scheduleRelaunch: () => { relaunches++; },
    });
    assert.equal(r1.ok, false, 'saveDb reject 必须中止切换');
    assert.equal(fs.readFileSync(pointerFile, 'utf8'), beforePtr, 'saveDb reject 后原指针字节必须不变');
    assert.equal(relaunches, 0);

    // B1 之后 saveDb 即时落盘若因内部捕获返回 {ok:false}，同样不得继续切换
    const r2 = await applyDataDirChange({
      spec: { action: 'set', path: path.join(tmp, 'dst-not-ok'), copyData: true, restart: true },
      currentDir: cur, resetDefaultDir: cur, pointerFile,
      saveDb: () => Promise.resolve({ ok: false, error: 'atomic-write-failed' }),
      scheduleRelaunch: () => { relaunches++; },
    });
    assert.equal(r2.ok, false, 'saveDb 返回 {ok:false} 必须视为保存失败并中止');
    assert.equal(fs.readFileSync(pointerFile, 'utf8'), beforePtr);
    assert.equal(relaunches, 0);
  } finally { cleanupTmp(tmp); }
});

test('B2-2 白名单安全关键项（vault.lsm / cred-state.json / 子目录）任一复制失败均整体中止', async () => {
  for (const failName of ['vault.lsm', 'cred-state.json']) {
    const tmp = mkTmp('n208-b2-copy-');
    try {
      const { cur, pointerFile, beforePtr } = setupCase(tmp);
      fs.writeFileSync(path.join(cur, 'vault.lsm'), 'VAULT-BIN', 'utf8');
      fs.writeFileSync(path.join(cur, 'cred-state.json'), '{"pin":true}', 'utf8');
      let relaunches = 0;
      const dst = path.join(tmp, 'dst-' + failName);
      const r = await applyDataDirChange({
        spec: { action: 'set', path: dst, copyData: true, restart: true },
        currentDir: cur, resetDefaultDir: cur, pointerFile,
        saveDb: () => Promise.resolve(),
        scheduleRelaunch: () => { relaunches++; },
        fsImpl: makeFsFailOn(failName),
      });
      assert.equal(r.ok, false, failName + ' 复制失败必须中止切换，不得带 skipped 继续写指针: ' + JSON.stringify(r));
      assert.equal(fs.readFileSync(pointerFile, 'utf8'), beforePtr, failName + ' 失败时指针不得改变');
      assert.equal(relaunches, 0, failName + ' 失败时不得调度重启');
    } finally { cleanupTmp(tmp); }
  }

  const tmpDirFail = mkTmp('n208-b2-cpdir-');
  try {
    const { cur, pointerFile, beforePtr } = setupCase(tmpDirFail);
    fs.mkdirSync(path.join(cur, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(cur, 'plugins', 'p.js'), 'module.exports={};', 'utf8');
    const fsImpl = Object.create(fs);
    fsImpl.cpSync = (src, dst, o) => {
      if (path.basename(src) === 'plugins') throw new Error('EPERM cpSync plugins');
      return fs.cpSync(src, dst, o);
    };
    let relaunches = 0;
    const r = await applyDataDirChange({
      spec: { action: 'set', path: path.join(tmpDirFail, 'dst-dir'), copyData: true, restart: true },
      currentDir: cur, resetDefaultDir: cur, pointerFile,
      saveDb: () => Promise.resolve(), scheduleRelaunch: () => { relaunches++; }, fsImpl,
    });
    assert.equal(r.ok, false, '白名单目录复制失败同样必须 fail-closed');
    assert.equal(fs.readFileSync(pointerFile, 'utf8'), beforePtr);
    assert.equal(relaunches, 0);
  } finally { cleanupTmp(tmpDirFail); }
});

test('B2-3 目标 lastRunning 精确反映当前运行列表且保留 services；writeDbToDir 失败中止', async () => {
  const tmp = mkTmp('n208-b2-run-');
  try {
    const { cur, pointerFile } = setupCase(tmp, { version: 1, services: [{ id: 'stale-svc' }], lastRunning: [] });
    const dst = path.join(tmp, 'dst-run');
    const memDb = { version: 9, services: [{ id: 's1' }, { id: 's2' }], lastRunning: [] };
    let relaunches = 0;
    const r = await applyDataDirChange({
      spec: { action: 'set', path: dst, copyData: true, restart: true },
      currentDir: cur, resetDefaultDir: cur, pointerFile,
      saveDb: () => Promise.resolve(),
      writeDbToDir: async (dir) => { fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(memDb), 'utf8'); },
      getRunningIds: () => ['s1', 's2', 's1'],
      scheduleRelaunch: () => { relaunches++; },
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    const out = JSON.parse(fs.readFileSync(path.join(dst, 'data.json'), 'utf8'));
    assert.equal(out.version, 9);
    assert.deepEqual(out.services.map(s => s.id), ['s1', 's2'], 'writeDbToDir 写入的 services 必须原样保留');
    assert.deepEqual(out.lastRunning.slice().sort(), ['s1', 's2'], 'lastRunning 必须等于切换时真实运行服务 id 列表（去重）');

    // writeDbToDir reject：不得写指针、不得重启
    const ptrBefore = fs.readFileSync(pointerFile, 'utf8');
    const dst2 = path.join(tmp, 'dst-run-fail');
    const r2 = await applyDataDirChange({
      spec: { action: 'set', path: dst2, copyData: true, restart: true },
      currentDir: cur, resetDefaultDir: cur, pointerFile,
      saveDb: () => Promise.resolve(),
      writeDbToDir: () => Promise.reject(new Error('target disk readonly')),
      getRunningIds: () => ['s1'],
      scheduleRelaunch: () => { relaunches++; },
    });
    assert.equal(r2.ok, false, 'writeDbToDir reject 必须中止切换');
    assert.equal(fs.readFileSync(pointerFile, 'utf8'), ptrBefore);
    assert.equal(relaunches, 1, '全程仅第一次成功切换重启一次');
  } finally { cleanupTmp(tmp); }
});

test('B2-4 复制窗口内的新增内存数据与 beforeFinalFlush 写入的审计进入目标 data.json', async () => {
  const tmp = mkTmp('n208-b2-window-');
  try {
    const { cur, pointerFile } = setupCase(tmp, { version: 1, services: [{ id: 's1' }], audit: [{ action: 'old' }] });
    const dst = path.join(tmp, 'dst-window');
    // 模拟内存库：复制阶段拷的是源盘 v1 快照，切换期间内存新增了数据
    const memDb = { version: 5, services: [{ id: 's1' }], audit: [{ action: 'during-copy' }], liveField: 'window-value' };
    const calls = [];
    const r = await applyDataDirChange({
      spec: { action: 'set', path: dst, copyData: true, restart: true },
      currentDir: cur, resetDefaultDir: cur, pointerFile,
      saveDb: () => Promise.resolve(),
      beforeFinalFlush: (dir) => {
        calls.push('beforeFinalFlush');
        assert.equal(dir, dst);
        memDb.audit.unshift({ action: 'settings.dataDir', detail: 'set:' + dir });
      },
      writeDbToDir: async (dir) => {
        calls.push('writeDbToDir');
        fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(memDb), 'utf8');
      },
      getRunningIds: () => ['s1'],
      scheduleRelaunch: () => calls.push('relaunch'),
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(calls, ['beforeFinalFlush', 'writeDbToDir', 'relaunch'], '最终落盘与审计回调须在写指针/重启之前执行');
    const out = JSON.parse(fs.readFileSync(path.join(dst, 'data.json'), 'utf8'));
    assert.equal(out.liveField, 'window-value');
    assert.equal(out.audit[0].action, 'settings.dataDir');
    assert.equal(out.audit[1].action, 'during-copy');
    assert.deepEqual(out.lastRunning, ['s1']);
  } finally { cleanupTmp(tmp); }
});

test('B2-5 Windows junction / symlink 真实路径别名与父子嵌套拒绝，独立目录不误伤', async () => {
  const tmp = mkTmp('n208-b2-junc-');
  const links = [];
  try {
    const { cur, pointerFile, beforePtr } = setupCase(tmp);
    fs.writeFileSync(path.join(cur, 'vault.lsm'), 'V', 'utf8');
    const type = process.platform === 'win32' ? 'junction' : 'dir';

    const linkSame = path.join(tmp, 'link-same');
    fs.symlinkSync(cur, linkSame, type);
    links.push(linkSame);

    const linkParent = path.join(tmp, 'link-parent');
    fs.symlinkSync(tmp, linkParent, type);
    links.push(linkParent);

    let relaunches = 0;
    const base = { currentDir: cur, resetDefaultDir: cur, pointerFile, saveDb: () => Promise.resolve(), scheduleRelaunch: () => { relaunches++; } };

    const r1 = await applyDataDirChange({ ...base, spec: { action: 'set', path: linkSame, copyData: true, restart: true } });
    assert.equal(r1.ok, false, 'junction 指向 currentDir 本身时 copyData 必须拒绝');
    assert.match(String(r1.error || ''), /真实路径|父子/, '错误信息须说明真实路径相同或父子冲突');

    const viaParentSelf = path.join(linkParent, path.basename(cur));
    const r2 = await applyDataDirChange({ ...base, spec: { action: 'set', path: viaParentSelf, copyData: true, restart: true } });
    assert.equal(r2.ok, false, '经父目录 junction 别名回到 currentDir 必须拒绝');

    const viaParentChild = path.join(linkParent, path.basename(cur), 'child-in-junction');
    const r3 = await applyDataDirChange({ ...base, spec: { action: 'set', path: viaParentChild, copyData: true, restart: true } });
    assert.equal(r3.ok, false, '经 junction 落入 currentDir 子目录必须拒绝（防递归自复制）');

    assert.equal(fs.readFileSync(pointerFile, 'utf8'), beforePtr);
    assert.equal(relaunches, 0);
    assert.ok(!fs.existsSync(path.join(cur, 'child-in-junction')), '被拒绝的自复制目标不得在源目录内创建子目录');

    // 合法独立目录不受影响
    const okDst = path.join(tmp, 'independent-dst');
    const rOk = await applyDataDirChange({ ...base, spec: { action: 'set', path: okDst, copyData: true, restart: false } });
    assert.equal(rOk.ok, true, '独立目录正常切换不得被 canonical 校验误伤: ' + JSON.stringify(rOk));
  } finally { cleanupTmp(tmp, links); }
});

test('B2-6 后端并发互斥：进行中第二次调用立即拒绝且不复制不重启，结束后锁释放', async () => {
  const tmp = mkTmp('n208-b2-mutex-');
  try {
    const { cur, pointerFile } = setupCase(tmp);
    let releaseSave = null;
    const gate = new Promise(res => { releaseSave = res; });
    let relaunches1 = 0, relaunches2 = 0;
    const dst1 = path.join(tmp, 'dst-m1'), dst2 = path.join(tmp, 'dst-m2');

    const p1 = applyDataDirChange({
      spec: { action: 'set', path: dst1, copyData: true, restart: true },
      currentDir: cur, resetDefaultDir: cur, pointerFile,
      saveDb: () => gate,
      scheduleRelaunch: () => { relaunches1++; },
    });
    await new Promise(r => setTimeout(r, 0));

    const r2 = await applyDataDirChange({
      spec: { action: 'set', path: dst2, copyData: true, restart: true },
      currentDir: cur, resetDefaultDir: cur, pointerFile,
      scheduleRelaunch: () => { relaunches2++; },
    });
    assert.equal(r2.ok, false, '并发第二次切换必须立即返回 ok:false');
    assert.equal(fs.existsSync(path.join(dst2, 'data.json')), false, '并发拒绝的第二次调用不得执行复制');
    assert.equal(relaunches2, 0);

    releaseSave();
    const r1 = await p1;
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(relaunches1, 1);
    assert.equal(path.resolve(JSON.parse(fs.readFileSync(pointerFile, 'utf8')).dataDir), dst1);

    // finally 释放锁：后续调用仍可正常执行
    const dst3 = path.join(tmp, 'dst-m3');
    const r3 = await applyDataDirChange({
      spec: { action: 'set', path: dst3, copyData: false, restart: false },
      currentDir: cur, resetDefaultDir: cur, pointerFile,
      scheduleRelaunch: () => { throw new Error('restart:false must not relaunch'); },
    });
    assert.equal(r3.ok, true, '锁释放后后续切换必须正常执行');
  } finally { cleanupTmp(tmp); }
});

test('B2-7 settings-service 透传依赖且 settings.dataDir 审计随最终落盘写入新目录（仅一次）', async () => {
  const tmp = mkTmp('n208-b2-svc-');
  try {
    const { cur, pointerFile } = setupCase(tmp);
    const dst = path.join(tmp, 'dst-svc');
    const db = { version: 1, services: [{ id: 's1' }], settings: { language: 'zh-CN' }, audit: [] };
    const auditCalls = [];
    let relaunches = 0;
    const auditLog = (action, detail) => {
      auditCalls.push([action, detail]);
      db.audit.unshift({ action, detail });
      // 模拟真实 auditLog 的异步 150ms 旧目录延迟写：绝不影响最终目标目录已落盘内容
    };
    const svc = createSettingsService({
      getDb: () => db,
      saveDb: () => Promise.resolve(),
      t: k => k,
      auditLog,
      app: { getPath: p => (p === 'userData' ? cur : tmp) },
      dialog: {}, shell: { openPath() {}, openExternal() {} }, getAnyWin: () => null,
      iconsDir: () => path.join(cur, 'icons'), crashDir: () => path.join(cur, 'crash'),
      rebuildShortcuts: () => [], rebuildTray: () => {}, startMetricsServer: () => {}, startLanServer: () => {}, startApiServer: () => {},
      dataDir: {
        pointerFile, resetDefaultDir: cur,
        scheduleRelaunch: () => { relaunches++; },
        getRunningIds: () => ['s1'],
        writeDbToDir: async (dir) => { fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(db, null, 2), 'utf8'); },
      },
    });

    const r = await svc.saveSettings({ dataDir: { action: 'set', path: dst, copyData: true, restart: true } });
    assert.equal(r.ok, true, JSON.stringify(r));
    const targetDb = JSON.parse(fs.readFileSync(path.join(dst, 'data.json'), 'utf8'));
    assert.equal(auditCalls.length, 1, '成功切换只记录一次 settings.dataDir 审计，不得重复');
    assert.equal(auditCalls[0][0], 'settings.dataDir');
    assert.ok(Array.isArray(targetDb.audit) && targetDb.audit.some(a => a.action === 'settings.dataDir'), 'settings.dataDir 审计必须随 writeDbToDir 写入新目录 data.json，而非只写旧目录');
    assert.deepEqual(targetDb.lastRunning, ['s1']);

    // 失败时保持不写审计语义
    const rBad = await svc.saveSettings({ dataDir: { action: 'set', path: 'relative-not-abs', copyData: true, restart: true } });
    assert.equal(rBad.ok, false);
    assert.equal(auditCalls.length, 1, '切换失败不得新增 settings.dataDir 审计');
    assert.equal(relaunches, 1);
  } finally { cleanupTmp(tmp); }
});
test("N208-B2-COORD-1 协调者复核回归：copyData:false 绝不写库或覆盖目标已有 data.json，只切指针与重启", async () => {
  const fsx = require("fs"), osx = require("os"), pathx = require("path");
  const base = fsx.mkdtempSync(pathx.join(osx.tmpdir(), "n208-b2-nocopy-"));
  try {
    const cur = pathx.join(base, "cur"), dst = pathx.join(base, "dst");
    fsx.mkdirSync(cur, { recursive: true }); fsx.mkdirSync(dst, { recursive: true });
    fsx.writeFileSync(pathx.join(cur, "data.json"), JSON.stringify({ version: 9, services: [{ id: "s1", name: "cur-svc" }], lastRunning: [] }));
    const ptr = pathx.join(base, "ptr.json");
    let wCount = 0, rel = 0;
    const r = await applyDataDirChange({
      spec: { action: "set", path: dst, copyData: false, restart: true },
      currentDir: cur, resetDefaultDir: cur, pointerFile: ptr,
      saveDb: () => Promise.resolve(), scheduleRelaunch: () => { rel++; },
      writeDbToDir: async (d) => { wCount++; fsx.writeFileSync(pathx.join(d, "data.json"), JSON.stringify({ version: 9, services: [{ id: "SHOULD_NOT_COPY" }] })); },
      getRunningIds: () => ["s1"],
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(wCount, 0, "copyData:false 不得调用 writeDbToDir 把当前库写进新目录");
    assert.equal(fsx.existsSync(pathx.join(dst, "data.json")), false, "copyData:false 不生成目标 data.json（由新实例空库初始化）");
    assert.equal(rel, 1, "copyData:false 仍应正常调度重启");

    // 目标已存在自己的 data.json：copyData:false 不得覆盖其字节
    const existing = JSON.stringify({ version: 9, services: [{ id: "PRE_EXISTING" }] });
    fsx.writeFileSync(pathx.join(dst, "data.json"), existing);
    const r2 = await applyDataDirChange({
      spec: { action: "set", path: dst, copyData: false, restart: true },
      currentDir: cur, resetDefaultDir: cur, pointerFile: ptr,
      saveDb: () => Promise.resolve(), scheduleRelaunch: () => {},
      writeDbToDir: async (d) => { wCount++; fsx.writeFileSync(pathx.join(d, "data.json"), "{}"); },
      getRunningIds: () => ["s1"],
    });
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(wCount, 0);
    assert.equal(fsx.readFileSync(pathx.join(dst, "data.json"), "utf8"), existing, "目标已有 data.json 字节必须原样保留");
  } finally { fsx.rmSync(base, { recursive: true, force: true }); }
});

test("N208-B2-COORD-2 协调者复核回归：copyData:true 无 writeDbToDir 且源无 data.json 文件时 getRunningIds 不抛 ENOENT", async () => {
  const fsx = require("fs"), osx = require("os"), pathx = require("path");
  const base = fsx.mkdtempSync(pathx.join(osx.tmpdir(), "n208-b2-nofile-"));
  try {
    const cur = pathx.join(base, "cur"), dst = pathx.join(base, "dst");
    fsx.mkdirSync(cur, { recursive: true }); fsx.mkdirSync(dst, { recursive: true });
    const ptr = pathx.join(base, "ptr.json");
    const r = await applyDataDirChange({
      spec: { action: "set", path: dst, copyData: true, restart: true },
      currentDir: cur, resetDefaultDir: cur, pointerFile: ptr,
      saveDb: () => Promise.resolve(), scheduleRelaunch: () => {},
      getRunningIds: () => ["s1"],
    });
    assert.equal(r.ok, true, "无 data.json 文件时也不应因 lastRunning 读取失败而中止切换: " + JSON.stringify(r));
  } finally { fsx.rmSync(base, { recursive: true, force: true }); }
});
