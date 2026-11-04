"""Colleague-Guard runtime patch.

1. Disables problematic colleague scripts from being injected into HTML:
   - `canvas-ext-node-lock.js` (节点锁定，消除多余监听)
   - `canvas-ext-batch-runner.js` (一键运行/级联拦截，释放官方原生稳定串行生成)
   - `canvas-ext-downloads.js` (同事批量下载，消除 UI 重叠冲突)
   - `canvas-ext-retry-protection.js` (后台重试拦截，消除静默扣费/卡死风险)

2. Fixes canvas duplication output clearing:
   - Monkeypatches `routers.canvas_ext` to preserve images and generatedOutputs when duplicating canvases.
"""
from __future__ import annotations

import sys
from typing import Any

DISABLED_COLLEAGUE_SCRIPTS = {
    "canvas-ext-node-lock.js",
    "canvas-ext-batch-runner.js",
    "canvas-ext-downloads.js",
    "canvas-ext-retry-protection.js",
}


def _patch_colleague_asset_injection():
    colleague_mod = sys.modules.get("ext_bootstrap") or sys.modules.get("colleague_ext_bootstrap")
    if not colleague_mod or not hasattr(colleague_mod, "_inject_assets"):
        return

    orig_inject_assets = colleague_mod._inject_assets

    def _filtered_inject_assets(html: str, *, headless: bool = False, page_name: str = "") -> str:
        # 临时包装 _script_tag，过滤掉被禁用的脚本
        orig_script_tag = colleague_mod._script_tag

        def _safe_script_tag(filename: str) -> str:
            if filename in DISABLED_COLLEAGUE_SCRIPTS:
                return f"<!-- [colleague-guard disabled] {filename} -->\n"
            return orig_script_tag(filename)

        colleague_mod._script_tag = _safe_script_tag
        try:
            return orig_inject_assets(html, headless=headless, page_name=page_name)
        finally:
            colleague_mod._script_tag = orig_script_tag

    colleague_mod._inject_assets = _filtered_inject_assets
    print(f"[ColleagueGuard] 成功挂载同事脚本过滤拦截器，已禁用: {DISABLED_COLLEAGUE_SCRIPTS}")


def _patch_canvas_duplicate_outputs():
    try:
        import routers.canvas_ext as ce

        def _keep_outputs_classic(node):
            if not isinstance(node, dict):
                return
            for key in ce.CANVAS_DUPLICATE_DROP_NODE_KEYS:
                node.pop(key, None)
            node.pop("imageComparisons", None)

        def _keep_outputs_smart(node):
            if not isinstance(node, dict):
                return
            for key in ce.CANVAS_DUPLICATE_DROP_NODE_KEYS:
                node.pop(key, None)
            for key in ("runPrompt", "runModelPrompt", "runPromptRefs", "runInputRefs", "runSettings", "sourceNodeId"):
                node.pop(key, None)

        ce.cleanup_classic_duplicate_node = _keep_outputs_classic
        ce.cleanup_smart_duplicate_node = _keep_outputs_smart
        print("[ColleagueGuard] 成功挂载复制画布保留输出补丁")
    except ImportError:
        pass
    except Exception as e:
        print(f"[ColleagueGuard] 挂载复制画布补丁异常: {e}")


def apply(_upstream: Any = None) -> None:
    _patch_colleague_asset_injection()
    _patch_canvas_duplicate_outputs()
