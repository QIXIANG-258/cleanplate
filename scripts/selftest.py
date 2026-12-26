#!/usr/bin/env python
"""自检脚本：不依赖 LaMa 模型，验证整条链路的逻辑是否正确。

跑法::

    .venv\\Scripts\\python.exe scripts\\selftest.py

覆盖：
  1. mask 的 alpha 通道解析与缩放
  2. 选区外像素必须 bit 级不变（这是「不损伤照片」的底线）
  3. 会话的 push / undo / redo / reset / save 流程
  4. 保存时绝不覆盖已有文件
"""

from __future__ import annotations

import hashlib
import io
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import cv2  # noqa: E402
import numpy as np  # noqa: E402
from PIL import Image  # noqa: E402

from app import config  # noqa: E402
from app.engine import InpaintEngine  # noqa: E402
from app.imaging import load_image, mask_from_alpha, save_image  # noqa: E402
from app.session import SessionManager  # noqa: E402

PASS, FAIL = "[PASS]", "[FAIL]"
fails = 0


def check(name: str, cond: bool, extra: str = "") -> None:
    global fails
    if cond:
        print(f"  {PASS} {name}")
    else:
        fails += 1
        print(f"  {FAIL} {name}  {extra}")


# ---------------------------------------------------------------- 造测试数据


def make_photo(w: int = 900, h: int = 620) -> np.ndarray:
    """造一张有纹理的假照片：渐变 + 噪点 + 一个显眼的『杂物』方块。"""
    yy, xx = np.mgrid[0:h, 0:w]
    base = np.zeros((h, w, 3), np.float32)
    base[:, :, 0] = 60 + 120 * (xx / w)
    base[:, :, 1] = 70 + 90 * (yy / h)
    base[:, :, 2] = 110 + 60 * ((xx + yy) / (w + h))
    rng = np.random.default_rng(2026)
    base += rng.normal(0, 7, base.shape)

    # 一个高亮方块当作要去掉的杂物
    base[240:330, 520:640] = [245, 240, 40]
    return np.clip(base, 0, 255).astype(np.uint8)


def make_mask_rgba(w: int, h: int, rect: tuple[int, int, int, int], scale: float = 0.5) -> bytes:
    """模拟前端导出的 mask：透明底 + 半透明琥珀色笔画，用 alpha 表达选区。"""
    mw, mh = max(1, int(w * scale)), max(1, int(h * scale))
    canvas = np.zeros((mh, mw, 4), np.uint8)
    x0, y0, x1, y1 = [int(v * scale) for v in rect]
    canvas[y0:y1, x0:x1] = [32, 176, 255, 158]     # BGRA 琥珀
    buf = io.BytesIO()
    Image.fromarray(canvas, "RGBA").save(buf, "PNG")
    return buf.getvalue()


# ---------------------------------------------------------------- 用例


def main() -> int:
    print("\n=== CleanPlate 自检 ===\n")

    img = make_photo()
    h, w = img.shape[:2]
    rect = (520, 240, 640, 330)          # 杂物方块的位置

    # ---- 1. mask 解析
    print("[1] mask 解析")
    mask_bytes = make_mask_rgba(w, h, rect)
    alpha = mask_from_alpha(mask_bytes, (h, w))
    check("解析出的 mask 尺寸与图片一致", alpha.shape[:2] == (h, w),
          f"得到 {alpha.shape[:2]}，期望 {(h, w)}")
    check("mask 是 uint8 单通道", alpha.dtype == np.uint8)
    check("选区内有值", alpha.max() > 100, f"max={alpha.max()}")
    # 四个角应该完全没被涂到
    corner_max = max(alpha[0, 0], alpha[0, -1], alpha[-1, 0], alpha[-1, -1])
    check("四角未选中", corner_max == 0, f"corner={corner_max}")

    # 没有 alpha 的 mask 必须直接拒绝：否则「白=255」会把整张照片判成选区，
    # 静默重绘全图，红线当场破掉。
    plain = io.BytesIO()
    Image.fromarray(np.full((h // 2, w // 2, 3), 255, np.uint8), "RGB").save(plain, "PNG")
    try:
        mask_from_alpha(plain.getvalue(), (h, w))
        check("无 alpha 的 mask 被拒绝", False, "没有抛异常")
    except ValueError:
        check("无 alpha 的 mask 被拒绝", True)

    # ---- 2. 用 OpenCV 快速模式跑一次修复（不需要模型）
    print("\n[2] 修复与合成（OpenCV 模式，不需要模型）")
    eng = InpaintEngine(device="cpu")
    out, elapsed = eng.inpaint(img, alpha, expand=4, method="cv2")
    check("输出尺寸与输入一致", out.shape == img.shape, f"{out.shape} vs {img.shape}")
    check("输出为 uint8 RGB", out.dtype == np.uint8)
    check("确实产生了变化", not np.array_equal(out, img))
    check("耗时有返回", elapsed > 0, f"elapsed={elapsed:.3f}")

    # 选区外必须一模一样。
    # 注意：边缘有 1~2px 的羽化过渡带，属于刻意的抗接缝处理，
    # 所以要排除「离选区 5px 以内」的像素再比对。
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))
    near = cv2.dilate((alpha > 8).astype(np.uint8) * 255, k, iterations=1) > 0
    far = ~near
    identical = np.array_equal(out[far], img[far])
    check("远离选区的像素 bit 级不变", identical)
    if not identical:
        diff = np.abs(out.astype(int) - img.astype(int))[far]
        print(f"      选区外最大差异 {diff.max()}，平均 {diff.mean():.3f}")

    # 用户实际涂过的区域，必须被完整替换掉（不留残影）
    inside = alpha > 100
    check("选区内确实有像素被覆盖", inside.sum() > 1000, f"{inside.sum()} px")
    changed = np.abs(out.astype(int) - img.astype(int))[inside].mean()
    check("选区内被修复", changed > 5, f"平均改动 {changed:.1f}")

    # ---- 2b. 颗粒再注入
    print("\n[2b] 颗粒再注入")
    from app.grain import _local_sigma, estimate_grain, inject_grain

    est = estimate_grain(img, alpha, ring=12)
    check("能从选区周围估出颗粒强度", est["value"] > 0,
          f"value={est['value']:.5f} n={est['n']}")

    # 强度 0 == 完全不动。必须是「逐像素相同」，不是「差不多」。
    g_off = inject_grain(img, out, alpha, strength=0.0)
    check("strength=0 时输出逐像素不变", np.array_equal(g_off, out))

    # 开颗粒之后，选区外仍然 bit 级不变 —— 这是不可退让的底线。
    g_on = inject_grain(img, out, alpha, strength=1.0)
    check("开启颗粒后选区外仍 bit 级不变", np.array_equal(g_on[far], img[far]),
          "颗粒漏到选区外了")

    # 选区内的高频能量要被抬起来，这才说明「糊感」真的被补偿了。
    inside_b = alpha > 100
    sig_before = float(np.median(_local_sigma(cv2.cvtColor(out, cv2.COLOR_RGB2GRAY))[inside_b]))
    sig_after = float(np.median(_local_sigma(cv2.cvtColor(g_on, cv2.COLOR_RGB2GRAY))[inside_b]))
    check("选区内高频能量被抬升", sig_after > sig_before * 1.05,
          f"{sig_before:.5f} -> {sig_after:.5f}")

    # 强度越大，颗粒越强（单调性）。滑块才有意义。
    g_hi = inject_grain(img, out, alpha, strength=2.0)
    sig_hi = float(np.median(_local_sigma(cv2.cvtColor(g_hi, cv2.COLOR_RGB2GRAY))[inside_b]))
    check("强度与颗粒量单调递增", sig_hi > sig_after,
          f"0.0={sig_before:.5f} 1.0={sig_after:.5f} 2.0={sig_hi:.5f}")

    # 整条 inpaint 链路走通（cv2 模式 + 颗粒）
    out_g, _ = eng.inpaint(img, alpha, expand=4, method="cv2", grain=1.0)
    check("inpaint(grain=1.0) 全链路可用", out_g.shape == img.shape and not np.array_equal(out_g, out))
    check("全链路下选区外仍 bit 级不变", np.array_equal(out_g[far], img[far]))

    # ---- 2c. 严格向内羽化、接缝色差扩散与 5-smooth FFT 对齐
    print("\n[2c] 向内羽化 / 接缝色差对齐 / FFT 对齐")
    from app.imaging import next_fft_smooth

    k4 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
    exact_mask = cv2.dilate((alpha > 8).astype(np.uint8) * 255, k4, iterations=1)
    # 哪怕只离膨胀后 mask 1px 外也必须 bit 级不变（比旧版 GaussianBlur 更严）
    check("向内羽化紧贴 mask 外 1px 也 bit 级不变",
          np.array_equal(out[exact_mask == 0], img[exact_mask == 0]))

    # 模拟模型整体偏暗 -14 RGB，验证 _match_seam_color 能抹平边界跳变
    shifted = np.clip(img.astype(np.int16) - 14, 0, 255).astype(np.uint8)
    matched = InpaintEngine._match_seam_color(img, shifted, exact_mask)
    inner_ring = (exact_mask > 0) & (cv2.erode(exact_mask, np.ones((5, 5), np.uint8)) == 0)
    err_before = float(np.abs(shifted[inner_ring].astype(float) - img[inner_ring].astype(float)).mean())
    err_after = float(np.abs(matched[inner_ring].astype(float) - img[inner_ring].astype(float)).mean())
    check("接缝色差扩散显著降低边界跳变", err_after < 2.0 and err_after < err_before * 0.2,
          f"{err_before:.2f} -> {err_after:.2f}")

    s1032, s660 = next_fft_smooth(1032, 8), next_fft_smooth(660, 8)
    def _is_5smooth(n: int) -> bool:
        q = n // 8
        for p in (2, 3, 5):
            while q % p == 0:
                q //= p
        return n % 8 == 0 and q == 1
    check("5-smooth FFT 补边尺寸合法", s1032 >= 1032 and s660 >= 660 and _is_5smooth(s1032) and _is_5smooth(s660),
          f"1032->{s1032}, 660->{s660}")

    # 相邻块合并、相距较远的左右两块保持分离（防止强行合整图掉分辨率）
    merged_near = InpaintEngine._merge_boxes([(10, 10, 100, 100), (140, 20, 220, 110)], gap=64)
    merged_far = InpaintEngine._merge_boxes([(10, 10, 100, 200), (500, 10, 620, 200)], gap=64)
    check("分区合并：近邻合并、远距保持分离",
          len(merged_near) == 1 and len(merged_far) == 2,
          f"near={len(merged_near)} far={len(merged_far)}")

    # ---- 2d. 后端智能选区（MBD+GrabCut 框选 & CIE Lab 魔棒）
    print("\n[2d] 后端智能选区（GrabCut 框选 / Lab 魔棒）")
    from app.select import encode_mask_rgba, select_box, select_wand

    # 宽松地框住黄色方块 (520..640, 240..330)，验证 GrabCut 真的紧贴物体（高 IoU），而非假内缩框
    box_alpha = select_box(img, 460, 190, 700, 380)
    gt = np.zeros((h, w), bool)
    gt[240:330, 520:640] = True
    pred_b = box_alpha > 127
    inter = float(np.count_nonzero(gt & pred_b))
    union = float(np.count_nonzero(gt | pred_b))
    iou = inter / max(1.0, union)
    check("框选 GrabCut 真正紧贴目标轮廓（IoU >= 0.85）", iou >= 0.85, f"IoU={iou:.3f}")

    # 等亮度红/绿拼接图：旧版单通道灰度魔棒会整张混选，CIE Lab 魔棒必须精准分离
    eq = np.zeros((200, 400, 3), np.uint8)
    eq[:, :200] = [210, 80, 80]    # 亮度 ~119
    eq[:, 200:] = [70, 145, 70]    # 亮度 ~114（灰度差仅 5）
    wand_eq = select_wand(eq, 50, 100, tolerance=28)
    left_cov = float(np.mean(wand_eq[:, :200] > 127))
    right_leak = float(np.mean(wand_eq[:, 200:] > 127))
    check("Lab 魔棒分离等亮度异色区域", left_cov > 0.95 and right_leak == 0.0,
          f"左红={left_cov*100:.1f}% 右绿={right_leak*100:.1f}%")

    rgba_png = encode_mask_rgba(box_alpha)
    parsed_alpha = mask_from_alpha(rgba_png, (h, w))
    check("选区 RGBA PNG 往返可被 mask_from_alpha 正确解析",
          parsed_alpha.shape == (h, w) and parsed_alpha.max() > 100)

    # ---- 2e. 第二层可选模型接口自检（无权重时优雅降级，本地有权重时实测精度）
    print("\n[2e] 第二层可选模型（SAM 2.1 / PowerPaint 状态与实测）")
    from app.sam2 import Sam2Engine

    sam = Sam2Engine()
    st_sam = sam.status()
    check("SAM 2.1 status() 结构完整", "supported" in st_sam and "downloaded" in st_sam)
    st_pp = eng.powerpaint.status()
    check("PowerPaint status() 结构完整", "supported" in st_pp and "downloaded" in st_pp)

    if sam.supported and sam.model_downloaded:
        sam_box = sam.predict_box(img, 500, 220, 660, 350, cache_key=("selftest", "img"))
        pred_sb = sam_box > 127
        iou_sb = float(np.count_nonzero(gt & pred_sb)) / max(1.0, float(np.count_nonzero(gt | pred_sb)))
        check("SAM 2.1 框选紧贴目标（IoU >= 0.90）", iou_sb >= 0.90, f"IoU={iou_sb:.3f}")

        sam_pt = sam.predict_points(img, [(580.0, 285.0)], [1], cache_key=("selftest", "img"))
        pred_sp = sam_pt > 127
        iou_sp = float(np.count_nonzero(gt & pred_sp)) / max(1.0, float(np.count_nonzero(gt | pred_sp)))
        check("SAM 2.1 单点点选紧贴目标（IoU >= 0.90）", iou_sp >= 0.90, f"IoU={iou_sp:.3f}")

    # ---- 3. 空 mask 应当报错
    print("\n[3] 边界情况")
    empty = np.zeros((h, w), np.uint8)
    try:
        eng.inpaint(img, empty, method="cv2")
        check("空 mask 抛错", False, "没有抛异常")
    except ValueError as e:
        check("空 mask 抛错", True)
        print(f"      提示信息：{e}")

    # 极小图必须在进模型前被挡住（LaMa 的 padding 会直接崩，且错误信息不可读）
    tiny = np.zeros((8, 8, 3), np.uint8)
    tiny_mask = np.full((8, 8), 255, np.uint8)
    try:
        eng.inpaint(tiny, tiny_mask, method="lama")
        check("极小图直接拒绝", False, "没有抛异常")
    except ValueError as e:
        check("极小图直接拒绝", "太小" in str(e), str(e))

    # ---- 4. 会话流程
    print("\n[4] 会话：新建 / 修复 / 撤销 / 重做 / 还原")
    mgr = SessionManager()
    buf = io.BytesIO()
    Image.fromarray(img).save(buf, "PNG")
    ses = mgr.create_from_bytes(buf.getvalue(), "selftest.png")
    check("会话尺寸正确", (ses.width, ses.height) == (w, h))
    check("初始不可撤销", not ses.state()["can_undo"])

    m2 = mask_from_alpha(mask_bytes, (h, w))
    r2, el2 = eng.inpaint(ses.current, m2, expand=4, method="cv2")
    ses.push(r2, label="去杂物", elapsed=el2)
    check("修复后可撤销", ses.state()["can_undo"])
    check("步骤数为 1", ses.state()["steps"][-1]["index"] == 1)

    check("撤销成功", ses.undo())
    check("撤销后回到原图", np.array_equal(ses.current, ses.original))
    check("重做成功", ses.redo())
    check("重做后不是原图", not np.array_equal(ses.current, ses.original))

    ses.reset()
    check("还原后回到原图", np.array_equal(ses.current, ses.original))
    check("还原后不可撤销", not ses.state()["can_undo"])

    # ---- 4b. 长历史：跨过撤销上限之后，历史文件名不能撞车
    # 曾经用 len(steps) 当文件名：淘汰最老一步后下标重排、文件名不动，
    # 下一次 push 会覆盖仍在使用的最新文件 → 连续撤销看不到变化。
    print("\n[4b] 长历史（超过撤销上限）")
    hist = mgr.create_from_bytes(buf.getvalue(), "history.png")
    for i in range(config.UNDO_LIMIT + 8):
        step_img = img.copy()
        step_img[30 + i * 3: 48 + i * 3, 30:70] = (i * 9 % 255, 210, 70)  # 每步都不同
        hist.push(step_img, label=f"第{i + 1}次", elapsed=0.0)
    names = [s.file.name for s in hist.steps]
    check("淘汰后文件名不重复", len(names) == len(set(names)), f"{names}")
    check("历史步数不超过上限 + 1", len(hist.steps) == config.UNDO_LIMIT + 1,
          f"{len(hist.steps)}")

    seen = {hashlib.md5(hist.current_png()).hexdigest()}
    strictly = True
    while hist.undo():
        digest = hashlib.md5(hist.current_png()).hexdigest()
        if digest in seen:
            strictly = False
        seen.add(digest)
    check("连续撤销每一步画面都变化", strictly, f"{len(seen)} 个不同画面 / {config.UNDO_LIMIT + 1} 步")
    check("撤销到底回到原图", np.array_equal(hist.current, hist.original))
    hist.dispose()

    # ---- 5. 保存
    print("\n[5] 保存（绝不覆盖）")
    ses.push(r2, label="去杂物", elapsed=0.0)
    p1 = ses.save(target="output", fmt="png")
    check("png 保存成功", p1.exists() and p1.stat().st_size > 0, str(p1))
    p2 = ses.save(target="output", fmt="png")
    check("重名时自动加序号，不覆盖", p1 != p2 and p1.exists() and p2.exists(),
          f"{p1.name} / {p2.name}")
    p3 = ses.save(target="output", fmt="jpg")
    check("jpg 保存成功", p3.exists() and p3.suffix == ".jpg", str(p3))

    # 保存格式必须是白名单：以前任意 format 都会落成 .jpg 文件里装 PNG 字节
    try:
        ses.save(target="output", fmt="gif")
        check("非法保存格式被拒", False, "没有抛异常")
    except ValueError:
        check("非法保存格式被拒", True)

    back, _, _info, _ = load_image(p1)
    check("落盘后读回尺寸一致", back.shape == ses.current.shape)

    # 清理
    for p in (p1, p2, p3):
        p.unlink(missing_ok=True)
    ses.dispose()

    # ---- 6. EXIF 保留
    print("\n[6] EXIF 保留（jpg 输出）")
    tmp_jpg = config.OUTPUT_DIR / "_selftest_src.jpg"
    tmp_out = config.OUTPUT_DIR / "_selftest_out.jpg"
    save_image(img, tmp_jpg, fmt="jpg", info={}, jpeg_quality=95)
    save_image(img, tmp_out, fmt="jpg", info={"exif": b""}, jpeg_quality=95)
    check("jpg 往返可读写", tmp_out.exists())

    # 透明 PNG 保存必须把 alpha 带回去：以前只写 3 通道，透明区会变成黑底
    tmp_rgba = config.OUTPUT_DIR / "_selftest_alpha.png"
    fake_alpha = np.full(img.shape[:2], 128, np.uint8)
    save_image(img, tmp_rgba, fmt="png", info={}, original_alpha=fake_alpha)
    with Image.open(tmp_rgba) as im_out:
        check("png 保存保留 alpha 通道", im_out.mode == "RGBA" and np.array(im_out)[0, 0, 3] == 128)
    tmp_rgba.unlink(missing_ok=True)

    # 调色板 + 透明色的 PNG（PS 导出的索引图很常见）读回时必须还带 alpha
    tmp_pal = config.OUTPUT_DIR / "_selftest_pal.png"
    pal = Image.fromarray(np.dstack([img, fake_alpha]), "RGBA").convert(
        "P", palette=Image.Palette.ADAPTIVE, colors=64
    )
    pal.save(tmp_pal, transparency=0)
    back_rgb, back_alpha, _info, _ = load_image(tmp_pal)
    check("调色板透明 PNG 读回带 alpha",
          back_alpha is not None and back_alpha.shape == back_rgb.shape[:2])
    tmp_pal.unlink(missing_ok=True)
    tmp_jpg.unlink(missing_ok=True)
    tmp_out.unlink(missing_ok=True)

    # ---- 7. 批量 CLI（--method cv2，不碰模型；以前参数名写错，整条命令必失败）
    print("\n[7] 批量处理 CLI")
    import shutil
    import subprocess
    import tempfile

    root = Path(tempfile.mkdtemp(prefix="cleanplate_batch_"))
    try:
        src, out = root / "in", root / "out"
        src.mkdir()
        out.mkdir()
        mask_png = root / "mask.png"
        Image.fromarray(img, "RGB").save(src / "a.jpg", quality=90)
        Image.fromarray(img, "RGB").save(src / "b.jpg", quality=90)
        mask_png.write_bytes(
            make_mask_rgba(img.shape[1], img.shape[0], (400, 220, 660, 350), scale=1.0)
        )
        proc = subprocess.run(
            [sys.executable, str(ROOT / "start.py"), "batch",
             "-i", str(src), "-m", str(mask_png), "-o", str(out), "--method", "cv2"],
            cwd=str(ROOT), capture_output=True,
        )
        detail = proc.stderr.decode("utf-8", "replace")[-500:]
        check("batch 退出码 0", proc.returncode == 0, detail)
        made = sorted(p.name for p in out.iterdir())
        check("batch 每张图都产出结果",
              len(made) == 2 and all(n.endswith("_inpaint.png") for n in made), str(made))
    finally:
        shutil.rmtree(root, ignore_errors=True)

    # ---- 8. Photoshop .8bf 桥接（RGB / 初始选区 / 变动掩膜 bit 级守恒 / 显存卸载接口）
    print("\n[8] Photoshop .8bf 桥接")
    from app.ps_bridge import PsJobManager

    ps_root = Path(tempfile.mkdtemp(prefix="cleanplate_ps_"))
    try:
        ps_mgr = PsJobManager(mgr)
        in_rgb = ps_root / "in_rgb.bin"
        in_mask = ps_root / "in_mask.bin"
        out_rgb = ps_root / "out_rgb.bin"
        out_mask = ps_root / "changed_mask.bin"
        in_rgb.write_bytes(img.tobytes())
        sel_m = np.zeros((h, w), np.uint8)
        sel_m[240:330, 520:640] = 255
        in_mask.write_bytes(sel_m.tobytes())

        job, jses = ps_mgr.open_job(
            width=w, height=h, depth=16,
            rgb_path=in_rgb, mask_path=in_mask,
            out_rgb_path=out_rgb, changed_mask_path=out_mask,
            doc_name="PS测试图层",
            new_layer_ready=True,
        )
        check("PS 任务创建成功且带入初始选区",
              job.depth == 16 and job.init_mask_rgba is not None and job.new_layer_ready and jses.width == w)

        ps_res, _ = eng.inpaint(jses.current, sel_m, expand=4, method="cv2")
        jses.push(ps_res, label="PS去杂物", elapsed=0.0)
        done = ps_mgr.commit(job.job_id, output_mode="new_layer")
        meta_path = ps_root / "commit_meta.json"
        import json as _json
        cmeta = _json.loads(meta_path.read_text(encoding="utf-8")) if meta_path.exists() else {}
        check("PS commit 写出结果、变动掩膜与新建图层元数据",
              done.status == "applied" and out_rgb.exists() and out_mask.exists()
              and cmeta.get("output_mode") == "new_layer"
              and cmeta.get("changed_pixels") == done.changed_pixels)

        got_rgb = np.frombuffer(out_rgb.read_bytes(), np.uint8).reshape((h, w, 3))
        got_chg = np.frombuffer(out_mask.read_bytes(), np.uint8).reshape((h, w))
        check("PS 变动掩膜外与原图 100% bit 级一致",
              np.array_equal(got_rgb[got_chg == 0], img[got_chg == 0]) and done.changed_pixels > 1000,
              f"changed={done.changed_pixels}")
        check("PS 变动掩膜仅在膨胀选区内（远端全 0）", int(got_chg[far].max()) == 0)
        check("PowerPaint unload() 可安全调用", eng.powerpaint.unload() is False)
    finally:
        shutil.rmtree(ps_root, ignore_errors=True)

    # ---- 9. PowerPaint 文本提示词构造 + 3 方案会话暂存（不污染历史栈）
    print("\n[9] PowerPaint 文本引导与 3 方案暂存")
    from app.powerpaint import build_powerpaint_prompts

    pos_rm, neg_rm = build_powerpaint_prompts("")
    pos_obj, neg_obj = build_powerpaint_prompts("vintage wooden park bench", shape_guided=False)
    pos_shp, neg_shp = build_powerpaint_prompts("wooden bench", shape_guided=True)
    check("留空提示词走 P_ctxt 纯净移除", "P_ctxt_0" in pos_rm and "P_obj_0" in neg_rm)
    check("填词默认走 P_obj 文本局部替换", "P_obj_0" in pos_obj and "vintage wooden park bench" in pos_obj and "P_obj_0" not in neg_obj)
    check("勾选贴形走 P_shape 贴合选区生成", "P_shape_0" in pos_shp and "P_obj_0" not in pos_shp)

    cses = mgr.create_from_bytes(buf.getvalue(), "cand_test.png")
    cand_imgs = [
        (np.clip(img.astype(np.int16) + 5, 0, 255).astype(np.uint8), "文本方案 1", 4.1),
        (np.clip(img.astype(np.int16) + 10, 0, 255).astype(np.uint8), "文本方案 2", 4.2),
        (np.clip(img.astype(np.int16) + 15, 0, 255).astype(np.uint8), "文本方案 3", 4.3),
    ]
    cinfo = cses.set_candidates(cand_imgs)
    bid = cinfo["batch_id"]
    check("暂存 3 方案不污染撤销栈", len(cinfo["variants"]) == 3 and cses.cursor == 0 and len(cses.steps) == 1)
    check("候选文件可读取", cses.get_candidate_file(bid, 1) is not None and cses.get_candidate_file(bid, 9) is None)
    cses.discard_candidates()
    check("放弃候选清理磁盘文件且 cursor 仍为 0", cses.get_candidate_file(bid, 0) is None and cses.cursor == 0)

    cinfo2 = cses.set_candidates(cand_imgs)
    bid2 = cinfo2["batch_id"]
    step_c = cses.commit_candidate(bid2, 1)
    check("采用第 2 套方案仅新增 1 步历史且清理其余临时图",
          step_c.index == 1 and cses.cursor == 1 and len(cses.steps) == 2
          and cses.get_candidate_file(bid2, 0) is None
          and np.array_equal(cses.current, cand_imgs[1][0]))

    print("\n" + "=" * 46)
    if fails:
        print(f"  失败 {fails} 项，需要修")
        print("=" * 46 + "\n")
        return 1
    print("  全部通过")
    print("=" * 46 + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
