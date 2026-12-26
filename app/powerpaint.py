"""PowerPaint-V1 fp16 精修引擎（与 LaMa 组成 8 GB 显存友好的混合移除管线）。

设计定位（为什么做「LaMa 抹底 + PowerPaint 精修」混合，而非纯扩散直出）：
  · 纯扩散模型在天空、暗夜等简洁背景上容易按选区剪影脑补异物（例如把圆灯笼变成满月）；
  · LaMa 单步前馈完全不脑补异物，但在复杂几何纹理（砖格、栏杆阴影、混凝土颗粒）上容易发柔；
  · 混合管线先用 LaMa 干净移除物体并铺平大结构，再用 PowerPaint-V1（专用 P_ctxt / P_obj
    词向量，strength=0.76）从 LaMa 潜空间精修高频结构与质感，最后经 CleanPlate 接缝对齐与
    严格向内羽化合成 —— 实测峰值显存仅 ~3.0 GB、耗时 ~3.5s、选区外 100% bit 级不变。

按需懒加载：启动时不占任何显存，只有用户显式选用精修模式时才加载。
"""

from __future__ import annotations

import os
import threading
import time
from pathlib import Path
from typing import Optional

import cv2
import numpy as np
from loguru import logger
from PIL import Image

from . import config

_ALLOW_PATTERNS = [
    "model_index.json",
    "scheduler/*",
    "tokenizer/*",
    "text_encoder/config.json",
    "text_encoder/model.fp16.safetensors",
    "unet/config.json",
    "unet/diffusion_pytorch_model.fp16.safetensors",
    "vae/config.json",
    "vae/diffusion_pytorch_model.fp16.safetensors",
]

_P_CTXT = " ".join(f"P_ctxt_{i}" for i in range(10))
_P_OBJ = " ".join(f"P_obj_{i}" for i in range(10))
_P_SHAPE = " ".join(f"P_shape_{i}" for i in range(10))
_PROMPT_REMOVE = f"empty scene, clean background, {_P_CTXT}"
_NEG_REMOVE = f"{_P_OBJ}, object, artifact, text, watermark, person, animal, moon, sun, ball"
_NEG_GEN = "blurry, low quality, artifact, watermark, deformed, distorted, bad anatomy"


def build_powerpaint_prompts(prompt: str = "", shape_guided: bool = False) -> tuple[str, str]:
    """根据用户输入构造 PowerPaint-V1 任务专用正/负提示词。

    - prompt 为空：走 P_ctxt 上下文纯净去杂物（默认，100% 兼容旧行为）；
    - prompt 非空 + shape_guided=False：走 P_obj 文本局部替换/生成；
    - prompt 非空 + shape_guided=True ：走 P_shape 贴合选区形状生成。
    """
    clean = " ".join(str(prompt or "").strip().split())[:240]
    if not clean:
        return _PROMPT_REMOVE, _NEG_REMOVE
    task_tok = _P_SHAPE if shape_guided else _P_OBJ
    return f"{clean}, {task_tok}", _NEG_GEN


def _has_diffusers() -> bool:
    import importlib.util

    try:
        return importlib.util.find_spec("diffusers") is not None
    except Exception:  # noqa: BLE001
        return False


class PowerPaintEngine:
    """线程安全、按需加载的 PowerPaint-V1 fp16 精修引擎。"""

    def __init__(self, device: Optional[str] = None):
        from .engine import pick_device

        self.device = pick_device(device or config.DEVICE)
        self.model_dir: Path = config.POWERPAINT_DIR
        self._pipe = None
        self._lock = threading.RLock()
        self._downloading = False
        self._download_error = ""
        self._load_error = ""
        self._supported = _has_diffusers()

    @property
    def supported(self) -> bool:
        return self._supported

    @property
    def model_downloaded(self) -> bool:
        return (
            self.model_dir / "unet" / "diffusion_pytorch_model.fp16.safetensors"
        ).exists() and (self.model_dir / "model_index.json").exists()

    @property
    def model_ready(self) -> bool:
        return self._pipe is not None

    def unload(self) -> bool:
        """卸载 PowerPaint 释放约 2.5 GB 显存（供 PS 插件会话结束后归还显存给 Photoshop）。"""
        with self._lock:
            if self._pipe is None:
                return False
            self._pipe = None
        try:
            import gc
            import torch

            gc.collect()
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:  # noqa: BLE001
            pass
        logger.info("PowerPaint-V1 已卸载并归还显存")
        return True

    def status(self) -> dict:
        return {
            "supported": self._supported,
            "downloaded": self.model_downloaded,
            "ready": self.model_ready,
            "downloading": self._downloading,
            "device": self.device,
            "error": self._load_error or self._download_error,
        }

    def _download_blocking(self) -> bool:
        if self.model_downloaded:
            return True
        from huggingface_hub import snapshot_download

        self._downloading = True
        self._download_error = ""
        self.model_dir.mkdir(parents=True, exist_ok=True)
        endpoints = [os.environ.get("HF_ENDPOINT"), "https://hf-mirror.com"]
        last_err = ""
        try:
            for ep in endpoints:
                try:
                    kwargs = {
                        "repo_id": config.POWERPAINT_REPO,
                        "local_dir": str(self.model_dir),
                        "allow_patterns": _ALLOW_PATTERNS,
                    }
                    if ep:
                        kwargs["endpoint"] = ep
                    logger.info(f"下载 PowerPaint-V1 fp16（~2.1 GB，源：{ep or 'huggingface.co'}）…")
                    snapshot_download(**kwargs)
                    if self.model_downloaded:
                        logger.info(f"PowerPaint-V1 fp16 下载完成：{self.model_dir}")
                        return True
                except Exception as e:  # noqa: BLE001
                    last_err = f"{type(e).__name__}: {e}"
                    logger.warning(f"PowerPaint 源 {ep or 'default'} 失败：{last_err}")
            self._download_error = last_err or "PowerPaint-V1 下载失败"
            return False
        finally:
            self._downloading = False

    def download_async(self) -> None:
        if not self._supported or self._downloading or self.model_downloaded:
            return

        def _work():
            self._download_blocking()

        threading.Thread(target=_work, daemon=True).start()

    def ensure_model(self, allow_download: bool = False) -> bool:
        if not self._supported:
            self._load_error = "当前环境未安装 diffusers，无法使用精修模式"
            return False
        with self._lock:
            if self._pipe is not None:
                return True
            if not self.model_downloaded:
                if not allow_download:
                    self._load_error = "精修模型（PowerPaint-V1，约 2.1 GB）尚未下载"
                    return False
                if not self._download_blocking():
                    return False

            try:
                import torch
                from diffusers import DPMSolverMultistepScheduler, StableDiffusionInpaintPipeline

                t0 = time.perf_counter()
                use_bf16 = self.device == "cuda" and torch.cuda.is_bf16_supported()
                dtype = (
                    torch.bfloat16
                    if use_bf16
                    else (torch.float16 if self.device == "cuda" else torch.float32)
                )
                kwargs = dict(
                    torch_dtype=dtype,
                    safety_checker=None,
                    feature_extractor=None,
                    requires_safety_checker=False,
                )
                if self.device == "cuda":
                    kwargs["variant"] = "fp16"

                pipe = StableDiffusionInpaintPipeline.from_pretrained(
                    str(self.model_dir), **kwargs
                )
                pipe.scheduler = DPMSolverMultistepScheduler.from_config(
                    pipe.scheduler.config, use_karras_sigmas=True
                )
                pipe = pipe.to(self.device)
                # SD 1.5 的 VAE 在 fp16 下偶发数值溢出变 NaN（纯黑选区）；
                # bf16 拥有 fp32 同等指数位宽，非 bf16 显卡上把 VAE 升回 fp32 彻底杜绝黑块。
                if self.device == "cuda" and not use_bf16:
                    pipe.vae.to(dtype=torch.float32)
                    pipe.vae.config.force_upcast = True
                pipe.enable_attention_slicing()
                pipe.set_progress_bar_config(disable=True)
                self._pipe = pipe
                self._load_error = ""
                logger.info(
                    f"PowerPaint-V1 加载完成（{self.device} / {dtype}，"
                    f"耗时 {time.perf_counter() - t0:.2f}s）"
                )
                return True
            except Exception as e:  # noqa: BLE001
                self._load_error = f"{type(e).__name__}: {e}"
                logger.exception("PowerPaint-V1 加载失败")
                return False

    def refine_crop(
        self,
        crop_lama: np.ndarray,
        cmask: np.ndarray,
        work_side: int = config.POWERPAINT_WORK_SIDE,
        steps: int = config.POWERPAINT_STEPS,
        strength: float = config.POWERPAINT_STRENGTH,
        guidance: float = config.POWERPAINT_GUIDANCE,
        seed: int = 42,
        prompt: str = "",
        shape_guided: bool = False,
    ) -> np.ndarray:
        """在单个裁剪区域执行 PowerPaint-V1 推理（支持去杂物 / P_obj 文本替换 / P_shape 贴形生成）。"""
        import torch

        if not self.ensure_model(allow_download=False):
            raise RuntimeError(self._load_error or "PowerPaint-V1 模型未就绪")

        ch, cw = crop_lama.shape[:2]
        scale = min(1.0, work_side / float(max(ch, cw)))
        nw = max(64, int(round(cw * scale / 8.0)) * 8)
        nh = max(64, int(round(ch * scale / 8.0)) * 8)

        img_pil = Image.fromarray(cv2.resize(crop_lama, (nw, nh), interpolation=cv2.INTER_AREA))
        m_small = cv2.resize(cmask, (nw, nh), interpolation=cv2.INTER_AREA)
        m_small = (m_small > 8).astype(np.uint8) * 255
        mask_pil = Image.fromarray(m_small)

        pos_prompt, neg_prompt = build_powerpaint_prompts(prompt, shape_guided=shape_guided)

        with self._lock:
            if self.device == "cuda":
                torch.cuda.empty_cache()
            gen = torch.Generator(device=self.device).manual_seed(int(seed))
            with torch.inference_mode():
                out_np = self._pipe(
                    prompt=pos_prompt,
                    negative_prompt=neg_prompt,
                    image=img_pil,
                    mask_image=mask_pil,
                    width=nw,
                    height=nh,
                    num_inference_steps=int(steps),
                    guidance_scale=float(guidance),
                    strength=float(strength),
                    generator=gen,
                    output_type="np",
                ).images[0]

        if not np.isfinite(out_np).all():
            logger.warning("PowerPaint 输出出现非有限值，自动回退底图")
            return crop_lama

        pred = np.clip(out_np * 255.0 + 0.5, 0, 255).astype(np.uint8)
        if (pred.shape[0], pred.shape[1]) != (ch, cw):
            pred = cv2.resize(pred, (cw, ch), interpolation=cv2.INTER_LANCZOS4)
        return pred
