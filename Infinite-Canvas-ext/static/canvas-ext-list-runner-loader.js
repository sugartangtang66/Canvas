(function(){
  // The studio shell already owns background recovery. A standalone list tab
  // loads the full runners itself so direct access keeps the same behavior.
  if(window.top !== window) return;

  const current = document.currentScript?.src || '/custom/canvas-ext-list-runner-loader.js';
  const base = new URL(current, location.href);
  for(const filename of ['canvas-ext-background-runner.js', 'canvas-ext-batch-runner.js']){
    if(document.querySelector(`script[src*="/${filename}"]`)) continue;
    const url = new URL(base.href);
    url.pathname = url.pathname.replace(/[^/]+$/, filename);
    url.search = '';
    const script = document.createElement('script');
    script.src = url.href;
    script.async = false;
    document.head.appendChild(script);
  }
})();
