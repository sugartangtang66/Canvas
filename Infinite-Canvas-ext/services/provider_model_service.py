"""Model discovery compatibility without changing upstream application files."""
from __future__ import annotations

import re
from urllib.parse import urlsplit


def classify_model(model_id, fallback):
    value = str(model_id or "").lower()
    if "seedance" in value:
        return "video"
    if re.search(r"(?:^|/)(?:sd-fast$|sd2[05]-[a-z0-9])", value):
        return "video"
    return fallback(model_id)


def parse_models(raw, protocol, fallback_classifier):
    items = raw.get("data") if isinstance(raw, dict) else None
    if not items and isinstance(raw, dict):
        items = raw.get("models") or raw.get("list") or []
    if not isinstance(items, list):
        items = []
    categories = {}
    declared = set()
    for item in items:
        explicit = ""
        if isinstance(item, str):
            model_id = item
        elif isinstance(item, dict):
            # `name` may be a human label, whereas `model` is an API identifier.
            model_id = item.get("id") or item.get("model") or item.get("name")
            explicit = str(item.get("category") or "").strip().lower()
            if explicit == "llm":
                explicit = "chat"
        else:
            continue
        if not model_id or not isinstance(model_id, str):
            continue
        if protocol == "gemini" and model_id.startswith("models/"):
            model_id = model_id[len("models/"):]
        if explicit in {"image", "chat", "video"}:
            categories[model_id] = explicit
            declared.add(model_id)
        elif model_id not in declared:
            categories[model_id] = classify_model(model_id, fallback_classifier)
    ids = sorted(categories)
    grouped = {"image": [], "chat": [], "video": []}
    for model_id in ids:
        grouped[categories[model_id]].append(model_id)
    return grouped, ids


def install_provider_model_patch(upstream):
    if getattr(upstream, "_ext_provider_model_patch_installed", False):
        return
    original_classifier = upstream.classify_upstream_model
    original_models_url = upstream.upstream_models_url

    def models_url(base_url, protocol):
        base = str(base_url or "").strip().rstrip("/")
        parts = urlsplit(base)
        if parts.hostname == "myseed.tech" and parts.path in {"", "/openapi", "/openapi/v1"}:
            return f"{parts.scheme}://{parts.netloc}/openapi/v1/models"
        return original_models_url(base_url, protocol)

    upstream.classify_upstream_model = lambda model_id: classify_model(model_id, original_classifier)
    upstream.parse_upstream_models = lambda raw, protocol="openai": parse_models(raw, protocol, original_classifier)
    upstream.upstream_models_url = models_url
    upstream._ext_provider_model_patch_installed = True
