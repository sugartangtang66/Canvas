from __future__ import annotations

import copy
import os
import re
import threading
import time
import uuid

import main as upstream

from services.atomic_io import atomic_write_json, safe_read_json


EXT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
TASK_STORE_PATH = os.path.join(EXT_ROOT, "data", "canvas_video_tasks.json")

ACTIVE_STATUSES = {"queued", "running", "finalizing"}
TERMINAL_STATUSES = {"succeeded", "failed"}
DELIVERY_STATUSES = TERMINAL_STATUSES | {"finalizing"}
FINISHED_KEEP_MS = 7 * 24 * 60 * 60 * 1000
MAX_TASKS = 500
ACCIO_AGENT_PROVIDER_ID = "accio-agent"
ACCIO_UPSTREAM_ROUTES = {"accio-desktop", "phoenix-direct"}

_LOCK = threading.RLock()
_TASKS: dict[str, dict] = {}
_LOADED = False
_BACKGROUND_TASKS = set()


def now_ms() -> int:
    return int(time.time() * 1000)


def _public_context(context) -> dict:
    data = context if isinstance(context, dict) else {}
    return {
        "canvas_id": str(data.get("canvas_id") or "").strip(),
        "node_id": str(data.get("node_id") or "").strip(),
        "output_ids": [
            str(item or "").strip()
            for item in (data.get("output_ids") or [])
            if str(item or "").strip()
        ][:8],
        "target_id": str(data.get("target_id") or "").strip(),
    }


def _public_result(result) -> dict:
    data = result if isinstance(result, dict) else {}
    videos = []
    for item in data.get("videos") or []:
        if isinstance(item, dict):
            url = str(item.get("url") or item.get("path") or item.get("src") or "").strip()
        else:
            url = str(item or "").strip()
        if url and url not in videos:
            videos.append(url)
    return {
        "videos": videos,
        "task_id": str(data.get("task_id") or "").strip(),
        "provider_id": str(data.get("provider_id") or "").strip(),
        "provider_name": str(data.get("provider_name") or "").strip(),
    }


def _snapshot_locked() -> dict:
    tasks = sorted(
        _TASKS.values(),
        key=lambda item: int(item.get("updated_at") or item.get("created_at") or 0),
        reverse=True,
    )[:MAX_TASKS]
    return {"version": 1, "tasks": copy.deepcopy(tasks)}


def _write_locked() -> None:
    atomic_write_json(TASK_STORE_PATH, _snapshot_locked())


def _prune_locked() -> bool:
    cutoff = now_ms() - FINISHED_KEEP_MS
    changed = False
    for task_id, item in list(_TASKS.items()):
        if str(item.get("status") or "") in TERMINAL_STATUSES and int(item.get("updated_at") or 0) < cutoff:
            _TASKS.pop(task_id, None)
            changed = True
    if len(_TASKS) > MAX_TASKS:
        ordered = sorted(
            _TASKS.values(),
            key=lambda item: int(item.get("updated_at") or item.get("created_at") or 0),
            reverse=True,
        )
        keep = {str(item.get("task_id") or "") for item in ordered[:MAX_TASKS]}
        for task_id in list(_TASKS):
            if task_id not in keep:
                _TASKS.pop(task_id, None)
                changed = True
    return changed


def _recoverable_accio_task(item: dict) -> bool:
    return (
        str(item.get("provider_id") or "").strip().lower() == ACCIO_AGENT_PROVIDER_ID
        and bool(str(item.get("upstream_task_id") or "").strip())
    )


def initialize() -> None:
    """Load task state and preserve submitted Accio jobs across restarts."""
    global _LOADED, _TASKS
    with _LOCK:
        if _LOADED:
            return
        raw = safe_read_json(TASK_STORE_PATH, {})
        items = raw.get("tasks") if isinstance(raw, dict) else []
        _TASKS = {}
        for item in items if isinstance(items, list) else []:
            if not isinstance(item, dict):
                continue
            task_id = str(item.get("task_id") or "").strip()
            if task_id:
                _TASKS[task_id] = item
        changed = _prune_locked()
        for item in _TASKS.values():
            status = str(item.get("status") or "")
            final_status = str(item.get("final_status") or "")
            if status == "finalizing" and final_status in TERMINAL_STATUSES:
                item["status"] = final_status
                item["final_status"] = ""
                item["updated_at"] = now_ms()
                changed = True
            elif status in ACTIVE_STATUSES and _recoverable_accio_task(item):
                if status != "running" or item.get("final_status"):
                    item["status"] = "running"
                    item["final_status"] = ""
                    item["updated_at"] = now_ms()
                    changed = True
            elif status in ACTIVE_STATUSES:
                item["status"] = "failed"
                item["final_status"] = ""
                item["error"] = "视频任务因服务重启中断；若平台已生成，请到平台任务记录中查看。"
                item["updated_at"] = now_ms()
                changed = True
        _LOADED = True
        if changed:
            _write_locked()


def create_task(payload: dict, context: dict) -> dict:
    initialize()
    task_id = f"canvas_video_{uuid.uuid4().hex}"
    created_at = now_ms()
    record = {
        "task_id": task_id,
        "status": "queued",
        "provider_id": str((payload or {}).get("provider_id") or "").strip(),
        "model": str((payload or {}).get("model") or "").strip(),
        "context": _public_context(context),
        "result": {},
        "error": "",
        "created_at": created_at,
        "updated_at": created_at,
    }
    with _LOCK:
        _TASKS[task_id] = record
        _prune_locked()
        _write_locked()
        return copy.deepcopy(record)


def get_task(task_id: str) -> dict | None:
    initialize()
    with _LOCK:
        item = _TASKS.get(str(task_id or "").strip())
        return copy.deepcopy(item) if item else None


def task_status(task_id: str) -> str:
    item = get_task(task_id)
    return str((item or {}).get("status") or "").strip().lower()


def mark_running(task_id: str) -> dict | None:
    return _update_task(task_id, status="running", error="")


def mark_accio_waiting(
    task_id: str,
    upstream_task_id: str,
    error: str = "",
    *,
    upstream_route: str = "",
) -> dict | None:
    """Keep a timed-out Accio task recoverable while Phoenix continues running."""
    changes = {
        "status": "running",
        "final_status": "",
        "error": _safe_error(error),
        "upstream_task_id": str(upstream_task_id or "").strip(),
    }
    route = str(upstream_route or "").strip().lower()
    if route in ACCIO_UPSTREAM_ROUTES:
        changes["upstream_route"] = route
    return _update_task(task_id, **changes)


def mark_succeeded(task_id: str, result: dict) -> dict | None:
    return _update_task(task_id, status="succeeded", final_status="", result=_public_result(result), error="")


def mark_failed(task_id: str, error: str) -> dict | None:
    message = _safe_error(error)
    return _update_task(task_id, status="failed", final_status="", result={}, error=message[:4000])


def stage_completion(task_id: str, final_status: str, *, result=None, error="") -> dict | None:
    status = str(final_status or "").strip().lower()
    if status not in TERMINAL_STATUSES:
        raise ValueError("invalid final video task status")
    changes = {
        "status": "finalizing",
        "final_status": status,
        "result": _public_result(result) if status == "succeeded" else {},
        "error": _safe_error(error) if status == "failed" else "",
        "canvas_recovered_at": 0,
    }
    return _update_task(task_id, **changes)


def _safe_error(error) -> str:
    message = str(error or "视频生成失败").strip()
    message = re.sub(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]+", "Bearer [redacted]", message)
    message = re.sub(
        r"(?i)\b(authorization|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|secret)\b\s*[:=]\s*[^\s,;&]+",
        r"\1=[redacted]",
        message,
    )
    return message[:4000]


def finish_completion(task_id: str) -> dict | None:
    record = get_task(task_id)
    final_status = str((record or {}).get("final_status") or "").strip().lower()
    if final_status not in TERMINAL_STATUSES:
        return record
    return _update_task(task_id, status=final_status, final_status="")


def _update_task(task_id: str, **changes) -> dict | None:
    initialize()
    with _LOCK:
        item = _TASKS.get(str(task_id or "").strip())
        if not item:
            return None
        item.update(changes)
        item["updated_at"] = now_ms()
        _write_locked()
        return copy.deepcopy(item)


def track_background_task(task) -> None:
    _BACKGROUND_TASKS.add(task)
    task.add_done_callback(_BACKGROUND_TASKS.discard)


def _output_url(item) -> str:
    if isinstance(item, str):
        return item.strip()
    if isinstance(item, dict):
        return str(item.get("url") or item.get("path") or item.get("src") or "").strip()
    return ""


def _node_by_id(canvas: dict, node_id: str) -> dict | None:
    for node in canvas.get("nodes") or []:
        if isinstance(node, dict) and str(node.get("id") or "") == node_id:
            return node
    return None


def _ensure_output_node(canvas: dict, context: dict) -> dict | None:
    node_id = str(context.get("node_id") or "")
    output_ids = [str(item or "") for item in context.get("output_ids") or [] if str(item or "")]
    connected = [
        str(conn.get("to") or "")
        for conn in canvas.get("connections") or []
        if str(conn.get("from") or "") == node_id and conn.get("to")
    ]
    for output_id in output_ids + connected:
        node = _node_by_id(canvas, output_id)
        if node and str(node.get("type") or "") == "output":
            return node
    generator = _node_by_id(canvas, node_id)
    if not generator or not node_id:
        return None
    output_id = output_ids[0] if output_ids else f"out_{uuid.uuid4().hex[:12]}_{now_ms()}"
    output = {
        "id": output_id,
        "type": "output",
        "x": float(generator.get("x") or 0) + 460,
        "y": float(generator.get("y") or 0),
        "w": 360,
        "h": 260,
        "images": [],
        "_pending": [],
    }
    canvas.setdefault("nodes", []).append(output)
    canvas.setdefault("connections", []).append({"from": node_id, "to": output_id})
    return output


def _remove_pending(output: dict, task_id: str) -> bool:
    before = len(output.get("_pending") or [])
    output["_pending"] = [
        item for item in (output.get("_pending") or [])
        if str((item or {}).get("canvasTaskId") or "") != task_id
    ]
    if not output["_pending"]:
        output.pop("_pending", None)
    return before != len(output.get("_pending") or [])


def _mark_failed_pending(output: dict, record: dict) -> bool:
    task_id = str(record.get("task_id") or "")
    error = str(record.get("error") or "视频生成失败")
    pending = next(
        (
            item
            for item in (output.get("_pending") or [])
            if isinstance(item, dict) and str(item.get("canvasTaskId") or "") == task_id
        ),
        None,
    )
    changed = False
    if pending is None:
        pending = {
            "id": f"pending_video_failed_{uuid.uuid4().hex[:10]}",
            "canvasTaskId": task_id,
            "canvasTaskType": "online-video",
            "startedAt": int(record.get("created_at") or now_ms()),
            "run": {"node": {"id": str((record.get("context") or {}).get("node_id") or "")}},
        }
        output.setdefault("_pending", []).append(pending)
        changed = True
    updates = {
        "failed": True,
        "querying": False,
        "error": error,
        "canvasTaskStatus": "failed",
        "providerId": str(record.get("provider_id") or ""),
        "model": str(record.get("model") or ""),
    }
    for key, value in updates.items():
        if pending.get(key) != value:
            pending[key] = value
            changed = True
    return changed


def recover_task_to_canvas(task_id: str) -> bool:
    record = get_task(task_id)
    record_status = str((record or {}).get("status") or "")
    effective_status = str((record or {}).get("final_status") or record_status)
    if not record or record_status not in DELIVERY_STATUSES or effective_status not in TERMINAL_STATUSES:
        return False
    if int(record.get("canvas_recovered_at") or 0) > 0:
        return False
    context = record.get("context") if isinstance(record.get("context"), dict) else {}
    canvas_id = str(context.get("canvas_id") or "").strip()
    node_id = str(context.get("node_id") or "").strip()
    if not canvas_id or not node_id:
        return False
    try:
        canvas = upstream.load_canvas(canvas_id)
    except Exception:
        return False
    output = _ensure_output_node(canvas, context)
    if not output:
        return False
    changed = _remove_pending(output, task_id) if effective_status == "succeeded" else False
    generator = _node_by_id(canvas, node_id)
    if effective_status == "succeeded":
        result = _public_result(record.get("result"))
        existing = {_output_url(item) for item in output.get("images") or []}
        added = []
        for url in result.get("videos") or []:
            if not url or url in existing:
                continue
            output.setdefault("images", []).append({
                "url": url,
                "kind": "video",
                "viewed": False,
                "recovered": True,
                "canvasTaskId": task_id,
            })
            existing.add(url)
            added.append(url)
            changed = True
        if generator:
            generated = {_output_url(item) for item in generator.get("generatedOutputs") or []}
            for url in added:
                if url not in generated:
                    generator.setdefault("generatedOutputs", []).append({"url": url, "kind": "video"})
                    generated.add(url)
                    changed = True
            generator["running"] = False
            generator["runStatus"] = "done"
            generator["runError"] = ""
        if added:
            canvas.setdefault("logs", []).append({
                "id": f"canvas_ext_video_recover_{uuid.uuid4().hex[:10]}",
                "timestamp": now_ms(),
                "outputs": added,
                "run": {"node": {"id": node_id}, "request": {"task_id": task_id}},
                "recovered": True,
            })
            canvas["logs"] = canvas["logs"][-500:]
    else:
        changed = _mark_failed_pending(output, record) or changed
        if generator:
            error = str(record.get("error") or "视频生成失败")
            if generator.get("running") is not False:
                generator["running"] = False
                changed = True
            if generator.get("runStatus") != "failed":
                generator["runStatus"] = "failed"
                changed = True
            if generator.get("runError") != error:
                generator["runError"] = error
                changed = True
    if not changed:
        _update_task(task_id, canvas_recovered_at=now_ms())
        return False
    try:
        upstream.save_canvas(canvas)
        _update_task(task_id, canvas_recovered_at=now_ms())
        return True
    except Exception:
        return False


def reconcile_canvas(canvas_id: str) -> int:
    initialize()
    with _LOCK:
        task_ids = [
            task_id
            for task_id, item in _TASKS.items()
            if str((item.get("context") or {}).get("canvas_id") or "") == str(canvas_id or "")
            and str(item.get("status") or "") in DELIVERY_STATUSES
            and int(item.get("canvas_recovered_at") or 0) <= 0
        ]
    return sum(1 for task_id in task_ids if recover_task_to_canvas(task_id))


def sanitize_canvas_payload(canvas_payload: dict) -> bool:
    """Drop completed markers and preserve failed video errors across stale saves."""
    if not isinstance(canvas_payload, dict):
        return False
    changed = False
    for node in canvas_payload.get("nodes") or []:
        if not isinstance(node, dict) or str(node.get("type") or "") != "output":
            continue
        pending = node.get("_pending")
        if not isinstance(pending, list):
            continue
        clean = []
        for item in pending:
            task_id = str((item or {}).get("canvasTaskId") or "") if isinstance(item, dict) else ""
            record = get_task(task_id) if task_id else None
            status = str((record or {}).get("final_status") or (record or {}).get("status") or "")
            if task_id and status == "succeeded":
                changed = True
                continue
            if task_id and status == "failed" and isinstance(item, dict):
                updates = {
                    "failed": True,
                    "querying": False,
                    "error": str((record or {}).get("error") or "视频生成失败"),
                    "canvasTaskStatus": "failed",
                }
                for key, value in updates.items():
                    if item.get(key) != value:
                        item[key] = value
                        changed = True
            clean.append(item)
        if clean:
            node["_pending"] = clean
        else:
            node.pop("_pending", None)
    return changed
