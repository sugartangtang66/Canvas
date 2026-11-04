# 剪辑器增强 Spec（v1）：全屏 / 空格播放 / 逐帧步进

> 目标文件：
> - 后端：`Infinite-Canvas-ext.feng/feng_services/video_clip_service.py`、`Infinite-Canvas-ext.feng/feng_routers/video_clip_ext.py`
> - 前端：`Infinite-Canvas-ext.feng/static/canvas-ext-video-clip.js`
> 只动这三个文件，其余目录一律不碰。

## 一、后端：probe API（提供精确帧率）

### 1.1 `video_clip_service.py` 新增 `probe_video(source_url) -> dict`

```python
def probe_video(source_url: str) -> dict:
    """ffprobe 探测视频：返回帧率/时长/分辨率/编码，供剪辑器逐帧导航。"""
    try:
        path = _resolve_source_path(source_url)   # 复用现有函数（含远程下载）
    except Exception as e:
        return {"ok": False, "error": f"源视频不可用: {e}"}
    cmd = [ffmpeg_bin(), "-v", "error", "-select_streams", "v:0",
           "-show_entries", "stream=r_frame_rate,width,height,codec_name",
           "-show_entries", "format=duration",
           "-of", "json", path]
    # 注意：这里用 ffprobe 可执行文件，不是 ffmpeg！新增 helper：
    #   def ffprobe_bin(): 与 FFMPEG 解析方式一致（shutil.which("ffprobe")，找不到则 ffmpeg 同目录 ffprobe.exe，都没有则 None）
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=30).stdout
        data = json.loads(out)
        stream = (data.get("streams") or [{}])[0]
        fps = 30.0
        rfps = str(stream.get("r_frame_rate") or "")
        if "/" in rfps:
            num, den = rfps.split("/", 1)
            num, den = float(num), float(den)
            fps = num / den if den else 30.0
        return {
            "ok": True,
            "fps": round(fps, 3),
            "duration": float(data.get("format", {}).get("duration") or 0),
            "width": int(stream.get("width") or 0),
            "height": int(stream.get("height") or 0),
            "codec": str(stream.get("codec_name") or ""),
        }
    except Exception as e:
        return {"ok": False, "error": f"ffprobe 失败: {e}"}
```

要点：
- 复用现有 `_resolve_source_path`（本地/远程 URL → 本地路径）
- 帧率解析：`r_frame_rate` 形如 `30000/1001`（→29.97）、`25/1`（→25）
- ffprobe 可执行文件解析与现有 `FFMPEG` 解析同风格（新增 `ffprobe_bin()`，找不到返回 None 且 probe 返回 ok:False）

### 1.2 `video_clip_ext.py` 新增路由（必须注册在 `/{task_id}` 之前）

```python
@router.get("/probe")
async def probe_clip_video(url: str = Query(...)):
    return video_clip_service.probe_video(url)
```

注意路由顺序：FastAPI 按注册顺序匹配，`/probe` 必须写在 `GET /{task_id}` 之前，否则会被 task_id 捕获。

## 二、前端：全屏 / 空格 / 逐帧 / 帧号

### 2.1 state 增加

```js
state.fps = 30;          // probe 后更新为真实帧率
state.frame = 0;         // 当前帧号（仅显示用，currentTime*fps）
```

### 2.2 打开弹窗时探测帧率

`openClipModal` 内（loadedmetadata 之前或之后均可）异步执行：

```js
fetch(`/api/custom/video-clips/probe?url=${encodeURIComponent(currentClipUrl)}`, { cache: 'no-store' })
  .then(r => r.json()).then(d => { if (d.ok && d.fps > 0) { state.fps = d.fps; renderClock(); } })
  .catch(() => {});
```

### 2.3 键盘（在现有 onKeydown 中追加，保持 input/textarea 忽略防护）

- **空格**（`e.key === ' '`，无修饰键）：`e.preventDefault()`（防页面滚动）；`source.paused ? source.play().catch(()=>{}) : source.pause()`
- **←**（`e.key === 'ArrowLeft'`，无修饰键）：`e.preventDefault()`；`source.pause()`；`source.currentTime = Math.max(0, source.currentTime - 1/state.fps)`
- **→**（`e.key === 'ArrowRight'`）：同上，`Math.min(state.duration, currentTime + 1/state.fps)`

### 2.4 时间戳行显示帧号

时钟元素 `#fengClipClock` 显示格式改为：

```
00:12.34 · 帧 371  (30fps)
```

- 秒显示到**百分位**（`r.toFixed(2)`）
- 帧号 = `Math.round(currentTime * fps)`
- fps 未知（probe 失败）时仅显示时间，不显示帧号
- 新增小元素 `#fengClipFrameInfo`（或并入 clock 文本），用现有 clockT 改造为 `clockT(s, fps)`：fps>0 时附加帧号

### 2.5 全屏模式

- 工具行（`.feng-clip-toolrow`）追加按钮：`<button id="fengClipFullscreen" class="feng-clip-btn">全屏</button>`（点击 toggle，文案 全屏/还原）
- 点击后：`modal.querySelector('.feng-clip-panel').classList.toggle('is-fullscreen')`；按钮文案切换；`renderTimeline()`（保证宽度自适应，timeline 用百分比布局天然自适应，无需重算）
- CSS（style 注入块追加）：

```css
.feng-clip-panel.is-fullscreen{width:100vw;height:100vh;max-height:100vh;border-radius:0}
.feng-clip-panel.is-fullscreen .feng-clip-source{max-height:60vh}
.feng-clip-panel.is-fullscreen .feng-clip-body{overflow:hidden}
.feng-clip-panel.is-fullscreen .feng-clip-timeline{height:64px}
.feng-clip-panel.is-fullscreen .feng-clip-clock{font-size:22px}
```

- 全屏时视频区域更大（`max-height:60vh`），时间轴更宽更高，利于精确定位
- 还原按钮同位置（toggle 回原样）

### 2.6 提示文案更新

`i18n.selHint` 改为：
`点击时间轴片段选中；C 分隔 / Del 删除 / Ctrl+Z 撤回 / 空格播放暂停 / ←→ 逐帧 / 全屏按钮放大`

## 三、实现约束

- 不改后端裁切/回写逻辑；probe 为纯新增
- 不引入外部依赖（ffprobe 已在系统 PATH）
- 保持 IIFE 结构、幂等守卫、.feng-clip-* 前缀样式
- 完成后运行 `node --check` 与 `py_compile` 验证语法
