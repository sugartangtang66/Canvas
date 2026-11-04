(function(){
  // Cross-page poll owner broker (P0-5, hardened by P0-A1).
  //
  // Problem: `pollCanvasImageTask` in canvas.js dedups polls with a module-
  // scoped Set (`activeCanvasTaskPolls`). That Set is per JS realm, so the
  // main page, the hidden background-runner iframe and any other open tab
  // each start their own poll for the SAME taskId. Backend logs showed 6+
  // client ports hammering GET /api/canvas-image-tasks/{id}.
  //
  // Original solution (v1): cross-realm ownership via localStorage. Owner
  // realm wrapped `window.completeCanvasImageTask` / `failCanvasImageTask`
  // *dynamically* while polling one task, so the first close-over of `id`
  // in the wrapper broadcasted the correct result.
  //
  // v1 bug (P0-A1 in EXT_DEEP_AUDIT.md): when the same realm polled TWO
  // tasks concurrently (a cascade with parallel branches, or the retry
  // path), the second `pollCanvasImageTask` invocation OVERWROTE the
  // window.completeCanvasImageTask reference. The first task's completion
  // then hit the second task's wrapper, `tid === id` was false, no result
  // was broadcast, peer realms waited for the owner heartbeat to expire,
  // took over, and re-polled the same task -- an amplification path that
  // produced duplicate submits.
  //
  // v2 fix: install the wrappers exactly ONCE (at boot), and route by
  // taskId through a Map. No matter how many concurrent polls this realm
  // owns, there is a stable single hook.

  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.pollBrokerInstalled) return;
  ext.pollBrokerInstalled = true;

  const OWNER_KEY_PREFIX = 'canvas_ext_poll_owner_';
  const RESULT_KEY_PREFIX = 'canvas_ext_poll_result_';
  const CHANNEL_NAME = 'canvas-ext-poll-broker-v1';
  // P1-A3: 3s heartbeat + 9s stale means a background tab that gets its
  // interval throttled by the browser is easily judged stale, triggering
  // false takeover and duplicate polls. 5s / 20s is safer and still recovers
  // from a genuinely dead tab within ~25s.
  const OWNER_HEARTBEAT_MS = 5000;
  const OWNER_STALE_MS = 20000;
  const RESULT_TTL_MS = 60 * 1000;
  const WAIT_POLL_MS = 300;
  const DEBUG = (() => {
    try { return localStorage.getItem('canvasExtDebug') === '1'; }
    catch(_e) { return false; }
  })();

  function debug(...args){ if(DEBUG) try { console.debug('[canvas-ext:poll-broker]', ...args); } catch(_e){} }
  function warn(...args){ try { console.warn('[canvas-ext:poll-broker]', ...args); } catch(_e){} }

  function safeNow(){ return Date.now(); }

  function realmId(){
    if(ext.state?.pollBrokerRealmId) return ext.state.pollBrokerRealmId;
    ext.state = ext.state || {};
    ext.state.pollBrokerRealmId = `poll_${safeNow()}_${Math.random().toString(36).slice(2, 10)}`;
    return ext.state.pollBrokerRealmId;
  }

  function ownerKey(taskId){ return `${OWNER_KEY_PREFIX}${taskId}`; }
  function resultKey(taskId){ return `${RESULT_KEY_PREFIX}${taskId}`; }

  function readJson(key){
    try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : null; }
    catch(err) { debug('readJson failed', key, err); return null; }
  }

  function writeJson(key, value){
    try { localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch(err) { debug('writeJson failed', key, err); return false; }
  }

  function removeKey(key){
    try { localStorage.removeItem(key); } catch(err) { debug('removeKey failed', key, err); }
  }

  // === Ownership ==========================================================

  function tryAcquireOwner(taskId){
    const key = ownerKey(taskId);
    const me = realmId();
    const now = safeNow();
    const current = readJson(key);
    if(!current
       || String(current.owner || '') === me
       || Number(current.expiresAt || 0) <= now){
      const record = {owner: me, acquiredAt: now, expiresAt: now + OWNER_STALE_MS};
      if(!writeJson(key, record)) return false;
      const check = readJson(key);
      if(check && String(check.owner || '') === me) return true;
      return false;
    }
    return false;
  }

  function refreshOwner(taskId){
    const key = ownerKey(taskId);
    const me = realmId();
    const current = readJson(key);
    if(!current || String(current.owner || '') !== me) return false;
    const now = safeNow();
    writeJson(key, {owner: me, acquiredAt: current.acquiredAt || now, expiresAt: now + OWNER_STALE_MS});
    return true;
  }

  function releaseOwner(taskId){
    const key = ownerKey(taskId);
    const current = readJson(key);
    if(current && String(current.owner || '') === realmId()){
      removeKey(key);
    }
  }

  // === Per-taskId publish state (P0-A1 core) ==============================
  //
  // Instead of dynamically swapping window.completeCanvasImageTask each time
  // we own a poll, we install a stable wrapper ONCE at boot. That wrapper
  // consults `publishState` -- a Map keyed by taskId -- to know whether
  // *this* result should be broadcast to peers.
  //
  // Entry shape: { publish: boolean } (add fields here later if needed).
  // Populated when we acquire ownership of a taskId; deleted on release.

  const publishState = new Map();
  const videoPublishState = new Map();

  function beginPublish(taskId){
    publishState.set(String(taskId || ''), {published: false});
  }

  function endPublish(taskId){
    publishState.delete(String(taskId || ''));
  }

  function beginVideoPublish(taskId){
    videoPublishState.set(String(taskId || ''), {published: false});
  }

  function endVideoPublish(taskId){
    videoPublishState.delete(String(taskId || ''));
  }

  function maybePublishSucceeded(taskId, result){
    const state = publishState.get(String(taskId || ''));
    if(!state || state.published) return;
    state.published = true;
    markHandled(taskId);
    publishResult(taskId, {status: 'succeeded', result: result || {}});
  }

  function maybePublishFailed(taskId, message, taskData){
    const state = publishState.get(String(taskId || ''));
    if(!state || state.published) return;
    state.published = true;
    markHandled(taskId);
    publishResult(taskId, {status: 'failed', error: String(message || ''), taskData: taskData || {}});
  }

  function maybePublishVideoSucceeded(taskId, result){
    const state = videoPublishState.get(String(taskId || ''));
    if(!state || state.published) return;
    state.published = true;
    markHandled(taskId);
    publishResult(taskId, {kind: 'video', status: 'succeeded', result: result || {}});
  }

  function maybePublishVideoFailed(taskId, message, taskData){
    const state = videoPublishState.get(String(taskId || ''));
    if(!state || state.published) return;
    state.published = true;
    markHandled(taskId);
    publishResult(taskId, {kind: 'video', status: 'failed', error: String(message || ''), taskData: taskData || {}});
  }

  // === Result publishing / consumption ====================================

  const handledLocally = new Map(); // taskId -> handledAt

  function markHandled(taskId){
    handledLocally.set(String(taskId || ''), safeNow());
    if(handledLocally.size > 512){
      const cutoff = safeNow() - RESULT_TTL_MS;
      handledLocally.forEach((ts, k) => { if(ts < cutoff) handledLocally.delete(k); });
    }
  }
  function wasHandled(taskId){
    const ts = handledLocally.get(String(taskId || ''));
    if(!ts) return false;
    return safeNow() - ts <= RESULT_TTL_MS;
  }

  const channel = (() => {
    try { return typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null; }
    catch(err) { debug('BroadcastChannel unavailable', err); return null; }
  })();

  function publishResult(taskId, payload){
    const key = resultKey(taskId);
    const record = {taskId, ...payload, at: safeNow()};
    writeJson(key, record);
    try { channel?.postMessage(record); } catch(err) { debug('postMessage failed', err); }
    setTimeout(() => {
      const still = readJson(key);
      if(!still) return;
      if(safeNow() - Number(still.at || 0) >= RESULT_TTL_MS) removeKey(key);
    }, RESULT_TTL_MS + 250);
  }

  function applyResult(record){
    if(!record || !record.taskId) return;
    const taskId = String(record.taskId);
    if(wasHandled(taskId)) return;
    markHandled(taskId);
    try {
      const complete = record.kind === 'video' ? window.completeCanvasVideoTask : window.completeCanvasImageTask;
      const fail = record.kind === 'video' ? window.failCanvasVideoTask : window.failCanvasImageTask;
      if(record.status === 'succeeded' && typeof complete === 'function'){
        // Bypass the broker wrapper via the __broker_bypass token so this
        // realm's local completeCanvasImageTask doesn't re-broadcast.
        complete(taskId, record.result || {}, {__broker_bypass: true});
      } else if(record.status === 'failed' && typeof fail === 'function'){
        fail(taskId, record.error || 'Canvas generation failed', record.taskData || {});
      } else if(record.status === 'missing'){
        clearPendingTask(taskId, record.error || 'Canvas task missing');
      }
    } catch(err) {
      warn('applyResult failed', err);
    }
  }

  // Listen for results from other realms.
  window.addEventListener('storage', event => {
    if(!event.key || !event.key.startsWith(RESULT_KEY_PREFIX)) return;
    const record = readJson(event.key);
    if(record) applyResult(record);
  });
  try { channel?.addEventListener('message', event => applyResult(event.data)); }
  catch(err) { debug('channel.addEventListener failed', err); }

  // === Boot-time cleanup (P1-A1) ==========================================
  // Reap any expired owner locks or stale result records left over from a
  // previous session that didn't have the beforeunload handler installed
  // (e.g. a hard crash). Cheap: iterates localStorage once.
  function cleanupStaleAtBoot(){
    try {
      const now = safeNow();
      const toRemove = [];
      for(let i = 0; i < localStorage.length; i++){
        const k = localStorage.key(i);
        if(!k) continue;
        if(k.startsWith(OWNER_KEY_PREFIX)){
          const rec = readJson(k);
          if(!rec || Number(rec.expiresAt || 0) <= now) toRemove.push(k);
        } else if(k.startsWith(RESULT_KEY_PREFIX)){
          const rec = readJson(k);
          if(!rec || (now - Number(rec.at || 0)) >= RESULT_TTL_MS) toRemove.push(k);
        }
      }
      toRemove.forEach(removeKey);
      if(toRemove.length) debug('boot cleanup removed', toRemove.length, 'stale keys');
    } catch(err) { debug('boot cleanup failed', err); }
  }

  // === waitForOwnerResult ================================================

  function pendingRowStillExists(taskId){
    try {
      const list = Array.isArray(window.nodes) ? window.nodes : [];
      for(const node of list){
        if(!node || node.type !== 'output') continue;
        const pending = Array.isArray(node._pending) ? node._pending : [];
        for(const item of pending){
          if(String(item?.canvasTaskId || '') === String(taskId || '')) return true;
        }
      }
    } catch(err) { debug('pendingRowStillExists failed', err); }
    return false;
  }

  function isMissingOrExpiredTaskError(err){
    const text = String(err?.message || err || '');
    return /画布任务不存在|任务已过期|后端服务.*重启|任务状态.*丢失|backend restarted|task status was lost|canvas task.*not found|canvas-image-task.*not found|404/i.test(text);
  }

  function clearPendingTask(taskId, message=''){
    const id = String(taskId || '');
    if(!id) return false;
    let changed = false;
    let touchedOut = null;
    let touchedGen = null;
    try {
      const list = Array.isArray(window.nodes) ? window.nodes : [];
      for(const out of list){
        if(!out || out.type !== 'output' || !Array.isArray(out._pending)) continue;
        const before = out._pending;
        let removed = null;
        const next = before.filter(item => {
          if(String(item?.canvasTaskId || '') !== id) return true;
          removed = item;
          return false;
        });
        if(next.length === before.length) continue;
        out._pending = next;
        touchedOut = out;
        changed = true;
        const genId = removed?.run?.node?.id;
        if(genId){
          touchedGen = list.find(node => String(node?.id || '') === String(genId)) || touchedGen;
          if(touchedGen){
            touchedGen.running = false;
            touchedGen.runStatus = '';
            touchedGen.runError = '';
          }
        }
      }
      if(changed){
        try {
          if(typeof window.refreshRunNodes === 'function') window.refreshRunNodes(touchedGen || null, touchedOut || null);
        } catch(err) { debug('refreshRunNodes after clear failed', err); }
        try {
          if(typeof window.scheduleSave === 'function') window.scheduleSave();
        } catch(err) { debug('scheduleSave after clear failed', err); }
        try {
          window.dispatchEvent(new CustomEvent('canvas-ext:pending-task-cleared', {detail:{taskId:id, message:String(message || '')}}));
        } catch(err) { debug('pending clear event failed', err); }
        debug('cleared stale pending task', id, message || '');
      }
    } catch(err) {
      warn('clearPendingTask failed', err);
    }
    return changed;
  }

  async function waitForOwnerResult(taskId){
    while(true){
      const result = readJson(resultKey(taskId));
      if(result){
        applyResult(result);
        return String(result.status || 'succeeded');
      }
      const owner = readJson(ownerKey(taskId));
      if(!owner || Number(owner.expiresAt || 0) <= safeNow()){
        return 'takeover';
      }
      if(!pendingRowStillExists(taskId)) return 'missing';
      try {
        if(ext.workflowCheckpointIsCancelledTask?.(taskId)) return 'missing';
      } catch(err) { debug('cancelled-task check failed', err); }
      await new Promise(res => setTimeout(res, WAIT_POLL_MS));
    }
  }

  // === Static (one-time) install of global function wrappers ==============

  function hasFn(name){
    try { return typeof window[name] === 'function'; } catch(_e) { return false; }
  }

  function installGlobalHooksOnce(){
    if(installGlobalHooksOnce.done) return;
    installGlobalHooksOnce.done = true;

    // completeCanvasImageTask: always installed if the original exists. The
    // wrapper is INSTALLED ONCE (P0-A1). It routes by taskId via publishState
    // instead of relying on closed-over `id` from a per-poll wrap.
    if(hasFn('completeCanvasImageTask')){
      try {
        const originalComplete = window.completeCanvasImageTask;
        window.completeCanvasImageTask = function canvasExtBrokerCompleteCanvasImageTask(tid, result, opts){
          try {
            // opts.__broker_bypass is used by applyResult() when we're re-
            // playing a peer's result locally, to avoid an infinite publish
            // loop.
            if(!(opts && opts.__broker_bypass)){
              maybePublishSucceeded(tid, result);
            }
          } catch(err) { debug('publish-on-complete failed', err); }
          return originalComplete.apply(this, arguments);
        };
      } catch(err) {
        installGlobalHooksOnce.done = false;
        warn('completeCanvasImageTask hook failed', err);
        return;
      }
    }

    if(hasFn('failCanvasImageTask')){
      try {
        const originalFail = window.failCanvasImageTask;
        window.failCanvasImageTask = function canvasExtBrokerFailCanvasImageTask(tid, message, taskData){
          try {
            maybePublishFailed(tid, message, taskData);
          } catch(err) { debug('publish-on-fail failed', err); }
          return originalFail.apply(this, arguments);
        };
      } catch(err) {
        warn('failCanvasImageTask hook failed', err);
      }
    }

    if(hasFn('completeCanvasVideoTask')){
      try {
        const originalComplete = window.completeCanvasVideoTask;
        window.completeCanvasVideoTask = function canvasExtBrokerCompleteCanvasVideoTask(tid, result, opts){
          try {
            if(!(opts && opts.__broker_bypass)) maybePublishVideoSucceeded(tid, result);
          } catch(err) { debug('publish-on-video-complete failed', err); }
          return originalComplete.apply(this, arguments);
        };
      } catch(err) {
        warn('completeCanvasVideoTask hook failed', err);
      }
    }

    if(hasFn('failCanvasVideoTask')){
      try {
        const originalFail = window.failCanvasVideoTask;
        window.failCanvasVideoTask = function canvasExtBrokerFailCanvasVideoTask(tid, message, taskData){
          try {
            maybePublishVideoFailed(tid, message, taskData);
          } catch(err) { debug('publish-on-video-fail failed', err); }
          return originalFail.apply(this, arguments);
        };
      } catch(err) {
        warn('failCanvasVideoTask hook failed', err);
      }
    }
  }

  function installPollPatch(){
    if(installPollPatch.done || !hasFn('pollCanvasImageTask')) return;
    installPollPatch.done = true;
    try {
      const original = window.pollCanvasImageTask;
      window.pollCanvasImageTask = async function canvasExtBrokeredPollCanvasImageTask(taskId, options={}){
        const id = String(taskId || '');
        if(!id) return original.apply(this, arguments);

        try {
          if(ext.workflowCheckpointIsCancelledTask?.(id)){
            releaseOwner(id);
            return 'missing';
          }
        } catch(err) { debug('cancelled-task check failed', err); }

        // Cached result already available (peer finished before we polled)?
        const cached = readJson(resultKey(id));
        if(cached && safeNow() - Number(cached.at || 0) < RESULT_TTL_MS){
          applyResult(cached);
          return String(cached.status || 'succeeded');
        }

        // Try to become owner. Loop so a stolen ownership (rare) can retry.
        while(true){
          if(tryAcquireOwner(id)){
            const heartbeat = setInterval(() => refreshOwner(id), OWNER_HEARTBEAT_MS);
            beginPublish(id);
            try {
              const status = await original.call(this, taskId, options);
              return status;
            } catch(err) {
              if(isMissingOrExpiredTaskError(err)){
                clearPendingTask(id, err?.message || err);
                markHandled(id);
                publishResult(id, {status: 'missing', error: String(err?.message || err || '')});
                return 'missing';
              }
              throw err;
            } finally {
              clearInterval(heartbeat);
              endPublish(id);
              releaseOwner(id);
            }
          }

          const outcome = await waitForOwnerResult(id);
          if(outcome === 'takeover') continue;
          return outcome;
        }
      };
    } catch(err) {
      installPollPatch.done = false;
      warn('pollCanvasImageTask patch failed', err);
    }
  }

  function installVideoPollPatch(){
    if(installVideoPollPatch.done || !hasFn('pollCanvasVideoTask')) return;
    installVideoPollPatch.done = true;
    try {
      const original = window.pollCanvasVideoTask;
      window.pollCanvasVideoTask = async function canvasExtBrokeredPollCanvasVideoTask(taskId, options={}){
        const id = String(taskId || '');
        if(!id) return original.apply(this, arguments);

        const cached = readJson(resultKey(id));
        if(cached && safeNow() - Number(cached.at || 0) < RESULT_TTL_MS){
          applyResult(cached);
          return String(cached.status || 'succeeded');
        }

        while(true){
          if(tryAcquireOwner(id)){
            const heartbeat = setInterval(() => refreshOwner(id), OWNER_HEARTBEAT_MS);
            beginVideoPublish(id);
            try {
              return await original.call(this, taskId, options);
            } finally {
              clearInterval(heartbeat);
              endVideoPublish(id);
              releaseOwner(id);
            }
          }
          const outcome = await waitForOwnerResult(id);
          if(outcome === 'takeover') continue;
          return outcome;
        }
      };
    } catch(err) {
      installVideoPollPatch.done = false;
      warn('pollCanvasVideoTask patch failed', err);
    }
  }

  function boot(){
    cleanupStaleAtBoot.done || (cleanupStaleAtBoot(), cleanupStaleAtBoot.done = true);
    // Install static complete/fail hooks BEFORE the poll patch so any
    // completion that fires during boot is already routed correctly.
    installGlobalHooksOnce();
    installPollPatch();
    installVideoPollPatch();
  }

  window.addEventListener('beforeunload', () => {
    const me = realmId();
    try {
      for(let i = localStorage.length - 1; i >= 0; i--){
        const k = localStorage.key(i);
        if(!k || !k.startsWith(OWNER_KEY_PREFIX)) continue;
        const rec = readJson(k);
        if(rec && String(rec.owner || '') === me) removeKey(k);
      }
    } catch(err) { debug('beforeunload cleanup failed', err); }
  });

  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  setTimeout(boot, 400);
  setTimeout(boot, 1500);
  setTimeout(boot, 3000);
  setTimeout(boot, 5000);
})();
