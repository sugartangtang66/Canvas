(() => {
  'use strict';

  async function runCleanupWhenCanvasOpens() {
    try {
      // The server can still inject this script after the feature was disabled.
      const response = await fetch('/feng/features/orphan-media-cleanup/manifest.json', { cache: 'no-store' });
      if (!response.ok || (await response.json())?.enabled !== true) return;
      await fetch('/api/orphan-media-cleanup/run', { method: 'POST' });
    } catch (error) {
      console.warn('[orphan-media-cleanup] cleanup request failed', error);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', runCleanupWhenCanvasOpens, { once: true });
  } else {
    runCleanupWhenCanvasOpens();
  }
})();
