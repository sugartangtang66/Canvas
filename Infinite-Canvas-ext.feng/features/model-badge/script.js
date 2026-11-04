/*!
 * canvas-ext-model-badge.js — 大图预览徽标追加"生成该图所用的模型名" (feng feature)
 */
(function () {
  'use strict';

  if (window.__FengModelBadge) return;
  window.__FengModelBadge = true;

  var STYLE_ID = 'feng-model-badge-style';
  var STYLE_TEXT = [
    '.feng-model-badge{',
    '  max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
    '  font-variant-numeric:tabular-nums;',
    '}',
  ].join('');

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE_TEXT;
    (document.head || document.documentElement).appendChild(style);
  }

  function modelFromMeta(meta) {
    var run = meta && meta.run;
    if (!run) return '';
    if (run.nodeType !== 'generator') return '';
    var node = run.node || {};
    return String(node.model || '').trim();
  }

  function applyBadge(meta) {
    var el = document.getElementById('outputResolution');
    if (!el) return;
    Array.prototype.slice.call(el.querySelectorAll('.feng-model-badge, .feng-model-badge-sep'))
      .forEach(function (node) { node.parentNode && node.parentNode.removeChild(node); });
    var model = modelFromMeta(meta);
    if (!model) return;
    var sep = document.createElement('span');
    sep.className = 'feng-model-badge-sep';
    sep.style.opacity = '.38';
    sep.textContent = '|';
    var chip = document.createElement('span');
    chip.className = 'feng-model-badge';
    chip.textContent = model;
    chip.title = model;
    el.appendChild(sep);
    el.appendChild(chip);
  }

  function install() {
    var orig = window.outputResolutionText;
    if (typeof orig !== 'function' || orig.__fengModelBadgeWrapped) return false;
    var wrapped = function (text, meta) {
      var result = orig.apply(this, arguments);
      try {
        applyBadge(meta);
      } catch (e) {
      }
      return result;
    };
    wrapped.__fengModelBadgeWrapped = true;
    window.outputResolutionText = wrapped;
    return true;
  }

  injectStyle();
  if (!install()) {
    var timer = setInterval(function () {
      if (install()) clearInterval(timer);
    }, 200);
    setTimeout(function () { clearInterval(timer); }, 15000);
  }
})();
