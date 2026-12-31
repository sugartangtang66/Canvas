"""Build an independent two-stage review workspace from the sibling modules."""
from pathlib import Path
import sys

ASSETS = Path(__file__).resolve().parent


def build(dest):
    if dest.is_relative_to(ASSETS.parent):
        raise ValueError('请选择技能库外的新交付目录')
    dest.mkdir(parents=True, exist_ok=False)
    for name, module in [('grid', '01-四宫格开发评审'), ('views', '02-多视图实时评审')]:
        folder = dest / name
        folder.mkdir()
        for src in (ASSETS / module).iterdir():
            if not src.is_file() or src.suffix not in {'.py', '.js', '.css', '.html', '.md'} and src.name not in {'config.json', 'batch.json'}:
                continue
            text = src.read_text('utf8')
            if src.name == 'launcher.py':
                marker = '    if not webbrowser.open(url):'
                if text.count(marker) != 1:
                    raise ValueError('启动器版本不匹配')
                text = text.replace(marker, '    if os.getenv("REVIEW_STUDIO") == "1": return\n' + marker)
            if src.name == 'server.py':
                marker = next(line for line in text.splitlines() if 'X-Frame-Options' in line)
                text = text.replace(marker, '''        if self.path == '/?studio':
            self.send_header('Content-Security-Policy', 'frame-ancestors file:')
        else:
    ''' + marker)
            if src.suffix == '.py':
                compile(text, str(src), 'exec')
            (folder / src.name).write_text(text, 'utf8')
    for name in ['studio.js', 'studio.py']:
        (dest / name).write_bytes((ASSETS / name).read_bytes())
    (dest / 'start_review.cmd').write_text('@echo off\nsetlocal\nif not defined REVIEW_PYTHONW set "REVIEW_PYTHONW=python"\n"%REVIEW_PYTHONW%" -B -X utf8 "%~dp0studio.py"\nif errorlevel 1 pause\n', 'ascii')


if __name__ == '__main__':
    build(Path(sys.argv[1]).resolve())
