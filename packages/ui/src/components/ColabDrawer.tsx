import React, { useState } from "react";
import { IconCloud, IconRefresh } from "./Icons";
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
      <div className="af-row" style={{ justifyContent: "space-between", marginBottom: 10 }}>
        <div className="af-row" style={{ gap: 10 }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
            <IconCloud size={15} />
            <span>Colab 云端算力运行时</span>
          </span>
          {typeof colab.ccu?.paidBalance === "number" && (
            <span className="af-pill">余额 {colab.ccu.paidBalance.toFixed(1)} CU</span>
          )}
          <span style={{ color: "var(--af-text-muted)", fontSize: 12 }}>{colab.statusMessage}</span>
        </div>

        <div className="af-row">
          <button type="button" className="af-btn sm" disabled={busy} onClick={onRefresh}>
            <IconRefresh size={12} />
            <span>刷新状态</span>
          </button>
          {!colab.loggedIn && (
            <button type="button" className="af-btn sm primary" disabled={busy} onClick={() => onAction("login")}>
              Google OAuth 登录
            </button>
          )}
        </div>
      </div>

      {!colab.loggedIn && colab.pendingAuthUrl && (
        <div className="af-alert info" style={{ marginBottom: 8 }}>
          <div>已在浏览器发起 Google 授权，点击允许后面板会自动同步登录状态。</div>
          <div className="af-row" style={{ marginTop: 6 }}>
            {canOpenLink && (
              <button type="button" className="af-btn sm primary" onClick={() => onOpenExternal(colab.pendingAuthUrl!)}>
                手动打开授权页
              </button>
            )}
            <button type="button" className="af-btn sm" disabled={busy} onClick={onRefresh}>
              已完成授权，立即刷新
            </button>
          </div>
        </div>
      )}

      {colab.pendingDriveAuthUrl && (
        <div className="af-alert info" style={{ marginBottom: 8 }}>
          <div>首次挂载 Google Drive 需在浏览器确认授权，完成后将自动只读装载云盘权重。</div>
          <div className="af-row" style={{ marginTop: 6 }}>
            {canOpenLink && (
              <button
                type="button"
                className="af-btn sm primary"
                onClick={() => onOpenExternal(colab.pendingDriveAuthUrl!)}
              >
                打开云盘挂载授权页
              </button>
            )}
            <button type="button" className="af-btn sm" disabled={busy} onClick={() => onAction("mount_drive")}>
              已授权，继续挂载
            </button>
          </div>
        </div>
      )}

      {colab.needWebTakeover && (
        <div className="af-alert info" style={{ marginBottom: 8 }}>
          <div>无头申请遇到风控或配额限制：请先在网页连接 Colab GPU，再点击「接管网页实例」。</div>
          <div className="af-row" style={{ marginTop: 6 }}>
            {canOpenLink && (
              <button
                type="button"
                className="af-btn sm"
                onClick={() => onOpenExternal(colab.colabUrl || "https://colab.research.google.com/")}
              >
                打开 Colab 网页
              </button>
            )}
            <button type="button" className="af-btn sm primary" disabled={busy} onClick={() => onAction("adopt")}>
              接管网页已开 GPU
            </button>
          </div>
        </div>
      )}

      <div className="af-row">
        <select
          className="af-select"
          style={{ width: 140 }}
          value={gpu}
          onChange={(e) => setGpu(e.target.value as "T4" | "L4" | "A100")}
        >
          <option value="T4">T4 GPU (16GB)</option>
          <option value="L4">L4 GPU (24GB)</option>
          <option value="A100">A100 GPU (40GB+)</option>
        </select>

        <label className="af-row" style={{ fontSize: 12, color: "var(--af-text-muted)", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={highMem}
            onChange={(e) => setHighMem(e.target.checked)}
            style={{ accentColor: "var(--af-accent)" }}
          />
          <span>高内存 (High-RAM)</span>
        </label>

        {!colab.connected ? (
          <>
            <button
              type="button"
              className="af-btn primary"
              disabled={busy}
              onClick={() => onAction("connect", { gpu, highMem })}
            >
              连接 GPU 并装载云盘 Anima
            </button>
            <button type="button" className="af-btn" disabled={busy} onClick={() => onAction("adopt")}>
              接管已有实例 ({colab.assignments.length})
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="af-btn"
              disabled={busy || colab.mode === "ready_inference"}
              onClick={() => onAction("switch_inference")}
            >
              切回 ComfyUI 生图
            </button>
            <button type="button" className="af-btn" disabled={busy || !!colab.pendingDriveAuthUrl} onClick={() => onAction(colab.driveMounted ? "reload_loras" : "mount_drive")}>
              {colab.driveMounted ? "重载云盘 LoRA" : "挂载 Google Drive"}
            </button>
            <button type="button" className="af-btn danger" disabled={busy} onClick={() => onAction("unassign")}>
              释放 GPU 停止计费
            </button>
          </>
        )}
      </div>

      {colab.gpu?.available && (
        <div className="af-row" style={{ marginTop: 8, fontSize: 11.5, color: "var(--af-text-muted)", gap: 14 }}>
          <span>显卡: {colab.gpu.name}</span>
          <span>
            显存: {colab.gpu.vramUsedMb} / {colab.gpu.vramTotalMb} MB
          </span>
          {colab.watchdog?.enabled && (
            <span>空闲自动停机剩余 {Math.ceil(colab.watchdog.remainingSeconds / 60)} 分钟</span>
          )}
        </div>
      )}

      {colab.recentLogs.length > 0 && (
        <div className="af-log-box" style={{ marginTop: 8 }}>
          {colab.recentLogs.slice(-10).join("\n")}
        </div>
      )}
    </div>
  );
};
