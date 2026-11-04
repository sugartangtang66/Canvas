# 章 4｜默认（合并）入口改用可用 RunningHub LLM — 交付报告

## 1. 目标

官方直连已验证：`https://llm.runninghub.cn/v1/chat/completions` + 模型
`qwen/qwen3.8-flash-next`（用户 Key，HTTP 200，apiType=SHARED，有余额）。
本节点把**默认合并入口**（`combined_bootstrap:app`，前端 `/api/canvas-llm` 的缺省 provider）
从不可用的 `llm.runninghub.ai` 切到 `.cn`，并锁定已验证模型。

## 2. 交付文件

| 文件 | 类型 | 说明 |
|---|---|---|
| `Infinite-Canvas-ext.feng/feng_services/runninghub_llm_compat.py` | 新增 | 运行期兼容层（常量改写 + provider 查询包装 + 幂等） |
| `Infinite-Canvas-ext.feng/ext_bootstrap.py` | 修改 | 新增 9 行：`from feng_services import runninghub_llm_compat` → `apply(upstream)` |
| `Infinite-Canvas-ext.feng/tests/selftest_runninghub_llm_compat.py` | 新增 | 离线断言 + 可选一次在线探测（`--no-live` 可关闭联网） |
| 本报告 | 新增 | — |

**零改动**：官方 `Infinite-Canvas/main.py`、`static/canvas.js`、`static/canvas.html`、
同事 `Infinite-Canvas-ext/**`、`api.env`、`api_providers.json` 全部未动（仅运行期包装）。

## 3. 实现要点（对应 5 条要求）

1. `upstream.RUNNINGHUB_LLM_BASE_URL = "https://llm.runninghub.cn/v1"`
   （`main.resolve_chat_provider` 在协议为 runninghub 时使用的常量）。
2. `upstream.RUNNINGHUB_LLM_MODELS_URLS = ["https://llm.runninghub.cn/v1/models"]`
   （`fetch_runninghub_llm_models` 逐条遍历该列表拉模型）。
3. 包装 `upstream.get_api_provider` / `upstream.get_api_provider_exact`：
   解析结果为 runninghub（id 或 protocol）时返回 `dict(provider)` **副本**，
   `chat_models` 首项置为 `qwen/qwen3.8-flash-next`（已存在则不重复），
   其余字段（`base_url`/`protocol`/`rh_apps`/`rh_workflows`/…）原样保留。
   因此 `preferred_chat_model()` 取到首项，`/api/canvas-llm` 无需 `model` 参数即用该模型。
4. 幂等：`upstream._feng_runninghub_llm_compat_installed` 标记；二次 `apply()` 返回 `False`，
   不叠加包装层（也提供 `uninstall()` 供调试还原）。
5. 不打印 Key：模块不读取/拼接/输出任何密钥；提示行只含 base 与模型名。
   测试中 Key 仅做「尾部一致」布尔比对，回显的是 `True/False`。

**加载顺序**：`combined_bootstrap.py` 先加载同事插件、后加载 feng，
故本包装位于同事 `get_api_provider` 包装的最外层；两个补丁叠加、无递归（只调用捕获的原函数）。

## 4. 验证结果

### 4.1 py_compile（官方内置解释器 `Infinite-Canvas/python/python.exe`）

```
runninghub_llm_compat.py / ext_bootstrap.py / selftest_runninghub_llm_compat.py
=> 退出码 0（PY_COMPILE_OK）
```

### 4.2 离线断言（`tests/selftest_runninghub_llm_compat.py --no-live`）

```
===== 结果：PASS=20 FAIL=0 =====   （退出码 0）
```

关键断言：

- `RUNNINGHUB_LLM_BASE_URL` / `RUNNINGHUB_LLM_MODELS_URLS` 均指向 `llm.runninghub.cn`；
- `resolve_chat_provider('runninghub', '', '')` → base 主机 `llm.runninghub.cn`、`/v1`，
  模型 `qwen/qwen3.8-flash-next`；
- headers：`Authorization` 存在且为 Bearer 形式、**尾部与环境值一致**（`True`，Key 不回显），
  未走 `x-goog-api-key`（证明生效协议是 runninghub 而非 gemini）；
- `get_api_provider(_exact)('runninghub')` 返回副本：字段集合与原配置一致、
  `chat_models[0]` 为已验证模型、原（磁盘）配置未被改写；
- 缺省入口 `get_api_provider('')` / `resolve_chat_provider('', '', '')` 同样落到
  runninghub + `.cn` + 已验证模型；
- 二次 `apply()` 返回 `False`、函数对象不变（幂等）。

### 4.3 在线探测（一次，最小 prompt）

临时端口起 `combined_bootstrap.app`（uvicorn），`POST /api/canvas-llm`，body 仅 `{"message":"你好"}`：

```
[feng-llm] RunningHub LLM 兼容层已安装：base=https://llm.runninghub.cn/v1 model=qwen/qwen3.8-flash-next
[INFO] /api/canvas-llm HTTP 200 model=qwen/qwen3.8-flash-next text_len=15
[PASS] 在线探测 HTTP 200
```

脱敏说明：仅记录 HTTP 状态码、上游回显模型名与回复长度；未输出请求头、Key 或完整响应体。
**未调用生图接口**（全程 0 次生图请求）。

## 5. 边界与已知残留

- 生图链路不在本章范围（沿用既有 RunningHub 生图配置），`.cn` LLM 域名只影响 Chat/画布文案。
- RunningHub 的**模型下拉/徽标**列表仍来自 `RUNNINGHUB_FALLBACK_CHAT_MODELS` +
  远端 `/v1/models` 探测；若列表探测失败回退内置列表，UI 可能仍显示旧候选。
  运行时实际调用模型已由本补丁锁定为 `qwen/qwen3.8-flash-next`（本次已验证）。
  如需 UI 候选也一致，属下一章（配置/注册表侧）范围。
- 本次未执行 `git commit`；`api.env`、`api_providers.json` 的既有改动（今日 11:35 前）
  与本节点无关，未触碰。

## 6. 复现命令

```powershell
# 语法检查
Infinite-Canvas\python\python.exe -m py_compile Infinite-Canvas-ext.feng\feng_services\runninghub_llm_compat.py

# 离线断言（不联网）
Infinite-Canvas\python\python.exe Infinite-Canvas-ext.feng\tests\selftest_runninghub_llm_compat.py --no-live

# 含一次在线探测
Infinite-Canvas\python\python.exe Infinite-Canvas-ext.feng\tests\selftest_runninghub_llm_compat.py
```
