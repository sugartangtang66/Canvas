"""Exercise the service used by the feature's router, against disposable stores."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from feng_services import workflow_favorites_service as favorites


class WorkflowFavoritesTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.store = Path(temp.name) / 'favorites.json'
        isolated = patch.multiple(favorites, STORE_PATH=str(self.store), _LOADED=False, _ITEMS={})
        isolated.start()
        self.addCleanup(isolated.stop)

    def test_save_drops_runtime_fields_but_preserves_outputs_and_connections(self):
        content = {'id': 'n', 'text': '创意', 'images': [{'url': '/image.png'}],
                   'generatedOutputs': [{'url': '/movie.mp4'}], 'inputs': ['source']}
        node = dict(content, running=True, runError='old', pendingTasks=['job'],
                    task_id='job', _cascadeFailed=True, imageComparisons=['old'])
        edges = [{'from': 'source', 'to': 'n', 'port': 2}]
        item = favorites.save_workflow('  视频  ', [node, None], edges)
        self.assertEqual(item['name'], '视频')
        self.assertEqual(item['nodes'], [content])
        self.assertEqual(item['connections'], edges)
        self.assertTrue(node['running'])
        self.assertEqual(json.loads(self.store.read_text(encoding='utf8')),
                         {'version': 1, 'items': [item]})

    def test_inputs_and_returned_snapshots_are_independent(self):
        node = {'id': 'a', 'images': [{'url': '/input.png'}]}
        edge = {'from': 'a', 'to': 'b'}
        saved = favorites.save_workflow(' ', [node], [edge])
        node['images'].clear()
        edge['to'] = 'wrong'
        saved['nodes'].clear()
        favorites.get_workflow(saved['id'])['connections'].clear()
        original = favorites.get_workflow(' ' + saved['id'] + ' ')
        self.assertEqual(original['name'], '未命名工作流')
        self.assertEqual(original['nodes'][0]['images'], [{'url': '/input.png'}])
        self.assertEqual(original['connections'], [{'from': 'a', 'to': 'b'}])

    def test_list_newest_first_summaries_and_restart(self):
        with patch.object(favorites, 'now_ms', side_effect=[1, 3]):
            older = favorites.save_workflow('old', [], [])
            newer = favorites.save_workflow('new', [{'id': 'a'}, {'id': 'b'}],
                                            [{'from': 'a', 'to': 'b'}])
        favorites._LOADED = False
        favorites._ITEMS = {}
        self.assertEqual(favorites.list_workflows(), [
            {'id': newer['id'], 'name': 'new', 'created_at': 3, 'nodes_count': 2, 'connections_count': 1},
            {'id': older['id'], 'name': 'old', 'created_at': 1, 'nodes_count': 0, 'connections_count': 0},
        ])
        self.assertEqual(favorites.get_workflow(newer['id']), newer)

    def test_same_millisecond_ids_are_unique_and_delete_is_persistent(self):
        with patch.object(favorites, 'now_ms', return_value=123):
            first, second = [favorites.save_workflow(name, [], []) for name in ('A', 'B')]
        self.assertNotEqual(first['id'], second['id'])
        self.assertTrue(favorites.delete_workflow(' ' + first['id'] + ' '))
        self.assertFalse(favorites.delete_workflow(first['id']))
        favorites._LOADED = False
        self.assertIsNone(favorites.get_workflow(first['id']))
        self.assertEqual(favorites.get_workflow(second['id']), second)

    def test_initialize_ignores_broken_entries_and_is_idempotent(self):
        good = {'id': 'ok', 'name': 'one', 'nodes': [], 'connections': []}
        self.store.write_text(json.dumps({'items': [None, {}, {'id': ' '}, good]}), encoding='utf8')
        favorites.initialize()
        self.store.write_text('{bad json', encoding='utf8')
        favorites.initialize()
        self.assertEqual(favorites.get_workflow('ok'), good)
        self.assertEqual(len(favorites.list_workflows()), 1)
        favorites._LOADED = False
        self.assertEqual(favorites.list_workflows(), [])
