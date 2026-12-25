"""Exercise the real orphan lifecycle and JSON store against temporary media."""

import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from support.harness import load_module


SERVICE = 'features/orphan-media-cleanup/service.py'
SAVE = '/api/canvases/{canvas_id}'
IMAGE = '/assets/output/one.png'
VIDEO = '/output/two.mp4'
MONTH = 30 * 24 * 60 * 60 * 1000


def canvas(*urls):
    return {'nodes': [{'type': 'output', 'images': [{'url': u} for u in urls]}]}


class OrphanMediaTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.canvases = self.root / 'canvases'
        self.canvases.mkdir()
        self.state = self.root / 'data' / 'test.json'
        self.media = {IMAGE: self.root / 'one.png', VIDEO: self.root / 'two.mp4'}
        for file in self.media.values():
            file.write_bytes(b'fixture')
        self.upstream = ModuleType('main')
        self.upstream.CANVAS_DIR = str(self.canvases)
        self.upstream.output_file_from_url = Mock(side_effect=self.media.get)
        self.upstream.app = SimpleNamespace(routes=[])
        modules = patch.dict(sys.modules, {'main': self.upstream})
        modules.start()
        self.addCleanup(modules.stop)
        self.now = 1_800_000_000_000
        self.reload_service()

    def reload_service(self):
        self.service = load_module(SERVICE)
        self.service.DATA_PATH = str(self.state)
        self.service.now_ms = lambda: self.now

    def save_fixture(self, name, data):
        (self.canvases / name).write_text(json.dumps(data), encoding='utf-8')

    def records(self):
        items = json.loads(self.state.read_text(encoding='utf-8'))['items']
        return list(items.values())

    def route(self, method, path, original):
        route = SimpleNamespace(path=path, methods={method}, endpoint=original,
                                dependant=SimpleNamespace(call=original))
        self.upstream.app.routes.append(route)
        return route

    def test_only_generated_node_media_count_as_references(self):
        data = canvas(IMAGE + '?v=12', IMAGE, '/input/manual.png', '/output/report.json',
                      'https://example.invalid/output/one.png')
        data['nodes'].extend([None, {'nested': [{'src': VIDEO}, {'audio': '/output/track.WAV'}]}])
        data['logs'] = [{'url': '/output/log-only.jpg'}]
        self.assertEqual(self.service._canvas_urls(data), {IMAGE, VIDEO, '/output/track.WAV'})

    async def test_save_tracks_only_last_reference_and_restoring_cancels_cleanup(self):
        self.save_fixture('other.json', canvas(VIDEO + '?v=2'))
        self.upstream.load_canvas = Mock(return_value=canvas(IMAGE, VIDEO))
        save = AsyncMock(return_value={'canvas': canvas()})
        get = AsyncMock()
        read = self.route('GET', SAVE, get)
        route = self.route('PUT', SAVE, save)
        self.service.initialize()
        wrapped = route.endpoint
        self.service.initialize()
        self.assertIs(route.dependant.call, wrapped)
        self.assertIs(read.endpoint, get)
        self.assertIs(read.dependant.call, get)
        payload = {'nodes': []}
        self.assertIs(await route.dependant.call('c', payload), save.return_value)
        save.assert_awaited_once_with('c', payload)
        self.assertEqual(self.records(), [{'url': IMAGE, 'source': 'canvas-save', 'orphaned_at': self.now}])
        self.assertTrue(self.media[IMAGE].is_file())
        self.upstream.load_canvas.return_value = canvas()
        save.return_value = {'canvas': canvas(IMAGE)}
        await route.endpoint('c', {'nodes': canvas(IMAGE)['nodes']})
        self.assertEqual(self.records(), [])

    async def test_rejected_save_never_marks_anything_orphaned(self):
        self.upstream.load_canvas = Mock(return_value=canvas(IMAGE))
        save = AsyncMock(side_effect=ValueError('save conflict'))
        route = self.route('PUT', SAVE, save)
        self.service.initialize()
        with self.assertRaisesRegex(ValueError, 'save conflict'):
            await route.endpoint('c', {})
        save.assert_awaited_once_with('c', {})
        self.assertEqual(self.service._STATE['items'], {})
        self.assertFalse(self.state.exists())

    async def test_purge_and_expired_trash_track_distinct_removals(self):
        self.upstream.load_canvas_any = Mock(return_value=canvas(IMAGE))
        self.save_fixture('trashed.json', dict(canvas(VIDEO), deleted_at=self.now))
        # The patch checks an attribute on this callable to detect an existing wrapper.
        self.upstream.cleanup_expired_canvas_trash = (self.canvases / 'trashed.json').unlink
        purge = AsyncMock(return_value={'ok': True})
        route = self.route('DELETE', SAVE + '/purge', purge)
        self.service.initialize()
        self.assertIs(await route.dependant.call('c'), purge.return_value)
        purge.assert_awaited_once_with('c')
        self.upstream.cleanup_expired_canvas_trash()
        self.assertEqual({row['url']: row['source'] for row in self.records()},
                         {IMAGE: 'canvas-purge', VIDEO: 'canvas-trash-expiry'})
        self.upstream.output_file_from_url.assert_not_called()

    def test_persisted_first_removal_expires_at_30_days_not_one_ms_earlier(self):
        self.service._record_urls({IMAGE, VIDEO}, self.now, 'canvas-save')
        self.now += MONTH - 1
        self.reload_service()
        self.assertEqual(self.service.cleanup_expired()['tracked'], 2)
        self.upstream.output_file_from_url.assert_not_called()
        self.assertEqual(self.service._record_urls({IMAGE}, self.now, 'canvas-purge'), 0)
        self.save_fixture('restored.json', canvas(VIDEO))
        self.now += 1
        self.assertEqual(self.service.cleanup_expired(), {'removed': 1, 'tracked': 0, 'skipped_referenced': 1})
        self.upstream.output_file_from_url.assert_called_once_with(IMAGE)
        self.assertFalse(self.media[IMAGE].exists())
        self.assertEqual(self.media[VIDEO].read_bytes(), b'fixture')
        self.assertEqual(self.records(), [])
        self.assertEqual(self.service.cleanup_expired()['removed'], 0)

    def test_locked_file_is_retried_and_missing_file_is_forgotten(self):
        self.service._record_urls({IMAGE, VIDEO}, self.now - MONTH, 'canvas-save')
        self.media[VIDEO].unlink()
        with patch.object(self.service.os, 'remove', side_effect=PermissionError('busy')) as remove:
            self.assertEqual(self.service.cleanup_expired()['tracked'], 1)
            remove.assert_called_once_with(self.media[IMAGE])
        self.assertEqual([r['url'] for r in self.records()], [IMAGE])
        self.assertEqual(self.service.cleanup_expired()['removed'], 1)
        self.assertFalse(self.media[IMAGE].exists())
