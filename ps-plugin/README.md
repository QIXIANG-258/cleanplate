# CleanPlate Photoshop 滤镜插件（`CleanPlate.8bf` + `CleanPlateLayer.8li`）

在 Adobe Photoshop（支持 PS 2026 / 27.x 及以上 64 位 Windows）的 **「滤镜 → CleanPlate → CleanPlate…」** 菜单里直接调用本地 CleanPlate AI 引擎，操作形态与 Nik Collection / Imagenomic Portraiture 一致。

## 特性

- **原生滤镜入口**：出现在「滤镜 → CleanPlate」，支持普通像素图层、背景层与智能对象
- **默认输出到新建非破坏性图层**：通过配套的隐藏常驻助手 `CleanPlateLayer.8li`，应用回 PS 时自动在原图层上方新建名为 `CleanPlate` 的非破坏性图层（原图层 100% 保留，可直接开关眼睛对比或加蒙版微调）；也可在右侧底部一键切换为「覆盖当前」
- **内置 Edge WebView2 暗色模态工作台**：直接复用 CleanPlate `v0.05` 完整界面（SAM 2.1 AI 点选、彩色 Livewire 套索、画笔、三档修复模型、PowerPaint 文本局部修改与 3 方案 `1/2/3` 即时挑选、分屏对比；按 `Ctrl+Enter` 应用回 PS 时自动提交当前预览方案）
- **带入 PS 选区**：进滤镜前在 PS 里拉好的选区会自动变成初始琥珀色遮罩，进去按 `Enter` 即可消除，也支持继续用 SAM 2.1 精修或消除其他位置
- **8 位 / 16 位 RGB & ICC 保真**：
  - 选区外 **100% 原始像素直通**（16 位照片选区外保持原始 `0..32768` 精度零损失）
  - 非 sRGB 文档（如 Adobe RGB / Display P3）推理前自动转 sRGB、应用回 PS 时转回原 ICC
- **自动拉起 & 显存归还**：打开滤镜时若本地引擎未启动会自动静默拉起；点击「应用回 PS」或「取消」后自动卸载 PowerPaint 归还 ~2.5 GB 显存给 Photoshop

## 本地编译与安装

> 本仓库遵循 MIT 许可，**不随仓库分发 Adobe 私有 Photoshop C++ SDK 或编译产物 `.8bf`**。

1. 从 [Adobe Developer Console](https://developer.adobe.com/console/downloads/ps) 免费下载 **Photoshop 插件和连接 SDK（Windows）**，解压至：
   ```
   third_party\photoshop_sdk\
   ```
2. 准备 `Microsoft.Web.WebView2` NuGet 包（`WebView2.h` 与 `x64\WebView2LoaderStatic.lib`）于 `third_party\webview2\`。
3. 需要 Visual Studio 2022（含「使用 C++ 的桌面开发」x64 工具链），在仓库根目录运行：
   ```powershell
   powershell -ExecutionPolicy Bypass -File ps-plugin\build.ps1 -Install
   ```
   脚本会编译出单文件零外部 DLL 依赖的 `CleanPlate.8bf` 与隐藏新建图层助手 `CleanPlateLayer.8li`，并自动安装到本机 Photoshop 的 `Plug-Ins\CleanPlate\` 目录。
4. 重启 Photoshop，打开任意 8/16 位 RGB 照片，点 **滤镜 → CleanPlate → CleanPlate…** 即可使用。
