import React, { useState } from "react";
import { IconCloud, IconSettings } from "../components/Icons";
import type { DriveModelAsset, PublicSettings } from "../types";

interface Props {
  settings: PublicSettings;
  assets: {
    baseModels: DriveModelAsset[];
    loras: DriveModelAsset[];
    localDriveDetected: boolean;
  };
  accentTheme: "mist" | "sage";
  onAccentThemeChange: (next: "mist" | "sage") => void;
  busy: boolean;
  onSave: (patch: Record<string, unknown>) => Promise<void>;
}

export const SettingsTab: React.FC<Props> = ({
  settings,
  assets,
  accentTheme,
  onAccentThemeChange,
  busy,
  onSave
}) => {
  const [driveRootsText, setDriveRootsText] = useState(settings.driveRoots.join("\n"));
  const [localDriveMount, setLocalDriveMount] = useState(settings.localDriveMount);
  const [idleMinutes, setIdleMinutes] = useState(settings.idleTimeoutMinutes);
  const [autoUnassign, setAutoUnassign] = useState(settings.autoUnassignAfterTrain);
  const [hfEndpoint, setHfEndpoint] = useState(settings.hfEndpoint);
  const [geminiModel, setGeminiModel] = useState(settings.geminiModel);
  const [geminiApiKey, setGeminiApiKey] = useState("");
  const [openaiBaseUrl, setOpenaiBaseUrl] = useState(settings.openaiBaseUrl);
  const [openaiModel, setOpenaiModel] = useState(settings.openaiModel);
  const [openaiApiKey, setOpenaiApiKey] = useState("");

  const handleSave = async () => {
    const patch: Record<string, unknown> = {
      driveRoots: driveRootsText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
      localDriveMount: localDriveMount.trim(),
      idleTimeoutMinutes: Number(idleMinutes),
      autoUnassignAfterTrain: autoUnassign,
      hfEndpoint: hfEndpoint.trim(),
      geminiModel: geminiModel.trim(),
      openaiBaseUrl: openaiBaseUrl.trim(),
      openaiModel: openaiModel.trim()
    };
    if (geminiApiKey.trim()) patch.geminiApiKey = geminiApiKey.trim();
    if (openaiApiKey.trim()) patch.openaiApiKey = openaiApiKey.trim();
    await onSave(patch);
    setGeminiApiKey("");
    setOpenaiApiKey("");
  };

  return (
    <div className="af-pane-split">
      <div className="af-pane-col">
        <div className="af-pane-title">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
            <IconSettings size={15} />
            <span>画室界面与云盘算力配置</span>
          </span>
        </div>

        <div className="af-field">
          <span className="af-label">画室强调色（仅用于选中态、操作反馈与进度）</span>
          <div className="af-row">
            <button
              type="button"
              className={`af-btn sm ${accentTheme === "mist" ? "primary" : ""}`}
              onClick={() => onAccentThemeChange("mist")}
            >
              浅雾蓝 (首版默认)
            </button>
            <button
              type="button"
              className={`af-btn sm ${accentTheme === "sage" ? "primary" : ""}`}
              onClick={() => onAccentThemeChange("sage")}
            >
              鼠尾草绿 (备选)
            </button>
          </div>
        </div>

        <div className="af-field">
          <span className="af-label">Colab 云盘搜索目录（每行一个；首行为主目录，其余只读复用）</span>
          <textarea
            className="af-textarea"
            rows={3}
            value={driveRootsText}
            onChange={(e) => setDriveRootsText(e.target.value)}
          />
        </div>

        <div className="af-field">
          <span className="af-label">本机 Google Drive 桌面版挂载路径（用于离线扫描云盘资产与数据集同步）</span>
          <input
            className="af-input"
            value={localDriveMount}
            onChange={(e) => setLocalDriveMount(e.target.value)}
            placeholder="例如: G:\我的云端硬盘"
          />
        </div>

        <div className="af-row">
          <div className="af-field" style={{ width: 170 }}>
            <span className="af-label">空闲自动停机 (分钟)</span>
            <input
              type="number"
              className="af-input"
              min={5}
              max={180}
              value={idleMinutes}
              onChange={(e) => setIdleMinutes(Number(e.target.value))}
            />
          </div>
          <div className="af-field" style={{ flex: 1 }}>
            <span className="af-label">HuggingFace 下载源</span>
            <select className="af-select" value={hfEndpoint} onChange={(e) => setHfEndpoint(e.target.value)}>
              <option value="">官方源 (huggingface.co)</option>
              <option value="https://hf-mirror.com">国内镜像 (hf-mirror.com)</option>
            </select>
          </div>
        </div>

        <label className="af-row" style={{ fontSize: 12, color: "var(--af-text-muted)", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={autoUnassign}
            onChange={(e) => setAutoUnassign(e.target.checked)}
            style={{ accentColor: "var(--af-accent)" }}
          />
          <span>训练完成且权重落盘后默认自动释放 Colab 运行时</span>
        </label>

        <div style={{ borderTop: "1px solid var(--af-border)", paddingTop: 12 }} />

        <div style={{ fontSize: 12.5, fontWeight: 600 }}>多模态绘图 API 密钥 (BYOK · 仅本地加密存储)</div>

        <div className="af-row">
          <div className="af-field" style={{ flex: 1 }}>
            <span className="af-label">Gemini Image 模型</span>
            <input className="af-input" value={geminiModel} onChange={(e) => setGeminiModel(e.target.value)} />
          </div>
          <div className="af-field" style={{ flex: 1 }}>
            <span className="af-label">
              Gemini API Key {settings.hasGeminiApiKey ? "(已配置)" : "(未配置)"}
            </span>
            <input
              type="password"
              className="af-input"
              value={geminiApiKey}
              onChange={(e) => setGeminiApiKey(e.target.value)}
              placeholder={settings.hasGeminiApiKey ? "留空保持原密钥不变" : "AIza..."}
            />
          </div>
        </div>

        <div className="af-row">
          <div className="af-field" style={{ flex: 1 }}>
            <span className="af-label">OpenAI 兼容 Base URL</span>
            <input className="af-input" value={openaiBaseUrl} onChange={(e) => setOpenaiBaseUrl(e.target.value)} />
          </div>
          <div className="af-field" style={{ width: 135 }}>
            <span className="af-label">模型名称</span>
            <input className="af-input" value={openaiModel} onChange={(e) => setOpenaiModel(e.target.value)} />
          </div>
        </div>

        <div className="af-field">
          <span className="af-label">OpenAI API Key {settings.hasOpenaiApiKey ? "(已配置)" : "(未配置)"}</span>
          <input
            type="password"
            className="af-input"
            value={openaiApiKey}
            onChange={(e) => setOpenaiApiKey(e.target.value)}
            placeholder={settings.hasOpenaiApiKey ? "留空保持原密钥不变" : "sk-..."}
          />
        </div>

        <button type="button" className="af-btn primary" disabled={busy} onClick={handleSave}>
          保存配置并重新扫描云盘资产
        </button>
      </div>

      <div className="af-pane-col">
        <div className="af-pane-title">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
            <IconCloud size={15} />
            <span>已识别的可复用云盘模型清单</span>
          </span>
          <span style={{ fontSize: 11, color: "var(--af-text-subtle)" }}>
            {assets.localDriveDetected ? "本机云盘直连已就绪" : "连接 Colab 后在线读取"}
          </span>
        </div>

        <div className="af-field">
          <span className="af-label">Anima 底模组件 ({assets.baseModels.length})</span>
          {assets.baseModels.length === 0 ? (
            <div style={{ color: "var(--af-text-subtle)", fontSize: 12 }}>
              暂未扫描到底模缓存（首次开卡将自动拉取并存入云盘）
            </div>
          ) : (
            assets.baseModels.map((b) => (
              <div key={`${b.category}:${b.name}`} className="af-alert" style={{ padding: "6px 10px" }}>
                <strong>{b.name}</strong> · <span style={{ color: "var(--af-text-muted)" }}>{b.category}</span> ·{" "}
                {b.sizeMb} MB
              </div>
            ))
          )}
        </div>

        <div className="af-field">
          <span className="af-label">ComfyUI 兼容格式 LoRA 权重 ({assets.loras.length})</span>
          {assets.loras.length === 0 ? (
            <div style={{ color: "var(--af-text-subtle)", fontSize: 12 }}>暂未发现已训练的 LoRA 权重</div>
          ) : (
            assets.loras.map((l) => (
              <div key={l.name} className="af-alert" style={{ padding: "6px 10px" }}>
                <strong>{l.name}</strong> · {l.sizeMb} MB
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
