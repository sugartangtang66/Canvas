"""HTTP routes for the independent Ziniao TikTok publisher node."""
from __future__ import annotations

import importlib.util
import asyncio
import time
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from fastapi import APIRouter, File, Request, UploadFile
from fastapi.responses import JSONResponse


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    "tk_ziniao_publish_service", ROOT / "services" / "ziniao_publish_service.py"
)
if spec is None or spec.loader is None:
    raise RuntimeError("Unable to load Ziniao publish service")
service_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(service_module)
service = service_module.service
ZiniaoPublishError = service_module.ZiniaoPublishError

router = APIRouter(tags=["tk-ziniao"])
LOOPBACK = {"127.0.0.1", "localhost", "::1"}
UPLOADS = ROOT / "data" / "uploads" / "ziniao"


def failure(message: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"ok": False, "error": message}, status_code=status)


def _require_local_write(request: Request) -> None:
    client_host = (request.client.host if request.client else "").lower()
    if client_host not in LOOPBACK:
        raise ZiniaoPublishError("紫鸟接口仅允许本机请求")
    origin = request.headers.get("origin") or request.headers.get("referer")
    if not origin:
        return
    try:
        parsed = urlparse(origin)
        request_host = (request.url.hostname or "").lower()
        if parsed.scheme not in {"http", "https"} or parsed.hostname not in LOOPBACK:
            raise ValueError()
        if request_host not in LOOPBACK:
            raise ValueError()
        if parsed.port and request.url.port and parsed.port != request.url.port:
            raise ValueError()
    except (TypeError, ValueError) as error:
        raise ZiniaoPublishError("请求来源不是 TK 本机页面") from error


def _check_local_write(request: Request):
    try:
        _require_local_write(request)
    except ZiniaoPublishError as error:
        return failure(str(error), 403)
    return None


@router.get("/api/tk/ziniao/stores")
async def ziniao_stores(request: Request):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": await asyncio.to_thread(service.stores)}
    except ZiniaoPublishError as error:
        return failure(str(error), 503)


@router.post("/api/tk/ziniao/store/open")
async def ziniao_open_store(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": await asyncio.to_thread(service.open_store, payload)}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.post("/api/tk/ziniao/navigate-publish")
async def ziniao_navigate_publish(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": await asyncio.to_thread(service.navigate_to_publishing_page, payload)}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.post("/api/tk/ziniao/video-history")
async def ziniao_video_history(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": await asyncio.to_thread(service.register_video_history, payload)}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.post("/api/tk/ziniao/publish-calendar")
async def ziniao_publish_calendar_record(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        result = await asyncio.to_thread(service.record_publish_calendar_task, payload)
        return {"ok": True, "data": result}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.get("/api/tk/ziniao/publish-calendar/{task_id}")
async def ziniao_publish_calendar_task(
    request: Request,
    task_id: str,
    shop_name: str,
    country_code: str,
    account_id: str,
):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        result = await asyncio.to_thread(service.get_publish_calendar_task, {
            "task_id": task_id,
            "shop_name": shop_name,
            "country_code": country_code,
            "account_id": account_id,
        })
        if result is None:
            return failure("发布日历记录不存在或已删除", 404)
        return {"ok": True, "data": result}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.delete("/api/tk/ziniao/publish-calendar/{task_id}")
async def ziniao_publish_calendar_delete(request: Request, task_id: str):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        result = await asyncio.to_thread(service.delete_publish_calendar_task, task_id)
        return {"ok": True, "data": result}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.get("/api/tk/ziniao/publish-calendar")
async def ziniao_publish_calendar_list(
    request: Request,
    shop_name: str,
    country_code: str,
    account_id: str,
    from_date: str,
    to_date: str,
):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        result = await asyncio.to_thread(service.list_publish_calendar_tasks, {
            "shop_name": shop_name,
            "country_code": country_code,
            "account_id": account_id,
            "from_date": from_date,
            "to_date": to_date,
        })
        return {"ok": True, "data": result}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.post("/api/tk/ziniao/debug-cleanup")
async def ziniao_debug_cleanup(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": await asyncio.to_thread(service.close_debug_upload_window, payload)}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.get("/api/tk/ziniao/session/status")
async def ziniao_session_status(request: Request, store_id: str, force: bool = False):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": await asyncio.to_thread(service.session_status, store_id, force)}
    except ZiniaoPublishError as error:
        return failure(str(error), 503)


@router.post("/api/tk/ziniao/session/check")
async def ziniao_session_check(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": await asyncio.to_thread(service.session_status, payload.get("store_id", ""), True)}
    except ZiniaoPublishError as error:
        return failure(str(error), 503)


@router.post("/api/tk/ziniao/lease/acquire")
async def ziniao_acquire_task_lease(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        await asyncio.to_thread(service._acquire_task_lease, payload)
        return {"ok": True, "data": {"acquired": True}}
    except ZiniaoPublishError as error:
        return failure(str(error), 409)


@router.post("/api/tk/ziniao/lease/release")
async def ziniao_release_task_lease(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    await asyncio.to_thread(service.release_task_lease, payload)
    return {"ok": True, "data": {"released": True}}


@router.get("/api/tk/ziniao/accounts")
async def ziniao_accounts(request: Request, store_id: str, refresh: bool = False):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": await asyncio.to_thread(service.accounts, store_id, refresh)}
    except ZiniaoPublishError as error:
        return failure(str(error), 503)


@router.get("/api/tk/ziniao/region-accounts")
async def ziniao_region_accounts(request: Request, store_id: str, refresh: bool = False):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": await asyncio.to_thread(service.region_accounts, store_id, refresh)}
    except ZiniaoPublishError as error:
        return failure(str(error), 503)


@router.post("/api/tk/ziniao/media")
async def ziniao_upload_media(request: Request, file: UploadFile = File(...)):
    denied = _check_local_write(request)
    if denied:
        await file.close()
        return denied
    suffix = Path(file.filename or "").suffix.lower()
    video_suffixes = {".mp4", ".mov", ".m4v", ".webm", ".mkv"}
    cover_suffixes = {".jpg", ".jpeg", ".png", ".webp"}
    if suffix not in video_suffixes | cover_suffixes:
        await file.close()
        return failure("仅支持 MP4、MOV、WebM 视频或 JPG、PNG、WebP 封面")
    max_bytes = 64 * 1024 * 1024 if suffix in video_suffixes else 5 * 1024 * 1024
    UPLOADS.mkdir(parents=True, exist_ok=True)
    target = UPLOADS / f"{uuid.uuid4().hex}{suffix}"
    size = 0
    try:
        with target.open("xb") as stream:
            while chunk := await file.read(1024 * 1024):
                size += len(chunk)
                if size > max_bytes:
                    raise ZiniaoPublishError("视频最大 64 MiB，封面最大 5 MiB")
                await asyncio.to_thread(stream.write, chunk)
        if not size:
            raise ZiniaoPublishError("上传文件为空")
        url = f"/api/tk/media/{target.name}"
        return {"ok": True, "data": {
            "video_path": url, "cover_path": url, "url": url,
            "media": {"url": url, "path": url},
            "kind": "cover" if suffix in cover_suffixes else "video",
            "name": file.filename, "size": size,
        }}
    except ZiniaoPublishError as error:
        target.unlink(missing_ok=True)
        return failure(str(error), 413)
    except OSError:
        target.unlink(missing_ok=True)
        return failure("无法保存文件，请检查 TK 本地磁盘空间", 500)
    finally:
        await file.close()


@router.post("/api/tk/ziniao/prepare")
async def ziniao_prepare(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        job = await __import__("asyncio").to_thread(service.prepare, payload)
        return JSONResponse({"ok": True, "data": {"prepared": bool(job.get("prepared")), "job": job, "result": job.get("result")}}, status_code=202)
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.post("/api/tk/ziniao/upload")
async def ziniao_upload_video(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        result = await __import__("asyncio").to_thread(service.upload_video, payload)
        return JSONResponse({"ok": True, "data": result}, status_code=202)
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.post("/api/tk/ziniao/upload-status")
async def ziniao_upload_status(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        result = await asyncio.to_thread(service.inspect_upload, payload)
        return {"ok": True, "data": result}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.post("/api/tk/ziniao/select-account")
async def ziniao_select_account(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        result = await __import__("asyncio").to_thread(service.select_account, payload)
        return {"ok": True, "data": result}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.post("/api/tk/ziniao/prepare-form")
async def ziniao_prepare_form(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        result = await __import__("asyncio").to_thread(service.prepare_form, payload)
        return JSONResponse({"ok": True, "data": result}, status_code=202)
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.post("/api/tk/ziniao/audit")
async def ziniao_audit(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        result = await __import__("asyncio").to_thread(service.audit_form, payload)
        return {"ok": True, "data": result}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.post("/api/tk/ziniao/submit")
async def ziniao_submit(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        result = await __import__("asyncio").to_thread(service.submit_form, payload)
        return {"ok": True, "data": result}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.post("/api/tk/ziniao/inspect-products")
async def ziniao_inspect_products(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        result = await __import__("asyncio").to_thread(service.inspect_products, payload)
        return {"ok": True, "data": result}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.post("/api/tk/ziniao/select-product")
async def ziniao_select_product(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        result = await __import__("asyncio").to_thread(service.select_product, payload)
        return {"ok": True, "data": result}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.get("/api/tk/ziniao/jobs/{job_id}")
async def ziniao_job(request: Request, job_id: str):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": {"job": await __import__("asyncio").to_thread(service.get, job_id)}}
    except ZiniaoPublishError as error:
        return failure(str(error), 404)


__all__ = ["router"]


@router.get("/api/tk/ziniao/context")
async def ziniao_context(request: Request, store_id: str):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": await asyncio.to_thread(service.context, store_id)}
    except ZiniaoPublishError as error:
        return failure(str(error), 503)


@router.get("/api/tk/ziniao/cli-config")
async def ziniao_cli_config_status(request: Request):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": await asyncio.to_thread(service.cli_config_status)}
    except ZiniaoPublishError as error:
        return failure(str(error), 503)


@router.post("/api/tk/ziniao/cli-config")
async def ziniao_cli_config_update(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": await asyncio.to_thread(service.configure_cli_api_key, payload)}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)


@router.post("/api/tk/ziniao/{context_action}")
async def ziniao_context_action(context_action: str, request: Request, payload: dict[str, Any]):
    if context_action not in {"list-shops", "list-countries", "switch-shop", "switch-country"}:
        return failure("不支持的操作", 404)
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": await asyncio.to_thread(service.context_action, context_action, payload)}
    except ZiniaoPublishError as error:
        return failure(str(error), 400)
