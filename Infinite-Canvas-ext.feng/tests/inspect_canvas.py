import urllib.request, json

res = urllib.request.urlopen('http://127.0.0.1:3000/api/canvases/f0392861751d4eccacfb30944071dfb0')
data = json.loads(res.read())['canvas']
nodes = data.get('nodes', [])
connections = data.get('connections', [])

print(f"Total nodes: {len(nodes)}, connections: {len(connections)}")
for n in nodes:
    if n.get('type') in ['generator', 'llm', 'workflowRunner', 'comfy', 'video']:
        upstream = [c['from'] for c in connections if c['to'] == n['id']]
        downstream = [c['to'] for c in connections if c['from'] == n['id']]
        print(f"ID: {n['id']} | Type: {n.get('type')} | Upstream: {upstream} | Downstream: {downstream}")
