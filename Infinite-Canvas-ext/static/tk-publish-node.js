(function () {
  const ext = window.CanvasExt = window.CanvasExt || {};
  if (ext.tkPublishNodeInstalled) return;
  ext.tkPublishNodeInstalled = true;
  const TYPE = 'tkPublish';
  const patched = new Set();
  const watches = new Map();
  const localBusy = new Set();
  const loginPolls = new Map();
  const loginGenerations = new Map();
  let accountCache = null, accountCacheUntil = 0, accountRequest = null;
  const ACCOUNT_CACHE_MS = 120000;
  const STAGES = {
    queued: '等待执行', session: '连接 BC 会话', checking: '检查账号与日历', uploading: '上传视频',
    cover: '上传封面', submitting: '提交排期', verifying: '回查 BC 日历', confirmed: '排期成功',
    failed: '任务失败', unknown: '结果待核对', interrupted: '任务中断',
  };
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  function getFn(name) { try { return window[name] || eval(name); } catch (_) { return null; } }
  function callFn(name, args = []) { const fn = getFn(name); return typeof fn === 'function' ? fn.apply(window, args) : undefined; }
  function replaceFn(name, fn) { try { eval(`${name} = fn`); } catch (_) {} try { window[name] = fn; } catch (_) {} }
  function globalValue(name, fallback = null) { try { return eval(name); } catch (_) { return window[name] ?? fallback; } }
  function allNodes() { return globalValue('nodes', []) || []; }
  function allConnections() { return globalValue('connections', []) || []; }
  function configFor(node) {
    if (!node.tkPublish || typeof node.tkPublish !== 'object') node.tkPublish = {};
    if (typeof node.tkPublish.isAigc !== 'boolean') node.tkPublish.isAigc = false;
    if (typeof node.tkPublish.brandContent !== 'boolean') node.tkPublish.brandContent = false;
    return node.tkPublish;
  }
  function save() { callFn('scheduleSave'); }
  function nodeElement(node) { return [...document.querySelectorAll('.tk-publish-node')].find(el => el.dataset.id === String(node.id)); }
  async function api(url, options = {}) {
    const response = await fetch(url, { cache: 'no-store', ...options });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.ok === false) throw new Error(body.error || body.detail || `请求失败（${response.status}）`);
    return body.data || {};
  }
  function mediaKind(url) {
    if (/\.(mp4|mov|m4v|webm|mkv)(?:[?#]|$)/i.test(url)) return 'video';
    if (/\.(jpg|jpeg|png|webp|gif|avif)(?:[?#]|$)/i.test(url)) return 'image';
    return '';
  }
  function gatherMedia(node) {
    const config = configFor(node), videos = [], covers = [];
    const push = (item, fallbackKind = '') => {
      const url = String(item?.originalLocalUrl || item?.url || item?.path || item || '').trim();
      if (!url || !/^(?:\/(?!\/)|https?:\/\/)/i.test(url)) return;
      const kind = String(item?.kind || item?.mediaKind || '').toLowerCase() || mediaKind(url) || fallbackKind;
      let name = item?.name || item?.filename;
      if (!name) { try { name = decodeURIComponent(url.split(/[\\/]/).pop().split('?')[0]); } catch (_) {} }
      const entry = { url, name: name || '素材' };
      if (kind === 'video') videos.push(entry); else if (kind === 'image') covers.push(entry);
    };
    for (const link of allConnections().filter(c => String(c.to) === String(node.id))) {
      const source = allNodes().find(n => String(n.id) === String(link.from));
      if (!source) continue;
      const refsFn = getFn('mediaRefsFromNode');
      let refs = [];
      try { if (typeof refsFn === 'function') refs = refsFn(source) || []; } catch (_) {}
      if (refs.length) {
        refs.forEach(ref => push(ref, ref.kind));
      } else if (source.type === 'image' && source.url) {
        push(source, source.mediaKind || mediaKind(source.url) || 'image');
      } else {
        const list = source.type === 'output' ? source.images || [] : source.generatedOutputs || [];
        list.forEach(item => push(item));
      }
    }
    if (config.localVideo?.url) videos.push(config.localVideo);
    if (config.localCover?.url) covers.push(config.localCover);
    const unique = list => list.filter((item, i) => list.findIndex(x => x.url === item.url) === i);
    return { videos: unique(videos), covers: unique(covers) };
  }
  function ensureInputPort(el, node) {
    el.querySelectorAll('.port.out').forEach(p => p.remove());
    if (!el.querySelector('.port.in')) { const port = document.createElement('div'); port.className = 'port in'; el.appendChild(port); }
    el.querySelector('.port.in').title = '连接视频或图片节点：视频用于发布，图片用作封面';
    el.querySelector('.port.in').onmousedown = e => { if (e.button === 0 && !e.shiftKey) callFn('startLink', [e, node.id, 'in']); };
  }
  function renderAccountList(node, data, state = 'fresh', error = '') {
    const el = nodeElement(node), select = el?.querySelector('[data-tk-account]');
    if (!select) return;
    const config = configFor(node), accounts = data.accounts || [];
    select.innerHTML = '<option value="">请选择 TK 账号</option>' + accounts.map(a => {
      const key = `${a.bc_id}:${a.bs_id}`;
      const legacyChosen = !config.accountKey && [a.id, a.bs_id].includes(config.accountId);
      const chosen = config.accountKey === key || legacyChosen;
      if (legacyChosen) config.accountKey = key;
      return `<option value="${esc(key)}" ${chosen ? 'selected' : ''}>@${esc(a.unique_id)}</option>`;
    }).join('');
    const stateEl = el.querySelector('[data-tk-account-state]');
    const label = accounts.length ? `已连接 BC · ${accounts.length} 个账号` : '当前 BC 没有可用账号';
    stateEl.dataset.state = state === 'refreshing' ? 'loading' : state === 'stale' || !accounts.length ? 'error' : 'connected';
    const dot = el.querySelector('[data-tk-session-dot]');
    if (dot) dot.dataset.state = stateEl.dataset.state;
    stateEl.textContent = state === 'refreshing'
      ? `${label} · 正在后台更新`
      : state === 'stale'
        ? `${label} · 刷新失败，暂用缓存${error ? `（${error}）` : ''}`
        : label;
    updateControls(node);
  }
  function loadAccounts(force = false, waitForFresh = false) {
    const fresh = accountCache && Date.now() < accountCacheUntil;
    if (!force && fresh) return Promise.resolve(accountCache);
    if (accountRequest) return waitForFresh ? accountRequest : Promise.resolve(accountCache || accountRequest);
    const stale = accountCache;
    const request = api('/api/tk/accounts' + (force ? '?refresh=true' : '')).then(data => {
      accountCache = data; accountCacheUntil = Date.now() + ACCOUNT_CACHE_MS;
      allNodes().filter(node => node.type === TYPE).forEach(node => renderAccountList(node, data));
      return data;
    }).catch(error => {
      if (!stale) throw error;
      allNodes().filter(node => node.type === TYPE).forEach(node => renderAccountList(node, stale, 'stale', error.message));
      if (waitForFresh) throw error;
      return stale;
    }).finally(() => { accountRequest = null; });
    accountRequest = request;
    if (stale && !waitForFresh) {
      allNodes().filter(node => node.type === TYPE).forEach(node => renderAccountList(node, stale, 'refreshing'));
      return Promise.resolve(stale);
    }
    return request;
  }
  function accountState(node, message, state = '') {
    const el = nodeElement(node), target = el?.querySelector('[data-tk-account-state]');
    if (target) { target.textContent = message; target.dataset.state = state; }
    const dot = el?.querySelector('[data-tk-session-dot]');
    if (dot) dot.dataset.state = state;
  }
  function stopLoginPoll(node) {
    const timer = loginPolls.get(node.id);
    if (timer?.timer) clearTimeout(timer.timer);
    else if (timer) clearTimeout(timer);
    loginPolls.delete(node.id);
    loginGenerations.set(node.id, (loginGenerations.get(node.id) || 0) + 1);
  }
  function nodeStillExists(node) {
    return allNodes().some(item => String(item.id) === String(node.id) && item.type === TYPE);
  }
  async function checkBcLogin(node, fromPoll = false) {
    const el = nodeElement(node), button = el?.querySelector('[data-tk-bc-check]');
    if (!el || button?.dataset.loading === 'true') return false;
    if (!fromPoll) stopLoginPoll(node);
    if (button) { button.dataset.loading = 'true'; button.disabled = true; }
    accountState(node, fromPoll ? '\u6b63\u5728\u7b49\u5f85 BC \u767b\u5f55\u5b8c\u6210\u2026' : '\u6b63\u5728\u68c0\u67e5 BC \u767b\u5f55\u72b6\u6001\u2026', 'loading');
    try {
      // Reuse the shared account request so login checks and manual refreshes
      // cannot race and overwrite the cache with an older response.
      await loadAccounts(true, true);
      stopLoginPoll(node);
      return true;
    } catch (error) {
      accountState(node, fromPoll ? '\u8fd8\u672a\u68c0\u6d4b\u5230\u767b\u5f55\uff0c\u8bf7\u5728 BC \u7a97\u53e3\u5b8c\u6210\u767b\u5f55\u540e\u91cd\u8bd5' : (error.message || '\u767b\u5f55\u72b6\u6001\u4e0d\u53ef\u7528'), 'error');
      return false;
    } finally {
      if (button?.isConnected) { button.disabled = false; button.dataset.loading = 'false'; }
    }
  }
  function pollBcLogin(node, attempts = 0) {
    stopLoginPoll(node);
    if (attempts >= 12) {
      accountState(node, '\u8bf7\u5728 BC \u7a97\u53e3\u5b8c\u6210\u767b\u5f55\uff0c\u7136\u540e\u70b9\u51fb\u201c\u68c0\u67e5\u767b\u5f55\u201d', 'error');
      return;
    }
    const generation = loginGenerations.get(node.id) || 0;
    const timer = setTimeout(async () => {
      if (loginGenerations.get(node.id) !== generation) return;
      if (!nodeStillExists(node)) {
        stopLoginPoll(node);
        return;
      }
      // CDP target inspection is cheap and distinguishes the login page from
      // an open BC page. Only the transition to an open BC page triggers the
      // expensive account refresh.
      let status;
      try { status = await api('/api/tk/bc/session/status'); } catch (_) { status = null; }
      if (loginGenerations.get(node.id) !== generation) return;
      if (status?.state === 'bc_page_open') {
        const connected = await checkBcLogin(node, true);
        if (loginGenerations.get(node.id) !== generation) return;
        if (connected) return;
      }
      if (loginGenerations.get(node.id) !== generation) return;
      pollBcLogin(node, attempts + 1);
    }, attempts ? 5000 : 3000);
    loginPolls.set(node.id, { timer });
  }
  async function openBcLogin(node) {
    const el = nodeElement(node), button = el?.querySelector('[data-tk-bc-open]');
    if (!el || button?.dataset.loading === 'true') return;
    stopLoginPoll(node);
    if (button) { button.dataset.loading = 'true'; button.disabled = true; }
    accountState(node, '\u6b63\u5728\u6253\u5f00 BC \u767b\u5f55\u7a97\u53e3\u2026', 'loading');
    try {
      await api('/api/tk/bc/open', { method: 'POST' });
      accountState(node, '\u5df2\u6253\u5f00 BC \u7a97\u53e3\uff0c\u8bf7\u5b8c\u6210\u767b\u5f55\uff0c\u7cfb\u7edf\u4f1a\u81ea\u52a8\u68c0\u67e5', 'loading');
      pollBcLogin(node);
    } catch (error) {
      accountState(node, error.message || '\u65e0\u6cd5\u6253\u5f00 BC \u767b\u5f55\u7a97\u53e3', 'error');
    } finally {
      if (button?.isConnected) { button.disabled = false; button.dataset.loading = 'false'; }
    }
  }
  function setMessage(node, message, state = '') {
    const el = nodeElement(node), box = el?.querySelector('[data-tk-message]'), panel = el?.querySelector('[data-tk-result]');
    if (box) { box.textContent = message || ''; box.dataset.state = state; }
    if (panel) panel.hidden = !message && !configFor(node).job;
  }
  function refreshMedia(node) {
    const el = nodeElement(node);
    if (!el) return;
    const config = configFor(node), { videos, covers } = gatherMedia(node);
    if (!videos.some(v => v.url === config.videoUrl)) config.videoUrl = videos.length === 1 ? videos[0].url : '';
    if (!covers.some(c => c.url === config.coverUrl)) {
      config.coverUrl = '';
      if (!config.coverTouched && covers.length === 1) config.coverUrl = covers[0].url;
    }
    const list = el.querySelector('[data-tk-video-list]');
    const dropdown = el.querySelector('[data-tk-video-dropdown]');
    const selected = videos.find(v => v.url === config.videoUrl);
    const triggerLabel = el.querySelector('[data-tk-video-label]');
    triggerLabel.textContent = selected?.name || (videos.length ? '选择视频素材' : '尚未连接视频');
    list.innerHTML = videos.length ? videos.map((v, i) => `
      <button type="button" class="tkpub-video-item ${v.url === config.videoUrl ? 'active' : ''}" data-tk-video-item="${esc(v.url)}" title="${esc(v.name)}">
        <video src="${esc(v.url)}#t=0.1" preload="none" muted playsinline></video>
        <span>${esc(v.name)}</span><small>${i + 1}</small>
      </button>`).join('') : '<div class="tkpub-empty">请连接视频节点，或选择本地视频</div>';
    list.querySelectorAll('[data-tk-video-item]').forEach(item => {
      item.disabled = !!config.jobId || localBusy.has(node.id);
      const previewOnHover = () => previewVideo(node, item.dataset.tkVideoItem, true);
      item.addEventListener('mouseenter', previewOnHover);
      item.addEventListener('focus', previewOnHover);
      item.addEventListener('click', () => {
        config.videoUrl = item.dataset.tkVideoItem; config.requestId = '';
        dropdown.hidden = true; el.classList.remove('tkpub-dropdown-open');
        save(); refreshMedia(node); updateControls(node);
      });
    });
    list.onmouseleave = () => previewVideo(node, config.videoUrl, false);
    list.onfocusout = e => { if (!list.contains(e.relatedTarget)) previewVideo(node, config.videoUrl, false); };
    const videoPreview = el.querySelector('[data-tk-video-preview]'), placeholder = el.querySelector('[data-tk-video-placeholder]');
    placeholder.hidden = !!selected;
    videoPreview.hidden = !selected;
    if (!selected) { videoPreview.pause(); videoPreview.removeAttribute('src'); videoPreview.dataset.url = ''; }
    else if (videoPreview.dataset.url !== selected.url) {
      videoPreview.pause(); videoPreview.src = selected.url; videoPreview.dataset.url = selected.url; videoPreview.load();
    }
    const select = el.querySelector('[data-tk-cover]');
    select.innerHTML = '<option value="">不使用自定义封面</option>' + covers.map(c => `<option value="${esc(c.url)}" ${c.url === config.coverUrl ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
    const preview = el.querySelector('[data-tk-cover-preview]');
    const url = config.coverUrl || '';
    preview.hidden = !url;
    if (url) { if (preview.getAttribute('src') !== url) preview.setAttribute('src', url); } else preview.removeAttribute('src');
    const state = el.querySelector('[data-tk-asset-state]');
    state.textContent = [videos.length && `${videos.length} 个视频`, covers.length && `${covers.length} 张图片可作封面`].filter(Boolean).join(' · ') || '连接视频与封面图片';
    state.dataset.has = videos.length ? 'video' : '';
    updateControls(node);
  }
  function previewVideo(node, url, autoplay) {
    const el = nodeElement(node), preview = el?.querySelector('[data-tk-video-preview]');
    if (!preview) return;
    const placeholder = el.querySelector('[data-tk-video-placeholder]');
    if (!url) {
      preview.pause(); preview.removeAttribute('src'); preview.dataset.url = ''; preview.hidden = true;
      if (placeholder) placeholder.hidden = false;
      return;
    }
    preview.hidden = false;
    if (placeholder) placeholder.hidden = true;
    if (preview.dataset.url !== url) { preview.pause(); preview.src = url; preview.dataset.url = url; preview.load(); }
    if (autoplay) { preview.muted = true; preview.play().catch(() => {}); }
    else { preview.pause(); try { preview.currentTime = 0; } catch (_) {} }
  }
  function updateControls(node) {
    const el = nodeElement(node);
    if (!el) return;
    const config = configFor(node), job = config.job;
    const busy = localBusy.has(node.id) || ['queued', 'running'].includes(job?.status);
    // A terminal job must remain inspectable and recoverable.  Previously any
    // persisted jobId (including failed/unknown jobs) disabled every setting,
    // leaving the node apparently dead until its JSON was edited manually.
    // Keep active jobs locked, while allowing a terminal job to be reset with
    // “新的排期” and letting the user correct its inputs first.
    // Treat a persisted jobId without a status as recoverable too. This can
    // happen when the browser was closed between the optimistic local write
    // and the first status poll; keeping it locked would strand the node.
    const editableTerminal = !job || !job.status || ['failed', 'unknown', 'interrupted'].includes(job.status);
    const locked = busy || (!!config.jobId && !editableTerminal);
    el.querySelectorAll('[data-tk-setting]').forEach(control => { control.disabled = locked; });
    el.querySelector('[data-tk-video-picker]').setAttribute('aria-expanded', String(!el.querySelector('[data-tk-video-dropdown]').hidden));
    el.querySelectorAll('[data-tk-video-item]').forEach(item => { item.disabled = locked; });
    const submit = el.querySelector('[data-tk-publish]');
    submit.disabled = locked || !!config.jobId || !config.videoUrl || !config.accountKey || !config.scheduledAt || typeof config.isAigc !== 'boolean';
    submit.textContent = busy ? '处理中…' : '提交排期';
    const verify = el.querySelector('[data-tk-verify]');
    verify.hidden = !config.jobId; verify.disabled = busy;
    el.querySelector('[data-tk-new]').hidden = !config.jobId || busy;
    if (job) {
      const stage = job.stage || job.status;
      const label = STAGES[stage] || (/^(?:cover-)?part-\d+$/.test(stage) ? `上传分片 ${stage.split('-').pop()}` : stage);
      const status = el.querySelector('[data-tk-job-state]');
      status.textContent = label; status.dataset.state = job.status;
      const date = job.schedule_time_iso ? new Date(job.schedule_time_iso).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '';
      el.querySelector('[data-tk-job-summary]').textContent = [job.account && `@${job.account}`, date && `${date} 北京时间`].filter(Boolean).join(' · ');
      setMessage(node, job.error || (job.status === 'confirmed' ? '已创建排期，等待平台到时发布。' : '任务在后台执行，可稍后回查。'), job.status);
    } else if (!el.querySelector('[data-tk-message]').textContent) el.querySelector('[data-tk-result]').hidden = true;
  }
  async function refreshAccounts(node, force = false) {
    const el = nodeElement(node), select = el?.querySelector('[data-tk-account]');
    if (!select) return;
    const refresh = el.querySelector('[data-tk-account-refresh]');
    const state = el.querySelector('[data-tk-account-state]');
    const setState = (message, kind = '') => {
      state.textContent = message;
      state.dataset.state = kind;
      const dot = el.querySelector('[data-tk-session-dot]');
      if (dot) dot.dataset.state = kind;
    };
    refresh.disabled = true;
    refresh.dataset.loading = 'true';
    refresh.setAttribute('aria-busy', 'true');
    refresh.textContent = '读取中…';
    select.innerHTML = '<option value="">正在读取账号…</option>';
    setState('正在连接 TK 调试浏览器并读取 BC 账号…', 'loading');
    const slowTimer = setTimeout(() => {
      if (state.isConnected && refresh.dataset.loading === 'true') {
        setState('BC 响应较慢，仍在等待。请确认 TK 调试浏览器中的 Business Suite 已登录并保持打开。', 'loading');
      }
    }, 8000);
    try {
      const data = await loadAccounts(force), config = configFor(node);
      const accounts = data.accounts || [];
      select.innerHTML = '<option value="">请选择 TK 账号</option>' + accounts.map(a => {
        const key = `${a.bc_id}:${a.bs_id}`;
        const legacyChosen = !config.accountKey && [a.id, a.bs_id].includes(config.accountId);
        const chosen = config.accountKey === key || legacyChosen;
        if (legacyChosen) config.accountKey = key;
        return `<option value="${esc(key)}" ${chosen ? 'selected' : ''}>@${esc(a.unique_id)}</option>`;
      }).join('');
      setState(accounts.length
        ? `已连接 BC · ${accounts.length} 个账号`
        : 'BC 已连接，但没有可用账号。请确认已登录并选择了目标企业，然后重试。', accounts.length ? 'connected' : 'error');
    } catch (error) {
      select.innerHTML = '<option value="">账号暂不可用</option>';
      const detail = error.message || '未知错误';
      if (/调试浏览器未连接|请在调试浏览器中打开并登录|会话或权限校验失败|登录状态|刷新已登录的 Business Suite/i.test(detail)) {
        setState(`BC 登录或会话不可用。请在 TK 调试浏览器打开 Business Suite 并登录，保持页面打开后再点刷新。${detail}`, 'error');
      } else {
        setState(`读取账号失败：${detail}。请检查网络和 TK 调试浏览器后重试。`, 'error');
      }
    } finally {
      clearTimeout(slowTimer);
      if (refresh.isConnected) {
        refresh.disabled = false;
        refresh.dataset.loading = 'false';
        refresh.removeAttribute('aria-busy');
        refresh.textContent = '刷新';
      }
    }
    updateControls(node);
  }
  async function uploadLocal(node, file, kind = 'video') {
    if (!file) return;
    const limit = kind === 'cover' ? 5 * 1024 * 1024 : 64 * 1024 * 1024;
    if (!file.size || file.size > limit) { setMessage(node, kind === 'cover' ? '封面需在 5 MiB 内' : '视频需在 64 MiB 内', 'failed'); return; }
    localBusy.add(node.id); updateControls(node); setMessage(node, `正在保存${kind === 'cover' ? '封面' : '视频'}…`);
    try {
      const form = new FormData(); form.append('file', file);
      const media = await api('/api/tk/media', { method: 'POST', body: form });
      const local = { url: media.url, name: media.name, kind: media.kind };
      const config = configFor(node);
      if (media.kind === 'cover') { config.localCover = local; config.coverUrl = media.url; config.coverTouched = true; }
      else { config.localVideo = local; config.videoUrl = media.url; }
      save(); refreshMedia(node); setMessage(node, media.kind === 'cover' ? '封面已就绪' : '视频已就绪');
    } catch (error) { setMessage(node, error.message, 'failed'); }
    finally { localBusy.delete(node.id); updateControls(node); }
  }
  function applyJob(node, job) { const config = configFor(node); config.job = job; config.jobId = job.id; save(); updateControls(node); }
  function watchJob(node) {
    if (watches.has(node.id)) return;
    const poll = async () => {
      const current = allNodes().find(n => String(n.id) === String(node.id));
      if (!current || !configFor(current).jobId) { watches.delete(node.id); return; }
      try {
        const data = await api(`/api/tk/publish-jobs/${encodeURIComponent(configFor(current).jobId)}`);
        applyJob(current, data.job);
        if (['confirmed', 'unknown', 'failed'].includes(data.job.status)) { watches.delete(node.id); return; }
      } catch (error) {
        const config = configFor(current);
        config.job = { ...(config.job || {}), status: 'unknown', stage: 'unknown', error: error.message };
        updateControls(current); watches.delete(node.id); return;
      }
      watches.set(node.id, setTimeout(poll, 2000));
    };
    watches.set(node.id, true); poll();
  }
  async function submit(node) {
    const config = configFor(node);
    if (localBusy.has(node.id) || config.jobId) return;
    const account = accountCache?.accounts?.find(a => `${a.bc_id}:${a.bs_id}` === config.accountKey);
    if (!account || !config.videoUrl || !config.scheduledAt || typeof config.isAigc !== 'boolean') { setMessage(node, '请完成视频、账号、排期时间及 AI 内容设置', 'failed'); return; }
    const date = new Date(config.scheduledAt + ':00+08:00');
    if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now() + 60000) { setMessage(node, '请选择至少一分钟之后的北京时间', 'failed'); return; }
    if (date.getTime() > Date.now() + 11 * 86400000) { setMessage(node, '当前 BC 仅支持未来 11 天内的排期，请重选时间', 'failed'); return; }
    const requestId = config.requestId || (crypto.randomUUID?.() || `tk_${Date.now()}_${Math.random().toString(36).slice(2)}`);
    config.requestId = requestId;
    const payload = { request_id: requestId, video_path: config.videoUrl, cover_path: config.coverUrl || '', account: account.unique_id,
      bs_id: account.bs_id, bc_id: account.bc_id, caption: config.caption || '', schedule_time_iso: date.toISOString(),
      is_aigc: config.isAigc, brand_content_toggle: config.brandContent === true };
    config.jobId = requestId; config.job = { id: requestId, status: 'queued', stage: 'queued', account: account.unique_id, schedule_time_iso: payload.schedule_time_iso };
    save(); localBusy.add(node.id); updateControls(node);
    try { const data = await api('/api/tk/publish-jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }); applyJob(node, data.job); watchJob(node); }
    catch (error) { config.job = { ...config.job, status: 'unknown', stage: 'unknown', error: error.message }; save(); updateControls(node); }
    finally { localBusy.delete(node.id); updateControls(node); }
  }
  async function verify(node) {
    const config = configFor(node);
    if (!config.jobId || localBusy.has(node.id)) return;
    localBusy.add(node.id); updateControls(node);
    try { const data = await api(`/api/tk/publish-jobs/${encodeURIComponent(config.jobId)}/verify`, { method: 'POST' }); applyJob(node, data.job); watchJob(node); }
    catch (error) { setMessage(node, error.message, 'unknown'); }
    finally { localBusy.delete(node.id); updateControls(node); }
  }
  function renderPublishNode(el, node) {
    if (!el) return el;
    const config = configFor(node);
    el.classList.add('tk-publish-node');
    if (!node.w || Number(node.w) < 700) { node.w = 760; el.style.width = '760px'; }
    if (!node.h || Number(node.h) < 580) { node.h = 580; el.style.height = '580px'; }
    el.querySelector('.node-title').textContent = 'TikTok BC 排期发布';
    const body = el.querySelector('.node-body');
    body.innerHTML = `<div class="tkpub-layout">
      <div class="tkpub-media">
        <div class="tkpub-preview-frame">
          <video class="tkpub-video-preview" data-tk-video-preview controls muted playsinline preload="metadata" hidden></video>
          <div class="tkpub-preview-placeholder" data-tk-video-placeholder><span class="tkpub-play-mark">▶</span><span>竖版视频预览</span><small>连接画布视频节点，或选择本地视频</small></div>
        </div>
        <div class="tkpub-video-picker-wrap">
          <button type="button" class="setting-input tkpub-video-picker" data-tk-video-picker data-tk-setting aria-expanded="false"><span data-tk-video-label>选择视频素材</span><span class="tkpub-chevron">⌄</span></button>
          <div class="tkpub-video-dropdown" data-tk-video-dropdown hidden><div class="tkpub-video-list" data-tk-video-list></div></div>
        </div>
        <div class="tkpub-media-actions">
          <button type="button" class="tkpub-btn" data-tk-choose data-tk-setting>选择本地视频</button>
          <input data-tk-file type="file" accept="video/*,.mp4,.mov,.m4v,.webm,.mkv" hidden>
        </div>
        <div class="tkpub-hint" data-tk-asset-state>连接视频节点或选择本地视频</div>
      </div>
      <div class="tkpub-settings">
        <label class="tkpub-field"><div class="setting-title">封面图片</div><select class="setting-input" data-tk-cover data-tk-setting></select></label>
        <img class="tkpub-cover-preview" data-tk-cover-preview hidden alt="封面预览">
        <button type="button" class="tkpub-btn" data-tk-cover-choose data-tk-setting>选择本地封面</button>
        <input data-tk-cover-file type="file" accept=".jpg,.png" hidden>
        <label class="tkpub-field"><div class="setting-title">TK 账号</div><div class="tkpub-account-row"><span class="tkpub-session-dot" data-tk-session-dot data-state="loading" title="BC 登录状态" aria-label="BC 登录状态"></span><select class="setting-input" data-tk-account data-tk-setting></select><button type="button" class="tkpub-btn tkpub-account-refresh" data-tk-account-refresh title="重新读取 BC 账号列表">刷新</button></div></label>
        <div class="tkpub-session-actions"><div class="tkpub-hint" data-tk-account-state aria-live="polite">连接 BC…</div><button type="button" class="tkpub-btn" data-tk-bc-open title="打开专用 BC 登录浏览器">登录 BC</button><button type="button" class="tkpub-btn" data-tk-bc-check title="检查 BC 登录状态">检查登录</button></div>
        <label class="tkpub-field"><div class="setting-title">视频文案</div><textarea class="setting-input" data-tk-caption data-tk-setting rows="2" maxlength="2200" placeholder="可留空">${esc(config.caption || '')}</textarea></label>
        <label class="tkpub-field"><div class="setting-title">排期时间 · 北京时间</div><input class="setting-input" data-tk-schedule data-tk-setting type="datetime-local" value="${esc(config.scheduledAt || '')}"></label>
        <div class="tkpub-setting-row">
          <button type="button" class="setting-check ${config.isAigc === true ? 'active' : ''}" data-tk-ai data-tk-setting aria-pressed="${config.isAigc === true}"><span class="check-dot"></span>包含 AI 生成内容</button>
          <button type="button" class="setting-check ${config.brandContent ? 'active' : ''}" data-tk-brand data-tk-setting aria-pressed="${config.brandContent === true}"><span class="check-dot"></span>商业推广内容</button>
        </div>
        <div class="tkpub-result" data-tk-result hidden><strong data-tk-job-state data-state="idle"></strong><span data-tk-job-summary></span><span data-tk-message data-state=""></span></div>
        <div class="tkpub-footer"><button type="button" class="tkpub-btn" data-tk-new hidden>新的排期</button><button type="button" class="tkpub-btn" data-tk-verify hidden>回查结果</button><button type="button" class="tkpub-btn primary" data-tk-publish disabled>提交排期</button></div>
      </div>
    </div>`;
    const change = () => { config.requestId = ''; save(); updateControls(node); };
    body.querySelector('[data-tk-cover]').addEventListener('change', e => { config.coverUrl = e.target.value; config.coverTouched = true; change(); refreshMedia(node); });
    body.querySelector('[data-tk-account]').addEventListener('change', e => { config.accountKey = e.target.value; change(); });
    body.querySelector('[data-tk-caption]').addEventListener('input', e => { config.caption = e.target.value; change(); });
    body.querySelector('[data-tk-schedule]').addEventListener('change', e => { config.scheduledAt = e.target.value; change(); });
    body.querySelector('[data-tk-schedule]').min = new Date(Date.now() + 8 * 3600000 + 60000).toISOString().slice(0, 16);
    body.querySelector('[data-tk-schedule]').max = new Date(Date.now() + 8 * 3600000 + 11 * 86400000).toISOString().slice(0, 16);
    body.querySelector('[data-tk-ai]').addEventListener('click', () => { config.isAigc = !config.isAigc; change(); refreshChecks(node); });
    body.querySelector('[data-tk-brand]').addEventListener('click', () => { config.brandContent = !config.brandContent; change(); refreshChecks(node); });
    body.querySelector('[data-tk-account-refresh]').addEventListener('click', () => refreshAccounts(node, true));
    body.querySelector('[data-tk-bc-open]').addEventListener('click', () => openBcLogin(node));
    body.querySelector('[data-tk-bc-check]').addEventListener('click', () => checkBcLogin(node));
    body.querySelector('[data-tk-choose]').addEventListener('click', () => body.querySelector('[data-tk-file]').click());
    body.querySelector('[data-tk-file]').addEventListener('change', e => uploadLocal(node, e.target.files?.[0]));
    body.querySelector('[data-tk-cover-choose]').addEventListener('click', () => body.querySelector('[data-tk-cover-file]').click());
    body.querySelector('[data-tk-cover-file]').addEventListener('change', e => uploadLocal(node, e.target.files?.[0], 'cover'));
    const picker = body.querySelector('[data-tk-video-picker]'), dropdown = body.querySelector('[data-tk-video-dropdown]');
    picker.addEventListener('click', () => {
      if (picker.disabled) return;
      dropdown.hidden = !dropdown.hidden;
      el.classList.toggle('tkpub-dropdown-open', !dropdown.hidden);
      picker.setAttribute('aria-expanded', String(!dropdown.hidden));
      if (dropdown.hidden) previewVideo(node, config.videoUrl, false);
    });
    body.addEventListener('pointerdown', e => {
      if (!e.target.closest('.tkpub-video-picker-wrap')) {
        dropdown.hidden = true; el.classList.remove('tkpub-dropdown-open');
        picker.setAttribute('aria-expanded', 'false'); previewVideo(node, config.videoUrl, false);
      }
    });
    picker.addEventListener('keydown', e => {
      if (e.key === 'Escape') { dropdown.hidden = true; el.classList.remove('tkpub-dropdown-open'); previewVideo(node, config.videoUrl, false); }
      if (e.key === 'ArrowDown') { dropdown.hidden = false; el.classList.add('tkpub-dropdown-open'); dropdown.querySelector('[data-tk-video-item]')?.focus(); }
    });
    body.querySelector('[data-tk-publish]').addEventListener('click', () => submit(node));
    body.querySelector('[data-tk-verify]').addEventListener('click', () => verify(node));
    body.querySelector('[data-tk-new]').addEventListener('click', () => { config.jobId = ''; config.requestId = ''; config.job = null; setMessage(node, ''); save(); callFn('render'); });
    body.addEventListener('mousedown', e => e.stopPropagation());
    body.addEventListener('click', e => e.stopPropagation());
    body.addEventListener('keydown', e => e.stopPropagation());
    body.addEventListener('wheel', e => e.stopPropagation(), { passive: true });
    ensureInputPort(el, node);
    queueMicrotask(() => { if (!el.isConnected) return; refreshMedia(node); refreshAccounts(node); updateControls(node); if (config.jobId && !['confirmed', 'unknown', 'failed'].includes(config.job?.status)) watchJob(node); });
    return el;
  }
  function refreshChecks(node) {
    const el = nodeElement(node), config = configFor(node);
    const [ai, brand] = [el?.querySelector('[data-tk-ai]'), el?.querySelector('[data-tk-brand]')];
    ai?.closest('.setting-check')?.classList.toggle('active', !!config.isAigc);
    brand?.closest('.setting-check')?.classList.toggle('active', !!config.brandContent);
    ai?.setAttribute('aria-pressed', String(!!config.isAigc));
    brand?.setAttribute('aria-pressed', String(!!config.brandContent));
  }
  function addPublishNode(point) {
    const p = point || callFn('defaultPoint', [160, -250]) || { x: 0, y: 0 };
    return callFn('addNode', [{ id: `tkpub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`, type: TYPE,
      x: Number(p.x) || 0, y: Number(p.y) || 0, w: 760, h: 580, title: 'TikTok BC 排期发布', tkPublish: {} }]);
  }
  function installPatch(name, wrapper) {
    if (patched.has(name) || !getFn(name)) return;
    const original = getFn(name); patched.add(name); replaceFn(name, wrapper(original));
  }
  const sourceTypes = new Set(['video', 'rh', 'ltxDirector', 'generator', 'msgen', 'comfy', 'output', 'image', 'group']);
  function installNodePatches() {
    installPatch('menuAdd', original => function (type) { if (type === TYPE) { callFn('closeCreateMenu'); return addPublishNode(globalValue('menuPoint')); } return original.apply(this, arguments); });
    installPatch('createNodeByType', original => function (type, point) { return type === TYPE ? addPublishNode(point) : original.apply(this, arguments); });
    installPatch('defaultNodeSize', original => function (type) { return type === TYPE ? { w: 760, h: 580 } : original.apply(this, arguments); });
    installPatch('canConnect', original => function (fromId, toId) {
      const from = allNodes().find(n => String(n.id) === String(fromId)), to = allNodes().find(n => String(n.id) === String(toId));
      if (to?.type === TYPE && from && sourceTypes.has(from.type) && fromId !== toId) return true;
      return original.apply(this, arguments);
    });
    installPatch('linkCreateOptions', original => function (state) {
      const options = [...(original.apply(this, arguments) || [])];
      const source = allNodes().find(n => String(n.id) === String(state?.originId));
      if (state?.originKind === 'out' && sourceTypes.has(source?.type) && !options.some(o => o.type === TYPE)) options.push({ type: TYPE, label: 'TikTok BC 排期发布', icon: 'send' });
      return options;
    });
    installPatch('openGeneratorNodeMenu', original => function (nodeId, clientX, clientY) {
      const result = original.apply(this, arguments), source = allNodes().find(n => String(n.id) === String(nodeId));
      const menu = document.getElementById('nodeOutputMenu');
      if (!['video', 'rh', 'ltxDirector'].includes(source?.type) || !menu || menu.querySelector('[data-tk-publish-link]')) return result;
      const button = document.createElement('button'); button.className = 'menu-btn'; button.dataset.tkPublishLink = '1';
      button.innerHTML = '<i data-lucide="send" class="w-4 h-4"></i><span>TikTok BC 排期发布</span>';
      button.onclick = e => { e.preventDefault(); e.stopPropagation(); const point = callFn('screenToWorld', [clientX, clientY]); try { eval(`linkCreateState = ${JSON.stringify({ originId: String(nodeId), originKind: 'out', point: point || { x: 0, y: 0 } })}`); callFn('createLinkedNode', [TYPE]); } catch (_) {} };
      menu.appendChild(button); ext.scheduleIconRefresh?.(menu); return result;
    });
    installPatch('renderNode', original => function (node) { const el = original.apply(this, arguments); return node?.type === TYPE ? renderPublishNode(el, node) : el; });
  }
  function mountCreateMenuButton() {
    const menu = document.getElementById('createMenu');
    if (!menu || menu.querySelector('[data-tk-publish-create]')) return;
    const button = document.createElement('button'); button.className = 'menu-btn'; button.type = 'button'; button.dataset.tkPublishCreate = '1';
    button.innerHTML = '<i data-lucide="send" class="w-4 h-4"></i><span>TikTok BC 排期发布</span>';
    button.onclick = e => { e.preventDefault(); e.stopPropagation(); installNodePatches(); callFn('closeCreateMenu'); addPublishNode(globalValue('menuPoint')); };
    menu.appendChild(button); ext.scheduleIconRefresh?.(menu);
  }
  ext.addTkPublishNode = addPublishNode;
  ext.mountTkPublishNode = () => { installNodePatches(); mountCreateMenuButton(); };
  ext.mountTkPublishNode();
  let attempts = 0;
  const retry = setInterval(() => { ext.mountTkPublishNode(); if (++attempts >= 30 || (patched.size >= 6 && document.querySelector('[data-tk-publish-create]'))) clearInterval(retry); }, 400);
}());
