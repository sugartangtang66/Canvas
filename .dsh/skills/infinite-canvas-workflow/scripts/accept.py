"""Read-only image reconciliation for a frozen SKU/view manifest."""
import argparse
import hashlib
import json
from collections import defaultdict
from pathlib import Path, PureWindowsPath

from PIL import Image


def check(root, plan):
    root = root.resolve(strict=True)
    if not root.is_dir() or not isinstance(plan, list) or not plan:
        raise ValueError('Provide an output directory and nonempty manifest array')
    paths, slots, groups = set(), set(), defaultdict(list)
    rows = []
    for i, item in enumerate(plan):
        if not isinstance(item, dict) or not all(
                isinstance(item.get(k), str) and item[k].strip()
                for k in ('sku', 'view', 'path', 'format')):
            raise ValueError(f'Invalid manifest fields at index {i}')
        size = item.get('size')
        if not isinstance(size, list) or len(size) != 2 or not all(
                type(n) is int and n > 0 for n in size):
            raise ValueError(f'Invalid size at index {i}')
        rel = item['path']
        if PureWindowsPath(rel).anchor or ':' in rel or '..' in PureWindowsPath(rel).parts:
            raise ValueError(f'Unsafe path at index {i}')
        path = (root / rel).resolve()
        path.relative_to(root)
        slot = item['sku'], item['view']
        if path in paths or slot in slots:
            raise ValueError(f'Duplicate destination or SKU/view at index {i}')
        paths.add(path)
        slots.add(slot)
        row = dict(sku=slot[0], view=slot[1], path=rel, issues=[])
        rows.append(row)
        try:
            with Image.open(path) as image:
                image.verify()
            with Image.open(path) as image:
                image.load()
                row.update(size=list(image.size), format=image.format)
                if row['size'] != size or image.format != item['format'].upper():
                    row['issues'].append('spec')
                if getattr(image, 'n_frames', 1) != 1:
                    row['issues'].append('multi_frame')
                digest = hashlib.sha256(image.convert('RGBA').tobytes()).hexdigest()
                groups[image.size, digest].append(row)
        except FileNotFoundError:
            row['issues'].append('missing')
        except (OSError, ValueError, SyntaxError, EOFError, Image.DecompressionBombError) as exc:
            row['issues'].append('unreadable:' + type(exc).__name__)

    duplicates = []
    for group in groups.values():
        if len(group) > 1:
            duplicates.append([r['path'] for r in group])
            for r in group:
                r['issues'].append('duplicate')
    by_sku = defaultdict(list)
    for row in rows:
        by_sku[row['sku']].append(row)
    complete = [sku for sku, items in by_sku.items() if not any(r['issues'] for r in items)]
    return dict(expected=len(rows), passed=sum(not r['issues'] for r in rows),
                complete_skus=complete, duplicates=duplicates, rows=rows)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root', type=Path)
    parser.add_argument('manifest', type=Path)
    args = parser.parse_args()
    try:
        report = check(args.root, json.loads(args.manifest.read_text(encoding='utf-8-sig')))
    except (OSError, ValueError, RuntimeError) as error:
        parser.error(str(error))
    print(json.dumps(report))
    raise SystemExit(int(report['passed'] != report['expected']))
