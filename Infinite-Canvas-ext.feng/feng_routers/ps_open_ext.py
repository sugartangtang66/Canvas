"""Photoshop 本机直接打开 API（feng 插件组）。

    POST /api/custom/feng/ps-open          下载原图并用本机 Photoshop 打开
    GET  /api/custom/feng/ps-open/status   探测结果 / 下载目录 / 最近成功记录

与旧 UXP 队列（/api/custom/feng/ps-edits）相互独立：本接口不依赖面板在线，
失败时由前端回退到旧队列。官方 Infinite-Canvas 代码零改动。
"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from feng_services import ps_open_service

router = APIRouter(prefix="/api/custom/feng/ps-open", tags=["feng-photoshop-open"])

# 业务错误码 → HTTP 状态码（错误体仍是结构化 JSON，前端可直接读）。
_STATUS_BY_CODE = {
    "resolve_failed": 400,
    "invalid_exe": 400,
    "photoshop_not_found": 503,
    "spawn_failed": 500,
}


class PsOpenRequest(BaseModel):
    url: str = Field("", description="原图地址（同源相对 /output/... 或绝对 http(s)）")
    name: Optional[str] = Field(None, description="文件名（用于本地落盘命名，可选）")
    source: Optional[str] = Field("canvas", description="来源：lightbox | image-edit | canvas")
    nodeId: Optional[str] = Field(None, description="画布节点 id（可选，便于排查 / 同步回画布）")
    canvasId: Optional[str] = Field(None, description="画布 id（同步回画布用，记录 canvas↔本机文件）")
    webOrigin: Optional[str] = Field(None, description="发起页面的 origin（诊断用）")
    exe: Optional[str] = Field(None, description="诊断用：显式指定 Photoshop.exe（仍做安全校验）")


@router.get("/status")
async def ps_open_status():
    return ps_open_service.status()


@router.get("/records")
async def ps_open_records(canvasId: str = "", nodeId: str = ""):
    """查询某画布/节点最近一次 ps-open 记录（含 local_path），供「同步回画布」使用。

    - 带 canvasId + nodeId：返回该节点最近一次记录（没有则 record=null）。
      record.local_path 就是 PS 打开过的本机副本路径，也是同步接口的路径白名单来源。
    - 不带参数：返回最近 20 条记录（排查/诊断）。
    """
    if canvasId and nodeId:
        return {"ok": True, "record": ps_open_service.find_record(canvasId, nodeId)}
    recent = ps_open_service.records()[:20]
    return {"ok": True, "records": recent}


@router.post("")
async def ps_open(request: PsOpenRequest, http_request: Request):
    result = ps_open_service.open_in_photoshop(
        request.url,
        base_url=str(http_request.base_url),
        name=request.name or "",
        source=request.source or "canvas",
        node_id=request.nodeId or "",
        canvas_id=request.canvasId or "",
        exe_override=request.exe or "",
    )
    if result.get("ok"):
        return JSONResponse(status_code=200, content=result)
    code = str(result.get("code") or "")
    status_code = _STATUS_BY_CODE.get(code, 500)
    return JSONResponse(status_code=status_code, content=result)
