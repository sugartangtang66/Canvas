(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  const state = ext.performance = ext.performance || {};
  if(state.installed) return;
  state.installed = true;

  let performanceFlag = '';
  try { performanceFlag = String(localStorage.getItem('canvasExtPerformance') || ''); }
  catch(_err) {}
  const disabled = performanceFlag.toLowerCase() === 'off';
  if(disabled) return;

  const NODE_PREVIEW_SIZE = 512;
  const RUN_REFRESH_DELAY = 48;

  function getGlobal(name){
    try { return eval(name); }
    catch(_err) { return undefined; }
  }

  function hasFunction(name){
    return typeof getGlobal(name) === 'function';
  }

  function previewUrl(url, size){
    if(hasFunction('canvasMediaPreviewUrl')) return canvasMediaPreviewUrl(url, size || NODE_PREVIEW_SIZE);
    if(hasFunction('canvasDisplayMediaUrl')) return canvasDisplayMediaUrl(url);
    return url || '';
  }

  function originalUrl(url, name){
    if(hasFunction('canvasDisplayMediaUrl')) return canvasDisplayMediaUrl(url, name || '');
    return url || '';
  }

  function downloadName(url){
    if(hasFunction('outputDownloadName')) return outputDownloadName(url);
    const clean = String(url || '').split(/[?#]/)[0];
    return clean.split('/').pop() || 'output.png';
  }

  function setImgSource(img, src, sourceUrl){
    if(!img) return;
    img.dataset.canvasExtSourceUrl = sourceUrl || src || '';
    if(!src){
      img.removeAttribute('src');
      return;
    }
    if(img.getAttribute('src') !== src) img.src = src || '';
  }

  function normalizedPreviewSize(size){
    const value = Math.max(64, Math.round(Number(size) || NODE_PREVIEW_SIZE));
    return Math.min(NODE_PREVIEW_SIZE, value);
  }

  function patchCanvasPreviewSize(){
    let patched = false;
    if(hasFunction('canvasPreviewImgHtml')){
      const original = canvasPreviewImgHtml;
      canvasPreviewImgHtml = function canvasExtPreviewImgHtmlCapped(url, size=512, attrs=''){
        return original.call(this, url, normalizedPreviewSize(size), attrs);
      };
      patched = true;
    }
    if(hasFunction('canvasVideoPreviewHtml')){
      const originalVideo = canvasVideoPreviewHtml;
      canvasVideoPreviewHtml = function canvasExtVideoPreviewHtmlCapped(url, size=512, attrs=''){
        return originalVideo.call(this, url, normalizedPreviewSize(size), attrs);
      };
      patched = true;
    }
    state.nodePreviewSize = NODE_PREVIEW_SIZE;
    return patched;
  }

  function patchSelectedImageResolution(){
    if(!hasFunction('syncCanvasSelectedImageResolution')) return false;

    if(hasFunction('preloadCanvasSelectedHighRes')){
      preloadCanvasSelectedHighRes = function canvasExtSkipSelectedHighRes(){
        return Promise.resolve(false);
      };
    }

    syncCanvasSelectedImageResolution = function canvasExtKeepSelectedPreview(root){
      const scope = root || getGlobal('nodesEl') || document;
      scope.querySelectorAll?.('.node img[data-preview-src][data-original-src]').forEach(img => {
        delete img.dataset.selectedHighResTarget;
        const preview = img.dataset.previewSrc || '';
        if(preview && img.getAttribute('src') !== preview) img.src = preview;
      });
    };

    try {
      if(typeof canvasSelectedHighResTimer !== 'undefined' && canvasSelectedHighResTimer){
        clearTimeout(canvasSelectedHighResTimer);
        canvasSelectedHighResTimer = 0;
      }
    } catch(_err) {}

    state.selectedPreviewOnly = true;
    return true;
  }

  function patchOriginalDimensionMeasure(){
    if(!hasFunction('measureCanvasOriginalImageNodes')) return false;

    measureCanvasOriginalImageNodes = function canvasExtSkipOriginalDimensionMeasure(root){
      const scope = root || getGlobal('nodesEl') || document;
      scope.querySelectorAll?.('.image-node img[data-original-src]').forEach(imgEl => {
        if(imgEl.dataset.previewKind === 'video') return;
        const nodeEl = imgEl.closest?.('.image-node');
        const nodeId = nodeEl?.dataset?.id || '';
        const node = Array.isArray(getGlobal('nodes')) ? nodes.find(n => n.id === nodeId) : null;
        if(!node || node.type !== 'image') return;
        delete node._naturalSizeLoading;
      });
    };

    state.skipOriginalDimensionMeasure = true;
    return true;
  }

  function loadComparePreviewImages(){
    if(!getGlobal('currentOutputLightboxUrl')) return;
    const resultUrl = currentOutputLightboxUrl || '';
    const compareUrl = currentOutputCompareUrl || '';
    setImgSource(outputCompareResult, originalUrl(resultUrl, downloadName(resultUrl)), resultUrl);
    if(compareUrl) setImgSource(outputCompareOriginal, originalUrl(compareUrl, downloadName(compareUrl)), compareUrl);
    else setImgSource(outputCompareOriginal, '', '');
  }

  function patchOutputLightbox(){
    if(!hasFunction('openOutputLightbox')) return false;
    if(typeof outputLightbox === 'undefined' || !outputLightbox) return false;

    setOutputCompareMode = function canvasExtSetOutputCompareMode(active){
      outputPreview.classList.toggle('compare-mode', Boolean(active));
      if(active){
        outputCompareOriginalWrap.style.clipPath = 'inset(0 50% 0 0)';
        outputCompareSlider.style.left = '50%';
        loadComparePreviewImages();
      } else {
        setImgSource(outputCompareResult, '', '');
        setImgSource(outputCompareOriginal, '', '');
      }
    };

    openOutputLightbox = function canvasExtOpenOutputLightbox(url, out){
      if(!url) return;
      resetOutputPreviewZoom();
      currentOutputLightboxOutId = out?.id || '';
      currentOutputLightboxUrl = url;
      const meta = outputMetaFor(url, out);
      markOutputViewed(out, url);
      setupOutputPromptPanel(meta);
      outputResolutionText('--', meta);
      currentOutputCompareUrl = outputCompareUrlFor(url, out);
      setOutputCompareMode(false);

      const groupDownloadItems = out?.type === 'group' ? groupImageItems(out) : [];
      if(outputDownloadAllBtn){
        outputDownloadAllBtn.style.display = groupDownloadItems.length > 1 ? 'flex' : 'none';
        outputDownloadAllBtn.onclick = e => {
          e.stopPropagation();
          if(currentOutputLightboxOutId) downloadGroupNodeImages(currentOutputLightboxOutId);
        };
      }

      const videoMode = mediaKindForOutputItem(meta && Object.keys(meta).length ? {...meta, url} : url) === 'video';
      outputLightboxImg.style.display = videoMode ? 'none' : 'block';
      outputLightboxVideo.style.display = videoMode ? 'block' : 'none';
      outputCompareResult.style.display = videoMode ? 'none' : 'block';
      outputCompareOriginal.style.display = videoMode ? 'none' : 'block';

      if(videoMode){
        setImgSource(outputLightboxImg, '', '');
        setImgSource(outputCompareResult, '', '');
        setImgSource(outputCompareOriginal, '', '');
        outputLightboxVideo.onloadedmetadata = () => {
          outputResolutionText(outputLightboxVideo.videoWidth && outputLightboxVideo.videoHeight
            ? `${outputLightboxVideo.videoWidth} x ${outputLightboxVideo.videoHeight}`
            : 'Video', meta);
        };
        outputLightboxVideo.src = originalUrl(url, downloadName(url));
        outputPreview.ondblclick = null;
        outputDownloadBtn.onclick = e => {
          e.stopPropagation();
          downloadUrl(url, downloadName(url)).catch(err => alert(err.message || 'download failed'));
        };
        outputLightbox.classList.add('open');
        refreshIcons(outputLightbox);
        return;
      }

      outputLightboxVideo.pause();
      outputLightboxVideo.src = '';
      outputLightboxImg.draggable = false;
      outputCompareResult.draggable = false;
      outputCompareOriginal.draggable = false;
      outputLightboxImg.onload = () => {
        outputResolutionText(`${outputLightboxImg.naturalWidth} x ${outputLightboxImg.naturalHeight}`, meta);
      };
      setImgSource(outputLightboxImg, originalUrl(url, downloadName(url)), url);
      outputPreview.ondblclick = e => {
        e.stopPropagation();
        if(!currentOutputCompareUrl) return;
        setOutputCompareMode(!outputPreview.classList.contains('compare-mode'));
      };
      outputDownloadBtn.onclick = e => {
        e.stopPropagation();
        downloadUrl(url, downloadName(url)).catch(err => alert(err.message || 'download failed'));
      };
      outputLightbox.classList.add('open');
      refreshIcons(outputLightbox);
    };

    state.lightboxOriginalImage = true;
    return true;
  }

  function patchRunRefreshBatching(){
    if(!hasFunction('refreshRunNodes') || !hasFunction('refreshNodes')) return false;
    const pendingIds = new Set();
    let timer = 0;

    function flush(){
      timer = 0;
      if(!pendingIds.size) return;
      const ids = Array.from(pendingIds);
      pendingIds.clear();
      refreshNodes(ids);
    }

    refreshRunNodes = function canvasExtBatchedRefreshRunNodes(node, out){
      if(node?.id) pendingIds.add(node.id);
      if(out?.id) pendingIds.add(out.id);
      if(timer) return;
      timer = setTimeout(() => {
        const raf = window.requestAnimationFrame || (cb => setTimeout(cb, 16));
        raf(flush);
      }, RUN_REFRESH_DELAY);
    };

    state.runRefreshDelay = RUN_REFRESH_DELAY;
    return true;
  }

  function install(){
    const installed = {
      nodePreview1k: patchCanvasPreviewSize(),
      selectedPreviewOnly: patchSelectedImageResolution(),
      skipOriginalDimensionMeasure: patchOriginalDimensionMeasure(),
      lightboxPreview: patchOutputLightbox(),
      batchedRunRefresh: patchRunRefreshBatching()
    };
    state.patches = installed;
    if(window.console?.debug) console.debug('[canvas-ext] performance patches', installed);
  }

  install();
})();
