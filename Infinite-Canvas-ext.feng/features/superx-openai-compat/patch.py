"""Opt-in protocol correction for a locally configured OpenAI-compatible host."""
from __future__ import annotations

import functools
import urllib.parse
from pathlib import Path
from typing import Any

def _configured_host() -> str:
    path = Path(__file__).resolve().parents[2] / '.env.superx-host'
    try:
        return path.read_text(encoding='utf-8-sig').strip().lower()
    except (OSError, UnicodeError):
        return ''


SUPERX_HOST = _configured_host()
SUPERX_FORCE_OPENAI_MODELS = frozenset({"gemini-4-argon", "gemini-4-neon"})

_PATCH_MARKER = "_feng_superx_openai_compat_installed"
_ORIGINALS = {}


def _provider_host(provider) -> str:
    if not isinstance(provider, dict):
        return ""
    raw = str(provider.get("base_url") or "").strip()
    if not raw:
        return ""
    try:
        return (urllib.parse.urlsplit(raw).hostname or "").lower()
    except Exception:
        return ""


def _should_force_openai(provider, model) -> bool:
    """Match one configured hostname, never a partial match."""
    host = _provider_host(provider)
    if not host or host != SUPERX_HOST:
        return False
    return str(model or "").strip().lower() in SUPERX_FORCE_OPENAI_MODELS


def _wrap_effective_protocol(original, name):
    @functools.wraps(original)
    def wrapped(provider=None, model="", *args, **kwargs):
        protocol = original(provider, model, *args, **kwargs)
        if str(protocol or "").strip().lower() == "gemini" and _should_force_openai(provider, model):
            return "openai"
        return protocol

    wrapped.__name__ = name
    return wrapped


def apply(upstream: Any = None) -> bool:
    if not SUPERX_HOST:
        return False
    if upstream is None:
        import main as upstream

    if getattr(upstream, _PATCH_MARKER, False):
        return False

    original = getattr(upstream, "effective_protocol", None)
    if not callable(original):
        print("[SuperxOpenAICompat] 未找到 upstream.effective_protocol，跳过补丁", flush=True)
        return False

    _ORIGINALS["effective_protocol"] = original
    setattr(upstream, "effective_protocol", _wrap_effective_protocol(original, "effective_protocol"))
    setattr(upstream, _PATCH_MARKER, True)
    print(
        "[SuperxOpenAICompat] 已挂载: "
        f"models={sorted(SUPERX_FORCE_OPENAI_MODELS)} -> openai 协议",
        flush=True,
    )
    return True
