import json
import os
import shutil
import glob
from datetime import datetime, timedelta

CANVAS_DIR = r"F:\代码&工具\Canvas\Infinite-Canvas\data\canvases"
BACKUP_ROOT = r"F:\代码&工具\Canvas\backups"

now = datetime.now()
timestamp_str = now.strftime("%Y%m%d_%H%M%S")
backup_dir = os.path.join(BACKUP_ROOT, f"canvases_backup_{timestamp_str}")

# 1. Full Automatic Backup
os.makedirs(backup_dir, exist_ok=True)
canvas_files = glob.glob(os.path.join(CANVAS_DIR, "*.json"))
for f in canvas_files:
    shutil.copy2(f, backup_dir)
print(f"[*] 全量自动备份已完成: 备份了 {len(canvas_files)} 个画布文件至 -> {backup_dir}")

# 2. Cleanup logs older than 30 days
thirty_days_ago = now - timedelta(days=30)
cutoff_str = thirty_days_ago.strftime("%Y-%m-%d %H:%M:%S")

def parse_time(log):
    for key in ["createdAt", "created_at", "timestamp", "time"]:
        val = log.get(key)
        if not val:
            continue
        if isinstance(val, (int, float)):
            if val > 1e11:
                return datetime.fromtimestamp(val / 1000.0)
            return datetime.fromtimestamp(val)
        if isinstance(val, str):
            val_clean = val.replace("Z", "").replace("T", " ")
            for fmt in ["%Y-%m-%d %H:%M:%S", "%Y/%m/%d %H:%M:%S", "%Y-%m-%d"]:
                try:
                    return datetime.strptime(val_clean.split(".")[0], fmt)
                except Exception:
                    pass
    return None

total_before = 0
total_after = 0
modified_files = 0
skipped_files = []

for cpath in canvas_files:
    fname = os.path.basename(cpath)
    try:
        with open(cpath, "r", encoding="utf-8") as f:
            content = f.read().strip()
            if not content:
                skipped_files.append((fname, "空文件"))
                continue
            data = json.loads(content)
        
        logs = data.get("logs", [])
        if not isinstance(logs, list) or len(logs) == 0:
            continue
        
        kept = []
        for log in logs:
            dt = parse_time(log)
            if dt and dt >= thirty_days_ago:
                kept.append(log)
        
        total_before += len(logs)
        total_after += len(kept)
        
        if len(kept) != len(logs):
            data["logs"] = kept
            with open(cpath, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
            modified_files += 1
    except Exception as e:
        skipped_files.append((fname, str(e)))

print("\n=== 日志清理执行结果 ===")
print(f"30 天截止时间点: {cutoff_str}")
print(f"扫描画布文件总数: {len(canvas_files)}")
print(f"修改并精简的画布文件数: {modified_files}")
print(f"清理前日志总数: {total_before}")
print(f"清理后保留日志总数 (近30天): {total_after}")
print(f"成功清除过往历史日志: {total_before - total_after} 条")
if skipped_files:
    print(f"跳过的异常/空文件: {skipped_files}")
