from typing import Any, Dict

from fastapi import APIRouter

from services.video_defaults_service import load_video_defaults, save_video_defaults


router = APIRouter(prefix="/api/custom/video-defaults", tags=["custom-video-defaults"])


@router.get("")
async def read_video_defaults():
    return {"ok": True, "data": load_video_defaults()}


@router.put("")
async def write_video_defaults(payload: Dict[str, Any]):
    return {"ok": True, "data": save_video_defaults(payload)}
