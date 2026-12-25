import React, { useState } from "react";
import type { ColabStatus } from "../types";

interface Props {
  colab: ColabStatus;
  defaultGpu: "T4" | "L4" | "A100";
  busy: boolean;
  canOpenLink: boolean;
  onAction: (action: string, extra?: Record<string, unknown>) => Promise<void>;
  onOpenExternal: (url: string) => void;
  onRefresh: () => Promise<void>;
}

export const ColabDrawer: React.FC<Props> = ({
  colab,
  defaultGpu,
  busy,
  canOpenLink,
  onAction,
  onOpenExternal,
  onRefresh
}) => {
  const [gpu, setGpu] = useState<"T4" | "L4" | "A100">(defaultGpu || "T4");
  const [highMem, setHighMem] = useState(false);

  return (
    <div className="af-drawer">
      <div className="af-row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
        <div>
          <strong>☁️ Google Colab 零公网算力底座</strong>
          {typeof colab.ccu?.paidBalance === "number" && (
            <span className="af-pill" style={{ marginLeft: 8 }}>
              ⚡ 算力余额: {colab.ccu.paidBalance.toFixed(1)} CU
            </span>
          )}
          <span style={{ marginLeft: 10, color: "var(--af-text-muted)" }}>{colab.statusMessage}</span>
        </div>
        <div className="af-row">
          <button className="af-btn sm" disabled={busy} onClick={onRefresh}>
            刷新状态
          </button>
          {!colab.loggedIn && (
            <button className="af-btn sm primary" disabled={busy} onClick={() => onAction("login")}>
              Google OAuth 登录
            </button>
          )}
        </div>
      </div>

      {!colab.loggedIn && colab.pendingAuthUrl && (
        <div className="af-alert info" style={{ marginBottom: 8 }}>
          <div>🌐 已在默认浏览器打开 Google 授权页面，点击「允许」后面板会自动变为已登录状态。</div>
          <div className="af-row" style={{ marginTop: 6 }}>
            {canOpenLink && (
              <button className="af-btn sm primary" onClick={() => onOpenExternal(colab.pendingAuthUrl!)}>
                🔗 若浏览器未弹出，点击此处手动打开授权页
              </button>
            )}
            <button className="af-btn sm" disabled={busy} onClick={onRefresh}>
              我已完成授权，立即刷新
            </button>
          </div>
        </div>
      )}

      {colab.pendingDriveAuthUrl && (
        <div className="af-alert info" style={{ marginBottom: 8 }}>
          <div>☁️ 首次挂载 Google Drive 需要在浏览器点击一次「允许」（授权后会自动挂载云盘并启动 ComfyUI 装载 Anima 权重）。</div>
          <div className="af-row" style={{ marginTop: 6 }}>
            {canOpenLink && (
              <button className="af-btn sm primary" onClick={() => onOpenExternal(colab.pendingDriveAuthUrl!)}>
                🔗 打开 Google Drive 挂载授权页
              </button>
            )}
            <button className="af-btn sm" disabled={busy} onClick={onRefresh}>
              刷新挂载进度
            </button>
          </div>
        </div>
      )}

      {colab.needWebTakeover && (
        <div className="af-alert info" style={{ marginBottom: 8 }}>
          <div>💡 无头申请遇到 Google 503 风控或配额限制：请先在浏览器打开 Colab 连接 GPU，再点击「一键接管网页实例」。</div>
          <div className="af-row" style={{ marginTop: 6 }}>
            {canOpenLink && (
              <button
                className="af-btn sm"
                onClick={() => onOpenExternal(colab.colabUrl || "https://colab.research.google.com/")}
              >
                打开 Colab 网页
              </button>
            )}
            <button className="af-btn sm primary" disabled={busy} onClick={() => onAction("adopt")}>
              一键接管网页已开 GPU
            </button>
          </div>
        </div>
      )}

      <div className="af-row">
        <select
          className="af-select"
          style={{ width: 130 }}
          value={gpu}
          onChange={(e) => setGpu(e.target.value as "T4" | "L4" | "A100")}
        >
          <option value="T4">T4 GPU (16GB)</option>
          <option value="L4">L4 GPU (24GB)</option>
          <option value="A100">A100 GPU (40GB+)</option>
        </select>

        <label className="af-row" style={{ fontSize: 12, cursor: "pointer" }}>
          <input type="checkbox" checked={highMem} onChange={(e) => setHighMem(e.target.checked)} />
          高内存 (High-RAM)
        </label>

        {!colab.connected ? (
          <>
            <button
              className="af-btn primary"
              disabled={busy}
              onClick={() => onAction("connect", { gpu, highMem })}
            >
              🚀 一键开卡并装载云盘 Anima
            </button>
            <button className="af-btn" disabled={busy} onClick={() => onAction("adopt")}>
              🔗 接管已有 Colab 实例 ({colab.assignments.length})
            </button>
          </>
        ) : (
          <>
            <button
              className="af-btn"
              disabled={busy || colab.mode === "ready_inference"}
              onClick={() => onAction("switch_inference")}
            >
              🎨 切到无头 ComfyUI 生图
            </button>
            <button className="af-btn" disabled={busy} onClick={() => onAction("reload_loras")}>
              🔄 热重载云盘 LoRA
            </button>
            <button className="af-btn danger" disabled={busy} onClick={() => onAction("unassign")}>
              ⏹️ 立即释放 GPU 停止计费
            </button>
          </>
        )}
      </div>

      {colab.gpu?.available && (
        <div className="af-row" style={{ marginTop: 8, fontSize: 11.5, color: "var(--af-text-muted)" }}>
          <span>显卡: {colab.gpu.name}</span>
          <span>
            显存: {colab.gpu.vramUsedMb} / {colab.gpu.vramTotalMb} MB
          </span>
          {colab.watchdog?.enabled && (
            <span>
              🛡️ Watchdog 自动停机保护: 空闲剩余 {Math.ceil(colab.watchdog.remainingSeconds / 60)} 分钟
            </span>
          )}
        </div>
      )}

      {colab.recentLogs.length > 0 && (
        <div className="af-log-box" style={{ marginTop: 8 }}>
          {colab.recentLogs.slice(-12).join("\n")}
        </div>
      )}
    </div>
  );
};
