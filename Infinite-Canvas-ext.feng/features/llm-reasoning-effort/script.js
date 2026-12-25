/*
 * LLM reasoning effort control (feng feature).
 *
 * The official canvas code keeps the LLM request in canvas.js.  This feature
 * deliberately wraps the public functions instead of editing that file:
 * callCanvasLLM carries the selected node value through its options object and
 * the cascadeFetch wrapper turns it into an internal request header.  The
 * backend feature consumes that header and adds the provider-specific field
 * only for DeepSeek models.
 */
(function () {
  'use strict';

  if (window.__fengLlmReasoningEffortInstalled) return;
  window.__fengLlmReasoningEffortInstalled = true;

  var CONTROL_ATTR = 'data-feng-llm-reasoning';
  var OPTION_VALUES = ['', 'low', 'high', 'max', 'off'];

  function normalize(value) {
    var effort = String(value == null ? '' : value).trim().toLowerCase();
    return OPTION_VALUES.indexOf(effort) >= 0 ? effort : '';
  }

  function modelIsDeepSeek(model) {
    return /deepseek/i.test(String(model || ''));
  }

  function isLlmEndpoint(input) {
    var raw = typeof input === 'string' ? input : (input && input.url) || '';
    return /\/api\/canvas-llm(?:\?|$)/.test(String(raw));
  }

  function installCallCanvasLlmBridge() {
    var original = window.callCanvasLLM;
    try { if (typeof original !== 'function') original = eval('callCanvasLLM'); } catch (e) {}
    if (typeof original !== 'function' || original.__fengReasoningEffortWrapped) return false;

    var wrapped = function (node, message, messages, options) {
      var nextOptions = Object.assign({}, options || {});
      var effort = normalize(node && node.fengReasoningEffort);
      if (effort) nextOptions.__fengReasoningEffort = effort;
      else delete nextOptions.__fengReasoningEffort;
      return original.call(this, node, message, messages, nextOptions);
    };
    wrapped.__fengReasoningEffortWrapped = true;
    wrapped.__fengReasoningEffortOriginal = original;
    window.callCanvasLLM = wrapped;
    try { eval('callCanvasLLM = wrapped'); } catch (e) {}
    return true;
  }

  function installCascadeHeaderBridge() {
    var original = window.cascadeFetch;
    if (typeof original !== 'function' || original.__fengReasoningEffortWrapped) return false;

    var wrapped = function (input, init, options) {
      init = init || {};
      var effort = normalize(options && options.__fengReasoningEffort);
      if (effort && isLlmEndpoint(input)) {
        var body = null;
        try {
          body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
        } catch (e) {
          body = null;
        }
        if (body && modelIsDeepSeek(body.model)) {
          var headers = new Headers(init.headers || {});
          // This is an internal feng-to-backend header.  It is not forwarded
          // to the third-party provider and keeps the official request schema
          // unchanged for older canvases.
          headers.set('x-canvas-reasoning-effort', effort);
          init = Object.assign({}, init, { headers: headers });
        }
      }
      return original.call(this, input, init, options);
    };
    wrapped.__fengReasoningEffortWrapped = true;
    wrapped.__fengReasoningEffortOriginal = original;
    window.cascadeFetch = wrapped;
    return true;
  }

  function renderControl(node, wrap) {
    if (!node || !wrap || wrap.querySelector('[' + CONTROL_ATTR + ']')) return;
    var row = wrap.querySelector('.llm-row');
    if (!row) return;

    var control = document.createElement('div');
    control.className = 'feng-llm-reasoning-row';
    control.setAttribute(CONTROL_ATTR, '1');
    control.innerHTML =
      '<span class="feng-llm-reasoning-label" title="思考强度">思考</span>' +
      '<select class="feng-llm-reasoning-select" aria-label="思考强度" title="仅对 DeepSeek 模型生效">' +
        '<option value="">默认</option>' +
        '<option value="low">低</option>' +
        '<option value="high">高</option>' +
        '<option value="max">最高</option>' +
        '<option value="off">关闭</option>' +
      '</select>' +
      '<span class="feng-llm-reasoning-hint">仅 DeepSeek</span>';

    // Keep this control in the official toolbar row so the complete LLM
    // toolbar can stay on one compact line. The skill extension also mounts
    // into this same row later, so append rather than creating a second row.
    row.appendChild(control);
    var select = control.querySelector('.feng-llm-reasoning-select');
    var hint = control.querySelector('.feng-llm-reasoning-hint');
    select.value = normalize(node.fengReasoningEffort);

    function syncAvailability() {
      var modelSelect = wrap.querySelector('.llm-model');
      var model = modelSelect ? modelSelect.value : node.model;
      var enabled = modelIsDeepSeek(model);
      select.disabled = !enabled;
      hint.textContent = enabled ? 'DeepSeek' : '仅 DeepSeek';
      control.title = enabled
        ? '请求时将把所选档位透传给 DeepSeek'
        : '当前模型不是 DeepSeek，档位不会发送';
    }

    select.onmousedown = function (event) { event.stopPropagation(); };
    select.onclick = function (event) { event.stopPropagation(); };
    select.onchange = function (event) {
      event.stopPropagation();
      node.fengReasoningEffort = normalize(event.target.value);
      if (typeof window.scheduleSave === 'function') window.scheduleSave();
    };
    var modelSelect = wrap.querySelector('.llm-model');
    if (modelSelect) modelSelect.addEventListener('change', syncAvailability);
    syncAvailability();
    if (window.lucide && typeof window.lucide.createIcons === 'function') window.lucide.createIcons();
  }

  function installRenderBridge() {
    var original = window.renderLLMBody;
    try { if (typeof original !== 'function') original = eval('renderLLMBody'); } catch (e) {}
    if (typeof original !== 'function' || original.__fengReasoningEffortWrapped) return false;

    var wrapped = function (node) {
      var result = original.apply(this, arguments);
      try { renderControl(node, result); } catch (error) { console.warn('[feng-reasoning-effort] render failed', error); }
      return result;
    };
    wrapped.__fengReasoningEffortWrapped = true;
    wrapped.__fengReasoningEffortOriginal = original;
    window.renderLLMBody = wrapped;
    try { eval('renderLLMBody = wrapped'); } catch (e) {}
    return true;
  }

  function install() {
    var ready = installCallCanvasLlmBridge();
    ready = installCascadeHeaderBridge() && ready;
    ready = installRenderBridge() && ready;
    return ready;
  }

  if (!install()) {
    var attempts = 0;
    var timer = window.setInterval(function () {
      attempts += 1;
      if (install() || attempts >= 75) window.clearInterval(timer);
    }, 200);
  }
})();
