import asyncio
import os
from playwright.async_api import async_playwright

async def main():
    async with async_playwright() as p:
        try:
            browser = await p.chromium.launch(channel="chrome", headless=True)
        except Exception:
            browser = await p.chromium.launch(channel="msedge", headless=True)
        
        page = await browser.new_page(viewport={"width": 1920, "height": 1080})
        console_logs = []
        page.on("console", lambda msg: console_logs.append(f"[{msg.type}] {msg.text}"))

        url = "http://127.0.0.1:3000/static/canvas.html?id=f0392861751d4eccacfb30944071dfb0"
        await page.goto(url, wait_until="networkidle")
        await asyncio.sleep(2)

        # 检查日志按钮与弹窗初始状态
        btn = await page.query_selector("#canvasLogToggle")
        print(f"1. #canvasLogToggle 存在: {btn is not None}")

        modal = await page.query_selector("#logModal")
        modal_class = await modal.get_attribute("class") if modal else "None"
        print(f"2. #logModal 初始 class: {modal_class}")

        # 点击日志按钮
        if btn:
            await btn.click()
            await asyncio.sleep(1)

        modal_class_after = await modal.get_attribute("class") if modal else "None"
        print(f"3. 点击后 #logModal class: {modal_class_after}")

        # 检查 logList 内容
        list_html = await page.evaluate("() => document.getElementById('logList')?.innerHTML?.slice(0, 300)")
        print(f"4. logList 渲染前 300 字符:\n{list_html}")

        # 截图保存
        shot_path = r"F:\代码&工具\Canvas\Canvas-Downloads\verify-log-modal.png"
        await page.screenshot(path=shot_path)
        print(f"5. 截图已保存: {shot_path}")

        print("\n--- Console Logs ---")
        for log in console_logs[-15:]:
            print(log)

        await browser.close()

if __name__ == "__main__":
    asyncio.run(main())
