/* feng plugin group: background video clip (trim) tool for the canvas editor.
 *
 * Adds a hover toolbar (download + clip) to video previews:
 *   - output node video items (.output-img-wrap with video preview)
 *   - video node previews (.video-card)
 * The user enters split points (seconds), picks which segments to keep,
 * submits; a background task (services/video_clip_service.py) splits the
 * source with ffmpeg and appends each kept segment to the canvas output node.
 *
 * Only active on /static/canvas.html (injected by ext_bootstrap.py).
 */
(function () {
  if (window.__fengVideoClipInstalled) return;
  window.__fengVideoClipInstalled = true;

  const API = '/api/custom/video-clips';
  const MODAL_ID = 'fengClipModal';
  const POLL_MS = 2000;

  const i18n = {
    clipTitle: '裁切视频',
    clipHint: '输入切分点（秒，逗号分隔，如 0,5,8,12），将切成 0-5 / 5-8 / 8-12 段',
    splitLabel: '切分点（秒）',
    segmentsLabel: '保留片段（勾选要保留的）',
    preciseLabel: '精确裁切（帧级精度，较慢）',
    submit: '开始裁切',
    cancel: '取消',
    processing: '后台裁切中…',
    done: '裁切完成，已添加到画布输出节点',
    fail: '裁切失败',
    download: '下载',
    refresh: '刷新画布查看',
    again: '继续裁切',
    downloadTitle: '下载视频',
    clipToolTitle: '裁切视频',
    play: '播放',
    pause: '暂停',
    splitBtn: 'C 分隔',
    splitBtnTitle: '在当前时间打分隔点（快捷键 C）',
    undoBtn: '撤回 (Ctrl+Z)',
    undoBtnTitle: '撤销上一步操作（Ctrl+Z）',
    delSelBtn: '删除选中 (Del)',
    delSelBtnTitle: '删除/恢复选中片段',
    fullscreen: '全屏',
    restore: '还原',
    selHint: '点击时间轴片段选中；C 分隔 / Del 删除 / Ctrl+Z 撤回 / 空格播放暂停 / ←→ 逐帧 / 全屏按钮放大',
    selPrefix: '选中片段',
    loading: '正在加载视频…',
    keepEmpty: '请至少保留一个片段',
    waitLoad: '请等待视频加载完成。',
    deletedLabel: '已删',
  };

  const ICONS = {
    download: '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    scissors: '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg>',
  };

  let currentClipUrl = '';
  let currentNodeId = '';
  let clipKeyHandler = null;

  function canvasId() {
    try {
      return new URLSearchParams(window.location.search).get('id') || '';
    } catch (e) {
      return '';
    }
  }

  function fmt(seconds) {
    const s = Number(seconds) || 0;
    const m = Math.floor(s / 60);
    const r = Math.round((s - m * 60) * 10) / 10;
    return m > 0 ? `${m}m${r}s` : `${r}s`;
  }

  function mediaUrlOf(container) {
    const img = container.querySelector('img[data-preview-kind="video"]');
    if (img && img.dataset.url) return img.dataset.url;
    const video = container.querySelector('video[data-url]');
    if (video && video.dataset.url) return video.dataset.url;
    const url = container.dataset.outputUrl || container.dataset.url;
    return url || '';
  }

  function fileNameOf(url) {
    try {
      if (window.outputDownloadName) {
        const name = window.outputDownloadName(url);
        if (name) return name;
      }
    } catch (e) { /* ignore */ }
    const clean = String(url || '').split('?')[0];
    const name = clean.split('/').filter(Boolean).pop();
    return name ? decodeURIComponent(name) : 'video.mp4';
  }

  function downloadMedia(url) {
    try {
      if (window.downloadUrl) {
        window.downloadUrl(url, fileNameOf(url));
        return;
      }
    } catch (e) { /* fall through */ }
    const a = document.createElement('a');
    a.href = url;
    a.download = fileNameOf(url);
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function resolveNodeId(url) {
    try {
      const cid = canvasId();
      if (!cid) return '';
      const resp = await fetch(`/api/canvases/${encodeURIComponent(cid)}`, { cache: 'no-store' });
      const data = await resp.json().catch(() => ({}));
      // Official API returns {"canvas": {...}}; be tolerant of a bare canvas too.
      const canvas = data && data.canvas ? data.canvas : (data && Array.isArray(data.nodes) ? data : null);
      if (!canvas) return '';
      const nodes = canvas.nodes || [];
      const conns = canvas.connections || [];
      const out = nodes.find((n) =>
        n.type === 'output' &&
        (n.images || []).some((i) => (i && (i.url || i.path || i)) === url)
      );
      if (out) {
        const gen = conns.filter((c) => c.to === out.id).map((c) => c.from).filter(Boolean)[0];
        return gen || out.id;
      }
      const direct = nodes.find((n) =>
        n.url === url ||
        (n.generatedOutputs || []).some((i) => (i && (i.url || i.path || i)) === url)
      );
      return direct ? direct.id : '';
    } catch (e) {
      return '';
    }
  }

  /* ---------- hover toolbar ---------- */

  function ensureToolbar(container) {
    if (container.dataset.fengClipReady) return;
    // Only video blocks get the clip toolbar. Media-URL fallback (mediaUrlOf) alone
    // is not enough: image blocks always carry data-output-url and would be misjudged.
    const isVideo =
      container.classList.contains('video-card') ||
      !!container.querySelector('img[data-preview-kind="video"], video[data-url], .canvas-video-play, .output-video-badge');
    if (!isVideo) return;
    if (!mediaUrlOf(container)) return;
    container.dataset.fengClipReady = '1';
    if (container.classList.contains('feng-clip-host')) {
      // already transformed earlier in this render cycle
      container.removeAttribute('data-feng-clip-ready');
      return;
    }
    container.classList.add('feng-clip-host');
    const position = window.getComputedStyle(container).position;
    if (position === 'static') container.style.position = 'relative';

    const tools = document.createElement('div');
    tools.className = 'feng-clip-tools';
    // Only the clip (scissors) button lives here. The colleague ext's download
    // button at top:8px;left:8px is hidden by canvas-ext-download.js, so the
    // top-left corner is free: this toolbar sits at top:8px;left:8px, symmetric
    // with the download button (bottom-right) and close X (top-right).
    tools.innerHTML =
      `<button type="button" class="feng-clip-tool feng-clip-trigger" title="${i18n.clipToolTitle}" aria-label="${i18n.clipToolTitle}">${ICONS.scissors}</button>`;
    tools.addEventListener('click', (e) => {
      e.stopPropagation();
      const btn = e.target.closest('button');
      if (!btn) return;
      const url = mediaUrlOf(container);
      if (btn.classList.contains('feng-clip-trigger') && url) openClipModal(url);
    });
    container.appendChild(tools);
  }

  function scanForVideoPreviews() {
    // output node video items
    document.querySelectorAll('.output-img-wrap').forEach(ensureToolbar);
    // video node preview cards (skip ones already inside output wraps)
    document.querySelectorAll('.video-card').forEach((card) => {
      if (card.closest('.output-img-wrap')) return;
      ensureToolbar(card);
    });
  }

  /* ---------- clip modal ---------- */

  async function openClipModal(url) {
    closeClipModal();
    currentClipUrl = url || '';
    currentNodeId = await resolveNodeId(currentClipUrl);

    // 弹窗内状态（与规范第二节一致）
    const state = {
      url: currentClipUrl,
      duration: 0,
      splits: [],
      deleted: new Set(),
      selected: null,
      history: [],
      task: null,
      fps: 30,          // probe 后更新为真实帧率
      frame: 0,         // 当前帧号（仅显示用，currentTime*fps）
    };

    const modal = document.createElement('div');
    modal.id = MODAL_ID;
    modal.className = 'feng-clip-modal';
    modal.innerHTML = `
      <div class="feng-clip-panel">
        <div class="feng-clip-head">
          <strong>${i18n.clipTitle}</strong>
          <button type="button" class="feng-clip-close" title="${i18n.cancel}">×</button>
        </div>
        <div class="feng-clip-body">
          <div class="feng-clip-source">
            <video id="fengClipSource" src="${escapeAttr(currentClipUrl)}" controls preload="metadata"></video>
            <div class="feng-clip-resize-handle" title="拖动调整视频高度"></div>
          </div>
          <div class="feng-clip-toolrow">
            <span id="fengClipClock" class="feng-clip-clock">00:00.0</span>
            <button type="button" id="fengClipPlay" class="feng-clip-btn">${i18n.play}</button>
            <button type="button" id="fengClipSplit" class="feng-clip-btn feng-clip-btn-primary" title="${i18n.splitBtnTitle}">${i18n.splitBtn}</button>
            <button type="button" id="fengClipUndo" class="feng-clip-btn" title="${i18n.undoBtnTitle}">${i18n.undoBtn}</button>
            <button type="button" id="fengClipFullscreen" class="feng-clip-btn" title="全屏/还原">${i18n.fullscreen}</button>
          </div>
          <div id="fengClipTimeline" class="feng-clip-timeline"><div class="feng-clip-tl-empty">${i18n.loading}</div></div>
          <div class="feng-clip-selrow">
            <span id="fengClipSelInfo" class="feng-clip-selinfo feng-clip-sel-hint">${i18n.selHint}</span>
            <button type="button" id="fengClipDelSel" class="feng-clip-btn" title="${i18n.delSelBtnTitle}" disabled>${i18n.delSelBtn}</button>
          </div>
          <div class="feng-clip-row feng-clip-precise">
            <label><input id="fengClipPrecise" type="checkbox" /> ${i18n.preciseLabel}</label>
          </div>
          <div id="fengClipStatus" class="feng-clip-status"></div>
        </div>
        <div class="feng-clip-foot">
          <button type="button" class="feng-clip-cancel">${i18n.cancel}</button>
          <button type="button" class="feng-clip-submit">${i18n.submit}</button>
        </div>
      </div>`;
    document.body.appendChild(modal);

    const source = modal.querySelector('#fengClipSource');
    const sourceBox = modal.querySelector('.feng-clip-source');
    const resizeHandle = modal.querySelector('.feng-clip-resize-handle');
    const clockEl = modal.querySelector('#fengClipClock');
    const playBtn = modal.querySelector('#fengClipPlay');
    const splitBtn = modal.querySelector('#fengClipSplit');
    const undoBtn = modal.querySelector('#fengClipUndo');
    const timeline = modal.querySelector('#fengClipTimeline');
    const selInfo = modal.querySelector('#fengClipSelInfo');
    const delSelBtn = modal.querySelector('#fengClipDelSel');
    const preciseInput = modal.querySelector('#fengClipPrecise');
    const statusBox = modal.querySelector('#fengClipStatus');
    const submitBtn = modal.querySelector('.feng-clip-submit');
    const cancelBtn = modal.querySelector('.feng-clip-cancel');

    /* ---------- helpers ---------- */

    // 播放器时钟：分:秒.百分位 + 帧号，如 00:12.34 · 帧 371 (30fps)
    function clockT(seconds, fps) {
      const s = Math.max(0, Number(seconds) || 0);
      const m = Math.floor(s / 60);
      const r = s - m * 60;
      let text = `${String(m).padStart(2, '0')}:${r.toFixed(2).padStart(5, '0')}`;
      if (Number(fps) > 0) {
        state.frame = Math.round(s * fps);
        text += ` · 帧 ${state.frame} (${fps}fps)`;
      }
      return text;
    }

    function renderClock() {
      clockEl.textContent = clockT(source.currentTime, state.fps);
    }

    // 选择信息行：分:秒.十分之一，分钟不补零，如 0:03.0–0:07.5
    function clockShort(seconds) {
      const s = Math.max(0, Number(seconds) || 0);
      const m = Math.floor(s / 60);
      const r = s - m * 60;
      return `${m}:${r.toFixed(1).padStart(4, '0')}`;
    }

    function bounds() {
      return [0, ...state.splits, state.duration];
    }

    function pushHistory(entry) {
      state.history.push(entry);
      if (state.history.length > 50) state.history.shift(); // 历史栈上限 50
    }

    function playheadEl() {
      return timeline.querySelector('.feng-clip-playhead');
    }

    function updatePlayhead() {
      const p = playheadEl();
      if (!p) return;
      const dur = state.duration;
      if (!dur || !isFinite(dur) || dur <= 0) {
        p.style.display = 'none';
        return;
      }
      const t = Math.min(Math.max(source.currentTime || 0, 0), dur);
      p.style.display = 'block';
      p.style.left = `${(t / dur) * 100}%`;
    }

    function renderTimeline() {
      const dur = state.duration;
      if (!dur || !isFinite(dur) || dur <= 0) {
        timeline.innerHTML = `<div class="feng-clip-tl-empty">${i18n.loading}</div>`;
        return;
      }
      const b = bounds();
      const html = b.slice(0, -1).map((start, i) => {
        const end = b[i + 1];
        const deleted = state.deleted.has(i);
        const selected = state.selected === i;
        const left = ((start / dur) * 100).toFixed(3);
        const rawW = ((end - start) / dur) * 100;
        const w = (i < b.length - 2 ? Math.max(rawW - 2, 0) : rawW).toFixed(3);
        const cls = ['feng-clip-seg-block'];
        if (deleted) cls.push('is-deleted');
        if (selected) cls.push('is-selected');
        const label = deleted
          ? `<span>${i18n.deletedLabel}</span>`
          : `<span>${i + 1} · ${fmt(end - start)}</span>`;
        return `<div class="${cls.join(' ')}" data-i="${i}" style="left:${left}%;width:${w}%" title="片段 ${i + 1}：${clockShort(start)}–${clockShort(end)}">${label}</div>`;
      }).join('');
      timeline.innerHTML = html + `<div class="feng-clip-playhead"></div>`;
      updatePlayhead();
    }

    function renderSelectionInfo() {
      const b = bounds();
      if (state.selected === null || !state.duration || !b[state.selected + 1]) {
        selInfo.className = 'feng-clip-selinfo feng-clip-sel-hint';
        selInfo.textContent = i18n.selHint;
        delSelBtn.disabled = true;
        return;
      }
      const i = state.selected;
      selInfo.className = 'feng-clip-selinfo';
      selInfo.textContent = `${i18n.selPrefix} ${i + 1}（${clockShort(b[i])}–${clockShort(b[i + 1])}）`;
      delSelBtn.disabled = false;
    }

    /* ---------- 操作（规范第三节映射表） ---------- */

    function splitAt(t) {
      const dur = state.duration;
      if (!dur || !isFinite(dur) || dur <= 0) return;
      t = Number(t) || 0;
      if (t <= 0.2 || t >= dur - 0.2) return;          // 边界忽略
      if (state.splits.some((s) => Math.abs(s - t) < 0.05)) return; // ±0.05s 去重
      let p = state.splits.length;
      for (let i = 0; i < state.splits.length; i++) {
        if (state.splits[i] > t) { p = i; break; }
      }
      state.splits.splice(p, 0, t);
      // 段索引重映射：旧段 p 被拆为 p、p+1（父段已删则两半继承删除），其后索引 +1
      const nd = new Set();
      state.deleted.forEach((i) => {
        if (i < p) nd.add(i);
        else if (i === p) { nd.add(p); nd.add(p + 1); }
        else nd.add(i + 1);
      });
      state.deleted = nd;
      state.selected = null;
      pushHistory({ type: 'split', time: t });
      renderTimeline();
      renderSelectionInfo();
    }

    function toggleDeleteSelected() {
      if (state.selected === null) return;
      const i = state.selected;
      if (state.deleted.has(i)) state.deleted.delete(i);
      else state.deleted.add(i);
      pushHistory({ type: 'toggleDelete', i });
      renderTimeline();
      renderSelectionInfo();
    }

    function undo() {
      if (!state.history.length) return;
      const act = state.history.pop();
      if (act.type === 'split') {
        const p = state.splits.indexOf(act.time);
        if (p >= 0) {
          state.splits.splice(p, 1);
          // 反向合并：p、p+1 合并回 p（任一半已删则父段删除），其后索引 -1
          const nd = new Set();
          state.deleted.forEach((i) => {
            if (i < p) nd.add(i);
            else if (i === p || i === p + 1) nd.add(p);
            else nd.add(i - 1);
          });
          state.deleted = nd;
        }
      } else if (act.type === 'toggleDelete') {
        const i = act.i;
        if (state.deleted.has(i)) state.deleted.delete(i);
        else state.deleted.add(i);
      }
      state.selected = null;
      renderTimeline();
      renderSelectionInfo();
    }

    function updatePlayBtn() {
      playBtn.textContent = source.paused ? i18n.play : i18n.pause;
    }

    /* ---------- 视频事件 ---------- */

    source.addEventListener('loadedmetadata', () => {
      const d = source.duration;
      if (d && isFinite(d) && d > 0) {
        state.duration = d;
        renderTimeline();
        renderSelectionInfo();
      }
    });
    source.addEventListener('timeupdate', () => {
      renderClock();
      updatePlayhead();
    });
    source.addEventListener('play', updatePlayBtn);
    source.addEventListener('pause', updatePlayBtn);
    source.addEventListener('ended', updatePlayBtn);
    updatePlayBtn();

    // 打开弹窗时异步探测真实帧率（spec 2.2）；失败保持默认 30fps
    fetch(`/api/custom/video-clips/probe?url=${encodeURIComponent(currentClipUrl)}`, { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => {
        if (d && d.ok && Number(d.fps) > 0) {
          state.fps = Number(d.fps);
          renderClock();
        }
      })
      .catch(() => {});

    /* ---------- 按钮 ---------- */

    playBtn.addEventListener('click', () => {
      if (source.paused) source.play().catch(() => {});
      else source.pause();
    });
    splitBtn.addEventListener('click', () => splitAt(source.currentTime));
    undoBtn.addEventListener('click', undo);
    delSelBtn.addEventListener('click', toggleDeleteSelected);
    const fsBtn = modal.querySelector('#fengClipFullscreen');
    fsBtn.addEventListener('click', () => {
      const panel = modal.querySelector('.feng-clip-panel');
      const active = panel.classList.toggle('is-fullscreen');
      fsBtn.textContent = active ? i18n.restore : i18n.fullscreen;
      renderTimeline();
    });
    cancelBtn.addEventListener('click', closeClipModal);
    modal.querySelector('.feng-clip-close').addEventListener('click', closeClipModal);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeClipModal(); });

    // 点击时间轴任意位置 seek（像播放器进度条），并选中该时间点所在片段
    timeline.addEventListener('click', (e) => {
      const dur = state.duration;
      if (!dur || !isFinite(dur) || dur <= 0) return;
      const rect = timeline.getBoundingClientRect();
      if (!rect.width) return;
      const ratio = Math.min(Math.max((e.clientX - rect.left) / rect.width, 0), 1);
      const t = ratio * dur;
      source.currentTime = t; // seek：timeupdate 自动更新播放头与时钟
      const b = bounds();
      for (let i = 0; i < b.length - 1; i++) {
        if (t >= b[i] - 1e-6 && t <= b[i + 1] + 1e-6) {
          state.selected = i;
          if (state.deleted.has(i)) {
            // 点击灰色（已删）片段直接恢复
            state.deleted.delete(i);
            pushHistory({ type: 'toggleDelete', i });
          }
          break;
        }
      }
      renderTimeline();
      renderSelectionInfo();
    });

    /* ---------- 视频区域拖拽调高 ---------- */

    let dragState = null;
    resizeHandle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const panel = modal.querySelector('.feng-clip-panel');
      const fullscreen = panel.classList.contains('is-fullscreen');
      const maxH = Math.min(700, window.innerHeight * (fullscreen ? 0.85 : 0.7));
      dragState = { startY: e.clientY, startH: sourceBox.offsetHeight || 280, maxH };
      try { resizeHandle.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    });
    const onResizeMove = (e) => {
      if (!dragState) return;
      const h = Math.min(Math.max(dragState.startH + (e.clientY - dragState.startY), 120), dragState.maxH);
      sourceBox.style.height = `${h}px`;
    };
    const onResizeEnd = () => { dragState = null; };
    window.addEventListener('pointermove', onResizeMove);
    window.addEventListener('pointerup', onResizeEnd);
    window.addEventListener('pointercancel', onResizeEnd);

    submitBtn.addEventListener('click', () => {
      const dur = state.duration;
      if (!dur || !isFinite(dur) || dur <= 0) {
        statusBox.textContent = i18n.waitLoad;
        return;
      }
      // 提交协议（规范第四节）：bounds=[0,...splits,duration]；keep=未删除段索引
      const b = bounds();
      const keep = [];
      for (let i = 0; i < b.length - 1; i++) {
        if (!state.deleted.has(i)) keep.push(i);
      }
      if (!keep.length) {
        statusBox.textContent = i18n.keepEmpty; // 请至少保留一个片段
        return;
      }
      const payload = {
        source_url: state.url,
        split_points: b,
        keep_indices: keep,
        precise: preciseInput.checked,
        canvas_id: canvasId(),
        node_id: currentNodeId,
      };
      if (!payload.canvas_id || !payload.node_id) {
        statusBox.textContent = '提示：未定位到画布源节点，本次只生成片段文件、不回写画布。';
      }
      submitTask(payload, statusBox, submitBtn);
    });

    /* ---------- 键盘（弹窗打开挂载，关闭移除；input/textarea 忽略） ---------- */

    const onKeydown = (e) => {
      const el = e.target;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
      if ((e.key === 'c' || e.key === 'C') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        splitAt(source.currentTime);
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        toggleDeleteSelected();
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        undo();
      } else if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault(); // 空格：播放/暂停（防页面滚动）
        if (source.paused) source.play().catch(() => {});
        else source.pause();
      } else if (e.key === 'ArrowLeft' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault(); // ←：后退一帧（暂停）
        source.pause();
        source.currentTime = Math.max(0, source.currentTime - 1 / state.fps);
      } else if (e.key === 'ArrowRight' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault(); // →：前进一帧（暂停）
        source.pause();
        source.currentTime = Math.min(state.duration, source.currentTime + 1 / state.fps);
      }
    };
    clipKeyHandler = onKeydown;
    window.addEventListener('keydown', onKeydown);

    renderTimeline();
    renderSelectionInfo();
  }

  function closeClipModal() {
    if (clipKeyHandler) {
      window.removeEventListener('keydown', clipKeyHandler);
      clipKeyHandler = null;
    }
    const modal = document.getElementById(MODAL_ID);
    if (modal) {
      const v = modal.querySelector('video');
      if (v) v.pause();
      modal.remove();
    }
  }

  /* ---------- task submit & poll ---------- */

  async function submitTask(payload, statusBox, submitBtn) {
    submitBtn.disabled = true;
    statusBox.textContent = '提交中…';
    try {
      const resp = await fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        cache: 'no-store',
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.ok === false) {
        throw new Error(data.error || data.detail || '提交失败');
      }
      pollTask(data.task_id, statusBox, submitBtn);
    } catch (err) {
      statusBox.textContent = i18n.fail + '：' + (err.message || err);
      submitBtn.disabled = false;
    }
  }

  function pollTask(taskId, statusBox, submitBtn) {
    let cancelled = false;
    const modal = document.getElementById(MODAL_ID);
    if (modal) {
      const cancelBtn = modal.querySelector('.feng-clip-cancel');
      if (cancelBtn) cancelBtn.addEventListener('click', () => { cancelled = true; });
    }

    const tick = async () => {
      if (cancelled || !document.getElementById(MODAL_ID)) return;
      statusBox.textContent = i18n.processing;
      try {
        const resp = await fetch(`${API}/${taskId}`, { cache: 'no-store' });
        const data = await resp.json().catch(() => ({}));
        if (data.ok === false) {
          statusBox.textContent = i18n.fail + '：' + (data.error || '任务不存在');
          if (submitBtn) submitBtn.disabled = false;
          return;
        }
        if (data.status === 'succeeded') {
          showResult(data.segments || [], statusBox);
          return;
        }
        if (data.status === 'failed') {
          statusBox.textContent = i18n.fail + '：' + (data.error || '未知错误');
          if (submitBtn) submitBtn.disabled = false;
          return;
        }
        setTimeout(tick, POLL_MS);
      } catch (err) {
        statusBox.textContent = '轮询出错：' + (err.message || err);
        setTimeout(tick, POLL_MS);
      }
    };
    setTimeout(tick, 800);
  }

  function showResult(segments, statusBox) {
    if (!segments || !segments.length) {
      statusBox.textContent = i18n.fail + '：没有生成任何片段';
      return;
    }
    const items = segments.map((seg) => `
      <div class="feng-clip-result">
        <video src="${escapeAttr(seg.url)}" controls preload="metadata"></video>
        <div class="feng-clip-result-meta">
          <span>片段 ${seg.seq}（${fmt(seg.start)} – ${fmt(seg.end)}）</span>
          <a href="${escapeAttr(seg.url)}" download>${i18n.download}</a>
        </div>
      </div>`).join('');
    statusBox.innerHTML = `
      <div class="feng-clip-done">${i18n.done}（${segments.length} 段）</div>
      ${items}
      <div class="feng-clip-actions">
        <button type="button" class="feng-clip-refresh">${i18n.refresh}</button>
        <button type="button" class="feng-clip-again">${i18n.again}</button>
      </div>`;
    const refreshBtn = statusBox.querySelector('.feng-clip-refresh');
    const againBtn = statusBox.querySelector('.feng-clip-again');
    if (refreshBtn) refreshBtn.addEventListener('click', () => window.location.reload());
    if (againBtn) againBtn.addEventListener('click', () => openClipModal(currentClipUrl));
  }

  /* ---------- boot ---------- */

  function boot() {
    const root = document.getElementById('nodes');
    if (!root) return false;
    if (!window.__fengClipObserver) {
      window.__fengClipObserver = new MutationObserver(() => scanForVideoPreviews());
      window.__fengClipObserver.observe(root, { childList: true, subtree: true });
    }
    scanForVideoPreviews();
    return true;
  }

  const style = document.createElement('style');
  style.textContent = `
    .feng-clip-tools{position:absolute;top:8px;left:8px;display:flex;flex-direction:column;gap:6px;opacity:0;transition:opacity .15s ease;z-index:20;pointer-events:none}
    .feng-clip-host:hover .feng-clip-tools{opacity:1;pointer-events:auto}
    .feng-clip-tool{width:30px;height:30px;border-radius:50%;background:rgba(15,23,42,.72);color:#fff;border:none;cursor:pointer;display:flex;align-items:center;justify-content:center;box-shadow:0 1px 4px rgba(0,0,0,.35);padding:0;transition:background .15s ease}
    .feng-clip-tool:hover{background:#4f8cff}
    .feng-clip-tool svg{display:block}
    .feng-clip-modal{position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;font-family:inherit}
    .feng-clip-panel{width:min(680px,92vw);max-height:88vh;background:#fff;color:#1f2430;border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.35);display:flex;flex-direction:column;overflow:hidden}
    .feng-clip-head{display:flex;align-items:center;justify-content:space-between;padding:12px 16px;border-bottom:1px solid #e5e7eb;font-size:15px}
    .feng-clip-close{background:none;border:none;font-size:20px;line-height:1;cursor:pointer;color:#6b7280;padding:4px 8px}
    .feng-clip-body{padding:14px 16px;overflow-y:auto;display:flex;flex-direction:column;gap:12px}
    .feng-clip-source{position:relative;width:100%;height:280px;background:#000;border-radius:8px;overflow:hidden;flex:none}
    .feng-clip-source video{display:block;width:100%;height:100%;max-height:100%;object-fit:contain;background:#000}
    .feng-clip-resize-handle{position:absolute;left:0;right:0;bottom:0;height:10px;z-index:5;cursor:ns-resize;background:rgba(15,23,42,.45);display:flex;align-items:center;justify-content:center;touch-action:none;transition:background .15s ease}
    .feng-clip-resize-handle::before{content:"";width:44px;height:3px;border-radius:2px;background:rgba(255,255,255,.5)}
    .feng-clip-resize-handle:hover{background:rgba(79,140,255,.6)}
    .feng-clip-resize-handle:hover::before{background:#fff}
    .feng-clip-row{display:flex;flex-direction:column;gap:6px;font-size:13px}
    .feng-clip-hint{color:#6b7280;font-size:12px}
    .feng-clip-row input[type=text]{padding:7px 10px;border:1px solid #d1d5db;border-radius:6px;font-size:14px}
    .feng-clip-segments{display:flex;flex-direction:column;gap:6px;max-height:180px;overflow-y:auto}
    .feng-clip-seg{display:flex;align-items:center;gap:8px;padding:6px 8px;border:1px solid #e5e7eb;border-radius:6px;cursor:pointer}
    .feng-clip-seg:hover{background:#f3f4f6}
    .feng-clip-empty{color:#9ca3af;font-size:12px;padding:4px 0}
    .feng-clip-precise label{display:flex;align-items:center;gap:6px;cursor:pointer}
    .feng-clip-status{font-size:13px;color:#374151;min-height:20px}
    .feng-clip-done{color:#059669;font-weight:600;margin-bottom:8px}
    .feng-clip-result{display:flex;flex-direction:column;gap:6px;margin-bottom:10px}
    .feng-clip-result video{width:100%;max-height:200px;background:#000;border-radius:8px}
    .feng-clip-result-meta{display:flex;justify-content:space-between;align-items:center;font-size:12px;color:#4b5563}
    .feng-clip-result-meta a{color:#4f8cff;text-decoration:none}
    .feng-clip-actions{display:flex;gap:8px;margin-top:6px}
    .feng-clip-actions button{padding:7px 14px;border-radius:6px;border:1px solid #d1d5db;background:#fff;cursor:pointer;font-size:13px}
    .feng-clip-actions button.feng-clip-refresh{background:#4f8cff;border-color:#4f8cff;color:#fff}
    .feng-clip-foot{display:flex;justify-content:flex-end;gap:8px;padding:12px 16px;border-top:1px solid #e5e7eb}
    .feng-clip-foot button{padding:8px 16px;border-radius:6px;border:1px solid #d1d5db;background:#fff;cursor:pointer;font-size:13px}
    .feng-clip-foot .feng-clip-submit{background:#4f8cff;border-color:#4f8cff;color:#fff}
    .feng-clip-foot .feng-clip-submit:disabled{opacity:.6;cursor:not-allowed}
    /* ---- 剪辑器式编辑器（规范第五、六节） ---- */
    .feng-clip-toolrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    .feng-clip-clock{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:18px;font-weight:600;color:#1f2430;min-width:88px;white-space:nowrap}
    .feng-clip-btn{padding:6px 12px;border:1px solid #d1d5db;border-radius:6px;background:#fff;color:#1f2430;cursor:pointer;font-size:13px;line-height:1.5;transition:background .15s ease}
    .feng-clip-btn:hover{background:#f3f4f6}
    .feng-clip-btn:disabled{opacity:.5;cursor:not-allowed}
    .feng-clip-btn-primary{background:#4f8cff;border-color:#4f8cff;color:#fff}
    .feng-clip-btn-primary:hover{background:#3b78e6}
    .feng-clip-timeline{position:relative;height:48px;background:#141a2a;border:1px solid #2a3245;border-radius:8px;overflow:hidden;flex:none;cursor:pointer}
    .feng-clip-tl-empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#9ca3af;font-size:12px}
    .feng-clip-seg-block{position:absolute;top:4px;bottom:4px;border-radius:6px;display:flex;align-items:center;justify-content:center;cursor:pointer;box-sizing:border-box;background:linear-gradient(180deg,#6a9bff,#4f8cff);color:#fff;font-size:11px;text-shadow:0 1px 2px rgba(0,0,0,.35);white-space:nowrap;overflow:hidden;padding:0 4px;user-select:none}
    .feng-clip-seg-block:hover{filter:brightness(1.08)}
    .feng-clip-seg-block.is-deleted{background:repeating-linear-gradient(45deg,rgba(255,255,255,.07) 0 6px,rgba(255,255,255,0) 6px 12px),#5b6472;color:#c7cdd8;text-shadow:none}
    .feng-clip-seg-block.is-selected{outline:2px solid #fff;outline-offset:-2px;box-shadow:0 0 0 3px rgba(79,140,255,.9),0 2px 10px rgba(0,0,0,.4);z-index:2}
    .feng-clip-seg-block.is-deleted.is-selected{box-shadow:0 0 0 3px rgba(255,255,255,.85),0 2px 10px rgba(0,0,0,.4)}
    .feng-clip-playhead{position:absolute;top:0;bottom:0;width:2px;background:#fff;box-shadow:0 0 5px rgba(255,255,255,.95);z-index:3;pointer-events:none;display:none}
    .feng-clip-playhead::before{content:"";position:absolute;top:-1px;left:50%;transform:translateX(-50%);border:5px solid transparent;border-bottom:none;border-top-color:#fff}
    .feng-clip-selrow{display:flex;align-items:center;gap:10px;font-size:13px;flex-wrap:wrap}
    .feng-clip-selinfo{color:#1f2430;font-weight:500}
    .feng-clip-sel-hint{color:#9ca3af;font-weight:400}
    /* ---- 全屏模式（增强 spec 2.5） ---- */
    .feng-clip-panel.is-fullscreen{width:100vw;height:100vh;max-height:100vh;border-radius:0}
    .feng-clip-panel.is-fullscreen .feng-clip-source{max-height:85vh}
    .feng-clip-panel.is-fullscreen .feng-clip-body{overflow:hidden}
    .feng-clip-panel.is-fullscreen .feng-clip-timeline{height:64px}
    .feng-clip-panel.is-fullscreen .feng-clip-clock{font-size:22px}
  `;
  document.head.appendChild(style);

  const timers = [300, 800, 1500, 3000];
  let idx = 0;
  const tryBoot = () => {
    if (boot()) return;
    if (idx < timers.length) setTimeout(tryBoot, timers[idx++]);
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', tryBoot);
  } else {
    tryBoot();
  }
})();
