"""Combined Photoshop router (bridge, open, sync)."""
from __future__ import annotations

from fastapi import APIRouter

from feng_routers.photoshop_bridge_ext import router as photoshop_bridge_ext_router
from feng_routers.ps_open_ext import router as ps_open_ext_router
from feng_routers.ps_sync_ext import router as ps_sync_ext_router

router = APIRouter()
router.include_router(photoshop_bridge_ext_router)
router.include_router(ps_open_ext_router)
router.include_router(ps_sync_ext_router)
