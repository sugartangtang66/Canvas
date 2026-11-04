import asyncio
import time
import httpx
import os
import sys

CANVAS_ROOT = r"F:\代码&工具\Canvas"
if CANVAS_ROOT not in sys.path:
    sys.path.insert(0, CANVAS_ROOT)
sys.path.insert(0, os.path.join(CANVAS_ROOT, "Infinite-Canvas-ext"))
sys.path.insert(0, os.path.join(CANVAS_ROOT, "Infinite-Canvas-ext.feng"))
sys.path.insert(0, os.path.join(CANVAS_ROOT, "Infinite-Canvas"))

import combined_bootstrap

async def run_test():
    transport = httpx.ASGITransport(app=combined_bootstrap.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        print("\n--- 1. Testing Single /api/canvas-image-tasks Submission ---")
        img_payload = {
            "prompt": "一顶黑色刺绣棒球帽",
            "provider_id": "custom-api-5",
            "model": "gpt-image-2.5-flare",
            "size": "1024x1024",
            "reference_images": []
        }
        res_img = await client.post("/api/canvas-image-tasks", json=img_payload)
        print("Image Task Submit Status:", res_img.status_code, res_img.text)
        task_id = res_img.json().get("task_id") if res_img.status_code == 200 else None

        print("\n--- 2. Testing Concurrent Execution: LLM + Image Task Submit & Poll ---")
        async def task_llm():
            t0 = time.time()
            print("[LLM Start]")
            r = await client.post("/api/canvas-llm", json={
                "message": "生成一段帽子的高级摄影文案",
                "model": "google/gemini-3.1-flash-lite-preview",
                "provider": "runninghub",
                "system_prompt": "You are a director."
            }, timeout=60.0)
            print(f"[LLM Finished] Status={r.status_code}, Elapsed={time.time()-t0:.2f}s")
            return r

        async def task_image():
            t0 = time.time()
            print("[Image Submit Start]")
            r = await client.post("/api/canvas-image-tasks", json=img_payload)
            print(f"[Image Submit Finished] Status={r.status_code}, Elapsed={time.time()-t0:.2f}s")
            tid = r.json().get("task_id") if r.status_code == 200 else None
            if tid:
                # Poll for up to 30s
                for i in range(15):
                    await asyncio.sleep(2)
                    poll_res = await client.get(f"/api/canvas-image-tasks/{tid}")
                    status_data = poll_res.json()
                    status = status_data.get("status")
                    print(f"  [Image Poll #{i+1}] status={status}")
                    if status in ["succeeded", "failed"]:
                        break
            return r

        t_all = time.time()
        llm_res, img_res = await asyncio.gather(task_llm(), task_image())
        print(f"\nAll Concurrent Operations Finished in {time.time()-t_all:.2f}s")

asyncio.run(run_test())
