from __future__ import annotations

import asyncio
import base64
import ctypes
import json
import os
import re
import time
import urllib.parse
from ctypes import wintypes
from pathlib import Path
from typing import Any, Dict, Optional

import httpx
from fastapi import HTTPException

from services.accio_gateway_service import accio_accounts_dirs, load_gateway_config


PHOENIX_GATEWAY_BASE = "https://phoenix-gw.alibaba.com"
DIRECT_VIDEO_EDIT_REFERENCE_LIMIT = 9
DIRECT_VIDEO_MAX_BYTES = 250 * 1024 * 1024
_SESSION_CACHE: Dict[str, Any] = {}
_SESSION_CACHE_TTL_SECONDS = 30


class _DataBlob(ctypes.Structure):
    _fields_ = [
        ("size", wintypes.DWORD),
        ("data", ctypes.POINTER(ctypes.c_ubyte)),
    ]


def _dpapi_decrypt(value: bytes) -> bytes:
    if os.name != "nt":
        raise HTTPException(status_code=503, detail="Accio Agent direct session bridge requires Windows")
    source_buffer = ctypes.create_string_buffer(value)
    source = _DataBlob(len(value), ctypes.cast(source_buffer, ctypes.POINTER(ctypes.c_ubyte)))
    output = _DataBlob()
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32
    if not crypt32.CryptUnprotectData(
        ctypes.byref(source),
        None,
        None,
        None,
        None,
        0,
        ctypes.byref(output),
    ):
        raise HTTPException(status_code=503, detail="Accio Agent could not open the current Windows session")
    try:
        return ctypes.string_at(output.data, output.size)
    finally:
        kernel32.LocalFree(output.data)


def _credential_root_candidates() -> list[Path]:
    result = []
    seen = set()
    for env_name in ("APPDATA", "LOCALAPPDATA"):
        root = str(os.environ.get(env_name) or "").strip()
        if not root:
            continue
        candidate = Path(root) / "Accio"
        key = os.path.normcase(os.path.abspath(str(candidate)))
        if key not in seen:
            seen.add(key)
            result.append(candidate)
    return result


def _credential_root() -> Path:
    candidates = []
    for root in _credential_root_candidates():
        local_state = root / "Local State"
        credentials = root / "credentials.enc"
        if not local_state.is_file() or not credentials.is_file():
            continue
        try:
            activity = max(local_state.stat().st_mtime_ns, credentials.stat().st_mtime_ns)
        except OSError:
            activity = 0
        candidates.append((activity, root))
    if candidates:
        return max(candidates, key=lambda item: item[0])[1]
    raise HTTPException(
        status_code=503,
        detail="Accio Agent direct session is unavailable. Open Accio Desktop and sign in again.",
    )


def _find_access_token(value: Any) -> str:
    if isinstance(value, dict):
        for key, item in value.items():
            normalized = re.sub(r"[^a-z]", "", str(key).lower())
            if normalized == "accesstoken" and isinstance(item, str) and item.strip():
                return item.strip()
        for item in value.values():
            token = _find_access_token(item)
            if token:
                return token
    elif isinstance(value, list):
        for item in value:
            token = _find_access_token(item)
            if token:
                return token
    return ""


def _route_region(value: Any) -> str:
    if not isinstance(value, dict):
        return ""
    user = value.get("user")
    return str(user.get("routeRegion") or "").strip() if isinstance(user, dict) else ""


def _decrypt_accio_credentials() -> Dict[str, Any]:
    root = _credential_root()
    try:
        local_state = json.loads((root / "Local State").read_text(encoding="utf-8"))
        wrapped_key = base64.b64decode(local_state["os_crypt"]["encrypted_key"])
        encrypted_credentials = (root / "credentials.enc").read_bytes()
    except Exception as exc:
        raise HTTPException(status_code=503, detail="Accio Agent session files are invalid") from exc
    if not wrapped_key.startswith(b"DPAPI") or not encrypted_credentials.startswith(b"v10"):
        raise HTTPException(status_code=503, detail="This Accio session format is not supported")
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    except ImportError as exc:
        raise HTTPException(
            status_code=503,
            detail="Accio Agent direct bridge dependency is missing. Restart with run-custom.bat to install it.",
        ) from exc
    try:
        aes_key = _dpapi_decrypt(wrapped_key[5:])
        plain = AESGCM(aes_key).decrypt(
            encrypted_credentials[3:15],
            encrypted_credentials[15:],
            None,
        )
        credentials = json.loads(plain.decode("utf-8"))
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail="Accio Agent session expired or belongs to another Windows user. Sign in to Accio again.",
        ) from exc
    if not isinstance(credentials, dict):
        raise HTTPException(status_code=503, detail="Accio Agent session data is invalid")
    return credentials


def _discover_team_id(account_id: str) -> str:
    account_id = str(account_id or "").strip()
    if not account_id:
        return ""
    candidates = []
    prefix = f"{account_id}_"
    for accounts_dir in accio_accounts_dirs():
        if not accounts_dir.is_dir():
            continue
        for path in accounts_dir.glob(f"{account_id}_*"):
            if not path.is_dir() or not path.name.startswith(prefix):
                continue
            team_id = path.name[len(prefix):].strip()
            if not team_id:
                continue
            activity_paths = [path / "video-tasks.json", path / "conversations", path]
            activity = 0
            for activity_path in activity_paths:
                try:
                    activity = max(activity, activity_path.stat().st_mtime_ns)
                except OSError:
                    continue
            has_activity_file = any(item.exists() for item in activity_paths[:-1])
            candidates.append((has_activity_file, activity, team_id))
    return max(candidates, default=(False, 0, ""))[2]


def _session_context() -> Dict[str, str]:
    cached_at = float(_SESSION_CACHE.get("cached_at") or 0)
    if _SESSION_CACHE and time.monotonic() - cached_at < _SESSION_CACHE_TTL_SECONDS:
        return {
            "access_token": str(_SESSION_CACHE.get("access_token") or ""),
            "team_id": str(_SESSION_CACHE.get("team_id") or ""),
            "route_region": str(_SESSION_CACHE.get("route_region") or ""),
        }
    credentials = _decrypt_accio_credentials()
    token = _find_access_token(credentials)
    if not token:
        raise HTTPException(status_code=503, detail="Accio Agent is not logged in. Sign in to Accio and retry.")
    config = load_gateway_config()
    context = {
        "access_token": token,
        "team_id": _discover_team_id(str(config.get("account_id") or "")),
        "route_region": _route_region(credentials),
    }
    _SESSION_CACHE.clear()
    _SESSION_CACHE.update({**context, "cached_at": time.monotonic()})
    return context


def clear_session_cache() -> None:
    _SESSION_CACHE.clear()


def direct_session_status() -> Dict[str, Any]:
    """Report direct-session readiness without exposing credentials or filesystem paths."""
    try:
        session = _session_context()
    except HTTPException as exc:
        message = str(exc.detail or "Accio Agent direct session is unavailable")
        normalized = message.lower()
        if "dependency" in normalized:
            state = "dependency_missing"
        elif "not logged in" in normalized:
            state = "login_required"
        elif "expired" in normalized or "windows session" in normalized or "another windows user" in normalized:
            state = "session_invalid"
        else:
            state = "session_unavailable"
        return {
            "ready": False,
            "state": state,
            "teamContextReady": False,
            "message": message,
        }
    except Exception:
        return {
            "ready": False,
            "state": "session_unavailable",
            "teamContextReady": False,
            "message": "Accio Agent direct session is unavailable. Sign in to Accio again.",
        }
    return {
        "ready": bool(session.get("access_token")),
        "state": "ready" if session.get("access_token") else "login_required",
        "teamContextReady": bool(session.get("team_id")),
        "message": "",
    }


def _token_expiry_status(token: str) -> Dict[str, Optional[bool]]:
    """Inspect JWT expiry metadata without returning any part of the token."""
    parts = str(token or "").split(".")
    if len(parts) != 3:
        return {"known": False, "expired": None}
    try:
        payload = parts[1] + "=" * (-len(parts[1]) % 4)
        claims = json.loads(base64.urlsafe_b64decode(payload).decode("utf-8"))
        expires_at = float(claims.get("exp"))
    except (ValueError, TypeError, KeyError, json.JSONDecodeError):
        return {"known": False, "expired": None}
    return {"known": True, "expired": expires_at <= time.time()}


def _diagnostic_failure(state: str, message: str, checks: Dict[str, Any]) -> Dict[str, Any]:
    actions = {
        "windows_required": "Run Infinite Canvas on the same Windows computer and user account as Accio Desktop.",
        "dependency_missing": "Restart Canvas with run-custom.bat while the computer is online.",
        "credentials_missing": "Open Accio Desktop on this computer, sign in, and then restart Canvas.",
        "dpapi_failed": "Sign out and sign in to Accio again under the same Windows user that runs Canvas.",
        "token_missing": "Sign out and sign in to Accio again, then restart Canvas.",
        "team_context_missing": "Open Accio's default agent and send one message, then retry.",
        "phoenix_auth_rejected": "Sign in to Accio again and verify that this account can use HappyHorse video editing.",
        "phoenix_request_rejected": "Review the upstream rejection reason. A model, parameter, account policy, or content check is not a token failure.",
        "phoenix_unavailable": "Check the network connection and retry the diagnostics.",
    }
    return {
        "ready": False,
        "state": state,
        "checks": checks,
        "message": message,
        "nextAction": actions.get(state, "Restart Accio and Canvas, then retry the diagnostics."),
    }


async def direct_session_diagnostics(*, check_upstream: bool = True) -> Dict[str, Any]:
    """Run migration checks without exposing credentials or creating a video task."""
    checks: Dict[str, Any] = {
        "windows": os.name == "nt",
        "dependency": False,
        "credentialFiles": False,
        "dpapiDecrypt": False,
        "tokenPresent": False,
        "tokenExpiryKnown": False,
        "tokenExpired": None,
        "teamContext": False,
        "phoenixEstimate": None if not check_upstream else False,
    }
    if not checks["windows"]:
        return _diagnostic_failure("windows_required", "The direct Accio session bridge requires Windows.", checks)

    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM  # noqa: F401
    except ImportError:
        return _diagnostic_failure("dependency_missing", "The cryptography dependency is not installed.", checks)
    checks["dependency"] = True

    credential_roots = [
        root
        for root in _credential_root_candidates()
        if (root / "Local State").is_file() and (root / "credentials.enc").is_file()
    ]
    checks["credentialFiles"] = bool(credential_roots)
    if not credential_roots:
        return _diagnostic_failure("credentials_missing", "No current Accio Desktop credentials were found.", checks)

    try:
        credentials = _decrypt_accio_credentials()
    except HTTPException:
        return _diagnostic_failure(
            "dpapi_failed",
            "The current Windows user could not decrypt the local Accio session.",
            checks,
        )
    checks["dpapiDecrypt"] = True

    token = _find_access_token(credentials)
    checks["tokenPresent"] = bool(token)
    if not token:
        return _diagnostic_failure("token_missing", "The decrypted Accio session has no access token.", checks)
    expiry = _token_expiry_status(token)
    checks["tokenExpiryKnown"] = bool(expiry["known"])
    checks["tokenExpired"] = expiry["expired"]

    config = load_gateway_config()
    team_id = _discover_team_id(str(config.get("account_id") or ""))
    checks["teamContext"] = bool(team_id)
    if not team_id:
        return _diagnostic_failure("team_context_missing", "No recent Accio team context was found on this computer.", checks)

    if check_upstream:
        try:
            await _phoenix_request(
                "/api/video/estimate",
                {
                    "model": "happyhorse-1.0-video-edit",
                    "mode": "video-edit",
                    "prompt": "Canvas migration diagnostics",
                    "duration": 3,
                    "resolution": "720P",
                },
                timeout=45,
            )
        except HTTPException as exc:
            status_code = int(exc.status_code or 0)
            if status_code in {401, 403}:
                state = "phoenix_auth_rejected"
            elif status_code == 503:
                state = "phoenix_unavailable"
            else:
                state = "phoenix_request_rejected"
            safe_detail = _redact_sensitive(str(exc.detail or ""), secrets=(token,))
            message = "The Accio Phoenix estimate check failed."
            if safe_detail:
                message = f"{message} {str(safe_detail)[:500]}"
            return _diagnostic_failure(state, message, checks)
        checks["phoenixEstimate"] = True

    return {
        "ready": True,
        "state": "ready",
        "checks": checks,
        "message": "HappyHorse direct video editing is ready on this computer.",
        "nextAction": "",
    }


def _safe_error(response: httpx.Response) -> str:
    try:
        value = response.json()
    except ValueError:
        return f"HTTP {response.status_code}"
    if isinstance(value, dict):
        detail = value.get("message") or value.get("error") or value.get("code")
        if isinstance(detail, dict):
            detail = detail.get("message") or detail.get("code")
        if detail:
            return str(detail)[:500]
    return f"HTTP {response.status_code}"


def _redact_sensitive(value: Any, *, secrets: tuple[str, ...] = ()) -> Any:
    if isinstance(value, dict):
        redacted = {}
        for key, item in value.items():
            normalized = re.sub(r"[^a-z]", "", str(key).lower())
            if any(name in normalized for name in ("token", "password", "authorization", "secret")):
                redacted[key] = "[redacted]"
            else:
                redacted[key] = _redact_sensitive(item, secrets=secrets)
        return redacted
    if isinstance(value, list):
        return [_redact_sensitive(item, secrets=secrets) for item in value]
    if isinstance(value, str):
        result = value
        for secret in secrets:
            if secret:
                result = result.replace(secret, "[redacted]")
        return result
    return value


async def _phoenix_request(
    path: str,
    payload: Dict[str, Any],
    *,
    timeout: float,
) -> Dict[str, Any]:
    gateway_base = str(os.environ.get("ACCIO_PHOENIX_GATEWAY_BASE") or PHOENIX_GATEWAY_BASE).rstrip("/")
    for attempt in range(2):
        session = _session_context()
        request_payload = {**payload, "accessToken": session["access_token"]}
        headers = {"Accept": "application/json", "Content-Type": "application/json"}
        if session["team_id"]:
            request_payload["teamId"] = session["team_id"]
            headers["x-team-id"] = session["team_id"]
        if session["route_region"]:
            headers["x-accio-route-region"] = session["route_region"]
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(connect=20, read=timeout, write=timeout, pool=20),
                trust_env=False,
            ) as client:
                response = await client.post(f"{gateway_base}{path}", headers=headers, json=request_payload)
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=503, detail=f"Accio Phoenix request unavailable: {exc}") from exc
        if response.status_code in {401, 403}:
            clear_session_cache()
            if attempt == 0:
                continue
            raise HTTPException(status_code=401, detail="Accio Agent session expired. Sign in to Accio and retry.")
        if response.is_error:
            raise HTTPException(status_code=502, detail=f"Accio Phoenix rejected the request: {_safe_error(response)}")
        try:
            result = response.json()
        except ValueError as exc:
            raise HTTPException(status_code=502, detail="Accio Phoenix returned a non-JSON response") from exc
        if not isinstance(result, dict):
            raise HTTPException(status_code=502, detail="Accio Phoenix returned an invalid response")
        if result.get("success") is False:
            raise HTTPException(status_code=502, detail=f"Accio Phoenix failed: {_safe_error(response)}")
        return _redact_sensitive(result, secrets=(session["access_token"],))
    raise HTTPException(status_code=401, detail="Accio Agent session expired. Sign in to Accio and retry.")


def _response_data(result: Dict[str, Any]) -> Dict[str, Any]:
    data = result.get("data")
    return data if isinstance(data, dict) else {}


def is_direct_video_edit_payload(payload: Dict[str, Any]) -> bool:
    return (
        str(payload.get("model") or "") == "happyhorse-1.0-video-edit"
        and str(payload.get("mode") or "") == "video-edit"
    )


def _direct_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
    allowed = {
        "provider",
        "mode",
        "model",
        "prompt",
        "duration",
        "resolution",
        "ratio",
        "video_url",
        "image_url",
        "image_urls",
        "reference_images",
        "mediaList",
        "seed",
        "watermark",
    }
    request = {key: value for key, value in payload.items() if key in allowed and value is not None}
    if not request.get("ratio") and payload.get("aspect_ratio"):
        request["ratio"] = str(payload["aspect_ratio"]).strip()
    return request


def _decode_video_data_uri(value: str) -> tuple[bytes, str, str]:
    match = re.fullmatch(
        r"data:(video/[^;,]+);base64,(.*)",
        str(value or "").strip(),
        flags=re.DOTALL | re.IGNORECASE,
    )
    if not match:
        raise HTTPException(status_code=422, detail="Accio Agent source video data is invalid")
    try:
        raw = base64.b64decode(match.group(2), validate=True)
    except (ValueError, base64.binascii.Error) as exc:
        raise HTTPException(status_code=422, detail="Accio Agent source video data is invalid") from exc
    if not raw or len(raw) > DIRECT_VIDEO_MAX_BYTES:
        raise HTTPException(status_code=413, detail="Accio Agent source video must be between 1 byte and 250 MB")
    subtype = match.group(1).split("/", 1)[1].split("+", 1)[0].lower()
    extension = "mov" if subtype == "quicktime" else "mp4" if subtype in {"mp4", "mpeg4"} else subtype
    return raw, match.group(1).lower(), f"canvas-video-edit.{extension}"


async def _upload_video_bytes(raw: bytes, content_type: str, filename: str) -> str:
    presign = await _phoenix_request("/api/video/upload", {"fileName": filename}, timeout=45)
    data = _response_data(presign)
    upload_url = str(data.get("uploadUrl") or "")
    public_url = str(data.get("publicUrl") or "")
    if not upload_url or not public_url.startswith("https://"):
        raise HTTPException(status_code=502, detail="Accio Phoenix video upload did not return a usable URL")
    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(connect=20, read=90, write=120, pool=20),
            follow_redirects=False,
            trust_env=False,
        ) as client:
            response = await client.put(upload_url, headers={"Content-Type": content_type}, content=raw)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"Accio Phoenix video upload failed: {exc}") from exc
    if response.is_error:
        raise HTTPException(status_code=502, detail=f"Accio Phoenix video upload failed: HTTP {response.status_code}")
    return public_url


async def _public_video_url(value: str) -> str:
    source = str(value or "").strip()
    parsed = urllib.parse.urlparse(source)
    if parsed.scheme == "https" and parsed.hostname:
        return source
    if source.startswith("data:video/"):
        raw, content_type, filename = _decode_video_data_uri(source)
        return await _upload_video_bytes(raw, content_type, filename)
    path = Path(source)
    if path.is_file():
        size = path.stat().st_size
        if not size or size > DIRECT_VIDEO_MAX_BYTES:
            raise HTTPException(status_code=413, detail="Accio Agent source video must be between 1 byte and 250 MB")
        content_type = "video/quicktime" if path.suffix.lower() == ".mov" else "video/mp4"
        raw = await asyncio.to_thread(path.read_bytes)
        return await _upload_video_bytes(raw, content_type, path.name)
    raise HTTPException(status_code=422, detail="Accio Agent direct video edit requires a local Canvas video or public HTTPS URL")


async def estimate_direct_video_edit(payload: Dict[str, Any]) -> Dict[str, Any]:
    request = _direct_payload(payload)
    request.pop("video_url", None)
    request.pop("mediaList", None)
    return await _phoenix_request("/api/video/estimate", request, timeout=45)


async def submit_direct_video_edit(payload: Dict[str, Any]) -> Dict[str, Any]:
    request = _direct_payload(payload)
    video_url = await _public_video_url(str(request.get("video_url") or ""))
    references = [str(item or "").strip() for item in request.get("reference_images") or [] if str(item or "").strip()]
    if not references:
        references = [str(item or "").strip() for item in request.get("image_urls") or [] if str(item or "").strip()]
    if len(references) > DIRECT_VIDEO_EDIT_REFERENCE_LIMIT:
        raise HTTPException(
            status_code=422,
            detail=f"HappyHorse Video Edit direct mode supports at most {DIRECT_VIDEO_EDIT_REFERENCE_LIMIT} reference images",
        )
    request["video_url"] = video_url
    request["mediaList"] = [{"type": "video", "url": video_url}]
    if references:
        request.update(
            {
                "image_url": references[0],
                "image_urls": references,
                "reference_images": references,
                "mediaList": [
                    {"type": "video", "url": video_url},
                    *({"type": "reference_image", "url": url} for url in references),
                ],
            }
        )
    else:
        for key in ("image_url", "image_urls", "reference_images"):
            request.pop(key, None)
    return await _phoenix_request("/api/video/generate", request, timeout=60)


async def query_direct_video(task_id: str) -> Dict[str, Any]:
    return await _phoenix_request("/api/video/query", {"taskId": str(task_id or "").strip()}, timeout=45)
