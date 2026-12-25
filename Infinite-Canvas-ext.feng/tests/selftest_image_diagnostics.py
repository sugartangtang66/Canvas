"""Offline tests for the Feng image-diagnostics patch; never imports the app."""
from __future__ import annotations

import contextlib
import importlib.util
import io
import pathlib
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock


PATCH_PATH = pathlib.Path(__file__).resolve().parents[1] / "features" / "image-diagnostics" / "patch.py"
SPEC = importlib.util.spec_from_file_location("feng_image_diagnostics_patch_test", PATCH_PATH)
PATCH = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PATCH)


def payload(**overrides):
    fields = {
        "provider_id": "custom-api-8",
        "model": "gemini-3.1-flash-image-preview-vertex",
        "operation": "",
        "reference_images": [SimpleNamespace(url="https://secret.invalid/image.png")],
        "size": 1024,
        "n": 1,
        "prompt": "PRIVATE PROMPT SHOULD NEVER BE LOGGED",
    }
    fields.update(overrides)
    return SimpleNamespace(**fields)


class ImageDiagnosticsTests(unittest.IsolatedAsyncioTestCase):
    def install(self, original):
        upstream = SimpleNamespace(build_online_image_result=original)
        self.assertTrue(PATCH.apply(upstream))
        return upstream

    async def test_success_is_returned_unchanged_and_called_once(self):
        result = {"images": ["/output/one.png"]}
        original = AsyncMock(return_value=result)
        upstream = self.install(original)
        with contextlib.redirect_stdout(io.StringIO()) as output:
            actual = await upstream.build_online_image_result(payload())
        self.assertIs(actual, result)
        original.assert_awaited_once()
        self.assertNotIn("PRIVATE PROMPT", output.getvalue())

    async def test_failure_is_reraised_once_and_logs_only_safe_fields(self):
        error = RuntimeError("secret url https://secret.invalid/?token=123")
        original = AsyncMock(side_effect=error)
        upstream = self.install(original)
        with contextlib.redirect_stdout(io.StringIO()) as output:
            with self.assertRaises(RuntimeError) as raised:
                await upstream.build_online_image_result(payload())
        self.assertIs(raised.exception, error)
        original.assert_awaited_once()
        logged = output.getvalue()
        self.assertIn("provider=custom-api-8", logged)
        self.assertIn("reference_count=1", logged)
        self.assertIn("exception=RuntimeError", logged)
        self.assertNotIn("PRIVATE PROMPT", logged)
        self.assertNotIn("secret.invalid", logged)
        self.assertNotIn("token=123", logged)

    async def test_status_and_cause_status_are_recorded_without_error_text(self):
        error = RuntimeError("provider message must remain private")
        error.status_code = 503
        cause = RuntimeError("upstream response")
        cause.status_code = 503
        error.__cause__ = cause
        original = AsyncMock(side_effect=error)
        upstream = self.install(original)
        with contextlib.redirect_stdout(io.StringIO()) as output:
            with self.assertRaises(RuntimeError):
                await upstream.build_online_image_result(payload())
        logged = output.getvalue()
        self.assertIn("status=503", logged)
        self.assertIn("cause=RuntimeError cause_status=503", logged)
        self.assertNotIn("provider message", logged)

    async def test_wrapped_function_keeps_name_and_idempotence(self):
        async def build_online_image_result(request):
            return request

        upstream = self.install(build_online_image_result)
        wrapped = upstream.build_online_image_result
        self.assertEqual(wrapped.__name__, "build_online_image_result")
        self.assertFalse(PATCH.apply(upstream))
        request = payload()
        self.assertIs(await wrapped(request), request)

    async def test_diagnostic_failure_does_not_replace_generation_failure(self):
        error = RuntimeError("original failure")
        original = AsyncMock(side_effect=error)
        upstream = self.install(original)
        saved = PATCH._write_failure_diagnostic
        PATCH._write_failure_diagnostic = lambda *_args: (_ for _ in ()).throw(OSError("log unavailable"))
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaises(RuntimeError) as raised:
                    await upstream.build_online_image_result(payload())
            self.assertIs(raised.exception, error)
            original.assert_awaited_once()
        finally:
            PATCH._write_failure_diagnostic = saved


if __name__ == "__main__":
    unittest.main(verbosity=2)
