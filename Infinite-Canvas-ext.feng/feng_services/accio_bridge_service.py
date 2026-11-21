"""Accio Work Local Gateway Proxy Bridge Service.

Provides a unified interface to route AI image generation, outpainting, and editing
requests through the locally running Accio Desktop gateway (http://127.0.0.1:4097),
consuming Accio Work account credits directly for external applications.
"""
from __future__ import annotations

import base64
import glob
import json
import os
import time
from typing import Any, Dict, List, Optional, Tuple

import httpx

# ── 默认配置与常量 ────────────────────────────────────────────────────────────
DEFAULT_LOCAL_GATEWAY_URL = "http://127.0.0.1:4097"
DEFAULT_GATEWAY_USERNAME = "phoenix"
_GATEWAY_CLI_GLOB = "~/.accio/accounts/*/.accio/runtime/gateway-cli.json"

SUPPORTED_ASPECT_RATIOS = {"1:1", "16:9", "9:16", "3:4", "4:3", "2:3", "3:2", "4:5", "5:4", "21:9"}
SUPPORTED_RESOLUTIONS = {"1K", "2K"}
SUPPORTED_MODELS = {"auto", "image_standard", "image_pro", "image_ultra"}


def resolve_gateway_credentials() -> Dict[str, Any]:
    """
    动态发现并解析本机 Accio Desktop 网关地址与 Basic Auth 凭据。
    优先读取环境变量，回退读取 gateway-cli.json 交接文件。
    """
    # 1. 尝试环境变量
    url = (
        os.environ.get("ACCIO_LOCAL_GATEWAY_URL")
        or os.environ.get("ACCIO_HOST_RUNTIME_GATEWAY_URL")
        or ""
    ).strip()
    token = (os.environ.get("ACCIO_GATEWAY_TOKEN") or "").strip()
    username = (os.environ.get("ACCIO_GATEWAY_USERNAME") or DEFAULT_GATEWAY_USERNAME).strip()

    if url and token:
        return {
            "url": url.rstrip("/"),
            "username": username,
            "password": token,
            "source": "environment",
            "account_id": "current",
        }

    # 2. 回退扫描 gateway-cli.json
    pattern = os.path.expanduser(_GATEWAY_CLI_GLOB)
    candidates = []
    try:
        candidates = sorted(glob.glob(pattern), key=os.path.getmtime, reverse=True)
    except OSError:
        pass

    for path in candidates:
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict) and data.get("password"):
                acc_id = ""
                parts = path.replace("\\", "/").split("/")
                if ".accio" in parts:
                    idx = parts.index(".accio")
                    if idx > 0:
                        acc_id = parts[idx - 1]
                return {
                    "url": str(data.get("url") or DEFAULT_LOCAL_GATEWAY_URL).rstrip("/"),
                    "username": str(data.get("username") or DEFAULT_GATEWAY_USERNAME),
                    "password": str(data.get("password")),
                    "account_id": acc_id or "default",
                    "source": path,
                    "pid": data.get("pid"),
                }
        except Exception:
            continue

    return {
        "url": DEFAULT_LOCAL_GATEWAY_URL,
        "username": DEFAULT_GATEWAY_USERNAME,
        "password": token,
        "source": "fallback",
        "account_id": "unknown",
    }


def get_auth_header(credentials: Optional[Dict[str, Any]] = None) -> str:
    """生成 Basic Auth 请求头。"""
    creds = credentials or resolve_gateway_credentials()
    raw = f"{creds['username']}:{creds['password']}".encode("utf-8")
    return "Basic " + base64.b64encode(raw).decode("ascii")


async def check_gateway_health() -> Dict[str, Any]:
    """检查本地 Accio Desktop 网关的连通性与授权状态。"""
    creds = resolve_gateway_credentials()
    if not creds.get("password"):
        return {
            "connected": False,
            "error": "未检测到 Accio Desktop 运行时凭据（请确认 Accio Work 桌面端已启动并登录）",
            "credentials": creds,
        }

    target_url = f"{creds['url']}/api/health"
    headers = {
        "Authorization": get_auth_header(creds),
        "Accept": "application/json",
    }
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(target_url, headers=headers)
            connected = resp.status_code == 200
            return {
                "connected": connected,
                "status_code": resp.status_code,
                "gateway_url": creds["url"],
                "account_id": creds.get("account_id"),
                "auth_source": creds.get("source"),
            }
    except Exception as e:
        return {
            "connected": False,
            "error": f"无法连接到 Accio 本地网关 ({creds['url']}): {e}",
            "gateway_url": creds["url"],
        }


async def upload_image_to_cdn(image_data_or_path: str) -> Tuple[Optional[str], Optional[str]]:
    """
    将本地图片文件、URL 或 Base64 Data URI 上传至 Accio 本地网关 CDN 换取直链。
    返回: (cdn_url, error_message)
    """
    creds = resolve_gateway_credentials()
    if not creds.get("password"):
        return None, "未找到 Accio 网关凭据，请启动 Accio Work"

    # 1. 已经是公网 CDN / HTTPS 链接
    if image_data_or_path.startswith("http://") or image_data_or_path.startswith("https://"):
        if "alicdn.com" in image_data_or_path or "accio-ai.com" in image_data_or_path:
            return image_data_or_path, None

    # 2. 转换为 Data URI
    data_uri = ""
    if image_data_or_path.startswith("data:image/"):
        data_uri = image_data_or_path
    elif os.path.exists(image_data_or_path):
        try:
            with open(image_data_or_path, "rb") as f:
                content = f.read()
            ext = os.path.splitext(image_data_or_path)[1].lower().lstrip(".")
            mime = "image/png" if ext == "png" else ("image/webp" if ext == "webp" else "image/jpeg")
            b64 = base64.b64encode(content).decode("ascii")
            data_uri = f"data:{mime};base64,{b64}"
        except Exception as e:
            return None, f"读取本地图片失败: {e}"
    else:
        # 尝试从画布 output 路径解析
        from feng_services.outpaint_service import resolve_image_path
        local_p = resolve_image_path(image_data_or_path)
        if local_p and os.path.exists(local_p):
            with open(local_p, "rb") as f:
                content = f.read()
            b64 = base64.b64encode(content).decode("ascii")
            data_uri = f"data:image/png;base64,{b64}"
        else:
            data_uri = image_data_or_path

    # 3. 提交至网关 CDN 上传端点
    upload_url = f"{creds['url']}/api/image/cdn/upload"
    headers = {
        "Authorization": get_auth_header(creds),
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    payload = {"data": data_uri}

    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            resp = await client.post(upload_url, headers=headers, json=payload)
            if resp.status_code != 200:
                return None, f"CDN 上传失败 (HTTP {resp.status_code}): {resp.text[:300]}"
            res_json = resp.json()
            cdn_url = (
                res_json.get("url")
                or res_json.get("cdnUrl")
                or (res_json.get("data") or {}).get("url")
                or (res_json.get("data") or {}).get("cdn")
            )
            if cdn_url:
                return cdn_url, None
            return None, f"CDN 上传未返回链接: {res_json}"
    except Exception as e:
        return None, f"CDN 上传异常: {e}"


def _extract_image_url(res_body: Dict[str, Any]) -> Optional[str]:
    """从 Accio 网关响应结构中深度提取图片 URL。"""
    if not isinstance(res_body, dict):
        return None
    data = res_body.get("data") if isinstance(res_body.get("data"), dict) else res_body
    if isinstance(data, dict):
        for key in ("url", "imageUrl", "image", "cdn", "cdnUrl"):
            val = data.get(key)
            if isinstance(val, str) and val.startswith(("http://", "https://")):
                return val
        for list_key in ("images", "imageUrls", "results"):
            val_list = data.get(list_key)
            if isinstance(val_list, list) and len(val_list) > 0:
                first = val_list[0]
                if isinstance(first, str) and first.startswith(("http://", "https://")):
                    return first
                if isinstance(first, dict):
                    u = first.get("url") or first.get("imageUrl")
                    if isinstance(u, str) and u.startswith(("http://", "https://")):
                        return u
    return None


async def generate_image(
    prompt: str,
    aspect_ratio: str = "1:1",
    resolution: str = "1K",
    model_code: str = "auto",
) -> Dict[str, Any]:
    """
    【文生图接口】直接调用 Accio Work 云端生图大模型，扣除当前账号积分。
    """
    creds = resolve_gateway_credentials()
    if not creds.get("password"):
        return {"success": False, "error": "未检测到 Accio Desktop 登录态，请先启动并登录 Accio Work"}

    ratio = aspect_ratio if aspect_ratio in SUPPORTED_ASPECT_RATIOS else "1:1"
    res = resolution.upper() if resolution.upper() in SUPPORTED_RESOLUTIONS else "1K"
    model = model_code if model_code in SUPPORTED_MODELS else "auto"

    url = f"{creds['url']}/api/image/generate"
    headers = {
        "Authorization": get_auth_header(creds),
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    payload = {
        "prompt": prompt,
        "aspect_ratio": ratio,
        "resolution": res,
        "model_code": model,
        "task_type": "auto",
    }

    t0 = time.time()
    try:
        async with httpx.AsyncClient(timeout=180.0) as client:
            resp = await client.post(url, headers=headers, json=payload)
            if resp.status_code != 200:
                return {
                    "success": False,
                    "error": f"Accio 网关生成失败 (HTTP {resp.status_code}): {resp.text[:400]}",
                    "status_code": resp.status_code,
                }
            raw = resp.json()
            image_url = _extract_image_url(raw)
            if not image_url:
                return {"success": False, "error": "Accio 网关未返回生成的图片直链", "raw": raw}

            cost_ms = int((time.time() - t0) * 1000)
            return {
                "success": True,
                "url": image_url,
                "prompt": prompt,
                "aspect_ratio": ratio,
                "resolution": res,
                "model_code": model,
                "cost_ms": cost_ms,
                "raw": raw,
            }
    except Exception as exc:
        return {"success": False, "error": f"调用 Accio 生图接口异常: {exc}"}


async def edit_or_outpaint_image(
    prompt: str,
    reference_images: List[str],
    aspect_ratio: Optional[str] = None,
    resolution: str = "1K",
    must_keep: Optional[List[str]] = None,
    must_change: Optional[List[str]] = None,
    model_code: str = "auto",
) -> Dict[str, Any]:
    """
    【扩图 / 图生图 / 画面重绘接口】
    支持传入单张或多张参考图，由 Accio Work 云端多模态大模型进行无缝画面扩展与重绘。
    """
    creds = resolve_gateway_credentials()
    if not creds.get("password"):
        return {"success": False, "error": "未检测到 Accio Desktop 登录态，请先启动并登录 Accio Work"}

    if not reference_images or len(reference_images) == 0:
        return {"success": False, "error": "必须提供至少一张参考图片 (reference_images)"}

    # 1. 批量上传参考图换取云端直链
    uploaded_refs: List[str] = []
    for ref in reference_images:
        cdn_url, err = await upload_image_to_cdn(ref)
        if err or not cdn_url:
            return {"success": False, "error": f"参考图上传云端失败: {err or ref}"}
        uploaded_refs.append(cdn_url)

    url = f"{creds['url']}/api/image/edit"
    headers = {
        "Authorization": get_auth_header(creds),
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    payload: Dict[str, Any] = {
        "prompt": prompt or "extend and outpaint background seamlessly",
        "reference_images": uploaded_refs,
        "resolution": resolution.upper() if resolution.upper() in SUPPORTED_RESOLUTIONS else "1K",
        "model_code": model_code if model_code in SUPPORTED_MODELS else "auto",
        "task_type": "auto_generation",
    }
    if aspect_ratio and aspect_ratio in SUPPORTED_ASPECT_RATIOS:
        payload["aspect_ratio"] = aspect_ratio
    if must_keep:
        payload["must_keep"] = must_keep
    if must_change:
        payload["must_change"] = must_change

    t0 = time.time()
    try:
        async with httpx.AsyncClient(timeout=180.0) as client:
            resp = await client.post(url, headers=headers, json=payload)
            if resp.status_code != 200:
                return {
                    "success": False,
                    "error": f"Accio 扩图/编辑失败 (HTTP {resp.status_code}): {resp.text[:400]}",
                    "status_code": resp.status_code,
                }
            raw = resp.json()
            image_url = _extract_image_url(raw)
            if not image_url:
                return {"success": False, "error": "Accio 网关未返回生成的图片直链", "raw": raw}

            cost_ms = int((time.time() - t0) * 1000)
            return {
                "success": True,
                "url": image_url,
                "prompt": prompt,
                "reference_images": uploaded_refs,
                "aspect_ratio": aspect_ratio,
                "resolution": resolution,
                "cost_ms": cost_ms,
                "raw": raw,
            }
    except Exception as exc:
        return {"success": False, "error": f"调用 Accio 扩图/编辑接口异常: {exc}"}
