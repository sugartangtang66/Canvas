/*!
 * loop-node-enhanced.js (Infinite-Canvas-ext.feng feature)
 * 循环节点与级联生图运行时智能增强
 */
(function () {
  'use strict';

  if (window.__fengLoopNodeEnhancedInstalled) return;
  window.__fengLoopNodeEnhancedInstalled = true;

  // 1. 包装 orderedSources：在循环运行中智能锁定当前轮次的循环图片
  const originalOrderedSources = window.orderedSources;
  if (typeof originalOrderedSources === 'function') {
    window.orderedSources = function (gen, sources) {
      const activeCtx = gen?._activeLoopCtx || (typeof loopContext !== 'undefined' ? loopContext : null);
      if (activeCtx && Array.isArray(sources)) {
        // 如果存在活跃循环上下文，检查 sources 中是否有当前轮次的 loopImage
        const loopImages = sources.filter(function (s) {
          return s && (s.type === 'loopImage' || String(s.id || '').includes(':image:'));
        });
        if (loopImages.length > 0) {
          // 循环模式下，优先采用当前轮次的 loopImage，保留提示词，排除非本轮的历史静态图片
          const prompts = sources.filter(function (s) {
            return s && (s.type === 'prompt' || s.type === 'groupPrompt' || s.type === 'promptGroup' || !s.refs || !s.refs.length);
          });
          const ordered = prompts.concat(loopImages);
          if (gen) {
            gen.inputs = ordered.map(function (s) { return s.id; });
          }
          return ordered;
        }
      }
      return originalOrderedSources.apply(this, arguments);
    };
  }

  // 2. 包装 cascadeFetch：注入循环轮次标头，穿透后端防重放与缓存
  const originalCascadeFetch = window.cascadeFetch;
  if (typeof originalCascadeFetch === 'function') {
    window.cascadeFetch = function (input, init, options) {
      init = init || {};
      const activeCtx = typeof loopContext !== 'undefined' ? loopContext : null;
      if (activeCtx && activeCtx.index) {
        const headers = new Headers(init.headers || {});
        headers.set('x-canvas-loop-index', String(activeCtx.index));
        headers.set('x-canvas-submit-ordinal', String(activeCtx.index));
        if (activeCtx.nodeId) {
          headers.set('x-canvas-loop-node', String(activeCtx.nodeId));
        }
        init.headers = headers;
      }
      return originalCascadeFetch.call(this, input, init, options);
    };
  }

  // 3. 增强并发调度上限与平滑限流保护（防止瞬时高并发冲垮第三方 API）
  if (typeof window.cascadeParallelLimit === 'function') {
    const originalCascadeParallelLimit = window.cascadeParallelLimit;
    window.cascadeParallelLimit = function (order, totalRounds) {
      const orig = originalCascadeParallelLimit.apply(this, arguments);
      // 将最大并发上限收敛为安全的 2 并发，既支持并行加速，又防止 429 报错
      return Math.max(1, Math.min(orig, 2));
    };
  }

  console.log('[FengPlugin] loop-node-enhanced feature installed successfully.');
})();
