from __future__ import annotations

import base64
import ipaddress
import json
import os
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

import httpx
from fastapi import HTTPException


_GATEWAY_CACHE_LOCK = threading.Lock()
_GATEWAY_PATH_CACHE: Dict[tuple[str, tuple[str, ...]], tuple[float, Path]] = {}
_GATEWAY_CONFIG_CACHE: Dict[str, tuple[tuple[int, int], Dict[str, Any]]] = {}
_GATEWAY_PATH_CACHE_TTL_SECONDS = 1.0
_GATEWAY_CONFIG_CACHE_MAX = 16


ACCIO_PROVIDER_ID = "accio"
ACCIO_IMAGE_MODELS = [
    "commandGeneratePic",
    "imageGenerate",
    "imageExtraction",
    "imageHighDefinition",
    "imageDetails",
]
ACCIO_VIDEO_MODELS = ["commandVideoGenerate"]
ACCIO_MODEL_ALIASES = {
    "commandGeneratePic": "指令生图",
    "imageGenerate": "场景生图",
    "imageExtraction": "抠图",
    "imageHighDefinition": "高清修复",
    "imageDetails": "细节增强",
    "commandVideoGenerate": "商品视频",
}
DEFAULT_REFERENCE_IMAGE_URL = "https://dummyimage.com/512x512/111111/ffffff.jpg&text=BLACK+CAP"
ACCIO_VALID_IMAGE_ABILITIES = {
    "imageGenerate",
    "imageExtraction",
    "imageColorChange",
    "imageOptimize",
    "imageCustomLogo",
    "imageHighDefinition",
    "imageDetails",
    "imageModelGenerate",
    "commandGeneratePic",
    "textCommandGeneratePic",
    "imageTrans",
    "marketingSellPoint",
    "wholeHouseCustomization",
    "productionProcess",
    "textEdit",
    "imageReEdit",
    "imageResize",
}
ACCIO_EMPTY_PROMPT_ABILITIES = {
    "imageExtraction",
    "imageHighDefinition",
    "imageDetails",
}
ACCIO_REFERENCE_UPLOAD_MODEL = {
    "id": "accio-reference-upload",
    "request": {
        "reference_limit": 20,
        "reference_transport": "public-or-upload",
    },
}


def accio_provider_stub() -> Dict[str, Any]:
    return {
        "id": ACCIO_PROVIDER_ID,
        "name": "Accio",
        "base_url": "http://localhost:4097",
        "protocol": "accio",
        "image_request_mode": "accio",
        "enabled": True,
        "primary": False,
        "image_models": ACCIO_IMAGE_MODELS[:],
        "chat_models": [],
        "video_models": ACCIO_VIDEO_MODELS[:],
        "model_aliases": ACCIO_MODEL_ALIASES.copy(),
        "has_key": True,
        "key_preview": "local gateway",
    }


def is_accio_provider(provider: Any = None, provider_id: str = "") -> bool:
    pid = str(provider_id or "").strip().lower()
    if pid == ACCIO_PROVIDER_ID:
        return True
    if isinstance(provider, dict):
        return str(provider.get("id") or "").strip().lower() == ACCIO_PROVIDER_ID
    return False


def accio_accounts_dirs() -> List[Path]:
    """Return all supported Accio account roots for the current machine."""
    candidates = [Path(os.path.expanduser("~")) / ".accio" / "accounts"]
    accio_home = str(os.environ.get("ACCIO_HOME") or "").strip()
    if accio_home:
        root = Path(accio_home).expanduser()
        candidates.append(root if root.name.lower() == "accounts" else root / "accounts")
    for env_name in ("APPDATA", "LOCALAPPDATA"):
        value = str(os.environ.get(env_name) or "").strip()
        if value:
            candidates.append(Path(value) / "Accio" / "accounts")
    result = []
    seen = set()
    for path in candidates:
        key = os.path.normcase(os.path.abspath(str(path)))
        if key in seen:
            continue
        seen.add(key)
        result.append(path)
    return result


def _accounts_dir() -> Path:
    return accio_accounts_dirs()[0]


def _gateway_config_path(account_id: str = "") -> Path:
    roots = accio_accounts_dirs()
    cache_key = (
        str(account_id or ""),
        tuple(os.path.normcase(os.path.abspath(str(path))) for path in roots),
    )
    now = time.monotonic()
    with _GATEWAY_CACHE_LOCK:
        cached = _GATEWAY_PATH_CACHE.get(cache_key)
    if cached and now < cached[0] and cached[1].is_file():
        return cached[1]
    if account_id:
        for accounts_dir in roots:
            candidate = accounts_dir / account_id / ".accio" / "runtime" / "gateway-cli.json"
            if candidate.is_file():
                with _GATEWAY_CACHE_LOCK:
                    _GATEWAY_PATH_CACHE[cache_key] = (now + _GATEWAY_PATH_CACHE_TTL_SECONDS, candidate)
                return candidate
        raise HTTPException(status_code=503, detail=f"Accio gateway-cli.json not found for account: {account_id}")
    candidates: List[tuple[int, Path]] = []
    for accounts_dir in roots:
        for candidate in accounts_dir.glob("*/.accio/runtime/gateway-cli.json"):
            try:
                candidates.append((candidate.stat().st_mtime_ns, candidate))
            except OSError:
                continue
    if not candidates:
        root_labels = ", ".join(str(path) for path in roots)
        raise HTTPException(status_code=503, detail=f"Accio gateway-cli.json not found in supported account roots: {root_labels}")
    path = max(candidates, key=lambda item: item[0])[1]
    with _GATEWAY_CACHE_LOCK:
        _GATEWAY_PATH_CACHE[cache_key] = (now + _GATEWAY_PATH_CACHE_TTL_SECONDS, path)
        while len(_GATEWAY_PATH_CACHE) > _GATEWAY_CONFIG_CACHE_MAX:
            _GATEWAY_PATH_CACHE.pop(next(iter(_GATEWAY_PATH_CACHE)), None)
    return path


def load_gateway_config(account_id: str = "") -> Dict[str, Any]:
    path = _gateway_config_path(account_id)
    key = os.path.normcase(os.path.abspath(str(path)))
    try:
        stat = path.stat()
        signature = (stat.st_mtime_ns, stat.st_size)
        with _GATEWAY_CACHE_LOCK:
            cached = _GATEWAY_CONFIG_CACHE.get(key)
        if cached and cached[0] == signature:
            return dict(cached[1])
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Failed to read Accio gateway config: {exc}") from exc
    account = path.parts[-4] if len(path.parts) >= 4 else ""
    config = {
        "path": str(path),
        "account_id": account,
        "url": str(data.get("url") or "http://localhost:4097").rstrip("/"),
        "ws_url": str(data.get("wsUrl") or ""),
        "username": str(data.get("username") or "phoenix"),
        "password": str(data.get("password") or ""),
        "auth_mode": str(data.get("authMode") or ""),
        "pid": data.get("pid"),
        "created_at": str(data.get("createdAt") or ""),
    }
    with _GATEWAY_CACHE_LOCK:
        _GATEWAY_CONFIG_CACHE[key] = (signature, config)
        while len(_GATEWAY_CONFIG_CACHE) > _GATEWAY_CONFIG_CACHE_MAX:
            _GATEWAY_CONFIG_CACHE.pop(next(iter(_GATEWAY_CONFIG_CACHE)), None)
    return dict(config)


def _mask_secret(value: str, keep: int = 4) -> str:
    if not value:
        return ""
    if len(value) <= keep * 2:
        return "*" * len(value)
    return f"{value[:keep]}...{value[-keep:]}"


def gateway_status() -> Dict[str, Any]:
    config = load_gateway_config()
    return {
        "accountId": config["account_id"],
        "tokenLocation": config["path"],
        "url": config["url"],
        "wsUrl": config["ws_url"],
        "authMode": config["auth_mode"],
        "username": config["username"],
        "passwordMasked": _mask_secret(config["password"]),
        "pid": config["pid"],
        "createdAt": config["created_at"],
    }


def _auth_header(config: Dict[str, Any]) -> str:
    raw = f"{config['username']}:{config['password']}".encode("utf-8")
    return "Basic " + base64.b64encode(raw).decode("ascii")


async def _request_gateway(method: str, path: str, *, json_body: Optional[Dict[str, Any]] = None, timeout: float = 60) -> Dict[str, Any]:
    config = load_gateway_config()
    url = f"{config['url']}{path}"
    headers = {
        "Accept": "application/json",
        "Authorization": _auth_header(config),
        "User-Agent": "infinite-canvas-accio-ext/1.0",
    }
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(connect=20.0, read=timeout, write=60.0, pool=20.0)) as client:
            response = await client.request(method, url, headers=headers, json=json_body)
            response.raise_for_status()
            return response.json()
    except httpx.HTTPStatusError as exc:
        text = exc.response.text[:500]
        raise HTTPException(status_code=exc.response.status_code, detail=f"Accio gateway HTTP error: {text}") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"Accio gateway request failed: {exc}") from exc


def _parse_tool_text_payload(data: Dict[str, Any]) -> Any:
    if not isinstance(data, dict):
        return data
    content = ((data.get("data") or {}).get("content") if isinstance(data.get("data"), dict) else None) or data.get("content")
    if isinstance(content, list):
        for item in content:
            if not isinstance(item, dict) or item.get("type") != "text":
                continue
            text = str(item.get("text") or "").strip()
            if not text:
                continue
            try:
                return json.loads(text)
            except json.JSONDecodeError:
                return {"text": text}
    return data.get("data") if "data" in data else data


async def call_tool(name: str, arguments: Dict[str, Any], *, timeout: float = 120) -> Any:
    payload = {
        "name": name,
        "arguments": arguments,
        "trace": {
            "requestId": f"canvas-accio-{int(time.time() * 1000)}",
            "messageId": f"canvas-accio-{int(time.time() * 1000)}",
            "source": "infinite-canvas-ext",
        },
    }
    result = await _request_gateway("POST", "/mcp/proxy", json_body=payload, timeout=timeout)
    parsed = _parse_tool_text_payload(result)
    if isinstance(parsed, dict) and parsed.get("success") is False:
        raise HTTPException(status_code=502, detail=str(parsed.get("errorMsg") or parsed.get("error") or parsed))
    return parsed


async def search_tools(keyword: str) -> Dict[str, Any]:
    encoded = urllib.parse.quote(str(keyword or ""))
    return await _request_gateway("GET", f"/mcp/proxy/search?keyword={encoded}", timeout=30)


def _reference_url_from_value(value: Any) -> str:
    if isinstance(value, dict):
        return str(value.get("url") or value.get("path") or value.get("src") or value.get("uri") or "").strip()
    for attr in ("url", "path", "src", "uri"):
        try:
            attr_value = getattr(value, attr)
        except Exception:
            attr_value = None
        if attr_value:
            return str(attr_value).strip()
    text = str(value or "").strip()
    for marker in ("url='", 'url="'):
        start = text.find(marker)
        if start >= 0:
            start += len(marker)
            end = text.find(marker[-1], start)
            if end > start:
                return text[start:end].strip()
    return text


def _is_public_http_url(value: str) -> bool:
    text = str(value or "").strip()
    if not text:
        return False
    parsed = urllib.parse.urlparse(text)
    if parsed.scheme not in {"http", "https"}:
        return False
    host = parsed.hostname or ""
    if host in {"localhost", "127.0.0.1", "::1"}:
        return False
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_reserved or ip.is_link_local:
            return False
    except ValueError:
        pass
    return True


def _safe_reference_label(value: str) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    parsed = urllib.parse.urlparse(text)
    if parsed.scheme in {"http", "https"}:
        return urllib.parse.urlunparse((parsed.scheme, parsed.netloc, parsed.path, "", "", ""))[:180]
    return text[:180]


def _ext_api_env_value(key: str) -> str:
    path = Path(__file__).resolve().parents[1] / "data" / "api.env"
    try:
        for raw_line in path.read_text(encoding="utf-8-sig").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            name, value = line.split("=", 1)
            if name.strip() == key:
                return value.strip().strip('"').strip("'")
    except Exception:
        return ""
    return ""


def _accio_reference_upload_model() -> Dict[str, Any]:
    model = dict(ACCIO_REFERENCE_UPLOAD_MODEL)
    api_key = os.getenv("API_PROVIDER_MXAPI_KEY") or _ext_api_env_value("API_PROVIDER_MXAPI_KEY")
    if api_key:
        os.environ.setdefault("API_PROVIDER_MXAPI_KEY", api_key)
        model["api_key"] = api_key
    return model


async def _resolve_accio_reference_urls(reference_images: Iterable[Any]) -> List[str]:
    refs = [_reference_url_from_value(ref) for ref in (reference_images or []) if _reference_url_from_value(ref)]
    if not refs:
        return []
    if all(_is_public_http_url(url) for url in refs):
        return refs
    try:
        from services.mx_api_config_service import resolve_mxapi_reference_images

        resolved = await resolve_mxapi_reference_images(_accio_reference_upload_model(), refs)
    except HTTPException as exc:
        sample = _safe_reference_label(refs[0])
        raise HTTPException(
            status_code=exc.status_code,
            detail=f"Accio reference upload via MX API failed: {exc.detail}; ref={sample}",
        ) from exc
    except Exception as exc:
        sample = _safe_reference_label(refs[0])
        raise HTTPException(
            status_code=502,
            detail=f"Accio reference upload via MX API failed: {exc}; ref={sample}",
        ) from exc
    if not resolved:
        sample = _safe_reference_label(refs[0])
        raise HTTPException(status_code=502, detail=f"Accio reference upload via MX API returned no URL; ref={sample}")
    return resolved


async def _first_accio_image_url(reference_images: Iterable[Any]) -> str:
    resolved = await _resolve_accio_reference_urls(reference_images)
    return resolved[0] if resolved else DEFAULT_REFERENCE_IMAGE_URL


def _normalize_accio_image_ability(model: str, *, has_reference: bool) -> str:
    ability_code = str(model or "").strip()
    if not ability_code or ability_code not in ACCIO_VALID_IMAGE_ABILITIES:
        return "commandGeneratePic" if has_reference else "textCommandGeneratePic"
    if has_reference and ability_code == "textCommandGeneratePic":
        return "commandGeneratePic"
    return ability_code


def _normalize_accio_prompt(prompt: str, ability_code: str, *, has_reference: bool) -> str:
    text = str(prompt or "").strip()
    if ability_code in ACCIO_EMPTY_PROMPT_ABILITIES:
        return ""
    if text:
        return text
    if ability_code == "imageGenerate":
        return "Clean commercial product display scene"
    if ability_code == "commandGeneratePic" and has_reference:
        return "Edit the reference image while preserving the main subject."
    return text


def _tool_data(value: Any) -> Any:
    if isinstance(value, dict) and "data" in value:
        return value.get("data")
    return value


def _is_multi_storyboard_prompt(prompt: str) -> bool:
    text = str(prompt or "").lower()
    markers = (
        "\u591a\u5206\u955c",
        "\u5206\u955c",
        "storyboard",
        "shot 1",
        "shot1",
        "scene 1",
        "scene1",
    )
    return any(marker in text for marker in markers)


def _ratio_orientation(value: str) -> str:
    text = str(value or "").strip().lower()
    if ":" not in text:
        return ""
    try:
        left, right = text.split(":", 1)
        width = float(left)
        height = float(right)
    except Exception:
        return ""
    if width <= 0 or height <= 0:
        return ""
    if abs(width - height) / max(width, height) < 0.08:
        return "square"
    return "portrait" if height > width else "landscape"


def _local_reference_dimensions(reference_images: Iterable[Any]) -> Optional[tuple[int, int]]:
    for ref in reference_images or []:
        value = _reference_url_from_value(ref)
        if not value:
            continue
        try:
            import main as upstream

            path = upstream.output_file_from_url(value)
        except Exception:
            path = ""
        if not path or not os.path.exists(path):
            parsed = urllib.parse.urlparse(value)
            candidate = urllib.parse.unquote(parsed.path if parsed.scheme in {"file", "http", "https"} else value)
            if os.name == "nt" and candidate.startswith("/") and len(candidate) > 3 and candidate[2] == ":":
                candidate = candidate[1:]
            path = candidate if os.path.exists(candidate) else ""
        if not path:
            continue
        try:
            from PIL import Image

            with Image.open(path) as img:
                return int(img.width), int(img.height)
        except Exception:
            continue
    return None


def _normalize_accio_video_ratio(ratio: str, reference_images: Iterable[Any]) -> str:
    text = str(ratio or "").strip()
    if text in {"16:9", "9:16", "1:1"}:
        return text
    if text in {"keep_ratio", "adaptive", "source", "auto"}:
        dims = _local_reference_dimensions(reference_images)
        if dims:
            width, height = dims
            if abs(width - height) / max(width, height) < 0.08:
                return "1:1"
            return "9:16" if height > width else "16:9"
        return "16:9"
    orientation = _ratio_orientation(text)
    if orientation == "portrait":
        return "9:16"
    if orientation == "landscape":
        return "16:9"
    if orientation == "square":
        return "1:1"
    return "16:9"


def _accio_video_prompt_with_ratio(prompt: str, ratio: str) -> str:
    text = str(prompt or "").strip()
    orientation = {
        "9:16": "vertical portrait",
        "16:9": "horizontal landscape",
        "1:1": "square",
    }.get(str(ratio or "").strip(), "")
    if not orientation:
        return text
    prefix = f"Aspect ratio requirement: generate a {orientation} video in {ratio}. Do not output any other aspect ratio."
    return f"{prefix}\n\n{text}" if text else prefix


async def _poll_accio_video_result(request_key: str, *, submitted_arguments: Dict[str, Any], route: str, input_img_urls: List[str]) -> Dict[str, Any]:
    last_result: Any = None
    for _ in range(120):
        result = await call_tool("product_ai_video_generate_result", {"requestKey": request_key}, timeout=60)
        last_result = result
        data = result.get("data") if isinstance(result, dict) else None
        status = data.get("status") if isinstance(data, dict) else None
        urls = data.get("videoUrlList") if isinstance(data, dict) else None
        if status == 1 and isinstance(urls, list) and urls:
            return {
                "videos": [str(url) for url in urls if url],
                "task_id": request_key,
                "inputImgUrls": input_img_urls,
                "submittedArguments": submitted_arguments,
                "route": route,
                "raw": result,
            }
        if status in {-1, 2, 3}:
            raise HTTPException(status_code=502, detail=f"Accio video generation failed: {result}")
        await _sleep(3)
    raise HTTPException(status_code=504, detail=f"Accio video generation timed out: {last_result}")


async def generate_accio_provider_image(
    prompt: str,
    size: str,
    quality: str,
    model: str,
    reference_images: Optional[List[Dict[str, Any]]] = None,
) -> tuple[Dict[str, str], Dict[str, Any]]:
    source_reference_images = list(reference_images or [])
    resolved_reference_images = await _resolve_accio_reference_urls(source_reference_images)
    has_reference = bool(resolved_reference_images)
    ability_code = _normalize_accio_image_ability(model, has_reference=has_reference)
    image_url = resolved_reference_images[0] if has_reference else DEFAULT_REFERENCE_IMAGE_URL
    effective_prompt = _normalize_accio_prompt(prompt, ability_code, has_reference=has_reference)
    arguments = {
        "abilityCode": ability_code,
        "imageUrl": image_url,
        "prompt": effective_prompt,
    }
    submit = await call_tool(
        "product_ai_image_generate",
        arguments,
        timeout=180,
    )
    request_key = str((submit.get("data") if isinstance(submit, dict) else submit) or "").strip()
    if not request_key:
        raise HTTPException(status_code=502, detail=f"Accio image task did not return requestKey: {submit}")

    last_result: Any = None
    for _ in range(60):
        result = await call_tool("product_ai_image_generate_result", {"requestKey": request_key}, timeout=60)
        last_result = result
        data = result.get("data") if isinstance(result, dict) else None
        status = data.get("status") if isinstance(data, dict) else None
        urls = data.get("imageUrlList") if isinstance(data, dict) else None
        if status == 1 and isinstance(urls, list) and urls:
            raw = {
                "data": {
                    **data,
                    "images": [{"url": url} for url in urls if url],
                },
                "requestKey": request_key,
                "resolvedReferenceImages": [image_url],
                "allResolvedReferenceImages": resolved_reference_images,
                "ignoredReferenceImages": resolved_reference_images[1:],
                "usedDefaultReferenceImage": not has_reference,
                "submittedArguments": arguments,
                "originalModel": model,
                "effectiveAbilityCode": ability_code,
                "effectivePrompt": effective_prompt,
            }
            return {"type": "url", "value": str(urls[0])}, raw
        if status in {-1, 2, 3}:
            raise HTTPException(status_code=502, detail=f"Accio image generation failed: {result}")
        await _sleep(2)
    raise HTTPException(status_code=504, detail=f"Accio image generation timed out: {last_result}")

async def generate_accio_video(payload: Any) -> Dict[str, Any]:
    prompt = str(getattr(payload, "prompt", "") if not isinstance(payload, dict) else payload.get("prompt") or "").strip()
    requested_ratio = str(getattr(payload, "aspect_ratio", "") if not isinstance(payload, dict) else payload.get("aspect_ratio") or "").strip() or "16:9"
    duration = getattr(payload, "duration", None) if not isinstance(payload, dict) else payload.get("duration")
    try:
        seconds_int = max(3, min(10, int(duration or 4)))
    except Exception:
        seconds_int = 4
    seconds = str(seconds_int)
    images = getattr(payload, "images", []) if not isinstance(payload, dict) else payload.get("images") or []
    ratio = _normalize_accio_video_ratio(requested_ratio, images)
    effective_prompt = _accio_video_prompt_with_ratio(prompt, ratio)
    image_urls = await _resolve_accio_reference_urls(images)

    use_scene_video = len(image_urls) == 1 and seconds_int <= 8 and not _is_multi_storyboard_prompt(prompt)

    if use_scene_video:
        arguments = {
            "abilityCode": "sceneVideoGenerate",
            "image": image_urls[0],
            "prompt": effective_prompt,
            "duration": seconds_int,
            "aspectRatio": ratio,
            "reGenerate": True,
        }
        submit = await call_tool("product_scene_video_generate_v2", arguments, timeout=180)
        request_key = str(_tool_data(submit) or "").strip()
        if not request_key:
            raise HTTPException(status_code=502, detail=f"Accio video task did not return requestKey: {submit}")
        return await _poll_accio_video_result(
            request_key,
            submitted_arguments={"tool": "product_scene_video_generate_v2", "arguments": arguments},
            route="sceneVideoGenerate",
            input_img_urls=image_urls,
        )

    storyboard_arguments = {
        "inputImgUrls": image_urls,
        "userInput": effective_prompt,
    }
    storyboard_submit = await call_tool("command_video_generate_storyboard", storyboard_arguments, timeout=180)
    storyboard_data = _tool_data(storyboard_submit)
    if not isinstance(storyboard_data, dict):
        storyboard_data = {}
    storyboard_list = storyboard_data.get("storyboardList")
    if not isinstance(storyboard_list, list) or not storyboard_list:
        storyboard_list = [{"seconds": seconds, "storyboard": effective_prompt}]
    storyboard_ratio = _normalize_accio_video_ratio(str(ratio or storyboard_data.get("ratio") or "16:9").strip(), images)
    storyboard_input_urls = storyboard_data.get("inputImgUrls") if isinstance(storyboard_data.get("inputImgUrls"), list) else image_urls

    arguments = {
        "inputImgUrls": storyboard_input_urls,
        "storyboardList": storyboard_list,
        "ratio": storyboard_ratio,
    }
    submit = await call_tool("command_video_generate", arguments, timeout=180)
    request_key = str(_tool_data(submit) or "").strip()
    if not request_key:
        raise HTTPException(status_code=502, detail=f"Accio video task did not return requestKey: {submit}")
    return await _poll_accio_video_result(
        request_key,
        submitted_arguments={
            "tool": "command_video_generate",
            "arguments": arguments,
            "storyboardTool": "command_video_generate_storyboard",
            "storyboardArguments": storyboard_arguments,
            "storyboardRaw": storyboard_submit,
        },
        route="commandVideoGenerate",
        input_img_urls=storyboard_input_urls,
    )


async def _sleep(seconds: float) -> None:
    import asyncio

    await asyncio.sleep(seconds)
