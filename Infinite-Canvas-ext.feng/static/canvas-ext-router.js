/*!
 * canvas-ext-router.js — 路由中转节点 (feng plugin group)
 *
 * 需求：在画布上放一个"中转站"。素材（图片/视频/文案）连进路由节点，路由把当前连入的内容
 *   存成一份快照；下游生成节点只需永久连着路由，换产品时只改路由的上游连线。
 *   节点卡片内直接分三栏（视频/图片/文案）平铺缩略图，一眼看到当前缓存了什么。
 *
 * 已确认决策：
 *   - 单组快照（一组内容，被新内容覆盖）
 *   - 单口自动分流（一个输出口，下游按 refs[].kind / prompt 自动取用）
 *   - 仅当前画布（快照存节点字段 snapshot，随画布 JSON 自动持久化，无后端）
 *   - 节点内嵌缩略图（视频/图片/文案三栏）
 *   - 自动刷新 + 手动刷新
 *   - 只存 URL 引用（不做文件拷贝）
 *   - 只读快照（无单项删除/排序/清空）
 *   - 不做后端 API、不修改官方代码
 *
 * 调研结论（Infinite-Canvas/static/js/canvas.js，只读不修改）：
 *   - renderNode(node) L6128 用硬编码 if(node.type===...) 链分发 body（L6166-6325），无 default
 *     -> 未知 type 得到「head + 空 node-body」，不报错。必须包装 renderNode 才有自定义 body。
 *   - 端口白名单是字面量：canInput L6335 / canOutput L6336 都不含 router
 *     -> 必须自己补插 .port.in / .port.out（官方用 insertAdjacentHTML('beforeend') L6337/6338）。
 *   - canConnect L15285 兜底分支 L15304 要求 from.type ∈
 *     ['image','prompt','loop','group','promptGroup','output','llm']，router 不在其中 -> false。
 *     而 sanitizeConnections L15306 = connections.filter(canConnect) 在保存 L1460 / 加载 L2079 /
 *     远端同步 L2117 / 粘贴 L14863 / 导入 L15077 都被调用
 *     -> 不包装 canConnect，router 连线会在保存或刷新页面时被静默丢弃。这是最关键的挂载点。
 *   - generatorSources L11149 是唯一上游解析入口（22 处调用点），返回契约
 *     {id,type,label,preview,refs,prompt}。包装它可同时实现「收源」与「暴露给下游」。
 *   - 官方 group 分支 L11180-11200 的范式：每张图一个 source（group-<kind>）、文案单独一个 source
 *     （groupPrompt）。必须照抄，否则：
 *       ① renderImageInputList L9423 是「一个 source 一个条目」，打包成单个 source 时下游只显示
 *          1 个条目、序号恒为 1，用户看不出会送哪几张图，也无法逐项拖拽排序；
 *       ② refreshGeneratorInputViews L11277 用 `src.prompt && !src.refs?.length` 过滤文案列表，
 *          带 refs 的 source 不会出现在下游 prompt 列表里。
 *   - serializableCanvasNode L1440 = {...node} 浅拷贝后仅 delete 7 个瞬态键，无字段白名单
 *     -> 自定义字段 snapshot 自动随画布 JSON 往返保存。
 *   - 节点点击/拖拽判定：el.onclick L6140 与 el.onmousedown L6332 都过 isNodeControl L6117，
 *     其选择器已含 button -> body 内用 <button> 即可不被当作拖拽；官方 L6327-6330 的
 *     stopPropagation 只覆盖它自己渲染时的元素，后追加的元素需自行 stopPropagation。
 *   - nodes / connections / selected / menuPoint 是顶层 let（L354/355/377/374），不在 window 上
 *     -> 只能裸标识符 + typeof 守卫访问，且必须每次重新读取（官方会整体重新赋值）。
 *
 * 约束：
 *   - 不修改官方 Infinite-Canvas/ 与同事的 Infinite-Canvas-ext/，只新增本文件。
 *   - 仅当 location.pathname 含 "canvas.html" 时激活。
 *   - IIFE + window.__fengRouterInstalled 幂等守卫。
 *   - 任一官方函数缺失 -> 不安装对应包装，保持官方原行为；包装体内异常一律回落原函数。
 */
(function () {
  'use strict';

  if (window.__fengRouterInstalled) return;
  window.__fengRouterInstalled = true;

  if (String(window.location.pathname || '').indexOf('canvas.html') === -1) return;

  var NODE_TYPE = 'router';
  var SNAP_VERSION = 1;
  var THUMB_LIMIT = 12;      // 每栏最多渲染的缩略图数量，超出显示 +N
  var SYNC_DEBOUNCE_MS = 240;

  /* ---------------------------------------------------------------- 工具 */

  function L(zh, en) { return langIsEnSafe() ? en : zh; }

  function langIsEnSafe() {
    try { return typeof langIsEn === 'function' && langIsEn(); } catch (e) { return false; }
  }

  function readNodes() {
    try { return typeof nodes !== 'undefined' && Array.isArray(nodes) ? nodes : null; } catch (e) { return null; }
  }

  function readConnections() {
    try { return typeof connections !== 'undefined' && Array.isArray(connections) ? connections : null; } catch (e) { return null; }
  }

  function readGeneratorTypes() {
    try { return typeof CANVAS_GENERATOR_TYPES !== 'undefined' && Array.isArray(CANVAS_GENERATOR_TYPES) ? CANVAS_GENERATOR_TYPES : []; } catch (e) { return []; }
  }

  function readMediaOutputTypes() {
    try { return typeof CANVAS_MEDIA_OUTPUT_TYPES !== 'undefined' && Array.isArray(CANVAS_MEDIA_OUTPUT_TYPES) ? CANVAS_MEDIA_OUTPUT_TYPES : []; } catch (e) { return []; }
  }

  /* 路由节点允许的上游类型：官方全部"素材源"类型 + 官方媒体生成类型（直接把生成结果当素材） */
  var ROUTER_UPSTREAM_BASE = ['image', 'prompt', 'loop', 'group', 'promptGroup', 'llm', 'output'];
  function routerUpstreamTypes() {
    return ROUTER_UPSTREAM_BASE.concat(readMediaOutputTypes());
  }

  function mediaKindOf(ref) {
    try { if (typeof mediaKindForRef === 'function') return mediaKindForRef(ref); } catch (e) {}
    return String((ref && ref.kind) || 'image');
  }

  function uidSafe(prefix) {
    try { if (typeof uid === 'function') return uid(prefix); } catch (e) {}
    return prefix + '_' + Math.random().toString(16).slice(2) + '_' + Date.now();
  }

  function scheduleSaveSafe() {
    try {
      if (typeof scheduleSave !== 'function') return;
      if (typeof canvas === 'undefined' || !canvas) return;
      setTimeout(function () { try { scheduleSave(); } catch (e) {} }, 0);
    } catch (e) {}
  }

  function renderSafe() {
    try { if (typeof render === 'function') render(); } catch (e) {}
  }

  function refreshIconsSafe() {
    try { if (typeof refreshIcons === 'function') refreshIcons(); } catch (e) {}
  }

  function escapeHtmlSafe(str) {
    try { if (typeof escapeHtml === 'function') return escapeHtml(str); } catch (e) {}
    return String(str == null ? '' : str).replace(/[&<>"']/g, function (s) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[s];
    });
  }

  function escapeAttrSafe(str) { return escapeHtmlSafe(str); }

  function dedupeBy(list, key) {
    var seen = Object.create(null);
    var out = [];
    (list || []).forEach(function (item) {
      var k = String(item && item[key] != null ? item[key] : '');
      if (!k || seen[k]) return;
      seen[k] = 1;
      out.push(item);
    });
    return out;
  }

  function emptySnapshot() {
    return { v: SNAP_VERSION, at: 0, refs: [], texts: [] };
  }

  /* ---------------------------------------------------- 快照 → source 契约 */

  var KIND_ZH = { image: '图', video: '视频', audio: '音频', file: '文件' };
  var KIND_EN = { image: 'Image', video: 'Video', audio: 'Audio', file: 'File' };

  /**
   * 把路由节点的快照翻译成官方 source 契约对象：**每个媒体一项、每条文案一项**。
   *
   * 必须逐项拆开，不能打包成一个 source。官方 renderImageInputList（canvas.js:9423-9429）
   * 是「一个 source 渲染一个条目」，条目左侧的序号徽标就是 imageInputs 的下标；
   * 把 7 张图打包成一个 source，下游卡片只会显示 1 个条目、序号恒为「1」，
   * 用户看不出到底会送哪几张图，也无法逐项拖拽排序。
   * 官方 group 节点正是这么做的（canvas.js:11180-11188 每张图一个 source）。
   *
   * 文案独立成 source 还有第二个必要原因：refreshGeneratorInputViews（canvas.js:11277）用
   * `src.prompt && !src.refs?.length` 过滤文案列表，带 refs 的 source 不会出现在那里。
   *
   * id 形如 `<routerId>:<i>` / `<routerId>:t<i>`，快照顺序不变时保持稳定——
   * 官方 reorderInput（canvas.js:11239）的拖拽排序依赖这个稳定性。
   * 快照为空时返回空数组（空源，下游不报错）。
   */
  function snapshotSources(node) {
    var snap = (node && node.snapshot) || emptySnapshot();
    var refs = (snap.refs || []).filter(function (r) { return r && r.url; });
    var texts = (snap.texts || []).filter(function (t) { return t && String(t.text || '').trim(); });
    var out = [];

    refs.forEach(function (r, i) {
      var kind = mediaKindOf(r);
      out.push({
        id: node.id + ':' + i,
        type: NODE_TYPE,
        label: L('路由中转', 'Router') + ' · ' + L(KIND_ZH[kind] || '文件', KIND_EN[kind] || 'File') + ' ' + (i + 1) + '/' + refs.length,
        preview: r.url,
        refs: [r],
        prompt: ''
      });
    });
    texts.forEach(function (t, i) {
      out.push({
        id: node.id + ':t' + i,
        type: NODE_TYPE + 'Text',
        label: L('路由中转', 'Router') + ' · ' + L('文案', 'Text') + ' ' + (i + 1) + '/' + texts.length,
        preview: '',
        refs: [],
        prompt: String(t.text)
      });
    });
    return out;
  }

  /* ------------------------------------------- 收集某个节点的实时上游 source */

  /**
   * = 官方 generatorSources(gen) 的结果 + 所有 router 上游的快照 source。
   * 非递归：router 上游贡献的是它的快照（而不是它的实时上游），因此不存在环递归。
   */
  function collectSources(gen) {
    if (!gen) return [];
    var out = [];
    try { out = (origGeneratorSources(gen) || []).slice(); } catch (e) { out = []; }

    var conns = readConnections();
    var list = readNodes();
    if (conns && list) {
      conns.forEach(function (c) {
        if (!c || c.to !== gen.id) return;
        var up = list.find(function (n) { return n && n.id === c.from; });
        if (up && up.type === NODE_TYPE) out = out.concat(snapshotSources(up));
      });
    }
    return out;
  }

  /** 把 source 列表压平成快照内容 */
  function flattenSources(sources) {
    var refs = [];
    var texts = [];
    (sources || []).forEach(function (s) {
      (s.refs || []).forEach(function (r) {
        if (!r || !r.url) return;
        refs.push({
          url: r.url,
          name: r.name || '',
          kind: mediaKindOf(r),
          role: r.role || '',
          sourceId: s.id || ''
        });
      });
      var p = String(s.prompt || '').trim();
      if (p) texts.push({ text: p, sourceId: s.id || '', label: s.label || '' });
    });
    return { refs: dedupeBy(refs, 'url'), texts: dedupeBy(texts, 'text') };
  }

  function sameContent(a, b) {
    var na = JSON.stringify({ r: (a && a.refs) || [], t: (a && a.texts) || [] });
    var nb = JSON.stringify({ r: (b && b.refs) || [], t: (b && b.texts) || [] });
    return na === nb;
  }

  /**
   * 快照写入规则（spec §1.4，关键）：
   *   - 实时上游非空且与当前快照不同 -> 覆盖
   *   - 实时上游为空 -> 保留旧快照，绝不擦除（否则断开上游后功能失效）
   *   - force=true（手动刷新）且上游非空 -> 即使内容相同也刷新时间戳，给出反馈
   * 返回：'updated' | 'refreshed' | 'empty' | 'unchanged'
   */
  function syncSnapshot(node, force) {
    if (!node || node.type !== NODE_TYPE) return 'unchanged';
    var live;
    try { live = flattenSources(collectSources(node)); } catch (e) { return 'unchanged'; }

    var hasContent = live.refs.length > 0 || live.texts.length > 0;
    if (!hasContent) return force ? 'empty' : 'unchanged';

    var changed = !node.snapshot || !sameContent(node.snapshot, live);
    if (!changed && !force) return 'unchanged';

    node.snapshot = { v: SNAP_VERSION, at: Date.now(), refs: live.refs, texts: live.texts };
    return changed ? 'updated' : 'refreshed';
  }

  /** 重算全部路由节点快照，返回是否有内容变化 */
  function syncAllRouters() {
    var list = readNodes();
    if (!list) return false;
    var changed = false;
    list.filter(function (n) { return n && n.type === NODE_TYPE; }).forEach(function (n) {
      if (syncSnapshot(n, false) === 'updated') changed = true;
    });
    return changed;
  }

  /* -------------------------------------------------------------- 节点创建 */

  function makeRouterNode(point) {
    var p = point || { x: 0, y: 0 };
    return {
      id: uidSafe(NODE_TYPE),
      type: NODE_TYPE,
      x: p.x,
      y: p.y,
      snapshot: emptySnapshot()
    };
  }

  function addRouterNode(point) {
    try {
      if (typeof addNode === 'function') return addNode(makeRouterNode(point));
    } catch (e) {}
    // 降级：手动复刻 addNode（canvas.js:2495）
    try {
      var list = readNodes();
      if (!list) return null;
      var node = makeRouterNode(point);
      list.push(node);
      renderSafe();
      scheduleSaveSafe();
      return node;
    } catch (e) {}
    return null;
  }

  /* -------------------------------------------------------------- 卡片渲染 */

  var STYLE_ID = 'feng-router-style';

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement('style');
    style.id = STYLE_ID;
    /* 不依赖官方主题变量：用 currentColor + 半透明边框，浅色/深色主题都能自适应 */
    style.textContent = [
      /* .node-body 官方已给 padding:12px，这里不再叠加 */
      '.router-body{display:flex;flex-direction:column;gap:8px;font-size:11px}',
      '.router-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.router-meta{opacity:.55;font-size:10px;white-space:nowrap}',
      '.router-refresh{display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border-radius:6px;',
      'border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit;cursor:pointer;font-size:10.5px;line-height:1.2}',
      '.router-refresh:hover{background:rgba(128,128,128,.15)}',
      '.router-hint{opacity:.6;font-size:10px;line-height:1.5;border-left:2px solid rgba(128,128,128,.35);padding-left:6px}',
      '.router-sec{display:flex;flex-direction:column;gap:4px}',
      '.router-sec-head{display:flex;align-items:center;gap:5px;opacity:.75;font-weight:600;font-size:10.5px}',
      '.router-sec-head em{margin-left:auto;font-style:normal;opacity:.7;font-weight:500}',
      '.router-thumbs{display:grid;grid-template-columns:repeat(3,1fr);gap:4px}',
      '.router-thumb{position:relative;aspect-ratio:1/1;border-radius:5px;overflow:hidden;border:1px solid rgba(128,128,128,.3);background:rgba(128,128,128,.1)}',
      '.router-thumb img,.router-thumb video{width:100%;height:100%;object-fit:cover;display:block}',
      '.router-thumb .router-thumb-tag{position:absolute;left:2px;bottom:2px;padding:0 3px;border-radius:3px;',
      'background:rgba(0,0,0,.6);color:#fff;font-size:8.5px;line-height:1.4;max-width:calc(100% - 4px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.router-thumb.is-broken::after{content:"×";position:absolute;inset:0;display:flex;align-items:center;justify-content:center;',
      'opacity:.45;font-size:16px}',
      '.router-more{display:flex;align-items:center;justify-content:center;border-radius:5px;border:1px dashed rgba(128,128,128,.4);',
      'aspect-ratio:1/1;opacity:.65;font-size:11px}',
      '.router-empty{opacity:.45;font-size:10px;padding:5px 0}',
      '.router-text{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;',
      'padding:4px 6px;border-radius:5px;background:rgba(128,128,128,.12);line-height:1.45;font-size:10.5px;word-break:break-word}'
    ].join('');
    (document.head || document.documentElement).appendChild(style);
  }

  var iconTimer = 0;
  function refreshIconsSoon() {
    clearTimeout(iconTimer);
    iconTimer = setTimeout(refreshIconsSafe, 0);
  }

  function sectionHtml(kind, title, icon, thumbsHtml, total) {
    var body = thumbsHtml.length
      ? thumbsHtml.join('')
      : '<div class="router-empty">' + escapeHtmlSafe(L('暂无', 'None yet')) + '</div>';
    return '<div class="router-sec" data-router-section="' + kind + '">' +
      '<div class="router-sec-head"><i data-lucide="' + icon + '" class="w-3 h-3"></i>' +
      '<span>' + escapeHtmlSafe(title) + '</span><em>' + total + '</em></div>' +
      '<div class="router-thumbs">' + body + '</div></div>';
  }

  function mediaThumbHtml(ref, kind) {
    var url = escapeAttrSafe(ref.url);
    var name = String(ref.name || '').trim() || kind;
    var inner = kind === 'video'
      ? '<video src="' + url + '" muted preload="metadata" playsinline></video><i data-lucide="play" class="w-3 h-3" style="position:absolute;left:3px;top:3px"></i>'
      : (kind === 'audio'
        ? '<i data-lucide="file-audio" class="w-5 h-5" style="position:absolute;inset:0;margin:auto"></i>'
        : '<img loading="lazy" src="' + url + '" alt="" onerror="this.parentNode.classList.add(\'is-broken\');this.style.display=\'none\'">');
    return '<div class="router-thumb" title="' + escapeAttrSafe(name) + '">' + inner +
      '<span class="router-thumb-tag">' + escapeHtmlSafe(name) + '</span></div>';
  }

  function textItemHtml(text) {
    var raw = String(text || '');
    return '<div class="router-text" title="' + escapeAttrSafe(raw) + '">' + escapeHtmlSafe(raw) + '</div>';
  }

  function formatTime(ms) {
    if (!ms) return '';
    try {
      var d = new Date(ms);
      var pad = function (n) { return (n < 10 ? '0' : '') + n; };
      return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    } catch (e) { return ''; }
  }

  function renderRouterBody(node, body) {
    ensureStyle();
    var snap = node.snapshot || emptySnapshot();
    var refs = (snap.refs || []).filter(function (r) { return r && r.url; });
    var texts = (snap.texts || []).filter(function (t) { return t && String(t.text || '').trim(); });

    var byKind = { video: [], image: [], audio: [], file: [] };
    refs.forEach(function (r) {
      var k = mediaKindOf(r);
      (byKind[k] || byKind.file).push(r);
    });

    var toolbar = '<div class="router-toolbar">' +
      '<span class="router-meta">' + escapeHtmlSafe(snap.at ? L('快照 ', 'Snapshot ') + formatTime(snap.at) : L('尚无快照', 'No snapshot')) + '</span>' +
      '<button type="button" class="router-refresh" data-router-control="refresh" title="' + escapeAttrSafe(L('用当前连入的内容覆盖快照', 'Overwrite snapshot with current inputs')) + '">' +
      '<i data-lucide="refresh-cw" class="w-3 h-3"></i><span>' + escapeHtmlSafe(L('刷新', 'Refresh')) + '</span></button>' +
      '</div>';

    var hint = (refs.length || texts.length)
      ? ''
      : '<div class="router-hint">' + escapeHtmlSafe(L(
        '把图片 / 文案 / 视频节点连到左侧输入口，内容会自动缓存并显示在这里。下游节点只需一直连着本节点的输出口。',
        'Connect image / prompt / video nodes to the left port; content is cached and shown here. Keep downstream nodes wired to this node\'s output.'
      )) + '</div>';

    var html = toolbar + hint;

    ['video', 'image'].forEach(function (kind) {
      var list = byKind[kind];
      var shown = list.slice(0, THUMB_LIMIT).map(function (r) { return mediaThumbHtml(r, kind); });
      if (list.length > THUMB_LIMIT) shown.push('<div class="router-more">+' + (list.length - THUMB_LIMIT) + '</div>');
      html += sectionHtml(kind, kind === 'video' ? L('视频', 'Video') : L('图片', 'Image'),
        kind === 'video' ? 'clapperboard' : 'image', shown, list.length);
    });

    var otherMedia = byKind.audio.concat(byKind.file);
    if (otherMedia.length) {
      var otherShown = otherMedia.slice(0, THUMB_LIMIT).map(function (r) { return mediaThumbHtml(r, mediaKindOf(r)); });
      if (otherMedia.length > THUMB_LIMIT) otherShown.push('<div class="router-more">+' + (otherMedia.length - THUMB_LIMIT) + '</div>');
      html += sectionHtml('other', L('音频 / 文件', 'Audio / File'), 'file-audio', otherShown, otherMedia.length);
    }

    var textShown = texts.slice(0, 5).map(function (t) { return textItemHtml(t.text); });
    var textSection = '<div class="router-sec" data-router-section="text">' +
      '<div class="router-sec-head"><i data-lucide="text-cursor-input" class="w-3 h-3"></i>' +
      '<span>' + escapeHtmlSafe(L('文案', 'Text')) + '</span><em>' + texts.length + '</em></div>' +
      (textShown.length ? textShown.join('') : '<div class="router-empty">' + escapeHtmlSafe(L('暂无', 'None yet')) + '</div>') +
      (texts.length > 5 ? '<div class="router-empty">+' + (texts.length - 5) + '</div>' : '') +
      '</div>';
    html += textSection;

    body.innerHTML = '<div class="router-body">' + html + '</div>';

    var btn = body.querySelector('[data-router-control="refresh"]');
    if (btn) {
      // 官方 L6327-6330 的 stopPropagation 只覆盖它自己渲染的元素，后追加的控件需自行拦截
      btn.addEventListener('mousedown', function (e) { e.stopPropagation(); }, true);
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var status = syncSnapshot(node, true);
        if (status === 'empty') {
          var meta = body.querySelector('.router-meta');
          if (meta) meta.textContent = L('上游暂无内容，快照已保留', 'No upstream content; snapshot kept');
          return;
        }
        renderSafe();
        scheduleSaveSafe();
      });
    }
  }

  /* ------------------------------------------------------------ 包装官方函数 */

  var origGeneratorSources = window.generatorSources;
  var origCanConnect = window.canConnect;
  var origRenderNode = window.renderNode;
  var origMenuAdd = window.menuAdd;
  var origCreateNodeByType = window.createNodeByType;
  var origLinkCreateOptions = window.linkCreateOptions;
  var origDefaultNodeSize = window.defaultNodeSize;
  var origIsNodeControl = window.isNodeControl;
  var origScheduleSave = window.scheduleSave;

  if (typeof origRenderNode !== 'function' || typeof origGeneratorSources !== 'function') return;

  /* --- 1) renderNode：标题 / body / 端口 --------------------------------- */

  function ensurePorts(el, node) {
    try {
      if (!el.querySelector('.port.in')) {
        el.insertAdjacentHTML('beforeend', '<div class="port in" title="' + escapeAttrSafe(tr('canvas.connectHere')) + '"></div>');
      }
      if (!el.querySelector('.port.out')) {
        el.insertAdjacentHTML('beforeend', '<div class="port out" title="' + escapeAttrSafe(tr('canvas.dragConnect')) + '"></div>');
      }
    } catch (e) {}
    try {
      var out = el.querySelector('.port.out');
      if (out) out.onmousedown = function (e) { if (e.button === 0 && !e.shiftKey) startLink(e, node.id, 'out'); };
      var inp = el.querySelector('.port.in');
      if (inp) inp.onmousedown = function (e) { if (e.button === 0 && !e.shiftKey) startLink(e, node.id, 'in'); };
    } catch (e) {}
  }

  window.renderNode = function (node) {
    var el = origRenderNode.apply(this, arguments);
    try {
      if (!node || node.type !== NODE_TYPE || !el) return el;

      var titleEl = el.querySelector('.node-title');
      if (titleEl) titleEl.textContent = L('路由中转', 'Router Hub');

      var body = el.querySelector('.node-body');
      if (body) {
        if (syncSnapshot(node, false) === 'updated') scheduleSaveSafe();
        renderRouterBody(node, body);
      }
      ensurePorts(el, node);
      refreshIconsSoon();
    } catch (e) {}
    return el;
  };

  /* --- 2) generatorSources：收源 + 暴露给下游 ----------------------------- */

  window.generatorSources = function (gen) {
    try { return collectSources(gen); } catch (e) { return origGeneratorSources.apply(this, arguments); }
  };

  /* --- 3) canConnect：放行 router 连线（否则保存/加载会被静默丢弃） -------- */

  function wouldCreateRouterCycle(fromId, toId) {
    var conns = readConnections();
    if (!conns) return false;
    var seen = Object.create(null);
    var stack = [toId];
    while (stack.length) {
      var id = stack.pop();
      if (id === fromId) return true;
      if (seen[id]) continue;
      seen[id] = 1;
      conns.forEach(function (c) { if (c && c.from === id) stack.push(c.to); });
    }
    return false;
  }

  function routerDownstreamOk(type) {
    return readGeneratorTypes().indexOf(type) !== -1 || type === 'llm';
  }

  if (typeof origCanConnect === 'function') {
    window.canConnect = function (fromId, toId) {
      try {
        if (typeof nodes !== 'undefined' && Array.isArray(nodes)) {
          var from = nodes.find(function (n) { return n && n.id === fromId; });
          var to = nodes.find(function (n) { return n && n.id === toId; });
          if (!from || !to || from.id === to.id) return origCanConnect.apply(this, arguments);

          if (from.type === NODE_TYPE) {
            if (!routerDownstreamOk(to.type)) return false;
            // 生成器类目标：沿用官方环检测，避免 router -> gen -> output -> router 成环
            if (to.type !== 'llm') {
              try {
                if (typeof wouldCreateGeneratorCycle === 'function' && wouldCreateGeneratorCycle(fromId, toId)) return false;
              } catch (e) {}
            }
            return true;
          }
          if (to.type === NODE_TYPE) {
            if (from.type === NODE_TYPE) return !wouldCreateRouterCycle(fromId, toId);
            return routerUpstreamTypes().indexOf(from.type) !== -1;
          }
        }
      } catch (e) {}
      return origCanConnect.apply(this, arguments);
    };
  }

  /* --- 4~6) 创建入口：右键菜单 / 拖线菜单 --------------------------------- */

  if (typeof origMenuAdd === 'function') {
    window.menuAdd = function (type) {
      if (type === NODE_TYPE) {
        try { closeCreateMenu(); } catch (e) {}
        var pt = null;
        try { pt = typeof menuPoint !== 'undefined' ? menuPoint : null; } catch (e) {}
        return addRouterNode(pt);
      }
      return origMenuAdd.apply(this, arguments);
    };
  }

  if (typeof origCreateNodeByType === 'function') {
    window.createNodeByType = function (type, point) {
      if (type === NODE_TYPE) return addRouterNode(point);
      return origCreateNodeByType.apply(this, arguments);
    };
  }

  if (typeof origLinkCreateOptions === 'function') {
    window.linkCreateOptions = function (state) {
      var opts = [];
      try { opts = origLinkCreateOptions.apply(this, arguments) || []; } catch (e) { opts = []; }
      try {
        var list = readNodes();
        var node = list && state ? list.find(function (n) { return n && n.id === state.originId; }) : null;
        if (!node) return opts;
        if (opts.some(function (o) { return o && o.type === NODE_TYPE; })) return opts;

        var entry = { type: NODE_TYPE, label: L('路由中转', 'Router Hub'), icon: 'git-branch' };
        var isOut = state.originKind === 'out';
        // 素材节点（含 output / 生成结果）输出口拖出 -> 可创建路由节点接手
        if (isOut && routerUpstreamTypes().indexOf(node.type) !== -1) return opts.concat([entry]);
        // 生成器 / LLM 的输入口拖出 -> 可创建路由节点作为素材源
        if (!isOut && (readGeneratorTypes().indexOf(node.type) !== -1 || node.type === 'llm')) return opts.concat([entry]);
      } catch (e) {}
      return opts;
    };
  }

  /* --- 7) 节点尺寸 ------------------------------------------------------- */

  if (typeof origDefaultNodeSize === 'function') {
    window.defaultNodeSize = function (type) {
      if (type === NODE_TYPE) return { w: 380, h: 0 };
      return origDefaultNodeSize.apply(this, arguments);
    };
  }

  /* --- 8) 控件点击不触发节点拖拽（官方选择器已含 button，这里补自定义类名） -- */

  if (typeof origIsNodeControl === 'function') {
    window.isNodeControl = function (target) {
      try {
        if (target && target.closest && target.closest('.router-body [data-router-control]')) return true;
      } catch (e) {}
      return origIsNodeControl.apply(this, arguments);
    };
  }

  /* --- 9) 自动刷新：官方每次决定保存时，顺带重算路由快照 ------------------- */

  var routerSyncTimer = 0;
  var routerSyncSuppressed = false;

  function queueRouterSync() {
    if (routerSyncSuppressed || routerSyncTimer) return;
    routerSyncTimer = setTimeout(function () {
      routerSyncTimer = 0;
      var changed = false;
      routerSyncSuppressed = true;
      try { changed = syncAllRouters(); } catch (e) { changed = false; }
      try { if (changed) { renderSafe(); scheduleSave(); } } catch (e) {}
      routerSyncSuppressed = false;
    }, SYNC_DEBOUNCE_MS);
  }

  if (typeof origScheduleSave === 'function') {
    window.scheduleSave = function () {
      try { queueRouterSync(); } catch (e) {}
      return origScheduleSave.apply(this, arguments);
    };
  }

  /* --- 10) 右键创建菜单追加一项（#createMenu 是静态 HTML，render 不会重建） - */

  function ensureMenuButton() {
    try {
      var menu = document.getElementById('createMenu');
      if (!menu || menu.querySelector('[data-feng-router-menu]')) return;
      var btn = document.createElement('button');
      btn.className = 'menu-btn';
      btn.setAttribute('data-feng-router-menu', '1');
      btn.innerHTML = '<i data-lucide="git-branch" class="w-4 h-4"></i><span>' + escapeHtmlSafe(L('路由中转', 'Router Hub')) + '</span>';
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        try { if (typeof window.menuAdd === 'function') window.menuAdd(NODE_TYPE); } catch (err) {}
      });
      menu.appendChild(btn);
      refreshIconsSoon();
    } catch (e) {}
  }

  ensureMenuButton();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureMenuButton, { once: true });
  } else {
    setTimeout(ensureMenuButton, 0);
  }
  window.addEventListener('load', ensureMenuButton);
})();
