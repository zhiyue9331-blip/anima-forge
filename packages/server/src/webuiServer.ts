import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { ConfigManager } from "./config.js";
import type { GalleryStore } from "./gallery/galleryStore.js";
import type { WorkbenchDraft } from "./types.js";

export type ToolCallResponse = {
  [x: string]: unknown;
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, any>;
};

export interface WebUiServerOptions {
  config: ConfigManager;
  gallery: GalleryStore;
  executeTool: (name: string, args: Record<string, any>) => Promise<ToolCallResponse>;
  preferredPort?: number;
  host?: string;
  openBrowser?: boolean;
}

export interface WebUiServerHandle {
  url: string;
  host: string;
  port: number;
  reusedExistingProcess: boolean;
  broadcastDraft: (draft?: WorkbenchDraft) => void;
  close: () => Promise<void>;
}

let activeHandle: WebUiServerHandle | null = null;

/**
 * 在宿主操作系统默认浏览器中打开本地 WebUI 地址
 */
export function openUrlInSystemBrowser(url: string): void {
  try {
    if (process.platform === "win32") {
      // 使用 rundll32 url.dll,FileProtocolHandler 避免 cmd /c start 对查询参数 & 的转义截断
      spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], {
        detached: true,
        windowsHide: true,
        stdio: "ignore"
      }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    // 忽略无图形界面环境异常
  }
}

function isAllowedHostHeader(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const h = hostHeader.trim().toLowerCase();
  return (
    h === `127.0.0.1:${port}` ||
    h === `localhost:${port}` ||
    h === `[::1]:${port}` ||
    h === "127.0.0.1" ||
    h === "localhost"
  );
}

function verifyMutationSecurity(req: http.IncomingMessage, port: number): boolean {
  const origin = req.headers.origin?.trim().toLowerCase();
  const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();

  // 拦截所有来自外部网页的浏览器跨站请求
  if (secFetchSite === "cross-site") {
    return false;
  }

  if (origin) {
    const allowedOrigins = new Set([
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      `http://[::1]:${port}`
    ]);
    if (!allowedOrigins.has(origin)) {
      return false;
    }
    return req.headers["x-anima-webui"] === "1";
  }

  // 无 Origin 头且非 cross-site（如本地 Python / PowerShell / curl 脚本直调 REST API）允许通过
  return true;
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 15 * 1024 * 1024): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("请求体超出 15MB 限制"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf-8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("请求体必须是 JSON 对象"));
          return;
        }
        resolve(parsed as Record<string, any>);
      } catch {
        reject(new Error("无效的 JSON 请求体"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

/**
 * 探测指定端口是否已有正在运行的 Anima Forge WebUI 实例（共享同一 dataDir 时可直接复用）
 */
async function probeExistingWebUi(host: string, port: number, expectedDataDir: string): Promise<boolean> {
  try {
    const res = await fetch(`http://${host}:${port}/api/health`, {
      signal: AbortSignal.timeout(800)
    });
    if (!res.ok) return false;
    const pkt = (await res.json()) as { ok?: boolean; service?: string; dataDir?: string };
    return (
      pkt.ok === true &&
      pkt.service === "anima-forge-webui" &&
      path.resolve(pkt.dataDir || "") === path.resolve(expectedDataDir)
    );
  } catch {
    return false;
  }
}

function injectWebUiBootstrap(rawHtml: string): string {
  const injection =
    `<link rel="icon" type="image/svg+xml" href="/assets/logo.svg" />` +
    `<script>window.__ANIMA_FORGE_WEBUI__={enabled:true,version:"0.2.0"};</script>`;
  if (rawHtml.includes("</title>")) {
    return rawHtml.replace("</title>", `</title>${injection}`);
  }
  if (rawHtml.includes("<head>")) {
    return rawHtml.replace("<head>", `<head>${injection}`);
  }
  return `${injection}${rawHtml}`;
}

/**
 * 启动或复用本地 127.0.0.1 独立浏览器 WebUI 服务
 */
export async function startOrReuseWebUiServer(opts: WebUiServerOptions): Promise<WebUiServerHandle> {
  if (activeHandle) {
    if (opts.openBrowser) {
      openUrlInSystemBrowser(activeHandle.url);
    }
    return activeHandle;
  }

  const host = opts.host || "127.0.0.1";
  const basePort = opts.preferredPort || Number(process.env.ANIMA_FORGE_PORT) || 7860;

  // 若目标端口已被同 dataDir 的另一 Anima Forge 进程监听，直接复用并打开浏览器
  if (await probeExistingWebUi(host, basePort, opts.config.dataDir)) {
    const reusedUrl = `http://${host}:${basePort}`;
    if (opts.openBrowser) {
      openUrlInSystemBrowser(reusedUrl);
    }
    return {
      url: reusedUrl,
      host,
      port: basePort,
      reusedExistingProcess: true,
      broadcastDraft: () => {},
      close: async () => {}
    };
  }

  const sseClients = new Set<http.ServerResponse>();
  let lastBroadcastRevision = opts.config.getWorkbenchDraft().revision;
  let boundPort = basePort;

  const broadcastDraft = (explicitDraft?: WorkbenchDraft) => {
    const draft = explicitDraft || opts.config.getWorkbenchDraft();
    lastBroadcastRevision = Math.max(lastBroadcastRevision, draft.revision);
    if (sseClients.size === 0) return;
    const msg = `event: draft\ndata: ${JSON.stringify(draft)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(msg);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  // 监听跨进程（例如 Antigravity MCP Server 进程调用 anima_set_workbench）写入 workbench_draft.json
  const watchTimer = setInterval(() => {
    if (sseClients.size === 0) return;
    const current = opts.config.getWorkbenchDraft();
    if (current.revision > lastBroadcastRevision) {
      broadcastDraft(current);
    }
  }, 800);
  watchTimer.unref();

  const heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(": ping\n\n");
      } catch {
        sseClients.delete(client);
      }
    }
  }, 15_000);
  heartbeatTimer.unref();

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedHostHeader(req.headers.host, boundPort)) {
        sendJson(res, 403, { ok: false, error: "Forbidden Host header" });
        return;
      }

      const parsedUrl = new URL(req.url || "/", `http://${host}:${boundPort}`);
      const pathname = parsedUrl.pathname;
      const method = (req.method || "GET").toUpperCase();

      // 1. 健康检查
      if (method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          service: "anima-forge-webui",
          port: boundPort,
          pid: process.pid,
          dataDir: opts.config.dataDir
        });
        return;
      }

      // 2. 首页单文件 WebUI HTML
      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const htmlPath = opts.config.uiHtmlPath;
        const rawHtml = fs.existsSync(htmlPath)
          ? fs.readFileSync(htmlPath, "utf-8")
          : "<!doctype html><html><body><h3>Anima Forge UI 尚未构建，请先运行 npm run build</h3></body></html>";
        const html = injectWebUiBootstrap(rawHtml);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff"
        });
        res.end(html);
        return;
      }

      // 3. 品牌 SVG 图标
      if (method === "GET" && (pathname === "/assets/logo.svg" || pathname === "/favicon.svg" || pathname === "/favicon.ico")) {
        const logoPath = path.join(opts.config.pluginRoot, "assets", "logo.svg");
        if (fs.existsSync(logoPath)) {
          res.writeHead(200, {
            "Content-Type": "image/svg+xml",
            "Cache-Control": "public, max-age=86400"
          });
          res.end(fs.readFileSync(logoPath));
          return;
        }
        res.writeHead(404);
        res.end();
        return;
      }

      // 4. 画廊原图二进制流直出（脱离 MCP CSP 限制，浏览器原生高速并发解码）
      if (method === "GET" && pathname.startsWith("/api/gallery/image/")) {
        const id = decodeURIComponent(pathname.slice("/api/gallery/image/".length));
        const item = opts.gallery.getById(id);
        if (!item || !fs.existsSync(item.filePath)) {
          sendJson(res, 404, { ok: false, error: `未找到画廊图片: ${id}` });
          return;
        }
        const ext = path.extname(item.fileName).toLowerCase();
        const mime =
          ext === ".webp" ? "image/webp" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "image/png";
        const stat = fs.statSync(item.filePath);
        res.writeHead(200, {
          "Content-Type": mime,
          "Content-Length": stat.size,
          "Cache-Control": item.ephemeral ? "no-store" : "private, max-age=86400",
          "X-Content-Type-Options": "nosniff"
        });
        fs.createReadStream(item.filePath).pipe(res);
        return;
      }

      // 5. SSE 实时草稿同步流（0 毫秒推送模型写入的提示词与参数）
      if (method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no"
        });
        const current = opts.config.getWorkbenchDraft();
        res.write(`event: draft\ndata: ${JSON.stringify(current)}\n\n`);
        sseClients.add(res);
        req.on("close", () => {
          sseClients.delete(res);
        });
        return;
      }

      // 6. 读取当前工作台草稿 REST 接口
      if (method === "GET" && pathname === "/api/workbench") {
        sendJson(res, 200, { ok: true, draft: opts.config.getWorkbenchDraft() });
        return;
      }

      // 7. 外部大模型 / 本地脚本向工作台写入提示词与参数 REST 接口
      if (method === "POST" && pathname === "/api/workbench") {
        if (!verifyMutationSecurity(req, boundPort)) {
          sendJson(res, 403, { ok: false, error: "跨站请求已被安全策略拦截" });
          return;
        }
        const body = await readJsonBody(req);
        const toolRes = await opts.executeTool("anima_set_workbench", body);
        if (!toolRes.isError && toolRes.structuredContent?.draft) {
          broadcastDraft(toolRes.structuredContent.draft as WorkbenchDraft);
        }
        sendJson(res, toolRes.isError ? 400 : 200, {
          ok: !toolRes.isError,
          message: toolRes.content?.[0]?.text || "",
          ...(toolRes.structuredContent || {})
        });
        return;
      }

      // 8. WebUI 前端通用工具 RPC 端点（100% 复用 MCP Server 工具路由）
      if (method === "POST" && pathname === "/api/tool") {
        if (!verifyMutationSecurity(req, boundPort)) {
          sendJson(res, 403, { ok: false, error: "跨站请求已被安全策略拦截 (缺少同源凭证)" });
          return;
        }
        const body = await readJsonBody(req);
        const toolName = String(body.name || "").trim();
        if (!toolName) {
          sendJson(res, 400, { isError: true, structuredContent: { error: "缺少工具名称 name" } });
          return;
        }
        const toolArgs =
          body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments)
            ? (body.arguments as Record<string, any>)
            : {};
        const result = await opts.executeTool(toolName, toolArgs);
        if (
          !result.isError &&
          (toolName === "anima_set_workbench" || toolName === "app_polish_prompt" || toolName === "open_anima_forge")
        ) {
          broadcastDraft();
        }
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { ok: false, error: `未知路由: ${method} ${pathname}` });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, {
        ok: false,
        isError: true,
        error: msg,
        structuredContent: { error: msg }
      });
    }
  });

  // 自动寻找可用端口（从 basePort 起最多顺延 20 个端口，彻底避免与本机其它 7860 服务冲突）
  await new Promise<void>((resolve, reject) => {
    let attemptOffset = 0;
    const tryListen = () => {
      const candidate = basePort + attemptOffset;
      const onError = (err: NodeJS.ErrnoException) => {
        server.removeListener("listening", onListening);
        if (err.code === "EADDRINUSE" && attemptOffset < 20) {
          attemptOffset++;
          tryListen();
        } else {
          reject(err);
        }
      };
      const onListening = () => {
        server.removeListener("error", onError);
        const addr = server.address();
        if (addr && typeof addr === "object") {
          boundPort = addr.port;
        } else {
          boundPort = candidate;
        }
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(candidate, host);
    };
    tryListen();
  });

  const url = `http://${host}:${boundPort}`;
  activeHandle = {
    url,
    host,
    port: boundPort,
    reusedExistingProcess: false,
    broadcastDraft,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(watchTimer);
        clearInterval(heartbeatTimer);
        for (const client of sseClients) {
          try {
            client.end();
          } catch {
            // 忽略关闭异常
          }
        }
        sseClients.clear();
        activeHandle = null;
        server.close(() => resolve());
      })
  };

  if (opts.openBrowser) {
    openUrlInSystemBrowser(url);
  }

  return activeHandle;
}
