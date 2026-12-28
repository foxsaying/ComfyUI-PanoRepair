"""全景修复 · ComfyUI 自定义节点.

三对节点（3 个方法 / 4 个使用场景）:
  接缝小修 · 准备 / 贴回   同场景、轻微像素错位: 裁方块重画, 只贴回 band 列
  接缝补洞 · 准备 / 贴回   两端是不同场景、缺内容: 转 180°→挖灰→外扩→只贴洞区(或整图)
  极点 · 准备 / 贴回       天顶/天底拉伸: 转透视窗重画→按覆盖角度投回

准备节点会把工作图写到 ComfyUI 的 input 目录, 供编辑链的底图 LoadImage 直接选择.
"""
import os

import numpy as np
import torch
from PIL import Image

import folder_paths

POLE_CHOICES = ["天顶 (抬头)", "天底 (低头)"]
PASTE_MODES = ["只贴洞区", "整图"]
POLE_MARGIN = 15.0  # 透视窗在覆盖区外多留的余量 (度)


# ---------------- 基础 ----------------
import time as _time
from pathlib import Path as _Path


def _with_preview_ui(ret, pano, tag):
    """把当前节点收到的全景原图（panorama_image）以高清临时预览图返回给前端，
    使 ComfyUI 前端在节点执行完成后能在 app.nodeOutputs 中拿到这张真实图片，供 360 区域预览直接显示。"""
    try:
        arr = pano[0].detach().cpu().numpy()
        arr = (np.clip(arr, 0, 1) * 255.0).astype(np.uint8)
        im = Image.fromarray(arr)
        if im.width > 3200:
            im = im.resize((3200, int(round(im.height * 3200.0 / im.width))), Image.LANCZOS)
        tmp_dir = _Path(folder_paths.get_temp_directory())
        tmp_dir.mkdir(parents=True, exist_ok=True)
        fname = f"pano_prev_{tag}_{int(_time.time() * 1000)}.png"
        im.save(tmp_dir / fname, compress_level=3)
        return {"ui": {"images": [{"filename": fname, "subfolder": "", "type": "temp"}]}, "result": ret}
    except Exception as e:
        print(f"[PanoRepair] preview ui emit warning ({tag}): {e}")
        return ret


def _to_np(img):
    return np.asarray(img[0].detach().cpu().numpy(), np.float32)


def _to_tensor(a):
    return torch.from_numpy(np.clip(a, 0.0, 1.0).astype(np.float32))[None, ...]


def _save_input(name, a):
    d = folder_paths.get_input_directory()
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, os.path.basename(name))
    Image.fromarray((np.clip(a, 0, 1) * 255).astype(np.uint8)).save(p)
    return p


def _resize(a, w, h):
    return np.asarray(Image.fromarray((np.clip(a, 0, 1) * 255).astype(np.uint8)).resize((w, h), Image.LANCZOS),
                      np.float32) / 255.0


def _fov_from(cover, feather):
    """透视窗 fov: 必须覆盖 覆盖角+羽化 再加余量; 默认 20+20 → 110."""
    return max(60.0, min(140.0, 2.0 * (cover + feather + POLE_MARGIN)))


def e2p(img, out_w, out_h, fov_deg, yaw_deg=0.0, pitch_deg=0.0):
    """等距柱状 → 透视窗. pitch>0 抬头."""
    h_src, w_src = img.shape[:2]
    f = (out_w / 2) / np.tan(np.deg2rad(fov_deg) / 2)
    xs = np.arange(out_w) - out_w / 2 + 0.5
    ys = np.arange(out_h) - out_h / 2 + 0.5
    xx, yy = np.meshgrid(xs, ys)
    d = np.stack([xx, -yy, np.full_like(xx, f)], -1).reshape(-1, 3)
    d /= np.linalg.norm(d, axis=-1, keepdims=True)
    p, y = np.deg2rad(pitch_deg), np.deg2rad(yaw_deg)
    Rx = np.array([[1, 0, 0], [0, np.cos(p), np.sin(p)], [0, -np.sin(p), np.cos(p)]], np.float32)
    Ry = np.array([[np.cos(y), 0, np.sin(y)], [0, 1, 0], [-np.sin(y), 0, np.cos(y)]], np.float32)
    d = d @ (Ry @ Rx).T
    u = (np.arctan2(d[:, 0], d[:, 2]) / (2 * np.pi) + 0.5) * w_src
    v = (0.5 - np.arcsin(np.clip(d[:, 1], -1, 1)) / np.pi) * h_src
    uf, vf = np.floor(u), np.clip(np.floor(v), 0, h_src - 1)
    fu, fv = (u - uf)[:, None], (v - vf)[:, None]
    v1 = np.clip(vf.astype(np.int64) + 1, 0, h_src - 1)
    u0 = uf.astype(np.int64) % w_src
    out = (((img[vf.astype(np.int64), u0] * (1 - fu) + img[vf.astype(np.int64), (u0 + 1) % w_src] * fu) * (1 - fv)
            + (img[v1, u0] * (1 - fu) + img[v1, (u0 + 1) % w_src] * fu) * fv))
    return out.reshape(out_h, out_w, 3)


def persp_to_equirect(persp, w_eq, h_eq, fov_deg, yaw_deg=0.0, pitch_deg=0.0):
    """透视窗 → equirect (只覆盖相机视野), 返回 (equirect_rgb, coverage)."""
    h_p, w_p = persp.shape[:2]
    f = (w_p / 2) / np.tan(np.deg2rad(fov_deg) / 2)
    u = (np.arange(w_eq) + 0.5) / w_eq
    v = (np.arange(h_eq) + 0.5) / h_eq
    lon = (u - 0.5) * 2 * np.pi
    lat = (0.5 - v) * np.pi
    lon2, lat2 = np.meshgrid(lon, lat)
    d = np.stack([np.cos(lat2) * np.sin(lon2), np.sin(lat2), np.cos(lat2) * np.cos(lon2)], -1).reshape(-1, 3)
    p, y = np.deg2rad(pitch_deg), np.deg2rad(yaw_deg)
    Rx = np.array([[1, 0, 0], [0, np.cos(p), np.sin(p)], [0, -np.sin(p), np.cos(p)]], np.float32)
    Ry = np.array([[np.cos(y), 0, np.sin(y)], [0, 1, 0], [-np.sin(y), 0, np.cos(y)]], np.float32)
    dc = d @ (Ry @ Rx)
    x_c, y_c, z_c = dc[:, 0], dc[:, 1], dc[:, 2]
    zz = np.maximum(z_c, 1e-6)
    px = f * x_c / zz + w_p / 2
    py = h_p / 2 - f * y_c / zz
    cov = (z_c > 1e-6) & (px >= 0) & (px < w_p - 1) & (py >= 0) & (py < h_p - 1)
    x0 = np.clip(np.floor(px).astype(int), 0, w_p - 2)
    y0 = np.clip(np.floor(py).astype(int), 0, h_p - 2)
    fx = (px - x0)[:, None]
    fy = (py - y0)[:, None]
    a, b = persp[y0, x0], persp[y0, x0 + 1]
    c, d2 = persp[y0 + 1, x0], persp[y0 + 1, x0 + 1]
    out = a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d2 * fx * fy
    return out.reshape(h_eq, w_eq, 3), cov.reshape(h_eq, w_eq)


def _seam_stats(a):
    h = a.shape[0]
    band = a[h // 4: h * 3 // 4]
    seam = float(np.abs(band[:, -1] - band[:, 0]).mean() * 255)
    med = float(np.median(np.abs(np.diff(band, axis=1)).mean(0)) * 255)
    return seam, med


def _detail(a):
    g = a.mean(2) * 255
    lap = g[:-2, 1:-1] + g[2:, 1:-1] + g[1:-1, :-2] + g[1:-1, 2:] - 4 * g[1:-1, 1:-1]
    return float(lap.var())


def _paste_edges(pano, band_img, feather, y0=None):
    """把一条竖带的左右两半贴到全景的最后/最前 N 列 (接缝在正中), 远端羽化.

    band_img 的高度 = 要贴的行数: 小修方块只覆盖中间 ws 行, 不拉伸; 补洞是整高.
    y0=None 时按 band 高度在垂直方向居中.
    """
    h, w = pano.shape[:2]
    bh, bw = band_img.shape[:2]
    if bh > h:
        band_img = _resize(band_img, bw, h)
        bh = h
    if y0 is None:
        y0 = (h - bh) // 2
    y0 = max(0, min(y0, h - bh))
    half = bw // 2
    if half * 2 > w:
        half = w // 2
        band_img = band_img[:, bw // 2 - half: bw // 2 + half]
    f = max(0, min(feather, half - 1))
    new = pano.copy()
    wr = np.ones((1, half, 1), np.float32)
    if f:
        wr[:, :f] = np.linspace(0, 1, f, endpoint=False)[None, :, None]
    new[y0:y0 + bh, w - half:] = pano[y0:y0 + bh, w - half:] * (1 - wr) + band_img[:, :half] * wr
    wl = np.ones((1, half, 1), np.float32)
    if f:
        wl[:, -f:] = np.linspace(1, 0, f, endpoint=False)[None, :, None]
    new[y0:y0 + bh, :half] = pano[y0:y0 + bh, :half] * (1 - wl) + band_img[:, half:] * wl
    return new


def _wrap_smooth(a, k=8, passes=3):
    """贴回后在 wrap 两侧做几列加权平滑, 去掉模型中线留下的 1~2px 亮/暗线."""
    if k <= 0:
        return a
    out = a.copy()
    h, w = out.shape[:2]
    k = min(k, w // 4)
    for _ in range(passes):
        src = out.copy()
        for i in range(k):
            out[:, i] = 0.25 * src[:, (i - 1) % w] + 0.5 * src[:, i % w] + 0.25 * src[:, (i + 1) % w]
            out[:, w - 1 - i] = (0.25 * src[:, (w - 2 - i) % w] + 0.5 * src[:, (w - 1 - i) % w]
                                 + 0.25 * src[:, (w - i) % w])
    return out


# ---------------- 接缝小修 ----------------
class PanoSeamPrepare:
    """接缝小修: 以接缝为中心裁工作方块, 供编辑链重画."""

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "pano": ("IMAGE", {"tooltip": "原始 2:1 全景图"}),
            "width_pct": ("FLOAT", {"default": 30.0, "min": 5.0, "max": 100.0, "step": 1.0,
                                    "tooltip": "方块宽度 = 全景宽度的百分之多少 (以接缝为中心).\n"
                                               "默认 30% ≈ 20MP 图上 1940px, 缩到 1024 给编辑链;\n"
                                               "越小改动越少, 越大模型看到的上下文越多"}),
            "height_pct": ("FLOAT", {"default": 55.0, "min": 5.0, "max": 100.0, "step": 1.0,
                                     "tooltip": "方块高度 = 全景高度的百分之多少 (默认 55%, 与宽度凑成\n"
                                                "接近 1024² 的工作方块). 缺陷偏上/下时配合 y_off 移动"}),
            "work_mp": ("FLOAT", {"default": 1.0, "min": 0.25, "max": 4.0, "step": 0.25,
                                  "tooltip": "交给编辑链的工作分辨率 (MP), 默认 1MP=1024².\n"
                                             "越大细节越多越慢; 输出会自动缩回原尺寸贴回"}),
            "carve_pct": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 50.0, "step": 0.5,
                                    "tooltip": "挖缝宽度 = 方块宽度的百分比: 把中央这一条涂成纯灰,\n"
                                               "让编辑链按『外扩补洞』处理.\n"
                                               "0=不挖 (仅适合纯表面: 白墙/天空/地面);\n"
                                               "缝切到了物体 (牌子/装饰/格线) 时建议 9.4\n"
                                               "(= 1MP 方块上的 96px, 与全部实测数字同一口径)"}),
            "y_off": ("FLOAT", {"default": 0.0, "min": -100.0, "max": 100.0, "step": 1.0,
                                "tooltip": "方块中心的垂直偏移, 全景高度的百分比 (0=正中).\n"
                                           "天花板交界在上方就填负值 (如 -15 = 上移 15% 高度).\n"
                                           "贴回节点必须填同一个值."}),
            "save_name": ("STRING", {"default": "pano_seam_sq.png",
                                     "tooltip": "另存到 ComfyUI input/ 的文件名"}),
        }}

    RETURN_TYPES = ("IMAGE", "INT", "INT", "INT")
    RETURN_NAMES = ("接缝方块", "y0", "方块宽", "方块高")
    FUNCTION = "run"
    DEPRECATED = True
    OUTPUT_NODE = True
    CATEGORY = "全景修复/接缝"
    DESCRIPTION = ("同场景、轻微错位: 左半=原图右端, 右半=原图左端, 接缝在正中.\n"
                   "方块大小用百分比定义 (宽 width_pct% × 高 height_pct%), 与分辨率无关:\n"
                   "20MP / 4MP 图都能用同一套占比. 默认 30%×55% ≈ 1MP 工作方块.\n"
                   "carve_pct>0 时中央竖带涂灰 #808080 — 实测『挖洞补内容』才能合并被缝切开的\n"
                   "物体 (比值 1.1~1.5), 『说理式』提示词 (连续照片/配对合并) 全部无效 (2.7~3.4).")

    def run(self, pano, width_pct, height_pct, work_mp, carve_pct=0.0, y_off=0.0, save_name="pano_seam_sq.png"):
        a = _to_np(pano)
        h, w = a.shape[:2]
        # 目标: 原始方块尺寸由占比决定, 再缩放到 work_mp
        bw = max(64, (int(round(w * width_pct / 100.0)) // 32) * 32)
        bh = max(64, (int(round(h * height_pct / 100.0)) // 32) * 32)
        bh = min(bh, h)
        mp = max(0.05, work_mp)
        scale = (mp * 1048576.0 / (bw * bh)) ** 0.5  # 1MP ≡ 1024² (与实测口径一致)
        vw = max(64, (int(round(bw * scale)) // 32) * 32)
        vh = max(64, (int(round(bh * scale)) // 32) * 32)
        # 中心 y (y_off 是全景高度百分比)
        yc = h // 2 + int(round(h * y_off / 100.0))
        y0 = max(0, min(yc - bh // 2, h - bh))
        x0 = w - bw // 2  # 以缝为中心: 左半=原图右端
        left = a[y0:y0 + bh, x0:]
        right = a[y0:y0 + bh, :bw - left.shape[1]]
        crop_full = np.concatenate([left, right], axis=1)
        crop = _resize(crop_full, vw, vh)
        cw = max(0, min((int(round(vw * carve_pct / 100.0)) // 2) * 2, vw - 64))
        if cw:
            c0 = vw // 2
            crop[:, c0 - cw // 2: c0 + cw // 2] = 128.0 / 255.0
        path = _save_input(save_name, crop)
        print(f"[全景修复] 小修方块 原始 {bw}x{bh}@y{y0} ({width_pct:.0f}%x{height_pct:.0f}%) "
              f"→ 工作 {vw}x{vh} (~{mp:g}MP) carve={cw}px ({carve_pct:g}%) 已保存: {path}")
        return (_to_tensor(crop), y0, bw, bh)


class PanoSeamApply:
    """接缝小修: 把编辑结果中间 band 列贴回全景两端."""

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "pano": ("IMAGE", {"tooltip": "原始全景 (贴回目标)"}),
            "edited": ("IMAGE", {"tooltip": "编辑链输出"}),
            "y0": ("INT", {"default": 1104, "min": 0, "max": 16384, "step": 1,
                           "tooltip": "准备节点输出的 y0 — 直接连线, 不用手填"}),
            "block_w": ("INT", {"default": 1024, "min": 64, "max": 16384, "step": 1,
                                "tooltip": "准备节点输出的方块宽 — 直接连线"}),
            "block_h": ("INT", {"default": 1024, "min": 64, "max": 16384, "step": 1,
                                "tooltip": "准备节点输出的方块高 — 直接连线"}),
            "band_pct": ("FLOAT", {"default": 11.0, "min": 0.5, "max": 100.0, "step": 0.5,
                                   "tooltip": "贴回宽度 = 方块宽度的百分比 (缝两侧各一半, 共 band 列).\n"
                                              "默认 11% ≈ 1MP 方块上 112px; 只需盖住重画区域,\n"
                                              "越小原图保留越多"}),
            "feather_px": ("INT", {"default": 16, "min": 0, "max": 256, "step": 4,
                                   "tooltip": "贴回带远端的羽化像素 (全景原始分辨率上)"}),
            "wrap_blend": ("INT", {"default": 8, "min": 0, "max": 64, "step": 2,
                                   "tooltip": "贴回后跨接缝的平滑列数 (去掉模型中线留下的 1~2px 亮线), 0=关闭"}),
        }, "optional": {
            "vertical_feather_px": ("INT", {"default": 0, "min": 0, "max": 256, "step": 4,
                                           "tooltip": "修复带上下边缘的羽化像素 (原图分辨率).\n"
                                                      "0=保持旧版硬切; 可试 32 缓和横向边界.\n"
                                                      "会混回原图, 过宽可能重影; 不会修正内容错位."}),
        }}

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("修好的全景",)
    FUNCTION = "run"
    DEPRECATED = True
    CATEGORY = "全景修复/接缝"
    DESCRIPTION = ("把编辑结果缩回方块原始尺寸, 取中间 band 列贴回全景两端, 接缝在正中.\n"
                   "垂直只贴 y0~y0+block_h 那一段 (与准备端连线自动对齐), 其余行不动.\n"
                   "只适用于同一场景的轻微错位; 两端内容不同请用「接缝补洞」.")

    def run(self, pano, edited, y0, block_w, block_h, band_pct, feather_px, wrap_blend=8,
            vertical_feather_px=0):
        p = _to_np(pano)
        e = _to_np(edited)
        h, w = p.shape[:2]
        bw = max(64, min(int(block_w), w))
        bh = max(64, min(int(block_h), h))
        if e.shape[0] != bh or e.shape[1] != bw:
            e = _resize(e, bw, bh)
        band = max(8, (int(round(bw * band_pct / 100.0)) // 2) * 2)
        band = min(band, (bw // 2) * 2)
        half = band // 2
        strip = e[:, bw // 2 - half: bw // 2 + half]
        y0c = max(0, min(int(y0), h - bh))
        new = _paste_edges(p, strip, feather_px, y0=y0c)
        vf = max(0, min(int(vertical_feather_px), bh // 2))
        if vf:
            weight = np.ones((bh, 1, 1), np.float32)
            ramp = np.arange(vf, dtype=np.float32) / vf
            if y0c > 0:
                weight[:vf, 0, 0] = ramp
            if y0c + bh < h:
                weight[-vf:, 0, 0] = ramp[::-1]
            # 只融合贴回带; 上下没有外部原图的全景边缘不衰减.
            for xs in (slice(0, half), slice(w - half, w)):
                original = p[y0c:y0c + bh, xs]
                repaired = new[y0c:y0c + bh, xs]
                new[y0c:y0c + bh, xs] = np.where(
                    weight < 1, original + (repaired - original) * weight, repaired)
        new = _wrap_smooth(new, wrap_blend)
        sb, mb = _seam_stats(p)
        sa, ma = _seam_stats(new)
        print(f"[全景修复] 小修 贴回 band={band}px 行 y{y0c}~{y0c + bh} | "
              f"接缝 {sb:.2f} → {sa:.2f} /255 | 自然列差 {mb:.2f} → {ma:.2f} | "
              f"比值 {sb / max(mb, 1e-6):.1f} → {sa / max(ma, 1e-6):.1f}")
        return (_to_tensor(new),)


# ---------------- 接缝补洞 ----------------
class PanoWedgePrepare:
    """接缝补洞: 转 180° 让接缝到正中, 挖掉一块涂灰, 交给外扩重画."""

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "pano": ("IMAGE", {"tooltip": "原始 2:1 全景图"}),
            "wedge_deg": ("INT", {"default": 30, "min": 5, "max": 90, "step": 1,
                                  "tooltip": "挖掉多少度 (缺多少内容补多少; 这是改动量的硬下限)"}),
            "work_mp": ("FLOAT", {"default": 4.0, "min": 1.0, "max": 16.0, "step": 0.5,
                                  "tooltip": "交给重绘的分辨率 (MP); 越大越清晰越慢"}),
            "save_name": ("STRING", {"default": "pano_wedge.png",
                                     "tooltip": "另存到 ComfyUI input/ 的文件名"}),
        }}

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("挖洞全景",)
    FUNCTION = "run"
    DEPRECATED = True
    OUTPUT_NODE = True
    CATEGORY = "全景修复/接缝"
    DESCRIPTION = ("两端本来是不同场景时用这个 (小带修不了).\n"
                   "把全景转 180° 让接缝到画面正中, 以它为中心挖掉 wedge_deg 度涂纯灰 #808080.\n"
                   "编辑链用 Outpaint (外扩) 指令把灰洞画满; 再用「接缝补洞·贴回」贴回.\n"
                   "注意: 洞宽是改动量的硬下限; 贴回宽度不能小于它.")

    def run(self, pano, wedge_deg, work_mp, save_name):
        a = _to_np(pano)
        h, w = a.shape[:2]
        px = int(round(w * wedge_deg / 360.0))
        px = max(32, min(px, w - 64))
        px = (px // 2) * 2
        rolled = np.roll(a, w // 2, axis=1)
        x0 = w // 2
        rolled[:, x0 - px // 2: x0 + px // 2] = 128.0 / 255.0
        # 缩放到 work_mp (保持 2:1, 32 对齐)
        tw = int(round((work_mp * 1e6 * 2) ** 0.5))
        th = int(round(tw / 2))
        tw = max(256, (tw // 32) * 32)
        th = max(128, (th // 32) * 32)
        out = _resize(rolled, tw, th)
        path = _save_input(save_name, out)
        print(f"[全景修复] 补洞: 挖掉 {wedge_deg}° = {px}px, 转 180°, 输出 {tw}x{th} ({work_mp}MP) → {path}")
        return (_to_tensor(out),)


class PanoWedgeApply:
    """接缝补洞: 把补好的洞区贴回原图 (或整图输出)."""

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "pano": ("IMAGE", {"tooltip": "原始全景 (贴回目标, 保持它的大小/像素)"}),
            "edited": ("IMAGE", {"tooltip": "编辑链输出 (挖洞全景的重绘结果, 已是转过 180° 的)"}),
            "wedge_deg": ("INT", {"default": 30, "min": 5, "max": 90, "step": 1,
                                  "tooltip": "与「接缝补洞·准备」一致"}),
            "paste": (PASTE_MODES, {"default": PASTE_MODES[0],
                                    "tooltip": "只贴洞区 = 其余像素一个不动; 整图 = 输出整张重绘图"}),
            "feather": ("INT", {"default": 64, "min": 0, "max": 256, "step": 8,
                                "tooltip": "洞区两侧的羽化像素 (只贴洞区时用)"}),
            "wrap_blend": ("INT", {"default": 8, "min": 0, "max": 64, "step": 2,
                                   "tooltip": "只贴洞区时, 贴回后跨接缝的平滑列数, 0=关闭"}),
        }}

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("修好的全景",)
    FUNCTION = "run"
    DEPRECATED = True
    CATEGORY = "全景修复/接缝"
    DESCRIPTION = ("只贴洞区 (默认): 从重绘结果取中间 wedge_deg 度对应的竖带, 缩放到原图尺寸后贴回\n"
                   "全景的接缝处, 其余像素完全不动.\n"
                   "整图: 把重绘结果转回原位直接输出 (整图会被重绘, 分辨率=重绘档位).\n"
                   "洞区内容是新画的, 边缘略软; 需要更锐可把 work_mp 调高.")

    def run(self, pano, edited, wedge_deg, paste, feather, wrap_blend=8):
        p = _to_np(pano)
        e = _to_np(edited)
        h, w = p.shape[:2]
        if paste == PASTE_MODES[1]:  # 整图
            out = np.roll(e, -e.shape[1] // 2, axis=1)
            sa, ma = _seam_stats(out)
            print(f"[全景修复] 补洞(整图): 输出 {out.shape[1]}x{out.shape[0]} | 新接缝 {sa:.2f}/255 (自然 {ma:.2f})")
            return (_to_tensor(out),)
        band_orig = int(round(w * wedge_deg / 360.0))
        band_orig = max(64, min(band_orig, w // 2))
        band_orig = (band_orig // 2) * 2
        ew = e.shape[1]
        band_e = max(32, min(int(round(ew * wedge_deg / 360.0)), ew // 2))
        band_e = (band_e // 2) * 2
        strip = e[:, ew // 2 - band_e // 2: ew // 2 + band_e // 2]
        strip = _resize(strip, band_orig, h)
        new = _paste_edges(p, strip, feather)
        new = _wrap_smooth(new, wrap_blend)
        # 指标: 洞区外应完全不动; 两侧边界连续性
        diff = np.abs(new - p).mean(2)
        mask = np.zeros(w, bool)
        mask[:band_orig // 2] = True
        mask[w - band_orig // 2:] = True
        print(f"[全景修复] 补洞(只贴洞区): 带 {band_orig}px | 洞区内变化 {diff[:, mask].mean():.2f} | 洞区外 {diff[:, ~mask].mean():.4f}")
        for name, x in (("左边界", band_orig // 2), ("右边界", w - band_orig // 2)):
            d0 = float(np.abs(p[h // 4:h * 3 // 4, x - 1] - p[h // 4:h * 3 // 4, x]).mean() * 255)
            d1 = float(np.abs(new[h // 4:h * 3 // 4, x - 1] - new[h // 4:h * 3 // 4, x]).mean() * 255)
            print(f"    {name} x={x}: 原 {d0:.2f} → 补后 {d1:.2f}")
        return (_to_tensor(new),)


# ---------------- 极点 ----------------
class PanoPolePrepare:
    """极点: 把天顶/天底转成普通透视窗, 供重画."""

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "pano": ("IMAGE", {"tooltip": "原始 2:1 全景图"}),
            "pole": (POLE_CHOICES, {"default": POLE_CHOICES[0], "tooltip": "修天顶还是天底"}),
            "cover_deg": ("INT", {"default": 20, "min": 5, "max": 60, "step": 1,
                                  "tooltip": "覆盖角度: 距极点多少度以内完全替换 (越大改得越多)"}),
            "feather_deg": ("INT", {"default": 20, "min": 0, "max": 45, "step": 1,
                                    "tooltip": "羽化角度: 覆盖区外多宽过渡回原图"}),
            "size": ("INT", {"default": 1024, "min": 256, "max": 2048, "step": 32}),
            "save_prefix": ("STRING", {"default": "pano_pole"}),
        }, "optional": {
            "carve_pct": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 90.0, "step": 0.5,
                                    "tooltip": ">0 时中央涂灰圆盘盖住缺陷区 (接缝小修同款配方);\n"
                                               "盘角半径=carve_pct, 应略大于 cover_deg; 0=整窗原图直送"}),
        }}

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("极点透视窗",)
    FUNCTION = "run"
    DEPRECATED = True
    OUTPUT_NODE = True
    CATEGORY = "全景修复/极点"
    DESCRIPTION = ("天顶/天底在 equirect 里被拉成放射条纹, 换成普通视角再重画.\n"
                   "fov 由 覆盖角度+羽化角度+15° 自动推导 (默认 20+20 → fov 110°), 控制台会打印.\n"
                   "carve_pct>0 时中央涂灰圆盘盖住缺陷区 — 实测整窗直送会导致模型整窗重画\n"
                   "(偏色/发明内容/尺度漂移), 涂灰挖洞才能锚定周围内容 (接缝小修同款配方).\n"
                   "只适合天空/天花板/地面这类内容单调的极点; 极点里有人脸/人物不要用 (会重影).")

    def run(self, pano, pole, cover_deg, feather_deg, size, save_prefix, carve_pct=0.0):
        a = _to_np(pano)
        pitch = 90.0 if pole == POLE_CHOICES[0] else -90.0
        fov = _fov_from(cover_deg, feather_deg)
        s = max(64, (min(size, a.shape[0]) // 32) * 32)
        view = e2p(a, s, s, fov, 0.0, pitch)
        # carve_pct>0: 涂灰圆盘盖住缺陷极点区 (与接缝小修 carve 同一配方).
        # 盘半径按覆盖角算: 窗内 fov/2 对应到相机平面, cover_deg 处的半径占比 = tan(cover)/tan(fov/2).
        cd = max(0.0, min(float(carve_pct), 90.0))
        if cd > 0:
            hh, ww = view.shape[:2]
            cy, cx = hh / 2.0, ww / 2.0
            r_px = (min(hh, ww) / 2.0) * (np.tan(np.deg2rad(cd)) / np.tan(np.deg2rad(fov) / 2.0))
            yy, xx = np.mgrid[0:hh, 0:ww]
            disc = ((yy + 0.5 - cy) ** 2 + (xx + 0.5 - cx) ** 2) <= (r_px * r_px)
            view[disc] = 128.0 / 255.0
        name = f"{save_prefix}_{'up' if pitch > 0 else 'down'}.png"
        path = _save_input(name, view)
        print(f"[全景修复] {pole} 透视窗 {s}x{s} | 覆盖 {cover_deg}° 羽化 {feather_deg}° → fov {fov:.0f}° | "
              f"carve盘 {cd:.0f}°→{int(r_px) if cd > 0 else 0}px | {path}")
        return (_to_tensor(view),)


class PanoPoleApply:
    """极点: 把编辑后的透视窗按角度投回, 覆盖区替换、羽化区平滑过渡."""

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "pano": ("IMAGE", {"tooltip": "原始全景 (贴回目标)"}),
            "edited": ("IMAGE", {"tooltip": "编辑链输出 (极点透视窗的重绘结果)"}),
            "pole": (POLE_CHOICES, {"default": POLE_CHOICES[0], "tooltip": "与极点·准备一致"}),
            "cover_deg": ("INT", {"default": 20, "min": 5, "max": 60, "step": 1,
                                  "tooltip": "与极点·准备一致"}),
            "feather_deg": ("INT", {"default": 20, "min": 0, "max": 45, "step": 1,
                                    "tooltip": "与极点·准备一致"}),
        }}

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("修好的全景",)
    FUNCTION = "run"
    DEPRECATED = True
    CATEGORY = "全景修复/极点"
    DESCRIPTION = ("按同一套相机参数把编辑结果反投影回 equirect:\n"
                   "距极点 cover_deg 以内用新内容, cover_deg~cover+feather 之间 smoothstep 过渡.\n"
                   "fov 与「极点·准备」自动一致 (同一公式), 控制台打印实际值.")

    def run(self, pano, edited, pole, cover_deg, feather_deg):
        p = _to_np(pano)
        e = _to_np(edited)
        h, w = p.shape[:2]
        pitch = 90.0 if pole == POLE_CHOICES[0] else -90.0
        fov = _fov_from(cover_deg, feather_deg)
        before = e2p(p, e.shape[1], e.shape[0], fov, 0.0, pitch)
        cap, cov = persp_to_equirect(e, w, h, fov, 0.0, pitch)
        b0, b1 = 90.0 - cover_deg, 90.0 - (cover_deg + feather_deg)
        sign = 1.0 if pitch > 0 else -1.0
        lat = (0.5 - (np.arange(h) + 0.5) / h) * np.pi
        el = np.degrees(lat)[:, None] * sign
        if feather_deg > 0:
            t = np.clip((el - b1) / feather_deg, 0, 1)
        else:
            t = (el >= b0).astype(np.float64)
        wgt = (t * t * (3 - 2 * t)) * cov
        new = p * (1 - wgt[..., None]) + cap * wgt[..., None]
        print(f"[全景修复] 极点 覆盖 {cover_deg}° 羽化 {feather_deg}° → fov {fov:.0f}° | 融合 {b1 * sign:.0f}°~{b0 * sign:.0f}° | 纹理能量 {_detail(before):.0f} → {_detail(e):.0f}")
        return (_to_tensor(new),)


# ---------------- Fox 英文命名适配器 ----------------
# 机器可读的枚举值保持英文，便于工作流/API 稳定迁移；节点说明和 tooltip 使用中文。
FOX_POLE_CHOICES = ["Zenith (Up)", "Nadir (Down)"]
FOX_APPLY_MODES = ["Repair Area Only", "Full Image"]


def _english_inputs(schema, names, tooltips):
    """只改输入键名和界面说明，不改变顺序、默认值或数值范围。"""
    return {
        section: {
            names.get(key, key): (kind, {**options, "tooltip": tooltips[names.get(key, key)]})
            for key, (kind, options) in inputs.items()
        }
        for section, inputs in schema.items()
    }


class FoxPanoramaSeamRepairPrepare(PanoSeamPrepare):
    DEPRECATED = False
    CATEGORY = "Fox/Panorama/Seam"
    RETURN_NAMES = ("seam_crop_image", "crop_y_px", "crop_width_px", "crop_height_px")
    DESCRIPTION = ("围绕全景接缝裁出工作方块，用于修复同一场景中的轻微错位。方块左半来自全景右端，右半来自全景左端。"
                   "可选将中央竖条涂成灰色，供外扩重绘使用。编辑完成后，将裁窗尺寸输出连接到 Fox-Panorama Seam Repair Apply。")

    @classmethod
    def INPUT_TYPES(cls):
        return _english_inputs(PanoSeamPrepare.INPUT_TYPES(), {
            "pano": "panorama_image", "width_pct": "crop_width_pct", "height_pct": "crop_height_pct",
            "work_mp": "work_megapixels", "carve_pct": "carve_width_pct",
            "y_off": "vertical_offset_pct", "save_name": "filename",
        }, {
            "panorama_image": "原始 2:1 等距柱状全景图。",
            "crop_width_pct": "工作方块宽度占原始全景宽度的百分比，以接缝为中心裁切。比例越大，模型看到的上下文越多。",
            "crop_height_pct": "工作方块高度占原始全景高度的百分比。缺陷偏上或偏下时，用 vertical_offset_pct 移动裁切中心。",
            "work_megapixels": "交给编辑链的工作分辨率：1 单位 = 1,048,576 像素（1024²），不是 1,000,000。宽高会对齐到 32 的倍数；贴回节点会缩回原裁窗尺寸。",
            "carve_width_pct": "灰色挖缝宽度占工作裁窗宽度的百分比。0=不挖；1024 像素宽的工作窗中，9.4 约等于 96 像素。缝切到物体时可挖灰，让模型按外扩方式补齐。",
            "vertical_offset_pct": "裁切中心相对原始全景高度的垂直偏移百分比。0=居中；负值向上移动，例如 -15 表示上移全景高度的 15%。贴回位置由输出 crop_y_px 自动提供。",
            "filename": "写入 ComfyUI input 目录的文件名，供编辑链中的 LoadImage 选择。",
        })

    def run(self, panorama_image, crop_width_pct, crop_height_pct, work_megapixels,
            carve_width_pct=0.0, vertical_offset_pct=0.0, filename="pano_seam_sq.png"):
        _ret = super().run(pano=panorama_image, width_pct=crop_width_pct, height_pct=crop_height_pct,
                           work_mp=work_megapixels, carve_pct=carve_width_pct,
                           y_off=vertical_offset_pct, save_name=filename)
        return _with_preview_ui(_ret, panorama_image, "node")


class FoxPanoramaSeamRepairApply(PanoSeamApply):
    DEPRECATED = False
    CATEGORY = "Fox/Panorama/Seam"
    RETURN_NAMES = ("repaired_panorama_image",)
    DESCRIPTION = ("将编辑后的工作方块缩回原始尺寸，只把中央竖带贴回全景接缝。"
                   "请把准备节点输出的 crop_y_px、crop_width_px、crop_height_px 直接连入。"
                   "只会修改选定的纵向裁切范围；接缝平滑可能影响其它行。两端属于不同场景时，请改用 Seam Fill。")

    @classmethod
    def INPUT_TYPES(cls):
        return _english_inputs(PanoSeamApply.INPUT_TYPES(), {
            "pano": "panorama_image", "edited": "edited_image", "y0": "crop_y_px",
            "block_w": "crop_width_px", "block_h": "crop_height_px", "band_pct": "apply_width_pct",
            "feather_px": "horizontal_feather_px", "wrap_blend": "seam_smoothing_px",
        }, {
            "panorama_image": "要贴回的原始全景图，保持原始分辨率。",
            "edited_image": "编辑链输出的接缝工作方块。",
            "crop_y_px": "裁方块在原始全景中的起始行（像素）。请连接 Seam Repair Prepare 的 crop_y_px 输出。",
            "crop_width_px": "原始裁方块宽度（像素），不是工作分辨率缩放后的宽度。请连接准备节点输出。",
            "crop_height_px": "原始裁方块高度（像素），不是工作分辨率缩放后的高度。请连接准备节点输出。",
            "apply_width_pct": "贴回带总宽度占原始裁方块宽度的百分比，平均分到全景左右两端。11 表示 crop_width_px 的 11%，应覆盖编辑带并尽量保留周围原图。",
            "horizontal_feather_px": "贴回带两侧外边界的横向羽化宽度，单位为原始全景像素。",
            "seam_smoothing_px": "贴回后在全景接缝两侧进行平滑的列数，单位为原始全景像素。0=关闭；平滑会覆盖全景的整行高度。",
            "vertical_feather_px": "裁方块上下边界的羽化宽度，单位为原始全景像素。0=保持旧版硬切；可试 32 让边界更柔和。过大可能产生重影，也不能纠正内容错位。",
        })

    def run(self, panorama_image, edited_image, crop_y_px, crop_width_px, crop_height_px,
            apply_width_pct, horizontal_feather_px, seam_smoothing_px=8, vertical_feather_px=0):
        _ret = super().run(pano=panorama_image, edited=edited_image, y0=crop_y_px,
                           block_w=crop_width_px, block_h=crop_height_px, band_pct=apply_width_pct,
                           feather_px=horizontal_feather_px, wrap_blend=seam_smoothing_px,
                           vertical_feather_px=vertical_feather_px)
        return _with_preview_ui(_ret, panorama_image, "node")


class FoxPanoramaSeamFillPrepare(PanoWedgePrepare):
    DEPRECATED = False
    CATEGORY = "Fox/Panorama/Seam"
    RETURN_NAMES = ("prepared_panorama_image",)
    DESCRIPTION = ("适用于接缝处缺少内容或两端属于不同场景的情况：将全景旋转 180°，在中央挖出灰色缺口并缩放到外扩工作分辨率。"
                   "编辑灰色缺口后，连接到 Fox-Panorama Seam Fill Apply。缺口宽度是必须重画内容的最小范围。")

    @classmethod
    def INPUT_TYPES(cls):
        return _english_inputs(PanoWedgePrepare.INPUT_TYPES(), {
            "pano": "panorama_image", "wedge_deg": "gap_width_deg",
            "work_mp": "work_megapixels", "save_name": "filename",
        }, {
            "panorama_image": "原始 2:1 等距柱状全景图。",
            "gap_width_deg": "灰色缺口的总角宽，单位为度，参照整圈 360°。这是必须替换内容的最小宽度。",
            "work_megapixels": "交给编辑链的工作分辨率：1 单位 = 1,000,000 像素（与 Seam Repair 的 1,048,576 不同）。保持名义上的 2:1 画幅，并将尺寸对齐到 32 的倍数；数值越大越慢。",
            "filename": "写入 ComfyUI input 目录的文件名，供编辑链中的 LoadImage 选择。",
        })

    def run(self, panorama_image, gap_width_deg, work_megapixels, filename):
        _ret = super().run(pano=panorama_image, wedge_deg=gap_width_deg,
                           work_mp=work_megapixels, save_name=filename)
        return _with_preview_ui(_ret, panorama_image, "node")


class FoxPanoramaSeamFillApply(PanoWedgeApply):
    DEPRECATED = False
    CATEGORY = "Fox/Panorama/Seam"
    RETURN_NAMES = ("repaired_panorama_image",)
    DESCRIPTION = ("将编辑后的中央缺口贴回原始全景接缝，或将整张编辑结果旋回原始方向。"
                   "Repair Area Only 会保持原始分辨率，并保留贴回带之外的像素（启用接缝平滑时除外）。"
                   "Full Image 会保留编辑结果的分辨率并替换整张全景。")

    @classmethod
    def INPUT_TYPES(cls):
        schema = _english_inputs(PanoWedgeApply.INPUT_TYPES(), {
            "pano": "panorama_image", "edited": "edited_image", "wedge_deg": "gap_width_deg",
            "paste": "apply_mode", "feather": "horizontal_feather_px", "wrap_blend": "seam_smoothing_px",
        }, {
            "panorama_image": "要贴回的原始全景图，保持原始分辨率。",
            "edited_image": "编辑后的准备图，仍然保持 Seam Fill Prepare 产生的 180° 旋转方向。",
            "gap_width_deg": "要修复的缺口总角宽，单位为度，参照整圈 360°。请与 Seam Fill Prepare 的 gap_width_deg 保持一致。",
            "apply_mode": "Repair Area Only 以原始全景分辨率贴回中央缺口；Full Image 将整张编辑结果旋回原位并按编辑分辨率输出。",
            "horizontal_feather_px": "缺口两侧边界的横向羽化宽度，单位为原始全景像素。只在 Repair Area Only 模式使用。",
            "seam_smoothing_px": "贴回后在全景接缝两侧进行平滑的列数，单位为原始全景像素。0=关闭；只在 Repair Area Only 模式使用。",
        })
        _, options = schema["required"]["apply_mode"]
        schema["required"]["apply_mode"] = (FOX_APPLY_MODES, {**options, "default": FOX_APPLY_MODES[0]})
        return schema

    def run(self, panorama_image, edited_image, gap_width_deg, apply_mode,
            horizontal_feather_px, seam_smoothing_px=8):
        paste = dict(zip(FOX_APPLY_MODES, PASTE_MODES))[apply_mode]
        _ret = super().run(pano=panorama_image, edited=edited_image, wedge_deg=gap_width_deg,
                           paste=paste, feather=horizontal_feather_px, wrap_blend=seam_smoothing_px)
        return _with_preview_ui(_ret, panorama_image, "node")


class FoxPanoramaPoleRepairPrepare(PanoPolePrepare):
    DEPRECATED = False
    CATEGORY = "Fox/Panorama/Pole"
    RETURN_NAMES = ("pole_view_image",)
    DESCRIPTION = ("将天顶或天底投影成普通方形透视窗，供编辑链处理。视场角由覆盖半径、羽化宽度和 15° 余量自动推导，"
                   "再乘 2 并限制在 60°~140°（默认得到 110°）。可选在中央挖出灰色圆盘，用外扩方式锚定周围内容。"
                   "适合天空、天花板和地面；极点有人脸或人物时不要使用。")

    @classmethod
    def INPUT_TYPES(cls):
        schema = _english_inputs(PanoPolePrepare.INPUT_TYPES(), {
            "pano": "panorama_image", "cover_deg": "coverage_radius_deg",
            "feather_deg": "feather_width_deg", "size": "view_size_px",
            "save_prefix": "filename_prefix", "carve_pct": "carve_radius_deg",
        }, {
            "panorama_image": "原始 2:1 等距柱状全景图。",
            "pole": "要修复的极点：Zenith (Up) 表示天顶，Nadir (Down) 表示天底。",
            "coverage_radius_deg": "从所选极点向外的覆盖半径，单位为度；半径以内完全使用编辑结果。请与 Pole Repair Apply 使用相同数值。",
            "feather_width_deg": "覆盖半径外侧的过渡宽度，单位为度，用于将编辑结果平滑融合回原图。请与 Pole Repair Apply 使用相同数值。",
            "view_size_px": "方形透视窗的目标宽度和高度，单位为像素。不会超过全景高度，并会向下对齐到 32 的倍数。",
            "filename_prefix": "写入 ComfyUI input 目录的文件名前缀；会根据所选极点追加 _up.png 或 _down.png。",
            "carve_radius_deg": "从所选极点向外的灰色圆盘角半径，单位为度，不是百分比。0=不挖灰；建议略大于 coverage_radius_deg，以覆盖缺陷并保留周围上下文。",
        })
        _, options = schema["required"]["pole"]
        schema["required"]["pole"] = (FOX_POLE_CHOICES, {**options, "default": FOX_POLE_CHOICES[0]})
        return schema

    def run(self, panorama_image, pole, coverage_radius_deg, feather_width_deg,
            view_size_px, filename_prefix, carve_radius_deg=0.0):
        legacy_pole = dict(zip(FOX_POLE_CHOICES, POLE_CHOICES))[pole]
        _ret = super().run(pano=panorama_image, pole=legacy_pole, cover_deg=coverage_radius_deg,
                           feather_deg=feather_width_deg, size=view_size_px,
                           save_prefix=filename_prefix, carve_pct=carve_radius_deg)
        return _with_preview_ui(_ret, panorama_image, "node")


class FoxPanoramaPoleRepairApply(PanoPoleApply):
    DEPRECATED = False
    CATEGORY = "Fox/Panorama/Pole"
    RETURN_NAMES = ("repaired_panorama_image",)
    DESCRIPTION = ("使用与 Pole Repair Prepare 相同的极点、覆盖半径和羽化宽度，将编辑后的透视窗反投影回原始全景。"
                   "覆盖半径以内完全替换，外侧羽化区平滑过渡回原图。视场角使用与准备节点相同的公式自动计算。")

    @classmethod
    def INPUT_TYPES(cls):
        schema = _english_inputs(PanoPoleApply.INPUT_TYPES(), {
            "pano": "panorama_image", "edited": "edited_image",
            "cover_deg": "coverage_radius_deg", "feather_deg": "feather_width_deg",
        }, {
            "panorama_image": "要贴回的原始全景图，保持原始分辨率。",
            "edited_image": "Pole Repair Prepare 输出并经过编辑的方形透视窗。",
            "pole": "要修复的极点。请与 Pole Repair Prepare 保持一致，选择 Zenith (Up) 或 Nadir (Down)。",
            "coverage_radius_deg": "从所选极点向外完全替换的角半径，单位为度。请与 Pole Repair Prepare 保持一致。",
            "feather_width_deg": "覆盖半径外侧的角度过渡宽度，单位为度。请与 Pole Repair Prepare 保持一致；0=硬边界。",
        })
        _, options = schema["required"]["pole"]
        schema["required"]["pole"] = (FOX_POLE_CHOICES, {**options, "default": FOX_POLE_CHOICES[0]})
        return schema

    def run(self, panorama_image, edited_image, pole, coverage_radius_deg, feather_width_deg):
        legacy_pole = dict(zip(FOX_POLE_CHOICES, POLE_CHOICES))[pole]
        _ret = super().run(pano=panorama_image, edited=edited_image, pole=legacy_pole,
                           cover_deg=coverage_radius_deg, feather_deg=feather_width_deg)
        return _with_preview_ui(_ret, panorama_image, "node")


NODE_CLASS_MAPPINGS = {
    "PanoSeamPrepare": PanoSeamPrepare,
    "PanoSeamApply": PanoSeamApply,
    "PanoWedgePrepare": PanoWedgePrepare,
    "PanoWedgeApply": PanoWedgeApply,
    "PanoPolePrepare": PanoPolePrepare,
    "PanoPoleApply": PanoPoleApply,
    "FoxPanoramaSeamRepairPrepare": FoxPanoramaSeamRepairPrepare,
    "FoxPanoramaSeamRepairApply": FoxPanoramaSeamRepairApply,
    "FoxPanoramaSeamFillPrepare": FoxPanoramaSeamFillPrepare,
    "FoxPanoramaSeamFillApply": FoxPanoramaSeamFillApply,
    "FoxPanoramaPoleRepairPrepare": FoxPanoramaPoleRepairPrepare,
    "FoxPanoramaPoleRepairApply": FoxPanoramaPoleRepairApply,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "PanoSeamPrepare": "Fox-Panorama Seam Repair Prepare (Legacy)",
    "PanoSeamApply": "Fox-Panorama Seam Repair Apply (Legacy)",
    "PanoWedgePrepare": "Fox-Panorama Seam Fill Prepare (Legacy)",
    "PanoWedgeApply": "Fox-Panorama Seam Fill Apply (Legacy)",
    "PanoPolePrepare": "Fox-Panorama Pole Repair Prepare (Legacy)",
    "PanoPoleApply": "Fox-Panorama Pole Repair Apply (Legacy)",
    "FoxPanoramaSeamRepairPrepare": "Fox-Panorama Seam Repair Prepare",
    "FoxPanoramaSeamRepairApply": "Fox-Panorama Seam Repair Apply",
    "FoxPanoramaSeamFillPrepare": "Fox-Panorama Seam Fill Prepare",
    "FoxPanoramaSeamFillApply": "Fox-Panorama Seam Fill Apply",
    "FoxPanoramaPoleRepairPrepare": "Fox-Panorama Pole Repair Prepare",
    "FoxPanoramaPoleRepairApply": "Fox-Panorama Pole Repair Apply",
}
