# Feng 插件离线自动化测试

## 快速运行

在 Windows 仓库根目录运行：

```powershell
.\Infinite-Canvas-ext.feng\run-tests.bat all
```

也可以只跑某个优先级或组合运行：

```powershell
.\Infinite-Canvas-ext.feng\run-tests.bat p0
.\Infinite-Canvas-ext.feng\run-tests.bat p1
.\Infinite-Canvas-ext.feng\run-tests.bat p2
.\Infinite-Canvas-ext.feng\run-tests.bat p0 p1
.\Infinite-Canvas-ext.feng\run-tests.bat p1 -v
```

使用其他 Python 时：`python -B -X utf8 Infinite-Canvas-ext.feng/tests/run_tests.py all`。

## 目录

- `features/p0/`：加载、层间兼容、保存守卫、媒体清理、请求次数与脱敏。
- `features/p1/`：抠图、放大、扩图、PS 联动、视频剪辑、级联。
- `features/p2/`：撤销重做、多选复制、工作流收藏、路由、面板。
- `support/`：独立模块加载、临时路径和 Node 离线测试执行辅助。

## 安全边界

入口只发现 `tests/features/p0|p1|p2` 下的 Python `test_*.py` 与 JS `*.test.js`；不会运行 Feng 根目录旧的自测、浏览器脚本、日志清理器或可能实调 API 的文件。启动时在 Python 进程阻断套接字连接、DNS 与 UDP 发送，仅允许 Windows asyncio 在标准库 `socketpair()` 内建立的本地唤醒连接。Node 测试进程用预加载保护阻断 `fetch`、TCP、UDP 和 DNS；生产 API 必须 mock。

测试代码须将插件的持久化和输出路径替换为临时目录，必要时用内存 `main` stub 隔离官方主程序；不得启动或重启画布服务、改动真实 canvas/data/output、启动 Photoshop、调用模型 API。前端逻辑通过 Node VM / built-in test 模拟，不依赖浏览器或新装第三方测试库。

目前实际加载的 `features/cascade-fix/script.js` 在原版画布接口模拟下会返回成功但不调度节点：脚本调用 `runNode`，原版接口提供 `runCascadeNodeByType` / `runCascadeNodeWithLoopContext`。对此留有一个**显式跳过**的适配验收用例，不修改产品代码；P1 其余级联行为用提供 `runNode` 的适配夹具验证。修好生产适配后应移除跳过，并把该项改为必须通过。

旧 `selftest_*` 与 `browser_*` 脚本保留原样，**不属于本 runner 的默认发现范围**。此前既有改动不由这次测试提交代管。

## 扩充新测试

Python 测试命名为 `test_*.py`，放到对应 P0/P1/P2 目录，使用标准库 `unittest`。JavaScript 测试命名为 `*.test.js`，同样按类别存放并用 Node 内置 `node:test`。每个优先级可独立执行；全量测试由 runner 统一运行。使用 `--pattern` 时，模式同时作用于 Python 文件名和 JS 文件名。
