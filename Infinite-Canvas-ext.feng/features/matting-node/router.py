"""FastAPI APIRouter for the Matting Node feature."""
from __future__ import annotations

from typing import List, Optional
from fastapi import APIRouter
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from feng_services import matting_service as service

router = APIRouter(prefix="/api/ext/matting", tags=["feng-matting"])


class MattingProcessRequest(BaseModel):
    image_url: Optional[str] = Field(None, description="输入的单张图片 URL、相对 /output 路径或 Data URL")
    image_urls: Optional[List[str]] = Field(None, description="批量输入的图片 URL 列表")
    model_name: str = Field("birefnet_rmbg", description="抠图模型名称")
    output_mode: str = Field("rgba", description="输出模式：rgba (透明通道) / mask (遮罩) / solid (纯色底)")
    solid_color: Optional[str] = Field("#FFFFFF", description="纯色背景替换颜色 Hex 码")
    feather_radius: Optional[int] = Field(0, description="边缘羽化半径 (0-20)")
    erode_dilate: Optional[int] = Field(0, description="边缘腐蚀/膨胀像素 (-10 到 +10)")


@router.get("/models")
async def list_models():
    """获取支持的抠图模型与当前运行环境状态。"""
    return {
        "models": service.get_supported_matting_models(),
        "has_rembg": service.check_rembg_available(),
    }


@router.post("/process")
async def process_matting_api(request: MattingProcessRequest):
    """提交本地抠图任务（支持单图与多图批量，非阻塞线程池执行）。"""
    if request.image_urls and len(request.image_urls) > 0:
        return await run_in_threadpool(
            service.process_matting_batch,
            image_sources=request.image_urls,
            model_name=request.model_name,
            output_mode=request.output_mode,
            solid_color=request.solid_color or "#FFFFFF",
            feather_radius=request.feather_radius or 0,
            erode_dilate=request.erode_dilate or 0,
        )

    return await run_in_threadpool(
        service.process_matting,
        image_source=request.image_url or "",
        model_name=request.model_name,
        output_mode=request.output_mode,
        solid_color=request.solid_color or "#FFFFFF",
        feather_radius=request.feather_radius or 0,
        erode_dilate=request.erode_dilate or 0,
    )
