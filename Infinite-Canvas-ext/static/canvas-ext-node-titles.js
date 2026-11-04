(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.nodeTitlesInstalled) return;
  ext.nodeTitlesInstalled = true;

  const FIELD = 'canvasExtTitle';
  const LEGACY_FIELD = 'customTitle';

  function hasFn(name){
    try { return typeof window[name] === 'function' || typeof eval(name) === 'function'; }
    catch(_e){ return false; }
  }

  function getFn(name){
    try { return window[name] || eval(name); }
    catch(_e){ return null; }
  }

  function replaceFn(name, fn){
    try { eval(`${name} = fn`); } catch(_e) {}
    try { window[name] = fn; } catch(_e) {}
  }

  function getNodes(){
    try { return Array.isArray(nodes) ? nodes : []; } catch(_e){ return []; }
  }

  function findNode(id){
    const key = String(id || '');
    return getNodes().find(node => String(node?.id || '') === key) || null;
  }

  function escapeHtml(value){
    return String(value || '').replace(/[&<>"']/g, ch => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    })[ch]);
  }

  function titleValue(node){
    return String(node?.[FIELD] || node?.[LEGACY_FIELD] || '').trim();
  }

  function setTitle(node, value){
    if(!node) return;
    const next = String(value || '').trim();
    if(next) node[FIELD] = next;
    else delete node[FIELD];
    if(Object.prototype.hasOwnProperty.call(node, LEGACY_FIELD)) delete node[LEGACY_FIELD];
    try { if(typeof window.scheduleSave === 'function') window.scheduleSave(); } catch(_e){}
  }

  function defaultTitleForType(type){
    const map = {
      image: '\u56fe\u7247',
      prompt: 'Prompt',
      output: 'Output',
      generator: '\u751f\u56fe',
      msgen: '\u591a\u56fe\u751f\u6210',
      comfy: 'Comfy',
      ltxDirector: '\u89c6\u9891\u5bfc\u6f14',
      llm: 'LLM',
      video: '\u89c6\u9891',
      rh: '\u5373\u68a6',
      loop: '\u5faa\u73af',
      group: '\u56fe\u7247\u7ec4',
      promptGroup: 'Prompt \u7ec4',
      workflowRunner: '\u6279\u91cf\u8fd0\u884c',
      batchRunnerV2: '\u6279\u91cf\u8fd0\u884c'
    };
    return map[String(type || '')] || String(type || '\u8282\u70b9');
  }

  function stopEvent(event){
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
  }

  function finishEdit(node, input, commit){
    if(!node || !input) return;
    const wrap = input.closest('.canvas-ext-node-title-wrap');
    const text = wrap?.querySelector('.canvas-ext-node-title-text');
    if(commit) setTitle(node, input.value);
    if(text){
      const next = titleValue(node);
      text.textContent = next;
      text.classList.toggle('is-placeholder', !next);
      wrap?.classList.toggle('has-custom-title', Boolean(next));
    }
    input.remove();
    wrap?.classList.remove('is-editing');
  }

  function startEdit(node, wrap){
    if(!node || !wrap || wrap.classList.contains('is-editing')) return;
    wrap.classList.add('is-editing');
    const text = wrap.querySelector('.canvas-ext-node-title-text');
    const input = document.createElement('input');
    input.className = 'canvas-ext-node-title-input';
    input.type = 'text';
    input.maxLength = 80;
    input.value = titleValue(node);
    input.placeholder = defaultTitleForType(node.type);
    input.addEventListener('mousedown', event => event.stopPropagation(), true);
    input.addEventListener('click', event => event.stopPropagation(), true);
    input.addEventListener('dblclick', event => event.stopPropagation(), true);
    input.addEventListener('keydown', event => {
      if(event.key === 'Enter'){
        stopEvent(event);
        finishEdit(node, input, true);
      } else if(event.key === 'Escape'){
        stopEvent(event);
        finishEdit(node, input, false);
      }
    });
    input.addEventListener('blur', () => finishEdit(node, input, true));
    wrap.appendChild(input);
    if(text) text.textContent = '';
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  }

  function mountTitle(el, node){
    if(!el || !node?.id) return el;
    const head = el.querySelector(':scope > .node-head');
    const original = head?.querySelector('.node-title');
    if(!head || !original) return el;
    if(head.querySelector('.canvas-ext-node-title-wrap')) return el;

    const current = titleValue(node);
    const originalText = original.textContent || defaultTitleForType(node.type);
    const wrap = document.createElement('span');
    wrap.className = `node-title canvas-ext-node-title-wrap ${current ? 'has-custom-title' : ''}`;
    wrap.dataset.nodeId = node.id;
    wrap.title = '\u53cc\u51fb\u91cd\u547d\u540d\u8282\u70b9';
    wrap.innerHTML = [
      `<span class="canvas-ext-node-title-meta">${escapeHtml(originalText)}</span>`,
      `<span class="canvas-ext-node-title-text ${current ? '' : 'is-placeholder'}">${escapeHtml(current)}</span>`
    ].join('');
    original.replaceWith(wrap);

    wrap.addEventListener('mousedown', event => {
      if(wrap.classList.contains('is-editing')) event.stopPropagation();
    }, true);
    wrap.addEventListener('dblclick', event => {
      stopEvent(event);
      startEdit(node, wrap);
    });
    return el;
  }

  function renameFromMenu(nodeId){
    const node = findNode(nodeId);
    if(!node) return;
    const el = document.querySelector(`.node[data-id="${CSS.escape(String(nodeId))}"]`);
    const wrap = el?.querySelector('.canvas-ext-node-title-wrap');
    if(wrap) startEdit(node, wrap);
  }

  function closeRenameMenu(){
    document.getElementById('canvasExtNodeTitleMenu')?.remove();
  }

  function showRenameMenu(nodeId, x, y){
    closeRenameMenu();
    const menu = document.createElement('div');
    menu.id = 'canvasExtNodeTitleMenu';
    menu.className = 'canvas-ext-node-title-menu create-menu open';
    menu.innerHTML = '<button class="menu-btn" type="button" data-node-title-rename><i data-lucide="pencil" class="w-4 h-4"></i><span>\u91cd\u547d\u540d\u8282\u70b9</span></button>';
    menu.style.left = `${Math.max(10, Math.min(window.innerWidth - 180, Number(x || 0)))}px`;
    menu.style.top = `${Math.max(10, Math.min(window.innerHeight - 52, Number(y || 0)))}px`;
    menu.querySelector('[data-node-title-rename]')?.addEventListener('click', event => {
      stopEvent(event);
      closeRenameMenu();
      renameFromMenu(nodeId);
    });
    document.body.appendChild(menu);
    try { ext.scheduleIconRefresh?.(menu); } catch(_e){}
  }

  function injectRenameButton(menu, nodeId){
    if(!menu || menu.querySelector('[data-node-title-rename]')) return;
    const btn = document.createElement('button');
    btn.className = 'menu-btn';
    btn.type = 'button';
    btn.dataset.nodeTitleRename = '1';
    btn.innerHTML = '<i data-lucide="pencil" class="w-4 h-4"></i><span>\u91cd\u547d\u540d\u8282\u70b9</span>';
    btn.addEventListener('click', event => {
      stopEvent(event);
      try { if(typeof window.closeImageNodeMenu === 'function') window.closeImageNodeMenu(); } catch(_e){}
      renameFromMenu(nodeId);
    });
    menu.insertBefore(btn, menu.firstChild);
    try { ext.scheduleIconRefresh?.(menu); } catch(_e){}
  }

  function installRenderPatch(){
    if(installRenderPatch.done || !hasFn('renderNode')) return;
    installRenderPatch.done = true;
    const original = getFn('renderNode');
    replaceFn('renderNode', function canvasExtNodeTitlesRenderNode(node){
      const el = original.apply(this, arguments);
      return mountTitle(el, node);
    });
  }

  function mountExisting(root=document){
    root.querySelectorAll?.('.node[data-id]').forEach(el => {
      const node = findNode(el.dataset.id);
      if(node) mountTitle(el, node);
    });
  }

  function installContextMenu(){
    if(installContextMenu.done) return;
    installContextMenu.done = true;
    document.addEventListener('contextmenu', event => {
      const el = event.target?.closest?.('.node[data-id]');
      if(!el || event.target?.closest?.('input, textarea, select, button')) return;
      const node = findNode(el.dataset.id);
      if(!node) return;
      closeRenameMenu();
      setTimeout(() => {
        const menu = document.getElementById('imageNodeMenu');
        if(menu?.classList?.contains('open')) injectRenameButton(menu, node.id);
      }, 0);
      const type = String(node.type || '');
      const hasNativeMenu = ['generator', 'msgen', 'comfy', 'ltxDirector', 'video', 'rh', 'output'].includes(type);
      if(hasNativeMenu) return;
      stopEvent(event);
      showRenameMenu(node.id, event.clientX, event.clientY);
    }, true);
    document.addEventListener('mousedown', event => {
      if(event.target?.closest?.('#canvasExtNodeTitleMenu')) return;
      closeRenameMenu();
    }, true);
    window.addEventListener('blur', closeRenameMenu);
  }

  function boot(){
    installRenderPatch();
    installContextMenu();
    mountExisting(document);
  }

  ext.renameNodeTitle = renameFromMenu;
  ext.mountNodeTitles = mountExisting;

  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  setTimeout(boot, 400);
  setTimeout(boot, 1500);
})();
