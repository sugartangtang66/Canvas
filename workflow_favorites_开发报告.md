# 收藏工作流功能 — 后端开发报告

## 1. 交付文件（仅新增，未修改任何其他文件）

| 文件 | 说明 |
|---|---|
| `Infinite-Canvas-ext.feng/feng_services/workflow_favorites_service.py` | 服务层：存储/读取/清洗/删除 |
| `Infinite-Canvas-ext.feng/feng_routers/workflow_favorites_ext.py` | API 路由层：4 个端点 |

存储文件：`Infinite-Canvas-ext.feng/data/favorite-workflows.json`（首次保存时由 `atomic_write_json` 自动创建目录，格式 `{"version": 1, "items": [...]}`）。

## 2. 函数清单

### workflow_favorites_service.py

| 函数 | 说明 |
|---|---|
| `now_ms() -> int` | 当前毫秒时间戳 |
| `_snapshot_locked() -> dict` | 锁内构建可序列化快照（items 按 created_at 倒序） |
| `_write_locked() -> None` | 原子写回存储文件（`atomic_write_json`） |
| `initialize() -> None` | 从磁盘加载；幂等（`_LOADED` 防重入）；由 bootstrap 调用，模块加载时不自动执行 |
| `list_workflows() -> list[dict]` | 返回概要列表（id/name/created_at/nodes_count/connections_count），**不含** nodes/connections 大字段，新→旧排序 |
| `get_workflow(workflow_id) -> dict \| None` | 返回完整 item（含 nodes/connections），深拷贝；不存在返回 None |
| `_clean_node(node) -> dict` | 深拷贝 + 删除运行态键 |
| `save_workflow(name, nodes, connections) -> dict` | 保存：name strip（空→"未命名工作流"）；id=`wf_<毫秒>`（冲突加 `uuid` 随机后缀）；nodes 深拷贝并清洗运行态键；connections 深拷贝；原子写回；返回深拷贝 item |
| `delete_workflow(workflow_id) -> bool` | 删除；存在并删除返回 True，否则 False |

关键常量：
- `EXT_ROOT` = 项目根（`Infinite-Canvas-ext.feng`，与 video_clip_service 同款写法）
- `STORE_PATH` = `EXT_ROOT/data/favorite-workflows.json`
- `DROP_NODE_KEYS`（frozenset，硬编码，对应同事 `CANVAS_DUPLICATE_DROP_NODE_KEYS`）：`running / runStatus / runError / runStartedAt / runFinishedAt / runElapsedMs / pending / queued / jimengPending / pendingTasks / _pending / _cascadeIdx / _cascadeFailed / _activeLoopCtx / _selectAfterRunId / _runMetaTargetId / canvasTaskId / canvasTaskStatus / taskId / task_id / submitId / submit_id / requestId / request_id / promptId / prompt_id / queueInfo / error / error_msg / lastRun / lastResult / lastOutputs / lastError / recoverTaskId / querying / imageComparisons`
  - **保留**：images / generatedOutputs / inputs / url / text / settings 等全部用户内容（冒烟测试已断言验证）
- `_LOCK = threading.RLock()` 保护所有读写（读用 `with _LOCK` 共享，写锁内原子落盘）

### workflow_favorites_ext.py

| 端点 | 请求 | 响应 |
|---|---|---|
| `GET /api/custom/feng/workflows` | - | `{"workflows": [概要列表]}` |
| `GET /api/custom/feng/workflows/{workflow_id}` | - | `{"workflow": 完整item}`；不存在时 `{"workflow": null}` |
| `POST /api/custom/feng/workflows` | body：`WorkflowSaveRequest`（name: Optional[str]=None, nodes: List[dict], connections: List[dict]） | `200` → `{"workflow": item}`（同步保存） |
| `DELETE /api/custom/feng/workflows/{workflow_id}` | - | `{"ok": true/false}` |

- `APIRouter(prefix="/api/custom/feng/workflows", tags=["feng-workflows"])`，`from feng_services import workflow_favorites_service`（模块前缀规范同 video_clip_ext）
- pydantic `BaseModel`：`WorkflowSaveRequest`，list 字段带 `default_factory=list`

## 3. 检查结果

**py_compile**（`F:\代码&工具\Canvas\Infinite-Canvas\python\python.exe -m py_compile`，两个文件一次编译）：

```
EXIT=0  （通过，无语法错误）
```

**冒烟测试**（临时存储路径，未触碰真实 data 目录；脚本运行后已删除）：

```
ALL_OK / EXIT=0
```

断言覆盖：
- initialize 幂等、初始空列表
- name strip 与缺省名「未命名工作流」
- id 前缀 `wf_`、时间戳毫秒
- 运行态键删除（running/runStatus/canvasTaskId/taskId/promptId/queueInfo 等）+ 用户内容保留（images/settings/generatedOutputs/text）
- list 概要不含 nodes 大字段、counts 正确
- get 返回完整 item
- delete 存在→True / 不存在→False
- 深拷贝独立性（改返回对象不影响存储）
- 落盘后重新 initialize 可恢复

## 4. 备注

- 未修改 `ext_bootstrap.py`（按要求禁止改其他文件）；接入时需在 bootstrap 中追加：`from feng_services import workflow_favorites_service` + `workflow_favorites_service.initialize()`，以及 `from feng_routers.workflow_favorites_ext import router` + `app.include_router(...)`（本次交付不含此改动）。
- 存储文件 `data/favorite-workflows.json` 由运行时首次保存自动创建，本次开发未在真实数据目录留下任何文件。
