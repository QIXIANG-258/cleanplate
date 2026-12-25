"""后端智能选区引擎（传统算法，零额外模型）。

提供两个高精度、低延迟（~80–160ms）的本地选区接口：
  · select_box  —— 最小屏障距离 (MBD) 背景先验 + CIE Lab GrabCut + 引导滤波边缘精修
  · select_wand —— CIE Lab 感知色差 ΔE 连通域魔棒（解决单通道灰度等亮度混色）

设计约束：
  · 只读 s.current，绝不改动原图或会话图像
  · 返回 0~255 单通道 alpha mask（抗锯齿平滑边界），可编码为与前端画笔一致的琥珀色 RGBA PNG
"""

from __future__ import annotations

import cv2
import numpy as np

# 与前端 web/app.js 的 ACCENT = 'rgba(255,176,32,0.62)' 保持一致
_AMBER_R, _AMBER_G, _AMBER_B = 255, 176, 32
_AMBER_ALPHA_SCALE = 0.62


def _min_barrier_distance(lab_f: np.ndarray, seed_mask: np.ndarray, passes: int = 3) -> np.ndarray:
    """快速光栅扫描最小屏障距离（Zhang et al. ICCV 2015），在 CIE Lab 空间运行。

    对每个像素计算「从外框背景 seed_mask 出发到达该像素的所有路径中，经历的最小颜色跨度」。
    平滑渐变的背景（如暗角天空、墙面明暗过渡）屏障值极小，而被轮廓隔开的物体屏障值很大。
    在 240px 尺度上 3 轮 4 方向向量化扫描仅需 ~25–40ms。
    """
    h, w, c = lab_f.shape
    inf = 1e6
    hi = np.full((h, w, c), inf, np.float32)
    lo = np.full((h, w, c), -inf, np.float32)
    dist = np.full((h, w), inf, np.float32)

    hi[seed_mask] = lab_f[seed_mask]
    lo[seed_mask] = lab_f[seed_mask]
    dist[seed_mask] = 0.0

    def _relax(dy, dx, sy, sx) -> None:
        cand_hi = np.maximum(hi[sy, sx], lab_f[dy, dx])
        cand_lo = np.minimum(lo[sy, sx], lab_f[dy, dx])
        diff = cand_hi - cand_lo
        # 略微提高 a/b 色度权重，让彩色前景在相近亮度背景上更容易凸显
        cand_d = diff[..., 0] + 1.35 * (diff[..., 1] + diff[..., 2])
        better = cand_d < dist[dy, dx]
        if np.any(better):
            dist[dy, dx] = np.where(better, cand_d, dist[dy, dx])
            b3 = better[..., None]
            hi[dy, dx] = np.where(b3, cand_hi, hi[dy, dx])
            lo[dy, dx] = np.where(b3, cand_lo, lo[dy, dx])

    for _ in range(passes):
        for y in range(1, h):
            _relax(y, slice(None), y - 1, slice(None))
        for x in range(1, w):
            _relax(slice(None), x, slice(None), x - 1)
        for y in range(h - 2, -1, -1):
            _relax(y, slice(None), y + 1, slice(None))
        for x in range(w - 2, -1, -1):
            _relax(slice(None), x, slice(None), x + 1)
    return dist


def _fast_guided_filter(guide_rgb: np.ndarray, src_f: np.ndarray, r: int = 3, eps: float = 2e-3) -> np.ndarray:
    """快速引导滤波（He et al. ECCV 2010），把低分辨率 GrabCut 轮廓贴齐到原图 1px 强边缘。"""
    g = cv2.cvtColor(guide_rgb, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
    p = src_f.astype(np.float32)
    k = (2 * r + 1, 2 * r + 1)
    mg = cv2.boxFilter(g, cv2.CV_32F, k)
    mp = cv2.boxFilter(p, cv2.CV_32F, k)
    cg = cv2.boxFilter(g * g, cv2.CV_32F, k)
    cgp = cv2.boxFilter(g * p, cv2.CV_32F, k)
    a = (cgp - mg * mp) / (cg - mg * mg + eps)
    b = mp - a * mg
    return np.clip(cv2.boxFilter(a, cv2.CV_32F, k) * g + cv2.boxFilter(b, cv2.CV_32F, k), 0.0, 1.0)


def _fill_small_holes(fg: np.ndarray, max_hole_ratio: float = 0.06) -> np.ndarray:
    """填补前景内部被完全包围的小孔洞（例如反光高光、眼睛），避免选区出现针眼。"""
    if np.count_nonzero(fg) == 0:
        return fg
    fg_area = float(np.count_nonzero(fg))
    max_hole = max(24.0, fg_area * max_hole_ratio)
    contours, hierarchy = cv2.findContours(fg, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
    if hierarchy is None:
        return fg
    out = fg.copy()
    for i, hier in enumerate(hierarchy[0]):
        # hier[3] >= 0 表示这是一个内孔（有父轮廓）
        if hier[3] >= 0 and cv2.contourArea(contours[i]) <= max_hole:
            cv2.drawContours(out, contours, i, 255, thickness=cv2.FILLED)
    return out


def _run_grabcut(lab_u8: np.ndarray, gc_mask: np.ndarray, iters: int) -> np.ndarray:
    """跑一次 OpenCV GrabCut，返回 0/255 前景掩码。"""
    mask_work = gc_mask.copy()
    bgd = np.zeros((1, 65), np.float64)
    fgd = np.zeros((1, 65), np.float64)
    try:
        cv2.grabCut(lab_u8, mask_work, None, bgd, fgd, iters, cv2.GC_INIT_WITH_MASK)
        return np.where(
            (mask_work == cv2.GC_FGD) | (mask_work == cv2.GC_PR_FGD), 255, 0
        ).astype(np.uint8)
    except cv2.error:
        return np.zeros(gc_mask.shape, np.uint8)


def select_box(
    image_rgb: np.ndarray,
    x0: float,
    y0: float,
    x1: float,
    y1: float,
    out_hw: tuple[int, int] | None = None,
    gc_max_side: int = 192,
    iters: int = 3,
) -> np.ndarray:
    """粗框收缩：输入图像坐标系下的松散矩形 (x0, y0, x1, y1)，返回贴合物体轮廓的 alpha mask。

    流水线（全程 ~45–95ms）：
      1. 在 128px 尺度跑 CIE Lab 最小屏障距离（MBD），把与外框平滑连通的背景（如暗角天空）标为可能背景；
      2. 在 192px 尺度跑 CIE Lab GrabCut（复杂贴边场景若 MBD 过保守则自动退回标准框内 Lab GrabCut）；
      3. 在最高 640px 尺度用引导滤波把边界精准贴齐到原图 1px 强边缘（并保护细线条不被吞掉）。

    out_hw: 可选 (out_h, out_w)，直接输出前端 mask 画布分辨率以省去大图传输与重采样。
    """
    h, w = image_rgb.shape[:2]
    oh, ow = out_hw if out_hw is not None else (h, w)

    ix0, ix1 = int(round(min(x0, x1))), int(round(max(x0, x1)))
    iy0, iy1 = int(round(min(y0, y1))), int(round(max(y0, y1)))
    ix0, ix1 = max(0, ix0), min(w, ix1)
    iy0, iy1 = max(0, iy0), min(h, iy1)
    bw, bh = ix1 - ix0, iy1 - iy0
    if bw < 4 or bh < 4:
        return np.zeros((oh, ow), np.uint8)

    # 1) 带上下文边距的 ROI，让 GrabCut 看到真实外围背景
    pad = max(20, int(0.28 * max(bw, bh)))
    rx0, ry0 = max(0, ix0 - pad), max(0, iy0 - pad)
    rx1, ry1 = min(w, ix1 + pad), min(h, iy1 + pad)
    roi = image_rgb[ry0:ry1, rx0:rx1]
    rh, rw = roi.shape[:2]

    scale = min(1.0, gc_max_side / max(rh, rw))
    sw, sh = max(12, int(round(rw * scale))), max(12, int(round(rh * scale)))
    roi_s = cv2.resize(roi, (sw, sh), interpolation=cv2.INTER_AREA) if scale < 1.0 else roi.copy()

    bx0 = max(0, int(round((ix0 - rx0) * scale)))
    by0 = max(0, int(round((iy0 - ry0) * scale)))
    bx1 = min(sw, int(round((ix1 - rx0) * scale)))
    by1 = min(sh, int(round((iy1 - ry0) * scale)))
    sbw, sbh = max(1, bx1 - bx0), max(1, by1 - by0)

    # 轻微双边滤波抑制高 ISO 噪点，保留强轮廓边缘
    roi_smooth = cv2.bilateralFilter(roi_s, d=3, sigmaColor=22, sigmaSpace=3)
    lab_u8 = cv2.cvtColor(roi_smooth, cv2.COLOR_RGB2Lab)
    lab_f = lab_u8.astype(np.float32)

    box_region = np.zeros((sh, sw), bool)
    box_region[by0:by1, bx0:bx1] = True
    box_area = float(max(1, np.count_nonzero(box_region)))

    seed_bg = ~box_region
    if float(np.mean(seed_bg)) < 0.04:
        # 框紧贴图像四边时，留一圈极窄外沿做确定背景，防止 GrabCut 缺少背景样本
        b = max(2, int(0.05 * min(sbw, sbh)))
        seed_bg[by0:by0 + b, bx0:bx1] = True
        seed_bg[max(by0, by1 - b):by1, bx0:bx1] = True
        seed_bg[by0:by1, bx0:bx0 + b] = True
        seed_bg[by0:by1, max(bx0, bx1 - b):bx1] = True

    border_ring = (
        cv2.dilate(box_region.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    ) & (~box_region)
    if np.count_nonzero(border_ring) < 8:
        border_ring = seed_bg
    border_std = float(np.mean(np.std(lab_f[border_ring], axis=0)))

    # 2) MBD 先验：在 128px 尺度上快速计算（~5ms），平滑背景与物体天然分离
    mbd_scale = min(1.0, 128.0 / max(sh, sw))
    if mbd_scale < 1.0:
        mw, mh = max(12, int(round(sw * mbd_scale))), max(12, int(round(sh * mbd_scale)))
        lab_m = cv2.resize(lab_f, (mw, mh), interpolation=cv2.INTER_AREA)
        seed_m = cv2.resize(seed_bg.astype(np.uint8), (mw, mh), interpolation=cv2.INTER_NEAREST) > 0
        mbd_small = _min_barrier_distance(lab_m, seed_m, passes=2)
        mbd = cv2.resize(mbd_small, (sw, sh), interpolation=cv2.INTER_LINEAR)
    else:
        mbd = _min_barrier_distance(lab_f, seed_bg, passes=2)

    in_mbd = mbd[by0:by1, bx0:bx1]
    mbd_max = float(in_mbd.max()) if in_mbd.size else 0.0

    def _build_rect_trimap() -> np.ndarray:
        """标准框内 Lab GrabCut 三分图（不受 MBD 影响，用于深色物体紧贴阴影边框等复杂场景）。"""
        tm = np.full((sh, sw), cv2.GC_BGD, np.uint8)
        tm[box_region] = cv2.GC_PR_FGD
        if sbw > 20 and sbh > 20:
            p = max(1, min(3, int(0.03 * min(sbw, sbh))))
            ring = np.zeros((sh, sw), bool)
            ring[by0:by1, bx0:bx1] = True
            ring[by0 + p:by1 - p, bx0 + p:bx1 - p] = False
            tm[ring] = cv2.GC_PR_BGD
        return tm

    used_mbd = False
    gc_mask = np.full((sh, sw), cv2.GC_BGD, np.uint8)
    if mbd_max > 14.0 and border_std < 34.0:
        norm_mbd = np.clip(in_mbd / max(mbd_max, 1e-5) * 255.0, 0, 255).astype(np.uint8)
        otsu_t, _ = cv2.threshold(norm_mbd, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
        thr_val = min(42.0, max(10.0, (otsu_t / 255.0) * mbd_max * 0.55))
        gc_mask[box_region] = cv2.GC_PR_BGD
        fg_cand = box_region & (mbd >= thr_val)
        if np.count_nonzero(fg_cand) >= 12:
            gc_mask[fg_cand] = cv2.GC_PR_FGD
            used_mbd = True
        else:
            gc_mask = _build_rect_trimap()
    else:
        gc_mask = _build_rect_trimap()

    fg = _run_grabcut(lab_u8, gc_mask, iters)
    fg[~box_region] = 0
    fg_ratio = float(np.count_nonzero(fg)) / box_area

    # 若 MBD 在复杂贴边场景（如深色物体紧贴深色阴影边框）下过度保守导致只选中极小一块，
    # 自动用标准框内 Lab GrabCut 重跑一次并择优（不误伤纯背景细线条）
    if used_mbd and fg_ratio < 0.12 and border_std > 22.0:
        fg_alt = _run_grabcut(lab_u8, _build_rect_trimap(), iters)
        fg_alt[~box_region] = 0
        alt_ratio = float(np.count_nonzero(fg_alt)) / box_area
        if 0.12 <= alt_ratio <= 0.90:
            fg = fg_alt
            fg_ratio = alt_ratio

    # 兜底：若 GrabCut 整体退化（全空或几乎满框），用 MBD Otsu 结果兜底
    if fg_ratio < 0.003 or fg_ratio > 0.96:
        if mbd_max > 14.0:
            norm_mbd = np.clip(in_mbd / max(mbd_max, 1e-5) * 255.0, 0, 255).astype(np.uint8)
            _, bin_in = cv2.threshold(norm_mbd, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
            cand = np.zeros((sh, sw), np.uint8)
            cand[by0:by1, bx0:bx1] = bin_in
            cand_ratio = float(np.count_nonzero(cand)) / box_area
            if 0.003 <= cand_ratio <= 0.94:
                fg = cand
                fg_ratio = cand_ratio

    # 清理极小孤立噪点 + 填补前景内部小孔
    if np.count_nonzero(fg) > 0:
        n_cc, labels, stats, _ = cv2.connectedComponentsWithStats(fg, connectivity=8)
        if n_cc > 2:
            max_a = int(stats[1:, cv2.CC_STAT_AREA].max())
            keep_min = max(8, int(max_a * 0.03))
            cleaned = np.zeros_like(fg)
            for idx in range(1, n_cc):
                if stats[idx, cv2.CC_STAT_AREA] >= keep_min:
                    cleaned[labels == idx] = 255
            fg = cleaned
        fg = _fill_small_holes(fg, max_hole_ratio=0.06)

    # 3) 引导滤波边缘精修（最高 640px），把粗糙 mask 吸附到 1px 清晰边缘并抗锯齿
    ref_scale = min(1.0, 640.0 / max(rh, rw))
    rw2, rh2 = max(12, int(round(rw * ref_scale))), max(12, int(round(rh * ref_scale)))
    roi_ref = cv2.resize(roi, (rw2, rh2), interpolation=cv2.INTER_AREA) if ref_scale < 1.0 else roi
    fg_up = cv2.resize(fg.astype(np.float32) / 255.0, (rw2, rh2), interpolation=cv2.INTER_LINEAR)
    gf_r = 2 if fg_ratio < 0.06 else 3
    refined = _fast_guided_filter(roi_ref, fg_up, r=gf_r, eps=2e-3)
    alpha_ref = np.clip((refined - 0.35) / 0.30 * 255.0, 0, 255).astype(np.uint8)

    # 细线条/细羽毛保护：若引导滤波把细长前景面积压掉超过 35%，保留双线性平滑前景
    raw_px = int(np.count_nonzero(fg_up > 0.45))
    ref_px = int(np.count_nonzero(alpha_ref > 60))
    if raw_px > 0 and ref_px < raw_px * 0.65:
        raw_alpha = np.clip((fg_up - 0.35) / 0.30 * 255.0, 0, 255).astype(np.uint8)
        alpha_ref = np.maximum(alpha_ref, raw_alpha)

    # 严格裁回用户框内
    bx0r = max(0, int(round((ix0 - rx0) * ref_scale)))
    by0r = max(0, int(round((iy0 - ry0) * ref_scale)))
    bx1r = min(rw2, int(round((ix1 - rx0) * ref_scale)))
    by1r = min(rh2, int(round((iy1 - ry0) * ref_scale)))
    box_ref = np.zeros((rh2, rw2), np.uint8)
    box_ref[by0r:by1r, bx0r:bx1r] = 255
    alpha_ref = cv2.bitwise_and(alpha_ref, box_ref)

    # 贴回目标分辨率（若目标即前端 mask 尺寸，只放缩 ROI 区域，速度快得多）
    out = np.zeros((oh, ow), np.uint8)
    sx = ow / float(w)
    sy = oh / float(h)
    ox0 = max(0, int(round(rx0 * sx)))
    oy0 = max(0, int(round(ry0 * sy)))
    ox1 = min(ow, max(ox0 + 1, int(round(rx1 * sx))))
    oy1 = min(oh, max(oy0 + 1, int(round(ry1 * sy))))
    out[oy0:oy1, ox0:ox1] = cv2.resize(
        alpha_ref, (ox1 - ox0, oy1 - oy0), interpolation=cv2.INTER_LINEAR
    )
    return out


def select_wand(
    image_rgb: np.ndarray,
    x: float,
    y: float,
    tolerance: float = 28.0,
    out_hw: tuple[int, int] | None = None,
    max_side: int = 1024,
) -> np.ndarray:
    """魔棒：基于 CIE Lab 感知色差 ΔE 的 4 连通区域选取，等亮度异色绝不混选。"""
    h, w = image_rgb.shape[:2]
    oh, ow = out_hw if out_hw is not None else (h, w)

    scale = min(1.0, max_side / max(h, w))
    if scale < 1.0:
        sw, sh = max(8, int(round(w * scale))), max(8, int(round(h * scale)))
        work = cv2.resize(image_rgb, (sw, sh), interpolation=cv2.INTER_AREA)
    else:
        work = image_rgb
        sh, sw = h, w

    sx = int(np.clip(round(x * scale), 0, sw - 1))
    sy = int(np.clip(round(y * scale), 0, sh - 1))

    # 轻微高斯模糊压掉高 ISO 颗粒，防止魔棒选出一片麻点孔洞
    blur = cv2.GaussianBlur(work, (3, 3), 0.7)
    lab = cv2.cvtColor(blur, cv2.COLOR_RGB2Lab).astype(np.float32)
    lab[:, :, 0] *= (100.0 / 255.0)
    lab[:, :, 1] -= 128.0
    lab[:, :, 2] -= 128.0

    seed = lab[sy, sx]
    delta_e = np.linalg.norm(lab - seed[None, None, :], axis=2)
    thr = max(1.0, float(tolerance) * 0.55)

    cand = (delta_e <= thr).astype(np.uint8)
    cand[sy, sx] = 1
    _, labels = cv2.connectedComponents(cand, connectivity=4)
    sel = (labels == labels[sy, sx]).astype(np.uint8) * 255

    if (oh, ow) != (sh, sw):
        interp = cv2.INTER_AREA if sh > oh else cv2.INTER_LINEAR
        out = cv2.resize(sel, (ow, oh), interpolation=interp)
        if interp == cv2.INTER_LINEAR:
            out = np.clip((out.astype(np.float32) - 96.0) * (255.0 / 64.0), 0, 255).astype(np.uint8)
        return out
    return sel


def encode_mask_rgba(alpha: np.ndarray) -> bytes:
    """将 0~255 单通道 mask 编码为与前端画笔颜色一致的琥珀色 RGBA PNG 字节。"""
    h, w = alpha.shape[:2]
    bgra = np.zeros((h, w, 4), np.uint8)
    bgra[:, :, 0] = _AMBER_B
    bgra[:, :, 1] = _AMBER_G
    bgra[:, :, 2] = _AMBER_R
    bgra[:, :, 3] = np.clip(alpha.astype(np.float32) * _AMBER_ALPHA_SCALE + 0.5, 0, 255).astype(np.uint8)
    ok, buf = cv2.imencode(".png", bgra, [int(cv2.IMWRITE_PNG_COMPRESSION), 1])
    if not ok:
        raise RuntimeError("选区 PNG 编码失败")
    return buf.tobytes()
