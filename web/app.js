/* ============================================================
   CleanPlate —— 前端逻辑
   涂抹 -> 修复 -> 对比 -> 保存
   ============================================================ */
'use strict';

const $ = (id) => document.getElementById(id);

/* ---------------------------------------------------------- 全局状态 */

const S = {
  session: null,
  img: null,          // 当前图（ImageBitmap）
  prev: null,         // 上一版，用于对比
  orig: null,         // 原图，用于对比
  view: { scale: 1, x: 0, y: 0 },
  brush: { size: 60, hardness: 85, mode: 'brush' },
  expand: 6,
  maxSide: 2560,
  grain: 0,          // 默认关。实测补全区主要问题不在颗粒层（见 config.py 注释）
  method: 'lama',    // lama | powerpaint | powerpaint_pure
  prompt: '',        // 可选英文提示词（空=去杂物，非空=PowerPaint P_obj/P_shape 局部替换）
  shapeGuided: false,
  multiVariant: false,
  seedSeq: 42,
  candidates: null,  // { batchId, variants:[{index,label,elapsed,url,thumb_url,bmp}], activeIdx, baseImg }
  useCv2: false,
  tile: true,
  autoClear: true,
  mask: null,         // 离屏 mask 画布
  maskScale: 1,
  painting: false,
  panning: false,
  spaceDown: false,
  compare: false,
  compareX: 0.5,
  peekOrig: false,
  cursor: { x: 0, y: 0, inside: false },
  busy: false,
  lastPos: null,
  pendingFile: null,

  /* --- 智能选区（第一层传统算法 + 第二层 SAM 2.1） --- */
  tool: 'brush',        // brush | eraser | sam | lasso | shrink | wand
  useSam: true,         // 框选与点选优先使用 SAM 2.1（未下载时框选自动回退 GrabCut）
  samPoints: [],        // 当前 SAM 点选组的控制点 [{x, y, label}]（图像坐标）
  samBaseMask: null,    // 本组 SAM 点选前的 mask 快照（支持 +/- 实时替换细化 & Esc 撤销）
  samStatus: null,
  ppStatus: null,
  edgeCost: null,       // 边缘代价图（懒构建，换图/修复/撤销时清掉）
  lassoPts: [],         // 磁性套索已确认的点（图像坐标）
  lassoAnchor: null,    // 上一个已确认锚点（代价图坐标，Livewire 寻路起点）
  lassoLive: [],        // 锚点到当前吸附点的实时 Livewire 预览路径（图像坐标）
  lassoTip: null,       // 当前吸附到的点
  boxStart: null,       // 粗框起点（图像坐标）
  boxNow: null,         // 粗框当前点
  selSnapRadius: 14,    // 吸附半径（屏幕像素）：已按缩放换算到代价图
  selTolerance: 28,     // 魔棒容差 0~120
  selReqToken: 0,       // 防止异步选区请求乱序写回已清空的 mask
  psJob: null,          // Photoshop .8bf 插件模式：{ jobId, depth, iccName, newLayerReady }
  psOutputMode: 'new_layer', // 'new_layer' | 'current_layer'
};

const MASK_MAX_SIDE = 3072;   // mask 画布长边上限，兼顾精度与内存
const ACCENT = 'rgba(255,176,32,0.62)';

/* ---------------------------------------------------------- 画布 */

const stage = $('stage');
const view = $('view');
const vctx = view.getContext('2d');
let dpr = window.devicePixelRatio || 1;
let cssW = 0, cssH = 0;

function resizeCanvas() {
  const r = stage.getBoundingClientRect();
  dpr = window.devicePixelRatio || 1;
  cssW = r.width; cssH = r.height;
  view.width = Math.round(cssW * dpr);
  view.height = Math.round(cssH * dpr);
  render();
}
window.addEventListener('resize', resizeCanvas);

/* ---------------------------------------------------------- 提示 */

let toastTimer = null;
function toast(msg, kind = '') {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast ' + kind;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, kind === 'err' ? 7000 : 3200);
}

function loading(on, text = '处理中…') {
  $('loading').hidden = !on;
  $('loadingText').textContent = text;
}

/* ---------------------------------------------------------- API */

async function api(path, opts = {}) {
  const r = await fetch(path, opts);
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    let j;
    try { j = await r.json(); } catch { j = {}; }
    if (!r.ok || j.ok === false) {
      throw new Error(j.error || j.detail || `请求失败 HTTP ${r.status}`);
    }
    return j;
  }
  if (!r.ok) throw new Error(`请求失败 HTTP ${r.status}`);
  return r;
}

async function loadBitmap(url) {
  const sep = url.includes('?') ? '&' : '?';
  const r = await fetch(`${url}${sep}_t=${Date.now()}`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`加载图片失败 HTTP ${r.status}`);
  return createImageBitmap(await r.blob());
}

/* ---------------------------------------------------------- 渲染 */

function render() {
  vctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  vctx.clearRect(0, 0, cssW, cssH);

  if (!S.img) return;

  const { scale, x, y } = S.view;
  const w = S.img.width * scale;
  const h = S.img.height * scale;

  vctx.imageSmoothingEnabled = true;
  vctx.imageSmoothingQuality = 'high';

  // 阴影让浅色照片也能看清边界
  vctx.save();
  vctx.shadowColor = 'rgba(0,0,0,.55)';
  vctx.shadowBlur = 22;
  vctx.fillStyle = '#000';
  vctx.fillRect(x, y, w, h);
  vctx.restore();

  if (S.peekOrig && S.orig) {
    vctx.drawImage(S.orig, x, y, w, h);
  } else if (S.compare && (S.prev || S.orig)) {
    const before = (S.psJob && S.orig) ? S.orig : (S.prev || S.orig);
    const split = Math.round(S.compareX * cssW);
    vctx.save();
    vctx.beginPath(); vctx.rect(x, 0, Math.max(0, split - x), cssH); vctx.clip();
    vctx.drawImage(before, x, y, w, h);
    vctx.restore();
    vctx.save();
    vctx.beginPath(); vctx.rect(Math.max(x, split), 0, cssW, cssH); vctx.clip();
    vctx.drawImage(S.img, x, y, w, h);
    vctx.restore();
    vctx.strokeStyle = 'rgba(255,176,32,.9)';
    vctx.lineWidth = 1;
    vctx.beginPath(); vctx.moveTo(split + .5, 0); vctx.lineTo(split + .5, cssH); vctx.stroke();
  } else {
    vctx.drawImage(S.img, x, y, w, h);
  }

  // mask 叠加（琥珀色半透明；预览 3 方案候选时隐藏 mask 方便直接看成品）
  if (S.mask && !S.compare && !S.peekOrig && !S.candidates) {
    vctx.save();
    vctx.imageSmoothingEnabled = true;
    vctx.drawImage(S.mask, x, y, w, h);
    vctx.restore();
  }

  // ---- 智能选区的实时预览 ----
  if (!S.compare && !S.peekOrig) drawSelectOverlay(x, y, scale);

  // 笔刷光标圆环（只在画笔 / 橡皮下显示 —— 选区工具有自己的提示）
  if (S.cursor.inside && !S.compare && !S.peekOrig && (S.tool === 'brush' || S.tool === 'eraser')) {
    const r = (S.brush.size * scale) / 2;
    vctx.save();
    vctx.beginPath();
    vctx.arc(S.cursor.x, S.cursor.y, Math.max(2, r), 0, Math.PI * 2);
    vctx.strokeStyle = 'rgba(0,0,0,.55)';
    vctx.lineWidth = 3;
    vctx.stroke();
    vctx.strokeStyle = S.brush.mode === 'eraser' ? 'rgba(255,255,255,.9)' : ACCENT;
    vctx.lineWidth = 1.25;
    vctx.stroke();
    vctx.restore();
  }

  if (S.compare && $('compareHandle').hidden === false) {
    // 句柄跟随分割线
    $('compareHandle').style.left = Math.round(S.compareX * cssW) + 'px';
  }
}

/* ---------------------------------------------------------- 视图变换 */

/**
 * 画智能选区的预览：套索的吸附线、粗框的矩形。
 * 这些只画在**视图层**上（vctx），不写进 mask —— 松手才落笔。
 */
function drawSelectOverlay(ox, oy, scale) {
  const toScreen = (p) => ({ x: ox + p.x * scale, y: oy + p.y * scale });

  // 磁性套索：已确认的路径 + 锚点到光标的实时 Livewire 贴边线
  if (S.lassoing && S.lassoPts.length) {
    vctx.save();
    vctx.strokeStyle = 'rgba(255,176,32,.95)';
    vctx.lineWidth = 1.6;
    vctx.setLineDash([]);
    vctx.beginPath();
    const p0 = toScreen(S.lassoPts[0]);
    vctx.moveTo(p0.x, p0.y);
    for (let i = 1; i < S.lassoPts.length; i++) {
      const p = toScreen(S.lassoPts[i]);
      vctx.lineTo(p.x, p.y);
    }
    vctx.stroke();

    if (S.lassoLive && S.lassoLive.length > 1) {
      vctx.strokeStyle = 'rgba(255,220,100,.95)';
      vctx.lineWidth = 1.5;
      vctx.setLineDash([4, 3]);
      vctx.beginPath();
      const l0 = toScreen(S.lassoLive[0]);
      vctx.moveTo(l0.x, l0.y);
      for (let i = 1; i < S.lassoLive.length; i++) {
        const lp = toScreen(S.lassoLive[i]);
        vctx.lineTo(lp.x, lp.y);
      }
      vctx.stroke();
      vctx.setLineDash([]);
    }

    // 起点标记（提示「回到这里闭合」）
    vctx.fillStyle = 'rgba(255,176,32,.95)';
    vctx.beginPath();
    vctx.arc(p0.x, p0.y, 4, 0, Math.PI * 2);
    vctx.fill();
    vctx.strokeStyle = 'rgba(0,0,0,.6)';
    vctx.lineWidth = 1.5;
    vctx.stroke();

    // 当前吸附点
    if (S.lassoTip) {
      const tip = toScreen(S.lassoTip);
      vctx.fillStyle = 'rgba(255,240,170,.95)';
      vctx.beginPath();
      vctx.arc(tip.x, tip.y, 3, 0, Math.PI * 2);
      vctx.fill();
    }
    vctx.restore();
  }

  // 粗框：显示待收缩的矩形 + 中心提示
  if (S.boxing && S.boxStart && S.boxNow) {
    const a = toScreen(S.boxStart), b = toScreen(S.boxNow);
    const rx = Math.min(a.x, b.x), ry = Math.min(a.y, b.y);
    const rw = Math.abs(b.x - a.x), rh = Math.abs(b.y - a.y);
    vctx.save();
    vctx.strokeStyle = 'rgba(255,176,32,.95)';
    vctx.lineWidth = 1.5;
    vctx.setLineDash([6, 4]);
    vctx.strokeRect(rx, ry, rw, rh);
    vctx.setLineDash([]);
    vctx.fillStyle = 'rgba(255,176,32,.08)';
    vctx.fillRect(rx, ry, rw, rh);
    vctx.restore();
  }

  // AI 点选（SAM 2.1）：正点绿圆 (+)、负点红圆 (-)
  if (S.samPoints && S.samPoints.length) {
    vctx.save();
    for (const pt of S.samPoints) {
      const sp = toScreen(pt);
      const isPos = pt.label > 0;
      vctx.beginPath();
      vctx.arc(sp.x, sp.y, 6, 0, Math.PI * 2);
      vctx.fillStyle = isPos ? 'rgba(56,224,132,.95)' : 'rgba(255,98,86,.95)';
      vctx.fill();
      vctx.lineWidth = 1.8;
      vctx.strokeStyle = 'rgba(12,14,18,.9)';
      vctx.stroke();

      vctx.beginPath();
      vctx.strokeStyle = '#0d0f12';
      vctx.lineWidth = 1.6;
      vctx.moveTo(sp.x - 3, sp.y);
      vctx.lineTo(sp.x + 3, sp.y);
      if (isPos) {
        vctx.moveTo(sp.x, sp.y - 3);
        vctx.lineTo(sp.x, sp.y + 3);
      }
      vctx.stroke();
    }
    vctx.restore();
  }
}

function fitToWindow() {
  if (!S.img) return;
  const pad = S.psJob ? 32 : 56;
  const scale = Math.min((cssW - pad) / S.img.width, (cssH - pad) / S.img.height, 1);
  S.view.scale = scale;
  S.view.x = (cssW - S.img.width * scale) / 2;
  S.view.y = (cssH - S.img.height * scale) / 2;
  updateStatus();
  render();
}

function zoomTo100() {
  if (!S.img) return;
  S.view.scale = 1;
  S.view.x = (cssW - S.img.width) / 2;
  S.view.y = (cssH - S.img.height) / 2;
  updateStatus();
  render();
}

function zoomAt(cx, cy, factor) {
  const s0 = S.view.scale;
  const s1 = Math.min(16, Math.max(0.03, s0 * factor));
  if (s1 === s0) return;
  // 以光标为锚点缩放
  S.view.x = cx - (cx - S.view.x) * (s1 / s0);
  S.view.y = cy - (cy - S.view.y) * (s1 / s0);
  S.view.scale = s1;
  updateStatus();
  render();
}

function screenToImage(cx, cy) {
  return { x: (cx - S.view.x) / S.view.scale, y: (cy - S.view.y) / S.view.scale };
}

/* ---------------------------------------------------------- mask 画布 */

function resetMask() {
  if (!S.img) return;
  const long = Math.max(S.img.width, S.img.height);
  S.maskScale = Math.min(1, MASK_MAX_SIDE / long);
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(S.img.width * S.maskScale));
  c.height = Math.max(1, Math.round(S.img.height * S.maskScale));
  S.mask = c;
  // 换图后原来的边缘代价图就不能用了（尺寸/内容都变了）
  S.edgeCost = null;
  S.selReqToken++;
  // 新画布是空的 —— 这里必须把 dirty 清掉。
  // 否则上一张图涂完直接开下一张，按 Enter 会拿这张空 mask 去修复，
  // 结果「什么都没涂也能点修复」，服务端还会白跑一次推理。
  S.maskDirty = false;
  resetSelectState();
  render();
}

function maskCtx() { return S.mask.getContext('2d'); }

function hasMaskPaint() {
  return S.maskDirty === true;
}

function clearMask() {
  if (!S.mask) return;
  S.selReqToken++;
  S.samPoints = [];
  S.samBaseMask = null;
  maskCtx().clearRect(0, 0, S.mask.width, S.mask.height);
  S.maskDirty = false;
  render();
}

/* ---------------------------------------------------------- 事件：绘制 */

function localXY(e) {
  const r = view.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

/**
 * 安全地捕获指针。
 * setPointerCapture 在「指针已经不活跃」时会抛 NotFoundError，
 * 而它挡在落笔之前 —— 一旦抛出去，这一笔就画不上了。
 * 捕获失败最多是鼠标移出窗口时丢事件，不影响作画，所以直接吞掉。
 */
function capturePointer(el, pointerId) {
  try { el.setPointerCapture(pointerId); } catch { /* 忽略 */ }
}

stage.addEventListener('pointerdown', (e) => {
  if (e.target.closest('#candidateBar, #empty')) return;
  if (!S.img || S.busy) return;

  const l = localXY(e);

  // 中键 / 空格 / 右键 -> 平移
  if (e.button === 1 || S.spaceDown || e.button === 2) {
    S.panning = true;
    stage.classList.add('panning');
    capturePointer(stage, e.pointerId);
    S.lastPos = l;
    return;
  }
  if (e.button !== 0) return;

  // 拖动对比分割线
  if (S.compare) {
    S.compareX = Math.min(1, Math.max(0, l.x / cssW));
    $('compareHandle').style.left = Math.round(S.compareX * cssW) + 'px';
    render();
    return;
  }

  // 正在预览 3 方案候选时允许缩放/平移/分屏对比，但不误画选区
  if (S.candidates) return;

  /* ---- 智能选区工具 ---- */
  if (S.tool === 'sam') {
    doSamClick(screenToImage(l.x, l.y), e.altKey ? 0 : 1, e.shiftKey);
    return;
  }
  if (S.tool === 'lasso') {
    const p = screenToImage(l.x, l.y);
    const cm = edgeMap();
    const c = toCM(p);
    const snapped = SEL.snapPoint(cm, c.x, c.y, snapRadiusCM(cm));
    const pt = fromCM(snapped.x, snapped.y);
    S.lassoAnchor = { x: snapped.x, y: snapped.y };
    S.lassoPts = [pt];
    S.lassoLive = [];
    S.lassoTip = pt;
    capturePointer(stage, e.pointerId);
    S.lassoing = true;
    render();
    return;
  }
  if (S.tool === 'shrink') {
    const p = screenToImage(l.x, l.y);
    S.boxStart = p;
    S.boxNow = p;
    capturePointer(stage, e.pointerId);
    S.boxing = true;
    render();
    return;
  }
  if (S.tool === 'wand') {
    // 魔棒：点一下就完事，不需要拖动
    doMagicWand(screenToImage(l.x, l.y));
    return;
  }

  S.painting = true;
  S.lastPos = l;
  capturePointer(stage, e.pointerId);
  paintDot(screenToImage(l.x, l.y));
  render();
});

stage.addEventListener('pointermove', (e) => {
  if (!S.panning && !S.painting && !S.lassoing && !S.boxing && e.target.closest('#candidateBar')) {
    if (S.cursor.inside) { S.cursor.inside = false; render(); }
    return;
  }
  const l = localXY(e);
  S.cursor = { x: l.x, y: l.y, inside: true };

  if (S.panning && S.lastPos) {
    S.view.x += l.x - S.lastPos.x;
    S.view.y += l.y - S.lastPos.y;
    S.lastPos = l;
    render();
    return;
  }

  if (S.painting) {
    const prev = S.lastPos ? screenToImage(S.lastPos.x, S.lastPos.y) : null;
    const cur = screenToImage(l.x, l.y);
    paintLine(prev, cur);
    S.lastPos = l;
    render();
    return;
  }

  /* ---- 磁性套索（Livewire）：沿边缘代价图实时寻路并按步提交锚点 ---- */
  if (S.lassoing && S.lassoPts.length) {
    const p = screenToImage(l.x, l.y);
    const cm = edgeMap();
    const c = toCM(p);
    const snapped = SEL.snapPoint(cm, c.x, c.y, snapRadiusCM(cm));
    const pt = fromCM(snapped.x, snapped.y);
    const anchor = S.lassoAnchor || toCM(S.lassoPts[S.lassoPts.length - 1]);
    const seg = SEL.findPath(cm, anchor.x, anchor.y, snapped.x, snapped.y);
    const segImg = seg.map((q) => fromCM(q.x, q.y));

    if (Math.hypot(snapped.x - anchor.x, snapped.y - anchor.y) >= 14) {
      for (let i = 1; i < segImg.length; i++) S.lassoPts.push(segImg[i]);
      S.lassoAnchor = { x: snapped.x, y: snapped.y };
      S.lassoLive = [];
    } else {
      S.lassoLive = segImg;
    }
    S.lassoTip = pt;
    render();
    return;
  }

  /* ---- 粗框：记录当前角点 ---- */
  if (S.boxing && S.boxStart) {
    S.boxNow = screenToImage(l.x, l.y);
    render();
    return;
  }

  if (S.img) render();
});

function endInteract(e) {
  if (S.painting) S.painting = false;
  if (S.panning) {
    S.panning = false;
    stage.classList.remove('panning');
  }

  /* ---- 套索收尾：提交末段 Livewire 并沿边闭合填充 ---- */
  if (S.lassoing) {
    S.lassoing = false;
    if (S.lassoLive && S.lassoLive.length > 1) {
      for (let i = 1; i < S.lassoLive.length; i++) S.lassoPts.push(S.lassoLive[i]);
    }
    if (S.lassoPts.length >= 3) {
      const cm = edgeMap();
      const firstCM = toCM(S.lassoPts[0]);
      const lastCM = toCM(S.lassoPts[S.lassoPts.length - 1]);
      const gap = Math.hypot(firstCM.x - lastCM.x, firstCM.y - lastCM.y);
      if (gap >= 4 && gap <= 180) {
        const closeSeg = SEL.findPath(cm, lastCM.x, lastCM.y, firstCM.x, firstCM.y);
        for (let i = 1; i < closeSeg.length - 1; i++) {
          S.lassoPts.push(fromCM(closeSeg[i].x, closeSeg[i].y));
        }
      }
      fillPolygon(S.lassoPts);
    }
    resetSelectState();
    render();
  }

  /* ---- 粗框收尾：收缩到物体 ---- */
  if (S.boxing) {
    S.boxing = false;
    if (S.boxStart && S.boxNow) {
      doShrink(S.boxStart, S.boxNow);
    }
    resetSelectState();
    render();
  }

  S.lastPos = null;
  try { stage.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
}
stage.addEventListener('pointerup', endInteract);
stage.addEventListener('pointercancel', endInteract);
stage.addEventListener('pointerleave', () => { S.cursor.inside = false; render(); });
stage.addEventListener('contextmenu', (e) => e.preventDefault());

/* ---------------------------------------------------------- 选区操作实现 */

/** 将后端返回的抗锯齿琥珀色 RGBA PNG 叠加绘制到 S.mask（零锯齿、GPU 加速） */
async function drawMaskBlob(blob, token) {
  const bmp = await createImageBitmap(blob);
  try {
    if (token !== S.selReqToken || !S.mask) return false;
    const ctx = maskCtx();
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, S.mask.width, S.mask.height);
    ctx.restore();
    S.maskDirty = true;
    render();
    return true;
  } finally {
    bmp.close();
  }
}

/** 复制当前 mask 作为快照（供 SAM 2.1 多点细化与 Esc 撤销使用） */
function snapshotMask() {
  if (!S.mask) return null;
  const c = document.createElement('canvas');
  c.width = S.mask.width;
  c.height = S.mask.height;
  c.getContext('2d').drawImage(S.mask, 0, 0);
  return c;
}

/** 取消当前 SAM 点选组，恢复点选前的 mask 状态 */
function cancelSamSession() {
  if (!S.samPoints.length) return;
  S.selReqToken++;
  if (S.mask && S.samBaseMask) {
    const ctx = maskCtx();
    ctx.clearRect(0, 0, S.mask.width, S.mask.height);
    ctx.drawImage(S.samBaseMask, 0, 0);
  }
  S.samPoints = [];
  S.samBaseMask = null;
  render();
}

/** AI 点选（SAM 2.1）：正点 (+1) / Alt 负点 (0) / Shift 新建独立物体 */
async function doSamClick(p, label, startNew) {
  if (!S.mask || !S.session) return;
  if (p.x < 0 || p.y < 0 || p.x > S.img.width || p.y > S.img.height) return;

  if (startNew || S.samPoints.length === 0) {
    S.samBaseMask = snapshotMask();
    S.samPoints = [];
  }
  S.samPoints.push({ x: p.x, y: p.y, label });
  render();

  const token = ++S.selReqToken;
  try {
    const r = await fetch(`/api/session/${S.session.id}/select/points`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        points: S.samPoints.map((q) => [q.x, q.y]),
        labels: S.samPoints.map((q) => q.label),
        mask_w: S.mask.width,
        mask_h: S.mask.height,
      }),
    });
    if (!r.ok) {
      let msg = `AI 点选失败 HTTP ${r.status}`;
      try { const j = await r.json(); msg = j.detail || j.error || msg; } catch { /* ignore */ }
      if (r.status === 503 && S.samStatus && S.samStatus.supported && !S.samStatus.downloading) {
        api('/api/sam2/download', { method: 'POST' }).catch(() => {});
        toast('正在后台下载 SAM 2.1 模型（~156 MB），稍后再点即可', 'ok');
      } else {
        toast(msg, 'err');
      }
      S.samPoints.pop();
      render();
      return;
    }
    const bmp = await createImageBitmap(await r.blob());
    try {
      if (token !== S.selReqToken || !S.mask) return;
      const ctx = maskCtx();
      ctx.save();
      ctx.clearRect(0, 0, S.mask.width, S.mask.height);
      if (S.samBaseMask) ctx.drawImage(S.samBaseMask, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bmp, 0, 0, S.mask.width, S.mask.height);
      ctx.restore();
      S.maskDirty = true;
      render();
    } finally {
      bmp.close();
    }
  } catch (e) {
    toast(String(e.message || e), 'err');
  }
}

/** 粗框收缩：优先走后端 SAM 2.1 / MBD + Lab GrabCut，异常时回退到修复后的前端算法 */
async function doShrink(a, b) {
  const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x);
  const y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
  if (x1 - x0 < 4 || y1 - y0 < 4 || !S.mask) return;

  const token = ++S.selReqToken;
  if (S.session) {
    try {
      const r = await fetch(`/api/session/${S.session.id}/select/box`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          x0, y0, x1, y1,
          use_sam: S.useSam,
          mask_w: S.mask.width,
          mask_h: S.mask.height,
        }),
      });
      if (r.ok) {
        await drawMaskBlob(await r.blob(), token);
        return;
      }
    } catch { /* 回退前端离线算法 */ }
  }

  if (token !== S.selReqToken) return;
  const cm = edgeMap();
  const k = cm.scale / S.maskScale;
  const rect = { x0: x0 * k, y0: y0 * k, x1: x1 * k, y1: y1 * k };
  const res = SEL.shrinkToObject(cm, rect);
  if (res && res.inside) {
    fillInsideMap(res, { x: res.x0, y: res.y0 }, k);
    render();
  }
}

/** 魔棒：优先走后端 CIE Lab 感知色差 ΔE 连通域，异常时回退到 3 通道 RGB 魔棒 */
async function doMagicWand(p) {
  if (!S.mask) return;
  const token = ++S.selReqToken;
  if (S.session) {
    try {
      const r = await fetch(`/api/session/${S.session.id}/select/wand`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          x: p.x,
          y: p.y,
          tolerance: S.selTolerance,
          mask_w: S.mask.width,
          mask_h: S.mask.height,
        }),
      });
      if (r.ok) {
        await drawMaskBlob(await r.blob(), token);
        return;
      }
    } catch { /* 回退前端离线算法 */ }
  }

  if (token !== S.selReqToken) return;
  const cm = edgeMap();
  const k = cm.scale / S.maskScale;
  const x = Math.round(p.x * k), y = Math.round(p.y * k);
  const res = SEL.magicWand(cm, x, y, S.selTolerance);
  if (res) {
    fillInsideMap(res, null, k);
    render();
  }
}

function applyBrush(ctx) {
  const w = Math.max(1, S.brush.size * S.maskScale);
  ctx.lineWidth = w;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = ACCENT;
  ctx.fillStyle = ACCENT;
  ctx.globalCompositeOperation = S.brush.mode === 'eraser' ? 'destination-out' : 'source-over';
  // 用阴影模拟软边
  const soft = (100 - S.brush.hardness) / 100;
  ctx.shadowBlur = soft * w * 0.45;
  ctx.shadowColor = ACCENT;
}

function paintDot(p) {
  if (!S.mask) return;
  const ctx = maskCtx();
  const mx = p.x * S.maskScale, my = p.y * S.maskScale;
  applyBrush(ctx);
  const r = Math.max(0.6, (S.brush.size * S.maskScale) / 2);
  ctx.beginPath();
  ctx.arc(mx, my, r * 0.92, 0, Math.PI * 2);
  ctx.fill();
  S.maskDirty = true;
}

function paintLine(from, to) {
  if (!S.mask) return;
  const ctx = maskCtx();
  applyBrush(ctx);
  const a = from || to;
  ctx.beginPath();
  ctx.moveTo(a.x * S.maskScale, a.y * S.maskScale);
  ctx.lineTo(to.x * S.maskScale, to.y * S.maskScale);
  ctx.stroke();
  S.maskDirty = true;
}

/* ---------------------------------------------------------- 智能选区 */

/**
 * 取边缘代价图（懒构建）。
 * 换图 / 换尺寸都会清掉，所以这里判空即可。
 * 构建要跑 Sobel，大图约 100~300ms，所以放在第一次用到时才做。
 */
function edgeMap() {
  if (!S.edgeCost && S.img) {
    S.edgeCost = SEL.buildCost(S.img, S.maskScale);
  }
  return S.edgeCost;
}

/** 图像坐标 -> 边缘代价图坐标 */
function toCM(p) {
  const cm = edgeMap();
  return { x: p.x * cm.scale / S.maskScale, y: p.y * cm.scale / S.maskScale };
}
/** 边缘代价图坐标 -> 图像坐标 */
function fromCM(x, y) {
  const cm = edgeMap();
  return { x: x / cm.scale * S.maskScale, y: y / cm.scale * S.maskScale };
}
/** 把用户设置的屏幕像素吸附半径按当前缩放换算到代价图坐标，放大时不再乱跳 */
function snapRadiusCM(cm) {
  const imgToCM = cm.scale / S.maskScale;
  return Math.max(2, Math.min(48, Math.round((S.selSnapRadius / Math.max(0.05, S.view.scale)) * imgToCM)));
}

/** 把一条闭合路径画进 mask（图像坐标数组） */
function fillPolygon(pts) {
  if (!S.mask || pts.length < 3) return;
  const ctx = maskCtx();
  ctx.save();
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = ACCENT;
  ctx.beginPath();
  ctx.moveTo(pts[0].x * S.maskScale, pts[0].y * S.maskScale);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(pts[i].x * S.maskScale, pts[i].y * S.maskScale);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
  S.maskDirty = true;
}

/** 把一张「二值 inside 图」放大填进 mask（用于粗框收缩 / 魔棒） */
function fillInsideMap(res, origin, cmScale) {
  if (!S.mask || !res) return;
  const ctx = maskCtx();
  ctx.save();
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = ACCENT;

  // 代价图坐标系 -> mask 坐标系
  // res.w/res.h 是整个代价图的尺寸；origin 是子区域的左上角（仅在 shrink 时有意义）
  const ox = origin ? origin.x : 0;
  const oy = origin ? origin.y : 0;
  const gridW = origin ? res.cw : res.w;
  const gridH = origin ? res.ch : res.h;
  const arr = res.inside;

  // 直接按像素往 mask 上画方块太慢（900² = 81 万次），
  // 改成「按行合并连续段」再一次性填充，快几十倍。
  const sx = S.maskScale / cmScale;   // 一个网格单元对应多少 mask 像素
  for (let y = 0; y < gridH; y++) {
    let runStart = -1;
    for (let x = 0; x <= gridW; x++) {
      const on = x < gridW && arr[y * gridW + x];
      if (on && runStart < 0) runStart = x;
      if (!on && runStart >= 0) {
        const mx = (ox + runStart) * sx;
        const my = (oy + y) * sx;
        ctx.fillRect(mx, my, (x - runStart) * sx + 1, sx + 1);
        runStart = -1;
      }
    }
  }
  ctx.restore();
  S.maskDirty = true;
}

/** 清掉当前选区工具的半成品状态 */
function resetSelectState() {
  S.lassoPts = [];
  S.lassoAnchor = null;
  S.lassoLive = [];
  S.lassoTip = null;
  S.boxStart = null;
  S.boxNow = null;
  S.lassoing = false;
  S.boxing = false;
  S.samPoints = [];
  S.samBaseMask = null;
}

/* 滚轮缩放 */
stage.addEventListener('wheel', (e) => {
  if (!S.img) return;
  e.preventDefault();
  const l = localXY(e);
  zoomAt(l.x, l.y, e.deltaY < 0 ? 1.12 : 1 / 1.12);
}, { passive: false });

/* ---------------------------------------------------------- 选片（列表 + 大图预览） */

const fileModal = $('modalFiles');
const fileListEl = $('fileList');
const modalSplit = $('modalSplit');
let curDir = '';
let files = [];            // 当前目录的图片
let lastListing = null;    // 最近一次目录列表
let rowEls = [];           // 当前所有格子（按 DOM 顺序），键盘导航用
let selRow = -1;           // 固定选中的格子下标（只由点击或方向键改变，鼠标划过绝不抢占）
let previewToken = 0;      // 防止慢图回包把当前预览盖掉
let listToken = 0;         // 防止快速切换目录时旧请求回包覆盖新目录
let thumbObserver = null;

function normPath(p) {
  return String(p || '').replace(/[\\/]+$/, '').toLowerCase();
}

function parentDirOf(p) {
  const s = String(p || '').trim().replace(/[\\/]+$/, '');
  const idx = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  if (idx < 0) return '';
  if (idx === 2 && s[1] === ':') return s.slice(0, 3);  // "D:\foo" -> "D:\"
  return s.slice(0, idx) || '';
}

function syncRootChips() {
  const cur = normPath(curDir);
  document.querySelectorAll('#roots .root-chip').forEach((b) => {
    b.classList.toggle('on', !!cur && normPath(b.dataset.path) === cur);
  });
}

function syncOpenAction() {
  const el = (selRow >= 0 && selRow < rowEls.length) ? rowEls[selRow] : null;
  const isFile = !!(el && el._fileIdx >= 0);
  const isDir = !!(el && el._fileIdx < 0 && el.dataset.path);
  const btn = $('btnOpenSelected');
  if (btn) {
    btn.disabled = !(isFile || isDir);
    btn.textContent = isDir ? '进入文件夹' : '打开这张';
  }
  const headBtn = $('btnOpenHead');
  if (headBtn) {
    const noPreview = modalSplit.classList.contains('no-preview');
    headBtn.hidden = !noPreview;
    headBtn.disabled = !(isFile || isDir);
    headBtn.textContent = isDir ? '进入选中文件夹' : '打开这张';
  }
}

function openSelected() {
  if (selRow < 0 || selRow >= rowEls.length) return;
  const el = rowEls[selRow];
  if (el._fileIdx >= 0 && files[el._fileIdx]) {
    openPath(files[el._fileIdx].path);
  } else if (el.dataset.path) {
    listDir(el.dataset.path);
  }
}

function closeFileModal() {
  fileModal.hidden = true;
  previewToken++;
  listToken++;
  if (thumbObserver) {
    thumbObserver.disconnect();
    thumbObserver = null;
  }
}

async function openFileModal() {
  if (!$('loading').hidden) return;
  fileModal.hidden = false;
  if (!$('roots').children.length) {
    try {
      const j = await api('/api/fs/roots');
      $('roots').innerHTML = '';
      j.items.forEach((it) => {
        const b = document.createElement('button');
        b.className = 'root-chip';
        b.textContent = it.name;
        b.title = it.path;
        b.dataset.path = it.path;
        b.onclick = () => listDir(it.path);
        $('roots').appendChild(b);
      });
    } catch (e) { toast(String(e.message), 'err'); }
  }
  await listDir(curDir || null);
  fileListEl.focus();
}

function setPvHint(title, lines) {
  const hint = $('pvHint');
  hint.hidden = false;
  hint.textContent = '';
  const big = document.createElement('div');
  big.className = 'pv-hint-big';
  big.textContent = title;
  const sub = document.createElement('div');
  (Array.isArray(lines) ? lines : [lines]).forEach((line, idx) => {
    if (idx > 0) sub.appendChild(document.createElement('br'));
    sub.appendChild(document.createTextNode(line));
  });
  hint.append(big, sub);
}

function resetPreview(title, desc) {
  previewToken++;
  $('pvImg').hidden = true;
  $('pvImg').removeAttribute('src');
  $('pvMeta').hidden = true;
  setPvHint(
    title || '单击左侧缩略图选中',
    desc || ['选中后会固定在右侧预览大图', '双击图片或点右下角「打开这张」即可开始修复'],
  );
  document.querySelector('.modal-preview').classList.remove('busy');
  syncOpenAction();
}

async function listDir(path) {
  const tok = ++listToken;
  const hadListing = !!lastListing;
  if (!hadListing) {
    fileListEl.innerHTML = '<div class="empty-note">读取中…</div>';
  }
  try {
    let target = (path || '').trim().replace(/^["']|["']$/g, '');
    if (!target) {
      const roots = await api('/api/fs/roots');
      if (tok !== listToken) return;
      const pic = roots.items.find((i) => i.name === '图片') || roots.items[0];
      target = pic.path;
    }
    const j = await api(`/api/fs/list?path=${encodeURIComponent(target)}`);
    if (tok !== listToken) return;
    curDir = j.path;
    $('pathInput').value = j.path;
    $('btnUp').disabled = !j.parent;
    lastListing = j;
    selRow = -1;
    resetPreview();
    renderRows();
    syncRootChips();

    // 优先选中用户粘贴定位的指定文件；否则选中第一张真正的图片（不再硬编码下标 1）
    let initPos = -1;
    if (j.focus_path) {
      const fp = normPath(j.focus_path);
      initPos = rowEls.findIndex((r) => r._fileIdx >= 0 && normPath(r.dataset.path) === fp);
    }
    if (initPos < 0) {
      initPos = rowEls.findIndex((r) => r._fileIdx >= 0);
    }
    if (initPos >= 0) {
      selectRow(initPos, !!j.focus_path);
    } else if (j.dirs.length) {
      resetPreview('这个目录里没有图片', `有 ${j.dirs.length} 个子文件夹，单击左侧文件夹进入`);
    } else {
      resetPreview('空目录', '这里没有子文件夹或支持的图片文件');
    }
    if (j.truncated) {
      toast('目录图片超过 2000 张，仅显示前 2000 张', 'ok');
    }
    if (document.activeElement === $('pathInput')) {
      fileListEl.focus();
    }
  } catch (e) {
    if (tok !== listToken) return;
    toast(`无法打开目录：${e.message}`, 'err');
    if (curDir) $('pathInput').value = curDir;
    if (!hadListing) {
      files = [];
      rowEls = [];
      selRow = -1;
      fileListEl.className = 'modal-list';
      fileListEl.textContent = '';
      const note = document.createElement('div');
      note.className = 'empty-note';
      note.textContent = `读取失败：${e.message}`;
      fileListEl.appendChild(note);
      $('btnUp').disabled = !parentDirOf(curDir);
      resetPreview('读取目录失败', '请检查路径或点击上方快捷目录');
    }
  }
}

/** 重建整个缩略图网格 */
function renderRows() {
  const L = lastListing;
  if (!L) return;
  const body = fileListEl;
  body.className = 'modal-list';
  body.innerHTML = '';
  body.scrollTop = 0;
  rowEls = [];

  if (L.parent) body.appendChild(makeRow({ kind: 'up', name: '上级目录', path: L.parent }));
  L.dirs.forEach((d) => body.appendChild(makeRow({ kind: 'dir', name: d.name, path: d.path })));

  files = L.images;
  files.forEach((f, i) => body.appendChild(makeRow({ kind: 'file', idx: i, ...f })));

  if (!L.dirs.length && !files.length) {
    body.innerHTML = '<div class="empty-note">这个目录里没有子目录或图片</div>';
  }
  watchThumbs();
}

function togglePreview() {
  const hidden = modalSplit.classList.toggle('no-preview');
  const btn = $('btnTogglePreview');
  btn.textContent = hidden ? '显示大图' : '隐藏大图';
  btn.classList.toggle('on', !hidden);
  syncOpenAction();
}

function fmtSize(n) {
  if (n == null) return '';
  if (n > 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n > 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}

function makeRow(info) {
  const el = document.createElement('div');
  el.className = 'row-item' + (info.kind !== 'file' ? ' dir' : ' file');
  el.dataset.path = info.path;
  el.dataset.kind = info.kind;
  el.dataset.name = info.name;
  if (info.kind === 'file') el.dataset.idx = String(info.idx);
  el._fileIdx = info.kind === 'file' ? info.idx : -1;

  let lead;
  if (info.kind === 'file') {
    lead = document.createElement('img');
    lead.className = 'row-thumb ph';     // ph = 占位，加载完去掉
    lead.alt = '';
    lead.decoding = 'async';
    lead.dataset.thumb = info.path;
  } else {
    lead = document.createElement('div');
    lead.className = 'row-ico';
    lead.textContent = info.kind === 'up' ? '↑' : '📁';
  }

  const bodyEl = document.createElement('div');
  bodyEl.className = 'row-body';
  const nameEl = document.createElement('div');
  nameEl.className = 'rn';
  nameEl.textContent = info.name;
  const subEl = document.createElement('div');
  subEl.className = 'rs';
  subEl.textContent = info.kind === 'file'
    ? `${info.width || '?'}×${info.height || '?'} · ${fmtSize(info.size)}`
    : (info.kind === 'dir' ? '文件夹' : '返回上一级');
  bodyEl.append(nameEl, subEl);
  el.append(lead, bodyEl);

  rowEls.push(el);

  if (info.kind === 'file') {
    // 只有明确单击才会切换固定选中；鼠标划过不再抢走选区
    el.addEventListener('click', () => selectRow(rowEls.indexOf(el), false));
    el.addEventListener('dblclick', () => openPath(info.path));
  } else {
    el.addEventListener('click', () => listDir(info.path));
  }
  return el;
}

/** 固定选中第 pos 格：图片格联动右侧大图，文件夹格显示进入提示 */
function selectRow(pos, scroll = true) {
  if (pos < 0 || pos >= rowEls.length) return;
  selRow = pos;
  const el = rowEls[pos];
  rowEls.forEach((r) => r.classList.remove('sel'));
  el.classList.add('sel');
  if (scroll) el.scrollIntoView({ block: 'nearest' });

  if (el._fileIdx >= 0 && files[el._fileIdx]) {
    showPreview(files[el._fileIdx]);
  } else {
    previewToken++;
    $('pvImg').hidden = true;
    $('pvImg').removeAttribute('src');
    document.querySelector('.modal-preview').classList.remove('busy');
    const isUp = el.dataset.kind === 'up';
    setPvHint(
      isUp ? '↑ 上级目录' : `📁 ${el.dataset.name || '文件夹'}`,
      '按 Enter 或点击右下角按钮即可进入',
    );
    $('pvMeta').hidden = false;
    $('pvName').textContent = el.dataset.name || '';
    $('pvDim').textContent = el.dataset.path || '';
  }
  syncOpenAction();
}

function showPreview(f) {
  const token = ++previewToken;
  const pane = document.querySelector('.modal-preview');
  const img = $('pvImg');

  $('pvMeta').hidden = false;
  $('pvName').textContent = f.name;
  $('pvDim').textContent = `${f.width || '?'} × ${f.height || '?'} px · ${fmtSize(f.size)}`;
  $('pvHint').hidden = true;
  pane.classList.add('busy');

  // 先离屏加载，加载完再换上去 —— 否则切图时会先白一下再出图
  const tmp = new Image();
  tmp.onload = () => {
    if (token !== previewToken) return;
    img.src = tmp.src;
    img.hidden = false;
    pane.classList.remove('busy');
  };
  tmp.onerror = () => {
    if (token !== previewToken) return;
    pane.classList.remove('busy');
    img.hidden = true;
    setPvHint('这张预览不出来', '格式不支持或文件损坏，不过多半还是能修的');
  };
  tmp.src = `/api/fs/preview?path=${encodeURIComponent(f.path)}&max_side=1800`;
}

/** 列表缩略图懒加载：只请求滚动到可见范围的那些 */
function watchThumbs() {
  const imgs = fileListEl.querySelectorAll('img.row-thumb[data-thumb]');
  const load = (img) => {
    img.onload = () => img.classList.remove('ph');
    img.onerror = () => img.classList.remove('ph');
    img.src = `/api/fs/thumb?path=${encodeURIComponent(img.dataset.thumb)}&size=240`;
  };
  if (!('IntersectionObserver' in window)) {
    imgs.forEach(load);
    return;
  }
  if (thumbObserver) thumbObserver.disconnect();
  thumbObserver = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      if (!en.isIntersecting) return;
      thumbObserver.unobserve(en.target);
      load(en.target);
    });
  }, { root: fileListEl, rootMargin: '400px 0px' });
  imgs.forEach((i) => thumbObserver.observe(i));
}

/** 网格每行有几个格子，用来算上下移动的步长 */
function gridColumns() {
  if (!rowEls.length) return 1;
  const top0 = rowEls[0].offsetTop;
  let n = 0;
  for (const r of rowEls) {
    if (r.offsetTop === top0) n++;
    else break;
  }
  return Math.max(1, n);
}

/** 弹窗打开时接管方向键、回车、退格和 Esc */
function handleModalKey(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeFileModal();
    return true;
  }
  // 正在地址栏里编辑路径时，不要抢方向键 / 退格 / 回车
  if (e.target === $('pathInput')) return false;

  if (e.key === 'Backspace') {
    const up = (lastListing && lastListing.parent) || parentDirOf(curDir);
    if (up) {
      e.preventDefault();
      listDir(up);
      return true;
    }
    return false;
  }

  if (!rowEls.length) return false;

  const cols = gridColumns();
  const key = e.key;
  if (['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(key)) {
    e.preventDefault();
    const step = key === 'ArrowDown' ? cols
               : key === 'ArrowUp' ? -cols
               : key === 'ArrowRight' ? 1 : -1;
    const start = selRow < 0 ? (step > 0 ? -1 : rowEls.length) : selRow;
    selectRow(Math.max(0, Math.min(rowEls.length - 1, start + step)));
    return true;
  }

  if (key === 'Enter' && selRow >= 0) {
    e.preventDefault();
    openSelected();
    return true;
  }
  return false;
}

async function openPath(path) {
  const dir = parentDirOf(path);
  if (dir) curDir = dir;
  closeFileModal();
  loading(true, '打开中…');
  try {
    const j = await api('/api/session/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    await adoptSession(j.session);
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    loading(false);
  }
}

async function uploadFile(file) {
  loading(true, '读取中…');
  try {
    const fd = new FormData();
    fd.append('file', file, file.name);
    const j = await api('/api/session/upload', { method: 'POST', body: fd });
    await adoptSession(j.session);
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    loading(false);
  }
}

async function adoptSession(s) {
  clearCandidatePreview(false);
  S.session = s;
  if (S.orig) S.orig.close();
  if (S.prev && S.prev !== S.orig) S.prev.close();
  S.img = null; S.prev = null;

  S.orig = await loadBitmap(`/api/session/${s.id}/original`);
  S.img = await loadBitmap(`/api/session/${s.id}/image`);
  resetMask();
  // 笔刷按图片尺寸自适应：大图缩着看的时候，60px 的笔刷在屏幕上只有几个像素，
  // 根本没法涂。取长边约 2.5%，夹在 24~600 之间。
  const autoSize = Math.min(600, Math.max(24, Math.round(Math.max(s.width, s.height) * 0.025)));
  setBrushSize(autoSize);

  $('empty').hidden = true;
  $('actionbar').hidden = false;
  $('fname').textContent = s.name;
  $('fsep').hidden = false;
  $('fdim').textContent = `${s.width} × ${s.height} px`;
  $('stTime').textContent = '—';
  $('radAlongside').disabled = !s.source_path;
  fitToWindow();
  syncButtons();
  $('stage').classList.add('ready');
}

/* ---------------------------------------------------------- 修复 & 3 方案候选 */

function syncRunLabels() {
  const txt = S.multiVariant ? '生成 3 方案' : (S.prompt.trim() ? '生成替换' : '修复');
  const l1 = $('btnRunLabel');
  if (l1) l1.textContent = txt;
  const l2 = $('btnPsRun') ? $('btnPsRun').querySelector('.go-label') : null;
  if (l2) l2.textContent = S.multiVariant ? '生成 3 方案' : (S.prompt.trim() ? '执行文本修改' : '执行修复');
  if ($('btnMultiQuick')) $('btnMultiQuick').classList.toggle('on', S.multiVariant);
  if ($('chkMultiVariant')) $('chkMultiVariant').checked = S.multiVariant;
}

function clearCandidatePreview(restoreBase = true) {
  const c = S.candidates;
  if (!c) return;
  if (restoreBase && c.baseImg) {
    S.img = c.baseImg;
  }
  if (Array.isArray(c.variants)) {
    c.variants.forEach((v) => {
      if (v.bmp && v.bmp !== S.img && v.bmp !== S.prev && v.bmp !== S.orig) {
        try { v.bmp.close(); } catch { /* ignore */ }
      }
    });
  }
  S.candidates = null;
  if ($('candidateBar')) $('candidateBar').hidden = true;
  if ($('candList')) $('candList').textContent = '';
  render();
}

function selectCandidate(idx) {
  const c = S.candidates;
  if (!c || !c.variants[idx]) return;
  c.activeIdx = idx;
  const chosen = c.variants[idx];
  if (chosen.bmp) {
    S.img = chosen.bmp;
  }
  document.querySelectorAll('#candList .cand-card').forEach((card, i) => {
    card.classList.toggle('active', i === idx);
    card.setAttribute('aria-checked', i === idx ? 'true' : 'false');
  });
  $('stTime').textContent = `${chosen.label} · ${chosen.elapsed}s`;
  render();
}

async function commitActiveCandidate() {
  const c = S.candidates;
  if (!c || !S.session || S.busy) return false;
  S.busy = true;
  loading(true, '正在采用选中方案…');
  try {
    const idx = c.activeIdx;
    const j = await api(`/api/session/${S.session.id}/candidate/${encodeURIComponent(c.batchId)}/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ index: idx }),
    });
    const prevBase = c.baseImg;
    const winningBmp = c.variants[idx] && c.variants[idx].bmp;
    if (S.prev && S.prev !== S.orig && S.prev !== prevBase) S.prev.close();
    S.prev = prevBase;
    S.img = winningBmp || await loadBitmap(`/api/session/${S.session.id}/image`);
    // 清理未选中的临时位图
    c.variants.forEach((v, i) => {
      if (i !== idx && v.bmp && v.bmp !== S.img) {
        try { v.bmp.close(); } catch { /* ignore */ }
      }
    });
    S.candidates = null;
    if ($('candidateBar')) $('candidateBar').hidden = true;
    if ($('candList')) $('candList').textContent = '';
    S.edgeCost = null;
    if (S.autoClear) clearMask();
    S.session = j.session;
    syncButtons();
    render();
    toast(`已采用方案 ${idx + 1}`, 'ok');
    return true;
  } catch (e) {
    toast(e.message, 'err');
    return false;
  } finally {
    S.busy = false;
    loading(false);
  }
}

async function discardCandidates() {
  const c = S.candidates;
  if (!c) return;
  const bid = c.batchId;
  clearCandidatePreview(true);
  if (S.session) {
    api(`/api/session/${S.session.id}/candidate/${encodeURIComponent(bid)}/discard`, { method: 'POST' }).catch(() => {});
  }
  toast('已放弃候选方案，保留当前选区');
}

function renderCandidateBar() {
  const c = S.candidates;
  const bar = $('candidateBar');
  const list = $('candList');
  if (!c || !bar || !list) return;
  list.textContent = '';
  c.variants.forEach((v, i) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'cand-card' + (i === c.activeIdx ? ' active' : '');
    card.setAttribute('role', 'radio');
    card.setAttribute('aria-checked', i === c.activeIdx ? 'true' : 'false');
    card.title = `按 ${i + 1} 键预览 ${v.label}`;

    const tw = document.createElement('div');
    tw.className = 'cand-thumb-wrap';
    const img = document.createElement('img');
    img.src = `${v.thumb_url}&_t=${Date.now()}`;
    img.alt = v.label;
    const badge = document.createElement('span');
    badge.className = 'cand-idx';
    badge.textContent = String(i + 1);
    tw.append(img, badge);

    const meta = document.createElement('div');
    meta.className = 'cand-meta';
    const lbl = document.createElement('span');
    lbl.textContent = v.label;
    const tm = document.createElement('span');
    tm.className = 'cm-t';
    tm.textContent = `${v.elapsed}s`;
    meta.append(lbl, tm);

    card.append(tw, meta);
    card.onclick = () => selectCandidate(i);
    list.appendChild(card);
  });
  bar.hidden = false;
}

async function runInpaint(rerollSeed = false) {
  if (!S.session || S.busy) return;
  // 若当前正在挑 3 方案且按 Enter 触发非重抽，则直接采用当前选中的方案
  if (S.candidates && !rerollSeed) {
    await commitActiveCandidate();
    return;
  }
  if (!hasMaskPaint()) {
    toast('先用画笔或智能选区圈出目标区域', 'err');
    return;
  }
  const prevCand = S.candidates;
  if (prevCand) {
    clearCandidatePreview(true);
  }
  S.busy = true;
  S.samPoints = [];
  S.samBaseMask = null;

  const promptText = String(S.prompt || '').trim();
  const isMulti = !!S.multiVariant;
  let method = S.useCv2 ? 'cv2' : (S.method || 'lama');
  if ((promptText || isMulti) && method === 'cv2') method = 'powerpaint';

  // 若需要 PowerPaint 但尚未下载，给出清晰引导并自动触发下载
  const needsPP = isMulti || !!promptText || method === 'powerpaint' || method === 'powerpaint_pure';
  if (needsPP && S.ppStatus && S.ppStatus.supported && !S.ppStatus.downloaded && !S.ppStatus.downloading) {
    api('/api/powerpaint/download', { method: 'POST' }).catch(() => {});
  }

  const label = isMulti
    ? (promptText ? '正在生成 3 套文本修改方案…' : '正在生成 3 套候选方案…')
    : promptText
      ? '正在执行文本修改（PowerPaint）…'
      : method === 'cv2' ? '正在修复（OpenCV）…'
      : method === 'powerpaint' ? '正在精修（LaMa + PowerPaint 混合）…'
      : method === 'powerpaint_pure' ? '正在重构（PowerPaint 纯扩散）…'
      : '正在修复（LaMa）…';
  loading(true, label);

  if (rerollSeed) {
    S.seedSeq = Math.floor(Math.random() * 900000) + 100;
  } else if (promptText) {
    S.seedSeq = (S.seedSeq || 42);
  }

  try {
    const blob = await new Promise((res) => S.mask.toBlob(res, 'image/png'));
    const fd = new FormData();
    fd.append('mask', blob, 'mask.png');
    fd.append('expand', String(S.expand));
    fd.append('max_side', String(S.maxSide));
    fd.append('feather', '1.6');
    fd.append('method', method);
    fd.append('tile', S.tile ? 'true' : 'false');
    fd.append('grain', String(S.grain));
    fd.append('prompt', promptText);
    fd.append('shape_guided', S.shapeGuided ? 'true' : 'false');
    fd.append('seed', String(S.seedSeq));
    fd.append('num_variants', isMulti ? '3' : '1');

    const j = await api(`/api/session/${S.session.id}/inpaint`, { method: 'POST', body: fd });

    if (j.mode === 'candidates' && Array.isArray(j.variants) && j.variants.length) {
      const baseImg = S.img;
      const bmps = await Promise.all(j.variants.map((v) => loadBitmap(v.url)));
      const variants = j.variants.map((v, i) => ({ ...v, bmp: bmps[i] }));
      S.candidates = {
        batchId: j.batch_id,
        variants,
        activeIdx: 0,
        baseImg,
      };
      if (S.prev && S.prev !== S.orig && S.prev !== baseImg) S.prev.close();
      S.prev = baseImg;
      renderCandidateBar();
      selectCandidate(0);
      toast(`已生成 ${variants.length} 套方案：按 1/2/3 切换，Enter 采用，Esc 放弃`, 'ok');
    } else {
      if (S.prev && S.prev !== S.orig) S.prev.close();
      S.prev = S.img;
      S.img = await loadBitmap(`/api/session/${S.session.id}/image`);
      S.edgeCost = null;

      if (S.autoClear) clearMask(); else render();
      S.session = j.session;
      $('stTime').textContent = `${j.elapsed} s`;
      syncButtons();
      render();
    }
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    S.busy = false;
    loading(false);
  }
}

async function doAction(action) {
  if (!S.session || S.busy) return;
  if (S.candidates) clearCandidatePreview(true);
  S.busy = true;
  try {
    const j = await api(`/api/session/${S.session.id}/${action}`, { method: 'POST' });
    if (action === 'undo' || action === 'redo') {
      if (S.prev && S.prev !== S.orig) S.prev.close();
      S.prev = S.img;
      S.img = await loadBitmap(`/api/session/${S.session.id}/image`);
      S.edgeCost = null;
      clearMask();
    } else if (action === 'reset') {
      if (S.prev && S.prev !== S.orig) S.prev.close();
      S.img = await loadBitmap(`/api/session/${S.session.id}/image`);
      S.prev = null;
      S.edgeCost = null;
      clearMask();
      $('stTime').textContent = '—';
    }
    S.session = j.session;
    syncButtons();
    render();
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    S.busy = false;
  }
}

function syncButtons() {
  const has = !!S.session;
  $('btnSave').disabled = !has;
  const st = S.session;
  $('btnUndo').disabled = !has || !st.can_undo;
  $('btnRedo').disabled = !has || !st.can_redo;
  $('btnReset').disabled = !has || st.cursor === 0;
  $('btnRun').disabled = !has;
  if ($('btnPsRun')) $('btnPsRun').disabled = !has;
  if (S.psJob) renderPsHistory();
}

/* ---------------------------------------------------------- 保存 */

async function doSave() {
  if (!S.session) return;
  const target = document.querySelector('input[name=saveTarget]:checked').value;
  const format = $('selFormat').value;
  $('popSave').hidden = true;
  loading(true, '保存中…');
  try {
    const j = await api(`/api/session/${S.session.id}/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target, format }),
    });
    toast(`已保存：${j.path}`, 'ok');
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    loading(false);
  }
}

/* ---------------------------------------------------------- 状态栏 / 状态轮询 */

function updateStatus() {
  const txt = S.img ? Math.round(S.view.scale * 100) + '%' : '—';
  $('stZoom').textContent = txt;
  if ($('psZoomVal')) $('psZoomVal').textContent = txt;
}

let statusTimer = null;
async function pollStatus() {
  try {
    const j = await api('/api/status');
    const chip = $('chipDevice');
    if (j.device === 'cuda' && j.gpu.available) {
      chip.textContent = `GPU · ${j.gpu.name.replace('NVIDIA ', '')}`;
      chip.className = 'chip ok';
    } else {
      chip.textContent = 'CPU';
      chip.className = 'chip';
    }

    const warn = $('chipModel');
    if (j.model_ready) {
      warn.hidden = true;
      if (j.download.status === 'done' && !S._readyNotified) {
        S._readyNotified = true;
      }
    } else {
      warn.hidden = false;
      const d = j.download;
      if (d.status === 'downloading') {
        warn.className = 'chip chip-warn';
        warn.textContent = `模型下载中 ${d.percent.toFixed(0)}%`;
      } else if (d.status === 'error') {
        warn.className = 'chip chip-err';
        warn.textContent = '模型下载失败';
      } else {
        warn.className = 'chip chip-warn';
        warn.textContent = '模型准备中';
      }
    }
    if (j.error) $('stLeft').textContent = '模型加载失败：' + j.error;
    if (S.session) $('stLeft').textContent =
      `第 ${S.session.cursor} 步 / 共 ${S.session.steps.length - 1} 次修复`;

    if (j.sam2) {
      S.samStatus = j.sam2;
      const sn = $('samStatusNote');
      if (sn) {
        sn.textContent = j.sam2.ready ? '已就绪'
          : j.sam2.downloading ? '下载中…'
          : j.sam2.downloaded ? '待预热'
          : j.sam2.supported ? '未下载 ~156MB' : '不可用';
      }
    }
    if (j.powerpaint) {
      S.ppStatus = j.powerpaint;
      const ppTxt = j.powerpaint.ready ? '已加载'
        : j.powerpaint.downloading ? '下载中…'
        : j.powerpaint.downloaded ? '已就绪'
        : j.powerpaint.supported ? '未下载 ~2.1GB' : '不可用';
      const pn = $('ppStatusNote');
      if (pn) pn.textContent = ppTxt;
      const en = $('psEngineNote');
      if (en) en.textContent = 'PowerPaint ' + ppTxt;
    }
  } catch { /* 服务还没起来，忽略 */ }
}

/* ---------------------------------------------------------- 快捷键 */

document.addEventListener('keydown', (e) => {
  // 选片弹窗开着的时候，方向键 / 回车归它用
  if (!fileModal.hidden && handleModalKey(e)) return;
  if (e.target.matches('input,select,textarea')) return;
  const k = e.key.toLowerCase();

  if (e.code === 'Space' && !S.spaceDown) {
    S.spaceDown = true; stage.classList.add('pan'); e.preventDefault(); return;
  }
  if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); doAction(e.shiftKey ? 'redo' : 'undo'); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); doAction('redo'); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'enter' && S.psJob) { e.preventDefault(); psApply(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 's') { e.preventDefault(); if (S.session) $('popSave').hidden = false; return; }
  if ((e.ctrlKey || e.metaKey) && k === 'o') { if (S.psJob) return; e.preventDefault(); openFileModal(); return; }

  switch (k) {
    case 'b': setMode('brush'); break;
    case 'e': setMode('eraser'); break;
    case 's': setMode('sam'); break;
    case 'l': setMode('lasso'); break;
    case 'k': setMode('shrink'); break;
    case 'w': setMode('wand'); break;
    case '[': setBrushSize(S.brush.size * 0.82); break;
    case ']': setBrushSize(S.brush.size * 1.22); break;
    case '0': fitToWindow(); break;
    case '1':
      if (S.candidates) { selectCandidate(0); break; }
      if (S.psJob) zoomTo100();
      break;
    case '2':
      if (S.candidates) { selectCandidate(1); break; }
      break;
    case '3':
      if (S.candidates) { selectCandidate(2); break; }
      break;
    case '\\':
      if (S.psJob && !S.peekOrig) { setPeekOrig(true); }
      break;
    case 'enter': e.preventDefault(); runInpaint(false); break;
    case 'escape':
      if (S.candidates) {
        discardCandidates();
        break;
      }
      // 选区工具进行中 -> 先取消当前这一笔，不清面板
      if (S.samPoints && S.samPoints.length) {
        cancelSamSession();
        break;
      }
      if (S.lassoing || S.boxing) {
        resetSelectState();
        render();
        break;
      }
      $('popBrush').hidden = true;
      $('popSave').hidden = true;
      closeFileModal();
      break;
    default: break;
  }
});

document.addEventListener('keyup', (e) => {
  if (e.code === 'Space') { S.spaceDown = false; stage.classList.remove('pan'); }
  if (e.key === '\\' && S.peekOrig) { setPeekOrig(false); }
});

/* ---------------------------------------------------------- 拖拽 / 粘贴 */

stage.addEventListener('dragover', (e) => { e.preventDefault(); });
stage.addEventListener('drop', (e) => {
  e.preventDefault();
  if (S.psJob) return;
  const f = e.dataTransfer.files[0];
  if (f && /image\//.test(f.type)) uploadFile(f);
  else toast('请拖入图片文件', 'err');
});

document.addEventListener('paste', (e) => {
  if (S.psJob) return;
  const items = e.clipboardData?.items || [];
  for (const it of items) {
    if (it.type.startsWith('image/')) {
      const f = it.getAsFile();
      if (f) { uploadFile(new File([f], 'clipboard.png', { type: f.type })); return; }
    }
  }
});

/* ---------------------------------------------------------- 控件绑定 */

function setMode(mode) {
  S.brush.mode = (mode === 'eraser') ? 'eraser' : 'brush';
  S.tool = mode;
  // 切工具时把半成品丢掉，避免套索的点残留到下次
  resetSelectState();

  const map = {
    brush: 'btnBrush', eraser: 'btnEraser',
    sam: 'btnSam', lasso: 'btnLasso', shrink: 'btnShrink', wand: 'btnWand',
  };
  for (const [k, id] of Object.entries(map)) {
    const el = $(id);
    if (el) el.classList.toggle('active', k === mode);
  }
  // 参数面板：画笔类显示笔刷参数，选区类显示选区参数
  const isBrush = (mode === 'brush' || mode === 'eraser');
  $('brushFields').hidden = !isBrush;
  $('selFields').hidden = isBrush;

  // 光标形状（选区工具用十字/方格，跟画笔区分开）
  stage.classList.toggle('tool-sam', mode === 'sam');
  stage.classList.toggle('tool-lasso', mode === 'lasso');
  stage.classList.toggle('tool-shrink', mode === 'shrink');
  stage.classList.toggle('tool-wand', mode === 'wand');

  updateStatusHint();
  render();
}

/** 状态栏左侧的提示语，跟着工具变 */
function updateStatusHint() {
  // 底部操作条那句提示也要跟着工具变 —— 切到魔棒了还说「涂满要去掉的东西」
  // 会让人以为必须涂抹（这句原来是写死在 HTML 里的静态文字）。
  const HINTS = {
    brush: '涂满要去掉的东西，然后',
    eraser: '擦掉多余的涂抹，然后',
    sam: '点一下要去掉的物体（Alt+点排除），然后',
    lasso: '沿边缘圈出要去掉的东西，然后',
    shrink: '框住要去掉的东西，然后',
    wand: '点一下要去掉的东西，然后',
  };
  const actionHint = $('actionHint');
  if (actionHint) actionHint.textContent = HINTS[S.tool] || HINTS.brush;

  const el = $('stLeft');
  if (!el) return;
  if (!S.img) { el.textContent = '就绪'; return; }
  const tip = {
    brush: '涂抹要去掉的东西',
    eraser: '擦掉多余的涂抹',
    sam: '左键点选物体 · Alt+点排除 · Shift+点另选一个 · Esc 取消本次',
    lasso: '沿着物体边缘拖动，自动贴边闭合',
    shrink: '随手框一块，松手自动收缩到物体',
    wand: '点一下背景（或物体），自动选中一片',
  }[S.tool] || '涂抹要去掉的东西';
  el.textContent = tip;
}

function setBrushSize(v) {
  S.brush.size = Math.min(600, Math.max(4, Math.round(v)));
  $('rngSize').value = S.brush.size;
  $('lblSize').textContent = S.brush.size;
  render();
}

$('btnOpen').onclick = openFileModal;
$('btnOpenBig').onclick = openFileModal;
$('btnBrush').onclick = () => setMode('brush');
$('btnEraser').onclick = () => setMode('eraser');
if ($('btnSam')) $('btnSam').onclick = () => setMode('sam');
$('btnLasso').onclick = () => setMode('lasso');
$('btnShrink').onclick = () => setMode('shrink');
$('btnWand').onclick = () => setMode('wand');
$('btnClear').onclick = () => { clearMask(); toast('已清空涂抹'); };
$('btnUndo').onclick = () => doAction('undo');
$('btnRedo').onclick = () => doAction('redo');
$('btnReset').onclick = () => doAction('reset');
$('btnRun').onclick = () => runInpaint(false);
if ($('btnMultiQuick')) {
  $('btnMultiQuick').onclick = () => {
    S.multiVariant = !S.multiVariant;
    syncRunLabels();
  };
}
if ($('btnCandCommit')) $('btnCandCommit').onclick = () => commitActiveCandidate();
if ($('btnCandReroll')) $('btnCandReroll').onclick = () => runInpaint(true);
if ($('btnCandDiscard')) $('btnCandDiscard').onclick = () => discardCandidates();

if ($('inpPrompt')) {
  const syncPromptUI = () => {
    const val = $('inpPrompt').value.trim();
    S.prompt = val;
    if ($('btnClearPrompt')) $('btnClearPrompt').hidden = !val;
    document.querySelectorAll('#promptChips .pchip').forEach((c) => {
      c.classList.toggle('active', val && c.dataset.en === val);
    });
    if (val && S.method === 'lama') {
      S.method = 'powerpaint';
      if ($('selMethod')) $('selMethod').value = 'powerpaint';
      syncPsEngineCards();
    }
    syncRunLabels();
  };
  $('inpPrompt').addEventListener('input', syncPromptUI);
  $('inpPrompt').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('inpPrompt').blur();
      runInpaint(false);
    }
  });
  if ($('btnClearPrompt')) {
    $('btnClearPrompt').onclick = () => {
      $('inpPrompt').value = '';
      syncPromptUI();
    };
  }
  document.querySelectorAll('#promptChips .pchip').forEach((chip) => {
    chip.onclick = () => {
      $('inpPrompt').value = chip.dataset.en || '';
      syncPromptUI();
    };
  });
}
if ($('chkShapeGuided')) {
  $('chkShapeGuided').onchange = (e) => { S.shapeGuided = e.target.checked; };
}
if ($('chkMultiVariant')) {
  $('chkMultiVariant').onchange = (e) => {
    S.multiVariant = e.target.checked;
    syncRunLabels();
  };
}
$('btnSave').onclick = () => { $('popSave').hidden = !$('popSave').hidden; };
$('btnSaveConfirm').onclick = doSave;

$('btnBrushPanel').onclick = () => { $('popBrush').hidden = !$('popBrush').hidden; };

document.addEventListener('click', (e) => {
  if (!e.target.closest('#popBrush') && !e.target.closest('#btnBrushPanel')) {
    $('popBrush').hidden = true;
  }
  if (!e.target.closest('#popSave') && !e.target.closest('#btnSave')) {
    $('popSave').hidden = true;
  }
});

$('rngSize').oninput = (e) => setBrushSize(+e.target.value);
$('rngHard').oninput = (e) => {
  S.brush.hardness = +e.target.value;
  $('lblHard').textContent = S.brush.hardness >= 80 ? '硬边'
    : S.brush.hardness >= 40 ? '中等' : '软边';
};
$('rngExpand').oninput = (e) => { S.expand = +e.target.value; $('lblExpand').textContent = S.expand; };
$('rngMaxSide').oninput = (e) => { S.maxSide = +e.target.value; $('lblMaxSide').textContent = S.maxSide; };
$('rngGrain').oninput = (e) => {
  S.grain = +e.target.value;
  // 显示成增益百分比：强度 1.0 的含义是「补全区质感翻倍」，比裸数字直观
  $('lblGrain').textContent = S.grain === 0 ? '关' : '+' + Math.round(S.grain * 100) + '%';
};
$('rngSnap').oninput = (e) => {
  S.selSnapRadius = +e.target.value;
  $('lblSnap').textContent = S.selSnapRadius;
};
$('rngTol').oninput = (e) => {
  S.selTolerance = +e.target.value;
  $('lblTol').textContent = S.selTolerance;
};
if ($('chkSam')) {
  $('chkSam').onchange = (e) => { S.useSam = e.target.checked; };
}
if ($('selMethod')) {
  $('selMethod').onchange = (e) => {
    S.method = e.target.value;
    if (S.useCv2) {
      S.useCv2 = false;
      $('chkCv2').checked = false;
    }
    if ((S.method === 'powerpaint' || S.method === 'powerpaint_pure')
        && S.ppStatus && S.ppStatus.supported && !S.ppStatus.downloaded && !S.ppStatus.downloading) {
      api('/api/powerpaint/download', { method: 'POST' }).catch(() => {});
      toast('正在后台下载 PowerPaint-V1（~2.1 GB），下载完即可使用', 'ok');
    }
  };
}
$('chkCv2').onchange = (e) => {
  S.useCv2 = e.target.checked;
};
$('chkTile').onchange = (e) => { S.tile = e.target.checked; };
$('chkAutoClear').onchange = (e) => { S.autoClear = e.target.checked; };

/* 对比 */
const compareHandle = $('compareHandle');
function setCompare(on) {
  if (!S.img && on) return;
  S.compare = !!on;
  if (S.compare) S.peekOrig = false;
  $('btnCompare').classList.toggle('on', S.compare);
  compareHandle.hidden = !S.compare;
  if ($('btnViewSingle')) $('btnViewSingle').classList.toggle('active', !S.compare && !S.peekOrig);
  if ($('btnViewSplit')) $('btnViewSplit').classList.toggle('active', S.compare);
  if ($('btnPeekOrig')) $('btnPeekOrig').classList.toggle('active', S.peekOrig);
  if ($('cmpBefore')) $('cmpBefore').hidden = !(S.compare || S.peekOrig);
  if ($('cmpAfter')) $('cmpAfter').hidden = !S.compare;
  render();
}
function setPeekOrig(on) {
  if (!S.orig && on) return;
  S.peekOrig = !!on;
  if ($('btnViewSingle')) $('btnViewSingle').classList.toggle('active', !S.compare && !S.peekOrig);
  if ($('btnViewSplit')) $('btnViewSplit').classList.toggle('active', S.compare && !S.peekOrig);
  if ($('btnPeekOrig')) $('btnPeekOrig').classList.toggle('active', S.peekOrig);
  if ($('cmpBefore')) $('cmpBefore').hidden = !(S.compare || S.peekOrig);
  if ($('cmpAfter')) $('cmpAfter').hidden = !(S.compare && !S.peekOrig);
  render();
}
$('btnCompare').onclick = () => setCompare(!S.compare);

/* 选片弹窗 */
$('btnCloseFiles').onclick = closeFileModal;
$('btnOpenSelected').onclick = openSelected;
$('btnOpenHead').onclick = openSelected;
$('pvImg').ondblclick = openSelected;
$('btnUp').onclick = () => {
  const up = (lastListing && lastListing.parent) || parentDirOf(curDir);
  if (up) listDir(up);
};
$('btnGo').onclick = () => listDir($('pathInput').value);
$('btnRefreshDir').onclick = () => listDir(curDir || $('pathInput').value);
$('pathInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') listDir($('pathInput').value);
});
$('btnTogglePreview').onclick = togglePreview;
fileModal.addEventListener('click', (e) => { if (e.target === fileModal) closeFileModal(); });

/* ---------------------------------------------------------- Photoshop .8bf 桥接 */

function notifyPsHost(action) {
  try {
    if (window.chrome && window.chrome.webview) {
      window.chrome.webview.postMessage(action);
    }
  } catch { /* 非 WebView2 调试环境 */ }
}

function syncPsOutputMode() {
  const ready = !!(S.psJob && S.psJob.newLayerReady);
  if (!ready && S.psOutputMode === 'new_layer') {
    S.psOutputMode = 'current_layer';
  }
  const btnNew = $('btnPsOutNew');
  const btnCur = $('btnPsOutCur');
  const tip = $('psOutTip');
  if (btnNew) {
    btnNew.disabled = !ready;
    btnNew.classList.toggle('active', S.psOutputMode === 'new_layer' && ready);
  }
  if (btnCur) {
    btnCur.classList.toggle('active', S.psOutputMode === 'current_layer' || !ready);
  }
  if (tip) {
    tip.hidden = ready;
  }
}

async function psApply() {
  if (!S.psJob || S.busy) return;
  if (S.candidates) {
    const ok = await commitActiveCandidate();
    if (!ok) return;
  }
  if (S.session && S.session.cursor === 0 && hasMaskPaint()) {
    toast('当前选区还没执行修复，请先按 Enter 修复后再应用回 Photoshop', 'err');
    return;
  }
  if (S.session && S.session.cursor === 0) {
    await psCancel();
    return;
  }
  const effectiveMode = (S.psJob.newLayerReady && S.psOutputMode === 'new_layer') ? 'new_layer' : 'current_layer';
  S.busy = true;
  loading(true, effectiveMode === 'new_layer' ? '正在新建 CleanPlate 图层…' : '正在写回 Photoshop 图层…');
  try {
    await api(`/api/ps/${encodeURIComponent(S.psJob.jobId)}/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ output_mode: effectiveMode }),
    });
    notifyPsHost('apply');
  } catch (e) {
    S.busy = false;
    loading(false);
    toast('应用回 Photoshop 失败：' + e.message, 'err');
  }
}

async function psCancel() {
  if (!S.psJob || S.busy) return;
  S.busy = true;
  try {
    await api(`/api/ps/${encodeURIComponent(S.psJob.jobId)}/cancel`, { method: 'POST' });
  } catch { /* 忽略网络错误，确保窗口可关闭 */ }
  notifyPsHost('cancel');
}

function syncPsEngineCards() {
  document.querySelectorAll('#psEngineCards .engine-card').forEach((btn) => {
    btn.classList.toggle('active', !S.useCv2 && btn.dataset.method === S.method);
  });
}

function renderPsHistory() {
  const list = $('psHistoryList');
  const cnt = $('psHistoryCount');
  if (!list || !S.session) return;
  const steps = S.session.steps || [];
  const cur = S.session.cursor || 0;
  if (cnt) cnt.textContent = `${Math.max(0, steps.length - 1)} 次修复`;
  list.textContent = '';
  steps.forEach((st) => {
    const row = document.createElement('div');
    row.className = 'ps-hist-item' + (st.index === cur ? ' cur' : (st.index > cur ? ' future' : ''));
    const left = document.createElement('span');
    left.textContent = st.index === 0 ? '原图（Photoshop 图层）' : `#${st.index} · ${st.label || '去杂物'}`;
    const right = document.createElement('span');
    right.className = 'ps-hist-meta';
    right.textContent = st.index === 0 ? '起点' : `${st.elapsed}s`;
    row.append(left, right);
    list.appendChild(row);
  });
  list.scrollTop = list.scrollHeight;
}

function dockPsInspector() {
  const pop = $('popBrush');
  const host = $('psParamsHost');
  if (!pop || !host) return;
  // 把浮层里的实时参数控件无损迁入右侧停靠面板（避免任何 ID 重复）
  const selWrap = $('selMethod') ? $('selMethod').closest('.field') : null;
  if (selWrap) selWrap.classList.add('ps-hide-in-dock');
  while (pop.firstChild) {
    host.appendChild(pop.firstChild);
  }
  pop.hidden = true;

  // 绑定引擎三档卡片 <-> #selMethod 双向同步
  document.querySelectorAll('#psEngineCards .engine-card').forEach((card) => {
    card.onclick = () => {
      const m = card.dataset.method;
      if ($('selMethod')) {
        $('selMethod').value = m;
        $('selMethod').dispatchEvent(new Event('change'));
      } else {
        S.method = m;
      }
      syncPsEngineCards();
    };
  });
  if ($('chkCv2')) {
    $('chkCv2').addEventListener('change', syncPsEngineCards);
  }
  syncPsEngineCards();

  // 顶栏预览与缩放按钮
  $('btnViewSingle').onclick = () => { setPeekOrig(false); setCompare(false); };
  $('btnViewSplit').onclick = () => { setPeekOrig(false); setCompare(true); };
  const peekBtn = $('btnPeekOrig');
  peekBtn.onpointerdown = (e) => { e.preventDefault(); setPeekOrig(true); };
  const endPeek = () => { if (S.peekOrig) setPeekOrig(false); };
  peekBtn.onpointerup = endPeek;
  peekBtn.onpointerleave = endPeek;
  peekBtn.onpointercancel = endPeek;

  $('btnZoomFit').onclick = fitToWindow;
  $('btnZoom100').onclick = zoomTo100;
  $('btnZoomIn').onclick = () => zoomAt(cssW / 2, cssH / 2, 1.25);
  $('btnZoomOut').onclick = () => zoomAt(cssW / 2, cssH / 2, 0.8);

  // 输出目标图层切换（默认新建图层，记住用户偏好）
  try {
    const saved = localStorage.getItem('cleanplate_ps_output_mode');
    if (saved === 'new_layer' || saved === 'current_layer') S.psOutputMode = saved;
  } catch { /* 忽略隐私模式 */ }
  document.querySelectorAll('#psOutSeg .ps-seg-btn').forEach((btn) => {
    btn.onclick = () => {
      if (btn.disabled) return;
      S.psOutputMode = btn.dataset.out === 'current_layer' ? 'current_layer' : 'new_layer';
      try { localStorage.setItem('cleanplate_ps_output_mode', S.psOutputMode); } catch { /* ignore */ }
      syncPsOutputMode();
    };
  });

  // 底部停靠按钮
  $('btnPsRun').onclick = () => runInpaint(false);
  $('btnPsCancelDock').onclick = psCancel;
  $('btnPsApplyDock').onclick = psApply;
  syncRunLabels();
}

async function initPsJob(jobId) {
  document.body.classList.add('ps-mode');
  $('psBadge').hidden = false;
  $('psTopBar').hidden = false;
  $('psInspector').hidden = false;
  dockPsInspector();
  resizeCanvas();

  loading(true, '正在载入 Photoshop 图层…');
  try {
    const j = await api(`/api/ps/${encodeURIComponent(jobId)}`);
    S.psJob = {
      jobId: j.job_id,
      depth: j.depth,
      iccName: j.icc_name,
      newLayerReady: !!j.new_layer_ready,
    };
    syncPsOutputMode();
    await adoptSession(j.session);
    $('fdim').textContent = `${j.width} × ${j.height} · ${j.depth}-bit · ${j.icc_name}`;
    if (j.has_init_mask) {
      const bm = await loadBitmap(`/api/ps/${encodeURIComponent(jobId)}/init-mask`);
      S.mask.getContext('2d').drawImage(bm, 0, 0, S.mask.width, S.mask.height);
      bm.close();
      S.maskDirty = true;
      render();
      toast('已带入 Photoshop 选区：直接按 Enter 修复，或继续用画笔 / AI点选调整', 'ok');
    } else if (S.samStatus && (S.samStatus.ready || S.samStatus.downloaded)) {
      setMode('sam');
    }
    renderPsHistory();
    updateStatusHint();
  } catch (e) {
    toast('载入 Photoshop 图层失败：' + e.message, 'err');
  } finally {
    loading(false);
  }
}

/* ---------------------------------------------------------- 启动 */

(async function boot() {
  resizeCanvas();
  await pollStatus();
  statusTimer = setInterval(pollStatus, 2000);
  const psJobId = new URLSearchParams(window.location.search).get('ps_job');
  if (psJobId) {
    await initPsJob(psJobId);
  } else {
    $('stLeft').textContent = '把照片拖进窗口，或点左侧「打开」';
    render();
  }
})();
