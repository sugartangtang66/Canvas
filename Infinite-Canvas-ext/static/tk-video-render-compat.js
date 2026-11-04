(function(){
  const ext = window.CanvasExt = window.CanvasExt || {};
  if(ext.tkVideoRenderCompatInstalled) return;

  if(typeof window.renderVideoBody === 'function'){
    const originalRender = window.renderVideoBody;
    window.renderVideoBody = function(node){
      const hadOwnValue = Object.prototype.hasOwnProperty.call(window, 'happyHorseI2V');
      if(!hadOwnValue) window.happyHorseI2V = false;
      try {
        return originalRender.apply(this, arguments);
      } finally {
        if(!hadOwnValue) delete window.happyHorseI2V;
      }
    };
  }

  if(typeof window.failCanvasVideoTask === 'function'){
    const originalFail = window.failCanvasVideoTask;
    window.failCanvasVideoTask = function(taskId, message){
      const text = String(message || '');
      const upstreamClientRejection = /\bupstream\s+http\s+4\d\d\b|InputImageSensitiveContentDetected|PrivacyInformation/i.test(text);
      const transient = !upstreamClientRejection && /failed to fetch|network error|networkerror|timed? ?out|abort(?:ed)?|\b(?:408|429|500|502|503|504)\b/i.test(text);
      if(!transient || typeof window.findPendingTask !== 'function' || typeof window.pollCanvasVideoTask !== 'function'){
        return originalFail.apply(this, arguments);
      }

      const found = window.findPendingTask(taskId);
      const pending = found && found.pending;
      if(!pending || pending.failed || pending.canvasTaskType !== 'online-video'){
        return originalFail.apply(this, arguments);
      }

      pending.querying = false;
      pending.canvasTaskStatus = 'running';
      pending.tkPollRetryCount = Number(pending.tkPollRetryCount || 0) + 1;
      const delay = Math.min(30000, 2000 * (2 ** Math.min(pending.tkPollRetryCount - 1, 4)));
      if(typeof window.refreshRunNodes === 'function') window.refreshRunNodes(null, found.out);
      if(typeof window.scheduleSave === 'function') window.scheduleSave();
      window.setTimeout(() => {
        const current = window.findPendingTask(taskId);
        if(current && !current.pending.failed){
          window.pollCanvasVideoTask(taskId, {cascadeTargetId:current.pending.cascadeTargetId || ''});
        }
      }, delay);
    };
  }
  ext.tkVideoRenderCompatInstalled = true;
})();
