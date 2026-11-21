# Accio Work 外部 API 对接指南与跨语言调用规范

本服务将本机已登录的 **Accio Work 桌面端** 底层网关能力封装为标准的 **RESTful HTTP API**，供外部独立软件（Web 网站、小程序、脚本流水线、桌面应用、PS 插件等）直接调用。

---

## 🌟 核心特性与优势

1. **直接扣除 Accio Work 会员积分**：外部调用无需配置/购买第三方商业 API Key（如 OpenAI、阿里云 DashScope 等），直接复用您 Accio Work 账号的权益与点数；
2. **多模态大模型生图与扩图**：支持原生 **Text-to-Image（文生图）**、**Outpainting（AI 画面智能外延扩图）** 及 **Image Edit（图生图/局部重绘）**；
3. **零配置动态凭据同步**：服务端自动嗅探本机运行中的 Accio Desktop 登录凭据，账号切换或重登无需重启服务；
4. **支持局域网与公网远程调用**：配合内网穿透（cpolar / frp / Cloudflare）即可在手机或远程服务器上随时随地调用。

---

## 🚀 启动方式

### 方式 A：独立微服务运行（推荐，独立监听 `8000` 端口）
在项目根目录下双击运行：
```text
启动Accio外部API服务.bat
```
- 本地接口基址：`http://127.0.0.1:8000`
- 交互式 Swagger API 文档：`http://127.0.0.1:8000/docs`

### 方式 B：随 Infinite-Canvas 画布一同启动
若您已启动画布服务（`run.bat`），该插件已自动挂载：
- 接口基址：`http://127.0.0.1:3000`
- 路由前缀：`/api/ext/accio-bridge`

---

## 📡 核心 API 端点与参数说明

### 1. 文生图接口 (Text-to-Image)
- **请求方式**：`POST`
- **路径**：`/api/ext/accio-bridge/generate`
- **请求体 (JSON)**：
```json
{
  "prompt": "阳光明媚的海滨跑道，两旁有茂盛的棕榈树，写实摄影风格，8k高清",
  "aspect_ratio": "16:9",
  "resolution": "1K",
  "model_code": "auto"
}
```
- **参数说明**：
  - `prompt`（必填，String）：生图提示词（支持中英文）。
  - `aspect_ratio`（选填，String）：画面比例，支持 `1:1`, `16:9`, `9:16`, `3:4`, `4:3`, `2:3`, `3:2`。默认 `1:1`。
  - `resolution`（选填，String）：画质清晰度，支持 `1K`, `2K`。默认 `1K`。
  - `model_code`（选填，String）：模型等级，支持 `auto`（推荐）, `image_standard`, `image_pro`, `image_ultra`。

- **成功返回示例**：
```json
{
  "success": true,
  "url": "https://ae01.alicdn.com/kf/xxxxxx.png",
  "prompt": "阳光明媚的海滨跑道...",
  "aspect_ratio": "16:9",
  "cost_ms": 3200
}
```

---

### 2. AI 扩图 / 图生图接口 (Outpainting & Edit)
- **请求方式**：`POST`
- **路径**：`/api/ext/accio-bridge/outpaint` 或 `/api/ext/accio-bridge/edit`
- **请求体 (JSON)**：
```json
{
  "prompt": "无缝延伸两侧公园跑道与背景树木，保持光影自然一致",
  "reference_images": [
    "https://example.com/your-image.png"
  ],
  "aspect_ratio": "16:9",
  "resolution": "1K",
  "must_keep": ["保持原图中间人物表情与动作不变"],
  "must_change": ["向上延伸天空，向左右延伸环境景深"]
}
```
- **参数说明**：
  - `reference_images`（必填，Array of String）：原图输入，支持公网图片 URL、本地图片绝对路径或 Base64 Data URI。
  - `prompt`（选填，String）：画面扩展引导词。
  - `aspect_ratio`（选填，String）：目标画面比例。
  - `must_keep` / `must_change`（选填，Array of String）：画面锁定与变更的语义控制。

- **成功返回示例**：
```json
{
  "success": true,
  "url": "https://ae01.alicdn.com/kf/outpaint_result_xxxx.png",
  "cost_ms": 4150
}
```

---

## 💻 跨语言代码调用示例

### 🐍 Python 调用示例
```python
import requests

# 1. 扩图 / 图生图请求
url = "http://127.0.0.1:8000/api/ext/accio-bridge/outpaint"
payload = {
    "prompt": "自然向外延展海滨公园风景，光影一致",
    "reference_images": [
        "https://sc02.alicdn.com/kf/Hb5f640fe598a436381efdad5d767f34bj.jpg"
    ],
    "aspect_ratio": "16:9",
    "resolution": "1K"
}

response = requests.post(url, json=payload, timeout=120)
res_data = response.json()

if res_data.get("success"):
    print("✅ 扩图生成成功！图片 CDN:", res_data["url"])
else:
    print("❌ 生成失败:", res_data.get("error"))
```

---

### 🌐 JavaScript / Node.js (Axios) 调用示例
```javascript
const axios = require('axios');

async function callAccioOutpaint() {
  try {
    const res = await axios.post('http://127.0.0.1:8000/api/ext/accio-bridge/outpaint', {
      prompt: '向两侧自然扩图，延伸街道背景',
      reference_images: ['https://example.com/input.jpg'],
      aspect_ratio: '16:9',
      resolution: '1K'
    }, { timeout: 120000 });

    if (res.data.success) {
      console.log('生成图片 URL:', res.data.url);
    } else {
      console.error('生成失败:', res.data.error);
    }
  } catch (err) {
    console.error('网络请求异常:', err.message);
  }
}

callAccioOutpaint();
```

---

### 💻 cURL 命令行调用
```bash
curl -X POST "http://127.0.0.1:8000/api/ext/accio-bridge/generate" \
     -H "Content-Type: application/json" \
     -d '{
       "prompt": "赛博朋克风格未来城市，霓虹雨夜，电影级光影",
       "aspect_ratio": "16:9"
     }'
```

---

## 🌐 远程与公网调用配置（内网穿透）

如果您的外部软件部署在云服务器或手机端，无法直接访问 `127.0.0.1`：

1. **使用 cpolar / frp 进行端口映射**：
   ```bash
   cpolar http 8000
   ```
2. **获取公网安全域名**：
   例如生成 `https://your-custom-name.cpolar.cn`；
3. **外部软件将请求地址改为公网域名即可**：
   `POST https://your-custom-name.cpolar.cn/api/ext/accio-bridge/outpaint`。
