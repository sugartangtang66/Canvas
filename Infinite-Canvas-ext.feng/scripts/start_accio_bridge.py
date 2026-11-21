"""Accio Work 独立 API 桥接微服务启动脚本。

启动后将在本机 8000 端口（http://0.0.0.0:8000）提供标准的 RESTful API 接口，
允许任何外部软件（网站、小程序、脚本、自建应用）免配第三方 Key 直接调用 Accio 多模态生图与扩图能力，
消耗当前电脑上已登录的 Accio Work 账号积分。

运行方式：
    Infinite-Canvas\\python\\python.exe Infinite-Canvas-ext.feng\\scripts\\start_accio_bridge.py
"""
import importlib.util
import os
import sys

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
FENG_DIR = os.path.dirname(SCRIPT_DIR)
APP_DIR = os.path.abspath(os.path.join(FENG_DIR, "..", "Infinite-Canvas"))

sys.path.insert(0, FENG_DIR)
sys.path.insert(0, APP_DIR)

import uvicorn
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from feng_services import accio_bridge_service as bridge

# 动态加载带短横线的插件路由 features/accio-bridge/router.py
router_path = os.path.join(FENG_DIR, "features", "accio-bridge", "router.py")
spec = importlib.util.spec_from_file_location("feng_features_accio_bridge_router", router_path)
bridge_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge_module)
bridge_router = getattr(bridge_module, "router")

app = FastAPI(
    title="Accio Work API Proxy Bridge",
    description="将 Accio Work 桌面端本地网关封装为标准通用 RESTful API，供外部软件免 Key 调用生图与扩图能力并消耗 Accio 账号积分。",
    version="1.0.0",
)

# 允许跨域（方便前端 Vue/React/小程序/Web 直接发起请求）
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# 挂载基础路由与别名路由
app.include_router(bridge_router)

# 根路径状态与交互式 API 说明
@app.get("/")
async def root():
    status = await bridge.check_gateway_health()
    return {
        "service": "Accio Work API Proxy Bridge",
        "status": "online",
        "gateway_status": status,
        "endpoints": {
            "health_check": "GET /api/ext/accio-bridge/status",
            "text_to_image": "POST /api/ext/accio-bridge/generate",
            "outpaint_and_edit": "POST /api/ext/accio-bridge/outpaint",
            "upload_image": "POST /api/ext/accio-bridge/upload",
            "swagger_docs": "/docs",
        },
        "tips": "外部软件可直接向上述接口发送 POST 请求，自动消耗当前电脑已登录 Accio Work 账号的积分。",
    }


def main():
    print("=" * 60)
    print("  🚀 Accio Work 独立 API 桥接微服务正在启动...")
    print("  📡 本地 API 地址:  http://127.0.0.1:8000")
    print("  🌐 局域网/公网监听: http://0.0.0.0:8000")
    print("  📖 交互式 API 文档: http://127.0.0.1:8000/docs")
    print("=" * 60)
    
    # 预检网关
    creds = bridge.resolve_gateway_credentials()
    if creds.get("password"):
        print(f"  [OK] 已成功读取 Accio 运行时凭据 (Account ID: {creds.get('account_id')})")
    else:
        print("  [WARN] 未检测到 Accio 登录凭据，请确保 Accio Work 桌面端已启动并处于登录状态！")
    print("=" * 60)

    uvicorn.run(app, host="0.0.0.0", port=8000, log_level="info")


if __name__ == "__main__":
    main()
