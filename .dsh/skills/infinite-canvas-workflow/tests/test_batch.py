"""Offline only: python -B tests/test_batch.py (from the skill directory)."""
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import batch


class BatchTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / 'outputs'
        self.root.mkdir()
        self.jobs = [dict(id=sku + '1', sku=sku, output=sku + '/1.png',
                          model='m', prompt='p', refs=['ref' + sku]) for sku in 'AB']
        self.adapter = Mock(side_effect=lambda job: job['id'].encode())

    def execute(self, **options):
        settings = dict(approved=True, pilot_passed=True, backoff=0,
                        validate=lambda job, data: data == job['id'].encode())
        settings.update(options)
        return batch.run(self.jobs, self.root, self.adapter, **settings)

    def test_preview_then_pilot_then_resume(self):
        self.assertEqual(self.execute(approved=False, pilot_passed=False),
                         {'A1': 'queued', 'B1': 'queued'})
        self.adapter.assert_not_called()
        self.assertEqual(self.execute(pilot_passed=False)['A1'], 'done')
        self.adapter.assert_called_once_with(self.jobs[0])
        self.assertEqual(self.execute(), {'A1': 'done', 'B1': 'done'})
        self.execute()
        self.assertEqual(self.adapter.call_count, 2)
        for job in self.jobs:
            self.assertEqual((self.root / job['output']).read_bytes(), job['id'].encode())

    def test_recover_then_missing_never_resubmits(self):
        self.jobs = self.jobs[:1]
        output = self.root / 'A/1.png'
        output.parent.mkdir()
        output.write_bytes(b'A1')
        self.assertEqual(self.execute()['A1'], 'done')
        output.rename(output.with_suffix('.held'))
        self.assertEqual(self.execute()['A1'], 'missing')
        self.adapter.assert_not_called()

    def test_uncertain_remote_result_is_not_retried(self):
        self.jobs = self.jobs[:1]
        self.adapter.side_effect = TimeoutError()
        for _ in range(2):
            self.assertEqual(self.execute(retries=2)['A1'], 'unknown')
        self.adapter.assert_called_once()

    def test_block_stops_next_submission(self):
        self.adapter.side_effect = batch.BlockedError('quota')
        self.assertEqual(self.execute(workers=1, retries=2)['A1'], 'blocked')
        self.adapter.assert_called_once()

    def test_default_six_retries_fixed_interval_and_budget_survives_resume(self):
        self.jobs = self.jobs[:1]
        self.adapter.side_effect = batch.RetryableError()
        with patch.object(batch, 'time') as clock:
            clock.time.return_value = 1000
            def advance(seconds):
                clock.time.return_value += seconds
            clock.sleep.side_effect = advance
            for _ in range(2):
                result = batch.run(self.jobs, self.root, self.adapter, approved=True)
                self.assertEqual(result['A1'], 'failed')
            self.assertEqual([c.args for c in clock.sleep.call_args_list], [(300,)] * 6)
            self.assertEqual(self.adapter.call_count, 7)

    def test_retry_deadline_survives_interruption_and_frees_slot(self):
        self.adapter.side_effect = [batch.RetryableError(), b'B1', b'A1']
        with patch.object(batch, 'time') as clock:
            clock.time.return_value = 1000
            clock.sleep.side_effect = InterruptedError()
            with self.assertRaises(InterruptedError):
                self.execute(workers=1, backoff=300)
            self.assertEqual(self.execute(approved=False), {'A1': 'retry', 'B1': 'done'})
            clock.time.return_value = 1100
            clock.sleep.side_effect = lambda seconds: setattr(clock.time, 'return_value', 1100 + seconds)
            self.assertEqual(self.execute(workers=1, backoff=300)['A1'], 'done')
            self.assertEqual([c.args for c in clock.sleep.call_args_list], [(300,), (200,)])
            self.assertEqual([c.args[0]['id'] for c in self.adapter.call_args_list], ['A1', 'B1', 'A1'])

    def test_default_five_retry_three_while_two_still_running(self):
        self.jobs = [dict(self.jobs[0], id=str(i), output=f'{i}.png') for i in range(5)]
        initial = threading.Barrier(5, timeout=4)
        recovered = threading.Barrier(5, timeout=4)
        counts = [0] * 5
        def work(job):
            i = int(job['id'])
            counts[i] += 1
            if counts[i] == 1:
                initial.wait()
                if i < 3:
                    raise batch.RetryableError()
            recovered.wait()
            return job['id'].encode()
        self.adapter.side_effect = work
        self.assertEqual(set(self.execute(backoff=0.01).values()), {'done'})
        self.assertEqual(counts, [2, 2, 2, 1, 1])

    def test_retry_budget(self):
        self.jobs = self.jobs[:1]
        self.adapter.side_effect = batch.RetryableError('not accepted')
        self.assertEqual(self.execute(retries=1)['A1'], 'failed')
        self.assertEqual(self.adapter.call_count, 2)

    def test_retry_then_success(self):
        self.jobs = self.jobs[:1]
        self.adapter.side_effect = [batch.RetryableError('not accepted'), b'A1']
        self.assertEqual(self.execute(retries=1)['A1'], 'done')
        self.assertEqual(self.adapter.call_count, 2)

    def test_invalid_job_list_fails_before_submission(self):
        first, second = self.jobs
        for patch in (dict(id='A1'), dict(output='A/1.png'), dict(output='../escape.png')):
            self.jobs = [first, dict(second, **patch)]
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                self.execute()
        self.adapter.assert_not_called()

    def test_frozen_prompt(self):
        self.execute(pilot_passed=False)
        self.jobs[0]['prompt'] = 'changed'
        with self.assertRaises(ValueError):
            self.execute()
        self.adapter.assert_called_once()

    def test_concurrent_run_refused_until_owner_finishes(self):
        self.jobs = self.jobs[:1]
        entered, release = threading.Event(), threading.Event()

        def wait_for_release(job):
            entered.set()
            if not release.wait(timeout=5):
                raise RuntimeError('test timed out waiting for owner')
            return job['id'].encode()

        self.adapter.side_effect = wait_for_release
        failures = []

        def owner():
            try:
                self.execute()
            except BaseException as exc:
                failures.append(exc)

        thread = threading.Thread(target=owner)
        thread.start()
        try:
            self.assertTrue(entered.wait(timeout=5), 'owner did not start')
            with self.assertRaisesRegex(RuntimeError, 'batch lock unavailable'):
                self.execute()
        finally:
            release.set()
            thread.join(timeout=5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(failures, [])
        self.assertEqual(self.execute()['A1'], 'done')
        self.adapter.assert_called_once()

    def test_worker_limit_and_all_complete(self):
        self.jobs = [dict(job, id=f'A{i}', output=f'A/{i}.png')
                     for i in range(4) for job in self.jobs[:1]]
        self.adapter.side_effect = None
        barrier = threading.Barrier(2, timeout=3)
        guard = threading.Lock()
        active = peak = 0

        def work(job):
            nonlocal active, peak
            with guard:
                active += 1
                peak = max(peak, active)
            try:
                barrier.wait()
                return job['id'].encode()
            finally:
                with guard:
                    active -= 1

        self.adapter.side_effect = work
        result = self.execute(workers=2)
        self.assertEqual(result, {job['id']: 'done' for job in self.jobs})
        self.assertEqual(peak, 2)
        self.assertEqual(self.adapter.call_count, 4)


if __name__ == '__main__':
    unittest.main()
