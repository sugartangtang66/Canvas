"""Disable the colleague plugin's "clear outputs on duplicate canvas" behavior.

The colleague ext (Infinite-Canvas-ext) empties output.images and
generatedOutputs when duplicating a canvas. This module monkeypatches its
cleanup helpers so duplicates keep ALL outputs (images/generatedOutputs),
removing only transient run-state keys. The colleague's code is never edited.
"""
import routers.canvas_ext as ce


def _keep_outputs_classic(node):
    """Classic canvas: drop run-state keys but keep images/generatedOutputs."""
    if not isinstance(node, dict):
        return
    for key in ce.CANVAS_DUPLICATE_DROP_NODE_KEYS:
        node.pop(key, None)
    node.pop("imageComparisons", None)
    # NOTE: intentionally do NOT clear images/_pending/generatedOutputs/outputLayout


def _keep_outputs_smart(node):
    """Smart canvas: drop run-state keys but keep images/generatedOutputs."""
    if not isinstance(node, dict):
        return
    for key in ce.CANVAS_DUPLICATE_DROP_NODE_KEYS:
        node.pop(key, None)
    for key in ("runPrompt", "runModelPrompt", "runPromptRefs", "runInputRefs", "runSettings", "sourceNodeId"):
        node.pop(key, None)
    # NOTE: keep all images (including generatedResult ones) and generatedOutputs


def apply() -> None:
    """Patch the colleague's cleanup helpers (module-global references)."""
    ce.cleanup_classic_duplicate_node = _keep_outputs_classic
    ce.cleanup_smart_duplicate_node = _keep_outputs_smart
