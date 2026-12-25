"""安全加载 Feng 源码；调用方负责把存储/输出地址换到临时目录。"""
from __future__ import annotations

import hashlib
import importlib.util
import sys
from pathlib import Path
from types import ModuleType

FENG_ROOT = Path(__file__).resolve().parents[2]
WORKSPACE_ROOT = FENG_ROOT.parent
OFFICIAL_ROOT = WORKSPACE_ROOT / "Infinite-Canvas"


def load_module(source, module_name=None) -> ModuleType:
    """按文件路径加载模块，不导入 ``main`` 或启动 FastAPI。

    source 可为相对 Feng 根的路径或绝对路径。
    每次默认给独立模块名，避免不同测试之间共享可变全局状态。
    """
    path = Path(source)
    if not path.is_absolute():
        path = FENG_ROOT / path
    path = path.resolve()
    if not path.is_file():
        raise FileNotFoundError(path)
    if module_name is None:
        digest = hashlib.sha1(str(path).encode("utf-8")).hexdigest()[:12]
        module_name = "_feng_test_%s_%s" % (path.stem, digest)
    spec = importlib.util.spec_from_file_location(module_name, str(path))
    if spec is None or spec.loader is None:
        raise ImportError("无法从路径创建模块: %s" % path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    try:
        spec.loader.exec_module(module)
    except Exception:
        sys.modules.pop(module_name, None)
        raise
    return module
