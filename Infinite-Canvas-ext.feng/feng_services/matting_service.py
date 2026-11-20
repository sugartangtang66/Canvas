"""Matting Service for Infinite-Canvas-ext.feng.

Provides local background removal, mask generation, solid color replacement,
and edge feathering. Supports rembg (if installed), chroma/color keying,
and high-precision solid foreground extraction using Pillow/NumPy.
"""
from __future__ import annotations

import base64
import io
import os
import time
import urllib.parse
from typing import Any, Dict, List, Optional, Tuple

from PIL import Image, ImageChops, ImageDraw, ImageFilter

EXT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP_DIR = os.path.abspath(os.path.join(EXT_DIR, "..", "Infinite-Canvas"))
OUTPUT_DIR = os.path.join(APP_DIR, "output")
os.makedirs(OUTPUT_DIR, exist_ok=True)

# 缓存 rembg session 避免重复加载
_REMBG_AVAILABLE: Optional[bool] = None
_REMBG_SESSIONS: Dict[str, Any] = {}


def check_rembg_available() -> bool:
    global _REMBG_AVAILABLE
    if _REMBG_AVAILABLE is not None:
        return _REMBG_AVAILABLE
    try:
        import rembg  # noqa: F401
        _REMBG_AVAILABLE = True
    except Exception:
        _REMBG_AVAILABLE = False
    return _REMBG_AVAILABLE


def get_rembg_session(model_name: str = "u2net"):
    if not check_rembg_available():
        return None
    try:
        from rembg import new_session
        if model_name not in _REMBG_SESSIONS:
            _REMBG_SESSIONS[model_name] = new_session(model_name)
        return _REMBG_SESSIONS[model_name]
    except Exception as e:
        print(f"[MattingService] 获取 rembg session 失败 ({model_name}): {e}")
        return None


def get_supported_matting_models() -> List[Dict[str, Any]]:
    has_rembg = check_rembg_available()
    return [
        {
            "id": "ecommerce_solid",
            "name": "电商/白底商品实心去底 (100%纯实心·秒级)",
            "description": "基于外轮廓泛洪与二值连通域算法，主体100%实心绝不半透明，边缘平滑",
            "best_resolution": "任意分辨率 (500px ~ 4096px+)",
            "speed": "约 0.2~0.8 秒 (极速)",
            "installed": True,
            "recommended": True,
        },
        {
            "id": "birefnet_rmbg",
            "name": "RMBG-2.0 / BiRefNet (高精发丝级 AI 模型)",
            "description": "基于 BiRefNet 双向参考网络，发丝、薄纱、玻璃微细节极佳",
            "best_resolution": "1024×1024 ~ 4096×4096 (1K~4K)",
            "speed": "约 1~3 秒",
            "installed": has_rembg,
            "recommended": False,
        },
        {
            "id": "u2net_isnet",
            "name": "IS-Net / Rembg 通用 AI (显著目标检测)",
            "description": "显著性物体检测，适合通用商品、人像、图标",
            "best_resolution": "512×512 ~ 2048×2048",
            "speed": "约 0.3~1 秒",
            "installed": has_rembg,
            "recommended": False,
        },
        {
            "id": "u2net_human",
            "name": "U2-Net Human (人像专精 AI)",
            "description": "针对人像肢体姿态与发丝优化",
            "best_resolution": "512×512 ~ 2048×2048",
            "speed": "约 0.5~1.5 秒",
            "installed": has_rembg,
            "recommended": False,
        },
        {
            "id": "chroma_key",
            "name": "纯色/绿幕色度扣除 (Chroma Key)",
            "description": "基于纯色背景（白底/绿幕/黑底）无损算法，零模型依赖",
            "best_resolution": "任意分辨率 (100px ~ 8000px+)",
            "speed": "毫秒级 (极速)",
            "installed": True,
            "recommended": False,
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


def _remove_background_chroma(img: Image.Image, bg_hint: str = "auto", tolerance: int = 35) -> Image.Image:
    """基于色度键控（支持白底、黑底、绿幕或角点自动采样）进行抠图。"""
    img_rgba = img.convert("RGBA")
    w, h = img_rgba.size

    if bg_hint == "white":
        target_r, target_g, target_b = 255, 255, 255
    elif bg_hint == "black":
        target_r, target_g, target_b = 0, 0, 0
    elif bg_hint == "green":
        target_r, target_g, target_b = 0, 255, 0
    else:
        corners = [
            img_rgba.getpixel((0, 0)),
            img_rgba.getpixel((w - 1, 0)),
            img_rgba.getpixel((0, h - 1)),
            img_rgba.getpixel((w - 1, h - 1)),
        ]
        target_r = sum(c[0] for c in corners) // 4
        target_g = sum(c[1] for c in corners) // 4
        target_b = sum(c[2] for c in corners) // 4

    pixels = list(img_rgba.getdata())
    new_pixels = []
    tol_sq = tolerance * tolerance * 3

    for r, g, b, a in pixels:
        dr = r - target_r
        dg = g - target_g
        db = b - target_b
        dist_sq = dr * dr + dg * dg + db * db
        if dist_sq < tol_sq:
            alpha = int((dist_sq / tol_sq) * 255) if tol_sq > 0 else 0
            new_pixels.append((r, g, b, min(a, alpha)))
        else:
            new_pixels.append((r, g, b, a))

    out = Image.new("RGBA", (w, h))
    out.putdata(new_pixels)
    return out


def _remove_background_solid_floodfill(img: Image.Image, tolerance: int = 18) -> Image.Image:
    """基于泛洪连通域与二值实心填充的高精度商品去底算法（100%实心，绝不半透明）。"""
    orig = img.convert("RGBA")
    w, h = orig.size
    rgb = orig.convert("RGB")

    # 1. 采样四个角落背景色均值
    corners = [rgb.getpixel((0, 0)), rgb.getpixel((w - 1, 0)), rgb.getpixel((0, h - 1)), rgb.getpixel((w - 1, h - 1))]
    bg_r = sum(c[0] for c in corners) // 4
    bg_g = sum(c[1] for c in corners) // 4
    bg_b = sum(c[2] for c in corners) // 4

    # 2. 缩放到 1536 尺度计算 Mask，提速 20~30 倍
    scale = 1.0
    max_dim = max(w, h)
    if max_dim > 1536:
        scale = 1536.0 / max_dim
        pw, ph = int(w * scale), int(h * scale)
        small_rgb = rgb.resize((pw, ph), resample=Image.Resampling.BILINEAR)
    else:
        pw, ph = w, h
        small_rgb = rgb

    bg_img = Image.new("RGB", (pw, ph), (bg_r, bg_g, bg_b))
    diff = ImageChops.difference(small_rgb, bg_img).convert("L")

    # 动态阈值二值化
    thresh = max(10, int(tolerance or 18))
    mask_bin = diff.point(lambda p: 255 if p > thresh else 0, mode="L")

    # 3. 外轮廓泛洪填充：把连通到外界的背景标记为 128
    pad_mask = Image.new("L", (pw + 2, ph + 2), 0)
    pad_mask.paste(mask_bin, (1, 1))

    ImageDraw.floodfill(pad_mask, (0, 0), 128)

    # 4. 提取主体：只有真正连通外界的才设为 0，主体内部所有区域（包括反光、褶皱、深浅色）全部 100% 赋 255 实心！
    cropped = pad_mask.crop((1, 1, pw + 1, ph + 1))
    solid_mask = cropped.point(lambda p: 0 if p == 128 else 255, mode="L")

    # 5. 形态学闭运算修复边缘细微缝隙并轻微抗混叠平滑
    solid_mask = solid_mask.filter(ImageFilter.MaxFilter(3))
    solid_mask = solid_mask.filter(ImageFilter.MinFilter(3))
    solid_mask = solid_mask.filter(ImageFilter.GaussianBlur(radius=1.2))

    if scale < 1.0:
        solid_mask = solid_mask.resize((w, h), resample=Image.Resampling.LANCZOS)

    out = orig.copy()
    out.putalpha(solid_mask)
    return out


def process_matting(
    image_source: str,
    model_name: str = "ecommerce_solid",
    output_mode: str = "rgba",
    solid_color: str = "#FFFFFF",
    feather_radius: int = 0,
    erode_dilate: int = 0,
) -> Dict[str, Any]:
    t0 = time.time()
    img, err = load_image_from_source(image_source)
    if err or img is None:
        return {"success": False, "error": err or "图片加载失败"}

    orig_w, orig_h = img.size
    result_img: Optional[Image.Image] = None
    used_model = model_name

    # 优先检查是否安装了 rembg AI 深度学习模型
    if model_name in ("birefnet_rmbg", "u2net_isnet", "u2net_human") and check_rembg_available():
        try:
            from rembg import remove
            rembg_map = {
                "birefnet_rmbg": "birefnet-general",
                "u2net_isnet": "isnet-general-use",
                "u2net_human": "u2net_human_seg",
            }
            sub_model = rembg_map.get(model_name, "u2net")
            session = get_rembg_session(sub_model)
            if session:
                result_img = remove(img, session=session)
            else:
                result_img = remove(img)
            used_model = f"{model_name} (AI 深度学习)"
        except Exception as e:
            print(f"[MattingService] rembg 推理降级至实心泛洪算法: {e}")
            result_img = _remove_background_solid_floodfill(img)
            used_model = "ecommerce_solid (实心泛洪算法·降级)"
    elif model_name == "chroma_key":
        result_img = _remove_background_chroma(img)
        used_model = "chroma_key (纯色色度键控)"
    else:
        # 默认强力推荐：电商白底实心泛洪算法（100% 纯实心不透光）
        result_img = _remove_background_solid_floodfill(img)
        used_model = "ecommerce_solid (高精实心泛洪算法)"

    if result_img is None:
        result_img = _remove_background_solid_floodfill(img)
        used_model = "ecommerce_solid (兜底)"

    alpha = result_img.split()[3]
    if erode_dilate > 0:
        alpha = alpha.filter(ImageFilter.MaxFilter(erode_dilate * 2 + 1))
    elif erode_dilate < 0:
        alpha = alpha.filter(ImageFilter.MinFilter(abs(erode_dilate) * 2 + 1))

    if feather_radius > 0:
        alpha = alpha.filter(ImageFilter.GaussianBlur(radius=feather_radius))

    result_img.putalpha(alpha)

    final_img: Image.Image
    if output_mode == "mask":
        final_img = Image.new("RGB", (orig_w, orig_h), (0, 0, 0))
        final_img.paste(Image.new("RGB", (orig_w, orig_h), (255, 255, 255)), (0, 0), alpha)
    elif output_mode == "solid":
        color_hex = solid_color.lstrip("#")
        if len(color_hex) == 6:
            r = int(color_hex[0:2], 16)
            g = int(color_hex[2:4], 16)
            b = int(color_hex[4:6], 16)
        else:
            r, g, b = 255, 255, 255
        bg = Image.new("RGBA", (orig_w, orig_h), (r, g, b, 255))
        bg.paste(result_img, (0, 0), result_img)
        final_img = bg.convert("RGB")
    else:
        final_img = result_img

    ts = int(time.time() * 1000)
    ext = "png" if output_mode in ("rgba", "mask") else "jpg"
    filename = f"matting_{ts}_{orig_w}x{orig_h}.{ext}"
    out_path = os.path.join(OUTPUT_DIR, filename)

    if ext == "png":
        final_img.save(out_path, format="PNG", optimize=True)
    else:
        final_img.save(out_path, format="JPEG", quality=95)

    elapsed_ms = int((time.time() - t0) * 1000)
    output_url = f"/output/{filename}"

    return {
        "success": True,
        "url": output_url,
        "filename": filename,
        "width": orig_w,
        "height": orig_h,
        "output_mode": output_mode,
        "used_model": used_model,
        "elapsed_ms": elapsed_ms,
    }


def process_matting_batch(
    image_sources: List[str],
    model_name: str = "ecommerce_solid",
    output_mode: str = "rgba",
    solid_color: str = "#FFFFFF",
    feather_radius: int = 0,
    erode_dilate: int = 0,
) -> Dict[str, Any]:
    """批量执行抠图任务。"""
    results = []
    total_t0 = time.time()
    for src in image_sources:
        res = process_matting(
            image_source=src,
            model_name=model_name,
            output_mode=output_mode,
            solid_color=solid_color,
            feather_radius=feather_radius,
            erode_dilate=erode_dilate,
        )
        results.append(res)
    total_elapsed = int((time.time() - total_t0) * 1000)
    return {
        "success": any(r.get("success") for r in results),
        "results": results,
        "total": len(results),
        "elapsed_ms": total_elapsed,
    }
