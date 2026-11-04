/*!
 * canvas-ext-workflow.js — 收藏工作流 / 插入收藏 / 复制粘贴 (feng feature)
 */
(function () {
  'use strict';

  if (window.__fengWorkflowInstalled) return;
  window.__fengWorkflowInstalled = true;

  var nodesRoot = document.getElementById('nodes');
  var toolbarRoot = document.getElementById('quickToolbar');
  var isEditorPage = /\/canvas\.html$/i.test(window.location.pathname || '');
  if (!nodesRoot || !toolbarRoot || !isEditorPage) return;

  var API_BASE = '/api/custom/feng/workflows';
  var STYLE_ID = 'feng-wf-style';
  var SAVE_BTN_ID = 'fengWfSaveBtn';
  var INSERT_BTN_ID = 'fengWfInsertBtn';
  var COPY_BTN_ID = 'fengWfCopyBtn';
  var PASTE_BTN_ID = 'fengWfPasteBtn';
  var CLIPBOARD_KEY = 'feng_wf_clipboard';

  function canvasId() {
    try { return new URLSearchParams(window.location.search).get('id') || ''; }
    catch (e) { return ''; }
  }

  function toast(msg) {
    try {
      if (typeof window.setStatus === 'function') window.setStatus(String(msg));
      else console.log('[feng-wf]', msg);
    } catch (e) { }
  }

  function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

  function makeUid(prefix) {
    var p = String(prefix || 'n');
    try { if (typeof window.uid === 'function') return window.uid(p); } catch (e) { }
    return p + '_' + Math.random().toString(16).slice(2) + '_' + Date.now();
  }

  function idPrefix(oldId, type) {
    var s = String(oldId || '');
    var i = s.indexOf('_');
    var prefix = i > 0 ? s.slice(0, i) : '';
    if (prefix) return prefix;
    return String(type || 'n').slice(0, 24) || 'n';
  }

  function toolbarHost() {
    return toolbarRoot.querySelector('.toolbar-fixed') ||
           toolbarRoot.querySelector('.toolbar-items') ||
           toolbarRoot;
  }

  async function fetchCanvas(cid) {
    var res = await fetch('/api/canvases/' + encodeURIComponent(cid), { cache: 'no-store' });
    if (!res.ok) throw new Error('获取画布数据失败 (' + res.status + ')');
    var data = await res.json();
    var canvas = data && data.canvas ? data.canvas : null;
    if (!canvas || typeof canvas !== 'object') throw new Error('画布不存在');
    return canvas;
  }

  function collectSelectedIds() {
    var ids = [];
    var els = nodesRoot.querySelectorAll('#nodes .node.selected, .node.selected[data-id]');
    els.forEach(function (el) {
      var id = el.dataset && el.dataset.id;
      if (id && ids.indexOf(id) === -1) ids.push(id);
    });
    return ids;
  }

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '.feng-wf-ico{font-size:14px;font-style:normal;line-height:1;width:16px;height:16px;display:inline-flex;align-items:center;justify-content:center;color:#f59e0b;}',
      '.feng-wf-ico--insert{font-size:12px;letter-spacing:-2px;width:18px;}',
      '.feng-wf-modal{position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;font-family:inherit;}',
      '.feng-wf-panel{width:min(480px,92vw);max-height:86vh;background:#fff;color:#1f2430;border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.35);display:flex;flex-direction:column;overflow:hidden;}',
      '.feng-wf-head{display:flex;align-items:center;justify-content:space-between;padding:12px 16px;border-bottom:1px solid #e5e7eb;font-size:15px;font-weight:700;}',
      '.feng-wf-close{background:none;border:none;font-size:20px;line-height:1;cursor:pointer;color:#6b7280;padding:4px 8px;}',
      '.feng-wf-close:hover{color:#1f2430;}',
      '.feng-wf-body{padding:14px 16px;overflow-y:auto;display:flex;flex-direction:column;gap:12px;font-size:13px;color:#374151;}',
      '.feng-wf-hint{color:#6b7280;font-size:12px;}',
      '.feng-wf-name-input{padding:8px 10px;border:1px solid #d1d5db;border-radius:6px;font-size:14px;width:100%;box-sizing:border-box;color:#1f2430;background:#fff;}',
      '.feng-wf-name-input:focus{outline:none;border-color:#4f8cff;box-shadow:0 0 0 2px rgba(79,140,255,.18);}',
      '.feng-wf-list{display:flex;flex-direction:column;gap:6px;max-height:52vh;overflow-y:auto;padding-right:2px;}',
      '.feng-wf-item{display:flex;align-items:center;gap:8px;padding:9px 10px;border:1px solid #e5e7eb;border-radius:8px;cursor:pointer;transition:border-color .12s ease,background .12s ease;}',
      '.feng-wf-item:hover{background:#f3f4f6;border-color:#cbd5e1;}',
      '.feng-wf-item.is-selected{border-color:#4f8cff;background:#eff6ff;box-shadow:0 0 0 1px #4f8cff;}',
      '.feng-wf-item-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}',
      '.feng-wf-item-name{font-size:13px;font-weight:600;color:#1f2430;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.feng-wf-item-meta{font-size:11px;color:#9ca3af;}',
      '.feng-wf-item-del{flex:0 0 auto;width:24px;height:24px;border:none;border-radius:6px;background:transparent;color:#9ca3af;cursor:pointer;font-size:13px;line-height:1;display:flex;align-items:center;justify-content:center;}',
      '.feng-wf-item-del:hover{background:#fee2e2;color:#dc2626;}',
      '.feng-wf-empty{color:#9ca3af;font-size:12px;text-align:center;padding:18px 0;}',
      '.feng-wf-loading{color:#9ca3af;font-size:12px;text-align:center;padding:14px 0;}',
      '.feng-wf-error{color:#dc2626;font-size:12px;text-align:center;padding:14px 0;}',
      '.feng-wf-foot{display:flex;justify-content:flex-end;gap:8px;padding:12px 16px;border-top:1px solid #e5e7eb;}',
      '.feng-wf-btn{padding:8px 16px;border-radius:6px;border:1px solid #d1d5db;background:#fff;cursor:pointer;font-size:13px;color:#1f2430;line-height:1.5;transition:background .12s ease;}',
      '.feng-wf-btn:hover{background:#f3f4f6;}',
      '.feng-wf-btn:disabled{opacity:.5;cursor:not-allowed;}',
      '.feng-wf-btn-primary{background:#4f8cff;border-color:#4f8cff;color:#fff;}',
      '.feng-wf-btn-primary:hover{background:#3b78e6;}',
      '.feng-wf-btn-danger{background:#fff;border-color:#fca5a5;color:#dc2626;}',
      '.feng-wf-btn-danger:hover{background:#fee2e2;}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function closeModal() {
    var modal = document.getElementById('fengWfModal');
    if (modal) modal.remove();
    if (window.__fengWfModalKeyHandler) {
      document.removeEventListener('keydown', window.__fengWfModalKeyHandler);
      window.__fengWfModalKeyHandler = null;
    }
  }

  function openModal(title, bodyHtml, footHtml) {
    closeModal();
    var modal = document.createElement('div');
    modal.id = 'fengWfModal';
    modal.className = 'feng-wf-modal';
    modal.innerHTML =
      '<div class="feng-wf-panel">' +
      '  <div class="feng-wf-head"><span>' + title + '</span>' +
      '    <button type="button" class="feng-wf-close" aria-label="关闭">\u00d7</button></div>' +
      '  <div class="feng-wf-body">' + (bodyHtml || '') + '</div>' +
      '  <div class="feng-wf-foot">' + (footHtml || '') + '</div>' +
      '</div>';
    document.body.appendChild(modal);
    var panel = modal.querySelector('.feng-wf-panel');
    panel.addEventListener('click', function (e) { e.stopPropagation(); });
    modal.addEventListener('click', function (e) { if (e.target === modal) closeModal(); });
    modal.querySelector('.feng-wf-close').addEventListener('click', closeModal);
    window.__fengWfModalKeyHandler = function (e) {
      if (e.key === 'Escape') closeModal();
    };
    document.addEventListener('keydown', window.__fengWfModalKeyHandler);
    return modal;
  }

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtTime(ts) {
    var n = Number(ts);
    if (!n) return '';
    if (n < 10000000000) n *= 1000;
    var d = new Date(n);
    if (isNaN(d.getTime())) return '';
    try {
      return d.toLocaleString(window.StudioI18n && typeof window.StudioI18n.lang === 'function' && window.StudioI18n.lang() === 'en' ? 'en-US' : 'zh-CN',
        { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch (e) { return d.toLocaleDateString(); }
  }

  function fmtClock(ts) {
    var n = Number(ts);
    if (!n) return '';
    if (n < 10000000000) n *= 1000;
    var d = new Date(n);
    if (isNaN(d.getTime())) return '';
    var h = d.getHours();
    var m = d.getMinutes();
    return (h < 10 ? '0' + h : h) + ':' + (m < 10 ? '0' + m : m);
  }

  function addToolbarButton(id, title, iconHtml, label, onClick) {
    if (document.getElementById(id)) return;
    var host = toolbarHost();
    if (!host) return;
    var btn = document.createElement('button');
    btn.id = id;
    btn.className = 'tool-btn feng-wf-toolbtn';
    btn.type = 'button';
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.innerHTML = iconHtml + '<span>' + escHtml(label) + '</span>';
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      onClick();
    });
    host.appendChild(btn);
  }

  function mountToolbarButtons() {
    if (document.getElementById(SAVE_BTN_ID) && document.getElementById(INSERT_BTN_ID) &&
        document.getElementById(COPY_BTN_ID) && document.getElementById(PASTE_BTN_ID)) return;
    var star = '<i class="feng-wf-ico" aria-hidden="true">\u2605</i>';
    var starArrow = '<i class="feng-wf-ico feng-wf-ico--insert" aria-hidden="true">\u2605\u2198</i>';
    var copyIco = '<i class="feng-wf-ico" aria-hidden="true">\u29C9</i>';
    var pasteIco = '<i class="feng-wf-ico feng-wf-ico--insert" aria-hidden="true">\u29C9\u2198</i>';
    addToolbarButton(SAVE_BTN_ID, '收藏选中为工作流', star, '收藏', function () {
      saveWorkflow();
    });
    addToolbarButton(COPY_BTN_ID, '复制选中工作流', copyIco, '复制', function () {
      copyWorkflow();
    });
    addToolbarButton(PASTE_BTN_ID, '粘贴工作流', pasteIco, '粘贴', function () {
      openPasteModal();
    });
    addToolbarButton(INSERT_BTN_ID, '插入收藏工作流', starArrow, '插入收藏', function () {
      openInsertModal();
    });
  }

  async function collectSelectedWorkflow(actionLabel) {
    var cid = canvasId();
    if (!cid) throw new Error('未找到画布 ID（请从 ?id= 参数打开画布）');

    var selectedIds = collectSelectedIds();
    if (!selectedIds.length) throw new Error('请先选中要' + (actionLabel || '操作') + '的节点');

    try { if (typeof window.saveCanvas === 'function') await window.saveCanvas(); } catch (e) { }
    await sleep(300);

    var canvas = await fetchCanvas(cid);
    var idSet = new Set(selectedIds);
    var pickedNodes = (canvas.nodes || []).filter(function (n) { return n && idSet.has(n.id); });
    if (!pickedNodes.length) throw new Error('选中的节点未在画布数据中找到，请刷新后重试');

    var pickedConnections = (canvas.connections || []).filter(function (c) {
      return c && idSet.has(c.from) && idSet.has(c.to);
    });

    return { nodes: pickedNodes, connections: pickedConnections, title: canvas.title };
  }

  async function saveWorkflow() {
    var cid = canvasId();
    if (!cid) return toast('未找到画布 ID（请从 ?id= 参数打开画布）');

    var picked;
    try { picked = await collectSelectedWorkflow('收藏'); }
    catch (e) { return toast(e.message || '获取选中数据失败'); }

    var pickedNodes = picked.nodes;
    var pickedConnections = picked.connections;

    var defaultName = ((picked.title || '未命名画布').replace(/[\\/:*?"<>|]+/g, ' ').trim() || '未命名画布') + ' 工作流';
    openNameModal(
      defaultName,
      '收藏 ' + pickedNodes.length + ' 个节点 / ' + pickedConnections.length + ' 条连线，输出图与视频会一并保留。',
      async function (name) {
        try {
          var res = await fetch(API_BASE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: name, nodes: pickedNodes, connections: pickedConnections })
          });
          if (!res.ok) throw new Error('保存失败 (' + res.status + ')');
          var data = await res.json();
          closeModal();
          if (data && data.workflow) {
            toast('已收藏「' + (data.workflow.name || name) + '」（' + (data.workflow.nodes || []).length + ' 节点）');
          } else {
            toast('已收藏');
          }
        } catch (e) {
          toast(e.message || '收藏失败');
        }
      },
      '收藏'
    );
  }

  function openNameModal(defaultValue, hint, onConfirm, confirmLabel) {
    var modal = openModal(
      '收藏为工作流',
      '<input type="text" class="feng-wf-name-input" value="' + escHtml(defaultValue || '') +
        '" placeholder="输入工作流名称" maxlength="60" autocomplete="off">' +
        (hint ? '<div class="feng-wf-hint">' + escHtml(hint) + '</div>' : ''),
      '<button type="button" class="feng-wf-btn" data-wf-cancel>取消</button>' +
        '<button type="button" class="feng-wf-btn feng-wf-btn-primary" data-wf-confirm>' + escHtml(confirmLabel || '确认') + '</button>'
    );
    var input = modal.querySelector('.feng-wf-name-input');
    var confirmBtn = modal.querySelector('[data-wf-confirm]');
    var cancelBtn = modal.querySelector('[data-wf-cancel]');
    input.focus();
    input.select();

    function submit() {
      var name = input.value.trim();
      if (!name) { input.focus(); return; }
      confirmBtn.disabled = true;
      onConfirm(name);
    }
    confirmBtn.addEventListener('click', submit);
    cancelBtn.addEventListener('click', closeModal);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
  }

  async function copyWorkflow() {
    var picked;
    try { picked = await collectSelectedWorkflow('复制'); }
    catch (e) { return toast(e.message || '获取选中数据失败'); }

    var clip = {
      nodes: picked.nodes,
      connections: picked.connections,
      saved_at: Date.now(),
      node_count: picked.nodes.length,
      conn_count: picked.connections.length
    };

    try {
      localStorage.setItem(CLIPBOARD_KEY, JSON.stringify(clip));
      toast('已复制 ' + picked.nodes.length + ' 个节点 / ' + picked.connections.length +
        ' 条连线，可到任意项目画布粘贴');
    } catch (e) {
      toast('复制失败：无法写入本地剪贴板');
    }
  }

  function readClipboard() {
    var raw = null;
    try { raw = localStorage.getItem(CLIPBOARD_KEY); } catch (e) { return null; }
    if (!raw) return null;
    var clip = null;
    try { clip = JSON.parse(raw); } catch (e) { clip = null; }
    if (!clip || typeof clip !== 'object' ||
        !Array.isArray(clip.nodes) || !Array.isArray(clip.connections)) {
      try { localStorage.removeItem(CLIPBOARD_KEY); } catch (e) { }
      return null;
    }
    return clip;
  }

  function openPasteModal() {
    var cid = canvasId();
    if (!cid) return toast('未找到画布 ID（请从 ?id= 参数打开画布）');

    var clip = readClipboard();
    if (!clip || !clip.nodes.length) return toast('剪贴板为空，请先复制工作流');

    var summary = clip.nodes.length + ' 个节点 / ' + (clip.connections || []).length + ' 条连线' +
      (clip.saved_at ? '（复制于 ' + fmtClock(clip.saved_at) + '）' : '');

    var modal = openModal(
      '粘贴工作流',
      '<div class="feng-wf-hint">将把以下内容合并到当前画布（输出图/视频一并保留，粘贴后自动刷新）：</div>' +
        '<div class="feng-wf-item is-selected"><div class="feng-wf-item-main">' +
        '  <div class="feng-wf-item-name">' + escHtml(summary) + '</div>' +
        '  <div class="feng-wf-item-meta">localStorage 剪贴板 · 任意项目画布可用</div>' +
        '</div></div>',
      '<button type="button" class="feng-wf-btn" data-wf-cancel>取消</button>' +
        '<button type="button" class="feng-wf-btn feng-wf-btn-primary" data-wf-confirm>粘贴到画布</button>'
    );
    var confirmBtn = modal.querySelector('[data-wf-confirm]');
    var cancelBtn = modal.querySelector('[data-wf-cancel]');
    cancelBtn.addEventListener('click', closeModal);

    confirmBtn.addEventListener('click', function () {
      confirmBtn.disabled = true;
      confirmBtn.textContent = '粘贴中…';
      insertWorkflowIntoCanvas(clip.nodes, clip.connections, '剪贴板粘贴')
        .then(function () { })
        .catch(function (e) {
          confirmBtn.disabled = false;
          confirmBtn.textContent = '粘贴到画布';
          toast(e.message || '粘贴失败');
        });
    });
  }

  async function openInsertModal() {
    var cid = canvasId();
    if (!cid) return toast('未找到画布 ID（请从 ?id= 参数打开画布）');

    var modal = openModal(
      '插入收藏工作流',
      '<div class="feng-wf-loading">加载中…</div>',
      '<button type="button" class="feng-wf-btn" data-wf-cancel>取消</button>' +
        '<button type="button" class="feng-wf-btn feng-wf-btn-primary" data-wf-insert disabled>插入到画布</button>'
    );
    var listBox = modal.querySelector('.feng-wf-body');
    var insertBtn = modal.querySelector('[data-wf-insert]');
    var cancelBtn = modal.querySelector('[data-wf-cancel]');
    cancelBtn.addEventListener('click', closeModal);

    var selectedId = '';
    var wfList = [];

    function renderList() {
      if (!wfList.length) {
        listBox.innerHTML = '<div class="feng-wf-empty">暂无收藏的工作流，先在画布上选中节点点「收藏」</div>';
        return;
      }
      listBox.innerHTML =
        '<div class="feng-wf-list">' + wfList.map(function (w) {
          return '<div class="feng-wf-item' + (w.id === selectedId ? ' is-selected' : '') + '" data-wf-id="' + escHtml(w.id) + '">' +
            '<div class="feng-wf-item-main">' +
            '  <div class="feng-wf-item-name">' + escHtml(w.name || '未命名工作流') + '</div>' +
            '  <div class="feng-wf-item-meta">' + (Number(w.nodes_count) || 0) + ' 节点 · ' + (Number(w.connections_count) || 0) + ' 连线' +
            (w.created_at ? ' · ' + escHtml(fmtTime(w.created_at)) : '') + '</div>' +
            '</div>' +
            '<button type="button" class="feng-wf-item-del" title="删除该收藏" aria-label="删除">\u2715</button>' +
            '</div>';
        }).join('') + '</div>';
    }

    function bindListEvents() {
      listBox.querySelectorAll('.feng-wf-item').forEach(function (item) {
        item.addEventListener('click', function () {
          selectedId = item.dataset.wfId;
          renderList();
          bindListEvents();
          insertBtn.disabled = !selectedId;
        });
      });
      listBox.querySelectorAll('.feng-wf-item-del').forEach(function (delBtn) {
        delBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          var item = delBtn.closest('.feng-wf-item');
          var wfId = item && item.dataset.wfId;
          var wf = wfList.find(function (w) { return w.id === wfId; });
          if (!wfId || !wf) return;
          if (!window.confirm('删除收藏「' + (wf ? wf.name : '') + '」？')) return;
          deleteWorkflow(wfId);
        });
      });
    }

    insertBtn.addEventListener('click', function () {
      if (!selectedId) return;
      insertBtn.disabled = true;
      insertBtn.textContent = '插入中…';
      insertWorkflow(selectedId)
        .then(function () { })
        .catch(function (e) {
          insertBtn.disabled = false;
          insertBtn.textContent = '插入到画布';
          toast(e.message || '插入失败');
        });
    });

    try {
      var res = await fetch(API_BASE, { cache: 'no-store' });
      if (!res.ok) throw new Error('获取收藏列表失败 (' + res.status + ')');
      var data = await res.json();
      wfList = Array.isArray(data && data.workflows) ? data.workflows : [];
      renderList();
      bindListEvents();
    } catch (e) {
      listBox.innerHTML = '<div class="feng-wf-error">' + escHtml(e.message || '获取收藏列表失败') + '</div>';
    }
  }

  async function deleteWorkflow(wfId) {
    try {
      var res = await fetch(API_BASE + '/' + encodeURIComponent(wfId), { method: 'DELETE' });
      if (!res.ok) throw new Error('删除失败 (' + res.status + ')');
      var data = await res.json();
      if (data && data.ok === false) throw new Error('删除失败');
      toast('已删除收藏');
      closeModal();
      openInsertModal();
    } catch (e) {
      toast(e.message || '删除失败');
    }
  }

  function insertionOffset(canvas, srcNodes) {
    var xs = srcNodes.map(function (n) { return Number(n.x || 0); });
    var ys = srcNodes.map(function (n) { return Number(n.y || 0); });
    var minX = Math.min.apply(null, xs);
    var minY = Math.min.apply(null, ys);
    var vp = canvas && canvas.viewport;
    var boardEl = document.getElementById('board');
    if (vp && boardEl &&
        Number.isFinite(Number(vp.x)) && Number.isFinite(Number(vp.y)) &&
        Number.isFinite(Number(vp.scale)) && Number(vp.scale) > 0) {
      var rect = boardEl.getBoundingClientRect();
      var scale = Number(vp.scale) || 1;
      var wx = (rect.width / 2 - Number(vp.x)) / scale;
      var wy = (rect.height / 2 - Number(vp.y)) / scale;
      return { dx: wx - minX, dy: wy - minY };
    }
    return { dx: 200, dy: 200 };
  }

  async function insertWorkflowIntoCanvas(nodes, connections, wfName) {
    var cid = canvasId();
    if (!cid) throw new Error('未找到画布 ID');

    var srcNodes = (nodes || []).filter(Boolean);
    var srcConnections = (connections || []).filter(Boolean);
    if (!srcNodes.length) throw new Error('没有可插入的节点');

    var canvas = await fetchCanvas(cid);
    var off = insertionOffset(canvas, srcNodes);

    var idMap = new Map();
    var newNodes = srcNodes.map(function (n) {
      var copy = JSON.parse(JSON.stringify(n));
      var oldId = String(copy.id || '');
      copy.id = makeUid(idPrefix(oldId, copy.type));
      copy.x = Number(copy.x || 0) + off.dx;
      copy.y = Number(copy.y || 0) + off.dy;
      delete copy.running;
      delete copy.runStatus;
      delete copy.runError;
      if (oldId) idMap.set(oldId, copy.id);
      return copy;
    });

    newNodes.forEach(function (node) {
      if ((node.type === 'group' || node.type === 'promptGroup') && Array.isArray(node.items)) {
        node.items = node.items
          .map(function (id) { return idMap.get(id); })
          .filter(Boolean);
      }
      if (Array.isArray(node.inputs)) {
        node.inputs = node.inputs
          .map(function (id) { return idMap.get(id); })
          .filter(Boolean);
      }
    });

    var newConnections = srcConnections
      .map(function (c) {
        var from = idMap.get(c.from);
        var to = idMap.get(c.to);
        if (!from || !to) return null;
        var copy = {};
        Object.keys(c).forEach(function (k) { copy[k] = c[k]; });
        copy.id = makeUid('c');
        copy.from = from;
        copy.to = to;
        return copy;
      })
      .filter(Boolean);

    var mergedNodes = (canvas.nodes || []).concat(newNodes);
    var mergedConnections = (canvas.connections || []).concat(newConnections);

    var payload = {
      title: canvas.title,
      icon: canvas.icon || '\u{1F9E9}',
      nodes: mergedNodes,
      connections: mergedConnections,
      logs: Array.isArray(canvas.logs) ? canvas.logs : [],
      settings: canvas.settings || {},
      base_updated_at: Number(canvas.updated_at || 0)
    };
    if (canvas.viewport && typeof canvas.viewport === 'object') payload.viewport = canvas.viewport;

    var putRes = await fetch('/api/canvases/' + encodeURIComponent(cid), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (putRes.status === 409) throw new Error('画布已被其他页面更新，请刷新后重试');
    if (!putRes.ok) throw new Error('保存画布失败 (' + putRes.status + ')');

    closeModal();
    toast('已插入 ' + newNodes.length + ' 个节点' + (wfName ? '（' + wfName + '）' : '') + '，刷新画布…');
    setTimeout(function () { window.location.reload(); }, 600);
  }

  async function insertWorkflow(wfId) {
    var wfRes = await fetch(API_BASE + '/' + encodeURIComponent(wfId), { cache: 'no-store' });
    if (!wfRes.ok) throw new Error('获取收藏失败 (' + wfRes.status + ')');
    var wfData = await wfRes.json();
    var wf = wfData && wfData.workflow;
    if (!wf) throw new Error('该收藏工作流不存在或已被删除');
    return insertWorkflowIntoCanvas(wf.nodes || [], wf.connections || [], wf.name || '');
  }

  function init() {
    injectStyle();
    mountToolbarButtons();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
