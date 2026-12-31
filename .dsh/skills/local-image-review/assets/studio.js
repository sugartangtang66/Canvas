// Legacy file pages keep their original URL and storage. New batches use frames.
(() => {
  const bar = document.createElement('div');
  bar.id = 'reviewTabs';
  const legacy = document.querySelector('header .grow');
  if (legacy) legacy.before(bar); else document.body.prepend(bar);
  const style = document.createElement('style');
  style.textContent = `#reviewTabs{display:flex;gap:5px;padding:5px;background:#101722;border-radius:10px}
    #reviewTabs button{white-space:nowrap;border:0;background:transparent;color:#bac9de;padding:8px 14px;cursor:pointer;font:600 14px system-ui}
    #reviewTabs button[aria-pressed=true]{background:#2469ce;color:white;border-radius:7px}
    iframe.reviewPane{position:fixed;left:0;width:100%;bottom:0;border:0;background:#131924;z-index:200}
    body.multi main,body.multi header .pill{visibility:hidden}body.multi{overflow:hidden}
    body.multi>header{position:fixed;inset:0 0 auto;z-index:201}`;
  document.head.append(style);
  const panes = [null, null];
  const fit = () => {
    const y = (bar.closest('header') || bar).getBoundingClientRect().bottom;
    for (const frame of panes) if (frame) frame.style.height = `calc(100% - ${y}px)`;
  };
  const urls = window.reviewUrls;
  ['四宫格开发评审', '多视角成品评审'].forEach((label, i) => {
    const button = document.createElement('button');
    button.textContent = label;
    bar.append(button);
    button.onclick = () => {
      document.body.classList.toggle('multi', !!legacy && i === 1);
      if (urls[i] && !panes[i]) {
        const frame = document.createElement('iframe');
        frame.className = 'reviewPane';
        frame.title = label;
        frame.src = urls[i];
        document.body.append(frame);
        panes[i] = frame;
      }
      panes.forEach((frame, n) => {
        bar.children[n].setAttribute('aria-pressed', String(n === i));
        if (frame) frame.hidden = n !== i;
      });
      fit();
    };
  });
  addEventListener('resize', fit);
  bar.firstChild.click();
})();
