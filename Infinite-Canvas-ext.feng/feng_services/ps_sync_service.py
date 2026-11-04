"""Photoshop「同步回画布」服务（feng 插件组，章 1）。

半自动链路（不做任何 watcher / 不监听 PS 是否保存）：

    浏览器弹窗点「同步回画布」
      → POST /api/custom/feng/ps-sync（multipart：canvasId/nodeId/oldUrl + localPath 或 file）
         → 本机文件（data/ps-open 里的原图，或该画布/节点记录过的路径）
            或用户刚在 Photoshop 里另存后手动选择的图片
         → 复制/保存到**画布可直接访问的存储目录**（官方 assets/input，
            走上游 output_path_for(..., 'input') / output_url_for(..., 'input')，
            与 AI 参考图同一目录，画布渲染 / 缩略图 / 下载链路天然兼容）
      → 读画布 JSON，替换目标节点里的旧图片地址（node.url / node.images[].url /
        node.generatedOutputs[]），补齐 mediaKind / natural_w / natural_h 等必要字段
      → 用上游 save_canvas 落盘（官方保存方式）→ 返回新地址，前端刷新预览

关键约束：
- 只新增 feng 自己的 service / router；官方 main.py、canvas.js、canvas.html 与
  同事的 Infinite-Canvas-ext 一律不改。
- 本机路径严格白名单：只允许 data/ps-open 目录内，或该画布/节点 ps-open 记录里的路径；
  禁止任意路径、上跳目录、符号链接逃逸、非图片扩展名。
- 上传字节做图片魔数校验（不允许把任意文件写进画布存储目录）。
- 幂等：同一个来源（本机路径 → 路径+大小+mtime；上传 → 内容 sha1）已同步过、
  且画布节点仍是那次同步的结果时，直接返回原地址，不重复复制文件、不重复写盘。
"""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import threading
import time
import uuid
from typing import Optional

import main as upstream

from feng_services import ps_open_service
from feng_services.atomic_io import atomic_write_json, safe_read_json

__all__ = [
    "sync_to_canvas",
    "find_sync_record",
    "sync_records",
    "status",
    "records_path",
    "canvas_storage_dir",
    "validate_canvas_id",
]

SERVICE_DIR = os.path.dirname(os.path.abspath(__file__))
EXT_DIR = os.path.abspath(os.path.join(SERVICE_DIR, ".."))

# 同步记录（画布/节点 → 最近一次同步结果），用于幂等与排查。
RECORDS_PATH = os.path.join(EXT_DIR, "data", "ps_sync_records.json")
KEEP_SYNC_RECORDS = 200

# 画布可访问的存储位置：官方 assets/input（与 /api/ai/upload 的参考图同目录）。
STORAGE_CATEGORY = "input"
FILE_PREFIX = "ps_sync_"
MAX_NAME = 180

# 允许从本机路径/浏览器上传进来的图片扩展名（PS 常见另存格式）。
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif", ".tif", ".tiff"}

_CANVAS_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

_lock = threading.RLock()


# --------------------------------------------------------------------------- #
# 基础工具
# --------------------------------------------------------------------------- #
def _max_bytes() -> int:
    return int(getattr(ps_open_service, "MAX_BYTES", 128 * 1024 * 1024))


def _max_label() -> str:
    limit = _max_bytes()
    if limit >= 1024 * 1024:
        return f"{limit / (1024 * 1024):.0f}MB"
    return f"{limit}B"


def records_path() -> str:
    return RECORDS_PATH


def canvas_storage_dir() -> str:
    """画布可直接访问的存储目录（官方 assets/input）。"""
    try:
        return os.path.dirname(upstream.output_path_for("probe.png", STORAGE_CATEGORY))
    except Exception:
        return os.path.abspath(os.path.join(EXT_DIR, "..", "Infinite-Canvas", "assets", "input"))


def validate_canvas_id(raw) -> tuple[str, str]:
    """画布 id 校验（与官方 canvas_path 的清洗规则一致，再收紧到安全字符集）。"""
    text = str(raw or "").strip()
    if not text:
        return "", "缺少画布 ID"
    if not _CANVAS_ID_RE.match(text):
        return "", "画布 ID 含非法字符"
    return text, ""


def _safe_name(raw, fallback: str = "canvas-image.png") -> str:
    base = os.path.basename(str(raw or "").strip().replace("\\", "/"))
    base = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", base).strip(" .")
    return (base or fallback)[:MAX_NAME]


def _stamp() -> str:
    return f"{int(time.time() * 1000)}-{uuid.uuid4().hex[:6]}"


def _silent_remove(path: Optional[str]) -> None:
    if not path:
        return
    try:
        os.remove(path)
    except OSError:
        pass


def _real(path: str) -> str:
    try:
        return os.path.realpath(os.path.abspath(path))
    except Exception:
        return os.path.abspath(path)


def _under(path: str, root: str) -> bool:
    try:
        return os.path.commonpath([_real(root), _real(path)]) == _real(root)
    except ValueError:
        return False


def _sniff_image_ext(header: bytes) -> str:
    """按文件头识别图片类型；识别不出返回空串（调用方据此拒绝）。"""
    head = bytes(header or b"")
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if head.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if head.startswith((b"GIF87a", b"GIF89a")):
        return ".gif"
    if head.startswith(b"BM"):
        return ".bmp"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return ".webp"
    if head.startswith((b"II*\x00", b"MM\x00*")):
        return ".tiff"
    if len(head) >= 12 and head[4:8] == b"ftyp":
        brand = head[8:12].lower()
        if brand in (b"avif", b"avis", b"heic", b"heix", b"hevc", b"mif1", b"msf1"):
            return ".avif"
    return ""


def _read_header(path: str, size: int = 32) -> bytes:
    try:
        with open(path, "rb") as fh:
            return fh.read(size)
    except OSError:
        return b""


def _image_dimensions(path: str) -> tuple[int, int]:
    """尽力读取图片尺寸（Pillow 可选，缺失时返回 (0,0)）。"""
    try:
        from PIL import Image  # 官方运行环境自带

        with Image.open(path) as img:
            return int(img.width or 0), int(img.height or 0)
    except Exception:
        return 0, 0


def _new_dest_name(ext: str, canvas_id: str, node_id: str, source_name: str = "") -> str:
    stem = re.sub(r"[^A-Za-z0-9_-]", "", f"{canvas_id}_{node_id}")[:48] or "canvas"
    return f"{FILE_PREFIX}{stem}_{_stamp()}{ext}"


def _storage_dest(ext: str, canvas_id: str, node_id: str) -> str:
    name = _new_dest_name(ext, canvas_id, node_id)
    try:
        path = upstream.output_path_for(name, STORAGE_CATEGORY)
    except Exception as exc:  # 官方存储助手异常时直接失败，绝不写到不确定的位置
        raise RuntimeError(f"无法定位画布存储目录：{exc}") from exc
    os.makedirs(os.path.dirname(path), exist_ok=True)
    return path


def _url_for(path: str) -> str:
    name = os.path.basename(path)
    try:
        url = upstream.output_url_for(name, STORAGE_CATEGORY)
    except Exception:
        url = ""
    if isinstance(url, str) and url:
        return url
    return "/api/storage-files/upload/" + name


# --------------------------------------------------------------------------- #
# 来源校验：本机路径（白名单）/ 浏览器上传
# --------------------------------------------------------------------------- #
def _resolve_local_source(local_path, canvas_id: str, node_id: str) -> tuple[dict, str]:
    """校验用户/前端给的「本机路径」，返回 (来源信息, 错误信息)。

    只允许：
      a) data/ps-open 目录内的文件（ps-open 下载原图的落盘处，也是 PS 打开的副本）；
      b) 该画布/节点 ps-open 记录里出现过的本机路径。
    其余（任意路径、目录、上跳、符号链接逃逸、非图片）一律拒绝。
    """
    text = str(local_path or "").strip().strip('"').strip("'")
    if not text:
        return {}, "缺少本机路径"
    if "\x00" in text:
        return {}, "路径包含非法字符"
    if not os.path.isabs(text):
        return {}, "必须是绝对路径"
    abs_path = os.path.normpath(text)
    parts = re.split(r"[\\/]+", abs_path)
    if ".." in parts:
        return {}, "路径包含上跳目录（不允许）"

    allow_open_dir = _under(abs_path, ps_open_service.open_dir())
    allowed_recorded = set()
    for raw in ps_open_service.recorded_local_paths(canvas_id, node_id):
        try:
            allowed_recorded.add(_real(raw))
        except Exception:
            continue
    allow_recorded = _real(abs_path) in allowed_recorded
    if not (allow_open_dir or allow_recorded):
        return {}, "只允许 data/ps-open 目录内的文件或本次 PS 打开记录里的路径"

    if not os.path.isfile(abs_path):
        return {}, "文件不存在（可能已被清理）"
    if os.path.islink(abs_path):
        return {}, "不允许符号链接"
    ext = os.path.splitext(abs_path)[1].lower()
    if ext not in IMAGE_EXTS:
        return {}, f"不支持的图片格式：{ext or '无扩展名'}"

    size = os.path.getsize(abs_path)
    if size <= 0:
        return {}, "文件为空"
    if size > _max_bytes():
        return {}, f"文件超过大小上限（{_max_label()}）"

    sniffed = _sniff_image_ext(_read_header(abs_path))
    if not sniffed:
        return {}, "不是受支持的图片文件（文件头校验失败）"

    try:
        mtime_ns = os.stat(abs_path).st_mtime_ns
    except OSError:
        mtime_ns = 0
    return {
        "kind": "local-path",
        "path": abs_path,
        "ext": sniffed,
        "bytes": size,
        "fingerprint": f"path:{_real(abs_path)}:{size}:{mtime_ns}",
    }, ""


def _resolve_upload(upload: Optional[dict]) -> tuple[dict, str]:
    """校验浏览器上传的图片字节。"""
    if not upload:
        return {}, ""
    data = upload.get("data") or b""
    if not isinstance(data, (bytes, bytearray)):
        return {}, "上传内容无效"
    data = bytes(data)
    if not data:
        return {}, "上传文件为空"
    if len(data) > _max_bytes():
        return {}, f"上传文件超过大小上限（{_max_label()}）"
    sniffed = _sniff_image_ext(data[:32])
    if not sniffed:
        return {}, "不是受支持的图片文件（文件头校验失败）"
    return {
        "kind": "upload",
        "data": data,
        "ext": sniffed,
        "name": _safe_name(upload.get("filename"), "ps-saved" + sniffed),
        "bytes": len(data),
        "fingerprint": "sha1:" + hashlib.sha1(data).hexdigest(),
    }, ""


# --------------------------------------------------------------------------- #
# 画布节点更新
# --------------------------------------------------------------------------- #
def _replace_url_in_node(node: dict, old_url: str, new_url: str) -> int:
    """把节点里的旧图片地址替换成新地址，返回替换处数（不含 URL 编码变体）。"""
    replaced = 0
    if isinstance(node.get("url"), str) and node["url"] == old_url:
        node["url"] = new_url
        replaced += 1
    outputs = node.get("generatedOutputs")
    if isinstance(outputs, list):
        for index, value in enumerate(outputs):
            if isinstance(value, str) and value == old_url:
                outputs[index] = new_url
                replaced += 1
    images = node.get("images")
    if isinstance(images, list):
        for item in images:
            if isinstance(item, dict) and isinstance(item.get("url"), str) and item["url"] == old_url:
                item["url"] = new_url
                replaced += 1
                if "mediaKind" in item:
                    item["mediaKind"] = "image"
                if "kind" in item:
                    item["kind"] = "image"
            elif isinstance(item, str) and item == old_url:  # 少数节点用字符串数组
                index = images.index(item)
                images[index] = new_url
                replaced += 1
    return replaced


def _url_present_in_node(node: dict, url: str) -> bool:
    if not url:
        return False
    if node.get("url") == url:
        return True
    outputs = node.get("generatedOutputs")
    if isinstance(outputs, list) and url in [v for v in outputs if isinstance(v, str)]:
        return True
    images = node.get("images")
    if isinstance(images, list):
        for item in images:
            if isinstance(item, dict) and item.get("url") == url:
                return True
            if isinstance(item, str) and item == url:
                return True
    return False


def _find_node(canvas: dict, node_id: str) -> Optional[dict]:
    nodes = canvas.get("nodes")
    if not isinstance(nodes, list):
        return None
    for node in nodes:
        if isinstance(node, dict) and str(node.get("id") or "") == node_id:
            return node
    return None


# --------------------------------------------------------------------------- #
# 同步记录（幂等）
# --------------------------------------------------------------------------- #
def _load_all_records() -> dict:
    data = safe_read_json(RECORDS_PATH, {}) or {}
    items = data.get("items") if isinstance(data, dict) else None
    return items if isinstance(items, dict) else {}


def _record_key(canvas_id: str, node_id: str) -> str:
    return f"{canvas_id}:{node_id}"


def find_sync_record(canvas_id: str, node_id: str = "") -> Optional[dict]:
    canvas_id = str(canvas_id or "").strip()
    node_id = str(node_id or "").strip()
    items = _load_all_records()
    if not canvas_id:
        return None
    if node_id:
        record = items.get(_record_key(canvas_id, node_id))
        return record if isinstance(record, dict) else None
    for key, value in items.items():
        if key.startswith(canvas_id + ":") and isinstance(value, dict):
            return value
    return None


def _save_record(canvas_id: str, node_id: str, record: dict) -> None:
    try:
        with _lock:
            items = _load_all_records()
            items[_record_key(canvas_id, node_id)] = record
            if len(items) > KEEP_SYNC_RECORDS:
                ordered = sorted(
                    items.items(), key=lambda kv: int((kv[1] or {}).get("at_ms") or 0), reverse=True
                )[:KEEP_SYNC_RECORDS]
                items = dict(ordered)
            atomic_write_json(RECORDS_PATH, {"version": 1, "items": items})
    except Exception:
        pass


def sync_records(limit: int = 20) -> list[dict]:
    items = _load_all_records()
    rows = [dict(value) for value in items.values() if isinstance(value, dict)]
    rows.sort(key=lambda row: int(row.get("at_ms") or 0), reverse=True)
    return rows[: max(1, int(limit or 20))]


# --------------------------------------------------------------------------- #
# 主流程
# --------------------------------------------------------------------------- #
def sync_to_canvas(
    canvas_id,
    node_id,
    *,
    old_url: str = "",
    local_path: str = "",
    upload: Optional[dict] = None,
) -> dict:
    """把 PS 保存后的图片同步回画布节点。返回结构化结果（ok/code/error/...）。

    upload 优先于 local_path（前端只有在拿不到本机路径时才让用户选文件）。
    """
    canvas_id, err = validate_canvas_id(canvas_id)
    if err:
        return {"ok": False, "code": "invalid_canvas", "error": err}
    node_id = str(node_id or "").strip()
    if not node_id:
        return {"ok": False, "code": "invalid_node", "error": "缺少画布节点 ID"}

    # 1) 读取画布 + 定位节点
    try:
        canvas = upstream.load_canvas(canvas_id)
    except Exception as exc:
        detail = getattr(exc, "detail", None)
        if detail == "画布已在回收站":
            return {"ok": False, "code": "canvas_trashed", "error": "画布已在回收站"}
        return {"ok": False, "code": "canvas_not_found", "error": f"读取画布失败：{exc}"}
    if not isinstance(canvas, dict):
        return {"ok": False, "code": "canvas_not_found", "error": "画布数据异常"}
    node = _find_node(canvas, node_id)
    if node is None:
        return {"ok": False, "code": "node_not_found", "error": f"画布中找不到节点 {node_id}"}

    old_url = str(old_url or "").strip()

    # 2) 校验来源
    source, err = _resolve_upload(upload)
    if err:
        return {"ok": False, "code": "invalid_source", "error": err}
    if not source:
        source, err = _resolve_local_source(local_path, canvas_id, node_id)
        if err:
            code = "path_rejected" if local_path else "missing_source"
            if not local_path:
                err = "未提供图片来源：请在 Photoshop 保存后重新点「同步回画布」，或手动选择已保存的图片"
            return {"ok": False, "code": code, "error": err}

    # 3) 幂等：同一来源已同步过，且画布仍是那次结果 → 不重复复制/写盘
    previous = find_sync_record(canvas_id, node_id) or {}
    if previous.get("url") and previous.get("fingerprint") == source["fingerprint"] \
            and _url_present_in_node(node, str(previous.get("url") or "")):
        return {
            "ok": True,
            "idempotent": True,
            "code": "already_synced",
            "canvas_id": canvas_id,
            "node_id": node_id,
            "url": previous.get("url"),
            "name": previous.get("name") or "",
            "local_path": previous.get("local_path") or "",
            "bytes": previous.get("bytes") or 0,
            "replaced": 0,
            "source": previous.get("source") or source["kind"],
            "updated_at": int(canvas.get("updated_at") or 0),
        }

    # 4) 落到画布可访问的存储目录
    ext = source["ext"] if source["ext"] in IMAGE_EXTS else ".png"
    try:
        dest = _storage_dest(ext, canvas_id, node_id)
        if source["kind"] == "upload":
            with open(dest, "wb") as fh:
                fh.write(source["data"])
        else:
            shutil.copyfile(source["path"], dest)
    except Exception as exc:
        _silent_remove(locals().get("dest") or "")
        return {"ok": False, "code": "copy_failed", "error": f"保存到画布存储目录失败：{exc}"}

    size = os.path.getsize(dest)
    if size <= 0:
        _silent_remove(dest)
        return {"ok": False, "code": "copy_failed", "error": "写入后文件为空"}
    new_url = _url_for(dest)
    dest_name = os.path.basename(dest)

    # 5) 替换节点里的旧地址
    replaced = 0
    if old_url:
        replaced += _replace_url_in_node(node, old_url, new_url)
    if replaced == 0 and str(node.get("type") or "") == "image" and isinstance(node.get("url"), str):
        node["url"] = new_url
        replaced = 1
    if replaced == 0 and not old_url and isinstance(node.get("url"), str):
        node["url"] = new_url
        replaced = 1
    if replaced == 0:
        _silent_remove(dest)
        return {
            "ok": False,
            "code": "no_target_url",
            "error": "在该节点里没有找到要替换的图片地址（可能与画布当前状态不一致，请刷新画布后重试）",
            "old_url": old_url,
        }

    # 6) 必要字段：类型 / 尺寸 / 溯源标记
    width, height = _image_dimensions(dest)
    if str(node.get("type") or "") == "image":
        node["mediaKind"] = "image"
        if width and height:
            node["natural_w"] = width
            node["natural_h"] = height
        if not str(node.get("name") or "").strip():
            node["name"] = dest_name
    node["psSync"] = {
        "at_ms": int(time.time() * 1000),
        "url": new_url,
        "name": dest_name,
        "source": source["kind"],
        "source_path": source.get("path") or "",
        "replaced": replaced,
        "old_url": old_url,
    }

    # 7) 用上游（官方）保存方式落盘
    try:
        upstream.save_canvas(canvas)
    except Exception as exc:
        _silent_remove(dest)
        return {"ok": False, "code": "save_failed", "error": f"保存画布失败：{exc}"}

    updated_at = int(canvas.get("updated_at") or 0)
    _save_record(canvas_id, node_id, {
        "at_ms": int(time.time() * 1000),
        "canvas_id": canvas_id,
        "node_id": node_id,
        "url": new_url,
        "name": dest_name,
        "local_path": dest,
        "source": source["kind"],
        "source_path": source.get("path") or "",
        "source_name": source.get("name") or "",
        "fingerprint": source["fingerprint"],
        "bytes": size,
        "old_url": old_url,
        "replaced": replaced,
        "updated_at": updated_at,
    })
    return {
        "ok": True,
        "idempotent": False,
        "code": "synced",
        "canvas_id": canvas_id,
        "node_id": node_id,
        "url": new_url,
        "name": dest_name,
        "local_path": dest,
        "bytes": size,
        "replaced": replaced,
        "old_url": old_url,
        "source": source["kind"],
        "width": width,
        "height": height,
        "updated_at": updated_at,
    }


def status(limit: int = 10) -> dict:
    detect = ps_open_service.status()
    return {
        "storage_dir": canvas_storage_dir(),
        "storage_category": STORAGE_CATEGORY,
        "records_file": RECORDS_PATH,
        "record_count": len(_load_all_records()),
        "records": sync_records(limit),
        "open_dir": ps_open_service.open_dir(),
        "open_records_file": ps_open_service.record_path(),
        "open_record_count": len(ps_open_service.records()),
        "max_bytes": _max_bytes(),
        "image_exts": sorted(IMAGE_EXTS),
        "photoshop_found": bool(detect.get("photoshop_found")),
    }
