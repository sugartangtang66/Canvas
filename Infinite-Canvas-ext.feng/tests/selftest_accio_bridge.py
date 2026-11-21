"""Accio Work 本地网关桥接服务自测脚本。
运行方式：
    Infinite-Canvas\\python\\python.exe Infinite-Canvas-ext.feng\\tests\\selftest_accio_bridge.py
"""
import asyncio
import importlib.util
import os
import sys

TEST_DIR = os.path.dirname(os.path.abspath(__file__))
FENG_DIR = os.path.dirname(TEST_DIR)
APP_DIR = os.path.abspath(os.path.join(FENG_DIR, "..", "Infinite-Canvas"))

sys.path.insert(0, FENG_DIR)
sys.path.insert(0, APP_DIR)

from feng_services import accio_bridge_service as bridge


def check(title, condition, detail=""):
    if condition:
        print(f"  [PASS] {title}")
    else:
        print(f"  [FAIL] {title} {detail}")
        sys.exit(1)


async def main_async():
    print("=== 开始 Accio Work 本地网关桥接服务自测试 ===")

    # 1. 验证动态凭据解析
    print("\n[1] 验证网关凭据与地址动态解析")
    creds = bridge.resolve_gateway_credentials()
    check("成功解析网关地址 URL", bool(creds.get("url")), str(creds))
    check("成功解析用户名 username", creds.get("username") == "phoenix", str(creds))
    check("成功读取 Basic Auth password (Token)", bool(creds.get("password")), f"source={creds.get('source')}")
    print(f"      当前解析来源: {creds.get('source')} (Account: {creds.get('account_id')})")

    # 2. 验证网关连通性探测
    print("\n[2] 验证网关连通性健康探测")
    status = await bridge.check_gateway_health()
    check("网关健康探测返回字典结构", isinstance(status, dict))
    print(f"      网关探测响应: connected={status.get('connected')}, status_code={status.get('status_code')}")

    # 3. 验证 Basic Auth 请求头组装
    print("\n[3] 验证 Basic Auth 认证头生成")
    header = bridge.get_auth_header(creds)
    check("Auth 请求头格式正确 (Basic 前缀)", header.startswith("Basic "))

    # 4. 验证 Router 端点可正常加载与实例化
    print("\n[4] 验证 FastAPI 路由模块")
    router_path = os.path.join(FENG_DIR, "features", "accio-bridge", "router.py")
    check("router.py 存在于 features/accio-bridge/", os.path.exists(router_path))
    spec = importlib.util.spec_from_file_location("feng_features_accio_bridge_router", router_path)
    bridge_module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bridge_module)
    router = getattr(bridge_module, "router")
    check("成功导出 APIRouter 实例", router is not None)
    routes = [r.path for r in router.routes]
    check("包含 status 端点", any("status" in r for r in routes), str(routes))
    check("包含 generate 端点", any("generate" in r for r in routes), str(routes))
    check("包含 outpaint 端点", any("outpaint" in r for r in routes), str(routes))
    check("包含 upload 端点", any("upload" in r for r in routes), str(routes))

    print("\n=== 全部测试通过！===")


def main():
    asyncio.run(main_async())


if __name__ == "__main__":
    main()
