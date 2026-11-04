(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.cascadeResumeFallbackInstalled) return;
  ext.cascadeResumeFallbackInstalled = true;

  function callCheckpointButton(id){
    if(typeof window.handleCheckpointedCascadeButton === 'function'){
      return window.handleCheckpointedCascadeButton(id);
    }
    return false;
  }

  function callStop(id){
    if(typeof window.requestCascadeStop === 'function'){
      return window.requestCascadeStop(id);
    }
    return false;
  }

  function installClickDelegation(){
    if(installClickDelegation.done) return;
    installClickDelegation.done = true;
    document.addEventListener('click', async event => {
      const button = event.target?.closest?.('[data-cascade],[data-cascade-resume],[data-cascade-stop]');
      if(!button) return;
      if(button.disabled || button.getAttribute('aria-disabled') === 'true' || button.classList?.contains('disabled')){
        return;
      }
      const id = button.dataset?.cascade || button.dataset?.cascadeResume || button.dataset?.cascadeStop || '';
      if(!id) return;
      if(typeof ext.isBatchRunnerV2Target === 'function' && ext.isBatchRunnerV2Target(id)){
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      try {
        if(button.matches('[data-cascade-stop]')){
          callStop(id);
          return;
        }
        await callCheckpointButton(id);
      } catch(err) {
        console.error('[canvas-ext] cascade fallback action failed', err);
        try { alert(err?.message || 'Batch run failed'); } catch(_err) {}
      }
    }, true);
  }

  function installTemplateReturnRebind(){
    if(installTemplateReturnRebind.done) return;
    installTemplateReturnRebind.done = true;
    document.addEventListener('click', event => {
      if(!event.target?.closest?.('#promptTemplateClose,[data-template-apply],[data-prompt-template-apply]')) return;
      setTimeout(() => {
        try {
          if(typeof window.render === 'function') window.render();
          ext.mountCanvasToolbarButtons?.();
          ext.mountPromptFontControls?.();
          ext.mountImageNodeActions?.();
        } catch(err) {
          console.warn('[canvas-ext] template return rebind failed', err);
        }
      }, 80);
    }, true);
  }

  function boot(){
    installClickDelegation();
    installTemplateReturnRebind();
  }

  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, {once:true});
  else boot();
  setTimeout(boot, 500);
})();
