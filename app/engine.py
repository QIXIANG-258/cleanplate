"""推理引擎：设备选择、显存保护、补边、合成。

对外的唯一入口是 InpaintEngine.inpaint()。
"""

from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Optional

import cv2
import numpy as np
from loguru import logger

from . import config
from .grain import inject_grain
from .imaging import pad_fft_smooth, pad_img_to_modulo, resize_max_size
from .lama import LamaModel, ModelDownloader, cv2_inpaint
from .powerpaint import PowerPaintEngine


def pick_device(pref: str = "auto") -> str:
    """决定用 GPU 还是 CPU。pref 为 auto 时有 cuda 就用 cuda。"""
    if pref == "cpu":
        return "cpu"
    try:
        import torch

        if torch.cuda.is_available():
            if pref in ("auto", "cuda"):
                return "cuda"
        elif pref == "cuda":
            logger.warning("指定了 cuda 但当前环境不可用，回退到 cpu")
    except Exception as e:  # noqa: BLE001
        logger.warning(f"检测 CUDA 失败（{e}），使用 cpu")
    return "cpu"


def gpu_info() -> dict:
    """拿一张显卡名片，给前端状态栏显示。"""
    info = {"available": False, "name": "", "vram_mb": 0, "torch": "", "cuda": ""}
    try:
        import torch

        info["torch"] = torch.__version__
        info["cuda"] = torch.version.cuda or ""
        if torch.cuda.is_available():
            info["available"] = True
            info["name"] = torch.cuda.get_device_name(0)
            props = torch.cuda.get_device_properties(0)
            info["vram_mb"] = int(props.total_memory / 1024 / 1024)
    except Exception:  # noqa: BLE001
        pass
    return info


class InpaintEngine:
    """LaMa 推理引擎（线程安全，模型只加载一次）。"""

    def __init__(self, max_side: Optional[int] = None, device: Optional[str] = None):
        self.max_side = max_side or config.MAX_SIDE
        self.device_pref = device or config.DEVICE
        self.device = pick_device(self.device_pref)

        self.model_path = config.MODELS_DIR / config.MODEL_FILENAME
        self.downloader = ModelDownloader(config.MODEL_URLS, self.model_path, config.MODEL_MD5)
        self._model: Optional[LamaModel] = None
        self.powerpaint = PowerPaintEngine(device=self.device_pref)
        self._lock = threading.RLock()
        self._load_error: str = ""

    # -------------------------------------------------- 模型状态

    @property
    def model_ready(self) -> bool:
        return self._model is not None and self._model.loaded

    @property
    def model_downloaded(self) -> bool:
        return self.model_path.exists()

    def status(self) -> dict:
        return {
            "device": self.device,
            "device_pref": self.device_pref,
            "gpu": gpu_info(),
            "model_ready": self.model_ready,
            "model_downloaded": self.model_downloaded,
            "model_path": str(self.model_path),
            "max_side": self.max_side,
            "download": self.downloader.state(),
            "powerpaint": self.powerpaint.status(),
            "error": self._load_error,
        }

    # -------------------------------------------------- 加载

    def ensure_model(self, blocking: bool = True, timeout: float = 3600) -> bool:
        """确保模型已下载并加载。返回是否就绪。"""
        with self._lock:
            if self.model_ready:
                return True

            if not self.downloader.verify():
                if not blocking:
                    self.downloader.start_async()
                    return False
                logger.info("模型不存在，开始下载…")
                self.downloader.download_blocking()

            if self._model is None:
                self._model = LamaModel(self.model_path, self.device)
            try:
                self._model.load()
                self._load_error = ""
            except Exception as e:  # noqa: BLE001
                self._load_error = f"{type(e).__name__}: {e}"
                logger.exception("模型加载失败")
                return False
            return True

    def load_async(self) -> None:
        """后台预热，不阻塞服务启动。"""
        def _work():
            try:
                self.ensure_model(blocking=True)
            except Exception as e:  # noqa: BLE001
                logger.error(f"后台加载模型失败：{e}")

        threading.Thread(target=_work, daemon=True).start()

    # -------------------------------------------------- 推理

    def inpaint(
        self,
        image_rgb: np.ndarray,
        mask_alpha: np.ndarray,
        expand: int = config.DEFAULT_EXPAND,
        max_side: Optional[int] = None,
        feather: float = 1.6,
        method: str = "lama",
        tile: bool = True,
        grain: float = config.DEFAULT_GRAIN,
        prompt: str = "",
        shape_guided: bool = False,
        seed: int = 42,
    ) -> tuple[np.ndarray, float]:
        """去杂物 / 文本局部修改主流程。

        image_rgb   : HWC uint8 RGB 原图
        mask_alpha  : HW uint8 选区（0~255，来自前端 PNG 的 alpha 通道）
        expand      : mask 向外膨胀像素数
        max_side    : 单块送模型的长边上限（None 用默认值）
        feather     : 合成时边缘羽化强度（像素），0 表示硬边
        method      : lama（默认）/ powerpaint（LaMa+PowerPaint 混合精修）/ powerpaint_pure（纯扩散）/ cv2
        tile        : True 走分区域推理（大图清晰得多），False 退回整图缩放
        grain       : 颗粒再注入强度，0 表示关掉
        prompt      : 可选英文提示词；留空走纯净去杂物，非空自动启用 PowerPaint P_obj / P_shape 局部生成
        shape_guided: prompt 非空时是否贴合选区剪影形状生成（P_shape）
        seed        : 扩散随机种子

        返回 (结果图, 耗时秒)。
        """
        t0 = time.time()
        h, w = image_rgb.shape[:2]
        if min(h, w) < config.MIN_REPAIR_SIDE:
            raise ValueError(f"图片太小（{w}×{h}）：长边至少 {config.MIN_REPAIR_SIDE} px 才能修复")

        # 1) mask 二值化 / 膨胀
        mask = (mask_alpha > 8).astype(np.uint8) * 255
        if mask.max() == 0:
            raise ValueError("没有检测到涂抹区域，请先用画笔圈出要去掉的杂物")

        expand_eff = max(int(expand), 2)
        k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (expand_eff * 2 + 1, expand_eff * 2 + 1))
        mask = cv2.dilate(mask, k, iterations=1)

        clean_prompt = " ".join(str(prompt or "").strip().split())
        # 用户显式输入文本提示词时，自动切到 PowerPaint（否则 LaMa/cv2 会忽略文本）
        eff_method = method
        if clean_prompt and eff_method in ("lama", "cv2"):
            eff_method = "powerpaint"

        # 2) OpenCV 快速模式，不碰模型
        if eff_method == "cv2":
            out = cv2_inpaint(image_rgb, mask, radius=max(3, expand_eff))
            if grain and grain > 0:
                out = inject_grain(image_rgb, out, mask, strength=grain)
            return self._composite(image_rgb, out, mask, feather, expand_eff=expand_eff), time.time() - t0

        # 3) 准备模型
        if eff_method in ("lama", "powerpaint"):
            if not self.model_ready and not self.ensure_model(blocking=True):
                raise RuntimeError(self._load_error or "模型未就绪")

        limit = max_side or self.max_side

        # 4) 推理
        if eff_method == "powerpaint":
            if not self.powerpaint.ensure_model(allow_download=False):
                raise RuntimeError(self.powerpaint.status().get("error") or "精修模型未就绪")
            lama_base = (
                self._inpaint_regions(image_rgb, mask, limit)
                if tile
                else self._inpaint_full(image_rgb, mask, limit)
            )
            result_full = self._refine_regions_powerpaint(
                image_rgb,
                lama_base,
                mask,
                limit,
                pure=False,
                prompt=clean_prompt,
                shape_guided=shape_guided,
                seed=seed,
            )
        elif eff_method == "powerpaint_pure":
            if not self.powerpaint.ensure_model(allow_download=False):
                raise RuntimeError(self.powerpaint.status().get("error") or "精修模型未就绪")
            result_full = self._refine_regions_powerpaint(
                image_rgb,
                image_rgb,
                mask,
                limit,
                pure=True,
                prompt=clean_prompt,
                shape_guided=shape_guided,
                seed=seed,
            )
        elif tile:
            result_full = self._inpaint_regions(image_rgb, mask, limit)
        else:
            result_full = self._inpaint_full(image_rgb, mask, limit)

        # 4.5) 颗粒再注入（必须在合成之前做，守住选区外 0 bit 底线）
        if grain and grain > 0:
            result_full = inject_grain(image_rgb, result_full, mask, strength=grain)

        # 5) 只在选区合成，选区外保持原始像素完全不变
        out = self._composite(image_rgb, result_full, mask, feather, expand_eff=expand_eff)
        elapsed = time.time() - t0
        tag = f"{eff_method}+text" if clean_prompt else eff_method
        logger.info(
            f"修复完成 {w}x{h}（{tag}{'/' + ('分区' if tile else '整图')}，"
            f"颗粒 {grain:g}，耗时 {elapsed:.2f}s，设备 {self.device}）"
        )
        return out, elapsed

    def inpaint_variants(
        self,
        image_rgb: np.ndarray,
        mask_alpha: np.ndarray,
        expand: int = config.DEFAULT_EXPAND,
        max_side: Optional[int] = None,
        feather: float = 1.6,
        method: str = "powerpaint",
        tile: bool = True,
        grain: float = config.DEFAULT_GRAIN,
        prompt: str = "",
        shape_guided: bool = False,
        base_seed: int = 42,
        count: int = 3,
    ) -> tuple[list[tuple[np.ndarray, str, float]], float]:
        """一次生成多套候选方案（默认 3 套），全部严格保证选区外 0 bit 不变。

        策略设计：
          - 有文本提示词（P_obj / P_shape）：LaMa 抹底仅跑 1 次（混合模式），
            随后用 3 个不同随机种子各跑 1 次 PowerPaint 生成 3 个创意变体；
          - 无文本提示词（去杂物）：
            · method == 'lama'：给出「LaMa 零幻觉 / 混合精修 / 纯扩散重构」三档同台对比；
            · method == 'powerpaint'：LaMa 抹底只算 1 次，给出「保守精修 / 质感均衡 / 强纹理重构」3 方案；
            · method == 'powerpaint_pure'：3 个不同随机种子的纯扩散方案。
        """
        t_all = time.time()
        h, w = image_rgb.shape[:2]
        if min(h, w) < config.MIN_REPAIR_SIDE:
            raise ValueError(f"图片太小（{w}×{h}）：长边至少 {config.MIN_REPAIR_SIDE} px 才能修复")

        mask = (mask_alpha > 8).astype(np.uint8) * 255
        if mask.max() == 0:
            raise ValueError("没有检测到涂抹区域，请先用画笔圈出目标区域")

        expand_eff = max(int(expand), 2)
        k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (expand_eff * 2 + 1, expand_eff * 2 + 1))
        mask = cv2.dilate(mask, k, iterations=1)

        if not self.powerpaint.ensure_model(allow_download=False):
            raise RuntimeError(self.powerpaint.status().get("error") or "3 方案候选需要 PowerPaint-V1 模型就绪")

        clean_prompt = " ".join(str(prompt or "").strip().split())
        limit = max_side or self.max_side
        n_var = max(2, min(3, int(count)))
        seeds = [int(base_seed), int(base_seed) + 101, int(base_seed) + 211][:n_var]

        def _finish(raw_rgb: np.ndarray) -> np.ndarray:
            rf = inject_grain(image_rgb, raw_rgb, mask, strength=grain) if (grain and grain > 0) else raw_rgb
            return self._composite(image_rgb, rf, mask, feather, expand_eff=expand_eff)

        # 按需计算一次 LaMa 底图，所有依赖 LaMa 的方案复用，省掉重复推理耗时
        need_lama = (method in ("lama", "powerpaint")) or (bool(clean_prompt) and method != "powerpaint_pure")
        lama_base = None
        t_lama = 0.0
        if need_lama:
            if not self.model_ready and not self.ensure_model(blocking=True):
                raise RuntimeError(self._load_error or "LaMa 模型未就绪")
            tl0 = time.time()
            lama_base = (
                self._inpaint_regions(image_rgb, mask, limit)
                if tile
                else self._inpaint_full(image_rgb, mask, limit)
            )
            t_lama = time.time() - tl0

        results: list[tuple[np.ndarray, str, float]] = []

        if clean_prompt:
            # 文本修改模式：3 个不同随机种子生成 3 个变体
            use_pure = (method == "powerpaint_pure") or (lama_base is None)
            base_in = image_rgb if use_pure else lama_base
            for i, sd in enumerate(seeds):
                tv0 = time.time()
                raw = self._refine_regions_powerpaint(
                    image_rgb,
                    base_in,
                    mask,
                    limit,
                    pure=use_pure,
                    prompt=clean_prompt,
                    shape_guided=shape_guided,
                    seed=sd,
                )
                results.append((_finish(raw), f"文本方案 {i + 1}", round(time.time() - tv0, 2)))
        elif method == "lama":
            # LaMa 模式下开 3 方案：直接把「LaMa 极速 / 混合精修 / 纯扩散」摆到眼前三选一
            results.append((_finish(lama_base), "LaMa 极速", round(t_lama, 2)))
            tv1 = time.time()
            raw_hyb = self._refine_regions_powerpaint(
                image_rgb, lama_base, mask, limit, pure=False, seed=seeds[1]
            )
            results.append((_finish(raw_hyb), "混合精修", round(time.time() - tv1, 2)))
            if n_var >= 3:
                tv2 = time.time()
                raw_pure = self._refine_regions_powerpaint(
                    image_rgb, image_rgb, mask, limit, pure=True, seed=seeds[2]
                )
                results.append((_finish(raw_pure), "纯扩散重构", round(time.time() - tv2, 2)))
        elif method == "powerpaint":
            # 混合精修 3 档梯度：保守贴合 / 质感均衡 / 深度重构
            plan = [
                ("保守精修", False, 0.60, 8.5, seeds[0]),
                ("质感均衡", False, 0.76, 9.0, seeds[1]),
                ("深度重构", True,  1.00, 9.8, seeds[2] if len(seeds) > 2 else seeds[0] + 211),
            ][:n_var]
            for label, is_pure, st_v, gd_v, sd in plan:
                tv0 = time.time()
                base_in = image_rgb if is_pure else lama_base
                raw = self._refine_regions_powerpaint(
                    image_rgb,
                    base_in,
                    mask,
                    limit,
                    pure=is_pure,
                    strength_override=st_v,
                    guidance_override=gd_v,
                    seed=sd,
                )
                results.append((_finish(raw), label, round(time.time() - tv0, 2)))
        else:
            # 纯扩散模式：3 个随机种子变体
            for i, sd in enumerate(seeds):
                tv0 = time.time()
                raw = self._refine_regions_powerpaint(
                    image_rgb, image_rgb, mask, limit, pure=True, seed=sd
                )
                results.append((_finish(raw), f"重构方案 {i + 1}", round(time.time() - tv0, 2)))

        total_elapsed = time.time() - t_all
        logger.info(
            f"生成 {len(results)} 套候选方案 {w}x{h}（method={method}，"
            f"prompt={bool(clean_prompt)}，总耗时 {total_elapsed:.2f}s）"
        )
        return results, total_elapsed

    # -------------------------------------------------- 整图模式

    def _inpaint_full(self, image: np.ndarray, mask: np.ndarray, limit: int) -> np.ndarray:
        """整图缩放到 limit 以内再推理。

        大图上这个模式会把补出来的内容再放大回去，细节会糊，
        所以默认走分区模式；这里主要作为「区域太大切不动」时的兜底。
        """
        h, w = image.shape[:2]
        scale = 1.0
        if limit and max(h, w) > limit:
            scale = limit / max(h, w)
            nw, nh = max(1, int(w * scale + 0.5)), max(1, int(h * scale + 0.5))
            work = cv2.resize(image, (nw, nh), interpolation=cv2.INTER_AREA)
            mwork = cv2.resize(mask, (nw, nh), interpolation=cv2.INTER_AREA)
            mwork = (mwork > 8).astype(np.uint8) * 255
        else:
            work, mwork = image, mask

        img_pad = pad_fft_smooth(work, config.PAD_MOD)
        mask_pad = pad_fft_smooth(mwork, config.PAD_MOD)[:, :, 0]
        wh, ww = work.shape[:2]
        pred = self._run_model(img_pad, mask_pad)[:wh, :ww]

        if scale != 1.0:
            pred = cv2.resize(pred, (w, h), interpolation=cv2.INTER_LANCZOS4)
        return self._match_seam_color(image, pred, mask)

    # -------------------------------------------------- 分区模式

    TILE_OVERLAP = 160      # 瓦片重叠像素，用来消除接缝
    MIN_TILE = 640          # 瓦片最小边长

    def _inpaint_regions(self, image: np.ndarray, mask: np.ndarray, limit: int) -> np.ndarray:
        """按连通选区裁剪并送模型：小缺陷保 1:1 细节，大物体保全局结构，零跨瓦片重影。

        相比早期实现的四项关键改进：
          1. 充足上下文边距（0.85 × 选区跨度，至少 160px）：让 LaMa FFC 看全周围栏杆/墙面/天空渐变。
          2. 绝不把单个连通大洞切进多块瓦片：单连通域一次整体推理，彻底消除瓦片拼接重影。
          3. 甜点分辨率自适应：小缺陷（<= LAMA_SWEET_HOLE）严格 1:1 原分辨率；
             大洞按比例对齐到 LaMa FFC 甜点尺度（>= LAMA_SWEET_MIN_CROP），结构更连贯。
          4. 5-smooth FFT 补边 + 原始预测边界残差扩散：规避 cuFFT 慢质数并抹平补丁色差接缝。
        """
        H, W = image.shape[:2]
        n, _labels, stats, _centroids = cv2.connectedComponentsWithStats(mask, connectivity=8)
        boxes = [
            (int(x), int(y), int(x + bw), int(y + bh))
            for x, y, bw, bh, area in stats[1:]
            if area >= 16
        ]
        if not boxes:
            return self._inpaint_full(image, mask, limit)

        # 挨得近的区域合并，免得同一个物体被拆成几块分别补；
        # 间距收紧到 <= 96px，避免画面左右两侧无关路人被强行并成整图大块导致分辨率下降
        boxes = self._merge_boxes(boxes, gap=min(96, max(48, limit // 24)))
        logger.debug(f"分区推理：{n - 1} 个连通块 -> 合并为 {len(boxes)} 个区域")

        out = image.copy()

        for bx0, by0, bx1, by1 in boxes:
            bw, bh = bx1 - bx0, by1 - by0
            hole_span = max(bw, bh)
            # 充足上下文：让 FFC 全局卷积看到完整的背景走向与明暗渐变
            margin = min(max(H, W), max(160, int(0.85 * hole_span)))
            cx0, cy0 = max(0, bx0 - margin), max(0, by0 - margin)
            cx1, cy1 = min(W, bx1 + margin), min(H, by1 + margin)

            crop = image[cy0:cy1, cx0:cx1]
            cmask = mask[cy0:cy1, cx0:cx1]
            ch, cw = crop.shape[:2]
            crop_span = max(ch, cw)

            # 甜点分辨率：小缺陷保 1:1 清晰度，大物体压到 LaMa 最擅长的结构尺度
            eff_limit = limit
            if config.LAMA_SWEET_HOLE > 0 and hole_span > config.LAMA_SWEET_HOLE:
                target_scale = config.LAMA_SWEET_HOLE / float(hole_span)
                target_crop = max(
                    config.LAMA_SWEET_MIN_CROP, int(round(crop_span * target_scale))
                )
                eff_limit = min(limit, target_crop) if limit else target_crop

            pred = self._run_tile(crop, cmask, eff_limit)
            # 必须在贴回原图之前对原始 pred 做接缝色差扩散（外环上 pred 才含模型真实偏移）
            pred = self._match_seam_color(crop, pred, cmask)

            sub_out = out[cy0:cy1, cx0:cx1]
            sub_out[cmask > 0] = pred[cmask > 0]

        return out

    def _refine_regions_powerpaint(
        self,
        image: np.ndarray,
        base_img: np.ndarray,
        mask: np.ndarray,
        limit: int,
        pure: bool = False,
        prompt: str = "",
        shape_guided: bool = False,
        seed: int = 42,
        strength_override: Optional[float] = None,
        guidance_override: Optional[float] = None,
    ) -> np.ndarray:
        """PowerPaint-V1 分区推理：
          · pure=False（混合精修）：从 LaMa 抹净的 base_img 出发，稳且质感真；
          · pure=True （纯扩散）：直接从原图出发，strength=1.0；
          · prompt 非空时自动切入 P_obj / P_shape 文本局部生成，并抬高重绘自由度。
        """
        H, W = image.shape[:2]
        n, _labels, stats, _centroids = cv2.connectedComponentsWithStats(mask, connectivity=8)
        boxes = [
            (int(x), int(y), int(x + bw), int(y + bh))
            for x, y, bw, bh, area in stats[1:]
            if area >= 16
        ]
        if not boxes:
            return base_img

        boxes = self._merge_boxes(boxes, gap=min(96, max(48, limit // 24)))
        out = base_img.copy()

        has_text = bool(str(prompt or "").strip())
        if strength_override is not None:
            eff_strength = float(strength_override)
        elif pure:
            eff_strength = 1.0
        elif has_text:
            # 文本生成从 LaMa 净底图出发，用高 strength 让新物体干净长出来且不带原杂物鬼影
            eff_strength = 0.96
        else:
            eff_strength = config.POWERPAINT_STRENGTH

        if guidance_override is not None:
            eff_guidance = float(guidance_override)
        elif has_text:
            eff_guidance = 8.5
        elif pure:
            eff_guidance = 10.0
        else:
            eff_guidance = config.POWERPAINT_GUIDANCE

        for bx0, by0, bx1, by1 in boxes:
            bw, bh = bx1 - bx0, by1 - by0
            margin = min(max(H, W), max(160, int(0.85 * max(bw, bh))))
            cx0, cy0 = max(0, bx0 - margin), max(0, by0 - margin)
            cx1, cy1 = min(W, bx1 + margin), min(H, by1 + margin)

            crop_orig = image[cy0:cy1, cx0:cx1]
            crop_in = base_img[cy0:cy1, cx0:cx1]
            cmask = mask[cy0:cy1, cx0:cx1]

            pred = self.powerpaint.refine_crop(
                crop_in,
                cmask,
                strength=eff_strength,
                guidance=eff_guidance,
                seed=seed,
                prompt=prompt,
                shape_guided=shape_guided,
            )
            # SD 1.5 VAE 解码本身带 ±3~8 级整体偏色/提亮，导致天空等平滑区出现微弱框边；
            # _match_seam_color 只采样选区外环的 VAE 往返残差（不碰新物体的颜色），
            # 无论去杂物还是文本生成都做一次外环色偏对齐，即可消除白框且保住新物体本色。
            pred = self._match_seam_color(crop_orig, pred, cmask)
            sub_out = out[cy0:cy1, cx0:cx1]
            sub_out[cmask > 0] = pred[cmask > 0]

        return out

    def _run_tile(self, crop: np.ndarray, cmask: np.ndarray, limit: int) -> np.ndarray:
        """对单个区域跑一次推理，返回与原裁剪同尺寸的原始预测。"""
        h, w = crop.shape[:2]
        scale = 1.0
        if limit and max(h, w) > limit:
            scale = limit / max(h, w)
            nw, nh = max(16, int(w * scale + 0.5)), max(16, int(h * scale + 0.5))
            work = cv2.resize(crop, (nw, nh), interpolation=cv2.INTER_AREA)
            mwork = cv2.resize(cmask, (nw, nh), interpolation=cv2.INTER_AREA)
            mwork = (mwork > 8).astype(np.uint8) * 255
        else:
            work, mwork = crop, cmask

        img_pad = pad_fft_smooth(work, config.PAD_MOD)
        mask_pad = pad_fft_smooth(mwork, config.PAD_MOD)[:, :, 0]
        wh, ww = work.shape[:2]
        pred = self._run_model(img_pad, mask_pad)[:wh, :ww]

        if scale != 1.0:
            pred = cv2.resize(pred, (w, h), interpolation=cv2.INTER_LANCZOS4)
        return pred

    @staticmethod
    def _merge_boxes(boxes: list[tuple[int, int, int, int]], gap: int) -> list[tuple[int, int, int, int]]:
        """把互相靠近（间距小于 gap）的矩形合并成一个。"""
        boxes = [list(b) for b in boxes]
        changed = True
        while changed and len(boxes) > 1:
            changed = False
            merged: list[list[int]] = []
            while boxes:
                a = boxes.pop()
                i = 0
                while i < len(boxes):
                    b = boxes[i]
                    if (a[0] - gap <= b[2] and b[0] - gap <= a[2]
                            and a[1] - gap <= b[3] and b[1] - gap <= a[3]):
                        a = [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]
                        boxes.pop(i)
                        changed = True
                    else:
                        i += 1
                merged.append(a)
            boxes = merged
        return [tuple(b) for b in boxes]  # type: ignore[return-value]

    @staticmethod
    def _plan_tiles(x0: int, y0: int, x1: int, y1: int, tile: int, overlap: int):
        """把一个矩形切成不超过 tile 的瓦片；装得下就返回它自己。"""
        def starts(a0: int, a1: int) -> list[tuple[int, int]]:
            if a1 - a0 <= tile:
                return [(a0, a1)]
            step = max(1, tile - overlap)
            segs, s = [], a0
            while True:
                e = min(s + tile, a1)
                segs.append((s, e))
                if e >= a1:
                    break
                s += step
            return segs

        xs = starts(x0, x1)
        ys = starts(y0, y1)
        return [(a, c, b, d) for (a, b) in xs for (c, d) in ys]

    @staticmethod
    def _ramp_weights(h: int, w: int, ramp: int) -> np.ndarray:
        """中间为 1、边缘按距离线性降到 0 的权重图，用来混合相邻瓦片。"""
        ramp = max(1, min(ramp, min(h, w) // 2 or 1))
        wx = np.minimum(np.arange(w), w - 1 - np.arange(w)).astype(np.float32)
        wy = np.minimum(np.arange(h), h - 1 - np.arange(h)).astype(np.float32)
        wx = np.clip(wx / ramp, 0.0, 1.0)
        wy = np.clip(wy / ramp, 0.0, 1.0)
        # 保证不会整块权重都为 0
        return np.maximum(wy[:, None] * wx[None, :], 1e-3)

    # -------------------------------------------------- 内部

    def _run_model(self, img_pad: np.ndarray, mask_pad: np.ndarray, attempt: int = 0) -> np.ndarray:
        """跑一次模型。显存不足时逐级降尺寸，最后退到 CPU。"""
        import torch

        assert self._model is not None
        try:
            return self._model.run(img_pad, mask_pad)
        except torch.cuda.OutOfMemoryError:
            torch.cuda.empty_cache()
            if attempt >= 2:
                logger.warning("显存持续不足，改用 CPU 跑这一步")
                self._model.to("cpu")
                self.device = "cpu"
                return self._model.run(img_pad, mask_pad)

            h, w = img_pad.shape[:2]
            new_h, new_w = max(8, int(h * 0.7)), max(8, int(w * 0.7))
            logger.warning(f"显存不足，把这一块缩到 {new_w}x{new_h} 重试（第 {attempt + 1} 次）")
            img_small = cv2.resize(img_pad, (new_w, new_h), interpolation=cv2.INTER_AREA)
            mask_small = cv2.resize(mask_pad, (new_w, new_h), interpolation=cv2.INTER_NEAREST)
            img_small = pad_img_to_modulo(img_small, config.PAD_MOD)
            mask_small = pad_img_to_modulo(mask_small, config.PAD_MOD)[:, :, 0]
            return self._run_model(img_small, mask_small, attempt + 1)

    @staticmethod
    def _match_seam_color(
        crop_orig: np.ndarray, pred_raw: np.ndarray, cmask: np.ndarray
    ) -> np.ndarray:
        """纯选区内无缝色调/亮度对齐（类泊松低频残差扩散）。

        LaMa 原始输出在选区外环上常带有 ±2~8 级的轻微偏色或亮度漂移，
        在天空、墙面、皮肤等平滑区域贴回原图时会留下隐约的“创可贴”边界。
        这里提取外环 1~5px 上的残差 (crop_orig - pred_raw)，经多尺度归一化高斯松弛
        平滑扩散进选区内部并加回 pred_raw，仅消除低频接缝跳变，保留 100% 内部纹理，
        且最终合成仍在选区内完成，绝不触碰选区外任何像素。
        """
        m = cmask > 0
        if not np.any(m):
            return pred_raw

        k_out = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))
        ring = (cv2.dilate(cmask, k_out, iterations=1) > 0) & (~m)
        if np.count_nonzero(ring) < 8:
            return pred_raw

        orig_f = crop_orig.astype(np.float32)
        pred_f = pred_raw.astype(np.float32)
        # 夹取单像素极端跳变，避免强边缘纹理抖动拉偏低频偏移场
        res = np.clip(orig_f - pred_f, -24.0, 24.0)

        ch, cw = cmask.shape
        ds = min(1.0, 256.0 / max(ch, cw))
        sw, sh = max(8, int(round(cw * ds))), max(8, int(round(ch * ds)))

        r_w = ring.astype(np.float32)
        if ds < 1.0:
            w_s = cv2.resize(r_w, (sw, sh), interpolation=cv2.INTER_AREA)
            val_s = cv2.resize(res * r_w[:, :, None], (sw, sh), interpolation=cv2.INTER_AREA)
            m_s = cv2.resize(m.astype(np.float32), (sw, sh), interpolation=cv2.INTER_AREA) > 0.25
            bc_mask = (w_s > 0.05) & (~m_s)
            bc_val = np.zeros((sh, sw, 3), np.float32)
            bc_val[bc_mask] = val_s[bc_mask] / np.maximum(w_s[bc_mask, None], 1e-5)
        else:
            m_s = m
            bc_mask = ring
            bc_val = np.zeros((sh, sw, 3), np.float32)
            bc_val[bc_mask] = res[bc_mask]

        if not np.any(bc_mask) or not np.any(m_s):
            return pred_raw

        mean_res = np.median(bc_val[bc_mask], axis=0)
        field = np.zeros((sh, sw, 3), np.float32)
        field[m_s] = mean_res
        field[bc_mask] = bc_val[bc_mask]

        w_act = (m_s | bc_mask).astype(np.float32)
        for sigma in (16.0, 8.0, 4.0, 2.0, 1.0, 1.0):
            num = cv2.GaussianBlur(field * w_act[:, :, None], (0, 0), sigmaX=sigma)
            den = cv2.GaussianBlur(w_act, (0, 0), sigmaX=sigma)
            upd = num / np.maximum(den[:, :, None], 1e-5)
            field[m_s] = upd[m_s]
            field[bc_mask] = bc_val[bc_mask]

        delta = cv2.resize(field, (cw, ch), interpolation=cv2.INTER_LINEAR) if ds < 1.0 else field
        return np.clip(pred_f + delta + 0.5, 0, 255).astype(np.uint8)

    @staticmethod
    def _composite(
        original: np.ndarray,
        painted: np.ndarray,
        mask: np.ndarray,
        feather: float,
        expand_eff: Optional[int] = None,
    ) -> np.ndarray:
        """把修复结果贴回原图（严格向内距离场羽化）。

        硬约束保证：
          · 选区外（mask == 0）处 alpha 严格为 0 —— 哪怕紧贴边界外 1px 也 bit 级不变，
            彻底杜绝旧版 GaussianBlur 向选区外泄漏的问题。
          · 羽化过渡带完全落在外扩安全环（<= expand_eff）内，用户实际涂抹的物体核心
            100% 采用修复结果，绝不留下残影。
        """
        if not feather or feather <= 0:
            alpha = (mask > 0).astype(np.float32)
        else:
            dist_in = cv2.distanceTransform(mask, cv2.DIST_L2, 5)
            cap = float(expand_eff) if expand_eff is not None else max(2.0, float(feather) * 2.5)
            w_f = min(max(float(feather) * 2.5, 1.5), max(1.5, cap))
            t = np.clip(dist_in / w_f, 0.0, 1.0)
            alpha = t * t * (3.0 - 2.0 * t)
            alpha[mask == 0] = 0.0
        alpha3 = alpha[:, :, None]

        out = original.astype(np.float32) * (1.0 - alpha3) + painted.astype(np.float32) * alpha3
        return np.clip(out + 0.5, 0, 255).astype(np.uint8)
