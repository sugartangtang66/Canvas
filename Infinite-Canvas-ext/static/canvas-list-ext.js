(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  const BTN_ID = 'customImportCanvasBtn';
  const INPUT_ID = 'customImportCanvasInput';
  const API = '/api/custom/canvas/import';
  const PROJECT_KEY = 'canvasListCurrentProjectId';

  function boardEl(){
    return document.getElementById('board');
  }

  function boardWorldEl(){
    return document.getElementById('boardWorld');
  }

  function statusEl(){
    return document.getElementById('boardStatus');
  }

  function toast(message){
    const el = statusEl();
    if(!el){
      console.log('[canvas-import]', message);
      return;
    }
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => {
      if(el.textContent === message) el.classList.remove('show');
    }, 2200);
  }

  function currentProjectId(){
    try {
      return new URLSearchParams(location.search).get('project')
        || localStorage.getItem(PROJECT_KEY)
        || document.querySelector('.ws-project-row.active')?.dataset.projectId
        || 'default';
    } catch(_e) {
      return 'default';
    }
  }

  function boardViewport(){
    const world = boardWorldEl();
    const transform = world ? getComputedStyle(world).transform : '';
    if(!transform || transform === 'none') return {x: 0, y: 0, scale: 1};
    try {
      const matrix = window.DOMMatrixReadOnly ? new DOMMatrixReadOnly(transform) : null;
      if(matrix){
        return {
          x: Number.isFinite(matrix.e) ? matrix.e : 0,
          y: Number.isFinite(matrix.f) ? matrix.f : 0,
          scale: Number.isFinite(matrix.a) && matrix.a ? matrix.a : 1
        };
      }
    } catch(_e) {}
    const match = transform.match(/matrix\(([^)]+)\)/i);
    if(match){
      const parts = match[1].split(',').map(v => parseFloat(v.trim()));
      return {
        x: Number.isFinite(parts[4]) ? parts[4] : 0,
        y: Number.isFinite(parts[5]) ? parts[5] : 0,
        scale: Number.isFinite(parts[0]) && parts[0] ? parts[0] : 1
      };
    }
    return {x: 0, y: 0, scale: 1};
  }

  function boardCenterWorld(){
    const board = boardEl();
    if(!board) return {x: 0, y: 0};
    const rect = board.getBoundingClientRect();
    const vp = boardViewport();
    return {
      x: (rect.width / 2 - vp.x) / vp.scale,
      y: (rect.height / 2 - vp.y) / vp.scale
    };
  }

  function ensureInput(){
    let input = document.getElementById(INPUT_ID);
    if(input) return input;
    input = document.createElement('input');
    input.id = INPUT_ID;
    input.type = 'file';
    input.accept = '.json,.zip,application/json,application/zip';
    input.hidden = true;
    input.addEventListener('change', async event => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if(file) await importCanvasFile(file);
    });
    document.body.appendChild(input);
    return input;
  }

  async function importCanvasFile(file){
    if(!file) return;
    const form = new FormData();
    form.append('file', file, file.name || 'canvas.zip');
    form.append('project', currentProjectId());
    const center = boardCenterWorld();
    form.append('board_x', String(Math.round(center.x)));
    form.append('board_y', String(Math.round(center.y)));
    toast('正在导入画布...');
    try {
      const res = await fetch(API, {method: 'POST', body: form});
      if(!res.ok) throw new Error(await res.text() || '导入失败');
      const data = await res.json();
      toast(data.canvas?.title ? `已导入：${data.canvas.title}` : '画布已导入');
      if(typeof window.loadAll === 'function') await window.loadAll();
      else location.reload();
      return data;
    } catch(err) {
      toast((err?.message || '导入失败').slice(0, 120));
      throw err;
    }
  }

  function mountCanvasListImportButton(){
    const host = document.querySelector('.ws-topbar-right');
    const newCanvasBtn = document.getElementById('newCanvasBtn');
    if(!host || !newCanvasBtn) return;
    let btn = document.getElementById(BTN_ID);
    if(!btn){
      btn = document.createElement('button');
      btn.id = BTN_ID;
      btn.type = 'button';
      btn.className = 'ws-primary-btn';
      btn.title = '导入画布';
      btn.setAttribute('aria-label', '导入画布');
      btn.innerHTML = '<i data-lucide="upload" class="w-4 h-4"></i><span>导入画布</span>';
      btn.addEventListener('click', () => ensureInput().click());
      host.insertBefore(btn, newCanvasBtn);
    }
    if(window.lucide?.createIcons) window.lucide.createIcons();
  }

  ext.importCanvasFile = importCanvasFile;
  ext.mountCanvasListImportButton = mountCanvasListImportButton;
  ext.openCanvasImportDialog = function(){ ensureInput().click(); };
})();
