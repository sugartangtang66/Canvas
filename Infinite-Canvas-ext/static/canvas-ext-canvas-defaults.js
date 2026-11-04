(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.canvasDefaultsInstalled) return;
  ext.canvasDefaultsInstalled = true;

  const API = '/api/custom/online-defaults';
  const state = {
    defaults: null,
    loaded: false,
    loading: null,
    wrapAttempts: 0
  };

  function isCanvasPage(){
    return Boolean(document.getElementById('board') || document.getElementById('nodes'));
  }

  function normalizeDefaults(raw){
    if(!raw || typeof raw !== 'object') return null;
    return {
      enabled: raw.enabled === true,
      provider: String(raw.provider || '').trim(),
      model: String(raw.model || '').trim(),
      quality: String(raw.quality || 'auto').trim(),
      count: Number(raw.count || 1),
      resolution: String(raw.resolution || '').trim(),
      ratio: raw.ratio === undefined || raw.ratio === null ? '' : String(raw.ratio).trim(),
      customWidth: String(raw.customWidth || '').trim(),
      customHeight: String(raw.customHeight || '').trim(),
      customRatioWidth: String(raw.customRatioWidth || '').trim(),
      customRatioHeight: String(raw.customRatioHeight || '').trim()
    };
  }

  async function loadDefaults(force){
    if(state.loading && !force) return state.loading;
    if(state.loaded && !force) return state.defaults;
    if(force) state.loaded = false;
    state.loading = fetch(API, {cache: 'no-store'})
      .then(async res => {
        if(!res.ok) throw new Error(await res.text());
        const data = await res.json();
        state.defaults = normalizeDefaults(data?.data);
        state.loaded = true;
        return state.defaults;
      })
      .catch(err => {
        state.loaded = true;
        console.warn('[canvas-ext] canvas defaults load failed', err);
        return null;
      })
      .finally(() => {
        state.loading = null;
      });
    return state.loading;
  }

  function providerModels(providerId){
    try {
      if(typeof window.providerImageModels === 'function') {
        return window.providerImageModels(providerId) || [];
      }
    } catch(_err) {}
    return [];
  }

  function resolveProviderId(providerId){
    try {
      if(typeof window.resolveImageProviderId === 'function') {
        return window.resolveImageProviderId(providerId || '');
      }
    } catch(_err) {}
    return providerId || '';
  }

  function normalizeNodeSize(node){
    try { window.normalizeApiNodeSizeChoice?.(node); } catch(_err) {}
  }

  function applyDefaultsToNode(node){
    const defaults = state.defaults;
    if(!node || node.type !== 'generator' || !defaults?.enabled) return false;

    const preferredProvider = defaults.provider ? resolveProviderId(defaults.provider) : '';
    const providerId = preferredProvider || node.apiProvider || '';
    const models = providerModels(providerId);
    if(preferredProvider && models.length){
      node.apiProvider = providerId;
    }

    if(models.length){
      node.model = models.includes(defaults.model) ? defaults.model : (models[0] || node.model || '');
    } else if(defaults.model) {
      node.model = defaults.model;
    }

    if(['auto','low','medium','high'].includes(defaults.quality)){
      node.quality = defaults.quality;
    }
    if(Number.isFinite(defaults.count)){
      node.count = Math.max(1, Math.min(8, Math.round(defaults.count || 1)));
    }

    if(['auto','1k','2k','4k','custom'].includes(defaults.resolution)){
      node.resolution = defaults.resolution;
      node._apiResolutionUserSet = true;
    }
    if(defaults.resolution === 'custom'){
      node.ratio = '';
      node.customWidth = defaults.customWidth || '';
      node.customHeight = defaults.customHeight || '';
      node.customSize = node.customWidth && node.customHeight ? `${node.customWidth}x${node.customHeight}` : '';
    } else {
      node.customWidth = '';
      node.customHeight = '';
      node.customSize = '';
      const allowedRatios = new Set(['square','portrait','landscape','portrait43','landscape43','story','wide','ultrawide','ultratall','source','custom']);
      if(allowedRatios.has(defaults.ratio)){
        node.ratio = defaults.ratio;
      }
      if(defaults.ratio === 'custom'){
        node.customRatioWidth = defaults.customRatioWidth || '';
        node.customRatioHeight = defaults.customRatioHeight || '';
        node.customRatio = node.customRatioWidth && node.customRatioHeight ? `${node.customRatioWidth}:${node.customRatioHeight}` : '';
      } else if(defaults.ratio !== 'source') {
        node.customRatioWidth = '';
        node.customRatioHeight = '';
        node.customRatio = '';
      }
    }
    normalizeNodeSize(node);
    return true;
  }

  function refreshNode(node){
    try { window.render?.(); } catch(_err) {}
    try { window.scheduleSave?.(); } catch(_err) {}
    try { ext.toast?.('已应用全局生图默认'); } catch(_err) {}
  }

  function wrapAddGeneratorNode(){
    if(typeof window.addGeneratorNode !== 'function'){
      state.wrapAttempts += 1;
      if(state.wrapAttempts < 60) setTimeout(wrapAddGeneratorNode, 100);
      return;
    }
    if(window.addGeneratorNode.__canvasExtDefaultsWrapped) return;
    const original = window.addGeneratorNode;
    const wrapped = function(){
      const node = original.apply(this, arguments);
      if(node && node.type === 'generator'){
        if(state.loaded){
          if(applyDefaultsToNode(node)) refreshNode(node);
        } else {
          loadDefaults(false).then(() => {
            if(applyDefaultsToNode(node)) refreshNode(node);
          });
        }
      }
      return node;
    };
    wrapped.__canvasExtDefaultsWrapped = true;
    window.addGeneratorNode = wrapped;
  }

  function listen(){
    const reload = event => {
      const data = event?.data || event;
      if(data?.type !== 'online-defaults-changed') return;
      loadDefaults(true).catch(err => console.warn('[canvas-ext] canvas defaults reload failed', err));
    };
    try {
      const channel = new BroadcastChannel('studio-api');
      channel.addEventListener('message', reload);
    } catch(_err) {}
    window.addEventListener('message', reload);
  }

  function boot(){
    if(!isCanvasPage()) return;
    listen();
    loadDefaults(false);
    wrapAddGeneratorNode();
  }

  if(document.readyState === 'loading'){
    document.addEventListener('DOMContentLoaded', boot, {once: true});
  } else {
    boot();
  }
})();
