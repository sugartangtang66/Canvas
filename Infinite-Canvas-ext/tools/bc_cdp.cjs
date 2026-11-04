// Run a UTF-8 JavaScript expression in an existing BC page without exporting cookies.
const fs = require('node:fs');
async function connect(pageMatch = '/posts/scheduler') {
  const origin = process.env.TK_CDP_HTTP || 'http://127.0.0.1:9334';
  const pages = await fetch(`${origin}/json/list`).then(r => r.json());
  const page = pages.find(p => p.type === 'page' && (p.id === pageMatch || p.url.includes(pageMatch)));
  if (!page) throw new Error(`Page not found: ${pageMatch}`);
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  const listeners = new Set();
  socket.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.method) for (const listener of listeners) listener(m);
    const item = pending.get(m.id);
    if (!item) return;
    pending.delete(m.id); clearTimeout(item.timer);
    if (m.error) item.reject(new Error(m.error.message));
    else item.resolve(m.result);
  });
  const call = (method, params = {}, timeoutMs = 15000) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`CDP timeout: ${method}`)); }, timeoutMs);
    pending.set(requestId, { resolve, reject, timer });
    socket.send(JSON.stringify({ id: requestId, method, params }));
  });
  return { call, onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); }, close: () => socket.close() };
}
module.exports = { connect };
if (require.main === module) {
  (async () => {
    const [expressionFile, pageMatch] = process.argv.slice(2);
    if (!expressionFile) throw new Error('Usage: node bc_cdp.cjs <UTF-8-expression.js> [page-url-substring]');
    const client = await connect(pageMatch);
    try {
      const result = await client.call('Runtime.evaluate', {
        expression: fs.readFileSync(expressionFile, 'utf8'), returnByValue: true, awaitPromise: true,
      });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      console.log(JSON.stringify(result.result.value ?? null));
    } finally { client.close(); }
  })().catch(e => { console.error(e.message); process.exitCode = 1; });
}
