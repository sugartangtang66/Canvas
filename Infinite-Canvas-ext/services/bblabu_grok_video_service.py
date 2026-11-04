"""Bblabu gv5 Grok Imagine video API adapter."""
from __future__ import annotations

import asyncio
import os
import time
from typing import Any, Dict, List
from urllib.parse import quote, urlsplit

import httpx
from fastapi import HTTPException

import main as upstream


PROVIDER_ID = "custom-api"
MODEL_ID = "gv5-grok-imagine-1.5"
VIDEO_PATH = "/videos"
POLL_TIMEOUT = max(60, int(os.getenv("BBLABU_VIDEO_TASK_TIMEOUT", "7200") or "7200"))
POLL_INTERVAL = max(5, float(os.getenv("BBLABU_VIDEO_TASK_POLL_INTERVAL", "8") or "8"))
SUCCESS_STATUSES = {"completed", "complete", "succeeded", "success", "done"}
FAILURE_STATUSES = {"failed", "failure", "error", "cancelled", "canceled", "expired"}
ALLOWED_RATIOS = {"16:9", "9:16", "1:1"}


def _value(source: Any, key: str, default: Any = None) -> Any:
    if isinstance(source, dict):
        return source.get(key, default)
    return getattr(source, key, default)


def is_bblabu_grok_video_request(payload: Any, provider: Dict[str, Any] | None) -> bool:
    provider = provider if isinstance(provider, dict) else {}
    base_url = str(provider.get("base_url") or "").strip().rstrip("/")
    host = (urlsplit(base_url).hostname or "").lower()
    model = str(_value(payload, "model", "") or "").strip()
    return (
        str(provider.get("id") or "").strip().lower() == PROVIDER_ID
        and host == "api.bblabu.ai"
        and base_url.lower().endswith("/v1")
        and model == MODEL_ID
    )


def _image_reference_parts(payload: Any) -> tuple[str, List[Any]]:
    references = list(_value(payload, "images", []) or [])
    if len(references) > 5:
        raise HTTPException(status_code=400, detail=f"{MODEL_ID} 最多支持 5 张参考图")
    first_frames = [
        item for item in references
        if str(_value(item, "role", "") or "").strip().lower() in {"first", "first_frame", "first-frame"}
    ]
    if first_frames:
        if len(first_frames) != 1 or len(references) != 1:
            raise HTTPException(status_code=400, detail="首帧模式只能传 1 张图片，不能与普通参考图同时使用")
        return "first", first_frames
    return "references", references


async def build_video_payload(payload: Any) -> Dict[str, Any]:
    prompt = str(_value(payload, "prompt", "") or "").strip()
    if not prompt:
        raise HTTPException(status_code=400, detail="视频提示词不能为空")

    try:
        duration = int(_value(payload, "duration", 5) or 5)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail=f"{MODEL_ID} 视频时长必须是 5–15 秒的整数")
    if duration < 5 or duration > 15:
        raise HTTPException(status_code=400, detail=f"{MODEL_ID} 仅支持 5–15 秒")

    resolution = str(_value(payload, "resolution", "") or "720P").strip().upper()
    if resolution != "720P":
        raise HTTPException(status_code=400, detail=f"{MODEL_ID} 当前仅支持 720P")

    aspect_ratio = str(_value(payload, "aspect_ratio", "") or "16:9").strip()
    if aspect_ratio not in ALLOWED_RATIOS:
        raise HTTPException(status_code=400, detail="画面比例仅支持 16:9、9:16 或 1:1")

    payload_data: Dict[str, Any] = {
        "model": MODEL_ID,
        "prompt": prompt,
        "duration": duration,
        "resolution": resolution,
        "aspect_ratio": aspect_ratio,
        "n": 1,
    }

    mode, references = _image_reference_parts(payload)
    public_urls: List[str] = []
    for reference in references:
        raw_url = str(
            _value(reference, "url", "")
            or _value(reference, "src", "")
            or _value(reference, "path", "")
            or ""
        ).strip()
        if not raw_url:
            raise HTTPException(status_code=400, detail="参考图片地址为空")
        parsed = urlsplit(raw_url)
        if parsed.scheme.lower() != "https" or not parsed.hostname:
            raise HTTPException(
                status_code=400,
                detail="Bblabu 参考图必须是上游可直接访问的 HTTPS 文件地址",
            )
        public_urls.append(raw_url)

    if mode == "first" and public_urls:
        payload_data["first_image_url"] = public_urls[0]
    elif public_urls:
        payload_data["reference_image_urls"] = public_urls
    return payload_data


def _task_id(raw: Any) -> str:
    if not isinstance(raw, dict):
        return ""
    for key in ("id", "task_id", "taskId"):
        value = raw.get(key)
        if value:
            return str(value).strip()
    data = raw.get("data")
    if isinstance(data, dict):
        return _task_id(data)
    return ""


def _video_url(raw: Any) -> str:
    if isinstance(raw, str):
        return raw.strip() if raw.strip().lower().startswith(("https://", "http://")) else ""
    if isinstance(raw, list):
        for item in raw:
            value = _video_url(item)
            if value:
                return value
        return ""
    if not isinstance(raw, dict):
        return ""
    for key in ("video_url", "videoUrl", "url", "output_url", "outputUrl"):
        value = raw.get(key)
        if isinstance(value, str) and value.strip().lower().startswith(("https://", "http://")):
            return value.strip()
    for key in ("data", "result", "results", "outputs", "content"):
        value = raw.get(key)
        found = _video_url(value)
        if found:
            return found
    return ""


def _status(raw: Any) -> str:
    if not isinstance(raw, dict):
        return ""
    value = raw.get("status") or raw.get("state")
    if value:
        return str(value).strip().lower()
    data = raw.get("data")
    return _status(data) if isinstance(data, dict) else ""


def _failure_detail(raw: Any) -> str:
    if not isinstance(raw, dict):
        return "上游视频任务失败"
    for key in ("error", "message", "fail_reason", "detail"):
        value = raw.get(key)
        if isinstance(value, dict):
            value = value.get("message") or value.get("detail") or ""
        if value:
            return str(value)[:500]
    data = raw.get("data")
    return _failure_detail(data) if isinstance(data, dict) else "上游视频任务失败"


async def _request_json(response: httpx.Response, action: str) -> Dict[str, Any]:
    if response.status_code >= 400:
        # Avoid echoing arbitrary provider bodies into user-visible errors.
        raise HTTPException(status_code=502, detail=f"Bblabu {action} 请求失败（HTTP {response.status_code}）")
    try:
        raw = response.json()
    except (ValueError, TypeError):
        raise HTTPException(status_code=502, detail=f"Bblabu {action} 返回了无效 JSON")
    if not isinstance(raw, dict):
        raise HTTPException(status_code=502, detail=f"Bblabu {action} 返回格式无效")
    return raw


async def _poll_video(
    client: httpx.AsyncClient,
    headers: Dict[str, str],
    task_id: str,
    initial: Dict[str, Any],
    provider_root: str,
) -> Dict[str, Any]:
    raw = initial
    current_status = _status(raw)
    if current_status in FAILURE_STATUSES:
        raise HTTPException(status_code=502, detail=f"Bblabu 视频任务失败：{_failure_detail(raw)}")
    if current_status in SUCCESS_STATUSES or _video_url(raw):
        return raw

    deadline = time.monotonic() + POLL_TIMEOUT
    query_url = f"{provider_root}{VIDEO_PATH}/{quote(task_id, safe='')}"
    last_transient_status = 0
    while time.monotonic() < deadline:
        await asyncio.sleep(POLL_INTERVAL)
        response = await client.get(query_url, headers=headers)
        if response.status_code == 429 or response.status_code >= 500:
            last_transient_status = response.status_code
            continue
        raw = await _request_json(response, "任务查询")
        current_status = _status(raw)
        if current_status in FAILURE_STATUSES:
            raise HTTPException(status_code=502, detail=f"Bblabu 视频任务失败：{_failure_detail(raw)}")
        if current_status in SUCCESS_STATUSES or _video_url(raw):
            return raw
    if last_transient_status:
        raise HTTPException(
            status_code=504,
            detail=f"Bblabu 视频任务等待超时；最近查询返回 HTTP {last_transient_status}，任务编号：{task_id}",
        )
    raise HTTPException(status_code=504, detail=f"Bblabu 视频任务等待超时，任务编号：{task_id}")


async def _download_content(
    client: httpx.AsyncClient,
    headers: Dict[str, str],
    task_id: str,
    provider_root: str,
) -> str:
    content_url = f"{provider_root}{VIDEO_PATH}/{quote(task_id, safe='')}/content"
    response = await client.get(content_url, headers=headers)
    if response.status_code >= 400:
        raise HTTPException(status_code=502, detail=f"Bblabu 视频内容下载失败（HTTP {response.status_code}）")
    content_type = str(response.headers.get("content-type") or "").lower()
    if "json" in content_type:
        try:
            raw = response.json()
        except (ValueError, TypeError):
            raw = {}
        url = _video_url(raw)
        if not url:
            raise HTTPException(status_code=502, detail="Bblabu 视频内容接口未返回视频文件或可用地址")
        return await upstream.save_remote_video_to_output(url, prefix="bblabu_grok_video_")
    if not response.content:
        raise HTTPException(status_code=502, detail="Bblabu 下载的视频为空")
    return await upstream.save_video_bytes_to_output(
        response.content,
        prefix="bblabu_grok_video_",
        ext=".mp4",
    )


async def generate_bblabu_grok_video(payload: Any, provider: Dict[str, Any]) -> Dict[str, Any]:
    if not provider or provider.get("enabled") is False:
        raise HTTPException(status_code=400, detail="Bblabu API provider 已禁用或不存在")
    base_url = str(provider.get("base_url") or "").strip().rstrip("/")
    if (urlsplit(base_url).hostname or "").lower() != "api.bblabu.ai" or not base_url.lower().endswith("/v1"):
        raise HTTPException(status_code=400, detail="Bblabu Grok provider Base URL 必须指向 https://api.bblabu.ai/v1")

    body = await build_video_payload(payload)
    headers = upstream.api_headers(provider=provider)
    submit_url = f"{base_url}{VIDEO_PATH}"
    timeout = httpx.Timeout(connect=20, read=180, write=180, pool=20)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
        # Never retry task creation automatically: a network timeout may occur
        # after the provider accepted and billed the task.
        response = await client.post(submit_url, headers=headers, json=body)
        submitted = await _request_json(response, "任务提交")
        task_id = _task_id(submitted)
        result = submitted
        if not _video_url(submitted) and _status(submitted) not in SUCCESS_STATUSES:
            if not task_id:
                raise HTTPException(status_code=502, detail="Bblabu 视频提交未返回任务编号")
            result = await _poll_video(client, headers, task_id, submitted, base_url)

        video_url = _video_url(result)
        if video_url:
            try:
                saved_url = await upstream.save_remote_video_to_output(video_url, prefix="bblabu_grok_video_")
            except Exception:
                saved_url = video_url
        elif task_id:
            saved_url = await _download_content(client, headers, task_id, base_url)
        else:
            raise HTTPException(status_code=502, detail="Bblabu 视频任务完成但没有返回任务编号或视频结果")

    return {
        "videos": [saved_url],
        "task_id": task_id,
        "provider_id": PROVIDER_ID,
        "provider_name": str(provider.get("name") or "Bblabu Grok"),
    }
