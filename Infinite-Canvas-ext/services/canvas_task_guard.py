import base64
import copy
import hashlib
import json
import os
import re
import threading
import time
import uuid

import main as upstream


EXT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
EXT_DATA_DIR = os.path.join(EXT_ROOT, "data")
TASK_STORE_PATH = os.path.join(EXT_DATA_DIR, "canvas_task_guard.json")

ACTIVE_TTL_MS = 45 * 60 * 1000
ACTIVE_REUSE_FRESH_MS = 30 * 1000
FINISHED_KEEP_TTL_MS = 24 * 60 * 60 * 1000
FAILED_KEEP_TTL_MS = 10 * 60 * 1000
SUBMIT_RESERVE_TTL_MS = 30 * 1000
MAX_STORE_RECORDS = 2000
# Dedup window for succeeded tasks in a cascade context: if the exact same
# fingerprint (canvas+node+target+ordinal+payload) resubmits within this window
# after a success, treat it as a duplicate cascade re-trigger and return the
# existing record instead of spawning a new task. Real user "regenerate this
# node" clicks are never this close (they take several seconds of UI interaction
# just to reach). This defends against every accidental double-submit path in
# the frontend regardless of which layer caused it.
SUCCEEDED_CASCADE_DEDUP_MS = 90 * 1000

DRY_RUN_ENV = "CANVAS_EXT_DRY_RUN_IMAGE_TASKS"
DRY_RUN_TASK_PREFIX = "canvas_ext_dry_"
DRY_RUN_OUTPUT_PREFIX = "/assets/output/canvas_ext_dry_"

TERMINAL_SUCCEEDED = {"succeeded", "completed", "success"}
TERMINAL_FAILED = {"failed", "error", "cancelled", "canceled"}
ACTIVE_STATUSES = {"queued", "submitting", "running", "processing", "pending", "jimeng_pending"}
LEGACY_VIDEO_PENDING_MAX_AGE_MS = 30 * 60 * 1000

_LOCK = threading.RLock()
_TASKS_BY_ID = {}
_KEY_TO_TASK_ID = {}
# Last observed mtime of the on-disk store. If the file gets touched by
# another process (multi-worker uvicorn, an admin editing the JSON, an
# atomic rename from our own flusher), we reload before the next mutation
# so we don't overwrite fresher state with stale in-memory data. See P0-B2.
_STORE_MTIME_NS: int = 0
_STORE_LOADED = False
# The last mtime we ourselves wrote. If _STORE_MTIME_NS == this, we know
# the on-disk file is our own most recent write and there's nothing to
# re-read. This keeps us out of an infinite re-read loop across our own
# atomic rewrites while still catching foreign edits.
_LAST_SELF_WRITE_MTIME_NS: int = 0
# Deferred flusher: hot paths call mark_dirty(); the actual disk write
# happens on a 1s debounce (or immediately when flush_now() is invoked).
# See _mark_store_dirty / _flush_store_now below. Populated lazily so
# module import stays cheap.
_FLUSHER = None  # type: ignore[assignment]

_TRANSPARENT_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII="
)


def now_ms():
    return int(time.time() * 1000)


def dry_run_enabled():
    return str(os.environ.get(DRY_RUN_ENV) or "").strip().lower() in {"1", "true", "yes", "on"}


def dry_run_png_bytes():
    return _TRANSPARENT_PNG


def is_dry_run_output_path(path):
    text = str(path or "")
    return text.startswith(DRY_RUN_OUTPUT_PREFIX) and text.endswith(".png")


def _current_store_mtime_ns():
    """Return the on-disk mtime of the task-store file (0 if it doesn't exist)."""
    try:
        return os.stat(TASK_STORE_PATH).st_mtime_ns
    except OSError:
        return 0


def _load_store_locked():
    """Load (or reload if the on-disk file changed) the persistent task store.

    Previously this was a "load once, then stay in memory forever" pattern
    gated by a module-level ``_LOADED`` flag. In multi-worker deployments
    (or when the admin edits ``data/canvas_task_guard.json`` by hand) that
    made worker B silently overwrite worker A's committed state. See P0-B2.

    New rule: reload from disk whenever the file has been modified by
    something OTHER than our own last atomic write. In-process mutations
    still stay in memory (we don't reload on every call, only when mtime
    doesn't match our last self-write).
    """
    global _TASKS_BY_ID, _KEY_TO_TASK_ID, _STORE_MTIME_NS, _STORE_LOADED

    current_mtime = _current_store_mtime_ns()
    if _STORE_LOADED and current_mtime == _STORE_MTIME_NS:
        # File hasn't moved since our last observation and we already have
        # something in memory. Fast path: nothing to do.
        return
    if current_mtime and current_mtime == _LAST_SELF_WRITE_MTIME_NS:
        # File on disk matches our own last write. In-memory state is the
        # authoritative live copy; just sync the observation counter so we
        # don't keep re-checking.
        _STORE_MTIME_NS = current_mtime
        return

    try:
        with open(TASK_STORE_PATH, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        tasks = data.get("tasks") if isinstance(data, dict) else []
        if not isinstance(tasks, list):
            tasks = []
    except (FileNotFoundError, ValueError, OSError):
        tasks = []
    _TASKS_BY_ID = {}
    _KEY_TO_TASK_ID = {}
    for item in tasks:
        if not isinstance(item, dict):
            continue
        task_id = str(item.get("task_id") or "").strip()
        key = str(item.get("fingerprint") or "").strip()
        if not task_id:
            continue
        _TASKS_BY_ID[task_id] = item
        if key:
            _KEY_TO_TASK_ID[key] = task_id
    _STORE_MTIME_NS = current_mtime
    _STORE_LOADED = True
    if _prune_locked(write=False):
        # Persist bootstrap cleanup so stale running/reservation records do not
        # return after the next process restart.
        _mark_store_dirty()


def _snapshot_locked():
    """Return a JSON-serializable snapshot of the current store, suitable for
    handoff to the debounced flusher. MUST be called while holding _LOCK."""
    tasks = sorted(
        _TASKS_BY_ID.values(),
        key=lambda item: int(item.get("updated_at") or item.get("created_at") or 0),
        reverse=True,
    )[:MAX_STORE_RECORDS]
    # deepcopy is what makes the handoff safe: the flusher runs off-lock,
    # so we need to hand it a private copy of every task dict.
    return {"version": 1, "tasks": [copy.deepcopy(item) for item in tasks]}


def _ensure_flusher():
    global _FLUSHER
    if _FLUSHER is not None:
        return _FLUSHER
    # Local import to avoid a circular reliance during module load and to keep
    # the atomic_io module optional at import time (if someone strips it, we
    # still start; the flusher just won't be created).
    from services.atomic_io import DebouncedJsonFlusher

    def _locked_snapshot():
        with _LOCK:
            return _snapshot_locked()

    _FLUSHER = DebouncedJsonFlusher(TASK_STORE_PATH, _locked_snapshot, interval=1.0)
    return _FLUSHER


def _mark_store_dirty():
    """Non-blocking. Schedules a debounced flush ~1s later.

    Use this in hot paths (reservation acquire, heartbeat updates) instead
    of the previous ``_write_store_locked`` blocking write. Callers that
    must persist immediately (e.g. reservation_finish + response return)
    should call ``_flush_store_now()`` instead. See P0-C1."""
    _ensure_flusher().mark_dirty()


def _flush_store_now():
    """Block until the current pending write reaches disk. Also updates
    _LAST_SELF_WRITE_MTIME_NS so the next _load_store_locked doesn't
    re-read our own bytes."""
    global _LAST_SELF_WRITE_MTIME_NS, _STORE_MTIME_NS
    _ensure_flusher().flush_now()
    mt = _current_store_mtime_ns()
    if mt:
        _LAST_SELF_WRITE_MTIME_NS = mt
        _STORE_MTIME_NS = mt


def _write_store_locked():
    """Back-compat shim. Behaves like the previous *blocking* write: many
    call sites in this module already call this, and changing every one to
    _mark_store_dirty/_flush_store_now would be a large diff. Instead, this
    now delegates to the flusher: mark_dirty then flush_now in one shot,
    which still coalesces bursts of same-tick writes into a single I/O.
    """
    _mark_store_dirty()
    _flush_store_now()


def _prune_locked(write=True):
    cutoff_active = now_ms() - ACTIVE_TTL_MS
    cutoff_finished = now_ms() - FINISHED_KEEP_TTL_MS
    cutoff_failed = now_ms() - FAILED_KEEP_TTL_MS
    changed = False
    for task_id, item in list(_TASKS_BY_ID.items()):
        updated_at = int(item.get("updated_at") or item.get("created_at") or 0)
        status = normalize_status(item.get("status"))
        should_drop = False
        if status in ACTIVE_STATUSES and updated_at < cutoff_active:
            should_drop = True
        elif status in TERMINAL_FAILED and updated_at < cutoff_failed:
            should_drop = True
        elif status in TERMINAL_SUCCEEDED and updated_at < cutoff_finished:
            should_drop = True
        elif len(_TASKS_BY_ID) > MAX_STORE_RECORDS and updated_at < cutoff_finished:
            should_drop = True
        if should_drop:
            key = str(item.get("fingerprint") or "")
            _TASKS_BY_ID.pop(task_id, None)
            if key and _KEY_TO_TASK_ID.get(key) == task_id:
                _KEY_TO_TASK_ID.pop(key, None)
            changed = True
    if changed and write:
        # Prune is called from _load_store_locked (bootstrap) and periodically;
        # not on a hot request path, so a debounced write is fine here.
        _mark_store_dirty()
    return changed


def initialize():
    """Load and prune the persistent task store during application startup."""
    with _LOCK:
        _load_store_locked()


def normalize_status(value):
    return str(value or "").strip().lower()


def _safe_json_value(value):
    if isinstance(value, dict):
        return {str(k): _safe_json_value(v) for k, v in sorted(value.items(), key=lambda item: str(item[0]))}
    if isinstance(value, list):
        return [_safe_json_value(item) for item in value]
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)


def _payload_dict(payload):
    if isinstance(payload, dict):
        return payload
    if hasattr(payload, "dict"):
        return payload.dict()
    return {}


def _reference_url(ref):
    if isinstance(ref, dict):
        return str(ref.get("url") or ref.get("src") or ref.get("path") or "").strip()
    return str(getattr(ref, "url", "") or "").strip()


def _payload_reference_urls(payload):
    data = _payload_dict(payload)
    refs = data.get("reference_images") or []
    if not isinstance(refs, list):
        refs = []
    return [_reference_url(ref) for ref in refs if _reference_url(ref)]


def request_context_from_headers(headers, referer=""):
    def header(name):
        try:
            return str(headers.get(name) or headers.get(name.lower()) or "").strip()
        except Exception:
            return ""

    canvas_id = header("x-canvas-id")
    if not canvas_id:
        match = re.search(r"[?&]id=([A-Za-z0-9_-]+)", str(referer or ""))
        if match:
            canvas_id = match.group(1)
    output_ids = [
        item.strip()
        for item in re.split(r"[,;\s]+", header("x-canvas-output-ids"))
        if item.strip()
    ]
    return {
        "canvas_id": canvas_id,
        "node_id": header("x-canvas-node-id"),
        "target_id": header("x-canvas-target-id"),
        "output_ids": output_ids,
        "submit_ordinal": header("x-canvas-submit-ordinal") or "1",
        "client_id": header("x-canvas-client-id"),
        "session_id": header("x-canvas-session-id") or header("x-canvas-batch-session-id"),
        "step_id": header("x-canvas-step-id") or header("x-canvas-batch-step") or header("x-canvas-batch-step-id"),
        "batch_runner": header("x-canvas-batch-runner"),
        "batch_runner_id": header("x-canvas-batch-runner-id"),
        "batch_node_id": header("x-canvas-batch-node-id"),
        "batch_output_id": header("x-canvas-batch-output-id"),
        "batch_slot_index": header("x-canvas-batch-slot-index") or header("x-canvas-batch-index"),
        "batch_size": header("x-canvas-batch-size"),
        "batch_attempt": header("x-canvas-batch-attempt"),
    }


def is_guarded_submit_context(context):
    """Return true only for one-click/batch/background-runner submits.

    Manual node generation still sends canvas/node headers so result recovery
    can find the right output, but it must not participate in fingerprint
    reuse. The guard is for accidental duplicate submits from automated
    runners only.
    """
    if not isinstance(context, dict):
        return False
    guarded_fields = (
        "target_id",
        "session_id",
        "step_id",
        "batch_runner",
        "batch_runner_id",
        "batch_node_id",
        "batch_output_id",
        "batch_slot_index",
        "batch_size",
        "batch_attempt",
    )
    return any(str(context.get(name) or "").strip() for name in guarded_fields)


def fingerprint_for(payload, context):
    data = _payload_dict(payload)
    canvas_id = str(context.get("canvas_id") or "").strip()
    node_id = str(context.get("node_id") or "").strip()
    if not canvas_id or not node_id:
        return ""
    normalized = {
        "canvas_id": canvas_id,
        "node_id": node_id,
        "target_id": str(context.get("target_id") or "").strip(),
        "submit_ordinal": str(context.get("submit_ordinal") or "1").strip() or "1",
        "session_id": str(context.get("session_id") or "").strip(),
        "step_id": str(context.get("step_id") or "").strip(),
        "batch_runner": str(context.get("batch_runner") or "").strip(),
        "batch_runner_id": str(context.get("batch_runner_id") or "").strip(),
        "batch_node_id": str(context.get("batch_node_id") or "").strip(),
        "batch_output_id": str(context.get("batch_output_id") or "").strip(),
        "batch_slot_index": str(context.get("batch_slot_index") or "").strip(),
        "batch_size": str(context.get("batch_size") or "").strip(),
        "batch_attempt": str(context.get("batch_attempt") or "").strip(),
        "provider_id": str(data.get("provider_id") or "").strip().lower(),
        "model": str(data.get("model") or "").strip(),
        "size": str(data.get("size") or "").strip(),
        "quality": str(data.get("quality") or "").strip().lower(),
        "prompt": str(data.get("prompt") or ""),
        "reference_images": _payload_reference_urls(data),
    }
    raw = json.dumps(_safe_json_value(normalized), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def dry_run_fingerprint_for(payload, context):
    key = fingerprint_for(payload, context)
    if not key:
        return ""
    return hashlib.sha256(f"dry-run:{key}".encode("utf-8")).hexdigest()


def comfy_fingerprint_for(payload, context):
    """P1-4: fingerprint for /api/canvas-comfy-tasks submits.

    Comfy submits carry a different payload shape (workflow_json + params +
    type) than image tasks, so we normalize on the fields that identify a
    unique job here: canvas/node/target/ordinal + workflow choice + params.
    """
    data = _payload_dict(payload)
    canvas_id = str(context.get("canvas_id") or "").strip()
    node_id = str(context.get("node_id") or "").strip()
    if not canvas_id or not node_id:
        return ""
    params = data.get("params") if isinstance(data.get("params"), (dict, list)) else data.get("params") or {}
    normalized = {
        "kind": "comfy",
        "canvas_id": canvas_id,
        "node_id": node_id,
        "target_id": str(context.get("target_id") or "").strip(),
        "submit_ordinal": str(context.get("submit_ordinal") or "1").strip() or "1",
        "session_id": str(context.get("session_id") or "").strip(),
        "step_id": str(context.get("step_id") or "").strip(),
        "batch_runner": str(context.get("batch_runner") or "").strip(),
        "batch_runner_id": str(context.get("batch_runner_id") or "").strip(),
        "batch_node_id": str(context.get("batch_node_id") or "").strip(),
        "batch_output_id": str(context.get("batch_output_id") or "").strip(),
        "batch_slot_index": str(context.get("batch_slot_index") or "").strip(),
        "batch_size": str(context.get("batch_size") or "").strip(),
        "batch_attempt": str(context.get("batch_attempt") or "").strip(),
        "type": str(data.get("type") or "").strip(),
        "workflow_json": str(data.get("workflow_json") or data.get("workflow_name") or "").strip(),
        "params": _safe_json_value(params),
    }
    raw = json.dumps(_safe_json_value(normalized), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def reserve_or_existing_comfy(payload, context):
    """Same reservation flow as reserve_or_existing but keyed on comfy fingerprint."""
    if not is_guarded_submit_context(context):
        return "", None, False
    key = comfy_fingerprint_for(payload, context)
    if not key:
        return "", None, False
    with _LOCK:
        _load_store_locked()
        existing_id = _KEY_TO_TASK_ID.get(key)
        existing = _TASKS_BY_ID.get(existing_id or "")
        if _task_is_reusable(existing, context):
            return key, copy.deepcopy(existing), False
        if existing_id and existing and not _task_is_reusable(existing, context):
            _KEY_TO_TASK_ID.pop(key, None)
        reservation_id = f"reserve_{uuid.uuid4().hex}"
        item = {
            "task_id": reservation_id,
            "fingerprint": key,
            "status": "submitting",
            "created_at": now_ms(),
            "updated_at": now_ms(),
            "context": copy.deepcopy(context),
            "payload": {
                "kind": "comfy",
                "type": str(_payload_dict(payload).get("type") or ""),
                "workflow_json": str(_payload_dict(payload).get("workflow_json") or ""),
            },
            "reservation": True,
            "kind": "comfy",
        }
        _TASKS_BY_ID[reservation_id] = item
        _KEY_TO_TASK_ID[key] = reservation_id
        # Reservation is a temporary marker (30s TTL). If the server crashes
        # between here and finish_reservation_success, the reservation is
        # legitimately worthless -- so we don't force a synchronous write.
        # The debounced flush (~1s) still covers the "same-tick 100 nodes
        # cascade" case with a single I/O. See P0-C1.
        _mark_store_dirty()
        return key, copy.deepcopy(item), True


def finish_comfy_reservation_success(reservation_id, payload, context, response_data):
    real_task_id = str((response_data or {}).get("task_id") or "").strip()
    if not real_task_id:
        finish_reservation_failed(reservation_id, "missing task_id")
        return None
    key = comfy_fingerprint_for(payload, context)
    with _LOCK:
        _load_store_locked()
        old = _TASKS_BY_ID.pop(reservation_id, None)
        item = {
            "task_id": real_task_id,
            "fingerprint": key,
            "status": normalize_status((response_data or {}).get("status")) or "queued",
            "created_at": int((old or {}).get("created_at") or now_ms()),
            "updated_at": now_ms(),
            "context": copy.deepcopy(context),
            "payload": {
                "kind": "comfy",
                "type": str(_payload_dict(payload).get("type") or ""),
                "workflow_json": str(_payload_dict(payload).get("workflow_json") or ""),
            },
            "kind": "comfy",
        }
        _TASKS_BY_ID[real_task_id] = item
        if key:
            _KEY_TO_TASK_ID[key] = real_task_id
        # Finish path: the real task_id must be on disk before we return the
        # response to the caller, so a subsequent duplicate request or a
        # process restart correctly sees this fingerprint as owned.
        _flush_store_now()
        return copy.deepcopy(item)


def _task_is_reusable(item, incoming_context=None):
    if not item:
        return False
    status = normalize_status(item.get("status"))
    age = now_ms() - int(item.get("updated_at") or item.get("created_at") or 0)
    if status in ACTIVE_STATUSES:
        # Only a freshly observed active task should block a new submit. A stale
        # queued/running record can be a finished task that the guard did not
        # observe, and reusing it would copy the previous image on rerun.
        return age <= ACTIVE_REUSE_FRESH_MS
    if status in TERMINAL_SUCCEEDED:
        # Base rule: a completed task is NOT reusable, because a normal
        # single-node "regenerate" click is an intentional fresh submit.
        #
        # BUT (this is the key defense against the "duplicate cascade submit"
        # problem, see docs/ONE_CLICK_RUN_BUGS.md P0-2): within a one-click-run
        # (target_id present), if the same fingerprint re-appears within
        # SUCCEEDED_CASCADE_DEDUP_MS of a success, that can ONLY be a duplicate
        # from some frontend re-trigger path (the user cannot manually retrigger
        # the same node inside a cascade run this quickly). Return the existing
        # succeeded record so we don't double-bill and don't emit a second image.
        prior_ctx = item.get("context") or {}
        prior_target = str(prior_ctx.get("target_id") or "").strip()
        incoming_target = str((incoming_context or {}).get("target_id") or "").strip()
        if prior_target and incoming_target and prior_target == incoming_target and age <= SUCCEEDED_CASCADE_DEDUP_MS:
            return True
        return False
    if status == "submitting":
        return age <= SUBMIT_RESERVE_TTL_MS
    return False


def reserve_or_existing(payload, context):
    if not is_guarded_submit_context(context):
        return "", None, False
    key = fingerprint_for(payload, context)
    if not key:
        return "", None, False
    with _LOCK:
        _load_store_locked()
        existing_id = _KEY_TO_TASK_ID.get(key)
        existing = _TASKS_BY_ID.get(existing_id or "")
        if existing and existing.get("dry_run"):
            _KEY_TO_TASK_ID.pop(key, None)
            existing = None
        if _task_is_reusable(existing, context):
            return key, copy.deepcopy(existing), False
        if existing_id and existing and not _task_is_reusable(existing, context):
            _KEY_TO_TASK_ID.pop(key, None)
        reservation_id = f"reserve_{uuid.uuid4().hex}"
        item = {
            "task_id": reservation_id,
            "fingerprint": key,
            "status": "submitting",
            "created_at": now_ms(),
            "updated_at": now_ms(),
            "context": copy.deepcopy(context),
            "payload": compact_payload(payload),
            "reservation": True,
        }
        _TASKS_BY_ID[reservation_id] = item
        _KEY_TO_TASK_ID[key] = reservation_id
        # Same reasoning as the comfy reserve path: reservation is short-lived
        # marker, debounced write is acceptable. See P0-C1.
        _mark_store_dirty()
        return key, copy.deepcopy(item), True


def compact_payload(payload):
    data = _payload_dict(payload)
    return {
        "prompt_hash": hashlib.sha256(str(data.get("prompt") or "").encode("utf-8")).hexdigest()[:16],
        "provider_id": str(data.get("provider_id") or ""),
        "model": str(data.get("model") or ""),
        "size": str(data.get("size") or ""),
        "quality": str(data.get("quality") or ""),
        "reference_images": _payload_reference_urls(data),
    }


def waitable_existing_record(key):
    if not key:
        return None
    with _LOCK:
        _load_store_locked()
        task_id = _KEY_TO_TASK_ID.get(key)
        if not task_id:
            return None
        item = _TASKS_BY_ID.get(task_id)
        return copy.deepcopy(item) if item else None


def finish_reservation_success(reservation_id, payload, context, response_data):
    real_task_id = str((response_data or {}).get("task_id") or "").strip()
    if not real_task_id:
        finish_reservation_failed(reservation_id, "missing task_id")
        return None
    key = fingerprint_for(payload, context)
    with _LOCK:
        _load_store_locked()
        old = _TASKS_BY_ID.pop(reservation_id, None)
        item = {
            "task_id": real_task_id,
            "fingerprint": key,
            "status": normalize_status((response_data or {}).get("status")) or "queued",
            "created_at": int((old or {}).get("created_at") or now_ms()),
            "updated_at": now_ms(),
            "context": copy.deepcopy(context),
            "payload": compact_payload(payload),
            "dry_run": False,
        }
        _TASKS_BY_ID[real_task_id] = item
        if key:
            _KEY_TO_TASK_ID[key] = real_task_id
        # See finish_comfy_reservation_success -- same reason: must be on
        # disk before we return the response.
        _flush_store_now()
        return copy.deepcopy(item)


def finish_reservation_failed(reservation_id, error=""):
    with _LOCK:
        _load_store_locked()
        item = _TASKS_BY_ID.pop(reservation_id, None)
        if item:
            key = str(item.get("fingerprint") or "")
            if key and _KEY_TO_TASK_ID.get(key) == reservation_id:
                _KEY_TO_TASK_ID.pop(key, None)
            # Failure path is called from the request try/except (see
            # ext_bootstrap _handle_canvas_image_submit try/finally). Flush
            # synchronously so retries don't hit a still-visible reservation.
            _flush_store_now()


def response_for_existing(item):
    task_id = str((item or {}).get("task_id") or "")
    status = normalize_status((item or {}).get("status")) or "queued"
    if not task_id or task_id.startswith("reserve_"):
        return None
    return {
        "task_id": task_id,
        "status": "queued" if status == "submitting" else status,
        "deduped": True,
        "dry_run": bool((item or {}).get("dry_run")),
    }


def create_dry_run_task(payload, context):
    guarded = is_guarded_submit_context(context)
    key = dry_run_fingerprint_for(payload, context) if guarded else ""
    existing = None
    if key:
        with _LOCK:
            _load_store_locked()
            existing_id = _KEY_TO_TASK_ID.get(key)
            existing = _TASKS_BY_ID.get(existing_id or "")
            if _task_is_reusable(existing, context):
                response = response_for_existing(existing)
                if response:
                    return response
            if existing_id and existing:
                _KEY_TO_TASK_ID.pop(key, None)
    task_id = f"{DRY_RUN_TASK_PREFIX}{uuid.uuid4().hex}"
    image_url = f"{DRY_RUN_OUTPUT_PREFIX}{task_id}.png"
    with _LOCK:
        _load_store_locked()
        item = {
            "task_id": task_id,
            "fingerprint": key,
            "status": "queued",
            "created_at": now_ms(),
            "updated_at": now_ms(),
            "context": copy.deepcopy(context),
            "payload": compact_payload(payload),
            "dry_run": True,
            "poll_count": 0,
            "result": {
                "images": [image_url],
                "image_items": [{"url": image_url, "name": "dry-run.png"}],
                "provider_id": _payload_dict(payload).get("provider_id") or "",
                "model": _payload_dict(payload).get("model") or "",
                "dry_run": True,
            },
        }
        _TASKS_BY_ID[task_id] = item
        if key:
            _KEY_TO_TASK_ID[key] = task_id
        # Dry-run reservation is transient (only alive for the length of the
        # 2-3 polls that follow). Debounce is fine here.
        _mark_store_dirty()
    return {"task_id": task_id, "status": "queued", "dry_run": True}


def dry_run_task_response(task_id):
    with _LOCK:
        _load_store_locked()
        item = _TASKS_BY_ID.get(str(task_id or ""))
        if not item or not item.get("dry_run"):
            return None
        item["poll_count"] = int(item.get("poll_count") or 0) + 1
        item["updated_at"] = now_ms()
        if item["poll_count"] <= 1:
            item["status"] = "running"
            # Non-terminal status update; debounced write.
            _mark_store_dirty()
            return {
                "id": task_id,
                "task_id": task_id,
                "type": "online-image",
                "status": "running",
                "result": None,
                "error": "",
                "dry_run": True,
            }
        item["status"] = "succeeded"
        result = copy.deepcopy(item.get("result") or {})
        # Terminal write MUST hit disk before we tell the client "succeeded",
        # otherwise a restart would let the same dry-run be re-polled.
        _flush_store_now()
    recover_canvas_task_result(task_id, {"status": "succeeded", "result": result})
    return {
        "id": task_id,
        "task_id": task_id,
        "type": "online-image",
        "status": "succeeded",
        "result": result,
        "error": "",
        "dry_run": True,
    }


def update_task_from_response(task_id, response_data):
    task_id = str(task_id or "").strip()
    if not task_id or not isinstance(response_data, dict):
        return
    status = normalize_status(response_data.get("status"))
    with _LOCK:
        _load_store_locked()
        item = _TASKS_BY_ID.get(task_id)
        if not item:
            return
        if status:
            item["status"] = status
        item["updated_at"] = now_ms()
        if response_data.get("result"):
            item["result"] = response_data.get("result")
        if response_data.get("error"):
            item["error"] = response_data.get("error")
        # Called from GET /api/canvas-image-tasks/{id} on every poll while the
        # task is still running. This is the highest-frequency mutation in the
        # entire guard. Debouncing here is where the biggest disk I/O win
        # comes from (see P0-C1).
        if status in TERMINAL_SUCCEEDED or status in TERMINAL_FAILED:
            _flush_store_now()
        else:
            _mark_store_dirty()
    if status in TERMINAL_SUCCEEDED:
        recover_canvas_task_result(task_id, response_data)


def update_task_from_backend(task_id, task_data):
    update_task_from_response(task_id, task_data or {})


def _output_url_value(item):
    if isinstance(item, str):
        return item
    if isinstance(item, dict):
        return str(item.get("url") or item.get("path") or item.get("src") or item.get("uri") or "").strip()
    return ""


def _node_by_id(canvas, node_id):
    for node in canvas.get("nodes", []) or []:
        if isinstance(node, dict) and str(node.get("id") or "") == str(node_id or ""):
            return node
    return None


def _connection_exists(canvas, from_id, to_id):
    for conn in canvas.get("connections", []) or []:
        if str(conn.get("from") or "") == str(from_id or "") and str(conn.get("to") or "") == str(to_id or ""):
            return True
    return False


def _connected_output_ids(canvas, node_id):
    return [
        str(conn.get("to") or "")
        for conn in canvas.get("connections", []) or []
        if str(conn.get("from") or "") == str(node_id or "") and conn.get("to")
    ]


def _ensure_output_node(canvas, node_id, output_ids=None):
    nodes = canvas.setdefault("nodes", [])
    output_ids = [str(item or "") for item in (output_ids or []) if str(item or "")]
    for out_id in output_ids + _connected_output_ids(canvas, node_id):
        node = _node_by_id(canvas, out_id)
        if node and str(node.get("type") or "") == "output":
            return node
    gen = _node_by_id(canvas, node_id)
    out_id = output_ids[0] if output_ids else f"out_{uuid.uuid4().hex[:12]}_{upstream.now_ms()}"
    out = {
        "id": out_id,
        "type": "output",
        "x": float((gen or {}).get("x") or 0) + 460,
        "y": float((gen or {}).get("y") or 0),
        "w": 360,
        "h": 260,
        "images": [],
        "_pending": [],
    }
    nodes.append(out)
    if node_id and not _connection_exists(canvas, node_id, out_id):
        canvas.setdefault("connections", []).append({"from": node_id, "to": out_id})
    return out


def _append_unique_output_images(out, images, task_id, context):
    existing = {_output_url_value(item) for item in out.get("images", []) or []}
    added = []
    for url in images:
        url = str(url or "").strip()
        if not url or url in existing:
            continue
        item = {
            "url": url,
            "viewed": False,
            "recovered": True,
            "canvasTaskId": task_id,
            "run": {
                "node": {"id": str(context.get("node_id") or "")},
                "request": {"task_id": task_id},
            },
        }
        out.setdefault("images", []).append(item)
        existing.add(url)
        added.append(url)
    return added


def recover_canvas_task_result(task_id, task_data):
    task_id = str(task_id or "").strip()
    result = (task_data or {}).get("result") if isinstance(task_data, dict) else {}
    if not isinstance(result, dict):
        result = {}
    images = [str(item or "").strip() for item in (result.get("images") or []) if str(item or "").strip()]
    if not task_id or not images:
        return False
    with _LOCK:
        _load_store_locked()
        record = copy.deepcopy(_TASKS_BY_ID.get(task_id) or {})
    context = record.get("context") if isinstance(record.get("context"), dict) else {}
    canvas_id = str(context.get("canvas_id") or "").strip()
    node_id = str(context.get("node_id") or "").strip()
    if not canvas_id or not node_id:
        return False
    try:
        canvas = upstream.load_canvas(canvas_id)
    except Exception:
        return False
    out = _ensure_output_node(canvas, node_id, context.get("output_ids") or [])
    out["_pending"] = [
        pending for pending in (out.get("_pending") or [])
        if str((pending or {}).get("canvasTaskId") or "") != task_id
    ]
    added = _append_unique_output_images(out, images, task_id, context)
    gen = _node_by_id(canvas, node_id)
    if gen:
        existing_generated = {_output_url_value(item) for item in (gen.get("generatedOutputs") or [])}
        for url in added:
            if url not in existing_generated:
                gen.setdefault("generatedOutputs", []).append(url)
                existing_generated.add(url)
        gen["runStatus"] = "done"
        gen["runError"] = ""
        gen["running"] = False
    if not added:
        return False
    logs = canvas.setdefault("logs", [])
    existing_log_urls = set()
    for log in logs:
        if not isinstance(log, dict):
            continue
        for url in log.get("outputs") or []:
            existing_log_urls.add(url)
    new_log_outputs = [url for url in added if url not in existing_log_urls]
    if new_log_outputs:
        logs.append({
            "id": f"canvas_ext_recover_{uuid.uuid4().hex[:10]}",
            "timestamp": upstream.now_ms(),
            "outputs": new_log_outputs,
            "run": {"node": {"id": node_id}, "request": {"task_id": task_id}},
            "recovered": True,
        })
        canvas["logs"] = logs[-500:]
    reconcile_canvas_runtime_state(canvas)
    try:
        upstream.save_canvas(canvas)
        return True
    except Exception:
        return False


def _merge_output_node(current_node, incoming_node, deleted_urls=None):
    changed = False
    deleted_urls = deleted_urls or set()
    existing_urls = {_output_url_value(item) for item in current_node.get("images", []) or []}
    for item in incoming_node.get("images", []) or []:
        url = _output_url_value(item)
        if url and not _output_was_explicitly_deleted(deleted_urls, current_node.get("id"), url) and url not in existing_urls:
            current_node.setdefault("images", []).append(copy.deepcopy(item))
            existing_urls.add(url)
            changed = True
    existing_pending = {
        str((item or {}).get("canvasTaskId") or (item or {}).get("id") or "")
        for item in current_node.get("_pending", []) or []
        if isinstance(item, dict)
    }
    for item in incoming_node.get("_pending", []) or []:
        if not isinstance(item, dict):
            continue
        key = str(item.get("canvasTaskId") or item.get("id") or "")
        if key and key not in existing_pending:
            current_node.setdefault("_pending", []).append(copy.deepcopy(item))
            existing_pending.add(key)
            changed = True
    return changed


def _merge_generator_node(current_node, incoming_node, deleted_urls=None):
    changed = False
    deleted_urls = deleted_urls or set()
    existing = {_output_url_value(item) for item in (current_node.get("generatedOutputs") or [])}
    for item in incoming_node.get("generatedOutputs") or []:
        url = _output_url_value(item)
        if url and not _output_was_explicitly_deleted(deleted_urls, current_node.get("id"), url) and url not in existing:
            current_node.setdefault("generatedOutputs", []).append(copy.deepcopy(item))
            existing.add(url)
            changed = True
    for key in ("runStatus", "runError", "running", "_cascadeIdx", "_cascadeFailed"):
        if key in incoming_node and incoming_node.get(key) != current_node.get(key):
            current_node[key] = copy.deepcopy(incoming_node.get(key))
            changed = True
    return changed


def _merge_connections(current, incoming):
    changed = False
    current.setdefault("connections", [])
    seen = {
        (str(conn.get("from") or ""), str(conn.get("to") or ""))
        for conn in current.get("connections", []) or []
        if isinstance(conn, dict)
    }
    current_node_ids = {
        str(node.get("id") or "")
        for node in current.get("nodes", []) or []
        if isinstance(node, dict)
    }
    for conn in incoming.get("connections", []) or []:
        if not isinstance(conn, dict):
            continue
        key = (str(conn.get("from") or ""), str(conn.get("to") or ""))
        if not key[0] or not key[1] or key in seen:
            continue
        if key[0] in current_node_ids and key[1] in current_node_ids:
            current["connections"].append(copy.deepcopy(conn))
            seen.add(key)
            changed = True
    return changed


# P0-4: statuses that indicate the run has ended. Once a target's cascade_resume
# reaches one of these, a merge coming from a stale iframe / tab that still has
# a running/waiting_pending state for the SAME session must not resurrect it.
_TERMINAL_CASCADE_STATUSES = {"stopped", "done", "completed", "cancelled", "canceled"}
_ACTIVE_CASCADE_STATUSES = {"running", "waiting_pending"}
# 5 minutes covers any realistic in-flight save conflict window; after that the
# tombstone is effectively expired and the user can genuinely start a new run.
_STOP_TOMBSTONE_TTL_MS = 5 * 60 * 1000
# Completed tombstones are shown in the UI for only ~2 minutes, but they also
# protect saves from stale tabs/iframes that still carry a running checkpoint.
# Keep them longer in persisted settings; the list route applies its own short
# display TTL.
_COMPLETED_TOMBSTONE_KEEP_MS = 24 * 60 * 60 * 1000


def _cascade_status(value):
    return str(value or "").strip().lower()


def _cascade_session_id(value):
    if not isinstance(value, dict):
        return ""
    return str(value.get("session_id") or value.get("sessionId") or "").strip()


def _merge_workflow_stop_tombstones(cur_settings, inc_settings):
    """Merge canvas_ext_workflow_stop tombstones so a stop written by any tab
    is visible to every later merge. Keeps the newest stoppedAt per targetId."""
    inc = inc_settings.get("canvas_ext_workflow_stop")
    if not isinstance(inc, dict):
        cur = cur_settings.get("canvas_ext_workflow_stop")
        if not isinstance(cur, dict):
            return False
        changed = False
        now = now_ms()
        for target_key in list(cur.keys()):
            entry = cur.get(target_key)
            if not isinstance(entry, dict):
                cur.pop(target_key, None)
                changed = True
                continue
            try:
                stopped = int(entry.get("stoppedAt") or 0)
            except (TypeError, ValueError):
                stopped = 0
            if entry.get("clearedAt") or entry.get("cleared_at"):
                cur.pop(target_key, None)
                changed = True
                continue
            if stopped and now - stopped > _STOP_TOMBSTONE_TTL_MS:
                cur.pop(target_key, None)
                changed = True
        if not cur:
            cur_settings.pop("canvas_ext_workflow_stop", None)
        return changed
    cur = cur_settings.setdefault("canvas_ext_workflow_stop", {})
    if not isinstance(cur, dict):
        cur = {}
        cur_settings["canvas_ext_workflow_stop"] = cur
    changed = False
    now = now_ms()
    for target_id, entry in inc.items():
        if not isinstance(entry, dict):
            continue
        target_key = str(target_id or "")
        if not target_key:
            continue
        existing = cur.get(target_key) if isinstance(cur.get(target_key), dict) else None
        try:
            entry_cleared = int(entry.get("clearedAt") or entry.get("cleared_at") or 0)
        except (TypeError, ValueError):
            entry_cleared = 0
        try:
            existing_stopped_for_clear = int((existing or {}).get("stoppedAt") or 0) if existing else 0
        except (TypeError, ValueError):
            existing_stopped_for_clear = 0
        if entry_cleared and (not existing or entry_cleared >= existing_stopped_for_clear):
            if target_key in cur:
                cur.pop(target_key, None)
                changed = True
            continue
        try:
            entry_stopped = int(entry.get("stoppedAt") or 0)
        except (TypeError, ValueError):
            entry_stopped = 0
        try:
            existing_stopped = int((existing or {}).get("stoppedAt") or 0) if existing else 0
        except (TypeError, ValueError):
            existing_stopped = 0
        # Skip already-expired incoming entries
        if entry_stopped and now - entry_stopped > _STOP_TOMBSTONE_TTL_MS:
            continue
        if not existing or entry_stopped >= existing_stopped:
            cur[target_key] = copy.deepcopy(entry)
            changed = True
    # Opportunistic cleanup of expired entries
    for target_key in list(cur.keys()):
        entry = cur.get(target_key)
        if not isinstance(entry, dict):
            cur.pop(target_key, None)
            changed = True
            continue
        try:
            stopped = int(entry.get("stoppedAt") or 0)
        except (TypeError, ValueError):
            stopped = 0
        if entry.get("clearedAt") or entry.get("cleared_at"):
            cur.pop(target_key, None)
            changed = True
            continue
        if stopped and now - stopped > _STOP_TOMBSTONE_TTL_MS:
            cur.pop(target_key, None)
            changed = True
    if not cur:
        cur_settings.pop("canvas_ext_workflow_stop", None)
    return changed


def _merge_workflow_completed_tombstones(cur_settings, inc_settings):
    """Merge canvas_ext_workflow_completed tombstones with newest-wins per target
    and drop entries older than TTL. Drives the list-page green-check badge."""
    inc = inc_settings.get("canvas_ext_workflow_completed")
    if not isinstance(inc, dict):
        # Even without incoming, opportunistically GC any expired current entries.
        cur = cur_settings.get("canvas_ext_workflow_completed")
        if not isinstance(cur, dict):
            return False
        changed = False
        now = now_ms()
        for target_key in list(cur.keys()):
            entry = cur.get(target_key)
            if not isinstance(entry, dict):
                cur.pop(target_key, None)
                changed = True
                continue
            try:
                at = int(entry.get("completedAt") or 0)
            except (TypeError, ValueError):
                at = 0
            if at and now - at > _COMPLETED_TOMBSTONE_KEEP_MS:
                cur.pop(target_key, None)
                changed = True
        if not cur:
            cur_settings.pop("canvas_ext_workflow_completed", None)
        return changed
    cur = cur_settings.setdefault("canvas_ext_workflow_completed", {})
    if not isinstance(cur, dict):
        cur = {}
        cur_settings["canvas_ext_workflow_completed"] = cur
    changed = False
    now = now_ms()
    for target_id, entry in inc.items():
        if not isinstance(entry, dict):
            continue
        target_key = str(target_id or "")
        if not target_key:
            continue
        try:
            inc_at = int(entry.get("completedAt") or 0)
        except (TypeError, ValueError):
            inc_at = 0
        if inc_at and now - inc_at > _COMPLETED_TOMBSTONE_KEEP_MS:
            continue
        existing = cur.get(target_key) if isinstance(cur.get(target_key), dict) else None
        try:
            existing_at = int((existing or {}).get("completedAt") or 0) if existing else 0
        except (TypeError, ValueError):
            existing_at = 0
        if not existing or inc_at >= existing_at:
            cur[target_key] = copy.deepcopy(entry)
            stops = cur_settings.get("canvas_ext_workflow_stop")
            if isinstance(stops, dict) and target_key in stops:
                stops.pop(target_key, None)
                if not stops:
                    cur_settings.pop("canvas_ext_workflow_stop", None)
            changed = True
    for target_key in list(cur.keys()):
        entry = cur.get(target_key)
        if not isinstance(entry, dict):
            cur.pop(target_key, None)
            changed = True
            continue
        try:
            at = int(entry.get("completedAt") or 0)
        except (TypeError, ValueError):
            at = 0
        if at and now - at > _COMPLETED_TOMBSTONE_KEEP_MS:
            cur.pop(target_key, None)
            changed = True
    if not cur:
        cur_settings.pop("canvas_ext_workflow_completed", None)
    return changed


def _tombstone_blocks_incoming(cur_settings, incoming_cascade_resume):
    """Return True if a stop-tombstone forbids reviving this incoming cascade.

    The rules (P0-4):
      1) If incoming.status is terminal, never block (letting stopped/done win
         is what we want).
      2) If there is a fresh tombstone for the same target_id:
           - block if the tombstone matches session_id (this is the run that
             was explicitly stopped)
           - or block if the tombstone has no session_id (legacy stop, still
             within TTL, and incoming is active)
           - allow if session_id differs (this is a genuine new run started
             after the stop)
      3) Otherwise allow (falls back to the updated_at rule).
    """
    if not isinstance(incoming_cascade_resume, dict):
        return False
    status = _cascade_status(incoming_cascade_resume.get("status"))
    if status not in _ACTIVE_CASCADE_STATUSES:
        return False
    target_id = str(
        incoming_cascade_resume.get("target_id")
        or incoming_cascade_resume.get("targetId")
        or ""
    ).strip()
    if not target_id:
        return False
    tombs = cur_settings.get("canvas_ext_workflow_stop")
    if not isinstance(tombs, dict):
        return False
    entry = tombs.get(target_id)
    if not isinstance(entry, dict):
        return False
    try:
        stopped_at = int(entry.get("stoppedAt") or 0)
    except (TypeError, ValueError):
        stopped_at = 0
    if not stopped_at or now_ms() - stopped_at > _STOP_TOMBSTONE_TTL_MS:
        return False
    tomb_session = str(entry.get("session_id") or entry.get("sessionId") or "").strip()
    inc_session = _cascade_session_id(incoming_cascade_resume)
    if not tomb_session:
        # Legacy stop without session_id: block any active resurrection during TTL.
        return True
    if not inc_session:
        # Legacy incoming without session_id: same conservative block.
        return True
    return tomb_session == inc_session


def _completed_tombstone_blocks_incoming(cur_settings, incoming_cascade_resume):
    """Return True when a completed run would be revived by stale active state."""
    if not isinstance(incoming_cascade_resume, dict):
        return False
    status = _cascade_status(incoming_cascade_resume.get("status"))
    if status not in _ACTIVE_CASCADE_STATUSES:
        return False
    target_id = str(
        incoming_cascade_resume.get("target_id")
        or incoming_cascade_resume.get("targetId")
        or ""
    ).strip()
    if not target_id:
        return False
    completed = cur_settings.get("canvas_ext_workflow_completed")
    if not isinstance(completed, dict):
        return False
    entry = completed.get(target_id)
    if not isinstance(entry, dict):
        return False
    try:
        completed_at = int(entry.get("completedAt") or 0)
    except (TypeError, ValueError):
        completed_at = 0
    if completed_at and now_ms() - completed_at > _COMPLETED_TOMBSTONE_KEEP_MS:
        return False
    tomb_session = str(entry.get("session_id") or entry.get("sessionId") or "").strip()
    inc_session = _cascade_session_id(incoming_cascade_resume)
    if not tomb_session:
        return True
    if not inc_session:
        return True
    return tomb_session == inc_session


def _same_cascade_target(left, right):
    if not isinstance(left, dict) or not isinstance(right, dict):
        return False
    return str(left.get("target_id") or left.get("targetId") or "").strip() == str(
        right.get("target_id") or right.get("targetId") or ""
    ).strip()


def _same_cascade_session(left, right):
    left_session = _cascade_session_id(left)
    right_session = _cascade_session_id(right)
    return bool(left_session and right_session and left_session == right_session)


# Keys that participate in the merge logic BUT are handled by dedicated
# functions (tombstones with TTL/session logic). Skipped by the generic
# fallback merger so we don't overwrite the results those functions produced.
_OUTPUT_DELETE_TOMBSTONE_KEY = "canvas_ext_output_delete_tombstones"
_OUTPUT_DELETE_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000
_TOMBSTONE_SETTINGS_KEYS = (
    "canvas_ext_workflow_stop",
    "canvas_ext_workflow_completed",
    _OUTPUT_DELETE_TOMBSTONE_KEY,
)


def _merge_settings(current, incoming):
    """Merge ``incoming.settings`` into ``current.settings``.

    P0-B4 fix: previously this only touched a hard-coded whitelist of keys
    (``cascade_resume``, ``canvas_ext_retry_state``) and dropped every other
    incoming setting on the floor. That meant new features like the
    completed-tombstone (added later) had to be explicitly patched in AND
    any user-defined ``settings.custom_*`` were silently lost across saves.

    New behavior:
      - Tombstones (stop + completed) are merged first via their dedicated
        helpers because they have their own per-target/TTL rules.
      - ``cascade_resume`` keeps its session-id + status-priority protection.
      - ``canvas_ext_retry_state`` keeps newest-updated_at wins.
      - EVERY OTHER incoming key is merged by newest-wins if it has an
        ``updated_at``/``updatedAt``, else the incoming value wins outright
        (matches the "newest client save is the truth" contract that unknown
        settings implicitly rely on).
    """
    changed = False
    cur_settings = current.setdefault("settings", {})
    inc_settings = incoming.get("settings") if isinstance(incoming.get("settings"), dict) else {}
    if not isinstance(inc_settings, dict):
        return False

    # Merge stop tombstones first so subsequent cascade_resume merging can see
    # the freshest evidence.
    changed = _merge_workflow_stop_tombstones(cur_settings, inc_settings) or changed
    changed = _merge_workflow_completed_tombstones(cur_settings, inc_settings) or changed
    changed = _merge_output_delete_tombstones(cur_settings, inc_settings) or changed

    for key, inc in inc_settings.items():
        if key in _TOMBSTONE_SETTINGS_KEYS:
            # Already merged above; skip the generic fallback so we don't
            # accidentally re-overwrite the TTL-filtered result.
            continue

        cur = cur_settings.get(key)

        if key == "cascade_resume" and isinstance(inc, dict):
            # Rule A: tombstone block (P0-4).
            if _tombstone_blocks_incoming(cur_settings, inc) or _completed_tombstone_blocks_incoming(cur_settings, inc):
                if isinstance(cur, dict) and _same_cascade_target(cur, inc):
                    cur_settings.pop("cascade_resume", None)
                    changed = True
                continue
            # Rule B: same session -- terminal beats active regardless of
            # updated_at ordering.
            if isinstance(cur, dict):
                cur_session = _cascade_session_id(cur)
                inc_session = _cascade_session_id(inc)
                cur_status = _cascade_status(cur.get("status"))
                inc_status = _cascade_status(inc.get("status"))
                if cur_session and cur_session == inc_session:
                    if cur_status in _TERMINAL_CASCADE_STATUSES and inc_status in _ACTIVE_CASCADE_STATUSES:
                        continue
                    if inc_status in _TERMINAL_CASCADE_STATUSES and cur_status in _ACTIVE_CASCADE_STATUSES:
                        cur_settings[key] = copy.deepcopy(inc)
                        changed = True
                        continue

        # Generic newest-wins for dicts with updated_at, else incoming wins.
        if isinstance(inc, dict) and isinstance(cur, dict):
            try:
                inc_updated = int(inc.get("updated_at") or inc.get("updatedAt") or 0)
            except (TypeError, ValueError):
                inc_updated = 0
            try:
                cur_updated = int(cur.get("updated_at") or cur.get("updatedAt") or 0)
            except (TypeError, ValueError):
                cur_updated = 0
            if inc_updated >= cur_updated:
                cur_settings[key] = copy.deepcopy(inc)
                changed = True
            continue

        # Non-dict incoming, or no current value: just take it. Explicit None
        # can be used by the client to delete an existing key.
        if inc is None:
            if key in cur_settings:
                cur_settings.pop(key, None)
                changed = True
            continue
        cur_settings[key] = copy.deepcopy(inc)
        changed = True

    return changed


def _merge_logs(current, incoming):
    changed = False
    current.setdefault("logs", [])
    seen = set()
    for log in current.get("logs", []) or []:
        if not isinstance(log, dict):
            continue
        seen.add(json.dumps(_safe_json_value({
            "outputs": log.get("outputs") or [],
            "error": log.get("error") or "",
            "timestamp": log.get("timestamp") or log.get("created_at") or 0,
        }), ensure_ascii=False, sort_keys=True))
    for log in incoming.get("logs", []) or []:
        if not isinstance(log, dict):
            continue
        key = json.dumps(_safe_json_value({
            "outputs": log.get("outputs") or [],
            "error": log.get("error") or "",
            "timestamp": log.get("timestamp") or log.get("created_at") or 0,
        }), ensure_ascii=False, sort_keys=True)
        if key not in seen:
            current["logs"].append(copy.deepcopy(log))
            seen.add(key)
            changed = True
    current["logs"] = current.get("logs", [])[-500:]
    return changed


_RUNTIME_SETTINGS_KEYS = {
    "cascade_resume",
    "canvas_ext_retry_state",
    "canvas_ext_workflow_stop",
    "canvas_ext_workflow_completed",
    "canvas_ext_batch_runner",
    "selected_output_result_keys",
    "selectedOutputResultKeys",
    _OUTPUT_DELETE_TOMBSTONE_KEY,
}


def _task_status(task_id):
    task_id = str(task_id or "").strip()
    if not task_id:
        return ""
    with _LOCK:
        _load_store_locked()
        item = _TASKS_BY_ID.get(task_id) or {}
        status = normalize_status(item.get("status"))
    if status:
        return status
    try:
        from services import canvas_video_task_service

        return canvas_video_task_service.task_status(task_id)
    except Exception:
        return ""


def _pending_is_still_runtime(pending):
    if not isinstance(pending, dict):
        return False
    canvas_task_id = str(pending.get("canvasTaskId") or pending.get("task_id") or "").strip()
    if str(pending.get("canvasTaskType") or "") == "video" and not canvas_task_id:
        try:
            started_at = int(pending.get("startedAt") or pending.get("createdAt") or 0)
        except (TypeError, ValueError):
            started_at = 0
        if started_at and now_ms() - started_at > LEGACY_VIDEO_PENDING_MAX_AGE_MS:
            return False
    task_id = canvas_task_id or str(pending.get("id") or "").strip()
    if not task_id:
        return True
    status = _task_status(task_id)
    if not status:
        return True
    return status in ACTIVE_STATUSES or status == "submitting"


def _safe_int(value, default=0):
    try:
        return int(value or default)
    except (TypeError, ValueError):
        return default


def _normalized_output_delete_tombstones(value):
    """Return the newest, non-expired deletion marker for each output URL."""
    if not isinstance(value, list):
        return []
    now = now_ms()
    by_key = {}
    for item in value:
        if not isinstance(item, dict):
            continue
        url = _output_url_value(item)
        if not url:
            continue
        deleted_at = _safe_int(item.get("deleted_at") or item.get("deletedAt"), now)
        if deleted_at > 0 and now - deleted_at > _OUTPUT_DELETE_TOMBSTONE_TTL_MS:
            continue
        marker = {
            "node_id": str(item.get("node_id") or item.get("nodeId") or ""),
            "url": url,
            "deleted_at": deleted_at,
        }
        key = (marker["node_id"], url)
        existing = by_key.get(key)
        if existing is None or marker["deleted_at"] >= existing["deleted_at"]:
            by_key[key] = marker
    return sorted(by_key.values(), key=lambda item: (item["deleted_at"], item["node_id"], item["url"]))


def _merge_output_delete_tombstones(current_settings, incoming_settings):
    current = _normalized_output_delete_tombstones(current_settings.get(_OUTPUT_DELETE_TOMBSTONE_KEY))
    incoming = _normalized_output_delete_tombstones(incoming_settings.get(_OUTPUT_DELETE_TOMBSTONE_KEY))
    merged = _normalized_output_delete_tombstones(current + incoming)
    if merged == current:
        return False
    if merged:
        current_settings[_OUTPUT_DELETE_TOMBSTONE_KEY] = merged
    else:
        current_settings.pop(_OUTPUT_DELETE_TOMBSTONE_KEY, None)
    return True


def _deleted_output_urls(settings):
    return {
        (str(item.get("node_id") or "").strip(), str(item.get("url") or "").strip())
        for item in _normalized_output_delete_tombstones(
            (settings or {}).get(_OUTPUT_DELETE_TOMBSTONE_KEY)
        )
        if str(item.get("url") or "").strip()
    }


def _output_was_explicitly_deleted(deleted_outputs, node_id, url):
    clean_url = str(url or "").strip()
    clean_node_id = str(node_id or "").strip()
    return bool(clean_url and ((clean_node_id, clean_url) in deleted_outputs or ("", clean_url) in deleted_outputs))


def _remove_deleted_output_urls(canvas, deleted_outputs):
    """Remove explicitly deleted URLs from every persisted output field."""
    if not deleted_outputs:
        return False
    changed = False
    for node in canvas.get("nodes", []) or []:
        if not isinstance(node, dict):
            continue
        node_id = str(node.get("id") or "")
        if isinstance(node.get("images"), list):
            images = [
                item for item in node["images"]
                if not _output_was_explicitly_deleted(deleted_outputs, node_id, _output_url_value(item))
            ]
            if images != node["images"]:
                node["images"] = images
                changed = True
        if isinstance(node.get("generatedOutputs"), list):
            outputs = [
                item for item in node["generatedOutputs"]
                if not _output_was_explicitly_deleted(deleted_outputs, node_id, _output_url_value(item))
            ]
            if outputs != node["generatedOutputs"]:
                node["generatedOutputs"] = outputs
                changed = True
        comparisons = node.get("imageComparisons")
        if isinstance(comparisons, dict):
            filtered = {
                key: value
                for key, value in comparisons.items()
                if not _output_was_explicitly_deleted(deleted_outputs, node_id, key)
                and not _output_was_explicitly_deleted(deleted_outputs, node_id, _output_url_value(value))
            }
            if filtered != comparisons:
                node["imageComparisons"] = filtered
                changed = True
    return changed


def _cascade_target_id(state):
    if not isinstance(state, dict):
        return ""
    return str(state.get("target_id") or state.get("targetId") or "").strip()


def _node_output_urls(node):
    urls = []
    if not isinstance(node, dict):
        return urls
    for key in ("images", "generatedOutputs", "outputs"):
        value = node.get(key)
        if isinstance(value, list):
            for item in value:
                url = _output_url_value(item)
                if url:
                    urls.append(url)
    return urls


def _node_has_completed_output(canvas, node_id, node_map=None, baseline_urls=None):
    node_id = str(node_id or "").strip()
    if not node_id:
        return False
    baseline_urls = {str(item or "").strip() for item in (baseline_urls or set()) if str(item or "").strip()}

    def has_usable_url(items):
        urls = [url for url in items if url]
        if not urls:
            return False
        if not baseline_urls:
            return True
        return any(url not in baseline_urls for url in urls)

    node_map = node_map or {
        str(node.get("id") or ""): node
        for node in canvas.get("nodes", []) or []
        if isinstance(node, dict)
    }
    node = node_map.get(node_id)
    if has_usable_url(_node_output_urls(node)):
        return True
    output_ids = _connected_output_ids(canvas, node_id)
    for output_id in output_ids:
        out = node_map.get(output_id)
        if isinstance(out, dict) and str(out.get("type") or "") == "output" and has_usable_url(_node_output_urls(out)):
            return True
    return False


def _pending_count_for_target(canvas, target_id):
    target_id = str(target_id or "").strip()
    if not target_id:
        return 0
    count = 0
    for node in canvas.get("nodes", []) or []:
        if not isinstance(node, dict) or str(node.get("type") or "") != "output":
            continue
        for pending in node.get("_pending", []) or []:
            if not isinstance(pending, dict):
                continue
            if str(pending.get("cascadeTargetId") or pending.get("target_id") or "") != target_id:
                continue
            if _pending_is_still_runtime(pending):
                count += 1
    return count


def _active_task_count_for_target(canvas_id, target_id):
    canvas_id = str(canvas_id or "").strip()
    target_id = str(target_id or "").strip()
    if not canvas_id or not target_id:
        return 0
    cutoff = now_ms() - ACTIVE_TTL_MS
    count = 0
    with _LOCK:
        _load_store_locked()
        for item in _TASKS_BY_ID.values():
            if not isinstance(item, dict):
                continue
            status = normalize_status(item.get("status"))
            if status not in ACTIVE_STATUSES and status != "submitting":
                continue
            updated_at = _safe_int(item.get("updated_at") or item.get("created_at"), 0)
            if updated_at and updated_at < cutoff:
                continue
            context = item.get("context") if isinstance(item.get("context"), dict) else {}
            if str(context.get("canvas_id") or "").strip() != canvas_id:
                continue
            if str(context.get("target_id") or "").strip() != target_id:
                continue
            count += 1
    return count


def _single_pass_cascade(state):
    if not isinstance(state, dict):
        return False
    if state.get("loop"):
        return False
    return _safe_int(state.get("total_rounds") or state.get("totalRounds") or 1, 1) <= 1


def _cascade_order(state):
    if not isinstance(state, dict) or not isinstance(state.get("order"), list):
        return []
    return [str(item or "").strip() for item in state.get("order") or [] if str(item or "").strip()]


def _cascade_all_order_nodes_completed(canvas, state):
    if not isinstance(canvas, dict) or not isinstance(state, dict):
        return False
    status = _cascade_status(state.get("status"))
    if status not in _ACTIVE_CASCADE_STATUSES:
        return False
    if not _single_pass_cascade(state):
        return False
    target_id = _cascade_target_id(state)
    if _pending_count_for_target(canvas, target_id):
        return False
    if _active_task_count_for_target(canvas.get("id"), target_id):
        return False
    order = _cascade_order(state)
    if not order:
        return False
    baseline = state.get("output_baseline") if isinstance(state.get("output_baseline"), dict) else {}
    node_map = {
        str(node.get("id") or ""): node
        for node in canvas.get("nodes", []) or []
        if isinstance(node, dict)
    }
    return all(
        _node_has_completed_output(
            canvas,
            node_id,
            node_map,
            baseline_urls=baseline.get(node_id) if isinstance(baseline.get(node_id), list) else None,
        )
        for node_id in order
    )


def _ensure_completed_tombstone(settings, canvas_id, state):
    if not isinstance(settings, dict) or not isinstance(state, dict):
        return False
    target_id = _cascade_target_id(state)
    if not target_id:
        return False
    completed = settings.setdefault("canvas_ext_workflow_completed", {})
    if not isinstance(completed, dict):
        completed = {}
        settings["canvas_ext_workflow_completed"] = completed
    session_id = _cascade_session_id(state)
    now = now_ms()
    existing = completed.get(target_id) if isinstance(completed.get(target_id), dict) else {}
    existing_at = _safe_int((existing or {}).get("completedAt"), 0)
    if existing_at >= now and str((existing or {}).get("session_id") or (existing or {}).get("sessionId") or "") == session_id:
        return False
    completed[target_id] = {
        "canvasId": str(canvas_id or ""),
        "targetId": target_id,
        "session_id": session_id,
        "completedAt": max(now, existing_at),
    }
    return True


def _prune_foreign_workflow_tombstones(settings, canvas_id):
    if not isinstance(settings, dict):
        return False
    canvas_id = str(canvas_id or "").strip()
    if not canvas_id:
        return False
    changed = False
    for key in ("canvas_ext_workflow_completed", "canvas_ext_workflow_stop"):
        store = settings.get(key)
        if not isinstance(store, dict):
            continue
        for target_id in list(store.keys()):
            entry = store.get(target_id)
            if not isinstance(entry, dict):
                continue
            entry_canvas_id = str(entry.get("canvasId") or entry.get("canvas_id") or "").strip()
            if entry_canvas_id and entry_canvas_id != canvas_id:
                store.pop(target_id, None)
                changed = True
        if not store:
            settings.pop(key, None)
            changed = True
    return changed


def reconcile_canvas_runtime_state(canvas):
    """Remove stale active workflow state that no longer matches canvas outputs."""
    if not isinstance(canvas, dict):
        return False
    settings = canvas.get("settings")
    if not isinstance(settings, dict):
        return False
    changed = _prune_foreign_workflow_tombstones(settings, canvas.get("id"))
    changed = _merge_workflow_stop_tombstones(settings, {}) or changed
    state = settings.get("cascade_resume")
    if not isinstance(state, dict):
        return _merge_workflow_completed_tombstones(settings, {}) or changed
    status = _cascade_status(state.get("status"))
    if status not in _ACTIVE_CASCADE_STATUSES:
        return _merge_workflow_completed_tombstones(settings, {}) or changed
    completed_blocked = _completed_tombstone_blocks_incoming(settings, state)
    outputs_completed = _cascade_all_order_nodes_completed(canvas, state)
    changed = _merge_workflow_completed_tombstones(settings, {}) or changed
    if completed_blocked or outputs_completed:
        settings.pop("cascade_resume", None)
        changed = True
        if outputs_completed:
            changed = _ensure_completed_tombstone(settings, canvas.get("id"), state) or changed
    return changed


def normalize_canvas_runtime_state(canvas_id):
    canvas_id = str(canvas_id or "").strip()
    if not canvas_id:
        return None
    try:
        canvas = upstream.load_canvas(canvas_id)
    except Exception:
        return None
    if not reconcile_canvas_runtime_state(canvas):
        return None
    try:
        upstream.save_canvas(canvas)
        return canvas
    except Exception:
        return None


def _merge_runtime_output_node(current_node, preserved_node, deleted_urls=None):
    changed = False
    deleted_urls = deleted_urls or set()
    existing_urls = {_output_url_value(item) for item in current_node.get("images", []) or []}
    for item in preserved_node.get("images", []) or []:
        url = _output_url_value(item)
        if url and not _output_was_explicitly_deleted(deleted_urls, current_node.get("id"), url) and url not in existing_urls:
            current_node.setdefault("images", []).append(copy.deepcopy(item))
            existing_urls.add(url)
            changed = True

    existing_pending = {
        str((item or {}).get("canvasTaskId") or (item or {}).get("task_id") or (item or {}).get("id") or "")
        for item in current_node.get("_pending", []) or []
        if isinstance(item, dict)
    }
    for item in preserved_node.get("_pending", []) or []:
        if not _pending_is_still_runtime(item):
            continue
        key = str(item.get("canvasTaskId") or item.get("task_id") or item.get("id") or "")
        if key and key not in existing_pending:
            current_node.setdefault("_pending", []).append(copy.deepcopy(item))
            existing_pending.add(key)
            changed = True
    return changed


def _merge_runtime_generator_node(current_node, preserved_node, deleted_urls=None):
    changed = False
    deleted_urls = deleted_urls or set()
    existing = {_output_url_value(item) for item in (current_node.get("generatedOutputs") or [])}
    for item in preserved_node.get("generatedOutputs") or []:
        url = _output_url_value(item)
        if url and not _output_was_explicitly_deleted(deleted_urls, current_node.get("id"), url) and url not in existing:
            current_node.setdefault("generatedOutputs", []).append(copy.deepcopy(item))
            existing.add(url)
            changed = True
    return changed


def _preserve_runtime_settings_after_save(current, preserved, incoming_payload):
    preserved_settings = preserved.get("settings") if isinstance(preserved.get("settings"), dict) else {}
    if not preserved_settings:
        return False
    incoming_has_settings = isinstance(incoming_payload, dict) and "settings" in incoming_payload
    if not incoming_has_settings:
        return _merge_settings(current, {"settings": preserved_settings})

    incoming_settings = incoming_payload.get("settings") if isinstance(incoming_payload.get("settings"), dict) else {}
    restore = {}
    for key in _RUNTIME_SETTINGS_KEYS:
        if key in preserved_settings and key not in incoming_settings:
            restore[key] = preserved_settings[key]
    if not restore:
        return False
    return _merge_settings(current, {"settings": restore})


def restore_runtime_fields_after_save(canvas_id, preserved_canvas, incoming_payload):
    """Restore runtime fields after an apparently successful PUT save.

    The upstream PUT path replaces ``nodes`` and ``settings`` with the client
    payload when no 409 is raised. In practice a hidden iframe or a reopened
    canvas can still hold an older in-memory copy with the same base timestamp,
    so a normal 200 save can erase images that a completed task already wrote.
    This function keeps generated OUTPUT data and extension runner settings
    monotonic without changing upstream source files.
    """
    if not canvas_id or not isinstance(preserved_canvas, dict):
        return None
    try:
        current = upstream.load_canvas(canvas_id)
    except Exception:
        return None

    current.setdefault("nodes", [])
    current_settings = current.setdefault("settings", {})
    preserved_settings = preserved_canvas.get("settings") if isinstance(preserved_canvas.get("settings"), dict) else {}
    changed = _merge_output_delete_tombstones(current_settings, preserved_settings)
    deleted_urls = _deleted_output_urls(current_settings)
    changed = _remove_deleted_output_urls(current, deleted_urls) or changed
    by_id = {
        str(node.get("id") or ""): node
        for node in current.get("nodes", []) or []
        if isinstance(node, dict)
    }
    for preserved_node in preserved_canvas.get("nodes", []) or []:
        if not isinstance(preserved_node, dict):
            continue
        node_id = str(preserved_node.get("id") or "")
        if not node_id:
            continue
        current_node = by_id.get(node_id)
        if not current_node:
            continue
        if preserved_node.get("type") == "output":
            changed = _merge_runtime_output_node(current_node, preserved_node, deleted_urls) or changed
        else:
            changed = _merge_runtime_generator_node(current_node, preserved_node, deleted_urls) or changed

    changed = _preserve_runtime_settings_after_save(current, preserved_canvas, incoming_payload or {}) or changed
    changed = _merge_logs(current, preserved_canvas) or changed
    changed = reconcile_canvas_runtime_state(current) or changed
    if not changed:
        return None
    try:
        upstream.save_canvas(current)
        return current
    except Exception:
        return None


def merge_canvas_save_conflict(canvas_id, incoming_payload):
    if not canvas_id or not isinstance(incoming_payload, dict):
        return None
    incoming = {
        "nodes": incoming_payload.get("nodes") or [],
        "connections": incoming_payload.get("connections") or [],
        "settings": incoming_payload.get("settings") or {},
        "logs": incoming_payload.get("logs") or [],
    }
    try:
        current = upstream.load_canvas(canvas_id)
    except Exception:
        return None
    current.setdefault("nodes", [])
    changed = _merge_settings(current, incoming)
    deleted_urls = _deleted_output_urls(current.get("settings") or {})
    changed = _remove_deleted_output_urls(current, deleted_urls) or changed
    by_id = {
        str(node.get("id") or ""): node
        for node in current.get("nodes", []) or []
        if isinstance(node, dict)
    }
    for incoming_node in incoming["nodes"]:
        if not isinstance(incoming_node, dict):
            continue
        node_id = str(incoming_node.get("id") or "")
        if not node_id:
            continue
        current_node = by_id.get(node_id)
        if not current_node:
            if incoming_node.get("type") == "output" and (incoming_node.get("images") or incoming_node.get("_pending")):
                candidate = copy.deepcopy(incoming_node)
                candidate["images"] = [
                    item for item in candidate.get("images", []) or []
                    if not _output_was_explicitly_deleted(deleted_urls, node_id, _output_url_value(item))
                ]
                if not candidate.get("images") and not candidate.get("_pending"):
                    continue
                current["nodes"].append(candidate)
                by_id[node_id] = current["nodes"][-1]
                changed = True
            continue
        if incoming_node.get("type") == "output":
            changed = _merge_output_node(current_node, incoming_node, deleted_urls) or changed
        else:
            changed = _merge_generator_node(current_node, incoming_node, deleted_urls) or changed
    changed = _merge_connections(current, incoming) or changed
    changed = _merge_logs(current, incoming) or changed
    changed = _remove_deleted_output_urls(current, deleted_urls) or changed
    changed = reconcile_canvas_runtime_state(current) or changed
    if not changed:
        return current
    try:
        upstream.save_canvas(current)
        return current
    except Exception:
        return None
