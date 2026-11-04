/*!
 * canvas-ext-ps-edit.js — 弹窗「PS 编辑」联动按钮（feng 插件组）
 *
 * 注入位置（两处，与 spec 的红框一致）：
 *   1) 生成结果弹窗 outputLightbox —— 底部操作栏 .output-preview-actions
 *      （与「下载 / 下载全部 / 关闭」同一排，插在关闭按钮左侧）
 *   2) 图片预览/编辑弹窗 imageEditModal —— 底部操作栏 .image-edit-actions
 *      （与「重置 / 取消 / 应用裁剪」同一排，插在取消按钮左侧）
 *     需改到右上角（关闭按钮左侧）时，只改常量 EDIT_MODAL_SLOT = 'head'。
 *
 * 关键约束：
 * - 用原图 URL，绝不用 /api/media-preview 缩略图：优先读官方全局
 *   currentOutputLightboxUrl / cropState.nodeId → 画布节点 node.url，反解 /api/media-preview、
 *   /api/download-output 兜底；服务端（ps_bridge_service）还会再还原一次，双保险。
 * - 幂等：按钮带固定 id + data 标记，注入前查重；MutationObserver 只做「丢失后补齐」。
 * - 阻止冒泡：capture 阶段 mousedown/click 全程 preventDefault + stopPropagation
 *   （+stopImmediatePropagation），不会触发灯箱关闭、画布拖动与图片预览。
 * - 不破坏下载/关闭/预览：只 insert 新节点，不改动官方已有按钮及其事件绑定。
 * - 不改官方源码：本文件由 ext_bootstrap.py 的 HTTP 中间件注入，官方 canvas.html / canvas.js 零改动。
 *
 * 桥接方式（两段，本机直开优先、旧 UXP 队列兜底）：
 *   1) 首选：网页 → POST /api/custom/feng/ps-open
 *        → 本机后端下载原图到 data/ps-open → subprocess.Popen(Photoshop.exe, 本地原图)
 *        → 成功提示「已用本机 Photoshop 打开」，完全不依赖 UXP 面板是否在线。
 *   2) 兜底：直开失败（未装 PS / 启动异常 / 原图下载失败）→ 自动回退旧队列：
 *        网页 → POST /api/custom/feng/ps-edits（后端队列）
 *            → UXP 面板轮询 /pending 并置入 PS → POST /{id}/ack
 *        面板不在线时友好降级：提示用户打开面板连接 + 一键复制原图链接。
 *
 * ============================ 半自动「同步回画布」 ============================
 * PS 里保存后，回到画布点「同步回画布」（两个弹窗都有）：
 *   1) 前端带上 canvasId / nodeId / oldUrl，优先用本次 ps-open 记录的本机路径
 *      （sessionStorage 缓存 → 后端 /api/custom/feng/ps-open/records 兜底；
 *       不依赖任何 watcher，也不去猜测 PS 是否保存过）。
 *   2) 浏览器不能直接把本机路径当文件上传，所以路径由后端读取（严格白名单：
 *      data/ps-open 目录 + 本次任务记录路径）；路径不可用/无记录时弹 file input
 *      让用户选择 Photoshop 刚保存的图片。
 *   3) 后端 POST /api/custom/feng/ps-sync：把图片落到画布可访问的存储目录
 *      （官方 assets/input），把目标节点里的旧地址换成新地址，用上游 save_canvas 保存。
 *   4) 成功后前端同步更新本地 nodes（node.url / node.images[].url /
 *      node.generatedOutputs[]）、刷新当前预览（灯箱 / 图片编辑弹窗）、render +
 *      scheduleSave，并给出清晰提示；重复点击是幂等的。
 */
(function () {
  'use strict';

  if (window.__FengPsEdit) return; // 幂等，防止重复初始化
  window.__FengPsEdit = true;

  var API_ENQUEUE = '/api/custom/feng/ps-edits';
  var API_OPEN = '/api/custom/feng/ps-open';
  var API_OPEN_RECORDS = '/api/custom/feng/ps-open/records';
  var API_SYNC = '/api/custom/feng/ps-sync';

  /* imageEditModal 的按钮落点：'actions' = 底部操作栏（默认），'head' = 右上角（关闭按钮左侧）。 */
  var EDIT_MODAL_SLOT = 'actions';

  var BTN_LIGHTBOX_ID = 'fengPsEditLightboxBtn';
  var BTN_EDIT_ID = 'fengPsEditEditBtn';
  var BTN_SYNC_LIGHTBOX_ID = 'fengPsSyncLightboxBtn';
  var BTN_SYNC_EDIT_ID = 'fengPsSyncEditBtn';
  var PICKER_ID = 'fengPsSyncFilePicker';
  var STORE_PREFIX = 'fengPsOpenRecord:'; // sessionStorage: 画布/节点 → 本次 PS 打开的本机路径
  var TOAST_ID = 'fengPsEditToast';
  var STYLE_ID = 'feng-ps-edit-style';

  var PS_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" ' +
    'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
    'stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="3" y="3" width="18" height="18" rx="3"/>' +
    '<path d="M8 15.5V9h2.2a2.15 2.15 0 0 1 0 4.3H8"/>' +
    '<path d="M14 12.2c.7-.55 1.4-.75 2.1-.6 1.1.24 1.6.9 1.6 2V15.5"/></svg>';

  var COPY_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" ' +
    'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
    'stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="9" y="9" width="12" height="12" rx="2"/>' +
    '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';

  /* 同步回画布：向下箭头落入托盘（PS 保存 → 回到画布节点） */
  var SYNC_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" ' +
    'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
    'stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 3v10"/><path d="m8 9 4 4 4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>';

  /* 样式内联注入，不依赖官方 CSS / 同事 ext 的加载情况 */
  var STYLE_TEXT = [
    '#fengPsEditLightboxBtn{width:34px;height:34px;border-radius:999px;display:flex;align-items:center;',
    '  justify-content:center;padding:0;cursor:pointer;border:1px solid rgba(255,255,255,.5);',
    '  background:rgba(255,255,255,.92);color:#111827;}',
    '#fengPsEditLightboxBtn:hover{background:#111827;color:#fff;}',
    '#fengPsEditLightboxBtn.is-busy{opacity:.6;cursor:progress;}',
    '.theme-dark #fengPsEditLightboxBtn,.studio-theme-dark #fengPsEditLightboxBtn{',
    '  background:rgba(15,23,42,.82);color:#e5e7eb;border-color:rgba(148,163,184,.28);}',
    '.theme-dark #fengPsEditLightboxBtn:hover,.studio-theme-dark #fengPsEditLightboxBtn:hover{',
    '  background:#e5e7eb;color:#0f172a;}',
    '#fengPsEditEditBtn{height:38px;border-radius:999px;padding:0 14px;display:flex;align-items:center;',
    '  justify-content:center;gap:7px;font-size:11px;font-weight:800;cursor:pointer;',
    '  background:#f8fafc;color:#334155;border:1px solid #e2e8f0;}',
    '#fengPsEditEditBtn:hover{background:#eef2f7;}',
    '#fengPsEditEditBtn.is-busy{opacity:.6;cursor:progress;}',
    '.theme-dark #fengPsEditEditBtn,.studio-theme-dark #fengPsEditEditBtn{background:#1e293b;',
    '  color:#e2e8f0;border-color:#334155;}',
    '.theme-dark #fengPsEditEditBtn:hover,.studio-theme-dark #fengPsEditEditBtn:hover{background:#273449;}',
    '#fengPsEditEditBtn.feng-ps-edit--icon{width:34px;height:34px;padding:0;background:transparent;border:0;',
    '  color:inherit;}',
    '#fengPsEditEditBtn.feng-ps-edit--icon:hover{background:rgba(148,163,184,.18);}',
    /* 「同步回画布」：与 PS 编辑同尺寸，视觉上做成主操作（描边强调色） */
    '#fengPsSyncLightboxBtn{width:34px;height:34px;border-radius:999px;display:flex;align-items:center;',
    '  justify-content:center;padding:0;cursor:pointer;border:1px solid rgba(37,99,235,.65);',
    '  background:rgba(37,99,235,.92);color:#fff;}',
    '#fengPsSyncLightboxBtn:hover{background:#1d4ed8;}',
    '#fengPsSyncLightboxBtn.is-busy,#fengPsSyncEditBtn.is-busy{opacity:.6;cursor:progress;}',
    '.theme-dark #fengPsSyncLightboxBtn,.studio-theme-dark #fengPsSyncLightboxBtn{',
    '  background:rgba(37,99,235,.9);color:#fff;border-color:rgba(96,165,250,.5);}',
    '#fengPsSyncEditBtn{height:38px;border-radius:999px;padding:0 14px;display:flex;align-items:center;',
    '  justify-content:center;gap:7px;font-size:11px;font-weight:800;cursor:pointer;',
    '  background:#2563eb;color:#fff;border:1px solid #2563eb;}',
    '#fengPsSyncEditBtn:hover{background:#1d4ed8;border-color:#1d4ed8;}',
    '.theme-dark #fengPsSyncEditBtn,.studio-theme-dark #fengPsSyncEditBtn{background:#2563eb;',
    '  color:#fff;border-color:#3b82f6;}',
    '.theme-dark #fengPsSyncEditBtn:hover,.studio-theme-dark #fengPsSyncEditBtn:hover{background:#1d4ed8;}',
    '#' + TOAST_ID + '{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:9999;',
    '  display:flex;align-items:center;gap:10px;max-width:min(560px,calc(100vw - 40px));',
    '  padding:10px 12px;border-radius:12px;background:rgba(17,24,39,.94);color:#f8fafc;',
    '  font-size:12px;line-height:1.5;font-weight:600;box-shadow:0 16px 36px rgba(15,23,42,.35);',
    '  pointer-events:auto;}',
    '#' + TOAST_ID + '.feng-ps-toast--ok{background:rgba(6,95,70,.95);}',
    '#' + TOAST_ID + '.feng-ps-toast--warn{background:rgba(120,53,15,.95);}',
    '#' + TOAST_ID + '.feng-ps-toast--err{background:rgba(127,29,29,.95);}',
    '#' + TOAST_ID + ' .feng-ps-toast-text{flex:1 1 auto;word-break:break-word;}',
    '#' + TOAST_ID + ' button{flex:0 0 auto;height:26px;border-radius:999px;padding:0 10px;cursor:pointer;',
    '  display:flex;align-items:center;gap:5px;font-size:11px;font-weight:800;color:#0f172a;',
    '  background:#f8fafc;border:1px solid rgba(248,250,252,.6);}',
    '#' + TOAST_ID + ' button:hover{background:#fff;}'
  ].join('\n');

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE_TEXT;
    (document.head || document.documentElement).appendChild(style);
  }

  /* ==================== URL：只取原图 ==================== */

  /* /api/media-preview?w=…&url=… 或 /api/download-output?…&url=… → 还原原始地址 */
  function unwrapUrl(raw) {
    var url = String(raw || '').trim();
    if (!url) return '';
    if (url.indexOf('/api/media-preview?') === -1 && url.indexOf('/api/download-output?') === -1) return url;
    try {
      var query = url.split('?')[1] || '';
      var parts = query.split('&');
      for (var i = 0; i < parts.length; i++) {
        var eq = parts[i].indexOf('=');
        if (eq < 0) continue;
        if (decodeURIComponent(parts[i].slice(0, eq)) !== 'url') continue;
        var decoded = decodeURIComponent(parts[i].slice(eq + 1));
        if (decoded) return decoded;
      }
    } catch (err) { /* 解析失败则原样返回 */ }
    return url;
  }

  /* 官方 canvas.js 用顶层 let/const 声明这些变量（全局词法环境），
     本脚本是后加载的普通 <script>，可直接按裸标识符读取；未定义时 catch 掉。 */
  function officialLightboxUrl() {
    try {
      if (typeof currentOutputLightboxUrl !== 'undefined' && currentOutputLightboxUrl) {
        return String(currentOutputLightboxUrl);
      }
    } catch (err) { /* 未加载 canvas.js / TDZ */ }
    return '';
  }

  function officialLightboxOutId() {
    try {
      if (typeof currentOutputLightboxOutId !== 'undefined' && currentOutputLightboxOutId) {
        return String(currentOutputLightboxOutId);
      }
    } catch (err) { /* ignore */ }
    return '';
  }

  function officialEditNodeId() {
    try {
      if (typeof cropState !== 'undefined' && cropState && cropState.nodeId) return String(cropState.nodeId);
    } catch (err) { /* ignore */ }
    return '';
  }

  function nodeUrlById(nodeId) {
    if (!nodeId) return '';
    try {
      if (typeof nodes === 'undefined' || !nodes || !nodes.length) return '';
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i] && nodes[i].id === nodeId && nodes[i].url) return String(nodes[i].url);
      }
    } catch (err) { /* ignore */ }
    return '';
  }

  /* outputLightbox 原图地址：官方全局 currentOutputLightboxUrl → 灯箱 <img>/<video> 反解兜底 */
  function resolveLightboxUrl() {
    var url = unwrapUrl(officialLightboxUrl());
    if (url) return url;
    var img = document.getElementById('outputLightboxImg');
    if (img) {
      url = unwrapUrl(img.getAttribute('data-original-src') || img.getAttribute('src') || '');
      if (url) return url;
    }
    var video = document.getElementById('outputLightboxVideo');
    if (video) {
      url = unwrapUrl(video.getAttribute('data-url') || video.getAttribute('src') || '');
      if (url) return url;
    }
    return '';
  }

  /* imageEditModal 原图地址：cropState.nodeId → 画布节点原始 url → #cropImage 反解兜底
     （编辑器里 img.src 可能是 2048 预览或 /api/download-output 代理，都会被 unwrap 还原成原图） */
  function resolveEditUrl() {
    var url = unwrapUrl(nodeUrlById(officialEditNodeId()));
    if (url) return url;
    var img = document.getElementById('cropImage');
    if (img) {
      url = unwrapUrl(img.getAttribute('data-original-src') || img.getAttribute('src') || '');
      if (url) return url;
    }
    return '';
  }

  function fileNameFromUrl(url) {
    var clean = String(url || '').split('?')[0].split('#')[0];
    var seg = clean.replace(/\/+$/, '').split('/').pop();
    if (!seg) return 'canvas-image';
    try { return decodeURIComponent(seg) || 'canvas-image'; } catch (err) { return seg; }
  }

  function absoluteUrl(url) {
    try { return new URL(url, location.href).href; } catch (err) { return String(url || ''); }
  }

  /* ==================== 画布上下文 / 节点定位（同步回画布用） ==================== */

  /* 官方 canvas.js 的全局 `canvas` 对象（当前画布） */
  function canvasIdValue() {
    try {
      if (typeof canvas !== 'undefined' && canvas && canvas.id) return String(canvas.id);
    } catch (err) { /* canvas.js 未加载 */ }
    return '';
  }

  function nodeById(nodeId) {
    if (!nodeId) return null;
    try {
      if (typeof nodes === 'undefined' || !nodes || !nodes.length) return null;
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i] && nodes[i].id === nodeId) return nodes[i];
      }
    } catch (err) { /* ignore */ }
    return null;
  }

  /* 灯箱来自「生成日志」时 currentOutputLightboxOutId 为空 → 用图片地址反查节点 */
  function findNodeIdByUrl(url) {
    var target = String(url || '');
    if (!target) return '';
    try {
      if (typeof nodes === 'undefined' || !nodes || !nodes.length) return '';
      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        if (!node) continue;
        if (String(node.url || '') === target) return String(node.id || '');
        var list = Array.isArray(node.images) ? node.images : [];
        for (var j = 0; j < list.length; j++) {
          var item = list[j];
          if (item && typeof item === 'object' && String(item.url || '') === target) return String(node.id || '');
          if (typeof item === 'string' && item === target) return String(node.id || '');
        }
        var outputs = Array.isArray(node.generatedOutputs) ? node.generatedOutputs : [];
        for (var k = 0; k < outputs.length; k++) {
          if (String(outputs[k] || '') === target) return String(node.id || '');
        }
      }
    } catch (err) { /* ignore */ }
    return '';
  }

  function resolveSyncContext(source) {
    var ctx = { source: source, canvasId: canvasIdValue(), nodeId: '', url: '' };
    if (source === 'image-edit') {
      ctx.nodeId = officialEditNodeId();
      ctx.url = unwrapUrl(resolveEditUrl());
      if (!ctx.nodeId) {
        var img = document.getElementById('cropImage');
        var raw = img ? (img.getAttribute('data-original-src') || img.getAttribute('src') || '') : '';
        ctx.nodeId = findNodeIdByUrl(unwrapUrl(raw));
      }
    } else {
      ctx.url = unwrapUrl(resolveLightboxUrl());
      ctx.nodeId = officialLightboxOutId() || findNodeIdByUrl(ctx.url);
    }
    return ctx;
  }

  /* ==================== 本次 PS 打开记录（前端缓存 + 后端记录） ==================== */

  function openRecordKey(canvasId, nodeId) {
    return STORE_PREFIX + String(canvasId || '') + ':' + String(nodeId || '');
  }

  function saveOpenRecord(record) {
    if (!record || !record.canvasId || !record.nodeId) return;
    try {
      sessionStorage.setItem(openRecordKey(record.canvasId, record.nodeId), JSON.stringify({
        canvas_id: record.canvasId,
        node_id: record.nodeId,
        local_path: record.localPath || '',
        name: record.name || '',
        url: record.url || '',
        at_ms: Date.now()
      }));
    } catch (err) { /* 隐私模式等场景忽略 */ }
  }

  function readOpenRecord(canvasId, nodeId) {
    try {
      if (!canvasId || !nodeId) return null;
      var raw = sessionStorage.getItem(openRecordKey(canvasId, nodeId));
      if (!raw) return null;
      var data = JSON.parse(raw);
      return data && data.local_path ? data : null;
    } catch (err) { return null; }
  }

  /* 后端记录兜底（换标签页/刷新后 sessionStorage 为空时仍能拿到本机路径） */
  function fetchOpenRecord(canvasId, nodeId) {
    if (!canvasId || !nodeId) return Promise.resolve(null);
    var query = API_OPEN_RECORDS + '?canvasId=' + encodeURIComponent(canvasId) +
      '&nodeId=' + encodeURIComponent(nodeId);
    return fetch(query, { headers: { 'Accept': 'application/json' } })
      .then(function (res) { return res.text(); })
      .then(function (text) {
        var data = {};
        try { data = JSON.parse(text || '{}'); } catch (err) { data = {}; }
        var record = data && data.record;
        if (record && record.local_path) return record;
        return null;
      })
      .catch(function () { return null; });
  }

  function resolveOpenRecord(ctx) {
    var cached = readOpenRecord(ctx.canvasId, ctx.nodeId);
    if (cached) return Promise.resolve(cached);
    return fetchOpenRecord(ctx.canvasId, ctx.nodeId);
  }

  /* ==================== 提示条（含友好降级） ==================== */

  var toastTimer = null;
  var toastSticky = false;

  function hideToast() {
    clearTimeout(toastTimer);
    toastSticky = false;
    var el = document.getElementById(TOAST_ID);
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }

  function toastButton(label, icon, onClick) {
    var btn = document.createElement('button');
    btn.type = 'button';
    if (icon) btn.innerHTML = icon + '<span>' + label + '</span>';
    else btn.textContent = label;
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      onClick();
    }, true);
    return btn;
  }

  function showToast(text, kind, copyUrl, action) {
    clearTimeout(toastTimer);
    var old = document.getElementById(TOAST_ID);
    if (old && old.parentNode) old.parentNode.removeChild(old);
    toastSticky = !!(action && action.sticky);

    var box = document.createElement('div');
    box.id = TOAST_ID;
    box.className = kind ? 'feng-ps-toast--' + kind : '';
    var label = document.createElement('div');
    label.className = 'feng-ps-toast-text';
    label.textContent = text;
    box.appendChild(label);

    if (action && action.label && typeof action.onClick === 'function') {
      box.appendChild(toastButton(action.label, action.icon || '', function () {
        hideToast();
        action.onClick();
      }));
    }

    if (copyUrl) {
      box.appendChild(toastButton('复制原图链接', COPY_ICON, function () {
        copyText(absoluteUrl(copyUrl)).then(function (ok) {
          label.textContent = ok
            ? '原图链接已复制，可在 Photoshop 里手动打开或置入。'
            : '复制失败，请手动复制：' + absoluteUrl(copyUrl);
        });
      }));
    }
    box.appendChild(toastButton('知道了', '', hideToast));

    document.body.appendChild(box);
    if (!toastSticky) toastTimer = setTimeout(hideToast, 6000);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return legacyCopy(text); });
    }
    return Promise.resolve(legacyCopy(text));
  }

  function legacyCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch (err) { return false; }
  }

  /* ==================== 调用桥 ==================== */

  function sendPsEdit(url, source) {
    var payload = {
      url: url,
      name: fileNameFromUrl(url),
      source: source,
      nodeId: source === 'image-edit' ? officialEditNodeId() : officialLightboxOutId(),
      webOrigin: location.origin
    };
    return fetch(API_ENQUEUE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (res) {
      return res.text().then(function (text) {
        var data = {};
        try { data = JSON.parse(text || '{}'); } catch (err) { data = {}; }
        if (!res.ok) {
          throw new Error((data && (data.detail || data.message)) || ('HTTP ' + res.status));
        }
        return data;
      });
    });
  }

  /* 首选：本机后端直接拉起 Photoshop（不依赖 UXP 面板）。
     无论 HTTP 状态码如何都解析 body，用 ok 标记决定是否回退。 */
  function openDirect(url, source) {
    var ctx = resolveSyncContext(source);
    var payload = {
      url: url,
      name: fileNameFromUrl(url),
      source: source,
      nodeId: ctx.nodeId || '',
      canvasId: ctx.canvasId || '',
      webOrigin: location.origin
    };
    return fetch(API_OPEN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (res) {
      return res.text().then(function (text) {
        var data = {};
        try { data = JSON.parse(text || '{}'); } catch (err) { data = {}; }
        if (!data || typeof data !== 'object') data = {};
        if (typeof data.ok === 'undefined') data.ok = res.ok;
        if (res.status === 404 && !data.error) data.error = '直接打开接口未启用';
        return data;
      });
    });
  }

  /* 兜底：旧 UXP 队列（面板轮询），保留原有友好提示。 */
  function fallbackQueue(url, source, reason) {
    return sendPsEdit(url, source).then(function (data) {
      if (data && data.ps_connected) {
        showToast('本机直接打开不可用（' + reason + '），已发送到 Photoshop 面板：请在 PS 面板查看。', 'ok');
      } else {
        showToast('本机直接打开不可用（' + reason + '），已排队等待 Photoshop 插件：请打开「大雄画布工具」面板并点「连接」，连上后会自动执行。', 'warn', url);
      }
    }).catch(function (err) {
      var message = (err && err.message) || String(err);
      if (/HTTP 404/.test(message)) {
        showToast('PS 联动接口未启用：请用 combined_bootstrap / Infinite-Canvas-ext.feng 入口启动后端。', 'err', url);
      } else {
        showToast('本机直接打开失败（' + reason + '），UXP 队列也不可用：' + message + '（可复制原图链接手动处理）。', 'err', url);
      }
    });
  }

  function handleClick(button, source) {
    button.classList.add('is-busy');
    button.disabled = true;

    function done() {
      button.classList.remove('is-busy');
      button.disabled = false;
    }

    var url = source === 'image-edit' ? resolveEditUrl() : resolveLightboxUrl();
    if (!url) {
      showToast('没有取到原图地址，无法发送到 Photoshop（请确认图片已加载完成）。', 'warn');
      done();
      return;
    }

    openDirect(url, source).then(function (data) {
      if (data && data.ok) {
        // 记录 canvas_id / node_id / local_path：PS 保存后点「同步回画布」时直接用本机路径。
        saveOpenRecord({
          canvasId: data.canvas_id || canvasIdValue(),
          nodeId: data.node_id || resolveSyncContext(source).nodeId,
          localPath: data.local_path || data.file || '',
          name: data.name || '',
          url: url
        });
        var label = data.name ? '：' + data.name : '';
        showToast('已用本机 Photoshop 打开' + label + '。PS 里保存后回到画布点「同步回画布」即可替换节点图片。', 'ok');
        done();
        return;
      }
      // 直开失败 → 自动回退旧 UXP 队列，并说明原因
      var reason = (data && (data.error || data.detail)) || '本机未检测到可用的 Photoshop';
      return fallbackQueue(url, source, reason).then(done, done);
    }).catch(function (err) {
      // 接口不可用/网络异常 → 同样回退，尽量不打断用户
      var reason = (err && err.message) || '直接打开接口不可用';
      fallbackQueue(url, source, reason).then(done, done);
    });
  }

  /* ==================== 同步回画布 ==================== */

  var syncInFlight = false;

  function setBusy(button, busy) {
    if (!button) return;
    if (busy) {
      button.classList.add('is-busy');
      button.disabled = true;
    } else {
      button.classList.remove('is-busy');
      button.disabled = false;
    }
  }

  /* 提交到 /api/custom/feng/ps-sync：优先本机路径，其次浏览器选的图片文件 */
  function postSync(ctx, opts) {
    var form = new FormData();
    form.append('canvasId', ctx.canvasId || '');
    form.append('nodeId', ctx.nodeId || '');
    form.append('oldUrl', ctx.url || '');
    if (opts && opts.localPath) form.append('localPath', opts.localPath);
    if (opts && opts.file) form.append('file', opts.file, opts.file.name || 'ps-saved.png');

    return fetch(API_SYNC, { method: 'POST', body: form }).then(function (res) {
      return res.text().then(function (text) {
        var data = {};
        try { data = JSON.parse(text || '{}'); } catch (err) { data = {}; }
        if (!data || typeof data !== 'object') data = {};
        if (!res.ok || data.ok !== true) {
          var message = data.error || data.detail || ('HTTP ' + res.status);
          if (/Failed to fetch|NetworkError/i.test(String(message))) {
            message = '同步接口不可用（可能未用 combined/start-with-ext 入口启动后端）';
          }
          throw new Error(message);
        }
        return data;
      });
    });
  }

  /* 本地 nodes 同步更新（与后端替换规则一致）：
     node.url / node.images[].url / node.generatedOutputs[]。
     oldUrl 为空时只改目标节点（避免误伤其它节点）。 */
  function updateLocalNodes(oldUrl, newUrl, nodeId) {
    if (!newUrl) return 0;
    var replaced = 0;
    try {
      if (typeof nodes === 'undefined' || !nodes || !nodes.length) return 0;
      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        if (!node) continue;
        var isTarget = !!nodeId && String(node.id || '') === String(nodeId);
        if (oldUrl ? node.url === oldUrl : (isTarget && node.url)) {
          node.url = newUrl;
          replaced += 1;
        }
        var list = Array.isArray(node.images) ? node.images : null;
        if (list && oldUrl) {
          for (var j = 0; j < list.length; j++) {
            var item = list[j];
            if (item && typeof item === 'object' && item.url === oldUrl) { item.url = newUrl; replaced += 1; }
            else if (typeof item === 'string' && item === oldUrl) { list[j] = newUrl; replaced += 1; }
          }
        }
        var outputs = Array.isArray(node.generatedOutputs) ? node.generatedOutputs : null;
        if (outputs && oldUrl) {
          for (var k = 0; k < outputs.length; k++) {
            if (outputs[k] === oldUrl) { outputs[k] = newUrl; replaced += 1; }
          }
        }
      }
    } catch (err) { /* canvas.js 未加载时忽略 */ }
    return replaced;
  }

  function bustUrl(url) {
    var text = String(url || '');
    if (!text) return text;
    return text + (text.indexOf('?') < 0 ? '?' : '&') + 'fengPsSync=' + Date.now();
  }

  /* 刷新当前打开的预览：灯箱 → 官方 openOutputLightbox；图片编辑弹窗 → 官方 openImageEditor */
  function refreshPreviewAfterSync(ctx, newUrl) {
    try {
      if (ctx.source === 'image-edit') {
        if (typeof openImageEditor === 'function' && ctx.nodeId) {
          openImageEditor(ctx.nodeId, 'crop');
          return;
        }
        var cropImg = document.getElementById('cropImage');
        if (cropImg) cropImg.src = bustUrl(newUrl);
        return;
      }
      var out = nodeById(ctx.nodeId);
      if (typeof openOutputLightbox === 'function' && document.getElementById('outputLightbox')) {
        openOutputLightbox(newUrl, out);
        return;
      }
      var img = document.getElementById('outputLightboxImg');
      if (img) {
        if (typeof canvasDisplayMediaUrl === 'function') img.src = canvasDisplayMediaUrl(newUrl, 'preview.png');
        else img.src = bustUrl(newUrl);
      }
    } catch (err) {
      console.warn('[feng-ps-sync] 刷新预览失败', err);
    }
  }

  function renderAndSave() {
    try {
      if (typeof render === 'function') render();
    } catch (err) { /* ignore */ }
    try {
      if (typeof scheduleSave === 'function') scheduleSave();
    } catch (err) { /* ignore */ }
  }

  function finishSync(button, ctx, data) {
    syncInFlight = false;
    setBusy(button, false);
    if (!data || data.ok !== true) return;
    if (data.idempotent) {
      showToast('这张图片已经同步过了，画布节点无需重复更新。', 'ok');
      return;
    }
    var newUrl = String(data.url || '');
    if (!newUrl) {
      showToast('同步接口没有返回新的图片地址，请重试。', 'warn');
      return;
    }
    updateLocalNodes(ctx.url || '', newUrl, ctx.nodeId);
    try {
      // 官方 canvas.js 的全局（TDZ 时 typeof 也会抛，所以整体包在 try 里）
      if (typeof currentOutputLightboxUrl !== 'undefined' && ctx.source !== 'image-edit') {
        currentOutputLightboxUrl = newUrl;
      }
    } catch (err) { /* ignore */ }
    refreshPreviewAfterSync(ctx, newUrl);
    renderAndSave();
    showToast('已同步回画布：' + (data.name || '图片') + '（节点图片已更新为 ' + newUrl + '）', 'ok');
  }

  function openSyncFilePicker(ctx) {
    var old = document.getElementById(PICKER_ID);
    if (old && old.parentNode) old.parentNode.removeChild(old);
    var input = document.createElement('input');
    input.id = PICKER_ID;
    input.type = 'file';
    input.accept = 'image/*';
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    input.style.opacity = '0';
    input.setAttribute('aria-hidden', 'true');

    function cleanup() {
      if (input.parentNode) input.parentNode.removeChild(input);
    }

    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      if (!file) { cleanup(); return; }
      syncInFlight = true;
      var lightboxBtn = document.getElementById(BTN_SYNC_LIGHTBOX_ID);
      var editBtn = document.getElementById(BTN_SYNC_EDIT_ID);
      setBusy(lightboxBtn, true);
      setBusy(editBtn, true);
      postSync(ctx, { file: file }).then(function (data) {
        cleanup();
        finishSync(ctx.source === 'image-edit' ? editBtn : lightboxBtn, ctx, data);
      }, function (err) {
        cleanup();
        syncInFlight = false;
        setBusy(lightboxBtn, false);
        setBusy(editBtn, false);
        showToast('同步失败：' + ((err && err.message) || err), 'err');
      });
    }, true);

    document.body.appendChild(input);
    input.click();
  }

  function handleSync(button, source) {
    if (syncInFlight) return;
    var ctx = resolveSyncContext(source);
    if (!ctx.canvasId) {
      showToast('未能识别当前画布，请从画布编辑器里使用「同步回画布」。', 'warn');
      return;
    }
    if (!ctx.nodeId) {
      showToast('未识别到目标节点：请重新打开这张图片的预览后再同步。', 'warn');
      return;
    }
    if (!ctx.url) {
      showToast('没有取到当前图片地址，无法同步回画布。', 'warn');
      return;
    }

    syncInFlight = true;
    setBusy(button, true);

    resolveOpenRecord(ctx).then(function (record) {
      var localPath = (record && record.local_path) || '';
      if (!localPath) {
        syncInFlight = false;
        setBusy(button, false);
        showToast('未找到本次「PS 编辑」记录：请先点「PS 编辑」在 Photoshop 中打开原图，'
          + '保存回来后点「同步回画布」；也可以直接选择 Photoshop 刚保存的图片文件。', 'warn', null, {
          label: '选择文件', icon: SYNC_ICON, sticky: true,
          onClick: function () { openSyncFilePicker(ctx); }
        });
        return;
      }
      postSync(ctx, { localPath: localPath }).then(function (data) {
        finishSync(button, ctx, data);
      }, function (err) {
        syncInFlight = false;
        setBusy(button, false);
        showToast('用本机路径同步失败：' + ((err && err.message) || err)
          + '。可直接选择 Photoshop 保存的图片文件重试。', 'warn', null, {
          label: '选择文件', icon: SYNC_ICON, sticky: true,
          onClick: function () { openSyncFilePicker(ctx); }
        });
      });
    }).catch(function () {
      syncInFlight = false;
      setBusy(button, false);
    });
  }

  /* ==================== 按钮注入 ==================== */

  function bindButton(btn, source) {
    // capture 阶段拦截：不会冒泡到灯箱背景关闭 / 画布拖动 / 节点预览等上层监听
    btn.addEventListener('mousedown', function (e) {
      e.stopPropagation();
    }, true);
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      if (btn.disabled) return;
      handleClick(btn, source);
    }, true);
  }

  function bindSyncButton(btn, source) {
    btn.addEventListener('mousedown', function (e) {
      e.stopPropagation();
    }, true);
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      if (btn.disabled) return;
      handleSync(btn, source);
    }, true);
  }

  function isAlive(el) {
    return !!el && (el.isConnected || document.body.contains(el));
  }

  function ensureLightboxButton() {
    if (isAlive(document.getElementById(BTN_LIGHTBOX_ID))) return;
    var bar = document.querySelector('#outputLightbox .output-preview-actions');
    if (!bar) return; // 官方结构变化时静默跳过，不影响灯箱本身
    var missing = document.getElementById(BTN_LIGHTBOX_ID);
    if (missing) missing.remove();
    var btn = document.createElement('button');
    btn.id = BTN_LIGHTBOX_ID;
    btn.type = 'button';
    btn.className = 'feng-ps-edit-btn';
    btn.title = 'PS 编辑（在原图中打开）';
    btn.setAttribute('aria-label', 'PS 编辑');
    btn.setAttribute('data-feng-ps-edit', 'lightbox');
    btn.innerHTML = PS_ICON;
    bindButton(btn, 'lightbox');
    // 插在「关闭」按钮之前：位置固定，不受「下载全部图片」按钮显隐影响
    var closeBtn = bar.lastElementChild;
    if (closeBtn) bar.insertBefore(btn, closeBtn);
    else bar.appendChild(btn);
  }

  /* 「同步回画布」（灯箱）：插在「PS 编辑」左侧，位置固定 */
  function ensureSyncLightboxButton() {
    if (isAlive(document.getElementById(BTN_SYNC_LIGHTBOX_ID))) return;
    var bar = document.querySelector('#outputLightbox .output-preview-actions');
    if (!bar) return;
    var missing = document.getElementById(BTN_SYNC_LIGHTBOX_ID);
    if (missing) missing.remove();
    var btn = document.createElement('button');
    btn.id = BTN_SYNC_LIGHTBOX_ID;
    btn.type = 'button';
    btn.className = 'feng-ps-sync-btn';
    btn.title = '同步回画布（把 Photoshop 里保存的图片替换到当前节点）';
    btn.setAttribute('aria-label', '同步回画布');
    btn.setAttribute('data-feng-ps-sync', 'lightbox');
    btn.innerHTML = SYNC_ICON;
    bindSyncButton(btn, 'lightbox');
    var anchor = document.getElementById(BTN_LIGHTBOX_ID) || bar.lastElementChild;
    if (anchor && anchor.parentNode === bar) bar.insertBefore(btn, anchor);
    else bar.appendChild(btn);
  }

  /* 「同步回画布」（图片编辑弹窗）：插在取消按钮之前（PS 编辑右侧） */
  function ensureSyncEditButton() {
    if (isAlive(document.getElementById(BTN_SYNC_EDIT_ID))) return;
    var modal = document.getElementById('imageEditModal');
    if (!modal) return;
    var missing = document.getElementById(BTN_SYNC_EDIT_ID);
    if (missing) missing.remove();

    var btn = document.createElement('button');
    btn.id = BTN_SYNC_EDIT_ID;
    btn.type = 'button';
    btn.setAttribute('data-feng-ps-sync', 'image-edit');
    btn.title = '同步回画布（把 Photoshop 里保存的图片替换到当前节点）';
    bindSyncButton(btn, 'image-edit');

    if (EDIT_MODAL_SLOT === 'head') {
      var head = modal.querySelector('.image-edit-head-end');
      if (!head) return;
      btn.className = 'feng-ps-sync-btn feng-ps-edit--icon';
      btn.setAttribute('aria-label', '同步回画布');
      btn.innerHTML = SYNC_ICON;
      var editBtn = document.getElementById(BTN_EDIT_ID);
      if (editBtn && editBtn.parentNode === head) head.insertBefore(btn, editBtn.nextElementSibling);
      else head.insertBefore(btn, head.firstElementChild);
      return;
    }

    var actions = modal.querySelector('.image-edit-actions');
    if (!actions) return;
    btn.className = 'feng-ps-sync-btn';
    btn.innerHTML = SYNC_ICON + '<span>同步回画布</span>';
    var cancelBtn = findCancelButton(actions);
    if (cancelBtn) actions.insertBefore(btn, cancelBtn);
    else actions.appendChild(btn);
  }

  function findCancelButton(actions) {
    var children = actions.querySelectorAll('button');
    for (var i = 0; i < children.length; i++) {
      if (children[i].getAttribute('data-i18n') === 'common.cancel') return children[i];
    }
    for (var j = 0; j < children.length; j++) {
      var text = (children[j].textContent || '').trim();
      if (text === '取消' || text === 'Cancel') return children[j];
    }
    return null;
  }

  function ensureEditButton() {
    if (isAlive(document.getElementById(BTN_EDIT_ID))) return;
    var modal = document.getElementById('imageEditModal');
    if (!modal) return;
    var missing = document.getElementById(BTN_EDIT_ID);
    if (missing) missing.remove();

    var btn = document.createElement('button');
    btn.id = BTN_EDIT_ID;
    btn.type = 'button';
    btn.setAttribute('data-feng-ps-edit', 'image-edit');
    btn.title = 'PS 编辑（在原图中打开）';
    bindButton(btn, 'image-edit');

    if (EDIT_MODAL_SLOT === 'head') {
      var head = modal.querySelector('.image-edit-head-end');
      if (!head) return;
      btn.className = 'feng-ps-edit-btn feng-ps-edit--icon';
      btn.setAttribute('aria-label', 'PS 编辑');
      btn.innerHTML = PS_ICON;
      head.insertBefore(btn, head.firstElementChild);
      return;
    }

    var actions = modal.querySelector('.image-edit-actions');
    if (!actions) return;
    btn.className = 'feng-ps-edit-btn';
    btn.innerHTML = PS_ICON + '<span>PS 编辑</span>';
    var cancelBtn = findCancelButton(actions);
    if (cancelBtn) actions.insertBefore(btn, cancelBtn);
    else actions.appendChild(btn);
  }

  function ensureButtons() {
    injectStyle();
    ensureLightboxButton();
    ensureEditButton();
    ensureSyncLightboxButton();
    ensureSyncEditButton();
  }

  /* ==================== 启动 ==================== */

  var observer = null;

  function startObserver() {
    if (observer || !document.body) return;
    observer = new MutationObserver(function () {
      // 只做「丢失后补齐」：官方弹窗只改 img.src，按钮本身不会被移除；
      // 若后续版本整体重建容器，这里兜底恢复。
      if (!isAlive(document.getElementById(BTN_LIGHTBOX_ID)) || !isAlive(document.getElementById(BTN_EDIT_ID))
          || !isAlive(document.getElementById(BTN_SYNC_LIGHTBOX_ID)) || !isAlive(document.getElementById(BTN_SYNC_EDIT_ID))) {
        ensureButtons();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  function boot() {
    ensureButtons();
    startObserver();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
