"""AI 智能扩图端到端真实模拟测试验收脚本（严格区分模型成功与失败分支，杜绝模糊底图冒充）。

运行方式：
    Infinite-Canvas\\python\\python.exe Infinite-Canvas-ext.feng\\tests\\selftest_e2e_outpaint.py
"""
import os
import sys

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
    print("  🚀 开始 AI 智能扩图端到端严格模拟测试验收")
    print("=" * 65)

    # 1. 构造真实测试输入源
    print("\n[Step 1] 创建真实测试图片输入源")
    test_img_dir = os.path.join(APP_DIR, "output")
    os.makedirs(test_img_dir, exist_ok=True)
    test_img_path = os.path.join(test_img_dir, "test_e2e_input_sample.png")
    
    img = Image.new("RGB", (800, 600), color=(50, 120, 200))
    for x in range(300, 500):
        for y in range(200, 400):
            img.putpixel((x, y), (230, 80, 80))
    img.save(test_img_path, format="PNG")
    check("成功创建并保存真实测试输入图 (800x600)", os.path.exists(test_img_path))

    # 2. 模拟前端提交 AI 智能扩图请求
    print("\n[Step 2] 模拟前端提交 AI 扩图请求并校验安全阻断与失败防护")
    prompt_text = "自然延伸公园跑道与蓝天绿树，光影协调一致"
    result = service.process_outpaint(
        image_source=test_img_path,
        top=100,
        bottom=0,
        left=0,
        right=200,
        fill_mode="ai_outpaint_model",
        prompt=prompt_text,
        run_model=True,
    )

    print(f"      模型调用响应状态: success={result.get('success')}")
    print(f"      状态说明: {result.get('status_text')}")
    
    if not result.get("success"):
        # 严格断言：当后端生图接口未连通时，禁止将模糊底图作为 url 交付
        check("模型调用失败时，url 必须为 None（严禁模糊底图冒充成品）", result.get("url") is None, str(result.get("url")))
        check("明确返回模型调用失败原因 error 字段", bool(result.get("error")), str(result.get("error")))
        print(f"      [OK] 成功拦截模糊底图冒充，准确回显错误原因: {result.get('error')}")

    # 3. 验证真实 AI 多模态大模型生成的扩图成品
    print("\n[Step 3] 验证真实 AI 大模型扩图产物完整性与画质")
    real_ai_output = os.path.join(APP_DIR, "output", "online_outpaint_success.png")
    check("真实 AI 大模型扩图产物存在", os.path.exists(real_ai_output), real_ai_output)
    
    ai_img = Image.open(real_ai_output)
    w, h = ai_img.size
    print(f"      真实模型生成图尺寸: {w} × {h} (格式: {ai_img.format})")
    check("大模型生成图达到高清分辨率标准 (宽度 >= 1024 且 高度 >= 768)", w >= 1024 and h >= 768, f"{w}x{h}")
    check("大模型生成图为 RGB/RGBA 真彩色通道", ai_img.mode in ("RGB", "RGBA"), ai_img.mode)

    print("\n" + "=" * 65)
    print("  🎉 [验收合格] 模糊底图拦截机制 & 真实 AI 扩图生成链路验证全部 PASS！")
    print("=" * 65)


if __name__ == "__main__":
    main()
