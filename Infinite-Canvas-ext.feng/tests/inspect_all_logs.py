import json
import os
import glob
from datetime import datetime, timedelta

canvas_dir = r"F:\代码&工具\Canvas\Infinite-Canvas\data\canvases"
canvas_files = glob.glob(os.path.join(canvas_dir, "*.json"))

now = datetime.now()
thirty_days_ago = now - timedelta(days=30)
cutoff_ts = thirty_days_ago.timestamp()

total_canvases = len(canvas_files)
total_logs = 0
logs_recent_30d = 0
logs_older_30d = 0
canvases_with_logs = 0
today_str = now.strftime("%Y-%m-%d")
logs_today = 0

def parse_time(log):
    # Try various time fields: createdAt, created_at, timestamp, time
    for key in ["createdAt", "created_at", "timestamp", "time"]:
        val = log.get(key)
        if not val:
            continue
        if isinstance(val, (int, float)):
            if val > 1e11: # ms
                return datetime.fromtimestamp(val / 1000.0)
            return datetime.fromtimestamp(val)
        if isinstance(val, str):
            # Try ISO format or YYYY-MM-DD or standard formats
            val_clean = val.replace("Z", "").replace("T", " ")
            for fmt in ["%Y-%m-%d %H:%M:%S", "%Y/%m/%d %H:%M:%S", "%Y-%m-%d"]:
                try:
                    return datetime.strptime(val_clean.split(".")[0], fmt)
                except Exception:
                    pass
    return None

per_canvas_stats = []

for cpath in canvas_files:
    fname = os.path.basename(cpath)
    try:
        with open(cpath, "r", encoding="utf-8") as f:
            data = json.load(f)
        name = data.get("name", fname)
        logs = data.get("logs", [])
        if not isinstance(logs, list):
            continue
        if len(logs) > 0:
            canvases_with_logs += 1
            recent = 0
            older = 0
            today_count = 0
            for log in logs:
                dt = parse_time(log)
                if dt:
                    if dt >= thirty_days_ago:
                        recent += 1
                        if dt.strftime("%Y-%m-%d") == today_str:
                            today_count += 1
                    else:
                        older += 1
                else:
                    # unknown time, treat as older or check format
                    older += 1
            total_logs += len(logs)
            logs_recent_30d += recent
            logs_older_30d += older
            logs_today += today_count
            per_canvas_stats.append({
                "file": fname,
                "name": name,
                "total": len(logs),
                "today": today_count,
                "recent_30d": recent,
                "older_30d": older
            })
    except Exception as e:
        print(f"Error reading {fname}: {e}")

print(f"Total Canvas Files: {total_canvases}")
print(f"Canvases with logs: {canvases_with_logs}")
print(f"Total Logs across all canvases: {total_logs}")
print(f"Logs today ({today_str}): {logs_today}")
print(f"Logs in last 30 days: {logs_recent_30d}")
print(f"Logs older than 30 days: {logs_older_30d}")

per_canvas_stats.sort(key=lambda x: x["total"], reverse=True)
print("\nTop Canvases with logs:")
for stat in per_canvas_stats[:10]:
    print(f"- {stat['name']} ({stat['file']}): Total={stat['total']}, Today={stat['today']}, 30d={stat['recent_30d']}, Old={stat['older_30d']}")
