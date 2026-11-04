# canvas-ext-multicopy.js 实现报告

- **任务**：经典画布（`/static/canvas.html`）多选时 Alt+左键拖拽 = 复制**全部选中**节点并整体拖动
- **修改文件（唯一）**：`F:\代码&工具\Canvas\Infinite-Canvas-ext.feng\static\canvas-ext-multicopy.js`（新增，118 行）
- **未修改**：官方 `Infinite-Canvas/` 全部文件、同组其余 `canvas-ext-*.js`、`ext_bootstrap.py` 等（均只读调研）

---

## 1. 问题背景

官方 `startNodeDrag`（canvas.js L15097-15136）的 Alt 分支（L15103-15114）：
`duplicateNodesForAltDrag(node, e.shiftKey)` 只复制**被拖的单节点**，随后 `selected.clear()` 只保留这一个副本 —— 多选状态下 Alt+拖拽会把之前的多选清掉，且只复制单个节点。

## 2. 方案：包装官方 startNodeDrag

- 保存 `origStartNodeDrag = window.startNodeDrag`，替换 `window.startNodeDrag = function(e, node){...}`。
- **生效机理**（已调研确认）：
  - canvas.js 是普通 script（canvas.html L357），顶层函数声明挂 `window`；
  - 节点 handler（L6194/6298/6333/6350）以裸标识符 `startNodeDrag(e, node)` 调用，标识符经作用域链解析到全局对象属性 → 替换后立即走新实现；
  - `nodes/selected/connections` 是顶层 `let`（L354/355/377），属全局词法环境绑定，本脚本（同为 classic script）可裸标识符直接访问。
- 本文件为 IIFE + `window.__fengMultiCopyInstalled` 幂等守卫，仅当 `location.pathname` 含 `"canvas.html"` 时激活；官方函数/变量缺失时 try/catch 降级为官方原行为。

## 3. 多选复制逻辑（multiCopyDrag）

仅在 `e.button === 0 && e.altKey && selected.size > 1 && selected.has(node.id)` 时进入：

| 步骤 | 实现 | 参照范式 |
|---|---|---|
| 1) 深拷贝全部选中节点 | `[...selected]` → `nodes.find` → 逐个 `cloneNode(n, 0, 0)`，建 `idMap`（旧 id→新 id） | `pasteNodes` L14850-14851 |
| 2) 组 items 重映射 | `group/promptGroup` 副本的 `items` 按 `idMap` 重映射（`idMap.get(id) \|\| id` 兜底） | `pasteNodes` L14852-14855 |
| 3) 内部连接重映射 | `connections` 中 `from & to` 都在选中集的，`{...c, id:uid('c'), from:idMap.get(...), to:idMap.get(...)}` 后 `push` | `pasteNodes` L14856-14860 |
| 4) 选中收尾 | `nodes.push(...copies)`、`connections.push(...newConns)`、`selected.clear()` 后全选副本 | `pasteNodes` L14859-14862 |
| 5) 交还官方拖动 | 找 `grabbedCopy = idMap.get(node.id)`，合成事件调 `origStartNodeDrag({...altKey:false, shiftKey:false}, grabbedCopy)` → 官方 L15128-15132「多选整体移动」分支自动把全部副本收进 `dragNode.children` 一起拖 | 官方 L15127-15132 + `onNodeDrag` L15137-15161 |

**合成事件细节**：`Object.create(e)` 保留真实事件的原型方法（`preventDefault`/`stopPropagation`）与 `clientX/clientY/button/target` 等属性，仅覆盖两个按键标志：
- `altKey:false` —— 避免官方分支二次复制；
- `shiftKey:false` —— 防止 Alt+Shift 场景被 `startKnifeDrag`（要求 `shiftKey && !altKey`，L15737）劫持进刀片模式；Alt+Shift 官方语义为「复制+保留连接」，本实现始终保留内部连接，语义已覆盖。

## 4. 收尾调用（参照 pasteNodes 尾部）

- `pushUndo()` —— 放在**合入数据之前**，快照为复制前状态，undo 可整体撤销本次复制（与 pasteNodes L14844 顺序一致；官方单节点 Alt 路径完全没有 pushUndo，为补足项）；
- `sanitizeConnections()`、`syncGeneratorInputs()` —— 复制后清理/同步；
- `render()` —— 先渲染出副本 DOM（官方 Alt 分支 L15113 同样先 render），保证后续 drag 的 `querySelector('.node[data-id=...]')` 能命中副本元素；
- `scheduleSave()` —— 持久化收尾（官方轻量路径缺失；`endDrag` L15335 在拖拽结束后还会再兜底一次）。

## 5. 非多选 / 非 Alt 行为

直接 `return origStartNodeDrag(e, node)` —— 官方原行为完整保留（含 `e.button!==0` 早退、`startKnifeDrag` 刀片、单节点 Alt 复制、shift 保留连接等）。多选但拖的不是选中节点时同样走官方路径。

## 6. 容错

- 官方 `startNodeDrag` 非函数 → 不安装；
- 包装函数体内所有官方引用（`selected/nodes/connections/cloneNode/uid/pushUndo/sanitizeConnections/syncGeneratorInputs/render/scheduleSave/setKnifeMode`）置于 try/catch 中，任一缺失或异常 → 捕获后降级调 `origStartNodeDrag(e, node)` 原行为；
- `selected` 先 `typeof` 守卫再使用（let 绑定缺失时不抛 ReferenceError）。

## 7. node --check 结果

```
node --check "F:\代码&工具\Canvas\Infinite-Canvas-ext.feng\static\canvas-ext-multicopy.js"
→ SYNTAX OK（无输出，退出码 0）
```
