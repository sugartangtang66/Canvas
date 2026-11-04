(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.retryProtectionPatched) return;
  ext.retryProtectionPatched = true;

  const DEFAULT_RULE_COUNT = 2;
  const DEFAULT_RETRY_RESOLUTION = '2k';
  const RETRY_STATE_KEY = 'canvas_ext_retry_state';
  const RETRY_POLL_MS = 5000;
  const RETRY_COOLDOWN_MS = 15000;
  const RETRY_LOCK_BACKOFF_MIN_MS = 15000;
  const RETRY_LOCK_BACKOFF_MAX_MS = 5 * 60 * 1000;
  let retryBusy = false;

  function hasFn(name){
    try { return typeof window[name] === 'function' || typeof eval(name) === 'function'; }
    catch(_e){ return false; }
  }

  function callFn(name, args){
    const fn = window[name] || eval(name);
    return fn.apply(window, args || []);
  }

  function getCanvas(){
    try { return canvas || null; } catch(_e){ return null; }
  }

  function currentCanvasId(){
    const current = getCanvas();
    if(current?.id) return String(current.id);
    try { return new URLSearchParams(location.search).get('id') || ''; }
    catch(_e){ return ''; }
  }

  function getNodes(){
    try { return Array.isArray(nodes) ? nodes : []; } catch(_e){ return []; }
  }

  function getNode(id){
    return getNodes().find(node => String(node?.id || '') === String(id || '')) || null;
  }

  function canvasSettingsSafe(){
    const current = getCanvas();
    if(!current) return {};
    current.settings = current.settings && typeof current.settings === 'object' ? current.settings : {};
    return current.settings;
  }

  function scheduleSaveSafe(){
    try {
      if(typeof scheduleSave === 'function') scheduleSave();
    } catch(_e){}
  }

  function saveNowSafe(){
    try {
      if(typeof saveCanvas === 'function') return saveCanvas();
    } catch(_e){}
    return Promise.resolve();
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

  function providerName(id){
    const provider = providerList().find(item => String(item.id || '') === String(id || ''));
    return provider?.name || id || 'API';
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

  function defaultRule(){
    const providerId = firstProviderId();
    const model = firstModelId(providerId);
    return {providerId, model, resolution:defaultResolutionForModel(model), count:DEFAULT_RULE_COUNT};
  }

  function normalizeResolution(value){
    const text = String(value || '').trim().toLowerCase();
    if(!text || text === 'inherit' || text === 'node') return '';
    if(text === '1K'.toLowerCase()) return '1k';
    if(text === '2K'.toLowerCase()) return '2k';
    if(text === '4K'.toLowerCase()) return '4k';
    if(['1k','2k','4k'].includes(text)) return text;
    return '';
  }

  function supportedResolutionsForModel(model){
    const modelId = String(model || '').trim();
    if(modelId === 'v2-nano2-lite') return ['1k'];
    return ['1k', '2k', '4k'];
  }

  function defaultResolutionForModel(model){
    const supported = supportedResolutionsForModel(model);
    return supported.includes(DEFAULT_RETRY_RESOLUTION) ? DEFAULT_RETRY_RESOLUTION : supported[0] || '';
  }

  function ruleResolution(rule, failedNode){
    const explicit = normalizeResolution(rule?.resolution);
    if(explicit) return explicit;
    return normalizeResolution(failedNode?.resolution) || DEFAULT_RETRY_RESOLUTION;
  }

  function retryConfig(node){
    node.retryProtection = node.retryProtection && typeof node.retryProtection === 'object' ? node.retryProtection : {};
    if(!Array.isArray(node.retryProtection.rules) || !node.retryProtection.rules.length){
      node.retryProtection.rules = [defaultRule()].filter(rule => rule.providerId && rule.model);
    }
    node.retryProtection.rules = node.retryProtection.rules.map(rule => {
      const providerId = String(rule.providerId || rule.apiProvider || firstProviderId() || '').trim();
      const model = String(rule.model || firstModelId(providerId) || '').trim();
      const resolution = normalizeResolution(rule.resolution);
      return {
        providerId,
        model,
        resolution:resolution && supportedResolutionsForModel(model).includes(resolution) ? resolution : '',
        count:Math.max(1, Math.min(20, Number(rule.count || DEFAULT_RULE_COUNT)))
      };
    }).filter(rule => rule.providerId && rule.model);
    return node.retryProtection;
  }

  function retryEnabled(node){
    return Boolean(retryConfig(node).enabled);
  }

  function retryRules(node){
    return retryConfig(node).rules || [];
  }

  function retryState(){
    const state = canvasSettingsSafe()[RETRY_STATE_KEY];
    return state && typeof state === 'object' ? state : null;
  }

  function setRetryState(state){
    const settings = canvasSettingsSafe();
    if(state) settings[RETRY_STATE_KEY] = {...state, updated_at:Date.now()};
    else delete settings[RETRY_STATE_KEY];
    scheduleSaveSafe();
  }

  function setLockBackoff(state, reason){
    const current = state || retryState();
    if(!current) return null;
    const count = Math.max(0, Number(current.lock_backoff_count || 0)) + 1;
    const delay = Math.min(
      RETRY_LOCK_BACKOFF_MAX_MS,
      RETRY_LOCK_BACKOFF_MIN_MS * Math.pow(2, Math.min(5, count - 1))
    );
    const next = {
      ...current,
      lock_backoff_count:count,
      lock_backoff_until:Date.now() + delay,
      lock_backoff_reason:String(reason || 'workflow busy')
    };
    setRetryState(next);
    return {state:next, delay};
  }

  function lockBackoffWaitMs(state){
    const until = Number((state || retryState())?.lock_backoff_until || 0);
    return until > Date.now() ? until - Date.now() : 0;
  }

  function stateMatches(current, targetId, nodeId, _errorText){
    return current
      && String(current.target_id || '') === String(targetId || '')
      && String(current.node_id || '') === String(nodeId || '');
  }

  function nextRetryAttempt(runner, targetId, failedNode, errorText){
    const rules = retryRules(runner);
    if(!rules.length) return null;
    let current = retryState();
    if(!stateMatches(current, targetId, failedNode.id, errorText)){
      current = {
        target_id:targetId,
        node_id:failedNode.id,
        error:String(errorText || ''),
        rule_index:0,
        attempt:0,
        original_provider:failedNode.apiProvider || '',
        original_model:failedNode.model || '',
        original_resolution:failedNode.resolution || '',
        next_allowed_at:0,
        lock_backoff_count:0,
        lock_backoff_until:0
      };
    }

    const lockWait = lockBackoffWaitMs(current);
    if(lockWait > 0){
      return {cooldown:true, state:current, waitMs:lockWait, reason:'lock'};
    }

    const nextAllowedAt = Number(current.next_allowed_at || 0);
    if(nextAllowedAt && Date.now() < nextAllowedAt){
      return {cooldown:true, state:current, waitMs:nextAllowedAt - Date.now()};
    }

    let ruleIndex = Math.max(0, Number(current.rule_index || 0));
    let attempt = Math.max(0, Number(current.attempt || 0));
    while(ruleIndex < rules.length){
      const rule = rules[ruleIndex];
      const maxCount = Math.max(1, Number(rule.count || 1));
      if(attempt < maxCount){
        const next = {
          ...current,
          rule_index:ruleIndex,
          attempt:attempt + 1,
          next_allowed_at:Date.now() + RETRY_COOLDOWN_MS,
          lock_backoff_count:0,
          lock_backoff_until:0
        };
        setRetryState(next);
        return {state:next, rule, ruleIndex, attempt:attempt + 1, maxCount};
      }
      ruleIndex += 1;
      attempt = 0;
    }
    setRetryState({...current, exhausted:true});
    return null;
  }

  function restoreNodeProviderModel(node, state){
    if(!node || !state) return;
    node.apiProvider = state.original_provider || node.apiProvider;
    node.model = state.original_model || node.model;
  }

  function statusText(text){
    try {
      if(typeof setStatus === 'function') setStatus(text);
      else console.log('[canvas-ext]', text);
    } catch(_e){}
  }

  function resumePendingTasksSafe(){
    try {
      if(typeof resumeCanvasImageTasks === 'function') resumeCanvasImageTasks();
      else ext.resumePendingTasks?.();
    } catch(_e){}
  }

  function checkpointStateFor(targetId){
    if(hasFn('checkpointCascadeStateForNode')) return callFn('checkpointCascadeStateForNode', [targetId]);
    return null;
  }

  async function checkpointReplaceSafe(state){
    if(!state || !hasFn('checkpointCascadeReplace')) return;
    try {
      await callFn('checkpointCascadeReplace', [state]);
    } catch(err) {
      console.warn('[canvas-ext] retry checkpoint normalize failed', err);
    }
  }

  async function normalizeRetryVisibleState(state){
    if(!state || state.status === 'paused_failed') return state;
    if(state.status !== 'running') return state;
    const activeNode = getNode(state.active_node_id);
    if(!activeNode) return state;
    const failed = activeNode.runStatus === 'failed' || activeNode._cascadeFailed;
    if(!failed) return state;
    const normalized = {
      ...state,
      status:'paused_failed',
      last_error:state.last_error || activeNode.runError || 'Node failed during cascade run',
      updated_at:Date.now()
    };
    await checkpointReplaceSafe(normalized);
    return normalized;
  }

  function activeRunnerForState(state){
    return getNode(state?.target_id);
  }

  async function processRetryProtection(){
    if(retryBusy) return;
    let state = hasFn('checkpointCascadeState') ? callFn('checkpointCascadeState', []) : null;
    state = await normalizeRetryVisibleState(state);
    if(!state || state.status !== 'paused_failed') return;
    const targetId = String(state.target_id || '');
    const failedNodeId = String(state.active_node_id || '');
    if(ext.workflowCheckpointStopped?.(targetId)){
      setRetryState(null);
      return;
    }
    const runner = activeRunnerForState(state);
    const failedNode = getNode(failedNodeId);
    if(!runner || runner.type !== 'workflowRunner' || !retryEnabled(runner)) return;
    if(!failedNode || failedNode.type !== 'generator') return;
    if(ext.isNodeLocked?.(currentCanvasId(), failedNode.id)){
      resumePendingTasksSafe();
      setLockBackoff(retryState(), 'node locked');
      statusText('Node generation is already running; retry waits for the active task.');
      return;
    }

    const attempt = nextRetryAttempt(runner, targetId, failedNode, state.last_error || failedNode.runError || '');
    if(attempt?.cooldown){
      const seconds = Math.max(1, Math.ceil(Number(attempt.waitMs || 0) / 1000));
      statusText(`保护重试冷却中，${seconds}s 后再尝试。`);
      return;
    }
    if(!attempt){
      statusText('保护重试已用尽，请检查失败节点');
      return;
    }

    retryBusy = true;
    const retryStateSnapshot = attempt.state;
    const originalProvider = failedNode.apiProvider || '';
    const originalModel = failedNode.model || '';
    const originalResolution = failedNode.resolution || '';
    const retryResolution = ruleResolution(attempt.rule, failedNode);
    try {
      failedNode.apiProvider = attempt.rule.providerId;
      failedNode.model = attempt.rule.model;
      if(retryResolution) failedNode.resolution = retryResolution;
      failedNode.runStatus = 'queued';
      failedNode.runError = '';
      failedNode._cascadeFailed = false;
      statusText(`保护重试 ${attempt.ruleIndex + 1}/${retryRules(runner).length}: ${providerName(attempt.rule.providerId)} / ${attempt.rule.model} (${attempt.attempt}/${attempt.maxCount})`);
      ext.markBackgroundRunnerActive?.(targetId);
      if(hasFn('refreshNodes')) callFn('refreshNodes', [[failedNode.id]]);
      const runRetry = async () => {
        if(hasFn('resumeCheckpointedCascadeIfNeeded')){
          await callFn('resumeCheckpointedCascadeIfNeeded', [{targetId, force:true}]);
        }
      };
      if(ext.withWorkflowLock){
        await ext.withWorkflowLock(currentCanvasId(), targetId, {mode:'retry-protection'}, runRetry);
      } else {
        await runRetry();
      }
      if(typeof ext.markBackgroundRunnerAfterWork === 'function'){
        await ext.markBackgroundRunnerAfterWork(targetId);
      }
      const latest = checkpointStateFor(targetId);
      if(!latest || latest.status !== 'paused_failed'){
        setRetryState(null);
      }
    } catch(err) {
      if(ext.isNodeLockError?.(err) || ext.isWorkflowLockError?.(err)){
        const previousAttempt = Math.max(0, Number(retryStateSnapshot.attempt || 0) - 1);
        setLockBackoff({...retryStateSnapshot, attempt:previousAttempt}, err?.message || 'workflow locked');
        statusText('Workflow is already running; retry waits for the active task.');
        return;
      }
      console.warn('[canvas-ext] retry protection failed', err);
    } finally {
      failedNode.apiProvider = retryStateSnapshot.original_provider || originalProvider;
      failedNode.model = retryStateSnapshot.original_model || originalModel;
      failedNode.resolution = retryStateSnapshot.original_resolution || originalResolution;
      scheduleSaveSafe();
      retryBusy = false;
    }
  }

  function escapeHtmlLocal(value){
    try {
      if(typeof escapeHtml === 'function') return escapeHtml(value);
    } catch(_e){}
    return String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  }

  function providerOptionsHtml(selected){
    return providerList().map(provider => `<option value="${escapeHtmlLocal(provider.id)}" ${String(provider.id) === String(selected) ? 'selected' : ''}>${escapeHtmlLocal(provider.name || provider.id)}</option>`).join('');
  }

  function modelOptionsHtml(providerId, selected){
    return modelsForProvider(providerId).map(model => `<option value="${escapeHtmlLocal(model)}" ${String(model) === String(selected) ? 'selected' : ''}>${escapeHtmlLocal(model)}</option>`).join('');
  }

  function resolutionOptionsHtml(model, selected){
    const clean = normalizeResolution(selected);
    const options = [
      {value:'', label:'跟随节点'},
      ...supportedResolutionsForModel(model).map(value => ({value, label:value.toUpperCase()}))
    ];
    return options.map(option => `<option value="${escapeHtmlLocal(option.value)}" ${String(option.value) === String(clean) ? 'selected' : ''}>${escapeHtmlLocal(option.label)}</option>`).join('');
  }

  function renderRetryModal(runnerId){
    const runner = getNode(runnerId);
    if(!runner) return;
    const config = retryConfig(runner);
    let modal = document.getElementById('canvasExtRetryModal');
    if(!modal){
      modal = document.createElement('div');
      modal.id = 'canvasExtRetryModal';
      modal.className = 'canvas-ext-retry-modal';
      document.body.appendChild(modal);
    }
    modal.dataset.runnerId = runnerId;
    const rules = config.rules || [];
    modal.innerHTML = `
      <div class="canvas-ext-retry-panel">
        <div class="canvas-ext-retry-head">
          <strong>断点保护重试</strong>
          <button type="button" data-retry-close>×</button>
        </div>
        <div class="canvas-ext-retry-list">
          ${rules.map((rule, index) => `
            <div class="canvas-ext-retry-row" data-rule-index="${index}">
              <span class="canvas-ext-retry-order">${index + 1}</span>
              <select data-rule-provider>${providerOptionsHtml(rule.providerId)}</select>
              <select data-rule-model>${modelOptionsHtml(rule.providerId, rule.model)}</select>
              <select data-rule-resolution>${resolutionOptionsHtml(rule.model, rule.resolution)}</select>
              <input data-rule-count type="number" min="1" max="20" value="${Number(rule.count || DEFAULT_RULE_COUNT)}">
              <button type="button" data-rule-up title="上移">↑</button>
              <button type="button" data-rule-down title="下移">↓</button>
              <button type="button" data-rule-delete title="删除">×</button>
            </div>
          `).join('')}
        </div>
        <div class="canvas-ext-retry-actions">
          <button type="button" data-rule-add>添加规则</button>
          <button type="button" data-retry-save>保存</button>
        </div>
      </div>
    `;
    modal.classList.add('open');
  }

  function collectModalRules(modal){
    return [...modal.querySelectorAll('.canvas-ext-retry-row')].map(row => {
      const providerId = row.querySelector('[data-rule-provider]')?.value || '';
      const model = row.querySelector('[data-rule-model]')?.value || '';
      const resolution = normalizeResolution(row.querySelector('[data-rule-resolution]')?.value || '');
      const count = Math.max(1, Math.min(20, Number(row.querySelector('[data-rule-count]')?.value || DEFAULT_RULE_COUNT)));
      return {providerId, model, resolution, count};
    }).filter(rule => rule.providerId && rule.model);
  }

  function bindRetryModal(){
    document.addEventListener('click', event => {
      const modal = document.getElementById('canvasExtRetryModal');
      if(!modal?.classList.contains('open')) return;
      const runner = getNode(modal.dataset.runnerId);
      if(!runner) return;
      const config = retryConfig(runner);
      const row = event.target.closest('.canvas-ext-retry-row');
      if(event.target.closest('[data-retry-close]')){
        modal.classList.remove('open');
        return;
      }
      if(event.target.closest('[data-rule-add]')){
        config.rules.push(defaultRule());
        renderRetryModal(runner.id);
        scheduleSaveSafe();
        return;
      }
      if(row && event.target.closest('[data-rule-delete]')){
        config.rules.splice(Number(row.dataset.ruleIndex), 1);
        if(!config.rules.length) config.rules.push(defaultRule());
        renderRetryModal(runner.id);
        scheduleSaveSafe();
        return;
      }
      if(row && event.target.closest('[data-rule-up]')){
        const index = Number(row.dataset.ruleIndex);
        if(index > 0){
          config.rules.splice(index - 1, 0, config.rules.splice(index, 1)[0]);
          renderRetryModal(runner.id);
          scheduleSaveSafe();
        }
        return;
      }
      if(row && event.target.closest('[data-rule-down]')){
        const index = Number(row.dataset.ruleIndex);
        if(index < config.rules.length - 1){
          config.rules.splice(index + 1, 0, config.rules.splice(index, 1)[0]);
          renderRetryModal(runner.id);
          scheduleSaveSafe();
        }
        return;
      }
      if(event.target.closest('[data-retry-save]')){
        config.rules = collectModalRules(modal);
        runner.retryProtection = config;
        modal.classList.remove('open');
        scheduleSaveSafe();
        saveNowSafe();
        return;
      }
    });
    document.addEventListener('change', event => {
      const modal = document.getElementById('canvasExtRetryModal');
      if(!modal?.classList.contains('open')) return;
      const row = event.target.closest('.canvas-ext-retry-row');
      if(!row) return;
      if(event.target.matches('[data-rule-provider]')){
        const modelSelect = row.querySelector('[data-rule-model]');
        const nextModel = firstModelId(event.target.value);
        modelSelect.innerHTML = modelOptionsHtml(event.target.value, nextModel);
        const resolutionSelect = row.querySelector('[data-rule-resolution]');
        if(resolutionSelect) resolutionSelect.innerHTML = resolutionOptionsHtml(nextModel, defaultResolutionForModel(nextModel));
      }
      if(event.target.matches('[data-rule-model]')){
        const resolutionSelect = row.querySelector('[data-rule-resolution]');
        const current = normalizeResolution(resolutionSelect?.value || '');
        const next = supportedResolutionsForModel(event.target.value).includes(current) ? current : defaultResolutionForModel(event.target.value);
        if(resolutionSelect) resolutionSelect.innerHTML = resolutionOptionsHtml(event.target.value, next);
      }
    });
  }

  function retryControlsHtml(node){
    const config = retryConfig(node);
    const enabled = Boolean(config.enabled);
    return `
      <div class="canvas-ext-retry-controls">
        <label class="canvas-ext-retry-toggle">
          <input type="checkbox" data-retry-toggle="${escapeHtmlLocal(node.id)}" ${enabled ? 'checked' : ''}>
          <span>保护重试</span>
        </label>
        <button type="button" data-retry-settings="${escapeHtmlLocal(node.id)}">重试规则</button>
      </div>
    `;
  }

  function installWorkflowRunnerUiPatch(){
    if(installWorkflowRunnerUiPatch.done || !hasFn('renderWorkflowRunnerBody')) return;
    installWorkflowRunnerUiPatch.done = true;
    const original = eval('renderWorkflowRunnerBody');
    renderWorkflowRunnerBody = function canvasExtRetryRenderWorkflowRunnerBody(node){
      const wrap = original.apply(this, arguments);
      if(node?.type !== 'workflowRunner' || !wrap || wrap.querySelector('.canvas-ext-retry-controls')) return wrap;
      wrap.insertAdjacentHTML('beforeend', retryControlsHtml(node));
      wrap.querySelector('[data-retry-toggle]')?.addEventListener('change', event => {
        const config = retryConfig(node);
        config.enabled = Boolean(event.target.checked);
        node.retryProtection = config;
        scheduleSaveSafe();
      });
      wrap.querySelector('[data-retry-settings]')?.addEventListener('click', event => {
        event.stopPropagation();
        renderRetryModal(node.id);
      });
      return wrap;
    };
  }

  function boot(){
    installWorkflowRunnerUiPatch();
  }

  bindRetryModal();
  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  setTimeout(boot, 500);
  setTimeout(boot, 1500);
  setInterval(() => {
    boot();
    processRetryProtection();
  }, RETRY_POLL_MS);
})();
