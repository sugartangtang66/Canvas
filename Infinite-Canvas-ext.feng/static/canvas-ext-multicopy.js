/*!
 * canvas-ext-multicopy.js — 经典画布多选时 Alt+左键拖拽 = 复制全部选中节点并整体拖动 (feng plugin group)
 *
 * 需求：官方 /static/canvas.html 的 Alt+拖拽只复制被拖的那一个节点
 *   （startNodeDrag 的 e.altKey 分支 -> duplicateNodesForAltDrag(node,...) 后 selected.clear() 只留副本），
 *   多选时无法把整组选中节点一起复制拖走。
 * 本脚本：包装官方 startNodeDrag。多选 + Alt + 左键 时把全部选中节点一次性深拷贝
 *   （含 group/promptGroup 的 items、选中节点之间的连接 的 idMap 重映射），然后复用官方
 *   "多选整体移动"机制（startNodeDrag 内 selected.has(dragTarget.id) && selected.size>1
 *   -> collect 全部选中节点，收进 dragNode.children 一起拖动）。
 *
 * 调研结论（Infinite-Canvas/static/js/canvas.js，只读不修改）：
 *   - canvas.js 为普通 script（canvas.html L357 <script src="/static/js/canvas.js?v=...">），
 *     顶层函数声明挂 window；feng 脚本 defer 注入 </body> 前 -> 包装时全局已就绪。
 *   - 节点 handler 以裸标识符调用 startNodeDrag(e,node)（L6194/6298/6333/6350），
 *     标识符经作用域链解析到全局对象属性 -> 替换 window.startNodeDrag 后立即生效。
 *   - startNodeDrag（L15097-15136）：e.altKey 分支 L15103-15114 只复制单节点 + selected.clear；
 *     多选整体移动分支 L15127-15132：selected.has(dragTarget.id) && size>1 -> collect 全部。
 *   - cloneNode(n,dx,dy)（L14773-14780）；duplicateNodesForAltDrag（L14781-14820）；
 *     pasteNodes（L14839-14867，多节点复制范式：idMap 重映射组 items 与连接 from/to、
 *     选全副本、先 pushUndo、末尾 sanitizeConnections/syncGeneratorInputs/render/scheduleSave）。
 *   - startKnifeDrag（L15736-15752）要求 shiftKey && !altKey，纯 Alt 拖拽不会进刀片模式；
 *     但合成事件调官方时把 shiftKey 也置 false，防止 Alt+Shift 场景被劫持进刀片模式
 *     （Alt+Shift 官方语义 = 复制+保留连接，本实现始终保留内部连接，语义已覆盖）。
 *   - endDrag（L15309-15337）拖拽结束后自动 scheduleSave，此处 scheduleSave 为双保险。
 *
 * 约束：
 *   - 不修改官方 / 同事代码，只新增本文件。
 *   - 仅当 location.pathname 含 "canvas.html" 时激活。
 *   - IIFE + window.__fengMultiCopyInstalled 幂等守卫。
 *   - 官方函数/变量缺失时 try/catch 降级为官方原行为。
 */
(function () {
  'use strict';

  if (window.__fengMultiCopyInstalled) return;
  window.__fengMultiCopyInstalled = true;

  /* 页面守卫：仅画布编辑器页激活 */
  var isCanvasPage = typeof window.location !== 'undefined' &&
    String(window.location.pathname || '').indexOf('canvas.html') !== -1;
  if (!isCanvasPage) return;

  /* 先保存官方实现，再替换。官方函数/变量缺失 -> 不安装（保持原行为） */
  var origStartNodeDrag = window.startNodeDrag;
  if (typeof origStartNodeDrag !== 'function') return;

  /* 包装入口：仅拦截「多选 + Alt + 左键」；其余（含单节点 Alt 复制）原样走官方 */
  window.startNodeDrag = function (e, node) {
    try {
      if (e && e.button === 0 && e.altKey &&
          typeof selected !== 'undefined' && typeof nodes !== 'undefined' &&
          typeof connections !== 'undefined' &&
          selected instanceof Set && selected.size > 1 &&
          node && node.id && selected.has(node.id)) {
        if (multiCopyDrag(e, node)) {
          /* 拦截成功：阻止事件继续冒泡到节点上的其他 mousedown handler，
             否则官方 startNodeDrag 会被二次调用并再复制一次（BUG-B） */
          if (e.stopPropagation) e.stopPropagation();
          return;
        }
      }
    } catch (err) {
      /* 容错：任何异常都降级为官方原行为 */
    }
    return origStartNodeDrag(e, node);
  };

  /* 复制全部选中节点，再交给官方"多选整体移动"逻辑拖动副本 */
  function multiCopyDrag(e, node) {
    if (typeof setKnifeMode === 'function') setKnifeMode(false); /* 与官方 Alt 分支一致 */

    /* 1) 逐个深拷贝选中节点，建 idMap（旧 id -> 新 id）。偏移 0,0：副本与原件同位，拖动时整体挪开 */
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

    /* 2) group/promptGroup 的 items 按 idMap 重映射（范式：pasteNodes L14852-14855） */
    copies.forEach(function (c) {
      if ((c.type === 'group' || c.type === 'promptGroup') && Array.isArray(c.items))
        c.items = c.items.map(function (id) { return idMap.get(id) || id; });
    });

    /* 3) 选中节点之间的内部连接按 idMap 重映射后并入（from/to 都在选中集；范式：pasteNodes L14856-14860） */
    var selSet = new Set([...selected]);
    var newConns = connections
      .filter(function (c) { return c && selSet.has(c.from) && selSet.has(c.to); })
      .map(function (c) {
        return { ...c, id: uid('c'), from: idMap.get(c.from), to: idMap.get(c.to) };
      })
      .filter(function (c) { return c.from && c.to; });

    /* 4) 收尾顺序参照 pasteNodes：先 pushUndo 快照（undo 恢复到复制前），再合入数据、全选副本 */
    pushUndo();
    nodes.push(...copies);
    connections.push(...newConns);
    selected.clear();
    copies.forEach(function (c) { selected.add(c.id); });
    sanitizeConnections();
    syncGeneratorInputs();
    render();

    /* 5) 用真实 MouseEvent 调官方 startNodeDrag：去掉 altKey（避免官方二次复制）与
          shiftKey（避免被 startKnifeDrag 劫持）。必须用真 Event —— 官方函数内部会
          调 e.preventDefault()，Object.create 代理会抛 Illegal invocation。
          此时官方 L15127-15132 的"多选整体移动"分支会把全部副本收进
          dragNode.children 一起拖动。 */
    var ev = new MouseEvent('mousedown', {
      clientX: e.clientX, clientY: e.clientY,
      screenX: e.screenX || 0, screenY: e.screenY || 0,
      button: e.button, buttons: e.buttons || 1,
      altKey: false, shiftKey: false,
      ctrlKey: e.ctrlKey, metaKey: e.metaKey,
      bubbles: true, cancelable: true
    });
    /* BUG-A 修复：idMap 存的是新 id 字符串，必须取回副本对象（官方 startNodeDrag
       需要 node.id 参与多选收集）；找不到则退回被拖节点本身 */
    var grabbedId = idMap.get(node.id);
    var grabbedCopy = (grabbedId && nodes.find(function (x) { return x && x.id === grabbedId; })) || node;
    origStartNodeDrag(ev, grabbedCopy);

    scheduleSave(); /* 官方轻量复制路径缺失的持久化收尾（endDrag 还会再兜底） */
    return true;
  }
})();
