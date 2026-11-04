(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.myseedVideoInstalled) return;
  ext.myseedVideoInstalled = true;
  const models = new Map();

  function isMyseed(node){
    const provider = window.videoApiProviders?.().find(item => item.id === node?.apiProvider);
    try { return new URL(provider?.base_url || '').hostname === 'myseed.tech'; }
    catch { return false; }
  }

  function normalize(node){
    if(!node || node.type !== 'video' || !isMyseed(node)) return;
    const model = models.get(node.model);
    const durations = model?.durations || [];
    if(durations.length && !durations.includes(Number(node.duration))) node.duration = durations[0];
    if(['adaptive', 'keep_ratio', 'auto'].includes(node.aspectRatio)) node.aspectRatio = 'adaptive';
    else if(!['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].includes(node.aspectRatio)) node.aspectRatio = '16:9';
  }

  function install(){
    if(typeof window.renderVideoBody !== 'function' || typeof window.normalizeVideoNodeParameters !== 'function') return;
    const originalNormalize = window.normalizeVideoNodeParameters;
    window.normalizeVideoNodeParameters = function(node){
      const result = originalNormalize.apply(this, arguments);
      normalize(node);
      return result;
    };
    const originalRender = window.renderVideoBody;
    window.renderVideoBody = function(node){
      const wrap = originalRender.apply(this, arguments);
      if(!isMyseed(node)) return wrap;
      const model = models.get(node.model);
      const durations = model?.durations || [];
      const input = wrap.querySelector('.video-duration');
      if(input && durations.length){
        const select = document.createElement('select');
        select.className = 'select-lite video-duration compact-select';
        durations.forEach(value => select.add(new Option(`${value}s`, String(value))));
        select.value = String(node.duration);
        ['mousedown', 'click'].forEach(type => select.addEventListener(type, event => event.stopPropagation()));
        select.addEventListener('change', event => {
          event.stopPropagation();
          node.duration = Number(select.value);
          window.scheduleSave?.();
        });
        input.replaceWith(select);
      }
      const aspect = wrap.querySelector('.video-aspect');
      if(aspect) Array.from(aspect.options).forEach(option => {
        if(['9:21', 'keep_ratio'].includes(option.value)) option.remove();
      });
      wrap.querySelectorAll('[data-video-toggle]').forEach(button => button.remove());
      return wrap;
    };
  }

  async function boot(){
    if(typeof window.renderVideoBody !== 'function') return;
    install();
    try {
      const response = await fetch('/api/custom/myseed/models');
      if(!response.ok) throw new Error(`HTTP ${response.status}`);
      const raw = await response.json();
      (raw.models || []).filter(item => item.category === 'video').forEach(item => models.set(item.model, item));
      window.render?.();
    } catch(error){ console.warn('[canvas-ext] mySeed model specifications unavailable', error); }
  }
  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, {once:true});
  else boot();
})();
