import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  App as McpApp,
  applyDocumentTheme,
  applyHostStyleVariables
} from "@modelcontextprotocol/ext-apps";
import { ColabDrawer } from "./components/ColabDrawer";
import { CreateTab } from "./tabs/CreateTab";
import { EditTab } from "./tabs/EditTab";
import { GalleryTab } from "./tabs/GalleryTab";
import { SettingsTab } from "./tabs/SettingsTab";
import { TrainTab } from "./tabs/TrainTab";
import type { GalleryItem, ProviderId, WorkspaceSnapshot, WorkspaceTab } from "./types";

export const App: React.FC = () => {
  const mcpRef = useRef<McpApp | null>(null);
  const [connectedHost, setConnectedHost] = useState(false);
  const [canMessage, setCanMessage] = useState(false);
  const [canOpenLinks, setCanOpenLinks] = useState(false);

  const [tab, setTab] = useState<WorkspaceTab>("create");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [jobProgress, setJobProgress] = useState<{ percent: number; label: string } | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerInfo, setBannerInfo] = useState<string | null>(null);

  const [reuseSeedItem, setReuseSeedItem] = useState<GalleryItem | null>(null);
  const [editTargetItem, setEditTargetItem] = useState<GalleryItem | null>(null);

  const applySnapshot = useCallback((raw: unknown, honorInitialTab = false) => {
    if (!raw || typeof raw !== "object") return;
    const data = raw as Partial<WorkspaceSnapshot> & { snapshot?: WorkspaceSnapshot };
    const snap = data.snapshot || (data.settings && data.colab ? (data as WorkspaceSnapshot) : null);
    if (snap) {
      setSnapshot(snap);
      if (honorInitialTab && snap.initialTab) {
        setTab(snap.initialTab);
      }
    }
  }, []);

  useEffect(() => {
    const app = new McpApp({ name: "Anima Forge", version: "0.1.0" }, {});
    mcpRef.current = app;

    // 严格在 connect() 之前注册所有事件处理器，避免丢失初始通知
    app.ontoolinput = ({ arguments: args }) => {
      if (args && typeof args === "object" && "tab" in args && typeof args.tab === "string") {
        setTab(args.tab as WorkspaceTab);
      }
    };

    app.ontoolresult = (result) => {
      if (result.isError) {
        const errObj = result.structuredContent as { error?: string } | undefined;
        setBannerError(errObj?.error || "工具调用发生异常");
      } else {
        applySnapshot(result.structuredContent, true);
      }
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    app
      .connect()
      .then(async () => {
        setConnectedHost(true);
        const ctx = app.getHostContext();
        if (ctx?.theme) applyDocumentTheme(ctx.theme);
        if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

        const caps = app.getHostCapabilities();
        setCanMessage(Boolean(caps?.message));
        setCanOpenLinks(Boolean(caps?.openLinks));

        // 首次连接后探测真实 Colab 登录与运行时状态
        try {
          const res = await app.callServerTool({ name: "app_get_state", arguments: { probeCli: true } });
          if (!res.isError) {
            applySnapshot(res.structuredContent, false);
          }
        } catch {
          // 忽略初始兜底异常
        }
      })
      .catch((err) => {
        setBannerError(`MCP App 宿主连接失败: ${err instanceof Error ? err.message : String(err)}`);
      });
  }, [applySnapshot]);

  // 等待浏览器 OAuth 授权回调期间，每 3 秒自动检测一次登录状态
  useEffect(() => {
    if (!connectedHost || snapshot?.colab.loggedIn || !snapshot?.colab.pendingAuthUrl) return;
    const timer = setInterval(async () => {
      try {
        const res = await mcpRef.current?.callServerTool({
          name: "app_get_state",
          arguments: { probeCli: true }
        });
        if (res && !res.isError) {
          const sc = res.structuredContent as WorkspaceSnapshot | undefined;
          if (sc) {
            applySnapshot(sc, false);
            if (sc.colab.loggedIn) {
              setBannerInfo("✅ Google Colab OAuth 授权成功！现在可以点击「一键开卡并装载云盘 Anima」了。");
            }
          }
        }
      } catch {
        // 忽略轮询抖动
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [connectedHost, snapshot?.colab.loggedIn, snapshot?.colab.pendingAuthUrl, applySnapshot]);

  // 训练进行中、挂载云盘授权中或正在切换状态时每 4 秒自动刷新一次遥测面板
  useEffect(() => {
    const mode = snapshot?.colab.mode;
    const isBusyRemote =
      Boolean(snapshot?.colab.pendingDriveAuthUrl) ||
      snapshot?.colab.trainJob?.active ||
      mode === "provisioning" ||
      mode === "switching" ||
      mode === "switching_back";
    if (!connectedHost || !isBusyRemote) return;

    const timer = setInterval(async () => {
      try {
        const res = await mcpRef.current?.callServerTool({
          name: "app_get_state",
          arguments: { probeCli: false }
        });
        if (res && !res.isError) applySnapshot(res.structuredContent, false);
      } catch {
        // 忽略轮询瞬时抖动
      }
    }, 4000);
    return () => clearInterval(timer);
  }, [
    connectedHost,
    snapshot?.colab.mode,
    snapshot?.colab.pendingDriveAuthUrl,
    snapshot?.colab.trainJob?.active,
    applySnapshot
  ]);

  const callTool = async (toolName: string, args: Record<string, unknown> = {}): Promise<Record<string, any> | null> => {
    if (!mcpRef.current) return null;
    setBannerError(null);
    setBusy(true);
    try {
      const res = await mcpRef.current.callServerTool({ name: toolName, arguments: args });
      const sc = (res.structuredContent || {}) as Record<string, any>;
      if (res.isError) {
        setBannerError(sc.error || "执行失败");
        return null;
      }
      applySnapshot(sc, false);
      return sc;
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setBusy(false);
    }
  };

  /**
   * 异步提交并轮询长耗时生图/改图任务（彻底规避 MCP 单次 tools/call 60 秒 RPC 超时，并实时展示采样步数进度条）
   */
  const runAsyncImageJob = async (
    kind: "generate" | "edit",
    payload: Record<string, unknown>
  ): Promise<GalleryItem | null> => {
    if (!mcpRef.current) return null;
    setBannerError(null);
    setBusy(true);
    setJobProgress({ percent: 4, label: "已提交云端 GPU 队列，正在初始化采样..." });
    try {
      const startRes = await mcpRef.current.callServerTool({
        name: "app_start_image_job",
        arguments: { kind, payload }
      });
      const startSc = (startRes.structuredContent || {}) as { jobId?: string; error?: string };
      if (startRes.isError || !startSc.jobId) {
        setBannerError(startSc.error || "启动云端生图任务失败");
        return null;
      }

      const jobId = startSc.jobId;
      const deadline = Date.now() + 360_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1800));
        const pollRes = await mcpRef.current.callServerTool({
          name: "app_poll_image_job",
          arguments: { jobId }
        });
        const pollSc = (pollRes.structuredContent || {}) as {
          status?: string;
          percent?: number;
          label?: string;
          item?: GalleryItem;
          error?: string;
        };
        if (pollRes.isError || pollSc.status === "failed") {
          setBannerError(pollSc.error || "云端生图执行失败");
          return null;
        }
        if (pollSc.status === "completed" && pollSc.item) {
          const doneMsg = pollSc.item.ephemeral
            ? "🔒 无痕直下完成！远端缓存已抹除，原图已直存本机 Downloads"
            : pollSc.item.downloadPath
              ? "✅ 渲染完成！已跳过云盘直存本机 Downloads 并归档本地画廊"
              : "✅ 渲染完成并已自动入库画廊！";
          setJobProgress({ percent: 100, label: doneMsg });
          const stateRes = await mcpRef.current.callServerTool({
            name: "app_get_state",
            arguments: { probeCli: false }
          });
          if (!stateRes.isError) applySnapshot(stateRes.structuredContent, false);
          return pollSc.item;
        }
        setJobProgress({
          percent: pollSc.percent ?? 15,
          label: pollSc.label || "云端 GPU 推理中..."
        });
      }
      setBannerError("等待云端出图超过 6 分钟");
      return null;
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setBusy(false);
      setTimeout(() => setJobProgress(null), 2500);
    }
  };

  const refreshState = async (probeCli = true) => {
    await callTool("app_get_state", { probeCli });
  };

  const loadImageDataUrl = async (id: string): Promise<string | null> => {
    if (!mcpRef.current) return null;
    try {
      const res = await mcpRef.current.callServerTool({
        name: "app_get_gallery_image",
        arguments: { id }
      });
      const sc = res.structuredContent as { dataUrl?: string } | undefined;
      return sc?.dataUrl || null;
    } catch {
      return null;
    }
  };

  const handleLocalFileAction = async (
    action: "save_to_downloads" | "reveal",
    id: string
  ): Promise<{ downloadPath?: string; revealedPath?: string } | null> => {
    if (!mcpRef.current) return null;
    try {
      const res = await mcpRef.current.callServerTool({
        name: "app_local_file_action",
        arguments: { action, id }
      });
      const sc = (res.structuredContent || {}) as {
        downloadPath?: string;
        revealedPath?: string;
        error?: string;
      };
      if (res.isError) {
        setBannerError(sc.error || "本地文件操作失败");
        return null;
      }
      if (action === "save_to_downloads" && sc.downloadPath) {
        setBannerInfo(`💾 已直接下载保存至本机: ${sc.downloadPath}`);
      }
      return sc;
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
      return null;
    }
  };

  const sendConversationMessage = async (text: string) => {
    if (!mcpRef.current || !canMessage) return;
    try {
      await mcpRef.current.sendMessage({
        role: "user",
        content: [{ type: "text", text }]
      });
      setBannerInfo("已发送请求至当前 Antigravity 对话，请查看右侧/主聊天栏 Agent 执行进度。");
    } catch (err) {
      setBannerError(`发送对话消息失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  if (!snapshot) {
    return (
      <div className="af-shell" style={{ alignItems: "center", justifyContent: "center" }}>
        <div style={{ color: "var(--af-text-muted)" }}>⚡ 正在初始化 Anima Forge 云端工作台...</div>
      </div>
    );
  }

  const { colab, assets, settings, gallery } = snapshot;
  const dotClass =
    colab.mode === "ready_inference" || colab.mode === "ready_training"
      ? "green"
      : colab.mode === "error"
        ? "red"
        : colab.connected
          ? "amber"
          : "gray";

  const modeLabelMap: Record<string, string> = {
    disconnected: "Colab 未连接",
    idle: "Colab 已连接 · 待机",
    provisioning: "正在部署 ComfyUI...",
    ready_inference: `生图在线 (${colab.accelerator || "GPU"})`,
    switching: "切换至炼丹中...",
    ready_training: `LoRA 炼丹中 (${colab.trainJob?.step || 0}/${colab.trainJob?.totalSteps || 0})`,
    switching_back: "切回试丹中...",
    error: "远端状态异常"
  };

  return (
    <div className="af-shell">
      <header className="af-topbar">
        <div className="af-brand">
          <span>⚒️ Anima Forge</span>
          <span className="af-brand-badge">纯云端 · 零本地权重</span>
        </div>

        <div className="af-status-cluster">
          <span className="af-pill" title="已识别的可零下载复用 Google Drive 权重资产">
            ☁️ 复用底模 {assets.baseModels.length} · LoRA {assets.loras.length}
          </span>
          <button className="af-btn sm" onClick={() => setDrawerOpen(!drawerOpen)}>
            <span className={`af-dot ${dotClass}`} />
            <span>{modeLabelMap[colab.mode] || colab.mode}</span>
            <span>{drawerOpen ? "▲" : "▼"}</span>
          </button>
        </div>
      </header>

      {drawerOpen && (
        <ColabDrawer
          colab={colab}
          defaultGpu={settings.defaultGpu}
          busy={busy}
          canOpenLink={canOpenLinks}
          onRefresh={() => refreshState(true)}
          onOpenExternal={(url) => mcpRef.current?.openLink({ url })}
          onAction={async (action, extra) => {
            const sc = await callTool("anima_colab_control", { action, ...extra });
            const driveUrl = (sc?.result?.driveAuthUrl || sc?.snapshot?.colab?.pendingDriveAuthUrl) as string | undefined;
            if (driveUrl && canOpenLinks) {
              mcpRef.current?.openLink({ url: driveUrl });
            }
          }}
        />
      )}

      <nav className="af-nav">
        {(
          [
            ["create", "🎨 生图台"],
            ["train", "🔥 Anima 炼丹炉"],
            ["edit", "✏️ 一键改图"],
            ["gallery", `🗂️ 画廊 (${gallery.length})`],
            ["settings", "⚙️ 云盘与设置"]
          ] as Array<[WorkspaceTab, string]>
        ).map(([key, label]) => (
          <button
            key={key}
            className={`af-tab-btn ${tab === key ? "active" : ""}`}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </nav>

      {(bannerError || bannerInfo) && (
        <div style={{ padding: "10px 14px 0" }}>
          {bannerError && (
            <div className="af-alert error" onClick={() => setBannerError(null)} style={{ cursor: "pointer" }}>
              ❌ {bannerError} （点击关闭）
            </div>
          )}
          {bannerInfo && (
            <div className="af-alert info" onClick={() => setBannerInfo(null)} style={{ cursor: "pointer" }}>
              💡 {bannerInfo} （点击关闭）
            </div>
          )}
        </div>
      )}

      <main className="af-main">
        {tab === "create" && (
          <CreateTab
            defaultProvider={settings.defaultProvider}
            defaultBaseModel={settings.defaultBaseModel}
            baseModels={assets.baseModels}
            loras={assets.loras}
            colabConnected={colab.connected}
            driveMounted={Boolean(colab.driveMounted)}
            busy={busy}
            jobProgress={jobProgress}
            canSendMessage={canMessage}
            latestGalleryItem={gallery[0] || null}
            presetSeedItem={reuseSeedItem}
            onMountDrive={async () => {
              const sc = await callTool("anima_colab_control", { action: "mount_drive" });
              const driveUrl = (sc?.result?.driveAuthUrl || sc?.snapshot?.colab?.pendingDriveAuthUrl) as
                | string
                | undefined;
              if (driveUrl && canOpenLinks) {
                await mcpRef.current?.openLink({ url: driveUrl });
                setBannerInfo("🌐 已打开 Google Drive 挂载授权页，在网页点「允许」后数秒内即可自动同步全部云盘 LoRA！");
              }
            }}
            onLoadImageDataUrl={loadImageDataUrl}
            onLocalFileAction={handleLocalFileAction}
            onGenerate={(payload) => runAsyncImageJob("generate", payload)}
            onAskAgentPrompt={(draft, prov) => {
              if (prov === "antigravity_native") {
                sendConversationMessage(
                  `请调用内置 image-generator (Nano Banana) 生成以下画面的高质量插画，生成完成后调用 anima_import_to_gallery 将图片归档进 Anima Forge 画廊：\n${draft}`
                );
              } else {
                sendConversationMessage(
                  `请帮我将以下生图构想润色为符合 CircleStone Labs Anima 2B 规范的英文提示词（首位质量词 + 无下划线英文标签 + 自然语言细节），并直接调用 anima_generate_image 出图：\n${draft}`
                );
              }
            }}
            onSendToEdit={(item) => {
              setEditTargetItem(item);
              setTab("edit");
            }}
          />
        )}

        {tab === "train" && (
          <TrainTab
            colab={colab}
            datasetProjects={snapshot.datasetProjects}
            defaultAutoUnassign={settings.autoUnassignAfterTrain}
            busy={busy}
            canSendMessage={canMessage}
            onDatasetAction={(payload) => callTool("anima_dataset_manage", payload)}
            onStartTrain={async (payload) => {
              await callTool("anima_train_lora", payload);
              await refreshState(false);
            }}
            onStopTrain={async () => {
              await callTool("anima_colab_control", { action: "stop_training" });
            }}
            onSwitchToInferenceTest={async () => {
              await callTool("anima_colab_control", { action: "switch_inference" });
              setBannerInfo("正在同一张 Colab GPU 上关闭训练器并热装载新出锅的 ComfyUI 格式 LoRA...");
              setTab("create");
            }}
            onFetchTrainSample={async (remotePath) => {
              const sc = await callTool("app_get_train_sample", { remotePath });
              return sc?.dataUrl || null;
            }}
            onAskAgentAction={sendConversationMessage}
          />
        )}

        {tab === "edit" && (
          <EditTab
            gallery={gallery}
            selectedSource={editTargetItem}
            busy={busy}
            canSendMessage={canMessage}
            onSelectSource={(item) => setEditTargetItem(item)}
            onLoadImageDataUrl={loadImageDataUrl}
            onSubmitEdit={(payload) => runAsyncImageJob("edit", payload)}
            onAskAgentNativeEdit={(source, instruction) => {
              sendConversationMessage(
                `请读取原图文件 ${source.filePath}，使用内置 image-generator (Nano Banana) 执行语义改图指令：「${instruction}」，完成后调用 anima_import_to_gallery(parentId="${source.id}") 挂入 Anima Forge 画廊版本树。`
              );
            }}
          />
        )}

        {tab === "gallery" && (
          <GalleryTab
            gallery={gallery}
            busy={busy}
            onFetchDetail={async (id) => {
              if (!mcpRef.current) return null;
              const res = await mcpRef.current.callServerTool({
                name: "app_get_gallery_image",
                arguments: { id }
              });
              if (res.isError) return null;
              return res.structuredContent as any;
            }}
            onGalleryAction={async (action, id) => {
              const sc = await callTool("app_gallery_action", { action, id });
              if (sc?.gallery) {
                setSnapshot((prev) => (prev ? { ...prev, gallery: sc.gallery } : prev));
              }
            }}
            onReuseParams={(item) => {
              setReuseSeedItem(item);
              setTab("create");
            }}
            onLocalFileAction={handleLocalFileAction}
            onSendToEdit={(item) => {
              setEditTargetItem(item);
              setTab("edit");
            }}
          />
        )}

        {tab === "settings" && (
          <SettingsTab
            settings={settings}
            assets={assets}
            busy={busy}
            onSave={async (patch) => {
              const sc = await callTool("app_save_settings", patch);
              if (sc?.settings) {
                setSnapshot((prev) =>
                  prev ? { ...prev, settings: sc.settings, assets: sc.assets || prev.assets } : prev
                );
                setBannerInfo("✅ 配置已保存，云盘共享权重索引已更新！");
              }
            }}
          />
        )}
      </main>
    </div>
  );
};
