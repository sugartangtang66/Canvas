# 复制/粘贴工作流 — 扩展报告

- 日期：2026-09-01
- 修改文件（唯一）：`F:\代码&工具\Canvas\Infinite-Canvas-ext.feng\static\canvas-ext-workflow.js`
- 其他文件：未改动
- 风格约束：IIFE + 幂等守卫 `window.__fengWorkflowInstalled` + `.feng-wf-*` 前缀，全部保持

## 1. 新增按钮清单（工具栏 #quickToolbar，均为 `<i>` 图标 + `<span>` 文字，避开官方窄屏 span 隐藏规则）

| 按钮 ID | 位置 | 图标 | title | 行为 |
|---|---|---|---|---|
| `#fengWfCopyBtn` | 紧邻 ★ 收藏按钮之后 | ⧉（U+29C9，`<i class="feng-wf-ico">`） | 复制选中工作流 | 收集选中节点 → 组装剪贴板 → 写 localStorage → 提示 |
| `#fengWfPasteBtn` | 紧邻「插入收藏」按钮之前 | ⧉↘（U+29C9 + U+2198，`<i class="feng-wf-ico feng-wf-ico--insert">`） | 粘贴工作流 | 读剪贴板 → 弹窗确认 → 通用插入 → reload |

按钮注入顺序：收藏(`#fengWfSaveBtn`) → **复制(`#fengWfCopyBtn`)** → **粘贴(`#fengWfPasteBtn`)** → 插入收藏(`#fengWfInsertBtn`)，满足「复制紧邻收藏、粘贴紧邻插入收藏」。

## 2. 新增函数清单

| 函数 | 作用 |
|---|---|
| `collectSelectedWorkflow(actionLabel)` | 抽取自 `saveWorkflow` 的公共收集逻辑：先 `window.saveCanvas()` 同步保存 + sleep(300) 确保落盘，再 `GET /api/canvases/{id}`，按 `#nodes .node.selected` 的 `dataset.id` 过滤节点与「from/to 都在选中集」的内部连线，返回 `{nodes, connections, title}`；未选中时提示「请先选中要[收藏/复制]的节点」 |
| `copyWorkflow()` | 复制入口：调 `collectSelectedWorkflow('复制')` → 组装 `{nodes, connections, saved_at, node_count, conn_count}` → `localStorage.setItem('feng_wf_clipboard', JSON.stringify(clip))` → toast「已复制 N 个节点 / M 条连线，可到任意项目画布粘贴」；localStorage 写入失败时提示「复制失败：无法写入本地剪贴板」 |
| `readClipboard()` | 读剪贴板并容错：`JSON.parse` 失败或结构不合法（非 object / nodes 或 connections 非数组）→ 自动清空剪贴板并返回 null |
| `openPasteModal()` | 粘贴入口：`readClipboard()` 为空 → toast「剪贴板为空，请先复制工作流」；有内容 → `.feng-wf-modal` 弹窗显示「N 个节点 / M 条连线（复制于 HH:MM）」（`fmtClock` 24 小时制）→ 确认后调 `insertWorkflowIntoCanvas(clip.nodes, clip.connections, '剪贴板粘贴')`，失败恢复按钮并 toast |
| `fmtClock(ts)` | 时间戳 → `HH:MM`（兼容秒级时间戳 ×1000） |
| `insertWorkflowIntoCanvas(nodes, connections, wfName)` | **通用插入核心（本次重构产物）**：深拷贝 → idMap 重映射（新 id 保留原前缀、`group/promptGroup.items` 与 `generator` 类节点 `.inputs` 全部走 idMap、未映射引用丢弃）→ `insertionOffset` 平移到视口中心（拿不到视口时 +200,+200）→ 合并进 `canvas.nodes/connections` → `PUT /api/canvases/{id}`（回传 `settings`、`base_updated_at`、`logs`、`viewport`；409 提示刷新）→ toast + 600ms 后 `location.reload()` |

## 3. 重构/修改清单

| 原函数 | 变更 |
|---|---|
| `saveWorkflow()` | 选中收集逻辑抽到 `collectSelectedWorkflow('收藏')`，其余（命名弹窗 → POST /api/custom/feng/workflows）不变；`defaultName` 改用返回的 `picked.title`（原 `canvas.title` 已不在作用域，已修复） |
| `insertWorkflow(wfId)` | 瘦身为薄封装：只负责 `GET /api/custom/feng/workflows/{id}` 取收藏，然后调用 `insertWorkflowIntoCanvas(wf.nodes, wf.connections, wf.name)`；原深拷贝/重映射/平移/PUT/reload 全部移入通用函数 |
| `mountToolbarButtons()` | 幂等守卫扩展为 4 个按钮都存在才跳过；新增复制/粘贴按钮 |
| 头部注释 | 更新为 4 按钮说明 + 复制/粘贴与插入收藏共用通用插入函数的说明 |

## 4. localStorage 键名

- 键名：`feng_wf_clipboard`
- 结构：`{"nodes":[...], "connections":[...], "saved_at":<ms 时间戳>, "node_count":N, "conn_count":M}`
- 范围：同浏览器所有画布/项目共享，纯前端、无后端存储

## 5. 容错与提示文案

- 未选中节点复制 → toast「请先选中要复制的节点」
- 剪贴板为空/损坏 → 清空剪贴板 + toast「剪贴板为空，请先复制工作流」
- 粘贴确认弹窗 → 显示「N 个节点 / M 条连线（复制于 HH:MM）」
- 粘贴失败（画布 409 / 保存失败）→ 按钮恢复可点 + toast 错误原因

## 6. node --check 语法检查

```
node --check static\canvas-ext-workflow.js
```

结果：**通过（无输出，退出码 0）**。文件共 687 行。
