// BC node worker. stdin/stdout carry only business settings and allowlisted progress.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { connect } = require('./bc_cdp.cjs');
const { httpRequest } = require('./bc_api_probe.cjs');
const { upload } = require('./bc_vod_probe.cjs');
const ORIGIN = 'https://business-suite.tiktok.com';
const ROOT = path.resolve(__dirname, '..');
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
class UserError extends Error {}
function browserRecoveryError(error) {
  const detail = String(error?.message || error || '');
  if (/timeout|timed out|target closed|websocket|not connected|ECONN/i.test(detail)) {
    return new UserError('BC 页面响应超时或已关闭，请保持已登录的 BC 上传页打开，刷新页面后再刷新账号');
  }
  return new UserError('BC 登录页面不可用，请在调试浏览器中重新登录 BC，打开上传页后再刷新账号');
}

async function evaluate(client, expression, timeoutMs = 25000) {
  const r = await client.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeoutMs);
  if (r.exceptionDetails) throw new UserError('BC 页面状态不可用，请刷新已登录的 Business Suite 页面');
  return r.result.value;
}
function parseUrl(value) {
  try { return new URL(value); } catch { return null; }
}
function parseBsIdList(searchParams) {
  const values = searchParams.getAll('bs_id_list').flatMap(value => {
    const text = String(value || '').trim();
    if (!text) return [];
    if (text.startsWith('[')) {
      try { return JSON.parse(text).map(String); } catch { return []; }
    }
    return text.split(',');
  });
  return [...new Set(values.map(value => String(value).trim()).filter(Boolean))];
}
function selectAccountRequest(pageUrl, accountUrls, bcUrls = []) {
  const page = parseUrl(pageUrl);
  if (!page || page.origin !== ORIGIN) throw new UserError('Business Suite 页面上下文无效，请重新打开 BC 上传页');
  const samePath = (value, pathname) => {
    const url = parseUrl(value);
    return url && url.origin === ORIGIN && url.pathname === pathname ? url : null;
  };
  const pageBsId = page.searchParams.get('bs_id') || '';
  const bcContexts = bcUrls.map(value => samePath(value, '/bs/bc/list')).filter(Boolean)
    .filter(url => url.searchParams.get('bc_id'));
  const matchingBcContexts = pageBsId
    ? bcContexts.filter(url => url.searchParams.get('bs_id') === pageBsId)
    : [];
  const contextIds = [...new Set((matchingBcContexts.length ? matchingBcContexts : bcContexts)
    .map(url => url.searchParams.get('bc_id')).filter(Boolean))];
  if (contextIds.length > 1) throw new UserError('检测到多个 BC 企业上下文，请只保留目标企业的 Business Suite 上传页后重试');
  const activeBcId = contextIds.length === 1 ? contextIds[0] : '';
  const candidates = accountUrls.map((value, index) => {
    const url = samePath(value, '/bs/account/list');
    if (!url) return null;
    const query = url.searchParams;
    const requestBcId = query.get('bc_id') || '';
    const requestedBsIds = [query.get('bs_id') || '', ...parseBsIdList(query)].filter(Boolean);
    if (!requestedBsIds.length && pageBsId) requestedBsIds.push(pageBsId);
    const matchingContexts = bcContexts.filter(context => requestedBsIds.includes(context.searchParams.get('bs_id') || ''));
    const matchingIds = [...new Set(matchingContexts.map(context => context.searchParams.get('bc_id')).filter(Boolean))];
    const resolvedBcId = requestBcId || (matchingIds.length === 1 ? matchingIds[0] : '');
    return { url, index, resolvedBcId, requestBcId, matchingIds };
  }).filter(item => item && item.resolvedBcId);
  if (!candidates.length) {
    throw new UserError('未找到可与当前 BC 企业匹配的账号列表请求。请在 Business Suite 上传页刷新账号列表后重试');
  }
  const scoped = activeBcId ? candidates.filter(item => item.resolvedBcId === activeBcId) : candidates;
  if (activeBcId && !scoped.length) throw new UserError('账号列表与当前 BC 企业上下文不一致，请在 Business Suite 上传页刷新后重试');
  if (!activeBcId && new Set(scoped.map(item => item.resolvedBcId)).size > 1) {
    throw new UserError('检测到多个 BC 企业账号列表上下文，请在目标 Business Suite 上传页刷新后重试');
  }
  const score = ({ url, index, requestBcId }) => {
    const query = url.searchParams;
    return index + (query.has('scene') ? 100 : 0)
        + (requestBcId ? 500 : 0)
      + (query.has('bs_id') && !query.get('bs_id') ? 200 : 0)
      - (query.get('bs_id') ? 200 : 0)
      - (query.get('bs_id_list') ? 1000 : 0);
  };
  const selected = scoped.sort((a, b) => score(a) - score(b)).at(-1);
  const query = selected.url.searchParams;
  return {
    url: selected.url.href,
    bcId: selected.resolvedBcId,
    context: {
      kind: query.get('bs_id_list') ? 'bs_id_list' : query.get('bs_id') ? 'bs_id' : 'bc_scope',
      hasScene: query.has('scene'),
      bsIdFilter: query.has('bs_id') ? (query.get('bs_id') ? 'specific' : 'empty') : 'absent',
      bsIdListCount: parseBsIdList(query).length,
      hadEmptyBcId: query.has('bc_id') && !selected.requestBcId,
      observedRequestCount: accountUrls.length,
      queryParamNames: [...new Set(query.keys())].sort(),
      matchedCurrentBc: !!activeBcId,
    },
  };
}
function normalizeAccountList(json, bcId, sourcePage, requestContext) {
  if (typeof bcId !== 'string' || !bcId.trim()) throw new UserError('BC 账号列表缺少企业上下文，无法安全关联账号');
  const rows = Array.isArray(json?.account_list) ? json.account_list : null;
  if (!rows) throw new UserError('BC 账号接口响应缺少 account_list 列表，请刷新 Business Suite 上传页后重试');
  const normalized = rows.map(row => {
    const uniqueId = String(row?.unique_id || '').trim();
    const bsId = String(row?.bs_id || '').trim();
    const id = String(row?.id || '').trim();
    return {
      unique_id: uniqueId, bs_id: bsId, bc_id: bcId, id,
      name: String(row?.name || row?.display_name || uniqueId).trim(),
      permission_codes: Array.isArray(row?.permission_codes) ? row.permission_codes.map(String) : [],
    };
  });
  const accounts = normalized.filter(account => account.unique_id && account.bs_id && account.id);
  const identities = accounts.map(account => `${account.bs_id}:${account.unique_id}`);
  const duplicateCount = identities.length - new Set(identities).size;
  const diagnostics = {
    sourcePage,
    requestContext,
    returnedCount: rows.length,
    validCount: accounts.length,
    invalidCount: rows.length - accounts.length,
    duplicateCount,
  };
  if (!rows.length || accounts.length !== rows.length || duplicateCount) {
    throw new UserError(`BC 账号列表校验失败：接口返回 ${rows.length} 条，完整账号 ${accounts.length} 条，无效 ${rows.length - accounts.length} 条，重复 ${duplicateCount} 条。请确认 BC 登录状态及企业范围，再刷新账号列表`);
  }
  return { accounts, diagnostics };
}
async function uploadCover(coverPath, input, sessionContext, request, progress) {
  const stat = fs.statSync(coverPath);
  if (!stat.isFile() || stat.size < 1 || stat.size > 5 * 1024 * 1024) throw new UserError('封面图片大小需在 1 字节至 5 MiB 之间');
  const extension = path.extname(coverPath).toLowerCase();
  if (!['.jpg', '.png'].includes(extension)) throw new UserError('BC 自定义封面仅支持 JPG 或 PNG');
  progress({ stage: 'cover' });
  const mime = extension === '.png' ? 'image/png' : 'image/jpeg';
  const url = new URL('/bs/post/upload/content/', ORIGIN);
  url.search = new URLSearchParams({ bc_id: input.bc_id, bs_id: input.bs_id, content_type: '2' }).toString();
  let response;
  try {
    response = await request(url.href, {
      method: 'POST',
      headers: { ...sessionContext.headers, Origin: ORIGIN, Accept: 'application/json' },
      formFile: coverPath,
      formField: 'file',
      formMime: mime,
      proxy: sessionContext.proxy,
    });
  } catch {
    throw new UserError('封面上传请求失败，请检查图片格式和 BC 登录状态');
  }
  const root = response?.json?.data && typeof response.json.data === 'object' ? response.json.data : response?.json;
  const data = root?.data && typeof root.data === 'object' ? root.data : root;
  const contentKey = typeof data?.cover_uri === 'string' ? data.cover_uri.trim() : '';
  const businessCode = response?.json?.status_code ?? root?.status_code ?? data?.status_code ?? null;
  const status = Number(response?.status);
  if (!Number.isInteger(status) || status < 200 || status >= 300) throw new UserError('BC 封面上传失败，未提交排期');
  if (!contentKey || (businessCode !== null && Number(businessCode) !== 0)) throw new UserError('BC 未返回可用的封面标识，未提交排期');
  progress({ stage: 'cover-uploaded' });
  return { uri: contentKey, httpStatus: status };
}
async function session(deps = {}) {
  const fetchImpl = deps.fetch || fetch;
  const connectPage = deps.connect || connect;
  const requestImpl = deps.httpRequest || httpRequest;
  const accountsOnly = deps.accountsOnly === true;
  let pages;
  try {
    pages = await fetchImpl((process.env.TK_CDP_HTTP || 'http://127.0.0.1:9334') + '/json/list', { signal: AbortSignal.timeout(5000) }).then(r => r.json());
  } catch { throw new UserError('BC 调试浏览器未连接，请启动调试浏览器并登录 BC'); }
  const bcPages = pages.filter(p => p.type === 'page' && parseUrl(p.url)?.origin === ORIGIN);
  const uploadPages = bcPages.filter(p => parseUrl(p.url)?.pathname === '/upload');
  const candidates = uploadPages.length ? uploadPages : bcPages;
  if (!candidates.length) throw new UserError('请在调试浏览器中打开并登录 TikTok Business Suite');
  let client, resources, selectionError;
  for (const candidate of candidates) {
    let c;
    try {
      c = await connectPage(candidate.id);
    } catch {
      // bc_cdp matches a URL substring, not a target id.
      const u = new URL(candidate.url);
      try { c = await connectPage(ORIGIN + u.pathname); } catch { continue; }
    }
    try {
      const found = await evaluate(c, `(() => {
        const names=performance.getEntriesByType('resource').map(x=>x.name);
        const observed=p=>names.filter(x=>{try{const u=new URL(x);return u.origin===location.origin&&u.pathname===p}catch{return false}});
        return {accountRequests:observed('/bs/account/list'),bcRequests:observed('/bs/bc/list'),calendar:observed('/bs/post/scheduler/calendar/'),page:location.href,referer:location.origin+location.pathname};
      })()`);
      const selection = selectAccountRequest(found.page || candidate.url, found.accountRequests || [], found.bcRequests || []);
      client = c;
      resources = { accounts: selection.url, calendar: found.calendar?.at(-1) || '', referer: found.referer,
        page: new URL(found.page || candidate.url).pathname, accountContext: selection.context, bcId: selection.bcId };
      break;
    } catch (error) {
      selectionError = error instanceof UserError ? error : browserRecoveryError(error);
    }
    c.close();
  }
  if (!client) throw (selectionError || new UserError('Please refresh the logged-in Business Suite upload page and retry after the account list loads'));
  try {
    if (accountsOnly) {
      if (!resources.bcId) throw new UserError('BC 企业上下文不可用，请刷新已登录的 Business Suite 页面后重试');
      let response;
      try {
        const { cookies } = await client.call('Network.getCookies', { urls: [ORIGIN + '/'] });
        const headers = { Cookie: cookies.map(x => `${x.name}=${x.value}`).join('; '), Referer: resources.referer, Accept: 'application/json' };
        const proxy = process.env.TK_HTTP_PROXY || 'http://127.0.0.1:10808';
        const proxied = await requestImpl(resources.accounts, { headers, proxy });
        response = { status: proxied.status, json: proxied.json };
      } catch {
        response = await evaluate(client, `(async()=>{try{const r=await fetch(${JSON.stringify(resources.accounts)},{credentials:'include',signal:AbortSignal.timeout(12000)});return {status:r.status,json:await r.json()}}catch(e){return {status:0,error:String(e)}}})()`, 15000);
      }
      if (response?.status === 0) {
        throw browserRecoveryError(response?.error || 'BC account request failed');
      }
      if (response?.status !== 200 || Number(response.json?.status_code) !== 0) {
        const status = Number(response?.status) || 0;
        const code = response?.json?.status_code;
        throw new UserError(`BC 登录已失效或账号接口不可用（HTTP ${status}，业务码 ${code ?? '未知'}），请在调试浏览器中重新登录后刷新账号`);
      }
      const normalized = normalizeAccountList(response.json, resources.bcId, resources.page, resources.accountContext);
      return { client, accounts: normalized.accounts, accountDiagnostics: normalized.diagnostics };
    }
    await client.call('Network.enable');
    let observedHeaders;
    const off = client.onEvent(m => {
      if (m.method === 'Network.requestWillBeSent' && m.params.request.url === resources.accounts) observedHeaders = m.params.request.headers;
    });
    let baseline;
    try {
      baseline = await evaluate(client, `(async()=>{try{const r=await fetch(${JSON.stringify(resources.accounts)},{credentials:'include',signal:AbortSignal.timeout(12000)});return {status:r.status,json:await r.json()}}catch{return {status:0,json:null}}})()`, 5000);
    } catch {} finally { off(); }
    const bcId = resources.bcId;
    if (!bcId) throw new UserError('Missing BC context for the observed account-list request.');
    const { cookies } = await client.call('Network.getCookies', { urls: [ORIGIN + '/'] });
    const headers = { Cookie: cookies.map(x => `${x.name}=${x.value}`).join('; '), Referer: resources.referer, Accept: 'application/json' };
    for (const [key, value] of Object.entries(observedHeaders || {})) {
      if (['x-cthulhu-csrf', 'user-agent'].includes(key.toLowerCase())) headers[key] = value;
    }
    const proxy = process.env.TK_HTTP_PROXY || 'http://127.0.0.1:10808';
    // Reuse the exact account-list context observed in the UI. Removing its
    // business-account selector can return an empty list in BC.
    const get = async requestUrl => {
      let response;
      try { response = await requestImpl(requestUrl, { headers, proxy }); }
      catch { throw new UserError('BC 网络请求失败，请检查代理连接后重试'); }
      if (response.status === 200 && Number(response.json?.status_code) === 5 && new URL(requestUrl).pathname === '/bs/post/scheduler/calendar/') {
        throw new UserError('BC 排期日历拒绝了所选时间（业务码 5：参数无效）。请将时间改到未来 11 天内；本错误发生在上传视频前，未提交排期');
      }
      if (response.status !== 200 || response.json?.status_code !== 0) {
        throw new UserError(`BC 会话或权限校验失败（HTTP ${response.status}，业务码 ${response.json?.status_code ?? '未知'}），请检查登录状态`);
      }
      return response.json;
    };
    // The browser request already carries the active page context and cookies.
    // Reuse its valid response instead of issuing the same account request a
    // second time through the proxy. Other publisher endpoints still use the
    // cookie/header-aware HTTP client below.
    const browserAccounts = baseline?.status === 200 && Number(baseline.json?.status_code) === 0
      ? baseline.json : null;
    const json = browserAccounts || await get(resources.accounts);
    const normalized = normalizeAccountList(json, bcId, resources.page, resources.accountContext);
    return { client, resources, bcId, headers, proxy, get, accounts: normalized.accounts,
      accountDiagnostics: normalized.diagnostics, baseline };
  } catch (e) { client.close(); throw e instanceof UserError ? e : browserRecoveryError(e); }
}

function validate(input, verify = false) {
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(input.task_id || '')) throw new UserError('任务编号无效');
  for (const key of ['account', 'bs_id', 'bc_id']) if (typeof input[key] !== 'string' || !input[key]) throw new UserError('请选择有效的 TK 账号');
  if (typeof input.caption !== 'string' || input.caption.length > 2200) throw new UserError('文案长度不能超过 2200 字符');
  if (typeof input.is_aigc !== 'boolean' || typeof input.brand_content_toggle !== 'boolean') throw new UserError('请明确 AI 内容和品牌内容设置');
  if (input.daily_timezone !== undefined) {
    if (typeof input.daily_timezone !== 'string' || input.daily_timezone.length > 100 ||
      !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+.-]+)*$/.test(input.daily_timezone)) {
      throw new UserError('每日排期时区必须是有效的 IANA 时区，例如 America/Mexico_City');
    }
    try { new Intl.DateTimeFormat('en-US', { timeZone: input.daily_timezone }).format(); }
    catch { throw new UserError('每日排期时区必须是有效的 IANA 时区，例如 America/Mexico_City'); }
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/.test(input.schedule_time_iso || '')) throw new UserError('排期时间必须包含日期、时间和时区');
  const seconds = Math.floor(Date.parse(input.schedule_time_iso) / 1000);
  const nowSeconds = Date.now() / 1000;
  if (!Number.isFinite(seconds) || (!verify && seconds <= nowSeconds + 60)) throw new UserError('请选择至少一分钟之后的排期时间');
  if (!verify && seconds > nowSeconds + 11 * 24 * 60 * 60) throw new UserError('当前 BC 仅支持未来 11 天内的排期，请调整排期时间');
  if (!verify) {
    let stat;
    try { stat = fs.statSync(input.video_path); } catch { throw new UserError('视频文件不存在，请重新选择视频'); }
    if (!stat.isFile() || stat.size < 1 || stat.size > 64 * 1024 * 1024) throw new UserError('当前支持的视频大小为 1 字节至 64 MiB');
  }
  if (!verify && input.cover_path !== undefined && input.cover_path !== null && input.cover_path !== '') {
    if (typeof input.cover_path !== 'string') throw new UserError('封面路径无效');
    let stat;
    try { stat = fs.statSync(input.cover_path); } catch { throw new UserError('封面图片不存在，请重新选择'); }
    if (!stat.isFile() || stat.size < 1 || stat.size > 5 * 1024 * 1024) throw new UserError('封面图片大小需在 1 字节至 5 MiB 之间');
    if (!['.jpg', '.png'].includes(path.extname(input.cover_path).toLowerCase())) throw new UserError('BC 自定义封面仅支持 JPG 或 PNG');
  }
  return seconds;
}
function calendarUrl(s, input, seconds) {
  const url = new URL(s.resources.calendar || '/bs/post/scheduler/calendar/', ORIGIN);
  url.searchParams.set('bc_id', input.bc_id); url.searchParams.set('bs_id', input.bs_id);
  url.searchParams.set('start_time', String(seconds - 86400));
  url.searchParams.set('end_time', String(seconds + 86400));
  if (input.daily_timezone) url.searchParams.set('time_zone', input.daily_timezone);
  else if (!url.searchParams.has('time_zone')) url.searchParams.set('time_zone', 'Asia/Shanghai');
  if (!url.searchParams.has('lang')) url.searchParams.set('lang', 'zh-CN');
  return url.href;
}
function canonicalCaption(value) {
  return String(value).normalize('NFC').replace(/\s+/gu, ' ').trim();
}
function calendarDate(seconds, timeZone) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(seconds * 1000));
}
function entries(json, account, { targetSeconds, timeZone = 'Asia/Shanghai' } = {}) {
  if (!Array.isArray(json?.day_list) || !json.day_list.length) {
    throw new UserError('BC 日历响应缺少日期列表，无法安全判断空位；未重新提交排期');
  }
  const result = [], ids = new Set(), dates = new Set();
  for (const day of json.day_list) {
    if (typeof day?.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day.date) ||
      !Number.isFinite(Date.parse(day.date + 'T00:00:00Z')) ||
      new Date(day.date + 'T00:00:00Z').toISOString().slice(0, 10) !== day.date || dates.has(day.date)) {
      throw new UserError('BC 日历日期无效或重复，无法安全判断空位；未重新提交排期');
    }
    dates.add(day.date);
    const rows = day?.schedule_list === undefined ? [] : day.schedule_list;
    if (!Array.isArray(rows) || !Number.isInteger(day?.total_count) || day.total_count !== rows.length) {
      throw new UserError('BC 日历每日总数与返回条目不一致，无法安全判断空位；未重新提交排期');
    }
    for (const row of rows) {
      const id = typeof row?.id_str === 'string' ? row.id_str.trim() : '';
      const time = Number(row?.schedule_time);
      const author = row?.video?.author?.uniqueId;
      if (!id || ids.has(id) || !Number.isSafeInteger(time) || time <= 0 || (author && author !== account) ||
        calendarDate(time, timeZone) !== day.date) {
        throw new UserError('BC 日历记录缺少有效标识、时间或账号不匹配，无法安全判断空位；未重新提交排期');
      }
      ids.add(id);
      // The endpoint is scoped by bc_id + bs_id. Missing video details still
      // occupy the queried account's slot, but cannot prove video identity.
      result.push({ id, time, account, hasVideoDetails: !!row.video,
        caption: typeof row.video?.desc === 'string' ? row.video.desc : null });
    }
  }
  if (targetSeconds !== undefined && !dates.has(calendarDate(targetSeconds, timeZone))) {
    throw new UserError('BC 日历未覆盖目标日期，无法安全判断空位；未重新提交排期');
  }
  return result;
}
function successfulSubmit(submit) {
  return submit?.attempted === true && submit.httpStatus === 200 &&
    submit.businessStatus === 0 && submit.publishIdReceived === true;
}
function failureDetails(error, stage) {
  const message = String(error?.message || '');
  const curlMatch = message.match(/^HTTP transport failed \(curl exit (\d+)\)$/);
  const diagnostics = {
    category: error instanceof UserError ? 'validation' : curlMatch || /^(?:curl launch failed|HTTP status missing|Binary upload transport failed|Upload timeout|Proxy connection failed|TLS connection failed)$/.test(message) ? 'transport' : 'internal',
    errorName: /^[A-Za-z][A-Za-z0-9]*Error$|^Error$/.test(error?.name || '') ? error.name : 'Error',
    ...(curlMatch ? { curlExit: Number(curlMatch[1]) } : {}),
    locations: [...String(error?.stack || '').matchAll(/(bc_[A-Za-z0-9_]+\.cjs):(\d+):(\d+)/g)]
      .slice(0, 5).map(match => `${match[1]}:${match[2]}:${match[3]}`),
  };
  const phases = { session: '读取会话', checking: '检查日历', uploading: '视频上传',
    submitting: '提交排期', verifying: '回查排期', cover: '封面上传', sts: '读取上传授权',
    apply: '申请 VOD 上传', init: '初始化 VOD 上传', finish: '合并 VOD 分片', commit: '确认 VOD 视频' };
  const phase = phases[stage] || '视频上传';
  return { diagnostics, error: error instanceof UserError ? error.message
    : diagnostics.category === 'transport' ? `BC ${phase}网络传输失败${curlMatch ? `（curl ${curlMatch[1]}）` : ''}；请检查网络后按任务状态处理`
      : `BC ${phase}执行异常，已保留失败阶段和诊断；请检查工作进程记录后处理` };
}
async function run(mode, input, deps = {}) {
  const emitProgress = deps.progress || (row => emit({ event: 'progress', ...row }));
  let lastStage = 'validating';
  const progress = row => { lastStage = row.stage || lastStage; emitProgress(row); };
  const getSession = deps.session || session;
  const uploadVideo = deps.upload || upload;
  const requestImpl = deps.httpRequest || httpRequest;
  const request = (requestUrl, options) => {
    const parsed = parseUrl(requestUrl);
    const action = parsed?.searchParams.get('Action');
    if (action === 'ApplyUploadInner') lastStage = 'apply';
    else if (action === 'CommitUploadInner') lastStage = 'commit';
    else if (['init', 'finish'].includes(parsed?.searchParams.get('phase'))) lastStage = parsed.searchParams.get('phase');
    return requestImpl(requestUrl, options);
  };
  const wait = deps.wait || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  if (mode === 'accounts') {
    const s = await getSession({ accountsOnly: true });
    try { return { accounts: s.accounts, accountDiagnostics: s.accountDiagnostics, publisherConfigured: true, status: 'connected' }; } finally { s.client.close(); }
  }
  if (!['schedule', 'verify'].includes(mode)) throw new UserError('操作类型无效');
  const seconds = validate(input, mode === 'verify');
  const markerDir = deps.markerDir || path.join(ROOT, 'data/publish-jobs');
  fs.mkdirSync(markerDir, { recursive: true });
  const markerFile = path.join(markerDir, `${input.task_id}-attempt.json`);
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify({
    video: input.video_path, account: input.account, bs_id: input.bs_id, bc_id: input.bc_id,
    caption: input.caption, time: seconds, ai: input.is_aigc, brand: input.brand_content_toggle,
    cover: input.cover_path || '',
    ...(input.daily_timezone !== undefined ? { dailyTimezone: input.daily_timezone } : {}),
  })).digest('hex');
  let marker;
  if (fs.existsSync(markerFile)) {
    marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    if (marker.fingerprint !== fingerprint) throw new UserError('任务设置已变化，不能复用原提交编号');
  }
  const recoveringAttempt = !!marker;
  const report = {
    account: input.account, bs_id: input.bs_id, bc_id: input.bc_id,
    scheduleUtc: new Date(seconds * 1000).toISOString(), isAigc: input.is_aigc,
    coverIncluded: !!input.cover_path,
    submit: marker?.submit || { attempted: false }, verification: null,
    timings: { vodStages: [] },
  };
  const started = performance.now();
  const measured = async (name, fn) => {
    const at = performance.now();
    try { return await fn(); } finally { report.timings[name] = Math.round(performance.now() - at); }
  };
  progress({ stage: 'session' });
  let s;
  try {
    s = await measured('sessionMs', () => getSession());
    const account = s.accounts.find(a => a.unique_id === input.account && a.bs_id === input.bs_id && a.bc_id === input.bc_id);
    if (!account || s.bcId !== input.bc_id) throw new UserError('所选账号不在当前 BC 的可用列表中，请刷新账号后重新选择');
    if (mode === 'schedule' && !marker && !account.permission_codes?.includes('016003')) {
      throw new UserError('所选 BC 账号缺少视频发布权限（ContentPost 016003），已在上传前停止；请先在 BC 为该账号授予发布权限');
    }
    const calendar = calendarUrl(s, input, seconds);
    const calendarContext = { targetSeconds: seconds, timeZone: new URL(calendar).searchParams.get('time_zone') };
    const matches = list => list.filter(x => x.time === seconds && x.account === input.account);
    const dailyDate = input.daily_timezone ? calendarDate(seconds, input.daily_timezone) : null;
    const occupiedDay = list => dailyDate && list.some(x => calendarDate(x.time, input.daily_timezone) === dailyDate);
    const dailyConflict = () => {
      const error = new UserError(`该账号在 ${dailyDate}（${input.daily_timezone}）已有排期，已停止新增；请重新获取日历并选择空档日期`);
      error.occupied_day = dailyDate;
      return error;
    };
    progress({ stage: 'checking' });
    const before = entries(await measured('initialCalendarMs', () => s.get(calendar)), input.account, calendarContext);
    const beforeMatches = matches(before);
    if (!marker && mode === 'schedule' && occupiedDay(before)) throw dailyConflict();
    if (!marker && mode === 'schedule' && beforeMatches.length) throw new UserError('该账号在相同时间已有排期，请先在 BC 中核对，未重复提交');
    const beforeIds = new Set(before.map(x => x.id));
    if (!marker && mode === 'schedule') {
      if (!Object.keys(s.headers).some(k => k.toLowerCase() === 'x-cthulhu-csrf')) throw new UserError('未读取到 BC 会话校验信息，请刷新 BC 页面后重试');
      const stsUrl = new URL('/bs/post/sts_token', ORIGIN);
      stsUrl.search = new URLSearchParams({ bc_id: input.bc_id, bs_id: input.bs_id }).toString();
      lastStage = 'sts';
      const sts = await measured('stsMs', () => s.get(stsUrl.href));
      if (!sts.sts_token?.session_token || !account.id) throw new UserError('账号上传授权信息不完整');
      const sessionContext = { proxy: s.proxy, headers: s.headers };
      progress({ stage: 'uploading' });
      let cover = null;
      if (input.cover_path) {
        cover = await measured('coverMs', () => uploadCover(input.cover_path, input, sessionContext, request, progress));
        report.coverUpload = { attempted: true, completed: true, httpStatus: cover.httpStatus, keyReceived: true };
      }
      let lastVodStage = performance.now();
      report.upload = await measured('uploadIncludingSubmitMs', () => uploadVideo({
        file: input.video_path, sts: sts.sts_token, userId: account.id, proxy: s.proxy, httpRequest: request,
        onStage: row => {
          const at = performance.now();
          report.timings.vodStages.push({ stage: row.stage,
            ...(Number.isFinite(row.elapsedMs) ? { requestMs: row.elapsedMs } : {}),
            ...(Number.isFinite(row.prepareMs) ? { prepareMs: row.prepareMs } : {}),
            sincePreviousStageMs: Math.round(at - lastVodStage) });
          lastVodStage = at;
          progress({ stage: row.stage, httpStatus: row.httpStatus });
        },
        onUploaded: async video => {
          const live = entries(await measured('preSubmitCalendarMs', () => s.get(calendar)), input.account, calendarContext);
          if (occupiedDay(live)) throw dailyConflict();
          if (matches(live).length) throw new UserError('上传期间目标时间已出现排期，已停止提交，请先回查日历');
          const submit = { attempted: true, attempts: 1, attemptedAt: new Date().toISOString() };
          marker = { fingerprint, submit };
          // Exclusive durable marker before any network write. No automatic replay.
          fs.writeFileSync(markerFile, JSON.stringify(marker), { flag: 'wx' });
          report.submit = submit;
          progress({ stage: 'submitting' });
          const payload = {
            bc_id: input.bc_id, bs_id: input.bs_id, content_type: 0, do_publish: true,
            caption: input.caption, schedule_time: seconds, is_aigc: input.is_aigc,
            brand_content_toggle: input.brand_content_toggle, video_info: { video_id: video.Vid },
          };
          if (cover) payload.cover_info = { uri: cover.uri };
          try {
            const r = await measured('submitMs', () => request(ORIGIN + '/bs/post/publish/save/', {
              method: 'POST', headers: { ...s.headers, Origin: ORIGIN, 'Content-Type': 'application/json' },
              body: JSON.stringify(payload), proxy: s.proxy,
            }));
            Object.assign(submit, { httpStatus: r.status, businessStatus: r.json?.status_code ?? null, publishIdReceived: !!r.json?.publish_id });
          } catch { submit.transportUncertain = true; }
          fs.writeFileSync(markerFile, JSON.stringify(marker));
        },
      }));
      if (!report.upload.ok) return { ...report, status: 'failed', error: '视频上传失败，未提交排期。请检查视频编码或网络连接' };
    }
    progress({ stage: 'verifying' });
    const verificationStarted = performance.now();
    for (let attempt = 0; attempt < (mode === 'verify' ? 2 : 6); attempt++) {
      if (attempt) await wait(5000);
      try {
        const after = entries(await s.get(calendar), input.account, calendarContext);
        const found = matches(after);
        const captionMatches = found.length === 1 && found[0].caption !== null &&
          canonicalCaption(found[0].caption) === canonicalCaption(input.caption);
        report.verification = { matchingCount: found.length, accountMatches: found.length > 0,
          timeMatches: found.length > 0, captionMatches, submitEvidence: successfulSubmit(report.submit),
          evidenceSource: recoveringAttempt ? 'persisted-attempt' : 'current-submit' };
        report.timings.verificationMs = Math.round(performance.now() - verificationStarted);
        if (!marker?.submit?.attempted) {
          report.verification.recordFound = found.length > 0;
        } else if (successfulSubmit(report.submit) && captionMatches &&
          (mode === 'verify' || beforeMatches.length === 1 || !beforeIds.has(found[0].id))) {
          return { ...report, status: 'confirmed', confirmedAt: new Date().toISOString() };
        }
      } catch { /* Read-only reconciliation may retry; the write never retries. */ }
    }
    return {
      ...report, status: report.submit.attempted ? 'unknown' : 'failed',
      error: report.submit.attempted ? '排期结果尚未确认，请使用“回查结果”核对，勿重复提交' : '未找到本任务的提交记录，请核对 BC 日历',
    };
  } catch (e) {
    const details = failureDetails(e, lastStage);
    if (report.submit.attempted) return { ...report, status: 'unknown', failedStage: lastStage,
      diagnostics: details.diagnostics, error: '排期请求已尝试，请回查结果，勿重复提交' };
    e.failureReport = { ...report, status: 'failed', failedStage: lastStage, ...details,
      ...(e.occupied_day ? { occupied_day: e.occupied_day } : {}) };
    throw e;
  } finally { report.timings.totalMs = Math.round(performance.now() - started); s?.client.close(); }
}
module.exports = { run, session, selectAccountRequest, normalizeAccountList, uploadCover, validate, calendarUrl, entries, canonicalCaption, successfulSubmit, failureDetails, UserError };
if (require.main === module) {
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { text += chunk; if (text.length > 100000) process.exit(1); });
  process.stdin.on('end', async () => {
    try {
      const data = await run(process.argv[2], JSON.parse(text || '{}'));
      emit({ event: 'result', ok: !data.status || !['failed', 'unknown'].includes(data.status), data, ...(data.error ? { error: data.error } : {}) });
    } catch (e) {
      const details = e.failureReport || failureDetails(e, 'validating');
      emit({ event: 'result', ok: false, error: details.error,
        ...(e.failureReport ? { data: e.failureReport } : {}) }); process.exitCode = 1;
    }
  });
}
