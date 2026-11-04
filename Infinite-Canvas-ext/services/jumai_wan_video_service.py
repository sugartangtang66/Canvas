"""Jumai Ai Wan video adapter (POST /v1/video/generations)."""
from __future__ import annotations

import asyncio
import os
import time
from typing import Any, Dict
from urllib.parse import quote, urlsplit

import httpx
from fastapi import HTTPException

import main as upstream

PROVIDER_ID = "custom-api-14"
PROVIDER_HOST = "www.jumai.ai"
MODEL_ID = "wan3.0-video"
SUBMIT_PATH = "/v1/video/generations"
SUCCESS = {"success", "succeeded", "completed", "complete", "done", "finished"}
FAILURE = {"failure", "failed", "error", "errored", "cancelled", "canceled", "expired", "unknown"}


def _value(source: Any, key: str, default: Any = None) -> Any:
    return source.get(key, default) if isinstance(source, dict) else getattr(source, key, default)


def _text(value: Any) -> str:
    return str(value or "").strip()


def is_jumai_wan_video_request(payload: Any, provider: Dict[str, Any] | None) -> bool:
    provider = provider if isinstance(provider, dict) else {}
    models = {_text(item).lower() for item in provider.get("video_models") or []}
    model = _text(_value(payload, "model")).lower()
    return (
        _text(provider.get("id")).lower() == PROVIDER_ID
        and (urlsplit(_text(provider.get("base_url"))).hostname or "").lower() == PROVIDER_HOST
        and model == MODEL_ID
        and model in models
    )


def _public_ref(ref: Any) -> str:
    return _text(_value(ref, "url") or _value(ref, "src") or _value(ref, "path"))


async def _reference_url(ref: Any) -> str:
    value = _public_ref(ref)
    if not value:
        return ""
    if value.startswith(("https://", "http://")):
        url = value
    else:
        url = await upstream.openai_video_proxy_public_reference_url({"url": value})
    if not url.startswith("https://"):
        raise HTTPException(status_code=400, detail="Jumai Wan reference media must be a public HTTPS URL")
    return url


def _payload_value(raw: Any) -> Dict[str, Any]:
    return raw.get("data") if isinstance(raw, dict) and isinstance(raw.get("data"), dict) else (raw if isinstance(raw, dict) else {})


def _task_id(raw: Any) -> str:
    for obj in (raw, _payload_value(raw)):
        for key in ("task_id", "taskId", "request_id", "id"):
            value = obj.get(key) if isinstance(obj, dict) else None
            if value:
                return _text(value)
    return ""


def _status(raw: Any) -> str:
    obj = _payload_value(raw)
    return _text(obj.get("status") or (raw.get("status") if isinstance(raw, dict) else "")).lower()


def _result_url(raw: Any) -> str:
    obj = _payload_value(raw)
    for key in ("result_url", "video_url", "videoUrl", "output_url"):
        value = _text(obj.get(key))
        if value:
            return value
    return ""


def _error(raw: Any) -> str:
    obj = _payload_value(raw)
    value = obj.get("fail_reason") or obj.get("error") or obj.get("message")
    if isinstance(value, dict):
        value = value.get("message") or value.get("detail") or value.get("code")
    return _text(value)


def _json(response: httpx.Response, action: str) -> Dict[str, Any]:
    try:
        raw = response.json()
    except (TypeError, ValueError) as exc:
        sample = (response.text or "")[:300]
        raise HTTPException(status_code=502, detail=f"Jumai Wan {action} returned non-JSON content (HTTP {response.status_code}): {sample}") from exc
    if response.status_code >= 400:
        raise HTTPException(status_code=response.status_code if response.status_code < 500 else 502, detail=f"Jumai Wan {action} failed (HTTP {response.status_code}): {_error(raw)[:400]}")
    if not isinstance(raw, dict):
        raise HTTPException(status_code=502, detail=f"Jumai Wan {action} returned an invalid response")
    return raw


async def generate_jumai_wan_video(payload: Any, provider: Dict[str, Any]) -> Dict[str, Any]:
    base = _text(provider.get("base_url")).rstrip("/")
    if base.endswith("/v1"):
        base = base[:-3]
    if (urlsplit(base).hostname or "").lower() != PROVIDER_HOST:
        raise HTTPException(status_code=400, detail="Jumai Wan Base URL must be https://www.jumai.ai/v1")
    prompt = _text(_value(payload, "prompt"))
    if not prompt:
        raise HTTPException(status_code=400, detail="Jumai Wan duration must be an integer")
    raw_duration = _value(payload, "duration", 5)
    try:
        duration = int(5 if raw_duration in (None, "") else raw_duration)
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Jumai Wan duration must be an integer") from exc
    if duration < 1:
        raise HTTPException(status_code=400, detail="Jumai Wan duration must be greater than zero")
    ratio = _text(_value(payload, "aspect_ratio") or _value(payload, "size")) or "16:9"
    resolution = _text(_value(payload, "resolution")).lower() or "720p"
    body: Dict[str, Any] = {"model": MODEL_ID, "prompt": prompt, "resolution": resolution, "duration": duration, "metadata": {"parameters": {"ratio": ratio, "watermark": bool(_value(payload, "watermark", False))}}}
    refs = []
    first_frame = ""
    last_frame = ""
    for ref in list(_value(payload, "images", []) or [])[:7]:
        url = await _reference_url(ref)
        if not url:
            continue
        role = _text(_value(ref, "role")).lower()
        if role == "first_frame":
            first_frame = url
        elif role == "last_frame":
            last_frame = url
        else:
            refs.append(url)
    if first_frame:
        body["metadata"]["first_frame"] = first_frame
    if last_frame:
        body["metadata"]["last_frame"] = last_frame
    if len(refs) == 1:
        body["image"] = refs[0]
    elif refs:
        body["images"] = refs
    headers = upstream.api_headers(provider=provider, model=MODEL_ID)
    headers["Content-Type"] = "application/json"
    timeout = httpx.Timeout(connect=20, read=180, write=60, pool=20)
    task_timeout = max(60, int(os.getenv("JUMAI_WAN_VIDEO_TIMEOUT", "900") or "900"))
    interval = max(2.0, float(os.getenv("JUMAI_WAN_VIDEO_POLL_INTERVAL", "5") or "5"))
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
        raw = _json(await client.post(f"{base}{SUBMIT_PATH}", headers=headers, json=body), "submission")
        task_id = _task_id(raw)
        if not task_id:
            message = _error(raw)
            if message:
                raise HTTPException(status_code=502, detail=f"Jumai Wan submission failed: {message[:400]}")
            raise HTTPException(status_code=502, detail=f"Jumai Wan submission did not return a task ID: {str(raw)[:400]}")
        result = raw
        video_url = _result_url(result)
        deadline = time.monotonic() + task_timeout
        while not video_url:
            status = _status(result)
            if status in FAILURE:
                raise HTTPException(status_code=502, detail=f"Jumai Wan video task failed: {_error(result)[:400] or status}")
            if status in SUCCESS:
                video_url = _result_url(result)
                break
            if time.monotonic() >= deadline:
                raise HTTPException(status_code=504, detail=f"Jumai Wan video task timed out (task_id: {task_id})")
            await asyncio.sleep(interval)
            result = _json(await client.get(f"{base}/v1/video/generations/{quote(task_id, safe='')}", headers=headers), "task query")
            video_url = _result_url(result)
        if not video_url:
            raise HTTPException(status_code=502, detail=f"Jumai Wan task completed without result_url (task_id: {task_id})")
        saved = await upstream.save_remote_video_to_output(video_url, prefix="jumai_wan_video_")
    return {"videos": [saved], "task_id": task_id, "provider_id": PROVIDER_ID, "provider_name": _text(provider.get("name")) or "Wan", "raw": result}
