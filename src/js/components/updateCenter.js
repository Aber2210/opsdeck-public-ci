/** [N169] 更新中心前端组件（严格对照用户 5 张参考图与契约快照；纯模型 + 差量 DOM 渲染，所有动态文本 textContent 防 XSS）
 *  纯函数模型导出便于无浏览器单测；initUpdateCenter 支持依赖注入（doc/win/api/toastFn）便于 Node 桩测试与 E2E 钩子。
 */
import { toast as defaultToast } from '../ui.js';

export function formatVersionTag(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  return /^[vV]/.test(s) ? s : 'v' + s;
}

export function badgeDescriptor(snap) {
  if (!snap || !snap.badgeVisible) return { kind: 'none', label: '' };
  if (snap.state === 'downloading') return { kind: 'spinner', label: '' };
  if (snap.state === 'available' || snap.state === 'ready') return { kind: 'pill', label: 'Update' };
  return { kind: 'none', label: '' };
}

export function hoverCardModel(snap) {
  const s = snap || {};
  const tag = formatVersionTag(s.version);
  const sections = (Array.isArray(s.notesSections) ? s.notesSections : [])
    .map(sec => ({ title: String((sec && sec.title) || 'Release Notes'), items: (Array.isArray(sec && sec.items) ? sec.items : []).map(x => String(x)).filter(Boolean) }))
    .filter(sec => sec.items.length > 0);
  return {
    title: tag ? `${tag} Release Notes` : 'Release Notes',
    dateText: s.dateText || '',
    sections,
  };
}

export function dialogModel(snap, mode) {
  const s = snap || {};
  const tag = formatVersionTag(s.version);
  const base = {
    mode,
    dateText: s.dateText || '',
    autoLabel: 'Automatically download and install updates next time',
    autoChecked: !!s.autoDownload,
    progressTitle: 'Download progress',
    progressLabel: '',
    percent: 0,
    indeterminate: false,
    errorText: s.error || '',
  };
  if (mode === 'details') {
    return Object.assign({}, base, {
      headingLabel: 'New version', versionText: tag, suffixText: '', plainTitle: `New version ${tag}`,
      showCheckbox: true, showProgress: false,
      leftButtons: [{ id: 'github', label: 'GitHub' }, { id: 'skip', label: 'Skip this version' }],
      rightButtons: [{ id: 'later', label: 'Later' }, { id: 'download', label: 'Download update', primary: true }],
    });
  }
  if (mode === 'progress') {
    const p = s.progress || {};
    return Object.assign({}, base, {
      headingLabel: 'Downloading', versionText: tag, suffixText: '', plainTitle: `Downloading ${tag}`,
      showCheckbox: false, showProgress: true,
      progressLabel: p.label || '0.0MB', percent: Number(p.percent) || 0, indeterminate: !!p.indeterminate, errorText: '',
      leftButtons: [],
      rightButtons: [{ id: 'bg', label: 'Download in background' }, { id: 'cancel', label: 'Cancel download' }],
    });
  }
  if (mode === 'ready') {
    return Object.assign({}, base, {
      headingLabel: '', versionText: tag, suffixText: 'is ready', plainTitle: `${tag} is ready`,
      showCheckbox: false, showProgress: false,
      leftButtons: [],
      rightButtons: [{ id: 'later', label: 'Later' }, { id: 'restart', label: 'Restart to update', primary: true }],
    });
  }
  return null;
}

/** [N208-B3] 手动更新结果 toast 去重判定：
 *  设置页 centerCheckUpdate({manual:true}) 由 app-actions-core 依据 IPC 返回值弹唯一 toast，故带 source:'center-ipc' 时本组件不弹；
 *  托盘等主进程直接触发的手动检查（无 center-ipc 标记）仍由本组件对 hub-manual-result 给一次 toast 反馈。 */
export function shouldToastOnUpdateEvent(d) {
  if (!d || typeof d !== 'object') return false;
  if (d.event === 'hub-action-error') return true;
  if (d.event !== 'hub-manual-result' || !d.snapshot) return false;
  return d.source !== 'center-ipc';
}

/** 纯函数：弹窗视图迁移规则（与按钮显示状态解耦，保证后台下载不强行弹窗） */
export function nextModalView(prevView, prevState, snap, eventKind) {
  if (eventKind === 'manual') {
    return snap && snap.state === 'available' ? 'details' : prevView;
  }
  if (eventKind === 'open') {
    if (snap && snap.state === 'downloading') return 'progress';
    if (snap && snap.state === 'ready') return 'ready';
    if (snap && snap.state === 'available') return 'details';
    return prevView;
  }
  // eventKind === 'state'
  if (!snap) return prevView;
  if (prevState === 'downloading' && snap.state === 'ready') return 'ready';
  if (prevView === 'progress' && snap.state === 'available') return 'details';
  if (snap.state === 'idle') return null;
  return prevView;
}

function el(doc, tag, className, text) {
  const n = doc.createElement(tag);
  if (className) n.className = className;
  if (text != null) n.textContent = String(text);
  return n;
}

const BTN_I18N = { github: 'uc.btnGithub', skip: 'uc.btnSkip', later: 'uc.btnLater', download: 'uc.btnDownload', bg: 'uc.btnBg', cancel: 'uc.btnCancel', restart: 'uc.btnRestart' };
function makeTr(opts) {
  const tr = opts.tr || null;
  return (key, def, params) => {
    if (tr) {
      const r = tr(key, params);
      if (r && r !== key) return String(r);
    }
    let s = String(def);
    if (params) for (const [k, v] of Object.entries(params)) s = s.split('{' + k + '}').join(String(v));
    return s;
  };
}
function localizeDialogModel(m, say) {
  if (!m) return m;
  const mapBtns = list => (Array.isArray(list) ? list : []).map(b => Object.assign({}, b, { label: say(BTN_I18N[b.id] || 'uc.btnLater', b.label) }));
  return Object.assign({}, m, {
    autoLabel: say('uc.autoLabel', m.autoLabel), progressTitle: say('uc.progressTitle', m.progressTitle),
    headingLabel: m.mode === 'ready' ? m.headingLabel : say(m.mode === 'details' ? 'uc.headingNew' : 'uc.headingDownloading', m.headingLabel),
    suffixText: m.mode === 'ready' ? say('uc.readySuffix', m.suffixText) : m.suffixText,
    plainTitle: m.mode === 'details' ? say('uc.plainNew', m.plainTitle, { v: m.versionText })
      : m.mode === 'progress' ? say('uc.plainDownloading', m.plainTitle, { v: m.versionText })
      : say('uc.plainReady', m.plainTitle, { v: m.versionText }),
    leftButtons: mapBtns(m.leftButtons), rightButtons: mapBtns(m.rightButtons),
  });
}

export function initUpdateCenter(opts = {}) {
  const doc = opts.doc || document;
  const win = opts.win || window;
  const apiObj = opts.api || (win && win.api) || window.api;
  const toastFn = opts.toastFn || defaultToast;
  const say = makeTr(opts);

  let slot = opts.slot || (doc.getElementById && doc.getElementById('brandUpdate'));
  if (!slot) {
    slot = el(doc, 'div', 'brand-update');
    slot.setAttribute('id', 'brandUpdate');
    if (doc.body) doc.body.appendChild(slot);
  }

  const hoverEl = el(doc, 'div', 'uc-hover-card');
  hoverEl.hidden = true;
  hoverEl.setAttribute('role', 'tooltip');
  const layerEl = el(doc, 'div', 'uc-modal-layer');
  layerEl.hidden = true;
  if (doc.body) { doc.body.appendChild(hoverEl); doc.body.appendChild(layerEl); }

  let snap = null;
  let modalView = null;
  let lastState = null;
  let badgeKind = '';
  let dialogSig = '';
  let progressLabelEl = null;
  let progressFillEl = null;
  let hoverTimer = null;
  let disposed = false;
  let manualForceToken = 0;

  function clearHoverTimer() {
    if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
  }

  function renderHoverContent() {
    if (!snap) return;
    const m = hoverCardModel(snap);
    hoverEl.replaceChildren();
    hoverEl.appendChild(el(doc, 'div', 'uc-hover-title', m.title));
    if (m.dateText) hoverEl.appendChild(el(doc, 'div', 'uc-hover-date', m.dateText));
    hoverEl.appendChild(el(doc, 'div', 'uc-hover-divider'));
    if (!m.sections.length) {
      hoverEl.appendChild(el(doc, 'div', 'uc-hover-empty', 'See GitHub release page for full release notes.'));
    } else {
      for (const sec of m.sections) {
        const secBox = el(doc, 'section', 'uc-hover-sec');
        secBox.appendChild(el(doc, 'h4', 'uc-hover-sec-title', sec.title));
        const ul = el(doc, 'ul', 'uc-hover-list');
        for (const it of sec.items) ul.appendChild(el(doc, 'li', '', it));
        secBox.appendChild(ul);
        hoverEl.appendChild(secBox);
      }
    }
    try {
      const r = slot.getBoundingClientRect();
      const vw = (win && win.innerWidth) || 1280;
      const left = Math.max(8, Math.min(r.left, vw - 464));
      hoverEl.style.left = left + 'px';
      hoverEl.style.top = (r.bottom + 8) + 'px';
    } catch (_) {}
  }

  function showHover() {
    if (!snap || !badgeDescriptor(snap).kind.includes('pill')) return;
    clearHoverTimer();
    renderHoverContent();
    hoverEl.hidden = false;
  }
  function hideHover() { clearHoverTimer(); hoverEl.hidden = true; }
  function hideHoverSoon() { clearHoverTimer(); hoverTimer = setTimeout(hideHover, 200); }

  hoverEl.addEventListener('mouseenter', clearHoverTimer);
  hoverEl.addEventListener('mouseleave', hideHoverSoon);

  function renderBadge() {
    if (disposed) return;
    const d0 = badgeDescriptor(snap);
    const d = d0.kind === 'pill' ? Object.assign({}, d0, { label: say('uc.badge', d0.label) }) : d0;
    if (d.kind === badgeKind) {
      if (!hoverEl.hidden && d.kind === 'pill') renderHoverContent();   // 悬停卡打开期间内容实时跟随最新快照
      return;
    }
    badgeKind = d.kind;
    hideHover();
    slot.replaceChildren();
    if (d.kind === 'pill') {
      const b = el(doc, 'button', 'uc-pill brand-update-pill', d.label);
      b.setAttribute('type', 'button');
      b.setAttribute('data-role', 'update-pill');
      b.addEventListener('mouseenter', showHover);
      b.addEventListener('mouseleave', hideHoverSoon);
      b.addEventListener('focus', showHover);
      b.addEventListener('blur', hideHover);
      b.addEventListener('click', () => {
        hideHover();
        modalView = nextModalView(modalView, lastState, snap, 'open');
        manualForceToken++;
        renderModal();
      });
      slot.appendChild(b);
    } else if (d.kind === 'spinner') {
      const b = el(doc, 'button', 'uc-spinner-badge brand-update-spinner');
      b.setAttribute('type', 'button');
      b.setAttribute('data-role', 'update-spinner');
      b.setAttribute('title', 'Downloading update');
      b.setAttribute('aria-label', 'Downloading update');
      b.appendChild(el(doc, 'span', 'uc-spinner-arc'));
      b.addEventListener('click', () => {
        modalView = nextModalView(modalView, lastState, snap, 'open');
        if (modalView !== 'progress') modalView = 'progress';
        manualForceToken++;
        renderModal();
      });
      slot.appendChild(b);
    }
  }

  function closeModal() { modalView = null; renderModal(); }

  function handleAction(id) {
    if (!snap || !apiObj) return;
    if (id === 'github') {
      const u = snap.repoUrl || snap.htmlUrl;
      if (u && typeof apiObj.openUrl === 'function') Promise.resolve(apiObj.openUrl(u)).catch(() => {});
      return;
    }
    if (id === 'skip') {
      closeModal();
      Promise.resolve(apiObj.centerActionUpdate({ action: 'skip' })).then(r => {
        if (r && r.snapshot && r.snapshot.state === 'idle') applySnapshot(r.snapshot, 'state');
      }).catch(e => toastFn(say('uc.skipFail', 'Skip failed: {msg}', { msg: String((e && e.message) || e) }), 'err', 4000));
      return;
    }
    if (id === 'later') { closeModal(); return; }
    if (id === 'bg') { closeModal(); return; }   // 仅关闭弹窗，后台继续下载
    if (id === 'download') {
      modalView = 'progress';
      manualForceToken++;
      renderModal();
      Promise.resolve(apiObj.centerDownloadUpdate()).then(r => {
        if (r && r.ok === false) toastFn(r.error || say('uc.dlStartFail', 'Unable to start download'), 'err', 4200);
      }).catch(e => toastFn(say('uc.dlFailMsg', 'Download failed: {msg}', { msg: String((e && e.message) || e) }), 'err', 4500));
      return;
    }
    if (id === 'cancel') {
      Promise.resolve(apiObj.centerCancelUpdate()).catch(() => {});
      return;
    }
    if (id === 'restart') {
      Promise.resolve(apiObj.centerActionUpdate({ action: 'apply' })).then(r => {
        if (r && r.ok === false) {
          toastFn(r.error || say('uc.restartFail', 'Restart to update failed'), 'err', 6000);
          if (snap) { snap = Object.assign({}, snap, { error: r.error || 'Restart failed' }); manualForceToken++; renderModal(); }
        } else if (r && r.dryRun) {
          toastFn(say('uc.planDryRun', 'Update plan generated (dry run): ' + (r.planPath || ''), { p: r.planPath || '' }), 'ok', 6000);
        }
      }).catch(e => toastFn(say('uc.restartFailMsg', 'Restart failed: {msg}', { msg: String((e && e.message) || e) }), 'err', 5000));
    }
  }

  function makeFootBtn(b) {
    const btn = el(doc, 'button', 'uc-btn' + (b.primary ? ' uc-btn-primary' : ''), b.label);
    btn.setAttribute('type', 'button');
    btn.setAttribute('data-action', b.id);
    btn.addEventListener('click', () => handleAction(b.id));
    return btn;
  }

  function renderModal() {
    if (disposed) return;
    if (!modalView || !snap) {
      layerEl.hidden = true;
      dialogSig = '';
      return;
    }
    const m = localizeDialogModel(dialogModel(snap, modalView), say);
    if (!m) { closeModal(); return; }

    if (modalView === 'progress' && dialogSig && progressLabelEl && progressFillEl) {
      // 高频进度差量更新：不重建 DOM，只更新进度文本与宽度
      progressLabelEl.textContent = m.progressLabel;
      progressFillEl.style.width = m.percent + '%';
      if (m.indeterminate) progressFillEl.classList.add('uc-indeterminate');
      else progressFillEl.classList.remove('uc-indeterminate');
      layerEl.hidden = false;
      return;
    }

    const sig = [modalView, snap.version || '', m.autoChecked ? 1 : 0, m.errorText || '', m.dateText, manualForceToken].join('|');
    if (sig === dialogSig && !layerEl.hidden) return;

    const card = el(doc, 'div', 'uc-dialog uc-dialog-' + modalView);
    card.setAttribute('role', 'dialog');
    card.setAttribute('data-mode', modalView);
    card.setAttribute('aria-label', m.plainTitle);

    const top = el(doc, 'div', 'uc-dialog-top');
    const minBtn = el(doc, 'button', 'uc-icon-btn uc-btn-min', '—');
    minBtn.setAttribute('type', 'button');
    minBtn.setAttribute('data-action', 'minimize');
    minBtn.setAttribute('aria-label', 'Hide update dialog');
    minBtn.addEventListener('click', closeModal);
    const closeBtn = el(doc, 'button', 'uc-icon-btn uc-btn-close', '×');
    closeBtn.setAttribute('type', 'button');
    closeBtn.setAttribute('data-action', 'close');
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.addEventListener('click', closeModal);
    top.appendChild(minBtn); top.appendChild(closeBtn);
    card.appendChild(top);

    const head = el(doc, 'div', 'uc-dialog-head');
    const brandTile = el(doc, 'div', 'uc-brand-tile');
    const brandImg = el(doc, 'img', 'uc-brand-tile-img');
    brandImg.setAttribute('src', './assets/brand/logo-mark.svg');
    brandImg.setAttribute('alt', 'OpsDeck');
    brandTile.appendChild(brandImg);
    head.appendChild(brandTile);   /* [N172] 弹窗与左上角同源 logo-mark.svg */
    const hText = el(doc, 'div', 'uc-head-text');
    const titleRow = el(doc, 'div', 'uc-modal-title');
    if (m.headingLabel) titleRow.appendChild(el(doc, 'span', 'uc-title-label', m.headingLabel + (m.versionText || m.suffixText ? ' ' : '')));
    if (m.versionText) titleRow.appendChild(el(doc, 'span', 'uc-title-ver', m.versionText + (m.suffixText ? ' ' : '')));
    if (m.suffixText) titleRow.appendChild(el(doc, 'span', 'uc-title-suffix', m.suffixText));
    hText.appendChild(titleRow);
    if (m.dateText) {
      const dateRow = el(doc, 'div', 'uc-modal-date');
      dateRow.appendChild(el(doc, 'span', 'uc-cal-ico'));
      dateRow.appendChild(el(doc, 'span', 'uc-date-text', m.dateText));
      hText.appendChild(dateRow);
    }
    head.appendChild(hText);
    card.appendChild(head);

    progressLabelEl = null;
    progressFillEl = null;

    if (m.showCheckbox) {
      if (m.errorText) card.appendChild(el(doc, 'div', 'uc-error-box', m.errorText));
      const lab = el(doc, 'label', 'uc-check-row');
      const input = el(doc, 'input', 'uc-checkbox');
      input.setAttribute('type', 'checkbox');
      input.checked = m.autoChecked;
      input.addEventListener('change', () => {
        const val = !!input.checked;
        if (snap) snap.autoDownload = val;
        if (apiObj && typeof apiObj.centerActionUpdate === 'function') {
          Promise.resolve(apiObj.centerActionUpdate({ action: 'setAuto', value: val })).catch(() => {});
        }
      });
      lab.appendChild(input);
      lab.appendChild(el(doc, 'span', 'uc-check-text', m.autoLabel));
      card.appendChild(lab);
    }

    if (m.showProgress) {
      const pHead = el(doc, 'div', 'uc-progress-head');
      pHead.appendChild(el(doc, 'span', 'uc-progress-title', m.progressTitle));
      progressLabelEl = el(doc, 'span', 'uc-progress-label', m.progressLabel);
      pHead.appendChild(progressLabelEl);
      card.appendChild(pHead);
      const track = el(doc, 'div', 'uc-progress-track');
      progressFillEl = el(doc, 'div', 'uc-progress-fill' + (m.indeterminate ? ' uc-indeterminate' : ''));
      progressFillEl.style.width = m.percent + '%';
      track.appendChild(progressFillEl);
      card.appendChild(track);
    }

    const foot = el(doc, 'div', 'uc-dialog-foot');
    if (m.leftButtons.length) {
      const fl = el(doc, 'div', 'uc-foot-left');
      for (const b of m.leftButtons) fl.appendChild(makeFootBtn(b));
      foot.appendChild(fl);
    }
    const fr = el(doc, 'div', 'uc-foot-right');
    for (const b of m.rightButtons) fr.appendChild(makeFootBtn(b));
    foot.appendChild(fr);
    card.appendChild(foot);

    layerEl.replaceChildren(card);
    layerEl.hidden = false;
    dialogSig = sig;
  }

  function applySnapshot(nextSnap, kind, evt) {
    if (disposed || !nextSnap) return;
    const prevSt = lastState;
    lastState = nextSnap.state;
    snap = nextSnap;
    modalView = nextModalView(modalView, prevSt, snap, kind === 'manual' ? 'manual' : 'state');
    const toastEvt = evt || { event: kind === 'manual' ? 'hub-manual-result' : 'hub-state', snapshot: nextSnap };
    if (kind === 'manual' && shouldToastOnUpdateEvent(toastEvt)) {
      if (snap.lastNotice === 'up-to-date' || (snap.state === 'idle' && !snap.version)) {
        toastFn(say('uc.upToDate', 'You are on the latest version'), 'info', 3200);
      } else if (snap.state === 'error') {
        toastFn(say('uc.checkFailed', 'Update check failed: ' + (snap.error || 'unknown error'), { msg: snap.error || 'unknown error' }), 'err', 4800);
      }
    }
    renderBadge();
    renderModal();
  }
       
  const unsub = apiObj && typeof apiObj.onUpdate === 'function' ? apiObj.onUpdate(d => {
    if (!d) return;
    if (d.event === 'hub-state' && d.snapshot) applySnapshot(d.snapshot, 'state');
    else if (d.event === 'hub-manual-result' && d.snapshot) applySnapshot(d.snapshot, 'manual', d);
    else if (d.event === 'hub-action-error' && shouldToastOnUpdateEvent(d)) toastFn(String(d.message || 'Update action failed'), 'err', 4800);
  }) : null;

  const ready = Promise.resolve(apiObj && typeof apiObj.centerGetUpdate === 'function' ? apiObj.centerGetUpdate() : null)
    .then(s => {
      if (s && !disposed) {
        snap = s;
        lastState = s.state;
        renderBadge();
        renderModal();
      }
      return s;
    })
    .catch(() => null);

  return {
    ready,
    getSnapshot: () => snap,
    getModalView: () => modalView,
    openModal(mode) { modalView = mode; manualForceToken++; renderModal(); },
    closeModal,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearHoverTimer();
      try { if (typeof unsub === 'function') unsub(); } catch (_) {}
      hoverEl.remove();
      layerEl.remove();
      slot.replaceChildren();
      badgeKind = '';
    },
  };
}
