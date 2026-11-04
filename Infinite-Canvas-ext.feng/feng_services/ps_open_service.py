"""本机 Photoshop 直接打开服务（feng 插件组）。

用途：画布弹窗「PS 编辑」按钮 → 后端把**原图**下载到本地 → 用本机
Photoshop.exe 打开/置入，完全不依赖 UXP 面板是否在线。

链路：
    浏览器 → POST /api/custom/feng/ps-open（见 feng_routers/ps_open_ext.py）
        → 后端解包原图地址 + 下载原图到 data/ps-open/
        → subprocess.Popen([Photoshop.exe, <本地原图>])（不阻塞、立刻返回）
    失败（未装 PS / 启动异常 / 原图不可用）→ 前端自动回退旧 UXP 队列
        POST /api/custom/feng/ps-edits

关键约束（与官方代码零改动一致）：
- 只新增自己的 router / service，官方 Infinite-Canvas/static/js/canvas.js、
  canvas.html 与 main.py 一律不改。
- 原图地址沿用旧 UXP 队列服务（ps_bridge_service）的解包逻辑，
  /api/media-preview 缩略图、/api/download-output、/api/image-jpeg 都会被还原成原图；
  解包后仍是缩略图/代理地址的直接判错，绝不把缩略图当原图。
- Photoshop.exe 路径必须安全：绝对路径、真实存在、.exe、无上跳目录，
  且绝不执行下载目录（data/ps-open）里的任何文件。
- 下载有大小上限与超时；文件名清洗；错误结构化返回（code + error）。
"""
from __future__ import annotations

import glob
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.parse
import uuid
from typing import Optional

import main as upstream

from feng_services import ps_bridge_service
from feng_services.atomic_io import atomic_write_json, safe_read_json

__all__ = [
    "detect_photoshop",
    "open_in_photoshop",
    "resolve_target",
    "status",
    "open_dir",
    "config_path",
    "record_path",
    "records",
    "find_record",
    "recorded_local_paths",
]

SERVICE_DIR = os.path.dirname(os.path.abspath(__file__))
EXT_DIR = os.path.abspath(os.path.join(SERVICE_DIR, ".."))
APP_DIR = os.path.abspath(os.path.join(EXT_DIR, "..", "Infinite-Canvas"))

# 原图落盘目录（feng 自己的 data 目录，官方/同事插件都不碰）。
OPEN_DIR = os.path.join(EXT_DIR, "data", "ps-open")
# 手动指定 Photoshop.exe 的配置文件（可选）。
CONFIG_PATH = os.path.join(EXT_DIR, "data", "ps_open_config.json")
# 「PS 打开」任务记录（持久化）：画布/节点 ↔ 本地原图路径。
# 章 1「同步回画布」用它做两件事：
#   1) 前端拿到 local_path 后无需用户再选文件；
#   2) 后端把 local_path 当作白名单（只允许记录过的本机路径 + data/ps-open 目录）。
RECORDS_PATH = os.path.join(EXT_DIR, "data", "ps_open_records.json")
KEEP_RECORDS = 100

# 安全上限：单张原图最大 128MB，下载 30s 超时。
MAX_BYTES = 128 * 1024 * 1024
DOWNLOAD_TIMEOUT = 30.0
# 落盘文件保留策略：最多 40 个、最长 24 小时，超出即清理。
KEEP_FILES = 40
FILE_TTL_MS = 24 * 60 * 60 * 1000
MAX_NAME = 180

# 允许作为「文档」交给 PS 的扩展名（无扩展名时补 .png）。
DOC_EXTS = {
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif",
    ".tif", ".tiff", ".heic", ".psd", ".svg",
}

# 仍是缩略图/代理接口的特征串（解包后若仍存在，视为拿不到原图）。
_PREVIEW_TOKENS = ("media-preview", "download-output", "image-jpeg")

_lock = threading.RLock()
_recent: list[dict] = []


# --------------------------------------------------------------------------- #
# 内部工具
# --------------------------------------------------------------------------- #
def _unwrap_preview_url(raw: str) -> str:
    """复用旧 UXP 队列服务的解包逻辑（同一插件组，避免重复实现）。"""
    unwrap = getattr(ps_bridge_service, "_unwrap_preview_url", None)
    if callable(unwrap):
        try:
            return unwrap(str(raw or ""))
        except Exception:
            return str(raw or "")
    return str(raw or "")


def _looks_like_preview(url: str) -> bool:
    low = str(url or "").lower()
    return any(token in low for token in _PREVIEW_TOKENS)


def _max_bytes_label() -> str:
    limit = int(MAX_BYTES)
    if limit >= 1024 * 1024:
        return f"{limit / (1024 * 1024):.0f}MB"
    return f"{limit}B"


def _silent_remove(path: Optional[str]) -> None:
    if not path:
        return
    try:
        os.remove(path)
    except OSError:
        pass


def _safe_name(name, url) -> str:
    """清洗文件名：去掉路径分隔符/控制字符，兜底 canvas-image。"""
    base = os.path.basename(str(name or "").strip())
    if not base:
        try:
            base = upstream.filename_from_media_url(str(url or ""), "canvas-image")
        except Exception:
            base = ""
    base = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", str(base or ""))
    base = base.strip(" .")
    if not base:
        base = "canvas-image"
    return base[:MAX_NAME]


def _ensure_open_dir() -> None:
    os.makedirs(OPEN_DIR, exist_ok=True)


def _unique_dest(filename: str) -> str:
    _ensure_open_dir()
    stem, ext = os.path.splitext(filename)
    stem = (stem or "canvas-image")[:80]
    ext = ext if ext else ".png"
    stamp = f"{int(time.time() * 1000)}-{uuid.uuid4().hex[:6]}"
    return os.path.join(OPEN_DIR, f"{stem}-{stamp}{ext}")


def _remember(record: dict) -> None:
    with _lock:
        _recent.append(record)
        if len(_recent) > 50:
            del _recent[:-50]


# --------------------------------------------------------------------------- #
# 任务记录持久化（画布/节点 ↔ 本地原图路径）
# --------------------------------------------------------------------------- #
def record_path() -> str:
    return RECORDS_PATH


def _load_records() -> list[dict]:
    data = safe_read_json(RECORDS_PATH, {}) or {}
    items = data.get("records") if isinstance(data, dict) else data
    if not isinstance(items, list):
        return []
    return [item for item in items if isinstance(item, dict)]


def _persist_record(record: dict) -> None:
    """把一次成功的 ps-open 追加进磁盘记录（失败不影响主流程）。"""
    try:
        with _lock:
            items = _load_records()
            key = (str(record.get("canvas_id") or ""), str(record.get("node_id") or ""),
                   str(record.get("local_path") or ""))
            items = [
                item for item in items
                if (str(item.get("canvas_id") or ""), str(item.get("node_id") or ""),
                    str(item.get("local_path") or "")) != key
            ]
            items.append(record)
            if len(items) > KEEP_RECORDS:
                del items[:-KEEP_RECORDS]
            atomic_write_json(RECORDS_PATH, {"version": 1, "records": items})
    except Exception:
        pass


def _dead_record(row: dict) -> bool:
    """本机副本已被清理/移走的记录：留着也无法用于同步，视为失效。"""
    path = str(row.get("local_path") or row.get("file") or "").strip()
    return bool(path) and not os.path.isfile(path)


def records(keep_dead: bool = False) -> list[dict]:
    """全部 ps-open 记录（磁盘 + 本次进程内存），按时间倒序，最新在前。

    默认丢掉「本机副本已不存在」的记录（例如下载目录按 40 个/24h 策略清理后），
    并在丢掉时顺手把磁盘上的失效记录一并清理，避免记录文件无限膨胀。
    """
    with _lock:
        items = _load_records()
        for item in _recent:
            exists = any(
                str(row.get("local_path") or "") == str(item.get("local_path") or "")
                and str(row.get("at_ms") or "") == str(item.get("at_ms") or "")
                for row in items
            )
            if not exists:
                items.append(dict(item))
        items.sort(key=lambda row: int(row.get("at_ms") or 0), reverse=True)
        if keep_dead:
            return items
        alive = [row for row in items if not _dead_record(row)]
        if len(alive) != len(items):
            try:
                atomic_write_json(RECORDS_PATH, {"version": 1, "records": alive[:KEEP_RECORDS]})
            except Exception:
                pass
        return alive


def find_record(canvas_id: str = "", node_id: str = "") -> Optional[dict]:
    """取某个画布节点最近一次 ps-open 记录。

    匹配优先级：canvas_id + node_id → node_id → (无 node_id 时) 仅 canvas_id。
    找不到返回 None。
    """
    canvas_id = str(canvas_id or "").strip()
    node_id = str(node_id or "").strip()
    items = records()
    if not items:
        return None
    for item in items:
        if canvas_id and node_id and str(item.get("canvas_id") or "") == canvas_id \
                and str(item.get("node_id") or "") == node_id:
            return item
    if node_id:
        for item in items:
            if str(item.get("node_id") or "") == node_id:
                return item
    if canvas_id and not node_id:
        for item in items:
            if str(item.get("canvas_id") or "") == canvas_id:
                return item
    return None


def recorded_local_paths(canvas_id: str = "", node_id: str = "") -> set:
    """记录过的本机路径集合（同步回画布时的路径白名单）。

    给了 canvas_id/node_id 时优先只放开该任务的路径；否则放开全部记录。
    """
    canvas_id = str(canvas_id or "").strip()
    node_id = str(node_id or "").strip()
    hits = []
    for item in records():
        if canvas_id and str(item.get("canvas_id") or "") != canvas_id:
            continue
        if node_id and str(item.get("node_id") or "") != node_id:
            continue
        path = str(item.get("local_path") or item.get("file") or "").strip()
        if path:
            hits.append(path)
    return set(hits)


def _prune_files() -> None:
    """清理下载目录：只保留最新 KEEP_FILES 个且不超过 24h 的文件。"""
    try:
        entries = []
        for name in os.listdir(OPEN_DIR):
            path = os.path.join(OPEN_DIR, name)
            if os.path.isfile(path):
                entries.append((os.path.getmtime(path), path))
        entries.sort(reverse=True)
        cutoff = time.time() - FILE_TTL_MS / 1000.0
        for index, (mtime, path) in enumerate(entries):
            if index >= KEEP_FILES or mtime < cutoff:
                _silent_remove(path)
    except OSError:
        pass


# --------------------------------------------------------------------------- #
# Photoshop.exe 探测与安全校验
# --------------------------------------------------------------------------- #
def _safe_exe_path(raw) -> tuple[str, str]:
    """校验 Photoshop 可执行文件路径。

    返回 (绝对路径, 错误信息)：成功时错误为空；失败时路径为空。
    规则：非空、无 NUL、绝对路径、无上跳目录、真实存在、Windows 下必须是
    .exe，且绝不能位于本插件的下载目录内。
    """
    text = str(raw or "").strip().strip('"').strip("'")
    if not text:
        return "", "路径为空"
    if "\x00" in text:
        return "", "路径包含非法字符"
    try:
        abs_path = os.path.normpath(os.path.abspath(text))
    except Exception:
        return "", "路径无法解析"
    if not os.path.isabs(abs_path):
        return "", "必须是绝对路径"
    parts = re.split(r"[\\/]+", abs_path)
    if ".." in parts:
        return "", "路径包含上跳目录（不允许）"
    if not os.path.isfile(abs_path):
        return "", "文件不存在"
    if os.name == "nt" and not abs_path.lower().endswith(".exe"):
        return "", "不是 .exe 可执行文件"
    try:
        if os.path.commonpath([os.path.abspath(OPEN_DIR), abs_path]) == os.path.abspath(OPEN_DIR):
            return "", "路径位于下载目录，拒绝执行"
    except ValueError:
        pass
    return abs_path, ""


def _configured_exe() -> tuple[str, str]:
    """优先取 PHOTOSHOP_EXE 环境变量，其次取配置文件。"""
    for key in ("PHOTOSHOP_EXE", "FENG_PHOTOSHOP_EXE"):
        value = os.environ.get(key)
        if value and str(value).strip():
            return str(value).strip(), f"env:{key}"
    data = safe_read_json(CONFIG_PATH, {}) or {}
    if isinstance(data, dict):
        for key in ("photoshop_exe", "photoshopExe", "exe", "path"):
            value = data.get(key)
            if value and str(value).strip():
                return str(value).strip(), f"config:{key}"
    return "", ""


def _auto_candidates():
    """常见安装位置 + PATH 探测（按顺序去重）。"""
    seen = set()
    bases = []
    for key in ("ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"):
        value = os.environ.get(key)
        if value:
            bases.append(value)
    bases.extend([r"C:\Program Files", r"C:\Program Files (x86)"])
    for base in bases:
        if not base:
            continue
        pattern = os.path.join(base, "Adobe", "Adobe Photoshop *", "Photoshop.exe")
        for hit in glob.glob(pattern):
            norm = os.path.normpath(hit)
            if norm.lower() not in seen:
                seen.add(norm.lower())
                yield norm
    for name in ("Photoshop.exe", "photoshop"):
        found = shutil.which(name)
        if found:
            norm = os.path.normpath(found)
            if norm.lower() not in seen:
                seen.add(norm.lower())
                yield norm


def detect_photoshop() -> dict:
    """探测本机 Photoshop.exe。

    顺序：环境变量 → 配置文件 → 常见安装目录/PATH 自动扫描。
    每个候选都做安全校验，返回结构化结果（含全部候选与失败原因）。
    """
    candidates: list[dict] = []
    manual, source = _configured_exe()
    if manual:
        path, err = _safe_exe_path(manual)
        candidates.append({"path": manual, "source": source, "ok": bool(path), "error": err})
        if path:
            return {
                "found": True, "path": path, "source": source,
                "candidates": candidates, "config_file": CONFIG_PATH,
            }
    for hit in _auto_candidates():
        path, err = _safe_exe_path(hit)
        candidates.append({"path": hit, "source": "auto", "ok": bool(path), "error": err})
        if path:
            return {
                "found": True, "path": path, "source": "auto",
                "candidates": candidates, "config_file": CONFIG_PATH,
            }
    return {
        "found": False, "path": "", "source": source or "auto",
        "candidates": candidates, "config_file": CONFIG_PATH,
    }


# --------------------------------------------------------------------------- #
# 原图解析 / 下载
# --------------------------------------------------------------------------- #
def _local_mapped_path(url: str) -> Optional[str]:
    """把同源相对地址（或本机绝对地址）映射到磁盘文件。

    复用官方 output_file_from_url：/output/…、/assets/…、/api/storage-files/…。
    """
    try:
        parsed = urllib.parse.urlsplit(str(url or ""))
    except Exception:
        return None
    path = parsed.path or ""
    if not path.startswith("/"):
        return None
    netloc = (parsed.netloc or "").lower()
    if netloc and netloc not in ("localhost", "127.0.0.1", "::1", "[::1]"):
        return None  # 远程主机走 HTTP 下载
    if not (
        path.startswith("/output/")
        or path.startswith("/assets/")
        or path.startswith("/api/storage-files/")
    ):
        return None
    try:
        found = upstream.output_file_from_url(path)
    except Exception:
        return None
    if found and os.path.isfile(found):
        return found
    return None


def _copy_into_open_dir(src: str, filename: str) -> dict:
    size = os.path.getsize(src)
    if size <= 0:
        raise ValueError("原图文件为空")
    if size > MAX_BYTES:
        raise ValueError(f"原图超过大小上限（{_max_bytes_label()}）")
    dest = _unique_dest(filename)
    shutil.copyfile(src, dest)
    return {
        "local_path": dest,
        "name": os.path.basename(dest),
        "bytes": os.path.getsize(dest),
        "kind": "local-copy",
        "source_path": src,
    }


def _download_into_open_dir(url: str, filename: str) -> dict:
    import requests  # 官方依赖

    dest = _unique_dest(filename)
    total = 0
    try:
        with requests.get(
            url,
            stream=True,
            timeout=DOWNLOAD_TIMEOUT,
            headers={"User-Agent": "Infinite-Canvas-feng/1.0"},
        ) as resp:
            resp.raise_for_status()
            ctype = (resp.headers.get("content-type") or "").lower()
            if ctype and not (
                ctype.startswith("image/")
                or ctype.startswith("application/octet-stream")
                or ctype.startswith("application/x-photoshop")
            ):
                raise ValueError(f"原图地址返回的不是图片：{ctype.split(';')[0]}")
            with open(dest, "wb") as fh:
                for chunk in resp.iter_content(chunk_size=256 * 1024):
                    if not chunk:
                        continue
                    total += len(chunk)
                    if total > MAX_BYTES:
                        raise ValueError(f"原图超过大小上限（{_max_bytes_label()}）")
                    fh.write(chunk)
    except requests.RequestException as exc:
        _silent_remove(dest)
        raise ValueError(f"原图下载失败：{exc}") from exc
    except Exception:
        _silent_remove(dest)
        raise
    if total <= 0:
        _silent_remove(dest)
        raise ValueError("原图下载为空")
    return {
        "local_path": dest,
        "name": os.path.basename(dest),
        "bytes": total,
        "kind": "http-download",
        "source_url": url,
    }


def resolve_target(url, base_url: str = "", name: str = "") -> dict:
    """把前端给的原图地址解析成本地文件路径（下载到 data/ps-open）。

    支持：同源相对地址（/output、/assets、/api/storage-files、前端已解包的
    /api/media-preview?url=…）、本机绝对 http(s) 地址、远程绝对 http(s) 地址。
    解析失败抛 ValueError，错误信息直接可展示。
    """
    raw = str(url or "").strip()
    if not raw:
        raise ValueError("缺少图片地址")
    resolved = _unwrap_preview_url(raw)
    if not resolved:
        raise ValueError("缺少图片地址")
    if _looks_like_preview(resolved):
        raise ValueError("只拿到缩略图/代理地址，无法定位原图")
    filename = _safe_name(name, resolved)

    # 1) 本地文件直接映射（省一次网络往返，且最可靠）。
    local = _local_mapped_path(resolved)
    if local:
        return _copy_into_open_dir(local, filename)

    # 2) 相对地址 → 拼同源绝对地址（协议相对 //host 也支持）。
    target = resolved
    if target.startswith("//"):
        scheme = "https:" if str(base_url or "").lower().startswith("https") else "http:"
        target = scheme + target
    elif target.startswith("/"):
        if not base_url:
            raise ValueError("相对地址缺少服务基址，无法下载")
        target = urllib.parse.urljoin(base_url, target)

    # 3) 绝对 http(s) 下载。
    parsed = urllib.parse.urlsplit(target)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"不支持的地址：{raw[:200]}")
    return _download_into_open_dir(target, filename)


# --------------------------------------------------------------------------- #
# 启动 Photoshop
# --------------------------------------------------------------------------- #
def _spawn(exe_path: str, doc_path: str) -> int:
    """非阻塞启动 Photoshop.exe 并传入本地文件路径，返回子进程 pid。"""
    flags = 0
    if os.name == "nt":
        flags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(
            subprocess, "CREATE_NEW_PROCESS_GROUP", 0
        )
    proc = subprocess.Popen(
        [exe_path, doc_path],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        close_fds=True,
        creationflags=flags,
        cwd=os.path.dirname(exe_path) or None,
    )
    return int(proc.pid)


def open_in_photoshop(
    url,
    *,
    base_url: str = "",
    name: str = "",
    source: str = "",
    node_id: str = "",
    canvas_id: str = "",
    exe_override: str = "",
) -> dict:
    """下载原图并用本机 Photoshop 打开。返回结构化结果（ok/code/error/...）。"""
    # 显式指定路径（诊断用）也要过安全校验。
    if exe_override and str(exe_override).strip():
        exe_path, err = _safe_exe_path(exe_override)
        if not exe_path:
            return {
                "ok": False, "opened": False, "code": "invalid_exe",
                "error": f"指定的 Photoshop 路径不安全：{err}",
            }
        detect = {"path": exe_path, "source": "override"}
    else:
        detect = detect_photoshop()
        exe_path = detect.get("path") or ""

    if not exe_path:
        return {
            "ok": False, "opened": False, "code": "photoshop_not_found",
            "error": "未在本机找到 Photoshop，请设置 PHOTOSHOP_EXE 环境变量，"
                     "或在 data/ps_open_config.json 配置 photoshop_exe。",
            "detail": detect.get("candidates") or [],
            "config_file": CONFIG_PATH,
        }

    try:
        target = resolve_target(url, base_url=base_url, name=name)
    except ValueError as exc:
        return {
            "ok": False, "opened": False, "code": "resolve_failed",
            "error": str(exc), "url": str(url or "")[:500],
        }

    try:
        pid = _spawn(exe_path, target["local_path"])
    except Exception as exc:
        return {
            "ok": False, "opened": False, "code": "spawn_failed",
            "error": f"启动 Photoshop 失败：{exc}", "exe": exe_path,
            "file": target["local_path"],
        }

    record = {
        "at_ms": int(time.time() * 1000),
        "exe": exe_path,
        "file": target["local_path"],
        "local_path": target["local_path"],
        "bytes": target["bytes"],
        "source": str(source or ""),
        "node_id": str(node_id or ""),
        "canvas_id": str(canvas_id or ""),
        "url": str(url or "")[:1000],
        "name": target["name"],
        "pid": pid,
    }
    _remember(record)
    _persist_record(record)
    _prune_files()
    return {
        "ok": True,
        "opened": True,
        "code": "opened",
        "exe": exe_path,
        "exe_source": detect.get("source") or "",
        "pid": pid,
        "file": target["local_path"],
        "local_path": target["local_path"],
        "name": target["name"],
        "bytes": target["bytes"],
        "transport": target["kind"],
        "canvas_id": str(canvas_id or ""),
        "node_id": str(node_id or ""),
        "url": str(url or "")[:1000],
        "at_ms": record["at_ms"],
    }


# --------------------------------------------------------------------------- #
# 诊断
# --------------------------------------------------------------------------- #
def status() -> dict:
    detect = detect_photoshop()
    with _lock:
        recent = [dict(item) for item in _recent[-10:]]
    return {
        "photoshop_found": bool(detect.get("found")),
        "photoshop_exe": detect.get("path") or "",
        "source": detect.get("source") or "",
        "candidates": detect.get("candidates") or [],
        "config_file": CONFIG_PATH,
        "open_dir": OPEN_DIR,
        "records_file": RECORDS_PATH,
        "record_count": len(_load_records()),
        "max_bytes": MAX_BYTES,
        "download_timeout_s": DOWNLOAD_TIMEOUT,
        "recent": recent,
    }


def open_dir() -> str:
    return OPEN_DIR


def config_path() -> str:
    return CONFIG_PATH
