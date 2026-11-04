from __future__ import annotations

import asyncio
import os
import tempfile
import threading
import time
import urllib.parse
from collections import OrderedDict
from typing import Any, Dict, List, Tuple

from PIL import Image

from services.atomic_io import atomic_write_json, safe_read_json


DEFAULT_IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif"}
DIMENSION_CACHE_MAX = 4096
INDEX_CACHE_TTL_SECONDS = 60.0
INDEX_CACHE_MAX = 8
CACHE_FILE = os.path.join(
    os.environ.get("LOCALAPPDATA") or tempfile.gettempdir(),
    "InfiniteCanvasExt",
    "storage-index-v1.json",
)

_DIMENSION_CACHE: "OrderedDict[Tuple[str, int, int], Tuple[int, int] | None]" = OrderedDict()
_DIMENSION_CACHE_LOCK = threading.RLock()
_INDEX_CACHE: "OrderedDict[Tuple[str, str], Dict[str, Any]]" = OrderedDict()
_INDEX_CACHE_LOCK = threading.RLock()
_CACHE_PERSIST_LOCK = threading.RLock()
_CACHE_PERSIST_DIRTY = False
_PERSISTENT_CACHE_LOADED = False


def _mark_cache_dirty() -> None:
    global _CACHE_PERSIST_DIRTY
    with _CACHE_PERSIST_LOCK:
        _CACHE_PERSIST_DIRTY = True


def _load_persistent_cache_once() -> None:
    global _PERSISTENT_CACHE_LOADED
    with _CACHE_PERSIST_LOCK:
        if _PERSISTENT_CACHE_LOADED:
            return
        payload = safe_read_json(CACHE_FILE, {})
        if isinstance(payload, dict) and payload.get("version") == 1:
            with _INDEX_CACHE_LOCK:
                for record in payload.get("indexes") or []:
                    if not isinstance(record, dict):
                        continue
                    root = str(record.get("root") or "")
                    kind = str(record.get("kind") or "")
                    items = record.get("items") or []
                    if not root or not kind or not isinstance(items, list):
                        continue
                    parsed_items = []
                    for item in items:
                        if isinstance(item, list) and len(item) == 3:
                            parsed_items.append((float(item[0]), str(item[1]), str(item[2])))
                    directory_mtimes = {
                        str(path): int(mtime)
                        for path, mtime in (record.get("directory_mtimes") or {}).items()
                    }
                    _INDEX_CACHE[(os.path.normcase(os.path.realpath(root)), kind)] = {
                        "directory_mtimes": directory_mtimes,
                        "expires": time.monotonic() + INDEX_CACHE_TTL_SECONDS,
                        "items": parsed_items,
                    }
            with _DIMENSION_CACHE_LOCK:
                for record in payload.get("dimensions") or []:
                    if not isinstance(record, dict):
                        continue
                    path = str(record.get("path") or "")
                    if not path:
                        continue
                    key = (path, int(record.get("mtime_ns") or 0), int(record.get("size") or 0))
                    width = int(record.get("width") or 0)
                    height = int(record.get("height") or 0)
                    _DIMENSION_CACHE[key] = (width, height) if width > 0 and height > 0 else None
        _PERSISTENT_CACHE_LOADED = True


def _persist_cache_if_dirty() -> None:
    global _CACHE_PERSIST_DIRTY
    with _CACHE_PERSIST_LOCK:
        if not _CACHE_PERSIST_DIRTY:
            return
        _CACHE_PERSIST_DIRTY = False
        with _INDEX_CACHE_LOCK:
            indexes = [
                {
                    "root": key[0],
                    "kind": key[1],
                    "directory_mtimes": dict(value.get("directory_mtimes") or {}),
                    "items": [list(item) for item in (value.get("items") or [])],
                }
                for key, value in _INDEX_CACHE.items()
            ]
        with _DIMENSION_CACHE_LOCK:
            dimensions = [
                {
                    "path": key[0],
                    "mtime_ns": key[1],
                    "size": key[2],
                    "width": value[0] if value else 0,
                    "height": value[1] if value else 0,
                }
                for key, value in _DIMENSION_CACHE.items()
            ]
        try:
            atomic_write_json(CACHE_FILE, {"version": 1, "indexes": indexes, "dimensions": dimensions})
        except Exception:
            _CACHE_PERSIST_DIRTY = True


def _reset_runtime_caches() -> None:
    global _CACHE_PERSIST_DIRTY, _PERSISTENT_CACHE_LOADED
    with _INDEX_CACHE_LOCK:
        _INDEX_CACHE.clear()
    with _DIMENSION_CACHE_LOCK:
        _DIMENSION_CACHE.clear()
    with _CACHE_PERSIST_LOCK:
        _CACHE_PERSIST_DIRTY = False
        _PERSISTENT_CACHE_LOADED = False


def _dimension_cache_key(path: str, stat: os.stat_result) -> Tuple[str, int, int]:
    return os.path.normcase(os.path.realpath(path)), int(stat.st_mtime_ns), int(stat.st_size)


def _cached_image_dimensions(path: str, stat: os.stat_result) -> Tuple[int, int] | None:
    _load_persistent_cache_once()
    key = _dimension_cache_key(path, stat)
    with _DIMENSION_CACHE_LOCK:
        if key in _DIMENSION_CACHE:
            value = _DIMENSION_CACHE.pop(key)
            _DIMENSION_CACHE[key] = value
            return value

    try:
        with Image.open(path) as image:
            value = int(image.width), int(image.height)
    except Exception:
        value = None

    with _DIMENSION_CACHE_LOCK:
        _DIMENSION_CACHE[key] = value
        while len(_DIMENSION_CACHE) > DIMENSION_CACHE_MAX:
            _DIMENSION_CACHE.popitem(last=False)
    _mark_cache_dirty()
    return value


def _scan_index(root: str, extensions: set[str]) -> Tuple[List[Tuple[float, str, str]], Dict[str, int]]:
    indexed: List[Tuple[float, str, str]] = []
    directory_mtimes: Dict[str, int] = {}
    pending_dirs = [root]
    while pending_dirs:
        current = pending_dirs.pop()
        try:
            directory_mtimes[os.path.normcase(os.path.realpath(current))] = os.stat(current).st_mtime_ns
            with os.scandir(current) as iterator:
                entries = sorted(iterator, key=lambda entry: entry.name.lower())
        except OSError:
            continue
        child_dirs = []
        for entry in entries:
            name = entry.name
            if name.startswith(".") or name.startswith("._"):
                continue
            try:
                if entry.is_dir():
                    child_dirs.append(entry.path)
                    continue
                if not entry.is_file() or os.path.splitext(name)[1].lower() not in extensions:
                    continue
                stat = entry.stat()
            except OSError:
                continue
            rel = os.path.relpath(entry.path, root).replace("\\", "/")
            indexed.append((float(stat.st_mtime), rel, entry.path))
        pending_dirs.extend(reversed(child_dirs))
    indexed.sort(key=lambda item: item[0], reverse=True)
    return indexed, directory_mtimes


def _directory_mtimes_match(expected: Dict[str, int]) -> bool:
    if not expected:
        return False
    for path, mtime_ns in expected.items():
        try:
            if os.stat(path).st_mtime_ns != mtime_ns:
                return False
        except OSError:
            return False
    return True


def _cached_index(root: str, kind: str, extensions: set[str]) -> List[Tuple[float, str, str]]:
    _load_persistent_cache_once()
    cache_key = os.path.normcase(os.path.realpath(root)), kind
    now = time.monotonic()
    with _INDEX_CACHE_LOCK:
        cached = _INDEX_CACHE.get(cache_key)
    if (
        cached
        and now < float(cached.get("expires") or 0)
        and _directory_mtimes_match(cached.get("directory_mtimes") or {})
    ):
        with _INDEX_CACHE_LOCK:
            if cache_key in _INDEX_CACHE:
                _INDEX_CACHE.move_to_end(cache_key)
        return list(cached.get("items") or [])
    indexed, directory_mtimes = _scan_index(root, extensions)
    with _INDEX_CACHE_LOCK:
        _INDEX_CACHE[cache_key] = {
            "directory_mtimes": directory_mtimes,
            "expires": now + INDEX_CACHE_TTL_SECONDS,
            "items": indexed,
        }
        while len(_INDEX_CACHE) > INDEX_CACHE_MAX:
            _INDEX_CACHE.popitem(last=False)
    _mark_cache_dirty()
    return list(indexed)


def _scan_storage_files(upstream: Any, kind: str, offset: int, limit: int) -> Dict[str, Any]:
    root = upstream.storage_kind_dir(kind)
    os.makedirs(root, exist_ok=True)
    offset = max(0, int(offset or 0))
    limit = max(20, min(200, int(limit or 80)))
    extensions = set(getattr(upstream, "STORAGE_IMAGE_EXTS", DEFAULT_IMAGE_EXTENSIONS))
    indexed = _cached_index(root, kind, extensions)
    total = len(indexed)
    page = indexed[offset : offset + limit]
    items = []
    for _indexed_at, rel, path in page:
        try:
            stat = os.stat(path)
        except OSError:
            continue
        created_at = float(stat.st_mtime)
        item = {
            "id": f"{kind}:{rel}",
            "kind": kind,
            "rel": rel,
            "name": os.path.basename(path),
            "folder": os.path.dirname(rel).replace("\\", "/"),
            "url": f"/api/storage-files/{kind}/{urllib.parse.quote(rel, safe='/')}",
            "size": int(stat.st_size),
            "created_at": created_at,
        }
        dimensions = _cached_image_dimensions(path, stat)
        if dimensions:
            item["width"], item["height"] = dimensions
        items.append(item)

    _persist_cache_if_dirty()

    return {
        "kind": kind,
        "root": root,
        "items": items,
        "total": total,
        "offset": offset,
        "limit": limit,
        "has_more": offset + len(items) < total,
    }


async def list_storage_files_fast(upstream: Any, kind: str = "generated", offset: int = 0, limit: int = 80) -> Dict[str, Any]:
    return await asyncio.to_thread(_scan_storage_files, upstream, kind, offset, limit)
