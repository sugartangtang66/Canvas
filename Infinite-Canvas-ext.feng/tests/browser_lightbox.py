"""精准调用 openOutputLightbox 打开 AI 扩图大图预览并全屏高清截图"""
import asyncio
import os

DESKTOP_DIR = r"C:\Users\DVANES\Desktop"
OUTPUT_DIR = os.path.join(DESKTOP_DIR, "output")
os.makedirs(OUTPUT_DIR, exist_ok=True)

from playwright.async_api import async_playwright

CANVAS_ID = "eaa40ee8c8cb4b498065419626dfcd32"
CANVAS_URL = f"http://127.0.0.1:3000/static/canvas.html?id={CANVAS_ID}"


async def main():
    async with async_playwright() as p:
        try:
            browser = await p.chromium.launch(channel="msedge", headless=True)
        except Exception:
            browser = await p.chromium.launch(channel="chrome", headless=True)

        context = await browser.new_context(viewport={"width": 1920, "height": 1080})
        page = await context.new_page()

        await page.goto(CANVAS_URL, wait_until="networkidle", timeout=45000)
        await asyncio.sleep(2.5)

        # 触发 openOutputLightbox
        opened = await page.evaluate("""() => {
            var targetOut = (nodes || []).find(n => n.id === 'out_6af1fb7bc13158_1795233366426');
            if (targetOut && targetOut.images && targetOut.images.length > 0) {
                var imgUrl = targetOut.images[0].url;
                if (typeof openOutputLightbox === 'function') {
                    openOutputLightbox(imgUrl, targetOut);
                    return { success: true, url: imgUrl };
                }
            }
            return { success: false };
        }""")
        print("大图预览调用结果:", opened)
        await asyncio.sleep(2.5)

        shot = os.path.join(OUTPUT_DIR, "02_real_lightbox_preview.png")
        await page.screenshot(path=shot, full_page=False)
        print(f"大图预览全屏截图已保存: {shot}")
        await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
