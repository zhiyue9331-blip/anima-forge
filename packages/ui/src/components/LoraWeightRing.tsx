import React from "react";
import type { LoraMount } from "../types";

interface Props {
  baseModel: string;
  loras: LoraMount[];
  baseThumbUrl?: string | null;
}

/**
 * 浅雾蓝同色系明度阶梯，保持暗色画室克制统一，避免五颜六色破坏画布色彩判断
 */
const ARC_PALETTE = ["#89b6d8", "#6290b5", "#a7cae4", "#4d7494", "#bcd7eb"];
const MAX_STRENGTH = 1.5;

/**
 * 将极坐标角度转换为 SVG 笛卡尔坐标（0° 位于正上方 12 点钟方向）
 */
function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad)
  };
}

/**
 * 生成顺时针 SVG 圆弧路径
 */
function describeArc(cx: number, cy: number, r: number, startAngle: number, endAngle: number): string {
  const safeEnd = Math.max(startAngle + 0.5, Math.min(startAngle + 359.2, endAngle));
  const start = polarToCartesian(cx, cy, r, startAngle);
  const end = polarToCartesian(cx, cy, r, safeEnd);
  const largeArcFlag = safeEnd - startAngle <= 180 ? "0" : "1";
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArcFlag} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

function formatShortModel(raw: string): string {
  const clean = raw.replace(/\.safetensors$/i, "");
  if (clean.includes("aesthetic")) return "Aesthetic";
  if (clean.includes("turbo")) return "Turbo";
  if (clean.includes("base")) return "Base 1.0";
  return clean.slice(0, 10);
}

function formatShortLora(raw: string): string {
  return raw.replace(/\.safetensors$/i, "").replace(/_anima/i, "");
}

/**
 * LoRA 权重圆环可视化组件：
 * - 圆环中央放置底模缩略图与简称；
 * - 每个已挂载 LoRA 拥有独立的固定扇区槽位，弧长仅随该 LoRA 自身权重 (0 ~ 1.5) 伸缩，
 *   调整其中一个绝不改变其余 LoRA 的弧长或数值，且不显示相加为 100% 的误导性占比。
 */
export const LoraWeightRing: React.FC<Props> = ({ baseModel, loras, baseThumbUrl }) => {
  const size = 112;
  const cx = size / 2;
  const cy = size / 2;
  const radius = 44;
  const count = loras.length;
  const gapDeg = count <= 1 ? 26 : 16;
  const slotSpan = count > 0 ? (360 - count * gapDeg) / count : 334;

  return (
    <div className="af-lora-ring-panel">
      <div className="af-lora-ring-svg-wrap">
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-label="LoRA 权重强度环图">
          <defs>
            <clipPath id="af-base-thumb-clip">
              <circle cx={cx} cy={cy} r={29} />
            </clipPath>
            <linearGradient id="af-base-fallback-grad" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#232833" />
              <stop offset="100%" stopColor="#14171d" />
            </linearGradient>
          </defs>

          {count === 0 ? (
            <circle
              cx={cx}
              cy={cy}
              r={radius}
              fill="none"
              stroke="rgba(255,255,255,0.08)"
              strokeWidth={5.5}
              strokeDasharray="4 4"
            />
          ) : (
            loras.map((slot, idx) => {
              const slotStart = idx * (slotSpan + gapDeg) + gapDeg / 2;
              const slotTrackEnd = slotStart + slotSpan;
              const clamped = Math.max(0, Math.min(MAX_STRENGTH, slot.strengthModel));
              const activeSpan = (clamped / MAX_STRENGTH) * slotSpan;
              const color = ARC_PALETTE[idx % ARC_PALETTE.length];

              return (
                <g key={`${slot.name}-${idx}`}>
                  {/* 专属槽位底轨 */}
                  <path
                    d={describeArc(cx, cy, radius, slotStart, slotTrackEnd)}
                    fill="none"
                    stroke="rgba(255,255,255,0.08)"
                    strokeWidth={6}
                    strokeLinecap="round"
                  />
                  {/* 随自身权重独立伸缩的激活弧线 */}
                  {clamped > 0.01 && (
                    <path
                      d={describeArc(cx, cy, radius, slotStart, slotStart + Math.max(3, activeSpan))}
                      fill="none"
                      stroke={color}
                      strokeWidth={6}
                      strokeLinecap="round"
                      className="af-lora-arc-active"
                    />
                  )}
                </g>
              );
            })
          )}

          {/* 中央底模缩略圆盘 */}
          <circle cx={cx} cy={cy} r={31} fill="#14171d" stroke="rgba(255,255,255,0.12)" strokeWidth={1} />
          {baseThumbUrl ? (
            <g clipPath="url(#af-base-thumb-clip)">
              <image
                href={baseThumbUrl}
                x={cx - 29}
                y={cy - 29}
                width={58}
                height={58}
                preserveAspectRatio="xMidYMid slice"
                opacity={0.55}
              />
              <rect x={cx - 29} y={cy - 29} width={58} height={58} fill="rgba(12, 14, 18, 0.42)" />
            </g>
          ) : (
            <circle cx={cx} cy={cy} r={29} fill="url(#af-base-fallback-grad)" />
          )}

          <text
            x={cx}
            y={cy - 3}
            textAnchor="middle"
            fill="var(--af-text-muted)"
            fontSize="8.5"
            fontWeight={500}
          >
            BASE
          </text>
          <text
            x={cx}
            y={cy + 9}
            textAnchor="middle"
            fill="var(--af-text)"
            fontSize="9.5"
            fontWeight={600}
          >
            {formatShortModel(baseModel)}
          </text>
        </svg>
      </div>

      <div className="af-lora-ring-legend">
        <div className="af-lora-ring-base-line">
          <span className="af-muted-tag">底模</span>
          <span className="af-truncate" title={baseModel}>
            {baseModel.replace(/\.safetensors$/i, "")}
          </span>
        </div>

        {count === 0 ? (
          <div className="af-lora-ring-empty">未添加 LoRA · 原生底模直出</div>
        ) : (
          <div className="af-lora-ring-items">
            {loras.map((slot, idx) => {
              const color = ARC_PALETTE[idx % ARC_PALETTE.length];
              return (
                <div key={`${slot.name}-${idx}`} className="af-lora-ring-item">
                  <span className="af-lora-swatch" style={{ background: color }} />
                  <span className="af-lora-name af-truncate" title={slot.name}>
                    {formatShortLora(slot.name)}
                  </span>
                  <span className="af-lora-val">{slot.strengthModel.toFixed(2)}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
