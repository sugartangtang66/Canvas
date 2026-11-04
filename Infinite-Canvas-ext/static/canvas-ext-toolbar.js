(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};

  ext.canvasToolbarHost = function(){
    const root = document.getElementById('quickToolbar');
    if(!root) return null;
    return root.querySelector('.toolbar-fixed') || root.querySelector('.toolbar-items') || root;
  };

  ext.addCanvasToolbarButtons = function(){
    const id = ext.currentCanvasId?.();
    const host = ext.canvasToolbarHost();
    if(!id || !host || document.getElementById('customDuplicateCanvasBtn')) return;
    const dup = document.createElement('button');
    dup.id = 'customDuplicateCanvasBtn';
    dup.className = 'tool-btn custom-card-action';
    dup.type = 'button';
    dup.title = '复制画布';
    dup.setAttribute('aria-label', '复制画布');
    dup.innerHTML = '<i data-lucide="copy" class="w-4 h-4"></i><span>复制画布</span>';
    dup.onclick = async () => {
      try{
        const data = await ext.duplicateCurrentCanvas(id);
        ext.toast('画布已复制');
        if(data.canvas?.id) location.href = location.pathname + '?id=' + encodeURIComponent(data.canvas.id);
      }catch(e){ ext.toast((e.message || '复制失败').slice(0, 160)); }
    };
    host.appendChild(dup);
  };

  ext.addSetCoverButton = async function(){
    const id = ext.currentCanvasId?.();
    const host = ext.canvasToolbarHost();
    if(!id || !host || document.getElementById('customSetCoverBtn')) return;
    const btn = document.createElement('button');
    btn.id = 'customSetCoverBtn';
    btn.className = 'tool-btn custom-card-action';
    btn.type = 'button';
    btn.title = '设为封面';
    btn.setAttribute('aria-label', '设为封面');
    btn.innerHTML = '<i data-lucide="image-up" class="w-4 h-4"></i><span>设为封面</span>';
    btn.onclick = async () => {
      try{
        const canvasRes = await fetch(`/api/canvases/${encodeURIComponent(id)}`, {cache:'no-store'});
        const payload = await canvasRes.json();
        const images = ext.extractOutputImagesFromCanvas?.(payload.canvas) || [];
        if(!images.length){ ext.toast('当前画布没有可用输出图'); return; }
        await ext.setCover(id, images[images.length - 1]);
        ext.toast('已设为封面');
      }catch(e){ ext.toast((e.message || '设为封面失败').slice(0, 160)); }
    };
    host.appendChild(btn);
  };

  ext.mountCanvasToolbarButtons = function(){
    ext.addCanvasToolbarButtons?.();
    ext.addSetCoverButton?.();
    const host = ext.canvasToolbarHost();
    if(host) ext.scheduleIconRefresh?.(host);
  };
})();
