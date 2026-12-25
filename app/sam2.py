"""SAM 2.1 Hiera Tiny 语义选区引擎（Apache-2.0，~156 MB，零 torchvision 依赖）。

为什么自己写 15 行 OpenCV/PyTorch 预处理而不用 Sam2Processor：
  transformers 的 Sam2ImageProcessor 强依赖 torchvision；
  而预处理本质只是双线性缩放到 1024×1024 + ImageNet 归一化，
  直接手写不仅省掉整个 torchvision 依赖，单次点选解码还更快（~20ms）。

缓存策略：
  按 cache_key（会话 ID + 图像步骤号 + 尺寸）缓存最近 2 张图的图像特征 embedding，
  整图只编码一次（~85ms），之后连续点选（+ / - 细化）和框选都只需 ~20ms。
"""

from __future__ import annotations

import os
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Optional

import cv2
import numpy as np
from loguru import logger

from . import config

_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)
_SAM_SIZE = 1024
_ALLOW_PATTERNS = ["config.json", "model.safetensors", "preprocessor_config.json"]


def _has_transformers_sam2() -> bool:
    import importlib.util

    try:
        return importlib.util.find_spec("transformers.models.sam2") is not None
    except Exception:  # noqa: BLE001
        return False


class Sam2Engine:
    """线程安全的 SAM 2.1 语义分割引擎（按需加载，不破坏无 transformers 环境）。"""

    def __init__(self, device: Optional[str] = None):
        from .engine import pick_device

        self.device = pick_device(device or config.DEVICE)
        self.model_dir: Path = config.SAM2_DIR
        self._model = None
        self._dtype = None
        self._lock = threading.RLock()
        self._cache: OrderedDict[tuple, object] = OrderedDict()
        self._cache_limit = 2
        self._downloading = False
        self._download_error = ""
        self._load_error = ""
        self._supported = _has_transformers_sam2()

    # -------------------------------------------------- 状态

    @property
    def supported(self) -> bool:
        return self._supported

    @property
    def model_downloaded(self) -> bool:
        return (self.model_dir / "model.safetensors").exists() and (
            self.model_dir / "config.json"
        ).exists()

    @property
    def model_ready(self) -> bool:
        return self._model is not None

    def status(self) -> dict:
        return {
            "supported": self._supported,
            "downloaded": self.model_downloaded,
            "ready": self.model_ready,
            "downloading": self._downloading,
            "device": self.device,
            "error": self._load_error or self._download_error,
        }

    # -------------------------------------------------- 下载与加载

    def _download_blocking(self) -> bool:
        if self.model_downloaded:
            return True
        from huggingface_hub import snapshot_download

        self._downloading = True
        self._download_error = ""
        self.model_dir.mkdir(parents=True, exist_ok=True)
        # 先走当前环境（含用户代理），不通则自动切换国内镜像 hf-mirror.com
        endpoints = [os.environ.get("HF_ENDPOINT"), "https://hf-mirror.com"]
        last_err = ""
        try:
            for ep in endpoints:
                try:
                    kwargs = {
                        "repo_id": config.SAM2_REPO,
                        "local_dir": str(self.model_dir),
                        "allow_patterns": _ALLOW_PATTERNS,
                    }
                    if ep:
                        kwargs["endpoint"] = ep
                    logger.info(f"下载 SAM 2.1 Tiny（~156 MB，源：{ep or 'huggingface.co'}）…")
                    snapshot_download(**kwargs)
                    if self.model_downloaded:
                        logger.info(f"SAM 2.1 Tiny 下载完成：{self.model_dir}")
                        return True
                except Exception as e:  # noqa: BLE001
                    last_err = f"{type(e).__name__}: {e}"
                    logger.warning(f"SAM 2.1 源 {ep or 'default'} 失败：{last_err}")
            self._download_error = last_err or "SAM 2.1 下载失败"
            return False
        finally:
            self._downloading = False

    def ensure_model(self, allow_download: bool = False) -> bool:
        """确保 SAM 2.1 已加载；默认只加载本地已有权重，allow_download=True 时按需拉取。"""
        if not self._supported:
            return False
        with self._lock:
            if self._model is not None:
                return True
            if not self.model_downloaded:
                if not allow_download:
                    return False
                if not self._download_blocking():
                    return False

            try:
                import torch
                from transformers import Sam2Model

                t0 = time.perf_counter()
                use_bf16 = self.device == "cuda" and torch.cuda.is_bf16_supported()
                self._dtype = torch.bfloat16 if use_bf16 else torch.float32
                model = (
                    Sam2Model.from_pretrained(str(self.model_dir), dtype=self._dtype)
                    .to(self.device)
                    .eval()
                )
                # 做一次轻预热（用与线上一致的 multimask_output=True，消除首次框选/点选 JIT 抖动）
                dummy = torch.zeros(
                    (1, 3, _SAM_SIZE, _SAM_SIZE), device=self.device, dtype=self._dtype
                )
                with torch.inference_mode():
                    emb = model.get_image_embeddings(dummy)
                    box = torch.tensor(
                        [[[256.0, 256.0, 768.0, 768.0]]],
                        device=self.device,
                        dtype=self._dtype,
                    )
                    _ = model(image_embeddings=emb, input_boxes=box, multimask_output=True)
                    pts = torch.tensor([[[[512.0, 512.0]]]], device=self.device, dtype=self._dtype)
                    lbl = torch.tensor([[[1]]], device=self.device, dtype=torch.int64)
                    _ = model(
                        image_embeddings=emb,
                        input_points=pts,
                        input_labels=lbl,
                        multimask_output=True,
                    )
                if self.device == "cuda":
                    torch.cuda.synchronize()
                self._model = model
                self._load_error = ""
                logger.info(
                    f"SAM 2.1 Tiny 加载并预热完成（{self.device} / {self._dtype}，"
                    f"耗时 {time.perf_counter() - t0:.2f}s）"
                )
                return True
            except Exception as e:  # noqa: BLE001
                self._load_error = f"{type(e).__name__}: {e}"
                logger.exception("SAM 2.1 加载失败")
                return False

    def load_async(self, allow_download: bool = False) -> None:
        """后台预热（仅当本地已下载权重，或显式 allow_download=True 时才拉取）。"""
        if not self._supported:
            return
        if not allow_download and not self.model_downloaded:
            return

        def _work():
            try:
                self.ensure_model(allow_download=allow_download)
            except Exception as e:  # noqa: BLE001
                logger.error(f"后台加载 SAM 2.1 失败：{e}")

        threading.Thread(target=_work, daemon=True).start()

    # -------------------------------------------------- 推理与特征缓存

    def _get_embeddings(self, image_rgb: np.ndarray, cache_key: Optional[tuple]):
        import torch

        if cache_key is not None and cache_key in self._cache:
            self._cache.move_to_end(cache_key)
            return self._cache[cache_key]

        resized = cv2.resize(image_rgb, (_SAM_SIZE, _SAM_SIZE), interpolation=cv2.INTER_LINEAR)
        x = (resized.astype(np.float32) / 255.0 - _MEAN) / _STD
        x = np.transpose(x, (2, 0, 1))[None, ...]
        pv = torch.from_numpy(np.ascontiguousarray(x)).to(device=self.device, dtype=self._dtype)
        with torch.inference_mode():
            emb = self._model.get_image_embeddings(pv)

        if cache_key is not None:
            self._cache[cache_key] = emb
            self._cache.move_to_end(cache_key)
            while len(self._cache) > self._cache_limit:
                self._cache.popitem(last=False)
        return emb

    def warm_image_async(self, image_rgb: np.ndarray, cache_key: tuple) -> None:
        """打开图片或更新步骤后在后台预编码特征（~85ms），让用户第一次点击/框选即达 ~20ms。"""
        if not self.model_ready:
            return
        img_copy = image_rgb

        def _work():
            try:
                with self._lock:
                    if self.model_ready:
                        self._get_embeddings(img_copy, cache_key)
            except Exception:  # noqa: BLE001
                pass

        threading.Thread(target=_work, daemon=True).start()

    @staticmethod
    def _post_mask(logits, out_hw: tuple[int, int]) -> np.ndarray:
        import torch
        import torch.nn.functional as F

        up = F.interpolate(logits.float(), size=out_hw, mode="bilinear", align_corners=False)[0, 0]
        # 平滑抗锯齿边缘，干净压掉背景极小残值
        alpha = torch.clamp((torch.sigmoid(up * 2.5) - 0.25) / 0.50, 0.0, 1.0)
        return (alpha.cpu().numpy() * 255.0 + 0.5).astype(np.uint8)

    def predict_box(
        self,
        image_rgb: np.ndarray,
        x0: float,
        y0: float,
        x1: float,
        y1: float,
        cache_key: Optional[tuple] = None,
        out_hw: Optional[tuple[int, int]] = None,
    ) -> np.ndarray:
        """框选语义分割：输入图像坐标系松散框 (x0, y0, x1, y1)，返回平滑 alpha mask。"""
        import torch

        if not self.ensure_model(allow_download=False):
            raise RuntimeError(self._load_error or "SAM 2.1 模型未就绪")

        h, w = image_rgb.shape[:2]
        oh, ow = out_hw if out_hw is not None else (h, w)
        bx0, bx1 = max(0.0, min(x0, x1)), min(float(w), max(x0, x1))
        by0, by1 = max(0.0, min(y0, y1)), min(float(h), max(y0, y1))
        if bx1 - bx0 < 2.0 or by1 - by0 < 2.0:
            return np.zeros((oh, ow), np.uint8)

        sx, sy = _SAM_SIZE / float(w), _SAM_SIZE / float(h)
        with self._lock:
            emb = self._get_embeddings(image_rgb, cache_key)
            box_t = torch.tensor(
                [[[bx0 * sx, by0 * sy, bx1 * sx, by1 * sy]]],
                device=self.device,
                dtype=self._dtype,
            )
            # 开 multimask_output=True 拿 3 个尺度候选，按「预测 IoU × 框内纯度」择优，
            # 防止宽松大框下 SAM 误选整张背景图而不是框内的目标物体。
            with torch.inference_mode():
                out = self._model(
                    image_embeddings=emb,
                    input_boxes=box_t,
                    multimask_output=True,
                )
                scores = out.iou_scores.float().cpu()[0, 0].numpy()
                masks_256 = out.pred_masks[:, 0].float()  # (1, 3, 256, 256)
                mh, mw = masks_256.shape[-2:]
                rx0 = max(0, int(round(bx0 * mw / float(w))))
                ry0 = max(0, int(round(by0 * mh / float(h))))
                rx1 = min(mw, max(rx0 + 1, int(round(bx1 * mw / float(w)))))
                ry1 = min(mh, max(ry0 + 1, int(round(by1 * mh / float(h)))))
                box_256 = np.zeros((mh, mw), bool)
                box_256[ry0:ry1, rx0:rx1] = True
                box_area_256 = float(max(1, np.count_nonzero(box_256)))

                best_idx = int(np.argmax(scores))
                best_rank = -1.0
                m_np = (masks_256[0].cpu().numpy() > 0)
                for idx in range(m_np.shape[0]):
                    tot = float(np.count_nonzero(m_np[idx]))
                    if tot < 1.0:
                        continue
                    in_cnt = float(np.count_nonzero(m_np[idx] & box_256))
                    purity = in_cnt / tot                # 选区落在框内的比例
                    fill = in_cnt / box_area_256         # 占框面积比
                    # 排除铺满整个画布的背景掩码，惩罚溢出框外
                    pen = 0.25 if fill > 0.92 else 1.0
                    rank = float(scores[idx]) * (purity ** 1.5) * pen
                    if rank > best_rank:
                        best_rank = rank
                        best_idx = idx

                if float(scores[best_idx]) < 0.65:
                    # 置信度偏低说明框内缺乏清晰语义主体（如纯渐变背景），返回空让接口无缝回退 GrabCut
                    return np.zeros((oh, ow), np.uint8)

                alpha = self._post_mask(masks_256[:, best_idx : best_idx + 1], (oh, ow))

        # 框选语义上应收敛在用户画的框内（允许 2px 抗锯齿缓冲），绝不往框外漏选
        ox0 = max(0, int(np.floor(bx0 * ow / float(w))) - 2)
        oy0 = max(0, int(np.floor(by0 * oh / float(h))) - 2)
        ox1 = min(ow, int(np.ceil(bx1 * ow / float(w))) + 2)
        oy1 = min(oh, int(np.ceil(by1 * oh / float(h))) + 2)
        clamped = np.zeros_like(alpha)
        clamped[oy0:oy1, ox0:ox1] = alpha[oy0:oy1, ox0:ox1]
        return clamped

    def predict_points(
        self,
        image_rgb: np.ndarray,
        points_xy: list[tuple[float, float]],
        labels: list[int],
        cache_key: Optional[tuple] = None,
        out_hw: Optional[tuple[int, int]] = None,
    ) -> np.ndarray:
        """点选语义分割：支持正点 (label=1) 与负点 (label=0) 实时交互细化。"""
        import torch

        if not self.ensure_model(allow_download=False):
            raise RuntimeError(self._load_error or "SAM 2.1 模型未就绪")

        h, w = image_rgb.shape[:2]
        oh, ow = out_hw if out_hw is not None else (h, w)
        if not points_xy or len(points_xy) != len(labels):
            return np.zeros((oh, ow), np.uint8)

        sx, sy = _SAM_SIZE / float(w), _SAM_SIZE / float(h)
        pts_scaled = [[float(px) * sx, float(py) * sy] for px, py in points_xy]
        lbl_int = [1 if int(v) > 0 else 0 for v in labels]

        with self._lock:
            emb = self._get_embeddings(image_rgb, cache_key)
            pts_t = torch.tensor([[pts_scaled]], device=self.device, dtype=self._dtype)
            lbl_t = torch.tensor([[lbl_int]], device=self.device, dtype=torch.int64)
            # 单点有多尺度歧义（部件 vs 整体），取多候选里预测 IoU 最高的；
            # 多点交互时同样保留 3 候选择优，手感比强行单一输出更稳。
            with torch.inference_mode():
                out = self._model(
                    image_embeddings=emb,
                    input_points=pts_t,
                    input_labels=lbl_t,
                    multimask_output=True,
                )
                scores = out.iou_scores.float().cpu()[0, 0].numpy()
                best_idx = int(np.argmax(scores))
                return self._post_mask(
                    out.pred_masks[:, 0, best_idx : best_idx + 1], (oh, ow)
                )
