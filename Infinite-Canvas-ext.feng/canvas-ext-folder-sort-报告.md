# 画布列表页「项目文件夹」拖拽排序 — 交付报告

**交付文件**：`static/canvas-ext-folder-sort.js`（新建，唯一改动文件）
**目标页面**：`/static/canvas-list.html` 左侧侧边栏 `#projectList`
**状态**：✅ 完成，`node --check` 通过

---

## 1. 拖拽实现方式

- **整体结构**：IIFE + `window.__fengFolderSortInstalled` 幂等守卫；页面守卫 `location.pathname` 匹配 `canvas-list` 才激活；`#projectList` 不存在则退出。
- **事件模型**：参照官方 `attachCardDrag`（canvas-list.js L427-463）的 mousedown + document 级 mousemove/mouseup 范式：
  - `mousedown` 事件委托在 `#projectList`（static 元素，`renderProjects` 重建行后委托依然有效）；
  - 按住 `.ws-project-row` 记录起点，超过 **5px 阈值** 才判定为拖拽（与卡片拖拽阈值一致）；
  - 拖拽中在 document 上监听 mousemove/mouseup（保证指针移出行外仍能跟随/松手）。
- **排序算法**：拖拽时用二分查找（按各行 `getBoundingClientRect()` 纵向中点）计算插入位置，被拖拽行就地 `insertBefore`/`appendChild` 实时重排（拖到哪、行就在哪）。
- **视觉反馈**：注入单个 `<style id="feng-fs-style">`（类名统一 `feng-fs-*` 前缀）：
  - 行常态 `cursor: grab`（覆盖原 `cursor: pointer`，仅此一处样式改动）；
  - 拖拽中 `feng-fs-dragging`：半透明 + `--soft` 底色 + 虚线描边；
  - 目标行 `feng-fs-drop-before`：行上沿 2px 主题色插入线（占位线）。
- **健壮性**：`mousemove` 中检测 `drag.row.isConnected`（拖拽中列表被重绘则安全中止）与 `e.buttons`（窗口外松开后移回时自动清理）；每次 mousedown 前先移除残留监听，避免重复绑定。

## 2. 持久化逻辑

- 松手后收集 `#projectList` 下全部 `.ws-project-row` 的 `dataset.projectId` 得到顺序数组（`#trashEntry` 回收站是 `#projectList` 的兄弟节点，**天然不参与**）。
- 与拖动前顺序比对（`baseline`），**顺序未变则跳过网络请求**。
- 按新顺序 `0..n-1` **串行**逐个 `POST /api/projects/{id}`，body `{"order": idx}` —— 与官方 `renameProject`（L325-338）同一调用范式（`encodeURIComponent` + `Content-Type: application/json`）；任一失败即中断并 `console.error` + 官方 `setStatus` toast（"排序保存失败"）。
- 成功后**不调用 `renderProjects` 全量重绘**（本地 DOM 已是最新顺序）；仅做防御性同步：把全局 `projects` 数组就地 splice 重排并更新各项目 `order` 字段（`typeof projects === 'undefined'` 保护，官方代码未加载时静默跳过），确保后续 `selectProject` → `renderProjects` 不会把顺序"弹回"旧序。成功时 toast "已保存排序"。

## 3. 与行点击的冲突处理

调研确认（canvas-list.js）：行选中是 **`row.onclick` 直接绑定**（L244-247，`e.target.closest('.ws-proj-act')` 则跳过），click 事件在 mousedown+mouseup 之后触发，无法在 mouseup 里 `preventDefault` 拦截。

处理方案（两层）：
1. **点击抑制**：超过 5px 阈值判定为拖拽的瞬间置位 `suppressClick`，并在 `#projectList` 挂 **capture 阶段** click 监听 —— capture 先于目标行 `row.onclick` 执行，`stopPropagation()` 吞掉这次点击 → 拖拽结束不会误触发 `selectProject`；click 未触发（如窗口外松开）时用 `setTimeout(0)` 复位标志，不影响下一次正常点击。
2. **不启动拖拽的场景**：mousedown 落在 `.ws-proj-act`（重命名/删除按钮）、行内存在重命名输入框（`input`）、列表存在删除确认框（`.ws-project-confirm`）、行数 < 2 —— 全部保持官方行为原样。

因此：轻点 = 正常选中项目（`selectProject`）；按住拖动 ≥5px = 排序（不触发选中）；按钮/输入框内的操作不受任何影响。

## 4. 共存性

- 未修改任何其他文件（官方/同事代码零改动）。
- 事件全部委托在 `#projectList` 上，不触碰行内 `onclick`、重命名/删除按钮绑定。
- 样式仅一个注入 `<style>`（id `feng-fs-style`），类名 `feng-fs-*` 前缀，不影响 `ws-*` 官方样式。
- 持久化复用官方接口与官方 `setStatus`/`langIsEn` 全局函数（存在才调用）。

## 5. node --check 结果

```
node --check static\canvas-ext-folder-sort.js  →  SYNTAX OK（退出码 0）
```
