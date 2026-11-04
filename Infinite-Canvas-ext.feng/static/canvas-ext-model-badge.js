/*!
 * canvas-ext-model-badge.js — 大图预览徽标追加"生成该图所用的模型名"
 *
 * 目标：官方大图预览左上角的徽标当前显示 "3072 x 5504 | 37s"（尺寸 | 耗时），
 *       在其尾部追加生成该图所用的模型名，例如：
 *       "3072 x 5504 | 37s | gpt-image-2.5-sunburst"
 *
 * 数据来源：官方 openOutputLightbox(url, out) 通过 outputMetaFor(url, out) 得到 meta，
 *           meta.run.node.model 即该图生成时节点上选中的模型（即 API 设置里"拉取模型"
 *           得到的模型列表中被选中的那一个）。该字段已随画布数据持久化，无需新增存储。
 *
 * 实现方式：包裹官方全局函数 window.outputResolutionText(text, meta)。
 *           canvas.js 以经典脚本方式加载，顶层 function 声明挂在 window 上，
 *           官方内部以函数名直接调用，因此包裹后可生效，官方文件零改动。
 *
 * 生效范围：仅 run.nodeType === 'generator'（API 生成节点）产出的图片；
 *           取不到模型名时不追加任何内容，保持官方原样。
 *
 * 边界：显示层专属改动，不参与生成逻辑，不修改画布数据结构；
 *       本文件缺失或被移除时，官方界面立即恢复原状。
 */
(function () {
  'use strict';

  if (window.__FengModelBadge) return; // 幂等，防止重复初始化
  window.__FengModelBadge = true;

  /* ==================== 样式（内联注入，独立不依赖他人 CSS） ==================== */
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

  /* ==================== 从 meta 解析模型名 ==================== */
  function modelFromMeta(meta) {
    var run = meta && meta.run;
    if (!run) return '';
    if (run.nodeType !== 'generator') return '';
    var node = run.node || {};
    return String(node.model || '').trim();
  }

  /* ==================== 把模型名追加到徽标尾部 ==================== */
  function applyBadge(meta) {
    var el = document.getElementById('outputResolution');
    if (!el) return;
    // 每次重绘先清掉上一次追加的节点，避免重复叠加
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

  /* ==================== 包裹官方函数 ==================== */
  function install() {
    var orig = window.outputResolutionText;
    if (typeof orig !== 'function' || orig.__fengModelBadgeWrapped) return false;
    var wrapped = function (text, meta) {
      var result = orig.apply(this, arguments);
      try {
        applyBadge(meta);
      } catch (e) {
        // 显示失败不能影响官方徽标渲染
      }
      return result;
    };
    wrapped.__fengModelBadgeWrapped = true;
    window.outputResolutionText = wrapped;
    return true;
  }

  injectStyle();
  if (!install()) {
    // 极端情况下 canvas.js 尚未就绪：短时轮询等待其挂到 window 上
    var timer = setInterval(function () {
      if (install()) clearInterval(timer);
    }, 200);
    setTimeout(function () { clearInterval(timer); }, 15000);
  }
})();
