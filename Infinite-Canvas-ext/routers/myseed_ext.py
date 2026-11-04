import httpx
from fastapi import APIRouter

from services.myseed_video_service import fetch_myseed_models

router = APIRouter(prefix="/api/custom/myseed", tags=["myseed"])


@router.get("/models")
async def models():
    async with httpx.AsyncClient(timeout=20) as client:
        return {"models": await fetch_myseed_models(client)}
