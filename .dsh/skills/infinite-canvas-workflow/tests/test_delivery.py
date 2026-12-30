"""Exercise the queue and image acceptance together without a model."""
import io
import sys
import tempfile
import unittest
from pathlib import Path
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from batch import run
from accept import check


class DeliveryTest(unittest.TestCase):
    def test_pilot_resume_and_reconcile(self):
        jobs = [dict(id=s, sku=s, output=s+'/front.png', refs=[s], prompt='front', model='offline')
                for s in ('red', 'blue')]
        plan = [dict(sku=j['sku'], view='front', path=j['output'], size=[8, 8], format='PNG') for j in jobs]
        calls = []

        def generate(job):
            calls.append(job['id'])
            buf = io.BytesIO()
            Image.new('RGB', (8, 8), job['sku']).save(buf, 'PNG')
            return buf.getvalue()

        def valid(job, data):
            with Image.open(io.BytesIO(data)) as im:
                im.load()
                return im.format == 'PNG' and im.size == (8, 8)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run(jobs, root, generate, approved=True, validate=valid)
            self.assertEqual(check(root, plan)['complete_skus'], ['red'])
            for _ in range(2):
                run(jobs, root, generate, approved=True, pilot_passed=True, validate=valid)
            self.assertEqual(calls, ['red', 'blue'])
            self.assertEqual(check(root, plan)['passed'], 2)
            (root / plan[1]['path']).write_bytes((root / plan[0]['path']).read_bytes())
            self.assertEqual(check(root, plan)['passed'], 0)
            self.assertEqual(run(jobs, root, None, validate=valid)['blue'], 'invalid')
