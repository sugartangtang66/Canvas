/*!
 * script.js — AI 智能扩图节点 (Infinite-Canvas-ext.feng)
 *
 * 核心特性：
 * 1. 精确像素级外扩：独立指定 Top / Bottom / Left / Right 像素；
 * 2. 常用比例预设与九宫格锚点定位 (1:1, 16:9, 9:16, 4:3, 3:4, 21:9 等)；
 * 3. 填充模式：AI Outpaint 垫底（含黑白 Mask 生成）、透明背景 (PNG RGBA)、纯色填充、边缘高斯模糊、边缘镜像延展；
 * 4. 实时尺寸计算与规格诊断反馈；
 * 5. 多图连入队列管理与自定义并发数调度 (1~4 线程并行)；
 * 6. 多通道独立动态进度条；
 * 7. 类似 API 生成节点：处理完成实时在右侧创建/连线标准 OUTPUT 节点并逐张追加上屏；
 * 8. 完整挂载至原生 #createMenu 右键菜单、菜单添加钩子 (menuAdd) 及端点连线系统 (ports & canConnect)。
 */
(function () {
  'use strict';

  if (window.__fengOutpaintInstalled) return;
  window.__fengOutpaintInstalled = true;

  if (String(window.location.pathname || '').indexOf('canvas') === -1) return;

  var NODE_TYPE = 'outpaint';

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

  /* 扩图模式说明字典 */
  var OUTPAINT_MODES_INFO = {
    'ai_outpaint_model': {
      name: L('AI 智能扩图 (模型生成推理)', 'AI Outpaint (Model Generation)'),
      tag: L('推荐·AI生图', 'Rec·AI Gen'),
      desc: L('自动生成外延底图与专属掩膜后，直接调用 AI 扩散/生图模型无缝补全背景与周边场景景深。', 'Auto-generates padded base & mask, then calls AI image model to seamlessly extend scene.')
    },
    'ai_outpaint': {
      name: L('AI 扩图底图+掩膜 (仅生成 Mask)', 'AI Base + Mask (No Model)'),
      tag: L('辅助·底图Mask', 'Base+Mask'),
      desc: L('生成四周平滑扩展的垫底图与专属黑白 Mask 掩膜，原图置黑 (0)，扩出区域置白 (255)，供下游 Inpaint/ComfyUI 节点连接。', 'Generates padded canvas and matching B&W mask for downstream inpainting/ComfyUI nodes.')
    },
    'transparent': {
      name: L('透明留白背景 (PNG RGBA)', 'Transparent (PNG RGBA)'),
      tag: L('无损留白', 'Alpha PNG'),
      desc: L('将画布扩展并以纯透明 Alpha 通道填充新扩充区域，原图保持原有像素不变。', 'Expands canvas and fills extended padding with transparent alpha channel.')
    },
    'solid': {
      name: L('纯色背景垫充 (Solid Color)', 'Solid Color Fill'),
      tag: L('纯色底色', 'Solid Fill'),
      desc: L('以指定 Hex 颜色（如纯白、纯黑、摄影灰）填充四周扩展的边界区域。', 'Fills new canvas padding with specified solid hex background color.')
    },
    'edge_blur': {
      name: L('边缘高斯模糊过渡 (Edge Blur)', 'Gaussian Edge Blur'),
      tag: L('模糊过渡', 'Blur Fill'),
      desc: L('将原图边缘像素放大并进行高强度高斯模糊作为背景底垫，消除生硬黑边。', 'Expands and blurs outer border pixels to create soft ambient transition.')
    },
    'edge_replicate': {
      name: L('边缘像素镜像延展 (Edge Replicate)', 'Mirror Edge Replicate'),
      tag: L('镜像延展', 'Mirror Fill'),
      desc: L('沿原图四向边界向外进行镜像复制扩展，保持画面边缘色调连续性。', 'Mirrors edge pixels outward to maintain boundary color continuity.')
    }
  };

  /* 寻找所有连入的上游图片 */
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
      if (srcNode.type === 'matting' || srcNode.type === 'upscale' || srcNode.type === 'outpaint') {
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
        name: name || 'Outpaint Output',
        viewed: false,
        run: { prompt: runPrompt || L('AI 智能扩图', 'Outpaint') }
      });
    }
  }

  /* 渲染 Outpaint 节点 UI */
  function renderOutpaintBody(node, container) {
    node.outpaintMode = node.outpaintMode || 'ai_outpaint_model';
    node.padTop = node.padTop != null ? parseInt(node.padTop, 10) : 100;
    node.padBottom = node.padBottom != null ? parseInt(node.padBottom, 10) : 100;
    node.padLeft = node.padLeft != null ? parseInt(node.padLeft, 10) : 100;
    node.padRight = node.padRight != null ? parseInt(node.padRight, 10) : 100;
    node.solidColor = node.solidColor || '#FFFFFF';
    node.prompt = node.prompt != null ? node.prompt : '';
    node.concurrency = node.concurrency || 2;
    node.selectedInputIdx = node.selectedInputIdx || 0;
    node.descExpanded = !!node.descExpanded;
    node.running = !!node.running;
    node.laneStatus = node.laneStatus || [];

    var upstreams = findUpstreamImages(node.id);
    if (node.selectedInputIdx >= upstreams.length) {
      node.selectedInputIdx = 0;
    }
    var currentImg = upstreams[node.selectedInputIdx] || null;
    var activeModeInfo = OUTPAINT_MODES_INFO[node.outpaintMode] || OUTPAINT_MODES_INFO['ai_outpaint_model'];

    var html = '';
    html += '<div class="outpaint-node-container" style="display:flex; flex-direction:column; gap:8px; font-size:12px; color:var(--text, #f8fafc); min-width:320px; font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,sans-serif;">';

    /* 1. 规范折叠条 */
    html += '<div data-outpaint-toggle="desc" style="background:var(--soft, #1e293b); border:1px solid var(--line, #334155); border-radius:8px; padding:6px 10px; cursor:pointer; user-select:none; transition:all 0.15s ease;">';
    html += '  <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">';
    html += '    <div style="display:flex; align-items:center; gap:6px; min-width:0; overflow:hidden;">';
    html += '      <span style="font-size:11px; font-weight:700; color:var(--text, #f8fafc); white-space:nowrap;">🎨 ' + escapeHtmlSafe(L('扩图规范', 'Outpaint Specs')) + '</span>';
    html += '      <span style="font-size:10px; background:var(--soft-2, #334155); color:var(--muted, #94a3b8); border:1px solid var(--line, #475569); padding:1px 6px; border-radius:12px; white-space:nowrap;">' + escapeHtmlSafe(activeModeInfo.tag) + '</span>';
    html += '    </div>';
    html += '    <div style="display:flex; align-items:center; gap:4px; font-size:11px; color:var(--muted, #94a3b8);">';
    html += '      <span>' + (node.descExpanded ? escapeHtmlSafe(L('收起', 'Hide')) : escapeHtmlSafe(L('详情', 'Details'))) + '</span>';
    html += '      <span style="font-size:10px; transition:transform 0.15s ease; transform:' + (node.descExpanded ? 'rotate(180deg)' : 'rotate(0deg)') + ';">▼</span>';
    html += '    </div>';
    html += '  </div>';

    if (node.descExpanded) {
      html += '  <div style="margin-top:8px; padding-top:8px; border-top:1px dashed var(--line, #334155); font-size:11px; line-height:1.5;">';
      html += '    <div style="margin-bottom:4px;"><span style="color:var(--muted, #94a3b8);">' + escapeHtmlSafe(L('模式特性：', 'Mode Feature: ')) + '</span><span style="font-weight:600; color:var(--text, #f8fafc);">' + escapeHtmlSafe(activeModeInfo.name) + '</span></div>';
      html += '    <div style="color:var(--muted, #94a3b8);">' + escapeHtmlSafe(activeModeInfo.desc) + '</div>';
      html += '    <div style="margin-top:4px; color:var(--muted, #94a3b8); font-size:10.5px;">' + escapeHtmlSafe(L('提示：AI 智能扩图将自动外延底图、生成 Mask 并直接调用 AI 扩散生图模型补全自然场景。', 'Tip: AI Outpaint auto-generates padded canvas & mask, then runs model inpainting.')) + '</div>';
      html += '  </div>';
    }
    html += '</div>';

    /* 2. 上游图片连入源 */
    html += '<div class="outpaint-input-section" style="background:var(--soft, #1e293b); border:1px solid var(--line, #334155); border-radius:8px; padding:8px;">';

    if (upstreams.length > 0) {
      if (upstreams.length > 1) {
        html += '<div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">';
        html += '  <span style="font-size:11px; font-weight:600; color:var(--muted, #94a3b8);">📥 ' + escapeHtmlSafe(L('已连入输入源', 'Connected Inputs')) + ' (' + upstreams.length + ')</span>';
        html += '  <span style="font-size:10px; color:var(--muted, #94a3b8);">' + escapeHtmlSafe(L('点击切换主焦点', 'Click to focus')) + '</span>';
        html += '</div>';

        html += '<div class="outpaint-thumb-row" style="display:flex; gap:6px; overflow-x:auto; padding-bottom:4px; margin-bottom:8px;">';
        upstreams.forEach(function (item, idx) {
          var isCur = (idx === node.selectedInputIdx);
          html += '<div data-outpaint-select-idx="' + idx + '" style="position:relative; flex:0 0 46px; height:46px; border-radius:6px; overflow:hidden; cursor:pointer; border:2px solid ' + (isCur ? 'var(--text, #fff)' : 'var(--line, #334155)') + '; opacity:' + (isCur ? '1' : '0.65') + '; transition:all 0.15s ease;">';
          html += '  <img src="' + escapeHtmlSafe(item.url) + '" style="width:100%; height:100%; object-fit:cover; background:#000;" />';
          html += '  <span style="position:absolute; bottom:0; right:0; background:rgba(0,0,0,0.7); color:#fff; font-size:9px; padding:0 3px; border-top-left-radius:3px;">#' + (idx + 1) + '</span>';
          html += '</div>';
        });
        html += '</div>';
      }

      html += '<div style="display:flex; gap:8px; align-items:center;">';
      html += '  <img src="' + escapeHtmlSafe(currentImg.url) + '" data-outpaint-preview="main" style="width:50px; height:50px; object-fit:contain; background:var(--card-solid, #0f172a); border-radius:6px; border:1px solid var(--line, #334155);" />';
      html += '  <div style="flex:1; min-width:0; overflow:hidden;">';
      html += '    <div style="font-weight:600; font-size:11.5px; color:var(--text, #f8fafc); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + escapeHtmlSafe(currentImg.title) + '</div>';
      html += '    <div class="outpaint-pixel-diag" style="font-size:11px; margin-top:3px; line-height:1.3; color:var(--muted, #94a3b8);">' + escapeHtmlSafe(L('正在读取原图尺寸...', 'Reading original size...')) + '</div>';
      html += '  </div>';
      html += '</div>';

    } else {
      html += '<div style="color:var(--muted, #94a3b8); font-size:11px; padding:8px 4px; text-align:center;">' + escapeHtmlSafe(L('👈 请从左侧连入需要外扩画面的图片节点', '👈 Connect upstream image node here')) + '</div>';
    }

    html += '</div>';

    /* 3. 4 向像素调节与扩展配置表单 */
    html += '<div style="display:flex; flex-direction:column; gap:6px; background:var(--soft, #1e293b); padding:8px 10px; border-radius:8px; border:1px solid var(--line, #334155);">';

    // (1) 扩图模式选择
    html += '  <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">';
    html += '    <span style="color:var(--muted, #94a3b8); font-size:11px;">' + escapeHtmlSafe(L('扩图模式：', 'Outpaint Mode: ')) + '</span>';
    html += '    <select data-outpaint-control="outpaintMode" style="background:var(--card-solid, #0f172a); color:var(--text, #f8fafc); border:1px solid var(--line, #334155); border-radius:6px; padding:4px 8px; font-size:11px; outline:none; max-width:180px;">';
    Object.keys(OUTPAINT_MODES_INFO).forEach(function (k) {
      var item = OUTPAINT_MODES_INFO[k];
      var sel = (node.outpaintMode === k) ? ' selected' : '';
      html += '      <option value="' + escapeHtmlSafe(k) + '"' + sel + '>' + escapeHtmlSafe(item.name) + '</option>';
    });
    html += '    </select>';
    html += '  </div>';

    // (2) 提示词输入框（仅 AI 模型扩图展示）
    if (node.outpaintMode === 'ai_outpaint_model') {
      html += '  <div style="margin-top:2px; display:flex; flex-direction:column; gap:4px;">';
      html += '    <div style="display:flex; align-items:center; justify-content:space-between;">';
      html += '      <span style="color:var(--muted, #94a3b8); font-size:11px;">✨ ' + escapeHtmlSafe(L('画面引导提示词 (可选)：', 'Prompt Guide: ')) + '</span>';
      html += '    </div>';
      html += '    <textarea data-outpaint-control="prompt" placeholder="' + escapeHtmlSafe(L('选填：描述扩出区域的内容（如：延伸绿植与自然背景，光影一致）', 'Optional: Describe extension (e.g. extend park road, natural trees, cinematic lighting)')) + '" style="width:100%; height:44px; background:var(--card-solid, #0f172a); color:var(--text, #f8fafc); border:1px solid var(--line, #334155); border-radius:6px; padding:4px 6px; font-size:11px; line-height:1.4; resize:none; outline:none; font-family:inherit;">' + escapeHtmlSafe(node.prompt) + '</textarea>';
      html += '  </div>';
    }

    // (3) 纯色填充色选择器（仅 solid 模式生效）
    if (node.outpaintMode === 'solid') {
      html += '  <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">';
      html += '    <span style="color:var(--muted, #94a3b8); font-size:11px;">' + escapeHtmlSafe(L('背景颜色：', 'Bg Color: ')) + '</span>';
      html += '    <div style="display:flex; align-items:center; gap:6px;">';
      html += '      <input type="color" data-outpaint-control="solidColor" value="' + escapeHtmlSafe(node.solidColor) + '" style="width:28px; height:24px; border:none; border-radius:4px; cursor:pointer; background:transparent;" />';
      html += '      <input type="text" data-outpaint-control="solidColorText" value="' + escapeHtmlSafe(node.solidColor) + '" style="width:70px; background:var(--card-solid, #0f172a); color:var(--text, #f8fafc); border:1px solid var(--line, #334155); border-radius:4px; padding:2px 6px; font-size:11px; text-transform:uppercase; font-family:monospace;" />';
      html += '    </div>';
      html += '  </div>';
    }

    // (4) 4 方向外扩像素输入（Top / Bottom / Left / Right）
    html += '  <div style="margin-top:4px; border-top:1px dashed var(--line, #334155); padding-top:6px;">';
    html += '    <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:4px;">';
    html += '      <span style="font-size:11px; font-weight:600; color:var(--text, #f8fafc);">📐 ' + escapeHtmlSafe(L('四向外扩像素 (px)', 'Padding Pixels (px)')) + '</span>';
    html += '      <div style="display:flex; gap:4px;">';
    html += '        <button data-outpaint-preset="all100" style="background:var(--soft-2, #334155); color:var(--text, #f8fafc); border:1px solid var(--line, #475569); border-radius:4px; padding:1px 6px; font-size:10px; cursor:pointer;">+100</button>';
    html += '        <button data-outpaint-preset="all200" style="background:var(--soft-2, #334155); color:var(--text, #f8fafc); border:1px solid var(--line, #475569); border-radius:4px; padding:1px 6px; font-size:10px; cursor:pointer;">+200</button>';
    html += '        <button data-outpaint-preset="clear" style="background:var(--soft-2, #334155); color:var(--muted, #94a3b8); border:1px solid var(--line, #475569); border-radius:4px; padding:1px 6px; font-size:10px; cursor:pointer;">' + escapeHtmlSafe(L('清零', 'Zero')) + '</button>';
    html += '      </div>';
    html += '    </div>';

    html += '    <div style="display:grid; grid-template-columns:1fr 1fr; gap:6px;">';
    html += '      <div style="display:flex; align-items:center; justify-content:space-between; background:var(--card-solid, #0f172a); border:1px solid var(--line, #334155); border-radius:4px; padding:3px 6px;">';
    html += '        <span style="color:var(--muted, #94a3b8); font-size:10.5px;">⬆ ' + escapeHtmlSafe(L('上 (Top)', 'Top')) + '</span>';
    html += '        <input type="number" min="0" max="8000" step="10" data-outpaint-control="padTop" value="' + node.padTop + '" style="width:55px; background:transparent; color:var(--text, #f8fafc); border:none; text-align:right; font-size:11px; outline:none; font-family:monospace;" /> px';
    html += '      </div>';
    html += '      <div style="display:flex; align-items:center; justify-content:space-between; background:var(--card-solid, #0f172a); border:1px solid var(--line, #334155); border-radius:4px; padding:3px 6px;">';
    html += '        <span style="color:var(--muted, #94a3b8); font-size:10.5px;">⬇ ' + escapeHtmlSafe(L('下 (Bottom)', 'Bottom')) + '</span>';
    html += '        <input type="number" min="0" max="8000" step="10" data-outpaint-control="padBottom" value="' + node.padBottom + '" style="width:55px; background:transparent; color:var(--text, #f8fafc); border:none; text-align:right; font-size:11px; outline:none; font-family:monospace;" /> px';
    html += '      </div>';
    html += '      <div style="display:flex; align-items:center; justify-content:space-between; background:var(--card-solid, #0f172a); border:1px solid var(--line, #334155); border-radius:4px; padding:3px 6px;">';
    html += '        <span style="color:var(--muted, #94a3b8); font-size:10.5px;">⬅ ' + escapeHtmlSafe(L('左 (Left)', 'Left')) + '</span>';
    html += '        <input type="number" min="0" max="8000" step="10" data-outpaint-control="padLeft" value="' + node.padLeft + '" style="width:55px; background:transparent; color:var(--text, #f8fafc); border:none; text-align:right; font-size:11px; outline:none; font-family:monospace;" /> px';
    html += '      </div>';
    html += '      <div style="display:flex; align-items:center; justify-content:space-between; background:var(--card-solid, #0f172a); border:1px solid var(--line, #334155); border-radius:4px; padding:3px 6px;">';
    html += '        <span style="color:var(--muted, #94a3b8); font-size:10.5px;">➡ ' + escapeHtmlSafe(L('右 (Right)', 'Right')) + '</span>';
    html += '        <input type="number" min="0" max="8000" step="10" data-outpaint-control="padRight" value="' + node.padRight + '" style="width:55px; background:transparent; color:var(--text, #f8fafc); border:none; text-align:right; font-size:11px; outline:none; font-family:monospace;" /> px';
    html += '      </div>';
    html += '    </div>';
    html += '  </div>';

    // (5) 快捷比例转换与锚点预设
    html += '  <div style="display:flex; align-items:center; justify-content:space-between; margin-top:2px;">';
    html += '    <span style="color:var(--muted, #94a3b8); font-size:10.5px;">' + escapeHtmlSafe(L('快捷画幅比例：', 'Aspect Preset: ')) + '</span>';
    html += '    <div style="display:flex; gap:3px;">';
    html += '      <button data-outpaint-ratio="1:1" style="background:var(--card-solid, #0f172a); color:var(--text, #f8fafc); border:1px solid var(--line, #334155); border-radius:3px; padding:1px 5px; font-size:10px; cursor:pointer;">1:1 正方</button>';
    html += '      <button data-outpaint-ratio="16:9" style="background:var(--card-solid, #0f172a); color:var(--text, #f8fafc); border:1px solid var(--line, #334155); border-radius:3px; padding:1px 5px; font-size:10px; cursor:pointer;">16:9 横屏</button>';
    html += '      <button data-outpaint-ratio="9:16" style="background:var(--card-solid, #0f172a); color:var(--text, #f8fafc); border:1px solid var(--line, #334155); border-radius:3px; padding:1px 5px; font-size:10px; cursor:pointer;">9:16 竖屏</button>';
    html += '      <button data-outpaint-ratio="3:4" style="background:var(--card-solid, #0f172a); color:var(--text, #f8fafc); border:1px solid var(--line, #334155); border-radius:3px; padding:1px 5px; font-size:10px; cursor:pointer;">3:4 电商</button>';
    html += '    </div>';
    html += '  </div>';

    // (6) 并发数设置
    html += '  <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; margin-top:2px;">';
    html += '    <span style="color:var(--muted, #94a3b8); font-size:11px;">' + escapeHtmlSafe(L('并发处理通道：', 'Concurrency: ')) + '</span>';
    html += '    <select data-outpaint-control="concurrency" style="background:var(--card-solid, #0f172a); color:var(--text, #f8fafc); border:1px solid var(--line, #334155); border-radius:6px; padding:3px 8px; font-size:11px; outline:none;">';
    [1, 2, 3, 4].forEach(function (c) {
      var sel = (node.concurrency === c) ? ' selected' : '';
      html += '      <option value="' + c + '"' + sel + '>' + c + ' ' + escapeHtmlSafe(L('通道并行', 'Threads')) + '</option>';
    });
    html += '    </select>';
    html += '  </div>';

    html += '</div>';

    /* 4. 运行按钮与多通道独立进度条 */
    var btnText = upstreams.length > 1
      ? L('🎨 一键批量扩图 (' + upstreams.length + '张)', 'Batch Outpaint (' + upstreams.length + ')')
      : L('🎨 开始智能扩图', 'Start Outpaint');

    html += '<button data-outpaint-action="run" ' + (node.running || upstreams.length === 0 ? 'disabled' : '') + ' style="background:linear-gradient(135deg, #0284c7, #2563eb); color:#fff; border:none; border-radius:8px; padding:9px 14px; font-weight:600; font-size:12px; cursor:' + (node.running || upstreams.length === 0 ? 'not-allowed' : 'pointer') + '; opacity:' + (node.running || upstreams.length === 0 ? '0.6' : '1') + '; transition:all 0.15s ease; box-shadow:0 2px 6px rgba(0,0,0,0.2);">';
    html += escapeHtmlSafe(node.running ? L('⏳ 正在并发扩图中...', 'Processing outpaint...') : btnText);
    html += '</button>';

    // 进度卡片区域
    if (node.running || (Array.isArray(node.laneStatus) && node.laneStatus.length > 0)) {
      html += '<div class="outpaint-progress-card" style="background:var(--soft, #1e293b); border:1px solid var(--line, #334155); border-radius:8px; padding:8px 10px; display:flex; flex-direction:column; gap:6px;">';
      
      var totalDone = 0;
      var totalCount = upstreams.length || 1;
      (node.laneStatus || []).forEach(function (lane) {
        if (lane.status === 'done') totalDone++;
      });
      var overallPercent = Math.min(100, Math.round((totalDone / totalCount) * 100));

      html += '  <div style="display:flex; justify-content:space-between; align-items:center; font-size:11px;">';
      html += '    <span style="font-weight:600; color:var(--text, #f8fafc);">⚡ ' + escapeHtmlSafe(L('多通道处理进度', 'Multi-channel Progress')) + '</span>';
      html += '    <span style="font-family:monospace; color:var(--muted, #94a3b8);">' + totalDone + ' / ' + totalCount + ' (' + overallPercent + '%)</span>';
      html += '  </div>';

      // 总进度条
      html += '  <div style="width:100%; height:6px; background:var(--card-solid, #0f172a); border-radius:3px; overflow:hidden; border:1px solid var(--line, #334155);">';
      html += '    <div style="height:100%; width:' + overallPercent + '%; background:linear-gradient(90deg, #38bdf8, #2563eb); transition:width 0.2s ease;"></div>';
      html += '  </div>';

      // 多通道泳道指示
      html += '  <div style="display:grid; grid-template-columns:repeat(' + (node.concurrency || 2) + ', 1fr); gap:4px; margin-top:2px;">';
      for (var l = 0; l < (node.concurrency || 2); l++) {
        var lane = (node.laneStatus || [])[l] || { name: L('通道', 'Lane') + ' ' + (l + 1), status: 'idle', text: L('空闲', 'Idle') };
        var laneBg = lane.status === 'busy' ? '#0284c7' : (lane.status === 'done' ? '#10b981' : 'var(--soft-2, #334155)');
        html += '    <div style="background:var(--card-solid, #0f172a); border:1px solid var(--line, #334155); border-radius:4px; padding:4px; font-size:10px; display:flex; flex-direction:column; gap:2px;">';
        html += '      <div style="display:flex; align-items:center; gap:4px;">';
        html += '        <span style="display:inline-block; width:6px; height:6px; border-radius:50%; background:' + laneBg + ';"></span>';
        html += '        <span style="font-weight:600; color:var(--text, #f8fafc);">' + escapeHtmlSafe(L('通道', 'Lane') + ' ' + (l + 1)) + '</span>';
        html += '      </div>';
        html += '      <div style="color:var(--muted, #94a3b8); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + escapeHtmlSafe(lane.text || '') + '</div>';
        html += '    </div>';
      }
      html += '  </div>';

      html += '</div>';
    }

    /* 5. 扩图结果快捷操作（如下载底图/复制 Mask 路径） */
    if (node.resultUrl) {
      var isModelOutpaint = (node.outpaintMode === 'ai_outpaint_model');
      var mainBtnLabel = isModelOutpaint ? L('下载 AI 扩图成品', 'Download AI Outpaint') : L('下载扩图底图', 'Download Padded');
      html += '<div style="display:flex; flex-direction:column; gap:4px; margin-top:2px;">';
      html += '  <div style="display:flex; gap:6px;">';
      html += '    <a href="' + escapeHtmlSafe(node.resultUrl) + '" download="' + (isModelOutpaint ? 'outpaint_ai_result.png' : 'outpaint_padded.png') + '" style="flex:1; text-align:center; background:linear-gradient(135deg, #0284c7, #2563eb); color:#fff; border:none; border-radius:6px; padding:6px 8px; font-size:11px; font-weight:600; text-decoration:none; display:flex; align-items:center; justify-content:center; gap:4px; box-shadow:0 1px 4px rgba(0,0,0,0.2);">';
      html += '      📥 ' + escapeHtmlSafe(mainBtnLabel) + '</a>';
      if (node.maskUrl) {
        html += '    <a href="' + escapeHtmlSafe(node.maskUrl) + '" download="outpaint_mask.png" style="flex:1; text-align:center; background:var(--soft, #1e293b); color:var(--text, #f8fafc); border:1px solid var(--line, #334155); border-radius:6px; padding:6px 8px; font-size:11px; text-decoration:none; display:flex; align-items:center; justify-content:center; gap:4px;">';
        html += '      🎭 ' + escapeHtmlSafe(L('下载 Mask 掩膜', 'Download Mask')) + '</a>';
      }
      html += '  </div>';
      if (isModelOutpaint && node.basePaddedUrl && node.basePaddedUrl !== node.resultUrl) {
        html += '  <div style="display:flex; gap:6px;">';
        html += '    <a href="' + escapeHtmlSafe(node.basePaddedUrl) + '" download="outpaint_base_padded.png" style="flex:1; text-align:center; background:var(--card-solid, #0f172a); color:var(--muted, #94a3b8); border:1px dashed var(--line, #334155); border-radius:4px; padding:3px 6px; font-size:10px; text-decoration:none; display:flex; align-items:center; justify-content:center; gap:3px;">';
        html += '      🖼 ' + escapeHtmlSafe(L('查看/下载垫底图', 'Base Padded Image')) + '</a>';
        html += '  </div>';
      }
      html += '</div>';
    }

    html += '</div>';
    container.innerHTML = html;

    // 绑定交互事件
    bindOutpaintEvents(node, container, upstreams);
  }

  /* 绑定事件监听与像素诊断更新 */
  function bindOutpaintEvents(node, container, upstreams) {
    var toggleDesc = container.querySelector('[data-outpaint-toggle="desc"]');
    if (toggleDesc) {
      toggleDesc.onclick = function (e) {
        e.stopPropagation();
        node.descExpanded = !node.descExpanded;
        scheduleSaveSafe();
        renderSafe();
      };
    }

    // 缩略图点击切换
    var thumbs = container.querySelectorAll('[data-outpaint-select-idx]');
    thumbs.forEach(function (el) {
      el.onclick = function (e) {
        e.stopPropagation();
        var idx = parseInt(el.getAttribute('data-outpaint-select-idx'), 10);
        node.selectedInputIdx = isNaN(idx) ? 0 : idx;
        scheduleSaveSafe();
        renderSafe();
      };
    });

    // 模式变更
    var selMode = container.querySelector('[data-outpaint-control="outpaintMode"]');
    if (selMode) {
      selMode.onchange = function () {
        node.outpaintMode = selMode.value;
        scheduleSaveSafe();
        renderSafe();
      };
    }

    // 提示词输入
    var promptInp = container.querySelector('[data-outpaint-control="prompt"]');
    if (promptInp) {
      promptInp.oninput = function () {
        node.prompt = promptInp.value;
        scheduleSaveSafe();
      };
      promptInp.onchange = function () {
        node.prompt = promptInp.value;
        scheduleSaveSafe();
      };
    }

    // 纯色选择
    var colPick = container.querySelector('[data-outpaint-control="solidColor"]');
    var colText = container.querySelector('[data-outpaint-control="solidColorText"]');
    if (colPick && colText) {
      colPick.oninput = function () {
        colText.value = colPick.value.toUpperCase();
        node.solidColor = colPick.value;
        scheduleSaveSafe();
      };
      colText.onchange = function () {
        if (/^#[0-9A-Fa-f]{6}$/.test(colText.value)) {
          colPick.value = colText.value;
          node.solidColor = colText.value;
          scheduleSaveSafe();
        }
      };
    }

    // 四向像素输入
    ['padTop', 'padBottom', 'padLeft', 'padRight'].forEach(function (field) {
      var inp = container.querySelector('[data-outpaint-control="' + field + '"]');
      if (inp) {
        inp.onchange = function () {
          var val = parseInt(inp.value, 10);
          node[field] = isNaN(val) ? 0 : Math.max(0, val);
          scheduleSaveSafe();
          updatePixelDiag(node, container, upstreams);
        };
      }
    });

    // 快捷像素预设
    var btn100 = container.querySelector('[data-outpaint-preset="all100"]');
    if (btn100) {
      btn100.onclick = function (e) {
        e.stopPropagation();
        node.padTop = (node.padTop || 0) + 100;
        node.padBottom = (node.padBottom || 0) + 100;
        node.padLeft = (node.padLeft || 0) + 100;
        node.padRight = (node.padRight || 0) + 100;
        scheduleSaveSafe();
        renderSafe();
      };
    }
    var btn200 = container.querySelector('[data-outpaint-preset="all200"]');
    if (btn200) {
      btn200.onclick = function (e) {
        e.stopPropagation();
        node.padTop = (node.padTop || 0) + 200;
        node.padBottom = (node.padBottom || 0) + 200;
        node.padLeft = (node.padLeft || 0) + 200;
        node.padRight = (node.padRight || 0) + 200;
        scheduleSaveSafe();
        renderSafe();
      };
    }
    var btnClear = container.querySelector('[data-outpaint-preset="clear"]');
    if (btnClear) {
      btnClear.onclick = function (e) {
        e.stopPropagation();
        node.padTop = 0;
        node.padBottom = 0;
        node.padLeft = 0;
        node.padRight = 0;
        scheduleSaveSafe();
        renderSafe();
      };
    }

    // 快捷画幅比例计算
    var ratioButtons = container.querySelectorAll('[data-outpaint-ratio]');
    ratioButtons.forEach(function (btn) {
      btn.onclick = function (e) {
        e.stopPropagation();
        var ratioStr = btn.getAttribute('data-outpaint-ratio');
        applyRatioPreset(node, ratioStr, container, upstreams);
      };
    });

    // 并发数设置
    var selConc = container.querySelector('[data-outpaint-control="concurrency"]');
    if (selConc) {
      selConc.onchange = function () {
        node.concurrency = parseInt(selConc.value, 10) || 2;
        scheduleSaveSafe();
      };
    }

    // 运行按钮
    var runBtn = container.querySelector('[data-outpaint-action="run"]');
    if (runBtn) {
      runBtn.onclick = function (e) {
        e.stopPropagation();
        executeOutpaintTask(node, container, upstreams);
      };
    }

    // 异步探测图片像素尺寸并更新诊断
    updatePixelDiag(node, container, upstreams);
  }

  /* 异步加载图片尺寸并更新诊断信息 */
  function updatePixelDiag(node, container, upstreams) {
    var diagEl = container.querySelector('.outpaint-pixel-diag');
    if (!diagEl) return;

    var cur = upstreams[node.selectedInputIdx] || null;
    if (!cur || !cur.url) {
      diagEl.innerHTML = '<span style="color:var(--muted,#94a3b8);">' + escapeHtmlSafe(L('等待连入输入图...', 'Waiting for input...')) + '</span>';
      return;
    }

    var img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = function () {
      var origW = img.naturalWidth || img.width;
      var origH = img.naturalHeight || img.height;
      node._curImgWidth = origW;
      node._curImgHeight = origH;

      var targetW = origW + (node.padLeft || 0) + (node.padRight || 0);
      var targetH = origH + (node.padTop || 0) + (node.padBottom || 0);

      var fmt = evaluateFormat(cur.url);
      var text = '✅ [' + fmt.ext + '] ' + origW + '×' + origH + ' ➔ <b style="color:var(--text, #f8fafc);">' + targetW + '×' + targetH + '</b> (+' + ((node.padLeft || 0) + (node.padRight || 0)) + 'w, +' + ((node.padTop || 0) + (node.padBottom || 0)) + 'h)';
      diagEl.innerHTML = text;
    };
    img.onerror = function () {
      diagEl.innerHTML = '<span style="color:#ef4444;">❌ ' + escapeHtmlSafe(L('无法读取图片尺寸', 'Cannot read image dimensions')) + '</span>';
    };
    img.src = cur.url;
  }

  /* 应用画幅比例预设 */
  function applyRatioPreset(node, ratioStr, container, upstreams) {
    var cur = upstreams[node.selectedInputIdx] || null;
    var origW = node._curImgWidth || 1024;
    var origH = node._curImgHeight || 1024;

    var parts = ratioStr.split(':').map(function (n) { return parseFloat(n); });
    if (parts.length !== 2 || isNaN(parts[0]) || isNaN(parts[1])) return;
    var targetRatio = parts[0] / parts[1];
    var curRatio = origW / origH;

    if (curRatio < targetRatio) {
      // 宽度不足，需要左右扩展
      var newW = Math.round(origH * targetRatio);
      var diffW = Math.max(0, newW - origW);
      node.padLeft = Math.round(diffW / 2);
      node.padRight = diffW - node.padLeft;
      node.padTop = 0;
      node.padBottom = 0;
    } else {
      // 高度不足，需要上下扩展
      var newH = Math.round(origW / targetRatio);
      var diffH = Math.max(0, newH - origH);
      node.padTop = Math.round(diffH / 2);
      node.padBottom = diffH - node.padTop;
      node.padLeft = 0;
      node.padRight = 0;
    }

    scheduleSaveSafe();
    renderSafe();
  }

  /* 执行并发扩图任务调度 */
  function executeOutpaintTask(node, container, upstreams) {
    if (node.running) return;
    if (!upstreams || upstreams.length === 0) {
      alert(L('请先从左侧连入需要外扩画面的图片节点', 'Please connect an upstream image node first'));
      return;
    }

    node.running = true;
    var concurrency = Math.max(1, Math.min(4, node.concurrency || 2));
    var totalTasks = upstreams.map(function (item, idx) {
      return { idx: idx, item: item, url: item.url, title: item.title };
    });

    node.laneStatus = [];
    for (var i = 0; i < concurrency; i++) {
      node.laneStatus.push({ name: L('通道', 'Lane') + ' ' + (i + 1), status: 'idle', text: L('准备就绪', 'Ready') });
    }

    var outputNode = getOrCreateOutputNode(node);
    scheduleSaveSafe();
    renderSafe();

    var taskQueue = totalTasks.slice();
    var completedCount = 0;

    function runWorker(laneIndex) {
      if (taskQueue.length === 0) {
        node.laneStatus[laneIndex] = { name: L('通道', 'Lane') + ' ' + (laneIndex + 1), status: 'done', text: L('已完成', 'Done') };
        checkAllFinished();
        return;
      }

      var currentTask = taskQueue.shift();
      node.laneStatus[laneIndex] = {
        name: L('通道', 'Lane') + ' ' + (laneIndex + 1),
        status: 'busy',
        text: L('正在扩图: ', 'Outpainting: ') + (currentTask.item.title || ('#' + (currentTask.idx + 1)))
      };
      renderSafe();

      var payload = {
        image_url: currentTask.url,
        fill_mode: node.outpaintMode || 'ai_outpaint_model',
        top: node.padTop || 0,
        bottom: node.padBottom || 0,
        left: node.padLeft || 0,
        right: node.padRight || 0,
        solid_color: node.solidColor || '#FFFFFF',
        prompt: node.prompt || '',
        run_model: (node.outpaintMode === 'ai_outpaint_model')
      };

      fetch('/api/ext/outpaint/process', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      })
      .then(function (res) { return res.json(); })
      .then(function (resData) {
        var itemRes = (resData && resData.data) ? resData.data : resData;
        if (itemRes && itemRes.success) {
          node.resultUrl = itemRes.url;
          node.basePaddedUrl = itemRes.base_padded_url || itemRes.url;
          node.maskUrl = itemRes.mask_url || null;

          if (!Array.isArray(node.resultUrls)) node.resultUrls = [];
          if (!node.resultUrls.includes(itemRes.url)) {
            node.resultUrls.push(itemRes.url);
          }

          if (outputNode) {
            var tw = (itemRes.target_size && itemRes.target_size[0]) || itemRes.target_width || '';
            var th = (itemRes.target_size && itemRes.target_size[1]) || itemRes.target_height || '';
            var sizeStr = (tw && th) ? ' (' + tw + '×' + th + ')' : '';
            var tagLabel = (node.outpaintMode === 'ai_outpaint_model') ? L('AI 模型扩图: +', 'AI Outpaint: +') : L('扩图底图: +', 'Base Outpaint: +');
            appendSingleImageToOutput(
              outputNode,
              itemRes.url,
              (currentTask.item.title || 'Image') + ' (Outpaint' + sizeStr + ')',
              tagLabel + (node.padTop || 0) + 'T,+' + (node.padBottom || 0) + 'B,+' + (node.padLeft || 0) + 'L,+' + (node.padRight || 0) + 'R'
            );
            scheduleSaveSafe();
          }
        } else if (itemRes && !itemRes.success) {
          console.warn('[OutpaintNode] 扩图警告/失败:', itemRes.error);
          if (itemRes.url) {
            node.resultUrl = itemRes.url;
            node.basePaddedUrl = itemRes.base_padded_url || itemRes.url;
            node.maskUrl = itemRes.mask_url || null;
            scheduleSaveSafe();
          }
        }
      })
      .catch(function (err) {
        console.error('[OutpaintNode] 扩图失败:', err);
      })
      .finally(function () {
        completedCount++;
        runWorker(laneIndex);
      });
    }

    function checkAllFinished() {
      if (completedCount >= totalTasks.length) {
        node.running = false;
        scheduleSaveSafe();
        renderSafe();
      }
    }

    // 启动初始并发 worker
    for (var w = 0; w < concurrency; w++) {
      runWorker(w);
    }
  }

  /* 添加扩图节点实例 */
  function addOutpaintNode(point) {
    var list = readNodes();
    if (!list) return;
    var pt = point || { x: 300, y: 200 };
    var newNode = {
      id: uidSafe('node_outpaint'),
      type: NODE_TYPE,
      title: L('AI 智能扩图', 'AI Outpaint'),
      x: pt.x,
      y: pt.y,
      outpaintMode: 'ai_outpaint',
      padTop: 100,
      padBottom: 100,
      padLeft: 100,
      padRight: 100,
      solidColor: '#FFFFFF',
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
        el.insertAdjacentHTML('beforeend', '<div class="port in" title="' + escapeHtmlSafe(L('连入待扩图的图片', 'Connect image here')) + '"></div>');
      }
      if (!el.querySelector('.port.out')) {
        el.insertAdjacentHTML('beforeend', '<div class="port out" title="' + escapeHtmlSafe(L('输出扩图结果', 'Drag to connect output')) + '"></div>');
      }
    } catch (e) {}
    try {
      var out = el.querySelector('.port.out');
      if (out) out.onmousedown = function (e) { if (e.button === 0 && !e.shiftKey && typeof startLink === 'function') startLink(e, node.id, 'out'); };
      var inp = el.querySelector('.port.in');
      if (inp) inp.onmousedown = function (e) { if (e.button === 0 && !e.shiftKey && typeof startLink === 'function') startLink(e, node.id, 'in'); };
    } catch (e) {}
  }

  /* 拦截原生渲染钩子，注册扩图节点 UI */
  var origRenderNode = window.renderNode;
  if (typeof origRenderNode === 'function') {
    window.renderNode = function (node) {
      var el = origRenderNode.apply(this, arguments);
      try {
        if (!node || node.type !== NODE_TYPE || !el) return el;

        var titleEl = el.querySelector('.node-title');
        if (titleEl) titleEl.textContent = L('🎨 AI 智能扩图', '🎨 AI Outpaint Node');

        var body = el.querySelector('.node-body');
        if (body) {
          renderOutpaintBody(node, body);
        }
        ensurePorts(el, node);
      } catch (e) {}
      return el;
    };
  }

  /* 支持下游节点读取扩图产物 */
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
                  sources.push({ url: u, kind: 'image', name: (src.title || 'Outpaint Output') + ' #' + (i + 1) });
                });
              } else if (src.resultUrl) {
                sources.push({ url: src.resultUrl, kind: 'image', name: src.title || 'Outpaint Output' });
              }
            }
          });
        }
      } catch (e) {}
      return sources;
    };
  }

  /* 允许连线创建连接 */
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
        return addOutpaintNode(pt);
      }
      return origMenuAdd.apply(this, arguments);
    };
  }

  var origCreateNodeByType = window.createNodeByType;
  if (typeof origCreateNodeByType === 'function') {
    window.createNodeByType = function (type, point) {
      if (type === NODE_TYPE) return addOutpaintNode(point);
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

  /* 注入右键新建菜单 #createMenu */
  function ensureOutpaintMenuButton() {
    try {
      var menu = document.getElementById('createMenu');
      if (!menu || menu.querySelector('[data-feng-outpaint-menu]')) return;
      var btn = document.createElement('button');
      btn.className = 'menu-btn';
      btn.setAttribute('data-feng-outpaint-menu', '1');
      btn.innerHTML = '<i data-lucide="maximize" class="w-4 h-4"></i><span>' + escapeHtmlSafe(L('AI 智能扩图', 'AI Outpaint Node')) + '</span>';
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        try { if (typeof window.menuAdd === 'function') window.menuAdd(NODE_TYPE); } catch (err) {}
      });
      menu.appendChild(btn);
      refreshIconsSoon();
    } catch (e) {}
  }

  ensureOutpaintMenuButton();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureOutpaintMenuButton, { once: true });
  } else {
    setTimeout(ensureOutpaintMenuButton, 0);
  }
  window.addEventListener('load', ensureOutpaintMenuButton);
  setInterval(ensureOutpaintMenuButton, 1000);

  var origOpenCreateMenu = window.openCreateMenu;
  if (typeof origOpenCreateMenu === 'function') {
    window.openCreateMenu = function () {
      ensureOutpaintMenuButton();
      return origOpenCreateMenu.apply(this, arguments);
    };
  }

  console.log('[FengFeatures] AI 智能扩图节点 (Outpaint Node) 前端生态模块注入成功');
})();
