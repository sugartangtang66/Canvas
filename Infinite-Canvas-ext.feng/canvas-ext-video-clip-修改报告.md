# canvas-ext-video-clip.js 前端功能修改报告

修改文件：`static/canvas-ext-video-clip.js`（仅此一个文件，其余未动）

## node --check 结果

```
node --check static\canvas-ext-video-clip.js  →  SYNTAX OK
```

## 变更点清单

### 功能 1：timeline 点击 seek（播放器进度条式）

- 重写 `.feng-clip-timeline`（`#fengClipTimeline`）的 click 处理（原 handler 仅点击段块时选中）：
  - `ratio = clamp((e.clientX - rect.left) / rect.width, 0, 1)`，`t = ratio * state.duration`，`source.currentTime = t`（seek，timeupdate 自动更新播放头与时钟）。
  - 遍历 `bounds()`（`[0,...splits,duration]`），`t` 落在段 `i` 范围内（含 ±1e-6 容差）时 `state.selected = i`，保持"点击段块选中"既有交互；点击灰色已删段仍触发"恢复"（从 deleted 移除 + pushHistory toggleDelete）。
  - 段块 `.feng-clip-seg-block` 本就无独立 handler/stopPropagation，点击冒泡到 timeline 统一处理；点击块间空隙/空白处同样 seek+选中，无需改动块元素。
  - `renderTimeline()` 末尾的 `updatePlayhead()` 读取已同步的 `currentTime`，播放头即时跟随。
- CSS：`.feng-clip-timeline` 增加 `cursor:pointer`。

### 功能 2：视频区域拖拽调高

- 弹窗 HTML：`.feng-clip-source` 改为容器 div，内部为 `<video id="fengClipSource">`（原 id/class 属性不变，video 引用 `#fengClipSource` 不受影响）+ 底部手柄 `<div class="feng-clip-resize-handle" title="拖动调整视频高度">`。
- 拖拽逻辑（pointer 事件）：
  - `pointerdown`：`preventDefault` + `stopPropagation` + `setPointerCapture(pointerId)`（try/catch 兜底），记录 `startY`、`startH = sourceBox.offsetHeight`、`maxH`。
  - `window pointermove`：`h = clamp(startH + (e.clientY - startY), 120, maxH)`，`sourceBox.style.height = h + 'px'`（内联 height 覆盖默认 CSS）。
  - `window pointerup / pointercancel`：结束拖拽（dragState = null）。
  - clamp 上限：普通模式 `min(700, innerHeight * 0.7)`；全屏（panel 含 `is-fullscreen`）`min(700, innerHeight * 0.85)`。
- CSS：
  - `.feng-clip-source`（容器）：`position:relative; width:100%; height:280px; background:#000; border-radius:8px; overflow:hidden; flex:none`（默认高度 280px 保持不变，拖拽后内联覆盖）。
  - `.feng-clip-source video`：`display:block; width:100%; height:100%; max-height:100%; object-fit:contain`（随容器缩放、保持比例居中）。
  - `.feng-clip-resize-handle`：绝对定位于容器底部，`height:10px`，`cursor:ns-resize`，半透明深色横条（`rgba(15,23,42,.45)`）+ 居中白色 grip 条（::before），hover 变亮（`rgba(79,140,255,.6)` + grip 白色），`z-index:5` 高于 video，`touch-action:none` 支持触摸。
  - 全屏：`.feng-clip-panel.is-fullscreen .feng-clip-source` 的 `max-height` 由 `60vh` 调整为 `85vh`，保证拖拽内联 height（上限 `min(700, innerHeight*0.85)` = ≤85vh）不会被 CSS max-height 截断，全屏下拖拽同样生效。

## 未改动部分

- IIFE、幂等守卫（`window.__fengVideoClipInstalled`）、`.feng-clip-*` 前缀：保持。
- 提交/轮询（submitTask/pollTask/showResult）、键盘（C/Del/Ctrl+Z/空格/←→）、裁剪（splitAt/toggleDeleteSelected/undo）、按钮、全屏切换逻辑：未动。
- 文件由 730 行增至 773 行。
