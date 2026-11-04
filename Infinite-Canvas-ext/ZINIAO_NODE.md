# Ziniao TikTok Node

The Canvas nodes are `tkZiniaoManualPublish` (TikTok 紫鸟手工任务节点) and
`tkZiniaoControl` (总控节点). Legacy `tkZiniaoPublish` nodes migrate to the
manual task node when a saved Canvas is opened. The publisher stores settings in
`node.tkZiniaoManualPublish` and uses separate `ziniao`-prefixed assets, API routes,
jobs, and a browser worker. The existing `tkPublish` BC node remains separate.

The task node exposes an output port with a `tk-ziniao-task/v1` snapshot. Connect
one or more task nodes to the controller input. `加载` reuses a running Ziniao
environment or starts it when stopped, then reads the current Seller Center
shop/country and candidate lists through authenticated read-only page APIs.
Marketing-account options are read only when a video editor is already open;
loading does not open a publishing drawer solely to enumerate accounts.
`提交到总控` validates the
task and adds its snapshot directly to the controller queue. The controller
serially runs upload, account selection, form preparation, optional exact
product attachment, and read-only audit. Debug mode blocks final submit, waits
15 seconds, then closes only the current Seller Center upload drawer so the next
task can run. Normal mode submits only after the live audit passes. The Canvas task nodes can
carry an optional `scheduled_at` time (stored as an ISO-8601 value with the
Asia/Shanghai offset); the controller waits for future tasks and starts overdue
tasks immediately. This is a Canvas-side start-time control. It does not change
the Ziniao worker or create a Seller Center native schedule.

Video duplicates are checked globally by SHA-256 across local task history,
including videos referenced by previously saved Canvas queues. A repeated video
opens a confirmation with `仍然提交` and `取消`; accepted repeats are recorded
again. Queue rows do not show duplicate warnings. Captions may repeat. Hashtags
must be separated by spaces, start with `#`, and contain no internal spaces,
for example `#a #baseballcap`.

The node lists Ziniao environments through the supported Ziniao CLI and can
open or recover an exact store by ID/name. Every CDP lookup and workflow stage
is scoped to that store ID; its profile process and local listeners are checked
before accepting a Seller Center target. A connected browser is shown separately
from a ready native shop/country context, so publishing controls stay disabled
until the seller header is verified. Shop and country controls are arranged in
compact rows; changing a shop refreshes country choices and account context.
The initial upload drawer has no account selector; the controller uploads the
video first, then selects the configured account and fills the form.
When a task starts, the controller confirms Seller Center is at `/content-hub`
before reading the publishing context. It preserves an existing upload drawer
instead of navigating away from an open draft.

Task nodes do not submit directly. In normal controller mode, the controller
calls the final submit stage only after the live read-only audit passes; the
worker repeats its own audit immediately before the click. Debug mode stops
before that stage, then closes the upload drawer after 15 seconds. An uncertain
submit result keeps the task stopped for manual review. When a 19-digit product ID is configured, the controller opens
the picker only for that exact ID and requires native product-check HTTP
200/business code 0 plus composer ID/title readback. An existing exact
attachment is reused without claiming a fresh eligibility check. Unknown IDs
stop without selecting a fallback. Without a product ID, the controller skips
the picker and attachment stage entirely and records the optional product step
as skipped during the audit.
The read-only audit compares the attached product ID with the requested ID;
missing or ambiguous evidence fails the product check.
The task node accepts an optional `scheduled_at` value and the controller owns
the start-time decision: future tasks remain queued, while due and overdue
tasks run immediately. This is deliberately a Canvas-side control; the
Ziniao worker does not create or edit a native Seller Center schedule.

The controller queue shows the shop, account, country and planned start time
without putting the full caption in every row. The `预览` action opens a
two-column task view: video and cover are stacked on the left, and the planned
time, shop/account/product context and publishing copy are shown on the right.

The local API surface is:

```text
GET  /api/tk/ziniao/stores
POST /api/tk/ziniao/store/open
POST /api/tk/ziniao/navigate-publish
POST /api/tk/ziniao/video-history
POST /api/tk/ziniao/debug-cleanup
GET  /api/tk/ziniao/session/status?store_id=<id>
GET  /api/tk/ziniao/context?store_id=<id>
POST /api/tk/ziniao/list-shops
POST /api/tk/ziniao/list-countries
POST /api/tk/ziniao/switch-shop
POST /api/tk/ziniao/switch-country
GET  /api/tk/ziniao/accounts?store_id=<id>
POST /api/tk/ziniao/media
POST /api/tk/ziniao/select-account
POST /api/tk/ziniao/upload
POST /api/tk/ziniao/upload-status
POST /api/tk/ziniao/prepare-form
POST /api/tk/ziniao/inspect-products
POST /api/tk/ziniao/select-product
POST /api/tk/ziniao/audit
POST /api/tk/ziniao/prepare
GET  /api/tk/ziniao/jobs/{job_id}
```

`upload-status` is read-only and checks the exact task video in the active
Seller Center drawer. Stage request timeouts leave the Canvas queue item active;
the controller reads the result before retrying, waits when an upload is still
running or uncertain, and only permits another injection after a clean drawer
is confirmed. The persisted active item is rechecked after a Canvas reload.

Changing the product ID invalidates product/audit results; account changes
invalidate account/form/product/audit while preserving confirmed upload.
Changing the video or store context invalidates the entire workflow. Stale
hashtags are replaced, and requested copy is restored after native product
confirmation, which can reset tags. A changed browser draft stops mutation.
Initial empty inventory placeholders are not accepted as confirmed emptiness.

Native context selection is implemented in `tools/ziniao_context.cjs`, called
by the worker, serialized service, guarded routes, and the existing node.
The upper-right native merchant differs from the Ziniao browser profile.
Current context and shop/country candidates are read through authenticated,
read-only Seller Center APIs without opening native menus. Marketing accounts
are read only when an editor is already open. Switches require `expected_context` plus exact
`shop_name` or uppercase two-letter `country_code`. The fingerprint covers
CDP target, allowlisted origin, native merchant, and country. All node stages
forward it; legacy callers may omit it for compatibility. Legacy job hashes
include it to prevent reuse across contexts. Service cache publication and
switch invalidation share the worker lock.

Shop/country lists use `/api/v3/seller/common/get` and
`/api/v1/seller/workbench/get_all_sellers` inside the authenticated Seller page,
so list reads do not open native menus and remain safe with a composer present.
`POST /switch-shop` and `/switch-country` still use verified native selection.
Only unique, enabled exact options can be selected. Changed/unconfirmed switches clear account,
product, and all workflow evidence. A bounded switch failure requires reread.

## Manual task node

`tkZiniaoManualPublish` is the fallback task node for workflows where automatic
Seller Center context loading is temporarily unreliable. It keeps the video,
cover, caption, hashtags, product ID, disclosure flags, task snapshot and
controller workflow, but the operator types the Seller Center shop name, a
two-letter country code, and the TikTok marketing account (`user` plus digits).
The Ziniao browser environment is still selected from the loaded environment
list because the controller must bind the task to an exact `store_id` when it
starts or recovers a browser profile. The node does not claim that typed values
exist or have permission; the controller rechecks them in the active page.

The old automatic node files are preserved in
`backups/ziniao-nodes-before-manual-20261023/`. Both task node types remain
supported by `tkZiniaoControl`, so existing canvases continue to use the old
node while new tasks can use the manual node.

Run local regression checks with:

```powershell
node tools/ziniao_contract.test.cjs
node tools/ziniao_product.test.cjs
node tools/ziniao_submit_guard.test.cjs
node tools/ziniao_manual_node_contract.test.cjs
node tools/ziniao_control_node_contract.test.cjs
node tools/ziniao_startup_browser_contract.test.cjs
node tools/ziniao_status_contract_test.cjs
python -m unittest tools/ziniao_service_stages_test.py tools/ziniao_routes_test.py
```

For isolated browser regressions, set `ZINIAO_TEST_CDP` to a separate test
Chrome endpoint, then run `node tools/ziniao_caption_browser_test.cjs` and
`node tools/ziniao_canvas_browser_test.cjs` (Canvas server on port 3010).
The Canvas test creates/deletes its own temporary canvas and mocks Ziniao API
responses; it never operates Seller Center. Actual Canvas rendering and
workflow routing passed on 2026-10-20. The mocked-CDP cold-start navigation
contract passes. A stopped test Ziniao environment opened to Seller Center's
login page, so authenticated real-page navigation was not exercised there.
Earlier live worker/HTTP tests verified
exact product selection, but the final whole-form live rerun was stopped when
the draft changed. The user chose to preserve that draft; no publication occurred.

2026-10-21 context regressions:

```powershell
# Use an existing, verified CDP endpoint; each test owns a new disposable tab.
$env:ZINIAO_TEST_CDP='http://127.0.0.1:<runtime-port>'
node tools/ziniao_context_browser_test.cjs
# If the browser cannot access the local Canvas app, test the node in isolation:
$env:ZINIAO_UI_FIXTURE='1'
node tools/ziniao_canvas_browser_test.cjs
```

Context DOM tests exercise trusted clicks, exact names, disabled options,
stale context, draft preservation and reuse without Seller requests. The node
test uses mocked API responses and checks every stage's context plus state
invalidation. Its optional fixture mode uses a minimal Canvas host, not the
full app. This run used that mode because Ziniao blocked the local app URL.
Evidence: `data/ziniao-node-ui-20261021.json`. Live native shop/country reads and
HTTP context checks succeeded; actual cross-merchant/country navigation is
still untested while the user's existing draft is preserved.
