(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.runStatusInstalled) return;
  ext.runStatusInstalled = true;

  const API = '/api/custom/canvas/resume-states';
  // `completed` is only a display state. We keep showing the green check mark
  // for a short time, but once the backend only reports completed states we
  // stop polling until a new run wakes us up again.
  const DISPLAY_STATUSES = new Set(['running', 'waiting_pending', 'paused_failed', 'completed']);
  const LIVE_STATUSES = new Set(['running', 'waiting_pending', 'paused_failed']);
  const POLL_MS = 5000;
  const OWNER_KEY = 'canvas_ext_run_status_owner_v1';
  const CACHE_KEY = 'canvas_ext_run_status_cache_v1';
  const OWNER_TTL_MS = 12000;
  const CACHE_TTL_MS = 15000;

  let refreshTimer = 0;
  let refreshInFlight = null;
  let pollingEnabled = true;
  let hooksInstalled = false;
  const realmId = `run_status_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  ext.state = ext.state || {};
  ext.state.canvasRunStatuses = ext.state.canvasRunStatuses instanceof Map
    ? ext.state.canvasRunStatuses
    : new Map();

  function isListPage(){
    return !!document.querySelector('.ws-card, .canvas-card, [data-canvas-id]')
      || /canvas-list/i.test(location.pathname)
      || location.pathname === '/';
  }

  function normalizeStatus(value){
    const status = String(value || '').trim();
    return DISPLAY_STATUSES.has(status) ? status : '';
  }

  function hasLiveStatus(states){
    return Array.isArray(states) && states.some(item => LIVE_STATUSES.has(String(item?.status || '').trim()));
  }

  function labelForStatus(status){
    if(status === 'paused_failed') return '运行失败/等待处理';
    if(status === 'waiting_pending') return '等待任务完成';
    if(status === 'running') return '运行中';
    if(status === 'completed') return '一键运行已完成';
    return '';
  }

  function cardId(card){
    try {
      if(typeof ext.cardId === 'function') return ext.cardId(card);
    } catch(_err) {}
    return card?.dataset?.canvasId || card?.getAttribute?.('data-id') || '';
  }

  function badgeHtml(status){
    if(status === 'paused_failed') return '<span class="canvas-ext-run-status-dot"></span>';
    if(status === 'completed'){
      // Inline SVG check-mark. Drawn from ~(4,10) to (8,14) to (16,6),
      // fits the 18px badge. Color comes from CSS (.status-completed).
      return '<span class="canvas-ext-run-status-check" aria-hidden="true">'
        + '<svg viewBox="0 0 20 20" width="12" height="12" focusable="false">'
        + '<path d="M4.5 10.5l3.5 3.5 7.5-7.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"></path>'
        + '</svg></span>';
    }
    return '<span class="canvas-ext-run-status-ring"></span>';
  }

  function readJson(key){
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch(_err) {
      return null;
    }
  }

  function writeJson(key, value){
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch(_err) {
      return false;
    }
  }

  function removeKey(key){
    try { localStorage.removeItem(key); } catch(_err) {}
  }

  function acquireRefreshOwner(){
    const now = Date.now();
    const current = readJson(OWNER_KEY);
    if(!current || String(current.owner || '') === realmId || Number(current.expiresAt || 0) <= now){
      writeJson(OWNER_KEY, {owner: realmId, expiresAt: now + OWNER_TTL_MS});
      const check = readJson(OWNER_KEY);
      return Boolean(check && String(check.owner || '') === realmId);
    }
    return false;
  }

  function releaseRefreshOwner(){
    const current = readJson(OWNER_KEY);
    if(current && String(current.owner || '') === realmId) removeKey(OWNER_KEY);
  }

  function applyStates(states){
    const next = new Map();
    for(const item of states || []){
      const id = String(item?.canvas_id || '').trim();
      const status = normalizeStatus(item?.status);
      if(id && status) next.set(id, {
        status,
        target_id: String(item?.target_id || ''),
        updated_at: item?.updated_at || 0,
        last_error: String(item?.last_error || '')
      });
    }
    ext.state.canvasRunStatuses = next;
    ext.scheduleDomWork?.('run-status:apply', () => ext.applyCanvasRunStatusBadges?.());
  }

  function setPollingEnabled(enabled){
    pollingEnabled = Boolean(enabled);
    if(!pollingEnabled){
      clearTimeout(refreshTimer);
      refreshTimer = 0;
      releaseRefreshOwner();
    }
  }

  ext.wakeCanvasRunStatusPolling = function(_reason){
    if(!isListPage()) return false;
    setPollingEnabled(true);
    ext.refreshCanvasRunStatuses?.();
    if(!refreshTimer) scheduleRefresh(0);
    return true;
  };

  function applyCachedStates(){
    const cached = readJson(CACHE_KEY);
    if(!cached || Date.now() - Number(cached.at || 0) > CACHE_TTL_MS) return false;
    const states = Array.isArray(cached.states) ? cached.states : [];
    applyStates(states);
    setPollingEnabled(hasLiveStatus(states));
    return true;
  }

  function cachedAge(){
    const cached = readJson(CACHE_KEY);
    if(!cached || !Number(cached.at || 0)) return Infinity;
    return Date.now() - Number(cached.at || 0);
  }

  ext.applyCanvasRunStatusBadges = function(root){
    const scope = root && root.querySelectorAll ? root : document;
    const cards = scope.querySelectorAll('.ws-card, .canvas-card, [data-canvas-id]');
    for(const card of cards){
      const id = cardId(card);
      if(!id) continue;
      const state = ext.state.canvasRunStatuses.get(String(id));
      const status = normalizeStatus(state?.status);
      let badge = card.querySelector('.canvas-ext-run-status-badge');
      if(!status){
        badge?.remove();
        card.removeAttribute('data-canvas-run-status');
        continue;
      }
      if(!badge){
        badge = document.createElement('span');
        badge.className = 'canvas-ext-run-status-badge';
        const kind = card.querySelector('.ws-card-kind, .canvas-card-kind');
        const top = card.querySelector('.ws-card-top, .canvas-card-icon-row') || card;
        if(kind && kind.parentElement) kind.insertAdjacentElement('afterend', badge);
        else top.appendChild(badge);
      }
      badge.className = `canvas-ext-run-status-badge status-${status}`;
      badge.title = labelForStatus(status);
      badge.setAttribute('aria-label', labelForStatus(status));
      badge.innerHTML = badgeHtml(status);
      card.setAttribute('data-canvas-run-status', status);
    }
  };

  ext.refreshCanvasRunStatuses = async function(){
    if(!isListPage()) return;
    if(refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      try {
        if(cachedAge() < Math.max(1000, POLL_MS - 500)){
          applyCachedStates();
          return;
        }
        if(!acquireRefreshOwner()){
          applyCachedStates();
          return;
        }
        const res = await fetch(API, {cache:'no-store'});
        if(!res.ok) return;
        const data = await res.json();
        const states = Array.isArray(data.states) ? data.states : [];
        writeJson(CACHE_KEY, {at: Date.now(), states});
        applyStates(states);
        setPollingEnabled(hasLiveStatus(states));
      } catch(err) {
        console.warn('[canvas-ext] refresh run status failed', err);
        applyCachedStates();
      } finally {
        releaseRefreshOwner();
      }
    })().finally(() => {
      refreshInFlight = null;
    });
    return refreshInFlight;
  };

  function scheduleRefresh(delay){
    if(!isListPage() || !pollingEnabled) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      await ext.refreshCanvasRunStatuses?.();
      if(pollingEnabled) scheduleRefresh(document.hidden ? POLL_MS * 2 : POLL_MS);
    }, Math.max(250, Number(delay) || POLL_MS));
  }

  function installHooks(){
    if(hooksInstalled) return;
    hooksInstalled = true;
    const patch = (name) => {
      const original = window[name];
      if(typeof original !== 'function' || original.__canvasExtRunStatusPatched) return;
      const wrapped = function(...args){
        const result = original.apply(this, args);
        try {
          Promise.resolve(result).finally(() => {
            ext.scheduleDomWork?.('run-status:apply', () => ext.applyCanvasRunStatusBadges?.());
            ext.refreshCanvasRunStatuses?.();
          });
        } catch(_err) {
          ext.scheduleDomWork?.('run-status:apply', () => ext.applyCanvasRunStatusBadges?.());
        }
        return result;
      };
      wrapped.__canvasExtRunStatusPatched = true;
      window[name] = wrapped;
    };
    patch('renderBoard');
    patch('loadAll');
    document.addEventListener('visibilitychange', () => {
      if(!document.hidden) ext.wakeCanvasRunStatusPolling?.('visibilitychange');
    });
    window.addEventListener('storage', event => {
      if(!isListPage()) return;
      if(event.key === CACHE_KEY){
        applyCachedStates();
        return;
      }
      if(
        event.key === 'canvas_ext_workflow_stops_v2'
        || event.key === 'canvas_ext_background_runner_v1'
        || event.key === 'canvas_ext_retry_state'
        || event.key === 'canvas_ext_batch_runner_stops_v1'
        || event.key === 'canvas_ext_batch_runner_owner_token_v1'
      ){
        ext.wakeCanvasRunStatusPolling?.('storage');
      }
    });
  }

  function boot(){
    if(!isListPage()) return;
    installHooks();
    ext.refreshCanvasRunStatuses?.();
    scheduleRefresh(1200);
  }

  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, {once:true});
  else boot();
})();
