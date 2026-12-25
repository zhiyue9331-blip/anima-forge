# Anima Forge — 纯云端 AI 生图、LoRA 炼丹与一键改图合一工作台

> **核心原则**：零本地独显推理、零本地大模型权重占用。本机仅运行极轻量的 Antigravity MCP App 插件与作品画廊，全部推理、炼丹与大模型权重均托管在云端（Google Colab GPU + Google Drive / HuggingFace + 云端绘图 API）。

---

## 1. 产品定位与设计红线

| 维度 | 设计约束 |
| :--- | :--- |
| **本机算力** | 零本地 GPU 依赖，不安装 PyTorch / 本地 ComfyUI |
| **本机存储** | 仅存插件代码、成品画廊（PNG/WebP + 元数据）、整理中的轻量数据集与云端模型索引；**不落盘任何 GB 级底模/VAE/TE** |
| **云端算力** | Google Colab GPU（T4 / L4 / A100）负责 Anima 生图、局部重绘与 LoRA 炼丹；云端多模态模型负责语义级一键改图 |
| **安全与网络** | 复用 Google 官方 `google-colab-cli` OAuth 协议与认证 WebSocket，默认采用 **HTTP-over-WS 本地桥接**，**零公网端口暴露** |
| **费用保护** | 内置 Watchdog 守护进程：空闲超时或训练完成并确认权重落盘后，自动释放 Colab 运行时，防止白烧 CU |

---

## 2. 总体系统架构

```mermaid
flowchart TD
    subgraph Local["本机（极轻量 · 零大模型权重）"]
        UI["Antigravity MCP App 面板\n(生图 / 炼丹 / 一键改图 / 画廊)"]
        Agent["Antigravity Agent\n(润色提示词 / 批量打标 / 盯过拟合 / 联动 Nano Banana)"]
        Server["Node.js MCP Server\n(任务编排 / Provider 路由 / 画廊索引)"]
        Bridge["本地 HTTP-over-WS Bridge\n(127.0.0.1 随机端口 · 零公网暴露)"]
        UvCLI["uv + colab_bridge.py\n(google-colab-cli OAuth & 控制面)"]
    end

    subgraph CloudColab["Google Colab GPU (T4 / L4 / A100)"]
        Kernel["Jupyter Python Kernel\n(官方认证 WebSocket)"]
        Daemon["单卡双态守护进程 (GPU Switcher)"]
        Comfy["生图 / 局部重绘模式\n(无头 ComfyUI :8188)"]
        Trainer["炼丹模式\n(musubi-tuner + 状态服务 :8189)"]
        Watchdog["Watchdog 看门狗\n(空闲 / 完训自动 unassign)"]
    end

    subgraph CloudStorage["云端存储与多模态 API"]
        Drive["Google Drive / HuggingFace\n(Anima 底模 / Qwen3 / VAE / LoRA 权重)"]
        CloudAPI["云端绘图与语义改图\n(Antigravity 内置 Nano Banana / Gemini API / GPT Image BYOK)"]
    end

    UI <--> Server
    Agent <--> Server
    Server --> UvCLI
    Server <--> Bridge
    Bridge <-->|Jupyter execute_request| Kernel
    Kernel --> Daemon
    Daemon -->|模式 A| Comfy
    Daemon -->|模式 B| Trainer
    Daemon --> Watchdog
    Comfy <--> Drive
    Trainer <--> Drive
    Server <--> CloudAPI
```

---

## 3. 核心模块详细设计

### 3.1 Colab 调度与零公网通信底座（复用并精简 `ai-image-studio`）
* **登录与多账号**：通过 `uv` 按需调用 `google-colab-cli`，读取其公开 OAuth 配置完成 PKCE 登录，Token 仅加密保存在本地插件数据目录（Windows DPAPI / POSIX `0o600`），不暴露给模型上下文。
* **开卡与接管**：
  * 支持无头直接申请 `T4 / L4 / A100`（含 `high_mem`）；
  * 当 Google `/tun/m/assign` 返回 503 时，无缝引导用户“网页开卡并一键接管”。
* **稳定性保障**：每 5 分钟自动 `keep-alive`，每 45 分钟无感续期重连；所有长耗时任务均以 `start_new_session=True` 独立后台运行，本机休眠或断网不影响云端训练。
* **双向传输策略**：
  * **控制流 / 日志 / 轻量图片（< 16 MB）**：走 `127.0.0.1` HTTP-over-WS 桥接（零公网暴露）。
  * **大文件（数据集压缩包 / 底模 / LoRA 权重）**：走 Google Drive 挂载或 `rclone` / HuggingFace `hf_transfer` 直传，不走 WebSocket。

---

### 3.2 单卡双态切换（生图 ↔ 炼丹无缝衔接）

同一台 Colab GPU 机器维护清晰的状态机，避免显存冲突与重复开卡：

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> provisioning: 一键开卡 / 网页接管
    provisioning --> ready_inference: 启动无头 ComfyUI
    provisioning --> ready_training: 启动炼丹守护服务
    ready_inference --> switching: 切换到炼丹
    switching --> ready_training: 停止 ComfyUI 释放显存 → 启动训练
    ready_training --> switching_back: 炼完试丹
    switching_back --> ready_inference: 停止训练 → 挂载新 LoRA 启动 ComfyUI
    ready_inference --> idle: 手动停机 / 空闲 Watchdog
    ready_training --> idle: 完训落盘后自动 unassign
```

* **最大爽点（训完即测）**：Anima LoRA 训完落盘到 Drive 后，一键点“现场试丹”，直接在同一张卡上切回 ComfyUI 并自动选中刚出锅的 `.safetensors` 跑测试图，确认效果后再释放算力。

---

### 3.3 Anima 专属 LoRA 炼丹炉

针对 **Anima 2B（Cosmos DiT + Qwen3 0.6B）** 的特性做深度默认优化：

1. **本地 Agent 备料流水线（零 GPU 消耗）**
   * 检查图片分辨率、长宽比与重复图；
   * 自动生成 Qwen3 友好的混合标签（自然语言描述 + 核心特征词 + 固定触发词）；
   * 一键同步数据集到 Google Drive 指定目录（如 `MyDrive/Anima-Forge/datasets/<project>/`）。
2. **远端低显存预处理与训练（`kohya-ss/musubi-tuner`）**
   * 首次开卡用 `uv pip install` 加速装环境，底模缓存到 Drive 避免重复下载；
   * 训练前自动执行 **Latent + Text Embedding 预缓存**，将显存需求压至 6~8 GB（T4 可跑，L4 飞快）；
   * **默认推荐预设**：
     * 分辨率：`1024 × 1024`（开启分桶）
     * 训练范围：只训 DiT 主体，冻结 Qwen3 Text Encoder
     * Rank / Alpha：`16/16` 或 `32/16`
     * 优化器：`AdamW8bit` / `CAME`
     * 步数：`1200 ~ 2000` 步（默认每 `200~300` 步存一次 Checkpoint 并用固定 Seed 生成 2 张预览样图）
3. **实时监控与防过拟合辅助**
   * 远端轻量 HTTP 服务（`:8189`）实时吐出 `step / total_steps / loss / lr / eta / samples`；
   * 面板实时绘制 Loss 曲线并横向对比各阶段样图；
   * Antigravity Agent 可直接读取样图与 Loss，辅助判断欠拟合或过拟合（Anima 超过 ~2400 步易僵硬），建议最佳 Checkpoint 或提前早停。

---

### 3.4 一键改图（双模式 + 画廊版本树）

在画廊选中任意成品图，支持两种改图入口，产物以**父子版本树**归档，原图永不丢失：

1. **局部涂抹改图（Colab ComfyUI Inpaint / Img2Img）**
   * 面板内置轻量 Canvas 遮罩画笔（涂抹/擦除/笔刷大小/羽化）；
   * 发送原图 + Mask + 局部修改提示词 + 重绘幅度（Denoise），走远端 ComfyUI 局部重绘工作流。
2. **语义级一键改图（免遮罩自然语言修图）**
   * 适合换装、改表情、换背景、修手、调光影；
   * 直接把原图 + 中文修改指令路由给云端多模态模型（Nano Banana / GPT Image），无需涂抹 Mask。

---

### 3.5 多云端绘图后端接入（统一 Provider Adapter）

所有绘图与改图能力统一封装为 `ImageProvider` 接口，方便按场景切换：

| Provider ID | 底层通道 | 适用场景 | 鉴权 / 计费方式 |
| :--- | :--- | :--- | :--- |
| `colab_anima` | Colab GPU + 无头 ComfyUI | Anima 二次元生图、LoRA 试丹、局部 Mask 重绘 | Google Colab 算力（CU / 免费额度） |
| `antigravity_native` | 联动 Antigravity 内置 `image-generator` (Nano Banana) | 零配置快速出图、自然语言语义改图、画廊直通归档 | 复用当前 Antigravity 账号能力 |
| `gemini_api` | Google Gemini Image API (`gemini-*-image`) | 独立直调 Nano Banana 系列生图与改图 | BYOK（用户自带 Gemini API Key） |
| `openai_image` | OpenAI Images API (`gpt-image-1`) | 高指令遵循生图、透明底、`/v1/images/edits` 改图 | BYOK（用户自带 OpenAI Key 或兼容中转） |

> **关于网页订阅（Google One / ChatGPT Plus）的边界说明**：不采用逆向网页 Cookie 抓包方案（存在封号风险与风控失效问题），统一采用上述官方/规范通道（Antigravity 原生联动 + BYOK API）。

---

## 4. 建议目录结构

```text
anima-forge/
├── docs/
│   └── DESIGN.md                 # 本架构设计文档
├── packages/
│   ├── server/                   # Node.js MCP Server
│   │   └── src/
│   │       ├── colab/            # Colab OAuth / 控制面 / WS 隧道 / HTTP 桥接
│   │       ├── providers/        # 统一绘图后端 (colab_anima / gemini / openai / native)
│   │       ├── trainer/          # 数据集管理 / 训练配置生成 / 进度监控
│   │       ├── gallery/          # 本地画廊元数据与版本树管理
│   │       └── server.ts         # MCP 工具与资源入口
│   └── ui/                       # React + Vite MCP App 面板
│       └── src/
│           ├── tabs/             # Create / Train / Edit / Gallery / Settings
│           └── components/       # Colab 抽屉 / Mask 画板 / Loss 图表 / 样图对比器
├── plugin-bundle/
│   ├── plugin.json               # Antigravity 插件清单
│   ├── mcp_config.json
│   ├── skills/                   # Agent 协作技能 (打标 / 配参 / 判过拟合 / 联动生图)
│   ├── workers/
│   │   ├── colab_bridge.py       # google-colab-cli 桥接脚本
│   │   └── remote_daemon.py      # Colab 远端双态控制器 (ComfyUI + musubi-tuner + Watchdog)
│   └── workflows/                # Anima 生图 / LoRA 加载 / Inpaint ComfyUI API JSON
└── scripts/                      # 安装与部署脚本
```

---

## 5. 分阶段开发路线

* **阶段 1：Colab 底座 + Anima 生图与画廊（MVP）**
  * 搭建项目骨架与 Antigravity 插件包；
  * 抽离干净的 Colab 直连与 HTTP-over-WS 桥接层；
  * 实现 Anima 2B 一键冷启动（Drive 缓存 / HF 直拉）、文生图、多 LoRA 挂载与画廊归档。
* **阶段 2：Anima 炼丹炉 + 同卡“训完即测”**
  * 实现本地数据集面板与 Agent 自动打标 Skill；
  * 上线远端 `remote_daemon.py`（支持生图 ↔ 炼丹显存切换、`musubi-tuner` 缓存与训练、`:8189` 状态接口）；
  * 面板增加 Loss 曲线、分步样图横向对比、完训自动关机 Watchdog 与“一键切回 ComfyUI 试丹”。
* **阶段 3：一键改图与版本树**
  * 画廊支持父子版本树；
  * 面板集成轻量 Mask 涂抹画板（接 Colab ComfyUI Inpaint）；
  * 接入自然语言语义改图流程。
* **阶段 4：云端多模型扩展（附加题）**
  * 打通 `antigravity_native`（内置 Nano Banana 联动入库画廊）；
  * 接入 `gemini_api` 与 `openai_image`（BYOK）设置页与统一路由。

---

## 6. 开工前待确认的小细节

1. **项目文件夹名称**：目前暂定为 `anima-forge`，你希望保持这个名字还是换一个？
2. **Google Drive 默认目录**：暂定为 `MyDrive/Anima-Forge/`（下分 `models/`、`datasets/`、`loras/`），是否需要自定义？
3. **阶段 1 的优先体验**：你希望阶段 1 先做**纯命令行 + MCP 工具跑通**再画前端面板，还是**前后端最小面板同步出**？
