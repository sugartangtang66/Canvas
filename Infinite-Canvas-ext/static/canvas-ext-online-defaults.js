(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.onlineDefaultsInstalled) return;
  ext.onlineDefaultsInstalled = true;

  const GLOBAL_API = '/api/custom/online-defaults';
  const LEGACY_KEYS = [
    'canvas_ext_online_defaults_v1',
    'canvas_ext_online_last_v1',
    'canvas_ext_online_remember_v1'
  ];

  const state = {
    applying: false,
    pageAttempts: 0,
    applyAttempts: 0,
    initialApplied: false,
    initialTimer: 0,
    globalLoaded: false,
    globalLoading: null,
    globalDefaults: null,
    wrapped: new Set()
  };

  function byId(id){
    return document.getElementById(id);
  }

  function isOnlinePage(){
    return Boolean(byId('providerSelect') && byId('modelSelect') && byId('genBtn'));
  }

  function cleanupLegacyStorage(){
    try {
      LEGACY_KEYS.forEach(key => localStorage.removeItem(key));
    } catch(_err) {}
  }

  function optionExists(select, value){
    if(!select || value === undefined || value === null) return false;
    const text = String(value);
    return Array.from(select.options || []).some(option => option.value === text);
  }

  function normalizeDefaults(raw){
    if(!raw || typeof raw !== 'object') return null;
    return {
      version: 1,
      enabled: raw.enabled === true,
      provider: String(raw.provider || raw.provider_id || '').trim(),
      model: String(raw.model || '').trim(),
      quality: String(raw.quality || 'auto').trim(),
      count: String(raw.count || raw.n || '1').trim(),
      resolution: String(raw.resolution || '1k').trim(),
      ratio: raw.ratio === undefined || raw.ratio === null ? 'square' : String(raw.ratio).trim(),
      customWidth: String(raw.customWidth || raw.custom_width || '').trim(),
      customHeight: String(raw.customHeight || raw.custom_height || '').trim(),
      customRatioWidth: String(raw.customRatioWidth || raw.custom_ratio_width || '').trim(),
      customRatioHeight: String(raw.customRatioHeight || raw.custom_ratio_height || '').trim(),
      updatedAt: Number(raw.updatedAt || raw.updated_at || Date.now())
    };
  }

  async function loadGlobalDefaults(force){
    if(state.globalLoading && !force) return state.globalLoading;
    if(state.globalLoaded && !force) return state.globalDefaults;
    state.globalLoading = fetch(GLOBAL_API, {cache: 'no-store'})
      .then(async res => {
        if(!res.ok) throw new Error(await res.text());
        const data = await res.json();
        state.globalDefaults = normalizeDefaults(data?.data);
        state.globalLoaded = true;
        return state.globalDefaults;
      })
      .catch(err => {
        state.globalLoaded = true;
        console.warn('[canvas-ext] online global defaults load failed', err);
        return null;
      })
      .finally(() => {
        state.globalLoading = null;
      });
    return state.globalLoading;
  }

  function preferredSnapshot(){
    const globalDefaults = state.globalDefaults;
    if(globalDefaults?.enabled) return globalDefaults;
    return null;
  }

  function applySelectWithSetter(selectId, value, setterName){
    const select = byId(selectId);
    if(!select || !optionExists(select, value)) return false;
    const text = String(value);
    if(typeof window[setterName] === 'function'){
      window[setterName](text);
    } else {
      select.value = text;
      select.dispatchEvent(new Event('change', {bubbles: true}));
    }
    select.value = text;
    return true;
  }

  function setInput(id, value){
    const node = byId(id);
    if(node) node.value = value === undefined || value === null ? '' : String(value);
  }

  function applySnapshot(snapshot){
    if(!snapshot || !isOnlinePage()) return false;
    const providerSelect = byId('providerSelect');
    if(!providerSelect || !providerSelect.options.length) return false;

    state.applying = true;
    try {
      const provider = String(snapshot.provider || '');
      if(provider && optionExists(providerSelect, provider)){
        applySelectWithSetter('providerSelect', provider, 'setProvider');
      }

      const model = String(snapshot.model || '');
      if(model && optionExists(byId('modelSelect'), model)){
        applySelectWithSetter('modelSelect', model, 'setModel');
      }

      const quality = String(snapshot.quality || '');
      if(quality && optionExists(byId('qualitySelect'), quality)){
        applySelectWithSetter('qualitySelect', quality, 'setQuality');
      }

      const count = String(snapshot.count || '');
      if(count && optionExists(byId('countSelect'), count)){
        applySelectWithSetter('countSelect', count, 'setCount');
      }

      const resolution = String(snapshot.resolution || '');
      const ratio = snapshot.ratio === undefined || snapshot.ratio === null ? '' : String(snapshot.ratio);
      if(resolution === 'custom'){
        setInput('sizeCustomWidth', snapshot.customWidth);
        setInput('sizeCustomHeight', snapshot.customHeight);
        if(typeof window.setCustomSize === 'function') window.setCustomSize();
        else applySelectWithSetter('resolutionSelect', 'custom', 'setResolution');
      } else {
        if(resolution && optionExists(byId('resolutionSelect'), resolution)){
          applySelectWithSetter('resolutionSelect', resolution, 'setResolution');
        }
        if(ratio === 'custom'){
          setInput('ratioCustomWidth', snapshot.customRatioWidth);
          setInput('ratioCustomHeight', snapshot.customRatioHeight);
          if(typeof window.setCustomRatio === 'function') window.setCustomRatio();
          else applySelectWithSetter('ratioSelect', 'custom', 'setRatio');
        } else if(snapshot.ratio !== undefined && optionExists(byId('ratioSelect'), ratio)){
          applySelectWithSetter('ratioSelect', ratio, 'setRatio');
        }
      }

      if(typeof window.updateAdaptivePanel === 'function') window.updateAdaptivePanel();
      if(typeof window.updateSizeUI === 'function') window.updateSizeUI();
      return true;
    } catch(err) {
      console.warn('[canvas-ext] online global defaults apply failed', err);
      return false;
    } finally {
      state.applying = false;
    }
  }

  function scheduleInitialApply(delay){
    if(state.initialApplied) return;
    clearTimeout(state.initialTimer);
    state.initialTimer = setTimeout(tryInitialApply, delay || 0);
  }

  async function tryInitialApply(){
    if(state.initialApplied || !isOnlinePage()) return;
    if(!state.globalLoaded){
      await loadGlobalDefaults(false);
    }
    const snapshot = preferredSnapshot();
    if(!snapshot){
      state.initialApplied = true;
      return;
    }

    if(applySnapshot(snapshot)){
      state.initialApplied = true;
      return;
    }

    state.applyAttempts += 1;
    if(state.applyAttempts < 40){
      scheduleInitialApply(120);
    } else {
      state.initialApplied = true;
    }
  }

  function wrapFunction(name, after, before){
    const original = window[name];
    if(typeof original !== 'function' || state.wrapped.has(name)) return;
    state.wrapped.add(name);
    window[name] = function(){
      if(typeof before === 'function') before(name, arguments);
      const result = original.apply(this, arguments);
      const runAfter = () => {
        try { after?.(name, arguments); }
        catch(err) { console.warn('[canvas-ext] online global defaults wrapper failed', err); }
      };
      if(result && typeof result.then === 'function'){
        return result.then(value => {
          runAfter();
          return value;
        }, err => {
          runAfter();
          throw err;
        });
      }
      runAfter();
      return result;
    };
  }

  function resetAndApply(){
    state.initialApplied = false;
    state.applyAttempts = 0;
    scheduleInitialApply(0);
  }

  function wrapOnlineFunctions(){
    wrapFunction('renderProviderControls', () => scheduleInitialApply(0));
    wrapFunction('initModels', () => scheduleInitialApply(0));
    wrapFunction('refreshProvidersFromApiSettings', () => scheduleInitialApply(0));
  }

  function wrapOnload(){
    const original = window.onload;
    if(typeof original !== 'function' || original.__canvasExtOnlineDefaults) return;
    const wrapped = async function(){
      const result = original.apply(this, arguments);
      try {
        if(result && typeof result.then === 'function') await result;
      } finally {
        scheduleInitialApply(0);
      }
      return result;
    };
    wrapped.__canvasExtOnlineDefaults = true;
    window.onload = wrapped;
  }

  function bindBroadcastEvents(){
    const reload = async message => {
      if(message?.type !== 'online-defaults-changed') return;
      await loadGlobalDefaults(true);
      resetAndApply();
    };
    try {
      const channel = new BroadcastChannel('studio-api');
      channel.addEventListener('message', event => reload(event.data));
    } catch(_err) {}
    window.addEventListener('message', event => reload(event.data));
  }

  function boot(){
    cleanupLegacyStorage();
    if(!isOnlinePage()){
      state.pageAttempts += 1;
      if(state.pageAttempts < 50) setTimeout(boot, 100);
      return;
    }
    wrapOnlineFunctions();
    wrapOnload();
    bindBroadcastEvents();
    loadGlobalDefaults(false).finally(() => scheduleInitialApply(0));
  }

  if(document.readyState === 'loading'){
    document.addEventListener('DOMContentLoaded', boot, {once: true});
  } else {
    boot();
  }
})();
