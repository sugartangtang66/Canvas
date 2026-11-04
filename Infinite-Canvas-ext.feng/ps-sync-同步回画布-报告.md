# 章 1：PS 半自动「同步回画布」实现报告

## 目标（已确认的半自动语义）
PS 里保存后，回到画布点「同步回画布」→ 使用本次 PS 打开记录的本机路径（或用户手动选择的
已保存图片）上传/落盘 → 替换原画布节点图片。**不做任何 watcher，不监听 PS 是否保存。**

## 链路
```
弹窗「PS 编辑」→ POST /api/custom/feng/ps-open
    → 返回 canvas_id / node_id / local_path（前端 sessionStorage + 后端 data/ps_open_records.json）
PS 里保存
弹窗「同步回画布」→ GET /api/custom/feng/ps-open/records?canvasId&nodeId（无缓存时）
    → POST /api/custom/feng/ps-sync (multipart: canvasId/nodeId/oldUrl + localPath | file)
        → 复制/保存到画布可访问存储目录（官方 assets/input，走上游 output_path_for/'input'）
        → 读画布 JSON，替换节点旧地址（node.url / node.images[].url / node.generatedOutputs[]）
        → 上游 save_canvas 落盘 + WebSocket 广播（与官方 PUT /api/canvases/{id} 一致）
    → 前端刷新本地 nodes + 灯箱/图片编辑弹窗预览 + render/scheduleSave + 清晰提示
```
浏览器无法把本机路径当文件上传，所以「优先用记录路径（后端读取，白名单校验）」，
路径不可用/无记录时弹 file input 让用户选择 PS 保存的文件。

## 改动文件
| 文件 | 类型 | 说明 |
| --- | --- | --- |
| `feng_services/ps_open_service.py` | 改 | 新增 `canvas_id` 入参、响应 `canvas_id/node_id/local_path/at_ms`；记录持久化到 `data/ps_open_records.json`；新增 `records()/find_record()/recorded_local_paths()`；失效（文件已不存在）记录自动清理 |
| `feng_routers/ps_open_ext.py` | 改 | 请求体支持 `canvasId`；新增 `GET /api/custom/feng/ps-open/records` |
| `feng_services/ps_sync_service.py` | 新增 | 同步核心：路径白名单（data/ps-open + 任务记录路径）、文件头校验、落盘、节点替换、幂等、记录 |
| `feng_routers/ps_sync_ext.py` | 新增 | `POST /api/custom/feng/ps-sync`（multipart）、`POST /local-path`（JSON）、`GET /records`、`GET /status` |
| `static/canvas-ext-ps-edit.js` | 改 | ps-open 记录 canvas/node/local_path；两个弹窗新增「同步回画布」按钮 + 同步/回退/刷新/幂等逻辑 |
| `ext_bootstrap.py` | 改 | 注册 ps-sync 路由（官方与同事插件零改动） |
| `tests/selftest_ps_sync.py` | 新增 | 后端自测 66 项 |
| `tests/selftest_ps_sync_frontend.js` | 新增 | 前端自测 40 项（Node + 最小 DOM 垫片，无浏览器/无网络） |

数据文件（运行期产生）：`data/ps_open_records.json`、`data/ps_sync_records.json`；
同步产物落在官方 `Infinite-Canvas/assets/input/ps_sync_*.png`（与 AI 参考图同目录，
画布渲染 / `/api/media-preview` 缩略图 / 下载导出链路天然兼容）。

## 安全约束
- 本机路径：必须绝对路径、无 `..`、非符号链接、真实存在、图片扩展名 + 文件头校验、
  大小 ≤ 128MB（复用 ps-open 上限），且 **只允许 `data/ps-open` 目录内 或 该画布/节点
  ps-open 记录过的路径**；其余一律 `403 path_rejected`。
- 上传字节：图片魔数校验，任意文件（含伪装 `.png` 的文本）拒绝写入画布存储目录。
- 画布 ID 收紧到 `[A-Za-z0-9_-]{1,64}`；节点必须存在于该画布，`oldUrl` 不匹配时
  `409 no_target_url`，并把已复制的文件回滚删除（不留垃圾）。
- 只新增 feng 自己的 router/service，未改官方 `main.py` / `canvas.js` / `canvas.html`
  与同事 `Infinite-Canvas-ext`。

## 幂等
- 本机路径：指纹 = 真实路径 + 大小 + mtime；上传：指纹 = 内容 sha1。
- 同指纹 + 画布节点仍是那次同步结果 → 直接返回原地址（`idempotent=true`），
  不重复复制文件、不重复写盘；前端提示「已经同步过」。
- PS 再次另存（mtime/内容变化）→ 产生新版本，旧文件保留（旧节点引用不断链）。

## 测试结果（未触发任何付费 API）
- `Infinite-Canvas\python\python.exe -m py_compile` 全部通过（ext_bootstrap / ps_open_service /
  ps_sync_service / ps_open_ext / ps_sync_ext / 两个自测）。
- `node --check` 通过（canvas-ext-ps-edit.js、自测脚本）。
- `python tests/selftest_ps_sync.py` → **PASS=66 FAIL=0**（连续两次全绿，清理干净、无残留）。
- `python tests/selftest_ps_open.py` → **PASS=26 FAIL=0**（旧功能无回归）。
- `node tests/selftest_ps_sync_frontend.js` → **PASS=40 FAIL=0**。
- 真实入口集成（`import ext_bootstrap` + TestClient）：路由已注册
  （ps-open、ps-open/records、ps-open/status、ps-sync、ps-sync/local-path、ps-sync/records、
  ps-sync/status）；`/static/canvas.html` 仍注入 `canvas-ext-ps-edit.js`；两个 status 接口 200。
- 未执行 `git commit`。

## 已知限制
1. 半自动：必须人工在 PS 里保存并回到画布点按钮；不监听 PS 保存（按要求不做 watcher）。
2. 浏览器不能直接上传本机路径，路径由后端读取 → 仅当文件仍在 `data/ps-open`（或记录路径）
   且存在时可用；被 ps-open 的 40 个/24h 清理策略清掉后需手动选文件。
3. 替换依据是 `oldUrl` 字符串相等：若画布当前状态与弹窗里显示的地址不一致
   （例如别处已改过该图），会返回 `no_target_url`，需刷新画布后重试。
4. 同步产物写在官方 `assets/input/`（画布可直接访问，故选择该目录），不再额外删除旧版本；
   如需清理可自行删除 `ps_sync_*.png`。
5. 同一画布并发多标签页编辑时，后端直接改 JSON + 广播，前端随后 `scheduleSave` 会走官方
   409 冲突重试收敛；极端并发下仍可能出现一次「以本地状态为准」的覆盖（与官方保存语义一致）。
6. 需要重启后端（`start-with-ext.bat` / `combined_bootstrap`）才能加载新路由与新脚本。
