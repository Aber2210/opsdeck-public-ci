/** [N36] 智能分析/LLM 对话领域服务（自 main.js 迁出）：会话缓存、上下文构建（含脱敏开关）、
 *  会话持久化、LLM 流式/非流式对话与诊断建议提案、会话重置。
 *  主进程状态/回调经 deps 注入：getDb()、ensureClusters(id)、logBuf、stripAnsi(s)、redactText(s)、
 *  sanitizeDeep(obj)、isValidServiceId(id)、t(key,params)、resolveEnvValue(v)、outboundOk(url)、
 *  extractLsmAction(text)、proposeAction(source,serviceId,action,args,reason)、send(ch,payload)、
 *  writeJsonAtomic(file,text)、analysisDir()。
 *  IPC 注册（analysis:get / analysis:llm / analysis:llmReset）已迁入本文件 registerIpc（main.js 调用 analysisSvc.registerIpc）。 */   /* [B09/SOL-122] */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { isLoopbackHost } = require('./safe-url-lib.js');

function createAnalysisService(deps) {
  const { getDb, ensureClusters, logBuf, stripAnsi, redactText, sanitizeDeep, isValidServiceId, t,
    resolveEnvValue, outboundOk, extractLsmAction, proposeAction, send, writeJsonAtomic, analysisDir,
    fetchFn = (...a) => fetch(...a) } = deps;
  const llmSessions = new Map();   // serviceId -> [{role, content}]
  const llmRedact = s => (((getDb().settings || {}).llm || {}).redact !== false ? redactText(String(s ?? '')) : String(s ?? ''));   /* [B05/SOL-079] 多轮追问/历史同用脱敏单源 */

  function buildLlmContext(svc) {
    const db = getDb();
    const red = ((db.settings || {}).llm || {}).redact !== false;
    const m = ensureClusters(svc.id);
    const clusters = [...m.values()].sort((a, b) => b.count - a.count).slice(0, 8);
    const recentErr = ((logBuf.get(svc.id) && logBuf.get(svc.id).toArray()) || []).filter(x => x.stream === 'stderr').slice(-30).map(x => stripAnsi(x.text)).join('\n');
    const cmdStr = (svc.commands || []).filter(c => c.enabled !== false).map(c => c.cmd).join(' && ');
    const R = s => red ? redactText(s) : String(s);
    const fillTpl = (tpl, map) => Object.entries(map).reduce((s, [k, v]) => s.split('{' + k + '}').join(String(v)), String(tpl));
    /* [B11/SOL-127] LLM prompt 模板迁入 i18n-strings.json（an.llmPrompt），随主进程语言自动中/英切换 */
    return fillTpl(t('an.llmPrompt'), {
      name: svc.name, type: svc.type, cmd: R(cmdStr),
      clusters: clusters.map((c, i) => `${i + 1}. [x${c.count}] ${R(c.sample.slice(0, 160))}`).join('\n') || t('an.noClusters'),
      stderr: R(recentErr.slice(0, 4000)) || t('an.noLogs'),
    });
  }
  function llmFile(id) { return path.join(analysisDir(), id + '-chat.json'); }
  function llmLoad(id) {
    if (llmSessions.has(id)) return llmSessions.get(id);
    let h = [];
    try { h = JSON.parse(fs.readFileSync(llmFile(id), 'utf8')); if (!Array.isArray(h)) h = []; } catch {}
    llmSessions.set(id, h.filter(m => m && m.role && typeof m.content === 'string').slice(-12));
    return llmSessions.get(id);
  }
  function llmSave(id) { writeJsonAtomic(llmFile(id), JSON.stringify((llmSessions.get(id) || []).slice(-12))).catch(e => console.warn('[LSM] llm 会话保存失败:', e.message)); }
  async function llmChat(p) {
    const { serviceId, message } = sanitizeDeep(p) || {};
    const db = getDb();
    const svc = db.services.find(s => s.id === serviceId);
    const cfg = (db.settings || {}).llm || {};
    if (!svc) return { ok: false, error: t('err.svcNotFound') };
    if (!cfg.endpoint) return { ok: false, error: t('llm.errEndpoint') };
    const key = resolveEnvValue(cfg.apiKey || '');
    let epHost = '';
    try { epHost = new URL(String(cfg.endpoint)).hostname; } catch { epHost = ''; }
    const isLocal = isLoopbackHost(epHost);   /* [N208-B6B] 精确 hostname 判定：query/路径含 localhost 的外域不算本地 */
    const allowLoopbackOut = isLocal && cfg.allowLoopback !== false;
    if (!key && !isLocal) return { ok: false, error: t('llm.errKey') };
    let hist = llmLoad(serviceId);
    const incoming = message ? llmRedact(String(message)).slice(0, 4000) : null;   /* [B05/SOL-079] 追问先脱敏再入历史与请求 */
    while (hist.length >= 12) hist.shift();
    while (hist.length && hist.reduce((a, m) => a + m.content.length, 0) + (incoming ? incoming.length : 0) > 8000) hist.shift();
    if (incoming) hist.push({ role: 'user', content: incoming });
    const messages = [{ role: 'user', content: buildLlmContext(svc) }, ...hist.map(m => Object.assign({}, m, { content: llmRedact(m.content) }))];   /* [B05/SOL-079] 旧持久化历史二次脱敏防回读外发 */
    const wantStream = cfg.stream !== false;
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = 'Bearer ' + key;
    if (!outboundOk(cfg.endpoint, { allowLoopback: allowLoopbackOut })) return { ok: false, error: t('err.llmUrlDenied') };   /* [R309]（校验前移：拒绝时不创建悬挂定时器） */
    const ctrl = new AbortController();
    /* [UC-069] 响应头到达后不撤超时：改为流式读取空闲看门狗，每次收到新 chunk 重置；finally 统一清理防泄漏 */
    const streamIdleMs = Number(deps.llmStreamTimeoutMs) > 0 ? Number(deps.llmStreamTimeoutMs) : 120000;
    const bodyTimeoutMs = Number(deps.llmTimeoutMs) > 0 ? Number(deps.llmTimeoutMs) : 30000;
    let timer = null, readerRef = null;
    const timeoutErr = new Error('LLM timeout');
    timeoutErr.name = 'AbortError';
    let rejectTimeout;
    const timeoutPromise = new Promise((_, rej) => { rejectTimeout = rej; });
    timeoutPromise.catch(() => {});   /* 正常完成后定时器已清，兜底防未处理拒绝 */
    const resetTimer = (ms = (wantStream ? streamIdleMs : bodyTimeoutMs)) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        try { ctrl.abort(); } catch {}
        if (readerRef) { try { Promise.resolve(readerRef.cancel()).catch(() => {}); } catch {} }
        rejectTimeout(timeoutErr);
      }, ms);
    };
    resetTimer(wantStream ? streamIdleMs : bodyTimeoutMs);
    try {
      const fetchInit = {
        method: 'POST', headers,
        body: JSON.stringify({ model: cfg.model || 'gpt-4o-mini', temperature: 0.2, messages, stream: wantStream }),
        signal: ctrl.signal,
      };
      if (allowLoopbackOut) fetchInit.allowLoopback = true;
      const res = await Promise.race([fetchFn(cfg.endpoint, fetchInit), timeoutPromise]);
      if (!res.ok) return { ok: false, error: 'HTTP ' + res.status };
      const ct = String(res.headers.get('content-type') || '');
      if (wantStream && res.body && ct.includes('text/event-stream')) {
        let full = '', buf = '';
        const reader = res.body.getReader();
        readerRef = reader;
        const dec = new TextDecoder();
        for (;;) {
          resetTimer(streamIdleMs);
          const { done, value } = await Promise.race([reader.read(), timeoutPromise]);
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') continue;
            try {
              const delta = ((JSON.parse(data).choices || [{}])[0].delta || {}).content || '';
              if (delta) { full += delta; send('llm:chunk', { serviceId, delta }); }
            } catch {}
          }
        }
        if (!full) return { ok: false, error: t('llm.errResp') };
        hist.push({ role: 'assistant', content: full });
        llmSessions.set(serviceId, hist); llmSave(serviceId);
        const sug = extractLsmAction(full);
        if (sug) proposeAction('llm', sug.serviceId || serviceId, sug.action, { port: sug.port }, t('an.llmSuggestReason')).catch(() => {});
        return { ok: true, text: full, streamed: true };
      }
      resetTimer(bodyTimeoutMs);
      const j = await Promise.race([res.json(), timeoutPromise]);
      const text = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
      if (!text) return { ok: false, error: t('llm.errResp') };
      hist.push({ role: 'assistant', content: String(text) });
      llmSessions.set(serviceId, hist); llmSave(serviceId);
      const sug = extractLsmAction(text);
      if (sug) proposeAction('llm', sug.serviceId || serviceId, sug.action, { port: sug.port }, t('an.llmSuggestReason')).catch(() => {});
      return { ok: true, text: String(text), streamed: false };
    } catch (e2) {
      return { ok: false, error: e2.name === 'AbortError' ? t('llm.errTimeout') : llmRedact(String(e2 && e2.message || e2)) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  function llmReset(serviceId) {
    const id = String(serviceId || '');
    llmSessions.delete(id);
    /* [R3-A-02] id 守卫：llmFile 按 id 裸拼 analysis/<id>-chat.json，非法 id 可 ..\ 逃逸删 */
    if (isValidServiceId(id)) fsp.unlink(llmFile(id)).catch(() => {});
    return { ok: true };
  }

  function getClusters(serviceId) {     /* [N57] 聚类查询 IPC 迁出 main.js（含 [R3-A-02] id 守卫） */
    if (!isValidServiceId(serviceId)) return { ok: true, clusters: [] };
    const m = ensureClusters(String(serviceId));
    const clusters = [...m.values()].sort((a, b) => b.count - a.count).slice(0, 20);
    return { ok: true, clusters };
  }
  function registerIpc(ipcHandle) {     /* [N57] IPC 注册迁出 main.js */
    ipcHandle('analysis:get', (e, p) => getClusters(p && typeof p === 'object' ? p.serviceId : p));
    ipcHandle('analysis:llm', (e, p) => llmChat(p));
    ipcHandle('analysis:llmReset', (e, { serviceId }) => llmReset(serviceId));
  }

  return { llmSessions, buildLlmContext, llmFile, llmLoad, llmSave, llmChat, llmReset, getClusters, registerIpc };
}

module.exports = { createAnalysisService };
