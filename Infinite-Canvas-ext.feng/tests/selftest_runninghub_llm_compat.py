"""章 4 自测：默认（合并）入口的 RunningHub LLM 兼容层。

用法（官方内置解释器）：
    Infinite-Canvas\\python\\python.exe Infinite-Canvas-ext.feng\\tests\\selftest_runninghub_llm_compat.py

覆盖：
  1) 常量：upstream.RUNNINGHUB_LLM_BASE_URL / RUNNINGHUB_LLM_MODELS_URLS 指向 llm.runninghub.cn
  2) resolve_chat_provider('runninghub', ...) → base 以 .cn 结尾、模型为 qwen/qwen3.8-flash-next
  3) headers 只断言 Authorization 存在 + 尾部与环境值一致，**不回显 Key**
  4) get_api_provider / get_api_provider_exact 返回 runninghub 副本（字段集合一致、原配置未被改写）
  5) 默认入口（provider 缺省）同样落到 runninghub 与已验证模型
  6) 幂等：再次 apply() 返回 False，包装不叠加
  7) 在线探测（一次）：临时端口起 uvicorn → POST /api/canvas-llm（最小 prompt），记录脱敏状态

不调用生图接口，不修改 api.env / api_providers.json，不打印任何 API Key。
"""
from __future__ import annotations

import os
import socket
import sys
import threading
import time
import urllib.parse

# 在线探测默认执行一次；加 --no-live 可只跑离线断言（不再发起任何请求）。
LIVE = "--no-live" not in sys.argv

TEST_DIR = os.path.dirname(os.path.abspath(__file__))
EXT_DIR = os.path.abspath(os.path.join(TEST_DIR, ".."))
CANVAS_ROOT = os.path.abspath(os.path.join(EXT_DIR, ".."))

if CANVAS_ROOT not in sys.path:
    sys.path.insert(0, CANVAS_ROOT)

# 默认合并入口（同事插件 + feng 插件，单进程单端口）
import combined_bootstrap  # noqa: E402
import main as upstream  # noqa: E402
from feng_services import runninghub_llm_compat  # noqa: E402

EXPECTED_BASE = "https://llm.runninghub.cn/v1"
EXPECTED_MODELS_URLS = ["https://llm.runninghub.cn/v1/models"]
EXPECTED_MODEL = "qwen/qwen3.8-flash-next"

PASS = 0
FAIL = 0


def check(label, condition, extra=""):
    global PASS, FAIL
    if condition:
        PASS += 1
        print(f"  [PASS] {label}")
    else:
        FAIL += 1
        print(f"  [FAIL] {label} {extra}")


def section(title):
    print(f"\n== {title} ==")


def free_port():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


# ---------------------------------------------------------------- 1) 常量
section("1) RunningHub LLM 常量")
check(
    "RUNNINGHUB_LLM_BASE_URL 指向 .cn",
    str(upstream.RUNNINGHUB_LLM_BASE_URL).rstrip("/") == EXPECTED_BASE,
    f"实际={upstream.RUNNINGHUB_LLM_BASE_URL}",
)
check(
    "RUNNINGHUB_LLM_MODELS_URLS 指向 .cn",
    list(upstream.RUNNINGHUB_LLM_MODELS_URLS) == EXPECTED_MODELS_URLS,
    f"实际={upstream.RUNNINGHUB_LLM_MODELS_URLS}",
)

# ------------------------------------------------- 2) resolve_chat_provider
section("2) resolve_chat_provider('runninghub', ...)")
base, headers, model = upstream.resolve_chat_provider("runninghub", "", "")
check("base 主机为 llm.runninghub.cn", urllib.parse.urlsplit(base).hostname == "llm.runninghub.cn", f"实际={base}")
check("base == llm.runninghub.cn/v1", base.rstrip("/") == EXPECTED_BASE, f"实际={base}")
check("模型为 qwen/qwen3.8-flash-next", model == EXPECTED_MODEL, f"实际={model}")

# ----------------------------------------------------------------- 3) headers
section("3) headers（只检查 Authorization，不回显 Key）")
env_key = upstream.provider_env_key_value("runninghub")
auth = str(headers.get("Authorization") or "")
check("Authorization 存在且为 Bearer 形式", bool(auth) and auth.lower().startswith("bearer "))
check(
    "Authorization 尾部与环境值一致",
    bool(env_key) and auth.endswith(env_key),
    "(尾部比对结果见下行；Key 本身不打印)",
)
print(f"  [INFO] Authorization 存在={bool(auth)} 尾部一致={bool(env_key) and auth.endswith(env_key)}")
check("未走 x-goog-api-key（证明生效协议是 runninghub 而非 gemini）", "x-goog-api-key" not in headers)

# ------------------------------------------------- 4) provider 副本与幂等
section("4) get_api_provider 返回副本，保留其它字段")
patched = upstream.get_api_provider("runninghub")
patched_exact = upstream.get_api_provider_exact("runninghub")
raw_list = upstream.load_api_providers()
raw = next((item for item in raw_list if str(item.get("id") or "").lower() == "runninghub"), None)
check("配置里存在 runninghub", isinstance(raw, dict))
if isinstance(raw, dict):
    check("chat_models 首项 = 已验证模型", patched.get("chat_models", [None])[0] == EXPECTED_MODEL)
    check("get_api_provider_exact 同样生效", patched_exact.get("chat_models", [None])[0] == EXPECTED_MODEL)
    check(
        "副本字段集合与原配置一致（其它字段保留）",
        set(patched.keys()) == set(raw.keys()),
        f"多={set(patched) - set(raw)} 少={set(raw) - set(patched)}",
    )
    check(
        "base_url / protocol 等原字段未被改写",
        patched.get("base_url") == raw.get("base_url")
        and patched.get("protocol") == raw.get("protocol")
        and patched.get("name") == raw.get("name"),
    )
    check(
        "原（磁盘）配置未被改写",
        list(raw.get("chat_models") or [])[:1] != [EXPECTED_MODEL]
        and patched.get("chat_models") != raw.get("chat_models"),
    )

section("5) 默认入口解析")
default_provider = upstream.get_api_provider("")
check("默认 provider（缺省/comfly）落到 runninghub", str(default_provider.get("id") or "") == "runninghub",
      f"实际={default_provider.get('id')}")
check("默认 provider 的首个 chat_model 为已验证模型",
      (default_provider.get("chat_models") or [None])[0] == EXPECTED_MODEL)
default_base, _default_headers, default_model = upstream.resolve_chat_provider("", "", "")
check(
    "默认解析 base 主机为 llm.runninghub.cn",
    urllib.parse.urlsplit(default_base).hostname == "llm.runninghub.cn",
    f"实际={default_base}",
)
check("默认解析模型为已验证模型", default_model == EXPECTED_MODEL, f"实际={default_model}")

section("6) 幂等（重复 monkeypatch 防护）")
wrapped_before = upstream.get_api_provider
applied_again = runninghub_llm_compat.apply(upstream)
check("第二次 apply() 返回 False", applied_again is False)
check("包装未被叠加（函数对象不变）", upstream.get_api_provider is wrapped_before)

# ------------------------------------------------------------ 7) 在线探测
section("7) 在线探测（临时端口 + 一次 /api/canvas-llm，最小 prompt）")
server = None
thread = None
if not LIVE:
    print("  [SKIP] --no-live：本轮不发起任何网络请求")
else:
    try:
        import httpx
        import uvicorn

        port = free_port()
        server = uvicorn.Server(
            uvicorn.Config(combined_bootstrap.app, host="127.0.0.1", port=port, log_level="warning")
        )
        thread = threading.Thread(target=server.run, daemon=True)
        thread.start()
        deadline = time.time() + 40
        while not getattr(server, "started", False) and time.time() < deadline:
            time.sleep(0.2)
        check("临时端口服务已启动", bool(getattr(server, "started", False)), f"port={port}")

        status = None
        try:
            resp = httpx.post(
                f"http://127.0.0.1:{port}/api/canvas-llm",
                json={"message": "你好"},  # 最小 prompt，只调用一次
                timeout=120,
            )
            status = resp.status_code
            if status == 200:
                data = resp.json()
                text = str(data.get("text") or "")
                print(f"  [INFO] /api/canvas-llm HTTP 200 model={data.get('model')} text_len={len(text)}")
            else:
                print(f"  [INFO] /api/canvas-llm HTTP {status} body={resp.text[:200]}")
        except Exception as exc:  # noqa: BLE001
            print(f"  [INFO] /api/canvas-llm 请求异常：{type(exc).__name__}: {str(exc)[:200]}")
        check("在线探测 HTTP 200", status == 200, f"实际 status={status}")
    finally:
        try:
            if server is not None:
                server.should_exit = True
            if thread is not None:
                thread.join(timeout=15)
        except Exception:  # noqa: BLE001
            pass

print(f"\n===== 结果：PASS={PASS} FAIL={FAIL} =====")
sys.exit(1 if FAIL else 0)
