"""测试辅助：动态加载、临时目录与 Node 子进程；不访问真实服务。"""
from .harness import FENG_ROOT, OFFICIAL_ROOT, WORKSPACE_ROOT, load_module
from .node import node_binary, run_node_tests

__all__ = [
    "FENG_ROOT",
    "OFFICIAL_ROOT",
    "WORKSPACE_ROOT",
    "load_module",
    "node_binary",
    "run_node_tests",
]
