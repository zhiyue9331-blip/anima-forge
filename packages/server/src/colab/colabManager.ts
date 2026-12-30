import { spawn, execFile, type ChildProcess } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import type { ConfigManager } from "../config.js";
import type { ColabRuntimeStatus, DriveModelAsset, InferJobTelemetry, TrainJobTelemetry } from "../types.js";

const execFileAsync = promisify(execFile);

/**
 * 管理本地 `uv + google-colab-cli` 控制命令与 `127.0.0.1` 零公网 HTTP-over-WS 桥接子进程
 */
export class ColabManager {
  private bridgeProc: ChildProcess | null = null;
  private loginProc: ChildProcess | null = null;
  private driveMountProc: ChildProcess | null = null;
  private driveMountEndpoint = "";
  private pendingAuthUrl: string | null = null;
  private pendingDriveAuthUrl: string | null = null;
  private mountError = "";
  private bridgeUrl = "";
  private account: Pick<ColabRuntimeStatus, "loggedIn" | "assignments" | "ccu"> = {
    loggedIn: false, assignments: []
  };
  private statusVersion = 0;
  private accountNotice = "";
  private bridgeEndpoint = "";
  private activeEndpoint = "";
  private activeAccelerator = "";
  private lastRemoteAssetsCache: { ts: number; endpoint: string; assets: Record<string, any> } | null = null;
  private lastTakeoverHint: { needWebTakeover: boolean; colabUrl: string; message: string } | null = null;

  constructor(private readonly config: ConfigManager) {
    process.on("exit", () => {
      this.stopLocalBridge();
      this.killProcessTree(this.loginProc);
      this.killProcessTree(this.driveMountProc);
    });
  }

  /**
   * 彻底终止子进程树（解决 Windows 下 uv.exe -> python.exe 多级子进程残留占端口的问题）
   */
  private killProcessTree(proc: ChildProcess | null): void {
    if (!proc || proc.exitCode !== null) return;
    try {
      if (process.platform === "win32" && proc.pid) {
        spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore"
        }).unref();
      } else {
        proc.kill();
      }
    } catch {
      // 忽略进程已退出的异常
    }
  }

  /**
   * 在宿主操作系统前台打开默认浏览器（通过 Python webbrowser/ShellExecuteW 传参，绝不因长 OAuth URL 的 & 字符截断失效）
   */
  private openBrowserOnHost(url: string): void {
    try {
      if (process.platform === "win32") {
        spawn("uv", ["run", "python", "-c", "import sys, webbrowser; webbrowser.open(sys.argv[1])", url], {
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
      // 前端还会通过 app.openLink 兜底打开
    }
  }

  private get bridgeScript(): string {
    return path.join(this.config.workersDir, "colab_bridge.py");
  }

  private get daemonScript(): string {
    return path.join(this.config.workersDir, "remote_daemon.py");
  }

  /**
   * 调用 colab_bridge.py 一次性控制子命令并解析 stdout JSON
   */
  private async runBridgeCmd(args: string[], timeoutMs = 120_000): Promise<Record<string, unknown>> {
    const uvArgs = ["run", "--with", "google-colab-cli", "python", this.bridgeScript, ...args];
    try {
      const job = execFileAsync("uv", uvArgs, {
        env: args[0] === "assign"
          ? { ...process.env, COLAB_CLI_ASSIGN_RETRIES: process.env.COLAB_CLI_ASSIGN_RETRIES ?? "0" }
          : process.env,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        this.killProcessTree(job.child);
      }, timeoutMs);
      const { stdout } = await job.catch((error) => {
        if (timedOut) throw new Error(args[0] === "assign"
          ? "GPU 申请超时，请先刷新状态，若已有实例请点击接管。"
          : "Colab " + args[0] + " 超时");
        throw error;
      }).finally(() => clearTimeout(timer));
      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith("{") && lines[i].endsWith("}")) {
          return JSON.parse(lines[i]) as Record<string, unknown>;
        }
      }
      return { ok: false, error: `未收到 JSON 输出: ${stdout.slice(-300)}` };
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      const out = (e.stdout || "").trim();
      if (out) {
        const lastJson = out
          .split(/\r?\n/)
          .reverse()
          .find((l) => l.trim().startsWith("{"));
        if (lastJson) {
          try {
            return JSON.parse(lastJson) as Record<string, unknown>;
          } catch {
            // 继续抛出通用错误
          }
        }
      }
      return {
        ok: false,
        error: e.stderr?.trim() || e.message || "调用 uv google-colab-cli 失败"
      };
    }
  }

  /**
   * 确保本地 127.0.0.1 HTTP-over-WS 桥接守护子进程在线，且绑定的 endpoint 与当前目标实例严格一致
   */
  public async ensureLocalBridge(endpoint?: string): Promise<string> {
    const targetEp = endpoint || this.activeEndpoint;
    if (this.bridgeUrl && this.bridgeProc && this.bridgeProc.exitCode === null) {
      if (!targetEp || !this.bridgeEndpoint || this.bridgeEndpoint === targetEp) {
        try {
          const res = await fetch(`${this.bridgeUrl}/bridge/health`, { signal: AbortSignal.timeout(2500) });
          if (res.ok) {
            const pkt = (await res.json()) as { ok?: boolean; endpoint?: string };
            if (!targetEp || !pkt.endpoint || pkt.endpoint === targetEp) {
              if (pkt.endpoint) {
                this.bridgeEndpoint = pkt.endpoint;
                this.activeEndpoint = pkt.endpoint;
              }
              return this.bridgeUrl;
            }
          }
        } catch {
          // 健康检查失败则清理并重建桥接
        }
      }
      this.stopLocalBridge();
    }

    this.stopLocalBridge();
    const args = ["run", "--with", "google-colab-cli", "python", this.bridgeScript, "serve-bridge", "--port", "0"];
    if (targetEp) {
      args.push("--endpoint", targetEp);
    }

    const child = spawn("uv", args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    this.bridgeProc = child;

    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("启动本地 127.0.0.1 Colab 桥接进程超时 (25s)"));
      }, 25_000);

      const rl = readline.createInterface({ input: child.stdout! });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("{")) {
          try {
            const pkt = JSON.parse(trimmed) as { ok?: boolean; bridge_url?: string; endpoint?: string; error?: string };
            if (pkt.ok && pkt.bridge_url) {
              clearTimeout(timer);
              const resolvedEp = pkt.endpoint || targetEp;
              this.activeEndpoint = resolvedEp;
              this.bridgeEndpoint = resolvedEp;
              resolve(pkt.bridge_url);
            } else if (pkt.error) {
              clearTimeout(timer);
              reject(new Error(pkt.error));
            }
          } catch {
            // 忽略非 JSON 行
          }
        }
      });

      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`本地 Colab 桥接子进程提前退出 (code=${code})`));
      });
    });

    this.bridgeUrl = url;
    return url;
  }

  public stopLocalBridge(): void {
    this.killProcessTree(this.bridgeProc);
    this.bridgeProc = null;
    this.bridgeUrl = "";
    this.bridgeEndpoint = "";
  }

  /**
   * 安全解析远端桥接 JSON 响应，杜绝空响应体或网关错误引发裸 Unexpected end of JSON input
   */
  private async safeParseRemoteJson(res: Response, label: string): Promise<Record<string, unknown>> {
    const raw = await res.text();
    if (!raw.trim()) {
      throw new Error(`远端接口 (${label}) 返回了空响应 (HTTP ${res.status})`);
    }
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new Error(`远端接口 (${label}, HTTP ${res.status}) 返回非 JSON 内容: ${raw.slice(0, 200)}`);
    }
  }

  /**
   * 通过本地 127.0.0.1 零公网桥接访问远端指定端口 (8188 ComfyUI / 8189 Daemon)
   */
  public async requestRemote(
    remotePort: number,
    subPath: string,
    init?: RequestInit & { timeoutMs?: number }
  ): Promise<Response> {
    const base = await this.ensureLocalBridge();
    const cleanPath = subPath.startsWith("/") ? subPath : `/${subPath}`;
    const timeoutMs = init?.timeoutMs ?? 90_000;
    return fetch(`${base}/target/${remotePort}${cleanPath}`, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs)
    });
  }

  private sessionCheck?: Promise<boolean | undefined>;
  private renewal?: NodeJS.Timeout;
  private lastCheck = 0;
  private retryDelay = 15_000;

  private scheduleRenewal(delay = 300_000) {
    clearTimeout(this.renewal);
    this.renewal = setTimeout(() => void this.restoreSession(), delay);
    this.renewal.unref();
  }

  private restoreSession(): Promise<boolean | undefined> {
    if (this.sessionCheck) return this.sessionCheck;
    const version = this.statusVersion;
    this.sessionCheck = this.runBridgeCmd(["session"], 30_000).then(result => {
      if (version !== this.statusVersion) return this.account.loggedIn;
      this.lastCheck = Date.now();
      if (!result.ok || typeof result.logged_in !== "boolean") {
        this.accountNotice = "暂时无法验证 Google 授权，将自动重试";
        this.scheduleRenewal(this.retryDelay);
        this.retryDelay = Math.min(300_000, this.retryDelay * 2);
        return undefined;
      }
      this.retryDelay = 15_000;
      if (this.accountNotice.includes("验证 Google")) this.accountNotice = "";
      if (result.logged_in) {
        this.account.loggedIn = true;
        this.scheduleRenewal();
      } else {
        this.account = { loggedIn: false, assignments: [] };
        this.accountNotice = "";
        clearTimeout(this.renewal);
      }
      return result.logged_in;
    }).finally(() => { this.sessionCheck = undefined; });
    return this.sessionCheck;
  }

  public async login(): Promise<Record<string, unknown>> {
    // 若已有正在监听 localhost 回调的登录进程，直接重新唤起浏览器并返回该 URL
    if (this.loginProc && this.loginProc.exitCode === null && this.pendingAuthUrl) {
      this.openBrowserOnHost(this.pendingAuthUrl);
      return {
        ok: true,
        status: "waiting_callback",
        authUrl: this.pendingAuthUrl,
        message: "已在浏览器打开 Google OAuth 授权页，请在浏览器中完成授权。"
      };
    }

    const restored = await this.restoreSession();
    if (restored) return { ok: true, status: "restored", message: "已复用本机 Google 授权" };
    if (restored === undefined) return { ok: false, message: this.accountNotice };
    if (this.loginProc && this.loginProc.exitCode === null) {
      return { ok: true, status: "waiting_callback", message: "正在启动 Google 授权" };
    }
    const child = spawn("uv", ["run", "--with", "google-colab-cli", "python", this.bridgeScript, "login"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    this.loginProc = child;

    const authUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("初始化本地 OAuth 回环回调服务超时 (20s)"));
      }, 20_000);

      let stderrBuf = "";
      child.stderr?.on("data", (c) => {
        stderrBuf += c.toString("utf-8");
      });

      const rl = readline.createInterface({ input: child.stdout! });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
        try {
          const pkt = JSON.parse(trimmed) as {
            event?: string;
            ok?: boolean;
            auth_url?: string;
            logged_in?: boolean;
            error?: string;
          };
          if (pkt.event === "auth_url" && pkt.auth_url) {
            clearTimeout(timer);
            this.pendingAuthUrl = pkt.auth_url;
            resolve(pkt.auth_url);
          } else if (pkt.event === "completed") {
            if (pkt.ok && pkt.logged_in) {
              this.statusVersion++;
              this.lastCheck = Date.now();
              this.scheduleRenewal();
              this.accountNotice = "";
              this.account = { loggedIn: true, assignments: [] };
            }
            this.pendingAuthUrl = null;
            this.loginProc = null;
            if (!pkt.ok) {
              clearTimeout(timer);
              reject(new Error(pkt.error || "OAuth 授权失败"));
            }
          }
        } catch {
          // 忽略非 JSON 输出
        }
      });

      child.once("exit", (code) => {
        this.pendingAuthUrl = null;
        this.loginProc = null;
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(stderrBuf.trim() || `OAuth 登录子进程退出 (code=${code})`));
        }
      });
    });

    this.openBrowserOnHost(authUrl);
    return {
      ok: true,
      status: "waiting_callback",
      authUrl,
      message: "已在浏览器打开 Google OAuth 授权页，点击「允许」后将自动完成连接。"
    };
  }

  /**
   * 一键开卡或接管网页已开 GPU -> 挂载 Google Drive -> 启动远端双态守护进程并同步云盘共享目录配置
   */
  public async connectRuntime(opts: {
    gpu?: "T4" | "L4" | "A100";
    highMem?: boolean;
    adoptExisting?: boolean;
    endpoint?: string;
    autoStartInference?: boolean;
    variants?: string[];
  }): Promise<{ ok: boolean; message: string; status: ColabRuntimeStatus }> {
    const settings = this.config.getSettings();
    const gpu = opts.gpu || settings.defaultGpu;
    const highMem = opts.highMem ?? settings.highMem;

    if (!opts.adoptExisting) {
      // 检查当前账号是否已有一个活跃 GPU 实例，若有则直接无感复用，避免重复开卡报错
      const existingStatus = await this.probeAccount();
      if (this.accountNotice || !this.account.loggedIn) {
        const status = await this.getStatus(false);
        return { ok: false, message: this.accountNotice || status.statusMessage, status };
      }
      const existingList = (existingStatus.assignments as Array<Record<string, unknown>>) || [];
      const activeGpu = existingList.find(
        (a) => String(a.accelerator || "NONE").toUpperCase() !== "NONE"
      );
      if (activeGpu) {
        opts = { ...opts, adoptExisting: true, endpoint: String(activeGpu.endpoint || "") };
      }
    }

    let assignRes: Record<string, unknown>;
    if (opts.adoptExisting) {
      const cmdArgs = ["adopt"];
      if (opts.endpoint) cmdArgs.push("--endpoint", opts.endpoint);
      assignRes = await this.runBridgeCmd(cmdArgs, 60_000);
    } else {
      const cmdArgs = ["assign", "--gpu", gpu];
      if (highMem) cmdArgs.push("--high-mem");
      assignRes = await this.runBridgeCmd(cmdArgs, 90_000);
    }

    if (!assignRes.ok) {
      if (assignRes.need_web_takeover) {
        this.lastTakeoverHint = {
          needWebTakeover: true,
          colabUrl: String(assignRes.colab_url || "https://colab.research.google.com/"),
          message: String(assignRes.error || "请在浏览器打开 Colab 连接 GPU 后点击一键接管")
        };
      }
      const st = await this.getStatus();
      return {
        ok: false,
        message: String(assignRes.error || "连接 Colab GPU 失败"),
        status: st
      };
    }

    this.lastTakeoverHint = null;
    this.activeEndpoint = String(assignRes.endpoint || "");
    this.activeAccelerator = String(assignRes.accelerator || gpu);

    // 先在 3 秒内注入并拉起远端 127.0.0.1:8189 双态守护进程 + 本地桥接，让工作台立即显示 GPU 在线
    const bootRes = await this.runBridgeCmd(
      ["bootstrap-daemon", "--endpoint", this.activeEndpoint, "--daemon-file", this.daemonScript],
      90_000
    );
    if (!bootRes.ok) {
      const st = await this.getStatus();
      return {
        ok: false,
        message: `拉起远端双态守护进程失败: ${String(bootRes.error || bootRes.output || "未知错误")}`,
        status: st
      };
    }

    await this.ensureLocalBridge(this.activeEndpoint);

    // 同步双目录权重复用配置与 Watchdog 超时设置
    await this.requestRemote(8189, "/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        drive_roots: settings.driveRoots,
        hf_endpoint: settings.hfEndpoint,
        idle_timeout_minutes: settings.idleTimeoutMinutes,
        watchdog_enabled: true
      })
    });

    // 异步非阻塞启动 Google Drive 挂载与 ComfyUI 预热（若首次挂载需浏览器确认，立即返回授权 URL 展示在工作台，绝不卡住 UI）
    this.startDriveMountAndInferenceAsync(
      this.activeEndpoint,
      opts.autoStartInference !== false ? opts.variants || [settings.defaultBaseModel] : null
    );

    // 等待最多 3.5 秒，若已授权过则瞬间挂完，若需首次网页确认则已拿到 pendingDriveAuthUrl
    await new Promise((r) => setTimeout(r, 3500));

    const st = await this.getStatus(false);
    return {
      ok: true,
      message: this.pendingDriveAuthUrl
        ? `已连接 Colab ${this.activeAccelerator}！请在弹出的浏览器窗口点击「允许」以挂载云盘 Anima 权重。`
        : `已连接 Colab ${this.activeAccelerator} 实例并正在装载云盘共享权重库`,
      status: st
    };
  }

  /**
   * 触发 Google Drive 挂载；若需首次网页确认，立即唤起前台浏览器并返回 driveAuthUrl 供前端展示
   */
  public async triggerDriveMount(): Promise<{ ok: boolean; mounted: boolean; driveAuthUrl?: string | null; message: string }> {
    if (this.pendingDriveAuthUrl && this.driveMountProc?.stdin?.writable) {
      this.driveMountProc.stdin.end("confirmed\n");
      this.pendingDriveAuthUrl = null;
      return { ok: true, mounted: false, message: "正在确认 Google Drive 授权" };
    }
    // 先探测远端是否其实已经挂载完成
    try {
      const curSt = await this.getStatus(false);
      if (curSt.connected && curSt.driveMounted) {
        this.pendingDriveAuthUrl = null;
        try {
          await this.reloadLoras();
        } catch {}
        return {
          ok: true,
          mounted: true,
          driveAuthUrl: null,
          message: "✅ Google Drive 已挂载，云盘 LoRA 已同步至 ComfyUI！"
        };
      }
    } catch {}

    const ep = this.activeEndpoint;
    this.startDriveMountAndInferenceAsync(ep, null);

    // 等待最多 8 秒捕获 drive_auth_url 或直接挂载完成
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (this.pendingDriveAuthUrl) {
        return {
          ok: true,
          mounted: false,
          driveAuthUrl: this.pendingDriveAuthUrl,
          message: "已在浏览器打开 Google Drive 授权页，点击「允许」后将自动同步云盘 LoRA。"
        };
      }
      if (!this.driveMountProc) {
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }

    const st = await this.getStatus(false);
    return {
      ok: !this.mountError,
      mounted: Boolean(st.driveMounted),
      driveAuthUrl: this.pendingDriveAuthUrl,
      message: this.mountError || (st.driveMounted ? "Google Drive 已挂载" : "正在挂载 Google Drive...")
    };
  }

  /**
   * 后台非阻塞挂载 Google Drive，并在挂载完成后自动热同步 LoRA 或启动无头 ComfyUI
   */
  public startDriveMountAndInferenceAsync(endpoint: string, autoVariants: string[] | null): void {
    if (this.driveMountProc && this.driveMountProc.exitCode === null) {
      if (!endpoint || !this.driveMountEndpoint || this.driveMountEndpoint === endpoint) {
        return;
      }
      // 实例已切换，清理旧实例残留的挂载进程
      this.killProcessTree(this.driveMountProc);
      this.driveMountProc = null;
      this.pendingDriveAuthUrl = null;
    }

    this.driveMountEndpoint = endpoint;
    this.mountError = "";
    const args = ["run", "--with", "google-colab-cli", "python", this.bridgeScript, "mount-drive"];
    if (endpoint) args.push("--endpoint", endpoint);

    const child = spawn("uv", args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    child.stdin.on("error", () => {});
    this.driveMountProc = child;

    const rl = readline.createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        if (this.driveMountProc !== child) return;
        const pkt = JSON.parse(trimmed) as { event?: string; auth_url?: string; mounted?: boolean; error?: string };
        if (pkt.event === "drive_auth_url" && pkt.auth_url) {
          this.pendingDriveAuthUrl = pkt.auth_url;
          this.openBrowserOnHost(pkt.auth_url);
        } else if (pkt.event === "drive_mounting") {
          this.pendingDriveAuthUrl = null;
        } else if (typeof pkt.mounted === "boolean") {
          this.mountError = pkt.mounted ? "" : pkt.error || "云盘挂载失败，请重试";
          this.pendingDriveAuthUrl = null;
          if (pkt.mounted) {
            this.reloadLoras().catch(() => {});
            if (autoVariants) {
              this.switchToInference(autoVariants).catch(() => {});
            }
          }
        }
      } catch {
        // 忽略非 JSON 行
      }
    });

    child.once("close", (code) => {
      if (this.driveMountProc !== child) return;
      if (code && !this.mountError) this.mountError = "挂载进程异常退出，请重试";
      this.driveMountProc = null;
      this.pendingDriveAuthUrl = null;
    });
  }

  public async switchToInference(variants?: string[]): Promise<Record<string, unknown>> {
    const settings = this.config.getSettings();
    const res = await this.requestRemote(8189, "/mode/inference", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ variants: variants || [settings.defaultBaseModel] })
    });
    return this.safeParseRemoteJson(res, "POST /mode/inference");
  }

  public async switchToTraining(trainPayload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await this.requestRemote(8189, "/mode/training", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(trainPayload)
    });
    return this.safeParseRemoteJson(res, "POST /mode/training");
  }

  public async stopTraining(): Promise<Record<string, unknown>> {
    const res = await this.requestRemote(8189, "/train/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    return this.safeParseRemoteJson(res, "POST /train/stop");
  }

  public async reloadLoras(): Promise<Record<string, unknown>> {
    const res = await this.requestRemote(8189, "/loras/reload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    return this.safeParseRemoteJson(res, "POST /loras/reload");
  }

  /**
   * 确保请求的 LoRA 权重已存在于远端 ComfyUI/models/loras 目录中；
   * 若远端尚未挂载 Google Drive，自动从本机挂载的云盘目录 (如 G:\我的云端硬盘) 分块直推至 Colab 实例！
   */
  public async ensureRemoteLorasAvailable(loraNames: string[]): Promise<void> {
    const needed = loraNames.filter((n) => n && n !== "None");
    if (needed.length === 0) return;

    let remoteLocalLoras = new Set<string>();
    try {
      const stRes = await this.requestRemote(8189, "/status", { timeoutMs: 8000 });
      if (stRes.ok) {
        const stData = (await this.safeParseRemoteJson(stRes, "GET /status")) as {
          assets?: { local_loras?: string[] };
        };
        for (const fn of stData.assets?.local_loras || []) {
          remoteLocalLoras.add(fn);
        }
      }
    } catch {
      // 继续尝试同步
    }

    const missing = needed.filter((name) => !remoteLocalLoras.has(name));
    if (missing.length === 0) return;

    // 先尝试让远端从云端 /content/drive 同步一次（若云端 Drive 已挂载）
    try {
      const rl = (await this.reloadLoras()) as { local_loras?: string[] };
      for (const fn of rl.local_loras || []) {
        remoteLocalLoras.add(fn);
      }
    } catch {}

    const stillMissing = needed.filter((name) => !remoteLocalLoras.has(name));
    if (stillMissing.length === 0) return;

    // 免挂云盘兜底：若本机已挂载 Google Drive 桌面版 (如 G:\我的云端硬盘)，直接从本机 6 路并发直推缺失的 LoRA 至 Colab 实例
    const localAssets = this.config.scanLocalDriveAssets();
    const pushedNames = new Set<string>();
    for (const name of stillMissing) {
      const hit = localAssets.find((a) => a.category === "lora" && a.name === name && a.path);
      if (!hit || !hit.path) continue;
      const upArgs = [
        "upload-file",
        "--local-path",
        hit.path,
        "--remote-path",
        `/content/ComfyUI/models/loras/${name}`
      ];
      if (this.activeEndpoint) {
        upArgs.push("--endpoint", this.activeEndpoint);
      }
      const upRes = await this.runBridgeCmd(upArgs, 300_000);
      if (upRes.ok) {
        pushedNames.add(name);
      }
    }

    const finalMissing = stillMissing.filter((name) => !pushedNames.has(name));
    if (finalMissing.length === 0) return;

    throw new Error(
      `云端 ComfyUI 尚未挂载 Google Drive 且本机未找到 LoRA (${finalMissing.join(", ")})。请点击面板上的「授权挂载云盘」按钮在浏览器点击一次允许，或先移除该 LoRA 直接用 Anima 底模生图。`
    );
  }

  public async unassignRuntime(): Promise<Record<string, unknown>> {
    const ep = this.activeEndpoint;
    this.stopLocalBridge();
    this.activeEndpoint = "";
    this.activeAccelerator = "";
    const args = ["unassign"];
    if (ep) args.push("--endpoint", ep);
    const result = await this.runBridgeCmd(args, 45_000);
    if (result.ok) {
      this.statusVersion++;
      this.account.assignments = this.account.assignments.filter(a => ep && a.endpoint !== ep);
    }
    return result;
  }

  /**
   * 聚合本机离线云盘资产 + 远端在线资产，确保未开卡时也能完整预览云盘中的底模与蓝海晴 LoRA
   */
  public async getMergedAssets(): Promise<{
    baseModels: DriveModelAsset[];
    loras: DriveModelAsset[];
    localDriveDetected: boolean;
  }> {
    const localAssets = this.config.scanLocalDriveAssets();
    const baseMap = new Map<string, DriveModelAsset>();
    const loraMap = new Map<string, DriveModelAsset>();

    for (const item of localAssets) {
      if (item.category === "lora") {
        loraMap.set(item.name, item);
      } else {
        baseMap.set(item.name, item);
      }
    }

    if (this.bridgeUrl) {
      try {
        let remoteAssets: Record<string, any> | undefined;
        if (
          this.lastRemoteAssetsCache &&
          this.lastRemoteAssetsCache.endpoint === this.activeEndpoint &&
          Date.now() - this.lastRemoteAssetsCache.ts < 3000
        ) {
          remoteAssets = this.lastRemoteAssetsCache.assets;
        } else {
          const res = await this.requestRemote(8189, "/status", { timeoutMs: 10_000 });
          if (res.ok) {
            const data = (await res.json()) as { assets?: Record<string, any> };
            remoteAssets = data.assets;
          }
        }

        if (remoteAssets) {
          for (const b of remoteAssets.drive_base_models || []) {
            if (!baseMap.has(b.name)) {
              baseMap.set(b.name, {
                name: b.name,
                sizeMb: b.size_mb,
                source: "remote_drive",
                category: b.name.includes("vae")
                  ? "vae"
                  : b.name.includes("qwen_3")
                    ? "text_encoders"
                    : "diffusion_models",
                path: b.path
              });
            }
          }
          for (const l of remoteAssets.drive_loras || []) {
            if (!loraMap.has(l.name)) {
              loraMap.set(l.name, {
                name: l.name,
                sizeMb: l.size_mb,
                source: "remote_drive",
                category: "lora",
                path: l.path
              });
            }
          }
          // 远端实例本地 ComfyUI/models/loras 已装载的权重标记为 remote_nvme，即使未挂云盘也可直接使用
          for (const localLoraName of remoteAssets.local_loras || []) {
            const existing = loraMap.get(localLoraName);
            if (existing) {
              loraMap.set(localLoraName, { ...existing, source: "remote_nvme" });
            } else {
              loraMap.set(localLoraName, {
                name: localLoraName,
                sizeMb: 0,
                source: "remote_nvme",
                category: "lora"
              });
            }
          }
        }
      } catch {
        // 远端未就绪时仅返回本地云盘扫描结果
      }
    }

    return {
      baseModels: Array.from(baseMap.values()),
      loras: Array.from(loraMap.values()),
      localDriveDetected: Boolean(this.config.getSettings().localDriveMount)
    };
  }

  private probing?: Promise<Record<string, unknown>>;
  private probeAccount() {
    return this.probing ??= this.queryAccount().finally(() => { this.probing = undefined; });
  }

  private async queryAccount(): Promise<Record<string, unknown>> {
    if (!this.account.loggedIn || Date.now() - this.lastCheck > 240_000) {
      const restored = await this.restoreSession();
      if (!restored) return { ok: restored === false, logged_in: restored, assignments: [] };
    }
    const version = ++this.statusVersion;
    const cliSt = await this.runBridgeCmd(["status"], 40_000);
    if (version !== this.statusVersion) return cliSt;
    if (typeof cliSt.logged_in !== "boolean" || cliSt.reason) {
      this.accountNotice = "暂时无法查询 Colab 状态，请稍后刷新";
      this.scheduleRenewal(15_000);
      return cliSt;
    }
    this.accountNotice = "";
    if (!cliSt.logged_in) {
      this.account = { loggedIn: false, assignments: [] };
      return cliSt;
    }
    let ccu: ColabRuntimeStatus["ccu"];
    const rawCcu = cliSt.ccu as Record<string, unknown> | undefined;
    if (cliSt.api_unavailable || rawCcu?.list_warning) {
      this.account.loggedIn = true;
      this.accountNotice = "已读取 Google 凭证，暂时无法查询 Colab 实例，请稍后刷新";
      return cliSt;
    }
    if (rawCcu) {
      ccu = {
        tier: rawCcu.tier ? String(rawCcu.tier) : undefined,
        paidBalance: typeof rawCcu.paid_balance === "number" ? rawCcu.paid_balance : null,
        freeQuota: typeof rawCcu.free_quota === "number" ? rawCcu.free_quota : null
      };
    }
    const rawAssigns = (cliSt.assignments as Array<Record<string, unknown>>) || [];
    const assignments = rawAssigns.map((a) => ({
      endpoint: String(a.endpoint || ""),
      accelerator: String(a.accelerator || "NONE"),
      variant: String(a.variant || "DEFAULT"),
      machineShape: String(a.machine_shape || "")
    }));

    this.account = { loggedIn: true, ccu, assignments };
    return cliSt;
  }

  public async getStatus(probeCli = true): Promise<ColabRuntimeStatus> {
    if (probeCli) await this.probeAccount();
    else if (!this.lastCheck || Date.now() - this.lastCheck >= 300_000) await this.restoreSession();
    const { loggedIn, assignments, ccu } = this.account;
    if (probeCli && loggedIn && !this.accountNotice) {
      const activeGpu = assignments.find((a) => a.accelerator.toUpperCase() !== "NONE" && a.endpoint);
      if (activeGpu && (!this.bridgeUrl || this.bridgeEndpoint !== activeGpu.endpoint)) {
        this.activeEndpoint = activeGpu.endpoint;
        this.activeAccelerator = activeGpu.accelerator;
        try {
          await this.ensureLocalBridge(activeGpu.endpoint);
        } catch {
          // 远端尚未注入守护进程时保持待接管摘要
        }
      } else if (assignments.length === 0 && this.bridgeUrl) {
        this.stopLocalBridge();
        this.activeEndpoint = "";
        this.activeAccelerator = "";
      }
    }

    if (this.bridgeUrl) {
      try {
        const res = await this.requestRemote(8189, "/status", { timeoutMs: 12_000 });
        if (res.ok) {
          const d = (await res.json()) as Record<string, any>;
          if (d.assets && typeof d.assets === "object") {
            this.lastRemoteAssetsCache = {
              ts: Date.now(),
              endpoint: this.activeEndpoint,
              assets: d.assets
            };
          }
          const isDriveMounted = Boolean(d.assets?.drive_mounted);
          if (isDriveMounted) {
            this.mountError = "";
            this.pendingDriveAuthUrl = null;
          }
          const tj = d.train_job
            ? ({
                active: Boolean(d.train_job.active),
                outputName: String(d.train_job.output_name || ""),
                step: Number(d.train_job.step || 0),
                totalSteps: Number(d.train_job.total_steps || 0),
                epoch: Number(d.train_job.epoch || 0),
                totalEpochs: Number(d.train_job.total_epochs || 0),
                loss: typeof d.train_job.loss === "number" ? d.train_job.loss : null,
                lossHistory: Array.isArray(d.train_job.loss_history) ? d.train_job.loss_history : [],
                lr: d.train_job.lr ? String(d.train_job.lr) : null,
                checkpoints: Array.isArray(d.train_job.checkpoints) ? d.train_job.checkpoints : [],
                samples: Array.isArray(d.train_job.samples) ? d.train_job.samples : [],
                autoUnassignAfterTrain: Boolean(d.train_job.auto_unassign_after_train)
              } satisfies TrainJobTelemetry)
            : null;

          const ij = d.infer_job
            ? ({
                active: Boolean(d.infer_job.active),
                promptId: String(d.infer_job.prompt_id || ""),
                node: d.infer_job.node !== null && d.infer_job.node !== undefined ? String(d.infer_job.node) : null,
                step: Number(d.infer_job.step || 0),
                maxSteps: Number(d.infer_job.max_steps || 0),
                updatedAt: Number(d.infer_job.updated_at || 0)
              } satisfies InferJobTelemetry)
            : null;

          return {
            loggedIn,
            pendingDriveAuthUrl: this.pendingDriveAuthUrl,
            driveMounted: isDriveMounted,
            connected: true,
            endpoint: this.activeEndpoint,
            accelerator: d.gpu?.name || this.activeAccelerator || "GPU",
            bridgeUrl: this.bridgeUrl,
            mode: d.mode || "idle",
            statusMessage: this.mountError || (this.pendingDriveAuthUrl
              ? "请在浏览器允许访问后点击「已授权，继续挂载」"
              : this.driveMountProc && !isDriveMounted ? "正在挂载 Google Drive…" : String(d.status_message || "在线")),
            lastError: d.last_error ? String(d.last_error) : null,
            ccu,
            gpu: d.gpu
              ? {
                  available: Boolean(d.gpu.available),
                  name: String(d.gpu.name || "GPU"),
                  vramUsedMb: Number(d.gpu.vram_used_mb || 0),
                  vramTotalMb: Number(d.gpu.vram_total_mb || 0),
                  utilizationPct: Number(d.gpu.utilization_pct || 0)
                }
              : undefined,
            watchdog: d.watchdog
              ? {
                  enabled: Boolean(d.watchdog.enabled),
                  idleTimeoutMinutes: Number(d.watchdog.idle_timeout_minutes || 35),
                  remainingSeconds: Number(d.watchdog.remaining_seconds || 0)
                }
              : undefined,
            assignments,
            trainJob: tj,
            inferJob: ij,
            recentLogs: Array.isArray(d.recent_logs) ? d.recent_logs : []
          };
        }
      } catch {
        // 桥接暂时不可达，继续返回离线摘要
      }
    }

    if (loggedIn) {
      this.pendingAuthUrl = null;
    }

    return {
      loggedIn,
      pendingAuthUrl: loggedIn ? null : this.pendingAuthUrl,
      connected: false,
      endpoint: this.activeEndpoint,
      accelerator: this.activeAccelerator,
      bridgeUrl: this.bridgeUrl,
      mode: "disconnected",
      statusMessage: this.accountNotice || (this.lastTakeoverHint?.message
        ? this.lastTakeoverHint.message
        : !loggedIn && this.pendingAuthUrl
          ? "正在等待浏览器完成 Google OAuth 授权回调..."
          : assignments.length > 0
            ? `检测到 ${assignments.length} 个云端活跃运行时，可一键接管`
            : loggedIn
              ? "Google Colab 已登录，当前未连接 GPU"
              : "尚未登录 Google Colab（点击登录自动跳转浏览器完成 PKCE 授权）"),
      lastError: null,
      needWebTakeover: this.lastTakeoverHint?.needWebTakeover,
      colabUrl: this.lastTakeoverHint?.colabUrl,
      ccu,
      assignments,
      trainJob: null,
      recentLogs: []
    };
  }
}
