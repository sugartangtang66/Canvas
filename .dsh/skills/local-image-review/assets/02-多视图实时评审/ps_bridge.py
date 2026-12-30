"""Open only a server-discovered generated PNG. Never save or close documents."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import threading

from PIL import Image

_DEFAULT = os.getenv('REVIEW_PHOTOSHOP','')
_CONFIG = Path(__file__).with_name('ps_config.json')
_LOCK = threading.Lock()


class PsBridgeError(RuntimeError):
    pass


def _checked(record_id, path, root, lookup):
    current = lookup(record_id)
    if not current or path != Path(current):
        raise PsBridgeError('图片不在当前生成清单，请刷新。')
    if (not root.is_absolute() or not path.is_absolute() or '..' in path.parts
            or path.suffix.lower() != '.png' or ':' in path.name
            or not path.is_relative_to(root.resolve(strict=True))
            or path.resolve(strict=True) != path or not path.is_file()
            or path.stat().st_nlink != 1):
        raise PsBridgeError('仅允许打开授权目录内的生成 PNG。')


def _backup(path, data):
    folder = path.parent / '副本版本'
    folder.mkdir(exist_ok=True)
    if folder.resolve(strict=True) != folder:
        raise PsBridgeError('副本版本目录不能是链接。')
    pattern = re.compile(re.escape(path.stem) + r'-版本([0-9]+)（ai）\.png', re.I)
    number = max((int(m[1]) for f in folder.iterdir() if (m := pattern.fullmatch(f.name))), default=0)
    while True:
        number += 1
        target = folder / f'{path.stem}-版本{number}（ai）.png'
        try:
            stream = target.open('xb')
        except FileExistsError:
            continue
        with stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        if target.read_bytes() != data:
            raise PsBridgeError('备份校验失败，未启动 Photoshop。')
        return target


class PsBridge:
    def __init__(self, exe=None, popen=None):
        self.exe = exe
        self.popen = popen or subprocess.Popen

    def _program(self):
        exe = self.exe
        if exe is None:
            exe = json.loads(_CONFIG.read_text('utf-8-sig'))['photoshop_exe'] if _CONFIG.exists() else _DEFAULT
        exe = Path(exe)
        if not exe.is_absolute() or exe.name.lower() != 'photoshop.exe' or not exe.is_file():
            raise PsBridgeError('找不到 Photoshop，请检查 ps_config.json 的 photoshop_exe。')
        return exe

    def probe(self):
        try:
            self._program()
            return True
        except (PsBridgeError, OSError, ValueError, KeyError, TypeError):
            return False

    def open_generated(self, record_id, generated_path, allowed_root, expected_sha, expected_path_getter, *, edit_root=None):
        """Getter must return the trusted available non-reference path for this ID, never request data."""
        if not isinstance(record_id, str) or not re.fullmatch(r'[0-9]+-[0-9]+', record_id):
            raise PsBridgeError('记录编号无效。')
        with _LOCK:
            try:
                exe = self._program()
                path, root = Path(generated_path), Path(allowed_root)
                source = path
                target = None
                if edit_root is not None:
                    edits = Path(edit_root)
                    target = edits / record_id / 'generated' / path.name
                    if not edits.is_absolute() or target.resolve() != target:
                        raise PsBridgeError('精修目录不能是链接或相对路径。')
                    if path.is_relative_to(edits):
                        if path != target:
                            raise PsBridgeError('精修记录不匹配。')
                        root = edits
                _checked(record_id, path, root, expected_path_getter)
                data = path.read_bytes()
                if hashlib.sha256(data).hexdigest() != expected_sha:
                    raise PsBridgeError('生成图已更新，请刷新后重试。')
                with Image.open(io.BytesIO(data), formats=['PNG']) as image:
                    image.verify()
                with Image.open(io.BytesIO(data), formats=['PNG']) as image:
                    image.load()
                if target is not None:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    if target.parent.resolve(strict=True) != target.parent:
                        raise PsBridgeError('精修目录发生变化。')
                    if not target.exists():
                        import tempfile
                        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as tmp:
                            tmp.write(data)
                            tmp.flush()
                            os.fsync(tmp.fileno())
                        # Windows rename fails if another process created the target.
                        os.rename(tmp.name, target)
                    _checked(record_id, target, edits, lambda _: target)
                    if target.read_bytes() != data:
                        raise PsBridgeError('已有精修图版本不同，未覆盖，请刷新。')
                    path = target
                backup = _backup(path, data)
            except PsBridgeError:
                raise
            except Exception as exc:
                raise PsBridgeError('请检查 Photoshop 配置、PNG 完整性和备份目录权限，未启动。') from exc
            try:
                current = expected_path_getter(record_id)
                if not current or Path(current) not in (source, path):
                    raise PsBridgeError('生成记录已切换。')
                _checked(record_id, source, root, lambda _: source)
                if target is not None:
                    _checked(record_id, path, edits, lambda _: path)
                if source.read_bytes() != data or (source != path and path.read_bytes() != data):
                    raise PsBridgeError('生成图已更新。')
                process = self.popen([str(exe), str(path)], shell=False)
            except Exception as exc:
                raise PsBridgeError(f'图片已变化或 Photoshop 启动失败，备份已保留：{backup.name}，请刷新重试。') from exc
            return {'ok': True, 'backup': str(backup), 'pid': process.pid, 'edit_path': str(path)}
