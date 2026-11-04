(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  let coverHooksInstalled = false;
  let refreshInFlight = null;
  let refreshPending = false;

  ext.cardId = function(card){
    const link = card.querySelector('a[href*="canvas="], a[href*="id="], a[href*="/canvas"]');
    const href = link?.getAttribute('href') || card.getAttribute('onclick') || '';
    const match = href.match(/[?&](?:canvas|id)=([^&'")]+)/) || href.match(/canvas\/([^?&'")]+)/);
    if(match) return decodeURIComponent(match[1]);
    return card.dataset.canvasId || card.getAttribute('data-id') || '';
  };

  ext.applyCoversToCards = function(root){
    const scope = root && root.querySelectorAll ? root : document;
    const cards = scope.querySelectorAll('.ws-card, .canvas-card, [data-canvas-id]');
    for(const card of cards){
      const id = ext.cardId(card);
      const cover = id ? ext.state.covers.get(id) : '';
      if(!id) continue;
      if(!cover){
        if(card.dataset.customCoverUrl){
          card.removeAttribute('data-custom-cover-url');
          card.classList.remove('has-custom-cover');
          card.querySelector('.custom-canvas-cover,.ws-card-cover')?.remove();
        }
        continue;
      }
      const host = card.querySelector('.ws-card-top') || card;
      let wrap = card.querySelector('.custom-canvas-cover,.ws-card-cover');
      if(card.dataset.customCoverUrl === cover && wrap){
        const titleEl = card.querySelector('.ws-card-title');
        if(titleEl && wrap.nextElementSibling !== titleEl){
          card.insertBefore(wrap, titleEl);
        }
        const img = wrap.querySelector('img');
        if(img && img.getAttribute('src') !== cover) img.setAttribute('src', cover);
        continue;
      }
      card.setAttribute('data-custom-cover-url', cover);
      card.classList.add('has-custom-cover');
      if(!wrap){
        wrap = document.createElement('div');
        wrap.className = 'custom-canvas-cover';
      }
      const titleEl = card.querySelector('.ws-card-title');
      if(titleEl) card.insertBefore(wrap, titleEl);
      else card.appendChild(wrap);
      wrap.innerHTML = `<img src="${cover.replace(/"/g, '&quot;')}" alt="">`;
    }
  };

  ext.installCoverHooks = function(){
    if(coverHooksInstalled) return;
    coverHooksInstalled = true;
    const patch = (name) => {
      const original = window[name];
      if(typeof original !== 'function' || original.__coverPatched) return;
      const wrapped = async function(...args){
        const result = await original.apply(this, args);
        try{
          if(name === 'loadAll') ext.scheduleCoverRefresh?.(250);
          ext.scheduleDomWork?.('covers:apply', () => ext.applyCoversToCards?.());
        }catch(_e){}
        return result;
      };
      wrapped.__coverPatched = true;
      window[name] = wrapped;
    };
    patch('renderBoard');
    patch('loadAll');
  };

  ext.refreshCovers = async function(){
    if(refreshInFlight){
      refreshPending = true;
      return refreshInFlight;
    }
    refreshInFlight = (async () => {
    try{
      const res = await fetch(ext.api.list, {cache:'no-store'});
      if(!res.ok) return;
      const data = await res.json();
      ext.state.covers.clear();
      for(const c of data.canvases || []){
        if(c.cover_url) ext.state.covers.set(String(c.id), String(c.cover_url));
      }
      ext.scheduleDomWork?.('covers:apply', () => ext.applyCoversToCards?.());
    }catch(_e){}
    })().finally(() => {
      refreshInFlight = null;
      if(refreshPending){
        refreshPending = false;
        ext.scheduleCoverRefresh?.(500);
      }
    });
    return refreshInFlight;
  };
})();
