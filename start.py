#!/usr/bin/env python
"""CleanPlate 统一入口。

用法（在项目根目录下执行）::

    python start.py                    # 启动 Web 界面（默认，VSCode 里按 F5 就是这条）
    python start.py serve --open       # 启动并自动打开浏览器
    python start.py download           # 只下载模型
    python start.py info               # 查看设备与模型状态
    python start.py batch -i 图片目录 -m mask.png -o 输出目录

"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

# 让 `python start.py` 在任意工作目录下都能 import 到 app 包
sys.path.insert(0, str(Path(__file__).resolve().parent))

from loguru import logger  # noqa: E402

from app import __app_name__, __version__, config  # noqa: E402


def _ensure_std_streams() -> None:
    """当由无控制台宿主（如 Photoshop .8bf 的 CREATE_NO_WINDOW）拉起时，
    确保 sys.stdout / sys.stderr 不为 None，避免 uvicorn / print 崩掉。"""
    import os

    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w", encoding="utf-8")


def _setup_logging(level: str = "INFO") -> None:
    _ensure_std_streams()
    logger.remove()

    # 仅在确实连着可读写的控制台/文件流时挂 stderr sink；否则只写 iopaint.log
    stream = sys.stderr or sys.stdout
    if stream is not None:
        try:
            logger.add(
                stream,
                level=level,
                format="<green>{time:HH:mm:ss}</green> | <level>{level: <7}</level> | <level>{message}</level>",
                colorize=bool(getattr(stream, "isatty", lambda: False)()),
            )
        except Exception:  # noqa: BLE001
            pass

    log_file = config.ROOT / "iopaint.log"
    logger.add(log_file, level="DEBUG", rotation="5 MB", retention=3, encoding="utf-8")


# ---------------------------------------------------------------- 子命令


def _register_install_dir() -> None:
    """在 HKCU 写入项目路径，便于 CleanPlate.8bf 插件自动定位并静默拉起服务。"""
    if sys.platform != "win32":
        return
    try:
        import winreg

        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, r"Software\CleanPlate") as k:
            winreg.SetValueEx(k, "InstallDir", 0, winreg.REG_SZ, str(config.ROOT))
    except Exception:  # noqa: BLE001
        pass


def cmd_serve(args: argparse.Namespace) -> int:
    import uvicorn

    from app.engine import gpu_info
    # 注意：必须复用 server 模块里那一个 engine 实例去预热。
    # 之前这里另外 new 了一个 InpaintEngine，预热的是个没人用的对象，
    # 真正响应请求的 engine 还是冷的 —— 等于白预热一遍（还多占一份显存）。
    from app.server import app as fastapi_app, engine, sam2

    _register_install_dir()

    gpu = gpu_info()
    logger.info(f"{__app_name__} v{__version__}")
    if gpu["available"]:
        logger.info(f"设备：{gpu['name']}（显存 {gpu['vram_mb']} MB）  torch {gpu['torch']}+cu{gpu['cuda']}")
    else:
        logger.info(f"设备：CPU（未检测到可用 CUDA）  torch {gpu['torch']}")

    # 后台预热：LaMa 没下载会自动下载；SAM 2.1 仅在本地已下载时顺带预热（仅 ~60 MB 显存）
    engine.load_async()
    sam2.load_async(allow_download=False)

    url = f"http://{config.HOST}:{config.PORT}"
    logger.info(f"界面地址：{url}")

    if args.open:
        import threading
        import webbrowser

        threading.Timer(1.5, lambda: webbrowser.open(url)).start()

    uvicorn.run(
        fastapi_app,
        host=config.HOST,
        port=config.PORT,
        log_level="warning",
        log_config=None,
        access_log=False,
    )
    return 0


def cmd_download(args: argparse.Namespace) -> int:
    from app.engine import InpaintEngine

    eng = InpaintEngine(device=args.device or "auto")
    if args.force and eng.model_path.exists():
        eng.model_path.unlink()
        logger.info("已删除旧的模型文件")
    ok = eng.ensure_model(blocking=True)
    if ok:
        logger.info(f"模型就绪：{eng.model_path}")
        return 0
    logger.error(eng.status().get("error") or "下载失败")
    return 1


def cmd_info(args: argparse.Namespace) -> int:
    from app.engine import InpaintEngine
    from app.sam2 import Sam2Engine

    eng = InpaintEngine(device=args.device or "auto")
    sam = Sam2Engine(device=args.device or "auto")
    st = eng.status()
    st_sam = sam.status()
    st_pp = st["powerpaint"]
    print(f"{__app_name__} v{__version__}")
    print(f"项目目录   : {config.ROOT}")
    print(f"Python     : {sys.version.split()[0]}")
    print(f"推理设备   : {st['device']}")
    try:
        import torch

        print(f"PyTorch    : {torch.__version__}（CUDA {torch.version.cuda}）")
        print(f"CUDA 可用  : {torch.cuda.is_available()}")
    except ImportError:
        print("PyTorch    : 未安装")
    g = st["gpu"]
    if g["available"]:
        print(f"显卡       : {g['name']}（{g['vram_mb']} MB）")
    print(f"LaMa 权重  : {st['model_path']}（已下载: {st['model_downloaded']}）")
    print(f"SAM 2.1    : 支持={st_sam['supported']}，已下载={st_sam['downloaded']}（{sam.model_dir}）")
    print(f"PowerPaint : 支持={st_pp['supported']}，已下载={st_pp['downloaded']}（{eng.powerpaint.model_dir}）")
    print(f"默认长边   : {st['max_side']}")
    return 0


def cmd_batch(args: argparse.Namespace) -> int:
    """对一个文件夹里的所有图片套用同一张 mask，批量去杂物。"""
    import cv2
    import numpy as np

    from app.engine import InpaintEngine
    from app.imaging import load_image, mask_from_alpha, save_image

    src = Path(args.image)
    if not src.is_dir():
        logger.error(f"图片目录不存在：{src}")
        return 1

    files = sorted(
        p for p in src.iterdir() if p.is_file() and p.suffix.lower() in config.IMAGE_EXTS
    )
    if not files:
        logger.error(f"目录里没有图片：{src}")
        return 1

    mask_path = Path(args.mask)
    out_dir = Path(args.output) if args.output else config.OUTPUT_DIR
    out_dir.mkdir(parents=True, exist_ok=True)

    eng = InpaintEngine(max_side=args.max_side, device=args.device)
    if args.method in ("lama", "powerpaint") and not eng.ensure_model(blocking=True):
        logger.error("LaMa 模型未就绪，批量处理中止")
        return 1
    if args.method in ("powerpaint", "powerpaint_pure") and not eng.powerpaint.ensure_model(allow_download=True):
        logger.error("PowerPaint 模型未就绪，批量处理中止")
        return 1

    logger.info(f"待处理 {len(files)} 张 -> {out_dir}")
    ok_count, fail = 0, 0

    for i, f in enumerate(files, 1):
        try:
            img, alpha, info, _ = load_image(f)
            h, w = img.shape[:2]

            # mask 可以是一张图（对所有图片生效），也可以是一个目录（按文件名一一对应）
            if mask_path.is_dir():
                # 只认 PNG：JPEG 没有 alpha 通道，当 mask 用会被 mask_from_alpha 拒绝
                cand = [mask_path / f"{f.stem}{e}" for e in (".png", ".PNG")]
                cand = [c for c in cand if c.exists()]
                if not cand:
                    logger.warning(f"[{i}/{len(files)}] 跳过 {f.name}：找不到同名 mask")
                    fail += 1
                    continue
                m_alpha = mask_from_alpha(cand[0].read_bytes(), (h, w))
            else:
                m_alpha = mask_from_alpha(mask_path.read_bytes(), (h, w))

            result, elapsed = eng.inpaint(
                img, m_alpha, expand=args.expand, max_side=args.max_side, method=args.method
            )
            dest = out_dir / f"{f.stem}_inpaint.{args.format}"
            n = 1
            while dest.exists():
                dest = out_dir / f"{f.stem}_inpaint_{n}.{args.format}"
                n += 1
            save_image(result, dest, fmt=args.format, info=info, original_alpha=alpha)
            logger.info(f"[{i}/{len(files)}] {f.name} -> {dest.name}  ({elapsed:.2f}s)")
            ok_count += 1
        except Exception as e:  # noqa: BLE001
            logger.exception(f"[{i}/{len(files)}] {f.name} 处理失败：{e}")
            fail += 1

    logger.info(f"批量完成：成功 {ok_count}，失败 {fail}，输出目录 {out_dir}")
    return 0 if fail == 0 else 2


# ---------------------------------------------------------------- 参数


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="start.py",
        description=f"{__app_name__} —— 本地 AI 去杂物工具",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    p.add_argument("--version", action="version", version=f"{__app_name__} v{__version__}")
    p.add_argument("--log-level", default="INFO", help="日志级别，默认 INFO")

    sub = p.add_subparsers(dest="command")

    ps = sub.add_parser("serve", help="启动 Web 界面（默认）")
    ps.add_argument("--open", action="store_true", help="启动后自动打开浏览器")
    ps.set_defaults(func=cmd_serve)

    pd = sub.add_parser("download", help="下载 LaMa 模型")
    pd.add_argument("--force", action="store_true", help="删除已有模型重新下载")
    pd.add_argument("--device", default=None, help="cuda / cpu / auto")
    pd.set_defaults(func=cmd_download)

    pi = sub.add_parser("info", help="查看设备与模型状态")
    pi.add_argument("--device", default=None)
    pi.set_defaults(func=cmd_info)

    pb = sub.add_parser("batch", help="批量处理整个文件夹")
    pb.add_argument("-i", "--image", required=True, help="输入图片目录")
    pb.add_argument("-m", "--mask", required=True, help="mask 图片，或按文件名对应的 mask 目录")
    pb.add_argument("-o", "--output", default=None, help="输出目录，默认 output/")
    pb.add_argument("--expand", type=int, default=config.DEFAULT_EXPAND, help="mask 膨胀像素")
    pb.add_argument("--max-side", type=int, default=config.MAX_SIDE, help="送模型的长边上限")
    pb.add_argument(
        "--method",
        default="lama",
        choices=["lama", "powerpaint", "powerpaint_pure", "cv2"],
        help="推理方式：lama / powerpaint / powerpaint_pure / cv2",
    )
    pb.add_argument("--format", default="png", choices=["png", "jpg"], help="输出格式")
    pb.add_argument("--device", default=None)
    pb.set_defaults(func=cmd_batch)

    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if not getattr(args, "command", None):
        args = parser.parse_args(["serve", *(argv or [])])
    _setup_logging(args.log_level)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
