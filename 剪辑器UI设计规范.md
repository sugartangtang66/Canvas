# 视频剪辑器 UI 设计规范（v1）

> 用途：改造 `Infinite-Canvas-ext.feng/static/canvas-ext-video-clip.js` 的"裁切视频"弹窗，
> 从"输入秒数"改为剪辑软件式交互。后端 API 不变（`split_points` + `keep_indices`）。

## 一、交互总览（对标剪映/PR 简化版）

弹窗打开后显示：视频预览 + 时间戳 + 工具按钮 + 时间轴（timeline）+ 提交区。

核心操作链：
1. 播放视频，看到想切的位置，按 **C 键**（或点"分隔"按钮）→ 在当前时间戳打一个分隔线
2. 可多次分隔（多个时间点），视频被切成多段
3. 点击时间轴上的片段 → 选中（高亮边框）
4. 按 **Del**（或点"删除选中"）→ 该片段被删除，**时间轴上该段变灰**
5. 点灰色片段（或对选中灰色段按 Del）→ 恢复（变回正常色）
6. 按 **Ctrl+Z**（或点"撤回"按钮）→ 撤销上一步操作（分隔/删除/恢复），可连续撤销
7. 点"开始裁切" → 只裁**未删除（非灰色）**的片段，每段一个 mp4，回写画布

## 二、数据模型（弹窗内 state）

```js
state = {
  url: '',            // 源视频 URL
  duration: 0,        // 视频总时长（秒，video loadedmetadata 后获得）
  splits: [],         // 分隔点数组（秒，递增，0 < t < duration，去重容差 ±0.05s）
  deleted: new Set(), // 被删除（灰）的段索引 {0, 2, ...}
  selected: null,     // 选中段索引
  history: [],        // 撤销栈，[{type:'split', time}, {type:'toggleDelete', i}]
  task: null,         // 提交后的轮询状态（复用现有逻辑）
}
```

段计算：`bounds = [0, ...splits, duration]`，段 i = `[bounds[i], bounds[i+1]]`。
（若 splits 为空 → 只有 1 段 [0, duration]）

## 三、操作映射

| 操作 | 触发 | 行为 |
|---|---|---|
| 分隔 | 键盘 `C`/`c`（弹窗打开且焦点不在输入框）、"分隔"按钮 | `t = video.currentTime`；若 `t ≤ 0.2` 或 `t ≥ duration-0.2` 忽略；若与已有 splits 任一点差 < 0.05s 忽略；否则插入排序。`history.push({type:'split', time:t})` |
| 选中段 | 点击 timeline 片段块 | `selected = i`（高亮） |
| 删除/恢复段 | 键盘 `Delete`/`Backspace`（有选中段）、"删除选中"按钮 | 对 `selected`：`deleted` 中 toggle（有则删掉=恢复，无则加入=删除）。`history.push({type:'toggleDelete', i})`。删除后段变灰 |
| 撤回 | 键盘 `Ctrl+Z`、"撤回"按钮 | `history.pop()` 并逆操作：split → 移除该点；toggleDelete → 再 toggle 一次。`selected` 置 null |
| 播放/暂停 | 视频控件或播放按钮 | 原生 video |
| 提交 | "开始裁切" | 见第四节 |

其他：
- 时间戳显示：`video.currentTime`（`timeupdate` 事件更新），格式 `分:秒.十分之一`（如 `00:12.3`）
- 播放头：timeline 上一条竖线，随 currentTime 移动
- 删除所有片段后提交 → 报错"请至少保留一个片段"
- 历史栈上限 50 步，超出丢弃最旧

## 四、提交协议（必须与后端兼容）

```js
const bounds = [0, ...state.splits, state.duration];
const keep = [];
for (let i = 0; i < bounds.length - 1; i++) {
  if (!state.deleted.has(i)) keep.push(i);
}
payload = {
  source_url: state.url,
  split_points: bounds,        // [0, t1, t2, ..., duration]（浮点，递增）
  keep_indices: keep,          // 未删除段索引（0-based）
  precise: false,              // 弹窗提供"精确裁切"勾选（保留现有）
  canvas_id: canvasId(),
  node_id: currentNodeId,
}
```

边界：`bounds` 必须 ≥2 个元素（无分隔时即 [0, duration]）。
若 `keep` 为空 → 前端拦截报错，不提交。
若 `bounds` 任意相邻差 < 0.05s（如分隔点几乎重叠）→ 分隔时已容差去重，无需再处理。

## 五、Timeline 渲染

- 容器：横向条，`position:relative`，高度 ~48px，圆角，深色底
- 片段块：绝对定位，`left = start/duration*100%`，`width = (end-start)/duration*100%`
  - 保留段：蓝紫色渐变（如 `#4f8cff` 系），序号+时长文字居中
  - 删除段：灰色（`#555/45%`）+ 斜纹背景（CSS repeating-linear-gradient），文字"已删"
  - 选中段：2px 白色/亮色边框 + 阴影
- 分隔线：片段块之间天然分隔（块之间留 2px 间隙即可，无需额外竖线）
- 播放头：绝对定位竖线 `left = currentTime/duration*100%`，亮色（如 #fff），可带小三角
- 空状态（无片段/未加载时长）：提示"正在加载视频…"

## 六、弹窗布局（自上而下）

```
┌─ 裁切视频 ────────────────────────────────┐
│ [视频预览 <video controls>]               │
│ ┌─────────────────────────────────────┐  │
│ │ 00:12.3   [播放/暂停]  [C 分隔]     │  │
│ │           [撤回 (Ctrl+Z)]           │  │
│ └─────────────────────────────────────┘  │
│ [时间轴 timeline（片段块+播放头）]        │
│ 选中片段 2（0:03–0:07）[删除选中 (Del)]   │
│ [精确裁切 ☐]                              │
│ [状态/结果区]                             │
│ [取消]              [开始裁切]           │
└───────────────────────────────────────────┘
```

- 时间戳大号显示（如 18px mono）
- 按钮带图标或文字标签，均含 title
- 全部样式沿用现有 `.feng-clip-*` 前缀（CSS 加在文件末尾的 style 注入块里）

## 七、保留的既有能力（勿删）

- hover 工具栏（下载+剪刀按钮）扫描逻辑
- `resolveNodeId(url)`（官方 API 解析，异步）
- `submitTask` / `pollTask` / `showResult`（结果展示：每段 video 预览+下载+刷新画布按钮）
- 画布 id 获取、i18n 文案对象（补充新文案）

## 八、实现约束

- 文件：`Infinite-Canvas-ext.feng/static/canvas-ext-video-clip.js`，IIFE + `window.__fengVideoClipInstalled` 幂等守卫
- 键盘监听：弹窗打开时挂 `window.addEventListener('keydown', ...)`，关闭时移除；`e.target` 为 `input/textarea` 时忽略（本弹窗无输入框，但保留防护）
- 禁止修改后端文件、禁止修改官方/同事目录
- 代码风格：ES2018+，无外部依赖，全部内联 CSS
