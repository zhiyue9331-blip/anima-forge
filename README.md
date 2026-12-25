# Anima Forge

纯云端算力、零本地大模型权重的 Antigravity **Anima 2B 生图 + LoRA 炼丹 + 双模式一键改图** 合一工作台（MCP App 插件）。

## ✨ 核心特性

实测工作流见 [用 FaceDetailer 局部重绘眼睛](docs/FACEDETAILER-EYES.md)。

- **零本地 GPU / 零 GB 级模型占用**：本机仅运行极轻量的 Node.js MCP Server 与单文件 React 面板（总打包体积 < 1 MB），推理与炼丹全部运行在云端 Google Colab GPU（T4 / L4 / A100）或云端多模态绘图 API。
- **云端硬盘已有权重 100% 零下载复用**：
  - 默认自动双目录扫描 `MyDrive/Anima-Forge` 与 `MyDrive/Anima_LoRA_蓝海晴`（可在设置页自由扩展）；
  - 命中云盘已有的 `anima-base-v1.0`、`anima-aesthetic-v1.1`、`qwen_3_06b_base`、`qwen_image_vae` 以及 `comfyui_format/*.safetensors` 时，直接同步至 Colab 实例高速盘（或软链挂载）免重复联网下载；
  - 若本机已安装 Google Drive 桌面版（如 `G:\我的云端硬盘`），**无需开启 Colab GPU** 即可离线秒级扫描云盘模型清单并导入云盘历史出图。
- **零公网端口暴露通信底座**：复用官方 `google-colab-cli` PKCE OAuth 与 `127.0.0.1` 本地认证桥接（RuntimeProxy + Jupyter WS 双通道互备），支持无头一键开卡与 503 风控下的「网页开卡一键接管」。
- **单卡双态无缝切换 & 训完即测**：同一张 Colab GPU 在「无头 ComfyUI 生图 (`:8188`)」与「Anima LoRA 炼丹 (`kohya-ss/sd-scripts` `anima_train_network.py` + 2D VAE 加速 + `:8189` 实时遥测)」间自动释放显存切换，每轮自动转换 `comfyui_format` 同步云盘，支持一键切回 ComfyUI 现场试丹与 Watchdog 空闲自动停机防白烧 CU。
- **双模式一键改图 + 画廊父子版本树**：内置 HTML5 Canvas 局部涂抹遮罩画板（接远端 ComfyUI Inpaint）与免遮罩自然语言语义改图（联动 Antigravity 内置 Nano Banana / Gemini API / OpenAI GPT Image），所有改图产物自动构建父子版本树，原图永不丢失。

## 📁 目录结构

- [docs/DESIGN.md](docs/DESIGN.md) — 系统架构设计与状态机说明
- `packages/server/` — Node.js + TypeScript MCP Server（Colab 桥接调度、多绘图 Provider、画廊版本树、数据集备料）
- `packages/ui/` — React 19 + Vite + `@modelcontextprotocol/ext-apps` 单文件内联 MCP App 面板
- `plugin-bundle/` — Antigravity 标准插件包（含 `plugin.json`、`mcp_config.json`、`workers/colab_bridge.py`、`workers/remote_daemon.py`、`workflows/`、`skills/`、`rules/`）
- `scripts/install-plugin.mjs` — 一键部署插件至 `~/.gemini/config/plugins/anima-forge`

## 🚀 构建、安装与独立 WebUI 启动

```powershell
# 1. 安装依赖
npm install

# 2. 类型检查并构建单文件 UI + MCP/WebUI 双模服务
npm run typecheck
npm run build

# 3. 部署至本机 Antigravity 插件目录
npm run install:plugin

# 4. (可选) 作为独立本地浏览器 WebUI 全屏启动 (默认 http://127.0.0.1:7860，也可直接双击 start-webui.cmd)
npm run webui
```

### 🔌 外部模型 / 脚本向工作台写入提示词与参数

MCP 插件面板与独立浏览器 WebUI **共享同一份持久化草稿与画廊**，支持两种方式实时填入表单（SSE 0ms 实时推送 + 轮询双保障）：

- **MCP 工具调用**：调用 `anima_set_workbench`（支持 `prompt`、`negativePrompt`、`baseModel`、`loras`、`aspectRatio`、`steps`、`cfg`、`sampler`、`seed`、`edit`、`train` 等增量合并或重置覆盖）。
- **本地 REST 接口（WebUI 运行时）**：
  ```powershell
  Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:7860/api/workbench" -ContentType "application/json; charset=utf-8" -Body '{"prompt":"masterpiece, best quality, score_7, safe, lanhaiqing, 1girl, solo, starry night beach","aspectRatio":"2:3","steps":34}'
  ```
