"""Exercise discovery on scratch plugins only: never run the live plugin tree."""

import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from support.harness import load_module


class FeatureLoaderTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.events = []
        modules = patch.dict(sys.modules, main=None, fastapi=SimpleNamespace(FastAPI=object),
                             p0_events=SimpleNamespace(record=self.events.append))
        modules.start()
        self.addCleanup(modules.stop)  # Includes the loader's feng_features_* modules.
        loader = load_module('feature_loader.py')
        loader.FEATURES_DIR = str(self.root)
        self.app = Mock(spec=['include_router'])
        self.app.include_router.side_effect = self.events.append
        self.manager = loader.FeatureManager(self.app, SimpleNamespace(label='upstream'))

    def plugin(self, name, manifest=None, **files):
        folder = self.root / name
        folder.mkdir()
        if manifest is not None:
            files['manifest.json'] = json.dumps(manifest)
        for filename, text in files.items():
            (folder / filename).write_text(text, encoding='utf-8')

    def discover(self):
        with redirect_stdout(io.StringIO()) as output:
            self.manager.discover_and_load()
        return output.getvalue()

    def test_discovery_order_and_disabled_plugins_never_import(self):
        self.plugin('z', **{'router.py': "router = 'last'"})
        self.plugin('a', **{
            'patch.py': "from p0_events import record\ndef apply(app): record('patch:' + app.label)",
            'service.py': "from p0_events import record\ndef initialize(): record('service')",
            'router.py': "router = 'router'",
        })
        forbidden = {'patch.py': "from p0_events import record\nrecord('disabled imported')"}
        self.plugin('_private', {'enabled': True}, **forbidden)
        self.plugin('disabled', {'enabled': False}, **forbidden)
        (self.root / 'unrelated.txt').touch()
        self.discover()
        self.assertEqual([f.name for f in self.manager.features], ['a', 'z'])
        self.assertEqual(self.events, ['patch:upstream', 'service', 'router', 'last'])

    def test_hook_import_and_router_failures_leave_later_plugins_usable(self):
        self.plugin('a', **{
            'patch.py': "def apply(app): raise ValueError('bad-patch')",
            'service.py': "def initialize(): raise RuntimeError('bad-service')",
            'router.py': "router = 'rejected'",
        })
        self.plugin('b', **{'patch.py': "raise ImportError('bad-import')", 'router.py': "router = 'ok'"})
        self.plugin('c', **{'router.py': "router = 'last'", 'script.js': ''})
        self.app.include_router.side_effect = [RuntimeError('bad-router'), None, None]
        log = self.discover()
        for marker in ('bad-patch', 'bad-service', 'bad-router', 'bad-import'):
            self.assertIn(marker, log)
        self.assertEqual([c.args[0] for c in self.app.include_router.call_args_list],
                         ['rejected', 'ok', 'last'])
        self.assertIn('/feng/features/c/script.js', self.manager.get_injections('canvas.html'))

    def test_invalid_manifest_falls_back_to_default_pages(self):
        self.plugin('broken', **{'manifest.json': '{', 'script.js': ''})
        self.assertIn('manifest', self.discover())
        for page in ('canvas.html', 'canvas-list.html', 'index.html'):
            self.assertIn('/broken/script.js', self.manager.get_injections(page))
        self.assertEqual(self.manager.get_injections('smart-canvas.html'), '')

    def test_targeted_and_wildcard_injection_is_ordered_and_versioned(self):
        self.plugin('a', {'targets': ['smart-canvas.html']}, **{'style.css': '', 'script.js': ''})
        self.plugin('b', {'targets': ['*']}, **{'script.js': ''})
        self.plugin('c', {'enabled': False}, **{'script.js': ''})
        self.discover()
        tags = self.manager.get_injections('smart-canvas.html').splitlines()
        self.assertEqual(len(tags), 3)
        for tag, resource in zip(tags, ('a/style.css', 'a/script.js', 'b/script.js')):
            self.assertIn(f'/feng/features/{resource}?v={int((self.root / resource).stat().st_mtime)}', tag)
        self.assertIn('rel="stylesheet"', tags[0])
        self.assertIn('<script defer', tags[1])
        self.assertEqual(self.manager.get_injections('other.html').splitlines(), [tags[2]])
