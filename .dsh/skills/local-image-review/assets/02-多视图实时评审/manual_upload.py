import io, os
from PIL import Image, ImageOps
from review_store import Problem, valid_image, digest
from excel_store import Ledger
from ps_bridge import _backup


def upload(store, rid, req):
    try:
        size = int(req.headers['Content-Length'])
        rev = int(req.headers['X-Revision'])
    except (ValueError, TypeError):
        raise Problem(400, '缺少图片长度或记录版本')
    if not 0 < size <= 64*1024**2:
        raise Problem(413, '请选择 64 MB 以内的图片')
    raw = req.rfile.read(size)
    try:
        with Image.open(io.BytesIO(raw), formats=['PNG','JPEG','WEBP']) as im:
            if len(raw)!=size or im.width*im.height>40000000 or getattr(im,'is_animated',False): raise ValueError()
            if im.format!='PNG':
                buf = io.BytesIO()
                ImageOps.exif_transpose(im).convert('RGBA').save(buf,'PNG')
                raw = buf.getvalue()
        valid_image(raw)
    except Exception as exc:
        raise Problem(400,'需要完整静态 PNG、JPEG 或 WebP，最多 4000 万像素') from exc
    with store.scan_lock, store.lock:
        row = store.response(rid)['item']
        src = store.generated(rid)
        expected = req.headers.get('X-Version')
        if not src or not row['held'] or row['revision']!=rev or row['version']!=expected:
            raise Problem(409,'请刷新后在暂放图位重新上传')
        dst = store.data/'精修'/rid/'generated'/src.name
        if dst.resolve()!=dst or (dst.exists() and dst!=src): raise Problem(409,'精修图有变化，请刷新')
        old = src.read_bytes()
        if digest(old)!=expected: raise Problem(409,'图片已变化，请刷新')
        if dst==src: _backup(dst,old)
        tmp = Ledger.stage(dst,raw)
        try:
            if src.read_bytes()!=old: raise Problem(409,'图片已变化，请刷新')
            if dst==src: os.replace(tmp,dst)
            else: os.rename(tmp,dst)
            try:
                if dst.read_bytes()!=raw: raise Problem(409,'回传校验失败')
                sha = digest(raw)
                store.sync(rid,dict(base_revision=rev,patch=dict(held=False,generated_path=str(dst),version=sha,sha256=sha)))
            except Exception:
                if dst.read_bytes()==raw:
                    if dst==src: os.replace(Ledger.stage(dst,old),dst)
                    else: dst.unlink()
                raise
            store.valid.pop(rid,None)
            return store.response(rid)
        finally:
            tmp.unlink(missing_ok=True)
