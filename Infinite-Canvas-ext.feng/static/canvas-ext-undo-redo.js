/*!
 * canvas-ext-undo-redo.js — 画布重做（Redo / 撤回撤回）与历史步数可调设置 (feng plugin group)
 *
 * 功能说明：
 * 1. 撤回撤回（Redo / 重做）功能：
 *    - 支持快捷键 Ctrl + Y 及 Ctrl + Shift + Z（macOS 下支持 Cmd + Shift + Z / Cmd + Y）。
 *    - 维护独立的 redoStack，在执行撤销（performUndo）时自动记录当前画布快照。
 *    - 在产生新的用户编辑操作（pushUndo）时，自动清空重做栈，保证分支历史一致性。
 *    - 执行重做（performRedo）时，将当前状态回压入撤销栈，恢复重做快照并触发画布重绘与持久化。
 *
 * 2. 撤销历史步数自定义调节：
 *    - 在本地 localStorage 持久化存储设置（key: 'feng_undo_max_steps'，默认 50，支持范围 10 ~ 300 步）。
 *    - 拦截并替换原本硬编码的 30 步上限，超出步数限制时自动截断最早的历史记录。
 *
 * 3. 界面工具栏与设置弹窗：
 *    - 在画布工具栏自动挂载【撤销 (Ctrl+Z)】、【重做 (Ctrl+Y)】及【步数设置 ⚙】按钮。
 *    - 实时反馈当前撤销/重做可用状态（禁用/激活透明度与徽标）。
 *    - 提供精致轻量的弹窗，可拖动滑块或输入具体数值调节历史步数，并支持一键清空历史。
 *
 * 4. 兼容性与安全性：
 *    - 仅在画布编辑器（canvas.html / smart-canvas.html）生效。
 *    - 输入框/文本区域内自动放行原生按键，不干扰文字编辑。
 *    - IIFE 作用域隔离 + 幂等守卫，异常时安全降级为官方原行为，不污染上游源码。
 */
(function () {
  'use strict';

  if (window.__fengUndoRedoInstalled) return;
  window.__fengUndoRedoInstalled = true;

  /* ================= 1. 页面守卫 ================= */
  var pathname = (typeof window.location !== 'undefined' && window.location.pathname) ? window.location.pathname : '';
  var isEditorPage = pathname.indexOf('canvas.html') !== -1 || pathname.indexOf('smart-canvas.html') !== -1;
  if (!isEditorPage) return;

  /* ================= 2. 常量与状态定义 ================= */
  var STORAGE_KEY = 'feng_undo_max_steps';
  var DEFAULT_STEPS = 50;
  var MIN_STEPS = 10;
  var MAX_STEPS = 300;

  var fengRedoStack = [];
  var isOperating = false; // 防止内部状态恢复时触发二次拦截

  /* ================= 3. 步数配置存取与校验 ================= */
  function getMaxSteps() {
    try {
      var saved = localStorage.getItem(STORAGE_KEY);
      if (saved !== null) {
        var num = parseInt(saved, 10);
        if (!isNaN(num) && num >= MIN_STEPS && num <= MAX_STEPS) {
          return num;
        }
      }
    } catch (e) { /* ignore storage errors */ }
    return DEFAULT_STEPS;
  }

  function setMaxSteps(val) {
    var num = parseInt(val, 10);
    if (isNaN(num)) num = DEFAULT_STEPS;
    num = Math.max(MIN_STEPS, Math.min(MAX_STEPS, num));
    try {
      localStorage.setItem(STORAGE_KEY, String(num));
    } catch (e) { /* ignore */ }
    trimStacks();
    updateUIState();
    return num;
  }

  function trimStacks() {
    var limit = getMaxSteps();
    try {
      if (typeof undoStack !== 'undefined' && Array.isArray(undoStack)) {
        while (undoStack.length > limit) undoStack.shift();
      }
    } catch (e) {}
    while (fengRedoStack.length > limit) fengRedoStack.shift();
  }

  function isEnglish() {
    try {
      return typeof langIsEn === 'function' && langIsEn();
    } catch (e) {
      return false;
    }
  }

  function toast(zh, en) {
    var msg = isEnglish() ? (en || zh) : zh;
    try {
      if (typeof window.setStatus === 'function') {
        window.setStatus(msg);
      } else if (typeof window.toast === 'function') {
        window.toast(msg);
      } else {
        console.log('[feng-undo-redo]', msg);
      }
    } catch (e) {
      console.log('[feng-undo-redo]', msg);
    }
  }

  /* ================= 4. 快照抓取与状态还原 ================= */
  function captureCurrentState() {
    // 优先尝试 smart-canvas 的快照函数
    try {
      if (typeof snapshotForUndo === 'function') {
        return snapshotForUndo();
      }
    } catch (e) {}

    // 经典 canvas 的快照逻辑
    try {
      if (typeof serializableCanvasNodes === 'function' && typeof connections !== 'undefined') {
        return {
          nodes: JSON.parse(JSON.stringify(serializableCanvasNodes())),
          connections: JSON.parse(JSON.stringify(connections))
        };
      }
    } catch (e) {}

    try {
      if (typeof nodes !== 'undefined' && typeof connections !== 'undefined') {
        return {
          nodes: JSON.parse(JSON.stringify(nodes)),
          connections: JSON.parse(JSON.stringify(connections))
        };
      }
    } catch (e) {}

    return null;
  }

  function restoreSnapshot(snap) {
    if (!snap) return false;
    try {
      if (typeof snapshotForUndo === 'function') {
        // Smart canvas 恢复
        if (typeof undoSuppressed !== 'undefined') undoSuppressed = true;
        if (snap.nodes && typeof nodes !== 'undefined') nodes = snap.nodes;
        if (typeof canvas !== 'undefined' && canvas && snap.connections) canvas.connections = snap.connections;
        if (typeof selectedId !== 'undefined') selectedId = snap.selectedId || null;
        if (typeof selectedIds !== 'undefined') selectedIds = (snap.selectedIds || []).slice();
        if (typeof selectedImage !== 'undefined') selectedImage = snap.selectedImage ? Object.assign({}, snap.selectedImage) : {};
        if (typeof activeComposerSubject !== 'undefined') activeComposerSubject = null;
        if (typeof lastComposerNodeId !== 'undefined') lastComposerNodeId = '';
        if (typeof render === 'function') render();
        if (typeof scheduleSave === 'function') scheduleSave();
        if (typeof undoSuppressed !== 'undefined') undoSuppressed = false;
        return true;
      } else {
        // 经典 canvas 恢复
        if (snap.nodes && typeof nodes !== 'undefined') {
          nodes = snap.nodes;
        }
        if (snap.connections && typeof connections !== 'undefined') {
          connections = snap.connections;
        }
        if (typeof selected !== 'undefined' && selected && typeof selected.clear === 'function') {
          selected.clear();
        }
        if (typeof sanitizeConnections === 'function') sanitizeConnections();
        if (typeof syncGeneratorInputs === 'function') syncGeneratorInputs();
        if (typeof render === 'function') render();
        if (typeof scheduleSave === 'function') scheduleSave();
        return true;
      }
    } catch (err) {
      console.error('[feng-undo-redo] 状态恢复异常:', err);
      return false;
    }
  }

  function getUndoCount() {
    try {
      if (typeof undoStack !== 'undefined' && Array.isArray(undoStack)) {
        return undoStack.length;
      }
    } catch (e) {}
    return 0;
  }

  function getRedoCount() {
    return fengRedoStack.length;
  }

  /* ================= 5. 核心逻辑包装：撤销与重做 ================= */
  var origPushUndo = window.pushUndo;
  window.pushUndo = function () {
    if (!isOperating) {
      // 产生新的编辑操作时，清空重做分支
      fengRedoStack = [];
    }
    if (typeof origPushUndo === 'function') {
      try {
        origPushUndo.apply(this, arguments);
      } catch (e) {
        console.error('[feng-undo-redo] origPushUndo error:', e);
      }
    } else {
      // 官方函数缺失时的保底推栈
      try {
        var snap = captureCurrentState();
        if (snap && typeof undoStack !== 'undefined' && Array.isArray(undoStack)) {
          undoStack.push(snap);
        }
      } catch (e) {}
    }
    trimStacks();
    updateUIState();
  };

  var origPerformUndo = window.performUndo;
  window.performUndo = function () {
    var undoCount = getUndoCount();
    if (undoCount <= 0) {
      toast('没有可撤销的操作', 'Nothing to undo');
      return;
    }

    // 撤销前，记录当前状态到重做栈
    var currentSnap = captureCurrentState();
    if (currentSnap) {
      fengRedoStack.push(currentSnap);
      trimStacks();
    }

    isOperating = true;
    try {
      if (typeof origPerformUndo === 'function') {
        origPerformUndo.apply(this, arguments);
      }
    } catch (err) {
      console.error('[feng-undo-redo] origPerformUndo error:', err);
    } finally {
      isOperating = false;
    }

    trimStacks();
    updateUIState();
  };

  window.performRedo = function () {
    if (fengRedoStack.length === 0) {
      toast('没有可重做的操作', 'Nothing to redo');
      return;
    }

    var currentSnap = captureCurrentState();
    var targetSnap = fengRedoStack.pop();
    if (!targetSnap) return;

    isOperating = true;
    try {
      // 将当前状态回推入 undoStack
      if (currentSnap && typeof undoStack !== 'undefined' && Array.isArray(undoStack)) {
        undoStack.push(currentSnap);
      }
      var success = restoreSnapshot(targetSnap);
      if (success) {
        toast('已重做', 'Redone');
      }
    } catch (err) {
      console.error('[feng-undo-redo] performRedo error:', err);
    } finally {
      isOperating = false;
    }

    trimStacks();
    updateUIState();
  };

  /* ================= 6. 快捷键拦截 ================= */
  function isEditableElement(el) {
    if (!el) return false;
    var tag = (el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (el.isContentEditable) return true;
    if (el.closest && el.closest('input, textarea, select, [contenteditable="true"]')) return true;
    return false;
  }

  function isModalOpen() {
    var editModal = document.getElementById('imageEditModal');
    if (editModal && editModal.classList.contains('open')) return true;
    var lightbox = document.getElementById('outputLightbox');
    if (lightbox && lightbox.classList.contains('open')) return true;
    return false;
  }

  function handleKeyDown(e) {
    if (!e) return;
    if (isEditableElement(e.target) || isEditableElement(document.activeElement)) return;
    if (isModalOpen()) return;

    var isCtrlOrMeta = !!(e.ctrlKey || e.metaKey);
    if (!isCtrlOrMeta) return;

    var key = String(e.key || '').toLowerCase();

    // Redo 快捷键：Ctrl + Shift + Z 或 Ctrl + Y
    if ((e.shiftKey && key === 'z') || (!e.shiftKey && key === 'y')) {
      e.preventDefault();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      else if (e.stopPropagation) e.stopPropagation();
      window.performRedo();
      return;
    }

    // Undo 快捷键：Ctrl + Z（非 Shift）
    if (!e.shiftKey && key === 'z') {
      e.preventDefault();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      else if (e.stopPropagation) e.stopPropagation();
      window.performUndo();
      return;
    }
  }

  // 使用 capture 阶段优先捕获快捷键，防止上游 listener 误将 Ctrl+Shift+Z 当作普通 Ctrl+Z 执行撤销
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', handleKeyDown, true);
  }

  /* ================= 7. 样式注入与 UI 渲染 ================= */
  var STYLE_ID = 'feng-undo-redo-style';
  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '/* 工具栏按钮样式 */',
      '.feng-history-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;padding:4px 8px;font-size:12px;cursor:pointer;user-select:none;transition:opacity .15s ease,background .15s ease;}',
      '.feng-history-btn:disabled{opacity:0.38 !important;cursor:not-allowed !important;}',
      '.feng-history-badge{font-size:10px;padding:1px 4px;border-radius:10px;background:rgba(128,128,128,0.25);font-variant-numeric:tabular-nums;line-height:1;}',
      '',
      '/* 设置弹窗样式 */',
      '.feng-history-modal{position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.5);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;font-family:system-ui,-apple-system,sans-serif;}',
      '.feng-history-panel{width:min(420px,90vw);background:#ffffff;color:#1e293b;border-radius:12px;box-shadow:0 12px 32px rgba(0,0,0,0.25);overflow:hidden;border:1px solid #e2e8f0;display:flex;flex-direction:column;}',
      '@media (prefers-color-scheme: dark){',
      '  .feng-history-panel{background:#18181b;color:#f4f4f5;border-color:#27272a;box-shadow:0 12px 32px rgba(0,0,0,0.6);}',
      '}',
      '.feng-history-head{display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid rgba(128,128,128,0.2);font-size:15px;font-weight:600;}',
      '.feng-history-close{background:none;border:none;font-size:18px;line-height:1;cursor:pointer;color:inherit;opacity:0.6;padding:4px;}',
      '.feng-history-close:hover{opacity:1;}',
      '.feng-history-body{padding:18px;display:flex;flex-direction:column;gap:16px;}',
      '.feng-history-row{display:flex;flex-direction:column;gap:8px;}',
      '.feng-history-label-row{display:flex;align-items:center;justify-content:space-between;font-size:13px;font-weight:500;}',
      '.feng-history-val-display{font-weight:700;color:#3b82f6;}',
      '.feng-history-slider-wrap{display:flex;align-items:center;gap:12px;}',
      '.feng-history-slider{flex:1;accent-color:#3b82f6;cursor:pointer;}',
      '.feng-history-input{width:64px;padding:4px 8px;border:1px solid rgba(128,128,128,0.3);border-radius:6px;background:transparent;color:inherit;font-size:13px;text-align:center;}',
      '.feng-history-input:focus{outline:none;border-color:#3b82f6;}',
      '.feng-history-stats{display:flex;gap:10px;padding:10px 12px;border-radius:8px;background:rgba(128,128,128,0.1);font-size:12px;}',
      '.feng-history-stat-item{flex:1;display:flex;flex-direction:column;gap:2px;}',
      '.feng-history-stat-label{opacity:0.7;font-size:11px;}',
      '.feng-history-stat-val{font-weight:600;font-size:14px;}',
      '.feng-history-foot{display:flex;align-items:center;justify-content:space-between;padding:12px 18px;border-top:1px solid rgba(128,128,128,0.2);background:rgba(128,128,128,0.04);}',
      '.feng-history-action-btn{padding:6px 14px;border-radius:6px;border:1px solid rgba(128,128,128,0.3);background:transparent;color:inherit;font-size:13px;cursor:pointer;transition:all .12s ease;}',
      '.feng-history-action-btn:hover{background:rgba(128,128,128,0.15);}',
      '.feng-history-btn-danger{color:#ef4444;border-color:rgba(239,68,68,0.3);}',
      '.feng-history-btn-danger:hover{background:rgba(239,68,68,0.1);}',
      '.feng-history-btn-primary{background:#3b82f6;border-color:#3b82f6;color:#ffffff;}',
      '.feng-history-btn-primary:hover{background:#2563eb;}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  /* ================= 8. 设置弹窗 ================= */
  function closeSettingsModal() {
    var modal = document.getElementById('fengUndoSettingsModal');
    if (modal) modal.remove();
  }

  function openSettingsModal() {
    closeSettingsModal();
    injectStyles();

    var currentMax = getMaxSteps();
    var undoCount = getUndoCount();
    var redoCount = getRedoCount();

    var modal = document.createElement('div');
    modal.id = 'fengUndoSettingsModal';
    modal.className = 'feng-history-modal';

    var html = [
      '<div class="feng-history-panel" onclick="event.stopPropagation()">',
      '  <div class="feng-history-head">',
      '    <span>' + (isEnglish() ? 'Undo & Redo Settings' : '历史撤销与重做设置') + '</span>',
      '    <button class="feng-history-close" id="fengHistoryCloseBtn" type="button" title="' + (isEnglish() ? 'Close' : '关闭') + '">✕</button>',
      '  </div>',
      '  <div class="feng-history-body">',
      '    <div class="feng-history-row">',
      '      <div class="feng-history-label-row">',
      '        <span>' + (isEnglish() ? 'Max Undo Steps' : '最大保留撤销步数') + '</span>',
      '        <span class="feng-history-val-display" id="fengHistoryValDisplay">' + currentMax + ' ' + (isEnglish() ? 'steps' : '步') + '</span>',
      '      </div>',
      '      <div class="feng-history-slider-wrap">',
      '        <input type="range" class="feng-history-slider" id="fengHistorySlider" min="' + MIN_STEPS + '" max="' + MAX_STEPS + '" step="5" value="' + currentMax + '">',
      '        <input type="number" class="feng-history-input" id="fengHistoryInput" min="' + MIN_STEPS + '" max="' + MAX_STEPS + '" value="' + currentMax + '">',
      '      </div>',
      '      <small style="opacity:0.65;font-size:11px;">' + (isEnglish() ? 'Range: 10 - 300 steps. Default: 50 steps.' : '可调范围：10 ~ 300 步（默认 50 步）。步数越大越安全，占用微量内存。') + '</small>',
      '    </div>',
      '    <div class="feng-history-stats">',
      '      <div class="feng-history-stat-item">',
      '        <span class="feng-history-stat-label">' + (isEnglish() ? 'Undo Stack Depth' : '当前撤销记录') + '</span>',
      '        <span class="feng-history-stat-val" id="fengHistoryStatUndo">' + undoCount + ' / ' + currentMax + '</span>',
      '      </div>',
      '      <div class="feng-history-stat-item">',
      '        <span class="feng-history-stat-label">' + (isEnglish() ? 'Redo Stack Depth' : '当前重做记录') + '</span>',
      '        <span class="feng-history-stat-val" id="fengHistoryStatRedo">' + redoCount + '</span>',
      '      </div>',
      '    </div>',
      '  </div>',
      '  <div class="feng-history-foot">',
      '    <button class="feng-history-action-btn feng-history-btn-danger" id="fengHistoryClearBtn" type="button">' + (isEnglish() ? 'Clear History' : '清空历史记录') + '</button>',
      '    <button class="feng-history-action-btn feng-history-btn-primary" id="fengHistorySaveBtn" type="button">' + (isEnglish() ? 'Done' : '完成') + '</button>',
      '  </div>',
      '</div>'
    ].join('\n');

    modal.innerHTML = html;
    modal.addEventListener('click', closeSettingsModal);

    var closeBtn = modal.querySelector('#fengHistoryCloseBtn');
    if (closeBtn) closeBtn.addEventListener('click', closeSettingsModal);

    var saveBtn = modal.querySelector('#fengHistorySaveBtn');
    if (saveBtn) saveBtn.addEventListener('click', closeSettingsModal);

    var slider = modal.querySelector('#fengHistorySlider');
    var input = modal.querySelector('#fengHistoryInput');
    var valDisplay = modal.querySelector('#fengHistoryValDisplay');
    var statUndo = modal.querySelector('#fengHistoryStatUndo');

    function syncValue(val) {
      var n = setMaxSteps(val);
      if (slider) slider.value = n;
      if (input) input.value = n;
      if (valDisplay) valDisplay.textContent = n + ' ' + (isEnglish() ? 'steps' : '步');
      if (statUndo) statUndo.textContent = getUndoCount() + ' / ' + n;
    }

    if (slider) {
      slider.addEventListener('input', function () {
        syncValue(this.value);
      });
    }
    if (input) {
      input.addEventListener('change', function () {
        syncValue(this.value);
      });
    }

    var clearBtn = modal.querySelector('#fengHistoryClearBtn');
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        try {
          if (typeof undoStack !== 'undefined' && Array.isArray(undoStack)) {
            undoStack.length = 0;
          }
        } catch (e) {}
        fengRedoStack = [];
        updateUIState();
        if (statUndo) statUndo.textContent = '0 / ' + getMaxSteps();
        var statRedo = modal.querySelector('#fengHistoryStatRedo');
        if (statRedo) statRedo.textContent = '0';
        toast('历史记录已清空', 'History cleared');
      });
    }

    document.body.appendChild(modal);
  }

  /* ================= 9. 工具栏按钮挂载与状态同步 ================= */
  var UNDO_BTN_ID = 'fengUndoBtn';
  var REDO_BTN_ID = 'fengRedoBtn';
  var SETTINGS_BTN_ID = 'fengHistorySettingsBtn';

  function updateUIState() {
    var undoCount = getUndoCount();
    var redoCount = getRedoCount();
    var maxSteps = getMaxSteps();

    var undoBtn = document.getElementById(UNDO_BTN_ID);
    if (undoBtn) {
      undoBtn.disabled = undoCount <= 0;
      var badge = undoBtn.querySelector('.feng-history-badge');
      if (badge) badge.textContent = undoCount;
    }

    var redoBtn = document.getElementById(REDO_BTN_ID);
    if (redoBtn) {
      redoBtn.disabled = redoCount <= 0;
      var rBadge = redoBtn.querySelector('.feng-history-badge');
      if (rBadge) rBadge.textContent = redoCount;
    }

    var setBtn = document.getElementById(SETTINGS_BTN_ID);
    if (setBtn) {
      var sBadge = setBtn.querySelector('.feng-history-badge');
      if (sBadge) sBadge.textContent = maxSteps;
    }
  }

  function mountToolbarButtons() {
    injectStyles();

    // 寻找挂载目标：经典画布 #quickToolbar 内 host，或 Smart Canvas 的控制栏
    var toolbarRoot = document.getElementById('quickToolbar');
    var targetHost = null;

    if (toolbarRoot) {
      targetHost = toolbarRoot.querySelector('.toolbar-fixed') ||
                   toolbarRoot.querySelector('.toolbar-items') ||
                   toolbarRoot;
    } else {
      // smart-canvas 模式
      targetHost = document.querySelector('.smart-toolbar, .smart-actions, .minimap-arrange-btn')?.parentNode || document.body;
    }

    if (!targetHost) return false;
    if (document.getElementById(UNDO_BTN_ID) && document.getElementById(REDO_BTN_ID)) return true;

    // 1. 撤销按钮
    var undoBtn = document.createElement('button');
    undoBtn.id = UNDO_BTN_ID;
    undoBtn.className = 'tool-btn feng-history-btn';
    undoBtn.type = 'button';
    undoBtn.title = isEnglish() ? 'Undo (Ctrl+Z)' : '撤销 (Ctrl+Z)';
    undoBtn.innerHTML = '<span>↶ ' + (isEnglish() ? 'Undo' : '撤销') + '</span><span class="feng-history-badge">0</span>';
    undoBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      window.performUndo();
    });

    // 2. 重做按钮
    var redoBtn = document.createElement('button');
    redoBtn.id = REDO_BTN_ID;
    redoBtn.className = 'tool-btn feng-history-btn';
    redoBtn.type = 'button';
    redoBtn.title = isEnglish() ? 'Redo (Ctrl+Y / Ctrl+Shift+Z)' : '重做 (Ctrl+Y / Ctrl+Shift+Z)';
    redoBtn.innerHTML = '<span>↷ ' + (isEnglish() ? 'Redo' : '重做') + '</span><span class="feng-history-badge">0</span>';
    redoBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      window.performRedo();
    });

    // 3. 步数设置按钮
    var setBtn = document.createElement('button');
    setBtn.id = SETTINGS_BTN_ID;
    setBtn.className = 'tool-btn feng-history-btn';
    setBtn.type = 'button';
    setBtn.title = isEnglish() ? 'Undo & Redo Steps Settings' : '历史撤销与重做步数设置';
    setBtn.innerHTML = '<span>⚙ ' + (isEnglish() ? 'Steps' : '步数') + '</span><span class="feng-history-badge">' + getMaxSteps() + '</span>';
    setBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      openSettingsModal();
    });

    // 插入工具栏
    targetHost.appendChild(undoBtn);
    targetHost.appendChild(redoBtn);
    targetHost.appendChild(setBtn);

    updateUIState();
    return true;
  }

  /* ================= 10. 初始化与挂载轮询 ================= */
  function init() {
    trimStacks();
    if (mountToolbarButtons()) return;

    var attempts = 0;
    var timer = setInterval(function () {
      attempts++;
      if (mountToolbarButtons() || attempts > 20) {
        clearInterval(timer);
      }
    }, 300);
  }

  if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // 对外暴露辅助命名空间供调试与高级调用
  window.FengUndoRedo = {
    performUndo: window.performUndo,
    performRedo: window.performRedo,
    getMaxSteps: getMaxSteps,
    setMaxSteps: setMaxSteps,
    getUndoCount: getUndoCount,
    getRedoCount: getRedoCount,
    openSettings: openSettingsModal
  };

})();
