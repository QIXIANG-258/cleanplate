"""Photoshop .8bf 滤镜桥接管理。

负责：
  1. 接收 CleanPlate.8bf 导出的原始 RGB 像素、可选 PS 选区 mask、可选文档 ICC 色彩配置；
  2. 非 sRGB 文档（如 Adobe RGB / Display P3）在推理前转到 sRGB，应用回 PS 时转回原 ICC，
     且在选区外严格回填原始文档像素，杜绝任何 ICC 往返 ±1 舍入漂移；
  3. 提交时同时写出修复后 RGB (`out_rgb.bin`) 与精确改动掩膜 (`changed_mask.bin`)，
     供 .8bf 在 16 位图层上选区外 100% 保留原始 16 位精度（0..32768）直通；
  4. 任务结束/取消时自动释放 PowerPaint 显存归还 Photoshop。
"""

from __future__ import annotations

import io
import json
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

import numpy as np
from loguru import logger
from PIL import Image, ImageCms

from .select import encode_mask_rgba
from .session import Session, SessionManager


def _icc_profile_name(icc_bytes: Optional[bytes]) -> str:
    if not icc_bytes:
        return "sRGB"
    try:
        prof = ImageCms.ImageCmsProfile(io.BytesIO(icc_bytes))
        desc = ImageCms.getProfileDescription(prof) or ImageCms.getProfileName(prof) or ""
        return desc.strip() or "ICC"
    except Exception:  # noqa: BLE001
        return "ICC"


def _is_srgb_name(name: str) -> bool:
    low = (name or "").lower()
    return ("srgb" in low) or ("iec61966-2.1" in low) or (low == "")


def _convert_icc_rgb(rgb: np.ndarray, src_icc: Optional[bytes], dst_icc: Optional[bytes]) -> np.ndarray:
    """在文档 ICC 与 sRGB 之间做高质量相对比色转换（带黑点补偿）。"""
    if not src_icc and not dst_icc:
        return rgb
    try:
        p_src = (
            ImageCms.ImageCmsProfile(io.BytesIO(src_icc))
            if src_icc
            else ImageCms.createProfile("sRGB")
        )
        p_dst = (
            ImageCms.ImageCmsProfile(io.BytesIO(dst_icc))
            if dst_icc
            else ImageCms.createProfile("sRGB")
        )
        flags = getattr(ImageCms, "FLAGS", None)
        bpc = getattr(flags, "BLACKPOINTCOMPENSATION", 0x2000) if flags else 0x2000
        intent = getattr(getattr(ImageCms, "Intent", None), "RELATIVE_COLORIMETRIC", 1)
        im = Image.fromarray(rgb, mode="RGB")
        out = ImageCms.profileToProfile(im, p_src, p_dst, renderingIntent=intent, flags=bpc)
        return np.ascontiguousarray(np.array(out, dtype=np.uint8))
    except Exception as e:  # noqa: BLE001
        logger.warning(f"ICC 色彩转换失败，改用原值直通：{e}")
        return rgb


@dataclass
class PsJob:
    job_id: str
    session_id: str
    width: int
    height: int
    depth: int
    doc_name: str
    out_rgb_path: Path
    changed_mask_path: Path
    orig_doc_rgb: np.ndarray             # 文档原生色彩空间的原始 uint8 RGB
    icc_bytes: Optional[bytes] = None
    icc_name: str = "sRGB"
    need_icc_convert: bool = False
    init_mask_rgba: Optional[bytes] = None
    new_layer_ready: bool = False
    output_mode: str = "new_layer"
    status: str = "editing"              # editing | applied | cancelled
    changed_pixels: int = 0
    created: float = field(default_factory=time.time)

    def meta(self, session: Optional[Session]) -> dict:
        return {
            "job_id": self.job_id,
            "session_id": self.session_id,
            "width": self.width,
            "height": self.height,
            "depth": self.depth,
            "doc_name": self.doc_name,
            "icc_name": self.icc_name,
            "has_init_mask": self.init_mask_rgba is not None,
            "new_layer_ready": self.new_layer_ready,
            "output_mode": self.output_mode,
            "status": self.status,
            "changed_pixels": self.changed_pixels,
            "session": session.state() if session else None,
        }


class PsJobManager:
    """管理来自 Photoshop .8bf 的交互任务（单机少量并发，按时间自动清理旧记录）。"""

    def __init__(self, sessions: SessionManager):
        self.sessions = sessions
        self._jobs: dict[str, PsJob] = {}
        self._lock = threading.RLock()

    def open_job(
        self,
        *,
        width: int,
        height: int,
        depth: int,
        rgb_path: Path,
        out_rgb_path: Path,
        changed_mask_path: Path,
        mask_path: Optional[Path] = None,
        icc_path: Optional[Path] = None,
        doc_name: str = "Photoshop 图层",
        job_id: Optional[str] = None,
        new_layer_ready: bool = False,
    ) -> tuple[PsJob, Session]:
        if width < 1 or height < 1 or width > 30000 or height > 30000:
            raise ValueError(f"非法图层尺寸：{width}×{height}")
        if depth not in (8, 16):
            raise ValueError(f"仅支持 8 位 / 16 位 RGB 图层（当前 {depth} 位）")
        if not rgb_path.is_file():
            raise FileNotFoundError(f"找不到输入像素文件：{rgb_path}")

        expected = width * height * 3
        raw = rgb_path.read_bytes()
        if len(raw) != expected:
            raise ValueError(f"RGB 像素大小不匹配：收到 {len(raw)} 字节，期望 {expected} 字节")
        orig_doc_rgb = np.frombuffer(raw, dtype=np.uint8).reshape((height, width, 3)).copy()

        icc_bytes: Optional[bytes] = None
        if icc_path and icc_path.is_file():
            b = icc_path.read_bytes()
            if len(b) >= 128:
                icc_bytes = b

        icc_name = _icc_profile_name(icc_bytes)
        need_icc = bool(icc_bytes) and not _is_srgb_name(icc_name)
        work_srgb = _convert_icc_rgb(orig_doc_rgb, icc_bytes, None) if need_icc else orig_doc_rgb

        init_mask_rgba: Optional[bytes] = None
        if mask_path and mask_path.is_file():
            mraw = mask_path.read_bytes()
            if len(mraw) == width * height:
                m = np.frombuffer(mraw, dtype=np.uint8).reshape((height, width))
                if int(m.max()) > 8:
                    init_mask_rgba = encode_mask_rgba(m)

        jid = (job_id or uuid.uuid4().hex[:12]).strip()
        ses = self.sessions.create_from_array(
            work_srgb,
            name=doc_name or "Photoshop 图层",
            info={"icc_profile": icc_bytes} if icc_bytes else {},
        )
        job = PsJob(
            job_id=jid,
            session_id=ses.id,
            width=width,
            height=height,
            depth=depth,
            doc_name=doc_name or "Photoshop 图层",
            out_rgb_path=out_rgb_path,
            changed_mask_path=changed_mask_path,
            orig_doc_rgb=orig_doc_rgb,
            icc_bytes=icc_bytes,
            icc_name=icc_name,
            need_icc_convert=need_icc,
            init_mask_rgba=init_mask_rgba,
            new_layer_ready=bool(new_layer_ready),
        )
        with self._lock:
            # 清理 2 小时以上未完成的遗留记录，防止长时间常驻内存泄漏
            now = time.time()
            stale = [k for k, v in self._jobs.items() if now - v.created > 7200]
            for k in stale:
                self._jobs.pop(k, None)
            self._jobs[jid] = job

        logger.info(
            f"PS 滤镜任务 {jid}：{width}×{height} {depth}-bit "
            f"ICC={icc_name}（转换={need_icc}）初始选区={init_mask_rgba is not None}"
        )
        return job, ses

    def get(self, job_id: str) -> Optional[PsJob]:
        with self._lock:
            return self._jobs.get(job_id)

    def commit(self, job_id: str, output_mode: str = "new_layer") -> PsJob:
        with self._lock:
            job = self._jobs.get(job_id)
        if job is None:
            raise KeyError(f"PS 任务不存在：{job_id}")
        ses = self.sessions.get(job.session_id)
        if ses is None:
            raise KeyError("对应的编辑会话已关闭")

        mode = output_mode if output_mode in ("new_layer", "current_layer") else "new_layer"

        # 精确计算变动掩膜：未变动像素严格保持 0，杜绝任何非选区像素漂移
        changed = np.any(ses.current != ses.original, axis=2)
        changed_px = int(np.count_nonzero(changed))

        if changed_px == 0:
            out_doc_rgb = job.orig_doc_rgb
        else:
            if job.need_icc_convert and job.icc_bytes:
                conv = _convert_icc_rgb(ses.current, None, job.icc_bytes)
                out_doc_rgb = job.orig_doc_rgb.copy()
                out_doc_rgb[changed] = conv[changed]
            else:
                out_doc_rgb = np.ascontiguousarray(ses.current, dtype=np.uint8)

        changed_u8 = (changed.astype(np.uint8) * 255)
        job.out_rgb_path.parent.mkdir(parents=True, exist_ok=True)
        job.out_rgb_path.write_bytes(np.ascontiguousarray(out_doc_rgb, dtype=np.uint8).tobytes())
        job.changed_mask_path.write_bytes(np.ascontiguousarray(changed_u8, dtype=np.uint8).tobytes())
        (job.out_rgb_path.parent / "commit_meta.json").write_text(
            json.dumps({"output_mode": mode, "changed_pixels": changed_px}, ensure_ascii=False),
            encoding="utf-8",
        )

        job.output_mode = mode
        job.changed_pixels = changed_px
        job.status = "applied"
        # 释放大图引用和会话磁盘缓存
        self.sessions.close(job.session_id)
        job.orig_doc_rgb = np.empty((0, 0, 3), dtype=np.uint8)
        job.init_mask_rgba = None
        logger.info(f"PS 滤镜任务 {job_id} 已应用回 Photoshop（mode={mode}，修改 {changed_px} px）")
        return job

    def cancel(self, job_id: str) -> Optional[PsJob]:
        with self._lock:
            job = self._jobs.get(job_id)
        if job is None:
            return None
        job.status = "cancelled"
        self.sessions.close(job.session_id)
        job.orig_doc_rgb = np.empty((0, 0, 3), dtype=np.uint8)
        job.init_mask_rgba = None
        logger.info(f"PS 滤镜任务 {job_id} 已取消")
        return job
