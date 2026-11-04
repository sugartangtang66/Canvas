"""AIXORAS asynchronous video generation adapter for the TK Canvas runtime."""
from __future__ import annotations

import asyncio
import json
import os
import time
from typing import Any, Dict, List
from urllib.parse import quote, urlsplit

import httpx
from fastapi import HTTPException

import main as upstream


AIXORAS_HOST = "api.aixoras.com"
AIXORAS_MODEL = "grok-imagine-video-1.5"
AIXORAS_POLL_TIMEOUT = max(60, int(os.getenv("AIXORAS_VIDEO_TASK_TIMEOUT", "1800") or "1800"))
AIXORAS_POLL_INTERVAL = max(2, float(os.getenv("AIXORAS_VIDEO_TASK_POLL_INTERVAL", "3") or "3"))
_SUCCESS = {"completed", "complete", "succeeded", "success", "done"}
_FAILURE = {"failed", "failure", "error", "cancelled", "canceled", "expired"}
_RESOLUTIONS = {"480p", "720p", "1080p"}


def _text(value: Any) -> str:
    return str(value or "").strip()


def _payload_value(payload: Any, key: str, fallback: Any = None) -> Any:
    if isinstance(payload, dict):
        return payload.get(key, fallback)
    return getattr(payload, key, fallback)


def is_aixoras_video_request(payload: Any, provider: Dict[str, Any] | None = None) -> bool:
    provider = provider or {}
    model = _text(_payload_value(payload, "model")).lower()
    host = (urlsplit(_text(provider.get("base_url"))).hostname or "").lower()
    return (
        model == AIXORAS_MODEL
        and host == AIXORAS_HOST
        and str(provider.get("protocol") or "").strip().lower() == "openai"
    )


def _api_root(provider: Dict[str, Any]) -> str:
    base_url = _text(provider.get("base_url")).rstrip("/")
    if base_url.lower().endswith("/v1"):
        return base_url[:-3]
    return base_url


def _reference_urls(references: Any) -> List[str]:
    urls = []
    if references is None:
        return urls
    if isinstance(references, (str, dict)) or hasattr(references, "url"):
        references = [references]
    for reference in references:
        if isinstance(reference, dict):
            value = _text(reference.get("url") or reference.get("src") or reference.get("path"))
        elif isinstance(reference, str):
            value = _text(reference)
        else:
            value = _text(getattr(reference, "url", ""))
        if not value:
            continue
        if not value.lower().startswith(("http://", "https://")):
            raise HTTPException(
                status_code=400,
                detail="AIXORAS 图生视频需要可公网访问的参考图 URL；当前画布素材是本地地址，无法直接传给上游。",
            )
        if value not in urls:
            urls.append(value)
    return urls


def _metadata(payload: Any) -> Any:
    """Build the documented model-extension object without dropping canvas options."""
    raw = _payload_value(payload, "metadata")
    aspect_ratio = _text(_payload_value(payload, "aspect_ratio"))
    generate_audio = bool(_payload_value(payload, "generate_audio", False))
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except (TypeError, ValueError):
            if aspect_ratio or generate_audio:
                raise HTTPException(status_code=400, detail="AIXORAS metadata 必须是可解析的 JSON 字符串，才能合并画布参数")
            return raw
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise HTTPException(status_code=400, detail="AIXORAS metadata 必须是对象或 JSON 字符串")

    metadata = dict(raw)
    # 16:9 is the canvas default, not an explicit model extension. Avoid
    # sending default metadata to models whose upstream rejects unsupported
    # extension fields. Preserve non-default user choices when supplied.
    if aspect_ratio and aspect_ratio != "16:9":
        metadata.setdefault("aspect_ratio", aspect_ratio)
    if generate_audio:
        metadata.setdefault("generate_audio", True)
    return metadata


def _request_id(response: httpx.Response) -> str:
    for header in ("X-Oneapi-Request-Id", "X-Request-Id", "Request-Id", "Trace-Id"):
        value = _text(response.headers.get(header))
        if value:
            return value
    return ""


def _response_data(raw: Any) -> Dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    nested = raw.get("data")
    if isinstance(nested, dict) and any(key in nested for key in ("id", "task_id", "status", "metadata")):
        return nested
    return raw


def _video_url(raw: Any) -> str:
    data = _response_data(raw)
    metadata = data.get("metadata")
    if isinstance(metadata, str):
        try:
            metadata = json.loads(metadata)
        except (TypeError, ValueError):
            metadata = {}
    candidates = [data.get("video_url"), data.get("url"), data.get("output_url")]
    if isinstance(metadata, dict):
        candidates.extend((metadata.get("url"), metadata.get("video_url"), metadata.get("output_url")))
    for candidate in candidates:
        value = _text(candidate)
        if value.lower().startswith(("http://", "https://")):
            return value
    return ""


def _error_message(raw: Any) -> str:
    data = _response_data(raw)
    error = data.get("error")
    if isinstance(error, dict):
        return _text(error.get("message") or error.get("detail") or error.get("code"))
    return _text(error or data.get("fail_reason") or data.get("message") or "上游未提供失败详情")


def _task_id(raw: Any) -> str:
    data = _response_data(raw)
    return _text(data.get("task_id") or data.get("id"))


def _status(raw: Any) -> str:
    data = _response_data(raw)
    return _text(data.get("status") or data.get("task_status")).lower()


def _request_body(payload: Any) -> Dict[str, Any]:
    prompt = _text(_payload_value(payload, "prompt"))
    if not prompt:
        raise HTTPException(status_code=400, detail="Grok Imagine Video 提示词不能为空")
    duration_value = _payload_value(payload, "duration")
    if duration_value in (None, ""):
        duration_value = _payload_value(payload, "seconds", 5)
    try:
        duration = int(duration_value if duration_value not in (None, "") else 5)
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="视频时长必须是整数秒") from exc
    if not 1 <= duration <= 60:
        raise HTTPException(status_code=400, detail="视频时长需在 1 到 60 秒之间")

    body: Dict[str, Any] = {
        "model": AIXORAS_MODEL,
        "prompt": prompt,
        # AIXORAS documents `seconds` as the compatibility duration field
        # when `duration` is absent. Sending both makes xAI reject the request
        # with 422, so this adapter intentionally uses the documented fallback.
        "seconds": str(duration),
        "resolution": "720p",
    }
    resolution = _text(_payload_value(payload, "resolution")).lower()
    if resolution in {"", "auto", "default"}:
        resolution = _text(_payload_value(payload, "size")).lower()
    if resolution and resolution not in {"auto", "default"}:
        if resolution not in _RESOLUTIONS:
            raise HTTPException(status_code=400, detail="AIXORAS 视频分辨率仅支持 480p、720p、1080p")
        body["resolution"] = resolution

    images = _reference_urls(_payload_value(payload, "images", []))
    images.extend(_reference_urls(_payload_value(payload, "image")))
    images.extend(_reference_urls(_payload_value(payload, "input_reference")))
    images = list(dict.fromkeys(images))
    if images:
        body["images"] = images
    metadata = _metadata(payload)
    if metadata:
        body["metadata"] = metadata
    mode = _text(_payload_value(payload, "mode"))
    if mode:
        body["mode"] = mode
    return body


async def generate_aixoras_video(payload: Any, provider: Dict[str, Any]) -> Dict[str, Any]:
    """Submit once, poll the documented task endpoint, and return its video URL."""
    if provider.get("enabled") is False:
        raise HTTPException(status_code=400, detail="AIXORAS 视频 API 节点已禁用")
    body = _request_body(payload)
    root = _api_root(provider)
    if not root:
        raise HTTPException(status_code=400, detail="AIXORAS API 节点未配置 Base URL")
    submit_url = f"{root}/v1/video/generations"
    headers = upstream.api_headers(provider=provider, model=AIXORAS_MODEL)
    timeout = httpx.Timeout(connect=20.0, read=90.0, write=60.0, pool=20.0)

    async with httpx.AsyncClient(timeout=timeout) as client:
        try:
            response = await client.post(submit_url, headers=headers, json=body)
            response.raise_for_status()
            submitted = response.json()
        except httpx.HTTPStatusError as exc:
            detail = (exc.response.text or "")[:1000]
            request_id = _request_id(exc.response)
            request_note = f" (AIXORAS request id: {request_id})" if request_id else ""
            raise HTTPException(status_code=exc.response.status_code, detail=f"AIXORAS 视频任务提交失败：{detail}{request_note}") from exc
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=f"AIXORAS 视频接口网络错误：{exc}") from exc
        except ValueError as exc:
            raise HTTPException(status_code=502, detail="AIXORAS 视频提交接口返回了无效 JSON") from exc

        task_id = _task_id(submitted)
        status = _status(submitted)
        result = submitted
        url = _video_url(submitted)
        if status in _FAILURE:
            raise HTTPException(status_code=502, detail=f"AIXORAS 视频任务失败：{_error_message(submitted)}")
        if not url and not task_id:
            raise HTTPException(status_code=502, detail=f"AIXORAS 视频提交未返回 task_id：{str(submitted)[:500]}")

        if not url:
            query_url = f"{root}/v1/video/generations/{quote(task_id, safe='')}"
            deadline = time.monotonic() + AIXORAS_POLL_TIMEOUT
            delay = AIXORAS_POLL_INTERVAL
            while time.monotonic() < deadline:
                await asyncio.sleep(delay)
                try:
                    response = await client.get(query_url, headers=headers)
                    response.raise_for_status()
                    result = response.json()
                except httpx.HTTPStatusError as exc:
                    detail = (exc.response.text or "")[:1000]
                    request_id = _request_id(exc.response)
                    request_note = f" (AIXORAS request id: {request_id})" if request_id else ""
                    raise HTTPException(status_code=exc.response.status_code, detail=f"AIXORAS 视频任务查询失败：{detail}{request_note}") from exc
                except httpx.HTTPError as exc:
                    raise HTTPException(status_code=502, detail=f"AIXORAS 视频任务查询网络错误：{exc}") from exc
                except ValueError as exc:
                    raise HTTPException(status_code=502, detail="AIXORAS 视频查询接口返回了无效 JSON") from exc

                status = _status(result)
                url = _video_url(result)
                if status in _FAILURE:
                    raise HTTPException(status_code=502, detail=f"AIXORAS 视频任务失败：{_error_message(result)}")
                if status in _SUCCESS and url:
                    break
                if url:
                    break
                if status == "unknown":
                    raise HTTPException(status_code=502, detail=f"AIXORAS 未识别该视频任务：{task_id}")
                delay = min(delay * 1.5, 8.0)

            if not url:
                raise HTTPException(status_code=504, detail=f"AIXORAS 视频任务等待超时：{task_id}")

    return {
        "videos": [url],
        "task_id": task_id,
        "provider_id": str(provider.get("id") or "custom-api-11"),
        "provider_name": str(provider.get("name") or "AIXORAS Grok"),
        "submitted": {"url": submit_url, "body": body},
        "raw": result,
    }
