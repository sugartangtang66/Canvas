import asyncio
import time
import httpx
import os
import sys
import base64
from io import BytesIO
from PIL import Image

CANVAS_ROOT = r"F:\代码&工具\Canvas"
if CANVAS_ROOT not in sys.path:
    sys.path.insert(0, CANVAS_ROOT)
sys.path.insert(0, os.path.join(CANVAS_ROOT, "Infinite-Canvas-ext"))
sys.path.insert(0, os.path.join(CANVAS_ROOT, "Infinite-Canvas-ext.feng"))
sys.path.insert(0, os.path.join(CANVAS_ROOT, "Infinite-Canvas"))

from fastapi.testclient import TestClient
import combined_bootstrap

client = TestClient(combined_bootstrap.app)

# Create 3 small base64 test images
def make_test_img_data_url(color):
    img = Image.new("RGB", (256, 256), color=color)
    buf = BytesIO()
    img.save(buf, format="JPEG")
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return f"data:image/jpeg;base64,{b64}"

img1 = make_test_img_data_url((30, 30, 30))
img2 = make_test_img_data_url((60, 60, 60))
img3 = make_test_img_data_url((90, 90, 90))

sys_prompt = "你是顶级品牌执行创意总监 (ECD)，兼具商业摄影、品牌设计和转化文案能力。根据产品3张图片，输出可直接用于 GPT 图像模型或 Nano Banana 的中文图片提示词，目标是品质感与商业化平衡。"

print("\n--- Testing LLM with 3 Images on RunningHub (google/gemini-3.1-flash-lite-preview) ---")
t0 = time.time()
try:
    resp = client.post("/api/canvas-llm", json={
        "message": "一束硬朗的顶侧逆光勾勒出帽子独特的哥特式刺绣徽标与侧面皮革翼状饰边",
        "model": "google/gemini-3.1-flash-lite-preview",
        "provider": "runninghub",
        "system_prompt": sys_prompt,
        "images": [img1, img2, img3],
        "messages": []
    })
    print(f"Status: {resp.status_code}, Elapsed: {time.time()-t0:.2f}s")
    if resp.status_code == 200:
        print("Response Text:", resp.json().get("text")[:200])
    else:
        print("Error Status:", resp.status_code)
        print("Error Response Body:", resp.text)
except Exception as e:
    print("Exception in LLM:", e)

# Also test GPT-API (bananapro.top) image generation if provider exists
print("\n--- Testing API Generate (bananapro.top) ---")
try:
    resp2 = client.post("/api/generate", json={
        "prompt": "一束硬朗的顶侧逆光勾勒出帽子独特的哥特式刺绣徽标",
        "api_provider": "custom-api-5", # bananapro.top
        "model": "gpt-image-2.5-flare",
        "size": "1024x1024"
    })
    print(f"Generate Status: {resp2.status_code}")
    print(f"Generate Body: {resp2.text[:200]}")
except Exception as e:
    print("Exception in Generate:", e)
