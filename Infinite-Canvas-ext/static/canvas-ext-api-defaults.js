(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.apiDefaultsInstalled) return;
  ext.apiDefaultsInstalled = true;

  const API = '/api/custom/online-defaults';
  const STYLE_ID = 'canvasExtGlobalDefaultsStyle';
  const LEGACY_CARD_ID = 'canvasExtGlobalDefaultsCard';
  const BTN_ID = 'canvasExtGlobalDefaultsBtn';
  const ACTIONS_ID = 'canvasExtApiHeadActions';
  const OVERLAY_ID = 'canvasExtGlobalDefaultsOverlay';
  const FORM_ID = 'canvasExtGlobalDefaultsForm';
  const STATUS_ID = 'canvasExtGlobalDefaultsStatus';

  const state = {
    providers: [],
    defaults: null,
    loaded: false,
    loading: false,
    panelOpen: false,
    statusTimer: 0,
    saving: false
  };

  function byId(id){
    return document.getElementById(id);
  }

  function isApiSettingsPage(){
    return Boolean(byId('providerList') && byId('settingsContent'));
  }

  function escapeHtml(value){
    return String(value ?? '').replace(/[&<>"']/g, char => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[char]));
  }

  function injectStyle(){
    if(byId(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      #${ACTIONS_ID} {
        display:flex;
        align-items:center;
        justify-content:flex-end;
        gap:10px;
        margin-left:auto;
        align-self:flex-start;
      }
      #${ACTIONS_ID} #status {
        min-height:24px;
      }
      #${BTN_ID} {
        white-space:nowrap;
      }
      #${OVERLAY_ID} {
        position:fixed;
        inset:0;
        z-index:10020;
        display:none;
        align-items:flex-start;
        justify-content:flex-end;
        padding:72px 28px 28px;
      }
      #${OVERLAY_ID}.is-open {
        display:flex;
      }
      #${OVERLAY_ID} .canvas-ext-default-backdrop {
        position:absolute;
        inset:0;
        background:rgba(15, 23, 42, .34);
        backdrop-filter:blur(2px);
      }
      #${OVERLAY_ID} .canvas-ext-default-panel {
        position:relative;
        width:min(780px, calc(100vw - 32px));
        max-height:calc(100vh - 96px);
        overflow:auto;
        background:var(--panel, #fff);
        color:var(--text, #111827);
        border:1px solid var(--line, #e5e7eb);
        border-radius:8px;
        box-shadow:0 24px 60px rgba(15, 23, 42, .22);
      }
      #${OVERLAY_ID} .canvas-ext-default-panel-head {
        position:sticky;
        top:0;
        z-index:2;
        display:flex;
        align-items:flex-start;
        justify-content:space-between;
        gap:16px;
        padding:18px 20px 14px;
        background:var(--panel, #fff);
        border-bottom:1px solid var(--line, #e5e7eb);
      }
      #${OVERLAY_ID} .canvas-ext-default-panel-title {
        font-size:17px;
        line-height:1.3;
        font-weight:900;
      }
      #${OVERLAY_ID} .canvas-ext-default-panel-sub {
        margin-top:5px;
        color:var(--muted, #64748b);
        font-size:12px;
        line-height:1.6;
        font-weight:650;
      }
      #${OVERLAY_ID} .canvas-ext-default-close {
        width:32px;
        height:32px;
        display:inline-flex;
        align-items:center;
        justify-content:center;
        border:1px solid var(--line, #e5e7eb);
        border-radius:8px;
        background:var(--soft, #f8fafc);
        color:var(--text, #111827);
        cursor:pointer;
      }
      #${OVERLAY_ID} .canvas-ext-default-close:hover {
        background:var(--hover, #eef2f7);
      }
      #${FORM_ID} {
        padding:18px 20px 20px;
      }
      #${FORM_ID} .canvas-ext-default-loading {
        padding:22px 0;
        color:var(--muted, #64748b);
        font-size:13px;
        font-weight:750;
      }
      #${FORM_ID} .canvas-ext-default-top {
        display:flex;
        align-items:center;
        justify-content:space-between;
        gap:12px;
        margin-bottom:14px;
      }
      #${FORM_ID} .canvas-ext-default-note {
        color:var(--muted, #64748b);
        font-size:12px;
        line-height:1.6;
        font-weight:650;
      }
      #${FORM_ID} .canvas-ext-default-grid {
        display:grid;
        grid-template-columns:repeat(4, minmax(0, 1fr));
        gap:12px;
      }
      #${FORM_ID} .canvas-ext-default-field {
        display:flex;
        flex-direction:column;
        gap:7px;
        min-width:0;
      }
      #${FORM_ID} .canvas-ext-default-field.wide {
        grid-column:span 2;
      }
      #${FORM_ID} .canvas-ext-default-label {
        color:var(--muted, #64748b);
        font-size:11px;
        font-weight:800;
      }
      #${FORM_ID} select,
      #${FORM_ID} input[type="number"] {
        width:100%;
        height:36px;
        border:1px solid var(--line, #e5e7eb);
        border-radius:8px;
        background:var(--panel, #fff);
        color:var(--text, #111827);
        outline:none;
        padding:0 10px;
        font-size:12px;
        font-weight:750;
      }
      #${FORM_ID} .canvas-ext-default-inline-grid {
        display:grid;
        grid-template-columns:1fr 1fr;
        gap:8px;
      }
      #${FORM_ID} .canvas-ext-default-toggle {
        display:inline-flex;
        align-items:center;
        gap:8px;
        height:34px;
        padding:0 12px;
        border:1px solid var(--line, #e5e7eb);
        border-radius:8px;
        background:var(--soft, #f8fafc);
        color:var(--text, #111827);
        font-size:12px;
        font-weight:800;
        white-space:nowrap;
      }
      #${FORM_ID} .canvas-ext-default-toggle input {
        width:14px;
        height:14px;
        accent-color:#111827;
      }
      #${FORM_ID} .canvas-ext-default-actions {
        display:flex;
        align-items:center;
        gap:8px;
        flex-wrap:wrap;
        margin-top:16px;
      }
      #${FORM_ID} .canvas-ext-default-status {
        color:var(--muted, #64748b);
        font-size:11px;
        font-weight:750;
      }
      @media (max-width: 900px) {
        #${OVERLAY_ID} {
          justify-content:center;
          padding:64px 16px 20px;
        }
        #${FORM_ID} .canvas-ext-default-grid {
          grid-template-columns:repeat(2, minmax(0, 1fr));
        }
      }
      @media (max-width: 560px) {
        #${ACTIONS_ID} {
          width:100%;
          justify-content:flex-start;
        }
        #${FORM_ID} .canvas-ext-default-grid {
          grid-template-columns:1fr;
        }
        #${FORM_ID} .canvas-ext-default-field.wide {
          grid-column:auto;
        }
        #${FORM_ID} .canvas-ext-default-top {
          align-items:flex-start;
          flex-direction:column;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function normalizeDefaults(raw){
    const source = raw && typeof raw === 'object' ? raw : {};
    return {
      enabled: source.enabled === true,
      provider: String(source.provider || '').trim(),
      model: String(source.model || '').trim(),
      quality: String(source.quality || 'auto').trim(),
      count: String(source.count || '1').trim(),
      resolution: String(source.resolution || '1k').trim(),
      ratio: source.ratio === undefined || source.ratio === null ? 'square' : String(source.ratio).trim(),
      customWidth: String(source.customWidth || '').trim(),
      customHeight: String(source.customHeight || '').trim(),
      customRatioWidth: String(source.customRatioWidth || '').trim(),
      customRatioHeight: String(source.customRatioHeight || '').trim()
    };
  }

  function providerProtocol(provider){
    const proto = String(provider?.protocol || '').toLowerCase();
    const id = String(provider?.id || '').toLowerCase();
    if(proto === 'runninghub' || id === 'runninghub') return 'runninghub';
    return proto || 'api';
  }

  function imageProviders(){
    return (state.providers || []).filter(provider => {
      if(!provider || provider.enabled === false) return false;
      return (provider.image_models || []).length
        || (provider.rh_apps || []).length
        || (provider.rh_workflows || []).length;
    });
  }

  function providerById(id){
    const providers = imageProviders();
    return providers.find(provider => provider.id === id) || providers[0] || null;
  }

  function runningHubEntryId(entry, kind){
    if(!entry || typeof entry !== 'object') return '';
    const raw = kind === 'workflow' ? (entry.workflowId || entry.id) : (entry.appId || entry.webappId || entry.id);
    return String(raw || '').trim();
  }

  function providerModels(providerId){
    const provider = providerById(providerId);
    if(!provider) return [];
    if(providerProtocol(provider) === 'runninghub'){
      const workflows = (provider.rh_workflows || [])
        .filter(item => item && item.enabled !== false && item.hidden !== true)
        .map(item => ({id: `workflow:${runningHubEntryId(item, 'workflow')}`, label: `[工作流] ${item.title || item.workflowId || item.id || ''}`}))
        .filter(item => item.id !== 'workflow:');
      const apps = (provider.rh_apps || [])
        .filter(item => item && item.enabled !== false && item.hidden !== true)
        .map(item => ({id: `app:${runningHubEntryId(item, 'app')}`, label: `[应用] ${item.title || item.appId || item.id || ''}`}))
        .filter(item => item.id !== 'app:');
      return [...workflows, ...apps];
    }
    return (provider.image_models || [])
      .map(model => ({id: String(model || '').trim(), label: String(model || '').trim()}))
      .filter(item => item.id);
  }

  function selectedProviderId(){
    const defaults = state.defaults || normalizeDefaults();
    const providers = imageProviders();
    if(providers.some(provider => provider.id === defaults.provider)) return defaults.provider;
    return providers[0]?.id || '';
  }

  function selectedModelId(providerId, requestedModel){
    const defaults = state.defaults || normalizeDefaults();
    const wanted = requestedModel === undefined ? defaults.model : requestedModel;
    const models = providerModels(providerId);
    if(models.some(model => model.id === wanted)) return wanted;
    return models[0]?.id || '';
  }

  function isAccioAgent(providerId){
    return ['accio-agent', 'accio_agent'].includes(String(providerId || '').trim().toLowerCase());
  }

  function isAccioAgentGpt(providerId, modelId){
    // Kept as a compatibility helper for callers that still use the old name.
    // All current Accio catalog image tiers accept explicit pixel dimensions.
    return isAccioAgent(providerId) && String(modelId || '').trim().toLowerCase() === 'gpt-image-2';
  }

  function resolutionEntries(providerId, modelId){
    if(isAccioAgent(providerId)){
      const entries = [
        {value: '1k', label: '1K'},
        {value: '2k', label: '2K'}
      ];
      entries.push({value: 'custom', label: '自定义尺寸'});
      return entries;
    }
    return [
      {value: 'auto', label: 'Auto'},
      {value: '1k', label: '1K'},
      {value: '2k', label: '2K'},
      {value: '4k', label: '4K'},
      {value: 'custom', label: '自定义尺寸'}
    ];
  }

  function normalizedResolution(providerId, modelId, requested){
    const value = String(requested || '1k').trim().toLowerCase();
    if(isAccioAgent(providerId)){
      const allowed = ['1k', '2k', 'custom'];
      return allowed.includes(value) ? value : '1k';
    }
    return ['auto', '1k', '2k', '4k', 'custom'].includes(value) ? value : '1k';
  }

  function renderResolutionOptions(providerId, modelId, selected){
    const normalized = normalizedResolution(providerId, modelId, selected);
    return resolutionEntries(providerId, modelId)
      .map(item => `<option value="${item.value}" ${item.value === normalized ? 'selected' : ''}>${item.label}</option>`)
      .join('');
  }

  function updateResolutionOptions(providerId, modelId){
    const select = byId('canvasExtDefaultResolution');
    if(!select) return;
    const selectedModel = modelId || byId('canvasExtDefaultModel')?.value || '';
    select.innerHTML = renderResolutionOptions(providerId, selectedModel, select.value);
    syncConditionalRows();
  }

  function enableDefaults(){
    const checkbox = byId('canvasExtDefaultEnabled');
    if(checkbox) checkbox.checked = true;
  }

  function setStatus(message){
    const status = byId(STATUS_ID);
    if(!status) return;
    status.textContent = message || '';
    clearTimeout(state.statusTimer);
    if(message){
      state.statusTimer = setTimeout(() => { status.textContent = ''; }, 2400);
    }
  }

  async function loadProviders(){
    const cfg = await fetch('/api/config', {cache: 'no-store'}).then(res => res.json());
    state.providers = Array.isArray(cfg.api_providers) ? cfg.api_providers : [];
  }

  async function loadDefaults(){
    const data = await fetch(API, {cache: 'no-store'}).then(res => res.json());
    state.defaults = normalizeDefaults(data?.data);
  }

  async function loadAll(){
    state.loading = true;
    try {
      await Promise.all([loadProviders(), loadDefaults()]);
      state.loaded = true;
    } finally {
      state.loading = false;
    }
  }

  function readForm(){
    return {
      enabled: byId('canvasExtDefaultEnabled')?.checked === true,
      provider: byId('canvasExtDefaultProvider')?.value || '',
      model: byId('canvasExtDefaultModel')?.value || '',
      quality: byId('canvasExtDefaultQuality')?.value || 'auto',
      count: byId('canvasExtDefaultCount')?.value || '1',
      resolution: byId('canvasExtDefaultResolution')?.value || '1k',
      ratio: byId('canvasExtDefaultRatio')?.value || 'square',
      customWidth: byId('canvasExtDefaultCustomWidth')?.value || '',
      customHeight: byId('canvasExtDefaultCustomHeight')?.value || '',
      customRatioWidth: byId('canvasExtDefaultCustomRatioWidth')?.value || '',
      customRatioHeight: byId('canvasExtDefaultCustomRatioHeight')?.value || ''
    };
  }

  function syncConditionalRows(){
    const resolution = byId('canvasExtDefaultResolution')?.value || '';
    const ratio = byId('canvasExtDefaultRatio')?.value || '';
    const customSize = byId('canvasExtDefaultCustomSizeRow');
    const customRatio = byId('canvasExtDefaultCustomRatioRow');
    if(customSize) customSize.style.display = resolution === 'custom' ? '' : 'none';
    if(customRatio) customRatio.style.display = resolution !== 'custom' && ratio === 'custom' ? '' : 'none';
  }

  function renderProviderOptions(selected){
    const providers = imageProviders();
    if(!providers.length) return '<option value="">暂无可用生图平台</option>';
    return providers.map(provider => {
      const label = provider.name || provider.id;
      return `<option value="${escapeHtml(provider.id)}" ${provider.id === selected ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    }).join('');
  }

  function renderModelOptions(providerId, selected){
    const models = providerModels(providerId);
    if(!models.length) return '<option value="">暂无模型</option>';
    return models
      .map(model => `<option value="${escapeHtml(model.id)}" ${model.id === selected ? 'selected' : ''}>${escapeHtml(model.label || model.id)}</option>`)
      .join('');
  }

  function updateModelOptions(){
    const providerId = byId('canvasExtDefaultProvider')?.value || '';
    const modelSelect = byId('canvasExtDefaultModel');
    if(!modelSelect) return;
    const selected = selectedModelId(providerId, modelSelect.value);
    modelSelect.innerHTML = renderModelOptions(providerId, selected);
  }

  function broadcastDefaultsChanged(){
    const message = {type: 'online-defaults-changed', updated_at: Date.now()};
    try { new BroadcastChannel('studio-api').postMessage(message); } catch(_err) {}
    try { window.parent?.postMessage(message, '*'); } catch(_err) {}
    try { window.top?.postMessage(message, '*'); } catch(_err) {}
  }

  async function saveDefaults(){
    if(state.saving) return;
    state.saving = true;
    const button = byId('canvasExtDefaultSave');
    if(button) button.disabled = true;
    setStatus('保存中...');
    try {
      const res = await fetch(API, {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(readForm())
      });
      if(!res.ok) throw new Error(await res.text() || '保存失败');
      const data = await res.json();
      state.defaults = normalizeDefaults(data?.data);
      broadcastDefaultsChanged();
      renderPanel();
      setStatus('已保存，全局生效');
    } catch(err) {
      console.warn('[canvas-ext] global defaults save failed', err);
      setStatus('保存失败');
    } finally {
      state.saving = false;
      const currentButton = byId('canvasExtDefaultSave');
      if(currentButton) currentButton.disabled = false;
    }
  }

  async function reloadAll(){
    setStatus('刷新中...');
    try {
      await loadAll();
      render();
      setStatus('');
    } catch(err) {
      console.warn('[canvas-ext] global defaults reload failed', err);
      setStatus('刷新失败');
    }
  }

  function removeLegacyInlineCard(){
    const legacy = byId(LEGACY_CARD_ID);
    if(legacy && !legacy.closest(`#${OVERLAY_ID}`)){
      legacy.remove();
    }
  }

  function mountButton(){
    const pageHead = document.querySelector('.page-head');
    if(!pageHead) return;

    let actions = byId(ACTIONS_ID);
    if(!actions){
      actions = document.createElement('div');
      actions.id = ACTIONS_ID;
      actions.className = 'canvas-ext-api-head-actions';
      const status = byId('status');
      pageHead.appendChild(actions);
      if(status) actions.appendChild(status);
    }

    if(byId(BTN_ID)) return;
    const button = document.createElement('button');
    button.id = BTN_ID;
    button.className = 'action-btn primary-btn';
    button.type = 'button';
    button.title = '全局设置';
    button.innerHTML = '<i data-lucide="settings" class="w-3.5 h-3.5"></i><span>全局设置</span>';
    button.title = '全局图片 API';
    button.innerHTML = '<i data-lucide="image" class="w-3.5 h-3.5"></i><span>全局图片 API</span>';
    button.addEventListener('click', openPanel);
    actions.insertBefore(button, actions.firstChild);
    try { window.lucide?.createIcons?.(); } catch(_err) {}
  }

  function ensureOverlay(){
    let overlay = byId(OVERLAY_ID);
    if(overlay) return overlay;

    overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    overlay.setAttribute('aria-hidden', 'true');
    overlay.innerHTML = `
      <div class="canvas-ext-default-backdrop"></div>
      <section class="canvas-ext-default-panel" role="dialog" aria-modal="true" aria-labelledby="canvasExtGlobalDefaultsTitle">
        <div class="canvas-ext-default-panel-head">
          <div>
            <div id="canvasExtGlobalDefaultsTitle" class="canvas-ext-default-panel-title">全局在线生图默认</div>
            <div class="canvas-ext-default-panel-sub">用于在线生图页面，也会作为画布中新建 API 生图节点的默认平台、模型和尺寸。</div>
          </div>
          <button id="canvasExtGlobalDefaultsClose" class="canvas-ext-default-close" type="button" aria-label="关闭">
            <i data-lucide="x" class="w-4 h-4"></i>
          </button>
        </div>
        <div id="${FORM_ID}"></div>
      </section>
    `;
    document.body.appendChild(overlay);
    overlay.addEventListener('pointerdown', event => {
      if(event.target === overlay || event.target.classList.contains('canvas-ext-default-backdrop')){
        closePanel();
      }
    });
    byId('canvasExtGlobalDefaultsClose')?.addEventListener('click', closePanel);
    try { window.lucide?.createIcons?.(); } catch(_err) {}
    return overlay;
  }

  function openPanel(){
    state.panelOpen = true;
    injectStyle();
    removeLegacyInlineCard();
    const overlay = ensureOverlay();
    overlay.classList.add('is-open');
    overlay.setAttribute('aria-hidden', 'false');
    renderPanel();
    if(!state.loaded && !state.loading){
      reloadAll().catch(err => console.warn('[canvas-ext] global defaults open reload failed', err));
    }
  }

  function closePanel(){
    state.panelOpen = false;
    const overlay = byId(OVERLAY_ID);
    if(!overlay) return;
    overlay.classList.remove('is-open');
    overlay.setAttribute('aria-hidden', 'true');
  }

  function renderPanel(){
    if(!state.panelOpen) return;
    ensureOverlay();
    const form = byId(FORM_ID);
    if(!form) return;

    if(state.loading && !state.loaded){
      form.innerHTML = '<div class="canvas-ext-default-loading">正在读取平台和默认配置...</div>';
      return;
    }

    const defaults = state.defaults || normalizeDefaults();
    const providerId = selectedProviderId();
    const modelId = selectedModelId(providerId);
    const resolution = normalizedResolution(providerId, modelId, defaults.resolution);
    form.innerHTML = `
      <div class="canvas-ext-default-top">
        <div class="canvas-ext-default-note">这里保存的是全局默认值，新增 API 平台时不会自动改动这些配置。</div>
        <label class="canvas-ext-default-toggle">
          <input id="canvasExtDefaultEnabled" type="checkbox" ${defaults.enabled ? 'checked' : ''}>
          <span>启用全局默认</span>
        </label>
      </div>
      <div class="canvas-ext-default-grid">
        <label class="canvas-ext-default-field wide">
          <span class="canvas-ext-default-label">默认 API 平台</span>
          <select id="canvasExtDefaultProvider">${renderProviderOptions(providerId)}</select>
        </label>
        <label class="canvas-ext-default-field wide">
          <span class="canvas-ext-default-label">默认模型</span>
          <select id="canvasExtDefaultModel">${renderModelOptions(providerId, modelId)}</select>
        </label>
        <label class="canvas-ext-default-field">
          <span class="canvas-ext-default-label">分辨率</span>
          <select id="canvasExtDefaultResolution">
            ${renderResolutionOptions(providerId, modelId, resolution)}
          </select>
        </label>
        <label class="canvas-ext-default-field">
          <span class="canvas-ext-default-label">宽高比</span>
          <select id="canvasExtDefaultRatio">
            <option value="square" ${defaults.ratio === 'square' ? 'selected' : ''}>1:1</option>
            <option value="portrait" ${defaults.ratio === 'portrait' ? 'selected' : ''}>2:3</option>
            <option value="landscape" ${defaults.ratio === 'landscape' ? 'selected' : ''}>3:2</option>
            <option value="portrait43" ${defaults.ratio === 'portrait43' ? 'selected' : ''}>3:4</option>
            <option value="landscape43" ${defaults.ratio === 'landscape43' ? 'selected' : ''}>4:3</option>
            <option value="story" ${defaults.ratio === 'story' ? 'selected' : ''}>9:16</option>
            <option value="wide" ${defaults.ratio === 'wide' ? 'selected' : ''}>16:9</option>
            <option value="ultrawide" ${defaults.ratio === 'ultrawide' ? 'selected' : ''}>21:9</option>
            <option value="ultratall" ${defaults.ratio === 'ultratall' ? 'selected' : ''}>9:21</option>
            <option value="source" ${defaults.ratio === 'source' ? 'selected' : ''}>跟随参考图</option>
            <option value="custom" ${defaults.ratio === 'custom' ? 'selected' : ''}>自定义比例</option>
          </select>
        </label>
        <label class="canvas-ext-default-field">
          <span class="canvas-ext-default-label">质量</span>
          <select id="canvasExtDefaultQuality">
            <option value="auto" ${defaults.quality === 'auto' ? 'selected' : ''}>Auto</option>
            <option value="low" ${defaults.quality === 'low' ? 'selected' : ''}>Low</option>
            <option value="medium" ${defaults.quality === 'medium' ? 'selected' : ''}>Medium</option>
            <option value="high" ${defaults.quality === 'high' ? 'selected' : ''}>High</option>
          </select>
        </label>
        <label class="canvas-ext-default-field">
          <span class="canvas-ext-default-label">数量</span>
          <select id="canvasExtDefaultCount">
            ${[1,2,3,4].map(count => `<option value="${count}" ${String(defaults.count) === String(count) ? 'selected' : ''}>x${count}</option>`).join('')}
          </select>
        </label>
        <label id="canvasExtDefaultCustomSizeRow" class="canvas-ext-default-field wide">
          <span class="canvas-ext-default-label">自定义尺寸</span>
          <div class="canvas-ext-default-inline-grid">
            <input id="canvasExtDefaultCustomWidth" type="number" min="64" step="64" value="${escapeHtml(defaults.customWidth)}" placeholder="宽">
            <input id="canvasExtDefaultCustomHeight" type="number" min="64" step="64" value="${escapeHtml(defaults.customHeight)}" placeholder="高">
          </div>
        </label>
        <label id="canvasExtDefaultCustomRatioRow" class="canvas-ext-default-field wide">
          <span class="canvas-ext-default-label">自定义比例</span>
          <div class="canvas-ext-default-inline-grid">
            <input id="canvasExtDefaultCustomRatioWidth" type="number" min="1" step="1" value="${escapeHtml(defaults.customRatioWidth)}" placeholder="宽">
            <input id="canvasExtDefaultCustomRatioHeight" type="number" min="1" step="1" value="${escapeHtml(defaults.customRatioHeight)}" placeholder="高">
          </div>
        </label>
      </div>
      <div class="canvas-ext-default-actions">
        <button id="canvasExtDefaultSave" class="action-btn save-btn" type="button">保存全局默认</button>
        <button id="canvasExtDefaultReload" class="action-btn" type="button">刷新平台列表</button>
        <span id="${STATUS_ID}" class="canvas-ext-default-status"></span>
      </div>
    `;

    byId('canvasExtDefaultProvider')?.addEventListener('change', () => {
      enableDefaults();
      const formData = readForm();
      state.defaults = {...formData, model: selectedModelId(formData.provider, '')};
      updateModelOptions();
      updateResolutionOptions(formData.provider, byId('canvasExtDefaultModel')?.value || '');
    });
    byId('canvasExtDefaultModel')?.addEventListener('change', event => {
      enableDefaults();
      updateResolutionOptions(byId('canvasExtDefaultProvider')?.value || '', event.target.value);
    });
    ['canvasExtDefaultResolution','canvasExtDefaultRatio'].forEach(id => {
      byId(id)?.addEventListener('change', syncConditionalRows);
    });
    form.querySelectorAll('.canvas-ext-default-grid select, .canvas-ext-default-grid input').forEach(control => {
      control.addEventListener(control.tagName === 'INPUT' ? 'input' : 'change', enableDefaults);
    });
    byId('canvasExtDefaultSave')?.addEventListener('click', saveDefaults);
    byId('canvasExtDefaultReload')?.addEventListener('click', reloadAll);
    syncConditionalRows();
    try { window.lucide?.createIcons?.(); } catch(_err) {}
  }

  function render(){
    if(!isApiSettingsPage()) return;
    injectStyle();
    removeLegacyInlineCard();
    mountButton();
    if(state.panelOpen) renderPanel();
  }

  async function boot(){
    if(!isApiSettingsPage()) return;
    render();
    try {
      await loadAll();
      render();
    } catch(err) {
      console.warn('[canvas-ext] global defaults boot failed', err);
    }
  }

  function listen(){
    const reload = event => {
      const data = event?.data || event;
      if(data?.type === 'providers-changed' || data?.type === 'online-defaults-changed'){
        reloadAll().catch(err => console.warn('[canvas-ext] global defaults reload failed', err));
      }
    };
    try {
      const channel = new BroadcastChannel('studio-api');
      channel.addEventListener('message', reload);
    } catch(_err) {}
    window.addEventListener('message', reload);
    document.addEventListener('keydown', event => {
      if(event.key === 'Escape' && state.panelOpen) closePanel();
    });
  }

  if(document.readyState === 'loading'){
    document.addEventListener('DOMContentLoaded', () => { listen(); boot(); }, {once: true});
  } else {
    listen();
    boot();
  }
})();
