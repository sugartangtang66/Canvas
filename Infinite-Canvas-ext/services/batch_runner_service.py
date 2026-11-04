import copy
import os
import threading
import time
import uuid

from services.atomic_io import atomic_write_json, safe_read_json


EXT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
EXT_DATA_DIR = os.path.join(EXT_ROOT, "data")
BATCH_RUNNER_STORE_PATH = os.path.join(EXT_DATA_DIR, "canvas_batch_runner_sessions.json")

ACTIVE_STATUSES = {"running", "waiting_pending"}
TERMINAL_STATUSES = {"completed", "done", "stopped", "cancelled", "canceled", "failed"}
RECENT_COMPLETED_TTL_MS = 2 * 60 * 1000
KEEP_TTL_MS = 24 * 60 * 60 * 1000

_LOCK = threading.RLock()
_STORE_CACHE = None
_STORE_MTIME_NS = 0
_STORE_LOADED = False


def now_ms():
    return int(time.time() * 1000)


def _clean_text(value=""):
    return str(value or "").strip()


def _clean_list(value):
    if not isinstance(value, list):
        return []
    result = []
    for item in value:
        text = _clean_text(item)
        if text:
            result.append(text)
    return result


def _load_store_locked():
    global _STORE_CACHE, _STORE_MTIME_NS, _STORE_LOADED
    try:
        current_mtime = os.stat(BATCH_RUNNER_STORE_PATH).st_mtime_ns
    except OSError:
        current_mtime = 0
    if _STORE_LOADED and current_mtime == _STORE_MTIME_NS:
        return copy.deepcopy(_STORE_CACHE)
    data = safe_read_json(BATCH_RUNNER_STORE_PATH, {"version": 1, "sessions": {}})
    if not isinstance(data, dict):
        data = {"version": 1, "sessions": {}}
    sessions = data.get("sessions")
    if isinstance(sessions, list):
        sessions = {
            _clean_text(item.get("session_id")): item
            for item in sessions
            if isinstance(item, dict) and _clean_text(item.get("session_id"))
        }
    if not isinstance(sessions, dict):
        sessions = {}
    data["version"] = 1
    data["sessions"] = {
        sid: normalize_session(item)
        for sid, item in sessions.items()
        if sid and isinstance(item, dict)
    }
    _prune_store_locked(data)
    _STORE_CACHE = copy.deepcopy(data)
    _STORE_MTIME_NS = current_mtime
    _STORE_LOADED = True
    return copy.deepcopy(data)


def _write_store_locked(store):
    global _STORE_CACHE, _STORE_MTIME_NS, _STORE_LOADED
    os.makedirs(EXT_DATA_DIR, exist_ok=True)
    atomic_write_json(BATCH_RUNNER_STORE_PATH, store)
    _STORE_CACHE = copy.deepcopy(store)
    _STORE_MTIME_NS = os.stat(BATCH_RUNNER_STORE_PATH).st_mtime_ns
    _STORE_LOADED = True


def _prune_store_locked(store):
    cutoff = now_ms() - KEEP_TTL_MS
    sessions = store.setdefault("sessions", {})
    for sid, item in list(sessions.items()):
        updated = int(item.get("updated_at") or item.get("created_at") or 0)
        status = _clean_text(item.get("status"))
        if status in TERMINAL_STATUSES and updated and updated < cutoff:
            sessions.pop(sid, None)


def normalize_session(item):
    session = copy.deepcopy(item or {})
    session_id = _clean_text(session.get("session_id")) or uuid.uuid4().hex
    created = int(session.get("created_at") or now_ms())
    updated = int(session.get("updated_at") or created)
    order = _clean_list(session.get("order"))
    current_index = max(0, int(session.get("current_index") or session.get("currentIndex") or 0))
    completed = _clean_list(session.get("completed_nodes") or session.get("completedNodes"))
    return {
        **session,
        "session_id": session_id,
        "canvas_id": _clean_text(session.get("canvas_id") or session.get("canvasId")),
        "runner_id": _clean_text(session.get("runner_id") or session.get("runnerId")),
        "target_id": _clean_text(session.get("target_id") or session.get("targetId")),
        "owner_token": _clean_text(session.get("owner_token") or session.get("ownerToken")),
        "status": _clean_text(session.get("status")) or "running",
        "order": order,
        "current_index": min(current_index, len(order)) if order else current_index,
        "active_node_id": _clean_text(session.get("active_node_id") or session.get("activeNodeId")),
        "failed_node_id": _clean_text(session.get("failed_node_id") or session.get("failedNodeId")),
        "completed_nodes": completed,
        "last_error": _clean_text(session.get("last_error") or session.get("lastError")),
        "stop_requested": bool(session.get("stop_requested") or session.get("stopRequested")),
        "retry_state": copy.deepcopy(session.get("retry_state") or session.get("retryState") or {}),
        "created_at": created,
        "updated_at": updated,
    }


def _session_is_active(session):
    return _clean_text(session.get("status")) in ACTIVE_STATUSES and not bool(session.get("stop_requested"))


def _session_is_recent_completed(session, ttl_ms=RECENT_COMPLETED_TTL_MS):
    status = _clean_text(session.get("status"))
    if status not in {"completed", "done"}:
        return False
    updated = int(session.get("updated_at") or 0)
    return bool(updated and now_ms() - updated <= ttl_ms)


def list_sessions(canvas_id="", runner_id="", active_only=False, include_recent_completed=False):
    canvas_id = _clean_text(canvas_id)
    runner_id = _clean_text(runner_id)
    with _LOCK:
        store = _load_store_locked()
        sessions = list(store.get("sessions", {}).values())
    result = []
    for session in sessions:
        if canvas_id and _clean_text(session.get("canvas_id")) != canvas_id:
            continue
        if runner_id and _clean_text(session.get("runner_id")) != runner_id:
            continue
        if active_only and not _session_is_active(session):
            continue
        if include_recent_completed and not (_session_is_active(session) or _session_is_recent_completed(session)):
            continue
        result.append(copy.deepcopy(session))
    return sorted(result, key=lambda item: int(item.get("updated_at") or 0), reverse=True)


def get_session(session_id):
    session_id = _clean_text(session_id)
    if not session_id:
        return None
    with _LOCK:
        store = _load_store_locked()
        session = store.get("sessions", {}).get(session_id)
    return copy.deepcopy(session) if session else None


def find_active_session(canvas_id, runner_id):
    for session in list_sessions(canvas_id=canvas_id, runner_id=runner_id, active_only=True):
        return session
    return None


def start_session(payload):
    payload = payload or {}
    canvas_id = _clean_text(payload.get("canvas_id") or payload.get("canvasId"))
    runner_id = _clean_text(payload.get("runner_id") or payload.get("runnerId"))
    target_id = _clean_text(payload.get("target_id") or payload.get("targetId") or runner_id)
    owner_token = _clean_text(payload.get("owner_token") or payload.get("ownerToken"))
    if not canvas_id or not runner_id:
        raise ValueError("canvas_id and runner_id are required")
    with _LOCK:
        store = _load_store_locked()
        for session in store.get("sessions", {}).values():
            if (
                _clean_text(session.get("canvas_id")) == canvas_id
                and _clean_text(session.get("runner_id")) == runner_id
                and _session_is_active(session)
            ):
                existing_owner = _clean_text(session.get("owner_token") or session.get("ownerToken"))
                if existing_owner and owner_token and existing_owner != owner_token:
                    return copy.deepcopy(session), False
                return copy.deepcopy(session), False
        session_id = _clean_text(payload.get("session_id") or payload.get("sessionId")) or f"batch_{uuid.uuid4().hex}"
        now = now_ms()
        session = normalize_session({
            "session_id": session_id,
            "canvas_id": canvas_id,
            "runner_id": runner_id,
            "target_id": target_id,
            "owner_token": owner_token,
            "status": _clean_text(payload.get("status")) or "running",
            "order": _clean_list(payload.get("order")),
            "current_index": int(payload.get("current_index") or payload.get("currentIndex") or 0),
            "active_node_id": _clean_text(payload.get("active_node_id") or payload.get("activeNodeId")),
            "completed_nodes": _clean_list(payload.get("completed_nodes") or payload.get("completedNodes")),
            "created_at": now,
            "updated_at": now,
            "retry_state": payload.get("retry_state") or payload.get("retryState") or {},
        })
        store.setdefault("sessions", {})[session_id] = session
        _write_store_locked(store)
        return copy.deepcopy(session), True


def update_session(session_id, patch):
    session_id = _clean_text(session_id)
    patch = patch or {}
    if not session_id:
        raise ValueError("session_id is required")
    allowed = {
        "status", "order", "current_index", "active_node_id", "failed_node_id",
        "completed_nodes", "last_error", "stop_requested", "retry_state", "owner_token",
        "runner_id", "target_id", "canvas_id",
    }
    with _LOCK:
        store = _load_store_locked()
        sessions = store.setdefault("sessions", {})
        current = sessions.get(session_id) or {"session_id": session_id, "created_at": now_ms()}
        for key, value in patch.items():
            snake = {
                "currentIndex": "current_index",
                "activeNodeId": "active_node_id",
                "failedNodeId": "failed_node_id",
                "completedNodes": "completed_nodes",
                "lastError": "last_error",
                "stopRequested": "stop_requested",
                "retryState": "retry_state",
                "ownerToken": "owner_token",
                "runnerId": "runner_id",
                "targetId": "target_id",
                "canvasId": "canvas_id",
            }.get(key, key)
            if snake in allowed:
                current[snake] = copy.deepcopy(value)
        current["updated_at"] = now_ms()
        sessions[session_id] = normalize_session(current)
        _write_store_locked(store)
        return copy.deepcopy(sessions[session_id])


def stop_session(session_id="", canvas_id="", runner_id=""):
    session_id = _clean_text(session_id)
    canvas_id = _clean_text(canvas_id)
    runner_id = _clean_text(runner_id)
    with _LOCK:
        store = _load_store_locked()
        sessions = store.setdefault("sessions", {})
        targets = []
        if session_id and session_id in sessions:
            targets.append(session_id)
        else:
            for sid, session in sessions.items():
                if canvas_id and _clean_text(session.get("canvas_id")) != canvas_id:
                    continue
                if runner_id and _clean_text(session.get("runner_id")) != runner_id:
                    continue
                if _session_is_active(session):
                    targets.append(sid)
        stopped = []
        for sid in targets:
            session = sessions.get(sid)
            if not session:
                continue
            session["status"] = "stopped"
            session["stop_requested"] = True
            session["updated_at"] = now_ms()
            sessions[sid] = normalize_session(session)
            stopped.append(copy.deepcopy(sessions[sid]))
        if stopped:
            _write_store_locked(store)
        return stopped
