"""Video clip state and canvas metadata only: no worker, media or upstream app."""
import json
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from types import ModuleType
from unittest.mock import Mock, patch


services = ModuleType('feng_services')
services.__path__ = [str(Path(__file__).resolve().parents[3] / 'feng_services')]
with patch.dict(sys.modules, main=ModuleType('main'), feng_services=services):
    from feng_services import video_clip_service as clip


NOW = 1_900_000_000_000


class VideoClipTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        root = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.store = root / 'tasks.json'
        self.app = Mock(spec=['load_canvas', 'save_canvas'])
        self.threads = Mock(spec=['Thread', 'current_thread'])
        self.threads.current_thread.return_value = self.threads.Thread.return_value
        self.dispatch = Mock()
        self.clock = Mock(return_value=NOW)
        stack.enter_context(patch.multiple(
            clip, EXT_ROOT=str(root), APP_DIR=str(root / 'app'), OUTPUT_DIR=str(root / 'out'),
            TASK_STORE_PATH=str(self.store), _LOADED=False, _TASKS={}, _BACKGROUND_THREADS=set(),
            now_ms=self.clock, upstream=self.app, threading=self.threads,
            _dispatch_clip_task=self.dispatch,
            _resolve_source_path=Mock(side_effect=AssertionError('unexpected media access')),
            subprocess=Mock(spec=[]),
        ))

    def seed(self, items):
        self.store.write_text(json.dumps({'version': 1, 'tasks': items}), encoding='utf-8')

    def persisted(self):
        return json.loads(self.store.read_text(encoding='utf-8'))['tasks']

    def test_split_points_sorted_unique_and_nonnegative(self):
        self.assertEqual(clip._normalize_split_points((4, -1, '0', 4.0, None, 'bad', '2.5')),
                         [0.0, 2.5, 4.0])
        for points in (None, '0,3', [2], [2, '2', -5]):
            with self.subTest(points=points), self.assertRaisesRegex(ValueError, '切分点'):
                clip._normalize_split_points(points)

    def test_keep_indices_preserve_order_or_default_to_all(self):
        self.assertEqual(clip._normalize_keep_indices([2, -1, '0', 2, 3, None, 'x'], 3), [2, 0])
        for raw in (None, [], [-1, 7]):
            with self.subTest(raw=raw):
                self.assertEqual(clip._normalize_keep_indices(raw, 3), [0, 1, 2])

    def test_invalid_submission_creates_no_task_or_thread(self):
        for payload in [{'source_url': '  ', 'split_points': [0, 1]},
                        {'source_url': '/output/sample.mp4', 'split_points': [1, 1]}]:
            with self.assertRaises(ValueError):
                clip.create_clip_task(payload, {})
        self.assertFalse(self.store.exists())
        self.assertEqual(clip.list_tasks(), [])
        self.threads.Thread.assert_not_called()
        self.dispatch.assert_not_called()

    def test_queue_persisted_before_worker_starts_and_dispatched_once(self):
        worker = self.threads.Thread.return_value
        snapshots = []
        worker.start.side_effect = lambda: snapshots.append(self.persisted())
        task = clip.create_clip_task(
            {'source_url': ' /output/sample.mp4 ', 'split_points': [7, 3, 0, 3],
             'keep_indices': [1, 1, 9], 'precise': True},
            {'canvas_id': ' c ', 'node_id': ' n '},
        )
        task_id = task['task_id']
        self.assertEqual(snapshots, [[task]])
        self.assertEqual(task['status'], 'queued')
        self.assertEqual(task['source_url'], '/output/sample.mp4')
        self.assertEqual(task['split_points'], [0, 3, 7])
        self.assertEqual(task['keep_indices'], [1])
        self.assertTrue(task['precise'])
        self.assertEqual(task['context'], {'canvas_id': 'c', 'node_id': 'n'})
        self.threads.Thread.assert_called_once_with(target=clip._run_clip_task, args=(task_id,), daemon=True)
        self.assertIn(worker, clip._BACKGROUND_THREADS)
        self.dispatch.assert_not_called()
        # Invoke only the wrapper synchronously, with dispatch still stubbed.
        clip._run_clip_task(task_id)
        self.dispatch.assert_called_once_with(task_id)
        self.assertNotIn(worker, clip._BACKGROUND_THREADS)

    def test_worker_reference_released_even_when_dispatch_raises(self):
        clip._BACKGROUND_THREADS.add(self.threads.current_thread.return_value)
        self.dispatch.side_effect = RuntimeError('offline stub')
        with self.assertRaisesRegex(RuntimeError, 'offline stub'):
            clip._run_clip_task('test')
        self.assertFalse(clip._BACKGROUND_THREADS)

    def test_state_updates_persist_and_return_independent_snapshots(self):
        self.seed([{'task_id': 'job', 'status': 'queued', 'created_at': NOW}])
        running = clip._update_task('job', status='running')
        self.assertEqual(self.persisted()[0]['status'], 'running')
        self.clock.return_value += 100
        done = clip._update_task('job', status='succeeded', segments=[{'seq': 1}])
        self.assertEqual(running['status'], 'running')
        self.assertEqual(done['updated_at'], NOW + 100)
        self.assertEqual(done['status'], 'succeeded')
        done['segments'].clear()
        clip.get_task('job')['segments'][0]['seq'] = 2
        clip.list_tasks()[0]['segments'].append({'seq': 3})
        self.assertEqual(clip.get_task('job')['segments'], [{'seq': 1}])
        self.assertIsNone(clip._update_task('absent', status='failed'))
        self.assertIsNone(clip.get_task('absent'))
        self.assertEqual(self.persisted(), [clip.get_task('job')])

    def test_restart_marks_active_jobs_failed_and_prunes_only_expired_terminal_jobs(self):
        cutoff = NOW - clip.FINISHED_KEEP_MS
        self.seed([None, {}, {'task_id': ' ', 'status': 'running'},
                   {'task_id': 'q', 'status': 'queued', 'updated_at': cutoff - 1},
                   {'task_id': 'r', 'status': 'running', 'updated_at': NOW},
                   {'task_id': 'old', 'status': 'failed', 'updated_at': cutoff - 1},
                   {'task_id': 'ok', 'status': 'succeeded', 'updated_at': cutoff}])
        clip.initialize()
        for task_id in ('q', 'r'):
            job = clip.get_task(task_id)
            self.assertEqual(job['status'], 'failed')
            self.assertEqual(job['updated_at'], NOW)
            self.assertIn('重启', job['error'])
        self.assertIsNone(clip.get_task('old'))
        self.assertEqual(clip.get_task('ok')['status'], 'succeeded')
        self.assertEqual(len(clip.list_tasks()), 3)
        self.assertEqual(self.persisted(), clip.list_tasks())
        self.threads.Thread.assert_not_called()

    def test_retention_and_query_limit_prefer_latest_update(self):
        self.seed([{'task_id': str(i), 'status': 'succeeded', 'updated_at': NOW - i}
                   for i in (3, 1, 2)])
        with patch.object(clip, 'MAX_TASKS', 2):
            self.assertEqual([t['task_id'] for t in clip.list_tasks()], ['1', '2'])
            self.assertEqual(clip.list_tasks(limit=1), [clip.get_task('1')])
            self.assertEqual(clip.list_tasks(limit=-3), [clip.get_task('1')])
            self.assertIsNone(clip.get_task('3'))
            self.assertEqual(self.persisted(), clip.list_tasks())

    def test_canvas_metadata_preserves_existing_outputs_and_skips_duplicates(self):
        source = {'id': 'src', 'generatedOutputs': ['old.mp4'], 'running': True, 'runError': 'old'}
        output = {'id': 'out', 'type': 'output', 'images': [{'path': 'old.mp4'}]}
        canvas = {'nodes': [source, output], 'connections': [{'from': 'src', 'to': 'out'}]}
        self.app.load_canvas.return_value = canvas
        segments = [{'url': value} for value in ('old.mp4', ' new.mp4 ', 'new.mp4', '')]
        self.assertTrue(clip._recover_to_canvas('c', 'src', segments, 'job'))
        self.assertFalse(clip._recover_to_canvas('c', 'src', segments, 'job'))
        self.app.save_canvas.assert_called_once_with(canvas)
        self.assertEqual(output['images'], [{'path': 'old.mp4'}, {
            'url': 'new.mp4', 'kind': 'video', 'viewed': False, 'recovered': True, 'canvasTaskId': 'job',
        }])
        self.assertEqual(source['generatedOutputs'], ['old.mp4', {'url': 'new.mp4', 'kind': 'video'}])
        self.assertEqual((source['running'], source['runStatus'], source['runError']), (False, 'done', ''))
        self.assertEqual([row['outputs'] for row in canvas['logs']], [['new.mp4']])

    def test_output_node_created_only_for_existing_source_and_reused(self):
        canvas = {'nodes': [{'id': 'src', 'x': 10, 'y': 20}]}
        self.assertIsNone(clip._ensure_output_node(canvas, 'missing'))
        output = clip._ensure_output_node(canvas, 'src')
        self.assertIs(clip._ensure_output_node(canvas, 'src'), output)
        self.assertEqual(len(canvas['nodes']), 2)
        self.assertEqual(output['type'], 'output')
        self.assertEqual((output['x'], output['y']), (470, 20))
        self.assertEqual(canvas['connections'], [{'from': 'src', 'to': output['id']}])


if __name__ == '__main__':
    unittest.main()
