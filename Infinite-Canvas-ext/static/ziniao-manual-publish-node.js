(function () {
  const ext = window.CanvasExt = window.CanvasExt || {};
  if (ext.tkZiniaoManualPublishNodeInstalled) return;
  ext.tkZiniaoManualPublishNodeInstalled = true;

  const TYPE = 'tkZiniaoManualPublish';
  const API = '/api/tk/ziniao';
  const patched = new Set();
  const busy = new Set();
  const calendarStates = new Map();
  const TEXT_SOURCE_TYPES = new Set(['text', 'prompt', 'promptGroup', 'llm']);
  const sourceTypes = new Set(['video', 'rh', 'ltxDirector', 'generator', 'msgen', 'comfy', 'output', 'image', 'group', ...TEXT_SOURCE_TYPES]);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);

  function getFn(name) {
    try { return window[name] || eval(name); } catch (_) { return null; }
  }
  function callFn(name, args = []) {
    const fn = getFn(name);
    return typeof fn === 'function' ? fn.apply(window, args) : undefined;
  }
  function replaceFn(name, fn) {
    try { eval(`${name} = fn`); } catch (_) {}
    try { window[name] = fn; } catch (_) {}
  }
  function globalValue(name, fallback = null) {
    try { return eval(name); } catch (_) { return window[name] ?? fallback; }
  }
  function allNodes() { return globalValue('nodes', []) || []; }
  function allConnections() { return globalValue('connections', []) || []; }
  function configFor(node) {
    if (!node.tkZiniaoManualPublish || typeof node.tkZiniaoManualPublish !== 'object') node.tkZiniaoManualPublish = {};
    if (typeof node.tkZiniaoManualPublish.isAigc !== 'boolean') node.tkZiniaoManualPublish.isAigc = false;
    if (typeof node.tkZiniaoManualPublish.brandContent !== 'boolean') node.tkZiniaoManualPublish.brandContent = false;
    if (!Array.isArray(node.tkZiniaoManualPublish.stores)) node.tkZiniaoManualPublish.stores = [];
    return node.tkZiniaoManualPublish;
  }
  function sellerMode(config) { return config?.sellerMode === 'self_operated' ? 'self_operated' : 'managed'; }
  function sellerModeLabel(config) { return sellerMode(config) === 'self_operated' ? '自运营' : '全托管'; }
  function renderSellerMode(node) {
    const button=nodeElement(node)?.querySelector('[data-znp-seller-mode]');
    if(!button)return;
    const mode=sellerMode(configFor(node));
    button.dataset.mode=mode;
    button.textContent=`店铺类型：${mode==='self_operated'?'自运营':'全托管'}`;
    button.title=mode==='self_operated'?'当前任务按自运营店铺页面执行；点击切换为全托管':'当前任务按全托管店铺页面执行；点击切换为自运营';
    button.setAttribute('aria-pressed',String(mode==='self_operated'));
  }
  const SCHEDULE_TIME_ZONE = 'Asia/Shanghai';
  function scheduledAtFromInput(value) {
    const raw = String(value ?? '').trim();
    if (!raw) return '';
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw)) return `${raw}:00+08:00`;
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(raw)) return `${raw}+08:00`;
    const explicit = raw.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})$/);
    if (explicit) return `${explicit[1]}:${explicit[2] || '00'}${explicit[3]}`;
    const timestamp = Date.parse(raw);
    return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : raw;
  }
  function scheduledInputValue(value) {
    const timestamp = Date.parse(String(value ?? '').trim());
    if (!Number.isFinite(timestamp)) return '';
    try {
      const parts = new Intl.DateTimeFormat('en', {
        timeZone: SCHEDULE_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).formatToParts(new Date(timestamp));
      const values = Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
      return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}`;
    } catch (_) { return ''; }
  }
  function validScheduledAt(value) {
    return !String(value ?? '').trim() || Number.isFinite(Date.parse(String(value).trim()));
  }
  function save() { callFn('scheduleSave'); }
  function nodeElement(node) {
    return [...document.querySelectorAll('.tk-ziniao-manual-publish-node')].find(el => el.dataset.id === String(node.id));
  }
  async function api(path, options = {}) {
    const response = await fetch(`${API}${path}`, { cache: 'no-store', ...options });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.ok === false) throw new Error(body.error || body.detail || `请求失败 (${response.status})`);
    return body.data ?? body;
  }
  function mediaKind(url) {
    if (/\.(mp4|mov|m4v|webm|mkv)(?:[?#]|$)/i.test(url)) return 'video';
    if (/\.(jpg|jpeg|png|webp)(?:[?#]|$)/i.test(url)) return 'image';
    return '';
  }
  function textFromSource(source) {
    if (source?.type === 'prompt') return String(source.text || '');
    if (source?.type === 'promptGroup') {
      return (source.items || []).map(id => allNodes().find(node => String(node.id) === String(id)))
        .filter(node => node?.type === 'prompt').map(node => String(node.text || '')).filter(Boolean).join('\n\n');
    }
    if (source?.type === 'llm') return String(source.outputText || '');
    if (source?.type === 'text') return String(source.text ?? source.content ?? source.value ?? source.outputText ?? '');
    return '';
  }
  function connectedTextSources(node) {
    return allConnections().filter(link => String(link.to) === String(node.id))
      .map(link => allNodes().find(item => String(item.id) === String(link.from)))
      .filter(source => TEXT_SOURCE_TYPES.has(source?.type))
      .map(source => ({ source, text: textFromSource(source) }));
  }
  function parseHashtags(value) {
    const raw = String(value || '').replace(/＃/g, '#').trim();
    if (!raw) return { hashtags: '', valid: true };
    const matches = [...raw.matchAll(/#[^#]*/g)];
    const residue = raw.replace(/#[^#]*/g, '').trim();
    const tags = matches.map(match => `#${match[0].slice(1).replace(/\s+/g, '')}`);
    const hashtags = tags.join(' ');
    return { hashtags, valid: !residue && tags.length > 0 && tags.every(tag => /^#[^\s#]+$/.test(tag)) };
  }
  function parsePublishText(value) {
    const text = String(value || '').replace(/\r\n?/g, '\n').trim();
    const lines = text.split('\n');
    const captionLines = [], hashtagLines = [];
    let section = 'caption', hasSectionMarker = false;
    for (const line of lines) {
      const marker = line.match(/^\s*(?:【\s*([^】]+?)\s*】|\[\s*([^\]]+?)\s*\]|(正文|文案|话题标签|话题|标签|caption|body|hashtags|tags)\s*[：:])\s*(.*)$/i);
      if (!marker) { (section === 'hashtags' ? hashtagLines : captionLines).push(line); continue; }
      const label = String(marker[1] || marker[2] || marker[3] || '').trim().toLowerCase();
      const nextSection = /^(?:话题标签|话题|标签|hashtags|tags)$/.test(label) ? 'hashtags' : 'caption';
      section = nextSection;
      hasSectionMarker = true;
      if (marker[4]) (section === 'hashtags' ? hashtagLines : captionLines).push(marker[4]);
    }
    if (!hasSectionMarker) {
      const tail = text.match(/(?:^|\n)(#[^\n]*(?:\n#[^\n]*)*)\s*$/);
      if (tail) {
        const start = tail.index + (tail[0].startsWith('\n') ? 1 : 0);
        const parsedTags = parseHashtags(tail[1]);
        return { caption: text.slice(0, start).trim(), ...parsedTags };
      }
      return { caption: text, hashtags: '', valid: true };
    }
    const parsedTags = parseHashtags(hashtagLines.join('\n'));
    return { caption: captionLines.join('\n').trim(), ...parsedTags };
  }
  function publishTextInput(node) {
    const sources = connectedTextSources(node);
    if (!sources.length) return { connected: false, parsed: null, error: '' };
    if (sources.length > 1) return { connected: true, parsed: null, error: '请只连接一个文本来源' };
    const parsed = parsePublishText(sources[0].text);
    return { connected: true, parsed, source: sources[0].source, error: parsed.valid ? '' : '话题区格式无法解析，请检查标签是否以 # 开始' };
  }
  function textSourceSignature(node) {
    return JSON.stringify(connectedTextSources(node).map(({ source, text }) => {
      let hash = 2166136261;
      for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
      return [String(source.id), text.length, hash >>> 0];
    }));
  }
  function syncTextSourceSignature(node) {
    const config = configFor(node);
    const signature = textSourceSignature(node);
    const previous = config.publishTextSourceSignature;
    config.publishTextSourceSignature = signature;
    if ((previous !== undefined && previous !== signature) || (previous === undefined && connectedTextSources(node).length && Object.keys(config.workflow || {}).length)) {
      clearWorkflow(node, 'form');
    }
  }
  function collectMedia(node) {
    const videos = [], covers = [];
    const push = (item, fallbackKind = '') => {
      const url = String(item?.originalLocalUrl || item?.url || item?.path || item || '').trim();
      if (!url || !/^(?:\/(?!\/)|https?:\/\/)/i.test(url)) return;
      const kind = String(item?.kind || item?.mediaKind || '').toLowerCase() || mediaKind(url) || fallbackKind;
      if (kind !== 'video' && kind !== 'image') return;
      let name = item?.name || item?.filename;
      if (!name) {
        try { name = decodeURIComponent(url.split(/[\\/]/).pop().split('?')[0]); } catch (_) {}
      }
      (kind === 'video' ? videos : covers).push({ url, name: name || (kind === 'video' ? '视频素材' : '封面图片') });
    };
    for (const link of allConnections().filter(connection => String(connection.to) === String(node.id))) {
      const source = allNodes().find(item => String(item.id) === String(link.from));
      if (!source) continue;
      const refsFn = getFn('mediaRefsFromNode');
      let refs = [];
      try { if (typeof refsFn === 'function') refs = refsFn(source) || []; } catch (_) {}
      if (refs.length) refs.forEach(ref => push(ref, ref.kind));
      else if (source.type === 'image' && source.url) push(source, source.mediaKind || mediaKind(source.url) || 'image');
      else {
        const list = source.type === 'output' ? source.images || [] : source.generatedOutputs || [];
        list.forEach(item => push(item));
      }
    }
    const config = configFor(node);
    if (config.localVideo?.url) videos.push(config.localVideo);
    if (config.localCover?.url) covers.push(config.localCover);
    const unique = list => list.filter((item, index) => list.findIndex(other => other.url === item.url) === index);
    return { videos: unique(videos), covers: unique(covers) };
  }
  function mediaInputSignature(node, kind) {
    const media = collectMedia(node);
    const items = kind === 'video' ? media.videos : media.covers;
    return JSON.stringify(items.map(item => [item.url, item.name]));
  }
  function setPort(el, node) {
    let port = el.querySelector('.port.in');
    if (!port) {
      port = document.createElement('div');
      port.className = 'port in';
      el.appendChild(port);
    }
    port.title = '连接视频/图片素材，以及 Prompt、Prompt 组或 LLM 文本来源';
    port.onmousedown = event => {
      if (event.button === 0 && !event.shiftKey) callFn('startLink', [event, node.id, 'in']);
    };
    let output = el.querySelector('.port.out');
    if (!output) { output = document.createElement('div'); output.className = 'port out'; el.appendChild(output); }
    output.title = '连接到 TikTok 紫鸟发布总控';
    output.onmousedown = event => {
      if (event.button === 0 && !event.shiftKey) callFn('startLink', [event, node.id, 'out']);
    };
  }
  function taskOutput(node) {
    const config = configFor(node);
    const textInput = publishTextInput(node);
    const content = textInput.connected ? (textInput.parsed || { caption: '', hashtags: '' }) : config;
    const shopName=String(config.manualShopName||'').trim();
    const countryCode=String(config.manualCountryCode||'').trim().toUpperCase();
    const contextReady=!!(shopName&&/^[A-Z]{2}$/.test(countryCode));
    const contextFingerprint=contextReady?(String(config.legacyContextFingerprint||'')||JSON.stringify(['manual',String(config.storeId||''),shopName,countryCode])):'';
    const media = collectMedia(node);
    const selectedVideo=media.videos.find(item=>item.url===config.videoUrl)||(media.videos.length===1?media.videos[0]:null);
    const selectedCover=media.covers.find(item=>item.url===config.coverUrl)||(!config.coverTouched&&media.covers.length===1?media.covers[0]:null);
    return {
      schema: 'tk-ziniao-task/v1', source_node_id: String(node.id),
      store_id: String(config.storeId || ''), store_name: String(config.storeName || ''),
      shop_name: shopName, country_code: countryCode,
      account_id: String(config.manualAccountId || '').trim(), video_url: String(selectedVideo?.url || config.videoUrl || ''),
      video_name: String(selectedVideo?.name || config.localVideo?.name || ''),
      cover_url: String(selectedCover?.url || ''), caption: String(content.caption || ''),
      hashtags: String(content.hashtags || ''), product_id: String(config.productId || ''),
      seller_mode: sellerMode(config),
      scheduled_at: scheduledAtFromInput(config.scheduledAt),
      is_aigc: config.isAigc === true, brand_content: config.brandContent === true,
      context_fingerprint: contextFingerprint, context_ready: contextReady,
      audit_passed: config.workflow?.audit?.verified === true && config.workflow?.audit?.result?.passed === true,
    };
  }
  function setStatus(node, message, state = '') {
    const el = nodeElement(node);
    const text = el?.querySelector('[data-znp-session-state]');
    const dot = el?.querySelector('[data-znp-session-dot]');
    if (text) { text.textContent = message; text.dataset.state = state; }
    if (dot) dot.dataset.state = state;
  }
  function setMessage(node, message, state = '') {
    const el = nodeElement(node);
    const box = el?.querySelector('[data-znp-message]');
    if (box) { box.textContent = message || ''; box.dataset.state = state; }
  }
  function isRealMarketingAccount(value) { return /^user\d+$/i.test(String(value || '').trim()); }
  function normalizeAccounts(data) {
    if (data?.scope !== 'seller_center_marketing_accounts' || data?.complete !== true) return [];
    const rows = Array.isArray(data?.accounts) ? data.accounts : [];
    return rows.map((account, index) => ({
      key: String(account.id || account.account_id || account.unique_id || account.username || `account-${index}`),
      label: String(account.unique_id || account.username || account.name || account.id || `账号 ${index + 1}`),
      raw: account,
    })).filter(account => isRealMarketingAccount(account.key) || isRealMarketingAccount(account.label));
  }
  function normalizeRegionMap(data) {
    if (data?.complete !== true || !Array.isArray(data?.regions)) return null;
    return data.regions.map(region => ({
      code:String(region.region || '').trim().toUpperCase(),
      accounts:(Array.isArray(region.accounts) ? region.accounts : []).filter(account => account?.id).map(account => ({
        // The aggregate panel exposes author_id/author_name, not the
        // editor's user-prefixed unique_id. Keep this mapping as preload data;
        // the real user... labels are filled from the editor account API.
        key:String(account.id), label:String(account.name || account.label || account.id), selected:account.selected === true,
        post_eligibility:account.post_eligibility ?? null, role:account.shop_creator_role ?? null, status:account.shop_creator_status ?? null,
      })),
    })).filter(region => /^[A-Z]{2}$/.test(region.code));
  }
  function isBoundMarketingAccountsPage(context) {
    const path=String(context?.page_path||'');
    return /^\/profile\/bind-account(?:\?|$)/i.test(path) && /(?:\?|&)tab=channel_account(?:&|$)/i.test(path);
  }
  function hasMappedRegion(data, country) {
    if(data?.complete !== true || !Array.isArray(data?.regions)) return false;
    return data.regions.some(row=>String(row.region||'').toUpperCase()===String(country||'').toUpperCase());
  }
  function mergeCountryOptions(options, regions) {
    const rows=Array.isArray(options)?options.map(row=>({...row})):[];
    const seen=new Set(rows.map(row=>String(row.key||'').toUpperCase()));
    for(const region of regions||[])if(!seen.has(region.code)){
      rows.push({key:region.code,label:region.code,has_accounts:region.accounts.length>0});seen.add(region.code);
    }
    return rows;
  }
  function applyRegionAccounts(node, country) {
    const config=configFor(node),region=(config.regionAccounts || []).find(row=>row.code===String(country||'').toUpperCase());
    // The all-region mapping contains author IDs, not editor user handles.
    // Use it for country candidates only; real accounts come from the current
    // bound-account page or editor account API.
    const accounts=(region?.accounts || []).filter(account=>isRealMarketingAccount(account.key)||isRealMarketingAccount(account.label));
    config.accounts=accounts.map(account=>({key:account.key,label:account.label}));
    const selected=accounts.filter(account=>account.selected) || [];
    config.accountKey=selected.length===1?selected[0].key:accounts.length===1?accounts[0].key:'';
    renderAccounts(node);save();
    return region || null;
  }
  function acceptContext(node, context, uncertain = false) {
    const config = configFor(node);
    const priorShop=String(config.context?.name || '');
    const changed = config.context?.fingerprint !== context?.fingerprint;
    if (changed || uncertain) {
      config.accounts = []; config.accountKey = ''; config.productId = '';
      if (uncertain) {
        config.regionAccounts=[]; config.shops = []; config.countries = [];
      }
      clearWorkflow(node, 'upload');
      const input = nodeElement(node)?.querySelector('[data-znp-product-id]');
      if (input) input.value = '';
    }
    config.context = context || null;
    config.session = { state:context?.ready && !uncertain ? 'connected' : 'error', checkedAt:Date.now(), storeContext:context?.fingerprint || '' };
    renderContext(node); renderAccounts(node); save();
  }
  function renderContext(node) {
    const config = configFor(node), el = nodeElement(node);
    if (!el) return;
    for (const [kind, rows, current] of [['shop',config.shops,config.manualShopName],['country',config.countries,config.manualCountryCode]]) {
      const select=el.querySelector(`[data-znp-${kind}]`);
      if (!select) continue;
      const fallback = current && !(rows || []).length && config.context?.draft_open
        ? `<option value="${esc(current)}" selected disabled>当前：${esc(config.context?.country_label && kind==='country' ? config.context.country_label : current)}（草稿打开，列表暂缓读取）</option>`
        : '<option value="">先读取可选列表</option>';
      select.innerHTML=fallback+(rows || []).map(row=>`<option value="${esc(row.key)}" ${row.key===current?'selected':''} ${row.disabled?'disabled':''}>${esc(row.label)}${row.disabled?'（不可选）':''}</option>`).join('');
    }
    const label=el.querySelector('[data-znp-context-state]');
    if(label)label.textContent=config.context?.ready ? `${config.context.name} · ${config.context.country_label || config.context.country}${config.context.draft_open?' · 有草稿，切换已保护':''}` : '请读取 Seller Center 店铺和国家';
    updateControls(node);
  }
  function renderStores(node) {
    const el=nodeElement(node),config=configFor(node),select=el?.querySelector('[data-znp-store]');
    if(!select)return;
    select.innerHTML='<option value="">选择紫鸟店铺环境</option>'+(config.stores||[]).map(store=>
      `<option value="${esc(store.store_id)}" ${store.store_id===config.storeId?'selected':''}>${esc(store.name)}${store.running?' · 运行中':''}</option>`).join('');
  }
  async function loadStores(node) {
    if(busy.has(node.id))return;
    busy.add(node.id);updateControls(node);setMessage(node,'正在读取紫鸟环境列表…','loading');
    try {
      const data=await api('/stores'),config=configFor(node);
      config.stores=Array.isArray(data.stores)?data.stores:[];
      if(!config.stores.length)throw new Error('未读取到紫鸟浏览器环境');
      if(!config.stores.some(store=>store.store_id===config.storeId)){
        const running=config.stores.filter(store=>store.running);
        if(config.stores.length===1)config.storeId=config.stores[0].store_id;
        else if(running.length===1)config.storeId=running[0].store_id;
      }
      config.storeName=config.stores.find(store=>store.store_id===config.storeId)?.name||'';
      renderStores(node);save();
      setMessage(node,`已加载 ${config.stores.length} 个环境；店铺、国家和账号请手工填写。`,'success');
    }catch(error){setMessage(node,error.message||'读取紫鸟环境失败','error');}
    finally{busy.delete(node.id);updateControls(node);}
  }
  async function loadContextOptions(node) {
    const config=configFor(node),store_id=config.storeId;
    const result=await api(`/context?store_id=${encodeURIComponent(store_id)}`);
    if(!result.context?.ready)throw new Error('切换后店铺和国家上下文尚未就绪');
    acceptContext(node,result.context);
    if(Array.isArray(result.shops)&&result.shops.length)config.shops=result.shops;
    if(!config.regionAccounts?.length)config.countries=Array.isArray(result.countries)?result.countries:[];
    renderContext(node);save();
  }
  async function refreshCountriesAfterShopChange(node) {
    const config=configFor(node),fingerprint=config.context?.fingerprint;
    let result;
    try { result=await api(`/region-accounts?store_id=${encodeURIComponent(config.storeId)}&refresh=true`); }
    catch (_) { result=null; }
    const regions=normalizeRegionMap(result);
    if(regions?.length){
      config.regionAccounts=regions;
      // Keep the existing Seller Center country options and append only mapped regions.
      config.countries=mergeCountryOptions(config.countries,regions);
      applyRegionAccounts(node,config.context?.country);
    } else {
      config.regionAccounts=[];
      const fallback=await api('/list-countries',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({store_id:config.storeId,seller_mode:sellerMode(config)})});
      if(!fingerprint||fallback.context?.fingerprint!==fingerprint)throw new Error('读取国家列表时店铺或国家上下文变化，请重新检查');
      config.countries=Array.isArray(fallback.options)?fallback.options:[];
    }
    renderContext(node);save();
  }
  async function refreshAccountsAfterCountryChange(node) {
    const config=configFor(node),fingerprint=config.context?.fingerprint;
    config.accounts=[];config.accountKey='';renderAccounts(node);save();
    const hasMap=Array.isArray(config.regionAccounts)&&config.regionAccounts.length>0;
    const mapped=applyRegionAccounts(node,config.context?.country);
    if(mapped?.accounts.length){
      config.session={state:'connected',checkedAt:Date.now(),storeContext:fingerprint||''};
      return {complete:true,source:'seller_auto_video_plan_all_region'};
    }
    config.accounts=[];config.accountKey='';renderAccounts(node);save();
    if(hasMap)return {complete:true,source:'seller_auto_video_plan_all_region',accounts:[]};
    const result=await api(`/accounts?store_id=${encodeURIComponent(config.storeId)}&refresh=true`);
    if(!fingerprint||result.store_context?.fingerprint!==fingerprint)throw new Error('读取账号时店铺或国家上下文变化，请重新检查');
    const accounts=normalizeAccounts(result);
    config.accounts=accounts.map(account=>({key:account.key,label:account.label}));
    const current=accounts.find(account=>account.raw.current);
    config.accountKey=current?.key||(accounts.length===1?accounts[0].key:'');
    config.session={state:'connected',checkedAt:Date.now(),storeContext:fingerprint};
    renderAccounts(node,accounts);save();
    return result;
  }
  async function contextAction(node, action) {
    if(busy.has(node.id))return;
    const config=configFor(node),el=nodeElement(node),wasConnected=config.session?.state==='connected';
    const switchKind=action==='switch-shop'?'shop':action==='switch-country'?'country':'';
    const key=switchKind?el.querySelector(`[data-znp-${switchKind}]`).value:'';
    if(switchKind&&!key){setMessage(node,'请先读取列表并选择目标','error');return;}
    if(!config.storeId){setMessage(node,'先选择并打开紫鸟店铺环境','error');return;}
    const payload={store_id:config.storeId,seller_mode:sellerMode(config),...(switchKind?{[switchKind==='shop'?'shop_name':'country_code']:key,expected_context:config.context?.fingerprint}:{})};
    if(switchKind==='shop'){config.regionAccounts=[];config.countries=[];config.accounts=[];config.accountKey='';}
    busy.add(node.id);updateControls(node);setMessage(node,'正在读取或核验店铺与国家…','loading');
    try {
      const result=action==='context'?await api(`/context?store_id=${encodeURIComponent(config.storeId)}`):await api('/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
      acceptContext(node,result.context);
      if(!result.context?.ready&&action==='context'){
        config.session={state:'connected',checkedAt:Date.now(),storeContext:''};
        setStatus(node,'紫鸟已连接，但当前页面未读到店铺/国家信息','connected');
        setMessage(node,'请在紫鸟中打开目标店铺页面，确认右上角商家和国家显示后再读取。','loading');
        return;
      }
      if(!result.context?.ready)throw new Error('店铺和国家尚未就绪，请重新读取');
      if(action==='list-shops')config.shops=result.options || [];
      if(action==='list-countries')config.countries=result.options || [];
      let accountResult=null;
      if(switchKind){
        await loadContextOptions(node);
        if(switchKind==='shop'){
          await refreshCountriesAfterShopChange(node);
          accountResult=await refreshAccountsAfterCountryChange(node);
        } else accountResult=await refreshAccountsAfterCountryChange(node);
      }
      renderContext(node);save();
      setMessage(node,switchKind==='shop'
        ? `店铺已切换，已刷新 ${config.countries.length} 个国家、${config.accounts.length} 个账号：${result.context.name} · ${result.context.country}`
        : switchKind==='country'
          ? accountResult?.complete
            ? `国家已切换，映射中 ${config.accounts.length} 个账号：${result.context.name} · ${result.context.country}`
            : `国家已切换，账号 API 已请求；当前没有可读取的已上传视频编辑器：${result.context.name} · ${result.context.country}`
          : '已读取当前店铺/国家；未改变视频草稿。','success');
    } catch(error) {
      // Failed reads cannot prove that previously verified context is current.
      acceptContext(node,null,true);
      setStatus(node,'店铺和国家状态未确认，请重新检查','error');
      setMessage(node,error.message,'error');
      if(wasConnected){
        config.session={state:'connected',checkedAt:Date.now(),storeContext:''};
        setStatus(node,'紫鸟已连接，但店铺/国家上下文暂不可读','connected');
      }
    } finally {busy.delete(node.id);updateControls(node);}
  }
  async function checkSession(node) {
    const el = nodeElement(node);
    if (!el || busy.has(node.id)) return;
    busy.add(node.id);
    updateControls(node);
    setStatus(node, '正在检查紫鸟 Seller Center 会话…', 'loading');
    setMessage(node, '');
    const config=configFor(node);
    let connection=null;
    try {
      if(!config.storeId)throw new Error('请先读取并选择紫鸟店铺环境');
      connection=await api(`/session/status?store_id=${encodeURIComponent(config.storeId)}&force=true`);
      if(connection.cdp_connected!==true||connection.seller_center_open!==true)throw new Error('已打开紫鸟环境，但尚未连接到 Seller Center 页面');
      const current=await api(`/context?store_id=${encodeURIComponent(config.storeId)}`);
      acceptContext(node,current.context);
      if(Array.isArray(current.shops))config.shops=current.shops;
      if(Array.isArray(current.countries))config.countries=current.countries;
      try {
        const mapped=normalizeRegionMap(await api(`/region-accounts?store_id=${encodeURIComponent(config.storeId)}&refresh=true`));
        if(mapped?.length){
          config.regionAccounts=mapped;
          config.countries=mergeCountryOptions(config.countries,mapped);
          if(!current.context?.draft_open)applyRegionAccounts(node,current.context?.country);
        }
      } catch (_) {}
      // Context responses can omit candidate arrays. Complete the preset
      // state through the authenticated read-only endpoints before rendering.
      if(!Array.isArray(config.shops)||!config.shops.length){
        try {
          const shops=await api('/list-shops',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({store_id:config.storeId,seller_mode:sellerMode(config)})});
          config.shops=Array.isArray(shops.options)?shops.options:[];
        } catch (_) {}
      }
      if(!Array.isArray(config.countries)||!config.countries.length){
        try {
          const countries=await api('/list-countries',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({store_id:config.storeId,seller_mode:sellerMode(config)})});
          config.countries=Array.isArray(countries.options)?countries.options:[];
        } catch (_) {}
      }
      if(config.regionAccounts?.length&&!current.context?.draft_open)applyRegionAccounts(node,current.context?.country);
      {
        try {
          const data=await api(`/accounts?store_id=${encodeURIComponent(config.storeId)}&refresh=true`);
          const accounts=normalizeAccounts(data);
          if(accounts.length && String(data.store_context?.fingerprint||'')===String(current.context.fingerprint||'')){
            config.accounts=accounts.map(account=>({key:account.key,label:account.label}));
            config.accountKey=accounts.find(account=>account.raw.current)?.key||(accounts.length===1?accounts[0].key:'');
            renderAccounts(node,accounts);
          }
        } catch (_) {}
      }
      renderContext(node);save();
      if(!current.context?.ready){
        config.session={state:'connected',checkedAt:Date.now(),storeContext:''};
        setStatus(node,`紫鸟已连接 Seller Center（${connection.page_path||'页面已打开'}）；店铺/国家信息尚未就绪`,'connected');
        setMessage(node,'请在紫鸟中打开目标店铺页面，确认右上角商家和国家显示后再读取上下文。发布阶段仍处于禁用状态。','loading');
        return;
      }
      if(config.regionAccounts?.length && config.accounts?.length){
        // Keep editor/bind-page user... accounts when one was read; only use
        // the aggregate panel's author mapping as a preselection fallback.
        if(!config.accounts.some(account=>/^user\\d+$/i.test(String(account.label||''))))applyRegionAccounts(node,current.context.country);
        config.session={state:'connected',checkedAt:Date.now(),storeContext:current.context.fingerprint};
        renderAccounts(node);
        setStatus(node,`已从跨国家映射加载 ${config.countries.length} 个国家及当前账号`,'connected');
        setMessage(node,current.context.draft_open?'账号候选已从映射加载；当前草稿仍由执行阶段复核。':'按当前国家预设账号；执行发布准备时仍会复核实际账号和权限。','success');
        save();return;
      }
      if(!current.context.draft_open && config.regionAccounts?.length && !config.accounts?.length){
        if(!config.regionAccounts?.length){config.accounts=[];config.accountKey='';}
        config.session={state:'connected',checkedAt:Date.now(),storeContext:current.context.fingerprint};
        renderAccounts(node);setStatus(node,config.regionAccounts?.length?'已从跨国家账号映射读取国家和账号':'店铺和国家已通过接口读取','connected');
        if(config.regionAccounts?.length)setMessage(node,'可按国家直接选择预设账号；执行发布准备时仍会在编辑器中核验账号。','loading');
        else try{
          const [shops,countries]=await Promise.all([
            api('/list-shops',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({store_id:config.storeId,seller_mode:sellerMode(config)})}),
            api('/list-countries',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({store_id:config.storeId,seller_mode:sellerMode(config)})}),
          ]);
          config.shops=shops.options||[];config.countries=countries.options||[];renderContext(node);
          setMessage(node,'未取得跨国家账号映射，已回退加载完整国家列表；账号会在编辑器中复核。','success');
        }catch(error){setMessage(node,`国家列表回退读取失败：${error.message}`,'error');}
        save();return;
      }
      const data = await api(`/accounts?store_id=${encodeURIComponent(config.storeId)}&refresh=true`);
      const accounts = normalizeAccounts(data);
      const previousContext = String(config.session?.storeContext || '');
      const nextContext = String(data.store_context?.fingerprint || '');
      if(nextContext !== current.context.fingerprint) { acceptContext(node,null,true); throw new Error('读取账号时店铺或国家变化，请重新检查'); }
      const priorAccount = config.accountKey || '';
      const selected = accounts.find(account => account.key === config.accountKey);
      if (!selected) config.accountKey = accounts.find(account => account.raw.current)?.key || (accounts.length === 1 ? accounts[0].key : '');
      config.accounts = accounts.map(account => ({ key: account.key, label: account.label }));
      config.session = { state: 'connected', checkedAt: Date.now(), storeContext:nextContext };
      if (previousContext && nextContext && previousContext !== nextContext) clearWorkflow(node, 'upload');
      else if (priorAccount !== config.accountKey) clearWorkflow(node, 'account');
      renderAccounts(node, accounts);
      setStatus(node, accounts.length
        ? `紫鸟会话已连接，已读取 ${accounts.length} 个营销账号选项`
        : data.pending_video_upload ? '会话已连接；当前页面尚无账号列表，可填写准确账号 ID，执行时会回读确认' : '已连接 Seller Center，但未读取到营销账号选项；可填写准确账号 ID', 'connected');
      save();
      updateControls(node);
    } catch (error) {
      acceptContext(node,null,true);
      if(connection?.cdp_connected===true&&connection.seller_center_open===true){
        config.session={state:'connected',checkedAt:Date.now(),storeContext:''};
        setStatus(node,`紫鸟已连接 Seller Center（${connection.page_path||'页面已打开'}），但店铺/国家上下文暂不可读`,'connected');
        setMessage(node,error.message||'','error');
        updateControls(node);
        return;
      }
      setStatus(node, error.message || '紫鸟会话检查失败', 'error');
      updateControls(node);
    } finally {
      busy.delete(node.id);
      updateControls(node);
    }
  }
  function renderAccounts(node, supplied = null) {
    const el = nodeElement(node), select = el?.querySelector('[data-znp-account]');
    if (!select) return;
    const accounts = supplied || (configFor(node).accounts || []).map(account => ({ ...account, key: account.key, label: account.label }));
    const chosen = configFor(node).accountKey;
    select.innerHTML = '<option value="">选择 TikTok 营销账号</option>' + accounts.map(account =>
      `<option value="${esc(account.key)}" ${account.key === chosen ? 'selected' : ''}>${esc(account.label)}</option>`
    ).join('');
    const manual=el?.querySelector('[data-znp-account-manual]');
    if(manual){manual.hidden=accounts.length>0;manual.value=accounts.length?'':chosen;}
    updateControls(node);
  }
  function renderMedia(node) {
    const el = nodeElement(node);
    if (!el) return;
    const config = configFor(node), { videos, covers } = collectMedia(node);
    const videoSignature = JSON.stringify(videos.map(item => [item.url, item.name]));
    const coverSignature = JSON.stringify(covers.map(item => [item.url, item.name]));
    if (config.mediaInputSignature) {
      if (config.mediaInputSignature.video !== videoSignature) clearWorkflow(node, 'upload');
      else if (config.mediaInputSignature.cover !== coverSignature) clearWorkflow(node, 'form');
    }
    config.mediaInputSignature = { video: videoSignature, cover: coverSignature };
    const priorVideo = config.videoUrl, priorCover = config.coverUrl;
    if (!videos.some(item => item.url === config.videoUrl)) config.videoUrl = videos.length === 1 ? videos[0].url : '';
    if (!covers.some(item => item.url === config.coverUrl)) {
      config.coverUrl = !config.coverTouched && covers.length === 1 ? covers[0].url : '';
    }
    if (priorVideo !== config.videoUrl) clearWorkflow(node, 'upload');
    else if (priorCover !== config.coverUrl) clearWorkflow(node, 'form');
    const selected = videos.find(item => item.url === config.videoUrl);
    const preview = el.querySelector('[data-znp-video-preview]');
    const placeholder = el.querySelector('[data-znp-video-placeholder]');
    const label = el.querySelector('[data-znp-video-label]');
    const list = el.querySelector('[data-znp-video-list]');
    const dropdown = el.querySelector('[data-znp-video-dropdown]');
    label.textContent = selected?.name || (videos.length ? '选择视频素材' : '连接视频节点');
    list.innerHTML = videos.length ? videos.map((video, index) => `
      <button type="button" class="znp-video-item ${video.url === config.videoUrl ? 'active' : ''}" data-znp-video-item="${esc(video.url)}" title="${esc(video.name)}">
        <video src="${esc(video.url)}#t=0.1" preload="none" muted playsinline></video><span>${esc(video.name)}</span><small>${index + 1}</small>
      </button>`).join('') : '<div class="znp-empty">请连接包含视频的画布节点</div>';
    list.querySelectorAll('[data-znp-video-item]').forEach(item => {
      item.addEventListener('mouseenter', () => previewVideo(node, item.dataset.znpVideoItem, true));
      item.addEventListener('focus', () => previewVideo(node, item.dataset.znpVideoItem, true));
      item.addEventListener('click', () => {
        config.videoUrl = item.dataset.znpVideoItem;
        clearWorkflow(node, 'upload');
        dropdown.hidden = true;
        el.classList.remove('znp-dropdown-open');
        save(); renderMedia(node); updateControls(node);
      });
    });
    list.onmouseleave = () => previewVideo(node, config.videoUrl, false);
    list.onfocusout = event => { if (!list.contains(event.relatedTarget)) previewVideo(node, config.videoUrl, false); };
    placeholder.hidden = !!selected;
    preview.hidden = !selected;
    if (!selected) { preview.pause(); preview.removeAttribute('src'); preview.dataset.url = ''; }
    else if (preview.dataset.url !== selected.url) {
      preview.pause(); preview.src = selected.url; preview.dataset.url = selected.url; preview.load();
    }
    const cover = el.querySelector('[data-znp-cover]');
    cover.innerHTML = '<option value="">不使用自定义封面</option>' + covers.map(item =>
      `<option value="${esc(item.url)}" ${item.url === config.coverUrl ? 'selected' : ''}>${esc(item.name)}</option>`
    ).join('');
    const coverPreview = el.querySelector('[data-znp-cover-preview]');
    const coverPlaceholder = el.querySelector('[data-znp-cover-placeholder]');
    const hasCover = !!config.coverUrl;
    coverPreview.hidden = !hasCover;
    if (coverPlaceholder) coverPlaceholder.hidden = hasCover;
    if (hasCover) {
      if (coverPreview.getAttribute('src') !== config.coverUrl) coverPreview.setAttribute('src', config.coverUrl);
    } else coverPreview.removeAttribute('src');
    const count = [videos.length && `${videos.length} 个视频`, covers.length && `${covers.length} 张封面图`].filter(Boolean).join(' · ');
    el.querySelector('[data-znp-asset-state]').textContent = count || '连接视频节点和可选的图片封面节点';
    updateControls(node);
  }
  function previewVideo(node, url, autoplay) {
    const el = nodeElement(node), preview = el?.querySelector('[data-znp-video-preview]');
    if (!preview) return;
    const placeholder = el.querySelector('[data-znp-video-placeholder]');
    if (!url) {
      preview.pause(); preview.removeAttribute('src'); preview.dataset.url = ''; preview.hidden = true;
      if (placeholder) placeholder.hidden = false;
      return;
    }
    preview.hidden = false;
    if (placeholder) placeholder.hidden = true;
    if (preview.dataset.url !== url) { preview.pause(); preview.src = url; preview.dataset.url = url; preview.load(); }
    if (autoplay) { preview.muted = true; preview.play().catch(() => {}); }
    else { preview.pause(); try { preview.currentTime = 0; } catch (_) {} }
  }
  function updateControls(node) {
    const el = nodeElement(node);
    if (!el) return;
    const config = configFor(node);
    const textInput = publishTextInput(node);
    const captionField = el.querySelector('[data-znp-caption]');
    const hashtagsField = el.querySelector('[data-znp-hashtags]');
    const textSourceState = el.querySelector('[data-znp-text-source-state]');
    if (captionField && hashtagsField) {
      captionField.readOnly = textInput.connected;
      hashtagsField.readOnly = textInput.connected;
      if (textInput.connected) {
        captionField.value = textInput.parsed?.caption || '';
        hashtagsField.value = textInput.parsed?.hashtags || '';
      } else {
        captionField.value = String(config.caption || '');
        hashtagsField.value = String(config.hashtags || '');
      }
    }
    const hashtagsLabel = hashtagsField?.closest('label')?.querySelector('.setting-title');
    if (hashtagsLabel) hashtagsLabel.textContent = textInput.connected ? '话题标签（标签内空格自动移除）' : '话题标签（格式：#a #bc）';
    if (textSourceState) {
      textSourceState.textContent = !textInput.connected ? '可连接 Prompt、Prompt 组或 LLM；推荐用【文案】和【话题标签】分段，文末 # 标签行也会自动识别' :
        textInput.error || `已连接 ${textInput.source?.title || textInput.source?.name || textInput.source?.type}；话题标签中的空格会自动移除`;
      textSourceState.dataset.state = textInput.error ? 'error' : textInput.connected ? 'success' : '';
    }
    const storeSelect=el.querySelector('[data-znp-store]');
    if(storeSelect)storeSelect.disabled=busy.has(node.id);
    const loadButton=el.querySelector('[data-znp-load-stores]');
    if(loadButton)loadButton.disabled=busy.has(node.id);
    el.querySelectorAll('[data-znp-setting]').forEach(control => { control.disabled = busy.has(node.id); });
    const submit=el.querySelector('[data-znp-submit-task]');
    if(submit){const validation=taskValidation(node);submit.disabled=busy.has(node.id)||!validation.valid;submit.title=validation.valid?'':'请补齐：'+validation.errors.join('、');}
    const calendarButton=el.querySelector('[data-znp-calendar-open]');
    if(calendarButton){const task=taskOutput(node);calendarButton.disabled=!task.shop_name||!task.country_code||!task.account_id;calendarButton.title=calendarButton.disabled?'请先填写店铺、国家和营销账号':'查看该店铺、国家和营销账号的发布记录';}
    const hashtags=el.querySelector('[data-znp-hashtags]');
    if(hashtags){const invalid=!!hashtags.value.trim()&&!validHashtagText(hashtags.value);hashtags.setAttribute('aria-invalid',String(invalid));hashtags.title=invalid?'格式应为 #a #bc，标签内部不能有空格':'';}
    if (hashtags && textInput.connected) hashtags.title = '标签中的空格会自动移除';
    const picker = el.querySelector('[data-znp-video-picker]');
    if (picker) picker.setAttribute('aria-expanded', String(!el.querySelector('[data-znp-video-dropdown]').hidden));
  }
  function validHashtagText(value) { return /^(?:#[^\s#]+)(?:\s+#[^\s#]+)*$/.test(String(value||'').trim()); }
  function calendarDateParts(value = new Date()) {
    const parts = new Intl.DateTimeFormat('en', {
      timeZone: SCHEDULE_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(value);
    return Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
  }
  function calendarDateKey(year, month, day) { return `${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`; }
  function calendarDateKeyForTimestamp(value) {
    const timestamp = Date.parse(String(value ?? ''));
    if (!Number.isFinite(timestamp)) return '';
    const parts = calendarDateParts(new Date(timestamp));
    return calendarDateKey(parts.year, parts.month, parts.day);
  }
  function calendarInitialSelection(task, now = new Date()) {
    const scheduledTimestamp=Date.parse(String(task?.scheduled_at ?? ''));
    const reference=Number.isFinite(scheduledTimestamp)?new Date(scheduledTimestamp):now;
    const parts=calendarDateParts(reference);
    const selectedDate=calendarDateKey(parts.year,parts.month,parts.day);
    return {year:parts.year,month:parts.month,selectedDate};
  }
  function nearestCalendarRecordDate(items, now = new Date()) {
    const days=[...new Set((Array.isArray(items)?items:[]).map(item=>calendarDateKeyForTimestamp(item?.timeline_at)).filter(Boolean))].sort();
    if(!days.length)return '';
    const today=calendarDateKeyForTimestamp(now);
    return days.find(day=>day>=today)||days[days.length-1];
  }
  function initialCalendarRecordDate(items, preferredDate, now = new Date()) {
    const dates=new Set((Array.isArray(items)?items:[]).map(item=>calendarDateKeyForTimestamp(item?.timeline_at)).filter(Boolean));
    return dates.has(preferredDate)?preferredDate:nearestCalendarRecordDate(items,now);
  }
  function calendarMonthCells(year, month) {
    const first = new Date(Date.UTC(year, month - 1, 1));
    const mondayOffset = (first.getUTCDay() + 6) % 7;
    const start = new Date(Date.UTC(year, month - 1, 1 - mondayOffset));
    return Array.from({length:42}, (_, index) => {
      const current = new Date(start.getTime() + index * 86400000);
      const y = current.getUTCFullYear(), m = current.getUTCMonth() + 1, d = current.getUTCDate();
      return {year:y,month:m,day:d,key:calendarDateKey(y,m,d),inMonth:y===year&&m===month};
    });
  }
  function calendarTimeLabel(value) {
    const timestamp = Date.parse(String(value ?? ''));
    if (!Number.isFinite(timestamp)) return '提交时间未知';
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone:SCHEDULE_TIME_ZONE,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23',
    }).format(new Date(timestamp));
  }
  function calendarClockLabel(value) {
    const timestamp=Date.parse(String(value??''));
    return Number.isFinite(timestamp)?new Intl.DateTimeFormat('zh-CN',{timeZone:SCHEDULE_TIME_ZONE,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(timestamp)):'--:--';
  }
  function calendarStatusLabel(status) {
    return ({queued:'等待发布',active:'发布中',done:'发布成功',blocked:'发布失败',stopped:'已停止',failed:'发布失败',error:'发布失败',debug_ready:'调试完成',prepared_no_product:'准备完成'})[status] || '等待发布';
  }
  function calendarStatusTone(status) {
    return String(status || '').toLowerCase() === 'done' ? 'published'
      : ['blocked','stopped','failed','error'].includes(String(status || '').toLowerCase()) ? 'failed'
        : 'planned';
  }
  function calendarAssetUrl(value) {
    const raw = String(value ?? '').trim();
    return /^(?:https?:\/\/|blob:)/i.test(raw) || (raw.startsWith('/') && !raw.startsWith('//')) ? raw : '';
  }
  function renderCalendarContent(node) {
    const state = calendarStates.get(String(node.id));
    const el = nodeElement(node), content = el?.querySelector('[data-znp-calendar-content]');
    if (!state || !content) return;
    const previewRecord = state.previewId
      ? (state.previewItem && String(state.previewItem.task_id) === state.previewId ? state.previewItem : null)
      : null;
    if (state.previewId && !previewRecord && !state.previewLoading && !state.previewError) state.previewId = '';
    const backButton = el?.querySelector('[data-znp-cal-back]');
    if (backButton) backButton.hidden = !state.previewId;
    const title = el?.querySelector('[data-znp-calendar-title]');
    if (title) title.textContent = state.previewId ? '任务预览' : '发布日历';
    if (state.previewId) {
      if (state.previewLoading) {
        content.innerHTML = '<div class="znp-calendar-preview-loading">正在读取任务详情…</div>';
        return;
      }
      if (state.previewError) {
        content.innerHTML = `<div class="znp-calendar-preview-error"><span>${esc(state.previewError)}</span><button type="button" class="znp-button" data-znp-cal-preview-retry>重试</button></div>`;
        return;
      }
      const record = previewRecord;
      if (record) {
        const task = record.task || {}, video = calendarAssetUrl(task.video_url), cover = calendarAssetUrl(task.cover_url);
        content.innerHTML = `<div class="znp-calendar-task-preview">
          <div class="znp-calendar-task-preview-body">
            <div class="znp-calendar-task-media-column">
              <div class="znp-calendar-video-frame znp-calendar-task-video">
                ${video ? `<video src="${esc(video)}" controls preload="metadata" playsinline></video>` : '<div class="znp-calendar-empty-media">无视频预览</div>'}
              </div>
              <div class="znp-calendar-task-cover">
                <span>封面预览</span>
                ${cover ? `<img src="${esc(cover)}" alt="任务封面">` : '<div class="znp-calendar-empty-cover">未设置封面</div>'}
              </div>
            </div>
            <div class="znp-calendar-task-info">
              <div class="znp-calendar-meta">
                <div><span>发布时间</span><b>${esc(calendarTimeLabel(record.timeline_at))}</b></div>
                <div><span>任务状态</span><b>${esc(calendarStatusLabel(record.status))}</b></div>
                <div><span>店铺 / 国家</span><b>${esc(task.shop_name || '')} · ${esc(task.country_code || '')}</b></div>
                <div><span>营销账号</span><b>${esc(task.account_id || '')}</b></div>
                <div><span>商品</span><b>${esc(task.product_id || '未设置')}</b></div>
              </div>
              <div class="znp-calendar-task-content">
                <section><label>发布正文</label><p>${esc(String(task.caption || '未填写文案'))}</p></section>
                <section><label>话题标签</label><p>${esc(String(task.hashtags || '未设置话题'))}</p></section>
              </div>
            </div>
          </div>
        </div>`;
        return;
      }
    }
    const lastDay = new Date(Date.UTC(state.year, state.month, 0)).getUTCDate();
    const counts = new Map();
    state.items.forEach(item => {
      const key = calendarDateKeyForTimestamp(item.timeline_at);
      if (key) counts.set(key,(counts.get(key)||0)+1);
    });
    const todayParts = calendarDateParts();
    const today = calendarDateKey(todayParts.year,todayParts.month,todayParts.day);
    const dayTones = new Map();
    state.items.forEach(item => {
      const key = calendarDateKeyForTimestamp(item.timeline_at);
      if (!key) return;
      const tones = dayTones.get(key) || new Set();
      tones.add(calendarStatusTone(item.status));
      dayTones.set(key, tones);
    });
    const cells = calendarMonthCells(state.year,state.month).map(cell => {
      const count = counts.get(cell.key)||0;
      const toneSet = dayTones.get(cell.key) || new Set();
      const tones = ['planned','published','failed'].filter(tone => toneSet.has(tone));
      const toneClasses = tones.map(tone => `has-${tone}`).join(' ');
      const dots = tones.map(tone => `<i class="znp-calendar-status-dot ${tone}" aria-label="${tone==='published'?'已发布':tone==='failed'?'发布失败':'待发布'}"></i>`).join('');
      const toneLabels = tones.map(tone => tone==='published'?'发布成功':tone==='failed'?'发布失败/停止':'待发布').join('、');
      return `<button type="button" class="znp-calendar-day ${cell.inMonth?'':'outside'} ${cell.key===state.selectedDate?'selected':''} ${cell.key===today?'today':''} ${toneClasses}" data-znp-cal-date="${cell.key}" aria-label="${cell.key}，${count} 项${toneLabels?`，${toneLabels}`:''}" ${cell.inMonth?'':'disabled'}><span>${cell.day}</span>${dots?`<span class="znp-calendar-status-dots">${dots}</span>`:''}${count?`<small>${count} 项</small>`:''}</button>`;
    }).join('');
    const selectedItems = state.items.filter(item => calendarDateKeyForTimestamp(item.timeline_at)===state.selectedDate)
      .sort((a,b)=>String(a.timeline_at).localeCompare(String(b.timeline_at)));
    const records = selectedItems.length ? selectedItems.map((record,index) => {
      const tone = calendarStatusTone(record.status);
      return `<button type="button" class="znp-calendar-record ${tone}" data-znp-cal-task="${esc(record.task_id)}"><time>${esc(calendarClockLabel(record.timeline_at))}</time><span><strong>发布记录 ${index+1}</strong><small>${esc(calendarStatusLabel(record.status))}</small></span><i>›</i></button>`;
    }).join('') : '<div class="znp-calendar-empty">这一天没有发布任务</div>';
    content.innerHTML = `<div class="znp-calendar-toolbar"><button type="button" class="znp-button" data-znp-cal-nav="-1" aria-label="上个月">‹</button><strong>${state.year}年${state.month}月</strong><button type="button" class="znp-button" data-znp-cal-nav="1" aria-label="下个月">›</button><button type="button" class="znp-button" data-znp-cal-today>今天</button><button type="button" class="znp-button" data-znp-cal-refresh aria-label="刷新当前排期" ${state.loading?'disabled':''}>${state.loading?'刷新中…':'刷新'}</button>${state.error?'<button type="button" class="znp-button" data-znp-cal-retry>重试</button>':''}<span>${state.loading?'正在读取…':state.error?esc(state.error):state.items.length?(state.hasMore?'超过 1000 条，仅显示最近 1000 条':`${state.items.length} 条记录`):'暂无记录'}</span></div><div class="znp-calendar-main"><section class="znp-calendar-month"><div class="znp-calendar-weekdays"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div><div class="znp-calendar-grid">${cells}</div></section><aside class="znp-calendar-day-list"><header><strong>${esc(state.selectedDate)}</strong><span>${selectedItems.length} 项</span></header><div>${records}</div></aside></div><small class="znp-calendar-footnote"><span>${state.error?'读取失败，请重试或切换月份。':'有计划时间的任务按计划日期显示；没有计划时间的任务按提交日期显示。'}</span><span class="znp-calendar-legend"><i class="planned"></i>待发布<i class="published"></i>发布成功<i class="failed"></i>失败/停止</span></small>`;
  }
  async function loadCalendarMonth(node, state, {preserveSelectedDate = false, keepExisting = false} = {}) {
    const requestId=state.requestId=(Number(state.requestId)||0)+1;
    const requestYear=state.year,requestMonth=state.month;
    const selectedDate=state.selectedDate;
    const first = calendarDateKey(state.year,state.month,1);
    const last = new Date(Date.UTC(state.year,state.month,0)).getUTCDate();
    const lastKey = calendarDateKey(state.year,state.month,last);
    const task = taskOutput(node);
    state.loading=true;state.error='';
    if(!keepExisting){state.items=[];state.hasMore=false;}
    renderCalendarContent(node);
    const query = new URLSearchParams({
      shop_name:task.shop_name,country_code:task.country_code,account_id:task.account_id,from_date:first,to_date:lastKey,
    });
    try {
      const result = await api(`/publish-calendar?${query.toString()}`);
      if(requestId!==state.requestId)return;
      state.items=Array.isArray(result.items)?result.items:[];
      state.items.forEach(summary => {
        const cached=state.detailCache?.get(String(summary.task_id));
        if(cached){cached.timeline_at=summary.timeline_at;cached.status=summary.status;}
        if(summary.task&&typeof summary.task==='object'){
          state.detailCache ||= new Map();
          state.detailCache.set(String(summary.task_id),summary);
        }
      });
      while(state.detailCache?.size>12)state.detailCache.delete(state.detailCache.keys().next().value);
      state.hasMore=result.has_more===true;
      state.selectedDate=preserveSelectedDate?selectedDate:(initialCalendarRecordDate(state.items,state.selectedDate)||state.selectedDate);
    } catch (error) {
      if(requestId!==state.requestId)return;
      state.error=error?.message||'读取发布日历失败';
    } finally {
      if(requestId!==state.requestId||state.year!==requestYear||state.month!==requestMonth)return;
      state.loading=false;
      renderCalendarContent(node);
    }
  }
  function clearCalendarPreview(state) {
    state.previewRequestId = (Number(state.previewRequestId) || 0) + 1;
    state.previewId = '';
    state.previewItem = null;
    state.previewLoading = false;
    state.previewError = '';
  }
  async function loadCalendarTask(node, state, taskId) {
    const id = String(taskId || ''), requestId = state.previewRequestId = (Number(state.previewRequestId) || 0) + 1;
    state.previewId = id;
    const legacyItem = state.items.find(item => String(item.task_id) === id && item.task && typeof item.task === 'object');
    state.previewItem = state.detailCache?.get(id) || legacyItem || null;
    if (state.previewItem) {
      if (state.detailCache?.has(id)) {
        state.detailCache.delete(id);
        state.detailCache.set(id,state.previewItem);
      }
      state.previewLoading = false;
      state.previewError = '';
      renderCalendarContent(node);
      return;
    }
    state.previewLoading = true;
    state.previewError = '';
    renderCalendarContent(node);
    const task = taskOutput(node);
    const query = new URLSearchParams({shop_name:task.shop_name,country_code:task.country_code,account_id:task.account_id});
    try {
      const result = await api(`/publish-calendar/${encodeURIComponent(id)}?${query.toString()}`);
      if (requestId !== state.previewRequestId || state.previewId !== id) return;
      const item = result.item || result;
      if (String(item.task_id || '') !== id || !item.task || typeof item.task !== 'object') throw new Error('发布日历记录内容无效');
      state.detailCache ||= new Map();
      state.detailCache.set(id,item);
      while (state.detailCache.size > 12) state.detailCache.delete(state.detailCache.keys().next().value);
      state.previewItem = item;
    } catch (error) {
      if (requestId !== state.previewRequestId || state.previewId !== id) return;
      state.previewError = error?.message || '读取任务预览失败';
    } finally {
      if (requestId !== state.previewRequestId || state.previewId !== id) return;
      state.previewLoading = false;
      renderCalendarContent(node);
    }
  }
  function openCalendar(node) {
    const task=taskOutput(node),el=nodeElement(node),modal=el?.querySelector('[data-znp-calendar-modal]');
    if(!modal)return;
    if(!task.shop_name||!task.country_code||!task.account_id){setMessage(node,'请先填写店铺、国家和营销账号，再查看发布日历。','error');return;}
    const initial=calendarInitialSelection(task);
    const state={...initial,items:[],loading:false,error:'',hasMore:false,previewId:'',previewItem:null,previewLoading:false,previewError:'',previewRequestId:0,detailCache:new Map()};
    calendarStates.set(String(node.id),state);
    const identity=modal.querySelector('[data-znp-calendar-identity]');
    if(identity)identity.textContent=`${task.shop_name} · ${task.country_code} · ${task.account_id}`;
    modal.hidden=false;
    renderCalendarContent(node);
    loadCalendarMonth(node,state);
  }
  function taskValidation(node) {
    const task=taskOutput(node),errors=[];
    if(task.caption.length>2200)errors.push('Caption exceeds 2200 characters');
    const textInput=publishTextInput(node);
    if(textInput.error)errors.push(textInput.error);
    if(!task.store_id||!task.store_name)errors.push('紫鸟环境');
    if(!task.shop_name)errors.push('Seller Center 店铺');
    if(!/^[A-Z]{2}$/.test(task.country_code))errors.push('两位国家代码');
    if(!/^user\d+$/i.test(task.account_id))errors.push('TikTok user 账号 ID');
    if(!task.video_url)errors.push('视频');
    if(!task.caption.trim())errors.push('文案');
    if(!validHashtagText(task.hashtags))errors.push('话题标签格式（例如 #a #bc）');
    if(task.product_id&&!/^\d{19}$/.test(task.product_id))errors.push('商品 ID 必须为 19 位数字，留空则跳过商品');
    if(!validScheduledAt(task.scheduled_at))errors.push('计划时间');
    if(!task.context_ready||!task.context_fingerprint)errors.push('店铺/国家信息');
    return {valid:errors.length===0,errors};
  }
  async function submitTask(node) {
    if(busy.has(node.id))return;
    const validation=taskValidation(node);
    if(!validation.valid){setMessage(node,`信息不完整：${validation.errors.join('、')}`,'error');return;}
    const downstream=allConnections().filter(link=>String(link.from)===String(node.id)).map(link=>allNodes().find(item=>String(item.id)===String(link.to))).filter(item=>item?.type==='tkZiniaoControl');
    if(downstream.length!==1){setMessage(node,downstream.length?'请只连接一个发布总控节点':'请先连接 TikTok 紫鸟发布总控节点','error');return;}
    const enqueue=ext.enqueueTkZiniaoTask;
    if(typeof enqueue!=='function'){setMessage(node,'发布总控尚未就绪，请刷新画布后重试','error');return;}
    busy.add(node.id);updateControls(node);setMessage(node,'正在核对视频历史…','loading');
    try {
      let result=await enqueue(node.id);
      if(result?.needsConfirmation===true&&result?.duplicate===true){
        if(typeof ext.confirmTkZiniaoVideoDuplicate!=='function')throw new Error('重复视频确认窗口尚未就绪，请刷新画布后重试');
        if(!await ext.confirmTkZiniaoVideoDuplicate(result.existing_count)){setMessage(node,'已取消重复视频任务提交。');return;}
        result=await enqueue(node.id,{allowDuplicate:true});
      }
      if(!result?.ok){setMessage(node,result?.error||'任务提交失败','error');return;}
      setMessage(node,result.calendarSynced===false?'任务已提交；发布日历同步暂未完成，系统会自动重试。':'任务已提交到发布总控队列。',result.calendarSynced===false?'':'success');
    } catch(error) { setMessage(node,error?.message||'任务提交失败','error'); }
    finally { busy.delete(node.id);updateControls(node); }
  }
  async function uploadLocal(node, file, kind) {
    if (!file) return;
    const isCover = kind === 'cover';
    const limit = isCover ? 5 * 1024 * 1024 : 64 * 1024 * 1024;
    if (!file.size || file.size > limit) {
      setMessage(node, isCover ? '封面图片需小于 5 MiB' : '视频文件需小于 64 MiB', 'error');
      return;
    }
    busy.add(node.id); updateControls(node);
    setMessage(node, `正在上传${isCover ? '封面' : '视频'}到本地服务…`, 'loading');
    try {
      const form = new FormData(); form.append('file', file);
      const data = await api('/media', { method: 'POST', body: form });
      const media = data.media || data;
      const url = media.url || media.video_path || media.cover_path || media.path;
      if (!url || typeof url !== 'string') throw new Error('上传接口没有返回素材路径');
      const config = configFor(node);
      const local = { url, name: media.name || file.name, kind: isCover ? 'image' : 'video' };
      if (isCover) { config.localCover = local; config.coverUrl = url; config.coverTouched = true; clearWorkflow(node, 'form'); }
      else { config.localVideo = local; config.videoUrl = url; clearWorkflow(node, 'upload'); }
      save(); renderMedia(node);
      setMessage(node, `${isCover ? '封面' : '视频'}已上传`, 'success');
    } catch (error) {
      setMessage(node, error.message || '素材上传失败', 'error');
    } finally {
      busy.delete(node.id); updateControls(node);
    }
  }
  function clearWorkflow(node, from) {
    const workflow = configFor(node).workflow || (configFor(node).workflow = {});
    const order = ['upload','account','form','product','audit'];
    const index = order.indexOf(from);
    if (index >= 0 && index <= 1) delete workflow['inspect-products'];
    for (const key of order.slice(index)) delete workflow[key];
    save(); updateControls(node);
  }
  function migrateLegacyNode(node) {
    if(node?.type!=='tkZiniaoPublish')return false;
    const legacy=node.tkZiniaoPublish&&typeof node.tkZiniaoPublish==='object'?node.tkZiniaoPublish:{};
    const context=legacy.context&&typeof legacy.context==='object'?legacy.context:{};
    const migrated={...legacy,
      manualShopName:String(context.name||'').trim(),
      manualCountryCode:String(context.country||'').trim().toUpperCase(),
      manualAccountId:String(legacy.accountKey||'').trim(),
      legacyContextFingerprint:String(context.fingerprint||''),
    };
    delete migrated.context;
    delete migrated.accountKey;
    node.type=TYPE;
    node.tkZiniaoManualPublish=migrated;
    delete node.tkZiniaoPublish;
    node.title='TikTok 紫鸟手工任务';
    save();
    return true;
  }
  function renderZiniaoNode(el, node) {
    if (!el) return el;
    const config = configFor(node);
    el.classList.add('tk-ziniao-manual-publish-node');
    if (!node.w || Number(node.w) < 660) { node.w = 700; el.style.width = '700px'; }
    if (!node.h || Number(node.h) < 540) { node.h = 560; el.style.height = '560px'; }
    node.title='TikTok 紫鸟手工任务';
    el.querySelector('.node-title').textContent = node.title;
    const body = el.querySelector('.node-body');
    body.innerHTML = `<div class="znp-layout">
      <section class="znp-media">
        <div class="znp-preview-frame">
          <video class="znp-video-preview" data-znp-video-preview controls muted playsinline preload="metadata" hidden></video>
          <div class="znp-preview-placeholder" data-znp-video-placeholder><span class="znp-play-mark"><i data-lucide="play"></i></span><span>视频预览</span><small>连接视频节点，或选择本地视频</small></div>
        </div>
        <div class="znp-video-picker-wrap">
          <button type="button" class="setting-input znp-video-picker" data-znp-video-picker aria-expanded="false"><span data-znp-video-label>选择视频素材</span><i data-lucide="chevron-down"></i></button>
          <div class="znp-video-dropdown" data-znp-video-dropdown hidden><div class="znp-video-list" data-znp-video-list></div></div>
        </div>
        <div class="znp-media-actions">
          <button type="button" class="znp-button" data-znp-video-choose><i data-lucide="upload"></i>选择本地视频</button>
          <button type="button" class="znp-button" data-znp-calendar-open>发布日历</button>
          <input data-znp-video-file type="file" accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.m4v,.webm,.mkv" hidden>
        </div>
        <div class="znp-hint" data-znp-asset-state>连接视频节点和可选的图片封面节点</div>
      </section>
      <section class="znp-settings">
        <div class="znp-field znp-store-row"><span class="setting-title">紫鸟浏览器环境</span><span class="znp-account-row"><select class="setting-input" data-znp-store><option value="">选择紫鸟环境</option></select><button type="button" class="znp-button" data-znp-load-stores>加载环境</button><button type="button" class="znp-button znp-seller-mode-button" data-znp-seller-mode data-mode="${sellerMode(config)}" aria-pressed="${sellerMode(config)==='self_operated'}">店铺类型：${sellerModeLabel(config)}</button></span></div>
        <div class="znp-inline-row znp-context-row">
          <label class="znp-field"><span class="setting-title">Seller Center 店铺</span><input class="setting-input" data-znp-manual-shop type="text" maxlength="150" value="${esc(config.manualShopName || '')}" placeholder="填写准确店铺名称"></label>
          <label class="znp-field"><span class="setting-title">国家代码</span><input class="setting-input" data-znp-manual-country type="text" maxlength="2" value="${esc(config.manualCountryCode || '')}" placeholder="例如 MX、GB" autocapitalize="characters"></label>
        </div>
        <div class="znp-inline-row znp-account-product-row">
          <label class="znp-field"><span class="setting-title">目标 TikTok 营销账号</span><input class="setting-input" data-znp-manual-account type="text" maxlength="32" value="${esc(config.manualAccountId || '')}" placeholder="例如 user1234567890"></label>
          <label class="znp-field"><span class="setting-title">挂载商品 ID（可选）</span><input class="setting-input" data-znp-product-id data-znp-setting type="text" inputmode="numeric" maxlength="19" value="${esc(config.productId || '')}" placeholder="完整 19 位商品 ID；留空跳过商品"></label>
        </div>
        <div class="znp-session-state" data-znp-session-state data-state="connected" aria-live="polite">目标由总控根据店铺、国家和账号信息切换。</div>
        <div class="znp-cover-field znp-field">
          <span class="setting-title">封面图片</span>
          <div class="znp-cover-layout">
            <div class="znp-cover-preview-wrap">
              <img class="znp-cover-preview" data-znp-cover-preview hidden alt="封面预览">
              <div class="znp-cover-placeholder" data-znp-cover-placeholder>未选择封面</div>
            </div>
            <div class="znp-cover-controls">
              <select class="setting-input" data-znp-cover data-znp-setting></select>
              <button type="button" class="znp-button" data-znp-cover-choose data-znp-setting><i data-lucide="image-plus"></i>选择本地封面</button>
              <input data-znp-cover-file type="file" accept="image/jpeg,image/png,image/webp" hidden>
            </div>
          </div>
        </div>
        <label class="znp-field"><span class="setting-title">视频文案</span><textarea class="setting-input" data-znp-caption data-znp-setting rows="3" maxlength="2200" placeholder="输入视频文案">${esc(config.caption || '')}</textarea></label>
        <label class="znp-field"><span class="setting-title">话题标签（格式：#a #bc，标签内不能有空格）</span><input class="setting-input" data-znp-hashtags data-znp-setting type="text" value="${esc(config.hashtags || '')}" placeholder="#baseballcap #outdoor"></label>
        <label class="znp-field"><span class="setting-title">计划启动时间（可选，北京时间）</span><input class="setting-input" data-znp-scheduled-at data-znp-setting type="datetime-local" value="${esc(scheduledInputValue(config.scheduledAt))}"><small class="znp-hint">留空立即执行；选择未来时间则到点执行，超期任务立即执行。</small></label>
        <div class="znp-setting-row">
          <button type="button" class="setting-check ${config.isAigc ? 'active' : ''}" data-znp-ai data-znp-setting aria-pressed="${config.isAigc}"><span class="check-dot"></span>包含 AI 生成内容</button>
          <button type="button" class="setting-check ${config.brandContent ? 'active' : ''}" data-znp-brand data-znp-setting aria-pressed="${config.brandContent}"><span class="check-dot"></span>商业推广内容</button>
        </div>
        <div class="znp-result"><strong>发布任务</strong><span>提交后由总控按计划时间排队执行上传、账号、内容、封面、商品和只读核验。</span><span>计划时间只控制画布启动任务，不调整紫鸟发布流程。</span><span data-znp-message data-state=""></span></div>
        <div class="znp-footer"><button type="button" class="znp-button primary" data-znp-submit-task disabled>提交到总控</button></div>
      </section>
     </div><div class="znp-calendar-modal" data-znp-calendar-modal hidden role="dialog" aria-modal="true" aria-label="发布日历"><div class="znp-calendar-backdrop" data-znp-calendar-close></div><section class="znp-calendar-dialog"><header><div class="znp-calendar-header-main"><button type="button" class="znp-button znp-calendar-back-button" data-znp-cal-back aria-label="返回发布日历" hidden>← 日历</button><div><strong data-znp-calendar-title>发布日历</strong><small data-znp-calendar-identity></small></div></div><button type="button" class="znp-button" data-znp-calendar-close aria-label="关闭发布日历">×</button></header><div class="znp-calendar-content" data-znp-calendar-content></div></section></div>`;
    const calendarModal=body.querySelector('[data-znp-calendar-modal]');
    calendarModal.addEventListener('click',event=>{
      if(event.target.closest('[data-znp-calendar-close]')||event.target.classList.contains('znp-calendar-backdrop')){calendarModal.querySelector('video')?.pause();const state=calendarStates.get(String(node.id));if(state)clearCalendarPreview(state);calendarModal.hidden=true;return;}
      const state=calendarStates.get(String(node.id));if(!state)return;
      if(event.target.closest('[data-znp-cal-back]')){calendarModal.querySelector('video')?.pause();clearCalendarPreview(state);renderCalendarContent(node);return;}
      const recordButton=event.target.closest('[data-znp-cal-task]');
      if(recordButton){loadCalendarTask(node,state,recordButton.dataset.znpCalTask);return;}
      if(event.target.closest('[data-znp-cal-preview-retry]')&&state.previewId){loadCalendarTask(node,state,state.previewId);return;}
      const dateButton=event.target.closest('[data-znp-cal-date]');
      if(dateButton){state.selectedDate=dateButton.dataset.znpCalDate;clearCalendarPreview(state);renderCalendarContent(node);return;}
      if(event.target.closest('[data-znp-cal-today]')){const today=calendarDateParts();state.year=today.year;state.month=today.month;state.selectedDate=calendarDateKey(today.year,today.month,today.day);clearCalendarPreview(state);loadCalendarMonth(node,state);return;}
      if(event.target.closest('[data-znp-cal-refresh]')){loadCalendarMonth(node,state,{preserveSelectedDate:true,keepExisting:true});return;}
      if(event.target.closest('[data-znp-cal-retry]')){loadCalendarMonth(node,state,{preserveSelectedDate:true,keepExisting:true});return;}
      const nav=event.target.closest('[data-znp-cal-nav]');
      if(nav){const date=new Date(Date.UTC(state.year,state.month-1+Number(nav.dataset.znpCalNav),1));state.year=date.getUTCFullYear();state.month=date.getUTCMonth()+1;state.selectedDate=calendarDateKey(state.year,state.month,1);clearCalendarPreview(state);loadCalendarMonth(node,state);}
    });
    body.querySelector('[data-znp-calendar-open]').addEventListener('click',()=>openCalendar(node));
    const change = () => { save(); updateControls(node); };
    body.querySelector('[data-znp-load-stores]').addEventListener('click', () => loadStores(node));
    body.querySelector('[data-znp-seller-mode]').addEventListener('click', event => {
      if(busy.has(node.id))return;
      config.sellerMode=sellerMode(config)==='self_operated'?'managed':'self_operated';
      clearWorkflow(node,'upload');
      renderSellerMode(node);save();updateControls(node);
      setMessage(node,`已切换为${sellerModeLabel(config)}店铺模式；新提交的总控任务将按此类型运行。`,'success');
    });
    body.querySelector('[data-znp-store]').addEventListener('change', event => { config.legacyContextFingerprint=''; config.storeId=event.target.value; config.storeName=(config.stores||[]).find(item=>item.store_id===config.storeId)?.name||''; clearWorkflow(node,'upload'); setMessage(node,'已选择紫鸟环境。','success'); });
    body.querySelector('[data-znp-manual-shop]').addEventListener('input', event => { config.legacyContextFingerprint=''; config.manualShopName=event.target.value.trim(); clearWorkflow(node,'upload'); });
    body.querySelector('[data-znp-manual-country]').addEventListener('input', event => { config.legacyContextFingerprint=''; config.manualCountryCode=event.target.value.trim().toUpperCase().replace(/[^A-Z]/g,'').slice(0,2); event.target.value=config.manualCountryCode; clearWorkflow(node,'upload'); });
    body.querySelector('[data-znp-manual-account]').addEventListener('input', event => { config.manualAccountId=event.target.value.trim(); clearWorkflow(node,'account'); });
    const textSourceState=document.createElement('small');
    textSourceState.className='znp-hint';
    textSourceState.dataset.znpTextSourceState='';
    body.querySelector('[data-znp-hashtags]').closest('label')?.after(textSourceState);
    body.querySelector('[data-znp-caption]').addEventListener('input', event => { config.caption = event.target.value; clearWorkflow(node, 'form'); });
    body.querySelector('[data-znp-hashtags]').addEventListener('input', event => {
      config.hashtags = event.target.value; clearWorkflow(node, 'form');
      if(event.target.value.trim()&&!validHashtagText(event.target.value))setMessage(node,'话题标签格式无效：例如 #a #bc，标签内部不能有空格','error');
      else if(nodeElement(node)?.querySelector('[data-znp-message]')?.textContent?.startsWith('话题标签格式'))setMessage(node,'');
      updateControls(node);
    });
    body.querySelector('[data-znp-product-id]').addEventListener('input', event => { config.productId = event.target.value; clearWorkflow(node, 'product'); });
    body.querySelector('[data-znp-cover]').addEventListener('change', event => { config.coverUrl = event.target.value; config.coverTouched = true; clearWorkflow(node, 'form'); renderMedia(node); });
    body.querySelector('[data-znp-scheduled-at]').addEventListener('change', event => { config.scheduledAt = scheduledAtFromInput(event.target.value); event.target.value = scheduledInputValue(config.scheduledAt); save(); updateControls(node); });
    body.querySelector('[data-znp-ai]').addEventListener('click', () => { config.isAigc = !config.isAigc; clearWorkflow(node, 'form'); refreshChecks(node); });
    body.querySelector('[data-znp-brand]').addEventListener('click', () => { config.brandContent = !config.brandContent; clearWorkflow(node, 'form'); refreshChecks(node); });
    body.querySelector('[data-znp-submit-task]').addEventListener('click', () => submitTask(node));
    body.querySelector('[data-znp-video-choose]').addEventListener('click', () => body.querySelector('[data-znp-video-file]').click());
    body.querySelector('[data-znp-video-file]').addEventListener('change', event => uploadLocal(node, event.target.files?.[0], 'video'));
    body.querySelector('[data-znp-cover-choose]').addEventListener('click', () => body.querySelector('[data-znp-cover-file]').click());
    body.querySelector('[data-znp-cover-file]').addEventListener('change', event => uploadLocal(node, event.target.files?.[0], 'cover'));
    const picker = body.querySelector('[data-znp-video-picker]'), dropdown = body.querySelector('[data-znp-video-dropdown]');
    picker.addEventListener('click', () => {
      dropdown.hidden = !dropdown.hidden;
      el.classList.toggle('znp-dropdown-open', !dropdown.hidden);
      picker.setAttribute('aria-expanded', String(!dropdown.hidden));
      if (dropdown.hidden) previewVideo(node, config.videoUrl, false);
    });
    body.addEventListener('pointerdown', event => {
      if (!event.target.closest('.znp-video-picker-wrap')) {
        dropdown.hidden = true; el.classList.remove('znp-dropdown-open');
        picker.setAttribute('aria-expanded', 'false'); previewVideo(node, config.videoUrl, false);
      }
    });
    picker.addEventListener('keydown', event => {
      if (event.key === 'Escape') { dropdown.hidden = true; el.classList.remove('znp-dropdown-open'); previewVideo(node, config.videoUrl, false); }
      if (event.key === 'ArrowDown') { dropdown.hidden = false; el.classList.add('znp-dropdown-open'); dropdown.querySelector('[data-znp-video-item]')?.focus(); }
    });
    body.addEventListener('mousedown', event => event.stopPropagation());
    body.addEventListener('click', event => event.stopPropagation());
    body.addEventListener('keydown', event => event.stopPropagation());
    body.addEventListener('wheel', event => event.stopPropagation(), { passive: true });
    setPort(el, node);
    queueMicrotask(() => {
      if (!el.isConnected) return;
      renderStores(node); renderContext(node); renderMedia(node); renderAccounts(node); renderSellerMode(node); updateControls(node);
      if (config.session?.state === 'connected' && Date.now() - Number(config.session.checkedAt || 0) < 60000) {
        setStatus(node, '紫鸟会话已连接，请检查后选择账号', 'connected');
      }
      callFn('refreshIcons');
    });
    return el;
  }
  function refreshChecks(node) {
    const el = nodeElement(node), config = configFor(node);
    const ai = el?.querySelector('[data-znp-ai]'), brand = el?.querySelector('[data-znp-brand]');
    ai?.classList.toggle('active', !!config.isAigc);
    brand?.classList.toggle('active', !!config.brandContent);
    ai?.setAttribute('aria-pressed', String(!!config.isAigc));
    brand?.setAttribute('aria-pressed', String(!!config.brandContent));
  }
  function addNode(point) {
    const p = point || callFn('defaultPoint', [160, -250]) || { x: 0, y: 0 };
    return callFn('addNode', [{
      id: `tkzmanual_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      type: TYPE, x: Number(p.x) || 0, y: Number(p.y) || 0,
      w: 700, h: 560, title: 'TikTok 紫鸟手工任务', tkZiniaoManualPublish: {},
    }]);
  }
  function installPatch(name, wrapper) {
    if (patched.has(name) || !getFn(name)) return;
    const original = getFn(name);
    patched.add(name);
    replaceFn(name, wrapper(original));
  }
  function installPatches() {
    installPatch('openCreateMenu', original => function () {
      const result = original.apply(this, arguments);
      const menu = document.getElementById('createMenu');
      if (menu?.classList.contains('open')) {
        const rect = menu.getBoundingClientRect();
        const margin = 8;
        menu.style.left = `${Math.max(margin, Math.min(rect.left, window.innerWidth - rect.width - margin))}px`;
        menu.style.top = `${Math.max(margin, Math.min(rect.top, window.innerHeight - rect.height - margin))}px`;
      }
      return result;
    });
    installPatch('menuAdd', original => function (type) {
      if (type === TYPE) { callFn('closeCreateMenu'); return addNode(globalValue('menuPoint')); }
      return original.apply(this, arguments);
    });
    installPatch('createNodeByType', original => function (type, point) {
      return type === TYPE ? addNode(point) : original.apply(this, arguments);
    });
    installPatch('defaultNodeSize', original => function (type) {
      return type === TYPE ? { w: 700, h: 560 } : original.apply(this, arguments);
    });
    installPatch('canConnect', original => function (fromId, toId) {
      const from = allNodes().find(node => String(node.id) === String(fromId));
      const to = allNodes().find(node => String(node.id) === String(toId));
      if (to?.type === TYPE && from && sourceTypes.has(from.type) && String(fromId) !== String(toId)) return true;
      if (to?.type === 'tkZiniaoControl' && from?.type === TYPE && String(fromId) !== String(toId)) return true;
      return original.apply(this, arguments);
    });
    installPatch('linkCreateOptions', original => function (state) {
      const options = [...(original.apply(this, arguments) || [])];
      const source = allNodes().find(node => String(node.id) === String(state?.originId));
      if (state?.originKind === 'out' && sourceTypes.has(source?.type) && !options.some(option => option.type === TYPE)) {
        options.push({ type: TYPE, label: 'TikTok 紫鸟手工任务', icon: 'send' });
      }
      if (state?.originKind === 'out' && source?.type === TYPE && !options.some(option => option.type === 'tkZiniaoControl')) {
        options.push({ type: 'tkZiniaoControl', label: 'TikTok 紫鸟发布总控', icon: 'list-ordered' });
      }
      return options;
    });
    installPatch('renderNode', original => function (node) {
      migrateLegacyNode(node);
      const el = original.apply(this, arguments);
      if (node?.type === TYPE) {
        const rendered = renderZiniaoNode(el, node);
        syncTextSourceSignature(node);
        return rendered;
      }
      if (TEXT_SOURCE_TYPES.has(node?.type)) {
        const sourceIds = new Set([String(node.id)]);
        for (const group of allNodes().filter(item => item?.type === 'promptGroup' && Array.isArray(item.items))) {
          if (group.items.some(id => String(id) === String(node.id))) sourceIds.add(String(group.id));
        }
        const targetIds = new Set(allConnections().filter(connection => sourceIds.has(String(connection.from))).map(connection => String(connection.to)));
        for (const target of allNodes()) if (target?.type === TYPE && targetIds.has(String(target.id))) callFn('renderNode', [target]);
      }
      return el;
    });
    installPatch('refreshNodes', original => function (ids = []) {
      const result = original.apply(this, arguments);
      const refreshedIds = new Set((ids || []).map(String));
      const refreshedGroups = new Set(allNodes().filter(item => item?.type === 'promptGroup' &&
        (item.items || []).some(id => refreshedIds.has(String(id)))).map(item => String(item.id)));
      for (const target of allNodes()) {
        if (target?.type !== TYPE) continue;
        const affected = allConnections().some(link => String(link.to) === String(target.id) &&
          (refreshedIds.has(String(link.from)) || refreshedGroups.has(String(link.from))));
        if (!affected) continue;
        renderMedia(target);
        syncTextSourceSignature(target);
        updateControls(target);
      }
      return result;
    });
    for(const node of allNodes())if(node?.type==='tkZiniaoPublish')callFn('renderNode',[node]);
  }
  function mountMenuButton() {
    const menu = document.getElementById('createMenu');
    if (!menu || menu.querySelector('[data-zmp-create]')) return;
    const button = document.createElement('button');
    button.className = 'menu-btn'; button.type = 'button'; button.dataset.zmpCreate = '1';
    button.innerHTML = '<i data-lucide="send" class="w-4 h-4"></i><span>TikTok 紫鸟手工任务</span>';
    button.onclick = event => {
      event.preventDefault(); event.stopPropagation();
      installPatches(); callFn('closeCreateMenu'); addNode(globalValue('menuPoint'));
    };
    menu.prepend(button); ext.scheduleIconRefresh?.(menu);
  }
  ext.testHooks = { parseHashtags, parsePublishText, textFromSource, taskOutput, taskValidation, connectedTextSources, collectMedia, mediaInputSignature, textSourceSignature };
  ext.addTkZiniaoManualPublishNode = addNode;
  ext.getTkZiniaoManualPublishTask = id => {
    const node = allNodes().find(item => item.type === TYPE && String(item.id) === String(id));
    return node ? taskOutput(node) : null;
  };
  ext.mountTkZiniaoManualPublishNode = () => { installPatches(); mountMenuButton(); };
  ext.mountTkZiniaoManualPublishNode();
  let attempts = 0;
  const retry = setInterval(() => {
    ext.mountTkZiniaoManualPublishNode();
    if (++attempts >= 30 || (patched.size >= 5 && document.querySelector('[data-zmp-create]'))) clearInterval(retry);
  }, 400);
}());
