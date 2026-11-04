"""Persistent allocation and tombstones for custom API provider IDs."""
from __future__ import annotations

import json
import os
import re
import threading
from pathlib import Path
from typing import Iterable

_CUSTOM_API_RE = re.compile(r"^custom-api(?:-(\d+))?$", re.IGNORECASE)
_LOCK = threading.RLock()


def _provider_ids(providers: Iterable[dict] | None) -> set[str]:
    result = set()
    for item in providers or []:
        if isinstance(item, dict):
            provider_id = str(item.get("id") or "").strip().lower()
            if provider_id:
                result.add(provider_id)
    return result


def _read(path: Path) -> dict:
    if not path.exists():
        return {"version": 1, "next_suffix": 2, "issued_ids": [], "deleted_ids": []}
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        raise RuntimeError(f"Cannot read API provider ID registry: {exc}") from exc
    if not isinstance(data, dict) or data.get("version") != 1:
        raise RuntimeError("API provider ID registry has an unsupported format")
    data["issued_ids"] = sorted({str(item).strip().lower() for item in data.get("issued_ids", []) if str(item).strip()})
    data["deleted_ids"] = sorted({str(item).strip().lower() for item in data.get("deleted_ids", []) if str(item).strip()})
    try:
        data["next_suffix"] = max(2, int(data.get("next_suffix", 2)))
    except (TypeError, ValueError):
        data["next_suffix"] = 2
    return data


def _write(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + f".{os.getpid()}.tmp")
    try:
        temp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(temp, path)
    finally:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass


def _suffix(provider_id: str) -> int | None:
    match = _CUSTOM_API_RE.fullmatch(provider_id)
    if not match:
        return None
    return int(match.group(1)) if match.group(1) else 1


def _merge_known_ids(data: dict, provider_ids: set[str], env_ids: set[str]) -> None:
    issued = set(data["issued_ids"]) | provider_ids | env_ids
    data["issued_ids"] = sorted(issued)
    # A missing custom-api-2 slot is the built-in MX compatibility alias,
    # whose key is stored separately and must remain available to the MX stub.
    stale_key_ids = (env_ids - provider_ids) - {"custom-api-2"}
    data["deleted_ids"] = sorted(set(data["deleted_ids"]) | stale_key_ids)
    numeric = [_suffix(item) for item in issued]
    data["next_suffix"] = max(data["next_suffix"], max((n for n in numeric if n is not None), default=1) + 1)


def ensure_provider_id_registry(registry_path: str | os.PathLike[str], providers: Iterable[dict], env_provider_ids: Iterable[str] = ()) -> set[str]:
    path = Path(registry_path)
    with _LOCK:
        data = _read(path)
        _merge_known_ids(data, _provider_ids(providers), {str(item).strip().lower() for item in env_provider_ids if str(item).strip()})
        _write(path, data)
        return set(data["deleted_ids"])


def reserve_next_custom_api_id(registry_path: str | os.PathLike[str], providers: Iterable[dict], env_provider_ids: Iterable[str] = ()) -> str:
    path = Path(registry_path)
    with _LOCK:
        data = _read(path)
        _merge_known_ids(data, _provider_ids(providers), {str(item).strip().lower() for item in env_provider_ids if str(item).strip()})
        while True:
            provider_id = f"custom-api-{data['next_suffix']}"
            data["next_suffix"] += 1
            if provider_id not in set(data["issued_ids"]) and provider_id not in set(data["deleted_ids"]):
                break
        data["issued_ids"] = sorted(set(data["issued_ids"]) | {provider_id})
        _write(path, data)
        return provider_id


def validate_provider_id_change(registry_path: str | os.PathLike[str], previous: Iterable[dict], current: Iterable[dict], env_provider_ids: Iterable[str] = ()) -> list[str]:
    path = Path(registry_path)
    previous_ids = _provider_ids(previous)
    current_ids = _provider_ids(current)
    with _LOCK:
        data = _read(path)
        _merge_known_ids(data, previous_ids, {str(item).strip().lower() for item in env_provider_ids if str(item).strip()})
        deleted = set(data["deleted_ids"])
        reused = sorted((current_ids - previous_ids) & deleted)
        if reused:
            raise ValueError("API provider ID has already been deleted and cannot be reused: " + ", ".join(reused))
    return sorted(previous_ids - current_ids)


def record_provider_id_change(registry_path: str | os.PathLike[str], previous: Iterable[dict], current: Iterable[dict], env_provider_ids: Iterable[str] = ()) -> list[str]:
    path = Path(registry_path)
    previous_ids = _provider_ids(previous)
    current_ids = _provider_ids(current)
    with _LOCK:
        data = _read(path)
        _merge_known_ids(data, previous_ids | current_ids, {str(item).strip().lower() for item in env_provider_ids if str(item).strip()})
        deleted_now = previous_ids - current_ids
        data["deleted_ids"] = sorted(set(data["deleted_ids"]) | deleted_now)
        _write(path, data)
        return sorted(deleted_now)


def deleted_provider_ids(registry_path: str | os.PathLike[str]) -> set[str]:
    path = Path(registry_path)
    with _LOCK:
        return set(_read(path)["deleted_ids"])
