# BC 上传与排期接口验证（2026-10-15）

实测账号 `4ugear_gorrasfabrica`；重编码测试视频上传后排期至北京时间 `2026-10-16 09:00`。提交跳转出现系统错误，刷新日历恢复。只读 calendar 查询业务状态码为 0，10 月 16 日返回 1 条排期，时间戳 `1792112400` 对应 `2026-10-16T01:00:00Z`，作者账号匹配。已验证的是排期入库，尚未到实际发布时间。

## 已观察端点

Business Suite 主机为 `business-suite.tiktok.com`。本表为网页内部接口观察结果，并非官方开放 API 承诺。

2026-10-19 只读检查当前页面公共 bundle：权限名称 `ContentPost` 映射为 `016003`。实时账号列表中 `user4137659440658` 缺少此码，另外两个本批账号具备；worker 在 VOD 上传前对此权限 fail closed。该观察不能证明过去 `/bs/post/publish/save/` 业务码 4 的具体含义。

账号列表的详细开发记录见 [bc-accounts.md](bc-accounts.md)，包含 2026-10-15 在 `/upload` 页面内调用 API 返回 4 个账号的结果、字段说明及验证范围。项目 `data/bc-accounts-snapshot.json` 保存本次身份字段快照。

| 阶段 | 方法与路径 | 已观察字段/结果 |
| --- | --- | --- |
| 可用账号 | GET `/bs/account/list` | 查询出现 bc_id、scene，部分调用包含 bs_id/bs_id_list；返回 account_list，含 bs_id、unique_id、permission_codes、role |
| BC 列表 | GET `/bs/bc/list` | 返回 bc_list，含 bc_id、name、role |
| 上传凭证 | GET `/bs/post/sts_token` | 查询 bc_id、bs_id；返回 sts_token，含 access_key_id、secret_access_key、session_token、space_name、current_time、expired_time。仅记录这些字段名，不保存值 |
| 申请地址 | GET `vod-upload-sg.tiktok.com/` | 查询 Action、FileSize、FileType、IsInner、SpaceName、Version、business_tag、device_platform、s；返回 InnerUploadAddress.UploadNodes，含 UploadHost、StoreInfos、SessionKey、Vid |
| 分片/合并 | POST 动态 `tos-*-up.tiktokcdn.com/upload/v1/<bucket>/<object-key>` | 初始化查询 phase/uploadmode；分片查询 part_number/part_offset/phase/uploadid；合并查询 phase/size/uploadid/uploadmode。实测 HTTP 200；文件为二进制，不能当普通 JSON 上传 |
| VOD 提交 | POST `vod-upload-sg.tiktok.com/` | 查询 Action/SpaceName/Version；JSON 含 Functions、SessionKey；返回 Result.Results[].Vid、VideoMeta |
| 提交排期 | POST `/bs/post/publish/save/` | 请求结构见下；返回 content_url、publish_id、status_code、status_msg，HTTP 200。仅一次实际提交；旧采集器重复附着导致同请求日志出现两份 |
| 排期回查 | GET `/bs/post/scheduler/calendar/` | 查询 bc_id、bs_id、end_time、lang、start_time、time_zone；返回 status_code、status_msg、day_list，每个非空日期含 date、total_count、schedule_list，条目含 schedule_time、video、id_str、type |

提交结构（类型契约，非可直接发送的示例）：

```text
bc_id: string
bs_id: string
caption: string
content_type: number
do_publish: boolean
brand_content_toggle: boolean
is_aigc: boolean
schedule_time: number
video_info: { video_id: string }
```

## 自定义封面协议（页面 bundle 证据）

只读检查 Business Suite `/upload` 页面实际加载的 `upload_content` bundle 后确认，封面不走通用 VOD 图片上传：

- 页面将图片作为 multipart form-data 的 `file` 字段 POST 到 `/bs/post/upload/content/`，查询项为 `bc_id`、`bs_id`、`content_type=2`。`content_type=2` 是页面代码中的观察值，不据此推断平台语义。
- 页面封面组件限制 JPG/PNG，文件不超过 5 MiB。已连接后端现在遵照此限制；WebP 会被拒绝。
- 页面从响应的 `cover_uri` 取 `content_key`，另从 `cover_url` 取预览用 `content_url`。发布 body mapper 将 key 写入 `cover_info: { uri: <cover_uri> }`；视频 ID 单独放在 `video_info.video_id`。
- 旧适配将 VOD `FileType=image` 返回的 `Vid` 填进 `video_info.cover_image_id`，页面 bundle 没有采用该字段的证据；已删除该路径。`bc_vod_probe.cjs` 现在仅承担视频 VOD 上传，并且返回摘要不再保存原始 Vid。

当前后端按 bundle 映射调用封面端点，并且仅在响应有非空 `cover_uri` 时才继续视频上传和发布；无效状态或缺少该 key 会明确失败。2026-10-16 的节点端到端记录显示，带封面的视频完成上传、排期提交并在日历中核验成功（见 `diary/2026-10-16.md`）。这是一次节点流程验证；本文件下方 2026-10-15 的独立脚本排期不含封面，契约测试使用 mock，也不构成重复的真实封面验证。到期后的实际公开发布及多账号封面稳定性仍未验证。不得把字段回退为猜测值，也不得静默忽略封面。

`schedule_time` 经回查确认为秒级 Unix 时间。本次用户确认不含 AI，页面对应开关关闭。后续通过当前页面的公共模块核对 `PostContentTypeVideo=0`；保存草稿为 `do_publish=false`，发布/排期分支为 `true`；页面将 VOD 返回的 Vid 直接映射为 `video_info.video_id`。false 的草稿分支和 true 的后端排期分支均已实测，后者结果见下文。

## 独立后端验证结果（2026-10-15 14:22 北京时间）

这轮读取当前浏览器的登录会话，仅在进程内存中用于后端 HTTP 请求。视频传输和业务请求由后端执行，不依赖页面点击；登录仍依赖已有浏览器会话。本机通过 `http://127.0.0.1:10808` 代理访问，可用 `TK_HTTP_PROXY` 覆盖。

| 检查 | 实测结果 |
| --- | --- |
| 浏览器基准 | 首轮及最终轮 HTTP 200，业务码 0；中间一轮 CDP 超时，但独立 HTTP 成功，报告分别保留 |
| 后端日历查询 | HTTP 200，业务码 0；当前范围（10 月 1 日至 25 日）为空。之前的测试排期已不在当前列表，本轮没有删除它 |
| 后端账号列表 | HTTP 200，业务码 0，返回 1 个账号 |
| 后端 STS 获取 | HTTP 200，业务码 0，必需临时凭证字段齐全 |
| VOD 签名申请 | `ApplyUploadInner`，Version `2020-11-19`，region `i18n`、service `vod`；AWS4-HMAC-SHA256 签名后 HTTP 200，返回上传节点 |
| 视频分片与提交 | 9,324,950 字节 MP4，3 个分片，各阶段 HTTP 200；TOS 初始化/分片/合并 code 2000，`CommitUploadInner` 返回 Vid 与 VideoMeta |
| 无媒体草稿探测 | 同一 save 接口，do_publish=false，不含视频，HTTP 200 但业务码 5，不能判断写接口成功，也不能推定码 5 永远只表示缺少媒体 |
| 有视频草稿 | 新上传视频的 Vid 随后提交 save 接口，do_publish=false，HTTP 200、业务码 0、返回 publish_id；这是服务端接受草稿，尚未独立读取草稿详情核验 |
| 真正排期 | 早前浏览器排期已实测；本轮没有发送 do_publish=true，未新增排期。不能把草稿成功等同于后端排期/实际发布验证完成 |

请求会话、STS、上传 Auth、SessionKey、媒体签名地址均未写入探测报告。报告只记录阶段状态、计数和视频元数据。后端 VOD 上传的两次测试完成（单独上传一次、上传并保存草稿一次），后一轮成功草稿保留；没有请求自动发布。

代码：`tools/bc_api_probe.cjs`、`tools/bc_vod_probe.cjs`。脱敏证据：`data/bc-api-upload-probe-result.json`、`data/bc-api-draft-probe-result.json`、`data/bc-api-upload-draft-probe-result.json`。视频探测器当前只覆盖 SG、HTTP 本机代理、单视频不超过 64 MiB、3 MiB 分片；其他区域、4 GB 视频、重试/续传、会话过期与多账号发布尚未验证，不作为生产服务。

## 真实后端排期验证（2026-10-15 14:39 北京时间）

用户授权新增一条 18 号排期并自行删除。`tools/bc_schedule_video.cjs` 使用现有浏览器登录会话，后端上传同一兼容视频，随后仅发送一次 `do_publish=true` 请求。账号 `4ugear_gorrasfabrica`，文案留空，`is_aigc=false`，时间为北京时间 `2026-10-18 09:00`（UTC `2026-10-18T01:00:00Z`）。

- 账号列表、提交前日历、STS：HTTP 200，业务码 0；提交前该账号该时间匹配 0 条。
- 上传 9,324,950 字节，3 个分片、合并、VOD commit 全部 HTTP 200；返回 Vid。
- POST `/bs/post/publish/save/`：单次提交，HTTP 200、业务码 0、收到 publish_id。
- 提交后日历：HTTP 200、业务码 0，匹配账号和计划时间 1 条，新增匹配 1 条。已保留，未删除。
- 证据：`data/bc-api-schedule-result.json`。无 Cookie、CSRF、STS、上传鉴权或签名媒体地址。

结论：当前会话下，独立后端上传 → 真实排期 → 日历核验已成功；未验证 18 号到期后的公开发布结果。脚本发送前记录尝试，超时后只回查；同账号同时间已有尝试标记时不会重发。`--verify` 模式不上传或提交。画布节点现已接入本地发布服务；本次独立脚本记录本身不是画布节点调用结果。

## 可实现程度和下一步（更新）

- 浏览器页面上传、排期提交和日历回查已走通；使用当前登录浏览器执行只读 fetch 回查也成功。
- 后端上传、草稿写入、真实排期及日历回查已经验证；到期实际发布结果与长期会话更新仍需验证。当前依赖浏览器登录会话，不能宣称“无需浏览器登录的 API 发布”已经完成。
- 日历只读 fetch 已验证请求头名 `x-cthulhu-csrf`；只保留名称，没有保存值。不能由此推断所有写请求使用完全相同的鉴权。
- 独立转码进度接口、发布执行后的状态语义、系统化失败码、多账号切换的实际发布尚未验证。当前页面发现 GET `/bs/post/video/list/v2` 查询发布/排期列表，参数包含 bc_id、bs_id、flag、limit、min_create_time、max_create_time、order_by；公共代码使用 flag=published/scheduled，尚未用它核验实际发布。
- 画布节点已通过 `PublishService` 和 BC worker 接通账号读取、媒体上传、排期提交与日历回查，并有真实排期验证记录。当前适配依赖 BC 网页内部接口和本机已登录浏览器会话，不是官方 API；长期会话恢复、发布后的状态语义、完整失败码、多账号真实发布、峰值并发和到期后公开发布仍未验证，尚不能作为无需人工监控的稳定生产服务。
- 后续应加强队列恢复、结果回查和多账号验证；提交失败或超时时先回查，避免盲目重试。并发和频率以平台实际许可为准；页面本次显示每天最多 15 帖，不能写成所有账号永久规则。

## 紫鸟当前店铺状态（2026-10-19）

当前 TikTok Shop 紫鸟工作使用“杨荣（全托管）”，紫鸟店铺 ID `27889437798951`。其 Seller Center 页面位于美国区域。已通过当前页面只读确认登录用户接口 HTTP 200/业务码 0、绑定账号列表业务码 0（1 个 seller、5 个 creator），并打开空的“上传带货视频”抽屉供检查。本轮没有选择或上传文件，没有选商品、创建草稿、发布或排期。当前 Bridge 可执行页面 JavaScript，但无 `page_snapshot` 和文件上传工具；当前紫鸟进程没有可用 CDP。详细证据见 [seller-center-api.md](seller-center-api.md) 与 [安全测试流程](../ziniao-tiktok-publisher/references/safe-testing.md)。

早期“东庭（个体全托管）”记录保留为历史，不可作为当前默认店铺或杨荣店铺验证依据。

## 紫鸟浏览器验证（历史记录，2026-10-17）

以下记录对应当日的东庭店铺，不代表当前选择的杨荣店铺：

紫鸟当前测试店铺为 `东庭（个体全托管）`（store ID `27654231906784`）。本地 Bridge 可读取该店铺的 Seller Center 内容中心，“上传带货视频”弹窗已打开，页面存在隐藏的 `input[type=file]`，但本轮没有选中文件，也没有创建草稿、发布或排期。项目自带 BC 调试浏览器是另一个独立会话；该会话的 `/api/tk/bc/session/status` 返回 BC `/upload` 页已打开、无需重新登录，`/api/tk/accounts` 返回 4 个有效账号且无无效项或重复项。这 4 个账号未与紫鸟店铺的绑定账号逐一核对。

紫鸟 CLI 1.1.3 虽然提供 `page upload` 命令，但当前 ZClaw Bridge 工具清单不包含该命令依赖的 `upload_files`，`page snapshot` 依赖的 `page_snapshot` 也未实现；因此不能把 CLI 命令存在误认为当前 Bridge 可以上传。紫鸟客户端版本为 6.26.6.26；更新客户端后应重新检查 `ziniao-cli zclaw tools`。紫鸟服务端 OpenAPI 当前还受到出口 IP 白名单限制，这与本地 Bridge 上传能力是两个独立问题。

## Seller Center 内部接口（紫鸟会话验证）

内容中心 bundle 的静态分析和紫鸟登录页面只读请求验证，已确认绑定 creator 列表、上传令牌、商品搜索和发帖权限接口可访问。商品搜索返回 `total_size=0`，当前店铺未取得可挂商品结果；权限检查返回业务码 0，但响应没有权限明细。

`post_video` 页面请求映射包含 `user_id`、`video_file_id`、`video_title`、`product_id`、`anchor_title`、`cover_uri`、`cover_timestamp_ms` 和 `scheduled_publish_time_ms`。视频采用临时 STS + TOS 上传，再调用上传完成通知。真实上传、商品挂接和发布写请求尚未执行；当前紫鸟 Bridge 缺少 `upload_files`，仍不能宣称全流程已打通。

详细的接口路径、参数上下文、验证结果和当前阻塞见 [seller-center-api.md](seller-center-api.md)。这些是 Seller Center 页面内部接口，不是 TikTok 公开 API；调用依赖当前页面登录态及动态公共/风控参数。

## 紫鸟 API 可行性复核（历史记录，2026-10-17）

当前紫鸟能力应分成三层理解：

1. **本地 CDP 会话层：可用。** 紫鸟店铺浏览器会暴露运行时 CDP 端口，可在已登录 Seller Center 页面中读取账号、上传令牌、商品和权限接口；端口、页面和店铺上下文必须运行时发现。
2. **本地 Bridge/CLI 层：当前不完整。** 紫鸟 CLI 虽有 `page upload` 命令，但当前 ZClaw Bridge 工具清单没有它依赖的 `upload_files`，也没有 `page_snapshot`。因此不能只靠 Bridge 做“本地文件上传 + 自动发布”。
3. **Seller Center 内部 HTTP 层：可适配但不是公开 API。** 页面内部接口依赖登录 Cookie、动态请求上下文、风控参数和上传 STS。发布路径在不同页面构建中可能变化；当前实测页面走过 `pre_gen_video/upload_task/submit`，静态 bundle 还出现过 `oec/content/seller/post_video`。不能脱离页面会话直接承诺稳定 API。

当前可落地方案是“紫鸟登录会话 + 本机服务上传素材 + CDP 注入隐藏文件框 + 页面内部 API/页面流程完成发布”。这不是纯 API 发布，但可以把人工操作压缩到登录和异常处理。若要做纯 API，需要紫鸟官方为账号开通 OpenAPI 白名单，并提供稳定的文件上传与内容发布接口；现有服务端 OpenAPI 曾因出口 IP 不在白名单被拒，需先解决授权网络条件。

**结论：** 紫鸟目前不能直接提供已经验证可用的纯 API 发布能力；可以作为登录隔离环境和 CDP 自动化载体。产品挂车、封面、排期等字段仍必须按当前 Seller Center 页面构建逐次验证，不能仅凭静态接口映射上线。

## 官方 Content Posting API 边界（2026-10-17）

TikTok 官方 Content Posting API 面向 OAuth 授权的 TikTok 用户账号。Direct Post 需要获批的 `video.publish` scope；Upload 模式只上传待用户继续编辑和发布的内容。公开 Direct Post 请求字段没有排期时间或 Shop 商品挂车字段，`brand_organic_toggle` 是品牌披露开关，不是商品挂车。因此它可以作为普通 TikTok 账号直发/草稿的候选适配器，不能替代当前 BC 的排期和商品关联流程。参考：[官方入门](https://developers.tiktok.com/doc/content-posting-api-get-started)、[Direct Post](https://developers.tiktok.com/doc/content-posting-api-reference-direct-post)、[Upload](https://developers.tiktok.com/doc/content-posting-api-get-started-upload-content)。

## 本机验证命令

在二开根目录运行：

```powershell
$env:TK_CDP_HTTP = 'http://127.0.0.1:9334'
node tools/capture_bc_network.cjs
# 另一终端，在浏览器日历页加载完毕后：
node tools/bc_verify_schedule.cjs
# 独立 HTTP 只读检查：
node tools/bc_api_probe.cjs
# 仅在用户授权上传测试时执行（上传不发布）：
node tools/bc_api_probe.cjs --upload 'C:\Users\Public\Videos\tk_bc_upload_test_reencoded.mp4'
# 在上传测试授权范围内，验证保存未发布草稿（会新增一条草稿）：
node tools/bc_api_probe.cjs --upload-draft 'C:\Users\Public\Videos\tk_bc_upload_test_reencoded.mp4'
# 仅在用户明确授权真实排期、视频不含 AI 时执行；需替换为已授权的未来时间：
node tools/bc_schedule_video.cjs --submit-no-aigc '<视频路径>' '<账号unique_id>' '<含时区ISO时间>'
# 对相同目标只读回查，不上传、不提交：
node tools/bc_schedule_video.cjs --verify '<视频路径>' '<账号unique_id>' '<含时区ISO时间>'
```

采集器文件为 `data/bc-api-capture.jsonl`。保留字段结构，不复制原始响应。视频编码实测 H.264 Main/AAC、1080×1920、约 15 秒、faststart 可上传；远端回查衍生视频可能显示不同分辨率，不能以该字段反推上传原文件参数。
