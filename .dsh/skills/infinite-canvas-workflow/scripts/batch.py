"""Local, single-writer batch runner. No network or model defaults."""
import copy
import hashlib
import json
import math
import sqlite3
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED
from contextlib import closing
from pathlib import Path, PureWindowsPath
from threading import Event


class RetryableError(Exception):
    """Provider confirmed that the request was not accepted or billed."""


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
        workers=1, retries=0, backoff=1, validate=None):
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
            if any(s not in ('done', 'queued', 'failed') for s in states.values()):
                return states

            stop = Event()

            def attempt(key):
                job, path = plan[key]
                for n in range(retries + 1):
                    if stop.is_set():
                        return 'queued'
                    try:
                        data = adapter(copy.deepcopy(job))
                    except RetryableError:
                        if n == retries or stop.wait(backoff * 2**n):
                            return 'failed'
                        continue
                    except BlockedError:
                        stop.set()
                        return 'blocked'
                    except Exception:
                        stop.set()
                        return 'unknown'
                    if not valid(job, data):
                        stop.set()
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
            queue = iter(k for k, (j, _) in plan.items() if states[k] != 'done'
                         and (pilot_passed is True or j['sku'] == pilot))
            pending = {}
            with ThreadPoolExecutor(max_workers=workers) as pool:
                while True:
                    while not stop.is_set() and len(pending) < workers:
                        key = next(queue, None)
                        if key is None:
                            break
                        save(key, 'running')  # commit before any remote side effect
                        pending[pool.submit(attempt, key)] = key
                    if not pending:
                        break
                    for future in wait(pending, return_when=FIRST_COMPLETED).done:
                        key = pending.pop(future)
                        try:
                            result = future.result()
                        except Exception:
                            stop.set()
                            result = 'unknown'
                        save(key, result)
            return states
