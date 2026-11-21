"""FastAPI APIRouter for the Upscale Node feature."""
from __future__ import annotations

from typing import List, Optional
from fastapi import APIRouter
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from feng_services import upscale_service as service

router = APIRouter(prefix="/api/ext/upscale", tags=["feng-upscale"])


class UpscaleProcessRequest(BaseModel):
    image_url: Optional[str] = Field(None, description="输入的单张图片 URL、相对 /output 路径或 Data URL")
    image_urls: Optional[List[str]] = Field(None, description="批量输入的图片 URL 列表")
    model_name: str = Field("realesrgan_x4plus", description="放大模型名称")
    scale: int = Field(2, description="放大倍率 (2, 4, 8)")
    face_enhance: Optional[bool] = Field(False, description="是否启用人脸五官精修重构 (CodeFormer/GFPGAN)")
    denoise_level: Optional[int] = Field(1, description="降噪强度 (0-3)")


@router.get("/models")
async def list_models():
    """获取支持的图片放大超分辨率模型与硬件加速状态。"""
    return {
        "models": service.get_supported_upscale_models(),
    }


@router.post("/process")
async def process_upscale_api(request: UpscaleProcessRequest):
    """提交本地图片超分放大任务（支持单图与多图批量，非阻塞线程池执行）。"""
    if request.image_urls and len(request.image_urls) > 0:
        return await run_in_threadpool(
            service.process_upscale_batch,
            image_sources=request.image_urls,
            model_name=request.model_name,
            scale=request.scale or 2,
            face_enhance=request.face_enhance or False,
            denoise_level=request.denoise_level or 1,
        )

    return await run_in_threadpool(
        service.process_upscale,
        image_source=request.image_url or "",
        model_name=request.model_name,
        scale=request.scale or 2,
        face_enhance=request.face_enhance or False,
        denoise_level=request.denoise_level or 1,
    )
