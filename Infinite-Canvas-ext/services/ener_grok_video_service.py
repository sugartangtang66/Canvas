"""Ener-Grok adapter for New API's OpenAI-compatible video endpoint."""
from __future__ import annotations

import asyncio
import os
import time
from typing import Any, Dict, List
from urllib.parse import quote, urljoin, urlsplit

import httpx
from fastapi import HTTPException

import main as upstream


PROVIDER_ID = "custom-api-5"
PROVIDER_HOST = "api.enersoul.cc"
MODEL_ID = "grok-imagine-video-1.5"
# EnerSoul dispatches xAI task-plugin requests through its native xAI routes.
# The generic OpenAI /v1/videos route cannot invoke the xAI task plugin.
SUBMIT_PATH = "/xai/v1/videos/generations"
QUERY_PATH = "/xai/v1/videos/{task_id}"
SUCCESS_STATUSES = {"done", "completed", "complete", "succeeded", "success", "finished", "successful"}
FAILURE_STATUSES = {"failed", "failure", "error", "errored", "cancelled", "canceled", "expired", "rejected"}
ASPECT_RATIOS = {"1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"}
RESOLUTIONS = {"480p", "720p", "1080p"}


def _value(source: Any, key: str, default: Any = None) -> Any:
    if isinstance(source, dict):
        return source.get(key, default)
    return getattr(source, key, default)


def _text(value: Any) -> str:
    return str(value or "").strip()


def is_ener_grok_video_request(payload: Any, provider: Dict[str, Any] | None) -> bool:
    provider = provider if isinstance(provider, dict) else {}
    base_url = _text(provider.get("base_url"))
    model = _text(_value(payload, "model")).lower()
    models = {str(item or "").strip().lower() for item in provider.get("video_models") or []}
    return (
        _text(provider.get("id")).lower() == PROVIDER_ID
        and (urlsplit(base_url).hostname or "").lower() == PROVIDER_HOST
        and _text(provider.get("protocol")).lower() == "openai"
        and model == MODEL_ID
        and model in models
    )


def _api_root(provider: Dict[str, Any]) -> str:
    base_url = _text(provider.get("base_url")).rstrip("/")
    if base_url.lower().endswith("/v1"):
        return base_url[:-3]
    return base_url


def _image_url(image: Any) -> str:
    return _text(
        _value(image, "url")
        or _value(image, "src")
        or _value(image, "path")
    )


def _build_payload(payload: Any) -> Dict[str, Any]:
    prompt = _text(_value(payload, "prompt"))
    if not prompt:
        raise HTTPException(status_code=400, detail="Ener-Grok 视频提示词不能为空")

    model = _text(_value(payload, "model")) or MODEL_ID
    try:
        duration = int(_value(payload, "duration", 5) or 5)
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Ener-Grok 视频时长必须是 1 至 15 秒整数") from exc
    if not 1 <= duration <= 15:
        raise HTTPException(status_code=400, detail="Ener-Grok 视频时长范围为 1 至 15 秒")

    aspect_ratio = _text(_value(payload, "aspect_ratio")) or "16:9"
    if aspect_ratio not in ASPECT_RATIOS:
        raise HTTPException(status_code=400, detail="Ener-Grok 不支持该视频宽高比")
    resolution = _text(_value(payload, "resolution")).lower() or "480p"
    if resolution not in RESOLUTIONS:
        raise HTTPException(status_code=400, detail="Ener-Grok 分辨率仅支持 480p、720p、1080p")

    body: Dict[str, Any] = {
        "model": model,
        "prompt": prompt,
        "duration": duration,
        "aspect_ratio": aspect_ratio,
        "resolution": resolution,
    }
    images = list(_value(payload, "images", []) or [])
    if len(images) > 7:
        raise HTTPException(status_code=400, detail="Ener-Grok 最多支持 7 张参考图")
    image_urls: List[str] = []
    for image in images:
        url = _image_url(image)
        if not url:
            raise HTTPException(status_code=400, detail="Ener-Grok 参考图片地址为空")
        parsed = urlsplit(url)
        if (parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname) and not url.lower().startswith("data:image/"):
            try:
                url = _text(upstream.reference_to_data_url({"url": url}, max_size=1536))
            except Exception as exc:
                raise HTTPException(status_code=400, detail="Ener-Grok 无法读取画布参考图片") from exc
            if not url.lower().startswith("data:image/"):
                raise HTTPException(status_code=400, detail="Ener-Grok 参考图片转换失败")
        image_urls.append(url)
    if len(image_urls) == 1:
        body["image"] = {"url": image_urls[0]}
    elif image_urls:
        body["reference_images"] = [{"url": url} for url in image_urls]
    return body


def _nested_objects(raw: Any):
    if not isinstance(raw, dict):
        return
    yield raw
    for key in ("data", "result", "task", "video", "output", "content"):
        value = raw.get(key)
        if isinstance(value, dict):
            yield from _nested_objects(value)
        elif isinstance(value, list):
            for item in value:
                if isinstance(item, dict):
                    yield from _nested_objects(item)


def _task_id(raw: Any) -> str:
    for obj in _nested_objects(raw):
        for key in ("request_id", "task_id", "taskId", "id"):
            value = obj.get(key)
            if value:
                return _text(value)
    return ""


def _status(raw: Any) -> str:
    for obj in _nested_objects(raw):
        value = obj.get("status") or obj.get("state") or obj.get("task_status")
        if value:
            return _text(value).lower()
    return ""


def _video_url(raw: Any) -> str:
    url_keys = ("video_url", "videoUrl", "output_url", "outputUrl", "download_url", "downloadUrl")
    for obj in _nested_objects(raw):
        video = obj.get("video")
        if isinstance(video, dict):
            value = _text(video.get("url") or video.get("video_url") or video.get("videoUrl"))
            if value:
                return value
        elif isinstance(video, str) and video.strip():
            return video.strip()
        for key in url_keys:
            value = _text(obj.get(key))
            if value:
                return value
        for key in ("videos", "outputs", "results"):
            values = obj.get(key)
            if isinstance(values, list):
                for item in values:
                    if isinstance(item, str) and item.strip():
                        return item.strip()
                    if isinstance(item, dict):
                        value = _text(item.get("url") or item.get("video_url"))
                        if value:
                            return value
    return ""


def _error_text(raw: Any) -> str:
    for obj in _nested_objects(raw):
        error = obj.get("error")
        if isinstance(error, dict):
            message = _text(error.get("message") or error.get("detail") or error.get("code"))
            if message:
                return message
        elif error:
            return _text(error)
        for key in ("fail_reason", "message", "detail"):
            value = _text(obj.get(key))
            if value:
                return value
    return ""


def _json_response(response: httpx.Response, action: str) -> Dict[str, Any]:
    if response.status_code >= 400:
        try:
            raw = response.json()
        except (TypeError, ValueError):
            raw = {}
        detail = _error_text(raw) or (response.text or "")[:300]
        status_code = response.status_code if response.status_code < 500 or response.status_code == 503 else 502
        raise HTTPException(status_code=status_code, detail=f"Ener-Grok {action} 失败（HTTP {response.status_code}）：{detail[:500]}")
    try:
        raw = response.json()
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=502, detail=f"Ener-Grok {action} 返回了非 JSON 响应") from exc
    if not isinstance(raw, dict):
        raise HTTPException(status_code=502, detail=f"Ener-Grok {action} 响应格式无效")
    return raw


async def _download_video(client: httpx.AsyncClient, video_url: str, base_url: str, headers: Dict[str, str]) -> str:
    if video_url.startswith(("http://", "https://")):
        try:
            return await upstream.save_remote_video_to_output(video_url, prefix="ener_grok_video_")
        except Exception:
            return video_url
    parsed = urlsplit(video_url)
    if parsed.scheme or parsed.netloc or not parsed.path.startswith(("/v1/videos/", "/v1/video/")):
        raise HTTPException(status_code=502, detail="Ener-Grok 返回了不支持的视频地址")
    # Do not retry under /xai: that prefix falls through to the admin SPA on
    # the current New API host and can return HTTP 200 HTML instead of a video.
    response = await client.get(urljoin(base_url.rstrip("/") + "/", video_url.lstrip("/")), headers=headers)
    content_type = str(response.headers.get("content-type") or "").lower()
    is_xk_upstream_content = (
        parsed.path.startswith("/v1/videos/video_") and parsed.path.endswith("/content")
    )
    artifact_unavailable = (
        response.status_code == 410
        or "artifact_gone" in (response.text or "").lower()
        or (response.status_code == 404 and is_xk_upstream_content)
    )
    if artifact_unavailable:
        try:
            xk_provider = upstream.get_api_provider("custom-api-7") or {}
            xk_base = _text(xk_provider.get("base_url")).rstrip("/")
            if (urlsplit(xk_base).hostname or "").lower() == "site.klinkw.com":
                xk_headers = upstream.api_headers(provider=xk_provider, model=MODEL_ID)
                xk_response = await client.get(
                    urljoin(xk_base + "/", video_url.lstrip("/")),
                    headers=xk_headers,
                )
                xk_type = str(xk_response.headers.get("content-type") or "").lower()
                if xk_response.status_code < 400 and xk_response.content and "text/html" not in xk_type and "application/json" not in xk_type:
                    return await upstream.save_video_bytes_to_output(
                        xk_response.content, prefix="ener_grok_video_", ext=".mp4"
                    )
        except Exception:
            pass
    if response.status_code >= 400 or not response.content or "text/html" in content_type or "application/json" in content_type:
        status = response.status_code if response is not None else 0
        raise HTTPException(status_code=502, detail=f"Ener-Grok 视频下载失败（HTTP {status}）")
    return await upstream.save_video_bytes_to_output(response.content, prefix="ener_grok_video_", ext=".mp4")


async def generate_ener_grok_video(payload: Any, provider: Dict[str, Any]) -> Dict[str, Any]:
    if not provider or provider.get("enabled") is False:
        raise HTTPException(status_code=400, detail="Ener-Grok API provider 已停用或不存在")
    body = _build_payload(payload)
    root = _api_root(provider)
    if not root:
        raise HTTPException(status_code=400, detail="Ener-Grok 未配置 Base URL")
    base_url = root.rstrip("/")
    headers = upstream.api_headers(provider=provider, model=body["model"])
    headers["Content-Type"] = "application/json"
    submit_url = f"{base_url}{SUBMIT_PATH}"
    timeout = httpx.Timeout(connect=20, read=180, write=60, pool=20)
    try:
        timeout_seconds = max(60, int(os.getenv("ENERGROK_VIDEO_TASK_TIMEOUT", "900") or "900"))
        poll_interval = max(2.0, float(os.getenv("ENERGROK_VIDEO_TASK_POLL_INTERVAL", "5") or "5"))
    except ValueError:
        timeout_seconds, poll_interval = 900, 5.0

    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
        raw = _json_response(await client.post(submit_url, headers=headers, json=body), "任务提交")
        task_id = _task_id(raw)
        if not task_id:
            error = _error_text(raw)
            if error:
                raise HTTPException(status_code=502, detail=f"Ener-Grok 未创建视频任务：{error[:400]}")
            raise HTTPException(status_code=502, detail="Ener-Grok 提交响应未返回任务 ID；请检查 New API 的 OpenAI 视频渠道和模型权限")

        deadline = time.monotonic() + timeout_seconds
        query_url = f"{base_url}{QUERY_PATH.format(task_id=quote(task_id, safe=''))}"
        result = raw
        video_url = _video_url(result)
        while not video_url:
            status = _status(result)
            if status in FAILURE_STATUSES:
                reason = _error_text(result) or "上游视频任务失败"
                raise HTTPException(status_code=502, detail=f"Ener-Grok 视频任务失败：{reason[:400]}")
            if status in SUCCESS_STATUSES:
                if not video_url:
                    raise HTTPException(
                        status_code=502,
                        detail="The Ener-Grok xAI plugin completed without returning video.url",
                    )
                break
            if time.monotonic() >= deadline:
                raise HTTPException(status_code=504, detail=f"Ener-Grok 视频任务等待超时（request_id: {task_id}）")
            await asyncio.sleep(poll_interval)
            try:
                response = await client.get(query_url, headers=headers)
            except httpx.HTTPError:
                continue
            if response.status_code in {408, 429} or response.status_code >= 500:
                continue
            result = _json_response(response, "任务查询")
            video_url = _video_url(result)

        saved_url = await _download_video(client, video_url, base_url, headers)
    return {
        "videos": [saved_url],
        "task_id": task_id,
        "provider_id": PROVIDER_ID,
        "provider_name": _text(provider.get("name")) or "Ener-Grok",
        "raw": result,
    }
