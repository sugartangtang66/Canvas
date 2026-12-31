"""Start both local assistants, opening a single review page."""
import json
import os
from pathlib import Path
import subprocess
import sys
import webbrowser

ROOT = Path(__file__).resolve().parent


def launch():
    urls = []
    env = dict(os.environ, REVIEW_STUDIO='1', REVIEW_PORT='0')
    env.pop('REVIEW_APP_DIR', None)
    for name in ('grid', 'views'):
        folder = ROOT / name
        subprocess.run([sys.executable, '-B', '-X', 'utf8', 'launcher.py'],
                       cwd=folder, env=env, check=True)
        record = json.loads((folder / 'logs/instance.json').read_text('utf8'))
        urls.append(f"http://127.0.0.1:{int(record['port'])}/?studio")
    page = ROOT / 'studio.html'
    html = '''<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>图像评审台</title><body style="margin:0;background:#101722">
<script>window.reviewUrls = %s;</script><script src="studio.js"></script></body></html>''' % json.dumps(urls)
    page.write_text(html, 'utf8')
    if not webbrowser.open(page.as_uri()):
        raise RuntimeError('请手动打开 ' + str(page))


if __name__ == '__main__':
    launch()
