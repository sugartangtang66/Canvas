"""Infinite-Canvas-ext.feng bootstrap — Modular Feature Plugin Architecture.

All features reside in `features/*/` and are automatically discovered & registered by FeatureManager.
The official Infinite-Canvas/ tree and colleague's Infinite-Canvas-ext/ are NEVER modified.
"""
from __future__ import annotations

import os
import sys

EXT_DIR = os.path.dirname(os.path.abspath(__file__))
APP_DIR = os.path.abspath(os.path.join(EXT_DIR, "..", "Infinite-Canvas"))
EXT_STATIC_DIR = os.path.join(EXT_DIR, "static")
EXT_FEATURES_DIR = os.path.join(EXT_DIR, "features")
EXT_DATA_DIR = os.path.join(EXT_DIR, "data")
EXT_API_ENV_FILE = os.path.join(EXT_DATA_DIR, "api.env")

if EXT_DIR not in sys.path:
    sys.path.insert(0, EXT_DIR)
if APP_DIR not in sys.path:
    sys.path.insert(0, APP_DIR)

os.chdir(APP_DIR)

import main as upstream  # noqa: E402
from fastapi.responses import HTMLResponse  # noqa: E402
from fastapi.staticfiles import StaticFiles  # noqa: E402

from feature_loader import FeatureManager  # noqa: E402

os.makedirs(EXT_DATA_DIR, exist_ok=True)
if not os.path.exists(EXT_API_ENV_FILE):
    with open(EXT_API_ENV_FILE, "a", encoding="utf-8"):
        pass

app = upstream.app

# 1. 静态资源路由挂载
app.mount("/feng/features", StaticFiles(directory=EXT_FEATURES_DIR), name="feng_features")
if os.path.isdir(EXT_STATIC_DIR):
    app.mount("/feng", StaticFiles(directory=EXT_STATIC_DIR), name="feng")

# 2. 自动发现并挂载所有独立特性插件（Backend Services / Routers / Patches）
feature_manager = FeatureManager(app, upstream)
feature_manager.discover_and_load()


# 3. 动态前端脚本注入中间件
@app.middleware("http")
async def feng_features_inject(request, call_next):
    """Dynamically inject active feature assets into canvas and list pages."""
    if request.method != "GET":
        return await call_next(request)

    path = request.url.path.lower()
    page_name = ""
    if "canvas-list" in path:
        page_name = "canvas-list.html"
    elif "smart-canvas" in path:
        page_name = "smart-canvas.html"
    elif "canvas" in path:
        page_name = "canvas.html"
    elif path in ("", "/", "/index.html"):
        page_name = "index.html"

    if not page_name:
        return await call_next(request)

    response = await call_next(request)
    content_type = response.headers.get("content-type", "")
    if "text/html" not in content_type:
        return response

    chunks = []
    async for chunk in response.body_iterator:
        chunks.append(chunk)
    body = b"".join(chunks)

    try:
        text = body.decode("utf-8")
    except Exception:
        return response

    if "</body>" not in text:
        return response

    injections = feature_manager.get_injections(page_name)
    if not injections:
        return response

    html = text.replace("</body>", injections + "\n</body>", 1)
    headers = dict(response.headers)
    headers.pop("content-length", None)
    return HTMLResponse(
        html,
        status_code=response.status_code,
        headers=headers,
    )
