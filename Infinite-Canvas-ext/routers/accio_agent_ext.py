from typing import Any, List

from fastapi import APIRouter, status
from pydantic import BaseModel, Field

from services.accio_agent_gateway_service import (
    ACCIO_AGENT_IMAGE_MODEL,
    ACCIO_AGENT_VIDEO_MODEL,
    agent_gateway_status,
    estimate_accio_agent_video,
    generate_accio_agent_image,
    query_accio_agent_video,
    submit_accio_agent_video,
)
from services.accio_phoenix_direct_service import direct_session_diagnostics


router = APIRouter(prefix="/api/custom/accio-agent", tags=["custom-accio-agent"])


class AccioAgentImageRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=12000)
    reference_images: List[Any] = Field(default_factory=list, max_items=14)
    size: str = "1024x1024"
    aspect_ratio: str = ""
    resolution: str = ""
    quality: str = "standard"
    model: str = ACCIO_AGENT_IMAGE_MODEL


class AccioAgentVideoRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=12000)
    images: List[Any] = Field(default_factory=list, max_items=14)
    videos: List[str] = Field(default_factory=list, max_items=1)
    mode: str = ""
    aspect_ratio: str = ""
    duration: int = 10
    resolution: str = ""
    model: str = ACCIO_AGENT_VIDEO_MODEL


@router.get("/status")
async def read_status():
    return {"ok": True, "data": await agent_gateway_status()}


@router.get("/diagnostics")
async def read_diagnostics(check_upstream: bool = True):
    return {"ok": True, "data": await direct_session_diagnostics(check_upstream=check_upstream)}


@router.post("/images")
async def generate_image(payload: AccioAgentImageRequest):
    image, meta = await generate_accio_agent_image(
        payload.prompt,
        payload.size,
        payload.quality,
        payload.model,
        reference_images=payload.reference_images,
        aspect_ratio=payload.aspect_ratio,
        resolution=payload.resolution,
    )
    return {"ok": True, "data": {"image": image, "provider": meta["provider"], "model": meta["model"]}}


@router.post("/videos/estimate")
async def estimate_video(payload: AccioAgentVideoRequest):
    result = await estimate_accio_agent_video(payload)
    return {"ok": True, "data": result.get("data") or result}


@router.post("/videos", status_code=status.HTTP_202_ACCEPTED)
async def submit_video(payload: AccioAgentVideoRequest):
    return {"ok": True, "data": await submit_accio_agent_video(payload)}


@router.get("/videos/{task_id:path}")
async def read_video(task_id: str):
    return {"ok": True, "data": await query_accio_agent_video(task_id)}
