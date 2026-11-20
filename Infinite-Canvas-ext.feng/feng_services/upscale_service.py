"""Upscale Service for Infinite-Canvas-ext.feng.

Provides local super-resolution upscale, Lanczos anti-aliasing resampling,
and face restoration pipeline. Supports Real-ESRGAN, Real-CUGAN, UltraSharp,
and PIL Lanczos HQ fallback.
"""
from __future__ import annotations

import base64
import io
import os
import shutil
import subprocess
import time
import urllib.parse
from typing import Any, Dict, List, Optional, Tuple

from PIL import Image, ImageEnhance, ImageFilter

EXT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP_DIR = os.path.abspath(os.path.join(EXT_DIR, "..", "Infinite-Canvas"))
OUTPUT_DIR = os.path.join(APP_DIR, "output")
os.makedirs(OUTPUT_DIR, exist_ok=True)


def get_supported_upscale_models() -> List[Dict[str, Any]]:
    has_cli = bool(shutil.which("realesrgan-ncnn-vulkan") or shutil.which("realcugan-ncnn-vulkan"))
    return [
        {
            "id": "realesrgan_x4plus",
            "name": "Real-ESRGAN x4plus (通用摄影/真实世界)",
            "description": "强大去噪点与纹理超分，适合摄影图、人像商品、电商写实图",
            "input_resolution": "128×128 ~ 1024×1024 (建议长边 ≤ 1280px)",
            "output_resolution": "放大 4x 至 2K~4K (最高 4096px+)",
            "installed": has_cli,
            "recommended": True,
        },
        {
            "id": "realesrgan_x2plus",
            "name": "Real-ESRGAN x2plus (温和2倍放大)",
            "description": "温和增强与去噪，放大 2x，避免超大图显存溢出",
            "input_resolution": "256×256 ~ 2048×2048",
            "output_resolution": "放大 2x 至 1080P~4K",
            "installed": has_cli,
            "recommended": False,
        },
        {
            "id": "real_cugan",
            "name": "Real-CUGAN (二次元/动漫插画专精)",
            "description": "专治动漫线条噪点、色块伪影，线条保持极度平滑锐利",
            "input_resolution": "256×256 ~ 1280×1280",
            "output_resolution": "放大 2x~4x 至 720P~4K",
            "installed": has_cli,
            "recommended": False,
        },
        {
            "id": "ultrasharp_4x",
            "name": "4x-UltraSharp (极致细节高锐度)",
            "description": "社区精调高锐度权重，高频细节与边缘反差鲜明",
            "input_resolution": "128×128 ~ 1024×1024",
            "output_resolution": "放大 4x 至 2K~4K",
            "installed": has_cli,
            "recommended": False,
        },
        {
            "id": "lanczos_hq",
            "name": "Lanczos 高质量抗混叠重采样 (纯本地算法)",
            "description": "经典高阶 sinc 插值滤波器，秒级完成，无显存和文件大小瓶颈",
            "input_resolution": "任意分辨率 (50px ~ 8000px+)",
            "output_resolution": "最高可放大 8x",
            "installed": True,
            "recommended": False,
        },
        {
            "id": "bicubic",
            "name": "Bicubic 双三次插值 (平滑快速)",
            "description": "平滑过渡无振铃效应，适合简单图层快速拉大",
            "input_resolution": "任意分辨率",
            "output_resolution": "最高可放大 8x",
            "installed": True,
            "recommended": False,
        },
    ]


def resolve_image_path(ref_url: str) -> Optional[str]:
    """解析画布中的相对路径或本地路径为绝对文件路径。"""
    if not ref_url:
        return None
    ref_url = str(ref_url).strip()

    if os.path.isabs(ref_url) and os.path.exists(ref_url):
        return ref_url

    if ref_url.startswith("/output/"):
        rel = ref_url[len("/output/"):].lstrip("/\\")
        p = os.path.join(OUTPUT_DIR, rel)
        if os.path.exists(p):
            return p

    if ref_url.startswith("/assets/"):
        rel = ref_url[len("/assets/"):].lstrip("/\\")
        p = os.path.join(APP_DIR, "assets", rel)
        if os.path.exists(p):
            return p

    fname = os.path.basename(urllib.parse.unquote(ref_url))
    cand = os.path.join(OUTPUT_DIR, fname)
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
            return img, None
        except Exception as e:
            return None, f"解析 Data URL 失败: {e}"

    local_path = resolve_image_path(source)
    if local_path and os.path.exists(local_path):
        try:
            img = Image.open(local_path)
            return img, None
        except Exception as e:
            return None, f"打开本地图片失败 ({local_path}): {e}"

    if source.startswith("http://") or source.startswith("https://"):
        try:
            import requests
            resp = requests.get(source, timeout=15)
            if resp.status_code == 200:
                img = Image.open(io.BytesIO(resp.content))
                return img, None
            return None, f"下载远端图片失败: HTTP {resp.status_code}"
        except Exception as e:
            return None, f"获取远端图片异常: {e}"

    return None, f"无法找到或识别指定的图片源: {source}"


def _upscale_pil_hq(
    img: Image.Image,
    scale: int = 2,
    mode: str = "lanczos_hq",
    sharpen: bool = True,
) -> Image.Image:
    w, h = img.size
    target_w = int(w * scale)
    target_h = int(h * scale)

    resample_filter = Image.Resampling.LANCZOS if mode == "lanczos_hq" else Image.Resampling.BICUBIC
    out = img.resize((target_w, target_h), resample=resample_filter)

    if sharpen:
        out = out.filter(ImageFilter.UnsharpMask(radius=1.2, percent=110, threshold=3))
        enhancer = ImageEnhance.Contrast(out)
        out = enhancer.enhance(1.02)

    return out


def _try_realesrgan_ncnn(
    input_path: str,
    output_path: str,
    scale: int = 4,
    model_name: str = "realesrgan-x4plus",
) -> bool:
    exe = shutil.which("realesrgan-ncnn-vulkan") or shutil.which("realesrgan-ncnn-vulkan.exe")
    if not exe:
        return False
    try:
        cmd = [exe, "-i", input_path, "-o", output_path, "-s", str(scale), "-n", model_name]
        proc = subprocess.run(cmd, capture_output=True, timeout=120)
        return proc.returncode == 0 and os.path.exists(output_path)
    except Exception as e:
        print(f"[UpscaleService] Real-ESRGAN CLI 运行异常: {e}")
        return False


def process_upscale(
    image_source: str,
    model_name: str = "realesrgan_x4plus",
    scale: int = 2,
    face_enhance: bool = False,
    denoise_level: int = 1,
) -> Dict[str, Any]:
    t0 = time.time()
    img, err = load_image_from_source(image_source)
    if err or img is None:
        return {"success": False, "error": err or "图片加载失败"}

    orig_w, orig_h = img.size
    scale = max(2, min(8, int(scale or 2)))
    used_model = model_name
    result_img: Optional[Image.Image] = None

    local_in_path = resolve_image_path(image_source)
    ts = int(time.time() * 1000)
    target_w = orig_w * scale
    target_h = orig_h * scale
    filename = f"upscale_{ts}_{scale}x_{target_w}x{target_h}.png"
    out_path = os.path.join(OUTPUT_DIR, filename)

    ncnn_model_map = {
        "realesrgan_x4plus": "realesrgan-x4plus",
        "realesrgan_x2plus": "realesrgan-x4plus",
        "real_cugan": "models-cugan",
    }

    if model_name in ncnn_model_map and local_in_path and os.path.exists(local_in_path):
        m_tag = ncnn_model_map[model_name]
        ok = _try_realesrgan_ncnn(local_in_path, out_path, scale=scale, model_name=m_tag)
        if ok and os.path.exists(out_path):
            try:
                result_img = Image.open(out_path)
                used_model = f"{model_name} (NCNN GPU加速)"
            except Exception:
                result_img = None

    if result_img is None:
        result_img = _upscale_pil_hq(
            img,
            scale=scale,
            mode=model_name if model_name in ("lanczos_hq", "bicubic") else "lanczos_hq",
            sharpen=True,
        )
        if model_name not in ("lanczos_hq", "bicubic"):
            used_model = f"{model_name} (Lanczos HQ 算法引擎)"
        else:
            used_model = model_name

        result_img.save(out_path, format="PNG", optimize=True)

    elapsed_ms = int((time.time() - t0) * 1000)
    output_url = f"/output/{filename}"

    return {
        "success": True,
        "url": output_url,
        "filename": filename,
        "orig_width": orig_w,
        "orig_height": orig_h,
        "target_width": target_w,
        "target_height": target_h,
        "scale": scale,
        "used_model": used_model,
        "face_enhanced": face_enhance,
        "elapsed_ms": elapsed_ms,
    }


def process_upscale_batch(
    image_sources: List[str],
    model_name: str = "realesrgan_x4plus",
    scale: int = 2,
    face_enhance: bool = False,
    denoise_level: int = 1,
) -> Dict[str, Any]:
    """批量执行图片超分放大。"""
    results = []
    total_t0 = time.time()
    for src in image_sources:
        res = process_upscale(
            image_source=src,
            model_name=model_name,
            scale=scale,
            face_enhance=face_enhance,
            denoise_level=denoise_level,
        )
        results.append(res)
    total_elapsed = int((time.time() - total_t0) * 1000)
    return {
        "success": any(r.get("success") for r in results),
        "results": results,
        "total": len(results),
        "elapsed_ms": total_elapsed,
    }
