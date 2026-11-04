(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.backgroundRunnerPatched) return;
  ext.backgroundRunnerPatched = true;

  const KEY = 'canvas_ext_background_runner_v1';
  const IFRAME_ID = 'canvasExtBackgroundRunnerFrame';
  const ACTIVE_STATUSES = new Set(['running', 'waiting_pending']);
  const PENDING_HANDOFF_GRACE_MS = 30000;
  const RUNNER_POLL_MS = 5000;
  let backgroundTimer = 0;
  let runnerWorkBusy = false;
  let recoveryBusy = false;
  let lastRecoveryAt = 0;

  function hasFn(name){
    try { return typeof window[name] === 'function' || typeof eval(name) === 'function'; }
    catch(_e){ return false; }
  }

  function callFn(name, args){
    const fn = window[name] || eval(name);
    return fn.apply(window, args || []);
  }

  function getCanvas(){
    try { return canvas || null; }
    catch(_e){ return null; }
  }

  function getNodes(){
    try { return Array.isArray(nodes) ? nodes : []; }
    catch(_e){ return []; }
  }

  function getNode(id){
    return getNodes().find(node => String(node?.id || '') === String(id || '')) || null;
  }

  function getConnections(){
    try { return Array.isArray(connections) ? connections : []; }
    catch(_e){ return []; }
  }

  function outputUrlValueLocal(item){
    if(!item) return '';
    if(typeof item === 'string') return item;
    return String(item.url || item.path || item.src || item.uri || '').trim();
  }

  function generatedOutputsForNode(node){
    return (node?.generatedOutputs || []).map(outputUrlValueLocal).filter(Boolean);
  }

  function connectedOutputImages(nodeId){
    const outputIds = getConnections()
      .filter(c => String(c?.from || '') === String(nodeId || ''))
      .map(c => String(c?.to || ''));
    const out = [];
    outputIds.forEach(id => {
      const node = getNode(id);
      if(node?.type !== 'output') return;
      (node.images || []).forEach(item => {
        const url = outputUrlValueLocal(item);
        if(url) out.push(url);
      });
    });
    return out;
  }

  function nodeHasCompletedOutput(nodeId, state=null){
    const node = getNode(nodeId);
    if(!node) return false;
    if(generatedOutputsForNode(node).length) return true;
    const outputs = connectedOutputImages(nodeId);
    const baseline = state?.output_baseline && Array.isArray(state.output_baseline[String(nodeId || '')])
      ? new Set(state.output_baseline[String(nodeId || '')].map(String))
      : null;
    if(!baseline) return outputs.length > 0;
    return outputs.some(url => url && !baseline.has(String(url)));
  }

  function computeOrderForTarget(targetId){
    try {
      if(hasFn('computeCascadeOrder')) return callFn('computeCascadeOrder', [targetId]) || [];
    } catch(err) {
      console.warn('[canvas-ext] background compute order failed', err);
    }
    return [];
  }

  function firstIncompleteIndex(order, state=null){
    const done = new Set((Array.isArray(state?.completed_nodes) ? state.completed_nodes : [])
      .map(id => String(id || ''))
      .filter(Boolean));
    return (order || []).findIndex(id => !done.has(String(id || '')) && !nodeHasCompletedOutput(id, state));
  }

  function isRunnerPage(){
    try { return new URLSearchParams(location.search).get('runner') === '1'; }
    catch(_e){ return false; }
  }

  function readRecord(){
    try {
      const raw = localStorage.getItem(KEY);
      const data = raw ? JSON.parse(raw) : null;
      if(!data || !data.canvasId || !data.targetId) return null;
      return data;
    } catch(_e) {
      return null;
    }
  }

  // Fields that are pure "heartbeat" and shouldn't count as a real change.
  // If nothing else differs, we skip the write so we don't fan out storage
  // events to every other tab every 5s (P2-4).
  const HEARTBEAT_FIELDS = new Set(['updatedAt']);

  function writeRecord(patch){
    const current = readRecord() || {};
    const next = {
      ...current,
      ...patch,
      updatedAt: Date.now()
    };
    if(!next.canvasId || !next.targetId) return null;
    // Compare everything except updatedAt against current. If identical, skip
    // the setItem entirely so we don't wake up storage listeners in other tabs.
    let changed = false;
    const keys = new Set([...Object.keys(current), ...Object.keys(next)]);
    for(const key of keys){
      if(HEARTBEAT_FIELDS.has(key)) continue;
      if(JSON.stringify(current[key]) !== JSON.stringify(next[key])){ changed = true; break; }
    }
    if(!changed && current.canvasId && current.targetId){
      // Keep memory copy timestamp fresh but don't persist -> no storage event.
      return current;
    }
    try { localStorage.setItem(KEY, JSON.stringify(next)); }
    catch(_e) { return current; }
    return next;
  }

  function clearRecord(){
    try { localStorage.removeItem(KEY); } catch(_e){}
  }

  function stopBackgroundRecovery(){
    if(backgroundTimer){
      clearTimeout(backgroundTimer);
      backgroundTimer = 0;
    }
  }

  function activeRecord(record){
    return Boolean(record && ACTIVE_STATUSES.has(String(record.status || 'running')));
  }

  function currentCanvasId(){
    const current = getCanvas();
    if(current?.id) return String(current.id);
    try { return new URLSearchParams(location.search).get('id') || ''; }
    catch(_e){ return ''; }
  }

  function currentOwnerToken(){
    try {
      const key = 'canvas_ext_batch_runner_owner_token_v1';
      return sessionStorage.getItem(key) || '';
    } catch(_e){
      return '';
    }
  }

  function stateActiveNodeLocked(canvasId, state){
    const nodeId = String(state?.active_node_id || '');
    return Boolean(canvasId && nodeId && ext.isNodeLocked?.(canvasId, nodeId));
  }

  function nodePendingRecord(nodeId){
    try { return ext.nodePendingRecord?.(nodeId) || null; }
    catch(_e){ return null; }
  }

  function resumePendingTasksSafe(){
    try {
      if(typeof resumeCanvasImageTasks === 'function') resumeCanvasImageTasks();
      else ext.resumePendingTasks?.();
    } catch(_e){}
  }

  function writeBusyNodeRecord(canvasId, targetId, nodeId){
    const pending = nodePendingRecord(nodeId);
    if(pending) resumePendingTasksSafe();
    writeRecord({
      canvasId,
      targetId,
      status: pending ? 'waiting_pending' : 'running',
      lockedNodeId:String(nodeId || ''),
      pendingHandoffAt: pending ? Date.now() : undefined
    });
    return true;
  }

  function markRunnerPending(targetId, nodeId){
    const canvasId = currentCanvasId();
    if(!canvasId || !targetId || !nodeId || !isWorkflowRunnerTarget(targetId)) return null;
    if(ext.workflowCheckpointStopped?.(targetId)){
      clearRecord();
      removeBackgroundFrame();
      return null;
    }
    resumePendingTasksSafe();
    const prior = readRecord();
    return writeRecord({
      canvasId,
      targetId:String(targetId || ''),
      status:'waiting_pending',
      session_id: currentSessionIdFor(targetId) || String(prior?.session_id || ''),
      lockedNodeId:String(nodeId || ''),
      pendingHandoffAt:Date.now(),
      startedAt: prior?.startedAt || Date.now()
    });
  }

  function recordIndicatesPendingHandoff(record, targetId, nodeId){
    if(!record || !targetId || !nodeId) return false;
    if(String(record.targetId || '') !== String(targetId || '')) return false;
    const status = String(record.status || '');
    const lockedNodeId = String(record.lockedNodeId || '');
    if(status !== 'waiting_pending' && lockedNodeId !== String(nodeId || '')) return false;
    const updatedAt = Number(record.pendingHandoffAt || record.updatedAt || record.startedAt || 0);
    return !updatedAt || Date.now() - updatedAt <= PENDING_HANDOFF_GRACE_MS;
  }

  function shouldWaitForHandoffPending(canvasId, targetId, state, record){
    const activeNodeId = String(state?.active_node_id || record?.lockedNodeId || '');
    if(!canvasId || !targetId || !activeNodeId) return false;
    if(nodeHasCompletedOutput(activeNodeId, state)) return false;
    if(stateActiveNodeLocked(canvasId, state) || nodePendingRecord(activeNodeId)){
      writeBusyNodeRecord(canvasId, targetId, activeNodeId);
      return true;
    }
    if(recordIndicatesPendingHandoff(record, targetId, activeNodeId)){
      resumePendingTasksSafe();
      writeRecord({
        canvasId,
        targetId,
        status:'waiting_pending',
        lockedNodeId:activeNodeId,
        pendingHandoffAt:Number(record?.pendingHandoffAt || record?.updatedAt || record?.startedAt || Date.now())
      });
      return true;
    }
    return false;
  }

  function isWorkflowRunnerTarget(targetId){
    return getNode(targetId)?.type === 'workflowRunner';
  }

  function canvasReadyForTarget(canvasId, targetId){
    const current = getCanvas();
    return Boolean(
      current?.id
      && String(current.id) === String(canvasId || '')
      && targetId
      && getNode(targetId)
    );
  }

  function currentSessionIdFor(targetId){
    try { return String(ext.workflowCheckpointCurrentSessionId?.(targetId) || ''); }
    catch(_e){ return ''; }
  }

  function sessionIdMismatch(record, targetId){
    if(!record) return false;
    const recordSid = String(record.session_id || '');
    if(!recordSid) return false;
    const currentSid = currentSessionIdFor(targetId);
    // Only report mismatch when we actually observe a live session id here in
    // this page context; if we're on a page that has no state at all (e.g. an
    // iframe still initializing), don't misclassify.
    if(!currentSid) return false;
    return recordSid !== currentSid;
  }

  function markRunnerActive(targetId){
    const canvasId = currentCanvasId();
    if(!canvasId || !targetId || !isWorkflowRunnerTarget(targetId)) return null;
    const activeKey = `${canvasId}::${String(targetId || '')}`;
    markRunnerActive.busy = markRunnerActive.busy || new Set();
    if(markRunnerActive.busy.has(activeKey)) return readRecord();
    markRunnerActive.busy.add(activeKey);
    try {
    if(ext.workflowCheckpointStopped?.(targetId)){
      clearRecord();
      removeBackgroundFrame();
      return null;
    }
    const sessionId = currentSessionIdFor(targetId);
    const prior = readRecord();
    const carriedStart = (prior?.canvasId === canvasId && prior?.targetId === String(targetId))
      ? (prior?.startedAt || Date.now())
      : Date.now();
    return writeRecord({
      canvasId,
      targetId: String(targetId),
      status: 'running',
      session_id: sessionId || String(prior?.session_id || ''),
      startedAt: carriedStart
    });
    } finally {
      markRunnerActive.busy.delete(activeKey);
    }
  }

  ext.markBackgroundRunnerActive = markRunnerActive;
  ext.markBackgroundRunnerPending = markRunnerPending;
  ext.ensureBackgroundRunnerFrame = ensureBackgroundFrame;

  function hiddenFrameSrc(record){
    const url = new URL('/legacy-canvas', location.origin);
    url.searchParams.set('id', record.canvasId);
    url.searchParams.set('runner', '1');
    url.searchParams.set('target', record.targetId);
    return url.pathname + url.search;
  }

  function ensureBackgroundFrame(){
    if(isRunnerPage()) return;
    const record = readRecord();
    if(!activeRecord(record)) {
      removeBackgroundFrame();
      return;
    }
    const current = getCanvas();
    if(current?.id && String(current.id) === String(record.canvasId)) {
      removeBackgroundFrame();
      return;
    }
    let frame = document.getElementById(IFRAME_ID);
    const src = hiddenFrameSrc(record);
    if(frame && frame.getAttribute('src') === src) return;
    if(frame) frame.remove();
    frame = document.createElement('iframe');
    frame.id = IFRAME_ID;
    frame.src = src;
    frame.title = 'Canvas background runner';
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = [
      'position:fixed',
      'left:-1200px',
      'top:-900px',
      'width:960px',
      'height:720px',
      'opacity:0',
      'pointer-events:none',
      'border:0',
      'z-index:-1'
    ].join(';');
    document.body.appendChild(frame);
  }

  function removeBackgroundFrame(){
    document.getElementById(IFRAME_ID)?.remove();
  }

  function runnerStateForTarget(targetId){
    try {
      if(hasFn('checkpointCascadeStateForNode')) return callFn('checkpointCascadeStateForNode', [targetId]);
      if(hasFn('checkpointCascadeState')) return callFn('checkpointCascadeState', []);
    } catch(_e){}
    return null;
  }

  function checkpointOrderForState(state, targetId){
    try {
      if(state && hasFn('checkpointCascadeOrder')){
        const order = callFn('checkpointCascadeOrder', [state]);
        if(Array.isArray(order) && order.length) return order;
      }
    } catch(_e){}
    return computeOrderForTarget(targetId);
  }

  function singlePassCheckpoint(state){
    return Boolean(state && !state.loop && Math.max(1, Number(state.total_rounds || 1)) <= 1);
  }

  async function clearCheckpointStateSafe(){
    try {
      if(hasFn('clearCheckpointCascadeState')){
        await callFn('clearCheckpointCascadeState', []);
        return true;
      }
    } catch(err) {
      console.warn('[canvas-ext] background clear checkpoint failed', err);
    }
    const current = getCanvas();
    if(current){
      current.settings = current.settings && typeof current.settings === 'object' ? current.settings : {};
      if(current.settings.cascade_resume){
        delete current.settings.cascade_resume;
        try { if(typeof scheduleSave === 'function') scheduleSave(); } catch(_e){}
        return true;
      }
    }
    return false;
  }

  async function replaceCheckpointStateSafe(state){
    try {
      if(hasFn('checkpointCascadeReplace')){
        return await callFn('checkpointCascadeReplace', [state]);
      }
    } catch(err) {
      console.warn('[canvas-ext] background replace checkpoint failed', err);
    }
    const current = getCanvas();
    if(current){
      current.settings = current.settings && typeof current.settings === 'object' ? current.settings : {};
      current.settings.cascade_resume = {...state, updated_at:Date.now()};
      try { if(typeof scheduleSave === 'function') scheduleSave(); } catch(_e){}
      return current.settings.cascade_resume;
    }
    return state;
  }

  function markRunnerCompleted(canvasId, targetId){
    const record = writeRecord({
      canvasId,
      targetId:String(targetId || ''),
      status:'completed',
      completedAt:Date.now()
    });
    setTimeout(() => {
      const latest = readRecord();
      if(latest?.canvasId === canvasId && latest?.targetId === String(targetId || '') && latest?.status === 'completed') clearRecord();
      removeBackgroundFrame();
    }, 1200);
    return record;
  }

  function workflowRunnerCompleted(targetId){
    if(!isWorkflowRunnerTarget(targetId)) return false;
    if(pendingCountForTarget(targetId) > 0) return false;
    const state = runnerStateForTarget(targetId);
    if(state && !singlePassCheckpoint(state)) return false;
    const order = computeOrderForTarget(targetId);
    return Boolean(order.length && firstIncompleteIndex(order, state) < 0);
  }

  async function markRunnerAfterWork(targetId){
    const canvasId = currentCanvasId();
    if(!canvasId || !targetId) return null;
    if(ext.workflowCheckpointStopped?.(targetId)){
      clearRecord();
      removeBackgroundFrame();
      return null;
    }
    if(workflowRunnerCompleted(targetId)) {
      await clearCheckpointStateSafe();
      return markRunnerCompleted(canvasId, targetId);
    }
    return markRunnerActive(targetId);
  }

  ext.markBackgroundRunnerAfterWork = markRunnerAfterWork;

  async function normalizeCheckpointBeforeResume(canvasId, targetId, state){
    if(!state || String(state.status || '') === 'paused_failed') return {state, completed:false};
    if(!singlePassCheckpoint(state)) return {state, completed:false};
    if(pendingCountForTarget(targetId) > 0) return {state, completed:false};

    const order = checkpointOrderForState(state, targetId);
    if(!order.length) return {state, completed:false};
    const firstIncomplete = firstIncompleteIndex(order, state);
    if(firstIncomplete < 0){
      await clearCheckpointStateSafe();
      markRunnerCompleted(canvasId, targetId);
      return {state:null, completed:true};
    }

    const currentIndex = Math.max(0, Number(state.next_index || 0));
    const activeNodeId = String(state.active_node_id || order[currentIndex] || '');
    const activeAlreadyDone = activeNodeId && nodeHasCompletedOutput(activeNodeId, state);
    if(firstIncomplete > currentIndex || (activeAlreadyDone && String(order[firstIncomplete] || '') !== activeNodeId)){
      const next = {
        ...state,
        order,
        next_index:firstIncomplete,
        active_node_id:order[firstIncomplete] || '',
        status:'running',
        last_error:''
      };
      const saved = await replaceCheckpointStateSafe(next);
      return {state:saved || next, completed:false};
    }
    return {state, completed:false};
  }

  function pendingCountForTarget(targetId){
    try {
      if(hasFn('checkpointCascadePendingItems')) return (callFn('checkpointCascadePendingItems', [targetId]) || []).length;
    } catch(_e){}
    let count = 0;
    getNodes().filter(node => node?.type === 'output').forEach(out => {
      (out._pending || []).forEach(pending => {
        if(String(pending?.cascadeTargetId || '') === String(targetId || '')) count += 1;
      });
    });
    return count;
  }

  async function saveResumeSession(targetId, order, nextIndex){
    if(!hasFn('buildCheckpointCascadeSession') || !hasFn('checkpointCascadeReplace')) return false;
    const session = callFn('buildCheckpointCascadeSession', [targetId, order]);
    const index = Math.max(0, Math.min(order.length, Number(nextIndex || 0)));
    session.next_index = index;
    session.active_node_id = order[index] || '';
    session.status = 'running';
    session.last_error = '';
    await callFn('checkpointCascadeReplace', [session]);
    return true;
  }

  async function ensureRunnerPageWork(){
    if(!isRunnerPage() || runnerWorkBusy) return;
    const params = new URLSearchParams(location.search);
    const record = readRecord();
    const targetId = params.get('target') || record?.targetId || '';
    const canvasId = currentCanvasId();
    if(!targetId || !canvasId || !canvasReadyForTarget(canvasId, targetId)) return;
    if(ext.workflowCheckpointStopped?.(targetId)){
      clearRecord();
      removeBackgroundFrame();
      return;
    }

    let state = runnerStateForTarget(targetId);
    let stateStatus = String(state?.status || '');

    // P0-4 / P1-3: if the record was written for a different session than what
    // the canvas currently reports, this record belongs to a superseded run.
    // Do NOT touch anything; just drop the record so the iframe can go away.
    if(sessionIdMismatch(record, targetId)){
      clearRecord();
      return;
    }
    if(!isWorkflowRunnerTarget(targetId)){
      if(nodePendingRecord(targetId)){
        writeBusyNodeRecord(canvasId, targetId, targetId);
        return;
      }
      clearRecord();
      return;
    }
    if(stateActiveNodeLocked(canvasId, state)){
      writeBusyNodeRecord(canvasId, targetId, state.active_node_id);
      return;
    }
    if(shouldWaitForHandoffPending(canvasId, targetId, state, record)) return;
    if(stateStatus === 'paused_failed'){
      writeRecord({canvasId, targetId, status:'paused_failed', lastError:String(state.last_error || '')});
      return;
    }
    if(stateStatus === 'waiting_pending' && pendingCountForTarget(targetId) > 0){
      writeRecord({canvasId, targetId, status:'waiting_pending'});
      return;
    }

    runnerWorkBusy = true;
    try {
      const runWork = async () => {
        if(state){
          const normalized = await normalizeCheckpointBeforeResume(canvasId, targetId, state);
          if(normalized.completed) return;
          state = normalized.state || state;
          stateStatus = String(state?.status || '');
        }
        if(state && hasFn('resumeCheckpointedCascadeIfNeeded')){
          writeRecord({canvasId, targetId, status:'running'});
          await callFn('resumeCheckpointedCascadeIfNeeded', [{targetId, force:true}]);
          if(workflowRunnerCompleted(targetId)) markRunnerCompleted(canvasId, targetId);
          return;
        }

        if(!activeRecord(record)) return;
        // P1-3 fix: without a valid cascade_resume session there is nothing
        // safe to do here. Previously we would fall back to a full
        // startCheckpointedCascade / runNodeCascade, which restarts the run
        // from the first node -- and if the reason there is no state is that
        // the user pressed Stop (state was cleared) or the main tab saved a
        // fresh session that we haven't loaded yet, that fallback duplicates
        // submits. Instead, refresh any in-flight pending polls and let the
        // event-driven advance path (advanceCheckpointCascadeAfterPendingSuccess)
        // take over. If pending completions have already been written, the
        // main tab (or a later save that carries cascade_resume) will pick up
        // from there. Do NOT auto-start a brand new session in the iframe.
        resumePendingTasksSafe();
      };
      if(ext.withWorkflowLock){
        await ext.withWorkflowLock(canvasId, targetId, {mode:'background-runner'}, runWork);
      } else {
        await runWork();
      }
    } catch(err) {
      if(ext.isWorkflowLockError?.(err)){
        writeRecord({canvasId, targetId, status:'running'});
        return;
      }
      writeRecord({canvasId, targetId, status:'paused_failed', lastError:String(err?.message || err || '')});
      console.warn('[canvas-ext] background runner work failed', err);
    } finally {
      runnerWorkBusy = false;
    }
  }

  function updateRunnerPageStatus(){
    if(!isRunnerPage()) return;
    const targetId = new URLSearchParams(location.search).get('target') || readRecord()?.targetId || '';
    const canvasId = currentCanvasId();
    if(!targetId || !canvasId) return;
    if(!canvasReadyForTarget(canvasId, targetId)) return;
    if(ext.workflowCheckpointStopped?.(targetId)){
      clearRecord();
      removeBackgroundFrame();
      return;
    }

    const state = runnerStateForTarget(targetId);
    const pendingCount = pendingCountForTarget(targetId);
    if(!isWorkflowRunnerTarget(targetId)){
      if(nodePendingRecord(targetId)){
        writeBusyNodeRecord(canvasId, targetId, targetId);
        return;
      }
      clearRecord();
      return;
    }
    if(stateActiveNodeLocked(canvasId, state)){
      writeBusyNodeRecord(canvasId, targetId, state.active_node_id);
      return;
    }
    if(state?.status === 'paused_failed'){
      writeRecord({canvasId, targetId, status:'paused_failed', lastError:String(state.last_error || '')});
      return;
    }
    if(state){
      writeRecord({canvasId, targetId, status:String(state.status || 'running')});
      return;
    }
    if(pendingCount > 0){
      writeRecord({canvasId, targetId, status:'waiting_pending'});
      return;
    }
    const order = computeOrderForTarget(targetId);
    if(order.length && firstIncompleteIndex(order, state) < 0){
      writeRecord({canvasId, targetId, status:'completed', completedAt:Date.now()});
      setTimeout(() => {
        const latest = readRecord();
        if(latest?.canvasId === canvasId && latest?.targetId === targetId && latest?.status === 'completed') clearRecord();
      }, 1200);
      return;
    }
    const record = readRecord();
    if(activeRecord(record)){
      writeRecord({canvasId, targetId, status:'running'});
    }
  }

  async function flushRunnerStateBeforeLeave(){
    if(isRunnerPage()) return;
    const record = readRecord();
    const targetId = String(record?.targetId || '');
    const canvasId = currentCanvasId();
    if(!canvasId || !targetId || !canvasReadyForTarget(canvasId, targetId) || !isWorkflowRunnerTarget(targetId)) return;
    const state = runnerStateForTarget(targetId);
    const activeNodeId = String(state?.active_node_id || record?.lockedNodeId || '');
    if(activeNodeId && (stateActiveNodeLocked(canvasId, state) || nodePendingRecord(activeNodeId))){
      writeBusyNodeRecord(canvasId, targetId, activeNodeId);
    } else if(state && ['running','waiting_pending'].includes(String(state.status || ''))){
      markRunnerActive(targetId);
    }
    try {
      if(typeof saveCanvas === 'function') await saveCanvas();
      else if(typeof scheduleSave === 'function') scheduleSave();
    } catch(err) {
      console.warn('[canvas-ext] background pre-return save failed', err);
    }
  }

  function canvasResumeState(canvasData){
    const state = canvasData?.settings?.cascade_resume;
    return state && typeof state === 'object' ? state : null;
  }

  async function recoverActiveCanvasRecord(){
    if(isRunnerPage() || recoveryBusy) return false;
    const now = Date.now();
    if(now - lastRecoveryAt < 8000) return false;
    lastRecoveryAt = now;
    recoveryBusy = true;
    try {
      const data = await fetch('/api/custom/canvas/resume-states', {cache:'no-store'}).then(r => r.ok ? r.json() : null);
      const states = Array.isArray(data?.states) ? data.states : [];
      const ownerToken = currentOwnerToken();
      const state = states.find(item => item?.canvas_id && item?.target_id && ACTIVE_STATUSES.has(String(item.status || '')) && (!item.owner_token || String(item.owner_token) === ownerToken));
      if(!state){
        clearRecord();
        removeBackgroundFrame();
        return false;
      }
      writeRecord({
        canvasId: String(state.canvas_id || ''),
        targetId: String(state.target_id || ''),
        status: String(state.status || 'running'),
        // session_id lets the iframe (once loaded) match the record against the
        // canvas's cascade_resume.session_id and refuse work if a new session
        // has already superseded this one (P0-4 / P1-3).
        session_id: String(state.session_id || ''),
        startedAt: now,
        recoveredAt: now,
        lastError: String(state.last_error || '')
      });
      ensureBackgroundFrame();
      return true;
    } catch(err) {
      console.warn('[canvas-ext] background recovery failed', err);
      return false;
    } finally {
      recoveryBusy = false;
    }
  }

  function scheduleBackgroundRecovery(delay=5000){
    stopBackgroundRecovery();
    backgroundTimer = setTimeout(async () => {
      const hasWork = await recoverActiveCanvasRecord().catch(() => false);
      if(hasWork) scheduleBackgroundRecovery(document.hidden ? 15000 : 7000);
      else stopBackgroundRecovery();
    }, Math.max(1000, Number(delay) || 5000));
  }

  function installRunHooks(){
    if(installRunHooks.done) return;
    installRunHooks.done = true;
    if(hasFn('runNodeCascade')){
      try {
        const original = eval('runNodeCascade');
        if(original?.name !== 'canvasExtBackgroundRunNodeCascade'){
          runNodeCascade = async function canvasExtBackgroundRunNodeCascade(nodeId){
            if(isWorkflowRunnerTarget(nodeId)) markRunnerActive(nodeId);
            const result = await original.apply(this, arguments);
            if(isWorkflowRunnerTarget(nodeId)) await markRunnerAfterWork(nodeId);
            return result;
          };
        }
      } catch(err) {
        console.warn('[canvas-ext] background run hook failed', err);
      }
    }
    if(hasFn('handleCheckpointedCascadeButton')){
      try {
        const originalCheckpoint = eval('handleCheckpointedCascadeButton');
        if(originalCheckpoint?.name !== 'canvasExtBackgroundCheckpointButton'){
          handleCheckpointedCascadeButton = async function canvasExtBackgroundCheckpointButton(nodeId){
            const wasActive = isWorkflowRunnerTarget(nodeId) && ['running','waiting_pending'].includes(String(runnerStateForTarget(nodeId)?.status || ''));
            if(isWorkflowRunnerTarget(nodeId) && !wasActive) markRunnerActive(nodeId);
            const result = await originalCheckpoint.apply(this, arguments);
            if(isWorkflowRunnerTarget(nodeId)){
              const state = runnerStateForTarget(nodeId);
              if(workflowRunnerCompleted(nodeId)) {
                await clearCheckpointStateSafe();
                markRunnerCompleted(currentCanvasId(), nodeId);
              }
              else if(state && ['running','waiting_pending'].includes(String(state.status || 'running'))) markRunnerActive(nodeId);
              else if(wasActive) clearRecord();
            }
            return result;
          };
        }
      } catch(err) {
        console.warn('[canvas-ext] background checkpoint hook failed', err);
      }
    }
    if(hasFn('requestCascadeStop')){
      try {
        const originalStop = eval('requestCascadeStop');
        if(originalStop?.name !== 'canvasExtBackgroundRequestCascadeStop'){
          requestCascadeStop = function canvasExtBackgroundRequestCascadeStop(nodeId){
            if(isWorkflowRunnerTarget(nodeId)) clearRecord();
            stopBackgroundRecovery();
            removeBackgroundFrame();
            return originalStop.apply(this, arguments);
          };
        }
      } catch(err) {
        console.warn('[canvas-ext] background stop hook failed', err);
      }
    }
    if(hasFn('returnToCanvasManager')){
      try {
        const originalReturn = eval('returnToCanvasManager');
        if(originalReturn?.name !== 'canvasExtBackgroundReturnToCanvasManager'){
          returnToCanvasManager = async function canvasExtBackgroundReturnToCanvasManager(){
            await flushRunnerStateBeforeLeave();
            const result = await originalReturn.apply(this, arguments);
            setTimeout(ensureBackgroundFrame, 250);
            return result;
          };
        }
      } catch(err) {
        console.warn('[canvas-ext] background return hook failed', err);
      }
    }
  }

  function boot(){
    installRunHooks();
    recoverActiveCanvasRecord().then(hasWork => {
      if(hasWork) scheduleBackgroundRecovery(2500);
      else stopBackgroundRecovery();
    });
    ensureBackgroundFrame();
    updateRunnerPageStatus();
    ensureRunnerPageWork();
  }

  window.addEventListener('storage', event => {
    if(event.key !== KEY) return;
    const record = readRecord();
    if(activeRecord(record)){
      scheduleBackgroundRecovery(0);
      ensureBackgroundFrame();
    } else {
      stopBackgroundRecovery();
      removeBackgroundFrame();
    }
  });

  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  setTimeout(boot, 500);
  setTimeout(boot, 1500);
  setInterval(() => {
    installRunHooks();
    const record = readRecord();
    if(activeRecord(record)){
      scheduleBackgroundRecovery(0);
      ensureBackgroundFrame();
    }
    updateRunnerPageStatus();
    ensureRunnerPageWork();
  }, RUNNER_POLL_MS);
})();
