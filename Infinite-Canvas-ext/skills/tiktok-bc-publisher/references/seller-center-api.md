# Seller Center Internal API Validation (Ziniao Session)

Updated: 2026-10-17

## Conclusion

Scheme 3 is technically viable as an adapter for the TK extension, but the endpoints validated here are Seller Center internal APIs, not TikTok public APIs. Requests depend on the logged-in Ziniao store page and its runtime context. Static bundle paths alone are insufficient for a standalone HTTP client.

## Current Ziniao store verification (2026-10-19)

The selected store for current TikTok Shop work is `杨荣（全托管）` (Ziniao store ID `27889437798951`), not the Dongting store in the historical checks below. The active Seller Center page resolved to the US-region origin `https://seller.us.tiktokshopglobalselling.com`.

- Read-only `GET /api/v1/seller/user/get_info` returned HTTP 200/business code 0, confirming the active browser session can read the authenticated Seller Center identity endpoint.
- The content hub's natural `GET /api/v1/seller/video_center/ai/local_sellers/list` returned HTTP 200. Replaying the current page-generated request URL in that same page context returned business code 0, with one seller record and five bound-creator entries. Only counts and field names were retained; no account or creator values were saved.
- The natural `GET /api/v1/seller/video_center/post/can_post` returned HTTP 200, but its per-account permission result was not verified in this pass.
- A bare request without the page's current context returned business code `98001001`. Resolve the region origin from the active page and keep dynamic request context in memory; do not persist signed URLs, query values, cookies, or risk parameters.
- The empty `上传带货视频` drawer was opened for inspection. No file was selected or uploaded, and no product, draft, publish, or schedule write was made.
- Current ZClaw Bridge supports `execute_script`, but the live tool list did not include `page_snapshot` or file upload. The CLI exposes `page snapshot`/`page upload` commands, but the Bridge returned `Unsupported tool` for `page_snapshot`; command help alone does not establish runtime support. No CDP endpoint was exposed by the active Ziniao browser during this check.

Validated on the Seller Center page for store `27654231906784` (Dongting, Mexico):

- Bound creator list: the page's natural `GET /api/v1/seller/video_center/ai/local_sellers/list` returned HTTP 200 and business code 0, with one seller and one bound creator.
- Upload token: `GET /api/v1/multimedia/video/upload_token/get?version=1&need_remove_user_id=false` returned HTTP 200 and business code 0, with temporary STS, region, space, and upload-domain fields. STS secret values were not saved or printed.
- Post permission check: `POST /api/v1/seller/video_center/post/can_post` returned HTTP 200 and business code 0 with store context. The response had no permission details, so this does not prove that the selected account can publish.
- Product search: `POST /api/v1/seller/video_center/product/search` returned HTTP 200 and business code 0 with `total_size=0`; no attachable product was returned in this query.

These checks did not select a local file, upload a video, create a draft, call `post_video`, publish, or schedule content.

## Request Context

Plain `fetch` or XHR requests to product search and permission-check endpoints return business code `98001001` without the store context. Replaying the requests with this context succeeded; `X-Tts-Oec-Bsid` was included as a query parameter:

```text
locale
language
oec_seller_id
X-Tts-Oec-Bsid
```

The page request URL also contains dynamic risk-control values such as `aid`, device metadata, `msToken`, `X-Bogus`, and `X-Gnarly`. Do not write these values to configuration, logs, or canvas node data. Read the current context from the active page for each operation; do not treat it as a durable credential.

The live requests for this Mexico shop used `https://api16-normal-sg.tiktokshopglobalselling.com`. Resolve the API origin from the active Seller Center session; do not assume this hostname applies to every shop or region.

## Observed Call Chain

Static code in the public CDN bundle defines these calls:

```text
GET  /api/v1/seller/video_center/ai/local_sellers/list
POST /api/v1/seller/video_center/product/search
POST /api/v1/seller/video_center/post/can_post
POST /api/v1/seller/video_center/post/add_product/check
GET  /api/v1/multimedia/video/upload_token/get
GET  /api/v1/multimedia/upload_completion/notify
POST /api/v1/oec/content/seller/post_video
```

The observed read request bodies are:

```json
{"page_no":1,"page_size":10}
{"content_type":1,"creator_ids":["<bound creator id>"]}
```

They correspond to product search and video post eligibility, respectively. The add-product validation body is `{ "product_ids": [...], "creator_id": "<selected creator id>" }`. Treat IDs as shop data; do not put them into general diagnostics.

The `post_video` page request object includes `user_id`, `video_file_id`, `video_title`, `product_id`, `anchor_title`, `cover_uri`, `cover_timestamp_ms`, and `scheduled_publish_time_ms`. This proves that the page maps product, cover, and schedule fields into its submit request. It does not prove that the current shop accepts every field or that a write succeeds; no write request was made.

Video upload is not a multipart post to Seller Center. The page first requests temporary STS credentials, uploads to object storage with its TOS SDK, calls the upload-completion notification, and then submits `post_video`. STS credentials are short-lived and must stay in memory.

## Recommended Boundary

1. **Ziniao session layer**: use Bridge within the active Seller Center page to read store context, bound creators, product search, permission checks, and the upload token. The current Bridge can execute page scripts but does not implement `upload_files`; the CLI's `page upload` command is therefore unavailable in this client.
2. **Media layer**: the local service uses the user-selected file and temporary STS credentials for TOS upload, then asks the page session to notify completion. Never persist temporary secrets.
3. **Publishing task layer**: after obtaining a real `video_file_id`, creator, product, and schedule, call `post_video` through the same page session and verify the result with a read endpoint. On failure or timeout, query status before retrying.

Keep Seller Center routes, risk parameters, and session data inside the local service. Do not place them in canvas JSON or frontend logs. When the page bundle or response code changes, stop the automated path and require a fresh verification.

## Current Blocker

The current Ziniao Bridge tool list has no file-upload operation. The page has a hidden `input[type=file]`, but the Bridge cannot inject a local video. The account, context, permission, and upload-token calls are validated; actual video upload, product attachment, and `post_video` remain untested until one of these is available:

- A Ziniao client/Bridge version that implements `upload_files`.
- A debuggable protocol connection to the Ziniao store browser that supports Playwright or CDP `setInputFiles`.
- A product flow where the user selects the file manually and the local service then takes over the API steps.

Do not describe Scheme 3 as fully automated until this file-injection step and the write path are validated.

## 2026-10-17 方案3端到端验证（通过紫鸟CDP）

- 紫鸟店铺浏览器 ziniaobrowser.exe 暴露 CDP 端口 60267（命令行参数 --remote-debugging-port=60267）。
- 通过 http://127.0.0.1:60267/json/list 可枚举页面，找到 seller.tiktokshopglobalselling.com/content-hub。
- 通过 WebSocket CDP Runtime.evaluate + DOM.setFileInputFiles 成功注入本地视频到 input[type=file][accept=video/*]，触发页面自然上传。
- 上传完成后发布抽屉打开，包含账号、描述、话题标签、封面、商品、发布偏好、AI 标签等控件。
- 点击 添加商品 弹出选择商品弹窗，显示 暂无数据，确认当前店铺无可挂商品。
- 点击 在 TikTok 上发布 → 弹出 提示添加商品 → 点击 直接发布而不添加商品 → 返回 Your video has been posted!
- 账号 user9349100304496（官方账号）发布成功。
- 排期字段在无商品场景下未出现，可能与账号/商品/地区设置有关，待后续验证。
- 此路径可用于自动化：紫鸟客户端本地 Bridge 之外，还多了一条 CDP 直连注入文件的能力。
## 2026-10-17 复核与修正（通过紫鸟CDP）

- 不能据此判断店铺没有商品。商品选择弹窗的 暂无数据只说明该视频发布面板在当前账号/区域/上下文没有返回可选商品。
- 通过 CDP 打开 /product/manage?shop_region=MX 显示无权限，你的账号无权访问此页面。请联系主账号所有者为你授权。当前登录的子账号无法自行核实商品目录。
- 结论修正为：商品绑定能力在页面结构中存在，但当前店铺内是否可执行仍未验证；阻塞点是子账号权限与可选商品，而不是接口本身。
- 立即发布已经成功，排期发布未验证；不要把发布成功等同于排期成功。
- CDP 端口 60267 是紫鸟本地实现细节，运行时应动态探测，不要写死。

## 2026-10-17 当前Seller Center构建复测：商品可选，提交路径不同

- 当前内容中心上下文的商品选择器返回 168 个商品；通过页面选择一个商品后，商品显示在视频表单中，并观测到 `/api/v1/seller/video_center/post/add_product/check`。此前另一上下文显示“暂无数据”，不能据此推断店铺没有商品。
- 当前发布抽屉仍没有排期控件；本轮没有验证排期。
- 本轮原计划以 Fetch 拦截静态分析中的 `POST /api/v1/oec/content/seller/post_video`，但页面实际最终提交调用了 `POST /api/v1/seller/video_center/pre_gen_video/upload_task/submit`。拦截没有命中，页面返回 “Your video has been posted!”；这是一次真实成功发布，不是被拦截的模拟测试。
- 不要再次点击发布来补抓请求。需要先在当前页面构建上安装并验证请求守卫，再做任何非发布测试。
- 新增独立的 `skills/ziniao-tiktok-publisher`，其 CDP 守卫同时阻断已知两种提交路径，并对未知 Seller Center POST fail-closed；该守卫已在当前紫鸟页面重新启动。请求路径与字段类型可记录，敏感值必须脱敏。
