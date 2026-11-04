/*!
 * canvas-ext-cascade-fix.js — 官方串行级联运行保障与修复 (feng feature)
 */
(function () {
  'use strict';

  if (window.__fengCascadeFixInstalled) return;
  window.__fengCascadeFixInstalled = true;

  var pathname = (typeof window.location !== 'undefined' && window.location.pathname) ? window.location.pathname : '';
  var isEditorPage = pathname.indexOf('canvas.html') !== -1 || pathname.indexOf('smart-canvas.html') !== -1;
  if (!isEditorPage) return;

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

      var stopped = false;
      for (var idx = 0; idx < order.length; idx++) {
        var nId = order[idx];
        var node = nodes.find(function (x) { return x && x.id === nId; });
        if (!node) continue;

        if (typeof isCascadeStopped === 'function' && isCascadeStopped(id)) {
          stopped = true;
          break;
        }

        try {
          if (typeof runNode === 'function') {
            var ok = await runNode(node, {
              skipCascadeNotice: true,
              fromCascade: true,
              cascadeTargetId: id,
              loopContext: (typeof loopContext !== 'undefined') ? loopContext : null
            });
            if (ok === false) {
              stopped = true;
              break;
            }
          }
        } catch (err) {
          console.error('[feng-cascade-fix] runNode execution error:', err);
          stopped = true;
          break;
        }

        refreshUi([nId]);
      }

      if (stopped) break;
    }

    try {
      if (typeof endCascade === 'function') endCascade(id);
    } catch (e) {}

    refreshUi();
    return true;
  }

  function interceptCascadeClick(e) {
    var btn = e.target && e.target.closest ? e.target.closest('[data-cascade]') : null;
    if (!btn) return;

    var nId = btn.getAttribute('data-cascade');
    if (!nId) return;

    var targetNode = (typeof nodes !== 'undefined' && Array.isArray(nodes)) ? nodes.find(function (n) { return n && String(n.id) === String(nId); }) : null;
    if (!targetNode) return;

    if (targetNode.type === 'workflowRunner' || targetNode.checkpointState) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();

    runRegularNodeCascade(nId);
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('click', interceptCascadeClick, true);
  }

  var origRunNodeCascade = window.runNodeCascade;
  window.runNodeCascade = function (targetId) {
    var id = String(targetId || '');
    var targetNode = (typeof nodes !== 'undefined' && Array.isArray(nodes)) ? nodes.find(function (n) { return n && String(n.id) === id; }) : null;
    if (targetNode && (targetNode.type === 'workflowRunner' || targetNode.checkpointState)) {
      if (typeof origRunNodeCascade === 'function') {
        return origRunNodeCascade.apply(this, arguments);
      }
    }
    return runRegularNodeCascade(id);
  };

  var origHandleCheckpointedCascade = window.handleCheckpointedCascadeButton;
  window.handleCheckpointedCascadeButton = function (btn, targetId) {
    var id = String(targetId || (btn && btn.getAttribute && btn.getAttribute('data-cascade')) || '');
    var targetNode = (typeof nodes !== 'undefined' && Array.isArray(nodes)) ? nodes.find(function (n) { return n && String(n.id) === id; }) : null;
    if (!targetNode || targetNode.type !== 'workflowRunner') {
      runRegularNodeCascade(id);
      return true;
    }
    if (typeof origHandleCheckpointedCascade === 'function') {
      return origHandleCheckpointedCascade.apply(this, arguments);
    }
    return false;
  };

  window.FengCascade = {
    run: runRegularNodeCascade
  };
})();
