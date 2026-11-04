"""RunningHub LLM compatibility patch."""
from __future__ import annotations

import functools
from typing import Any

RUNNINGHUB_LLM_CN_BASE_URL = "https://llm.runninghub.cn/v1"
RUNNINGHUB_LLM_CN_MODELS_URLS = ["https://llm.runninghub.cn/v1/models"]
RUNNINGHUB_LLM_CN_CHAT_MODEL = "qwen/qwen3.8-flash-next"

_PATCH_MARKER = "_feng_runninghub_llm_compat_installed"
_ORIGINALS = {}


def _is_runninghub_provider(provider) -> bool:
    if not isinstance(provider, dict):
        return False
    provider_id = str(provider.get("id") or "").strip().lower()
    protocol = str(provider.get("protocol") or "").strip().lower()
    return provider_id == "runninghub" or protocol == "runninghub"


def _with_verified_chat_model(provider: dict) -> dict:
    patched = dict(provider)
    existing = [
        str(item).strip()
        for item in (provider.get("chat_models") or [])
        if str(item or "").strip()
    ]
    patched["chat_models"] = [
        RUNNINGHUB_LLM_CN_CHAT_MODEL,
        *[item for item in existing if item != RUNNINGHUB_LLM_CN_CHAT_MODEL],
    ]
    return patched


def _wrap_provider_lookup(original, name):
    @functools.wraps(original)
    def wrapped(*args, **kwargs):
        provider = original(*args, **kwargs)
        if _is_runninghub_provider(provider):
            return _with_verified_chat_model(provider)
        return provider

    wrapped.__name__ = name
    return wrapped


def apply(upstream: Any = None) -> bool:
    if upstream is None:
        import main as upstream

    if getattr(upstream, _PATCH_MARKER, False):
        return False

    _ORIGINALS["RUNNINGHUB_LLM_BASE_URL"] = getattr(upstream, "RUNNINGHUB_LLM_BASE_URL", None)
    _ORIGINALS["RUNNINGHUB_LLM_MODELS_URLS"] = getattr(upstream, "RUNNINGHUB_LLM_MODELS_URLS", None)

    upstream.RUNNINGHUB_LLM_BASE_URL = RUNNINGHUB_LLM_CN_BASE_URL
    upstream.RUNNINGHUB_LLM_MODELS_URLS = list(RUNNINGHUB_LLM_CN_MODELS_URLS)

    for name in ("get_api_provider", "get_api_provider_exact"):
        original = getattr(upstream, name, None)
        if not callable(original):
            continue
        _ORIGINALS[name] = original
        setattr(upstream, name, _wrap_provider_lookup(original, name))

    setattr(upstream, _PATCH_MARKER, True)
    print(
        f"[RunningHubCompat] RunningHub LLM 兼容层已挂载: base={RUNNINGHUB_LLM_CN_BASE_URL} model={RUNNINGHUB_LLM_CN_CHAT_MODEL}",
        flush=True,
    )
    return True
