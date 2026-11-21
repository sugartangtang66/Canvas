"""Outpaint (Canvas Expansion) Service for Infinite-Canvas-ext.feng.

Provides image canvas expansion in four directions (top, bottom, left, right)
with specified pixels or aspect-ratio presets. Supports transparent padding,
solid color fill, edge blur/replicate, and AI outpainting mask generation.
"""
from __future__ import annotations

import base64
import hashlib
import io
import os
import time
import urllib.parse
from typing import Any, Dict, List, Optional, Tuple

from PIL import Image, ImageFilter, ImageOps

EXT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP_DIR = os.path.abspath(os.path.join(EXT_DIR, "..", "Infinite-Canvas"))
OUTPUT_DIR = os.path.join(APP_DIR, "output")
os.makedirs(OUTPUT_DIR, exist_ok=True)


def get_supported_fill_modes() -> List[Dict[str, Any]]:
    """获取支持的画面扩展模式。"""
    return [
        {
            "id": "ai_outpaint_model",
            "name": "AI 智能扩图 (模型生成推理)",
            "tag": "推荐·AI生图",
            "range": "支持自定义像素与 AI 模型无缝补全",
            "desc": "生成扩图底图与专属掩膜后，直接调用 AI 生图/图像编辑模型进行无缝背景补全与景深重绘。",
            "requires_mask": True,
            "requires_model": True,
        },
        {
            "id": "ai_outpaint",
            "name": "AI 扩图底图+掩膜 (仅生成 Mask)",
            "tag": "辅助·底图Mask",
            "range": "支持自定义像素扩图与 Mask 掩膜生成",
            "desc": "生成扩图底图与扩展区域专属黑白 Mask 掩膜，供后续连接 ComfyUI、Inpaint 节点或本地工作流。",
            "requires_mask": True,
            "requires_model": False,
        },
        {
            "id": "transparent",
            "name": "透明背景垫充 (PNG RGBA)",
            "tag": "透明底",
            "range": "任意像素 (0 ~ 8000px+)",
            "desc": "向外扩展透明画布，保留原图完整像素，适合需要保留透明 Alpha 通道的主体排版。",
            "requires_mask": False,
        },
        {
            "id": "solid",
            "name": "纯色背景垫充 (Solid Color)",
            "tag": "纯色底",
            "range": "任意像素 (0 ~ 8000px+)",
            "desc": "使用指定纯色（如纯白、纯黑或自定义色）向外扩展画布，适合商品白底图版面延展。",
            "requires_mask": False,
        },
        {
            "id": "edge_blur",
            "name": "边缘高斯虚化 (Blur Padding)",
            "tag": "氛围虚化",
            "range": "任意像素",
            "desc": "将原图边缘像素放大并进行高斯模糊作为外扩背景，营造景深氛围感，适合竖版转横版壁纸/海报。",
            "requires_mask": False,
        },
        {
            "id": "edge_replicate",
            "name": "边缘像素延展 (Edge Replicate)",
            "tag": "边缘镜像",
            "range": "任意像素",
            "desc": "按边缘像素镜像外推延展画面，适合纹理、渐变背景等规则画面扩展。",
            "requires_mask": False,
        },
    ]


def resolve_image_path(ref_url: str) -> Optional[str]:
    """解析画布中的相对路径、本地文件或 URL 对应的本地绝对文件。"""
    if not ref_url:
        return None
    ref_url = str(ref_url).strip()

    if os.path.isabs(ref_url) and os.path.exists(ref_url):
        return ref_url

    url_path = ref_url
    if ref_url.startswith("http://") or ref_url.startswith("https://") or ref_url.startswith("file://"):
        try:
            parsed = urllib.parse.urlparse(ref_url)
            url_path = parsed.path
        except Exception:
            url_path = ref_url

    url_path = urllib.parse.unquote(url_path)

    if url_path.startswith("/output/"):
        rel = url_path[len("/output/"):].lstrip("/\\")
        p = os.path.join(OUTPUT_DIR, rel)
        if os.path.exists(p):
            return p

    if url_path.startswith("/assets/"):
        rel = url_path[len("/assets/"):].lstrip("/\\")
        p = os.path.join(APP_DIR, "assets", rel)
        if os.path.exists(p):
            return p

    fname = os.path.basename(url_path)
    if fname:
        candidates = [
            os.path.join(OUTPUT_DIR, fname),
            os.path.join(APP_DIR, "assets", "output", fname),
            os.path.join(APP_DIR, "assets", "input", fname),
            os.path.join(APP_DIR, "assets", fname),
            os.path.join(APP_DIR, fname),
        ]
        for cand in candidates:
            if os.path.exists(cand):
                return cand

    return None


def load_image_from_source(source: str) -> Tuple[Optional[Image.Image], Optional[str]]:
    """加载图片对象，支持本地路径、Data URL (base64) 或 URL。"""
    if not source:
        return None, "未提供图片源"

    source = source.strip()

    if source.startswith("data:image/"):
        try:
            header, encoded = source.split(",", 1)
            data = base64.b64decode(encoded)
            img = Image.open(io.BytesIO(data))
            return img.convert("RGBA"), None
        except Exception as e:
            return None, f"解析 Data URL 失败: {e}"

    local_path = resolve_image_path(source)
    if local_path and os.path.exists(local_path):
        try:
            img = Image.open(local_path)
            return img.convert("RGBA"), None
        except Exception as e:
            return None, f"打开本地图片失败 ({local_path}): {e}"

    if source.startswith("http://") or source.startswith("https://"):
        try:
            import requests
            resp = requests.get(source, timeout=15)
            if resp.status_code == 200:
                img = Image.open(io.BytesIO(resp.content))
                return img.convert("RGBA"), None
            return None, f"下载远端图片失败: HTTP {resp.status_code}"
        except Exception as e:
            return None, f"获取远端图片异常: {e}"

    return None, f"无法找到或识别指定的图片源: {source}"


def hex_to_rgba(hex_code: str, alpha: int = 255) -> Tuple[int, int, int, int]:
    """将 Hex 颜色转换为 RGBA 元组。"""
    s = hex_code.lstrip("#")
    if len(s) == 3:
        s = "".join([c * 2 for c in s])
    if len(s) >= 6:
        r = int(s[0:2], 16)
        g = int(s[2:4], 16)
        b = int(s[4:6], 16)
        a = int(s[6:8], 16) if len(s) >= 8 else alpha
        return (r, g, b, a)
    return (255, 255, 255, alpha)


def create_outpaint_padding(
    img: Image.Image,
    top: int = 0,
    bottom: int = 0,
    left: int = 0,
    right: int = 0,
    fill_mode: str = "ai_outpaint",
    solid_color: str = "#FFFFFF",
    blur_radius: int = 25,
) -> Tuple[Image.Image, Image.Image]:
    """
    根据上下左右指定像素扩展画布。
    返回: (扩展后的画面图片, 对应的黑白 Mask 掩膜图片)
    Mask 规则: 原图区域为黑色(0)，新扩展的外延区域为白色(255)。
    """
    orig_w, orig_h = img.size
    top = max(0, int(top))
    bottom = max(0, int(bottom))
    left = max(0, int(left))
    right = max(0, int(right))

    target_w = orig_w + left + right
    target_h = orig_h + top + bottom

    # 1. 创建基础画布
    if fill_mode == "transparent":
        canvas = Image.new("RGBA", (target_w, target_h), (0, 0, 0, 0))
    elif fill_mode == "solid":
        bg_col = hex_to_rgba(solid_color)
        canvas = Image.new("RGBA", (target_w, target_h), bg_col)
    elif fill_mode == "edge_blur":
        # 边缘高斯虚化：将原图拉伸铺满全画幅后进行重度模糊
        bg_stretched = img.resize((target_w, target_h), resample=Image.Resampling.BILINEAR)
        bg_blurred = bg_stretched.filter(ImageFilter.GaussianBlur(radius=max(10, blur_radius)))
        canvas = bg_blurred.convert("RGBA")
    elif fill_mode == "edge_replicate":
        # 边缘镜像延展
        canvas = ImageOps.pad(img, (target_w, target_h), centering=(left / max(1, left + right) if (left + right) > 0 else 0.5, top / max(1, top + bottom) if (top + bottom) > 0 else 0.5))
        canvas = canvas.convert("RGBA")
    else:
        # ai_outpaint 默认垫底：先以柔和边缘模糊底作为底层，配合 Mask
        bg_stretched = img.resize((target_w, target_h), resample=Image.Resampling.BILINEAR)
        canvas = bg_stretched.filter(ImageFilter.GaussianBlur(radius=15)).convert("RGBA")

    # 2. 将原图贴入指定位置 (left, top)
    paste_x = left
    paste_y = top
    canvas.paste(img, (paste_x, paste_y), img if img.mode == "RGBA" else None)

    # 3. 创建专属 Mask 掩膜（全白画布，原图区域填黑）
    mask = Image.new("L", (target_w, target_h), 255)
    orig_rect = Image.new("L", (orig_w, orig_h), 0)
    mask.paste(orig_rect, (paste_x, paste_y))

    return canvas, mask


def _run_coroutine_sync(coro):
    """在同步环境中安全执行异步协程。"""
    import asyncio
    try:
        loop = asyncio.get_event_loop()
    except RuntimeError:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)

    if loop.is_running():
        import concurrent.futures
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            return pool.submit(lambda: asyncio.run(coro)).result()
    else:
        return loop.run_until_complete(coro)


def _calculate_closest_ratio(width: int, height: int) -> str:
    """根据宽高计算最接近的标准比例字符串。"""
    if width <= 0 or height <= 0:
        return "1:1"
    target_val = width / height
    candidates = [
        ("1:1", 1.0),
        ("16:9", 16 / 9),
        ("9:16", 9 / 16),
        ("4:3", 4 / 3),
        ("3:4", 3 / 4),
        ("3:2", 3 / 2),
        ("2:3", 2 / 3),
        ("4:5", 4 / 5),
        ("5:4", 5 / 4),
        ("21:9", 21 / 9),
    ]
    best_ratio = min(candidates, key=lambda x: abs(x[1] - target_val))[0]
    return best_ratio


def call_ai_inpaint_model(
    padded_url: str,
    mask_url: str,
    width: int,
    height: int,
    prompt: str = "",
    provider_id: str = "",
    model: str = "",
    orig_image_source: str = "",
    top: int = 0,
    bottom: int = 0,
    left: int = 0,
    right: int = 0,
) -> Tuple[Optional[str], Optional[str]]:
    """
    调用 AI 生图/扩图模型执行画面无缝扩展重绘。
    优先通过本机 Accio Work 本地网关（扣账号积分）调用多模态大模型，回退 upstream 通道。
    返回: (生成的图片本地URL, 错误信息)
    """
    # 1. 组装语义明确的引导词与变化约束
    direction_desc = []
    if top > 0:
        direction_desc.append(f"向上扩展{top}px天空/背景延伸")
    if bottom > 0:
        direction_desc.append(f"向下扩展{bottom}px地面/环境延伸")
    if left > 0:
        direction_desc.append(f"向左扩展{left}px景深")
    if right > 0:
        direction_desc.append(f"向右扩展{right}px景深")

    dir_str = "、".join(direction_desc) if direction_desc else "向四周自然外延"
    user_prompt = (prompt or "").strip()
    if user_prompt:
        final_prompt = f"无缝自然智能扩图：{user_prompt}。{dir_str}，保持画面光影、色调与画风自然协调一致，高清超细腻真实摄影质感。"
    else:
        final_prompt = f"无缝自然智能扩图：{dir_str}，保持原图画面光影与自然环境一致，景深无缝延伸，超清真实画质。"

    best_ratio = _calculate_closest_ratio(width, height)

    # 2. 优先尝试 Accio Work 本地网关 (扣账号积分通道)
    try:
        from feng_services import accio_bridge_service as bridge
        creds = bridge.resolve_gateway_credentials()
        if creds.get("password"):
            # 选用原图作为主参考图，或外延底图
            primary_ref = orig_image_source or padded_url
            must_keep = ["保持原图中核心人物主体、五官、姿态动作及主要物体完整无损，光影自然过渡"]
            must_change = [f"{dir_str}，画面外扩区域与原背景无缝融合，消除边界线"]

            async def _do_accio_bridge():
                import httpx
                res = await bridge.edit_or_outpaint_image(
                    prompt=final_prompt,
                    reference_images=[primary_ref],
                    aspect_ratio=best_ratio,
                    resolution="1K",
                    must_keep=must_keep,
                    must_change=must_change,
                    model_code="auto",
                )
                if res.get("success") and res.get("url"):
                    cdn_url = res["url"]
                    # 下载保存至本地 output 目录
                    stamp = int(time.time() * 1000)
                    local_filename = f"online_outpaint_{stamp}.png"
                    local_save_path = os.path.join(OUTPUT_DIR, local_filename)
                    async with httpx.AsyncClient(timeout=60.0) as client:
                        img_resp = await client.get(cdn_url)
                        if img_resp.status_code == 200:
                            with open(local_save_path, "wb") as f:
                                f.write(img_resp.content)
                            return f"/output/{local_filename}", None
                        else:
                            return cdn_url, None
                return None, res.get("error") or "Accio 网关未返回有效图片"

            ai_url, err = _run_coroutine_sync(_do_accio_bridge())
            if ai_url:
                return ai_url, None
            # 如果 Accio 报错，记录错误信息并尝试回退
            last_err = err
    except Exception as e:
        last_err = f"Accio 网关调用异常: {e}"

    # 3. 回退尝试 upstream 模块
    try:
        import main as upstream
    except Exception:
        return None, last_err if "last_err" in locals() else "未检测到可用的 AI 生图服务通道"

    try:
        provider = None
        if provider_id:
            provider = upstream.get_api_provider(provider_id)
        if not provider:
            # 智能遍历：优先选取已启用且包含可用 image_models 的 provider（如 modelscope 等）
            if hasattr(upstream, "load_api_providers"):
                all_providers = upstream.load_api_providers()
            elif isinstance(getattr(upstream, "api_providers", None), list):
                all_providers = getattr(upstream, "api_providers")
            else:
                all_providers = []

            for p in all_providers:
                if isinstance(p, dict) and p.get("enabled") is not False and len(p.get("image_models") or []) > 0:
                    provider = p
                    break
            if not provider:
                provider = upstream.get_api_provider("")

        target_provider_id = provider.get("id", "comfly")
        target_model = model or (provider.get("image_models") or [""])[0]
        size_str = f"{width}x{height}"
        refs = [
            {"url": padded_url, "name": "image", "role": "input"},
            {"url": mask_url, "name": "mask", "role": "mask"},
        ]

        async def _do_upstream():
            if hasattr(upstream, "OnlineImageRequest") and hasattr(upstream, "build_online_image_result"):
                req = upstream.OnlineImageRequest(
                    prompt=final_prompt,
                    provider_id=target_provider_id,
                    model=target_model,
                    size=size_str,
                    quality="high",
                    n=1,
                    reference_images=[upstream.AIReference(**r) for r in refs],
                )
                res = await upstream.build_online_image_result(req)
                images = res.get("images") or []
                if images:
                    return images[0], None
                return None, "模型未返回生成图片"
            elif hasattr(upstream, "generate_ai_image"):
                img_data, _ = await upstream.generate_ai_image(
                    prompt=final_prompt,
                    size=size_str,
                    quality="high",
                    model=target_model,
                    reference_images=refs,
                    provider_id=target_provider_id,
                )
                local_url = await upstream.save_ai_image_to_output(img_data, prefix="online_outpaint_")
                return local_url or img_data, None
            return None, "未找到可用生图接口"

        ai_url, err = _run_coroutine_sync(_do_upstream())
        return ai_url, err
    except Exception as exc:
        return None, f"AI 扩图模型调用失败: {exc}"


def process_outpaint(
    image_source: str,
    top: int = 0,
    bottom: int = 0,
    left: int = 0,
    right: int = 0,
    fill_mode: str = "ai_outpaint_model",
    solid_color: str = "#FFFFFF",
    prompt: str = "",
    generate_mask: bool = True,
    run_model: bool = False,
    provider_id: str = "",
    model: str = "",
) -> Dict[str, Any]:
    """执行单个扩图任务并持久化至 output 目录。"""
    t0 = time.time()
    img, err = load_image_from_source(image_source)
    if err or img is None:
        return {"success": False, "error": err or "图片加载失败"}

    orig_w, orig_h = img.size
    top = max(0, int(top))
    bottom = max(0, int(bottom))
    left = max(0, int(left))
    right = max(0, int(right))

    # 判断是否需要调用 AI 生图模型推理
    should_call_model = (fill_mode == "ai_outpaint_model" or run_model is True)

    # 如果所有方向外扩都是 0，直接返回原图
    if top == 0 and bottom == 0 and left == 0 and right == 0:
        target_w, target_h = orig_w, orig_h
        res_img = img
        mask_img = Image.new("L", (orig_w, orig_h), 0)
    else:
        # 如果是模型生图，底图默认用高斯模糊或镜像作底层
        effective_fill = "edge_blur" if should_call_model else fill_mode
        res_img, mask_img = create_outpaint_padding(
            img=img,
            top=top,
            bottom=bottom,
            left=left,
            right=right,
            fill_mode=effective_fill,
            solid_color=solid_color,
        )
        target_w, target_h = res_img.size

    # 保存扩图底图文件
    stamp = int(time.time() * 1000)
    hash_str = hashlib.md5(f"{image_source}_{top}_{bottom}_{left}_{right}_{fill_mode}_{stamp}".encode()).hexdigest()[:8]
    ext = "png"
    out_name = f"outpaint_padded_{hash_str}_{stamp}.{ext}"
    out_path = os.path.join(OUTPUT_DIR, out_name)

    res_img.save(out_path, format="PNG")
    result_url = f"/output/{out_name}"
    base_padded_url = result_url

    mask_url = None
    if generate_mask or should_call_model:
        mask_name = f"outpaint_mask_{hash_str}_{stamp}.png"
        mask_path = os.path.join(OUTPUT_DIR, mask_name)
        mask_img.save(mask_path, format="PNG")
        mask_url = f"/output/{mask_name}"

    model_error = None
    if should_call_model and (top > 0 or bottom > 0 or left > 0 or right > 0):
        # 调用 AI 扩散模型进行扩图重绘
        ai_img_url, err_detail = call_ai_inpaint_model(
            padded_url=result_url,
            mask_url=mask_url or "",
            width=target_w,
            height=target_h,
            prompt=prompt,
            provider_id=provider_id,
            model=model,
            orig_image_source=image_source,
            top=top,
            bottom=bottom,
            left=left,
            right=right,
        )
        if ai_img_url:
            result_url = ai_img_url
        else:
            model_error = err_detail

    cost_ms = int((time.time() - t0) * 1000)

    if model_error:
        # 模型失败时，将垫底图和 Mask 返回作为兜底，同时给出明确警告
        return {
            "success": False,
            "error": f"AI 生图模型扩图失败: {model_error}",
            "url": base_padded_url,
            "base_padded_url": base_padded_url,
            "mask_url": mask_url,
            "original_size": [orig_w, orig_h],
            "target_size": [target_w, target_h],
            "expanded_px": {"top": top, "bottom": bottom, "left": left, "right": right},
            "mode": fill_mode,
            "prompt": prompt,
            "cost_ms": cost_ms,
            "status_text": f"模型调用失败，已生成底图与掩膜：{model_error}",
        }

    status_prefix = "AI 模型扩图完成" if should_call_model else "扩图底图完成"
    return {
        "success": True,
        "url": result_url,
        "base_padded_url": base_padded_url,
        "mask_url": mask_url,
        "original_size": [orig_w, orig_h],
        "target_size": [target_w, target_h],
        "expanded_px": {
            "top": top,
            "bottom": bottom,
            "left": left,
            "right": right,
        },
        "mode": fill_mode,
        "prompt": prompt,
        "cost_ms": cost_ms,
        "status_text": f"{status_prefix}：{orig_w}×{orig_h} ➔ {target_w}×{target_h} (上+{top} 下+{bottom} 左+{left} 右+{right})",
    }


def process_outpaint_batch(
    image_sources: List[str],
    top: int = 0,
    bottom: int = 0,
    left: int = 0,
    right: int = 0,
    fill_mode: str = "ai_outpaint_model",
    solid_color: str = "#FFFFFF",
    prompt: str = "",
    generate_mask: bool = True,
    run_model: bool = False,
    provider_id: str = "",
    model: str = "",
) -> Dict[str, Any]:
    """批量执行扩图任务。"""
    t0 = time.time()
    results = []
    errors = []

    for src in image_sources:
        if not src:
            continue
        res = process_outpaint(
            image_source=src,
            top=top,
            bottom=bottom,
            left=left,
            right=right,
            fill_mode=fill_mode,
            solid_color=solid_color,
            prompt=prompt,
            generate_mask=generate_mask,
            run_model=run_model,
            provider_id=provider_id,
            model=model,
        )
        if res.get("success"):
            results.append(res)
        else:
            errors.append({"source": src, "error": res.get("error", "未知错误"), "res": res})

    total_cost = int((time.time() - t0) * 1000)
    urls = [r["url"] for r in results if "url" in r]

    return {
        "success": len(results) > 0,
        "total": len(image_sources),
        "completed": len(results),
        "failed": len(errors),
        "results": results,
        "urls": urls,
        "errors": errors,
        "total_cost_ms": total_cost,
    }
