"""Offline Photoshop validation: no real canvas, installer scan, download or launch."""
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from types import ModuleType
from unittest.mock import Mock, patch


# The upstream main module starts the application; do not import it even once.
services = ModuleType('feng_services')
services.__path__ = [str(Path(__file__).resolve().parents[3] / 'feng_services')]
with patch.dict(sys.modules, main=ModuleType('main'), feng_services=services):
    from feng_services import ps_open_service as ps, ps_sync_service as sync


PNG_HEADER = b'\x89PNG\r\n\x1a\n'


class PhotoshopValidation(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.open_dir = self.root / 'ps-open'
        self.open_dir.mkdir()
        self.app = Mock(spec=['output_file_from_url', 'filename_from_media_url', 'load_canvas', 'save_canvas'])
        self.app.filename_from_media_url.return_value = 'image.png'
        self.app.output_file_from_url.return_value = None
        self.spawn = Mock(return_value=123)
        self.download = Mock(side_effect=AssertionError('unexpected download'))
        paths = dict(SERVICE_DIR=str(self.root / 'services'), EXT_DIR=str(self.root))
        stack.enter_context(patch.multiple(
            ps.ps_bridge_service, STORE_PATH=str(self.root / 'bridge.json'), **paths,
        ))
        stack.enter_context(patch.multiple(
            ps, upstream=self.app, APP_DIR=str(self.root / 'app'), OPEN_DIR=str(self.open_dir),
            CONFIG_PATH=str(self.root / 'config.json'), RECORDS_PATH=str(self.root / 'open.json'),
            _recent=[], _spawn=self.spawn, _download_into_open_dir=self.download,
            _auto_candidates=Mock(return_value=[]), _configured_exe=Mock(return_value=('', '')), **paths,
        ))
        stack.enter_context(patch.multiple(
            sync, upstream=self.app, RECORDS_PATH=str(self.root / 'sync.json'), **paths,
        ))

    def tearDown(self):
        self.download.assert_not_called()
        self.app.save_canvas.assert_not_called()

    def test_executable_validation_uses_only_temp_files(self):
        stub = self.root / 'Photoshop.exe'
        stub.touch()
        self.assertEqual(ps._safe_exe_path(f'"{stub}"'), (str(stub), ''))
        in_downloads = self.open_dir / 'Photoshop.exe'
        in_downloads.touch()
        for value in ('', 'bad\0path', self.root / 'missing.exe', self.open_dir, in_downloads):
            with self.subTest(value=value):
                path, error = ps._safe_exe_path(value)
                self.assertEqual(path, '')
                self.assertTrue(error)

    def test_open_rejects_before_launch(self):
        stub = self.root / 'app.exe'
        stub.touch()
        cases = [
            ('/assets/input/p.png', '', 'photoshop_not_found'),
            ('/assets/input/p.png', str(self.root / 'missing.exe'), 'invalid_exe'),
            ('', str(stub), 'resolve_failed'),
            ('/api/media-preview?w=512', str(stub), 'resolve_failed'),
        ]
        for url, exe, code in cases:
            with self.subTest(url=url, code=code):
                result = ps.open_in_photoshop(url, exe_override=exe)
                self.assertFalse(result['ok'])
                self.assertFalse(result['opened'])
                self.assertEqual(result['code'], code)
        self.spawn.assert_not_called()
        self.assertEqual(ps.records(), [])

    def test_preview_wrappers_resolve_to_original_local_copy(self):
        src = self.root / 'original.png'
        src.write_bytes(PNG_HEADER)
        self.app.output_file_from_url.return_value = str(src)
        for endpoint in ('media-preview', 'image-jpeg', 'download-output'):
            with self.subTest(endpoint=endpoint):
                url = f'/api/{endpoint}?w=128&url=%2Fassets%2Foutput%2Foriginal.png'
                target = ps.resolve_target(url, name='nested/test?name.png')
                self.app.output_file_from_url.assert_called_with('/assets/output/original.png')
                self.assertEqual(target['kind'], 'local-copy')
                dest = Path(target['local_path'])
                self.assertEqual(dest.parent, self.open_dir)
                self.assertTrue(dest.name.startswith('test_name-'))
                self.assertEqual(dest.read_bytes(), src.read_bytes())

    def test_empty_and_oversized_originals_do_not_create_copies(self):
        src = self.root / 'original.png'
        self.app.output_file_from_url.return_value = str(src)
        with patch.object(ps, 'MAX_BYTES', 4):
            for content, error in [(b'', '为空'), (PNG_HEADER, '大小上限')]:
                src.write_bytes(content)
                with self.assertRaisesRegex(ValueError, error):
                    ps.resolve_target('/assets/output/original.png')
        self.assertEqual(list(self.open_dir.iterdir()), [])

    def test_open_record_scopes_local_source_to_canvas_and_node(self):
        path = self.root / 'saved.png'
        path.write_bytes(PNG_HEADER)
        ps._persist_record({'canvas_id': 'c', 'node_id': 'n', 'local_path': str(path)})
        source, err = sync._resolve_local_source(str(path), 'c', 'n')
        self.assertFalse(err)
        self.assertEqual(source['kind'], 'local-path')
        self.assertEqual(source['ext'], '.png')
        for canvas, node in [('other', 'n'), ('c', 'other')]:
            rejected, err = sync._resolve_local_source(str(path), canvas, node)
            self.assertFalse(rejected)
            self.assertIn('只允许', err)

    def test_local_source_requires_absolute_path_allowed_extension_and_header(self):
        for name, data, reason in [('empty.png', b'', '为空'), ('fake.png', b'text', '文件头'),
                                   ('note.txt', PNG_HEADER, '格式')]:
            with self.subTest(name=name):
                path = self.open_dir / name
                path.write_bytes(data)
                source, err = sync._resolve_local_source(str(path), 'c', 'n')
                self.assertFalse(source)
                self.assertIn(reason, err)
        self.assertIn('绝对路径', sync._resolve_local_source('image.png', 'c', 'n')[1])

    def test_upload_format_and_identity_follow_bytes_not_filename(self):
        data = b'RIFF1234WEBP'
        original, err = sync._resolve_upload({'filename': 'dir/a.png', 'data': data})
        self.assertFalse(err)
        self.assertEqual(original['ext'], '.webp')
        self.assertEqual(original['name'], 'a.png')
        same, _ = sync._resolve_upload({'filename': 'b.webp', 'data': bytearray(data)})
        changed, _ = sync._resolve_upload({'filename': 'a.png', 'data': PNG_HEADER})
        self.assertEqual(original['fingerprint'], same['fingerprint'])
        self.assertNotEqual(original['fingerprint'], changed['fingerprint'])

    def test_upload_rejects_wrong_type_empty_unrecognized_and_oversized(self):
        with patch.object(ps, 'MAX_BYTES', len(PNG_HEADER)):
            for data in ('text', b'', b'wrong', PNG_HEADER + b'x'):
                with self.subTest(data=data):
                    source, err = sync._resolve_upload({'data': data, 'filename': 'image.png'})
                    self.assertFalse(source)
                    self.assertTrue(err)
            self.assertFalse(sync._resolve_upload({'data': PNG_HEADER})[1])

    def test_invalid_canvas_and_node_short_circuit_before_lookup(self):
        valid = 'A_' + 'b' * 61 + '-'
        self.assertEqual(sync.validate_canvas_id(' ' + valid + ' '), (valid, ''))
        for value in ('', 'bad id', valid + 'x'):
            self.assertEqual(sync.sync_to_canvas(value, 'n')['code'], 'invalid_canvas')
        self.assertEqual(sync.sync_to_canvas(valid, ' ')['code'], 'invalid_node')
        self.app.load_canvas.assert_not_called()

    def test_replace_only_exact_matches_and_preserve_metadata(self):
        item = {'url': 'old', 'kind': 'video', 'mediaKind': 'video', 'runMs': 42}
        node = {'url': 'old', 'images': [item, 'old', 'old', 'other'],
                'generatedOutputs': ['old', 'old?v=2']}
        self.assertEqual(sync._replace_url_in_node(node, 'old', 'new'), 5)
        self.assertEqual(node['url'], 'new')
        self.assertEqual(node['images'], [
            {'url': 'new', 'kind': 'image', 'mediaKind': 'image', 'runMs': 42},
            'new', 'new', 'other',
        ])
        self.assertEqual(node['generatedOutputs'], ['new', 'old?v=2'])
        self.assertFalse(sync._url_present_in_node(node, 'old'))
        self.assertEqual(sync._replace_url_in_node(node, 'old', 'new'), 0)


if __name__ == '__main__':
    unittest.main()
