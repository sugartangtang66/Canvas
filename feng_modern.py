"""Opt-in three-layer launch; keep both original launchers unchanged."""
import os
from pathlib import Path

os.environ['DISABLE_FENG_EXT'] = '0'
from combined_bootstrap import app, APP_DIR
import ext_bootstrap as colleague

static = Path(APP_DIR) / 'static'
for name in ('index.html', 'canvas-list.html', 'canvas.html', 'js/canvas.js'):
    if not (static / name).is_file():
        raise RuntimeError(f'Missing modern asset: {name}')
# Keep the existing HTML injection and API middleware; change asset source only.
colleague.LEGACY_STATIC_DIR = str(static.resolve())
