"""No live gateway discovery, sockets, API tokens or billable image calls."""

import io
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, Mock, patch

from support.harness import load_module


class ImageDiagnosticsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        with patch.dict(sys.modules, main=None):
            self.diagnostics = load_module('features/image-diagnostics/patch.py')
        self.generate = AsyncMock()
        self.app = SimpleNamespace(build_online_image_result=self.generate)
        self.payload = SimpleNamespace(provider_id='local-demo', model='demo\nmodel',
                                       prompt='private-prompt', operation='unknown-operation',
                                       reference_images=['https://private.invalid/ref', 'data:image/png;base64,AA=='],
                                       size=1024, n=2)
        with redirect_stdout(io.StringIO()):
            self.assertTrue(self.diagnostics.apply(self.app))

    async def test_double_install_still_calls_once_and_forwards_result_and_arguments(self):
        wrapper = self.app.build_online_image_result
        self.assertFalse(self.diagnostics.apply(self.app))
        self.assertIs(wrapper, self.app.build_online_image_result)
        with redirect_stdout(io.StringIO()) as log:
            result = await self.app.build_online_image_result(self.payload, 'extra', mode='sample')
        self.assertIs(result, self.generate.return_value)
        self.generate.assert_awaited_once_with(self.payload, 'extra', mode='sample')
        self.assertEqual(log.getvalue(), '')

    async def test_failure_logs_counts_and_status_but_no_prompt_image_or_error_text(self):
        error = RuntimeError('private-detail')
        error.status_code = 503
        error.__cause__ = ValueError('private-cause')
        error.__cause__.response = SimpleNamespace(status_code=429)
        self.generate.side_effect = error
        log = io.StringIO()
        with redirect_stdout(log), redirect_stderr(log), self.assertRaises(RuntimeError) as caught:
            await self.app.build_online_image_result(self.payload)
        self.assertIs(caught.exception, error)
        self.generate.assert_awaited_once_with(self.payload)
        self.assertEqual(len(log.getvalue().splitlines()), 1)
        for field in ('provider=local-demo', 'model=demo_model', 'operation=other', 'reference_count=2',
                      'requested_size=1024', 'requested_n=2', 'exception=RuntimeError status=503',
                      'cause=ValueError cause_status=429'):
            self.assertIn(field, log.getvalue())
        for private in ('private', 'base64', 'AA==', 'unknown-operation'):
            self.assertNotIn(private, log.getvalue())

    async def test_log_failure_does_not_hide_or_retry_original_failure(self):
        error = TimeoutError('unavailable')
        self.generate.side_effect = error
        self.diagnostics._write_failure_diagnostic = Mock(side_effect=OSError('log full'))
        with self.assertRaises(TimeoutError) as caught:
            await self.app.build_online_image_result(self.payload)
        self.assertIs(caught.exception, error)
        self.generate.assert_awaited_once_with(self.payload)


GATEWAY = 'https://mock.invalid'
IMAGE = 'https://cdn.invalid/result.png'
REF = 'data:image/png;base64,AA=='
READY = 'https://images.alicdn.com/already-uploaded.png'


def response(code, body=None):
    return SimpleNamespace(status_code=code, text='test response', json=lambda: body)


class AccioRequestTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.client = SimpleNamespace(post=AsyncMock(), get=AsyncMock())
        self.factory = MagicMock()
        self.factory.return_value.__aenter__.return_value = self.client
        # Stub the import itself, so a test cannot fall through to a real HTTP client.
        with patch.dict(sys.modules, httpx=SimpleNamespace(AsyncClient=self.factory), main=None):
            self.bridge = load_module('feng_services/accio_bridge_service.py')
        self.creds = {'url': GATEWAY, 'username': 'fixture', 'password': 'offline-sentinel',
                      'source': 'test', 'account_id': 'example'}
        self.bridge.resolve_gateway_credentials = Mock(return_value=self.creds)

    def assert_posts(self, *paths):
        self.assertEqual([c.args[0] for c in self.client.post.await_args_list],
                         [GATEWAY + path for path in paths])
        self.assertEqual(self.client.post.call_count, len(paths))
        self.client.get.assert_not_called()

    async def test_missing_credentials_and_missing_references_cost_zero_requests(self):
        self.assertFalse((await self.bridge.edit_or_outpaint_image('demo', []))['success'])
        self.creds['password'] = ''
        self.assertFalse((await self.bridge.check_gateway_health())['connected'])
        self.assertFalse((await self.bridge.generate_image('demo'))['success'])
        self.assertFalse((await self.bridge.edit_or_outpaint_image('demo', [REF]))['success'])
        url, error = await self.bridge.upload_image_to_cdn(REF)
        self.assertIsNone(url)
        self.assertTrue(error)
        self.factory.assert_not_called()

    async def test_health_issues_only_one_get_and_does_not_expose_password_or_auth_header(self):
        self.client.get.return_value = response(200)
        status = await self.bridge.check_gateway_health()
        self.client.get.assert_awaited_once()
        self.client.post.assert_not_called()
        self.assertEqual(self.client.get.await_args.args, (GATEWAY + '/api/health',))
        header = self.client.get.await_args.kwargs['headers']['Authorization']
        self.assertTrue(header.startswith('Basic '))
        self.assertTrue(status['connected'])
        for value in ('password', self.creds['password'], header, header.split()[-1]):
            self.assertNotIn(value, repr(status))

    async def test_generate_once_normalizes_options_and_extracts_nested_image(self):
        self.client.post.return_value = response(200, {'data': {'results': [{'imageUrl': IMAGE}]}})
        result = await self.bridge.generate_image('demo', 'unsupported', '2k', 'unknown')
        self.assert_posts('/api/image/generate')
        self.assertTrue(result['success'])
        self.assertEqual(result['url'], IMAGE)
        self.assertEqual(self.client.post.await_args.kwargs['json'], {
            'prompt': 'demo', 'aspect_ratio': '1:1', 'resolution': '2K',
            'model_code': 'auto', 'task_type': 'auto',
        })

    async def test_generation_failure_or_timeout_never_retries_or_logs_credentials(self):
        for failure in (response(429), response(200, {}), TimeoutError('no reply')):
            with self.subTest(failure=failure):
                self.client.post.reset_mock()
                self.client.post.side_effect = [failure]
                log = io.StringIO()
                with redirect_stdout(log), redirect_stderr(log):
                    result = await self.bridge.generate_image('private-prompt')
                self.assert_posts('/api/image/generate')
                self.assertFalse(result['success'])
                self.assertTrue(result['error'])
                for private in ('private-prompt', self.creds['password'], self.bridge.get_auth_header(self.creds)):
                    self.assertNotIn(private, log.getvalue())

    async def test_edit_uploads_only_uncached_refs_then_sends_one_edit_in_order(self):
        uploaded = 'https://cdn.invalid/uploaded.png'
        self.client.post.side_effect = [response(200, {'data': {'url': uploaded}}),
                                        response(200, {'images': [IMAGE]})]
        result = await self.bridge.edit_or_outpaint_image('extend', [REF, READY], '3:2', must_keep=['logo'])
        self.assert_posts('/api/image/cdn/upload', '/api/image/edit')
        upload, edit = self.client.post.await_args_list
        self.assertEqual(upload.kwargs['json'], {'data': REF})
        self.assertEqual(edit.kwargs['json']['reference_images'], [uploaded, READY])
        self.assertEqual(edit.kwargs['json']['must_keep'], ['logo'])
        self.assertEqual(result['url'], IMAGE)

    async def test_failed_upload_aborts_before_next_upload_or_paid_edit(self):
        self.client.post.return_value = response(503)
        result = await self.bridge.edit_or_outpaint_image('demo', [REF, REF])
        self.assertFalse(result['success'])
        self.assert_posts('/api/image/cdn/upload')

    async def test_edit_failure_does_not_fallback_to_generation_or_retry(self):
        self.client.post.return_value = response(503)
        result = await self.bridge.edit_or_outpaint_image('demo', [READY])
        self.assertFalse(result['success'])
        self.assertEqual(result['status_code'], 503)
        self.assert_posts('/api/image/edit')
