"""FastAPI 服务：静态页面 + 一组本地 API。

服务只监听 127.0.0.1，不对外开放。
"""

from __future__ import annotations

import os
import string
import traceback
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from loguru import logger

from . import __version__, config
from .engine import InpaintEngine
from .imaging import list_dir_entries, mask_from_alpha, prune_cache, render_scaled
from .ps_bridge import PsJobManager
from .sam2 import Sam2Engine
from .select import encode_mask_rgba, select_box, select_wand
from .session import SessionManager

app = FastAPI(title="CleanPlate", version=__version__, docs_url=None, redoc_url=None)

engine = InpaintEngine()
sam2 = Sam2Engine()
manager = SessionManager()
ps_jobs = PsJobManager(manager)

# 缩略图缓存别无限长，启动时清一下超出的部分
prune_cache(config.THUMB_DIR, config.THUMB_CACHE_MAX_FILES)


# ---------------------------------------------------------------- 异常兜底


@app.exception_handler(Exception)
async def _unhandled(request: Request, exc: Exception):  # noqa: ANN001
    logger.error(f"未处理异常 {request.url.path}: {exc}\n{traceback.format_exc()}")
    return JSONResponse(status_code=500, content={"ok": False, "error": f"{type(exc).__name__}: {exc}"})


# ---------------------------------------------------------------- 页面


@app.get("/")
def index():
    return FileResponse(config.WEB_DIR / "index.html")


@app.get("/favicon.ico")
def favicon():
    p = config.WEB_DIR / "favicon.svg"
    if p.exists():
        return FileResponse(p, media_type="image/svg+xml")
    return Response(status_code=204)


# 前端静态资源挂在 /static 下
app.mount("/static", StaticFiles(directory=str(config.WEB_DIR)), name="static")


# ---------------------------------------------------------------- 状态


@app.get("/api/status")
def api_status():
    st = engine.status()
    st.update({
        "ok": True,
        "version": __version__,
        "root": str(config.ROOT),
        "sam2": sam2.status(),
    })
    return st


@app.post("/api/model/download")
def api_model_download():
    """手动触发模型下载（首次启动会自动触发，这里给个重试入口）。"""
    engine.downloader.start_async()
    return {"ok": True, "state": engine.downloader.state()}


@app.post("/api/sam2/download")
def api_sam2_download():
    """按需后台下载并加载 SAM 2.1 Tiny（~156 MB，Apache-2.0）。"""
    if not sam2.supported:
        raise HTTPException(400, "当前 Python 环境未安装 transformers，无法启用 SAM 2.1")
    sam2.load_async(allow_download=True)
    return {"ok": True, "sam2": sam2.status()}


@app.post("/api/powerpaint/download")
def api_powerpaint_download():
    """按需后台下载 PowerPaint-V1 fp16（~2.1 GB，精修模式用）。"""
    if not engine.powerpaint.supported:
        raise HTTPException(400, "当前 Python 环境未安装 diffusers，无法启用精修模式")
    engine.powerpaint.download_async()
    return {"ok": True, "powerpaint": engine.powerpaint.status()}


# ---------------------------------------------------------------- 文件浏览


@app.get("/api/fs/roots")
def api_fs_roots():
    """列出可用盘符和常用目录，给前端做起点。"""
    home = Path.home()
    items = []
    for letter in string.ascii_uppercase:
        d = Path(f"{letter}:\\")
        if d.exists():
            items.append({"name": f"{letter}:", "path": str(d)})
    for name, p in (
        ("桌面", home / "Desktop"),
        ("图片", home / "Pictures"),
        ("下载", home / "Downloads"),
        ("主目录", home),
        ("项目根目录", config.ROOT),
    ):
        if p.exists():
            items.append({"name": name, "path": str(p)})
    return {"ok": True, "items": items}


@app.get("/api/fs/list")
def api_fs_list(path: str = Query(..., description="要列出的目录")):
    raw = (path or "").strip().strip('"').strip("'")
    if not raw:
        raise HTTPException(400, "请输入目录路径")
    # Windows 下单独输入 "D:" 会被 Path 解析成 D 盘当前工作目录，补成 "D:\"
    if len(raw) == 2 and raw[1] == ":" and raw[0].isalpha():
        raw = raw + "\\"
    p = Path(raw)
    focus_path = None
    if p.exists() and p.is_file():
        if p.suffix.lower() in config.IMAGE_EXTS:
            focus_path = str(p.resolve())
            p = p.parent
        else:
            raise HTTPException(400, f"不是目录或支持的图片文件：{raw}")
    if not p.exists() or not p.is_dir():
        raise HTTPException(404, f"目录不存在：{raw}")
    try:
        p_res = p.resolve()
        parent = str(p_res.parent) if p_res.parent != p_res else None
        dirs, images, truncated = list_dir_entries(p_res, limit=2000)
        return {
            "ok": True,
            "path": str(p_res),
            "parent": parent,
            "dirs": dirs,
            "images": images,
            "truncated": truncated,
            "focus_path": focus_path,
        }
    except PermissionError as e:
        raise HTTPException(403, f"没有权限读取该目录：{e}") from e
    except OSError as e:
        raise HTTPException(400, f"无法读取该目录：{e}") from e


def _checked_image(path: str) -> Path:
    p = Path(path)
    if not p.exists() or not p.is_file():
        raise HTTPException(404, f"文件不存在：{path}")
    if p.suffix.lower() not in config.IMAGE_EXTS:
        raise HTTPException(400, f"不是支持的图片：{p.suffix}")
    return p


@app.get("/api/fs/thumb")
def api_fs_thumb(path: str = Query(...), size: int = Query(240, ge=48, le=512)):
    """列表里的小缩略图。"""
    p = _checked_image(path)
    try:
        data = render_scaled(p, int(size), config.THUMB_DIR, quality=78)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(500, f"生成缩略图失败：{e}") from e
    return Response(content=data, media_type="image/jpeg",
                    headers={"Cache-Control": "public, max-age=86400"})


@app.get("/api/fs/preview")
def api_fs_preview(path: str = Query(...), max_side: int = Query(1800, ge=256, le=4096)):
    """选片用的大图预览。"""
    p = _checked_image(path)
    try:
        data = render_scaled(p, int(max_side), config.THUMB_DIR, quality=88)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(500, f"生成预览失败：{e}") from e
    return Response(content=data, media_type="image/jpeg",
                    headers={"Cache-Control": "public, max-age=86400"})


# ---------------------------------------------------------------- 会话


@app.post("/api/session/open")
def api_session_open(payload: dict):
    path = Path(str(payload.get("path", "")))
    if not path.exists() or not path.is_file():
        raise HTTPException(404, f"文件不存在：{path}")
    if path.suffix.lower() not in config.IMAGE_EXTS:
        raise HTTPException(400, f"不支持的图片格式：{path.suffix}")
    try:
        s = manager.create_from_file(path)
    except (OSError, ValueError) as e:
        raise HTTPException(400, f"无法读取图片：{e}") from e
    sam2.warm_image_async(s.current, _session_cache_key(s))
    return {"ok": True, "session": s.state()}


@app.post("/api/session/upload")
async def api_session_upload(file: UploadFile = File(...)):
    data = await file.read()
    if not data:
        raise HTTPException(400, "空文件")
    try:
        s = manager.create_from_bytes(data, file.filename or "untitled.png")
    except (OSError, ValueError) as e:
        raise HTTPException(400, f"无法读取图片：{e}") from e
    sam2.warm_image_async(s.current, _session_cache_key(s))
    return {"ok": True, "session": s.state()}


@app.get("/api/session/{sid}/image")
def api_session_image(sid: str):
    s = _need(sid)
    return Response(content=s.current_png(), media_type="image/png",
                    headers={"Cache-Control": "no-store"})


@app.get("/api/session/{sid}/original")
def api_session_original(sid: str):
    s = _need(sid)
    from .imaging import encode_png

    return Response(content=encode_png(s.original), media_type="image/png",
                    headers={"Cache-Control": "no-store"})


def _session_cache_key(s) -> tuple:
    step = s.steps[s.cursor]
    return (s.id, step.file.name, s.width, s.height)


@app.post("/api/session/{sid}/select/box")
def api_session_select_box(sid: str, payload: dict):
    """粗框收缩选区：SAM 2.1 就绪时优先语义分割（~20ms），否则无缝退回 MBD+Lab GrabCut。"""
    s = _need(sid)
    try:
        x0 = float(payload["x0"])
        y0 = float(payload["y0"])
        x1 = float(payload["x1"])
        y1 = float(payload["y1"])
    except (KeyError, TypeError, ValueError) as e:
        raise HTTPException(400, f"缺少或非法的矩形参数：{e}") from e

    use_sam = bool(payload.get("use_sam", True))
    out_hw = _parse_mask_hw(payload, s.height, s.width)
    alpha = None

    used = "grabcut"
    if use_sam and sam2.supported and (sam2.model_ready or sam2.model_downloaded):
        try:
            cand = sam2.predict_box(
                s.current, x0, y0, x1, y1,
                cache_key=_session_cache_key(s),
                out_hw=out_hw,
            )
            if cand.max() > 16:
                alpha = cand
                used = "sam2"
        except Exception as e:  # noqa: BLE001
            logger.warning(f"SAM 2.1 框选失败，自动回退 GrabCut：{e}")

    if alpha is None:
        alpha = select_box(s.current, x0, y0, x1, y1, out_hw=out_hw)
    logger.debug(
        f"select/box ({used}) rect=({x0:.0f},{y0:.0f},{x1:.0f},{y1:.0f}) "
        f"out={out_hw} nz={int((alpha > 8).sum())}"
    )
    return Response(
        content=encode_mask_rgba(alpha),
        media_type="image/png",
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/session/{sid}/select/points")
def api_session_select_points(sid: str, payload: dict):
    """AI 语义点选（SAM 2.1）：支持正点 (+1) / 负点 (0) 实时交互细化。"""
    s = _need(sid)
    raw_pts = payload.get("points")
    raw_lbls = payload.get("labels")
    if not isinstance(raw_pts, list) or not isinstance(raw_lbls, list) or not raw_pts:
        raise HTTPException(400, "缺少点选坐标 points / labels")
    if len(raw_pts) != len(raw_lbls):
        raise HTTPException(400, "points 与 labels 长度不一致")
    try:
        pts = [(float(p[0]), float(p[1])) for p in raw_pts]
        lbls = [1 if int(v) > 0 else 0 for v in raw_lbls]
    except (IndexError, TypeError, ValueError) as e:
        raise HTTPException(400, f"非法的点选坐标：{e}") from e

    if not sam2.supported:
        raise HTTPException(503, "当前环境未安装 transformers，AI 点选不可用")
    if not sam2.model_ready and not sam2.model_downloaded:
        raise HTTPException(503, "SAM 2.1 语义选区模型（~156 MB）尚未下载，请在设置中点击下载")

    out_hw = _parse_mask_hw(payload, s.height, s.width)
    try:
        alpha = sam2.predict_points(
            s.current, pts, lbls,
            cache_key=_session_cache_key(s),
            out_hw=out_hw,
        )
    except Exception as e:  # noqa: BLE001
        logger.exception("SAM 2.1 点选推理失败")
        raise HTTPException(500, f"AI 点选失败：{type(e).__name__}: {e}") from e

    return Response(
        content=encode_mask_rgba(alpha),
        media_type="image/png",
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/session/{sid}/select/wand")
def api_session_select_wand(sid: str, payload: dict):
    """魔棒选区：CIE Lab 感知色差 ΔE 连通域。"""
    s = _need(sid)
    try:
        x = float(payload["x"])
        y = float(payload["y"])
        tol = float(payload.get("tolerance", 28.0))
    except (KeyError, TypeError, ValueError) as e:
        raise HTTPException(400, f"缺少或非法的魔棒参数：{e}") from e

    tol = min(200.0, max(1.0, tol))
    out_hw = _parse_mask_hw(payload, s.height, s.width)
    alpha = select_wand(s.current, x, y, tolerance=tol, out_hw=out_hw)
    return Response(
        content=encode_mask_rgba(alpha),
        media_type="image/png",
        headers={"Cache-Control": "no-store"},
    )


def _parse_mask_hw(payload: dict, default_h: int, default_w: int) -> tuple[int, int]:
    mw = payload.get("mask_w")
    mh = payload.get("mask_h")
    if mw is not None and mh is not None:
        try:
            w = max(1, min(4096, int(mw)))
            h = max(1, min(4096, int(mh)))
            return (h, w)
        except (TypeError, ValueError):
            pass
    return (default_h, default_w)


@app.post("/api/session/{sid}/inpaint")
async def api_session_inpaint(
    sid: str,
    mask: UploadFile = File(...),
    expand: int = Form(config.DEFAULT_EXPAND),
    max_side: Optional[int] = Form(None),
    feather: float = Form(1.6),
    method: str = Form("lama"),
    tile: bool = Form(True),
    grain: float = Form(config.DEFAULT_GRAIN),
    prompt: str = Form(""),
    shape_guided: bool = Form(False),
    seed: Optional[int] = Form(None),
    num_variants: int = Form(1),
):
    s = _need(sid)
    mask_bytes = await mask.read()
    if not mask_bytes:
        raise HTTPException(400, "没有收到 mask")
    if method not in ("lama", "powerpaint", "powerpaint_pure", "cv2"):
        raise HTTPException(
            400, f"不支持的修复方式：{method}（lama / powerpaint / powerpaint_pure / cv2）"
        )

    try:
        alpha = mask_from_alpha(mask_bytes, (s.height, s.width))
    except (OSError, ValueError) as e:
        raise HTTPException(400, f"mask 解析失败：{e}") from e

    expand_v = min(config.EXPAND_MAX, max(0, int(expand)))
    feather_v = min(config.FEATHER_MAX, max(0.0, float(feather)))
    grain_v = min(config.GRAIN_MAX, max(0.0, float(grain)))
    max_side_v = None
    if max_side:
        max_side_v = min(config.MAX_SIDE_MAX, max(config.MAX_SIDE_MIN, int(max_side)))

    clean_prompt = " ".join(str(prompt or "").strip().split())[:240]
    n_var = 3 if int(num_variants) >= 2 else 1
    seed_v = int(seed) if seed is not None else 42

    if n_var > 1:
        try:
            items, elapsed = engine.inpaint_variants(
                s.current,
                alpha,
                expand=expand_v,
                max_side=max_side_v,
                feather=feather_v,
                method="powerpaint" if method == "cv2" else method,
                tile=tile,
                grain=grain_v,
                prompt=clean_prompt,
                shape_guided=bool(shape_guided),
                base_seed=seed_v,
                count=n_var,
            )
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        except Exception as e:  # noqa: BLE001
            logger.exception("多方案推理失败")
            raise HTTPException(500, f"多方案推理失败：{type(e).__name__}: {e}") from e

        cand = s.set_candidates(items)
        bid = cand["batch_id"]
        for v in cand["variants"]:
            idx = v["index"]
            v["url"] = f"/api/session/{sid}/candidate/{bid}/{idx}"
            v["thumb_url"] = f"/api/session/{sid}/candidate/{bid}/{idx}?max_side=360"
        return {
            "ok": True,
            "mode": "candidates",
            "batch_id": bid,
            "elapsed": round(elapsed, 2),
            "variants": cand["variants"],
            "session": s.state(),
        }

    try:
        result, elapsed = engine.inpaint(
            s.current, alpha, expand=expand_v,
            max_side=max_side_v, feather=feather_v, method=method, tile=tile,
            grain=grain_v, prompt=clean_prompt, shape_guided=bool(shape_guided),
            seed=seed_v,
        )
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    except Exception as e:  # noqa: BLE001
        logger.exception("推理失败")
        raise HTTPException(500, f"推理失败：{type(e).__name__}: {e}") from e

    step_label = f"文本修改：{clean_prompt[:14]}" if clean_prompt else "去杂物"
    step = s.push(result, label=step_label, elapsed=elapsed)
    sam2.warm_image_async(s.current, _session_cache_key(s))
    return {"ok": True, "mode": "single", "elapsed": round(elapsed, 2), "step": step.index, "session": s.state()}


@app.get("/api/session/{sid}/candidate/{batch_id}/{index}")
def api_session_candidate_image(
    sid: str,
    batch_id: str,
    index: int,
    max_side: Optional[int] = Query(None, ge=64, le=4096),
):
    s = _need(sid)
    fpath = s.get_candidate_file(batch_id, index)
    if fpath is None:
        raise HTTPException(404, "候选方案不存在或已清理")
    if max_side:
        data = render_scaled(fpath, max_side=max_side, cache_dir=s.dir / "_cand_thumbs")
        return Response(content=data, media_type="image/jpeg", headers={"Cache-Control": "no-store"})
    return FileResponse(fpath, media_type="image/png", headers={"Cache-Control": "no-store"})


@app.post("/api/session/{sid}/candidate/{batch_id}/commit")
def api_session_candidate_commit(sid: str, batch_id: str, payload: dict):
    s = _need(sid)
    try:
        index = int(payload["index"])
        step = s.commit_candidate(batch_id, index)
    except (KeyError, TypeError, ValueError) as e:
        raise HTTPException(400, str(e)) from e
    sam2.warm_image_async(s.current, _session_cache_key(s))
    return {"ok": True, "step": step.index, "session": s.state()}


@app.post("/api/session/{sid}/candidate/{batch_id}/discard")
def api_session_candidate_discard(sid: str, batch_id: str):
    s = _need(sid)
    if s.cand_batch_id == batch_id:
        s.discard_candidates()
    return {"ok": True, "session": s.state()}


@app.post("/api/session/{sid}/undo")
def api_session_undo(sid: str):
    s = _need(sid)
    return {"ok": s.undo(), "session": s.state()}


@app.post("/api/session/{sid}/redo")
def api_session_redo(sid: str):
    s = _need(sid)
    return {"ok": s.redo(), "session": s.state()}


@app.post("/api/session/{sid}/reset")
def api_session_reset(sid: str):
    s = _need(sid)
    s.reset()
    return {"ok": True, "session": s.state()}


@app.post("/api/session/{sid}/save")
def api_session_save(sid: str, payload: dict | None = None):
    s = _need(sid)
    payload = payload or {}
    target = payload.get("target", "output")
    fmt = payload.get("format", config.DEFAULT_SAVE_FORMAT)
    try:
        dest = s.save(target=target, fmt=fmt)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    except Exception as e:  # noqa: BLE001
        raise HTTPException(500, f"保存失败：{e}") from e
    return {"ok": True, "path": str(dest), "name": dest.name}


@app.post("/api/session/{sid}/close")
def api_session_close(sid: str):
    manager.close(sid)
    return {"ok": True}


# ---------------------------------------------------------------- Photoshop .8bf 桥接


@app.post("/api/ps/open")
def api_ps_open(payload: dict):
    """由 CleanPlate.8bf 调用：载入当前 PS 图层（及可选 PS 选区 / ICC 配置）。"""
    try:
        width = int(payload["width"])
        height = int(payload["height"])
        depth = int(payload.get("depth", 8))
        rgb_path = Path(str(payload["rgb_path"]))
        out_rgb_path = Path(str(payload["out_rgb_path"]))
        changed_mask_path = Path(str(payload["changed_mask_path"]))
    except (KeyError, TypeError, ValueError) as e:
        raise HTTPException(400, f"缺少或非法的 PS 图层参数：{e}") from e

    mask_raw = str(payload.get("mask_path") or "").strip()
    icc_raw = str(payload.get("icc_path") or "").strip()
    doc_name = str(payload.get("doc_name") or "Photoshop 图层").strip()
    job_id = str(payload.get("job_id") or "").strip() or None
    new_layer_ready = bool(payload.get("new_layer_ready", False))

    try:
        job, ses = ps_jobs.open_job(
            width=width,
            height=height,
            depth=depth,
            rgb_path=rgb_path,
            out_rgb_path=out_rgb_path,
            changed_mask_path=changed_mask_path,
            mask_path=Path(mask_raw) if mask_raw else None,
            icc_path=Path(icc_raw) if icc_raw else None,
            doc_name=doc_name,
            job_id=job_id,
            new_layer_ready=new_layer_ready,
        )
    except (FileNotFoundError, ValueError) as e:
        raise HTTPException(400, str(e)) from e
    except Exception as e:  # noqa: BLE001
        logger.exception("载入 PS 图层失败")
        raise HTTPException(500, f"载入 PS 图层失败：{type(e).__name__}: {e}") from e

    sam2.warm_image_async(ses.current, _session_cache_key(ses))
    return {
        "ok": True,
        "job_id": job.job_id,
        "session_id": ses.id,
        "has_init_mask": job.init_mask_rgba is not None,
        "new_layer_ready": job.new_layer_ready,
        "icc_name": job.icc_name,
        "ui_url": f"http://{config.HOST}:{config.PORT}/?ps_job={job.job_id}",
    }


@app.get("/api/ps/{job_id}")
def api_ps_get(job_id: str):
    job = ps_jobs.get(job_id)
    if job is None:
        raise HTTPException(404, "PS 滤镜任务不存在或已过期")
    ses = manager.get(job.session_id)
    return {"ok": True, **job.meta(ses)}


@app.get("/api/ps/{job_id}/init-mask")
def api_ps_init_mask(job_id: str):
    job = ps_jobs.get(job_id)
    if job is None or not job.init_mask_rgba:
        raise HTTPException(404, "没有初始 PS 选区")
    return Response(
        content=job.init_mask_rgba,
        media_type="image/png",
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/ps/{job_id}/commit")
def api_ps_commit(job_id: str, payload: dict | None = None):
    output_mode = str((payload or {}).get("output_mode") or "new_layer").strip()
    try:
        job = ps_jobs.commit(job_id, output_mode=output_mode)
    except KeyError as e:
        raise HTTPException(404, str(e)) from e
    except Exception as e:  # noqa: BLE001
        logger.exception("提交 PS 滤镜结果失败")
        raise HTTPException(500, f"提交失败：{type(e).__name__}: {e}") from e

    # 应用回 PS 后主动归还 PowerPaint 显存给 Photoshop（LaMa + SAM 2.1 常驻保持秒开）
    freed = engine.powerpaint.unload()
    return {
        "ok": True,
        "status": job.status,
        "output_mode": job.output_mode,
        "changed_pixels": job.changed_pixels,
        "vram_released": freed,
    }


@app.post("/api/ps/{job_id}/cancel")
def api_ps_cancel(job_id: str):
    ps_jobs.cancel(job_id)
    freed = engine.powerpaint.unload()
    return {"ok": True, "status": "cancelled", "vram_released": freed}


@app.get("/api/ps/{job_id}/status")
def api_ps_status(job_id: str):
    job = ps_jobs.get(job_id)
    if job is None:
        raise HTTPException(404, "PS 滤镜任务不存在")
    return {"ok": True, "status": job.status, "changed_pixels": job.changed_pixels}


@app.post("/api/vram/release")
def api_vram_release():
    """手动卸载高显存扩散模型并清理 CUDA 缓存。"""
    freed = engine.powerpaint.unload()
    return {"ok": True, "powerpaint_unloaded": freed}


# ---------------------------------------------------------------- 工具


def _need(sid: str):
    s = manager.get(sid)
    if s is None:
        raise HTTPException(404, "会话不存在或已过期，请重新打开图片")
    return s


def open_in_explorer(path: str) -> None:
    """在资源管理器里定位到某个文件（给「打开所在目录」按钮用）。"""
    p = Path(path)
    if not p.exists():
        return
    if os.name == "nt":
        os.startfile(p.parent)  # noqa: S606
