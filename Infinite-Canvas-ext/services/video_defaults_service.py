from __future__ import annotations

import copy
import os
import threading
import time
from typing import Any, Dict

from services.atomic_io import atomic_write_json, safe_read_json


EXT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
CONFIG_FILE = os.path.join(EXT_DIR, "data", "video_defaults.json")

ASPECT_RATIO_VALUES = {
    "16:9",
    "9:16",
    "1:1",
    "4:3",
    "3:4",
    "21:9",
    "9:21",
    "keep_ratio",
    "adaptive",
}
RESOLUTION_VALUES = {"", "480p", "720p", "1080p"}
ACCIO_AGENT_PROVIDER_IDS = {"accio-agent", "accio_agent"}
ACCIO_AGENT_VEO_MODEL = "veo-3.1-fast-generate-001"
ACCIO_AGENT_HAPPYHORSE_PREFIX = "happyhorse-"
ACCIO_AGENT_HAPPYHORSE_RATIOS = {"16:9", "9:16", "4:3", "3:4", "1:1"}

_CACHE_LOCK = threading.Lock()
_CACHE: Dict[str, Any] | None = None
_CACHE_SIGNATURE: tuple[int, int] | None = None


def _text(value: Any, fallback: str = "") -> str:
    if value is None:
        return fallback
    result = str(value).strip()
    return result if result else fallback


def _bool(value: Any, fallback: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return fallback
    if isinstance(value, (int, float)):
        return bool(value)
    normalized = str(value).strip().lower()
    if normalized in {"1", "true", "yes", "on", "enabled"}:
        return True
    if normalized in {"0", "false", "no", "off", "disabled"}:
        return False
    return fallback


def _duration(value: Any, fallback: int = 5) -> int:
    try:
        result = int(value)
    except (TypeError, ValueError):
        result = fallback
    return max(1, min(60, result))


def default_video_defaults() -> Dict[str, Any]:
    return {
        "version": 1,
        "enabled": False,
        "provider": "",
        "model": "",
        "duration": 5,
        "aspectRatio": "16:9",
        "resolution": "",
        "enhancePrompt": False,
        "enableUpsample": False,
        "watermark": False,
        "cameraFixed": False,
        "generateAudio": False,
        "useFrameRoles": False,
        "multimodal": False,
        "updatedAt": 0,
    }


def normalize_video_defaults(payload: Dict[str, Any] | None, *, touch: bool = False) -> Dict[str, Any]:
    source = payload if isinstance(payload, dict) else {}
    data = default_video_defaults()
    data["enabled"] = _bool(source.get("enabled"), data["enabled"])
    data["provider"] = _text(source.get("provider") or source.get("provider_id"))
    data["model"] = _text(source.get("model"))
    data["duration"] = _duration(source.get("duration"), data["duration"])

    aspect_ratio = _text(source.get("aspectRatio") or source.get("aspect_ratio"), data["aspectRatio"])
    data["aspectRatio"] = aspect_ratio if aspect_ratio in ASPECT_RATIO_VALUES else data["aspectRatio"]

    resolution = _text(source.get("resolution"), data["resolution"])
    resolution_map = {item.lower(): item for item in RESOLUTION_VALUES}
    data["resolution"] = resolution_map.get(resolution.lower(), data["resolution"])

    for key, snake_key in (
        ("enhancePrompt", "enhance_prompt"),
        ("enableUpsample", "enable_upsample"),
        ("watermark", "watermark"),
        ("cameraFixed", "camera_fixed"),
        ("generateAudio", "generate_audio"),
        ("useFrameRoles", "use_frame_roles"),
        ("multimodal", "multimodal"),
    ):
        raw = source.get(key) if key in source else source.get(snake_key)
        data[key] = _bool(raw, data[key])

    if data["multimodal"] and data["useFrameRoles"]:
        data["useFrameRoles"] = False

    provider = data["provider"].lower()
    model = data["model"].lower()
    if provider in ACCIO_AGENT_PROVIDER_IDS and model == ACCIO_AGENT_VEO_MODEL:
        if data["duration"] not in {4, 6, 8}:
            data["duration"] = 4
        if data["aspectRatio"] not in {"16:9", "9:16"}:
            data["aspectRatio"] = "16:9"
        if data["resolution"] not in {"720p", "1080p"}:
            data["resolution"] = "720p"
    elif provider in ACCIO_AGENT_PROVIDER_IDS and model.startswith(ACCIO_AGENT_HAPPYHORSE_PREFIX):
        data["duration"] = max(3, min(15, data["duration"]))
        if data["aspectRatio"] not in ACCIO_AGENT_HAPPYHORSE_RATIOS:
            data["aspectRatio"] = "16:9"
        if data["resolution"] not in {"720p", "1080p"}:
            data["resolution"] = "720p"

    try:
        updated_at = int(source.get("updatedAt") or source.get("updated_at") or 0)
    except (TypeError, ValueError):
        updated_at = 0
    data["updatedAt"] = int(time.time() * 1000) if touch else updated_at
    return data


def _signature() -> tuple[int, int] | None:
    try:
        stat = os.stat(CONFIG_FILE)
        return stat.st_mtime_ns, stat.st_size
    except OSError:
        return None


def load_video_defaults() -> Dict[str, Any]:
    global _CACHE, _CACHE_SIGNATURE
    signature = _signature()
    with _CACHE_LOCK:
        if _CACHE is not None and _CACHE_SIGNATURE == signature:
            return copy.deepcopy(_CACHE)

    payload = safe_read_json(CONFIG_FILE, default_video_defaults())
    normalized = normalize_video_defaults(payload)
    with _CACHE_LOCK:
        _CACHE = copy.deepcopy(normalized)
        _CACHE_SIGNATURE = signature
    return normalized


def save_video_defaults(payload: Dict[str, Any]) -> Dict[str, Any]:
    global _CACHE, _CACHE_SIGNATURE
    data = normalize_video_defaults(payload, touch=True)
    atomic_write_json(CONFIG_FILE, data)
    signature = _signature()
    with _CACHE_LOCK:
        _CACHE = copy.deepcopy(data)
        _CACHE_SIGNATURE = signature
    return copy.deepcopy(data)
