import asyncio
import base64
import copy
import ipaddress
import mimetypes
import json
import os
import re
import time
import tempfile
import threading
import urllib.parse
from typing import Any, Dict, Iterable, List, Tuple

import httpx
from fastapi import HTTPException

import main as upstream
from services.atomic_io import atomic_write_json


EXT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP_DIR = os.path.abspath(os.path.join(EXT_DIR, "..", "Infinite-Canvas"))
DATA_DIR = os.path.join(EXT_DIR, "data")
CONFIG_FILE = os.path.join(DATA_DIR, "mx_api.json")
EXT_PROVIDERS_FILE = os.path.join(DATA_DIR, "api_providers.json")
APP_PROVIDERS_FILE = os.path.join(APP_DIR, "data", "api_providers.json")

DEFAULT_BASE_URL = "https://open.mxapi.org"
DEFAULT_PROVIDER_ID = "mxapi"
DEFAULT_PROVIDER_NAME = "MX-API"
DEFAULT_REFERENCE_LIMIT = max(1, int(os.getenv("MXAPI_REFERENCE_LIMIT", "20") or "20"))
DEFAULT_MODEL_ORDER = ["v2-nano2", "v2-nano-pro", "v2-nano2-lite", "v2-gpt-image-2"]
DEFAULT_MODEL_NAMES = {
    "v2-nano2": "Nano Banana 2",
    "v2-nano-pro": "Nano Banana Pro",
    "v2-nano2-lite": "Nano Banana 2 Lite",
    "v2-gpt-image-2": "GPT Image 2",
}
DEFAULT_MODEL_ENDPOINTS = {
    "v2-nano2": {"submit_path": "/api/v2/nano2", "task_path": "/api/v2/nano/task"},
    "v2-nano-pro": {"submit_path": "/api/v2/nano-pro", "task_path": "/api/v2/nano/task"},
    "v2-nano2-lite": {"submit_path": "/api/v2/nano2-lite", "task_path": "/api/v2/nano/task"},
    "v2-gpt-image-2": {"submit_path": "/api/v2/gpt-image-2", "task_path": "/api/v2/gpt-image/task"},
}
DEPRECATED_MODEL_IDS = {"v2-images-gemini3pro-v2"}
DEFAULT_TASK_TIMEOUT = max(60, int(os.getenv("MXAPI_TASK_TIMEOUT", "900") or "900"))
DEFAULT_TASK_POLL_INTERVAL = max(1, int(os.getenv("MXAPI_TASK_POLL_INTERVAL", "2") or "2"))

MX_CONFIG_LOCK = threading.RLock()
MX_CONFIG_CACHE: Dict[str, Any] | None = None
MX_CONFIG_CACHE_SIGNATURE: Tuple[int, int] | None = None
MX_REFERENCE_CACHE_LOCK = threading.RLock()
MX_REFERENCE_UPLOAD_CACHE: Dict[str, Dict[str, Any]] = {}
MX_REFERENCE_CACHE_TTL = max(0, int(os.getenv("MXAPI_REFERENCE_CACHE_TTL", "3600") or "3600"))
MX_REFERENCE_CACHE_MAX = max(32, int(os.getenv("MXAPI_REFERENCE_CACHE_MAX", "512") or "512"))
MX_REFERENCE_UPLOAD_CONCURRENCY = max(1, min(8, int(os.getenv("MXAPI_REFERENCE_UPLOAD_CONCURRENCY", "3") or "3")))


def _text(value: Any, fallback: str = "") -> str:
    return str(value if value is not None else fallback).strip()


def _bool(value: Any, fallback: bool = True) -> bool:
    if value is None:
        return bool(fallback)
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() not in {"", "0", "false", "no", "off"}


def _int(value: Any, fallback: int) -> int:
    try:
        return int(value)
    except Exception:
        return fallback


def _dict(value: Any) -> Dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _merge_dict(base: Dict[str, Any], patch: Any) -> Dict[str, Any]:
    merged = copy.deepcopy(base or {})
    for key, value in _dict(patch).items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = _merge_dict(merged[key], value)
        else:
            merged[key] = copy.deepcopy(value)
    return merged


def _list(value: Any) -> List[Any]:
    return value if isinstance(value, list) else []


def _request_defaults(model_id: str) -> Dict[str, Any]:
    is_gpt = model_id == "v2-gpt-image-2"
    is_lite = model_id == "v2-nano2-lite"
    return {
        "mode": "resolution" if is_gpt else "image_size",
        "prompt_key": "prompt",
        "image_size_key": "resolution" if is_gpt else "image_size",
        "aspect_ratio_key": "aspect_ratio",
        "quality_key": "quality" if is_gpt else "",
        "reference_images_key": "reference_images",
        "reference_transport": "public-or-upload",
        "reference_limit": 10 if is_lite else DEFAULT_REFERENCE_LIMIT,
    }


def _model_defaults(model_id: str) -> Dict[str, Any]:
    endpoint = DEFAULT_MODEL_ENDPOINTS.get(model_id) or DEFAULT_MODEL_ENDPOINTS["v2-nano2"]
    return {
        "id": model_id,
        "name": DEFAULT_MODEL_NAMES.get(model_id, model_id),
        "kind": "image",
        "enabled": True,
        "base_url": "",
        "api_key": "",
        "submit_path": endpoint["submit_path"],
        "task_path": endpoint["task_path"],
        "request": _request_defaults(model_id),
        "defaults": {
            "image_size": "1K",
            "aspect_ratio": "1:1",
            "quality": "auto" if model_id == "v2-gpt-image-2" else "",
        },
        "extra_body": {},
        "notes": "",
    }


def default_mx_config() -> Dict[str, Any]:
    return {
        "schema_version": 1,
        "provider": {
            "id": DEFAULT_PROVIDER_ID,
            "name": DEFAULT_PROVIDER_NAME,
            "base_url": DEFAULT_BASE_URL,
            "api_key": "",
            "enabled": True,
            "primary": False,
            "image_request_mode": "openai",
            "image_edit_route": "general",
            "model_order": list(DEFAULT_MODEL_ORDER),
        },
        "models": {model_id: _model_defaults(model_id) for model_id in DEFAULT_MODEL_ORDER},
    }


def _normalize_request(raw: Any, model_id: str) -> Dict[str, Any]:
    source = _dict(raw)
    defaults = _request_defaults(model_id)
    mode = _text(source.get("mode"), defaults["mode"]).lower()
    if mode not in {"image_size", "resolution"}:
        mode = defaults["mode"]
    prompt_key = _text(source.get("prompt_key"), defaults["prompt_key"]) or "prompt"
    image_size_key = _text(source.get("image_size_key"), defaults["image_size_key"])
    if not image_size_key:
        image_size_key = "resolution" if mode == "resolution" else "image_size"
    aspect_ratio_key = _text(source.get("aspect_ratio_key"), defaults["aspect_ratio_key"]) or "aspect_ratio"
    quality_key = _text(source.get("quality_key"), defaults["quality_key"])
    reference_images_key = _text(source.get("reference_images_key"), defaults["reference_images_key"]) or "reference_images"
    reference_transport = _text(source.get("reference_transport"), defaults["reference_transport"]).lower()
    if reference_transport not in {"public-or-upload", "public-only"}:
        reference_transport = "public-or-upload"
    return {
        "mode": mode,
        "prompt_key": prompt_key,
        "image_size_key": image_size_key,
        "aspect_ratio_key": aspect_ratio_key,
        "quality_key": quality_key,
        "reference_images_key": reference_images_key,
        "reference_transport": reference_transport,
        "reference_limit": max(1, _int(source.get("reference_limit"), defaults["reference_limit"])),
    }


def _normalize_model(model_id: str, raw: Any) -> Dict[str, Any]:
    base = _model_defaults(model_id)
    source = _dict(raw)
    base["id"] = model_id
    base["name"] = _text(source.get("name"), base["name"]) or model_id
    base["kind"] = _text(source.get("kind"), base["kind"]) or "image"
    base["enabled"] = _bool(source.get("enabled"), True)
    base["base_url"] = _text(source.get("base_url"), base["base_url"])
    base["api_key"] = _text(source.get("api_key"), base["api_key"])
    base["submit_path"] = _text(source.get("submit_path"), base["submit_path"]) or base["submit_path"]
    base["task_path"] = _text(source.get("task_path"), base["task_path"]) or base["task_path"]
    request_source = _merge_dict(base["request"], source.get("request"))
    base["request"] = _normalize_request(request_source, model_id)
    defaults = _dict(source.get("defaults"))
    base["defaults"] = {
        "image_size": _text(defaults.get("image_size"), base["defaults"]["image_size"]) or "1K",
        "aspect_ratio": _text(defaults.get("aspect_ratio"), base["defaults"]["aspect_ratio"]) or "1:1",
        "quality": _text(defaults.get("quality"), base["defaults"]["quality"]),
    }
    base["extra_body"] = _merge_dict(base["extra_body"], source.get("extra_body"))
    base["notes"] = _text(source.get("notes"), base["notes"])
    return base


def _normalize_provider(raw: Any) -> Dict[str, Any]:
    source = _dict(raw)
    provider = default_mx_config()["provider"]
    provider["id"] = DEFAULT_PROVIDER_ID
    provider["name"] = _text(source.get("name"), provider["name"]) or DEFAULT_PROVIDER_NAME
    provider["base_url"] = _text(source.get("base_url"), provider["base_url"]) or DEFAULT_BASE_URL
    provider["api_key"] = _text(source.get("api_key"), provider["api_key"])
    provider["enabled"] = _bool(source.get("enabled"), True)
    provider["primary"] = _bool(source.get("primary"), False)
    provider["image_request_mode"] = _text(source.get("image_request_mode"), "openai") or "openai"
    provider["image_edit_route"] = _text(source.get("image_edit_route"), "general") or "general"

    order = source.get("model_order")
    if isinstance(order, list) and order:
        provider["model_order"] = [str(item).strip() for item in order if str(item).strip()]
    else:
        provider["model_order"] = list(DEFAULT_MODEL_ORDER)
    return provider


def _normalize_models(raw: Any) -> Dict[str, Dict[str, Any]]:
    models: Dict[str, Dict[str, Any]] = {}
    source = raw if isinstance(raw, dict) else {}
    if isinstance(raw, list):
        for item in raw:
            model_id = _text((item or {}).get("id"))
            if model_id and model_id not in DEPRECATED_MODEL_IDS:
                models[model_id] = _normalize_model(model_id, item)
        return models
    for model_id, item in source.items():
        clean_id = _text(model_id)
        if clean_id and clean_id not in DEPRECATED_MODEL_IDS:
            models[clean_id] = _normalize_model(clean_id, item)
    return models


def _merge_model_order(existing: Iterable[Any], models: Dict[str, Dict[str, Any]]) -> List[str]:
    order: List[str] = []
    seen = set()
    for model_id in list(existing or []) + list(DEFAULT_MODEL_ORDER):
        clean_id = _text(model_id)
        if clean_id and clean_id in models and clean_id not in seen:
            order.append(clean_id)
            seen.add(clean_id)
    for model_id in sorted(models.keys()):
        if model_id not in seen:
            order.append(model_id)
    return order


def _find_legacy_provider() -> Dict[str, Any]:
    config_file = EXT_PROVIDERS_FILE if os.path.exists(EXT_PROVIDERS_FILE) else APP_PROVIDERS_FILE
    if not os.path.exists(config_file):
        return {}
    try:
        with open(config_file, "r", encoding="utf-8") as fh:
            providers = json.load(fh)
    except Exception:
        return {}
    if not isinstance(providers, list):
        return {}
    for item in providers:
        if not isinstance(item, dict):
            continue
        provider_id = _text(item.get("id")).lower()
        base_url = _text(item.get("base_url")).lower()
        protocol = _text(item.get("protocol")).lower()
        if provider_id in {"custom-api-2", "mxapi", "mx-api"} or protocol == "mxapi" or "open.mxapi.org" in base_url:
            return copy.deepcopy(item)
    return {}


def _migrate_legacy_provider(provider: Dict[str, Any]) -> Dict[str, Any]:
    config = default_mx_config()
    config["provider"].update({
        "name": _text(provider.get("name"), DEFAULT_PROVIDER_NAME) or DEFAULT_PROVIDER_NAME,
        "base_url": _text(provider.get("base_url"), DEFAULT_BASE_URL) or DEFAULT_BASE_URL,
        "api_key": _text(provider.get("api_key")),
        "enabled": _bool(provider.get("enabled"), True),
        "primary": _bool(provider.get("primary"), False),
        "image_request_mode": _text(provider.get("image_request_mode"), "openai") or "openai",
        "image_edit_route": _text(provider.get("image_edit_route"), "general") or "general",
    })
    image_models = [str(item).strip() for item in _list(provider.get("image_models")) if str(item).strip()]
    model_order = image_models or list(DEFAULT_MODEL_ORDER)
    config["provider"]["model_order"] = model_order
    models = {}
    for model_id in model_order:
        models[model_id] = _normalize_model(model_id, {"enabled": True, "notes": "Migrated from legacy MX-API provider"})
        if model_id == "v2-gpt-image-2":
            models[model_id]["request"]["mode"] = "resolution"
            models[model_id]["request"]["image_size_key"] = "resolution"
            models[model_id]["request"]["quality_key"] = "quality"
            models[model_id]["defaults"]["quality"] = "auto"
    config["models"] = models
    return config


def normalize_mx_config(raw: Any) -> Dict[str, Any]:
    if not isinstance(raw, dict):
        return default_mx_config()
    if raw and any(key in raw for key in ("image_models", "chat_models", "video_models", "protocol", "base_url", "name")) and "provider" not in raw and "models" not in raw:
        return _migrate_legacy_provider(raw)
    config = default_mx_config()
    config["schema_version"] = _int(raw.get("schema_version"), 1)
    config["provider"] = _normalize_provider(raw.get("provider") or raw.get("provider_config") or raw)
    models = _normalize_models(raw.get("models"))
    for model_id in DEFAULT_MODEL_ORDER:
        if model_id not in models:
            models[model_id] = _model_defaults(model_id)
    config["provider"]["model_order"] = _merge_model_order(config["provider"].get("model_order"), models)
    config["models"] = models
    return config


def _ensure_seeded() -> Dict[str, Any]:
    os.makedirs(DATA_DIR, exist_ok=True)
    legacy = _find_legacy_provider()
    if legacy:
        return normalize_mx_config(legacy)
    return default_mx_config()


def load_mx_config() -> Dict[str, Any]:
    global MX_CONFIG_CACHE, MX_CONFIG_CACHE_SIGNATURE
    with MX_CONFIG_LOCK:
        if os.path.exists(CONFIG_FILE):
            try:
                stat = os.stat(CONFIG_FILE)
                signature = (stat.st_mtime_ns, stat.st_size)
                if MX_CONFIG_CACHE is not None and MX_CONFIG_CACHE_SIGNATURE == signature:
                    return copy.deepcopy(MX_CONFIG_CACHE)
                with open(CONFIG_FILE, "r", encoding="utf-8") as fh:
                    config = normalize_mx_config(json.load(fh))
                MX_CONFIG_CACHE = copy.deepcopy(config)
                MX_CONFIG_CACHE_SIGNATURE = signature
                return copy.deepcopy(config)
            except Exception:
                pass
        config = _ensure_seeded()
        save_mx_config(config)
        return config


def save_mx_config(config: Dict[str, Any]) -> Dict[str, Any]:
    global MX_CONFIG_CACHE, MX_CONFIG_CACHE_SIGNATURE
    normalized = normalize_mx_config(config)
    os.makedirs(DATA_DIR, exist_ok=True)
    with MX_CONFIG_LOCK:
        atomic_write_json(CONFIG_FILE, normalized)
        stat = os.stat(CONFIG_FILE)
        MX_CONFIG_CACHE = copy.deepcopy(normalized)
        MX_CONFIG_CACHE_SIGNATURE = (stat.st_mtime_ns, stat.st_size)
    return copy.deepcopy(normalized)


def get_mx_provider() -> Dict[str, Any]:
    return copy.deepcopy(load_mx_config()["provider"])


def get_mx_models() -> List[Dict[str, Any]]:
    config = load_mx_config()
    models = config.get("models") or {}
    order = config.get("provider", {}).get("model_order") or list(DEFAULT_MODEL_ORDER)
    seen = set()
    items = []
    for model_id in order:
        model = models.get(model_id)
        if model:
            items.append(copy.deepcopy(model))
            seen.add(model_id)
    for model_id in sorted(models.keys()):
        if model_id not in seen:
            items.append(copy.deepcopy(models[model_id]))
    return items


def get_mx_model(model_id: str) -> Dict[str, Any]:
    model_id = _text(model_id)
    config = load_mx_config()
    model = (config.get("models") or {}).get(model_id)
    if not model:
        raise HTTPException(status_code=404, detail=f"未找到 MX 模型：{model_id}")
    return copy.deepcopy(model)


def upsert_mx_model(model_id: str, patch: Dict[str, Any]) -> Dict[str, Any]:
    model_id = _text(model_id)
    if not model_id:
        raise HTTPException(status_code=400, detail="模型 ID 不能为空")
    config = load_mx_config()
    models = config.get("models") or {}
    current = models.get(model_id) or _model_defaults(model_id)
    merged = copy.deepcopy(current)
    incoming = _dict(patch)
    for key, value in incoming.items():
        if key in {"request", "defaults", "extra_body"} and isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = _merge_dict(merged[key], value)
        else:
            merged[key] = copy.deepcopy(value)
    merged["id"] = model_id
    models[model_id] = _normalize_model(model_id, merged)
    order = config["provider"].get("model_order") or []
    if model_id not in order:
        order.append(model_id)
    config["provider"]["model_order"] = order
    config["models"] = models
    return save_mx_config(config)


def update_mx_provider(patch: Dict[str, Any]) -> Dict[str, Any]:
    config = load_mx_config()
    provider = copy.deepcopy(config.get("provider") or {})
    provider.update(_dict(patch))
    provider["id"] = DEFAULT_PROVIDER_ID
    provider["name"] = _text(provider.get("name"), DEFAULT_PROVIDER_NAME) or DEFAULT_PROVIDER_NAME
    provider["base_url"] = _text(provider.get("base_url"), DEFAULT_BASE_URL) or DEFAULT_BASE_URL
    provider["api_key"] = _text(provider.get("api_key"))
    provider["enabled"] = _bool(provider.get("enabled"), True)
    provider["primary"] = _bool(provider.get("primary"), False)
    provider["image_request_mode"] = _text(provider.get("image_request_mode"), "openai") or "openai"
    provider["image_edit_route"] = _text(provider.get("image_edit_route"), "general") or "general"
    order = provider.get("model_order")
    if not isinstance(order, list) or not order:
        order = list(DEFAULT_MODEL_ORDER)
    provider["model_order"] = [str(item).strip() for item in order if str(item).strip()]
    config["provider"] = provider
    return save_mx_config(config)


def _parse_size(size: str, fallback: str) -> Tuple[str, str]:
    text = _text(size, fallback)
    if hasattr(upstream, "apimart_size_resolution"):
        aspect_ratio, resolution = upstream.apimart_size_resolution(text)
        return _text(resolution, "1k").upper(), _text(aspect_ratio, "1:1")
    if "x" in text.lower():
        left, right = [part.strip() for part in text.lower().split("x", 1)]
        if left.isdigit() and right.isdigit():
            return text, f"{left}:{right}"
    return fallback, "1:1"


def _normalize_public_http_url(value: str) -> str:
    text = _text(value)
    if not text:
        return ""
    parsed = urllib.parse.urlparse(text)
    if parsed.scheme not in {"http", "https"}:
        return ""
    host = parsed.hostname or ""
    if host in {"localhost", "127.0.0.1", "::1"}:
        return ""
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_reserved or ip.is_link_local:
            return ""
    except ValueError:
        pass
    return text


def _reference_url_from_value(value: Any) -> str:
    if isinstance(value, dict):
        return _text(value.get("url") or value.get("path") or value.get("src") or value.get("uri"))
    for attr in ("url", "original_url", "originalLocalUrl", "source_url", "path", "src", "uri"):
        resolved = _text(getattr(value, attr, ""))
        if resolved:
            return resolved
    return _text(value)


def _safe_reference_label(value: str) -> str:
    text = _text(value)
    if not text:
        return ""
    parsed = urllib.parse.urlparse(text)
    if parsed.scheme in {"http", "https"}:
        return urllib.parse.urlunparse((parsed.scheme, parsed.netloc, parsed.path, "", "", ""))[:180]
    return text[:180]


def _local_media_path_from_reference(value: str) -> str:
    text = _text(value)
    if not text:
        return ""
    parsed = urllib.parse.urlparse(text)
    candidate = text
    if parsed.scheme in {"http", "https"}:
        host = parsed.hostname or ""
        public_url = _normalize_public_http_url(text)
        if public_url:
            return ""
        if host in {"localhost", "127.0.0.1", "::1"} or parsed.path.startswith(("/assets/", "/output/", "/input/")):
            candidate = urllib.parse.unquote(parsed.path or "")
    elif parsed.scheme == "file":
        candidate = urllib.parse.unquote(parsed.path or "")
        if os.name == "nt" and re.match(r"^/[A-Za-z]:/", candidate):
            candidate = candidate[1:]
    else:
        candidate = urllib.parse.urlparse(text).path if "?" in text else text

    candidate = urllib.parse.unquote(candidate or "")
    if candidate.startswith(("assets/", "output/", "input/")):
        candidate = f"/{candidate}"
    # Canvas mounts this directory directly at /assets. Resolve it without
    # falling through to the unrelated OpenAI CLI media preparation path.
    if candidate.startswith("/assets/"):
        relative = candidate[len("/assets/"):].replace("/", os.sep)
        asset_root = _text(getattr(upstream, "ASSETS_DIR", ""))
        asset_path = os.path.abspath(os.path.join(asset_root, relative)) if asset_root else ""
        if asset_root and asset_path and os.path.commonpath([os.path.abspath(asset_root), asset_path]) == os.path.abspath(asset_root) and os.path.isfile(asset_path):
            return asset_path
    path = upstream.output_file_from_url(candidate)
    if path and os.path.exists(path):
        return path
    if os.path.isfile(candidate):
        return candidate
    return ""


def _exception_message(exc: Exception) -> str:
    detail = getattr(exc, "detail", None)
    if detail:
        return str(detail)
    text = str(exc)
    if text:
        return text
    return exc.__class__.__name__


def _temporary_data_url_path(data_url: str) -> Tuple[str, List[str]]:
    match = re.match(r"^data:([^;,]+)?(;base64)?,(.*)$", data_url, re.I | re.S)
    if not match:
        return "", []
    mime = (match.group(1) or "image/png").lower()
    payload = match.group(3) or ""
    try:
        blob = base64.b64decode(payload, validate=False)
    except Exception:
        raise HTTPException(status_code=400, detail="MX 参考图 data URL 解析失败")
    suffix = mimetypes.guess_extension(mime) or ".png"
    fd, path = tempfile.mkstemp(prefix="mxapi_ref_", suffix=suffix)
    os.close(fd)
    with open(path, "wb") as fh:
        fh.write(blob)
    return path, [path]


def _guess_content_type(path: str) -> str:
    guessed = upstream.content_type_for_path(path)
    return guessed or "application/octet-stream"


def _mx_reference_upload_cache_key(base_url: str, path: str, provider: Dict[str, Any] | None = None, model: str = "") -> str:
    try:
        stat = os.stat(path)
    except Exception:
        return ""
    provider_id = _text((provider or {}).get("id") or DEFAULT_PROVIDER_ID)
    channel = _text((provider or {}).get("channel"))
    return "\x1f".join([
        "file",
        _text(base_url).rstrip("/"),
        provider_id,
        channel,
        os.path.abspath(path),
        str(stat.st_mtime_ns),
        str(stat.st_size),
    ])


def _mx_reference_cache_prune_locked(now: float | None = None) -> None:
    if not MX_REFERENCE_UPLOAD_CACHE:
        return
    now = time.time() if now is None else now
    expired = [
        key for key, item in MX_REFERENCE_UPLOAD_CACHE.items()
        if MX_REFERENCE_CACHE_TTL and now - float(item.get("created_at") or 0) > MX_REFERENCE_CACHE_TTL
    ]
    for key in expired:
        MX_REFERENCE_UPLOAD_CACHE.pop(key, None)
    while len(MX_REFERENCE_UPLOAD_CACHE) > MX_REFERENCE_CACHE_MAX:
        oldest = min(
            MX_REFERENCE_UPLOAD_CACHE,
            key=lambda key: float(MX_REFERENCE_UPLOAD_CACHE[key].get("created_at") or 0),
        )
        MX_REFERENCE_UPLOAD_CACHE.pop(oldest, None)


def _mx_reference_cache_get(key: str) -> str:
    if not key or MX_REFERENCE_CACHE_TTL <= 0:
        return ""
    now = time.time()
    with MX_REFERENCE_CACHE_LOCK:
        item = MX_REFERENCE_UPLOAD_CACHE.get(key)
        if not item:
            return ""
        if now - float(item.get("created_at") or 0) > MX_REFERENCE_CACHE_TTL:
            MX_REFERENCE_UPLOAD_CACHE.pop(key, None)
            return ""
        item["last_used_at"] = now
        return _text(item.get("url"))


def _mx_reference_cache_put(key: str, url: str) -> None:
    if not key or not url or MX_REFERENCE_CACHE_TTL <= 0:
        return
    now = time.time()
    with MX_REFERENCE_CACHE_LOCK:
        MX_REFERENCE_UPLOAD_CACHE[key] = {"url": url, "created_at": now, "last_used_at": now}
        _mx_reference_cache_prune_locked(now)


async def mxapi_upload_temp_image(client: httpx.AsyncClient, base_url: str, path: str, provider: Dict[str, Any] | None = None, model: str = "") -> str:
    upload_url = f"{base_url.rstrip('/')}/api/v1/upload/temp-image"
    try:
        with open(path, "rb") as fh:
            files = {"image": (os.path.basename(path), fh, _guess_content_type(path))}
            response = await client.post(
                upload_url,
                headers=_mx_auth_headers(provider, {"id": model}),
                files=files,
            )
        response.raise_for_status()
    except httpx.TimeoutException as exc:
        raise HTTPException(status_code=502, detail=f"MX API 上传参考图超时：{upload_url}") from exc
    except httpx.HTTPStatusError as exc:
        text = exc.response.text[:500] if exc.response is not None else _exception_message(exc)
        status = exc.response.status_code if exc.response is not None else 502
        raise HTTPException(status_code=502, detail=f"MX API 上传参考图 HTTP {status}：{text}") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"MX API 上传参考图连接失败：{_exception_message(exc)}") from exc
    try:
        data = response.json()
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"MX API 上传参考图响应不是 JSON：{_exception_message(exc)}") from exc
    url = ((data or {}).get("data") or {}).get("url")
    if (data or {}).get("code") != 200 or not url:
        raise HTTPException(status_code=502, detail=f"MX API 上传参考图失败：{str(data)[:300]}")
    return _text(url)


async def mxapi_upload_cached_temp_image(client: httpx.AsyncClient, base_url: str, path: str, provider: Dict[str, Any] | None = None, model: str = "") -> str:
    key = _mx_reference_upload_cache_key(base_url, path, provider=provider, model=model)
    cached = _mx_reference_cache_get(key)
    if cached:
        return cached
    url = await mxapi_upload_temp_image(client, base_url, path, provider=provider, model=model)
    _mx_reference_cache_put(key, url)
    return url


async def resolve_mxapi_reference_value(
    client: httpx.AsyncClient,
    base_url: str,
    value: Any,
    transport: str = "public-or-upload",
    provider: Dict[str, Any] | None = None,
    model: str = "",
) -> str:
    ref_url = _reference_url_from_value(value)
    if not ref_url:
        return ""
    public_url = _normalize_public_http_url(ref_url)
    if public_url:
        return public_url

    if ref_url.startswith("data:"):
        temp_path, temp_paths = _temporary_data_url_path(ref_url)
        try:
            if temp_path and os.path.exists(temp_path):
                return await mxapi_upload_cached_temp_image(client, base_url, temp_path, provider=provider, model=model)
        finally:
            for temp_path in temp_paths:
                try:
                    os.remove(temp_path)
                except Exception:
                    pass

    direct_local_path = _local_media_path_from_reference(ref_url)
    if direct_local_path:
        return await mxapi_upload_cached_temp_image(client, base_url, direct_local_path, provider=provider, model=model)

    local_path = ""
    temp_paths: List[str] = []
    try:
        local_path, temp_paths = await upstream.codex_prepare_local_media(ref_url)
        if local_path and os.path.exists(local_path):
            return await mxapi_upload_cached_temp_image(client, base_url, local_path, provider=provider, model=model)
    except HTTPException as exc:
        if public_url:
            return public_url
        detail = _exception_message(exc)
        ref_label = _safe_reference_label(ref_url)
        raise HTTPException(status_code=exc.status_code, detail=f"MX API reference image resolve failed: {detail}; ref={ref_label}") from exc
    except Exception as exc:
        if public_url:
            return public_url
        detail = _exception_message(exc)
        ref_label = _safe_reference_label(ref_url)
        raise HTTPException(status_code=502, detail=f"MX API reference image resolve failed: {detail}; ref={ref_label}") from exc
    finally:
        for temp_path in temp_paths:
            try:
                os.remove(temp_path)
            except Exception:
                pass
    if public_url:
        return public_url
    raise HTTPException(status_code=404, detail=f"MX API reference image not found: {ref_url[:120]}")

async def resolve_mxapi_reference_images(
    model: Dict[str, Any],
    reference_images: Iterable[Any],
    client: httpx.AsyncClient | None = None,
) -> List[str]:
    refs = [item for item in (reference_images or []) if _reference_url_from_value(item)]
    if not refs:
        return []
    provider = get_mx_provider()
    base_url = _text(model.get("base_url") or provider.get("base_url") or DEFAULT_BASE_URL, DEFAULT_BASE_URL).rstrip("/")
    request = _dict(model.get("request"))
    transport = _text(request.get("reference_transport"), "public-or-upload")
    limit = max(1, _int(request.get("reference_limit"), DEFAULT_REFERENCE_LIMIT))
    upload_provider = {**provider, "base_url": base_url, "api_key": _text(model.get("api_key") or provider.get("api_key"))}
    refs = refs[:limit]
    unique_refs: List[Any] = []
    unique_index: Dict[str, int] = {}
    positions: List[int] = []
    for ref in refs:
        key = _reference_url_from_value(ref)
        if key not in unique_index:
            unique_index[key] = len(unique_refs)
            unique_refs.append(ref)
        positions.append(unique_index[key])
    async def resolve_all(active_client: httpx.AsyncClient) -> List[str]:
        semaphore = asyncio.Semaphore(MX_REFERENCE_UPLOAD_CONCURRENCY)

        async def resolve_one(ref: Any) -> str:
            async with semaphore:
                return await resolve_mxapi_reference_value(
                    active_client,
                    base_url,
                    ref,
                    transport,
                    provider=upload_provider,
                    model=_text(model.get("id")),
                )

        return await asyncio.gather(*(resolve_one(ref) for ref in unique_refs))

    if client is None:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(connect=20.0, read=120.0, write=120.0, pool=20.0)
        ) as active_client:
            unique_resolved = await resolve_all(active_client)
    else:
        unique_resolved = await resolve_all(client)
    resolved: List[str] = []
    for index in positions:
        url = unique_resolved[index] if 0 <= index < len(unique_resolved) else ""
        if url:
            resolved.append(url)
    return resolved


def build_mxapi_preview(model_id: str, prompt: str = "", size: str = "", quality: str = "", reference_images: Iterable[Any] = None) -> Dict[str, Any]:
    model = get_mx_model(model_id)
    provider = get_mx_provider()
    base_url = _text(model.get("base_url") or provider.get("base_url") or DEFAULT_BASE_URL, DEFAULT_BASE_URL).rstrip("/")
    submit_url = f"{base_url}{_text(model.get('submit_path') or DEFAULT_MODEL_ENDPOINTS.get(model_id, DEFAULT_MODEL_ENDPOINTS['v2-nano2'])['submit_path'])}"
    task_url = f"{base_url}{_text(model.get('task_path') or DEFAULT_MODEL_ENDPOINTS.get(model_id, DEFAULT_MODEL_ENDPOINTS['v2-nano2'])['task_path'])}"
    request = _dict(model.get("request"))
    defaults = _dict(model.get("defaults"))
    resolved_size, resolved_aspect = _parse_size(size, _text(defaults.get("image_size"), "1K"))
    body: Dict[str, Any] = {
        _text(request.get("prompt_key"), "prompt"): _text(prompt),
        _text(request.get("aspect_ratio_key"), "aspect_ratio"): resolved_aspect,
    }
    mode = _text(request.get("mode"), "image_size")
    if mode == "resolution":
        body[_text(request.get("image_size_key"), "resolution")] = resolved_size
        q_key = _text(request.get("quality_key"), "quality")
        if q_key:
            body[q_key] = _text(quality, _text(defaults.get("quality"), "auto") or "auto")
    else:
        body[_text(request.get("image_size_key"), "image_size")] = resolved_size
    refs = [_reference_url_from_value(item) for item in _list(reference_images) if _reference_url_from_value(item)]
    if refs:
        body[_text(request.get("reference_images_key"), "reference_images")] = refs[: max(1, _int(request.get("reference_limit"), DEFAULT_REFERENCE_LIMIT))]
    extra_body = _dict(model.get("extra_body"))
    merged = copy.deepcopy(extra_body)
    merged.update(body)
    return {
        "provider": provider,
        "model": model,
        "submit_url": submit_url,
        "task_url": task_url,
        "body": merged,
        "reference_count": len(refs),
        "request": request,
    }


def _resolve_mx_model_id(model_id: str, provider: Dict[str, Any] | None = None) -> str:
    config = load_mx_config()
    models = config.get("models") or {}
    clean_id = _text(model_id)
    if clean_id and clean_id in models:
        return clean_id
    order = [_text(item) for item in _list((provider or {}).get("model_order")) if _text(item) in models]
    if order:
        return order[0]
    if models:
        return next(iter(models.keys()))
    raise HTTPException(status_code=400, detail="MX API 未配置可用模型")


def _mx_task_extract_images(raw: Dict[str, Any]) -> List[str]:
    data = _dict((raw or {}).get("data"))
    result = _dict(data.get("result"))
    images = result.get("images")
    if isinstance(images, list):
        return [_text(item) for item in images if _text(item)]
    images = data.get("images")
    if isinstance(images, list):
        return [_text(item) for item in images if _text(item)]
    return []


def _mx_task_status(raw: Dict[str, Any]) -> str:
    data = _dict((raw or {}).get("data"))
    return _text(data.get("status") or (raw or {}).get("status")).lower()


def _mx_task_error(raw: Dict[str, Any]) -> str:
    data = _dict((raw or {}).get("data"))
    return _text(data.get("error_msg") or data.get("message") or (raw or {}).get("message") or "")


def _mx_auth_headers(provider: Dict[str, Any] | None = None, model: Dict[str, Any] | None = None) -> Dict[str, str]:
    provider_id = _text((provider or {}).get("id") or DEFAULT_PROVIDER_ID)
    api_key = _text(
        (model or {}).get("api_key")
        or (provider or {}).get("api_key")
        or upstream.provider_env_key_value(provider_id)
        or upstream.provider_env_key_value(DEFAULT_PROVIDER_ID)
    )
    if not api_key:
        raise HTTPException(status_code=400, detail="MX API 未配置 API Key")
    headers = {"Authorization": f"Bearer {api_key}"}
    channel = _text((model or {}).get("channel") or (provider or {}).get("channel"))
    if channel:
        headers["X-Channel"] = channel
    return headers


async def _mx_submit_task(
    client: httpx.AsyncClient,
    submit_url: str,
    body: Dict[str, Any],
    provider: Dict[str, Any] | None = None,
    model: Dict[str, Any] | None = None,
) -> Tuple[str, Dict[str, Any]]:
    response = await client.post(submit_url, headers=_mx_auth_headers(provider, model), json=body)
    response.raise_for_status()
    raw = response.json()
    data = _dict((raw or {}).get("data"))
    task_id = _text(data.get("task_id") or (raw or {}).get("task_id"))
    if not task_id:
        raise HTTPException(status_code=502, detail=f"MX API 提交成功但未返回 task_id：{str(raw)[:300]}")
    return task_id, raw


async def _mx_wait_for_task(
    client: httpx.AsyncClient,
    task_url: str,
    task_id: str,
    provider: Dict[str, Any] | None = None,
    model: Dict[str, Any] | None = None,
    timeout: int = DEFAULT_TASK_TIMEOUT,
    poll_interval: int = DEFAULT_TASK_POLL_INTERVAL,
) -> Dict[str, Any]:
    deadline = time.monotonic() + max(60, int(timeout or DEFAULT_TASK_TIMEOUT))
    poll_interval = max(1, int(poll_interval or DEFAULT_TASK_POLL_INTERVAL))
    params = {"task_id": task_id}
    while True:
        response = await client.get(task_url, headers=_mx_auth_headers(provider, model), params=params)
        response.raise_for_status()
        raw = response.json()
        status = _mx_task_status(raw)
        if _mx_task_extract_images(raw):
            return raw
        if status == "completed":
            return raw
        if status == "failed":
            raise HTTPException(status_code=502, detail=f"MX API 任务失败：{_mx_task_error(raw)}")
        if time.monotonic() >= deadline:
            raise HTTPException(status_code=504, detail=f"MX API 任务超时，task_id={task_id}")
        await asyncio.sleep(poll_interval)


async def generate_mxapi_provider_image(
    prompt: str,
    size: str,
    quality: str,
    model: str,
    reference_images: Iterable[Any] = None,
    provider: Dict[str, Any] | None = None,
) -> Tuple[str, Dict[str, Any]]:
    provider_cfg = provider or get_mx_provider()
    model_id = _resolve_mx_model_id(model, provider_cfg)
    model_cfg = get_mx_model(model_id)
    base_url = _text(model_cfg.get("base_url") or provider_cfg.get("base_url") or DEFAULT_BASE_URL, DEFAULT_BASE_URL).rstrip("/")
    submit_url = f"{base_url}{_text(model_cfg.get('submit_path') or DEFAULT_MODEL_ENDPOINTS.get(model_id, DEFAULT_MODEL_ENDPOINTS['v2-nano2'])['submit_path'])}"
    task_url = f"{base_url}{_text(model_cfg.get('task_path') or DEFAULT_MODEL_ENDPOINTS.get(model_id, DEFAULT_MODEL_ENDPOINTS['v2-nano2'])['task_path'])}"
    preview = build_mxapi_preview(model_id, prompt=prompt, size=size, quality=quality, reference_images=reference_images)
    async with httpx.AsyncClient(timeout=httpx.Timeout(connect=20.0, read=120.0, write=120.0, pool=20.0)) as client:
        body = copy.deepcopy(preview["body"])
        if reference_images:
            resolved_refs = await resolve_mxapi_reference_images(model_cfg, reference_images, client=client)
            ref_key = _text((model_cfg.get("request") or {}).get("reference_images_key"), "reference_images")
            if resolved_refs:
                body[ref_key] = resolved_refs
            else:
                body.pop(ref_key, None)
        task_id, submit_raw = await _mx_submit_task(client, submit_url, body, provider=provider_cfg, model=model_cfg)
        task_raw = await _mx_wait_for_task(client, task_url, task_id, provider=provider_cfg, model=model_cfg)
    images = _mx_task_extract_images(task_raw)
    if not images:
        raise HTTPException(status_code=502, detail=f"MX API 任务完成但未返回图片：{task_id}")
    return images[0], task_raw or submit_raw


def import_legacy_config_if_needed() -> Dict[str, Any]:
    with MX_CONFIG_LOCK:
        if os.path.exists(CONFIG_FILE):
            return load_mx_config()
        legacy = _find_legacy_provider()
        config = normalize_mx_config(legacy) if legacy else default_mx_config()
        return save_mx_config(config)


def reseed_mx_config() -> Dict[str, Any]:
    with MX_CONFIG_LOCK:
        legacy = _find_legacy_provider()
        config = normalize_mx_config(legacy) if legacy else default_mx_config()
        return save_mx_config(config)
