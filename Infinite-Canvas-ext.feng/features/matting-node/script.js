/*!
 * canvas-ext-matting.js — 本地智能抠图节点 (feng feature)
 *
 * 优化重点：
 * 1. 深度适配 Canvas 极简原生主题色彩（告别刺眼杂色，优雅灰阶/毛玻璃质感）；
 * 2. 规范与算法描述默认折叠隐藏，点击标签/箭头按需展开；
 * 3. 完整支持多图同时输入，横向展示所有连入图片的缩略图与选择；
 * 4. 全场景格式与像素诊断反馈：格式支持状态、像素匹配度、超大/过小预警全反馈；
 * 5. 扣完后自动在右侧创建/填充标准 OUTPUT 输出节点（类似 API 节点的完整输出呈现）；
 * 6. 支持单图与多图一键批量抠图处理及结果展示。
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
      range: '1024×1024 ~ 4096×4096',
      desc: L('双向参考网络架构，对发丝、婚纱透明薄纱、玻璃微边缘细节还原最强。', 'BiRefNet architecture, best for hair, veil transparency and glass edges.'),
      minPx: 512,
      maxPx: 4096
    },
    'u2net_isnet': {
      name: L('IS-Net / Rembg 通用 (极速通用)', 'IS-Net / Rembg (Fast General)'),
      tag: L('通用秒出', 'Fast General'),
      range: '512×512 ~ 2048×2048',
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

  /* 寻找所有连入的上游图片（支持多输入） */
  function findUpstreamImages(nodeId) {
    var conns = readConnections();
    var list = readNodes();
    if (!conns || !list) return [];

    var items = [];
    var seen = Object.create(null);

    var inConns = conns.filter(function (c) { return c && c.to === nodeId; });
    for (var i = 0; i < inConns.length; i++) {
      var srcId = inConns[i].from;
      var srcNode = list.find(function (n) { return n && n.id === srcId; });
      if (!srcNode) continue;

      if (srcNode.type === 'image' && srcNode.url) {
        if (!seen[srcNode.url]) {
          seen[srcNode.url] = true;
          items.push({ url: srcNode.url, title: srcNode.title || srcNode.name || 'Image', nodeId: srcNode.id });
        }
      }
      if (srcNode.url || (srcNode.output && srcNode.output.url)) {
        var u = srcNode.url || srcNode.output.url;
        if (u && !seen[u]) {
          seen[u] = true;
          items.push({ url: u, title: srcNode.title || srcNode.name || srcNode.type, nodeId: srcNode.id });
        }
      }
      if (srcNode.type === 'router' && srcNode.snapshot && Array.isArray(srcNode.snapshot.refs)) {
        srcNode.snapshot.refs.forEach(function (r) {
          if (r && r.url && !seen[r.url]) {
            seen[r.url] = true;
            items.push({ url: r.url, title: r.name || 'Router Ref', nodeId: srcNode.id });
          }
        });
      }
      if (srcNode.type === 'matting' || srcNode.type === 'upscale') {
        if (Array.isArray(srcNode.resultUrls) && srcNode.resultUrls.length > 0) {
          srcNode.resultUrls.forEach(function (u2) {
            if (u2 && !seen[u2]) {
              seen[u2] = true;
              items.push({ url: u2, title: srcNode.title || srcNode.name || srcNode.type, nodeId: srcNode.id });
            }
          });
        } else if (srcNode.resultUrl && !seen[srcNode.resultUrl]) {
          seen[srcNode.resultUrl] = true;
          items.push({ url: srcNode.resultUrl, title: srcNode.title || srcNode.name || srcNode.type, nodeId: srcNode.id });
        }
      }
    }
    return items;
  }

  /* 格式检查与合法性判断 */
  function evaluateFormat(url) {
    if (!url) return { valid: false, ext: '', text: L('未提供图片', 'No image') };
    var clean = String(url).split('?')[0].toLowerCase();
    if (clean.startsWith('data:image/')) {
      var match = clean.match(/data:image\/([a-z0-9+]+);/);
      return { valid: true, ext: (match && match[1]) ? match[1].toUpperCase() : 'IMG', text: 'Data URL' };
    }
    var m = clean.match(/\.(png|jpe?g|webp|bmp|tiff?|gif)$/);
    if (m) {
      return { valid: true, ext: m[1].toUpperCase(), text: m[1].toUpperCase() };
    }
    if (clean.match(/\.(mp4|mov|avi|webm|mkv|mp3|wav)$/)) {
      return { valid: false, ext: 'VIDEO', text: L('格式不支持 (仅支持图片文件)', 'Unsupported format (Images only)') };
    }
    return { valid: true, ext: 'IMG', text: 'Image' };
  }

  /* 像素范围与匹配诊断 */
  function evaluatePixelRange(width, height, modelKey, formatInfo) {
    if (!formatInfo.valid) {
      return { text: '❌ ' + formatInfo.text, status: 'error', code: 'invalid_format' };
    }
    if (!width || !height) {
      return { text: L('正在读取图片信息...', 'Reading image specs...'), status: 'info', code: 'loading' };
    }

    var maxDim = Math.max(width, height);
    var info = MATTING_MODELS_INFO[modelKey] || MATTING_MODELS_INFO['birefnet_rmbg'];
    var fmtLabel = '[' + formatInfo.ext + ' ' + width + '×' + height + ']';

    if (maxDim > info.maxPx) {
      return {
        text: '⚠️ ' + fmtLabel + ' ' + L('分辨率偏大 (上限' + info.maxPx + 'px)，系统将自动优化分块', 'Resolution exceeds ' + info.maxPx + 'px, will auto-chunk'),
        status: 'warning',
        code: 'large'
      };
    } else if (maxDim < info.minPx) {
      return {
        text: 'ℹ️ ' + fmtLabel + ' ' + L('分辨率偏小 (建议≥' + info.minPx + 'px)，建议先经图片放大超分后再抠图', 'Low resolution, recommend upscale first'),
        status: 'notice',
        code: 'small'
      };
    } else {
      return {
        text: '✅ ' + fmtLabel + ' ' + L('格式与分辨率完美匹配 · 最佳发丝精修区间', 'Format & specs match optimal range perfectly'),
        status: 'success',
        code: 'perfect'
      };
    }
  }

  /* 自动创建或填充右侧 OUTPUT 输出节点（类似 API 节点完成后的标准工作流） */
  function autoDeliverToOutputNode(node, outputUrls, compareRef) {
    if (!node || !outputUrls || outputUrls.length === 0) return;
    var list = readNodes();
    var conns = readConnections();
    if (!list || !conns) return;

    var out = null;

    // 1. 尝试调用官方 outputForNode
    try {
      if (typeof window.outputForNode === 'function') {
        out = window.outputForNode(node, 420);
      }
    } catch (e) {}

    // 2. 如果未获取到，手动查找或创建
    if (!out) {
      out = conns
        .filter(function (c) { return c && c.from === node.id; })
        .map(function (c) { return list.find(function (n) { return n && n.id === c.to; }); })
        .find(function (n) { return n && n.type === 'output'; });

      if (!out) {
        out = {
          id: uidSafe('out'),
          type: 'output',
          x: (node.x || 300) + 420,
          y: node.y || 200,
          images: []
        };
        list.push(out);
        conns.push({
          id: uidSafe('c'),
          from: node.id,
          to: out.id
        });
      }
    }

    // 3. 将产物追加到 output 节点
    if (out) {
      try {
        if (typeof window.appendOutputImages === 'function') {
          var metas = outputUrls.map(function () {
            return {
              run: {
                prompt: L('智能抠图', 'Matting'),
                refs: compareRef ? [{ url: compareRef.url, name: compareRef.title || 'Source' }] : []
              }
            };
          });
          window.appendOutputImages(out, outputUrls, compareRef, metas);
        } else {
          out.images = out.images || [];
          outputUrls.forEach(function (u) {
            out.images.push({
              url: u,
              viewed: false,
              run: { prompt: L('智能抠图', 'Matting') }
            });
          });
        }
      } catch (err) {
        console.error('[Matting] append to output error:', err);
      }
    }
  }

  /* 渲染 Matting 节点 UI */
  function renderMattingBody(node, container) {
    node.mattingModel = node.mattingModel || 'birefnet_rmbg';
    node.outputMode = node.outputMode || 'rgba';
    node.solidColor = node.solidColor || '#FFFFFF';
    node.featherRadius = node.featherRadius != null ? node.featherRadius : 0;
    node.selectedInputIdx = node.selectedInputIdx || 0;
    node.descExpanded = !!node.descExpanded;

    var upstreams = findUpstreamImages(node.id);
    if (node.selectedInputIdx >= upstreams.length) {
      node.selectedInputIdx = 0;
    }
    var currentImg = upstreams[node.selectedInputIdx] || null;
    var activeModelInfo = MATTING_MODELS_INFO[node.mattingModel] || MATTING_MODELS_INFO['birefnet_rmbg'];

    var html = '';
    html += '<div class="matting-node-container" style="display:flex; flex-direction:column; gap:8px; font-size:12px; color:var(--text, #f8fafc); min-width:320px; font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,sans-serif;">';

    /* 1. 规范折叠条 */
    html += '<div data-matting-toggle="desc" style="background:var(--soft, #1e293b); border:1px solid var(--line, #334155); border-radius:8px; padding:6px 10px; cursor:pointer; user-select:none; transition:all 0.15s ease;">';
    html += '  <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">';
    html += '    <div style="display:flex; align-items:center; gap:6px; min-width:0; overflow:hidden;">';
    html += '      <span style="font-size:11px; font-weight:700; color:var(--text, #f8fafc); white-space:nowrap;">📐 ' + escapeHtmlSafe(L('抠图规范', 'Matting Specs')) + '</span>';
    html += '      <span style="font-size:10px; background:var(--soft-2, #334155); color:var(--muted, #94a3b8); border:1px solid var(--line, #475569); padding:1px 6px; border-radius:12px; white-space:nowrap;">' + escapeHtmlSafe(activeModelInfo.tag) + '</span>';
    html += '    </div>';
    html += '    <div style="display:flex; align-items:center; gap:4px; font-size:11px; color:var(--muted, #94a3b8);">';
    html += '      <span>' + (node.descExpanded ? escapeHtmlSafe(L('收起', 'Hide')) : escapeHtmlSafe(L('详情', 'Details'))) + '</span>';
    html += '      <span style="font-size:10px; transition:transform 0.15s ease; transform:' + (node.descExpanded ? 'rotate(180deg)' : 'rotate(0deg)') + ';">▼</span>';
    html += '    </div>';
    html += '  </div>';

    if (node.descExpanded) {
      html += '  <div style="margin-top:8px; padding-top:8px; border-top:1px dashed var(--line, #334155); font-size:11px; line-height:1.5;">';
      html += '    <div style="margin-bottom:4px;"><span style="color:var(--muted, #94a3b8);">' + escapeHtmlSafe(L('最佳像素区间：', 'Optimal Range: ')) + '</span><span style="font-weight:600; color:var(--text, #f8fafc); font-family:monospace;">' + escapeHtmlSafe(activeModelInfo.range) + '</span></div>';
      html += '    <div style="color:var(--muted, #94a3b8);">' + escapeHtmlSafe(activeModelInfo.desc) + '</div>';
      html += '  </div>';
    }
    html += '</div>';

    /* 2. 上游图片多输入管理与像素诊断 */
    html += '<div class="matting-input-section" style="background:var(--soft, #1e293b); border:1px solid var(--line, #334155); border-radius:8px; padding:8px;">';

    if (upstreams.length > 0) {
      if (upstreams.length > 1) {
        html += '<div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">';
        html += '  <span style="font-size:11px; font-weight:600; color:var(--muted, #94a3b8);">📥 ' + escapeHtmlSafe(L('已连入输入源', 'Connected Inputs')) + ' (' + upstreams.length + ')</span>';
        html += '  <span style="font-size:10px; color:var(--muted, #94a3b8);">' + escapeHtmlSafe(L('点击切换主焦点', 'Click to focus')) + '</span>';
        html += '</div>';

        html += '<div class="matting-thumb-row" style="display:flex; gap:6px; overflow-x:auto; padding-bottom:4px; margin-bottom:8px;">';
        upstreams.forEach(function (item, idx) {
          var isCur = (idx === node.selectedInputIdx);
          html += '<div data-matting-select-idx="' + idx + '" style="position:relative; flex:0 0 46px; height:46px; border-radius:6px; overflow:hidden; cursor:pointer; border:2px solid ' + (isCur ? 'var(--text, #fff)' : 'var(--line, #334155)') + '; opacity:' + (isCur ? '1' : '0.65') + '; transition:all 0.15s ease;">';
          html += '  <img src="' + escapeHtmlSafe(item.url) + '" style="width:100%; height:100%; object-fit:cover; background:#000;" />';
          html += '  <span style="position:absolute; bottom:0; right:0; background:rgba(0,0,0,0.7); color:#fff; font-size:9px; padding:0 3px; border-top-left-radius:3px;">#' + (idx + 1) + '</span>';
          html += '</div>';
        });
        html += '</div>';
      }

      var fmtInfo = evaluateFormat(currentImg.url);
      html += '<div style="display:flex; gap:8px; align-items:center;">';
      html += '  <img src="' + escapeHtmlSafe(currentImg.url) + '" data-matting-preview="main" style="width:50px; height:50px; object-fit:contain; background:var(--card-solid, #0f172a); border-radius:6px; border:1px solid var(--line, #334155);" />';
      html += '  <div style="flex:1; min-width:0; overflow:hidden;">';
      html += '    <div style="font-weight:600; font-size:11.5px; color:var(--text, #f8fafc); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + escapeHtmlSafe(currentImg.title) + '</div>';
      html += '    <div class="matting-pixel-diag" style="font-size:11px; margin-top:3px; line-height:1.3; color:var(--muted, #94a3b8);">' + escapeHtmlSafe(L('正在检测图片规格...', 'Checking specs...')) + '</div>';
      html += '  </div>';
      html += '</div>';

    } else {
      html += '<div style="color:var(--muted, #94a3b8); font-size:11px; padding:8px 4px; text-align:center;">' + escapeHtmlSafe(L('👈 请从左侧连入需要抠图的图片节点', '👈 Connect upstream image node here')) + '</div>';
    }

    html += '</div>';

    /* 3. 参数配置表单 */
    html += '<div style="display:flex; flex-direction:column; gap:6px; background:var(--soft, #1e293b); padding:8px 10px; border-radius:8px; border:1px solid var(--line, #334155);">';

    // (1) 抠图算法下拉
    html += '  <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">';
    html += '    <span style="color:var(--muted, #94a3b8); font-size:11px;">' + escapeHtmlSafe(L('算法模型：', 'Algorithm: ')) + '</span>';
    html += '    <select data-matting-control="model" style="background:var(--card-solid, #0f172a); color:var(--text, #f8fafc); border:1px solid var(--line, #334155); border-radius:6px; padding:4px 8px; font-size:11px; outline:none; max-width:180px;">';
    Object.keys(MATTING_MODELS_INFO).forEach(function (k) {
      var item = MATTING_MODELS_INFO[k];
      var sel = (node.mattingModel === k) ? ' selected' : '';
      html += '      <option value="' + escapeHtmlSafe(k) + '"' + sel + '>' + escapeHtmlSafe(item.name) + '</option>';
    });
    html += '    </select>';
    html += '  </div>';

    // (2) 输出模式
    html += '  <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">';
    html += '    <span style="color:var(--muted, #94a3b8); font-size:11px;">' + escapeHtmlSafe(L('输出模式：', 'Output Mode: ')) + '</span>';
    html += '    <select data-matting-control="outputMode" style="background:var(--card-solid, #0f172a); color:var(--text, #f8fafc); border:1px solid var(--line, #334155); border-radius:6px; padding:4px 8px; font-size:11px; outline:none;">';
    html += '      <option value="rgba"' + (node.outputMode === 'rgba' ? ' selected' : '') + '>' + escapeHtmlSafe(L('透明背景 (PNG RGBA)', 'Transparent PNG')) + '</option>';
    html += '      <option value="mask"' + (node.outputMode === 'mask' ? ' selected' : '') + '>' + escapeHtmlSafe(L('Alpha 遮罩 (黑白 Mask)', 'Alpha Mask (B&W)')) + '</option>';
    html += '      <option value="solid"' + (node.outputMode === 'solid' ? ' selected' : '') + '>' + escapeHtmlSafe(L('纯色底替换 (Solid Color)', 'Solid Background')) + '</option>';
    html += '    </select>';
    html += '  </div>';

    // (3) 纯色底选择器
    if (node.outputMode === 'solid') {
      html += '  <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">';
      html += '    <span style="color:var(--muted, #94a3b8); font-size:11px;">' + escapeHtmlSafe(L('替换背景色：', 'Solid Color: ')) + '</span>';
      html += '    <div style="display:flex; align-items:center; gap:6px;">';
      html += '      <input type="color" data-matting-control="solidColor" value="' + escapeHtmlSafe(node.solidColor) + '" style="border:none; width:24px; height:22px; cursor:pointer; background:none; padding:0;" />';
      html += '      <span style="font-family:monospace; color:var(--text, #f8fafc); font-size:11px;">' + escapeHtmlSafe(node.solidColor) + '</span>';
      html += '    </div>';
      html += '  </div>';
    }

    // (4) 边缘羽化
    html += '  <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">';
    html += '    <span style="color:var(--muted, #94a3b8); font-size:11px;">' + escapeHtmlSafe(L('边缘羽化：', 'Feather Radius: ')) + '</span>';
    html += '    <div style="display:flex; align-items:center; gap:6px;">';
    html += '      <input type="range" data-matting-control="feather" min="0" max="10" step="1" value="' + escapeHtmlSafe(node.featherRadius) + '" style="width:85px; cursor:pointer; accent-color:var(--text, #fff);" />';
    html += '      <span style="font-family:monospace; color:var(--text, #f8fafc); font-size:11px; width:16px;">' + escapeHtmlSafe(node.featherRadius) + 'px</span>';
    html += '    </div>';
    html += '  </div>';

    html += '</div>';

    /* 4. 一键处理按钮 */
    var hasInputs = (upstreams.length > 0);
    var runBtnLabel = (upstreams.length > 1)
      ? ('✂️ ' + L('一键批量抠图 (' + upstreams.length + '张)', 'Run Batch Matting (' + upstreams.length + ')'))
      : ('✂️ ' + L('一键提取前景 / 抠图', 'Run Matting'));

    html += '<button data-matting-action="run" ' + (hasInputs ? '' : 'disabled') + ' style="width:100%; padding:8px 12px; background:var(--strong, #111827); color:var(--strong-text, #fff); border:1px solid var(--line, #334155); border-radius:10px; font-weight:700; font-size:12px; cursor:' + (hasInputs ? 'pointer' : 'not-allowed') + '; opacity:' + (hasInputs ? '1' : '0.45') + '; display:flex; align-items:center; justify-content:center; gap:6px; box-shadow:0 2px 6px rgba(0,0,0,0.12); transition:all 0.15s ease;">';
    html += '  <span>' + escapeHtmlSafe(runBtnLabel) + '</span>';
    html += '</button>';

    /* 5. 结果卡片展示 */
    var hasResults = (node.resultUrl || (Array.isArray(node.resultUrls) && node.resultUrls.length > 0));
    if (hasResults) {
      var displayUrl = node.resultUrl || node.resultUrls[0];
      html += '<div class="matting-result-card" style="margin-top:2px; background:var(--soft, #1e293b); border:1px solid var(--line, #334155); border-radius:8px; padding:8px;">';
      html += '  <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">';
      html += '    <span style="font-weight:700; font-size:11px; color:var(--text, #f8fafc);">✨ ' + escapeHtmlSafe(L('抠图完成 · 已输出至右侧节点', 'Done · Delivered to Output')) + (node.resultUrls && node.resultUrls.length > 1 ? ' (' + node.resultUrls.length + '张)' : '') + '</span>';
      html += '    <span style="color:var(--muted, #94a3b8); font-size:10px;">' + (node.lastElapsed ? node.lastElapsed + 'ms' : '') + '</span>';
      html += '  </div>';

      html += '  <div style="position:relative; width:100%; height:130px; background-image:linear-gradient(45deg, rgba(255,255,255,0.06) 25%, transparent 25%), linear-gradient(-45deg, rgba(255,255,255,0.06) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(255,255,255,0.06) 75%), linear-gradient(-45deg, transparent 75%, rgba(255,255,255,0.06) 75%); background-size:16px 16px; background-color:var(--card-solid, #0f172a); border-radius:6px; display:flex; align-items:center; justify-content:center; overflow:hidden; border:1px solid var(--line, #334155);">';
      html += '    <img src="' + escapeHtmlSafe(displayUrl) + '" style="max-width:100%; max-height:100%; object-fit:contain;" />';
      html += '  </div>';

      html += '  <div style="display:flex; justify-content:space-between; margin-top:6px; gap:6px;">';
      html += '    <a href="' + escapeHtmlSafe(displayUrl) + '" target="_blank" download style="flex:1; text-align:center; padding:5px; background:var(--card-solid, #0f172a); color:var(--text, #f8fafc); border:1px solid var(--line, #334155); text-decoration:none; border-radius:6px; font-size:11px; font-weight:600;">📥 ' + escapeHtmlSafe(L('下载图片', 'Download')) + '</a>';
      html += '    <button data-matting-action="copy-url" style="flex:1; padding:5px; background:var(--card-solid, #0f172a); color:var(--muted, #94a3b8); border:1px solid var(--line, #334155); border-radius:6px; cursor:pointer; font-size:11px;">📋 ' + escapeHtmlSafe(L('复制路径', 'Copy URL')) + '</button>';
      html += '  </div>';
      html += '</div>';
    }

    html += '</div>';

    container.innerHTML = html;

    // 绑定事件
    bindMattingEvents(node, container, upstreams, currentImg);
  }

  function bindMattingEvents(node, container, upstreams, currentImg) {
    var controls = container.querySelectorAll('select, input, button, a, [data-matting-toggle], [data-matting-select-idx]');
    controls.forEach(function (ctrl) {
      ctrl.addEventListener('mousedown', function (e) { e.stopPropagation(); }, true);
      ctrl.addEventListener('pointerdown', function (e) { e.stopPropagation(); }, true);
    });

    var toggleBtn = container.querySelector('[data-matting-toggle="desc"]');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        node.descExpanded = !node.descExpanded;
        scheduleSaveSafe();
        renderSafe();
      });
    }

    var thumbItems = container.querySelectorAll('[data-matting-select-idx]');
    thumbItems.forEach(function (thumb) {
      thumb.addEventListener('click', function (e) {
        e.stopPropagation();
        var idx = parseInt(this.getAttribute('data-matting-select-idx'), 10) || 0;
        node.selectedInputIdx = idx;
        scheduleSaveSafe();
        renderSafe();
      });
    });

    var modelSel = container.querySelector('[data-matting-control="model"]');
    if (modelSel) {
      modelSel.addEventListener('change', function () {
        node.mattingModel = this.value;
        scheduleSaveSafe();
        renderSafe();
      });
    }

    var modeSel = container.querySelector('[data-matting-control="outputMode"]');
    if (modeSel) {
      modeSel.addEventListener('change', function () {
        node.outputMode = this.value;
        scheduleSaveSafe();
        renderSafe();
      });
    }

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

    var copyBtn = container.querySelector('[data-matting-action="copy-url"]');
    if (copyBtn) {
      copyBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        var u = node.resultUrl || (node.resultUrls && node.resultUrls[0]) || '';
        if (u) {
          navigator.clipboard.writeText(u).then(function () {
            copyBtn.textContent = '✅ ' + L('已复制', 'Copied');
            setTimeout(function () { copyBtn.textContent = '📋 ' + L('复制路径', 'Copy URL'); }, 1500);
          });
        }
      });
    }

    if (currentImg && currentImg.url) {
      var fmtInfo = evaluateFormat(currentImg.url);
      var diagEl = container.querySelector('.matting-pixel-diag');

      if (!fmtInfo.valid) {
        if (diagEl) {
          diagEl.textContent = '❌ ' + fmtInfo.text;
          diagEl.style.color = '#ef4444';
        }
      } else {
        var imgObj = new Image();
        imgObj.onload = function () {
          var diag = evaluatePixelRange(imgObj.naturalWidth, imgObj.naturalHeight, node.mattingModel, fmtInfo);
          if (diagEl) {
            diagEl.textContent = diag.text;
            if (diag.status === 'success') {
              diagEl.style.color = '#22c55e';
            } else if (diag.status === 'warning') {
              diagEl.style.color = '#eab308';
            } else if (diag.status === 'notice') {
              diagEl.style.color = '#38bdf8';
            } else {
              diagEl.style.color = 'var(--muted, #94a3b8)';
            }
          }
        };
        imgObj.onerror = function () {
          if (diagEl) {
            diagEl.textContent = '⚠️ ' + L('无法加载图片文件，请检查上游节点', 'Failed to load image');
            diagEl.style.color = '#ef4444';
          }
        };
        imgObj.src = currentImg.url;
      }
    }

    // 执行抠图
    var runBtn = container.querySelector('[data-matting-action="run"]');
    if (runBtn) {
      runBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (!upstreams || upstreams.length === 0) return;
        runBtn.disabled = true;
        runBtn.innerHTML = '<span>⏳ ' + escapeHtmlSafe(L('正在本地智能抠图中...', 'Processing Matting...')) + '</span>';

        var reqBody = {
          model_name: node.mattingModel || 'birefnet_rmbg',
          output_mode: node.outputMode || 'rgba',
          solid_color: node.solidColor || '#FFFFFF',
          feather_radius: node.featherRadius || 0
        };

        if (upstreams.length > 1) {
          reqBody.image_urls = upstreams.map(function (u) { return u.url; });
        } else {
          reqBody.image_url = upstreams[0].url;
        }

        fetch('/api/ext/matting/process', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(reqBody)
        })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          if (data && data.success) {
            var allUrls = [];
            if (data.results && Array.isArray(data.results)) {
              node.resultUrls = data.results.map(function (r) { return r.url; }).filter(Boolean);
              node.resultUrl = node.resultUrls[0] || '';
              node.url = node.resultUrl;
              node.lastElapsed = data.elapsed_ms;
              allUrls = node.resultUrls;
            } else if (data.url) {
              node.resultUrl = data.url;
              node.resultUrls = [data.url];
              node.url = data.url;
              node.lastElapsed = data.elapsed_ms;
              allUrls = [data.url];
            }

            // 核心：自动在右侧创建/填充标准 OUTPUT 节点！
            autoDeliverToOutputNode(node, allUrls, currentImg);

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
      featherRadius: 0,
      descExpanded: false
    };
    list.push(newNode);
    renderSafe();
    scheduleSaveSafe();
    return newNode;
  }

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
            if (src && src.type === NODE_TYPE) {
              if (Array.isArray(src.resultUrls) && src.resultUrls.length > 0) {
                src.resultUrls.forEach(function (u, i) {
                  sources.push({ url: u, kind: 'image', name: (src.title || 'Matting Output') + ' #' + (i + 1) });
                });
              } else if (src.resultUrl) {
                sources.push({ url: src.resultUrl, kind: 'image', name: src.title || 'Matting Output' });
              }
            }
          });
        }
      } catch (e) {}
      return sources;
    };
  }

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

  var origOpenCreateMenu = window.openCreateMenu;
  if (typeof origOpenCreateMenu === 'function') {
    window.openCreateMenu = function () {
      ensureMattingMenuButton();
      return origOpenCreateMenu.apply(this, arguments);
    };
  }

})();
