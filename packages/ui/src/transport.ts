import {
  App as McpApp,
  applyDocumentTheme,
  applyHostStyleVariables
} from "@modelcontextprotocol/ext-apps";
import type { WorkbenchDraft, WorkspaceTab } from "./types";

export interface ForgeToolResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, any>;
}

export interface ForgeTransportCallbacks {
  onInitialTab?: (tab: WorkspaceTab) => void;
  onToolResult?: (result: ForgeToolResult) => void;
}

export interface ForgeTransport {
  readonly mode: "mcp" | "webui";
  readonly canMessage: boolean;
  readonly canOpenLinks: boolean;
  connect(callbacks: ForgeTransportCallbacks): Promise<void>;
  callServerTool(req: { name: string; arguments?: Record<string, unknown> }): Promise<ForgeToolResult>;
  openLink(req: { url: string }): Promise<void>;
  sendMessage(req: { role: "user"; content: Array<{ type: "text"; text: string }> }): Promise<void>;
  subscribeDraftStream?(onDraft: (draft: WorkbenchDraft) => void): () => void;
  getDirectGalleryImageUrl?(id: string): string;
}

const VALID_TABS = new Set<string>(["create", "train", "edit", "gallery", "settings"]);

/**
 * 判断当前页面是否由独立浏览器本地 WebUI HTTP 服务直接承载
 */
export function isStandaloneWebUiEnv(): boolean {
  if (typeof window === "undefined") return false;
  if ((window as any).__ANIMA_FORGE_WEBUI__?.enabled) {
    return true;
  }
  const proto = window.location.protocol;
  const isTopWindow = window.self === window.top;
  return (proto === "http:" || proto === "https:") && isTopWindow;
}

class WebUiHttpTransport implements ForgeTransport {
  public readonly mode = "webui" as const;
  public readonly canMessage = false;
  public readonly canOpenLinks = true;

  public async connect(callbacks: ForgeTransportCallbacks): Promise<void> {
    if (typeof window !== "undefined") {
      const qTab = new URLSearchParams(window.location.search).get("tab");
      if (qTab && VALID_TABS.has(qTab)) {
        callbacks.onInitialTab?.(qTab as WorkspaceTab);
      }
    }
  }

  public async callServerTool(req: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<ForgeToolResult> {
    let res: Response;
    try {
      res = await fetch("/api/tool", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Anima-WebUI": "1"
        },
        body: JSON.stringify({
          name: req.name,
          arguments: req.arguments || {}
        })
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const friendly = /failed to fetch|networkerror|load failed/i.test(rawMsg)
        ? "无法连接本地 WebUI 服务（请检查后台服务窗口是否已关闭，重新运行 start-webui.cmd 即可恢复）"
        : rawMsg;
      return {
        isError: true,
        structuredContent: { error: friendly }
      };
    }
    const pkt = (await res.json()) as ForgeToolResult & { error?: string };
    if (!res.ok) {
      return {
        isError: true,
        structuredContent: {
          error: pkt?.structuredContent?.error || pkt?.error || `HTTP ${res.status}`
        }
      };
    }
    return pkt;
  }

  public async openLink(req: { url: string }): Promise<void> {
    if (typeof window !== "undefined" && req.url) {
      window.open(req.url, "_blank", "noopener,noreferrer");
    }
  }

  public async sendMessage(): Promise<void> {
    throw new Error("独立浏览器 WebUI 模式无宿主对话窗口");
  }

  public getDirectGalleryImageUrl(id: string): string {
    return `/api/gallery/image/${encodeURIComponent(id)}`;
  }

  public subscribeDraftStream(onDraft: (draft: WorkbenchDraft) => void): () => void {
    if (typeof EventSource === "undefined") {
      return () => {};
    }
    const es = new EventSource("/api/events");
    const handler = (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(ev.data) as WorkbenchDraft;
        if (parsed && typeof parsed.revision === "number") {
          onDraft(parsed);
        }
      } catch {
        // 忽略格式异常帧
      }
    };
    es.addEventListener("draft", handler as EventListener);
    return () => {
      es.removeEventListener("draft", handler as EventListener);
      es.close();
    };
  }
}

class McpHostTransport implements ForgeTransport {
  public readonly mode = "mcp" as const;
  public canMessage = false;
  public canOpenLinks = false;
  private readonly app = new McpApp({ name: "Anima Forge", version: "0.2.0" }, {});

  public async connect(callbacks: ForgeTransportCallbacks): Promise<void> {
    // 严格在 connect() 前注册监听，防止漏掉首帧快照
    this.app.ontoolinput = ({ arguments: args }) => {
      if (args && typeof args === "object" && "tab" in args && typeof args.tab === "string" && VALID_TABS.has(args.tab)) {
        callbacks.onInitialTab?.(args.tab as WorkspaceTab);
      }
    };

    this.app.ontoolresult = (result) => {
      callbacks.onToolResult?.(result as ForgeToolResult);
    };

    this.app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    await this.app.connect();

    const ctx = this.app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    const caps = this.app.getHostCapabilities();
    this.canMessage = Boolean(caps?.message);
    this.canOpenLinks = Boolean(caps?.openLinks);
  }

  public async callServerTool(req: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<ForgeToolResult> {
    const res = await this.app.callServerTool({
      name: req.name,
      arguments: req.arguments || {}
    });
    return res as ForgeToolResult;
  }

  public async openLink(req: { url: string }): Promise<void> {
    await this.app.openLink(req);
  }

  public async sendMessage(req: {
    role: "user";
    content: Array<{ type: "text"; text: string }>;
  }): Promise<void> {
    await this.app.sendMessage(req);
  }
}

export function createForgeTransport(): ForgeTransport {
  return isStandaloneWebUiEnv() ? new WebUiHttpTransport() : new McpHostTransport();
}
