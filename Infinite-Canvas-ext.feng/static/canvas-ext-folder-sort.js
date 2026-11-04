/*!
 * canvas-ext-folder-sort.js — 画布列表页「项目文件夹」拖拽排序 (feng plugin group)
 *
 * 作用：在画布列表页（/static/canvas-list.html）左侧 #projectList 里，按住 .ws-project-row
 * 上下拖动即可调整项目文件夹顺序，松手后通过官方接口持久化，无需改后端。
 *
 * 持久化（官方接口，与 renameProject 同一调用范式）：
 *   POST /api/projects/{project_id}  body {"order": N}
 *   收集 #projectList 下全部 .ws-project-row 的 dataset.projectId（回收站 #trashEntry 是
 *   #projectList 的兄弟节点，天然不参与排序），按 0..n-1 串行逐个提交。
 *   成功后不调 renderProjects 全量重绘（本地 DOM 已是新顺序），只做防御性同步全局
 *   projects 数组，保证后续 renderProjects（如点击另一行 -> selectProject）不会把顺序弹回旧序。
 *
 * 与行点击的冲突处理（调研结论，官方 canvas-list.js）：
 *   - 行选中是 row.onclick 直接绑定（L244-247），click 在 mousedown+mouseup 之后触发；
 *   - 拖拽超过阈值（5px）后置位 suppressClick，并在 #projectList 上挂 capture 阶段 click
 *     监听（先于目标行 row.onclick 执行）stopPropagation 吞掉该次点击 -> 不会误触发 selectProject；
 *   - 未过阈值则视为普通点击，官方 selectProject 正常触发（拖拽与点击互不冲突）。
 *
 * 共存约束：
 *   - 不修改官方/同事代码；IIFE + window.__fengFolderSortInstalled 幂等；
 *   - 事件委托挂在 #projectList（static 元素）上，renderProjects 重建行后依然有效；
 *   - 样式仅注入一个 <style>（#feng-fs-style），类名统一 feng-fs-* 前缀；
 *   - mousedown 落在 .ws-proj-act（重命名/删除按钮）、行内有重命名输入框、或列表存在
 *     删除确认框时不启动拖拽；
 *   - 拖拽中列表被重绘（如 rename blur -> renderProjects）时通过 isConnected 检测中止拖拽。
 */
(function () {
  'use strict';

  if (window.__fengFolderSortInstalled) return;
  window.__fengFolderSortInstalled = true;

  /* ---------------- 页面守卫：仅画布列表页 ---------------- */
  if (!/canvas-list/i.test(window.location.pathname || '')) return;

  var projectList = document.getElementById('projectList');
  if (!projectList) return;

  var DRAG_THRESHOLD = 5; // px，超过才判定为拖拽（避免误触行点击）
  var STYLE_ID = 'feng-fs-style';
  var drag = null;          // 当前拖拽状态
  var suppressClick = false; // 拖拽结束后吞掉紧随其后的 click（防止 selectProject）

  /* ---------------- 注入样式（最小侵入：cursor / 拖拽态 / 插入线） ---------------- */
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

  /* ---------------- 行收集 ---------------- */
  function rowsInList() {
    return Array.prototype.filter.call(projectList.children, function (el) {
      return el.classList.contains('ws-project-row');
    });
  }

  function collectIds() {
    return rowsInList().map(function (r) { return r.dataset.projectId; }).filter(Boolean);
  }

  /* ---------------- 点击抑制：capture 阶段先于 row.onclick 执行 ---------------- */
  projectList.addEventListener('click', function (e) {
    if (!suppressClick) return;
    suppressClick = false;
    e.stopPropagation();
    e.preventDefault();
  }, true);

  /* ---------------- 拖拽：mousedown 委托 + document 级 mousemove/mouseup（参照 attachCardDrag 范式） ---------------- */
  projectList.addEventListener('mousedown', function (e) {
    if (e.button !== 0) return;
    var row = e.target.closest('.ws-project-row');
    if (!row) return;
    if (e.target.closest('.ws-proj-act')) return;                         // 重命名/删除按钮，保持官方行为
    if (row.querySelector('input')) return;                               // 行内重命名输入中，不拖拽
    if (projectList.querySelector('.ws-project-confirm')) return;         // 有删除确认框，暂不拖拽
    if (rowsInList().length < 2) return;                                  // 单行无可排

    // 清理可能残留的旧拖拽（如鼠标在窗口外松开未触发 mouseup）
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);

    drag = {
      row: row,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      baseline: collectIds(), // 拖动前顺序，用于松手后判断是否真的变了
      target: null            // 当前插入线所在行
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });

  function onMove(e) {
    if (!drag) return;
    if (!drag.row.isConnected) { endDrag(); return; }   // 列表被重绘，拖拽行已脱离 DOM
    if ((e.buttons & 1) === 0) { endDrag(); return; }   // 已在窗口外松开

    var dx = e.clientX - drag.startX;
    var dy = e.clientY - drag.startY;

    if (!drag.moved) {
      if (Math.abs(dx) <= DRAG_THRESHOLD && Math.abs(dy) <= DRAG_THRESHOLD) return;
      drag.moved = true;
      suppressClick = true;                             // 之后的 click 将被吞掉
      drag.row.classList.add('feng-fs-dragging');
      if (e.cancelable) e.preventDefault();             // 拖拽中禁止文本选择
    }

    // 二分查找插入位置（按各行纵向中点，排除被拖拽行）
    var others = rowsInList().filter(function (r) { return r !== drag.row; });
    var lo = 0, hi = others.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      var rect = others[mid].getBoundingClientRect();
      if (e.clientY > rect.top + rect.height / 2) lo = mid + 1;
      else hi = mid;
    }

    // 就地重排：被拖拽行跟随指针移动
    var ref = lo < others.length ? others[lo] : null;
    var next = drag.row.nextElementSibling;
    if (ref ? next !== ref : next !== null) {
      if (ref) projectList.insertBefore(drag.row, ref);
      else projectList.appendChild(drag.row);
    }

    // 插入线反馈：落在目标行上沿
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
    // 拖拽产生的 click 若已触发会被 capture 监听消费；若未触发（窗口外松开）则超时复位
    setTimeout(function () { suppressClick = false; }, 0);
  }

  /* ---------------- 持久化：POST /api/projects/{id} {"order": N} ---------------- */
  async function persistOrder(baseline) {
    var ids = collectIds();
    if (ids.length < 2) return;
    if (ids.join('|') === (baseline || []).join('|')) return; // 顺序未变，跳过网络请求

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
      syncLocalProjects(ids); // 防御性同步全局 projects 数组，避免后续 renderProjects 顺序回弹
      showStatus('已保存排序', 'Order saved');
    } else {
      showStatus('排序保存失败', 'Failed to save order');
    }
  }

  /* 仅就地改序（splice），不重新赋值 projects 引用，保持与官方状态一致 */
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

  /* 复用官方 toast（存在则调用） */
  function showStatus(zh, en) {
    try {
      if (typeof setStatus !== 'function') return;
      setStatus((typeof langIsEn === 'function' && langIsEn()) ? en : zh);
    } catch (e) { /* ignore */ }
  }
})();
