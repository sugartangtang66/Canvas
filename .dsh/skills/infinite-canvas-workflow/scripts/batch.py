"""Local, single-writer batch runner. No network or model defaults."""
import copy
import hashlib
import json
import math
import sqlite3
import time
from collections import deque
from heapq import heappop, heappush
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED
from contextlib import closing
from pathlib import Path, PureWindowsPath
from threading import Event


class RetryableError(Exception):
    """Confirmed transient failure, no pending result; retry is authorized."""


class BlockedError(Exception):
    """Stop new submissions: permission, policy, quota or rate limit."""


def _plan(jobs, root):
    plan, names = {}, set()
    for job in copy.deepcopy(list(jobs)):
        if not isinstance(job, dict) or any(
            not isinstance(job.get(k), str) or not job[k].strip()
            for k in ('id', 'sku', 'output', 'model', 'prompt')
        ):
            raise ValueError('missing id/sku/output/model/prompt')
        if not isinstance(job.get('refs'), list) or not job['refs'] or not all(
            isinstance(ref, str) and ref.strip() for ref in job['refs']
        ):
            raise ValueError('ordered product references required')
        key = job['id']
        rel = PureWindowsPath(job['output'])
        if rel.anchor or not rel.parts or any(
            p.startswith('.') or p.endswith((' ', '.')) or ':' in p
            or PureWindowsPath(p).is_reserved() for p in rel.parts
        ):
            raise ValueError('unsafe output')
        path = root.joinpath(*rel.parts)
        if path.resolve() != path or path.is_symlink():
            raise ValueError('redirected output')
        name = rel.as_posix().casefold()
        if key in plan or name in names:
            raise ValueError('duplicate id or output')
        names.add(name)
        plan[key] = (job, path)
    for name in names:
        if any(p.as_posix() in names for p in PureWindowsPath(name).parents):
            raise ValueError('output directory collision')
    frozen = json.dumps([j for j, _ in plan.values()], sort_keys=True, allow_nan=False)
    return plan, hashlib.sha256(frozen.encode()).hexdigest()


def run(jobs, root, adapter, *, approved=False, pilot_passed=False,
        workers=5, retries=6, backoff=300, validate=None):
    """Return id -> status. Explicit approval is needed even to write a ledger."""
    if type(workers) is not int or workers < 1 or type(retries) is not int or retries < 0:
        raise ValueError('invalid workers or retries')
    if not math.isfinite(backoff) or backoff < 0:
        raise ValueError('invalid backoff')
    root = Path(root).resolve()
    plan, fingerprint = _plan(jobs, root)
    if not plan:
        return {}
    ledger, lock = root / '.batch.sqlite', root / '.batch.lock'
    if ledger.is_symlink() or lock.is_symlink():
        raise ValueError('redirected state file')

    def valid(job, data):
        return isinstance(data, bytes) and bool(data) and (
            validate is None or validate(copy.deepcopy(job), data))

    def reconcile(db):
        rows = {}
        if db is not None:
            if db.execute('SELECT fingerprint FROM manifest').fetchall() != [(fingerprint,)]:
                raise ValueError('plan changed; reconcile original batch first')
            rows = {k: (s, h) for k, s, h in db.execute('SELECT id,status,digest FROM tasks')}
        states, hashes = {}, {}
        for key, (job, path) in plan.items():
            state, digest = rows.get(key, ('queued', None))
            if path.exists():
                data = path.read_bytes()
                observed = hashlib.sha256(data).hexdigest()
                if valid(job, data) and digest in (None, observed):
                    state, digest = 'done', observed
                else:
                    state = 'invalid'
            elif state == 'running':
                state = 'unknown'
            elif state == 'done':
                state = 'missing'
            states[key], hashes[key] = state, digest
        return states, hashes

    if approved is not True:
        if not ledger.exists():
            return reconcile(None)[0]
        with closing(sqlite3.connect(ledger.as_uri() + '?mode=ro', uri=True)) as db:
            return reconcile(db)[0]

    root.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(lock, timeout=0)) as guard:
        try:
            guard.execute('BEGIN IMMEDIATE')  # released by OS on process death
        except sqlite3.OperationalError as exc:
            raise RuntimeError('batch lock unavailable') from exc
        fresh = not ledger.exists()
        with closing(sqlite3.connect(ledger, isolation_level=None)) as db:
            if fresh:
                db.execute('CREATE TABLE manifest(fingerprint TEXT)')
                db.execute('INSERT INTO manifest VALUES (?)', (fingerprint,))
                db.execute('CREATE TABLE tasks(id TEXT PRIMARY KEY,status TEXT,digest TEXT)')
            states, hashes = reconcile(db)

            def save(key, state):
                db.execute('INSERT OR REPLACE INTO tasks VALUES (?,?,?)', (key, state, hashes[key]))
                states[key] = state

            for key, state in states.items():
                save(key, state)
            if any(s not in ('done', 'queued', 'retry', 'failed') for s in states.values()):
                return states

            db.execute('CREATE TABLE IF NOT EXISTS delays(id TEXT PRIMARY KEY, failures INTEGER, due REAL)')
            delays = {k: (n, due) for k, n, due in db.execute('SELECT id, failures, due FROM delays')}
            stop = Event()

            def attempt(key):
                job, path = plan[key]
                if stop.is_set():
                    return 'retry' if key in delays else 'queued'
                try:
                    data = adapter(copy.deepcopy(job))
                except RetryableError:
                    return 'retryable'
                except BlockedError:
                    stop.set()
                    return 'blocked'
                except Exception:
                    stop.set()
                    return 'unknown'
                if not valid(job, data):
                    return 'invalid'
                path.parent.mkdir(parents=True, exist_ok=True)
                if path.resolve() != path:
                    raise ValueError('output redirected during run')
                with path.open('xb') as out:
                    out.write(data)
                if path.read_bytes() != data:
                    raise IOError('output verification failed')
                hashes[key] = hashlib.sha256(data).hexdigest()
                return 'done'

            pilot = next(iter(plan.values()))[0]['sku']
            queue, delayed = deque(), []
            for key, (job, _) in plan.items():
                if pilot_passed is not True and job['sku'] != pilot:
                    continue
                if states[key] == 'queued':
                    queue.append(key)
                elif states[key] == 'retry':
                    failures, due = delays[key]
                    if failures <= retries:
                        heappush(delayed, (due, key))
                    else:
                        save(key, 'failed')
            pending = {}
            with ThreadPoolExecutor(max_workers=workers) as pool:
                while True:
                    while not stop.is_set() and len(pending) < workers:
                        if delayed and delayed[0][0] <= time.time():
                            _, key = heappop(delayed)
                        elif queue:
                            key = queue.popleft()
                        else:
                            break
                        save(key, 'running')  # commit before any remote side effect
                        pending[pool.submit(attempt, key)] = key
                    timeout = None
                    if delayed and not stop.is_set() and len(pending) < workers:
                        timeout = max(0, delayed[0][0] - time.time())
                    if not pending:
                        if timeout is None:
                            break
                        time.sleep(timeout)
                        continue
                    for future in wait(pending, timeout=timeout, return_when=FIRST_COMPLETED).done:
                        key = pending.pop(future)
                        try:
                            result = future.result()
                        except Exception:
                            stop.set()
                            result = 'unknown'
                        if result == 'retryable':
                            failures = delays.get(key, (0, None))[0] + 1
                            due = time.time() + backoff
                            delays[key] = failures, due
                            result = 'failed' if failures > retries else 'retry'
                            # Commit the deadline and consumed budget together, across restarts.
                            db.execute('BEGIN IMMEDIATE')
                            db.execute('INSERT OR REPLACE INTO delays VALUES (?,?,?)', (key, failures, due))
                            save(key, result)
                            db.commit()
                            if result == 'retry':
                                heappush(delayed, (due, key))
                        else:
                            save(key, result)
            return states
