(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  const STORAGE_KEY = 'canvas_ext_prompt_font_size';
  const DEFAULT_SIZE = 16;
  const MIN_SIZE = 13;
  const MAX_SIZE = 24;
  const STEP = 1;

  function clamp(value){
    const next = Number(value);
    if(!Number.isFinite(next)) return DEFAULT_SIZE;
    return Math.max(MIN_SIZE, Math.min(MAX_SIZE, Math.round(next)));
  }

  function readSize(){
    try { return clamp(localStorage.getItem(STORAGE_KEY) || DEFAULT_SIZE); }
    catch(_e) { return DEFAULT_SIZE; }
  }

  function saveSize(size){
    try { localStorage.setItem(STORAGE_KEY, String(clamp(size))); } catch(_e) {}
  }

  function applySize(size){
    const next = clamp(size);
    document.documentElement.style.setProperty('--canvas-ext-prompt-font-size', `${next}px`);
    document.querySelectorAll('[data-custom-prompt-font-label]').forEach(label => {
      label.textContent = `${next}px`;
    });
    return next;
  }

  function changeSize(delta){
    const next = applySize(readSize() + delta);
    saveSize(next);
  }

  function resetSize(){
    const next = applySize(DEFAULT_SIZE);
    saveSize(next);
  }

  function stop(event){
    event.preventDefault();
    event.stopPropagation();
  }

  function bindControl(button, action){
    if(!button) return;
    let lastRun = 0;
    const run = event => {
      stop(event);
      const now = Date.now();
      if(now - lastRun < 180) return;
      lastRun = now;
      action();
    };
    button.addEventListener('pointerdown', event => {
      stop(event);
      button.setPointerCapture?.(event.pointerId);
    });
    button.addEventListener('pointerup', run);
    button.addEventListener('click', event => {
      stop(event);
      if(Date.now() - lastRun >= 240) run(event);
    });
  }

  function mountControls(root=document){
    root.querySelectorAll?.('.node.prompt-node[data-id] .node-head').forEach(head => {
      if(head.querySelector('.custom-prompt-font-control')) return;
      const actions = head.querySelector('div:last-child') || head;
      const wrap = document.createElement('div');
      wrap.className = 'custom-prompt-font-control';
      wrap.title = '调整 Prompt 字号';
      wrap.innerHTML = `
        <button type="button" class="custom-prompt-font-btn" data-prompt-font-dec title="减小 Prompt 字号" aria-label="减小 Prompt 字号"><i data-lucide="minus" class="w-3 h-3"></i></button>
        <button type="button" class="custom-prompt-font-label" data-custom-prompt-font-label title="重置 Prompt 字号" aria-label="重置 Prompt 字号">${readSize()}px</button>
        <button type="button" class="custom-prompt-font-btn" data-prompt-font-inc title="增大 Prompt 字号" aria-label="增大 Prompt 字号"><i data-lucide="plus" class="w-3 h-3"></i></button>
      `;
      wrap.addEventListener('mousedown', stop);
      wrap.addEventListener('pointerdown', stop);
      bindControl(wrap.querySelector('[data-prompt-font-dec]'), () => changeSize(-STEP));
      bindControl(wrap.querySelector('[data-prompt-font-inc]'), () => changeSize(STEP));
      bindControl(wrap.querySelector('[data-custom-prompt-font-label]'), resetSize);
      actions.insertBefore(wrap, actions.firstChild);
    });
    ext.scheduleIconRefresh?.(root);
  }

  function installObserver(){
    ext.state = ext.state || {};
    if(typeof ext.installNodeObserver === 'function'){
      ext.installNodeObserver();
      return;
    }
    if(ext.state.promptFontObserver) return;
    const target = document.getElementById('nodes') || document.body;
    if(!target) return;
    const observer = new MutationObserver(() => {
      ext.scheduleDomWork?.('prompt-font', mountControls, target);
    });
    observer.observe(target, {childList:true, subtree:true});
    ext.state.promptFontObserver = observer;
  }

  ext.mountPromptFontControls = function(root){
    applySize(readSize());
    mountControls(root || document);
    installObserver();
  };
})();
