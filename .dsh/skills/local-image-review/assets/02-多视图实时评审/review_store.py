"""只读生产快照与磁盘图像；所有人工写入只经过 Ledger。"""
from __future__ import annotations
import io, json, logging, os, re, threading, time
from pathlib import Path
from PIL import Image
from excel_store import Ledger, MANUAL, digest, now, stats


class Problem(Exception):
    def __init__(self, code: int, error: str, **extra):
        super().__init__(error)
        self.code = code
        self.body = dict(ok=False,error=error,retryable=code in (423,425,503),**extra)


def valid_image(raw: bytes, png=True) -> str:
    if png and not raw.endswith(b'\x00\x00\x00\x00IEND\xaeB`\x82'):
        raise ValueError('PNG 尚未写完')
    with Image.open(io.BytesIO(raw)) as im:
        if png and im.format != 'PNG' or im.format not in ('JPEG','PNG','WEBP'):
            raise ValueError('格式不支持')
        mime = Image.MIME[im.format]
        im.verify()
    with Image.open(io.BytesIO(raw)) as im: im.load()
    return mime


def status(s: dict) -> str:
    if s.get('uncertain') or s.get('file'): return 'uncertain'
    if s.get('task'):
        if s.get('code') and s.get('due',0) > time.time(): return 'failed'
        return 'running'
    if s.get('failed') or s.get('code') or s.get('due'):
        return 'failed' if s.get('tries',0) >= 3 or s.get('code') in (400,401,402,403,422) else 'retry'
    return 'queued'


class ReviewStore:
    def __init__(self, app: Path, state: Path, output: Path):
        self.state, self.output = state.resolve(), output.resolve()
        self.data = app / 'data'
        self.ledger = Ledger(self.data)
        self.lock = threading.RLock()
        self.scan_lock = threading.Lock()
        self.media_locks = [threading.Lock() for _ in range(32)]
        self.rows, self.sources, self.snapshots, self.valid = {}, {}, {}, {}
        self.version = time.time_ns() // 1000
        self.updated = now()
        self.error = ''
        self.dirty = False
        self.stop = threading.Event()
        self.plan_error = ''
        self.load_plan()
        if self.rows: self.sync(initial=True)

    def bump(self):
        self.version += 1
        self.updated = now()

    def load_plan(self):
        try:
            path = self.state / 'plan.json'
            if path.resolve().parent != self.state: raise ValueError('计划路径不合法')
            plans = json.loads(path.read_text('utf-8-sig'))
            dynamic = set()
            rows, sources, groups = {}, {}, set()
            for entry in plans:
                key = entry['key'].strip()
                if not key or key in groups: raise ValueError('方案键为空或重复')
                groups.add(key)
                brand, style = entry.get('brand') or '未分类', entry.get('style') or key
                ref = self.output / entry['ref']
                if not ref.is_relative_to(self.output) or ref.resolve()!=ref or not ref.is_file():
                    raise ValueError('参考路径越界或不存在')
                for j, item in enumerate(entry['views']):
                    view, rid = item['view'], item['id']
                    if not re.fullmatch('[0-9]+-[0-9]+',rid) or rid in rows: raise ValueError('图位 ID 非法或重复')
                    if 'prefix' in item:
                        prefix = item['prefix']
                        if 'png' in item or not prefix or Path(prefix).name!=prefix or ':' in prefix:
                            raise ValueError('前缀应为非空文件名前缀')
                        image = self.output / item['folder'] / prefix
                        dynamic.add(rid)
                    else:
                        image = self.output / item['png']
                    if image == ref or image.resolve()!=image or not image.is_relative_to(self.output) or (rid not in dynamic and image.suffix.lower()!='.png'):
                        raise ValueError('生成路径越界或格式不符')
                    sources[rid] = (ref,image.parent,image.name)
                    rows[rid] = dict(record_id=rid,brand=brand,style=style,style_key=key,view=view,view_index=j,status='pending',generated_path='',ref_path=str(ref),available=False,version='',sha256='',ref_version=digest(str(ref).encode()),gen_retry_count=0,held=False,selected=False,regen=False,regen_reason='',note='',revision=1,created_at=now(),updated_at=now())
            if not rows: raise ValueError('计划为空')
            refs = {ref for ref,_,_ in sources.values()}
            targets = {folder/name for _,folder,name in sources.values()}
            if refs & targets or len(targets)!=len(rows): raise ValueError('生成图重复或与参考图重叠')
            for rid in dynamic:
                _,folder,prefix = sources[rid]
                if any(p.parent==folder and p!=folder/prefix and p.name.casefold().startswith(prefix.casefold()) for p in targets | refs):
                    raise ValueError('图位前缀重叠')
            self.dynamic = dynamic
            self.rows,self.sources = rows,sources
            self.plan_error = ''
            self.bump()
        except Exception:
            if not self.plan_error: logging.exception('计划暂不可读')
            self.plan_error = '未找到有效生产计划，正在重试。'

    def snapshot(self, rid: str, files: dict) -> dict:
        file = files.get(rid+'.json')
        if not file: return {} if rid in self.dynamic else self.snapshots.get(rid, (None,{}))[1]
        stamp = file.stat().st_mtime_ns,file.stat().st_size
        if self.snapshots.get(rid,(None,))[0] != stamp:
            p = Path(file.path)
            if p.resolve() != p: return {}
            value = json.loads(p.read_bytes())
            if not isinstance(value,dict): raise ValueError('状态不完整')
            self.snapshots[rid] = stamp,value
        return self.snapshots[rid][1]

    def inspect_image(self, rid: str, s: dict, entries: list) -> dict:
        ref,folder,prefix = self.sources[rid]
        name = prefix
        if rid in self.dynamic:
            name = None
            if s.get('file'):
                candidate = self.output / s['file']
                if (candidate.parent!=folder or not candidate.name.startswith(prefix)
                        or candidate.suffix.lower()!='.png' or candidate.resolve()!=candidate
                        or ':' in candidate.name or '..' in candidate.parts):
                    raise ValueError('状态文件指向未授权的生成图')
                name = candidate.name
        names = [e for e in entries if e.name == name and e.name.lower().endswith('.png')]
        sha, path = '', ''
        if len(names)==1:
            e = names[0]
            p = Path(e.path)
            edited = self.data/'精修'/rid/'generated'/p.name
            if edited.is_file():
                folder,p = edited.parent,edited
            st = p.stat()
            stamp = (p,st.st_size,st.st_mtime_ns,st.st_ctime_ns)
            old = self.valid.get(rid)
            if old and old[0]==stamp and time.monotonic() < old[2]: sha = old[1]
            else:
                if p.resolve() != p or p.parent!=folder or not p.is_file() or (ref.exists() and p.samefile(ref)):
                    raise ValueError('生成路径不合法')
                raw = p.read_bytes()
                sha = digest(raw)
                if not old or old[1]!=sha: valid_image(raw)
                end = p.stat()
                if (end.st_size,end.st_mtime_ns)!=(st.st_size,st.st_mtime_ns): raise ValueError('写入中')
                delay = 0 if p==edited or len(self.rows)<=12 else 30+hash(rid)%30
                self.valid[rid] = stamp,sha,time.monotonic()+delay
            path = str(p)
        else: self.valid.pop(rid,None)
        return dict(generated_path=path,available=bool(sha),sha256=sha,version=sha,status='generated' if sha else status(s),gen_retry_count=max(0,int(s.get('tries') or 0)-1))

    def scan(self):
        if not self.scan_lock.acquire(False): return
        try:
            if not self.rows:
                with self.lock: self.load_plan()
                if not self.rows: return
            try: files = {e.name:e for e in os.scandir(self.state) if e.name.endswith('.json')}
            except OSError: files = {}
            folders, updates = {}, {}
            for rid,(_,folder,_) in self.sources.items():
                if self.stop.is_set(): return
                try: s = self.snapshot(rid,files)
                except Exception: s = {'uncertain':True} if rid in self.dynamic else self.snapshots.get(rid,(None,{}))[1]
                try:
                    if folder not in folders:
                        folders[folder] = list(os.scandir(folder)) if folder.is_dir() and folder.resolve()==folder else []
                    updates[rid] = self.inspect_image(rid,s,folders[folder])
                except Exception:
                    updates[rid] = dict(status='uncertain',available=False,generated_path='',version='',sha256='')
            with self.lock:
                for rid, values in updates.items():
                    row = self.rows[rid]
                    if any(row[k]!=v for k,v in values.items()):
                        row.update(values)
                        self.dirty = True
                        self.bump()
                self.sync()
        finally: self.scan_lock.release()

    def run(self):
        while not self.stop.is_set():
            try: self.scan()
            except Exception: logging.exception('扫描失败，下轮重试')
            self.stop.wait(.75)

    def sync(self, rid: str | None=None, body: dict | None=None, initial=False):
        # 调用者持有线程锁；跨进程锁覆盖重新读取至提交、验证的整个区间。
        try:
            with self.ledger.lock():
                changed, dirty = self.ledger.reload(self.rows)
                if changed: self.bump()
                # 首次真实扫描前不可用 pending 回写覆盖已有图像状态。
                if initial and self.ledger.original is not None: return
                self.dirty |= dirty
                rows = self.rows.copy()
                if rid is not None:
                    old = rows[rid]
                    patch = body['patch']
                    if body['base_revision'] != old['revision']:
                        raise Problem(409,'记录已被修改，请核对两份内容。',item=old.copy(),patch=patch,scan_version=self.version)
                    new = dict(old,**patch)
                    flags = ('selected','regen','held')
                    if any(patch.get(k) for k in flags):
                        new.update({k: bool(patch.get(k)) for k in flags})
                    if old != new:
                        new.update(revision=old['revision']+1,updated_at=now())
                        rows[rid] = new
                if self.dirty or rid and rows[rid]!=self.rows[rid]:
                    self.ledger.commit(rows)
                    self.rows = rows
                    self.dirty = False
                    self.bump()
                snapshot = self.data/'reviews.json'
                if getattr(self,'exported',None)!=self.version or not snapshot.exists():
                    raw = json.dumps(list(self.rows.values()),ensure_ascii=False,indent=2).encode()
                    tmp = Ledger.stage(snapshot,raw)
                    try: os.replace(tmp,snapshot)
                    finally: tmp.unlink(missing_ok=True)
                    self.exported = self.version
                if self.error:
                    self.error = ''
                    self.bump()
        except Problem: raise
        except Exception as exc:
            locked = isinstance(exc,PermissionError) or getattr(exc,'winerror',None) in (32,33)
            msg = '台账被占用或正在更改，请保存关闭 Excel 后重试。' if locked else '台账读写失败，请检查磁盘、表格结构和备份后重试。'
            if msg != self.error:
                logging.exception(msg)
                self.error = msg
                self.bump()
            if rid: raise Problem(423 if locked else 503,msg,patch=body['patch']) from exc

    def response(self, rid=None, since=None) -> dict:
        with self.lock:
            out = dict(ok=True,scan_version=self.version,updated_at=self.updated,stats=stats(self.rows.values()),excel_error=self.error or self.plan_error)
            if rid is not None:
                if rid not in self.rows: raise Problem(404,'未知图位')
                out['item'] = self.rows[rid].copy()
            elif since == str(self.version): out['unchanged'] = True
            else: out['items'] = [r.copy() for r in self.rows.values()]
            return out

    def patch(self, rid: str, body: dict) -> dict:
        p = body.get('patch')
        if type(body.get('base_revision')) is not int or not isinstance(p,dict) or not p or set(p)-set(MANUAL): raise Problem(400,'需要版本号和合法的人工字段')
        for k,v in p.items():
            if k in ('selected','regen','held'):
                if type(v) is not bool: raise Problem(400,'标记必须为布尔值')
            elif not isinstance(v,str) or len(v)>4000 or re.search('[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]',v): raise Problem(400,'请输入不超过4000字的有效文本')
        if sum(bool(p.get(k)) for k in ('selected','regen','held'))>1: raise Problem(400,'选用、重生和暂放只能选一个')
        with self.lock:
            if rid not in self.rows: raise Problem(404,'未知图位')
            self.sync(rid,body)
            return self.response(rid)

    def generated(self, rid: str) -> Path | None:
        with self.lock:
            row = self.rows.get(rid)
            if not row or not row['available']: return None
            p = Path(row['generated_path'])
            ref, folder, prefix = self.sources[rid]
            if rid in self.dynamic:
                if not p.name.startswith(prefix) or p.suffix.lower()!='.png': return None
            elif p.name != prefix: return None
            if p.parent not in (folder,self.data/'精修'/rid/'generated') or p.resolve()!=p or not p.is_file() or (ref.exists() and p.samefile(ref)): return None
            return p

    def media(self,rid: str,kind: str,variant: str) -> tuple[bytes,str,str]:
        if kind not in ('generated','reference') or variant not in ('full','thumb'): raise Problem(400,'无效图片参数')
        item = self.response(rid)['item']
        gen = kind=='generated'
        p = self.generated(rid) if gen else self.sources[rid][0]
        if not p or p.resolve()!=p or not p.is_file(): raise Problem(404,'图像暂不可用')
        try:
            with self.media_locks[hash(p)%len(self.media_locks)]:
                raw = p.read_bytes()
                sha = digest(raw)
                if gen and sha!=item['version']: raise Problem(425,'图片更新中')
                if variant=='full': return raw, 'image/png' if gen else valid_image(raw,False),sha
                cache = self.data/'cache'/'thumbnails'/f'{rid}-{kind}-{sha}.png'
                if not cache.is_file():
                    if not gen: valid_image(raw,False)
                    with Image.open(io.BytesIO(raw)) as im:
                        im.thumbnail((520,520),Image.Resampling.LANCZOS)
                        stream = io.BytesIO()
                        im.convert('RGB').save(stream,'PNG')
                    tmp = Ledger.stage(cache,stream.getvalue())
                    try: os.replace(tmp,cache)
                    finally: tmp.unlink(missing_ok=True)
                return cache.read_bytes(),'image/png',sha+'-thumb'
        except Problem: raise
        except Exception as exc: raise Problem(425,'图片暂时无法读取，请稍后重试') from exc
