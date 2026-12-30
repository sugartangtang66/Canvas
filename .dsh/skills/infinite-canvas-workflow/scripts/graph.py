"""Read-only classic Infinite-Canvas structural report. No requests or file writes."""
import argparse
import json
import sys
from collections import Counter
from graphlib import CycleError, TopologicalSorter
from pathlib import Path


def inspect_graph(data, target=None):
    if not isinstance(data, dict):
        raise ValueError('expected a JSON object')
    canvas = data.get('canvas', data.get('workflow', data))
    if not isinstance(canvas, dict) or canvas.get('kind', 'classic') != 'classic':
        raise ValueError('expected a classic canvas')
    if canvas.get('deleted_at'):
        raise ValueError('canvas in trash')
    nodes, edges = canvas.get('nodes'), canvas.get('connections')
    if not isinstance(nodes, list) or not isinstance(edges, list):
        raise ValueError('expected nodes and connections arrays')
    index = {}
    errors = []
    for i, node in enumerate(nodes):
        if not isinstance(node, dict):
            raise ValueError(f'invalid node at {i}')
        key = node.get('id')
        if not isinstance(key, str) or not key.strip() or key in index:
            raise ValueError(f'missing or duplicate node id at {i}')
        if not isinstance(node.get('type'), str) or not node['type']:
            raise ValueError(f'missing node type at {i}')
        index[key] = node
    if target is not None and target not in index:
        raise ValueError('target not found')
    incoming = {key: [] for key in index}
    ids = set()
    for i, edge in enumerate(edges):
        if not isinstance(edge, dict):
            raise ValueError(f'invalid connection at {i}')
        a, b = edge.get('from'), edge.get('to')
        if not all(isinstance(k, str) and k in index for k in (a, b)):
            errors.append(f'dangling connection at {i}')
            continue
        if edge.get('id'):
            if not isinstance(edge['id'], str) or edge['id'] in ids:
                errors.append(f'invalid or duplicate connection id at {i}')
            else:
                ids.add(edge['id'])
        if a in incoming[b]:
            errors.append(f'duplicate connection at {i}')
        incoming[b].append(a)
    deps = {k: v.copy() for k, v in incoming.items()}
    for k, node in index.items():
        if node['type'] in ('group', 'promptGroup'):
            members = node.get('items', [])
            if not isinstance(members, list):
                raise ValueError(f'invalid group items: {k}')
            for member in members:
                if not isinstance(member, str) or member not in index:
                    errors.append(f'missing member in {k}')
                elif member in deps[k]:
                    errors.append(f'duplicate dependency in {k}')
                else:
                    deps[k].append(member)
    selected = set()
    stack = [target] if target else list(index)
    while stack:
        k = stack.pop()
        if k not in selected:
            selected.add(k)
            stack.extend(deps[k])
    try:
        order = [k for k in TopologicalSorter(deps).static_order() if k in selected]
    except CycleError:
        errors.append('cycle in graph or group membership')
        order = None
    rows = []
    for k, node in index.items():
        if k not in selected:
            continue
        row = dict(id=k, type=node['type'], incoming=incoming[k])
        if node['type'] in ('group', 'promptGroup'):
            row['items'] = node.get('items', [])
        if node['type'] == 'image':
            row['has_url'] = bool(node.get('url'))
        if node['type'] in ('generator', 'llm'):
            row['has_model'] = bool(node.get('model'))
        if node.get('_pending') or node.get('running') or node.get('jimengPending'):
            row['pending_hint'] = True
        rows.append(row)
    return dict(node_count=len(index), connection_count=len(edges),
                selected_types=dict(Counter(row['type'] for row in rows)),
                nodes=rows, dependency_order=order, errors=errors)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('path', help='canvas JSON file, or - for stdin')
    parser.add_argument('--target', help='show only this node and its dependencies')
    args = parser.parse_args()
    try:
        raw = sys.stdin.buffer.read() if args.path == '-' else Path(args.path).read_bytes()
        report = inspect_graph(json.loads(raw), args.target)
    except (OSError, ValueError, RecursionError) as exc:
        parser.error(str(exc))
    print(json.dumps(report, indent=2))
    return int(bool(report['errors']))


if __name__ == '__main__':
    sys.exit(main())
