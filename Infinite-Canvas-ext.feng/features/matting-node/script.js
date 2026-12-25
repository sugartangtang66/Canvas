/*!
 * canvas-ext-matting.js — 本地智能抠图节点 (feng feature)
 *
 * 优化重点：
 * 1. 支持自定义并发数设置 (1 / 2 / 3 / 4 线程并行)；
 * 2. 多通道实时动态独立进度条 (总进度条 + 多通道并发泳道进度卡片)；
 * 3. 类似 API 生成节点：处理完成实时在右侧创建并连线标准 OUTPUT 节点，支持逐张即时上屏；
 * 4. 深度适配 Canvas 极简原生主题色彩（优雅灰阶/毛玻璃质感）；
 * 5. 规范与算法描述默认折叠隐藏，点击标签/箭头按需展开；
 * 6. 完整支持多图同时输入，横向展示所有连入图片的缩略图与选择；
 * 7. 全场景格式与像素诊断反馈：格式支持状态、像素匹配度、超大/过小预警全反馈。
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
    'u2net_isnet': {
      name: L('IS-Net / Rembg 通用 AI (深度学习·推荐)', 'IS-Net / Rembg AI (Salient Object)'),
      tag: L('推荐·AI语义分割', 'Rec·AI Salient'),
      range: '512×512 ~ 4096×4096',
      desc: L('深度神经网络显著目标分割，智能识别主体轮廓、镂空内里与抽绳锁扣，主体纯实心不透光。', 'Deep neural network salient object segmentation, preserves hollows and hardware details.'),
      minPx: 256,
      maxPx: 4096
    },
    'birefnet_rmbg': {
      name: L('RMBG-2.0 / BiRefNet (高精发丝级 AI 模型)', 'RMBG-2.0 / BiRefNet (Hair-level AI)'),
      tag: L('发丝精修·双向参考', 'Hair·BiRefNet'),
      range: '1024×1024 ~ 4096×4096',
      desc: L('基于 BiRefNet 双向参考网络，发丝、婚纱透明薄纱、玻璃微边缘细节还原最强。', 'BiRefNet architecture, best for hair, veil transparency and glass edges.'),
      minPx: 512,
      maxPx: 4096
    },
    'ecommerce_solid': {
      name: L('白底商品实心去底 (泛洪算法·秒级)', 'E-Commerce Solid Matting (FloodFill)'),
      tag: L('纯色秒出', 'Fast Solid'),
      range: L('任意分辨率 (500px ~ 4096px+)', 'Unlimited (500px ~ 4096px+)'),
      desc: L('基于外轮廓泛洪与二值连通域算法，适合纯白底或纯色背景商品图。', 'Outer floodfill algorithm for solid white or plain backgrounds.'),
      minPx: 100,
      maxPx: 99999
    },
    'u2net_human': {
      name: L('U2-Net Human (人像专精 AI)', 'U2-Net Human (Portrait AI)'),
      tag: L('人像肢体', 'Portrait AI'),
      range: '512×512 ~ 2048×2048',
      desc: L('针对全身/半身人像肢体姿态与轮廓进行专有人像先验优化。', 'Optimized for full-body / half-body human portraits.'),
      minPx: 384,
      maxPx: 2048
    },
    'chroma_key': {
      name: L('纯色/绿幕色度扣除 (Chroma Key)', 'Chroma Key (Solid Color)'),
      tag: L('纯色零损', 'Lossless'),
      range: L('无限制 (100px ~ 8000px+)', 'Unlimited (100px ~ 8000px+)'),
      desc: L('纯白底、纯绿幕、纯黑底商品图一键无损剔除背景，零耗时。', 'Lossless background keying for solid white, green or black backdrops.'),
      minPx: 100,
      maxPx: 99999
    }
  };

  /* 递归/深度提取任意上游节点的图片资源（支持组、输出块、路由节点及多级生成器） */
  function extractImagesFromNode(srcNode, list, seen, items, visited) {
    if (!srcNode) return;
    visited = visited || Object.create(null);
    if (srcNode.id && visited[srcNode.id]) return;
    if (srcNode.id) visited[srcNode.id] = true;

    // 1. group 组节点：展开组内所有子节点
    if (srcNode.type === 'group' && Array.isArray(srcNode.items)) {
      srcNode.items.forEach(function (childId) {
        var childNode = list.find(function (n) { return n && n.id === childId; });
        if (childNode) {
          extractImagesFromNode(childNode, list, seen, items, visited);
        }
      });
      return;
    }

    // 2. image 节点
    if (srcNode.type === 'image' && srcNode.url) {
      if (!seen[srcNode.url]) {
        seen[srcNode.url] = true;
        items.push({ url: srcNode.url, title: srcNode.title || srcNode.name || 'Image', nodeId: srcNode.id });
      }
      return;
    }

    // 3. output 输出节点：提取 images 列表
    if (srcNode.type === 'output' && Array.isArray(srcNode.images)) {
      srcNode.images.forEach(function (item, idx) {
        var u = typeof item === 'string' ? item : (item && (item.url || item.preview || item.src));
        if (u && !seen[u]) {
          seen[u] = true;
          var t = (item && item.name) || srcNode.title || ('Output #' + (idx + 1));
          items.push({ url: u, title: t, nodeId: srcNode.id });
        }
      });
      return;
    }

    // 4. router 路由节点
    if (srcNode.type === 'router' && srcNode.snapshot && Array.isArray(srcNode.snapshot.refs)) {
      srcNode.snapshot.refs.forEach(function (r) {
        if (r && r.url && !seen[r.url]) {
          seen[r.url] = true;
          items.push({ url: r.url, title: r.name || 'Router Ref', nodeId: srcNode.id });
        }
      });
      return;
    }

    // 5. matting / upscale / outpaint 增强节点
    if (srcNode.type === 'matting' || srcNode.type === 'upscale' || srcNode.type === 'outpaint') {
      if (Array.isArray(srcNode.resultUrls) && srcNode.resultUrls.length > 0) {
        srcNode.resultUrls.forEach(function (u2, idx) {
          if (u2 && !seen[u2]) {
            seen[u2] = true;
            items.push({ url: u2, title: (srcNode.title || srcNode.type) + ' #' + (idx + 1), nodeId: srcNode.id });
          }
        });
      } else if (srcNode.resultUrl && !seen[srcNode.resultUrl]) {
        seen[srcNode.resultUrl] = true;
        items.push({ url: srcNode.resultUrl, title: srcNode.title || srcNode.type, nodeId: srcNode.id });
      }
      return;
    }

    // 6. 生成器节点 generatedOutputs 数组
    if (Array.isArray(srcNode.generatedOutputs) && srcNode.generatedOutputs.length > 0) {
      srcNode.generatedOutputs.forEach(function (item, idx) {
        var u = typeof item === 'string' ? item : (item && (item.url || item.preview));
        if (u && !seen[u]) {
          seen[u] = true;
          var t = (item && item.name) || (srcNode.title || 'Generated') + ' #' + (idx + 1);
          items.push({ url: u, title: t, nodeId: srcNode.id });
        }
      });
      return;
    }

    // 7. 通用 fallback url 或 output.url
    var fallbackUrl = srcNode.url || (srcNode.output && (srcNode.output.url || (Array.isArray(srcNode.output.images) && srcNode.output.images[0])));
    if (fallbackUrl && typeof fallbackUrl === 'string' && !seen[fallbackUrl]) {
      seen[fallbackUrl] = true;
      items.push({ url: fallbackUrl, title: srcNode.title || srcNode.name || srcNode.type || 'Image', nodeId: srcNode.id });
    }
  }

  /* 寻找所有连入的上游图片（支持多输入及组节点多图） */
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
      extractImagesFromNode(srcNode, list, seen, items, Object.create(null));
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
    var info = MATTING_MODELS_INFO[modelKey] || MATTING_MODELS_INFO['u2net_isnet'];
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

  /* 获取或创建右侧标准的 Output 节点 */
  function getOrCreateOutputNode(node) {
    var list = readNodes();
    var conns = readConnections();
    if (!list || !conns || !node) return null;

    var out = conns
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

    if (!Array.isArray(out.images)) {
      out.images = [];
    }
    return out;
  }

  function appendSingleImageToOutput(outputNode, imgUrl, name, runPrompt) {
    if (!outputNode || !imgUrl) return;
    outputNode.images = outputNode.images || [];

    var exists = outputNode.images.some(function (it) {
      var u = (it && typeof it === 'object') ? it.url : it;
      return u === imgUrl;
    });
    if (!exists) {
      outputNode.images.push({
        url: imgUrl,
        name: name || 'Matting Output',
        viewed: false,
        run: { prompt: runPrompt || L('智能抠图', 'Matting') }
      });
    }
  }

  /* 渲染 Matting 节点 UI */
  function renderMattingBody(node, container) {
    node.mattingModel = node.mattingModel || 'u2net_isnet';
    node.outputMode = node.outputMode || 'rgba';
    node.solidColor = node.solidColor || '#FFFFFF';
    node.featherRadius = node.featherRadius != null ? node.featherRadius : 0;
    node.concurrency = node.concurrency || 2; // 默认并发数：2
    node.selectedInputIdx = node.selectedInputIdx || 0;
    node.descExpanded = !!node.descExpanded;
    node.running = !!node.running;
    node.laneStatus = node.laneStatus || [];

    var upstreams = findUpstreamImages(node.id);
    if (node.selectedInputIdx >= upstreams.length) {
      node.selectedInputIdx = 0;
    }
    var currentImg = upstreams[node.selectedInputIdx] || null;
    var activeModelInfo = MATTING_MODELS_INFO[node.mattingModel] || MATTING_MODELS_INFO['u2net_isnet'];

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

    // (3) 并发数设置（需求：抠图可以设置并发数）
    html += '  <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">';
    html += '    <span style="color:var(--muted, #94a3b8); font-size:11px;">' + escapeHtmlSafe(L('处理并发数：', 'Concurrency: ')) + '</span>';
    html += '    <div style="display:flex; gap:4px;">';
    [1, 2, 3, 4].forEach(function (c) {
      var isAct = (node.concurrency === c);
      html += '      <button data-matting-concurrency="' + c + '" style="padding:2px 8px; font-size:11px; font-weight:700; border-radius:6px; border:1px solid ' + (isAct ? 'var(--text, #fff)' : 'var(--line, #334155)') + '; background:' + (isAct ? 'var(--strong, #111827)' : 'var(--card-solid, #0f172a)') + '; color:' + (isAct ? 'var(--strong-text, #fff)' : 'var(--muted, #94a3b8)') + '; cursor:pointer; transition:all 0.15s ease;">' + c + '</button>';
    });
    html += '    </div>';
    html += '  </div>';

    // (4) 边缘羽化
    html += '  <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">';
    html += '    <span style="color:var(--muted, #94a3b8); font-size:11px;">' + escapeHtmlSafe(L('边缘羽化：', 'Feather Radius: ')) + '</span>';
    html += '    <div style="display:flex; align-items:center; gap:6px;">';
    html += '      <input type="range" data-matting-control="feather" min="0" max="10" step="1" value="' + escapeHtmlSafe(node.featherRadius) + '" style="width:85px; cursor:pointer; accent-color:var(--text, #fff);" />';
    html += '      <span style="font-family:monospace; color:var(--text, #f8fafc); font-size:11px; width:16px;">' + escapeHtmlSafe(node.featherRadius) + 'px</span>';
    html += '    </div>';
    html += '  </div>';

    html += '</div>';

    /* 4. 多通道实时动态独立进度条面板（需求：可以显示多个正在抠图的进度条） */
    html += '<div class="matting-multi-progress" style="display:' + (node.running ? 'flex' : 'none') + '; flex-direction:column; gap:6px; background:var(--soft, #1e293b); border:1px solid var(--line, #334155); border-radius:8px; padding:8px 10px;">';

    // (1) 总进度摘要
    html += '  <div style="display:flex; justify-content:space-between; align-items:center; font-size:11px; font-weight:700; color:var(--text, #f8fafc); border-bottom:1px solid var(--line, #334155); padding-bottom:4px;">';
    html += '    <span class="matting-total-status">⚡ ' + escapeHtmlSafe(node.totalStatus || L('正在并行抠图中...', 'Processing in Parallel...')) + '</span>';
    html += '    <span class="matting-total-percent" style="color:#38bdf8; font-family:monospace;">' + (node.totalPercent || 0) + '%</span>';
    html += '  </div>';
    html += '  <div style="width:100%; height:5px; background:var(--card-solid, #0f172a); border-radius:3px; overflow:hidden;">';
    html += '    <div class="matting-total-bar" style="width:' + (node.totalPercent || 0) + '%; height:100%; background:linear-gradient(90deg, #38bdf8, #818cf8); border-radius:3px; transition:width 0.25s ease;"></div>';
    html += '  </div>';

    // (2) 多个并发泳道独立进度条（泳道 1, 泳道 2, ...）
    html += '  <div class="matting-lanes-container" style="display:flex; flex-direction:column; gap:5px; margin-top:4px;">';
    var laneCount = Math.max(1, parseInt(node.concurrency, 10) || 2);
    for (var l = 0; l < laneCount; l++) {
      var lane = (node.laneStatus && node.laneStatus[l]) ? node.laneStatus[l] : { status: L('通道就绪', 'Idle'), name: '', pct: 0, active: false };
      html += '    <div class="matting-lane-item" data-lane-idx="' + l + '" style="background:var(--card-solid, #0f172a); border:1px solid ' + (lane.active ? '#38bdf8' : 'var(--line, #334155)') + '; border-radius:6px; padding:5px 8px; font-size:10.5px;">';
      html += '      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:3px;">';
      html += '        <div style="display:flex; align-items:center; gap:5px; max-width:200px; overflow:hidden; white-space:nowrap; text-overflow:ellipsis;">';
      html += '          <span style="font-weight:700; color:' + (lane.active ? '#38bdf8' : 'var(--muted, #94a3b8)') + ';">[通道 ' + (l + 1) + ']</span>';
      html += '          <span class="matting-lane-name" style="color:var(--text, #f8fafc); overflow:hidden; text-overflow:ellipsis;">' + escapeHtmlSafe(lane.name || lane.status) + '</span>';
      html += '        </div>';
      html += '        <span class="matting-lane-pct" style="font-family:monospace; font-weight:700; color:' + (lane.active ? '#38bdf8' : 'var(--muted, #94a3b8)') + ';">' + (lane.pct || 0) + '%</span>';
      html += '      </div>';
      html += '      <div style="width:100%; height:4px; background:var(--soft, #1e293b); border-radius:2px; overflow:hidden;">';
      html += '        <div class="matting-lane-bar" style="width:' + (lane.pct || 0) + '%; height:100%; background:' + (lane.active ? 'linear-gradient(90deg, #22c55e, #38bdf8)' : 'var(--line, #334155)') + '; border-radius:2px; transition:width 0.2s ease;"></div>';
      html += '      </div>';
      html += '    </div>';
    }
    html += '  </div>';

    html += '</div>';

    /* 5. 一键处理按钮 */
    var hasInputs = (upstreams.length > 0);
    var runBtnLabel = node.running
      ? ('⏳ ' + L('正在并行智能抠图中 (' + (node.concurrency || 2) + '通道)...', 'Processing in Parallel...'))
      : (upstreams.length > 1
          ? ('✂️ ' + L('一键批量抠图 (' + upstreams.length + '张) · ' + (node.concurrency || 2) + '并发', 'Run Batch (' + upstreams.length + ') · ' + (node.concurrency || 2) + ' Workers'))
          : ('✂️ ' + L('一键提取前景 / 抠图', 'Run Matting')));

    html += '<button data-matting-action="run" ' + (hasInputs && !node.running ? '' : 'disabled') + ' style="width:100%; padding:8px 12px; background:var(--strong, #111827); color:var(--strong-text, #fff); border:1px solid var(--line, #334155); border-radius:10px; font-weight:700; font-size:12px; cursor:' + (hasInputs && !node.running ? 'pointer' : 'not-allowed') + '; opacity:' + (hasInputs && !node.running ? '1' : '0.5') + '; display:flex; align-items:center; justify-content:center; gap:6px; box-shadow:0 2px 6px rgba(0,0,0,0.12); transition:all 0.15s ease;">';
    html += '  <span>' + escapeHtmlSafe(runBtnLabel) + '</span>';
    html += '</button>';

    /* 6. 结果卡片展示 */
    var hasResults = (node.resultUrl || (Array.isArray(node.resultUrls) && node.resultUrls.length > 0));
    if (hasResults && !node.running) {
      var displayUrl = node.resultUrl || node.resultUrls[0];
      html += '<div class="matting-result-card" style="margin-top:2px; background:var(--soft, #1e293b); border:1px solid var(--line, #334155); border-radius:8px; padding:8px;">';
      html += '  <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">';
      html += '    <span style="font-weight:700; font-size:11px; color:#22c55e;">✨ ' + escapeHtmlSafe(L('抠图完成 · 已输出至右侧节点', 'Done · Delivered to Output')) + (node.resultUrls && node.resultUrls.length > 1 ? ' (' + node.resultUrls.length + '张)' : '') + '</span>';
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

    bindMattingEvents(node, container, upstreams, currentImg);
  }

  function bindMattingEvents(node, container, upstreams, currentImg) {
    var controls = container.querySelectorAll('select, input, button, a, [data-matting-toggle], [data-matting-select-idx], [data-matting-concurrency]');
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

    // 切换并发数按钮
    var concBtns = container.querySelectorAll('[data-matting-concurrency]');
    concBtns.forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        node.concurrency = parseInt(this.getAttribute('data-matting-concurrency'), 10) || 2;
        scheduleSaveSafe();
        renderSafe();
      });
    });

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

    // 执行并发抠图与多通道独立进度调度
    var runBtn = container.querySelector('[data-matting-action="run"]');
    if (runBtn) {
      runBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (!upstreams || upstreams.length === 0 || node.running) return;

        var conc = Math.max(1, parseInt(node.concurrency, 10) || 2);
        node.running = true;
        node.totalPercent = 0;
        node.totalStatus = L('准备并发处理 (' + conc + '通道)...', 'Preparing ' + conc + ' Workers...');
        node.laneStatus = [];
        for (var i = 0; i < conc; i++) {
          node.laneStatus.push({ status: L('等待任务', 'Waiting'), name: '', pct: 0, active: false });
        }
        renderSafe();

        var total = upstreams.length;
        var completedCount = 0;
        var results = [];
        var outNode = getOrCreateOutputNode(node);
        var t0 = Date.now();
        var queue = upstreams.slice(); // 待处理任务队列

        function updateLanesUI() {
          var totalPct = Math.round((completedCount / total) * 100);
          node.totalPercent = totalPct;
          node.totalStatus = L('正在处理 (' + completedCount + '/' + total + ' 已完成)...', 'Processing (' + completedCount + '/' + total + ')...');
          renderSafe();
        }

        function runWorker(laneIdx) {
          if (queue.length === 0) {
            node.laneStatus[laneIdx] = { status: L('空闲/就绪', 'Idle'), name: '', pct: 100, active: false };
            checkAllDone();
            return;
          }

          var item = queue.shift();
          node.laneStatus[laneIdx] = {
            status: L('抠图中...', 'Processing...'),
            name: item.title || 'Image',
            pct: 20,
            active: true
          };
          updateLanesUI();

          var reqBody = {
            image_url: item.url,
            model_name: node.mattingModel || 'u2net_isnet',
            output_mode: node.outputMode || 'rgba',
            solid_color: node.solidColor || '#FFFFFF',
            feather_radius: node.featherRadius || 0
          };

          // 模拟泳道进度递增
          var progressTimer = setInterval(function () {
            if (node.laneStatus[laneIdx] && node.laneStatus[laneIdx].active) {
              if (node.laneStatus[laneIdx].pct < 85) {
                node.laneStatus[laneIdx].pct += 15;
                updateLanesUI();
              }
            }
          }, 400);

          fetch('/api/ext/matting/process', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(reqBody)
          })
          .then(function (res) { return res.json(); })
          .then(function (data) {
            clearInterval(progressTimer);
            if (data && data.success && data.url) {
              results.push(data);
              node.laneStatus[laneIdx] = { status: L('已完成 ✅', 'Done ✅'), name: item.title, pct: 100, active: false };
              if (outNode) {
                appendSingleImageToOutput(outNode, data.url, item.title, L('智能抠图', 'Matting'));
              }
            } else {
              node.laneStatus[laneIdx] = { status: L('失败 ❌', 'Failed ❌'), name: item.title, pct: 100, active: false };
            }
            completedCount++;
            updateLanesUI();
            runWorker(laneIdx);
          })
          .catch(function (err) {
            clearInterval(progressTimer);
            node.laneStatus[laneIdx] = { status: L('网络异常 ❌', 'Error ❌'), name: item.title, pct: 100, active: false };
            completedCount++;
            updateLanesUI();
            runWorker(laneIdx);
          });
        }

        function checkAllDone() {
          var allLanesIdle = node.laneStatus.every(function (l) { return !l.active; });
          if (allLanesIdle && queue.length === 0) {
            node.running = false;
            node.totalPercent = 100;
            node.totalStatus = L('全部完成！共 ' + results.length + ' 张', 'All Completed (' + results.length + ')');
            node.lastElapsed = Date.now() - t0;
            node.resultUrls = results.map(function (r) { return r.url; }).filter(Boolean);
            node.resultUrl = node.resultUrls[0] || '';
            node.url = node.resultUrl;
            scheduleSaveSafe();
            renderSafe();
          }
        }

        // 启动 N 个并发通道 Worker
        var actualWorkers = Math.min(conc, total);
        for (var w = 0; w < actualWorkers; w++) {
          runWorker(w);
        }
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
      mattingModel: 'u2net_isnet',
      outputMode: 'rgba',
      solidColor: '#FFFFFF',
      featherRadius: 0,
      concurrency: 2,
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
            if (!src || src.type !== NODE_TYPE) return;
            var urls = Array.isArray(src.resultUrls) && src.resultUrls.length > 0
              ? src.resultUrls
              : (src.resultUrl ? [src.resultUrl] : []);
            urls.forEach(function (u, i) {
              if (!u) return;
              var sourceId = src.id + ':generated:' + i + ':' + u;
              if (sources.some(function (item) { return item && (item.id === sourceId || (item.preview === u)); })) return;
              sources.push({
                id: sourceId,
                type: 'generatedImage',
                label: (src.title || 'Matting Output') + ' #' + (i + 1),
                preview: u,
                refs: [{ url: u, kind: 'image', name: (src.title || 'Matting Output') + ' #' + (i + 1), nodeId: src.id }],
                prompt: ''
              });
            });
          });
        }
      } catch (e) {}
      return sources;
    };
  }

  function isEnhancementType(type) {
    return type === 'matting' || type === 'upscale' || type === 'outpaint';
  }

  function isGeneratorType(type) {
    return type === 'generator' || type === 'msgen' || type === 'comfy' || type === 'ltxDirector' || type === 'video' || type === 'rh';
  }

  function wouldCreateLocalCycle(fromId, toId) {
    var conns = readConnections() || [];
    var visited = Object.create(null);
    function walk(id) {
      if (id === fromId) return true;
      if (visited[id]) return false;
      visited[id] = true;
      return conns.some(function (c) { return c && c.from === id && walk(c.to); });
    }
    return walk(toId);
  }

  var origCanConnect = window.canConnect;
  if (typeof origCanConnect === 'function') {
    window.canConnect = function (fromId, toId) {
      try {
        var list = readNodes();
        if (list) {
          var from = list.find(function (n) { return n && n.id === fromId; });
          var to = list.find(function (n) { return n && n.id === toId; });
          if (from && to && (from.type === NODE_TYPE || to.type === NODE_TYPE)) {
            if (from.id === to.id || wouldCreateLocalCycle(from.id, to.id)) return false;
            if (to.type === NODE_TYPE) {
              return from.type === 'image' || from.type === 'group' || from.type === 'output' || from.type === 'router' || isEnhancementType(from.type) || isGeneratorType(from.type);
            }
            if (from.type === NODE_TYPE) {
              return to.type === 'output' || isEnhancementType(to.type) || isGeneratorType(to.type);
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
