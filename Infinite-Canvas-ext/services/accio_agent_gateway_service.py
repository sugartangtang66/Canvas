from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import io
import ipaddress
import inspect
import json
import mimetypes
import os
import re
import time
import urllib.parse
import uuid
from collections import OrderedDict
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

import httpx
from fastapi import HTTPException

from services.accio_gateway_service import accio_accounts_dirs, load_gateway_config
from services.accio_phoenix_direct_service import (
    direct_session_status,
    estimate_direct_video_edit,
    is_direct_video_edit_payload,
    query_direct_video,
    submit_direct_video_edit,
)


ACCIO_AGENT_PROVIDER_ID = "accio-agent"
ACCIO_AGENT_IMAGE_MODEL = "gpt-image-2"
ACCIO_AGENT_IMAGE_MODELS = {
    "gpt-image-2": "auto_generation",
    "gemini-3.1-flash-image": "simple_generation",
    "gemini-3-pro-image": "complex_generation",
}
ACCIO_AGENT_IMAGE_MODEL_ALIASES = {
    "gpt-image-2": "gpt-image-2",
    "gemini-3.1-flash-image": "Gemini 3.1 Flash Image",
    "gemini-3-pro-image": "Gemini 3 Pro Image（复杂构图）",
}
ACCIO_AGENT_VIDEO_MODEL = "veo-3.1-fast-generate-001"
ACCIO_AGENT_VIDEO_PROVIDER = "google-veo"
ACCIO_AGENT_HAPPYHORSE_PROVIDER = "happyhorse"
ACCIO_AGENT_HAPPYHORSE_MODELS = {
    "happyhorse-1.0-t2v": "t2v",
    "happyhorse-1.0-i2v": "i2v",
    "happyhorse-1.0-r2v": "r2v",
    "happyhorse-1.0-video-edit": "video-edit",
}
ACCIO_AGENT_VIDEO_MODELS = [ACCIO_AGENT_VIDEO_MODEL, *ACCIO_AGENT_HAPPYHORSE_MODELS]
ACCIO_AGENT_VIDEO_RATIOS = {"16:9", "9:16"}
ACCIO_AGENT_VIDEO_DURATIONS = {4, 6, 8}
ACCIO_AGENT_VIDEO_RESOLUTIONS = {"720P", "1080P"}
ACCIO_AGENT_VIDEO_RESOLUTION = "720P"
ACCIO_AGENT_VIDEO_MAX_WAIT_SECONDS = 30 * 60
ACCIO_AGENT_HAPPYHORSE_RATIOS = {"16:9", "9:16", "4:3", "3:4", "1:1"}
ACCIO_AGENT_HAPPYHORSE_RESOLUTIONS = {"720P", "1080P"}
ACCIO_AGENT_IMAGE_REFERENCE_LIMIT = 14
ACCIO_AGENT_MAX_REFERENCE_BYTES = 18 * 1024 * 1024
ACCIO_AGENT_MAX_VIDEO_REFERENCE_BYTES = 250 * 1024 * 1024
ACCIO_AGENT_MAX_REFERENCE_EDGE = 3840
ACCIO_AGENT_CDN_DIRECT_UPLOAD_BYTES = 4 * 1024 * 1024
ACCIO_AGENT_IMAGE_MIN_EDGE = 256
ACCIO_AGENT_IMAGE_MAX_EDGE = 4096
ACCIO_AGENT_GEMINI_IMAGE_MAX_EDGE = 2048
ACCIO_AGENT_IMAGE_RESOLUTIONS = {"1K", "2K", "4K"}
ACCIO_AGENT_GEMINI_IMAGE_RESOLUTIONS = {"1K", "2K"}
ACCIO_AGENT_IMAGE_RATIOS = {
    "1:1",
    "2:3",
    "3:2",
    "3:4",
    "4:3",
    "4:5",
    "5:4",
    "9:16",
    "16:9",
    "21:9",
}
ACCIO_AGENT_CONTEXT_CACHE_TTL_SECONDS = 60
ACCIO_AGENT_CONTEXT_FILE_LIMIT = 200
ACCIO_AGENT_CDN_FAILURE_TTL_SECONDS = 300
ACCIO_AGENT_UPLOAD_CACHE_MAX = 256
ACCIO_AGENT_REFERENCE_UPLOAD_CONCURRENCY = 3
ACCIO_AGENT_DIRECT_TASK_CACHE_MAX = 256
ACCIO_AGENT_VIDEO_ROUTE_DESKTOP = "accio-desktop"
ACCIO_AGENT_VIDEO_ROUTE_PHOENIX_DIRECT = "phoenix-direct"
_APP_DIR = Path(__file__).resolve().parents[2] / "Infinite-Canvas"
_AGENT_CONTEXT_CACHE: Dict[str, Any] = {}
_ACCIO_CDN_UPLOAD_CACHE: OrderedDict[str, str] = OrderedDict()
_ACCIO_CDN_UPLOAD_FAILURE_CACHE: Dict[str, float] = {}
_CLOUD_MEDIA_UPLOAD_CACHE: OrderedDict[str, str] = OrderedDict()
_ACCIO_CDN_UPLOAD_LOCKS: Dict[tuple[int, str], asyncio.Lock] = {}
_CLOUD_MEDIA_UPLOAD_LOCKS: Dict[tuple[int, str], asyncio.Lock] = {}
_VIDEO_TASK_FILE_CACHE: Dict[str, Dict[str, Any]] = {}
_VIDEO_REMOTE_POLL_CACHE: Dict[str, Any] = {}
_VIDEO_REMOTE_POLL_LOCK = asyncio.Lock()
_DIRECT_VIDEO_TASK_IDS: set[str] = set()
_VIDEO_STATUS_CACHE: Dict[str, Dict[str, Any]] = {}
_VIDEO_STATUS_LOCKS: Dict[str, asyncio.Lock] = {}
_VIDEO_STATUS_CACHE_MAX = 256
_VIDEO_STATUS_TERMINAL_TTL_SECONDS = 10 * 60
_VIDEO_STATUS_PENDING_TTL_SECONDS = 5
_VIDEO_STATUS_UNKNOWN_TTL_SECONDS = 2


def _bounded_cache_set(cache: OrderedDict[str, str], key: str, value: str) -> None:
    cache[key] = value
    cache.move_to_end(key)
    while len(cache) > ACCIO_AGENT_UPLOAD_CACHE_MAX:
        cache.popitem(last=False)


def _upload_lock(locks: Dict[tuple[int, str], asyncio.Lock], cache_key: str) -> tuple[tuple[int, str], asyncio.Lock]:
    key = (id(asyncio.get_running_loop()), cache_key)
    return key, locks.setdefault(key, asyncio.Lock())


def _release_upload_lock_later(
    locks: Dict[tuple[int, str], asyncio.Lock],
    key: tuple[int, str],
    lock: asyncio.Lock,
) -> None:
    def discard_if_idle() -> None:
        if not lock.locked() and locks.get(key) is lock:
            locks.pop(key, None)

    asyncio.get_running_loop().call_soon(discard_if_idle)


def accio_agent_provider_stub() -> Dict[str, Any]:
    return {
        "id": ACCIO_AGENT_PROVIDER_ID,
        "name": "Accio Agent",
        "base_url": "http://localhost:4097",
        "protocol": "accio-agent",
        "image_request_mode": "accio-agent",
        "enabled": True,
        "primary": False,
        "image_models": list(ACCIO_AGENT_IMAGE_MODELS),
        "chat_models": [],
        "video_models": ACCIO_AGENT_VIDEO_MODELS[:],
        "model_aliases": {
            **ACCIO_AGENT_IMAGE_MODEL_ALIASES,
            ACCIO_AGENT_VIDEO_MODEL: "Veo 3.1 Fast 图生视频",
            "happyhorse-1.0-t2v": "HappyHorse 文生视频",
            "happyhorse-1.0-i2v": "HappyHorse 图生视频",
            "happyhorse-1.0-r2v": "HappyHorse 参考图生视频",
            "happyhorse-1.0-video-edit": "HappyHorse 视频编辑",
        },
        "experimental": True,
        "requires_accio_desktop": True,
        "has_key": True,
        "key_preview": "local Accio session",
    }


def is_accio_agent_provider(provider: Any = None, provider_id: str = "") -> bool:
    provider_id = str(provider_id or "").strip().lower()
    if provider_id == ACCIO_AGENT_PROVIDER_ID:
        return True
    return isinstance(provider, dict) and str(provider.get("id") or "").strip().lower() == ACCIO_AGENT_PROVIDER_ID


def _safe_gateway_error(response: httpx.Response) -> str:
    try:
        data = response.json()
    except ValueError:
        return response.text[:300]
    if isinstance(data, dict):
        return str(data.get("error") or data.get("message") or data.get("detail") or data)[:500]
    return str(data)[:500]


async def _gateway_request(method: str, path: str, *, payload: Optional[Dict[str, Any]] = None, timeout: float = 90) -> Dict[str, Any]:
    config = load_gateway_config()
    raw = f"{config['username']}:{config['password']}".encode("utf-8")
    headers = {
        "Accept": "application/json",
        "Authorization": "Basic " + base64.b64encode(raw).decode("ascii"),
        "User-Agent": "infinite-canvas-accio-agent/1.0",
    }
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(connect=15, read=timeout, write=60, pool=15)) as client:
            response = await client.request(
                method,
                f"{config['url'].rstrip('/')}{path}",
                headers=headers,
                json=payload,
            )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=503, detail=f"Accio Agent desktop bridge unavailable: {exc}") from exc
    if response.is_error:
        detail = _safe_gateway_error(response)
        status = 401 if response.status_code in {401, 403} else 503 if response.status_code >= 500 else response.status_code
        raise HTTPException(status_code=status, detail=f"Accio Agent bridge rejected the request: {detail}")
    try:
        data = response.json()
    except ValueError as exc:
        raise HTTPException(status_code=502, detail="Accio Agent bridge returned a non-JSON response") from exc
    if not isinstance(data, dict):
        raise HTTPException(status_code=502, detail="Accio Agent bridge returned an invalid response")
    if data.get("success") is False:
        raise HTTPException(status_code=503, detail=f"Accio Agent bridge failed: {data.get('error') or 'unknown error'}")
    return data


async def agent_gateway_status() -> Dict[str, Any]:
    """Return operational state only. The local gateway credential is never returned or logged."""
    try:
        config = load_gateway_config()
        async with httpx.AsyncClient(timeout=httpx.Timeout(connect=8, read=8, write=8, pool=8)) as client:
            response = await client.get(f"{config['url'].rstrip('/')}/health", headers={"Accept": "application/json"})
        health = response.json() if response.is_success else {}
        ready = bool(health.get("healthy"))
        context_ready = False
        if ready:
            try:
                _discover_agent_context()
                context_ready = True
            except HTTPException:
                context_ready = False
        direct_status = direct_session_status() if ready else {
            "ready": False,
            "state": "desktop_unavailable",
            "teamContextReady": False,
            "message": "Open Accio Desktop and sign in before using video editing.",
        }
        limitations = [
            "This Accio version does not expose the native text-to-image bridge.",
            "Reference images are uploaded through the active Accio Desktop session and are not retained by Canvas.",
        ]
        if ready and not context_ready:
            limitations.append("Open the main/default Accio agent on this computer and complete one text reply before using image editing.")
        if ready and not direct_status["ready"]:
            limitations.append(direct_status["message"])
        return {
            "ready": ready,
            "state": "ready" if ready and context_ready else "conversation_required" if ready else "login_required",
            "desktopRunning": ready,
            "authenticated": ready,
            "imageContextReady": context_ready,
            "directVideoEdit": direct_status,
            "appVersion": str(health.get("appVersion") or ""),
            "capabilities": {
                "textToImage": False,
                "imageToImage": ready and context_ready,
                "imageToVideo": ready,
                "videoEdit": ready and direct_status["ready"],
                "nativeReferenceUpload": ready,
                "videoModels": ACCIO_AGENT_VIDEO_MODELS[:],
            },
            "limitations": limitations,
        }
    except Exception:
        return {
            "ready": False,
            "state": "desktop_unavailable",
            "desktopRunning": False,
            "authenticated": False,
            "imageContextReady": False,
            "directVideoEdit": {
                "ready": False,
                "state": "desktop_unavailable",
                "teamContextReady": False,
                "message": "Open Accio Desktop and sign in before using video editing.",
            },
            "capabilities": {
                "textToImage": False,
                "imageToImage": False,
                "imageToVideo": False,
                "videoEdit": False,
                "nativeReferenceUpload": False,
                "videoModels": ACCIO_AGENT_VIDEO_MODELS[:],
            },
            "limitations": ["Open Accio Desktop and sign in before using this experimental provider."],
        }


def _reference_url(value: Any) -> str:
    if isinstance(value, dict):
        value = value.get("url") or value.get("path") or value.get("src") or value.get("uri") or ""
    elif hasattr(value, "url"):
        value = getattr(value, "url", "") or getattr(value, "path", "") or getattr(value, "src", "") or ""
    return str(value or "").strip()


def _reference_role(value: Any) -> str:
    if isinstance(value, dict):
        role = str(value.get("role") or "").strip().lower()
    else:
        role = str(getattr(value, "role", "") or "").strip().lower()
    aliases = {
        "first": "first_frame",
        "first-frame": "first_frame",
        "first_frame": "first_frame",
        "last": "last_frame",
        "last-frame": "last_frame",
        "last_frame": "last_frame",
        "reference": "reference_image",
        "reference-image": "reference_image",
        "reference_image": "reference_image",
    }
    return aliases.get(role, "")


def _is_public_https_url(value: str) -> bool:
    parsed = urllib.parse.urlparse(value)
    if parsed.scheme != "https" or not parsed.hostname:
        return False
    if parsed.hostname.lower() in {"localhost", "::1"}:
        return False
    try:
        address = ipaddress.ip_address(parsed.hostname)
        return not (address.is_private or address.is_loopback or address.is_reserved or address.is_link_local)
    except ValueError:
        return True


def _local_canvas_asset_path(value: str) -> Optional[Path]:
    text = str(value or "").strip().replace("\\", "/")
    parsed = urllib.parse.urlparse(text)
    if parsed.scheme in {"http", "https"} and (parsed.hostname or "").lower() in {"127.0.0.1", "localhost", "::1"}:
        text = parsed.path
    if text.startswith("assets/") or text.startswith("output/"):
        text = "/" + text
    text = text.split("?", 1)[0].split("#", 1)[0]
    mappings = {"/assets/": _APP_DIR / "assets", "/output/": _APP_DIR / "output"}
    for prefix, base_dir in mappings.items():
        if not text.startswith(prefix):
            continue
        path = (base_dir / text[len(prefix):]).resolve()
        try:
            path.relative_to(base_dir.resolve())
        except ValueError:
            return None
        return path if path.is_file() else None
    candidate = Path(text)
    if not candidate.is_absolute() or not candidate.is_file():
        return None
    for base_dir in (_APP_DIR / "assets", _APP_DIR / "output"):
        try:
            candidate.resolve().relative_to(base_dir.resolve())
            return candidate.resolve()
        except ValueError:
            continue
    return None


def _data_uri_from_bytes(raw: bytes, *, source_name: str = "reference image") -> str:
    if not raw:
        raise HTTPException(status_code=422, detail=f"Accio Agent reference image is empty: {source_name}")
    if len(raw) > ACCIO_AGENT_MAX_REFERENCE_BYTES:
        raise HTTPException(status_code=413, detail="Accio Agent reference image exceeds 18 MB")

    try:
        from PIL import Image, ImageOps

        with Image.open(io.BytesIO(raw)) as opened:
            image_format = str(opened.format or "").upper()
            mime_type = Image.MIME.get(image_format, "")
            if not mime_type.startswith("image/"):
                raise OSError("unsupported image format")
            if max(opened.size) > ACCIO_AGENT_MAX_REFERENCE_EDGE or len(raw) > ACCIO_AGENT_CDN_DIRECT_UPLOAD_BYTES:
                image = ImageOps.exif_transpose(opened)
                image.thumbnail(
                    (ACCIO_AGENT_MAX_REFERENCE_EDGE, ACCIO_AGENT_MAX_REFERENCE_EDGE),
                    Image.Resampling.LANCZOS,
                )
                output = io.BytesIO()
                if image_format in {"JPEG", "JPG"} or len(raw) > ACCIO_AGENT_CDN_DIRECT_UPLOAD_BYTES:
                    image.convert("RGB").save(output, format="JPEG", quality=95, optimize=True)
                    mime_type = "image/jpeg"
                else:
                    image.save(output, format="PNG", optimize=True)
                    mime_type = "image/png"
                raw = output.getvalue()
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=422, detail="Accio Agent only accepts valid image reference materials") from exc

    if len(raw) > ACCIO_AGENT_MAX_REFERENCE_BYTES:
        raise HTTPException(status_code=413, detail="Accio Agent normalized reference image exceeds 18 MB")
    return f"data:{mime_type};base64,{base64.b64encode(raw).decode('ascii')}"


def _data_uri_from_path(path: Path) -> str:
    return _data_uri_from_bytes(path.read_bytes(), source_name=path.name)


def _video_data_uri_from_path(path: Path) -> str:
    mime_type = str(mimetypes.guess_type(path.name)[0] or "").lower()
    if not mime_type.startswith("video/"):
        raise HTTPException(status_code=422, detail="Accio Agent Video Edit requires a valid video file")
    try:
        size = path.stat().st_size
        if size <= 0:
            raise HTTPException(status_code=422, detail="Accio Agent source video is empty")
        if size > ACCIO_AGENT_MAX_VIDEO_REFERENCE_BYTES:
            raise HTTPException(status_code=413, detail="Accio Agent source video exceeds 250 MB")
        raw = path.read_bytes()
    except HTTPException:
        raise
    except OSError as exc:
        raise HTTPException(status_code=404, detail="Accio Agent source video no longer exists") from exc
    return f"data:{mime_type};base64,{base64.b64encode(raw).decode('ascii')}"


def _normalize_reference_data_uri(data_uri: str) -> str:
    match = re.fullmatch(r"data:image/[^;,]+;base64,(.*)", str(data_uri or "").strip(), flags=re.DOTALL | re.IGNORECASE)
    if not match:
        raise HTTPException(status_code=422, detail="Accio Agent reference data URI is invalid")
    try:
        raw = base64.b64decode(match.group(1), validate=True)
    except (ValueError, base64.binascii.Error) as exc:
        raise HTTPException(status_code=422, detail="Accio Agent reference data URI is invalid") from exc
    return _data_uri_from_bytes(raw)


async def _upload_accio_agent_data_uri(data_uri: str) -> str:
    cache_key = hashlib.sha256(data_uri.encode("utf-8")).hexdigest()
    cached_url = _ACCIO_CDN_UPLOAD_CACHE.get(cache_key, "")
    if _is_public_https_url(cached_url):
        return cached_url
    lock_key, lock = _upload_lock(_ACCIO_CDN_UPLOAD_LOCKS, cache_key)
    try:
        async with lock:
            cached_url = _ACCIO_CDN_UPLOAD_CACHE.get(cache_key, "")
            if _is_public_https_url(cached_url):
                _ACCIO_CDN_UPLOAD_CACHE.move_to_end(cache_key)
                return cached_url
            failed_at = float(_ACCIO_CDN_UPLOAD_FAILURE_CACHE.get(cache_key) or 0)
            if failed_at and time.monotonic() - failed_at < ACCIO_AGENT_CDN_FAILURE_TTL_SECONDS:
                raise HTTPException(status_code=502, detail="CDN upload failed: no CDN URL in response")
            last_error: Optional[HTTPException] = None
            for attempt in range(5):
                try:
                    result = await _gateway_request("POST", "/api/image/cdn/upload", payload={"data_uri": data_uri}, timeout=120)
                    url = str(result.get("url") or (result.get("data") or {}).get("url") or "").strip()
                    if _is_public_https_url(url):
                        _bounded_cache_set(_ACCIO_CDN_UPLOAD_CACHE, cache_key, url)
                        _ACCIO_CDN_UPLOAD_FAILURE_CACHE.pop(cache_key, None)
                        return url
                    last_error = HTTPException(status_code=502, detail="Accio Agent native material upload returned no public CDN URL")
                except HTTPException as exc:
                    # Accio Desktop occasionally receives an empty CDN response on a valid upload.
                    if "CDN upload failed: no CDN URL in response" not in str(exc.detail):
                        raise
                    last_error = exc
                if attempt < 4:
                    await asyncio.sleep(1.5 * (attempt + 1))
            _ACCIO_CDN_UPLOAD_FAILURE_CACHE[cache_key] = time.monotonic()
            while len(_ACCIO_CDN_UPLOAD_FAILURE_CACHE) > 128:
                _ACCIO_CDN_UPLOAD_FAILURE_CACHE.pop(next(iter(_ACCIO_CDN_UPLOAD_FAILURE_CACHE)), None)
            raise last_error or HTTPException(status_code=502, detail="Accio Agent native material upload failed")
    finally:
        _release_upload_lock_later(_ACCIO_CDN_UPLOAD_LOCKS, lock_key, lock)


async def _upload_canvas_media_to_cloud(source: str, local_path: Path) -> str:
    try:
        signature = f"{local_path.resolve()}:{local_path.stat().st_mtime_ns}:{local_path.stat().st_size}"
    except OSError as exc:
        raise HTTPException(status_code=404, detail="Accio Agent local reference no longer exists") from exc
    cache_key = hashlib.sha256(signature.encode("utf-8")).hexdigest()
    cached_url = _CLOUD_MEDIA_UPLOAD_CACHE.get(cache_key, "")
    if _is_public_https_url(cached_url):
        return cached_url
    lock_key, lock = _upload_lock(_CLOUD_MEDIA_UPLOAD_LOCKS, cache_key)
    try:
        async with lock:
            cached_url = _CLOUD_MEDIA_UPLOAD_CACHE.get(cache_key, "")
            if _is_public_https_url(cached_url):
                _CLOUD_MEDIA_UPLOAD_CACHE.move_to_end(cache_key)
                return cached_url
            try:
                import main as upstream

                result = await upstream.upload_local_video_to_cloud(source, "auto")
            except HTTPException:
                raise
            except Exception as exc:
                raise HTTPException(status_code=502, detail=f"Accio Agent cloud material upload failed: {exc}") from exc
            url = str((result or {}).get("url") or "").strip() if isinstance(result, dict) else ""
            if not _is_public_https_url(url):
                raise HTTPException(status_code=502, detail="Accio Agent cloud material upload returned no public HTTPS URL")
            _bounded_cache_set(_CLOUD_MEDIA_UPLOAD_CACHE, cache_key, url)
            return url
    finally:
        _release_upload_lock_later(_CLOUD_MEDIA_UPLOAD_LOCKS, lock_key, lock)


async def _download_public_image_as_data_uri(url: str) -> str:
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(connect=15, read=60, write=30, pool=15), follow_redirects=True) as client:
            response = await client.get(url)
            response.raise_for_status()
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=422, detail=f"Accio Agent could not download the public reference image: {exc}") from exc
    content_type = str(response.headers.get("content-type") or "").split(";", 1)[0].lower()
    raw = response.content
    if not content_type.startswith("image/"):
        raise HTTPException(status_code=422, detail="Accio Agent public reference URL did not return an image")
    if not raw or len(raw) > ACCIO_AGENT_MAX_REFERENCE_BYTES:
        raise HTTPException(status_code=413, detail="Accio Agent public reference image exceeds 18 MB")
    return await asyncio.to_thread(_data_uri_from_bytes, raw, source_name=url)


async def _material_to_accio_cdn_url(value: Any) -> str:
    source = _reference_url(value)
    if not source:
        raise HTTPException(status_code=422, detail="Accio Agent reference image is empty")
    hostname = (urllib.parse.urlparse(source).hostname or "").lower()
    if _is_public_https_url(source) and hostname.endswith("alicdn.com"):
        return source
    if source.startswith("data:image/") and ";base64," in source:
        normalized = await asyncio.to_thread(_normalize_reference_data_uri, source)
        return await _upload_accio_agent_data_uri(normalized)
    local_path = _local_canvas_asset_path(source)
    if local_path:
        try:
            data_uri = await asyncio.to_thread(_data_uri_from_path, local_path)
            return await _upload_accio_agent_data_uri(data_uri)
        except HTTPException as exc:
            if "CDN upload failed: no CDN URL in response" not in str(exc.detail):
                raise
            local_source = urllib.parse.urlparse(source).path if source.startswith(("http://", "https://")) else source
            return await _upload_canvas_media_to_cloud(local_source, local_path)
    if _is_public_https_url(source):
        try:
            return await _upload_accio_agent_data_uri(await _download_public_image_as_data_uri(source))
        except HTTPException as exc:
            if "CDN upload failed: no CDN URL in response" not in str(exc.detail):
                raise
            return source
    raise HTTPException(status_code=422, detail="Accio Agent reference must be an image in Canvas assets/output, a data URI, or a public HTTPS URL")


async def _public_reference_urls(reference_images: Iterable[Any], *, limit: int = ACCIO_AGENT_IMAGE_REFERENCE_LIMIT) -> List[str]:
    return [url for url, _ in await _public_reference_materials(reference_images, limit=limit)]


async def _public_reference_materials(reference_images: Iterable[Any], *, limit: int = ACCIO_AGENT_IMAGE_REFERENCE_LIMIT) -> List[tuple[str, str]]:
    materials = [(source, _reference_role(item)) for item in reference_images or [] if (source := _reference_url(item))]
    if not materials:
        raise HTTPException(status_code=400, detail="Accio Agent image editing requires one reference image")
    if len(materials) > limit:
        raise HTTPException(status_code=400, detail=f"Accio Agent supports at most {limit} reference images")
    semaphore = asyncio.Semaphore(ACCIO_AGENT_REFERENCE_UPLOAD_CONCURRENCY)

    async def resolve(source: str, role: str) -> tuple[str, str]:
        async with semaphore:
            return await _material_to_accio_cdn_url(source), role

    tasks = [asyncio.create_task(resolve(source, role)) for source, role in materials]
    try:
        return list(await asyncio.gather(*tasks))
    except BaseException:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        raise


async def _video_to_accio_reference(value: Any, *, direct: bool = False) -> str:
    source = _reference_url(value)
    if _is_public_https_url(source):
        return source
    local_path = _local_canvas_asset_path(source)
    if not local_path:
        raise HTTPException(
            status_code=422,
            detail="HappyHorse Video Edit requires a video in Canvas assets/output or a public HTTPS URL",
        )
    if direct:
        return str(local_path)
    return await asyncio.to_thread(_video_data_uri_from_path, local_path)


def _video_estimate_payload(request_payload: Dict[str, Any]) -> Dict[str, Any]:
    """Remove source video bytes; Phoenix estimates video edits from billing fields."""
    if request_payload.get("mode") != "video-edit":
        return request_payload
    return {
        key: value
        for key, value in request_payload.items()
        if key not in {"video_url", "mediaList"}
    }


def _agent_accounts_dirs() -> List[Path]:
    return accio_accounts_dirs()


def _context_fields_from_json(value: Any) -> tuple[str, str]:
    conversation_id = ""
    preferred_agent_id = ""
    fallback_agent_id = ""
    stack = [value]
    while stack:
        current = stack.pop()
        if isinstance(current, dict):
            for key, item in current.items():
                normalized_key = re.sub(r"[^a-z]", "", str(key).lower())
                if normalized_key == "conversationid" and isinstance(item, (str, int)) and not conversation_id:
                    conversation_id = str(item).strip()
                elif normalized_key == "agentid" and isinstance(item, (str, int)):
                    agent_id = str(item).strip()
                    if agent_id.startswith("MID-") and not preferred_agent_id:
                        preferred_agent_id = agent_id
                    elif agent_id and not fallback_agent_id:
                        fallback_agent_id = agent_id
                elif isinstance(item, (dict, list)):
                    stack.append(item)
        elif isinstance(current, list):
            stack.extend(current)
    return conversation_id, preferred_agent_id or fallback_agent_id


def _context_from_conversation_file(path: Path) -> Optional[Dict[str, str]]:
    conversation_id = ""
    preferred_agent_id = ""
    fallback_agent_id = ""
    filename_match = re.match(r"(CID-[^.]+)", path.name, flags=re.IGNORECASE)
    if filename_match:
        conversation_id = filename_match.group(1)
    try:
        with path.open("r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                if not line.strip():
                    continue
                try:
                    parsed = json.loads(line)
                except ValueError:
                    parsed = None
                if parsed is not None:
                    parsed_conversation, parsed_agent = _context_fields_from_json(parsed)
                    conversation_id = parsed_conversation or conversation_id
                    if parsed_agent.startswith("MID-"):
                        preferred_agent_id = parsed_agent
                    elif parsed_agent and not fallback_agent_id:
                        fallback_agent_id = parsed_agent
                if not conversation_id:
                    match = re.search(r'"(?:conversationId|conversation_id)"\s*:\s*"([^"]+)"', line)
                    if match:
                        conversation_id = match.group(1).strip()
                match = re.search(r'"(?:agentId|agent_id)"\s*:\s*"([^"]+)"', line)
                if match:
                    agent_id = match.group(1).strip()
                    if agent_id.startswith("MID-"):
                        preferred_agent_id = agent_id
                    elif agent_id and not fallback_agent_id:
                        fallback_agent_id = agent_id
                if conversation_id and preferred_agent_id:
                    break
    except OSError:
        return None
    agent_id = preferred_agent_id or fallback_agent_id
    return {"conversation_id": conversation_id, "agent_id": agent_id} if conversation_id and agent_id else None


def _agent_conversation_candidates() -> List[Path]:
    candidates = {}
    for accounts_dir in _agent_accounts_dirs():
        for pattern in ("*/conversations/dm/*.jsonl", "*/conversations/*.jsonl"):
            for path in accounts_dir.glob(pattern):
                try:
                    candidates[path] = path.stat().st_mtime
                except OSError:
                    continue
    return [path for path, _ in sorted(candidates.items(), key=lambda item: item[1], reverse=True)]


def _discover_agent_context() -> Dict[str, str]:
    cached_at = float(_AGENT_CONTEXT_CACHE.get("cached_at") or 0)
    if _AGENT_CONTEXT_CACHE and time.monotonic() - cached_at < ACCIO_AGENT_CONTEXT_CACHE_TTL_SECONDS:
        return {
            "conversation_id": str(_AGENT_CONTEXT_CACHE.get("conversation_id") or ""),
            "agent_id": str(_AGENT_CONTEXT_CACHE.get("agent_id") or ""),
        }
    _AGENT_CONTEXT_CACHE.clear()
    for path in _agent_conversation_candidates()[:ACCIO_AGENT_CONTEXT_FILE_LIMIT]:
        context = _context_from_conversation_file(path)
        if not context:
            continue
        _AGENT_CONTEXT_CACHE.update({**context, "cached_at": time.monotonic(), "source": str(path)})
        return dict(context)
    raise HTTPException(
        status_code=503,
        detail="Accio Agent needs one local main/default-agent conversation. On this computer, open Accio as the current Windows user, send one text message, wait for its reply, then retry.",
    )


def _new_image_context() -> Dict[str, str]:
    context = _discover_agent_context()
    return {
        "message_id": f"canvas-accio-agent-{uuid.uuid4().hex}",
        "conversation_id": context["conversation_id"],
        "agent_id": context["agent_id"],
    }


def _aspect_ratio_from_size(size: str, fallback: str = "1:1") -> str:
    text = str(size or "").lower().replace(" ", "")
    if "x" not in text:
        return fallback
    try:
        width, height = [int(value) for value in text.split("x", 1)]
    except ValueError:
        return fallback
    if not width or not height:
        return fallback
    candidates = {
        "1:1": 1,
        "2:3": 2 / 3,
        "3:2": 3 / 2,
        "3:4": 3 / 4,
        "4:3": 4 / 3,
        "4:5": 4 / 5,
        "5:4": 5 / 4,
        "9:16": 9 / 16,
        "16:9": 16 / 9,
        "21:9": 21 / 9,
    }
    return min(candidates, key=lambda name: abs(candidates[name] - width / height))


def _normalize_accio_agent_image_size(size: str) -> tuple[str, str, str]:
    text = str(size or "").strip().lower().replace(" ", "")
    if not text or text == "auto":
        return "", "1:1", "1K"
    match = re.fullmatch(r"(\d+)x(\d+)", text)
    if not match:
        raise HTTPException(status_code=400, detail="Accio Agent image size must use WIDTHxHEIGHT format")
    width, height = (int(match.group(1)), int(match.group(2)))
    if not (
        ACCIO_AGENT_IMAGE_MIN_EDGE <= width <= ACCIO_AGENT_IMAGE_MAX_EDGE
        and ACCIO_AGENT_IMAGE_MIN_EDGE <= height <= ACCIO_AGENT_IMAGE_MAX_EDGE
    ):
        raise HTTPException(
            status_code=400,
            detail="Accio Agent gpt-image-2 supports native image edges from 256 to 4096 pixels",
        )
    width = min(ACCIO_AGENT_IMAGE_MAX_EDGE, ((width + 15) // 16) * 16)
    height = min(ACCIO_AGENT_IMAGE_MAX_EDGE, ((height + 15) // 16) * 16)
    normalized = f"{width}x{height}"
    longest_edge = max(width, height)
    resolution = "4K" if longest_edge > ACCIO_AGENT_GEMINI_IMAGE_MAX_EDGE else "2K" if longest_edge > 1536 else "1K"
    return normalized, _aspect_ratio_from_size(normalized), resolution


def _accio_agent_image_parameters(
    model: str,
    size: str,
    aspect_ratio: str = "",
    resolution: str = "",
) -> Dict[str, str]:
    model_id = str(model or ACCIO_AGENT_IMAGE_MODEL).strip()
    task_type = ACCIO_AGENT_IMAGE_MODELS.get(model_id)
    if not task_type:
        raise HTTPException(status_code=400, detail=f"Unsupported Accio Agent image model: {model_id}")

    native_size, derived_ratio, derived_resolution = _normalize_accio_agent_image_size(size)
    ratio = str(aspect_ratio or derived_ratio).strip()
    if ratio not in ACCIO_AGENT_IMAGE_RATIOS:
        raise HTTPException(
            status_code=400,
            detail=f"Accio Agent image aspect ratio must be one of: {', '.join(sorted(ACCIO_AGENT_IMAGE_RATIOS))}",
        )
    native_resolution = str(resolution or derived_resolution).strip().upper()
    allowed_resolutions = (
        ACCIO_AGENT_IMAGE_RESOLUTIONS
        if model_id == ACCIO_AGENT_IMAGE_MODEL
        else ACCIO_AGENT_GEMINI_IMAGE_RESOLUTIONS
    )
    if native_resolution not in allowed_resolutions:
        supported = ", ".join(sorted(allowed_resolutions))
        raise HTTPException(status_code=400, detail=f"{model_id} image resolution supports only {supported}")

    parameters = {
        "aspect_ratio": ratio,
        "task_type": task_type,
        "resolution": native_resolution,
    }
    if model_id == ACCIO_AGENT_IMAGE_MODEL and native_size:
        parameters["size"] = native_size
    elif native_size:
        width, height = (int(value) for value in native_size.split("x", 1))
        if max(width, height) > ACCIO_AGENT_GEMINI_IMAGE_MAX_EDGE:
            raise HTTPException(
                status_code=400,
                detail=f"{model_id} accepts native 1K or 2K output only; select 2K or smaller",
            )
    return parameters


def _image_url_from_response(data: Dict[str, Any]) -> str:
    body = data.get("data") if isinstance(data.get("data"), dict) else data
    candidates: List[Any] = []
    if isinstance(body, dict):
        candidates.extend([body.get("url"), body.get("image"), body.get("imageUrl"), body.get("image_url")])
        for key in ("images", "imageUrls", "imageUrlList"):
            if isinstance(body.get(key), list):
                candidates.extend(body[key])
    for value in candidates:
        if isinstance(value, dict):
            value = value.get("url") or value.get("imageUrl")
        if isinstance(value, str) and value.startswith(("http://", "https://")):
            return value
    return ""


async def generate_accio_agent_image(
    prompt: str,
    size: str,
    quality: str,
    model: str,
    reference_images: Optional[List[Dict[str, Any]]] = None,
    aspect_ratio: str = "",
    resolution: str = "",
) -> tuple[Dict[str, str], Dict[str, Any]]:
    model_id = str(model or ACCIO_AGENT_IMAGE_MODEL).strip()
    parameters = _accio_agent_image_parameters(model_id, size, aspect_ratio, resolution)
    reference_urls = await _public_reference_urls(reference_images or [])
    result = await _gateway_request(
        "POST",
        "/api/image/edit",
        payload={
            "prompt": str(prompt or "").strip(),
            "reference_images": reference_urls,
            **parameters,
            **_new_image_context(),
        },
        timeout=180,
    )
    image_url = _image_url_from_response(result)
    if not image_url:
        raise HTTPException(status_code=502, detail="Accio Agent image edit returned no image URL")
    # Infinite Canvas' asynchronous image-task runner consumes the same
    # typed image item used by every other upstream provider. Keep `url` for
    # the standalone custom endpoint while supplying the native `type/value`
    # pair required by save_ai_image_to_output().
    image = {"type": "url", "value": image_url, "url": image_url}
    return image, {
        "provider": ACCIO_AGENT_PROVIDER_ID,
        "model": model_id,
        "requested_model": model_id,
        "routing_mode": parameters["task_type"],
        "adaptive_routing": model_id == "gemini-3-pro-image",
        "data": [{"url": image_url}],
        "raw": result,
    }


async def generate_accio_agent_text_image(*args: Any, **kwargs: Any) -> tuple[Dict[str, str], Dict[str, Any]]:
    raise HTTPException(status_code=503, detail="This Accio Desktop version does not expose its native image_generate bridge. Text-to-image remains disabled rather than falling back to an i豆 provider.")


def _payload_value(payload: Any, name: str, default: Any = None) -> Any:
    return payload.get(name, default) if isinstance(payload, dict) else getattr(payload, name, default)


async def _video_request_payload(payload: Any) -> Dict[str, Any]:
    model = str(_payload_value(payload, "model", "") or ACCIO_AGENT_VIDEO_MODEL).strip()
    ratio = str(_payload_value(payload, "aspect_ratio", "") or "16:9").strip()
    resolution = str(_payload_value(payload, "resolution", "") or ACCIO_AGENT_VIDEO_RESOLUTION).strip().upper()
    prompt = str(_payload_value(payload, "prompt", "") or "").strip()
    if not prompt:
        raise HTTPException(status_code=400, detail="Video prompt is required")
    try:
        duration = int(_payload_value(payload, "duration", 4) or 4)
    except (TypeError, ValueError):
        duration = 4
    images = _payload_value(payload, "images", []) or []
    if model == ACCIO_AGENT_VIDEO_MODEL:
        if ratio not in ACCIO_AGENT_VIDEO_RATIOS:
            raise HTTPException(status_code=400, detail="Google Veo supports only 16:9 and 9:16")
        if duration not in ACCIO_AGENT_VIDEO_DURATIONS:
            raise HTTPException(status_code=400, detail="Google Veo supports only 4, 6, or 8 seconds")
        if resolution not in ACCIO_AGENT_VIDEO_RESOLUTIONS:
            raise HTTPException(status_code=400, detail="Google Veo supports only 720P or 1080P")
        image_url = (await _public_reference_urls(images, limit=1))[0]
        return {"provider": ACCIO_AGENT_VIDEO_PROVIDER, "model": ACCIO_AGENT_VIDEO_MODEL, "mode": "i2v", "duration": duration, "ratio": ratio, "resolution": resolution, "prompt": prompt, "image_url": image_url, "mediaList": [{"type": "first_frame", "url": image_url}]}
    mode = ACCIO_AGENT_HAPPYHORSE_MODELS.get(model)
    if not mode:
        raise HTTPException(status_code=400, detail=f"Unsupported Accio Agent video model: {model}")
    if ratio not in ACCIO_AGENT_HAPPYHORSE_RATIOS:
        raise HTTPException(status_code=400, detail="HappyHorse supports 16:9, 9:16, 4:3, 3:4, or 1:1")
    if not 3 <= duration <= 15:
        raise HTTPException(status_code=400, detail="HappyHorse supports 3 to 15 seconds")
    if resolution not in ACCIO_AGENT_HAPPYHORSE_RESOLUTIONS:
        raise HTTPException(status_code=400, detail="HappyHorse supports only 720P or 1080P")
    request = {"provider": ACCIO_AGENT_HAPPYHORSE_PROVIDER, "model": model, "mode": mode, "duration": duration, "resolution": resolution, "prompt": prompt}
    if mode == "t2v":
        return {**request, "ratio": ratio}
    if mode == "i2v":
        materials = await _public_reference_materials(images, limit=2)
        image_urls = [url for url, _ in materials]
        has_explicit_roles = any(role for _, role in materials)
        media_list = []
        for index, (url, explicit_role) in enumerate(materials):
            role = explicit_role
            if not role:
                role = "first_frame" if index == 0 else "last_frame" if index == 1 and not has_explicit_roles else "reference_image"
            media_list.append({"type": role, "url": url})
        return {**request, "image_urls": image_urls, "image_url": image_urls[0], "mediaList": media_list}
    if mode == "r2v":
        reference_images = await _public_reference_urls(images, limit=9)
        return {**request, "ratio": ratio, "reference_images": reference_images, "mediaList": [{"type": "reference_image", "url": url} for url in reference_images]}
    videos = _payload_value(payload, "videos", []) or []
    if not videos:
        raise HTTPException(status_code=422, detail="HappyHorse Video Edit requires one source video")
    reference_images = await _public_reference_urls(images, limit=9) if images else []
    video_url = await _video_to_accio_reference(videos[0], direct=bool(reference_images))
    if not reference_images:
        return {**request, "video_url": video_url, "mediaList": [{"type": "video", "url": video_url}]}
    return {
        **request,
        "video_url": video_url,
        "image_url": reference_images[0],
        "image_urls": reference_images,
        "reference_images": reference_images,
        "mediaList": [
            {"type": "video", "url": video_url},
            *({"type": "reference_image", "url": url} for url in reference_images),
        ],
    }


async def estimate_accio_agent_video(payload: Any) -> Dict[str, Any]:
    request_payload = await _video_request_payload(payload)
    if is_direct_video_edit_payload(request_payload):
        return await estimate_direct_video_edit(request_payload)
    return await _gateway_request(
        "POST",
        "/api/video/estimate",
        payload=_video_estimate_payload(request_payload),
        timeout=45,
    )


def _task_file_candidates() -> List[Path]:
    candidates: List[tuple[float, Path]] = []
    for accounts_dir in _agent_accounts_dirs():
        for path in accounts_dir.glob("*/video-tasks.json"):
            try:
                candidates.append((path.stat().st_mtime, path))
            except OSError:
                continue
    return [path for _, path in sorted(candidates, key=lambda item: item[0], reverse=True)]


def _task_file_records(path: Path) -> List[Dict[str, Any]]:
    key = os.path.normcase(os.path.abspath(str(path)))
    try:
        stat = path.stat()
    except OSError:
        return []
    signature = (stat.st_mtime_ns, stat.st_size)
    cached = _VIDEO_TASK_FILE_CACHE.get(key)
    if cached and cached.get("signature") == signature:
        return cached.get("records") or []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        data = []
    records = [item for item in data if isinstance(item, dict)] if isinstance(data, list) else []
    _VIDEO_TASK_FILE_CACHE[key] = {"signature": signature, "records": records}
    while len(_VIDEO_TASK_FILE_CACHE) > 16:
        _VIDEO_TASK_FILE_CACHE.pop(next(iter(_VIDEO_TASK_FILE_CACHE)), None)
    return records


def _find_local_video_task(task_id: str) -> Dict[str, Any]:
    for path in _task_file_candidates():
        for item in _task_file_records(path):
            if str(item.get("taskId") or "") == task_id:
                return item
    return {}


async def _poll_remote_video_tasks() -> List[Dict[str, Any]]:
    cached_at = float(_VIDEO_REMOTE_POLL_CACHE.get("cached_at") or 0)
    if time.monotonic() - cached_at < 2:
        return _VIDEO_REMOTE_POLL_CACHE.get("records") or []
    async with _VIDEO_REMOTE_POLL_LOCK:
        cached_at = float(_VIDEO_REMOTE_POLL_CACHE.get("cached_at") or 0)
        if time.monotonic() - cached_at < 2:
            return _VIDEO_REMOTE_POLL_CACHE.get("records") or []
        result = await _gateway_request("POST", "/api/video/tasks/poll", payload={}, timeout=120)
        body = result.get("data")
        records = [item for item in body if isinstance(item, dict)] if isinstance(body, list) else []
        _VIDEO_REMOTE_POLL_CACHE.update({"cached_at": time.monotonic(), "records": records})
        return records


def _video_task_result(task_id: str, task: Dict[str, Any]) -> Dict[str, Any]:
    if not task:
        return {"task_id": task_id, "status": "PENDING", "videos": []}
    status = str(task.get("status") or task.get("taskStatus") or "PENDING").upper()
    video_url = str(task.get("videoUrl") or "")
    return {
        "task_id": task_id,
        "status": status,
        "videos": [video_url] if video_url else [],
        "error": str(task.get("errorMessage") or task.get("error") or ""),
        "raw": task,
    }


def _video_status_cache_ttl(result: Dict[str, Any]) -> int:
    status = str(result.get("status") or "").upper()
    if status in {"SUCCEEDED", "FAILED", "CANCELED", "CANCELLED", "ERROR"}:
        return _VIDEO_STATUS_TERMINAL_TTL_SECONDS
    if status in {"PENDING", "RUNNING", "PROCESSING", "QUEUED"}:
        return _VIDEO_STATUS_PENDING_TTL_SECONDS
    return _VIDEO_STATUS_UNKNOWN_TTL_SECONDS


def _cached_video_status(task_id: str) -> Optional[Dict[str, Any]]:
    cached = _VIDEO_STATUS_CACHE.get(task_id)
    if not cached or time.monotonic() >= float(cached.get("expires_at") or 0):
        return None
    result = cached.get("result")
    return copy.deepcopy(result) if isinstance(result, dict) else None


def _cache_video_status(task_id: str, result: Dict[str, Any]) -> Dict[str, Any]:
    _VIDEO_STATUS_CACHE[task_id] = {
        "expires_at": time.monotonic() + _video_status_cache_ttl(result),
        "result": copy.deepcopy(result),
    }
    if _video_status_cache_ttl(result) == _VIDEO_STATUS_TERMINAL_TTL_SECONDS:
        _DIRECT_VIDEO_TASK_IDS.discard(task_id)
    while len(_VIDEO_STATUS_CACHE) > _VIDEO_STATUS_CACHE_MAX:
        oldest_task_id = next(iter(_VIDEO_STATUS_CACHE))
        if oldest_task_id == task_id:
            break
        _VIDEO_STATUS_CACHE.pop(oldest_task_id, None)
        lock = _VIDEO_STATUS_LOCKS.get(oldest_task_id)
        if lock is not None and not lock.locked():
            _VIDEO_STATUS_LOCKS.pop(oldest_task_id, None)
    return copy.deepcopy(result)


def _remember_direct_video_task(task_id: str) -> None:
    _DIRECT_VIDEO_TASK_IDS.add(task_id)
    while len(_DIRECT_VIDEO_TASK_IDS) > ACCIO_AGENT_DIRECT_TASK_CACHE_MAX:
        _DIRECT_VIDEO_TASK_IDS.discard(next(iter(_DIRECT_VIDEO_TASK_IDS)))


def _normalize_video_route(route: str) -> str:
    value = str(route or "").strip().lower()
    if value == ACCIO_AGENT_VIDEO_ROUTE_PHOENIX_DIRECT:
        return ACCIO_AGENT_VIDEO_ROUTE_PHOENIX_DIRECT
    if value == ACCIO_AGENT_VIDEO_ROUTE_DESKTOP:
        return ACCIO_AGENT_VIDEO_ROUTE_DESKTOP
    return ""


async def _query_accio_agent_video_uncached(task_id: str, upstream_route: str = "") -> Dict[str, Any]:
    if upstream_route == ACCIO_AGENT_VIDEO_ROUTE_PHOENIX_DIRECT or task_id in _DIRECT_VIDEO_TASK_IDS:
        direct = await query_direct_video(task_id)
        task = direct.get("data") if isinstance(direct.get("data"), dict) else {}
        return _video_task_result(task_id, task)
    try:
        records = await _poll_remote_video_tasks()
        task = next((item for item in records if str(item.get("taskId") or "") == task_id), {})
        if task:
            return _video_task_result(task_id, task)
    except HTTPException:
        pass
    task = await asyncio.to_thread(_find_local_video_task, task_id)
    if task:
        return _video_task_result(task_id, task)
    try:
        direct = await query_direct_video(task_id)
        direct_task = direct.get("data") if isinstance(direct.get("data"), dict) else {}
        if direct_task:
            return _video_task_result(task_id, direct_task)
    except HTTPException:
        pass
    return _video_task_result(task_id, {})


async def query_accio_agent_video(task_id: str, upstream_route: str = "") -> Dict[str, Any]:
    task_id = str(task_id or "").strip()
    if not task_id:
        return _video_task_result(task_id, {})
    route = _normalize_video_route(upstream_route)
    if route == ACCIO_AGENT_VIDEO_ROUTE_PHOENIX_DIRECT and task_id not in _DIRECT_VIDEO_TASK_IDS:
        # A persisted route is authoritative after a process restart. Drop any
        # route-less status cached before the Canvas record was loaded.
        _VIDEO_STATUS_CACHE.pop(task_id, None)
        _remember_direct_video_task(task_id)
    cached = _cached_video_status(task_id)
    if cached is not None:
        return cached
    lock = _VIDEO_STATUS_LOCKS.setdefault(task_id, asyncio.Lock())
    async with lock:
        cached = _cached_video_status(task_id)
        if cached is not None:
            return cached
        result = await _query_accio_agent_video_uncached(task_id, route)
        return _cache_video_status(task_id, result)


async def submit_accio_agent_video(payload: Any) -> Dict[str, Any]:
    request_payload = await _video_request_payload(payload)
    direct_video_edit = is_direct_video_edit_payload(request_payload)
    if direct_video_edit:
        estimate = await estimate_direct_video_edit(request_payload)
        submit = await submit_direct_video_edit(request_payload)
    else:
        estimate = await _gateway_request(
            "POST",
            "/api/video/estimate",
            payload=_video_estimate_payload(request_payload),
            timeout=45,
        )
        submit = await _gateway_request("POST", "/api/video/generate", payload=request_payload, timeout=180)
    body = submit.get("data") if isinstance(submit.get("data"), dict) else submit
    task_id = str((body or {}).get("taskId") or "") if isinstance(body, dict) else ""
    if not task_id:
        raise HTTPException(status_code=502, detail="Accio Agent video submit returned no task ID")
    _VIDEO_STATUS_CACHE.pop(task_id, None)
    upstream_route = (
        ACCIO_AGENT_VIDEO_ROUTE_PHOENIX_DIRECT
        if direct_video_edit
        else ACCIO_AGENT_VIDEO_ROUTE_DESKTOP
    )
    if direct_video_edit:
        _remember_direct_video_task(task_id)
    return {
        "task_id": task_id,
        "status": "PENDING",
        "upstream_route": upstream_route,
        "estimate": estimate.get("data") or estimate,
        "request": {
            "model": request_payload["model"],
            "mode": request_payload["mode"],
            "duration": request_payload["duration"],
            # HappyHorse I2V follows the first-frame aspect ratio; its native
            # request format intentionally has no ratio field.
            "ratio": request_payload.get("ratio") or "source",
            "resolution": request_payload["resolution"],
        },
    }


async def generate_accio_agent_video(payload: Any, on_submitted=None) -> Dict[str, Any]:
    submitted = await submit_accio_agent_video(payload)
    task_id = submitted["task_id"]
    upstream_route = _normalize_video_route(submitted.get("upstream_route"))
    if on_submitted is not None:
        try:
            signature = inspect.signature(on_submitted)
            parameters = list(signature.parameters.values())
            accepts_metadata = any(item.kind == inspect.Parameter.VAR_POSITIONAL for item in parameters) or sum(
                item.kind in {inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD}
                for item in parameters
            ) >= 2
        except (TypeError, ValueError):
            accepts_metadata = False
        metadata = {"upstream_route": upstream_route}
        callback_result = on_submitted(task_id, metadata) if accepts_metadata else on_submitted(task_id)
        if hasattr(callback_result, "__await__"):
            await callback_result
    deadline = time.monotonic() + ACCIO_AGENT_VIDEO_MAX_WAIT_SECONDS
    while time.monotonic() < deadline:
        result = await query_accio_agent_video(task_id, upstream_route=upstream_route)
        if result["status"] == "SUCCEEDED" and result["videos"]:
            return {"videos": result["videos"], "task_id": task_id, "estimate": submitted["estimate"], "raw": result.get("raw") or result}
        if result["status"] in {"FAILED", "CANCELED", "CANCELLED", "ERROR"}:
            detail = result.get("error") or f"Accio Agent video task {result['status'].lower()}"
            raise HTTPException(status_code=502, detail=detail)
        await asyncio.sleep(3)
    raise HTTPException(status_code=504, detail=f"Accio Agent video task is still running: {task_id}")
