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

from fastapi.testclient import TestClient
import combined_bootstrap

client = TestClient(combined_bootstrap.app)

# Test 1: Single LLM call
print("\n--- 1. Testing Single LLM Call ---")
t0 = time.time()
try:
    resp = client.post("/api/canvas-llm", json={
        "message": "请用一句话描述一个黑色棒球帽",
        "model": "google/gemini-3.1-flash-lite-preview",
        "provider": "runninghub",
        "system_prompt": "You are a helpful assistant.",
        "messages": []
    })
    print(f"Status: {resp.status_code}, Elapsed: {time.time()-t0:.2f}s")
    if resp.status_code == 200:
        print("Response Text:", resp.json().get("text")[:100])
    else:
        print("Error Response:", resp.text)
except Exception as e:
    print("Exception in LLM:", e)

# Test 2: Concurrency test using httpx with testclient transport or async
print("\n--- 2. Testing Concurrency (2 Concurrent LLM calls) ---")
async def run_async_test():
    transport = httpx.ASGITransport(app=combined_bootstrap.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as aclient:
        async def call_llm(idx):
            t_start = time.time()
            try:
                res = await aclient.post("/api/canvas-llm", json={
                    "message": f"任务{idx}: 描述一顶黑色帽子",
                    "model": "google/gemini-3.1-flash-lite-preview",
                    "provider": "runninghub",
                    "system_prompt": "You are a helpful assistant."
                }, timeout=60.0)
                print(f"[Async LLM {idx}] Status={res.status_code}, Time={time.time()-t_start:.2f}s, Response={res.text[:80]}")
                return res
            except Exception as exc:
                print(f"[Async LLM {idx}] Exception: {exc}")
                return None

        # Test concurrent LLM calls
        print("Launching 2 concurrent LLM calls...")
        t_all = time.time()
        res1, res2 = await asyncio.gather(call_llm(1), call_llm(2))
        print(f"Both completed in {time.time()-t_all:.2f}s")

asyncio.run(run_async_test())
