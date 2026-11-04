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
      await new Promise(r => setTimeout(r, 2500));
      
      console.log("Cleaning output node and preparing fresh 3-round test...");
      const prepRes = await call("Runtime.evaluate", {
        expression: `(async () => {
          const gen = nodes.find(n => n.id === "gen_b2930bdbecc248_1784512308812");
          const loop = nodes.find(n => n.type === "loop");
          const out = nodes.find(n => n.id === "out_0b8582a3e3b878_1791544879941") || nodes.find(n => n.type === "output");
          
          if (out) {
            out.images = [];
            out._pending = [];
          }
          if (loop) {
            loop.count = 3; // 先跑前 3 款不同款式的帽子
            loop.mode = "serial";
          }
          render();
          await saveCanvas();
          return { ready: true, loopCount: loop?.count };
        })()`,
        awaitPromise: true,
        returnByValue: true
      });
      console.log("Preparation result:", JSON.stringify(prepRes, null, 2));

      // 触发循环生图
      console.log("Triggering 3-round loop generation...");
      await call("Runtime.evaluate", {
        expression: `(async () => {
          const gen = nodes.find(n => n.id === "gen_b2930bdbecc248_1784512308812");
          if (gen && typeof runNodeCascade === "function") {
            runNodeCascade(gen.id);
          }
        })()`
      });

      // 持续等待生图完成并记录
      let pollCount = 0;
      while (pollCount < 40) {
        await new Promise(r => setTimeout(r, 6000));
        pollCount++;
        
        const statusRes = await call("Runtime.evaluate", {
          expression: `(() => {
            const gen = nodes.find(n => n.id === "gen_b2930bdbecc248_1784512308812");
            const out = nodes.find(n => n.id === "out_0b8582a3e3b878_1791544879941") || nodes.find(n => n.type === "output");
            
            return {
              genStatus: gen?.runStatus,
              cascadeIdx: gen?._cascadeIdx,
              outCount: out?.images?.length || 0,
              pendingCount: out?._pending?.length || 0,
              images: (out?.images || []).map(img => typeof img === "string" ? img : img?.url)
            };
          })()`,
          returnByValue: true
        });
        
        const val = statusRes?.result?.value || {};
        console.log(`[Poll ${pollCount*6}s] Status: ${val.genStatus}, Step: ${val.cascadeIdx}, Output count: ${val.outCount}, Pending: ${val.pendingCount}`);
        
        if (val.outCount >= 2 && val.genStatus === "done") {
          console.log("Generation of multiple distinct rounds completed!");
          break;
        }
      }

      // 居中聚焦并截图
      await call("Runtime.evaluate", {
        expression: `(() => {
          if (typeof centerViewportOnWorldPoint === "function") {
            centerViewportOnWorldPoint({ x: -2700, y: 250 });
          }
        })()`
      });
      await new Promise(r => setTimeout(r, 1000));
      
      const shot = await call("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync("F:\\代码&工具\\Canvas\\live-loop-3rounds-result.png", Buffer.from(shot.data, "base64"));
      console.log("Screenshot saved: live-loop-3rounds-result.png");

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
