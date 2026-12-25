"""Track generated media removed from all canvas nodes and clean it after 30 days."""
from __future__ import annotations

import hashlib
import os
import threading
import time
from typing import Any

import main as upstream

from feng_services.atomic_io import atomic_write_json, safe_read_json

EXT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
DATA_PATH = os.path.join(EXT_ROOT, "data", "orphan_media_cleanup.json")
RETENTION_MS = 30 * 24 * 60 * 60 * 1000
_GENERATED_PREFIXES = ("/assets/output/", "/output/")
_MEDIA_EXTENSIONS = {
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif", ".svg",
    ".mp4", ".webm", ".mov", ".m4v", ".avi", ".mkv",
    ".mp3", ".wav", ".flac", ".ogg", ".m4a", ".aac",
}
_LOCK = threading.RLock()
_STATE: dict[str, Any] = {"version": 1, "items": {}}
_LOADED = False
_PATCHED = False


def now_ms() -> int:
    return int(time.time() * 1000)


def _url_key(url: str) -> str:
    return hashlib.sha256(str(url or "").strip().encode("utf-8")).hexdigest()


def _is_generated_url(value: Any) -> bool:
    if isinstance(value, dict):
        value = value.get("url") or value.get("path") or value.get("src") or value.get("uri") or ""
    text = str(value or "").split("?", 1)[0].strip()
    return text.startswith(_GENERATED_PREFIXES) and os.path.splitext(text)[1].lower() in _MEDIA_EXTENSIONS


def _iter_urls(value: Any):
    if isinstance(value, dict):
        for child in value.values():
            yield from _iter_urls(child)
    elif isinstance(value, list):
        for child in value:
            yield from _iter_urls(child)
    elif isinstance(value, str) and _is_generated_url(value):
        yield value.split("?", 1)[0].strip()


def _canvas_urls(canvas: dict[str, Any]) -> set[str]:
    nodes = canvas.get("nodes") if isinstance(canvas.get("nodes"), list) else []
    found: set[str] = set()
    for node in nodes:
        if isinstance(node, dict):
            found.update(_iter_urls(node))
    return found


def _all_canvas_urls() -> set[str]:
    found: set[str] = set()
    canvas_dir = getattr(upstream, "CANVAS_DIR", "")
    if not canvas_dir or not os.path.isdir(canvas_dir):
        return found
    for filename in os.listdir(canvas_dir):
        if not filename.endswith(".json"):
            continue
        try:
            data = safe_read_json(os.path.join(canvas_dir, filename), {})
            if isinstance(data, dict):
                found.update(_canvas_urls(data))
        except Exception:
            continue
    return found


def _load() -> None:
    global _LOADED, _STATE
    with _LOCK:
        if _LOADED:
            return
        raw = safe_read_json(DATA_PATH, {})
        if isinstance(raw, dict) and isinstance(raw.get("items"), dict):
            _STATE = {"version": 1, "items": raw["items"]}
        _LOADED = True


def _write_locked() -> None:
    os.makedirs(os.path.dirname(DATA_PATH), exist_ok=True)
    atomic_write_json(DATA_PATH, _STATE)


def _record_urls(urls: set[str], timestamp: int, source: str) -> int:
    globally_referenced = _all_canvas_urls()
    changed = 0
    with _LOCK:
        for url in urls:
            if url in globally_referenced:
                continue
            key = _url_key(url)
            item = _STATE["items"].get(key)
            if not isinstance(item, dict) or item.get("url") != url:
                _STATE["items"][key] = {"url": url, "orphaned_at": timestamp, "source": source}
                changed += 1
        if changed:
            _write_locked()
    return changed


def _record_orphans(previous: set[str], current: set[str], timestamp: int) -> int:
    removed = previous - current
    changed = _record_urls(removed, timestamp, "canvas-save")
    with _LOCK:
        for url in current | _all_canvas_urls():
            key = _url_key(url)
            if key in _STATE["items"]:
                _STATE["items"].pop(key, None)
                changed += 1
        if changed:
            _write_locked()
    return changed


def cleanup_expired() -> dict[str, int]:
    _load()
    now = now_ms()
    current = _all_canvas_urls()
    removed = 0
    skipped_referenced = 0
    changed = False
    with _LOCK:
        for key, item in list(_STATE["items"].items()):
            if not isinstance(item, dict):
                _STATE["items"].pop(key, None)
                changed = True
                continue
            url = str(item.get("url") or "").strip()
            if not url:
                _STATE["items"].pop(key, None)
                changed = True
                continue
            if url in current:
                skipped_referenced += 1
                _STATE["items"].pop(key, None)
                changed = True
                continue
            orphaned_at = int(item.get("orphaned_at") or 0)
            if orphaned_at <= 0 or orphaned_at + RETENTION_MS > now:
                continue
            path = upstream.output_file_from_url(url)
            if path and os.path.isfile(path):
                try:
                    os.remove(path)
                    removed += 1
                except OSError:
                    continue
            _STATE["items"].pop(key, None)
            changed = True
        if changed:
            _write_locked()
    return {"removed": removed, "tracked": len(_STATE["items"]), "skipped_referenced": skipped_referenced}


def _replace_route_endpoint(path: str, method: str, wrapper_factory) -> bool:
    for route in getattr(upstream.app, "routes", []):
        if getattr(route, "path", "") != path or method not in (getattr(route, "methods", set()) or set()):
            continue
        original = getattr(route, "endpoint", None)
        if not callable(original):
            continue
        wrapped = wrapper_factory(original)
        route.endpoint = wrapped
        if getattr(route, "dependant", None) is not None:
            route.dependant.call = wrapped
        return True
    return False


def _patch_lifecycle() -> None:
    global _PATCHED
    if _PATCHED:
        return

    def save_factory(original):
        async def wrapped(canvas_id, payload):
            _load()
            before = upstream.load_canvas(canvas_id)
            previous = _canvas_urls(before)
            result = await original(canvas_id, payload)
            current = _canvas_urls(result.get("canvas") or {}) if isinstance(result, dict) else set()
            _record_orphans(previous, current, now_ms())
            return result
        return wrapped

    def purge_factory(original):
        async def wrapped(canvas_id):
            _load()
            before = upstream.load_canvas_any(canvas_id)
            previous = _canvas_urls(before)
            result = await original(canvas_id)
            _record_urls(previous, now_ms(), "canvas-purge")
            return result
        return wrapped

    save_patched = _replace_route_endpoint("/api/canvases/{canvas_id}", "PUT", save_factory)
    purge_patched = _replace_route_endpoint("/api/canvases/{canvas_id}/purge", "DELETE", purge_factory)

    original_cleanup = getattr(upstream, "cleanup_expired_canvas_trash", None)
    if callable(original_cleanup) and not getattr(original_cleanup, "_feng_orphan_cleanup", False):
        def cleanup_wrapper():
            _load()
            before = _all_canvas_urls()
            original_cleanup()
            after = _all_canvas_urls()
            _record_urls(before - after, now_ms(), "canvas-trash-expiry")
        cleanup_wrapper._feng_orphan_cleanup = True
        upstream.cleanup_expired_canvas_trash = cleanup_wrapper

    _PATCHED = save_patched or purge_patched or callable(original_cleanup)


def initialize() -> None:
    _load()
    _patch_lifecycle()
    cleanup_expired()
