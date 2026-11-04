(function () {
  const ext = window.CanvasExt = window.CanvasExt || {};
  if (ext.tkZiniaoControlInstalled) return;
  ext.tkZiniaoControlInstalled = true;
  const TYPE = 'tkZiniaoControl', PUBLISHER_TYPES = new Set(['tkZiniaoManualPublish']), patched = new Set(), busy = new Set();
  const initializedNodes = new Set();
  const previewByController = new Map();
  const calendarSyncInFlight = new Set();
  const calendarSyncPromises = new Map();
  const calendarSyncRetryTimers = new Map();
  const calendarHistoryDeletingIds = new Set();
  const calendarHistoryDeletedIds = new Set();
  const resizeObservers = new WeakMap();
  let activeController = null, autoStartTimer = null, watchdogTimer = null, elapsedTimer = null;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  function getFn(name) { try { return window[name] || eval(name); } catch (_) { return null; } }
  function callFn(name, args = []) { const fn = getFn(name); return typeof fn === 'function' ? fn.apply(window, args) : undefined; }
  function replaceFn(name, fn) { try { eval(`${name} = fn`); } catch (_) {} try { window[name] = fn; } catch (_) {} }
  function value(name, fallback = null) { try { return eval(name); } catch (_) { return window[name] ?? fallback; } }
  function allNodes() { return value('nodes', []) || []; }
  function links() { return value('connections', []) || []; }
  function publisherConfig(node) { return node?.type === 'tkZiniaoManualPublish' ? node.tkZiniaoManualPublish : null; }
  function config(node) {
    if (!node.tkZiniaoControl || typeof node.tkZiniaoControl !== 'object') node.tkZiniaoControl = {};
    if (!Array.isArray(node.tkZiniaoControl.queue)) node.tkZiniaoControl.queue = [];
    if (typeof node.tkZiniaoControl.debug_mode !== 'boolean') node.tkZiniaoControl.debug_mode = true;
    if (typeof node.tkZiniaoControl.run_enabled !== 'boolean') node.tkZiniaoControl.run_enabled = false;
    return node.tkZiniaoControl;
  }
  function save() { callFn('scheduleSave'); }
  function element(node) { return [...document.querySelectorAll('.tk-ziniao-control-node')].find(el => el.dataset.id === String(node.id)); }
  function taskFrom(source) {
    try { return source?.type==='tkZiniaoManualPublish' ? ext.getTkZiniaoManualPublishTask?.(source.id) || null : null; }
    catch (_) { return null; }
  }
  function classifyPublisherReadiness(source, current, expectedTaskKey) {
    if (!source) return 'missing_source';
    if (!current || typeof current !== 'object') return 'pending';
    return taskKey(current) === expectedTaskKey ? 'ready' : 'changed';
  }
  function taskLabel(task) { return [task.shop_name || '店铺未确认', task.country_code || '国家未确认'].join(' · '); }
  function sellerMode(task) { return task?.seller_mode === 'self_operated' ? 'self_operated' : 'managed'; }
  function sellerModeLabel(task) { return sellerMode(task) === 'self_operated' ? '自运营' : '全托管'; }
  function mountCliSettings(body) {
    const settings=body.querySelector('.zc-settings');
    if(!settings||settings.querySelector('[data-zc-api-open]'))return;
    const openButton=document.createElement('button');
    openButton.type='button';openButton.className='znp-button';openButton.dataset.zcApiOpen='true';openButton.textContent='设置紫鸟 API';
    settings.append(openButton);
    const modal=document.createElement('div');
    modal.className='zc-api-modal';modal.hidden=true;modal.setAttribute('role','dialog');modal.setAttribute('aria-modal','true');modal.setAttribute('aria-label','紫鸟 CLI API 设置');
    modal.innerHTML='<div class="zc-api-backdrop" data-zc-api-close></div><section class="zc-api-dialog"><header><strong>紫鸟 CLI API 设置</strong><button type="button" class="znp-button" data-zc-api-close aria-label="关闭">×</button></header><p>输入紫鸟 CLI 的 API Key，用于读取店铺环境列表。密钥不会保存到画布或任务配置。</p><label for="zc-api-key">API Key</label><input id="zc-api-key" data-zc-api-key type="password" autocomplete="new-password" spellcheck="false" maxlength="4096" placeholder="粘贴新的紫鸟 API Key"><small data-zc-api-message aria-live="polite"></small><footer><button type="button" class="znp-button" data-zc-api-close>取消</button><button type="button" class="znp-button primary" data-zc-api-submit>保存并校验</button></footer></section>';
    body.append(modal);
    const input=modal.querySelector('[data-zc-api-key]'),message=modal.querySelector('[data-zc-api-message]'),submit=modal.querySelector('[data-zc-api-submit]');
    const close=()=>{if(submit.disabled)return;input.value='';modal.hidden=true;message.textContent='';message.dataset.state='';};
    const refresh=async()=>{
      message.textContent='正在检查当前配置…';message.dataset.state='';
      try{
        const status=await api('/cli-config',{timeoutMs:30000});
        message.textContent=status.configured?`当前配置：${status.profile||'默认配置'}（密钥不显示）`:'尚未配置紫鸟 API Key';
      }catch(error){message.textContent=error?.message||'读取紫鸟 CLI 配置失败';message.dataset.state='error';}
    };
    openButton.addEventListener('click',()=>{modal.hidden=false;input.value='';refresh();setTimeout(()=>input.focus(),0);});
    modal.addEventListener('click',event=>{
      if(event.target.closest('[data-zc-api-close]')){event.preventDefault();close();}
      if(event.target===modal.querySelector('.zc-api-backdrop'))close();
      if(event.target.closest('[data-zc-api-submit]')){
        event.preventDefault();
        let apiKey=String(input.value||'').trim();
        if(!apiKey){message.textContent='请输入 API Key';message.dataset.state='error';input.focus();return;}
        input.value='';submit.disabled=true;message.textContent='正在安全更新并校验配置…';message.dataset.state='';
        post('/cli-config',{api_key:apiKey},{timeoutMs:120000}).then(result=>{
          message.textContent=result.message||'紫鸟 CLI 配置已更新';message.dataset.state=result.verified===false?'error':'success';
        }).catch(error=>{
          message.textContent=error?.message||'保存紫鸟 API Key 失败';message.dataset.state='error';
        }).finally(()=>{apiKey='';submit.disabled=false;input.value='';});
      }
    });
    modal.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();close();}});
  }
  function setMessage(node, text, state = '') {
    const target = element(node)?.querySelector('[data-zc-message]');
    if (target) { target.textContent = text; target.dataset.state = state; }
  }
  const TASK_KEY_FIELDS = ['source_node_id','store_id','store_name','shop_name','country_code','account_id','seller_mode','video_url','cover_url','caption','hashtags','product_id','is_aigc','brand_content','context_fingerprint','scheduled_at'];
  function taskKey(task) { return JSON.stringify(TASK_KEY_FIELDS.map(key => key==='seller_mode' ? sellerMode(task) : String(task?.[key] ?? ''))); }
  function queueTaskKey(item) {
    if (item?.video_duplicate_confirmed && item?.id) return `accepted-duplicate:${String(item.id)}`;
    const base = item?.task_key || (item?.task && typeof item.task === 'object' ? taskKey(item.task) : '');
    if (base) return JSON.stringify([String(base),String(item?.task?.video_sha256||'')]);
    return item?.id ? `id:${String(item.id)}` : '';
  }
  function queueStatusRank(status) {
    return ({ active: 10, blocked: 9, queued: 8, debug_ready: 7, prepared_no_product: 7, done: 6, stopped: 1 })[status] || 0;
  }
  function deleteCalendarHistoryForPrunedItem(taskId) {
    const id = String(taskId || '').trim();
    if (!id || calendarHistoryDeletedIds.has(id) || calendarHistoryDeletingIds.has(id)) return Promise.resolve(false);
    calendarHistoryDeletingIds.add(id);
    const timer = calendarSyncRetryTimers.get(id);
    if (timer) clearTimeout(timer);
    calendarSyncRetryTimers.delete(id);
    return api(`/publish-calendar/${encodeURIComponent(id)}`, { method: 'DELETE', timeoutMs: 30000 })
      .then(result => {
        if (result?.deleted !== true) throw new Error('本机服务未确认排期记录已删除');
        calendarHistoryDeletedIds.add(id);
        return true;
      })
      .catch(() => false)
      .finally(() => {
        calendarHistoryDeletingIds.delete(id);
        if (calendarHistoryDeletedIds.has(id) && !calendarSyncInFlight.has(id)) calendarHistoryDeletedIds.delete(id);
      });
  }
  function normalizeQueue(data) {
    if (!Array.isArray(data?.queue) || data.queue.length === 0) return false;
    const seen = new Map(), normalized = [], pruned = [];
    let changed = false;
    data.queue.forEach(item => {
      if (item?.task && typeof item.task === 'object') {
        if (!item.task_key) { item.task_key = taskKey(item.task); changed = true; }
      }
      const key = queueTaskKey(item);
      if (!key || !seen.has(key)) {
        if (key) seen.set(key, normalized.length);
        normalized.push(item);
        return;
      }
      changed = true;
      const index = seen.get(key), previous = normalized[index];
      if (queueStatusRank(item?.status) > queueStatusRank(previous?.status)) {
        pruned.push(previous);
        normalized[index] = item;
      } else {
        pruned.push(item);
      }
    });
    if (changed) {
      data.queue = normalized;
      pruned.forEach(item => deleteCalendarHistoryForPrunedItem(item?.id));
    }
    return changed;
  }
  function compactTaskText(value, fallback = '') {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    return text || fallback;
  }
  function taskCaption(task) { return compactTaskText(task?.caption, '未填写文案'); }
  function taskHashtags(task) { return compactTaskText(task?.hashtags, '未设置话题'); }
  function validHashtagText(value) {
    return /^(?:#[^\s#]+)(?:\s+#[^\s#]+)*$/.test(String(value || '').trim());
  }
  function taskScheduleText(task, now = Date.now()) {
    return scheduleLabel(task?.scheduled_at, now) || '计划时间：立即执行';
  }
  function scheduleTimestamp(value) {
    const raw = String(value ?? '').trim();
    if (!raw) return null;
    const timestamp = Date.parse(raw);
    return Number.isFinite(timestamp) ? timestamp : NaN;
  }
  function scheduleState(value, now = Date.now()) {
    const timestamp = scheduleTimestamp(value);
    if (timestamp === null) return 'none';
    if (!Number.isFinite(timestamp)) return 'invalid';
    if (timestamp > now) return 'waiting';
    if (timestamp < now) return 'overdue';
    return 'due';
  }
  function scheduleLabel(value, now = Date.now()) {
    const state = scheduleState(value, now);
    if (state === 'none') return '';
    if (state === 'invalid') return '计划时间无效';
    const timestamp = scheduleTimestamp(value);
    let text = '';
    try {
      text = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).format(new Date(timestamp));
    } catch (_) {
      text = new Date(timestamp).toISOString();
    }
    return `计划 ${text} · ${state === 'waiting' ? '等待' : state === 'overdue' ? '已超期' : '到点'}`;
  }
  function statusLabel(status) { return ({ queued: '等待', active: '当前任务', done: '已发布', debug_ready:'调试核验通过（未发布）', prepared_no_product:'准备完成（无商品）', blocked: '待处理', stopped: '已停止' })[status] || status || '等待'; }
  function stageLabel(stage) {
    return ({ context: '检查紫鸟环境', upload: '上传视频', account: '选择营销账号', product: '添加商品', 'product inspection': '检查商品列表', form: '填写发布内容', audit: '发布前核验', debug_cleanup: '关闭调试窗口', submit: '最终发布' })[stage] || stage || '准备任务';
  }
  function formatElapsed(value) {
    const totalSeconds = Math.max(0, Math.floor((Number.isFinite(Number(value)) ? Number(value) : 0) / 1000));
    const hours = Math.floor(totalSeconds / 3600), minutes = Math.floor((totalSeconds % 3600) / 60), seconds = totalSeconds % 60;
    return hours ? `${hours}小时${String(minutes).padStart(2, '0')}分` : minutes ? `${minutes}分${String(seconds).padStart(2, '0')}秒` : `${seconds}秒`;
  }
  function updateElapsedLabels(node) {
    const root = element(node), data = config(node);
    if (!root) return;
    const now = Date.now();
    const byId = new Map(data.queue.map(item => [String(item.id), item]));
    root.querySelectorAll('[data-zc-elapsed-for]').forEach(label => {
      const item = byId.get(label.dataset.zcElapsedFor);
      if (!item || !Number(item.started_at) || (item.status !== 'active' && !Number(item.finished_at))) { if (label.textContent) label.textContent = ''; return; }
      const startedAt = Number(item.started_at), active = item.status === 'active';
      const endedAt = Number(item.finished_at) || now;
      if (active) {
        const phaseStartedAt = Number(item.stage_started_at) || startedAt;
        const text = `${stageLabel(item.current_stage || 'context')} ${formatElapsed(now - phaseStartedAt)} · 总耗时 ${formatElapsed(now - startedAt)}`;
        if (label.textContent !== text) label.textContent = text;
      } else {
        const text = `本次耗时 ${formatElapsed(endedAt - startedAt)}`;
        if (label.textContent !== text) label.textContent = text;
      }
    });
  }
  function startElapsedTicker() {
    if (elapsedTimer !== null) return;
    elapsedTimer = setInterval(() => {
      for (const node of allNodes()) {
        if (node?.type !== TYPE || !config(node).queue.some(item => item.status === 'active')) continue;
        updateElapsedLabels(node);
      }
    }, 1000);
  }
  function clone(value) { return JSON.parse(JSON.stringify(value)); }
  function previewMediaUrl(value) {
    const raw = String(value ?? '').trim();
    if (!raw || /^javascript:/i.test(raw)) return '';
    if (/^(?:https?:|blob:)/i.test(raw) || (raw.startsWith('/') && !raw.startsWith('//'))) return raw;
    return '';
  }
  function closeTaskPreview(node) {
    const modal = element(node)?.querySelector('[data-zc-preview-modal]');
    if (modal) { modal.querySelector('video')?.pause(); modal.hidden = true; }
    previewByController.delete(String(node.id));
  }
  function showTaskPreview(node, itemId) {
    const data = config(node), item = data.queue.find(row => String(row.id) === String(itemId));
    const modal = element(node)?.querySelector('[data-zc-preview-modal]');
    if (!item || !modal) return;
    const task = item.task || {}, videoUrl = previewMediaUrl(task.video_url), coverUrl = previewMediaUrl(task.cover_url);
    const body = modal.querySelector('[data-zc-preview-body]');
    if (!body) return;
    body.querySelector('video')?.pause();
    const schedule = taskScheduleText(task);
    body.innerHTML = `<div class="zc-preview-grid">
      <div class="zc-preview-media-column">
        <div class="zc-preview-media zc-preview-video">
          ${videoUrl
            ? `<video src="${esc(videoUrl)}" controls preload="metadata" playsinline></video>`
            : '<div class="zc-preview-media-empty">当前任务没有可预览的视频</div>'}
        </div>
        <div class="zc-preview-cover">
          <span>封面预览</span>
          ${coverUrl
            ? `<img src="${esc(coverUrl)}" alt="任务封面预览">`
            : '<div class="zc-preview-media-empty">当前任务未设置封面</div>'}
        </div>
      </div>
      <div class="zc-preview-info">
        <div class="zc-preview-meta">
          <div><span>发布时间</span><strong>${esc(schedule)}</strong></div>
          <div><span>店铺 / 国家</span><strong>${esc(taskLabel(task))}</strong></div>
          <div><span>营销账号</span><strong>${esc(task.account_id || '未选择')}</strong></div>
          <div><span>商品</span><strong>${esc(task.product_id ? task.product_id : '未设置，执行时跳过')}</strong></div>
        </div>
        <div class="zc-preview-content">
          <div class="zc-preview-copy"><span>发布正文</span><p>${esc(taskCaption(task))}</p></div>
          <div class="zc-preview-copy"><span>话题标签</span><p>${esc(taskHashtags(task))}</p></div>
        </div>
      </div>
    </div>`;
    modal.querySelector('[data-zc-preview-title]').textContent = `任务预览 · #${data.queue.indexOf(item) + 1}`;
    modal.hidden = false;
    previewByController.set(String(node.id), String(item.id));
  }
  function syncCalendarHistory(item, controllerId) {
    const task = item?.task;
    if (!item?.id || !task?.shop_name || !task?.country_code || !task?.account_id) return Promise.resolve(false);
    const taskId = String(item.id), status = String(item.status || 'queued');
    if (calendarHistoryDeletedIds.has(taskId) || calendarHistoryDeletingIds.has(taskId)) return Promise.resolve(false);
    const createdAt = Number(item.created_at) > 0 ? Number(item.created_at) : Date.now();
    const knownStatusAt = Math.max(createdAt,Number(item.started_at)||0,Number(item.finished_at)||0);
    if (!item.calendar_history_status) {
      item.calendar_history_status = status;
      item.calendar_history_status_updated_at = knownStatusAt;
    } else if (item.calendar_history_status !== status) {
      item.calendar_history_status = status;
      item.calendar_history_status_updated_at = Math.max(Date.now(), Number(item.calendar_history_status_updated_at || createdAt) + 1);
    }
    const updatedAt = Number(item.calendar_history_status_updated_at) || createdAt;
    const version = `${status}:${updatedAt}`;
    if (item.calendar_history_synced_version === version) return Promise.resolve(true);
    if (calendarSyncInFlight.has(taskId)) return calendarSyncPromises.get(taskId) || Promise.resolve(false);
    const promise = post('/publish-calendar', {
      task_id: taskId,
      source_node_id: String(item.source_node_id || task.source_node_id || ''),
      task,
      status,
      created_at_ms: createdAt,
      status_updated_at: updatedAt,
      finished_at_ms: Number(item.finished_at) || 0,
    }, { timeoutMs: 10000 }).then(result => {
      if (result?.recorded !== true) throw new Error('发布日历未确认任务已保存');
      if (item.calendar_history_status === status && Number(item.calendar_history_status_updated_at) === updatedAt) {
        const timer = calendarSyncRetryTimers.get(taskId);
        if (timer) clearTimeout(timer);
        calendarSyncRetryTimers.delete(taskId);
        item.calendar_history_synced_version = version;
        item.calendar_history_retry_count = 0;
        save();
        return true;
      }
      return false;
    }).catch(() => {
      if (calendarHistoryDeletedIds.has(taskId) || calendarHistoryDeletingIds.has(taskId)) return;
      if (item.calendar_history_status !== status || Number(item.calendar_history_status_updated_at) !== updatedAt) return;
      item.calendar_history_retry_count = Number(item.calendar_history_retry_count || 0) + 1;
      save();
      if (!calendarSyncRetryTimers.has(taskId)) {
        const delay = Math.min(60000, 5000 * (2 ** Math.min(item.calendar_history_retry_count - 1, 4)));
        calendarSyncRetryTimers.set(taskId, setTimeout(() => {
          calendarSyncRetryTimers.delete(taskId);
          const controller = allNodes().find(row => String(row.id) === String(controllerId));
          if (controller?.type === TYPE) syncCalendarHistory(item, controllerId);
        }, delay));
      }
    }).finally(() => {
      calendarSyncInFlight.delete(taskId);
      calendarSyncPromises.delete(taskId);
      if (calendarHistoryDeletedIds.has(taskId) || calendarHistoryDeletingIds.has(taskId)) {
        if (calendarHistoryDeletedIds.has(taskId) && !calendarHistoryDeletingIds.has(taskId)) calendarHistoryDeletedIds.delete(taskId);
        return;
      }
      if (item.calendar_history_status !== status || Number(item.calendar_history_status_updated_at) !== updatedAt) {
        return syncCalendarHistory(item, controllerId);
      }
    });
    calendarSyncInFlight.add(taskId);
    calendarSyncPromises.set(taskId,promise);
    return promise;
  }
  async function removeQueueItem(node, taskId) {
    const data = config(node);
    const item = data.queue.find(row => String(row.id) === String(taskId));
    if (!item || item.status === 'active' || busy.has(node.id)) return false;
    const id = String(item.id);
    calendarHistoryDeletingIds.add(id);
    busy.add(node.id);
    taskCards(node);
    try {
      const result = await api(`/publish-calendar/${encodeURIComponent(id)}`, { method: 'DELETE', timeoutMs: 30000 });
      if (result?.deleted !== true) throw new Error('本机服务未确认排期记录已删除');
      calendarHistoryDeletedIds.add(id);
      const timer = calendarSyncRetryTimers.get(id);
      if (timer) clearTimeout(timer);
      calendarSyncRetryTimers.delete(id);
      const index = data.queue.findIndex(row => String(row.id) === id);
      if (index >= 0) data.queue.splice(index, 1);
      save();
      setMessage(node, '任务及其排期记录已删除。', 'success');
      return true;
    } catch (error) {
      setMessage(node, `排期记录删除失败，任务仍保留在队列：${error?.message || '本地服务请求失败'}`, 'error');
      return false;
    } finally {
      calendarHistoryDeletingIds.delete(id);
      busy.delete(node.id);
      if (calendarHistoryDeletedIds.has(id)) {
        if (!calendarSyncInFlight.has(id)) calendarHistoryDeletedIds.delete(id);
      } else syncCalendarHistory(item, node.id);
      taskCards(node);
    }
  }
  function taskCards(node) {
    const data = config(node);
    if (normalizeQueue(data)) save();
    data.queue.forEach(item => syncCalendarHistory(item, node.id));
    const el = element(node); if (!el) return;
    const now = Date.now();
    if (activeController === null && data.queue.some(item => item.status === 'active')) activeController = node.id;
    const queue = el.querySelector('[data-zc-queue]');
    if (!queue) return;
    const queueRenderSignature = JSON.stringify({
      rows: data.queue.map(item => [item.id, item.status, item.current_stage, item.message, item.retry_count, item.retry_circuit_open, item.manual_start_requested,
        item.task_retry_count, item.stage_retry_counts, item.retry_active_stage, item.retry_exhausted,
        item.started_at, item.stage_started_at, item.finished_at, item.task?.scheduled_at, scheduleState(item.task?.scheduled_at, now)]),
      busy: busy.has(node.id), activeController: String(activeController ?? ''), runEnabled: data.run_enabled,
      debug: data.debug_mode,
    });
    if (queue.dataset.zcRenderSignature !== queueRenderSignature) {
      const renderItem = (item, index) => {
      const task = item.task || {};
      const timing = scheduleState(item.task?.scheduled_at, now);
      const stage = String(item.current_stage || (item.status === 'active' ? 'context' : '')).trim();
      const shownStatus = item.status === 'active' && stage ? `执行中：${stageLabel(stage)}`
        : item.status === 'blocked' && item.retry_exhausted === true ? '重试耗尽，已放弃'
        : item.status === 'queued' && timing === 'waiting' ? '等待计划时间'
        : item.status === 'queued' && timing === 'overdue' ? '已超期，立即执行' : statusLabel(item.status);
      const timingText = scheduleLabel(task.scheduled_at, now) || '计划时间：立即执行';
      const message = item.status === 'active' && item.message === `正在执行：${stageLabel(stage)}` ? '' : item.message;
      const activeStage = String(item.retry_active_stage || item.retry_circuit_stage || item.current_stage || '').trim();
      const stageRetries = activeStage ? stageRetryCount(item, activeStage) : 0;
      const retryProgress = [
        stageRetries ? `${stageLabel(activeStage)}子任务重试 ${stageRetries}/${RETRY_POLICY.maxStageRetries}` : '',
        Number(item.task_retry_count || 0) ? `总控恢复 ${Number(item.task_retry_count || 0)}/${RETRY_POLICY.maxTaskRetries}` : '',
      ].filter(Boolean).join(' · ');
      const details = [timingText, retryProgress, message].filter(Boolean).join(' · ');
      const canResume = item.status === 'blocked' && item.retry_circuit_open === true
        && !['stage_retry_limit','task_retry_limit','readback_limit'].includes(item.retry_circuit_reason)
        && !item.submit_attempted && item.retry_exhausted !== true;
      const resumeButton = canResume ? `<button type="button" class="znp-button" data-zc-resume="${esc(item.id)}" title="从安全检查点恢复任务">恢复</button>` : '';
      const isActive = item.status === 'active';
      const canStart = !item.retry_exhausted && (['queued','stopped'].includes(item.status)
        || (item.status === 'blocked' && item.retry_circuit_open !== true && !item.submit_attempted)
        || (data.debug_mode === false && ['debug_ready','prepared_no_product'].includes(item.status)));
      const taskActionLabel = isActive ? '■' : item.manual_start_requested ? '×' : '▶';
      const taskActionTitle = isActive ? '停止此任务' : item.manual_start_requested ? '取消单独启动' : '单独启动此任务';
      const taskActionDisabled = !isActive && !item.manual_start_requested && (!canStart || activeController !== null);
      const taskAction = `<button type="button" class="znp-button zc-task-run-button" data-zc-toggle-task="${esc(item.id)}" title="${taskActionTitle}" aria-label="${taskActionTitle}" ${taskActionDisabled ? 'disabled' : ''}>${taskActionLabel}</button>`;
      const storeText = task.shop_name || '店铺未确认';
      const accountText = task.account_id || '账号未选';
      const countryText = task.country_code || '国家未确认';
       return `<div class="zc-task" data-zc-task-id="${esc(item.id)}"><span class="zc-index">${index + 1}</span><div class="zc-task-main"><strong title="${esc(storeText)}">店铺：${esc(storeText)} · ${sellerModeLabel(task)}</strong><small title="${esc(`${accountText} · ${countryText}`)}">账号：${esc(accountText)} · 国家：${esc(countryText)}</small><em data-state="${esc(item.status)}">${esc(shownStatus)}${details ? ` · ${esc(details)}` : ''}</em><small class="zc-task-elapsed" data-zc-elapsed-for="${esc(item.id)}"></small></div><div class="zc-task-actions">${resumeButton}<button type="button" class="znp-button zc-preview-button" data-zc-preview="${esc(item.id)}" title="预览任务">预览</button>${taskAction}<button type="button" class="znp-button" data-zc-up="${esc(item.id)}" title="上移" ${index === 0 || busy.has(node.id) ? 'disabled' : ''}>↑</button><button type="button" class="znp-button" data-zc-down="${esc(item.id)}" title="下移" ${index === data.queue.length - 1 || busy.has(node.id) ? 'disabled' : ''}>↓</button><button type="button" class="znp-button" data-zc-remove="${esc(item.id)}" title="从队列和发布日历删除" aria-label="删除队列任务和排期记录" ${item.status === 'active' || busy.has(node.id) ? 'disabled' : ''}>×</button></div></div>`;
      };
      const pending = data.queue.map((item,index)=>({item,index})).filter(row=>row.item.status!=='done');
      const published = data.queue.map((item,index)=>({item,index})).filter(row=>row.item.status==='done');
      const renderGroup = (title, rows) => rows.length
        ? `<section class="zc-queue-group"><header><strong>${title}</strong><small>${rows.length} 个</small></header>${rows.map(row=>renderItem(row.item,row.index)).join('')}</section>`
        : '';
      queue.innerHTML = data.queue.length
        ? `${renderGroup('未发布',pending)}${renderGroup('已发布',published)}`
        : '<div class="zc-empty">队列为空</div>';
      queue.dataset.zcRenderSignature = queueRenderSignature;
    }
    el.querySelector('[data-zc-count]').textContent = `${data.queue.length} 个`;
    const queueSize=el.querySelector('[data-zc-queue-size]');if(queueSize)queueSize.textContent=String(data.queue.length);
    const summary=el.querySelector('[data-zc-summary]');
    if(summary)summary.textContent=data.run_enabled===true?'总控运行中 · 按计划时间自动处理':'总控已停止 · 队列任务等待启动';
    const active = data.queue.find(item => item.status === 'active');
    el.querySelector('[data-zc-start]').disabled = data.run_enabled === true;
    el.querySelector('[data-zc-stop]').disabled = data.run_enabled !== true && !active && !hasManualStart(data);
    const previewId = previewByController.get(String(node.id));
    if (previewId && !data.queue.some(item => String(item.id) === previewId)) closeTaskPreview(node);
    updateElapsedLabels(node);
  }
  async function api(path, options = {}) {
    const { timeoutMs = 180000, ...fetchOptions } = options;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    let response, body;
    try {
      response = await fetch(`/api/tk/ziniao${path}`, { cache: 'no-store', ...fetchOptions, signal: controller.signal });
      body = await response.json().catch(() => ({}));
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error(`请求超时 (${path})`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok || body.ok === false) throw new Error(body.error || body.detail || `请求失败 (${response.status})`);
    return body.data ?? body;
  }
  const post = (path, payload, options = {}) => api(path, { ...options, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  function confirmDuplicateVideo(existingCount = 1) {
    if (!document?.body) return Promise.resolve(false);
    if (!document.getElementById('zc-video-duplicate-confirm-style')) {
      const style = document.createElement('style');
      style.id = 'zc-video-duplicate-confirm-style';
      style.textContent = '.zc-duplicate-confirm{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;padding:20px;background:rgba(15,23,42,.48)}.zc-duplicate-confirm[hidden]{display:none}.zc-duplicate-confirm__dialog{width:min(440px,100%);padding:20px;border:1px solid #dbe2ea;border-radius:12px;background:#fff;color:#172033;box-shadow:0 22px 70px rgba(15,23,42,.3);font:14px/1.55 system-ui,sans-serif}.zc-duplicate-confirm__dialog h2{margin:0 0 8px;font-size:16px}.zc-duplicate-confirm__dialog p{margin:0 0 20px;color:#526074}.zc-duplicate-confirm__actions{display:flex;justify-content:flex-end;gap:8px}.zc-duplicate-confirm__actions button{min-height:34px;padding:0 14px;border:1px solid #ccd5e1;border-radius:7px;background:#fff;color:#243044;font:inherit;cursor:pointer}.zc-duplicate-confirm__actions [data-confirm-duplicate]{border-color:#2563eb;background:#2563eb;color:white}.zc-duplicate-confirm__actions button:focus-visible{outline:3px solid rgba(37,99,235,.35);outline-offset:2px}';
      document.head?.append(style);
    }
    return new Promise(resolve => {
      const modal = document.createElement('div');
      modal.className = 'zc-duplicate-confirm';
      modal.setAttribute('role', 'presentation');
      const dialog = document.createElement('section');
      dialog.className = 'zc-duplicate-confirm__dialog';
      dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-labelledby', 'zc-duplicate-confirm-title');
      const title = document.createElement('h2'); title.id = 'zc-duplicate-confirm-title'; title.textContent = '发现重复视频';
      const copy = document.createElement('p');
      const count = Math.max(1, Number(existingCount) || 1);
      copy.textContent = `检测到该视频已存在于任务历史中（${count} 条）。内容可以重复，视频重复。仍要提交吗？`;
      const actions = document.createElement('div'); actions.className = 'zc-duplicate-confirm__actions';
      const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = '取消';
      const submit = document.createElement('button'); submit.type = 'button'; submit.dataset.confirmDuplicate = 'true'; submit.textContent = '仍然提交';
      actions.append(cancel, submit); dialog.append(title, copy, actions); modal.append(dialog); document.body.append(modal);
      const finish = accepted => { modal.remove(); document.removeEventListener('keydown', onKeyDown, true); resolve(accepted); };
      const onKeyDown = event => { if (event.key === 'Escape') { event.preventDefault(); finish(false); } };
      cancel.addEventListener('click', () => finish(false));
      submit.addEventListener('click', () => finish(true));
      modal.addEventListener('click', event => { if (event.target === modal) finish(false); });
      document.addEventListener('keydown', onKeyDown, true);
      cancel.focus();
    });
  }
  ext.confirmTkZiniaoVideoDuplicate = confirmDuplicateVideo;
  const releaseTaskLease = item => {
    if (!item?.execution_token || !item?.id) return Promise.resolve();
    return post('/lease/release', { task_id: String(item.id), execution_token: String(item.execution_token) }, { timeoutMs: 10000 }).catch(() => {});
  };
  const acquireTaskLease = item => post('/lease/acquire', {
    task_id: String(item?.id || ''), execution_token: String(item?.execution_token || ''),
  }, { timeoutMs: 15000 });
  // A slow local machine can spend several minutes rendering Seller Center
  // drawers and decoding an uploaded video.  The old 30-second fetch timeout
  // turned a still-running stage into a blocked task.  Keep the timeout
  // bounded, but give each stage enough time and retry only errors that do not
  // carry a confirmed business failure.
  const STAGE_TIMEOUTS = Object.freeze({
    '/upload': 720000,
    '/select-account': 360000,
    '/prepare-form': 900000,
    '/inspect-products': 360000,
    '/select-product': 540000,
    '/audit': 300000,
  });
  // A transient CDP failure may be recovered, but it must not occupy the
  // controller forever.  The retry counter is persisted on the queue item so
  // a page reload cannot reset the circuit accidentally.
  const RETRY_POLICY = Object.freeze({
    maxTaskRetries: 5,
    maxStageRetries: 5,
    maxTaskExecutionMs: 45 * 60 * 1000,
    maxReadbackPolls: 180,
  });
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  function taskDeadlineReached(item, now = Date.now()) {
    const started = Number(item?.started_at || 0);
    return Number.isFinite(started) && started > 0 && now - started >= RETRY_POLICY.maxTaskExecutionMs;
  }
  function tripRetryCircuit(node, item, reason = 'retry_limit', stage = '') {
    if (!item) return new Error('retry circuit open');
    item.status = 'blocked';
    item.retry_circuit_open = true;
    item.retry_circuit_reason = reason;
    item.retry_circuit_stage = stage || item.current_stage || '';
    item.retry_circuit_at = Date.now();
    item.resume_pending = false;
    item.retry_active_stage = '';
    item.message = reason === 'deadline'
      ? '\u4efb\u52a1\u5df2\u8d85\u8fc7\u6700\u957f\u6267\u884c\u65f6\u95f4\uff0c\u81ea\u52a8\u6062\u590d\u5df2\u6682\u505c\uff1b\u68c0\u67e5\u540e\u53ef\u624b\u52a8\u6062\u590d'
      : reason === 'stage_retry_limit'
        ? `${stageLabel(stage || item.current_stage || 'task')}\u5b50\u4efb\u52a1\u5df2\u8fde\u7eed\u91cd\u8bd5 ${RETRY_POLICY.maxStageRetries} \u6b21\u4ecd\u672a\u901a\u8fc7\uff1b\u4efb\u52a1\u5df2\u6682\u505c\uff0c\u68c0\u67e5\u73af\u5883\u540e\u53ef\u624b\u52a8\u6062\u590d`
        : reason === 'task_retry_limit'
          ? `\u603b\u63a7\u4efb\u52a1\u8fde\u7eed\u6062\u590d ${RETRY_POLICY.maxTaskRetries} \u6b21\u4ecd\u672a\u6210\u529f\uff1b\u5df2\u6807\u8bb0\u4e3a\u653e\u5f03\uff0c\u8bf7\u68c0\u67e5\u5931\u8d25\u9636\u6bb5`
          : reason === 'readback_limit'
            ? `${stageLabel(stage || item.current_stage || 'task')}\u9636\u6bb5\u7684\u72b6\u6001\u957f\u65f6\u95f4\u672a\u80fd\u786e\u8ba4\uff1b\u5df2\u505c\u6b62\u81ea\u52a8\u8f6e\u8be2\uff0c\u8bf7\u4eba\u5de5\u6838\u67e5`
            : '\u81ea\u52a8\u91cd\u8bd5\u5df2\u6682\u505c\uff1b\u68c0\u67e5\u73af\u5883\u540e\u53ef\u624b\u52a8\u6062\u590d';
    taskCards(node); save(); setMessage(node, item.message, 'error');
    return new Error(`retry circuit open: ${reason}`);
  }
  function taskRetryCount(item) {
    return Math.max(0, Number(item?.task_retry_count || 0) || 0);
  }
  function resetRetryBudget(item) {
    if (!item) return;
    item.retry_count = 0;
    item.task_retry_count = 0;
    item.stage_retry_counts = {};
    item.stage_readback_counts = {};
    item.retry_active_stage = '';
    item.retry_exhausted = false;
  }
  function stageRetryCount(item, stage) {
    return Math.max(0, Number(item?.stage_retry_counts?.[stage] || 0) || 0);
  }
  function consumeRetryBudget(item, stage) {
    item.stage_retry_counts ||= {};
    const stageRetries = stageRetryCount(item, stage) + 1;
    item.stage_retry_counts[stage] = stageRetries;
    item.retry_count = Number(item.retry_count || 0) + 1;
    item.retry_active_stage = stage;
    return { stage: stageRetries, task: taskRetryCount(item) };
  }
  function countReadbackPoll(item, stage) {
    item.stage_readback_counts ||= {};
    const count = Math.max(0, Number(item.stage_readback_counts[stage] || 0) || 0) + 1;
    item.stage_readback_counts[stage] = count;
    return count;
  }
  function retryCircuitError(node, item, stage = '') {
    if (taskDeadlineReached(item)) return tripRetryCircuit(node, item, 'deadline', stage);
    if (stageRetryCount(item, stage) >= RETRY_POLICY.maxStageRetries) return tripRetryCircuit(node, item, 'stage_retry_limit', stage);
    return null;
  }
  function beginTaskRetry(node, item, stage = '') {
    if (taskDeadlineReached(item)) return tripRetryCircuit(node, item, 'deadline', stage);
    const currentCount = taskRetryCount(item);
    if (currentCount >= RETRY_POLICY.maxTaskRetries) {
      item.retry_exhausted = true;
      return tripRetryCircuit(node, item, 'task_retry_limit', stage);
    }
    item.task_retry_count = currentCount + 1;
    item.retry_count = Number(item.retry_count || 0) + 1;
    item.stage_retry_counts ||= {};
    item.stage_readback_counts ||= {};
    if (stage) {
      item.stage_retry_counts[stage] = 0;
      item.stage_readback_counts[stage] = 0;
    }
    item.retry_circuit_open = false;
    item.retry_circuit_reason = '';
    item.retry_circuit_stage = '';
    item.retry_active_stage = stage || '';
    item.resume_pending = !!item.current_stage;
    item.status = 'active';
    const waitMs = Math.min(120000, 5000 * (2 ** Math.min(currentCount, 5)));
    item.message = `总控任务恢复 ${item.task_retry_count}/${RETRY_POLICY.maxTaskRetries}；从${stage ? `${stageLabel(stage)}步骤` : '安全检查点'}继续（${Math.ceil(waitMs / 1000)} 秒后）`;
    taskCards(node); save();
    return { waitMs };
  }
  function resumeFromSafeCheckpoint(source, item) {
    const stage = String(item?.current_stage || '').trim();
    if (stage) {
      if (source) invalidateForResume(source, stage);
      item.current_stage = stage;
      item.resume_pending = true;
    } else {
      resetTaskForRestart(source, item);
    }
    resetRetryBudget(item);
    item.status = 'queued';
    item.started_at = 0;
    item.stage_started_at = 0;
    item.finished_at = 0;
    item.stop_requested = false;
    item.retry_circuit_open = false;
    item.retry_circuit_reason = '';
    item.retry_circuit_stage = '';
    item.manual_start_requested = false;
  }
  function retryReadbackCircuitError(node, item, stage = '') {
    if (taskDeadlineReached(item)) return tripRetryCircuit(node, item, 'deadline', stage);
    const polls = countReadbackPoll(item, stage);
    if (polls >= RETRY_POLICY.maxReadbackPolls) return tripRetryCircuit(node, item, 'readback_limit', stage);
    return null;
  }
  function resumeBlockedTask(node, itemId) {
    const data = config(node);
    if (busy.has(node.id)) return false;
    const item = data.queue.find(row => String(row.id) === String(itemId));
    if (!item || item.status !== 'blocked' || item.retry_circuit_open !== true || item.submit_attempted || item.retry_exhausted === true) return false;
    const source = allNodes().find(row => String(row.id) === String(item.source_node_id));
    resumeFromSafeCheckpoint(source, item);
    item.resume_requested = true;
    item.message = '\u5df2\u624b\u52a8\u6062\u590d\uff0c\u7b49\u5f85\u91cd\u65b0\u6267\u884c';
    if (data.run_enabled !== true) item.manual_start_requested = true;
    save(); taskCards(node);
    if (canSchedule(data)) scheduleAutoStart('manual-resume', 150);
    return true;
  }
  function isRetryableStageError(error) {
    const message = String(error?.message || error || '');
    if (/debug_cleanup_(?:close_button_not_found|window_not_closed|close_failed)/i.test(message)
      || /\u8c03\u8bd5\u6e05\u7406\u672a\u786e\u8ba4\u5173\u95ed\u5f53\u524d\u4e0a\u4f20\u7a97\u53e3/.test(message)) return true;
    const switchFailure = /switch_(?:not_verified|trigger_unavailable|option_changed|context_not_ready_after_refresh)/i.test(message)
      || (/(?:switch_options|switch_menu)/i.test(message) && /(?:timeout|超时)/i.test(message));
    if (switchFailure || /发布页刷新后/i.test(message)) return true;
    return /(?:timeout|timed\s*out|request\s+timeout|failed\s+to\s+fetch|network|econn(?:reset|refused)|5\d\d|429|unconfirmed|not\s+confirmed|empty_unconfirmed|product.*(?:unknown|unconfirmed|still loading)|cdp.*(?:timeout|closed|unavailable|still unavailable|connection failed)|seller center.*(?:not responding|unresponsive|timeout|page not ready)|target.*(?:closed|detached|not found)|browser.*(?:restarted|disconnected|recovery)|cover.*(?:temporarily unavailable|not ready|selection unverified)|cover_(?:upload|apply|preview|editor_close)_unverified|unable to safely select the cover upload tab|页面脚本执行失败|紫鸟浏览器操作失败|连接 Seller Center CDP.*失败|页面(?:重载|已刷新)|浏览器连接已断开|超时|未响应|未能确认.*(?:封面|上传|完成|结果)|封面.*未能确认|视频描述或话题标签未能在 Seller Center 中分栏验证写入|商品列表状态未能确认|商品选择器未能完成只读检查|商品选择器未能安全关闭|商品入口被遮挡|商品搜索框不可操作)/i.test(message);
  }
  function recoveredStage(path, payload, audit) {
    if (!audit?.read_only || !audit?.checks) return null;
    if (path === '/audit') return audit;
    const checks = audit.checks;
    if (path === '/upload' && checks.video === true) return { video: { state: 'complete' }, recovered_from_readback: true };
    const requestedAccount = String(payload.account_id || payload.account || '');
    if (path === '/select-account' && checks.account === true && String(audit.current_account || '') === requestedAccount) {
      return { account: { verified_id: requestedAccount }, recovered_from_readback: true };
    }
    if (path === '/prepare-form' && ['drawer','account','video','description','hashtags','cover','ai_disclosure','brand_disclosure'].every(key => checks[key] === true)) {
      const evidence=audit.cover||{};
      return { prepared: true, recovered_from_readback: true, cover: {
        ...evidence, applied:evidence.applied===true||evidence.verified===true,
        form_fingerprint:evidence.form_fingerprint||audit.form?.cover_fingerprint||'',
        requested_fingerprint:evidence.requested_fingerprint||evidence.actual_asset_fingerprint||payload.expected_cover_asset_fingerprint||'',
        source:evidence.source||'verified_by_audit',
      } };
    }
    const requestedProduct = String(payload.product_id || '');
    if (path === '/select-product' && requestedProduct && checks.product_selection === true
      && audit.product?.verified === true && String(audit.product.requested_id || '') === requestedProduct) {
      return { product: { verified: true, product_id: requestedProduct }, recovered_from_readback: true };
    }
    return null;
  }
  function uploadReadbackAction(video) {
    if (!video || typeof video !== 'object') return 'wait';
    if (video.state === 'complete') return 'complete';
    if (video.failed === true || video.state === 'failed') return 'failed';
    if (video.busy === true || video.has_filename === true || video.preview_present === true) return 'wait';
    if (video.state === 'not_open' || video.drawer_open === false) return 'retry';
    const files = Array.isArray(video.file_names) ? video.file_names : [];
    const names = Array.isArray(video.video_names) ? video.video_names : [];
    if (video.drawer_open === true && files.length === 0 && names.length === 0 && video.busy === false
      && video.failed === false && video.preview_present === false) return 'retry';
    return 'wait';
  }
  async function stagePost(node, item, stage, path, payload, verify) {
    if (item?.retry_circuit_open === true) throw new Error('retry circuit open');
    item.stage_retry_counts ||= {};
    item.stage_readback_counts ||= {};
    item.retry_active_stage = stage;
    let attempt = 0;
    while (true) {
      try {
        if (item.resume_pending && item.current_stage === stage) {
          const readPath = path === '/upload' ? '/upload-status' : '/audit';
          const readback = await post(readPath, payload, { timeoutMs: STAGE_TIMEOUTS['/audit'] });
          const uploadAction = path === '/upload' ? uploadReadbackAction(readback.video) : '';
          const recovered = path === '/upload'
            ? (uploadAction === 'complete' ? { video:{state:'complete'}, recovered_from_readback:true } : null)
            : path === '/audit' ? (readback.read_only === true ? readback : null) : recoveredStage(path, payload, readback);
          if (recovered && (!verify || verify(recovered))) {
            item.resume_pending = false;
            if (item.stop_requested) throw new Error('操作员已停止当前任务');
            return recovered;
          }
          if (path === '/upload' && uploadAction === 'failed') throw new Error('Seller Center video upload failed');
          if (path === '/upload' && uploadAction === 'wait') {
            attempt += 1;
            const circuit = retryReadbackCircuitError(node, item, stage);
            if (circuit) throw circuit;
            item.message = `恢复上传中或状态尚未确认；只读等待，不重复注入（状态轮询 ${item.stage_readback_counts[stage]}/${RETRY_POLICY.maxReadbackPolls}）`;
            taskCards(node); save();
            for(let waited=0;waited<10000&&!item.stop_requested;waited+=500)await sleep(500);
            if(item.stop_requested)throw new Error('操作员已停止当前任务');
            continue;
          }
          item.resume_pending = false;
        } else if (path === '/upload' && attempt > 0) {
          const readback = await post('/upload-status', payload, { timeoutMs: STAGE_TIMEOUTS['/audit'] });
          const uploadAction = uploadReadbackAction(readback.video);
          if (uploadAction === 'complete') {
            if(item.stop_requested)throw new Error('操作员已停止当前任务');
            return { video:{state:'complete'}, recovered_from_readback:true };
          }
          if (uploadAction === 'failed') throw new Error('Seller Center video upload failed');
          if (uploadAction === 'wait') {
            attempt += 1;
            const circuit = retryReadbackCircuitError(node, item, stage);
            if (circuit) throw circuit;
            item.message = `上传仍在处理或状态尚未确认；继续只读等待，不重复注入（状态轮询 ${item.stage_readback_counts[stage]}/${RETRY_POLICY.maxReadbackPolls}）`;
            taskCards(node); save();
            for(let waited=0;waited<10000&&!item.stop_requested;waited+=500)await sleep(500);
            if(item.stop_requested)throw new Error('操作员已停止当前任务');
            continue;
          }
        }
        item.current_stage = stage; item.stage_started_at = Date.now(); save();
        const result = await post(path, payload, { timeoutMs: STAGE_TIMEOUTS[path] || 300000 });
        if (item.stop_requested) throw new Error('操作员已停止当前任务');
        item.last_completed_stage = stage; save();
        return result;
      } catch (error) {
        if (!isRetryableStageError(error)) throw error;
        if (path === '/prepare-form' && /(?:video.*(?:mismatch|unconfirmed)|\u89c6\u9891.*(?:\u4e0d\u5339\u914d|\u4e0d\u786e\u8ba4)|\u4e0a\u4f20\u72b6\u6001.*\u672a\u786e\u8ba4)/i.test(String(error?.message || error))) {
          const source = allNodes().find(row => String(row.id) === String(item.source_node_id));
          if (source && publisherConfig(source)?.workflow?.upload?.ok === true) {
            markStage(source, 'upload', false, { reason: 'prepare_form_requires_upload_revalidation' });
            throw error;
          }
        }
        if (path !== '/audit') {
          try {
            const readPath = path === '/upload' ? '/upload-status' : '/audit';
            const audit = await post(readPath, payload, { timeoutMs: STAGE_TIMEOUTS['/audit'] });
            if (path === '/upload' && uploadReadbackAction(audit.video) === 'failed') {
              throw new Error('Seller Center video upload failed');
            }
            const recovered = path === '/upload'
              ? (audit.video?.state === 'complete' ? { video: { state: 'complete' }, recovered_from_readback: true } : null)
              : recoveredStage(path, payload, audit);
            if (recovered && (!verify || verify(recovered))) {
              item.last_completed_stage = stage; save();
              return recovered;
            }
          } catch (readbackError) {
            if (item.stop_requested) throw new Error('操作员已停止当前任务');
            if (!isRetryableStageError(readbackError)) throw readbackError;
          }
        }
        const circuit = retryCircuitError(node, item, stage);
        if (circuit) throw circuit;
        const counts = consumeRetryBudget(item, stage);
        attempt = counts.stage;
        const waitMs = Math.min(120000, 5000 * (2 ** Math.min(counts.stage - 1, 5)));
        item.message = `${stageLabel(stage)}子任务重试 ${counts.stage}/${RETRY_POLICY.maxStageRetries}；总任务恢复 ${counts.task}/${RETRY_POLICY.maxTaskRetries}（${Math.ceil(waitMs / 1000)} 秒后回读并重试）`;
        taskCards(node); save();
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
          if (item.stop_requested) throw new Error('操作员已停止当前任务');
          await sleep(Math.min(500, deadline - Date.now()));
        }
      }
    }
  }
  async function retryStageOperation(node, item, stage, operation) {
    while (true) {
      try {
        item.retry_active_stage = stage;
        save();
        const result = await operation();
        if (item.stop_requested) throw new Error('操作员已停止当前任务');
        return result;
      } catch (error) {
        if (item?.stop_requested || !isRetryableStageError(error)) throw error;
        const circuit = retryCircuitError(node, item, stage);
        if (circuit) throw circuit;
        const counts = consumeRetryBudget(item, stage);
        const waitMs = Math.min(120000, 5000 * (2 ** Math.min(counts.stage - 1, 5)));
        item.message = `${stageLabel(stage)}子任务重试 ${counts.stage}/${RETRY_POLICY.maxStageRetries}；总任务恢复 ${counts.task}/${RETRY_POLICY.maxTaskRetries}（${Math.ceil(waitMs / 1000)} 秒后重试）`;
        taskCards(node); save();
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
          if (item.stop_requested) throw new Error('操作员已停止当前任务');
          await sleep(Math.min(500, deadline - Date.now()));
        }
      }
    }
  }
  async function submitPost(node, item, payload) {
    item.current_stage='submit'; item.submit_attempted=true; item.stage_started_at=Date.now(); save();
    const result=await post('/submit', payload, {timeoutMs: 360000});
    item.last_completed_stage='submit'; item.current_stage=''; save();
    return result;
  }
  async function readContext(storeId) { return (await api(`/context?store_id=${encodeURIComponent(storeId)}`)).context; }
  function classifySessionStatusFailure(error) {
    const message = String(error?.message || error || '');
    if (/timeout|timed\s*out|unconfirmed|无法读取.*调试端口|调试端口.*超时|状态.*未确认/i.test(message)) return null;
    if (/未发现带 CDP 端口/i.test(message)) return false;
    return undefined;
  }
  async function ensureContext(task, onProgress = () => {}, item = null) {
    const listed = await api('/stores'), store = listed.stores?.find(item => item.store_id === task.store_id && item.name === task.store_name);
    if (!store) throw new Error('紫鸟环境 ID 与名称未在当前环境列表中精确匹配。');
    const recover = async () => post('/store/open', { store_id: task.store_id, name: task.store_name }, { timeoutMs: 360000 });
    const checkSession = async (force = false, timeoutMs = 150000) => {
      try {
        const status = await api(`/session/status?store_id=${encodeURIComponent(task.store_id)}&force=${force}`, { timeoutMs });
        return status.cdp_connected === true && status.seller_center_open === true;
      } catch (error) {
        const state = classifySessionStatusFailure(error);
        if (state !== undefined) return state;
        throw error;
      }
    };
    const waitForSession = async (timeoutMs = 180000) => {
      const deadline = Date.now() + timeoutMs;
      let attempt = 0;
      while (Date.now() < deadline) {
        const remaining = deadline - Date.now();
        const connected = await checkSession(true, Math.min(150000, remaining));
        if (connected === true) return true;
        if (connected === null) return false;
        attempt += 1;
        const pause = Math.min(500, Math.max(0, deadline - Date.now()));
        if (pause) {
          if (attempt === 1 || attempt % 4 === 0) onProgress(`等待 Seller Center 调试连接就绪（${Math.ceil((deadline - Date.now()) / 1000)} 秒）…`);
          await new Promise(resolve => setTimeout(resolve, pause));
        }
      }
      return false;
    };
    let sessionReady = await checkSession(false);
    if (sessionReady === false) {
      onProgress('状态缓存未确认连接，正在刷新精确环境状态…');
      sessionReady = await checkSession(true, 150000);
    }
    if (sessionReady === null) throw new Error('紫鸟状态查询超时或状态未确认；为避免重启仍在线环境，本次已安全停止，请稍后重试。');
    if (!sessionReady) {
      const alreadyRequested=!!item?.store_recovery_requested&&store.running===true;
      if(alreadyRequested){
        onProgress('Ziniao recovery was already requested; polling Seller Center CDP status without reopening the running store.');
        sessionReady=await waitForSession();
        if(!sessionReady)throw new Error('Seller Center CDP still unavailable after recovery; retrying status checks without reopening the existing environment');
      }else{
        if(item?.store_recovery_requested&&store.running===false)item.store_recovery_requested=false;
        onProgress(store.running
          ? 'CDP is disconnected; requesting one recovery for the exact Ziniao store.'
          : 'Ziniao store is stopped; starting the exact store.');
        if(item)item.store_recovery_requested=true;
        save();
        await recover();
        sessionReady = await waitForSession();
        if (!sessionReady) throw new Error('Seller Center CDP still unavailable after recovery; retrying status checks without reopening the existing environment');
      }
    }
    onProgress('Seller Center 已连接，正在确认发布页面…');
    const navigation=await post('/navigate-publish',{store_id:task.store_id,seller_mode:sellerMode(task),task_id:String(item?.id||''),execution_token:String(item?.execution_token||'')},{timeoutMs:180000});
    if(!String(navigation?.page_path||'').startsWith('/content-hub'))throw new Error('Seller Center 尚未进入发布页面');
    let context=navigation?.context||await readContext(task.store_id);
    if (!context?.ready) throw new Error('Seller Center 店铺/国家上下文未就绪；请在紫鸟中打开目标店铺页后重试。');
    if (context.draft_open && (context.name !== task.shop_name || context.country !== task.country_code)) throw new Error('当前存在编辑草稿，安全保护已阻止自动切换店铺/国家。');
    if (context.name !== task.shop_name) {
      // The worker checks the exact option immediately before its safe click.
      // A separate list read can be partial while the native menu is loading
      // and falsely reject a valid shop before its refresh recovery can run.
      const switched = await post('/switch-shop', { store_id: task.store_id, seller_mode:sellerMode(task), shop_name: task.shop_name, expected_context: context.fingerprint });
      context = switched?.context || await readContext(task.store_id);
      if (switched?.verified !== true || !context?.ready || context.name !== task.shop_name) throw new Error('Seller 店铺切换后回读不匹配，任务已停止。');
    }
    if (context.country !== task.country_code) {
      if (context.draft_open) throw new Error('当前存在编辑草稿，安全保护已阻止自动切换国家。');
      let mapped = null;
      try { mapped = await api(`/region-accounts?store_id=${encodeURIComponent(task.store_id)}&refresh=true`); } catch (_) {}
      const mappedRegions = mapped?.complete === true && Array.isArray(mapped.regions) ? mapped.regions : null;
      if (!mappedRegions?.some(item => String(item.region || '').toUpperCase() === task.country_code)) {
        const countries = await post('/list-countries', { store_id: task.store_id, seller_mode:sellerMode(task) });
        if (!countries.options?.some(item => item.key === task.country_code && !item.disabled)) throw new Error('目标国家不存在或当前不可选。');
      }
      const switched = await post('/switch-country', { store_id: task.store_id, seller_mode:sellerMode(task), country_code: task.country_code, expected_context: context.fingerprint });
      context = switched?.context || await readContext(task.store_id);
      if (switched?.verified !== true || !context?.ready || context.name !== task.shop_name || context.country !== task.country_code) throw new Error('国家切换后回读不匹配，任务已停止。');
    }
    return context;
  }
  function stagePayload(task, productId = task.product_id, productSkipped = false, item = null) {
    const selectedProductId=String(productId||'').trim();
    return { store_id:task.store_id,expected_context:task.context_fingerprint,video_path:task.video_url,account:task.account_id,account_id:task.account_id,
      caption:task.caption,hashtags:String(task.hashtags||'').trim().split(/\s+/).map(tag=>tag.trim()).filter(Boolean),cover_path:String(task.cover_url||'').trim(),
      is_aigc:task.is_aigc===true,brand_content_toggle:task.brand_content===true,product_id:selectedProductId,
      seller_mode:sellerMode(task),
      expected_cover_fingerprint:String(item?.cover_form_fingerprint||''),expected_cover_asset_fingerprint:String(item?.cover_asset_fingerprint||''),
      product_optional:!selectedProductId,product_skipped:productSkipped===true,
      task_id:String(item?.id||''),execution_token:String(item?.execution_token||'') };
  }
  function auditCanContinue(audit, productSkipped = false) {
    if (audit?.read_only !== true) return false;
    if (audit.passed === true) return true;
    if (!productSkipped || !audit.checks || !Object.prototype.hasOwnProperty.call(audit.checks, 'product_selection')) return false;
    return Object.entries(audit.checks).every(([key, value]) => key === 'product_selection' ? value === false || value === true : value === true);
  }
  function markStage(source, key, ok, result = {}) {
    const state=publisherConfig(source);if(!state)return;
    const flow=state.workflow||(state.workflow={});
    flow[key]={ok,verified:ok,at:Date.now(),result};
    callFn('renderNode',[source]);save();
  }
  function invalidateForResume(source, currentStage) {
    const state=publisherConfig(source); if(!state)return;
    const order=['upload','account','product','form','audit','debug_cleanup'];
    const stage=currentStage==='product inspection'?'product':currentStage;
    const index=order.indexOf(stage);
    const invalidateFrom=index<0?0:index;
    const flow=state.workflow||(state.workflow={});
    // Recheck upload after a controller/page restart. The worker first reads
    // the current Seller Center drawer and either verifies the exact video,
    // waits for its in-progress transfer, or uploads only from a clean drawer.
    for(let i=0;i<order.length;i++)if(i===0||i>=invalidateFrom)delete flow[order[i]];
    callFn('renderNode',[source]); save();
  }
  function resetTaskForRestart(source, item) {
    const state = publisherConfig(source);
    if (state) {
      // A stopped row is a new execution attempt.  Do not let the publisher
      // node's previous workflow make the controller skip account/product
      // selection on the next independent start.
      state.workflow = {};
      callFn('renderNode', [source]);
    }
    if (!item) return;
    item.current_stage = 'upload';
    item.last_completed_stage = '';
    item.resume_pending = true;
    item.started_at = 0;
    item.stage_started_at = 0;
    item.form_after_product_id = '';
    item.product_resolution_complete = false;
    item.resolved_product_id = '';
    item.cover_form_fingerprint = '';
    item.cover_asset_fingerprint = '';
    item.stop_requested = false;
    item.retry_count = 0;
    resetRetryBudget(item);
    item.retry_circuit_open = false;
    item.retry_circuit_reason = '';
    item.retry_circuit_stage = '';
    item.debug_cleanup_completed = false;
  }
  async function completeDebugCleanup(node,item,source,payload) {
    if(item.debug_cleanup_completed===true)return;
    const resumingCleanup=item.resume_pending===true&&item.current_stage==='debug_cleanup';
    if(!resumingCleanup)item.stage_started_at=Date.now();
    const waitRemaining=Math.max(0,15000-(Date.now()-Number(item.stage_started_at||Date.now())));
    item.current_stage='debug_cleanup';
    item.message='调试模式已拦截最终提交；等待 15 秒后关闭当前上传窗口';taskCards(node);save();
    if(waitRemaining)await sleep(waitRemaining);
    item.resume_pending=true;save();
    const result=await retryStageOperation(node,item,'debug_cleanup',async()=>{
      const response=await post('/debug-cleanup',{store_id:payload.store_id,seller_mode:sellerMode(item.task),task_id:String(item.id||''),execution_token:String(item.execution_token||'')},{timeoutMs:90000});
      if(response?.closed!==true)throw new Error(response?.reason||'debug_cleanup_close_button_not_found');
      return response;
    });
    item.debug_cleanup_completed=true;item.last_completed_stage='debug_cleanup';item.current_stage='';item.resume_pending=false;
    item.message='调试模式已拦截最终提交，当前上传窗口已关闭';
    if(source)callFn('renderNode',[source]);
    save();taskCards(node);
    if(item.stop_requested)throw new Error('操作员已停止当前任务');
  }
  async function executeStages(node, item, source, context) {
    const task=item.task;
    if(item.debug_mode===false&&(item.debug_cleanup_completed===true||item.current_stage==='debug_cleanup'||item.last_completed_stage==='debug_cleanup')){
      const state=publisherConfig(source);if(state){state.workflow={};callFn('renderNode',[source]);}
      item.debug_cleanup_completed=false;item.current_stage='';item.last_completed_stage='';item.resume_pending=false;
      save();
    }
    if(item.resume_pending&&item.current_stage==='debug_cleanup'&&item.debug_mode!==false){
      await completeDebugCleanup(node,item,source,{store_id:task.store_id});
      return 'debug_ready';
    }
    const hasCover=!!String(task.cover_url||'').trim();
    const configuredProductId=String(task.product_id||'').trim();
    let productId=configuredProductId;
    if(configuredProductId&&item.product_resolution_complete===true
      &&String(item.resolved_product_id||'').trim()!==configuredProductId){
      item.product_resolution_complete=false;item.resolved_product_id='';
    }
    // The task snapshot is authoritative. Older queue items may retain an
    // inventory-derived ID from the previous "pick the first product" flow;
    // never revive it when the task has no configured product ID.
    if(!configuredProductId)productId='';
    if(configuredProductId&&item.product_skipped){item.product_skipped=false;item.product_resolution_complete=false;}
    let productSkipped=!configuredProductId&&item.product_skipped===true;
    if(!hasCover){item.cover_form_fingerprint='';item.cover_asset_fingerprint='';}
    if(hasCover&&publisherConfig(source)?.workflow?.form?.ok===true&&!item.cover_form_fingerprint){
      delete publisherConfig(source).workflow.form;delete publisherConfig(source).workflow.audit;save();
    }
    let payload=stagePayload({ ...task, context_fingerprint: context.fingerprint },productId,productSkipped,item);
    const run=async(stage,path,verify)=>{
      if(publisherConfig(source)?.workflow?.[stage]?.ok===true)return;
      item.current_stage=stage;item.stage_started_at=Date.now();item.message=`正在执行：${stageLabel(stage)}`;taskCards(node);save();
      const result=await stagePost(node,item,stage,path,payload,verify);
      if(!verify(result))throw new Error(stage+'\u672a\u901a\u8fc7\u56de\u8bfb\u6838\u9a8c');
      if(stage==='form'&&hasCover){
        const cover=result.cover||{};
        if(cover.applied!==true||!/^[a-f0-9]{64}$/i.test(String(cover.form_fingerprint||'')))throw new Error('cover_upload_unverified: missing task-bound cover evidence');
        item.cover_form_fingerprint=String(cover.form_fingerprint);item.cover_asset_fingerprint=String(cover.requested_fingerprint);
        payload=stagePayload({ ...task, context_fingerprint: context.fingerprint },productId,productSkipped,item);save();
      }
      if(stage==='form')item.form_after_product_id=productId;
      markStage(source,stage,result.passed!==false,{passed:result.passed,checks:result.checks,product:result.product,cover:result.cover});
      item.current_stage='';item.resume_pending=false;save();
      return result;
    };
    await run('upload','/upload',result=>result.video?.state==='complete');
    await run('account','/select-account',result=>String(result.account?.verified_id||'')===String(task.account_id));
    const flow=publisherConfig(source)?.workflow||{};
    const productAlreadyCompleted=!!configuredProductId&&flow.product?.ok===true
      &&item.product_resolution_complete===true&&String(item.resolved_product_id||'').trim()===configuredProductId;
    // Older controller builds entered caption/hashtags before the product picker.
    // Re-run the form after attaching the product so product mutations cannot
    // erase task content that the queue would otherwise incorrectly trust.
    const formMatchesProduct=String(item.form_after_product_id||'')===configuredProductId;
    if(configuredProductId&&!formMatchesProduct&&(flow.form?.ok===true||flow.audit?.ok===true)){
      delete flow.form;delete flow.audit;save();
    }
    if(!configuredProductId){
      productId='';productSkipped=true;item.product_skipped=true;
      item.product_resolution_complete=true;item.resolved_product_id='';
      delete item.product_inventory_checked;delete item.product_inventory_count;
      if(flow.product?.skipped!==true)markStage(source,'product',true,{skipped:true,reason:'task_product_not_configured'});
      item.message='未配置商品 ID，已跳过商品步骤';item.current_stage='';item.resume_pending=false;save();
    }else if(!flow.product?.ok||!productAlreadyCompleted){
      payload=stagePayload({ ...task, context_fingerprint: context.fingerprint },productId,false,item);
      // Product selection must happen before task copy is written. The worker
      // only searches, attaches, and verifies this exact ID in this stage.
      delete payload.caption;delete payload.hashtags;
      item.message='正在按商品 ID 搜索并添加商品';item.current_stage='product';item.stage_started_at=Date.now();taskCards(node);save();
      const selected=await stagePost(node,item,'product','/select-product',payload);
      const exactSelected=selected.product?.verified===true&&String(selected.product.product_id)===productId;
      if(!exactSelected)throw new Error(selected.product?.reason||'商品 ID 未能精确挂载，任务已停止');
      item.resolved_product_id=productId;item.product_resolution_complete=true;item.current_stage='';item.resume_pending=false;save();
      markStage(source,'product',true,{product:selected.product});
    }
    payload=stagePayload({ ...task, context_fingerprint: context.fingerprint },productId,productSkipped,item);
    await run('form','/prepare-form',result=>result.prepared===true);
    payload=stagePayload({ ...task, context_fingerprint: context.fingerprint },productId,productSkipped,item);
    const audit=await stagePost(node,item,'audit','/audit',payload);
    const passed=auditCanContinue(audit,productSkipped);
    markStage(source,'audit',passed,{passed:audit.passed===true,checks:audit.checks});
    item.current_stage='';item.resume_pending=false;save();
    if(!passed)throw new Error('\u53d1\u5e03\u524d\u53ea\u8bfb\u6838\u9a8c\u672a\u901a\u8fc7');
    if(item.debug_mode!==false){
      item.message=productSkipped
        ? '\u53d1\u5e03\u524d\u6838\u9a8c\u901a\u8fc7\uff1b\u5546\u54c1\u6b65\u9aa4\u5df2\u8df3\u8fc7\uff0c\u8c03\u8bd5\u6a21\u5f0f\u672a\u63d0\u4ea4'
        : '\u53d1\u5e03\u524d\u53ea\u8bfb\u6838\u9a8c\u901a\u8fc7\uff1b\u8c03\u8bd5\u6a21\u5f0f\u5df2\u62e6\u622a\u6700\u7ec8\u63d0\u4ea4';
      await completeDebugCleanup(node,item,source,payload);
      return 'debug_ready';
    }
    item.message='\u6b63\u5728\u6267\u884c\u6700\u7ec8\u53d1\u5e03';taskCards(node);save();
    const submitted=await submitPost(node,item,payload);
    if(submitted.published!==true||submitted.confirmed!==true)throw new Error(submitted.uncertain?'\u6700\u7ec8\u63d0\u4ea4\u7ed3\u679c\u672a\u786e\u8ba4\uff0c\u5df2\u505c\u6b62\u81ea\u52a8\u91cd\u8bd5':'\u6700\u7ec8\u53d1\u5e03\u672a\u901a\u8fc7\u5e73\u53f0\u56de\u8bfb');
    item.message=productSkipped?'\u6700\u7ec8\u53d1\u5e03\u5df2\u786e\u8ba4\uff08\u5546\u54c1\u6b65\u9aa4\u5df2\u8df3\u8fc7\uff09':'\u6700\u7ec8\u53d1\u5e03\u5df2\u786e\u8ba4';
    return 'done';
  }
  function scheduleDue(item, now = Date.now()) {
    if (!item) return false;
    const state = scheduleState(item.task?.scheduled_at, now);
    return state === 'none' || state === 'due' || state === 'overdue';
  }
  function isRunnableItem(item, data, includeBlocked = true, now = Date.now()) {
    if(!item)return false;
    if(item.status==='queued')return scheduleState(item.task?.scheduled_at, now) !== 'waiting';
    if(item.status==='blocked' && item.retry_circuit_open===true)return false;
    // A blocked item with resume_pending was interrupted by a reload or a
    // retryable readback. It is safe for auto-run to resume; ordinary business
    // failures remain manual-only when includeBlocked is false.
    if(item.status==='blocked' && (includeBlocked || item.resume_pending===true))return item.resume_pending===true
      ? scheduleDue(item, now) : scheduleState(item.task?.scheduled_at, now) !== 'waiting';
    // A debug run deliberately ends before /submit. Turning the controller
    // back to normal mode must resume that prepared item without re-enqueueing.
    return data?.debug_mode===false&&(item.debug_mode===false||item.debug_mode===undefined)&&['debug_ready','prepared_no_product'].includes(item.status)
      && scheduleDue(item, now);
  }
  function hasRunnableItem(data, includeBlocked = true, now = Date.now()) {
    return !!data?.queue?.some(item => isRunnableItem(item, data, includeBlocked, now));
  }
  function hasManualStart(data) {
    return !!data?.queue?.some(item => item.manual_start_requested === true);
  }
  function canSchedule(data) {
    return data?.run_enabled === true || hasManualStart(data);
  }
  function startQueue(node) {
    const data = config(node);
    if (data.run_enabled === true) return false;
    data.run_enabled = true;
    save(); taskCards(node);
    setMessage(node, '总控已启动：队列将按计划时间自动运行。', 'success');
    scheduleAutoStart('controller-start', 0);
    return true;
  }
  function stopController(node) {
    const data = config(node), active = data.queue.find(item => item.status === 'active');
    data.run_enabled = false;
    data.queue.forEach(item => { item.manual_start_requested = false; });
    if (active) {
      active.stop_requested = true;
      active.message = '已请求停止；等待当前浏览器操作返回后安全停止';
      if (!busy.has(node.id)) { active.status = 'stopped'; activeController = null; }
    }
    save(); taskCards(node);
    setMessage(node, active ? '总控已停止；当前任务将在安全检查点结束，不会接续后续任务。' : '总控已停止；队列任务将保持等待。');
    return true;
  }
  function toggleTask(node, itemId) {
    const data = config(node), item = data.queue.find(row => String(row.id) === String(itemId));
    if (!item) return false;
    if (item.status === 'active') {
      item.stop_requested = true;
      item.manual_start_requested = false;
      item.message = '已请求停止此任务；等待当前浏览器操作返回后安全停止';
      if (!busy.has(node.id)) { item.status = 'stopped'; activeController = null; }
      save(); taskCards(node);
      setMessage(node, '已请求停止此任务；总控队列状态不变。');
      return true;
    }
    if (item.manual_start_requested === true) {
      item.manual_start_requested = false;
      item.message = '已取消此任务的单独启动请求';
      save(); taskCards(node);
      setMessage(node, '已取消此任务的单独启动请求。');
      return true;
    }
    if (activeController !== null) {
      setMessage(node, '另一个任务正在运行，请等待其结束后再单独启动。', 'error');
      return false;
    }
    const resumeDebugCleanup=item.status==='blocked'
      &&item.current_stage==='debug_cleanup'&&item.last_completed_stage==='audit'
      &&item.debug_mode!==false&&!item.submit_attempted;
    if(resumeDebugCleanup){
      item.status='queued';item.resume_pending=true;item.stop_requested=false;
      item.retry_circuit_open=false;item.retry_circuit_reason='';item.retry_circuit_stage='';
      item.message='已恢复调试清理步骤，正在关闭当前上传窗口';
    }else if (item.status === 'stopped'
      || (item.status === 'blocked' && item.retry_circuit_open !== true && !item.submit_attempted)) {
      const source = allNodes().find(row => String(row.id) === String(item.source_node_id));
      resetTaskForRestart(source, item);
      item.status = 'queued';
      item.stop_requested = false;
    }
    if (!isRunnableItem(item, data, true, Date.now())) {
      setMessage(node, item.status === 'queued' && scheduleState(item.task?.scheduled_at) === 'waiting'
        ? '此任务已预约，将在计划时间单独启动。'
        : '此任务当前不可启动，请检查任务状态。', item.status === 'queued' && scheduleState(item.task?.scheduled_at) === 'waiting' ? '' : 'error');
      if (item.status === 'queued' && scheduleState(item.task?.scheduled_at) === 'waiting') {
        item.manual_start_requested = true;
        item.message = '已请求单独启动，等待计划时间';
        save(); taskCards(node);
        scheduleAutoStart('task-manual-start', 0);
        return true;
      }
      return false;
    }
    item.manual_start_requested = true;
    item.stop_requested = false;
    item.message = '已请求单独启动';
    save(); taskCards(node);
    scheduleAutoStart('task-manual-start', 0);
    return true;
  }
  async function startNext(node, { includeBlocked = true } = {}) {
    if (busy.has(node.id) || activeController !== null) return;
    const data = config(node);
    if (!canSchedule(data)) return;
    const uncertainSubmit=data.queue.find(row=>row.status!=='done'&&(row.submit_attempted||row.current_stage==='submit'));
    if(uncertainSubmit){
      data.queue.forEach(row => { row.manual_start_requested = false; });
      setMessage(node,'存在最终提交结果未确认的任务；请先在平台核查发布状态，避免重复提交','error');
      save(); taskCards(node);
      return;
    }
    const now = Date.now();
    const manualItem = data.queue.find(row => row.manual_start_requested === true && isRunnableItem(row,data,true,now));
    const item = manualItem || (data.run_enabled === true
      ? data.queue.find(row => row.status === 'blocked' && row.resume_pending && scheduleDue(row, now))
        || data.queue.find(row => isRunnableItem(row,data,includeBlocked,now))
      : null);
    if (!item) return;
    const source = allNodes().find(row => String(row.id) === item.source_node_id), current = source && taskFrom(source);
    const readiness=classifyPublisherReadiness(source,current,item.task_key);
    if(readiness==='pending'){
      item.message='等待发布任务节点完成画布加载，队列保持等待';
      taskCards(node);save();
      if(canSchedule(data))scheduleAutoStart('publisher-node-initializing',1000);
      return;
    }
    if(readiness!=='ready'){
      item.status = 'blocked'; item.manual_start_requested = false; item.message = readiness==='missing_source'?'队列来源任务节点已不存在，请重新连接并提交':'发布节点配置已变化，请移出后重新入队';
      save(); taskCards(node); return;
    }
    if(item.debug_mode===undefined)item.debug_mode=data.debug_mode!==false;
    const timing = scheduleState(item.task?.scheduled_at, Date.now());
    if(timing === 'invalid') {
      item.status = 'blocked'; item.manual_start_requested = false; item.message = '计划时间格式无效，请移除后重新提交任务';
      save(); taskCards(node); return;
    }
    if(timing === 'overdue') item.overdue = true;
    if (!Number.isFinite(Number(item.started_at)) || Number(item.started_at) <= 0) item.started_at = Date.now();
    item.finished_at = 0;
    item.stage_started_at = Date.now();
    // A fresh token distinguishes two Canvas pages attempting the same queue
    // item. Keep an existing token across a page reload so an interrupted task
    // can renew its own lease instead of waiting for the TTL to expire.
    if (!item.execution_token) item.execution_token = `${item.id}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 10)}`;
    if (item.current_stage) {
      invalidateForResume(source,item.current_stage);
      item.resume_pending=true;
    } else if(item.resume_pending) {
      invalidateForResume(source,'');
    }
    busy.add(node.id); item.status = 'active'; item.message = '正在启动并核验环境'; activeController=node.id; taskCards(node); save();
    if (!Number.isFinite(Number(item.task_retry_count))) item.task_retry_count = 0;
    if (!item.stage_retry_counts || typeof item.stage_retry_counts !== 'object') item.stage_retry_counts = {};
    if (!item.stage_readback_counts || typeof item.stage_readback_counts !== 'object') item.stage_readback_counts = {};
    let completed = false;
    try {
      try {
        await acquireTaskLease(item);
      } catch (error) {
        // Lease acquisition happens before the stage retry loop.  If another
        // Canvas page currently owns the Seller Center draft, do not leave the
        // row in `active` after the outer cleanup runs; that state makes the
        // independent start button appear to do nothing forever.  Keep the
        // task available for an explicit retry once the other owner releases
        // the draft.
        item.status = 'blocked';
        item.manual_start_requested = false;
        item.resume_pending = false;
        item.message = error?.message || '任务锁暂时由另一个总控占用，请稍后重试';
        setMessage(node, item.message, 'error');
        save();
        return;
      }
      while (!completed) {
        try {
          const checkpointStage = String(item.current_stage || '');
          if (!checkpointStage) {
            item.current_stage = 'context';
            item.stage_started_at = Date.now();
          }
          item.retry_active_stage = 'context';
          taskCards(node); save();
          const context = await retryStageOperation(node,item,'context',()=>ensureContext(item.task, message => { item.message=message;taskCards(node);save(); },item));
          if(context.name!==item.task.shop_name||context.country!==item.task.country_code)throw new Error('当前店铺或国家与任务预设不一致');
          if (!checkpointStage) {
            item.last_completed_stage = 'context';
            item.current_stage = '';
            item.resume_pending = false;
            save();
          }
          const state=publisherConfig(source);if(state){state.context=context;state.storeId=item.task.store_id;state.storeName=item.task.store_name;}
          item.status=await executeStages(node,item,source,context);
          completed = true;
          setMessage(node,item.message,item.status==='done'?'success':'');
        } catch (error) {
          if (item.stop_requested) {
            item.status = 'stopped'; item.message = '操作员停止';
            break;
          }
          if (item.submit_attempted || item.current_stage==='submit') {
            item.status = 'blocked'; item.message = error.message || '最终提交结果未确认，请先查询平台状态';
            setMessage(node, item.message, 'error');
            break;
          }
          const childRetriesExhausted = item.retry_circuit_open === true && item.retry_circuit_reason === 'stage_retry_limit';
          if (item.retry_circuit_open === true
            && ['deadline','task_retry_limit','readback_limit'].includes(item.retry_circuit_reason)) break;
          if (!childRetriesExhausted && !isRetryableStageError(error)) {
            item.status = 'blocked'; item.message = error.message || '任务执行失败';
            setMessage(node, item.message, 'error');
            break;
          }
          const retryStage = String((childRetriesExhausted ? item.retry_circuit_stage : item.current_stage) || 'context');
          const recovery = beginTaskRetry(node, item, retryStage);
          if (recovery instanceof Error) break;
          const deadline = Date.now() + recovery.waitMs;
          while (Date.now() < deadline) {
            if (item.stop_requested) { item.status = 'stopped'; item.message = '操作员停止'; completed = true; break; }
            await sleep(Math.min(500, deadline - Date.now()));
          }
        }
      }
    } finally {
      busy.delete(node.id); activeController=null;
      if (item.manual_start_requested === true) item.manual_start_requested = false;
      if (item.status !== 'active') item.finished_at=Date.now();
      taskCards(node); save();
      // A final-submit uncertainty must keep the lease so another page cannot
      // click the same draft. Preparation failures and confirmed terminal
      // states release it for the next queued task.
      if (!item.submit_attempted || item.status === 'done' || item.status === 'stopped') await releaseTaskLease(item);
      scheduleAutoStart('',250);
    }
  }
  async function enqueue(sourceId, options = {}) {
    const source=allNodes().find(item=>String(item.id)===String(sourceId)),task=source&&taskFrom(source);
    const controllers=links().filter(link=>String(link.from)===String(sourceId)).map(link=>allNodes().find(item=>String(item.id)===String(link.to))).filter(item=>item?.type===TYPE);
    if(!source||!task)return {ok:false,error:'无法读取发布任务配置'};
    if(controllers.length!==1)return {ok:false,error:controllers.length?'请只连接一个发布总控节点':'请先连接发布总控节点'};
    if(!task.store_id||!task.store_name||!task.shop_name||!task.country_code||!task.account_id||!task.video_url||!task.caption?.trim()||!validHashtagText(task.hashtags)||!task.context_ready||!task.context_fingerprint)return {ok:false,error:validHashtagText(task.hashtags)?'任务信息不完整：请填写环境、店铺、国家、账号、视频、文案和标签':'话题标签格式无效：请使用 #a #bc，每个标签内部不能有空格'};
    const node=controllers[0],data=config(node),allowDuplicate=options?.allowDuplicate===true;
    if(normalizeQueue(data))save();
    let history;
    try {
      history=await post('/video-history',{video_path:task.video_url,source_node_id:String(source.id),allow_duplicate:allowDuplicate},{timeoutMs:180000});
    } catch(error) { return {ok:false,error:error?.message||'视频历史检查失败'}; }
    if(history?.duplicate===true&&!allowDuplicate)return {ok:false,needsConfirmation:true,duplicate:true,existing_count:Number(history.existing_count||1)};
    const taskSnapshot=clone(task);taskSnapshot.seller_mode=sellerMode(taskSnapshot);
    const key=taskKey(taskSnapshot),queueKey=JSON.stringify([key,String(history?.video_sha256||'')]);
    if(data.queue.some(item=>queueTaskKey(item)===queueKey)&&!allowDuplicate)return {ok:false,error:'同一视频任务已在总控队列中'};
    const state=publisherConfig(source);if(state)state.workflow={};
    taskSnapshot.video_sha256=String(history?.video_sha256||'');
    data.queue.push({id:`zct_${Date.now().toString(36)}_${Math.random().toString(36).slice(2,7)}`,source_node_id:String(source.id),task_key:key,task:taskSnapshot,video_duplicate_confirmed:history?.duplicate===true,status:'queued',message:'',created_at:Date.now()});
    const queuedItem=data.queue[data.queue.length-1];
    queuedItem.debug_mode=data.debug_mode!==false;
    save();taskCards(node);
    if(data.run_enabled===true)scheduleAutoStart('enqueue',250);
    const calendarSynced=await syncCalendarHistory(queuedItem,node.id);
    setMessage(node,calendarSynced?'任务已从发布节点提交到队列。':'任务已提交；发布日历同步暂未完成，系统会自动重试。',calendarSynced?'success':'');
    return {ok:true,controller_id:String(node.id),calendarSynced};
  }
  function scheduleAutoStart(_reason='',delay=250) {
    if(autoStartTimer!==null)return;
    autoStartTimer=setTimeout(()=>{
      autoStartTimer=null;
      for(const node of allNodes().filter(row=>row?.type===TYPE&&canSchedule(config(row)))){
        if(activeController!==null)break;
        startNext(node,{includeBlocked:false});
        if(activeController!==null)break;
      }
    },Math.max(0,delay));
  }
  function reconcileExistingNodes() {
    const canvas=value('canvas',null), list=allNodes();
    // The Canvas host creates `canvas` and its render hooks in separate async
    // steps. Queue recovery must not depend on that transient global: a
    // restored controller node is enough to schedule its persisted queue.
    if(!Array.isArray(list)||!list.length)return;
    const missing=list.filter(node=>node?.type===TYPE&&(!element(node)||!element(node).classList.contains('tk-ziniao-control-node')));
    if(missing.length&&getFn('refreshNodes'))callFn('refreshNodes',[missing.map(node=>node.id)]);
    for(const node of list.filter(row=>row?.type===TYPE)) {
      if(element(node)) taskCards(node);
      if(canSchedule(config(node))) scheduleAutoStart('canvas-ready',450);
    }
  }
  function renderController(el, node) {
    if (!el) return el;
    const data = config(node); el.classList.add('tk-ziniao-control-node');
    if (!node.w || Number(node.w) < 500) { node.w = 560; el.style.width = '560px'; }
    if (!node.h || Number(node.h) < 430) { node.h = 500; el.style.height = '500px'; }
    el.querySelector('.node-title').textContent = 'TikTok 紫鸟发布总控';
    const body = el.querySelector('.node-body');
    body.innerHTML = '<div class="zc-layout"><div class="zc-summary"><span>执行队列</span><strong data-zc-queue-size>0</strong><small data-zc-summary>总控已停止 · 队列任务等待启动</small></div><section class="zc-queue-section"><header><strong>任务列表</strong><span data-zc-count>0 个</span></header><div class="zc-queue" data-zc-queue></div></section><div class="zc-footer"><div class="zc-settings"><label><input type="checkbox" data-zc-debug> 调试：拦截最终提交</label></div><div class="zc-actions"><button class="znp-button" type="button" data-zc-stop>停止总控</button><button class="znp-button primary" type="button" data-zc-start>启动队列</button></div></div><div class="zc-hint" data-zc-message aria-live="polite">调试模式会正常执行任务，并在最终提交前拦截。</div></div><div class="zc-preview" data-zc-preview-modal hidden role="dialog" aria-modal="true" aria-label="任务预览"><div class="zc-preview-backdrop" data-zc-preview-close></div><div class="zc-preview-dialog"><header><strong data-zc-preview-title>任务预览</strong><button type="button" class="znp-button" data-zc-preview-close title="关闭预览">×</button></header><div data-zc-preview-body></div></div></div>';
    mountCliSettings(body);
    if (typeof ResizeObserver === 'function' && !resizeObservers.has(body)) {
      const observer = new ResizeObserver(() => {
        // Canvas may resize the outer node without re-rendering its body. Keep
        // every flex boundary explicit so the queue receives the new height.
        body.style.flex = '1 1 auto';
        body.style.height = '100%';
        body.style.minHeight = '0';
        const layout = body.querySelector('.zc-layout');
        if (layout) { layout.style.flex = '1 1 auto'; layout.style.height = '100%'; layout.style.minHeight = '0'; }
      });
      observer.observe(body);
      resizeObservers.set(body, observer);
    }
    body.querySelector('[data-zc-debug]').checked=data.debug_mode!==false;
    body.querySelector('[data-zc-debug]').addEventListener('change',event=>{
      data.debug_mode=event.target.checked;
      data.queue.filter(item=>['queued','blocked','debug_ready','prepared_no_product'].includes(item.status)).forEach(item=>{item.debug_mode=data.debug_mode;});
      save();taskCards(node);
      setMessage(node,data.debug_mode?'调试模式已开启：正常执行任务，最终提交前拦截':'正常模式已开启：核验通过后执行最终提交',data.debug_mode?'':'success');
      if(data.run_enabled===true)scheduleAutoStart('mode-change',150);
    });
    body.querySelector('[data-zc-queue]').addEventListener('click', event => {
      const previewButton = event.target.closest('[data-zc-preview]');
      if (previewButton) { event.preventDefault(); event.stopPropagation(); showTaskPreview(node, previewButton.dataset.zcPreview); return; }
      const resumeButton = event.target.closest('[data-zc-resume]');
      if (resumeButton) { event.preventDefault(); event.stopPropagation(); resumeBlockedTask(node, resumeButton.dataset.zcResume); return; }
      const taskButton = event.target.closest('[data-zc-toggle-task]');
      if (taskButton) { event.preventDefault(); event.stopPropagation(); toggleTask(node, taskButton.dataset.zcToggleTask); return; }
      const button = event.target.closest('[data-zc-up],[data-zc-down],[data-zc-remove]'); if (!button || busy.has(node.id)) return;
       const id = button.dataset.zcUp || button.dataset.zcDown || button.dataset.zcRemove, i = data.queue.findIndex(item => item.id === id); if (i < 0) return;
       if (button.dataset.zcRemove) { removeQueueItem(node, id); return; }
       else { const j = i + (button.dataset.zcUp ? -1 : 1); if (j >= 0 && j < data.queue.length) [data.queue[i], data.queue[j]] = [data.queue[j], data.queue[i]]; }
      save(); taskCards(node);
    });
    const previewModal = body.querySelector('[data-zc-preview-modal]');
    previewModal?.addEventListener('click', event => {
      if (event.target.closest('[data-zc-preview-close]')) { event.preventDefault(); closeTaskPreview(node); }
    });
    body.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !previewModal?.hidden) { event.preventDefault(); closeTaskPreview(node); }
    });
    body.querySelector('[data-zc-start]').addEventListener('click', () => startQueue(node));
    body.querySelector('[data-zc-stop]').addEventListener('click', () => stopController(node));
    body.addEventListener('mousedown', event => event.stopPropagation()); body.addEventListener('click', event => event.stopPropagation()); body.addEventListener('keydown', event => event.stopPropagation());
    let input = el.querySelector('.port.in'); if (!input) { input = document.createElement('div'); input.className = 'port in'; el.appendChild(input); }
    input.title = '连接一个或多个 TikTok 紫鸟手工任务节点'; input.onmousedown = event => { if (event.button === 0 && !event.shiftKey) callFn('startLink', [event, node.id, 'in']); };
    el.querySelectorAll('.port.out').forEach(port => port.remove()); taskCards(node);
    if (!initializedNodes.has(String(node.id))) {
      initializedNodes.add(String(node.id));
      const interrupted = data.queue.find(item => item.status === 'active');
      if (interrupted) {
        const source=allNodes().find(row=>String(row.id)===String(interrupted.source_node_id));
        if(source)invalidateForResume(source,interrupted.current_stage);
        interrupted.status = 'blocked';
        // A reload can occur between the last readback and persisting the
        // terminal status. Re-run the read-only stage checks even when
        // current_stage was already cleared.
        interrupted.resume_pending = true;
        interrupted.stop_requested = false;
        interrupted.message = '检测到页面重载前未完成的任务，正在自动恢复';
        activeController = null;
        save(); taskCards(node);
        if(canSchedule(data))scheduleAutoStart('interrupted-task',1200);
      }
      if(canSchedule(data))scheduleAutoStart('canvas-open',450);
    }
    if(canSchedule(data))scheduleAutoStart('node-render',450);
    callFn('refreshIcons'); return el;
  }
  function addNode(point) {
    const p = point || callFn('defaultPoint', [160, -250]) || { x: 0, y: 0 };
    return callFn('addNode', [{ id: `tkzcontrol_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`, type: TYPE, x: Number(p.x) || 0, y: Number(p.y) || 0, w: 560, h: 500, title: 'TikTok 紫鸟发布总控', tkZiniaoControl: { queue: [] } }]);
  }
  function patch(name, wrap) { if (patched.has(name) || !getFn(name)) return; const original = getFn(name); patched.add(name); replaceFn(name, wrap(original)); }
  function install() {
    patch('menuAdd', original => function (type) { if (type === TYPE) { callFn('closeCreateMenu'); return addNode(value('menuPoint')); } return original.apply(this, arguments); });
    patch('createNodeByType', original => function (type, point) { return type === TYPE ? addNode(point) : original.apply(this, arguments); });
    patch('defaultNodeSize', original => function (type) { return type === TYPE ? { w: 560, h: 500 } : original.apply(this, arguments); });
    patch('canConnect', original => function (fromId, toId) { const from = allNodes().find(item => String(item.id) === String(fromId)), to = allNodes().find(item => String(item.id) === String(toId)); if (to?.type === TYPE && PUBLISHER_TYPES.has(from?.type) && String(fromId) !== String(toId)) return true; return original.apply(this, arguments); });
    patch('linkCreateOptions', original => function (state) { const options = [...(original.apply(this, arguments) || [])], source = allNodes().find(item => String(item.id) === String(state?.originId)); if (state?.originKind === 'out' && PUBLISHER_TYPES.has(source?.type) && !options.some(option => option.type === TYPE)) options.push({ type: TYPE, label: 'TikTok 紫鸟发布总控', icon: 'list-ordered' }); return options; });
    patch('renderNode', original => function (node) { const el = original.apply(this, arguments); return node?.type === TYPE ? renderController(el, node) : el; });
    patch('render', original => function () { const result=original.apply(this,arguments); if(allNodes().some(node=>node?.type===TYPE))scheduleAutoStart('canvas-render',450); return result; });
    patch('openCanvas', original => function () { const result=original.apply(this,arguments); Promise.resolve(result).then(()=>{reconcileExistingNodes();scheduleAutoStart('canvas-opened',450);}).catch(()=>{}); return result; });
  }
  function mountButton() {
    const menu = document.getElementById('createMenu'); if (!menu || menu.querySelector('[data-zc-create]')) return;
    const button = document.createElement('button'); button.className = 'menu-btn'; button.type = 'button'; button.dataset.zcCreate = '1'; button.innerHTML = '<i data-lucide="list-ordered" class="w-4 h-4"></i><span>TikTok 紫鸟发布总控</span>';
    button.onclick = event => { event.preventDefault(); event.stopPropagation(); install(); callFn('closeCreateMenu'); addNode(value('menuPoint')); }; menu.prepend(button); callFn('refreshIcons', [menu]);
  }
  function startWatchdog() {
    if (watchdogTimer !== null) return;
    // Canvas restores its nodes and host hooks asynchronously. Keep an
    // idempotent low-frequency reconciliation so a late restore can mount
    // the controller and resume its queue without a manual click.
    watchdogTimer = setInterval(() => {
      try {
        install();
        mountButton();
        reconcileExistingNodes();
      } catch (_) {}
    }, 2000);
  }
  ext.testHooks={isRetryableStageError,recoveredStage,stagePayload,reconcileExistingNodes,isRunnableItem,scheduleTimestamp,scheduleState,scheduleDue,hasRunnableItem,classifyPublisherReadiness,executeStages,auditCanContinue,stagePost,uploadReadbackAction,RETRY_POLICY,tripRetryCircuit,resumeBlockedTask,stageLabel,formatElapsed,taskRetryCount,stageRetryCount,consumeRetryBudget,beginTaskRetry};
  ext.addTkZiniaoControlNode = addNode; ext.enqueueTkZiniaoTask=enqueue; ext.mountTkZiniaoControlNode = () => { install(); mountButton(); reconcileExistingNodes(); }; ext.mountTkZiniaoControlNode(); startElapsedTicker();
  let attempts = 0; const retry = setInterval(() => {
    ext.mountTkZiniaoControlNode();
    if (++attempts >= 30) { clearInterval(retry); startWatchdog(); }
  }, 400);
}());

