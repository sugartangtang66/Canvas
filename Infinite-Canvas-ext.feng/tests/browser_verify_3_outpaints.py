"""浏览器端 3 种不同 AI 扩图成品的全链路模拟操作与大图全屏预览截图验收脚本。
输出目录：C:\\Users\\DVANES\\Desktop\\output
"""
import asyncio
import os

DESKTOP_DIR = r"C:\Users\DVANES\Desktop"
OUTPUT_DIR = os.path.join(DESKTOP_DIR, "output")
os.makedirs(OUTPUT_DIR, exist_ok=True)

from playwright.async_api import async_playwright

CANVAS_ID = "eaa40ee8c8cb4b498065419626dfcd32"
CANVAS_URL = f"http://127.0.0.1:3000/static/canvas.html?id={CANVAS_ID}"


async def main():
    print("=" * 65)
    print("  🖥️ 启动浏览器对 3 种 AI 扩图进行全景与全屏大图预览实测截图")
    print("=" * 65)

    async with async_playwright() as p:
        try:
            browser = await p.chromium.launch(channel="msedge", headless=True)
        except Exception:
            browser = await p.chromium.launch(channel="chrome", headless=True)

        context = await browser.new_context(viewport={"width": 1920, "height": 1080})
        page = await context.new_page()

        await page.goto(CANVAS_URL, wait_until="networkidle", timeout=45000)
        await asyncio.sleep(2.5)

        # 1. 视口平移对齐节点并截图全景
        print("[Step 1] 视口平移对齐 AI 扩图与 OUTPUT 节点...")
        await page.evaluate("""() => {
            var target = (nodes || []).find(n => n.type === 'outpaint');
            if (target && typeof viewport !== 'undefined') {
                viewport.scale = 1.0;
                viewport.x = window.innerWidth / 2 - target.x - 350;
                viewport.y = window.innerHeight / 2 - target.y - 180;
                var world = document.getElementById('world') || document.querySelector('.world');
                if (world) {
                    world.style.transform = 'translate(' + viewport.x + 'px, ' + viewport.y + 'px) scale(' + viewport.scale + ')';
                }
                if (typeof renderLinks === 'function') renderLinks();
                if (typeof renderMinimap === 'function') renderMinimap();
            }
        }""")
        await asyncio.sleep(2)

        shot1 = os.path.join(OUTPUT_DIR, "01_canvas_3_outpaints_overview.png")
        await page.screenshot(path=shot1, full_page=False)
        print(f"  [截图 1 已生成] 3 种扩图节点全景 -> {shot1}")

        # 2. 逐一打开 3 种扩图的大图预览并截图
        outpaint_items = [
            ("02_outpaint_16x9_widescreen_preview.png", 0, "16:9 宽屏横幅扩图"),
            ("03_outpaint_1x1_square_preview.png", 1, "1:1 正方形画幅扩图"),
            ("04_outpaint_9x16_poster_preview.png", 2, "9:16 竖屏海报扩图")
        ]

        for filename, idx, label in outpaint_items:
            print(f"\n[Step {idx+2}] 正在打开【{label}】全屏大图预览...")
            opened = await page.evaluate(f"""() => {{
                var targetOut = (nodes || []).find(n => n.id === 'out_6af1fb7bc13158_1795233366426');
                if (targetOut && targetOut.images && targetOut.images.length > {idx}) {{
                    var imgUrl = targetOut.images[{idx}].url;
                    if (typeof openOutputLightbox === 'function') {{
                        openOutputLightbox(imgUrl, targetOut);
                        return {{ success: true, url: imgUrl }};
                    }}
                }}
                return {{ success: false }};
            }}""")
            print(f"  触发大图预览: {opened}")
            await asyncio.sleep(2.5)

            shot = os.path.join(OUTPUT_DIR, filename)
            await page.screenshot(path=shot, full_page=False)
            print(f"  [截图已生成] {label} -> {shot}")

        await browser.close()
        print(f"\n🎉 全部 3 种扩图大图实测截图已保存至桌面: {OUTPUT_DIR}")


if __name__ == "__main__":
    asyncio.run(main())
