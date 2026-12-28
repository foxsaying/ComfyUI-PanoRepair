"""自研 360° 全景查看器节点 + 缺陷标记 / 多视角批量截图对比接口.

替代第三方 PanoramaViewerNode，特性：
- 主图输入 images（修复后），可选对比输入 before_images（修前原图），双图原地切换 / 叠化 / 分界擦除
- 支持自定义缺陷标记点（在弹窗里保存到后端 node 持久数据，下次打开还在）
- 支持一键按多个预置或自定义视角截图，后端自动拼接「左修前 | 右修后」对比图保存到硬盘目录
"""
from __future__ import annotations

import base64
import json
import os
import time
from io import BytesIO
from pathlib import Path

import numpy as np
import torch
from PIL import Image, ImageDraw, ImageFont
from aiohttp import web

import folder_paths
from server import PromptServer


def _tensor_to_pil(t):
    arr = t.detach().cpu().numpy()
    if arr.ndim == 4:
        arr = arr[0]
    arr = np.clip(arr * 255.0, 0, 255).astype(np.uint8)
    return Image.fromarray(arr)


class FoxPanoramaViewer:
    """自研 360 全景查看器：不修改图像数据，原样透传主图，同时在弹窗中提供球面浏览与批量截图。"""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "images": ("IMAGE", {"tooltip": "主图（例如修复后最终全景），在 360° 查看器中显示"}),
            },
            "optional": {
                "before_images": ("IMAGE", {"tooltip": "可选：修前原图。接入后可在查看器内一键切换修前/修后、叠化或分界擦除对比"}),
            },
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("image",)
    FUNCTION = "run"
    OUTPUT_NODE = True
    CATEGORY = "Fox/Panorama/Viewer"
    DESCRIPTION = "自研 360° 全景查看器：球面环视、缺陷标记点跳转、修前/修后对比与多视角批量截图拼图。"

    def run(self, images, before_images=None):
        # Save small thumbnails so ComfyUI shows standard preview thumbnails below the node
        results = []
        for t in images[:2]:
            pil = _tensor_to_pil(t)
            pil.thumbnail((3200, 1600), Image.LANCZOS)
            temp_dir = Path(folder_paths.get_temp_directory())
            temp_dir.mkdir(parents=True, exist_ok=True)
            fname = f"fox_pano_viewer_{int(time.time() * 1000)}_{len(results)}.png"
            pil.save(temp_dir / fname)
            results.append({"filename": fname, "subfolder": "", "type": "temp"})

        out = {"ui": {"images": results}, "result": (images,)}
        return out


NODE_CLASS_MAPPINGS = {"FoxPanoramaViewer": FoxPanoramaViewer}
NODE_DISPLAY_NAME_MAPPINGS = {"FoxPanoramaViewer": "Fox-Panorama 360 查看器（缺陷点·截图对比）"}

# ---------------- 持久存储：节点级标记与截图配置 ----------------
_STORE_FILE = Path(folder_paths.get_output_directory()) / "_fox_pano_viewer_store.json"


def _read_store() -> dict:
    try:
        return json.loads(_STORE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _write_store(d: dict) -> None:
    try:
        _STORE_FILE.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


@PromptServer.instance.routes.get("/fox_pano/store")
async def get_store(request):
    key = request.query.get("key", "")
    store = _read_store()
    return web.json_response({"ok": True, "data": store.get(key, None)})


@PromptServer.instance.routes.post("/fox_pano/store")
async def post_store(request):
    body = await request.json()
    key = str(body.get("key", ""))
    data = body.get("data")
    store = _read_store()
    store[key] = data
    _write_store(store)
    return web.json_response({"ok": True})


@PromptServer.instance.routes.post("/fox_pano/save_shots")
async def save_shots(request):
    """接收前端一组截图 PNG base64，保存原图并自动拼接对比大图.

    payload:
      {
        "folder": "可选自定义输出目录，为空则存 output/fox_pano_shots/<timestamp>",
        "prefix": "可选文件名前缀",
        "pairs": [
          {"label": "接缝视角", "before": "data:image/png;base64,...", "after": "data:image/png;base64,..."}
        ]
      }
    """
    try:
        body = await request.json()
    except Exception as e:
        return web.json_response({"ok": False, "error": f"invalid json: {e}"}, status=400)

    folder_raw = str(body.get("folder") or "").strip()
    prefix = "".join(c for c in str(body.get("prefix") or "pano_compare") if c not in r'\/:*?"<>|').strip() or "pano_compare"
    if folder_raw:
        out_dir = Path(folder_raw).expanduser()
    else:
        out_dir = Path(folder_paths.get_output_directory()) / "fox_pano_shots" / time.strftime("%Y%m%d_%H%M%S")
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
    except Exception as e:
        return web.json_response({"ok": False, "error": f"cannot create dir {out_dir}: {e}"}, status=400)

    def decode(b64: str) -> Image.Image:
        if "," in b64:
            b64 = b64.split(",", 1)[1]
        return Image.open(BytesIO(base64.b64decode(b64))).convert("RGB")

    pairs = body.get("pairs") or []
    saved_files = []
    pair_images = []
    for idx, item in enumerate(pairs):
        label = str(item.get("label") or f"视角{idx + 1}")
        has_before = bool(item.get("before"))
        im_after = decode(item["after"])
        im_before = decode(item["before"]) if has_before else None

        p_after = out_dir / f"{prefix}_{idx + 1:02d}_修后_{label}.png"
        im_after.save(p_after)
        saved_files.append(str(p_after))
        if im_before is not None:
            p_before = out_dir / f"{prefix}_{idx + 1:02d}_修前_{label}.png"
            im_before.save(p_before)
            saved_files.append(str(p_before))
        pair_images.append((label, im_before, im_after))

    # Build composite sheet: left = 修前, right = 修后 (if before exists), else just labeled shots
    comp_path = None
    if pair_images:
        max_w = max((im_a.width for _, _, im_a in pair_images), default=900)
        cell_w = min(max_w, 1200)
        # scale height proportionally
        sample = pair_images[0][2]
        ratio = sample.height / sample.width
        cell_h = int(round(cell_w * ratio))
        has_b = any(im_b is not None for _, im_b, _ in pair_images)
        ncols = 2 if has_b else 1
        header_h = 110
        row_title_h = 40
        cell_pad = 16
        row_h = row_title_h + cell_h + cell_pad
        sheet_w = ncols * cell_w + (ncols + 1) * cell_pad
        sheet_h = header_h + len(pair_images) * row_h + cell_pad
        sheet = Image.new("RGB", (sheet_w, sheet_h), (18, 22, 30))
        draw = ImageDraw.Draw(sheet)
        font = None
        for fpath in (r"C:\Windows\Fonts\msyhbd.ttc", r"C:\Windows\Fonts\msyh.ttc", r"C:\Windows\Fonts\arial.ttf"):
            if os.path.exists(fpath):
                try:
                    font = ImageFont.truetype(fpath, 24)
                    small = ImageFont.truetype(fpath, 20)
                    break
                except Exception:
                    pass
        if font is None:
            font = ImageFont.load_default()
            small = font

        draw.text((cell_pad, 14), f"{prefix} · 修前 vs 修后 同视角对比（共 {len(pair_images)} 个视角）", font=font, fill=(120, 225, 195))
        if has_b:
            draw.text((cell_pad, 54), "左列：修前原图", font=small, fill=(255, 196, 110))
            draw.text((cell_pad * 2 + cell_w, 54), "右列：修后全景", font=small, fill=(120, 225, 195))

        y = header_h
        for label, im_b, im_a in pair_images:
            draw.text((cell_pad, y), label, font=small, fill=(220, 228, 240))
            y_img = y + row_title_h
            if has_b:
                b_img = (im_b if im_b is not None else im_a).resize((cell_w, cell_h), Image.LANCZOS)
                sheet.paste(b_img, (cell_pad, y_img))
            a_img = im_a.resize((cell_w, cell_h), Image.LANCZOS)
            ax = cell_pad * 2 + cell_w if has_b else cell_pad
            sheet.paste(a_img, (ax, y_img))
            y += row_h

        comp_path = str(out_dir / f"{prefix}_对比汇总大图.png")
        sheet.save(comp_path)

    return web.json_response({
        "ok": True,
        "folder": str(out_dir),
        "sheet": comp_path,
        "count": len(pair_images),
        "files": saved_files,
    })
