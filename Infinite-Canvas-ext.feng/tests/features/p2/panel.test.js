'use strict';

const fs = require('node:fs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { load, scriptPath } = require('./p2_vm.cjs');
const { panelHost, Element } = require('./p2_dom.cjs');

const feature = 'panel-adjustments';
const options = { skip: fs.existsSync(scriptPath(feature)) ? false : 'Optional panel-adjustments not installed' };

test('toolbar restores and persists open state, keeping accessibility labels in sync', options, () => {
  const { document, add } = panelHost();
  const toolbar = add('quickToolbar', 'toolbar-fixed');
  const key = 'feng_panel_toolbar_open_v2';
  const storage = new Map([[key, '1']]);
  load(feature, { document, localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) } });
  const [fixed, toggle] = toolbar.children;
  assert.equal(toggle.id, 'fengPanelQuickToggle');
  assert.equal(toggle.getAttribute('aria-controls'), fixed.id);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(toolbar.classList.contains('feng-panel-quick-open'), true);
  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(toolbar.classList.contains('feng-panel-quick-open'), false);
  assert.equal(storage.get(key), '0');
  toggle.click();
  assert.equal(storage.get(key), '1');
  assert.equal(toggle.getAttribute('aria-label'), toggle.title);
});

function lightbox(refs, fallback = '') {
  const { document, add } = panelHost();
  const box = add('outputLightbox');
  box.classList.add('open');
  const shell = add('outputLightboxShell');
  const preview = add('outputPreview', 'output-preview-actions');
  add('outputLightboxImg');
  const original = add('outputCompareOriginal');
  original.dataset.canvasExtSourceUrl = '';
  const ctx = load(feature, {
    document, Image: Element,
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe(target) { target.notify = this.callback; }
    },
    currentOutputCompareUrl: fallback, currentOutputLightboxUrl: '/result.png',
    currentOutputMeta: { run: { refs } },
    mediaKindForOutputItem: ref => ref.kind || 'image',
    isMissingAssetUrl: url => url === '/missing.png',
    canvasMediaPreviewUrl: (url, size) => `preview:${size}:${url}`,
    canvasDisplayMediaUrl: url => `full:${url}`, outputDownloadName: url => url,
    setOutputCompareMode(on) { preview.classList.toggle('compare-mode', on); preview.notify(); },
  });
  const rail = shell.children[0];
  const toggle = preview.children[0].children[0];
  return { ctx, box, original, rail, toggle, list: rail.children[1], status: rail.children[2] };
}

test('comparison filters result, duplicates, missing assets, unsupported paths and non-images', options, () => {
  const { list, toggle, ctx, original } = lightbox([
    '/result.png', '/first.png', { url: '/first.png' }, { url: '/video.mp4', kind: 'video' },
    '/missing.png', '//not-local', 'relative.png', null, { url: '/second.png', name: 'Second' },
  ], '/fallback.png');
  assert.equal(list.children.length, 2);
  assert.equal(list.children[0].children[0].src, 'preview:192:/first.png');
  assert.equal(list.children[1].title, 'Second');
  list.children[1].click();
  assert.equal(ctx.currentOutputCompareUrl, '/second.png');
  assert.equal(original.src, 'full:/second.png');
  assert.equal(original.dataset.canvasExtSourceUrl, '/second.png');
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(list.children[1].getAttribute('aria-pressed'), 'true');
  toggle.click();
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
});

test('fallback reference handles failed image, stale controls, then hides on close', options, () => {
  const { ctx, list, rail, toggle, box, original, status } = lightbox([], '/fallback.png');
  assert.equal(list.children.length, 1);
  toggle.click();
  assert.equal(original.src, 'full:/fallback.png');
  original.events.error();
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.match(status.textContent, /加载失败/);
  ctx.currentOutputLightboxUrl = '/another.png';
  toggle.click();
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  box.classList.toggle('open', false);
  box.notify();
  assert.equal(list.children.length, 0);
  assert.equal(rail.hidden, true);
  assert.equal(toggle.hidden, true);
});
