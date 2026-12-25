"""DeepSeek reasoning effort bridge for the feng Canvas extension.

The official /api/canvas-llm request model intentionally has no provider-
specific reasoning field.  The browser feature therefore sends a private
header, this patch scopes it to the current request with a ContextVar, and the
httpx wrapper adds the field only to that request's DeepSeek chat completion.
No global model configuration or API credential is changed.
"""
from __future__ import annotations

import contextvars
import functools
from typing import Any

import httpx


_PATCH_MARKER = "_feng_llm_reasoning_effort_installed"
_EFFORT = contextvars.ContextVar("feng_llm_reasoning_effort", default="")
_ALLOWED = frozenset({"low", "high", "max", "off"})


def _normalize(value: Any) -> str:
    effort = str(value or "").strip().lower()
    return effort if effort in _ALLOWED else ""


def _is_deepseek_model(model: Any) -> bool:
    return "deepseek" in str(model or "").strip().lower()


def _is_chat_completion_url(url: Any) -> bool:
    value = str(url or "").lower().split("?", 1)[0].rstrip("/")
    return value.endswith("/chat/completions")


def _apply_effort(body: dict[str, Any], effort: str) -> dict[str, Any]:
    updated = dict(body)
    if effort == "off":
        updated.pop("reasoning_effort", None)
        updated["thinking"] = {"type": "disabled"}
    elif effort in {"low", "high", "max"}:
        updated["reasoning_effort"] = effort
        updated.pop("thinking", None)
    return updated


def apply(_upstream: Any = None) -> bool:
    if getattr(httpx.AsyncClient, _PATCH_MARKER, False):
        return False

    original_post = httpx.AsyncClient.post

    @functools.wraps(original_post)
    async def wrapped_post(self, url, *args, **kwargs):
        effort = _EFFORT.get()
        body = kwargs.get("json")
        if effort and _is_chat_completion_url(url) and isinstance(body, dict):
            model = body.get("model")
            if _is_deepseek_model(model):
                kwargs["json"] = _apply_effort(body, effort)
        return await original_post(self, url, *args, **kwargs)

    httpx.AsyncClient.post = wrapped_post

    # Register after the official routes are created; middleware wraps the
    # endpoint execution and ContextVar remains isolated per concurrent task.
    from starlette.requests import Request

    async def reasoning_scope(request: Request, call_next):
        if request.url.path != "/api/canvas-llm":
            return await call_next(request)
        effort = _normalize(request.headers.get("x-canvas-reasoning-effort"))
        token = _EFFORT.set(effort)
        try:
            return await call_next(request)
        finally:
            _EFFORT.reset(token)

    app = getattr(_upstream, "app", None)
    if app is None:
        httpx.AsyncClient.post = original_post
        return False
    app.middleware("http")(reasoning_scope)
    setattr(httpx.AsyncClient, _PATCH_MARKER, True)
    print("[FengLlmReasoningEffort] 已挂载 DeepSeek 思考强度透传", flush=True)
    return True
