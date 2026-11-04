"""Photoshop 联动桥 · 请求队列服务（网页 → 后端 → UXP 面板）。

链路：
    画布弹窗「PS 编辑」按钮
        POST /api/custom/feng/ps-edits          （入队，见 feng_routers/photoshop_bridge_ext.py）
    UXP 面板（tools/photoshop-asset-connector/js/ps-bridge.js）
        每 3s 轮询 GET /api/custom/feng/ps-edits/pending → 置入当前 PS 文档 → POST .../{id}/ack

为什么用「后端队列 + UXP 轮询」而不是网页直连 UXP：
- 网页（浏览器沙箱）无法调用 UXP/PS 的 DOM 或脚本接口，两者没有共同的运行时；
- UXP 面板本来就通过 HTTP/WS 连后端（见该插件 net.js），复用这条既有通道是改动最小的桥；
- 队列落盘，后端重启/面板还没打开时不丢请求。

其它要点：
- 心跳只存内存：进程重启后 _last_seen_ms 归零，网页端会正确显示「未连接」，不会误报；
- 同 URL 3s 内的重复提交合并为一条（弹窗按钮可能被连点/事件重复派发）；
- 入队前统一还原原图地址：即使前端误传 /api/media-preview 缩略图地址，也会被拆回原始 URL。
"""
from __future__ import annotations

import os
import threading
import uuid
from typing import Optional
from urllib.parse import parse_qs, urlparse

from feng_services.atomic_io import atomic_write_json, now_ms, safe_read_json

__all__ = [
    "initialize",
    "enqueue",
    "list_pending",
    "ack",
    "heartbeat",
    "status",
    "clear",
]

SERVICE_DIR = os.path.dirname(os.path.abspath(__file__))
EXT_DIR = os.path.abspath(os.path.join(SERVICE_DIR, ".."))
STORE_PATH = os.path.join(EXT_DIR, "data", "ps_bridge_requests.json")

# 面板每 3s 心跳一次；15s 内没有心跳即视为「PS 面板未连接」。
HEARTBEAT_TTL_MS = 15_000
# 单条请求最长等待 10 分钟，超时丢弃（用户早就换了别的操作）。
REQUEST_TTL_MS = 10 * 60 * 1000
# 队列上限，防止面板长期不开导致无限堆积。
MAX_PENDING = 20
# 同 URL 去抖窗口。
DEDUPE_WINDOW_MS = 3_000

_lock = threading.RLock()
_initialized = False
_pending: list[dict] = []
_last_seen_ms = 0


# --------------------------------------------------------------------------- #
# 内部工具
# --------------------------------------------------------------------------- #
# 后端会把图片包一层预览/代理接口，这些地址都不是原图，必须还原：
#   /api/media-preview?w=512&url=…   （缩略图，官方列表用它）
#   /api/download-output?inline=1&url=…
#   /api/image-jpeg?url=…            （UXP 侧的 webp→jpeg 转换）
_PREVIEW_ENDPOINTS = ("media-preview?", "download-output?", "image-jpeg?")


def _unwrap_preview_url(raw: str) -> str:
    """把后端预览/代理地址还原成原始图片地址（parse_qs 已做解码）。"""
    if not raw:
        return ""
    if not any(token in raw for token in _PREVIEW_ENDPOINTS):
        return raw
    try:
        query = parse_qs(urlparse(raw).query)
        inner = (query.get("url") or [""])[0].strip()
        return inner or raw
    except Exception:
        return raw


def _normalize_url(raw) -> str:
    return _unwrap_preview_url(str(raw or "").strip())


def _name_from_url(url: str) -> str:
    clean = str(url or "").split("?")[0].split("#")[0]
    seg = clean.rstrip("/").split("/")[-1]
    if not seg:
        return "canvas-image"
    try:
        from urllib.parse import unquote

        return unquote(seg) or "canvas-image"
    except Exception:
        return seg


def _prune_locked() -> bool:
    """丢掉超时请求与超出上限的旧请求，返回是否有变化。"""
    global _pending
    ts = now_ms()
    before = len(_pending)
    kept = [
        item
        for item in _pending
        if ts - int(item.get("created_ms") or 0) <= REQUEST_TTL_MS
    ]
    if len(kept) > MAX_PENDING:
        kept = kept[-MAX_PENDING:]
    _pending = kept
    return len(_pending) != before


def _snapshot_locked() -> dict:
    return {"pending": [dict(item) for item in _pending]}


def _write_locked() -> None:
    try:
        atomic_write_json(STORE_PATH, _snapshot_locked())
    except Exception:
        # 落盘失败不影响内存队列（本次联动仍然可用）。
        pass


# --------------------------------------------------------------------------- #
# 对外接口
# --------------------------------------------------------------------------- #
def initialize() -> None:
    """从磁盘恢复待处理队列（幂等，进程内只真正执行一次）。"""
    global _initialized
    with _lock:
        if _initialized:
            return
        _initialized = True
        data = safe_read_json(STORE_PATH, {}) or {}
        for item in data.get("pending") or []:
            if not isinstance(item, dict):
                continue
            url = _normalize_url(item.get("url"))
            if not url or not item.get("id"):
                continue
            item["url"] = url
            _pending.append(item)
        if _prune_locked():
            _write_locked()


def enqueue(url, name: str = "", source: str = "", node_id: str = "") -> tuple[dict, bool]:
    """入队一条「在 Photoshop 中打开/置入」请求。

    返回 (记录, 是否新建)。同 URL 在去抖窗口内重复提交时返回既有记录。
    """
    normalized = _normalize_url(url)
    if not normalized:
        raise ValueError("缺少图片地址")
    with _lock:
        initialize()
        ts = now_ms()
        for item in reversed(_pending):
            if item.get("url") == normalized and ts - int(item.get("created_ms") or 0) <= DEDUPE_WINDOW_MS:
                item["created_ms"] = ts  # 刷新时间戳，避免刚入队就被 TTL 判老
                return dict(item), False
        record = {
            "id": uuid.uuid4().hex[:12],
            "url": normalized,
            "name": str(name or _name_from_url(normalized))[:128],
            "source": str(source or "canvas")[:32],
            "node_id": str(node_id or "")[:64],
            "created_ms": ts,
        }
        _pending.append(record)
        _prune_locked()
        _write_locked()
        return dict(record), True


def list_pending() -> list[dict]:
    """返回全部待处理请求（不消费；由面板处理完再 ack）。"""
    with _lock:
        initialize()
        if _prune_locked():
            _write_locked()
        ts = now_ms()
        result = []
        for item in _pending:
            copy = dict(item)
            copy["age_ms"] = max(0, ts - int(item.get("created_ms") or ts))
            result.append(copy)
        return result


def ack(request_id: str) -> bool:
    """面板处理完（成功或失败）后回执，移出队列。"""
    global _pending
    rid = str(request_id or "").strip()
    if not rid:
        return False
    with _lock:
        initialize()
        before = len(_pending)
        _pending = [item for item in _pending if item.get("id") != rid]
        changed = len(_pending) != before
        if changed:
            _write_locked()
        return changed


def heartbeat() -> int:
    """UXP 面板轮询时调用，标记「面板在线」，返回待处理条数。"""
    global _last_seen_ms
    with _lock:
        initialize()
        _last_seen_ms = now_ms()
        return len(_pending)


def status() -> dict:
    """网页端查询：PS 面板是否在线（用于友好降级提示）。"""
    with _lock:
        initialize()
        ts = now_ms()
        last = _last_seen_ms
        connected = bool(last) and (ts - last) <= HEARTBEAT_TTL_MS
        return {
            "ps_connected": connected,
            "last_seen_ms": last,
            "heartbeat_ttl_ms": HEARTBEAT_TTL_MS,
            "pending": len(_pending),
            "queue_file": STORE_PATH,
        }


def clear() -> int:
    """清空队列（调试/测试用）。"""
    global _pending
    with _lock:
        initialize()
        removed = len(_pending)
        _pending = []
        _write_locked()
        return removed


def store_path() -> str:
    return STORE_PATH


def _reset_for_tests(last_seen_ms: Optional[int] = None) -> None:  # pragma: no cover - 测试辅助
    """模拟「进程刚重启」：清空内存态并要求下一次 initialize() 重新读盘。"""
    global _pending, _initialized, _last_seen_ms
    with _lock:
        _pending = []
        _initialized = False
        _last_seen_ms = last_seen_ms or 0
