/*!
 * canvas-ext-node-id-copy.js — Copy selected canvas node IDs (feng feature)
 */
(function () {
  'use strict';

  if (window.__fengNodeIdCopyInstalled) return;
  window.__fengNodeIdCopyInstalled = true;

  var STYLE_ID = 'feng-node-id-copy-style';
  var BUTTON_ID = 'fengNodeIdCopyBtn';
  var TOOLBAR_RETRY_LIMIT = 20;
  var toolbarRetryTimer = null;
  var selectionObserver = null;

  function isCanvasPage() {
    return /\/canvas\.html$/i.test(window.location.pathname || '');
  }

  if (!isCanvasPage()) return;

  function isEnglish() {
    try {
      return !!(window.StudioI18n && typeof window.StudioI18n.lang === 'function' &&
        window.StudioI18n.lang() === 'en');
    } catch (err) {
      return false;
    }
  }

  function text(zh, en) {
    return isEnglish() ? en : zh;
  }

  function showStatus(message) {
    var value = String(message);
    try {
      if (typeof window.setStatus === 'function') window.setStatus(value);
    } catch (err) { }

    var toast = document.getElementById('fengNodeIdCopyToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'fengNodeIdCopyToast';
      toast.className = 'feng-node-id-copy-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = value;
    toast.classList.add('is-visible');
    clearTimeout(showStatus.timer);
    showStatus.timer = setTimeout(function () {
      toast.classList.remove('is-visible');
    }, 1800);

    try {
      console.log('[feng-node-id-copy]', value);
    } catch (err2) { }
  }

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '#fengNodeIdCopyBtn{position:absolute;right:22px;bottom:196px;z-index:26;height:32px;min-width:112px;padding:0 10px;display:flex;align-items:center;justify-content:center;gap:5px;border-radius:10px;color:var(--muted,#64748b);background:rgba(255,255,255,.94);border:1px solid var(--line,#e2e8f0);box-shadow:0 10px 24px rgba(15,23,42,.13);cursor:pointer;pointer-events:auto;opacity:.62;font-size:11px;font-weight:850;transition:opacity .14s ease,color .14s ease,background .14s ease,transform .14s ease;}',
      '#fengNodeIdCopyBtn:hover{color:var(--strong,#2563eb);background:#fff;transform:translateY(-1px);}',
      '#fengNodeIdCopyBtn .feng-node-id-copy-icon{font-size:14px;line-height:1;width:16px;text-align:center;}',
      '#fengNodeIdCopyBtn.feng-node-id-copy-done{color:#15803d;}',
      '#fengNodeIdCopyBtn:not(.is-selection-ready){opacity:.62;}',
      'body.theme-dark #fengNodeIdCopyBtn{background:rgba(15,23,42,.92);color:var(--muted,#94a3b8);border-color:var(--line,#334155);}',
      'body.theme-dark #fengNodeIdCopyBtn:hover{background:rgba(30,41,59,.96);color:var(--text,#f8fafc);}',
      '.feng-node-id-copy-toast{position:fixed;left:50%;bottom:28px;z-index:10001;transform:translate(-50%,10px);padding:9px 14px;border-radius:7px;background:rgba(15,23,42,.94);color:#fff;font-size:13px;line-height:1.4;box-shadow:0 4px 16px rgba(0,0,0,.24);opacity:0;pointer-events:none;transition:opacity .16s ease,transform .16s ease;}',
      '.feng-node-id-copy-toast.is-visible{opacity:1;transform:translate(-50%,0);}',
      '.feng-node-id-copy-fallback{position:fixed;inset:0;z-index:10000;background:rgba(15,23,42,.42);display:flex;align-items:center;justify-content:center;font-family:inherit;}',
      '.feng-node-id-copy-fallback-panel{width:min(520px,92vw);padding:16px;background:#fff;color:#1f2937;border-radius:10px;box-shadow:0 12px 36px rgba(0,0,0,.3);}',
      '.feng-node-id-copy-fallback-title{font-size:15px;font-weight:700;margin-bottom:8px;}',
      '.feng-node-id-copy-fallback-hint{font-size:12px;color:#6b7280;margin-bottom:10px;}',
      '.feng-node-id-copy-fallback-text{width:100%;min-height:120px;box-sizing:border-box;resize:vertical;padding:8px;border:1px solid #cbd5e1;border-radius:6px;font:12px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;color:#111827;background:#f8fafc;}',
      '.feng-node-id-copy-fallback-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:12px;}',
      '.feng-node-id-copy-fallback-actions button{padding:7px 13px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;color:#1f2937;cursor:pointer;font-size:13px;}',
      '.feng-node-id-copy-fallback-actions button[data-primary]{border-color:#2563eb;background:#2563eb;color:#fff;}',
      '@media (prefers-color-scheme:dark){.feng-node-id-copy-fallback-panel{background:#0f172a;color:#e2e8f0;}.feng-node-id-copy-fallback-hint{color:#94a3b8;}.feng-node-id-copy-fallback-text{border-color:#334155;color:#e2e8f0;background:#111827;}.feng-node-id-copy-fallback-actions button{border-color:#475569;background:#1e293b;color:#e2e8f0;}}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function buttonHost() {
    return document.getElementById('board') || document.querySelector('.board');
  }

  function selectedNodeIds() {
    var root = document.getElementById('nodes');
    if (!root) return [];
    var ids = [];
    var elements = root.querySelectorAll('.node.selected[data-id]');
    for (var i = 0; i < elements.length; i++) {
      var id = elements[i].getAttribute('data-id');
      if (id && ids.indexOf(id) === -1) ids.push(id);
    }
    return ids;
  }

  function legacyCopy(value) {
    var area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', 'readonly');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    area.style.top = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    area.remove();
    return ok;
  }

  async function copyText(value) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(value);
        return true;
      } catch (err) { }
    }
    return legacyCopy(value);
  }

  function closeFallback() {
    var modal = document.getElementById('fengNodeIdCopyFallback');
    if (modal) modal.remove();
  }

  function openFallback(value) {
    closeFallback();
    var modal = document.createElement('div');
    modal.id = 'fengNodeIdCopyFallback';
    modal.className = 'feng-node-id-copy-fallback';
    modal.innerHTML =
      '<div class="feng-node-id-copy-fallback-panel" role="dialog" aria-modal="true">' +
      '<div class="feng-node-id-copy-fallback-title">' + text('节点 ID 已生成，请手动复制', 'Node IDs ready - copy manually') + '</div>' +
      '<div class="feng-node-id-copy-fallback-hint">' + text('剪贴板权限不可用。文本框已选中，可按 Ctrl+C 复制。', 'Clipboard permission is unavailable. The text is selected; press Ctrl+C to copy.') + '</div>' +
      '<textarea class="feng-node-id-copy-fallback-text" readonly></textarea>' +
      '<div class="feng-node-id-copy-fallback-actions"><button type="button" data-cancel>' + text('关闭', 'Close') + '</button><button type="button" data-primary>' + text('再次复制', 'Copy again') + '</button></div>' +
      '</div>';
    document.body.appendChild(modal);
    var area = modal.querySelector('.feng-node-id-copy-fallback-text');
    area.value = value;
    area.focus();
    area.select();
    modal.querySelector('[data-cancel]').addEventListener('click', closeFallback);
    modal.querySelector('[data-primary]').addEventListener('click', async function () {
      var ok = await copyText(value);
      if (ok) {
        closeFallback();
        showStatus(text('已复制节点 ID', 'Node IDs copied'));
      }
    });
    modal.addEventListener('click', function (event) {
      if (event.target === modal) closeFallback();
    });
  }

  async function copySelectedIds() {
    var ids = selectedNodeIds();
    if (!ids.length) {
      showStatus(text('请先选中要复制的节点', 'Select at least one node first'));
      return;
    }
    var value = ids.join('\n');
    var ok = await copyText(value);
    var button = document.getElementById(BUTTON_ID);
    if (ok) {
      showStatus(text('已复制 ' + ids.length + ' 个节点 ID', ids.length + ' node ID(s) copied'));
      if (button) {
        button.classList.add('feng-node-id-copy-done');
        setTimeout(function () { button.classList.remove('feng-node-id-copy-done'); }, 1200);
      }
    } else {
      openFallback(value);
    }
  }

  function updateButtonState() {
    var button = document.getElementById(BUTTON_ID);
    if (!button) return;
    var hasSelection = selectedNodeIds().length > 0;
    button.classList.toggle('is-selection-ready', hasSelection);
    button.setAttribute('aria-disabled', hasSelection ? 'false' : 'true');
    button.title = hasSelection
      ? text('复制选中节点 ID', 'Copy selected node IDs')
      : text('请先选中节点', 'Select nodes first');
  }

  function mountButton() {
    if (document.getElementById(BUTTON_ID)) {
      updateButtonState();
      return true;
    }
    var host = buttonHost();
    if (!host) return false;
    var button = document.createElement('button');
    button.id = BUTTON_ID;
    button.type = 'button';
    button.className = 'tool-btn feng-node-id-copy-btn';
    button.title = text('请先选中节点', 'Select nodes first');
    button.setAttribute('aria-label', text('复制选中节点 ID', 'Copy selected node IDs'));
    button.innerHTML = '<span class="feng-node-id-copy-icon" aria-hidden="true">#</span><span>' + text('复制 ID', 'Copy ID') + '</span>';
    button.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      copySelectedIds();
    });
    host.appendChild(button);
    updateButtonState();
    return true;
  }

  function watchSelection() {
    var root = document.getElementById('nodes');
    if (!root || typeof MutationObserver === 'undefined') return;
    if (selectionObserver) selectionObserver.disconnect();
    selectionObserver = new MutationObserver(updateButtonState);
    selectionObserver.observe(root, { subtree: true, attributes: true, attributeFilter: ['class', 'data-id'] });
    updateButtonState();
  }

  function init() {
    injectStyle();
    watchSelection();
    if (mountButton()) return;
    var attempts = 0;
    toolbarRetryTimer = setInterval(function () {
      attempts++;
      if (mountButton() || attempts >= TOOLBAR_RETRY_LIMIT) {
        clearInterval(toolbarRetryTimer);
        toolbarRetryTimer = null;
      }
    }, 300);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
