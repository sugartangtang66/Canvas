from __future__ import annotations

import json
import re
from typing import Any, Dict, List

import httpx
from fastapi import HTTPException

import main as upstream


GROK_PROVIDER_ID = "custom-api-10"
GROK_VIDEO_MODEL = "grok-imagine-video"
_VIDEO_URL_RE = re.compile(r"https?://[^\s<>\"')\]]+\.(?:mp4|webm|mov)(?:\?[^\s<>\"')\]]*)?", re.IGNORECASE)


def _value(payload: Any, key: str, fallback: Any = None) -> Any:
    if isinstance(payload, dict):
        return payload.get(key, fallback)
    return getattr(payload, key, fallback)


def is_grok_chat_video_request(payload: Any, provider: Dict[str, Any] | None = None) -> bool:
    provider = provider or {}
    provider_id = str(provider.get("id") or _value(payload, "provider_id", "")).strip().lower()
    model = str(_value(payload, "model", "")).strip().lower()
    base_url = str(provider.get("base_url") or "").strip().lower()
    return provider_id == GROK_PROVIDER_ID and model == GROK_VIDEO_MODEL and "api.664874496.xyz" in base_url


def _find_video_urls(value: Any) -> List[str]:
    found: List[str] = []
    if isinstance(value, dict):
        for key, item in value.items():
            if key.lower() in {"video_url", "video", "url", "output_url", "outputurl"} and isinstance(item, str):
                if item.startswith(("http://", "https://")):
                    found.append(item)
            found.extend(_find_video_urls(item))
    elif isinstance(value, list):
        for item in value:
            found.extend(_find_video_urls(item))
    elif isinstance(value, str):
        found.extend(_VIDEO_URL_RE.findall(value))
        try:
            found.extend(_find_video_urls(json.loads(value)))
        except (TypeError, ValueError):
            pass
    return list(dict.fromkeys(found))


async def generate_grok_chat_video(payload: Any, provider: Dict[str, Any]) -> Dict[str, Any]:
    prompt = str(_value(payload, "prompt", "") or "").strip()
    if not prompt:
        raise HTTPException(status_code=400, detail="Grok video prompt cannot be empty")
    if _value(payload, "images", []):
        raise HTTPException(
            status_code=400,
            detail="This Grok API node documents text-to-video through Chat Completions only; image references are not supported.",
        )

    base_url = str(provider.get("base_url") or "").strip().rstrip("/")
    chat_root = base_url if base_url.endswith("/v1") else f"{base_url}/v1"
    model = str(_value(payload, "model", GROK_VIDEO_MODEL) or GROK_VIDEO_MODEL).strip()
    body = {"model": model, "messages": [{"role": "user", "content": prompt}], "stream": False}
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(connect=20, read=300, write=60, pool=20)) as client:
            response = await client.post(
                f"{chat_root}/chat/completions",
                headers=upstream.api_headers(provider=provider, model=model),
                json=body,
            )
            response.raise_for_status()
            raw = response.json()
    except httpx.HTTPStatusError as exc:
        detail = (exc.response.text or "")[:1200]
        try:
            error_payload = exc.response.json()
            error = error_payload.get("error") if isinstance(error_payload, dict) else None
            error_code = str(error.get("code") or "").strip().lower() if isinstance(error, dict) else ""
        except (ValueError, TypeError):
            error_code = ""
        if error_code == "upstream_model_unavailable":
            detail = (
                f"The upstream API does not authorize the current API key/group to use {model}. "
                "Enable this model for the key's group in the API provider dashboard, then retry."
            )
        raise HTTPException(status_code=exc.response.status_code, detail=f"Grok Chat Completions request failed: {detail}") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"Grok Chat Completions network error: {exc}") from exc
    except ValueError as exc:
        raise HTTPException(status_code=502, detail="Grok Chat Completions returned invalid JSON") from exc

    urls = _find_video_urls(raw)
    if not urls:
        choices = raw.get("choices") if isinstance(raw, dict) else None
        message = choices[0].get("message", {}) if choices and isinstance(choices[0], dict) else {}
        content = message.get("content") if isinstance(message, dict) else ""
        detail = str(content or raw)[:1000]
        raise HTTPException(status_code=502, detail=f"Grok Chat Completions returned no recognizable video URL: {detail}")
    return {
        "videos": urls,
        "task_id": str(raw.get("id") or "") if isinstance(raw, dict) else "",
        "provider_id": GROK_PROVIDER_ID,
        "provider_name": str(provider.get("name") or "Grok"),
        "raw": raw,
    }
