const { spawnSync } = require('node:child_process');
const ziniaoWorker = require('../../../tools/ziniao_browser_worker.cjs');

const KNOWN_SUBMIT_PATHS = [
  '/api/v1/oec/content/seller/post_video',
  '/api/v1/seller/video_center/pre_gen_video/upload_task/submit',
];

const READ_ONLY_POST_PATHS = new Set([
  '/api/v1/seller/video_center/post/can_post',
  '/api/v1/seller/video_center/post/add_product/check',
  '/api/v1/seller/video_center/post/title/check',
  '/api/v1/seller/video_center/video_hashtag/get',
  '/api/v1/seller/video_center/product/search',
  '/api/v1/seller/video_center/ai/local_sellers/list',
  '/api/v1/seller/video_center/pre_check_task/config/get',
  '/api/v1/seller/get_subscription_services',
  '/api/ticket/newest_reply',
  '/api/v1/seller/gs_message/check_new_message',
]);
const SELLER_PAGE_HOSTS = new Set([
  'seller.tiktokshopglobalselling.com',
  'seller.us.tiktokshopglobalselling.com',
  'seller.eu.tiktokshopglobalselling.com',
]);
const SELLER_GUARDED_HOSTS = new Set([
  ...SELLER_PAGE_HOSTS,
  'api16-normal-no1a.tiktokshopglobalselling.com',
]);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function findSellerTarget(expectedTargetId, expectedStoreId, expectedRegion) {
  // Ziniao does not expose --remote-debugging-port in every browser build.
  // Reuse the worker's verified per-store listener discovery, then pin the
  // resulting Seller Center target rather than scanning unrelated processes.
  const { endpoint, pages } = await ziniaoWorker.getTargets(
    fetch, undefined, ziniaoWorker.discoverDebugPorts, expectedStoreId,
  );
  const page = pages.find(target => target.type === 'page' && target.id === expectedTargetId);
  if (!page) throw new Error(`Expected one CDP target ${expectedTargetId}; found ${pages.length}`);
  const url = new URL(page.url);
  if (!SELLER_PAGE_HOSTS.has(url.hostname) || url.searchParams.get('shop_region') !== expectedRegion) {
    throw new Error('Pinned CDP target is not on the expected Seller Center region');
  }
  return { port: Number(new URL(endpoint).port), page };
}

function shouldBlockRequest(request) {
  const url = new URL(request.url);
  const isSellerHost = SELLER_GUARDED_HOSTS.has(url.hostname)
    || /^api\d+-normal-[a-z0-9-]+\.tiktokshopglobalselling\.com$/.test(url.hostname);
  const knownSubmit = isSellerHost && request.method === 'POST' && KNOWN_SUBMIT_PATHS.includes(url.pathname);
  const readOnlyPost = isSellerHost && READ_ONLY_POST_PATHS.has(url.pathname);
  return knownSubmit || (isSellerHost && request.method === 'POST' && !readOnlyPost);
}

function verifyBridgeTarget(expectedTargetId, expectedStoreId, expectedRegion) {
  if (process.platform !== 'win32') throw new Error('Bridge store binding verification currently requires Windows');
  const script = 'JSON.stringify({href:location.href})';
  const result = spawnSync('ziniao-cli.cmd', [
    'page', 'exec', '--store-id', expectedStoreId, '--target-id', expectedTargetId,
    '--script', script, '--timeout', '10000',
  ], { encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024, shell: true });
  if (result.status !== 0) throw new Error('Bridge could not verify the pinned store target');
  let response;
  try { response = JSON.parse(String(result.stdout || '').trim()); } catch { throw new Error('Bridge returned an invalid store verification response'); }
  const bridge = response?.data;
  const execution = bridge?.data;
  if (response?.ok !== true || bridge?.storeId !== expectedStoreId || execution?.targetId !== expectedTargetId) {
    throw new Error('Bridge target does not match the expected store');
  }
  let page;
  try { page = JSON.parse(execution.result); } catch { throw new Error('Bridge returned an invalid page context'); }
  const url = new URL(page.href);
  if (!SELLER_PAGE_HOSTS.has(url.hostname) || url.searchParams.get('shop_region') !== expectedRegion) {
    throw new Error('Bridge target is not on the expected Seller Center region');
  }
  return { host: url.hostname, path: url.pathname };
}

function fieldTypes(postData) {
  try {
    const body = JSON.parse(postData || '{}');
    return Object.fromEntries(Object.entries(body).map(([key, value]) => [key,
      Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value,
    ]));
  } catch {
    return { parseError: true, bytes: postData?.length || 0 };
  }
}

async function main() {
  if (typeof WebSocket !== 'function') throw new Error('Node.js 22+ with global WebSocket is required');
  const [expectedTargetId, expectedStoreId, expectedRegion] = process.argv.slice(2);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(expectedTargetId || '') || !/^\d{5,30}$/.test(expectedStoreId || '') || !/^[A-Z]{2}$/.test(expectedRegion || '')) {
    throw new Error('Usage: arm-submit-guard.cjs <verified-target-id> <verified-store-id> <region>');
  }
  const { port, page } = await findSellerTarget(expectedTargetId, expectedStoreId, expectedRegion);
  const bridgePage = verifyBridgeTarget(expectedTargetId, expectedStoreId, expectedRegion);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let nextId = 0;
  const pending = new Map();

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

  ws.addEventListener('message', async event => {
    const data = typeof event.data === 'string' ? event.data : await event.data.text();
    const message = JSON.parse(data);
    if (message.id && pending.has(message.id)) {
      const request = pending.get(message.id);
      if (message.error) request.reject(new Error(message.error.message || `CDP command failed: ${message.error.code || 'unknown'}`));
      else request.resolve(message);
      pending.delete(message.id);
      return;
    }
    if (message.method !== 'Fetch.requestPaused') return;

    const { requestId, request } = message.params;
    const url = new URL(request.url);
    const block = shouldBlockRequest(request);

    if (!block) {
      await send('Fetch.continueRequest', { requestId });
      return;
    }

    console.log('BLOCKED_REQUEST', JSON.stringify({
      method: request.method,
      host: url.host,
      path: url.pathname,
      fields: fieldTypes(request.postData),
    }));
    await send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
  });

  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  const currentPage = await send('Runtime.evaluate', {
    expression: 'JSON.stringify({url:location.href,region:new URL(location.href).searchParams.get("shop_region")})',
    returnByValue: true,
  });
  let current;
  try { current = JSON.parse(currentPage.result.result.value); } catch { throw new Error('Unable to verify current page context after arming'); }
  const currentUrl = new URL(current.url);
  if (currentUrl.hostname !== new URL(page.url).hostname || current.region !== expectedRegion) {
    await send('Fetch.disable');
    throw new Error('Page context changed before guard verification');
  }
  console.log('GUARD_ARMED', JSON.stringify({
    port,
    targetId: expectedTargetId,
    storeId: expectedStoreId,
    region: expectedRegion,
    bridgePage,
    page: currentUrl.pathname,
    knownSubmitPaths: KNOWN_SUBMIT_PATHS,
    unknownPostPolicy: 'block',
  }));

  ws.addEventListener('close', () => process.exit(1), { once: true });
  ws.addEventListener('error', error => console.error('GUARD_CDP_ERROR', error.message));
  while (ws.readyState === WebSocket.OPEN) await wait(60_000);
}

module.exports = { KNOWN_SUBMIT_PATHS, READ_ONLY_POST_PATHS, SELLER_GUARDED_HOSTS, SELLER_PAGE_HOSTS, shouldBlockRequest };

if (require.main === module) {
  main().catch(error => {
    console.error('GUARD_SETUP_FAILED', error.message);
    process.exit(1);
  });
}
