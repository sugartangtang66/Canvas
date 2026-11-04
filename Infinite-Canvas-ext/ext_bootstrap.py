import asyncio
import copy
import inspect
import json
import os
import re
import sys
import threading
import time

import httpx
from fastapi import HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles


EXT_DIR = os.path.dirname(os.path.abspath(__file__))
APP_DIR = os.path.abspath(os.path.join(EXT_DIR, "..", "Infinite-Canvas"))
EXT_LEGACY_STATIC_DIR = os.path.abspath(os.path.join(EXT_DIR, "legacy-static"))
APP_STATIC_DIR = os.path.abspath(os.path.join(APP_DIR, "static"))
LEGACY_STATIC_DIR = EXT_LEGACY_STATIC_DIR if os.path.isdir(EXT_LEGACY_STATIC_DIR) else APP_STATIC_DIR
EXT_DATA_DIR = os.path.join(EXT_DIR, "data")
EXT_API_ENV_FILE = os.path.join(EXT_DATA_DIR, "api.env")
EXT_API_PROVIDERS_FILE = os.path.join(EXT_DATA_DIR, "api_providers.json")
LEGACY_NO_CACHE_TEXT_ASSETS = {
    "js/api-settings.js",
    "js/canvas-list.js",
    "js/canvas.js",
    "js/smart-canvas.js",
}
LEGACY_TEXT_CACHE = {}

if EXT_DIR not in sys.path:
    sys.path.insert(0, EXT_DIR)
if APP_DIR not in sys.path:
    sys.path.insert(0, APP_DIR)

os.chdir(APP_DIR)

import main as upstream  # noqa: E402

from services.provider_model_service import install_provider_model_patch  # noqa: E402
from services.provider_id_registry import ensure_provider_id_registry, record_provider_id_change, reserve_next_custom_api_id, validate_provider_id_change  # noqa: E402
from services.xlapis_image_service import install as install_xlapis_image_compat  # noqa: E402
from services.myseed_video_service import generate_myseed_video, is_myseed_provider  # noqa: E402
from routers.myseed_ext import router as myseed_ext_router  # noqa: E402

install_provider_model_patch(upstream)


def _load_ext_api_env_into_process():
    if not os.path.exists(EXT_API_ENV_FILE):
        return
    try:
        with open(EXT_API_ENV_FILE, "r", encoding="utf-8-sig") as fh:
            for raw_line in fh.read().splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                key = key.strip()
                if key:
                    os.environ[key] = value.strip().strip('"').strip("'")
    except Exception as exc:
        print(f"加载二开 API env 失败: {exc}")


def _skip_static_html_version_sync():
    return None


os.makedirs(EXT_DATA_DIR, exist_ok=True)
if not os.path.exists(EXT_API_ENV_FILE):
    with open(EXT_API_ENV_FILE, "a", encoding="utf-8"):
        pass
upstream.API_ENV_FILE = EXT_API_ENV_FILE
_load_ext_api_env_into_process()
try:
    upstream.reload_env_globals()
except Exception as exc:
    print(f"刷新二开 API env 到运行时失败: {exc}")
upstream.sync_static_html_versions = _skip_static_html_version_sync

from services.mx_api_config_service import (  # noqa: E402
    generate_mxapi_provider_image,
    get_mx_models,
    get_mx_provider,
    update_mx_provider,
)
from services.mx_video_service import (  # noqa: E402
    MX_GROK_VIDEO_MODELS,
    generate_mx_grok_video,
    is_mx_grok_video_request,
)
from routers.canvas_ext import (  # noqa: E402
    canvas_runtime_reconciliation_needed,
    custom_canvas_record,
    custom_canvas_record_fast,
    duplicate_canvas_payload,
    list_custom_canvas_records_fast,
    list_custom_project_records_fast,
    router as canvas_ext_router,
)
from routers.llm_skills_ext import router as llm_skills_ext_router  # noqa: E402
from routers.mx_api_ext import router as mx_api_ext_router  # noqa: E402
from routers.online_defaults_ext import router as online_defaults_ext_router  # noqa: E402
from routers.video_defaults_ext import router as video_defaults_ext_router  # noqa: E402
from routers.accio_agent_ext import (  # noqa: E402
    AccioAgentVideoRequest,
    router as accio_agent_ext_router,
)
from services.accio_agent_gateway_service import (  # noqa: E402
    ACCIO_AGENT_PROVIDER_ID,
    accio_agent_provider_stub,
    generate_accio_agent_image,
    generate_accio_agent_text_image,
    generate_accio_agent_video,
    is_accio_agent_provider,
    query_accio_agent_video,
)
from services.sora_video_service import (  # noqa: E402
    generate_sora_video,
    is_sora_video_request,
)
from services.runninghub_video_guard import (  # noqa: E402
    install_runninghub_schema_patch,
    video_dry_run_enabled,
    video_dry_run_payload,
)
from services.atomic_io import atomic_write_json  # noqa: E402
from services.storage_index_service import list_storage_files_fast  # noqa: E402
from services import canvas_task_guard  # noqa: E402
from services import canvas_video_task_service  # noqa: E402

install_runninghub_schema_patch(upstream)
canvas_task_guard.initialize()
canvas_video_task_service.initialize()


MX_PROVIDER_IDS = {"mxapi", "mx-api"}
LEGACY_MX_PROVIDER_IDS = {"custom-api-2"}
_EXT_PROVIDERS_CACHE_LOCK = threading.RLock()
_EXT_PROVIDERS_CACHE_SIGNATURE = None
_EXT_PROVIDERS_CACHE = None


def _is_mx_provider(provider=None, provider_id: str = "") -> bool:
    provider_id = str(provider_id or "").strip().lower()
    if provider_id in MX_PROVIDER_IDS:
        return True
    if not isinstance(provider, dict):
        return False
    base_url = str(provider.get("base_url") or "").strip().lower()
    protocol = str(provider.get("protocol") or "").strip().lower()
    item_id = str(provider.get("id") or "").strip().lower()
    has_mx_signature = protocol == "mxapi" or "mxapi" in base_url
    return (
        item_id in MX_PROVIDER_IDS
        or has_mx_signature
        or (item_id in LEGACY_MX_PROVIDER_IDS and has_mx_signature)
    )


def _mx_provider_stub(provider_id: str = "custom-api-2"):
    provider = get_mx_provider()
    models = get_mx_models()
    return {
        "id": provider_id or "custom-api-2",
        "name": provider.get("name") or "MX-API",
        "base_url": provider.get("base_url") or "https://open.mxapi.org",
        "protocol": "mxapi",
        "image_request_mode": provider.get("image_request_mode") or "openai",
        "enabled": True,
        "primary": False,
        "image_models": [str(item.get("id") or "").strip() for item in models if str(item.get("id") or "").strip()],
        "chat_models": [],
        "video_models": list(MX_GROK_VIDEO_MODELS),
    }


def _mx_model_ids():
    return {
        str(item.get("id") or "").strip()
        for item in get_mx_models()
        if str(item.get("id") or "").strip()
    }


def _original_provider_for_mx_check(provider_id: str):
    provider = _provider_from_ext_config(provider_id)
    if provider:
        return provider
    try:
        return _original_get_api_provider_exact(provider_id)
    except Exception:
        return None


def _public_mx_provider_stub(provider_id: str = "mxapi"):
    provider = _mx_provider_stub(provider_id)
    provider["api_key"] = ""
    try:
        public = upstream.public_provider(provider)
    except Exception:
        public = provider
    env_key = upstream.provider_env_key_value(provider_id) or upstream.provider_env_key_value("mxapi")
    config_key = get_mx_provider().get("api_key")
    public["has_key"] = bool(env_key or config_key)
    public["key_preview"] = upstream.mask_secret(env_key or config_key)
    return public


_original_public_api_providers = upstream.public_api_providers
_original_load_api_providers = upstream.load_api_providers
_original_save_api_providers = upstream.save_api_providers
_original_get_api_provider = upstream.get_api_provider
_original_get_api_provider_exact = upstream.get_api_provider_exact
_original_generate_ai_image = upstream.generate_ai_image
_original_generate_ai_image_params = set(inspect.signature(_original_generate_ai_image).parameters)
_original_save_canvas = upstream.save_canvas
_original_run_canvas_image_task = upstream.run_canvas_image_task
_original_runninghub_model_definition = getattr(upstream, "runninghub_model_definition", None)

# Some upstream builds keep current catalog names but submit those names as
# paths. RunningHub expects endpoint slugs and model-specific request fields.
RUNNINGHUB_MODEL_COMPAT = {
    "nano-banana2-gemini31flash-lite/image-to-image-channel-low-price": {
        "endpoint": "rhart-image-n-g31-flash-lite/image-to-image",
        "output_type": "image",
    },
    "xai/grok-imagine/image-to-video-channel-low-price-v1.5": {
        "endpoint": "rhart-video-g/image-to-video",
        "output_type": "video",
        "params": [
            {"fieldKey": "aspectRatio", "defaultValue": "16:9", "options": [{"value": value} for value in ("2:3", "3:2", "1:1", "16:9", "9:16")]},
            {"fieldKey": "imageUrls", "multipleInputs": True},
            {"fieldKey": "resolution", "defaultValue": "720p", "options": [{"value": "720p"}, {"value": "480p"}]},
            {"fieldKey": "duration", "defaultValue": "6", "options": [{"value": str(value)} for value in range(6, 31)]},
        ],
    },
}


async def _runninghub_model_definition_with_compat(provider, model):
    definition = await _original_runninghub_model_definition(provider, model)
    model_id = str(model or "").strip().strip("/")
    compat = RUNNINGHUB_MODEL_COMPAT.get(model_id)
    if not compat:
        return definition
    patched = dict(definition) if isinstance(definition, dict) else {}
    patched.update({"name_en": model_id, **compat})
    return patched


if callable(_original_runninghub_model_definition):
    upstream.runninghub_model_definition = _runninghub_model_definition_with_compat


def _provider_ids_with_saved_keys():
    ids = set()
    try:
        with open(EXT_API_ENV_FILE, "r", encoding="utf-8-sig") as fh:
            for line in fh:
                match = re.match(r"\s*API_PROVIDER_(CUSTOM_API(?:_\d+)?)_KEY\s*=", line, re.IGNORECASE)
                if match:
                    suffix = match.group(1).lower().replace("_", "-")
                    ids.add(suffix)
    except OSError:
        pass
    return ids


def _api_provider_id_registry_file():
    return os.path.join(EXT_DATA_DIR, "api_provider_ids.json")


def _load_api_providers_from_ext():
    global _EXT_PROVIDERS_CACHE, _EXT_PROVIDERS_CACHE_SIGNATURE
    if not os.path.exists(EXT_API_PROVIDERS_FILE):
        with _EXT_PROVIDERS_CACHE_LOCK:
            _EXT_PROVIDERS_CACHE = None
            _EXT_PROVIDERS_CACHE_SIGNATURE = None
        return None
    try:
        stat = os.stat(EXT_API_PROVIDERS_FILE)
        signature = (stat.st_mtime_ns, stat.st_size)
        with _EXT_PROVIDERS_CACHE_LOCK:
            if _EXT_PROVIDERS_CACHE is not None and _EXT_PROVIDERS_CACHE_SIGNATURE == signature:
                return copy.deepcopy(_EXT_PROVIDERS_CACHE)
        with open(EXT_API_PROVIDERS_FILE, "r", encoding="utf-8-sig") as fh:
            data = json.load(fh)
        if isinstance(data, list):
            providers = data
        elif isinstance(data, dict) and isinstance(data.get("providers"), list):
            providers = data.get("providers")
        else:
            return None
        tombstones = ensure_provider_id_registry(
            _api_provider_id_registry_file(),
            providers,
            _provider_ids_with_saved_keys(),
        )
        if tombstones:
            providers = [item for item in providers if not (isinstance(item, dict) and str(item.get("id") or "").strip().lower() in tombstones)]
        with _EXT_PROVIDERS_CACHE_LOCK:
            _EXT_PROVIDERS_CACHE = copy.deepcopy(providers)
            _EXT_PROVIDERS_CACHE_SIGNATURE = signature
        return copy.deepcopy(providers)
    except Exception as exc:
        print(f"[canvas-ext] load ext api providers failed: {exc}")
    return None


def _load_api_providers_source():
    providers = _load_api_providers_from_ext()
    if providers is not None:
        return providers
    return _original_load_api_providers()


def _save_api_providers_source(providers):
    global _EXT_PROVIDERS_CACHE, _EXT_PROVIDERS_CACHE_SIGNATURE
    os.makedirs(EXT_DATA_DIR, exist_ok=True)
    normalized = providers or []
    atomic_write_json(EXT_API_PROVIDERS_FILE, normalized)
    stat = os.stat(EXT_API_PROVIDERS_FILE)
    with _EXT_PROVIDERS_CACHE_LOCK:
        _EXT_PROVIDERS_CACHE = copy.deepcopy(normalized)
        _EXT_PROVIDERS_CACHE_SIGNATURE = (stat.st_mtime_ns, stat.st_size)


def _provider_from_ext_config(provider_id: str):
    target = str(provider_id or "").strip().lower()
    if not target:
        return None
    for item in _load_api_providers_source() or []:
        if isinstance(item, dict) and str(item.get("id") or "").strip().lower() == target:
            return copy.deepcopy(item)
    return None


def _load_api_providers_without_mx():
    return [item for item in _load_api_providers_source() if not _is_mx_provider(item)]


def _public_api_providers_without_mx():
    providers = [item for item in _load_api_providers_without_mx() if not _is_mx_provider(item)]
    public = []
    has_accio_agent = False
    for item in providers:
        if is_accio_agent_provider(item):
            if has_accio_agent:
                continue
            provider = accio_agent_provider_stub()
            provider["enabled"] = item.get("enabled", True)
            provider["primary"] = item.get("primary", False)
            public.append(provider)
            has_accio_agent = True
            continue
        public.append(upstream.public_provider(item))
    public.append(_public_mx_provider_stub("mxapi"))
    if not has_accio_agent:
        public.append(accio_agent_provider_stub())
    return public


def _save_api_providers_without_mx(providers):
    providers = providers or []
    for item in providers:
        if _is_mx_provider(item):
            patch = {
                "name": item.get("name") or "MX-API",
                "base_url": item.get("base_url") or "https://open.mxapi.org",
                "enabled": item.get("enabled", True),
                "primary": item.get("primary", False),
                "image_request_mode": item.get("image_request_mode") or "openai",
                "image_edit_route": item.get("image_edit_route") or "general",
                "model_order": item.get("image_models") or item.get("model_order") or [],
            }
            if item.get("api_key"):
                patch["api_key"] = item.get("api_key")
            update_mx_provider(patch)

    saved_providers = [item for item in providers if not _is_mx_provider(item)]
    previous_providers = [item for item in (_load_api_providers_source() or []) if not _is_mx_provider(item)]
    registry_file = _api_provider_id_registry_file()
    env_ids = _provider_ids_with_saved_keys()
    try:
        validate_provider_id_change(registry_file, previous_providers, saved_providers, env_ids)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc

    _save_api_providers_source(saved_providers)
    removed_ids = record_provider_id_change(registry_file, previous_providers, saved_providers, env_ids)
    stale_keys = {
        upstream.provider_key_env(provider_id): ""
        for provider_id in removed_ids
        if not _is_mx_provider(provider_id=provider_id)
    }
    if stale_keys:
        upstream.update_env_values(stale_keys)
        upstream.reload_env_globals()
    return None


def _get_api_provider_with_mx(provider_id="comfly"):
    if is_accio_agent_provider(provider_id=provider_id):
        return accio_agent_provider_stub()
    provider = _original_provider_for_mx_check(provider_id)
    if _is_mx_provider(provider, provider_id):
        return _mx_provider_stub(provider_id)
    if provider:
        return provider
    if str(provider_id or "").strip().lower() in LEGACY_MX_PROVIDER_IDS:
        return _mx_provider_stub(provider_id)
    return _original_get_api_provider(provider_id)


def _get_api_provider_exact_with_mx(provider_id: str):
    if is_accio_agent_provider(provider_id=provider_id):
        return accio_agent_provider_stub()
    provider = _original_provider_for_mx_check(provider_id)
    if _is_mx_provider(provider, provider_id):
        return _mx_provider_stub(provider_id)
    if provider:
        return provider
    if str(provider_id or "").strip().lower() in LEGACY_MX_PROVIDER_IDS:
        return _mx_provider_stub(provider_id)
    return _original_get_api_provider_exact(provider_id)


async def _generate_ai_image_with_mx(
    prompt,
    size,
    quality,
    model,
    reference_images=None,
    provider_id="comfly",
    aspect_ratio="",
    resolution="",
):
    if is_accio_agent_provider(provider_id=provider_id):
        if reference_images:
            return await generate_accio_agent_image(
                prompt,
                size,
                quality,
                model,
                reference_images=reference_images,
                aspect_ratio=aspect_ratio,
                resolution=resolution,
            )
        return await generate_accio_agent_text_image(
            prompt,
            size,
            quality,
            model,
            reference_images=reference_images,
            aspect_ratio=aspect_ratio,
            resolution=resolution,
        )
    provider = _original_provider_for_mx_check(provider_id)
    provider_id_text = str(provider_id or "").strip().lower()
    if (
        _is_mx_provider(provider, provider_id)
        or str(model or "").strip() in _mx_model_ids()
        or (provider is None and provider_id_text in LEGACY_MX_PROVIDER_IDS)
    ):
        return await generate_mxapi_provider_image(
            prompt,
            size,
            quality,
            model,
            reference_images=reference_images,
            provider=_mx_provider_stub(provider_id),
        )
    fallback_kwargs = {}
    if "reference_images" in _original_generate_ai_image_params:
        fallback_kwargs["reference_images"] = reference_images
    if "provider_id" in _original_generate_ai_image_params:
        fallback_kwargs["provider_id"] = provider_id
    if "aspect_ratio" in _original_generate_ai_image_params:
        fallback_kwargs["aspect_ratio"] = aspect_ratio
    if "resolution" in _original_generate_ai_image_params:
        fallback_kwargs["resolution"] = resolution
    return await _original_generate_ai_image(prompt, size, quality, model, **fallback_kwargs)


async def _run_canvas_image_task_with_recovery(task_id: str, payload):
    await _original_run_canvas_image_task(task_id, payload)
    try:
        with upstream.CANVAS_TASK_LOCK:
            task_data = dict(upstream.CANVAS_TASKS.get(task_id) or {})
        canvas_task_guard.update_task_from_backend(task_id, task_data)
    except Exception as exc:
        print(f"[canvas-ext] task recovery update failed: {exc}")


def _drop_transient_lock_resume_state(canvas):
    if not isinstance(canvas, dict):
        return canvas
    settings = canvas.get("settings")
    if not isinstance(settings, dict):
        return canvas
    state = settings.get("cascade_resume")
    if isinstance(state, dict):
        status = str(state.get("status") or "").strip()
        last_error = str(state.get("last_error") or state.get("lastError") or "").lower()
        if status == "paused_failed" and "duplicate submit blocked" in last_error:
            settings.pop("cascade_resume", None)
    retry_state = settings.get("canvas_ext_retry_state")
    if isinstance(retry_state, dict):
        retry_error = str(retry_state.get("error") or "").lower()
        if "duplicate submit blocked" in retry_error:
            settings.pop("canvas_ext_retry_state", None)
    return canvas


def _save_canvas_with_ext_sanitizers(canvas):
    canvas = _drop_transient_lock_resume_state(canvas)
    # Preserve the upstream lock and timestamp contract, but never expose a
    # partially written canvas JSON to another tab's concurrent read.
    with upstream.CANVAS_LOCK:
        canvas["updated_at"] = max(
            upstream.now_ms(),
            int(canvas.get("updated_at") or 0) + 1,
        )
        atomic_write_json(upstream.canvas_path(canvas["id"]), canvas)


upstream.public_api_providers = _public_api_providers_without_mx
upstream.load_api_providers = _load_api_providers_without_mx
upstream.save_api_providers = _save_api_providers_without_mx
upstream.get_api_provider = _get_api_provider_with_mx
upstream.get_api_provider_exact = _get_api_provider_exact_with_mx
upstream.generate_ai_image = _generate_ai_image_with_mx
upstream.save_canvas = _save_canvas_with_ext_sanitizers
upstream.run_canvas_image_task = _run_canvas_image_task_with_recovery
install_xlapis_image_compat(upstream, provider_lookup=_original_provider_for_mx_check)


def _legacy_record(canvas):
    return custom_canvas_record(canvas)


def _safe_legacy_path(rel_path: str) -> str:
    rel = str(rel_path or "").replace("\\", "/").lstrip("/")
    if not rel or any(part in {"", ".", ".."} for part in rel.split("/")):
        raise FileNotFoundError(rel)
    abs_path = os.path.abspath(os.path.join(LEGACY_STATIC_DIR, *rel.split("/")))
    if os.path.commonpath([LEGACY_STATIC_DIR, abs_path]) != LEGACY_STATIC_DIR:
        raise FileNotFoundError(rel)
    if not os.path.isfile(abs_path):
        raise FileNotFoundError(rel)
    return abs_path


def _legacy_text_response(path: str) -> Response:
    rel_path = _legacy_rel_from_abs(path)
    filtered = rel_path == "js/canvas-list.js"
    html = bool(re.search(r"\.html?$", path, re.I))
    signature = _file_cache_signature(path)
    cache_key = (path, signature, filtered, html)
    cached = LEGACY_TEXT_CACHE.get(cache_key)
    if cached is None:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            text = f.read().replace("/static/", "/legacy-static/")
        if filtered:
            text = _filter_canvas_list_legacy_js(text)
        if html:
            text = _version_legacy_asset_refs(text)
        LEGACY_TEXT_CACHE[cache_key] = text
        while len(LEGACY_TEXT_CACHE) > 32:
            LEGACY_TEXT_CACHE.pop(next(iter(LEGACY_TEXT_CACHE)), None)
    else:
        text = cached
    if path.endswith(".html"):
        media_type = "text/html; charset=utf-8"
    elif path.endswith(".css"):
        media_type = "text/css; charset=utf-8"
    elif path.endswith(".js"):
        media_type = "application/javascript; charset=utf-8"
    elif path.endswith(".json"):
        media_type = "application/json; charset=utf-8"
    elif path.endswith(".svg"):
        media_type = "image/svg+xml; charset=utf-8"
    else:
        media_type = "text/plain; charset=utf-8"
    response = Response(content=text, media_type=media_type)
    return _no_cache(response) if html or rel_path in LEGACY_NO_CACHE_TEXT_ASSETS else _cache_static(response)


def _filter_canvas_list_legacy_js(text: str) -> str:
    lines = []
    for line in str(text or "").splitlines():
        if "data-act=\"clear-cover\"" in line:
            continue
        if "const hasCover =" in line:
            continue
        if "clearCoverBtn" in line:
            continue
        lines.append(line)
    return "\n".join(lines)


def _legacy_binary_response(path: str) -> Response:
    media_type = "application/octet-stream"
    if path.endswith(".png"):
        media_type = "image/png"
    elif path.endswith(".jpg") or path.endswith(".jpeg"):
        media_type = "image/jpeg"
    elif path.endswith(".webp"):
        media_type = "image/webp"
    elif path.endswith(".gif"):
        media_type = "image/gif"
    elif path.endswith(".ico"):
        media_type = "image/x-icon"
    elif path.endswith(".woff"):
        media_type = "font/woff"
    elif path.endswith(".woff2"):
        media_type = "font/woff2"
    elif path.endswith(".ttf"):
        media_type = "font/ttf"
    with open(path, "rb") as f:
        return _cache_static(Response(content=f.read(), media_type=media_type))


def _legacy_response(path: str) -> Response:
    if re.search(r"\.(html?|css|js|json|txt|md|svg|xml)$", path, re.I):
        return _legacy_text_response(path)
    return _legacy_binary_response(path)


def _no_cache(response: Response) -> Response:
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"
    return response


def _cache_static(response: Response) -> Response:
    response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return response


def _file_cache_signature(path: str):
    try:
        stat = os.stat(path)
        return (int(stat.st_mtime), int(stat.st_size))
    except OSError:
        return (0, 0)


def _legacy_rel_from_abs(path: str) -> str:
    try:
        rel = os.path.relpath(os.path.abspath(path), LEGACY_STATIC_DIR)
    except ValueError:
        return ""
    return rel.replace("\\", "/")


def _legacy_asset_version(rel_path: str) -> str:
    abs_path = os.path.join(LEGACY_STATIC_DIR, *rel_path.split("/"))
    mtime, size = _file_cache_signature(abs_path)
    return f"{mtime}-{size}"


def _version_legacy_asset_refs(text: str) -> str:
    for rel_path in LEGACY_NO_CACHE_TEXT_ASSETS:
        asset_path = f"/legacy-static/{rel_path}"
        version = _legacy_asset_version(rel_path)
        pattern = rf"({re.escape(asset_path)})(?:\?v=[^\"'\s>]*)?"
        text = re.sub(pattern, rf"\1?v={version}", text)
    return text


def _legacy_static_path_if_exists(rel_path: str):
    rel = str(rel_path or "").replace("\\", "/").lstrip("/")
    if not rel or any(part in {"", ".", ".."} for part in rel.split("/")):
        return None
    abs_path = os.path.abspath(os.path.join(LEGACY_STATIC_DIR, *rel.split("/")))
    try:
        if os.path.commonpath([LEGACY_STATIC_DIR, abs_path]) != LEGACY_STATIC_DIR:
            return None
    except Exception:
        return None
    return abs_path if os.path.isfile(abs_path) else None


def _request_headless_runner(request: Request) -> bool:
    return (
        str(request.query_params.get("runner") or "") == "1"
        or str(request.query_params.get("batch") or "") == "1"
        or str(request.query_params.get("headless") or "") == "1"
    )


def _legacy_html_with_assets(path: str, *, headless: bool = False) -> Response:
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        html = _version_legacy_asset_refs(f.read().replace("/static/", "/legacy-static/"))
    return _no_cache(Response(content=_inject_assets(html, headless=headless, page_name=os.path.basename(path)), media_type="text/html; charset=utf-8"))


def _legacy_duplicate_canvas(canvas_id: str):
    source = upstream.load_canvas(canvas_id)
    duplicated = duplicate_canvas_payload(source)
    upstream.save_canvas(duplicated)
    return {"canvas": custom_canvas_record(duplicated)}


app = upstream.app
app.mount("/custom", StaticFiles(directory=os.path.join(EXT_DIR, "static")), name="custom")


@app.get("/api/providers/next-id")
async def reserve_api_provider_id():
    provider_id = reserve_next_custom_api_id(
        _api_provider_id_registry_file(),
        _load_api_providers_without_mx(),
        _provider_ids_with_saved_keys(),
    )
    return {"id": provider_id}
app.include_router(canvas_ext_router)
app.include_router(myseed_ext_router)
app.include_router(mx_api_ext_router)
app.include_router(online_defaults_ext_router)
app.include_router(video_defaults_ext_router)
app.include_router(llm_skills_ext_router)
app.include_router(accio_agent_ext_router)


def _custom_asset_url(filename: str) -> str:
    path = os.path.join(EXT_DIR, "static", filename)
    version = int(os.path.getmtime(path)) if os.path.exists(path) else int(upstream.now_ms())
    return f"/custom/{filename}?v={version}"


def _script_tag(filename: str) -> str:
    return f'<script defer src="{_custom_asset_url(filename)}"></script>\n'


def _inject_assets(html: str, *, headless: bool = False, page_name: str = "") -> str:
    head_marker = "</head>"
    body_marker = "</body>"
    styles = f'<link rel="stylesheet" href="{_custom_asset_url("canvas-ext.css")}">\n'
    common = [
        "canvas-ext-core.js",
        "canvas-ext-node-lock.js",
        "canvas-ext-workflow-checkpoint.js",
        "canvas-ext-poll-broker.js",
        "canvas-ext-performance.js",
    ]
    runner = common + [
        "canvas-ext-batch-runner.js",
        "canvas-ext-background-runner.js",
        "canvas-ext-retry-protection.js",
        "canvas-ext-boot.js",
    ]
    canvas_page = common + [
        "canvas-ext-toolbar.js",
        "canvas-ext-image-node-actions.js",
        "canvas-ext-prompt-font.js",
        "canvas-ext-batch-runner.js",
        "canvas-ext-cascade-resume.js",
        "canvas-ext-background-runner.js",
        "canvas-ext-retry-protection.js",
        "canvas-ext-downloads.js",
        "canvas-ext-llm-skills.js",
        "canvas-ext-canvas-defaults.js",
        "canvas-ext-video-defaults.js",
        "canvas-ext-myseed-video.js",
        "canvas-ext-node-titles.js",
        "canvas-ext-boot.js",
    ]
    list_page = [
        "canvas-ext-core.js",
        "canvas-ext-covers.js",
        "canvas-list-ext.js",
        "canvas-ext-run-status.js",
        "canvas-ext-list-runner-loader.js",
        "canvas-ext-boot.js",
    ]
    index_page = [
        "canvas-ext-core.js",
        "canvas-ext-mx-api.js",
        "canvas-ext-api-defaults.js",
        "canvas-ext-video-api-defaults.js",
        "canvas-ext-online-defaults.js",
        "canvas-ext-background-runner.js",
        "canvas-ext-batch-runner.js",
        "canvas-ext-run-status.js",
        "canvas-ext-boot.js",
    ]
    page = str(page_name or "").lower()
    if headless:
        selected = runner
    elif page == "canvas.html":
        selected = canvas_page
    elif page == "canvas-list.html":
        selected = list_page
    elif page == "index.html":
        selected = index_page
    elif page == "api-settings.html":
        selected = [
            "canvas-ext-core.js",
            "canvas-ext-api-defaults.js",
            "canvas-ext-video-api-defaults.js",
            "canvas-ext-online-defaults.js",
            "canvas-ext-boot.js",
        ]
    else:
        selected = ["canvas-ext-core.js", "canvas-ext-online-defaults.js", "canvas-ext-boot.js"]
    assets = "".join(_script_tag(filename) for filename in dict.fromkeys(selected))
    if styles in html and assets in html:
        return html
    if styles not in html:
        if head_marker in html:
            html = html.replace(head_marker, styles + head_marker, 1)
        else:
            html = styles + html
    if assets in html:
        return html
    if body_marker in html:
        return html.replace(body_marker, assets + body_marker, 1)
    return html + assets


async def custom_index():
    original = await upstream.index()
    path = getattr(original, "path", None)
    if not path:
        return original
    with open(path, "r", encoding="utf-8") as f:
        html = f.read()
    return HTMLResponse(_inject_assets(html))


async def legacy_index():
    return _legacy_html_with_assets(_safe_legacy_path("index.html"))


@app.get("/legacy-canvas")
async def legacy_canvas(request: Request):
    return _legacy_html_with_assets(_safe_legacy_path("canvas.html"), headless=_request_headless_runner(request))


@app.get("/modern")
async def modern_index():
    return await custom_index()


@app.get("/mx-api")
async def mx_api_page():
    with open(os.path.join(EXT_DIR, "static", "mx-api.html"), "r", encoding="utf-8") as f:
        return HTMLResponse(f.read())


@app.get("/legacy-static/{rel_path:path}")
async def legacy_static(rel_path: str):
    path = _legacy_static_path_if_exists(rel_path)
    if not path:
        return Response(status_code=404)
    if path.endswith(".html"):
        return _legacy_html_with_assets(path)
    return _legacy_response(path)


for route in app.router.routes:
    if getattr(route, "path", "") == "/":
        route.endpoint = legacy_index
        route.dependant.call = legacy_index
        break


def _set_request_body(request: Request, body: bytes):
    async def receive():
        return {"type": "http.request", "body": body or b"", "more_body": False}

    request._receive = receive


async def _read_response_body(response):
    chunks = []
    async for chunk in response.body_iterator:
        chunks.append(chunk)
    body = b"".join(chunks)
    headers = dict(response.headers)
    headers.pop("content-length", None)
    return body, headers


def _json_from_bytes(body: bytes):
    if not body:
        return None
    try:
        return json.loads(body.decode("utf-8"))
    except Exception:
        return None


def _response_from_body(response, body: bytes, headers=None):
    headers = dict(headers or response.headers)
    headers.pop("content-length", None)
    return Response(
        content=body,
        status_code=response.status_code,
        headers=headers,
        media_type=response.headers.get("content-type"),
    )


async def _wait_for_reserved_submit(key: str):
    for _ in range(300):
        item = canvas_task_guard.waitable_existing_record(key)
        existing_response = canvas_task_guard.response_for_existing(item)
        if existing_response:
            return existing_response
        await asyncio.sleep(0.1)
    return None


async def _handle_canvas_image_submit(request: Request, call_next):
    body = await request.body()
    payload = _json_from_bytes(body) or {}
    context = canvas_task_guard.request_context_from_headers(request.headers, request.headers.get("referer", ""))
    if canvas_task_guard.dry_run_enabled():
        return JSONResponse(canvas_task_guard.create_dry_run_task(payload, context))

    key, existing, reserved = canvas_task_guard.reserve_or_existing(payload, context)
    if key and existing and not reserved:
        existing_response = canvas_task_guard.response_for_existing(existing) or await _wait_for_reserved_submit(key)
        if existing_response:
            return JSONResponse(existing_response)
        return JSONResponse({"detail": "duplicate image submit is still being prepared"}, status_code=409)

    _set_request_body(request, body)
    # P0-B3: hold the reservation in a try/except/finally so ANY failure path
    # (upstream router exception, asyncio.CancelledError from client disconnect,
    # OSError, etc.) still frees the reservation. Previously, an exception here
    # left the fingerprint stuck in `submitting` for the full 30s TTL, during
    # which every retry would 409.
    reservation_task_id = existing.get("task_id") if (existing and reserved) else None
    reservation_settled = False
    try:
        response = await call_next(request)
        if not reserved:
            return response

        response_body, headers = await _read_response_body(response)
        response_data = _json_from_bytes(response_body) or {}
        if 200 <= response.status_code < 300:
            await asyncio.to_thread(
                canvas_task_guard.finish_reservation_success,
                reservation_task_id,
                payload,
                context,
                response_data,
            )
        else:
            await asyncio.to_thread(
                canvas_task_guard.finish_reservation_failed,
                reservation_task_id,
                response_data.get("detail") or response_data.get("error") or "",
            )
        reservation_settled = True
        return _response_from_body(response, response_body, headers)
    except BaseException as exc:
        # Even for BaseException (KeyboardInterrupt, SystemExit, CancelledError),
        # we want the reservation gone. Then re-raise so the framework observes
        # the original failure.
        if reserved and not reservation_settled and reservation_task_id:
            try:
                await asyncio.to_thread(
                    canvas_task_guard.finish_reservation_failed,
                    reservation_task_id,
                    f"handler exception: {type(exc).__name__}",
                )
            except Exception:
                # Never let cleanup mask the original error.
                pass
        raise


async def _handle_canvas_image_task_query(task_id: str, request: Request, call_next):
    dry_response = canvas_task_guard.dry_run_task_response(task_id)
    if dry_response:
        return JSONResponse(dry_response)
    response = await call_next(request)
    response_body, headers = await _read_response_body(response)
    if 200 <= response.status_code < 300:
        await asyncio.to_thread(
            canvas_task_guard.update_task_from_response,
            task_id,
            _json_from_bytes(response_body) or {},
        )
    return _response_from_body(response, response_body, headers)


async def _handle_canvas_comfy_task_query(task_id: str, request: Request, call_next):
    response = await call_next(request)
    response_body, headers = await _read_response_body(response)
    if 200 <= response.status_code < 300:
        await asyncio.to_thread(
            canvas_task_guard.update_task_from_response,
            task_id,
            _json_from_bytes(response_body) or {},
        )
    return _response_from_body(response, response_body, headers)


async def _handle_canvas_comfy_submit(request: Request, call_next):
    """P1-4 backend: fingerprint-based dedup for /api/canvas-comfy-tasks.

    Same reservation contract as the image path, but scoped to comfy submits.
    Prevents duplicate cascade re-clicks from stacking comfy jobs.
    """
    body = await request.body()
    payload = _json_from_bytes(body) or {}
    context = canvas_task_guard.request_context_from_headers(request.headers, request.headers.get("referer", ""))

    key, existing, reserved = canvas_task_guard.reserve_or_existing_comfy(payload, context)
    if key and existing and not reserved:
        existing_response = canvas_task_guard.response_for_existing(existing) or await _wait_for_reserved_submit(key)
        if existing_response:
            return JSONResponse(existing_response)
        return JSONResponse({"detail": "duplicate comfy submit is still being prepared"}, status_code=409)

    _set_request_body(request, body)
    # See _handle_canvas_image_submit for the rationale of this try/except; same
    # reservation-leak guarantee (P0-B3) applies to comfy submits.
    reservation_task_id = existing.get("task_id") if (existing and reserved) else None
    reservation_settled = False
    try:
        response = await call_next(request)
        if not reserved:
            return response

        response_body, headers = await _read_response_body(response)
        response_data = _json_from_bytes(response_body) or {}
        if 200 <= response.status_code < 300:
            await asyncio.to_thread(
                canvas_task_guard.finish_comfy_reservation_success,
                reservation_task_id,
                payload,
                context,
                response_data,
            )
        else:
            await asyncio.to_thread(
                canvas_task_guard.finish_reservation_failed,
                reservation_task_id,
                response_data.get("detail") or response_data.get("error") or "",
            )
        reservation_settled = True
        return _response_from_body(response, response_body, headers)
    except BaseException as exc:
        if reserved and not reservation_settled and reservation_task_id:
            try:
                await asyncio.to_thread(
                    canvas_task_guard.finish_reservation_failed,
                    reservation_task_id,
                    f"handler exception: {type(exc).__name__}",
                )
            except Exception:
                pass
        raise


def _canvas_video_task_response(record: dict):
    return {
        "task_id": str(record.get("task_id") or ""),
        "status": str(record.get("status") or "queued"),
        "provider_id": str(record.get("provider_id") or ""),
        "model": str(record.get("model") or ""),
        "result": record.get("result") if isinstance(record.get("result"), dict) else {},
        "error": str(record.get("error") or ""),
        "created_at": int(record.get("created_at") or 0),
        "updated_at": int(record.get("updated_at") or 0),
    }


_ACCIO_VIDEO_TASK_ID_RE = re.compile(
    r"Accio Agent video task is still running:\s*([A-Za-z0-9-]{20,})",
    re.IGNORECASE,
)
_ACCIO_VIDEO_RECOVERY_CACHE = {}
_ACCIO_VIDEO_RECOVERY_LOCKS = {}
_ACCIO_VIDEO_RECOVERY_TTL_SECONDS = 5


def _accio_upstream_task_id(record: dict) -> str:
    stored = str((record or {}).get("upstream_task_id") or "").strip()
    if stored:
        return stored
    match = _ACCIO_VIDEO_TASK_ID_RE.search(str((record or {}).get("error") or ""))
    return match.group(1) if match else ""


def _cached_accio_video_recovery(task_id: str):
    cached = _ACCIO_VIDEO_RECOVERY_CACHE.get(task_id)
    if not cached or time.monotonic() - float(cached.get("checked_at") or 0) >= _ACCIO_VIDEO_RECOVERY_TTL_SECONDS:
        return None
    value = cached.get("record")
    return copy.deepcopy(value) if isinstance(value, dict) else None


def _cache_accio_video_recovery(task_id: str, record: dict):
    _ACCIO_VIDEO_RECOVERY_CACHE[task_id] = {
        "checked_at": time.monotonic(),
        "record": copy.deepcopy(record),
    }
    while len(_ACCIO_VIDEO_RECOVERY_CACHE) > 256:
        oldest_task_id = next(iter(_ACCIO_VIDEO_RECOVERY_CACHE))
        if oldest_task_id == task_id:
            break
        _ACCIO_VIDEO_RECOVERY_CACHE.pop(oldest_task_id, None)
        lock = _ACCIO_VIDEO_RECOVERY_LOCKS.get(oldest_task_id)
        if lock is not None and not lock.locked():
            _ACCIO_VIDEO_RECOVERY_LOCKS.pop(oldest_task_id, None)
    return copy.deepcopy(record)


async def _recover_accio_canvas_video_task_uncached(record: dict):
    """Reconcile a local timeout with the native Accio task."""
    if str((record or {}).get("provider_id") or "").strip().lower() != ACCIO_AGENT_PROVIDER_ID:
        return record
    upstream_task_id = _accio_upstream_task_id(record)
    task_id = str((record or {}).get("task_id") or "").strip()
    if not upstream_task_id or not task_id:
        return record
    try:
        upstream_route = str((record or {}).get("upstream_route") or "").strip().lower()
        result = await query_accio_agent_video(upstream_task_id, upstream_route=upstream_route)
    except Exception:
        return record
    status = str(result.get("status") or "PENDING").upper()
    if status in {"PENDING", "RUNNING", "PROCESSING"}:
        if (
            str(record.get("status") or "").strip().lower() == "running"
            and str(record.get("upstream_task_id") or "").strip() == upstream_task_id
        ):
            return record
        return canvas_video_task_service.mark_accio_waiting(
            task_id,
            upstream_task_id,
            f"Accio Agent video task is still running: {upstream_task_id}",
            upstream_route=str((record or {}).get("upstream_route") or ""),
        ) or record
    if status in {"FAILED", "CANCELED", "CANCELLED", "ERROR"}:
        error = str(result.get("error") or f"Accio Agent video task {status.lower()}")
        canvas_video_task_service.stage_completion(task_id, "failed", error=error)
        await asyncio.to_thread(canvas_video_task_service.recover_task_to_canvas, task_id)
        canvas_video_task_service.finish_completion(task_id)
        return canvas_video_task_service.get_task(task_id) or record
    videos = [str(url or "").strip() for url in result.get("videos") or [] if str(url or "").strip()]
    if status != "SUCCEEDED" or not videos:
        return record
    local_urls = []
    for url in videos:
        try:
            local_urls.append(await upstream.save_remote_video_to_output(url, prefix="accio_agent_video_"))
        except Exception:
            local_urls.append(url)
    response_data = {
        "videos": local_urls or videos,
        "task_id": upstream_task_id,
        "provider_id": ACCIO_AGENT_PROVIDER_ID,
        "provider_name": "Accio Agent",
    }
    canvas_video_task_service.stage_completion(task_id, "succeeded", result=response_data)
    await asyncio.to_thread(canvas_video_task_service.recover_task_to_canvas, task_id)
    canvas_video_task_service.finish_completion(task_id)
    return canvas_video_task_service.get_task(task_id) or record


async def _recover_accio_canvas_video_task(record: dict):
    task_id = str((record or {}).get("task_id") or "").strip()
    if not task_id:
        return record
    cached = _cached_accio_video_recovery(task_id)
    if cached is not None:
        return cached
    lock = _ACCIO_VIDEO_RECOVERY_LOCKS.setdefault(task_id, asyncio.Lock())
    async with lock:
        cached = _cached_accio_video_recovery(task_id)
        if cached is not None:
            return cached
        recovered = await _recover_accio_canvas_video_task_uncached(record)
        return _cache_accio_video_recovery(task_id, recovered)


def _canvas_video_error_message(response_data, fallback="视频生成失败"):
    if not isinstance(response_data, dict):
        return fallback
    detail = response_data.get("detail") or response_data.get("error") or response_data.get("message")
    if isinstance(detail, dict):
        detail = detail.get("message") or detail.get("detail") or json.dumps(detail, ensure_ascii=False)
    return str(detail or fallback)


def _normalize_canvas_video_payload(payload_data: dict):
    provider_id = str((payload_data or {}).get("provider_id") or "").strip().lower()
    if is_myseed_provider(_provider_from_ext_config(provider_id)):
        return dict(payload_data)
    if provider_id == ACCIO_AGENT_PROVIDER_ID:
        payload = AccioAgentVideoRequest(**payload_data)
        normalized = payload.model_dump() if hasattr(payload, "model_dump") else payload.dict()
        normalized["provider_id"] = ACCIO_AGENT_PROVIDER_ID
        return normalized
    payload = upstream.CanvasVideoRequest(**payload_data)
    return payload.model_dump() if hasattr(payload, "model_dump") else payload.dict()


async def _run_canvas_video_task(task_id: str, payload_data: dict):
    canvas_video_task_service.mark_running(task_id)
    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://canvas.local", timeout=None) as client:
            response = await client.post(
                "/api/canvas-video",
                json=payload_data,
                headers={"X-Canvas-Ext-Internal-Task": task_id},
            )
        response_data = response.json() if response.content else {}
        if response.status_code < 200 or response.status_code >= 300:
            raise RuntimeError(_canvas_video_error_message(response_data, f"视频生成失败 ({response.status_code})"))
        videos = response_data.get("videos") if isinstance(response_data, dict) else None
        if not isinstance(videos, list) or not any(str(item or "").strip() for item in videos):
            raise RuntimeError("视频接口未返回可用的视频结果")
        canvas_video_task_service.stage_completion(task_id, "succeeded", result=response_data)
        await asyncio.to_thread(canvas_video_task_service.recover_task_to_canvas, task_id)
        canvas_video_task_service.finish_completion(task_id)
    except asyncio.CancelledError:
        record = canvas_video_task_service.get_task(task_id) or {}
        upstream_task_id = _accio_upstream_task_id(record)
        if (
            str(payload_data.get("provider_id") or "").strip().lower() == ACCIO_AGENT_PROVIDER_ID
            and upstream_task_id
        ):
            canvas_video_task_service.mark_accio_waiting(
                task_id,
                upstream_task_id,
                f"Accio Agent video task is still running: {upstream_task_id}",
                upstream_route=str(record.get("upstream_route") or ""),
            )
        else:
            canvas_video_task_service.stage_completion(task_id, "failed", error="视频任务因服务停止而中断")
            await asyncio.to_thread(canvas_video_task_service.recover_task_to_canvas, task_id)
            canvas_video_task_service.finish_completion(task_id)
        raise
    except Exception as exc:
        error = str(exc)
        if str(payload_data.get("provider_id") or "").strip().lower() == ACCIO_AGENT_PROVIDER_ID:
            match = _ACCIO_VIDEO_TASK_ID_RE.search(error)
            if match:
                canvas_video_task_service.mark_accio_waiting(task_id, match.group(1), error)
                return
        canvas_video_task_service.stage_completion(task_id, "failed", error=error)
        await asyncio.to_thread(canvas_video_task_service.recover_task_to_canvas, task_id)
        canvas_video_task_service.finish_completion(task_id)


async def _handle_canvas_video_task_submit(request: Request):
    body = await request.body()
    payload_data = _json_from_bytes(body) or {}
    try:
        normalized = _normalize_canvas_video_payload(payload_data)
    except Exception as exc:
        return JSONResponse({"detail": str(exc)}, status_code=422)
    context = canvas_task_guard.request_context_from_headers(request.headers, request.headers.get("referer", ""))
    if not context.get("canvas_id") or not context.get("node_id"):
        return JSONResponse({"detail": "视频任务缺少画布或节点上下文"}, status_code=400)
    record = await asyncio.to_thread(canvas_video_task_service.create_task, normalized, context)
    background = asyncio.create_task(_run_canvas_video_task(record["task_id"], normalized))
    canvas_video_task_service.track_background_task(background)
    return JSONResponse(_canvas_video_task_response(record), status_code=202)


async def _handle_canvas_video_task_query(task_id: str):
    record = await asyncio.to_thread(canvas_video_task_service.get_task, task_id)
    if not record:
        return JSONResponse({"detail": "视频任务不存在或已过期"}, status_code=404)
    if (
        str(record.get("provider_id") or "").strip().lower() == ACCIO_AGENT_PROVIDER_ID
        and _accio_upstream_task_id(record)
        and str(record.get("status") or "").strip().lower() in {"failed", "running"}
    ):
        record = await _recover_accio_canvas_video_task(record)
    return JSONResponse(_canvas_video_task_response(record))


async def _handle_canvas_save(request: Request, call_next, canvas_id: str):
    body = await request.body()
    incoming = _json_from_bytes(body) or {}
    try:
        preserved = await asyncio.to_thread(upstream.load_canvas, canvas_id)
    except Exception:
        preserved = None
    if await asyncio.to_thread(canvas_video_task_service.sanitize_canvas_payload, incoming):
        body = json.dumps(incoming, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    _set_request_body(request, body)
    response = await call_next(request)
    response_body, headers = await _read_response_body(response)
    if response.status_code == 409:
        merged = await asyncio.to_thread(canvas_task_guard.merge_canvas_save_conflict, canvas_id, incoming)
        if merged:
            return JSONResponse({"canvas": merged})
        return _response_from_body(response, response_body, headers)
    if 200 <= response.status_code < 300 and preserved:
        restored = await asyncio.to_thread(
            canvas_task_guard.restore_runtime_fields_after_save,
            canvas_id,
            preserved,
            incoming,
        )
        if restored:
            return JSONResponse({"canvas": restored, "canvas_ext_runtime_restored": True})
    return _response_from_body(response, response_body, headers)


async def _handle_canvas_load(request: Request, call_next, canvas_id: str):
    # Normalize before upstream reads the file so a reopened canvas never sees a
    # stale running cascade_resume that was already completed by another tab.
    await asyncio.to_thread(canvas_video_task_service.reconcile_canvas, canvas_id)
    if await asyncio.to_thread(canvas_runtime_reconciliation_needed, canvas_id):
        await asyncio.to_thread(canvas_task_guard.normalize_canvas_runtime_state, canvas_id)
    return await call_next(request)


async def _handle_video_dry_run(request: Request):
    body = await request.body()
    payload_data = _json_from_bytes(body) or {}
    if not video_dry_run_enabled():
        _set_request_body(request, body)
        return None
    return JSONResponse(video_dry_run_payload(payload_data), status_code=409)


async def _handle_accio_agent_canvas_video(request: Request):
    body = await request.body()
    payload_data = _json_from_bytes(body) or {}
    if str(payload_data.get("provider_id") or "").strip().lower() != ACCIO_AGENT_PROVIDER_ID:
        _set_request_body(request, body)
        return None
    try:
        payload = AccioAgentVideoRequest(**payload_data)
        internal_task_id = str(request.headers.get("X-Canvas-Ext-Internal-Task") or "").strip()

        def remember_upstream_task(upstream_task_id, metadata=None):
            if internal_task_id:
                canvas_video_task_service.mark_accio_waiting(
                    internal_task_id,
                    upstream_task_id,
                    f"Accio Agent video task is still running: {upstream_task_id}",
                    upstream_route=str((metadata or {}).get("upstream_route") or ""),
                )

        result = await generate_accio_agent_video(
            payload,
            on_submitted=remember_upstream_task if internal_task_id else None,
        )
        local_urls = []
        for url in result.get("videos") or []:
            try:
                local_urls.append(await upstream.save_remote_video_to_output(url, prefix="accio_agent_video_"))
            except Exception:
                local_urls.append(url)
        return JSONResponse(
            {
                "videos": local_urls or result.get("videos") or [],
                "task_id": result.get("task_id") or "",
                "provider_id": ACCIO_AGENT_PROVIDER_ID,
                "provider_name": "Accio Agent",
                "estimate": result.get("estimate") or {},
                "raw": result.get("raw") or result,
            }
        )
    except Exception as exc:
        status_code = int(getattr(exc, "status_code", 500) or 500)
        detail = getattr(exc, "detail", None) or str(exc)
        return JSONResponse({"detail": str(detail)}, status_code=status_code)


async def _handle_mx_grok_canvas_video(request: Request):
    body = await request.body()
    payload_data = _json_from_bytes(body) or {}
    provider_id = str(payload_data.get("provider_id") or "").strip()
    try:
        provider = upstream.get_api_provider(provider_id)
    except Exception:
        _set_request_body(request, body)
        return None
    if not is_mx_grok_video_request(payload_data, provider=provider, provider_id=provider_id):
        _set_request_body(request, body)
        return None
    try:
        payload = upstream.CanvasVideoRequest(**payload_data)
        # MX credentials and optional channel live in the dedicated MX config.
        result = await generate_mx_grok_video(payload)
        local_urls = []
        for url in result.get("videos") or []:
            try:
                local_urls.append(await upstream.save_remote_video_to_output(url, prefix="mx_grok_video_"))
            except Exception:
                local_urls.append(url)
        return JSONResponse(
            {
                "videos": local_urls or result.get("videos") or [],
                "task_id": result.get("task_id") or "",
                "provider_id": "mxapi",
                "provider_name": result.get("provider_name") or "GPT/Nano-MX",
                "raw": result.get("raw") or result,
            }
        )
    except Exception as exc:
        status_code = int(getattr(exc, "status_code", 500) or 500)
        detail = getattr(exc, "detail", None) or str(exc)
        return JSONResponse({"detail": str(detail)}, status_code=status_code)


async def _handle_sora_canvas_video(request: Request):
    body = await request.body()
    payload_data = _json_from_bytes(body) or {}
    provider_id = str(payload_data.get("provider_id") or "").strip()
    try:
        provider = upstream.get_api_provider(provider_id)
    except Exception:
        _set_request_body(request, body)
        return None
    if not is_sora_video_request(payload_data, provider=provider, provider_id=provider_id):
        _set_request_body(request, body)
        return None
    try:
        payload = upstream.CanvasVideoRequest(**payload_data)
        result = await generate_sora_video(payload, provider)
        local_urls = []
        for url in result.get("videos") or []:
            try:
                local_urls.append(await upstream.save_remote_video_to_output(url, prefix="sora_video_"))
            except Exception:
                local_urls.append(url)
        return JSONResponse(
            {
                "videos": local_urls or result.get("videos") or [],
                "task_id": result.get("task_id") or "",
                "provider_id": result.get("provider_id") or provider_id,
                "provider_name": result.get("provider_name") or provider.get("name") or "Sora",
                "raw": result.get("raw") or result,
            }
        )
    except Exception as exc:
        status_code = int(getattr(exc, "status_code", 500) or 500)
        detail = getattr(exc, "detail", None) or str(exc)
        return JSONResponse({"detail": str(detail)}, status_code=status_code)


async def _handle_myseed_canvas_video(request: Request):
    body = await request.body()
    payload = _json_from_bytes(body) or {}
    provider = _provider_from_ext_config(str(payload.get("provider_id") or ""))
    if not is_myseed_provider(provider):
        _set_request_body(request, body)
        return None
    try:
        return JSONResponse(await generate_myseed_video(payload, provider))
    except Exception as exc:
        return JSONResponse({"detail": str(getattr(exc, "detail", None) or exc)}, status_code=int(getattr(exc, "status_code", 500) or 500))


@app.middleware("http")
async def legacy_canvas_compat(request: Request, call_next):
    path = request.url.path

    if request.method == "GET" and path == "/api/storage-files":
        try:
            kind = str(request.query_params.get("kind") or "generated")
            offset = int(request.query_params.get("offset") or 0)
            limit = int(request.query_params.get("limit") or 80)
        except (TypeError, ValueError):
            return await call_next(request)
        if kind.strip().lower() not in {"generated", "upload", "local"}:
            return await call_next(request)
        return JSONResponse(await list_storage_files_fast(upstream, kind, offset, limit))

    if request.method == "GET" and path.startswith("/static/"):
        legacy_path = _legacy_static_path_if_exists(path[len("/static/"):])
        if legacy_path:
            if legacy_path.endswith(".html"):
                headless = _request_headless_runner(request)
                return _legacy_html_with_assets(legacy_path, headless=headless)
            return _legacy_response(legacy_path)

    if request.method == "GET" and canvas_task_guard.is_dry_run_output_path(path):
        return Response(content=canvas_task_guard.dry_run_png_bytes(), media_type="image/png")

    if request.method == "GET" and path == "/api/media-preview":
        preview_url = str(request.query_params.get("url") or "")
        if canvas_task_guard.is_dry_run_output_path(preview_url):
            return Response(content=canvas_task_guard.dry_run_png_bytes(), media_type="image/png")

    if request.method == "POST" and path == "/api/canvas-image-tasks":
        return await _handle_canvas_image_submit(request, call_next)

    if request.method == "POST" and path == "/api/canvas-comfy-tasks":
        return await _handle_canvas_comfy_submit(request, call_next)

    if request.method == "POST" and path == "/api/custom/canvas-video-tasks":
        dry_run_response = await _handle_video_dry_run(request)
        if dry_run_response is not None:
            return dry_run_response
        return await _handle_canvas_video_task_submit(request)

    if request.method == "POST" and path == "/api/canvas-video":
        dry_run_response = await _handle_video_dry_run(request)
        if dry_run_response is not None:
            return dry_run_response
        myseed_response = await _handle_myseed_canvas_video(request)
        if myseed_response is not None:
            return myseed_response
        accio_agent_response = await _handle_accio_agent_canvas_video(request)
        if accio_agent_response is not None:
            return accio_agent_response
        mx_grok_response = await _handle_mx_grok_canvas_video(request)
        if mx_grok_response is not None:
            return mx_grok_response
        sora_response = await _handle_sora_canvas_video(request)
        if sora_response is not None:
            return sora_response
    match = re.fullmatch(r"/api/canvas-image-tasks/([^/]+)", path)
    if request.method == "GET" and match:
        return await _handle_canvas_image_task_query(match.group(1), request, call_next)

    match = re.fullmatch(r"/api/canvas-comfy-tasks/([^/]+)", path)
    if request.method == "GET" and match:
        return await _handle_canvas_comfy_task_query(match.group(1), request, call_next)

    match = re.fullmatch(r"/api/custom/canvas-video-tasks/([^/]+)", path)
    if request.method == "GET" and match:
        return await _handle_canvas_video_task_query(match.group(1))

    match = re.fullmatch(r"/api/canvases/([^/]+)", path)
    if request.method == "PUT" and match:
        return await _handle_canvas_save(request, call_next, match.group(1))

    match = re.fullmatch(r"/api/canvases/([^/]+)", path)
    if request.method == "GET" and match:
        return await _handle_canvas_load(request, call_next, match.group(1))

    if request.method == "GET" and path == "/":
        return _legacy_html_with_assets(_safe_legacy_path("index.html"))

    if request.method == "GET" and path == "/api/canvases":
        canvases = await asyncio.to_thread(list_custom_canvas_records_fast)
        return JSONResponse({"canvases": canvases})

    if request.method == "GET" and path == "/api/projects":
        projects = await asyncio.to_thread(list_custom_project_records_fast)
        return JSONResponse({"projects": projects})

    match = re.fullmatch(r"/api/canvases/([^/]+)/meta", path)
    if request.method == "GET" and match:
        # The editor only needs the small record here (normally just
        # `updated_at`). Reuse the extension summary cache so its fallback
        # sync timer does not parse the entire canvas JSON repeatedly.
        return JSONResponse(custom_canvas_record_fast({"id": match.group(1)}))

    match = re.fullmatch(r"/api/canvases/([^/]+)/duplicate", path)
    if request.method == "POST" and match:
        try:
            return JSONResponse(_legacy_duplicate_canvas(match.group(1)))
        except Exception as exc:
            return JSONResponse({"detail": str(exc)}, status_code=500)

    response = await call_next(request)
    if request.method == "GET" and (
        path.startswith("/custom/")
        or path.startswith("/assets/")
        or path.startswith("/output/")
        or path.startswith("/input/")
    ):
        return _cache_static(response)
    if request.url.path.startswith("/legacy-") or request.url.path in {"/", "/modern"}:
        return response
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
        return Response(content=body, status_code=response.status_code, headers=dict(response.headers), media_type=content_type)
    headers = dict(response.headers)
    headers.pop("content-length", None)
    return HTMLResponse(
        _inject_assets(text, page_name=os.path.basename(request.url.path)),
        status_code=response.status_code,
        headers=headers,
    )
