# AGENTS.md

给**接手这个项目的 agent** 看的说明书。

`README.md` 面向使用者（怎么装、怎么用）；这一份面向修改者（哪些地方一改就坏、
怎么验证、踩过什么坑）。两者有重叠，但侧重点不同。

---

## 这是什么东西

**CleanPlate** —— 本地 AI 去杂物工具。涂掉照片里的路人、电线、水印，
用 LaMa 把背景补回来。全程本地推理，照片不出本机。

| 项 | 值 |
|---|---|
| 仓库 | https://github.com/QIXIANG-258/cleanplate（公开，MIT） |
| 产品官网 | https://cleanplate.qxtime.dev/（`site/` + `wrangler.jsonc`，Cloudflare Workers Builds 自动部署） |
| 当前版本 | `v0.05` —— 以 `app/__init__.py` 的 `__version__` 为准 |
| 后端 | Python 3.13 + PyTorch 2.6（CUDA 12.4）+ FastAPI（可选 `transformers` / `diffusers` / `accelerate`，**不依赖 `torchvision`**） |
| 前端 | 原生 JS，**零依赖、零构建**（没有 npm / 没有打包步骤） |
| 服务 | `127.0.0.1:8240`（不要改端口占用 8235，那是另一个项目） |

**许可构成**（别弄丢这三个文件）：

- 本项目代码 **MIT** → `LICENSE`
- 推理实现参照 IOPaint（`Sanster/IOPaint`）、LaMa 来自 `advimman/lama`、可选 SAM 2.1 来自 `facebook/sam2.1-hiera-tiny`、可选 PowerPaint-V1 来自 `open-mmlab/PowerPaint`，均 **Apache-2.0** → `LICENSES/Apache-2.0.txt`
- 全部第三方来源的逐条说明 + 「所有权重均不随仓库分发」的声明 → `NOTICE`
- 权重文件**一律不进仓库**（`models/` 整目录 gitignore），首次运行时按需下载

---

## 三条硬约束（破了就是测试红，也可能是数据事故）

改任何东西之前先读这一节。

### 1. 原图永不覆盖

所有输出都是**新文件**，目标重名自动加 `_1`、`_2`。
`app/session.py` 的 `save()` 负责这件事。不要让任何路径出现「写回原图」。

### 2. 选区外像素必须 bit 级不变

合成只在 mask 内进行，`app/engine.py` 的 `_composite()` 是唯一出口。
`scripts/selftest.py` 会逐像素比对，**这是全项目最重要的一条测试**。

这条约束不是洁癖 —— 当初评估 RORem 路线时，它「全图重绘会改动选区外像素」
直接构成了否决理由。任何引入整图重绘的方案都会撞死在这条线上。

### 3. 服务只监听回环地址

`app/config.py` 的 `HOST` 不要改成 `0.0.0.0`。这个工具会读本地任意图片目录，
暴露到局域网等于把硬盘相册的读取权限给了整个网段。

---

## 快速开始

### 装

```bat
scripts\setup.bat          :: 显卡加速版（自动装 torch cu124）
scripts\setup.bat cpu      :: 纯 CPU 版
```

或者手动：

```bat
.venv\Scripts\python.exe -m pip install torch==2.6.0+cu124 ^
    --index-url https://download.pytorch.org/whl/cu124
.venv\Scripts\python.exe -m pip install -r requirements.txt ^
    -i https://mirrors.aliyun.com/pypi/simple/
```

> ⚠ **不要用清华源**（`pypi.tuna.tsinghua.edu.cn`）。它对 pip 返回 403，
> 报错伪装成 `No matching distribution found for xxx（from versions: none）`，
> 看起来像包不存在，实际是源的问题。

### 跑

```bat
.venv\Scripts\python.exe start.py serve      :: 起服务（默认，会打印日志）
.venv\Scripts\python.exe start.py download   :: 单独下模型（约 200MB，MD5 校验）
.venv\Scripts\python.exe start.py info       :: 查看设备与模型状态
.venv\Scripts\python.exe start.py batch ...  :: 批量处理整个文件夹
.venv\Scripts\python.exe start.py --version
```

---

## 目录地图

```
app/                    后端（无前端依赖，纯推理 + HTTP）
  config.py             所有可调参数，全部支持 IOPAINT_* 环境变量覆盖
  lama.py               LaMa 权重下载（多源 + MD5 校验）+ 模型加载 + 前向推理
  select.py             第一层后端选区：MBD 显著性 + Lab GrabCut + 引导滤波、CIE Lab ΔE 魔棒
  sam2.py               第二层可选语义选区：SAM 2.1 Hiera Tiny（零 torchvision、特征缓存、纯度打分）
  powerpaint.py         第二层可选扩散引擎：PowerPaint-V1（惰性加载、bf16 / NaN 保护、P_ctxt 移除 + P_obj/P_shape 文本生成、显存卸载）
  ps_bridge.py          Photoshop .8bf/.8li 滤镜桥接（8/16 位、ICC 往返转换、变动掩膜输出、新建图层元数据）
  engine.py             推理编排：设备选择、显存保护、分区大上下文、接缝色差扩散、严格向内羽化合成、3 方案候选生成
  grain.py              颗粒再注入（默认关闭，详见下文）
  imaging.py            图像工具：归一化、5-smooth FFT 补边、线性 mask 解析、读写
  session.py            编辑会话：原图 / 当前图 / 撤销历史 / 3 方案临时候选（存磁盘）
  server.py             FastAPI 路由 + 静态文件

ps-plugin/              Photoshop 原生 .8bf/.8li 滤镜源码（C++17 + WebView2，SDK 放 gitignore 的 third_party/）
  PiPLs.json / LayerPiPLs.json  滤镜与隐藏新建图层助手 PiPL 声明（8/16 位 RGB 与智能滤镜）
  build.ps1             MSVC x64 一键编译与安装脚本（-Install 自动装入本机 PS Plug-Ins）
  src/                  CleanPlateFilter.cpp / CleanPlateLayer.cpp / BackendClient.* / WebViewModal.*

web/                    本地桌面端前端（原生 JS，没有构建步骤）
  index.html            单页（含独立模式与 PS 停靠模式）
  app.js                主逻辑（工具切换、画 mask、AI点选、三档修复、文本引导、3 方案候选浮条、撤销、保存）
  select.js             前端智能选区内核（3 通道彩色 Sobel + 有界 Dijkstra Livewire 套索 + 离线降级）
  style.css

site/                   产品官网静态站（https://cleanplate.qxtime.dev/，配套根 wrangler.jsonc）
colab/                  Google Colab 免费 T4 GPU 交互/批量笔记本（cleanplate_qxtime.ipynb）

scripts/
  run_all_checks.js     ★ 统一验收入口，改完代码跑这个（157 项）
  selftest.py           后端引擎、选区、PS 桥接与文本/3方案自检（68 项）
  ui_probe.js           界面主流程与三档设置（32 项）
  select_probe.js       智能选区与 AI点选（27 项）
  pick_probe.js         选片窗口与目录浏览（30 项）
  diag_grain.py         颗粒滑块标定诊断（不是回归测试，是分析工具）
  exp_*.py              一次性实验脚本（历史留档，别当测试跑）
  setup.bat / run.bat   Windows 一键脚本

docs/                   调研与实测文档（随仓库发布，是项目的一部分）
samples/                测试图 —— **只放合成图**，规则见下文
models/                 权重缓存（整目录 gitignore：big-lama.pt / sam2.1-hiera-tiny / powerpaint-v1）
output/ .session/ .cache/  运行时产物（gitignore）
```

### 主要 API

```
GET  /api/status                                  设备、版本、LaMa / SAM2 / PowerPaint 就绪状态
POST /api/sam2/download                           按需后台下载 SAM 2.1 权重
POST /api/powerpaint/download                     按需后台下载 PowerPaint-V1 权重
GET  /api/fs/roots | list | thumb | preview       文件浏览器（选片界面用）
POST /api/session/open | upload                   打开一张图（并异步预热 SAM 2.1 图像特征）
POST /api/session/{sid}/select/box | points | wand 后端智能选区（SAM 2.1 / GrabCut / Lab 魔棒）
POST /api/session/{sid}/inpaint                   核心：修复 / 文本替换 / 3 方案候选（method, prompt, shape_guided, seed, num_variants）
GET  /api/session/{sid}/candidate/{bid}/{idx}     获取 3 方案候选题全图或缩略图（?max_side=360）
POST /api/session/{sid}/candidate/{bid}/commit|discard  采用（仅记 1 步撤销）或放弃候选方案
POST /api/session/{sid}/undo | redo | reset | save
GET  /api/session/{sid}/image | original
POST /api/ps/open | {job_id}/commit | cancel      Photoshop .8bf 桥接与显存自动归还
POST /api/vram/release                            手动卸载 PowerPaint 释放显存
```

---

## 测试：跑法与三个坑

```bat
node scripts\run_all_checks.js              :: 四套全跑（157 项）
node scripts\run_all_checks.js --only=select  :: 只跑一套
```

任一套挂了整体非 0 退出，可以直接挂 pre-push 钩子。

### 坑 1：`run_all_checks.js` **不会自己起服务**

后三套（ui / select / pick）走真实浏览器连 `127.0.0.1:8240`。
服务没起 → 全部 `ECONNREFUSED`，看起来像测试代码坏了，其实是环境没准备好。

正确姿势是**同一条命令里起服务 + 跑测试**：

```bash
./.venv/Scripts/python.exe start.py serve > /tmp/serve.log 2>&1 &
for i in $(seq 1 60); do
  [ "$(curl -s -m3 -o /dev/null -w '%{http_code}' http://127.0.0.1:8240/)" = 200 ] && break
  sleep 1
done
node scripts/run_all_checks.js; kill %1
```

> 如果你的 harness 会回收后台进程（`nohup &`、`detached+unref` 都不管用），
> 这条「同命令」的写法就是唯一可行解，别拆开跑。

### 坑 2：探针要 Node 22+ 和 Edge

- 探针用 **Node 内置的 `WebSocket`** 连 CDP（没有 `ws` 依赖）→ 需要 Node 22+
- 默认找 `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`，
  可用环境变量 `EDGE` 覆盖
- CDP 端口默认 `9391`（`CDP_PORT` 覆盖），应用地址 `APP_URL` 覆盖

探针跑的是**真实鼠标/键盘事件**（`Input.dispatchMouseEvent` 等），
判断依据是 DOM 状态和几何数据，不是截图观感 —— 改 UI 时不要用「看着还行」糊弄过去。

### 坑 3：探针不要并行跑

两个探针同时跑会**抢 8240 和 Edge 实例**，症状是某个不相关的用例随机失败
（实测见过「重做按钮变为可用」这种莫名失败，单独重跑 30/30 全过）。
**串行跑。**

---

## 关键设计决策（改之前先读懂为什么）

这些都是踩过坑之后定下来的，别凭直觉推翻。

### 分区域推理是画质的关键

`engine.py` 的 `_inpaint_regions()` 只把涂到的区域按**原始分辨率**裁出来送模型，
不做整图缩放。退回整图缩放（`tile=False`）会导致补出来的内容只有缩放后分辨率，
放大回去必糊。这个开关保留是为了「区域太大切不动」时兜底，默认必须开分区。

### mask 用 alpha 通道表达

前端画半透明琥珀色，后端读 alpha。这样天然带抗锯齿边缘，比二值 mask 效果好。
`MASK_THRESHOLD = 8` 是判定阈值，`app/grain.py` 和 `engine.py` 必须保持一致。

**没有透明通道的 mask 一律 400 拒绝**，不要恢复「兼容灰度图」那条分支：
灰度图没有 alpha，拿 `L` 当 alpha 等于把白底（255）判成全图选区，
一次点击就会静默重绘整张照片 —— 直接踩碎「选区外像素不变」这条线。

### 会话历史存服务端磁盘

`.session/<id>/*.png`，前端只传 mask。避免每次编辑都上传几十 MB 的全分辨率图。

**历史文件名必须用单调递增序号（`Session.seq`），不能用 `len(steps)`。**
淘汰最老一步后下标会前移、文件名不动，再按长度命名就会覆盖仍在使用的
`00NN.png`，导致两个步骤指向同一文件 —— 症状是修到十几次后 Ctrl+Z「按了没反应」。
`selftest.py` 的「长历史」用例专门盯这个。

### 颗粒再注入默认关闭，且语义是「增益倍率」

`DEFAULT_GRAIN = 0`。这是实测后的决定：分频带拆解证明 LaMa 补全区掉得最多的是
**低频结构（保留 54%）**，高频颗粒只掉 19% —— 往颗粒层加能量打错了靶子。

功能保留为手动选项，专治「补完是一片干净的墙/天、看着发干」。

**强度语义（v0.03_2 重标定，别再改回去）**：
`1.0` = 在补全区现有质感上翻倍，不是「达到周围质感的 100%」。
旧标定下周围质感只比补全区高 7%~26%，导致 0~1.2 整段拧了没反应。
现在 0~2 全程线性（实测 0.25 → +33%，2.0 → +215%）。

想复现这条曲线：`python scripts/diag_grain.py`。

### 参数换算用闭环，不要用理论公式

`inject_grain` 里是「试一版 → 实测 → 按比例修正 → 最多 3 轮」。
局部标准差的窗口系数会随噪声空间相关性漂移，理论公式实测偏十几倍，
会导致整个滑块失效（0.6 和 2.0 输出一模一样）。

### 智能选区、PowerPaint 文本引导与 3 方案候选（v0.04 / v0.05）

- **前端 Livewire 套索（`web/select.js`）**：3 通道彩色 Sobel + 局部有界 Dijkstra 最短路；保留 `SEL_MAX_SIDE = 900` 定义在 IIFE 之前的约束；修复/撤销/还原后必须清 `S.edgeCost`。
- **后端纯算法选区（`app/select.py`）**：MBD + CIE Lab GrabCut + 引导滤波框选 & CIE Lab ΔE 魔棒，作为零额外模型时的主力与 SAM 2.1 的无感降级兜底。
- **SAM 2.1（`app/sam2.py`）**：纯 OpenCV + PyTorch 实现预处理/后处理，**不要引入 `Sam2Processor`**（当前 `.venv` 无 `torchvision`）。框选必须 `multimask_output=True` + 纯度打分 + 框内钳位，低置信度（`< 0.65`）返回全零触发 GrabCut 回退；加载时同时预热 box 与 point 两个分支避免首次推理冷启动超时。
- **PowerPaint-V1（`app/powerpaint.py` & `app/engine.py`）**：通过 `StableDiffusionInpaintPipeline` 加载时显式传 `feature_extractor=None, safety_checker=None, requires_safety_checker=False`；bf16 显卡跑 `torch.bfloat16`，旧卡必须 `pipe.vae.to(torch.float32)` + `force_upcast=True` 防止 fp16 VAE 溢出 NaN。复用词表内置 30 个任务向量（`P_ctxt` 留空纯净移除 / `P_obj` 文本局部替换 / `P_shape` 贴合选区形状），`inpaint_variants()` 复用单次 LaMa 底图并串行推理（8 GB 显存峰值 ~3.0 GB），全部模式仍必须经过外环 VAE 色差对齐与 `_composite()`，**选区外 100% bit 级不变**。

---

## 环境陷阱（Windows 特有，会反复咬人）

### `.bat` 文件必须是 GBK + CRLF

`scripts/setup.bat`、`scripts/run.bat`、`启动.bat` —— 用任何 UTF-8 编辑器直接保存
都会坏，**而且症状只在别人 clone 后双击时才出现**：
`'null' 不是内部或外部命令`、中文提示全是乱码、`if (...)` 块提前闭合。

- 编码 **GBK（cp936）**，不是 UTF-8；开头加 `chcp 936 >nul 2>&1`
- 换行 **CRLF**
- `.gitattributes` 里的 `*.bat -text` **不能删**，删了 git 会做换行转换
- 改完用 `git cat-file` 取回比对 sha256 验证，别只看工作区

### 不要用 `pythonw.exe`

`pythonw.exe` 里 `sys.stderr` / `sys.stdout` 都是 `None`，
uvicorn 的日志配置和 loguru 的 stderr sink 都会失败 → `serve` 退出码 1，
**而且没有任何报错可见**。一律用 `python.exe`，让控制台留着（能看日志、关窗即停）。

### OpenCV 读不了中文路径

`cv2.imread` 对中文文件名**静默返回 None**。必须：

```python
cv2.imdecode(np.fromfile(path, dtype=np.uint8), cv2.IMREAD_COLOR)
```

### 模型权重下载

三个源依次尝试，MD5 不匹配就换下一个：
GitHub Release → `hf-mirror.com` → `huggingface.co`。
国内直连 HF 通常不通，镜像那条是主路。

---

## 发版流程

1. **改 `app/__init__.py` 的 `__version__`**
   —— 它**硬编码，没有统一读取点**，v0.03 就是漏了这一处，
   启动日志自报 v0.02 挂了好几天没人发现。
   只用于显示（日志 / `--version` / FastAPI title / `/api/status`），不做版本比较。
2. `README.md` 顶部版本号 + 更新日志新增一节
3. `samples/界面截图.png` 如果 UI 变了就重截
4. 跑 `node scripts/run_all_checks.js`，四套必须全绿
5. 提交、打 annotated tag、推送、发 Release

**版本号命名**：补丁版用下划线后缀 `v0.03_2`，不是 `v0.03.2`。

---

## 已知能力边界（别再试了，试过且失败）

这些都在 `docs/` 里有完整数据。**不要重复调研**。

| 方向 | 结论 | 决定性原因 |
|---|---|---|
| 换通用扩散 inpainting（SD / FLUX） | ❌ 更差 | LPIPS 实测 0.183 / 0.145，都劣于 LaMa 的 0.135 |
| 换 RORem（SDXL 系） | ❌ | 全图重绘会改选区外像素（违反硬约束 2）；显存 9.59G 超 8G |
| 在 LaMa 输出上做结构层外推 | ❌ | mask 内的真实结构在送模型那一刻就永久丢失，周围没有线索；三种方法实测都是伪影 |
| 换 ObjectClear | ❌ | 许可不符（仅非商用），本项目是 MIT |

**根因**：LaMa 是单步前馈网络，给定巨大空洞只能沿边界颜色平滑内插。
空洞越大 → 边界越远 → 越退化成纯色/渐变。**这是模型固有能力边界，不是调参能解决的。**

所以项目方向已转向「**改变输入质量**」而不是换模型 —— 用智能选区把要补的面积掐到最小。
实操上最有效的建议始终是：**宁可分几次小面积修，也别一次圈一大块。**

---

## `samples/` 的规矩（公开仓库，务必遵守）

**`samples/` 里只能放合成测试图**（渐变、色块这类程序生成的）。
实拍照片、含人脸的图、私人素材一律不许进仓库。

这条踩过两次：

- 2026-09-29：3 张真人对比图在 `v0.01`/`v0.02` 历史里躺了很久，
  靠重写 git 历史才清掉
- 原 `.gitignore` 规则写 `对比_*.png`，实际文件是 `.jpg`，扩展名对不上，
  「看着对」却一次都没拦住

**提交前必做**：

```bash
git status --untracked-files=all     # 看有没有新的图片混进来
git check-ignore -v --no-index samples/xxx.jpg   # 验证规则真的匹配
```

`git check-ignore` 默认查**索引**，对已跟踪文件一律报「未忽略」——
测规则本身必须加 `--no-index`。

目前仓库里 11 张图全是合成图：`demo.jpg`、`pick-test/` 下 8 张渐变、
2 张界面截图。

---

## 迁移到别的 harness 时

这份文档有一部分是**环境特定**的，换机器/换宿主后要重新确认：

| 项目 | 属于 | 换环境后 |
|---|---|---|
| Python / venv 路径 | 项目 | `.venv/` 在仓库根，`run_all_checks.js` 会自己找 |
| 依赖版本 | 项目 | `requirements.txt`，版本范围写得比较宽 |
| 服务端口 8240 | 项目 | 固定 |
| `.bat` GBK + CRLF | 项目 | 永远成立（Windows 用户要双击） |
| 后台进程被回收 | **宿主** | 新宿主可能不会回收，那就能单独起服务 |
| Node / Edge 绝对路径 | **宿主** | 用 `EDGE`、`CDP_PORT`、`APP_URL` 覆盖 |
| 代理与网络 | **宿主** | 推 GitHub 前先测通：`git ls-remote origin` |

**新宿主接手后的第一件事**：跑一遍 `run_all_checks.js`（记得同命令起服务）。
四套全绿说明环境和代码对得上，可以往下改。不绿先修环境，别改代码。

---

## 文档在哪

改「补什么、怎么补」相关的东西之前，先读 `docs/`：

| 文档 | 什么时候看 |
|---|---|
| `去杂物技术选型与PS插件可行性研究.md` | 想换模型 / 做 PS 插件 / 了解算法层对比 |
| `补出来发糊的分频带实测结论.md` | 用户反馈「糊」「像磨过皮」时 —— **先量化诊断，别照着形容词直接实现方案** |
| `大面积补全的技术路线与选型.md` | 想解决「一次圈一大块」的问题（结论是此路不通） |

最后一份的最后一条方法论值得单独记住：

> **「看起来像 X」不等于「就是 X」。**
> 画质类的主观反馈，第一步应该是分频带 + 局部对比度 + 边缘锐度量化诊断，
> 而不是照着形容词直接写代码。

---

## 当前状态

- `main` 与远端同步，工作区干净
- 当前版本：`v0.05`
- 157 项测试全绿（68 / 32 / 27 / 30）
- 官网：`https://cleanplate.qxtime.dev/`（`site/`，推送 `main` 自动触发 Cloudflare Workers Builds；改 `site/` 后先跑 `fingerprint_assets.py` 与 `deploy.py gate cleanplate`）
- 核心能力：
  - 第一层（纯算法）：MBD+Lab GrabCut 框选、CIE Lab ΔE 魔棒、彩色 Livewire 套索、大上下文分区 LaMa、5-smooth FFT 补边、接缝色差扩散、严格向内羽化
  - 第二层（可选按需下载）：SAM 2.1 Hiera Tiny 语义点选/框选 + PowerPaint-V1 混合/纯扩散移除、文本局部修改（`P_obj` / `P_shape`）与 3 方案即时挑选
  - Photoshop 原生滤镜：`CleanPlate.8bf` + `CleanPlateLayer.8li`（8/16 位、ICC 往返保真、默认非破坏性新建图层、退出自动归还 PowerPaint 显存）
- 已知遗留：
  - LaMa 权重托管方（`Sanster/models`）**没有 LICENSE 文件**，权重授权无明文。
    当前做法是所有权重均不随仓库分发、按需下载至 `models/`，并在 `NOTICE` 里逐条写明
