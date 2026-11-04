"""mySeed video submission, polling and authenticated local download."""
from __future__ import annotations

import asyncio
import os
import time
import uuid
from urllib.parse import quote, urlsplit

import httpx
from fastapi import HTTPException

import main as upstream

BASE_URL = "https://myseed.tech/openapi/v1"
POLL_INTERVAL = 8
POLL_TIMEOUT = 1800


def is_myseed_provider(provider):
    return urlsplit(str((provider or {}).get("base_url") or "")).hostname == "myseed.tech"


def _value(payload, key, default=None):
    return payload.get(key, default) if isinstance(payload, dict) else getattr(payload, key, default)


def _json(response):
    try:
        raw = response.json()
    except ValueError:
        raise HTTPException(status_code=502, detail=f"mySeed 返回非 JSON 响应（HTTP {response.status_code}），请检查上传大小或稍后重试")
    if response.is_error:
        detail = raw.get("detail") if isinstance(raw, dict) else None
        raise HTTPException(status_code=response.status_code, detail=str(detail or f"mySeed 请求失败（HTTP {response.status_code}）"))
    if not isinstance(raw, dict):
        raise HTTPException(status_code=502, detail="mySeed 返回了无效的响应格式")
    return raw


async def fetch_myseed_models(client):
    raw = _json(await client.get(f"{BASE_URL}/models"))
    return [item for item in raw.get("models", []) if isinstance(item, dict)]


def _duration_choices(model, channel, quality):
    channels = model.get("channels") or []
    selected = next((item for item in channels if str(item.get("id")) == channel or item.get("name") == channel), None) if channel else next((item for item in channels if item.get("default")), None)
    if channel and selected is None:
        raise HTTPException(status_code=400, detail="mySeed 所选渠道不可用，请重新选择")
    prices = (selected or model).get("prices") or {}
    if prices and all(isinstance(value, dict) for value in prices.values()):
        prices = prices.get(quality or "720p") or prices.get("720p") or {}
    return sorted(int(key) for key in prices if str(key).isdigit()) or model.get("durations") or []


def build_video_fields(payload, catalog):
    prompt = str(_value(payload, "prompt", "") or "").strip()
    model_id = str(_value(payload, "model", "") or "").strip()
    if not prompt or not model_id:
        raise HTTPException(status_code=400, detail="mySeed 视频必须填写提示词和模型")
    model = next((item for item in catalog if item.get("model") == model_id and item.get("category") == "video"), None)
    if not model:
        raise HTTPException(status_code=400, detail="mySeed 视频模型不存在或已停用，请重新拉取模型")
    if _value(payload, "videos", []) or _value(payload, "audios", []):
        raise HTTPException(status_code=400, detail="mySeed 开放 API 暂不支持参考视频或参考音频，请使用参考图片")
    channel = str(_value(payload, "channel", "") or "").strip()
    quality = str(_value(payload, "resolution", "") or "").lower()
    duration = _value(payload, "duration")
    choices = _duration_choices(model, channel, quality)
    if duration not in choices:
        raise HTTPException(status_code=400, detail=f"mySeed 所选模型/渠道支持的时长为 {', '.join(map(str, choices))} 秒，请调整时长")
    refs = list(_value(payload, "images", []) or [])
    if len(refs) > int(model.get("maxImages") or 9):
        raise HTTPException(status_code=400, detail=f"mySeed 当前模型最多支持 {model.get('maxImages')} 张参考图")
    ratio = str(_value(payload, "aspect_ratio", "9:16") or "9:16")
    if ratio in {"adaptive", "keep_ratio", "auto"}:
        ratio = "自适应"
    if ratio not in {"自适应", "1:1", "3:4", "4:3", "9:16", "16:9", "21:9"}:
        raise HTTPException(status_code=400, detail="mySeed 不支持当前画面比例，请选择 16:9、9:16、1:1、4:3、3:4 或 21:9")
    fields = {"prompt": prompt, "model": model_id, "duration": str(duration), "ratio": ratio}
    if channel:
        fields["channel"] = channel
    if quality:
        fields["quality"] = quality
    return fields, refs


async def poll_video(client, task_id, headers):
    deadline = time.monotonic() + POLL_TIMEOUT
    while time.monotonic() < deadline:
        raw = _json(await client.get(f"{BASE_URL}/videos/{quote(task_id, safe='')}", headers=headers))
        if raw.get("status") == "success":
            return raw
        if raw.get("status") == "failed":
            raise HTTPException(status_code=502, detail=str(raw.get("error") or "mySeed 视频生成失败，积分由平台自动退回"))
        await asyncio.sleep(POLL_INTERVAL)
    raise HTTPException(status_code=504, detail=f"mySeed 任务仍未完成，任务 ID：{task_id}。请先到平台查询，避免重复提交")


async def download_video(client, task_id, headers):
    filename = f"myseed_video_{uuid.uuid4().hex}.mp4"
    path = os.path.join(upstream.OUTPUT_OUTPUT_DIR, filename)
    os.makedirs(upstream.OUTPUT_OUTPUT_DIR, exist_ok=True)
    temp = path + ".part"
    try:
        # Always start at the known authenticated endpoint. httpx removes the
        # Authorization header when following a redirect to a different host.
        async with client.stream("GET", f"{BASE_URL}/videos/{quote(task_id, safe='')}/file", headers=headers, follow_redirects=True) as response:
            if response.is_error:
                await response.aread()
                _json(response)
            content_type = response.headers.get("content-type", "").lower()
            if "json" in content_type or "html" in content_type:
                raise HTTPException(status_code=502, detail="mySeed 视频下载返回了错误页面，请稍后重新下载")
            with open(temp, "wb") as output:
                async for chunk in response.aiter_bytes():
                    output.write(chunk)
        if not os.path.getsize(temp):
            raise HTTPException(status_code=502, detail="mySeed 下载的视频为空")
        os.replace(temp, path)
        return f"/assets/output/{filename}"
    finally:
        if os.path.exists(temp):
            os.remove(temp)


async def generate_myseed_video(payload, provider):
    headers = upstream.api_headers(json_body=False, provider=provider)
    headers = {key: value for key, value in headers.items() if key.lower() != "content-type"}
    async with httpx.AsyncClient(timeout=httpx.Timeout(connect=20, read=180, write=180, pool=20)) as client:
        fields, refs = build_video_fields(payload, await fetch_myseed_models(client))
        parts = [(key, (None, value)) for key, value in fields.items()]
        for ref in refs:
            source = str(_value(ref, "url", "") or "").strip()
            if not source:
                raise HTTPException(status_code=400, detail="mySeed 参考图片地址为空")
            if not source.startswith(("http://", "https://", "data:image/")):
                source = await asyncio.to_thread(upstream.reference_to_data_url, {"url": source})
            if not source.startswith(("http://", "https://", "data:image/")):
                raise HTTPException(status_code=400, detail="mySeed 参考图必须为可读取的本地图片或公网图片链接")
            # Use one field kind throughout, preserving canvas reference order.
            parts.append(("image_urls[]", (None, source)))
        raw = _json(await client.post(f"{BASE_URL}/videos", headers=headers, files=parts))
        task_id = str(raw.get("id") or "")
        if not task_id:
            raise HTTPException(status_code=502, detail="mySeed 未返回任务 ID")
        if raw.get("status") == "failed":
            raise HTTPException(status_code=502, detail=str(raw.get("error") or "mySeed 视频生成失败"))
        result = raw if raw.get("status") == "success" else await poll_video(client, task_id, headers)
        url = await download_video(client, task_id, headers)
        return {"videos": [url], "task_id": task_id, "provider_id": provider.get("id"), "provider_name": provider.get("name") or "mySeed", "raw": result}
