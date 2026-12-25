"""Read upstream signatures as AST; exercise Feng hooks on in-memory peers."""

import ast
import io
import sys
import unittest
from contextlib import redirect_stdout
from copy import deepcopy
from types import ModuleType
from unittest.mock import Mock, patch

from support.harness import OFFICIAL_ROOT, WORKSPACE_ROOT, load_module


COLLEAGUE = WORKSPACE_ROOT / 'Infinite-Canvas-ext'


def definitions(path):
    tree = ast.parse(path.read_text(encoding='utf-8-sig'), filename=str(path))
    return {node.name: node for node in tree.body
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))}


class OfficialContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.defs = definitions(OFFICIAL_ROOT / 'main.py')

    def test_lifecycle_routes_still_accept_feng_wrapper_arguments(self):
        for name, method, path, arguments in (
            ('update_canvas', 'put', '/api/canvases/{canvas_id}', ['canvas_id', 'payload']),
            ('purge_canvas', 'delete', '/api/canvases/{canvas_id}/purge', ['canvas_id']),
        ):
            with self.subTest(endpoint=name):
                fn = self.defs[name]
                self.assertIsInstance(fn, ast.AsyncFunctionDef)
                self.assertEqual([arg.arg for arg in fn.args.args], arguments)
                routes = [(dec.func.attr, dec.args[0].value) for dec in fn.decorator_list
                          if isinstance(dec, ast.Call) and isinstance(dec.func, ast.Attribute)
                          and dec.args and isinstance(dec.args[0], ast.Constant)]
                self.assertIn((method, path), routes)
        for name in ('load_canvas', 'load_canvas_any', 'output_file_from_url', 'cleanup_expired_canvas_trash'):
            self.assertIsInstance(self.defs[name], ast.FunctionDef)

    def test_canvas_and_image_payloads_keep_extension_fields(self):
        for name, required in (
            ('CanvasSaveRequest', {'nodes', 'connections', 'settings', 'logs', 'base_updated_at'}),
            ('OnlineImageRequest', {'provider_id', 'model', 'operation', 'reference_images', 'size', 'n'}),
        ):
            fields = {node.target.id for node in self.defs[name].body if isinstance(node, ast.AnnAssign)}
            self.assertFalse(required - fields, f'{name} missing {required - fields}')
        builder = self.defs['build_online_image_result']
        self.assertIsInstance(builder, ast.AsyncFunctionDef)
        self.assertEqual(builder.args.args[0].arg, 'payload')


class ColleagueGuardTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        path = COLLEAGUE / 'routers' / 'canvas_ext.py'
        tree = ast.parse(path.read_text(encoding='utf-8-sig'), filename=str(path))
        cls.drop_keys = next(ast.literal_eval(node.value) for node in tree.body
                             if isinstance(node, ast.Assign) and any(
                                 isinstance(t, ast.Name) and t.id == 'CANVAS_DUPLICATE_DROP_NODE_KEYS'
                                 for t in node.targets))
        cls.router_defs = definitions(path)
        cls.bootstrap = definitions(COLLEAGUE / 'ext_bootstrap.py')

    def setUp(self):
        self.assets = ModuleType('ext_bootstrap')
        self.assets._script_tag = Mock(side_effect=lambda name: f'<script src="{name}"></script>')
        self.assets._inject_assets = Mock()
        self.canvas = ModuleType('routers.canvas_ext')
        self.canvas.CANVAS_DUPLICATE_DROP_NODE_KEYS = self.drop_keys
        routers = ModuleType('routers')
        routers.canvas_ext = self.canvas
        with patch.dict(sys.modules, {'main': None, 'routers': routers, 'routers.canvas_ext': self.canvas,
                                      'ext_bootstrap': self.assets}), redirect_stdout(io.StringIO()):
            self.guard = load_module('features/colleague-guard/patch.py')
            self.original = self.assets._inject_assets
            self.guard.apply()

    def test_colleague_still_exposes_injection_and_duplicate_hooks(self):
        inject = self.bootstrap['_inject_assets']
        self.assertTrue({'headless', 'page_name'} <= {arg.arg for arg in inject.args.kwonlyargs})
        self.assertIn('_script_tag', {n.id for n in ast.walk(inject) if isinstance(n, ast.Name)})
        duplicate = self.router_defs['duplicate_canvas_payload']
        called = {n.id for n in ast.walk(duplicate) if isinstance(n, ast.Name)}
        for name in ('cleanup_classic_duplicate_node', 'cleanup_smart_duplicate_node'):
            self.assertIn(name, self.router_defs)
            self.assertIn(name, called)

    def test_only_conflicting_scripts_filtered_and_hook_restored_after_error(self):
        names = ['canvas-ext-' + suffix + '.js' for suffix in
                 ('node-lock', 'batch-runner', 'downloads', 'retry-protection', 'core')]
        tag = self.assets._script_tag
        self.original.side_effect = lambda html, **kw: html + ''.join(self.assets._script_tag(n) for n in names)
        result = self.assets._inject_assets('page', headless=True, page_name='canvas.html')
        self.original.assert_called_once_with('page', headless=True, page_name='canvas.html')
        tag.assert_called_once_with('canvas-ext-core.js')
        self.assertEqual(result.count('<script'), 1)
        self.assertIn('src="canvas-ext-core.js"', result)
        self.assertIs(self.assets._script_tag, tag)
        self.original.side_effect = RuntimeError('render failed')
        with self.assertRaisesRegex(RuntimeError, 'render failed'):
            self.assets._inject_assets('page')
        self.assertIs(self.assets._script_tag, tag)

    def test_classic_and_smart_duplicates_keep_generated_media_not_transient_state(self):
        for kind, extra in (('classic', {'imageComparisons': {}}),
                            ('smart', {'runPrompt': 'old', 'runSettings': {}, 'sourceNodeId': 'old'})):
            with self.subTest(kind=kind):
                expected = {'type': 'output' if kind == 'classic' else 'smart-image',
                            'images': [{'url': '/output/a.png', 'generatedResult': True}],
                            'generatedOutputs': ['/output/b.png'], 'outputLayout': 'grid'}
                node = dict(deepcopy(expected), running=True, taskId='old', _pending=['old'], **extra)
                getattr(self.canvas, f'cleanup_{kind}_duplicate_node')(node)
                self.assertEqual(node, expected)
