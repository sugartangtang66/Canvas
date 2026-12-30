'use strict';
const $=s=>document.querySelector(s), el=(tag,text='')=>{let n=document.createElement(tag);n.textContent=text;return n}, dlg=$('dialog'), drafts=new Map(), rows=new Map();
let since='',key='',groups=[],active='',stopped=false,busy=false,epoch=0;
const id=x=>x.record_id, current=k=>({...rows.get(k),...drafts.get(k)?.patch}), list=()=>[...rows.keys()].map(current), group=()=>list().filter(x=>x.style_key===key);
function button(t,fn,on=false){const b=el('button',t);b.onclick=fn;b.classList.toggle('active',on);return b}
async function api(path,data,method='POST'){
 const res=await fetch('/api/'+path,{cache:'no-store',signal:AbortSignal.timeout(45000),...(data?{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(data),keepalive:true}:{})});
 const d=await res.json();if(!res.ok||!d.ok)throw Object.assign(Error(d.error||'本地助手响应异常'),{data:d});return d;
}
function errors(){const box=$('#errors');box.replaceChildren();for(const [k,d] of drafts){if(!d.error)continue;const v=el('div',`${rows.get(k).style_key} · ${rows.get(k).view} 未保存：${d.error} `);if(d.other){const fmt=x=>`${x.selected?'选用':x.regen?'重生':x.held?'暂放':'未选'} / ${x.note}`;v.append(el('div',`Excel：${fmt(d.other)}　网页：${fmt(current(k))}`),button('采用表格',()=>{rows.set(k,d.other);drafts.delete(k);render();errors()}),button('保留网页修改',()=>{d.rev=d.other.revision;d.other=null;save(k)}))}else v.append(button('重试保存',()=>save(k)));box.append(v)}
 if(dlg.open)$('output').textContent=box.textContent?'有未保存的修改，请返回评审处理。':'';
}
function change(k,p,delay=0){const d=drafts.get(k)||{patch:{},rev:rows.get(k).revision};Object.assign(d.patch,p);drafts.set(k,d);clearTimeout(d.timer);if(!d.other)d.timer=setTimeout(()=>save(k),delay);paintActions();stats()}
async function save(k){const d=drafts.get(k);if(!d||d.saving||d.other)return;d.saving=true;d.error='';const patch=d.patch;d.patch={...patch};const snapshot=JSON.stringify(patch);
 try{const r=await api('item/'+k,{base_revision:d.rev,patch},'PATCH');epoch++;rows.set(k,r.item);d.rev=r.item.revision;if(snapshot===JSON.stringify(d.patch))drafts.delete(k);else setTimeout(()=>save(k),0)}catch(e){d.error=e.message;d.other=e.data?.item}finally{d.saving=false;errors();render()}}
addEventListener('beforeunload',e=>{if(drafts.size||uploads.size){for(const k of drafts.keys())save(k);e.preventDefault();e.returnValue=''}});
function stats(){const a=list(),n=a.filter(x=>x.available).length;$('#progress').max=a.length||1;$('#progress').value=n;$('#counts').textContent=`成图 ${n} / ${a.length}　选用 ${a.filter(x=>x.selected).length}　待重生 ${a.filter(x=>x.regen).length}　暂放 ${a.filter(x=>x.held).length}　·　${drafts.size?drafts.size+' 条待写入':'Excel '+($('#warning').textContent?'待检查':'已同步')}`}
async function poll(){if(stopped||busy)return;busy=true;const start=epoch;try{const s=await api('state?since='+since);if(start!==epoch)return;$('#live').textContent='● 本地连接正常　'+new Date().toLocaleTimeString();$('#warning').textContent=s.excel_error||'';if(s.items){since=s.scan_version;for(const x of s.items)rows.set(id(x),x);render()}else stats()}catch(e){$('#live').textContent='连接中断 · 正在重试';$('#warning').textContent='请通过「start_review.cmd」打开。'+e.message}finally{busy=false;if(!stopped)setTimeout(poll,2300)}}
function match(x){const f=$('#filter').value;return f==='all'||(f==='ready'?x.available:f==='todo'?x.available&&!x.selected&&!x.regen&&!x.held:x[f])}
function choose(k){key=k;$('main').scrollTop=0;render();$('nav .active')?.scrollIntoView({block:'nearest'})}
function render(){stats();const a=list(),brand=$('#brand'),q=$('#search').value.trim().toLowerCase(),map=new Map();for(const x of a){if(![...brand.options].some(o=>o.value===x.brand))brand.add(new Option(x.brand,x.brand));if((!brand.value||brand.value===x.brand)&&x.style_key.toLowerCase().includes(q)&&match(x))map.set(x.style_key,(map.get(x.style_key)||0)+1)}
 groups=[...map.keys()];if(!map.has(key)&&!dlg.open&&!drafts.size)key=groups[0]||'';$('#total').textContent=`方案　${groups.length} / ${new Set(a.map(x=>x.style_key)).size}`;
 const nav=$('nav'),top=nav.scrollTop;nav.replaceChildren(...groups.map(k=>{let b=button(k,()=>choose(k),key===k);b.append(el('small',`${map.get(k)} 个匹配视角`));return b}));nav.scrollTop=top;
 $('#prev').disabled=groups.indexOf(key)<=0;$('#next').disabled=!key||groups.indexOf(key)>=groups.length-1;$('#title').textContent=key||'暂无匹配方案';
 const grid=$('#grid');if(grid.dataset.key!==key){grid.replaceChildren();grid.dataset.key=key}
 for(const x of group()){let f=document.getElementById('f'+id(x));if(!f){f=el('figure');f.id='f'+id(x);f.innerHTML='<figcaption><span></span><small></small></figcaption><div class="pic"></div>';f.querySelector('span').textContent=x.view;grid.append(f);controls(f,id(x))}
 const pic=f.querySelector('.pic');if(pic.dataset.ver!==x.version||pic.dataset.state!==x.status){pic.dataset.ver=x.version;pic.dataset.state=x.status;pic.replaceChildren();f.querySelector('.hd')?.remove();if(x.available){const im=el('img');im.alt=x.view;im.src=url(x,'generated','thumb');im.style.pointerEvents='none';pic.append(im);
 const box=el('div'),ref=el('img'),bar=el('span');
 box.style.cssText='position:relative;width:100%;height:100%;cursor:ew-resize;user-select:none;touch-action:pan-y';
 im.draggable=ref.draggable=false;ref.alt='原始参考';
 ref.style.cssText='position:absolute;inset:0;pointer-events:none';
 bar.style.cssText='position:absolute;top:0;bottom:0;width:2px;background:#ffbd63;box-shadow:0 0 5px #222;pointer-events:none';
 box.append(im,ref,bar);pic.replaceChildren(box);
 let inside=false;
 function show(){ref.hidden=bar.hidden=!(inside&&ref.naturalWidth)}
 function slide(e){const r=box.getBoundingClientRect(),pct=Math.max(0,Math.min(100,100*(e.clientX-r.left)/r.width));bar.style.left=pct+'%';ref.style.clipPath=`inset(0 ${100-pct}% 0 0)`}
 show();ref.onload=show;
 box.onpointerenter=e=>{inside=true;slide(e);if(!ref.src)ref.src=url(x,'reference','thumb');show()};
 box.onpointermove=slide;box.onpointerleave=box.onpointercancel=()=>{inside=false;show()};
 box.onpointerdown=e=>{if(e.button===0)box.setPointerCapture(e.pointerId)};
 box.ondblclick=()=>openView(id(x));
 const hd=button('查看高清',()=>openView(id(x)));hd.className='hd';hd.style.cssText='font-size:12px;padding:1px 8px;color:#a8ceff';f.querySelector('figcaption').append(hd);}else pic.textContent=({running:'生成中',retry:'等待重试',failed:'生成失败',uncertain:'待核对',queued:'排队中'})[x.status]||'等待出图'}
 f.querySelector('small').textContent=x.selected?'已选用':x.regen?'待重生':x.held?'暂放':x.available?'待评审':'';f.hidden=!match(x)&&!drafts.has(id(x))&&$('#filter').value!=='ready';}
 if(active)preview();paintActions();}
const uploads=new Set();
async function downloadGrid(x){
 try{
  const res=await fetch(url(x,'reference','full'));
  if(!res.ok)throw Error((await res.json()).error||'四宫格暂不可用');
  const a=el('a');a.href=URL.createObjectURL(await res.blob());
  a.download=x.ref_path.split(/[\\/]/).pop();a.click();setTimeout(()=>URL.revokeObjectURL(a.href),60000);
 }catch(e){alert('下载失败：'+e.message)}
}
async function uploadImage(x,file){
 const k=id(x);
 if(!file||uploads.has(k))return;
 if(!file.size||file.size>64*1024*1024||!['image/png','image/jpeg','image/webp'].includes(file.type))return alert('请选择不超过 64 MiB 的 PNG、JPEG 或 WebP 图片');
 if(drafts.has(k)||!x.held||!x.available||x.revision!==current(k).revision||x.version!==current(k).version)return alert('图位有变化，请等待同步后重新选择图片。');
 uploads.add(k);paintActions();
 try{
  const res=await fetch('/api/upload/'+k,{method:'POST',headers:{'Content-Type':file.type,'X-Revision':String(x.revision),'X-Version':x.version},body:file,signal:AbortSignal.timeout(120000)});
  const r=await res.json();
  if(!res.ok||!r.ok)throw Error(r.error||'未收到保存确认');
  epoch++;rows.set(k,r.item);
  if(key===x.style_key&&$('#filter').value==='held'&&(!active||active===k))$('#filter').value='todo';
 }catch(e){since='';alert(x.style_key+' · '+x.view+'：'+e.message+'。请核对图位状态后再重试。')}
 finally{uploads.delete(k);render()}
}
function controls(root,k){root.dataset.row=k;root.append($('template').content.cloneNode(true));const get=s=>root.querySelector(s);const picker=get('.picker');
 get('.download').onclick=()=>downloadGrid(current(k));
 get('.hold').onclick=()=>change(k,{held:!current(k).held,selected:false,regen:false});
 get('.upload').onclick=()=>{
  const x=current(k);picker.value='';picker.onchange=()=>uploadImage(x,picker.files[0]);picker.click();
 };
 get('.yes').onclick=()=>change(k,{selected:!current(k).selected,regen:false,held:false});get('.redo').onclick=()=>change(k,{regen:!current(k).regen,selected:false,held:false});get('.note').oninput=e=>change(k,{note:e.target.value},500);get('.ps').onclick=async e=>{const b=e.currentTarget;b.disabled=true;try{await api('ps/'+k,{expected_version:current(k).version});b.textContent='已发往 PS'}catch(err){alert(err.message)}finally{b.disabled=false;setTimeout(()=>b.textContent='PS 编辑',2500)}}}
function paintActions(){for(const n of document.querySelectorAll('[data-row]')){const x=current(n.dataset.row);for(const b of n.querySelectorAll('button,input'))b.disabled=!x.available||uploads.has(id(x));
 n.querySelector('.download').disabled=!x.ref_path;
 n.querySelector('.hold').classList.toggle('active',x.held);
 n.querySelector('.hold').textContent=x.held?'取消暂放':'暂放（自行生成）';
 const upload=n.querySelector('.upload');upload.disabled=upload.disabled||!x.held||drafts.has(id(x));
 upload.textContent=uploads.has(id(x))?'上传中…':'上传成图';
 upload.title=x.held?'PNG、JPEG、WebP，最大 64 MiB':'请先暂放当前图位';
 n.querySelector('.yes').classList.toggle('active',x.selected);n.querySelector('.redo').classList.toggle('active',x.regen);let input=n.querySelector('.note');if(input!==document.activeElement)input.value=x.note||''}}
function url(x,kind,variant='full'){return `/api/media/${id(x)}?kind=${kind}&variant=${variant}&v=${kind==='reference'?x.ref_version:x.version}`}
for(const s of ['#brand','#search','#filter'])$(s).oninput=()=>{key='';render()};$('#prev').onclick=()=>choose(groups[groups.indexOf(key)-1]);$('#next').onclick=()=>choose(groups[groups.indexOf(key)+1]);
const stage=$('#stage'),crop=$('#crop');let z=1,u=0,v=0,pos=50,drag=null;
function openView(k){active=k;if(!dlg.open){dlg.showModal();crop.selectedIndex=0}$('#tools').replaceChildren();controls($('#tools'),k);preview();paintActions();reset();errors()}
function preview(){const x=current(active);$('#caption').textContent=x.style_key+' · '+x.view;$('#views').replaceChildren(...group().filter(y=>y.available).map(y=>button(y.view,()=>openView(id(y)),id(y)===active)));for(const [s,kind] of [['#ref','reference'],['#gen','generated']]){const img=$(s),src=url(x,kind);if(img.getAttribute('src')!==src){img.alt='正在读取高清图…';img.onerror=()=>{img.alt='图片暂不可用';setTimeout(()=>{if(active===id(x)&&img.getAttribute('src')===src)img.src=src},3000)};img.src=src}}}
function reset(){z=1;u=v=0;paint()}
function paint(){const limit=(z-1)/2,cap=n=>Math.min(limit,Math.max(-limit,n));u=cap(u);v=cap(v);const c=crop.selectedIndex-1;$('#ref').style.transform=c<0?'none':`translate(${c%2?-50:50}%,${c>1?-50:50}%) scale(2)`;for(const p of stage.querySelectorAll('.pane>div'))p.style.transform=`translate(${u*100}%,${v*100}%) scale(${z})`;$('#gen').parentNode.parentNode.style.clipPath=stage.classList.contains('side')?'none':`inset(0 0 0 ${pos}%)`;$('#line').style.left=pos+'%';$('#zoom').textContent=Math.round(z*100)+'% · 复位';stage.style.cursor=z>1?'grab':'ew-resize'}
const rect=e=>{const panes=stage.querySelectorAll('.pane');return panes[+(stage.classList.contains('side')&&e.clientX>panes[0].getBoundingClientRect().right)].getBoundingClientRect()};
stage.onwheel=e=>{e.preventDefault();const r=rect(e),next=Math.min(12,Math.max(1,z*Math.exp(-e.deltaY*.0015))),x=(e.clientX-r.left)/r.width-.5,y=(e.clientY-r.top)/r.height-.5;u=x-(x-u)*next/z;v=y-(y-v)*next/z;z=next;paint()};
stage.onpointerdown=e=>{stage.setPointerCapture(e.pointerId);drag={x:e.clientX,y:e.clientY,u,v,r:rect(e)};stage.onpointermove(e)};stage.onpointermove=e=>{if(!drag)return;const r=drag.r;if(z>1){u=drag.u+(e.clientX-drag.x)/r.width;v=drag.v+(e.clientY-drag.y)/r.height}else if(!stage.classList.contains('side'))pos=Math.min(100,Math.max(0,100*(e.clientX-r.left)/r.width));paint()};stage.onlostpointercapture=()=>drag=null;
stage.ondblclick=$('#zoom').onclick=crop.onchange=reset;$('#mode').onclick=e=>{e.target.textContent=stage.classList.toggle('side')?'切换滑动对比':'切换左右并排';paint()};$('#close').onclick=()=>dlg.close();dlg.onclose=()=>{active='';$('#tools').replaceChildren();delete $('#tools').dataset.row;render()};dlg.onkeydown=e=>{if(e.target.matches('input,select'))return;const a=group().filter(x=>x.available).map(id),k=a[a.indexOf(active)+({ArrowLeft:-1,ArrowRight:1}[e.key])];if(k)openView(k)};
$('#stop').onclick=async()=>{if(drafts.size||uploads.size)return alert('请先完成保存');if(confirm('停止本地评审助手？不会停止生图。')){try{await api('stop',{});stopped=true;$('#live').textContent='助手已停止'}catch(e){alert(e.message)}}};poll();