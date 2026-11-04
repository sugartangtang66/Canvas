(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.videoApiDefaultsInstalled) return;
  ext.videoApiDefaultsInstalled = true;

  const API = '/api/custom/video-defaults';
  const BTN_ID = 'canvasExtGlobalVideoDefaultsBtn';
  const ACTIONS_ID = 'canvasExtApiHeadActions';
  const OVERLAY_ID = 'canvasExtVideoDefaultsOverlay';
  const FORM_ID = 'canvasExtVideoDefaultsForm';
  const STATUS_ID = 'canvasExtVideoDefaultsStatus';
  const STYLE_ID = 'canvasExtVideoDefaultsStyle';
  const state = {providers:[], defaults:null, loaded:false, loading:false, open:false, saving:false, timer:0};

  const ASPECTS = ['16:9','9:16','1:1','4:3','3:4','21:9','9:21','keep_ratio','adaptive'];
  const RESOLUTIONS = [
    {value:'', label:'Auto'},
    {value:'480p', label:'480p'},
    {value:'720p', label:'720p'},
    {value:'1080p', label:'1080p'}
  ];
  const TOGGLES = [
    ['enhancePrompt', '提示词增强'],
    ['enableUpsample', '高清放大'],
    ['watermark', '添加水印'],
    ['cameraFixed', '固定镜头'],
    ['generateAudio', '生成音频'],
    ['multimodal', '多模态'],
    ['useFrameRoles', '首尾帧模式']
  ];

  function byId(id){ return document.getElementById(id); }
  function isSettingsPage(){ return Boolean(byId('providerList') && byId('settingsContent')); }
  function escapeHtml(value){
    return String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  }
  function normalizeDefaults(raw){
    const source = raw && typeof raw === 'object' ? raw : {};
    return {
      enabled: source.enabled === true,
      provider: String(source.provider || '').trim(),
      model: String(source.model || '').trim(),
      duration: Math.max(1, Math.min(60, Number(source.duration || 5))),
      aspectRatio: String(source.aspectRatio || '16:9').trim(),
      resolution: String(source.resolution || '').trim(),
      enhancePrompt: source.enhancePrompt === true,
      enableUpsample: source.enableUpsample === true,
      watermark: source.watermark === true,
      cameraFixed: source.cameraFixed === true,
      generateAudio: source.generateAudio === true,
      multimodal: source.multimodal === true,
      useFrameRoles: source.useFrameRoles === true
    };
  }
  function videoProviders(){
    return state.providers.filter(provider => provider && provider.enabled !== false && (provider.video_models || []).length);
  }
  function providerById(id){
    const providers = videoProviders();
    return providers.find(provider => provider.id === id) || providers[0] || null;
  }
  function selectedProviderId(){
    const requested = state.defaults?.provider || '';
    return videoProviders().some(provider => provider.id === requested) ? requested : (videoProviders()[0]?.id || '');
  }
  function modelEntries(providerId){
    const provider = providerById(providerId);
    if(!provider) return [];
    const aliases = provider.model_aliases || provider.model_names || {};
    return [...new Set((provider.video_models || []).map(value => String(value || '').trim()).filter(Boolean))]
      .map(id => ({id, label:String(aliases[id] || id)}));
  }
  function selectedModel(providerId, requested){
    const models = modelEntries(providerId);
    const wanted = requested === undefined ? state.defaults?.model : requested;
    return models.some(model => model.id === wanted) ? wanted : (models[0]?.id || '');
  }

  function injectStyle(){
    if(byId(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      #${OVERLAY_ID}{position:fixed;inset:0;z-index:10030;display:none;align-items:flex-start;justify-content:flex-end;padding:72px 28px 28px}
      #${OVERLAY_ID}.is-open{display:flex}
      #${OVERLAY_ID} .ved-backdrop{position:absolute;inset:0;background:rgba(15,23,42,.34);backdrop-filter:blur(2px)}
      #${OVERLAY_ID} .ved-panel{position:relative;width:min(720px,calc(100vw - 32px));max-height:calc(100vh - 96px);overflow:auto;background:var(--panel,#fff);color:var(--text,#111827);border:1px solid var(--line,#e5e7eb);border-radius:8px;box-shadow:0 24px 60px rgba(15,23,42,.22)}
      #${OVERLAY_ID} .ved-head{position:sticky;top:0;z-index:2;display:flex;align-items:center;justify-content:space-between;padding:18px 20px 14px;background:var(--panel,#fff);border-bottom:1px solid var(--line,#e5e7eb)}
      #${OVERLAY_ID} .ved-title{font-size:17px;font-weight:900}
      #${OVERLAY_ID} .ved-close{width:32px;height:32px;display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--line,#e5e7eb);border-radius:8px;background:var(--soft,#f8fafc);color:var(--text,#111827);cursor:pointer}
      #${FORM_ID}{padding:18px 20px 20px}
      #${FORM_ID} .ved-top{display:flex;justify-content:flex-end;margin-bottom:14px}
      #${FORM_ID} .ved-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
      #${FORM_ID} .ved-field{display:flex;flex-direction:column;gap:7px;min-width:0}
      #${FORM_ID} .ved-field.wide{grid-column:span 2}
      #${FORM_ID} .ved-label{color:var(--muted,#64748b);font-size:11px;font-weight:800}
      #${FORM_ID} select,#${FORM_ID} input[type=number]{width:100%;height:36px;border:1px solid var(--line,#e5e7eb);border-radius:8px;background:var(--panel,#fff);color:var(--text,#111827);padding:0 10px;font-size:12px;font-weight:750}
      #${FORM_ID} .ved-toggle,#${FORM_ID} .ved-option{display:inline-flex;align-items:center;gap:8px;min-height:34px;padding:0 12px;border:1px solid var(--line,#e5e7eb);border-radius:8px;background:var(--soft,#f8fafc);font-size:12px;font-weight:800}
      #${FORM_ID} .ved-toggle input,#${FORM_ID} .ved-option input{width:14px;height:14px;accent-color:#111827}
      #${FORM_ID} .ved-options{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-top:16px}
      #${FORM_ID} .ved-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:16px}
      #${STATUS_ID}{color:var(--muted,#64748b);font-size:11px;font-weight:750}
      @media(max-width:760px){#${OVERLAY_ID}{justify-content:center;padding:64px 16px 20px}#${FORM_ID} .ved-grid,#${FORM_ID} .ved-options{grid-template-columns:1fr 1fr}}
      @media(max-width:520px){#${FORM_ID} .ved-grid,#${FORM_ID} .ved-options{grid-template-columns:1fr}#${FORM_ID} .ved-field.wide{grid-column:auto}}
    `;
    document.head.appendChild(style);
  }

  async function loadAll(){
    state.loading = true;
    try {
      const [config, defaults] = await Promise.all([
        fetch('/api/config', {cache:'no-store'}).then(response => response.json()),
        fetch(API, {cache:'no-store'}).then(response => response.json())
      ]);
      state.providers = Array.isArray(config.api_providers) ? config.api_providers : [];
      state.defaults = normalizeDefaults(defaults?.data);
      state.loaded = true;
    } finally { state.loading = false; }
  }

  function providerOptions(selected){
    const providers = videoProviders();
    if(!providers.length) return '<option value="">暂无可用视频平台</option>';
    return providers.map(provider => `<option value="${escapeHtml(provider.id)}" ${provider.id === selected ? 'selected' : ''}>${escapeHtml(provider.name || provider.id)}</option>`).join('');
  }
  function modelOptions(providerId, selected){
    const models = modelEntries(providerId);
    if(!models.length) return '<option value="">暂无视频模型</option>';
    return models.map(model => `<option value="${escapeHtml(model.id)}" ${model.id === selected ? 'selected' : ''}>${escapeHtml(model.label)}</option>`).join('');
  }
  function optionList(items, selected){
    return items.map(item => {
      const value = typeof item === 'string' ? item : item.value;
      const label = typeof item === 'string' ? item : item.label;
      return `<option value="${escapeHtml(value)}" ${value === selected ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    }).join('');
  }
  function setStatus(message){
    const target = byId(STATUS_ID);
    if(!target) return;
    target.textContent = message || '';
    clearTimeout(state.timer);
    if(message) state.timer = setTimeout(() => { if(target) target.textContent = ''; }, 2600);
  }
  function readForm(){
    const result = {
      enabled: byId('canvasExtVideoDefaultEnabled')?.checked === true,
      provider: byId('canvasExtVideoDefaultProvider')?.value || '',
      model: byId('canvasExtVideoDefaultModel')?.value || '',
      duration: Number(byId('canvasExtVideoDefaultDuration')?.value || 5),
      aspectRatio: byId('canvasExtVideoDefaultAspect')?.value || '16:9',
      resolution: byId('canvasExtVideoDefaultResolution')?.value || ''
    };
    TOGGLES.forEach(([key]) => { result[key] = byId(`canvasExtVideoDefault_${key}`)?.checked === true; });
    if(result.multimodal) result.useFrameRoles = false;
    return result;
  }
  function enableDefaults(){
    const checkbox = byId('canvasExtVideoDefaultEnabled');
    if(checkbox) checkbox.checked = true;
  }
  function broadcast(){
    const message = {type:'video-defaults-changed', updated_at:Date.now()};
    try { new BroadcastChannel('studio-api').postMessage(message); } catch(_error) {}
    try { window.parent?.postMessage(message, '*'); } catch(_error) {}
    try { window.top?.postMessage(message, '*'); } catch(_error) {}
  }
  async function save(){
    if(state.saving) return;
    state.saving = true;
    const button = byId('canvasExtVideoDefaultSave');
    if(button) button.disabled = true;
    setStatus('保存中...');
    try {
      const response = await fetch(API, {method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify(readForm())});
      if(!response.ok) throw new Error(await response.text() || '保存失败');
      state.defaults = normalizeDefaults((await response.json())?.data);
      broadcast();
      renderForm();
      setStatus('已保存，全局生效');
    } catch(error) {
      console.warn('[canvas-ext] video defaults save failed', error);
      setStatus('保存失败');
    } finally {
      state.saving = false;
      const current = byId('canvasExtVideoDefaultSave');
      if(current) current.disabled = false;
    }
  }

  function renderForm(){
    if(!state.open) return;
    const form = byId(FORM_ID);
    if(!form) return;
    if(state.loading && !state.loaded){ form.innerHTML = '<div>正在读取视频平台...</div>'; return; }
    const defaults = state.defaults || normalizeDefaults();
    const providerId = selectedProviderId();
    const modelId = selectedModel(providerId);
    form.innerHTML = `
      <div class="ved-top"><label class="ved-toggle"><input id="canvasExtVideoDefaultEnabled" type="checkbox" ${defaults.enabled ? 'checked' : ''}><span>启用全局视频默认</span></label></div>
      <div class="ved-grid">
        <label class="ved-field wide"><span class="ved-label">默认 API 平台</span><select id="canvasExtVideoDefaultProvider">${providerOptions(providerId)}</select></label>
        <label class="ved-field"><span class="ved-label">默认模型</span><select id="canvasExtVideoDefaultModel">${modelOptions(providerId, modelId)}</select></label>
        <label class="ved-field"><span class="ved-label">时长（秒）</span><input id="canvasExtVideoDefaultDuration" type="number" min="1" max="60" step="1" value="${defaults.duration}"></label>
        <label class="ved-field"><span class="ved-label">画面比例</span><select id="canvasExtVideoDefaultAspect">${optionList(ASPECTS, defaults.aspectRatio)}</select></label>
        <label class="ved-field"><span class="ved-label">分辨率</span><select id="canvasExtVideoDefaultResolution">${optionList(RESOLUTIONS, defaults.resolution)}</select></label>
      </div>
      <div class="ved-options">${TOGGLES.map(([key,label]) => `<label class="ved-option"><input id="canvasExtVideoDefault_${key}" type="checkbox" ${defaults[key] ? 'checked' : ''}><span>${label}</span></label>`).join('')}</div>
      <div class="ved-actions"><button id="canvasExtVideoDefaultSave" class="action-btn save-btn" type="button">保存全局视频默认</button><button id="canvasExtVideoDefaultReload" class="action-btn" type="button">刷新平台列表</button><span id="${STATUS_ID}"></span></div>
    `;
    byId('canvasExtVideoDefaultProvider')?.addEventListener('change', event => {
      enableDefaults();
      const modelSelect = byId('canvasExtVideoDefaultModel');
      if(modelSelect) modelSelect.innerHTML = modelOptions(event.target.value, selectedModel(event.target.value, ''));
    });
    const multimodal = byId('canvasExtVideoDefault_multimodal');
    const frameRoles = byId('canvasExtVideoDefault_useFrameRoles');
    multimodal?.addEventListener('change', () => { if(multimodal.checked && frameRoles) frameRoles.checked = false; });
    frameRoles?.addEventListener('change', () => { if(frameRoles.checked && multimodal) multimodal.checked = false; });
    form.querySelectorAll('.ved-grid select, .ved-grid input, .ved-options input').forEach(control => {
      control.addEventListener(control.tagName === 'INPUT' ? 'input' : 'change', enableDefaults);
    });
    byId('canvasExtVideoDefaultSave')?.addEventListener('click', save);
    byId('canvasExtVideoDefaultReload')?.addEventListener('click', async () => { await loadAll(); renderForm(); });
  }

  function ensureOverlay(){
    let overlay = byId(OVERLAY_ID);
    if(overlay) return overlay;
    overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    overlay.setAttribute('aria-hidden', 'true');
    overlay.innerHTML = `<div class="ved-backdrop"></div><section class="ved-panel" role="dialog" aria-modal="true" aria-labelledby="canvasExtVideoDefaultsTitle"><div class="ved-head"><div id="canvasExtVideoDefaultsTitle" class="ved-title">全局视频生成 API</div><button class="ved-close" type="button" aria-label="关闭"><i data-lucide="x" class="w-4 h-4"></i></button></div><div id="${FORM_ID}"></div></section>`;
    document.body.appendChild(overlay);
    overlay.addEventListener('pointerdown', event => { if(event.target === overlay || event.target.classList.contains('ved-backdrop')) close(); });
    overlay.querySelector('.ved-close')?.addEventListener('click', close);
    return overlay;
  }
  function open(){
    state.open = true;
    injectStyle();
    const overlay = ensureOverlay();
    overlay.classList.add('is-open');
    overlay.setAttribute('aria-hidden', 'false');
    renderForm();
    if(!state.loaded && !state.loading) loadAll().then(renderForm).catch(error => { console.warn(error); setStatus('读取失败'); });
    try { window.lucide?.createIcons?.(); } catch(_error) {}
  }
  function close(){
    state.open = false;
    byId(OVERLAY_ID)?.classList.remove('is-open');
    byId(OVERLAY_ID)?.setAttribute('aria-hidden', 'true');
  }
  function mountButton(){
    const pageHead = document.querySelector('.page-head');
    if(!pageHead || byId(BTN_ID)) return;
    let actions = byId(ACTIONS_ID);
    if(!actions){
      actions = document.createElement('div');
      actions.id = ACTIONS_ID;
      actions.style.cssText = 'display:flex;align-items:center;justify-content:flex-end;gap:10px;margin-left:auto;';
      pageHead.appendChild(actions);
    }
    const button = document.createElement('button');
    button.id = BTN_ID;
    button.className = 'action-btn';
    button.type = 'button';
    button.title = '全局视频生成 API';
    button.innerHTML = '<i data-lucide="clapperboard" class="w-3.5 h-3.5"></i><span>全局视频 API</span>';
    button.addEventListener('click', open);
    const status = byId('status');
    actions.insertBefore(button, status?.parentElement === actions ? status : null);
    try { window.lucide?.createIcons?.(); } catch(_error) {}
  }
  function listen(){
    const reload = event => {
      const payload = event?.data || event;
      if(payload?.type === 'providers-changed') loadAll().then(renderForm).catch(console.warn);
    };
    try { new BroadcastChannel('studio-api').addEventListener('message', reload); } catch(_error) {}
    window.addEventListener('message', reload);
    document.addEventListener('keydown', event => { if(event.key === 'Escape' && state.open) close(); });
  }
  function boot(){
    if(!isSettingsPage()) return;
    injectStyle();
    mountButton();
    listen();
    loadAll().then(renderForm).catch(error => console.warn('[canvas-ext] video defaults boot failed', error));
  }

  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, {once:true});
  else boot();
})();
