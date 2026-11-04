(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.batchRunnerV2Installed) return;
  ext.batchRunnerV2Installed = true;

  const TYPE = 'batchRunnerV2';
  const API = '/api/custom/canvas/batch-runner';
  const STOP_KEY = 'canvas_ext_batch_runner_stops_v1';
  const FRAME_ID = 'canvasExtBatchRunnerFrame';
  const ACTIVE_STATUSES = new Set(['running', 'waiting_pending']);
  const RUN_TYPES = new Set(['generator', 'msgen', 'comfy', 'ltxDirector', 'llm', 'video', 'rh']);
  const IMAGE_RETRY_TYPES = new Set(['generator', 'video']);
  const busySessions = new Set();
  const taskSessionMap = new Map();
  let backgroundTimer = 0;
  let backgroundBusy = false;

  ext.state = ext.state || {};

  function hasFn(name){
    try { return typeof window[name] === 'function' || typeof eval(name) === 'function'; }
    catch(_e){ return false; }
  }

  function getFn(name){
    try { return window[name] || eval(name); }
    catch(_e){ return null; }
  }

  function replaceFn(name, fn){
    try { eval(`${name} = fn`); } catch(_e) {}
    try { window[name] = fn; } catch(_e) {}
  }

  function callFn(name, args){
    const fn = getFn(name);
    if(typeof fn !== 'function') throw new Error(`${name} is not available`);
    return fn.apply(window, args || []);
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

  function getNode(id){
    return getNodes().find(node => String(node?.id || '') === String(id || '')) || null;
  }

  function currentCanvasId(){
    const current = getCanvas();
    if(current?.id) return String(current.id);
    try { return new URLSearchParams(location.search).get('id') || ''; }
    catch(_e){ return ''; }
  }

  function now(){
    return Date.now();
  }

  function sleep(ms){
    return new Promise(resolve => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
  }

  function toast(message){
    try {
      if(typeof setStatus === 'function') setStatus(String(message || ''));
      else ext.toast?.(String(message || ''));
    } catch(_e){}
  }

  function escapeHtml(value){
    return String(value ?? '').replace(/[&<>"']/g, ch => ({
      '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
    }[ch]));
  }

  function escapeAttr(value){
    return escapeHtml(value);
  }

  function uidLocal(prefix='batch'){
    try {
      if(typeof uid === 'function') return uid(prefix);
    } catch(_e){}
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  function getRunnerOwnerToken(){
    try {
      const key = 'canvas_ext_batch_runner_owner_token_v1';
      let token = sessionStorage.getItem(key);
      if(!token){
        token = uidLocal('owner');
        sessionStorage.setItem(key, token);
      }
      return token;
    } catch(_e){
      return uidLocal('owner');
    }
  }

  function defaultPointLocal(dx=220, dy=0){
    try {
      if(typeof defaultPoint === 'function') return defaultPoint(dx, dy);
    } catch(_e){}
    return {x:120 + dx, y:120 + dy};
  }

  function scheduleSaveSafe(){
    try { if(typeof scheduleSave === 'function') scheduleSave(); } catch(_e){}
  }

  async function saveNowSafe(){
    try {
      if(typeof saveCanvas === 'function') return await saveCanvas();
      if(typeof scheduleSave === 'function') scheduleSave();
    } catch(err) {
      console.warn('[canvas-ext] batch runner save failed', err);
    }
    return null;
  }

  const renderQueue = new Set();
  let renderQueueAll = false;
  let renderQueueTimer = 0;

  function flushRenderQueue(){
    renderQueueTimer = 0;
    const ids = Array.from(renderQueue).filter(Boolean);
    renderQueue.clear();
    const shouldRenderAll = renderQueueAll;
    renderQueueAll = false;
    try {
      if(!shouldRenderAll && ids.length && typeof refreshNodes === 'function') refreshNodes(ids);
      else if(typeof render === 'function') render();
      ext.scheduleIconRefresh?.(document.getElementById('nodes') || document);
    } catch(err) {
      console.warn('[canvas-ext] batch runner render failed', err);
    }
  }

  function renderSafe(ids){
    if(Array.isArray(ids) && ids.length){
      ids.forEach(id => { if(id) renderQueue.add(String(id)); });
    } else {
      renderQueueAll = true;
    }
    if(renderQueueTimer) return;
    const raf = window.requestAnimationFrame || (cb => setTimeout(cb, 16));
    renderQueueTimer = raf(flushRenderQueue);
  }

  function canvasSettings(){
    const current = getCanvas();
    if(!current) return {};
    current.settings = current.settings && typeof current.settings === 'object' ? current.settings : {};
    return current.settings;
  }

  function batchSettings(){
    const settings = canvasSettings();
    settings.canvas_ext_batch_runner = settings.canvas_ext_batch_runner && typeof settings.canvas_ext_batch_runner === 'object'
      ? settings.canvas_ext_batch_runner
      : {};
    return settings.canvas_ext_batch_runner;
  }

  function writeCanvasBatchState(session){
    if(!session?.runner_id) return;
    batchSettings()[String(session.runner_id)] = {
      session_id: String(session.session_id || ''),
      runner_id: String(session.runner_id || ''),
      target_id: String(session.target_id || session.runner_id || ''),
      owner_token: String(session.owner_token || ''),
      status: String(session.status || ''),
      order: Array.isArray(session.order) ? [...session.order] : [],
      current_index: Math.max(0, Number(session.current_index || 0)),
      active_node_id: String(session.active_node_id || ''),
      failed_node_id: String(session.failed_node_id || ''),
      completed_nodes: Array.isArray(session.completed_nodes) ? [...session.completed_nodes] : [],
      last_error: String(session.last_error || ''),
      stop_requested: Boolean(session.stop_requested),
      updated_at: Number(session.updated_at || Date.now())
    };
    scheduleSaveSafe();
  }

  function localBatchState(runnerId){
    return batchSettings()[String(runnerId || '')] || null;
  }

  function outputUrlValue(item){
    if(!item) return '';
    if(typeof item === 'string') return item;
    return String(item.url || item.path || item.src || item.uri || '').trim();
  }

  function connectedOutputIds(nodeId){
    const id = String(nodeId || '');
    return getConnections()
      .filter(conn => String(conn?.from || '') === id)
      .map(conn => String(conn?.to || ''))
      .filter(Boolean);
  }

  function connectedOutputUrls(nodeId){
    const ids = new Set(connectedOutputIds(nodeId));
    const urls = [];
    for(const node of getNodes()){
      if(!ids.has(String(node?.id || '')) || node?.type !== 'output') continue;
      for(const item of node.images || []){
        const url = outputUrlValue(item);
        if(url) urls.push(url);
      }
    }
    return urls;
  }

  function generatedUrls(node){
    return (node?.generatedOutputs || []).map(outputUrlValue).filter(Boolean);
  }

  function nodeBaseline(node){
    return {
      generated: new Set(generatedUrls(node)),
      outputs: new Set(connectedOutputUrls(node?.id)),
      text: String(node?.outputText || '')
    };
  }

  function nodeHasNewResult(node, baseline){
    if(!node) return false;
    if(generatedUrls(node).some(url => !baseline.generated.has(url))) return true;
    if(connectedOutputUrls(node.id).some(url => !baseline.outputs.has(url))) return true;
    if(node.type === 'llm' && String(node.outputText || '') !== baseline.text) return true;
    return false;
  }

  function isRunNode(node){
    return RUN_TYPES.has(String(node?.type || ''));
  }

  function isBatchCreateType(type){
    const text = String(type || '');
    return text === TYPE || text === 'workflowRunner' || text === 'batchRunner' || text === 'batch-runner';
  }

  function isBatchRunnerTarget(targetId){
    return getNode(targetId)?.type === TYPE;
  }

  function computeOrder(targetId){
    const visited = new Set();
    const order = [];
    const visit = id => {
      const key = String(id || '');
      if(!key || visited.has(key)) return;
      visited.add(key);
      const node = getNode(key);
      if(!node) return;
      for(const conn of getConnections().filter(c => String(c?.to || '') === key)){
        const from = getNode(conn.from);
        if(!from) continue;
        if(isRunNode(from)){
          visit(from.id);
        } else if(from.type === 'output'){
          for(const upstream of getConnections().filter(c => String(c?.to || '') === String(from.id || ''))){
            const up = getNode(upstream.from);
            if(up && isRunNode(up)) visit(up.id);
          }
        }
      }
      if(isRunNode(node)) order.push(key);
    };
    visit(targetId);
    return order.filter((id, index, list) => id && list.indexOf(id) === index);
  }

  function progressText(session){
    const order = Array.isArray(session?.order) ? session.order : [];
    const index = Math.max(0, Number(session?.current_index || 0));
    if(!order.length) return '0/0';
    return `${Math.min(index, order.length)}/${order.length}`;
  }

  function statusLabel(status){
    if(status === 'running') return '运行中';
    if(status === 'waiting_pending') return '等待结果';
    if(status === 'paused_failed') return '失败暂停';
    if(status === 'completed' || status === 'done') return '已完成';
    if(status === 'stopped') return '已停止';
    return '未运行';
  }

  function batchError(message){
    const err = new Error(message || 'Batch runner stopped');
    err.canvasExtBatchStopped = true;
    return err;
  }

  function readStopStore(){
    try {
      const raw = localStorage.getItem(STOP_KEY);
      const data = raw ? JSON.parse(raw) : {};
      return data && typeof data === 'object' ? data : {};
    } catch(_e){ return {}; }
  }

  function writeStopStore(store){
    try { localStorage.setItem(STOP_KEY, JSON.stringify(store || {})); } catch(_e){}
  }

  function markStopped(session){
    const sessionId = String(session?.session_id || session || '');
    if(!sessionId) return;
    const store = readStopStore();
    store[sessionId] = {at:Date.now(), runner_id:String(session?.runner_id || '')};
    writeStopStore(store);
  }

  function clearStopped(sessionOrId){
    const sessionId = String(sessionOrId?.session_id || sessionOrId || '');
    if(!sessionId) return;
    const store = readStopStore();
    if(!store[sessionId]) return;
    delete store[sessionId];
    writeStopStore(store);
  }

  function isStoppedSession(sessionOrId){
    const sessionId = String(sessionOrId?.session_id || sessionOrId || '');
    if(!sessionId) return false;
    const store = readStopStore();
    return Boolean(store[sessionId]);
  }

  function cleanupOldStops(){
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const store = readStopStore();
    let changed = false;
    for(const [sid, item] of Object.entries(store)){
      if(Number(item?.at || 0) < cutoff){
        delete store[sid];
        changed = true;
      }
    }
    if(changed) writeStopStore(store);
  }

  function pendingSessionInfo(taskId=''){
    const id = String(taskId || '');
    const mapped = taskSessionMap.get(id);
    if(mapped) return mapped;
    for(const out of getNodes().filter(node => node?.type === 'output')){
      for(const pending of out._pending || []){
        if(id && String(pending?.canvasTaskId || '') !== id) continue;
        const targetId = String(pending?.cascadeTargetId || '');
        if(targetId && getNode(targetId)?.type === TYPE){
          return {runnerId:targetId, sessionId:String(localBatchState(targetId)?.session_id || '')};
        }
      }
    }
    return null;
  }

  function removePendingForTask(taskId){
    const id = String(taskId || '');
    if(!id) return false;
    let changed = false;
    for(const out of getNodes().filter(node => node?.type === 'output')){
      const before = Array.isArray(out._pending) ? out._pending : [];
      const next = before.filter(pending => String(pending?.canvasTaskId || '') !== id);
      if(next.length !== before.length){
        out._pending = next;
        changed = true;
      }
    }
    if(changed) scheduleSaveSafe();
    return changed;
  }

  function removePendingForRunner(runnerId){
    const id = String(runnerId || '');
    let changed = false;
    for(const out of getNodes().filter(node => node?.type === 'output')){
      const before = Array.isArray(out._pending) ? out._pending : [];
      const next = before.filter(pending => String(pending?.cascadeTargetId || '') !== id);
      if(next.length !== before.length){
        out._pending = next;
        changed = true;
      }
    }
    if(changed) scheduleSaveSafe();
    return changed;
  }

  function batchPendingCount(runnerId){
    const id = String(runnerId || '');
    let count = 0;
    for(const out of getNodes().filter(node => node?.type === 'output')){
      for(const pending of out._pending || []){
        if(String(pending?.cascadeTargetId || '') === id && !pending.failed) count += 1;
      }
    }
    return count;
  }

  function checkStop(session){
    if(!session) return;
    if(session.stop_requested || isStoppedSession(session)){
      throw batchError('已停止批量运行');
    }
  }

  async function apiJson(path, options={}){
    const res = await fetch(path, {
      ...options,
      headers: {
        'Content-Type':'application/json',
        ...(options.headers || {})
      }
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch(_e){}
    if(!res.ok) throw new Error(data?.detail || data?.message || text || 'Batch runner API failed');
    return data;
  }

  async function fetchSession(sessionId){
    if(!sessionId) return null;
    const data = await apiJson(`${API}/sessions?session_id=${encodeURIComponent(sessionId)}`, {cache:'no-store'});
    return data?.session || null;
  }

  async function startSession(payload){
    const data = await apiJson(`${API}/start`, {method:'POST', body:JSON.stringify(payload || {})});
    return data?.session || null;
  }

  async function updateSession(session, patch){
    if(!session?.session_id) return session;
    const data = await apiJson(`${API}/update`, {
      method:'POST',
      body:JSON.stringify({session_id:session.session_id, ...patch})
    });
    const next = data?.session || {...session, ...patch, updated_at:Date.now()};
    writeCanvasBatchState(next);
    return next;
  }

  async function stopSession(session){
    if(!session) return [];
    const data = await apiJson(`${API}/stop`, {
      method:'POST',
      body:JSON.stringify({
        session_id:session.session_id || '',
        canvas_id:session.canvas_id || currentCanvasId(),
        runner_id:session.runner_id || ''
      })
    });
    (data?.sessions || []).forEach(markStopped);
    return data?.sessions || [];
  }

  function providerList(){
    try {
      if(typeof imageApiProviders === 'function') return imageApiProviders() || [];
    } catch(_e){}
    try {
      return Array.isArray(apiProviders) ? apiProviders.filter(p => p.enabled !== false && (p.image_models || []).length) : [];
    } catch(_e){}
    return [];
  }

  function modelsForProvider(providerId){
    try {
      if(typeof providerImageModels === 'function') return providerImageModels(providerId) || [];
    } catch(_e){}
    return providerList().find(item => String(item.id || '') === String(providerId || ''))?.image_models || [];
  }

  function firstProviderId(){
    return providerList()[0]?.id || '';
  }

  function firstModelId(providerId){
    return modelsForProvider(providerId)[0] || '';
  }

  function normalizeRule(rule){
    const providerId = String(rule?.providerId || rule?.apiProvider || firstProviderId() || '').trim();
    const model = String(rule?.model || firstModelId(providerId) || '').trim();
    const resolution = String(rule?.resolution || '').trim().toLowerCase();
    return {
      providerId,
      model,
      resolution:['1k', '2k', '4k'].includes(resolution) ? resolution : '',
      count:Math.max(1, Math.min(20, Number(rule?.count || 1)))
    };
  }

  function retryConfig(runner){
    runner.retryProtection = runner.retryProtection && typeof runner.retryProtection === 'object' ? runner.retryProtection : {};
    if(!Array.isArray(runner.retryProtection.rules) || !runner.retryProtection.rules.length){
      const providerId = firstProviderId();
      const model = firstModelId(providerId);
      runner.retryProtection.rules = providerId && model ? [{providerId, model, resolution:'2k', count:2}] : [];
    }
    runner.retryProtection.rules = runner.retryProtection.rules.map(normalizeRule).filter(rule => rule.providerId && rule.model);
    return runner.retryProtection;
  }

  function retryRules(runner){
    const config = retryConfig(runner);
    return config.enabled ? config.rules || [] : [];
  }

  function applyRetryRule(node, rule){
    const original = {
      apiProvider:node.apiProvider,
      model:node.model,
      resolution:node.resolution,
      msResolution:node.msResolution
    };
    if(rule?.providerId && Object.prototype.hasOwnProperty.call(node, 'apiProvider')) node.apiProvider = rule.providerId;
    if(rule?.model && Object.prototype.hasOwnProperty.call(node, 'model')) node.model = rule.model;
    if(rule?.resolution){
      if(Object.prototype.hasOwnProperty.call(node, 'resolution')) node.resolution = rule.resolution;
      if(Object.prototype.hasOwnProperty.call(node, 'msResolution')) node.msResolution = rule.resolution;
    }
    return () => {
      Object.assign(node, original);
    };
  }

  function nodeCount(node){
    if(!node) return 1;
    if(['generator', 'msgen'].includes(node.type)) return Math.max(1, Math.min(8, Number(node.count || 1)));
    return 1;
  }

  ext.batchRunnerBuildSubmitHeaders = function(headers, _payload, submitMeta){
    const active = ext.state.batchRunnerActiveSubmit;
    if(!active || !headers || !submitMeta) return headers;
    if(String(submitMeta.nodeId || '') !== String(active.nodeId || '')) return headers;
    const slot = Math.max(1, Number(active.slotCounter || 0) + 1);
    active.slotCounter = slot;
    headers['X-Canvas-Session-Id'] = String(active.sessionId || '');
    headers['X-Canvas-Step-Id'] = String(active.stepId || '');
    headers['X-Canvas-Batch-Runner'] = '1';
    headers['X-Canvas-Batch-Session-Id'] = String(active.sessionId || '');
    headers['X-Canvas-Batch-Runner-Id'] = String(active.runnerId || '');
    headers['X-Canvas-Batch-Node-Id'] = String(active.nodeId || '');
    headers['X-Canvas-Batch-Step'] = String(active.stepId || '');
    headers['X-Canvas-Batch-Slot-Index'] = String(slot);
    headers['X-Canvas-Batch-Size'] = String(active.batchSize || 1);
    headers['X-Canvas-Batch-Attempt'] = String(active.attempt || 1);
    return headers;
  };

  async function withBatchSubmitContext(session, node, index, attempt, fn){
    const previous = ext.state.batchRunnerActiveSubmit;
    ext.state.batchRunnerActiveSubmit = {
      sessionId:String(session.session_id || ''),
      runnerId:String(session.runner_id || ''),
      nodeId:String(node.id || ''),
      stepId:`${String(session.session_id || '')}:${index}:${String(node.id || '')}`,
      attempt:Math.max(1, Number(attempt || 1)),
      batchSize:nodeCount(node),
      slotCounter:0
    };
    try {
      return await fn();
    } finally {
      ext.state.batchRunnerActiveSubmit = previous || null;
    }
  }

  function installTaskCreatePatches(){
    if(hasFn('createCanvasImageTask')){
      const original = getFn('createCanvasImageTask');
      if(original && !original.__canvasExtBatchRunnerWrapped){
        const wrapped = async function canvasExtBatchCreateCanvasImageTask(payload, options={}){
          const active = ext.state.batchRunnerActiveSubmit;
          const result = await original.apply(this, arguments);
          const taskId = String(result?.task_id || result?.id || '');
          if(active && taskId) taskSessionMap.set(taskId, {
            sessionId:String(active.sessionId || ''),
            runnerId:String(active.runnerId || ''),
            nodeId:String(active.nodeId || ''),
            attempt:Number(active.attempt || 1)
          });
          return result;
        };
        wrapped.__canvasExtBatchRunnerWrapped = true;
        replaceFn('createCanvasImageTask', wrapped);
      }
    }
    if(hasFn('createCanvasComfyTask')){
      const original = getFn('createCanvasComfyTask');
      if(original && !original.__canvasExtBatchRunnerWrapped){
        const wrapped = async function canvasExtBatchCreateCanvasComfyTask(payload, options={}){
          const active = ext.state.batchRunnerActiveSubmit;
          const result = await original.apply(this, arguments);
          const taskId = String(result?.task_id || result?.id || '');
          if(active && taskId) taskSessionMap.set(taskId, {
            sessionId:String(active.sessionId || ''),
            runnerId:String(active.runnerId || ''),
            nodeId:String(active.nodeId || ''),
            attempt:Number(active.attempt || 1)
          });
          return result;
        };
        wrapped.__canvasExtBatchRunnerWrapped = true;
        replaceFn('createCanvasComfyTask', wrapped);
      }
    }
  }

  function installCompleteGuardPatch(){
    if(installCompleteGuardPatch.done || !hasFn('completeCanvasImageTask')) return;
    installCompleteGuardPatch.done = true;
    const originalComplete = getFn('completeCanvasImageTask');
    replaceFn('completeCanvasImageTask', function canvasExtBatchCompleteCanvasImageTask(taskId, result){
      const info = pendingSessionInfo(taskId);
      if(info?.sessionId && isStoppedSession(info.sessionId)){
        removePendingForTask(taskId);
        return null;
      }
      return originalComplete.apply(this, arguments);
    });
    if(hasFn('failCanvasImageTask')){
      const originalFail = getFn('failCanvasImageTask');
      replaceFn('failCanvasImageTask', function canvasExtBatchFailCanvasImageTask(taskId, message, taskData){
        const info = pendingSessionInfo(taskId);
        if(info?.sessionId && isStoppedSession(info.sessionId)){
          removePendingForTask(taskId);
          return null;
        }
        return originalFail.apply(this, arguments);
      });
    }
  }

  async function runNodeDirect(node, session, index, attempt){
    const opts = {
      cascade:true,
      cascadeTargetId:String(session.runner_id || ''),
      canvasExtBatchSessionId:String(session.session_id || '')
    };
    return withBatchSubmitContext(session, node, index, attempt, async () => {
      if(node.type === 'generator') return callFn('runGenerator', [node.id, opts]);
      if(node.type === 'msgen') return callFn('runMsGenNode', [node.id, opts]);
      if(node.type === 'comfy') return callFn('runComfyNode', [node.id, opts]);
      if(node.type === 'ltxDirector') return callFn('runLTXDirectorNode', [node.id, opts]);
      if(node.type === 'llm') return callFn('runLLMNode', [node.id, opts]);
      if(node.type === 'video') return callFn('runVideoNode', [node.id, opts]);
      if(node.type === 'rh') return callFn('runRhNode', [node.id, opts]);
      return null;
    });
  }

  async function waitForExistingPending(node, session, baseline){
    const started = Date.now();
    while(Date.now() - started < 45 * 60 * 1000){
      checkStop(session);
      try { ext.resumePendingTasks?.(); } catch(_e){}
      if(nodeHasNewResult(node, baseline)) return true;
      if(batchPendingCount(session.runner_id) <= 0) break;
      await sleep(1800);
    }
    return nodeHasNewResult(node, baseline);
  }

  function setRunStatus(node, status, label='', error=''){
    if(!node) return;
    node.runStatus = status || '';
    node.runError = error || '';
    node._cascadeFailed = status === 'failed';
    node._cascadeIdx = label || '';
    node.running = status === 'running';
  }

  async function runNodeWithRetry(session, runner, node, index){
    const baseline = nodeBaseline(node);
    const attempts = [{rule:null, label:'当前配置', attempt:1}];
    retryRules(runner).forEach((rule, ruleIndex) => {
      for(let i = 1; i <= Math.max(1, Number(rule.count || 1)); i++){
        attempts.push({rule, label:`保护 ${ruleIndex + 1}.${i}`, attempt:attempts.length + 1});
      }
    });
    let lastError = null;
    for(let i = 0; i < attempts.length; i++){
      const item = attempts[i];
      checkStop(session);
      const restore = item.rule ? applyRetryRule(node, item.rule) : () => {};
      try {
        const suffix = attempts.length > 1 ? ` ${i + 1}/${attempts.length}` : '';
        setRunStatus(node, 'running', `${index + 1}/${session.order.length}${suffix}`);
        renderSafe([node.id, session.runner_id]);
        toast(`批量运行 ${index + 1}/${session.order.length}: ${node.type}`);
        await runNodeDirect(node, session, index, item.attempt);
        checkStop(session);
        let hasResult = nodeHasNewResult(node, baseline);
        if(!hasResult && node.type !== 'llm'){
          // Some upstream nodes legitimately finish without generatedOutputs
          // if they only updated a connected output. Give pending recovery one pass.
          hasResult = await waitForExistingPending(node, session, baseline);
        }
        if(!hasResult && node.type !== 'llm'){
          throw new Error('节点未产生新结果，请检查提示词、参考图或模型配置');
        }
        setRunStatus(node, 'done', `${index + 1}/${session.order.length}`);
        renderSafe([node.id, session.runner_id]);
        return true;
      } catch(err) {
        if(err?.canvasExtBatchStopped) throw err;
        if(ext.isNodeLockError?.(err)){
          const ok = await waitForExistingPending(node, session, baseline);
          if(ok){
            setRunStatus(node, 'done', `${index + 1}/${session.order.length}`);
            renderSafe([node.id, session.runner_id]);
            return true;
          }
        }
        lastError = err;
      } finally {
        restore();
      }
    }
    const message = lastError?.message || String(lastError || '批量运行失败');
    setRunStatus(node, 'failed', `${index + 1}/${session.order.length}`, message);
    renderSafe([node.id, session.runner_id]);
    throw new Error(message);
  }

  function clearRunStatuses(session){
    const ids = [...new Set([...(session?.order || []), session?.runner_id].filter(Boolean))];
    ids.forEach(id => {
      const node = getNode(id);
      if(!node || node.runStatus === 'failed') return;
      node.runStatus = '';
      node._cascadeIdx = '';
      node._cascadeFailed = false;
      node.running = false;
    });
    renderSafe(ids);
  }

  async function runSession(session, options={}){
    const key = `${session.canvas_id || currentCanvasId()}::${session.runner_id}`;
    if(busySessions.has(key)) return session;
    const ownerToken = String(session.owner_token || getRunnerOwnerToken());
    busySessions.add(key);
    let current = session;
    const runner = getNode(current.runner_id) || getNode(current.target_id) || {};
    try {
      current = await updateSession(current, {status:'running', stop_requested:false, last_error:'', owner_token:ownerToken});
      const completed = new Set((current.completed_nodes || []).map(String));
      let startIndex = Math.max(0, Number(current.current_index || 0));
      const order = Array.isArray(current.order) && current.order.length ? current.order : computeOrder(current.runner_id);
      current.order = order;
      for(let i = startIndex; i < order.length; i++){
        checkStop(current);
        const node = getNode(order[i]);
        if(!node || !isRunNode(node)){
          completed.add(order[i]);
          continue;
        }
        if(completed.has(String(node.id))){
          continue;
        }
        current = await updateSession(current, {
          status:'running',
          order,
          current_index:i,
          active_node_id:node.id,
          failed_node_id:'',
          completed_nodes:[...completed],
          last_error:''
        });
        writeCanvasBatchState(current);
        await runNodeWithRetry(current, runner, node, i);
        completed.add(String(node.id));
        current = await updateSession(current, {
          status:'running',
          current_index:i + 1,
          active_node_id:'',
          completed_nodes:[...completed],
          last_error:''
        });
        await saveNowSafe();
      }
      current = await updateSession(current, {
        status:'completed',
        current_index:order.length,
        active_node_id:'',
        failed_node_id:'',
        completed_nodes:[...completed],
        last_error:'',
        stop_requested:false
      });
      toast('批量运行已完成');
      setTimeout(() => clearRunStatuses(current), 2500);
      await saveNowSafe();
      stopBackgroundRecovery();
      removeBackgroundFrame();
      if(typeof ext.wakeCanvasRunStatusPolling === 'function'){
        ext.wakeCanvasRunStatusPolling('batch-completed');
      }
      return current;
    } catch(err) {
      if(err?.canvasExtBatchStopped){
        current = await updateSession(current, {
          status:'stopped',
          stop_requested:true,
          last_error:err.message || 'stopped'
        });
        markStopped(current);
        removePendingForRunner(current.runner_id);
        toast('批量运行已停止');
        await saveNowSafe();
        stopBackgroundRecovery();
        if(typeof ext.wakeCanvasRunStatusPolling === 'function'){
          ext.wakeCanvasRunStatusPolling('batch-stopped');
        }
        return current;
      }
      const activeNode = String(current?.active_node_id || '');
      current = await updateSession(current, {
        status:'paused_failed',
        failed_node_id:activeNode,
        last_error:err?.message || String(err || '批量运行失败')
      });
      toast(current.last_error || '批量运行失败');
      await saveNowSafe();
      ensureBackgroundFrameForSession(current);
      return current;
    } finally {
      busySessions.delete(key);
      writeCanvasBatchState(current);
      renderSafe([current?.runner_id].filter(Boolean));
    }
  }

  async function startBatchRunner(targetId, options={}){
    const runnerId = String(targetId || '');
    const canvasId = currentCanvasId();
    if(!canvasId || !runnerId) return;
    if(getNode(runnerId)?.type !== TYPE){
      toast('请连接并运行“批量运行”节点');
      return;
    }
    const order = options.session?.order?.length ? options.session.order : computeOrder(runnerId);
    if(!order.length){
      toast('没有可运行的上游生成节点');
      return;
    }
    const existing = options.session || null;
    const ownerToken = String(options.ownerToken || getRunnerOwnerToken());
    const payload = existing ? existing : await startSession({
      canvas_id:canvasId,
      runner_id:runnerId,
      target_id:runnerId,
      order,
      current_index:Math.max(0, Number(options.currentIndex || existing?.current_index || 0)),
      completed_nodes:existing?.completed_nodes || [],
      owner_token: ownerToken
    });
    if(!payload) return;
    let session = {...payload, order:payload.order?.length ? payload.order : order, owner_token: String(payload.owner_token || ownerToken)};
    if(ACTIVE_STATUSES.has(String(session.status || '')) && session.owner_token && String(session.owner_token) !== ownerToken){
      toast('该批量任务正在由其他页面运行');
      ensureBackgroundFrameForSession(session);
      return session;
    }
    if(String(session.status || '') !== 'stopped' && !session.stop_requested){
      clearStopped(session);
    }
    writeCanvasBatchState(session);
    if(typeof ext.wakeCanvasRunStatusPolling === 'function'){
      ext.wakeCanvasRunStatusPolling('batch-start');
    }
    if(!options.background) scheduleBackgroundRecovery(0);
    renderSafe([runnerId]);
    const run = () => runSession(session, options);
    try {
      if(ext.withWorkflowLock){
        return await ext.withWorkflowLock(canvasId, runnerId, {mode:'batch-runner-v2'}, run);
      }
      return await run();
    } catch(err) {
      if(ext.isWorkflowLockError?.(err)){
        toast('批量运行已在其它页面执行');
        ensureBackgroundFrameForSession(session);
        return session;
      }
      throw err;
    }
  }

  async function stopBatchRunner(targetId){
    const runnerId = String(targetId || '');
    const state = localBatchState(runnerId);
    const session = state?.session_id ? (await fetchSession(state.session_id).catch(() => null)) || state : state;
    if(!session){
      removePendingForRunner(runnerId);
      stopBackgroundRecovery();
      toast('已停止');
      return;
    }
    await stopSession(session);
    markStopped({...session, runner_id:runnerId});
    removePendingForRunner(runnerId);
    writeCanvasBatchState({...session, status:'stopped', stop_requested:true, updated_at:Date.now()});
    const ids = [...new Set([runnerId, ...(session.order || [])].filter(Boolean))];
    ids.forEach(id => {
      const node = getNode(id);
      if(node && node.runStatus !== 'failed') setRunStatus(node, '', '');
      if(node) node.running = false;
    });
    renderSafe(ids);
    await saveNowSafe();
    stopBackgroundRecovery();
    toast('批量运行已停止');
  }

  async function continueBatchRunner(targetId){
    const runnerId = String(targetId || '');
    const state = localBatchState(runnerId);
    const session = state?.session_id ? await fetchSession(state.session_id).catch(() => null) : null;
    if(!session){
      return startBatchRunner(runnerId);
    }
    const resumed = {
      ...session,
      status:'running',
      stop_requested:false,
      current_index:Math.max(0, Number(session.current_index || 0)),
      owner_token:String(session.owner_token || getRunnerOwnerToken())
    };
    if(ACTIVE_STATUSES.has(String(session.status || '')) && resumed.owner_token && String(resumed.owner_token) !== getRunnerOwnerToken()){
      toast('该批量任务正在由其他页面运行');
      ensureBackgroundFrameForSession(session);
      return session;
    }
    return startBatchRunner(runnerId, {session:resumed, resume:true, ownerToken:String(resumed.owner_token || getRunnerOwnerToken())});
  }

  function addBatchRunnerV2Node(point){
    const p = point || defaultPointLocal(220, 0);
    const node = {
      id:uidLocal('batch'),
      type:TYPE,
      x:p.x,
      y:p.y,
      w:390,
      h:270,
      title:'批量运行',
      retryProtection:{enabled:false, rules:[]}
    };
    return callFn('addNode', [node]);
  }

  ext.addBatchRunnerV2Node = addBatchRunnerV2Node;
  window.addBatchRunnerV2Node = addBatchRunnerV2Node;
  ext.isBatchRunnerV2Target = isBatchRunnerTarget;

  function providerOptions(selected){
    const providers = providerList();
    return providers.map(item => `<option value="${escapeAttr(item.id || '')}" ${String(item.id || '') === String(selected || '') ? 'selected' : ''}>${escapeHtml(item.name || item.id || 'API')}</option>`).join('');
  }

  function modelOptions(providerId, selected){
    return modelsForProvider(providerId).map(model => `<option value="${escapeAttr(model)}" ${String(model) === String(selected || '') ? 'selected' : ''}>${escapeHtml(model)}</option>`).join('');
  }

  function retryRulesHtml(node){
    const config = retryConfig(node);
    const rows = (config.rules || []).map((rule, index) => `
      <div class="batch-v2-rule" data-rule-index="${index}">
        <select data-rule-provider>${providerOptions(rule.providerId)}</select>
        <select data-rule-model>${modelOptions(rule.providerId, rule.model)}</select>
        <select data-rule-resolution>
          <option value="">节点分辨率</option>
          <option value="1k" ${rule.resolution === '1k' ? 'selected' : ''}>1K</option>
          <option value="2k" ${rule.resolution === '2k' ? 'selected' : ''}>2K</option>
          <option value="4k" ${rule.resolution === '4k' ? 'selected' : ''}>4K</option>
        </select>
        <input data-rule-count type="number" min="1" max="20" step="1" value="${Number(rule.count || 1)}">
        <button type="button" data-rule-up title="上移"><i data-lucide="chevron-up"></i></button>
        <button type="button" data-rule-down title="下移"><i data-lucide="chevron-down"></i></button>
        <button type="button" data-rule-delete title="删除"><i data-lucide="trash-2"></i></button>
      </div>
    `).join('');
    return `<div class="batch-v2-rules" ${config.enabled ? '' : 'hidden'}>${rows}<button type="button" class="batch-v2-add-rule" data-rule-add><i data-lucide="plus"></i><span>添加重试规则</span></button></div>`;
  }

  function renderBatchRunnerNode(el, node){
    el.classList.add('batch-runner-v2-node');
    const title = el.querySelector('.node-title');
    if(title) title.textContent = node.title || '批量运行';
    const body = el.querySelector('.node-body');
    if(!body) return el;
    const state = localBatchState(node.id) || {};
    const order = computeOrder(node.id);
    const status = String(state.status || '');
    const isActive = ACTIVE_STATUSES.has(status);
    const failed = status === 'paused_failed';
    const stopped = status === 'stopped' || Boolean(state.stop_requested);
    const config = retryConfig(node);
    body.innerHTML = `
      <div class="batch-v2-body">
        <div class="batch-v2-summary">
          <span class="batch-v2-pill ${isActive ? 'active' : failed ? 'failed' : ''}">${escapeHtml(statusLabel(status))}</span>
          <span>${escapeHtml(progressText({...state, order:state.order || order}))}</span>
          <span>${order.length} 节点</span>
        </div>
        ${state.last_error ? `<div class="batch-v2-error" title="${escapeAttr(state.last_error)}">${escapeHtml(String(state.last_error).slice(0, 90))}</div>` : ''}
        <div class="batch-v2-actions">
          ${isActive ? `<button type="button" class="batch-v2-stop" data-batch-stop="${escapeAttr(node.id)}"><i data-lucide="square"></i><span>停止</span></button>` : ''}
          ${(failed || stopped) ? `<button type="button" class="batch-v2-continue" data-batch-continue="${escapeAttr(node.id)}"><i data-lucide="rotate-cw"></i><span>继续</span></button>` : ''}
          ${!isActive && !failed && !stopped ? `<button type="button" class="batch-v2-run" data-batch-run="${escapeAttr(node.id)}"><i data-lucide="play-circle"></i><span>批量运行</span></button>` : ''}
        </div>
        <label class="batch-v2-protect">
          <input type="checkbox" data-batch-protect ${config.enabled ? 'checked' : ''}>
          <span>保护重试</span>
        </label>
        ${retryRulesHtml(node)}
      </div>
    `;
    bindBatchNodeControls(body, node);
    ensureBatchInputPort(el, node);
    return el;
  }

  function ensureBatchInputPort(el, node){
    let port = el.querySelector('.port.in');
    if(!port){
      port = document.createElement('div');
      port.className = 'port in';
      port.title = '连接到批量运行';
      const resize = el.querySelector('.resize-handle');
      if(resize) resize.insertAdjacentElement('beforebegin', port);
      else el.appendChild(port);
    }
    port.onmousedown = e => {
      if(e.button === 0 && !e.shiftKey && hasFn('startLink')) callFn('startLink', [e, node.id, 'in']);
    };
  }

  function bindBatchNodeControls(root, node){
    root.querySelectorAll('button, select, input').forEach(control => {
      control.addEventListener('mousedown', e => e.stopPropagation(), true);
      control.addEventListener('click', e => e.stopPropagation());
    });
    root.querySelector('[data-batch-run]')?.addEventListener('click', e => {
      e.preventDefault();
      startBatchRunner(node.id).catch(err => {
        console.warn('[canvas-ext] batch runner start failed', err);
        toast(err?.message || '批量运行失败');
      });
    });
    root.querySelector('[data-batch-stop]')?.addEventListener('click', e => {
      e.preventDefault();
      stopBatchRunner(node.id).catch(err => toast(err?.message || '停止失败'));
    });
    root.querySelector('[data-batch-continue]')?.addEventListener('click', e => {
      e.preventDefault();
      continueBatchRunner(node.id).catch(err => toast(err?.message || '继续失败'));
    });
    root.querySelector('[data-batch-protect]')?.addEventListener('change', event => {
      retryConfig(node).enabled = Boolean(event.target.checked);
      scheduleSaveSafe();
      renderSafe([node.id]);
    });
    root.querySelectorAll('.batch-v2-rule').forEach(row => bindRuleRow(row, node));
    root.querySelector('[data-rule-add]')?.addEventListener('click', event => {
      event.preventDefault();
      const providerId = firstProviderId();
      const model = firstModelId(providerId);
      if(providerId && model){
        retryConfig(node).rules.push({providerId, model, resolution:'2k', count:2});
        scheduleSaveSafe();
        renderSafe([node.id]);
      }
    });
  }

  function bindRuleRow(row, node){
    const index = Number(row.dataset.ruleIndex || 0);
    const rules = retryConfig(node).rules;
    const sync = () => {
      const providerId = row.querySelector('[data-rule-provider]')?.value || '';
      const model = row.querySelector('[data-rule-model]')?.value || '';
      const resolution = row.querySelector('[data-rule-resolution]')?.value || '';
      const count = Number(row.querySelector('[data-rule-count]')?.value || 1);
      rules[index] = normalizeRule({providerId, model, resolution, count});
      scheduleSaveSafe();
    };
    row.querySelector('[data-rule-provider]')?.addEventListener('change', event => {
      const providerId = event.target.value || '';
      const modelSel = row.querySelector('[data-rule-model]');
      if(modelSel) modelSel.innerHTML = modelOptions(providerId, firstModelId(providerId));
      sync();
      renderSafe([node.id]);
    });
    row.querySelector('[data-rule-model]')?.addEventListener('change', sync);
    row.querySelector('[data-rule-resolution]')?.addEventListener('change', sync);
    row.querySelector('[data-rule-count]')?.addEventListener('change', sync);
    row.querySelector('[data-rule-up]')?.addEventListener('click', () => {
      if(index <= 0) return;
      [rules[index - 1], rules[index]] = [rules[index], rules[index - 1]];
      scheduleSaveSafe();
      renderSafe([node.id]);
    });
    row.querySelector('[data-rule-down]')?.addEventListener('click', () => {
      if(index >= rules.length - 1) return;
      [rules[index + 1], rules[index]] = [rules[index], rules[index + 1]];
      scheduleSaveSafe();
      renderSafe([node.id]);
    });
    row.querySelector('[data-rule-delete]')?.addEventListener('click', () => {
      rules.splice(index, 1);
      scheduleSaveSafe();
      renderSafe([node.id]);
    });
  }

  function installNodePatches(){
    if(!installNodePatches.menu && hasFn('menuAdd')){
      installNodePatches.menu = true;
      const original = getFn('menuAdd');
      replaceFn('menuAdd', function canvasExtBatchMenuAdd(type){
        if(isBatchCreateType(type)){
          try { if(typeof closeCreateMenu === 'function') closeCreateMenu(); } catch(_e){}
          return addBatchRunnerV2Node(typeof menuPoint !== 'undefined' ? menuPoint : null);
        }
        return original.apply(this, arguments);
      });
    }
    if(!installNodePatches.create && hasFn('createNodeByType')){
      installNodePatches.create = true;
      const original = getFn('createNodeByType');
      replaceFn('createNodeByType', function canvasExtBatchCreateNodeByType(type, point){
        if(isBatchCreateType(type)) return addBatchRunnerV2Node(point);
        return original.apply(this, arguments);
      });
    }
    if(!installNodePatches.size && hasFn('defaultNodeSize')){
      installNodePatches.size = true;
      const original = getFn('defaultNodeSize');
      replaceFn('defaultNodeSize', function canvasExtBatchDefaultNodeSize(type){
        if(String(type || '') === TYPE) return {w:390, h:270};
        return original.apply(this, arguments);
      });
    }
    if(!installNodePatches.connect && hasFn('canConnect')){
      installNodePatches.connect = true;
      const original = getFn('canConnect');
      replaceFn('canConnect', function canvasExtBatchCanConnect(fromId, toId){
        const from = getNode(fromId);
        const to = getNode(toId);
        if(to?.type === TYPE && from && (isRunNode(from) || from.type === 'output')) return true;
        return original.apply(this, arguments);
      });
    }
    if(!installNodePatches.render && hasFn('renderNode')){
      installNodePatches.render = true;
      const original = getFn('renderNode');
      replaceFn('renderNode', function canvasExtBatchRenderNode(node){
        const el = original.apply(this, arguments);
        if(node?.type === TYPE) return renderBatchRunnerNode(el, node);
        return el;
      });
    }
  }

  function mountCreateMenuButton(){
    const menu = document.getElementById('createMenu');
    if(!menu || menu.querySelector('[data-batch-runner-v2-create]')) return;
    const btn = document.createElement('button');
    btn.className = 'menu-btn';
    btn.type = 'button';
    btn.dataset.batchRunnerV2Create = '1';
    btn.innerHTML = '<i data-lucide="play-circle" class="w-4 h-4"></i><span>批量运行</span>';
    btn.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      if(hasFn('menuAdd')) callFn('menuAdd', [TYPE]);
      else addBatchRunnerV2Node();
    };
    menu.appendChild(btn);
    try { ext.scheduleIconRefresh?.(menu); } catch(_e){}
  }

  function installCascadeClickDelegation(){
    if(installCascadeClickDelegation.done) return;
    installCascadeClickDelegation.done = true;
    document.addEventListener('click', event => {
      const btn = event.target?.closest?.('[data-cascade],[data-cascade-stop]');
      if(!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return;
      const targetId = btn.dataset?.cascade || btn.dataset?.cascadeStop || '';
      if(!targetId) return;
      const targetNode = getNode(targetId);
      if(targetNode?.type !== TYPE) return;
      const order = computeOrder(targetId);
      if(!order.length) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if(btn.matches('[data-cascade-stop]')){
        stopBatchRunner(targetId).catch(err => toast(err?.message || '停止失败'));
      } else {
        startBatchRunner(targetId).catch(err => {
          console.warn('[canvas-ext] batch cascade failed', err);
          toast(err?.message || '批量运行失败');
        });
      }
    }, true);
  }

  function isRunnerPage(){
    try { return new URLSearchParams(location.search).get('batch') === '1'; }
    catch(_e){ return false; }
  }

  function isListPage(){
    return location.pathname === '/' || !!document.querySelector('.ws-card, .canvas-card, [data-canvas-id]');
  }

  function hiddenFrameSrc(session){
    const url = new URL('/legacy-canvas', location.origin);
    url.searchParams.set('id', session.canvas_id);
    url.searchParams.set('batch', '1');
    url.searchParams.set('session', session.session_id);
    url.searchParams.set('target', session.runner_id);
    return url.pathname + url.search;
  }

  function ensureBackgroundFrameForSession(session){
    if(!session?.canvas_id || !session?.runner_id || isRunnerPage()) return;
    let frame = document.getElementById(FRAME_ID);
    const src = hiddenFrameSrc(session);
    if(frame && frame.getAttribute('src') === src) return;
    if(frame) frame.remove();
    frame = document.createElement('iframe');
    frame.id = FRAME_ID;
    frame.src = src;
    frame.title = 'Canvas batch runner';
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
    document.getElementById(FRAME_ID)?.remove();
  }

  function stopBackgroundRecovery(){
    if(backgroundTimer){
      clearTimeout(backgroundTimer);
      backgroundTimer = 0;
    }
  }

  async function recoverBackgroundSession(){
    if(isRunnerPage() || backgroundBusy) return false;
    backgroundBusy = true;
    try {
      const data = await apiJson(`${API}/sessions?active=true`, {cache:'no-store'});
      const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
      const ownerToken = getRunnerOwnerToken();
      const session = sessions.find(item => item?.canvas_id && item?.runner_id && ACTIVE_STATUSES.has(String(item.status || '')) && (!item.owner_token || String(item.owner_token) === ownerToken));
      if(session){
        ensureBackgroundFrameForSession(session);
        return true;
      }
      removeBackgroundFrame();
      return false;
    } catch(err) {
      console.warn('[canvas-ext] batch background recovery failed', err);
      return false;
    } finally {
      backgroundBusy = false;
    }
  }

  function scheduleBackgroundRecovery(delay=5000){
    stopBackgroundRecovery();
    backgroundTimer = setTimeout(async () => {
      const hasWork = await recoverBackgroundSession().catch(() => false);
      if(hasWork) scheduleBackgroundRecovery(document.hidden ? 15000 : 7000);
      else stopBackgroundRecovery();
    }, Math.max(1000, Number(delay) || 5000));
  }

  async function resumeRunnerPageIfNeeded(){
    if(!isRunnerPage()) return;
    const params = new URLSearchParams(location.search);
    const sessionId = params.get('session') || '';
    const targetId = params.get('target') || '';
    if(!sessionId && !targetId) return;
    const started = Date.now();
    while(Date.now() - started < 30000){
      const canvasId = currentCanvasId();
      if(canvasId && getNodes().length){
        const session = sessionId ? await fetchSession(sessionId).catch(() => null) : null;
        const active = session && ACTIVE_STATUSES.has(String(session.status || '')) && (!session.owner_token || String(session.owner_token) === getRunnerOwnerToken());
        if(active){
          await startBatchRunner(session.runner_id || targetId, {session, resume:true, background:true, ownerToken:String(session.owner_token || getRunnerOwnerToken())});
        }
        return;
      }
      await sleep(500);
    }
  }

  function boot(){
    cleanupOldStops();
    installNodePatches();
    installTaskCreatePatches();
    installCompleteGuardPatch();
    installCascadeClickDelegation();
    mountCreateMenuButton();
    resumeRunnerPageIfNeeded().catch(err => console.warn('[canvas-ext] batch runner page resume failed', err));
    if(isListPage() || !isRunnerPage()) scheduleBackgroundRecovery(2500);
  }

  ext.startBatchRunnerV2 = startBatchRunner;
  ext.stopBatchRunnerV2 = stopBatchRunner;
  ext.continueBatchRunnerV2 = continueBatchRunner;
  ext.computeBatchRunnerV2Order = computeOrder;
  ext.mountBatchRunnerV2 = function(root){
    mountCreateMenuButton(root);
  };

  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, {once:true});
  else boot();
  setTimeout(boot, 500);
  setTimeout(boot, 1500);
  setTimeout(() => {
    installNodePatches();
    installTaskCreatePatches();
    mountCreateMenuButton();
  }, 3000);
  setTimeout(() => {
    installNodePatches();
    installTaskCreatePatches();
    mountCreateMenuButton();
  }, 5000);
})();
