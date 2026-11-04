import asyncio
import os
from playwright.async_api import async_playwright

SCREENSHOT_DIR = r"F:\代码&工具\Canvas\Canvas-Downloads"
os.makedirs(SCREENSHOT_DIR, exist_ok=True)

async def main():
    async with async_playwright() as p:
        # Launch using system Chrome or Edge
        try:
            browser = await p.chromium.launch(channel="chrome", headless=True)
        except Exception:
            browser = await p.chromium.launch(channel="msedge", headless=True)
        context = await browser.new_context(viewport={"width": 1920, "height": 1080})
        page = await context.new_page()

        console_logs = []
        page_errors = []

        page.on("console", lambda msg: console_logs.append(f"[{msg.type}] {msg.text}"))
        page.on("pageerror", lambda err: page_errors.append(str(err)))

        print("1. 正在访问画布页面...")
        url = "http://127.0.0.1:3000/static/canvas.html?id=f0392861751d4eccacfb30944071dfb0"
        await page.goto(url, wait_until="networkidle", timeout=30000)
        await asyncio.sleep(2)

        # 检查注入脚本
        scripts = await page.evaluate("() => Array.from(document.querySelectorAll('script')).map(s => s.src)")
        print(f"2. 页面已加载脚本数: {len(scripts)}")
        feng_scripts = [s for s in scripts if 'feng' in s]
        print(f"   已注入的 feng 插件脚本: {feng_scripts}")

        before_shot = os.path.join(SCREENSHOT_DIR, "verify-cascade-before.png")
        await page.screenshot(path=before_shot, full_page=False)
        print(f"3. 点击前截图已保存: {before_shot}")

        # 查找所有一键运行按钮
        cascade_buttons = await page.query_selector_all("button.gen-cascade-btn, [data-cascade]")
        print(f"4. 找到一键运行按钮数量: {len(cascade_buttons)}")

        btn_info = []
        for i, btn in enumerate(cascade_buttons):
            text = await btn.inner_text()
            data_id = await btn.get_attribute("data-cascade")
            data_stop = await btn.get_attribute("data-cascade-stop")
            btn_info.append(f"Button {i}: text='{text.strip()}', data-cascade='{data_id}', data-cascade-stop='{data_stop}'")
            print(f"   {btn_info[-1]}")

        if cascade_buttons:
            # 针对目标按钮进行点击
            target_btn = cascade_buttons[0]
            for b in cascade_buttons:
                t = await b.inner_text()
                if "一键运行" in t:
                    target_btn = b
                    break
            
            btn_text = await target_btn.inner_text()
            target_id = await target_btn.get_attribute("data-cascade")
            print(f"5. 准备点击按钮: text='{btn_text.strip()}', id='{target_id}'")

            # 触发真实点击
            await target_btn.click()
            print("6. 点击完成，等待 3 秒观察节点状态与运行变化...")
            await asyncio.sleep(3)

            after_shot = os.path.join(SCREENSHOT_DIR, "verify-cascade-after.png")
            await page.screenshot(path=after_shot, full_page=False)
            print(f"7. 点击后截图已保存: {after_shot}")

            # 检查节点运行状态
            node_states = await page.evaluate("""() => {
                if (typeof nodes === 'undefined' || !Array.isArray(nodes)) return 'nodes undefined';
                return nodes.filter(n => ['generator', 'llm', 'api'].includes(n.type)).map(n => ({
                    id: n.id,
                    type: n.type,
                    running: n.running,
                    runStatus: n.runStatus,
                    runError: n.runError,
                    cascadeIdx: n._cascadeIdx
                }));
            }""")
            print(f"8. 节点运行状态快照:\n{node_states}")

        print("\n--- 浏览器控制台日志（后 20 条）---")
        for log in console_logs[-20:]:
            print(log)

        if page_errors:
            print("\n--- 页面 JS 异常 ---")
            for err in page_errors:
                print(err)

        await browser.close()

if __name__ == "__main__":
    asyncio.run(main())
