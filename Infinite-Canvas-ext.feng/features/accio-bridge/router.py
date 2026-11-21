"""FastAPI APIRouter for Accio Work Local Gateway Proxy Bridge."""
from __future__ import annotations

from typing import List, Optional
from fastapi import APIRouter
from pydantic import BaseModel, Field

from feng_services import accio_bridge_service as bridge

router = APIRouter(prefix="/api/ext/accio-bridge", tags=["feng-accio-bridge"])


class TextToImageRequest(BaseModel):
    prompt: str = Field(..., description="生图提示词（支持中文与英文）")
    aspect_ratio: Optional[str] = Field("1:1", description="画面宽高比：1:1 / 16:9 / 9:16 / 3:4 / 4:3 / 2:3 / 3:2 等")
    resolution: Optional[str] = Field("1K", description="画质分辨率：1K / 2K")
    model_code: Optional[str] = Field("auto", description="模型类型：auto / image_standard / image_pro / image_ultra")


class OutpaintOrEditRequest(BaseModel):
    prompt: Optional[str] = Field("", description="扩图引导或重绘提示词")
    reference_images: List[str] = Field(..., description="参考图片列表（支持图片 URL、本地路径或 Base64 Data URI）")
    aspect_ratio: Optional[str] = Field(None, description="目标画面宽高比（可选）")
    resolution: Optional[str] = Field("1K", description="画质分辨率：1K / 2K")
    must_keep: Optional[List[str]] = Field(None, description="画面必须保留的特征描述")
    must_change: Optional[List[str]] = Field(None, description="画面必须修改/扩充的特征描述")
    model_code: Optional[str] = Field("auto", description="模型类型：auto / image_standard / image_pro / image_ultra")


class UploadImageRequest(BaseModel):
    image_data: str = Field(..., description="本地图片路径、URL 或 Base64 Data URI")


@router.get("/status")
async def get_bridge_status():
    """查询 Accio Desktop 本地网关连通状态与当前登录账号。"""
    return await bridge.check_gateway_health()


@router.post("/generate")
async def generate_image_api(request: TextToImageRequest):
    """
    【文生图接口】外部软件传入提示词与比例，直接消耗 Accio Work 会员积分生成图片。
    """
    return await bridge.generate_image(
        prompt=request.prompt,
        aspect_ratio=request.aspect_ratio or "1:1",
        resolution=request.resolution or "1K",
        model_code=request.model_code or "auto",
    )


@router.post("/outpaint")
@router.post("/edit")
async def edit_image_api(request: OutpaintOrEditRequest):
    """
    【AI 扩图 / 图生图接口】外部软件传入参考图与提示词，自动上传云端并执行多模态大模型扩图重绘。
    """
    return await bridge.edit_or_outpaint_image(
        prompt=request.prompt or "",
        reference_images=request.reference_images,
        aspect_ratio=request.aspect_ratio,
        resolution=request.resolution or "1K",
        must_keep=request.must_keep,
        must_change=request.must_change,
        model_code=request.model_code or "auto",
    )


@router.post("/upload")
async def upload_image_api(request: UploadImageRequest):
    """
    【图片上传 CDN 接口】将本地图片或 Base64 换取 Accio 云端 CDN 直链。
    """
    cdn_url, err = await bridge.upload_image_to_cdn(request.image_data)
    if err:
        return {"success": False, "error": err}
    return {"success": True, "url": cdn_url}
