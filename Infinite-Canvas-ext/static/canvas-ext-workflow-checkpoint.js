(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.workflowCheckpointV2Installed) return;
  ext.workflowCheckpointV2Installed = true;

  const STOP_STORE_KEY = 'canvas_ext_workflow_stops_v2';
  const BG_STORE_KEY = 'canvas_ext_background_runner_v1';
  const RETRY_STATE_KEY = 'canvas_ext_retry_state';
  // P1-6 fix: 12h was way too long. The guard's real job is "don't let a
  // background recover / iframe / other tab restart this workflow right after
  // the user pressed Stop". 10 minutes is enough to cover any in-flight
  // pending / retry / iframe teardown; after that, a stale guard should not
  // block a fresh manual run. Manual re-clicks always clear it via
  // clearStopGuard/hasRecentUserAction anyway.
  const STOP_TTL_MS = 10 * 60 * 1000;
  const USER_ACTION_MS = 1800;

  const activePromises = new Map();
  const userActions = new Map();
  const pendingAdvanceTimers = new Map();
  let latestCheckpointState = null;
  const clearedCheckpointTargets = new Map();

  function now(){ return Date.now(); }

  // Generates a short, monotonic-enough session id used to tie a cascade_resume
  // record to the specific "one-click run" that produced it. Backend and
  // background-runner cross-check this id (P0-4 / P1-3) so a stale iframe or
  // late saveCanvas cannot resurrect a session that the user already stopped
  // or that has already been superseded by a newer run.
  function makeSessionId(){
    try {
      if(typeof crypto !== 'undefined' && crypto.randomUUID) return `ses_${crypto.randomUUID()}`;
    } catch(_err) {}
    return `ses_${now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }

  function getGlobal(name){
    try { return eval(name); }
    catch(_err) { return window[name]; }
  }

  function hasFn(name){
    return typeof getGlobal(name) === 'function';
  }

  function callFn(name, args){
    const fn = getGlobal(name);
    if(typeof fn !== 'function') return undefined;
    return fn.apply(window, args || []);
  }

  function replaceGlobal(name, value){
    window[name] = value;
    try { eval(`${name} = window[${JSON.stringify(name)}]`); }
    catch(_err) {}
  }

  function getCanvas(){
    try { return canvas || null; }
    catch(_err) { return null; }
  }

  function getNodes(){
    try { return Array.isArray(nodes) ? nodes : []; }
    catch(_err) { return []; }
  }

  function getConnections(){
    try { return Array.isArray(connections) ? connections : []; }
    catch(_err) { return []; }
  }

  function getNode(id){
    return getNodes().find(node => String(node?.id || '') === String(id || '')) || null;
  }

  function currentCanvasId(){
    const current = getCanvas();
    if(current?.id) return String(current.id);
    try { return new URLSearchParams(location.search).get('id') || ''; }
    catch(_err) { return ''; }
  }

  function settings(){
    const current = getCanvas();
    if(!current) return {};
    current.settings = current.settings && typeof current.settings === 'object' ? current.settings : {};
    return current.settings;
  }

  function markDirty(){
    try { eval('localCanvasDirty = true'); } catch(_err) {}
  }

  function scheduleSaveSafe(){
    markDirty();
    try {
      if(typeof scheduleSave === 'function') scheduleSave();
    } catch(_err) {}
  }

  async function saveNowSafe(){
    markDirty();
    try {
      if(typeof saveCanvas === 'function') return await saveCanvas();
    } catch(err) {
      console.warn('[canvas-ext] checkpoint save failed', err);
    }
    scheduleSaveSafe();
    return null;
  }

  function setStatusText(text){
    try {
      if(typeof setStatus === 'function') setStatus(text);
      else console.log('[canvas-ext]', text);
    } catch(_err) {}
  }

  function outputUrlValueLocal(item){
    if(!item) return '';
    if(typeof item === 'string') return item;
    return String(item.url || item.path || item.src || item.uri || '').trim();
  }

  function outputKindLocal(item){
    try {
      if(typeof mediaKindForOutputItem === 'function') return mediaKindForOutputItem(item);
    } catch(_err) {}
    return 'image';
  }

  function generatedOutputsForNode(node){
    return (node?.generatedOutputs || []).map(outputUrlValueLocal).filter(Boolean);
  }

  function outputIdsForNode(nodeId){
    const id = String(nodeId || '');
    return new Set(getConnections()
      .filter(conn => String(conn?.from || '') === id)
      .map(conn => String(conn?.to || ''))
      .filter(Boolean));
  }

  function connectedOutputImages(nodeId){
    const outputIds = outputIdsForNode(nodeId);
    const images = [];
    getNodes().forEach(node => {
      if(node?.type !== 'output' || !outputIds.has(String(node.id || ''))) return;
      (node.images || []).forEach(item => {
        const url = outputUrlValueLocal(item);
        if(url) images.push(url);
      });
    });
    return images;
  }

  function outputBaselineForNode(nodeId){
    return connectedOutputImages(nodeId);
  }

  function outputBaselineMap(order){
    const map = {};
    (order || []).forEach(id => {
      map[String(id || '')] = outputBaselineForNode(id);
    });
    return map;
  }

  function nodeHasCompletedOutput(nodeId, state=null){
    const node = getNode(nodeId);
    if(!node) return false;
    if(generatedOutputsForNode(node).length > 0) return true;
    const outputs = connectedOutputImages(nodeId);
    const baseline = state?.output_baseline && Array.isArray(state.output_baseline[String(nodeId || '')])
      ? new Set(state.output_baseline[String(nodeId || '')].map(String))
      : null;
    if(!baseline) return outputs.length > 0;
    return outputs.some(url => url && !baseline.has(String(url)));
  }

  function nodeCompletedInSession(nodeId, state){
    if(completedSet(state).has(String(nodeId || ''))) return true;
    return nodeHasCompletedOutput(nodeId, state);
  }

  function isWorkflowRunnerTarget(targetId){
    return getNode(targetId)?.type === 'workflowRunner';
  }

  function computeOrder(targetId){
    try {
      if(hasFn('computeCascadeOrder')) return callFn('computeCascadeOrder', [targetId]) || [];
    } catch(err) {
      console.warn('[canvas-ext] checkpoint compute order failed', err);
    }
    return [];
  }

  function cascadeUiIds(targetId, order){
    try {
      if(hasFn('cascadeUiNodeIds')) return callFn('cascadeUiNodeIds', [targetId, order]) || [];
    } catch(_err) {}
    return [...new Set([targetId, ...(order || [])].filter(Boolean))];
  }

  function refreshNodesSafe(ids){
    try {
      if(typeof refreshNodes === 'function') refreshNodes((ids || []).filter(Boolean));
    } catch(_err) {}
  }

  function clearNodeState(node, options){
    if(!node) return;
    try {
      if(hasFn('clearCascadeNodeState')) return callFn('clearCascadeNodeState', [node, options || {}]);
    } catch(_err) {}
    node.runStatus = '';
    node._cascadeIdx = '';
    if(!options?.keepError){
      node.runError = '';
      node._cascadeFailed = false;
    }
  }

  function readStopStore(){
    try {
      const data = JSON.parse(localStorage.getItem(STOP_STORE_KEY) || '{}');
      return data && typeof data === 'object' ? data : {};
    } catch(_err) {
      return {};
    }
  }

  function writeStopStore(store){
    try { localStorage.setItem(STOP_STORE_KEY, JSON.stringify(store || {})); }
    catch(_err) {}
  }

  function stopKey(canvasId, targetId){
    const cid = String(canvasId || '').trim();
    const tid = String(targetId || '').trim();
    return cid && tid ? `${cid}::${tid}` : '';
  }

  function cleanupStopStore(store){
    const cutoff = now() - STOP_TTL_MS;
    let changed = false;
    Object.entries(store || {}).forEach(([key, item]) => {
      if(!item || Number(item.stoppedAt || 0) < cutoff){
        delete store[key];
        changed = true;
      }
    });
    return changed;
  }

  function markUserAction(targetId){
    cleanupUserActions();
    const id = String(targetId || '');
    if(id) userActions.set(id, now() + USER_ACTION_MS);
  }

  function hasRecentUserAction(targetId){
    cleanupUserActions();
    const id = String(targetId || '');
    return Boolean(id && Number(userActions.get(id) || 0) > now());
  }

  function clearUserAction(targetId){
    userActions.delete(String(targetId || ''));
  }

  function cleanupUserActions(){
    if(!userActions.size) return;
    const cutoff = now();
    userActions.forEach((expiresAt, key) => {
      if(Number(expiresAt || 0) <= cutoff) userActions.delete(key);
    });
  }

  function markStopGuard(targetId, reason){
    const canvasId = currentCanvasId();
    const key = stopKey(canvasId, targetId);
    if(!key) return null;
    const store = readStopStore();
    cleanupStopStore(store);
    // Capture the session_id from the just-stopped cascade so the backend
    // can refuse to merge back a stale incoming cascade_resume with the same
    // session_id (P0-4 tombstone).
    const state = rawCheckpointState();
    const stateSessionId = state && String(state.target_id || '') === String(targetId || '')
      ? String(state.session_id || '')
      : '';
    store[key] = {
      canvasId,
      targetId:String(targetId || ''),
      stoppedAt:now(),
      reason:String(reason || ''),
      session_id:stateSessionId
    };
    writeStopStore(store);
    const s = settings();
    s.canvas_ext_workflow_stop = s.canvas_ext_workflow_stop && typeof s.canvas_ext_workflow_stop === 'object'
      ? s.canvas_ext_workflow_stop
      : {};
    s.canvas_ext_workflow_stop[String(targetId || '')] = store[key];
    scheduleSaveSafe();
    return store[key];
  }

  function clearStopGuard(targetId){
    const canvasId = currentCanvasId();
    const targetKey = String(targetId || '');
    if(!targetKey) return;
    const key = stopKey(canvasId, targetId);
    if(key){
      const store = readStopStore();
      if(store[key]){
        delete store[key];
        writeStopStore(store);
      }
    }
    const s = settings();
    s.canvas_ext_workflow_stop = s.canvas_ext_workflow_stop && typeof s.canvas_ext_workflow_stop === 'object'
      ? s.canvas_ext_workflow_stop
      : {};
    // Missing keys are ignored by the backend tombstone merge so stale saves
    // cannot accidentally erase a real stop. User-initiated resume needs an
    // explicit clear marker that the backend can compare against stoppedAt.
    s.canvas_ext_workflow_stop[targetKey] = {
      canvasId,
      targetId:targetKey,
      clearedAt:now()
    };
    scheduleSaveSafe();
  }

  function hasStopGuard(targetId){
    const canvasId = currentCanvasId();
    const key = stopKey(canvasId, targetId);
    const store = readStopStore();
    const changed = cleanupStopStore(store);
    if(changed) writeStopStore(store);
    const local = key ? store[key] : null;
    const saved = settings().canvas_ext_workflow_stop?.[String(targetId || '')];
    const candidate = local || saved;
    return Boolean(candidate && now() - Number(candidate.stoppedAt || 0) <= STOP_TTL_MS);
  }

  function clearBackgroundAndRetry(targetId){
    try {
      const raw = localStorage.getItem(BG_STORE_KEY);
      const record = raw ? JSON.parse(raw) : null;
      if(!record || !targetId || String(record.targetId || '') === String(targetId || '')){
        localStorage.removeItem(BG_STORE_KEY);
      }
    } catch(_err) {
      try { localStorage.removeItem(BG_STORE_KEY); } catch(_e) {}
    }
    const s = settings();
    if(s[RETRY_STATE_KEY]){
      delete s[RETRY_STATE_KEY];
      scheduleSaveSafe();
    }
  }

  function markBackgroundRunnerActiveSafe(targetId){
    try {
      if(typeof ext.markBackgroundRunnerActive === 'function'){
        ext.markBackgroundRunnerActive(targetId);
      }
    } catch(err) {
      console.warn('[canvas-ext] mark background runner active failed', err);
    }
  }

  function markBackgroundRunnerPendingSafe(targetId, nodeId){
    try {
      if(typeof ext.markBackgroundRunnerPending === 'function'){
        ext.markBackgroundRunnerPending(targetId, nodeId);
      }
    } catch(err) {
      console.warn('[canvas-ext] mark background runner pending failed', err);
    }
  }

  async function markBackgroundRunnerAfterWorkSafe(targetId){
    try {
      if(typeof ext.markBackgroundRunnerAfterWork === 'function'){
        await ext.markBackgroundRunnerAfterWork(targetId);
      }
    } catch(err) {
      console.warn('[canvas-ext] mark background runner after work failed', err);
    }
  }

  function clearRetryStateOnly(){
    const s = settings();
    if(s[RETRY_STATE_KEY]){
      delete s[RETRY_STATE_KEY];
      scheduleSaveSafe();
    }
  }

  function checkpointCascadeState(){
    const state = settings().cascade_resume;
    if(!state || typeof state !== 'object') return null;
    if(String(state.status || '') === 'stopped') return null;
    return state;
  }

  function rawCheckpointState(){
    const state = settings().cascade_resume;
    return state && typeof state === 'object' ? state : null;
  }

  function checkpointCascadeStateForNode(nodeId){
    const state = checkpointCascadeState();
    return state && String(state.target_id || '') === String(nodeId || '') ? state : null;
  }

  function checkpointCascadeOrder(state){
    const order = Array.isArray(state?.order) ? state.order : [];
    return [...new Set(order.map(id => String(id || '')).filter(Boolean))];
  }

  function buildCheckpointCascadeSession(targetId, order){
    const safeOrder = [...new Set((order || []).map(id => String(id || '')).filter(Boolean))];
    const loop = checkpointCascadeLoopSpec(targetId);
    const stamp = now();
    return {
      version:2,
      // Fresh session_id ties this cascade_resume to a specific "run" so backend
      // merge (canvas_task_guard._merge_settings) and background-runner
      // (record.session_id match) can tell a superseded / stopped run from the
      // live one, and refuse to resurrect stale state.
      session_id:makeSessionId(),
      target_id:String(targetId || ''),
      order:safeOrder,
      output_baseline:outputBaselineMap(safeOrder),
      next_index:0,
      active_node_id:safeOrder[0] || '',
      completed_nodes:[],
      status:'running',
      total_rounds:Math.max(1, Number(loop?.count || 1)),
      current_round:1,
      loop,
      last_error:'',
      started_at:stamp,
      updated_at:stamp
    };
  }

  function buildCheckpointCascadeResumeSession(targetId, order){
    const session = buildCheckpointCascadeSession(targetId, order);
    const safeOrder = checkpointCascadeOrder(session);
    const completed = [];
    let firstIncomplete = safeOrder.length;
    for(let i = 0; i < safeOrder.length; i += 1){
      const nodeId = safeOrder[i];
      if(nodeHasCompletedOutput(nodeId, null)){
        completed.push(nodeId);
        continue;
      }
      firstIncomplete = i;
      break;
    }
    session.completed_nodes = completed;
    session.next_index = firstIncomplete;
    session.active_node_id = safeOrder[firstIncomplete] || '';
    session.status = 'running';
    session.last_error = '';
    session.updated_at = now();
    return session;
  }

  function checkpointCascadeLoopSpec(targetId){
    try {
      if(hasFn('checkpointCascadeLoopSpec')) return callFn('checkpointCascadeLoopSpec', [targetId]);
    } catch(_err) {}
    return null;
  }

  async function checkpointCascadeReplace(state, options={}){
    if(!getCanvas()) return null;
    const next = {...(state || {}), updated_at:now()};
    latestCheckpointState = next;
    if(next.target_id) clearedCheckpointTargets.delete(String(next.target_id || ''));
    settings().cascade_resume = next;
    // Respect the three save modes (P2-7 fix):
    //   options.immediate === true -> awaited full save (blocks caller)
    //   options.save === false     -> no save request at all; caller will save later
    //   default                    -> debounced scheduleSave
    // Previously {save:false} was silently ignored and every state transition
    // (per-node in the main loop) triggered a scheduleSave, which contributed
    // to storage/network chatter and to the merge race described in P0-4.
    if(options.immediate) await saveNowSafe();
    else if(options.save !== false) scheduleSaveSafe();
    return settings().cascade_resume;
  }

  async function clearCheckpointCascadeState(options={}){
    const s = settings();
    const targetId = String(s.cascade_resume?.target_id || latestCheckpointState?.target_id || '');
    latestCheckpointState = null;
    if(targetId) clearedCheckpointTargets.set(targetId, now());
    if(!s.cascade_resume) return;
    delete s.cascade_resume;
    // Same three-mode semantics as checkpointCascadeReplace (P2-7).
    if(options.immediate) await saveNowSafe();
    else if(options.save !== false) scheduleSaveSafe();
  }

  function reapplyCheckpointAfterCanvasMerge(){
    const s = settings();
    const currentTarget = String(s.cascade_resume?.target_id || '');
    if(latestCheckpointState && latestCheckpointState.target_id && !hasStopGuard(latestCheckpointState.target_id)){
      const latestTarget = String(latestCheckpointState.target_id || '');
      const currentUpdated = Number(s.cascade_resume?.updated_at || 0);
      const latestUpdated = Number(latestCheckpointState.updated_at || 0);
      if(!currentTarget || currentTarget === latestTarget || latestUpdated >= currentUpdated){
        s.cascade_resume = {...latestCheckpointState};
      }
      return;
    }
    if(currentTarget && clearedCheckpointTargets.has(currentTarget)){
      const clearedAt = Number(clearedCheckpointTargets.get(currentTarget) || 0);
      const stateUpdated = Number(s.cascade_resume?.updated_at || 0);
      if(!stateUpdated || stateUpdated <= clearedAt + 2000){
        delete s.cascade_resume;
      }
    }
  }

  function checkpointCascadePromiseActive(targetId=''){
    const id = String(targetId || '');
    if(id) return activePromises.has(id);
    return activePromises.size > 0;
  }

  function trackCheckpointCascadePromise(targetId, promise){
    const id = String(targetId || '');
    const wrapped = Promise.resolve(promise).finally(() => {
      if(activePromises.get(id) === wrapped) activePromises.delete(id);
      if(hasStopGuard(id)){
        clearBackgroundAndRetry(id);
      }
      // P0-3 fix: removed the setTimeout(350) self-retriggering loop.
      // Previously this callback would re-arm resumeCheckpointedCascadeIfNeeded
      // every 350ms while state.status was running/waiting_pending, which meant
      // constant DFS + pending scans while nothing was actually happening.
      //
      // Progress is now event-driven:
      //   - waiting_pending -> running is advanced by
      //     advanceCheckpointCascadeAfterPendingSuccess (called from node-lock's
      //     completeCanvasImageTask patch, fix P1-2), which also re-arms the
      //     runner directly.
      //   - Node errors are surfaced synchronously inside the main loop.
      //   - Stop is handled explicitly by requestCascadeStop.
      // The background runner iframe still has its 5s heartbeat as a last
      // resort for pages that were closed and reopened.
    });
    activePromises.set(id, wrapped);
    return wrapped;
  }

  function checkpointCascadePendingItems(targetId, nodeId='', options={}){
    const target = String(targetId || '');
    const owner = String(nodeId || '');
    const activeOnly = options.activeOnly !== false;
    if(!target) return [];
    const matches = [];
    getNodes().forEach(out => {
      if(out?.type !== 'output') return;
      (out._pending || []).forEach(pending => {
        if(String(pending?.cascadeTargetId || '') !== target) return;
        if(activeOnly && (pending?.failed || String(pending?.canvasTaskStatus || '') === 'failed')) return;
        const pendingNodeId = String(pending?.run?.node?.id || pending?.node_id || pending?.nodeId || '');
        if(owner && pendingNodeId !== owner) return;
        matches.push({out, pending});
      });
    });
    return matches;
  }

  // Stop-side: remove pending items belonging to this cascade target so that
  // 1) `findPendingTask(taskId)` cannot resolve them any more, blocking late
  //    writes from `completeCanvasImageTask` after the user pressed stop, and
  // 2) `resumeCanvasImageTasks` will not re-poll them.
  // We also record the taskIds we killed so the completeTask patch (node-lock)
  // can drop late responses even when a pending was already garbage-collected.
  const cancelledTaskIds = new Map(); // taskId -> expiresAt (ms)
  const CANCELLED_TASK_TTL_MS = 15 * 60 * 1000;

  function markCancelledTask(taskId){
    const id = String(taskId || '');
    if(!id) return;
    cancelledTaskIds.set(id, now() + CANCELLED_TASK_TTL_MS);
    // Opportunistic GC
    if(cancelledTaskIds.size > 512){
      const cutoff = now();
      cancelledTaskIds.forEach((exp, key) => { if(exp < cutoff) cancelledTaskIds.delete(key); });
    }
  }

  function isCancelledTask(taskId){
    const id = String(taskId || '');
    if(!id) return false;
    const exp = cancelledTaskIds.get(id);
    if(!exp) return false;
    if(exp < now()){ cancelledTaskIds.delete(id); return false; }
    return true;
  }

  ext.workflowCheckpointIsCancelledTask = isCancelledTask;
  ext.workflowCheckpointMarkCancelledTask = markCancelledTask;

  function stopPendingItemsForTarget(targetId, reason='Stopped by user'){
    const target = String(targetId || '');
    if(!target) return false;
    let changed = false;
    getNodes().forEach(out => {
      if(out?.type !== 'output' || !Array.isArray(out._pending)) return;
      const kept = [];
      out._pending.forEach(pending => {
        if(String(pending?.cascadeTargetId || '') !== target){
          kept.push(pending);
          return;
        }
        const taskId = String(pending?.canvasTaskId || '');
        if(taskId) markCancelledTask(taskId);
        changed = true;
      });
      if(changed && kept.length !== out._pending.length) out._pending = kept;
    });
    if(changed) scheduleSaveSafe();
    return changed;
  }

  function checkpointCascadeHasPending(targetId, nodeId=''){
    return checkpointCascadePendingItems(targetId, nodeId).length > 0;
  }

  function completedSet(state){
    return new Set((Array.isArray(state?.completed_nodes) ? state.completed_nodes : [])
      .map(id => String(id || ''))
      .filter(Boolean));
  }

  function stepLabel(state){
    const order = checkpointCascadeOrder(state);
    if(!order.length) return '';
    const index = Math.max(0, Math.min(order.length - 1, Number(state?.next_index || 0)));
    return `${Math.min(order.length, index + 1)}/${order.length}`;
  }

  function restoreCheckpointCascadeUi(){
    const state = checkpointCascadeState();
    if(!state) return;
    const order = checkpointCascadeOrder(state);
    const activeId = String(state.active_node_id || order[Math.max(0, Number(state.next_index || 0))] || '');
    const node = getNode(activeId);
    if(!node) return;
    node._cascadeIdx = stepLabel(state);
    if(state.status === 'paused_failed'){
      node.runStatus = 'failed';
      node.runError = String(state.last_error || node.runError || '');
      node._cascadeFailed = true;
    } else if(state.status === 'waiting_pending'){
      node.runStatus = 'running';
      node.runError = '';
      node._cascadeFailed = false;
    }
  }

  function refreshWorkflowUi(targetId, order){
    restoreCheckpointCascadeUi();
    refreshNodesSafe(cascadeUiIds(targetId, order || computeOrder(targetId)));
  }

  function advanceCheckpointCascadeAfterPendingSuccess(targetId, activeNodeId=''){
    // Called by node-lock's completeCanvasImageTask patch (event-driven, P1-2)
    // when a pending task returns successfully. Advances the checkpoint session
    // to the next node and re-arms the cascade runner if there are more nodes.
    // If the promise is already active, the running loop will observe the state
    // change on its next iteration; no double-run.
    if(checkpointCascadePromiseActive(targetId)){
      schedulePendingAdvance(targetId, activeNodeId);
      return false;
    }
    const state = checkpointCascadeStateForNode(targetId);
    if(!state || hasStopGuard(targetId)) return false;
    const order = checkpointCascadeOrder(state);
    const nodeId = String(activeNodeId || state.active_node_id || '');
    if(!nodeId || checkpointCascadeHasPending(targetId, nodeId)) return false;
    const currentIndex = order.indexOf(nodeId);
    const nextIndex = currentIndex >= 0 ? currentIndex + 1 : Math.max(0, Number(state.next_index || 0) + 1);
    const done = completedSet(state);
    done.add(nodeId);
    const nextActive = order[nextIndex] || '';
    const nextStatus = nextActive ? 'running' : 'running'; // will be cleared when the loop finishes
    settings().cascade_resume = {
      ...state,
      completed_nodes:[...done],
      status:nextStatus,
      next_index:nextIndex,
      active_node_id:nextActive,
      last_error:'',
      updated_at:now()
    };
    scheduleSaveSafe();
    refreshWorkflowUi(targetId, order);
    // Re-arm the cascade runner so the next node actually starts. Without this
    // we would just sit in `running` state forever waiting for a manual click.
    // resumeCheckpointedCascadeIfNeeded is guarded by activePromises / lock so
    // it won't double-run.
    try { resumeCheckpointedCascadeIfNeeded({targetId, force:true}); }
    catch(err) { console.warn('[canvas-ext] advance re-arm failed', err); }
    return true;
  }

  function schedulePendingAdvance(targetId, activeNodeId='', attempt=0){
    const id = String(targetId || '');
    if(!id) return;
    const existing = pendingAdvanceTimers.get(id);
    if(existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      pendingAdvanceTimers.delete(id);
      if(hasStopGuard(id)) return;
      if(checkpointCascadePromiseActive(id)){
        if(attempt < 20) schedulePendingAdvance(id, activeNodeId, attempt + 1);
        return;
      }
      advanceCheckpointCascadeAfterPendingSuccess(id, activeNodeId);
    }, attempt ? 80 : 0);
    pendingAdvanceTimers.set(id, timer);
  }

  async function pauseCheckpointCascadeFromTaskFailure(targetId, nodeId, message){
    if(hasStopGuard(targetId)) return false;
    const state = checkpointCascadeStateForNode(targetId);
    if(!state) return false;
    const order = checkpointCascadeOrder(state);
    const activeId = String(nodeId || state.active_node_id || '');
    const index = order.indexOf(activeId);
    await checkpointCascadeReplace({
      ...state,
      status:'paused_failed',
      next_index:index >= 0 ? index : Math.max(0, Number(state.next_index || 0)),
      active_node_id:activeId,
      last_error:String(message || state.last_error || '')
    });
    refreshWorkflowUi(targetId, order);
    return true;
  }

  function resumePendingTasksSafe(){
    try {
      if(typeof resumeCanvasImageTasks === 'function') resumeCanvasImageTasks();
      else ext.resumePendingTasks?.();
    } catch(_err) {}
  }

  function isCascadeAbort(err){
    try {
      if(typeof isCascadeAbortError === 'function') return isCascadeAbortError(err);
    } catch(_e) {}
    return Boolean(err?.isCascadeAbort || err?.name === 'CascadeAbortError');
  }

  function makeCascadeAbort(reason){
    try {
      if(typeof cascadeAbortError === 'function') return cascadeAbortError(reason);
    } catch(_e) {}
    const err = new Error(reason || 'One-click run stopped');
    err.name = 'CascadeAbortError';
    err.isCascadeAbort = true;
    return err;
  }

  function ensureNotStopped(targetId){
    if(hasStopGuard(targetId)) throw makeCascadeAbort('One-click run stopped');
    try {
      if(typeof ensureCascadeActive === 'function') ensureCascadeActive(targetId);
    } catch(err) {
      throw err;
    }
  }

  function loopContextForState(state){
    try {
      if(hasFn('checkpointCascadeLoopContext')) return callFn('checkpointCascadeLoopContext', [state]);
    } catch(_err) {}
    return null;
  }

  async function runNodeInCascade(node, targetId, loopCtx){
    // Diag log to help pinpoint any duplicate-submit path. If we see the same
    // (nodeId, targetId) enter here twice within one cascade, we know the
    // caller is re-entering. Cheap enough to leave on.
    try {
      const key = String(node?.id || '') + '@' + String(targetId || '');
      const nowMs = now();
      const last = runNodeInCascade._lastEntry?.[key] || 0;
      runNodeInCascade._lastEntry = runNodeInCascade._lastEntry || {};
      runNodeInCascade._lastEntry[key] = nowMs;
      if(last && nowMs - last < 60000){
        console.warn('[canvas-ext][diag] runNodeInCascade re-entered within '
          + (nowMs - last) + 'ms for node=' + node?.id + ' target=' + targetId
          + ' stack=' + (new Error()).stack);
      }
    } catch(_e) {}
    if(hasFn('runCascadeNodeWithLoopContext')){
      return callFn('runCascadeNodeWithLoopContext', [node, loopCtx, {cascadeTargetId:targetId}]);
    }
    if(hasFn('runCascadeNodeByType')){
      return callFn('runCascadeNodeByType', [node, {cascade:true, cascadeTargetId:targetId}]);
    }
    return Promise.resolve();
  }

  async function normalizeWaitingState(state){
    if(!state || state.status !== 'waiting_pending') return state;
    const targetId = String(state.target_id || '');
    const activeId = String(state.active_node_id || '');
    if(checkpointCascadeHasPending(targetId, activeId)){
      resumePendingTasksSafe();
      return state;
    }
    const order = checkpointCascadeOrder(state);
    if(activeId && nodeHasCompletedOutput(activeId, state)){
      const index = order.indexOf(activeId);
      const done = completedSet(state);
      done.add(activeId);
      return checkpointCascadeReplace({
        ...state,
        completed_nodes:[...done],
        status:'running',
        next_index:index >= 0 ? index + 1 : Math.max(0, Number(state.next_index || 0) + 1),
        active_node_id:order[(index >= 0 ? index + 1 : Math.max(0, Number(state.next_index || 0) + 1))] || '',
        last_error:''
      });
    }
    return checkpointCascadeReplace({
      ...state,
      status:'paused_failed',
      last_error:'Pending task disappeared before output writeback; duplicate submit blocked.'
    });
  }

  async function runCheckpointedCascadeSession(targetId, options={}){
    let state = checkpointCascadeStateForNode(targetId);
    if(!state || hasStopGuard(targetId)) return false;
    state = await normalizeWaitingState(state);
    if(!state) return false;
    if(state.status === 'paused_failed'){
      if(!options.allowPaused) return false;
      state = await checkpointCascadeReplace({
        ...state,
        status:'running',
        last_error:''
      });
    }
    if(state.status === 'waiting_pending') return false;

    const order = checkpointCascadeOrder(state);
    if(!order.length){
      await clearCheckpointCascadeState();
      return false;
    }

    let ctx = null;
    try {
      if(hasFn('beginCascade')) ctx = callFn('beginCascade', [targetId, order, {serial:true, mode:'checkpoint'}]);
    } catch(err) {
      console.warn('[canvas-ext] begin checkpoint cascade failed', err);
    }
    refreshWorkflowUi(targetId, order);

    try {
      let session = state;
      const done = completedSet(session);
      for(let i = Math.max(0, Number(session.next_index || 0)); i < order.length; i += 1){
        ensureNotStopped(targetId);
        const nodeId = order[i];
        const node = getNode(nodeId);
        if(!node){
          session = await checkpointCascadeReplace({
            ...session,
            next_index:i + 1,
            active_node_id:order[i + 1] || '',
            status:'running',
            last_error:''
          });
          continue;
        }
        if(nodeCompletedInSession(nodeId, session) && !checkpointCascadeHasPending(targetId, nodeId)){
          done.add(nodeId);
          session = await checkpointCascadeReplace({
            ...session,
            completed_nodes:[...done],
            next_index:i + 1,
            active_node_id:order[i + 1] || '',
            status:'running',
            last_error:''
          }, {save:false});
          continue;
        }
        if(checkpointCascadeHasPending(targetId, nodeId)){
          session = await checkpointCascadeReplace({
            ...session,
            status:'waiting_pending',
            next_index:i,
            active_node_id:nodeId,
            last_error:''
          });
          markBackgroundRunnerPendingSafe(targetId, nodeId);
          resumePendingTasksSafe();
          // P0-2 fix: do NOT call finalizeCascade('stopped') here.
          // We are pausing to wait for backend pending tasks, not stopping.
          // Keeping cascadeRunningIds.has(targetId)=true preserves the "Stop"
          // button in the UI so the user does not think it's idle and click
          // one-click-run again, which would rebuild the session from index 0
          // and re-submit already-completed nodes.
          //
          // Also keeping the cascade context alive keeps cascadeFetch's
          // AbortController wired, so later stop actions can actually abort
          // in-flight polls (helps P0-1 too).
          refreshWorkflowUi(targetId, order);
          return true;
        }

        session = await checkpointCascadeReplace({
          ...session,
          status:'running',
          next_index:i,
          active_node_id:nodeId,
          last_error:''
        }, {save:false});
        try {
          if(ctx){
            ctx.currentNodeId = nodeId;
            ctx.currentRoundLabel = '';
          }
        } catch(_err) {}
        node.runStatus = 'running';
        node.runError = '';
        node._cascadeFailed = false;
        node._cascadeIdx = stepLabel(session);
        refreshNodesSafe([nodeId]);

        try {
          await runNodeInCascade(node, targetId, loopContextForState(session));
          ensureNotStopped(targetId);
        } catch(err) {
          if(isCascadeAbort(err) || hasStopGuard(targetId)){
            await clearCheckpointCascadeState({save:false});
            if(hasFn('finalizeCascade')) callFn('finalizeCascade', [targetId, 'stopped', {order}]);
            refreshWorkflowUi(targetId, order);
            await saveNowSafe();
            return false;
          }
          const message = err?.message || String(err);
          await checkpointCascadeReplace({
            ...session,
            status:'paused_failed',
            next_index:i,
            active_node_id:nodeId,
            last_error:message
          });
          node.runStatus = 'failed';
          node.runError = message;
          node._cascadeFailed = true;
          for(let j = i + 1; j < order.length; j += 1){
            clearNodeState(getNode(order[j]));
          }
          if(hasFn('finalizeCascade')) callFn('finalizeCascade', [targetId, 'failed', {order}]);
          refreshWorkflowUi(targetId, order);
          return false;
        }

        if(checkpointCascadeHasPending(targetId, nodeId)){
          await checkpointCascadeReplace({
            ...session,
            status:'waiting_pending',
            next_index:i,
            active_node_id:nodeId,
            last_error:''
          });
          markBackgroundRunnerPendingSafe(targetId, nodeId);
          resumePendingTasksSafe();
          // Intentionally NOT calling finalizeCascade('stopped'); see fix P0-2
          // note above (same reason: keep the Stop button, keep the ctx alive
          // for potential abort).
          refreshWorkflowUi(targetId, order);
          return true;
        }

        done.add(nodeId);
        session = await checkpointCascadeReplace({
          ...session,
          completed_nodes:[...done],
          status:'running',
          next_index:i + 1,
          active_node_id:order[i + 1] || '',
          last_error:''
        });
        node.runStatus = 'done';
        node.runError = '';
        node._cascadeFailed = false;
        node._cascadeIdx = stepLabel(session);
        refreshNodesSafe([nodeId]);
      }

      // Capture the session_id from the just-finished cascade BEFORE we clear
      // cascade_resume, so we can leave a "completed" tombstone that the list
      // page badge can render as a green check (see canvas-ext-run-status.js
      // + canvas_task_guard status-priority / list_active_resume_states).
      const finishedSessionId = String(session?.session_id || '');
      await clearCheckpointCascadeState({save:false});
      markWorkflowCompleted(targetId, finishedSessionId);
      if(hasFn('finalizeCascade')) callFn('finalizeCascade', [targetId, 'done', {order}]);
      await saveNowSafe();
      return true;
    } finally {
      try { eval('loopContext = null'); } catch(_err) {}
    }
  }

  // Completion tombstone (short-lived, ~2 min). Its only consumer is the list
  // page's canvas-ext-run-status.js which shows a green check-mark for the
  // duration of the tombstone. Sharing the same shape as canvas_ext_workflow_stop
  // for consistency and mergability by canvas_task_guard._merge_settings.
  const WORKFLOW_COMPLETED_TTL_MS = 2 * 60 * 1000;

  function cleanupCompletedStore(store){
    if(!store || typeof store !== 'object') return false;
    const cutoff = now() - WORKFLOW_COMPLETED_TTL_MS;
    let changed = false;
    Object.keys(store).forEach(key => {
      const entry = store[key];
      const at = Number(entry?.completedAt || 0);
      if(!at || at < cutoff){
        delete store[key];
        changed = true;
      }
    });
    return changed;
  }

  function markWorkflowCompleted(targetId, sessionId){
    const key = String(targetId || '');
    if(!key) return;
    const s = settings();
    const store = s.canvas_ext_workflow_completed && typeof s.canvas_ext_workflow_completed === 'object'
      ? s.canvas_ext_workflow_completed
      : {};
    cleanupCompletedStore(store);
    store[key] = {
      canvasId: currentCanvasId(),
      targetId: key,
      session_id: String(sessionId || ''),
      completedAt: now()
    };
    s.canvas_ext_workflow_completed = store;
    // Also drop the stop tombstone for this target if any -- a fresh
    // completion supersedes any prior stop.
    if(s.canvas_ext_workflow_stop && typeof s.canvas_ext_workflow_stop === 'object'){
      delete s.canvas_ext_workflow_stop[key];
      if(!Object.keys(s.canvas_ext_workflow_stop).length){
        delete s.canvas_ext_workflow_stop;
      }
    }
  }

  function clearCompletedMark(targetId){
    const key = String(targetId || '');
    if(!key) return;
    const s = settings();
    const store = s.canvas_ext_workflow_completed;
    if(!store || typeof store !== 'object') return;
    if(!(key in store)) return;
    delete store[key];
    if(!Object.keys(store).length) delete s.canvas_ext_workflow_completed;
  }

  ext.workflowCheckpointMarkCompleted = markWorkflowCompleted;
  ext.workflowCheckpointClearCompletedMark = clearCompletedMark;

  function resumeCheckpointedCascadeIfNeeded(options={}){
    let state = options.state || checkpointCascadeState();
    if(!state) return Promise.resolve(false);
    const targetId = String(options.targetId || state.target_id || '');
    if(!targetId || String(state.target_id || '') !== targetId) return Promise.resolve(false);
    if(hasStopGuard(targetId)) return Promise.resolve(false);
    if(activePromises.has(targetId)) return activePromises.get(targetId);
    if(state.status === 'paused_failed' && !options.force) return Promise.resolve(false);
    if(state.status === 'stopped') return Promise.resolve(false);
    markBackgroundRunnerActiveSafe(targetId);

    const run = async () => {
      const canvasId = currentCanvasId();
      const work = () => runCheckpointedCascadeSession(targetId, {allowPaused:Boolean(options.force)});
      if(ext.withWorkflowLock){
        try {
          const result = await ext.withWorkflowLock(canvasId, targetId, {mode:'workflow-checkpoint'}, work);
          await markBackgroundRunnerAfterWorkSafe(targetId);
          return result;
        } catch(err) {
          if(ext.isWorkflowLockError?.(err)){
            resumePendingTasksSafe();
            return false;
          }
          throw err;
        }
      }
      const result = await work();
      await markBackgroundRunnerAfterWorkSafe(targetId);
      return result;
    };
    return trackCheckpointCascadePromise(targetId, run());
  }

  async function startCheckpointedCascade(targetId, options={}){
    if(!isWorkflowRunnerTarget(targetId) && getNode(targetId)?.type !== 'workflowRunner'){
      return false;
    }
    const id = String(targetId || '');
    const stoppedByUser = hasStopGuard(id);
    const userResumeFromStop = stoppedByUser && !options.background && hasRecentUserAction(id);
    if(hasStopGuard(id) && !options.background && !hasRecentUserAction(id)){
      setStatusText('One-click run is stopped; click run again to start a new session.');
      return false;
    }
    // Fast idempotency: if a run is already in-flight for this target, return
    // the same promise instead of starting anything new. Also prevents the case
    // where a click reaches startCheckpointedCascade while resume is looping.
    if(activePromises.has(id)) return activePromises.get(id);

    // Idempotency #2 (P0-2 backstop): if there is already an active checkpoint
    // session for this target (running or waiting_pending), do NOT rebuild it.
    // Rebuilding would reset next_index to 0 and re-submit every completed
    // node. Instead resume the existing one; if it's paused_failed, honor
    // options.background/force to decide whether to restart.
    const existingState = checkpointCascadeStateForNode(id);
    const status = String(existingState?.status || '');
    if(existingState && (status === 'running' || status === 'waiting_pending')){
      // Do not clear stop guard here; caller already gated on hasStopGuard.
      clearUserAction(id);
      return resumeCheckpointedCascadeIfNeeded({targetId:id, force:true});
    }

    clearUserAction(id);
    clearStopGuard(id);
    clearCompletedMark(id);
    clearRetryStateOnly();

    // Perform the build+replace inside withWorkflowLock so concurrent callers
    // (main page vs background iframe vs another tab) cannot each independently
    // build a session and race their `settings.cascade_resume` writes.
    const canvasId = currentCanvasId();
    const build = async () => {
      // Re-check once we're inside the lock; another holder may have just built
      // a session for us.
      if(activePromises.has(id)) return activePromises.get(id);
      const stateInLock = checkpointCascadeStateForNode(id);
      const statusInLock = String(stateInLock?.status || '');
      if(stateInLock && (statusInLock === 'running' || statusInLock === 'waiting_pending')){
        return resumeCheckpointedCascadeIfNeeded({targetId:id, force:true});
      }
      const order = computeOrder(id);
      if(!order.length){
        try { alert('No runnable nodes are connected.'); } catch(_err) {}
        return false;
      }
      const resumeFromOutputs = Boolean(options.resumeFromOutputs || userResumeFromStop);
      const session = resumeFromOutputs
        ? buildCheckpointCascadeResumeSession(id, order)
        : buildCheckpointCascadeSession(id, order);
      order.forEach((nid, index) => {
        const node = getNode(nid);
        if(!node) return;
        if(!resumeFromOutputs || index >= Number(session.next_index || 0)){
          node.generatedOutputs = [];
        }
        clearNodeState(node);
      });
      await checkpointCascadeReplace(session, {immediate:true});
      markBackgroundRunnerActiveSafe(id);
      if(typeof ext.wakeCanvasRunStatusPolling === 'function'){
        ext.wakeCanvasRunStatusPolling('workflow-start');
      }
      refreshWorkflowUi(id, order);
      return resumeCheckpointedCascadeIfNeeded({targetId:id, force:true});
    };

    if(ext.withWorkflowLock){
      try {
        return await ext.withWorkflowLock(canvasId, id, {mode:'workflow-checkpoint-start'}, build);
      } catch(err) {
        if(ext.isWorkflowLockError?.(err)){
          // Someone else is starting/running. Fall back to resume, which will
          // observe whatever session they wrote.
          return resumeCheckpointedCascadeIfNeeded({targetId:id, force:true});
        }
        throw err;
      }
    }
    return build();
  }

  async function stopCheckpointedCascade(targetId, reason='Stopped by user'){
    const state = rawCheckpointState();
    const order = String(state?.target_id || '') === String(targetId || '')
      ? checkpointCascadeOrder(state)
      : computeOrder(targetId);
    markStopGuard(targetId, reason);
    clearBackgroundAndRetry(targetId);
    stopPendingItemsForTarget(targetId, reason);
    activePromises.delete(String(targetId || ''));
    try {
      const originalStop = ext.workflowCheckpointOriginalStop;
      if(typeof originalStop === 'function') originalStop.call(window, targetId, reason);
    } catch(_err) {}
    order.forEach(id => clearNodeState(getNode(id)));
    // Persist the clear immediately so a concurrent iframe save cannot resurrect
    // the cascade_resume state (P0-4 mitigation on the client side).
    await clearCheckpointCascadeState({immediate:true});
    refreshNodesSafe(cascadeUiIds(targetId, order));
    return true;
  }

  function installStopPatch(){
    if(installStopPatch.done || !hasFn('requestCascadeStop')) return;
    installStopPatch.done = true;
    const original = getGlobal('requestCascadeStop');
    ext.workflowCheckpointOriginalStop = original;
    replaceGlobal('requestCascadeStop', function canvasExtCheckpointStop(targetId, reason=''){
      const id = String(targetId || '');
      if(isWorkflowRunnerTarget(id) || String(rawCheckpointState()?.target_id || '') === id){
        markStopGuard(id, reason || 'Stopped by user');
        clearBackgroundAndRetry(id);
        stopPendingItemsForTarget(id, reason || 'Stopped by user');
        activePromises.delete(id);
        if(settings().cascade_resume && String(settings().cascade_resume.target_id || '') === id){
          // Persist the removal immediately; a debounced save can be swallowed by
          // a competing iframe save and leave cascade_resume in server settings,
          // which then gets recovered as an "active" workflow and re-runs.
          clearCheckpointCascadeState({immediate:true}).catch(err => {
            console.warn('[canvas-ext] stop patch immediate clear failed', err);
          });
        }
      }
      return original.apply(this, arguments);
    });
  }

  function installRunPatch(){
    if(installRunPatch.done || !hasFn('runNodeCascade')) return;
    installRunPatch.done = true;
    const original = getGlobal('runNodeCascade');
    ext.workflowCheckpointOriginalRunNodeCascade = original;
    replaceGlobal('runNodeCascade', async function canvasExtCheckpointRunNodeCascade(nodeId){
      const id = String(nodeId || '');
      if(isWorkflowRunnerTarget(id)){
        markUserAction(id);
        return startCheckpointedCascade(id);
      }
      return original.apply(this, arguments);
    });
  }

  function installSavePatch(){
    if(installSavePatch.done || !hasFn('saveCanvas')) return;
    installSavePatch.done = true;
    const original = getGlobal('saveCanvas');
    replaceGlobal('saveCanvas', async function canvasExtCheckpointSaveCanvas(){
      const result = await original.apply(this, arguments);
      try { reapplyCheckpointAfterCanvasMerge(); }
      catch(err) { console.warn('[canvas-ext] checkpoint state reapply failed', err); }
      return result;
    });
  }

  function installAppendSelectionPatch(){
    if(installAppendSelectionPatch.done || !hasFn('appendOutputImages')) return;
    installAppendSelectionPatch.done = true;
    const original = getGlobal('appendOutputImages');
    replaceGlobal('appendOutputImages', function canvasExtSelectNewOutputImages(out, images, compareRef, metas=[], layout=null){
      const before = new Set((out?.images || []).map(outputUrlValueLocal).filter(Boolean));
      const result = original.apply(this, arguments);
      try {
        if(out?.type === 'output') selectNewOutputImages(out, images, before);
      } catch(err) {
        console.warn('[canvas-ext] select new output failed', err);
      }
      return result;
    });
  }

  function selectNewOutputImages(out, images, before){
    const urls = [];
    (out.images || []).forEach(item => {
      const url = outputUrlValueLocal(item);
      if(!url || before.has(url) || outputKindLocal(item) !== 'image') return;
      urls.push(url);
    });
    (images || []).forEach(item => {
      const url = outputUrlValueLocal(item);
      if(url && !before.has(url) && !urls.includes(url)) urls.push(url);
    });
    if(!urls.length) return;
    const keyFn = typeof getGlobal('outputResultSelectionKey') === 'function'
      ? getGlobal('outputResultSelectionKey')
      : ((nodeId, url) => `${String(nodeId || '')}::${String(url || '')}`);
    let set = null;
    try { set = getGlobal('selectedOutputResultKeys'); } catch(_err) {}
    if(set && typeof set.add === 'function'){
      urls.forEach(url => set.add(keyFn(out.id, url)));
      try {
        if(typeof persistSelectedOutputResultKeys === 'function') persistSelectedOutputResultKeys();
      } catch(_err) {
        settings().selected_output_result_keys = [...set];
      }
    } else {
      const current = Array.isArray(settings().selected_output_result_keys)
        ? settings().selected_output_result_keys
        : [];
      const next = new Set(current.map(String));
      urls.forEach(url => next.add(keyFn(out.id, url)));
      settings().selected_output_result_keys = [...next];
    }
    try { if(typeof syncResultSelectionToolbar === 'function') syncResultSelectionToolbar(); } catch(_err) {}
    scheduleSaveSafe();
  }

  function installClickTracker(){
    if(installClickTracker.done) return;
    installClickTracker.done = true;
    document.addEventListener('click', event => {
      const btn = event.target?.closest?.('[data-cascade],[data-cascade-resume],[data-cascade-stop]');
      if(!btn) return;
      const id = btn.dataset?.cascade || btn.dataset?.cascadeResume || btn.dataset?.cascadeStop || '';
      if(id && isWorkflowRunnerTarget(id)) markUserAction(id);
    }, true);
  }

  ext.workflowCheckpointStopped = hasStopGuard;
  ext.workflowCheckpointClearStop = clearStopGuard;
  ext.workflowCheckpointMarkUserAction = markUserAction;
  // Returns the session_id of the currently active cascade for a target, or ''
  // if there is no active session. Consumers (background-runner, node-lock,
  // poll-broker) use this to tag / cross-check state so a stale iframe/tab
  // cannot revive a stopped or superseded run (P0-4 / P1-3 / P0-5).
  ext.workflowCheckpointCurrentSessionId = function(targetId){
    const state = checkpointCascadeStateForNode(targetId);
    return state ? String(state.session_id || '') : '';
  };

  function installGlobals(){
    replaceGlobal('checkpointCascadeState', checkpointCascadeState);
    replaceGlobal('checkpointCascadeStateForNode', checkpointCascadeStateForNode);
    replaceGlobal('checkpointCascadeOrder', checkpointCascadeOrder);
    replaceGlobal('checkpointCascadePromiseActive', checkpointCascadePromiseActive);
    replaceGlobal('trackCheckpointCascadePromise', trackCheckpointCascadePromise);
    replaceGlobal('buildCheckpointCascadeSession', buildCheckpointCascadeSession);
    replaceGlobal('checkpointCascadeReplace', checkpointCascadeReplace);
    replaceGlobal('clearCheckpointCascadeState', clearCheckpointCascadeState);
    replaceGlobal('checkpointCascadePendingItems', checkpointCascadePendingItems);
    replaceGlobal('checkpointCascadeHasPending', checkpointCascadeHasPending);
    replaceGlobal('advanceCheckpointCascadeAfterPendingSuccess', advanceCheckpointCascadeAfterPendingSuccess);
    replaceGlobal('pauseCheckpointCascadeFromTaskFailure', pauseCheckpointCascadeFromTaskFailure);
    replaceGlobal('restoreCheckpointCascadeUi', restoreCheckpointCascadeUi);
    replaceGlobal('resumeCheckpointedCascadeIfNeeded', resumeCheckpointedCascadeIfNeeded);
    replaceGlobal('startCheckpointedCascade', startCheckpointedCascade);
    replaceGlobal('stopCheckpointedCascade', stopCheckpointedCascade);
    replaceGlobal('handleCheckpointedCascadeButton', async function canvasExtCheckpointButton(targetId){
      markUserAction(targetId);
      const state = checkpointCascadeStateForNode(targetId);
      if(state && ['running', 'waiting_pending'].includes(String(state.status || ''))){
        return stopCheckpointedCascade(targetId);
      }
      if(state && String(state.status || '') === 'paused_failed'){
        clearStopGuard(targetId);
        return resumeCheckpointedCascadeIfNeeded({targetId, force:true});
      }
      return startCheckpointedCascade(targetId);
    });
  }

  function boot(){
    installGlobals();
    installStopPatch();
    installRunPatch();
    installSavePatch();
    installAppendSelectionPatch();
    installClickTracker();
  }

  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  setTimeout(boot, 300);
  setTimeout(boot, 1200);
})();
