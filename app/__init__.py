"""CleanPlate —— 本地 AI 去杂物工具。

核心基于 LaMa（Large Mask Inpainting）模型，并可选集成 SAM 2.1 语义选区与
PowerPaint-V1 混合/纯扩散精修，全程本地推理，照片不出本机。
LaMa 推理实现参考了开源项目 IOPaint（原 LaMa Cleaner，Sanster/IOPaint，Apache-2.0）的
模型封装方式，但去掉了其庞大的 Web/Gradio 依赖，保留精简高效的本地推理与选区链路。
"""

__version__ = "0.04"
__app_name__ = "CleanPlate"
