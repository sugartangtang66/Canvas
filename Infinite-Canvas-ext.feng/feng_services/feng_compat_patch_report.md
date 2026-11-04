# feng_compat_patch.py — 交付报告

## 目标
新建补丁模块，禁用同事插件 Infinite-Canvas-ext「复制画布时清除输出」的行为：
复制画布时保留全部输出（`images` / `generatedOutputs`），仅清理瞬态运行态键。

## 交付文件
- `F:\代码&工具\Canvas\Infinite-Canvas-ext.feng\feng_services\feng_compat_patch.py`（新建，35 行）
- 本报告：`F:\代码&工具\Canvas\Infinite-Canvas-ext.feng\feng_services\feng_compat_patch_report.md`

## 打补丁的符号（来自同事 `Infinite-Canvas-ext\routers\canvas_ext.py`，均已核对，无出入）
| 符号 | 位置 | 说明 |
|---|---|---|
| `ce.cleanup_classic_duplicate_node` | canvas_ext.py L453 | 被替换为 `_keep_outputs_classic` |
| `ce.cleanup_smart_duplicate_node` | canvas_ext.py L475 | 被替换为 `_keep_outputs_smart` |
| `ce.CANVAS_DUPLICATE_DROP_NODE_KEYS` | canvas_ext.py L30 | 被新函数引用，仅清理瞬态运行态键 |
| `ce.CANVAS_CLASSIC_GENERATOR_TYPES` | canvas_ext.py L29 | 原实现用于判定清空 `generatedOutputs`，补丁后不再使用（保留不动） |

> 要求的符号名与同事实际实现完全一致，无需按“实际为准”调整，故无差异注释。
> 关键机制：`duplicate_canvas_payload`（canvas_ext.py L493）内部按**模块全局引用**调用
> `cleanup_smart_duplicate_node`（L521）/ `cleanup_classic_duplicate_node`（L531），
> 因此 `apply()` 中 `ce.cleanup_* = ...` 的赋值对 classic 与 smart 两条复制路径同时生效。

## 行为差异（补丁 vs 原实现）
- 原 `cleanup_classic_duplicate_node`：output 节点清空 `images`/`_pending`、删 `outputLayout`；
  生成节点若有 `generatedOutputs` 或属 generator 类型则清空 `generatedOutputs`。
- 原 `cleanup_smart_duplicate_node`：清空 `generatedOutputs`；过滤掉 `generatedResult=True` 的 images。
- 补丁后：两路径均只删除 `CANVAS_DUPLICATE_DROP_NODE_KEYS`（运行态/任务态键）+ `imageComparisons`，
  smart 路径额外删除 6 个运行提示键；**全部输出（images/generatedOutputs，含 generatedResult 图片）均保留**。

## 语法检查
```
F:\代码&工具\Canvas\Infinite-Canvas\python\python.exe -m py_compile feng_services\feng_compat_patch.py
=> PY_COMPILE_OK（退出码 0，无语法错误）
```
> py_compile 仅做语法编译、不执行 import，因此不依赖同事模块在解释器中的可导入性。

## 交付检查
- [x] 新建 `feng_compat_patch.py`，内容严格按任务给定代码（import 方式、双路径 patch 机制、注释均保留）
- [x] 未修改任何其他文件（同事 `Infinite-Canvas-ext/` 源码零改动，仅运行时 monkeypatch）
- [x] 报告列出 patch 符号名与 py_compile 结果

## 使用方式（供主代理接线）
需在应用启动时调用一次 `feng_compat_patch.apply()`（例如在 feng 服务初始化处）：
```python
from feng_services import feng_compat_patch
feng_compat_patch.apply()
```
