/*!
 * canvas-ext-download.js — 画布输出块 / IMAGE 输入节点悬浮下载按钮 + 隐藏同事重复下载入口 (feng feature)
 */
(function () {
  'use strict';

  if (window.__FengOutputDownload) return;
  window.__FengOutputDownload = true;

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
    '.theme-dark .feng-output-download{background:rgba(15,23,42,.78);border-color:rgba(148,163,184,.35);color:#e2e8f0;}',
    '.theme-dark .feng-output-download:hover{background:rgba(15,23,42,.95);color:#93c5fd;}',
    '.feng-output-download--img{right:8px;}',
    '.output-img-wrap:has(.output-reference-pin) .feng-output-download{right:34px;}',
    '.image-node:hover .feng-output-download,',
    '.image-preview-wrap:hover .feng-output-download{opacity:1;pointer-events:auto;}',
    '.output-select-toggle,',
    '.output-select-check,',
    '[data-output-select-node],',
    '.output-reference-pin,',
    '[data-output-reference-url],',
    '[data-result-selection-download],',
    '[data-smart-result-download],',
    '[data-canvas-ext-download-settings]{',
    '  display:none !important;',
    '}',
    '.output-download{display:none !important;}',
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

  var DOWNLOAD_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" ' +
    'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
    'stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>' +
    '<polyline points="7 10 12 15 17 10"/>' +
    '<line x1="12" y1="15" x2="12" y2="3"/></svg>';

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

  async function triggerDownload(url, filename) {
    if (!url) throw new Error('没有可下载的 URL');
    if (isSameOrigin(url)) {
      var a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }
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
    if (wrap.querySelector('[data-feng-dl-ready]')) return;
    var img = wrap.querySelector('img[data-original-src], img[data-url]');
    if (!img) return;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'feng-output-download';
    btn.dataset.fengDlReady = '1';
    btn.title = '下载';
    btn.setAttribute('aria-label', '下载');
    btn.innerHTML = DOWNLOAD_SVG;
    btn.addEventListener('click', async function (e) {
      e.stopPropagation();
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

  function imageNodeMediaKind(node) {
    if (node.querySelector('audio[data-url]')) return 'audio';
    if (node.querySelector('video[data-url]')) return 'video';
    if (node.querySelector('img[data-preview-kind="video"]')) return 'video';
    return 'image';
  }

  function imageNodeFileName(node, url) {
    var cap = node.querySelector('.image-caption');
    var name = cap ? String(cap.textContent || '').replace(/\s*·.*$/, '').trim() : '';
    return name || fileNameFromUrl(url);
  }

  function makeImageNodeButton(node) {
    var wrap = node.querySelector('.image-preview-wrap');
    if (!wrap || wrap.querySelector('[data-feng-dl-ready]')) return;
    if (node.querySelector('.blank-image')) return;
    var url = resolveImageNodeUrl(node);
    if (!url) return;
    var kind = imageNodeMediaKind(node);
    var label = kind === 'video' ? '下载视频' : kind === 'audio' ? '下载音频' : '下载图片';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'feng-output-download feng-output-download--img';
    btn.dataset.fengDlReady = '1';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.innerHTML = DOWNLOAD_SVG;
    btn.addEventListener('mousedown', function (e) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }, true);
    btn.addEventListener('click', async function (e) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      try {
        var current = resolveImageNodeUrl(node) || url;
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
    var legacyBtns = document.querySelectorAll('.output-download');
    for (var k = 0; k < legacyBtns.length; k++) hideElement(legacyBtns[k]);
    var wraps = root.querySelectorAll('.output-img-wrap');
    for (var i = 0; i < wraps.length; i++) makeDownloadButton(wraps[i]);
    var nodes = root.querySelectorAll('.image-node.has-image');
    for (var j = 0; j < nodes.length; j++) makeImageNodeButton(nodes[j]);
  }

  var scanObserver = null;
  var rootWatcher = null;
  var loadHooked = false;

  function startDownloadScan() {
    var root = document.getElementById('nodes');
    if (!root) {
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
    scanObserver.observe(root, { childList: true, subtree: true });
    scanOutputWraps();
    if (!loadHooked) {
      loadHooked = true;
      window.addEventListener('load', scanOutputWraps);
    }
  }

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

  function installNoop(name) {
    try {
      var cur = window[name];
      if (typeof cur === 'function' && cur.__fengOutputDisabled) return;
      var noop = function () { return Promise.resolve(); };
      noop.__fengOutputDisabled = true;
      window[name] = noop;
    } catch (err) { }
  }

  var blockBodyObserver = null;
  var noopTimer = null;

  function startBlocker() {
    hideAllBlocked();
    if (!blockBodyObserver) {
      blockBodyObserver = new MutationObserver(hideAllBlocked);
      blockBodyObserver.observe(document.body, { childList: true, subtree: true });
    }
    document.addEventListener('click', function (e) {
      var t = e.target;
      var hit = t && t.closest ? t.closest(BLOCK_SELECTOR) : null;
      if (hit) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);
    installNoop('downloadSelectedCanvasResults');
    installNoop('zipDownloadImageItems');
    if (!noopTimer) {
      noopTimer = setInterval(function () {
        installNoop('downloadSelectedCanvasResults');
        installNoop('zipDownloadImageItems');
      }, 2000);
    }
  }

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
