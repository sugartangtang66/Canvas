import json
import os
import tempfile
import time
from typing import Any, Dict


EXT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DATA_DIR = os.path.join(EXT_DIR, "data")
CONFIG_FILE = os.path.join(DATA_DIR, "online_defaults.json")

QUALITY_VALUES = {"", "auto", "low", "medium", "high"}
RESOLUTION_VALUES = {"", "auto", "1k", "2k", "4k", "custom"}
ACCIO_AGENT_PROVIDER_IDS = {"accio-agent", "accio_agent"}
RATIO_VALUES = {
    "",
    "square",
    "portrait",
    "landscape",
    "portrait43",
    "landscape43",
    "story",
    "wide",
    "ultrawide",
    "ultratall",
    "source",
    "custom",
}


def _text(value: Any, fallback: str = "") -> str:
    if value is None:
        return fallback
    text = str(value).strip()
    return text if text else fallback


def _bool(value: Any, fallback: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return fallback
    if isinstance(value, (int, float)):
        return bool(value)
    text = str(value).strip().lower()
    if text in {"1", "true", "yes", "on", "enabled"}:
        return True
    if text in {"0", "false", "no", "off", "disabled"}:
        return False
    return fallback


def _int(value: Any, fallback: int = 1, min_value: int = 1, max_value: int = 4) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        number = fallback
    return max(min_value, min(max_value, number))


def _resolution(value: Any, provider: str, model: str, fallback: str = "1k") -> str:
    resolution = _text(value, fallback).lower()
    if resolution not in RESOLUTION_VALUES:
        resolution = fallback
    if provider.lower() in ACCIO_AGENT_PROVIDER_IDS:
        # Current Accio image routes take explicit pixel dimensions for every
        # catalog tier. 4K is not a native resolution tier; custom dimensions
        # are normalized to 1K/2K by the request adapter.
        allowed = {"1k", "2k", "custom"}
        if resolution == "4k":
            return "2k"
        if resolution not in allowed:
            return "1k"
    return resolution


def default_online_defaults() -> Dict[str, Any]:
    return {
        "version": 1,
        "enabled": False,
        "provider": "",
        "model": "",
        "quality": "auto",
        "count": 1,
        "resolution": "1k",
        "ratio": "square",
        "customWidth": "",
        "customHeight": "",
        "customRatioWidth": "",
        "customRatioHeight": "",
        "updatedAt": 0,
    }


def normalize_online_defaults(payload: Dict[str, Any] | None, touch: bool = False) -> Dict[str, Any]:
    source = payload if isinstance(payload, dict) else {}
    data = default_online_defaults()
    data["enabled"] = _bool(source.get("enabled"), data["enabled"])
    data["provider"] = _text(source.get("provider") or source.get("provider_id"))
    data["model"] = _text(source.get("model"))
    quality = _text(source.get("quality"), data["quality"]).lower()
    data["quality"] = quality if quality in QUALITY_VALUES else "auto"
    data["count"] = _int(source.get("count") or source.get("n"), data["count"])
    data["resolution"] = _resolution(
        source.get("resolution"),
        data["provider"],
        data["model"],
        data["resolution"],
    )
    ratio = _text(source.get("ratio"), data["ratio"])
    data["ratio"] = ratio if ratio in RATIO_VALUES else "square"
    data["customWidth"] = _text(source.get("customWidth") or source.get("custom_width"))
    data["customHeight"] = _text(source.get("customHeight") or source.get("custom_height"))
    data["customRatioWidth"] = _text(source.get("customRatioWidth") or source.get("custom_ratio_width"))
    data["customRatioHeight"] = _text(source.get("customRatioHeight") or source.get("custom_ratio_height"))
    try:
        current_updated_at = int(source.get("updatedAt") or source.get("updated_at") or 0)
    except (TypeError, ValueError):
        current_updated_at = 0
    data["updatedAt"] = int(time.time() * 1000) if touch else current_updated_at
    return data


def load_online_defaults() -> Dict[str, Any]:
    if not os.path.exists(CONFIG_FILE):
        return default_online_defaults()
    try:
        with open(CONFIG_FILE, "r", encoding="utf-8") as fh:
            return normalize_online_defaults(json.load(fh))
    except Exception:
        return default_online_defaults()


def save_online_defaults(payload: Dict[str, Any]) -> Dict[str, Any]:
    data = normalize_online_defaults(payload, touch=True)
    os.makedirs(DATA_DIR, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix="online_defaults_", suffix=".json", dir=DATA_DIR)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
        os.replace(tmp_path, CONFIG_FILE)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
    return data
