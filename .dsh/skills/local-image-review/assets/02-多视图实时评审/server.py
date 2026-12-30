"""多视图评审台，本机专用 HTTP 入口。"""
from __future__ import annotations
import json, logging, os, re, socket, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from logging.handlers import RotatingFileHandler
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True
from review_store import ReviewStore, Problem

ROOT = Path(__file__).resolve().parent
STATIC = {'/index.html':'text/html','/styles.css':'text/css','/app.js':'text/javascript'}


class LocalServer(ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = False
    request_queue_size = 64
    store: ReviewStore

    def server_bind(self):
        self.socket.setsockopt(socket.SOL_SOCKET,socket.SO_EXCLUSIVEADDRUSE,1)
        super().server_bind()


class Handler(BaseHTTPRequestHandler):
    server: LocalServer
    timeout = 10

    def log_message(self,fmt,*args):
        if getattr(self,'command',None) in ('PATCH','POST'): logging.info('%s %s',self.command,getattr(self,'path','')[:100])

    def reply(self, code: int, data: bytes, mime: str, tag=''):
        if tag and self.headers.get('If-None-Match') == f'"{tag}"': code,data = 304,b''
        self.send_response(code)
        self.send_header('Content-Type',mime)
        self.send_header('Content-Length',str(len(data)))
        self.send_header('Cache-Control','private, no-cache' if tag else 'no-store')
        if tag: self.send_header('ETag',f'"{tag}"')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Cross-Origin-Resource-Policy','same-origin')
        self.send_header('X-Frame-Options','DENY')
        self.end_headers()
        if self.command != 'HEAD': self.wfile.write(data)

    def send_json(self,obj,code=200):
        self.reply(code,json.dumps(obj,ensure_ascii=False,separators=(',',':')).encode(),'application/json; charset=utf-8')

    def payload(self) -> dict:
        try:
            n = int(self.headers['Content-Length'])
            if not 0 < n <= 131072 or self.headers.get_content_type() != 'application/json': raise ValueError()
            data = json.loads(self.rfile.read(n).decode('utf8'))
            if not isinstance(data,dict): raise ValueError()
            return data
        except (ValueError,TypeError,RecursionError) as exc: raise Problem(400,'需要合法的 JSON 对象') from exc

    def dispatch(self):
        host = f'127.0.0.1:{self.server.server_port}'
        write = self.command in ('POST','PATCH')
        origin = self.headers.get('Origin')
        parts = urlsplit(self.path)
        navigation = not write and parts.path in ('/', '/index.html')
        bad_origin = (write or origin is not None) and origin != 'http://'+host
        foreign = self.headers.get('Sec-Fetch-Site') in ('cross-site','same-site')
        if self.headers.get('Host') != host or (not navigation and (bad_origin or foreign)):
            raise Problem(403,'请从本机评审台页面访问')
        path = parts.path
        store = self.server.store
        if not write:
            if path == '/': path = '/index.html'
            if path in STATIC:
                file = ROOT/path[1:]
                if file.is_file() and file.resolve()==file: return self.reply(200,file.read_bytes(),STATIC[path]+'; charset=utf-8')
            if path == '/api/health': return self.send_json(dict(ok=True,app='views-review',version=1,instance=self.server.instance))
            query = {k:v[0] for k,v in parse_qs(parts.query).items()}
            if path == '/api/state': return self.send_json(store.response(since=query.get('since')))
            media = re.fullmatch('/api/media/([0-9]+-[0-9]+)',path)
            if media: return self.reply(200,*store.media(media[1],query.get('kind','generated'),query.get('variant','full')))
        target = re.fullmatch('/api/upload/([0-9]+-[0-9]+)',path)
        if target and self.command == 'POST':
            from manual_upload import upload
            return self.send_json(upload(store,target[1],self))
        body = self.payload() if write else {}
        item = re.fullmatch('/api/item/([0-9]+-[0-9]+)',path)
        if item:
            if not write: return self.send_json(store.response(item[1]))
            if self.command == 'PATCH': return self.send_json(store.patch(item[1],body))
        if self.command == 'POST':
            if path == '/api/reload':
                store.scan()
                return self.send_json(store.response())
            if path == '/api/stop':
                self.send_json(dict(ok=True))
                self.server.shutdown()
                return
            ps = re.fullmatch('/api/ps/([0-9]+-[0-9]+)',path)
            if ps:
                rid = ps[1]
                item = store.response(rid)['item']
                p = store.generated(rid)
                if not p: raise Problem(404,'该图位暂无可编辑的生成图')
                if body.get('expected_version') != item['version']: raise Problem(409,'图片版本已更新，请刷新后重试',item=item)
                edit = store.data/'精修'
                try:
                    from ps_bridge import PsBridge
                    result = PsBridge().open_generated(rid,p,edit if p.is_relative_to(edit) else store.output,item['version'],store.generated,edit_root=edit)
                except RuntimeError as exc: raise Problem(503,str(exc)) from exc
                return self.send_json(result)
        raise Problem(404,'未找到所请求的内容')

    def handle_api(self):
        try: self.dispatch()
        except (ConnectionError,TimeoutError): return
        except Problem as exc:
            logging.warning('HTTP %s %s',exc.code,exc)
            self.send_json(exc.body,exc.code)
        except Exception:
            logging.exception('服务请求失败')
            self.send_json(dict(ok=False,error='本机操作失败，请查看服务日志后重试。',retryable=True),503)

    do_GET = do_HEAD = do_POST = do_PATCH = handle_api


def main():
    app = Path(os.getenv('REVIEW_APP_DIR',ROOT)).resolve()
    state = Path(os.getenv('REVIEW_STATE_DIR',ROOT/'state'))
    output = Path(os.getenv('REVIEW_OUTPUT_DIR',ROOT/'images'))
    logs = app/'logs'
    logs.mkdir(parents=True,exist_ok=True)
    logging.basicConfig(level=logging.INFO,handlers=[RotatingFileHandler(logs/'server.log',maxBytes=2_000_000,backupCount=3,encoding='utf8')],format='%(asctime)s %(levelname)s %(message)s',force=True)
    try:
        with LocalServer(('127.0.0.1',int(os.getenv('REVIEW_PORT','0'))),Handler) as http:
            import uuid
            http.instance = uuid.uuid4().hex
            http.store = ReviewStore(app,state,output)
            record = logs/'instance.json'
            record.write_text(json.dumps(dict(port=http.server_port,instance=http.instance)),encoding='utf8')
            worker = threading.Thread(target=http.store.run,daemon=True)
            worker.start()
            logging.info('评审台已启动 PID=%s PORT=%s',os.getpid(),http.server_port)
            try: http.serve_forever(poll_interval=.2)
            finally:
                http.store.stop.set()
                worker.join()
                logging.info('服务已正常停止')
    except Exception:
        logging.exception('启动或运行失败，请检查端口、目录及环境')
        raise


if __name__ == '__main__': main()
