(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  const clearInFlight = new Map();

  function stopActionEvent(event){
    event?.preventDefault?.();
    event?.stopPropagation?.();
    event?.stopImmediatePropagation?.();
  }

  function absorbPointerEvent(event){
    event?.stopPropagation?.();
    event?.stopImmediatePropagation?.();
  }

  function runtimeImageUrl(nodeId){
    try {
      return Function('nodeId', `
        if(typeof nodes === 'undefined' || !Array.isArray(nodes)) return null;
        const node = nodes.find(item => item && item.id === nodeId);
        if(!node || node.type !== 'image') return null;
        return String(node.url || '');
      `)(nodeId);
    } catch(_err) {
      return null;
    }
  }

  function clearWithCanvasRuntime(nodeId, event){
    try {
      if(typeof window.clearImageNode === 'function') {
        window.clearImageNode(nodeId, event);
        if(runtimeImageUrl(nodeId) === '') return true;
      }
    } catch(err) {
      console.warn('[canvas-ext] native clearImageNode failed', err);
    }

    try {
      return Boolean(Function('nodeId', 'event', `
        if(event){
          event.preventDefault?.();
          event.stopPropagation?.();
          event.stopImmediatePropagation?.();
        }
        if(typeof nodes === 'undefined' || !Array.isArray(nodes)) return false;
        const node = nodes.find(item => item && item.id === nodeId);
        if(!node || node.type !== 'image') return false;
        if(typeof pushUndo === 'function') pushUndo();
        node.url = '';
        node.mediaKind = 'image';
        node.name = typeof tr === 'function' ? tr('canvas.imageCard') : 'blank image';
        delete node.natural_w;
        delete node.natural_h;
        delete node._naturalSizeLoading;
        if(typeof render === 'function') render();
        else if(typeof refreshNodes === 'function') refreshNodes([node.id]);
        if(typeof scheduleSave === 'function') scheduleSave();
        return String(node.url || '') === '';
      `)(nodeId, event));
    } catch(err) {
      console.warn('[canvas-ext] runtime clear image node failed', err);
      return false;
    }
  }

  async function clearWithServerFallback(nodeId){
    const canvasId = ext.currentCanvasId?.();
    if(!canvasId || !nodeId) return false;
    const res = await fetch(`/api/custom/canvas/canvases/${encodeURIComponent(canvasId)}/image-nodes/${encodeURIComponent(nodeId)}/clear`, {
      method: 'POST'
    });
    if(!res.ok) throw new Error(await res.text() || 'clear image failed');
    return true;
  }

  async function clearImageNodeFromButton(nodeId, event){
    stopActionEvent(event);
    if(!nodeId) return;
    if(clearInFlight.has(nodeId)) return clearInFlight.get(nodeId);
    const task = (async () => {
      const clearedInPage = clearWithCanvasRuntime(nodeId, event);
      if(clearedInPage) {
        ext.toast?.('已清空图片');
        return;
      }
      try {
        await clearWithServerFallback(nodeId);
        ext.toast?.('已清空图片');
        setTimeout(() => window.location.reload(), 80);
      } catch(err) {
        console.error('[canvas-ext] clear image failed', err);
        ext.toast?.(err?.message || '清空图片失败');
      }
    })().finally(() => {
      setTimeout(() => clearInFlight.delete(nodeId), 250);
    });
    clearInFlight.set(nodeId, task);
    return task;
  }

  function addClearButtons(root=document){
    root.querySelectorAll?.('.node.image-node.has-image[data-id] .image-preview-wrap').forEach(wrap => {
      if(wrap.querySelector('[data-custom-image-clear]')) return;
      const nodeEl = wrap.closest('.node.image-node[data-id]');
      const nodeId = nodeEl?.dataset?.id || '';
      if(!nodeId) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'custom-image-clear-btn';
      btn.dataset.customImageClear = nodeId;
      btn.title = '清空图片';
      btn.setAttribute('aria-label', '清空图片');
      btn.innerHTML = '<i data-lucide="x" class="w-4 h-4"></i>';
      wrap.appendChild(btn);
    });
    ext.scheduleIconRefresh?.(root);
  }

  function installDelegatedActions(){
    ext.state = ext.state || {};
    if(ext.state.imageNodeActionsDelegated) return;
    ext.state.imageNodeActionsDelegated = true;
    ['pointerdown', 'mousedown', 'touchstart', 'pointerup', 'mouseup', 'touchend'].forEach(type => {
      document.addEventListener(type, event => {
        const btn = event.target?.closest?.('[data-custom-image-clear]');
        if(!btn) return;
        absorbPointerEvent(event);
      }, true);
    });
    document.addEventListener('click', event => {
      const btn = event.target?.closest?.('[data-custom-image-clear]');
      if(!btn) return;
      clearImageNodeFromButton(btn.dataset.customImageClear || '', event);
    }, true);
  }

  function installObserver(){
    ext.state = ext.state || {};
    if(typeof ext.installNodeObserver === 'function'){
      ext.installNodeObserver();
      return;
    }
    if(ext.state.imageNodeActionsObserver) return;
    const target = document.getElementById('nodes') || document.body;
    if(!target) return;
    const observer = new MutationObserver(() => {
      ext.scheduleDomWork?.('image-node-actions', addClearButtons, target);
    });
    observer.observe(target, {childList:true, subtree:true});
    ext.state.imageNodeActionsObserver = observer;
  }

  ext.mountImageNodeActions = function(root){
    addClearButtons(root || document);
    installDelegatedActions();
    installObserver();
  };
})();
