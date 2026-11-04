"""HuahuaAPI Grok Imagine Video task adapter."""
from __future__ import annotations

import asyncio
import os
import time
from typing import Any, Dict
from urllib.parse import quote, urlsplit

import httpx
from fastapi import HTTPException

import main as upstream


PROVIDER_ID = "custom-api-4"
PROVIDER_HOST = "api.huahuaapi.com"
DEFAULT_MODEL = "grok-imagine-video-1.5-lite"
VIDEO_GENERATIONS_PATH = "/v1/video/generations"
SUCCESS_STATUSES = {"done", "completed", "complete", "succeeded", "success", "finished"}
FAILURE_STATUSES = {"failed", "failure", "error", "errored", "cancelled", "canceled", "expired"}


def _value(source: Any, key: str, default: Any = None) -> Any:
    if isinstance(source, dict):
        return source.get(key, default)
    return getattr(source, key, default)


def _configured_video_models(provider: Dict[str, Any]) -> set[str]:
    values = provider.get("video_models") or []
    return {str(item or "").strip() for item in values if str(item or "").strip()}


def is_hh_grok_video_request(payload: Any, provider: Dict[str, Any] | None) -> bool:
    provider = provider if isinstance(provider, dict) else {}
    base_url = str(provider.get("base_url") or "").strip().rstrip("/")
    model = str(_value(payload, "model", "") or "").strip()
    return (
        str(provider.get("id") or "").strip().lower() == PROVIDER_ID
        and (urlsplit(base_url).hostname or "").lower() == PROVIDER_HOST
        and model.startswith("grok-imagine-video-1.5")
        and model in _configured_video_models(provider)
    )


def _response_payload(response: httpx.Response, action: str) -> Dict[str, Any]:
    if response.status_code >= 400:
        message = ""
        try:
            raw = response.json()
            error = raw.get("error") if isinstance(raw, dict) else None
            if isinstance(error, dict):
                message = str(error.get("message") or error.get("detail") or "")
            elif isinstance(raw, dict):
                message = str(raw.get("detail") or raw.get("message") or "")
        except (TypeError, ValueError):
            pass
        suffix = f": {message[:400]}" if message else ""
        status_code = response.status_code if response.status_code < 500 or response.status_code == 503 else 502
        raise HTTPException(status_code=status_code, detail=f"HHgrok {action} failed (HTTP {response.status_code}){suffix}")
    try:
        raw = response.json()
    except (TypeError, ValueError):
        raise HTTPException(status_code=502, detail=f"HHgrok {action} returned invalid JSON")
    if not isinstance(raw, dict):
        raise HTTPException(status_code=502, detail=f"HHgrok {action} returned an invalid response")
    return raw


def _task_data(raw: Dict[str, Any]) -> Dict[str, Any]:
    data = raw.get("data")
    return data if isinstance(data, dict) else raw


def _task_id(raw: Dict[str, Any]) -> str:
    for source in (raw, _task_data(raw)):
        for key in ("request_id", "task_id", "taskId", "id"):
            value = source.get(key)
            if value:
                return str(value).strip()
    return ""


def _status(raw: Dict[str, Any]) -> str:
    for source in (raw, _task_data(raw)):
        value = source.get("status") or source.get("state") or source.get("task_status")
        if value:
            return str(value).strip().lower()
    return ""


def _video_url(raw: Any) -> str:
    if isinstance(raw, list):
        for item in raw:
            found = _video_url(item)
            if found:
                return found
        return ""
    if not isinstance(raw, dict):
        return ""

    for key in ("video_url", "videoUrl", "output_url", "outputUrl"):
        value = raw.get(key)
        if isinstance(value, str) and value.strip().lower().startswith(("https://", "http://")):
            return value.strip()

    video = raw.get("video")
    if isinstance(video, str) and video.strip().lower().startswith(("https://", "http://")):
        return video.strip()
    if isinstance(video, dict):
        value = video.get("url") or video.get("video_url") or video.get("videoUrl")
        if isinstance(value, str) and value.strip().lower().startswith(("https://", "http://")):
            return value.strip()

    metadata = raw.get("metadata")
    if isinstance(metadata, dict):
        value = metadata.get("url") or metadata.get("video_url") or metadata.get("videoUrl")
        if isinstance(value, str) and value.strip().lower().startswith(("https://", "http://")):
            return value.strip()

    for key in ("videos", "result", "results", "data", "outputs", "metadata"):
        found = _video_url(raw.get(key))
        if found:
            return found
    return ""


def _build_payload(payload: Any) -> Dict[str, Any]:
    prompt = str(_value(payload, "prompt", "") or "").strip()
    if not prompt:
        raise HTTPException(status_code=400, detail="Grok 视频提示词不能为空")

    model = str(_value(payload, "model", DEFAULT_MODEL) or DEFAULT_MODEL).strip()
    body: Dict[str, Any] = {"model": model, "prompt": prompt}

    raw_duration = _value(payload, "duration", 5)
    try:
        duration = int(5 if raw_duration is None or raw_duration == "" else raw_duration)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="Grok 视频时长必须为 1 至 15 秒的整数")
    if duration < 1:
        raise HTTPException(status_code=400, detail="Grok Imagine Video 时长必须大于 0 秒")
    body["duration"] = duration

    aspect_ratio = str(_value(payload, "aspect_ratio", "") or "").strip()
    if aspect_ratio:
        body["aspect_ratio"] = aspect_ratio
    resolution = str(_value(payload, "resolution", "") or "").strip()
    if resolution:
        body["resolution"] = resolution.lower()

    images = list(_value(payload, "images", []) or [])
    if len(images) > 1:
        raise HTTPException(status_code=400, detail="Grok 视频接口每次只支持一张首帧图片")
    if images:
        image = images[0]
        image_url = str(
            _value(image, "url", "")
            or _value(image, "src", "")
            or _value(image, "path", "")
            or ""
        ).strip()
        if not image_url:
            raise HTTPException(status_code=400, detail="Grok 首帧图片地址为空")
        parsed = urlsplit(image_url)
        if parsed.scheme.lower() not in {"https", "http"} or not parsed.hostname:
            if not image_url.lower().startswith("data:image/"):
                try:
                    image_url = str(upstream.reference_to_data_url({"url": image_url}, max_size=1536) or "").strip()
                except Exception as exc:
                    raise HTTPException(status_code=400, detail="Grok first-frame image could not be read") from exc
                if not image_url.lower().startswith("data:image/"):
                    raise HTTPException(status_code=400, detail="Grok first-frame image must be a public HTTP(S) URL, a readable Canvas image, or an image data URL")
        body["reference_images"] = [image_url]
    return body


async def generate_hh_grok_video(payload: Any, provider: Dict[str, Any]) -> Dict[str, Any]:
    if not provider or provider.get("enabled") is False:
        raise HTTPException(status_code=400, detail="HHgrok API provider 已停用或不存在")
    base_url = str(provider.get("base_url") or "").strip().rstrip("/")
    if (urlsplit(base_url).hostname or "").lower() != PROVIDER_HOST:
        raise HTTPException(status_code=400, detail="HHgrok Base URL 必须指向 api.huahuaapi.com")

    body = _build_payload(payload)
    model = body["model"]
    headers = upstream.api_headers(provider=provider, model=model)
    api_root = base_url if base_url.lower().endswith("/v1") else f"{base_url}/v1"
    submit_url = f"{api_root}{VIDEO_GENERATIONS_PATH.removeprefix('/v1')}"
    try:
        timeout_seconds = max(60, int(os.getenv("HHGROK_VIDEO_TASK_TIMEOUT", "900") or "900"))
        poll_interval = max(2.0, float(os.getenv("HHGROK_VIDEO_TASK_POLL_INTERVAL", "5") or "5"))
    except ValueError:
        timeout_seconds, poll_interval = 900, 5.0

    timeout = httpx.Timeout(connect=20, read=180, write=60, pool=20)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
        response = await client.post(submit_url, headers=headers, json=body)
        raw = _response_payload(response, "task submission")
        task_id = _task_id(raw)
        if not _video_url(raw) and _status(raw) not in SUCCESS_STATUSES:
            if not task_id:
                raise HTTPException(status_code=502, detail="HHgrok task submission did not return request_id")
            deadline = time.monotonic() + timeout_seconds
            task_url = f"{api_root}/video/generations/{quote(task_id, safe='')}"
            while time.monotonic() < deadline:
                await asyncio.sleep(poll_interval)
                try:
                    poll_response = await client.get(task_url, headers=headers)
                except httpx.HTTPError as exc:
                    continue
                if poll_response.status_code in {408, 429} or poll_response.status_code >= 500:
                    continue
                raw = _response_payload(poll_response, "task query")
                status = _status(raw)
                if status in FAILURE_STATUSES:
                    detail_data = _task_data(raw)
                    error = detail_data.get("error") or detail_data.get("message") or detail_data.get("failure_reason") or "unknown upstream error"
                    if isinstance(error, dict):
                        error = error.get("message") or error.get("detail") or "unknown upstream error"
                    raise HTTPException(status_code=502, detail=f"HHgrok video task failed: {str(error)[:400]}")
                if status in SUCCESS_STATUSES or _video_url(raw):
                    break
            else:
                raise HTTPException(status_code=504, detail=f"HHgrok video task timed out (request_id: {task_id})")

        video_url = _video_url(raw)
        if not video_url:
            raise HTTPException(status_code=502, detail=f"HHgrok task completed without a video URL (request_id: {task_id})")
        try:
            saved_url = await upstream.save_remote_video_to_output(video_url, prefix="hh_grok_video_")
        except Exception:
            saved_url = video_url

    return {
        "videos": [saved_url],
        "task_id": task_id,
        "provider_id": PROVIDER_ID,
        "provider_name": str(provider.get("name") or "HHgrok"),
        "raw": raw,
    }
