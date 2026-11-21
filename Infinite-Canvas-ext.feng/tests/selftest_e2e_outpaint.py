"""AI 智能扩图端到端真实模拟测试验收脚本。

模拟前端向扩图服务发起扩图请求：
构造真实图片输入 -> 触发 process_outpaint -> 调用大模型扩图/底图生成 -> 结果保存落盘 -> 验证生成文件完整性与图片像素可读性。

运行方式：
    Infinite-Canvas\\python\\python.exe Infinite-Canvas-ext.feng\\tests\\selftest_e2e_outpaint.py
"""
import os
import sys
import time

TEST_DIR = os.path.dirname(os.path.abspath(__file__))
FENG_DIR = os.path.dirname(TEST_DIR)
APP_DIR = os.path.abspath(os.path.join(FENG_DIR, "..", "Infinite-Canvas"))

sys.path.insert(0, FENG_DIR)
sys.path.insert(0, APP_DIR)

from PIL import Image
from feng_services import outpaint_service as service


def check(title, condition, detail=""):
    if condition:
        print(f"  [PASS] {title}")
    else:
        print(f"  [FAIL] {title} {detail}")
        sys.exit(1)


def main():
    print("=" * 65)
    print("  🚀 开始 AI 智能扩图端到端全链路真实模拟测试验收")
    print("=" * 65)

    # 1. 构造一张真实的本地测试图片 (800x600 渐变风景图)
    print("\n[Step 1] 创建真实测试图片输入源")
    test_img_dir = os.path.join(APP_DIR, "output")
    os.makedirs(test_img_dir, exist_ok=True)
    test_img_path = os.path.join(test_img_dir, "test_e2e_input_sample.png")
    
    img = Image.new("RGB", (800, 600), color=(50, 120, 200))
    # 在图片中绘制一个简单主体
    for x in range(300, 500):
        for y in range(200, 400):
            img.putpixel((x, y), (230, 80, 80))
    img.save(test_img_path, format="PNG")
    check("成功创建并保存真实测试输入图 (800x600)", os.path.exists(test_img_path))
    print(f"      输入图片路径: {test_img_path}")

    # 2. 模拟前端节点向后端发送扩图请求 (上+100px, 右+200px)
    print("\n[Step 2] 模拟前端提交 AI 智能扩图请求 (top=100, right=200)")
    prompt_text = "自然延伸公园跑道与蓝天绿树，光影协调一致"
    top_px = 100
    bottom_px = 0
    left_px = 0
    right_px = 200

    t0 = time.time()
    result = service.process_outpaint(
        image_source=test_img_path,
        top=top_px,
        bottom=bottom_px,
        left=left_px,
        right=right_px,
        fill_mode="ai_outpaint_model",
        prompt=prompt_text,
        run_model=True,
    )
    cost_ms = int((time.time() - t0) * 1000)

    print(f"      请求耗时: {cost_ms} ms")
    print(f"      响应结果: success={result.get('success')}, mode={result.get('mode')}")
    print(f"      产物链接: {result.get('url')}")
    print(f"      状态说明: {result.get('status_text')}")

    # 3. 验证返回数据结构
    print("\n[Step 3] 验证响应结构与尺寸元数据")
    check("响应包含 url 字段", bool(result.get("url")), str(result))
    check("原始尺寸记录正确 (800, 600)", result.get("original_size") == [800, 600], str(result.get("original_size")))
    check("目标尺寸计算正确 (1000, 700)", result.get("target_size") == [1000, 700], str(result.get("target_size")))
    check("外扩像素记录正确", result.get("expanded_px") == {"top": 100, "bottom": 0, "left": 0, "right": 200})

    # 4. 验证生成产物真实落盘与图像可读性
    print("\n[Step 4] 验证生成产物落盘文件与图像完整性")
    res_url = result.get("url")
    if res_url.startswith("/output/"):
        disk_path = os.path.join(APP_DIR, "output", res_url.replace("/output/", ""))
    elif os.path.isabs(res_url):
        disk_path = res_url
    else:
        disk_path = os.path.join(APP_DIR, "output", os.path.basename(res_url))

    check("生成产物文件存在于磁盘 output 目录", os.path.exists(disk_path), f"path={disk_path}")
    
    # 打开生成的图片并检查格式和像素
    out_img = Image.open(disk_path)
    check("产物图片可被 PIL 正常解析", out_img is not None)
    out_w, out_h = out_img.size
    print(f"      磁盘产物分辨率: {out_w} × {out_h} (Format: {out_img.format})")
    check("产物宽度大于等于 800px", out_w >= 800, f"width={out_w}")
    check("产物高度大于等于 600px", out_h >= 600, f"height={out_h}")

    print("\n" + "=" * 65)
    print("  🎉 [验收合格] AI 智能扩图端到端全链路模拟测试 100% 通过！")
    print("=" * 65)


if __name__ == "__main__":
    main()
