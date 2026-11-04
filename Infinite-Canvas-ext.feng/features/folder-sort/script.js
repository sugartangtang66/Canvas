/*!
 * canvas-ext-folder-sort.js — 画布列表页「项目文件夹」拖拽排序 (feng feature)
 */
(function () {
  'use strict';

  if (window.__fengFolderSortInstalled) return;
  window.__fengFolderSortInstalled = true;

  if (!/canvas-list/i.test(window.location.pathname || '')) return;

  var projectList = document.getElementById('projectList');
  if (!projectList) return;

  var DRAG_THRESHOLD = 5;
  var STYLE_ID = 'feng-fs-style';
  var drag = null;
  var suppressClick = false;

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    var css = [
      '#projectList .ws-project-row { cursor: grab; user-select: none; -webkit-user-select: none; }',
      '#projectList .ws-project-row:active { cursor: grabbing; }',
      '#projectList .ws-project-row .ws-project-name-input { cursor: text; user-select: text; -webkit-user-select: text; }',
      '#projectList .ws-project-row.feng-fs-dragging { opacity: .55; background: var(--soft, rgba(99,102,241,.1)); outline: 1px dashed var(--strong, #6366f1); outline-offset: -1px; }',
      '#projectList .ws-project-row.feng-fs-drop-before { box-shadow: 0 -2px 0 0 var(--strong, #6366f1); }'
    ].join('\n');
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }
  injectStyles();

  function rowsInList() {
    return Array.prototype.filter.call(projectList.children, function (el) {
      return el.classList.contains('ws-project-row');
    });
  }

  function collectIds() {
    return rowsInList().map(function (r) { return r.dataset.projectId; }).filter(Boolean);
  }

  projectList.addEventListener('click', function (e) {
    if (!suppressClick) return;
    suppressClick = false;
    e.stopPropagation();
    e.preventDefault();
  }, true);

  projectList.addEventListener('mousedown', function (e) {
    if (e.button !== 0) return;
    var row = e.target.closest('.ws-project-row');
    if (!row) return;
    if (e.target.closest('.ws-proj-act')) return;
    if (row.querySelector('input')) return;
    if (projectList.querySelector('.ws-project-confirm')) return;
    if (rowsInList().length < 2) return;

    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);

    drag = {
      row: row,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      baseline: collectIds(),
      target: null
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });

  function onMove(e) {
    if (!drag) return;
    if (!drag.row.isConnected) { endDrag(); return; }
    if ((e.buttons & 1) === 0) { endDrag(); return; }

    var dx = e.clientX - drag.startX;
    var dy = e.clientY - drag.startY;

    if (!drag.moved) {
      if (Math.abs(dx) <= DRAG_THRESHOLD && Math.abs(dy) <= DRAG_THRESHOLD) return;
      drag.moved = true;
      suppressClick = true;
      drag.row.classList.add('feng-fs-dragging');
      if (e.cancelable) e.preventDefault();
    }

    var others = rowsInList().filter(function (r) { return r !== drag.row; });
    var lo = 0, hi = others.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      var rect = others[mid].getBoundingClientRect();
      if (e.clientY > rect.top + rect.height / 2) lo = mid + 1;
      else hi = mid;
    }

    var ref = lo < others.length ? others[lo] : null;
    var next = drag.row.nextElementSibling;
    if (ref ? next !== ref : next !== null) {
      if (ref) projectList.insertBefore(drag.row, ref);
      else projectList.appendChild(drag.row);
    }

    if (drag.target && drag.target !== ref) drag.target.classList.remove('feng-fs-drop-before');
    if (ref) ref.classList.add('feng-fs-drop-before');
    drag.target = ref;
  }

  function onUp() {
    var d = drag;
    if (!d) return;
    endDrag();
    if (d.moved) persistOrder(d.baseline);
  }

  function endDrag() {
    if (!drag) return;
    drag.row.classList.remove('feng-fs-dragging');
    if (drag.target) drag.target.classList.remove('feng-fs-drop-before');
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    drag = null;
    setTimeout(function () { suppressClick = false; }, 0);
  }

  async function persistOrder(baseline) {
    var ids = collectIds();
    if (ids.length < 2) return;
    if (ids.join('|') === (baseline || []).join('|')) return;

    var ok = true;
    for (var i = 0; i < ids.length; i++) {
      try {
        var res = await fetch('/api/projects/' + encodeURIComponent(ids[i]), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ order: i })
        });
        if (!res.ok) throw new Error('save order failed: HTTP ' + res.status);
      } catch (err) {
        ok = false;
        console.error('[feng-folder-sort] save order failed for', ids[i], err);
        break;
      }
    }

    if (ok) {
      syncLocalProjects(ids);
      showStatus('已保存排序', 'Order saved');
    } else {
      showStatus('排序保存失败', 'Failed to save order');
    }
  }

  function syncLocalProjects(ids) {
    try {
      if (typeof projects === 'undefined' || !Array.isArray(projects)) return;
      var byId = {};
      projects.forEach(function (p) { byId[String(p.id)] = p; });
      var reordered = [];
      ids.forEach(function (id) {
        var p = byId[String(id)];
        if (p) reordered.push(p);
      });
      projects.forEach(function (p) {
        if (reordered.indexOf(p) === -1) reordered.push(p);
      });
      reordered.forEach(function (p, i) { p.order = i; });
      projects.length = 0;
      Array.prototype.push.apply(projects, reordered);
    } catch (err) {
      console.error('[feng-folder-sort] sync projects failed', err);
    }
  }

  function showStatus(zh, en) {
    try {
      if (typeof setStatus !== 'function') return;
      setStatus((typeof langIsEn === 'function' && langIsEn()) ? en : zh);
    } catch (e) { }
  }
})();
