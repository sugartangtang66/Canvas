/*!
 * canvas-ext-cascade-fix.js — 修复普通生成节点（API/ComfyUI/LLM/Video等）「一键运行」点击无响应缺陷 (feng plugin group)
 *
 * 缺陷根因：
 * 同事插件 Infinite-Canvas-ext (canvas-ext-cascade-resume.js) 在 document capture 阶段全局拦截了
 * 所有 [data-cascade] 按钮的点击并阻止冒泡，统一分发给 handleCheckpointedCascadeButton。
 * 该函数内部仅处理 workflowRunner 类型的节点，对普通 API/Comfy/LLM 生成节点直接 return false，
 * 导致点击“一键运行 X 个节点”按钮被静默吞掉无响应。
 *
 * 本插件修复方案：
 * 1. 在 window 捕获阶段（优先于 document 捕获阶段）注册点击拦截监听器：
 *    - 当点击目标为 workflowRunner 或已有 checkpoint 状态时，放行给同事插件处理；
 *    - 当点击目标为常规生成节点（generator/api/llm/comfy/video/msgen/rh 等）时，由本模块优先捕获并阻止向 document 冒泡，
 *      驱动全套官方级联拓扑反向追溯、串行执行、节点状态刷新与停止响应。
 * 2. 包装 window.handleCheckpointedCascadeButton、window.startCheckpointedCascade 与 window.runNodeCascade，
 *    确保编程式调用与热更新重载时依然 100% 可用。
 */
(function () {
  'use strict';

  if (window.__fengCascadeFixInstalled) return;
  window.__fengCascadeFixInstalled = true;

  /* ================= 1. 页面守卫 ================= */
  var pathname = (typeof window.location !== 'undefined' && window.location.pathname) ? window.location.pathname : '';
  var isEditorPage = pathname.indexOf('canvas.html') !== -1 || pathname.indexOf('smart-canvas.html') !== -1;
  if (!isEditorPage) return;

  /* ================= 2. 普通生成节点级联运行执行器 ================= */
  async function runRegularNodeCascade(targetId) {
    var id = String(targetId || '');
    if (!id) return false;

    var target = (typeof nodes !== 'undefined' && Array.isArray(nodes)) ? nodes.find(function (n) { return n && String(n.id) === id; }) : null;
    if (!target) return false;

    if (target.running) {
      if (typeof alert === 'function') alert('当前节点正在运行');
      return false;
    }

    var order = [];
    try {
      if (typeof computeCascadeOrder === 'function') {
        order = computeCascadeOrder(id) || [];
      }
    } catch (e) {
      console.warn('[feng-cascade-fix] computeCascadeOrder error:', e);
    }

    if (!order || !order.length) {
      if (typeof alert === 'function') alert('没有可运行的生成节点');
      return false;
    }

    var loop = null;
    try {
      if (typeof resolveCascadeLoop === 'function') {
        loop = resolveCascadeLoop(id);
      }
    } catch (e) {}

    var totalRounds = (loop && loop.count) ? Math.max(1, Number(loop.count) || 1) : 1;
    var startIdx = Math.max(1, Number(loop && loop.node && loop.node.loopStart) || 1);
    var loopImageStride = (loop && loop.node && loop.node.imageInput) ? Math.max(1, Math.min(100, Number(loop.node.imageBatchSize) || 1)) : 0;
    var loopBatchSize = Math.max(1, loopImageStride);
    var endIdx = startIdx + (totalRounds - 1) * loopBatchSize;

    var ctx = null;
    try {
      if (typeof beginCascade === 'function') {
        ctx = beginCascade(id, order, { serial: true, mode: (loop && loop.mode) || 'serial' });
      }
    } catch (e) {}
    if (!ctx) ctx = { message: '' };

    function refreshUi(ids) {
      try {
        if (typeof refreshNodes === 'function') {
          if (typeof cascadeUiNodeIds === 'function') {
            refreshNodes(cascadeUiNodeIds(id, ids || order));
          } else {
            refreshNodes(ids || order);
          }
        }
      } catch (e) {}
    }

    refreshUi();

    order.forEach(function (nId) {
      var n = nodes.find(function (x) { return x && x.id === nId; });
      if (n) n.generatedOutputs = [];
    });

    for (var round = 1; round <= totalRounds; round++) {
      if (typeof ensureCascadeActive === 'function') ensureCascadeActive(id, ctx.message || '');
      var loopIndex = startIdx + (round - 1) * loopBatchSize;
      if (typeof loopContext !== 'undefined') {
        loopContext = loop ? { index: loopIndex, total: endIdx, nodeId: loop.node.id } : null;
      }

      order.forEach(function (nId) {
        var n = nodes.find(function (x) { return x && x.id === nId; });
        if (n) {
          n.runStatus = 'queued';
          n.runError = '';
          n._cascadeFailed = false;
          n._cascadeIdx = (order.indexOf(nId) + 1) + '/' + order.length + (totalRounds > 1 ? (' · ' + loopIndex + '/' + endIdx) : '');
        }
      });
      refreshUi();

      for (var i = 0; i < order.length; i++) {
        var currId = order[i];
        var currNode = nodes.find(function (n) { return n && n.id === currId; });
        if (!currNode) continue;

        ctx.currentNodeId = currId;
        ctx.currentRoundLabel = totalRounds > 1 ? (loopIndex + '/' + endIdx) : '';
        currNode.runStatus = 'running';
        if (typeof refreshNodes === 'function') refreshNodes([currId]);

        try {
          if (typeof runCascadeNodeWithLoopContext === 'function') {
            await runCascadeNodeWithLoopContext(currNode, (typeof loopContext !== 'undefined' ? loopContext : null), { cascadeTargetId: id });
          } else if (typeof runCascadeNodeByType === 'function') {
            await runCascadeNodeByType(currNode, { cascadeTargetId: id });
          } else {
            if (currNode.type === 'generator' && typeof runGenerator === 'function') await runGenerator(currId, { cascade: true, cascadeTargetId: id });
            else if (currNode.type === 'msgen' && typeof runMsGenNode === 'function') await runMsGenNode(currId, { cascade: true, cascadeTargetId: id });
            else if (currNode.type === 'comfy' && typeof runComfyNode === 'function') await runComfyNode(currId, { cascade: true, cascadeTargetId: id });
            else if (currNode.type === 'llm' && typeof runLLMNode === 'function') await runLLMNode(currId, { cascade: true, cascadeTargetId: id });
            else if (currNode.type === 'video' && typeof runVideoNode === 'function') await runVideoNode(currId, { cascade: true, cascadeTargetId: id });
            else if (currNode.type === 'rh' && typeof runRhNode === 'function') await runRhNode(currId, { cascade: true, cascadeTargetId: id });
          }

          if (typeof ensureCascadeActive === 'function') ensureCascadeActive(id, ctx.message || '');
          currNode.runStatus = 'done';
          if (typeof refreshNodes === 'function') refreshNodes([currId]);
        } catch (err) {
          if (typeof loopContext !== 'undefined') loopContext = null;
          var isAbort = false;
          try {
            if (typeof isCascadeAbortError === 'function') isAbort = isCascadeAbortError(err);
          } catch (e) {}

          if (isAbort) {
            if (typeof finalizeCascade === 'function') finalizeCascade(id, 'stopped', { order: order });
            return false;
          }

          currNode.runStatus = 'failed';
          currNode.runError = (totalRounds > 1 ? ('第 ' + round + '/' + totalRounds + ' 轮: ') : '') + (err && (err.message || String(err)));
          currNode._cascadeFailed = true;

          for (var j = i + 1; j < order.length; j++) {
            var n2 = nodes.find(function (x) { return x && x.id === order[j]; });
            if (n2) { n2.runStatus = ''; n2._cascadeIdx = ''; }
          }
          if (typeof finalizeCascade === 'function') finalizeCascade(id, 'failed', { order: order });
          return false;
        }
      }
    }

    if (typeof loopContext !== 'undefined') loopContext = null;
    if (typeof finalizeCascade === 'function') finalizeCascade(id, 'done', { order: order });
    return true;
  }

  /* ================= 3. window 捕获阶段点击拦截器（核心关键） ================= */
  function installWindowClickDelegation() {
    if (typeof window.addEventListener !== 'function') return;

    window.addEventListener('click', async function (event) {
      var button = event.target && event.target.closest ? event.target.closest('[data-cascade],[data-cascade-resume],[data-cascade-stop]') : null;
      if (!button) return;
      if (button.disabled || button.getAttribute('aria-disabled') === 'true' || (button.classList && button.classList.contains('disabled'))) {
        return;
      }

      var id = button.dataset ? (button.dataset.cascade || button.dataset.cascadeResume || button.dataset.cascadeStop || '') : '';
      if (!id) return;

      var node = (typeof nodes !== 'undefined' && Array.isArray(nodes)) ? nodes.find(function (n) { return n && String(n.id) === String(id); }) : null;
      var isWfRunner = node && node.type === 'workflowRunner';
      var hasCheckpoint = false;
      try {
        if (typeof checkpointCascadeStateForNode === 'function') {
          hasCheckpoint = !!checkpointCascadeStateForNode(id);
        }
      } catch (e) {}

      // 如果是 workflowRunner 节点或已有断点续跑记录，放行给同事插件处理
      if (isWfRunner || hasCheckpoint) {
        return;
      }

      // 常规生成节点：必须在此处拦截，防止同事 document capture 拦截后丢弃
      event.preventDefault();
      if (event.stopPropagation) event.stopPropagation();
      if (event.stopImmediatePropagation) event.stopImmediatePropagation();

      try {
        if (button.matches('[data-cascade-stop]')) {
          if (typeof requestCascadeStop === 'function') requestCascadeStop(id);
          return;
        }
        await runRegularNodeCascade(id);
      } catch (err) {
        console.error('[feng-cascade-fix] run cascade failed:', err);
        try {
          if (typeof alert === 'function') alert(err && err.message ? err.message : '一键运行失败');
        } catch (_err) {}
      }
    }, true); // true = 捕获阶段，先于 document capture 执行
  }

  /* ================= 4. 拦截包装全局 API（保底兼容） ================= */
  function installHooks() {
    var origHandleCheckpointedCascadeButton = window.handleCheckpointedCascadeButton;
    window.handleCheckpointedCascadeButton = async function fengHandleCascadeButton(targetId) {
      var id = String(targetId || '');
      if (!id) return false;

      var node = (typeof nodes !== 'undefined' && Array.isArray(nodes)) ? nodes.find(function (n) { return n && String(n.id) === id; }) : null;
      var isWfRunner = node && node.type === 'workflowRunner';
      var hasCheckpointState = false;
      try {
        if (typeof checkpointCascadeStateForNode === 'function') {
          hasCheckpointState = !!checkpointCascadeStateForNode(id);
        }
      } catch (e) {}

      if (isWfRunner || hasCheckpointState) {
        if (typeof origHandleCheckpointedCascadeButton === 'function') {
          return await origHandleCheckpointedCascadeButton.apply(this, arguments);
        }
      }

      if (typeof isCascadeActive === 'function' && isCascadeActive(id)) {
        if (typeof requestCascadeStop === 'function') {
          requestCascadeStop(id);
          return true;
        }
      }

      return await runRegularNodeCascade(id);
    };

    var origStartCheckpointedCascade = window.startCheckpointedCascade;
    window.startCheckpointedCascade = async function fengStartCascade(targetId, options) {
      var id = String(targetId || '');
      var node = (typeof nodes !== 'undefined' && Array.isArray(nodes)) ? nodes.find(function (n) { return n && String(n.id) === id; }) : null;
      var isWfRunner = node && node.type === 'workflowRunner';

      if (isWfRunner) {
        if (typeof origStartCheckpointedCascade === 'function') {
          return await origStartCheckpointedCascade.apply(this, arguments);
        }
      }

      return await runRegularNodeCascade(id);
    };

    var origRunNodeCascade = window.runNodeCascade;
    window.runNodeCascade = async function fengRunNodeCascade(nodeId) {
      return await window.handleCheckpointedCascadeButton(nodeId);
    };
  }

  installWindowClickDelegation();

  if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', installHooks);
  } else {
    installHooks();
  }

  window.FengCascadeFix = {
    runRegularNodeCascade: runRegularNodeCascade,
    installed: true
  };

})();
