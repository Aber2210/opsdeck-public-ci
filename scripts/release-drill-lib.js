'use strict';
/** 发布演练参数与策略纯函数（独立于 Electron 子进程，便于确定性单测） */
function parseDrillArgs(argv) {
  const out = { withDist: false };
  for (const a of (Array.isArray(argv) ? argv : [])) {
    if (a === '--with-dist') out.withDist = true;
    else throw new Error(`未知参数：${a}（仅支持 --with-dist）`);
  }
  return out;
}
module.exports = { parseDrillArgs };
