import asyncio
import mimetypes
import os
import time
import urllib.parse
from typing import Any, Dict, Iterable, Tuple

import httpx
from fastapi import HTTPException

import main as upstream


SORA_PROVIDER_IDS = {"sora", "sora-api", "custom-api-6"}
SORA_MODELS = {"sora-2", "sora-2-8s", "sora-2-12s", "sora-2-pro"}
DEFAULT_SORA_VIDEO_BASE_URL = "https://new.suxi.ai"
SORA_VIDEO_BASE_URL_ENV = "SORA_VIDEO_BASE_URL"
SORA_VIDEO_TIMEOUT = max(60, int(os.getenv("SORA_VIDEO_TIMEOUT", "1800") or "1800"))
SORA_VIDEO_POLL_INTERVAL = max(2, int(os.getenv("SORA_VIDEO_POLL_INTERVAL", "5") or "5"))


def _text(value: Any, fallback: str = "") -> str:
    text = str(value or "").strip()
    return text if text else fallback


def _payload_value(payload: Any, key: str, fallback: Any = None) -> Any:
    if isinstance(payload, dict):
        return payload.get(key, fallback)
    return getattr(payload, key, fallback)


def _model_name(payload: Any) -> str:
    return _text(_payload_value(payload, "model"), "sora-2")


def _provider_id(provider: Any = None, provider_id: str = "") -> str:
    if provider_id:
        return _text(provider_id).lower()
    if isinstance(provider, dict):
        return _text(provider.get("id")).lower()
    return ""


def is_sora_video_request(payload: Any = None, provider: Any = None, provider_id: str = "") -> bool:
    model = _model_name(payload).lower()
    pid = _provider_id(provider, provider_id)
    if model in SORA_MODELS:
        if pid in SORA_PROVIDER_IDS:
            return True
        if isinstance(provider, dict):
            base_url = _text(provider.get("base_url")).lower()
            protocol = _text(provider.get("protocol")).lower()
            return protocol == "openai" and "suxi.ai" in base_url
    return False


def _sora_base_url(provider: Dict[str, Any]) -> str:
    override = _text(os.getenv(SORA_VIDEO_BASE_URL_ENV))
    if override:
        return override.rstrip("/")
    base_url = _text((provider or {}).get("base_url"), DEFAULT_SORA_VIDEO_BASE_URL).rstrip("/")
    parsed = urllib.parse.urlparse(base_url)
    host = (parsed.netloc or "").lower()
    if host == "new-us.suxi.ai":
        # The Sora video endpoint documented by the provider lives on new.suxi.ai.
        return DEFAULT_SORA_VIDEO_BASE_URL
    if base_url.endswith("/v1"):
        return base_url[: -len("/v1")]
    return base_url or DEFAULT_SORA_VIDEO_BASE_URL


def _seconds(payload: Any) -> int:
    duration = _payload_value(payload, "duration", 4)
    try:
        return max(1, min(60, int(duration or 4)))
    except Exception:
        return 4


def _aspect_ratio(value: Any) -> str:
    text = _text(value, "16:9")
    if text in {"16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "9:21"}:
        return text
    if "×" in text:
        text = text.replace("×", ":")
    if "x" in text:
        text = text.replace("x", ":")
    return text if ":" in text else "16:9"


def _reference_url(ref: Any) -> str:
    if isinstance(ref, dict):
        return _text(ref.get("url") or ref.get("src") or ref.get("path"))
    return _text(getattr(ref, "url", ""))


def _sora_size_for_payload(payload: Any, model: str) -> str:
    requested_size = _text(_payload_value(payload, "size"))
    if requested_size:
        return requested_size.replace(chr(215), "x")
    resolution = _text(_payload_value(payload, "resolution")).lower()
    if not resolution or resolution in {"auto", "default"}:
        return ""
    ratio = _aspect_ratio(_payload_value(payload, "aspect_ratio", "16:9"))
    portrait = ratio in {"9:16", "3:4", "9:21"} or ratio.startswith("9:")
    square = ratio == "1:1"
    model_lc = _text(model).lower()
    if resolution in {"1080p", "1080", "fhd", "fullhd", "full-hd"}:
        if model_lc != "sora-2-pro":
            raise HTTPException(status_code=400, detail="Sora 1080p requires model sora-2-pro. Please switch model to sora-2-pro or use 720p/Auto.")
        if square:
            raise HTTPException(status_code=400, detail="Sora 1080p only supports 16:9 or 9:16, not 1:1.")
        return "1080x1920" if portrait else "1920x1080"
    if resolution in {"720p", "720", "hd"}:
        if square:
            return "720x720"
        return "720x1280" if portrait else "1280x720"
    if resolution in {"1024p", "1024"}:
        if model_lc != "sora-2-pro":
            raise HTTPException(status_code=400, detail="Sora 1024/1792 size requires model sora-2-pro.")
        if square:
            return "1024x1024"
        return "1024x1792" if portrait else "1792x1024"
    if "x" in resolution:
        return resolution
    return ""


def _content_type_for_path(path: str) -> str:
    guessed = mimetypes.guess_type(path)[0]
    return guessed or "application/octet-stream"


async def _reference_file_for_upload(client: httpx.AsyncClient, ref_url: str) -> Tuple[str, bytes, str] | None:
    ref_url = _text(ref_url)
    if not ref_url:
        return None
    if ref_url.startswith("http://") or ref_url.startswith("https://"):
        response = await client.get(ref_url)
        response.raise_for_status()
        content_type = (response.headers.get("content-type") or "image/png").split(";")[0].strip()
        name = os.path.basename(urllib.parse.urlparse(ref_url).path) or "input_image.png"
        return name, response.content, content_type

    local_path = ""
    temp_paths = []
    try:
        local_path, temp_paths = await upstream.codex_prepare_local_media(ref_url)
        if not local_path or not os.path.exists(local_path):
            return None
        with open(local_path, "rb") as fh:
            raw = fh.read()
        return os.path.basename(local_path) or "input_image.png", raw, _content_type_for_path(local_path)
    finally:
        for temp_path in temp_paths:
            try:
                os.remove(temp_path)
            except Exception:
                pass


def _video_url_from_result(raw: Any) -> str:
    if not isinstance(raw, dict):
        return ""
    for key in ("video_url", "url", "output_url", "outputUrl"):
        value = _text(raw.get(key))
        if value:
            return value
    data = raw.get("data")
    if isinstance(data, dict):
        return _video_url_from_result(data)
    return ""


def _failure_reason(raw: Any) -> str:
    if not isinstance(raw, dict):
        return _text(raw, "unknown error")
    error = raw.get("error")
    if isinstance(error, dict):
        return _text(error.get("message") or error)
    return _text(raw.get("message") or raw.get("status") or raw, "unknown error")


async def _poll_sora_video(client: httpx.AsyncClient, provider: Dict[str, Any], task_id: str, base_url: str) -> Dict[str, Any]:
    deadline = time.monotonic() + SORA_VIDEO_TIMEOUT
    query_url = f"{base_url.rstrip('/')}/v1/videos/{urllib.parse.quote(task_id, safe='')}"
    last_raw: Dict[str, Any] = {}
    while time.monotonic() < deadline:
        await asyncio.sleep(SORA_VIDEO_POLL_INTERVAL)
        response = await client.get(query_url, headers=upstream.api_headers(provider=provider))
        response.raise_for_status()
        raw = response.json()
        last_raw = raw if isinstance(raw, dict) else {"raw": raw}
        status = _text(last_raw.get("status") or last_raw.get("upstream_status")).lower()
        url = _video_url_from_result(last_raw)
        if status in {"completed", "complete", "succeeded", "success", "done"} and url:
            return last_raw
        if status in {"failed", "failure", "error", "cancelled", "canceled", "expired"}:
            raise HTTPException(status_code=502, detail=f"Sora video generation failed: {_failure_reason(last_raw)}")
        if url:
            return last_raw
    raise HTTPException(status_code=504, detail=f"Sora video generation timed out: {last_raw or task_id}")


async def generate_sora_video(payload: Any, provider: Dict[str, Any]) -> Dict[str, Any]:
    prompt = _text(_payload_value(payload, "prompt"))
    if not prompt:
        raise HTTPException(status_code=400, detail="Sora video prompt cannot be empty")
    model = _model_name(payload)
    base_url = _sora_base_url(provider)
    submit_url = f"{base_url.rstrip('/')}/v1/videos"
    seconds = _seconds(payload)
    data = {
        "prompt": prompt,
        "model": model,
        "seconds": str(seconds),
        "aspect_ratio": _aspect_ratio(_payload_value(payload, "aspect_ratio", "16:9")),
    }
    sora_size = _sora_size_for_payload(payload, model)
    if sora_size:
        data["size"] = sora_size
    refs = list(_payload_value(payload, "images", []) or [])

    async with httpx.AsyncClient(timeout=httpx.Timeout(connect=20.0, read=180.0, write=180.0, pool=20.0)) as client:
        files = None
        first_ref = _reference_url(refs[0]) if refs else ""
        upload_file = await _reference_file_for_upload(client, first_ref) if first_ref else None
        if upload_file:
            files = {"input_reference": upload_file}
        else:
            files = {key: (None, value) for key, value in data.items()}
        response = await client.post(
            submit_url,
            headers=upstream.api_headers(json_body=False, provider=provider, model=model),
            data=data if upload_file else None,
            files=files,
        )
        response.raise_for_status()
        try:
            raw = response.json()
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Sora video API returned non-JSON response: {(response.text or '')[:500]}") from exc

        task_id = _text(raw.get("task_id") or raw.get("id")) if isinstance(raw, dict) else ""
        result = raw
        if task_id and not _video_url_from_result(raw):
            result = await _poll_sora_video(client, provider, task_id, base_url)
        url = _video_url_from_result(result)
        if not url:
            raise HTTPException(status_code=502, detail=f"Sora video generation returned no video URL: {result}")
        return {
            "videos": [url],
            "task_id": task_id,
            "provider_id": _text((provider or {}).get("id")),
            "provider_name": _text((provider or {}).get("name"), "Sora"),
            "submitted": {"url": submit_url, "data": data, "has_input_reference": bool(upload_file)},
            "raw": result,
        }
