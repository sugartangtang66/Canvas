/*!
 * canvas-ext-multicopy.js — 经典画布多选时 Alt+左键拖拽 = 复制全部选中节点并整体拖动 (feng feature)
 */
(function () {
  'use strict';

  if (window.__fengMultiCopyInstalled) return;
  window.__fengMultiCopyInstalled = true;

  var isCanvasPage = typeof window.location !== 'undefined' &&
    String(window.location.pathname || '').indexOf('canvas.html') !== -1;
  if (!isCanvasPage) return;

  var origStartNodeDrag = window.startNodeDrag;
  if (typeof origStartNodeDrag !== 'function') return;

  window.startNodeDrag = function (e, node) {
    try {
      if (e && e.button === 0 && e.altKey &&
          typeof selected !== 'undefined' && typeof nodes !== 'undefined' &&
          typeof connections !== 'undefined' &&
          selected instanceof Set && selected.size > 1 &&
          node && node.id && selected.has(node.id)) {
        if (multiCopyDrag(e, node)) {
          if (e.stopPropagation) e.stopPropagation();
          return;
        }
      }
    } catch (err) { }
    return origStartNodeDrag(e, node);
  };

  function multiCopyDrag(e, node) {
    if (typeof setKnifeMode === 'function') setKnifeMode(false);

    var idMap = new Map();
    var copies = [];
    [...selected].forEach(function (id) {
      var n = nodes.find(function (x) { return x && x.id === id; });
      if (!n) return;
      var c = cloneNode(n, 0, 0);
      idMap.set(id, c.id);
      copies.push(c);
    });
    if (!copies.length) return false;

    copies.forEach(function (c) {
      if ((c.type === 'group' || c.type === 'promptGroup') && Array.isArray(c.items))
        c.items = c.items.map(function (id) { return idMap.get(id) || id; });
    });

    var selSet = new Set([...selected]);
    var newConns = connections
      .filter(function (c) { return c && selSet.has(c.from) && selSet.has(c.to); })
      .map(function (c) {
        return { ...c, id: uid('c'), from: idMap.get(c.from), to: idMap.get(c.to) };
      })
      .filter(function (c) { return c.from && c.to; });

    pushUndo();
    nodes.push(...copies);
    connections.push(...newConns);
    selected.clear();
    copies.forEach(function (c) { selected.add(c.id); });
    sanitizeConnections();
    syncGeneratorInputs();
    render();

    var ev = new MouseEvent('mousedown', {
      clientX: e.clientX, clientY: e.clientY,
      screenX: e.screenX || 0, screenY: e.screenY || 0,
      button: e.button, buttons: e.buttons || 1,
      altKey: false, shiftKey: false,
      ctrlKey: e.ctrlKey, metaKey: e.metaKey,
      bubbles: true, cancelable: true
    });

    var grabbedId = idMap.get(node.id);
    var grabbedCopy = (grabbedId && nodes.find(function (x) { return x && x.id === grabbedId; })) || node;
    origStartNodeDrag(ev, grabbedCopy);

    scheduleSave();
    return true;
  }
})();
