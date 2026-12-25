import React, { useEffect, useRef, useState } from "react";
import { IconCloud, IconSparkle, IconTrain } from "../components/Icons";
import type { ColabStatus, WorkbenchDraft, WorkbenchTrainDraft } from "../types";

interface Props {
  colab: ColabStatus;
  datasetProjects: string[];
  defaultAutoUnassign: boolean;
  draftState?: WorkbenchDraft | null;
  sessionCacheRef?: React.MutableRefObject<WorkbenchTrainDraft | null>;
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
  draftState,
  sessionCacheRef,
  busy,
  canSendMessage,
  onDatasetAction,
  onStartTrain,
  onStopTrain,
  onSwitchToInferenceTest,
  onFetchTrainSample,
  onAskAgentAction
}) => {
  const seedTrain = sessionCacheRef?.current || draftState?.train;
  const [projectName, setProjectName] = useState(
    () => seedTrain?.projectName || datasetProjects[0] || "lanhaiqing_anima_v2"
  );
  const [triggerWord, setTriggerWord] = useState(() => seedTrain?.triggerWord || "lanhaiqing");
  const [customDir, setCustomDir] = useState(() => seedTrain?.customDir || "");
  const [dsSummary, setDsSummary] = useState<Record<string, any> | null>(null);

  const [numRepeats, setNumRepeats] = useState(() => seedTrain?.numRepeats ?? 5);
  const [maxEpochs, setMaxEpochs] = useState(() => seedTrain?.maxTrainEpochs ?? 10);
  const [saveEvery, setSaveEvery] = useState(() => seedTrain?.saveEveryNEpochs ?? 2);
  const [networkDim, setNetworkDim] = useState(() => seedTrain?.networkDim ?? 32);
  const [networkAlpha, setNetworkAlpha] = useState(() => seedTrain?.networkAlpha ?? 16);
  const [optimizer, setOptimizer] = useState<string>(() => seedTrain?.optimizer || "AdamW8bit");
  const [learningRate, setLearningRate] = useState(() => seedTrain?.learningRate || "8e-5");
  const [autoUnassign, setAutoUnassign] = useState(
    () => seedTrain?.autoUnassignAfterTrain ?? defaultAutoUnassign
  );

  const [samplePreviewUrl, setSamplePreviewUrl] = useState<string | null>(null);
  const appliedRevisionRef = useRef<number>(draftState?.revision || 0);

  useEffect(() => {
    if (!sessionCacheRef) return;
    sessionCacheRef.current = {
      projectName,
      triggerWord,
      customDir,
      numRepeats,
      maxTrainEpochs: maxEpochs,
      saveEveryNEpochs: saveEvery,
      networkDim,
      networkAlpha,
      optimizer: optimizer as WorkbenchTrainDraft["optimizer"],
      learningRate,
      autoUnassignAfterTrain: autoUnassign
    };
  }, [
    sessionCacheRef,
    projectName,
    triggerWord,
    customDir,
    numRepeats,
    maxEpochs,
    saveEvery,
    networkDim,
    networkAlpha,
    optimizer,
    learningRate,
    autoUnassign
  ]);

  useEffect(() => {
    if (!draftState || draftState.revision <= appliedRevisionRef.current) return;
    appliedRevisionRef.current = draftState.revision;

    if (!draftState.merge) {
      setProjectName(datasetProjects[0] || "lanhaiqing_anima_v2");
      setTriggerWord("lanhaiqing");
      setCustomDir("");
      setNumRepeats(5);
      setMaxEpochs(10);
      setSaveEvery(2);
      setNetworkDim(32);
      setNetworkAlpha(16);
      setOptimizer("AdamW8bit");
      setLearningRate("8e-5");
      setAutoUnassign(defaultAutoUnassign);
    }

    const t = draftState.train;
    if (!t) return;
    if (t.projectName !== undefined) setProjectName(t.projectName);
    if (t.triggerWord !== undefined) setTriggerWord(t.triggerWord);
    if (t.customDir !== undefined) setCustomDir(t.customDir);
    if (t.numRepeats !== undefined) setNumRepeats(t.numRepeats);
    if (t.maxTrainEpochs !== undefined) setMaxEpochs(t.maxTrainEpochs);
    if (t.saveEveryNEpochs !== undefined) setSaveEvery(t.saveEveryNEpochs);
    if (t.networkDim !== undefined) setNetworkDim(t.networkDim);
    if (t.networkAlpha !== undefined) setNetworkAlpha(t.networkAlpha);
    if (t.optimizer !== undefined) setOptimizer(t.optimizer);
    if (t.learningRate !== undefined) setLearningRate(t.learningRate);
    if (t.autoUnassignAfterTrain !== undefined) setAutoUnassign(t.autoUnassignAfterTrain);
  }, [draftState?.revision]);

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
        <div
          style={{
            fontSize: 12,
            color: "var(--af-text-subtle)",
            padding: "26px 12px",
            textAlign: "center",
            border: "1px solid var(--af-border)",
            borderRadius: "var(--af-radius)"
          }}
        >
          训练启动后将在此实时绘制 Loss 收敛曲线（建议总步数控制在 1000 ~ 2000 步以内）
        </div>
      );
    }
    const w = 420;
    const h = 128;
    const losses = lossPoints.map((p) => p.loss);
    const minL = Math.min(...losses);
    const maxL = Math.max(...losses, minL + 0.01);
    const pts = lossPoints
      .map((p, i) => {
        const x = (i / (lossPoints.length - 1)) * (w - 20) + 10;
        const y = h - 16 - ((p.loss - minL) / (maxL - minL)) * (h - 32);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");

    return (
      <svg
        viewBox={`0 0 ${w} ${h}`}
        style={{
          width: "100%",
          height: 136,
          background: "#0f1116",
          borderRadius: "var(--af-radius)",
          border: "1px solid var(--af-border)"
        }}
      >
        <polyline fill="none" stroke="var(--af-accent)" strokeWidth="2" points={pts} />
        <text x={10} y={15} fill="var(--af-text-muted)" fontSize="10">
          Max: {maxL.toFixed(4)}
        </text>
        <text x={10} y={h - 5} fill="var(--af-text-muted)" fontSize="10">
          Latest Loss: {losses[losses.length - 1].toFixed(4)} (Step {tj?.step}/{tj?.totalSteps})
        </text>
      </svg>
    );
  };

  return (
    <div className="af-pane-split">
      <div className="af-pane-col">
        <div className="af-pane-title">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
            <IconTrain size={15} />
            <span>Anima 2B LoRA 训练配置</span>
          </span>
          <span style={{ fontSize: 11, color: "var(--af-text-subtle)" }}>特征解耦 · Keep Tokens = 1</span>
        </div>

        <div className="af-row">
          <div className="af-field" style={{ flex: 1 }}>
            <span className="af-label">输出 LoRA 名称</span>
            <input className="af-input" value={projectName} onChange={(e) => setProjectName(e.target.value)} />
          </div>
          <div className="af-field" style={{ width: 150 }}>
            <span className="af-label">首位触发词</span>
            <input className="af-input" value={triggerWord} onChange={(e) => setTriggerWord(e.target.value)} />
          </div>
        </div>

        <div className="af-field">
          <span className="af-label">本地素材目录（留空则使用插件默认数据集路径）</span>
          <input
            className="af-input"
            value={customDir}
            onChange={(e) => setCustomDir(e.target.value)}
            placeholder="例如: E:\datasets\my_character"
          />
        </div>

        <div className="af-row">
          <button type="button" className="af-btn sm" disabled={busy} onClick={handleInspect}>
            检查分辨率与标签
          </button>
          <button type="button" className="af-btn sm" disabled={busy} onClick={handleSyncDrive}>
            <IconCloud size={13} />
            <span>同步数据集至云盘</span>
          </button>
          {canSendMessage && (
            <button
              type="button"
              className="af-btn sm"
              onClick={() =>
                onAskAgentAction(
                  `请使用 anima_dataset_manage 工具检查项目 "${projectName}"${customDir ? ` (目录: ${customDir})` : ""} 的图片，按 Anima Qwen3 特征解耦规范（触发词 "${triggerWord}" 放首位，固有五官内化、可变服装显式标注）自动批量打标并同步到云端硬盘。`
                )
              }
            >
              <IconSparkle size={12} />
              <span>Agent 批量打标</span>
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
                  · 预计总步数 <strong>{dsSummary.totalImages * numRepeats * maxEpochs}</strong> 步
                </span>
              )}
            </div>
            <div style={{ fontSize: 11, color: "var(--af-text-subtle)", marginTop: 3 }}>
              路径: {dsSummary.localDir}
            </div>
            {dsSummary.lowResWarnings?.length > 0 && (
              <div style={{ color: "var(--af-warning)", marginTop: 4 }}>
                低分辨率提示: {dsSummary.lowResWarnings.join("; ")}
              </div>
            )}
          </div>
        )}

        <div style={{ borderTop: "1px solid var(--af-border)", paddingTop: 12 }} />

        <div className="af-row">
          <div className="af-field" style={{ flex: 1 }}>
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
          <div className="af-field" style={{ flex: 1 }}>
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
          <div className="af-field" style={{ flex: 1 }}>
            <span className="af-label">保存间隔</span>
            <input
              type="number"
              className="af-input"
              min={1}
              max={10}
              value={saveEvery}
              onChange={(e) => setSaveEvery(Number(e.target.value))}
            />
          </div>
          <div className="af-field" style={{ flex: 1 }}>
            <span className="af-label">Rank</span>
            <select className="af-select" value={networkDim} onChange={(e) => setNetworkDim(Number(e.target.value))}>
              <option value={16}>16</option>
              <option value={32}>32</option>
              <option value={64}>64</option>
            </select>
          </div>
          <div className="af-field" style={{ flex: 1 }}>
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
              <option value="AdamW8bit">AdamW8bit (推荐)</option>
              <option value="pytorch_optimizer.CAME">CAME</option>
              <option value="Prodigy">Prodigy (LR=1.0)</option>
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

        <label className="af-row" style={{ fontSize: 12, color: "var(--af-text-muted)", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={autoUnassign}
            onChange={(e) => setAutoUnassign(e.target.checked)}
            style={{ accentColor: "var(--af-accent)" }}
          />
          <span>训练完成且同步云盘后自动释放 Colab GPU</span>
        </label>

        <div className="af-row">
          <button
            type="button"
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
            启动云端训练
          </button>

          {tj?.active && (
            <button type="button" className="af-btn danger" disabled={busy} onClick={onStopTrain}>
              提前停止
            </button>
          )}

          <button
            type="button"
            className="af-btn"
            disabled={busy || !colab.connected}
            onClick={onSwitchToInferenceTest}
          >
            切回 ComfyUI 现场试丹
          </button>
        </div>
      </div>

      <div className="af-pane-col">
        <div className="af-pane-title">
          <span>训练进度与收敛监控</span>
          {canSendMessage && tj && (
            <button
              type="button"
              className="af-chip"
              onClick={() =>
                onAskAgentAction(
                  `请调用 anima_colab_status 查看当前 Anima LoRA 训练任务 "${tj.outputName}" 的 Loss 曲线与各轮次情况，帮我判断是否过拟合以及推荐哪一轮 Checkpoint 最佳。`
                )
              }
            >
              <IconSparkle size={12} />
              <span>诊断过拟合</span>
            </button>
          )}
        </div>

        {renderLossChart()}

        {tj && (
          <div className="af-alert">
            <div>
              任务: <strong>{tj.outputName || "未启动"}</strong> · 状态:{" "}
              <strong>{tj.active ? "训练运行中" : "待机 / 已完成"}</strong>
            </div>
            <div style={{ color: "var(--af-text-muted)", marginTop: 3 }}>
              Step {tj.step} / {tj.totalSteps} · Epoch {tj.epoch} / {tj.totalEpochs} · 已保存 Checkpoint:{" "}
              {tj.checkpoints.length} 个
            </div>
          </div>
        )}

        {tj?.samples && tj.samples.length > 0 && (
          <div className="af-field">
            <span className="af-label">阶段采样预览</span>
            <div className="af-row">
              {tj.samples.map((s) => (
                <button
                  key={s.path}
                  type="button"
                  className="af-chip"
                  onClick={async () => {
                    const url = await onFetchTrainSample(s.path);
                    if (url) setSamplePreviewUrl(url);
                  }}
                >
                  {s.name}
                </button>
              ))}
            </div>
          </div>
        )}

        {samplePreviewUrl && (
          <div className="af-preview-box" style={{ flex: 1 }}>
            <img className="af-preview-img" src={samplePreviewUrl} alt="Training sample" />
          </div>
        )}
      </div>
    </div>
  );
};
