/** [N32] 健康探针/自愈领域服务（自 main.js 迁出）：health transition/broadcast、探活（http/tcp/plugin）、
 *  定时探测代次守卫、waitReady、自动重启退避与稳定计数复位。
 *  主进程状态/回调经 deps 注入：send、getService(id)、getPlugins()、pluginCall(name,svc)、isRunning(id)、
 *  isQuitting()、t、ensureClusters(id)、pushLog(id,stream,text)、notifyEvent(...)、evalEventAlerts(...)、
 *  proposeAction(...)、stopServiceById(id)、launchServiceById(id)。
 *  IPC 注册与告警引擎等跨域逻辑仍留 main.js。 */
const net = require('net');
const { spawn } = require('child_process');
const { coerceProbePort } = require('./util-lib.js');

function createHealthService(deps) {
  const { send, getService, getPlugins, pluginCall, isRunning, isQuitting, t,
    ensureClusters, pushLog, notifyEvent, evalEventAlerts, proposeAction, stopServiceById, launchServiceById } = deps;
  /* [B11/SOL-104] 时间/定时器/网络依赖可选注入（默认运行时转发全局实现，生产行为不变且兼容测试覆盖全局 fetch/timers） */
  const fetchFn = typeof deps.fetchFn === 'function' ? deps.fetchFn : (...a) => globalThis.fetch(...a);
  const netConnect = typeof deps.netConnect === 'function' ? deps.netConnect : (opts) => net.connect(opts);
  const setIntervalFn = typeof deps.setIntervalFn === 'function' ? deps.setIntervalFn : (...a) => globalThis.setInterval(...a);
  const clearIntervalFn = typeof deps.clearIntervalFn === 'function' ? deps.clearIntervalFn : h => globalThis.clearInterval(h);
  const setTimeoutFn = typeof deps.setTimeoutFn === 'function' ? deps.setTimeoutFn : (...a) => globalThis.setTimeout(...a);
  const clearTimeoutFn = typeof deps.clearTimeoutFn === 'function' ? deps.clearTimeoutFn : h => globalThis.clearTimeout(h);
  const nowFn = typeof deps.nowFn === 'function' ? deps.nowFn : (typeof deps.now === 'function' ? deps.now : () => globalThis.Date.now());
  const healthState = new Map();
  const healthHistory = new Map();    /* id -> [{t,state}]，状态迁移才记 */
  function healthTransition(id, state) {
    const arr = healthHistory.get(id) || [];
    if (arr.length && arr[arr.length - 1].state === state) return;
    arr.push({ t: nowFn(), state });
    if (arr.length > 500) arr.splice(0, arr.length - 500);
    healthHistory.set(id, arr);
  }
  const healthTimers = new Map();
  const healthGen = new Map();       /* 每次 start/stop 递增：异步 tick 返回后代次不符即放弃，防停止/重启后复活 */
  const healthTimeouts = new Map();  /* 首次 1.5s 探测 setTimeout 句柄（原未跟踪，stop 后仍可触发） */
  const inFlightTokens = new Map();  /* [UC-025] id -> token：在途探针去重，慢探针未结束时周期 tick 不并发重叠 */
  function broadcastHealth() { send('service:health', Object.fromEntries(healthState)); }
  function runProbeCmd(cmd, timeoutMs = 8000) {   /* 插件 probeCmd 异步执行：原 spawnSync 可阻塞主进程事件循环最长 8s */
    return new Promise(resolve => {
      const file = process.platform === 'win32' ? 'cmd.exe' : 'sh';
      const args = process.platform === 'win32' ? ['/d', '/c', cmd] : ['-c', cmd];
      let done = false, timer = null;
      const fin = ok => { if (done) return; done = true; if (timer) clearTimeoutFn(timer); resolve(ok); };
      let child;
      try { child = spawn(file, args, { windowsHide: true, stdio: 'ignore' }); }
      catch { return resolve(false); }
      timer = setTimeoutFn(() => { try { child.kill(); } catch {} fin(false); }, timeoutMs);
      child.on('error', () => fin(false));
      child.on('exit', code => fin(code === 0));
    });
  }
  function probeOnce(svc) {
    return new Promise(resolve => {
      const h = svc.health || {};
      const port = coerceProbePort(h.port, 0);   /* [N208-B4] 探活端口 1–65535（含 80/443），非法/越界→0=不做探活 */
      if (!port) { resolve(false); return; }
      const p = (h.path || '/').startsWith('/') ? (h.path || '/') : '/' + (h.path || '/');
      if (h.type === 'http') {
        const ctrl = new AbortController();
        const to = setTimeoutFn(() => ctrl.abort(), 3000);
        fetchFn(`http://localhost:${port}${p}`, { signal: ctrl.signal, redirect: 'manual' })
          .then(res => { clearTimeoutFn(to); resolve(!!(res && res.ok)); })   /* [B04/SOL-012] 仅 2xx 判健康（redirect:manual 下 3xx/4xx/5xx 均 false） */
          .catch(() => { clearTimeoutFn(to); resolve(false); });
      } else if (h.type === 'tcp') {
        const s = netConnect({ host: 'localhost', port, timeout: 3000 });
        s.on('connect', () => { s.destroy(); resolve(true); });
        s.on('error', () => resolve(false));
        s.on('timeout', () => { s.destroy(); resolve(false); });
      } else if (h.type === 'plugin') {
        const st = (getPlugins() || []).find(x => x.name === h.pluginName);
        if (!st || st.status !== 'ok') return resolve(false);
        if (st.probeCmd) {
          runProbeCmd(st.probeCmd, 8000).then(ok => resolve(!!ok));
          return;
        }
        /* [B04/SOL-009] PluginSandbox.call 返回宿主信封 {id,ok,value}（保持其契约不变），健康判定严格解包；兼容测试注入原始布尔 */
        Promise.resolve(pluginCall(h.pluginName, svc))
          .then(v => resolve(v === true || !!(v && typeof v === 'object' && v.ok === true && v.value === true)))
          .catch(() => resolve(false));
      } else resolve(true);
    });
  }
  function startHealth(id) {
    const svc = getService(id);
    if (!svc || !svc.health || svc.health.type === 'none') return;
    const intervalMs = Math.max(2, Math.min(60, Number(svc.health.interval) || 5)) * 1000;
    const timeoutMs = Math.max(10, Math.min(3600, Number(svc.health.timeout) || 120)) * 1000;
    stopHealth(id, true);
    const gen = (healthGen.get(id) || 0) + 1;
    healthGen.set(id, gen);
    healthState.set(id, 'probing'); healthTransition(id, 'probing'); broadcastHealth();
    ensureClusters(id);
    const started = nowFn();
    const tick = async () => {
      if (gen !== healthGen.get(id)) return;   /* 过期代次 tick 不得误停新代次定时器 */
      if (!isRunning(id)) { stopHealth(id); return; }
      if (inFlightTokens.has(id)) return;      /* [UC-025] 已有在途探针：本次 tick 跳过，不并发再发 */
      const flightToken = {};
      inFlightTokens.set(id, flightToken);
      try {
        const ok = await probeOnce(svc);
        if (gen !== healthGen.get(id) || !isRunning(id)) return;
        if (ok) {
          healthState.set(id, 'ready'); healthTransition(id, 'ready'); broadcastHealth();
          pushLog(id, 'system', t('log.healthOk'));
          notifyEvent('ready', svc, t('hs.ready'));
          stopHealth(id, true);   /* [B04/SOL-025] silent=true 只停定时器，保留刚写入的 ready 状态 */
        } else if (nowFn() - started > timeoutMs) {
          healthState.set(id, 'timeout'); healthTransition(id, 'timeout'); broadcastHealth();
          pushLog(id, 'system', t('log.healthTimeout'));
          notifyEvent('healthTimeout', svc, t('hs.timeout'));
          stopHealth(id, true);   /* [N206/S5] silent=true 只停定时器，保留刚写入的 timeout（原非静默调用立即删除并转 off 覆盖 timeout） */
          evalEventAlerts('healthTimeout', svc);
          if (svc.type === 'docker') proposeAction('healthTimeout', id, 'docker-restart', {}, `健康超时：${svc.name}`).catch(() => {});
          const ar = svc.autoRestart;
          if (ar && ar.enabled && !isQuitting()) { internalArIds.add(id); try { stopServiceById(id); } finally { internalArIds.delete(id); } maybeAutoRestart(id, t('hs.timeout')); }
        }
      } finally {
        if (inFlightTokens.get(id) === flightToken) inFlightTokens.delete(id);   /* token 守卫：旧 tick finally 不删新代次占位 */
      }
    };
    healthTimers.set(id, setIntervalFn(tick, intervalMs));
    healthTimeouts.set(id, setTimeoutFn(tick, 1500));
  }
  function stopHealth(id, silent) {
    healthGen.set(id, (healthGen.get(id) || 0) + 1);
    inFlightTokens.delete(id);
    clearIntervalFn(healthTimers.get(id));
    healthTimers.delete(id);
    clearTimeoutFn(healthTimeouts.get(id));
    healthTimeouts.delete(id);
    if (!silent) { healthTransition(id, 'off'); healthState.delete(id); broadcastHealth(); }
  }
  function waitReady(id, timeoutMs) {
    return new Promise(resolve => {
      const t0 = nowFn();
      const timer = setIntervalFn(() => {
        if (healthState.get(id) === 'ready') { clearIntervalFn(timer); resolve(true); }
        else if (!isRunning(id) || nowFn() - t0 > timeoutMs) { clearIntervalFn(timer); resolve(false); }
      }, 500);
    });
  }
  /* ==================== 自愈 ==================== */
  const autoRestart = new Map();
  const internalArIds = new Set();   /* [B04/SOL-019] 自愈链内部触发的 stop/start 期间禁止清退避状态 */
  function cancelAutoRestart(id) {
    if (internalArIds.has(id)) return;
    const st = autoRestart.get(id);
    if (st) { clearTimeoutFn(st.timer); clearTimeoutFn(st.stabilityTimer); autoRestart.delete(id); }
  }
  function maybeAutoRestart(id, reason) {
    if (isQuitting()) return;
    const svc = getService(id);
    if (!svc || !svc.autoRestart || !svc.autoRestart.enabled || svc.archived) return;
    const cfg = svc.autoRestart;
    const max = Math.max(1, Math.min(10, Number(cfg.maxRetries) || 3));
    const base = Math.max(1, Math.min(600, Number(cfg.backoffSec) || 5));
    let st = autoRestart.get(id);
    if (!st) { st = { retries: 0, timer: null, stabilityTimer: null, gen: 0 }; autoRestart.set(id, st); }
    if (st.timer) clearTimeoutFn(st.timer);   /* [N208-B4] 重入先清旧挂起 timer 防双 timer 并行 */
    st.timer = null;
    if (st.retries >= max) {
      pushLog(id, 'system', t('log.arExhausted', { n: max }));
      notifyEvent('autoRestart', svc, t('log.arExhausted', { n: max }));
      return;
    }
    const delay = base * Math.pow(2, st.retries);
    st.retries++;
    st.gen = (st.gen || 0) + 1;
    const gen = st.gen;
    pushLog(id, 'system', t('log.arScheduled', { reason, n: st.retries, sec: delay }));
    notifyEvent('autoRestart', svc, t('log.arScheduledShort', { n: st.retries, sec: delay }));
    const handle = setTimeoutFn(() => {
      /* [B04/SOL-019] 自愈内部启动期间 health.cancelAutoRestart 被 internalArIds 屏蔽，即使上游
         launchServiceById 包装丢弃 opts 参数也不会重置 retries；60s 稳定清零仍由 armStability 承担 */
      const cur = autoRestart.get(id);
      if (!cur || cur.gen !== gen || cur.timer !== handle) return;   /* [N208-B4] 过期/已取消 timer 不拉起 */
      cur.timer = null;
      if (isQuitting()) return;
      internalArIds.add(id);
      let r;
      try { r = launchServiceById(id); } finally { internalArIds.delete(id); }
      /* [N208-B4] 拉起失败不放弃剩余重试，继续按指数退避排下一次直至 maxRetries 耗尽 */
      if (r && r.ok) armStability(id); else maybeAutoRestart(id, 'launch-failed-retry');
    }, delay * 1000);
    st.timer = handle;
  }
  function armStability(id) {
    const st = autoRestart.get(id) || { retries: 0, timer: null, stabilityTimer: null, gen: 0 };
    autoRestart.set(id, st);
    if (st.stabilityTimer) clearTimeoutFn(st.stabilityTimer);
    st.stabilityTimer = setTimeoutFn(() => {
      st.stabilityTimer = null;
      if (!isRunning(id) || !autoRestart.has(id)) return;
      const svc = typeof getService === 'function' ? getService(id) : null;
      const hasProbe = !!(svc && svc.health && svc.health.type && svc.health.type !== 'none');
      /* [N208-B4] 有探针服务必须健康 ready 才证明稳定（防进程假活超时重启循环清零 maxRetries）；无探针兼容原逻辑 */
      if (!hasProbe || healthState.get(id) === 'ready') {
        st.retries = 0;
        pushLog(id, 'system', t('log.arReset'));
      }
    }, 60000);
  }
  return { healthState, healthHistory, healthTimers, healthGen, healthTimeouts, autoRestart,
    healthTransition, broadcastHealth, runProbeCmd, probeOnce, startHealth, stopHealth, waitReady,
    cancelAutoRestart, maybeAutoRestart, armStability };
}

module.exports = { createHealthService };
