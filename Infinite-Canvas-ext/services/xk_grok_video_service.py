"""XK-GROK adapter for the xAI-compatible asynchronous JSON video API."""
from __future__ import annotations

import asyncio
import os
import time
from typing import Any, Dict
from urllib.parse import quote, urljoin, urlsplit

import httpx
from fastapi import HTTPException

import main as upstream


PROVIDER_ID = "custom-api-7"
PROVIDER_HOST = "site.klinkw.com"
MODEL_ID = "grok-imagine-video-1.5"
SUCCESS_STATUSES = {"done", "completed", "complete", "succeeded", "success"}
FAILURE_STATUSES = {"failed", "failure", "error", "errored", "cancelled", "canceled"}


def _value(source: Any, key: str, default: Any = None) -> Any:
    if isinstance(source, dict):
        return source.get(key, default)
    return getattr(source, key, default)


def is_xk_grok_video_request(payload: Any, provider: Dict[str, Any] | None) -> bool:
    provider = provider if isinstance(provider, dict) else {}
    base_url = str(provider.get("base_url") or "").strip()
    model = str(_value(payload, "model", "") or "").strip()
    models = {str(item or "").strip() for item in provider.get("video_models") or []}
    return (
        str(provider.get("id") or "").strip().lower() == PROVIDER_ID
        and (urlsplit(base_url).hostname or "").lower() == PROVIDER_HOST
        and model == MODEL_ID
        and model in models
    )


def _build_payload(payload: Any) -> Dict[str, Any]:
    prompt = str(_value(payload, "prompt", "") or "").strip()
    if not prompt:
        raise HTTPException(status_code=400, detail="Grok 视频提示词不能为空")

    model = str(_value(payload, "model", MODEL_ID) or MODEL_ID).strip()
    body: Dict[str, Any] = {"model": model, "prompt": prompt}

    raw_duration = _value(payload, "duration", None)
    if raw_duration not in (None, ""):
        try:
            duration = int(raw_duration)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="Grok 视频时长必须为 1 至 15 秒的整数")
        if not 1 <= duration <= 15:
            raise HTTPException(status_code=400, detail="Grok Imagine Video 1.5 时长范围为 1 至 15 秒")
        body["duration"] = duration

    aspect_ratio = str(_value(payload, "aspect_ratio", "") or "").strip()
    if aspect_ratio:
        body["aspect_ratio"] = aspect_ratio
    resolution = str(_value(payload, "resolution", "") or "").strip().lower()
    if resolution:
        body["resolution"] = resolution

    images = list(_value(payload, "images", []) or [])
    if len(images) > 8:
        raise HTTPException(status_code=400, detail="Grok Imagine Video 最多支持 8 张参考图")
    if images:
        image_urls = []
        for image in images:
            url = str(
                _value(image, "url", "")
                or _value(image, "src", "")
                or _value(image, "path", "")
                or ""
            ).strip()
            if not url:
                raise HTTPException(status_code=400, detail="Grok 参考图片地址为空")
            parsed = urlsplit(url)
            if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
                if url.lower().startswith("data:image/"):
                    pass
                else:
                    try:
                        url = str(upstream.reference_to_data_url({"url": url}, max_size=1536) or "").strip()
                    except Exception:
                        url = ""
                    if not url.lower().startswith("data:image/"):
                        raise HTTPException(status_code=400, detail="Grok 参考图片无法读取；请使用画布本地图片、可访问的 HTTP(S) 地址或图片 data URL")
            if not url.lower().startswith("data:image/"):
                parsed = urlsplit(url)
                if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
                    raise HTTPException(status_code=400, detail="Grok 参考图片需使用可访问的 HTTP(S) 地址或图片 data URL")
            image_urls.append(url)
        if len(image_urls) == 1:
            body["image"] = {"url": image_urls[0]}
        else:
            body["reference_images"] = image_urls

    return body


def _payload(response: httpx.Response, action: str) -> Dict[str, Any]:
    if response.status_code >= 400:
        message = ""
        try:
            raw = response.json()
            error = raw.get("error") if isinstance(raw, dict) else None
            if isinstance(error, dict):
                message = str(error.get("message") or error.get("detail") or "")
            elif isinstance(raw, dict):
                message = str(raw.get("message") or raw.get("detail") or "")
        except (TypeError, ValueError):
            message = (response.text or "")[:300]
        status = response.status_code if response.status_code < 500 or response.status_code == 503 else 502
        suffix = f": {message[:500]}" if message else ""
        raise HTTPException(status_code=status, detail=f"XK-GROK {action} failed (HTTP {response.status_code}){suffix}")
    try:
        raw = response.json()
    except (TypeError, ValueError):
        raise HTTPException(status_code=502, detail=f"XK-GROK {action} returned invalid JSON")
    if not isinstance(raw, dict):
        raise HTTPException(status_code=502, detail=f"XK-GROK {action} returned an invalid response")
    return raw


def _request_id(raw: Dict[str, Any]) -> str:
    for key in ("request_id", "id", "task_id"):
        value = raw.get(key)
        if value:
            return str(value).strip()
    data = raw.get("data")
    if isinstance(data, dict):
        return _request_id(data)
    return ""


def _status(raw: Dict[str, Any]) -> str:
    value = raw.get("status") or raw.get("state")
    if value:
        return str(value).strip().lower()
    data = raw.get("data")
    return _status(data) if isinstance(data, dict) else ""


def _video_url(raw: Dict[str, Any]) -> str:
    video = raw.get("video")
    if isinstance(video, dict):
        url = video.get("url")
        if isinstance(url, str) and url.strip():
            return url.strip()
    for key in ("video_url", "videoUrl", "url"):
        url = raw.get(key)
        if isinstance(url, str) and url.strip().lower().startswith(("http://", "https://")):
            return url.strip()
    data = raw.get("data")
    return _video_url(data) if isinstance(data, dict) else ""


async def generate_xk_grok_video(payload: Any, provider: Dict[str, Any]) -> Dict[str, Any]:
    if not provider or provider.get("enabled") is False:
        raise HTTPException(status_code=400, detail="XK-GROK API provider 已停用或不存在")
    base_url = str(provider.get("base_url") or "").strip().rstrip("/")
    if (urlsplit(base_url).hostname or "").lower() != PROVIDER_HOST:
        raise HTTPException(status_code=400, detail="XK-GROK Base URL 必须指向 site.klinkw.com")

    body = _build_payload(payload)
    headers = upstream.api_headers(provider=provider, model=body["model"])
    headers["Content-Type"] = "application/json"
    api_root = base_url if base_url.lower().endswith("/v1") else f"{base_url}/v1"
    try:
        timeout_seconds = max(60, int(os.getenv("XK_GROK_VIDEO_TASK_TIMEOUT", "900") or "900"))
        poll_interval = max(2.0, float(os.getenv("XK_GROK_VIDEO_TASK_POLL_INTERVAL", "5") or "5"))
    except ValueError:
        timeout_seconds, poll_interval = 900, 5.0

    timeout = httpx.Timeout(connect=20, read=180, write=60, pool=20)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
        response = await client.post(f"{api_root}/videos/generations", headers=headers, json=body)
        raw = _payload(response, "task submission")
        request_id = _request_id(raw)
        if not request_id:
            raise HTTPException(status_code=502, detail="XK-GROK task submission did not return request_id")

        deadline = time.monotonic() + timeout_seconds
        query_url = f"{api_root}/videos/{quote(request_id, safe='')}"
        while not _video_url(raw) and _status(raw) not in SUCCESS_STATUSES:
            if _status(raw) in FAILURE_STATUSES:
                error = raw.get("error") or raw.get("message") or "unknown upstream error"
                if isinstance(error, dict):
                    error = error.get("message") or error.get("detail") or error.get("code") or "unknown upstream error"
                raise HTTPException(status_code=502, detail=f"XK-GROK video task failed: {str(error)[:400]}")
            if time.monotonic() >= deadline:
                raise HTTPException(status_code=504, detail=f"XK-GROK video task timed out (request_id: {request_id})")
            await asyncio.sleep(poll_interval)
            try:
                poll_response = await client.get(query_url, headers=headers)
            except httpx.HTTPError:
                continue
            if poll_response.status_code in {408, 429} or poll_response.status_code >= 500:
                continue
            raw = _payload(poll_response, "task query")

        video_url = _video_url(raw)
        if not video_url:
            raise HTTPException(status_code=502, detail=f"XK-GROK task completed without video.url (request_id: {request_id})")
        if video_url.startswith(("https://", "http://")):
            try:
                saved_url = await upstream.save_remote_video_to_output(video_url, prefix="xk_grok_video_")
            except Exception:
                saved_url = video_url
        else:
            parsed_video_url = urlsplit(video_url)
            if parsed_video_url.scheme or parsed_video_url.netloc or not parsed_video_url.path.startswith("/v1/videos/"):
                raise HTTPException(status_code=502, detail="XK-GROK returned an unsupported relative video URL")
            content_response = await client.get(urljoin(base_url + "/", video_url), headers=headers)
            if content_response.status_code >= 400:
                raise HTTPException(status_code=502, detail=f"XK-GROK video download failed (HTTP {content_response.status_code})")
            if not content_response.content:
                raise HTTPException(status_code=502, detail="XK-GROK video download returned an empty file")
            saved_url = await upstream.save_video_bytes_to_output(
                content_response.content,
                prefix="xk_grok_video_",
                ext=".mp4",
            )

    return {
        "videos": [saved_url],
        "task_id": request_id,
        "provider_id": PROVIDER_ID,
        "provider_name": str(provider.get("name") or "XK-GROK"),
        "raw": raw,
    }
