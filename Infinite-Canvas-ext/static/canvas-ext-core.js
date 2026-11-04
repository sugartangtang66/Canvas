(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  ext.api = {
    list: '/api/custom/canvas/canvases',
    duplicate: id => `/api/custom/canvas/canvases/${encodeURIComponent(id)}/duplicate`,
    cover: id => `/api/custom/canvas/canvases/${encodeURIComponent(id)}/cover`
  };
  ext.state = ext.state || {};
  ext.state.covers = ext.state.covers instanceof Map ? ext.state.covers : new Map();
  ext.state.patchedFetch = Boolean(ext.state.patchedFetch);
  ext.state.domWorkQueue = ext.state.domWorkQueue || new Map();

  ext.scheduleIconRefresh = function(root=document){
    const nodeRoot = document.getElementById('nodes');
    if(nodeRoot && (root === nodeRoot || nodeRoot.contains?.(root)) && typeof window.scheduleCanvasNodeIconRefresh === 'function'){
      window.scheduleCanvasNodeIconRefresh(root);
      return;
    }
    ext.state.iconRefreshRoots = ext.state.iconRefreshRoots || new Set();
    ext.state.iconRefreshRoots.add(root || document);
    if(ext.state.iconRefreshFrame) return;
    const raf = window.requestAnimationFrame || (cb => setTimeout(cb, 16));
    ext.state.iconRefreshFrame = raf(() => {
      ext.state.iconRefreshFrame = 0;
      const roots = [...ext.state.iconRefreshRoots];
      ext.state.iconRefreshRoots.clear();
      try {
        if(roots.includes(document)) window.lucide?.createIcons?.();
        else roots.forEach(scope => window.lucide?.createIcons?.({root:scope}));
      }
      catch(err) { console.warn('[canvas-ext] icon refresh failed', err); }
    });
  };

  ext.scheduleDomWork = function(name, fn, root){
    if(typeof fn !== 'function') return;
    const key = String(name || 'default');
    ext.state.domWorkQueue.set(key, {fn, root: root || document});
    if(ext.state.domWorkFrame) return;
    const raf = window.requestAnimationFrame || (cb => setTimeout(cb, 16));
    ext.state.domWorkFrame = raf(() => {
      ext.state.domWorkFrame = 0;
      const tasks = Array.from(ext.state.domWorkQueue.values());
      ext.state.domWorkQueue.clear();
      for(const task of tasks){
        try { task.fn(task.root || document); }
        catch(err) { console.warn('[canvas-ext] scheduled DOM work failed', err); }
      }
    });
  };

  ext.scheduleCoverRefresh = function(delay){
    clearTimeout(ext.state.coverRefreshTimer);
    ext.state.coverRefreshTimer = setTimeout(() => {
      ext.refreshCovers?.();
    }, Number.isFinite(Number(delay)) ? Number(delay) : 300);
  };

  ext.scheduleMount = function(reason, root){
    ext.scheduleDomWork(`mount:${reason || 'all'}`, () => {
      const scope = root || document;
      ext.applyCoversToCards?.(scope);
      ext.mountCanvasToolbarButtons?.(scope);
      ext.mountImageNodeActions?.(scope);
      ext.mountNodeTitles?.(scope);
      ext.mountPromptFontControls?.(scope);
      ext.mountLLMSkillControls?.(scope);
      ext.mountBatchRunnerV2?.(scope);
      ext.mountCanvasListImportButton?.(scope);
      ext.mountMxApiButton?.(scope);
      ext.applyCanvasRunStatusBadges?.(scope);
      const nodeRoot = document.getElementById('nodes');
      if(scope === document && nodeRoot && typeof window.scheduleCanvasNodeIconRefresh === 'function'){
        ext.scheduleIconRefresh?.(document.querySelector('.topbar') || document);
        window.scheduleCanvasNodeIconRefresh(nodeRoot);
      } else {
        ext.scheduleIconRefresh?.(scope);
      }
    }, root || document);
  };

  ext.installNodeObserver = function(){
    const target = document.getElementById('nodes');
    if(!target) return false;
    if(ext.state.nodeObserver && ext.state.nodeObserverTarget === target) return true;
    try { ext.state.nodeObserver?.disconnect?.(); } catch(_err) {}
    const observer = new MutationObserver(records => {
      if(!records.some(record => record.addedNodes?.length || record.removedNodes?.length)) return;
      ext.scheduleMount?.('node-observer', target);
    });
    observer.observe(target, {childList:true, subtree:true});
    ext.state.nodeObserver = observer;
    ext.state.nodeObserverTarget = target;
    return true;
  };

  ext.isImageUrl = function(url){
    const text = String(url || '').trim();
    return /^data:image\//i.test(text) || /\.(png|jpe?g|webp|gif|bmp|tiff|svg)(\?|#|$)/i.test(text);
  };

  ext.extractImagesFromCanvas = function(canvas){
    const out = [];
    const add = (value, kind) => {
      let url = '';
      let mediaKind = String(kind || '').toLowerCase();
      if(value && typeof value === 'object'){
        url = String(value.url || value.path || value.src || value.uri || '').trim();
        mediaKind = mediaKind || String(value.kind || value.type || value.mediaKind || '').toLowerCase();
      } else {
        url = String(value || '').trim();
      }
      if(!url) return;
      if(mediaKind && mediaKind !== 'image') return;
      if(!mediaKind && !ext.isImageUrl(url)) return;
      if(!out.includes(url)) out.push(url);
    };

    for(const node of canvas?.nodes || []){
      add(node.url, node.mediaKind || node.kind);
      for(const item of node.images || []) add(item);
      for(const item of node.generatedOutputs || []) add(item, 'image');
      const comparisons = node.imageComparisons || {};
      if(comparisons && typeof comparisons === 'object') Object.values(comparisons).forEach(item => add(item));
    }
    return out;
  };

  ext.extractOutputImagesFromCanvas = function(canvas){
    const out = [];
    const seen = new Set();
    for(const node of canvas?.nodes || []){
      if(!node || typeof node !== 'object') continue;
      const type = String(node.type || '').toLowerCase();
      if(type !== 'output' || !node.defaultCanvasCover) continue;
      for(const item of node.images || []){
        const url = String(item && typeof item === 'object' ? (item.url || item.path || item.src || item.uri || '') : item || '').trim();
        if(!url || seen.has(url)) continue;
        seen.add(url);
        out.push(url);
      }
    }
    return out;
  };

  ext.duplicateCurrentCanvas = async function(id){
    const res = await fetch(ext.api.duplicate(id), {method:'POST'});
    if(!res.ok) throw new Error(await res.text() || '复制失败');
    return res.json();
  };

  ext.setCover = async function(id, url){
    const res = await fetch(ext.api.cover(id), {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({cover_url:url || ''})
    });
    if(!res.ok) throw new Error(await res.text() || '设置封面失败');
    const data = await res.json();
    const cover = String(data?.canvas?.cover_url || url || '').trim();
    if(id && cover){
      ext.state.covers.set(String(id), cover);
      ext.scheduleDomWork?.('covers:apply', () => ext.applyCoversToCards?.());
    }
    return data;
  };

  ext.currentCanvasId = function(){
    const params = new URLSearchParams(location.search);
    return params.get('id') || params.get('canvas') || window.canvas?.id || '';
  };

  ext.toast = function(message){
    if(typeof window.setStatus === 'function') window.setStatus(message);
    else console.log('[canvas-ext]', message);
  };

  ext.patchFetch = function(){
    if(ext.state.patchedFetch || !window.fetch) return;
    ext.state.patchedFetch = true;
    const originalFetch = window.fetch.bind(window);
    window.fetch = async function(input, init){
      const res = await originalFetch(input, init);
      try{
        const url = typeof input === 'string' ? input : input?.url || '';
        const method = String(init?.method || input?.method || 'GET').toUpperCase();
        if(/\/api\/canvases(\?|$)/.test(url)){
          ext.scheduleCoverRefresh?.(350);
        }
        if(method === 'PUT' && /\/api\/canvases\/[^/?#]+(?:[?#].*)?$/.test(url)){
          res.clone().json().then(data => {
            if(!data?.canvas_ext_runtime_restored || !data?.canvas) return;
            setTimeout(() => {
              try {
                if(typeof window.applyRemoteCanvasData === 'function') window.applyRemoteCanvasData(data.canvas);
              } catch(err) {
                console.warn('[canvas-ext] runtime restore sync failed', err);
              }
            }, 0);
          }).catch(() => {});
        }
      }catch(_e){}
      return res;
    };
  };
})();
