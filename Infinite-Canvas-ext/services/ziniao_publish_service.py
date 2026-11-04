"""Session-backed TikTok publishing preparation for the Ziniao browser.

This service deliberately stops before the final TikTok submit action.  The
Ziniao browser owns the authenticated session; this process only talks to its
local CDP endpoint and never exports cookies, authorization headers, or page
request bodies.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
JOBS = DATA / "ziniao-publish-jobs"
UPLOADS = DATA / "uploads" / "ziniao"
LEGACY_UPLOADS = DATA / "uploads"
MAX_VIDEO_BYTES = 64 * 1024 * 1024
MAX_COVER_BYTES = 5 * 1024 * 1024
UPLOAD_PROOF_TTL_SECONDS = 30 * 60
TASK_LEASE_TTL_SECONDS = 2 * 60 * 60
TERMINAL = {"prepared", "failed"}
# China Standard Time is UTC+08:00 year-round; using a fixed offset also works
# on Windows hosts that do not have an IANA timezone database installed.
CALENDAR_TIME_ZONE = timezone(timedelta(hours=8))
CALENDAR_STATUSES = {"queued", "active", "done", "blocked", "stopped", "debug_ready", "prepared_no_product"}
CALENDAR_CANVAS_RECONCILE_GRACE_MS = 2 * 60 * 1000


class ZiniaoPublishError(Exception):
    """Expected user-facing failure from the local Ziniao adapter."""


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _media_path(value: Any, *, cover: bool = False) -> str:
    """Resolve a TK upload or a path returned by trusted Canvas helpers."""
    text = str(value or "").strip()
    if not text:
        return ""
    if text.startswith(("http://", "https://")):
        from urllib.parse import urlparse

        parsed = urlparse(text)
        if parsed.hostname not in {"127.0.0.1", "localhost", "::1"}:
            raise ZiniaoPublishError("请先将远程素材保存到画布本地")
        text = parsed.path
    if text.startswith("/api/tk/media/"):
        name = text.split("?", 1)[0].rsplit("/", 1)[-1]
        allowed = r"[a-f0-9]{32}\.(jpg|jpeg|png|webp)" if cover else r"[a-f0-9]{32}\.(mp4|mov|m4v|webm|mkv)"
        if not re.fullmatch(allowed, name):
            raise ZiniaoPublishError("素材地址无效")
        path = next((candidate for candidate in (UPLOADS / name, LEGACY_UPLOADS / name) if candidate.is_file()), UPLOADS / name)
    elif text.startswith(("/assets/", "/output/", "/api/storage-files/")):
        # The host application exposes these helpers when Canvas assets are
        # used. Importing it lazily keeps this extension standalone in tests.
        import sys

        upstream = sys.modules.get("main")
        path = None
        for helper in ("local_media_path_from_url", "output_file_from_url"):
            fn = getattr(upstream, helper, None) if upstream else None
            if fn:
                try:
                    path = fn(text)
                except Exception:
                    path = None
                if path:
                    break
        if not path:
            raise ZiniaoPublishError("画布素材不存在，请重新选择素材")
        path = Path(path)
    else:
        path = Path(text)
        allowed_root = (DATA / "uploads").resolve()
        try:
            path.resolve().relative_to(allowed_root)
        except ValueError as error:
            raise ZiniaoPublishError("请先通过 TK 素材接口上传文件，或使用受信任的画布资源地址") from error
    path = Path(path)
    if not path.is_file():
        raise ZiniaoPublishError("素材文件不存在，请重新选择")
    suffix = path.suffix.lower()
    if cover:
        if suffix not in {".jpg", ".jpeg", ".png", ".webp"}:
            raise ZiniaoPublishError("封面仅支持 JPG、PNG 或 WebP")
        limit = MAX_COVER_BYTES
    else:
        if suffix not in {".mp4", ".mov", ".m4v", ".webm", ".mkv"}:
            raise ZiniaoPublishError("请选择 MP4、MOV 或 WebM 视频")
        limit = MAX_VIDEO_BYTES
    if path.stat().st_size <= 0 or path.stat().st_size > limit:
        raise ZiniaoPublishError(f"{'封面' if cover else '视频'}文件超过大小限制")
    return str(path.resolve())


def resolve_video(value: Any) -> str:
    return _media_path(value, cover=False)


def resolve_cover(value: Any) -> str:
    return _media_path(value, cover=True) if value else ""


def file_sha256(path: str | Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def product_id(value: Any, *, required: bool = False) -> str:
    if value in (None, "") and not required:
        return ""
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{19}", value.strip()):
        raise ZiniaoPublishError("商品 ID 必须是完整的 19 位数字文本，不能使用数值类型")
    return value.strip()


def validate_hashtags(value: Any) -> bool:
    return isinstance(value, list) and bool(value) and all(
        isinstance(tag, str) and len(tag) <= 100 and re.fullmatch(r"#[^\s#]+", tag)
        for tag in value
    )


class ZiniaoPublishService:
    def __init__(self, job_dir: Path = JOBS):
        self.job_dir = Path(job_dir)
        self.job_dir.mkdir(parents=True, exist_ok=True)
        self.upload_proof_path = self.job_dir / "upload-proofs.json"
        self.video_history_path = self.job_dir / "video-history.sqlite3"
        self.video_history_lock = threading.RLock()
        self._calendar_canvas_index_signature: tuple[tuple[str, int, int], ...] | None = None
        self._calendar_canvas_queue_ids: frozenset[str] | None = None
        self._calendar_canvas_unparsed_documents: tuple[str, ...] | None = None
        self.worker = ROOT / "tools" / "ziniao_browser_worker.cjs"
        self.node = shutil.which("node") or "node"
        self.guard = threading.RLock()
        self.cli_config_lock = threading.RLock()
        self.status_cache: tuple[float, dict[str, Any]] | None = None
        self.account_cache: tuple[float, dict[str, Any]] | None = None
        self.refresh_lock = threading.Lock()
        self.worker_lock = threading.RLock()
        self.prepare_locks: dict[str, threading.Lock] = {}
        self.prepare_lock_users: dict[str, int] = {}
        self.task_lease_dir = self.job_dir.parent / "ziniao-task-locks"
        self.task_lease_dir.mkdir(parents=True, exist_ok=True)
        self.task_lease_db_path = self.task_lease_dir / "leases.sqlite3"
        self.upload_verifications: dict[str, float] = {}
        self._load_upload_verifications()
        self.cli_script = Path(os.environ.get("APPDATA", "")) / "npm" / "node_modules" / "@ziniao-open" / "cli" / "scripts" / "run.js"

    def _acquire_task_lease(self, payload: dict[str, Any] | None) -> None:
        """Claim a queue task across Canvas pages/processes.

        The lease is deliberately short-lived and contains only an opaque task
        ID/token. Stage calls renew it; a crashed controller cannot block the
        queue forever, while a second controller cannot inject the same task
        during an active run.
        """
        if not isinstance(payload, dict):
            return
        task_id = str(payload.get("task_id") or "").strip()
        token = str(payload.get("execution_token") or "").strip()
        if not task_id or not token:
            return
        if len(task_id) > 160 or len(token) > 240:
            raise ZiniaoPublishError("紫鸟任务锁参数无效")
        self.task_lease_dir.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(self.task_lease_db_path, timeout=15)
        try:
            connection.execute("PRAGMA busy_timeout=15000")
            connection.execute(
                "CREATE TABLE IF NOT EXISTS active_task_lease ("
                "singleton INTEGER PRIMARY KEY CHECK(singleton=1),task_id TEXT NOT NULL,"
                "token TEXT NOT NULL,expires_at REAL NOT NULL)"
            )
            connection.execute("BEGIN IMMEDIATE")
            now_wall = time.time()
            current = connection.execute(
                "SELECT task_id,token,expires_at FROM active_task_lease WHERE singleton=1"
            ).fetchone()
            if current and current[2] > now_wall and (current[0] != task_id or current[1] != token):
                raise ZiniaoPublishError("该任务正在另一个发布总控中执行，请勿重复启动")
            connection.execute(
                "INSERT INTO active_task_lease(singleton,task_id,token,expires_at) VALUES(1,?,?,?) "
                "ON CONFLICT(singleton) DO UPDATE SET task_id=excluded.task_id,"
                "token=excluded.token,expires_at=excluded.expires_at",
                (task_id, token, now_wall + TASK_LEASE_TTL_SECONDS),
            )
            connection.commit()
        except sqlite3.Error as error:
            connection.rollback()
            raise ZiniaoPublishError("无法获取紫鸟任务执行锁") from error
        finally:
            connection.close()

    def release_task_lease(self, payload: dict[str, Any] | None) -> None:
        if not isinstance(payload, dict):
            return
        task_id = str(payload.get("task_id") or "").strip()
        token = str(payload.get("execution_token") or "").strip()
        if not task_id or not token:
            return
        try:
            connection = sqlite3.connect(self.task_lease_db_path, timeout=15)
            try:
                connection.execute("BEGIN IMMEDIATE")
                connection.execute(
                    "DELETE FROM active_task_lease WHERE singleton=1 AND task_id=? AND token=?",
                    (task_id, token),
                )
                connection.commit()
            finally:
                connection.close()
        except sqlite3.Error:
            pass

    @contextmanager
    def _prepare_lock(self, job_id: str):
        with self.guard:
            lock = self.prepare_locks.setdefault(job_id, threading.Lock())
            self.prepare_lock_users[job_id] = self.prepare_lock_users.get(job_id, 0) + 1
        try:
            with lock:
                yield
        finally:
            with self.guard:
                remaining = self.prepare_lock_users.get(job_id, 1) - 1
                if remaining <= 0:
                    self.prepare_lock_users.pop(job_id, None)
                    self.prepare_locks.pop(job_id, None)
                else:
                    self.prepare_lock_users[job_id] = remaining

    def _upload_verification_key(self, store_id: str, video: str, expected_context: Any) -> str | None:
        try:
            stat = Path(video).stat()
        except OSError:
            return None
        material = "\0".join((store_id, str(Path(video).resolve()), str(stat.st_size), str(stat.st_mtime_ns), str(expected_context or "")))
        return hashlib.sha256(material.encode("utf-8")).hexdigest()

    def _remember_verified_upload(self, store_id: str, video: str, expected_context: Any, result: dict[str, Any]) -> None:
        details = result.get("video") if isinstance(result.get("video"), dict) else {}
        name = Path(video).name
        names = details.get("video_names") if isinstance(details.get("video_names"), list) else []
        if details.get("state") != "complete" or (not details.get("has_filename") and name not in names):
            return
        key = self._upload_verification_key(store_id, video, expected_context)
        if key:
            now_wall = time.time()
            with self.guard:
                self.upload_verifications = {item: created for item, created in self.upload_verifications.items()
                                             if 0 <= now_wall - created <= UPLOAD_PROOF_TTL_SECONDS}
                self.upload_verifications[key] = now_wall
                if len(self.upload_verifications) > 256:
                    self.upload_verifications = dict(sorted(self.upload_verifications.items(), key=lambda row: row[1])[-256:])
                self._persist_upload_verifications_locked()

    def _load_upload_verifications(self) -> None:
        """Restore only short-lived, context-bound upload proof hashes.

        The file contains no media, cookie, request, or account credential;
        the hash is recomputed from the caller's current store/context/file
        metadata before it can authorize a later form stage.
        """
        try:
            raw = json.loads(self.upload_proof_path.read_text(encoding="utf-8"))
            if not isinstance(raw, dict) or raw.get("version") != 1:
                return
            values = raw.get("proofs", {})
            if not isinstance(values, dict):
                return
            now_wall = time.time()
            self.upload_verifications = {
                str(key): float(created)
                for key, created in values.items()
                if isinstance(key, str)
                and isinstance(created, (int, float))
                and 0 <= now_wall - float(created) <= UPLOAD_PROOF_TTL_SECONDS
            }
            if len(self.upload_verifications) > 256:
                self.upload_verifications = dict(list(self.upload_verifications.items())[-256:])
        except (OSError, ValueError, TypeError):
            self.upload_verifications = {}

    def _persist_upload_verifications_locked(self) -> None:
        values = {key: created for key, created in self.upload_verifications.items()}
        temporary = self.upload_proof_path.with_suffix(".tmp")
        try:
            temporary.write_text(json.dumps({"version": 1, "proofs": values}, ensure_ascii=False), encoding="utf-8")
            temporary.replace(self.upload_proof_path)
        except OSError:
            # Upload completion remains valid for the current process. A disk
            # failure must not turn a confirmed page operation into a retry.
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass

    def _has_verified_upload(self, store_id: str, video: str, expected_context: Any) -> bool:
        key = self._upload_verification_key(store_id, video, expected_context)
        if not key:
            return False
        now_wall = time.time()
        with self.guard:
            created = self.upload_verifications.get(key)
            self.upload_verifications = {item: value for item, value in self.upload_verifications.items()
                                         if 0 <= now_wall - value <= UPLOAD_PROOF_TTL_SECONDS}
        return created is not None and 0 <= now_wall - created <= UPLOAD_PROOF_TTL_SECONDS

    @staticmethod
    def _store_id(value: Any) -> str:
        store_id = str(value or "").strip()
        if not re.fullmatch(r"[0-9]{8,30}", store_id):
            raise ZiniaoPublishError("请先读取并选择准确的紫鸟店铺环境")
        return store_id

    @staticmethod
    def _seller_mode(request: dict[str, Any]) -> str:
        """Keep old queued tasks on the original managed workflow."""
        value = request.get("seller_mode", "managed")
        if value in (None, ""):
            return "managed"
        if not isinstance(value, str) or value not in {"managed", "self_operated"}:
            raise ZiniaoPublishError("店铺类型无效，请在手工发布节点重新选择")
        return value

    def _cli(self, *args: str, timeout: int = 60) -> dict[str, Any]:
        with self.cli_config_lock:
            return self._cli_serialized(*args, timeout=timeout)

    def _cli_serialized(self, *args: str, timeout: int = 60) -> dict[str, Any]:
        if not self.cli_script.is_file():
            raise ZiniaoPublishError("未找到紫鸟 CLI，请确认已安装并登录紫鸟浏览器")
        options: dict[str, Any] = {}
        if os.name == "nt":
            options["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            result = subprocess.run([self.node, str(self.cli_script), *args], cwd=str(ROOT), capture_output=True,
                                    text=True, encoding="utf-8", timeout=timeout, check=False, **options)
        except subprocess.TimeoutExpired as error:
            raise ZiniaoPublishError("紫鸟 CLI 调用超时；环境状态未确认，请回读当前会话后再重试") from error
        except OSError as error:
            raise ZiniaoPublishError("紫鸟 CLI 调用失败，请检查本机紫鸟客户端") from error
        parsed = None
        # ziniao-cli writes structured failure results to stderr and exits
        # non-zero, while successful results are written to stdout. Parse both
        # streams so authentication/permission failures are not replaced by a
        # misleading generic "no valid result" message.
        for output in (result.stdout, result.stderr):
            candidates = [output, *reversed(output.splitlines())]
            for candidate in candidates:
                try:
                    value = json.loads(candidate)
                except (ValueError, TypeError):
                    continue
                if isinstance(value, dict) and ("ok" in value or "error" in value or "data" in value):
                    parsed = value
                    break
            if parsed is not None:
                break
        if result.returncode != 0 or not isinstance(parsed, dict) or not parsed.get("ok"):
            message = parsed.get("error", {}).get("message") if isinstance(parsed, dict) else ""
            raise ZiniaoPublishError(str(message or "紫鸟 CLI 未返回有效结果")[:180])
        return parsed.get("data") if isinstance(parsed.get("data"), dict) else {}

    def cli_config_status(self) -> dict[str, Any]:
        with self.cli_config_lock:
            config = self._cli("config", "show")
            return {
                "configured": bool(config.get("apiKey")),
                "profile": str(config.get("profile") or ""),
            }

    def configure_cli_api_key(self, request: dict[str, Any]) -> dict[str, Any]:
        """Update the active CLI profile without persisting the key in Canvas.

        The key is passed only over stdin to the CLI. Neither subprocess output
        nor the key itself is returned or written to application logs/files.
        """
        if not isinstance(request, dict):
            raise ZiniaoPublishError("紫鸟 API Key 设置参数无效")
        api_key = request.get("api_key")
        if not isinstance(api_key, str):
            raise ZiniaoPublishError("请输入紫鸟 API Key")
        api_key = api_key.strip()
        if not api_key or len(api_key) > 4096 or any(char.isspace() or ord(char) < 32 or ord(char) == 127 for char in api_key):
            raise ZiniaoPublishError("API Key 不能为空、不能包含空白字符，且长度不能超过 4096 个字符")

        with self.cli_config_lock:
            current = self._cli("config", "show")
            profile = current.get("profile")
            if not isinstance(profile, str) or not profile.strip() or len(profile) > 100 or any(ord(char) < 32 for char in profile):
                raise ZiniaoPublishError("无法确认当前紫鸟 CLI 配置名称，请先运行 ziniao-cli config init")
            options: dict[str, Any] = {}
            if os.name == "nt":
                options["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            try:
                result = subprocess.run(
                    [self.node, str(self.cli_script), "config", "init", "--api-key-stdin", "--profile", profile],
                    cwd=str(ROOT), input=api_key + "\n", capture_output=True, text=True,
                    encoding="utf-8", timeout=90, check=False, **options,
                )
            except subprocess.TimeoutExpired as error:
                raise ZiniaoPublishError("紫鸟 CLI 更新配置超时；请重新读取配置状态后再试") from error
            except OSError as error:
                raise ZiniaoPublishError("无法启动紫鸟 CLI 更新配置，请检查本机 Node.js 和紫鸟 CLI") from error

            if result.returncode != 0:
                # Do not relay CLI output: a third-party CLI must not be able
                # to echo an entered credential into the API response.
                raise ZiniaoPublishError("紫鸟 CLI 未能更新 API Key；请检查密钥有效性后重试")

            updated = self._cli("config", "show")
            if updated.get("profile") != profile or not updated.get("apiKey"):
                raise ZiniaoPublishError("紫鸟 CLI 未确认配置已保存，请重新检查配置状态")
            try:
                self._cli("store", "list", "--all", "--limit", "1")
            except ZiniaoPublishError as error:
                safe_error = str(error).replace(api_key, "[redacted]")
                return {
                    "configured": True,
                    "verified": False,
                    "profile": profile,
                    "message": f"API Key 已保存，但读取店铺列表校验失败：{safe_error[:160]}",
                }
            return {"configured": True, "verified": True, "profile": profile, "message": "API Key 已保存，紫鸟店铺列表校验通过"}

    def stores(self) -> dict[str, Any]:
        listed = self._cli("store", "list", "--all", "--limit", "200")
        running = self._cli("zclaw", "invoke", "extract_data", "--args", json.dumps({"mode": "running"}, separators=(",", ":")))
        running_ids = {str(item.get("storeId")) for item in running.get("items", []) if isinstance(item, dict)}
        return {"stores": [{"store_id": str(item.get("storeId", "")), "name": str(item.get("storeName", "")),
                            "running": str(item.get("storeId", "")) in running_ids}
                           for item in listed.get("items", []) if isinstance(item, dict) and item.get("storeId")],
                "source": "ziniao_cli"}

    def open_store(self, request: dict[str, Any]) -> dict[str, Any]:
        store_id = self._store_id(request.get("store_id"))
        name = str(request.get("name") or "").strip()
        if not name or len(name) > 120:
            raise ZiniaoPublishError("请选择店铺环境列表中的准确名称")
        stores = self.stores()["stores"]
        target = next((item for item in stores if item["store_id"] == store_id and item["name"] == name), None)
        if not target:
            raise ZiniaoPublishError("店铺环境与名称不匹配，请重新读取列表")
        opened = self._cli("store", "open", "--id", store_id, "--expected-name", name, timeout=240)
        with self.guard:
            self.status_cache = self.account_cache = None
        return {"store_id": store_id, "name": name, "running": True,
                "reused": opened.get("reused") if isinstance(opened.get("reused"), bool) else None,
                "status": opened.get("status"),
                "message": "环境已打开；请检查 Seller Center 连接后再进行发布准备。"}

    def navigate_to_publishing_page(self, request: dict[str, Any]) -> dict[str, Any]:
        store_id = self._store_id(request.get("store_id"))
        result = self._invoke_stage("navigate-publish", {
            "store_id": store_id,
            "seller_mode": self._seller_mode(request),
            "task_id": request.get("task_id"),
            "execution_token": request.get("execution_token"),
        }, timeout=180)
        if not str(result.get("page_path") or "").startswith("/content-hub") or result.get("context", {}).get("ready") is not True:
            raise ZiniaoPublishError("紫鸟环境已连接，但未能进入 Seller Center 发布页面")
        return result

    def close_debug_upload_window(self, request: dict[str, Any]) -> dict[str, Any]:
        store_id = self._store_id(request.get("store_id"))
        result = self._invoke_stage("debug-cleanup", {
            "store_id": store_id,
            "seller_mode": self._seller_mode(request),
            "task_id": request.get("task_id"),
            "execution_token": request.get("execution_token"),
        }, timeout=90)
        if result.get("closed") is not True:
            raise ZiniaoPublishError("调试清理未确认关闭当前上传窗口，任务已暂停")
        return result

    def _video_history_connection(self) -> sqlite3.Connection:
        self.video_history_path.parent.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(str(self.video_history_path), timeout=30, isolation_level=None)
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute(
            "CREATE TABLE IF NOT EXISTS video_history ("
            "id INTEGER PRIMARY KEY, sha256 TEXT NOT NULL, recorded_at TEXT NOT NULL, source TEXT NOT NULL DEFAULT ''"
            ")"
        )
        connection.execute("CREATE INDEX IF NOT EXISTS video_history_sha256_idx ON video_history(sha256)")
        connection.execute(
            "CREATE TABLE IF NOT EXISTS video_history_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
        )
        return connection

    def _seed_legacy_video_history(self, connection: sqlite3.Connection) -> None:
        """Import task videos already saved in Canvas queues once per local install."""
        if connection.execute("SELECT 1 FROM video_history_meta WHERE key='canvas_queue_import_v1'").fetchone():
            return
        upstream = sys.modules.get("main")
        canvas_dir_value = getattr(upstream, "CANVAS_DIR", None) if upstream else None
        canvas_dir = Path(canvas_dir_value) if canvas_dir_value else None
        if canvas_dir is None or not canvas_dir.is_dir():
            # Defer until Canvas' `main` module and data path are available.
            return

        imported: list[tuple[str, str, str]] = []
        hash_cache: dict[tuple[str, int, int], str] = {}
        for canvas_path in canvas_dir.glob("*.json"):
            try:
                canvas = json.loads(canvas_path.read_text(encoding="utf-8"))
            except (OSError, ValueError, TypeError):
                continue
            canvas_id = str(canvas.get("id") or canvas_path.stem)[:120]
            for node in canvas.get("nodes", []) if isinstance(canvas.get("nodes"), list) else []:
                if not isinstance(node, dict) or node.get("type") != "tkZiniaoControl":
                    continue
                queue = (node.get("tkZiniaoControl") or {}).get("queue", [])
                if not isinstance(queue, list):
                    continue
                for item in queue:
                    if not isinstance(item, dict):
                        continue
                    task = item.get("task") if isinstance(item.get("task"), dict) else {}
                    video_ref = task.get("video_url") or task.get("video_path")
                    if not video_ref:
                        continue
                    try:
                        video = Path(resolve_video(video_ref))
                        stat = video.stat()
                        cache_key = (str(video), stat.st_size, stat.st_mtime_ns)
                        digest = hash_cache.get(cache_key)
                        if not digest:
                            digest = file_sha256(video)
                            hash_cache[cache_key] = digest
                    except (OSError, TypeError, ValueError, ZiniaoPublishError):
                        # Old queue entries may refer to source media that was
                        # removed; those cannot be compared or submitted now.
                        continue
                    source = f"canvas:{canvas_id}:task:{str(item.get('id') or '')[:120]}"
                    recorded_at = str(item.get("created_at") or item.get("started_at") or now())[:80]
                    imported.append((digest, recorded_at, source))

        connection.execute("BEGIN IMMEDIATE")
        connection.executemany(
            "INSERT INTO video_history(sha256, recorded_at, source) VALUES(?,?,?)", imported
        )
        connection.execute(
            "INSERT OR REPLACE INTO video_history_meta(key,value) VALUES('canvas_queue_import_v1',?)",
            (now(),),
        )
        connection.commit()

    def register_video_history(self, request: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(request, dict):
            raise ZiniaoPublishError("视频去重请求无效")
        allow_duplicate = request.get("allow_duplicate", False)
        if type(allow_duplicate) is not bool:
            raise ZiniaoPublishError("重复视频确认状态无效")
        video = resolve_video(request.get("video_path") or request.get("video_url") or request.get("video"))
        digest = file_sha256(video)
        source_node_id = str(request.get("source_node_id") or "").strip()[:120]
        with self.video_history_lock:
            connection = self._video_history_connection()
            try:
                self._seed_legacy_video_history(connection)
                connection.execute("BEGIN IMMEDIATE")
                count = int(connection.execute(
                    "SELECT COUNT(*) FROM video_history WHERE sha256=?", (digest,)
                ).fetchone()[0])
                duplicate = count > 0
                if duplicate and not allow_duplicate:
                    connection.rollback()
                    return {"duplicate": True, "registered": False, "existing_count": count, "video_sha256": digest}
                connection.execute(
                    "INSERT INTO video_history(sha256, recorded_at, source) VALUES(?,?,?)",
                    (digest, now(), f"task-node:{source_node_id}" if source_node_id else "task-node"),
                )
                connection.commit()
                return {"duplicate": duplicate, "registered": True, "existing_count": count, "video_sha256": digest}
            except sqlite3.Error as error:
                connection.rollback()
                raise ZiniaoPublishError("无法读取或保存全局视频历史，请检查本地服务状态") from error
            finally:
                connection.close()

    @staticmethod
    def _calendar_timestamp(value: Any, *, fallback_ms: int = 0) -> str:
        text = str(value or "").strip()
        if text:
            try:
                parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
                if parsed.tzinfo is None:
                    parsed = parsed.replace(tzinfo=CALENDAR_TIME_ZONE)
                return parsed.astimezone(timezone.utc).isoformat(timespec="seconds")
            except (TypeError, ValueError, OverflowError):
                raise ZiniaoPublishError("发布日历中的计划时间格式无效")
        if fallback_ms > 0:
            try:
                return datetime.fromtimestamp(fallback_ms / 1000, timezone.utc).isoformat(timespec="seconds")
            except (OverflowError, OSError, ValueError):
                raise ZiniaoPublishError("发布日历中的提交时间无效")
        return datetime.now(timezone.utc).isoformat(timespec="seconds")

    def record_publish_calendar_task(self, request: dict[str, Any]) -> dict[str, Any]:
        """Persist an immutable task snapshot and monotonically update its queue state."""
        if not isinstance(request, dict):
            raise ZiniaoPublishError("发布日历记录无效")
        task_id = str(request.get("task_id") or "").strip()
        task = request.get("task")
        if not task_id or len(task_id) > 160 or not isinstance(task, dict):
            raise ZiniaoPublishError("发布日历任务标识或内容无效")
        shop_name = str(task.get("shop_name") or "").strip()
        country_code = str(task.get("country_code") or "").strip().upper()
        account_id = str(task.get("account_id") or "").strip()
        if not shop_name or len(shop_name) > 150 or not re.fullmatch(r"[A-Z]{2}", country_code):
            raise ZiniaoPublishError("发布日历需要有效的店铺和国家信息")
        if not account_id or len(account_id) > 160:
            raise ZiniaoPublishError("发布日历需要有效的营销账号")
        status = str(request.get("status") or "queued").strip()
        if status not in CALENDAR_STATUSES:
            raise ZiniaoPublishError("发布日历任务状态无效")
        try:
            created_at_ms = int(request.get("created_at_ms") or 0)
            status_updated_at = int(request.get("status_updated_at") or created_at_ms or time.time() * 1000)
            finished_at_ms = int(request.get("finished_at_ms") or 0)
        except (TypeError, ValueError, OverflowError) as error:
            raise ZiniaoPublishError("发布日历时间戳无效") from error
        if created_at_ms <= 0:
            created_at_ms = int(time.time() * 1000)
        if status_updated_at <= 0 or finished_at_ms < 0 or max(created_at_ms, status_updated_at, finished_at_ms) > 9_223_372_036_854_775_807:
            raise ZiniaoPublishError("发布日历时间戳无效")
        scheduled_at = str(task.get("scheduled_at") or "").strip()
        timeline_at = self._calendar_timestamp(scheduled_at, fallback_ms=created_at_ms)
        snapshot = json.dumps(task, ensure_ascii=False, separators=(",", ":"))
        if len(snapshot) > 2 * 1024 * 1024:
            raise ZiniaoPublishError("发布日历任务快照过大")
        values = (
            task_id,
            str(task.get("store_id") or "")[:160],
            shop_name,
            shop_name.casefold(),
            country_code,
            account_id,
            account_id.casefold(),
            snapshot,
            created_at_ms,
            scheduled_at,
            timeline_at,
            status,
            status_updated_at,
            finished_at_ms,
            str(task.get("source_node_id") or request.get("source_node_id") or "")[:160],
        )
        with self.video_history_lock:
            connection = self._video_history_connection()
            try:
                connection.execute("BEGIN IMMEDIATE")
                connection.execute(
                    "CREATE TABLE IF NOT EXISTS publish_calendar_history ("
                    "task_id TEXT PRIMARY KEY, store_id TEXT NOT NULL DEFAULT '', "
                    "shop_name TEXT NOT NULL, shop_key TEXT NOT NULL, country_code TEXT NOT NULL, "
                    "account_id TEXT NOT NULL, account_key TEXT NOT NULL, task_snapshot TEXT NOT NULL, "
                    "created_at_ms INTEGER NOT NULL, scheduled_at TEXT NOT NULL DEFAULT '', "
                    "timeline_at TEXT NOT NULL, status TEXT NOT NULL, status_updated_at INTEGER NOT NULL, "
                    "finished_at_ms INTEGER NOT NULL DEFAULT 0, source_node_id TEXT NOT NULL DEFAULT ''"
                    ")"
                )
                connection.execute(
                    "CREATE INDEX IF NOT EXISTS publish_calendar_identity_date_idx "
                    "ON publish_calendar_history(shop_key, country_code, account_key, timeline_at)"
                )
                connection.execute(
                    "CREATE TABLE IF NOT EXISTS publish_calendar_deleted_tasks ("
                    "task_id TEXT PRIMARY KEY, deleted_at_ms INTEGER NOT NULL"
                    ")"
                )
                deleted = connection.execute(
                    "SELECT deleted_at_ms FROM publish_calendar_deleted_tasks WHERE task_id=?", (task_id,)
                ).fetchone()
                if deleted:
                    connection.commit()
                    return {
                        "recorded": True, "deleted": True, "status": "removed",
                        "status_updated_at": int(deleted[0]),
                    }
                connection.execute(
                    "INSERT INTO publish_calendar_history("
                    "task_id,store_id,shop_name,shop_key,country_code,account_id,account_key,task_snapshot,"
                    "created_at_ms,scheduled_at,timeline_at,status,status_updated_at,finished_at_ms,source_node_id"
                    ") VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
                    "ON CONFLICT(task_id) DO UPDATE SET "
                    "store_id=excluded.store_id,shop_name=excluded.shop_name,shop_key=excluded.shop_key,"
                    "country_code=excluded.country_code,account_id=excluded.account_id,account_key=excluded.account_key,"
                    "task_snapshot=excluded.task_snapshot,created_at_ms=excluded.created_at_ms,"
                    "scheduled_at=excluded.scheduled_at,timeline_at=excluded.timeline_at,status=excluded.status,"
                    "status_updated_at=excluded.status_updated_at,finished_at_ms=excluded.finished_at_ms,"
                    "source_node_id=excluded.source_node_id "
                    "WHERE excluded.status_updated_at >= publish_calendar_history.status_updated_at",
                    values,
                )
                connection.commit()
                row = connection.execute(
                    "SELECT status, status_updated_at FROM publish_calendar_history WHERE task_id=?", (task_id,)
                ).fetchone()
                return {"recorded": True, "status": row[0], "status_updated_at": int(row[1])}
            except sqlite3.Error as error:
                connection.rollback()
                raise ZiniaoPublishError("无法保存发布日历，请检查本机数据库状态") from error
            finally:
                connection.close()

    def delete_publish_calendar_task(self, task_id: Any) -> dict[str, Any]:
        task_id = str(task_id or "").strip()
        if not task_id or len(task_id) > 160:
            raise ZiniaoPublishError("发布日历任务标识无效")
        deleted_at_ms = int(time.time() * 1000)
        with self.video_history_lock:
            connection = self._video_history_connection()
            try:
                connection.execute("BEGIN IMMEDIATE")
                connection.execute(
                    "CREATE TABLE IF NOT EXISTS publish_calendar_deleted_tasks ("
                    "task_id TEXT PRIMARY KEY, deleted_at_ms INTEGER NOT NULL"
                    ")"
                )
                history_exists = connection.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='publish_calendar_history'"
                ).fetchone()
                record_existed = False
                if history_exists:
                    removed = connection.execute(
                        "DELETE FROM publish_calendar_history WHERE task_id=?", (task_id,)
                    )
                    record_existed = removed.rowcount > 0
                connection.execute(
                    "INSERT INTO publish_calendar_deleted_tasks(task_id,deleted_at_ms) VALUES(?,?) "
                    "ON CONFLICT(task_id) DO UPDATE SET deleted_at_ms=MAX(deleted_at_ms,excluded.deleted_at_ms)",
                    (task_id, deleted_at_ms),
                )
                connection.commit()
                return {"deleted": True, "record_existed": record_existed}
            except sqlite3.Error as error:
                connection.rollback()
                raise ZiniaoPublishError("无法删除发布日历记录，请检查本机数据库状态") from error
            finally:
                connection.close()

    def _seed_legacy_publish_calendar(self, connection: sqlite3.Connection) -> None:
        """Import task snapshots still present in saved Canvas controller queues once."""
        if connection.execute(
            "SELECT 1 FROM video_history_meta WHERE key='publish_calendar_canvas_import_v1'"
        ).fetchone():
            return
        upstream = sys.modules.get("main")
        canvas_dir_value = getattr(upstream, "CANVAS_DIR", None) if upstream else None
        canvas_dir = Path(canvas_dir_value) if canvas_dir_value else None
        if canvas_dir is None or not canvas_dir.is_dir():
            return
        legacy_rows: list[dict[str, Any]] = []
        for canvas_path in canvas_dir.glob("*.json"):
            try:
                canvas = json.loads(canvas_path.read_text(encoding="utf-8"))
            except (OSError, ValueError, TypeError):
                continue
            canvas_id = str(canvas.get("id") or canvas_path.stem)[:120]
            nodes = canvas.get("nodes", [])
            if not isinstance(nodes, list):
                continue
            for node in nodes:
                if not isinstance(node, dict) or node.get("type") != "tkZiniaoControl":
                    continue
                queue = (node.get("tkZiniaoControl") or {}).get("queue", [])
                if not isinstance(queue, list):
                    continue
                for item in queue:
                    if not isinstance(item, dict) or not item.get("id") or not isinstance(item.get("task"), dict):
                        continue
                    def timestamp_ms(key: str) -> int:
                        try:
                            return max(0, int(item.get(key) or 0))
                        except (TypeError, ValueError, OverflowError):
                            return 0

                    created_at = timestamp_ms("created_at")
                    finished_at = timestamp_ms("finished_at")
                    updated_at = max(created_at, finished_at, timestamp_ms("started_at"))
                    legacy_rows.append({
                        # Queue IDs are globally random at creation and are
                        # already the live history key. Reusing them makes
                        # migration idempotent instead of duplicating every
                        # still-present queue row on its first calendar read.
                        "task_id": str(item["id"])[:160],
                        "source_node_id": item.get("source_node_id") or "",
                        "task": item["task"],
                        "status": item.get("status") or "queued",
                        "created_at_ms": created_at,
                        "status_updated_at": updated_at or created_at,
                        "finished_at_ms": finished_at,
                    })
        for payload in legacy_rows:
            try:
                self.record_publish_calendar_task(payload)
            except ZiniaoPublishError:
                continue
        connection.execute(
            "INSERT OR REPLACE INTO video_history_meta(key,value) VALUES('publish_calendar_canvas_import_v1',?)",
            (now(),),
        )
        connection.commit()

    def _saved_canvas_queue_index(self) -> tuple[set[str], tuple[str, ...]] | None:
        """Return saved queue IDs and unreadable canvas text, or None if files cannot be read."""
        upstream = sys.modules.get("main")
        canvas_dir_value = getattr(upstream, "CANVAS_DIR", None) if upstream else None
        canvas_dir = Path(canvas_dir_value) if canvas_dir_value else None
        if canvas_dir is None or not canvas_dir.is_dir():
            return None
        try:
            canvas_paths = sorted(canvas_dir.glob("*.json"))
            # Avoid treating a not-yet-loaded/initialized Canvas directory as
            # proof that every persisted calendar record has been deleted.
            if not canvas_paths:
                return None
            signature = tuple(
                (path.name, path.stat().st_mtime_ns, path.stat().st_size)
                for path in canvas_paths
            )
            if (signature == self._calendar_canvas_index_signature
                    and self._calendar_canvas_queue_ids is not None
                    and self._calendar_canvas_unparsed_documents is not None):
                return set(self._calendar_canvas_queue_ids), self._calendar_canvas_unparsed_documents

            queue_ids: set[str] = set()
            unparsed_documents: list[str] = []
            for canvas_path in canvas_paths:
                document = canvas_path.read_text(encoding="utf-8")
                try:
                    canvas = json.loads(document)
                except ValueError:
                    unparsed_documents.append(document)
                    continue
                if not isinstance(canvas, dict):
                    unparsed_documents.append(document)
                    continue
                nodes = canvas.get("nodes", [])
                if not isinstance(nodes, list):
                    unparsed_documents.append(document)
                    continue
                for node in nodes:
                    if not isinstance(node, dict):
                        unparsed_documents.append(document)
                        break
                    if node.get("type") != "tkZiniaoControl":
                        continue
                    node_data = node.get("tkZiniaoControl") or {}
                    if not isinstance(node_data, dict):
                        unparsed_documents.append(document)
                        break
                    queue = node_data.get("queue", [])
                    if not isinstance(queue, list):
                        unparsed_documents.append(document)
                        break
                    for item in queue:
                        if not isinstance(item, dict):
                            unparsed_documents.append(document)
                            break
                        task_id = str(item.get("id") or "").strip()
                        if task_id:
                            queue_ids.add(task_id)
            self._calendar_canvas_index_signature = signature
            self._calendar_canvas_queue_ids = frozenset(queue_ids)
            self._calendar_canvas_unparsed_documents = tuple(unparsed_documents)
            return queue_ids, tuple(unparsed_documents)
        except (OSError, TypeError, ValueError):
            # If a file cannot be read, its contents cannot be checked for the
            # candidate task ID, so do not prune anything from a partial scan.
            return None

    def _remove_orphaned_calendar_rows(
        self,
        connection: sqlite3.Connection,
        *,
        shop_key: str,
        country_code: str,
        account_key: str,
    ) -> None:
        queue_index = self._saved_canvas_queue_index()
        if queue_index is None:
            return
        queue_ids, unparsed_documents = queue_index
        cutoff_ms = int(time.time() * 1000) - CALENDAR_CANVAS_RECONCILE_GRACE_MS
        connection.execute("BEGIN IMMEDIATE")
        try:
            connection.execute(
                "CREATE TABLE IF NOT EXISTS publish_calendar_deleted_tasks ("
                "task_id TEXT PRIMARY KEY, deleted_at_ms INTEGER NOT NULL"
                ")"
            )
            rows = connection.execute(
                "SELECT task_id,created_at_ms,status_updated_at FROM publish_calendar_history "
                "WHERE shop_key=? AND country_code=? AND account_key=?",
                (shop_key, country_code, account_key),
            ).fetchall()
            orphaned = [
                (str(task_id), int(created_at_ms), int(status_updated_at))
                for task_id, created_at_ms, status_updated_at in rows
                if str(task_id) not in queue_ids
                and not any(
                    re.search(r'"id"\s*:\s*' + re.escape(json.dumps(str(task_id), ensure_ascii=False)), document)
                    for document in unparsed_documents
                )
                and int(created_at_ms) < cutoff_ms
            ]
            deleted_at_ms = int(time.time() * 1000)
            for task_id, created_at_ms, status_updated_at in orphaned:
                removed = connection.execute(
                    "DELETE FROM publish_calendar_history WHERE task_id=? AND created_at_ms=? AND status_updated_at=?",
                    (task_id, created_at_ms, status_updated_at),
                )
                if removed.rowcount:
                    connection.execute(
                        "INSERT INTO publish_calendar_deleted_tasks(task_id,deleted_at_ms) VALUES(?,?) "
                        "ON CONFLICT(task_id) DO UPDATE SET deleted_at_ms=MAX(deleted_at_ms,excluded.deleted_at_ms)",
                        (task_id, deleted_at_ms),
                    )
            connection.commit()
        except sqlite3.Error:
            connection.rollback()
            raise

    def list_publish_calendar_tasks(self, request: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(request, dict):
            raise ZiniaoPublishError("发布日历查询无效")
        shop_name = str(request.get("shop_name") or "").strip()
        country_code = str(request.get("country_code") or "").strip().upper()
        account_id = str(request.get("account_id") or "").strip()
        if not shop_name or len(shop_name) > 150 or not re.fullmatch(r"[A-Z]{2}", country_code):
            raise ZiniaoPublishError("请选择有效的店铺和国家后查看发布日历")
        if not account_id or len(account_id) > 160:
            raise ZiniaoPublishError("请选择有效的营销账号后查看发布日历")
        try:
            start_day = date.fromisoformat(str(request.get("from_date") or ""))
            end_day = date.fromisoformat(str(request.get("to_date") or ""))
        except (TypeError, ValueError) as error:
            raise ZiniaoPublishError("发布日历日期格式无效") from error
        if end_day < start_day or (end_day - start_day).days > 62:
            raise ZiniaoPublishError("发布日历查询范围不能超过 63 天")
        try:
            start_at = datetime.combine(start_day, datetime.min.time(), CALENDAR_TIME_ZONE).astimezone(timezone.utc).isoformat(timespec="seconds")
            end_at = datetime.combine(end_day + timedelta(days=1), datetime.min.time(), CALENDAR_TIME_ZONE).astimezone(timezone.utc).isoformat(timespec="seconds")
        except (OverflowError, OSError, ValueError) as error:
            raise ZiniaoPublishError("发布日历日期超出支持范围") from error
        with self.video_history_lock:
            connection = self._video_history_connection()
            try:
                self._seed_legacy_publish_calendar(connection)
                # The table is created lazily on task submission; an empty
                # calendar should remain a normal result before the first task.
                exists = connection.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='publish_calendar_history'"
                ).fetchone()
                if not exists:
                    return {"items": [], "has_more": False}
                self._remove_orphaned_calendar_rows(
                    connection,
                    shop_key=shop_name.casefold(),
                    country_code=country_code,
                    account_key=account_id.casefold(),
                )
                rows = connection.execute(
                    "SELECT task_id,timeline_at,status FROM publish_calendar_history "
                    "WHERE shop_key=? AND country_code=? AND account_key=? AND timeline_at>=? AND timeline_at<? "
                    "ORDER BY timeline_at DESC,task_id DESC LIMIT 1001",
                    (shop_name.casefold(), country_code, account_id.casefold(), start_at, end_at),
                ).fetchall()
                items = [{"task_id": row[0], "timeline_at": row[1], "status": row[2]} for row in rows[:1000]]
                return {"items": items, "has_more": len(rows) > 1000}
            except sqlite3.Error as error:
                raise ZiniaoPublishError("无法读取发布日历，请检查本机数据库状态") from error
            finally:
                connection.close()

    def get_publish_calendar_task(self, request: dict[str, Any]) -> dict[str, Any] | None:
        if not isinstance(request, dict):
            raise ZiniaoPublishError("发布日历任务查询无效")
        task_id = str(request.get("task_id") or "").strip()
        shop_name = str(request.get("shop_name") or "").strip()
        country_code = str(request.get("country_code") or "").strip().upper()
        account_id = str(request.get("account_id") or "").strip()
        if not task_id or len(task_id) > 160:
            raise ZiniaoPublishError("发布日历任务标识无效")
        if not shop_name or len(shop_name) > 150 or not re.fullmatch(r"[A-Z]{2}", country_code):
            raise ZiniaoPublishError("请选择有效的店铺和国家后查看任务")
        if not account_id or len(account_id) > 160:
            raise ZiniaoPublishError("请选择有效的营销账号后查看任务")
        with self.video_history_lock:
            connection = self._video_history_connection()
            try:
                exists = connection.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='publish_calendar_history'"
                ).fetchone()
                if not exists:
                    return None
                row = connection.execute(
                    "SELECT task_id,store_id,task_snapshot,created_at_ms,scheduled_at,timeline_at,status,"
                    "status_updated_at,finished_at_ms,source_node_id FROM publish_calendar_history "
                    "WHERE task_id=? AND shop_key=? AND country_code=? AND account_key=?",
                    (task_id, shop_name.casefold(), country_code, account_id.casefold()),
                ).fetchone()
                if not row:
                    return None
                try:
                    snapshot = json.loads(row[2])
                except (TypeError, ValueError):
                    snapshot = {}
                return {"item": {
                    "task_id": row[0], "store_id": row[1], "task": snapshot,
                    "created_at_ms": int(row[3]), "scheduled_at": row[4], "timeline_at": row[5],
                    "status": row[6], "status_updated_at": int(row[7]),
                    "finished_at_ms": int(row[8]), "source_node_id": row[9],
                }}
            except sqlite3.Error as error:
                raise ZiniaoPublishError("无法读取发布日历任务，请检查本机数据库状态") from error
            finally:
                connection.close()

    def _persist(self, job: dict[str, Any]) -> None:
        job["updated_at"] = now()
        target = self.job_dir / f"{job['id']}.json"
        temporary = target.with_suffix(".tmp")
        temporary.write_text(json.dumps(job, ensure_ascii=False, indent=2), encoding="utf-8")
        temporary.replace(target)

    def _invoke(self, mode: str, payload: dict[str, Any] | None = None, timeout: int = 300) -> dict[str, Any]:
        with self.worker_lock:
            return self._invoke_serialized(mode, payload, timeout)

    def _invoke_stage(self, mode: str, payload: dict[str, Any], timeout: int = 300) -> dict[str, Any]:
        self._acquire_task_lease(payload)
        return self._invoke(mode, payload, timeout)

    def _invoke_serialized(self, mode: str, payload: dict[str, Any] | None = None, timeout: int = 300) -> dict[str, Any]:
        if not self.worker.is_file():
            raise ZiniaoPublishError("紫鸟 CDP worker 文件不存在")
        options: dict[str, Any] = {}
        if os.name == "nt":
            options["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            process = subprocess.Popen(
                [self.node, str(self.worker), mode], cwd=str(ROOT), stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", **options,
            )
        except OSError as error:
            raise ZiniaoPublishError(f"无法启动紫鸟 worker：{error}") from error
        try:
            request = json.dumps(payload or {}, ensure_ascii=False)
            stdout, _stderr = process.communicate(request, timeout=timeout)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()
            raise ZiniaoPublishError("紫鸟 CDP worker 执行超时；操作结果未确认，请先只读回查当前页面状态再继续")
        except OSError as error:
            raise ZiniaoPublishError(f"紫鸟 worker 通信失败：{error}") from error
        result: dict[str, Any] | None = None
        for line in stdout.splitlines():
            if len(line) > 200_000:
                continue
            try:
                item = json.loads(line)
            except (ValueError, TypeError):
                continue
            if item.get("event") == "result":
                result = item
        if not result:
            raise ZiniaoPublishError("紫鸟 worker 未返回结果")
        if not result.get("ok"):
            raise ZiniaoPublishError(str(result.get("error") or "紫鸟浏览器操作失败"))
        return result.get("data") if isinstance(result.get("data"), dict) else {}

    def session_status(self, store_id: str, force: bool = False) -> dict[str, Any]:
        store_id = self._store_id(store_id)
        with self.worker_lock:
            with self.guard:
                if not force and self.status_cache and len(self.status_cache) > 2 and self.status_cache[2] == store_id and self.status_cache[0] > time.time() - 15:
                    return dict(self.status_cache[1])
            result = self._invoke("status", {"store_id": store_id}, timeout=120)
            with self.guard:
                self.status_cache = (time.time(), result, store_id)
            return result

    def context(self, store_id: str) -> dict[str, Any]:
        return self._invoke("context", {"store_id": self._store_id(store_id)}, timeout=120)

    def context_action(self, mode: str, request: dict[str, Any]) -> dict[str, Any]:
        if mode not in {"list-shops", "list-countries", "switch-shop", "switch-country"}:
            raise ZiniaoPublishError("不支持的店铺/国家操作")
        payload = {"store_id": self._store_id(request.get("store_id")), "seller_mode": self._seller_mode(request)}
        if mode.startswith("switch-"):
            key = "shop_name" if mode == "switch-shop" else "country_code"
            value = request.get(key)
            expected = request.get("expected_context")
            if not isinstance(value, str) or not value.strip() or len(value) > 150:
                raise ZiniaoPublishError("请选择精确的店铺或国家")
            if key == "country_code" and not re.fullmatch(r"[A-Z]{2}", value):
                raise ZiniaoPublishError("国家代码必须是两位大写字母")
            if not isinstance(expected, str) or not expected or len(expected) > 1000:
                raise ZiniaoPublishError("请先重新读取店铺和国家上下文")
            payload.update({key: value.strip(), "expected_context": expected})
        with self.worker_lock:
            try:
                return self._invoke(mode, payload, timeout=300)
            finally:
                # An uncertain switch can already have changed the active shop.
                with self.guard:
                    self.status_cache = self.account_cache = None

    def accounts(self, store_id: str, force: bool = False) -> dict[str, Any]:
        store_id = self._store_id(store_id)
        with self.worker_lock:
            with self.guard:
                if not force and self.account_cache and len(self.account_cache) > 2 and self.account_cache[2] == store_id and self.account_cache[0] > time.time() - 30:
                    return dict(self.account_cache[1])
            # Avoid starting multiple CDP account scans when the node UI polls.
            with self.refresh_lock:
                with self.guard:
                    if not force and self.account_cache and len(self.account_cache) > 2 and self.account_cache[2] == store_id and self.account_cache[0] > time.time() - 30:
                        return dict(self.account_cache[1])
                result = self._invoke("accounts", {"store_id": store_id}, timeout=180)
                with self.guard:
                    self.account_cache = (time.time(), result, store_id)
                return result

    def region_accounts(self, store_id: str, force: bool = False) -> dict[str, Any]:
        """Read the content-hub country/account mapping without changing UI state."""
        store_id = self._store_id(store_id)
        cache_key = f"region-accounts:{store_id}"
        with self.guard:
            cached = getattr(self, "region_account_cache", None)
            if not force and cached and cached[2] == cache_key and cached[0] > time.time() - 30:
                return dict(cached[1])
        with self.refresh_lock:
            with self.guard:
                cached = getattr(self, "region_account_cache", None)
                if not force and cached and cached[2] == cache_key and cached[0] > time.time() - 30:
                    return dict(cached[1])
            result = self._invoke("all-region-accounts", {"store_id": store_id}, timeout=120)
            with self.guard:
                self.region_account_cache = (time.time(), result, cache_key)
            return result

    def select_account(self, request: dict[str, Any]) -> dict[str, Any]:
        account = str(request.get("account_id") or request.get("account") or "").strip()
        if not account or len(account) > 200:
            raise ZiniaoPublishError("请选择 Seller Center 当前店铺中的营销账号")
        result = self._invoke_stage("select-account", {"store_id": self._store_id(request.get("store_id")), "seller_mode": self._seller_mode(request), "account_id": account, "expected_context": request.get("expected_context"), "task_id": request.get("task_id"), "execution_token": request.get("execution_token")}, timeout=600)
        result.update(final_submit_blocked=True, submit_attempted=False)
        return result

    def upload_video(self, request: dict[str, Any]) -> dict[str, Any]:
        video = resolve_video(request.get("video_path") or request.get("video"))
        store_id = self._store_id(request.get("store_id"))
        expected_context = request.get("expected_context")
        # Keep the worker alive longer than the Canvas stage request. A slow
        # machine must be read back by the controller before the process is
        # killed; killing it at the same boundary turns a slow upload into an
        # unnecessary second injection attempt.
        result = self._invoke_stage("upload", {"store_id": store_id, "seller_mode": self._seller_mode(request), "video_path": video, "expected_context": expected_context, "task_id": request.get("task_id"), "execution_token": request.get("execution_token")}, timeout=780)
        self._remember_verified_upload(store_id, video, expected_context, result)
        result.update(final_submit_blocked=True, submit_attempted=False)
        return result

    def inspect_upload(self, request: dict[str, Any]) -> dict[str, Any]:
        """Read the current upload state without re-injecting the media."""
        video = resolve_video(request.get("video_path") or request.get("video"))
        store_id = self._store_id(request.get("store_id"))
        expected_context = request.get("expected_context")
        result = self._invoke_stage("inspect-upload", {
            "store_id": store_id, "seller_mode": self._seller_mode(request), "video_path": video, "expected_context": expected_context,
            "task_id": request.get("task_id"), "execution_token": request.get("execution_token"),
        }, timeout=120)
        self._remember_verified_upload(store_id, video, expected_context, result)
        result.update(final_submit_blocked=True, submit_attempted=False)
        return result

    def prepare_form(self, request: dict[str, Any]) -> dict[str, Any]:
        video = resolve_video(request.get("video_path") or request.get("video"))
        cover = resolve_cover(request.get("cover_path") or request.get("cover"))
        caption = request.get("caption", "")
        hashtags = request.get("hashtags", [])
        if not isinstance(caption, str) or len(caption) > 2200:
            raise ZiniaoPublishError("文案长度不能超过 2200 字符")
        if not validate_hashtags(hashtags):
            raise ZiniaoPublishError("话题标签格式无效")
        for key in ("is_aigc", "brand_content_toggle"):
            if key in request and type(request[key]) is not bool:
                raise ZiniaoPublishError("披露设置必须是布尔值")
        account = str(request.get("account_id") or request.get("account") or "").strip()
        if not account or len(account) > 200:
            raise ZiniaoPublishError("请选择正确的 Seller Center 营销账号")
        store_id = self._store_id(request.get("store_id"))
        expected_context = request.get("expected_context")
        payload = {"store_id": store_id, "seller_mode": self._seller_mode(request), "video_path": video, "cover_path": cover, "caption": caption, "hashtags": hashtags,
                   "account_id": account, "account": account,
                   "is_aigc": request.get("is_aigc", False),
                   "brand_content_toggle": request.get("brand_content_toggle", False),
                   "expected_cover_fingerprint": request.get("expected_cover_fingerprint", ""),
                   "expected_cover_asset_fingerprint": request.get("expected_cover_asset_fingerprint", ""),
                   "upload_stage_verified": self._has_verified_upload(store_id, video, expected_context)}
        payload["expected_context"] = expected_context
        payload.update(task_id=request.get("task_id"), execution_token=request.get("execution_token"))
        result = self._invoke_stage("prepare-form", payload, timeout=960)
        result.update(final_submit_blocked=True, submit_attempted=False)
        return result

    def audit_form(self, request: dict[str, Any]) -> dict[str, Any]:
        requested_product = product_id(request.get("product_id"))
        video = resolve_video(request.get("video_path") or request.get("video"))
        cover = resolve_cover(request.get("cover_path") or request.get("cover"))
        caption = request.get("caption", "")
        hashtags = request.get("hashtags", [])
        if not isinstance(caption, str) or len(caption) > 2200:
            raise ZiniaoPublishError("文案长度不能超过 2200 字符")
        if not validate_hashtags(hashtags):
            raise ZiniaoPublishError("话题标签格式无效")
        for key in ("is_aigc", "brand_content_toggle"):
            if key in request and type(request[key]) is not bool:
                raise ZiniaoPublishError("披露设置必须是布尔值")
        account = str(request.get("account_id") or request.get("account") or "").strip()
        if not account or len(account) > 200:
            raise ZiniaoPublishError("请选择目标营销账号后再核验")
        store_id = self._store_id(request.get("store_id"))
        expected_context = request.get("expected_context")
        payload = {"store_id": store_id, "seller_mode": self._seller_mode(request), "video_path": video, "cover_path": cover, "caption": caption, "hashtags": hashtags, "product_id": requested_product,
                   "product_optional": not bool(requested_product),
                   "product_skipped": not bool(requested_product) and request.get("product_skipped") is True,
                   "account_id": account, "account": account,
                   "is_aigc": request.get("is_aigc", False),
                   "brand_content_toggle": request.get("brand_content_toggle", False),
                   "expected_cover_fingerprint": request.get("expected_cover_fingerprint", ""),
                   "expected_cover_asset_fingerprint": request.get("expected_cover_asset_fingerprint", ""),
                   "upload_stage_verified": self._has_verified_upload(store_id, video, expected_context)}
        payload["expected_context"] = expected_context
        payload.update(task_id=request.get("task_id"), execution_token=request.get("execution_token"))
        result = self._invoke_stage("audit", payload, timeout=420)
        result.update(read_only=True, final_submit_blocked=True, submit_attempted=False)
        return result

    def submit_form(self, request: dict[str, Any]) -> dict[str, Any]:
        """Run the explicit final Seller Center submit stage.

        The controller only calls this when debug mode is disabled and the
        preceding read-only audit has passed.  The worker still repeats its
        own live audit immediately before the click so a stale Canvas result
        cannot authorize a changed draft.
        """
        requested_product = product_id(request.get("product_id"))
        video = resolve_video(request.get("video_path") or request.get("video"))
        cover = resolve_cover(request.get("cover_path") or request.get("cover"))
        caption = request.get("caption", "")
        hashtags = request.get("hashtags", [])
        if not isinstance(caption, str) or len(caption) > 2200:
            raise ZiniaoPublishError("文案长度不能超过 2200 字符")
        if not validate_hashtags(hashtags):
            raise ZiniaoPublishError("话题标签格式无效")
        for key in ("is_aigc", "brand_content_toggle"):
            if key in request and type(request[key]) is not bool:
                raise ZiniaoPublishError("披露设置必须是布尔值")
        account = str(request.get("account_id") or request.get("account") or "").strip()
        if not account or len(account) > 200:
            raise ZiniaoPublishError("请选择目标营销账号后再提交")
        store_id = self._store_id(request.get("store_id"))
        expected_context = request.get("expected_context")
        payload = {
            "store_id": store_id, "seller_mode": self._seller_mode(request), "video_path": video, "cover_path": cover,
            "caption": caption, "hashtags": hashtags, "product_id": requested_product,
            "product_optional": not bool(requested_product),
            "product_skipped": not bool(requested_product) and request.get("product_skipped") is True,
            "account_id": account, "account": account,
            "is_aigc": request.get("is_aigc", False),
            "brand_content_toggle": request.get("brand_content_toggle", False),
            "expected_cover_fingerprint": request.get("expected_cover_fingerprint", ""),
            "expected_cover_asset_fingerprint": request.get("expected_cover_asset_fingerprint", ""),
            "upload_stage_verified": self._has_verified_upload(store_id, video, expected_context),
            "expected_context": expected_context,
        }
        result = self._invoke_stage("submit", payload, timeout=480)
        # A successful submit is an external write. Preserve the worker's
        # evidence and never rewrite it as a preparation-only response.
        result.setdefault("submit_attempted", True)
        result.setdefault("final_submit_blocked", False)
        if result.get("published") is True and result.get("confirmed") is True:
            self.release_task_lease(payload)
        return result

    def inspect_products(self, request: dict[str, Any]) -> dict[str, Any]:
        return self._product_stage(request, select=False)

    def select_product(self, request: dict[str, Any]) -> dict[str, Any]:
        return self._product_stage(request, select=True)

    def _product_stage(self, request: dict[str, Any], *, select: bool) -> dict[str, Any]:
        requested_product = product_id(request.get("product_id"), required=select)
        video = resolve_video(request.get("video_path") or request.get("video"))
        account = str(request.get("account_id") or request.get("account") or "").strip()
        if not video or not account or len(account) > 200:
            raise ZiniaoPublishError("商品操作需要已上传的视频和目标营销账号")
        store_id = self._store_id(request.get("store_id"))
        expected_context = request.get("expected_context")
        payload = {
            "store_id": store_id, "seller_mode": self._seller_mode(request), "video_path": video, "account_id": account, "product_id": requested_product,
            # The player can be recreated after account/form edits and report
            # preview_ready=false even though the upload itself was already
            # verified.  Pass the short-lived proof so the worker can safely
            # reuse that exact media for the product stage.
            "upload_stage_verified": self._has_verified_upload(store_id, video, expected_context),
            "task_id": request.get("task_id"), "execution_token": request.get("execution_token"),
        }
        if select and ("caption" in request or "hashtags" in request):
            caption, hashtags = request.get("caption", ""), request.get("hashtags", [])
            if not isinstance(caption, str) or len(caption) > 2200:
                raise ZiniaoPublishError("文案长度不能超过 2200 字符")
            if not validate_hashtags(hashtags):
                raise ZiniaoPublishError("话题标签格式无效")
            payload.update(caption=caption, hashtags=hashtags)
        payload["expected_context"] = expected_context
        result = self._invoke_stage("select-product" if select else "inspect-products", payload, timeout=600 if select else 480)
        result.update(final_submit_blocked=True, submit_attempted=False)
        return result

    def prepare(self, request: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(request, dict):
            raise ZiniaoPublishError("请求参数无效")
        video = resolve_video(request.get("video_path") or request.get("video"))
        cover = resolve_cover(request.get("cover_path") or request.get("cover"))
        caption = request.get("caption", "")
        if not isinstance(caption, str) or len(caption) > 2200:
            raise ZiniaoPublishError("文案长度不能超过 2200 字符")
        if "is_aigc" in request and type(request["is_aigc"]) is not bool:
            raise ZiniaoPublishError("AI 内容设置必须是布尔值")
        if "brand_content_toggle" in request and type(request["brand_content_toggle"]) is not bool:
            raise ZiniaoPublishError("品牌内容设置必须是布尔值")
        account = str(request.get("account_id") or request.get("account") or "").strip()
        if not account or len(account) > 200:
            raise ZiniaoPublishError("请先选择并确认紫鸟 Seller Center 店铺账号")
        job_id = str(request.get("request_id") or uuid.uuid4().hex)
        if not re.fullmatch(r"[A-Za-z0-9_-]{8,100}", job_id):
            raise ZiniaoPublishError("请求编号无效")
        payload = {
            "job_id": job_id,
            "store_id": self._store_id(request.get("store_id")),
            "seller_mode": self._seller_mode(request),
            "expected_context": request.get("expected_context"),
            "video_path": video,
            "cover_path": cover,
            "caption": caption,
            "account": account,
            "account_id": account,
            "is_aigc": request.get("is_aigc", False),
            "brand_content_toggle": request.get("brand_content_toggle", False),
            "open_form": bool(request.get("open_form", True)),
        }
        fingerprint = hashlib.sha256(json.dumps({
            "expected_context": payload["expected_context"],
            "seller_mode": payload["seller_mode"],
            "video": [video, Path(video).stat().st_size, Path(video).stat().st_mtime_ns],
            "cover": [cover, Path(cover).stat().st_size, Path(cover).stat().st_mtime_ns] if cover else None,
            "account": payload["account"], "caption": caption,
            "is_aigc": payload["is_aigc"], "brand_content_toggle": payload["brand_content_toggle"],
        }, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()
        with self._prepare_lock(job_id):
            target = self.job_dir / f"{job_id}.json"
            if target.exists():
                try:
                    previous = json.loads(target.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    previous = {}
                if previous.get("fingerprint") != fingerprint:
                    raise ZiniaoPublishError("请求编号已用于其他设置，请刷新节点后重试")
                if previous.get("prepared") is True:
                    return previous
                if previous.get("status") == "preparing":
                    raise ZiniaoPublishError("该准备任务仍在执行，请稍后再试")
            job = {
                "id": job_id, "status": "preparing", "stage": "preparing",
                "created_at": now(), "updated_at": now(), "account": payload["account"],
                "video_name": Path(video).name, "cover_name": Path(cover).name if cover else "",
                "prepared": False, "fingerprint": fingerprint,
            }
            self._persist(job)
            try:
                result = self._invoke("prepare", payload, timeout=840)
                result.setdefault("job_id", job_id)
                worker_prepared = bool(result.get("prepared"))
                result["prepared"] = worker_prepared
                result["final_submit_blocked"] = True
                result["submit_attempted"] = False
                job.update(status="prepared" if worker_prepared else "needs_manual_confirmation", stage=result.get("stage", "prepared"), prepared=worker_prepared, result=result, error=None if worker_prepared else "AI/品牌披露仍需在发布抽屉中手动确认")
            except ZiniaoPublishError as error:
                job.update(status="failed", stage="failed", prepared=False, error=str(error))
                self._persist(job)
                raise
            self._persist(job)
            return job

    def get(self, job_id: str) -> dict[str, Any]:
        if not re.fullmatch(r"[A-Za-z0-9_-]{8,100}", str(job_id)):
            raise ZiniaoPublishError("任务编号无效")
        target = self.job_dir / f"{job_id}.json"
        try:
            return json.loads(target.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise ZiniaoPublishError("找不到该紫鸟准备任务")


service = ZiniaoPublishService()


__all__ = [
    "JOBS", "ZiniaoPublishError", "ZiniaoPublishService", "resolve_video", "resolve_cover", "service",
]
