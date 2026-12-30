"""Windows loopback launcher. Run with pythonw -X utf8 launcher.py."""
import http.client
import json
import logging
import msvcrt
import os
from pathlib import Path
import subprocess
import sys
import time
import webbrowser

BASE = Path(__file__).resolve().parent


def health(port, instance=None):
    # No proxy or redirects. Only a refused connection permits startup.
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
    try:
        try:
            conn.connect()
        except ConnectionRefusedError:
            return 'free'
        conn.request('GET', '/api/health')
        result = conn.getresponse()
        body = json.loads(result.read(4096))
        if (result.status == 200 and isinstance(body, dict) and body.get('ok') is True
                and body.get('app') == 'views-review' and type(body.get('version')) is int
                and instance and body.get('instance') == instance and body['version'] == 1):
            return 'ready'
    except (OSError, http.client.HTTPException, ValueError):
        pass
    finally:
        conn.close()
    return 'occupied'


def launch(port):
    if not 0 <= port <= 65535:
        raise ValueError('端口不合法')
    logs = Path(os.getenv('REVIEW_APP_DIR',BASE)).resolve() / 'logs'
    url = f'http://127.0.0.1:{port}/'
    with (logs / 'launch.lock').open('a+b') as lock:
        lock.seek(0)
        deadline = time.monotonic() + 90
        while True:
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except OSError:
                if time.monotonic() > deadline:
                    raise TimeoutError('等待启动锁超时')
                time.sleep(.25)
        record = logs/'instance.json'
        state = 'free'
        if record.exists():
            previous = json.loads(record.read_text('utf8'))
            if health(previous['port'],previous['instance'])=='ready':
                state, port = 'ready', previous['port']
        if state=='free' and port: state = health(port)
        if state == 'occupied':
            raise RuntimeError(f'{port} 端口占用或健康检查不匹配，未启动')
        if state == 'free':
            server = BASE / 'server.py'
            if not server.is_file():
                raise FileNotFoundError(server)
            with (logs / 'startup.log').open('ab') as output:
                child = subprocess.Popen([sys.executable, '-B', '-X', 'utf8', str(server)],
                    cwd=BASE, env=dict(os.environ, REVIEW_PORT=str(port)), stdin=subprocess.DEVNULL,
                    stdout=output, stderr=subprocess.STDOUT,
                    creationflags=subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP)
            logging.info('启动 PID=%d', child.pid)
            deadline = time.monotonic() + 75
            while True:
                if record.exists():
                    try:
                        info = json.loads(record.read_text('utf8'))
                        if health(info['port'],info['instance'])=='ready':
                            port = info['port']
                            break
                    except ValueError: pass
                if child.poll() is not None:
                    raise RuntimeError(f'服务退出 {child.returncode}，请查看 startup.log 和 server.log')
                if time.monotonic() > deadline:
                    raise TimeoutError('健康检查超时，请查看 server.log')
                time.sleep(.25)
        else:
            logging.info('复用现有服务 %d', port)
    url = f'http://127.0.0.1:{port}/'
    if not webbrowser.open(url):
        raise RuntimeError(f'浏览器未打开，请手动访问 {url}')
    logging.info('已请求浏览器打开 %s', url)


def main():
    logs = Path(os.getenv('REVIEW_APP_DIR',BASE)).resolve() / 'logs'
    logs.mkdir(parents=True,exist_ok=True)
    logging.basicConfig(filename=logs / 'launcher.log', encoding='utf-8', level=logging.INFO,
                        format='%(asctime)s %(process)d %(levelname)s %(message)s')
    try:
        launch(int(os.environ.get('REVIEW_PORT', '0')))
    except Exception:
        logging.exception('启动失败')
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
