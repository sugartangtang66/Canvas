"""Sanitized failure diagnostics for the shared image-generation path."""
from __future__ import annotations

import functools
import time
from typing import Any

_PATCH_MARKER = "_feng_image_diagnostics_installed"


def _safe_id(value: Any, fallback: str = "unknown") -> str:
    text = str(value or "").strip()
    if not text:
        return fallback
    cleaned = "".join(char if char.isalnum() or char in "._:/-" else "_" for char in text)
    return cleaned[:100] or fallback


def _int_or_unknown(value: Any) -> str:
    try:
        return str(int(value))
    except (TypeError, ValueError, OverflowError):
        return "unknown"


def _exception_status(exc: BaseException) -> str:
    response = getattr(exc, "response", None)
    status = getattr(response, "status_code", None)
    if status is None:
        status = getattr(exc, "status_code", None)
    return _int_or_unknown(status)


def _write_failure_diagnostic(payload: Any, exc: Exception, elapsed_ms: int) -> None:
    provider_id = _safe_id(getattr(payload, "provider_id", None))
    model = _safe_id(getattr(payload, "model", None))
    operation_value = str(getattr(payload, "operation", "") or "").strip().lower()
    operation = operation_value if operation_value in {"", "upscale"} else "other"
    refs = getattr(payload, "reference_images", None)
    ref_count = len(refs) if isinstance(refs, (list, tuple)) else 0

    cause = exc.__cause__ or exc.__context__
    cause_type = type(cause).__name__ if cause is not None else "none"
    cause_status = _exception_status(cause) if cause is not None else "unknown"
    print(
        "[ImageDiagnostics] failed "
        f"provider={provider_id} model={model} operation={operation or 'generate'} "
        f"reference_count={ref_count} requested_size={_int_or_unknown(getattr(payload, 'size', None))} "
        f"requested_n={_int_or_unknown(getattr(payload, 'n', None))} "
        f"exception={type(exc).__name__} status={_exception_status(exc)} "
        f"cause={cause_type} cause_status={cause_status} elapsed_ms={max(0, elapsed_ms)}",
        flush=True,
    )


def apply(upstream: Any = None) -> bool:
    """Wrap only the shared async image-result function; preserve its behavior."""
    if upstream is None:
        import main as upstream

    if getattr(upstream, _PATCH_MARKER, False):
        return False

    original = getattr(upstream, "build_online_image_result", None)
    if not callable(original):
        return False

    @functools.wraps(original)
    async def wrapped(payload, *args, **kwargs):
        started = time.monotonic()
        try:
            return await original(payload, *args, **kwargs)
        except Exception as exc:
            elapsed_ms = int((time.monotonic() - started) * 1000)
            try:
                _write_failure_diagnostic(payload, exc, elapsed_ms)
            except Exception:
                # Diagnostics must never replace or hide the original failure.
                pass
            raise

    upstream.build_online_image_result = wrapped
    setattr(upstream, _PATCH_MARKER, True)
    print("[ImageDiagnostics] sanitized failure diagnostics installed", flush=True)
    return True
