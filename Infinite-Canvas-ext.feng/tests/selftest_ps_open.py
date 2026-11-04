"""ps-open 接口自测（无需真实 Photoshop，也不会弹出 GUI）。

覆盖：
  1) Photoshop.exe 路径安全校验（相对路径 / 不存在 / 非 .exe / 下载目录内）
  2) 原图解析：同源相对地址（/assets、/output）、本机绝对地址 → 本地拷贝
  3) 缩略图拒绝：/api/media-preview 无 url 参数 → 明确报错
  4) 缩略图解包：/api/media-preview?url=… → 还原成原图
  5) 绝对 http(s) 下载 + 大小上限
  6) HTTP 接口：POST /api/custom/feng/ps-open、GET /status（spawn 被替换，不启动 PS）
  7) 真实 Popen 非阻塞启动 + 参数传递（用受控 .py 脚本验证，无 GUI）

用法（用官方内置解释器）：
    Infinite-Canvas\\python\\python.exe Infinite-Canvas-ext.feng\\tests\\selftest_ps_open.py
"""
from __future__ import annotations

import http.server
import json
import os
import socketserver
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid

TEST_DIR = os.path.dirname(os.path.abspath(__file__))
EXT_DIR = os.path.abspath(os.path.join(TEST_DIR, ".."))
APP_DIR = os.path.abspath(os.path.join(EXT_DIR, "..", "Infinite-Canvas"))
for _p in (EXT_DIR, APP_DIR):
    if _p not in sys.path:
        sys.path.insert(0, _p)
os.chdir(APP_DIR)

import main as upstream  # noqa: E402
from feng_services import ps_open_service  # noqa: E402
from feng_routers.ps_open_ext import router  # noqa: E402

PASS = 0
FAIL = 0


def check(label, condition, extra=""):
    global PASS, FAIL
    if condition:
        PASS += 1
        print(f"  [PASS] {label}")
    else:
        FAIL += 1
        print(f"  [FAIL] {label} {extra}")


def make_png(path, size=(64, 48), color=(200, 30, 30)):
    from PIL import Image

    os.makedirs(os.path.dirname(path), exist_ok=True)
    Image.new("RGB", size, color).save(path, format="PNG")
    return path


# --------------------------------------------------------------------------- #
def test_path_safety():
    print("\n[1] Photoshop.exe 路径安全校验")
    good = sys.executable  # 绝对路径、真实存在、.exe
    path, err = ps_open_service._safe_exe_path(good)
    check("合法的绝对 .exe 通过", bool(path) and not err, err)

    path, err = ps_open_service._safe_exe_path("Photoshop.exe")
    check("相对路径被拒绝", not path and bool(err), err)

    path, err = ps_open_service._safe_exe_path(r"C:\no\such\Photoshop.exe")
    check("不存在的路径被拒绝", not path and bool(err), err)

    path, err = ps_open_service._safe_exe_path(os.path.join(APP_DIR, "main.py"))
    check("非 .exe 被拒绝", not path and bool(err), err)

    ps_open_service._ensure_open_dir()
    inside = os.path.join(ps_open_service.open_dir(), "evil.exe")
    with open(inside, "wb") as fh:
        fh.write(b"MZ")
    path, err = ps_open_service._safe_exe_path(inside)
    check("下载目录内的文件被拒绝", not path and bool(err), err)
    os.remove(inside)


def test_resolve_local(image_name):
    print("\n[2] 原图解析：同源相对地址 / 本机绝对地址")
    local_path = upstream.output_path_for(image_name, "output")
    make_png(local_path)
    size = os.path.getsize(local_path)

    url = upstream.output_url_for(image_name, "output")
    print(f"  fixture url = {url}")
    target = ps_open_service.resolve_target(url)
    check("相对地址 → 本地拷贝成功", target["kind"] == "local-copy")
    check("字节数一致", target["bytes"] == size, f'{target["bytes"]} != {size}')
    check("落盘文件存在", os.path.isfile(target["local_path"]))
    return url, size


def test_thumbnail_rules(url, size):
    print("\n[3][4] 缩略图：拒绝 / 还原")
    bad = "/api/media-preview?w=512&path=thumb-only"
    try:
        ps_open_service.resolve_target(bad)
        check("无 url 参数的缩略图被拒绝", False, "未报错")
    except ValueError as exc:
        check("无 url 参数的缩略图被拒绝", True)
        print(f"        -> {exc}")

    wrapped = "/api/media-preview?w=512&url=" + urllib.parse.quote(url, safe="")
    try:
        target = ps_open_service.resolve_target(wrapped)
        check("缩略图地址被还原成原图", target["bytes"] == size, target)
    except ValueError as exc:
        check("缩略图地址被还原成原图", False, str(exc))


def test_http_download(size_baseline):
    print("\n[5] 绝对 http(s) 下载 + 大小上限")
    serve_dir = tempfile.mkdtemp(prefix="ps_open_http_")
    name = "remote.png"
    make_png(os.path.join(serve_dir, name))

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=serve_dir, **kw)

        def log_message(self, *a):
            pass

    with socketserver.TCPServer(("127.0.0.1", 0), Handler) as httpd:
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{port}/{name}"
            target = ps_open_service.resolve_target(url)
            expected = os.path.getsize(os.path.join(serve_dir, name))
            check("http 下载成功", target["kind"] == "http-download")
            check("http 下载字节数一致", target["bytes"] == expected)

            original = ps_open_service.MAX_BYTES
            try:
                ps_open_service.MAX_BYTES = 10
                try:
                    ps_open_service.resolve_target(url)
                    check("超过大小上限被拒绝", False, "未报错")
                except ValueError as exc:
                    check("超过大小上限被拒绝", True)
                    print(f"        -> {exc}")
            finally:
                ps_open_service.MAX_BYTES = original
        finally:
            httpd.shutdown()


def test_endpoints(url):
    print("\n[6] HTTP 接口（spawn 被替换，不会启动 PS）")
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(router)
    client = TestClient(app)

    captured = {}

    def fake_spawn(exe, doc):
        captured["exe"] = exe
        captured["doc"] = doc
        return 4321

    original_spawn = ps_open_service._spawn
    ps_open_service._spawn = fake_spawn
    try:
        resp = client.post(
            "/api/custom/feng/ps-open",
            json={"url": url, "name": "canvas.png", "source": "lightbox", "exe": sys.executable},
        )
        body = resp.json()
        check("POST 成功 200", resp.status_code == 200, f"{resp.status_code} {body}")
        check("ok=true", body.get("ok") is True, body)
        check("返回 pid", body.get("pid") == 4321, body)
        check("传给 PS 的本地文件存在", os.path.isfile(captured.get("doc", "")))
        check("启动的是校验后的 exe", captured.get("exe") == sys.executable)
        check("返回文件名含原文件名", "canvas" in (body.get("name") or ""), body.get("name"))

        # 带 exe 覆盖以便跳过「未装 PS」的短路，直达地址解析分支
        resp = client.post(
            "/api/custom/feng/ps-open", json={"url": "", "exe": sys.executable}
        )
        body = resp.json()
        check("空地址 → 400 resolve_failed", resp.status_code == 400 and body.get("code") == "resolve_failed", body)

        resp = client.post("/api/custom/feng/ps-open", json={"url": url, "exe": "Photoshop.exe"})
        body = resp.json()
        check("不安全 exe → 400 invalid_exe", resp.status_code == 400 and body.get("code") == "invalid_exe", body)

        resp = client.get("/api/custom/feng/ps-open/status")
        body = resp.json()
        check("GET /status 正常", resp.status_code == 200 and "photoshop_found" in body, body)
        print(f"        status.photoshop_found = {body.get('photoshop_found')}")
    finally:
        ps_open_service._spawn = original_spawn


def test_real_popen():
    print("\n[7] 真实 Popen：非阻塞启动 + 参数传递（受控脚本，无 GUI）")
    tmp = tempfile.mkdtemp(prefix="ps_open_spawn_")
    script = os.path.join(tmp, "marker.py")
    marker = os.path.join(tmp, "marker.txt")
    with open(script, "w", encoding="utf-8") as fh:
        # 传进来的「文档路径」对 python 而言是 sys.argv[0]；写出来即验证参数透传。
        fh.write(
            "import sys\n"
            f"open(r'{marker}', 'w', encoding='utf-8').write(sys.argv[0])\n"
        )
    start = time.time()
    pid = ps_open_service._spawn(sys.executable, script)
    elapsed = time.time() - start
    check("Popen 立即返回（<2s，不阻塞）", elapsed < 2.0, f"{elapsed:.3f}s")
    check("拿到子进程 pid", isinstance(pid, int) and pid > 0, pid)
    content = ""
    for _ in range(100):
        if os.path.isfile(marker):
            try:
                with open(marker, "r", encoding="utf-8") as fh:
                    content = fh.read().strip()
            except OSError:
                content = ""
            if content:
                break
        time.sleep(0.1)
    check("子进程收到传入的本地文件路径", bool(content), content)
    check("argv 内容正确", content == script, f"{content!r} != {script!r}")


def main():
    print("=== ps-open 自测开始 ===")
    detect = ps_open_service.detect_photoshop()
    print(f"本机 Photoshop 探测: found={detect['found']} path={detect['path']!r} source={detect['source']}")
    print(f"candidates={json.dumps(detect['candidates'], ensure_ascii=False)}")

    image_name = "ps_open_selftest_" + uuid.uuid4().hex[:8] + ".png"
    test_path_safety()
    url, size = test_resolve_local(image_name)
    test_thumbnail_rules(url, size)
    test_http_download(size)
    test_endpoints(url)
    test_real_popen()

    print(f"\n=== 结果: PASS={PASS} FAIL={FAIL} ===")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
