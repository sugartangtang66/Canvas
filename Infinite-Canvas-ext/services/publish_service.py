"""Local TK job storage and the boundary to the session-backed BC worker."""
from __future__ import annotations
import hashlib
import copy
import json
import os
import re
import shutil
import subprocess
import sys
import threading
from datetime import datetime, timezone, timedelta
from pathlib import Path
from urllib.parse import urlparse
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
UPLOADS = DATA / "uploads"
BC_UPLOADS = UPLOADS / "bc"
JOBS = DATA / "publish-jobs"
MAX_BYTES = 64 * 1024 * 1024
TERMINAL = {"confirmed", "failed", "unknown"}

class PublishError(Exception):
    pass

def now():
    return datetime.now(timezone.utc).isoformat()

def normalize_caption(value):
    """Keep spreadsheet captions on one line, including escaped line breaks."""
    for escaped in (r"\r\n", r"\n", r"\r"):
        value = value.replace(escaped, " ")
    return " ".join(value.split())

def file_sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()

def resolve_video(value):
    text = str(value or "").strip()
    if not text:
        raise PublishError("请选择视频，或连接一个视频节点")
    if text.startswith(("http://", "https://")):
        parsed = urlparse(text)
        if parsed.hostname not in {"localhost", "127.0.0.1", "::1"}:
            raise PublishError("请先将远程视频保存到画布本地素材，或选择本地视频")
        text = parsed.path
    if text.startswith("/api/tk/media/"):
        name = text.split("?", 1)[0].rsplit("/", 1)[-1]
        if not re.fullmatch(r"[a-f0-9]{32}\.(mp4|mov|m4v|webm|mkv)", name):
            raise PublishError("视频地址无效")
        result = next((candidate for candidate in (BC_UPLOADS / name, UPLOADS / name) if candidate.is_file()), BC_UPLOADS / name)
    elif text.startswith(("/assets/", "/output/", "/api/storage-files/")):
        upstream = sys.modules.get("main")
        result = None
        for helper in ("local_media_path_from_url", "output_file_from_url"):
            fn = getattr(upstream, helper, None)
            if fn:
                try:
                    result = fn(text)
                    if result:
                        break
                except Exception:
                    pass
        if not result:
            raise PublishError("画布视频文件不存在，请重新选择素材")
        result = Path(result)
    else:
        result = Path(text)
        if not result.is_absolute():
            raise PublishError("请使用已保存的画布视频或本地视频完整路径")
    if not text.startswith(("/api/tk/media/", "/assets/", "/output/", "/api/storage-files/")):
        raise PublishError("素材路径无效：请使用画布资源地址或先上传到 TK")
    if not result.is_file():
        raise PublishError("视频文件不存在，请重新选择视频")
    if result.suffix.lower() not in {".mp4", ".mov", ".m4v", ".webm", ".mkv"}:
        raise PublishError("请选择视频文件，建议使用 H.264/AAC 编码的 MP4")
    if not 0 < result.stat().st_size <= MAX_BYTES:
        raise PublishError("当前视频大小限制为 64 MiB，请压缩后重试")
    return str(result.resolve())

def resolve_cover(value):
    text = str(value or "").strip()
    if not text:
        return ""
    if text.startswith("/api/tk/media/"):
        name = text.split("?", 1)[0].rsplit("/", 1)[-1]
        if not re.fullmatch(r"[a-f0-9]{32}\.(jpg|png)", name):
            raise PublishError("封面地址无效")
        result = next((candidate for candidate in (BC_UPLOADS / name, UPLOADS / name) if candidate.is_file()), BC_UPLOADS / name)
    elif text.startswith(("/assets/", "/output/", "/api/storage-files/")):
        upstream = sys.modules.get("main")
        result = None
        for helper in ("local_media_path_from_url", "output_file_from_url"):
            fn = getattr(upstream, helper, None)
            if fn:
                try:
                    result = fn(text)
                    if result:
                        break
                except Exception:
                    pass
        if not result:
            raise PublishError("画布封面文件不存在，请重新选择图片")
        result = Path(result)
    else:
        result = Path(text)
        if not result.is_absolute():
            raise PublishError("请使用已保存的画布图片或图片完整路径")
    if not text.startswith(("/api/tk/media/", "/assets/", "/output/", "/api/storage-files/")):
        raise PublishError("封面路径无效：请使用画布资源地址或先上传到 TK")
    if not result.is_file():
        raise PublishError("封面图片不存在，请重新选择")
    if result.suffix.lower() not in {".jpg", ".png"}:
        raise PublishError("BC 自定义封面仅支持 JPG 或 PNG")
    if not 0 < result.stat().st_size <= 5 * 1024 * 1024:
        raise PublishError("封面图片大小限制为 5 MiB")
    return str(result.resolve())

class PublishService:
    def __init__(self, job_dir=JOBS):
        self.job_dir = Path(job_dir)
        self.job_dir.mkdir(parents=True, exist_ok=True)
        self.guard = threading.RLock()
        self.jobs = {}
        self.account_locks = {}
        self.worker = ROOT / "tools" / "bc_publisher_worker.cjs"
        self.node = shutil.which("node") or "node"
        self.account_cache = None
        self.account_cache_time = None
        self.account_guard = threading.Lock()
        # Account refreshes are expensive (each starts a Node/CDP worker). Keep
        # one in flight and let concurrent callers share its result.
        self.account_refresh = None
        for file in self.job_dir.glob("*.json"):
            if file.name.endswith("-attempt.json"):
                continue
            try:
                job = json.loads(file.read_text(encoding="utf-8"))
                if not isinstance(job.get("request"), dict) or not job.get("id"):
                    continue
                if job.get("status") not in TERMINAL:
                    job.update(status="unknown", stage="interrupted", error="服务已重启，请先回查结果，勿重复提交")
                    self._persist(job)
                self.jobs[job["id"]] = job
            except (OSError, ValueError, TypeError):
                continue

    def _persist(self, job):
        job["updated_at"] = now()
        target = self.job_dir / f"{job['id']}.json"
        temporary = target.with_suffix(".tmp")
        temporary.write_text(json.dumps(job, ensure_ascii=False, indent=2), encoding="utf-8")
        temporary.replace(target)

    def _public(self, job):
        return {k: v for k, v in job.items() if k not in {"fingerprint", "request"}}

    def get(self, task_id):
        with self.guard:
            job = self.jobs.get(task_id)
            if not job:
                raise PublishError("找不到该排期任务")
            return self._public(job)

    def accounts(self, force=False):
        """Read BC accounts with a single in-flight refresh.

        The worker call stays outside account_guard so unrelated cache reads do
        not block for the full CDP/network timeout. Concurrent refresh callers
        wait for and reuse the active call's result.
        """
        with self.account_guard:
            if not force and self.account_cache_time and (datetime.now(timezone.utc) - self.account_cache_time).total_seconds() < 30:
                return self.account_cache
            refresh = self.account_refresh
            owner = refresh is None
            if owner:
                refresh = {"event": threading.Event(), "result": None, "error": None}
                self.account_refresh = refresh

        if not owner:
            if not refresh["event"].wait(135):
                raise PublishError("BC account refresh timed out")
            if refresh["error"] is not None:
                raise refresh["error"]
            return refresh["result"]

        try:
            result = self._invoke("accounts", {}, timeout=120)
            if not result.get("ok"):
                raise PublishError(result.get("error") or "BC account request failed")
            data = result.get("data", {})
            data["accounts"] = [{k: a.get(k, "") for k in ("unique_id", "bs_id", "bc_id", "id", "name", "permission_codes")} for a in data.get("accounts", [])]
            diagnostics = data.get("accountDiagnostics")
            if isinstance(diagnostics, dict):
                data["accountDiagnostics"] = {k: diagnostics[k] for k in ("sourcePage", "requestContext", "returnedCount", "validCount", "invalidCount", "duplicateCount") if k in diagnostics}
            with self.account_guard:
                self.account_cache = data
                self.account_cache_time = datetime.now(timezone.utc)
                refresh["result"] = data
            return data
        except Exception as error:
            with self.account_guard:
                refresh["error"] = error
            raise
        finally:
            with self.account_guard:
                if self.account_refresh is refresh:
                    self.account_refresh = None
                refresh["event"].set()

    def create(self, request):
        key = str(request.get("request_id") or "")
        if not re.fullmatch(r"[A-Za-z0-9_-]{8,100}", key):
            raise PublishError("请求编号无效，请刷新节点后重试")
        config = {k: request.get(k) for k in ("video_path", "cover_path", "account", "bs_id", "bc_id", "caption", "schedule_time_iso", "is_aigc", "brand_content_toggle")}
        for field in ("account", "bs_id", "bc_id"):
            if not isinstance(config[field], str) or not config[field] or len(config[field]) > 200:
                raise PublishError("请选择有效的 TK 账号")
        if not isinstance(config["caption"], str) or len(config["caption"]) > 2200:
            raise PublishError("文案长度不能超过 2200 字符")
        config["caption"] = normalize_caption(config["caption"])
        if type(config["is_aigc"]) is not bool or type(config["brand_content_toggle"]) is not bool:
            raise PublishError("请明确 AI 内容和品牌内容设置")
        try:
            iso = str(config["schedule_time_iso"])
            if not re.search(r"(?:Z|[+-]\d{2}:\d{2})$", iso):
                raise ValueError()
            scheduled = datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone(timezone.utc)
        except (ValueError, TypeError):
            raise PublishError("排期时间必须包含日期、时间和时区")
        config["schedule_time_iso"] = scheduled.isoformat(timespec="seconds")
        config["video_path"] = resolve_video(config["video_path"])
        config["cover_path"] = resolve_cover(config["cover_path"])
        daily_zone = request.get("daily_timezone")
        if daily_zone is not None:
            try:
                if not isinstance(daily_zone, str):
                    raise ValueError()
                daily_zone = ZoneInfo(daily_zone)
            except (ValueError, ZoneInfoNotFoundError):
                raise PublishError("每日排期时区无效，请使用 IANA 时区名称")
            config["daily_timezone"] = daily_zone.key
        source_hash = request.get("source_sha256")
        if source_hash is not None:
            if not isinstance(source_hash, str) or not re.fullmatch(r"[a-f0-9]{64}", source_hash):
                raise PublishError("素材校验值无效")
            actual_hash = file_sha256(config["video_path"])
            if actual_hash != source_hash:
                raise PublishError("素材内容已变更，请重新核对清单")
            config["source_sha256"] = source_hash
        replaces_key = request.get("replaces_request_id")
        if replaces_key is not None:
            if not isinstance(replaces_key, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,100}", replaces_key) or replaces_key == key:
                raise PublishError("被替代的任务编号无效")
            config["replaces_request_id"] = replaces_key
        fingerprint = hashlib.sha256(json.dumps(config, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        with self.guard:
            if key in self.jobs:
                existing = self.jobs[key]
                if existing["fingerprint"] != fingerprint:
                    raise PublishError("该任务的设置已变更，请使用新的排期任务")
                return self._public(existing)
            now_utc = datetime.now(timezone.utc)
            if scheduled <= now_utc + timedelta(minutes=1):
                raise PublishError("请选择至少一分钟之后的排期时间")
            if scheduled > now_utc + timedelta(days=11):
                raise PublishError("当前 BC 仅支持未来 11 天内的排期，请调整排期时间")
            if replaces_key is not None:
                replaced = self.jobs.get(replaces_key)
                if not replaced or replaced["status"] != "confirmed" or not all(
                    replaced["request"].get(k) == config[k]
                    for k in ("account", "bc_id", "bs_id", "schedule_time_iso")
                ):
                    raise PublishError("只能替代同账号、同时间的已确认历史任务；请先回查原任务")
            for previous in self.jobs.values():
                old = previous["request"]
                same_target = all(old.get(k) == config[k] for k in ("bc_id", "bs_id", "schedule_time_iso"))
                attempted = (self.job_dir / f"{previous['id']}-attempt.json").exists()
                if previous["id"] == replaces_key:
                    # Retain the original job and attempt marker. The BC worker
                    # must still find an empty live calendar slot before upload.
                    continue
                unresolved = previous["status"] != "failed" or attempted
                same_account = all(old.get(k) == config[k] for k in ("bc_id", "bs_id"))
                if daily_zone is not None and same_account and unresolved:
                    try:
                        old_time = datetime.fromisoformat(old["schedule_time_iso"].replace("Z", "+00:00"))
                    except (ValueError, TypeError, KeyError):
                        raise PublishError("历史任务时间无法核对，请先检查该账号的本地任务")
                    if old_time.astimezone(daily_zone).date() == scheduled.astimezone(daily_zone).date():
                        raise PublishError("该账号当地日期已有任务，请先回查原任务，勿同日重复提交")
                if source_hash is not None and same_account and unresolved:
                    old_hash = old.get("source_sha256")
                    if old_hash is None and Path(old.get("video_path") or "").is_file():
                        old_hash = file_sha256(old["video_path"])
                    if old_hash == source_hash:
                        raise PublishError("该账号此素材已有任务或未知提交，请先回查，勿改日期重复提交")
                if same_target and unresolved:
                    raise PublishError("该账号和时间已有任务，请先回查原任务或调整排期时间")
            job = {"id": key, "status": "queued", "stage": "queued", "created_at": now(), "account": config["account"],
                   "schedule_time_iso": config["schedule_time_iso"], "video_name": Path(config["video_path"]).name,
                   "error": None, "result": None, "fingerprint": fingerprint, "request": config}
            self.jobs[key] = job
            self._persist(job)
            threading.Thread(target=self._run_job, args=(key, "schedule"), daemon=True).start()
            return self._public(job)

    def verify(self, task_id):
        with self.guard:
            job = self.jobs.get(task_id)
            if not job:
                raise PublishError("找不到该排期任务")
            if job["status"] not in TERMINAL:
                return self._public(job)
            job.update(status="queued", stage="verifying", error=None)
            self._persist(job)
            threading.Thread(target=self._run_job, args=(task_id, "verify"), daemon=True).start()
            return self._public(job)

    def retry(self, task_id):
        """Explicitly requeue a proven pre-submit failure using its original ID."""
        with self.guard:
            job = self.jobs.get(task_id)
            if not job:
                raise PublishError("找不到该排期任务")
            if job.get("status") != "failed":
                raise PublishError("仅允许显式重试尚未提交的失败任务；未知结果必须先回查")
            marker = self.job_dir / f"{task_id}-attempt.json"
            # Presence alone blocks retries, including malformed files and
            # dangling links; never parse or remove a write-attempt marker.
            if os.path.lexists(marker):
                raise PublishError("该任务已有写入尝试标记，禁止重试，请只读回查")
            result = job.get("result") or {}
            if not isinstance(result, dict):
                raise PublishError("历史任务证据无法核对，禁止重试")
            submit = result.get("submit") or {}
            if not isinstance(submit, dict) or submit.get("attempted") not in (None, False) or submit.get("transportUncertain"):
                raise PublishError("该任务可能已尝试提交，禁止重试，请只读回查")
            config = job["request"]
            try:
                scheduled = datetime.fromisoformat(config["schedule_time_iso"].replace("Z", "+00:00"))
                if scheduled.tzinfo is None:
                    raise ValueError()
                scheduled = scheduled.astimezone(timezone.utc)
            except (ValueError, TypeError, KeyError):
                raise PublishError("原任务排期时间无效，禁止重试")
            current = datetime.now(timezone.utc)
            if scheduled <= current + timedelta(minutes=1) or scheduled > current + timedelta(days=11):
                raise PublishError("原任务已超出当前可排期时间窗口，禁止重试")
            expected_hash = config.get("source_sha256")
            if not isinstance(expected_hash, str) or not re.fullmatch(r"[a-f0-9]{64}", expected_hash):
                raise PublishError("原任务缺少有效素材校验值，无法证明素材未变更，禁止重试")
            try:
                video = Path(config["video_path"])
                if not video.is_file() or not 0 < video.stat().st_size <= MAX_BYTES or file_sha256(video) != expected_hash:
                    raise PublishError("原任务素材不存在、大小无效或内容已变更，禁止重试")
                if config.get("cover_path") and not Path(config["cover_path"]).is_file():
                    raise PublishError("原任务封面不存在，禁止重试")
            except (OSError, KeyError, TypeError):
                raise PublishError("无法核对原任务素材，禁止重试")
            daily_zone = ZoneInfo(config["daily_timezone"]) if config.get("daily_timezone") else None
            for previous in self.jobs.values():
                if previous["id"] == task_id:
                    continue
                old = previous["request"]
                same_account = all(old.get(key) == config[key] for key in ("bc_id", "bs_id"))
                unresolved = previous.get("status") != "failed" or os.path.lexists(self.job_dir / f"{previous['id']}-attempt.json")
                if not same_account or not unresolved:
                    continue
                try:
                    old_time = datetime.fromisoformat(old["schedule_time_iso"].replace("Z", "+00:00")).astimezone(timezone.utc)
                except (ValueError, TypeError, KeyError):
                    raise PublishError("历史任务时间无法核对，禁止重试")
                if old_time == scheduled or (daily_zone and old_time.astimezone(daily_zone).date() == scheduled.astimezone(daily_zone).date()):
                    raise PublishError("原任务日期已有其他任务占用，禁止重试")
                if old.get("source_sha256") == expected_hash:
                    raise PublishError("原任务素材已有其他任务或未知提交，禁止重试")
            if os.path.lexists(marker):
                raise PublishError("该任务已有写入尝试标记，禁止重试，请只读回查")
            history = job.setdefault("retry_history", [])
            history.append({"retried_at": now(), "status": job.get("status"), "stage": job.get("stage"),
                            "error": job.get("error"), "updated_at": job.get("updated_at"),
                            "result": copy.deepcopy(job.get("result"))})
            job.update(status="queued", stage="retry_queued", error=None, result=None,
                       retry_count=len(history))
            self._persist(job)
            threading.Thread(target=self._run_job, args=(task_id, "schedule"), daemon=True).start()
            return self._public(job)

    def _run_job(self, task_id, mode):
        with self.guard:
            job = self.jobs[task_id]
            account_key = job["request"]["bc_id"] + ":" + job["request"]["bs_id"]
            account_lock = self.account_locks.setdefault(account_key, threading.Lock())
        with account_lock:
            try:
                with self.guard:
                    job.update(status="running", stage="session" if mode == "schedule" else "verifying", error=None)
                    self._persist(job)
                def progress(event):
                    with self.guard:
                        job["stage"] = str(event.get("stage") or "running")[:60]
                        self._persist(job)
                result = self._invoke(mode, {**job["request"], "task_id": task_id}, timeout=1200, progress=progress)
                data = result.get("data") or {}
                status = data.get("status")
                if status not in TERMINAL:
                    status = self._failure_status(task_id)
                with self.guard:
                    # A read-only recheck must not discard upload/submit evidence.
                    evidence = dict(job.get("result") or {})
                    if mode == "verify" and "timings" in data:
                        evidence["verificationTimings"] = data["timings"]
                        data = {k: v for k, v in data.items() if k != "timings"}
                    evidence.update(data)
                    job.update(status=status, stage=status, result=evidence or None, error=result.get("error") or data.get("error"))
                    if status == "confirmed":
                        job["error"] = None
                    self._persist(job)
            except Exception:
                with self.guard:
                    status = self._failure_status(task_id)
                    job.update(status=status, stage=status, error="任务中断，请回查结果，勿重复提交" if status == "unknown" else "BC 任务执行失败，请检查登录和网络连接")
                    self._persist(job)

    def _failure_status(self, task_id):
        return "unknown" if (self.job_dir / f"{task_id}-attempt.json").exists() else "failed"

    def _invoke(self, mode, payload, timeout, progress=None):
        options = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}
        try:
            process = subprocess.Popen([self.node, str(self.worker), mode], cwd=str(ROOT), stdin=subprocess.PIPE,
                                       stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, encoding="utf-8", **options)
        except OSError:
            return {"ok": False, "error": "无法启动 BC 服务，请确认已安装 Node.js"}
        expired = threading.Event()
        def stop():
            if process.poll() is None:
                expired.set()
                if os.name == "nt":
                    subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **options)
                else:
                    process.kill()
        timer = threading.Timer(timeout, stop)
        timer.daemon = True
        timer.start()
        final = None
        try:
            process.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
            process.stdin.close()
            for line in process.stdout:
                if len(line) > 100000:
                    continue
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if event.get("event") == "progress" and progress:
                    progress(event)
                elif event.get("event") == "result":
                    final = event
            process.wait(timeout=10)
        finally:
            timer.cancel()
            if process.poll() is None:
                stop()
        return final or {"ok": False, "error": "BC 请求超时，请检查登录及代理连接" if expired.is_set() else "BC 服务未返回结果，请检查浏览器登录状态"}

service = PublishService()
