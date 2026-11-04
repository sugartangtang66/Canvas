"""Photoshop feature service initialization hook."""
from __future__ import annotations

from feng_services import ps_bridge_service


def initialize() -> None:
    ps_bridge_service.initialize()
