"""Workflow favorites service for the feng plugin group.

The user selects a group of nodes + connections on the canvas and saves them
as a reusable "workflow" (outputs preserved). Later it can be inserted into
another canvas via the menu.

Persistence: data/favorite-workflows.json
    {"version": 1, "items": [{"id", "name", "created_at", "nodes", "connections"}]}

Design follows the verified pattern of video_clip_service (own store, own
_lock, atomic writes) but stays fully independent: nothing here imports from
Infinite-Canvas-ext/ or the official tree.
"""
from __future__ import annotations

import copy
import os
import threading
import time
import uuid

from feng_services.atomic_io import atomic_write_json, safe_read_json


EXT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
STORE_PATH = os.path.join(EXT_ROOT, "data", "favorite-workflows.json")

DEFAULT_NAME = "未命名工作流"

# Runtime/transient node keys dropped on save (mirrors the colleague's
# CANVAS_DUPLICATE_DROP_NODE_KEYS set). All user content — images,
# generatedOutputs, inputs, url, text, settings, etc. — is preserved.
DROP_NODE_KEYS = frozenset({
    "running", "runStatus", "runError", "runStartedAt", "runFinishedAt",
    "runElapsedMs", "pending", "queued", "jimengPending", "pendingTasks",
    "_pending", "_cascadeIdx", "_cascadeFailed", "_activeLoopCtx",
    "_selectAfterRunId", "_runMetaTargetId", "canvasTaskId", "canvasTaskStatus",
    "taskId", "task_id", "submitId", "submit_id", "requestId", "request_id",
    "promptId", "prompt_id", "queueInfo", "error", "error_msg", "lastRun",
    "lastResult", "lastOutputs", "lastError", "recoverTaskId", "querying",
    "imageComparisons",
})

_LOCK = threading.RLock()
_ITEMS: dict[str, dict] = {}
_LOADED = False


def now_ms() -> int:
    return int(time.time() * 1000)


def _snapshot_locked() -> dict:
    """Serializable store payload: items sorted newest-first by created_at."""
    ordered = sorted(
        _ITEMS.values(),
        key=lambda item: int(item.get("created_at") or 0),
        reverse=True,
    )
    return {"version": 1, "items": copy.deepcopy(ordered)}


def _write_locked() -> None:
    atomic_write_json(STORE_PATH, _snapshot_locked())


def initialize() -> None:
    """Load persisted workflows from disk. Idempotent; called by bootstrap."""
    global _LOADED, _ITEMS
    with _LOCK:
        if _LOADED:
            return
        raw = safe_read_json(STORE_PATH, {})
        items = raw.get("items") if isinstance(raw, dict) else []
        _ITEMS = {}
        for item in items if isinstance(items, list) else []:
            if not isinstance(item, dict):
                continue
            workflow_id = str(item.get("id") or "").strip()
            if workflow_id:
                _ITEMS[workflow_id] = item
        _LOADED = True


def list_workflows() -> list[dict]:
    """Summaries only (id/name/created_at/counts), newest first, no node payload."""
    initialize()
    with _LOCK:
        ordered = sorted(
            _ITEMS.values(),
            key=lambda item: int(item.get("created_at") or 0),
            reverse=True,
        )
        return [
            {
                "id": str(item.get("id") or ""),
                "name": str(item.get("name") or ""),
                "created_at": item.get("created_at"),
                "nodes_count": len(item.get("nodes") or []),
                "connections_count": len(item.get("connections") or []),
            }
            for item in ordered
        ]


def get_workflow(workflow_id: str) -> dict | None:
    """Full workflow item (nodes + connections) or None if not found."""
    initialize()
    with _LOCK:
        item = _ITEMS.get(str(workflow_id or "").strip())
        return copy.deepcopy(item) if item else None


def _clean_node(node: dict) -> dict:
    cloned = copy.deepcopy(node)
    for key in DROP_NODE_KEYS:
        cloned.pop(key, None)
    return cloned


def save_workflow(name, nodes, connections) -> dict:
    """Persist a workflow; returns the created item (deep-copied)."""
    initialize()
    cleaned_name = str(name or "").strip() or DEFAULT_NAME
    timestamp = now_ms()
    with _LOCK:
        workflow_id = f"wf_{timestamp}"
        while workflow_id in _ITEMS:
            workflow_id = f"wf_{timestamp}_{uuid.uuid4().hex[:6]}"
        cleaned_nodes = [
            _clean_node(node)
            for node in nodes if isinstance(nodes, list) and isinstance(node, dict)
        ]
        cleaned_connections = copy.deepcopy(connections) if isinstance(connections, list) else []
        item = {
            "id": workflow_id,
            "name": cleaned_name,
            "created_at": timestamp,
            "nodes": cleaned_nodes,
            "connections": cleaned_connections,
        }
        _ITEMS[workflow_id] = item
        _write_locked()
        return copy.deepcopy(item)


def delete_workflow(workflow_id: str) -> bool:
    """Remove a workflow; returns True if it existed and was deleted."""
    initialize()
    with _LOCK:
        key = str(workflow_id or "").strip()
        if key not in _ITEMS:
            return False
        _ITEMS.pop(key, None)
        _write_locked()
        return True
