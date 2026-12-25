"""Offline contract tests for the DeepSeek reasoning bridge."""
from __future__ import annotations

import asyncio
import importlib.util
import json
from types import SimpleNamespace
from pathlib import Path

import httpx
from fastapi import FastAPI


MODULE_PATH = Path(__file__).with_name("patch.py")
SPEC = importlib.util.spec_from_file_location("feng_llm_reasoning_effort_patch_test", MODULE_PATH)
assert SPEC and SPEC.loader
PATCH = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PATCH)
PATCH.apply(SimpleNamespace(app=FastAPI()))


def _capture_request(body: dict) -> dict:
    captured = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured.update(json.loads(request.content))
        return httpx.Response(200, json={"choices": []})

    async def run() -> None:
        transport = httpx.MockTransport(handler)
        async with httpx.AsyncClient(transport=transport) as client:
            await client.post("https://relay.example/v1/chat/completions", json=body)

    asyncio.run(run())
    return captured


def test_effort_is_scoped_to_deepseek() -> None:
    token = PATCH._EFFORT.set("high")
    try:
        body = _capture_request({"model": "deepseek-v4.1-flash-1214", "messages": []})
    finally:
        PATCH._EFFORT.reset(token)
    assert body["reasoning_effort"] == "high"
    assert "thinking" not in body


def test_off_uses_thinking_disabled() -> None:
    token = PATCH._EFFORT.set("off")
    try:
        body = _capture_request({"model": "deepseek-v4.1-flash-1214", "messages": []})
    finally:
        PATCH._EFFORT.reset(token)
    assert body["thinking"] == {"type": "disabled"}
    assert "reasoning_effort" not in body


def test_non_deepseek_is_unchanged() -> None:
    token = PATCH._EFFORT.set("max")
    try:
        body = _capture_request({"model": "gemini-4-hydrogen", "messages": []})
    finally:
        PATCH._EFFORT.reset(token)
    assert body == {"model": "gemini-4-hydrogen", "messages": []}


if __name__ == "__main__":
    test_effort_is_scoped_to_deepseek()
    test_off_uses_thinking_disabled()
    test_non_deepseek_is_unchanged()
    print("llm-reasoning-effort contract tests: OK")
