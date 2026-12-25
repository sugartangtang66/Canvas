#!/usr/bin/env python3
"""Feng 插件安全离线测试入口。

只发现 tests/features/p0、p1、p2 下的 test_*.py 和 *.test.js；
不会运行 tests 根目录中旧的自测脚本。
"""
from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import unittest
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
FENG_ROOT = TESTS_DIR.parent
TIERS = ("p0", "p1", "p2")


def _install_offline_guard() -> None:
    """测试进程内禁止套接字连接与 DNS；真实 HTTP 会立刻显式失败。"""
    if getattr(sys, "_feng_test_offline_installed", False):
        return
    import socket

    class NetworkBlocked(RuntimeError):
        pass

    blocked_events = {"socket.connect", "socket.getaddrinfo", "socket.sendto",
                      "socket.gethostbyname", "socket.gethostbyaddr", "socket.sendmsg"}
    pair_code = getattr(socket.socketpair, "__code__", None)

    def hook(event, args):
        # Windows asyncio 通过标准库 socketpair 创建自唤醒通道。
        # 只允许该函数内部的直接连接，不能对本地服务整体放行。
        if (event == "socket.connect" and sys._getframe(1).f_code is pair_code
                and isinstance(args[1], tuple) and args[1][0] in ("127.0.0.1", "::1")):
            return
        if event in blocked_events:
            raise NetworkBlocked(
                "Feng 测试默认离线：拦截了 %s。请 mock 外部调用。" % event
            )

    sys.addaudithook(hook)

    def blocked(*args, **kwargs):
        raise NetworkBlocked("Feng 测试默认离线：禁止新建网络连接。")

    socket.create_connection = blocked
    sys._feng_test_offline_installed = True


def _suite_for(tiers, pattern="test_*.py"):
    loader = unittest.TestLoader()
    suite = unittest.TestSuite()
    for tier in tiers:
        start = TESTS_DIR / "features" / tier
        if not start.is_dir():
            continue
        suite.addTests(
            loader.discover(
                str(start), pattern=pattern, top_level_dir=str(TESTS_DIR)
            )
        )
    return suite


def _iter_cases(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from _iter_cases(item)
        else:
            yield item


def _status(ok, skipped, todo):
    if not ok:
        return 'FAIL'
    return '有已知失败' if todo else ('有跳过' if skipped else 'PASS')


def _run_js(files, verbose):
    from support.node import run_node_tests

    try:
        process = run_node_tests(files)
    except (RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
        print("Node 运行失败：", exc)
        return False, 0, 0, 0, 0
    stats = {k: int(v) for k, v in re.findall(
        r"^# (tests|pass|fail|skipped|cancelled|todo) (\d+)$", process.stdout, re.M
    )}
    count = stats.get("tests", 0)
    skipped = stats.get("skipped", 0)
    todo = stats.get("todo", 0)
    passed = stats.get("pass", 0)
    ok = (process.returncode == 0 and count > 0 and passed + skipped + todo == count)
    if verbose or not ok:
        print(process.stdout)
    elif todo:
        for line in process.stdout.splitlines():
            if '# TODO' in line:
                print(line)
    if process.stderr:
        print(process.stderr, file=sys.stderr)
    if not count:
        print("未取得有效的 Node 测试结果，请检查 Node 版本及用例。")
    print(f"Node: {_status(ok, skipped, todo)} | 总数 {count} | 通过 {passed} | 已知失败 {todo} | 跳过 {skipped}")
    return ok, count, passed, skipped, todo


class CountingResult(unittest.TextTestResult):
    passed = 0

    def addSuccess(self, test):
        super().addSuccess(test)
        self.passed += 1


def main(argv=None):
    parser = argparse.ArgumentParser(description="Feng 插件离线测试")
    parser.add_argument(
        "tiers",
        nargs="*",
        type=str.lower,
        default=["all"],
        help="p0 / p1 / p2 / all；可组合多个，默认 all",
    )
    parser.add_argument("-v", "--verbose", action="count", default=0)
    parser.add_argument("--pattern", help="只跑匹配文件名的 Python 或 JS 用例")
    parser.add_argument("--failfast", action="store_true")
    parser.add_argument("--strict", action="store_true", help="已知失败或跳过也返回非零退出码")
    parser.add_argument("--list", action="store_true", help="只列测试，不执行")
    args = parser.parse_args(argv)

    requested = []
    for tier in args.tiers:
        if tier == "all":
            requested.extend(TIERS)
        elif tier in TIERS:
            requested.append(tier)
        else:
            parser.error("未知分组：%s；可选 p0、p1、p2、all" % tier)
    tiers = tuple(tier for tier in TIERS if tier in requested)

    os.environ["FENG_TEST_OFFLINE"] = "1"
    sys.path.insert(0, str(FENG_ROOT))
    sys.path.insert(0, str(TESTS_DIR))
    _install_offline_guard()
    total = passed = skipped = todo = 0
    ok = True
    for tier in tiers:
        folder = TESTS_DIR / "features" / tier
        files = sorted(f for f in folder.rglob("*.test.js")
                       if not args.pattern or f.match(args.pattern))
        suite = _suite_for([tier], args.pattern or "test_*.py")
        count = suite.countTestCases()
        print(f"[{tier.upper()}] Python 用例 {count} | JS 文件 {len(files)}", flush=True)
        if not count and not files:
            if not args.pattern:
                print("该分组没有测试，请检查目录。")
                ok = False
            continue
        if args.list:
            for case in _iter_cases(suite):
                print(case.id())
            for file in files:
                print(file.relative_to(TESTS_DIR))
            total += count + len(files)
            continue
        if count:
            result = unittest.TextTestRunner(
                verbosity=2 if args.verbose else 1, failfast=args.failfast, stream=sys.stdout,
                resultclass=CountingResult,
            ).run(suite)
            ok &= result.wasSuccessful()
            total += result.testsRun
            passed += result.passed
            todo += len(result.expectedFailures)
            skipped += len(result.skipped)
            if args.failfast and not ok:
                break
        if files:
            js_ok, n, successes, skip, known = _run_js(files, args.verbose)
            ok &= js_ok
            total += n
            passed += successes
            skipped += skip
            todo += known
            if args.failfast and not ok:
                break
    if not total:
        print("没有执行或列出任何测试。")
        return 1
    if not args.list:
        if args.strict and (skipped or todo):
            ok = False
        print(f"合计: {_status(ok, skipped, todo)} | 总数 {total} | 通过 {passed} | 已知失败 {todo} | 跳过 {skipped}")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
