(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.videoDefaultsInstalled) return;
  ext.videoDefaultsInstalled = true;

  const API = '/api/custom/video-defaults';
  const state = {defaults:null, loaded:false, loading:null, wrapAttempts:0};

  function isCanvasPage(){
    return Boolean(document.getElementById('board') || document.getElementById('nodes'));
  }

  function normalizeDefaults(raw){
    if(!raw || typeof raw !== 'object') return null;
    return {
      enabled: raw.enabled === true,
      provider: String(raw.provider || '').trim(),
      model: String(raw.model || '').trim(),
      duration: Math.max(1, Math.min(60, Number(raw.duration || 5))),
      aspectRatio: String(raw.aspectRatio || '16:9').trim(),
      resolution: String(raw.resolution || '').trim(),
      enhancePrompt: raw.enhancePrompt === true,
      enableUpsample: raw.enableUpsample === true,
      watermark: raw.watermark === true,
      cameraFixed: raw.cameraFixed === true,
      generateAudio: raw.generateAudio === true,
      useFrameRoles: raw.useFrameRoles === true,
      multimodal: raw.multimodal === true
    };
  }

  async function loadDefaults(force){
    if(state.loading && !force) return state.loading;
    if(state.loaded && !force) return state.defaults;
    if(force) state.loaded = false;
    state.loading = fetch(API, {cache:'no-store'})
      .then(async response => {
        if(!response.ok) throw new Error(await response.text());
        const payload = await response.json();
        state.defaults = normalizeDefaults(payload?.data);
        state.loaded = true;
        return state.defaults;
      })
      .catch(error => {
        state.loaded = true;
        console.warn('[canvas-ext] video defaults load failed', error);
        return null;
      })
      .finally(() => { state.loading = null; });
    return state.loading;
  }

  function providerModels(providerId){
    try { return window.providerVideoModels?.(providerId) || []; } catch(_error) { return []; }
  }

  function resolveProvider(providerId){
    try { return window.resolveVideoProviderId?.(providerId || '') || providerId || ''; } catch(_error) { return providerId || ''; }
  }

  function applyDefaults(node){
    const defaults = state.defaults;
    if(!node || node.type !== 'video' || !defaults?.enabled) return false;

    const preferredProvider = defaults.provider ? resolveProvider(defaults.provider) : '';
    const providerId = preferredProvider || resolveProvider(node.apiProvider || '');
    const models = providerModels(providerId);
    if(preferredProvider && models.length) node.apiProvider = providerId;
    if(models.length) node.model = models.includes(defaults.model) ? defaults.model : models[0];
    else if(defaults.model) node.model = defaults.model;

    node.duration = defaults.duration;
    node.aspectRatio = defaults.aspectRatio;
    node.resolution = defaults.resolution;
    node.enhancePrompt = defaults.enhancePrompt;
    node.enableUpsample = defaults.enableUpsample;
    node.watermark = defaults.watermark;
    node.cameraFixed = defaults.cameraFixed;
    node.generateAudio = defaults.generateAudio;
    node.useFrameRoles = defaults.useFrameRoles;
    node.multimodal = defaults.multimodal;
    if(node.multimodal) node.useFrameRoles = false;
    try { window.normalizeVideoNodeParameters?.(node); } catch(_error) {}
    return true;
  }

  function refreshNode(){
    try { window.render?.(); } catch(_error) {}
    try { window.scheduleSave?.(); } catch(_error) {}
    try { ext.toast?.('已应用全局视频默认'); } catch(_error) {}
  }

  function wrapAddVideoNode(){
    if(typeof window.addVideoNode !== 'function'){
      state.wrapAttempts += 1;
      if(state.wrapAttempts < 60) setTimeout(wrapAddVideoNode, 100);
      return;
    }
    if(window.addVideoNode.__canvasExtVideoDefaultsWrapped) return;
    const original = window.addVideoNode;
    const wrapped = function(){
      const node = original.apply(this, arguments);
      if(node?.type === 'video'){
        if(state.loaded){
          if(applyDefaults(node)) refreshNode();
        } else {
          loadDefaults(false).then(() => {
            if(applyDefaults(node)) refreshNode();
          });
        }
      }
      return node;
    };
    wrapped.__canvasExtVideoDefaultsWrapped = true;
    window.addVideoNode = wrapped;
  }

  function listen(){
    const reload = event => {
      const payload = event?.data || event;
      if(payload?.type === 'video-defaults-changed') loadDefaults(true);
    };
    try { new BroadcastChannel('studio-api').addEventListener('message', reload); } catch(_error) {}
    window.addEventListener('message', reload);
  }

  function boot(){
    if(!isCanvasPage()) return;
    listen();
    loadDefaults(false);
    wrapAddVideoNode();
  }

  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, {once:true});
  else boot();
})();
