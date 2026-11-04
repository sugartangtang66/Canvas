// Independent HTTP probe. Session/STS material is memory-only, never in argv/files/logs.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { connect } = require('./bc_cdp.cjs');
const ORIGIN = 'https://business-suite.tiktok.com';

function configQuote(s) {
  s = String(s);
  if (/[\r\n\0]/.test(s)) throw new Error('Invalid curl config field');
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}
function httpRequest(url, { headers = {}, method = 'GET', body, binaryFile, formFile, formField = 'file', formMime, proxy } = {}) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || !(u.hostname === 'business-suite.tiktok.com' || u.hostname === 'vod-upload-sg.tiktok.com' || /^tos-[a-z0-9-]+-up\.tiktokcdn\.com$/.test(u.hostname))) throw new Error('Host outside BC upload scope');
  if (formFile) {
    if (u.hostname !== 'business-suite.tiktok.com' || method !== 'POST' || body !== undefined || binaryFile) throw new Error('Multipart upload outside BC POST scope');
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(formField) || !['image/jpeg', 'image/png'].includes(formMime)) throw new Error('Unsupported BC image form');
    const filePath = path.resolve(formFile);
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 1 || stat.size > 5 * 1024 * 1024) throw new Error('BC image form must be 1 byte to 5 MiB');
    const curlPath = filePath.replace(/\\/g, '/');
    if (/[;\r\n\0]/.test(curlPath)) throw new Error('Unsupported BC image path');
    // Let curl generate the multipart boundary; never log this config or the request.
    headers = { ...headers };
    for (const key of Object.keys(headers)) if (key.toLowerCase() === 'content-type') delete headers[key];
  }
  let config = `silent\nshow-error\nconnect-timeout = 10\nmax-time = 90\nrequest = ${configQuote(method)}\nurl = ${configQuote(url)}\nwrite-out = "\\n__TK_HTTP__%{http_code}"\n`;
  if (proxy) config += `proxy = ${configQuote(proxy)}\n`;
  for (const [key, value] of Object.entries(headers)) config += `header = ${configQuote(`${key}: ${value}`)}\n`;
  if (body !== undefined) config += `data-binary = ${configQuote(body)}\n`;
  if (binaryFile) config += `data-binary = ${configQuote(`@${binaryFile}`)}\n`;
  if (formFile) {
    const ext = formMime === 'image/jpeg' ? 'jpg' : 'png';
    config += `form = ${configQuote(`${formField}=@${path.resolve(formFile).replace(/\\/g, '/')};type=${formMime};filename=cover.${ext}`)}\n`;
  }
  return new Promise((resolve, reject) => {
    const child = spawn('curl.exe', ['--config', '-'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = []; let length = 0;
    child.stdout.on('data', b => { length += b.length; if (length > 12_000_000) child.kill(); else chunks.push(b); });
    child.stderr.resume(); // Never print stderr: it may echo URLs/header material.
    child.once('error', () => reject(new Error('curl launch failed')));
    child.once('close', code => {
      if (code !== 0) return reject(new Error(`HTTP transport failed (curl exit ${code})`));
      const text = Buffer.concat(chunks).toString('utf8');
      const index = text.lastIndexOf('\n__TK_HTTP__');
      if (index < 0) return reject(new Error('HTTP status missing'));
      let json; try { json = JSON.parse(text.slice(0, index)); } catch { /* non-JSON is reported by status only */ }
      resolve({ status: Number(text.slice(index + 12)), json });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(config);
  });
}
async function evaluate(client, expression) {
  const r = await client.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, 40000);
  if (r.exceptionDetails) throw new Error('Browser evaluation failed');
  return r.result.value;
}
function summarize(kind, response) {
  const j = response.json || {};
  const out = { kind, httpStatus: response.status, businessStatus: j.status_code ?? null, json: !!response.json };
  if (kind.startsWith('calendar')) {
    out.schedules = (j.day_list || []).flatMap(d => (d.schedule_list || []).map(item => ({
      date: d.date, utc: new Date(item.schedule_time * 1000).toISOString(), account: item.video?.author?.uniqueId || null,
    })));
  }
  if (kind === 'accounts') out.accountCount = j.account_list?.length ?? 0;
  if (kind === 'sts') out.credentialsPresent = !!(j.sts_token?.access_key_id && j.sts_token?.secret_access_key && j.sts_token?.session_token);
  return out;
}
async function probe({ proxy = process.env.TK_HTTP_PROXY || 'http://127.0.0.1:10808', uploadFile, draftProbe = false, verifyUploadedDraft = false } = {}) {
  const client = await connect('/posts/scheduler');
  const report = { checkedAt: new Date().toISOString(), mode: 'independent-http-with-live-browser-session', checks: [] };
  try {
    await client.call('Network.enable');
    await client.call('Page.bringToFront');
    const resources = await evaluate(client, `(() => {
      const names = performance.getEntriesByType('resource').map(x=>x.name);
      const observed = p => names.findLast(x => {try { const u=new URL(x);return u.origin===location.origin&&u.pathname===p }catch{return false}});
      return { calendar: observed('/bs/post/scheduler/calendar/'), accounts: observed('/bs/account/list') };
    })()`);
    if (!resources.calendar || !resources.accounts) throw new Error('Load scheduler and account list in the browser first');
    const context = new URL(resources.calendar);
    const bsId = context.searchParams.get('bs_id'), bcId = context.searchParams.get('bc_id');
    if (!bsId || !bcId) throw new Error('Observed account context missing');
    let observedHeaders;
    const off = client.onEvent(m => {
      if (m.method === 'Network.requestWillBeSent' && m.params.request.url === resources.calendar) observedHeaders = m.params.request.headers;
    });
    console.error('[probe] browser baseline');
    const browserBaseline = await evaluate(client, `(async()=>{try {const r=await fetch(${JSON.stringify(resources.calendar)},{credentials:'include',signal:AbortSignal.timeout(12000)});const j=await r.json();return {kind:'browser-baseline',httpStatus:r.status,businessStatus:j.status_code}}catch {return {kind:'browser-baseline',httpStatus:0,businessStatus:null,error:'request-failed-or-timeout'}}})()`).catch(() => ({kind:'browser-baseline',httpStatus:0,businessStatus:null,error:'CDP-evaluation-timeout'}));
    off(); report.checks.push(browserBaseline);
    if (browserBaseline.httpStatus && browserBaseline.businessStatus !== 0) throw new Error('Browser session baseline failed');
    const { cookies } = await client.call('Network.getCookies', { urls: [ORIGIN + '/'] });
    const baseHeaders = { Cookie: cookies.map(x => `${x.name}=${x.value}`).join('; '), Referer: resources.calendar, Accept: 'application/json' };
    const withCsrf = { ...baseHeaders };
    for (const [key, value] of Object.entries(observedHeaders || {})) {
      if (['x-cthulhu-csrf', 'user-agent'].includes(key.toLowerCase())) withCsrf[key] = value;
    }
    report.requestHeaderNames = Object.keys(withCsrf).sort();
    const run = async (kind, url, headers = withCsrf) => {
      console.error(`[probe] ${kind}`);
      const response = await httpRequest(url, { headers, proxy });
      report.checks.push(summarize(kind, response)); return response;
    };
    await run('calendar-cookie-only', resources.calendar, baseHeaders);
    const calendar = await run('calendar', resources.calendar);
    const accounts = await run('accounts', resources.accounts);
    const stsUrl = new URL('/bs/post/sts_token', ORIGIN); stsUrl.searchParams.set('bs_id', bsId); stsUrl.searchParams.set('bc_id', bcId);
    const sts = await run('sts', stsUrl.href);
    report.ok = [calendar, accounts, sts].every(r => r.status === 200 && r.json?.status_code === 0) && !!sts.json?.sts_token?.session_token;
    if (draftProbe && report.ok) {
      // The live BC bundle defines PostContentTypeVideo=0 and draft do_publish=false.
      // Empty media deliberately tests only write-session acceptance, not video publication.
      const payload={bc_id:bcId,bs_id:bsId,content_type:0,do_publish:false,brand_content_toggle:false,is_aigc:false,caption:'BC API verification draft (no media)'};
      console.error('[probe] save unpublished empty-media draft (one attempt)');
      const draft=await httpRequest(ORIGIN+'/bs/post/publish/save/',{method:'POST',headers:{...withCsrf,Origin:ORIGIN,'Content-Type':'application/json'},body:JSON.stringify(payload),proxy});
      report.draft={...summarize('draft-write',draft),publishIdReceived:!!draft.json?.publish_id,publicationRequested:false,hasMedia:false};
      report.draft.ok=draft.status===200&&draft.json?.status_code===0;
      report.ok=report.ok&&report.draft.ok;
    }
    if (uploadFile && report.ok) {
      const account=accounts.json?.account_list?.find(x=>x.bs_id===bsId);
      if(!account?.id) throw new Error('Current target account could not be resolved');
      console.error('[probe] VOD upload');
      const completedStages=[];
      const onUploaded=verifyUploadedDraft?async video=>{
        const payload={bc_id:bcId,bs_id:bsId,content_type:0,do_publish:false,brand_content_toggle:false,is_aigc:false,caption:'BC API video verification draft',video_info:{video_id:video.Vid}};
        console.error('[probe] save uploaded video as unpublished draft (one attempt)');
        const response=await httpRequest(ORIGIN+'/bs/post/publish/save/',{method:'POST',headers:{...withCsrf,Origin:ORIGIN,'Content-Type':'application/json'},body:JSON.stringify(payload),proxy});
        report.draft={...summarize('draft-write',response),publishIdReceived:!!response.json?.publish_id,publicationRequested:false,hasMedia:true,ok:response.status===200&&response.json?.status_code===0};
        console.error(`[probe] video draft: HTTP ${response.status}, business ${response.json?.status_code??'unknown'}`);
        await run('calendar-after-draft',resources.calendar);
      }:undefined;
      try {
        report.upload=await require('./bc_vod_probe.cjs').upload({file:path.resolve(uploadFile),sts:sts.json.sts_token,userId:account.id,proxy,httpRequest,onStage:row=>{completedStages.push(row);console.error(`[probe] ${row.stage}: HTTP ${row.httpStatus}`)},onUploaded});
      } catch {
        report.upload={ok:false,stages:completedStages,error:'upload-interrupted-or-transport-failed',retryPerformed:false};
      }
      report.ok=report.ok&&report.upload.ok;
      if(verifyUploadedDraft) report.ok=report.ok&&!!report.draft?.ok;
    }
    return report;
  } finally { client.close(); }
}
module.exports = { httpRequest, probe };
if (require.main === module) {
  const args=process.argv.slice(2);
  if (args.length && !(args.length===1 && args[0]==='--draft-probe') && (args.length!==2 || !['--upload','--upload-draft'].includes(args[0]))) {
    console.error('Usage: node tools/bc_api_probe.cjs [--upload <video-file> | --upload-draft <video-file> | --draft-probe]');
    process.exitCode=1;
  } else probe({uploadFile:['--upload','--upload-draft'].includes(args[0])?args[1]:undefined,draftProbe:args[0]==='--draft-probe',verifyUploadedDraft:args[0]==='--upload-draft'}).then(report => {
  // Persist only this small allowlisted report, never raw HTTP/CDP data.
  const name=report.upload&&report.draft?'bc-api-upload-draft-probe-result.json':report.upload?'bc-api-upload-probe-result.json':report.draft?'bc-api-draft-probe-result.json':'bc-api-probe-result.json';
  fs.writeFileSync(path.resolve(__dirname, '../data/'+name), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
  }).catch(e => { console.error(e.message); process.exitCode = 1; });
}
