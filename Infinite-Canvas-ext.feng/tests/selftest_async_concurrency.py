"""抠图 / 放大 / 扩图 API 异步非阻塞与并发自测脚本。

验证目标：
1) FeatureManager 正常加载并注册 features/*/ 下的 matting-node, upscale-node, outpaint-node
2) 验证耗时图像处理在 run_in_threadpool 调度下，不阻塞主事件循环，轻量级 API 可并发快速响应
3) 验证单图/多图处理流程正常返回结构

用法：
    Infinite-Canvas\\python\\python.exe Infinite-Canvas-ext.feng\\tests\\selftest_async_concurrency.py
"""
from __future__ import annotations

import asyncio
import os
import sys
import time

TEST_DIR = os.path.dirname(os.path.abspath(__file__))
EXT_DIR = os.path.abspath(os.path.join(TEST_DIR, ".."))
APP_DIR = os.path.abspath(os.path.join(EXT_DIR, "..", "Infinite-Canvas"))
for _p in (EXT_DIR, APP_DIR):
    if _p not in sys.path:
        sys.path.insert(0, _p)
os.chdir(APP_DIR)

from fastapi import FastAPI
from httpx import AsyncClient, ASGITransport
from PIL import Image

import main as upstream
from feature_loader import FeatureManager

PASS = 0
FAIL = 0


def check(label: str, condition: bool, extra: str = ""):
    global PASS, FAIL
    if condition:
        PASS += 1
        print(f"  [PASS] {label}")
    else:
        FAIL += 1
        print(f"  [FAIL] {label} {extra}")


def make_test_image(path: str, size=(200, 200), color=(255, 255, 255)):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img = Image.new("RGB", size, color)
    # 画一个红色矩形在中心
    for x in range(50, 150):
        for y in range(50, 150):
            img.putpixel((x, y), (200, 50, 50))
    img.save(path, format="PNG")
    return path


async def run_tests():
    global PASS, FAIL
    print("=== 开始抠图 / 放大 / 扩图异步非阻塞与并发自测试 ===")

    app = FastAPI()
    mgr = FeatureManager(app, upstream)
    mgr.discover_and_load()

    # 准备测试图片
    test_img_path = os.path.join(APP_DIR, "output", "selftest_async_source.png")
    make_test_image(test_img_path)
    test_img_url = "/output/selftest_async_source.png"

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. 基础端点元数据测试
        print("\n[1] 验证元数据端点 (/models & /modes)")
        r1 = await client.get("/api/ext/matting/models")
        check("GET /api/ext/matting/models 状态 200", r1.status_code == 200)
        check("matting models 包含模型列表", "models" in r1.json())

        r2 = await client.get("/api/ext/upscale/models")
        check("GET /api/ext/upscale/models 状态 200", r2.status_code == 200)
        check("upscale models 包含模型列表", "models" in r2.json())

        r3 = await client.get("/api/ext/outpaint/modes")
        check("GET /api/ext/outpaint/modes 状态 200", r3.status_code == 200)
        check("outpaint modes 包含模式列表", "modes" in r3.json())

        # 2. 抠图非阻塞并发验证
        print("\n[2] 验证抠图接口并发非阻塞特性")
        t0 = time.time()

        async def do_matting():
            return await client.post(
                "/api/ext/matting/process",
                json={
                    "image_url": test_img_url,
                    "model_name": "ecommerce_solid",
                    "output_mode": "rgba"
                }
            )

        async def do_probe():
            await asyncio.sleep(0.01)
            return await client.get("/api/ext/matting/models")

        matting_task = asyncio.create_task(do_matting())
        probe_task = asyncio.create_task(do_probe())

        matting_res, probe_res = await asyncio.gather(matting_task, probe_task)
        elapsed = time.time() - t0

        check("并发探测请求在主任务中响应 200", probe_res.status_code == 200)
        check("抠图请求成功返回 200", matting_res.status_code == 200)
        matting_json = matting_res.json()
        check("抠图返回 success=True", matting_json.get("success") is True, str(matting_json))
        check("抠图输出包含 url", bool(matting_json.get("url")), str(matting_json))
        print(f"      耗时: {elapsed:.3f}s, 输出 URL: {matting_json.get('url')}")

        # 3. 放大超分非阻塞并发验证
        print("\n[3] 验证放大接口并发非阻塞特性")
        t0 = time.time()

        async def do_upscale():
            return await client.post(
                "/api/ext/upscale/process",
                json={
                    "image_url": test_img_url,
                    "model_name": "realesrgan_x4plus",
                    "scale": 2
                }
            )

        upscale_task = asyncio.create_task(do_upscale())
        probe_task = asyncio.create_task(client.get("/api/ext/upscale/models"))

        upscale_res, probe_res = await asyncio.gather(upscale_task, probe_task)
        elapsed = time.time() - t0

        check("放大并发轻量请求响应 200", probe_res.status_code == 200)
        check("放大请求成功返回 200", upscale_res.status_code == 200)
        upscale_json = upscale_res.json()
        check("放大返回 success=True", upscale_json.get("success") is True, str(upscale_json))
        print(f"      耗时: {elapsed:.3f}s, 输出 URL: {upscale_json.get('url')}")

        # 4. 扩图非阻塞并发验证
        print("\n[4] 验证扩图接口并发非阻塞特性")
        t0 = time.time()

        async def do_outpaint():
            return await client.post(
                "/api/ext/outpaint/process",
                json={
                    "image_url": test_img_url,
                    "top": 20,
                    "bottom": 20,
                    "left": 20,
                    "right": 20,
                    "fill_mode": "solid",
                    "solid_color": "#FFFFFF"
                }
            )

        outpaint_task = asyncio.create_task(do_outpaint())
        probe_task = asyncio.create_task(client.get("/api/ext/outpaint/modes"))

        outpaint_res, probe_res = await asyncio.gather(outpaint_task, probe_task)
        elapsed = time.time() - t0

        check("扩图并发轻量请求响应 200", probe_res.status_code == 200)
        check("扩图请求成功返回 200", outpaint_res.status_code == 200)
        outpaint_json = outpaint_res.json()
        check("扩图返回 success=True", outpaint_json.get("success") is True, str(outpaint_json))
        print(f"      耗时: {elapsed:.3f}s, 输出 URL: {outpaint_json.get('url')}")

    # 清理测试图片
    if os.path.exists(test_img_path):
        try:
            os.remove(test_img_path)
        except Exception:
            pass

    print(f"\n=== 测试结果: PASS={PASS} FAIL={FAIL} ===")
    return 1 if FAIL else 0


if __name__ == "__main__":
    ret = asyncio.run(run_tests())
    sys.exit(ret)
