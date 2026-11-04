"""UI Cleaner & Provider Compatibility Runtime Patch."""
from __future__ import annotations

import json
import os
from typing import Any

FENG_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
CANVAS_ROOT = os.path.dirname(FENG_DIR)
REGISTRY_PATH = os.path.join(CANVAS_ROOT, "Infinite-Canvas-ext", "data", "api_provider_ids.json")


def _unmark_custom_api_8_tombstone():
    """Ensure custom-api-8 is never treated as deleted by colleague's ID registry."""
    if not os.path.exists(REGISTRY_PATH):
        return
    try:
        with open(REGISTRY_PATH, "r", encoding="utf-8-sig") as fh:
            data = json.load(fh)
        if not isinstance(data, dict):
            return

        deleted = data.get("deleted_ids", [])
        issued = data.get("issued_ids", [])

        changed = False
        if "custom-api-8" in deleted:
            deleted = [x for x in deleted if x != "custom-api-8"]
            data["deleted_ids"] = deleted
            changed = True

        if "custom-api-8" not in issued:
            issued.append("custom-api-8")
            data["issued_ids"] = sorted(issued)
            changed = True

        if changed:
            with open(REGISTRY_PATH, "w", encoding="utf-8") as fh:
                json.dump(data, fh, ensure_ascii=False, indent=2)
            print("[UICleaner] 成功从已删除列表中移除 custom-api-8 墓碑标记")
    except Exception as exc:
        print(f"[UICleaner] 修正 api_provider_ids.json 失败: {exc}")


def apply(_upstream: Any = None) -> None:
    _unmark_custom_api_8_tombstone()
