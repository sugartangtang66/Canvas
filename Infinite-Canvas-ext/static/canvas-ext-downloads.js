(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.downloadsInstalled) return;
  ext.downloadsInstalled = true;

  const SETTINGS_API = '/api/custom/canvas/download-settings';
  const DOWNLOAD_API = '/api/custom/canvas/download-selected';
  const BROWSER_FILE_API = '/api/custom/canvas/download-file';
  const STYLE_ID = 'canvasExtDownloadsStyle';
  const PANEL_ID = 'canvasExtDownloadSettingsPanel';
  const NOTICE_ID = 'canvasExtDownloadNotice';
  const BROWSER_DIR_DB = 'canvas-ext-download-handles';
  const BROWSER_DIR_STORE = 'handles';
  const BROWSER_DIR_KEY = 'default';
  const BROWSER_DIR_LABEL_KEY = 'canvas-ext-download-dir-label';
  const LEGACY_BROWSER_RECORD_NAME = '.canvas-ext-download-record.json';
  const MIN_BUSY_MS = 1800;
  const DONE_HOLD_MS = 1400;

  const state = {
    settings: null,
    loadingSettings: false,
    downloading: false,
    busyStartedAt: 0,
    mountedObserver: null,
    browserDirHandle: null,
    browserDirLabel: null
  };

  function byId(id){
    return document.getElementById(id);
  }

  function toast(message){
    const text = String(message || '');
    try {
      if(typeof window.toast === 'function') window.toast(text);
      else if(typeof window.setStatus === 'function') window.setStatus(text);
      else console.log('[canvas-ext]', text);
    } catch(_err) {
      console.log('[canvas-ext]', text);
    }
  }

  function injectStyle(){
    if(byId(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .canvas-ext-download-settings-btn {
        min-width:34px;
      }
      .canvas-ext-download-busy {
        opacity:.56 !important;
        cursor:wait !important;
        pointer-events:none !important;
        filter:saturate(.72);
      }
      .canvas-ext-download-busy i,
      .canvas-ext-download-busy svg {
        animation:canvas-ext-download-spin .85s linear infinite;
      }
      .canvas-ext-download-done {
        opacity:.72 !important;
      }
      @keyframes canvas-ext-download-spin {
        to { transform:rotate(360deg); }
      }
      #${NOTICE_ID} {
        position:fixed;
        right:22px;
        bottom:92px;
        z-index:10060;
        max-width:min(460px, calc(100vw - 36px));
        display:none;
        border:1px solid rgba(34, 197, 94, .28);
        border-radius:8px;
        background:rgba(240, 253, 244, .96);
        color:#14532d;
        box-shadow:0 18px 50px rgba(15, 23, 42, .18);
        padding:12px 14px;
        font-size:12px;
        line-height:1.55;
        font-weight:800;
      }
      #${NOTICE_ID}.show {
        display:block;
        animation:canvas-ext-download-pop .16s ease-out;
      }
      #${NOTICE_ID}.warn {
        border-color:rgba(245, 158, 11, .34);
        background:rgba(255, 251, 235, .97);
        color:#78350f;
      }
      #${NOTICE_ID}.error {
        border-color:rgba(248, 113, 113, .36);
        background:rgba(254, 242, 242, .97);
        color:#7f1d1d;
      }
      #${NOTICE_ID} .canvas-ext-download-notice-title {
        font-size:13px;
        color:inherit;
      }
      #${NOTICE_ID} .canvas-ext-download-notice-path {
        margin-top:4px;
        color:rgba(20, 83, 45, .78);
        font-size:11px;
        word-break:break-all;
        font-weight:700;
      }
      #${NOTICE_ID}.warn .canvas-ext-download-notice-path {
        color:rgba(120, 53, 15, .78);
      }
      #${NOTICE_ID}.error .canvas-ext-download-notice-path {
        color:rgba(127, 29, 29, .78);
      }
      @keyframes canvas-ext-download-pop {
        from { transform:translateY(8px); opacity:0; }
        to { transform:translateY(0); opacity:1; }
      }
      #${PANEL_ID} {
        position:fixed;
        inset:0;
        z-index:10040;
        display:none;
        align-items:center;
        justify-content:center;
        padding:18px;
        background:rgba(15, 23, 42, .36);
      }
      #${PANEL_ID}.open {
        display:flex;
      }
      #${PANEL_ID} .canvas-ext-download-panel {
        width:min(620px, calc(100vw - 32px));
        border:1px solid rgba(148, 163, 184, .38);
        border-radius:8px;
        background:var(--card-solid, #fff);
        color:var(--text, #111827);
        box-shadow:0 24px 72px rgba(15, 23, 42, .28);
        padding:16px;
      }
      #${PANEL_ID} .canvas-ext-download-head {
        display:flex;
        align-items:flex-start;
        justify-content:space-between;
        gap:12px;
        margin-bottom:14px;
      }
      #${PANEL_ID} .canvas-ext-download-title {
        font-size:15px;
        font-weight:900;
      }
      #${PANEL_ID} .canvas-ext-download-sub {
        margin-top:5px;
        color:var(--muted, #64748b);
        font-size:12px;
        line-height:1.5;
      }
      #${PANEL_ID} .canvas-ext-download-close {
        width:32px;
        height:32px;
        border-radius:8px;
        border:1px solid rgba(148, 163, 184, .38);
        background:rgba(248, 250, 252, .92);
        color:inherit;
        display:inline-flex;
        align-items:center;
        justify-content:center;
      }
      #${PANEL_ID} label {
        display:flex;
        flex-direction:column;
        gap:7px;
        color:var(--muted, #64748b);
        font-size:11px;
        font-weight:800;
      }
      #${PANEL_ID} .canvas-ext-download-path-row {
        display:flex;
        align-items:center;
        gap:8px;
      }
      #${PANEL_ID} .canvas-ext-download-path-display {
        flex:1 1 auto;
        min-width:0;
        color:var(--text, #111827);
        font-size:12px;
        font-weight:800;
        line-height:1.45;
        display:flex;
        align-items:center;
        gap:7px;
        min-height:34px;
        padding:0 10px;
        border-radius:8px;
        background:rgba(15, 23, 42, .04);
        overflow:hidden;
        user-select:text;
      }
      #${PANEL_ID} .canvas-ext-download-path-display i,
      #${PANEL_ID} .canvas-ext-download-path-display svg {
        flex:0 0 auto;
        color:var(--muted, #64748b);
      }
      #${PANEL_ID} .canvas-ext-download-path-text {
        min-width:0;
        overflow:hidden;
        text-overflow:ellipsis;
        white-space:nowrap;
      }
      #${PANEL_ID} .canvas-ext-download-path-row button {
        flex:0 0 auto;
      }
      #${PANEL_ID} .canvas-ext-browser-download-box {
        margin-top:12px;
        border:1px solid rgba(59, 130, 246, .22);
        border-radius:8px;
        background:rgba(239, 246, 255, .68);
        padding:10px;
      }
      #${PANEL_ID} .canvas-ext-browser-download-row {
        display:flex;
        align-items:center;
        gap:8px;
        justify-content:space-between;
      }
      #${PANEL_ID} .canvas-ext-browser-download-text {
        color:var(--muted, #64748b);
        font-size:11px;
        line-height:1.45;
        font-weight:700;
      }
      #${PANEL_ID} .canvas-ext-download-path-hint {
        margin-top:8px;
      }
      #${PANEL_ID} .canvas-ext-download-actions {
        display:flex;
        align-items:center;
        gap:8px;
        justify-content:flex-end;
        margin-top:14px;
      }
      #${PANEL_ID} .canvas-ext-download-status {
        margin-right:auto;
        color:var(--muted, #64748b);
        font-size:11px;
        font-weight:700;
      }
      html.theme-dark .canvas-ext-download-settings-btn,
      body.theme-dark .canvas-ext-download-settings-btn,
      html.studio-theme-dark .canvas-ext-download-settings-btn,
      body.studio-theme-dark .canvas-ext-download-settings-btn {
        background:var(--soft, rgba(30, 41, 59, .92)) !important;
        color:var(--text, #e5e7eb) !important;
        border-color:var(--line, rgba(148, 163, 184, .32)) !important;
      }
      html.theme-dark #${NOTICE_ID},
      body.theme-dark #${NOTICE_ID},
      html.studio-theme-dark #${NOTICE_ID},
      body.studio-theme-dark #${NOTICE_ID} {
        border-color:rgba(74, 222, 128, .32);
        background:rgba(20, 83, 45, .96);
        color:#dcfce7;
        box-shadow:0 18px 50px rgba(0, 0, 0, .42);
      }
      html.theme-dark #${NOTICE_ID} .canvas-ext-download-notice-path,
      body.theme-dark #${NOTICE_ID} .canvas-ext-download-notice-path,
      html.studio-theme-dark #${NOTICE_ID} .canvas-ext-download-notice-path,
      body.studio-theme-dark #${NOTICE_ID} .canvas-ext-download-notice-path {
        color:rgba(187, 247, 208, .88);
      }
      html.theme-dark #${NOTICE_ID}.warn,
      body.theme-dark #${NOTICE_ID}.warn,
      html.studio-theme-dark #${NOTICE_ID}.warn,
      body.studio-theme-dark #${NOTICE_ID}.warn {
        border-color:rgba(251, 191, 36, .38);
        background:rgba(120, 53, 15, .96);
        color:#fef3c7;
      }
      html.theme-dark #${NOTICE_ID}.warn .canvas-ext-download-notice-path,
      body.theme-dark #${NOTICE_ID}.warn .canvas-ext-download-notice-path,
      html.studio-theme-dark #${NOTICE_ID}.warn .canvas-ext-download-notice-path,
      body.studio-theme-dark #${NOTICE_ID}.warn .canvas-ext-download-notice-path {
        color:rgba(254, 243, 199, .86);
      }
      html.theme-dark #${NOTICE_ID}.error,
      body.theme-dark #${NOTICE_ID}.error,
      html.studio-theme-dark #${NOTICE_ID}.error,
      body.studio-theme-dark #${NOTICE_ID}.error {
        border-color:rgba(248, 113, 113, .42);
        background:rgba(127, 29, 29, .96);
        color:#fee2e2;
      }
      html.theme-dark #${NOTICE_ID}.error .canvas-ext-download-notice-path,
      body.theme-dark #${NOTICE_ID}.error .canvas-ext-download-notice-path,
      html.studio-theme-dark #${NOTICE_ID}.error .canvas-ext-download-notice-path,
      body.studio-theme-dark #${NOTICE_ID}.error .canvas-ext-download-notice-path {
        color:rgba(254, 226, 226, .86);
      }
      html.theme-dark #${PANEL_ID},
      body.theme-dark #${PANEL_ID},
      html.studio-theme-dark #${PANEL_ID},
      body.studio-theme-dark #${PANEL_ID} {
        background:rgba(2, 6, 23, .62);
      }
      html.theme-dark #${PANEL_ID} .canvas-ext-download-panel,
      body.theme-dark #${PANEL_ID} .canvas-ext-download-panel,
      html.studio-theme-dark #${PANEL_ID} .canvas-ext-download-panel,
      body.studio-theme-dark #${PANEL_ID} .canvas-ext-download-panel {
        background:var(--card-solid, #111827);
        color:var(--text, #e5e7eb);
        border-color:var(--line, rgba(148, 163, 184, .3));
        box-shadow:0 24px 72px rgba(0, 0, 0, .5);
      }
      html.theme-dark #${PANEL_ID} .canvas-ext-download-sub,
      body.theme-dark #${PANEL_ID} .canvas-ext-download-sub,
      html.studio-theme-dark #${PANEL_ID} .canvas-ext-download-sub,
      body.studio-theme-dark #${PANEL_ID} .canvas-ext-download-sub,
      html.theme-dark #${PANEL_ID} label,
      body.theme-dark #${PANEL_ID} label,
      html.studio-theme-dark #${PANEL_ID} label,
      body.studio-theme-dark #${PANEL_ID} label,
      html.theme-dark #${PANEL_ID} .canvas-ext-browser-download-text,
      body.theme-dark #${PANEL_ID} .canvas-ext-browser-download-text,
      html.studio-theme-dark #${PANEL_ID} .canvas-ext-browser-download-text,
      body.studio-theme-dark #${PANEL_ID} .canvas-ext-browser-download-text,
      html.theme-dark #${PANEL_ID} .canvas-ext-download-path-hint,
      body.theme-dark #${PANEL_ID} .canvas-ext-download-path-hint,
      html.studio-theme-dark #${PANEL_ID} .canvas-ext-download-path-hint,
      body.studio-theme-dark #${PANEL_ID} .canvas-ext-download-path-hint,
      html.theme-dark #${PANEL_ID} .canvas-ext-download-status,
      body.theme-dark #${PANEL_ID} .canvas-ext-download-status,
      html.studio-theme-dark #${PANEL_ID} .canvas-ext-download-status,
      body.studio-theme-dark #${PANEL_ID} .canvas-ext-download-status {
        color:var(--muted, #cbd5e1);
      }
      html.theme-dark #${PANEL_ID} .canvas-ext-download-close,
      body.theme-dark #${PANEL_ID} .canvas-ext-download-close,
      html.studio-theme-dark #${PANEL_ID} .canvas-ext-download-close,
      body.studio-theme-dark #${PANEL_ID} .canvas-ext-download-close {
        background:var(--soft, rgba(30, 41, 59, .92));
        color:var(--text, #e5e7eb);
        border-color:var(--line, rgba(148, 163, 184, .32));
      }
      html.theme-dark #${PANEL_ID} .canvas-ext-download-close:hover,
      body.theme-dark #${PANEL_ID} .canvas-ext-download-close:hover,
      html.studio-theme-dark #${PANEL_ID} .canvas-ext-download-close:hover,
      body.studio-theme-dark #${PANEL_ID} .canvas-ext-download-close:hover {
        background:rgba(148, 163, 184, .18);
      }
      html.theme-dark #${PANEL_ID} .canvas-ext-download-path-display,
      body.theme-dark #${PANEL_ID} .canvas-ext-download-path-display,
      html.studio-theme-dark #${PANEL_ID} .canvas-ext-download-path-display,
      body.studio-theme-dark #${PANEL_ID} .canvas-ext-download-path-display {
        background:rgba(148, 163, 184, .12);
        color:var(--text, #e5e7eb);
      }
      html.theme-dark #${PANEL_ID} .canvas-ext-download-path-display i,
      body.theme-dark #${PANEL_ID} .canvas-ext-download-path-display i,
      html.studio-theme-dark #${PANEL_ID} .canvas-ext-download-path-display i,
      body.studio-theme-dark #${PANEL_ID} .canvas-ext-download-path-display i,
      html.theme-dark #${PANEL_ID} .canvas-ext-download-path-display svg,
      body.theme-dark #${PANEL_ID} .canvas-ext-download-path-display svg,
      html.studio-theme-dark #${PANEL_ID} .canvas-ext-download-path-display svg,
      body.studio-theme-dark #${PANEL_ID} .canvas-ext-download-path-display svg {
        color:var(--muted, #cbd5e1);
      }
      html.theme-dark #${PANEL_ID} .canvas-ext-browser-download-box,
      body.theme-dark #${PANEL_ID} .canvas-ext-browser-download-box,
      html.studio-theme-dark #${PANEL_ID} .canvas-ext-browser-download-box,
      body.studio-theme-dark #${PANEL_ID} .canvas-ext-browser-download-box {
        background:rgba(30, 41, 59, .72);
        border-color:rgba(96, 165, 250, .3);
      }
      html.theme-dark #${PANEL_ID} .image-edit-btn.secondary,
      body.theme-dark #${PANEL_ID} .image-edit-btn.secondary,
      html.studio-theme-dark #${PANEL_ID} .image-edit-btn.secondary,
      body.studio-theme-dark #${PANEL_ID} .image-edit-btn.secondary {
        background:var(--soft, rgba(30, 41, 59, .92));
        color:var(--text, #e5e7eb);
        border-color:var(--line, rgba(148, 163, 184, .32));
      }
      html.theme-dark #${PANEL_ID} .image-edit-btn.primary,
      body.theme-dark #${PANEL_ID} .image-edit-btn.primary,
      html.studio-theme-dark #${PANEL_ID} .image-edit-btn.primary,
      body.studio-theme-dark #${PANEL_ID} .image-edit-btn.primary {
        background:var(--text, #e5e7eb);
        color:var(--card-solid, #111827);
        border-color:var(--text, #e5e7eb);
      }
      @media (max-width: 560px) {
        #${PANEL_ID} .canvas-ext-download-path-row {
          flex-direction:column;
          align-items:stretch;
        }
        #${PANEL_ID} .canvas-ext-download-path-row button {
          width:100%;
        }
      }
      #currentCanvasTitle,
      #smartTitle {
        cursor:context-menu;
      }
    `;
    document.head.appendChild(style);
  }

  async function loadSettings(force){
    if(state.settings && !force) return state.settings;
    if(state.loadingSettings && !force) return state.loadingSettings;
    state.loadingSettings = fetch(SETTINGS_API, {cache:'no-store'})
      .then(async res => {
        if(!res.ok) throw new Error(await res.text() || '读取下载设置失败');
        const data = await res.json();
        state.settings = data.settings || {};
        return state.settings;
      })
      .finally(() => {
        state.loadingSettings = false;
      });
    return state.loadingSettings;
  }

  async function saveSettings(rootDir){
    const res = await fetch(SETTINGS_API, {
      method:'PUT',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({root_dir:rootDir || ''})
    });
    if(!res.ok) throw new Error(await res.text() || '保存下载设置失败');
    const data = await res.json();
    state.settings = data.settings || {};
    return state.settings;
  }

  function setDownloadPathDisplay(value){
    const el = byId('canvasExtDownloadRootDisplay');
    if(!el) return;
    const text = String(value || '').trim() || '未选择本机文件夹';
    const textEl = el.querySelector('.canvas-ext-download-path-text');
    if(textEl) textEl.textContent = text;
    else el.textContent = text;
    el.title = text;
  }

  function ensureSettingsPanel(){
    let panel = byId(PANEL_ID);
    if(panel) return panel;
    panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.innerHTML = `
      <div class="canvas-ext-download-panel" role="dialog" aria-modal="true">
        <div class="canvas-ext-download-head">
          <div>
            <div class="canvas-ext-download-title">批量下载设置</div>
            <div class="canvas-ext-download-sub">所选图片会保存到当前文件夹下的画布子文件夹。</div>
          </div>
          <button class="canvas-ext-download-close" type="button" title="关闭" aria-label="关闭"><i data-lucide="x" class="w-4 h-4"></i></button>
        </div>
        <label>
          当前文件夹
          <div class="canvas-ext-download-path-row">
            <div id="canvasExtDownloadRootDisplay" class="canvas-ext-download-path-display">
              <i data-lucide="folder" class="w-4 h-4"></i>
              <span class="canvas-ext-download-path-text">未选择本机文件夹</span>
            </div>
            <button id="canvasExtBrowserDirPick" type="button" class="image-edit-btn secondary">选择本机文件夹</button>
          </div>
        </label>
        <div class="canvas-ext-browser-download-text canvas-ext-download-path-hint">浏览器只显示文件夹名，完整路径不会暴露。</div>
        <div class="canvas-ext-download-actions">
          <span id="canvasExtDownloadSettingsStatus" class="canvas-ext-download-status"></span>
          <button id="canvasExtDownloadCancel" type="button" class="image-edit-btn secondary">取消</button>
          <button id="canvasExtDownloadSave" type="button" class="image-edit-btn primary">保存</button>
        </div>
      </div>
    `;
    document.body.appendChild(panel);
    panel.addEventListener('pointerdown', event => {
      if(event.target === panel) closeSettingsPanel();
    });
    panel.querySelector('.canvas-ext-download-close')?.addEventListener('click', closeSettingsPanel);
    byId('canvasExtDownloadCancel')?.addEventListener('click', closeSettingsPanel);
    byId('canvasExtBrowserDirPick')?.addEventListener('click', async () => {
      const status = byId('canvasExtDownloadSettingsStatus');
      if(!supportsBrowserFolderDownload()){
        if(status) status.textContent = '当前浏览器不支持本机文件夹下载，请使用 Chrome / Edge';
        return;
      }
      try {
        if(status) status.textContent = '请选择本机下载文件夹...';
        const handle = await window.showDirectoryPicker({mode:'readwrite'});
        const label = handle.name || '本机文件夹';
        await saveBrowserDirectoryHandle(handle, label);
        state.browserDirHandle = handle;
        setDownloadPathDisplay(label);
        if(status) status.textContent = `已选择本机文件夹：${label}`;
        showDownloadNotice('本机下载文件夹已设置', label, 'success');
      } catch(err) {
        if(status) status.textContent = err?.name === 'AbortError' ? '已取消选择' : '选择失败';
      }
    });
    byId('canvasExtDownloadSave')?.addEventListener('click', async () => {
      const status = byId('canvasExtDownloadSettingsStatus');
      try {
        const hasHandle = await hasBrowserDirectoryHandle();
        if(status){
          status.textContent = hasHandle ? '已确认下载地址' : '请先选择本机文件夹';
        }
        if(hasHandle){
          setTimeout(closeSettingsPanel, 300);
        } else {
          byId('canvasExtBrowserDirPick')?.focus?.();
        }
      } catch(err) {
        console.warn('[canvas-ext] save download settings failed', err);
        if(status) status.textContent = '请重新选择本机文件夹';
      }
    });
    try { window.lucide?.createIcons?.({root:actions}); } catch(_err) {}
    return panel;
  }

  async function openSettingsPanel(){
    injectStyle();
    const panel = ensureSettingsPanel();
    panel.classList.add('open');
    const status = byId('canvasExtDownloadSettingsStatus');
    if(status) status.textContent = '读取中...';
    try {
      const settings = await loadSettings(true);
      setDownloadPathDisplay(await currentDownloadAddress(settings));
      if(status) status.textContent = '';
      setTimeout(() => byId('canvasExtBrowserDirPick')?.focus?.(), 30);
    } catch(err) {
      console.warn('[canvas-ext] load download settings failed', err);
      if(status) status.textContent = '读取失败';
    }
  }

  function closeSettingsPanel(){
    byId(PANEL_ID)?.classList.remove('open');
  }

  function delay(ms){
    return new Promise(resolve => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
  }

  function supportsBrowserFolderDownload(){
    return typeof window.showDirectoryPicker === 'function'
      && typeof window.indexedDB !== 'undefined'
      && typeof FileSystemDirectoryHandle !== 'undefined';
  }

  function openBrowserDirDb(){
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(BROWSER_DIR_DB, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore(BROWSER_DIR_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    });
  }

  async function idbGet(key){
    const db = await openBrowserDirDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(BROWSER_DIR_STORE, 'readonly');
      const req = tx.objectStore(BROWSER_DIR_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error || new Error('IndexedDB read failed'));
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
    });
  }

  async function idbSet(key, value){
    const db = await openBrowserDirDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(BROWSER_DIR_STORE, 'readwrite');
      tx.objectStore(BROWSER_DIR_STORE).put(value, key);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error('IndexedDB write failed')); };
    });
  }

  function loadBrowserDirectoryLabel(){
    if(state.browserDirLabel !== null) return state.browserDirLabel || '';
    try {
      state.browserDirLabel = localStorage.getItem(BROWSER_DIR_LABEL_KEY) || '';
    } catch(_err) {
      state.browserDirLabel = '';
    }
    return state.browserDirLabel || '';
  }

  function saveBrowserDirectoryLabel(label){
    const clean = String(label || '').trim();
    state.browserDirLabel = clean;
    try {
      if(clean) localStorage.setItem(BROWSER_DIR_LABEL_KEY, clean);
      else localStorage.removeItem(BROWSER_DIR_LABEL_KEY);
    } catch(_err) {}
  }

  async function hasBrowserDirectoryHandle(){
    if(state.browserDirHandle && await verifyDirectoryPermission(state.browserDirHandle, false)) return true;
    try {
      const handle = await idbGet(BROWSER_DIR_KEY);
      if(handle && await verifyDirectoryPermission(handle, false)){
        state.browserDirHandle = handle;
        return true;
      }
    } catch(_err) {
      return false;
    }
    return false;
  }

  async function currentDownloadAddress(settings){
    const label = loadBrowserDirectoryLabel();
    if(label) return label;
    try {
      const handle = state.browserDirHandle || await idbGet(BROWSER_DIR_KEY);
      if(handle?.name) return handle.name;
    } catch(_err) {}
    return settings?.root_dir || settings?.default_root_dir || '';
  }

  async function saveBrowserDirectoryHandle(handle, label){
    await idbSet(BROWSER_DIR_KEY, handle);
    saveBrowserDirectoryLabel(label || handle?.name || '');
  }

  async function verifyDirectoryPermission(handle, request){
    if(!handle?.queryPermission) return true;
    const opts = {mode:'readwrite'};
    if(await handle.queryPermission(opts) === 'granted') return true;
    if(request && handle.requestPermission && await handle.requestPermission(opts) === 'granted') return true;
    return false;
  }

  async function getBrowserDirectoryHandle(request){
    if(state.browserDirHandle && await verifyDirectoryPermission(state.browserDirHandle, request)){
      return state.browserDirHandle;
    }
    let handle = null;
    try { handle = await idbGet(BROWSER_DIR_KEY); } catch(_err) {}
    if(handle && await verifyDirectoryPermission(handle, request)){
      state.browserDirHandle = handle;
      return handle;
    }
    if(!request) return null;
    handle = await window.showDirectoryPicker({mode:'readwrite'});
    await saveBrowserDirectoryHandle(handle, handle?.name || '');
    state.browserDirHandle = handle;
    return handle;
  }

  function safeFolderPart(value, fallback='canvas'){
    return String(value || fallback)
      .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[ ._]+|[ ._]+$/g, '')
      .slice(0, 96) || fallback;
  }

  function safeDownloadName(value, fallback='image.png'){
    const clean = String(value || fallback)
      .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[ ._]+|[ ._]+$/g, '')
      .slice(0, 150) || fallback;
    return clean.includes('.') ? clean : `${clean}.png`;
  }

  async function sha1Hex(text){
    const bytes = new TextEncoder().encode(String(text || ''));
    const digest = await crypto.subtle.digest('SHA-1', bytes);
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  async function writeBlobToDir(dir, fileName, blob){
    const handle = await dir.getFileHandle(fileName, {create:true});
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
  }

  async function fileExists(dir, fileName){
    try {
      const handle = await dir.getFileHandle(fileName);
      const file = await handle.getFile();
      return file.size >= 0;
    } catch(_err) {
      return false;
    }
  }

  async function existingBrowserDownloadNames(dir){
    const names = [];
    try {
      for await (const [name, handle] of dir.entries()){
        if(handle.kind === 'file' && name !== LEGACY_BROWSER_RECORD_NAME) names.push(name);
      }
    } catch(_err) {}
    return names;
  }

  function shortDownloadHash(hash){
    return String(hash || '').replace(/[^a-f0-9]/gi, '').slice(0, 10).toLowerCase();
  }

  function downloadNameHasHash(name, hash){
    const marker = shortDownloadHash(hash);
    return !!marker && new RegExp(`__${marker}(?:\\.[^.]+)?$`, 'i').test(String(name || ''));
  }

  function downloadNameWithHash(name, hash){
    const marker = shortDownloadHash(hash);
    const parsed = String(name || 'image.png').match(/^(.*?)(\.[^.]+)?$/);
    const stem = parsed?.[1] || 'image';
    const extName = parsed?.[2] || '.png';
    return marker ? `${stem}__${marker}${extName}` : `${stem}${extName}`;
  }

  async function cleanupLegacyBrowserRecord(dir){
    try {
      await dir.removeEntry(LEGACY_BROWSER_RECORD_NAME);
    } catch(_err) {}
  }

  async function uniqueBrowserFileName(dir, desired, used, hash){
    const parsed = desired.match(/^(.*?)(\.[^.]+)?$/);
    const stem = parsed?.[1] || 'image';
    const extName = parsed?.[2] || '.png';
    let candidate = desired;
    let suffix = 2;
    while(used.has(candidate.toLowerCase()) || await fileExists(dir, candidate)){
      candidate = `${stem}-${suffix}${extName}`;
      suffix += 1;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  }

  async function blobFromCanvasUrl(url){
    const res = await fetch(`${BROWSER_FILE_API}?url=${encodeURIComponent(url)}`, {cache:'no-store'});
    if(!res.ok) throw new Error(await res.text() || '读取图片失败');
    return res.blob();
  }

  function browserFolderName(){
    const canvasTitle = runtimeCanvasTitle();
    const canvasId = runtimeCanvasId().replace(/[^A-Za-z0-9]+/g, '').slice(0, 10);
    return safeFolderPart(`${canvasTitle}${canvasId ? '_' + canvasId : ''}`, 'canvas');
  }

  async function downloadItemsToBrowserFolder(title, items){
    if(!supportsBrowserFolderDownload()) return null;
    const root = await getBrowserDirectoryHandle(true);
    if(!root) return null;
    const folderName = browserFolderName();
    const folder = await root.getDirectoryHandle(folderName, {create:true});
    await cleanupLegacyBrowserRecord(folder);
    const existingNames = await existingBrowserDownloadNames(folder);
    const knownNames = existingNames.slice();
    const list = (items || []).filter(item => item?.url);
    const used = new Set(existingNames.map(name => String(name || '').toLowerCase()));
    const files = [];
    const skipped = [];
    const failed = [];
    for(let index = 0; index < list.length; index += 1){
      const item = list[index];
      const url = String(item.url || '').trim();
      if(!url) continue;
      const key = await sha1Hex(url);
      const existingName = knownNames.find(name => downloadNameHasHash(name, key));
      if(existingName){
        skipped.push({url, name:existingName, reason:'already_downloaded'});
        continue;
      }
      try {
        const blob = await blobFromCanvasUrl(url);
        const name = safeDownloadName(runtimeItemName(item, index), `image-${String(index + 1).padStart(3, '0')}.png`);
        const desired = downloadNameWithHash(`${String(index + 1).padStart(3, '0')}_${name}`, key);
        const fileName = await uniqueBrowserFileName(folder, desired, used);
        await writeBlobToDir(folder, fileName, blob);
        knownNames.push(fileName);
        files.push({url, name:fileName});
      } catch(err) {
        failed.push({url, error:String(err?.message || err || '下载失败')});
      }
    }
    const rootLabel = loadBrowserDirectoryLabel() || root.name || '本机文件夹';
    return {
      ok:true,
      mode:'browser',
      root_name:rootLabel,
      folder_name:folderName,
      folder_path:`${rootLabel}\\${folderName}`,
      count:files.length,
      skipped_count:skipped.length,
      failed_count:failed.length,
      files,
      skipped,
      failed,
      title:title || runtimeCanvasTitle()
    };
  }

  function showDownloadNotice(title, path, kind){
    injectStyle();
    let notice = byId(NOTICE_ID);
    if(!notice){
      notice = document.createElement('div');
      notice.id = NOTICE_ID;
      document.body.appendChild(notice);
    }
    notice.className = kind === 'error' ? 'error show' : kind === 'warn' ? 'warn show' : 'show';
    notice.innerHTML = `
      <div class="canvas-ext-download-notice-title">${escapeHtml(title || '下载完成')}</div>
      ${path ? `<div class="canvas-ext-download-notice-path">${escapeHtml(path)}</div>` : ''}
    `;
    clearTimeout(notice._timer);
    notice._timer = setTimeout(() => {
      notice.classList.remove('show');
    }, 5200);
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

  function runtimeCanvasId(){
    try {
      if(typeof canvas !== 'undefined' && canvas?.id) return String(canvas.id);
    } catch(_err) {}
    const params = new URLSearchParams(location.search);
    return params.get('id') || params.get('canvas') || '';
  }

  function runtimeCanvasTitle(){
    try {
      if(typeof canvas !== 'undefined' && canvas?.title) return String(canvas.title);
    } catch(_err) {}
    return (
      byId('currentCanvasTitle')?.textContent
      || byId('smartTitle')?.textContent
      || document.title
      || 'canvas'
    ).trim();
  }

  function runtimeItemName(item, index){
    const raw = item || {};
    if(raw.name) return String(raw.name);
    try {
      if(typeof downloadNameForMediaItem === 'function'){
        return downloadNameForMediaItem(raw, `image-${String(index + 1).padStart(2, '0')}`);
      }
    } catch(_err) {}
    const url = String(raw.url || '');
    const clean = url.split('?', 1)[0].split('#', 1)[0];
    const base = clean.split('/').filter(Boolean).pop();
    return base || `image-${String(index + 1).padStart(2, '0')}.png`;
  }

  async function downloadItemsToFolder(title, items){
    const list = (items || []).filter(item => item?.url);
    if(!list.length){
      toast('没有可下载的图片');
      return;
    }
    if(state.downloading) return;
    state.downloading = true;
    state.busyStartedAt = Date.now();
    setDownloadButtonsBusy(true, '下载中...');
    toast(`正在下载 ${list.length} 张图片...`);
    let succeeded = false;
    let resultData = null;
    try {
      const canvasTitle = runtimeCanvasTitle();
      const browserResult = await downloadItemsToBrowserFolder(title || canvasTitle, list);
      if(browserResult){
        resultData = browserResult;
        succeeded = true;
        const added = Number(browserResult.count || 0);
        const skipped = Number(browserResult.skipped_count || 0);
        const failed = Number(browserResult.failed_count || 0);
        const detail = [
          `新增 ${added} 张`,
          skipped ? `跳过已下载 ${skipped} 张` : '',
          failed ? `失败 ${failed} 张` : ''
        ].filter(Boolean).join('，');
        const titleText = `下载完成：${detail || `处理 ${list.length} 张`}`;
        toast(`${titleText}，${browserResult.folder_path || ''}`);
        showDownloadNotice(titleText, browserResult.folder_path || '', failed ? 'warn' : 'success');
        console.log('[canvas-ext] selected images saved to browser folder', browserResult);
        return browserResult;
      }
      const res = await fetch(DOWNLOAD_API, {
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({
          canvas_id: runtimeCanvasId(),
          canvas_title: canvasTitle,
          task_name: canvasTitle,
          title: title || canvasTitle,
          items: list.map((item, index) => ({
            url: item.url,
            name: runtimeItemName(item, index)
          }))
        })
      });
      const data = await res.json().catch(() => ({}));
      if(!res.ok) throw new Error(data.detail || data.message || '批量下载失败');
      resultData = data;
      succeeded = true;
      const added = Number(data.count || 0);
      const skipped = Number(data.skipped_count || 0);
      const failed = Number(data.failed_count || 0);
      const detail = [
        `新增 ${added} 张`,
        skipped ? `跳过已下载 ${skipped} 张` : '',
        failed ? `失败 ${failed} 张` : ''
      ].filter(Boolean).join('，');
      const titleText = `下载完成：${detail || `处理 ${list.length} 张`}`;
      toast(`${titleText}：${data.folder_path || ''}`);
      showDownloadNotice(titleText, data.folder_path || '', failed ? 'warn' : 'success');
      console.log('[canvas-ext] selected images saved', data);
      return data;
    } catch(err) {
      console.warn('[canvas-ext] selected download failed', err);
      const message = (err.message || '批量下载失败').slice(0, 180);
      toast(message);
      showDownloadNotice(message, '', 'error');
    } finally {
      const elapsed = Date.now() - state.busyStartedAt;
      await delay(Math.max(0, MIN_BUSY_MS - elapsed));
      setDownloadButtonsDone(succeeded ? '下载完成' : '下载失败');
      await delay(DONE_HOLD_MS);
      state.downloading = false;
      setDownloadButtonsBusy(false);
    }
  }

  function setDownloadButtonsBusy(busy, label){
    document.querySelectorAll('[data-result-selection-download], [data-smart-result-download]').forEach(btn => {
      if(!btn) return;
      if(busy){
        btn.dataset.canvasExtPrevDisabled = btn.disabled ? '1' : '0';
        if(!btn.dataset.canvasExtPrevHtml) btn.dataset.canvasExtPrevHtml = btn.innerHTML;
        btn.classList.add('canvas-ext-download-busy');
        btn.classList.remove('canvas-ext-download-done');
        btn.disabled = true;
        setButtonLabel(btn, label || '下载中...');
      } else {
        btn.classList.remove('canvas-ext-download-busy', 'canvas-ext-download-done');
        if(btn.dataset.canvasExtPrevHtml) btn.innerHTML = btn.dataset.canvasExtPrevHtml;
        if(btn.dataset.canvasExtPrevDisabled === '0') btn.disabled = false;
        delete btn.dataset.canvasExtPrevHtml;
        delete btn.dataset.canvasExtPrevDisabled;
      }
    });
  }

  function setDownloadButtonsDone(label){
    document.querySelectorAll('[data-result-selection-download], [data-smart-result-download]').forEach(btn => {
      if(!btn) return;
      btn.classList.remove('canvas-ext-download-busy');
      btn.classList.add('canvas-ext-download-done');
      setButtonLabel(btn, label || '下载完成');
    });
  }

  function setButtonLabel(btn, label){
    const span = btn.querySelector('span');
    if(span) span.textContent = label;
    else btn.textContent = label;
  }

  function selectedClassicItems(){
    try {
      if(typeof selectedCanvasResultItems === 'function') return selectedCanvasResultItems();
    } catch(err) {
      console.warn('[canvas-ext] read classic selected results failed', err);
    }
    return [];
  }

  function selectedSmartItems(){
    try {
      if(typeof smartSelectedResultItems === 'function') return smartSelectedResultItems();
    } catch(err) {
      console.warn('[canvas-ext] read smart selected results failed', err);
    }
    return [];
  }

  function installDownloadOverrides(){
    try {
      if(typeof downloadSelectedCanvasResults === 'function' && !downloadSelectedCanvasResults.__canvasExtFolderDownload){
        const replacement = async function(){
          return downloadItemsToFolder(`${runtimeCanvasTitle()}-selected-results`, selectedClassicItems());
        };
        replacement.__canvasExtFolderDownload = true;
        window.downloadSelectedCanvasResults = replacement;
      }
    } catch(_err) {}
    try {
      if(typeof zipDownloadImageItems === 'function' && !zipDownloadImageItems.__canvasExtFolderDownload){
        const replacement = async function(title, items){
          return downloadItemsToFolder(title || runtimeCanvasTitle(), items || []);
        };
        replacement.__canvasExtFolderDownload = true;
        window.zipDownloadImageItems = replacement;
      }
    } catch(_err) {}
  }

  function interceptDownloadClicks(){
    document.addEventListener('click', event => {
      const classicBtn = event.target?.closest?.('[data-result-selection-download]');
      const smartBtn = event.target?.closest?.('[data-smart-result-download]');
      if(!classicBtn && !smartBtn) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if(classicBtn){
        downloadItemsToFolder(`${runtimeCanvasTitle()}-selected-results`, selectedClassicItems());
      } else {
        downloadItemsToFolder(`${runtimeCanvasTitle()}-selected-results`, selectedSmartItems());
      }
    }, true);
  }

  function mountToolbarButtons(root=document){
    const classicActions = root.querySelector?.('#canvasResultSelectionToolbar .result-selection-actions') || document.querySelector('#canvasResultSelectionToolbar .result-selection-actions');
    mountToolbarButton(classicActions, 'classic');
    const smartActions = root.querySelector?.('#smartResultSelectionToolbar .smart-result-selection-actions') || document.querySelector('#smartResultSelectionToolbar .smart-result-selection-actions');
    mountToolbarButton(smartActions, 'smart');
  }

  function mountToolbarButton(actions, kind){
    if(!actions || actions.querySelector('[data-canvas-ext-download-settings]')) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.canvasExtDownloadSettings = '1';
    button.className = `${kind === 'smart' ? 'compare-toggle' : 'image-edit-btn secondary'} canvas-ext-download-settings-btn`;
    button.title = '设置下载地址';
    button.innerHTML = '<i data-lucide="folder-cog" class="w-4 h-4"></i>';
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      openSettingsPanel();
    });
    const download = actions.querySelector('[data-result-selection-download], [data-smart-result-download]');
    actions.insertBefore(button, download || null);
    try { window.lucide?.createIcons?.(); } catch(_err) {}
  }

  async function renameCanvasTitle(){
    const id = runtimeCanvasId();
    if(!id){
      toast('未找到当前画布 ID');
      return;
    }
    const oldTitle = runtimeCanvasTitle() || '未命名画布';
    const title = window.prompt('修改画布名称', oldTitle);
    const clean = String(title || '').trim();
    if(!clean || clean === oldTitle) return;
    try {
      setRuntimeCanvasTitle(clean);
      const res = await fetch(`/api/canvases/${encodeURIComponent(id)}/meta`, {
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({title:clean})
      });
      if(!res.ok) throw new Error(await res.text() || '重命名失败');
      try { if(typeof loadCanvasList === 'function') loadCanvasList(false); } catch(_err) {}
      toast('画布名称已更新');
    } catch(err) {
      console.warn('[canvas-ext] rename canvas failed', err);
      setRuntimeCanvasTitle(oldTitle);
      toast((err.message || '重命名失败').slice(0, 120));
    }
  }

  function setRuntimeCanvasTitle(title){
    try {
      if(typeof canvas !== 'undefined' && canvas) canvas.title = title;
    } catch(_err) {}
    const classicTitle = byId('currentCanvasTitle');
    if(classicTitle) classicTitle.textContent = title;
    const smartTitle = byId('smartTitle');
    if(smartTitle) smartTitle.textContent = title;
    if(title) document.title = title;
  }

  function bindCanvasTitleRename(root=document){
    const targets = [
      root.querySelector?.('#currentCanvasTitle'),
      root.querySelector?.('.canvas-nav-meta'),
      root.querySelector?.('#smartTitle'),
      byId('currentCanvasTitle'),
      document.querySelector('.canvas-nav-meta'),
      byId('smartTitle')
    ].filter(Boolean);
    [...new Set(targets)].forEach(target => {
      if(target.dataset.canvasExtRenameBound) return;
      target.dataset.canvasExtRenameBound = '1';
      target.title = target.title || '右键修改画布名称';
      target.addEventListener('contextmenu', event => {
        event.preventDefault();
        event.stopPropagation();
        renameCanvasTitle();
      });
    });
  }

  function mount(root=document){
    injectStyle();
    installDownloadOverrides();
    mountToolbarButtons(root);
    bindCanvasTitleRename(root);
  }

  function observe(){
    if(state.mountedObserver) return;
    let scheduled = false;
    const scheduleMount = () => {
      if(scheduled) return;
      scheduled = true;
      const raf = window.requestAnimationFrame || (cb => setTimeout(cb, 16));
      raf(() => {
        scheduled = false;
        mount(document);
      });
    };
    state.mountedObserver = new MutationObserver(records => {
      for(const record of records){
        for(const node of record.addedNodes || []){
          if(node && node.nodeType === 1) mount(node);
        }
      }
      scheduleMount();
    });
    state.mountedObserver.observe(document.documentElement, {childList:true, subtree:true});
  }

  function boot(){
    mount(document);
    observe();
    interceptDownloadClicks();
    let tries = 0;
    const timer = setInterval(() => {
      mount(document);
      if(++tries >= 6) clearInterval(timer);
    }, 400);
  }

  if(document.readyState === 'loading'){
    document.addEventListener('DOMContentLoaded', boot, {once:true});
  } else {
    boot();
  }
})();
