---
name: anima-forge
description: >-
  驱动 Anima Forge 纯云端生图、Anima 2B LoRA 炼丹与双模式一键改图工作台。当用户需要打开生图/炼丹面板、
  管理 Colab GPU 算力、按 Anima (Cosmos DiT + Qwen3 0.6B) 规范润色提示词、为角色训练集批量特征解耦打标、
  诊断 LoRA 过拟合，或联动内置 Nano Banana 生图/改图入库画廊版本树时读取本技能。
---

# Anima Forge 协作技能指南

`Anima Forge` 通过 MCP Server (`anima-forge_forge`) 提供完整的云端算力调度、无头 ComfyUI 出图、Anima LoRA 训练与画廊版本树工具集。

## 1. 核心工具路由

- **打开可视化工作台**：调用 `open_anima_forge`（支持 `tab: "create" | "train" | "edit" | "gallery" | "settings"`，也可同时携带 `prompt`、`baseModel`、`loras`、`aspectRatio` 等参数一键打开并预填表单）。
- **启动或打开独立浏览器全屏 WebUI**：调用 `anima_open_webui`（在本地 `127.0.0.1:7860` 启动或复用独立 WebUI 并在系统默认浏览器打开，与 MCP 插件实时共享画廊、Colab 连接及工作台草稿，同时提供 `POST /api/workbench` 外部 REST 写入端点）。
- **将提示词与参数写入工作台（不直接启动生图）**：调用 `anima_set_workbench`（支持写入正向/负面提示词、底模、LoRA 权重数组、画面比例/精确宽高、步数、CFG、采样器、随机种子、内容分级与直通模式，以及 `edit` 改图配置与 `train` 炼丹配置；已打开的侧边栏面板和独立浏览器 WebUI 均会实时自动填入，方便用户审阅微调后手动滑动开始创作）。
- **查看 Colab 与云盘可复用权重**：调用 `anima_colab_status`（即使未开 Colab 卡，若本机挂载了 Google Drive 桌面版，也会立即列出云盘中现成可复用的 Anima 底模与 LoRA）。
- **连接 / 切换 / 释放 Colab GPU**：调用 `anima_colab_control`：
  - `action: "connect"`（无头申请 `T4 / L4 / A100`，若返回 503 风控提示用户网页连接 GPU 后执行 `action: "adopt"` 一键接管）；
  - `action: "switch_inference"`（炼完丹后在同一张卡停止训练器、装载最新 `comfyui_format` LoRA 并拉起无头 ComfyUI 现场试丹）；
  - `action: "unassign"`（主动释放 GPU 停止消耗 CU）。
- **Anima 2B / BYOK 云端生图**：调用 `anima_generate_image`（支持 `rating: "safe" | "sensitive" | "nsfw" | "explicit"`、`directDownload: true` 跳过云盘且阅后即焚远端缓存直存本机 `Downloads`，以及 `skipGallery: true` 无痕不入画廊）。
- **局部放大零损精修 / 涂抹重绘 / 语义改图**：
  - **修眼 / 修手 / 局部细节 (`editMode: "detailer"`)**：调用 `anima_set_workbench(tab="edit", edit={ editMode: "detailer", detailerTarget: "eyes" | "hands" | "custom", ... })` 预填改图画板供用户 `2×` 放大涂抹遮罩，或传入 `maskDataUrl` 调用 `anima_edit_image(editMode="detailer")`。引擎自动按遮罩包围盒扩边裁出上下文、放大至 `832` 超分重绘并以连续羽化权重像素级无损贴回（蒙版外 RGBA 误差恒为 `0`，杜绝全图 VAE 偏色；修手时切记剥离提示词中的五官/发型/头饰词，左右分立双手保持 `mergeRegions: false` 以逐只独立放大精修）。
  - **常规重绘 / 大结构语义改图**：调用 `anima_edit_image(editMode="inpaint" | "semantic")`，或针对大跨度错误肢体先调用内置 `image-generator` (Nano Banana) 修正大骨骼并 `anima_import_to_gallery(parentId=...)` 挂入版本树，再用 `detailer` 挂载角色 LoRA 统一回 Anima 笔触。

## 2. CircleStone Labs Anima 2B 提示词与采样黄金法则

- **标签格式**：全部使用英文小写，**用空格代替下划线**（仅 `score_7` 等分数词保留下划线）。支持英文标签与自然语言短句混合。
- **推荐正向质量前缀**：`masterpiece, best quality, score_7, safe, `（若挂载角色 LoRA，紧随其后放角色唯一触发词，如 `lanhaiqing, 1girl, solo, ...`）。
- **推荐负面提示词（含去游戏立绘贴纸白边）**：
  `worst quality, low quality, score_1, score_2, score_3, artist name, blurry, jpeg artifacts, chromatic aberration, outline, white outline, sticker, simple background, white background`
- **底模与采样器搭配**：
  - `anima-aesthetic-v1.1.safetensors`（推荐正式出图）：`30~36 Steps`，`CFG 4.0~4.5`，采样器 `er_sde`（线条锐利干净）或 `euler_a`（柔和 2.5D）。
  - `anima-turbo-v1.2b.safetensors`（极速试构图）：`10 Steps`，`CFG 1.0`，采样器 `euler`。

## 3. Anima 角色 LoRA 特征解耦打标与炼丹诊断

1. **特征解耦打标 (`anima_dataset_manage`)**：
   - 将唯一触发词固定在每条 `.txt` 首位（配合训练器 `keep_tokens = 1` + `shuffle_caption = true`）；
   - **固有特征内化**：角色恒定不变的发色、瞳色、瞳孔高光形状、基础体型不要在每张图里重复写，让模型将其深度绑定到触发词；
   - **可变特征显式标注**：每套不同服装、帽子配饰、发型变化（盘发/双马尾/散发）、背景以及立绘自带的 `white outline, sticker` 必须逐张如实写明，以便推理时自由换装去白边。
2. **炼丹参数与防过拟合诊断 (`anima_train_lora`)**：
   - 训练必须基于 **`anima-base-v1.0.safetensors`**，只训 DiT 主体（`--network_train_unet_only`），冻结 Qwen3-0.6B；
   - 推荐甜点：`Rank 32 / Alpha 16`、`AdamW8bit`、`LR 8e-5`、总步数控制在 **`1000 ~ 2000` 步**；
   - Anima 超过 `~2400` 步极易出现线条生硬与换装串衣，诊断时结合各轮次 `samples` 与 `lossHistory` 推荐中后段（通常 Epoch 6~10）平衡度最佳的 Checkpoint。
