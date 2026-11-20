/*!
 * canvas-ext-upscale.js — 本地图片超分辨率放大节点 (feng feature)
 *
 * 功能：
 * 1. 注册 'upscale' 节点类型，注入右键与拉线创建菜单；
 * 2. 在节点 UI 面板显著位置标注展示各类放大方式及其【适用像素范围与显存防爆规范】；
 * 3. 实时检测连入图片的原始像素尺寸，计算放大后预期目标分辨率并给出适配诊断；
 * 4. 提供 2x / 4x / 8x 放大倍率切换、算法模型选择、人脸五官精修开关；
 * 5. 处理结果自动保存并无缝对接下游生成器或输出节点。
 */
(function () {
  'use strict';

  if (window.__fengUpscaleInstalled) return;
  window.__fengUpscaleInstalled = true;

  if (String(window.location.pathname || '').indexOf('canvas') === -1) return;

  var NODE_TYPE = 'upscale';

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

  /* 放大算法模型与像素适用规范说明字典 */
  var UPSCALE_MODELS_INFO = {
    'realesrgan_x4plus': {
      name: L('Real-ESRGAN x4plus (真实/摄影/通用)', 'Real-ESRGAN x4plus (Realistic)'),
      tag: L('推荐·真实写实', 'Rec·Realistic'),
      inRange: '128×128 ~ 1024×1024 (长边 ≤ 1280px)',
      outRange: '放大 4x 至 2K~4K (最高 4096px+)',
      desc: L('针对真实世界噪点与低清模糊训练，去噪去块、补充真实纹理，普适性最强。', 'General purpose photo super-resolution, denoise & texture enhancement.'),
      recommendedScale: 4,
      maxInPx: 1400
    },
    'realesrgan_x2plus': {
      name: L('Real-ESRGAN x2plus (温和2倍放大)', 'Real-ESRGAN x2plus (2x Mild)'),
      tag: L('2倍温和', '2x Mild'),
      inRange: '256×256 ~ 2048×2048',
      outRange: '放大 2x 至 1080P~4K',
      desc: L('温和放大2倍，去噪并保持原图构图细节，显存压力小，适合中大图。', 'Mild 2x upscale, low VRAM footprint, suitable for medium-large images.'),
      recommendedScale: 2,
      maxInPx: 2560
    },
    'real_cugan': {
      name: L('Real-CUGAN (二次元/动漫插画专精)', 'Real-CUGAN (Anime/Illustration)'),
      tag: L('二次元专精', 'Anime Specialty'),
      inRange: '256×256 ~ 1280×1280',
      outRange: '放大 2x~4x 至 720P~4K',
      desc: L('专攻二次元线稿与动漫色块，线条平滑锐利，消除色块伪影与杂讯。', 'Specialized for anime line-art, smooth flat colors without artifacts.'),
      recommendedScale: 2,
      maxInPx: 1920
    },
    'ultrasharp_4x': {
      name: L('4x-UltraSharp (极致细节高锐度)', '4x-UltraSharp (High Sharpness)'),
      tag: L('高锐细节', 'High Sharpness'),
      inRange: '128×128 ~ 1024×1024',
      outRange: '放大 4x 至 2K~4K',
      desc: L('高频细节与边缘反差极其鲜明，适合建筑、微距物体、游戏贴图。', 'Extreme high-frequency detail and sharp contrast.'),
      recommendedScale: 4,
      maxInPx: 1280
    },
    'lanczos_hq': {
      name: L('Lanczos 高质量抗混叠 (纯本地算法)', 'Lanczos HQ (Pure Local)'),
      tag: L('极速无上限', 'Fast/No-Limit'),
      inRange: L('任意分辨率 (50px ~ 8000px+)', 'Unlimited (50px ~ 8000px+)'),
      outRange: L('最高可放大至 8K 超大图', 'Up to 8K'),
      desc: L('高阶 sinc 窗函数插值滤波器，秒级完成，无显存和文件大小瓶颈。', 'High-order sinc anti-aliasing resampling, instant without VRAM limits.'),
      recommendedScale: 2,
      maxInPx: 99999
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

      if (srcNode.type === 'image' && srcNode.url) {
        return { url: srcNode.url, title: srcNode.title || 'Image', nodeId: srcNode.id };
      }
      if (srcNode.url || (srcNode.output && srcNode.output.url)) {
        var u = srcNode.url || srcNode.output.url;
        return { url: u, title: srcNode.title || srcNode.type, nodeId: srcNode.id };
      }
      if (srcNode.type === 'router' && srcNode.snapshot && Array.isArray(srcNode.snapshot.refs)) {
        var firstImg = srcNode.snapshot.refs.find(function (r) { return r && r.url; });
        if (firstImg) return { url: firstImg.url, title: firstImg.name || 'Router Ref', nodeId: srcNode.id };
      }
      if ((srcNode.type === 'matting' || srcNode.type === 'upscale') && srcNode.resultUrl) {
        return { url: srcNode.resultUrl, title: srcNode.title || srcNode.type, nodeId: srcNode.id };
      }
    }
    return null;
  }

  /* 评估像素范围与显存防爆诊断 */
  function evaluateUpscaleRange(width, height, scale, modelKey) {
    if (!width || !height) return { text: L('未检测到图片尺寸', 'Image dimensions unknown'), status: 'info' };
    scale = scale || 2;
    var targetW = width * scale;
    var targetH = height * scale;
    var maxDim = Math.max(width, height);
    var targetMax = Math.max(targetW, targetH);
    var info = UPSCALE_MODELS_INFO[modelKey] || UPSCALE_MODELS_INFO['realesrgan_x4plus'];

    if (targetMax > 4096 && scale >= 4) {
      return {
        text: L('⚠️ 输入尺寸已达 ' + width + '×' + height + '，放大 ' + scale + 'x 将产生 ' + targetW + '×' + targetH + ' (超 4K)，建议改选 2x 放大防卡顿',
                '⚠️ Upscaling to ' + targetW + '×' + targetH + ' (>4K) may cause high memory, recommend 2x'),
        status: 'warning',
        targetInfo: targetW + '×' + targetH
      };
    } else if (maxDim > info.maxInPx) {
      return {
        text: L('ℹ️ 原图已较清晰 (' + width + '×' + height + ')，目标输出：' + targetW + '×' + targetH + '，推荐 2x 模式',
                'ℹ️ Original is large (' + width + '×' + height + '), target: ' + targetW + '×' + targetH),
        status: 'notice',
        targetInfo: targetW + '×' + targetH
      };
    } else {
      return {
        text: L('✅ 完美适配：' + width + '×' + height + ' ➔ ' + targetW + '×' + targetH + ' (' + scale + 'x 高清超分)',
                '✅ Optimal: ' + width + '×' + height + ' ➔ ' + targetW + '×' + targetH + ' (' + scale + 'x)'),
        status: 'success',
        targetInfo: targetW + '×' + targetH
      };
    }
  }

  /* 渲染 Upscale 节点 UI */
  function renderUpscaleBody(node, container) {
    node.upscaleModel = node.upscaleModel || 'realesrgan_x4plus';
    node.upscaleScale = node.upscaleScale != null ? node.upscaleScale : 2;
    node.faceEnhance = !!node.faceEnhance;

    var upstream = findUpstreamImage(node.id);
    var activeModelInfo = UPSCALE_MODELS_INFO[node.upscaleModel] || UPSCALE_MODELS_INFO['realesrgan_x4plus'];

    var html = '';
    html += '<div class="upscale-node-container" style="display:flex; flex-direction:column; gap:10px; font-size:12px; color:#ddd; min-width:320px; padding:2px;">';

    /* 1. 适用像素范围与显存指南面板（用户核心需求） */
    html += '<div class="upscale-spec-card" style="background:rgba(35,30,48,0.85); border:1px solid rgba(160,100,240,0.3); border-radius:6px; padding:8px 10px; line-height:1.45;">';
    html += '  <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:4px;">';
    html += '    <span style="font-weight:600; color:#c084fc; font-size:12px;">📐 ' + escapeHtmlSafe(L('放大方式与适用像素规范', 'Upscale Method & Pixel Specs')) + '</span>';
    html += '    <span style="font-size:10px; background:#9333ea; color:#fff; padding:1px 5px; border-radius:3px;">' + escapeHtmlSafe(activeModelInfo.tag) + '</span>';
    html += '  </div>';
    html += '  <div style="font-size:11px; color:#cbd5e1; margin-bottom:2px;">';
    html += '    <b>' + escapeHtmlSafe(L('推荐输入范围：', 'Input Range: ')) + '</b>';
    html += '    <span style="color:#a855f7; font-family:monospace; font-weight:bold;">' + escapeHtmlSafe(activeModelInfo.inRange) + '</span>';
    html += '  </div>';
    html += '  <div style="font-size:11px; color:#cbd5e1; margin-bottom:3px;">';
    html += '    <b>' + escapeHtmlSafe(L('输出目标清晰度：', 'Output Quality: ')) + '</b>';
    html += '    <span style="color:#34d399; font-family:monospace; font-weight:bold;">' + escapeHtmlSafe(activeModelInfo.outRange) + '</span>';
    html += '  </div>';
    html += '  <div style="font-size:11px; color:#94a3b8;">' + escapeHtmlSafe(activeModelInfo.desc) + '</div>';
    html += '</div>';

    /* 2. 上游图片与实时像素诊断状态 */
    html += '<div class="upscale-input-preview" style="background:rgba(18,22,30,0.9); border:1px dashed #3a4556; border-radius:6px; padding:8px; display:flex; gap:10px; align-items:center;">';
    if (upstream && upstream.url) {
      html += '  <img src="' + escapeHtmlSafe(upstream.url) + '" data-upscale-preview="input" style="width:54px; height:54px; object-fit:contain; background:#0f172a; border-radius:4px; border:1px solid #475569;" />';
      html += '  <div style="flex:1; overflow:hidden;">';
      html += '    <div style="font-weight:bold; color:#e2e8f0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + escapeHtmlSafe(upstream.title) + '</div>';
      html += '    <div class="upscale-pixel-diag" style="font-size:11px; margin-top:2px; color:#c084fc;">' + escapeHtmlSafe(L('已连接输入源', 'Connected source')) + '</div>';
      html += '  </div>';
    } else {
      html += '  <div style="color:#94a3b8; font-size:11px; padding:6px 2px;">' + escapeHtmlSafe(L('👈 请从左侧连入需要放大的低清图片/素材', '👈 Connect upstream image node here')) + '</div>';
    }
    html += '</div>';

    /* 3. 参数配置表单 */
    html += '<div style="display:flex; flex-direction:column; gap:6px; background:rgba(30,25,42,0.6); padding:8px; border-radius:6px;">';

    // (1) 放大模型选择
    html += '  <div style="display:flex; align-items:center; justify-content:space-between;">';
    html += '    <span style="color:#94a3b8;">' + escapeHtmlSafe(L('超分辨率模型：', 'Model: ')) + '</span>';
    html += '    <select data-upscale-control="model" style="background:#0f172a; color:#f1f5f9; border:1px solid #334155; border-radius:4px; padding:3px 6px; font-size:11px; max-width:180px;">';
    Object.keys(UPSCALE_MODELS_INFO).forEach(function (k) {
      var item = UPSCALE_MODELS_INFO[k];
      var sel = (node.upscaleModel === k) ? ' selected' : '';
      html += '      <option value="' + escapeHtmlSafe(k) + '"' + sel + '>' + escapeHtmlSafe(item.name) + '</option>';
    });
    html += '    </select>';
    html += '  </div>';

    // (2) 放大倍率
    html += '  <div style="display:flex; align-items:center; justify-content:space-between;">';
    html += '    <span style="color:#94a3b8;">' + escapeHtmlSafe(L('目标放大倍率：', 'Scale Factor: ')) + '</span>';
    html += '    <div style="display:flex; gap:4px;">';
    [2, 4, 8].forEach(function (s) {
      var active = (node.upscaleScale === s);
      html += '      <button data-upscale-scale="' + s + '" style="padding:2px 8px; font-size:11px; border-radius:3px; border:1px solid ' + (active ? '#a855f7' : '#334155') + '; background:' + (active ? '#7e22ce' : '#0f172a') + '; color:#fff; cursor:pointer;">' + s + 'x</button>';
    });
    html += '    </div>';
    html += '  </div>';

    // (3) 人脸五官重塑修复开关
    html += '  <div style="display:flex; align-items:center; justify-content:space-between; margin-top:2px;">';
    html += '    <span style="color:#94a3b8;">' + escapeHtmlSafe(L('人脸五官精修重构 (CodeFormer)：', 'Face Restoration: ')) + '</span>';
    html += '    <label style="display:flex; align-items:center; gap:4px; cursor:pointer;">';
    html += '      <input type="checkbox" data-upscale-control="face" ' + (node.faceEnhance ? 'checked' : '') + ' />';
    html += '      <span style="font-size:11px; color:' + (node.faceEnhance ? '#c084fc' : '#64748b') + ';">' + escapeHtmlSafe(node.faceEnhance ? L('已开启', 'ON') : L('已关闭', 'OFF')) + '</span>';
    html += '    </label>';
    html += '  </div>';

    html += '</div>';

    /* 4. 一键超分放大按钮 */
    var btnDisabled = (!upstream || !upstream.url) ? ' disabled' : '';
    html += '<button data-upscale-action="run" ' + btnDisabled + ' style="width:100%; padding:7px; background:' + (upstream && upstream.url ? '#7e22ce' : '#334155') + '; color:#fff; border:none; border-radius:5px; font-weight:bold; cursor:' + (upstream && upstream.url ? 'pointer' : 'not-allowed') + '; display:flex; align-items:center; justify-content:center; gap:6px;">';
    html += '  <span>🔍 ' + escapeHtmlSafe(L('一键高清放大', 'Run Super-Resolution')) + ' (' + node.upscaleScale + 'x)</span>';
    html += '</button>';

    /* 5. 放大结果展示卡片 */
    if (node.resultUrl) {
      html += '<div class="upscale-result-card" style="margin-top:2px; background:#0b0f19; border:1px solid #a855f7; border-radius:6px; padding:8px;">';
      html += '  <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">';
      html += '    <span style="color:#c084fc; font-weight:600; font-size:11px;">✨ ' + escapeHtmlSafe(L('超分辨率放大完成', 'Upscale Completed')) + '</span>';
      html += '    <span style="color:#64748b; font-size:10px;">' + (node.lastElapsed ? node.lastElapsed + 'ms' : '') + '</span>';
      html += '  </div>';
      if (node.resCompare) {
        html += '  <div style="font-size:11px; color:#cbd5e1; margin-bottom:4px; font-family:monospace; background:#1e1b4b; padding:2px 6px; border-radius:4px; text-align:center;">' + escapeHtmlSafe(node.resCompare) + '</div>';
      }
      html += '  <div style="position:relative; width:100%; height:130px; background:#0f172a; border-radius:4px; display:flex; align-items:center; justify-content:center; overflow:hidden;">';
      html += '    <img src="' + escapeHtmlSafe(node.resultUrl) + '" style="max-width:100%; max-height:100%; object-fit:contain;" />';
      html += '  </div>';
      html += '  <div style="display:flex; justify-content:space-between; margin-top:6px; gap:6px;">';
      html += '    <a href="' + escapeHtmlSafe(node.resultUrl) + '" target="_blank" download style="flex:1; text-align:center; padding:4px; background:#1e1b4b; color:#c084fc; text-decoration:none; border-radius:4px; font-size:11px;">📥 ' + escapeHtmlSafe(L('下载超清图', 'Download')) + '</a>';
      html += '    <button data-upscale-action="copy-url" style="flex:1; padding:4px; background:#1e1b4b; color:#94a3b8; border:none; border-radius:4px; cursor:pointer; font-size:11px;">📋 ' + escapeHtmlSafe(L('复制路径', 'Copy URL')) + '</button>';
      html += '  </div>';
      html += '</div>';
    }

    html += '</div>';

    container.innerHTML = html;

    // 绑定事件
    bindUpscaleEvents(node, container, upstream);
  }

  function bindUpscaleEvents(node, container, upstream) {
    var controls = container.querySelectorAll('select, input, button, a');
    controls.forEach(function (ctrl) {
      ctrl.addEventListener('mousedown', function (e) { e.stopPropagation(); }, true);
    });

    // 模型选择
    var modelSel = container.querySelector('[data-upscale-control="model"]');
    if (modelSel) {
      modelSel.addEventListener('change', function () {
        node.upscaleModel = this.value;
        scheduleSaveSafe();
        renderSafe();
      });
    }

    // 倍率切换按钮
    var scaleBtns = container.querySelectorAll('[data-upscale-scale]');
    scaleBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        node.upscaleScale = parseInt(this.getAttribute('data-upscale-scale'), 10) || 2;
        scheduleSaveSafe();
        renderSafe();
      });
    });

    // 人脸修复
    var faceInp = container.querySelector('[data-upscale-control="face"]');
    if (faceInp) {
      faceInp.addEventListener('change', function () {
        node.faceEnhance = this.checked;
        scheduleSaveSafe();
        renderSafe();
      });
    }

    // 复制 URL
    var copyBtn = container.querySelector('[data-upscale-action="copy-url"]');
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
        var diag = evaluateUpscaleRange(imgObj.naturalWidth, imgObj.naturalHeight, node.upscaleScale, node.upscaleModel);
        var diagEl = container.querySelector('.upscale-pixel-diag');
        if (diagEl) {
          diagEl.textContent = diag.text;
          diagEl.style.color = diag.status === 'warning' ? '#fbbf24' : (diag.status === 'success' ? '#34d399' : '#c084fc');
        }
      };
      imgObj.src = upstream.url;
    }

    // 执行超分放大
    var runBtn = container.querySelector('[data-upscale-action="run"]');
    if (runBtn) {
      runBtn.addEventListener('click', function () {
        if (!upstream || !upstream.url) return;
        runBtn.disabled = true;
        runBtn.innerHTML = '<span>⏳ ' + escapeHtmlSafe(L('正在本地超分辨率放大中...', 'Processing Upscale...')) + '</span>';

        fetch('/api/ext/upscale/process', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            image_url: upstream.url,
            model_name: node.upscaleModel || 'realesrgan_x4plus',
            scale: node.upscaleScale || 2,
            face_enhance: !!node.faceEnhance
          })
        })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          if (data && data.success && data.url) {
            node.resultUrl = data.url;
            node.url = data.url; // 兼容标准 image/output
            node.lastElapsed = data.elapsed_ms;
            node.resCompare = (data.orig_width && data.target_width)
              ? (data.orig_width + '×' + data.orig_height + ' ➔ ' + data.target_width + '×' + data.target_height + ' (' + data.scale + 'x)')
              : '';
            scheduleSaveSafe();
            renderSafe();
          } else {
            alert(L('放大失败：', 'Upscale failed: ') + (data.error || '未知错误'));
            renderSafe();
          }
        })
        .catch(function (err) {
          alert(L('请求放大服务异常：', 'Upscale service error: ') + err);
          renderSafe();
        });
      });
    }
  }

  function addUpscaleNode(point) {
    var list = readNodes();
    if (!list) return;
    var pt = point || { x: 300, y: 200 };
    var newNode = {
      id: uidSafe('node_upscale'),
      type: NODE_TYPE,
      title: L('图片放大', 'Upscale Node'),
      x: pt.x,
      y: pt.y,
      upscaleModel: 'realesrgan_x4plus',
      upscaleScale: 2,
      faceEnhance: false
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
        el.insertAdjacentHTML('beforeend', '<div class="port in" title="' + escapeHtmlSafe(L('连入待放大的图片', 'Connect image here')) + '"></div>');
      }
      if (!el.querySelector('.port.out')) {
        el.insertAdjacentHTML('beforeend', '<div class="port out" title="' + escapeHtmlSafe(L('输出高清放大结果', 'Drag to connect output')) + '"></div>');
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
        if (titleEl) titleEl.textContent = L('🔍 图片放大 (超分)', '🔍 Upscale Node');

        var body = el.querySelector('.node-body');
        if (body) {
          renderUpscaleBody(node, body);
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
              sources.push({ url: src.resultUrl, kind: 'image', name: src.title || 'Upscale Output' });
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
        return addUpscaleNode(pt);
      }
      return origMenuAdd.apply(this, arguments);
    };
  }

  var origCreateNodeByType = window.createNodeByType;
  if (typeof origCreateNodeByType === 'function') {
    window.createNodeByType = function (type, point) {
      if (type === NODE_TYPE) return addUpscaleNode(point);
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

  function ensureUpscaleMenuButton() {
    try {
      var menu = document.getElementById('createMenu');
      if (!menu || menu.querySelector('[data-feng-upscale-menu]')) return;
      var btn = document.createElement('button');
      btn.className = 'menu-btn';
      btn.setAttribute('data-feng-upscale-menu', '1');
      btn.innerHTML = '<i data-lucide="maximize-2" class="w-4 h-4"></i><span>' + escapeHtmlSafe(L('图片放大', 'Upscale Node')) + '</span>';
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        try { if (typeof window.menuAdd === 'function') window.menuAdd(NODE_TYPE); } catch (err) {}
      });
      menu.appendChild(btn);
      refreshIconsSoon();
    } catch (e) {}
  }

  ensureUpscaleMenuButton();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureUpscaleMenuButton, { once: true });
  } else {
    setTimeout(ensureUpscaleMenuButton, 0);
  }
  window.addEventListener('load', ensureUpscaleMenuButton);
  setInterval(ensureUpscaleMenuButton, 1000);

  // 包装 openCreateMenu，确保右键时立刻注入
  var origOpenCreateMenu = window.openCreateMenu;
  if (typeof origOpenCreateMenu === 'function') {
    window.openCreateMenu = function () {
      ensureUpscaleMenuButton();
      return origOpenCreateMenu.apply(this, arguments);
    };
  }

})();
