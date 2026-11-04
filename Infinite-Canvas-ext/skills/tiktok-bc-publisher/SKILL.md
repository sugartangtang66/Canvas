---
name: tiktok-bc-publisher
description: 在 Infinite Canvas TK 二开环境中调试 TikTok Business Suite/BC 视频上传、排期及状态查询，复用用户已登录的调试浏览器，采集脱敏接口结构；适用于 TK BC 发布流程和 API 适配验证。
---

仅在 `Infinite-Canvas-ext` 内编写 TK 代码。原画布与 `Infinite-Canvas-ext` 保持只读。项目根目录为本 Skill 的 `../..`。

先读取 [接口验证记录](references/bc-api.md) 和 [BC API 发布 SOP](../../docs/BC-API-PUBLISH-SOP.md)，区分实测结果与待验证事项。默认 CDP 地址为 `http://127.0.0.1:9334`，允许 `TK_CDP_HTTP` 覆盖；仅连接已有登录会话，不重建登录会话。

获取账号列表或开发账号选择功能时，读取 [账号列表接口记录](references/bc-accounts.md)。其中记录查询上下文、返回字段、4 个账号快照和验证范围；只查账号时支持现有 `/upload` 页面，不要求排期页存在。账号 ID 使用字符串，运行时刷新列表，不把快照当固定账号配置。

TK 发布节点支持视频输入和可选封面图片输入。BC 页面 bundle 表明自定义封面使用 `/bs/post/upload/content/` 的 multipart 图片上传，返回 `cover_uri` 后映射到发布请求 `cover_info.uri`。2026-10-16 有一次节点端到端含封面排期成功并经日历核验的记录；独立后端脚本的 2026-10-15 排期测试不含封面，不能当作封面协议的重复验证。尚未验证到期后的实际公开发布，也没有多轮/多账号封面稳定性证据。缺少 `cover_uri` 时后端必须在发布前报错，不能静默忽略封面。BC 当前页面仅接受 JPG/PNG、最大 5 MiB。

节点接入约定：

- TK 业务代码、路由、样式、数据和调试记录都留在 `Infinite-Canvas-ext`。通过 bootstrap 扩展现有 Canvas；上游画布和 `Infinite-Canvas-ext` 保持只读。
- 发布链路分为节点 UI、FastAPI 路由、`PublishService` 和 BC worker。路由做输入/本机来源校验，服务层负责任务状态、幂等和账号串行，worker 负责 CDP 会话和 BC 网络步骤；不要把发布编排塞进画布全局渲染钩子。
- 通过连接线和本地文件输入收集视频/封面，界面同时显示预览与配置。控件状态来自明确字段；运行中任务锁定，终态失败/未知允许修正或回查，避免旧 jobId 让整个节点永久不可操作。
- 错误文案长度会改变布局。状态提示需允许收缩换行，按钮使用独立网格列；UI 修改后在真实浏览器检查窄节点、长错误态和 `getBoundingClientRect()` 的交叠，不只阅读 CSS。
- 任务提交有不确定结果时按 request id 和服务端尝试标记回查，不盲目重发。业务 HTTP 200、VOD 上传成功、草稿创建、排期入库、到期实际发布是不同验证层级，报告时逐层说明证据。

本地服务与安全边界：

- `run-custom.bat` 默认绑定 `127.0.0.1`。如果用户明确需要局域网访问，必须单独设计认证和来源防护，不要直接把无认证发布 API 绑定到 `0.0.0.0`。
- 修改能启动浏览器、上传文件、创建排期或回查任务的写接口时，校验 loopback client 和同源 `Origin`/`Referer`。对于无 Origin 的本机脚本，只允许 loopback peer。
- 发布接口只接收 TK 上传 URL 和经过主应用资源解析器确认的 `/assets/`、`/output/`、`/api/storage-files/` 路径。拒绝用户任意绝对路径，防止服务读取本机敏感文件。
- 上传大小在流式读取时限制；上传目录需同时有过期/容量清理，并保留任务记录引用的素材。清理扫描应限频，不能每个上传请求都遍历大量任务与文件。
- 任何日志、Skill、测试快照只记录脱敏字段结构。Cookie、Authorization、CSRF 值、STS、SessionKey、上传签名 URL 和完整 BC 请求/响应不能落盘。

性能和异步状态：

- BC 登录自动检查先调用轻量 `/api/tk/bc/session/status`；只有目标 BC 页面已打开时才触发昂贵账号刷新。
- 前端账号读取使用缓存并共享 in-flight Promise；手动刷新、登录检查和自动轮询必须复用同一请求，使用 generation/request id 丢弃过期响应，防止旧结果覆盖新登录状态。
- 后端账号刷新使用 single-flight，CDP/网络等待不能持有缓存锁。刷新等待要有明确超时并共享同一个结果或错误。
- 节点删除时清除登录轮询和任务轮询定时器；轮询请求返回后再次确认节点仍存在。视频选择列表使用 `preload="none"`，仅悬停、聚焦或选中时加载预览。
- 单次账号刷新耗时约 2.5 秒时，先通过缓存、去重和轻量探测降低总请求量；延长缓存会掩盖会话失效。常驻 CDP worker 会改变浏览器连接生命周期、错误恢复和故障隔离，需单独评估，不作为默认优化。

工作流程：

1. 检查已登录的 BC 会话；登录或二次验证由用户完成。发布流程不得打开、导航或操作上传/排期页面。worker 可连接现有页面仅读取 Cookie、CSRF 和账号上下文；此会话依赖不等于使用 UI 发布。
2. 发布前调用 `/api/tk/bc/session/status`，确认现有会话可用；随后刷新 `/api/tk/accounts?refresh=true`。多账号必须按实时 `unique_id`、`bs_id`、`bc_id` 和权限匹配，不能只替换昵称或假定 `org_id=bc_id`。当前页面 bundle 将视频发布 `ContentPost` 映射为权限码 `016003`；缺少时在上传前停止。该权限缺口是独立发现，不能据此断言历史业务码 4 的含义。
3. 检查用户指定的视频。实测一个源 MP4 被 `video_type_error` 拒绝，重编码 H.264/AAC、faststart 后成功。仅有必要时生成兼容副本，保留源文件；这是兼容方案，不是平台唯一支持格式。
4. 通过 `POST /api/tk/media` 上传本地素材，后续只使用服务返回的受控媒体 URL。`PublishService` 调用 BC worker 执行 STS、VOD 分片上传、合并和 commit；不通过页面文件选择器上传。上传成功与创建排期是两个独立结果。
5. 明确账号、视频、Excel 对应行、文案、时区/未来时间、AI 声明和品牌披露。Caption 与 Tag 使用空格组合；提交前移除字面量 `\n`、回车、换行并压缩连续空格，检查最终文案中没有可见转义符。用户已有测试排期时间授权时可选择合理未来时间；未确认的 AI 或品牌设置不要猜测。
6. 批量排期先调用只读日历 API，再按目标时区逐账号生成计划：填首发日后的最早空档，补到已有最后日期，再从次日续排；任意现有记录（即使没有视频详情）均占用当天，既有排期不改。每天最多新增一条。`tools/bc_batch_plan.py` 只生成本地 JSON/CSV，不发 API 写请求；执行前重新获取日历并生成不超过 15 分钟的新计划，刷新实时账号和权限，检查来源 SHA-256 与稳定 `request_id`。
7. 将稳定 `request_id` 和完整配置提交到 `POST /api/tk/publish-jobs`。每日发布限制传 IANA `daily_timezone`（例如 `America/Mexico_City`）与素材 `source_sha256`，服务层和 worker 均阻止当地同日任务及同素材未知任务换日重发。日期时间必须带时区；服务会校验至少提前一分钟且在 BC 未来 11 天窗口内。不要通过 React 控件或页面 DOM 改排期值。
8. 只提交一次已授权的排期，记录结果。HTTP 200 不等于业务成功。worker 写入一次性尝试标记后不会自动重发；结果不确定时停止写操作，不删除标记。
   用户明确删除历史已确认排期并授权重发时，先只读查到原账号、原时间无排期；用新 `request_id` 和 `replaces_request_id` 关联旧任务。保留旧任务与提交标记，实时日历防重检查继续执行；不要用此流程重试未知结果的任务。
9. 轮询 `GET /api/tk/publish-jobs/{request_id}`。worker 使用日历 API 回查，匹配账号、秒级 UTC 时间和 Caption 恰好一条，且本次提交业务码为 0 并收到 `publish_id` 后才报告 `confirmed`。状态为 `unknown` 时只回查，不重建任务。日历查询为空时先核对时间范围、账号和时区。

批量执行入口 `tools/bc_execute_batch.cjs` 仅处理 `planned` 条目；`already_confirmed`、`held_unknown` 和 `deferred_window` 始终跳过。重建计划仅在稳定任务编号、素材哈希、账号、时间、Caption、成功保存证据及实时日历一致时认定 `already_confirmed`；仅文案相同不够。必须显式设置 `--is-aigc` 与 `--brand-content-toggle`，它逐账号等待上一条 `confirmed` 后再进入下一条，并写脱敏进度及分阶段耗时到本地执行报告。创建任务后读取或轮询断线须标记结果未知并停队列，保留原任务编号回查。

修复明确的提交前失败后，可显式调用本地任务 `/retry` 或批次参数 `--retry-pre-submit-failures`，复用原任务编号和媒体、保留失败历史。服务须确认 `failed`、无任何 attempt 标记或提交证据、素材哈希未变且原时间有效；默认不重试，执行器每任务每批最多一次，`unknown` 禁止重试。异常需保留安全阶段诊断，不把内部错误泛称为登录失败。

`tools/bc_cdp.cjs` 提供 CDP 连接和 UTF-8 表达式文件执行。Windows PowerShell 向 Node stdin 管道传中文可能变成 `?`，优先用 UTF-8 文件或 Unicode 转义。不要在轮询中输出全部网络日志。

API 适配首先复用现有浏览器会话。仅观察到的接口不等于已实现独立后端调用：未验证的签名算法、数值枚举、状态轮询端点不编造。未经列表回查的发布提交不自动重试。会话/STS 仅在运行时使用，普通项目文件与 Skill 不存凭证。

只读 API 探测可使用项目中明确标注的只读模式。`tools/bc_schedule_video.cjs` 是历史验证脚本，会依赖排期页面上下文并将其置前，不符合“发布时不打开或操作页面”的要求；不要将它作为当前发布入口。当前真实排期必须经 TK 本地 `/api/tk/media` 和 `/api/tk/publish-jobs`，由 `PublishService` 与 `tools/bc_publisher_worker.cjs` 完成。`tools/bc_api_probe.cjs --upload-draft` 会新增未发布草稿，只有用户明确授权创建草稿时才可执行。
