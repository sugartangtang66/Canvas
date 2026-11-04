# Infinite-Canvas 经典画布 —— 新增 router 节点类型的挂载点调研

只读调研报告。证据路径均为 `F:\代码&工具\Canvas\Infinite-Canvas\static\js\canvas.js`，另有注明处除外（简写 `canvas.js`）。行号基于调研时的文件版本（16103 行）。

---

## 1. 节点卡片渲染管线

**入口**：`render()` `canvas.js:5930` → `nodes.forEach` `canvas.js:5942` → `renderNode(node)` `canvas.js:5946` → `nodesEl.appendChild(fresh)` `canvas.js:5948`。
增量刷新：`refreshNodes(ids=[])` `canvas.js:5967`（`renderNode` `canvas.js:5982`、`current.replaceWith(fresh)` `canvas.js:5984`）。

**骨架生成函数：`renderNode(node)` `canvas.js:6128`**（没有独立的 body 分发注册表，是硬编码 `if(node.type === ...)` 链）：

| 骨架部件 | 位置 |
|---|---|
| 外套 `<div class="node {type}-node ... selected">`、`style.left/top/width/height`、`dataset.id` | `canvas.js:6131`–`6139` |
| 选中态类 `selected`（CSS `canvas.css:216`） | `canvas.js:6134` |
| `el.onclick`（选择逻辑） | `canvas.js:6140`–`6146` |
| `el.oncontextmenu`（仅生成器类 + output） | `canvas.js:6147`–`6153` |
| header/标题/删除按钮 innerHTML：`<div class="node-head"><span class="node-title">…</span><button onclick="deleteNodeFromButton(...)">` | `canvas.js:6163` |
| `<div class="node-body">` 创建 | `canvas.js:6164`–`6165` |
| `el.appendChild(body)` | `canvas.js:6326` |
| 端口/缩放手柄插入 | `canvas.js:6337`–`6339` |
| `.node-head` mousedown→`startNodeDrag` | `canvas.js:6340`–`6351` |
| `.resize-handle` mousedown→`startNodeResize` | `canvas.js:6352` |
| `.port.out` / `.port.in` mousedown→`startLink` | `canvas.js:6354`–`6357` |

**全部按 type 的 body 分发点**（`canvas.js:6166`–`6325`）：

| type | 位置 | 函数 |
|---|---|---|
| `image` | `6166`–`6254` | 内联 |
| `prompt` | `6255`–`6272` | 内联 |
| `loop` | `6273` | `renderLoopBody` `7779` |
| `group` | `6274`–`6302` | 内联 |
| `promptGroup` | `6303`–`6306` | 内联 |
| `llm` | `6307` | `renderLLMBody` `8014` |
| `generator` | `6308` | `renderGeneratorBody` `8300` |
| `midjourney` | `6309` | `renderMidjourneyBody` `8632` |
| `msgen` | `6310` | `renderMsGenBody` `2736` |
| `video` | `6311` | `renderVideoBody` `8709` |
| `minimax` | `6312` | `renderMiniMaxBody` `9086` |
| `rh` | `6313` | `renderRhBody` `10232` |
| `comfy` | `6314` | `renderComfyBody` `9588` |
| `ltxDirector` | `6315` | `renderLTXDirectorBody` `12414` |
| `output` | `6316`–`6325` | 内联（`renderOutputGrid` `13827`） |

**结论**：`renderNode` 无 `else/default` 分支 → 未知 type 会得到「head + 空 `node-body` + 端口（受 L6335/L6336 白名单约束）」，不报错（`render()` 有 try/catch `5945`/`5953`）。注入新 type 必须包装 `renderNode`（或包装 `render`）。

---

## 2. 节点标题与图标

**标题映射**：唯一的 type→显示名映射在 `renderNode` 的一长串三元表达式 `canvas.js:6154`：

| type | 结果 | i18n key 定义 |
|---|---|---|
| `image` | `'Image'` | — |
| `prompt` | `'Prompt'` | — |
| `loop` | `tr('canvas.loopNode')` | `static/js/i18n/canvas.js:33`（循环节点 / Loop Node） |
| `promptGroup` | `'Prompts'` | — |
| `group` | `'Group'` | — |
| `output` | `'Output'` | — |
| `llm` | `'LLM'` | — |
| `comfy` | `'ComfyUI'` | — |
| `ltxDirector` | `tr('canvas.ltxDirector')` | `static/js/i18n/canvas.js:302` |
| `rh` | `'RunningHub'` | — |
| `minimax` | `'MiniMax H3'` | — |
| `midjourney` | `'Midjourney'` | — |
| `msgen` | `tr('canvas.modelscopeGenerate')` | `static/js/i18n/canvas.js:95` |
| `video` | `tr('canvas.videoGenerateNode')` | `static/js/i18n/canvas.js:97` |
| 默认（含 `generator` 及**任意未知 type**） | `tr('canvas.apiGenerate')` | `static/js/i18n/canvas.js:68` |

`displayTitle`（image 有 url 时走 `nodeTitleForMedia(node)`）`canvas.js:6155`；`nodeTitleForMedia` 定义 `3851`（`kind === 'video'/'audio'` 分支 `3853`–`3854`）。

**图标映射**：**未找到**「type→图标」的节点卡片映射。节点 header 只有 title + 状态徽章 + 删除按钮（`6163`）。图标只出现在**菜单**里：静态菜单 `canvas.html:70`–`82`，动态菜单 `canvas.js:3231`–`3239`、`3246`–`3250`、`3282`–`3291`；渲染靠 `data-lucide` + `refreshIcons()`（`5961`、`3271`）。若要给 router 节点加图标，需自己在 body 或 title 里插 `<i data-lucide>`。

---

## 3. 右键创建菜单

**菜单 HTML 是静态写在 `canvas.html` 的**，不是 JS 生成：

- 元素定义 `canvas.html:69`–`83`，`<div id="createMenu" class="create-menu">`。
- 13 个按钮，示例：`<button class="menu-btn" onclick="menuAdd('image')">…<span data-i18n="canvas.imageCard">上传节点</span></button>` `canvas.html:70`；`menuAdd('prompt')` L71 / `'loop'` L72 / `'llm'` L73 / `'generator'` L74 / `'midjourney'` L75 / `'msgen'` L76 / `'video'` L77 / `'minimax'` L78 / `'rh'` L79 / `'comfy'` L80 / `'ltxDirector'` L81 / `'output'` L82。

**绑定方式**：逐个**内联 `onclick` 属性**（不是事件委托，也不是 addEventListener），运行时在 window 上查找全局 `menuAdd`。
`menuAdd(type)` 定义 `canvas.js:3620`，硬编码 if 链 `3622`–`3634`，**无 default** → 未知 type 静默无操作。
相关：`openCreateMenu(clientX,clientY)` `3212`（写 `menuPoint` `3213`；`menuPoint` 是顶层 `let` `374`，不在 window 上）；`closeCreateMenu` `3220`。

**能否安全追加**：可以。`#createMenu` 只在 `openCreateMenu`/`closeCreateMenu` 里被 toggle `class`（`3217`/`3221`），`render()` 不会重建它 → 注入的按钮不会被冲掉。但必须自备 handler：追加 `onclick="menuAdd('router')"` 只有在**包装 `window.menuAdd`** 后才有意义；也可给注入按钮直接 `addEventListener('click', …)` 并自行读 `menuPoint` —— 但 `menuPoint` 无法从 window 访问，需在包装后的 `menuAdd` 内部借用。

---

## 4. 拖线创建菜单

**`linkCreateOptions(state)` `canvas.js:3225`**，入参 `state = {originId, originKind, point}`。

- 节点查找 `3226`；找不到 → `[]` `3227`。
- **`originKind === 'out'`** `3228`：仅当 `node.type ∈ ['image','prompt','loop','group','promptGroup','llm','output']`（`3229`）才返回 `3231`–`3239` 的 8 项（`generator`/`midjourney`/`msgen`/`comfy`/`rh`/`minimax`/`ltxDirector`/`video`，非 output 再补 `llm` `3239`）；否则 → `[]` `3242`。
- **否则（`'in'`）** `3244`：`CANVAS_GENERATOR_TYPES.includes(node.type) || node.type === 'llm'` → 返回 `image`/`prompt`/`loop`/`group`/`llm` `3246`–`3250`；否则 `[]` `3253`。

**返回数组元素契约**：`{ type:string, label:string, icon:string }`（lucide 图标名）。

**`originKind` 取值来源**（全部产生点）：

1. `startLink(e, originId, originKind)` `15195`，`originKind = originKind || 'out'` `15197`；
2. `.port.out` mousedown → `startLink(e, node.id, 'out')` `6355`；
3. `.port.in` mousedown → `startLink(e, node.id, 'in')` `6357`；
4. mouseup 分支：`originKind==='out'` 且 `source` 属于 `CANVAS_GENERATOR_TYPES` → **不弹菜单**，直接建 output 节点 `15226`–`15235`；否则 `openLinkCreateMenu(originId,'out',…)` `15237`；
5. `originKind==='in'` → `openLinkCreateMenu(originId,'in',…)` `15240`；
6. `openGeneratorNodeMenu` 内显式构造 `{originId, originKind:'in', point}` `3280`（且 output 选项不用 `linkCreateOptions`，自建 `3281`–`3292`）。

**`openLinkCreateMenu(originId, originKind, clientX, clientY)` `3255`**：
- `linkCreateMenu.innerHTML` 生成，按钮带 `data-link-create="${opt.type}"` `3261`；
- 点击绑定 = **逐按钮 `btn.onclick`，每次打开重新绑定（非事件委托）** `3265`–`3270`，读 `btn.dataset.linkCreate` `3268` → `createLinkedNode(type)`。
- `openGeneratorNodeMenu` 另用 `data-link-create` + `data-link-kind` `3293`，同样逐按钮绑定 `3310`–`3316`。
- `createLinkedNode(type)` `3584` → `createNodeByType(type, point)` `3603`（`3604`–`3618` 硬编码 if 链，无 default）→ 再 `canConnect` `3595` 决定是否 push 连线。

**注入结论**：包装 `linkCreateOptions`（返回值里追加 `{type:'router',…}`）+ 包装 `createNodeByType` 即可；因为是「打开时重新绑定」，不需要事件委托。

---

## 5. 端口与连线起点判定

- 端口 DOM：`<div class="port in">` `6337`；`<div class="port out">` `6338`；CSS `canvas.css:772`–`777`。
- 事件绑定：`out.onmousedown = e => startLink(e, node.id, 'out')` `6355`；`inp.onmousedown = e => startLink(e, node.id, 'in')` `6357`；`startLink` `15195`，`nearestPort` `15248`。
- 端口存在性白名单：
  - 输入口 `canInput = ['generator','midjourney','comfy','ltxDirector','output','llm','msgen','video','rh','minimax']`（+ loop 特判）`6335` → 插入 `6337`；
  - 输出口 `canOutput = ['image','prompt','loop','group','promptGroup','generator','midjourney','comfy','ltxDirector','llm','msgen','video','rh','minimax','output']` `6336` → 插入 `6338`。

**新 type 作为「上游」（能被拖出连线）的条件**：

1. 必须在 `canOutput` 白名单（否则没有 `.port.out`，`6354` 取不到）—— 白名单是字面量，只能包装 `renderNode` 后补插端口，或在包装里复刻。
2. 拖出后必须过 `canConnect(fromId, toId)` `15285`（`startLink` mouseup `15215`）。对未知 `from.type`：`15290`（不是 generator）、`15297`（to 不是 loop）、`15302`（to 不是 llm）、`15303`（from 不是 llm）全部不命中，落到 `15304`：`return CANVAS_GENERATOR_TYPES.includes(to.type) && ['image','prompt','loop','group','promptGroup','output','llm'].includes(from.type)` → 新 type 不在 from 列表 → **返回 false，连线被拒**。
3. 拖到空白处时 `startLink` 的 `15226` 判断 `CANVAS_GENERATOR_TYPES.includes(source.type)` 决定「自动建 output」还是「弹 `linkCreateOptions`」，其 `out` 分支又受 `3229` 的硬编码列表限制。

**连线合法性校验**：
- `canConnect` `15285`–`15305`；环检测 `wouldCreateGeneratorCycle` `15266`。
- `sanitizeConnections()` `15306`–`15308` = `connections.filter(c => canConnect(c.from, c.to))`，在 `saveCanvas` `1460`、`openCanvas` `2079`、`applyRemoteCanvasData` `2117`、`pasteNodes` `14863`、`insertWorkflowIntoCanvas` `15077` 都被调用 → **不包装 `canConnect`，涉及 router 的连线会在保存/加载时被静默丢弃**。

---

## 6. 连线解析与类型常量

**`generatorSources(gen)` 定义 `11149`**。全部调用点（22 处）：`2741`、`3079`、`3715`、`3783`、`3817`、`8303`、`8640`、`8712`、`8855`、`9591`、`10006`、`11241`、`11255`、`11273`、`11305`、`11425`、`11549`、`11606`、`12020`、`12428`、`12500`、`12582`。

**常量定义（顶层 `const`，不在 window 上，不可重新赋值）**：
- `CANVAS_GENERATOR_TYPES = ['generator','midjourney','msgen','comfy','ltxDirector','video','rh','minimax']` `11034`
- `CANVAS_IMAGE_OUTPUT_TYPES = ['generator','midjourney','msgen','comfy','ltxDirector','rh']` `11035`
- `CANVAS_MEDIA_OUTPUT_TYPES = ['generator','midjourney','msgen','comfy','ltxDirector','video','rh','minimax']` `11036`
- `CANVAS_SOURCE_TYPES`：**未找到**（不存在）。

**除常量外，其它硬编码「哪些 type 是媒体源 / 生成器」的位置**：
- 生成器类：`3244`、`3276`、`6148`、`11049`、`11054`、`15226`、`15290`、`15292`、`15303`、`15304`、`15457`、`15480`、`15484`、`11254`、`11270`。
- 媒体源/输出类：`3229`、`6335`、`6336`、`6157`、`6650`、`11099`、`11105`、`11146`、`11161`、`15292`。
- 特例「保留非图片媒体」：`const keepGeneratedMedia = ['rh','ltxDirector','video','minimax']` `11111`。
- `mediaRefsFromNode` 的 type 分支（image/group/output/媒体输出）`11126`–`11147`。
- `loopInputPromptItems` 的 type 分支 `6554`–`6567`；`renderLLMBody` 的 prompt/media 收集 `8265`–`8295`。
- `pendingPreviewSizeFromNode`（image/output）`6015`–`6025`。

---

## 7. 其它按 `node.type` 分支/白名单的位置

| # | 函数 | 行号 | 对新 type 的影响 |
|---|---|---|---|
| 1 | `cloneNode(n,dx,dy)` | `14773`（`serializableCanvasNode` `14774`、`uid(n.type)` `14775`） | 无白名单，可克隆；自定义字段保留 |
| 2 | `pasteNodes()` | `14839`（clone `14851`、`sanitizeConnections` `14863`、`syncGeneratorInputs` `14864`） | 可粘贴；连线取决于 canConnect |
| 3 | `sanitizeConnections()` | `15306` | 依赖 `canConnect` `15285` → **会丢 router 连线** |
| 4 | `syncGeneratorInputs()` | `11253`（过滤 `CANVAS_GENERATOR_TYPES` `11254`） | router 不在列表 → 不会被同步 `inputs` 顺序；无错误 |
| 5 | `refreshGeneratorInputViews()` | `11269`（过滤 `11270`） | 同上，router 视图不会自动刷新 |
| 6 | `defaultNodeSize(type)` | `6514`，默认 `{w:260,h:0}` `6528` | 无 case → 260×自适应高，可用 |
| 7 | `normalizeApiNodeLayout(node)` | `1061`（仅 `generator`） | router 不受影响 |
| 8 | `nodeRect(n)` | `15338`（`el.offsetWidth || n.w || 260`） | 通用，无白名单 |
| 9 | `estimatedNodeRect(n)`（minimap） | `1201`–`1207` | 走 `defaultNodeSize` 回退，通用 |
| 10 | `renderMinimap()` | `1249`，节点块 `1261`–`1264` | 纯 div，无 type 判断；**未找到**专门的节点缩略图生成器 |
| 11 | `addGenerationLog` / `renderCanvasLog` | `13380` / `13400`（`entry.nodeType` `13389`；缩略图按 `mediaKindForOutputItem` `13410`） | 无 node.type 白名单；router 若无输出则为空 |
| 12 | `runSnapshot` / `runTaskLabel` / `runPlatformLabel` | `13313`（`nodeType` `13320`）/ `13334` / `13355` | 有 fallback `run?.nodeType \|\| 'Generate'` `13342`/`13362` → router 原样显示 type 字符串 |
| 13 | `runCascadeNodeByType` | `12873`–`12885` | 无 default → router 返回 `Promise.resolve()`，不参与级联运行 |
| 14 | `deleteNode` / `deleteNodeFromButton` / `clearNodeContentBeforeDelete` / `deleteSelectedNodes` | `13226` / `13259` / `13236` / `16042` | 无 type 白名单 → router 正常删除 |
| 15 | `mediaKindForUpload` / `isSupportedUploadFile` | `3636` / `3643` | 按 MIME/扩展名，与 node.type 无关 |
| 16 | `selectedWorkflowPayload` / `exportSelectedWorkflow` | `14868` / `14939` | 无白名单，router 原样导出 |
| 17 | `normalizeImportedWorkflow` / `insertWorkflowIntoCanvas` | `15039` / `15044`（`sanitizeConnections` `15077`、`syncGeneratorInputs` `15078`） | 无白名单；连线仍受 canConnect 限制 |
| 18 | `isNodeControl(target)` | `6117`–`6118`（选择器白名单 `.input-item, .gen-btn, .seg, …`） | **router body 内的控件若类名不在白名单，会触发 `startNodeDrag`（`6332`）** |
| 19 | `isNodeDragSurface(target)` | `6125`–`6126`（排除 `.port, .resize-handle, .output-img-wrap`） | 同上 |
| 20 | `showStatus` 状态徽章白名单 | `6157` | router 不在列表 → 不显示运行状态徽章 |
| 21 | `el.oncontextmenu` 白名单 | `6148`（`CANVAS_GENERATOR_TYPES` + output） | router 右键不会弹官方菜单（注入可自行绑） |

---

## 8. 持久化

- **保存**：`saveCanvas()` `1454`–`1513`。
  - 先 `sanitizeConnections()` `1460`；
  - `PUT /api/canvases/${canvas.id}` `1464`；
  - body：`title`/`icon`/`nodes`/`connections`/`viewport`/`logs`/`client_id`/`base_updated_at` `1468`–`1475`；
  - 节点序列化：`nodes:serializableCanvasNodes()` `1470`；`connections` `1471`。
  - 409 冲突处理 `1478`–`1490`（`applyRemoteCanvasData`）。
  - 节流：`scheduleSave()` `1402`，500 ms 防抖 `1411`。
- **加载**：`openCanvas(id)` `2056`，`GET /api/canvases/${id}` `2059`，`nodes = canvas.nodes` `2072`，`connections = canvas.connections` `2073`，`sanitizeConnections()` `2079`。
- **远端同步**：`applyRemoteCanvasData(remote)` `2096`，`nodes` `2110`、`connections` `2111`、`sanitizeConnections()` `2117`。
- **序列化字段契约**：`serializableCanvasNode(node)` `1440`–`1450` = 浅拷贝 `{...node}` 后仅 `delete` 7 个瞬态键：`_ltxEditor` `1442`、`running` `1443`、`runStatus` `1444`、`runError` `1445`、`_cascadeIdx` `1446`、`_cascadeFailed` `1447`、`_activeLoopCtx` `1448`。`serializableCanvasNodes(list=nodes)` `1451`。
- **结论**：**没有字段白名单**。新 type 的自定义字段会自动随节点 JSON 往返保存（只要 JSON 可序列化）。唯一持久化风险是 **`connections` 会被 `canConnect` 过滤**（§5）。

---

## 9. source 契约（`generatorSources` 返回对象）

**产出的 9 种形态**（字段 `id`/`type`/`label`/`preview`/`refs`/`prompt`，可选 `groupId`/`imageId`/`nodeId`/`outputIndex`/`role`）：

| 产出 | 行号 |
|---|---|
| `outputImage` | `11158` |
| `generatedImage` | `11164`–`11171` |
| `image`（kind 动态） | `11176` |
| `group-<kind>` / `groupPrompt` | `11180`–`11188` / `11193`–`11200` |
| `prompt` | `11204` |
| `loopImage` / `loop` | `11213`–`11220` / `11224` |
| `promptGroup` | `11226`–`11228` |
| `llm` | `11230` |

**下游消费点**：
- `orderedSources(gen, sources)` `11234`：用 `s.id` 去重/排序 `11235`–`11237`（结果写回 `gen.inputs`）。
- **`id`**：DOM key `renderImageInputList` `9427`（`dataset.sourceId`）、拖拽 `9434`/`9474`、`reorderInput` `11239`–`11246`。
- **`refs`**：`imageRefsOnly` `3691`、`videoRefsOnly` `3694`、`audioRefsOnly` `3843`、`currentCanvasMediaLinks` `3715`、`runGenerator` `11305`–`11307`、`renderVideoImageInputs` `9456`、`renderComfyImages` `9660`。
- **`prompt`**：`runGenerator` `11306`；`renderPromptPreview` 用 `label` `9418`。
- **`preview`**：`renderImageInputList` `9428`、`renderVideoImageInputs` `9458`–`9464`、`renderComfyImages` `9663`–`9665`。
- **`label`**：`9418`、`9429`、`9465`–`9470`、`11204`、`11224`、`11228`、`11230`。

**`refs[].kind` 取值集合**：`'image' | 'video' | 'audio' | 'text' | 'file'`
- `mediaKindForRef` 白名单判定 `3682`–`3690`（显式 `ref.kind`/`ref.mediaKind` `3683`，否则按 url 后缀推断 `3686`–`3688`）。
- `mediaKindForOutputItem` 同样白名单 `13284`–`13292`。

**按 kind 区分 image/video/audio/text 的消费点（代表性）**：
`2735`、`2743`、`3337`、`3682`、`3691`、`3694`、`3716`、`3731`、`3761`、`3784`、`3818`、`3843`、`3853`–`3854`、`4012`、`6614`、`6650`、`6826`/`6829`、`8864`/`8877`、`8961`–`8972`、`8997`、`9133`–`9134`、`9199`–`9216`、`9456`–`9465`、`9660`–`9665`、`10228`–`10229`、`10433`、`10475`、`11120`、`11609`、`13410`–`13411`、`13525`、`13806`–`13814`。

---

## 10. 注入脚本访问 `nodes` / `connections` / `selected` 与包装策略

**变量归属**：
- 顶层 `let`：`canvas` `353`、`nodes = []` `354`、`connections = []` `355`、`viewport` `356`、`selected = new Set()` `377`、`clipboard` `433`、`menuPoint` `374`、`linkCreateState` `375` → **均不在 window 上**。
- 顶层 `const`：`nodesEl = document.getElementById('nodes')` `264`；`CANVAS_GENERATOR_TYPES` 等 `11034`–`11036` → 可裸读、**不可重赋值**。

**可行写法**（与既有注入范例一致）：注入脚本是 classic script，与 canvas.js 共享全局声明环境 → **裸标识符可直接读到顶层 `let`**，但必须 `typeof` 守卫：

```js
// 范式来源：Infinite-Canvas-ext.feng/static/canvas-ext-multicopy.js:52-54
if (typeof selected !== 'undefined' && typeof nodes !== 'undefined' &&
    typeof connections !== 'undefined' && selected instanceof Set) { /* ... */ }
```

注意事项：
- **必须每次调用时重新裸读 `nodes`/`connections`/`selected`**，不要缓存引用：官方大量使用重新赋值（`nodes = nodes.filter(...)` `13230`、`16057`；`connections = ...` `13231`、`15307`、`16058`；`nodes = state.nodes` `14767`；`selected = new Set(...)` `2120`）→ 缓存副本会变旧。
- 不要试图 `window.nodes` 读取；不要试图改写 `CANVAS_*_TYPES`（const，重赋值抛错）。要改变列表语义只能**包装消费这些常量的函数**。

**包装 window 上的官方函数何时生效 / 何时失效**：
- canvas.js 是 classic script（`canvas.html:357`），**顶层 `function` 声明成为 window 属性**，且内部调用是运行时经全局对象解析 → `window.renderNode = wrapper` 对内部裸调用 `renderNode(...)` **立即生效**。
- 已确认会被覆盖生效的关键调用点：
  - `renderNode` ← `render` `5946`、`refreshNodes` `5982`；
  - `menuAdd` ← 内联 `onclick`（`canvas.html:70`–`82`，click 时才解析全局名）；
  - `createNodeByType` ← `createLinkedNode` `3591`；
  - `canConnect` ← `startLink` `15215`、`createLinkedNode` `3595`、`duplicateNodesForAltDrag` `14814`、`sanitizeConnections` `15307`；
  - `linkCreateOptions` ← `openLinkCreateMenu` `3257`、`openGeneratorNodeMenu` `3280`；
  - `startNodeDrag` ← 节点 body `6194`/`6298`/`6333`/`6350`（范例 `canvas-ext-multicopy.js:49` 已在生产使用，验证该范式有效）。
- **未找到**官方代码中「把上述函数预先捕获成局部变量」的写法 → 因此不存在因捕获旧引用而失效的调用点。唯一真正会「失效」的是**顶层 `let`/`const` 数据绑定**，以及 **inline HTML 里写死的字符串参数**（如 `canvas.html:70` 的 `menuAdd('image')` 需要额外按钮，而不是改已有按钮）。

---

## 实现新节点类型（router）的最小挂载点清单

### A. 必须新增/复用的 DOM 结构
1. **创建菜单项**：向 `#createMenu`（`canvas.html:69`）`append` 一个按钮：`<button class="menu-btn" onclick="menuAdd('router')"><i data-lucide="git-branch" class="w-4 h-4"></i><span>路由中转</span></button>`。菜单不会被 `render()` 重建（仅 `closeCreateMenu` 清空 class，`3220`），当前实现不删除子节点，安全。
2. **节点卡片**：复用 `div.node router-node` + `.node-head`/`.node-title` + `.node-body`；body 自行插入（官方 `renderNode` 无 router 分支，需包装补齐）；端口用官方同款 `<div class="port in">`/`<div class="port out">`（`6337`/`6338`）。
3. **可选中/可删除**：选中态由 `refreshSelectionVisuals` 用 `el.dataset.id` + `.selected`（`15642`–`15645`）驱动，无需改动；删除按钮可直接复用 `deleteNodeFromButton('<id>', event)`（`13259`）。
4. **交互控件事件隔离**：router body 内的按钮/输入用 `button`/`select`/`textarea`/`input`（`6327`–`6330` 已自动 stopPropagation），或使用 `isNodeControl` 选择器里的类名（`6118`）；否则点击会触发节点拖拽。**注意**：官方这段 stopPropagation 在 `renderNode` 内部执行，包装后追加的元素不在其遍历范围内，需自行 stopPropagation。

### B. 必须包装的官方函数（按包装顺序）
1. `window.renderNode`（`6128`）—— 追加 `router` 分支生成 body 并补插 `.port.in`/`.port.out`。**最先包装**，否则节点是空白卡片。
2. `window.isNodeControl`（`6117`）—— 把 router body 的自定义类名加入白名单，避免控件点击被当拖拽。
3. `window.defaultNodeSize`（`6514`）—— 给 `router` 返回尺寸（否则回退 260×auto `6528`）。
4. `window.menuAdd`（`3620`）—— 加 `router` 分支调用自己的 `addRouterNode(point)`。
5. `window.createNodeByType`（`3603`）—— 加 `router` 分支（供 `createLinkedNode` `3591` 及菜单复用）。
6. `window.linkCreateOptions`（`3225`）—— 让 router 可作为拖线目标出现（`out` 分支 `3229` / `in` 分支 `3244`）。
7. `window.canConnect`（`15285`）—— **最关键**：放行 `router` 作为 from/to；否则 `sanitizeConnections`（`15306`）会在保存/加载时丢弃所有 router 连线（`1460`、`2079`、`2117`）。
8. `window.sanitizeConnections`（`15306`）—— 仅在无法包装 `canConnect` 时作为兜底，优先做 7。
9. （可选）`window.syncGeneratorInputs`（`11253`）—— 若 router 需要参与生成器输入排序/联动。
10. （可选）`window.deleteNode`（`13226`）—— 若 router 有外部副作用资源需清理。
11. （可选）`window.isNodeDragSurface`（`6125`）—— 若 router 有特殊拖拽热区。
12. `window.generatorSources`（`11149`）—— 让 router 既能作为下游收集上游源，又能作为上游把快照暴露给下游。

### C. 不需要改动的部分（已确认通用/无白名单）
- 持久化：`saveCanvas` `1454` / `serializableCanvasNode` `1440` —— 无字段白名单，自定义字段自动往返。
- 克隆/粘贴/导出/导入：`cloneNode` `14773`、`pasteNodes` `14839`、`selectedWorkflowPayload` `14868`、`insertWorkflowIntoCanvas` `15044` —— 无 type 白名单（仅连线受 `canConnect` 限制）。
- 删除：`deleteNodeFromButton` `13259`、`deleteSelectedNodes` `16042`。
- 尺寸/缩略：`nodeRect` `15338`、`estimatedNodeRect` `1201`。
- 键盘快捷键（Delete/Ctrl+C/V/Z）`15964`–`16026` 不区分 type。

### D. 明确「未找到」项
- `CANVAS_SOURCE_TYPES`：未找到。
- 节点卡片「type→图标」映射：未找到（图标仅存在于创建菜单）。
- 节点级专门缩略图生成函数：未找到（最接近为 minimap 的 `estimatedNodeRect` `1201`）。
- 官方代码中预先捕获 `renderNode`/`menuAdd`/`canConnect` 等函数的局部引用：未找到（因此包装不会因旧引用失效）。
