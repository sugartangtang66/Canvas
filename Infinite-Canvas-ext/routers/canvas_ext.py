import asyncio
import copy
import base64
import hashlib
import json
import mimetypes
import os
import re
import shutil
import tempfile
import threading
import time
import uuid
import zipfile
from io import BytesIO

from fastapi import APIRouter, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel

import main as upstream
from services import batch_runner_service
from services.atomic_io import atomic_write_json, safe_read_json


router = APIRouter(prefix="/api/custom/canvas", tags=["custom-canvas"])

CANVAS_DUPLICATE_OFFSET_X = 276
CANVAS_CLASSIC_GENERATOR_TYPES = {"generator", "msgen", "comfy", "ltxDirector", "video", "rh", "llm"}
CANVAS_DUPLICATE_DROP_NODE_KEYS = {
    "running", "runStatus", "runError", "runStartedAt", "runFinishedAt", "runElapsedMs",
    "runTimerHidden", "pending", "queued", "jimengPending", "pendingTasks", "_pending",
    "_cascadeIdx", "_cascadeFailed", "_activeLoopCtx", "_selectAfterRunId", "_runMetaTargetId",
    "canvasTaskId", "canvasTaskStatus", "taskId", "task_id", "submitId", "submit_id",
    "requestId", "request_id", "promptId", "prompt_id", "queueInfo", "error", "error_msg",
    "lastRun", "lastResult", "lastOutputs", "lastError", "recoverTaskId", "querying",
}
CANVAS_DUPLICATE_DROP_SETTINGS_KEYS = {
    "cascade_resume",
    "canvas_ext_batch_runner",
    "canvas_ext_retry_state",
    "canvas_ext_workflow_completed",
    "canvas_ext_workflow_stop",
    "selected_output_result_keys",
    "selectedOutputResultKeys",
}
CANVAS_SUMMARY_CACHE_MAX = 512
CANVAS_ACTIVE_RESUME_STATUSES = {"running", "waiting_pending"}
# The list-page badge also shows a short-lived green check for successful
# completions; workflow-checkpoint.js writes a per-target tombstone into
# `canvas.settings.canvas_ext_workflow_completed[targetId]` with a millisecond
# `completedAt`. Entries older than this TTL are ignored/pruned. Kept in sync
# with WORKFLOW_COMPLETED_TTL_MS in canvas-ext-workflow-checkpoint.js.
CANVAS_WORKFLOW_COMPLETED_TTL_MS = 2 * 60 * 1000
CANVAS_TRANSIENT_LOCK_ERROR = "duplicate submit blocked"
CANVAS_SUMMARY_LOCK = threading.RLock()
CANVAS_SUMMARY_CACHE = {}
CANVAS_SUMMARY_CACHE_FILE = os.path.join(
    os.environ.get("LOCALAPPDATA") or tempfile.gettempdir(),
    "InfiniteCanvasExt",
    "canvas-summaries-v1.json",
)
CANVAS_SUMMARY_PERSIST_LOCK = threading.RLock()
CANVAS_SUMMARY_PERSIST_LOADED = False
CANVAS_SUMMARY_PERSIST_DIRTY = False


def _load_persistent_canvas_summaries_once():
    global CANVAS_SUMMARY_PERSIST_LOADED
    with CANVAS_SUMMARY_PERSIST_LOCK:
        if CANVAS_SUMMARY_PERSIST_LOADED:
            return
        payload = safe_read_json(CANVAS_SUMMARY_CACHE_FILE, {})
        if isinstance(payload, dict) and payload.get("version") == 1:
            with CANVAS_SUMMARY_LOCK:
                for item in payload.get("canvases") or []:
                    if not isinstance(item, dict):
                        continue
                    canvas_id = str(item.get("id") or "").strip()
                    signature = item.get("signature") or []
                    summary = item.get("summary")
                    if not canvas_id or len(signature) != 2 or not isinstance(summary, dict):
                        continue
                    CANVAS_SUMMARY_CACHE[canvas_id] = {
                        "signature": (int(signature[0]), int(signature[1])),
                        "summary": summary,
                    }
        CANVAS_SUMMARY_PERSIST_LOADED = True


def _mark_canvas_summary_cache_dirty():
    global CANVAS_SUMMARY_PERSIST_DIRTY
    with CANVAS_SUMMARY_PERSIST_LOCK:
        CANVAS_SUMMARY_PERSIST_DIRTY = True


def _persist_canvas_summaries_if_dirty():
    global CANVAS_SUMMARY_PERSIST_DIRTY
    with CANVAS_SUMMARY_PERSIST_LOCK:
        if not CANVAS_SUMMARY_PERSIST_DIRTY:
            return
        CANVAS_SUMMARY_PERSIST_DIRTY = False
        with CANVAS_SUMMARY_LOCK:
            canvases = [
                {
                    "id": canvas_id,
                    "signature": list(item.get("signature") or (0, 0)),
                    "summary": copy.deepcopy(item.get("summary") or {}),
                }
                for canvas_id, item in CANVAS_SUMMARY_CACHE.items()
            ]
        try:
            atomic_write_json(CANVAS_SUMMARY_CACHE_FILE, {"version": 1, "canvases": canvases})
        except Exception:
            CANVAS_SUMMARY_PERSIST_DIRTY = True


def _reset_canvas_summary_cache():
    global CANVAS_SUMMARY_PERSIST_LOADED, CANVAS_SUMMARY_PERSIST_DIRTY
    with CANVAS_SUMMARY_LOCK:
        CANVAS_SUMMARY_CACHE.clear()
    with CANVAS_SUMMARY_PERSIST_LOCK:
        CANVAS_SUMMARY_PERSIST_LOADED = False
        CANVAS_SUMMARY_PERSIST_DIRTY = False


class CoverUpdate(BaseModel):
    cover_url: str = ""


class DownloadSettingsUpdate(BaseModel):
    root_dir: str = ""


class DownloadSelectedRequest(BaseModel):
    canvas_id: str = ""
    canvas_title: str = ""
    task_name: str = ""
    title: str = ""
    urls: list[str] = []
    items: list[dict] = []


class BatchRunnerStartRequest(BaseModel):
    canvas_id: str = ""
    runner_id: str = ""
    target_id: str = ""
    owner_token: str = ""
    order: list[str] = []
    current_index: int = 0
    active_node_id: str = ""
    completed_nodes: list[str] = []
    retry_state: dict = {}


class BatchRunnerUpdateRequest(BaseModel):
    session_id: str = ""
    canvas_id: str = ""
    runner_id: str = ""
    target_id: str = ""
    owner_token: str = ""
    status: str = ""
    order: list[str] = []
    current_index: int | None = None
    active_node_id: str = ""
    failed_node_id: str = ""
    completed_nodes: list[str] = []
    last_error: str = ""
    stop_requested: bool | None = None
    retry_state: dict = {}


class BatchRunnerStopRequest(BaseModel):
    session_id: str = ""
    canvas_id: str = ""
    runner_id: str = ""


EXT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
EXT_DATA_DIR = os.path.join(EXT_ROOT, "data")
CANVAS_DOWNLOAD_SETTINGS_PATH = os.path.join(EXT_DATA_DIR, "download_settings.json")
CANVAS_DOWNLOAD_FOLDERS_PATH = os.path.join(EXT_DATA_DIR, "download_folders.json")
CANVAS_DOWNLOAD_DEFAULT_ROOT = os.path.abspath(os.path.join(EXT_ROOT, "..", "Canvas-Downloads"))
CANVAS_DOWNLOAD_LEGACY_RECORD_NAME = ".canvas-ext-download-record.json"


def _canvas_import_payload(data):
    if not isinstance(data, dict):
        return None
    if isinstance(data.get("canvas"), dict) and isinstance(data["canvas"].get("nodes"), list):
        return data["canvas"]
    if isinstance(data.get("workflow"), dict) and isinstance(data["workflow"].get("nodes"), list):
        return data["workflow"]
    if isinstance(data.get("nodes"), list):
        return data
    return None


def _canvas_import_resource_url(path):
    rel = os.path.relpath(path, upstream.ASSETS_DIR).replace("\\", "/")
    return f"/assets/{rel}"


def _canvas_import_resource_mapping(zf, manifest):
    if not isinstance(manifest, list) or not manifest:
        return {}
    stamp = time.strftime("%Y%m%d-%H%M%S")
    import_dir = os.path.join(upstream.OUTPUT_INPUT_DIR, f"canvas_import_{stamp}_{uuid.uuid4().hex[:6]}")
    os.makedirs(import_dir, exist_ok=True)
    mapping = {}
    for entry in manifest[:2000]:
        if not isinstance(entry, dict) or entry.get("skipped"):
            continue
        archive = str(entry.get("file") or entry.get("archive") or "").replace("\\", "/").lstrip("/")
        if not archive or archive not in zf.namelist():
            continue
        base = upstream.sanitize_export_filename(
            entry.get("name") or os.path.basename(archive) or "resource.bin",
            os.path.basename(archive) or "resource.bin",
        )
        target = os.path.join(import_dir, f"{uuid.uuid4().hex[:8]}_{base}")
        with zf.open(archive) as src, open(target, "wb") as dst:
            shutil.copyfileobj(src, dst)
        new_url = _canvas_import_resource_url(target)
        old_url = str(entry.get("url") or "").strip()
        if old_url:
            mapping[old_url] = new_url
        mapping[archive] = new_url
        mapping[f"./{archive}"] = new_url
        mapping[os.path.basename(archive)] = new_url
    return mapping


def is_image_media_url(url=""):
    text = str(url or "").strip()
    if not text:
        return False
    lowered = text.lower()
    if lowered.startswith("data:image/"):
        return True
    clean = lowered.split("?", 1)[0].split("#", 1)[0]
    guessed, _ = mimetypes.guess_type(clean)
    if guessed:
        return guessed.startswith("image/")
    return bool(re.search(r"\.(png|jpe?g|webp|gif|bmp|tiff|svg)$", clean))


def canvas_image_urls(data):
    urls = set()

    def add(value, kind=""):
        url = ""
        media_kind = str(kind or "").strip().lower()
        if isinstance(value, dict):
            url = str(value.get("url") or value.get("path") or value.get("src") or value.get("uri") or "").strip()
            if not media_kind:
                media_kind = str(value.get("kind") or value.get("type") or value.get("mediaKind") or "").strip().lower()
        else:
            url = str(value or "").strip()
        if not url:
            return
        if media_kind:
            if media_kind != "image":
                return
        elif not is_image_media_url(url):
            return
        urls.add(url)

    for node in data.get("nodes", []) or []:
        if not isinstance(node, dict):
            continue
        add(node.get("url"), node.get("mediaKind") or node.get("kind") or "")
        for item in node.get("images", []) or []:
            add(item)
        for item in node.get("generatedOutputs", []) or []:
            add(item, "image")
        comparisons = node.get("imageComparisons") or {}
        if isinstance(comparisons, dict):
            for item in comparisons.values():
                add(item)
    return urls


def _canvas_output_item_url(value):
    if isinstance(value, dict):
        return str(value.get("url") or value.get("path") or value.get("src") or value.get("uri") or "").strip()
    return str(value or "").strip()


def _node_output_urls(node):
    urls = []
    if not isinstance(node, dict):
        return urls
    for item in node.get("generatedOutputs", []) or []:
        url = _canvas_output_item_url(item)
        if url:
            urls.append(url)
    if node.get("type") == "output":
        for item in node.get("images", []) or []:
            url = _canvas_output_item_url(item)
            if url:
                urls.append(url)
    return urls


def _canvas_node_map(canvas):
    return {
        str(node.get("id") or ""): node
        for node in (canvas.get("nodes") or [])
        if isinstance(node, dict) and str(node.get("id") or "")
    }


def _canvas_node_has_completed_output(canvas, node_id, node_map=None, baseline_urls=None):
    node_map = node_map or _canvas_node_map(canvas)
    node = node_map.get(str(node_id or ""))
    if not node:
        return False
    baseline_urls = {str(item or "").strip() for item in (baseline_urls or set()) if str(item or "").strip()}

    def has_usable_url(items):
        urls = [url for url in items if url]
        if not urls:
            return False
        if not baseline_urls:
            return True
        return any(url not in baseline_urls for url in urls)

    if has_usable_url(_node_output_urls(node)):
        return True
    output_ids = {
        str(conn.get("to") or "")
        for conn in (canvas.get("connections") or [])
        if isinstance(conn, dict) and str(conn.get("from") or "") == str(node_id or "")
    }
    for output_id in output_ids:
        out = node_map.get(output_id)
        if isinstance(out, dict) and out.get("type") == "output" and has_usable_url(_node_output_urls(out)):
            return True
    return False


def _canvas_pending_count_for_target(canvas, target_id):
    target = str(target_id or "").strip()
    if not target:
        return 0
    count = 0
    for node in canvas.get("nodes", []) or []:
        if not isinstance(node, dict) or node.get("type") != "output":
            continue
        for pending in node.get("_pending", []) or []:
            if isinstance(pending, dict) and str(pending.get("cascadeTargetId") or "") == target:
                count += 1
    return count


def _cascade_resume_is_stale_completed(canvas, state):
    if not isinstance(canvas, dict) or not isinstance(state, dict):
        return False
    status = str(state.get("status") or "").strip()
    if status not in {"running", "waiting_pending"}:
        return False
    if state.get("loop") or _safe_sort_int(state.get("total_rounds") or 1) > 1:
        return False
    target_id = str(state.get("target_id") or state.get("targetId") or "").strip()
    if _canvas_pending_count_for_target(canvas, target_id):
        return False
    order = [
        str(item or "").strip()
        for item in (state.get("order") if isinstance(state.get("order"), list) else [])
        if str(item or "").strip()
    ]
    if not order:
        return False
    baseline = state.get("output_baseline") if isinstance(state.get("output_baseline"), dict) else {}
    node_map = _canvas_node_map(canvas)
    return all(
        _canvas_node_has_completed_output(
            canvas,
            node_id,
            node_map,
            baseline_urls=baseline.get(node_id) if isinstance(baseline.get(node_id), list) else None,
        )
        for node_id in order
    )


def _cascade_resume_is_transient_lock_failure(canvas, state):
    if not isinstance(canvas, dict) or not isinstance(state, dict):
        return False
    status = str(state.get("status") or "").strip()
    if status != "paused_failed":
        return False
    last_error = str(state.get("last_error") or state.get("lastError") or "").lower()
    if CANVAS_TRANSIENT_LOCK_ERROR not in last_error:
        return False
    target_id = str(state.get("target_id") or state.get("targetId") or "").strip()
    return _canvas_pending_count_for_target(canvas, target_id) == 0


def canvas_output_image_urls(data, default_only=False):
    urls = []
    seen = set()

    def add(value):
        url = _canvas_output_item_url(value)
        if not url or url in seen:
            return
        seen.add(url)
        urls.append(url)

    for node in data.get("nodes", []) or []:
        if not isinstance(node, dict):
            continue
        node_type = str(node.get("type") or "").strip().lower()
        if node_type != "output":
            continue
        if default_only and not node.get("defaultCanvasCover"):
            continue
        for item in node.get("images", []) or []:
            add(item)
    return urls


def resolve_canvas_cover_url(canvas):
    # The list cover has exactly one source of truth: images from the OUTPUT
    # node that the user marked as the default canvas cover source.
    default_outputs = canvas_output_image_urls(canvas or {}, default_only=True)
    return default_outputs[-1] if default_outputs else ""


def ensure_valid_canvas_cover_url(canvas, cover_url):
    target = str(cover_url or "").strip()
    if not target:
        return ""
    if target not in canvas_output_image_urls(canvas or {}, default_only=True):
        raise HTTPException(status_code=400, detail="封面必须来自 OUTPUT 中的图片")
    return target


def duplicate_canvas_title(title="未命名画布"):
    base = str(title or "未命名画布").strip() or "未命名画布"
    return f"{base} - 副本"[:80]


def duplicate_canvas_settings(settings):
    cloned = copy.deepcopy(settings) if isinstance(settings, dict) else {}
    for key in CANVAS_DUPLICATE_DROP_SETTINGS_KEYS:
        cloned.pop(key, None)
    return cloned


def cleanup_classic_duplicate_node(node):
    if not isinstance(node, dict):
        return
    node_type = str(node.get("type") or "").strip()
    for key in CANVAS_DUPLICATE_DROP_NODE_KEYS:
        node.pop(key, None)
    node.pop("imageComparisons", None)
    if node_type == "output":
        node["images"] = []
        node["_pending"] = []
        node.pop("outputLayout", None)
    if "generatedOutputs" in node or node_type in CANVAS_CLASSIC_GENERATOR_TYPES:
        node["generatedOutputs"] = []


def is_smart_history_node(node):
    if not isinstance(node, dict):
        return False
    node_type = str(node.get("type") or "").strip()
    return node_type in {"smart-image", ""} and bool(node.get("historyFor") or node.get("isHistoryGroup"))


def cleanup_smart_duplicate_node(node):
    if not isinstance(node, dict):
        return
    for key in CANVAS_DUPLICATE_DROP_NODE_KEYS:
        node.pop(key, None)
    if "generatedOutputs" in node:
        node["generatedOutputs"] = []
    kept_images = []
    for item in node.get("images", []) or []:
        if isinstance(item, dict) and item.get("generatedResult") is True:
            continue
        kept_images.append(copy.deepcopy(item))
    if "images" in node:
        node["images"] = kept_images
    for key in ("runPrompt", "runModelPrompt", "runPromptRefs", "runInputRefs", "runSettings", "sourceNodeId"):
        node.pop(key, None)


def duplicate_canvas_payload(source):
    kind = upstream.normalize_canvas_kind(source.get("kind"))
    cloned = copy.deepcopy(source)
    cloned["id"] = uuid.uuid4().hex
    cloned["title"] = duplicate_canvas_title(source.get("title"))
    cloned["icon"] = (source.get("icon") or ("sparkles" if kind == "smart" else "layers"))[:32]
    cloned["kind"] = kind
    cloned["owner"] = str(source.get("owner") or "")[:40]
    cloned["color"] = upstream.normalize_canvas_color(source.get("color"))
    cloned["pinned"] = False
    cloned["project"] = str(source.get("project") or "").strip() or upstream.DEFAULT_PROJECT_ID
    cloned["created_at"] = upstream.now_ms()
    cloned["updated_at"] = cloned["created_at"]
    cloned["deleted_at"] = 0
    cloned["viewport"] = copy.deepcopy(source.get("viewport") or {"x": 0, "y": 0, "scale": 1})
    cloned["settings"] = duplicate_canvas_settings(source.get("settings"))
    cloned["logs"] = []
    if source.get("board_x") is not None and source.get("board_y") is not None:
        cloned["board_x"] = float(source.get("board_x")) + CANVAS_DUPLICATE_OFFSET_X
        cloned["board_y"] = float(source.get("board_y"))
    else:
        cloned.pop("board_x", None)
        cloned.pop("board_y", None)
    cloned["connections"] = copy.deepcopy(source.get("connections") or [])
    cloned["nodes"] = copy.deepcopy(source.get("nodes") or [])
    if kind == "smart":
        remove_ids = {str(node.get("id") or "") for node in cloned["nodes"] if is_smart_history_node(node)}
        for node in cloned["nodes"]:
            cleanup_smart_duplicate_node(node)
            if str(node.get("type") or "") == "smart-group" and isinstance(node.get("items"), list):
                node["items"] = [item for item in node.get("items", []) if item not in remove_ids]
        cloned["nodes"] = [node for node in cloned["nodes"] if str(node.get("id") or "") not in remove_ids]
        cloned["connections"] = [
            conn for conn in cloned["connections"]
            if str(conn.get("from") or "") not in remove_ids and str(conn.get("to") or "") not in remove_ids
        ]
    else:
        for node in cloned["nodes"]:
            cleanup_classic_duplicate_node(node)
    cloned["cover_url"] = ""
    return cloned


def custom_canvas_record(data):
    record = upstream.canvas_record(data)
    record["cover_url"] = resolve_canvas_cover_url(data)
    return record


def _canvas_file_signature(canvas_id):
    path = upstream.canvas_path(canvas_id)
    stat = os.stat(path)
    return path, (stat.st_mtime_ns, stat.st_size)


def _canvas_resume_summary(canvas):
    settings = canvas.get("settings") if isinstance(canvas, dict) else {}
    state = settings.get("cascade_resume") if isinstance(settings, dict) else None
    if not isinstance(state, dict):
        return None
    if _cascade_resume_is_stale_completed(canvas, state):
        return None
    if _cascade_resume_is_transient_lock_failure(canvas, state):
        return None
    target_id = str(state.get("target_id") or state.get("targetId") or "").strip()
    status = str(state.get("status") or "").strip()
    if not target_id and not status:
        return None
    return {
        "target_id": target_id,
        "status": status,
        "updated_at": state.get("updated_at") or state.get("updatedAt") or canvas.get("updated_at") or 0,
        "last_error": str(state.get("last_error") or state.get("lastError") or ""),
        "active_node_id": str(state.get("active_node_id") or state.get("activeNodeId") or ""),
        "next_index": state.get("next_index") if state.get("next_index") is not None else state.get("nextIndex"),
        # session_id lets the recovering client (background-runner iframe or
        # another tab) match the record against the canvas's live
        # cascade_resume.session_id and refuse to work on a superseded run
        # (P0-4 / P1-3).
        "session_id": str(state.get("session_id") or state.get("sessionId") or ""),
    }


def _pending_run_node_id(pending):
    if not isinstance(pending, dict):
        return ""
    run = pending.get("run") if isinstance(pending.get("run"), dict) else {}
    node = run.get("node") if isinstance(run.get("node"), dict) else {}
    return str(
        node.get("id")
        or run.get("nodeId")
        or pending.get("node_id")
        or pending.get("nodeId")
        or ""
    ).strip()


def _pending_sort_value(pending, canvas):
    try:
        return int(pending.get("startedAt") or pending.get("started_at") or 0)
    except Exception:
        return _safe_sort_int(canvas.get("updated_at") or canvas.get("created_at") or 0)


def _canvas_pending_target_is_runner(canvas, target_id):
    target = str(target_id or "").strip()
    if not target:
        return False
    for node in canvas.get("nodes", []) or []:
        if not isinstance(node, dict) or str(node.get("id") or "") != target:
            continue
        return node.get("type") in {"workflowRunner", "batchRunnerV2"}
    return False


def _canvas_completed_target_ids(canvas):
    settings = canvas.get("settings") if isinstance(canvas, dict) else {}
    completed = settings.get("canvas_ext_workflow_completed") if isinstance(settings, dict) else None
    if not isinstance(completed, dict):
        return set()
    return {
        str(target_id or "").strip()
        for target_id, entry in completed.items()
        if str(target_id or "").strip() and isinstance(entry, dict) and entry.get("completedAt")
    }


def _canvas_pending_summary(canvas):
    nodes = canvas.get("nodes") if isinstance(canvas, dict) else []
    if not isinstance(nodes, list):
        return None
    candidates = []
    completed_targets = _canvas_completed_target_ids(canvas)
    for node in nodes:
        if not isinstance(node, dict) or node.get("type") != "output":
            continue
        pending_items = node.get("_pending") if isinstance(node.get("_pending"), list) else []
        for pending in pending_items:
            if not isinstance(pending, dict):
                continue
            active_node_id = _pending_run_node_id(pending)
            target_id = str(pending.get("cascadeTargetId") or pending.get("target_id") or "").strip()
            if not _canvas_pending_target_is_runner(canvas, target_id):
                continue
            if target_id in completed_targets:
                continue
            failed = bool(pending.get("failed")) or str(pending.get("canvasTaskStatus") or "").strip() == "failed"
            if failed and not (pending.get("recoverTaskId") or pending.get("error")):
                continue
            candidates.append({
                "target_id": target_id,
                "status": "paused_failed" if failed else "waiting_pending",
                "updated_at": _pending_sort_value(pending, canvas),
                "last_error": str(pending.get("error") or ""),
                "active_node_id": active_node_id,
                "pending_id": str(pending.get("id") or ""),
            })
    if not candidates:
        return None
    return sorted(candidates, key=lambda item: _safe_sort_int(item.get("updated_at")), reverse=True)[0]


def _canvas_workflow_completed_entries(canvas):
    """Return non-expired canvas_ext_workflow_completed entries as a list.

    Each entry becomes a `completed` badge on the list-page card for
    CANVAS_WORKFLOW_COMPLETED_TTL_MS (~2 min).
    """
    settings = canvas.get("settings") if isinstance(canvas, dict) else {}
    if not isinstance(settings, dict):
        return []
    store = settings.get("canvas_ext_workflow_completed")
    if not isinstance(store, dict):
        return []
    canvas_id = str(canvas.get("id") or "").strip()
    entries = []
    cutoff = int(time.time() * 1000) - CANVAS_WORKFLOW_COMPLETED_TTL_MS
    for target_id, entry in store.items():
        if not isinstance(entry, dict):
            continue
        entry_canvas_id = str(entry.get("canvasId") or entry.get("canvas_id") or "").strip()
        if entry_canvas_id and canvas_id and entry_canvas_id != canvas_id:
            continue
        try:
            completed_at = int(entry.get("completedAt") or 0)
        except (TypeError, ValueError):
            completed_at = 0
        if not completed_at or completed_at < cutoff:
            continue
        entries.append({
            "target_id": str(target_id or "").strip(),
            "session_id": str(entry.get("session_id") or entry.get("sessionId") or "").strip(),
            "completed_at": completed_at,
        })
    return entries


def _canvas_summary_from_data(canvas):
    record = custom_canvas_record(canvas)
    return {
        "deleted": bool(canvas.get("deleted_at")),
        "record": record,
        "cover_url": record.get("cover_url") or "",
        "node_count": record.get("node_count") or 0,
        "cascade_resume": _canvas_resume_summary(canvas),
        "pending_resume": _canvas_pending_summary(canvas),
        "workflow_completed": _canvas_workflow_completed_entries(canvas),
    }


def _cached_canvas_summary(canvas_id):
    _load_persistent_canvas_summaries_once()
    canvas_id = str(canvas_id or "").strip()
    if not canvas_id:
        raise HTTPException(status_code=404, detail="Canvas id is empty")
    path, signature = _canvas_file_signature(canvas_id)
    with CANVAS_SUMMARY_LOCK:
        cached = CANVAS_SUMMARY_CACHE.get(canvas_id)
        if cached and cached.get("signature") == signature:
            return copy.deepcopy(cached.get("summary") or {})
    with open(path, "r", encoding="utf-8") as fh:
        canvas = json.load(fh)
    summary = _canvas_summary_from_data(canvas)
    with CANVAS_SUMMARY_LOCK:
        CANVAS_SUMMARY_CACHE[canvas_id] = {"signature": signature, "summary": summary}
        while len(CANVAS_SUMMARY_CACHE) > CANVAS_SUMMARY_CACHE_MAX:
            CANVAS_SUMMARY_CACHE.pop(next(iter(CANVAS_SUMMARY_CACHE)), None)
    _mark_canvas_summary_cache_dirty()
    return copy.deepcopy(summary)


def custom_canvas_record_fast(item):
    canvas_id = str((item or {}).get("id") or "").strip()
    if not canvas_id:
        return dict(item or {})
    try:
        summary = _cached_canvas_summary(canvas_id)
        if summary.get("deleted"):
            record = dict(item or {})
            record["deleted_at"] = record.get("deleted_at") or 1
            return record
        return copy.deepcopy(summary.get("record") or dict(item or {}))
    except Exception:
        return dict(item or {})


def _iter_canvas_ids_from_files():
    try:
        filenames = os.listdir(upstream.CANVAS_DIR)
    except Exception:
        return []
    return [
        filename[:-5]
        for filename in filenames
        if filename.endswith(".json") and filename[:-5]
    ]


def list_custom_canvas_records_fast():
    records = []
    for canvas_id in _iter_canvas_ids_from_files():
        try:
            summary = _cached_canvas_summary(canvas_id)
        except Exception:
            continue
        if summary.get("deleted"):
            continue
        record = summary.get("record")
        if isinstance(record, dict) and record.get("id"):
            records.append(copy.deepcopy(record))
    result = sorted(
        records,
        key=lambda item: (
            0 if item.get("pinned") else 1,
            -int(item.get("updated_at") or item.get("created_at") or 0),
        ),
    )
    _persist_canvas_summaries_if_dirty()
    return result


def list_custom_project_records_fast():
    """Return project counts from the canvas summary cache, not full canvas reads."""
    projects = upstream.ensure_default_project()
    counts = {}
    for record in list_custom_canvas_records_fast():
        project_id = str(record.get("project") or upstream.DEFAULT_PROJECT_ID).strip()
        counts[project_id] = counts.get(project_id, 0) + 1
    result = []
    for project in sorted(
        projects,
        key=lambda item: (int(item.get("order") or 0), item.get("created_at") or 0),
    ):
        record = upstream.project_record(project)
        record["canvas_count"] = counts.get(record["id"], 0)
        result.append(record)
    return result


def canvas_runtime_reconciliation_needed(canvas_id: str) -> bool:
    """Only parse a canvas on open when it actually has active workflow state."""
    try:
        summary = _cached_canvas_summary(canvas_id)
    except Exception:
        return True
    return bool(summary.get("cascade_resume"))


def _safe_sort_int(value):
    try:
        return int(value or 0)
    except Exception:
        return 0


def list_active_resume_states():
    states = []
    for canvas_id in _iter_canvas_ids_from_files():
        try:
            summary = _cached_canvas_summary(canvas_id)
        except Exception:
            continue
        if summary.get("deleted"):
            continue
        state = summary.get("cascade_resume")
        if not isinstance(state, dict):
            state = summary.get("pending_resume")
        active_status = ""
        active_target = ""
        active_updated = 0
        if isinstance(state, dict):
            status = str(state.get("status") or "").strip()
            target_id = str(state.get("target_id") or "").strip()
            if target_id and status in CANVAS_ACTIVE_RESUME_STATUSES:
                active_status = status
                active_target = target_id
                active_updated = state.get("updated_at") or 0
                states.append({
                    "canvas_id": canvas_id,
                    "target_id": target_id,
                    "status": status,
                    "updated_at": active_updated,
                    "last_error": state.get("last_error") or "",
                    "session_id": str(state.get("session_id") or state.get("sessionId") or ""),
                    "owner_token": str(state.get("owner_token") or state.get("ownerToken") or ""),
                })
        # Emit a `completed` badge for any target that finished within TTL and
        # is not currently active. This drives the green check-mark on the
        # list page (canvas-ext-run-status.js).
        for entry in summary.get("workflow_completed") or []:
            target_id = str(entry.get("target_id") or "").strip()
            if not target_id or target_id == active_target:
                continue
            states.append({
                "canvas_id": canvas_id,
                "target_id": target_id,
                "status": "completed",
                "updated_at": entry.get("completed_at") or 0,
                "last_error": "",
                "session_id": entry.get("session_id") or "",
                "owner_token": entry.get("owner_token") or entry.get("ownerToken") or "",
            })
    for session in batch_runner_service.list_sessions(include_recent_completed=True):
        canvas_id = str(session.get("canvas_id") or "").strip()
        target_id = str(session.get("runner_id") or session.get("target_id") or "").strip()
        status = str(session.get("status") or "").strip()
        if not canvas_id or not target_id or status not in {"running", "waiting_pending", "completed", "done"}:
            continue
        states.append({
            "canvas_id": canvas_id,
            "target_id": target_id,
            "status": "completed" if status == "done" else status,
            "updated_at": session.get("updated_at") or 0,
            "last_error": session.get("last_error") or "",
            "session_id": session.get("session_id") or "",
            "owner_token": session.get("owner_token") or session.get("ownerToken") or "",
            "kind": "batchRunnerV2",
            "active_node_id": session.get("active_node_id") or "",
        })
    result = sorted(states, key=lambda item: _safe_sort_int(item.get("updated_at")), reverse=True)
    _persist_canvas_summaries_if_dirty()
    return result


def save_canvas_without_touch(canvas):
    with upstream.CANVAS_LOCK:
        with open(upstream.canvas_path(canvas["id"]), "w", encoding="utf-8") as f:
            json.dump(canvas, f, ensure_ascii=False, indent=2)


def _normalize_download_root(root_dir=""):
    text = str(root_dir or "").strip()
    if not text:
        text = CANVAS_DOWNLOAD_DEFAULT_ROOT
    text = os.path.expandvars(os.path.expanduser(text))
    if not os.path.isabs(text):
        text = os.path.join(os.path.dirname(EXT_ROOT), text)
    return os.path.abspath(text)


def _load_download_settings():
    root_dir = CANVAS_DOWNLOAD_DEFAULT_ROOT
    try:
        with open(CANVAS_DOWNLOAD_SETTINGS_PATH, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict) and data.get("root_dir"):
            root_dir = data.get("root_dir")
    except Exception:
        pass
    return {
        "root_dir": _normalize_download_root(root_dir),
        "default_root_dir": CANVAS_DOWNLOAD_DEFAULT_ROOT,
    }


def _save_download_settings(root_dir=""):
    root = _normalize_download_root(root_dir)
    try:
        os.makedirs(root, exist_ok=True)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"无法创建下载目录：{exc}") from exc
    os.makedirs(EXT_DATA_DIR, exist_ok=True)
    data = {"root_dir": root, "updated_at": int(time.time() * 1000)}
    with open(CANVAS_DOWNLOAD_SETTINGS_PATH, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
    return _load_download_settings()


def _safe_path_part(value="", fallback="download"):
    text = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", str(value or "").strip())
    text = re.sub(r"\s+", " ", text).strip(" ._")
    return (text[:96] or fallback).strip(" ._") or fallback


def _safe_download_file_name(value="", fallback="image.png"):
    safe = upstream.sanitize_export_filename(value or fallback, fallback)
    safe = safe.strip(" ._") or fallback
    return safe[:160] or fallback


def _download_hash(value=""):
    return hashlib.sha1(str(value or "").encode("utf-8", errors="ignore")).hexdigest()


def _load_json_file(path, fallback):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, type(fallback)) else fallback
    except Exception:
        return fallback


def _save_json_file(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)


def _load_download_folders():
    data = _load_json_file(CANVAS_DOWNLOAD_FOLDERS_PATH, {})
    folders = data.get("folders") if isinstance(data, dict) else {}
    return folders if isinstance(folders, dict) else {}


def _save_download_folders(folders):
    _save_json_file(CANVAS_DOWNLOAD_FOLDERS_PATH, {"folders": folders, "updated_at": int(time.time() * 1000)})


def _media_ext_from_type(content_type=""):
    ext = mimetypes.guess_extension(str(content_type or "").split(";", 1)[0].strip())
    if ext == ".jpe":
        return ".jpg"
    return ext or ""


def _media_ext_from_url(url=""):
    clean = str(url or "").split("?", 1)[0].split("#", 1)[0]
    ext = os.path.splitext(clean)[1]
    if re.fullmatch(r"\.[A-Za-z0-9]{2,8}", ext or ""):
        return ext
    return ""


def _data_url_media(data_url=""):
    text = str(data_url or "")
    if not text.lower().startswith("data:") or "," not in text:
        return None
    head, body = text.split(",", 1)
    content_type = head[5:].split(";", 1)[0] or "application/octet-stream"
    try:
        if ";base64" in head.lower():
            raw = base64.b64decode(body)
        else:
            from urllib.parse import unquote_to_bytes
            raw = unquote_to_bytes(body)
    except Exception:
        return None
    return raw, content_type


def _download_item_source(url):
    text = str(url or "").strip()
    if not text:
        return None
    path = upstream.output_file_from_url(text)
    if path and os.path.isfile(path):
        return {"path": path, "content": None, "content_type": mimetypes.guess_type(path)[0] or "", "source": text}
    local_by_name = upstream.local_media_file_by_basename(upstream.filename_from_media_url(text, ""))
    if local_by_name and os.path.isfile(local_by_name):
        return {"path": local_by_name, "content": None, "content_type": mimetypes.guess_type(local_by_name)[0] or "", "source": text}
    data_media = _data_url_media(text)
    if data_media:
        content, content_type = data_media
        return {"path": "", "content": content, "content_type": content_type, "source": text}
    try:
        remote = upstream.fetch_remote_media_bytes(text)
    except Exception:
        remote = None
    if not remote:
        return None
    content, content_type = remote
    return {"path": "", "content": content, "content_type": content_type or "", "source": text}


def _download_target_folder(payload: DownloadSelectedRequest, settings):
    root = _normalize_download_root(settings.get("root_dir"))
    try:
        os.makedirs(root, exist_ok=True)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"无法创建下载目录：{exc}") from exc
    canvas_id = str(payload.canvas_id or "").strip()
    folder_map = _load_download_folders()
    mapped_name = str(folder_map.get(canvas_id) or "").strip() if canvas_id else ""
    if mapped_name:
        folder_name = _safe_path_part(mapped_name, "canvas")
        folder = os.path.abspath(os.path.join(root, folder_name))
        if os.path.commonpath([root, folder]) != root:
            raise HTTPException(status_code=400, detail="下载目录无效")
        os.makedirs(folder, exist_ok=True)
        return root, folder_name, folder

    raw_name = payload.task_name or payload.canvas_title or payload.title or canvas_id or "canvas"
    task_name = _safe_path_part(raw_name, "canvas")
    short_id = re.sub(r"[^A-Za-z0-9]+", "", canvas_id)[:10]
    base_folder_name = f"{task_name}{('_' + short_id) if short_id else ''}"
    folder_name = base_folder_name
    folder = os.path.abspath(os.path.join(root, folder_name))
    suffix = 2
    while os.path.exists(folder):
        folder_name = f"{base_folder_name}-{suffix}"
        folder = os.path.abspath(os.path.join(root, folder_name))
        suffix += 1
    if os.path.commonpath([root, folder]) != root:
        raise HTTPException(status_code=400, detail="下载目录无效")
    os.makedirs(folder, exist_ok=False)
    if canvas_id:
        folder_map[canvas_id] = folder_name
        _save_download_folders(folder_map)
    return root, folder_name, folder


def _download_unique_name(base_name, used):
    name, ext = os.path.splitext(base_name)
    candidate = base_name
    suffix = 2
    while candidate.lower() in used:
        candidate = f"{name}-{suffix}{ext}"
        suffix += 1
    used.add(candidate.lower())
    return candidate


def _short_download_hash(value=""):
    return re.sub(r"[^a-f0-9]", "", str(value or ""), flags=re.IGNORECASE)[:10].lower()


def _download_name_has_hash(name, digest):
    marker = _short_download_hash(digest)
    if not marker:
        return False
    return re.search(rf"__{re.escape(marker)}(?:\.[^.]+)?$", str(name or ""), flags=re.IGNORECASE) is not None


def _download_name_with_hash(name, digest):
    marker = _short_download_hash(digest)
    base, ext = os.path.splitext(str(name or "image.png"))
    ext = ext or ".png"
    return f"{base}__{marker}{ext}" if marker else f"{base}{ext}"


def _cleanup_legacy_download_record(folder):
    path = os.path.join(folder, CANVAS_DOWNLOAD_LEGACY_RECORD_NAME)
    try:
        if os.path.isfile(path):
            os.remove(path)
    except Exception:
        pass


def _write_download_item(folder, raw, index, used_names, existing_names):
    url = str((raw or {}).get("url") or "").strip() if isinstance(raw, dict) else str(raw or "").strip()
    requested = str((raw or {}).get("name") or "").strip() if isinstance(raw, dict) else ""
    if not url:
        return None, "缺少图片 URL"
    key = _download_hash(url)
    existing_name = next((name for name in existing_names if _download_name_has_hash(name, key)), "")
    if existing_name:
        return {
            "name": existing_name,
            "path": os.path.abspath(os.path.join(folder, existing_name)),
            "url": url,
            "skipped": True,
            "reason": "already_downloaded",
        }, ""
    source = _download_item_source(url)
    if not source:
        return None, "无法读取图片"
    path = source.get("path") or ""
    ext = os.path.splitext(path)[1] if path else ""
    ext = ext or _media_ext_from_url(url) or _media_ext_from_type(source.get("content_type") or "") or ".png"
    fallback = f"image-{index:03d}{ext}"
    if requested:
        base = _safe_download_file_name(requested, fallback)
    elif path:
        base = _safe_download_file_name(os.path.basename(path), fallback)
    else:
        base = _safe_download_file_name(upstream.filename_from_media_url(url, fallback), fallback)
    if not os.path.splitext(base)[1]:
        base += ext
    filename = _download_unique_name(_download_name_with_hash(f"{index:03d}_{base}", key), used_names)
    target = os.path.abspath(os.path.join(folder, filename))
    if os.path.commonpath([folder, target]) != folder:
        return None, "文件名无效"
    if path:
        shutil.copy2(path, target)
    else:
        with open(target, "wb") as fh:
            fh.write(source.get("content") or b"")
    existing_names.append(filename)
    return {"name": filename, "path": target, "url": url}, ""


@router.get("/manifest")
async def manifest():
    return {
        "ok": True,
        "features": {
            "cover": True,
            "duplicate": True,
            "import": True,
            "batch_runner": "v2",
        },
    }


@router.get("/canvases")
async def canvases_with_cover():
    return {"canvases": await asyncio.to_thread(list_custom_canvas_records_fast)}


@router.get("/resume-states")
async def resume_states():
    return {"states": await asyncio.to_thread(list_active_resume_states)}


@router.get("/batch-runner/sessions")
async def batch_runner_sessions(
    canvas_id: str = Query(default=""),
    runner_id: str = Query(default=""),
    session_id: str = Query(default=""),
    active: bool = Query(default=False),
):
    if session_id:
        session = await asyncio.to_thread(batch_runner_service.get_session, session_id)
        return {"ok": True, "session": session}
    sessions = await asyncio.to_thread(
        batch_runner_service.list_sessions,
        canvas_id,
        runner_id,
        active,
        not active,
    )
    return {"ok": True, "sessions": sessions}


@router.post("/batch-runner/start")
async def batch_runner_start(payload: BatchRunnerStartRequest):
    try:
        session, created = await asyncio.to_thread(batch_runner_service.start_session, payload.dict())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"ok": True, "created": created, "session": session}


@router.post("/batch-runner/update")
async def batch_runner_update(payload: BatchRunnerUpdateRequest):
    data = payload.dict(exclude_unset=True)
    session_id = str(data.pop("session_id", "") or "").strip()
    if payload.current_index is None:
        data.pop("current_index", None)
    if payload.stop_requested is None:
        data.pop("stop_requested", None)
    try:
        session = await asyncio.to_thread(batch_runner_service.update_session, session_id, data)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"ok": True, "session": session}


@router.post("/batch-runner/stop")
async def batch_runner_stop(payload: BatchRunnerStopRequest):
    stopped = await asyncio.to_thread(
        batch_runner_service.stop_session,
        payload.session_id,
        payload.canvas_id,
        payload.runner_id,
    )
    return {"ok": True, "sessions": stopped}


@router.get("/download-settings")
async def download_settings():
    return {"ok": True, "settings": _load_download_settings()}


@router.put("/download-settings")
async def update_download_settings(payload: DownloadSettingsUpdate):
    return {"ok": True, "settings": _save_download_settings(payload.root_dir)}


@router.get("/download-file")
async def download_file(url: str = Query(default="")):
    source = _download_item_source(url)
    if not source:
        raise HTTPException(status_code=404, detail="无法读取图片")
    content_type = source.get("content_type") or "application/octet-stream"
    if source.get("path"):
        with open(source["path"], "rb") as fh:
            content = fh.read()
    else:
        content = source.get("content") or b""
    if not content:
        raise HTTPException(status_code=404, detail="图片内容为空")
    return Response(content=content, media_type=content_type)


@router.post("/download-selected")
async def download_selected(payload: DownloadSelectedRequest):
    raw_items = payload.items or [{"url": url} for url in (payload.urls or [])]
    raw_items = [item for item in raw_items if str((item or {}).get("url") if isinstance(item, dict) else item or "").strip()]
    if not raw_items:
        raise HTTPException(status_code=400, detail="没有可下载的图片")
    settings = _load_download_settings()
    root, folder_name, folder = _download_target_folder(payload, settings)
    files = []
    skipped = []
    failed = []
    _cleanup_legacy_download_record(folder)
    existing_names = [
        name
        for name in os.listdir(folder)
        if name != CANVAS_DOWNLOAD_LEGACY_RECORD_NAME
    ]
    used_names = {
        name.lower()
        for name in existing_names
    }
    for index, raw in enumerate(raw_items[:1000], 1):
        file_info, error = _write_download_item(folder, raw, index, used_names, existing_names)
        if file_info:
            if file_info.get("skipped"):
                skipped.append(file_info)
            else:
                files.append(file_info)
        else:
            failed.append({
                "index": index,
                "url": str((raw or {}).get("url") or "") if isinstance(raw, dict) else str(raw or ""),
                "error": error or "下载失败",
            })
    if not files and not skipped:
        try:
            os.rmdir(folder)
        except Exception:
            pass
        raise HTTPException(status_code=404, detail="没有成功下载的图片")
    return {
        "ok": True,
        "root_dir": root,
        "folder_name": folder_name,
        "folder_path": folder,
        "count": len(files),
        "skipped_count": len(skipped),
        "failed_count": len(failed),
        "files": files,
        "skipped": skipped,
        "failed": failed,
    }


@router.get("/canvases/{canvas_id}/meta")
async def canvas_meta_with_cover(canvas_id: str):
    canvas = upstream.load_canvas(canvas_id)
    return custom_canvas_record(canvas)


@router.post("/canvases/{canvas_id}/cover")
async def update_canvas_cover(canvas_id: str, payload: CoverUpdate):
    canvas = upstream.load_canvas(canvas_id)
    canvas["cover_url"] = ensure_valid_canvas_cover_url(canvas, payload.cover_url)
    save_canvas_without_touch(canvas)
    return {"canvas": custom_canvas_record(canvas)}


@router.post("/canvases/{canvas_id}/image-nodes/{node_id}/clear")
async def clear_canvas_image_node(canvas_id: str, node_id: str):
    canvas = upstream.load_canvas(canvas_id)
    target = None
    for node in canvas.get("nodes", []) or []:
        if isinstance(node, dict) and str(node.get("id") or "") == node_id:
            target = node
            break
    if not target or str(target.get("type") or "") != "image":
        raise HTTPException(status_code=404, detail="图片节点不存在")
    target["url"] = ""
    target["mediaKind"] = "image"
    target["name"] = "blank image"
    for key in ("natural_w", "natural_h", "_naturalSizeLoading"):
        target.pop(key, None)
    upstream.save_canvas(canvas)
    return {"ok": True, "canvas": custom_canvas_record(canvas), "node_id": node_id}


@router.post("/canvases/{canvas_id}/duplicate")
async def duplicate_canvas(canvas_id: str):
    source = upstream.load_canvas(canvas_id)
    duplicated = duplicate_canvas_payload(source)
    upstream.save_canvas(duplicated)
    return {"canvas": custom_canvas_record(duplicated)}


@router.post("/import")
async def import_canvas(file: UploadFile = File(...), project: str = Form(""), board_x: float | None = Form(None), board_y: float | None = Form(None)):
    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="文件为空")

    source = None
    resource_mapping = {}
    filename = str(file.filename or "").lower()

    try:
        if filename.endswith(".zip") or raw[:2] == b"PK":
            with zipfile.ZipFile(BytesIO(raw), "r") as zf:
                candidates = [name for name in zf.namelist() if name.lower().endswith("canvas.json")]
                canvas_name = "canvas.json" if "canvas.json" in zf.namelist() else (candidates[0] if candidates else "")
                if not canvas_name:
                    raise HTTPException(status_code=400, detail="压缩包中没有 canvas.json")
                source = json.loads(zf.read(canvas_name).decode("utf-8-sig"))
                manifest_name = "resources-manifest.json" if "resources-manifest.json" in zf.namelist() else ""
                if manifest_name:
                    manifest = json.loads(zf.read(manifest_name).decode("utf-8-sig"))
                    resource_mapping = _canvas_import_resource_mapping(zf, manifest.get("resources") if isinstance(manifest, dict) else [])
        else:
            source = json.loads(raw.decode("utf-8-sig"))
    except HTTPException:
        raise
    except zipfile.BadZipFile as exc:
        raise HTTPException(status_code=400, detail="无法读取压缩包") from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"无法解析画布文件：{exc}") from exc

    canvas = _canvas_import_payload(source)
    if not canvas:
        raise HTTPException(status_code=400, detail="文件中没有可导入的画布数据")

    imported = copy.deepcopy(canvas)
    if resource_mapping:
        imported = upstream.canvas_workflow_replace_strings(imported, resource_mapping)

    imported["id"] = uuid.uuid4().hex
    imported["title"] = str(imported.get("title") or "未命名画布")[:80]
    imported["icon"] = str(imported.get("icon") or "🧩")[:32]
    imported["kind"] = upstream.normalize_canvas_kind(imported.get("kind"))
    imported["owner"] = str(imported.get("owner") or "")[:40]
    imported["color"] = upstream.normalize_canvas_color(imported.get("color"))
    imported["pinned"] = False
    imported["project"] = str(project or imported.get("project") or upstream.DEFAULT_PROJECT_ID).strip() or upstream.DEFAULT_PROJECT_ID
    imported["created_at"] = upstream.now_ms()
    imported["updated_at"] = imported["created_at"]
    imported.pop("deleted_at", None)
    imported["logs"] = []
    if board_x is not None:
        imported["board_x"] = float(board_x)
    if board_y is not None:
        imported["board_y"] = float(board_y)
    imported["viewport"] = copy.deepcopy(imported.get("viewport") or {"x": 0, "y": 0, "scale": 1})
    imported["settings"] = copy.deepcopy(imported.get("settings") or {})
    imported["nodes"] = copy.deepcopy(imported.get("nodes") or [])
    imported["connections"] = copy.deepcopy(imported.get("connections") or [])
    imported["cover_url"] = ""
    upstream.save_canvas(imported)
    return {"canvas": custom_canvas_record(imported)}
