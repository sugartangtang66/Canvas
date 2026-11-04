"""Photoshop「同步回画布」API（feng 插件组，章 1）。

    POST /api/custom/feng/ps-sync               multipart/form-data（前端主用）
                                                canvasId / nodeId / oldUrl
                                                + localPath（用记录的本机路径）或 file（浏览器选文件）
    POST /api/custom/feng/ps-sync/local-path    application/json（同一逻辑的 JSON 变体，便于脚本/自测）
    GET  /api/custom/feng/ps-sync/records       查询某画布/节点最近一次同步记录（幂等判断/排查）
    GET  /api/custom/feng/ps-sync/status        诊断：存储目录、记录、大小上限

语义：把 Photoshop 里保存后的图片落盘到画布可访问的存储目录，并把 target 节点
（node.url / node.images[].url / node.generatedOutputs[]）里的旧地址替换成新地址，
用上游 save_canvas 保存。重复提交同一来源是幂等的（返回原地址，不重复复制/写盘）。

官方 Infinite-Canvas 与同事插件零改动；本模块只新增路由。
"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, File, Form, UploadFile
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

import main as upstream

from feng_services import ps_sync_service

router = APIRouter(prefix="/api/custom/feng/ps-sync", tags=["feng-photoshop-sync"])

# 业务错误码 → HTTP 状态码（错误体仍是结构化 JSON，前端可直接读）。
_STATUS_BY_CODE = {
    "invalid_canvas": 400,
    "invalid_node": 400,
    "missing_source": 400,
    "invalid_source": 400,
    "canvas_not_found": 404,
    "canvas_trashed": 404,
    "node_not_found": 404,
    "path_rejected": 403,
    "no_target_url": 409,
    "copy_failed": 500,
    "save_failed": 500,
}


def _respond(result: dict, *, broadcast: bool = False) -> JSONResponse:
    if result.get("ok"):
        status_code = 200
    else:
        status_code = _STATUS_BY_CODE.get(str(result.get("code") or ""), 500)
    return JSONResponse(status_code=status_code, content=result)


async def _broadcast(canvas_id: str, updated_at: int) -> None:
    """通知其它打开的画布页面（与官方 PUT /api/canvases/{id} 行为一致）。"""
    try:
        manager = getattr(upstream, "manager", None)
        if manager is not None and hasattr(manager, "broadcast_canvas_updated"):
            await manager.broadcast_canvas_updated(canvas_id, int(updated_at or 0))
    except Exception:
        pass


class PsSyncLocalPathRequest(BaseModel):
    canvasId: str = Field(..., description="画布 id")
    nodeId: str = Field(..., description="目标节点 id")
    oldUrl: Optional[str] = Field("", description="要被替换掉的旧图片地址（可选）")
    localPath: Optional[str] = Field("", description="本机图片路径（仅限 data/ps-open 或记录过的路径）")


@router.get("/status")
async def ps_sync_status():
    return ps_sync_service.status()


@router.get("/records")
async def ps_sync_records(canvasId: str = "", nodeId: str = ""):
    if canvasId and nodeId:
        record = ps_sync_service.find_sync_record(canvasId, nodeId)
        return {"ok": True, "record": record}
    return {"ok": True, "records": ps_sync_service.sync_records(20)}


@router.post("")
async def ps_sync(
    canvasId: str = Form(""),
    nodeId: str = Form(""),
    oldUrl: str = Form(""),
    localPath: str = Form(""),
    file: Optional[UploadFile] = File(None),
):
    """multipart 入口：优先使用上传文件；没有文件时用本机路径。"""
    upload = None
    if file is not None:
        limit = ps_sync_service._max_bytes()
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = await file.read(256 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > limit:
                return _respond({
                    "ok": False,
                    "code": "invalid_source",
                    "error": f"上传文件超过大小上限（{ps_sync_service._max_label()}）",
                })
            chunks.append(chunk)
        upload = {
            "data": b"".join(chunks),
            "filename": file.filename or "",
            "content_type": file.content_type or "",
        }

    result = ps_sync_service.sync_to_canvas(
        canvasId,
        nodeId,
        old_url=oldUrl or "",
        local_path=localPath or "",
        upload=upload,
    )
    if result.get("ok") and not result.get("idempotent"):
        await _broadcast(str(result.get("canvas_id") or ""), int(result.get("updated_at") or 0))
    return _respond(result)


@router.post("/local-path")
async def ps_sync_local_path(payload: PsSyncLocalPathRequest):
    """JSON 入口：只按本机路径同步（路径白名单由 service 强制）。"""
    result = ps_sync_service.sync_to_canvas(
        payload.canvasId,
        payload.nodeId,
        old_url=payload.oldUrl or "",
        local_path=payload.localPath or "",
    )
    if result.get("ok") and not result.get("idempotent"):
        await _broadcast(str(result.get("canvas_id") or ""), int(result.get("updated_at") or 0))
    return _respond(result)
