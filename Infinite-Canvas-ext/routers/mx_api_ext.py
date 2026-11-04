from typing import Any, Dict, Iterable, List, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from services.mx_api_config_service import (
    build_mxapi_preview,
    get_mx_model,
    get_mx_models,
    get_mx_provider,
    import_legacy_config_if_needed,
    load_mx_config,
    reseed_mx_config,
    save_mx_config,
    resolve_mxapi_reference_images,
    update_mx_provider,
    upsert_mx_model,
)


router = APIRouter(prefix="/api/custom/mx", tags=["custom-mx"])


class MxPreviewRequest(BaseModel):
    prompt: str = ""
    size: str = ""
    quality: str = ""
    reference_images: List[Any] = Field(default_factory=list)
    resolve_references: bool = False


class MxProviderPatch(BaseModel):
    name: Optional[str] = None
    base_url: Optional[str] = None
    api_key: Optional[str] = None
    enabled: Optional[bool] = None
    primary: Optional[bool] = None
    image_request_mode: Optional[str] = None
    image_edit_route: Optional[str] = None
    model_order: Optional[List[str]] = None


class MxModelPatch(BaseModel):
    name: Optional[str] = None
    kind: Optional[str] = None
    enabled: Optional[bool] = None
    base_url: Optional[str] = None
    api_key: Optional[str] = None
    submit_path: Optional[str] = None
    task_path: Optional[str] = None
    request: Optional[Dict[str, Any]] = None
    defaults: Optional[Dict[str, Any]] = None
    extra_body: Optional[Dict[str, Any]] = None
    notes: Optional[str] = None


@router.get("/config")
async def read_config():
    config = import_legacy_config_if_needed()
    return {"ok": True, "data": config}


@router.put("/config")
async def write_config(payload: Dict[str, Any]):
    config = save_mx_config(payload)
    return {"ok": True, "data": config}


@router.post("/reseed")
async def reseed_config():
    config = reseed_mx_config()
    return {"ok": True, "data": config}


@router.get("/provider")
async def read_provider():
    return {"ok": True, "data": get_mx_provider()}


@router.put("/provider")
async def write_provider(payload: MxProviderPatch):
    config = update_mx_provider(payload.dict(exclude_none=True))
    return {"ok": True, "data": config["provider"]}


@router.get("/models")
async def read_models():
    return {"ok": True, "data": get_mx_models()}


@router.get("/models/{model_id}")
async def read_model(model_id: str):
    return {"ok": True, "data": get_mx_model(model_id)}


@router.put("/models/{model_id}")
async def write_model(model_id: str, payload: MxModelPatch):
    patch = payload.dict(exclude_none=True)
    if not patch:
        raise HTTPException(status_code=400, detail="没有可保存的模型字段")
    config = upsert_mx_model(model_id, patch)
    model = (config.get("models") or {}).get(model_id)
    return {"ok": True, "data": model}


@router.post("/models/{model_id}/preview")
async def preview_model(model_id: str, payload: MxPreviewRequest):
    preview = build_mxapi_preview(
        model_id,
        prompt=payload.prompt,
        size=payload.size,
        quality=payload.quality,
        reference_images=payload.reference_images,
    )
    if payload.resolve_references and payload.reference_images:
        model = preview["model"]
        preview["resolved_reference_images"] = await resolve_mxapi_reference_images(model, payload.reference_images)
    return {"ok": True, "data": preview}
