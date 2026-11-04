"""Bootstrap the TK extension on top of the existing Canvas extension app."""
from __future__ import annotations

import os
import sys
import json
import importlib.util
from pathlib import Path


TK_ROOT = Path(__file__).resolve().parents[2]
APP_ROOT = (TK_ROOT / ".." / "Infinite-Canvas").resolve()

for path in (APP_ROOT, TK_ROOT):
    value = str(path)
    # Keep the formal extension and upstream application ahead of any inherited
    # working-directory entries so the intended modules always load.
    while value in sys.path:
        sys.path.remove(value)
    sys.path.insert(0, value)

os.chdir(APP_ROOT)

# Import the Canvas extension as the application base, then mount TK routes
# from this same formal extension directory. The upstream tree remains intact.
import ext_bootstrap as canvas_bootstrap  # noqa: E402
from fastapi import Request  # noqa: E402
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse  # noqa: E402
from fastapi.staticfiles import StaticFiles  # noqa: E402
from services.tk.tk_aixoras_video_service import generate_aixoras_video, is_aixoras_video_request  # noqa: E402
from services.tk.tk_grok_video_service import generate_grok_chat_video, is_grok_chat_video_request  # noqa: E402
from services.bblabu_grok_video_service import generate_bblabu_grok_video, is_bblabu_grok_video_request  # noqa: E402
from services.hh_grok_video_service import generate_hh_grok_video, is_hh_grok_video_request  # noqa: E402
from services.jumai_wan_video_service import generate_jumai_wan_video, is_jumai_wan_video_request  # noqa: E402
from services.xk_grok_video_service import generate_xk_grok_video, is_xk_grok_video_request  # noqa: E402
from services.ener_grok_video_service import generate_ener_grok_video, is_ener_grok_video_request  # noqa: E402
from services.tk import tk_accio_image_service  # noqa: E402
from services.tk import tk_accio_session_service  # noqa: E402
from services.tk import tk_accio_video_service  # noqa: E402
from services.tk import tk_accio_video_task_service  # noqa: E402

router_path = TK_ROOT / "routers" / "tk_router.py"
router_spec = importlib.util.spec_from_file_location("tk_extension_router", router_path)
if router_spec is None or router_spec.loader is None:
    raise RuntimeError(f"Unable to load TK router: {router_path}")
tk_router_module = importlib.util.module_from_spec(router_spec)
router_spec.loader.exec_module(tk_router_module)
tk_router = tk_router_module.router


# The Ziniao workflow is deliberately loaded as a separate router.  Keep the
# optional existence check so an older checkout can still start the TK
# workbench while the extension files are being installed or upgraded.
ziniao_router_path = TK_ROOT / "routers" / "ziniao_router.py"
ziniao_router = None
if ziniao_router_path.is_file():
    ziniao_spec = importlib.util.spec_from_file_location("tk_ziniao_router", ziniao_router_path)
    if ziniao_spec is None or ziniao_spec.loader is None:
        raise RuntimeError(f"Unable to load Ziniao router: {ziniao_router_path}")
    ziniao_router_module = importlib.util.module_from_spec(ziniao_spec)
    ziniao_spec.loader.exec_module(ziniao_router_module)
    ziniao_router = ziniao_router_module.router


app = canvas_bootstrap.app
app.include_router(tk_router)
if ziniao_router is not None:
    app.include_router(ziniao_router)
app.mount(
    "/tk-static",
    StaticFiles(directory=str(TK_ROOT / "static")),
    name="tk-static",
)

_canvas_inject_assets = canvas_bootstrap._inject_assets


def _tk_asset_url(filename: str) -> str:
    """Return a cache-busted URL for an extension asset."""
    path = TK_ROOT / "static" / filename
    version = int(path.stat().st_mtime) if path.is_file() else 0
    return f"/tk-static/{filename}?v={version}"


def _inject_tk_canvas_assets(html: str, *, headless: bool = False, page_name: str = "") -> str:
    rendered = _canvas_inject_assets(html, headless=headless, page_name=page_name)
    # The legacy root (`/`) serves `index.html`, which contains the Canvas
    # workspace behind the "无限画布" navigation item.  Users normally stay
    # on that page, so the TK node must be injected there as well as on the
    # dedicated `/legacy-canvas` route.  The node self-gates until Canvas
    # globals are available, so loading it on the surrounding shell is safe.
    if headless or str(page_name or "").lower() not in {"canvas.html", "index.html"}:
        return rendered

    # Keep the original BC node and the Ziniao node as separate assets.  The
    # latter self-registers its own node type and CSS namespace, so both can
    # safely be present in the same Canvas page.
    asset_pairs = (
        ("tk-publish-node.css", "tk-publish-node.js"),
        ("ziniao-manual-publish-node.css", "ziniao-manual-publish-node.js"),
        ("ziniao-control-node.css", "ziniao-control-node.js"),
    )
    for css_name, js_name in asset_pairs:
        css_path = TK_ROOT / "static" / css_name
        js_path = TK_ROOT / "static" / js_name
        if css_path.is_file() and f"/tk-static/{css_name}" not in rendered:
            css_url = _tk_asset_url(css_name)
            tag = f'<link rel="stylesheet" href="{css_url}">\n'
            rendered = rendered.replace("</head>", tag + "</head>", 1) if "</head>" in rendered else tag + rendered
        if js_path.is_file() and f"/tk-static/{js_name}" not in rendered:
            js_url = _tk_asset_url(js_name)
            tag = f'<script defer src="{js_url}"></script>\n'
            rendered = rendered.replace("</body>", tag + "</body>", 1) if "</body>" in rendered else rendered + tag
    routing_script = TK_ROOT / "static" / "tk-accio-routing-labels.js"
    if routing_script.is_file() and "/tk-static/tk-accio-routing-labels.js" not in rendered:
        tag = f'<script defer src="{_tk_asset_url("tk-accio-routing-labels.js")}"></script>\n'
        rendered = rendered.replace("</body>", tag + "</body>", 1) if "</body>" in rendered else rendered + tag
    video_compat_script = TK_ROOT / "static" / "tk-video-render-compat.js"
    if video_compat_script.is_file() and "/tk-static/tk-video-render-compat.js" not in rendered:
        tag = f'<script defer src="{_tk_asset_url("tk-video-render-compat.js")}"></script>\n'
        rendered = rendered.replace("</body>", tag + "</body>", 1) if "</body>" in rendered else rendered + tag
    return rendered


# This composed entry point adds TK assets while preserving the Canvas
# extension asset pipeline.
canvas_bootstrap._inject_assets = _inject_tk_canvas_assets

# Keep the Accio Sentinel pacing fix in the integrated extension.  The Canvas
# extension's image dispatcher resolves this global at request time, while
# the custom router holds its own imported reference.
import sys as _sys  # noqa: E402

_accio_gateway_module = _sys.modules["services.accio_agent_gateway_service"]
_accio_phoenix_module = _sys.modules["services.accio_phoenix_direct_service"]
_accio_router_module = _sys.modules["routers.accio_agent_ext"]
tk_accio_image_service.install(_accio_gateway_module)
tk_accio_session_service.install(_accio_phoenix_module)
tk_accio_video_service.install(_accio_gateway_module, _accio_phoenix_module)
tk_accio_video_task_service.install(canvas_bootstrap)
# The extension bootstrap and router import these functions by value, so update
# their references after installing the TK-only adapters.
canvas_bootstrap.accio_agent_provider_stub = _accio_gateway_module.accio_agent_provider_stub
canvas_bootstrap.agent_gateway_status = _accio_gateway_module.agent_gateway_status
canvas_bootstrap.submit_accio_agent_video = _accio_gateway_module.submit_accio_agent_video
canvas_bootstrap.estimate_accio_agent_video = _accio_gateway_module.estimate_accio_agent_video
_accio_router_module.accio_agent_provider_stub = _accio_gateway_module.accio_agent_provider_stub
_accio_router_module.agent_gateway_status = _accio_gateway_module.agent_gateway_status
_accio_router_module.submit_accio_agent_video = _accio_gateway_module.submit_accio_agent_video
_accio_router_module.estimate_accio_agent_video = _accio_gateway_module.estimate_accio_agent_video
canvas_bootstrap.generate_accio_agent_image = tk_accio_image_service.generate_accio_agent_image
_accio_gateway_module.generate_accio_agent_image = tk_accio_image_service.generate_accio_agent_image
_accio_router_module.generate_accio_agent_image = tk_accio_image_service.generate_accio_agent_image

# Keep the Canvas task ID attached to every child image route and its history
# entry. ContextVar values are copied into asyncio.gather child contexts; the
# shared routes list lets all generated candidates be recorded together.
_base_canvas_run_image_task = canvas_bootstrap.upstream.run_canvas_image_task
_base_save_to_history = canvas_bootstrap.upstream.save_to_history


async def _tk_run_canvas_image_task_with_accio_context(task_id, payload):
    token = tk_accio_image_service.begin_canvas_task_context(task_id)
    try:
        return await _base_canvas_run_image_task(task_id, payload)
    finally:
        tk_accio_image_service.end_canvas_task_context(token)


def _tk_save_history_with_accio_route(record):
    if isinstance(record, dict) and str(record.get("provider_id") or "").strip().lower() == "accio-agent":
        routes = tk_accio_image_service.current_route_metadata()
        if routes:
            record["accio_routes"] = routes
            params = record.get("params")
            if not isinstance(params, dict):
                params = {}
                record["params"] = params
            params["accio_routes"] = routes
            if len(routes) == 1:
                route = routes[0]
                params["accio_model_code"] = route.get("model_code") or ""
                params["accio_endpoint"] = route.get("endpoint") or ""
                params["accio_route_id"] = route.get("route_id") or ""
                if route.get("bridge_applied_model"):
                    params["accio_bridge_applied_model"] = route["bridge_applied_model"]
    return _base_save_to_history(record)


canvas_bootstrap.upstream.run_canvas_image_task = _tk_run_canvas_image_task_with_accio_context
canvas_bootstrap.upstream.save_to_history = _tk_save_history_with_accio_route

_base_accio_video_reference = _accio_gateway_module._video_to_accio_reference


async def _tk_accio_video_reference(value, *, direct: bool = False) -> str:
    """Keep local edit media local until the official Phoenix signed upload."""
    source = _accio_gateway_module._reference_url(value)
    if source.lower().startswith("data:video/"):
        return source
    if _accio_gateway_module._is_public_https_url(source):
        return source
    local_path = _accio_gateway_module._local_canvas_asset_path(source)
    if local_path is not None:
        return str(local_path)
    return await _base_accio_video_reference(value, direct=True)


# Phoenix accepts local Canvas paths only as an upload source; its signed PUT
# upload produces the URL supplied to the video task. Do not route these files
# through temporary third-party uploaders or the desktop bridge.
_accio_gateway_module._video_to_accio_reference = _tk_accio_video_reference
canvas_bootstrap.generate_accio_agent_video = _accio_gateway_module.generate_accio_agent_video


def _normalize_tk_accio_video_body(body: bytes) -> bytes:
    """Normalize the legacy standard-tier resolution alias."""
    try:
        payload = json.loads(body) if body else {}
    except (TypeError, ValueError):
        return body
    if not isinstance(payload, dict):
        return body
    provider_id = str(payload.get("provider_id") or "").strip().lower()
    model = str(payload.get("model") or "").strip().lower()
    if provider_id not in {"accio-agent", "accio_agent"}:
        return body
    if model == "video_standard" and str(payload.get("resolution") or "").strip().upper() == "780P":
        payload["resolution"] = "768P"
    else:
        return body
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


@app.middleware("http")
async def isolate_tk_workbench(request: Request, call_next):
    """Keep the TK page out of Canvas' legacy HTML asset injector."""
    if request.url.path in {"/tk", "/tk/"}:
        return FileResponse(TK_ROOT / "static" / "index.html")
    return await call_next(request)


@app.middleware("http")
async def route_grok_chat_video(request: Request, call_next):
    if request.method == "POST" and request.url.path in {"/api/canvas-video", "/api/custom/canvas-video-tasks"}:
        body = await request.body()
        canvas_bootstrap._set_request_body(request, _normalize_tk_accio_video_body(body))
        if request.url.path == "/api/custom/canvas-video-tasks":
            return await call_next(request)
    if request.method != "POST" or request.url.path != "/api/canvas-video":
        return await call_next(request)
    body = await request.body()
    try:
        payload = json.loads(body) if body else {}
    except (TypeError, ValueError):
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    provider_id = str(payload.get("provider_id") or "").strip()
    try:
        provider = canvas_bootstrap.upstream.get_api_provider(provider_id)
    except Exception:
        provider = None
    if provider and is_jumai_wan_video_request(payload, provider):
        try:
            result = await generate_jumai_wan_video(payload, provider)
            return JSONResponse(result)
        except Exception as exc:
            status_code = int(getattr(exc, "status_code", 500) or 500)
            detail = getattr(exc, "detail", None) or str(exc)
            return JSONResponse({"detail": str(detail)}, status_code=status_code)
    if provider and is_xk_grok_video_request(payload, provider):
        try:
            result = await generate_xk_grok_video(payload, provider)
            return JSONResponse(result)
        except Exception as exc:
            status_code = int(getattr(exc, "status_code", 500) or 500)
            detail = getattr(exc, "detail", None) or str(exc)
            return JSONResponse({"detail": str(detail)}, status_code=status_code)
    if provider and is_ener_grok_video_request(payload, provider):
        try:
            result = await generate_ener_grok_video(payload, provider)
            return JSONResponse(result)
        except Exception as exc:
            status_code = int(getattr(exc, "status_code", 500) or 500)
            detail = getattr(exc, "detail", None) or str(exc)
            return JSONResponse({"detail": str(detail)}, status_code=status_code)
    if provider and is_hh_grok_video_request(payload, provider):
        try:
            result = await generate_hh_grok_video(payload, provider)
            return JSONResponse(result)
        except Exception as exc:
            status_code = int(getattr(exc, "status_code", 500) or 500)
            detail = getattr(exc, "detail", None) or str(exc)
            return JSONResponse({"detail": str(detail)}, status_code=status_code)
    if provider and is_bblabu_grok_video_request(payload, provider):
        try:
            result = await generate_bblabu_grok_video(payload, provider)
            return JSONResponse(result)
        except Exception as exc:
            status_code = int(getattr(exc, "status_code", 500) or 500)
            detail = getattr(exc, "detail", None) or str(exc)
            return JSONResponse({"detail": str(detail)}, status_code=status_code)
    if provider and is_aixoras_video_request(payload, provider):
        try:
            result = await generate_aixoras_video(payload, provider)
            local_urls = []
            for url in result.get("videos") or []:
                try:
                    local_urls.append(await canvas_bootstrap.upstream.save_remote_video_to_output(url, prefix="aixoras_grok_video_"))
                except Exception:
                    local_urls.append(url)
            result["videos"] = local_urls or result.get("videos") or []
            return JSONResponse(result)
        except Exception as exc:
            status_code = int(getattr(exc, "status_code", 500) or 500)
            detail = getattr(exc, "detail", None) or str(exc)
            return JSONResponse({"detail": str(detail)}, status_code=status_code)
    if not is_grok_chat_video_request(payload, provider):
        canvas_bootstrap._set_request_body(request, body)
        return await call_next(request)
    try:
        result = await generate_grok_chat_video(payload, provider)
        local_urls = []
        for url in result.get("videos") or []:
            try:
                local_urls.append(await canvas_bootstrap.upstream.save_remote_video_to_output(url, prefix="grok_chat_video_"))
            except Exception:
                local_urls.append(url)
        result["videos"] = local_urls or result.get("videos") or []
        return JSONResponse(result)
    except Exception as exc:
        status_code = int(getattr(exc, "status_code", 500) or 500)
        detail = getattr(exc, "detail", None) or str(exc)
        return JSONResponse({"detail": str(detail)}, status_code=status_code)

