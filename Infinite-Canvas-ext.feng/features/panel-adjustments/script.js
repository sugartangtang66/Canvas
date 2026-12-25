(function () {
  'use strict';

  const byId = id => document.getElementById(id);
  const en = window.StudioI18n?.lang?.() === 'en';
  const label = (zh, english) => en ? english : zh;

  function makeButton(id, title) {
    const button = document.createElement('button');
    button.type = 'button';
    if (id) button.id = id;
    button.title = title;
    button.setAttribute('aria-label', title);
    return button;
  }

  function installToolbar() {
    const toolbar = byId('quickToolbar');
    const fixed = toolbar?.querySelector('.toolbar-fixed');
    if (!fixed || byId('fengPanelQuickToggle')) return;
    const key = 'feng_panel_toolbar_open_v2';
    const toggle = makeButton('fengPanelQuickToggle', label('工具栏', 'Toolbar'));
    toggle.className = 'tool-btn';
    if (!fixed.id) fixed.id = 'fengPanelTools';
    toggle.setAttribute('aria-controls', fixed.id);
    function show(open) {
      toolbar.classList.toggle('feng-panel-quick-open', open);
      toggle.setAttribute('aria-expanded', String(open));
      toggle.title = open ? label('收起工具栏', 'Collapse toolbar') : label('展开工具栏', 'Expand toolbar');
      toggle.setAttribute('aria-label', toggle.title);
      toggle.textContent = open ? label('收起', 'Hide') : label('工具栏', 'Tools');
    }
    let expanded = false;
    try { expanded = localStorage.getItem(key) === '1'; } catch (_) {}
    show(expanded);
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') !== 'true';
      show(open);
      try { localStorage.setItem(key, open ? '1' : '0'); } catch (_) {}
    });
    toolbar.append(toggle);
    toolbar.classList.add('feng-panel-ready');
  }

  function references(meta, result, fallback) {
    const seen = new Set([result]);
    const refs = [];
    function add(ref) {
      const url = typeof ref === 'string' ? ref : ref?.url;
      if (typeof url !== 'string' || !url.trim() || seen.has(url)) return;
      if (!/^(?:\/(?!\/)|https?:\/\/|blob:|data:image\/)/i.test(url)) return;
      if (window.mediaKindForOutputItem?.(ref) !== 'image' || window.isMissingAssetUrl?.(url)) return;
      seen.add(url);
      refs.push({url, name: ref.name || ''});
    }
    if (Array.isArray(meta?.run?.refs)) meta.run.refs.forEach(add);
    if (!refs.length) add(fallback);
    return refs;
  }

  function installComparison() {
    const box = byId('outputLightbox');
    const shell = byId('outputLightboxShell');
    const preview = byId('outputPreview');
    const single = byId('outputLightboxImg');
    const original = byId('outputCompareOriginal');
    const actions = preview?.querySelector('.output-preview-actions');
    if (!box || !shell || !actions || !single || !original || byId('fengPanelReferenceSelect')) return;
    if (typeof currentOutputCompareUrl === 'undefined' || typeof currentOutputMeta === 'undefined' ||
        typeof currentOutputLightboxUrl === 'undefined' || typeof window.setOutputCompareMode !== 'function') return;

    const rail = document.createElement('aside');
    rail.id = 'fengPanelReferenceSelect';
    rail.setAttribute('aria-label', label('选择参考图', 'Choose reference'));
    const heading = document.createElement('strong');
    const list = document.createElement('div');
    list.className = 'feng-ref-list';
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    rail.append(heading, list, status);
    const toggle = makeButton('fengPanelCompareToggle', label('对比参考图', 'Compare reference'));
    toggle.className = 'preview-icon-btn';
    toggle.setAttribute('aria-controls', 'outputCompareContainer');
    toggle.hidden = rail.hidden = true;
    shell.prepend(rail);
    actions.prepend(toggle);
    let refs = [];
    let result = '';
    let record = null;
    let index = 0;
    const comparing = () => preview.classList.contains('compare-mode');

    function updateControls() {
      const active = comparing();
      toggle.setAttribute('aria-pressed', String(active));
      toggle.textContent = active ? label('退出对比', 'Exit') : label('对比参考图', 'Compare');
      toggle.title = toggle.textContent;
      toggle.setAttribute('aria-label', toggle.textContent);
      Array.from(list.children).forEach((button, i) => {
        button.setAttribute('aria-pressed', String(active && i === index));
      });
    }

    function select(i) {
      if (!refs[i] || currentOutputLightboxUrl !== result || !box.classList.contains('open')) return;
      const ref = refs[i];
      index = i;
      status.textContent = '';
      // The lazy loader reads this transient lightbox value, not the image src.
      currentOutputCompareUrl = ref.url;
      if (!comparing()) window.setOutputCompareMode(true);
      const src = window.canvasDisplayMediaUrl(ref.url, window.outputDownloadName(ref.url));
      if (original.getAttribute('src') !== src) original.src = src;
      if ('canvasExtSourceUrl' in original.dataset) original.dataset.canvasExtSourceUrl = ref.url;
      updateControls();
    }

    function thumbnail(ref, i) {
      const title = label('参考图 ', 'Reference ') + (i + 1);
      const button = makeButton('', title);
      button.dataset.refIndex = String(i);
      button.title = ref.name || title;
      const img = new Image();
      img.alt = '';
      img.draggable = false;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.addEventListener('error', () => {
        img.hidden = true;
        button.classList.add('feng-ref-unavailable');
        button.title = label('缩略图不可用，点击加载原图', 'Click to load full image');
      }, {once: true});
      img.src = window.canvasMediaPreviewUrl(ref.url, 192);
      const badge = document.createElement('span');
      badge.textContent = String(i + 1);
      button.append(img, badge);
      button.addEventListener('click', () => select(i));
      return button;
    }

    function syncOutput() {
      const open = box.classList.contains('open') && single.style.display !== 'none';
      const next = open ? currentOutputLightboxUrl : '';
      const meta = next ? currentOutputMeta : null;
      if (next === result && meta === record) return;
      result = next;
      record = meta;
      refs = next ? references(meta, next, currentOutputCompareUrl) : [];
      index = Math.max(0, refs.findIndex(ref => ref.url === currentOutputCompareUrl));
      status.textContent = '';
      rail.hidden = toggle.hidden = !refs.length;
      shell.classList.toggle('feng-has-refs', refs.length > 0);
      list.replaceChildren(...refs.map(thumbnail));
      list.scrollTop = list.scrollLeft = 0;
      if (!refs.length) return;
      heading.textContent = label('参考图', 'Refs') + ' ' + refs.length;
      updateControls();
    }

    toggle.addEventListener('click', event => {
      event.stopPropagation();
      if (comparing()) window.setOutputCompareMode(false);
      else select(index);
    });
    toggle.addEventListener('dblclick', event => event.stopPropagation());
    original.addEventListener('error', () => {
      if (!comparing() || !refs[index] || currentOutputLightboxUrl !== result || original.naturalWidth) return;
      window.setOutputCompareMode(false);
      status.textContent = label('原图加载失败', 'Load failed');
    });
    // Observe only host-owned state. Rendering the rail never triggers either observer.
    const source = new MutationObserver(syncOutput);
    source.observe(box, {attributes: true, attributeFilter: ['class']});
    source.observe(single, {attributes: true, attributeFilter: ['src', 'data-canvas-ext-source-url']});
    new MutationObserver(() => {
      if (refs.length && (toggle.getAttribute('aria-pressed') === 'true') !== comparing()) updateControls();
    }).observe(preview, {attributes: true, attributeFilter: ['class']});
    syncOutput();
  }

  installToolbar();
  installComparison();
})();
