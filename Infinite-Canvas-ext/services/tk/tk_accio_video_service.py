"""Adapt Canvas video requests to the installed Accio Desktop video contract."""
from __future__ import annotations

from typing import Any, Callable, Dict, Iterable, List, Tuple

from fastapi import HTTPException


VIDEO_TIER_MODELS = ("video_auto", "video_standard", "video_pro", "video_ultra")
VIDEO_PROVIDER_ALIASES = {"seedance-2.0-fast": "seedance"}
VEO_MODEL = "veo-3.1-fast-generate-001"
HAPPYHORSE_MODELS = {
    "happyhorse-1.0-t2v": ("happyhorse", "t2v"),
    "happyhorse-1.0-i2v": ("happyhorse", "i2v"),
    "happyhorse-1.0-r2v": ("happyhorse", "r2v"),
    "happyhorse-1.0-video-edit": ("happyhorse", "video-edit"),
}
OMNI_MODEL = "gemini-omni-flash-preview"
VIDEO_MODEL_ALIASES = {
    "video_auto": "自动档（Seedance 2.0 Fast）",
    "video_standard": "标准档（MiniMax H3）",
    "video_pro": "专业档（Seedance 2.0 Fast）",
    "video_ultra": "极致档（Seedance 2.5）",
    VEO_MODEL: "Google Veo 3.1 Fast · 文生/图生",
    "happyhorse-1.0-t2v": "HappyHorse · 文生视频",
    "happyhorse-1.0-i2v": "HappyHorse · 图生视频",
    "happyhorse-1.0-r2v": "HappyHorse · 参考图生视频",
    "happyhorse-1.0-video-edit": "HappyHorse · 视频编辑",
    OMNI_MODEL: "Omni · 文生/图生/视频编辑",
}
NATIVE_VIDEO_MODELS = (VEO_MODEL, *HAPPYHORSE_MODELS)
ALL_VIDEO_MODELS = (*VIDEO_TIER_MODELS, *NATIVE_VIDEO_MODELS)
VIDEO_MODEL_DEFAULTS = {
    "google-veo": {"durations": {4, 6, 8}, "duration": 8, "ratios": {"16:9", "9:16"}, "resolutions": {"720P", "1080P"}, "resolution": "720P"},
    "happyhorse": {"durations": {5, 10}, "duration": 5, "ratios": {"16:9", "9:16", "4:3", "3:4", "1:1"}, "resolutions": {"720P", "1080P"}, "resolution": "720P"},
}


def _payload_value(payload: Any, name: str, default: Any = None) -> Any:
    return payload.get(name, default) if isinstance(payload, dict) else getattr(payload, name, default)


def _model_and_mode(payload: Dict[str, Any]) -> Tuple[str, str]:
    model = str(payload.get("model") or "")
    provider = str(payload.get("provider") or "")
    mode = str(payload.get("mode") or "")
    if model == "happyhorse-1.0-video-edit":
        return "happyhorse", "video-edit"
    return "", ""


def _is_video_edit_payload(payload: Dict[str, Any]) -> bool:
    return bool(_model_and_mode(payload)[0])


def _is_direct_video_edit_payload(payload: Dict[str, Any]) -> bool:
    return str(payload.get("model") or "") == "happyhorse-1.0-video-edit" and str(payload.get("mode") or "") == "video-edit"


def _with_video_edit_ratio(payload: Any, request: Dict[str, Any]) -> Dict[str, Any]:
    """Accio derives edited-video framing from the source clip."""
    if not _is_video_edit_payload(request):
        return request
    request.pop("ratio", None)
    request.pop("aspect_ratio", None)
    return request


def _image_values(payload: Any) -> List[Any]:
    images = _payload_value(payload, "images", []) or []
    if isinstance(images, (list, tuple)):
        return list(images)
    return [images]


def _video_values(payload: Any) -> List[Any]:
    videos = _payload_value(payload, "videos", []) or []
    if isinstance(videos, (list, tuple)):
        return list(videos)
    return [videos]


def _native_duration(payload: Any, defaults: Dict[str, Any]) -> int:
    raw = _payload_value(payload, "duration", None)
    try:
        duration = int(raw if raw is not None else defaults["duration"])
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Accio video duration must be an integer") from exc
    if duration not in defaults["durations"]:
        allowed = ", ".join(str(value) for value in sorted(defaults["durations"]))
        raise HTTPException(status_code=400, detail=f"This Accio video model supports durations: {allowed} seconds")
    return duration


async def _native_image_materials(gateway: Any, images: Iterable[Any], *, limit: int) -> List[Tuple[str, str]]:
    values = list(images)
    if len(values) > limit:
        raise HTTPException(status_code=422, detail=f"This Accio video mode accepts at most {limit} input images")
    if not values:
        return []
    return await gateway._public_reference_materials(values, limit=limit)


async def _native_video_request(gateway: Any, payload: Any) -> Dict[str, Any]:
    model = str(_payload_value(payload, "model", "") or "").strip()
    if model == OMNI_MODEL:
        raise HTTPException(
            status_code=400,
            detail="Omni video is unavailable: the installed Accio Desktop bridge does not accept provider 'omni'.",
        )
    prompt = str(_payload_value(payload, "prompt", "") or "").strip()
    if not prompt:
        raise HTTPException(status_code=400, detail="Video prompt is required")

    images = _image_values(payload)
    videos = _video_values(payload)
    ratio = str(_payload_value(payload, "aspect_ratio", "") or _payload_value(payload, "ratio", "") or "").strip()
    raw_resolution = str(_payload_value(payload, "resolution", "") or "").strip().upper()

    if model == VEO_MODEL:
        provider = "google-veo"
        mode = "i2v" if images else "t2v"
        limits = VIDEO_MODEL_DEFAULTS[provider]
        if videos:
            raise HTTPException(status_code=422, detail="Google Veo does not support video editing")
        if len(images) > 1:
            raise HTTPException(status_code=422, detail="Google Veo image-to-video accepts one first-frame image")
    elif model in HAPPYHORSE_MODELS:
        provider, mode = HAPPYHORSE_MODELS[model]
        limits = VIDEO_MODEL_DEFAULTS[provider]
    else:
        raise HTTPException(status_code=400, detail=f"Unsupported Accio native video model: {model}")

    if mode == "video-edit":
        if not videos:
            raise HTTPException(status_code=422, detail="Video editing requires one source video")
        if images:
            raise HTTPException(status_code=422, detail="Accio video-edit mode does not accept separate reference images")
    elif videos:
        raise HTTPException(status_code=422, detail="This Accio video mode does not accept a source video")
    elif mode == "i2v" and not images:
        raise HTTPException(status_code=422, detail="Image-to-video requires one first-frame image")
    elif mode == "r2v" and not images:
        raise HTTPException(status_code=422, detail="Reference-image-to-video requires at least one reference image")
    elif mode == "t2v" and images:
        raise HTTPException(status_code=422, detail="Text-to-video does not accept image inputs")

    duration = _native_duration(payload, limits)
    resolution = raw_resolution or limits["resolution"]
    if resolution == "780P":
        raise HTTPException(status_code=400, detail="Accio native video resolution must be 720P or 1080P")
    if resolution not in limits["resolutions"]:
        allowed = ", ".join(sorted(limits["resolutions"]))
        raise HTTPException(status_code=400, detail=f"This Accio video model supports resolutions: {allowed}")

    request: Dict[str, Any] = {
        "provider": provider,
        "model": model,
        "mode": mode,
        "prompt": prompt,
        "duration": duration,
        "resolution": resolution,
    }
    if mode not in {"i2v", "video-edit"}:
        ratio = ratio or "16:9"
        if ratio not in limits["ratios"]:
            allowed = ", ".join(sorted(limits["ratios"]))
            raise HTTPException(status_code=400, detail=f"This Accio video mode supports aspect ratios: {allowed}")
        if provider == "google-veo" and resolution == "1080P" and ratio != "16:9":
            raise HTTPException(status_code=400, detail="Google Veo 1080P supports only 16:9")
        request["ratio"] = ratio

    if mode == "video-edit":
        request["video_url"] = await gateway._video_to_accio_reference(videos[0], direct=True)
        request["mediaList"] = [{"type": "video", "url": request["video_url"]}]
    elif mode == "i2v":
        materials = await _native_image_materials(gateway, images, limit=1)
        first = next((url for url, role in materials if role != "last_frame"), "")
        if not first:
            raise HTTPException(status_code=422, detail="Image-to-video requires an image marked as the first frame")
        request["image_url"] = first
        request["mediaList"] = [{"type": "first_frame", "url": first}]
    elif mode == "r2v":
        references = await gateway._public_reference_urls(images, limit=9)
        request["reference_images"] = references
        request["mediaList"] = [{"type": "reference_image", "url": url} for url in references]

    return request


def _make_video_request_payload(gateway: Any) -> Callable[[Any], Any]:
    build_base = gateway._video_request_payload

    async def build_video_request(payload: Any) -> Dict[str, Any]:
        model = str(_payload_value(payload, "model", "") or "").strip()
        if model == OMNI_MODEL:
            raise HTTPException(
                status_code=400,
                detail="Omni video is unavailable: the installed Accio Desktop bridge does not accept provider 'omni'.",
            )
        if model in NATIVE_VIDEO_MODELS:
            return await _native_video_request(gateway, payload)

        if model == "video_standard" and str(_payload_value(payload, "resolution", "") or "").strip().upper() == "780P":
            if isinstance(payload, dict):
                payload = {**payload, "resolution": "768P"}
            else:
                payload = payload.copy(update={"resolution": "768P"})
        request = await build_base(payload)
        provider = str(request.get("provider") or "").strip()
        if provider in VIDEO_PROVIDER_ALIASES:
            request["provider"] = VIDEO_PROVIDER_ALIASES[provider]
        return _with_video_edit_ratio(payload, request)

    return build_video_request


def _make_direct_payload(phoenix: Any) -> Callable[[Dict[str, Any]], Dict[str, Any]]:
    direct_payload_base = phoenix._direct_payload

    def direct_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
        request = direct_payload_base(payload)
        return _with_video_edit_ratio(payload, request)

    return direct_payload


def _make_submit_direct_video_edit(phoenix: Any) -> Callable[[Dict[str, Any]], Any]:
    async def submit_direct_video_edit(payload: Dict[str, Any]) -> Dict[str, Any]:
        request = phoenix._direct_payload(payload)
        if any(request.get(key) for key in ("image_url", "image_urls", "reference_images")):
            raise HTTPException(status_code=422, detail="Accio video-edit mode does not accept separate reference images")

        video_url = await phoenix._public_video_url(str(request.get("video_url") or ""))
        request["video_url"] = video_url
        request["mediaList"] = [{"type": "video", "url": video_url}]
        request.pop("ratio", None)
        request.pop("aspect_ratio", None)
        return await phoenix._phoenix_request("/api/video/generate", request, timeout=60)

    return submit_direct_video_edit


def _make_submit_video(gateway: Any) -> Callable[[Any], Any]:
    async def submit_video(payload: Any) -> Dict[str, Any]:
        selected_model = str(_payload_value(payload, "model", "") or "video_auto").strip()
        request = await gateway._video_request_payload(payload)
        direct = gateway.is_direct_video_edit_payload(request)
        if direct:
            estimate = await gateway.estimate_direct_video_edit(request)
            submit = await gateway.submit_direct_video_edit(request)
        else:
            estimate = await gateway._gateway_request(
                "POST",
                "/api/video/estimate",
                payload=gateway._video_estimate_payload(request),
                timeout=45,
            )
            submit = await gateway._gateway_request("POST", "/api/video/generate", payload=request, timeout=180)

        body = submit.get("data") if isinstance(submit.get("data"), dict) else submit
        task_id = str((body or {}).get("taskId") or "") if isinstance(body, dict) else ""
        if not task_id:
            raise HTTPException(status_code=502, detail="Accio video submit returned no task ID")

        gateway._VIDEO_STATUS_CACHE.pop(task_id, None)
        route = gateway.ACCIO_AGENT_VIDEO_ROUTE_PHOENIX_DIRECT if direct else gateway.ACCIO_AGENT_VIDEO_ROUTE_DESKTOP
        if direct:
            gateway._remember_direct_video_task(task_id)
        return {
            "task_id": task_id,
            "status": "PENDING",
            "upstream_route": route,
            "estimate": estimate.get("data") or estimate,
            "request": {
                "provider": request.get("provider") or "",
                "model": request.get("model") or selected_model,
                "model_code": request.get("model") or selected_model,
                "mode": request["mode"],
                "duration": request["duration"],
                "ratio": request.get("ratio") or "source",
                "resolution": request["resolution"],
            },
        }

    return submit_video


def _make_estimate_video(gateway: Any) -> Callable[[Any], Any]:
    async def estimate_video(payload: Any) -> Dict[str, Any]:
        request = await gateway._video_request_payload(payload)
        if gateway.is_direct_video_edit_payload(request):
            return await gateway.estimate_direct_video_edit(request)
        return await gateway._gateway_request(
            "POST",
            "/api/video/estimate",
            payload=gateway._video_estimate_payload(request),
            timeout=45,
        )

    return estimate_video


def _make_provider_stub(gateway: Any) -> Callable[[], Dict[str, Any]]:
    build_base = gateway.accio_agent_provider_stub

    def provider_stub() -> Dict[str, Any]:
        provider = build_base()
        provider["video_models"] = list(ALL_VIDEO_MODELS)
        aliases = dict(provider.get("model_aliases") or {})
        aliases.update(VIDEO_MODEL_ALIASES)
        aliases.pop(OMNI_MODEL, None)
        provider["model_aliases"] = aliases
        return provider

    return provider_stub


def _make_gateway_status(gateway: Any) -> Callable[[], Any]:
    status_base = gateway.agent_gateway_status

    async def gateway_status() -> Dict[str, Any]:
        result = await status_base()
        capabilities = result.setdefault("capabilities", {})
        capabilities["videoModels"] = list(ALL_VIDEO_MODELS)
        capabilities["videoEdit"] = bool(result.get("ready"))
        return result

    return gateway_status


def install(gateway: Any, phoenix: Any) -> None:
    """Install TK-only Accio video catalog, payload, and route adapters."""
    if getattr(gateway, "_tk_phoenix_video_edit_installed", False):
        return

    gateway.is_direct_video_edit_payload = _is_direct_video_edit_payload
    gateway._video_request_payload = _make_video_request_payload(gateway)
    phoenix._direct_payload = _make_direct_payload(phoenix)
    gateway.submit_direct_video_edit = _make_submit_direct_video_edit(phoenix)
    gateway.submit_accio_agent_video = _make_submit_video(gateway)
    gateway.estimate_accio_agent_video = _make_estimate_video(gateway)
    gateway.accio_agent_provider_stub = _make_provider_stub(gateway)
    gateway.agent_gateway_status = _make_gateway_status(gateway)
    gateway._tk_phoenix_video_edit_installed = True
