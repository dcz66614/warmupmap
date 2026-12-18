// Sample-loss map (P051-T009): the evaluation-window base bars as
// one strip split into warm-up-lost / signal-eligible-awaiting-
// execution / executable segments (PROJECT_BOOK 4.2 "右侧：样本
// 损失地图", 6.7).
//
// Segment counts come verbatim from the core report
// (warmupLostBars / signalEligibleBars / executableBars /
// totalEvaluationBars); nothing is recomputed here. The middle
// segment (signal-eligible minus executable) is the normal
// next-bar-open execution lag and is explicitly NOT warm-up loss.
// Large samples render as aggregated pixel columns: each column
// covers a contiguous range of evaluation bars, and clicking a
// column locates its first base bar via onLocateBar (4.3).
//
// Layout math lives in the exported pure functions
// buildLossSegments / buildLossColumns for unit tests.

import type { WarmupInput, WarmupReport } from "../core/types";
import { isoFromMs } from "../io/json";
import type { LossMapSlotProps } from "./App";

// ---------------------------------------------------------------------------
// Pure layout
// ---------------------------------------------------------------------------

export type LossSegmentKind = "lost" | "awaitingExec" | "executable";

export type LossSegment = {
  kind: LossSegmentKind;
  count: number; // verbatim from the report
  /** count / totalEvaluationBars (0 when the window is empty). */
  fraction: number;
  /** Evaluation-bar position range [from, to) this segment covers. */
  from: number;
  to: number;
};

export function buildLossSegments(report: WarmupReport): LossSegment[] {
  const total = report.totalEvaluationBars;
  const lost = report.warmupLostBars;
  const awaiting = Math.max(0, report.signalEligibleBars - report.executableBars);
  const executable = report.executableBars;
  const frac = (n: number) => (total > 0 ? n / total : 0);
  return [
    { kind: "lost", count: lost, fraction: frac(lost), from: 0, to: lost },
    {
      kind: "awaitingExec",
      count: awaiting,
      fraction: frac(awaiting),
      from: lost,
      to: lost + awaiting,
    },
    {
      kind: "executable",
      count: executable,
      fraction: frac(executable),
      from: lost + awaiting,
      to: lost + awaiting + executable,
    },
  ];
}

/** Base-series indices of the evaluation-window bars, in order. */
export function evaluationBarIndices(input: WarmupInput): number[] {
  const base = input.series.find((s) => s.id === input.baseSeriesId);
  if (!base) return [];
  const out: number[] = [];
  base.bars.forEach((b, i) => {
    if (b.openAt >= input.evaluation.start && b.openAt < input.evaluation.end) {
      out.push(i);
    }
  });
  return out;
}

/** One segment's share of an aggregated column (FIX-T012-R N17). */
export type LossColumnSegment = {
  kind: LossSegmentKind;
  /** Evaluation-bar position range [from, to) of this share. */
  from: number;
  to: number;
  /** Pixel span within the plot, proportional to (to - from). */
  x: number;
  width: number;
};

export type LossColumn = {
  /** Evaluation-bar position range [from, to) aggregated by this column. */
  from: number;
  to: number;
  /** Base bar index located on click: first bar of the range. */
  baseIndex: number;
  lastBaseIndex: number;
  /**
   * Per-segment shares of this column, split at segment
   * boundaries and sized in proportion to their bar counts, so a
   * column straddling a boundary renders both segments instead of
   * taking its midpoint's segment for the whole column
   * (FIX-T012-R N17). Shares tile [from, to) exactly; summed over
   * all columns they reproduce the report counts.
   */
  segments: LossColumnSegment[];
  x: number;
  width: number;
};

export const MAX_LOSS_COLUMNS = 260;

export function buildLossColumns(
  input: WarmupInput,
  report: WarmupReport,
  plotWidth: number,
  maxColumns: number = MAX_LOSS_COLUMNS,
): LossColumn[] {
  const evalIdx = evaluationBarIndices(input);
  const total = report.totalEvaluationBars;
  if (total <= 0 || evalIdx.length === 0) return [];
  const segments = buildLossSegments(report);
  const cols = Math.min(maxColumns, total);
  const per = total / cols;
  const out: LossColumn[] = [];
  for (let c = 0; c < cols; c++) {
    const from = Math.floor(c * per);
    const to = c === cols - 1 ? total : Math.floor((c + 1) * per);
    if (to <= from) continue;
    // Split the column at segment boundaries (N17): each share is
    // sized by its bar count, so column-level rendering agrees
    // with the report counts bar-for-bar.
    const shares: LossColumnSegment[] = [];
    for (const s of segments) {
      const shareFrom = Math.max(from, s.from);
      const shareTo = Math.min(to, s.to);
      if (shareTo <= shareFrom) continue;
      shares.push({
        kind: s.kind,
        from: shareFrom,
        to: shareTo,
        x: (shareFrom / total) * plotWidth,
        width: ((shareTo - shareFrom) / total) * plotWidth,
      });
    }
    out.push({
      from,
      to,
      baseIndex: evalIdx[Math.min(from, evalIdx.length - 1)] as number,
      lastBaseIndex: evalIdx[Math.min(to - 1, evalIdx.length - 1)] as number,
      segments: shares,
      x: (from / total) * plotWidth,
      width: Math.max(1, ((to - from) / total) * plotWidth),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const VIEW_W = 640;
const STRIP_X = 8;
const STRIP_W = VIEW_W - STRIP_X * 2;
const STRIP_Y = 30;
const STRIP_H = 44;

function fmtInt(n: number): string {
  return String(n).replace(/\B(?=(?:\d{3})+(?!\d))/g, ",");
}

function fmtRate(rate: number): string {
  return `${(rate * 100).toFixed(2)}%`;
}

/**
 * Status note distinguishing the two NO_EXECUTABLE_BAR shapes
 * (FIX-T012-R N16): with a signal bar, only execution is missing;
 * without one, every evaluation bar is lost because no signal
 * bar exists at all.
 */
export function lossStatusNote(report: WarmupReport): string | null {
  if (report.status === "INSUFFICIENT_HISTORY") {
    return "历史不足（INSUFFICIENT_HISTORY）：窗口内全部 bars 均因预热无法生成信号。";
  }
  if (report.status === "NO_EXECUTABLE_BAR") {
    return report.firstSignalBar !== null
      ? "无可执行 bar（NO_EXECUTABLE_BAR）：信号 bar 之后没有可执行的下一根 bar，可执行区为空。"
      : "无信号 bar（NO_EXECUTABLE_BAR）：Strategy Gate 生效时间晚于最后一根 base bar 的收盘，数据内不存在信号 bar，窗口内全部 bars 均无法生成信号。";
  }
  if (report.status === "INVALID_INPUT") {
    return "输入无效（INVALID_INPUT）：请先修正校验错误。";
  }
  return null;
}

const SEGMENT_LABEL: Record<LossSegmentKind, string> = {
  lost: "预热损失区（无法生成信号）",
  awaitingExec: "可信号 · 等待 next-bar-open 执行（执行延迟，不计入损失）",
  executable: "可执行区",
};

export function LossMap({ input, report, onLocateBar }: LossMapSlotProps) {
  if (report === null) {
    return (
      <section className="card slot" data-testid="lossmap-slot">
        <h2>样本损失地图 Loss map</h2>
        <p className="muted" data-testid="lossmap-slot-state">
          尚无报告（计算中或校验失败），损失地图将在报告就绪后渲染。
        </p>
      </section>
    );
  }

  const segments = buildLossSegments(report);
  const columns = buildLossColumns(input, report, STRIP_W);
  const evalIdx = evaluationBarIndices(input);
  const total = report.totalEvaluationBars;
  const lostSeg = segments[0] as LossSegment;
  const execSeg = segments[2] as LossSegment;
  const lostBoundaryX = STRIP_X + lostSeg.fraction * STRIP_W;
  const execBoundaryX = STRIP_X + (execSeg.from / Math.max(1, total)) * STRIP_W;
  const height = STRIP_Y + STRIP_H + 46;

  const statusNote = lossStatusNote(report);

  return (
    <section className="card slot" data-testid="lossmap-slot">
      <h2>样本损失地图 Loss map</h2>
      <p className="muted" data-testid="lossmap-slot-state">
        评估窗口内 base bars 共{" "}
        <span data-testid="lossmap-total">{fmtInt(total)}</span> 根 · 预热损失{" "}
        <span data-testid="lossmap-lost">{fmtInt(report.warmupLostBars)}</span> 根（
        <span data-testid="lossmap-lost-rate">{fmtRate(report.warmupLostRate)}</span>
        ） · 可信号{" "}
        <span data-testid="lossmap-signal-eligible">{fmtInt(report.signalEligibleBars)}</span>{" "}
        根 · 可执行{" "}
        <span data-testid="lossmap-executable">{fmtInt(report.executableBars)}</span> 根
      </p>
      {statusNote ? (
        <p className="timeline-status-note" data-testid="lossmap-status-note">
          {statusNote}
        </p>
      ) : null}

      <svg
        className="lossmap-svg"
        data-testid="lossmap-svg"
        viewBox={`0 0 ${VIEW_W} ${height}`}
        role="img"
        aria-label="样本损失地图"
      >
        {/* window boundary labels */}
        <text x={STRIP_X} y={14} className="tl-axis-label" data-testid="lossmap-window-start">
          {`窗口起点 ${isoFromMs(input.evaluation.start)}${evalIdx.length ? ` · 首根 #${evalIdx[0]}` : ""}`}
        </text>
        <text x={VIEW_W - STRIP_X} y={14} textAnchor="end" className="tl-axis-label" data-testid="lossmap-window-end">
          {`窗口终点 ${isoFromMs(input.evaluation.end)}${evalIdx.length ? ` · 末根 #${evalIdx[evalIdx.length - 1]}` : ""}`}
        </text>

        {/* aggregated pixel columns, split at segment boundaries (N17) */}
        <g data-testid="lossmap-columns" data-column-count={columns.length}>
          {columns.map((c, i) => (
            <g
              key={i}
              data-testid="lossmap-column"
              data-base-index={c.baseIndex}
              data-from={c.from}
              data-to={c.to}
              onClick={() => onLocateBar(c.baseIndex)}
            >
              {c.segments.map((s) => (
                <rect
                  key={s.kind}
                  data-testid="lossmap-column-segment"
                  data-segment={s.kind}
                  data-from={s.from}
                  data-to={s.to}
                  x={STRIP_X + s.x}
                  y={STRIP_Y}
                  width={Math.max(0.5, s.width)}
                  height={STRIP_H}
                  className={`lm-col lm-${s.kind}`}
                >
                  <title>{`base bars #${evalIdx[s.from] ?? c.baseIndex}–#${evalIdx[s.to - 1] ?? c.lastBaseIndex}（窗口内第 ${s.from}–${s.to - 1} 根）· ${SEGMENT_LABEL[s.kind]}；点击定位 #${c.baseIndex}`}</title>
                </rect>
              ))}
            </g>
          ))}
        </g>

        {/* exact segment boundaries (report counts, not column rounding) */}
        {lostSeg.count > 0 && lostSeg.count < total ? (
          <g data-testid="lossmap-lost-boundary" data-count={lostSeg.count}>
            <line x1={lostBoundaryX} y1={STRIP_Y - 4} x2={lostBoundaryX} y2={STRIP_Y + STRIP_H + 4} className="lm-boundary" />
            <text x={lostBoundaryX - 4} y={STRIP_Y + STRIP_H + 18} textAnchor="end" className="tl-marker-label tl-marker-strong">
              {`损失 ${fmtInt(lostSeg.count)} 根 · ${fmtRate(report.warmupLostRate)}`}
            </text>
          </g>
        ) : null}
        {execSeg.count > 0 && execSeg.from > 0 && execSeg.from < total ? (
          <g data-testid="lossmap-exec-boundary" data-from={execSeg.from}>
            <line x1={execBoundaryX} y1={STRIP_Y - 4} x2={execBoundaryX} y2={STRIP_Y + STRIP_H + 4} className="lm-boundary" />
            <text x={execBoundaryX + 4} y={STRIP_Y + STRIP_H + 18} textAnchor="start" className="tl-marker-label">
              {`可执行自第 ${fmtInt(execSeg.from)} 根起`}
            </text>
          </g>
        ) : null}

        {/* segment count labels inside wide-enough segments */}
        {segments.map((s) =>
          s.fraction > 0.12 ? (
            <text
              key={s.kind}
              x={STRIP_X + ((s.from + s.to) / 2 / Math.max(1, total)) * STRIP_W}
              y={STRIP_Y + STRIP_H / 2 + 4}
              textAnchor="middle"
              className="lm-seg-label"
              data-testid={`lossmap-seg-label-${s.kind}`}
            >
              {`${fmtInt(s.count)} 根`}
            </text>
          ) : null,
        )}
      </svg>

      <ul className="lossmap-legend" data-testid="lossmap-legend">
        {segments.map((s) => (
          <li key={s.kind} data-testid={`lossmap-legend-${s.kind}`} data-count={s.count}>
            <span className={`lm-swatch lm-${s.kind}`} /> {SEGMENT_LABEL[s.kind]}：
            <strong>{fmtInt(s.count)}</strong> 根
            {s.kind === "lost" ? `（${fmtRate(report.warmupLostRate)}）` : ""}
          </li>
        ))}
      </ul>
      <p className="muted">
        条带仅覆盖评估窗口内的 bars，窗口外 bars 不计入。点击任意列定位到对应
        base bar 索引。预热损失只表示因预热无法生成信号的 bars，不表示收益损失；
        next-bar-open 的正常执行延迟单列，不计入损失。
      </p>
    </section>
  );
}
