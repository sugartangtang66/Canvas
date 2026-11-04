/*!
 * canvas-ext-download.js — 画布输出块 / IMAGE 输入节点悬浮下载按钮 + 隐藏同事重复下载入口
 *
 * 功能 1a：为 .output-img-wrap（图片/视频输出块）注入右下角悬浮下载按钮
 *   - 悬停块时显现，点击触发浏览器默认下载（同源直连 <a download>；跨域 fetch→blob→objectURL）
 *   - 仅注入图片/视频块（块内 <img data-original-src|data-url>），避开缺失资源/音频/文件卡片
 *   - URL 优先级：img data-original-src → img data-url → wrap data-output-url
 * 功能 1b（改动点 1）：为 .image-node.has-image（IMAGE 输入节点）的 .image-preview-wrap 注入悬浮下载按钮
 *   - 悬停节点显现；按钮 capture 阶段拦截 mousedown/click，避免触发节点拖动/预览
 *   - 跳过 .blank-image 空节点与缺失资源；URL 优先级：img data-original-src → img data-url →
 *     video[data-url] → audio[data-url]（禁用 img.src 缩放预览）
 *   - 文件名优先 .image-caption 文本，否则取 URL 末段
 * 功能 2：禁用同事 Infinite-Canvas-ext 的"下载所选/设置下载地址（保存到本地文件夹）"
 *   - 隐藏 [data-result-selection-download]、[data-smart-result-download]、[data-canvas-ext-download-settings]
 *   - window.downloadSelectedCanvasResults / window.zipDownloadImageItems 覆盖为 no-op
 *   - capture 阶段 click 拦截 + body MutationObserver 兜底防复活
 *   - 不影响官方灯箱下载（downloadUrl）与官方 zip 下载（/api/canvas-assets/download）
 * 改动点 2：隐藏同事 legacy 视频输出块内联硬编码的 .output-download 按钮（与 .feng-output-download 重复）
 * 改动点 3：隐藏"结果下载"工具栏 #canvasResultSelectionToolbar / #smartResultSelectionToolbar
 */
(function () {
  'use strict';

  if (window.__FengOutputDownload) return; // 幂等，防止重复初始化
  window.__FengOutputDownload = true;

  /* ==================== 样式（内联注入 <style>，独立不依赖同事 CSS） ==================== */
  var STYLE_ID = 'feng-output-download-style';
  var STYLE_TEXT = [
    '.feng-output-download{',
    '  position:absolute;bottom:8px;right:8px;width:28px;height:28px;border-radius:50%;',
    '  border:1px solid #e2e8f0;background:rgba(255,255,255,.9);color:#334155;',
    '  display:flex;align-items:center;justify-content:center;padding:0;cursor:pointer;',
    '  opacity:0;pointer-events:none;transition:opacity .15s ease;z-index:25;',
    '  box-shadow:0 1px 4px rgba(0,0,0,.2);',
    '}',
    '.output-img-wrap:hover .feng-output-download{opacity:1;pointer-events:auto;}',
    '.feng-output-download:hover{background:#ffffff;color:#2563eb;}',
    '@media (prefers-color-scheme: dark){',
    '  .feng-output-download{background:rgba(15,23,42,.78);border-color:rgba(148,163,184,.35);color:#e2e8f0;}',
    '  .feng-output-download:hover{background:rgba(15,23,42,.95);color:#93c5fd;}',
    '}',
    /* 官方画布深色主题类（html/body 上的 .theme-dark）同样适配 */
    '.theme-dark .feng-output-download{background:rgba(15,23,42,.78);border-color:rgba(148,163,184,.35);color:#e2e8f0;}',
    '.theme-dark .feng-output-download:hover{background:rgba(15,23,42,.95);color:#93c5fd;}',
    /* 改动点 1：IMAGE 输入节点（.image-node）按钮定位 + 悬停显现（--img 与输出块统一右下角贴角 right:8px；
       调研确认 .image-preview-wrap 底边离节点底 ≥36px，与节点级 .resize-handle（节点底 7-25px 带）无真实重叠，无需避让） */
    '.feng-output-download--img{right:8px;}',
    /* 改动点：legacy 图片输出块右下角有同事常显的 .output-reference-pin（22×22），含 pin 的块按钮右移避让；
       :has() 选择器自动适配 pin 动态出现，无需 JS 重扫；无 pin 的块保持贴角 right:8px */
    '.output-img-wrap:has(.output-reference-pin) .feng-output-download{right:34px;}',
    '.image-node:hover .feng-output-download,',
    '.image-preview-wrap:hover .feng-output-download{opacity:1;pointer-events:auto;}',
    /* 功能 2：隐藏同事 ext 的"下载所选/设置下载地址"（保存到本地文件夹）按钮 */
    '[data-result-selection-download],',
    '[data-smart-result-download],',
    '[data-canvas-ext-download-settings]{',
    '  display:none !important;',
    '}',
    /* 改动点 2：隐藏同事 legacy 视频输出块内联硬编码的 .output-download 按钮（与 .feng-output-download 重复） */
    '.output-download{display:none !important;}',
    /* 改动点 3：隐藏"结果下载"工具栏（#canvasResultSelectionToolbar / #smartResultSelectionToolbar） */
    '#canvasResultSelectionToolbar,',
    '#smartResultSelectionToolbar{display:none !important;}'
  ].join('\n');

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE_TEXT;
    (document.head || document.documentElement).appendChild(style);
  }

  /* ==================== 功能 1：悬浮下载按钮 ==================== */
  var DOWNLOAD_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" ' +
    'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
    'stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>' +
    '<polyline points="7 10 12 15 17 10"/>' +
    '<line x1="12" y1="15" x2="12" y2="3"/></svg>';

  /* URL 优先级：img data-original-src → img data-url → wrap data-output-url */
  function resolveOutputUrl(wrap) {
    var img = wrap.querySelector('img[data-original-src], img[data-url]');
    if (img) {
      var original = img.getAttribute('data-original-src');
      if (original) return original;
      var url = img.getAttribute('data-url');
      if (url) return url;
    }
    return wrap.getAttribute('data-output-url') || '';
  }

  /* 文件名取 URL 末段（去掉 ? 与 # 及之后） */
  function fileNameFromUrl(url) {
    var raw = String(url || '');
    if (!raw) return 'output';
    if (/^(data:|blob:)/i.test(raw)) return 'output';
    var clean = raw.split('?')[0].split('#')[0];
    var seg = clean.split('/').filter(Boolean).pop();
    if (!seg) return 'output';
    try { return decodeURIComponent(seg); } catch (err) { return seg; }
  }

  function isSameOrigin(url) {
    try { return new URL(url, location.href).origin === location.origin; }
    catch (err) { return false; }
  }

  /* 浏览器默认下载：落到浏览器下载目录，不弹文件夹选择 */
  async function triggerDownload(url, filename) {
    if (!url) throw new Error('没有可下载的 URL');
    if (isSameOrigin(url)) {
      // 同源：<a download> 直连下载
      var a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }
    // 跨域：fetch → blob → objectURL → <a download>
    var res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    var blob = await res.blob();
    var objUrl = URL.createObjectURL(blob);
    try {
      var a2 = document.createElement('a');
      a2.href = objUrl;
      a2.download = filename;
      document.body.appendChild(a2);
      a2.click();
      a2.remove();
    } finally {
      setTimeout(function () { URL.revokeObjectURL(objUrl); }, 1000);
    }
  }

  function makeDownloadButton(wrap) {
    if (wrap.querySelector('[data-feng-dl-ready]')) return; // 幂等标记
    var img = wrap.querySelector('img[data-original-src], img[data-url]');
    if (!img) return; // 仅图片/视频块注入（缺失资源、音频、文件卡片无 img，跳过）
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'feng-output-download';
    btn.dataset.fengDlReady = '1';
    btn.title = '下载';
    btn.setAttribute('aria-label', '下载');
    btn.innerHTML = DOWNLOAD_SVG;
    btn.addEventListener('click', async function (e) {
      e.stopPropagation(); // 避免触发画布缩放/灯箱
      e.preventDefault();
      try {
        var url = resolveOutputUrl(wrap);
        var filename = fileNameFromUrl(url);
        await triggerDownload(url, filename);
      } catch (err) {
        alert((err && err.message) || '下载失败');
      }
    });
    wrap.appendChild(btn);
  }

  /* ==================== 功能 1b（改动点 1）：IMAGE 输入节点（.image-node）悬浮下载按钮 ==================== */

  /* IMAGE 节点下载源优先级：img data-original-src → img data-url → video[data-url] → audio[data-url]；
     不使用 img.src（/api/media-preview 缩放预览，非原图） */
  function resolveImageNodeUrl(node) {
    var img = node.querySelector('img[data-original-src], img[data-url]');
    if (img) {
      var original = img.getAttribute('data-original-src');
      if (original) return original;
      var url = img.getAttribute('data-url');
      if (url) return url;
    }
    var video = node.querySelector('video[data-url]');
    if (video) {
      var vurl = video.getAttribute('data-url');
      if (vurl) return vurl;
    }
    var audio = node.querySelector('audio[data-url]');
    if (audio) {
      var aurl = audio.getAttribute('data-url');
      if (aurl) return aurl;
    }
    return '';
  }

  /* 媒体类型：视频封面 img 带 data-preview-kind="video"；播放/fallback 后替换为 video[data-url]；
     音频块无 img（只有 audio[data-url]）；其余按图片处理 */
  function imageNodeMediaKind(node) {
    if (node.querySelector('audio[data-url]')) return 'audio';
    if (node.querySelector('video[data-url]')) return 'video';
    if (node.querySelector('img[data-preview-kind="video"]')) return 'video';
    return 'image';
  }

  /* 文件名：优先 .image-caption 文本（去掉" · 文件缺失"等后缀），否则取 URL 末段 */
  function imageNodeFileName(node, url) {
    var cap = node.querySelector('.image-caption');
    var name = cap ? String(cap.textContent || '').replace(/\s*·.*$/, '').trim() : '';
    return name || fileNameFromUrl(url);
  }

  function makeImageNodeButton(node) {
    var wrap = node.querySelector('.image-preview-wrap');
    if (!wrap || wrap.querySelector('[data-feng-dl-ready]')) return; // 幂等标记
    if (node.querySelector('.blank-image')) return; // 空节点跳过
    var url = resolveImageNodeUrl(node);
    if (!url) return; // 缺失资源/无可下载 URL，跳过
    var kind = imageNodeMediaKind(node);
    var label = kind === 'video' ? '下载视频' : kind === 'audio' ? '下载音频' : '下载图片';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'feng-output-download feng-output-download--img'; // 复用输出块按钮样式，--img 与输出块统一贴角（右下 8px）
    btn.dataset.fengDlReady = '1';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.innerHTML = DOWNLOAD_SVG;
    /* capture 阶段拦截 mousedown：阻止冒泡到 body.onmousedown（startNodeDrag 拖动 / dblclick 预览） */
    btn.addEventListener('mousedown', function (e) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }, true);
    /* capture 阶段处理 click：先执行下载，再阻断冒泡（避免节点选中/其他默认行为） */
    btn.addEventListener('click', async function (e) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      try {
        var current = resolveImageNodeUrl(node) || url; // 点击时重新解析（img 可能已被 video/audio 替换）
        await triggerDownload(current, imageNodeFileName(node, current));
      } catch (err) {
        alert((err && err.message) || '下载失败');
      }
    }, true);
    wrap.appendChild(btn);
  }

  function scanOutputWraps() {
    var root = document.getElementById('nodes');
    if (!root) return;
    /* 改动点 2：同事 legacy 视频块内联硬编码 display:flex!important，样式表无法覆盖，
       必须 JS 内联 setProperty('display','none','important') 同级覆盖；observer 每次重扫兜底。
       选择器覆盖全文档所有 .output-download（含内联样式的；无内联样式的已由样式表规则全局隐藏） */
    var legacyBtns = document.querySelectorAll('.output-download');
    for (var k = 0; k < legacyBtns.length; k++) hideElement(legacyBtns[k]);
    var wraps = root.querySelectorAll('.output-img-wrap');
    for (var i = 0; i < wraps.length; i++) makeDownloadButton(wraps[i]);
    /* 改动点 1：IMAGE 输入节点同样注入（.has-image 排除空节点；具体资源校验在 makeImageNodeButton 内） */
    var nodes = root.querySelectorAll('.image-node.has-image');
    for (var j = 0; j < nodes.length; j++) makeImageNodeButton(nodes[j]);
  }

  var scanObserver = null;
  var rootWatcher = null;
  var loadHooked = false;

  function startDownloadScan() {
    var root = document.getElementById('nodes');
    if (!root) {
      // #nodes 尚未就绪：先监听其出现
      if (rootWatcher) return;
      rootWatcher = new MutationObserver(function () {
        if (document.getElementById('nodes')) {
          rootWatcher.disconnect();
          rootWatcher = null;
          startDownloadScan();
        }
      });
      rootWatcher.observe(document.documentElement, { childList: true, subtree: true });
      return;
    }
    if (scanObserver) scanObserver.disconnect();
    scanObserver = new MutationObserver(scanOutputWraps);
    scanObserver.observe(root, { childList: true, subtree: true }); // 块内容更新（图片→视频）也走重扫
    scanOutputWraps();
    if (!loadHooked) {
      loadHooked = true;
      window.addEventListener('load', scanOutputWraps);
    }
  }

  /* ==================== 功能 2：禁用同事"选中在本地下载" ==================== */
  var BLOCK_SELECTOR =
    '[data-result-selection-download], ' +
    '[data-smart-result-download], ' +
    '[data-canvas-ext-download-settings]';

  function hideElement(el) {
    if (!el) return;
    try { el.style.setProperty('display', 'none', 'important'); }
    catch (err) { el.style.display = 'none'; }
  }

  function hideAllBlocked() {
    var els = document.querySelectorAll(BLOCK_SELECTOR);
    for (var i = 0; i < els.length; i++) hideElement(els[i]);
  }

  /* 覆盖全局函数为 no-op（返回 Promise.resolve()） */
  function installNoop(name) {
    try {
      var cur = window[name];
      if (typeof cur === 'function' && cur.__fengOutputDisabled) return;
      var noop = function () { return Promise.resolve(); };
      noop.__fengOutputDisabled = true;
      window[name] = noop;
    } catch (err) { /* 忽略 */ }
  }

  var blockBodyObserver = null;
  var noopTimer = null;

  function startBlocker() {
    hideAllBlocked();
    // 兜底防复活：任何新增的此类元素立即隐藏
    if (!blockBodyObserver) {
      blockBodyObserver = new MutationObserver(hideAllBlocked);
      blockBodyObserver.observe(document.body, { childList: true, subtree: true });
    }
    // capture 阶段拦截点击：命中即阻断（preventDefault + stopImmediatePropagation）
    document.addEventListener('click', function (e) {
      var t = e.target;
      var hit = t && t.closest ? t.closest(BLOCK_SELECTOR) : null;
      if (hit) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);
    // 覆盖 + 周期性防复活（同事 ext 可能在其后重新安装自己的实现）
    installNoop('downloadSelectedCanvasResults');
    installNoop('zipDownloadImageItems');
    if (!noopTimer) {
      noopTimer = setInterval(function () {
        installNoop('downloadSelectedCanvasResults');
        installNoop('zipDownloadImageItems');
      }, 2000);
    }
  }

  /* ==================== 启动 ==================== */
  function boot() {
    injectStyle();
    startDownloadScan();
    if (document.body) startBlocker();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
