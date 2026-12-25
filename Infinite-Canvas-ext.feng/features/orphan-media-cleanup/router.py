from __future__ import annotations

from fastapi import APIRouter

import importlib

service = importlib.import_module("feng_features_orphan-media-cleanup_service")

router = APIRouter()


@router.post("/api/orphan-media-cleanup/run")
async def run_orphan_media_cleanup():
    return {"ok": True, **service.cleanup_expired()}
