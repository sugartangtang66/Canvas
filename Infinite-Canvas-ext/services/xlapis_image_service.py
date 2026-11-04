"""Request compatibility for XL-API's fixed-size image endpoint."""
from __future__ import annotations

from typing import Any, Callable, Dict, Optional
from urllib.parse import urlsplit


XL_API_PROVIDER_ID = "custom-api-9"
XL_API_HOST = "xlapis.com"
XL_API_SUPPORTED_SIZE = "1024x1024"


def is_xlapis_provider(provider_id: Any, provider: Optional[Dict[str, Any]] = None) -> bool:
    provider = provider if isinstance(provider, dict) else {}
    base_url = str(provider.get("base_url") or "").strip()
    host = (urlsplit(base_url).hostname or "").lower()
    if host:
        return host == XL_API_HOST
    return str(provider_id or "").strip().lower() == XL_API_PROVIDER_ID


def install(upstream: Any, *, provider_lookup: Callable[[str], Optional[Dict[str, Any]]]) -> None:
    """Apply XL-API's documented OpenAI image request contract."""
    if getattr(upstream, "_xlapis_image_size_compat_installed", False):
        return

    original_generate = upstream.generate_ai_image
    original_request_mode = getattr(upstream, "effective_image_request_mode", None)

    if callable(original_request_mode):
        def effective_image_request_mode(provider, model=""):
            if is_xlapis_provider((provider or {}).get("id"), provider):
                return "openai"
            return original_request_mode(provider, model)

        upstream.effective_image_request_mode = effective_image_request_mode

    async def generate_ai_image(
        prompt,
        size,
        quality,
        model,
        reference_images=None,
        provider_id="comfly",
        aspect_ratio="",
        resolution="",
    ):
        try:
            provider = provider_lookup(str(provider_id or ""))
        except Exception:
            provider = None
        if is_xlapis_provider(provider_id, provider):
            size = XL_API_SUPPORTED_SIZE
            # XL-API documents "standard" as its quality default. Let the
            # upstream API apply that default instead of forwarding Canvas-only
            # low/medium/high values that the service may not accept.
            quality = ""
        return await original_generate(
            prompt,
            size,
            quality,
            model,
            reference_images=reference_images,
            provider_id=provider_id,
            aspect_ratio=aspect_ratio,
            resolution=resolution,
        )

    upstream.generate_ai_image = generate_ai_image
    upstream._xlapis_image_size_compat_installed = True
