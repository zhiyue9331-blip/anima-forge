import React, { useCallback, useEffect, useRef, useState } from "react";
import { ColabDrawer } from "./components/ColabDrawer";
import {
  IconChevron,
  IconCloud,
  IconClose,
  IconCreate,
  IconEdit,
  IconExternal,
  IconGallery,
  IconSettings,
  IconStudio,
  IconTrain
} from "./components/Icons";
import type { SlideJobState } from "./components/SlideToCreateBar";
import { CreateTab } from "./tabs/CreateTab";
import { EditTab, EditTransitionSeed } from "./tabs/EditTab";
import { GalleryTab } from "./tabs/GalleryTab";
import { SettingsTab } from "./tabs/SettingsTab";
import { TrainTab } from "./tabs/TrainTab";
import { createForgeTransport, type ForgeTransport } from "./transport";
import type {
  AnimaRating,
  GalleryItem,
  WorkbenchCreateDraft,
  WorkbenchDraft,
  WorkbenchEditDraft,
  WorkbenchTrainDraft,
  WorkspaceSnapshot,
  WorkspaceTab
} from "./types";

/**
 * 预解码 dataUrl 图像，确保浏览器真正能够渲染显示后再归位滑块与切换画布
 */
function preloadImageReady(dataUrl: string): Promise<void> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve();
    img.onerror = () => resolve();
    img.src = dataUrl;
  });
}

export const App: React.FC = () => {
  const mcpRef = useRef<ForgeTransport | null>(null);
  const canvasImgRef = useRef<HTMLImageElement | null>(null);

  const [runtimeMode, setRuntimeMode] = useState<"mcp" | "webui">("mcp");
  const [connectedHost, setConnectedHost] = useState(false);
  const [canMessage, setCanMessage] = useState(false);
  const [canOpenLinks, setCanOpenLinks] = useState(false);
  const [polishing, setPolishing] = useState(false);

  const [tab, setTab] = useState<WorkspaceTab>("create");
  const [accentTheme, setAccentTheme] = useState<"mist" | "sage">("mist");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const [busy, setBusy] = useState(false);

  const [slideJob, setSlideJob] = useState<SlideJobState>({
    active: false,
    determinate: false,
    percent: null,
    label: ""
  });

  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerInfo, setBannerInfo] = useState<string | null>(null);

  // 全局共享的当前画布预览作品与胶片缩略图缓存
  const [previewItem, setPreviewItem] = useState<GalleryItem | null>(null);
  const [previewDataUrl, setPreviewDataUrl] = useState<string | null>(null);
  const [fadeTick, setFadeTick] = useState(0);
  const [thumbMap, setThumbMap] = useState<Record<string, string>>({});

  const [reuseSeedItem, setReuseSeedItem] = useState<GalleryItem | null>(null);
  const [editTargetItem, setEditTargetItem] = useState<GalleryItem | null>(null);
  const [editTargetUrl, setEditTargetUrl] = useState<string | null>(null);
  const [editTransition, setEditTransition] = useState<EditTransitionSeed | null>(null);
  const [editJobProgress, setEditJobProgress] = useState<{
    active: boolean;
    determinate: boolean;
    percent: number | null;
    label: string;
  }>({ active: false, determinate: false, percent: null, label: "" });

  // 模型写入的工作台草稿状态与跨标签页表单会话缓存
  const [activeDraft, setActiveDraft] = useState<WorkbenchDraft | null>(null);
  const lastAppliedRevisionRef = useRef<number>(0);
  const hasHydratedBootDraftRef = useRef<boolean>(false);
  const galleryRef = useRef<GalleryItem[]>([]);
  const thumbMapRef = useRef<Record<string, string>>({});
  const createCacheRef = useRef<WorkbenchCreateDraft | null>(null);
  const editCacheRef = useRef<WorkbenchEditDraft | null>(null);
  const trainCacheRef = useRef<WorkbenchTrainDraft | null>(null);

  useEffect(() => {
    galleryRef.current = snapshot?.gallery || [];
  }, [snapshot?.gallery]);

  useEffect(() => {
    thumbMapRef.current = thumbMap;
  }, [thumbMap]);

  useEffect(() => {
    document.documentElement.setAttribute("data-accent", accentTheme);
  }, [accentTheme]);

  const loadImageDataUrl = useCallback(async (id: string): Promise<string | null> => {
    if (!mcpRef.current) return null;
    if (mcpRef.current.getDirectGalleryImageUrl) {
      const directUrl = mcpRef.current.getDirectGalleryImageUrl(id);
      setThumbMap((prev) => (prev[id] === directUrl ? prev : { ...prev, [id]: directUrl }));
      return directUrl;
    }
    try {
      const res = await mcpRef.current.callServerTool({
        name: "app_get_gallery_image",
        arguments: { id }
      });
      const sc = res.structuredContent as { dataUrl?: string } | undefined;
      const url = sc?.dataUrl || null;
      if (url) {
        setThumbMap((prev) => (prev[id] ? prev : { ...prev, [id]: url }));
      }
      return url;
    } catch {
      return null;
    }
  }, []);

  /**
   * 幂等消费模型通过 anima_set_workbench 或 open_anima_forge 写入的提示词与参数草稿
   */
  const consumeWorkbenchDraft = useCallback(
    (
      draft: WorkbenchDraft | undefined,
      opts: { isColdBoot: boolean; galleryPool?: GalleryItem[]; honorExplicitOpenTab?: boolean }
    ) => {
      if (!draft || draft.revision <= 0 || draft.revision <= lastAppliedRevisionRef.current) {
        return;
      }
      lastAppliedRevisionRef.current = draft.revision;
      setReuseSeedItem(null);

      // 同步更新跨 Tab 缓存（确保未挂载的目标标签页切过去时也能直接读取最新草稿）
      if (!draft.merge) {
        createCacheRef.current = draft.create ? { ...draft.create } : null;
        editCacheRef.current = draft.edit ? { ...draft.edit } : null;
        trainCacheRef.current = draft.train ? { ...draft.train } : null;
      } else {
        if (draft.create) {
          createCacheRef.current = { ...(createCacheRef.current || {}), ...draft.create };
        }
        if (draft.edit) {
          editCacheRef.current = { ...(editCacheRef.current || {}), ...draft.edit };
        }
        if (draft.train) {
          trainCacheRef.current = { ...(trainCacheRef.current || {}), ...draft.train };
        }
      }

      setActiveDraft(draft);

      // 若草稿指定了改图源作品 ID，自动载入画板原图
      if (draft.edit?.sourceGalleryId) {
        const pool = opts.galleryPool || galleryRef.current;
        const found = pool.find((g) => g.id === draft.edit?.sourceGalleryId);
        if (found) {
          setEditTransition(null);
          setEditTargetItem(found);
          const cachedThumb = thumbMapRef.current[found.id];
          if (cachedThumb) {
            setEditTargetUrl(cachedThumb);
          } else {
            loadImageDataUrl(found.id).then((url) => {
              if (url) setEditTargetUrl(url);
            });
          }
        }
      }

      if (!opts.isColdBoot) {
        if (draft.targetTab && !opts.honorExplicitOpenTab) {
          setTab(draft.targetTab);
        }
        setBannerInfo(draft.note || "已同步模型写入的提示词与工作台参数。");
      } else {
        const parsedTime = draft.updatedAt ? Date.parse(draft.updatedAt) : NaN;
        const isFresh = Number.isFinite(parsedTime) && Date.now() - parsedTime < 10 * 60 * 1000;
        if (isFresh) {
          if (draft.targetTab && !opts.honorExplicitOpenTab) {
            setTab(draft.targetTab);
          }
          setBannerInfo(draft.note || "已载入模型刚写入的提示词与工作台参数。");
        }
      }
    },
    [loadImageDataUrl]
  );

  const applySnapshot = useCallback(
    (raw: unknown, honorInitialTab = false) => {
      if (!raw || typeof raw !== "object") return;
      const data = raw as Partial<WorkspaceSnapshot> & { snapshot?: WorkspaceSnapshot };
      const snap = data.snapshot || (data.settings && data.colab ? (data as WorkspaceSnapshot) : null);
      if (snap) {
        const isFirstHydration = !hasHydratedBootDraftRef.current;
        hasHydratedBootDraftRef.current = true;
        setSnapshot(snap);
        // 独立浏览器 WebUI 模式下一次性将画廊图片映射为同源二进制直链，实现缩略图零等待并发解码
        if (mcpRef.current?.getDirectGalleryImageUrl && snap.gallery?.length > 0) {
          const buildDirect = mcpRef.current.getDirectGalleryImageUrl.bind(mcpRef.current);
          setThumbMap((prev) => {
            const next = { ...prev };
            let changed = false;
            for (const g of snap.gallery) {
              if (!next[g.id]) {
                next[g.id] = buildDirect(g.id);
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        }
        if (honorInitialTab && snap.initialTab) {
          setTab(snap.initialTab);
        }
        if (snap.workbenchDraft) {
          consumeWorkbenchDraft(snap.workbenchDraft, {
            isColdBoot: isFirstHydration && !honorInitialTab,
            galleryPool: snap.gallery,
            honorExplicitOpenTab: honorInitialTab && Boolean(snap.initialTab)
          });
        }
      }
    },
    [consumeWorkbenchDraft]
  );

  useEffect(() => {
    const transport = createForgeTransport();
    mcpRef.current = transport;
    setRuntimeMode(transport.mode);
    let unsubscribeSse: (() => void) | undefined;

    // 支持本地截图验收与开发预览时的离线注入钩子
    (window as any).__ANIMA_FORGE_INJECT__ = (mockSnap: WorkspaceSnapshot, mockThumbs?: Record<string, string>) => {
      if (mockThumbs) {
        setThumbMap((prev) => ({ ...prev, ...mockThumbs }));
        const first = mockSnap.gallery[0];
        if (first && mockThumbs[first.id]) {
          setPreviewItem(first);
          setPreviewDataUrl(mockThumbs[first.id]);
        }
      }
      applySnapshot(mockSnap, Boolean(mockSnap.initialTab));
    };

    let urlforcedTab = false;
    transport
      .connect({
        onInitialTab: (initTab) => {
          urlforcedTab = true;
          setTab(initTab);
        },
        onToolResult: (result) => {
          if (result.isError) {
            const errObj = result.structuredContent as { error?: string } | undefined;
            setBannerError(errObj?.error || "工具调用发生异常");
          } else {
            applySnapshot(result.structuredContent, true);
          }
        }
      })
      .then(async () => {
        setConnectedHost(true);
        setCanMessage(transport.canMessage);
        setCanOpenLinks(transport.canOpenLinks);

        try {
          const local = await transport.callServerTool({ name: "app_get_state", arguments: { probeCli: false } });
          if (!local.isError) applySnapshot(local.structuredContent, false);
          const res = await transport.callServerTool({ name: "app_get_state", arguments: { probeCli: true } });
          if (!res.isError) {
            applySnapshot(res.structuredContent, urlforcedTab ? false : false);
          }
        } catch {
          // 忽略初始探测异常
        }

        if (transport.subscribeDraftStream) {
          unsubscribeSse = transport.subscribeDraftStream((incomingDraft) => {
            consumeWorkbenchDraft(incomingDraft, { isColdBoot: false });
          });
        }
      })
      .catch(() => {
        // 非 MCP 宿主环境（如独立无后端静态预览）静默等待注入
      });

    return () => {
      unsubscribeSse?.();
    };
  }, [applySnapshot, consumeWorkbenchDraft]);

  // 冷启动自动将画廊首张作品载入主画布预览，并后台渐进填充横向胶片缩略图
  const galleryList = snapshot?.gallery || [];
  useEffect(() => {
    if (!previewItem && galleryList.length > 0) {
      const first = galleryList[0];
      setPreviewItem(first);
      if (thumbMap[first.id]) {
        setPreviewDataUrl(thumbMap[first.id]);
      } else {
        loadImageDataUrl(first.id).then((url) => {
          if (url) setPreviewDataUrl(url);
        });
      }
    }
  }, [galleryList[0]?.id]);

  useEffect(() => {
    if (!connectedHost || galleryList.length === 0) return;
    let cancelled = false;
    (async () => {
      for (const item of galleryList.slice(0, 14)) {
        if (cancelled || thumbMap[item.id]) continue;
        await loadImageDataUrl(item.id);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connectedHost, galleryList.map((g) => g.id).join(",")]);

  // OAuth 登录轮询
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
              setBannerInfo("Google Colab 授权已完成，可连接 GPU 运行时。");
            }
          }
        }
      } catch {
        // 忽略轮询瞬时抖动
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [connectedHost, snapshot?.colab.loggedIn, snapshot?.colab.pendingAuthUrl, applySnapshot]);

  // 训练/切态/等待云盘挂载期间每 4 秒同步状态；同时在面板重获焦点时静默同步一次远端快照
  useEffect(() => {
    const mode = snapshot?.colab.mode;
    const isBusyRemote =
      Boolean(snapshot?.colab.pendingDriveAuthUrl) ||
      Boolean(snapshot?.colab.connected && !snapshot?.colab.driveMounted) ||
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
    }, 4500);
    return () => clearInterval(timer);
  }, [
    connectedHost,
    snapshot?.colab.mode,
    snapshot?.colab.connected,
    snapshot?.colab.driveMounted,
    snapshot?.colab.pendingDriveAuthUrl,
    snapshot?.colab.trainJob?.active,
    applySnapshot
  ]);

  useEffect(() => {
    if (!connectedHost) return;
    const onFocus = async () => {
      try {
        const res = await mcpRef.current?.callServerTool({
          name: "app_get_state",
          arguments: { probeCli: false }
        });
        if (res && !res.isError) applySnapshot(res.structuredContent, false);
      } catch {
        // 忽略焦点同步瞬时抖动
      }
    };
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => {
      if (!document.hidden) void onFocus();
    }, snapshot?.colab.statusMessage?.includes("自动重试") ? 20_000 : 300_000);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [connectedHost, applySnapshot, snapshot?.colab.statusMessage]);

  // 可见态零开销草稿同步：当模型在对话侧调用 anima_set_workbench 时，无需点击聚焦面板即可 1 秒内自动填入提示词与参数
  useEffect(() => {
    if (!connectedHost) return;
    let disposed = false;
    let inFlight = false;

    const pollDraft = async () => {
      if (disposed || inFlight || !mcpRef.current) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      inFlight = true;
      try {
        const res = await mcpRef.current.callServerTool({
          name: "app_get_draft",
          arguments: { sinceRevision: lastAppliedRevisionRef.current }
        });
        if (!disposed && !res.isError) {
          const sc = res.structuredContent as { changed?: boolean; draft?: WorkbenchDraft } | undefined;
          if (sc?.changed && sc.draft) {
            consumeWorkbenchDraft(sc.draft, { isColdBoot: false });
          }
        }
      } catch {
        // 静默忽略瞬时抖动，不干扰当前表单编辑与生图滑块
      } finally {
        inFlight = false;
      }
    };

    const timer = setInterval(pollDraft, 1500);
    const onVis = () => {
      if (document.visibilityState === "visible") {
        void pollDraft();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      disposed = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [connectedHost, consumeWorkbenchDraft]);

  const callTool = async (
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<Record<string, any> | null> => {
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
   * 异步生图 / 改图调度：
   * - 启动后锁定滑动创作条；
   * - 仅在后端回传 determinate=true 时让滑块按真实进度从右向左平滑返回；否则以呼吸光提示等待；
   * - 创作页生图完成时：必须等新图 dataUrl 加载且预解码就绪后，才将滑块归位到最左端，同时新图淡入并更新胶片；
   * - 失败时：保留原图和参数，展示错误原因，滑块直接复位供重试，跳过成功淡入动效。
   */
  const runAsyncImageJob = async (
    kind: "generate" | "edit",
    payload: Record<string, unknown>
  ): Promise<GalleryItem | null> => {
    if (!mcpRef.current) return null;
    setBannerError(null);
    setBusy(true);
    if (kind === "generate") {
      setSlideJob({
        active: true,
        determinate: false,
        percent: null,
        label: "正在排队与初始化..."
      });
    } else {
      setEditJobProgress({
        active: true,
        determinate: false,
        percent: null,
        label: "正在准备局部裁片与推理队列..."
      });
    }

    try {
      const startRes = await mcpRef.current.callServerTool({
        name: "app_start_image_job",
        arguments: { kind, payload }
      });
      const startSc = (startRes.structuredContent || {}) as { jobId?: string; error?: string };
      if (startRes.isError || !startSc.jobId) {
        setBannerError(startSc.error || "启动云端任务失败");
        if (kind === "generate") {
          setSlideJob({ active: false, determinate: false, percent: null, label: "" });
        } else {
          setEditJobProgress({ active: false, determinate: false, percent: null, label: "" });
        }
        return null;
      }

      const jobId = startSc.jobId;
      const deadline = Date.now() + 360_000;

      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1400));
        const pollRes = await mcpRef.current.callServerTool({
          name: "app_poll_image_job",
          arguments: { jobId }
        });
        const pollSc = (pollRes.structuredContent || {}) as {
          status?: string;
          percent?: number | null;
          determinate?: boolean;
          label?: string;
          item?: GalleryItem;
          error?: string;
        };

        if (pollRes.isError || pollSc.status === "failed") {
          setBannerError(pollSc.error || "生成任务失败");
          if (kind === "generate") {
            // 失败：保留当前预览原图和参数，滑块复位，不递增 fadeTick 跳过成功淡入动效
            setSlideJob({ active: false, determinate: false, percent: null, label: "" });
          } else {
            setEditJobProgress({ active: false, determinate: false, percent: null, label: "" });
          }
          return null;
        }

        if (pollSc.status === "completed" && pollSc.item) {
          const createdItem = pollSc.item;
          if (kind === "generate") {
            setSlideJob((prev) => ({
              active: true,
              determinate: true,
              percent: Math.max(prev.percent ?? 0, 98),
              label: "正在载入成品画面..."
            }));
          }

          const [newUrl, stateRes] = await Promise.all([
            loadImageDataUrl(createdItem.id),
            mcpRef.current.callServerTool({ name: "app_get_state", arguments: { probeCli: false } })
          ]);

          if (newUrl) {
            await preloadImageReady(newUrl);
          }

          if (!stateRes.isError) {
            applySnapshot(stateRes.structuredContent, false);
          }

          if (kind === "generate") {
            if (newUrl) {
              setPreviewItem(createdItem);
              setPreviewDataUrl(newUrl);
              setFadeTick((t) => t + 1);
            }
            // 新图已可立即显示：滑块此刻才回到最左端
            setSlideJob({ active: false, determinate: false, percent: null, label: "" });
          } else {
            setEditJobProgress({ active: false, determinate: false, percent: null, label: "" });
          }
          return createdItem;
        }

        if (kind === "generate") {
          setSlideJob((prev) => {
            const incomingPct = typeof pollSc.percent === "number" ? pollSc.percent : null;
            const nextPct =
              incomingPct !== null
                ? Math.max(prev.percent ?? 0, incomingPct)
                : prev.percent;
            return {
              active: true,
              determinate: Boolean(pollSc.determinate) || nextPct !== null,
              percent: nextPct,
              label: pollSc.label || "云端推理中..."
            };
          });
        } else {
          setEditJobProgress((prev) => {
            const incomingPct = typeof pollSc.percent === "number" ? pollSc.percent : null;
            const nextPct =
              incomingPct !== null ? Math.max(prev.percent ?? 0, incomingPct) : prev.percent;
            return {
              active: true,
              determinate: Boolean(pollSc.determinate) || nextPct !== null,
              percent: nextPct,
              label: pollSc.label || "局部重绘推理中..."
            };
          });
        }
      }

      setBannerError("等待云端响应超时（超过 6 分钟）");
      if (kind === "generate") {
        setSlideJob({ active: false, determinate: false, percent: null, label: "" });
      } else {
        setEditJobProgress({ active: false, determinate: false, percent: null, label: "" });
      }
      return null;
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
      if (kind === "generate") {
        setSlideJob({ active: false, determinate: false, percent: null, label: "" });
      } else {
        setEditJobProgress({ active: false, determinate: false, percent: null, label: "" });
      }
      return null;
    } finally {
      setBusy(false);
    }
  };

  const refreshState = async (probeCli = true) => {
    await callTool("app_get_state", { probeCli });
  };

  const handleSelectPreview = async (item: GalleryItem) => {
    setPreviewItem(item);
    const cached = thumbMap[item.id];
    if (cached) {
      setPreviewDataUrl(cached);
      return;
    }
    const url = await loadImageDataUrl(item.id);
    if (url) {
      setPreviewDataUrl(url);
    }
  };

  /**
   * 从预览进入改图：始终以当前大画布正在预览的作品为准（即使选中的是较早的历史作品），
   * 并记录画布原图当前屏幕坐标以执行无闪白平滑缩小位移转场。
   */
  const enterEditWithTransition = (explicitItem?: GalleryItem) => {
    const target = explicitItem || ( !previewItem?.ephemeral ? previewItem : null );

    if (!target) {
      setEditTargetItem(null);
      setEditTargetUrl(null);
      setEditTransition(null);
      setTab("edit");
      return;
    }

    const url =
      (target.id === previewItem?.id && previewDataUrl ? previewDataUrl : null) ||
      thumbMap[target.id] ||
      null;

    if (tab === "create" && target.id === previewItem?.id && url && canvasImgRef.current) {
      const rect = canvasImgRef.current.getBoundingClientRect();
      if (rect.width > 20 && rect.height > 20) {
        setEditTransition({
          itemId: target.id,
          dataUrl: url,
          fromRect: {
            top: rect.top,
            left: rect.left,
            width: rect.width,
            height: rect.height
          }
        });
      } else {
        setEditTransition(null);
      }
    } else {
      setEditTransition(null);
    }

    setEditTargetItem(target);
    setEditTargetUrl(url);
    setTab("edit");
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
        setBannerInfo(`已保存至本机下载目录: ${sc.downloadPath}`);
        if (previewItem?.id === id) {
          setPreviewItem({ ...previewItem, downloadPath: sc.downloadPath });
        }
      }
      return sc;
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
      return null;
    }
  };

  const handleUploadLocalImages = async (
    rawFiles: FileList | File[],
    opts?: { openInEdit?: boolean }
  ): Promise<GalleryItem | null> => {
    if (!mcpRef.current) return null;
    const files = Array.from(rawFiles).filter(
      (f) => f.type.startsWith("image/") || /\.(png|jpe?g|webp)$/i.test(f.name)
    );
    if (files.length === 0) {
      setBannerError("请选择 PNG、JPG 或 WebP 格式的图片文件");
      return null;
    }

    const readFileAsDataUrl = (file: File) =>
      new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error(`读取本地文件失败: ${file.name}`));
        reader.readAsDataURL(file);
      });

    setBannerError(null);
    setBusy(true);
    let lastItem: GalleryItem | null = null;
    let lastDataUrl: string | null = null;
    let anyRecovered = false;
    let uploadedCount = 0;

    try {
      for (const file of files) {
        const dataUrl = await readFileAsDataUrl(file);
        const res = await mcpRef.current.callServerTool({
          name: "app_upload_local_image",
          arguments: { dataUrl, fileName: file.name }
        });
        const sc = (res.structuredContent || {}) as {
          item?: GalleryItem;
          recoveredMetadata?: boolean;
          gallery?: GalleryItem[];
          error?: string;
        };
        if (res.isError || !sc.item) {
          throw new Error(sc.error || `上传 ${file.name} 失败`);
        }
        lastItem = sc.item;
        lastDataUrl = dataUrl;
        if (sc.recoveredMetadata) anyRecovered = true;
        uploadedCount++;
        setThumbMap((prev) => ({ ...prev, [sc.item!.id]: dataUrl }));
        if (sc.gallery) {
          setSnapshot((prev) => (prev ? { ...prev, gallery: sc.gallery! } : prev));
        }
      }

      if (lastItem && lastDataUrl) {
        if (opts?.openInEdit) {
          setEditTransition(null);
          setEditTargetItem(lastItem);
          setEditTargetUrl(lastDataUrl);
          setTab("edit");
          setBannerInfo(
            anyRecovered
              ? `已载入本地图片 (${lastItem.width}×${lastItem.height})，并自动还原了 PNG 内嵌提示词与 LoRA 参数！`
              : `已载入本地图片 (${lastItem.width}×${lastItem.height}) 至改图画板，可在下方挂载 LoRA 后开始精修。`
          );
        } else {
          setBannerInfo(
            uploadedCount > 1
              ? `已批量上传 ${uploadedCount} 张本地图片至作品画廊`
              : `已上传本地图片 (${lastItem.width}×${lastItem.height}) 至作品画廊`
          );
        }
      }
      return lastItem;
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const sendConversationMessage = async (text: string) => {
    if (!mcpRef.current || !canMessage) return;
    try {
      await mcpRef.current.sendMessage({
        role: "user",
        content: [{ type: "text", text }]
      });
      setBannerInfo("已发送请求至当前对话，请查看主对话栏进度。");
    } catch (err) {
      setBannerError(`发送消息失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  if (!snapshot) {
    return (
      <div className="af-shell" style={{ alignItems: "center", justifyContent: "center" }}>
        <div style={{ color: "var(--af-text-muted)", display: "flex", alignItems: "center", gap: 8 }}>
          <IconStudio size={18} />
          <span>正在载入 Anima Forge 画室工作台...</span>
        </div>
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
    disconnected: "未连接算力",
    idle: "Colab 待机",
    provisioning: "部署引擎中",
    ready_inference: `生图在线 (${colab.accelerator || "GPU"})`,
    switching: "切换炼丹中",
    ready_training: `炼丹 ${colab.trainJob?.step || 0}/${colab.trainJob?.totalSteps || 0}`,
    switching_back: "切回推理中",
    error: "算力异常"
  };

  return (
    <div className="af-shell">
      {/* 顶栏：品牌、连接状态和设置 */}
      <header className="af-topbar">
        <div className="af-brand">
          <span className="af-brand-icon">
            <IconStudio size={18} />
          </span>
          <span>Anima Forge</span>
          <span className="af-brand-sub">{runtimeMode === "webui" ? "WebUI Studio" : "Cloud Studio"}</span>
        </div>

        <div className="af-status-cluster">
          <span className="af-meta-stat" title="已识别的 Google Drive 可零下载复用权重资产">
            <IconCloud size={14} />
            <span>
              底模 {assets.baseModels.length} · LoRA {assets.loras.length}
            </span>
          </span>

          <button
            type="button"
            className={`af-status-btn ${drawerOpen ? "active" : ""}`}
            onClick={() => setDrawerOpen(!drawerOpen)}
          >
            <span className={`af-dot ${dotClass}`} />
            <span>{modeLabelMap[colab.mode] || colab.mode}</span>
            <IconChevron direction={drawerOpen ? "up" : "down"} size={12} />
          </button>

          {runtimeMode === "mcp" && (
            <button
              type="button"
              className="af-icon-btn"
              disabled={busy}
              onClick={async () => {
                const sc = await callTool("app_open_webui", { tab });
                if (sc?.url) {
                  setBannerInfo(`已在系统浏览器打开全屏 WebUI (${sc.url})，与当前面板实时互通。`);
                }
              }}
              title="在系统默认浏览器中全屏打开独立 WebUI"
            >
              <IconExternal size={15} />
            </button>
          )}

          <button
            type="button"
            className={`af-icon-btn ${tab === "settings" ? "active" : ""}`}
            onClick={() => setTab(tab === "settings" ? "create" : "settings")}
            title="云盘与工作台设置"
          >
            <IconSettings size={16} />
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
            const driveUrl = (sc?.result?.driveAuthUrl || sc?.snapshot?.colab?.pendingDriveAuthUrl) as
              | string
              | undefined;
            if (driveUrl && canOpenLinks && action !== "mount_drive" && action !== "connect" && action !== "adopt") {
              mcpRef.current?.openLink({ url: driveUrl });
            }
          }}
        />
      )}

      {bannerError && (
        <div className="af-banner-strip error" onClick={() => setBannerError(null)}>
          <span>{bannerError}</span>
          <IconClose size={13} />
        </div>
      )}

      {bannerInfo && (
        <div className="af-banner-strip info" onClick={() => setBannerInfo(null)}>
          <span>{bannerInfo}</span>
          <IconClose size={13} />
        </div>
      )}

      {/* 主体：左侧窄导航 + 主视野舞台 */}
      <div className="af-workspace-body">
        <nav className="af-rail" aria-label="主导航">
          <div className="af-rail-group">
            <button
              type="button"
              className={`af-rail-btn ${tab === "create" ? "active" : ""}`}
              onClick={() => setTab("create")}
            >
              <IconCreate size={18} />
              <span>创作</span>
            </button>

            <button
              type="button"
              className={`af-rail-btn ${tab === "edit" ? "active" : ""}`}
              onClick={() => {
                if (tab === "create") {
                  enterEditWithTransition();
                } else {
                  if (!editTargetItem && previewItem && !previewItem.ephemeral) {
                    setEditTargetItem(previewItem);
                    setEditTargetUrl(previewDataUrl);
                  }
                  setEditTransition(null);
                  setTab("edit");
                }
              }}
            >
              <IconEdit size={18} />
              <span>改图</span>
            </button>

            <button
              type="button"
              className={`af-rail-btn ${tab === "gallery" ? "active" : ""}`}
              onClick={() => setTab("gallery")}
            >
              <IconGallery size={18} />
              <span>画廊</span>
            </button>
          </div>

          {/* 炼丹炉收敛为窄导航底部次级入口 */}
          <div className="af-rail-group secondary">
            <button
              type="button"
              className={`af-rail-btn secondary-item ${tab === "train" ? "active" : ""}`}
              onClick={() => setTab("train")}
              title="Anima LoRA 炼丹炉"
            >
              {colab.trainJob?.active && <span className="af-rail-badge-dot" />}
              <IconTrain size={17} />
              <span>炼丹</span>
            </button>
          </div>
        </nav>

        <main className="af-stage-area">
          {tab === "create" && (
            <CreateTab
              defaultProvider={settings.defaultProvider}
              defaultBaseModel={settings.defaultBaseModel}
              baseModels={assets.baseModels}
              loras={assets.loras}
              gallery={gallery}
              thumbMap={thumbMap}
              previewItem={previewItem}
              previewDataUrl={previewDataUrl}
              fadeTick={fadeTick}
              colabConnected={colab.connected}
              driveMounted={Boolean(colab.driveMounted)}
              busy={busy}
              polishing={polishing}
              slideJob={slideJob}
              canSendMessage={canMessage}
              canPolishPrompt={canMessage || runtimeMode === "webui"}
              presetSeedItem={reuseSeedItem}
              draftState={activeDraft}
              sessionCacheRef={createCacheRef}
              canvasImgRef={canvasImgRef}
              onSelectPreview={handleSelectPreview}
              onClearEphemeralPreview={() => {
                setPreviewItem(gallery[0] || null);
                setPreviewDataUrl(gallery[0] ? thumbMap[gallery[0].id] || null : null);
              }}
              onMountDrive={async () => {
                const sc = await callTool("anima_colab_control", { action: "mount_drive" });
                const mountedNow = Boolean(sc?.result?.mounted || sc?.snapshot?.colab?.driveMounted);
                if (mountedNow) {
                  setBannerInfo("Google Drive 已挂载，云盘 LoRA 已就绪。");
                  return;
                }
                const driveUrl = (sc?.result?.driveAuthUrl || sc?.snapshot?.colab?.pendingDriveAuthUrl) as
                  | string
                  | undefined;
                if (driveUrl && canOpenLinks) {
                  await mcpRef.current?.openLink({ url: driveUrl });
                }
                setBannerInfo("已在系统浏览器打开 Google Drive 挂载授权页，点击「允许」后面板将自动同步云盘 LoRA。");
              }}
              onLocalFileAction={handleLocalFileAction}
              onGenerate={async (payload) => {
                await runAsyncImageJob("generate", payload);
              }}
              onAskAgentPrompt={async (draft, prov, loraNames: string[], rating: AnimaRating) => {
                if (!canMessage) {
                  if (!mcpRef.current) return;
                  setBannerError(null);
                  setPolishing(true);
                  try {
                    const res = await mcpRef.current.callServerTool({
                      name: "app_polish_prompt",
                      arguments: { prompt: draft, loras: loraNames, rating }
                    });
                    const sc = (res.structuredContent || {}) as { draft?: WorkbenchDraft; error?: string };
                    if (res.isError) {
                      setBannerError(sc.error || "提示词润色失败");
                    } else if (sc.draft) {
                      consumeWorkbenchDraft(sc.draft, { isColdBoot: false });
                    }
                  } catch (err) {
                    setBannerError(err instanceof Error ? err.message : String(err));
                  } finally {
                    setPolishing(false);
                  }
                  return;
                }
                if (prov === "antigravity_native") {
                  await sendConversationMessage(
                    `请调用内置 image-generator (Nano Banana) 生成以下画面的高质量插画，生成完成后调用 anima_import_to_gallery 将图片归档进 Anima Forge 画廊：\n${draft}`
                  );
                } else {
                  await sendConversationMessage(
                    `请帮我将以下生图构想润色为符合 CircleStone Labs Anima 2B 规范的英文提示词（首位质量词 + 无下划线英文标签 + 自然语言细节），并调用 anima_set_workbench 将润色后的提示词与推荐采样参数写回工作台（不要直接启动生图，方便我在工作台确认后滑动创作）：\n${draft}`
                  );
                }
              }}
              onEnterEditFromCurrentPreview={() => enterEditWithTransition()}
            />
          )}

          {tab === "edit" && (
            <EditTab
              gallery={gallery}
              availableLoras={assets.loras}
              thumbMap={thumbMap}
              selectedSource={editTargetItem}
              initialSourceUrl={editTargetUrl}
              transitionSeed={editTransition}
              draftState={activeDraft}
              sessionCacheRef={editCacheRef}
              busy={busy}
              canSendMessage={canMessage}
              onTransitionComplete={() => setEditTransition(null)}
              onSelectSource={(item) => {
                setEditTransition(null);
                setEditTargetItem(item);
                setEditTargetUrl(thumbMap[item.id] || null);
              }}
              onUploadLocalFiles={(files) => handleUploadLocalImages(files, { openInEdit: true })}
              onSyncDriveSamples={async () => {
                const sc = await callTool("app_gallery_action", { action: "sync_drive_samples" });
                if (sc?.gallery) {
                  setSnapshot((prev) => (prev ? { ...prev, gallery: sc.gallery } : prev));
                }
              }}
              onLoadImageDataUrl={loadImageDataUrl}
              jobProgress={editJobProgress}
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
              thumbMap={thumbMap}
              busy={busy}
              onUploadLocalFiles={(files) => handleUploadLocalImages(files, { openInEdit: false })}
              onFetchDetail={async (id) => {
                if (!mcpRef.current) return null;
                const isDirect = Boolean(mcpRef.current.getDirectGalleryImageUrl);
                const res = await mcpRef.current.callServerTool({
                  name: "app_get_gallery_image",
                  arguments: { id, skipDataUrl: isDirect }
                });
                if (res.isError) return null;
                const sc = res.structuredContent as any;
                if (sc?.dataUrl && sc?.item?.id) {
                  setThumbMap((prev) => ({ ...prev, [sc.item.id]: sc.dataUrl }));
                }
                return sc;
              }}
              onGalleryAction={async (action, id) => {
                const sc = await callTool("app_gallery_action", { action, id });
                if (sc?.gallery) {
                  setSnapshot((prev) => (prev ? { ...prev, gallery: sc.gallery } : prev));
                }
              }}
              onReuseParams={(item) => {
                createCacheRef.current = {
                  ...(createCacheRef.current || {}),
                  prompt: item.prompt,
                  negativePrompt: item.negativePrompt || createCacheRef.current?.negativePrompt,
                  baseModel: item.baseModel.endsWith(".safetensors")
                    ? item.baseModel
                    : createCacheRef.current?.baseModel,
                  loras: item.loras || [],
                  width: item.width || 832,
                  height: item.height || 1216,
                  steps: item.steps || 32,
                  cfg: item.cfg || 4.5,
                  sampler: item.sampler || "er_sde"
                };
                setReuseSeedItem(item);
                handleSelectPreview(item);
                setTab("create");
              }}
              onLocalFileAction={handleLocalFileAction}
              onSendToEdit={(item) => enterEditWithTransition(item)}
            />
          )}

          {tab === "train" && (
            <TrainTab
              colab={colab}
              datasetProjects={snapshot.datasetProjects}
              defaultAutoUnassign={settings.autoUnassignAfterTrain}
              draftState={activeDraft}
              sessionCacheRef={trainCacheRef}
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
                setBannerInfo("正在同一张 Colab GPU 上关闭训练器并热装载新 LoRA...");
                setTab("create");
              }}
              onFetchTrainSample={async (remotePath) => {
                const sc = await callTool("app_get_train_sample", { remotePath });
                return sc?.dataUrl || null;
              }}
              onAskAgentAction={sendConversationMessage}
            />
          )}

          {tab === "settings" && (
            <SettingsTab
              settings={settings}
              assets={assets}
              accentTheme={accentTheme}
              onAccentThemeChange={setAccentTheme}
              busy={busy}
              onSave={async (patch) => {
                const sc = await callTool("app_save_settings", patch);
                if (sc?.settings) {
                  setSnapshot((prev) =>
                    prev ? { ...prev, settings: sc.settings, assets: sc.assets || prev.assets } : prev
                  );
                  setBannerInfo("配置已保存，云盘共享权重索引已更新。");
                }
              }}
            />
          )}
        </main>
      </div>
    </div>
  );
};
