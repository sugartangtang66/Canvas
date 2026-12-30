const $=id=>document.getElementById(id),cfg=window.__REVIEW_CONFIG__,statuses=['待评审','开发','不开发'];
if(!cfg){$('safeBadge').textContent='未连接本地同步，请用 start_review.cmd';$('styleTitle').textContent='请使用启动入口加载批次';throw Error('offline')}
const all=JSON.parse($('image-data').textContent),items=all.flatMap(s=>s.images);
$('appTitle').textContent=cfg.title;
let base=null,dirty=false,busy=false,timer,conflict=null,seq=0;
const badge=t=>$('safeBadge').textContent=t;
async function api(path,data){const r=await fetch('/api/'+path,data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...data,key:cfg.key}),signal:AbortSignal.timeout(10000)}:{});const v=await r.json();if(!r.ok)throw Object.assign(Error(v.error),{v,status:r.status});return v}
function save(){dirty=true;seq++;stats();badge('等待写入…');clearTimeout(timer);timer=setTimeout(flush,200)}
function body(){return {baseRevision:base.revision,baseFingerprint:base.fingerprint,records}}
async function flush(){if(!base||busy||!dirty||conflict)return;busy=true;let n=seq;try{base=await api('state',body());dirty=n!==seq;badge(dirty?'等待写入…':'● 已保存到 JSON')}catch(e){badge('未保存：'+e.message);if(e.status===409){conflict=e.v;$('conflictBox').hidden=false;$('conflictText').textContent=e.message;$('conflictFiles').textContent=JSON.stringify(conflict.conflictFiles)}}finally{busy=false;if(n!==seq)flush()}}
$('safeBadge').onclick=flush;
$('exportMineBtn').onclick=()=>$('exportBtn').click();
$('useDiskBtn').onclick=()=>{base=conflict;records=base.records;dirty=false;conflict=null;$('conflictBox').hidden=true;render();badge('已采用磁盘记录')};
$('retryMineBtn').onclick=()=>{base=conflict;conflict=null;$('conflictBox').hidden=true;flush()};
addEventListener('beforeunload',e=>{if(dirty){flush();e.preventDefault();e.returnValue=''}});
async function poll(){try{if(dirty||busy||document.activeElement.tagName==='TEXTAREA')return;const old=base,v=await api('state');if(dirty||busy||old!==base||document.activeElement.tagName==='TEXTAREA')return;if(!base||v.fingerprint!==base.fingerprint){base=v;records=v.records;render()}badge('● 本地 JSON 已连接')}catch(e){badge('未连接或读取失败：'+e.message)}finally{setTimeout(poll,1800)}}
function url(x){return '/'+x.rel.split('/').map(encodeURIComponent).join('/')}
function bindPic(im,x){im.dataset.rel=x.rel;im.onerror=()=>im.alt='图片无法读取，请核对路径';im.src=url(x)+'?v='+(versions.get(x.rel)||'')}
function bridge(path,data){return api('ps/'+path,data)}
async function watch(){try{let s=current,r=await bridge('watch',{rels:s.images.map(x=>x.rel)});for(let x of s.images){let f=r.files[x.rel];if(!f)continue;let v=f.mtime_ns+'-'+f.size;if(versions.get(x.rel)===v)continue;let p=new Image();p.src=url(x)+'?v='+v;await p.decode();versions.set(x.rel,v);for(let im of document.images)if(im.dataset.rel===x.rel)im.src=p.src}linkState.textContent='本机助手已连接'}catch{linkState.textContent='助手或图片不可用，请检查配置'}finally{setTimeout(watch,1400)}}
let current=all[0],brand='',filter='',query='',records={},active,side=false,left=true,pos=50;
const rec=x=>records[x.rel]||{status:'待评审',note:''};
function stats(){let n=items.filter(x=>rec(x).status==='开发').length,m=items.filter(x=>rec(x).status!=='待评审').length;$('countBadge').textContent=`开发 ${n} 张 · 已评 ${m}/${items.length}`;$('progressText').textContent=`已评 ${m} 张 · 备注 ${items.filter(x=>rec(x).note.trim()).length} 张`;$('progressBar').style.width=100*m/items.length+'%'}
function btn(text,fn,on=false,cls='brand-item'){let b=document.createElement('button');b.textContent=text;b.onclick=fn;b.className=cls+(on?' active':'');return b}
function list(){return all.filter(s=>(!brand||s.brand===brand)&&(!query||(/^\d+$/.test(query)?s.num===+query:s.id.toLowerCase().includes(query.toLowerCase())))&&(!filter||s.images.some(x=>filter==='有备注'?rec(x).note.trim():rec(x).status===filter)))}
function choose(s){current=s;render()}
function render(){stats();let a=list();if(!a.includes(current)&&a.length)current=a[0];let i=a.indexOf(current),s=current;
$('brandList').replaceChildren(...['',...new Set(all.map(s=>s.brand))].map(v=>btn(v||'全部品牌',()=>{brand=v;choose(list()[0]||current)},brand===v)));
$('statusList').replaceChildren(...['',...statuses,'有备注'].map(v=>btn(v||'全部款式',()=>{filter=v;render()},filter===v)));
$('styleStrip').replaceChildren(...a.map(t=>{let n=t.images.filter(x=>rec(x).status==='开发').length,m=t.images.filter(x=>rec(x).status!=='待评审').length;return btn(`${brand?'第'+t.num+'款':t.id} · ${m}/${t.images.length}${n?' ✓'+n:''}`,()=>choose(t),s===t,'style-tab')}));$('styleStrip').querySelector('.active')?.scrollIntoView({block:'nearest',inline:'nearest'});
$('brandEcho').textContent=`${s.brand}   /   ${i+1} OF ${a.length}`;$('styleTitle').textContent=a.length?s.id:'没有匹配的款式';$('jumpInput').value=s.num;$('prevBtn').disabled=i<=0;$('nextBtn').disabled=i>=a.length-1;$('prevBtn').onclick=()=>choose(a[i-1]);$('nextBtn').onclick=()=>choose(a[i+1]);$('emptyMessage').hidden=!!a.length;
let sheet=$('sheet');sheet.replaceChildren();if(!a.length)return;
for(let x of [s.ref,...s.images]){let ref=x===s.ref,r=rec(x),card=document.createElement('article');card.className='card '+(ref?'original':r.status==='开发'?'want':r.status==='不开发'?'reject':'');let title=ref?'原始参考 · 只读':'生成图 '+x.no+' · '+r.status;
card.innerHTML=`<div class="image-area"><img class="photo" alt="图片"><span class="num"></span><button class="zoom-btn">对比 ↗</button></div><div class="card-body"><div class="card-actions"></div></div>`;let img=card.querySelector('img');card.querySelector(".num").textContent=img.alt=title;bindPic(img,x);img.onclick=card.querySelector('button').onclick=()=>compare(ref?s.images[0]:x);let bar=card.querySelector('.card-actions');if(ref){bar.textContent='前后对比基准 · 点击对比生成图 01'}else{for(let t of statuses.slice(1))bar.append(btn(t,()=>mark(x,t),r.status===t,t==='开发'?'go':'no'));bar.append(psButton(()=>x));let ta=document.createElement('textarea');ta.className='note';ta.placeholder='备注：保留原因或修改建议';ta.value=r.note;ta.oninput=()=>{records[x.rel]={status:rec(x).status,note:ta.value};save()};bar.after(ta)}sheet.append(card)}}
function mark(x,t){records[x.rel]={...rec(x),status:rec(x).status===t?'待评审':t};save();render();if(active&&current.images.includes(x))compare(x);else closeBox("compareBackdrop")}
$('search').oninput=e=>{query=e.target.value.trim();render()};$('jumpBtn').onclick=()=>{let t=list().find(s=>s.brand===current.brand&&s.num===+$('jumpInput').value);if(t)choose(t);else alert('当前品牌和筛选范围内没有这款')};
const tools=document.createElement('div');tools.id='tools';const dlg=$('compareMain').parentElement;tools.append(...dlg.querySelectorAll('.dialog-head,.compare-controls'));dlg.prepend(tools);tools.append('滚轮缩放 · 放大后拖图平移');
const versions=new Map(), linkState=document.createElement('small');
$('brandEcho').after(linkState);tools.querySelector('.compare-controls').prepend(psButton(()=>active));
function psButton(get){const b=btn('用 PS 打开',async()=>{const x=get();if(!x||b.disabled)return;b.disabled=true;b.textContent='正在打开…';try{await bridge('open',{rel:x.rel});b.textContent='已发送给 PS'}catch{alert('未能打开。请双击「start_review.cmd」，检查图片和 PS 是否可用。')}finally{setTimeout(()=>{b.disabled=false;b.textContent='用 PS 打开'},1200)}},false,'');b.style.cssText='background:#155ca8;color:white;border-color:#267cca';return b}
function closeBox(id){$(id).classList.remove('open');if(id==='compareBackdrop'){active=null;$('compareMain').replaceChildren()}}
for(let [id,b] of [['compareBackdrop','compareClose']]){$(b).onclick=()=>closeBox(id);$(id).onclick=e=>{if(e.target===$(id))closeBox(id)}}
document.onkeydown=e=>{if(e.key==='Escape')closeBox('compareBackdrop')};
function compare(x){active=x;$('compareBackdrop').classList.add('open');$('compareTitle').textContent=current.id+' · '+x.no+' · '+rec(x).status;let pair=[current.ref,x];if(!left)pair.reverse();let names=pair.map(p=>p.no?'生成图 '+p.no:'原始参考');$('compareModeLabel').textContent='左 '+names[0]+' / 右 '+names[1];$('refFirst').textContent='交换左右';$('overlaySelect').replaceChildren(...current.images.map(p=>new Option('生成图 '+p.no,p.no,false,p===x)));$('overlaySelect').onchange=e=>compare(current.images[e.target.selectedIndex]);$('compareHint').textContent=side?'滚轮缩放':'拖动分割线查看变化';$('opacityLabel').hidden=side;
let box=$('compareMain');box.innerHTML=side?'<div style="display:flex"><img class="photo" style="width:50%"><img class="photo" style="width:50%"></div>':'<div class="compare-stage"><img><img><div class="compare-divider"><div class="compare-handle">↔</div></div></div>';
box.querySelectorAll('img').forEach((im,i)=>{bindPic(im,pair[i]);im.alt=names[i]});
if(!side){let stage=box.firstChild;function move(v){pos=Math.max(0,Math.min(100,Math.round(v)));stage.children[1].style.clipPath=`inset(0 0 0 ${pos}%)`;stage.lastChild.style.left=pos+'%';$('opacityRange').value=pos;$('opacityValue').textContent=pos+'%'}move(pos);$('opacityRange').oninput=e=>move(+e.target.value);stage.onpointerdown=e=>{stage.setPointerCapture(e.pointerId);stage.onpointermove(e)};stage.onpointermove=e=>{if(stage.hasPointerCapture(e.pointerId))move((e.clientX-stage.getBoundingClientRect().left)*100/stage.clientWidth)}}
const stage=box.firstChild, pics=[...stage.querySelectorAll('img')];
for(const im of pics){const frame=document.createElement('div');frame.style.cssText=side?'width:50%;aspect-ratio:1;overflow:hidden;position:relative':'position:absolute;inset:0;overflow:hidden;pointer-events:none';frame.style.clipPath=im.style.clipPath;im.replaceWith(frame);frame.append(im);im.style.cssText='width:100%;height:100%;max-height:none;transform-origin:0 0';im.draggable=false}
let z=1,u=0,v=0;const hint=$('compareHint');
const splitMove=stage.onpointermove;let drag=null;
stage.onpointerdown=e=>{if(e.button!==0)return;const split=!side&&(z===1||e.target.closest('.compare-divider'));if(!split&&z===1)return;e.preventDefault();stage.setPointerCapture(e.pointerId);drag={split,x:e.clientX,y:e.clientY,u,v,id:e.pointerId};if(split)splitMove(e)};
stage.onpointermove=e=>{if(!drag||drag.id!==e.pointerId)return;if(drag.split)return splitMove(e);const size=pics[0].parentElement.clientWidth;const clamp=t=>Math.min(0,Math.max(1-z,t));u=clamp(drag.u+(e.clientX-drag.x)/size);v=clamp(drag.v+(e.clientY-drag.y)/size);paint()};
stage.onlostpointercapture=stage.onpointerup=stage.onpointercancel=()=>{drag=null};

function paint(){for(const im of pics)im.style.transform=`translate(${u*100}%,${v*100}%) scale(${z})`;hint.textContent=`滚轮缩放 ${Math.round(z*100)}% · 点击复位`;hint.style.cursor='pointer'}
hint.onclick=()=>{z=1;u=v=0;paint()};paint();
stage.addEventListener('wheel',e=>{e.preventDefault();const rect=(side?e.target.closest('img')?.parentElement||stage:stage).getBoundingClientRect();const next=Math.min(12,Math.max(1,z*Math.exp(-Math.sign(e.deltaY)*.2)));function axis(old,p){return Math.min(0,Math.max(1-next,p-(p-old)*next/z))}u=axis(u,(e.clientX-rect.left)/rect.width);v=axis(v,(e.clientY-rect.top)/rect.height);z=next;paint()},{passive:false});
$('cmpGo').onclick=()=>mark(x,'开发');$('cmpNo').onclick=()=>mark(x,'不开发')}
$('sideTab').onclick=()=>{side=true;compare(active)};$('sliderTab').onclick=()=>{side=false;compare(active)};$('refFirst').onclick=()=>{left=!left;compare(active)};
function payload(){let rows=items.map(x=>({...x,...rec(x)}));return {schema:'hat-review/v2',batchId:cfg.batchId,exported_at:new Date().toISOString(),selected:rows.filter(x=>x.status==='开发'),records:rows}}
$('exportBtn').onclick=()=>{let p=payload(),a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(p,null,2)],{type:'application/json'}));a.download='开发选择-'+p.selected.length+'张-'+Date.now()+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000)};
function restore(p){if(p.batchId!==cfg.batchId||p.schema!=='hat-review/v2'||p.records?.length!==items.length)throw Error('批次或数量不符');let next={};items.forEach((x,i)=>{let r=p.records[i];if(r.rel!==x.rel||!statuses.includes(r.status)||typeof r.note!=='string')throw Error('图位或记录不符');next[x.rel]={status:r.status,note:r.note}});records=next;save();render()}
$('importBtn').onclick=()=>$('fileInput').click();$('fileInput').onchange=async e=>{try{let p=JSON.parse(await e.target.files[0].text());if(confirm('用该文件替换本机所有评审记录？建议先导出当前进度。'))restore(p)}catch(err){alert('导入失败：'+err.message)}e.target.value=''};poll();watch();
if(base||cfg)document.querySelector("aside").append(btn("停止助手",async()=>{if(!dirty&&confirm("停止本批次本地助手？")){await api("stop",{});location.reload()}}));
