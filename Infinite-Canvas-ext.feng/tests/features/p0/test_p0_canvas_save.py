"""Contract of the save guard used alongside Feng's PUT lifecycle wrapper."""

import sys
import tempfile
import unittest
from pathlib import Path
from types import ModuleType
from unittest.mock import Mock, patch

from support.harness import WORKSPACE_ROOT, load_module


GUARD = WORKSPACE_ROOT / 'Infinite-Canvas-ext' / 'services' / 'canvas_task_guard.py'
A, B = '/output/a.png', '/output/b.png'


def snapshot(*images):
    return {'id': 'c', 'nodes': [
        {'id': 'out', 'type': 'output', 'images': list(images)},
        {'id': 'gen', 'type': 'generator', 'generatedOutputs': list(images)},
    ], 'settings': {}, 'logs': [], 'connections': []}


class CanvasSaveTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.app = ModuleType('main')
        self.app.load_canvas = Mock()
        self.app.save_canvas = Mock()
        with patch.dict(sys.modules, main=self.app), patch.object(sys, 'dont_write_bytecode', True):
            self.guard = load_module(GUARD)
        self.guard.EXT_DATA_DIR = temp.name
        self.guard.TASK_STORE_PATH = str(Path(temp.name) / 'tasks.json')
        self.guard.now_ms = lambda: 1_800_000_000_000

    def test_successful_stale_save_recovers_outputs_and_active_tasks_without_reviving_nodes(self):
        before = snapshot(A, B)
        before['nodes'].append({'id': 'deleted', 'type': 'output', 'images': [A]})
        before['nodes'][0]['_pending'] = [{'canvasTaskId': 'live'}, {'canvasTaskId': 'done'}]
        before['settings'] = {'canvas_ext_batch_runner': {'id': 'active'}, 'theme': 'old'}
        current = self.app.load_canvas.return_value = snapshot(B)
        current['settings'] = {'theme': 'new'}
        self.guard._task_status = {'live': 'running', 'done': 'succeeded'}.get
        result = self.guard.restore_runtime_fields_after_save('c', before, {'settings': {'theme': 'new'}})
        self.app.save_canvas.assert_called_once_with(current)
        self.assertEqual([n['id'] for n in result['nodes']], ['out', 'gen'])
        self.assertEqual(result['nodes'][0]['images'], [B, A])
        self.assertEqual(result['nodes'][1]['generatedOutputs'], [B, A])
        self.assertEqual(result['nodes'][0]['_pending'], [{'canvasTaskId': 'live'}])
        self.assertEqual(result['settings'], {'theme': 'new', 'canvas_ext_batch_runner': {'id': 'active'}})

    def test_conflict_merges_unique_outputs_links_and_logs_without_overwriting_newer_settings(self):
        current = self.app.load_canvas.return_value = snapshot(A)
        current['settings']['custom'] = {'updated_at': 20, 'value': 'new'}
        current['logs'] = [{'timestamp': 10}]
        incoming = snapshot(A, B, B)
        incoming['settings']['custom'] = {'updated_at': 10, 'value': 'old'}
        incoming['logs'] = [{'timestamp': 10}, {'timestamp': 20}]
        link = {'from': 'gen', 'to': 'out'}
        incoming['connections'] = [link, link, {'from': 'missing', 'to': 'out'}]
        result = self.guard.merge_canvas_save_conflict('c', incoming)
        self.assertEqual(result['nodes'][0]['images'], [A, B])
        self.assertEqual(result['nodes'][1]['generatedOutputs'], [A, B])
        self.assertEqual(result['settings']['custom']['value'], 'new')
        self.assertEqual(result['connections'], [link])
        self.assertEqual(result['logs'], [{'timestamp': 10}, {'timestamp': 20}])
        self.guard.merge_canvas_save_conflict('c', incoming)
        self.app.save_canvas.assert_called_once_with(current)

    def test_explicit_deletion_wins_over_both_stale_save_and_conflict_merge(self):
        for mode in ('restore', 'merge'):
            with self.subTest(mode=mode):
                current = self.app.load_canvas.return_value = snapshot(A)
                current['nodes'][0]['imageComparisons'] = {A: B}
                current['settings']['canvas_ext_output_delete_tombstones'] = [
                    {'url': A, 'deleted_at': self.guard.now_ms()}
                ]
                if mode == 'restore':
                    result = self.guard.restore_runtime_fields_after_save('c', snapshot(A, B), {})
                else:
                    result = self.guard.merge_canvas_save_conflict('c', snapshot(A, B))
                self.assertEqual(result['nodes'][0]['images'], [B])
                self.assertEqual(result['nodes'][0]['imageComparisons'], {})
                self.assertEqual(result['nodes'][1]['generatedOutputs'], [B])

    def test_storage_errors_do_not_report_a_successful_recovery(self):
        self.app.load_canvas.side_effect = FileNotFoundError('deleted')
        self.assertIsNone(self.guard.merge_canvas_save_conflict('c', snapshot(A)))
        self.app.save_canvas.assert_not_called()
        self.app.load_canvas.side_effect = None
        self.app.load_canvas.return_value = snapshot()
        self.app.save_canvas.side_effect = OSError('disk full')
        self.assertIsNone(self.guard.restore_runtime_fields_after_save('c', snapshot(A), {}))
        self.app.save_canvas.assert_called_once()
