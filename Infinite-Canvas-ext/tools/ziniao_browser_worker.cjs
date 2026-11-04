// Ziniao Seller Center adapter. Debug mode stops before final submit; normal
// mode submits only after a fresh read-only audit passes.
'use strict';

const { execFileSync } = require('node:child_process');

const SELLER_HOSTS = new Set([
  'seller.tiktokshopglobalselling.com',
  'seller.us.tiktokshopglobalselling.com',
  'seller.eu.tiktokshopglobalselling.com',
]);
const SELLER_UPLOAD_HOSTS = new Set([...SELLER_HOSTS, 'api16-normal-no1a.tiktokshopglobalselling.com']);
const nativeContext = require('./ziniao_context.cjs');
const emit = value => process.stdout.write(`${JSON.stringify(value)}\n`);
function normalizeSellerMode(value) { return value === 'self_operated' ? 'self_operated' : 'managed'; }
class UserError extends Error {}
// On Windows, WMI process lookup plus the local listener enumeration can take
// several seconds even when the Ziniao browser is healthy.  A short
// limit turns a slow probe into a false "no CDP" result and can make the
// controller try to reopen an already-running store.  Keep this bounded, but
// long enough to cover the observed Windows path.
const DEBUG_PORT_DISCOVERY_TIMEOUT_MS = 60000;

function parseDebugPorts(output) {
  let rows;
  try { rows = JSON.parse(String(output || '[]')); } catch { rows = []; }
  if (!Array.isArray(rows)) rows = rows && typeof rows === 'object' ? [rows] : [];
  return [...new Set(rows.map(row => Number(row && row.port)).filter(port => Number.isInteger(port) && port > 0 && port < 65536))];
}

function discoverDebugPorts({ platform = process.platform, exec = execFileSync, storeId = '' } = {}) {
  if (platform !== 'win32') throw new UserError('紫鸟浏览器端口发现目前仅支持 Windows');
  const script = [
    "$ErrorActionPreference='Stop'",
    "$ports = @(Get-CimInstance Win32_Process -Filter \"Name='ziniaobrowser.exe'\" | ForEach-Object {",
    "  $process = $_",
    `  if ($process.CommandLine -notmatch '--type=' -and $process.CommandLine -match 'userdata[\\\\/]chrome_(${storeId ? String(storeId).replace(/[^0-9]/g, '') : '\\d+'})') {`,
    "    Get-NetTCPConnection -State Listen -OwningProcess $process.ProcessId -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ port=[int]$_.LocalPort } }",
    '  }',
    '})',
    'ConvertTo-Json -InputObject @($ports | Select-Object -ExpandProperty port -Unique | ForEach-Object { [pscustomobject]@{ port=[int]$_ } }) -Compress',
  ].join('; ');
  let output;
  try {
    output = exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout: DEBUG_PORT_DISCOVERY_TIMEOUT_MS, maxBuffer: 1024 * 1024,
    });
  } catch (error) {
    if (error?.code === 'ETIMEDOUT' || /timed out|timeout/i.test(String(error?.message || ''))) {
      throw new UserError('Ziniao CDP port probe timed out; connection state is unconfirmed');
    }
    throw new UserError('Ziniao CDP port discovery failed; connection state is unconfirmed');
  }
  return parseDebugPorts(output);
}

function localEndpoint(value) {
  let endpoint;
  try { endpoint = new URL(value); } catch { throw new UserError('CDP 地址无效'); }
  if (!['http:', 'https:'].includes(endpoint.protocol) || !['127.0.0.1', 'localhost', '::1'].includes(endpoint.hostname)) {
    throw new UserError('CDP 地址必须指向本机');
  }
  return endpoint.origin;
}

function isSellerCenterUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && SELLER_HOSTS.has(url.hostname);
  } catch { return false; }
}

function isLoginPath(value) {
  try { return /(?:^|\/)(?:login|signin|auth)(?:\/|$)/i.test(new URL(value).pathname); } catch { return false; }
}

async function getTargets(fetchImpl = fetch, endpointOverride, discoverPorts = discoverDebugPorts, storeId = '') {
  let endpoints = [];
  if (endpointOverride) {
    endpoints = [localEndpoint(endpointOverride)];
  } else {
    const ports = discoverPorts({ storeId });
    if (!ports.length) throw new UserError('未发现带 CDP 端口的紫鸟浏览器进程');
    endpoints = ports.map(port => `http://127.0.0.1:${port}`);
  }
  const candidates = [];
  const seen = new Set();
  for (const endpoint of endpoints) {
    let targets;
    try {
      const response = await fetchImpl(`${endpoint}/json/list`, { signal: AbortSignal.timeout(10000) });
      if (!response.ok) continue;
      targets = await response.json();
    } catch { continue; }
    if (!Array.isArray(targets)) continue;
    const pages = targets.filter(target => target && target.type === 'page' && isSellerCenterUrl(target.url) && target.webSocketDebuggerUrl);
    for (const page of pages) {
      const key = `${endpoint}:${page.id || page.webSocketDebuggerUrl}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ endpoint, page });
    }
  }
  const active = candidates.filter(({ page }) => !isLoginPath(page.url));
  if (active.length > 1) throw new UserError('紫鸟浏览器打开了多个 Seller Center 页面，已停止以避免操作错误账号');
  if (active.length === 1) return { endpoint:active[0].endpoint, pages:[active[0].page] };
  if (candidates.length > 1) throw new UserError('紫鸟浏览器打开了多个 Seller Center 登录页，请只保留一个');
  if (candidates.length === 1) return { endpoint:candidates[0].endpoint, pages:[candidates[0].page] };
  throw new UserError('紫鸟浏览器中没有打开受支持的 TikTok Seller Center 页面');
}

function createCdpClient(socket) {
  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();
  const onMessage = event => {
    let message;
    try { message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)); } catch { return; }
    const item = pending.get(message.id);
    if (!item) {
      for (const listener of listeners.get(message.method) || []) listener(message.params || {});
      return;
    }
    pending.delete(message.id);
    clearTimeout(item.timer);
    if (message.error) item.reject(new Error(message.error.message || 'CDP command failed'));
    else item.resolve(message.result || {});
  };
  socket.addEventListener('message', onMessage);
  const call = (method, params = {}, timeout = 90000) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, timeout);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  return {
    call,
    on(method, listener) {
      if (!listeners.has(method)) listeners.set(method, new Set());
      listeners.get(method).add(listener);
      return () => listeners.get(method)?.delete(listener);
    },
    close() {
      socket.removeEventListener('message', onMessage);
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('CDP closed')); }
      pending.clear();
      listeners.clear();
      try { socket.close(); } catch {}
    },
  };
}

async function connect(target) {
  const Socket = globalThis.WebSocket || require('ws');
  const socket = new Socket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('连接 Seller Center CDP 超时')), 60000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连接 Seller Center CDP 失败')); }, { once: true });
  });
  return createCdpClient(socket);
}

async function evaluate(client, expression, timeout = 60000) {
  let response;
  try {
    response = await client.call('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true, userGesture: true,
    }, timeout);
  } catch (error) {
    if (/CDP timeout: Runtime\.evaluate/.test(String(error?.message || ''))) {
      throw new UserError('Seller Center 页面暂未响应，请刷新页面后重新读取店铺和国家');
    }
    throw error;
  }
  if (response.exceptionDetails) throw new UserError('Seller Center 页面脚本执行失败，请刷新页面后重试');
  return response.result && response.result.value;
}

const statusExpression = `(() => {
  const url = location.href;
  const loginForm = !!document.querySelector('input[type="password"],form[action*="login" i] input');
  const login = /(?:^|\\/)(?:login|signin|auth)(?:\\/|$)/i.test(location.pathname) || loginForm;
  const pageReady = !!document.body && (document.readyState === 'complete' || document.readyState === 'interactive');
  const title = document.title || '';
  return { url, title, login_required: login || !pageReady, logged_in: !login && pageReady, state: login || !pageReady ? 'login_required' : 'connected', store_context: null, page_ready: pageReady };
})()`;

const marketingAccountsExpression = `(() => {
  return [...document.querySelectorAll('[role="option"]')].map(option => ({ text:option.innerText || option.textContent || '', current:option.getAttribute('aria-selected') === 'true' }));
})()`;

function parseMarketingAccountOptions(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map(row => {
    const lines = String(row?.text || '').split(/\n+/).map(value=>value.replace(/\s+/g,' ').trim()).filter(Boolean);
    const id = lines.find(line => /^user\d+$/i.test(line));
    if (!id) return null;
    const accountType = lines.find(line => line === '\u8425\u9500\u8d26\u53f7' || line === '\u5b98\u65b9\u8d26\u53f7') || '';
    const storeName = lines.find(line => line !== id && line !== accountType) || '';
    return { id, unique_id:id, username:id, name:id, account_type:accountType, store_name:storeName, source:'seller_center_marketing_account_selector', current:row.current === true };
  }).filter(Boolean);
}

function parseMarketingAccountApiResponse(body, currentId = '') {
  const sellers = body?.data?.sellers;
  if (Number(body?.code) !== 0 || !Array.isArray(sellers)) return [];
  const accounts = [];
  for (const seller of sellers) {
    for (const creator of Array.isArray(seller?.binded_creators) ? seller.binded_creators : []) {
      const id = String(creator?.id || '').trim();
      if (!id) continue;
      const role = String(creator?.role || '');
      accounts.push({
        id, unique_id:id, username:id,
        name:String(creator?.nick_name || creator?.name || id),
        account_type:/marketing|\u8425\u9500/i.test(role) ? '\u8425\u9500\u8d26\u53f7' : role,
        store_name:String(seller?.name || seller?.nick_name || ''),
        post_eligibility:creator?.post_eligibility ?? null,
        source:'seller_center_marketing_account_api', current:id===String(currentId),
      });
    }
  }
  return accounts;
}

const marketingAccountsApiExpression = `(async () => {
  const endpoint='/api/v1/seller/video_center/ai/local_sellers/list';
  const resource=performance.getEntriesByType('resource').map(entry=>entry.name).reverse().find(value=>{
    try { const url=new URL(value,location.href); return url.origin===location.origin && url.pathname===endpoint; }
    catch { return false; }
  });
  if(!resource) return {ok:false,reason:'request_not_observed'};
  try {
    const response=await fetch(resource,{method:'GET',credentials:'include'});
    if(!response.ok) return {ok:false,reason:'http_error',status:response.status};
    const body=await response.json();
    if(Number(body?.code)!==0 || !Array.isArray(body?.data?.sellers)) return {ok:false,reason:'business_error'};
    return {ok:true,body};
  } catch { return {ok:false,reason:'request_failed'}; }
})()`;

const allRegionAccountsExpression = `(async () => {
  const endpoint='/api/v1/pop/content/seller_auto_video_plan/get_all_region';
  const resource=performance.getEntriesByType('resource').map(entry=>entry.name).reverse().find(value=>{
    // Seller Center sends this authenticated request through its API gateway
    // host (for example api16-normal-sg.tiktokshopglobalselling.com), while
    // the page itself is on seller.tiktokshopglobalselling.com.
    try {
      const url=new URL(value,location.href);
      return /(?:^|\\.)tiktokshopglobalselling\\.com$/i.test(url.hostname) && url.pathname===endpoint;
    }
    catch { return false; }
  });
  if(!resource) return {ok:false,reason:'request_not_observed',page_path:location.pathname};
  try {
    const response=await fetch(resource,{method:'GET',credentials:'include'});
    if(!response.ok) return {ok:false,reason:'http_error',status:response.status,page_path:location.pathname};
    const body=await response.json();
    if(Number(body?.code)!==0 || !Array.isArray(body?.detail)) return {ok:false,reason:'business_error',code:body?.code,page_path:location.pathname};
    const regions=body.detail.map(row=>{
      const accounts=Array.isArray(row?.account_list)?row.account_list.map(account=>({
        id:String(account?.author_id||'').trim(), key:String(account?.author_id||'').trim(),
        label:String(account?.author_name||account?.author_id||'').trim(),
        name:String(account?.author_name||account?.author_id||'').trim(),
        selected:account?.is_selected===true || account?.is_selected===1,
        post_eligibility:account?.post_eligibility ?? null,
        shop_creator_role:account?.shop_creator_role ?? null,
        shop_creator_status:account?.shop_creator_status ?? null,
        source:'seller_auto_video_plan_all_region',
      })).filter(account=>account.id):[];
      return {region:String(row?.region||'').trim().toUpperCase(),seller_id:String(row?.seller_id||'').trim(),enable_auto_video:row?.enable_auto_video===true||row?.enable_auto_video===1,accounts};
    }).filter(row=>/^[A-Z]{2}$/.test(row.region));
    return {ok:true,complete:true,source:'seller_auto_video_plan_all_region',regions,page_path:location.pathname};
  } catch { return {ok:false,reason:'request_failed',page_path:location.pathname}; }
})()`;

const boundMarketingAccountsExpression = `(() => {
  const params=new URLSearchParams(location.search);
  const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'};
  const text=el=>(el?.innerText||el?.textContent||'').replace(/\\s+/g,' ').trim();
  if(location.pathname!=='/profile/bind-account')return {ok:false,reason:'not_marketing_account_page'};
  // The page can be opened directly without tab=channel_account.  Use the
  // visible table as the readiness signal instead of requiring a URL query.
  const rows=[...document.querySelectorAll('tr,[role="row"]')].filter(visible).map(row=>{
    const cells=[...row.querySelectorAll('td,[role="cell"]')].map(text);
    const rowText=text(row);
    const id=cells.find(value=>/^user\\d+$/i.test(value))||(rowText.match(/\\buser\\d+\\b/i)||[])[0]||'';
    if(!id)return null;
    const status=cells.find(value=>/^(?:已绑定|已解绑|绑定中|解绑中|bound|unbound|pending)$/i.test(value))||'';
    const accountType=cells.find(value=>/^(?:机构号|个人号|business|individual)$/i.test(value))||'';
    const ignored=new Set([id,status,accountType,'获取登录码','解绑','绑定']);
    const storeName=cells.find(value=>value&&!ignored.has(value))||'';
    return {id,store_name:storeName,status,account_type:accountType,row_text:rowText};
  }).filter(Boolean);
  const profile=document.querySelector('[data-uid="unified-nav-bar:profile"]');
  const pageShop=text(profile?.querySelector('[class*="ub-subtext-"]'));
  const region=(params.get('shop_region')||'').trim().toUpperCase();
  return {ok:true,tab_present:params.get('tab')==='channel_account',page_region:/^[A-Z]{2}$/.test(region)?region:'',page_shop,accounts:rows};
})()`;

function parseBoundMarketingAccounts(result, expectedShop = '', expectedRegion = '') {
  if (result?.ok !== true || !Array.isArray(result.accounts)) return [];
  // A direct visit to /profile/bind-account often has no shop_region query.
  // The worker has already read the active shop/country from the same page;
  // only reject an explicitly reported, different region.
  if (result.page_region && expectedRegion && String(result.page_region).toUpperCase() !== String(expectedRegion).toUpperCase()) return [];
  return result.accounts.filter(account=>/^user\\d+$/i.test(String(account?.id||''))
      && (!account.status || /^(?:已绑定|bound)$/i.test(String(account.status))) )
    .map(account=>({
      id:String(account.id),unique_id:String(account.id),username:String(account.id),name:String(account.id),
      account_type:account.account_type||'营销账号',store_name:String(account.store_name||''),source:'seller_center_bound_accounts_dom',current:false,
    }));
}

async function readMarketingAccounts(client) {
  try {
    const result=await evaluate(client,marketingAccountsApiExpression,15000);
    if(result?.ok) {
      const currentId=await evaluate(client,currentMarketingAccountExpression);
      const accounts=parseMarketingAccountApiResponse(result.body,currentId);
      if(accounts.length) return {accounts,source:'seller_center_marketing_account_api'};
    }
  } catch (_) {}
  return {accounts:await openMarketingAccounts(client),source:'seller_center_marketing_account_selector'};
}

function classifyUploadState(state = {}) {
  if (state.failed) return 'failed';
  if (state.drawer_open === false) return 'not_open';
  return state.has_filename && state.preview_present && state.preview_ready && !state.busy ? 'complete' : 'uploading';
}

function canResumeExistingUpload(state = {}, expectedName = '') {
  return !state.failed && !!expectedName && Array.isArray(state.video_names) && state.video_names.includes(expectedName)
    && !!state.preview_present && !!state.preview_ready && !state.busy;
}

function canReuseStableLocalMedia(state = {}, expectedName = '') {
  return isStableLocalMediaName(expectedName) && state.drawer_open === true && state.has_filename === true
    && Array.isArray(state.video_names) && state.video_names.includes(expectedName)
    && state.preview_present === true && state.busy !== true && state.failed !== true;
}

function canReadMarketingAccounts(state = {}) {
  return state.drawer_open === true && state.has_filename === true && state.preview_present === true
    && state.busy !== true && state.failed !== true;
}

// Account/form edits can recreate Seller Center's player while the uploaded
// video remains visible but its separate preview player has not loaded media.
// Reuse that state only with a short-lived service-issued upload-stage proof.
function canUseVerifiedUploadFallback(state = {}, expectedName = '', uploadStageVerified = false) {
  return uploadStageVerified === true && !state.failed && !state.busy && !!expectedName
    && !!state.preview_present && (state.self_operated_form === true
      || (Array.isArray(state.video_names) && state.video_names.includes(expectedName)));
}

function canRunProductStage({ accountId = '', currentAccount = '', videoName = '', state = {}, uploadStageVerified = false } = {}) {
  return !!accountId && !!videoName && currentAccount === accountId
    && (canResumeExistingUpload(state, videoName)
      || canReuseStableLocalMedia(state, videoName)
      || canUseVerifiedUploadFallback(state, videoName, uploadStageVerified));
}

function isStableLocalMediaName(value = '') {
  const name=String(value || '');
  // /api/tk/media uses an immutable 32-hex filename.  Canvas generated video
  // outputs use the same immutable asset idea with a product prefix such as
  // accio_video_<hex>.  Both are safe to reuse after a service/browser restart
  // when the exact filename is still visible in the active drawer.  Ordinary
  // names (for example 1.mp4) remain opt-in only and are never reused solely
  // because a stale draft happens to have the same basename.
  return /^(?:[a-f0-9]{32}|(?:accio|grok|aixoras|happyhorse)(?:_[a-z]+)*_[a-f0-9]{8,64})\.(?:mp4|mov|m4v|webm|mkv)$/i.test(name);
}

function isUploadCompletionConfirmed(network, state, selectionVerified = false) {
  const notified = !!network?.ok && network.finished === true
    && Number(network.status) >= 200 && Number(network.status) < 300
    && classifyUploadState(state) === 'complete';
  // The self-operated Content Hub moves directly from its file picker into
  // the publishing drawer and renders the completed CDN video preview there;
  // this flow does not use the managed workflow's completion-notify request.
  const selfOperatedPreview = selectionVerified === true && state?.self_operated_form === true
    && state?.has_filename === true && state?.preview_ready === true
    && state?.busy !== true && state?.failed !== true;
  return notified || selfOperatedPreview;
}

function selfOperatedUploadStarted(state = {}, selectionVerified = false) {
  return selectionVerified === true && state.self_operated_form === true
    && state.has_filename === true && state.failed !== true
    && (state.busy === true || state.preview_present === true);
}

function isExistingCoverPreserved(initial, current) {
  return !!initial && initial === current;
}

function isNewCoverApplied(initial, current) {
  return typeof current === 'string' && !!current.trim() && current !== initial;
}

function coverPreviewReadyAfterSelection({ selectionVerified = false, initialSrc = '', previewSrc = '',
  previewDecoded = false, stableMs = 0 } = {}) {
  if (selectionVerified !== true || !previewDecoded || !String(previewSrc || '').trim()) return false;
  return isNewCoverApplied(initialSrc, previewSrc)
    || Number(stableMs) >= 350;
}

function coverFormAppliedAfterSelection({ selectionVerified = false, cropPreviewVerified = false,
  formImageReady = false, initialSrc = '', currentSrc = '' } = {}) {
  if (selectionVerified !== true || cropPreviewVerified !== true || !formImageReady || !String(currentSrc || '').trim()) return false;
  return isNewCoverApplied(initialSrc, currentSrc)
    || cropPreviewVerified;
}

function coverSourceFingerprint(value) {
  const source = String(value || '').trim();
  return source ? require('node:crypto').createHash('sha256').update(source).digest('hex') : '';
}

function coverAssetFingerprint(filePath) {
  return filePath ? require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync(filePath)).digest('hex') : '';
}

function coverAuditVerified(actualFingerprint, expectedFingerprint, requestedCover,
  actualAssetFingerprint = '', expectedAssetFingerprint = '') {
  const actual = String(actualFingerprint || '');
  const expected = String(expectedFingerprint || '');
  if (requestedCover) {
    const actualAsset = String(actualAssetFingerprint || '');
    const expectedAsset = String(expectedAssetFingerprint || '');
    return /^[a-f0-9]{64}$/i.test(expected) && actual === expected
      && /^[a-f0-9]{64}$/i.test(expectedAsset) && actualAsset === expectedAsset;
  }
  if (expected) return /^[a-f0-9]{64}$/i.test(expected) && actual === expected;
  return !!actual && (!expected || actual === expected);
}

const COVER_SESSION_PROOF_TTL_MS = 30 * 60 * 1000;
function coverSessionProofMatches(proof, expected = {}) {
  const createdAt = Number(proof?.created_at);
  const now = Number(expected.now ?? Date.now());
  const pairs = [
    [proof?.store_id, expected.store_id],
    [proof?.context_fingerprint, expected.context_fingerprint],
    [proof?.account_id, expected.account_id],
    [proof?.video_name, expected.video_name],
    [proof?.asset_fingerprint, expected.asset_fingerprint],
    [proof?.form_fingerprint, expected.form_fingerprint],
  ];
  return proof?.schema === 1 && pairs.every(([actual, wanted]) => String(wanted || '') !== '' && String(actual || '') === String(wanted))
    && /^[a-f0-9]{64}$/i.test(String(proof?.asset_fingerprint || ''))
    && /^[a-f0-9]{64}$/i.test(String(proof?.form_fingerprint || ''))
    && Number.isFinite(createdAt) && createdAt <= now && now - createdAt <= COVER_SESSION_PROOF_TTL_MS;
}

const coverSessionProofExpression = 'window.__tkZiniaoCoverProof||null';

const coverImageStateExpression = `(() => {
  const image=document.querySelector('#custom_cover_url_input img');
  const src=image?.getAttribute('src')||'';
  return {src,complete:!!image?.complete,natural_width:Number(image?.naturalWidth||0),ready:!!src&&!!image?.complete&&Number(image?.naturalWidth)>0};
})()`;

function normalizeCaption(value) {
  return String(value || '').replace(/\\r\\n|\\n|\r\n?|\n/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalizeCaptionParts(value, explicitHashtags = []) {
  const normalized = normalizeCaption(value);
  const trailingTags = normalized.match(/(?:^|\s)(#[\p{L}\p{M}\p{N}_]+(?:\s+#[\p{L}\p{M}\p{N}_]+)*)$/u);
  const description = trailingTags ? normalized.slice(0, normalized.length - trailingTags[0].length).trim() : normalized;
  const fromCaption = trailingTags ? trailingTags[1].match(/#[\p{L}\p{M}\p{N}_]+/gu) || [] : [];
  const supplied = Array.isArray(explicitHashtags) ? explicitHashtags : [explicitHashtags];
  const hashtags = [...fromCaption, ...supplied.map(value => String(value || '').trim()).filter(Boolean)
    .map(value => value.startsWith('#') ? value : `#${value}`)]
    .filter(tag => /^#[\p{L}\p{M}\p{N}_]+$/u.test(tag));
  return { description, hashtags:[...new Set(hashtags)] };
}

function accountSelectorOpenExpression() {
  return `(() => [...document.querySelectorAll('[role="option"]')].some(option => {
    const r=option.getBoundingClientRect(), s=getComputedStyle(option);
    const text=option.innerText || option.textContent || '';
    return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden'
      && /user\\d+/i.test(text) && /(营销账号|官方(?:账号)?)/.test(text);
  }))()`;
}

function accountSelectorClickExpression() {
  return `(() => {
    const visible = el => { const r=el.getBoundingClientRect(), s=getComputedStyle(el); return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden'; };
    const accountInput=[...document.querySelectorAll('input[placeholder="选择账号"]')].find(visible);
    if(accountInput){
      accountInput.scrollIntoView({block:'center',inline:'nearest'});
      const r=accountInput.getBoundingClientRect(),points=[[.5,.5],[.2,.5],[.8,.5]];
      for(const [px,py] of points){
        const x=Math.round(r.left+r.width*px),y=Math.round(r.top+r.height*py),top=document.elementsFromPoint(x,y)[0];
        if(top&&(top===accountInput||accountInput.contains(top)))return {ok:true,x,y};
      }
      return {ok:false,reason:'account_input_obscured'};
    }
    const section = [...document.querySelectorAll('[title]')].find(el => el.getAttribute('title') === '发布账号');
    const card = section && [...section.querySelectorAll('div')].find(el => el.classList.contains('cursor-pointer') && visible(el));
    if (!card) return { ok:false, reason:'marketing_account_selector_not_found' };
    const r=card.getBoundingClientRect();
    const points=[[.5,.5],[.2,.5],[.8,.5],[.5,.25],[.5,.75],[.1,.5],[.9,.5],[.5,.95],[.2,.95],[.8,.95]];
    const checked=[];
    for(const [px,py] of points){
      const x=Math.round(r.left+r.width*px),y=Math.round(r.top+r.height*py),top=document.elementsFromPoint(x,y)[0];
      if(top && (card===top || card.contains(top))) return { ok:true,x,y };
      checked.push(top?String(top.className||top.tagName).slice(0,80):'none');
    }
    return { ok:false, reason:'overlay_intercepts', target:{tag:card.tagName,class_name:String(card.className||'').slice(0,100),rect:[Math.round(r.left),Math.round(r.top),Math.round(r.width),Math.round(r.height)]}, checked };
  })()`;
}

function optionClickExpression(accountId) {
  return `(() => {
    const id=${JSON.stringify(String(accountId))};
    const visible = el => { const r=el.getBoundingClientRect(), s=getComputedStyle(el); return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden'; };
    const option=[...document.querySelectorAll('[role="option"]')].find(el => visible(el) && [...(el.innerText||el.textContent||'').split(/\\n+/)].map(value=>value.trim()).includes(id));
    if (!option) return { ok:false, reason:'marketing_account_option_not_found' };
    if (option.getAttribute('aria-selected') === 'true') return { ok:true, already_selected:true };
    const r=option.getBoundingClientRect();
    const points=[[0.5,0.32],[0.25,0.5],[0.75,0.5],[0.5,0.72],[0.5,0.5]];
    for (const [fx,fy] of points) {
      const x=Math.round(r.left+r.width*fx), y=Math.round(r.top+r.height*fy), top=document.elementsFromPoint(x,y)[0];
      if (top && (option===top || option.contains(top))) return { ok:true, x, y };
    }
    return { ok:false, reason:'overlay_intercepts' };
  })()`;
}

async function waitFor(client, expression, predicate, { timeoutMs = 60000, intervalMs = 200, label = '页面状态' } = {}) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    last = await evaluate(client, expression, Math.min(45000, remaining));
    if (predicate(last)) return { value:last, elapsed_ms:Date.now()-started };
    const sleepMs = Math.min(intervalMs, deadline - Date.now());
    if (sleepMs > 0) await new Promise(resolve => setTimeout(resolve, sleepMs));
  }
  throw new UserError(`等待${label}超时，已停止准备`);
}

async function clickAt(client, point, validateExpression = '') {
  if (point?.already_selected || point?.verified) return point;
  if (!point?.ok || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  let target = point;
  for (let attempt = 0; attempt < 3; attempt++) {
    await client.call('Input.dispatchMouseEvent', { type:'mouseMoved', x:target.x, y:target.y });
    if (!validateExpression) {
      await client.call('Input.dispatchMouseEvent', { type:'mousePressed', x:target.x, y:target.y, button:'left', clickCount:1 });
      await client.call('Input.dispatchMouseEvent', { type:'mouseReleased', x:target.x, y:target.y, button:'left', clickCount:1 });
      return target;
    }
    const latest = await evaluate(client, validateExpression);
    if (latest?.already_selected || latest?.verified) return latest;
    if (!latest?.ok || !Number.isFinite(latest.x) || !Number.isFinite(latest.y)) return false;
    if (latest.x === target.x && latest.y === target.y) {
      await client.call('Input.dispatchMouseEvent', { type:'mousePressed', x:target.x, y:target.y, button:'left', clickCount:1 });
      await client.call('Input.dispatchMouseEvent', { type:'mouseReleased', x:target.x, y:target.y, button:'left', clickCount:1 });
      return latest;
    }
    target = latest;
  }
  return false;
}

async function clickPointWithoutMove(client, point) {
  if (!point?.ok || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  await client.call('Input.dispatchMouseEvent', {
    type:'mousePressed',x:point.x,y:point.y,button:'left',clickCount:1,
  });
  await client.call('Input.dispatchMouseEvent', {
    type:'mouseReleased',x:point.x,y:point.y,button:'left',clickCount:1,
  });
  return true;
}

async function openMarketingAccounts(client) {
  if (!(await evaluate(client, accountSelectorOpenExpression()))) {
    await evaluate(client, `(() => {
      const section=[...document.querySelectorAll('[title]')].find(el=>el.getAttribute('title')==='发布账号');
      section?.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
    })()`);
    const expression = accountSelectorClickExpression();
    let point;
    try {
      point=(await waitFor(client,expression,value=>value?.ok===true,
        {timeoutMs:3000,intervalMs:100,label:'营销账号选择器可点击'})).value;
    } catch { point=await evaluate(client,expression); }
    if (!point?.ok) throw new UserError('未能安全打开营销账号选择器，已停止操作');
    if (!await clickAt(client, point, expression)) throw new UserError('营销账号选择器状态变化，已停止操作');
  }
  const result = await waitFor(client, marketingAccountsExpression, accounts => Array.isArray(accounts) && accounts.length > 0, { timeoutMs:10000, label:'营销账号列表' });
  return parseMarketingAccountOptions(result.value);
}

async function closeMarketingAccounts(client) {
  if (!(await evaluate(client, accountSelectorOpenExpression()))) return;
  const expression = accountSelectorClickExpression();
  const point = await evaluate(client, expression);
  if (!point?.ok || !await clickAt(client, point, expression)) {
    if (!(await evaluate(client, accountSelectorOpenExpression()))) return;
    await client.call('Input.dispatchKeyEvent', { type:'keyDown', key:'Escape', code:'Escape', windowsVirtualKeyCode:27 });
    await client.call('Input.dispatchKeyEvent', { type:'keyUp', key:'Escape', code:'Escape', windowsVirtualKeyCode:27 });
  }
  await waitFor(client, accountSelectorOpenExpression(), isOpen => isOpen === false, { timeoutMs:3000, intervalMs:100, label:'营销账号选择器关闭' });
}

async function selectMarketingAccount(client, accountId) {
  const requestedId = String(accountId);
  const currentId = await evaluate(client, currentMarketingAccountExpression);
  if (currentId === requestedId) {
    await closeMarketingAccounts(client);
    return {
      id:requestedId, unique_id:requestedId, username:requestedId, name:requestedId,
      account_type:'', store_name:'', source:'seller_center_current_account',
      current:true, verified_id:currentId,
    };
  }
  const accounts = await openMarketingAccounts(client);
  const selected = accounts.find(account => account.id === requestedId);
  if (!selected) {
    await closeMarketingAccounts(client);
    throw new UserError('所选 TikTok 营销账号不在当前店铺可用列表中，已停止准备');
  }
  if (!selected.current) {
    const expression = optionClickExpression(accountId);
    // Options enter the DOM before their popup finishes animating/clipping.
    // Wait for a topmost, hit-tested point instead of treating that transient
    // geometry as a permanent overlay. Persistent overlays still fail closed.
    let point;
    try {
      point = (await waitFor(client, expression, value => value?.ok === true,
        { timeoutMs:3000, intervalMs:100, label:'营销账号选项可点击' })).value;
    } catch {
      point = await evaluate(client, expression);
    }
    if (!point?.ok) {
      await closeMarketingAccounts(client);
      throw new UserError(`未能安全选择 TikTok 营销账号（${String(point?.reason || 'option_not_found').slice(0,80)}），已停止准备`);
    }
    if (!point.already_selected && !await clickAt(client, point, expression)) {
      await closeMarketingAccounts(client);
      throw new UserError(`营销账号选项状态变化（${String(point?.reason || 'target_moved_or_intercepted').slice(0,80)}），已停止准备`);
    }
  } else {
    await closeMarketingAccounts(client);
  }
  const verified = await waitFor(client, `(() => {
    const section=[...document.querySelectorAll('[title]')].find(el=>el.getAttribute('title')==='发布账号');
    const value=section?.querySelector('div.cursor-pointer span.truncate')?.textContent?.trim() || '';
    return value;
  })()`, value => value === String(accountId), { timeoutMs:8000, label:'营销账号选择确认' });
  return { ...selected, current:true, verified_id:verified.value };
}

function safeClickExpression(labels, position = 'any') {
  return `(() => {
    const labels = ${JSON.stringify(labels)};
    const norm = value => String(value || '').replace(/\\s+/g, '').trim();
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth; };
    const candidates = [...document.querySelectorAll('button,[role="button"],[role="menuitem"],a')].filter(visible).filter(el => {
      const text = norm(el.innerText || el.textContent || '');
      return labels.some(label => text === norm(label) || (label === '发布视频' && text.includes('发布视频')) || (label === '生成视频并排期发布' && text.includes('生成视频并排期发布')));
    }).filter(el => ${position === 'top' ? 'el.getBoundingClientRect().top < 220 && !el.closest("[role=dialog],[aria-modal=true],[class*=drawer i],[data-testid*=drawer i]")' : 'true'});
    if (!candidates.length) return { ok: false, reason: 'control_not_found' };
    const el = candidates[0], rect = el.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
    const top = document.elementsFromPoint(x, y)[0];
    if (!top || !(el === top || el.contains(top))) return { ok: false, reason: 'overlay_intercepts', label: norm(el.innerText || el.textContent || '').slice(0, 80) };
    return { ok: true, label: norm(el.innerText || el.textContent || '').slice(0, 80), x, y };
  })()`;
}

const inputInventoryExpression = `(() => {
  const visible = el => { const r=el.getBoundingClientRect(), s=getComputedStyle(el); return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden'; };
  const dialogs = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].filter(visible);
  const activeDialog = dialogs.reverse().find(dialog => dialog.querySelector('input[type="file"]'));
  const previewUploader = document.querySelector('div[modulename="preview_video_uploader"] input[type="file"]');
  const firstUploader = document.querySelector('div[modulename="first_uploader"] input[type="file"]');
  const composerVideo = document.querySelector('div[uploadtext="更换视频"] input[type="file"]');
  const preview = document.querySelector('#post-video-preview-placeholder video');
  const hasPreview = !!preview?.getAttribute('src');
  const videoInput = hasPreview
    ? composerVideo || previewUploader || firstUploader
    : previewUploader || firstUploader || composerVideo;
  const root = activeDialog || videoInput?.closest('[role="dialog"],[aria-modal="true"],[class*="drawer" i]') || videoInput?.closest('.content-arco-drawer-inner,[class*="drawer" i]') || videoInput?.parentElement || document;
  document.querySelectorAll('[data-tk-ziniao-file-index]').forEach(el => el.removeAttribute('data-tk-ziniao-file-index'));
  // Both cover tabs retain an input in the DOM. Select the input whose uploader
  // ancestors are displayed; the file input itself is intentionally hidden.
  const displayedUploader = input => {
    for (let el=input.parentElement; el && el!==root; el=el.parentElement) {
      const s=getComputedStyle(el);
      if (s.display==='none' || s.visibility==='hidden' || el.getAttribute('aria-hidden')==='true' || el.classList.contains('content-arco-upload-hide')) return false;
    }
    return true;
  };
  const coverPanels = activeDialog
    ? [...activeDialog.querySelectorAll('.content-arco-tabs-content-item,.content-arco-tabs-pane,[role="tabpanel"]')]
    : [];
  const activeCoverPanel = coverPanels.find(panel => visible(panel)
    && (panel.classList.contains('content-arco-tabs-content-item-active')
      || panel.classList.contains('content-arco-tabs-pane-active')))
    || (coverPanels.filter(panel => visible(panel) && panel.getAttribute('aria-hidden') === 'false').length === 1
      ? coverPanels.find(panel => visible(panel) && panel.getAttribute('aria-hidden') === 'false') : null);
  const candidates = activeDialog
    ? [...(activeCoverPanel || root).querySelectorAll('input[type="file"]')].filter(displayedUploader)
    : videoInput ? [videoInput] : [...root.querySelectorAll('input[type="file"]')];
  return candidates.map((el, index) => {
    el.setAttribute('data-tk-ziniao-file-index', String(index));
    return { index, accept: el.accept || '', multiple: !!el.multiple };
  });
})()`;

function videoInputInventoryExpression(sellerMode = 'managed') {
  if (normalizeSellerMode(sellerMode) !== 'self_operated') return inputInventoryExpression;
  return `(() => {
    const visible=el=>{if(!el)return false;const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'};
    const root=[...document.querySelectorAll('.content-arco-drawer-inner,[class*="drawer" i],[role="dialog"],[aria-modal="true"]')]
      .filter(visible).filter(el=>el.querySelector('input[type="file"]')&&/(?:\\u9009\\u62e9\\u6216\\u62d6\\u653e\\u6587\\u4ef6|\\u4e0a\\u4f20\\u89c6\\u9891)/.test(el.innerText||''))
      .at(-1);
    if(!root)return [];
    document.querySelectorAll('[data-tk-ziniao-file-index]').forEach(el=>el.removeAttribute('data-tk-ziniao-file-index'));
    const inputs=[...root.querySelectorAll('input[type="file"]')].filter(input=>/video|\\.mp4|\\.mov|\\.webm/i.test(input.accept||''));
    return inputs.map((input,index)=>{input.setAttribute('data-tk-ziniao-file-index',String(index));return {index,accept:input.accept||'',multiple:!!input.multiple};});
  })()`;
}

// The cover editor keeps one file input for each tab in the DOM.  Both inputs
// use the same image MIME type, so selecting by accept alone can inject the
// file into the hidden frame tab and leave the visible cover form unchanged.
// Keep this inventory deliberately scoped to the visible EditCoverModal and
// its active upload panel.
const coverInputInventoryExpression = `(() => {
  const visible = el => {
    if (!el) return false;
    const r=el.getBoundingClientRect(), s=getComputedStyle(el);
    return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden' && s.opacity!=='0';
  };
  const modal=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="EditCoverModal"]')]
    .find(el=>String(el.className).includes('EditCoverModal')&&visible(el));
  if (!modal) return [];
  const tabs=[...modal.querySelectorAll('[role="tab"],.content-arco-tabs-header-title')].filter(visible);
  const upload=tabs.find(tab=>/(?:\\u4e0a\\u4f20|upload)/i.test(tab.innerText||tab.textContent||''));
  const uploadSelected=!!upload && (upload.getAttribute('aria-selected')==='true' || upload.classList.contains('content-arco-tabs-header-title-active'));
  if (!uploadSelected) return [];
  const panels=[...modal.querySelectorAll('.content-arco-tabs-content-item,.content-arco-tabs-pane,[role="tabpanel"]')];
  const active=panels.find(panel=>visible(panel)&&(
    panel.classList.contains('content-arco-tabs-content-item-active') ||
    panel.classList.contains('content-arco-tabs-pane-active') ||
    panel.getAttribute('aria-hidden')==='false'));
  if (!active) return [];
  const input=[...active.querySelectorAll('input[type="file"]')].filter(item=>{
    for(let el=item.parentElement;el&&el!==active;el=el.parentElement){
      const s=getComputedStyle(el);
      if(s.display==='none'||s.visibility==='hidden'||s.opacity==='0'||el.getAttribute('aria-hidden')==='true'||el.classList.contains('content-arco-upload-hide'))return false;
    }
    return true;
  });
  if(input.length!==1) return [];
  document.querySelectorAll('[data-tk-ziniao-file-index]').forEach(el=>el.removeAttribute('data-tk-ziniao-file-index'));
  input[0].setAttribute('data-tk-ziniao-file-index','0');
  return [{index:0,accept:input[0].accept||'',multiple:!!input[0].multiple}];
})()`;

async function fileInputs(client, inventoryExpression = inputInventoryExpression) {
  const list = await evaluate(client, inventoryExpression);
  if (!Array.isArray(list)) return [];
  const tree = await client.call('DOM.getDocument', { depth: -1, pierce: true });
  const nodes = await client.call('DOM.querySelectorAll', { nodeId: tree.root.nodeId, selector: '[data-tk-ziniao-file-index]' });
  const found = [];
  for (const item of list) {
    const nodeId = nodes.nodeIds && nodes.nodeIds[item.index];
    if (nodeId) found.push({ ...item, nodeId });
  }
  return found;
}

async function setFile(client, file, acceptPattern, inventoryExpression = inputInventoryExpression) {
  const inputs = await fileInputs(client, inventoryExpression);
  const candidates = inputs.filter(item => acceptPattern.test(item.accept));
  if (candidates.length > 1) return { attempted: false, reason: 'ambiguous_file_input', candidate_count: candidates.length };
  const input = candidates[0];
  if (!input) return { attempted: false, reason: 'file_input_not_found' };
  const expected = require('node:path').basename(file);
  // Seller Center clears input.files synchronously in its change handler.
  // Capture the actual native selection before that handler consumes it.
  await evaluate(client, `(() => {
    const input=document.querySelector('input[data-tk-ziniao-file-index="${input.index}"]');
    const prior=window.__tkZiniaoSelectionProbe;
    if(prior)document.removeEventListener('change',prior.handler,true);
    // DOM.setFileInputFiles is a trusted CDP operation, but Chromium builds
    // do not agree on the isTrusted bit exposed to a page change handler.
    // The exact input, basename, and non-zero size are the useful evidence;
    // making isTrusted mandatory rejected valid cover selections on some
    // Ziniao versions after the page consumed input.files.
    const probe={input,name:'',size:0,trusted:false,event_seen:false};
    probe.handler=e=>{if(e.target===input){const file=input.files?.[0];probe.event_seen=true;probe.name=file?.name||'';probe.size=file?.size||0;probe.trusted=e.isTrusted;}};
    window.__tkZiniaoSelectionProbe=probe;
    document.addEventListener('change',probe.handler,true);
  })()`);
  let verification;
  try {
    await client.call('DOM.setFileInputFiles', { files: [file], nodeId: input.nodeId }, 30000);
    const selectionExpression = "(()=>{const p=window.__tkZiniaoSelectionProbe;return p?.event_seen===true&&p.name===" + JSON.stringify(expected) + "&&p.size>0})()";
    try { await waitFor(client,selectionExpression,value=>value===true,{timeoutMs:5000,intervalMs:100,label:'封面图片选择事件'}); } catch {}
    verification = await evaluate(client, `(() => {
    const input=[...document.querySelectorAll('input[data-tk-ziniao-file-index]')].find(el=>el.getAttribute('data-tk-ziniao-file-index')===${JSON.stringify(String(input.index))});
    const probe=window.__tkZiniaoSelectionProbe;
    return {file_name_visible:[...(input?.files||[])].some(file=>file.name===${JSON.stringify(expected)}),
      selection_verified:probe?.event_seen===true&&probe.name===${JSON.stringify(expected)}&&probe.size>0,
      selection_source:probe?.event_seen===true?'change_event':''};
    })()`);
  } finally {
    await evaluate(client, `(()=>{const p=window.__tkZiniaoSelectionProbe;if(p)document.removeEventListener('change',p.handler,true);delete window.__tkZiniaoSelectionProbe;})()`);
  }
  return { attempted: true, accept: input.accept, file_name_visible: !!verification?.file_name_visible,
    selection_verified:!!verification?.selection_verified || !!verification?.file_name_visible,
    selection_source:verification?.selection_source || (verification?.file_name_visible ? 'input_files' : '') };
}

async function fillCaption(client, caption, hashtags = []) {
  const expression = `(() => {
    const visible = el => { const r=el.getBoundingClientRect(), s=getComputedStyle(el); return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden'; };
    const dialogs = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].filter(visible);
    const root = dialogs.at(-1) || document;
    const area = [...root.querySelectorAll('textarea,[contenteditable="true"]')].filter(visible).find(el => el.tagName === 'TEXTAREA' || el.getAttribute('contenteditable') === 'true');
    if (!area) return { attempted: false, reason: 'caption_field_not_found' };
    if (area && area.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(area, ${JSON.stringify(caption)});
      area.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: null }));
      area.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (area) {
      area.focus(); area.textContent = ${JSON.stringify(caption)};
      area.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: null }));
    }
    const value = area ? (area.tagName === 'TEXTAREA' ? area.value : (area.textContent || '')) : '';
    const tagRoot = [...document.querySelectorAll('[data-tid="m4b_input_tag"]')]
      .find(root=>root.querySelector('input.content-arco-input-tag-input'));
    const tagInput = tagRoot?.querySelector('input.content-arco-input-tag-input');
    const currentTags = [...(tagRoot?.querySelectorAll('[data-tid="m4b_tag"]') || [])]
      .map(tag => (tag.innerText || tag.textContent || '').trim()).filter(Boolean);
    return { attempted: true, length: ${caption.length}, verified: value === ${JSON.stringify(caption)}, tag_input_found:!!tagInput, current_tags:currentTags };
  })()`;
  const state = await evaluate(client, expression);
  if (!state?.attempted) return state;
  if (hashtags.length && !state.tag_input_found) return { ...state, verified:false, hashtags_verified:false, reason:'hashtag_field_not_found' };
  const tagsExpression=`(() => {
    const root=[...document.querySelectorAll('[data-tid="m4b_input_tag"]')]
      .find(item=>item.querySelector('input.content-arco-input-tag-input'));
    return [...(root?.querySelectorAll('[data-tid="m4b_tag"]') || [])].map(item=>(item.innerText||item.textContent||'').trim()).filter(Boolean);
  })()`;
  // Replace stale tags, including tags generated by the page. Appending alone
  // leaves previous drafts' topics behind and can never pass the final audit.
  if (state.current_tags.length !== hashtags.length || !hashtags.every((tag,i)=>state.current_tags[i]===tag)) {
    for (let count=state.current_tags.length; count>0; count--) {
      const selector='[data-tid="m4b_input_tag"] [data-tid="m4b_tag"] .svgContentRight';
      await evaluate(client, `document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({block:'center',inline:'center'})`);
      if(!(await clickSelectorSafely(client,selector))?.ok)return {...state,verified:false,hashtags_verified:false,reason:'old_hashtag_remove_unavailable'};
      const removed=await waitFor(client,tagsExpression,tags=>tags.length===count-1,{timeoutMs:2000,intervalMs:100,label:'旧话题标签移除'});
      state.current_tags=removed.value;
    }
  }
  for (const tag of hashtags) {
    if (state.current_tags.includes(tag)) continue;
    const selector = 'input.content-arco-input-tag-input';
    await evaluate(client, `([...document.querySelectorAll('[data-tid="m4b_input_tag"]')].find(root=>root.querySelector('input.content-arco-input-tag-input'))?.querySelector(${JSON.stringify(selector)}))?.scrollIntoView({block:'center',inline:'center'})`);
    const pointExpression = `(() => {
      const root=[...document.querySelectorAll('[data-tid="m4b_input_tag"]')].find(item=>item.querySelector('input.content-arco-input-tag-input'));
      const input=root?.querySelector(${JSON.stringify(selector)});
      if(!input)return {ok:false,reason:'hashtag_input_not_found'};
      const r=input.getBoundingClientRect(),x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2),top=document.elementsFromPoint(x,y)[0];
      if(!top||!(top===input||input.contains(top)))return {ok:false,reason:'overlay_intercepts'};
      return {ok:true,x,y};
    })()`;
    const point = await evaluate(client, pointExpression);
    if (!point?.ok || !await clickAt(client, point, pointExpression)) return { ...state, verified:false, hashtags_verified:false, reason:point?.reason || 'hashtag_input_not_safe' };
    await client.call('Input.dispatchKeyEvent', { type:'keyDown', key:'a', code:'KeyA', windowsVirtualKeyCode:65, modifiers:2 });
    await client.call('Input.dispatchKeyEvent', { type:'keyUp', key:'a', code:'KeyA', windowsVirtualKeyCode:65, modifiers:2 });
    await client.call('Input.insertText', { text:tag });
    await client.call('Input.dispatchKeyEvent', { type:'keyDown', key:'Enter', code:'Enter', windowsVirtualKeyCode:13 });
    await client.call('Input.dispatchKeyEvent', { type:'keyUp', key:'Enter', code:'Enter', windowsVirtualKeyCode:13 });
    try {
      const committed = await waitFor(client, `(() => {
        const root=[...document.querySelectorAll('[data-tid="m4b_input_tag"]')]
          .find(item=>item.querySelector('input.content-arco-input-tag-input'));
        return [...(root?.querySelectorAll('[data-tid="m4b_tag"]') || [])].map(item=>(item.innerText||item.textContent||'').trim()).filter(Boolean);
      })()`, tags=>Array.isArray(tags)&&tags.includes(tag), { timeoutMs:4000, intervalMs:100, label:'话题标签写入' });
      state.current_tags = committed.value;
    } catch {
      return { ...state, verified:false, hashtags_verified:false, reason:'hashtag_commit_not_verified' };
    }
  }
  const finalTags = await evaluate(client, `(() => {
    const root=[...document.querySelectorAll('[data-tid="m4b_input_tag"]')]
      .find(item=>item.querySelector('input.content-arco-input-tag-input'));
    return [...(root?.querySelectorAll('[data-tid="m4b_tag"]') || [])].map(item=>(item.innerText||item.textContent||'').trim()).filter(Boolean);
  })()`);
  const hashtagsVerified = finalTags.length === hashtags.length && hashtags.every((tag,index)=>finalTags[index] === tag);
  return { ...state, description:caption, hashtags:finalTags, hashtags_verified:hashtagsVerified, verified:state.verified&&hashtagsVerified };
}

async function applyDisclosure(client, kind, desired) {
  const terms = kind === 'ai'
    ? ['ai-generated', 'ai generated', 'aigc', 'ai content', 'AI 生成的', '自动生成', '生成的内容']
    : ['branded content', 'brand content', '披露发布内容', '品牌'];
  const expression = `(() => {
    const terms = ${JSON.stringify(terms)};
    const visible = el => { const r=el.getBoundingClientRect(), s=getComputedStyle(el); return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden'; };
    const dialogs = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].filter(visible);
    const root = dialogs.at(-1) || document;
    const controls = [...root.querySelectorAll('input[type="checkbox"],[role="checkbox"],[role="switch"]')].filter(visible);
    const match = controls.find(control => {
      const label=control.closest('.content-arco-form-item') || control.closest('label') || control.parentElement;
      const text=(label?.innerText || label?.textContent || label?.parentElement?.innerText || '').toLowerCase();
      return terms.some(term => text.includes(term.toLowerCase()));
    });
    if (!match) return { ok:false, attempted: false, verified: false, pending: true };
    const wanted = ${Boolean(desired)};
    const checked = match.type === 'checkbox' ? !!match.checked : match.getAttribute('aria-checked') === 'true';
    if (checked === wanted) return { ok:true, attempted: true, verified: true, pending: false };
    const target = match.getAttribute('role') === 'switch' ? match : (match.closest('label') || match.parentElement || match);
    const rect = target.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
    const top = document.elementsFromPoint(x, y)[0];
    if (!top || !(target === top || target.contains(top))) return { ok:false, attempted: false, verified: false, pending: true, reason: 'overlay_intercepts' };
    return { ok:true, attempted: true, verified: false, pending: true, x, y };
  })()`;
  const state = await evaluate(client, expression);
  if (!state.attempted || state.verified) return state;
  const clicked = await clickAt(client, state, expression);
  if (!clicked) return evaluate(client, expression);
  if (clicked.verified) return clicked;
  await new Promise(resolve => setTimeout(resolve, 100));
  return evaluate(client, expression);
}

async function clickSafely(client, labels, position = 'any') {
  const locate = () => evaluate(client, safeClickExpression(labels, position));
  const first = await locate();
  if (!first.ok) return first;
  const clicked = await clickAt(client, first, safeClickExpression(labels, position));
  return clicked || { ok:false, reason:'target_changed' };
}

function videoDrawerReadyExpression(sellerMode = 'managed') {
  const selfOperated = normalizeSellerMode(sellerMode) === 'self_operated';
  return `(() => {
    const visible=el=>{if(!el)return false;const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'};
    const selfUploadDrawer=${selfOperated ? ` [...document.querySelectorAll('.content-arco-drawer-inner,[class*="drawer" i],[role="dialog"],[aria-modal="true"]')].filter(visible).findLast(el=>el.querySelector('input[type="file"]')&&/(?:\\u9009\\u62e9\\u6216\\u62d6\\u653e\\u6587\\u4ef6|\\u4e0a\\u4f20\\u89c6\\u9891)/.test(el.innerText||''))` : 'null'};
    if(selfUploadDrawer)return true;
    const previewUploader=document.querySelector('div[modulename="preview_video_uploader"] input[type="file"]');
    const composerInput=document.querySelector('div[uploadtext="更换视频"] input[type="file"]');
    const firstUploader=document.querySelector('div[modulename="first_uploader"] input[type="file"]');
    const preview=document.querySelector('#post-video-preview-placeholder video');
    const hasPreview=!!preview?.getAttribute('src');
    const input=hasPreview ? composerInput || previewUploader || firstUploader : previewUploader || firstUploader || composerInput;
    const drawer=input?.closest('[role="dialog"],[aria-modal="true"],[class*="drawer" i]') || input?.closest('.content-arco-drawer-inner,[class*="drawer" i]') || input?.parentElement;
    const uploadDrawer=firstUploader?.closest('.content-arco-drawer-inner,[class*="drawer" i]');
    if (!input) return false;
    const target=drawer || uploadDrawer;
    if (!target) return false;
    const r=target.getBoundingClientRect(),s=getComputedStyle(target);
    return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';
  })()`;
}

function selfOperatedPublishMenuExpression() {
  return `(() => {
    const visible=el=>{if(!el)return false;const r=el.getBoundingClientRect(),s=getComputedStyle(el);
      return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0'};
    const anchor=document.querySelector('button[data-uid="content_hub:action:post_on_tiktok"]');
    const item=document.querySelector('[data-uid="content_hub:post_on_tiktok:option:video"]');
    if(!visible(item))return {ok:false,reason:'menu_animation'};
    if(!visible(anchor)||!document.querySelector('[data-uid="content_hub:post_on_tiktok:menu"]'))
      return {ok:false,reason:'menu_not_open'};
    const a=anchor.getBoundingClientRect();
    // Seller Center's popup portal reports its pre-animation bounds, while
    // hit-testing already follows the composited position below the trigger.
    // Find the actual painted menu item with elementFromPoint instead of
    // trusting that stale portal rectangle.
    for(let y=Math.ceil(a.bottom+2);y<Math.min(innerHeight,a.bottom+110);y+=4){
      for(let x=Math.max(0,Math.floor(a.left-12));x<Math.min(innerWidth,a.right+12);x+=4){
        const top=document.elementFromPoint(x,y),hit=top?.closest('[data-uid="content_hub:post_on_tiktok:option:video"]');
        if(hit===item&&(item.innerText||'').replace(/\\s+/g,'').trim()==='发布视频'){
          item.click();
          return {ok:true,clicked:true,x,y,label:'发布视频'};
        }
      }
    }
    return {ok:false,reason:'menu_animation'};
  })()`;
}

async function ensureVideoDrawer(client, sellerMode = 'managed') {
  const ready = await evaluate(client, videoDrawerReadyExpression(sellerMode));
  if (ready) return;
  const menuLabels = ['发布视频', '生成视频并排期发布'];
  const selfOperated = normalizeSellerMode(sellerMode) === 'self_operated';
  const stableMenuExpression = selfOperated ? selfOperatedPublishMenuExpression() : '';
  let menuPoint = await evaluate(client, selfOperated ? stableMenuExpression : safeClickExpression(menuLabels));
  const menuOpen = selfOperated && await evaluate(client, `(() => {
    const trigger=document.querySelector('button[data-uid="content_hub:action:post_on_tiktok"]');
    const menu=document.querySelector('[data-uid="content_hub:post_on_tiktok:menu"]');
    if(!trigger?.classList.contains('core-dropdown-open')||!menu)return false;
    const r=menu.getBoundingClientRect(),s=getComputedStyle(menu);
    return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0';
  })()`);
  let first = {ok:true,already_open:menuPoint?.ok===true || menuOpen};
  if (!first.already_open) {
    if (selfOperated) {
      const triggerExpression=`(() => {
        const button=document.querySelector('button[data-uid="content_hub:action:post_on_tiktok"]');
        if(!button)return {ok:false,reason:'control_not_found'};
        const r=button.getBoundingClientRect(),x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2);
        const top=document.elementsFromPoint(x,y)[0];
        if(!top||!(button===top||button.contains(top)))return {ok:false,reason:'overlay_intercepts'};
        button.click();
        return {ok:true,clicked:true,x,y};
      })()`;
      const point=await evaluate(client,triggerExpression);
      first={ok:point?.ok===true&&point?.clicked===true,reason:point?.reason||''};
    } else {
      first=await clickSafely(client,['在 TikTok 上发布'],'top');
    }
  }
  if (!first.ok) {
    const page = await evaluate(client, '({ path:location.pathname, ready:document.readyState })');
    if (page?.path === '/homepage' || page?.path === '/') {
      const contentCenter = await clickSelectorSafely(client, '.p-menu-item-header', '内容中心');
      if (!contentCenter?.ok) throw new UserError('首页未找到可安全点击的“内容中心”导航项，已停止操作');
      await waitFor(client, 'location.pathname', value => value === '/content-hub',
        { timeoutMs:10000, intervalMs:200, label:'内容中心页面' });
      await waitFor(client, 'document.readyState', value => value === 'complete' || value === 'interactive',
        { timeoutMs:15000, intervalMs:250, label:'内容中心加载' });
      first = await clickSafely(client, ['在 TikTok 上发布'], 'top');
      menuPoint = {ok:false};
    }
  }
  if (!first.ok) throw new UserError('未找到 Seller Center 视频发布入口，已停止操作');
  if (!menuPoint?.ok) {
    const readyExpression = stableMenuExpression || `(() => ${safeClickExpression(menuLabels)})()`;
    menuPoint = (await waitFor(client, readyExpression, state => !!state?.ok,
      { timeoutMs:8000, intervalMs:100, label:'发布视频菜单' })).value;
  }
  const second = selfOperated
    ? {ok:menuPoint?.ok===true&&menuPoint?.clicked===true}
    : await clickAt(client, menuPoint, safeClickExpression(menuLabels));
  if (!second.ok) throw new UserError('未能安全打开视频发布抽屉，已停止操作');
  await waitFor(client, videoDrawerReadyExpression(sellerMode), state => state === true, { timeoutMs:12000, intervalMs:200, label:'视频发布抽屉' });
}

async function clickSelectorSafely(client, selector, exactText = '') {
  const expression = `(() => {
    const visible = el => { const r=el.getBoundingClientRect(), s=getComputedStyle(el); return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden'; };
    const selector=${JSON.stringify(String(selector))}, exactText=${JSON.stringify(String(exactText))};
    const el=[...document.querySelectorAll(selector)].find(item=>visible(item) && (!exactText || (item.innerText||item.textContent||'').trim()===exactText));
    if (!el) return {ok:false,reason:'control_not_found'};
    const r=el.getBoundingClientRect(),x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2),top=document.elementsFromPoint(x,y)[0];
    if (!top || !(el===top || el.contains(top))) return {ok:false,reason:'overlay_intercepts'};
    return {ok:true,x,y};
  })()`;
  const point = await evaluate(client, expression);
  if (!point?.ok) return point;
  return await clickAt(client, point, expression) || {ok:false,reason:'target_changed'};
}

const PUBLISHING_PAGE_PATH = '/content-hub';
const publishingPageReadyExpression = `(() => {
  const visible = el => {
    if (!el) return false;
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
  };
  return {
    path: location.pathname,
    origin: location.origin,
    ready: document.readyState === 'complete' || document.readyState === 'interactive',
    profile: visible(document.querySelector('[data-uid="unified-nav-bar:profile"]')),
    region: visible(document.querySelector('[id^="@seller/gs-switch-region"] button')),
  };
})()`;

function publishingPageReadyExpressionForMode(sellerMode = 'managed') {
  if (normalizeSellerMode(sellerMode) !== 'self_operated') return publishingPageReadyExpression;
  return publishingPageReadyExpression.replace(
    "region: visible(document.querySelector('[id^=\"@seller/gs-switch-region\"] button'))",
    "region: visible(document.querySelector('[id^=\"@seller/gs-switch-region\"] button')) || /^[A-Z]{2}$/.test(new URL(location.href).searchParams.get('shop_region')||'')",
  );
}

async function navigateToPublishingPage(client, origin = '', sellerMode = 'managed') {
  const readinessExpression=publishingPageReadyExpressionForMode(sellerMode);
  const current = await evaluate(client, readinessExpression, 15000);
  if (current?.path === PUBLISHING_PAGE_PATH && current?.ready) {
    if (!current.profile || !current.region) {
      await waitFor(client, readinessExpression,
        state => state?.path === PUBLISHING_PAGE_PATH && state.ready && state.profile && state.region,
        { timeoutMs:30000, intervalMs:250, label:'Seller Center发布页控件' });
    }
    return current;
  }
  let targetOrigin;
  try { targetOrigin = new URL(String(origin || current?.origin || '')).origin; } catch { throw new UserError('Seller Center 发布页地址无效'); }
  if (!SELLER_HOSTS.has(new URL(targetOrigin).hostname) || new URL(targetOrigin).protocol !== 'https:' || current?.origin !== targetOrigin) throw new UserError('Seller Center 发布页地址不属于当前店铺');
  await client.call('Page.navigate', { url: `${targetOrigin}${PUBLISHING_PAGE_PATH}` }, 120000);
  return (await waitFor(client, readinessExpression,
    state => state?.path === PUBLISHING_PAGE_PATH && state.ready && state.profile && state.region,
    { timeoutMs:60000, intervalMs:250, label:'Seller Center发布页' })).value;
}

async function reloadPublishingPage(client, origin = '', sellerMode = 'managed') {
  const readinessExpression=publishingPageReadyExpressionForMode(sellerMode);
  const current = await evaluate(client, readinessExpression, 15000);
  if (!current?.path || !SELLER_HOSTS.has(new URL(current.origin).hostname) || new URL(current.origin).protocol !== 'https:') {
    throw new UserError('Seller Center 发布页状态无法确认，已停止刷新店铺列表');
  }
  if (current.path !== PUBLISHING_PAGE_PATH) return navigateToPublishingPage(client, origin || current.origin, sellerMode);
  const drawer = await evaluate(client, debugUploadDrawerStateExpression(sellerMode));
  if (drawer?.open === true) throw new UserError('当前有视频草稿或上传窗口，已停止刷新以保护草稿');
  await client.call('Page.reload', { ignoreCache:true }, 120000);
  const deadline = Date.now() + 90000;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const state = await evaluate(client, readinessExpression, 5000);
      if (state?.path === PUBLISHING_PAGE_PATH && state.ready && state.profile && state.region) return state;
    } catch (error) { lastError = error; }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new UserError(lastError
    ? 'Seller Center 发布页刷新后仍未就绪，请检查网络和页面状态'
    : 'Seller Center 发布页刷新后店铺切换控件仍未加载');
}

function debugUploadDrawerStateExpression(sellerMode = 'managed') {
  const selfOperated = normalizeSellerMode(sellerMode) === 'self_operated';
  return `(() => {
    const visible=el=>{if(!el)return false;const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0'};
    const preview=document.querySelector('#post-video-preview-placeholder video');
    const genericRoot=${selfOperated ? `[...document.querySelectorAll('.content-arco-drawer-inner,[class*="drawer" i],[role="dialog"],[aria-modal="true"]')].filter(visible).findLast(el=>el.querySelector('input[type="file"]')&&/(?:\\u9009\\u62e9\\u6216\\u62d6\\u653e\\u6587\\u4ef6|\\u4e0a\\u4f20\\u89c6\\u9891|\\u6dfb\\u52a0\\u5546\\u54c1)/.test(el.innerText||''))` : 'null'};
    const inputs=[...document.querySelectorAll('div[modulename="preview_video_uploader"] input[type="file"],div[uploadtext="更换视频"] input[type="file"],div[modulename="first_uploader"] input[type="file"]'),...(genericRoot?[...genericRoot.querySelectorAll('input[type="file"]')]:[])];
    const drawerFor=input=>input?.closest('.content-arco-drawer-inner')||input?.closest('[role="dialog"],[aria-modal="true"],[class*="drawer" i]')||input?.parentElement;
    const input=inputs.find(item=>{const root=drawerFor(item);return root&&visible(root)})||inputs.find(item=>item.files?.length);
    const drawer=preview?.closest('.content-arco-drawer-inner')||input?.closest('.content-arco-drawer-inner')||preview?.closest('[role="dialog"],[aria-modal="true"],[class*="drawer" i]')||drawerFor(input)||genericRoot;
    if(!drawer||!visible(drawer))return {open:false,busy:false};
    const containsUpload=!!preview||!!drawer.querySelector('#post-video-preview-placeholder,input[type="file"]')&&/(?:发布视频|发布内容|Publish video|Post video|上传视频)/i.test(drawer.innerText||'');
    if(!containsUpload)return {open:false,busy:false};
    const busy=[...drawer.querySelectorAll('[aria-busy="true"],[role="progressbar"],[class*="upload-progress" i],[class*="uploading" i],[class*="upload-loading" i]')].some(el=>visible(el)&&!el.closest('.xgplayer'));
    return {open:true,busy};
  })()`;
}

function debugUploadDrawerClosePointExpression(sellerMode = 'managed') {
  const selfOperated = normalizeSellerMode(sellerMode) === 'self_operated';
  return `(() => {
    const visible=el=>{if(!el)return false;const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0'};
    const preview=document.querySelector('#post-video-preview-placeholder video');
    const genericRoot=${selfOperated ? `[...document.querySelectorAll('.content-arco-drawer-inner,[class*="drawer" i],[role="dialog"],[aria-modal="true"]')].filter(visible).findLast(el=>el.querySelector('input[type="file"]')&&/(?:\\u9009\\u62e9\\u6216\\u62d6\\u653e\\u6587\\u4ef6|\\u4e0a\\u4f20\\u89c6\\u9891|\\u6dfb\\u52a0\\u5546\\u54c1)/.test(el.innerText||''))` : 'null'};
    const inputs=[...document.querySelectorAll('div[modulename="preview_video_uploader"] input[type="file"],div[uploadtext="更换视频"] input[type="file"],div[modulename="first_uploader"] input[type="file"]'),...(genericRoot?[...genericRoot.querySelectorAll('input[type="file"]')]:[])];
    const drawerFor=input=>input?.closest('.content-arco-drawer-inner')||input?.closest('[role="dialog"],[aria-modal="true"],[class*="drawer" i]')||input?.parentElement;
    const input=inputs.find(item=>{const root=drawerFor(item);return root&&visible(root)})||inputs.find(item=>item.files?.length);
    const drawer=preview?.closest('.content-arco-drawer-inner')||input?.closest('.content-arco-drawer-inner')||preview?.closest('[role="dialog"],[aria-modal="true"],[class*="drawer" i]')||drawerFor(input)||genericRoot;
    if(!drawer||!visible(drawer))return {ok:false,closed:true};
    const rootRect=drawer.getBoundingClientRect();
    const controls=[...drawer.querySelectorAll('button,[role="button"],[class*="drawer-close-icon" i],[class*="dialog-close-icon" i]')].filter(visible);
    const button=controls.find(el=>{
      const label=(el.getAttribute('aria-label')||el.getAttribute('title')||el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim();
      const cls=(el.className||'').toString();
      const r=el.getBoundingClientRect();
      const inRoot=!el.closest('[role="dialog"],[aria-modal="true"]')||el.closest('[role="dialog"],[aria-modal="true"]')===drawer;
      return inRoot&&(/^(?:close|关闭)$/i.test(label)||/(?:drawer|dialog)[-_ ]?close(?:[-_ ]?icon)?/i.test(cls)||/(?:close|关闭)/i.test(el.querySelector('svg,[class*="close" i]')?.getAttribute('aria-label')||''))
        &&r.top<rootRect.top+100&&r.left>rootRect.left+rootRect.width*.65;
    });
    if(!button&&${selfOperated}) {
      const cancel=controls.find(el=>{
        const label=(el.getAttribute('aria-label')||el.getAttribute('title')||el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim();
        return label==='\\u53d6\\u6d88'&&!!el.closest('.content-arco-drawer-inner');
      });
      if(cancel){const r=cancel.getBoundingClientRect(),x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2),top=document.elementsFromPoint(x,y)[0];if(top&&(top===cancel||cancel.contains(top)))return {ok:true,x,y};return {ok:false,reason:'cancel_button_obscured'};}
    }
    if(!button)return {ok:false,reason:'close_button_not_found'};
    const r=button.getBoundingClientRect(),x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2),top=document.elementsFromPoint(x,y)[0];
    if(!top||!(top===button||button.contains(top)))return {ok:false,reason:'close_button_obscured'};
    return {ok:true,x,y};
  })()`;
}

async function closeDebugUploadWindow(client, sellerMode = 'managed') {
  const state = await evaluate(client, debugUploadDrawerStateExpression(sellerMode));
  if (state?.open !== true) return {closed:true,already_closed:true};
  if (state.busy === true) throw new UserError('debug_cleanup_upload_busy');
  const expression = debugUploadDrawerClosePointExpression(sellerMode);
  const point = await evaluate(client, expression);
  if (point?.closed === true) return {closed:true,already_closed:true};
  if (!point?.ok || !await clickAt(client, point, expression)) throw new UserError(`debug_cleanup_${point?.reason||'close_failed'}`);
  await waitFor(client, debugUploadDrawerStateExpression(sellerMode), value => value?.open === false, {
    timeoutMs:15000, intervalMs:200, label:'调试发布窗口关闭',
  });
  return {closed:true,already_closed:false};
}

async function clickDialogActionSafely(client, dialogHint, actionText) {
  const expression = `(() => {
    const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'};
    const hint=${JSON.stringify(dialogHint)}, label=${JSON.stringify(actionText)};
    // Seller Center can nest the product picker above the publish drawer. The
    // first matching dialog is often the parent drawer (which also contains
    // the picker's text); only act on the topmost owned dialog to avoid the
    // picker-dismiss step accidentally closing the whole draft.
    const dialog=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].filter(el=>visible(el) && ((el.className||'').toString().includes(hint) || (el.innerText||'').includes(hint))).at(-1);
    if (!dialog) return {ok:true,absent:true};
    const button=[...dialog.querySelectorAll('button')].find(el=>visible(el) && (el.innerText||el.textContent||'').trim()===label);
    if (!button) return {ok:false,reason:'dialog_action_not_found'};
    const r=button.getBoundingClientRect(),x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2),top=document.elementsFromPoint(x,y)[0];
    if (!top || !(button===top || button.contains(top))) return {ok:false,reason:'overlay_intercepts'};
    return {ok:true,x,y};
  })()`;
  const point = await evaluate(client, expression);
  if (!point?.ok || point.absent) return point;
  return await clickAt(client, point, expression) || {ok:false,reason:'target_changed'};
}

async function dismissOwnedDialog(client, dialogHint) {
  const result = await clickDialogActionSafely(client, dialogHint, '取消');
  if (result?.absent) return true;
  if (!result?.ok && !['target_changed','overlay_intercepts'].includes(result.reason)) return false;
  const ownedDialogOnTopExpression = `(() => {
    const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0'};
    const dialogs=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].filter(visible);
    const top=dialogs.at(-1);
    return !!top&&((top.className||'').toString().includes(${JSON.stringify(dialogHint)})||(top.innerText||'').includes(${JSON.stringify(dialogHint)}));
  })()`;
  const closedExpression = `(() => {
    // Keep waiting through opacity-zero exit frames: later form readers may
    // still find this portal until its geometry is removed/hidden.
    const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'};
    return ![...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].some(el=>visible(el)&&((el.className||'').toString().includes(${JSON.stringify(dialogHint)})||(el.innerText||'').includes(${JSON.stringify(dialogHint)})));
  })()`;
  if (result?.ok) {
    try {
      await waitFor(client, closedExpression, value => value === true, { timeoutMs:1200, intervalMs:100, label:'弹窗关闭' });
      return true;
    } catch {}
  }
  // The owned picker has no commit action in the fallback path. Escape is safe
  // only while that picker is still the topmost visible dialog.
  try {
    if (await evaluate(client, ownedDialogOnTopExpression) !== true) return false;
    await client.call('Input.dispatchKeyEvent', { type:'keyDown', key:'Escape', code:'Escape', windowsVirtualKeyCode:27 });
    await client.call('Input.dispatchKeyEvent', { type:'keyUp', key:'Escape', code:'Escape', windowsVirtualKeyCode:27 });
    await waitFor(client, closedExpression, value => value === true, { timeoutMs:1800, intervalMs:100, label:'彈窗關閉' });
    return true;
  } catch { return false; }
}

async function dismissCoverEditor(client) {
  const visibleModalExpression = `[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="EditCoverModal"]')].some(el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return (el.className||'').toString().includes('EditCoverModal')&&r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'})`;
  const openExpression = `(() => ${visibleModalExpression})()`;
  const closedExpression = `(() => !(${visibleModalExpression}))()`;
  const open = await evaluate(client, openExpression);
  if (!open) return true;
  // TikTok renders the cover editor close control as an icon span
  // (aria-label="Close"), not a text button. Click it inside the owned modal
  // and verify the modal has actually disappeared before continuing.
  const closeIcon = await clickSelectorSafely(client, '[class*="EditCoverModal"] .content-arco-modal-close-icon');
  if (closeIcon?.ok) {
    try {
      await waitFor(client, closedExpression, value=>value===true, {timeoutMs:15000,intervalMs:150,label:'cover editor close'});
      return true;
    } catch {}
  }
  const canceled = await clickDialogActionSafely(client, 'EditCoverModal', '取消');
  if (canceled?.ok && !canceled.absent) {
    try {
      await waitFor(client, closedExpression, value=>value===true, {timeoutMs:10000,intervalMs:150,label:'封面编辑器关闭'});
      return true;
    } catch {}
  }
  await client.call('Input.dispatchKeyEvent', { type:'keyDown', key:'Escape', code:'Escape', windowsVirtualKeyCode:27 });
  await client.call('Input.dispatchKeyEvent', { type:'keyUp', key:'Escape', code:'Escape', windowsVirtualKeyCode:27 });
  try {
    await waitFor(client, closedExpression, value=>value===true, {timeoutMs:15000,intervalMs:150,label:'封面编辑器关闭'});
    return true;
  } catch { return false; }
}

async function clickCoverUploadTab(client) {
  const expression = `(() => {
    const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&s.pointerEvents!=='none'};
    const dialogs=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="EditCoverModal"]')].filter(visible);
    const modal=dialogs.find(el=>String(el.className).includes('EditCoverModal'))
      || dialogs.find(el=>el.querySelector('.cropper-view-box,input[type="file"]')
        && /(?:\u5c01\u9762|\u4e0a\u4f20|cover|upload)/i.test(el.innerText||el.textContent||''));
    if(!modal)return {ok:false,reason:'cover_modal_not_found'};
    // The current Content Center build uses Content Arco tab headers without
    // a WAI-ARIA role. Keep the role selector for older builds and add the
    // stable class used by the current cover editor.
    const tabs=[...modal.querySelectorAll('[role="tab"],.content-arco-tabs-header-title,[data-tid*="upload" i],button')].filter(visible);
    const upload=tabs.find(tab=>/(?:\u4e0a\u4f20|upload|cover)/i.test(tab.innerText||tab.textContent||''));
    if(!upload)return {ok:false,reason:'cover_upload_tab_not_found'};
    if(upload.getAttribute('aria-selected')==='true' || upload.classList.contains('content-arco-tabs-header-title-active'))return {ok:true,already_selected:true};
    upload.scrollIntoView({block:'center',inline:'nearest'});
    const r=upload.getBoundingClientRect(),points=[[0.5,0.32],[0.25,0.5],[0.75,0.5],[0.5,0.72],[0.5,0.5]];
    for(const [fx,fy] of points){
      const x=Math.round(r.left+r.width*fx),y=Math.round(r.top+r.height*fy),top=document.elementsFromPoint(x,y)[0];
      if(top&&(upload===top||upload.contains(top)))return {ok:true,x,y};
    }
    return {ok:false,reason:'overlay_intercepts'};
  })()`;
  // The modal animates into place and its headers can be visible before they
  // receive pointer events. Wait for a hit-tested point; a single failed
  // sample during entry otherwise leaves a healthy draft blocked.
  let point;
  try {
    // The cover modal moves vertically during its entry transition. Require
    // two consecutive hit-tested samples at the same coordinates before the
    // click so a moving target cannot exhaust clickAt's retry window.
    let previous='';
    point=(await waitFor(client,expression,value=>{
      if(value?.already_selected===true)return true;
      if(value?.ok!==true)return false;
      const current=`${value.x},${value.y}`;
      const stable=current===previous;
      previous=current;
      return stable;
    },{timeoutMs:10000,intervalMs:150,label:'cover upload tab readiness'})).value;
  } catch {
    return {ok:false,reason:'cover_upload_tab_readiness_timeout'};
  }
  if(!point?.ok)return point;
  if(point.already_selected)return point;
  const clicked=await clickAt(client,point,expression) || {ok:false,reason:'target_changed'};
  if(!clicked?.ok)return clicked;
  try {
      const selected=await waitFor(client,`(() => {
      const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&s.pointerEvents!=='none'};
      const dialogs=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="EditCoverModal"]')].filter(visible);
      const modal=dialogs.find(el=>String(el.className).includes('EditCoverModal'))
        || dialogs.find(el=>el.querySelector('.cropper-view-box,input[type="file"]')&&/(?:\u4e0a\u4f20|cover|upload)/i.test(el.innerText||el.textContent||''));
      const tabs=[...(modal?.querySelectorAll('[role="tab"],.content-arco-tabs-header-title')||[])].filter(visible);
      const upload=tabs.find(tab=>/(?:\u4e0a\u4f20|upload)/i.test(tab.innerText||tab.textContent||''));
      return !!upload&&(upload.getAttribute('aria-selected')==='true'||upload.classList.contains('content-arco-tabs-header-title-active'));
    })()`,state=>state===true,{timeoutMs:10000,intervalMs:150,label:'cover upload tab selection'});
    return {...clicked,selection_verified:true,selected:true};
  } catch {
    return {ok:false,reason:'cover_upload_tab_selection_unverified'};
  }
}

async function inspectCover(client, coverPath = '') {
  const started = Date.now();
  const initial = await evaluate(client, `(() => document.querySelector('#custom_cover_url_input img')?.getAttribute('src') || '')()`);
  if (!coverPath && initial) {
    return {attempted:true,applied:true,source:'existing_cover_preserved',default_frame_verified:false,editor_checked:false,editor_available:null,custom_upload_available:null,unchanged:true,editor_preview_present:null,current_cover_preserved:true,form_fingerprint:coverSourceFingerprint(initial),elapsed_ms:Date.now()-started};
  }
  const opened = await clickSelectorSafely(client, '#custom_cover_url_input .footer_button');
  if (!opened?.ok) throw new UserError('未能安全打开封面编辑器，已停止操作');
  let completed = false;
  try {
    let editor;
    try {
      editor = await waitFor(client, `(() => {
    const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'};
    const dialog=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="EditCoverModal"]')].find(el=>/EditCoverModal/.test(el.className) && visible(el));
    if (!dialog) return null;
      const preview=dialog.querySelector('.cropper-view-box img[src]');
      const tabs=[...dialog.querySelectorAll('[role="tab"],.content-arco-tabs-header-title')].filter(visible);
      const upload=tabs.find(tab=>/(?:\u4e0a\u4f20|upload)/i.test(tab.innerText||tab.textContent||''));
      const panels=[...dialog.querySelectorAll('.content-arco-tabs-content-item-active,.content-arco-tabs-pane-active,[role="tabpanel"]')].filter(visible);
      const active=panels.find(panel=>panel.classList.contains('content-arco-tabs-content-item-active')||panel.classList.contains('content-arco-tabs-pane-active')) || (panels.length===1?panels[0]:null);
      return {has_default_preview:!!preview,preview_src:preview?.getAttribute('src') || '',upload_accept:active?.querySelector('input[type="file"]')?.accept || '',has_upload_tab:!!upload,upload_tab_selected:!!upload&&(upload.getAttribute('aria-selected')==='true'||upload.classList.contains('content-arco-tabs-header-title-active'))};
      })()`, state => !!state, { timeoutMs:15000, intervalMs:150, label:'封面编辑器' });
    } catch (error) {
      if (coverPath) throw error;
      if (!await dismissCoverEditor(client)) throw new UserError('封面编辑器仍在加载且未能安全关闭，已停止后续操作');
      const current = await evaluate(client, `(() => document.querySelector('#custom_cover_url_input img')?.getAttribute('src') || '')()`);
      completed = true;
      return {attempted:true,applied:false,source:'video_preview_unavailable',default_frame_verified:false,editor_available:false,loading_timeout:true,unchanged:true,current_cover_preserved:isExistingCoverPreserved(initial,current),error:'cover_preview_unavailable',elapsed_ms:8000};
    }
    if (coverPath) {
      let tab;
      for(let attempt=0;attempt<6;attempt++){
        tab=await clickCoverUploadTab(client);
        if(tab?.ok)break;
        await new Promise(resolve=>setTimeout(resolve,350));
      }
      if (!tab?.ok) throw new UserError('Unable to safely select the cover upload tab ('+String(tab?.reason||'unconfirmed')+'); operation stopped');
      await waitFor(client, `(() => {
        const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'};
        const modal=[...document.querySelectorAll('[class*="EditCoverModal"]')].find(visible);
        const tabs=[...(modal?.querySelectorAll('[role="tab"],.content-arco-tabs-header-title')||[])].filter(visible);
        const upload=tabs.find(tab=>/(?:\u4e0a\u4f20|upload)/i.test(tab.innerText||tab.textContent||''));
        return !!upload&&(upload.getAttribute('aria-selected')==='true'||upload.classList.contains('content-arco-tabs-header-title-active'));
      })()`, state => state === true, { timeoutMs:5000, intervalMs:150, label:'cover upload tab' });
      await waitFor(client,coverInputInventoryExpression,inputs=>Array.isArray(inputs)&&inputs.length===1&&/image\/(?:png|jpeg|jpg|\*)/i.test(inputs[0].accept),{timeoutMs:8000,intervalMs:120,label:'活动封面页签上传框'});
      const cover = await setFile(client, coverPath, /image\/(?:png|jpeg|webp|\*)|\\.jpe?g|\\.png|\\.webp/i, coverInputInventoryExpression);
      if (!cover.attempted || !cover.selection_verified) throw new UserError(`cover_upload_unverified: 封面图片未能载入裁剪器，已停止操作（${cover.reason || (cover.attempted ? 'selection_unverified' : 'input_unavailable')}）`);
      const selectionStarted = Date.now();
      const preview = await waitFor(client, `(() => {
        const dialog=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="EditCoverModal"]')].find(el=>String(el.className).includes('EditCoverModal')&&el.getBoundingClientRect().width>0);
        const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0'};
        const panels=[...(dialog?.querySelectorAll('.content-arco-tabs-content-item,.content-arco-tabs-pane,[role="tabpanel"]')||[])];
        const panel=panels.find(el=>visible(el)&&(el.classList.contains('content-arco-tabs-content-item-active')||el.classList.contains('content-arco-tabs-pane-active')))
          || (panels.filter(el=>visible(el)&&el.getAttribute('aria-hidden')==='false').length===1?panels.find(el=>visible(el)&&el.getAttribute('aria-hidden')==='false'):null);
        if(!panel)return '';
        const img=panel?.querySelector('.cropper-view-box img[src]');
        return img?.complete&&img.naturalWidth>0 ? img.getAttribute('src')||'' : '';
      })()`, value => coverPreviewReadyAfterSelection({
        // A changed, decoded crop preview is an independent signal that the
        // selected file reached the editor. It covers builds that consume the
        // file input before exposing a reliable change event. If the initial
        // preview was empty, direct selection evidence is still required.
        selectionVerified: cover.selection_verified || (!!editor.value.preview_src && isNewCoverApplied(editor.value.preview_src, value)),
        initialSrc: editor.value.preview_src,
        previewSrc: value,
        previewDecoded: !!value,
        stableMs: Date.now() - selectionStarted,
      }), { timeoutMs:15000, intervalMs:200, label:'封面裁剪预览' });
      const confirmed = await clickSelectorSafely(client, '[class*="EditCoverModal"] [role="tabpanel"]:not([aria-hidden="true"]) button.content-arco-btn-primary,[class*="EditCoverModal"] .content-arco-tabs-content-item-active button.content-arco-btn-primary,[class*="EditCoverModal"] .content-arco-tabs-pane:not([aria-hidden="true"]) button.content-arco-btn-primary', '确认');
      if (!confirmed?.ok) throw new UserError('cover_apply_unverified: 未能安全确认封面预览，已停止操作');
      await waitFor(client, `(() => ![...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="EditCoverModal"]')].some(el=>{
        const r=el.getBoundingClientRect(),s=getComputedStyle(el);
        return String(el.className).includes('EditCoverModal')&&r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';
       }))()`, value=>value===true, {timeoutMs:15000,intervalMs:150,label:'封面编辑器退出'});
      const previewSelectionVerified = cover.selection_verified || (!!editor.value.preview_src && isNewCoverApplied(editor.value.preview_src, preview.value));
      const applied = await waitFor(client, coverImageStateExpression,
        // TikTok may keep the same CDN URL when the selected cover is already
        // the current cover. In that case, the fresh file-selection event and
        // changed, decoded crop preview prove this exact selection was applied.
        state => coverFormAppliedAfterSelection({
          selectionVerified: previewSelectionVerified,
          cropPreviewVerified: !!preview.value,
          formImageReady: state?.ready === true,
          initialSrc: initial,
          currentSrc: state?.src,
        }),
        { timeoutMs:15000, intervalMs:150, label:'新封面回读及解码' });
      completed = true;
      return {attempted:true,applied:true,file_name_visible:cover.file_name_visible,selection_verified:previewSelectionVerified,
        source:'custom_image',preview_changed:isNewCoverApplied(editor.value.preview_src,preview.value),crop_preview_decoded:true,
        form_image_ready:applied.value.ready,form_source_changed:isNewCoverApplied(initial,applied.value.src),
        form_fingerprint:coverSourceFingerprint(applied.value.src),requested_fingerprint:coverAssetFingerprint(coverPath),
        elapsed_ms:editor.elapsed_ms+preview.elapsed_ms+applied.elapsed_ms};
    }
    if (!await dismissCoverEditor(client)) throw new UserError('cover_editor_close_unverified: 未能安全关闭封面预览，已停止操作');
    const current = await evaluate(client, `(() => document.querySelector('#custom_cover_url_input img')?.getAttribute('src') || '')()`);
    const applied = isExistingCoverPreserved(initial, current);
    completed = true;
    return {attempted:true,applied,source:'existing_cover_preserved',default_frame_verified:false,editor_available:true,custom_upload_available:!!editor.value.upload_accept,unchanged:true,editor_preview_present:!!editor.value.preview_src,current_cover_preserved:applied,form_fingerprint:coverSourceFingerprint(current),elapsed_ms:editor.elapsed_ms};
  } finally {
    if (!completed && !await dismissCoverEditor(client)) throw new UserError('封面编辑器未能确认关闭，已停止准备');
  }
}

function scrollProductButtonExpression() {
  return [
    '(() => {',
    "const button=[...document.querySelectorAll('button')].find(el=>(el.innerText||el.textContent||'').trim()==='添加商品');",
    'if(!button)return false;',
    "button.scrollIntoView({block:'center',inline:'nearest'});",
    'return true;',
    '})()',
  ].join('');
}

function validateProductId(value) {
  if (typeof value !== 'string' || !/^\d{19}$/.test(value.trim())) {
    throw new UserError('商品 ID 必须是完整的 19 位数字文本');
  }
  return value.trim();
}

function productSearchReadyExpression(selector) {
  return `(() => { const input=document.querySelector(${JSON.stringify(selector)}),r=input?.getBoundingClientRect(),s=input&&getComputedStyle(input); return !!input&&!!r&&r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'; })()`;
}

const selectedProductExpression = `(() => {
  const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'};
  const section=[...document.querySelectorAll('[title]')].find(el=>el.getAttribute('title')==='商品'&&visible(el));
  const root=section?.closest('.content-arco-collapse-item');
  const text=(root?.innerText||'').replace(/\\s+/g,' ').trim();
  const ids=[...new Set(text.match(/(?<!\\d)\\d{19}(?!\\d)/g)||[])];
  const picker=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="EditCoverModal"]')].some(el=>visible(el)&&(el.innerText||'').includes('选择商品'));
  const buttons=[...(root?.querySelectorAll('button')||[])].filter(visible);
  return {section_found:!!root,ids,text,picker_open:picker,editable:buttons.some(el=>(el.innerText||'').trim()==='编辑'),add_available:buttons.some(el=>(el.innerText||'').trim()==='添加商品')};
})()`;

function productMatches(state, id) {
  return /^\d{19}$/.test(id || '') && state?.section_found === true && state.picker_open === false
    && state.editable === true && state.ids?.length === 1 && state.ids[0] === id;
}

async function openProductPicker(client) {
  const actionExpression = `(() => {
    const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'};
    document.querySelectorAll('[data-znp-product-action]').forEach(el=>el.removeAttribute('data-znp-product-action'));
    const s=[...document.querySelectorAll('[title]')].find(el=>el.getAttribute('title')==='商品'&&el.getBoundingClientRect().width>0);
    const root=s?.closest('.content-arco-collapse-item');
    const buttons=[...(root?.querySelectorAll('button')||[])].filter(el=>visible(el)&&!el.disabled&&el.getAttribute('aria-disabled')!=='true');
    const b=buttons.find(el=>(el.innerText||'').trim()==='编辑')||buttons.find(el=>(el.innerText||'').trim()==='添加商品');
    if(!b)return ''; b.scrollIntoView({block:'center'}); b.setAttribute('data-znp-product-action','1'); return b.innerText.trim();
  })()`;
  // Scope to the product section, so another section's 编辑 cannot be clicked.
  const scoped = '[data-znp-product-action]';
  let lastReason = 'control_not_found';
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const action = await evaluate(client, actionExpression);
    if (!action) { lastReason = 'product_section_not_ready'; await new Promise(resolve => setTimeout(resolve, 250)); continue; }
    try {
      const opened = await clickSelectorSafely(client, scoped, action);
      if (opened?.ok) return;
      lastReason = opened?.reason || 'product_action_not_clickable';
    } finally {
      await evaluate(client, `document.querySelectorAll('${scoped}').forEach(el=>el.removeAttribute('data-znp-product-action'))`);
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new UserError(`商品入口失败: ${lastReason}`);
}

function watchProductCheck(client) {
  const records = new Map(), off = [];
  let finish;
  const completion = new Promise(resolve => { finish=resolve; });
  off.push(client.on('Network.requestWillBeSent', e => {
    try {
      const url=new URL(e.request?.url);
      if (isProductCheckHost(url.hostname) && e.request.method==='POST'
        && url.pathname==='/api/v1/seller/video_center/post/add_product/check') records.set(e.requestId,{state:'pending',http:null});
    } catch {}
  }));
  off.push(client.on('Network.responseReceived', e => {
    const r=records.get(e.requestId); if(r)r.http=e.response.status;
  }));
  off.push(client.on('Network.loadingFailed', e => {
    const r=records.get(e.requestId); if(r){r.state='failed';finish({...r,ok:false});}
  }));
  off.push(client.on('Network.loadingFinished', async e => {
    const r=records.get(e.requestId); if(!r)return;
    try {
      const body=await client.call('Network.getResponseBody',{requestId:e.requestId},5000);
      const json=JSON.parse(body.base64Encoded?Buffer.from(body.body,'base64').toString('utf8'):body.body);
      const code=json.code??json.status_code;
      r.business_code=['number','string'].includes(typeof code)?String(code).replace(/[^A-Za-z0-9_-]/g,'').slice(0,40):null;
    } catch { r.business_code=null; }
    r.state='finished'; finish({...r,ok:r.http===200&&r.business_code==='0'});
  }));
  return {completion,close:()=>off.forEach(fn=>fn?.())};
}

function isProductCheckHost(host) {
  return SELLER_UPLOAD_HOSTS.has(host) || /^api\d+-normal-[a-z0-9-]+\.tiktokshopglobalselling\.com$/.test(host);
}

async function clickProductSearchSafely(client, selector, { click = clickSelectorSafely, maxAttempts = 20, intervalMs = 150 } = {}) {
  let lastReason = 'control_not_found';
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const result = await click(client, selector);
    if (result?.ok) return result;
    lastReason = result?.reason || 'target_changed';
    if (attempt + 1 < maxAttempts) await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new UserError(`商品搜索框不可操作: ${lastReason}`);
}

async function selectProduct(client, productId) {
  const id=validateProductId(productId), started=Date.now();
  const before=await evaluate(client,selectedProductExpression);
  if(productMatches(before,id)) return {state:'selected',verified:true,product_id:id,reused_existing:true,selection_changed:false,eligibility:'not_rechecked',elapsed_ms:Date.now()-started};
  let completed=false, watcher, timer;
  try {
    await openProductPicker(client);
    const search='[role="dialog"] input[placeholder*="商品"],[role="dialog"] input[placeholder*="ID"],[role="dialog"] input[type="search"]';
    await waitFor(client, productSearchReadyExpression(search), Boolean, {timeoutMs:20000,intervalMs:150,label:'商品搜索框'});
    await clickProductSearchSafely(client,search);
    await client.call('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2});
    await client.call('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2});
    await client.call('Input.insertText',{text:id});
    await client.call('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    await client.call('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    let emptySince=0, sawLoading=false;
    const exact=await waitFor(client, `(() => {
      const input=document.querySelector(${JSON.stringify(search)}),d=input?.closest('[role="dialog"]');
      if(!d)return {query:input?.value,ids:[],empty:false,loading:false};
      const loading=[...d.querySelectorAll('[aria-busy="true"],.content-arco-spin-loading,.content-arco-spin-loading-layer')].some(el=>{const r=el.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(el).visibility!=='hidden'});
      const ids=[...(d.querySelectorAll('tbody input[type="radio"]')||[])].map(el=>String(el.value||'').trim());
      return {query:input?.value,ids,empty:/暂无数据|no data/i.test(d.innerText||''),loading};
    })()`, state=>{
      if(state.query!==id)return false;
      if(state.loading){sawLoading=true;emptySince=0;return false;}
      if(state.ids.length===1&&state.ids[0]===id)return true;
      if(state.empty){if(!emptySince)emptySince=Date.now();return (sawLoading||Date.now()-started>300)&&Date.now()-emptySince>=700;}
      emptySince=0;return false;
    }, {timeoutMs:30000,intervalMs:180,label:'商品 ID 精确搜索'});
    if(exact.value.ids.length!==1||exact.value.ids[0]!==id){
      if(!await dismissOwnedDialog(client,'选择商品'))throw new UserError('未找到目标商品，且商品选择器未能安全关闭');
      completed=true;
      return {state:'not_available',available:false,verified:false,product_id:id,selector_opened:true,selection_changed:false,reason:'当前店铺、国家和账号下未找到该商品 ID',elapsed_ms:Date.now()-started};
    }
    const radio=`[role="dialog"] label:has(input[type="radio"][value="${id}"])`;
    await evaluate(client, `document.querySelector(${JSON.stringify(radio)})?.scrollIntoView({block:'center'})`);
    if(!(await clickSelectorSafely(client,radio))?.ok)throw new UserError('无法选择指定商品');
    const selection=await evaluate(client, `(() => {
      const i=document.querySelector('[role="dialog"] input[type="radio"][value="${id}"]'),d=i?.closest('[role="dialog"]');
      const b=[...(d?.querySelectorAll('button')||[])].find(el=>(el.innerText||'').trim()==='确认');
      return {checked:i?.checked===true,enabled:!!b&&!b.disabled&&b.getAttribute('aria-disabled')!=='true',title:i?.closest('tr')?.querySelectorAll('td')[1]?.innerText.trim()||''};
    })()`);
    if(!selection.checked||!selection.enabled||!selection.title)throw new UserError('商品选择或确认状态未通过核验');
    watcher=watchProductCheck(client);
    await client.call('Network.enable');
    const confirm=await clickDialogActionSafely(client,'选择商品','确认');
    if(!confirm?.ok||confirm.absent)throw new UserError('未能确认商品选择');
    const check=await Promise.race([watcher.completion,new Promise(resolve=>{timer=setTimeout(()=>resolve({ok:false,state:'timeout'}),10000);})]);
    if(!check.ok)throw new UserError(`商品资格检查未通过（${check.state}，HTTP ${check.http||'unknown'}，业务码 ${check.business_code??'unknown'}），请先检查当前挂载状态`);
    const final=await waitFor(client,selectedProductExpression,state=>productMatches(state,id)&&state.text.includes(selection.title.replace(/\s+/g,' ')),{timeoutMs:5000,intervalMs:100,label:'商品挂载回读'});
    completed=true;
    return {state:'selected',verified:true,product_id:id,title:selection.title,selection_changed:true,reused_existing:false,eligibility:'verified',product_check:check,drawer_id_verified:productMatches(final.value,id),elapsed_ms:Date.now()-started};
  } finally {
    clearTimeout(timer); watcher?.close();
    if(!completed && !await dismissOwnedDialog(client,'选择商品'))throw new UserError('商品弹窗未能安全关闭，请检查页面后继续');
  }
}

async function inspectProducts(client) {
  let completed = false;
  try {
    await openProductPicker(client);
    // Clear a previous exact-ID filter through native input events. Otherwise an
    // old unsuccessful search looks like an empty account inventory.
    const search='[role="dialog"] input[placeholder*="商品"],[role="dialog"] input[placeholder*="ID"],[role="dialog"] input[type="search"]';
    await waitFor(client, `!!document.querySelector(${JSON.stringify(search)})`, Boolean, {timeoutMs:5000,label:'商品搜索框'});
    if(await evaluate(client, `!!document.querySelector(${JSON.stringify(search)})?.value`)) {
      if(!(await clickSelectorSafely(client,search))?.ok)throw new UserError('商品搜索框不可操作');
      for(const type of ['keyDown','keyUp'])await client.call('Input.dispatchKeyEvent',{type,key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2});
      for(const type of ['keyDown','keyUp'])await client.call('Input.dispatchKeyEvent',{type,key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});
      for(const type of ['keyDown','keyUp'])await client.call('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    }
    let sawLoading=false, emptySince=0;
    const started=Date.now();
    let state;
    try { state = await waitFor(client, `(() => {
    const dialog=[...document.querySelectorAll('[role="dialog"]')].find(el=>/选择商品/.test(el.innerText||'')&&el.getBoundingClientRect().width>0&&el.getBoundingClientRect().height>0);
    if (!dialog) return {state:'not_open'};
    const empty=/暂无数据|no data/i.test(dialog.innerText||'');
    const loading=[...dialog.querySelectorAll('[aria-busy="true"],.content-arco-spin-loading,.content-arco-spin-loading-layer')].some(el=>el.getBoundingClientRect().width>0&&getComputedStyle(el).visibility!=='hidden');
    const rows=[...dialog.querySelectorAll('tbody tr')].filter(row=>row.querySelector('input[type="radio"]'));
    const candidates=rows.map(row=>({id:String(row.querySelector('input[type="radio"]')?.value||'').trim(),title:(row.querySelectorAll('td')[1]?.innerText||'').trim()})).filter(row=>/^\\d{19}$/.test(row.id));
    return {state:loading?'loading':rows.length?'available':empty?'empty_for_current_context':'unknown',count:rows.length,products:candidates,empty_message:empty?'暂无数据':''};
    })()`, value => {
      if(value.state==='loading')sawLoading=true;
      if(value.state!=='empty_for_current_context')emptySince=0;
      else if(!emptySince)emptySince=Date.now();
      // An initial empty placeholder alone is insufficient evidence. Only an
      // observed load completion plus stable empty UI confirms emptiness.
      return value.state==='available'||(sawLoading&&emptySince&&Date.now()-emptySince>=600);
    }, { timeoutMs:10000, intervalMs:200, label:'商品选择器加载结果' });
    } catch(error) {
      if(!String(error.message).includes('商品选择器加载结果'))throw error;
      state={value:{state:'empty_unconfirmed',count:0},elapsed_ms:Date.now()-started};
    }
    if (!await dismissOwnedDialog(client, '选择商品')) throw new UserError('商品选择器未能确认关闭，已停止准备');
    completed = true;
    return { ...state.value, selector_opened:true, selection_changed:false, elapsed_ms:state.elapsed_ms };
  } finally {
    if (!completed && !await dismissOwnedDialog(client, '选择商品')) throw new UserError('商品选择器未能确认关闭，已停止准备');
  }
}

function uploadRequestKind(request, url) {
  const path = url.pathname.toLowerCase();
  if (SELLER_UPLOAD_HOSTS.has(url.hostname) && request.method === 'GET' && /upload_token|multimedia.*token/.test(path)) return 'upload_token';
  if (SELLER_UPLOAD_HOSTS.has(url.hostname) && path.includes('/multimedia/upload_completion/notify')) return 'completion_notify';
  if (SELLER_UPLOAD_HOSTS.has(url.hostname) && request.method === 'POST' && /\/post\/can_post\/?$/.test(path)) return 'publish_precheck';
  if (request.method === 'POST' && /(upload|chunk|part|media|video)/i.test(path)
    && /(?:^|\.)(?:tiktokcdn|tos|byte|bytedance|volc|cdn)(?:[.-]|$)/i.test(url.hostname)) return 'media_upload';
  return '';
}

function uploadEvidenceSummary(events = []) {
  if (!events.length) return '未观察到 token、媒体上传或完成通知请求';
  return events.map(event => {
    const status = event.state === 'failed'
      ? `${event.status ? `HTTP ${event.status} ` : ''}failed${event.error ? ` (${event.error})` : ''}`
      : event.status ? `HTTP ${event.status}` : event.state || 'pending';
    const business = event.business_status
      ? ` business=${event.business_status}${event.business_code ? `(${event.business_code})` : ''}`
      : '';
    const tokenFields = event.token_fields_present === undefined ? '' : ` token_fields=${event.token_fields_present}`;
    const diagnostic = event.diagnostic ? ` ${event.diagnostic}` : '';
    return `${event.kind} ${event.method} ${event.host}${event.path} ${status}${business}${tokenFields}${diagnostic}`;
  }).join('; ').slice(0, 1200);
}

function summarizeSellerResponse(kind, responseBody) {
  try {
    const raw = String(responseBody?.body || '');
    const text = responseBody?.base64Encoded ? Buffer.from(raw, 'base64').toString('utf8') : raw;
    const json = JSON.parse(text);
    const roots = [json, json?.data, json?.data?.data, json?.result, json?.result?.data]
      .filter(value => value && typeof value === 'object' && !Array.isArray(value));
    const code = roots.map(value => value.code ?? value.status_code ?? value.statusCode)
      .find(value => value !== undefined && value !== null && ['string', 'number'].includes(typeof value));
    const summary = {
      business_status: code === undefined ? 'unknown' : Number(code) === 0 ? 'ok' : 'nonzero',
    };
    if (code !== undefined) summary.business_code = String(code).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    if (kind === 'upload_token') {
      summary.token_fields_present = roots.some(value =>
        ['sts_token', 'session_token', 'access_key_id', 'secret_access_key'].some(key => Object.prototype.hasOwnProperty.call(value, key)));
    }
    return summary;
  } catch {
    return { business_status:'unavailable' };
  }
}

function watchUploadNetwork(client) {
  const pending = new Map();
  const records = [];
  let resolveCompletion;
  const completion = new Promise(resolve => { resolveCompletion = resolve; });
  const recordFor = requestId => pending.get(requestId);
  client.on('Network.requestWillBeSent', event => {
    try {
      const request = event.request || {};
      const url = new URL(request.url || '');
      const kind = uploadRequestKind(request, url);
      if (!kind) return;
      const record = {
        kind, method:String(request.method || ''), host:url.host.slice(0,120), path:url.pathname.slice(0,180),
        state:'started', status:null, error:'',
      };
      records.push(record);
      if (records.length > 20) records.shift();
      pending.set(event.requestId, record);
    } catch {}
  });
  client.on('Network.responseReceived', event => {
    const record = recordFor(event.requestId);
    if (!record) return;
    const status = Number(event.response?.status || 0);
    record.status = status || null;
    record.state = status >= 200 && status < 300 ? 'response_ok' : 'response_error';
    if (record.kind === 'completion_notify' && record.state === 'response_error') {
      resolveCompletion({ ok:false, status, finished:false });
    }
  });
  client.on('Network.loadingFinished', async event => {
    const record = recordFor(event.requestId);
    if (record && record.state === 'response_ok' && ['upload_token', 'publish_precheck'].includes(record.kind)) {
      try {
        const responseBody = await client.call('Network.getResponseBody', { requestId:event.requestId }, 5000);
        Object.assign(record, summarizeSellerResponse(record.kind, responseBody));
      } catch {
        record.business_status = 'unavailable';
      }
    }
    if (record && record.state === 'response_ok') {
      record.state = 'finished';
      if (record.kind === 'completion_notify') resolveCompletion({ ok:true, status:record.status, finished:true });
    }
    pending.delete(event.requestId);
  });
  client.on('Network.loadingFailed', event => {
    const record = recordFor(event.requestId);
    if (!record) return;
    record.state = 'failed';
    record.error = String(event.blockedReason || event.errorText || 'network_failed').replace(/[^A-Za-z0-9_-]/g, '_').slice(0,80);
    if (record.kind === 'completion_notify') resolveCompletion({ ok:false, status:record.status, error:record.error, finished:false });
    pending.delete(event.requestId);
  });
  return { completion, events:() => records.map(record => ({ ...record })) };
}

function existingUploadExpression(videoName, sellerMode = 'managed', selectionVerified = false) {
  const selfOperated = normalizeSellerMode(sellerMode) === 'self_operated';
  return `(() => {
    const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'};
    const genericRoot=${selfOperated ? `[...document.querySelectorAll('.content-arco-drawer-inner,[class*="drawer" i],[role="dialog"],[aria-modal="true"]')].filter(visible).findLast(el=>el.querySelector('input[type="file"]')&&/(?:\\u9009\\u62e9\\u6216\\u62d6\\u653e\\u6587\\u4ef6|\\u4e0a\\u4f20\\u89c6\\u9891|\\u6dfb\\u52a0\\u5546\\u54c1)/.test(el.innerText||''))` : 'null'};
    const selfOperatedForm=${selfOperated ? `[...document.querySelectorAll('[class*="CustomDrawer__ContentPopPostVideoDrawer"]')].filter(visible).at(-1)||null` : 'null'};
    const inputs=[...document.querySelectorAll('div[modulename="preview_video_uploader"] input[type="file"],div[uploadtext="更换视频"] input[type="file"],div[modulename="first_uploader"] input[type="file"]'),...(genericRoot?[...genericRoot.querySelectorAll('input[type="file"]')]:[])];
    const drawerFor=input=>input?.closest('[role="dialog"],[aria-modal="true"]') || input?.closest('.content-arco-drawer-inner,[class*="drawer-content" i]') || input?.parentElement;
    const input=inputs.find(item=>item.files?.length) || inputs.find(item=>{const drawer=drawerFor(item);return drawer&&visible(drawer)}) || inputs[0];
    const drawer=selfOperatedForm||drawerFor(input)||genericRoot;
    const drawer_open=!!drawer&&visible(drawer)&&(!!selfOperatedForm||!!input);
    if (!drawer_open) return {drawer_open:false,file_names:[],has_filename:false,preview_present:false,preview_ready:false,replace_ready:false,busy:false,failed:false,self_operated_form:false};
    const preview=drawer.querySelector('#post-video-preview-placeholder')||drawer, video=preview.querySelector('video');
    const text=drawer.innerText || '';
    const alerts=[...document.querySelectorAll('[role="alert"],[role="dialog"]')].filter(visible).map(el=>el.innerText || '').join(' ');
    const fileNames=inputs.flatMap(item=>[...(item.files || [])].map(file=>file.name));
    const displayedVideoNames=[...text.matchAll(/(?:^|\\s)([^\\s]+\\.(?:mp4|mov|webm))(?=\\s|$)/gi)].map(([,name])=>name);
    const video_names=[...new Set([...fileNames,...displayedVideoNames])];
    const requestedName=${JSON.stringify(videoName || '')};
    const has_filename=requestedName ? (video_names.includes(requestedName) || text.includes(requestedName) || (${selectionVerified}&&!!selfOperatedForm)) : video_names.length > 0;
    const preview_present=!!video?.getAttribute('src');
    const preview_ready=preview_present && Number(video.readyState)>=2 && Number.isFinite(video.duration) && video.duration>0;
    const replace_ready=[...drawer.querySelectorAll('button')].some(button=>visible(button)&&(button.innerText||button.textContent||'').trim()==='更换视频');
    const upload_button_visible=[...drawer.querySelectorAll('button,[role="button"]')].some(button=>visible(button)&&(button.innerText||button.textContent||'').replace(/\\s+/g,'').trim()==='\\u4e0a\\u4f20\\u89c6\\u9891'&&!button.disabled&&button.getAttribute('aria-disabled')!=='true');
    const upload_step=${selfOperated}&&!selfOperatedForm&&/(?:\\u9009\\u62e9\\u6216\\u62d6\\u653e\\u6587\\u4ef6|\\u4e0a\\u4f20\\u89c6\\u9891)/.test(text);
    const busy=[...drawer.querySelectorAll('[aria-busy="true"],[role="progressbar"],[data-tid="m4b_progress"],[class*="upload-progress" i],[class*="uploading" i],[class*="upload-loading" i],.video_loading_box')].some(el=>visible(el)&&!el.closest('.xgplayer'))
      || (!!selfOperatedForm&&/(?:\\u4e0a\\u4f20\\u4e2d|uploading)[^\\n]{0,30}\\d+%/i.test(text));
    const failed=/upload failed|upload error|上传失败|上传错误/i.test(text+' '+alerts);
    return {drawer_open,file_names:fileNames,video_names,has_filename,preview_present,preview_ready,replace_ready,upload_button_visible,upload_step,busy,failed,self_operated_form:!!selfOperatedForm};
  })()`;
}

function selfOperatedUploadButtonExpression(videoName, selectionVerified = false) {
  return `(() => {
    const visible=el=>{if(!el)return false;const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0'};
    const root=[...document.querySelectorAll('.content-arco-drawer-inner,[class*="drawer" i],[role="dialog"],[aria-modal="true"]')]
      .filter(visible).findLast(el=>el.querySelector('input[type="file"]')&&/(?:\\u9009\\u62e9\\u6216\\u62d6\\u653e\\u6587\\u4ef6|\\u4e0a\\u4f20\\u89c6\\u9891)/.test(el.innerText||''));
    if(!root)return {ok:false,reason:'self_upload_drawer_not_found'};
    const name=${JSON.stringify(String(videoName||''))};
    const inputs=[...root.querySelectorAll('input[type="file"]')];
    const selected=inputs.some(input=>[...(input.files||[])].some(file=>file.name===name));
    const visibleName=(root.innerText||'').includes(name);
    if(!selected&&!visibleName&&!${selectionVerified === true})return {ok:false,reason:'selected_video_name_not_visible'};
    const buttons=[...root.querySelectorAll('button,[role="button"]')].filter(button=>visible(button)
      &&(button.innerText||button.textContent||'').replace(/\\s+/g,'').trim()==='\\u4e0a\\u4f20\\u89c6\\u9891'
      &&!button.disabled&&button.getAttribute('aria-disabled')!=='true');
    if(buttons.length!==1)return {ok:false,reason:buttons.length?'ambiguous_upload_button':'upload_button_not_ready'};
    const button=buttons[0],r=button.getBoundingClientRect(),x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2),top=document.elementsFromPoint(x,y)[0];
    if(!top||!(top===button||button.contains(top)))return {ok:false,reason:'upload_button_obscured'};
    return {ok:true,x,y};
  })()`;
}

const currentMarketingAccountExpression = `(() => {
  const section=[...document.querySelectorAll('[title]')].find(el=>el.getAttribute('title')==='发布账号');
  const selected=section?.querySelector('div.cursor-pointer span.truncate')?.textContent?.trim();
  if(selected)return selected;
  const text=document.body.innerText||'';
  const start=text.lastIndexOf('发布账号');
  const end=start<0?-1:text.indexOf('绑定商品',start);
  const accountField=start<0?'':text.slice(start,end<0?start+320:end);
  return accountField.match(/\\buser\\d+\\b/i)?.[0]||null;
})()`;

async function inspectUploadedVideo(client, videoName, uploadNetwork, timeoutMs = 420000, sellerMode = 'managed') {
  const started = Date.now();
  const deadline = started + timeoutMs;
  let networkResult = null;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const state = await evaluate(client, existingUploadExpression(videoName, sellerMode, uploadNetwork.selection_verified === true), Math.min(10000, remaining));
    if (state.failed) return {state:'failed',...state,network_events:uploadNetwork.events(),elapsed_ms:Date.now()-started};
    if (!networkResult) {
      const elapsed = Date.now() - started;
      const intervalMs = Math.min(900, 300 + Math.floor(elapsed / 5000) * 100);
      const next = await Promise.race([
        uploadNetwork.completion.then(value=>({kind:'network',value})),
        new Promise(resolve=>setTimeout(()=>resolve({kind:'poll'}),intervalMs)),
      ]);
      if (next.kind === 'network') networkResult = {settled:true,value:next.value};
    }
    if (networkResult?.settled) {
      const network = networkResult.value;
      if (!network.ok) return {state:'failed',...state,completion_error:network.error || network.status,network_events:uploadNetwork.events(),elapsed_ms:Date.now()-started};
      if (isUploadCompletionConfirmed(network,state,uploadNetwork.selection_verified === true)) return {state:'complete',...state,completion_status:network.status,network_events:uploadNetwork.events(),elapsed_ms:Date.now()-started};
      const sleepMs = Math.min(200, deadline - Date.now());
      if (sleepMs > 0) await new Promise(resolve=>setTimeout(resolve,sleepMs));
    }
    if (isUploadCompletionConfirmed(null,state,uploadNetwork.selection_verified === true)) {
      return {state:'complete',...state,completion_status:null,completion_source:'self_operated_verified_preview',network_events:uploadNetwork.events(),elapsed_ms:Date.now()-started};
    }
  }
  return {state:'timeout',network_events:uploadNetwork.events(),elapsed_ms:Date.now()-started};
}

async function uploadNativeVideo(client, payload) {
  const sellerMode = normalizeSellerMode(payload.seller_mode);
  if (!payload.video_path) throw new UserError('未提供视频文件');
  const videoName = require('node:path').basename(payload.video_path);
  await ensureVideoDrawer(client, sellerMode);
  const existing = await evaluate(client, existingUploadExpression(videoName, sellerMode));
  if (existing.failed) throw new UserError('当前发布抽屉已有上传失败提示；已停止重复注入，请先核查当前草稿状态');
  // Canvas local uploads use an immutable 32-hex asset name. Reuse is safe
  // only when that exact asset is already in the drawer and its preview is
  // ready; ordinary filenames still require an explicit opt-in.
  const reusableStableAsset=canReuseStableLocalMedia(existing,videoName);
  if (((payload.resume_existing_upload === true || isStableLocalMediaName(videoName))
      && canResumeExistingUpload(existing, videoName)) || reusableStableAsset) {
    return {
      state:'complete', reused_existing:true, selection_verified:true, ...existing,
      network_events:[{kind:'existing_upload_reused', method:'', host:'', path:'', state:'complete', diagnostic:reusableStableAsset&&!existing.preview_ready?'matching_stable_asset_visible_idle_preview_not_decoded':'matching_filename_and_ready_preview_verified'}],
      elapsed_ms:0,
    };
  }
  if (existing.file_names.length || existing.has_filename || existing.preview_present || existing.busy) {
    throw new UserError('当前发布抽屉已有视频或上传状态未决；为避免误用同名素材，已停止注入，请先核查并清理当前草稿');
  }
  const inputs = await fileInputs(client, videoInputInventoryExpression(sellerMode));
  if (!inputs.some(item => /video|\\.mp4|\\.mov|\\.webm/i.test(item.accept))) throw new UserError('视频抽屉文件输入框未加载，已停止操作');
  const uploadStarted = Date.now();
  await client.call('Network.enable');
  const uploadNetwork = watchUploadNetwork(client);
  const videoResult = await setFile(client, payload.video_path, /video|\\.mp4|\\.mov|\\.webm/i, videoInputInventoryExpression(sellerMode));
  if (!videoResult.attempted) throw new UserError('没有找到视频文件输入框，已停止操作');
  if (sellerMode === 'self_operated') {
    uploadNetwork.selection_verified = videoResult.selection_verified === true;
    const stateExpression=existingUploadExpression(videoName,sellerMode,videoResult.selection_verified===true);
    let state;
    try {
      state=(await waitFor(client,stateExpression,value=>value?.failed===true
        ||selfOperatedUploadStarted(value,videoResult.selection_verified)
        ||(value?.upload_step===true&&value?.upload_button_visible===true),
      {timeoutMs:15000,intervalMs:150,label:'自运营视频选择结果'})).value;
    } catch { state=await evaluate(client,stateExpression); }
    if(state?.failed===true)throw new UserError('Seller Center 自运营视频上传显示失败；已停止后续操作');
    if(!selfOperatedUploadStarted(state,videoResult.selection_verified)) {
      const expression=selfOperatedUploadButtonExpression(videoName,videoResult.selection_verified);
      const point=await waitFor(client,expression,value=>value?.ok===true,
        {timeoutMs:10000,intervalMs:150,label:'自运营视频上传按钮'});
      if(!await clickAt(client,point.value,expression))throw new UserError('自运营上传按钮状态变化，已停止操作');
    }
  }
  const video = await inspectUploadedVideo(client, videoName, uploadNetwork, 420000, sellerMode);
  video.selection_verified = videoResult.selection_verified;
  if (video.state !== 'complete') {
    video.network_events.push({kind:'upload_state', method:'', host:'', path:'', state:video.state,
      diagnostic:`selection_verified=${video.selection_verified}; filename_visible=${!!video.has_filename}; preview_present=${!!video.preview_present}; preview_ready=${!!video.preview_ready}; busy=${!!video.busy}; failed=${!!video.failed}; elapsed_ms=${video.elapsed_ms}`});
    const failure = video.state === 'failed' ? 'Seller Center 视频上传失败' : '未能确认 Seller Center 视频上传完成';
    throw new UserError(`${failure}，已停止后续操作。上传证据：${uploadEvidenceSummary(video.network_events)}`);
  }
  video.elapsed_ms = Date.now() - uploadStarted;
  return { ...video, reused_existing:false };
}

async function prepareNativeForm(client, pageStatus, payload, { upload = true, selectAccount = true } = {}) {
  const started = Date.now();
  const sellerMode = normalizeSellerMode(payload.seller_mode);
  if (sellerMode !== 'self_operated') await ensureVideoDrawer(client, sellerMode);
  else if (await evaluate(client, accountSelectorOpenExpression())) await closeMarketingAccounts(client);
  const requestedAccount = String(payload.account_id || payload.account || '').trim();
  if (!requestedAccount) throw new UserError('请先选择 TikTok 营销账号');
  if (!payload.video_path) throw new UserError('未提供视频文件');
  const videoName = require('node:path').basename(payload.video_path);
  const uploadStarted = Date.now();
  let video;
  if (upload) video = await uploadNativeVideo(client, payload);
  else {
    const state=await evaluate(client, existingUploadExpression(videoName, sellerMode));
    const verifiedFallback=canUseVerifiedUploadFallback(state, videoName, payload.upload_stage_verified);
    const stableAssetReuse=canReuseStableLocalMedia(state, videoName);
    if (!canResumeExistingUpload(state, videoName) && !stableAssetReuse && !verifiedFallback) throw new UserError('当前视频与抽屉文件名不匹配，或上传状态仍未确认；已停止后续表单修改');
    video={state:'complete',...state,reused_existing:true,audit_fallback_used:verifiedFallback,stable_asset_reused:stableAssetReuse,network_events:[],elapsed_ms:0};
  }
  const uploadElapsed = Date.now() - uploadStarted;

  const accountStarted = Date.now();
  const account = selectAccount
    ? await selectMarketingAccount(client, requestedAccount)
    : {id:requestedAccount,unique_id:requestedAccount,username:requestedAccount,name:requestedAccount,source:'seller_center_current_account',current:true,verified_id:await evaluate(client,currentMarketingAccountExpression)};
  if (account.verified_id !== requestedAccount) throw new UserError('当前发布账号与所选账号不一致；请先单独执行账号选择步骤');
  const accountElapsed = Date.now() - accountStarted;

  const captionStarted = Date.now();
  const rawCaption = String(payload.caption || '');
  const captionParts = normalizeCaptionParts(rawCaption, payload.hashtags || []);
  const canonicalCaption = [captionParts.description, ...captionParts.hashtags].filter(Boolean).join(' ');
  const caption = await fillCaption(client, captionParts.description, captionParts.hashtags);
  caption.normalization_changed = canonicalCaption !== rawCaption;
  if ((captionParts.description || captionParts.hashtags.length) && !caption.verified) {
    throw new UserError(`视频描述或话题标签未能在 Seller Center 中分栏验证写入，已停止准备（${String(caption.reason||'verification_failed').slice(0,80)}）`);
  }
  const captionElapsed = Date.now() - captionStarted;
  const disclosureStarted = Date.now();
  const aiDisclosure = await applyDisclosure(client, 'ai', payload.is_aigc);
  const brandDisclosure = await applyDisclosure(client, 'brand', payload.brand_content_toggle);
  const disclosureElapsed = Date.now() - disclosureStarted;
  const coverStarted = Date.now();
  const requestedCover = !!String(payload.cover_path || '').trim();
  let cover = null;
  const expectedCoverFingerprint=String(payload.expected_cover_fingerprint||'');
  const expectedAssetFingerprint=String(payload.expected_cover_asset_fingerprint||'');
  if(requestedCover&&expectedCoverFingerprint&&expectedAssetFingerprint
    && /^[a-f0-9]{64}$/i.test(expectedCoverFingerprint)&&/^[a-f0-9]{64}$/i.test(expectedAssetFingerprint)){
    const current=await evaluate(client,coverImageStateExpression);
    const currentFingerprint=coverSourceFingerprint(current?.src);
    const currentAssetFingerprint=coverAssetFingerprint(payload.cover_path);
    if(current?.ready===true&&currentFingerprint===expectedCoverFingerprint&&currentAssetFingerprint===expectedAssetFingerprint){
      cover={attempted:false,applied:true,source:'verified_cover_reused',form_fingerprint:currentFingerprint,requested_fingerprint:currentAssetFingerprint,unchanged:true,current_cover_preserved:true};
    }
  }
  if(requestedCover&&!cover){
    const [current,proof]=await Promise.all([
      evaluate(client,coverImageStateExpression),
      evaluate(client,coverSessionProofExpression),
    ]);
    const assetFingerprint=coverAssetFingerprint(payload.cover_path);
    const formFingerprint=coverSourceFingerprint(current?.src);
    if(current?.ready===true&&coverSessionProofMatches(proof,{
      store_id:pageStatus.store_context?.store_id||payload.store_id,
      context_fingerprint:payload.expected_context,
      account_id:requestedAccount,
      video_name:videoName,
      asset_fingerprint:assetFingerprint,
      form_fingerprint:formFingerprint,
    })){
      cover={attempted:false,applied:true,source:'same_task_session_retry',form_fingerprint:formFingerprint,
        requested_fingerprint:assetFingerprint,unchanged:true,current_cover_preserved:true,recovered_from_session_proof:true};
    }
  }
  if(requestedCover&&!cover)cover=await inspectCover(client,payload.cover_path);
  if(!requestedCover) {
    cover={attempted:false,applied:false,skipped:true,source:'task_cover_not_configured',form_fingerprint:'',requested_fingerprint:'',current_cover_preserved:null};
  }
  if(requestedCover&&(!cover.applied||!cover.form_fingerprint||!cover.requested_fingerprint))
    throw new UserError('cover_upload_unverified: 封面未能确认已应用到当前任务的表单');
  if(requestedCover&&cover.applied===true&&cover.form_fingerprint&&cover.requested_fingerprint){
    const proof={schema:1,store_id:pageStatus.store_context?.store_id||payload.store_id,
      context_fingerprint:payload.expected_context,account_id:requestedAccount,video_name:videoName,
      asset_fingerprint:cover.requested_fingerprint,form_fingerprint:cover.form_fingerprint,created_at:Date.now()};
    await evaluate(client,`window.__tkZiniaoCoverProof=${JSON.stringify(proof)};true`);
  }
  const coverElapsed = requestedCover ? Date.now() - coverStarted : 0;
  const productElapsed = 0;
  const product = {state:'not_inspected',selector_opened:false,selection_changed:false,reason:'产品选择需在独立确认步骤完成；表单准备不重复打开产品选择器'};
  const verified = account.verified_id === requestedAccount && video.state === 'complete'
    && (!requestedCover || (cover.applied===true && !!cover.form_fingerprint));
  return {
    stage:verified && aiDisclosure.verified && brandDisclosure.verified ? 'prepared' : 'needs_manual_confirmation',
    page_path:(()=>{try{return new URL(pageStatus.url).pathname;}catch{return '';}})(),
    account, requested_account:requestedAccount, account_match:account.verified_id===requestedAccount, account_permission:'unverified',
    store_context:pageStatus.store_context,
    video:{attempted:!video.reused_existing,reused_existing:!!video.reused_existing,filename_visible:!!video.has_filename,upload_busy:false,upload_state:video.state,upload_completion_status:video.completion_status,network_events:video.network_events,elapsed_ms:video.elapsed_ms},
    cover:{...cover,elapsed_ms:coverElapsed}, product:{...product,elapsed_ms:productElapsed}, caption,
    ai_disclosure:{...aiDisclosure,requested:!!payload.is_aigc},
    brand_disclosure:{...brandDisclosure,requested:!!payload.brand_content_toggle},
    prepared:verified && aiDisclosure.verified && brandDisclosure.verified,
    final_submit_blocked:true,submit_attempted:false,schedule_supported:false,
    timings_ms:{account_selection:accountElapsed,video_upload:uploadElapsed,caption:captionElapsed,cover:coverElapsed,disclosure:disclosureElapsed,product_inspection:productElapsed,total:Date.now()-started},
  };
}

async function auditNativeForm(client, pageStatus, payload = {}) {
  const started = Date.now();
  const requestedAccount = String(payload.account_id || payload.account || '').trim();
  const requestedCover = !!String(payload.cover_path || '').trim();
  const videoName = payload.video_path ? require('node:path').basename(payload.video_path) : '';
  const state = await evaluate(client, existingUploadExpression(videoName, payload.seller_mode));
  const currentAccount = await evaluate(client, currentMarketingAccountExpression);
  const form = await evaluate(client, `(() => {
    const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'};
    const dialogs=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].filter(visible), root=dialogs.at(-1)||document;
    const area=[...root.querySelectorAll('textarea,[contenteditable="true"]')].filter(visible).find(el=>el.tagName==='TEXTAREA'||el.getAttribute('contenteditable')==='true');
    const tagRoot=[...document.querySelectorAll('[data-tid="m4b_input_tag"]')]
      .find(item=>item.querySelector('input.content-arco-input-tag-input'));
    const tags=[...(tagRoot?.querySelectorAll('[data-tid="m4b_tag"]')||[])].map(x=>(x.innerText||x.textContent||'').trim()).filter(Boolean);
    const coverImage=${requestedCover ? "document.querySelector('#custom_cover_url_input img')" : 'null'};
    const cover=coverImage?.getAttribute('src')||'';
    const cover_ready=${requestedCover} && !!cover && coverImage?.complete===true && Number(coverImage?.naturalWidth||0)>0;
    const controls=[...root.querySelectorAll('input[type="checkbox"],[role="checkbox"],[role="switch"]')].filter(visible).map(control=>{
      const holder=control.closest('.content-arco-form-item')||control.closest('label')||control.parentElement;
      const text=(holder?.innerText||holder?.textContent||holder?.parentElement?.innerText||'').replace(/\\s+/g,' ').trim();
      return {text,checked:control.type==='checkbox'?!!control.checked:control.getAttribute('aria-checked')==='true'};
    });
    const addProduct=[...root.querySelectorAll('button')].find(x=>visible(x)&&(x.innerText||x.textContent||'').trim()==='添加商品');
    const productText=(root.innerText||'').match(/[^\\n]*(?:商品|product)[^\\n]*/ig)||[];
    const preview=document.querySelector('#post-video-preview-placeholder video');
    const drawer=preview?.closest('[role="dialog"],[aria-modal="true"],[class*="drawer" i]')||preview?.parentElement;
    const drawerRect=drawer?.getBoundingClientRect(), drawerStyle=drawer?getComputedStyle(drawer):null;
    const drawerVisible=!!drawerRect&&drawerRect.width>0&&drawerRect.height>0&&drawerStyle?.display!=='none'&&drawerStyle?.visibility!=='hidden';
    return {drawer_visible:drawerVisible,description:area?(area.tagName==='TEXTAREA'?area.value:(area.textContent||'')).trim():'',hashtags:tags,cover,cover_ready,controls,add_product_visible:!!addProduct,product_text:productText.slice(0,8)};
  })()`);
  const captionParts=normalizeCaptionParts(payload.caption || '', payload.hashtags || []);
  const expectedTags=captionParts.hashtags;
  const ai=stateFromDisclosure(form.controls, 'ai', payload.is_aigc === true);
  const brand=stateFromDisclosure(form.controls, 'brand', payload.brand_content_toggle === true);
  const coverFingerprint=coverSourceFingerprint(form.cover);
  let coverAsset='';
  if (payload.cover_path) {
    try { coverAsset=coverAssetFingerprint(payload.cover_path); } catch (_) { coverAsset=''; }
  }
  const expectedAssetFingerprint=payload.expected_cover_asset_fingerprint||coverAsset;
  const expectedCoverFingerprint=payload.expected_cover_fingerprint;
  const coverProof=requestedCover?await evaluate(client,coverSessionProofExpression):null;
  const coverProofVerified=form.cover_ready===true&&coverSessionProofMatches(coverProof,{
    store_id:pageStatus.store_context?.store_id||payload.store_id,
    context_fingerprint:payload.expected_context,
    account_id:requestedAccount,
    video_name:videoName,
    asset_fingerprint:coverAsset,
    form_fingerprint:coverFingerprint,
  });
  const coverVerified=requestedCover && form.cover_ready===true && (coverAuditVerified(
    coverFingerprint,
    expectedCoverFingerprint,
    !!payload.cover_path,
    coverAsset,
    expectedAssetFingerprint,
  )||coverProofVerified);
  form.cover_fingerprint=coverFingerprint;
  form.cover_verified=coverVerified;
  const requestedProduct=payload.product_id ? validateProductId(payload.product_id) : '';
  const productState=await evaluate(client,selectedProductExpression);
  const productOptional=payload.product_optional===true||!requestedProduct;
  const productVerified=requestedProduct ? productMatches(productState,requestedProduct) : productOptional;
  const videoVerified=(classifyUploadState(state)==='complete' && (!videoName || state.has_filename))
    || canReuseStableLocalMedia(state, videoName)
    || canUseVerifiedUploadFallback(state, videoName, payload.upload_stage_verified);
  const checks=buildAuditChecks({
    drawer:form.drawer_visible===true,
    account:currentAccount,
    video:videoVerified,
    description:form.description,
    hashtags:form.hashtags,
    cover:!requestedCover||coverVerified,
    ai_disclosure:ai.verified,
    brand_disclosure:brand.verified,
    product_selection:productVerified,
  },{account:requestedAccount,description:captionParts.description,hashtags:expectedTags,product_optional:productOptional,cover_optional:!requestedCover});
  const product={state:requestedProduct?(productVerified?'selected':'not_verified'):(productVerified?(payload.product_skipped?'skipped':'optional'):'not_verified'),verified:productVerified,skipped:payload.product_skipped===true,requested_id:requestedProduct,selected_ids:productState.ids,selected_count:productState.ids?.length??null,eligibility:'not_rechecked',reason:requestedProduct?(productVerified?'当前商品区域与目标 ID 精确一致':'商品 ID 不匹配或选择器未关闭'):(productVerified?(payload.product_skipped?'已确认当前账号无可选商品，按设置跳过':'任务未指定商品，按可选项处理'):'商品区域未能核验')};
  const cover={verified:coverVerified,skipped:!requestedCover,form_fingerprint:requestedCover?coverFingerprint:'',
     requested_fingerprint:requestedCover?coverAsset:'',
    actual_asset_fingerprint:coverAsset,verified_by_session_proof:coverProofVerified};
  return {stage:Object.values(checks).every(Boolean)?'audited':'needs_manual_confirmation',page_path:(()=>{try{return new URL(pageStatus.url).pathname;}catch{return '';}})(),store_context:pageStatus.store_context,current_account:currentAccount,requested_account:requestedAccount,video:{...state,state:classifyUploadState(state),audit_verified:videoVerified,upload_stage_verified:payload.upload_stage_verified===true},form,cover,product,ai_disclosure:ai,brand_disclosure:brand,checks,passed:Object.values(checks).every(Boolean),read_only:true,final_submit_blocked:true,submit_attempted:false,timings_ms:{total:Date.now()-started}};
}

function submitButtonExpression() {
  return `(() => {
    const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0'};
    const text=el=>(el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim();
    const drawerRoots=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="drawer" i]')].filter(visible);
    const buttons=drawerRoots.flatMap(root=>[...root.querySelectorAll('button,[role="button"]')].filter(visible));
    const button=buttons.find(el=>text(el)==='在 TikTok 上发布') || buttons.find(el=>/在 TikTok 上发布/.test(text(el)));
    if(!button)return {ok:false,reason:'publish_entry_not_found'};
    const r=button.getBoundingClientRect(),x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2),top=document.elementsFromPoint(x,y)[0];
    if(!top||!(button===top||button.contains(top)))return {ok:false,reason:'overlay_intercepts'};
    return {ok:true,x,y,label:text(button)};
  })()`;
}

function submitChoiceExpression(withProduct) {
  const labels = withProduct
    ? ['发布', '确认发布', '发布视频']
    : ['直接发布而不添加商品', '不添加商品直接发布', '直接发布'];
  return `(() => {
    const labels=${JSON.stringify(labels)};
    const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0'};
    const text=el=>(el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim();
    const dialogs=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].filter(visible);
    const dialog=dialogs.at(-1);
    if(!dialog)return {ok:false,reason:'publish_choice_dialog_not_found'};
    const button=[...dialog.querySelectorAll('button,[role="button"]')].filter(visible).find(el=>labels.includes(text(el)));
    if(!button)return {ok:false,reason:'publish_choice_not_found',dialog_text:text(dialog).slice(0,500)};
    const r=button.getBoundingClientRect(),x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2),top=document.elementsFromPoint(x,y)[0];
    if(!top||!(button===top||button.contains(top)))return {ok:false,reason:'overlay_intercepts'};
    return {ok:true,x,y,label:text(button)};
  })()`;
}

function submitReadbackExpression() {
  return `(() => {
    const events=window.__tkZiniaoSubmitNoticeState?.events||[];
    const success=events.findLast(item=>item.success===true),failure=events.findLast(item=>item.failure===true);
    return {fresh:!!(success||failure),success:!!success,failure:!!failure,text:(success||failure)?.text||''};
  })()`;
}

function submitNoticeObserverExpression() {
  return `(() => {
    const selector='[role="alert"],[role="status"],[role="dialog"],[class*="toast" i],[class*="message" i]';
    const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0'};
    const text=el=>(el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim();
    const state={events:[],baseline:new Map([...document.querySelectorAll(selector)].map(el=>[el,text(el)])),observer:null};
    const seen=new WeakMap();
    const record=el=>{
      if(!el||!visible(el))return;
      const value=text(el),old=state.baseline.get(el);
      if(!value||(old!==undefined&&old===value)||seen.get(el)===value)return;
      const success=/发布成功|视频已发布|Your video has been posted|posted successfully/i.test(value);
      const failure=/无法提交|网络错误|发布失败|submit failed/i.test(value);
      if(success||failure){seen.set(el,value);state.events.push({success,failure,text:value.slice(0,1000)});}
    };
    const collect=node=>{
      if(node.nodeType===1){if(node.matches(selector))record(node);node.querySelectorAll(selector).forEach(record);}
      else if(node.parentElement)record(node.parentElement.closest(selector));
    };
    state.observer=new MutationObserver(records=>records.forEach(mutation=>{
      mutation.addedNodes.forEach(collect);
      if(mutation.type==='characterData')collect(mutation.target);
    }));
    state.observer.observe(document.body,{subtree:true,childList:true,characterData:true});
    window.__tkZiniaoSubmitNoticeState=state;
    return true;
  })()`;
}

function closeSubmitNoticeObserverExpression() {
  return `(() => {const state=window.__tkZiniaoSubmitNoticeState;state?.observer?.disconnect();delete window.__tkZiniaoSubmitNoticeState;return true})()`;
}

function classifySubmitOutcome(readback, request) {
  const status=Number(request?.status);
  if(readback?.fresh===true&&readback.success===true&&status>=200&&status<300)return 'published';
  if((readback?.fresh===true&&readback.failure===true)||status>=400)return 'failed';
  return 'uncertain';
}

function watchSubmit(client) {
  const records=[];
  const off=[];
  off.push(client.on('Network.requestWillBeSent', event=>{
    try {
      const url=new URL(event.request?.url||'');
      if(event.request?.method==='POST' && /\/api\/v1\/seller\/video_center\/pre_gen_video\/upload_task\/submit$|\/api\/v1\/oec\/content\/seller\/post_video$/.test(url.pathname)) records.push({path:url.pathname,host:url.hostname,request_id:event.requestId,status:null});
    } catch {}
  }));
  off.push(client.on('Network.responseReceived', event=>{const row=records.find(item=>item.request_id===event.requestId);if(row)row.status=event.response?.status??null;}));
  return {records,close:()=>off.forEach(fn=>fn?.())};
}

async function submitNativeForm(client, pageStatus, payload = {}) {
  const started=Date.now(), requestedProduct=payload.product_id ? validateProductId(payload.product_id) : '';
  const preflight=await auditNativeForm(client,pageStatus,{...payload,product_optional:!requestedProduct});
  const checks=preflight.checks||{};
  const ready=Object.entries(checks).every(([key,value])=>key==='product_selection'&&!requestedProduct ? true : value===true);
  if(!ready) throw new UserError('发布前只读核验未通过，未执行最终提交');
  const watcher=watchSubmit(client);
  let attempted=false;
  try {
    await client.call('Network.enable');
    await evaluate(client,submitNoticeObserverExpression());
    const first=await waitFor(client,submitButtonExpression(),state=>state?.ok===true,{timeoutMs:12000,intervalMs:150,label:'最终发布入口'});
    const clicked=await clickAt(client,first.value,submitButtonExpression());
    if(!clicked)throw new UserError('最终发布入口状态变化，未执行提交');
    const choiceExpression=submitChoiceExpression(!!requestedProduct);
    let choice;
    try {
      choice=await waitFor(client,choiceExpression,state=>state?.ok===true||watcher.records.length>0,{timeoutMs:12000,intervalMs:150,label:'最终发布确认'});
    } catch { choice=null; }
    if(choice?.value?.ok===true){
      const choiceClicked=await clickAt(client,choice.value,choiceExpression);
      if(!choiceClicked)throw new UserError('最终发布确认状态变化，未执行提交');
      attempted=true;
    } else if(watcher.records.length){
      // Some account/product states submit from the first publish action.
      attempted=true;
    } else {
      throw new UserError('未识别到安全的最终确认入口，未执行最终提交');
    }
    let readback;
    try { readback=(await waitFor(client,submitReadbackExpression(),state=>state?.fresh===true||watcher.records.some(row=>Number(row.status)>=400),{timeoutMs:30000,intervalMs:250,label:'最终提交结果'})).value; }
    catch { readback=await evaluate(client,submitReadbackExpression()); }
    const request=watcher.records.at(-1);
    const outcome=classifySubmitOutcome(readback,request);
    if(outcome==='published') {
      return {stage:'published',published:true,confirmed:true,submit_attempted:true,final_submit_blocked:false,request:{host:request?.host||'',path:request?.path||'',status:request?.status??null},readback,timings_ms:{total:Date.now()-started}};
    }
    return {stage:outcome==='failed'?'submit_failed':'submit_uncertain',published:false,confirmed:false,submit_attempted:true,final_submit_blocked:false,uncertain:outcome==='uncertain',request:request?{host:request.host,path:request.path,status:request.status}:null,readback,timings_ms:{total:Date.now()-started}};
  } finally {
    watcher.close();
    await evaluate(client,closeSubmitNoticeObserverExpression()).catch(()=>{});
    await client.call('Network.disable').catch(()=>{});
  }
}

function stateFromDisclosure(controls, kind, desired) {
  const terms=kind==='ai'?['ai-generated','ai generated','aigc','ai content','AI 生成的','自动生成','生成的内容']:['branded content','brand content','披露发布内容','品牌'];
  const item=(controls||[]).find(control=>terms.some(term=>String(control.text||'').toLowerCase().includes(term.toLowerCase())));
  return {found:!!item,desired:!!desired,checked:item?.checked ?? null,verified:!!item && item.checked===!!desired};
}

function buildAuditChecks(actual = {}, expected = {}) {
  const tags=Array.isArray(actual.hashtags)?actual.hashtags:[];
  const expectedTags=Array.isArray(expected.hashtags)?expected.hashtags:[];
  return {
    drawer:actual.drawer===true,
    account:!!expected.account && actual.account===expected.account,
    video:actual.video===true,
    description:String(actual.description||'').trim()===String(expected.description||'').trim(),
    hashtags:tags.length===expectedTags.length&&expectedTags.every((tag,index)=>tags[index]===tag),
    cover:expected.cover_optional===true || actual.cover===true,
    ai_disclosure:actual.ai_disclosure===true,
    brand_disclosure:actual.brand_disclosure===true,
    product_selection:expected.product_optional===true || actual.product_selection===true,
  };
}

async function run(mode, payload = {}, deps = {}) {
  const storeId = String(payload.store_id || '').trim();
  const sellerMode = normalizeSellerMode(payload.seller_mode);
  if (storeId && !/^\d{8,30}$/.test(storeId)) throw new UserError('紫鸟店铺环境 ID 无效');
  const { endpoint, pages } = await getTargets(deps.fetch || fetch, deps.endpoint || process.env.ZINIAO_CDP_HTTP, deps.discoverPorts || discoverDebugPorts, storeId);
  const page = pages[0];
  const client = await (deps.connect || connect)(page);
  try {
    if (mode === 'status') {
      const loginRequired = isLoginPath(page.url);
      return {
        state: loginRequired ? 'login_required' : 'connected',
        loggedIn: loginRequired ? false : null,
        authenticated: loginRequired ? false : null,
        cdp_connected: true,
        seller_center_open: true,
        page_ready: null,
        current_account: null,
        current_accounts: [],
        store_context: null,
        account_source: 'marketing_selector_not_read',
        page_path: (() => { try { return new URL(page.url).pathname; } catch { return ''; } })(),
        debugger: endpoint,
      };
    }
    let pageStatus = await evaluate(client, statusExpression, 15000);
    if (mode === 'navigate-publish' && !pageStatus.logged_in) {
      if (isLoginPath(page.url)) throw new UserError('Seller Center 需要先在紫鸟窗口完成登录，然后再启动发布任务');
      try {
        pageStatus = (await waitFor(client, statusExpression, state => state?.logged_in === true, {
          timeoutMs:90000, intervalMs:500, label:'Seller Center 登录与页面加载',
        })).value;
      } catch {
        throw new UserError('Seller Center 页面仍在加载或需要登录；请检查紫鸟窗口后重试');
      }
    }
    if (mode === 'navigate-publish') {
      if (!pageStatus.logged_in) throw new UserError('紫鸟 Seller Center 尚未登录或页面尚未加载完成，请先在紫鸟窗口完成登录');
      const currentPath=(()=>{try{return new URL(pageStatus.url).pathname;}catch{return '';}})();
      if (currentPath!==PUBLISHING_PAGE_PATH) {
        const drawer=await evaluate(client,debugUploadDrawerStateExpression(sellerMode));
        if(drawer?.open===true)throw new UserError('当前有视频草稿或上传窗口，已停止发布页跳转以保护草稿');
      }
      let origin='';try { origin = new URL(pageStatus.url).origin; } catch {}
      await navigateToPublishingPage(client, origin, sellerMode);
    }
    let context = await evaluate(client, nativeContext.contextExpression);
    context.fingerprint = nativeContext.fingerprint(context, page.id);
    context.ready = !!context.fingerprint;
    if (mode === 'navigate-publish') {
      const refreshed = context;
      return {page_path:refreshed.page_path||'',context:refreshed,navigated:true,read_only:true,submit_attempted:false};
    }
    if (payload.expected_context) {
      try { nativeContext.assertExpected(context, payload.expected_context); } catch (error) { throw new UserError(error.message); }
    }
    if (mode === 'context') {
      let shops=null,countries=null;
      try { const result=await evaluate(client,nativeContext.optionsApiExpression('shop')); if(result?.ok)shops=result.options; } catch (_) {}
      if(Array.isArray(context.api_country_options)&&context.api_country_options.length)countries=context.api_country_options;
      else try { const result=await evaluate(client,nativeContext.optionsApiExpression('country')); if(result?.ok)countries=result.options; } catch (_) {}
      const currentShop=String(context.name||''),currentCountry=String(context.country||'');
      shops?.forEach(row=>{row.current=row.key===currentShop;});
      countries?.forEach(row=>{row.current=row.key===currentCountry;});
      return {context,shops,countries,read_only:true,submit_attempted:false};
    }
    if (['list-shops','list-countries','switch-shop','switch-country'].includes(mode)) {
      if (!pageStatus.logged_in) throw new UserError('请先登录 Seller Center');
      const kind=mode.endsWith('shops')||mode.endsWith('shop')?'shop':'country';
      const key=mode.startsWith('switch-')?payload[kind==='shop'?'shop_name':'country_code']:'';
      if(mode.startsWith('switch-') && (typeof key!=='string'||!key.trim()||key.length>150||!payload.expected_context))throw new UserError('请提供精确目标和当前店铺国家标识');
      if (!key) {
        try { const apiOptions=await evaluate(client,nativeContext.optionsApiExpression(kind)); if(apiOptions?.ok&&Array.isArray(apiOptions.options)&&apiOptions.options.length){const currentKey=kind==='shop'?String(context.name||''):String(context.country||'');apiOptions.options.forEach(row=>{row.current=row.key===currentKey;});return {context,options:apiOptions.options,complete:true,selection_changed:false,source:apiOptions.source,read_only:true,submit_attempted:false};} } catch (_) {}
      }
      try { return await nativeContext.operate(client,kind,key,payload.expected_context,page.id,{
        evaluate,waitFor,clickSelectorSafely,clickAt,
        navigateToPublishingPage:(target,origin)=>navigateToPublishingPage(target,origin,sellerMode),
        reloadPublishingPage:(target,origin)=>reloadPublishingPage(target,origin,sellerMode),
      }); } catch(error) { throw new UserError(error.message); }
    }
    if (!pageStatus.logged_in) throw new UserError('紫鸟 Seller Center 尚未登录或页面尚未加载完成，请先在紫鸟窗口完成登录');
    if (mode === 'debug-cleanup') {
      const result = await closeDebugUploadWindow(client, sellerMode);
      return {...result,store_id:storeId,read_only:false,submit_attempted:false,final_submit_blocked:true};
    }
    if (mode === 'inspect-upload') {
      const videoName=payload.video_path ? require('node:path').basename(payload.video_path) : '';
      if(!videoName)throw new UserError('video_path_required');
      const video=await evaluate(client,existingUploadExpression(videoName,sellerMode),45000);
      return {stage:'upload_status',video:{...video,state:classifyUploadState(video)},read_only:true,final_submit_blocked:true,submit_attempted:false};
    }
    if (mode === 'inspect') {
      const composer = await evaluate(client, existingUploadExpression('',sellerMode));
      const composerDom = await evaluate(client, `(() => {
        const input=document.querySelector('div[uploadtext="更换视频"] input[type="file"]');
        const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&Number(s.opacity)!==0};
        const drawer=input?.closest('[role="dialog"],[aria-modal="true"],[class*="drawer" i]');
        const rect=drawer?.getBoundingClientRect();
        return {input_found:!!input,drawer_visible:!!drawer&&visible(drawer),drawer_rect:rect?[Math.round(rect.left),Math.round(rect.top),Math.round(rect.width),Math.round(rect.height)]:null};
      })()`);
      const accountDom = await evaluate(client, `(() => {
        const section=[...document.querySelectorAll('[title]')].find(el=>el.getAttribute('title')==='发布账号');
        const card=section&&[...section.querySelectorAll('div')].find(el=>el.classList.contains('cursor-pointer'));
        const r=card?.getBoundingClientRect();
        return {section_visible:!!section&&r?.width>0&&r?.height>0,card_rect:r?[Math.round(r.left),Math.round(r.top),Math.round(r.width),Math.round(r.height)]:null};
      })()`);
      return {
        page_path: (() => { try { return new URL(pageStatus.url).pathname; } catch { return ''; } })(),
        store_context: pageStatus.store_context,
        current_account: await evaluate(client, currentMarketingAccountExpression),
        account_selector_open: await evaluate(client, accountSelectorOpenExpression()),
        account_selector_target: await evaluate(client, accountSelectorClickExpression()),
        composer,
        composer_dom:composerDom,
        account_dom:accountDom,
        read_only:true,
      };
    }
    if (mode === 'accounts') {
      const uploadState=await evaluate(client,existingUploadExpression('',sellerMode));
      if(!canReadMarketingAccounts(uploadState)) {
        const boundPage=await evaluate(client,boundMarketingAccountsExpression,15000);
        const accounts=parseBoundMarketingAccounts(boundPage,context.name,context.country);
        const boundRegion=String(boundPage?.page_region||'').toUpperCase();
        const expectedRegion=String(context.country||'').toUpperCase();
        if(boundPage?.ok===true && (!boundRegion || !expectedRegion || boundRegion===expectedRegion)) {
          return {accounts,scope:'seller_center_marketing_accounts',source:'seller_center_bound_accounts_dom',complete:true,account_permission:'unverified',store_context:context,page_path:(()=>{try{return new URL(page.url).pathname+new URL(page.url).search;}catch{return '';}})(),read_only:true,submit_attempted:false};
        }
        return {accounts:[],scope:'seller_center_marketing_accounts',complete:false,pending_video_upload:true,store_context:context};
      }
      const coverEditorOpen=await evaluate(client,`[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="EditCoverModal"]')].some(el=>String(el.className).includes('EditCoverModal')&&(()=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'})())`);
      if(coverEditorOpen && !await dismissCoverEditor(client)) throw new UserError('封面编辑器仍打开，无法安全读取账号列表');
      let result;
      try { result=await readMarketingAccounts(client); }
      finally { await closeMarketingAccounts(client); }
      return { accounts:result.accounts, scope:'seller_center_marketing_accounts', source:result.source, complete:true, account_permission:'unverified', store_context:context, page_path:(()=>{try{return new URL(page.url).pathname+new URL(page.url).search;}catch{return '';}})(), read_only:true, submit_attempted:false };
    }
    if (mode === 'all-region-accounts') {
      const result=await evaluate(client,allRegionAccountsExpression,15000);
      if(!result?.ok) return {regions:[],complete:false,source:result?.reason||'not_available',page_path:result?.page_path||'',store_context:context,read_only:true,submit_attempted:false};
      return {...result,store_context:context,read_only:true,submit_attempted:false};
    }
    if (mode === 'select-account') {
      if (sellerMode !== 'self_operated') await ensureVideoDrawer(client,sellerMode);
      const accountId = String(payload.account_id || payload.account || '').trim();
      if (!accountId) throw new UserError('请提供要选择的 TikTok 营销账号');
      const account = await selectMarketingAccount(client, accountId);
      return { account, account_permission:'unverified', final_submit_blocked:true, submit_attempted:false };
    }
    if (mode === 'upload') {
      const video=await uploadNativeVideo(client,payload);
      return {stage:'uploaded',video,final_submit_blocked:true,submit_attempted:false};
    }
    if (mode === 'prepare-form') return await prepareNativeForm(client,pageStatus,payload,{upload:false,selectAccount:false});
    if (['inspect-products','select-product'].includes(mode)) {
      const accountId=String(payload.account_id||payload.account||'').trim();
      const videoName=payload.video_path ? require('node:path').basename(payload.video_path) : '';
      // Selecting the marketing account can recreate the video player for a
      // short time. Poll both pieces of evidence before opening the product
      // picker; a single immediate check made the product window flash closed
      // even though upload and account selection had already succeeded.
      const readinessExpression=`(()=>({state:${existingUploadExpression(videoName,sellerMode)},currentAccount:${currentMarketingAccountExpression}}))()`;
      let readiness;
      try {
        readiness=(await waitFor(client,readinessExpression,value=>canRunProductStage({
          accountId,currentAccount:value?.currentAccount,videoName,state:value?.state,
          uploadStageVerified:payload.upload_stage_verified===true,
        }),{timeoutMs:30000,intervalMs:250,label:'视频与发布账号准备完成'})).value;
      } catch (_) {
        readiness=await evaluate(client,readinessExpression);
      }
      const state=readiness?.state||{};
      const currentAccount=readiness?.currentAccount||null;
      if(!canRunProductStage({accountId,currentAccount,videoName,state,uploadStageVerified:payload.upload_stage_verified===true})) {
        throw new UserError('商品检查需先确认已上传视频及当前发布账号');
      }
      const product=mode==='select-product'?await selectProduct(client,payload.product_id):await inspectProducts(client);
      if(mode==='select-product' && ('caption' in payload || 'hashtags' in payload)) {
        // The native product-confirm flow can reset topic tags. Restore the
        // requested copy after attachment, then independently read it back.
        const parts=normalizeCaptionParts(payload.caption||'',payload.hashtags||[]);
        const copy=await fillCaption(client,parts.description,parts.hashtags);
        if(!copy.verified)throw new UserError('商品已挂载，但文案或话题标签回填未通过核验，请重新填写表单');
        product.copy_restored=true;
      }
      return {product,final_submit_blocked:true,submit_attempted:false};
    }
    if (mode === 'audit') return await auditNativeForm(client,pageStatus,payload);
    if (mode === 'submit') return await submitNativeForm(client,pageStatus,payload);
    if (mode === 'prepare') return await prepareNativeForm(client, pageStatus, payload);
    if (mode === 'resume') return await prepareNativeForm(client, pageStatus, { ...payload, resume_existing_upload:true });
    throw new UserError('不支持的紫鸟 worker 操作');
  } finally {
    client.close();
  }
}

module.exports = {
  contextHelpers:{evaluate,waitFor,clickSelectorSafely,clickAt}, SELLER_HOSTS, UserError, DEBUG_PORT_DISCOVERY_TIMEOUT_MS, parseDebugPorts, discoverDebugPorts, localEndpoint,
  isSellerCenterUrl, isLoginPath, getTargets, safeClickExpression,
  parseMarketingAccountOptions, parseMarketingAccountApiResponse, parseBoundMarketingAccounts, marketingAccountsApiExpression, allRegionAccountsExpression, boundMarketingAccountsExpression, classifyUploadState, canReadMarketingAccounts, canResumeExistingUpload, canReuseStableLocalMedia, canUseVerifiedUploadFallback, canRunProductStage, isStableLocalMediaName, isUploadCompletionConfirmed, isExistingCoverPreserved, clickAt, optionClickExpression, scrollProductButtonExpression,
  normalizeCaption, normalizeCaptionParts, fillCaption, uploadRequestKind, uploadEvidenceSummary, summarizeSellerResponse, watchUploadNetwork, waitFor, applyDisclosure, clickCoverUploadTab, inspectCover, uploadNativeVideo, prepareNativeForm, auditNativeForm, submitNativeForm, submitButtonExpression, submitChoiceExpression, submitReadbackExpression, submitNoticeObserverExpression, closeSubmitNoticeObserverExpression, classifySubmitOutcome, stateFromDisclosure, buildAuditChecks, isNewCoverApplied, coverPreviewReadyAfterSelection, coverFormAppliedAfterSelection, coverSourceFingerprint, coverAssetFingerprint, coverAuditVerified, coverSessionProofMatches, COVER_SESSION_PROOF_TTL_MS, coverSessionProofExpression, run,
  inputInventoryExpression, coverInputInventoryExpression, coverImageStateExpression, videoInputInventoryExpression, videoDrawerReadyExpression, selfOperatedPublishMenuExpression, existingUploadExpression, selfOperatedUploadButtonExpression, setFile, navigateToPublishingPage, reloadPublishingPage, publishingPageReadyExpression,
  debugUploadDrawerStateExpression,debugUploadDrawerClosePointExpression,closeDebugUploadWindow,
  validateProductId,productSearchReadyExpression,clickProductSearchSafely,selectedProductExpression,productMatches,isProductCheckHost,watchProductCheck,selectProduct,inspectProducts,
};

if (require.main === module) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    input += chunk;
    if (input.length > 200000) process.exit(1);
  });
  process.stdin.on('end', async () => {
    try {
      const data = await run(process.argv[2], JSON.parse(input || '{}'));
      emit({ event: 'result', ok: true, data });
    } catch (error) {
      emit({ event: 'result', ok: false, error: error instanceof UserError ? error.message : '紫鸟浏览器操作失败，请检查 Seller Center 页面后重试' });
      process.exitCode = 1;
    }
  });
}
