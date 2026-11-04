(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.llmSkillsInstalled) return;
  ext.llmSkillsInstalled = true;

  const API = '/api/custom/llm-skills';
  const COMPILE_API = '/api/custom/llm-skills/compile';
  const state = {
    skills: [],
    loaded: false,
    loading: null,
    fetchPatchDone: false,
    callPatchDone: false,
    activeNodeStack: []
  };

  function getNodes(){
    try { return Array.isArray(nodes) ? nodes : []; } catch(_err){ return []; }
  }

  function getNode(nodeId){
    return getNodes().find(node => String(node?.id || '') === String(nodeId || '')) || null;
  }

  function scheduleSaveSafe(){
    try { if(typeof scheduleSave === 'function') scheduleSave(); } catch(_err){}
  }

  function renderSafe(){
    try { if(typeof render === 'function') render(); } catch(_err){}
  }

  function toast(message){
    try { ext.toast?.(message); } catch(_err){}
  }

  function normalizeIds(value){
    const list = Array.isArray(value) ? value : (value ? [value] : []);
    const seen = new Set();
    return list.map(item => String(item || '').trim()).filter(item => {
      if(!item || seen.has(item)) return false;
      seen.add(item);
      return true;
    });
  }

  function nodeSkillIds(node){
    if(!node || typeof node !== 'object') return [];
    if(Array.isArray(node.llmSkillIds)) return normalizeIds(node.llmSkillIds);
    if(node.llmSkillId) return normalizeIds([node.llmSkillId]);
    return [];
  }

  function setNodeSkillIds(node, ids){
    if(!node || typeof node !== 'object') return;
    node.llmSkillIds = normalizeIds(ids);
    delete node.llmSkillId;
    scheduleSaveSafe();
  }

  async function loadSkills(force){
    if(state.loading && !force) return state.loading;
    if(state.loaded && !force) return state.skills;
    state.loading = fetch(API, {cache:'no-store'})
      .then(async res => {
        if(!res.ok) throw new Error(await res.text());
        const data = await res.json();
        state.skills = Array.isArray(data?.skills) ? data.skills : [];
        state.loaded = true;
        return state.skills;
      })
      .catch(err => {
        state.loaded = true;
        console.warn('[canvas-ext] LLM skills load failed', err);
        return [];
      })
      .finally(() => { state.loading = null; });
    return state.loading;
  }

  function labelFor(node){
    return nodeSkillIds(node).length ? 'Skill enabled' : 'Skill';
  }

  function updateButtonState(button, node){
    if(!button) return;
    const count = nodeSkillIds(node).length;
    button.textContent = 'Skill';
    button.classList.toggle('active', count > 0);
    button.title = count > 0 ? `已启用 ${count} 个 LLM Skill` : '选择 LLM Skill';
  }

  function optionsHtml(node){
    const selected = new Set(nodeSkillIds(node));
    if(!state.skills.length){
      return '<option value="">No skills</option>';
    }
    return state.skills.map(skill => {
      const id = String(skill.id || '');
      const title = String(skill.title || id);
      return `<option value="${escapeHtml(id)}" ${selected.has(id) ? 'selected' : ''}>${escapeHtml(title)}</option>`;
    }).join('');
  }

  function escapeHtml(value){
    return String(value ?? '').replace(/[&<>"']/g, ch => ({
      '&':'&amp;',
      '<':'&lt;',
      '>':'&gt;',
      '"':'&quot;',
      "'":'&#39;'
    }[ch]));
  }

  function mountControls(root){
    const scope = root || document;
    scope.querySelectorAll?.('.node.llm-node[data-id], .llm-node[data-id]').forEach(nodeEl => {
      const nodeId = nodeEl.dataset.id || '';
      const node = getNode(nodeId);
      if(!node || node.type !== 'llm') return;
      const row = nodeEl.querySelector('.llm-row');
      if(!row || row.querySelector('[data-llm-skill-control]')) return;

      const wrap = document.createElement('div');
      wrap.className = 'canvas-ext-llm-skill-control';
      wrap.dataset.llmSkillControl = '1';
      wrap.innerHTML = `
        <button type="button" class="canvas-ext-llm-skill-btn" data-llm-skill-toggle title="${escapeHtml(labelFor(node))}">Skill</button>
        <div class="canvas-ext-llm-skill-panel" data-llm-skill-panel hidden>
          <div class="canvas-ext-llm-skill-panel-head">
            <span>LLM Skill</span>
            <button type="button" data-llm-skill-refresh title="刷新 Skill">Refresh</button>
          </div>
          <select data-llm-skill-select multiple size="5">${optionsHtml(node)}</select>
          <div class="canvas-ext-llm-skill-actions">
            <button type="button" data-llm-skill-clear>Clear</button>
            <button type="button" data-llm-skill-apply>Apply</button>
          </div>
        </div>
      `;

      row.appendChild(wrap);
      bindControl(wrap, node);
      updateButtonState(wrap.querySelector('[data-llm-skill-toggle]'), node);
    });
  }

  function bindControl(wrap, node){
    wrap.addEventListener('mousedown', event => event.stopPropagation(), true);
    wrap.addEventListener('click', event => event.stopPropagation());
    const button = wrap.querySelector('[data-llm-skill-toggle]');
    const panel = wrap.querySelector('[data-llm-skill-panel]');
    const select = wrap.querySelector('[data-llm-skill-select]');

    button.onclick = event => {
      event.stopPropagation();
      panel.hidden = !panel.hidden;
      if(!panel.hidden && !state.loaded){
        loadSkills(true).then(() => {
          select.innerHTML = optionsHtml(node);
          updateButtonState(button, node);
        });
      }
    };

    wrap.querySelector('[data-llm-skill-refresh]').onclick = event => {
      event.stopPropagation();
      loadSkills(true).then(() => {
        select.innerHTML = optionsHtml(node);
        updateButtonState(button, node);
        toast('LLM Skill list refreshed');
      });
    };

    wrap.querySelector('[data-llm-skill-clear]').onclick = event => {
      event.stopPropagation();
      Array.from(select.options).forEach(option => { option.selected = false; });
      setNodeSkillIds(node, []);
      updateButtonState(button, node);
      panel.hidden = true;
    };

    wrap.querySelector('[data-llm-skill-apply]').onclick = event => {
      event.stopPropagation();
      const ids = Array.from(select.selectedOptions).map(option => option.value);
      setNodeSkillIds(node, ids);
      updateButtonState(button, node);
      panel.hidden = true;
      toast(ids.length ? `LLM Skill enabled: ${ids.length}` : 'LLM Skill cleared');
    };
  }

  async function compileForNode(node){
    const ids = nodeSkillIds(node);
    if(!ids.length) return '';
    const key = ids.join('|');
    const cached = node.__canvasExtSkillCache;
    if(cached?.key === key && cached?.compiled) return cached.compiled;
    const res = await fetch(COMPILE_API, {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({skill_ids:ids})
    });
    if(!res.ok) throw new Error(await res.text() || 'LLM Skill compile failed');
    const data = await res.json();
    const compiled = String(data?.compiled || '').trim();
    node.__canvasExtSkillCache = {key, compiled, updatedAt:Date.now()};
    return compiled;
  }

  function guessCurrentLlmNode(body){
    try {
      const activeId = state.activeNodeStack.length ? state.activeNodeStack[state.activeNodeStack.length - 1] : '';
      const activeNode = activeId ? getNode(activeId) : null;
      if(activeNode?.type === 'llm') return activeNode;
      const provider = String(body?.provider || '');
      const model = String(body?.model || '');
      return getNodes().find(node => {
        if(!node || node.type !== 'llm' || !node.running) return false;
        if(provider && String(node.llmProvider || '') !== provider) return false;
        if(model && String(node.model || node.llmMsModel || '') !== model) return false;
        return true;
      }) || getNodes().find(node => node?.type === 'llm' && nodeSkillIds(node).length) || null;
    } catch(_err){
      return null;
    }
  }

  function installFetchPatch(){
    if(state.fetchPatchDone || !window.fetch) return;
    state.fetchPatchDone = true;
    const originalFetch = window.fetch.bind(window);
    window.fetch = async function(input, init){
      try {
        const url = typeof input === 'string' ? input : String(input?.url || '');
        const method = String(init?.method || (typeof input !== 'string' ? input?.method : '') || 'GET').toUpperCase();
        if(method === 'POST' && /\/api\/canvas-llm(\?|$)/.test(url) && init?.body){
          const body = JSON.parse(String(init.body || '{}'));
          const node = guessCurrentLlmNode(body);
          const skillText = node ? await compileForNode(node) : '';
          if(skillText){
            const originalSystem = String(body.system_prompt || '').trim();
            body.system_prompt = originalSystem
              ? `${skillText}\n\n---\n\nNode system prompt:\n${originalSystem}`
              : skillText;
            body.canvas_ext_skill_ids = nodeSkillIds(node);
            init = {...init, body:JSON.stringify(body)};
          }
        }
      } catch(err) {
        console.warn('[canvas-ext] LLM skill injection skipped', err);
      }
      return originalFetch(input, init);
    };
  }

  function installCallPatch(){
    if(state.callPatchDone) return;
    let original = null;
    try {
      original = window.callCanvasLLM || eval('callCanvasLLM');
    } catch(_err) {
      original = null;
    }
    if(typeof original !== 'function'){
      setTimeout(installCallPatch, 250);
      return;
    }
    if(original.__canvasExtLLMSkillWrapped){
      state.callPatchDone = true;
      return;
    }
    const wrapped = async function canvasExtSkillCallCanvasLLM(node){
      const nodeId = String(node?.id || '');
      if(nodeId) state.activeNodeStack.push(nodeId);
      try {
        return await original.apply(this, arguments);
      } finally {
        if(nodeId){
          const idx = state.activeNodeStack.lastIndexOf(nodeId);
          if(idx >= 0) state.activeNodeStack.splice(idx, 1);
        }
      }
    };
    wrapped.__canvasExtLLMSkillWrapped = true;
    try {
      if(window.callCanvasLLM === original) window.callCanvasLLM = wrapped;
      callCanvasLLM = wrapped;
      state.callPatchDone = true;
    } catch(err) {
      console.warn('[canvas-ext] LLM skill call patch failed', err);
      setTimeout(installCallPatch, 500);
    }
  }

  function boot(){
    installFetchPatch();
    installCallPatch();
    ext.installNodeObserver?.();
    loadSkills(false).then(() => {
      ext.scheduleDomWork?.('llm-skills:mount', () => mountControls(document));
    });
  }

  ext.mountLLMSkillControls = mountControls;

  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, {once:true});
  else boot();
  setTimeout(boot, 800);
  setTimeout(boot, 2000);

  if(typeof ext.installNodeObserver !== 'function'){
    const observer = new MutationObserver(records => {
      for(const record of records){
        if(record.addedNodes?.length){
          ext.scheduleDomWork?.('llm-skills:mount', () => mountControls(document));
          break;
        }
      }
    });
    if(document.body) observer.observe(document.body, {childList:true, subtree:true});
  }
})();
