"""Combined entry: one process serves the official app + BOTH plugin groups.

Layout (per the user's architecture decision):
    Infinite-Canvas/              <- main file (official, imported, never modified)
    Infinite-Canvas-ext/          <- colleague's plugin group (imported, never modified)
    Infinite-Canvas-ext.feng/     <- user's plugin group (imported)

Single uvicorn process, single port (default 3000). Both plugin groups hang on
the same FastAPI app object from the official main module.

Why module renaming: the colleague group uses plain `services/` and `routers/`
packages; the feng group uses `feng_services/` and `feng_routers/` so both can
be imported in the same process without namespace clashes.

Load order matters: the colleague bootstrap owns `upstream.API_ENV_FILE`
(its api.env configuration); the feng bootstrap intentionally does not
override it. Colleague first, feng second.
"""
from __future__ import annotations

import importlib.util
import os
import sys

CANVAS_ROOT = os.path.dirname(os.path.abspath(__file__))
APP_DIR = os.path.join(CANVAS_ROOT, "Infinite-Canvas")
COLLEAGUE_EXT = os.path.join(CANVAS_ROOT, "Infinite-Canvas-ext")
FENG_EXT = os.path.join(CANVAS_ROOT, "Infinite-Canvas-ext.feng")

for _p in (COLLEAGUE_EXT, FENG_EXT, APP_DIR):
    if _p not in sys.path:
        sys.path.insert(0, _p)

os.chdir(APP_DIR)

import main as upstream  # noqa: E402

app = upstream.app


def _load_bootstrap(name: str, path: str):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"无法加载插件入口: {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


# 1) Colleague plugin group first (it owns upstream.API_ENV_FILE / api.env + TK / Ziniao).
_tk_bootstrap_path = os.path.join(COLLEAGUE_EXT, "services", "tk", "tk_bootstrap.py")
if os.path.isfile(_tk_bootstrap_path):
    _load_bootstrap("colleague_ext_bootstrap", _tk_bootstrap_path)
else:
    _load_bootstrap("colleague_ext_bootstrap", os.path.join(COLLEAGUE_EXT, "ext_bootstrap.py"))
# 2) User's feng plugin group (/feng static, video-clip API, canvas injection).
disable_feng = os.environ.get("DISABLE_FENG_EXT", "").strip().lower() in ("1", "true", "yes")
if not disable_feng:
    _load_bootstrap("feng_ext_bootstrap", os.path.join(FENG_EXT, "ext_bootstrap.py"))
else:
    print("[CombinedBootstrap] 环境变量 DISABLE_FENG_EXT=1 已生效，已禁用 feng 插件组，仅运行同事插件。")

