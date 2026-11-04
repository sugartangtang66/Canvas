'use strict';
const PROFILE='[data-uid="unified-nav-bar:profile"]';
const REGION='[id^="@seller/gs-switch-region"] button';
const HOSTS=new Set(['https://seller.tiktokshopglobalselling.com','https://seller.us.tiktokshopglobalselling.com','https://seller.eu.tiktokshopglobalselling.com']);
const names={AT:'\u5965\u5730\u5229',BE:'\u6bd4\u5229\u65f6',CZ:'\u6377\u514b',DE:'\u5fb7\u56fd',ES:'\u897f\u73ed\u7259',FR:'\u6cd5\u56fd',GB:'\u82f1\u56fd',GR:'\u5e0c\u814a',HU:'\u5308\u7259\u5229',IT:'\u610f\u5927\u5229',JP:'\u65e5\u672c',MX:'\u58a8\u897f\u54e5',NL:'\u8377\u5170',PL:'\u6ce2\u5170',PT:'\u8461\u8404\u7259',US:'\u7f8e\u56fd'};
function visible(e){if(!e)return false;const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';}
async function readContextDom(){
  const visible=e=>{if(!e)return false;const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
  const names={AT:'\u5965\u5730\u5229',BE:'\u6bd4\u5229\u65f6',CZ:'\u6377\u514b',DE:'\u5fb7\u56fd',ES:'\u897f\u73ed\u7259',FR:'\u6cd5\u56fd',GB:'\u82f1\u56fd',GR:'\u5e0c\u814a',HU:'\u5308\u7259\u5229',IT:'\u610f\u5927\u5229',JP:'\u65e5\u672c',MX:'\u58a8\u897f\u54e5',NL:'\u8377\u5170',PL:'\u6ce2\u5170',PT:'\u8461\u8404\u7259',US:'\u7f8e\u56fd'};
  const profile=document.querySelector('[data-uid="unified-nav-bar:profile"]'), sub=profile?.querySelector('[class*="ub-subtext-"]');
  const subName=(sub?.textContent||'').trim().replace(/^\(|\)$/g,'');
  // Self-operated shops can expose only the shop label in the profile trigger;
  // managed shops commonly expose the merchant name in a separate subtext.
  const profileName=(profile?.querySelector('bdi')?.textContent||profile?.innerText||profile?.textContent||'').trim().split(/\n+/)[0].trim();
  const name=subName||profileName;
  const regionControl=document.querySelector('[data-uid^="gsswitchshop:space:"]');
  const flag=(regionControl?.querySelector('img')?.getAttribute('src')||'').match(/\/([a-z]{2})[.]/i)?.[1]?.toUpperCase()||'';
  const region=new URL(location.href).searchParams.get('shop_region')||'';
  const drawers=[...document.querySelectorAll('[class*="drawer"],[role="dialog"],[aria-modal="true"]')].filter(visible);
  const draft=drawers.some(e=>e.querySelector('input[type="file"],textarea,video')||/\u53d1\u5e03\u8d26\u53f7|\u53d1\u5e03\u89c6\u9891|Publish video/.test(e.innerText||''));
  let api=null;try{const entry=performance.getEntriesByType('resource').find(x=>/^https:\/\/api\d+-normal-[^/]+\.tiktokshopglobalselling\.com\//.test(x.name));if(entry){const r=await fetch(`${new URL(entry.name).origin}/api/v3/seller/common/get`,{credentials:'include'});if(r.ok){const b=await r.json();if(Number(b?.code)===0)api=b.data||null;}}}catch{}
  const seller=api?.seller||{}, apiName=String(seller.global_shop_name||'').trim(), apiCountry=String(seller.shop_region||'').trim().toUpperCase();
  const options=(api?.global_seller?.seller_map||[]).map(x=>{const key=String(x.region||'').toUpperCase();return {key,label:`${names[key]||String(x.region_name||key).trim()} (${key})`,current:key===apiCountry,disabled:Number(x.shop_status)!==2};}).filter(x=>/^[A-Z]{2}$/.test(x.key));
  return {name:apiName||name,country:region||flag||apiCountry,country_label:regionControl?.innerText?.trim()||'',origin:location.origin,page_path:location.pathname+location.search,ready:!!(apiName||name)&&!!(region||flag||apiCountry)&&visible(profile),draft_open:draft,source:apiName&&apiCountry?'seller_common_api+native_seller_header':'native_seller_header',api_shop_name:String(seller.shop_name||'').trim(),api_global_shop_name:apiName,api_country_options:options};
}
const contextExpression=`(${readContextDom})()`;
async function readOptionsApi(kind){
  const entry=performance.getEntriesByType('resource').find(x=>/^https:\/\/api\d+-normal-[^/]+\.tiktokshopglobalselling\.com\//.test(x.name));if(!entry)return {ok:false,reason:'seller_api_origin_not_observed'};const origin=new URL(entry.name).origin;
  if(kind==='country'){const r=await fetch(`${origin}/api/v3/seller/common/get`,{credentials:'include'}),b=await r.json();if(!r.ok||Number(b?.code)!==0)return {ok:false,reason:'seller_common_api_failed'};const rows=(b?.data?.global_seller?.seller_map||[]).map(x=>{const key=String(x.region||'').toUpperCase();return {key,label:`${names[key]||String(x.region_name||key).trim()} (${key})`,current:false,disabled:Number(x.shop_status)!==2};}).filter(x=>/^[A-Z]{2}$/.test(x.key));const current=String(b?.data?.seller?.shop_region||'').toUpperCase();rows.forEach(x=>x.current=x.key===current);return {ok:true,source:'seller_common_api',options:[...new Map(rows.map(x=>[x.key,x])).values()]};}
  const r=await fetch(`${origin}/api/v1/seller/workbench/get_all_sellers`,{method:'POST',credentials:'include',headers:{'content-type':'application/json'},body:'{}'}),b=await r.json();if(!r.ok||Number(b?.code)!==0)return {ok:false,reason:'seller_workbench_api_failed'};const rows=Object.values(b?.data?.sellers_data||{}).map(x=>x?.global_seller).filter(Boolean).map(x=>({key:String(x.seller_name||'').trim(),label:String(x.seller_name||'').trim(),current:false,disabled:Number(x.status)!==2})).filter(x=>x.key);return {ok:true,source:'seller_workbench_api',options:[...new Map(rows.map(x=>[x.key,x])).values()]};
}
const optionsApiExpression=kind=>`(${readOptionsApi})(${JSON.stringify(kind)})`;
function fingerprint(context,targetId){if(!context?.ready||!targetId||!HOSTS.has(context.origin))return '';return JSON.stringify([targetId,context.origin,context.name,context.country]);}
function assertExpected(context,expected){if(!expected||typeof expected!=='string'||context.fingerprint!==expected)throw Error('\u4e0a\u4e0b\u6587\u5df2\u53d8\u66f4');}
function optionsDom(kind){
  const visible=e=>{if(!e)return false;const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
  const disabled=e=>{for(let n=e;n&&n!==document.body;n=n.parentElement){if(n.disabled||n.getAttribute('aria-disabled')==='true'||/(?:^|[ -])disabled(?:$|[ -])/.test(n.className||'')||getComputedStyle(n).pointerEvents==='none')return true;}return false;};
  if(kind==='shop')return [...document.querySelectorAll('[data-uid="unified-nav-bar:profile-popover"] [data-uid^="shoppanel:div:"]')].filter(visible).map(e=>({key:e.querySelector('[class*="ub-entityTitle-"]')?.textContent?.trim()||'',label:e.querySelector('[class*="ub-entityTitle-"]')?.textContent?.trim()||'',current:/ub-selected-/.test(e.className),disabled:disabled(e)})).filter(x=>x.key);
  return [...document.querySelectorAll('[data-uid^="gsswitchshop:dropdown:"] label[data-uid^="gsswitchshop:radio:"],[data-uid^="gsswitchshop:radio:"]')].filter(visible).map(e=>{const label=(e.innerText||'').trim(),code=label.match(/\(([A-Z]{2})\)$/)?.[1];return code?{key:code,label,current:e.querySelector('input')?.checked===true,disabled:disabled(e)||e.querySelector('input')?.disabled===true}:null;}).filter(Boolean);
}
const optionsExpression=kind=>`(${optionsDom})(${JSON.stringify(kind)})`;
function menuReadyDom(kind){const root=document.querySelector(kind==='shop'?'[data-uid="unified-nav-bar:profile-popover"]':'[data-uid^="gsswitchshop:dropdown:"],[class*="GSSwitchShop__SwitchCountryMenu"]');if(!root)return false;const r=root.getBoundingClientRect();if(!r.width||!r.height)return false;for(let n=root;n&&n!==document.body;n=n.parentElement){const s=getComputedStyle(n);if(s.display==='none'||s.visibility==='hidden'||s.pointerEvents==='none'||Number(s.opacity)<.99)return false;}return true;}
function pointDom(kind,key){const visible=e=>{if(!e)return false;const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};const selector=kind==='shop'?'[data-uid="unified-nav-bar:profile-popover"] [data-uid^="shoppanel:div:"]':'[data-uid^="gsswitchshop:dropdown:"] label[data-uid^="gsswitchshop:radio:"],[data-uid^="gsswitchshop:radio:"]';const rows=[...document.querySelectorAll(selector)].filter(visible).filter(e=>kind==='shop'?e.querySelector('[class*="ub-entityTitle-"]')?.textContent?.trim()===key:(e.innerText||'').trim().match(/\(([A-Z]{2})\)$/)?.[1]===key);if(rows.length!==1)return {ok:false,reason:'missing_or_ambiguous_option'};const e=rows[0];for(let n=e;n&&n!==document.body;n=n.parentElement){if(n.disabled||n.getAttribute('aria-disabled')==='true'||getComputedStyle(n).pointerEvents==='none')return {ok:false,reason:'disabled_option'};}const r=e.getBoundingClientRect(),x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2),top=document.elementsFromPoint(x,y)[0];return {ok:!!top&&(top===e||e.contains(top)),x,y};}
const pointExpression=(kind,key)=>`(${pointDom})(${JSON.stringify(kind)},${JSON.stringify(key)})`;
async function operate(client,kind,key,expected,targetId,h){
  const read=async()=>{const c=await h.evaluate(client,contextExpression),fp=fingerprint(c,targetId);return {...c,ready:!!fp,fingerprint:fp};};
  const sameSelection=(left,right)=>left?.ready===true&&right?.ready===true&&left.name===right.name&&left.country===right.country;
  const refreshAndRead=async(reference,allowTarget=false)=>{
    if(reference?.draft_open)throw Error('\u5f53\u524d\u6709\u89c6\u9891\u8349\u7a3f\u6216\u7f16\u8f91\u7a97\u53e3');
    if(typeof h.reloadPublishingPage!=='function')throw Error('switch_page_refresh_unavailable');
    await h.reloadPublishingPage(client,reference.origin);
    let stable='';
    const deadline=Date.now()+15000;
    while(Date.now()<deadline){
      try{
        const current=await read();
        if(current.ready&&stable===current.fingerprint){
          const targetSelected=allowTarget&&(kind==='shop'?current.name===key:current.country===key&&current.name===reference.name);
          if(!sameSelection(current,reference)&&!targetSelected)throw Error('\u5237\u65b0\u9875\u9762\u540e\u4e0a\u4e0b\u6587\u5df2\u53d8\u66f4');
          return current;
        }
        stable=current.ready?current.fingerprint:'';
      }catch(error){if(/\u5237\u65b0\u9875\u9762\u540e\u4e0a\u4e0b\u6587\u5df2\u53d8\u66f4/.test(String(error?.message||'')))throw error;stable='';}
      await (h.sleep||((ms)=>new Promise(resolve=>setTimeout(resolve,ms))))(200);
    }
    throw Error('switch_context_not_ready_after_refresh');
  };
  let opened=false,clicked=false;
  const readOptions=async()=>{
    const existing=await h.evaluate(client,optionsExpression(kind));
    if(Array.isArray(existing)&&existing.length){opened=true;return existing;}
    const trigger=kind==='shop'?PROFILE:REGION;
    if(!(await h.clickSelectorSafely(client,trigger))?.ok)throw Error('switch_trigger_unavailable');
    opened=true;
    await h.waitFor(client,`(${menuReadyDom})(${JSON.stringify(kind)})`,v=>v===true,{timeoutMs:5000,intervalMs:100,label:'switch_menu'});
    return (await h.waitFor(client,optionsExpression(kind),v=>Array.isArray(v)&&v.length>0,{timeoutMs:8000,intervalMs:150,label:'switch_options'})).value;
  };
  let before=await read();
  if(!before.ready)throw Error('context_not_ready');
  if(key){
    assertExpected(before,expected);
    if((kind==='shop'?before.name:before.country)===key)return {context:before,verified:true,reused_existing:true,changed:false,submit_attempted:false};
    if(before.draft_open)throw Error('\u5f53\u524d\u6709\u89c6\u9891\u8349\u7a3f\u6216\u7f16\u8f91\u7a97\u53e3');
    if(typeof h.navigateToPublishingPage!=='function')throw Error('publish_page_navigation_unavailable');
    const contextBeforeNavigation=before;
    await h.navigateToPublishingPage(client,before.origin);
    before=await read();
    // Opening the publishing hub may redirect the generic Seller Center host
    // to a regional host. The CDP target and seller/country must stay the
    // same; the allowlisted origin may change as part of that navigation.
    if(!before.ready||before.name!==contextBeforeNavigation.name||before.country!==contextBeforeNavigation.country)throw Error('上下文已变更');
    expected=before.fingerprint;
    if(before.draft_open)throw Error('\u5f53\u524d\u6709\u89c6\u9891\u8349\u7a3f\u6216\u7f16\u8f91\u7a97\u53e3');
  }
  if(before.draft_open)throw Error('\u5f53\u524d\u6709\u89c6\u9891\u8349\u7a3f\u6216\u7f16\u8f91\u7a97\u53e3');
  const trigger=kind==='shop'?PROFILE:REGION;
  try{
    let rows;
    try{
      rows=await readOptions();
      opened=true;
    }catch(error){
      const message=String(error?.message||'');
      if(!/switch_(?:menu|options)/i.test(message)||!/(?:\u8d85\u65f6|timeout)/i.test(message))throw error;
      // A blank switch menu is commonly a transient page/network load issue.
      // Refresh only when no draft is open, then verify that the active shop
      // and country are unchanged before reading the menu again.
      before=await refreshAndRead(before);
      expected=before.fingerprint;
      rows=await readOptions();
      opened=true;
    }
    if(new Set(rows.map(x=>x.key)).size!==rows.length)throw Error('ambiguous_switch_options');
    if(!key)return {context:before,options:rows,complete:true,selection_changed:false,submit_attempted:false};
    const chosen=rows.find(x=>x.key===key);
    if(!chosen||chosen.disabled)throw Error('\u4e0d\u53ef\u9009\u62e9');
    before=await read();
    assertExpected(before,expected);
    const expr=pointExpression(kind,key),p=(await h.waitFor(client,expr,v=>v?.ok,{timeoutMs:3000,intervalMs:100,label:'switch_option'})).value;
    if(!await h.clickAt(client,p,expr))throw Error('switch_option_changed');
    clicked=true;
    const deadline=Date.now()+(Number(h.switchVerifyTimeoutMs)||25000);let stable='';
    while(Date.now()<deadline){
      try{
        const after=await read();
        if(after.ready&&(kind==='shop'?after.name===key:after.country===key&&after.name===before.name)){
          if(stable===after.fingerprint)return {context:after,previous_context:before,changed:true,verified:true,submit_attempted:false};
          stable=after.fingerprint;
        }else stable='';
      }catch{stable='';}
      await (h.sleep||((ms)=>new Promise(resolve=>setTimeout(resolve,ms))))(Math.min(200,Math.max(0,deadline-Date.now())));
    }
    // The click can be accepted while Seller Center's header/API readback is
    // still stale. Reload the publishing page once and trust only a stable,
    // exact post-refresh context; never click the shop a second time blindly.
    const refreshed=await refreshAndRead(before,true);
    if(refreshed.ready&&(kind==='shop'?refreshed.name===key:refreshed.country===key&&refreshed.name===before.name)){
      return {context:refreshed,previous_context:before,changed:true,verified:true,recovered_after_refresh:true,submit_attempted:false};
    }
    if(!sameSelection(refreshed,before))throw Error('\u5237\u65b0\u9875\u9762\u540e\u4e0a\u4e0b\u6587\u5df2\u53d8\u66f4');
    throw Error('switch_not_verified');
  }finally{
    if(opened&&!clicked){try{if((await h.evaluate(client,optionsExpression(kind))).length)await h.clickSelectorSafely(client,trigger);}catch{}}
  }
}
module.exports={contextExpression,optionsApiExpression,fingerprint,assertExpected,optionsExpression,pointExpression,operate};
