import json
import os
import glob
from datetime import datetime, timedelta

canvas_dir = r"F:\代码&工具\Canvas\Infinite-Canvas\data\canvases"
canvas_files = glob.glob(os.path.join(canvas_dir, "*.json"))

now = datetime.now()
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
files_to_update = 0

for cpath in canvas_files:
    fname = os.path.basename(cpath)
    try:
        with open(cpath, "r", encoding="utf-8") as f:
            data = json.load(f)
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
            files_to_update += 1
    except Exception as e:
        print(f"Error {fname}: {e}")

print("=== Dry-run Cleanup Analysis ===")
print(f"30-day Cutoff Date: {cutoff_str}")
print(f"Total files with logs: {len(canvas_files)}")
print(f"Files that will be trimmed: {files_to_update}")
print(f"Total logs before: {total_before}")
print(f"Total logs after cleanup (<=30 days): {total_after}")
print(f"Total old logs to remove: {total_before - total_after}")
