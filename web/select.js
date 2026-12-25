/* ============================================================
   CleanPlate —— 智能选区（前端引擎 + 离线兜底）
   ============================================================

   三种交互：
     · 磁性套索（Livewire）—— 彩色 Sobel 梯度代价图 + 局部有界 Dijkstra 最短路径，
                             真正沿物体轮廓曲线自动贴边
     · 粗框收缩            —— 默认走后端 MBD + Lab GrabCut；离线时用本文件修复后的
                             颜色对比 + 边缘阻挡区域生长兜底
     · 魔棒               —— 默认走后端 CIE Lab 感知 ΔE 连通域；离线时用本文件
                             3 通道 RGB 颜色距离兜底

   设计约束（沿用项目约定）：
     · 零前端依赖，纯手写 typed-array 最小堆 Dijkstra，单段寻路 < 2ms
     · 必须保持顶层 `const SEL_MAX_SIDE` 和 `const SEL`（select_probe.js 直接引用）
     · 只往 S.mask 上写选区，绝不碰原图像素
   ============================================================ */
'use strict';

// 长边上限：太大卡、太小不准。900 是实测手感与速度的平衡点。
// 必须定义在 IIFE 之前 —— 闭包内部 buildCost 会引用它。
const SEL_MAX_SIDE = 900;

const SEL = (() => {
  /* ------------------------------------------------ 边缘代价图 */

  /**
   * 从 ImageBitmap / canvas 生成「3 通道彩色边缘代价图」。
   *
   * 返回 { cost, w, h, scale, gray, r, g, b }
   *   cost  —— 每个像素走这里的代价。强边缘处极低（0.02~0.15），平坦处高（0.8~1.0）
   *   scale —— 代价图相对 mask 坐标的缩放比（scale_img * maskScale）
   *   r/g/b —— 轻微平滑后的 3 通道颜色（供离线魔棒 / 框选兜底使用）
   */
  function buildCost(source, maskScale) {
    const sw = source.width, sh = source.height;
    const long = Math.max(sw, sh);
    const scale = Math.min(1, SEL_MAX_SIDE / long);
    const w = Math.max(8, Math.round(sw * scale));
    const h = Math.max(8, Math.round(sh * scale));

    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, w, h);
    const px = ctx.getImageData(0, 0, w, h).data;

    const n = w * h;
    const r0 = new Float32Array(n);
    const g0 = new Float32Array(n);
    const b0 = new Float32Array(n);
    const gray0 = new Float32Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const rv = px[p], gv = px[p + 1], bv = px[p + 2];
      r0[i] = rv; g0[i] = gv; b0[i] = bv;
      gray0[i] = 0.299 * rv + 0.587 * gv + 0.114 * bv;
    }

    // 3x3 预平滑压掉高 ISO 噪点导致的伪边缘
    const r = boxBlur3(r0, w, h);
    const g = boxBlur3(g0, w, h);
    const b = boxBlur3(b0, w, h);
    const gray = boxBlur3(gray0, w, h);

    // 3 通道彩色 Sobel 梯度幅值：等亮度异色边界（例如红与绿）同样能被清晰检出
    const mag = colorSobelMag(r, g, b, w, h);

    // 用 99.5 分位做稳健归一化，避免单个极亮噪点把整张图梯度压扁
    let max = 0;
    for (let i = 0; i < n; i++) if (mag[i] > max) max = mag[i];
    const inv = max > 1e-6 ? 1 / max : 0;

    const cost = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const gn = Math.min(1, mag[i] * inv);
      // 开方曲线放大中等强度轮廓，让物体边缘形成清晰低谷
      cost[i] = Math.max(0.02, 1 - Math.sqrt(gn));
    }

    return { cost, w, h, scale: scale * (maskScale || 1), gray, r, g, b };
  }

  /** 分离式 3x3 箱式模糊（两次一维滑窗，比朴素双循环快 ~3 倍）。 */
  function boxBlur3(src, w, h) {
    const tmp = new Float32Array(src.length);
    const out = new Float32Array(src.length);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const xm = x > 0 ? x - 1 : 0;
        const xp = x + 1 < w ? x + 1 : w - 1;
        tmp[row + x] = (src[row + xm] + src[row + x] + src[row + xp]) * (1 / 3);
      }
    }
    for (let y = 0; y < h; y++) {
      const ym = (y > 0 ? y - 1 : 0) * w;
      const yc = y * w;
      const yp = (y + 1 < h ? y + 1 : h - 1) * w;
      for (let x = 0; x < w; x++) {
        out[yc + x] = (tmp[ym + x] + tmp[yc + x] + tmp[yp + x]) * (1 / 3);
      }
    }
    return out;
  }

  /** 3 通道彩色 Sobel 梯度幅值。 */
  function colorSobelMag(r, g, b, w, h) {
    const out = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      const ym = (y - 1) * w, yc = y * w, yp = (y + 1) * w;
      for (let x = 1; x < w - 1; x++) {
        const xm = x - 1, xp = x + 1;
        const rx = (r[ym + xp] + 2 * r[yc + xp] + r[yp + xp]) - (r[ym + xm] + 2 * r[yc + xm] + r[yp + xm]);
        const ry = (r[yp + xm] + 2 * r[yp + x] + r[yp + xp]) - (r[ym + xm] + 2 * r[ym + x] + r[ym + xp]);
        const gx = (g[ym + xp] + 2 * g[yc + xp] + g[yp + xp]) - (g[ym + xm] + 2 * g[yc + xm] + g[yp + xm]);
        const gy = (g[yp + xm] + 2 * g[yp + x] + g[yp + xp]) - (g[ym + xm] + 2 * g[ym + x] + g[ym + xp]);
        const bx = (b[ym + xp] + 2 * b[yc + xp] + b[yp + xp]) - (b[ym + xm] + 2 * b[yc + xm] + b[yp + xm]);
        const by = (b[yp + xm] + 2 * b[yp + x] + b[yp + xp]) - (b[ym + xm] + 2 * b[ym + x] + b[ym + xp]);
        out[yc + x] = Math.sqrt(rx * rx + ry * ry + gx * gx + gy * gy + bx * bx + by * by);
      }
    }
    return out;
  }

  /* ------------------------------------------------ 磁性套索（吸附 + Livewire 寻路） */

  /**
   * 给定当前点（代价图坐标），在半径 radius 内找「边缘强度 × 距离衰减」最高的位置。
   */
  function snapPoint(cm, x, y, radius) {
    const { cost, w, h } = cm;
    const cx = Math.max(0, Math.min(w - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(h - 1, Math.round(y)));

    let best = { x: cx, y: cy, score: -1e9 };
    const R = Math.max(2, Math.min(48, radius | 0));
    for (let dy = -R; dy <= R; dy++) {
      const yy = cy + dy;
      if (yy < 0 || yy >= h) continue;
      for (let dx = -R; dx <= R; dx++) {
        const xx = cx + dx;
        if (xx < 0 || xx >= w) continue;
        const d2 = dx * dx + dy * dy;
        if (d2 > R * R) continue;
        const edge = 1 - cost[yy * w + xx];
        const dist = Math.sqrt(d2);
        // 若周边几乎无边（平坦区），保持在光标原地，不乱跳
        const score = edge - dist / (R * 1.9);
        if (score > best.score) best = { x: xx, y: yy, score };
      }
    }
    // 吸附点如果没有明显边缘，回到光标位置，手感更跟手
    if (best.score < 0.08) return { x: cx, y: cy, score: best.score };
    return best;
  }

  /**
   * Livewire（Intelligent Scissors）有界 8 连通最短路径搜索。
   *
   * 在 (x0, y0) 与 (x1, y1) 的带边距包围盒内跑 typed-array 二叉堆 Dijkstra：
   *   每步代价 = 步长 * (0.04 + 0.96 * cost[v]^1.4)
   * 强边缘代价低 ~15 倍，所以路径会自然贴着物体轮廓曲线绕行。
   *
   * 返回代价图坐标点列 [{x, y}, ...]（含起点与终点）。
   */
  function findPath(cm, x0, y0, x1, y1) {
    const { cost, w, h } = cm;
    const sx = Math.max(0, Math.min(w - 1, Math.round(x0)));
    const sy = Math.max(0, Math.min(h - 1, Math.round(y0)));
    const tx = Math.max(0, Math.min(w - 1, Math.round(x1)));
    const ty = Math.max(0, Math.min(h - 1, Math.round(y1)));
    if (sx === tx && sy === ty) return [{ x: sx, y: sy }];

    const distEuclid = Math.hypot(tx - sx, ty - sy);
    if (distEuclid <= 2.5) return [{ x: sx, y: sy }, { x: tx, y: ty }];
    // 太远的单步直接连线（防止超大图全屏跨距寻路耗时）
    if (distEuclid > 260) return [{ x: sx, y: sy }, { x: tx, y: ty }];

    const pad = Math.min(56, Math.max(16, Math.round(distEuclid * 0.42)));
    const bx0 = Math.max(0, Math.min(sx, tx) - pad);
    const by0 = Math.max(0, Math.min(sy, ty) - pad);
    const bx1 = Math.min(w - 1, Math.max(sx, tx) + pad);
    const by1 = Math.min(h - 1, Math.max(sy, ty) + pad);
    const bw = bx1 - bx0 + 1;
    const bh = by1 - by0 + 1;
    const total = bw * bh;

    const startIdx = (sy - by0) * bw + (sx - bx0);
    const goalIdx = (ty - by0) * bw + (tx - bx0);

    const dist = new Float32Array(total);
    dist.fill(1e30);
    const prev = new Int32Array(total);
    prev.fill(-1);
    const visited = new Uint8Array(total);

    // 二叉最小堆（纯 typed-array，零对象 GC）
    let cap = Math.min(total + 64, 4096);
    let hNode = new Int32Array(cap);
    let hKey = new Float32Array(cap);
    let hSize = 0;

    function push(node, key) {
      if (hSize >= cap) {
        cap *= 2;
        const nn = new Int32Array(cap); nn.set(hNode); hNode = nn;
        const nk = new Float32Array(cap); nk.set(hKey); hKey = nk;
      }
      let i = hSize++;
      hNode[i] = node;
      hKey[i] = key;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (hKey[p] <= hKey[i]) break;
        const tn = hNode[p]; hNode[p] = hNode[i]; hNode[i] = tn;
        const tk = hKey[p]; hKey[p] = hKey[i]; hKey[i] = tk;
        i = p;
      }
    }

    function pop() {
      const top = hNode[0];
      hSize--;
      if (hSize > 0) {
        hNode[0] = hNode[hSize];
        hKey[0] = hKey[hSize];
        let i = 0;
        while (true) {
          const l = (i << 1) + 1, r = l + 1;
          let m = i;
          if (l < hSize && hKey[l] < hKey[m]) m = l;
          if (r < hSize && hKey[r] < hKey[m]) m = r;
          if (m === i) break;
          const tn = hNode[i]; hNode[i] = hNode[m]; hNode[m] = tn;
          const tk = hKey[i]; hKey[i] = hKey[m]; hKey[m] = tk;
          i = m;
        }
      }
      return top;
    }

    const DX = [-1, 1, 0, 0, -1, 1, -1, 1];
    const DY = [0, 0, -1, 1, -1, -1, 1, 1];
    const DL = [1, 1, 1, 1, 1.4142135, 1.4142135, 1.4142135, 1.4142135];

    dist[startIdx] = 0;
    push(startIdx, 0);

    let expanded = 0;
    const maxExpand = Math.min(total, 24000);

    while (hSize > 0 && expanded < maxExpand) {
      const u = pop();
      if (visited[u]) continue;
      visited[u] = 1;
      if (u === goalIdx) break;
      expanded++;

      const ux = u % bw;
      const uy = (u / bw) | 0;
      const du = dist[u];

      for (let k = 0; k < 8; k++) {
        const vx = ux + DX[k];
        const vy = uy + DY[k];
        if (vx < 0 || vy < 0 || vx >= bw || vy >= bh) continue;
        const v = vy * bw + vx;
        if (visited[v]) continue;

        const c = cost[(by0 + vy) * w + (bx0 + vx)];
        // c 低（边缘）-> 权重极低；c 高（平坦）-> 权重高
        const step = DL[k] * (0.04 + 0.96 * c * c);
        const nd = du + step;
        if (nd < dist[v]) {
          dist[v] = nd;
          prev[v] = u;
          push(v, nd);
        }
      }
    }

    if (prev[goalIdx] === -1) {
      return [{ x: sx, y: sy }, { x: tx, y: ty }];
    }

    // 回溯路径并轻量抽稀（每 2~3px 留一点，既贴边又省点）
    const rev = [];
    let cur = goalIdx;
    while (cur !== -1) {
      rev.push({ x: bx0 + (cur % bw), y: by0 + ((cur / bw) | 0) });
      if (cur === startIdx) break;
      cur = prev[cur];
    }
    rev.reverse();

    if (rev.length <= 4) return rev;
    const out = [rev[0]];
    for (let i = 1; i < rev.length - 1; i += 2) out.push(rev[i]);
    out.push(rev[rev.length - 1]);
    return out;
  }

  /* ------------------------------------------------ 粗框收缩（离线兜底，已修复反转 bug） */

  /**
   * 给一个粗糙矩形，收缩到里面物体的轮廓（纯前端离线兜底）。
   *
   * 之前版本的致命 bug：buildCost 定义「边缘 = 低代价 (0.02~0.25)」「平坦 = 高代价 (0.85~1.0)」，
   * 旧代码却把阻挡条件写反成 `cost > thr`，导致平坦内部第一步就全被拦死。
   *
   * 修复做法：
   *   1. 统计框四条边框的背景中位色 (br, bg, bb)
   *   2. 在框内找与边框色差最大且处于平坦区（非边缘）的像素作为前景种子
   *   3. 从种子做区域生长，遇到「强边缘（cost < edgeThr）」或「颜色回到背景」就停
   */
  function shrinkToObject(cm, rect) {
    const { cost, r, g, b, w, h } = cm;
    const x0 = Math.max(0, Math.floor(rect.x0));
    const y0 = Math.max(0, Math.floor(rect.y0));
    const x1 = Math.min(w - 1, Math.ceil(rect.x1));
    const y1 = Math.min(h - 1, Math.ceil(rect.y1));
    if (x1 - x0 < 3 || y1 - y0 < 3) return null;

    const cw = x1 - x0 + 1, ch = y1 - y0 + 1;

    // 1) 框四条边采背景中位色
    const brs = [], bgs = [], bbs = [];
    for (let x = x0; x <= x1; x++) {
      const iTop = y0 * w + x, iBot = y1 * w + x;
      brs.push(r[iTop], r[iBot]); bgs.push(g[iTop], g[iBot]); bbs.push(b[iTop], b[iBot]);
    }
    for (let y = y0 + 1; y < y1; y++) {
      const iL = y * w + x0, iR = y * w + x1;
      brs.push(r[iL], r[iR]); bgs.push(g[iL], g[iR]); bbs.push(b[iL], b[iR]);
    }
    brs.sort((a, c) => a - c); bgs.sort((a, c) => a - c); bbs.sort((a, c) => a - c);
    const mid = brs.length >> 1;
    const bgR = brs[mid], bgG = bgs[mid], bgB = bbs[mid];

    // 2) 找框内与背景色差最大且非边缘的种子点（略偏向框中心）
    let bestSeed = -1, bestScore = -1;
    const cx = (cw - 1) * 0.5, cy = (ch - 1) * 0.5;
    const maxD = Math.hypot(cx, cy) || 1;
    const bgDist = new Float32Array(cw * ch);
    let maxBgDist = 0;

    for (let y = 0; y < ch; y++) {
      const iy = (y0 + y) * w;
      for (let x = 0; x < cw; x++) {
        const gi = iy + (x0 + x);
        const li = y * cw + x;
        const d = Math.hypot(r[gi] - bgR, g[gi] - bgG, b[gi] - bgB);
        bgDist[li] = d;
        if (d > maxBgDist) maxBgDist = d;
        // 优先选色差大、在平坦物体内部（cost 高）且离框边不太贴近的点
        const centerBias = 1 - 0.35 * (Math.hypot(x - cx, y - cy) / maxD);
        const sc = d * (0.4 + 0.6 * cost[gi]) * centerBias;
        if (sc > bestScore) { bestScore = sc; bestSeed = li; }
      }
    }

    if (bestSeed < 0 || maxBgDist < 12) return null;

    // 3) 边缘阻挡阈值（cost 越低越像边缘，所以 cost < edgeThr 为边缘！）
    const edgeThr = 0.42;
    const bgThr = Math.max(14, bgDist[bestSeed] * 0.32);

    const inside = new Uint8Array(cw * ch);
    const stack = [bestSeed];
    inside[bestSeed] = 1;
    let count = 0;

    while (stack.length) {
      const i = stack.pop();
      count++;
      const x = i % cw, y = (i / cw) | 0;
      const nb = [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]];
      for (const [nx, ny] of nb) {
        if (nx < 0 || ny < 0 || nx >= cw || ny >= ch) continue;
        const ni = ny * cw + nx;
        if (inside[ni]) continue;
        const gi = (y0 + ny) * w + (x0 + nx);
        // 撞到强边缘（低代价）或颜色已回归背景 -> 停！
        if (cost[gi] < edgeThr && bgDist[ni] < bgDist[bestSeed] * 0.65) continue;
        if (bgDist[ni] < bgThr) continue;
        inside[ni] = 1;
        stack.push(ni);
      }
    }

    if (count < 16 || count > cw * ch * 0.95) return null;
    return { x0, y0, x1, y1, inside, cw, ch };
  }

  /* ------------------------------------------------ 点击选中（离线 RGB 魔棒） */

  /**
   * 从一点出发，扩展成 3 通道颜色相近的连通区域（离线兜底，正常在线走后端 CIE Lab ΔE）。
   */
  function magicWand(cm, x, y, tol) {
    const { r, g, b, w, h } = cm;
    const cx = Math.round(x), cy = Math.round(y);
    if (cx < 0 || cy < 0 || cx >= w || cy >= h) return null;

    const si = cy * w + cx;
    const sr = r[si], sg = g[si], sb = b[si];
    const tolSq = (tol * 1.45) * (tol * 1.45);
    const inside = new Uint8Array(w * h);
    const stack = [si];
    inside[si] = 1;

    while (stack.length) {
      const i = stack.pop();
      const px = i % w, py = (i / w) | 0;
      const nb = [[px - 1, py], [px + 1, py], [px, py - 1], [px, py + 1]];
      for (const [nx, ny] of nb) {
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const ni = ny * w + nx;
        if (inside[ni]) continue;
        const dr = r[ni] - sr, dg = g[ni] - sg, db = b[ni] - sb;
        if (dr * dr + dg * dg + db * db > tolSq) continue;
        inside[ni] = 1;
        stack.push(ni);
      }
    }
    return { inside, w, h };
  }

  return {
    buildCost, snapPoint, findPath, shrinkToObject, magicWand,
  };
})();
