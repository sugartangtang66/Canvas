# Safe Seller Center Testing

## All-region account interface retest (2026-10-22)

- The Seller Center content hub's `短视频自动发布` settings view exposes a separate read-only aggregate request: `GET /api/v1/pop/content/seller_auto_video_plan/get_all_region`. In the verified `Designer Cap Vanes .Drops` session it returned HTTP 200 and business code 0 with five regions: AT (2 accounts, 2 selected), BE (1, 1), JP (4, 4), MX (4, 4), and US (5, 1). Only counts and role distributions were retained; account identifiers were not retained.
- Each region row contains `region`, `seller_id`, `enable_auto_video`, and `account_list`. Each account item contains `author_id`, `author_name`, `is_selected`, `post_eligibility`, `shop_creator_role`, `shop_creator_status`, and related display fields. The test found no `post_eligibility=true` entries in this automatic-publishing configuration response.
- This endpoint is suitable for preloading a shop/country/account mapping in the controller UI without changing the native country page. It is not a substitute for the video editor's `video_center/ai/local_sellers/list` account read or the final per-account publish-permission check. The controller must still re-read the active editor account and context before any upload or preparation stage.
- The separate bind-account page request `GET /api/v1/seller/creator/info/get` remained country-scoped: the AT page returned one `shop_creators` row with business code 0. The observed `account/common/cerberus/resource/get` response had no account list. No bind/unbind, checkbox selection, save, upload, schedule, or publish action was performed.
- The aggregate request was replayed only in the current page session with `credentials: 'include'`; signed URLs, cookies, tokens, and account IDs were not printed or persisted. Evidence: [all-region account interface](../../../data/ziniao-all-region-account-interface-20261022.json).

This document records the Ziniao Seller Center flow only. Do not use it as the BC API publishing SOP. The concise operator checklist is in [docs/ZINIAO-PUBLISH-SOP.md](../../../docs/ZINIAO-PUBLISH-SOP.md).

## Marketing-account API read (2026-10-21)

- In the live Seller Center video editor, the page naturally requested `GET /api/v1/seller/video_center/ai/local_sellers/list` and returned HTTP 200 / business code 0. `data.sellers[].binded_creators` contained the same four account options shown by the editor selector; identifiers were not retained in this note.
- The worker discovers that same-origin request from page Performance entries and re-fetches it with `credentials: 'include'` in the page context. It maps ID, display name, role and `post_eligibility`, and falls back to selector DOM when API data is unavailable. It does not print or persist the signed URL, signature, cookie or token. The API still requires the editor session; it does not justify opening or changing a draft just to load accounts.
- A programmatic video injection timed out at file confirmation and did not produce a verified preview/completion. Treat it as failed; do not retry or proceed until read-only inspection confirms a clean state and new evidence supports another attempt.

## Native merchant/country integration (2026-10-21, current implementation)

- Shop/country candidate reads now use Seller Center's authenticated read-only APIs inside the existing page: `GET /api/v3/seller/common/get` supplies current shop/region and the region seller map; `POST /api/v1/seller/workbench/get_all_sellers` supplies merchant groups. `GET /api/tk/ziniao/context` returns current context plus both lists in one worker call. This avoids opening native menus and remains available with a draft open. Live response codes were `0`; the current environment returned four merchant groups and sixteen regions. Shop/country changes still use the native UI and readback; no write/switch API has been adopted.
- Standalone creator-list API probes from the content hub returned business code `98001001`; marketing-account choices are only exposed in the video editor. The node therefore reads accounts only when that editor already exists and does not open a publishing drawer solely to enumerate them.

## Editor-less account API retest (2026-10-21)

- On the live content hub with no video editor or upload drawer, the performance log contained one prior `GET /api/v1/seller/video_center/ai/local_sellers/list` entry. Replaying its page-generated URL and replaying the endpoint with its query removed both returned HTTP 200 `text/plain`, not the expected JSON seller/creator payload; no account list could be read. The dynamic URL and response text were not retained.
- In the same tab, authenticated `GET /api/v3/seller/common/get` returned HTTP 200/business code 0 and 16 country options. Its current country was GB, while the page URL still carried `shop_region=AT`; the header country control was not readable in this pass. Treat this as stale/unverified page context and do not associate account results with either country until the native header and authenticated API agree.
- This pass did not switch country, open the editor, open a drawer, or modify a draft. HTTP 200 alone is not proof that the account endpoint succeeded. For no-editor account discovery, keep the node pending; next verify the country context first, then inspect a naturally generated API response in the already-open editor only if the user authorizes that flow. Do not create a standalone replay loop or persist signed request URLs.

## Country switch and editor-less account retest (2026-10-21)

- The live `Designer Cap Vanes .Drops` Seller Center session started at AT with no draft/editor. The country menu exposed 16 enabled regions. Switching to DE and back to AT through the worker was verified against the active page; the shop remained unchanged and no publish action was attempted.
- In DE, the content hub generated no natural marketing-account request. A read-only GET to the creator-list endpoint (with and without dynamic query context) returned HTTP 200 with `text/plain`/`application/octet-stream`, no JSON business code, and zero seller/creator records. This confirms the endpoint is not an editor-less account-list API in this session. Country options remain available from `seller/common/get`; account enumeration still requires an already-open video editor or an independently verified supported API.
- This pass found and fixed current UI compatibility in `tools/ziniao_context.cjs`: Seller Center now renders country options directly as `gsswitchshop:radio:*` and wraps the menu in `GSSwitchShop__SwitchCountryMenu`; country selection and readiness had only recognized the older dropdown IDs. Current country now prefers the active page's `shop_region` over the merchant-default country in `common/get`, which may differ while navigating a regional shop. Worker context/list/switch checks pass after the fix.

- The existing Canvas node now exposes read-context, list-shops, switch-shop, list-countries and switch-country through local routes/service/worker. Native header selectors are maintained in `tools/ziniao_context.cjs`: profile `unified-nav-bar:profile`, merchant rows under `unified-nav-bar:profile-popover`, country controls under `@seller/gs-switch-region`, and scoped `gsswitchshop:radio:*` labels. Use unique exact merchant names and two-letter country codes; gray options cannot be selected.
- Dependent refresh order is shop -> countries -> country -> accounts. After a shop switch, the node explicitly rereads country options and leaves accounts empty. After a country switch, it rereads accounts and checks the response fingerprint against the active shop/country. Account refresh only inspects an already-open, uploaded video editor; it never opens a publish drawer. Without that editor the API returns pending state, not an account list.
- Fingerprints bind target/origin/native merchant/country. Every Canvas stage forwards `expected_context`; stale values stop before interaction. Successful context changes and uncertain switches invalidate accounts, product ID, all stages and service caches. Same-current selection is idempotent. An open composer blocks lists/changes before menus open; never discard a draft or accept leave-page prompts automatically. Menus owned by the script are closed on list/rejection, without toggling an already-closed menu back open.
- Wait for header readiness and menu animation completion. During native opening animations, ancestor `pointer-events:none` initially made every country appear disabled. The maintained readiness check now waits for visible, opaque, pointer-active ancestors before interpreting options. Fixed sleeps alone did not reliably wait for the native header in diagnostic tabs.
- In the verified Dongting browser environment (`27654231906784`), the original native merchant was `FREECREW2025 / MX`. Maintained code read four merchant options and sixteen country options on its own diagnostic tab, without selection changes. A fresh CDP-created Seller tab can lack tab session state and show another merchant; diagnostics used `window.open` from the verified original to inherit tab state, then independently checked its context. This is for observation only: switching a diagnostic tab may still affect the original via shared cookies.
- Live local HTTP checks passed current context, same-current merchant/country reuse, and changed-target/list rejection with an open draft. Original `accio_video_1b428af27e.mp4`, textarea values and context remained unchanged. Evidence: [HTTP draft protection](../../../data/ziniao-context-http-20261021.json), [merchant menu](../../../data/ziniao-context-shop-maintained-20261021.json), [country menu](../../../data/ziniao-context-country-maintained-20261021.json).
- Independent about:blank DOM tests passed actual trusted clicks for exact names, disabled options, stale fingerprints, menu cleanup, draft preservation and same-current reuse. Node controls and all stage requests passed with mocked API responses in a minimal Canvas host: [node result](../../../data/ziniao-node-ui-20261021.json). This is not a full application pass: the current Ziniao browser blocked the local Canvas URL. No actual cross-merchant/country navigation or fresh full publishing-flow pass was performed because the original draft is preserved. No final publish/schedule or skill distribution occurred.

## Maintained Canvas integration (2026-10-20)

- The maintained Canvas node now routes upload → account → form → product → read-only audit. `inspect-products` and `select-product` have separate loopback HTTP/service/worker entrypoints. IDs stay 19-digit strings; missing/extraneous/rounded IDs cannot select a fallback. Product edits invalidate product/audit, account edits invalidate account/form/product/audit, and video/store changes invalidate all stages.
- Changed attachment requires exact filtered radio ID, checked/enabled confirmation, picker closure, composer ID/full-title readback and finished native product-check HTTP 200/top-level business code 0. The native origin in MX was `api16-normal-sg.tiktokshopglobalselling.com`; both the watcher and optional submit guard now recognize regional `api<number>-normal-*` Seller hosts. An exact existing attachment is reused without a fresh eligibility claim (`not_rechecked`). Read-only audit compares the requested ID to the unique attached ID and never trusts client verification booleans.
- Product inspection clears an old search filter and ignores initial empty placeholders. Confirmed empty requires observed loading completion and stable empty UI; otherwise bounded timeout returns `empty_unconfirmed`. Inspection closes its picker and leaves attachment unchanged.
- Replace old topic chips and verify exact order/count. Empty requested copy clears stale fields. Native product confirmation can reset tags, so the product stage receives caption/hashtags, restores them after attachment, and verifies them again. If restoration fails, report potential successful attachment and stop for form repair.
- The maintained live worker/HTTP run did attach product `1737998097918166487` with HTTP 200/business code 0, but whole-form audit failed on missing hashtags. After the restoration fix, the page had reloaded and the draft changed from `1.mp4` to `accio_video_1b428af27e.mp4`. The filename guard stopped further form mutation, and the user chose to preserve the current draft. There is no fresh live whole-form pass after this fix.
- Actual Canvas entrypoint rendering, every stage button/request and product-change invalidation passed in an isolated test canvas with mocked Ziniao API responses. The temporary canvas was deleted. Separate Chrome DOM regressions passed stale/empty/reset tag handling and product-picker transient-empty/stale-search behavior. These tests do not establish live Seller Center success. Evidence: [Canvas result](../../../data/ziniao-node-ui-20261020.json), [screenshot](../../../data/ziniao-node-ui-20261020.png). Test commands are in [ZINIAO_NODE.md](../../../ZINIAO_NODE.md).
- No final publish/schedule action or skill distribution took place in this integration task.

## Validated preparation baseline (2026-10-20, Yang Rong GB)

Use the maintained integration section above and the SOP for current implementation. This section and other dated runs are historical evidence; statements such as “not yet live validated” describe that particular run.

- Real worker scripts operated the visible Yang Rong GB browser, after Bridge/CDP target matching and authenticated identity JSON (HTTP 200/business code 0). `1.mp4` (17,435,589 bytes) completed in 21,328 ms: six media POSTs and the finished completion-notify GET returned HTTP 200, the preview was playable, and no busy/failure state remained. Prior intermittent upload failures remain unexplained.
- Official/marketing account switching succeeded in both directions, ending at `user6122778556057`. Scroll the account section into view and wait within the bounded hit-test loop for popup animation to finish. An option present in the DOM may still be covered; do not force a click.
- Native file selection can synchronously clear `input.files`. The maintained worker's capture-phase trusted change probe checks expected filename and nonzero size before the page consumes the event, then cleans up. `selection_verified` establishes selection only; actual video completion still requires network completion and playable preview.
- Custom cover `下载 (1).png` was applied. Both cover tabs retain inputs/previews in the DOM: use `[role="tabpanel"]:not([aria-hidden="true"])`, filter hidden ancestors (including `.content-arco-upload-hide`), and scope the confirm button to the active tab. Compare the active cropper image to the editor's previous preview, require `complete`/positive `naturalWidth`, and verify application. The file input itself may legitimately be hidden. Do not rely on animation class names or an outer drawer's different cover URL.
- After cover confirmation or product-picker dismissal, wait for modal removal/hidden geometry. Opacity zero alone is an exit-animation frame and may leave the old portal readable, causing false caption/disclosure failures on the next audit.
- Final `prepare-form` returned `prepared=true` in 7,194 ms, mostly cover work. Caption `Prueba de gorra de moda`, separate tag `#moda`, AI false, and brand disclosure false were independently verified. These timings are individual samples, not fixed waits or performance guarantees.
- At that point, worker-only `inspect-products` verified current-account/upload prerequisites, opened/read/closed the picker, and observed “暂无数据”; Canvas/service integration was absent. The following read-only audit passed every check except `product_selection`; overall `passed=false` correctly remained. Actual attachment with a stocked account was not tested in that run.
- This pass stopped before final publish/schedule controls: `submit_attempted=false`. No live submit-interception click was tested in this pass. `prepared=true` and `final_submit_blocked=true` do not mean overall audit passed or network blocking was exercised. For preparation-only requests, stop here; use the final-submit guard procedure only for an explicitly requested interception test.

Sanitized evidence: [upload summary](../../../data/ziniao-live-20261020-upload-summary.json), [account selection](../../../data/ziniao-live-20261020-select-account.json), [prepared form](../../../data/ziniao-live-20261020-prepare-form.json), [product inspection](../../../data/ziniao-live-20261020-inspect-products.json), [audit](../../../data/ziniao-live-20261020-audit.json). Preserve completed upload when repairing later stages, revalidate context, and rerun the failed stage plus audit; do not promote target-pinned temporary diagnostics into maintained entrypoints.

## Entry and upload

The active page used for testing is Seller Center's content hub. Distinguish the three controls: the header “在 TikTok 上发布” opens a dropdown; its “发布视频 / 生成视频并排期发布” item opens the upload drawer; the drawer's “在 TikTok 上发布” submits the video. Confirm the intended control by visible text, current bounds, and its parent context. A success dialog can leave the menu item in the DOM while a backdrop covers it; do not click through that overlay.

### Current store and Bridge workflow

- Resolve the store explicitly requested by the current task. The preparation baseline used Yang Rong `27889437798951` / GB; the later product tests used Dongting `27654231906784` / MX. Rediscover and Bridge-match the target after switching; do not reuse another store's draft, account or permission evidence.
- The tested local CLI can resolve/list/open a store and run read-only page JavaScript with `ziniao-cli page exec --store-id <id> --script "..."`. A reused store opened Seller Center at `https://seller.us.tiktokshopglobalselling.com/homepage`; after opening 内容中心, the page was at `/content-hub` and the upload drawer could be opened without selecting a file.
- Check the live tool list with `ziniao-cli zclaw tools`. In the observed runtime, `execute_script` was available, while `page_snapshot` and file upload tools were absent. CLI help exposing `page snapshot` or `page upload` does not mean the Bridge implements `page_snapshot`/`upload_files`; an `Unsupported tool` response means stop and use only supported capabilities.
- On 2026-10-19, the authenticated `GET /api/v1/seller/user/get_info` returned HTTP 200 and business code 0. Seller Center's natural creator-list request returned HTTP 200; replaying its current page-generated request context returned business code 0. A bare request without that context returned business code `98001001`. The response shape exposed the expected top-level seller-list fields, but seller/creator values were not retained.
- The page's naturally observed creator-list and `post/can_post` requests returned HTTP 200. Do not treat HTTP 200 alone as business success or as proof that a selected TikTok account has permission. This pass did not inspect product eligibility or invoke any write endpoint.
- The current Bridge session can verify page URL, DOM text, and resource entries, but it is not a general Network event recorder. Record only host/path/method/status and field names/types; never copy query-string values or signed URLs.
- The EU region uses `seller.eu.tiktokshopglobalselling.com` for the page and upload-token request, with shared APIs observed at `api16-normal-no1a.tiktokshopglobalselling.com`. Include both exact hosts in live guard checks; do not infer upload success from HTTP 200 alone.

Ziniao's store browser exposed a CDP endpoint on one observed run, but it is not exposed in every run. If CDP is needed, enumerate `ziniaobrowser.exe` processes for `--remote-debugging-port`, query each candidate's `/json/list`, and select the target whose URL is the active Seller Center page. Do not use a Ziniao shell, Agent, gateway, or Bridge port as a CDP port by assumption. Do not substitute a separate Chrome CDP session for the Ziniao store session.

For mouse actions, evaluate `innerWidth`, `innerHeight`, and the target element's `getBoundingClientRect()` in the same CDP page target. Before dispatch, require the first/topmost entry from `elementsFromPoint(centerX, centerY)` to be the intended element or its descendant. The target appearing farther down the stack means an overlay intercepted the point; abort and inspect the overlay. A screenshot or a coordinate copied from a different window size is not enough.

Choose the upload input by live state: without a preview, prefer `div[modulename="preview_video_uploader"] input[type=file]`, or `div[modulename="first_uploader"] input[type=file][accept="video/*"]` in the initial drawer. Use `div[uploadtext="更换视频"] input[type=file]` only to replace an existing preview. Multiple inputs can remain in the DOM. A failed/stale drawer must be cleared and inspected before another injection; entering the composer alone is not upload success. Inject once into the verified input using `DOM.setFileInputFiles`, establish selection evidence as above, then confirm media-transfer plus completion-notify and playable-preview evidence. Only then select the marketing account and prepare the remaining form.

The filename appearing in the drawer confirms file selection, not upload completion. Observe the drawer progress plus the current page's upload-token, media-upload, and completion-notify events. Keep logs to method, host, path, status, and field names/types. If progress remains at 1%, first check whether a live guard blocked page initialization POSTs; do not reinject the same file while the current upload is unresolved. Complete media upload and validate the form before arming the final-submit guard.

Before submit-flow testing, normalize Spanish copy to one line: remove literal `\\n` sequences and convert unintended line breaks to spaces. Enter the description in the description field and each hashtag separately in the topic-tag field, pressing Enter to commit it; verify both fields independently.

## Product attachment

### Dongting MX attachment and exact-ID query (2026-10-20, diagnostic tests)

- User requested switching to `东庭（个体全托管）` / `27654231906784`. Bridge/CDP target matching and authenticated user-info HTTP 200/business code 0 were verified. Native `1.mp4` upload completed in 43,598 ms with six successful media POSTs, finished completion notification and playable preview. Current marketing account: `user2274754711546`; picker total: 168 products.
- First attachment selected `1737998097918166487`: native radio checked, confirmation enabled, picker closed, exact ID and full title visible in the composer, and finished `POST /api/v1/seller/video_center/post/add_product/check` returned HTTP 200/business code 0.
- Reopened the attached product's `编辑` picker and tested the search input `搜索商品名称或 ID`: trusted input plus Enter for `0000000000000000000` yielded no rows/“暂无数据”; no confirm action was taken for that result. Querying `1737910742149334487` then returned exactly one row with the exact ID. Search-result waits took approximately 443/449 ms in this sample. Selected that radio and confirmed; composer ID/title and product-check HTTP 200/business code 0 independently matched. A final read-only check found this one attached ID and the playable video.
- Keep product IDs as strings throughout: these 19-digit identifiers exceed JavaScript's safe integer precision. Never choose the first row as a fallback for a missing ID. Wait for the filtered result, match the radio value/exact ID cell, then verify confirmation and composer evidence. The `商品名称` input is a shortened display name (30-character limit in this UI); use the full product ID as the primary identity.
- Both tests stopped before final publish. They exercised local diagnostic scripts against the live UI; maintained worker/service/Canvas integration followed later (see current implementation above). A passing product test alone does not mean the entire publishing form/audit passed.

Evidence: [attachment](../../../data/ziniao-dongting-20261020-product-attachment.json), [ID search including no-match case](../../../data/ziniao-dongting-20261020-product-id-search.json), [final read-only verification](../../../data/ziniao-dongting-20261020-product-final-read.json).

### Historical product observations

The product picker can return eligible products even when another store or creator context previously showed “暂无数据”. The historical MX/Dongting picker had 168 products, including Spanish product titles, MXN prices, and inventory. Selecting one product and confirming it put the product in the draft drawer and ran `/api/v1/seller/video_center/post/add_product/check`. This historical result does not validate current Yang Rong GB product attachment.

An empty picker only means no product was returned for that current store, region, creator, and permission context. If empty, inspect the product-management page permission and the bound creator/region. Do not create, edit, or publish products as part of a video-flow test.

## Final-submit guard

Install and verify a live CDP request guard before any final submit click. Pass the exact Bridge/CDP-matched target ID, store ID, and region; the guard refuses to attach to a different Seller Center page:

```powershell
node skills/ziniao-tiktok-publisher/scripts/arm-submit-guard.cjs <verified-target-id> <verified-store-id> <region>
```

The UI build in the historical MX/Dongting incident returned “Your video has been posted!” after a request to:

```text
POST /api/v1/seller/video_center/pre_gen_video/upload_task/submit
```

This differs from the statically observed route:

```text
POST /api/v1/oec/content/seller/post_video
```

Both paths must be blocked for a non-publishing test. Before clicking submit:

1. Attach a CDP `Fetch.requestPaused` handler at request stage and verify its process remains connected to the correct page target.
2. Block both known submit paths. During the short final-click window, fail closed on any other POST to Seller Center API hosts unless that exact endpoint has been verified as read-only. Continue GETs and already-completed media uploads.
3. Log only method, host, path, field names, and value types. Never log the request body values or query string.
4. Click once. Require the guard to log a blocked request and the page to show a failure/network error. If the page shows success or no blocked request was observed, treat it as a real submission, stop immediately, and inspect status before doing anything else.
5. Do not automatically retry. A missing response may follow a completed publish.

The path allowlist must be rebuilt from the current page's requests and bundle whenever Seller Center changes. A successful `Fetch.enable` call alone does not prove the final route is covered. Verify coverage for every submit route before clicking.

### Fresh GB interception evidence (2026-10-24)

- Verified the exact Ziniao store/CDP target and `FREECREW2025 / GB` Seller Center context before the guarded click. The existing draft filename and marketing account matched; no video re-upload was performed.
- The requested cover was applied and read back through the live worker. The historical full form-preparation route reproduced `selection_unverified` when it tried to inject the same cover a second time. The maintained worker now records a page-bound cover proof and recovers it through read-only audit; this historical run itself remains `passed=false` because no product ID was supplied.
- The final submit guard intercepted `POST /api/v1/seller/video_center/pre_gen_video/upload_task/submit`; the observed request had `trigger_scenario:number`, `vid:string`, `creator_id:string`, `pre_check_task_setting:object`, `submit_video_info:object`, and `entrance:string`. The Seller page displayed “无法提交 / 网络错误”; no success toast appeared. The retry control was not clicked, no schedule was created, and the draft was read back after dismissing the error dialog.
- Current cover UI uses `.content-arco-tabs-header-title` and keeps two image inputs in the dialog. Scope the input to `.content-arco-tabs-content-item-active` and exclude `content-arco-upload-hide`; after a cover is applied, reuse the verified current cover rather than uploading the identical path a second time. See the retained run summary in `data/ziniao-live-submit-guard-20261024.json`.
- The historical run used a process-local upload proof, so a service restart did not restore it. The maintained service now persists only a short-lived hash proof and still requires live drawer/context readback; the historical draft was not re-run after this change.

### Cover evidence and controller auto-recovery hardening (2026-10-24)

- Cover selection now requires the current file-selection event, a decoded crop preview (or a stable same-image preview after that event), and a decoded form image after confirmation. The returned `preview_changed` value reflects the observed crop source rather than assuming it changed. A read-only audit for a requested custom cover must match both the saved current form-source fingerprint and the exact selected local asset hash; an unrelated pre-existing cover can no longer recover a timed-out cover stage. This change has contract coverage only; no fresh live Seller Center cover test was run.
- Empty product configuration means inspect the selected account's picker: attach the first listed product by exact ID when available, skip only a confirmed empty list, and keep an unconfirmed/loading result in automatic readback retry. Confirmed account/permission/product mismatches remain review stops.
- Controller startup retries late Canvas hooks and keeps reconciling restored nodes. When the saved queue becomes visible before the publisher task getter is ready, it leaves the item queued and retries after hydration instead of permanently marking it blocked. Server worker timeouts now outlast the corresponding Canvas stage deadline so the service can finish and return evidence.
- Node contracts, worker contracts, product/submit-guard contracts, and Python router/service tests pass. Canvas browser UI and live Seller Center flow remain unverified for this code update; the live draft should be re-matched to its queued task before any page mutation.

### Guard retest after service restart (2026-10-24)

- The initial live guard script could not find the current Ziniao CDP port because this browser build exposes it as a listener owned by the store's root process, not as `--remote-debugging-port` in the command line. The guard now reuses the worker's per-store CDP discovery and still requires an exact target, region, and Bridge store match.
- Current target `E7595D0D8D5465CE3A0959B9C622354D`, store `27654231906784`, and `FREECREW2025 / GB` were rechecked before arming. The existing draft was `accio_video_efc9fa46c2.mp4`, account `user1616611472833`, caption `TEST`, tag `#TEST`; no upload or resubmission retry was performed.
- Page-level preflight matched the account, video drawer and filename, caption, tag, cover, and both disclosure settings. Product ID was empty; product audit was false. The Seller Center video element had a preview source but was not decoded/ready, so the overall audit did not pass. Separately, the live local-service audit confirmed its in-memory upload proof was absent after restart and kept the video check false. This run proves guarded submission interception only, not a complete controller workflow or a fully passed audit.
- With the guard attached, the two freshly hit-tested UI actions reached `POST /api/v1/seller/video_center/pre_gen_video/upload_task/submit` on `api16-normal-no1a.tiktokshopglobalselling.com`; `Fetch.failRequest` blocked it. The page showed “无法提交 / 网络错误”; no success toast or schedule appeared. The “重试” control was not clicked. After reading the failure dialog, it was safely closed and a final read-only audit again showed the draft fields intact and overall `passed=false`.
- Evidence is in `data/ziniao-live-submit-guard-20261024.json`. Stop the guard process after this check; do not use “重试” to dismiss the error modal.

In the observed GB build, the drawer's first `在 TikTok 上发布` button opens a product-choice modal. Selecting `直接发布而不添加商品` triggers the actual submit request. Treat both as separate UI actions and recompute bounds plus `elementsFromPoint()` immediately before each click. After a guarded failure, the `重试` button repeats the submit; do not use it to dismiss the modal. A non-publishing test passes only with all three signals: `BLOCKED_REQUEST`, a visible page failure, and no publish-success toast. Avoid broad success matching such as `已发布`; static guidance like `已发布过该视频的地区无法选择` is not a publish result.

## Earlier US inspection (2026-10-19)

- The current test store is `杨荣（全托管）` (`27889437798951`), and its Seller Center page is in the US region. The authenticated user-info read returned HTTP 200/business code 0. This confirms the current browser session is authenticated for read-only Seller Center page operations; it does not verify publishing permission for each bound TikTok account.
- The empty “上传带货视频” drawer was opened for inspection. No file was selected; no video was uploaded, no product was selected, and no draft, publish, or schedule request was made in this pass.
- In the earlier 2026-10-19 check, the Bridge supported page JavaScript execution but had no `page_snapshot` or file-upload tool, and the observed Ziniao processes did not expose CDP. This was a runtime observation, not a permanent capability limit; see the later recheck below. Do not confuse the independent BC Chrome endpoint with the Ziniao store session.
- The creator-list endpoint works only with Seller Center's current runtime context. A plain request returned business code `98001001`; do not reuse old-region hosts or persist signed URLs/context values.
- The historical MX/Dongting observations and previous real-publish incident below are retained as historical evidence. They are not proof of the current US store's upload, product, schedule, or submit behavior.

## GB intercepted-flow test (2026-10-20)

- Verified Yang Rong store `27889437798951` against CDP target `5BCA8326EBE939CF08017B3132E860B4`; active page was `seller.eu.tiktokshopglobalselling.com/content-hub?shop_region=GB`. The visible marketing account was `user6122778556057`.
- Uploaded `12.mp4` (about 19.6 MB, 15.4 seconds, 1080x1920, H.264/AAC). Progress moved through 1%, 30.14%, and 98.01%, then completed in about 16 seconds. Sanitized network observations included a successful upload-token GET, successful CDN media-upload POSTs, and a successful `/api/v1/multimedia/upload_completion/notify` response. This is one sample, not a general speed guarantee.
- Entered the one-line test caption `Prueba de gorra de moda` and hashtag `#moda`; AI and branded-content switches both remained off. No product was attached.
- The initial 1% stall happened while the guard was active and had intercepted four page-initialization POSTs. Pausing the guard allowed the upload to progress. Those confirmed read-only paths are now in the guard allowlist and route tests.
- Two guarded submit-flow checks invoked `/api/v1/seller/video_center/pre_gen_video/upload_task/submit`; the guard emitted `BLOCKED_REQUEST` both times and the page showed `无法提交 / 网络错误`, with no success toast. This verified interception, not publication.
- In a follow-up UI-only retest reusing the prepared draft, the first publish click opened the product-choice modal and the direct-publish choice triggered the write. The two clicks took about 10.1 seconds from first click to failure in this single sample. A stale network-error modal initially covered the drawer; `Escape` dismissed it safely, while its `重试` button was deliberately not clicked.
- Efficiency findings: (1) `tools/ziniao_browser_worker.cjs` polls generic page text/loading state for up to 120 seconds and may mistake filename visibility for upload readiness; track a specific upload state and completion signal. (2) Its account validation reads a store-switch label rather than the selected marketing account, so the generic prepare path rejected the known account and required a target-pinned fallback. (3) The guard currently pauses every URL; narrowing Fetch patterns may reduce CDP round-trips, but an attempted live smoke check did not generate a submit request, so the change was reverted pending a reliable integration test. (4) Replace fixed menu sleeps with bounded waits for the drawer/file input. (5) Record per-stage timings and match explicit success UI, not broad `已发布` substrings.

### GB preparation-control recheck (2026-10-20, later pass)

- On Yang Rong GB store `27889437798951`, the marketing-account selector showed one official account and four marketing accounts. The current selected marketing account was `user6122778556057`; this observation does not establish that every listed account can publish.
- The cover control exposed the current/default video frame and an upload-cover entry. This pass only inspected those choices; no custom cover image was selected or uploaded.
- The product selector showed `暂无数据` for this account/context. No product was selected. This is an account/context-specific empty state, not proof that the store has no products in every region or account.
- A new attempt to upload `12.mp4` failed. The upload-token GET returned HTTP 200, but the observed Performance entries contained no CDN media-upload or upload-completion request. The page showed `上传失败`, then the file input was empty. HTTP 200 from the token request alone is not evidence that the video bytes were uploaded. The `重试` control was not clicked. No publish action was performed and no video was published in this pass.
- Do not upload a file again merely to inspect an existing draft: first inspect the current preview and draft state. After an upload failure, pause and read the visible state and network evidence before deciding the next step; do not blindly click `重试` or reinject the same file. If upload completion cannot be established, stop before product selection or any submit flow.

### Historical local workflow hardening (2026-10-20, before latest successful pass)

- The failed upload's root cause remains unconfirmed. The submit guard blocks non-allowlisted Seller Center/API POSTs, so it must be stopped during upload and armed only after upload and form validation. No current-run evidence proves that the guard caused this failure.
- The local worker now refuses to inject a file when the drawer shows an upload failure, an in-progress selection, or any existing preview. A matching filename alone cannot prove that the preview contains the selected local file; inspect and clear the draft before a fresh upload.
- `node tools/ziniao_browser_worker.cjs inspect` reads the current Seller Center page, selected marketing account, and any already-open video drawer without opening the drawer or changing page state. Use it before deciding whether a failed draft is clean enough for a new upload attempt.
- Upload completion now requires a finished 2xx completion-notify request plus a matching filename, an actual video preview, a ready preview state, and no active progress state. A 2xx response received before the request finishes is not enough. The drawer's static “更换视频” control is not evidence of an existing or completed upload. The worker bounds each CDP poll by the remaining timeout and backs off during a long upload.
- CDP discovery scans all detected Ziniao ports and stops if more than one Seller Center page is open, instead of selecting the first matching browser process.
- Upload diagnostics retain only request method, host, path, HTTP status, and a sanitized network error code for token, publish-precheck, media-upload, and completion-notify stages. Never log query strings or request bodies. This diagnostic path has contract coverage but has not yet been exercised in a successful new live upload.
- Account checks read the native marketing-account selector in one Worker invocation. This proves an account ID is listed and selected, not that it has publish permission. Default-cover inspection now reports only that the existing drawer cover was preserved; the UI evidence does not establish that its source is the default video frame. Custom images still require a changed preview and confirmation. Product inspection remains read-only, and it returns only after the picker is confirmed closed; an empty list is specific to the current account/context.
- Mouse clicks use a shared bounded hit-test loop: after each pointer move, re-read the target and its topmost hit point, and click only when the verified coordinates match the current pointer. Stop if an overlay appears, the target changes, or its coordinates keep moving. This covers account, disclosure, and button clicks.
- The Canvas node's video and image extension filters now match the local service's accepted formats, and line breaks plus literal `\\n` markers are normalized to spaces before writing the caption.
- At this stage account enumeration was implemented; current account switching is now live verified in the baseline above. The worker still does not select a product. Product selection requires a later test with an account that has products, including confirmation in the drawer and the product-check request.
- Latest local checks are recorded in the current task handoff. No live upload or publish was performed after the latest code changes.

### Controlled GB upload attempt (2026-10-20, after local hardening)

- Read-only inspection identified the visible UK shop label `Sleek Trend Caps`, selected marketing account `user6122778556057`, and an open composer with no selected file, preview, failure alert, or active upload. The existing test caption and hashtag remained in the form.
- The no-submit guard process count was zero. The source `12.mp4` matched the batch manifest size (19,623,360 bytes) and SHA-256 (`36c8d3507652a60d6d02ee2196805a45656134d2fa68518476adb26b6866724c`).
- The first controlled attempt stopped before file injection because a fixed title overlay covered the account selector's center. A later hit-test found a visible point on the card's lower edge. The next attempt passed the account-selection stage, then timed out before upload completion.
- Sanitized observations: upload-token GET returned HTTP 200; two `/api/v1/seller/video_center/post/can_post` POSTs returned HTTP 200; no CDN media-upload or completion-notify request was observed. These `can_post` checks are preflight requests, not media transfers, and HTTP 200 alone does not establish permission or upload success. No final publish or schedule submission occurred.
- The Ziniao process was no longer discoverable by CDP immediately after the timeout, so the resulting page state could not be inspected. Do not retry until the user reopens the browser and a read-only inspection confirms there is no selected file, preview, failure, or unresolved progress.

### Bridge-assisted UI check (2026-10-20, after browser restart)

- Exact store resolution confirmed `杨荣（全托管）` / `27889437798951`. The live page was `seller.eu.tiktokshopglobalselling.com/content-hub?shop_region=GB`, showing `Sleek Trend Caps` and `英国店铺`.
- No `--remote-debugging-port` was exposed by the active `ziniaobrowser.exe` processes, so the CDP worker could not attach. The live ZClaw tool list included `execute_script` and `click_element`, but no file-upload tool; the `page upload` CLI help alone is not evidence the Bridge implements uploads.
- Through the Bridge, the publish menu and empty “上传带货视频” dialog were opened. The video input had no selected file. The dialog was cancelled and its disappearance was confirmed; the page returned to Content Hub.
- No video was uploaded, and no account, cover, product, publish, or schedule action was performed. Continue with form-level checks only when a supported file-injection path is available. For Bridge scripts, serialize synchronous results with `JSON.stringify` and inspect nested `exceptionDetails`; an outer `ok:true` can still contain a page-script exception.

### First-uploader selector recheck (2026-10-20)

- On the same verified GB store and CDP target, the first upload drawer used `div[modulename="first_uploader"] input[type=file][accept="video/*"]`; the previous worker only recognized the composer's later `div[uploadtext="更换视频"]` input and timed out before file selection. The worker now recognizes both states and verifies the selected filename on that exact input.
- A controlled `12.mp4` selection transitioned into the editor, but Seller Center displayed “上传失败”. Sanitized CDP events included the upload-token GET (HTTP 200) and two `/api/v1/seller/video_center/post/can_post` requests (HTTP 200), with no media-CDN upload or completion-notify request. Treat this attempt as failed; token and precheck HTTP status do not establish media transfer.
- The editor initially selected official account `user2075995717443`. Selecting marketing account `user6122778556057` through its exact visible row succeeded and was verified by reading the selected account back. This proves UI selection only, not permission to publish.
- The cover editor remained on “加载中...” with its Cancel button disabled because no video preview had loaded. A trusted CDP Escape closed the visible modal without confirming/applying a cover. The product selector was not opened, and no product selection, publish, or schedule request occurred.
- Stop after upload failure. Before another attempt, inspect the clean file-input/upload state and gather new evidence; never click the failure dialog's “重试” blindly. On a later run, confirm which account the `can_post` checks refer to before attributing this failure to account permission.

### Historical MX/Dongting run (2026-10-17)

- A local MP4 was injected through CDP and uploaded through Seller Center's native flow.
- A product was selected and appeared in the drawer; the product-check request ran.
- Scheduling controls were not shown in the current drawer. The static bundle's `scheduled_publish_time_ms` field is not evidence this UI can schedule.
- One final click was intended to be blocked, but the guard only covered `post_video`; the page instead called `pre_gen_video/upload_task/submit` and returned “Your video has been posted!”. This was a real successful publish. Do not repeat it. The incident is recorded here so future runs fail closed on the actual route.
- The updated local guard now matches both known routes. It has been armed after the successful publish; no follow-up submission was made.

## Later control-capability recheck (2026-10-19)

- The live Bridge still advertises 20 tools including `execute_script`, DOM queries, clicks, text input and screenshots. It does not advertise `page_snapshot` or file upload; advertised operations other than script execution were not exercised in this recheck.
- Resolving the exact name `杨荣（全托管）` returned store ID `27889437798951`. A Bridge script returned a target ID identical to a page on a CDP port owned by `ziniaobrowser.exe`; this cross-check associates the store with that browser instance without relying on page title or port alone.
- The associated Chrome 150 instance initially exposed port `61150` at the US `/content-hub` page with an existing `input[type=file][accept="video/*"]`. During the check that process disappeared; rediscovery found its replacement on port `51563`. The replacement target ID again matched the Bridge result. These ports are historical observations, not configuration defaults.
- Direct CDP `Runtime.evaluate` with `awaitPromise` and `returnByValue` succeeded on the replacement instance. Its page was then `/profile/bind-account` on `seller.tiktokshopglobalselling.com`, with a visible Mexico shop label. No navigation, clicks, form changes, file injection, uploads or publishing were performed by this recheck.
- Replaying `/api/v1/seller/user/get_info` on the replacement global page returned HTTP 200 with `text/html`, not a JSON business response. This does not verify authentication or publication permission. Re-discover a naturally used authenticated JSON endpoint for the active region before a publishing operation.
- Windows PowerShell/native CLI argument handling can strip embedded quote characters from `--script`; an outer CLI `ok=true` can still contain nested `exceptionDetails`. Check the nested result. For complex expressions, use a UTF-8 expression file through direct CDP, or transmit a trusted expression with character codes. Bridge object results may be remote object handles and async expressions may return a Promise handle; use `JSON.stringify` for a synchronous Bridge result, or direct CDP with `returnByValue`/`awaitPromise`.

Result: page control is available through the verified Ziniao CDP connection; a complete publishing or scheduling run remains a separate validation. Re-resolve the store and rediscover its live port/target after any browser restart.

## Supported browser recovery (2026-10-21)

- `ziniao-cli store open --id 27889437798951 --expected-name "杨荣（全托管）"` started a previously stopped environment and returned `reused:false`. A root `ziniaobrowser.exe` with profile `chrome_27889437798951` appeared as PID `24060`; its listener `56146` answered standard CDP `/json/version` (Chrome `150.0.7871.123`, protocol `1.3`). The worker then discovered the port and returned a read-only connected status.
- The active version did not include `--remote-debugging-port` in the browser command line. Runtime discovery therefore matches the store profile on the root process, enumerates that PID's local listening ports, and validates `/json/version` plus `/json/list` before using a port. Main Ziniao service ports are not assumed to be CDP.
- Calling `store open` for the already-running `27654231906784` environment produced a new root PID (`18704` to `24020`) and changed the running-store set. The response was not treated as proof of simple focus/reuse; compare `reused`, running state, PID, and target after every call. The target page remained a Seller page and was readable, but no draft or form control was touched.
- With both stores open, two Seller pages were found (`/data_center/analysis` and `/homepage`); the worker correctly failed closed with the multiple-page error. A controller must bind `store ID -> root PID -> CDP port -> exact target` before handing a task to a publish node.
- This recovery test performed only process/CDP/page-state reads. It did not switch merchant/country/account, modify a draft, upload media, or publish/schedule.

## Canvas recovery controls (2026-10-21)

- The publisher Canvas node now reads Ziniao environments and opens the selected exact store. Status and every workflow stage carry `store_id`; CDP discovery is scoped to the matching root profile. `/api/tk/ziniao/stores` returned seven environments on the local TK service, and `/store/open` plus store-scoped session/context reads were exercised through an isolated service instance.
- Live recovery of `27889437798951` returned `reused:false`; worker status connected to Seller Center at `/homepage`. The page had no active composer but the native shop name was blank, so `context.ready` was false. The node reports a connected browser with unresolved shop/country context and keeps upload/form stages disabled. It does not navigate or infer the merchant from the Ziniao profile name.
- The isolated Canvas DOM/API fixture covers environment listing and selection, open/recover, store ID propagation through all stages, context readiness, and stale-state invalidation. It performs no Seller Center mutation. Regression output is `data/ziniao-node-ui-recovery-20261021.json` with screenshot `data/ziniao-node-ui-recovery-20261021.png`.

## Scripted upload-first test (2026-10-20)

- A live run of `node tools/ziniao_browser_worker.cjs upload` used `1.mp4` in the verified GB Seller Center session. The upload-token GET and two `post/can_post` prechecks returned HTTP 200/business code 0, but no media-transfer request or upload-completion notification appeared in the captured Network events or page Performance resource list. Seller Center showed “上传失败” about 3.1 seconds after injection; the worker stopped before form preparation.
- The file input no longer held a selected file and no preview was present. After read-only inspection, the failed drawer was closed with a fresh hit-tested close control; a second inspection confirmed no open drawer, file, preview, or progress state. Do not infer a root cause from the token/precheck success, and do not immediately repeat the same upload.
- This run confirmed the Canvas node's prior account-first gate did not match the live UI: the initial upload drawer has no account selector; the account picker appears only in the editor after the upload attempt. The node and SOP now use upload → select account → prepare form → read-only audit, and the account step is gated on confirmed upload.
- A read-only audit against the closed drawer failed closed as expected. The empty drawer is now classified as `not_open`, not `uploading`.
- No publish or scheduling control was clicked and no final submit request was sent. The account, caption, cover, product, and disclosure stages were not tested in this failed-upload run.

## Historical upload-input selector drift (2026-10-20, before latest successful pass)

- Rechecked the GB Seller Center drawer with the verified Ziniao store. The test file `12.mp4` remained accessible at its approved batch path and matched the recorded size and SHA-256.
- The first controlled `prepare` run timed out after 90 seconds. Sanitized CDP events showed an upload-token GET and two `post/can_post` prechecks, all HTTP 200, but no media-CDN upload or completion notification. The file input and preview were empty afterward; the run stopped before account selection, caption, cover, product, or submit actions.
- A later DOM inspection found two hidden `video/*` inputs in the editor: the primary `div[modulename="preview_video_uploader"]` input and the footer `div[uploadtext="更换视频"]` replacement input. The previous worker preferred the replacement input whenever both existed. The worker now prefers the primary uploader when there is no preview and uses the replacement input only after a preview exists.
- Worker diagnostics now retain immediate file-selection visibility, sanitized upload-token/precheck business codes, and token-field presence without storing token values. Contract tests passed. This selector correction has not yet been validated by a fresh live upload.
- The latest drawer still showed a failure state and a `重试` button, with no file or preview. Escape did not clear the state. Do not click `重试` or inject again until a read-only inspection confirms the failed drawer has been cleared. No publish or schedule request occurred in these attempts.

## Full controller run and product-stage fallback (2026-10-23)

- A real Canvas page run on the active MX Seller Center executed the task-node-to-controller path. Environment `27654231906784` resolved to `Designer Cap Vanes .Drops / MX`; the task node loaded four marketing accounts and selected `user1347135080771`.
- The controller called upload, account selection, form preparation, and read-only audit in order. The final queue state was `prepared_no_product`: account, video, copy, tags, cover, and disclosure checks passed; the optional product check failed only because no product ID was configured. No publish or schedule control was clicked.
- A follow-up live read-only product inspection returned `empty_for_current_context`, `count=0`, `selector_opened=true`, and `selection_changed=false` for that account/context. This is an account-context inventory result, not evidence for other accounts.
- Product inspection now accepts the same short-lived service upload proof used by the form/audit stages when Seller Center has recreated the player and `preview_ready=false` but the matching filename, preview, idle state, and current account remain present. It still fails closed on filename/account/preview mismatch.

## Recovery and efficiency update (2026-10-25)

- The controller now defaults to debug mode and automatic queue execution. Opening the Canvas schedules restored queued work through the node render hook and a low-frequency watchdog; late publisher scripts remain pending until their task snapshot is available. Normal mode is still a separate persisted switch and is the only mode allowed to call `/submit` after a fresh audit.
- A form-stage timeout no longer implies that a cover must be injected again. The worker records a 30-minute page proof keyed by store ID, expected context, marketing account, video filename, local cover SHA-256 and applied form fingerprint. A later `/audit` can recover the form stage only when every key and the live form image match; otherwise the worker fails closed and may perform a fresh cover operation.
- Completed upload proof is now persisted as short-lived SHA-256 metadata in `data/ziniao-publish-jobs/upload-proofs.json`. It contains no media, cookies, tokens, signed URLs or request headers. A restarted service can use it only when the current worker readback still matches the exact store/context/video and the drawer is safe to reuse. Expired or changed-file proofs are ignored.
- Optional product behavior is unchanged and explicit: inspect the current account inventory, attach an exact 19-digit product when available, and skip only after a stable completed empty result. Unknown/loading/mismatched states stay retryable. These recovery changes passed isolated worker, Canvas controller and Python service tests; a fresh live cover run on the current draft remains pending.
- The main local service on port 3010 was restarted after this server-side fix, then the complete Canvas controller flow was rerun there. The retained run report and screenshot are `data/ziniao-live-canvas-run-20261023-final.json` and the matching PNG.
