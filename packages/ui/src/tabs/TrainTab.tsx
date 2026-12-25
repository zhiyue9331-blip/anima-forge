import React, { useState } from "react";
import type { ColabStatus } from "../types";

interface Props {
  colab: ColabStatus;
  datasetProjects: string[];
  defaultAutoUnassign: boolean;
  busy: boolean;
  canSendMessage: boolean;
  onDatasetAction: (payload: Record<string, unknown>) => Promise<Record<string, any> | null>;
  onStartTrain: (payload: Record<string, unknown>) => Promise<void>;
  onStopTrain: () => Promise<void>;
  onSwitchToInferenceTest: () => Promise<void>;
  onFetchTrainSample: (remotePath: string) => Promise<string | null>;
  onAskAgentAction: (message: string) => void;
}

export const TrainTab: React.FC<Props> = ({
  colab,
  datasetProjects,
  defaultAutoUnassign,
  busy,
  canSendMessage,
  onDatasetAction,
  onStartTrain,
  onStopTrain,
  onSwitchToInferenceTest,
  onFetchTrainSample,
  onAskAgentAction
}) => {
  const [projectName, setProjectName] = useState(datasetProjects[0] || "lanhaiqing_anima_v2");
  const [triggerWord, setTriggerWord] = useState("lanhaiqing");
  const [customDir, setCustomDir] = useState("");
  const [dsSummary, setDsSummary] = useState<Record<string, any> | null>(null);

  const [numRepeats, setNumRepeats] = useState(5);
  const [maxEpochs, setMaxEpochs] = useState(10);
  const [saveEvery, setSaveEvery] = useState(2);
  const [networkDim, setNetworkDim] = useState(32);
  const [networkAlpha, setNetworkAlpha] = useState(16);
  const [optimizer, setOptimizer] = useState("AdamW8bit");
  const [learningRate, setLearningRate] = useState("8e-5");
  const [autoUnassign, setAutoUnassign] = useState(defaultAutoUnassign);

  const [samplePreviewUrl, setSamplePreviewUrl] = useState<string | null>(null);

  const handleInspect = async () => {
    const res = await onDatasetAction({
      action: "inspect",
      projectName,
      triggerWord,
      customDir: customDir.trim() || undefined
    });
    if (res?.summary) setDsSummary(res.summary);
  };

  const handleSyncDrive = async () => {
    await onDatasetAction({
      action: "sync_to_drive",
      projectName,
      triggerWord,
      customDir: customDir.trim() || undefined
    });
  };

  const tj = colab.trainJob;
  const lossPoints = tj?.lossHistory || [];

  const renderLossChart = () => {
    if (lossPoints.length < 2) {
      return (
        <div style={{ fontSize: 12, color: "var(--af-text-muted)", padding: "18px 0", textAlign: "center" }}>
          训练启动后将在此实时绘制 Loss 收敛曲线（Anima 建议控制在 1000~2000 步内防止线条僵硬）
        </div>
      );
    }
    const w = 420;
    const h = 120;
    const losses = lossPoints.map((p) => p.loss);
    const minL = Math.min(...losses);
    const maxL = Math.max(...losses, minL + 0.01);
    const pts = lossPoints
      .map((p, i) => {
        const x = (i / (lossPoints.length - 1)) * (w - 20) + 10;
        const y = h - 14 - ((p.loss - minL) / (maxL - minL)) * (h - 28);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");

    return (
      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: "100%", height: 130, background: "var(--af-bg-elevated)", borderRadius: 8 }}>
        <polyline fill="none" stroke="#818cf8" strokeWidth="2.2" points={pts} />
        <text x={10} y={14} fill="#94a3b8" fontSize="10">
          Max: {maxL.toFixed(4)}
        </text>
        <text x={10} y={h - 4} fill="#94a3b8" fontSize="10">
          Latest Loss: {losses[losses.length - 1].toFixed(4)} (Step {tj?.step}/{tj?.totalSteps})
        </text>
      </svg>
    );
  };

  return (
    <div className="af-grid-2">
      <div className="af-card">
        <div className="af-card-title">
          <span>📦 1. 本地零 GPU 数据集备料与云盘同步</span>
          <span style={{ fontSize: 11, color: "var(--af-text-muted)" }}>特征解耦 · Keep Tokens = 1</span>
        </div>

        <div className="af-row">
          <div className="af-field" style={{ flex: 1 }}>
            <span className="af-label">项目 / 输出 LoRA 名称</span>
            <input className="af-input" value={projectName} onChange={(e) => setProjectName(e.target.value)} />
          </div>
          <div className="af-field" style={{ width: 150 }}>
            <span className="af-label">首位固定触发词</span>
            <input className="af-input" value={triggerWord} onChange={(e) => setTriggerWord(e.target.value)} />
          </div>
        </div>

        <div className="af-field">
          <span className="af-label">本地素材文件夹路径（留空则使用默认插件数据集目录）</span>
          <input
            className="af-input"
            value={customDir}
            onChange={(e) => setCustomDir(e.target.value)}
            placeholder="例如: E:\datasets\my_character"
          />
        </div>

        <div className="af-row">
          <button className="af-btn" disabled={busy} onClick={handleInspect}>
            🔍 检查分辨率与标签
          </button>
          <button className="af-btn" disabled={busy} onClick={handleSyncDrive}>
            ☁️ 一键同步数据集至 Google Drive
          </button>
          {canSendMessage && (
            <button
              className="af-btn"
              onClick={() =>
                onAskAgentAction(
                  `请使用 anima_dataset_manage 工具检查项目 "${projectName}"${customDir ? ` (目录: ${customDir})` : ""} 的图片，按 Anima Qwen3 特征解耦规范（触发词 "${triggerWord}" 放首位，固有五官内化、可变服装显式标注）自动批量打标并同步到云端硬盘。`
                )
              }
            >
              🤖 让 Agent 自动看图批量打标
            </button>
          )}
        </div>

        {dsSummary && (
          <div className="af-alert">
            <div>
              共检测到 <strong>{dsSummary.totalImages}</strong> 张训练图，已打标{" "}
              <strong>{dsSummary.captionedCount}</strong> 张
              {dsSummary.totalImages > 0 && (
                <span>
                  {" "}
                  · 预计总步数: <strong>{dsSummary.totalImages * numRepeats * maxEpochs}</strong> 步
                </span>
              )}
            </div>
            <div style={{ fontSize: 11, color: "var(--af-text-muted)", marginTop: 3 }}>
              本地路径: {dsSummary.localDir}
            </div>
            {dsSummary.lowResWarnings?.length > 0 && (
              <div style={{ color: "var(--af-warning)", marginTop: 4 }}>
                ⚠️ 低分辨率提醒: {dsSummary.lowResWarnings.join("; ")}
              </div>
            )}
          </div>
        )}

        <hr style={{ border: 0, borderTop: "1px solid var(--af-border)", width: "100%", margin: "4px 0" }} />

        <div className="af-card-title">
          <span>🔥 2. Anima 2B 专属炼丹甜点参数</span>
          <span style={{ fontSize: 11, color: "var(--af-text-muted)" }}>只训 DiT · 冻结 Qwen3 · 2D VAE 加速</span>
        </div>

        <div className="af-row">
          <div className="af-field" style={{ width: 92 }}>
            <span className="af-label">Repeat</span>
            <input
              type="number"
              className="af-input"
              min={1}
              max={20}
              value={numRepeats}
              onChange={(e) => setNumRepeats(Number(e.target.value))}
            />
          </div>
          <div className="af-field" style={{ width: 92 }}>
            <span className="af-label">Epochs</span>
            <input
              type="number"
              className="af-input"
              min={2}
              max={30}
              value={maxEpochs}
              onChange={(e) => setMaxEpochs(Number(e.target.value))}
            />
          </div>
          <div className="af-field" style={{ width: 105 }}>
            <span className="af-label">每几轮存盘</span>
            <input
              type="number"
              className="af-input"
              min={1}
              max={10}
              value={saveEvery}
              onChange={(e) => setSaveEvery(Number(e.target.value))}
            />
          </div>
          <div className="af-field" style={{ width: 92 }}>
            <span className="af-label">Rank (Dim)</span>
            <select className="af-select" value={networkDim} onChange={(e) => setNetworkDim(Number(e.target.value))}>
              <option value={16}>16</option>
              <option value={32}>32</option>
              <option value={64}>64</option>
            </select>
          </div>
          <div className="af-field" style={{ width: 92 }}>
            <span className="af-label">Alpha</span>
            <select
              className="af-select"
              value={networkAlpha}
              onChange={(e) => setNetworkAlpha(Number(e.target.value))}
            >
              <option value={8}>8</option>
              <option value={16}>16</option>
              <option value={32}>32</option>
            </select>
          </div>
        </div>

        <div className="af-row">
          <div className="af-field" style={{ flex: 1 }}>
            <span className="af-label">优化器</span>
            <select className="af-select" value={optimizer} onChange={(e) => setOptimizer(e.target.value)}>
              <option value="AdamW8bit">AdamW8bit (推荐·稳健省显存)</option>
              <option value="pytorch_optimizer.CAME">CAME</option>
              <option value="Prodigy">Prodigy (自适应LR=1.0)</option>
            </select>
          </div>
          <div className="af-field" style={{ width: 130 }}>
            <span className="af-label">学习率 (LR)</span>
            <input
              className="af-input"
              value={optimizer === "Prodigy" ? "1.0" : learningRate}
              disabled={optimizer === "Prodigy"}
              onChange={(e) => setLearningRate(e.target.value)}
            />
          </div>
        </div>

        <label className="af-row" style={{ fontSize: 12, cursor: "pointer" }}>
          <input type="checkbox" checked={autoUnassign} onChange={(e) => setAutoUnassign(e.target.checked)} />
          🛡️ 完训且权重同步云盘后自动释放 Colab GPU（若想训完立即同卡试丹请取消勾选）
        </label>

        <div className="af-row">
          <button
            className="af-btn primary"
            disabled={busy || !colab.connected || Boolean(tj?.active)}
            onClick={() =>
              onStartTrain({
                outputName: projectName,
                triggerWord,
                numRepeats,
                maxTrainEpochs: maxEpochs,
                saveEveryNEpochs: saveEvery,
                networkDim,
                networkAlpha,
                optimizer,
                learningRate,
                autoUnassignAfterTrain: autoUnassign
              })
            }
          >
            🚀 停 ComfyUI 并启动云端炼丹
          </button>

          {tj?.active && (
            <button className="af-btn danger" disabled={busy} onClick={onStopTrain}>
              ⏹️ 提前早停
            </button>
          )}

          <button
            className="af-btn"
            disabled={busy || !colab.connected}
            onClick={onSwitchToInferenceTest}
            title="在同一张 Colab GPU 上关闭训练器、自动装载刚转换好的 ComfyUI 格式新 LoRA 并启动无头 ComfyUI"
          >
            🧪 一键切回 ComfyUI 现场试丹
          </button>
        </div>
      </div>

      <div className="af-card">
        <div className="af-card-title">
          <span>📈 实时训练遥测与防过拟合监控</span>
          {canSendMessage && tj && (
            <button
              className="af-chip"
              onClick={() =>
                onAskAgentAction(
                  `请调用 anima_colab_status 查看当前 Anima LoRA 训练任务 "${tj.outputName}" 的 Loss 曲线与各轮次情况，帮我判断是否过拟合以及推荐哪一轮 Checkpoint 最佳。`
                )
              }
            >
              🩺 让 Agent 诊断过拟合
            </button>
          )}
        </div>

        {renderLossChart()}

        {tj && (
          <div className="af-alert">
            <div>
              任务: <strong>{tj.outputName || "未启动"}</strong> · 状态:{" "}
              <strong>{tj.active ? "🔥 训练进行中" : "已结束/待机"}</strong>
            </div>
            <div>
              进度: Step {tj.step} / {tj.totalSteps} · Epoch {tj.epoch} / {tj.totalEpochs} · 已产出 Checkpoint:{" "}
              {tj.checkpoints.length} 个（自动同步 <code>comfyui_format</code>）
            </div>
          </div>
        )}

        {tj?.samples && tj.samples.length > 0 && (
          <div className="af-field">
            <span className="af-label">分阶段验证样图（点击查看固定种子演进对比）</span>
            <div className="af-row">
              {tj.samples.map((s) => (
                <button
                  key={s.path}
                  className="af-chip"
                  onClick={async () => {
                    const url = await onFetchTrainSample(s.path);
                    if (url) setSamplePreviewUrl(url);
                  }}
                >
                  🖼️ {s.name}
                </button>
              ))}
            </div>
          </div>
        )}

        {samplePreviewUrl && (
          <div className="af-preview-box">
            <img className="af-preview-img" src={samplePreviewUrl} alt="Training sample" />
          </div>
        )}
      </div>
    </div>
  );
};
