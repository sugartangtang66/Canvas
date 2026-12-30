"""四宫格开发评审：仅监听回环地址的本地服务（标准库，无第三方依赖）。
配置来自同目录 config.json（或环境变量 REVIEW_CONFIG 指定的文件）。
"""
from __future__ import annotations
import copy, hashlib, hmac, json, logging, logging.handlers, mimetypes, os, secrets, shutil, socket, subprocess, sys, threading, time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

sys.dont_write_bytecode = True
APP = Path(__file__).resolve().parent
APP_ID = 'grid-review-a'
APP_VERSION = 1
STATUSES = ('待评审', '开发', '不开发')
MAX_BODY = 2 * 1024 * 1024


class Problem(Exception):
    def __init__(self, code, error, **extra):
        super().__init__(error)
        self.code, self.error, self.extra = code, error, extra

    def body(self):
        return dict(ok=False, error=self.error, **{k:v for k,v in self.extra.items() if k!="ok"})


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def read_json(path):
    return json.loads(path.read_text('utf-8-sig'))


def atomic_write(path: Path, data: bytes):
    """同目录临时文件 + 原子替换；调用方持有锁。"""
    tmp = path.with_name(path.name + f'.{os.getpid()}.{threading.get_ident()}.tmp')
    try:
        with tmp.open('wb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        try:
            tmp.unlink()
        except FileNotFoundError:
            pass


def load_config():
    cfg_path = Path(os.environ.get('REVIEW_CONFIG') or APP / 'config.json').resolve()
    raw = read_json(cfg_path)
    if not isinstance(raw, dict):
        raise ValueError('config.json 必须是对象')
    base = cfg_path.parent
    def path_of(key, default):
        value = raw.get(key, default)
        if not isinstance(value, str) or not value.strip():
            raise ValueError('配置项缺少路径：' + key)
        p = Path(value)
        return (p if p.is_absolute() else base / p).resolve()
    port = raw.get('port')
    if type(port) is not int or not 0 <= port <= 65535:
        raise ValueError('配置项 port 需为 1–65535 的整数')
    cfg = dict(
        configPath=str(cfg_path), port=port,
        batchPath=str(path_of('batch', 'batch.json')),
        mediaRoot=str(path_of('mediaRoot', '.')),
        dataDir=str(path_of('dataDir', 'data')),
        logsDir=str(APP / 'logs'),
        photoshop=str(path_of('photoshop', '')) if raw.get('photoshop') else '',
    )
    cfg['storageKey'] = str(raw.get('storageKey') or ('grid-review:' + hashlib.sha256(cfg['batchPath'].encode()).hexdigest()[:12]))
    cfg['title'] = str(raw.get('title') or '四宫格开发评审台')
    return cfg


def safe_rel(rel, media_root: Path):
    if not isinstance(rel, str) or not rel or '\\' in rel or rel.startswith('/') or ':' in rel:
        raise ValueError('图位路径不合法')
    parts = rel.split('/')
    if any(p in ('', '.', '..') for p in parts):
        raise ValueError('图位路径不合法')
    p = media_root.joinpath(*parts)
    if p.resolve() != p or not p.is_relative_to(media_root):
        raise ValueError('图位路径越界')
    return p


def normalize_batch(raw, media_root: Path):
    """raw 为与原页面一致的行数组：[{id,brand,num,ref:{rel},images:[{brand,style,no,rel}]}]。"""
    if not isinstance(raw, list) or not raw:
        raise ValueError('批次必须是非空数组')
    styles, seen, media = [], set(), {}
    for s in raw:
        if not isinstance(s, dict) or not isinstance(s.get('id'), str) or not s['id'] or type(s.get('num')) is not int:
            raise ValueError('批次款式字段不合法')
        if s['id'] in {x['id'] for x in styles}:
            raise ValueError('款式 id 重复')
        brand = s.get('brand') or '未分类'
        ref = s.get('ref')
        if not isinstance(ref, dict) or not isinstance(ref.get('rel'), str):
            raise ValueError('款式缺少参考图')
        ref_rel = ref['rel']
        # 参考图只读白名单；即使文件暂未生成也允许，浏览器显示缺图提示。
        ref_p = safe_rel(ref_rel, media_root)
        if ref_rel in seen:
            raise ValueError('图位路径重复')
        seen.add(ref_rel); media[ref_rel] = ref_p
        images = s.get('images')
        if not isinstance(images, list) or not images:
            raise ValueError('款式没有生成图')
        norm_images = []
        for j, im in enumerate(images):
            if not isinstance(im, dict) or not isinstance(im.get('rel'), str):
                raise ValueError('生成图字段不合法')
            rel = im['rel']
            p = safe_rel(rel, media_root)
            if rel in seen or rel == ref_rel:
                raise ValueError('图位路径重复')
            if p.suffix.lower() != '.png':
                raise ValueError('生成图必须是 PNG')
            seen.add(rel); media[rel] = p
            norm_images.append(dict(brand=im.get('brand') or brand, style=im.get('style') or ('第%d款' % s['num']),
                                    no=str(im.get('no') or (j + 1)), rel=rel))
        styles.append(dict(id=s['id'], brand=brand, num=s['num'], ref=dict(rel=ref_rel), images=norm_images))
    return styles, media


class Store:
    """评审记录真源。单实例进程内 RLock；文件指纹与 revision 双重乐观并发校验。"""
    def __init__(self, cfg, generated_rels):
        self.dir = Path(cfg['dataDir'])
        self.dir.mkdir(parents=True, exist_ok=True)
        self.path = self.dir / 'reviews.json'
        self.backup = self.dir / 'backups' / 'reviews.previous.json'
        self.conflicts = self.dir / 'conflicts'
        self.backup.parent.mkdir(parents=True, exist_ok=True)
        self.conflicts.mkdir(parents=True, exist_ok=True)
        self.batch_id = cfg['batchId']
        self.allowed = list(generated_rels)
        self.allowed_set = set(self.allowed)
        self.lock = threading.RLock()
        self._sig = None
        self.revision, self.updated_at, self.records, self.fingerprint = 0, None, self.blank(), ''
        self.load(initial=True)

    def blank(self):
        return {k: dict(status='待评审', note='') for k in self.allowed}

    def _canonical(self, records, partial=False):
        if not isinstance(records, dict):
            raise Problem(400, 'records 必须是图位到记录的映射')
        unknown = [k for k in records if k not in self.allowed_set]
        if unknown:
            raise Problem(400, '记录包含本批次未知图位')
        out = self.blank()
        for rel in self.allowed:
            if rel not in records:
                if partial:
                    continue
                continue
            r = records[rel]
            if not isinstance(r, dict) or r.get('status') not in STATUSES or not isinstance(r.get('note'), str) or len(r['note']) > 20000:
                raise Problem(400, '记录状态或备注格式不合法')
            out[rel] = dict(status=r['status'], note=r['note'])
        return out

    def _sig_of(self, path):
        try:
            st = path.stat()
            return (st.st_mtime_ns, st.st_size)
        except FileNotFoundError:
            return None

    def load(self, initial=False):
        sig = self._sig_of(self.path)
        if sig is None:
            if initial:
                self._sig = None
                self.revision, self.updated_at, self.records, self.fingerprint = 0, None, self.blank(), ''
                return
            if self.path.exists() is False:
                raise Problem(500, '评审记录文件不存在，可能被外部移动；请恢复备份后刷新，未自动覆盖')
        try:
            raw = self.path.read_bytes()
        except OSError as exc:
            raise Problem(500, '无法读取评审记录文件') from exc
        fp = hashlib.sha256(raw).hexdigest()
        if initial or fp != self.fingerprint:
            try:
                data = json.loads(raw.decode('utf-8-sig'))
                if data.get('schema') != 'hat-review-local/v1' or data.get('batchId') != self.batch_id:
                    raise ValueError('批次标识不匹配')
                rev = data.get('revision')
                if type(rev) is not int or rev < 1:
                    raise ValueError('revision 不合法')
                recs = self._canonical(data.get('records'), partial=True)
                updated = data.get('updatedAt')
                if not isinstance(updated, str):
                    raise ValueError('updatedAt 不合法')
            except (ValueError, UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise Problem(500, '评审记录文件无法解析或与本批次不符；已保留原文件，请检查备份：' + str(exc)) from exc
            self.revision, self.updated_at, self.records, self.fingerprint = rev, updated, recs, fp
        self._sig = sig

    def snapshot(self):
        return dict(ok=True, batchId=self.batch_id, revision=self.revision, updatedAt=self.updated_at,
                    fingerprint=self.fingerprint, records=copy.deepcopy(self.records))

    def poll(self):
        with self.lock:
            current_sig = self._sig_of(self.path)
            if current_sig is not None or current_sig != self._sig:
                if current_sig is None and self._sig is not None:
                    raise Problem(500, '评审记录文件被外部移走；请恢复后刷新，未自动覆盖')
                self.load()
            return self.snapshot()

    def put_records(self, base_revision, base_fingerprint, records):
        with self.lock:
            self.poll()
            if base_revision != self.revision or not hmac.compare_digest(str(base_fingerprint or ''), self.fingerprint):
                conflict = self._keep_conflict(records)
                raise Problem(409, '本地评审文件已被外部修改，请选择采用文件版本或以我的版本重试', **self.snapshot(), **conflict)
            clean = self._canonical(records)
            if self.path.exists():
                old = self.path.read_bytes()
                atomic_write(self.backup, old)
            rev = self.revision + 1
            updated = now_iso()
            data = dict(schema='hat-review-local/v1', batchId=self.batch_id, revision=rev, updatedAt=updated, records=clean)
            payload = (json.dumps(data, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
            try:
                atomic_write(self.path, payload)
            except OSError as exc:
                logging.exception('写入评审文件失败')
                raise Problem(503, '写入本地评审文件失败；改动尚未保存，请检查磁盘/文件占用后重试') from exc
            self.revision, self.updated_at, self.records = rev, updated, clean
            self.fingerprint = hashlib.sha256(payload).hexdigest()
            self._sig = self._sig_of(self.path)
            logging.info('已保存 revision=%s records=%s', rev, len(clean))
            return self.snapshot()

    def _keep_conflict(self, records):
        """冲突双方各自落盘，绝不静默覆盖主文件。"""
        stamp = datetime.now().strftime('%Y%m%d-%H%M%S-%f')
        mine_name = stamp + '-mine.json'; disk_name = stamp + '-disk.json'
        try:
            atomic_write(self.conflicts / mine_name, json.dumps(dict(savedAt=now_iso(), records=records), ensure_ascii=False, indent=2).encode('utf-8'))
            disk = self.path.read_bytes()
            atomic_write(self.conflicts / disk_name, disk)
            return dict(conflictFiles=dict(mine='conflicts/' + mine_name, disk='conflicts/' + disk_name))
        except OSError:
            logging.exception('保留冲突副本失败')
            raise Problem(503, '发现冲突但无法保留冲突副本，未覆盖任何文件，请重试')


class LocalServer(ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = True
    request_queue_size = 64

    def server_bind(self):
        if os.name == 'nt':
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def __init__(self, addr, handler, cfg, batch, media):
        self.cfg, self.batch, self.media = cfg, batch, media
        self.instance = secrets.token_hex(8)
        self.key = secrets.token_hex(32)
        self.store = Store(cfg, [im['rel'] for s in batch for im in s['images']])
        self.generated = {im['rel'] for s in batch for im in s['images']}
        self.refs = {s['ref']['rel'] for s in batch}
        self.ps_lock = threading.Lock()
        self.log = logging.getLogger('review')
        super().__init__(addr, handler)


class Handler(BaseHTTPRequestHandler):
    server: LocalServer
    timeout = 15

    def log_message(self, fmt, *args):
        return

    def reply(self, code, data: bytes, mime, no_store=True):
        self.send_response(code)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store' if no_store else 'private, no-cache')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('X-Frame-Options', 'DENY')
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(data)

    def send_json(self, obj, code=200):
        self.reply(code, json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode('utf-8'), 'application/json; charset=utf-8')

    def read_body(self):
        raw_len = self.headers.get('Content-Length')
        try:
            n = int(raw_len)
        except (TypeError, ValueError):
            raise Problem(400, '请求体长度不合法')
        if not 0 < n <= MAX_BODY:
            raise Problem(400, '请求体过大或为空')
        if self.headers.get_content_type() not in ('application/json', 'text/plain'):
            raise Problem(415, '需要 application/json')
        raw = self.rfile.read(n)
        try:
            data = json.loads(raw.decode('utf-8'))
        except (ValueError, UnicodeDecodeError, RecursionError):
            raise Problem(400, '需要合法 JSON')
        if not isinstance(data, dict):
            raise Problem(400, 'JSON 必须是对象')
        return data

    def origin_ok(self, write):
        host = '127.0.0.1:%d' % self.server.server_port
        origin = self.headers.get('Origin')
        if self.headers.get('Host') != host:
            return False
        if write:
            return origin == 'http://' + host
        return origin in (None, 'http://' + host)

    def token_ok(self, data):
        supplied = data.get('key')
        return isinstance(supplied, str) and hmac.compare_digest(supplied, self.server.key)

    def do_GET(self):
        self.handle_request('GET')

    def do_HEAD(self):
        self.handle_request('GET')

    def do_POST(self):
        self.handle_request('POST')

    def do_PUT(self):
        self.handle_request('PUT')

    def handle_request(self, method):
        try:
            self.route(method)
        except Problem as exc:
            self.safe_json(exc.body(), exc.code)
        except (ConnectionError, TimeoutError):
            pass
        except Exception:
            logging.exception('请求失败 %s %s', method, getattr(self, 'path', ''))
            self.safe_json(dict(ok=False, error='本机操作失败，请查看 logs/server.log 后重试'), 500)

    def safe_json(self, obj, code):
        try:
            self.send_json(obj, code)
        except OSError:
            pass

    def route(self, method):
        parts = urlsplit(self.path)
        path = parts.path
        write = method in ('POST', 'PUT')
        if not self.origin_ok(write):
            raise Problem(403, '仅允许从本机评审台页面访问')
        if method == 'GET':
            if path in ('/', '/index.html'):
                return self.serve_page()
            if path in ('/app.js', '/styles.css'):
                return self.serve_static(path[1:])
            if path == '/api/health':
                return self.send_json(dict(ok=True, app=APP_ID, version=APP_VERSION, instance=self.server.instance))
            if path == '/api/state':
                return self.send_json(self.server.store.poll())
            if path.startswith('/api/'):
                raise Problem(404, '接口不存在')
            return self.serve_media(path)
        data = self.read_body()
        if not self.token_ok(data): raise Problem(403,'请刷新页面')
        if path == '/api/stop':
            self.send_json(dict(ok=True))
            self.server.shutdown()
            return
        if path == '/api/state':
            if not self.origin_ok(True):
                raise Problem(403, '仅允许从本机评审台页面访问')
            fp = data.get('baseFingerprint')
            if not isinstance(fp, str) or type(data.get('baseRevision')) is not int or not isinstance(data.get('records'), dict):
                raise Problem(400, '缺少 baseRevision / baseFingerprint / records')
            return self.send_json(self.server.store.put_records(data['baseRevision'], fp, data['records']))
        if path in ('/api/ps/open', '/api/ps/watch'):
            if not self.token_ok(data):
                raise Problem(403, '桥接校验失败，请刷新评审台')
            if path == '/api/ps/watch':
                return self.watch(data)
            return self.open_ps(data)
        raise Problem(404, '接口不存在')

    def serve_page(self):
        html = (APP / 'index.html').read_text('utf-8')
        cfg = self.server.cfg
        client_cfg = dict(port=self.server.server_port, key=self.server.key, storageKey=cfg['storageKey'],
                          batchId=self.server.store.batch_id, title=cfg['title'])
        batch_json = json.dumps(self.server.batch, ensure_ascii=False, separators=(',', ':')).replace('<', '\\u003c').replace('&', '\\u0026')
        cfg_json = json.dumps(client_cfg, ensure_ascii=False, separators=(',', ':')).replace('<', '\\u003c')
        html = html.replace('__REVIEW_CONFIG_JSON__', cfg_json).replace('__REVIEW_BATCH_JSON__', batch_json)
        self.reply(200, html.encode('utf-8'), 'text/html; charset=utf-8')

    def serve_static(self, name):
        mime = 'text/javascript; charset=utf-8' if name.endswith('.js') else 'text/css; charset=utf-8'
        file = APP / name
        if not file.is_file():
            raise Problem(404, '静态文件不存在')
        self.reply(200, file.read_bytes(), mime)

    def serve_media(self, path):
        rel = unquote(path).lstrip('/')
        if rel not in self.server.media:
            raise Problem(404, '图位不在当前批次清单中')
        file = self.server.media[rel]
        if not file.is_file():
            raise Problem(404, '图片尚未生成或已移动：' + rel)
        mime = mimetypes.guess_type(str(file))[0] or 'application/octet-stream'
        if mime not in ('image/png', 'image/jpeg', 'image/webp', 'image/gif'):
            raise Problem(415, '不支持的图片类型')
        try:
            raw = file.read_bytes()
        except OSError as exc:
            raise Problem(404, '无法读取图片') from exc
        self.reply(200, raw, mime, no_store=False)

    def watch(self, data):
        rels = data.get('rels')
        if not isinstance(rels, list) or len(rels) > 1000:
            raise Problem(400, 'rels 不合法')
        out = {}
        for rel in rels:
            if rel not in self.server.generated:
                raise Problem(400, '只能查看本批次生成图')
            file = self.server.media[rel]
            try:
                st = file.stat()
                if st.st_size > 0:
                    out[rel] = dict(mtime_ns=st.st_mtime_ns, size=st.st_size)
            except OSError:
                pass
        return self.send_json(dict(ok=True, files=out))

    def open_ps(self, data):
        rel = data.get('rel')
        if rel not in self.server.generated:
            raise Problem(403, '只能打开本批次清单内的生成 PNG，参考图只读')
        target = self.server.media[rel]
        if not target.is_file() or target.suffix.lower() != '.png':
            raise Problem(404, '生成图不存在，未打开')
        ps_path = self.server.cfg.get('photoshop') or ''
        if not ps_path or not Path(ps_path).is_file():
            raise Problem(503, '未配置可用的 Photoshop 路径，请在 config.json 的 photoshop 填写本机 Photoshop.exe 位置')
        with self.server.ps_lock:
            folder = target.parent / '副本版本'
            folder.mkdir(exist_ok=True)
            if folder.resolve() != folder:
                raise Problem(503, '备份目录解析异常')
            n = 1
            while True:
                backup = folder / f'{target.stem}-版本{n}（ai）.png'
                try:
                    with target.open('rb') as src, backup.open('xb') as dst:
                        shutil.copyfileobj(src, dst)
                    break
                except FileExistsError:
                    n += 1
            if backup.read_bytes() != target.read_bytes():
                raise Problem(503, '备份校验失败，未发送给 Photoshop')
            try:
                proc = subprocess.Popen([ps_path, str(target)])
            except OSError as exc:
                self.server.log.exception('Photoshop 启动失败')
                raise Problem(503, '无法启动 Photoshop，请检查 config.json 的 photoshop 路径') from exc
            self.server.log.info('PS 请求：%s / pid=%s / backup=%s', target.name, getattr(proc, 'pid', '?'), backup.name)
        return self.send_json(dict(ok=True, dispatched=True, backup=backup.name, rel=rel))


def main():
    try:
        cfg = load_config()
    except Exception as exc:
        logging.basicConfig(level=logging.ERROR)
        logging.exception('配置无效：%s', exc)
        return 2
    logs = Path(cfg['logsDir'])
    logs.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(level=logging.INFO,
                        handlers=[logging.handlers.RotatingFileHandler(logs / 'server.log', maxBytes=2_000_000, backupCount=3, encoding='utf-8')],
                        format='%(asctime)s %(levelname)s %(message)s', force=True)
    try:
        batch_path = Path(cfg['batchPath'])
        raw_batch = read_json(batch_path)
        media_root = Path(cfg['mediaRoot'])
        if not media_root.is_dir():
            raise ValueError('mediaRoot 不存在：' + str(media_root))
        batch, media = normalize_batch(raw_batch, media_root)
        # 批次标识：同批次重排不应丢记录，这里用款式 id 与图位清单求稳定指纹。
        canonical = json.dumps([[s['id'], s['ref']['rel'], [[im['no'], im['rel']] for im in s['images']]] for s in batch], ensure_ascii=False, separators=(',', ':'))
        cfg['batchId'] = hashlib.sha256(canonical.encode('utf-8')).hexdigest()[:16]
        server = LocalServer(('127.0.0.1', cfg['port']), Handler, cfg, batch, media)
        with (logs / 'instance.json').open('w', encoding='utf-8') as f:
            json.dump(dict(app=APP_ID, port=server.server_port, instance=server.instance, pid=os.getpid(), config=cfg['configPath']), f, ensure_ascii=False)
        logging.info('评审台启动 PID=%s PORT=%s styles=%s images=%s', os.getpid(), server.server_port, len(batch), sum(len(s['images']) for s in batch))
        try:
            server.serve_forever(poll_interval=0.15)
        finally:
            server.server_close()
            logging.info('评审台已停止')
        return 0
    except Exception:
        logging.exception('启动或运行失败，请检查 config.json、端口和目录')
        return 1


if __name__ == '__main__':
    sys.exit(main())
