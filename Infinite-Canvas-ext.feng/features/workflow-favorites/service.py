"""Workflow favorites service for the workflow-favorites feature."""
from __future__ import annotations

import copy
import os
import threading
import time
import uuid

from feng_services.atomic_io import atomic_write_json, safe_read_json

EXT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
STORE_PATH = os.path.join(EXT_ROOT, "data", "favorite-workflows.json")

DEFAULT_NAME = "未命名工作流"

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
    ordered = sorted(
        _ITEMS.values(),
        key=lambda item: int(item.get("created_at") or 0),
        reverse=True,
    )
    return {"version": 1, "items": copy.deepcopy(ordered)}


def _write_locked() -> None:
    atomic_write_json(STORE_PATH, _snapshot_locked())


def initialize() -> None:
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
    initialize()
    with _LOCK:
        item = _ITEMS.get(str(workflow_id or "").strip())
        return copy.deepcopy(item) if item else None


def _clean_node(node: dict) -> dict:
    if not isinstance(node, dict):
        return {}
    cleaned = copy.deepcopy(node)
    for key in DROP_NODE_KEYS:
        cleaned.pop(key, None)
    return cleaned


def save_workflow(name: str | None, nodes: list[dict], connections: list[dict]) -> dict:
    initialize()
    final_name = (name or "").strip() or DEFAULT_NAME
    cleaned_nodes = [_clean_node(n) for n in (nodes or []) if isinstance(n, dict)]
    cleaned_conns = [copy.deepcopy(c) for c in (connections or []) if isinstance(c, dict)]
    workflow_id = f"wf_{uuid.uuid4().hex[:12]}_{now_ms()}"
    item = {
        "id": workflow_id,
        "name": final_name,
        "created_at": now_ms(),
        "nodes": cleaned_nodes,
        "connections": cleaned_conns,
    }
    with _LOCK:
        _ITEMS[workflow_id] = item
        _write_locked()
    return copy.deepcopy(item)


def delete_workflow(workflow_id: str) -> bool:
    initialize()
    with _LOCK:
        wid = str(workflow_id or "").strip()
        if wid in _ITEMS:
            _ITEMS.pop(wid, None)
            _write_locked()
            return True
        return False
