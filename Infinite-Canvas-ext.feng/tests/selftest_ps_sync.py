"""ps-sync「同步回画布」自测（章 1）。

不启动 Photoshop、不触发任何付费 API、不弹 GUI。覆盖：
  1) 本机路径白名单：相对路径 / 任意目录 / 上跳 / 非图片 / 空文件 / 超大 / 目录
     → 全部拒绝；data/ps-open 目录内文件与「任务记录路径」→ 通过
  2) 服务层同步：image 节点 node.url、output 节点 images[].url、generator 节点
     generatedOutputs[] 替换；其它字段保留；落盘到画布可访问存储目录
  3) 幂等：同来源重复提交不重复复制/写盘；PS 另存（mtime 变化）后正常产生新版本
  4) 上传分支：浏览器选择的图片文件（multipart）同步；非图片 / 超限被拒绝
  5) HTTP 接口：POST /api/custom/feng/ps-sync（multipart + /local-path JSON）、
     GET /records、GET /status，以及各类错误码映射
  6) 无 watcher：服务源码里没有文件监听/常驻线程

用法（官方内置解释器）：
    Infinite-Canvas\\python\\python.exe Infinite-Canvas-ext.feng\\tests\\selftest_ps_sync.py
"""
from __future__ import annotations

import glob
import io
import os
import sys
import time
import uuid

TEST_DIR = os.path.dirname(os.path.abspath(__file__))
EXT_DIR = os.path.abspath(os.path.join(TEST_DIR, ".."))
APP_DIR = os.path.abspath(os.path.join(EXT_DIR, "..", "Infinite-Canvas"))
for _p in (EXT_DIR, APP_DIR):
    if _p not in sys.path:
        sys.path.insert(0, _p)
os.chdir(APP_DIR)

import main as upstream  # noqa: E402
from feng_services import ps_open_service, ps_sync_service  # noqa: E402
from feng_routers.ps_open_ext import router as open_router  # noqa: E402
from feng_routers.ps_sync_ext import router as sync_router  # noqa: E402

PASS = 0
FAIL = 0

TEST_CANVAS_ID = "fengsynctest" + uuid.uuid4().hex[:8]
TEST_NODE_IMAGE = "img_sync_" + uuid.uuid4().hex[:6]
TEST_NODE_OUTPUT = "out_sync_" + uuid.uuid4().hex[:6]
TEST_NODE_GEN = "gen_sync_" + uuid.uuid4().hex[:6]

OLD_IMAGE_URL = "/assets/input/ai_ref_sync_selftest.png"
OLD_OUTPUT_URL = "/assets/output/online_sync_selftest.png"
OLD_GEN_URL = "/assets/output/online_sync_selftest_gen.png"
UNTOUCHED_URL = "/assets/output/online_sync_untouched.png"

_created_files: list[str] = []


def check(label, condition, extra=""):
    global PASS, FAIL
    if condition:
        PASS += 1
        print(f"  [PASS] {label}")
    else:
        FAIL += 1
        print(f"  [FAIL] {label} {extra}")


def make_png(path, size=(80, 60), color=(30, 120, 200)):
    from PIL import Image

    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    Image.new("RGB", size, color).save(path, format="PNG")
    if path not in _created_files:
        _created_files.append(path)
    return path


def png_bytes(size=(40, 30), color=(10, 200, 90)):
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="PNG")
    return buf.getvalue()


def sync_files() -> list[str]:
    pattern = os.path.join(ps_sync_service.canvas_storage_dir(), ps_sync_service.FILE_PREFIX + "*")
    return sorted(glob.glob(pattern))


def storage_file_exists(url: str) -> bool:
    name = str(url or "").rsplit("/", 1)[-1]
    return bool(name) and os.path.isfile(os.path.join(ps_sync_service.canvas_storage_dir(), name))


def open_dir_files() -> list[str]:
    return sorted(glob.glob(os.path.join(ps_open_service.open_dir(), "*")))


# --------------------------------------------------------------------------- #
def make_test_canvas():
    now = int(time.time() * 1000)
    canvas = {
        "id": TEST_CANVAS_ID,
        "title": "feng sync selftest",
        "icon": "🧩",
        "kind": "classic",
        "owner": "",
        "color": "",
        "created_at": now,
        "updated_at": now,
        "nodes": [
            {
                "id": TEST_NODE_IMAGE,
                "type": "image",
                "x": 0,
                "y": 0,
                "url": OLD_IMAGE_URL,
                "name": "selftest-original.png",
                "mediaKind": "image",
                "images": [],
            },
            {
                "id": TEST_NODE_OUTPUT,
                "type": "output",
                "x": 200,
                "y": 0,
                "images": [
                    {"url": OLD_OUTPUT_URL, "viewed": False, "runMs": 1000},
                    {"url": UNTOUCHED_URL, "viewed": True, "runMs": 2000},
                ],
            },
            {
                "id": TEST_NODE_GEN,
                "type": "generator",
                "x": 400,
                "y": 0,
                "model": "selftest-model",
                "generatedOutputs": [OLD_GEN_URL, UNTOUCHED_URL],
                "images": [],
            },
        ],
        "connections": [],
        "viewport": {"x": 0, "y": 0, "scale": 1},
        "logs": [],
        "settings": {},
    }
    upstream.save_canvas(canvas)
    return canvas


def load_test_node(node_id: str):
    canvas = upstream.load_canvas(TEST_CANVAS_ID)
    for node in canvas.get("nodes") or []:
        if node.get("id") == node_id:
            return node
    return None


# --------------------------------------------------------------------------- #
def test_path_whitelist():
    print("\n[1] 本机路径白名单安全校验")
    ps_open_service._ensure_open_dir()
    inside = make_png(os.path.join(ps_open_service.open_dir(), f"selftest_sync_{uuid.uuid4().hex[:6]}.png"))
    outside = make_png(os.path.join(APP_DIR, "assets", "input", f"selftest_sync_out_{uuid.uuid4().hex[:6]}.png"))

    source, err = ps_sync_service._resolve_local_source(inside, TEST_CANVAS_ID, TEST_NODE_IMAGE)
    check("data/ps-open 目录内图片通过", bool(source) and not err, err)
    check("返回图片扩展名与尺寸信息", source.get("ext") == ".png" and source.get("bytes") > 0, source)

    source, err = ps_sync_service._resolve_local_source(outside, TEST_CANVAS_ID, TEST_NODE_IMAGE)
    check("未记录的任意路径被拒绝", not source and bool(err), err)

    source, err = ps_sync_service._resolve_local_source("relative.png", TEST_CANVAS_ID, TEST_NODE_IMAGE)
    check("相对路径被拒绝", not source and bool(err), err)

    source, err = ps_sync_service._resolve_local_source(
        os.path.join(ps_open_service.open_dir(), "..", "ps_open_config.json"), TEST_CANVAS_ID, ""
    )
    check("上跳目录被拒绝", not source and bool(err), err)

    with open(os.path.join(ps_open_service.open_dir(), "not_an_image.txt"), "w", encoding="utf-8") as fh:
        fh.write("hello")
    _created_files.append(os.path.join(ps_open_service.open_dir(), "not_an_image.txt"))
    source, err = ps_sync_service._resolve_local_source(
        os.path.join(ps_open_service.open_dir(), "not_an_image.txt"), TEST_CANVAS_ID, ""
    )
    check("非图片扩展名被拒绝", not source and bool(err), err)

    fake = os.path.join(ps_open_service.open_dir(), f"fake_{uuid.uuid4().hex[:6]}.png")
    with open(fake, "wb") as fh:
        fh.write(b"not really an image")
    _created_files.append(fake)
    source, err = ps_sync_service._resolve_local_source(fake, TEST_CANVAS_ID, "")
    check("伪装扩展名（文件头校验）被拒绝", not source and bool(err), err)

    empty = os.path.join(ps_open_service.open_dir(), f"empty_{uuid.uuid4().hex[:6]}.png")
    open(empty, "wb").close()
    _created_files.append(empty)
    source, err = ps_sync_service._resolve_local_source(empty, TEST_CANVAS_ID, "")
    check("空文件被拒绝", not source and bool(err), err)

    original_max = ps_open_service.MAX_BYTES
    try:
        ps_open_service.MAX_BYTES = 10
        source, err = ps_sync_service._resolve_local_source(inside, TEST_CANVAS_ID, "")
        check("超过大小上限被拒绝", not source and bool(err), err)
    finally:
        ps_open_service.MAX_BYTES = original_max

    source, err = ps_sync_service._resolve_local_source(ps_open_service.open_dir(), TEST_CANVAS_ID, "")
    check("目录本身被拒绝", not source and bool(err), err)

    # 「当前任务记录路径」也算白名单（recorded → 允许）
    ps_open_service._persist_record({
        "at_ms": int(time.time() * 1000),
        "canvas_id": TEST_CANVAS_ID,
        "node_id": TEST_NODE_IMAGE,
        "local_path": outside,
        "file": outside,
        "name": os.path.basename(outside),
        "bytes": os.path.getsize(outside),
        "source": "selftest",
        "url": OLD_IMAGE_URL,
    })
    source, err = ps_sync_service._resolve_local_source(outside, TEST_CANVAS_ID, TEST_NODE_IMAGE)
    check("任务记录里的路径通过白名单", bool(source) and not err, err)
    record = ps_open_service.find_record(TEST_CANVAS_ID, TEST_NODE_IMAGE)
    check("ps-open 记录可反查（含 local_path）",
          bool(record) and record.get("local_path") == outside, record)


def test_service_local_path_sync():
    print("\n[2] 服务层：本机路径同步（替换节点里的旧地址）")
    src = make_png(os.path.join(ps_open_service.open_dir(), f"selftest_sync_{uuid.uuid4().hex[:6]}.png"))
    before = len(sync_files())

    result = ps_sync_service.sync_to_canvas(
        TEST_CANVAS_ID, TEST_NODE_IMAGE, old_url=OLD_IMAGE_URL, local_path=src
    )
    check("image 节点同步成功", result.get("ok") is True, result)
    check("替换到新地址", str(result.get("url", "")).startswith("/assets/input/"), result.get("url"))
    check("返回替换处数 = 1", result.get("replaced") == 1, result)
    check("新文件落在画布可访问存储目录", storage_file_exists(result.get("url")), result.get("url"))
    check("只新增 1 个同步文件", len(sync_files()) == before + 1, f"{before} -> {len(sync_files())}")

    node = load_test_node(TEST_NODE_IMAGE)
    check("画布 JSON 已更新 node.url", node.get("url") == result.get("url"), node.get("url"))
    check("补齐 mediaKind", node.get("mediaKind") == "image", node.get("mediaKind"))
    check("写入图片尺寸字段", int(node.get("natural_w") or 0) > 0 and int(node.get("natural_h") or 0) > 0,
          (node.get("natural_w"), node.get("natural_h")))
    check("写入 psSync 溯源标记", isinstance(node.get("psSync"), dict) and node["psSync"].get("url") == result.get("url"),
          node.get("psSync"))

    # 幂等：同来源再点一次
    count_before = len(sync_files())
    again = ps_sync_service.sync_to_canvas(
        TEST_CANVAS_ID, TEST_NODE_IMAGE, old_url=result.get("url"), local_path=src
    )
    check("重复点击幂等（idempotent=True）", again.get("ok") is True and again.get("idempotent") is True, again)
    check("幂等不重复复制文件", len(sync_files()) == count_before, f"{count_before} -> {len(sync_files())}")
    check("幂等返回同一个地址", again.get("url") == result.get("url"), again)

    # 模拟 PS 再保存一次（内容/mtime 变化）→ 产生新版本
    time.sleep(0.01)
    make_png(src, size=(90, 70), color=(200, 80, 30))
    fresh = ps_sync_service.sync_to_canvas(
        TEST_CANVAS_ID, TEST_NODE_IMAGE, old_url=result.get("url"), local_path=src
    )
    check("PS 重新保存后产生新版本", fresh.get("ok") is True and fresh.get("idempotent") is False, fresh)
    check("新版本地址不同于旧版本", fresh.get("url") != result.get("url"), fresh.get("url"))
    check("旧版本文件仍保留（画布可继续引用）", storage_file_exists(result.get("url")), result.get("url"))

    # output 节点：只替换命中的那一条，其余保留
    out_src = make_png(os.path.join(ps_open_service.open_dir(), f"selftest_out_{uuid.uuid4().hex[:6]}.png"))
    out_result = ps_sync_service.sync_to_canvas(
        TEST_CANVAS_ID, TEST_NODE_OUTPUT, old_url=OLD_OUTPUT_URL, local_path=out_src
    )
    check("output 节点同步成功", out_result.get("ok") is True, out_result)
    out_node = load_test_node(TEST_NODE_OUTPUT) or {}
    images = out_node.get("images") or []
    check("命中的图片条目被替换",
          len(images) == 2 and images[0].get("url") == out_result.get("url"), images)
    check("未命中的条目保持原样", images[1].get("url") == UNTOUCHED_URL, images)
    check("条目其它字段保留", images[0].get("runMs") == 1000 and images[0].get("viewed") is False, images[0])

    # generator 节点：generatedOutputs 列表
    gen_src = make_png(os.path.join(ps_open_service.open_dir(), f"selftest_gen_{uuid.uuid4().hex[:6]}.png"))
    gen_result = ps_sync_service.sync_to_canvas(
        TEST_CANVAS_ID, TEST_NODE_GEN, old_url=OLD_GEN_URL, local_path=gen_src
    )
    check("generator 节点同步成功", gen_result.get("ok") is True, gen_result)
    gen_node = load_test_node(TEST_NODE_GEN) or {}
    outputs = gen_node.get("generatedOutputs") or []
    check("generatedOutputs 里命中的地址被替换",
          outputs[0] == gen_result.get("url"), outputs)
    check("generatedOutputs 其它项保持原样", outputs[1] == UNTOUCHED_URL, outputs)

    # oldUrl 不匹配 → 不写画布、不留垃圾文件
    count_before = len(sync_files())
    bad_src = make_png(os.path.join(ps_open_service.open_dir(), f"selftest_bad_{uuid.uuid4().hex[:6]}.png"))
    bad = ps_sync_service.sync_to_canvas(
        TEST_CANVAS_ID, TEST_NODE_OUTPUT, old_url="/assets/output/does-not-exist.png", local_path=bad_src
    )
    check("oldUrl 不匹配 → no_target_url", bad.get("ok") is False and bad.get("code") == "no_target_url", bad)
    check("失败时不留下垃圾文件", len(sync_files()) == count_before, f"{count_before} -> {len(sync_files())}")

    # 错误码
    missing = ps_sync_service.sync_to_canvas(TEST_CANVAS_ID, TEST_NODE_IMAGE, old_url="")
    check("缺来源 → missing_source", missing.get("code") == "missing_source", missing)
    bad_canvas = ps_sync_service.sync_to_canvas("../../etc/passwd", TEST_NODE_IMAGE, local_path=src)
    check("非法画布 ID → invalid_canvas", bad_canvas.get("code") == "invalid_canvas", bad_canvas)
    not_found = ps_sync_service.sync_to_canvas("nosuchcanvas1234", TEST_NODE_IMAGE, local_path=src)
    check("画布不存在 → canvas_not_found", not_found.get("code") == "canvas_not_found", not_found)
    bad_node = ps_sync_service.sync_to_canvas(TEST_CANVAS_ID, "nosuchnode", local_path=src)
    check("节点不存在 → node_not_found", bad_node.get("code") == "node_not_found", bad_node)
    arbitrary = ps_sync_service.sync_to_canvas(
        TEST_CANVAS_ID, TEST_NODE_IMAGE, old_url="x", local_path=os.path.join(APP_DIR, "main.py")
    )
    check("任意路径 → path_rejected", arbitrary.get("code") == "path_rejected", arbitrary)


def test_upload_sync():
    print("\n[3] 上传分支：浏览器选择的图片文件")
    data = png_bytes()
    result = ps_sync_service.sync_to_canvas(
        TEST_CANVAS_ID, TEST_NODE_IMAGE,
        old_url=load_test_node(TEST_NODE_IMAGE).get("url"),
        upload={"data": data, "filename": "photoshop-saved.png", "content_type": "image/png"},
    )
    check("上传同步成功", result.get("ok") is True, result)
    check("上传来源标记为 upload", result.get("source") == "upload", result)
    check("上传文件落盘到画布存储目录", storage_file_exists(result.get("url")), result.get("url"))

    repeat = ps_sync_service.sync_to_canvas(
        TEST_CANVAS_ID, TEST_NODE_IMAGE, old_url=result.get("url"),
        upload={"data": data, "filename": "photoshop-saved.png", "content_type": "image/png"},
    )
    check("相同内容上传幂等", repeat.get("ok") is True and repeat.get("idempotent") is True, repeat)

    not_image = ps_sync_service.sync_to_canvas(
        TEST_CANVAS_ID, TEST_NODE_IMAGE, old_url=result.get("url"),
        upload={"data": b"this is not an image at all", "filename": "evil.png", "content_type": "image/png"},
    )
    check("非图片字节被拒绝", not_image.get("ok") is False and not_image.get("code") == "invalid_source", not_image)

    original_max = ps_open_service.MAX_BYTES
    try:
        ps_open_service.MAX_BYTES = 100
        too_big = ps_sync_service.sync_to_canvas(
            TEST_CANVAS_ID, TEST_NODE_IMAGE, old_url=result.get("url"),
            upload={"data": png_bytes((200, 200)), "filename": "big.png", "content_type": "image/png"},
        )
        check("超过大小上限的上传被拒绝",
              too_big.get("ok") is False and too_big.get("code") == "invalid_source", too_big)
    finally:
        ps_open_service.MAX_BYTES = original_max


def test_http_endpoints():
    print("\n[4] HTTP 接口")
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(sync_router)
    app.include_router(open_router)
    client = TestClient(app)

    # 4.1 multipart：本机路径
    src = make_png(os.path.join(ps_open_service.open_dir(), f"selftest_http_{uuid.uuid4().hex[:6]}.png"))
    node = load_test_node(TEST_NODE_IMAGE) or {}
    resp = client.post("/api/custom/feng/ps-sync", data={
        "canvasId": TEST_CANVAS_ID,
        "nodeId": TEST_NODE_IMAGE,
        "oldUrl": str(node.get("url") or ""),
        "localPath": src,
    })
    body = resp.json()
    check("POST multipart(localPath) → 200", resp.status_code == 200 and body.get("ok") is True, body)
    check("返回新地址可访问", storage_file_exists(body.get("url")), body)

    # 4.2 multipart：浏览器上传文件（路径不可用时的主链路）
    old_url = str(body.get("url") or "")
    payload = png_bytes((60, 60), (250, 250, 10))
    resp = client.post(
        "/api/custom/feng/ps-sync",
        data={"canvasId": TEST_CANVAS_ID, "nodeId": TEST_NODE_IMAGE, "oldUrl": old_url},
        files={"file": ("ps-saved.png", payload, "image/png")},
    )
    body2 = resp.json()
    check("POST multipart(file) → 200", resp.status_code == 200 and body2.get("ok") is True, body2)
    check("上传结果写入节点", (load_test_node(TEST_NODE_IMAGE) or {}).get("url") == body2.get("url"), body2)

    # 4.3 JSON 变体：重复提交幂等
    resp = client.post(
        "/api/custom/feng/ps-sync",
        data={"canvasId": TEST_CANVAS_ID, "nodeId": TEST_NODE_IMAGE, "oldUrl": str(body2.get("url") or "")},
        files={"file": ("ps-saved.png", payload, "image/png")},
    )
    check("重复提交幂等（HTTP 200 + idempotent）",
          resp.status_code == 200 and resp.json().get("idempotent") is True, resp.json())

    resp = client.post("/api/custom/feng/ps-sync/local-path", json={
        "canvasId": TEST_CANVAS_ID,
        "nodeId": TEST_NODE_IMAGE,
        "oldUrl": str(body2.get("url") or ""),
        "localPath": src,
    })
    check("POST /local-path → 200", resp.status_code == 200 and resp.json().get("ok") is True, resp.json())

    # 4.4 错误映射
    resp = client.post("/api/custom/feng/ps-sync/local-path", json={
        "canvasId": TEST_CANVAS_ID, "nodeId": TEST_NODE_IMAGE,
        "oldUrl": "", "localPath": os.path.join(APP_DIR, "main.py"),
    })
    check("任意路径 → 403 path_rejected",
          resp.status_code == 403 and resp.json().get("code") == "path_rejected", resp.json())

    resp = client.post("/api/custom/feng/ps-sync", data={"canvasId": TEST_CANVAS_ID, "nodeId": TEST_NODE_IMAGE})
    check("缺来源 → 400 missing_source",
          resp.status_code == 400 and resp.json().get("code") == "missing_source", resp.json())

    resp = client.post("/api/custom/feng/ps-sync", data={"canvasId": "bad id!", "nodeId": "x"})
    check("非法画布 ID → 400 invalid_canvas",
          resp.status_code == 400 and resp.json().get("code") == "invalid_canvas", resp.json())

    resp = client.post("/api/custom/feng/ps-sync", data={"canvasId": "nosuchcanvas1234", "nodeId": "x",
                                                         "localPath": src})
    check("画布不存在 → 404 canvas_not_found",
          resp.status_code == 404 and resp.json().get("code") == "canvas_not_found", resp.json())

    resp = client.post("/api/custom/feng/ps-sync", data={"canvasId": TEST_CANVAS_ID, "nodeId": "nosuchnode",
                                                         "localPath": src})
    check("节点不存在 → 404 node_not_found",
          resp.status_code == 404 and resp.json().get("code") == "node_not_found", resp.json())

    resp = client.post(
        "/api/custom/feng/ps-sync",
        data={"canvasId": TEST_CANVAS_ID, "nodeId": TEST_NODE_IMAGE, "oldUrl": old_url},
        files={"file": ("evil.png", b"not-an-image", "image/png")},
    )
    check("非图片上传 → 400 invalid_source",
          resp.status_code == 400 and resp.json().get("code") == "invalid_source", resp.json())

    # 4.5 诊断接口
    resp = client.get("/api/custom/feng/ps-sync/status")
    status_body = resp.json()
    check("GET /ps-sync/status", resp.status_code == 200 and "storage_dir" in status_body, status_body)
    check("状态里给出画布存储目录", os.path.isdir(status_body.get("storage_dir") or ""), status_body)

    resp = client.get(f"/api/custom/feng/ps-sync/records?canvasId={TEST_CANVAS_ID}&nodeId={TEST_NODE_IMAGE}")
    record = resp.json().get("record") or {}
    check("GET /ps-sync/records 返回同步记录", resp.status_code == 200 and bool(record.get("url")), record)

    resp = client.get(f"/api/custom/feng/ps-open/records?canvasId={TEST_CANVAS_ID}&nodeId={TEST_NODE_IMAGE}")
    open_record = resp.json().get("record") or {}
    check("GET /ps-open/records 返回本机路径记录",
          resp.status_code == 200 and bool(open_record.get("local_path")), open_record)


def test_no_watcher():
    print("\n[5] 无 watcher（不做自动监听）")
    source_path = os.path.join(EXT_DIR, "feng_services", "ps_sync_service.py")
    with open(source_path, "r", encoding="utf-8") as fh:
        source = fh.read()
    banned = ["watchdog", "Observer(", "threading.Timer", "inotify", "ReadDirectoryChangesW"]
    hits = [token for token in banned if token in source]
    check("同步服务没有文件监听/常驻线程", not hits, hits)
    check("同步只在接口触发（存在 sync_to_canvas 入口）", "def sync_to_canvas" in source)


# --------------------------------------------------------------------------- #
def cleanup():
    print("\n[清理] 删除自测产生的画布 / 记录 / 文件")
    # 1) 测试画布
    try:
        path = upstream.canvas_path(TEST_CANVAS_ID)
        if os.path.exists(path):
            os.remove(path)
    except Exception as exc:
        print(f"  [WARN] 删除测试画布失败: {exc}")

    # 2) 同步记录：只清掉本次测试画布的记录
    try:
        items = ps_sync_service._load_all_records()
        for key in list(items.keys()):
            if key.startswith(TEST_CANVAS_ID + ":"):
                items.pop(key, None)
        from feng_services.atomic_io import atomic_write_json

        atomic_write_json(ps_sync_service.records_path(), {"version": 1, "items": items})
    except Exception as exc:
        print(f"  [WARN] 清理同步记录失败: {exc}")

    # 3) ps-open 记录：只清掉本次测试画布 / 测试路径
    try:
        from feng_services.atomic_io import atomic_write_json

        kept = [
            row for row in ps_open_service.records()
            if str(row.get("canvas_id") or "") != TEST_CANVAS_ID
            and str(row.get("local_path") or row.get("file") or "") not in set(_created_files)
        ]
        for index, row in enumerate(kept):
            row["at_ms"] = int(row.get("at_ms") or 0) + index  # 保持稳定顺序
        atomic_write_json(ps_open_service.record_path(), {"version": 1, "records": kept})
    except Exception as exc:
        print(f"  [WARN] 清理 ps-open 记录失败: {exc}")

    # 4) 本次测试在画布存储目录里产生的同步副本
    try:
        pattern = os.path.join(
            ps_sync_service.canvas_storage_dir(),
            f"{ps_sync_service.FILE_PREFIX}{TEST_CANVAS_ID}_*",
        )
        for path in glob.glob(pattern):
            os.remove(path)
    except OSError as exc:
        print(f"  [WARN] 清理同步副本失败: {exc}")

    # 5) 测试创建的文件（data/ps-open 原图、fixture）
    removed = 0
    for path in list(_created_files):
        try:
            if os.path.isfile(path):
                os.remove(path)
                removed += 1
        except OSError:
            pass
    print(f"  已删除测试文件 {removed} 个")
    leftovers = [p for p in _created_files if os.path.isfile(p)]
    check("测试文件清理干净", not leftovers, leftovers)


def main():
    print("=== ps-sync 自测开始（不启动 Photoshop / 不触发付费 API）===")
    print(f"画布存储目录: {ps_sync_service.canvas_storage_dir()}")
    print(f"同步记录文件: {ps_sync_service.records_path()}")
    try:
        make_test_canvas()
        test_path_whitelist()
        test_service_local_path_sync()
        test_upload_sync()
        test_http_endpoints()
        test_no_watcher()
    finally:
        cleanup()

    print(f"\n=== 结果: PASS={PASS} FAIL={FAIL} ===")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
