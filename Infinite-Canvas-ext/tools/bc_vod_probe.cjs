// Minimal SG VOD protocol probe, derived from the BC page's public uploader SDK.
// All signing keys, session keys and upload authorization stay in memory.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const VOD = 'https://vod-upload-sg.tiktok.com/';
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const encode = s => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
function sign(params, method, body, sts, now = new Date()) {
  const date = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const headers = { 'X-Amz-Date': date, 'x-amz-security-token': sts.session_token };
  if (body !== undefined) headers['X-Amz-Content-Sha256'] = sha256(body);
  const sorted = Object.entries(headers).map(([k,v])=>[k.toLowerCase(),v]).sort(([a],[b])=>a.localeCompare(b));
  const signedHeaders = sorted.map(([k])=>k).join(';');
  const query = Object.keys(params).sort().map(k=>`${encode(k)}=${encode(String(params[k]))}`).join('&');
  const canonical = [method, '/', query, sorted.map(([k,v])=>`${k}:${v}`).join('\n')+'\n', signedHeaders, sha256(body ?? '')].join('\n');
  const scope = `${date.slice(0,8)}/i18n/vod/aws4_request`;
  const key = hmac(hmac(hmac(hmac(`AWS4${sts.secret_access_key}`,date.slice(0,8)),'i18n'),'vod'),'aws4_request');
  const signature = hmac(key, `AWS4-HMAC-SHA256\n${date}\n${scope}\n${sha256(canonical)}`).toString('hex');
  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${sts.access_key_id}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { url: VOD + '?' + query, headers };
}
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for(let bit=0;bit<8;bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8,'0');
}
function createBinaryAgent(proxy) {
  const p = new URL(proxy);
  if (p.protocol !== 'http:' || !['127.0.0.1','localhost'].includes(p.hostname)) throw new Error('Probe requires a local HTTP proxy');
  const agent = new https.Agent({ keepAlive: true, keepAliveMsecs: 1000, maxSockets: 1, maxFreeSockets: 1, maxTotalSockets: 1, scheduling: 'lifo' });
  agent.createConnection = (options, callback) => {
    let called = false;
    const done = (error, socket) => { if (!called) { called = true; callback(error, socket); } };
    const tunnel = http.request({ hostname:p.hostname,port:p.port,method:'CONNECT',path:`${options.host}:443`,headers:{Host:`${options.host}:443`} });
    tunnel.setTimeout(15000, () => tunnel.destroy(new Error('Proxy timeout')));
    tunnel.once('error', () => done(new Error('Proxy connection failed')));
    tunnel.once('connect', (response,socket,head) => {
      if(response.statusCode !== 200) { socket.destroy();return done(new Error('Proxy tunnel rejected')); }
      if(head.length) socket.unshift(head);
      const secure = tls.connect({socket,servername:options.host});
      secure.once('error',()=>done(new Error('TLS connection failed')));
      secure.once('secureConnect',()=>done(null,secure));
    });
    tunnel.end();
  };
  return agent;
}

function binaryPost(url, headers, bytes, proxy, agent) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || !/^tos-[a-z0-9-]+-up\.tiktokcdn\.com$/.test(u.hostname)) throw new Error('Unexpected upload host');
  const requestAgent = agent || createBinaryAgent(proxy);
  const ownsAgent = !agent;
  return new Promise((resolve,reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (ownsAgent) requestAgent.destroy();
      if (error) reject(error); else resolve(value);
    };
    const request = https.request(u,{agent:requestAgent,method:'POST',headers:{...headers,'Content-Length':bytes.length}},response=>{
      const chunks=[];let size=0;
      response.on('data',b=>{size+=b.length;if(size>1_000_000)request.destroy();else chunks.push(b)});
      response.on('end',()=>{let json;try{json=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{}finish(null,{status:response.statusCode,json})});
      response.on('error',()=>finish(new Error('Upload response failed')));
    });
    request.setTimeout(90000,()=>request.destroy(new Error('Upload timeout')));
    request.once('error',()=>finish(new Error('Binary upload transport failed')));
    request.end(bytes);
  });
}
async function upload({ file, sts, userId, proxy, httpRequest, binaryRequest = binaryPost, onStage = () => {}, onUploaded, fileType = 'video' }) {
  const uploadStarted = performance.now();
  const stat = fs.statSync(file);
  if(!stat.isFile() || stat.size<=0 || stat.size>64*1024*1024) throw new Error('Probe file must be 1 byte to 64 MiB');
  const stages=[];
  const note=(stage,r,requestStarted,prepareMs=null)=>{
    const row={stage,httpStatus:r.status,code:r.json?.code??null,errorPresent:!!r.json?.ResponseMetadata?.Error,
      elapsedMs:Math.round(performance.now()-requestStarted),...(prepareMs===null?{}:{prepareMs})};
    stages.push(row);onStage(row);
  };
  const resultWithElapsed = result => ({...result,elapsedMs:Math.round(performance.now()-uploadStarted)});
  if (fileType !== 'video') throw new Error('This VOD probe only uploads video; BC covers use the content-upload endpoint');
  const params = { Action:'ApplyUploadInner', Version:'2020-11-19', SpaceName:sts.space_name||'tiktok_business_suite',FileType:fileType,IsInner:1,FileSize:stat.size,device_platform:'web',business_tag:'tiktok_business_suite',s:crypto.randomBytes(6).toString('hex') };
  const signed=sign(params,'GET',undefined,sts);
  let requestStarted=performance.now();
  const apply=await httpRequest(signed.url,{headers:signed.headers,proxy});note('apply',apply,requestStarted);
  const node=apply.json?.Result?.InnerUploadAddress?.UploadNodes?.[0];
  const store=node?.StoreInfos?.[0];
  if(apply.status!==200||apply.json?.ResponseMetadata?.Error||!node?.UploadHost||!store?.Auth||!store.StoreUri||!node.SessionKey) return resultWithElapsed({ok:false,stages,failedStage:'apply',resultFieldNames:Object.keys(apply.json||{})});
  const root=`https://${node.UploadHost}/upload/v1/${store.StoreUri}`;
  const headers={...node.UploadHeader,Authorization:store.Auth,'X-Storage-U':encodeURIComponent(userId),'Content-Type':'application/octet-stream'};
  requestStarted=performance.now();
  const init=await httpRequest(root+'?uploadmode=part&phase=init',{method:'POST',headers,body:'',proxy});note('init',init,requestStarted);
  const uploadId=init.json?.data?.uploadid;
  if(init.status!==200||!uploadId) return resultWithElapsed({ok:false,stages,failedStage:'init',resultFieldNames:Object.keys(init.json?.data||{})});
  const binaryAgent=createBinaryAgent(proxy);
  const parts=[];let sent=0;
  try {
    const fileHandle=fs.openSync(file,'r');
    try {
      while(sent<stat.size){
        const prepareStarted=performance.now();
        const size=Math.min(3*1024*1024,stat.size-sent),bytes=Buffer.alloc(size);
        if(fs.readSync(fileHandle,bytes,0,size,sent)!==size) throw new Error('Source file changed while uploading');
        const checksum=crc32(bytes),number=parts.length+1;
        const u=new URL(root);u.search=new URLSearchParams({uploadid:uploadId,part_number:String(number),phase:'transfer',part_offset:String(sent)}).toString();
        const prepareMs=Math.round(performance.now()-prepareStarted);
        requestStarted=performance.now();
        const transfer=await binaryRequest(u.href,{...headers,'Content-CRC32':checksum},bytes,proxy,binaryAgent);note(`part-${number}`,transfer,requestStarted,prepareMs);
        if(transfer.status!==200||transfer.json?.code!==2000) return resultWithElapsed({ok:false,stages,failedStage:`part-${number}`});
        parts.push(`${number}:${checksum}`);sent+=size;
      }
    } finally { fs.closeSync(fileHandle); }
    const finishUrl=new URL(root);finishUrl.search=new URLSearchParams({uploadmode:'part',phase:'finish',uploadid:uploadId,size:String(stat.size)}).toString();
    requestStarted=performance.now();
    const finish=await httpRequest(finishUrl.href,{method:'POST',headers,body:parts.join(','),proxy});note('finish',finish,requestStarted);
    if(finish.status!==200||finish.json?.code!==2000) return resultWithElapsed({ok:false,stages,failedStage:'finish'});
    const commitParams={Action:'CommitUploadInner',Version:'2020-11-19',SpaceName:params.SpaceName};
    const body=JSON.stringify({SessionKey:node.SessionKey,Functions:[]});
    const commitSigned=sign(commitParams,'POST',body,sts);
    requestStarted=performance.now();
    const commit=await httpRequest(commitSigned.url,{method:'POST',headers:{...commitSigned.headers,'Content-Type':'application/json'},body,proxy});note('commit',commit,requestStarted);
    const result=commit.json?.Result?.Results?.[0];
    const ok=commit.status===200&&!commit.json?.ResponseMetadata?.Error&&!!result?.Vid;
    const vodElapsedMs=Math.round(performance.now()-uploadStarted);
    if(ok && onUploaded) await onUploaded(result);
    return {ok,stages,bytes:stat.size,parts:parts.length,videoIdReceived:!!result?.Vid,
      metadata:result?.VideoMeta?{duration:result.VideoMeta.Duration,width:result.VideoMeta.Width,height:result.VideoMeta.Height,codec:result.VideoMeta.Codec}:null,
      elapsedMs:vodElapsedMs};
  } finally { binaryAgent.destroy(); }
}
module.exports={sign,crc32,upload};
