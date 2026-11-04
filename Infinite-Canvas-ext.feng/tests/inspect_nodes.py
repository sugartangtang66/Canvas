import json

canvas_path = r"F:\代码&工具\Canvas\Infinite-Canvas\data\canvases\f0392861751d4eccacfb30944071dfb0.json"
with open(canvas_path, "r", encoding="utf-8") as f:
    data = json.load(f)

print("Canvas Name:", data.get("name"))
nodes = data.get("nodes", [])
connections = data.get("connections", [])

print(f"Total Nodes: {len(nodes)}, Total Connections: {len(connections)}")
for n in nodes:
    ntype = n.get("type")
    nid = n.get("id")
    nlabel = n.get("label") or n.get("name") or ntype
    print(f"\n--- Node: {nid} ({ntype}) ---")
    if ntype == "llm":
        print("  llmProvider:", n.get("llmProvider"))
        print("  model:", n.get("model"))
        print("  systemPrompt:", (n.get("systemPrompt") or "")[:60])
        print("  userInput:", (n.get("userInput") or "")[:60])
        print("  outputText:", (n.get("outputText") or "")[:60])
        print("  inputImages:", n.get("inputImages") or n.get("images"))
    elif ntype in ["generator", "comfy", "api", "image"]:
        print("  provider/api:", n.get("provider") or n.get("apiProvider") or n.get("api_provider"))
        print("  model:", n.get("model"))
        print("  prompt:", (n.get("prompt") or "")[:60])
        print("  images:", n.get("images"))
        print("  runStatus:", n.get("runStatus"))
        print("  runError:", n.get("runError"))

print("\nConnections:")
for c in connections:
    print(f"  {c.get('from')} -> {c.get('to')}")
