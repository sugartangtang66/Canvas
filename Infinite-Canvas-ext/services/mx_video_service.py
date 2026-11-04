import asyncio
import os
import time
from typing import Any, Dict, Iterable, List

import httpx
from fastapi import HTTPException

import main as upstream
from services.mx_api_config_service import get_mx_provider, resolve_mxapi_reference_images


MX_GROK_VIDEO_MODELS = (
    "grok-imagine-video-1.5-fast",
    "grok-imagine-video-1.5",
)
MX_GROK_VIDEO_SUBMIT_PATH = "/api/v2/video/grok"
MX_GROK_VIDEO_TASK_PATH = "/api/v1/video/task"
MX_GROK_VIDEO_TIMEOUT = max(60, int(os.getenv("MXAPI_VIDEO_TASK_TIMEOUT", "900") or "900"))
MX_GROK_VIDEO_POLL_INTERVAL = max(2, int(os.getenv("MXAPI_VIDEO_TASK_POLL_INTERVAL", "5") or "5"))
_VALID_RATIOS = {"2:3", "3:2", "1:1", "9:16", "16:9"}
_VALID_RESOLUTIONS = {"480p", "720p", "1080p"}


def _text(value: Any, fallback: str = "") -> str:
    text = str(value if value is not None else fallback).strip()
    return text or fallback


def _payload_value(payload: Any, key: str, fallback: Any = None) -> Any:
    if isinstance(payload, dict):
        return payload.get(key, fallback)
    return getattr(payload, key, fallback)


def _reference_url(reference: Any) -> str:
    if isinstance(reference, dict):
        return _text(reference.get("url") or reference.get("path") or reference.get("src"))
    return _text(getattr(reference, "url", ""))


def is_mx_grok_video_request(payload: Any = None, provider: Dict[str, Any] | None = None, provider_id: str = "") -> bool:
    provider_id = _text(provider_id or (provider or {}).get("id")).lower()
    model = _text(_payload_value(payload, "model")).lower()
    protocol = _text((provider or {}).get("protocol")).lower()
    return (provider_id in {"mxapi", "mx-api"} or protocol == "mxapi") and model in MX_GROK_VIDEO_MODELS


def _duration(payload: Any, model: str) -> int:
    try:
        duration = int(_payload_value(payload, "duration", 6))
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="MX Grok 视频时长必须是整数秒")
    minimum, maximum = (6, 30) if model.endswith("-fast") else (5, 15)
    if not minimum <= duration <= maximum:
        raise HTTPException(status_code=400, detail=f"{model} 仅支持 {minimum}-{maximum} 秒视频")
    return duration


def _aspect_ratio(payload: Any) -> str:
    ratio = _text(_payload_value(payload, "aspect_ratio"), "16:9")
    if ratio not in _VALID_RATIOS:
        raise HTTPException(status_code=400, detail="MX Grok 视频仅支持 2:3、3:2、1:1、9:16、16:9 宽高比")
    return ratio


def _resolution(payload: Any, model: str) -> str:
    resolution = _text(_payload_value(payload, "resolution"), "720p").lower()
    if resolution not in _VALID_RESOLUTIONS:
        raise HTTPException(status_code=400, detail="MX Grok 视频仅支持 480p、720p、1080p 分辨率")
    if model.endswith("-fast") and resolution == "1080p":
        raise HTTPException(status_code=400, detail="grok-imagine-video-1.5-fast 不支持 1080p")
    return resolution


def _auth_headers(provider: Dict[str, Any]) -> Dict[str, str]:
    api_key = _text(provider.get("api_key")) or _text(upstream.provider_env_key_value("mxapi"))
    if not api_key:
        raise HTTPException(status_code=400, detail="GPT/Nano-MX 未配置 API Key")
    headers = {"Authorization": f"Bearer {api_key}", "Accept": "application/json"}
    channel = _text(provider.get("video_channel") or os.getenv("MXAPI_VIDEO_CHANNEL", ""))
    if channel:
        headers["X-Channel"] = channel
    return headers


def _task_error(data: Dict[str, Any]) -> str:
    error = data.get("error")
    if isinstance(error, dict):
        return _text(error.get("message") or error.get("detail"))
    return _text(data.get("fail_reason") or error or data.get("message"))


async def _resolve_references(references: Iterable[Any], model: str) -> List[str]:
    refs = [item for item in (references or []) if _reference_url(item)]
    limit = 7 if model.endswith("-fast") else 1
    if len(refs) > limit:
        raise HTTPException(status_code=400, detail=f"{model} 最多支持 {limit} 张垫图")
    if not model.endswith("-fast") and len(refs) != 1:
        raise HTTPException(status_code=400, detail="grok-imagine-video-1.5 必须且只能传 1 张垫图")
    if not refs:
        return []
    model_config = {
        "id": "mx-grok-video",
        "request": {"reference_transport": "public-or-upload", "reference_limit": limit},
    }
    return await resolve_mxapi_reference_images(model_config, refs)


async def generate_mx_grok_video(payload: Any, provider: Dict[str, Any] | None = None) -> Dict[str, Any]:
    provider_cfg = provider or get_mx_provider()
    if provider_cfg.get("enabled") is False:
        raise HTTPException(status_code=400, detail="GPT/Nano-MX 已禁用")
    prompt = _text(_payload_value(payload, "prompt"))
    if not prompt:
        raise HTTPException(status_code=400, detail="MX Grok 视频提示词不能为空")
    model = _text(_payload_value(payload, "model")).lower()
    if model not in MX_GROK_VIDEO_MODELS:
        raise HTTPException(status_code=400, detail=f"GPT/Nano-MX 不支持视频模型：{model}")

    duration = _duration(payload, model)
    resolution = _resolution(payload, model)
    references = await _resolve_references(_payload_value(payload, "images", []), model)
    base_url = _text(provider_cfg.get("base_url"), "https://open.mxapi.org").rstrip("/")
    submit_url = f"{base_url}{MX_GROK_VIDEO_SUBMIT_PATH}"
    task_url = f"{base_url}{MX_GROK_VIDEO_TASK_PATH}"
    body: Dict[str, Any] = {
        "prompt": prompt,
        "model": model,
        "aspect_ratio": _aspect_ratio(payload),
        "video_length": str(duration),
        "resolution_name": resolution,
    }
    if references:
        body["refer_images"] = references

    timeout = httpx.Timeout(connect=20.0, read=90.0, write=90.0, pool=20.0)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
        response = await client.post(submit_url, headers=_auth_headers(provider_cfg), json=body)
        response.raise_for_status()
        submit_raw = response.json()
        submit_data = submit_raw.get("data") if isinstance(submit_raw, dict) else None
        task_id = _text((submit_data or {}).get("task_id"))
        if not task_id:
            raise HTTPException(status_code=502, detail=f"MX Grok 视频提交未返回 task_id：{str(submit_raw)[:300]}")

        deadline = time.monotonic() + MX_GROK_VIDEO_TIMEOUT
        last_raw: Dict[str, Any] = submit_raw if isinstance(submit_raw, dict) else {}
        while time.monotonic() < deadline:
            await asyncio.sleep(MX_GROK_VIDEO_POLL_INTERVAL)
            status_response = await client.get(task_url, headers=_auth_headers(provider_cfg), params={"task_id": task_id})
            status_response.raise_for_status()
            raw = status_response.json()
            last_raw = raw if isinstance(raw, dict) else {"raw": raw}
            data = last_raw.get("data") if isinstance(last_raw.get("data"), dict) else {}
            status = _text(data.get("status")).lower()
            video_url = _text(data.get("video_url"))
            if status == "completed" and video_url:
                return {
                    "videos": [video_url],
                    "task_id": task_id,
                    "provider_id": "mxapi",
                    "provider_name": _text(provider_cfg.get("name"), "GPT/Nano-MX"),
                    "submitted": {"url": submit_url, "body": body},
                    "raw": last_raw,
                }
            if status == "failed":
                refund = "，积分已退回" if data.get("points_refunded") else ""
                raise HTTPException(status_code=502, detail=f"MX Grok 视频任务失败：{_task_error(data)}{refund}")
        raise HTTPException(status_code=504, detail=f"MX Grok 视频任务超时：{last_raw or task_id}")
