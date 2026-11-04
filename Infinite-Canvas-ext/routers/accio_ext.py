from __future__ import annotations

from typing import Any, Dict

from fastapi import APIRouter

from services.accio_gateway_service import call_tool, gateway_status, search_tools


router = APIRouter(prefix="/api/custom/accio", tags=["custom-accio"])


@router.get("/status")
async def read_status():
    return {"ok": True, "data": gateway_status()}


@router.get("/tools")
async def read_tools(keyword: str = "image"):
    return {"ok": True, "data": await search_tools(keyword)}


@router.post("/tool")
async def proxy_tool(payload: Dict[str, Any]):
    name = str(payload.get("name") or "").strip()
    arguments = payload.get("arguments") if isinstance(payload.get("arguments"), dict) else {}
    return {"ok": True, "data": await call_tool(name, arguments)}
