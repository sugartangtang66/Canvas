"""Feature-based plugin loader for Infinite-Canvas-ext.feng.

Automatically discovers and registers feature modules located under `features/*/`.
Each feature folder can independently provide:
  - `router.py` (FastAPI APIRouter instance named `router`)
  - `service.py` (optional initialization hook `initialize()`)
  - `patch.py` (optional runtime monkeypatch hook `apply(upstream)`)
  - `script.js` (frontend script automatically injected into canvas pages)
  - `style.css` (frontend stylesheet automatically injected into canvas pages)
  - `manifest.json` (optional metadata and enabled toggle)
"""
from __future__ import annotations

import importlib.util
import json
import os
import sys
from typing import Any, Dict, List, Optional
from fastapi import FastAPI

FENG_DIR = os.path.dirname(os.path.abspath(__file__))
FEATURES_DIR = os.path.join(FENG_DIR, "features")


class Feature:
    def __init__(self, name: str, folder_path: str):
        self.name = name
        self.folder_path = folder_path
        self.manifest = self._load_manifest()
        self.enabled = self.manifest.get("enabled", True) and not name.startswith("_")

    def _load_manifest(self) -> Dict[str, Any]:
        manifest_path = os.path.join(self.folder_path, "manifest.json")
        if os.path.exists(manifest_path):
            try:
                with open(manifest_path, "r", encoding="utf-8") as f:
                    return json.load(f)
            except Exception as e:
                print(f"[FengLoader] 读取 manifest 失败 ({self.name}): {e}")
        return {}

    @property
    def script_path(self) -> Optional[str]:
        p = os.path.join(self.folder_path, "script.js")
        return p if os.path.exists(p) else None

    @property
    def style_path(self) -> Optional[str]:
        p = os.path.join(self.folder_path, "style.css")
        return p if os.path.exists(p) else None

    @property
    def router_path(self) -> Optional[str]:
        p = os.path.join(self.folder_path, "router.py")
        return p if os.path.exists(p) else None

    @property
    def service_path(self) -> Optional[str]:
        p = os.path.join(self.folder_path, "service.py")
        return p if os.path.exists(p) else None

    @property
    def patch_path(self) -> Optional[str]:
        p = os.path.join(self.folder_path, "patch.py")
        return p if os.path.exists(p) else None


def _load_module(module_name: str, file_path: str) -> Optional[Any]:
    try:
        spec = importlib.util.spec_from_file_location(module_name, file_path)
        if spec is None or spec.loader is None:
            return None
        module = importlib.util.module_from_spec(spec)
        sys.modules[module_name] = module
        spec.loader.exec_module(module)
        return module
    except Exception as e:
        print(f"[FengLoader] 加载模块失败 ({module_name} -> {file_path}): {e}")
        return None


class FeatureManager:
    def __init__(self, app: FastAPI, upstream: Any):
        self.app = app
        self.upstream = upstream
        self.features: List[Feature] = []
        os.makedirs(FEATURES_DIR, exist_ok=True)

    def discover_and_load(self):
        """Scan features directory and initialize all active features."""
        entries = sorted(os.listdir(FEATURES_DIR))
        for entry in entries:
            folder = os.path.join(FEATURES_DIR, entry)
            if os.path.isdir(folder):
                feature = Feature(entry, folder)
                if feature.enabled:
                    self.features.append(feature)
                    self._mount_feature_backend(feature)

        print(f"[FengLoader] 成功加载 {len(self.features)} 个独立特性插件: {[f.name for f in self.features]}")

    def _mount_feature_backend(self, feature: Feature):
        # 1. 运行 patch.py (如果有)
        if feature.patch_path:
            mod = _load_module(f"feng_features_{feature.name}_patch", feature.patch_path)
            if mod and hasattr(mod, "apply"):
                try:
                    mod.apply(self.upstream)
                except Exception as e:
                    print(f"[FengLoader] 执行 patch 失败 ({feature.name}): {e}")

        # 2. 运行 service.py 初始化 (如果有)
        if feature.service_path:
            mod = _load_module(f"feng_features_{feature.name}_service", feature.service_path)
            if mod and hasattr(mod, "initialize"):
                try:
                    mod.initialize()
                except Exception as e:
                    print(f"[FengLoader] 初始化 service 失败 ({feature.name}): {e}")

        # 3. 挂载 router.py 路由 (如果有)
        if feature.router_path:
            mod = _load_module(f"feng_features_{feature.name}_router", feature.router_path)
            if mod and hasattr(mod, "router"):
                try:
                    self.app.include_router(mod.router)
                except Exception as e:
                    print(f"[FengLoader] 注册 router 失败 ({feature.name}): {e}")

    def get_injections(self, page_name: str = "") -> str:
        """Generate HTML script and link tags for active features."""
        tags = []
        for feature in self.features:
            # 只有设置了 targets 或者默认支持所有页面
            targets = feature.manifest.get("targets", ["canvas.html", "canvas-list.html", "index.html"])
            if page_name and targets and page_name not in targets and "*" not in targets:
                continue

            if feature.style_path:
                v = int(os.path.getmtime(feature.style_path))
                tags.append(f'<link rel="stylesheet" href="/feng/features/{feature.name}/style.css?v={v}">')

            if feature.script_path:
                v = int(os.path.getmtime(feature.script_path))
                tags.append(f'<script defer src="/feng/features/{feature.name}/script.js?v={v}"></script>')

        return "\n".join(tags) + ("\n" if tags else "")
