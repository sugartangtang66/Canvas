from __future__ import annotations

import asyncio
import json
import importlib.util
import os
import re
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any
from urllib.error import URLError
from urllib.parse import quote, urlparse
from urllib.request import Request as UrlRequest, urlopen

from fastapi import APIRouter, File, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse


TK_ROOT = Path(__file__).resolve().parents[1]
STATIC_ROOT = TK_ROOT / "static"
spec = importlib.util.spec_from_file_location("tk_publish_service", TK_ROOT / "services" / "publish_service.py")
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
service = module.service
BC_LOGIN_URL = "https://business-suite.tiktok.com/upload"
BC_DEBUG_URL = "http://127.0.0.1:9334"
BC_BROWSER_SCRIPT = TK_ROOT / "tools" / "start-debug-browser.bat"
ZINIAO_JOBS = TK_ROOT / "data" / "ziniao-publish-jobs"
BC_UPLOADS = module.UPLOADS / "bc"
ZINIAO_UPLOADS = module.UPLOADS / "ziniao"

router = APIRouter(tags=["tk-extension"])


_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
_upload_cleanup_guard = threading.Lock()
_last_upload_cleanup = 0.0


def _require_local_write(request: Request) -> None:
    """Reject cross-origin writes before they can affect the BC session.

    The TK service is local by design.  Same-origin browser requests carry an
    Origin header; command-line clients on the same machine may omit it, so a
    missing header is accepted only when the peer itself is loopback.
    """
    client_host = (request.client.host if request.client else "").lower()
    if client_host not in _LOOPBACK_HOSTS:
        raise module.PublishError("TK API 仅允许本机请求")
    origin = request.headers.get("origin") or request.headers.get("referer")
    if not origin:
        return
    try:
        parsed = urlparse(origin)
    except ValueError as error:
        raise module.PublishError("请求来源无效") from error
    if parsed.scheme not in {"http", "https"} or parsed.hostname not in _LOOPBACK_HOSTS:
        raise module.PublishError("请求来源不是 TK 本机页面")
    request_host = (request.url.hostname or "").lower()
    if request_host not in _LOOPBACK_HOSTS:
        raise module.PublishError("TK 服务地址不是本机地址")
    try:
        origin_port, request_port = parsed.port, request.url.port
    except ValueError as error:
        raise module.PublishError("请求来源端口无效") from error
    if origin_port and request_port and origin_port != request_port:
        raise module.PublishError("请求来源端口不匹配")


def _check_local_write(request: Request):
    try:
        _require_local_write(request)
    except module.PublishError as error:
        return failure(str(error), 403)
    return None


@router.get("/tk", include_in_schema=False)
async def tk_workbench(request: Request):
    denied = _check_local_write(request)
    if denied:
        return denied
    return FileResponse(STATIC_ROOT / "index.html")


@router.get("/api/tk/manifest")
async def tk_manifest(request: Request) -> dict[str, Any]:
    denied = _check_local_write(request)
    if denied:
        return denied
    return {
        "ok": True,
        "data": {
            "id": "infinite-canvas-tk-ext",
            "version": "0.2.0",
            "modules": ["products", "accounts", "schedules", "publishing", "ziniao-preparation"],
            "status": "bc-and-ziniao-session-adapters",
        },
    }


@router.get("/api/tk/health")
async def tk_health(request: Request) -> dict[str, Any]:
    denied = _check_local_write(request)
    if denied:
        return denied
    return {
        "ok": True,
        "data": {
            "service": "tk-extension",
            "status": "ready",
            "storage": "local",
            "publisher": "bc-session-adapter",
            "ziniaoPublisher": "ziniao-cdp-preparation",
            "maxVideoBytes": module.MAX_BYTES,
        },
    }


@router.get("/api/tk/accounts")
@router.get("/api/tk/bc/accounts", include_in_schema=False)
async def tk_accounts(request: Request, refresh: bool = False):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": await asyncio.to_thread(service.accounts, refresh)}
    except module.PublishError as error:
        return failure(str(error), 503)


def _launch_bc_browser() -> dict[str, Any]:
    """Start the dedicated CDP browser without handling any login material."""
    # Reuse an existing debug profile when possible.  Starting another Chrome
    # process against the same user-data-dir can leave the browser locked and
    # makes the login state appear to disappear.
    try:
        current = _debug_browser_status()
        if current.get("cdp_connected"):
            endpoint = os.environ.get("TK_CDP_HTTP", BC_DEBUG_URL).rstrip("/")
            try:
                # Chrome/Edge expose this local endpoint for creating a tab;
                # the URL contains no session data and stays on the BC origin.
                request = UrlRequest(f"{endpoint}/json/new?{quote(BC_LOGIN_URL, safe='')}", method="PUT")
                with urlopen(request, timeout=2) as response:
                    opened = 200 <= response.status < 300
            except OSError:
                opened = False
            if opened:
                return {"url": BC_LOGIN_URL, "debugger": endpoint, "opened": True, "reused": True}
    except Exception:
        pass
    if not BC_BROWSER_SCRIPT.is_file():
        raise module.PublishError("BC 浏览器启动脚本不存在，请检查 TK 扩展文件")
    flags = 0
    if os.name == "nt":
        flags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) | getattr(subprocess, "DETACHED_PROCESS", 0)
    try:
        subprocess.Popen(
            ["cmd.exe", "/d", "/c", str(BC_BROWSER_SCRIPT)],
            cwd=str(TK_ROOT),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=flags,
            close_fds=True,
        )
    except OSError as error:
        raise module.PublishError(f"无法启动 BC 登录浏览器：{error}") from error
    return {"url": BC_LOGIN_URL, "debugger": BC_DEBUG_URL, "opened": True}


@router.post("/api/tk/bc/open")
@router.post("/api/tk/bc/login/open", include_in_schema=False)
@router.get("/api/tk/bc/login/open", include_in_schema=False)
async def tk_open_bc_browser(request: Request):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": await asyncio.to_thread(_launch_bc_browser)}
    except module.PublishError as error:
        return failure(str(error), 503)


def _debug_browser_status() -> dict[str, Any]:
    """Inspect CDP target metadata without reading cookies or page contents."""
    endpoint = os.environ.get("TK_CDP_HTTP", BC_DEBUG_URL).rstrip("/")
    parsed_endpoint = urlparse(endpoint)
    if parsed_endpoint.scheme not in {"http", "https"} or parsed_endpoint.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise module.PublishError("TK_CDP_HTTP 必须指向本机调试浏览器地址")
    try:
        with urlopen(f"{endpoint}/json/list", timeout=1.5) as response:
            import json
            targets = json.loads(response.read().decode("utf-8"))
    except (OSError, ValueError, URLError):
        return {
            "state": "browser_not_running",
            "cdp_connected": False,
            "bc_page_open": False,
            "upload_page_open": False,
            "login_required": False,
            "page_count": 0,
            "debugger": endpoint,
        }
    if not isinstance(targets, list):
        targets = []
    pages = []
    for target in targets:
        if target.get("type") != "page":
            continue
        try:
            page = urlparse(str(target.get("url") or ""))
        except ValueError:
            continue
        if page.scheme == "https" and page.netloc == "business-suite.tiktok.com":
            pages.append(page)
    upload = next((page for page in pages if page.path == "/upload"), None)
    login = next((page for page in pages if "/login" in page.path), None)
    state = "login_required" if login else ("bc_page_open" if pages else "browser_connected")
    return {
        "state": state,
        "cdp_connected": True,
        "bc_page_open": bool(pages),
        "upload_page_open": bool(upload),
        "login_required": bool(login),
        "page_count": len(pages),
        "page_path": (upload or login or pages[0]).path if (upload or login or pages) else "",
        "debugger": endpoint,
    }


@router.get("/api/tk/bc/session/status")
@router.get("/api/tk/bc/login/status", include_in_schema=False)
async def tk_bc_session_status(request: Request, probe: bool = False):
    denied = _check_local_write(request)
    if denied:
        return denied
    """Return quick browser state; probe=True also validates and refreshes accounts."""
    try:
        status = await asyncio.to_thread(_debug_browser_status)
        if probe and status["cdp_connected"] and status["bc_page_open"]:
            try:
                data = await asyncio.wait_for(asyncio.to_thread(service.accounts, True), timeout=35)
                status.update(state="connected", login_required=False,
                              account_count=len((data or {}).get("accounts") or []),
                              accounts_cached=True)
            except (module.PublishError, asyncio.TimeoutError) as error:
                status.update(state="login_required", login_required=True,
                              accounts_cached=False, error=str(error))
        return {"ok": True, "data": status}
    except module.PublishError as error:
        return failure(str(error), 400)


@router.post("/api/tk/bc/session/check")
async def tk_check_bc_session(request: Request):
    denied = _check_local_write(request)
    if denied:
        return denied
    """Validate the live BC session and refresh the in-memory account cache."""
    try:
        data = await asyncio.to_thread(service.accounts, True)
        accounts = data.get("accounts") if isinstance(data, dict) else []
        return {
            "ok": True,
            "data": {
                **(data if isinstance(data, dict) else {}),
                "status": "connected",
                "accountCount": len(accounts or []),
            },
        }
    except module.PublishError as error:
        return failure(str(error), 503)


def failure(message, status=400):
    return JSONResponse({"ok": False, "error": message}, status_code=status)


def _cleanup_uploads() -> None:
    """Keep browser uploads bounded without touching files used by live jobs."""
    global _last_upload_cleanup
    with _upload_cleanup_guard:
        current = time.time()
        if current - _last_upload_cleanup < 300:
            return
        _last_upload_cleanup = current
        cutoff = current - 14 * 86400
        max_bytes = 2 * 1024 * 1024 * 1024
        referenced: set[str] = set()
        # BC and Ziniao intentionally share the physical upload directory,
        # but persist jobs in different directories. Scan both stores before
        # applying TTL/capacity cleanup so one adapter cannot delete media
        # that the other adapter still needs.
        for jobs_dir in (module.JOBS, ZINIAO_JOBS):
            try:
                job_files = jobs_dir.glob("*.json")
            except OSError:
                continue
            for job_file in job_files:
                try:
                    job = json.loads(job_file.read_text(encoding="utf-8"))
                    request = job.get("request") or {}
                    result = job.get("result") or {}
                    candidates = [request, result, job]
                    for record in candidates:
                        if not isinstance(record, dict):
                            continue
                        for key in ("video_path", "cover_path", "video", "cover"):
                            value = record.get(key)
                            if value:
                                raw = str(value)
                                if raw.startswith("/api/tk/media/"):
                                    raw = raw.rsplit("/", 1)[-1].split("?", 1)[0]
                                    # The URL is shared by both adapters; keep
                                    # both namespaced copies protected until
                                    # their own job records expire.
                                    for upload_root in (BC_UPLOADS, ZINIAO_UPLOADS, module.UPLOADS):
                                        referenced.add(str((upload_root / Path(raw).name).resolve()))
                                    continue
                                referenced.add(str(Path(value).resolve()))
                    for key in ("video_name", "cover_name"):
                        name = str(job.get(key) or "").strip()
                        if name:
                            for upload_root in (BC_UPLOADS, ZINIAO_UPLOADS, module.UPLOADS):
                                referenced.add(str((upload_root / Path(name).name).resolve()))
                except (OSError, ValueError, TypeError):
                    continue
        try:
            files = sorted((path for path in BC_UPLOADS.iterdir() if path.is_file()), key=lambda path: path.stat().st_mtime)
        except OSError:
            return
        total = 0
        for path in files:
            try:
                stat = path.stat()
            except OSError:
                continue
            expired = stat.st_mtime < cutoff and str(path.resolve()) not in referenced
            if expired or total + stat.st_size > max_bytes:
                if str(path.resolve()) in referenced:
                    total += stat.st_size
                    continue
                try:
                    path.unlink()
                except OSError:
                    total += stat.st_size
                continue
            total += stat.st_size


@router.post("/api/tk/media")
async def tk_upload_media(request: Request, file: UploadFile = File(...)):
    denied = _check_local_write(request)
    if denied:
        await file.close()
        return denied
    suffix = Path(file.filename or "").suffix.lower()
    if suffix not in {".mp4", ".mov", ".m4v", ".webm", ".mkv", ".jpg", ".png"}:
        await file.close()
        return failure("请选择视频或封面文件")
    BC_UPLOADS.mkdir(parents=True, exist_ok=True)
    await asyncio.to_thread(_cleanup_uploads)
    target = BC_UPLOADS / (uuid.uuid4().hex + suffix)
    size = 0
    try:
        with target.open("xb") as stream:
            while chunk := await file.read(1024 * 1024):
                size += len(chunk)
                limit = 5 * 1024 * 1024 if suffix in {".jpg", ".png"} else module.MAX_BYTES
                if size > limit:
                    raise module.PublishError("封面大小限制为 5 MiB" if limit < module.MAX_BYTES else "当前视频大小限制为 64 MiB")
                await asyncio.to_thread(stream.write, chunk)
        if not size:
            raise module.PublishError("上传文件为空")
        return {"ok": True, "data": {"video_path": str(target), "url": "/api/tk/media/" + target.name, "kind": "cover" if suffix in {".jpg", ".png"} else "video", "name": file.filename, "size": size}}
    except module.PublishError as error:
        target.unlink(missing_ok=True)
        return failure(str(error), 413)
    except OSError:
        target.unlink(missing_ok=True)
        return failure("文件保存失败，请检查磁盘空间", 500)
    finally:
        await file.close()


@router.get("/api/tk/media/{name}")
async def tk_media(request: Request, name: str):
    denied = _check_local_write(request)
    if denied:
        return denied
    if not re.fullmatch(r"[a-f0-9]{32}\.(mp4|mov|m4v|webm|mkv|jpg|jpeg|png|webp)", name):
        return failure("视频不存在", 404)
    candidates = (BC_UPLOADS / name, ZINIAO_UPLOADS / name, module.UPLOADS / name)
    target = next((candidate for candidate in candidates if candidate.is_file()), None)
    return FileResponse(target) if target else failure("视频不存在", 404)


@router.post("/api/tk/publish-jobs")
async def tk_create_publish_job(request: Request, payload: dict[str, Any]):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        job = await asyncio.to_thread(service.create, payload)
        return JSONResponse({"ok": True, "data": {"job": job}}, status_code=202)
    except module.PublishError as error:
        return failure(str(error))


@router.get("/api/tk/publish-jobs/{task_id}")
async def tk_publish_job(request: Request, task_id: str):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": {"job": service.get(task_id)}}
    except module.PublishError as error:
        return failure(str(error), 404)


@router.post("/api/tk/publish-jobs/{task_id}/verify")
async def tk_verify_publish_job(request: Request, task_id: str):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        return {"ok": True, "data": {"job": service.verify(task_id)}}
    except module.PublishError as error:
        return failure(str(error), 404)


@router.post("/api/tk/publish-jobs/{task_id}/retry")
async def tk_retry_publish_job(request: Request, task_id: str):
    denied = _check_local_write(request)
    if denied:
        return denied
    try:
        job = await asyncio.to_thread(service.retry, task_id)
        return JSONResponse({"ok": True, "data": {"job": job}}, status_code=202)
    except module.PublishError as error:
        return failure(str(error))

