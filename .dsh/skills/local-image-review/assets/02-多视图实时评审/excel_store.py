"""独立工作簿：读盘合并、乐观锁、原子提交。"""
from __future__ import annotations
import hashlib, io, json, msvcrt, os, tempfile
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font, PatternFill
from openpyxl.worksheet.datavalidation import DataValidation

MANUAL = ('selected','regen','regen_reason','note','held')
HEAD = '记录ID 品牌 款式 款号/方案 视角 生成状态 生成图路径 原参考路径 图片指纹 选用 设置重新生成 重生原因 我的备注 创建时间 更新时间 记录版本 人工校验'.split()
HEAD.append('暂放（自行生成）')
STATUS = dict(generated='已出图', running='进行中', retry='重试', failed='失败', uncertain='待核实', queued='排队', pending='等待中')


def now() -> str:
    return datetime.now().isoformat(timespec='seconds')


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def fingerprint(row: dict) -> str:
    # 未暂放时沿用旧校验串，升级不会改变原记录版本。
    fields = MANUAL if row['held'] else MANUAL[:-1]
    return digest(json.dumps([row[k] for k in fields]).encode())


def stats(rows) -> dict:
    return dict(planned=len(rows), generated=sum(r['available'] for r in rows),
                selected=sum(r['selected'] for r in rows), regen=sum(r['regen'] for r in rows),
                reviewed=sum(bool(any(r[k] for k in MANUAL)) for r in rows),
                held=sum(r['held'] for r in rows))


def flag(v) -> bool:
    if v in (True, '是', '1','TRUE','√'): return True
    if v in (False,None,'否','0','FALSE',''): return False
    raise ValueError('选用或重生标记无效')


def metadata(row: dict) -> list:
    return [row[k] for k in ('record_id','brand','style','style_key','view')] + [STATUS[row['status']], row['generated_path'], row['ref_path'], row['version']]


class Ledger:
    def __init__(self, data: Path):
        data.mkdir(parents=True,exist_ok=True)
        self.path = data / '实时评审台账.xlsx'
        self.backup = data / '备份' / '实时评审台账-上一版.xlsx'
        self.original = None
        self.book = None
        self.indices = {}

    @contextmanager
    def lock(self):
        with self.path.with_suffix('.lock').open('a+b') as f:
            f.seek(0)
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
            yield

    def read(self) -> bytes | None:
        try: return self.path.read_bytes()
        except FileNotFoundError:
            if self.original is not None or self.backup.exists(): raise
            return None

    def parse(self, raw: bytes, rows: dict):
        wb = load_workbook(io.BytesIO(raw))
        ws = wb['评审记录']
        headers = [c.value for c in ws[1][:len(HEAD)]]
        legacy = headers == HEAD[:-1]
        if (not legacy and headers != HEAD) or not {'统计','使用说明'} <= set(wb.sheetnames):
            raise ValueError('台账结构已改变')
        result, indices, dirty = {}, {}, legacy
        for n, cells in enumerate(ws.iter_rows(min_row=2,max_col=len(HEAD)),2):
            vals = [c.value for c in cells]
            key = vals[0]
            if not any(vals): continue
            if key not in rows or key in indices or any(c.data_type in ('e','f') for c in cells[9:13]):
                raise ValueError('台账记录 ID 或数据异常')
            indices[key] = n
            a,b,c,d,created,updated,rev,check,held = vals[9:]
            entry = dict(selected=flag(a),regen=flag(b),regen_reason='' if c is None else str(c),note='' if d is None else str(d))
            entry['held'] = flag(held)
            if entry['selected'] + entry['regen'] + entry['held'] > 1 or type(rev) is not int or rev < 1:
                raise ValueError('选用、重生、暂放冲突，或版本无效')
            old = rows[key]
            changed = check != fingerprint(entry)
            if changed or (self.original and fingerprint(old) != fingerprint(entry)):
                rev = max(rev + int(changed), old['revision']+1)
                updated = now()
                dirty = True
            elif rev < old['revision']:
                rev = old['revision']
                dirty = True
            result[key] = dict(entry,created_at=str(created),updated_at=str(updated),revision=rev)
            dirty |= [v if v is not None else '' for v in vals[:9]] != metadata(old)
        if result.keys() != rows.keys(): raise ValueError('台账缺行')
        return wb, indices, result, dirty

    def reload(self, rows: dict) -> tuple[bool,bool]:
        raw = self.read()
        if raw == self.original: return False, raw is None or self.book['评审记录']['R1'].value is None
        wb, indices, result, dirty = self.parse(raw, rows)
        self.book, self.indices, self.original = wb, indices, raw
        for key, entry in result.items(): rows[key].update(entry)
        return True, dirty

    def create(self, rows: dict):
        wb = Workbook()
        ws = wb.active
        ws.title = '评审记录'
        ws.append(HEAD)
        ws.freeze_panes = 'F2'
        ws.auto_filter.ref = f'A1:P{len(rows)+1}'
        for col,width in zip('ABCDEFGHIJKLMNOPQ',[12,22,16,36,24,14,48,48,24,12,20,38,48,24,24,14,12]):
            ws.column_dimensions[col].width = width
        ws.column_dimensions['Q'].hidden = True
        dv = DataValidation(type='list',formula1='"是,否"',showErrorMessage=True)
        ws.add_data_validation(dv)
        dv.add(f'J2:K{len(rows)+1}')
        wb.create_sheet('统计').append(['指标','数量'])
        help_sheet = wb.create_sheet('使用说明')
        for line in ['多视图实时评审台 · 独立记录','仅编辑 J–M 列；选用和重生用是/否，不可同时为是。','备注与原因用纯文本，不填公式。请勿改记录 ID、增删行或单独排序某列。','保存并关闭 Excel 后网页自动同步。已评审指有标记、原因或备注的记录。','恢复：退出服务，保留故障文件，将备份目录的上一版复制到原位置并改回原名。']:
            help_sheet.append([line])
        help_sheet.column_dimensions['A'].width = 100
        for sheet in wb:
            sheet.column_dimensions['A'].width = max(18,sheet.column_dimensions['A'].width)
            for cell in sheet[1]:
                cell.font = Font(color='FFFFFF',bold=True)
                cell.fill = PatternFill('solid',fgColor='167466' if cell.column in range(10,14) else '20344A')
        self.indices = {key:n for n,key in enumerate(rows,2)}
        return wb

    @staticmethod
    def stage(path: Path, raw: bytes) -> Path:
        path.parent.mkdir(parents=True,exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent,delete=False,suffix='.tmp') as f:
            try:
                f.write(raw)
                f.flush()
                os.fsync(f.fileno())
            except Exception:
                f.close()
                Path(f.name).unlink(missing_ok=True)
                raise
            return Path(f.name)

    def commit(self, rows: dict):
        wb = self.book or self.create(rows)
        ws = wb['评审记录']
        if ws['R1'].value is None or not ws.column_dimensions.get('R'):
            ws['R1'] = HEAD[-1]
            ws['R1'].font = Font(color='FFFFFF',bold=True)
            ws['R1'].fill = PatternFill('solid',fgColor='644196')
            ws.column_dimensions['R'].width = 24
            ws.auto_filter.ref = f'A1:R{len(rows)+1}'
            dv = DataValidation(type='list',formula1='"是,否"',showErrorMessage=True)
            ws.add_data_validation(dv)
            dv.add(f'R2:R{len(rows)+1}')
            wb['使用说明']['A2'] = '仅编辑 J–M 和 R 列；选用、重生、暂放用是/否，最多一项为是。'
        for key,r in rows.items():
            if r['selected'] + r['regen'] + r['held'] > 1: raise ValueError('评审标记冲突')
            values = metadata(r) + ['是' if r[k] else '否' for k in MANUAL[:2]] + [r[k] for k in ('regen_reason','note','created_at','updated_at','revision')] + [fingerprint(r)]
            values.append('是' if r['held'] else '否')
            for j,v in enumerate(values,1):
                cell = ws.cell(self.indices[key],j)
                cell.value = v
                if isinstance(v,str): cell.data_type = 's'
        summary = wb['统计']
        for i,(title,value) in enumerate(zip(('总计划','已出图','选用','待重新生成','已评审','暂放'),stats(rows.values()).values()),2):
            summary.cell(i,1,title)
            summary.cell(i,2,value)
        stream = io.BytesIO()
        wb.save(stream)
        raw = stream.getvalue()
        tmp = self.stage(self.path,raw)
        try:
            if self.original is not None:
                bak = self.stage(self.backup,self.original)
                try: os.replace(bak,self.backup)
                finally: bak.unlink(missing_ok=True)
            if self.read() != self.original: raise PermissionError('Excel 已在保存期间发生变化')
            os.replace(tmp,self.path)
            actual = self.path.read_bytes()
            if actual != raw: raise PermissionError('回读期间发生变化')
            # 回读实际工作簿，不能仅以 replace 成功视为已保存。
            self.book, self.indices, result, _ = self.parse(actual,rows)
            for key,r in result.items():
                if fingerprint(r) != fingerprint(rows[key]): raise ValueError('回读不一致')
            self.original = actual
            for key,r in result.items(): rows[key].update(r)
        finally:
            tmp.unlink(missing_ok=True)
