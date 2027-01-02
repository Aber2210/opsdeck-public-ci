'use strict';
/** [v14.3 + N208-B7/M-P2-12] quorum 复核流程化：证据判据纯函数 + 真实 userData 数据文件解析（data-location.json dataDir 指针）与 CLI。
 *  本文件位于发布导出集内：仅可 require Node 内置模块（fs/path/os），禁止 require 本地相对模块。 */
const fs = require('fs');
const os = require('os');
const path = require('path');

function quorumReviewCore(stats, daysCollected) {
  if (!stats || !daysCollected || daysCollected < 90) return 'insufficient';
  if ((stats.conflicts || 0) > 10) return 'review';
  return 'hold';
}
const LABEL = { insufficient: '证据不足（<90 天或无数据）——维持暂缓，不视为零冲突',
  review: '真实冲突高频——进入 15.0 实装评审', hold: '数据充分且冲突低——维持暂缓' };

function resolveQuorumDataFile({ explicitPath = '', env = process.env, platform = process.platform, homeDir = os.homedir(), existsSyncImpl = fs.existsSync, readFileSyncImpl = fs.readFileSync } = {}) {
  if (explicitPath && String(explicitPath).trim()) {
    const abs = path.resolve(String(explicitPath));
    const ok = !!existsSyncImpl(abs);
    return { filePath: ok ? abs : null, searched: [abs], source: ok ? 'explicit' : 'none' };
  }
  let appDataRoot;
  if (platform === 'win32') appDataRoot = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
  else if (platform === 'darwin') appDataRoot = path.join(homeDir, 'Library', 'Application Support');
  else appDataRoot = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');

  const sysDefaultDir = path.join(appDataRoot, 'OpsDeck');
  const searched = [];
  const candidates = [];

  // ① 自定义数据目录指针：data-location.json 的 dataDir 字段
  const ptrFile = path.join(sysDefaultDir, 'data-location.json');
  if (existsSyncImpl(ptrFile)) {
    searched.push(ptrFile);
    try {
      const ptr = JSON.parse(readFileSyncImpl(ptrFile, 'utf8'));
      if (ptr && typeof ptr.dataDir === 'string' && ptr.dataDir.trim()) {
        candidates.push({ filePath: path.resolve(ptr.dataDir.trim(), 'data.json'), source: 'pointer' });
      }
    } catch {}
  }
  // ② 系统默认数据目录
  candidates.push({ filePath: path.join(sysDefaultDir, 'data.json'), source: 'default' });
  // ③ 旧版目录（绝不读 ~/.local-service-manager）
  candidates.push({ filePath: path.join(appDataRoot, 'local-service-manager', 'data.json'), source: 'legacy' });
  if (platform === 'win32') candidates.push({ filePath: path.join(appDataRoot, 'Local Service Manager', 'data.json'), source: 'legacy' });

  const seen = new Set();
  for (const c of candidates) {
    const abs = path.resolve(c.filePath);
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (searched.indexOf(abs) < 0) searched.push(abs);
    if (existsSyncImpl(abs)) return { filePath: abs, searched: searched.slice(), source: c.source };
  }
  return { filePath: null, searched, source: 'none' };
}

function readQuorumStats(filePath, { now = Date.now(), readFileSyncImpl = fs.readFileSync } = {}) {
  try {
    const db = JSON.parse(readFileSyncImpl(filePath, 'utf8'));
    const st = (db && db.fedLeaseStats) || null;
    const firstAt = st && (st.firstAt || st.lastAt);
    const days = firstAt ? Math.floor((now - firstAt) / 86400000) : 0;
    return { stats: st, days };
  } catch (e) {
    return { stats: null, days: 0, error: String((e && e.message) || e) };
  }
}

function main(argv = process.argv.slice(2)) {
  const di = argv.indexOf('--data');
  const positional = argv.find(a => typeof a === 'string' && !a.startsWith('--') && argv[argv.indexOf(a) - 1] !== '--data');
  const explicitPath = (di >= 0 && argv[di + 1] ? argv[di + 1] : '') || positional || '';
  const r = resolveQuorumDataFile({ explicitPath });
  let stats = null, days = 0;
  if (!r.filePath) {
    console.log('[quorum-review] 未找到用户数据文件（按无数据处理，不等于零冲突）。已查找：');
    for (const p of r.searched) console.log('  - ' + p);
  } else {
    console.log('[quorum-review] 数据源文件：' + r.filePath);
    const rs = readQuorumStats(r.filePath);
    stats = rs.stats; days = rs.days;
    if (rs.error) console.log('[quorum-review] 数据文件读取/解析失败（按无数据处理）：' + rs.error);
  }
  const verdict = quorumReviewCore(stats, days);
  console.log(`[quorum-review] verdict=${verdict}`);
  console.log(`  冲突累计：${stats ? stats.conflicts : '无数据（≠0）'} · 采集天数：${days}`);
  console.log(`  结论：${LABEL[verdict]}`);
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
module.exports = { quorumReviewCore, LABEL, resolveQuorumDataFile, readQuorumStats, main };
