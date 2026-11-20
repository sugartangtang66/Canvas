"""FastAPI APIRouter for the Upscale Node feature."""
from __future__ import annotations

from typing import Optional
from fastapi import APIRouter
from pydantic import BaseModel, Field

from feng_services import upscale_service as service

router = APIRouter(prefix="/api/ext/upscale", tags=["feng-upscale"])


class UpscaleProcessRequest(BaseModel):
    image_url: str = Field(..., description="输入的图片 URL、相对 /output 路径或 Data URL")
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
    """提交本地图片超分放大任务。"""
    result = service.process_upscale(
        image_source=request.image_url,
        model_name=request.model_name,
        scale=request.scale or 2,
        face_enhance=request.face_enhance or False,
        denoise_level=request.denoise_level or 1,
    )
    return result
