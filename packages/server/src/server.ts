#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema
} from "@modelcontextprotocol/sdk/types.js";
import { ColabManager } from "./colab/colabManager.js";
import { ConfigManager } from "./config.js";
import { GalleryStore, inspectImageDimensions } from "./gallery/galleryStore.js";
import { ProviderRegistry } from "./providers/index.js";
import { DatasetManager } from "./trainer/datasetManager.js";
import type { AnimaRating, LoraMount, ProviderId, WorkspaceTab } from "./types.js";

/**
 * 在宿主操作系统文件资源管理器中高亮定位本地文件（参数数组直调，绝不经由 shell 字符串拼接）
 */
function revealTrustedFileOnHost(trustedFilePath: string): void {
  const resolved = path.resolve(trustedFilePath);
  if (process.platform === "win32") {
    spawn("explorer.exe", [`/select,${resolved}`], { detached: true, stdio: "ignore" }).unref();
  } else if (process.platform === "darwin") {
    spawn("open", ["-R", resolved], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("xdg-open", [path.dirname(resolved)], { detached: true, stdio: "ignore" }).unref();
  }
}

const APP_RESOURCE_URI = "ui://anima-forge/app.html";

const config = new ConfigManager();
const gallery = new GalleryStore(config);
const colab = new ColabManager(config);
const datasets = new DatasetManager(config);
const providers = new ProviderRegistry(config, colab, gallery);

interface AsyncImageJob {
  id: string;
  kind: "generate" | "edit";
  status: "running" | "completed" | "failed";
  startedAt: number;
  item?: any;
  error?: string;
}

const activeJobs = new Map<string, AsyncImageJob>();

/**
 * 从远端 ComfyUI 最新日志行中提取实时采样步数百分比 (如 "56%|█████▋ | 18/32 [00:40<00:31, 2.27s/it]")
 */
async function extractLiveComfyProgress(startedAt: number): Promise<{ percent: number; label: string }> {
  try {
    const st = await colab.getStatus(false);
    const logs = st.recentLogs || [];
    for (let i = logs.length - 1; i >= Math.max(0, logs.length - 12); i--) {
      const line = logs[i];
      const m = line.match(/(\d+)%\|.*?\|\s*(\d+)\/(\d+)\s*\[([^\]]+)\]/);
      if (m) {
        const pct = Number(m[1]);
        const cur = Number(m[2]);
        const tot = Number(m[3]);
        const timing = m[4].split(",")[0] || "";
        return {
          percent: pct,
          label: `云端 GPU 采样中: ${cur} / ${tot} 步 (${pct}%) [${timing}]`
        };
      }
      if (line.includes("got prompt")) {
        break;
      }
    }
  } catch {
    // 忽略状态读取瞬时抖动
  }
  const elapsed = Math.round((Date.now() - startedAt) / 1000);
  return {
    percent: Math.min(15, elapsed),
    label: elapsed < 22 ? `正在装载 Anima 底模与 LoRA 至显存 (${elapsed}s)...` : `正在云端推理渲染中 (${elapsed}s)...`
  };
}

// 启动时若画廊为空且本机挂载了云端硬盘，自动导入云盘现有的蓝海晴/Anima 历史样图方便立即预览与改图
try {
  if (gallery.listAll().length === 0) {
    gallery.syncExistingDriveSamples();
  }
} catch {
  // 忽略冷启动导入异常
}

/**
 * 组装轻量级工作台快照（严格控制在 < 200KB，远低于 MCP App 1 MiB trajectory 上限）
 */
async function buildWorkspaceSnapshot(initialTab: WorkspaceTab = "create", probeCli = false) {
  const [colabStatus, assets] = await Promise.all([
    colab.getStatus(probeCli),
    colab.getMergedAssets()
  ]);

  return {
    initialTab,
    settings: config.getPublicSettings(),
    colab: colabStatus,
    assets,
    gallery: gallery.listAll().slice(0, 60),
    datasetProjects: datasets.listProjects()
  };
}

const server = new Server(
  {
    name: "anima-forge",
    version: "0.1.0"
  },
  {
    capabilities: {
      tools: {},
      resources: {}
    }
  }
);

const PANE_META = {
  ui: { resourceUri: APP_RESOURCE_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Anima Forge" },
      { type: "global", title: "Anima Forge" }
    ]
  }
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] }
};

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_RESOURCE_URI,
      name: "Anima Forge 云端生图·炼丹·改图工作台",
      description: "零本地大模型权重的 Anima 2B 生图、LoRA 炼丹与双模式改图交互面板",
      mimeType: "text/html;profile=mcp-app",
      _meta: {
        ui: {
          prefersBorder: false
        }
      }
    }
  ]
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  if (req.params.uri !== APP_RESOURCE_URI) {
    throw new Error(`未知资源 URI: ${req.params.uri}`);
  }
  const htmlPath = config.uiHtmlPath;
  const html = fs.existsSync(htmlPath)
    ? fs.readFileSync(htmlPath, "utf-8")
    : "<!doctype html><html><body><h3>Anima Forge UI 尚未构建，请运行 npm run build</h3></body></html>";

  return {
    contents: [
      {
        uri: APP_RESOURCE_URI,
        mimeType: "text/html;profile=mcp-app",
        text: html,
        _meta: {
          ui: {
            prefersBorder: false
          }
        }
      }
    ]
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "open_anima_forge",
      title: "Anima Forge",
      description:
        "打开 Anima Forge 纯云端生图、Anima LoRA 炼丹与一键改图工作台面板（可从侧边栏或全局视图启动，所有参数可选）。",
      inputSchema: {
        type: "object",
        properties: {
          tab: {
            type: "string",
            enum: ["create", "train", "edit", "gallery", "settings"],
            description: "初始打开的功能标签页"
          },
          probeColab: {
            type: "boolean",
            description: "是否立即查询 Google Colab OAuth 与活跃运行时状态"
          }
        }
      },
      _meta: PANE_META
    },
    {
      name: "anima_colab_status",
      title: "查询 Colab 与云盘权重状态",
      description:
        "查询 Google Colab 登录态、活跃 GPU 运行时、单卡双态模式（ComfyUI 生图 / LoRA 炼丹）以及 Google Drive 中可直接零下载复用的 Anima 底模与 LoRA 列表。",
      inputSchema: {
        type: "object",
        properties: {
          probeCli: {
            type: "boolean",
            description: "是否调用 google-colab-cli 实时探测云端会话（默认 true）"
          }
        }
      }
    },
    {
      name: "anima_colab_control",
      title: "调度 Colab GPU 与单卡双态切换",
      description:
        "执行 Colab 登录、一键申请 T4/L4/A100 GPU、一键接管网页已开 GPU、挂载云盘共享权重、切换生图/炼丹模式或释放算力停止计费。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "login",
              "connect",
              "adopt",
              "mount_drive",
              "switch_inference",
              "reload_loras",
              "stop_training",
              "unassign"
            ],
            description: "控制动作"
          },
          gpu: {
            type: "string",
            enum: ["T4", "L4", "A100"],
            description: "申请的 GPU 型号（默认 T4）"
          },
          highMem: {
            type: "boolean",
            description: "是否请求高内存机型"
          },
          endpoint: {
            type: "string",
            description: "指定要接管或释放的 Colab endpoint（可选）"
          },
          variants: {
            type: "array",
            items: { type: "string" },
            description: "需装载到 ComfyUI 的 Anima 扩散底模文件名列表"
          }
        },
        required: ["action"]
      }
    },
    {
      name: "anima_generate_image",
      title: "云端生图 (Anima / 多模型)",
      description:
        "使用云端 Colab Anima 2B（支持多 LoRA 挂载，直接复用云盘已有底模与蓝海晴等角色 LoRA）或 Gemini / OpenAI BYOK 接口生成图片并自动归档至本地画廊。",
      inputSchema: {
        type: "object",
        properties: {
          provider: {
            type: "string",
            enum: ["colab_anima", "gemini_api", "openai_image"],
            description: "绘图后端（默认 colab_anima）"
          },
          prompt: {
            type: "string",
            description: "正向提示词（Anima 推荐无下划线英文标签 + 自然语言组合，首位放质量词与角色触发词）"
          },
          negativePrompt: {
            type: "string",
            description: "负面提示词"
          },
          baseModel: {
            type: "string",
            description: "Anima 底模文件名，如 anima-aesthetic-v1.1.safetensors / anima-turbo-v1.2b.safetensors / anima-base-v1.0.safetensors"
          },
          loras: {
            type: "array",
            description: "要挂载的云盘 LoRA 列表",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                strengthModel: { type: "number" },
                strengthClip: { type: "number" }
              },
              required: ["name"]
            }
          },
          width: { type: "integer", description: "图像宽度 (512~1536，推荐竖图 832)" },
          height: { type: "integer", description: "图像高度 (512~1536，推荐竖图 1216)" },
          steps: { type: "integer", description: "采样步数 (Aesthetic 推荐 32，Turbo 推荐 10)" },
          cfg: { type: "number", description: "CFG 引导系数 (Aesthetic 推荐 4.5，Turbo 推荐 1.0)" },
          sampler: { type: "string", description: "采样器 (推荐 er_sde / euler_a / euler)" },
          seed: { type: "integer", description: "随机种子 (-1 为随机)" },
          rating: {
            type: "string",
            enum: ["safe", "sensitive", "nsfw", "explicit"],
            description: "Anima 原生内容分级标签（默认 safe；开启 NSFW 生成时可选 sensitive / nsfw / explicit）"
          },
          directDownload: {
            type: "boolean",
            description: "不传 Google Drive 云盘、自动抹除远端 ComfyUI 临时缓存，并将原图直接保存至本机系统 Downloads 下载目录"
          },
          skipGallery: {
            type: "boolean",
            description: "无痕模式：不写入本地工作台画廊历史（仅直存至本机 Downloads 下载目录）"
          }
        },
        required: ["prompt"]
      }
    },
    {
      name: "anima_edit_image",
      title: "一键改图 (局部重绘 / 语义修图)",
      description:
        "对画廊中的已有作品进行二次改图，自动建立父子版本树保留原图。支持 Colab ComfyUI 局部 Mask 重绘 (colab_anima) 与免遮罩自然语言语义改图 (gemini_api / openai_image)。",
      inputSchema: {
        type: "object",
        properties: {
          provider: {
            type: "string",
            enum: ["colab_anima", "gemini_api", "openai_image"]
          },
          sourceGalleryId: {
            type: "string",
            description: "画廊中原图作品的 ID"
          },
          prompt: {
            type: "string",
            description: "修改后的目标提示词或自然语言修图指令"
          },
          negativePrompt: { type: "string" },
          maskDataUrl: {
            type: "string",
            description: "可选：黑底白斑 PNG DataURL 遮罩（白色区域为局部重绘区）"
          },
          denoise: {
            type: "number",
            description: "重绘幅度 0.1~1.0（默认 0.65）"
          },
          baseModel: { type: "string" }
        },
        required: ["sourceGalleryId", "prompt"]
      }
    },
    {
      name: "anima_import_to_gallery",
      title: "归档外部或 Nano Banana 图片至画廊版本树",
      description:
        "将本机文件（如 Antigravity 内置 image-generator Nano Banana 生成的图片或云盘样图）导入 Anima Forge 画廊，可选绑定 parentId 挂接为改图子节点。",
      inputSchema: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
            description: "本地图片绝对路径"
          },
          prompt: {
            type: "string",
            description: "生成或改图提示词记录"
          },
          parentId: {
            type: "string",
            description: "若为改图产物，填入原图作品 ID 以挂入版本树"
          },
          provider: {
            type: "string",
            enum: ["antigravity_native", "colab_anima", "gemini_api", "openai_image"]
          }
        },
        required: ["filePath", "prompt"]
      }
    },
    {
      name: "anima_dataset_manage",
      title: "Anima 炼丹数据集检查、打标与云盘同步",
      description:
        "本地零 GPU 备料工具：检查数据集分辨率与比例、批量写入首位触发词特征解耦标签（适配 Anima Qwen3 0.6B），并一键同步到 Google Drive 供 Colab 训练。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["inspect", "save_captions", "sync_to_drive"]
          },
          projectName: {
            type: "string",
            description: "数据集项目名（如 lanhaiqing_v2）"
          },
          triggerWord: {
            type: "string",
            description: "角色或画风唯一触发词（自动锁定在标签首位）"
          },
          customDir: {
            type: "string",
            description: "可选：自定义本地素材文件夹路径"
          },
          captions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                fileName: { type: "string" },
                caption: { type: "string" }
              },
              required: ["fileName", "caption"]
            }
          }
        },
        required: ["action", "projectName"]
      }
    },
    {
      name: "anima_train_lora",
      title: "启动或监控云端 Anima LoRA 炼丹",
      description:
        "在当前 Colab GPU 上自动关闭 ComfyUI 释放显存，复用云盘 anima-base-v1.0 + qwen_3_06b_base + qwen_image_vae 启动 LoRA 训练，自动转换 ComfyUI 兼容格式并实时回传 Loss 与样图。",
      inputSchema: {
        type: "object",
        properties: {
          outputName: { type: "string", description: "输出 LoRA 名称（如 lanhaiqing_anima_v2）" },
          datasetDir: {
            type: "string",
            description: "Colab 上的云盘训练集路径（默认 /content/drive/MyDrive/Anima-Forge/datasets/<outputName>）"
          },
          triggerWord: { type: "string", description: "首位触发词" },
          numRepeats: { type: "integer", description: "单图重复次数（默认 5）" },
          maxTrainEpochs: { type: "integer", description: "总训练轮数（默认 10）" },
          saveEveryNEpochs: { type: "integer", description: "每几轮保存并采样预览图（默认 2）" },
          networkDim: { type: "integer", description: "LoRA Rank（推荐 16 或 32）" },
          networkAlpha: { type: "number", description: "LoRA Alpha（推荐 16）" },
          optimizer: {
            type: "string",
            enum: ["AdamW8bit", "Prodigy", "pytorch_optimizer.CAME"],
            description: "优化器（默认 AdamW8bit）"
          },
          learningRate: { type: "string", description: "学习率（默认 8e-5）" },
          autoUnassignAfterTrain: {
            type: "boolean",
            description: "完训且权重同步云盘后是否由 Watchdog 自动关机释放算力"
          }
        },
        required: ["outputName"]
      }
    },
    // ======================== App-Only 高频 UI 交互内部工具 ========================
    {
      name: "app_get_state",
      description: "获取工作台完整实时快照",
      inputSchema: {
        type: "object",
        properties: {
          probeCli: { type: "boolean" }
        }
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_get_gallery_image",
      description: "按作品 ID 读取画廊原图 DataURL 与版本树上下游",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" }
        },
        required: ["id"]
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_gallery_action",
      description: "画廊收藏、删除或一键从本机云盘导入历史样图",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["toggle_favorite", "delete", "sync_drive_samples"] },
          id: { type: "string" }
        },
        required: ["action"]
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_save_settings",
      description: "保存云盘共享目录、Watchdog 超时与 BYOK API 密钥配置",
      inputSchema: {
        type: "object",
        properties: {
          driveRoots: { type: "array", items: { type: "string" } },
          localDriveMount: { type: "string" },
          defaultGpu: { type: "string", enum: ["T4", "L4", "A100"] },
          highMem: { type: "boolean" },
          idleTimeoutMinutes: { type: "integer" },
          autoUnassignAfterTrain: { type: "boolean" },
          hfEndpoint: { type: "string" },
          defaultProvider: {
            type: "string",
            enum: ["colab_anima", "antigravity_native", "gemini_api", "openai_image"]
          },
          defaultBaseModel: { type: "string" },
          geminiModel: { type: "string" },
          openaiBaseUrl: { type: "string" },
          openaiModel: { type: "string" },
          geminiApiKey: { type: "string" },
          openaiApiKey: { type: "string" }
        }
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_get_train_sample",
      description: "读取远端 Colab 训练产出的预览验证样图 Base64",
      inputSchema: {
        type: "object",
        properties: {
          remotePath: { type: "string" }
        },
        required: ["remotePath"]
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_start_image_job",
      description: "异步启动云端生图或改图任务（立即返回 jobId，彻底避免长耗时采样触发 60s RPC 超时）",
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["generate", "edit"] },
          payload: { type: "object" }
        },
        required: ["kind", "payload"]
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_poll_image_job",
      description: "轮询异步生图/改图任务实时步数进度与完成结果",
      inputSchema: {
        type: "object",
        properties: {
          jobId: { type: "string" }
        },
        required: ["jobId"]
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_local_file_action",
      description: "将作品直接下载保存至本机 Downloads 文件夹，或在系统资源管理器中高亮打开本地文件位置",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["save_to_downloads", "reveal"] },
          id: { type: "string" }
        },
        required: ["action", "id"]
      },
      _meta: APP_ONLY_META
    }
  ]
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: rawArgs } = req.params;
  const args = (rawArgs || {}) as Record<string, any>;

  try {
    switch (name) {
      case "open_anima_forge": {
        const tab = (args.tab as WorkspaceTab) || "create";
        const snap = await buildWorkspaceSnapshot(tab, Boolean(args.probeColab));
        const ditCount = snap.assets.baseModels.filter((m) => m.category === "diffusion_models").length;
        return {
          content: [
            {
              type: "text",
              text:
                `Anima Forge 工作台已打开（当前标签页: ${tab}）。` +
                ` 已发现可复用云盘底模组件 ${snap.assets.baseModels.length} 个（含扩散主模型 ${ditCount} 个）、` +
                `ComfyUI 格式 LoRA ${snap.assets.loras.length} 个，画廊作品 ${snap.gallery.length} 张。`
            }
          ],
          structuredContent: snap
        };
      }

      case "anima_colab_status": {
        const [st, assets] = await Promise.all([
          colab.getStatus(args.probeCli !== false),
          colab.getMergedAssets()
        ]);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  loggedIn: st.loggedIn,
                  connected: st.connected,
                  mode: st.mode,
                  statusMessage: st.statusMessage,
                  gpu: st.gpu,
                  assignments: st.assignments,
                  reusableBaseModels: assets.baseModels.map((b) => `${b.name} (${b.sizeMb} MB)`),
                  reusableLoras: assets.loras.map((l) => `${l.name} (${l.sizeMb} MB)`),
                  trainJob: st.trainJob
                },
                null,
                2
              )
            }
          ],
          structuredContent: { colab: st, assets }
        };
      }

      case "anima_colab_control": {
        const action = String(args.action);
        let result: Record<string, unknown>;
        if (action === "login") {
          result = await colab.login();
        } else if (action === "connect") {
          result = await colab.connectRuntime({
            gpu: args.gpu,
            highMem: args.highMem,
            adoptExisting: false,
            variants: args.variants
          });
        } else if (action === "adopt") {
          result = await colab.connectRuntime({
            adoptExisting: true,
            endpoint: args.endpoint,
            variants: args.variants
          });
        } else if (action === "mount_drive") {
          result = await colab.triggerDriveMount();
        } else if (action === "switch_inference") {
          result = await colab.switchToInference(args.variants);
        } else if (action === "reload_loras") {
          result = await colab.reloadLoras();
        } else if (action === "stop_training") {
          result = await colab.stopTraining();
        } else if (action === "unassign") {
          result = await colab.unassignRuntime();
        } else {
          throw new Error(`不支持的控制动作: ${action}`);
        }
        const snap = await buildWorkspaceSnapshot("create", false);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: { result, snapshot: snap }
        };
      }

      case "anima_generate_image": {
        const loras: LoraMount[] = Array.isArray(args.loras)
          ? args.loras.map((l: any) => ({
              name: String(l.name),
              strengthModel: Number(l.strengthModel ?? 0.9),
              strengthClip: Number(l.strengthClip ?? l.strengthModel ?? 0.9)
            }))
          : [];
        const item = await providers.generate({
          provider: args.provider as ProviderId | undefined,
          prompt: String(args.prompt),
          negativePrompt: args.negativePrompt,
          baseModel: args.baseModel,
          loras,
          width: args.width,
          height: args.height,
          steps: args.steps,
          cfg: args.cfg,
          sampler: args.sampler,
          seed: args.seed,
          rating: args.rating as AnimaRating | undefined,
          directDownload: Boolean(args.directDownload),
          skipGallery: Boolean(args.skipGallery)
        });
        const storageDesc = item.ephemeral
          ? `🔒 无痕直下成功（未上传云盘 · 未写入画廊 · 远端临时缓存已抹除）！\n- 直下本机路径: ${item.downloadPath || item.filePath}`
          : item.downloadPath
            ? `✅ 生图成功（未上传云盘 · 已直存本机下载目录并归档本地画廊）！\n- 直下本机路径: ${item.downloadPath}`
            : `✅ 生图成功并已入库画廊！\n- 本地路径: ${item.filePath}`;
        return {
          content: [
            {
              type: "text",
              text: `${storageDesc}\n- 作品 ID: ${item.id}\n- 分辨率: ${item.width}x${item.height}\n- 底模: ${item.baseModel}`
            }
          ],
          structuredContent: { item }
        };
      }

      case "anima_edit_image": {
        const item = await providers.edit({
          provider: args.provider as ProviderId | undefined,
          sourceGalleryId: String(args.sourceGalleryId),
          prompt: String(args.prompt),
          negativePrompt: args.negativePrompt,
          maskDataUrl: args.maskDataUrl,
          denoise: args.denoise,
          baseModel: args.baseModel
        });
        return {
          content: [
            {
              type: "text",
              text: `✅ 改图成功并已挂入版本树！\n- 新作品 ID: ${item.id} (父节点: ${item.parentId})\n- 模式: ${item.mode}\n- 本地路径: ${item.filePath}`
            }
          ],
          structuredContent: { item }
        };
      }

      case "anima_import_to_gallery": {
        const fp = String(args.filePath);
        if (!fs.existsSync(fp)) {
          throw new Error(`要导入的图片文件不存在: ${fp}`);
        }
        const buf = fs.readFileSync(fp);
        const dims = inspectImageDimensions(buf);
        const rawExt = path.extname(fp).toLowerCase();
        const ext = (rawExt === ".webp" ? ".webp" : rawExt === ".jpg" || rawExt === ".jpeg" ? ".jpg" : ".png") as
          | ".png"
          | ".webp"
          | ".jpg";
        const item = gallery.saveImage({
          imageBuffer: buf,
          ext,
          parentId: args.parentId || null,
          provider: (args.provider as ProviderId) || "antigravity_native",
          mode: args.parentId ? "semantic_edit" : "import",
          prompt: String(args.prompt),
          editInstruction: args.parentId ? String(args.prompt) : undefined,
          baseModel: args.provider === "antigravity_native" ? "nano-banana" : "imported",
          width: dims.width,
          height: dims.height
        });
        return {
          content: [
            {
              type: "text",
              text: `✅ 已将图片归档至 Anima Forge 画廊 (ID: ${item.id}, 父节点: ${item.parentId || "根节点"})`
            }
          ],
          structuredContent: { item }
        };
      }

      case "anima_dataset_manage": {
        const action = String(args.action);
        const projectName = String(args.projectName);
        const triggerWord = String(args.triggerWord || projectName);
        if (action === "inspect") {
          const summary = datasets.inspectProject(projectName, triggerWord, args.customDir);
          return {
            content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
            structuredContent: { summary }
          };
        }
        if (action === "save_captions") {
          const summary = datasets.saveCaptions(projectName, triggerWord, args.captions || [], args.customDir);
          return {
            content: [
              {
                type: "text",
                text: `✅ 已更新 ${projectName} 的标签文件（共 ${summary.captionedCount}/${summary.totalImages} 张已打标，首位触发词: ${triggerWord}）`
              }
            ],
            structuredContent: { summary }
          };
        }
        if (action === "sync_to_drive") {
          const syncRes = datasets.syncToLocalGoogleDrive(projectName, args.customDir);
          return {
            content: [
              {
                type: "text",
                text: `☁️ 已同步 ${syncRes.syncedFiles} 个文件至云端硬盘: ${syncRes.driveTargetDir}\nColab 训练读取路径: ${syncRes.colabDatasetPath}`
              }
            ],
            structuredContent: syncRes
          };
        }
        throw new Error(`未知数据集操作: ${action}`);
      }

      case "anima_train_lora": {
        const settings = config.getSettings();
        const outputName = String(args.outputName).trim();
        const payload = {
          output_name: outputName,
          dataset_dir:
            args.datasetDir || `${settings.driveRoots[0].replace(/\/$/, "")}/datasets/${outputName}`,
          trigger_word: args.triggerWord || outputName,
          num_repeats: args.numRepeats ?? 5,
          max_train_epochs: args.maxTrainEpochs ?? 10,
          save_every_n_epochs: args.saveEveryNEpochs ?? 2,
          network_dim: args.networkDim ?? 32,
          network_alpha: args.networkAlpha ?? 16,
          optimizer: args.optimizer || "AdamW8bit",
          learning_rate: args.learningRate || "8e-5",
          auto_unassign_after_train: args.autoUnassignAfterTrain ?? settings.autoUnassignAfterTrain
        };
        const res = await colab.switchToTraining(payload);
        return {
          content: [
            {
              type: "text",
              text: `🔥 已向 Colab 双态守护进程下发 Anima LoRA 炼丹任务 (${outputName})：${JSON.stringify(res)}`
            }
          ],
          structuredContent: { result: res, payload }
        };
      }

      case "app_get_state": {
        const snap = await buildWorkspaceSnapshot("create", Boolean(args.probeCli));
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: snap
        };
      }

      case "app_get_gallery_image": {
        const id = String(args.id);
        const data = gallery.readImageDataUrl(id);
        if (!data) {
          throw new Error(`未找到画廊图片: ${id}`);
        }
        const lineage = gallery.getLineage(id);
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            item: data.item,
            dataUrl: data.dataUrl,
            lineage
          }
        };
      }

      case "app_gallery_action": {
        const act = String(args.action);
        if (act === "toggle_favorite") {
          const updated = gallery.toggleFavorite(String(args.id));
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { updated, gallery: gallery.listAll().slice(0, 60) }
          };
        }
        if (act === "delete") {
          const ok = gallery.deleteItem(String(args.id));
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { ok, gallery: gallery.listAll().slice(0, 60) }
          };
        }
        if (act === "sync_drive_samples") {
          const count = gallery.syncExistingDriveSamples();
          return {
            content: [{ type: "text", text: `已从云盘导入 ${count} 张历史作品` }],
            structuredContent: { imported: count, gallery: gallery.listAll().slice(0, 60) }
          };
        }
        throw new Error(`未知画廊操作: ${act}`);
      }

      case "app_save_settings": {
        const saved = config.saveSettings(args);
        const assets = await colab.getMergedAssets();
        return {
          content: [{ type: "text", text: "设置已保存" }],
          structuredContent: { settings: saved, assets }
        };
      }

      case "app_get_train_sample": {
        const remotePath = String(args.remotePath);
        const res = await colab.requestRemote(
          8189,
          `/sample-image?path=${encodeURIComponent(remotePath)}`,
          { timeoutMs: 20_000 }
        );
        const pkt = (await res.json()) as { ok?: boolean; mime?: string; data_b64?: string; error?: string };
        if (!pkt.ok || !pkt.data_b64) {
          throw new Error(pkt.error || "读取训练样图失败");
        }
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            dataUrl: `data:${pkt.mime || "image/png"};base64,${pkt.data_b64}`
          }
        };
      }

      case "app_start_image_job": {
        const kind = args.kind === "edit" ? "edit" : "generate";
        const p = (args.payload || {}) as Record<string, any>;
        const jobId = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
        const job: AsyncImageJob = {
          id: jobId,
          kind,
          status: "running",
          startedAt: Date.now()
        };
        activeJobs.set(jobId, job);

        (async () => {
          try {
            if (kind === "generate") {
              const loras: LoraMount[] = Array.isArray(p.loras)
                ? p.loras.map((l: any) => ({
                    name: String(l.name),
                    strengthModel: Number(l.strengthModel ?? 0.9),
                    strengthClip: Number(l.strengthClip ?? l.strengthModel ?? 0.9)
                  }))
                : [];
              job.item = await providers.generate({
                provider: p.provider as ProviderId | undefined,
                prompt: String(p.prompt),
                negativePrompt: p.negativePrompt,
                baseModel: p.baseModel,
                loras,
                width: p.width,
                height: p.height,
                steps: p.steps,
                cfg: p.cfg,
                sampler: p.sampler,
                seed: p.seed,
                rating: p.rating as AnimaRating | undefined,
                directDownload: Boolean(p.directDownload),
                skipGallery: Boolean(p.skipGallery)
              });
            } else {
              job.item = await providers.edit({
                provider: p.provider as ProviderId | undefined,
                sourceGalleryId: String(p.sourceGalleryId),
                prompt: String(p.prompt),
                negativePrompt: p.negativePrompt,
                maskDataUrl: p.maskDataUrl,
                denoise: p.denoise,
                baseModel: p.baseModel
              });
            }
            job.status = "completed";
          } catch (e: unknown) {
            job.status = "failed";
            job.error = e instanceof Error ? e.message : String(e);
          }
        })();

        return {
          content: [{ type: "text", text: "started" }],
          structuredContent: { jobId }
        };
      }

      case "app_poll_image_job": {
        const jobId = String(args.jobId);
        const job = activeJobs.get(jobId);
        if (!job) {
          throw new Error(`未找到生图任务: ${jobId}`);
        }
        if (job.status === "completed") {
          activeJobs.delete(jobId);
          return {
            content: [{ type: "text", text: "completed" }],
            structuredContent: { status: "completed", item: job.item, percent: 100, label: "渲染完成！" }
          };
        }
        if (job.status === "failed") {
          activeJobs.delete(jobId);
          return {
            content: [{ type: "text", text: "failed" }],
            structuredContent: { status: "failed", error: job.error || "云端推理失败" }
          };
        }
        const prog = await extractLiveComfyProgress(job.startedAt);
        return {
          content: [{ type: "text", text: "running" }],
          structuredContent: { status: "running", percent: prog.percent, label: prog.label }
        };
      }

      case "app_local_file_action": {
        const act = String(args.action);
        const id = String(args.id);
        if (act === "save_to_downloads") {
          const exported = gallery.exportToDownloads(id);
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: {
              ok: true,
              downloadPath: exported.downloadPath,
              item: exported.item
            }
          };
        }
        if (act === "reveal") {
          const item = gallery.getById(id);
          if (!item) {
            throw new Error(`未找到作品记录: ${id}`);
          }
          const targetPath =
            item.downloadPath && fs.existsSync(item.downloadPath) ? item.downloadPath : item.filePath;
          if (!fs.existsSync(targetPath)) {
            throw new Error(`本地文件不存在: ${targetPath}`);
          }
          revealTrustedFileOnHost(targetPath);
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { ok: true, revealedPath: targetPath }
          };
        }
        throw new Error(`未知本地文件操作: ${act}`);
      }

      default:
        throw new Error(`未知工具: ${name}`);
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: "text", text: `❌ ${msg}` }],
      structuredContent: { error: msg }
    };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`Anima Forge MCP Server 启动失败: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
