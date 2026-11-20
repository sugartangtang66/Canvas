/*!
 * canvas-ext-matting.js — 本地智能抠图节点 (feng feature)
 *
 * 功能：
 * 1. 注册 'matting' 节点类型，注入右键与拉线创建菜单；
 * 2. 在节点 UI 面板显著位置标注展示各类抠图方式及其【适用像素范围规范】；
 * 3. 实时检测连入图片的原始像素（宽高）并给出适配提示；
 * 4. 提供一键抠图处理、透明底/遮罩/纯色替换切换、边缘羽化调节；
 * 5. 处理结果自动保存并无缝对接下游生成器或输出节点。
 */
(function () {
  'use strict';

  if (window.__fengMattingInstalled) return;
  window.__fengMattingInstalled = true;

  if (String(window.location.pathname || '').indexOf('canvas') === -1) return;

  var NODE_TYPE = 'matting';

  function L(zh, en) {
    try {
      if (typeof langIsEn === 'function' && langIsEn()) return en;
    } catch (e) {}
    return zh;
  }

  function readNodes() {
    try { return typeof nodes !== 'undefined' && Array.isArray(nodes) ? nodes : null; } catch (e) { return null; }
  }

  function readConnections() {
    try { return typeof connections !== 'undefined' && Array.isArray(connections) ? connections : null; } catch (e) { return null; }
  }

  function uidSafe(prefix) {
    try { if (typeof uid === 'function') return uid(prefix); } catch (e) {}
    return prefix + '_' + Math.random().toString(16).slice(2) + '_' + Date.now();
  }

  function scheduleSaveSafe() {
    try {
      if (typeof scheduleSave === 'function') scheduleSave();
    } catch (e) {}
  }

  function renderSafe() {
    try { if (typeof render === 'function') render(); } catch (e) {}
  }

  function escapeHtmlSafe(str) {
    return String(str == null ? '' : str).replace(/[&<>"']/g, function (s) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[s];
    });
  }

  /* 抠图模型与像素适用规范说明字典 */
  var MATTING_MODELS_INFO = {
    'birefnet_rmbg': {
      name: L('RMBG-2.0 / BiRefNet (高精发丝级)', 'RMBG-2.0 / BiRefNet (Hair-level)'),
      tag: L('推荐·发丝精修', 'Rec·Hair Refine'),
      range: '1024×1024 ~ 4096×4096 (1K~4K)',
      desc: L('双向参考网络架构，对发丝、婚纱透明薄纱、玻璃微边缘细节还原最强。', 'BiRefNet architecture, best for hair, veil transparency and glass edges.'),
      minPx: 512,
      maxPx: 4096
    },
    'u2net_isnet': {
      name: L('IS-Net / Rembg 通用 (极速通用)', 'IS-Net / Rembg (Fast General)'),
      tag: L('通用秒出', 'Fast General'),
      range: '512×512 ~ 2048×2048 (500px~2K)',
      desc: L('显著性物体检测，适合普通电商商品、人像、图标，速度最快。', 'Salient object detection, suitable for e-commerce, portraits and icons.'),
      minPx: 256,
      maxPx: 2048
    },
    'u2net_human': {
      name: L('U2-Net Human (人像专精)', 'U2-Net Human (Portrait)'),
      tag: L('人像肢体', 'Portrait'),
      range: '512×512 ~ 2048×2048',
      desc: L('针对全身/半身人像肢体姿态与轮廓进行专有人像先验优化。', 'Optimized for full-body / half-body human portraits.'),
      minPx: 384,
      maxPx: 2048
    },
    'chroma_key': {
      name: L('纯色/绿幕扣除 (Chroma Key)', 'Chroma Key (Solid Color)'),
      tag: L('纯色零损', 'Lossless'),
      range: L('无限制 (100px ~ 8000px+)', 'Unlimited (100px ~ 8000px+)'),
      desc: L('纯白底、纯绿幕、纯黑底商品图一键无损剔除背景，零耗时。', 'Lossless background keying for solid white, green or black backdrops.'),
      minPx: 100,
      maxPx: 99999
    },
    'adaptive_saliency': {
      name: L('自适应边缘提取 (纯本地算法)', 'Adaptive Saliency (Pure Local)'),
      tag: L('轻量免依赖', 'Lightweight'),
      range: '512×512 ~ 4096×4096',
      desc: L('基于局部梯度与色彩空间自适应抠取，不依赖外部模型权重。', 'Local gradient and color difference matting, zero dependency.'),
      minPx: 256,
      maxPx: 4096
    }
  };

  /* 寻找上游图片源 */
  function findUpstreamImage(nodeId) {
    var conns = readConnections();
    var list = readNodes();
    if (!conns || !list) return null;

    var inConns = conns.filter(function (c) { return c && c.to === nodeId; });
    for (var i = 0; i < inConns.length; i++) {
      var srcId = inConns[i].from;
      var srcNode = list.find(function (n) { return n && n.id === srcId; });
      if (!srcNode) continue;

      // 1. IMAGE 节点
      if (srcNode.type === 'image' && srcNode.url) {
        return { url: srcNode.url, title: srcNode.title || 'Image', nodeId: srcNode.id };
      }
      // 2. output 节点或生成器节点
      if (srcNode.url || (srcNode.output && srcNode.output.url)) {
        var u = srcNode.url || srcNode.output.url;
        return { url: u, title: srcNode.title || srcNode.type, nodeId: srcNode.id };
      }
      // 3. Router 节点快照
      if (srcNode.type === 'router' && srcNode.snapshot && Array.isArray(srcNode.snapshot.refs)) {
        var firstImg = srcNode.snapshot.refs.find(function (r) { return r && r.url; });
        if (firstImg) return { url: firstImg.url, title: firstImg.name || 'Router Ref', nodeId: srcNode.id };
      }
      // 4. 其他抠图或放大节点产物
      if ((srcNode.type === 'matting' || srcNode.type === 'upscale') && srcNode.resultUrl) {
        return { url: srcNode.resultUrl, title: srcNode.title || srcNode.type, nodeId: srcNode.id };
      }
    }
    return null;
  }

  /* 检查图片尺寸并生成像素适配建议 */
  function evaluatePixelRange(width, height, modelKey) {
    if (!width || !height) return { text: L('未检测到图片尺寸', 'Image dimensions unknown'), status: 'info' };
    var maxDim = Math.max(width, height);
    var info = MATTING_MODELS_INFO[modelKey] || MATTING_MODELS_INFO['birefnet_rmbg'];

    if (maxDim > info.maxPx) {
      return {
        text: L('⚠️ 当前尺寸 (' + width + '×' + height + ') 略高于推荐上限 (' + info.maxPx + 'px)，后端将自适应分块优化',
                '⚠️ Resolution (' + width + '×' + height + ') exceeds recommended max (' + info.maxPx + 'px)'),
        status: 'warning'
      };
    } else if (maxDim < info.minPx) {
      return {
        text: L('ℹ️ 当前尺寸 (' + width + '×' + height + ') 偏小，建议先经放大节点超分后再抠图效果更佳',
                'ℹ️ Resolution (' + width + '×' + height + ') is small, upscale first for better result'),
        status: 'notice'
      };
    } else {
      return {
        text: L('✅ 当前尺寸 (' + width + '×' + height + ') 完美适配【' + info.name.split(' ')[0] + '】最佳像素区间',
                '✅ Resolution (' + width + '×' + height + ') perfectly fits optimal range'),
        status: 'success'
      };
    }
  }

  /* 渲染 Matting 节点 UI */
  function renderMattingBody(node, container) {
    node.mattingModel = node.mattingModel || 'birefnet_rmbg';
    node.outputMode = node.outputMode || 'rgba'; // rgba, mask, solid
    node.solidColor = node.solidColor || '#FFFFFF';
    node.featherRadius = node.featherRadius != null ? node.featherRadius : 0;

    var upstream = findUpstreamImage(node.id);
    var activeModelInfo = MATTING_MODELS_INFO[node.mattingModel] || MATTING_MODELS_INFO['birefnet_rmbg'];

    var html = '';
    html += '<div class="matting-node-container" style="display:flex; flex-direction:column; gap:10px; font-size:12px; color:#ddd; min-width:320px; padding:2px;">';

    /* 1. 适用像素范围与技术说明面板（用户核心需求） */
    html += '<div class="matting-spec-card" style="background:rgba(30,35,48,0.85); border:1px solid rgba(80,120,200,0.3); border-radius:6px; padding:8px 10px; line-height:1.45;">';
    html += '  <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:4px;">';
    html += '    <span style="font-weight:600; color:#8ab4f8; font-size:12px;">📐 ' + escapeHtmlSafe(L('抠图方式与适用像素范围', 'Matting Method & Pixel Specs')) + '</span>';
    html += '    <span style="font-size:10px; background:#1a73e8; color:#fff; padding:1px 5px; border-radius:3px;">' + escapeHtmlSafe(activeModelInfo.tag) + '</span>';
    html += '  </div>';
    html += '  <div style="font-size:11px; color:#cbd5e1; margin-bottom:3px;">';
    html += '    <b>' + escapeHtmlSafe(L('最佳像素区间：', 'Optimal Range: ')) + '</b>';
    html += '    <span style="color:#4ade80; font-family:monospace; font-weight:bold;">' + escapeHtmlSafe(activeModelInfo.range) + '</span>';
    html += '  </div>';
    html += '  <div style="font-size:11px; color:#94a3b8;">' + escapeHtmlSafe(activeModelInfo.desc) + '</div>';
    html += '</div>';

    /* 2. 上游图片与实时像素诊断状态 */
    html += '<div class="matting-input-preview" style="background:rgba(18,22,30,0.9); border:1px dashed #3a4556; border-radius:6px; padding:8px; display:flex; gap:10px; align-items:center;">';
    if (upstream && upstream.url) {
      html += '  <img src="' + escapeHtmlSafe(upstream.url) + '" data-matting-preview="input" style="width:54px; height:54px; object-fit:contain; background:#0f172a; border-radius:4px; border:1px solid #475569;" />';
      html += '  <div style="flex:1; overflow:hidden;">';
      html += '    <div style="font-weight:bold; color:#e2e8f0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + escapeHtmlSafe(upstream.title) + '</div>';
      html += '    <div class="matting-pixel-diag" style="font-size:11px; margin-top:2px; color:#38bdf8;">' + escapeHtmlSafe(L('已连接输入源', 'Connected source')) + '</div>';
      html += '  </div>';
    } else {
      html += '  <div style="color:#94a3b8; font-size:11px; padding:6px 2px;">' + escapeHtmlSafe(L('👈 请从左侧连入需要抠图的图片/生成结果', '👈 Connect upstream image node here')) + '</div>';
    }
    html += '</div>';

    /* 3. 参数配置表单 */
    html += '<div style="display:flex; flex-direction:column; gap:6px; background:rgba(25,30,42,0.6); padding:8px; border-radius:6px;">';

    // (1) 抠图算法下拉
    html += '  <div style="display:flex; align-items:center; justify-content:space-between;">';
    html += '    <span style="color:#94a3b8;">' + escapeHtmlSafe(L('抠图算法方式：', 'Algorithm: ')) + '</span>';
    html += '    <select data-matting-control="model" style="background:#0f172a; color:#f1f5f9; border:1px solid #334155; border-radius:4px; padding:3px 6px; font-size:11px; max-width:180px;">';
    Object.keys(MATTING_MODELS_INFO).forEach(function (k) {
      var item = MATTING_MODELS_INFO[k];
      var sel = (node.mattingModel === k) ? ' selected' : '';
      html += '      <option value="' + escapeHtmlSafe(k) + '"' + sel + '>' + escapeHtmlSafe(item.name) + '</option>';
    });
    html += '    </select>';
    html += '  </div>';

    // (2) 输出模式
    html += '  <div style="display:flex; align-items:center; justify-content:space-between;">';
    html += '    <span style="color:#94a3b8;">' + escapeHtmlSafe(L('输出模式：', 'Output Mode: ')) + '</span>';
    html += '    <select data-matting-control="outputMode" style="background:#0f172a; color:#f1f5f9; border:1px solid #334155; border-radius:4px; padding:3px 6px; font-size:11px;">';
    html += '      <option value="rgba"' + (node.outputMode === 'rgba' ? ' selected' : '') + '>' + escapeHtmlSafe(L('透明背景 (PNG RGBA)', 'Transparent PNG')) + '</option>';
    html += '      <option value="mask"' + (node.outputMode === 'mask' ? ' selected' : '') + '>' + escapeHtmlSafe(L('Alpha 遮罩 (黑白 Mask)', 'Alpha Mask (B&W)')) + '</option>';
    html += '      <option value="solid"' + (node.outputMode === 'solid' ? ' selected' : '') + '>' + escapeHtmlSafe(L('纯色底替换 (Solid Color)', 'Solid Background')) + '</option>';
    html += '    </select>';
    html += '  </div>';

    // (3) 纯色底颜色选择器（仅 solid 模式显示）
    if (node.outputMode === 'solid') {
      html += '  <div style="display:flex; align-items:center; justify-content:space-between;">';
      html += '    <span style="color:#94a3b8;">' + escapeHtmlSafe(L('替换背景颜色：', 'Solid Color: ')) + '</span>';
      html += '    <div style="display:flex; align-items:center; gap:6px;">';
      html += '      <input type="color" data-matting-control="solidColor" value="' + escapeHtmlSafe(node.solidColor) + '" style="border:none; width:26px; height:22px; cursor:pointer; background:none;" />';
      html += '      <span style="font-family:monospace; color:#cbd5e1; font-size:11px;">' + escapeHtmlSafe(node.solidColor) + '</span>';
      html += '    </div>';
      html += '  </div>';
    }

    // (4) 边缘羽化
    html += '  <div style="display:flex; align-items:center; justify-content:space-between;">';
    html += '    <span style="color:#94a3b8;">' + escapeHtmlSafe(L('边缘羽化程度：', 'Feather Radius: ')) + '</span>';
    html += '    <div style="display:flex; align-items:center; gap:6px;">';
    html += '      <input type="range" data-matting-control="feather" min="0" max="10" step="1" value="' + escapeHtmlSafe(node.featherRadius) + '" style="width:90px; cursor:pointer;" />';
    html += '      <span style="font-family:monospace; color:#cbd5e1; font-size:11px; width:16px;">' + escapeHtmlSafe(node.featherRadius) + 'px</span>';
    html += '    </div>';
    html += '  </div>';

    html += '</div>';

    /* 4. 一键抠图处理按钮 */
    var btnDisabled = (!upstream || !upstream.url) ? ' disabled' : '';
    html += '<button data-matting-action="run" ' + btnDisabled + ' style="width:100%; padding:7px; background:' + (upstream && upstream.url ? '#2563eb' : '#334155') + '; color:#fff; border:none; border-radius:5px; font-weight:bold; cursor:' + (upstream && upstream.url ? 'pointer' : 'not-allowed') + '; display:flex; align-items:center; justify-content:center; gap:6px;">';
    html += '  <span>✂️ ' + escapeHtmlSafe(L('一键提取前景 / 抠图', 'Run Background Removal')) + '</span>';
    html += '</button>';

    /* 5. 抠图结果展示卡片 */
    if (node.resultUrl) {
      html += '<div class="matting-result-card" style="margin-top:2px; background:#0b0f19; border:1px solid #10b981; border-radius:6px; padding:8px;">';
      html += '  <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">';
      html += '    <span style="color:#10b981; font-weight:600; font-size:11px;">✨ ' + escapeHtmlSafe(L('抠图处理完成', 'Matting Completed')) + '</span>';
      html += '    <span style="color:#64748b; font-size:10px;">' + (node.lastElapsed ? node.lastElapsed + 'ms' : '') + '</span>';
      html += '  </div>';
      html += '  <div style="position:relative; width:100%; height:130px; background-image:linear-gradient(45deg, #1e293b 25%, transparent 25%), linear-gradient(-45deg, #1e293b 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #1e293b 75%), linear-gradient(-45deg, transparent 75%, #1e293b 75%); background-size:16px 16px; background-position:0 0, 0 8px, 8px -8px, -8px 0px; border-radius:4px; display:flex; align-items:center; justify-content:center; overflow:hidden;">';
      html += '    <img src="' + escapeHtmlSafe(node.resultUrl) + '" style="max-width:100%; max-height:100%; object-fit:contain;" />';
      html += '  </div>';
      html += '  <div style="display:flex; justify-content:space-between; margin-top:6px; gap:6px;">';
      html += '    <a href="' + escapeHtmlSafe(node.resultUrl) + '" target="_blank" download style="flex:1; text-align:center; padding:4px; background:#1e293b; color:#38bdf8; text-decoration:none; border-radius:4px; font-size:11px;">📥 ' + escapeHtmlSafe(L('下载图片', 'Download')) + '</a>';
      html += '    <button data-matting-action="copy-url" style="flex:1; padding:4px; background:#1e293b; color:#94a3b8; border:none; border-radius:4px; cursor:pointer; font-size:11px;">📋 ' + escapeHtmlSafe(L('复制路径', 'Copy URL')) + '</button>';
      html += '  </div>';
      html += '</div>';
    }

    html += '</div>';

    container.innerHTML = html;

    // 绑定事件
    bindMattingEvents(node, container, upstream);
  }

  function bindMattingEvents(node, container, upstream) {
    // 阻止输入控件的拖拽冒泡
    var controls = container.querySelectorAll('select, input, button, a');
    controls.forEach(function (ctrl) {
      ctrl.addEventListener('mousedown', function (e) { e.stopPropagation(); }, true);
    });

    // 模型选择
    var modelSel = container.querySelector('[data-matting-control="model"]');
    if (modelSel) {
      modelSel.addEventListener('change', function () {
        node.mattingModel = this.value;
        scheduleSaveSafe();
        renderSafe();
      });
    }

    // 输出模式
    var modeSel = container.querySelector('[data-matting-control="outputMode"]');
    if (modeSel) {
      modeSel.addEventListener('change', function () {
        node.outputMode = this.value;
        scheduleSaveSafe();
        renderSafe();
      });
    }

    // 纯色
    var colorInp = container.querySelector('[data-matting-control="solidColor"]');
    if (colorInp) {
      colorInp.addEventListener('input', function () {
        node.solidColor = this.value;
        scheduleSaveSafe();
      });
      colorInp.addEventListener('change', function () {
        node.solidColor = this.value;
        scheduleSaveSafe();
        renderSafe();
      });
    }

    // 羽化
    var featherInp = container.querySelector('[data-matting-control="feather"]');
    if (featherInp) {
      featherInp.addEventListener('input', function () {
        node.featherRadius = parseInt(this.value, 10) || 0;
        var valSpan = this.parentElement.querySelector('span');
        if (valSpan) valSpan.textContent = node.featherRadius + 'px';
      });
      featherInp.addEventListener('change', function () {
        node.featherRadius = parseInt(this.value, 10) || 0;
        scheduleSaveSafe();
      });
    }

    // 复制 URL
    var copyBtn = container.querySelector('[data-matting-action="copy-url"]');
    if (copyBtn && node.resultUrl) {
      copyBtn.addEventListener('click', function () {
        navigator.clipboard.writeText(node.resultUrl).then(function () {
          copyBtn.textContent = '✅ ' + L('已复制', 'Copied');
          setTimeout(function () { copyBtn.textContent = '📋 ' + L('复制路径', 'Copy URL'); }, 1500);
        });
      });
    }

    // 探测连入图片真实宽高
    if (upstream && upstream.url) {
      var imgObj = new Image();
      imgObj.onload = function () {
        var diag = evaluatePixelRange(imgObj.naturalWidth, imgObj.naturalHeight, node.mattingModel);
        var diagEl = container.querySelector('.matting-pixel-diag');
        if (diagEl) {
          diagEl.textContent = diag.text;
          diagEl.style.color = diag.status === 'warning' ? '#fbbf24' : (diag.status === 'success' ? '#4ade80' : '#38bdf8');
        }
      };
      imgObj.src = upstream.url;
    }

    // 执行抠图
    var runBtn = container.querySelector('[data-matting-action="run"]');
    if (runBtn) {
      runBtn.addEventListener('click', function () {
        if (!upstream || !upstream.url) return;
        runBtn.disabled = true;
        runBtn.innerHTML = '<span>⏳ ' + escapeHtmlSafe(L('正在本地智能抠图中...', 'Processing Matting...')) + '</span>';

        fetch('/api/ext/matting/process', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            image_url: upstream.url,
            model_name: node.mattingModel || 'birefnet_rmbg',
            output_mode: node.outputMode || 'rgba',
            solid_color: node.solidColor || '#FFFFFF',
            feather_radius: node.featherRadius || 0
          })
        })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          if (data && data.success && data.url) {
            node.resultUrl = data.url;
            node.url = data.url; // 兼容标准 image/output
            node.lastElapsed = data.elapsed_ms;
            scheduleSaveSafe();
            renderSafe();
          } else {
            alert(L('抠图失败：', 'Matting failed: ') + (data.error || '未知错误'));
            renderSafe();
          }
        })
        .catch(function (err) {
          alert(L('请求抠图服务异常：', 'Matting service error: ') + err);
          renderSafe();
        });
      });
    }
  }

  function addMattingNode(point) {
    var list = readNodes();
    if (!list) return;
    var pt = point || { x: 300, y: 200 };
    var newNode = {
      id: uidSafe('node_matting'),
      type: NODE_TYPE,
      title: L('智能抠图', 'Matting Node'),
      x: pt.x,
      y: pt.y,
      mattingModel: 'birefnet_rmbg',
      outputMode: 'rgba',
      solidColor: '#FFFFFF',
      featherRadius: 0
    };
    list.push(newNode);
    renderSafe();
    scheduleSaveSafe();
    return newNode;
  }

  /* 扩展节点端口与连线机制 */
  function ensurePorts(el, node) {
    try {
      if (!el.querySelector('.port.in')) {
        el.insertAdjacentHTML('beforeend', '<div class="port in" title="' + escapeHtmlSafe(L('连入待抠图的图片', 'Connect image here')) + '"></div>');
      }
      if (!el.querySelector('.port.out')) {
        el.insertAdjacentHTML('beforeend', '<div class="port out" title="' + escapeHtmlSafe(L('输出抠图结果', 'Drag to connect output')) + '"></div>');
      }
    } catch (e) {}
    try {
      var out = el.querySelector('.port.out');
      if (out) out.onmousedown = function (e) { if (e.button === 0 && !e.shiftKey && typeof startLink === 'function') startLink(e, node.id, 'out'); };
      var inp = el.querySelector('.port.in');
      if (inp) inp.onmousedown = function (e) { if (e.button === 0 && !e.shiftKey && typeof startLink === 'function') startLink(e, node.id, 'in'); };
    } catch (e) {}
  }

  var origRenderNode = window.renderNode;
  if (typeof origRenderNode === 'function') {
    window.renderNode = function (node) {
      var el = origRenderNode.apply(this, arguments);
      try {
        if (!node || node.type !== NODE_TYPE || !el) return el;

        var titleEl = el.querySelector('.node-title');
        if (titleEl) titleEl.textContent = L('✂️ 智能抠图', '✂️ Matting Node');

        var body = el.querySelector('.node-body');
        if (body) {
          renderMattingBody(node, body);
        }
        ensurePorts(el, node);
      } catch (e) {}
      return el;
    };
  }

  /* 扩展生成器连线下游数据源收集 */
  var origGeneratorSources = window.generatorSources;
  if (typeof origGeneratorSources === 'function') {
    window.generatorSources = function (gen) {
      var sources = origGeneratorSources.apply(this, arguments) || [];
      try {
        var conns = readConnections();
        var list = readNodes();
        if (conns && list && gen) {
          var inConns = conns.filter(function (c) { return c && c.to === gen.id; });
          inConns.forEach(function (c) {
            var src = list.find(function (n) { return n && n.id === c.from; });
            if (src && src.type === NODE_TYPE && src.resultUrl) {
              sources.push({ url: src.resultUrl, kind: 'image', name: src.title || 'Matting Output' });
            }
          });
        }
      } catch (e) {}
      return sources;
    };
  }

  /* 扩展连线合法性判断 */
  var origCanConnect = window.canConnect;
  if (typeof origCanConnect === 'function') {
    window.canConnect = function (fromId, toId) {
      try {
        var list = readNodes();
        if (list) {
          var from = list.find(function (n) { return n && n.id === fromId; });
          var to = list.find(function (n) { return n && n.id === toId; });
          if (from && to) {
            if (from.type === NODE_TYPE || to.type === NODE_TYPE) {
              return from.id !== to.id;
            }
          }
        }
      } catch (e) {}
      return origCanConnect.apply(this, arguments);
    };
  }

  /* 扩展右键菜单与创建项 */
  var origMenuAdd = window.menuAdd;
  if (typeof origMenuAdd === 'function') {
    window.menuAdd = function (type) {
      if (type === NODE_TYPE) {
        try { if (typeof closeCreateMenu === 'function') closeCreateMenu(); } catch (e) {}
        var pt = null;
        try { pt = typeof menuPoint !== 'undefined' ? menuPoint : null; } catch (e) {}
        return addMattingNode(pt);
      }
      return origMenuAdd.apply(this, arguments);
    };
  }

  var origCreateNodeByType = window.createNodeByType;
  if (typeof origCreateNodeByType === 'function') {
    window.createNodeByType = function (type, point) {
      if (type === NODE_TYPE) return addMattingNode(point);
      return origCreateNodeByType.apply(this, arguments);
    };
  }

  var origDefaultNodeSize = window.defaultNodeSize;
  if (typeof origDefaultNodeSize === 'function') {
    window.defaultNodeSize = function (type) {
      if (type === NODE_TYPE) return { w: 340, h: 0 };
      return origDefaultNodeSize.apply(this, arguments);
    };
  }

  function refreshIconsSoon() {
    try {
      if (typeof lucide !== 'undefined' && lucide.createIcons) {
        setTimeout(function () { try { lucide.createIcons(); } catch (e) {} }, 0);
      }
    } catch (e) {}
  }

  function ensureMattingMenuButton() {
    try {
      var menu = document.getElementById('createMenu');
      if (!menu || menu.querySelector('[data-feng-matting-menu]')) return;
      var btn = document.createElement('button');
      btn.className = 'menu-btn';
      btn.setAttribute('data-feng-matting-menu', '1');
      btn.innerHTML = '<i data-lucide="scissors" class="w-4 h-4"></i><span>' + escapeHtmlSafe(L('智能抠图', 'Matting Node')) + '</span>';
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        try { if (typeof window.menuAdd === 'function') window.menuAdd(NODE_TYPE); } catch (err) {}
      });
      menu.appendChild(btn);
      refreshIconsSoon();
    } catch (e) {}
  }

  ensureMattingMenuButton();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureMattingMenuButton, { once: true });
  } else {
    setTimeout(ensureMattingMenuButton, 0);
  }
  window.addEventListener('load', ensureMattingMenuButton);
  setInterval(ensureMattingMenuButton, 1000);

  // 包装 openCreateMenu，确保右键时立刻注入
  var origOpenCreateMenu = window.openCreateMenu;
  if (typeof origOpenCreateMenu === 'function') {
    window.openCreateMenu = function () {
      ensureMattingMenuButton();
      return origOpenCreateMenu.apply(this, arguments);
    };
  }

})();
