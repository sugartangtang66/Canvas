"""让默认（合并）入口使用已验证可用的 RunningHub LLM。

背景（章 4）：
同一把用户 Key 直连 ``https://llm.runninghub.cn/v1/chat/completions``、
模型 ``qwen/qwen3.8-flash-next`` 返回 HTTP 200（账户 apiType=SHARED，有余额）；
而官方默认仍指向 ``https://llm.runninghub.ai/v1``（账户/配额侧不可用）。

本模块只做 **运行期** 补丁；官方 ``Infinite-Canvas/main.py``、官方前端
``static/canvas.js`` / ``canvas.html``、同事的 ``Infinite-Canvas-ext/`` 均零改动，
也不改写任何 ``api.env`` / ``api_providers.json``：

1. ``upstream.RUNNINGHUB_LLM_BASE_URL`` → ``https://llm.runninghub.cn/v1``
   （``resolve_chat_provider`` 在协议为 runninghub 时用的就是这个常量）
2. ``upstream.RUNNINGHUB_LLM_MODELS_URLS`` → ``["https://llm.runninghub.cn/v1/models"]``
3. 包装 ``upstream.get_api_provider`` / ``upstream.get_api_provider_exact``：
   解析结果为 runninghub 时返回**副本**，把 ``chat_models`` 首项设为已验证模型
   ``qwen/qwen3.8-flash-next``，其余字段原样保留（含 base_url / protocol /
   rh_apps / rh_workflows 等），原对象与磁盘配置不受影响。
4. 幂等：重复 ``apply()`` 直接返回 False，不会叠加多层包装。
5. 全程不打印 API Key（本模块不读取、不拼接、不输出 Key）。

安装方式（``feng/ext_bootstrap.py`` 内）::

    from feng_services import runninghub_llm_compat
    runninghub_llm_compat.apply(upstream)

加载顺序：合并入口 ``combined_bootstrap.py`` 先加载同事插件、后加载 feng，
因此本包装位于同事 ``get_api_provider`` 包装的最外层，两处补丁叠加生效。
"""
from __future__ import annotations

import functools

RUNNINGHUB_LLM_CN_BASE_URL = "https://llm.runninghub.cn/v1"
RUNNINGHUB_LLM_CN_MODELS_URLS = ["https://llm.runninghub.cn/v1/models"]
RUNNINGHUB_LLM_CN_CHAT_MODEL = "qwen/qwen3.8-flash-next"

# 幂等标记（与同事插件 runninghub_video_guard 的做法一致）
_PATCH_MARKER = "_feng_runninghub_llm_compat_installed"

# 首次 apply 时记录的原值/原函数，供 uninstall() 还原（不参与运行逻辑）
_ORIGINALS = {}


def _load_upstream():
    """返回官方 main 模块（此时它一定已被 ext_bootstrap 导入过）。"""
    import main as upstream  # noqa: WPS433 (故意延迟导入，避免模块导入期副作用)

    return upstream


def _is_runninghub_provider(provider) -> bool:
    """是否为 RunningHub 平台（按 id 或协议判定，两者都会走同一个 LLM Base）。"""
    if not isinstance(provider, dict):
        return False
    provider_id = str(provider.get("id") or "").strip().lower()
    protocol = str(provider.get("protocol") or "").strip().lower()
    return provider_id == "runninghub" or protocol == "runninghub"


def _with_verified_chat_model(provider: dict) -> dict:
    """返回副本：chat_models 首项换成已验证模型，其它字段一律原样保留。"""
    patched = dict(provider)
    existing = [
        str(item).strip()
        for item in (provider.get("chat_models") or [])
        if str(item or "").strip()
    ]
    patched["chat_models"] = [
        RUNNINGHUB_LLM_CN_CHAT_MODEL,
        *[item for item in existing if item != RUNNINGHUB_LLM_CN_CHAT_MODEL],
    ]
    return patched


def _wrap_provider_lookup(original, name):
    """包装 provider 查询：原样返回，只有 runninghub 才替换成副本。"""

    @functools.wraps(original)
    def wrapped(*args, **kwargs):
        provider = original(*args, **kwargs)
        if _is_runninghub_provider(provider):
            return _with_verified_chat_model(provider)
        return provider

    wrapped.__name__ = name
    return wrapped


def installed(upstream=None) -> bool:
    upstream = upstream if upstream is not None else _load_upstream()
    return bool(getattr(upstream, _PATCH_MARKER, False))


def apply(upstream=None) -> bool:
    """安装补丁；返回 True 表示本次真正生效，False 表示此前已安装过。"""
    upstream = upstream if upstream is not None else _load_upstream()
    if getattr(upstream, _PATCH_MARKER, False):
        return False

    _ORIGINALS["RUNNINGHUB_LLM_BASE_URL"] = getattr(upstream, "RUNNINGHUB_LLM_BASE_URL", None)
    _ORIGINALS["RUNNINGHUB_LLM_MODELS_URLS"] = getattr(upstream, "RUNNINGHUB_LLM_MODELS_URLS", None)

    upstream.RUNNINGHUB_LLM_BASE_URL = RUNNINGHUB_LLM_CN_BASE_URL
    upstream.RUNNINGHUB_LLM_MODELS_URLS = list(RUNNINGHUB_LLM_CN_MODELS_URLS)

    for name in ("get_api_provider", "get_api_provider_exact"):
        original = getattr(upstream, name, None)
        if not callable(original):
            # 官方实现缺失时静默降级，绝不因为补丁导致启动失败。
            continue
        _ORIGINALS[name] = original
        setattr(upstream, name, _wrap_provider_lookup(original, name))

    setattr(upstream, _PATCH_MARKER, True)
    # 仅一行提示，且不含任何 Key / 密钥片段。
    print(
        "[feng-llm] RunningHub LLM 兼容层已安装："
        f"base={RUNNINGHUB_LLM_CN_BASE_URL} model={RUNNINGHUB_LLM_CN_CHAT_MODEL}",
        flush=True,
    )
    return True


def uninstall(upstream=None) -> bool:
    """还原为官方默认（仅用于调试，正常流程不需要）。"""
    upstream = upstream if upstream is not None else _load_upstream()
    if not getattr(upstream, _PATCH_MARKER, False):
        return False
    for key in ("RUNNINGHUB_LLM_BASE_URL", "RUNNINGHUB_LLM_MODELS_URLS", "get_api_provider", "get_api_provider_exact"):
        if key in _ORIGINALS:
            setattr(upstream, key, _ORIGINALS[key])
    setattr(upstream, _PATCH_MARKER, False)
    return True
