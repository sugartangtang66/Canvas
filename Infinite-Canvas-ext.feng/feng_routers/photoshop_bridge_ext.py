"""Photoshop 联动桥 API（feng 插件组）。

    POST   /api/custom/feng/ps-edits               入队「用 PS 编辑这张图」
    GET    /api/custom/feng/ps-edits/pending       面板拉取待处理请求
    POST   /api/custom/feng/ps-edits/{id}/ack      面板回执（处理完）
    POST   /api/custom/feng/ps-edits/heartbeat     面板心跳（= 在线标记）
    GET    /api/custom/feng/ps-edits/status        网页查询面板是否在线（友好降级用）
    DELETE /api/custom/feng/ps-edits/pending       清空队列（调试）

官方 Infinite-Canvas 代码零改动：路由挂在 feng 插件组自己的 APIRouter 上。
"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from feng_services import ps_bridge_service
from feng_services.atomic_io import now_ms

router = APIRouter(prefix="/api/custom/feng/ps-edits", tags=["feng-photoshop-bridge"])


class PsEditRequest(BaseModel):
    url: str = Field("", description="原图地址（相对 /output/... 或绝对 http(s) 均可）")
    name: Optional[str] = Field(None, description="文件名（用于 PS 临时文件命名）")
    source: Optional[str] = Field("canvas", description="来源：lightbox | image-edit | canvas")
    nodeId: Optional[str] = Field(None, description="画布节点 id（可选，便于排查）")
    webOrigin: Optional[str] = Field(None, description="发起页面的 origin（诊断用）")


@router.get("/status")
async def ps_edit_status():
    return ps_bridge_service.status()


@router.post("")
async def create_ps_edit(request: PsEditRequest):
    try:
        record, created = ps_bridge_service.enqueue(
            request.url,
            name=request.name or "",
            source=request.source or "canvas",
            node_id=request.nodeId or "",
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {
        "ok": True,
        "request": record,
        "created": created,
        "ps_connected": ps_bridge_service.status()["ps_connected"],
        "pending": len(ps_bridge_service.list_pending()),
    }


@router.get("/pending")
async def list_ps_edits():
    pending = ps_bridge_service.list_pending()
    return {"requests": pending, "server_ms": now_ms()}


@router.post("/heartbeat")
async def ps_edit_heartbeat():
    pending = ps_bridge_service.heartbeat()
    return {"ok": True, "ps_connected": True, "pending": pending}


@router.post("/{request_id}/ack")
async def ack_ps_edit(request_id: str):
    removed = ps_bridge_service.ack(request_id)
    return {"ok": True, "removed": removed, "pending": len(ps_bridge_service.list_pending())}


@router.delete("/pending")
async def clear_ps_edits():
    return {"ok": True, "removed": ps_bridge_service.clear()}
