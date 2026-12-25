"""Node 子进程测试辅助；仅用于离线前端 VM 模拟。"""
from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

from .harness import FENG_ROOT


def node_binary() -> str:
    configured = os.environ.get("FENG_NODE")
    if configured:
        if not Path(configured).is_file():
            raise RuntimeError("FENG_NODE 未指向有效的 node.exe。")
        return str(Path(configured).resolve())
    found = shutil.which("node")
    if found:
        return found
    fallback = Path.home() / ".dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe"
    if fallback.is_file():
        return str(fallback)
    raise RuntimeError("未找到 Node.js；可设置 FENG_NODE 指向 node.exe。")


def run_node_tests(files, timeout: int = 60):
    """只执行入口已列出的 JS 测试，固定为可统计的 TAP 输出。"""
    if not files:
        raise ValueError("未指定前端测试文件")
    guard = Path(__file__).with_name("offline.cjs")
    env = os.environ.copy()
    env["FENG_TEST_OFFLINE"] = "1"
    env.pop("NODE_OPTIONS", None)
    return subprocess.run(
        [node_binary(), "--require", str(guard), "--test", "--test-reporter=tap", *map(str, files)],
        cwd=str(FENG_ROOT),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )
