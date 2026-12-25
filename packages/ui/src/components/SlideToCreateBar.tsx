import React, { useEffect, useRef, useState } from "react";
import { IconArrowRight } from "./Icons";

export interface SlideJobState {
  active: boolean;
  /** 是否有来自采样器的真实可靠百分比进度 */
  determinate: boolean;
  /** 0 ~ 100，仅当 determinate=true 时代表真实完成度 */
  percent: number | null;
  /** 阶段状态说明文字 */
  label: string;
}

interface Props {
  disabled?: boolean;
  idleText?: string;
  jobState: SlideJobState;
  /** 滑到最右端松手/到达终点或通过键盘触发一次提交 */
  onTrigger: () => Promise<void> | void;
}

const THUMB_WIDTH = 44;
const TRACK_PADDING = 4;
const TRIGGER_THRESHOLD = 0.88;

/**
 * 双向进度滑动创作条（带单向不回退锁）：
 * - 待命：滑块停在左端 (ratio = 0)，显示“滑动开始创作”；
 * - 拖动：滑块跟手向右移动，轨道渐亮；滑至右端阈值后松手才正式触发一次提交，未松手拉回或中途松手则轻弹回左端；
 * - 启动与生成：全程由单向不回退锁 (lockedRatioRef) 保护，滑块按全流程加权总进度从右端 (1) 向左端 (0) 单调平滑走一趟，阶段衔接绝不向右回弹；
 * - 完成/失败/即时通道：新图预解码可显示、任务失败或对话即时通道发送完毕后自动解锁复位至最左端。
 */
export const SlideToCreateBar: React.FC<Props> = ({
  disabled = false,
  idleText = "滑动开始创作",
  jobState,
  onTrigger
}) => {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const dragRatioRef = useRef(0);
  const startXRef = useRef(0);
  const submittedLockRef = useRef(false);
  /** 生成期间滑块横向比例单向不回退锁（只允许从 1 单调递减至 0，严禁往右回弹） */
  const lockedRatioRef = useRef(1);
  const activeRef = useRef(jobState.active);
  activeRef.current = jobState.active;

  const [dragRatio, setDragRatio] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [maxTravel, setMaxTravel] = useState(260);

  const resetToIdle = () => {
    submittedLockRef.current = false;
    lockedRatioRef.current = 1;
    draggingRef.current = false;
    dragRatioRef.current = 0;
    setIsDragging(false);
    setDragRatio(0);
  };

  // 监听轨道宽度变化以精确换算滑块行程像素
  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      setMaxTravel(Math.max(80, w - THUMB_WIDTH - TRACK_PADDING * 2));
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
  }, []);

  // 当异步任务启动时初始化单向锁起点；当任务结束（新图就绪或失败复位）时解除提交锁并归零滑块
  useEffect(() => {
    if (jobState.active) {
      lockedRatioRef.current = 1;
    } else {
      resetToIdle();
    }
  }, [jobState.active]);

  const fireOnce = () => {
    if (submittedLockRef.current || jobState.active || disabled) return;
    submittedLockRef.current = true;
    lockedRatioRef.current = 1;
    draggingRef.current = false;
    setIsDragging(false);
    dragRatioRef.current = 1;
    setDragRatio(1);

    Promise.resolve()
      .then(() => onTrigger())
      .catch(() => {
        // 交由上层展示错误横幅，此处确保锁正常释放
      })
      .finally(() => {
        // 若 onTrigger 走的是联动对话生图等非 slideJob 即时通道（或启动前早退），
        // 短暂停留给出到位确认感后自动解锁并弹回左端，防止永久卡死在右端
        window.setTimeout(() => {
          if (!activeRef.current && !draggingRef.current) {
            resetToIdle();
          }
        }, 280);
      });
  };

  // 计算当前滑块所处的横向比例 (0 = 最左端, 1 = 最右端)
  let currentRatio = dragRatio;
  if (jobState.active) {
    if (jobState.determinate && typeof jobState.percent === "number") {
      const clampedPct = Math.max(0, Math.min(100, jobState.percent));
      const targetRatio = 1 - clampedPct / 100;
      lockedRatioRef.current = Math.min(lockedRatioRef.current, targetRatio);
    }
    // 即使处于步骤衔接空隙 (determinate=false) 也稳停在当前已推进位置，绝不弹回最右端
    currentRatio = lockedRatioRef.current;
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || jobState.active || submittedLockRef.current) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const el = trackRef.current;
    if (!el) return;
    const travel = Math.max(80, el.clientWidth - THUMB_WIDTH - TRACK_PADDING * 2);
    setMaxTravel(travel);
    draggingRef.current = true;
    setIsDragging(true);
    startXRef.current = e.clientX - dragRatioRef.current * travel;
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || jobState.active || submittedLockRef.current) return;
    const delta = e.clientX - startXRef.current;
    const nextRatio = Math.max(0, Math.min(1, delta / maxTravel));
    dragRatioRef.current = nextRatio;
    setDragRatio(nextRatio);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // 忽略指针捕获已自动释放的情况
    }
    draggingRef.current = false;
    setIsDragging(false);

    if (submittedLockRef.current || jobState.active) return;

    if (dragRatioRef.current >= TRIGGER_THRESHOLD) {
      fireOnce();
    } else {
      // 未到达右端阈值即松手（或中途往回拉取消）：轻弹回左端原位，绝不提交
      dragRatioRef.current = 0;
      setDragRatio(0);
    }
  };

  const handlePointerCancel = () => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setIsDragging(false);
    if (!submittedLockRef.current && !jobState.active) {
      dragRatioRef.current = 0;
      setDragRatio(0);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || jobState.active || submittedLockRef.current) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fireOnce();
    }
  };

  const isArmed = isDragging && dragRatio >= TRIGGER_THRESHOLD;
  const isBreathing = jobState.active && !jobState.determinate;
  const fillWidthPx = TRACK_PADDING + THUMB_WIDTH / 2 + currentRatio * maxTravel;
  const translatePx = currentRatio * maxTravel;
  const displayPercent =
    jobState.active && (jobState.determinate || currentRatio < 1)
      ? Math.round((1 - currentRatio) * 100)
      : null;

  const statusLabel = jobState.active
    ? jobState.label || "正在生成..."
    : isArmed
      ? "松手立即开始创作"
      : isDragging && dragRatio > 0.45
        ? "继续滑至右端松手启动"
        : idleText;

  return (
    <div
      ref={trackRef}
      role="button"
      tabIndex={disabled || jobState.active ? -1 : 0}
      aria-disabled={disabled || jobState.active}
      aria-label={statusLabel}
      onKeyDown={handleKeyDown}
      className={[
        "af-slide-track",
        isDragging ? "is-dragging" : "",
        isArmed ? "is-armed" : "",
        jobState.active ? "is-busy" : "",
        isBreathing ? "is-breathing" : "",
        disabled && !jobState.active ? "is-disabled" : ""
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {/* 随滑块位置点亮的浅雾蓝柔光轨道 */}
      <div
        className="af-slide-fill"
        style={{
          width: `${Math.max(0, currentRatio > 0.01 ? fillWidthPx : 0)}px`,
          opacity: currentRatio > 0.01 ? 0.16 + currentRatio * 0.28 : 0
        }}
      />

      <div className="af-slide-label">
        <span>{statusLabel}</span>
        {displayPercent !== null && (
          <span className="af-slide-pct">{displayPercent}%</span>
        )}
      </div>

      <div
        className="af-slide-thumb"
        style={{
          transform: `translate3d(${translatePx.toFixed(1)}px, 0, 0)`
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
      >
        {jobState.active ? (
          <span className="af-slide-pulse-dot" />
        ) : (
          <IconArrowRight size={16} />
        )}
      </div>
    </div>
  );
};
