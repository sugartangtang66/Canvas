from __future__ import annotations

import json
import os
from typing import Any

from fastapi import HTTPException


_LIST_FIELD_KEYS = {"conversionslots"}
_PATCH_MARKER = "_canvas_ext_runninghub_schema_patch"


def video_dry_run_enabled() -> bool:
    value = str(os.getenv("CANVAS_EXT_DRY_RUN_VIDEO_TASKS", "")).strip().lower()
    return value in {"1", "true", "yes", "on"}


def _is_list_field(field: dict[str, Any], value: Any) -> bool:
    key = str(field.get("fieldKey") or "").strip().lower()
    if key in _LIST_FIELD_KEYS:
        return True

    # RunningHub uses LIST in scalar select field types such as resolution.
    # payload_as_list is the API's explicit contract for a multi-select value.
    if field.get("payload_as_list") is True:
        return True
    if field.get("multipleInputs") is True or field.get("multiple") is True or field.get("isArray") is True:
        return True
    if isinstance(value, (list, tuple)):
        return True
    return isinstance(value, str) and value.strip().startswith("[")


def _schema_option_values(field: dict[str, Any]) -> set[str]:
    values = set()
    for item in field.get("options") or []:
        value = item.get("value") if isinstance(item, dict) else item
        if value is not None:
            values.add(str(value))
    return values


def _parse_list_value(field: dict[str, Any], key: str, value: Any) -> list[Any]:
    if isinstance(value, list):
        return value
    if isinstance(value, tuple):
        return list(value)
    if value is None or value == "":
        return []
    if isinstance(value, str):
        text = value.strip()
        if text.startswith("["):
            try:
                parsed = json.loads(text)
            except json.JSONDecodeError as exc:
                raise HTTPException(
                    status_code=502,
                    detail=f"RunningHub schema field {key} is not valid JSON list data",
                ) from exc
            if isinstance(parsed, list):
                return parsed
            raise HTTPException(status_code=502, detail=f"RunningHub schema field {key} must be a list")

        # Some RunningHub multi-select fields expose scalar defaults such as
        # conversionSlots="all", while payload_as_list requires ["all"].
        options = _schema_option_values(field)
        if not options or text in options:
            return [value]
    raise HTTPException(
        status_code=502,
        detail=f"RunningHub schema field {key} must be a list or a valid option value",
    )


def normalize_runninghub_schema_types(
    body: dict[str, Any],
    params: list[dict[str, Any]],
) -> dict[str, Any]:
    for field in params or []:
        if not isinstance(field, dict):
            continue
        key = str(field.get("fieldKey") or "").strip()
        if not key or key not in body or not _is_list_field(field, body[key]):
            continue
        body[key] = _parse_list_value(field, key, body[key])
    return body


def install_runninghub_schema_patch(upstream: Any) -> None:
    original = getattr(upstream, "runninghub_apply_schema_defaults", None)
    if not callable(original):
        raise RuntimeError("RunningHub schema default function is unavailable")
    if getattr(original, _PATCH_MARKER, False):
        return

    def patched(body: dict[str, Any], params: list[dict[str, Any]]) -> dict[str, Any]:
        result = original(body, params)
        return normalize_runninghub_schema_types(result, params)

    setattr(patched, _PATCH_MARKER, True)
    upstream.runninghub_apply_schema_defaults = patched


def video_dry_run_payload(payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "dry_run": True,
        "blocked": True,
        "detail": "Video dry-run blocked the request before provider submission.",
        "provider_id": str(payload.get("provider_id") or "").strip(),
        "model": str(payload.get("model") or "").strip(),
    }
