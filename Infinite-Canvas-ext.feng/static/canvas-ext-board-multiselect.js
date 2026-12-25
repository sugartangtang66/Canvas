/*!
 * canvas-ext-board-multiselect.js
 *
 * Enhances the archive management board only:
 * - Ctrl/Cmd + left-drag: marquee select canvas cards.
 * - Ctrl/Cmd + click: toggle one card in the selection.
 * - Drag a selected card: move the whole selection.
 * - Batch move and soft-delete through the official canvas APIs.
 *
 * This intentionally leaves the concrete canvas editor untouched.
 */
(function () {
  'use strict';

  if (window.__fengBoardMultiSelectInstalled) return;
  window.__fengBoardMultiSelectInstalled = true;
  if (!/canvas-list/i.test(window.location.pathname || '')) return;

  var board = document.getElementById('board');
  var boardWorld = document.getElementById('boardWorld');
  if (!board || !boardWorld) return;

  var STYLE_ID = 'feng-bms-style';
  var BAR_ID = 'feng-bms-bar';
  var MARQUEE_ID = 'feng-bms-marquee';
  var DRAG_THRESHOLD = 5;
  var selectedIds = new Set();
  var marquee = null;
  var multiDrag = null;
  var lastAction = null;
  var observer = null;

  function isEnglish() {
    try {
      return typeof langIsEn === 'function' && langIsEn();
    } catch (e) {
      return false;
    }
  }

  function text(zh, en) {
    return isEnglish() ? en : zh;
  }

  function showStatus(zh, en) {
    try {
      if (typeof setStatus === 'function') setStatus(text(zh, en));
    } catch (e) {
      // The official status toast is optional.
    }
  }

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '#board .ws-card.feng-bms-selected {',
      '  border-color: #2563eb !important;',
      '  box-shadow: 0 0 0 2px rgba(37,99,235,.28), 0 16px 36px rgba(37,99,235,.18) !important;',
      '}',
      '#board .ws-card.feng-bms-selected::after {',
      '  content: "✓";',
      '  position: absolute;',
      '  right: 10px;',
      '  bottom: 10px;',
      '  width: 20px;',
      '  height: 20px;',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: center;',
      '  border-radius: 50%;',
      '  background: #2563eb;',
      '  color: #fff;',
      '  font-size: 13px;',
      '  font-weight: 900;',
      '  z-index: 3;',
      '}',
      '#'+BAR_ID+' {',
      '  position: absolute;',
      '  z-index: 120;',
      '  top: 14px;',
      '  left: 50%;',
      '  transform: translateX(-50%);',
      '  display: none;',
      '  align-items: center;',
      '  gap: 8px;',
      '  max-width: calc(100% - 28px);',
      '  padding: 8px 10px;',
      '  border: 1px solid var(--line, #e2e8f0);',
      '  border-radius: 10px;',
      '  background: color-mix(in srgb, var(--card-solid, #fff) 94%, transparent);',
      '  box-shadow: 0 12px 30px var(--shadow-strong, rgba(15,23,42,.16));',
      '  backdrop-filter: blur(12px);',
      '}',
      '#'+BAR_ID+'.visible { display: flex; }',
      '#'+BAR_ID+' .feng-bms-count {',
      '  padding: 0 5px;',
      '  color: var(--text, #0f172a);',
      '  font-size: 12px;',
      '  font-weight: 850;',
      '  white-space: nowrap;',
      '}',
      '#'+BAR_ID+' button, #'+BAR_ID+' select {',
      '  height: 30px;',
      '  border: 1px solid var(--line, #e2e8f0);',
      '  border-radius: 7px;',
      '  background: var(--card-solid, #fff);',
      '  color: var(--text, #0f172a);',
      '  font-size: 11px;',
      '  font-weight: 800;',
      '}',
      '#'+BAR_ID+' button { padding: 0 10px; cursor: pointer; }',
      '#'+BAR_ID+' button:hover { background: var(--soft, #f8fafc); }',
      '#'+BAR_ID+' .feng-bms-delete { color: var(--danger, #dc2626); }',
      '#'+BAR_ID+' .feng-bms-delete:hover { background: var(--danger-soft, #fef2f2); }',
      '#'+BAR_ID+' select { max-width: 150px; padding: 0 7px; }',
      '#'+BAR_ID+' .feng-bms-move { color: #1d4ed8; }',
      '#'+MARQUEE_ID+' {',
      '  position: fixed;',
      '  z-index: 110;',
      '  display: none;',
      '  pointer-events: none;',
      '  border: 1px dashed #2563eb;',
      '  border-radius: 3px;',
      '  background: rgba(37,99,235,.12);',
      '}',
      '@media (max-width: 720px) {',
      '  #'+BAR_ID+' { left: 14px; right: 14px; transform: none; flex-wrap: wrap; }',
      '  #'+BAR_ID+' select { flex: 1 1 120px; }',
      '}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function createToolbar() {
    if (document.getElementById(BAR_ID)) return document.getElementById(BAR_ID);
    var bar = document.createElement('div');
    bar.id = BAR_ID;
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', text('画布批量操作', 'Bulk canvas actions'));
    bar.innerHTML = [
      '<span class="feng-bms-count"></span>',
      '<select class="feng-bms-project" aria-label="', text('目标项目', 'Target project'), '"></select>',
      '<button class="feng-bms-move" type="button">', text('移动到项目', 'Move to project'), '</button>',
      '<button class="feng-bms-delete" type="button">', text('移入回收站', 'Move to trash'), '</button>',
      '<button class="feng-bms-clear" type="button">', text('取消选择', 'Clear'), '</button>'
    ].join('');
    board.appendChild(bar);
    bar.querySelector('.feng-bms-move').addEventListener('click', moveSelectedToProject);
    bar.querySelector('.feng-bms-delete').addEventListener('click', deleteSelected);
    bar.querySelector('.feng-bms-clear').addEventListener('click', clearSelection);
    return bar;
  }

  function currentCards() {
    return Array.prototype.slice.call(boardWorld.querySelectorAll('.ws-card[data-canvas-id]'));
  }

  function cardId(card) {
    return card && card.dataset ? card.dataset.canvasId : '';
  }

  function cardById(id) {
    return currentCards().find(function (card) { return cardId(card) === String(id); }) || null;
  }

  function selectedCards() {
    return currentCards().filter(function (card) { return selectedIds.has(cardId(card)); });
  }

  function updateToolbar() {
    var bar = createToolbar();
    var count = selectedIds.size;
    bar.querySelector('.feng-bms-count').textContent = text(count + ' 个画布已选择', count + ' canvases selected');
    var select = bar.querySelector('.feng-bms-project');
    var current = typeof currentProjectId === 'undefined' ? '' : String(currentProjectId);
    var list = typeof projects !== 'undefined' && Array.isArray(projects) ? projects : [];
    var oldValue = select.value;
    select.innerHTML = '<option value="">' + text('选择目标项目', 'Target project') + '</option>' + list.map(function (project) {
      var id = String(project.id);
      var name = String(project.name || id).replace(/[<&>"']/g, '');
      return '<option value="' + id.replace(/[<&>"']/g, '') + '"' + (id === current ? ' disabled' : '') + '>' + name + (id === current ? text('（当前）', ' (current)') : '') + '</option>';
    }).join('');
    if (oldValue && Array.prototype.some.call(select.options, function (option) { return option.value === oldValue && !option.disabled; })) {
      select.value = oldValue;
    }
    bar.classList.toggle('visible', count > 0);
  }

  function syncVisuals() {
    currentCards().forEach(function (card) {
      card.classList.toggle('feng-bms-selected', selectedIds.has(cardId(card)));
    });
    updateToolbar();
  }

  function clearSelection() {
    selectedIds.clear();
    syncVisuals();
  }

  function toggleCard(card) {
    var id = cardId(card);
    if (!id) return;
    if (selectedIds.has(id)) selectedIds.delete(id);
    else selectedIds.add(id);
    syncVisuals();
  }

  function setSelectionFromCards(cards) {
    selectedIds.clear();
    cards.forEach(function (card) {
      var id = cardId(card);
      if (id) selectedIds.add(id);
    });
    syncVisuals();
  }

  function isControlTarget(target) {
    return !!(target && target.closest && target.closest('.ws-card-menu, .ws-card-delete-confirm, .ws-card-title-input, .ws-create-card, .ws-card-pop, button, input, textarea, select'));
  }

  function rectFromPoints(a, b) {
    return {
      left: Math.min(a.x, b.x),
      top: Math.min(a.y, b.y),
      right: Math.max(a.x, b.x),
      bottom: Math.max(a.y, b.y)
    };
  }

  function rectsOverlap(a, b) {
    return a.right > b.left + 6 && a.left < b.right - 6 && a.bottom > b.top + 6 && a.top < b.bottom - 6;
  }

  function updateMarquee(e) {
    if (!marquee) return;
    var rect = rectFromPoints(marquee.start, { x: e.clientX, y: e.clientY });
    marquee.el.style.display = 'block';
    marquee.el.style.left = rect.left + 'px';
    marquee.el.style.top = rect.top + 'px';
    marquee.el.style.width = Math.max(0, rect.right - rect.left) + 'px';
    marquee.el.style.height = Math.max(0, rect.bottom - rect.top) + 'px';
    var hits = currentCards().filter(function (card) {
      return rectsOverlap(card.getBoundingClientRect(), rect);
    });
    setSelectionFromCards(hits);
  }

  function finishMarquee() {
    if (!marquee) return;
    var state = marquee;
    document.removeEventListener('mousemove', onMarqueeMove);
    document.removeEventListener('mouseup', onMarqueeUp);
    if (state.el && state.el.parentNode) state.el.parentNode.removeChild(state.el);
    marquee = null;
    if (!state.moved) clearSelection();
    else syncVisuals();
  }

  function onMarqueeMove(e) {
    if (!marquee) return;
    if ((e.buttons & 1) === 0) {
      finishMarquee();
      return;
    }
    var dx = e.clientX - marquee.start.x;
    var dy = e.clientY - marquee.start.y;
    if (!marquee.moved && Math.abs(dx) <= DRAG_THRESHOLD && Math.abs(dy) <= DRAG_THRESHOLD) return;
    marquee.moved = true;
    if (e.cancelable) e.preventDefault();
    updateMarquee(e);
  }

  function onMarqueeUp() {
    finishMarquee();
  }

  function startMarquee(e) {
    if (marquee || multiDrag || e.button !== 0) return;
    if (!(e.ctrlKey || e.metaKey)) return;
    if (isControlTarget(e.target) || e.target.closest('.ws-card')) return;
    if (typeof closeCardMenu === 'function') closeCardMenu();
    e.preventDefault();
    e.stopPropagation();
    var el = document.createElement('div');
    el.id = MARQUEE_ID;
    document.body.appendChild(el);
    marquee = { start: { x: e.clientX, y: e.clientY }, moved: false, el: el };
    document.addEventListener('mousemove', onMarqueeMove);
    document.addEventListener('mouseup', onMarqueeUp);
  }

  function startMultiDrag(e, card) {
    if (marquee || multiDrag || e.button !== 0) return;
    var id = cardId(card);
    if (!id || !selectedIds.has(id) || selectedIds.size < 2) return;
    if (isControlTarget(e.target)) return;
    var selected = selectedCards();
    if (selected.length < 2) return;
    var records = selected.map(function (selectedCard) {
      var selectedId = cardId(selectedCard);
      var item = typeof canvases !== 'undefined' && Array.isArray(canvases)
        ? canvases.find(function (canvas) { return String(canvas.id) === String(selectedId); })
        : null;
      return {
        id: selectedId,
        card: selectedCard,
        canvas: item,
        x: item ? (Number(item.board_x) || 0) : (parseFloat(selectedCard.style.left) || 0),
        y: item ? (Number(item.board_y) || 0) : (parseFloat(selectedCard.style.top) || 0)
      };
    });
    if (records.some(function (record) { return !record.canvas; })) return;
    e.preventDefault();
    e.stopPropagation();
    if (typeof closeCardMenu === 'function') closeCardMenu();
    multiDrag = {
      startWorld: typeof screenToWorld === 'function' ? screenToWorld(e.clientX, e.clientY) : { x: e.clientX, y: e.clientY },
      records: records,
      moved: false
    };
    document.addEventListener('mousemove', onMultiDragMove);
    document.addEventListener('mouseup', finishMultiDrag);
  }

  function onMultiDragMove(e) {
    if (!multiDrag) return;
    if ((e.buttons & 1) === 0) {
      finishMultiDrag();
      return;
    }
    var now = typeof screenToWorld === 'function' ? screenToWorld(e.clientX, e.clientY) : { x: e.clientX, y: e.clientY };
    var dx = now.x - multiDrag.startWorld.x;
    var dy = now.y - multiDrag.startWorld.y;
    if (!multiDrag.moved && Math.abs(dx) * (typeof viewport !== 'undefined' ? viewport.scale : 1) <= DRAG_THRESHOLD && Math.abs(dy) * (typeof viewport !== 'undefined' ? viewport.scale : 1) <= DRAG_THRESHOLD) return;
    multiDrag.moved = true;
    multiDrag.records.forEach(function (record) {
      record.canvas.board_x = record.x + dx;
      record.canvas.board_y = record.y + dy;
      record.card.style.left = record.canvas.board_x + 'px';
      record.card.style.top = record.canvas.board_y + 'px';
      record.card.classList.add('dragging');
    });
    if (e.cancelable) e.preventDefault();
  }

  function finishMultiDrag() {
    if (!multiDrag) return;
    var state = multiDrag;
    document.removeEventListener('mousemove', onMultiDragMove);
    document.removeEventListener('mouseup', finishMultiDrag);
    state.records.forEach(function (record) { record.card.classList.remove('dragging'); });
    multiDrag = null;
    if (!state.moved) return;
    lastAction = {
      type: 'move',
      records: state.records.map(function (record) {
        return { id: record.id, canvas: record.canvas, x: record.x, y: record.y };
      })
    };
    Promise.all(state.records.map(function (record) {
      return typeof persistMeta === 'function'
        ? persistMeta(record.id, { board_x: Math.round(record.canvas.board_x), board_y: Math.round(record.canvas.board_y) })
        : Promise.resolve();
    })).then(function () {
      showStatus('已移动 ' + state.records.length + ' 个画布', 'Moved ' + state.records.length + ' canvases');
    });
  }

  function onMarqueeDown(e) {
    if (e.button !== 0) return;
    var card = e.target.closest && e.target.closest('.ws-card');
    if (card && (e.ctrlKey || e.metaKey) && !isControlTarget(e.target)) {
      e.preventDefault();
      e.stopPropagation();
      toggleCard(card);
      return;
    }
    if (card) {
      startMultiDrag(e, card);
      return;
    }
    startMarquee(e);
  }

  function selectedCanvasObjects() {
    if (typeof canvases === 'undefined' || !Array.isArray(canvases)) return [];
    return canvases.filter(function (canvas) { return selectedIds.has(String(canvas.id)); });
  }

  async function deleteSelected() {
    var ids = Array.from(selectedIds);
    if (!ids.length) return;
    var confirmed = window.confirm(text(
      '确认将 ' + ids.length + ' 个画布移入回收站吗？',
      'Move ' + ids.length + ' canvases to trash?'
    ));
    if (!confirmed) return;
    var oldItems = selectedCanvasObjects();
    var failed = [];
    showStatus('正在移入回收站...', 'Moving to trash...');
    for (var i = 0; i < ids.length; i++) {
      try {
        var response = await fetch('/api/canvases/' + encodeURIComponent(ids[i]), { method: 'DELETE' });
        if (!response.ok) throw new Error('HTTP ' + response.status);
      } catch (error) {
        failed.push(ids[i]);
        console.error('[feng-board-multiselect] delete failed', ids[i], error);
      }
    }
    lastAction = { type: 'delete', items: oldItems.filter(function (item) { return failed.indexOf(String(item.id)) === -1; }) };
    if (typeof canvases !== 'undefined' && Array.isArray(canvases)) {
      canvases = canvases.filter(function (canvas) { return failed.indexOf(String(canvas.id)) !== -1 || !selectedIds.has(String(canvas.id)); });
    }
    clearSelection();
    if (typeof renderBoard === 'function') renderBoard();
    if (typeof renderProjects === 'function') renderProjects();
    if (typeof refreshTrashCount === 'function') refreshTrashCount();
    showStatus(
      failed.length ? ('部分删除失败：' + failed.length + ' 个') : ('已移入回收站：' + ids.length + ' 个画布'),
      failed.length ? ('Partial failure: ' + failed.length) : ('Moved ' + ids.length + ' canvases to trash')
    );
  }

  async function moveSelectedToProject() {
    var select = document.querySelector('#' + BAR_ID + ' .feng-bms-project');
    var projectId = select && select.value;
    var ids = Array.from(selectedIds);
    if (!projectId || !ids.length) return;
    var current = typeof currentProjectId === 'undefined' ? '' : String(currentProjectId);
    if (String(projectId) === current) return;
    var targets = selectedCanvasObjects();
    showStatus('正在移动画布...', 'Moving canvases...');
    var failed = [];
    for (var i = 0; i < targets.length; i++) {
      try {
        var response = await fetch('/api/canvases/' + encodeURIComponent(targets[i].id) + '/meta', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project: projectId })
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        targets[i].project = projectId;
      } catch (error) {
        failed.push(String(targets[i].id));
        console.error('[feng-board-multiselect] move failed', targets[i].id, error);
      }
    }
    clearSelection();
    if (typeof renderBoard === 'function') renderBoard();
    if (typeof renderProjects === 'function') renderProjects();
    showStatus(
      failed.length ? ('部分移动失败：' + failed.length + ' 个') : ('已移动 ' + targets.length + ' 个画布'),
      failed.length ? ('Partial failure: ' + failed.length) : ('Moved ' + targets.length + ' canvases')
    );
  }

  async function undoLastAction() {
    if (!lastAction) return;
    var action = lastAction;
    lastAction = null;
    if (action.type === 'move') {
      for (var i = 0; i < action.records.length; i++) {
        var record = action.records[i];
        if (record.canvas) {
          record.canvas.board_x = record.x;
          record.canvas.board_y = record.y;
        }
        if (typeof persistMeta === 'function') await persistMeta(record.id, { board_x: Math.round(record.x), board_y: Math.round(record.y) });
      }
      if (typeof renderBoard === 'function') renderBoard();
      showStatus('已撤销移动', 'Move undone');
      return;
    }
    if (action.type === 'delete') {
      for (var j = 0; j < action.items.length; j++) {
        var response = await fetch('/api/canvases/' + encodeURIComponent(action.items[j].id) + '/restore', { method: 'POST' });
        if (!response.ok) console.error('[feng-board-multiselect] restore failed', action.items[j].id);
      }
      if (typeof loadAll === 'function') await loadAll();
      showStatus('已撤销删除', 'Delete undone');
    }
  }

  function onKeyDown(e) {
    var target = e.target;
    if (target && target.closest && target.closest('input,textarea,select,[contenteditable="true"]')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      if (!lastAction) return;
      e.preventDefault();
      undoLastAction();
      return;
    }
    if (e.key === 'Escape' && (selectedIds.size || marquee || multiDrag)) {
      e.preventDefault();
      if (marquee) finishMarquee();
      if (multiDrag) finishMultiDrag();
      clearSelection();
    }
  }

  function observeBoard() {
    if (typeof MutationObserver === 'undefined') return;
    observer = new MutationObserver(function () {
      var visibleIds = new Set(currentCards().map(cardId));
      Array.from(selectedIds).forEach(function (id) {
        if (!visibleIds.has(id)) selectedIds.delete(id);
      });
      syncVisuals();
    });
    observer.observe(boardWorld, { childList: true });
  }

  injectStyles();
  createToolbar();
  board.addEventListener('mousedown', onMarqueeDown, true);
  document.addEventListener('keydown', onKeyDown, true);
  observeBoard();
  syncVisuals();
})();
