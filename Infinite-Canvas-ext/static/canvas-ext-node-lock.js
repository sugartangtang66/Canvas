(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.nodeLockPatched) return;
  ext.nodeLockPatched = true;

  const STORE_KEY = 'canvas_ext_node_locks_v1';
  const WORKFLOW_STORE_KEY = 'canvas_ext_workflow_locks_v1';
  const OWNER_KEY = 'canvas_ext_node_lock_owner_v1';
  const LOCK_TTL_MS = 120000;
  const WORKFLOW_LOCK_TTL_MS = 300000;
  const HEARTBEAT_MS = 12000;
  const LOCKED_MESSAGE = 'Node generation is already running; duplicate submit blocked.';
  const heldLocks = new Map();
  const heldWorkflowLocks = new Map();
  const submitMetaStack = [];

  function safeNow(){
    return Date.now();
  }

  function ownerId(){
    if(!ext.state) ext.state = {};
    if(ext.state.nodeLockOwner) return ext.state.nodeLockOwner;
    let tabId = '';
    try {
      tabId = sessionStorage.getItem(OWNER_KEY) || '';
      if(!tabId){
        tabId = `tab_${safeNow()}_${Math.random().toString(36).slice(2)}`;
        sessionStorage.setItem(OWNER_KEY, tabId);
      }
    } catch(_e) {
      tabId = `tab_${safeNow()}_${Math.random().toString(36).slice(2)}`;
    }
    // The tab id is shared with same-tab iframes. Add a per-realm suffix so a
    // hidden runner iframe cannot re-enter the foreground page's workflow lock.
    ext.state.nodeLockOwner = `${tabId}:realm_${safeNow()}_${Math.random().toString(36).slice(2)}`;
    return ext.state.nodeLockOwner;
  }

  function readStore(){
    try {
      const raw = localStorage.getItem(STORE_KEY);
      const data = raw ? JSON.parse(raw) : {};
      return data && typeof data === 'object' ? data : {};
    } catch(_e) {
      return {};
    }
  }

  function writeStore(store){
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(store || {}));
    } catch(err) {
      console.warn('[canvas-ext] node lock write failed', err);
    }
  }

  function cleanupStore(store, now=safeNow()){
    let changed = false;
    Object.entries(store || {}).forEach(([key, lock]) => {
      if(!lock || Number(lock.expiresAt || 0) <= now){
        delete store[key];
        changed = true;
      }
    });
    return changed;
  }

  function lockKey(canvasId, nodeId){
    const cid = String(canvasId || '').trim();
    const nid = String(nodeId || '').trim();
    return cid && nid ? `${cid}::${nid}` : '';
  }

  function workflowLockKey(canvasId, targetId){
    const cid = String(canvasId || '').trim();
    const tid = String(targetId || '').trim();
    return cid && tid ? `${cid}::${tid}` : '';
  }

  function getCanvas(){
    try { return canvas || null; } catch(_e){ return null; }
  }

  function getNodes(){
    try { return Array.isArray(nodes) ? nodes : []; } catch(_e){ return []; }
  }

  function getConnections(){
    try { return Array.isArray(connections) ? connections : []; } catch(_e){ return []; }
  }

  function getNode(nodeId){
    return getNodes().find(node => String(node?.id || '') === String(nodeId || '')) || null;
  }

  function currentCanvasId(){
    const current = getCanvas();
    if(current?.id) return String(current.id);
    try { return new URLSearchParams(location.search).get('id') || ''; }
    catch(_e){ return ''; }
  }

  function hasFn(name){
    try { return typeof window[name] === 'function' || typeof eval(name) === 'function'; }
    catch(_e){ return false; }
  }

  function callFn(name, args){
    const fn = window[name] || eval(name);
    return fn.apply(window, args || []);
  }

  function setStatusText(text){
    try {
      if(typeof setStatus === 'function') setStatus(text);
      else ext.toast?.(text);
    } catch(_e){}
  }

  function refreshNode(nodeId){
    try {
      if(typeof refreshNodes === 'function') refreshNodes([nodeId]);
    } catch(_e){}
  }

  function scheduleSaveSafe(){
    try {
      if(typeof scheduleSave === 'function') scheduleSave();
    } catch(_e){}
  }

  function refreshPendingTasksSafe(){
    try {
      if(typeof resumeCanvasImageTasks === 'function') resumeCanvasImageTasks();
    } catch(_e){}
  }

  function outputUrlValueExt(item){
    if(!item) return '';
    if(typeof item === 'string') return item;
    return String(item.url || item.path || item.src || item.uri || '').trim();
  }

  function outputIdsForNode(nodeId){
    const id = String(nodeId || '');
    return new Set(getConnections()
      .filter(conn => String(conn?.from || '') === id)
      .map(conn => String(conn?.to || ''))
      .filter(Boolean));
  }

  function pendingBelongsToNode(pending, nodeId, outputIdSet){
    const id = String(nodeId || '');
    if(!pending || !id) return false;
    const runNodeId = String(
      pending?.run?.node?.id
      || pending?.run?.nodeId
      || pending?.node_id
      || pending?.nodeId
      || ''
    );
    if(runNodeId === id) return true;
    if(runNodeId) return false;
    return Boolean(outputIdSet?.has?.(String(pending?.outputId || pending?.outId || '')));
  }

  function activePendingRecord(nodeId){
    const outputIdSet = outputIdsForNode(nodeId);
    for(const out of getNodes().filter(node => node?.type === 'output')){
      const outMatchesNode = outputIdSet.has(String(out?.id || ''));
      for(const pending of out._pending || []){
        if(!pending || pending.failed || String(pending.canvasTaskStatus || '') === 'failed') continue;
        if(pendingBelongsToNode(pending, nodeId, outputIdSet) || (!pending?.run?.node?.id && outMatchesNode)){
          return {outId:String(out.id || ''), pendingId:String(pending.id || ''), pending};
        }
      }
    }
    return null;
  }

  function hasActivePending(nodeId){
    return Boolean(activePendingRecord(nodeId));
  }

  function acquireNodeLock(canvasId, nodeId, meta={}){
    const key = lockKey(canvasId, nodeId);
    if(!key) return {ok:false, reason:'missing-key'};
    const now = safeNow();
    const store = readStore();
    const hadExpired = cleanupStore(store, now);
    const existing = store[key];
    if(existing && Number(existing.expiresAt || 0) > now){
      if(hadExpired) writeStore(store);
      return {ok:false, reason:'locked', key, lock:existing};
    }
    const token = `lock_${now}_${Math.random().toString(36).slice(2)}`;
    const lock = {
      key,
      token,
      owner:ownerId(),
      canvasId:String(canvasId || ''),
      nodeId:String(nodeId || ''),
      targetId:String(meta.targetId || ''),
      mode:String(meta.mode || ''),
      startedAt:now,
      updatedAt:now,
      expiresAt:now + LOCK_TTL_MS
    };
    store[key] = lock;
    writeStore(store);
    const verify = readStore()[key];
    if(!verify || verify.token !== token){
      return {ok:false, reason:'race', key, lock:verify || null};
    }
    return {ok:true, key, lock};
  }

  function readWorkflowStore(){
    try {
      const raw = localStorage.getItem(WORKFLOW_STORE_KEY);
      const data = raw ? JSON.parse(raw) : {};
      return data && typeof data === 'object' ? data : {};
    } catch(_e) {
      return {};
    }
  }

  function writeWorkflowStore(store){
    try {
      localStorage.setItem(WORKFLOW_STORE_KEY, JSON.stringify(store || {}));
    } catch(err) {
      console.warn('[canvas-ext] workflow lock write failed', err);
    }
  }

  function cleanupWorkflowStore(store, now=safeNow()){
    let changed = false;
    Object.entries(store || {}).forEach(([key, lock]) => {
      if(!lock || Number(lock.expiresAt || 0) <= now){
        delete store[key];
        changed = true;
      }
    });
    return changed;
  }

  function workflowLockRecord(canvasId, targetId){
    const key = workflowLockKey(canvasId, targetId);
    if(!key) return null;
    const now = safeNow();
    const store = readWorkflowStore();
    const changed = cleanupWorkflowStore(store, now);
    if(changed) writeWorkflowStore(store);
    const lock = store[key];
    return lock && Number(lock.expiresAt || 0) > now ? lock : null;
  }

  function acquireWorkflowLock(canvasId, targetId, meta={}){
    const key = workflowLockKey(canvasId, targetId);
    if(!key) return {ok:false, reason:'missing-key'};
    const now = safeNow();
    const store = readWorkflowStore();
    const hadExpired = cleanupWorkflowStore(store, now);
    const existing = store[key];
    const currentOwner = ownerId();
    if(existing && Number(existing.expiresAt || 0) > now){
      if(existing.owner === currentOwner){
        existing.updatedAt = now;
        existing.expiresAt = now + WORKFLOW_LOCK_TTL_MS;
        store[key] = existing;
        writeWorkflowStore(store);
        return {ok:true, key, lock:{...existing, reentrant:true}};
      }
      if(hadExpired) writeWorkflowStore(store);
      return {ok:false, reason:'locked', key, lock:existing};
    }
    const token = `workflow_${now}_${Math.random().toString(36).slice(2)}`;
    const lock = {
      key,
      token,
      owner:currentOwner,
      canvasId:String(canvasId || ''),
      targetId:String(targetId || ''),
      mode:String(meta.mode || ''),
      startedAt:now,
      updatedAt:now,
      expiresAt:now + WORKFLOW_LOCK_TTL_MS
    };
    store[key] = lock;
    writeWorkflowStore(store);
    const verify = readWorkflowStore()[key];
    if(!verify || verify.token !== token){
      return {ok:false, reason:'race', key, lock:verify || null};
    }
    return {ok:true, key, lock};
  }

  function refreshWorkflowLock(lock){
    if(!lock?.key || !lock?.token) return false;
    const store = readWorkflowStore();
    const current = store[lock.key];
    if(!current || current.token !== lock.token) return false;
    const now = safeNow();
    store[lock.key] = {
      ...current,
      updatedAt:now,
      expiresAt:now + WORKFLOW_LOCK_TTL_MS
    };
    writeWorkflowStore(store);
    return true;
  }

  function releaseWorkflowLock(lock){
    if(!lock?.key || !lock?.token || lock.reentrant) return false;
    const store = readWorkflowStore();
    const current = store[lock.key];
    if(!current || current.token !== lock.token) return false;
    delete store[lock.key];
    writeWorkflowStore(store);
    return true;
  }

  function workflowLockError(lock){
    const err = new Error(LOCKED_MESSAGE);
    err.canvasExtWorkflowLocked = true;
    err.lock = lock || null;
    return err;
  }

  function refreshNodeLock(lock){
    if(!lock?.key || !lock?.token) return false;
    const store = readStore();
    const current = store[lock.key];
    if(!current || current.token !== lock.token) return false;
    const now = safeNow();
    store[lock.key] = {
      ...current,
      updatedAt:now,
      expiresAt:now + LOCK_TTL_MS
    };
    writeStore(store);
    return true;
  }

  function releaseNodeLock(lock){
    if(!lock?.key || !lock?.token) return false;
    const store = readStore();
    const current = store[lock.key];
    if(!current || current.token !== lock.token) return false;
    delete store[lock.key];
    writeStore(store);
    return true;
  }

  function nodeLockRecord(canvasId, nodeId){
    const key = lockKey(canvasId, nodeId);
    if(!key) return null;
    const now = safeNow();
    const store = readStore();
    const changed = cleanupStore(store, now);
    if(changed) writeStore(store);
    const lock = store[key];
    return lock && Number(lock.expiresAt || 0) > now ? lock : null;
  }

  function hasActiveNodeLock(canvasId, nodeId){
    return Boolean(nodeLockRecord(canvasId, nodeId) || activePendingRecord(nodeId));
  }

  function duplicateLockError(lock){
    const err = new Error(LOCKED_MESSAGE);
    err.canvasExtNodeLocked = true;
    err.lock = lock || null;
    return err;
  }

  async function withNodeLock(canvasId, nodeId, meta, fn){
    const acquired = acquireNodeLock(canvasId, nodeId, meta);
    if(!acquired.ok) throw duplicateLockError(acquired.lock);
    const lock = acquired.lock;
    heldLocks.set(lock.key, lock);
    const heartbeat = setInterval(() => refreshNodeLock(lock), HEARTBEAT_MS);
    try {
      return await fn(lock);
    } finally {
      clearInterval(heartbeat);
      heldLocks.delete(lock.key);
      releaseNodeLock(lock);
    }
  }

  async function withWorkflowLock(canvasId, targetId, meta, fn){
    const acquired = acquireWorkflowLock(canvasId, targetId, meta);
    if(!acquired.ok) throw workflowLockError(acquired.lock);
    const lock = acquired.lock;
    if(!lock.reentrant) heldWorkflowLocks.set(lock.key, lock);
    const heartbeat = setInterval(() => refreshWorkflowLock(lock), HEARTBEAT_MS);
    try {
      return await fn(lock);
    } finally {
      clearInterval(heartbeat);
      if(!lock.reentrant) heldWorkflowLocks.delete(lock.key);
      releaseWorkflowLock(lock);
    }
  }

  function activeSubmitMetaForPayload(payload={}){
    for(let i = submitMetaStack.length - 1; i >= 0; i--){
      const meta = submitMetaStack[i];
      const node = getNode(meta?.nodeId);
      if(!node) continue;
      const provider = String(payload.provider_id || '');
      const model = String(payload.model || '');
      const nodeProvider = String(node.apiProvider || 'comfly');
      const nodeModel = String(node.model || '');
      if(provider && nodeProvider && provider !== nodeProvider) continue;
      if(model && nodeModel && model !== nodeModel) continue;
      return meta;
    }
    return submitMetaStack[submitMetaStack.length - 1] || null;
  }

  // Shared helper: derive submit context headers from the current
  // submitMetaStack + node's provider/model, then delegate to a task-creating
  // fetch. Used by both createCanvasImageTask and createCanvasComfyTask
  // patches so backend canvas_task_guard sees identical context for dedup.
  function buildSubmitHeaders(payload){
    const meta = activeSubmitMetaForPayload(payload || {});
    const headers = {'Content-Type':'application/json'};
    if(meta){
      const cascadeSubmit = Boolean(meta.targetId);
      if(cascadeSubmit) meta.submitOrdinal = 1;
      else meta.submitOrdinal = Number(meta.submitOrdinal || 0) + 1;
      const outputIds = [...outputIdsForNode(meta.nodeId)];
      headers['X-Canvas-Id'] = String(meta.canvasId || currentCanvasId() || '');
      headers['X-Canvas-Node-Id'] = String(meta.nodeId || '');
      headers['X-Canvas-Target-Id'] = String(meta.targetId || '');
      headers['X-Canvas-Submit-Ordinal'] = String(meta.submitOrdinal || 1);
      headers['X-Canvas-Output-Ids'] = outputIds.join(',');
      try {
        const current = getCanvas();
        if(current?.client_id) headers['X-Canvas-Client-Id'] = String(current.client_id);
      } catch(_e){}
      try {
        if(typeof ext.batchRunnerBuildSubmitHeaders === 'function'){
          ext.batchRunnerBuildSubmitHeaders(headers, payload || {}, meta);
        }
      } catch(err) {
        console.warn('[canvas-ext] batch runner submit headers failed', err);
      }
    }
    return headers;
  }

  function guardedRunContext(targetId, opts={}){
    return Boolean(targetId || opts?.cascade || ext.state?.batchRunnerActiveSubmit);
  }

  async function withSubmitMetaOnly(meta, fn){
    submitMetaStack.push(meta);
    try {
      return await fn();
    } finally {
      const index = submitMetaStack.indexOf(meta);
      if(index >= 0) submitMetaStack.splice(index, 1);
    }
  }

  function installCreateCanvasComfyTaskPatch(){
    if(installCreateCanvasComfyTaskPatch.done || !hasFn('createCanvasComfyTask') || !hasFn('cascadeFetch')) return;
    installCreateCanvasComfyTaskPatch.done = true;
    try {
      createCanvasComfyTask = async function canvasExtCreateCanvasComfyTask(payload, options={}){
        const headers = buildSubmitHeaders(payload || {});
        const res = await cascadeFetch('/api/canvas-comfy-tasks', {
          method:'POST',
          headers,
          body:JSON.stringify(payload || {})
        }, options);
        if(!res.ok){
          let message = 'Comfy generation failed';
          try {
            if(typeof responseErrorMessage === 'function'){
              message = await responseErrorMessage(res, typeof tr === 'function' ? tr('canvas.comfyGenerate') : message);
            } else {
              message = await res.text();
            }
          } catch(_e){}
          throw new Error(message || 'Comfy generation failed');
        }
        return res.json();
      };
    } catch(err) {
      installCreateCanvasComfyTaskPatch.done = false;
      console.warn('[canvas-ext] createCanvasComfyTask patch failed', err);
    }
  }

  function installCreateCanvasImageTaskPatch(){
    if(installCreateCanvasImageTaskPatch.done || !hasFn('createCanvasImageTask') || !hasFn('cascadeFetch')) return;
    installCreateCanvasImageTaskPatch.done = true;
    try {
      createCanvasImageTask = async function canvasExtCreateCanvasImageTask(payload, options={}){
        const headers = buildSubmitHeaders(payload || {});
        const res = await cascadeFetch('/api/canvas-image-tasks', {
          method:'POST',
          headers,
          body:JSON.stringify(payload || {})
        }, options);
        if(!res.ok){
          let message = 'Image generation failed';
          try {
            if(typeof responseErrorMessage === 'function'){
              message = await responseErrorMessage(res, typeof tr === 'function' ? tr('canvas.generationFailed') : message);
            } else {
              message = await res.text();
            }
          } catch(_e){}
          throw new Error(message || 'Image generation failed');
        }
        return res.json();
      };
    } catch(err) {
      installCreateCanvasImageTaskPatch.done = false;
      console.warn('[canvas-ext] createCanvasImageTask patch failed', err);
    }
  }

  function removeDuplicatePendingForTask(taskId){
    const id = String(taskId || '');
    if(!id) return false;
    let changed = false;
    getNodes().filter(node => node?.type === 'output').forEach(out => {
      const pending = Array.isArray(out._pending) ? out._pending : [];
      const next = pending.filter(item => {
        if(String(item?.canvasTaskId || '') !== id) return true;
        changed = true;
        return false;
      });
      if(next.length !== pending.length) out._pending = next;
    });
    return changed;
  }

  function installOutputDedupePatch(){
    if(installOutputDedupePatch.done || !hasFn('appendOutputImages')) return;
    installOutputDedupePatch.done = true;
    try {
      const originalAppend = eval('appendOutputImages');
      appendOutputImages = function canvasExtAppendOutputImages(out, images, compareRef, metas=[], layout=null){
        if(!out || !Array.isArray(images) || !images.length || layout?.type === 'grid-split'){
          return originalAppend.apply(this, arguments);
        }
        const existing = new Set((out.images || []).map(outputUrlValueExt).filter(Boolean));
        const filtered = [];
        const filteredMetas = [];
        images.forEach((item, index) => {
          const url = outputUrlValueExt(item);
          if(!url || existing.has(url)) return;
          existing.add(url);
          filtered.push(item);
          filteredMetas.push((Array.isArray(metas) ? metas[index] : null) || (Array.isArray(metas) ? metas[0] : null) || {});
        });
        if(!filtered.length) return;
        return originalAppend.call(this, out, filtered, compareRef, filteredMetas, layout);
      };
    } catch(err) {
      installOutputDedupePatch.done = false;
      console.warn('[canvas-ext] output dedupe patch failed', err);
    }
  }

  function installCompleteTaskDedupePatch(){
    if(installCompleteTaskDedupePatch.done || !hasFn('completeCanvasImageTask')) return;
    installCompleteTaskDedupePatch.done = true;
    try {
      const originalComplete = eval('completeCanvasImageTask');
      completeCanvasImageTask = function canvasExtCompleteCanvasImageTask(taskId, result){
        const pendingOwner = findPendingTargetForTask(taskId);
        const pendingNodeId = findPendingNodeForTask(taskId);
        // P0-1 gate: if user stopped the cascade or the checkpoint layer already
        // marked this task cancelled, drop the late server response instead of
        // appending images to the output node. Also drop the pending row so
        // resumeCanvasImageTasks doesn't re-poll it.
        try {
          if(ext.workflowCheckpointIsCancelledTask?.(taskId)){
            removeDuplicatePendingForTask(taskId);
            return null;
          }
          const owner = pendingOwner;
          if(owner && ext.workflowCheckpointStopped?.(owner)){
            removeDuplicatePendingForTask(taskId);
            return null;
          }
        } catch(_err) { /* fall through to original behavior on any failure */ }
        const ret = originalComplete.apply(this, arguments);
        if(removeDuplicatePendingForTask(taskId)){
          scheduleSaveSafe();
        }
        // Event-driven advance for waiting_pending state (fix #2 / P1-2):
        // pending completion is the natural trigger for the checkpoint state
        // machine to move to the next node. Doing it here removes the need for
        // the 350ms setTimeout self-loop in trackCheckpointCascadePromise.
        try {
          if(hasFn('advanceCheckpointCascadeAfterPendingSuccess')){
            if(pendingOwner) callFn('advanceCheckpointCascadeAfterPendingSuccess', [pendingOwner, pendingNodeId]);
          }
        } catch(_err) {}
        return ret;
      };
    } catch(err) {
      installCompleteTaskDedupePatch.done = false;
      console.warn('[canvas-ext] complete task dedupe patch failed', err);
    }
  }

  function findPendingTargetForTask(taskId){
    const id = String(taskId || '');
    if(!id) return '';
    const outputs = getNodes().filter(node => node?.type === 'output');
    for(const out of outputs){
      const pending = Array.isArray(out._pending) ? out._pending : [];
      for(const item of pending){
        if(String(item?.canvasTaskId || '') === id){
          return String(item?.cascadeTargetId || '');
        }
      }
    }
    return '';
  }

  function findPendingNodeForTask(taskId){
    const id = String(taskId || '');
    if(!id) return '';
    const outputs = getNodes().filter(node => node?.type === 'output');
    for(const out of outputs){
      const pending = Array.isArray(out._pending) ? out._pending : [];
      for(const item of pending){
        if(String(item?.canvasTaskId || '') === id){
          return String(item?.run?.node?.id || item?.node_id || item?.nodeId || '');
        }
      }
    }
    return '';
  }

  function installRunGeneratorPatch(){
    if(installRunGeneratorPatch.done || !hasFn('runGenerator')) return;
    installRunGeneratorPatch.done = true;
    try {
      const original = eval('runGenerator');
      runGenerator = async function canvasExtLockedRunGenerator(genId, opts={}){
        const nodeId = String(genId || '');
        const node = getNode(nodeId);
        if(!node || node.type !== 'generator'){
          return original.apply(this, arguments);
        }
        const canvasId = currentCanvasId();
        const targetId = String(opts?.cascadeTargetId || opts?.targetId || '');
        const mode = opts?.cascade ? 'cascade' : 'manual';
        if(!guardedRunContext(targetId, opts)){
          const submitMeta = {canvasId, nodeId, targetId:'', mode:'manual', submitOrdinal:0};
          return withSubmitMetaOnly(submitMeta, () => original.apply(this, arguments));
        }
        const existingLock = nodeLockRecord(canvasId, nodeId);
        const existingPending = activePendingRecord(nodeId);
        if(existingLock || existingPending){
          const lock = existingLock || {pending:true, ...existingPending};
          refreshPendingTasksSafe();
          setStatusText(LOCKED_MESSAGE);
          node.running = true;
          node.runStatus = node.runStatus || 'running';
          refreshNode(nodeId);
          if(opts?.cascade){
            throw duplicateLockError(lock);
          }
          return null;
        }
        return withNodeLock(canvasId, nodeId, {targetId, mode}, async () => {
          const submitMeta = {canvasId, nodeId, targetId, mode, submitOrdinal:0};
          submitMetaStack.push(submitMeta);
          try {
            return await original.apply(this, arguments);
          } finally {
            const index = submitMetaStack.indexOf(submitMeta);
            if(index >= 0) submitMetaStack.splice(index, 1);
            if(node.runStatus === 'running') node.runStatus = '';
            node.running = false;
            refreshNode(nodeId);
            scheduleSaveSafe();
          }
        });
      };
    } catch(err) {
      installRunGeneratorPatch.done = false;
      console.warn('[canvas-ext] node lock runGenerator patch failed', err);
    }
  }

  // Generic patch for other run<Kind>Node functions (msgen / comfy /
  // ltxDirector / llm / video / rh). Same behavior as runGenerator:
  //   - if the node is already running/pending, block the duplicate submit
  //     (throw in cascade so the checkpoint layer can react properly, else
  //     no-op with a status hint).
  //   - otherwise take the cross-tab workflow node lock, push submit meta
  //     (so createCanvasImageTask can tag headers), and delegate.
  // This closes P1-4 on the frontend for every node kind that participates
  // in one-click-run.
  function installGenericNodeLockPatch(fnName, expectedType){
    const flagKey = `_installed_${fnName}`;
    if(installGenericNodeLockPatch[flagKey] || !hasFn(fnName)) return;
    installGenericNodeLockPatch[flagKey] = true;
    try {
      const original = eval(fnName);
      const wrapped = async function canvasExtLockedGenericRun(nodeIdArg, opts={}){
        const nodeId = String(nodeIdArg || '');
        const node = getNode(nodeId);
        // If the node type doesn't match (some upstream funcs are shared),
        // just pass through -- don't lock unrelated calls.
        if(!node || (expectedType && node.type !== expectedType)){
          return original.apply(this, arguments);
        }
        const canvasId = currentCanvasId();
        const targetId = String(opts?.cascadeTargetId || opts?.targetId || '');
        const mode = opts?.cascade ? 'cascade' : 'manual';
        if(!guardedRunContext(targetId, opts)){
          const submitMeta = {canvasId, nodeId, targetId:'', mode:'manual', submitOrdinal:0, nodeType:String(node.type || '')};
          return withSubmitMetaOnly(submitMeta, () => original.apply(this, arguments));
        }
        const existingLock = nodeLockRecord(canvasId, nodeId);
        const existingPending = activePendingRecord(nodeId);
        if(existingLock || existingPending){
          const lock = existingLock || {pending:true, ...existingPending};
          refreshPendingTasksSafe();
          setStatusText(LOCKED_MESSAGE);
          node.running = true;
          node.runStatus = node.runStatus || 'running';
          refreshNode(nodeId);
          if(opts?.cascade){
            throw duplicateLockError(lock);
          }
          return null;
        }
        return withNodeLock(canvasId, nodeId, {targetId, mode}, async () => {
          const submitMeta = {canvasId, nodeId, targetId, mode, submitOrdinal:0, nodeType:String(node.type || '')};
          submitMetaStack.push(submitMeta);
          try {
            return await original.apply(this, arguments);
          } finally {
            const idx = submitMetaStack.indexOf(submitMeta);
            if(idx >= 0) submitMetaStack.splice(idx, 1);
            if(node.runStatus === 'running') node.runStatus = '';
            node.running = false;
            refreshNode(nodeId);
            scheduleSaveSafe();
          }
        });
      };
      // Replace both the module-visible identifier (via eval) and window.*.
      try { eval(`${fnName} = wrapped`); } catch(_e) {}
      window[fnName] = wrapped;
    } catch(err) {
      installGenericNodeLockPatch[flagKey] = false;
      console.warn(`[canvas-ext] node lock ${fnName} patch failed`, err);
    }
  }

  function installAllGenericNodeLockPatches(){
    installGenericNodeLockPatch('runMsGenNode', 'msgen');
    installGenericNodeLockPatch('runComfyNode', 'comfy');
    installGenericNodeLockPatch('runLTXDirectorNode', 'ltxDirector');
    installGenericNodeLockPatch('runLLMNode', 'llm');
    installGenericNodeLockPatch('runVideoNode', 'video');
    installGenericNodeLockPatch('runRhNode', 'rh');
  }

  ext.nodeLockKey = lockKey;
  ext.nodeLockRecord = nodeLockRecord;
  ext.nodePendingRecord = activePendingRecord;
  ext.nodeHasActivePending = hasActivePending;
  ext.resumePendingTasks = refreshPendingTasksSafe;
  ext.isNodeLocked = hasActiveNodeLock;
  ext.acquireNodeLock = acquireNodeLock;
  ext.releaseNodeLock = releaseNodeLock;
  ext.refreshNodeLock = refreshNodeLock;
  ext.withNodeLock = withNodeLock;
  ext.isNodeLockError = err => Boolean(err?.canvasExtNodeLocked);
  ext.workflowLockKey = workflowLockKey;
  ext.workflowLockRecord = workflowLockRecord;
  ext.isWorkflowLocked = (canvasId, targetId) => Boolean(workflowLockRecord(canvasId, targetId));
  ext.acquireWorkflowLock = acquireWorkflowLock;
  ext.releaseWorkflowLock = releaseWorkflowLock;
  ext.refreshWorkflowLock = refreshWorkflowLock;
  ext.withWorkflowLock = withWorkflowLock;
  ext.isWorkflowLockError = err => Boolean(err?.canvasExtWorkflowLocked);

  function boot(){
    installCreateCanvasImageTaskPatch();
    installCreateCanvasComfyTaskPatch();
    installOutputDedupePatch();
    installCompleteTaskDedupePatch();
    installRunGeneratorPatch();
    // P1-4: extend lock coverage to non-generator node kinds that also
    // participate in one-click-run so duplicate-click / cascade re-trigger
    // scenarios don't fan out concurrent submits.
    installAllGenericNodeLockPatches();
  }

  window.addEventListener('beforeunload', () => {
    heldLocks.forEach(lock => releaseNodeLock(lock));
    heldLocks.clear();
    heldWorkflowLocks.forEach(lock => releaseWorkflowLock(lock));
    heldWorkflowLocks.clear();
  });

  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  setTimeout(boot, 500);
  setTimeout(boot, 1500);
  setTimeout(boot, 3000);
  setTimeout(boot, 5000);
})();
