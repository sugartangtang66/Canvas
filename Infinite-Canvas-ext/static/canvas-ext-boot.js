(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};

  function fixVideoDownloadButtons(){
    document.querySelectorAll?.('.output-img-wrap .output-download').forEach(btn => {
      btn.style.setProperty('position', 'absolute', 'important');
      btn.style.setProperty('left', '8px', 'important');
      btn.style.setProperty('right', 'auto', 'important');
      btn.style.setProperty('top', '8px', 'important');
      btn.style.setProperty('width', '24px', 'important');
      btn.style.setProperty('height', '24px', 'important');
      btn.style.setProperty('border-radius', '999px', 'important');
      btn.style.setProperty('display', 'flex', 'important');
      btn.style.setProperty('align-items', 'center', 'important');
      btn.style.setProperty('justify-content', 'center', 'important');
      btn.style.setProperty('opacity', '.95', 'important');
      btn.style.setProperty('z-index', '6', 'important');
    });
  }

  ext.boot = function(){
    ext.patchFetch?.();
    ext.installCoverHooks?.();
    ext.installNodeObserver?.();
    ext.scheduleCoverRefresh?.(80);
    ext.scheduleMount?.('boot');
    fixVideoDownloadButtons();

    const isListPage = !!document.querySelector('.ws-card, .canvas-card, [data-canvas-id]') || /canvas-list/i.test(location.pathname);
    let tries = 0;
    const timer = setInterval(() => {
      if(isListPage) ext.scheduleDomWork?.('covers:apply', () => ext.applyCoversToCards?.());
      ext.scheduleMount?.('boot-retry');
      fixVideoDownloadButtons();
      const ready = isListPage
        ? !!document.getElementById('customImportCanvasBtn')
        : (!!document.getElementById('customDuplicateCanvasBtn') && !!document.getElementById('customSetCoverBtn') && !!document.getElementById('customMxApiBtn'));
      if(++tries >= 20 || ready){
        clearInterval(timer);
      }
    }, 400);
    document.addEventListener('click', () => setTimeout(fixVideoDownloadButtons, 0), true);
    document.addEventListener('mouseover', fixVideoDownloadButtons, true);
  };

  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ext.boot);
  else ext.boot();
})();
