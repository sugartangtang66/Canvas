"""TK-only Accio Phoenix session selection safeguards."""
from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import HTTPException


def _credential_root(phoenix: Any) -> Path:
    """Select by credential freshness and reject indistinguishable sessions."""
    candidates = []
    for root in phoenix._credential_root_candidates():
        credentials = root / "credentials.enc"
        local_state = root / "Local State"
        if not credentials.is_file() or not local_state.is_file():
            continue
        try:
            activity = credentials.stat().st_mtime_ns
        except OSError:
            continue
        candidates.append((activity, root))

    if not candidates:
        raise HTTPException(
            status_code=503,
            detail="Accio Agent direct session is unavailable. Open Accio Desktop and sign in again.",
        )

    candidates.sort(key=lambda item: item[0], reverse=True)
    if len(candidates) > 1 and candidates[0][0] == candidates[1][0]:
        raise HTTPException(
            status_code=503,
            detail="Accio Agent session location is ambiguous. Keep one signed-in Accio profile and restart Canvas.",
        )
    return candidates[0][1]


def install(phoenix: Any) -> None:
    """Override Phoenix session lookup without editing the shared extension."""
    phoenix._credential_root = lambda: _credential_root(phoenix)
