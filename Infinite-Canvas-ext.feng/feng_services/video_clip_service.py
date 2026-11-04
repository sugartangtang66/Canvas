"""Background video clip (trim) service for the feng plugin group.

Splits a source video into multiple segments with ffmpeg (one mp4 per kept
segment), tracks tasks in data/video_clip_tasks.json, and appends each
resulting clip to the canvas output node.

Design follows the verified pattern of the colleague's ext
(canvas_video_task_service) but stays fully independent: own task store,
own worker thread, own canvas write-back. Nothing here imports from
Infinite-Canvas-ext/.
"""
from __future__ import annotations

import copy
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid

import main as upstream

from feng_services.atomic_io import atomic_write_json, safe_read_json


EXT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
APP_DIR = os.path.abspath(os.path.join(EXT_ROOT, "..", "Infinite-Canvas"))
TASK_STORE_PATH = os.path.join(EXT_ROOT, "data", "video_clip_tasks.json")
OUTPUT_DIR = os.path.abspath(os.path.join(APP_DIR, "assets", "output"))
CLIP_URL_PREFIX = "/assets/output/"

ACTIVE_STATUSES = {"queued", "running"}
TERMINAL_STATUSES = {"succeeded", "failed"}
FINISHED_KEEP_MS = 7 * 24 * 60 * 60 * 1000
MAX_TASKS = 500

_LOCK = threading.RLock()
_TASKS: dict[str, dict] = {}
_LOADED = False
_BACKGROUND_THREADS: set[threading.Thread] = set()


def now_ms() -> int:
    return int(time.time() * 1000)


def _safe_error(error) -> str:
    message = str(error or "视频裁切失败").strip()
    message = re.sub(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]+", "Bearer [redacted]", message)
    message = re.sub(
        r"(?i)\b(authorization|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|secret)\b\s*[:=]\s*[^\s,;&]+",
        r"\1=[redacted]",
        message,
    )
    return message[:4000]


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


def initialize() -> None:
    """Load persisted tasks; interrupted active ones are marked failed."""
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
            if str(item.get("status") or "") in ACTIVE_STATUSES:
                item["status"] = "failed"
                item["error"] = "裁切任务因服务重启中断，请重新提交。"
                item["updated_at"] = now_ms()
                changed = True
        _LOADED = True
        if changed:
            _write_locked()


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


def get_task(task_id: str) -> dict | None:
    initialize()
    with _LOCK:
        item = _TASKS.get(str(task_id or "").strip())
        return copy.deepcopy(item) if item else None


def list_tasks(limit: int = 20) -> list[dict]:
    initialize()
    with _LOCK:
        ordered = sorted(
            _TASKS.values(),
            key=lambda item: int(item.get("updated_at") or item.get("created_at") or 0),
            reverse=True,
        )
        return copy.deepcopy(ordered[: max(1, min(int(limit or 20), 100))])


def _normalize_split_points(raw) -> list[float]:
    points: list[float] = []
    for value in raw if isinstance(raw, (list, tuple)) else []:
        try:
            num = float(value)
        except (TypeError, ValueError):
            continue
        if num < 0:
            continue
        points.append(num)
    points = sorted(set(points))
    if len(points) < 2:
        raise ValueError("切分点至少需要 2 个（如 0,5,8,12），当前: %s" % (raw,))
    return points


def _normalize_keep_indices(raw, segment_count: int) -> list[int]:
    if raw is None:
        return list(range(segment_count))
    indices: list[int] = []
    for value in raw if isinstance(raw, (list, tuple)) else []:
        try:
            idx = int(value)
        except (TypeError, ValueError):
            continue
        if 0 <= idx < segment_count and idx not in indices:
            indices.append(idx)
    return indices or list(range(segment_count))


def create_clip_task(payload: dict, context: dict) -> dict:
    """Create a queued clip task and kick off the background worker.

    payload: {source_url, split_points, keep_indices?, precise?, canvas_id, node_id}
    """
    initialize()
    source_url = str((payload or {}).get("source_url") or "").strip()
    if not source_url:
        raise ValueError("source_url 不能为空")

    # Validate early so invalid requests fail fast (still as a task record).
    points = _normalize_split_points((payload or {}).get("split_points"))
    segment_count = len(points) - 1
    keep_indices = _normalize_keep_indices((payload or {}).get("keep_indices"), segment_count)
    precise = bool((payload or {}).get("precise"))

    canvas_id = str((context or {}).get("canvas_id") or "").strip()
    node_id = str((context or {}).get("node_id") or "").strip()

    task_id = f"clip_{uuid.uuid4().hex}"
    created_at = now_ms()
    record = {
        "task_id": task_id,
        "status": "queued",
        "source_url": source_url,
        "split_points": points,
        "keep_indices": keep_indices,
        "precise": precise,
        "segments": [],
        "context": {"canvas_id": canvas_id, "node_id": node_id},
        "error": "",
        "created_at": created_at,
        "updated_at": created_at,
    }
    with _LOCK:
        _TASKS[task_id] = record
        _prune_locked()
        _write_locked()

    thread = threading.Thread(target=_run_clip_task, args=(task_id,), daemon=True)
    _BACKGROUND_THREADS.add(thread)
    thread.start()
    return copy.deepcopy(record)


def _resolve_source_path(source_url: str) -> tuple[str, str | None]:
    """Return (local_path, temp_dir_or_None). Downloads remote URLs to a temp
    dir; maps /assets/output/ and /output/ to the official tree."""
    url = source_url
    if url.startswith("/assets/"):
        path = os.path.abspath(os.path.join(APP_DIR, url.lstrip("/")))
        return path, None
    if url.startswith("/output/"):
        path = os.path.abspath(os.path.join(APP_DIR, url.lstrip("/")))
        return path, None
    if url.startswith(("http://", "https://")):
        tmp_dir = tempfile.mkdtemp(prefix="clip_src_")
        ext = os.path.splitext(url.split("?")[0])[1] or ".mp4"
        if len(ext) > 8:
            ext = ".mp4"
        dest = os.path.join(tmp_dir, "source" + ext)
        import requests  # official dependency

        with requests.get(url, stream=True, timeout=60) as resp:
            resp.raise_for_status()
            with open(dest, "wb") as fh:
                for chunk in resp.iter_content(chunk_size=1 << 16):
                    fh.write(chunk)
        return dest, tmp_dir
    # Assume a raw local path was passed.
    return os.path.abspath(url), None


def _probe_duration(path: str) -> float:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return 0.0
    try:
        result = subprocess.run(
            [ffprobe, "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", path],
            capture_output=True,
            text=True,
            timeout=30,
        )
        return float((result.stdout or "").strip() or 0)
    except Exception:
        return 0.0


def ffprobe_bin() -> str | None:
    """Resolve the ffprobe executable (PATH first, then beside ffmpeg)."""
    found = shutil.which("ffprobe")
    if found:
        return found
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        sibling = os.path.join(os.path.dirname(ffmpeg), "ffprobe.exe")
        if os.path.isfile(sibling):
            return sibling
    return None


def probe_video(source_url: str) -> dict:
    """ffprobe 探测视频：返回帧率/时长/分辨率/编码，供剪辑器逐帧导航。"""
    try:
        path, _ = _resolve_source_path(source_url)  # 复用现有函数（含远程下载）
    except Exception as e:
        return {"ok": False, "error": f"源视频不可用: {e}"}
    ffprobe = ffprobe_bin()
    if not ffprobe:
        return {"ok": False, "error": "未找到 ffprobe，请安装 ffmpeg 并加入 PATH 后重试。"}
    cmd = [ffprobe, "-v", "error", "-select_streams", "v:0",
           "-show_entries", "stream=r_frame_rate,width,height,codec_name",
           "-show_entries", "format=duration",
           "-of", "json", path]
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=30).stdout
        data = json.loads(out)
        stream = (data.get("streams") or [{}])[0]
        fps = 30.0
        rfps = str(stream.get("r_frame_rate") or "")
        if "/" in rfps:
            num, den = rfps.split("/", 1)
            num, den = float(num), float(den)
            fps = num / den if den else 30.0
        return {
            "ok": True,
            "fps": round(fps, 3),
            "duration": float(data.get("format", {}).get("duration") or 0),
            "width": int(stream.get("width") or 0),
            "height": int(stream.get("height") or 0),
            "codec": str(stream.get("codec_name") or ""),
        }
    except Exception as e:
        return {"ok": False, "error": f"ffprobe 失败: {e}"}


def _clip_segment(src: str, out: str, start: float, end: float, precise: bool) -> None:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("未找到 ffmpeg，请安装并加入 PATH 后重试。")
    # 时长用 -t 控制（end - start），-ss 放在 -i 前走输入级快速 seek。
    # 单一 GOP 源（如全片仅 t=0 一个关键帧）下 -c copy 会吸附回退到关键帧，
    # 导致输出整段 [0,end] 而非 [start,end]，故快速/精确模式统一改走重编码。
    duration = end - start
    cmd = [ffmpeg, "-y", "-ss", f"{start:.3f}", "-t", f"{duration:.3f}", "-i", src]
    if not precise:
        # Fast path: input-level seek + re-encode (frame-accurate, works on sparse-keyframe sources).
        cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "aac", "-avoid_negative_ts", "make_zero"]
    else:
        # Precise path: input-level seek + re-encode with higher quality (slower preset).
        cmd += ["-c:v", "libx264", "-preset", "medium", "-crf", "16", "-c:a", "aac", "-avoid_negative_ts", "make_zero"]
    cmd.append(out)
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("ffmpeg 裁切超时（30 分钟）") from exc
    if result.returncode != 0:
        tail = (result.stderr or "").strip()[-800:]
        raise RuntimeError(f"ffmpeg 裁切失败: {tail}")


def _run_clip_task(task_id: str) -> None:
    try:
        _dispatch_clip_task(task_id)
    finally:
        _BACKGROUND_THREADS.discard(threading.current_thread())


def _dispatch_clip_task(task_id: str) -> None:
    record = get_task(task_id)
    if not record or str(record.get("status") or "") != "queued":
        return
    _update_task(task_id, status="running")
    tmp_dir: str | None = None
    try:
        points = [float(v) for v in record.get("split_points") or []]
        keep = [int(v) for v in record.get("keep_indices") or []]
        precise = bool(record.get("precise"))
        canvas_id = str((record.get("context") or {}).get("canvas_id") or "").strip()
        node_id = str((record.get("context") or {}).get("node_id") or "").strip()

        src_path, tmp_dir = _resolve_source_path(record.get("source_url") or "")
        if not os.path.isfile(src_path):
            raise ValueError(f"源视频文件不存在: {src_path}")
        if not os.path.isdir(OUTPUT_DIR):
            os.makedirs(OUTPUT_DIR, exist_ok=True)

        duration = _probe_duration(src_path)
        segments = []
        clip_prefix = f"clip_{uuid.uuid4().hex[:10]}"
        for idx in keep:
            start = points[idx]
            end = points[idx + 1] if idx + 1 < len(points) else start + 1
            if duration > 0 and start >= duration:
                continue
            if duration > 0:
                end = min(end, duration)
            if end <= start:
                continue
            out_name = f"{clip_prefix}_{idx + 1}.mp4"
            out_path = os.path.join(OUTPUT_DIR, out_name)
            _clip_segment(src_path, out_path, start, end, precise)
            segment = {
                "seq": idx + 1,
                "start": round(start, 3),
                "end": round(end, 3),
                "url": CLIP_URL_PREFIX + out_name,
            }
            segments.append(segment)
        if not segments:
            raise ValueError("没有可裁切的保留片段（请检查切分点与保留选择）")

        _update_task(task_id, status="succeeded", segments=segments, error="")
        if canvas_id and node_id:
            _recover_to_canvas(canvas_id, node_id, segments, task_id)
    except Exception as exc:
        _update_task(task_id, status="failed", error=_safe_error(exc))
    finally:
        if tmp_dir:
            shutil.rmtree(tmp_dir, ignore_errors=True)


def _recover_to_canvas(canvas_id: str, node_id: str, segments: list[dict], task_id: str) -> bool:
    """Append each clip as a new video item on the output node (source kept)."""
    try:
        canvas = upstream.load_canvas(canvas_id)
    except Exception:
        return False
    output = _ensure_output_node(canvas, node_id)
    if not output:
        return False
    existing = {_output_url(item) for item in output.get("images") or []}
    added = []
    changed = False
    for segment in segments:
        url = str(segment.get("url") or "").strip()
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
    if added:
        generator = _node_by_id(canvas, node_id)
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
        canvas.setdefault("logs", []).append({
            "id": f"feng_clip_recover_{uuid.uuid4().hex[:10]}",
            "timestamp": now_ms(),
            "outputs": added,
            "run": {"node": {"id": node_id}, "request": {"task_id": task_id}},
            "recovered": True,
        })
        canvas["logs"] = canvas["logs"][-500:]
    if not changed:
        return False
    try:
        upstream.save_canvas(canvas)
        return True
    except Exception:
        return False


def _node_by_id(canvas: dict, node_id: str) -> dict | None:
    for node in canvas.get("nodes") or []:
        if isinstance(node, dict) and str(node.get("id") or "") == node_id:
            return node
    return None


def _output_url(item) -> str:
    if isinstance(item, str):
        return item.strip()
    if isinstance(item, dict):
        return str(item.get("url") or item.get("path") or item.get("src") or "").strip()
    return ""


def _ensure_output_node(canvas: dict, node_id: str) -> dict | None:
    output_ids = [
        str(conn.get("to") or "")
        for conn in canvas.get("connections") or []
        if str(conn.get("from") or "") == node_id and conn.get("to")
    ]
    for output_id in output_ids:
        node = _node_by_id(canvas, output_id)
        if node and str(node.get("type") or "") == "output":
            return node
    generator = _node_by_id(canvas, node_id)
    if not generator or not node_id:
        return None
    output_id = f"out_{uuid.uuid4().hex[:12]}_{now_ms()}"
    output = {
        "id": output_id,
        "type": "output",
        "x": float(generator.get("x") or 0) + 460,
        "y": float(generator.get("y") or 0),
        "w": 360,
        "h": 260,
        "images": [],
    }
    canvas.setdefault("nodes", []).append(output)
    canvas.setdefault("connections", []).append({"from": node_id, "to": output_id})
    return output
