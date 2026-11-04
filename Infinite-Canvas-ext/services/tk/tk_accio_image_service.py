"""TK-side Accio image adapter with conservative request pacing.

The Canvas extension owns the base Accio implementation. This TK-only adapter
serializes image requests, but fails fast when the upstream account is blocked
instead of retrying into the same Sentinel rate-limit window.
"""
from __future__ import annotations

import asyncio
import contextvars
import json
import os
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import HTTPException


_base = None
_image_lock: Optional[asyncio.Lock] = None
_last_image_request_at = 0.0
_route_log_path = Path(__file__).resolve().parents[2] / "data" / "accio-image-routing.jsonl"
_route_log_lock = threading.Lock()
_route_context: contextvars.ContextVar[Optional[Dict[str, Any]]] = contextvars.ContextVar(
    "tk_accio_image_route_context", default=None
)


def begin_canvas_task_context(task_id: str):
    """Share route events with child image-generation tasks for this Canvas task."""
    return _route_context.set({"canvas_task_id": str(task_id or ""), "routes": []})


def end_canvas_task_context(token: contextvars.Token) -> None:
    _route_context.reset(token)


def current_route_metadata() -> List[Dict[str, Any]]:
    context = _route_context.get()
    return [dict(item) for item in (context or {}).get("routes", []) if isinstance(item, dict)]


def _append_route_event(event: Dict[str, Any]) -> None:
    context = _route_context.get()
    if context is None:
        context = {"canvas_task_id": "", "routes": []}
        _route_context.set(context)
    record = dict(event)
    record["canvas_task_id"] = context.get("canvas_task_id") or ""
    context.setdefault("routes", []).append(dict(record))
    try:
        _route_log_path.parent.mkdir(parents=True, exist_ok=True)
        line = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
        with _route_log_lock:
            if _route_log_path.exists() and _route_log_path.stat().st_size >= 5 * 1024 * 1024:
                backup = _route_log_path.with_suffix(_route_log_path.suffix + ".1")
                if backup.exists():
                    backup.unlink()
                _route_log_path.replace(backup)
            with _route_log_path.open("a", encoding="utf-8") as stream:
                stream.write(line + "\n")
    except OSError:
        # Diagnostics must never prevent an otherwise valid image request.
        pass


def _bridge_request_id(result: Any) -> str:
    if not isinstance(result, dict):
        return ""
    candidates = [result]
    data = result.get("data")
    if isinstance(data, dict):
        candidates.append(data)
    for item in candidates:
        for key in ("request_id", "requestId", "task_id", "taskId", "id"):
            value = item.get(key)
            if isinstance(value, (str, int)) and str(value).strip():
                return str(value).strip()[:240]
    return ""


def _bridge_applied_model(result: Any) -> str:
    """Read only explicit execution fields; a requested/catalog model is not proof."""
    if not isinstance(result, dict):
        return ""
    candidates = [result]
    data = result.get("data")
    if isinstance(data, dict):
        candidates.append(data)
    for item in candidates:
        for key in ("appliedParams", "applied_params", "appliedParameters", "applied_parameters"):
            applied = item.get(key)
            if isinstance(applied, dict):
                value = applied.get("model") or applied.get("model_name") or applied.get("modelName")
                if isinstance(value, str) and value.strip():
                    return value.strip()[:160]
        for key in ("actual_model", "actualModel", "applied_model", "appliedModel"):
            value = item.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()[:160]
    return ""


def _route_event(
    *,
    route_id: str,
    model_id: str,
    parameters: Dict[str, str],
    endpoint: str,
    task_type: str,
    reference_count: int,
    started_at: float,
    status: str,
    phase: str,
    result: Any = None,
    error: Optional[BaseException] = None,
) -> Dict[str, Any]:
    status_code = getattr(error, "status_code", None) if error else None
    event: Dict[str, Any] = {
        "timestamp": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
        "route_id": route_id,
        "provider": "accio-agent",
        "requested_model": model_id,
        "model_code": parameters.get("model_code", ""),
        "endpoint": endpoint,
        "task_type": task_type,
        "size": parameters.get("size", ""),
        "aspect_ratio": parameters.get("aspect_ratio", ""),
        "resolution": parameters.get("resolution", ""),
        "reference_count": reference_count,
        "status": status,
        "phase": phase,
        "elapsed_ms": round((time.monotonic() - started_at) * 1000),
        "bridge_request_id": _bridge_request_id(result),
        "bridge_applied_model": _bridge_applied_model(result),
    }
    if status_code is not None:
        event["status_code"] = int(status_code)
    if error is not None:
        event["error_type"] = type(error).__name__
    return event

def _official_image_parameters(
    model_id: str,
    size: str,
    aspect_ratio: str,
    resolution: str,
) -> Dict[str, str]:
    """Use the current Canvas adapter's shared model and size normalization."""
    return _base._accio_agent_image_parameters(model_id, size, aspect_ratio, resolution)


def install(base_module: Any) -> None:
    """Bind the adapter to the already-loaded Canvas Accio module."""
    global _base
    _base = base_module


def _get_lock() -> asyncio.Lock:
    global _image_lock
    if _image_lock is None:
        _image_lock = asyncio.Lock()
    return _image_lock


def _float_env(name: str, fallback: float) -> float:
    try:
        value = float(os.environ.get(name, ""))
    except (TypeError, ValueError):
        return fallback
    return value if value >= 0 else fallback


async def _paced_gateway_request(path: str, *, payload: Dict[str, Any], timeout: float) -> Dict[str, Any]:
    if _base is None:
        raise RuntimeError("TK Accio image adapter is not installed")

    global _last_image_request_at
    minimum_interval = _float_env("TK_ACCIO_IMAGE_MIN_INTERVAL_SECONDS", 3.0)
    async with _get_lock():
        elapsed = time.monotonic() - _last_image_request_at
        if elapsed < minimum_interval:
            await asyncio.sleep(minimum_interval - elapsed)
        try:
            result = await _base._gateway_request("POST", path, payload=payload, timeout=timeout)
        except HTTPException:
            _last_image_request_at = time.monotonic()
            raise
        _last_image_request_at = time.monotonic()
        return result


async def generate_accio_agent_image(
    prompt: str,
    size: str,
    quality: str,
    model: str,
    reference_images: Optional[List[Dict[str, Any]]] = None,
    aspect_ratio: str = "",
    resolution: str = "",
) -> tuple[Dict[str, str], Dict[str, Any]]:
    """Generate an Accio image using paced requests without blind retries."""
    if _base is None:
        raise RuntimeError("TK Accio image adapter is not installed")
    model_id = str(model or _base.ACCIO_AGENT_IMAGE_MODEL).strip()
    parameters = _official_image_parameters(model_id, size, aspect_ratio, resolution)
    route_id = uuid.uuid4().hex
    started_at = time.monotonic()
    references = reference_images or []
    try:
        # The shared reference helper validates edit inputs and rejects an
        # empty list. Text-to-image must skip it and use /api/image/generate.
        reference_urls = await _base._public_reference_urls(references) if references else []
    except Exception as exc:
        expected_path = "/api/image/edit" if references else "/api/image/generate"
        expected_task_type = "auto_generation" if references else "auto"
        _append_route_event(
            _route_event(
                route_id=route_id,
                model_id=model_id,
                parameters=parameters,
                endpoint=expected_path,
                task_type=expected_task_type,
                reference_count=len(references),
                started_at=started_at,
                status="failed",
                phase="reference_prepare",
                error=exc,
            )
        )
        raise
    path = "/api/image/edit" if reference_urls else "/api/image/generate"
    task_type = "auto_generation" if reference_urls else "auto"
    parameters["task_type"] = task_type
    payload = {
        "prompt": str(prompt or "").strip(),
        **parameters,
        **_base._new_image_context(),
    }
    if reference_urls:
        payload["reference_images"] = reference_urls
    try:
        result = await _paced_gateway_request(
            path,
            payload=payload,
            timeout=180,
        )
        image_url = _base._image_url_from_response(result)
        if not image_url:
            endpoint = path.rsplit("/", 1)[-1]
            raise HTTPException(status_code=502, detail=f"Accio Agent image {endpoint} returned no image URL")
    except Exception as exc:
        event = _route_event(
            route_id=route_id,
            model_id=model_id,
            parameters=parameters,
            endpoint=path,
            task_type=task_type,
            reference_count=len(reference_urls),
            started_at=started_at,
            status="failed",
            phase="bridge_request",
            result=locals().get("result"),
            error=exc,
        )
        _append_route_event(event)
        raise
    event = _route_event(
        route_id=route_id,
        model_id=model_id,
        parameters=parameters,
        endpoint=path,
        task_type=task_type,
        reference_count=len(reference_urls),
        started_at=started_at,
        status="succeeded",
        phase="bridge_response",
        result=result,
    )
    _append_route_event(event)
    image = {"type": "url", "value": image_url, "url": image_url}
    return image, {
        "provider": _base.ACCIO_AGENT_PROVIDER_ID,
        "model": model_id,
        "requested_model": model_id,
        "model_code": parameters["model_code"],
        "endpoint": path,
        "task_type": task_type,
        "route_id": route_id,
        "request_id": event["bridge_request_id"],
        "id": event["bridge_request_id"],
        "bridge_applied_model": event["bridge_applied_model"],
        "routing_mode": payload["task_type"],
        "adaptive_routing": parameters["model_code"] == "auto",
        "data": [{"url": image_url}],
        "raw": result,
    }

