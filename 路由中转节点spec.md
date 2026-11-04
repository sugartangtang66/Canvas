# 路由中转节点 spec

> 项目：`F:\代码&工具\Canvas`
> 实现位置：**仅** `Infinite-Canvas-ext.feng/`（严禁改动官方 `Infinite-Canvas/` 与同事的 `Infinite-Canvas-ext/`）
> 调研依据：[research/router-node-injection.md](research/router-node-injection.md)

---

## 1. 需求

### 1.1 原文

> 在我的插件中，写一个路由的节点；就是传入图片/文字/视频时，可以缓存连接；就是输入可以缓存，输出就是输入缓存的内容。
> 主要是，之前每次连接更换产品比较麻烦连接，有路由中转就方便很多。
> 这个路由中转缓存，在连入时，可以显示，当前的视频有哪些（缩略图），图片有哪些（缩略图），以及文案有哪些。

### 1.2 目标用法（核心价值）

```
[图片节点] ┐
[文案节点] ├─连线─> [路由中转] ──连线──> [视频生成节点]
[视频节点] ┘
```

下游连线**永久固定**（生成节点只连路由，不连素材）。换产品时只改路由的上游：
素材连进路由 → 快照自动更新 → 上游连线可以随时断开，快照依然生效。

### 1.3 已确认决策（8 项）

| # | 决策项 | 结论 |
|---|---|---|
| 1 | 缓存语义 | **单组快照**（一组内容，被新内容覆盖） |
| 2 | 输出接口 | **单口自动分流**（一个输出口，下游按 kind 自动取用） |
| 3 | 缓存范围 | **仅当前画布**（随画布 JSON 持久化，不跨画布） |
| 4 | 展示形式 | **节点内嵌缩略图**（视频 / 图片 / 文案三栏） |
| 5 | 快照触发 | **自动刷新 + 手动刷新**（新连线自动更新，节点上另有手动按钮） |
| 6 | 文件处理 | **只存 URL 引用**（不做文件拷贝；上游素材被删后快照可能裂图，已知并接受） |
| 7 | 缓存管理 | **只读快照**（无单项删除 / 无排序 / 无清空操作） |
| 8 | 开发流程 | agent team 并行 + 章/节/点拆分 |

### 1.4 决策 5 + 7 的关键推论（必须在实现中体现）

「自动刷新」若按字面实现为"每次重算并覆盖"，会出现**致命 bug**：用户按 1.2 的用法断开上游连线后，实时上游为空 → 快照被擦空 → 功能完全失效。

因此快照写入规则定死为：

| 场景 | 行为 |
|---|---|
| 实时上游**非空**且与当前快照不同 | **覆盖**快照（自动刷新生效） |
| 实时上游**为空**（上游被断开或被删） | **保留旧快照，不擦除** ★ |
| 点击手动刷新，且实时上游非空 | 覆盖快照 |
| 点击手动刷新，但实时上游为空 | 不动作，节点内提示"上游暂无内容" |

「只读快照」意味着**不提供任何删除/清空入口**，快照只能被新内容覆盖。这与上表一致。

---

## 2. 架构结论（来自调研，决定了实现方式）

1. `renderNode()` `canvas.js:6128` 用硬编码 `if(node.type === ...)` 链（`6166`–`6325`），**无 default 分支** → 未知 type 得到「head + 空 body」，不报错。因此必须**包装 `window.renderNode`** 才能有自定义 body。
2. 端口存在性由字面量白名单控制：`canInput` `6335` / `canOutput` `6336`，**都不含 `router`** → 必须自己补插 `.port.in` / `.port.out`。
3. **`canConnect()` `15285` 是最关键的挂载点**。其兜底分支 `15304` 要求 `from.type ∈ ['image','prompt','loop','group','promptGroup','output','llm']`，`router` 不在其中 → 返回 false。而 `sanitizeConnections()` `15306` = `connections.filter(c => canConnect(c.from, c.to))`，在 **保存 `1460` / 加载 `2079` / 远端同步 `2117` / 粘贴 `14863` / 导入 `15077`** 五处被调用 → **不包装 `canConnect`，所有 router 连线会在保存或刷新页面时被静默丢弃**。
4. `generatorSources()` `11149` 是唯一的上游解析入口（22 处调用点），返回契约 `{id,type,label,preview,refs,prompt}`。包装它可同时实现两个方向：
   - **收源**：对 router 节点调用官方原函数，拿到上游 source 列表 → 折算成快照；
   - **暴露**：作为下游时，把 router 当作 source 追加进返回值。
5. 持久化**无字段白名单**：`serializableCanvasNode()` `1440` 是 `{...node}` 浅拷贝后仅 `delete` 7 个瞬态键（`_ltxEditor`/`running`/`runStatus`/`runError`/`_cascadeIdx`/`_cascadeFailed`/`_activeLoopCtx`）→ **自定义字段 `snapshot` 自动随画布 JSON 往返保存**。
   → **因此不需要后端 API，也不需要新增 feng_services / feng_routers 模块。**（原「后端快照服务」任务已作废）
6. `createMenu` 是 `canvas.html:69` 的**静态 HTML**，条目用内联 `onclick="menuAdd('type')"`。菜单不会被 `render()` 重建 → 注入脚本可安全 `append` 一个按钮。
7. `nodes` / `connections` / `selected` 是顶层 `let`（`354`/`355`/`377`），**不在 `window` 上**，只能以裸标识符 + `typeof` 守卫访问，且**每次都要重新裸读**（官方会整体重新赋值）。

---

## 3. 数据结构

### 3.1 节点对象

```jsonc
{
  "id": "router-1712345678901",
  "type": "router",
  "x": 0, "y": 0,
  "w": 360, "h": 0,

  // 快照（核心字段，随画布 JSON 自动持久化）
  "snapshot": {
    "v": 1,
    "at": 1712345678901,          // 上次写入时间戳（ms）
    "refs": [                      // 图片 / 视频 / 音频
      { "url": "…", "name": "…", "kind": "image", "role": "", "sourceId": "img-1" }
    ],
    "texts": [                     // 文案
      { "text": "…", "sourceId": "prompt-1", "label": "…" }
    ]
  }
}
```

- `refs[].kind` ∈ `image | video | audio | text | file`（对齐官方 `mediaKindForRef` `3682`–`3690`）。
- 去重：`refs` 按 `url` 去重；`texts` 按 `text` 去重。保留首次出现的顺序（即上游连线顺序）。

### 3.2 路由节点对外暴露的 source 对象（供下游消费）

```js
{
  id: node.id,                                   // 对齐 orderedSources 的 s.id 去重
  type: 'router',
  label: '路由中转 · 图 3 / 视频 1 / 文案 2',      // renderImageInputList:9418 消费
  preview: snapshot.refs[0]?.url || '',           // 首个媒体作为预览
  refs: snapshot.refs,                            // imageRefsOnly/videoRefsOnly 自动分流
  prompt: snapshot.texts.map(t => t.text).join('\n\n')
}
```

**单口自动分流由此达成**：下游 `runGenerator` `11305`–`11307` 执行
`imageRefsOnly(sources.flatMap(s => s.refs || []))`，视频节点走 `videoRefsOnly`，文案走 `sources` 的 `prompt` 合并——官方链路一行都不用改。

---

## 4. 挂载点（包装顺序）

全部在新增文件 `static/canvas-ext-router.js` 内完成，IIFE + `window.__fengRouterInstalled` 幂等守卫，仅在 `location.pathname` 含 `canvas.html` 时激活。

| 顺序 | 包装目标 | 目的 |
|---|---|---|
| 1 | `window.renderNode` | router 分支：改标题、注入 body（三栏缩略图 + 刷新按钮）、补插 `.port.in` / `.port.out`、触发快照自动刷新 |
| 2 | `window.generatorSources` | 收源（router 作为下游）+ 暴露（router 作为上游） |
| 3 | `window.canConnect` | **放行 router 连线**，否则保存/加载丢弃（见 §2.3） |
| 4 | `window.menuAdd` | 右键菜单 `router` 分支（借用内部 `menuPoint`） |
| 5 | `window.createNodeByType` | 拖线创建 `router` 分支 |
| 6 | `window.linkCreateOptions` | 让 router 出现在拖线创建菜单中 |
| 7 | `window.defaultNodeSize` | 给 router 返回尺寸（否则回退 260×auto） |
| 8 | `window.isNodeControl` | 把 router 控件类名加入白名单，避免点击被当成节点拖拽 |

另：向 `#createMenu` append 一个 `onclick="menuAdd('router')"` 按钮（幂等）。
另：`ext_bootstrap.py` 增加 `canvas-ext-router.js` 的版本化 script 注入。

**降级策略**：任一官方函数缺失 → 不安装对应包装，保持官方原行为；包装体内所有逻辑包 try/catch，异常时回落调用原函数。

---

## 5. 分章节功能点与验收标准

### 章 1 节点注册与创建入口
- **1.1** 右键画布空白 → 创建菜单出现「路由中转」项，点击后在鼠标位置生成 router 节点。
- **1.2** 从素材节点输出口拖线到空白处 → 创建菜单出现「路由中转」项。
- **1.3** 节点标题显示「路由中转」，节点可选中、可拖动、可缩放、可删除、可 Ctrl+C/V 复制。
- **AC**：1.1–1.3 全部通过；菜单项不重复出现（刷新页面 3 次后仍只有 1 项）。

### 章 2 节点卡片渲染（内嵌缩略图）
- **2.1** 卡片内分三栏：视频 / 图片 / 文案；每栏标题带数量徽标。
- **2.2** 缩略图 `loading="lazy"`；视频缩略图用 `<video muted preload="metadata">` 取首帧。
- **2.3** 空态：每栏显示占位文案（如"暂无图片"）。
- **2.4** 卡片内所有可点击控件不会触发节点拖拽。
- **AC**：连入 2 图 + 1 视频 + 1 文案后，三栏数量分别为 2/1/1 且缩略图正确显示。

### 章 3 上游收源与快照写入
- **3.1** 连入素材后，快照自动写入节点 `snapshot` 字段。
- **3.2** 换一组素材连入 → 快照被覆盖为最新一组。
- **3.3** **断开全部上游连线 → 快照保持不变**（§1.4 关键行为）。
- **3.4** 手动刷新按钮：上游有内容时覆盖快照；上游无内容时提示且不擦除。
- **AC**：3.1–3.4 全部通过；断线后下游仍能取到快照内容。

### 章 4 下游暴露与自动分流（单口）
- **4.1** router 输出口拖线到生成节点，连线成功且**刷新页面后仍在**（验证 `canConnect` 包装生效）。
- **4.2** 下游图片生成节点自动取到快照里的图片（refs.kind === 'image'）。
- **4.3** 下游视频节点自动取到快照里的视频。
- **4.4** 下游自动合并快照里的文案到 prompt。
- **4.5** 快照为空时下游不报错（空源）。
- **AC**：4.1–4.5 全部通过；下游节点输入列表里能看到名为「路由中转 · …」的输入项。

### 章 5 持久化
- **5.1** 刷新页面后，router 节点、快照内容、上下游连线全部保留。
- **5.2** 复制 / 粘贴 / 导出 / 导入工作流后，router 节点与其自定义字段完整保留。
- **AC**：5.1–5.2 通过。

### 章 6 集成
- **6.1** `ext_bootstrap.py` 注入新脚本，页面仅引入一份（无重复 `<script>`）。
- **6.2** `combined_bootstrap.py` 单进程合并入口下与同事插件共存无冲突、无控制台报错。
- **6.3** 与既有 feng 插件（下载 / 剪辑 / 收藏 / 文件夹排序 / 多选复制）UI 不重叠。
- **AC**：控制台无 error；六角不重叠。

---

## 6. 风险与对策

| 风险 | 对策 |
|---|---|
| `canConnect` 未包装导致连线在保存时被静默丢弃 | 章 4.1 的"刷新页面后连线仍在"作为强制验收项 |
| 自动刷新擦空快照 | §1.4 规则 + 章 3.3 强制验收项 |
| 上游素材节点被删除后快照裂图 | 用户已明确选择"只存 URL 引用"，已知并接受；缩略图 `onerror` 显示占位 |
| router body 控件点击触发节点拖拽 | 自行 `stopPropagation` + 包装 `isNodeControl` 双保险 |
| 官方升级后行号/函数名变动 | 全部包装均带 `typeof` 守卫 + try/catch 降级，官方函数缺失时静默回退 |
| `snapshot` 字段过大撑爆画布 JSON | 仅存 URL 与文本，不存 base64；缩略图对 `refs` 数量做渲染上限（超出显示 `+N`） |

---

## 7. 明确不做的事

- 不做后端 API / 不做快照文件落盘（`仅当前画布` + 节点字段持久化已满足需求）。
- 不做文件拷贝 / 不做快照内容的单项删除、排序、清空（`只读快照`）。
- 不修改官方 `Infinite-Canvas/` 与同事的 `Infinite-Canvas-ext/`。
- 不改动官方 i18n 文件（标题文案在插件脚本内自持中英文）。

---

## 8. 改动文件清单

| 文件 | 类型 | 说明 |
|---|---|---|
| `Infinite-Canvas-ext.feng/static/canvas-ext-router.js` | 新增 | 全部前端逻辑（§4 的 8 个包装 + 菜单项 + 卡片渲染 + 快照） |
| `Infinite-Canvas-ext.feng/ext_bootstrap.py` | 修改 | 增加 `canvas-ext-router.js` 的 mtime 版本化注入 |
| `research/router-node-injection.md` | 新增 | 调研证据（已完成） |
| `路由中转节点spec.md` | 新增 | 本文档 |
