"""AI 智能扩图（模型生成与掩膜生成）全链路自测脚本。
运行方式：
    Infinite-Canvas\\python\\python.exe Infinite-Canvas-ext.feng\\tests\\selftest_outpaint_model.py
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
    print("=== 开始 AI 智能扩图（模型生成与掩膜）自测试 ===")

    # 1. 验证支持的扩图模式列表
    print("\n[1] 验证扩图模式字典定义")
    modes = service.get_supported_fill_modes()
    mode_ids = [m["id"] for m in modes]
    check("包含 ai_outpaint_model (模型生图)", "ai_outpaint_model" in mode_ids)
    check("包含 ai_outpaint (底图+Mask)", "ai_outpaint" in mode_ids)
    check("包含 transparent, solid, edge_blur, edge_replicate", 
          all(k in mode_ids for k in ["transparent", "solid", "edge_blur", "edge_replicate"]))

    # 2. 创建临时测试图片
    print("\n[2] 测试本地底图垫充与黑白 Mask 掩膜生成")
    test_img_path = os.path.join(APP_DIR, "output", "_test_outpaint_src.png")
    os.makedirs(os.path.dirname(test_img_path), exist_ok=True)
    src_img = Image.new("RGBA", (200, 100), (255, 0, 0, 255))
    src_img.save(test_img_path)

    # 3. 测试纯底图+掩膜模式
    res_mask_only = service.process_outpaint(
        image_source=test_img_path,
        top=20,
        bottom=40,
        left=30,
        right=50,
        fill_mode="ai_outpaint",
        generate_mask=True,
    )
    check("底图+掩膜处理成功", res_mask_only.get("success") is True)
    check("目标宽度正确 (200 + 30 + 50 = 280)", res_mask_only["target_size"][0] == 280)
    check("目标高度正确 (100 + 20 + 40 = 160)", res_mask_only["target_size"][1] == 160)
    check("已生成 Mask 掩膜 URL", bool(res_mask_only.get("mask_url")))

    # 校验 Mask 图像像素值（原图区域为 0，扩出区域为 255）
    mask_file = os.path.join(APP_DIR, res_mask_only["mask_url"].lstrip("/"))
    check("Mask 文件实际存在于磁盘", os.path.exists(mask_file))
    mask_pil = Image.open(mask_file).convert("L")
    # 原图区域中心像素应该为 0 (黑色)
    center_val = mask_pil.getpixel((30 + 100, 20 + 50))
    # 边缘扩充区域像素应该为 255 (白色)
    top_edge_val = mask_pil.getpixel((10, 10))
    check("Mask 原图区域为黑色(0)", center_val == 0, f"实际={center_val}")
    check("Mask 扩图区域为白色(255)", top_edge_val == 255, f"实际={top_edge_val}")

    # 4. 验证 AI 模型扩图调用与容错机制
    print("\n[3] 验证 AI 模型扩图调用接口与容错兜底")
    res_model = service.process_outpaint(
        image_source=test_img_path,
        top=50,
        bottom=50,
        left=50,
        right=50,
        fill_mode="ai_outpaint_model",
        prompt="extend natural landscape",
        generate_mask=True,
    )
    # 无论是否配置了真实 API Key，都必须能返回有效的底图或处理结果，不可发生未捕获崩溃
    check("模型扩图调用安全容错（不崩溃且返回底图或生图URL）", bool(res_model.get("url") or res_model.get("base_padded_url")))
    check("返回状态文本 status_text", bool(res_model.get("status_text")))

    # 5. 清理测试临时文件
    try:
        if os.path.exists(test_img_path):
            os.remove(test_img_path)
    except Exception:
        pass

    print("\n=== 全部测试通过！===")


if __name__ == "__main__":
    main()
