(function () {
  const state = {
    config: null,
    draft: null,
    selectedModelId: '',
    loading: false,
  };

  const $ = (id) => document.getElementById(id);

  const statusBar = $('statusBar');
  const modelList = $('modelList');
  const previewPrompt = $('previewPrompt');
  const previewSize = $('previewSize');
  const previewQuality = $('previewQuality');
  const previewRefs = $('previewRefs');
  const resolveRefs = $('resolveRefs');
  const previewOutput = $('previewOutput');

  function clone(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
  }

  function escapeHtml(text) {
    return String(text ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  function setStatus(text, kind = '') {
    if (!statusBar) return;
    statusBar.className = ['status', kind].filter(Boolean).join(' ');
    statusBar.textContent = text;
  }

  function splitList(text) {
    return String(text || '')
      .split(/[\n,]/g)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  function parseJson(text, fallback = {}) {
    const value = String(text || '').trim();
    if (!value) return fallback;
    return JSON.parse(value);
  }

  function hydrate(config) {
    const draft = clone(config || {});
    draft.provider = draft.provider || {};
    draft.models = draft.models || {};
    draft.provider.model_order = Array.isArray(draft.provider.model_order) ? draft.provider.model_order : Object.keys(draft.models);
    draft.provider._model_order_text = draft.provider.model_order.join(', ');
    for (const model of Object.values(draft.models)) {
      model._extra_body_text = Object.keys(model.extra_body || {}).length ? JSON.stringify(model.extra_body || {}, null, 2) : '';
    }
    return draft;
  }

  function modelIds() {
    const provider = state.draft?.provider || {};
    const models = state.draft?.models || {};
    const ids = [];
    const seen = new Set();
    for (const id of provider.model_order || []) {
      if (models[id] && !seen.has(id)) {
        ids.push(id);
        seen.add(id);
      }
    }
    for (const id of Object.keys(models).sort()) {
      if (!seen.has(id)) ids.push(id);
    }
    return ids;
  }

  function ensureModel(id) {
    if (!state.draft.models[id]) {
      state.draft.models[id] = {
        id,
        name: id,
        kind: 'image',
        enabled: true,
        base_url: '',
        api_key: '',
        submit_path: '/api/v2/nano2',
        task_path: '/api/v2/nano/task',
        request: {
          mode: 'image_size',
          prompt_key: 'prompt',
          image_size_key: 'image_size',
          aspect_ratio_key: 'aspect_ratio',
          quality_key: '',
          reference_images_key: 'reference_images',
          reference_transport: 'public-or-upload',
          reference_limit: 20,
        },
        defaults: { image_size: '1K', aspect_ratio: '1:1', quality: '' },
        extra_body: {},
        notes: '',
        _extra_body_text: '',
      };
    }
  }

  function renderProvider() {
    const provider = state.draft.provider || {};
    document.querySelectorAll('[data-provider-field]').forEach((el) => {
      const field = el.dataset.providerField;
      if (field === 'model_order_text') {
        el.value = provider._model_order_text || '';
        return;
      }
      if (el.type === 'checkbox') {
        el.checked = Boolean(provider[field]);
        return;
      }
      el.value = provider[field] ?? '';
    });
  }

  function modelCard(model) {
    const request = model.request || {};
    const defaults = model.defaults || {};
    return `
      <article class="model-card" data-model-id="${escapeHtml(model.id)}">
        <div class="model-head">
          <div>
            <h3>${escapeHtml(model.name || model.id)}</h3>
            <small>${escapeHtml(model.id)}</small>
          </div>
          <div class="actions compact">
            <label class="toggle">
              <input data-model-field="enabled" type="checkbox" ${model.enabled !== false ? 'checked' : ''}>
              <span>启用</span>
            </label>
            <span class="pill ${model.enabled !== false ? 'good' : 'warn'}">${model.enabled !== false ? 'ACTIVE' : 'OFF'}</span>
          </div>
        </div>
        <div class="model-grid">
          <label class="field">
            <span>模型 ID</span>
            <input data-model-field="id" type="text" value="${escapeHtml(model.id)}" readonly>
          </label>
          <label class="field">
            <span>名称</span>
            <input data-model-field="name" type="text" value="${escapeHtml(model.name || '')}">
          </label>
          <label class="field">
            <span>类型</span>
            <select data-model-field="kind">
              ${['image', 'chat', 'video'].map((kind) => `<option value="${kind}" ${String(model.kind || 'image') === kind ? 'selected' : ''}>${kind}</option>`).join('')}
            </select>
          </label>
          <label class="field">
            <span>基础地址覆盖</span>
            <input data-model-field="base_url" type="text" value="${escapeHtml(model.base_url || '')}" placeholder="留空则跟随共享配置">
          </label>
          <label class="field">
            <span>API Key 覆盖</span>
            <input data-model-field="api_key" type="password" value="${escapeHtml(model.api_key || '')}" placeholder="留空则跟随共享配置">
          </label>
          <label class="field">
            <span>提交路径</span>
            <input data-model-field="submit_path" type="text" value="${escapeHtml(model.submit_path || '')}">
          </label>
          <label class="field">
            <span>任务路径</span>
            <input data-model-field="task_path" type="text" value="${escapeHtml(model.task_path || '')}">
          </label>
          <label class="field">
            <span>请求模式</span>
            <select data-model-field="request.mode">
              <option value="image_size" ${String(request.mode || 'image_size') === 'image_size' ? 'selected' : ''}>image_size</option>
              <option value="resolution" ${String(request.mode || 'image_size') === 'resolution' ? 'selected' : ''}>resolution</option>
            </select>
          </label>
          <label class="field">
            <span>Prompt Key</span>
            <input data-model-field="request.prompt_key" type="text" value="${escapeHtml(request.prompt_key || 'prompt')}">
          </label>
          <label class="field">
            <span>Size / Resolution Key</span>
            <input data-model-field="request.image_size_key" type="text" value="${escapeHtml(request.image_size_key || '')}">
          </label>
          <label class="field">
            <span>Aspect Ratio Key</span>
            <input data-model-field="request.aspect_ratio_key" type="text" value="${escapeHtml(request.aspect_ratio_key || '')}">
          </label>
          <label class="field">
            <span>Quality Key</span>
            <input data-model-field="request.quality_key" type="text" value="${escapeHtml(request.quality_key || '')}">
          </label>
          <label class="field">
            <span>参考图 Key</span>
            <input data-model-field="request.reference_images_key" type="text" value="${escapeHtml(request.reference_images_key || 'reference_images')}">
          </label>
          <label class="field">
            <span>参考图提交方式</span>
            <select data-model-field="request.reference_transport">
              <option value="public-or-upload" ${String(request.reference_transport || 'public-or-upload') === 'public-or-upload' ? 'selected' : ''}>公网优先，必要时上传</option>
              <option value="public-only" ${String(request.reference_transport || 'public-or-upload') === 'public-only' ? 'selected' : ''}>仅公网 URL</option>
            </select>
          </label>
          <label class="field">
            <span>参考图上限</span>
            <input data-model-field="request.reference_limit" type="number" min="1" max="50" value="${Number(request.reference_limit || 20)}">
          </label>
          <label class="field">
            <span>默认 Size</span>
            <input data-model-field="defaults.image_size" type="text" value="${escapeHtml(defaults.image_size || '1K')}">
          </label>
          <label class="field">
            <span>默认 Aspect</span>
            <input data-model-field="defaults.aspect_ratio" type="text" value="${escapeHtml(defaults.aspect_ratio || '1:1')}">
          </label>
          <label class="field">
            <span>默认 Quality</span>
            <input data-model-field="defaults.quality" type="text" value="${escapeHtml(defaults.quality || '')}">
          </label>
          <label class="field span-2">
            <span>额外参数</span>
            <textarea data-model-field="extra_body_text" rows="5" placeholder="{ }">${escapeHtml(model._extra_body_text || '')}</textarea>
          </label>
          <label class="field span-2">
            <span>备注</span>
            <textarea data-model-field="notes" rows="5">${escapeHtml(model.notes || '')}</textarea>
          </label>
        </div>
        <div class="model-actions">
          <button type="button" class="btn" data-action="save-model"><i data-lucide="save"></i><span>保存模型</span></button>
          <button type="button" class="btn ghost" data-action="preview-model"><i data-lucide="scan-search"></i><span>预览请求</span></button>
          <button type="button" class="btn ghost" data-action="clone-model"><i data-lucide="copy"></i><span>复制模型</span></button>
          <button type="button" class="btn danger" data-action="remove-model"><i data-lucide="trash-2"></i><span>删除</span></button>
        </div>
      </article>
    `;
  }

  function renderModels() {
    const ids = modelIds();
    if (!ids.length) {
      modelList.innerHTML = '<div class="empty">暂无 MX 模型</div>';
      return;
    }
    modelList.innerHTML = ids.map((id) => modelCard(state.draft.models[id])).join('');
    if (window.lucide) window.lucide.createIcons();
  }

  function render() {
    renderProvider();
    renderModels();
    if (window.lucide) window.lucide.createIcons();
  }

  function getCurrentPreviewRefs() {
    return String(previewRefs?.value || '')
      .split(/\r?\n/g)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  function syncDraftFromInputs() {
    const provider = state.draft.provider || (state.draft.provider = {});
    document.querySelectorAll('[data-provider-field]').forEach((el) => {
      const field = el.dataset.providerField;
      if (field === 'model_order_text') {
        provider._model_order_text = el.value;
        provider.model_order = splitList(el.value);
        return;
      }
      provider[field] = el.type === 'checkbox' ? el.checked : el.value;
    });

    for (const id of modelIds()) {
      const model = state.draft.models[id];
      document.querySelectorAll(`[data-model-id="${CSS.escape(id)}"] [data-model-field]`).forEach((el) => {
        const field = el.dataset.modelField;
        const value = el.type === 'checkbox' ? el.checked : el.value;
        if (field === 'extra_body_text') {
          model._extra_body_text = value;
          return;
        }
        const parts = field.split('.');
        let cursor = model;
        for (let i = 0; i < parts.length - 1; i += 1) {
          const key = parts[i];
          if (!cursor[key] || typeof cursor[key] !== 'object') cursor[key] = {};
          cursor = cursor[key];
        }
        cursor[parts[parts.length - 1]] = value;
      });
    }
  }

  function normalizeDraftForSave() {
    syncDraftFromInputs();
    const payload = clone(state.draft);
    payload.provider = payload.provider || {};
    payload.provider.model_order = splitList(payload.provider._model_order_text || payload.provider.model_order || []);
    delete payload.provider._model_order_text;
    payload.models = payload.models || {};
    for (const [id, model] of Object.entries(payload.models)) {
      model.id = id;
      if (typeof model.request?.reference_limit === 'string') {
        const parsed = parseInt(model.request.reference_limit, 10);
        model.request.reference_limit = Number.isFinite(parsed) ? parsed : 20;
      }
      if (model._extra_body_text) {
        try {
          model.extra_body = parseJson(model._extra_body_text, {});
        } catch (err) {
          throw new Error(`模型 ${id} 的额外参数不是合法 JSON：${err.message}`);
        }
      }
      delete model._extra_body_text;
    }
    return payload;
  }

  async function fetchJSON(url, options = {}) {
    const response = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok === false) {
      throw new Error(data.detail || data.message || `请求失败 (${response.status})`);
    }
    return data.data ?? data;
  }

  async function loadConfig() {
    state.loading = true;
    setStatus('正在加载 MX 配置...');
    try {
      const data = await fetchJSON('/api/custom/mx/config');
      state.config = data;
      state.draft = hydrate(data);
      state.selectedModelId = modelIds()[0] || '';
      render();
      setStatus('MX 配置已加载', 'ok');
    } catch (err) {
      setStatus(err.message || '加载失败', 'err');
    } finally {
      state.loading = false;
    }
  }

  async function saveProvider() {
    try {
      const payload = normalizeDraftForSave();
      const provider = payload.provider;
      await fetchJSON('/api/custom/mx/provider', {
        method: 'PUT',
        body: JSON.stringify(provider),
      });
      state.config = payload;
      state.draft = hydrate(payload);
      render();
      setStatus('共享配置已保存', 'ok');
    } catch (err) {
      setStatus(err.message || '保存失败', 'err');
    }
  }

  async function saveModel(modelId) {
    try {
      const payload = normalizeDraftForSave();
      const model = payload.models[modelId];
      if (!model) throw new Error(`未找到模型 ${modelId}`);
      await fetchJSON(`/api/custom/mx/models/${encodeURIComponent(modelId)}`, {
        method: 'PUT',
        body: JSON.stringify(model),
      });
      state.config = payload;
      state.draft = hydrate(payload);
      render();
      setStatus(`模型 ${modelId} 已保存`, 'ok');
    } catch (err) {
      setStatus(err.message || '保存失败', 'err');
    }
  }

  async function saveAll() {
    try {
      const payload = normalizeDraftForSave();
      await fetchJSON('/api/custom/mx/config', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      state.config = payload;
      state.draft = hydrate(payload);
      render();
      setStatus('MX 全量配置已保存', 'ok');
    } catch (err) {
      setStatus(err.message || '保存失败', 'err');
    }
  }

  async function reseed() {
    try {
      const data = await fetchJSON('/api/custom/mx/reseed', { method: 'POST', body: '{}' });
      state.config = data;
      state.draft = hydrate(data);
      state.selectedModelId = modelIds()[0] || '';
      render();
      setStatus('已按旧仓库重新迁移 MX 配置', 'ok');
    } catch (err) {
      setStatus(err.message || '重新迁移失败', 'err');
    }
  }

  function createModelId(base) {
    const root = String(base || 'mx-model').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'mx-model';
    let id = root;
    let index = 2;
    const existing = new Set(Object.keys(state.draft.models || {}));
    while (existing.has(id)) {
      id = `${root}-${index}`;
      index += 1;
    }
    return id;
  }

  function addModel() {
    syncDraftFromInputs();
    const id = createModelId('mx-model');
    state.draft.models[id] = {
      id,
      name: id,
      kind: 'image',
      enabled: true,
      base_url: '',
      api_key: '',
      submit_path: '/api/v2/nano2',
      task_path: '/api/v2/nano/task',
      request: {
        mode: 'image_size',
        prompt_key: 'prompt',
        image_size_key: 'image_size',
        aspect_ratio_key: 'aspect_ratio',
        quality_key: '',
        reference_images_key: 'reference_images',
        reference_transport: 'public-or-upload',
        reference_limit: 20,
      },
      defaults: { image_size: '1K', aspect_ratio: '1:1', quality: '' },
      extra_body: {},
      notes: '',
      _extra_body_text: '',
    };
    const order = splitList(state.draft.provider._model_order_text || '').filter(Boolean);
    order.push(id);
    state.draft.provider._model_order_text = order.join(', ');
    state.draft.provider.model_order = order;
    state.selectedModelId = id;
    render();
    setStatus(`已新增模型 ${id}`, 'warn');
  }

  function cloneModel(modelId) {
    syncDraftFromInputs();
    const source = state.draft.models[modelId];
    if (!source) return;
    const id = createModelId(modelId);
    const copy = clone(source);
    copy.id = id;
    copy.name = `${source.name || source.id} Copy`;
    copy._extra_body_text = Object.keys(copy.extra_body || {}).length ? JSON.stringify(copy.extra_body, null, 2) : '';
    state.draft.models[id] = copy;
    const order = splitList(state.draft.provider._model_order_text || '');
    order.push(id);
    state.draft.provider._model_order_text = order.join(', ');
    state.draft.provider.model_order = order;
    state.selectedModelId = id;
    render();
    setStatus(`已复制模型 ${modelId}`, 'ok');
  }

  function removeModel(modelId) {
    if (!confirm(`确认删除模型 ${modelId}？`)) return;
    delete state.draft.models[modelId];
    const order = splitList(state.draft.provider._model_order_text || '').filter((id) => id !== modelId);
    state.draft.provider._model_order_text = order.join(', ');
    state.draft.provider.model_order = order;
    render();
    setStatus(`已删除模型 ${modelId}`, 'warn');
  }

  async function previewModel(modelId) {
    try {
      syncDraftFromInputs();
      const payload = {
        prompt: previewPrompt?.value || '',
        size: previewSize?.value || '',
        quality: previewQuality?.value || '',
        reference_images: getCurrentPreviewRefs(),
        resolve_references: Boolean(resolveRefs?.checked),
      };
      const data = await fetchJSON(`/api/custom/mx/models/${encodeURIComponent(modelId)}/preview`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      previewOutput.textContent = JSON.stringify(data, null, 2);
      state.selectedModelId = modelId;
      setStatus(`已预览 ${modelId} 的请求体`, 'ok');
    } catch (err) {
      previewOutput.textContent = err.message || '预览失败';
      setStatus(err.message || '预览失败', 'err');
    }
  }

  document.addEventListener('input', (event) => {
    const providerField = event.target.closest('[data-provider-field]');
    if (providerField) {
      if (providerField.dataset.providerField === 'model_order_text') {
        state.draft.provider._model_order_text = providerField.value;
      } else {
        state.draft.provider[providerField.dataset.providerField] = providerField.type === 'checkbox' ? providerField.checked : providerField.value;
      }
      setStatus('配置已修改，尚未保存', 'warn');
      return;
    }
    const modelField = event.target.closest('[data-model-field]');
    if (modelField) {
      const card = event.target.closest('[data-model-id]');
      const id = card && card.dataset.modelId;
      if (!id) return;
      const model = state.draft.models[id];
      const field = modelField.dataset.modelField;
      if (field === 'extra_body_text') {
        model._extra_body_text = modelField.value;
      } else if (field === 'enabled') {
        model.enabled = modelField.checked;
      } else if (field.includes('.')) {
        const parts = field.split('.');
        let cursor = model;
        for (let i = 0; i < parts.length - 1; i += 1) {
          if (!cursor[parts[i]] || typeof cursor[parts[i]] !== 'object') cursor[parts[i]] = {};
          cursor = cursor[parts[i]];
        }
        cursor[parts[parts.length - 1]] = modelField.value;
      } else {
        model[field] = modelField.value;
      }
      setStatus('模型已修改，尚未保存', 'warn');
    }
  });

  document.addEventListener('click', (event) => {
    const action = event.target.closest('[data-action]');
    if (action) {
      const card = event.target.closest('[data-model-id]');
      const modelId = card && card.dataset.modelId;
      const type = action.dataset.action;
      if (type === 'save-model' && modelId) saveModel(modelId);
      if (type === 'preview-model' && modelId) previewModel(modelId);
      if (type === 'clone-model' && modelId) cloneModel(modelId);
      if (type === 'remove-model' && modelId) removeModel(modelId);
    }
  });

  $('reloadBtn').addEventListener('click', loadConfig);
  $('reseedBtn').addEventListener('click', reseed);
  $('saveAllBtn').addEventListener('click', saveAll);
  $('saveProviderBtn').addEventListener('click', saveProvider);
  $('previewAllBtn').addEventListener('click', () => {
    const id = state.selectedModelId || modelIds()[0];
    if (id) previewModel(id);
  });
  $('addModelBtn').addEventListener('click', addModel);

  loadConfig();
})();
