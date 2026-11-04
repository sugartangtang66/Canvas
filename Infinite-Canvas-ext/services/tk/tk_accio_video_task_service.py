"""TK-only guards for Accio Canvas video task completion and polling."""
from __future__ import annotations

from typing import Any, Dict, Iterable, List, Set


def reconcile_canvas_payload(canvas: Dict[str, Any], task_records: Iterable[Dict[str, Any]]) -> bool:
    """Drop duplicate recovery copies and obsolete failure badges, retaining task history."""
    records = [record for record in task_records if isinstance(record, dict)]
    canvas_id = str(canvas.get("id") or "")
    by_id = {str(record.get("task_id") or ""): record for record in records}
    latest_success: Dict[str, int] = {}
    latest_task: Dict[str, tuple[int, str]] = {}
    canonical_urls: Dict[str, Set[str]] = {}
    task_nodes: Dict[str, str] = {}

    for record in records:
        context = record.get("context") if isinstance(record.get("context"), dict) else {}
        if str(context.get("canvas_id") or "") != canvas_id:
            continue
        task_id = str(record.get("task_id") or "")
        node_id = str(context.get("node_id") or "")
        task_nodes[task_id] = node_id
        created_at = int(record.get("created_at") or 0)
        if created_at >= latest_task.get(node_id, (0, ""))[0]:
            latest_task[node_id] = (created_at, str(record.get("status") or "").lower())
        if str(record.get("status") or "").lower() == "succeeded":
            latest_success[node_id] = max(latest_success.get(node_id, 0), created_at)
            result = record.get("result") if isinstance(record.get("result"), dict) else {}
            canonical_urls[task_id] = {
                str(url or "").strip() for url in result.get("videos") or [] if str(url or "").strip()
            }

    changed = False
    removed_urls_by_node: Dict[str, Set[str]] = {}
    for node in canvas.get("nodes") or []:
        if not isinstance(node, dict) or str(node.get("type") or "") != "output":
            continue
        kept_media = []
        for item in node.get("images") or []:
            if not isinstance(item, dict):
                kept_media.append(item)
                continue
            task_id = str(item.get("canvasTaskId") or "")
            canonical = canonical_urls.get(task_id)
            url = str(item.get("url") or "").strip()
            if canonical and url and url not in canonical:
                node_id = task_nodes.get(task_id, "")
                removed_urls_by_node.setdefault(node_id, set()).add(url)
                changed = True
                continue
            kept_media.append(item)
        if len(kept_media) != len(node.get("images") or []):
            node["images"] = kept_media

        kept_pending = []
        for pending in node.get("_pending") or []:
            task_id = str((pending or {}).get("canvasTaskId") or "") if isinstance(pending, dict) else ""
            record = by_id.get(task_id)
            if record and str(record.get("status") or "").lower() == "failed":
                node_id = task_nodes.get(task_id, "")
                created_at = int(record.get("created_at") or 0)
                if latest_success.get(node_id, 0) > created_at:
                    changed = True
                    continue
            kept_pending.append(pending)
        if len(kept_pending) != len(node.get("_pending") or []):
            if kept_pending:
                node["_pending"] = kept_pending
            else:
                node.pop("_pending", None)

    for node in canvas.get("nodes") or []:
        if not isinstance(node, dict):
            continue
        node_id = str(node.get("id") or "")
        if latest_task.get(node_id, (0, ""))[1] == "succeeded":
            if node.get("running") is not False or node.get("runStatus") != "done" or node.get("runError"):
                node["running"] = False
                node["runStatus"] = "done"
                node["runError"] = ""
                changed = True
        removed = removed_urls_by_node.get(node_id)
        if removed:
            outputs = node.get("generatedOutputs") or []
            kept = [
                item for item in outputs
                if str(item.get("url") or "" if isinstance(item, dict) else item or "").strip() not in removed
            ]
            if len(kept) != len(outputs):
                node["generatedOutputs"] = kept
                changed = True

    logs = canvas.get("logs") or []
    kept_logs = []
    for log in logs:
        run = log.get("run") if isinstance(log, dict) and isinstance(log.get("run"), dict) else {}
        request = run.get("request") if isinstance(run.get("request"), dict) else {}
        task_id = str(request.get("task_id") or "")
        removed = removed_urls_by_node.get(str((run.get("node") or {}).get("id") or ""), set())
        if task_id and removed and isinstance(log, dict):
            outputs = [url for url in (log.get("outputs") or []) if str(url or "") not in removed]
            if len(outputs) != len(log.get("outputs") or []):
                changed = True
                if outputs:
                    log["outputs"] = outputs
                    kept_logs.append(log)
                continue
        kept_logs.append(log)
    if len(kept_logs) != len(logs):
        canvas["logs"] = kept_logs
    return changed


def install(bootstrap: Any) -> None:
    """Prevent status recovery from racing the live Canvas task runner."""
    if getattr(bootstrap, "_tk_accio_video_task_guard_installed", False):
        return

    active_tasks: set[str] = set()
    run_task = bootstrap._run_canvas_video_task
    recover_task = bootstrap._recover_accio_canvas_video_task

    async def tracked_run_task(task_id: str, payload: Dict[str, Any]) -> None:
        key = str(task_id or "").strip()
        if key:
            active_tasks.add(key)
        try:
            await run_task(task_id, payload)
        finally:
            active_tasks.discard(key)

    async def recover_unless_active(record: Dict[str, Any]) -> Dict[str, Any]:
        task_id = str((record or {}).get("task_id") or "").strip()
        if task_id and task_id in active_tasks:
            return record
        return await recover_task(record)

    bootstrap._run_canvas_video_task = tracked_run_task
    bootstrap._recover_accio_canvas_video_task = recover_unless_active

    service = getattr(bootstrap, "canvas_video_task_service", None)
    upstream = getattr(bootstrap, "upstream", None)
    if service is not None and upstream is not None and hasattr(service, "reconcile_canvas"):
        reconcile = service.reconcile_canvas

        def reconcile_with_tk_cleanup(canvas_id: str) -> int:
            recovered = reconcile(canvas_id)
            try:
                canvas = upstream.load_canvas(canvas_id)
                with service._LOCK:
                    records = list(service._TASKS.values())
                if reconcile_canvas_payload(canvas, records):
                    upstream.save_canvas(canvas)
            except Exception:
                pass
            return recovered

        service.reconcile_canvas = reconcile_with_tk_cleanup
    bootstrap._tk_accio_video_task_guard_installed = True
