# 多视图实时评审（Windows）

适用：同一方案有任意数量的视角，生成过程中就要选用、标记重生、备注和精修。只读生产状态，不提交生图。每批把本目录源码复制到独立可写目录运行；不要在技能库里产生业务数据。

1. Python 3.10+，需 Pillow ≥ 9.1 和 openpyxl。启动器依次采用环境变量 `REVIEW_PYTHONW` 指定的完整路径、本目录 `.venv/Scripts/pythonw.exe`、PATH 中的 pythonw.exe。
2. `REVIEW_OUTPUT_DIR` 指向现有素材根（默认本目录 `images`），`REVIEW_STATE_DIR` 指向清单目录（默认 `state`）。环境变量用绝对目录。无需复制图片。创建 UTF-8 的 `state/plan.json`，例：

```json
[{"key":"方案 A","brand":"系列一","style":"A","ref":"参考/A.jpg","views":[
  {"id":"001-0","view":"正面","png":"成图/A-front.png"},
  {"id":"001-1","view":"侧面","png":"成图/A-side.png"}
]}]
```

方案 key 全局唯一；brand、style 可省。图位 ID 为两段数字用短横线连接，唯一、稳定、不可重新分配。路径相对于素材根，按磁盘实际大小写填写。参考 JPG/PNG/WebP 需已存在，生成 PNG 可待产出，必须逐图指定不同路径。可选同目录 `<id>.json` 只读状态，如 `{"task":true}` 进行中、`{"uncertain":true}` 待确认；有效图片优先。启动后清单固定，换批或更改映射请用新目录和空台账。

**完成后才知道时间戳文件名**：将一个视角改为 `{"id":"001-0","view":"正面","folder":"成图","prefix":"A-front_"}`，不填 png。生产端写入 `state/001-0.json`，例如 `{"file":"成图/A-front_20300101.png"}`。file 可为素材根相对路径或该目录内的绝对路径；只收指定目录直属、前缀完全匹配的 PNG，前缀不可与其他图位或参考图重叠。状态未就绪时不猜最新文件，不修改生产状态。若生产计划格式不同，在独立清单目录转换并同步状态，不覆盖生产计划。

3. 双击 `start_review.cmd`，不要直开 HTML。使用回环地址和自动端口，可用 `REVIEW_PORT` 指定空闲端口。重复启动复用本实例；更改配置前点「停止助手」。未打开请检查 `logs` 下 launcher、bootstrap、startup、server 日志。`REVIEW_APP_DIR` 可独立指定每批运行目录（data 和服务日志），默认源码所在目录。
4. 选「全部计划」看待产图位。点击成图滑动/并排对比、滚轮缩放、拖动、切视角。PS 可选：将 `REVIEW_PHOTOSHOP` 设为 Photoshop.exe 完整路径，或在源码旁配置 `ps_config.json` 的 `photoshop_exe` 字段。仅打开 `data/精修/<id>/generated` 下精修副本，同级 `副本版本` 递增备份；保存该 PNG 自动更新，精修优先于生产图。
5. `data/实时评审台账.xlsx` 是主记录，Excel 仅改「评审记录」J–M 和 R 列，保存关闭后回读。选用、重生与暂放互斥。`data/reviews.json` 是自动生成的只读快照，不反向导入。占用时关闭 Excel 后重试；冲突时先比对再选用网页或表格，未保存不要退出。恢复时停助手，另存故障文件，再用 `data/备份` 的上一版恢复。不要把运行数据、路径配置、日志或素材放回模板。


## 2026-12-30 · 多视图暂放与回传
已有成图可暂放，下载对应原始参考（四宫格不拼接），在暂放筛选中回传静态 PNG/JPEG/WebP（64 MiB、4000 万像素以内）。写入精修副本并回到待评审；旧台账追加 R 列。合成样例已验证，未联调真实 PS；不取消已提交的生成。
