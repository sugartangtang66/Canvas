# A · 四宫格开发评审

1. 整个目录复制到独立交付目录，每批一份；不在技能目录运行。Windows + Python 3.10+，仅标准库。优先使用 `.venv/Scripts/pythonw.exe`，也可设置 `REVIEW_PYTHONW`，最后查 PATH。
2. 修改 `config.json`：`mediaRoot` 指向现有素材根目录（默认 images，须存在），`batch` 指向 `batch.json`，`dataDir` 指向本批独享的可写目录，`port` 为 0 自动分配或指定空闲端口，`photoshop` 可填 Photoshop.exe 完整路径，不填仍可评审。路径相对配置文件，也可用绝对路径；Windows JSON 建议用正斜杠。
3. 替换 `batch.json` 的虚构示例。数组每项包含唯一 id、品牌 brand、整数款号 num、只读 ref.rel 与非空 images 数组；每张填写 no、rel。所有 rel 为素材根目录下唯一相对路径，使用正斜杠；候选只填可编辑 PNG，不填生产队列文件、参考或链接。无需复制素材。改清单顺序、路径或款式后需新建数据目录，旧记录先备份、核对图位后迁移。
4. 双击 `start_review.cmd`，重复启动复用同一实例。不要直接打开 HTML；配置变更前先从左栏停止助手。启动异常查看 `logs/launcher.log`、`logs/server.log` 和 `logs/startup.log`。也可在独立副本运行 `python -B -X utf8 server.py`，从 logs/instance.json 获取本机端口。
5. 点击图片进入滑动/并排对比，滚轮缩放、拖动平移、点百分比复位。PS 按钮先作同目录「副本版本」递增备份，再派发打开；实际保存同名 PNG 后刷新，另存 PSD 不更新。派发不代表已打开。
6. 标记、取消或备注后等右上角确认保存；默认主文件 `data/reviews.json`，上一版 `data/backups/reviews.previous.json`，冲突双方 `data/conflicts/`。失败点状态重试，关闭前先导出未保存记录。外部修改须保留结构，编辑备注时暂停读取。导入仅接受相同批次的 hat-review/v2 导出，旧无批次标识文件不可直接导入。业务 Excel 不在本模板内自动更新。
