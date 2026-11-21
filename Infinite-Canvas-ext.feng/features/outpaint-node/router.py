"""FastAPI APIRouter for the Outpaint (Canvas Expansion) Node feature."""
from __future__ import annotations

from typing import List, Optional
from fastapi import APIRouter
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from feng_services import outpaint_service as service

router = APIRouter(prefix="/api/ext/outpaint", tags=["feng-outpaint"])


class OutpaintProcessRequest(BaseModel):
    image_url: Optional[str] = Field(None, description="输入的单张图片 URL、相对 /output 路径或 Data URL")
    image_urls: Optional[List[str]] = Field(None, description="批量输入的图片 URL 列表")
    top: int = Field(0, description="上方外扩像素数 (>= 0)")
    bottom: int = Field(0, description="下方外扩像素数 (>= 0)")
    left: int = Field(0, description="左侧外扩像素数 (>= 0)")
    right: int = Field(0, description="右侧外扩像素数 (>= 0)")
    fill_mode: str = Field("ai_outpaint_model", description="填充扩展模式：ai_outpaint_model / ai_outpaint / transparent / solid / edge_blur / edge_replicate")
    solid_color: Optional[str] = Field("#FFFFFF", description="纯色垫充颜色 Hex 码")
    prompt: Optional[str] = Field("", description="AI 外延提示词")
    generate_mask: Optional[bool] = Field(True, description="是否同时生成黑白 Mask 掩膜")
    run_model: Optional[bool] = Field(False, description="是否调用 AI 生图模型进行重绘推理")
    provider_id: Optional[str] = Field("", description="指定的生图 API Provider ID")
    model: Optional[str] = Field("", description="指定的生图模型名称")


@router.get("/modes")
async def list_modes():
    """获取支持的画面扩展模式列表。"""
    return {
        "modes": service.get_supported_fill_modes(),
    }


@router.post("/process")
async def process_outpaint_api(request: OutpaintProcessRequest):
    """提交扩图任务（支持单图与多图批量，非阻塞线程池执行）。"""
    if request.image_urls and len(request.image_urls) > 0:
        return await run_in_threadpool(
            service.process_outpaint_batch,
            image_sources=request.image_urls,
            top=request.top,
            bottom=request.bottom,
            left=request.left,
            right=request.right,
            fill_mode=request.fill_mode,
            solid_color=request.solid_color or "#FFFFFF",
            prompt=request.prompt or "",
            generate_mask=True if request.generate_mask is not False else False,
            run_model=bool(request.run_model),
            provider_id=request.provider_id or "",
            model=request.model or "",
        )

    return await run_in_threadpool(
        service.process_outpaint,
        image_source=request.image_url or "",
        top=request.top,
        bottom=request.bottom,
        left=request.left,
        right=request.right,
        fill_mode=request.fill_mode,
        solid_color=request.solid_color or "#FFFFFF",
        prompt=request.prompt or "",
        generate_mask=True if request.generate_mask is not False else False,
        run_model=bool(request.run_model),
        provider_id=request.provider_id or "",
        model=request.model or "",
    )
