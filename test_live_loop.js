const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const chrome = spawn("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", [
  "--headless=new",
  "--remote-debugging-port=9223",
  "--disable-gpu",
  "--window-size=1920,1080",
  "about:blank"
]);

setTimeout(async () => {
  try {
    const res = await fetch("http://127.0.0.1:9223/json");
    const tabs = await res.json();
    const pageTab = tabs.find(t => t.type === "page") || tabs[0];
    const ws = new WebSocket(pageTab.webSocketDebuggerUrl);
    
    let id = 1;
    function call(method, params = {}) {
      return new Promise((resolve) => {
        const curId = id++;
        const handler = (e) => {
          const data = JSON.parse(e.data);
          if (data.id === curId) {
            ws.removeEventListener("message", handler);
            resolve(data.result);
          }
        };
        ws.addEventListener("message", handler);
        ws.send(JSON.stringify({ id: curId, method, params }));
      });
    }

    ws.onopen = async () => {
      await call("Page.enable");
      await call("Runtime.enable");
      await call("Page.navigate", { url: "http://127.0.0.1:3000/legacy-static/canvas.html?id=997e60f2f613487095f29836ff6233dc" });
      await new Promise(r => setTimeout(r, 3000));
      
      console.log("Triggering loop cascade in browser...");
      const startRes = await call("Runtime.evaluate", {
        expression: `(async () => {
          const loopNode = nodes.find(n => n.type === "loop");
          const genNode = nodes.find(n => n.id === "gen_b2930bdbecc248_1784512308812");
          const outNode = nodes.find(n => n.id === "out_8b33427f844638_1784513762543") || nodes.find(n => n.type === "output");
          
          const initialImgCount = outNode?.images?.length || 0;
          
          // 启动级联运行
          if (typeof runNodeCascade === "function" && genNode) {
            runNodeCascade(genNode.id);
            return { triggered: true, initialImgCount };
          }
          return { triggered: false };
        })()`,
        awaitPromise: true,
        returnByValue: true
      });
      console.log("Start trigger result:", JSON.stringify(startRes, null, 2));

      let pollCount = 0;
      let initialCount = startRes?.result?.value?.initialImgCount || 0;
      
      while (pollCount < 40) {
        await new Promise(r => setTimeout(r, 5000));
        pollCount++;
        
        const statusRes = await call("Runtime.evaluate", {
          expression: `(() => {
            const genNode = nodes.find(n => n.id === "gen_b2930bdbecc248_1784512308812");
            const loopNode = nodes.find(n => n.type === "loop");
            const outNode = nodes.find(n => n.id === "out_8b33427f844638_1784513762543") || nodes.find(n => n.type === "output");
            
            return {
              genStatus: genNode?.runStatus,
              genCascadeIdx: genNode?._cascadeIdx,
              genRunning: genNode?.running,
              outImgCount: outNode?.images?.length || 0,
              outPendingCount: outNode?._pending?.length || 0,
              outImages: (outNode?.images || []).map(img => typeof img === "string" ? img : img?.url),
              lastLog: (typeof _logs !== "undefined" && _logs.length) ? _logs[_logs.length - 1] : null
            };
          })()`,
          returnByValue: true
        });
        
        const val = statusRes?.result?.value || {};
        console.log(`[Poll ${pollCount*5}s] Gen status: ${val.genStatus}, Cascade idx: ${val.genCascadeIdx}, Out imgs: ${val.outImgCount}, Pending: ${val.outPendingCount}`);
        
        // 当图片数量增加或者 pending 结束且不是刚开始
        if (val.outImgCount > initialCount) {
          console.log(`Image generation progressed! New count: ${val.outImgCount}`);
        }
      }
      
      // 调整视口居中拍摄全景高清图
      await call("Runtime.evaluate", {
        expression: `(() => {
          const genNode = nodes.find(n => n.id === "gen_b2930bdbecc248_1784512308812");
          const outNode = nodes.find(n => n.id === "out_8b33427f844638_1784513762543") || nodes.find(n => n.type === "output");
          if (typeof centerViewportOnWorldPoint === "function" && genNode && outNode) {
            centerViewportOnWorldPoint({ x: (genNode.x + outNode.x) / 2 + 100, y: (genNode.y + outNode.y) / 2 });
          }
        })()`
      });
      await new Promise(r => setTimeout(r, 1000));
      
      const shot = await call("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync("F:\\代码&工具\\Canvas\\live-loop-run-result.png", Buffer.from(shot.data, "base64"));
      console.log("Screenshot saved: live-loop-run-result.png");

      ws.close();
      chrome.kill();
      process.exit(0);
    };
  } catch (err) {
    console.error(err);
    chrome.kill();
    process.exit(1);
  }
}, 1500);
