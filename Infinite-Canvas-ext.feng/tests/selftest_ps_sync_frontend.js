/*!
 * selftest_ps_sync_frontend.js — canvas-ext-ps-edit.js「同步回画布」前端自测
 *
 * 用最小 DOM 垫片在 Node 里跑真实前端脚本（不做浏览器自动化、不联网、不触发付费 API）：
 *   1) 两个弹窗都注入「PS 编辑」+「同步回画布」按钮（位置/幂等）
 *   2) 无画布上下文 → 明确提示
 *   3) 有本机路径记录 → POST /api/custom/feng/ps-sync（multipart，带 canvasId/nodeId/oldUrl/localPath），
 *      成功后本地 nodes / 灯箱地址被刷新 + 成功提示
 *   4) 后端返回幂等 → 只提示「已同步过」，不改动画布
 *   5) 无记录 / 路径失败 → 提示 + 「选择文件」按钮 → 弹出 file input → 用浏览器选的文件同步
 *
 * 用法：
 *     node Infinite-Canvas-ext.feng/tests/selftest_ps_sync_frontend.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const TEST_DIR = __dirname;
const EXT_DIR = path.resolve(TEST_DIR, '..');
const SCRIPT_PATH = path.join(EXT_DIR, 'static', 'canvas-ext-ps-edit.js');

let PASS = 0;
let FAIL = 0;

function check(label, condition, extra) {
  if (condition) {
    PASS += 1;
    console.log('  [PASS] ' + label);
  } else {
    FAIL += 1;
    console.log('  [FAIL] ' + label + (extra === undefined ? '' : ' :: ' + JSON.stringify(extra)));
  }
}

/* ======================= 最小 DOM 垫片 ======================= */

const registry = Object.create(null);

class El {
  constructor(tag) {
    this.tagName = String(tag || 'div').toLowerCase();
    this.children = [];
    this.parentNode = null;
    this.attrs = Object.create(null);
    this.id = '';
    this.className = '';
    this.textContent = '';
    this.innerHTML = '';
    this.style = Object.create(null);
    this.dataset = Object.create(null);
    this.disabled = false;
    this.files = null;
    this.isConnected = true;
    this._handlers = Object.create(null);
    const self = this;
    this.classList = {
      add(cls) { if (!self._classes().includes(cls)) self.className = (self.className + ' ' + cls).trim(); },
      remove(cls) { self.className = self._classes().filter((c) => c !== cls).join(' '); },
      contains(cls) { return self._classes().includes(cls); }
    };
  }

  _classes() { return String(this.className || '').split(/\s+/).filter(Boolean); }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    if (child.id) registry[child.id] = child;
    return child;
  }

  insertBefore(child, ref) {
    const index = this.children.indexOf(ref);
    child.parentNode = this;
    if (index < 0) this.children.push(child);
    else this.children.splice(index, 0, child);
    if (child.id) registry[child.id] = child;
    return child;
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    child.isConnected = false;
    if (child.id && registry[child.id] === child) delete registry[child.id];
    return child;
  }

  remove() {
    if (this.parentNode) {
      const index = this.parentNode.children.indexOf(this);
      if (index >= 0) this.parentNode.children.splice(index, 1);
    }
    this.parentNode = null;
    this.isConnected = false;
    if (this.id && registry[this.id] === this) delete registry[this.id];
  }

  setAttribute(key, value) { this.attrs[key] = String(value); }
  getAttribute(key) { return key in this.attrs ? this.attrs[key] : null; }
  addEventListener(type, handler) {
    if (!this._handlers[type]) this._handlers[type] = [];
    this._handlers[type].push(handler);
  }
  dispatch(type) {
    const event = {
      type,
      target: this,
      preventDefault() {},
      stopPropagation() {},
      stopImmediatePropagation() {}
    };
    (this._handlers[type] || []).forEach((handler) => handler(event));
  }
  click() { this._clicked = true; this.dispatch('click'); }
  contains(node) {
    let cursor = node;
    while (cursor) {
      if (cursor === this) return true;
      cursor = cursor.parentNode;
    }
    return false;
  }
  _findByClass(cls) {
    for (const child of this.children) {
      if (child._classes().includes(cls)) return child;
      const deep = child._findByClass ? child._findByClass(cls) : null;
      if (deep) return deep;
    }
    return null;
  }
  querySelector(selector) {
    const text = String(selector || '').trim();
    if (text.startsWith('#')) return registry[text.slice(1)] || null;
    if (text.startsWith('.')) return this._findByClass(text.slice(1));
    if (text === 'button') return this.querySelectorAll('button')[0] || null;
    return null;
  }
  querySelectorAll(selector) {
    if (String(selector || '').trim() === 'button') {
      return this.children.filter((child) => child.tagName === 'button');
    }
    return [];
  }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }
  get nextElementSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.children.indexOf(this);
    return this.parentNode.children[index + 1] || null;
  }
  get parentElement() { return this.parentNode; }
}

const documentShim = {
  readyState: 'complete',
  head: new El('head'),
  documentElement: new El('html'),
  body: new El('body'),
  createElement(tag) { return new El(tag); },
  getElementById(id) {
    const el = registry[id];
    return el && el.isConnected ? el : null;
  },
  querySelector(selector) {
    const text = String(selector || '').trim();
    const parts = text.split(/\s+/).filter(Boolean);
    let current = null;
    for (const part of parts) {
      if (part.startsWith('#')) {
        const el = registry[part.slice(1)];
        current = el && el.isConnected ? el : null;
      } else if (part.startsWith('.') && current) {
        current = current._findByClass(part.slice(1));
      } else {
        current = null;
      }
      if (!current) return null;
    }
    return current;
  },
  addEventListener() {}
};
documentShim.body.isConnected = true;

class MutationObserverShim {
  constructor(callback) { this.callback = callback; }
  observe() {}
  disconnect() {}
}

global.window = global;
global.document = documentShim;
global.MutationObserver = MutationObserverShim;
global.location = { origin: 'http://127.0.0.1:3000', href: 'http://127.0.0.1:3000/static/canvas.html' };
try {
  // Node 22 的 navigator 只有 getter，直接赋值会抛错
  Object.defineProperty(global, 'navigator', { value: {}, configurable: true, writable: true });
} catch (err) { /* 已有可用的 navigator 就用它 */ }
global.sessionStorage = {
  _map: Object.create(null),
  getItem(key) { return key in this._map ? this._map[key] : null; },
  setItem(key, value) { this._map[key] = String(value); },
  removeItem(key) { delete this._map[key]; }
};

/* fetch 桩：记录请求，按队列返回响应 */
const fetchCalls = [];
let fetchQueue = [];
global.fetch = function (url, options) {
  const body = options && options.body;
  fetchCalls.push({ url: String(url), options: options || {}, body });
  const next = fetchQueue.length ? fetchQueue.shift() : { status: 200, json: { ok: true } };
  return Promise.resolve({
    ok: next.status >= 200 && next.status < 300,
    status: next.status,
    text() { return Promise.resolve(JSON.stringify(next.json || {})); }
  });
};

/* ======================= 画布 DOM 结构 ======================= */

function buildCanvasDom() {
  const lightbox = new El('div');
  lightbox.id = 'outputLightbox';
  documentShim.body.appendChild(lightbox);

  const lightboxActions = new El('div');
  lightboxActions.className = 'output-preview-actions';
  lightbox.appendChild(lightboxActions);

  const downloadBtn = new El('button');
  downloadBtn.textContent = '下载';
  lightboxActions.appendChild(downloadBtn);
  const closeBtn = new El('button');
  closeBtn.id = 'outputLightboxClose';
  closeBtn.textContent = '关闭';
  lightboxActions.appendChild(closeBtn);

  const modal = new El('div');
  modal.id = 'imageEditModal';
  documentShim.body.appendChild(modal);

  const modalActions = new El('div');
  modalActions.className = 'image-edit-actions';
  modal.appendChild(modalActions);

  const resetBtn = new El('button');
  resetBtn.textContent = '重置';
  modalActions.appendChild(resetBtn);
  const cancelBtn = new El('button');
  cancelBtn.setAttribute('data-i18n', 'common.cancel');
  cancelBtn.textContent = '取消';
  modalActions.appendChild(cancelBtn);

  return { lightboxActions, modalActions, closeBtn, cancelBtn };
}

function toastText() {
  const box = registry['fengPsEditToast'];
  if (!box) return '';
  const label = box.children.find((child) => child._classes().includes('feng-ps-toast-text'));
  return label ? label.textContent : '';
}

function toastButtons() {
  const box = registry['fengPsEditToast'];
  if (!box) return [];
  return box.children.filter((child) => child.tagName === 'button');
}

function findToastButton(text) {
  return toastButtons().filter((btn) => (btn.textContent + ' ' + btn.innerHTML).includes(text))[0] || null;
}

function waitFor(predicate, timeoutMs) {
  const limit = Date.now() + (timeoutMs || 800);
  return new Promise((resolve) => {
    const tick = () => {
      if (predicate()) return resolve(true);
      if (Date.now() > limit) return resolve(false);
      setTimeout(tick, 5);
    };
    tick();
  });
}

/* ======================= 用例 ======================= */

async function main() {
  console.log('=== ps-sync 前端自测开始（Node + 最小 DOM 垫片）===');
  const dom = buildCanvasDom();

  const source = fs.readFileSync(SCRIPT_PATH, 'utf8');
  // 真实前端脚本按 <script defer> 加载，这里直接在当前上下文执行
  // eslint-disable-next-line no-new-func
  new Function(source)();

  console.log('\n[1] 按钮注入（两个弹窗）');
  check('脚本初始化幂等标记已设置', window.__FengPsEdit === true);
  const editBtn = registry['fengPsEditLightboxBtn'];
  const syncBtn = registry['fengPsSyncLightboxBtn'];
  const editModalBtn = registry['fengPsEditEditBtn'];
  const syncModalBtn = registry['fengPsSyncEditBtn'];
  check('灯箱：PS 编辑按钮已注入', !!editBtn && dom.lightboxActions.children.includes(editBtn));
  check('灯箱：同步回画布按钮已注入', !!syncBtn && dom.lightboxActions.children.includes(syncBtn));
  check('灯箱：同步按钮在 PS 编辑左侧',
    dom.lightboxActions.children.indexOf(syncBtn) === dom.lightboxActions.children.indexOf(editBtn) - 1,
    dom.lightboxActions.children.map((el) => el.id));
  check('灯箱：关闭按钮仍在最后', dom.lightboxActions.lastElementChild === dom.closeBtn);
  check('图片编辑弹窗：PS 编辑按钮已注入', !!editModalBtn && dom.modalActions.children.includes(editModalBtn));
  check('图片编辑弹窗：同步回画布按钮已注入', !!syncModalBtn && dom.modalActions.children.includes(syncModalBtn));
  check('图片编辑弹窗：同步按钮在取消按钮之前',
    dom.modalActions.children.indexOf(syncModalBtn) === dom.modalActions.children.indexOf(dom.cancelBtn) - 1,
    dom.modalActions.children.map((el) => el.id));
  check('同步按钮文案清晰', String(syncModalBtn.innerHTML).includes('同步回画布'), syncModalBtn.innerHTML);
  check('未改动官方按钮数量', dom.lightboxActions.children.filter((el) => el.tagName === 'button').length === 4,
    dom.lightboxActions.children.length);

  console.log('\n[2] 无画布上下文 → 明确提示');
  syncBtn.dispatch('click');
  await waitFor(() => !!toastText());
  check('提示未能识别当前画布', toastText().includes('未能识别当前画布'), toastText());
  check('不会发起同步请求', fetchCalls.length === 0, fetchCalls);

  // 准备画布上下文
  global.canvas = { id: 'canvas-abc123' };
  global.nodes = [
    { id: 'n1', type: 'output', x: 0, y: 0, images: [{ url: '/assets/output/old-1.png', viewed: false }] },
    { id: 'n2', type: 'image', x: 0, y: 0, url: '/assets/input/old-2.png', name: 'b.png' }
  ];
  global.currentOutputLightboxUrl = '/assets/output/old-1.png';
  global.currentOutputLightboxOutId = 'n1';
  global.cropState = { nodeId: 'n2' };

  console.log('\n[3] 有本机路径记录 → 直接用记录的 local_path 同步（灯箱）');
  global.sessionStorage.setItem('fengPsOpenRecord:canvas-abc123:n1',
    JSON.stringify({ canvas_id: 'canvas-abc123', node_id: 'n1', local_path: 'F:\\Canvas\\ps-open\\canvas-1.png', name: 'canvas-1.png' }));
  fetchQueue = [{
    status: 200,
    json: {
      ok: true, idempotent: false, code: 'synced', canvas_id: 'canvas-abc123', node_id: 'n1',
      url: '/assets/input/ps_sync_new1.png', name: 'ps_sync_new1.png', replaced: 1
    }
  }];
  syncBtn.dispatch('click');
  await waitFor(() => fetchCalls.length > 0 && toastText().includes('已同步回画布'));
  const call = fetchCalls[0] || {};
  check('请求发到 /api/custom/feng/ps-sync', call.url === '/api/custom/feng/ps-sync', call.url);
  check('使用 multipart（FormData）', call.body instanceof FormData, typeof call.body);
  check('带上 canvasId', call.body && call.body.get('canvasId') === 'canvas-abc123', call.body && call.body.get('canvasId'));
  check('带上 nodeId', call.body && call.body.get('nodeId') === 'n1', call.body && call.body.get('nodeId'));
  check('带上 oldUrl（当前图片地址）',
    call.body && call.body.get('oldUrl') === '/assets/output/old-1.png', call.body && call.body.get('oldUrl'));
  check('优先使用记录的本地路径',
    call.body && call.body.get('localPath') === 'F:\\Canvas\\ps-open\\canvas-1.png', call.body && call.body.get('localPath'));
  check('未使用文件上传（优先路径）', call.body && call.body.get('file') === null, call.body && call.body.get('file'));
  check('成功后提示清晰', toastText().includes('已同步回画布') && toastText().includes('ps_sync_new1.png'), toastText());
  check('本地节点图片地址已刷新',
    global.nodes[0].images[0].url === '/assets/input/ps_sync_new1.png', global.nodes[0].images[0].url);
  check('灯箱当前地址已刷新',
    global.currentOutputLightboxUrl === '/assets/input/ps_sync_new1.png', global.currentOutputLightboxUrl);
  check('同步按钮恢复可用', syncBtn.disabled === false && !syncBtn.classList.contains('is-busy'));

  console.log('\n[4] 重复点击幂等（图片编辑弹窗）');
  global.sessionStorage.setItem('fengPsOpenRecord:canvas-abc123:n2',
    JSON.stringify({ canvas_id: 'canvas-abc123', node_id: 'n2', local_path: 'F:\\Canvas\\ps-open\\canvas-2.png' }));
  fetchQueue = [{ status: 200, json: { ok: true, idempotent: true, url: '/assets/input/ps_sync_new2.png' } }];
  const before = global.nodes[1].url;
  syncModalBtn.dispatch('click');
  await waitFor(() => toastText().includes('已经同步过'));
  check('幂等提示「已经同步过」', toastText().includes('已经同步过'), toastText());
  check('幂等时不改动画布节点', global.nodes[1].url === before, global.nodes[1].url);
  check('图片编辑弹窗也走同一接口',
    fetchCalls[1] && fetchCalls[1].url === '/api/custom/feng/ps-sync', fetchCalls[1] && fetchCalls[1].url);
  check('图片编辑弹窗取到 nodeId=n2',
    fetchCalls[1] && fetchCalls[1].body.get('nodeId') === 'n2', fetchCalls[1] && fetchCalls[1].body.get('nodeId'));

  console.log('\n[5] 无记录 → 提示先点 PS 编辑 + 可选择文件');
  global.sessionStorage.removeItem('fengPsOpenRecord:canvas-abc123:n1');
  global.fetch = function (url, options) {
    // GET /ps-open/records 返回空，POST /ps-sync 正常
    if (String(url).includes('/ps-open/records')) {
      fetchCalls.push({ url: String(url), options: options || {}, body: null });
      return Promise.resolve({ ok: true, status: 200, text() { return Promise.resolve(JSON.stringify({ ok: true, record: null })); } });
    }
    fetchCalls.push({ url: String(url), options: options || {}, body: options && options.body });
    return Promise.resolve({
      ok: true, status: 200,
      text() { return Promise.resolve(JSON.stringify({ ok: true, idempotent: false, url: '/assets/input/ps_sync_uploaded.png', name: 'ps_sync_uploaded.png', source: 'upload' })); }
    });
  };
  syncBtn.dispatch('click');
  await waitFor(() => toastText().includes('未找到本次「PS 编辑」记录'));
  check('提示先点 PS 编辑', toastText().includes('未找到本次「PS 编辑」记录'), toastText());
  check('提示里说明可手动选择文件', toastText().includes('选择'), toastText());
  const pickBtn = findToastButton('选择文件');
  check('提示条提供「选择文件」按钮', !!pickBtn);

  pickBtn.dispatch('click');
  const picker = registry['fengPsSyncFilePicker'];
  check('弹出 file input 选择器', !!picker && picker.tagName === 'input' && picker._clicked === true);
  check('file input 只接受图片', picker && picker.getAttribute !== undefined && picker.accept === 'image/*', picker && picker.accept);

  const oldNodesUrl = global.nodes[0].images[0].url;
  picker.files = [new File([new Uint8Array([1, 2, 3, 4])], 'ps-saved.png', { type: 'image/png' })];
  picker.dispatch('change');
  await waitFor(() => toastText().includes('已同步回画布'));
  const uploadCall = fetchCalls[fetchCalls.length - 1];
  check('用浏览器选择的文件走同一接口', uploadCall.url === '/api/custom/feng/ps-sync', uploadCall.url);
  check('上传字段名为 file 且带文件名',
    uploadCall.body && uploadCall.body.get('file') && uploadCall.body.get('file').name === 'ps-saved.png',
    uploadCall.body && uploadCall.body.get('file') && uploadCall.body.get('file').name);
  check('上传同步后节点已刷新',
    global.nodes[0].images[0].url === '/assets/input/ps_sync_uploaded.png', global.nodes[0].images[0].url);
  check('选择器用完即移除', !registry['fengPsSyncFilePicker']);

  console.log('\n[6] 后端拒绝（路径不可用）→ 失败提示 + 可选择文件重试');
  global.sessionStorage.setItem('fengPsOpenRecord:canvas-abc123:n1',
    JSON.stringify({ canvas_id: 'canvas-abc123', node_id: 'n1', local_path: 'F:\\Canvas\\ps-open\\gone.png' }));
  fetchQueue = [];
  global.fetch = function (url, options) {
    fetchCalls.push({ url: String(url), options: options || {}, body: options && options.body });
    return Promise.resolve({
      ok: false, status: 403,
      text() { return Promise.resolve(JSON.stringify({ ok: false, code: 'path_rejected', error: '只允许 data/ps-open 目录内的文件或本次 PS 打开记录里的路径' })); }
    });
  };
  const beforeCount = fetchCalls.length;
  syncBtn.dispatch('click');
  await waitFor(() => toastText().includes('用本机路径同步失败'));
  check('路径不可用时给出失败原因', toastText().includes('用本机路径同步失败') && toastText().includes('只允许 data/ps-open'), toastText());
  check('失败提示同样提供「选择文件」入口', !!findToastButton('选择文件'));
  check('失败后按钮恢复可用（可重试）', syncBtn.disabled === false, syncBtn.disabled);
  check('失败时只发一次请求（无重试风暴）', fetchCalls.length - beforeCount === 1, fetchCalls.length - beforeCount);

  console.log('\n=== 结果: PASS=' + PASS + ' FAIL=' + FAIL + ' ===');
  process.exit(FAIL ? 1 : 0);
}

main().catch((err) => {
  console.error('自测异常终止:', err);
  process.exit(1);
});
