from typing import Any, Dict

from fastapi import APIRouter

from services.online_defaults_service import load_online_defaults, save_online_defaults


router = APIRouter(prefix="/api/custom/online-defaults", tags=["custom-online-defaults"])


@router.get("")
async def read_online_defaults():
    return {"ok": True, "data": load_online_defaults()}


@router.put("")
async def write_online_defaults(payload: Dict[str, Any]):
    return {"ok": True, "data": save_online_defaults(payload)}
