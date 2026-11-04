(function () {
  const ext = window.CanvasExt = window.CanvasExt || {};
  const PAGE_ID = 'mx-api';
  const BTN_ID = 'customMxApiBtn';
  const FRAME_ID = 'frame-mx-api';
  const MX_PROVIDER_ID = 'mxapi';
  const MX_PROVIDER = {
    id: MX_PROVIDER_ID,
    name: 'MX API',
    base_url: 'https://open.mxapi.org',
    protocol: 'openai',
    image_request_mode: 'openai',
    image_edit_route: 'general',
    image_generation_endpoint: '',
    image_edit_endpoint: '',
    enabled: true,
    primary: false,
    image_models: ['v2-nano2', 'v2-nano-pro', 'v2-nano2-lite', 'v2-gpt-image-2'],
    chat_models: [],
    video_models: [],
    model_protocols: {},
    has_key: false,
    key_preview: ''
  };

  function iconSvg() {
    return '<svg fill="none" stroke="currentColor" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg>';
  }

  function ensureFrame() {
    let frame = document.getElementById(FRAME_ID);
    if (frame) return frame;
    const stage = document.querySelector('.stage');
    if (!stage) return null;
    frame = document.createElement('iframe');
    frame.id = FRAME_ID;
    frame.dataset.src = '/mx-api';
    frame.scrolling = 'yes';
    const anchor = document.getElementById('frame-comfyui-settings') || document.getElementById('frame-api-settings');
    if (anchor && anchor.parentNode === stage) stage.insertBefore(frame, anchor.nextSibling);
    else stage.appendChild(frame);
    return frame;
  }

  function activateMxApi(el, options = {}) {
    const frame = ensureFrame();
    if (!frame) return;
    document.querySelectorAll('.nav-item,.side-pill').forEach((node) => node.classList.remove('active'));
    if (el) el.classList.add('active');
    document.querySelectorAll('.stage iframe').forEach((node) => node.classList.remove('active'));
    frame.classList.add('active');
    if (!frame.src) frame.src = frame.dataset.src;
    if (!options.skipRemember) {
      try {
        localStorage.setItem('studio_active_page', PAGE_ID);
      } catch (_e) {}
    }
    try { window.syncThemeToFrame?.(frame); } catch (_e) {}
    try { window.syncLanguageToFrame?.(frame); } catch (_e) {}
    try { window.syncScaleToFrame?.(frame); } catch (_e) {}
    try {
      window.setLocalNavCollapsed?.(localStorage.getItem('studio_local_nav_collapsed') === '1', { skipRemember: true });
    } catch (_e) {}
    try {
      window.setSidebarSettingsCollapsed?.(localStorage.getItem('studio_sidebar_settings_collapsed') !== '0', { skipRemember: true });
    } catch (_e) {}
  }

  function mountButton() {
    document.getElementById(BTN_ID)?.remove();
    document.getElementById(FRAME_ID)?.remove();
    try {
      if (localStorage.getItem('studio_active_page') === PAGE_ID) {
        localStorage.removeItem('studio_active_page');
      }
    } catch (_e) {}
    return;
    const host = document.querySelector('.side-actions');
    if (!host || document.getElementById(BTN_ID)) return;
    const apiBtn = host.querySelector('[onclick*="api-settings"]');
    const btn = document.createElement('button');
    btn.id = BTN_ID;
    btn.type = 'button';
    btn.className = 'side-pill';
    btn.title = 'MX API';
    btn.setAttribute('aria-label', 'MX API');
    btn.innerHTML = `${iconSvg()}<span class="side-pill-text">MX API</span>`;
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      activateMxApi(btn);
    });
    if (apiBtn && apiBtn.parentNode === host) apiBtn.insertAdjacentElement('afterend', btn);
    else host.insertBefore(btn, host.firstChild);
    if (window.lucide?.createIcons) window.lucide.createIcons();
  }

  async function ensureMxApiProvider() {
    try {
      const res = await fetch('/api/providers', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      const list = Array.isArray(data.providers) ? data.providers.slice() : [];
      const idx = list.findIndex((item) => String(item?.id || '').trim().toLowerCase() === MX_PROVIDER_ID);
      const current = idx >= 0 ? { ...MX_PROVIDER, ...list[idx] } : null;
      const next = current || MX_PROVIDER;
      next.id = MX_PROVIDER_ID;
      next.name = next.name || 'MX API';
      next.base_url = next.base_url || 'https://open.mxapi.org';
      next.protocol = 'openai';
      next.image_request_mode = next.image_request_mode || 'openai';
      next.image_edit_route = next.image_edit_route || 'general';
      next.image_models = Array.isArray(next.image_models) && next.image_models.length ? next.image_models : MX_PROVIDER.image_models.slice();
      next.chat_models = Array.isArray(next.chat_models) ? next.chat_models : [];
      next.video_models = Array.isArray(next.video_models) ? next.video_models : [];
      next.model_protocols = next.model_protocols && typeof next.model_protocols === 'object' ? next.model_protocols : {};
      next.enabled = next.enabled !== false;
      next.primary = false;

      if (idx >= 0) {
        const same = JSON.stringify(list[idx]) === JSON.stringify(next);
        if (same) return;
        list[idx] = next;
      } else {
        list.push(next);
      }

      const save = await fetch('/api/providers', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(list)
      });
      if (!save.ok) return;
      try { await window.loadProviders?.(); } catch (_e) {}
    } catch (_e) {}
  }

  function patchSwitchUI() {
    if (typeof window.switchUI !== 'function' || window.switchUI.__mxApiPatched) return;
    const original = window.switchUI;
    const wrapped = function (el, id, options = {}) {
      if (id === PAGE_ID) {
        activateMxApi(el, options);
        return;
      }
      return original.call(this, el, id, options);
    };
    wrapped.__mxApiPatched = true;
    window.switchUI = wrapped;
  }

  function restoreMxApi() {
    try {
      if (localStorage.getItem('studio_active_page') === PAGE_ID) {
        const btn = document.getElementById(BTN_ID);
        activateMxApi(btn, { skipRemember: true });
      }
    } catch (_e) {}
  }

  ext.mountMxApiButton = mountButton;
  ext.activateMxApiPage = activateMxApi;

  const boot = () => {
    mountButton();
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
