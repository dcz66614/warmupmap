// Timeline view (P051-T009): evaluation window, per-indicator
// first-defined / first-usable markers and the Strategy Gate's
// effective / first-signal / first-executable markers on one UTC
// time axis (PROJECT_BOOK 4.2 "下方：时间轴", 6.5-6.7).
//
// This component only DISPLAYS the report produced by the core; it
// never recomputes warm-up semantics. Marker times come verbatim
// from report.indicatorResults / strategyEffectiveAt /
// firstSignalBar / firstExecutableBar. The only input-derived
// mapping is time -> base bar index for click-to-locate navigation
// (first base bar whose closeAt >= t), which mirrors the report's
// own signal-bar definition and changes no reported value.
//
// Layout math lives in the exported pure function
// buildTimelineLayout so unit tests can assert marker indices,
// ordering and shadow widths without a DOM.

import type { WarmupInput, WarmupReport } from "../core/types";
import { isoFromMs } from "../io/json";
import { GATE_SELECTION_ID } from "./DependencyGraph";
import type { TimelineSlotProps } from "./App";

// ---------------------------------------------------------------------------
// Pure layout
// ---------------------------------------------------------------------------

export type TimelineMarker = {
  time: number; // epoch ms, verbatim from the report
  x: number; // plot x coordinate
  baseIndex: number; // base bar located on click (navigation only)
};

export type TimelineIndicatorRow = {
  id: string;
  kind: string;
  timeframe: string;
  status: string;
  requiredHistoryBars: number;
  defined: (TimelineMarker & { ownIndex: number }) | null;
  usable: (TimelineMarker & { ownIndex: number }) | null;
  /** True when minHistoryBars pushes usable past defined (visible gap). */
  hasStabilityGap: boolean;
  /**
   * True when firstDefinedAt is LATER than firstUsableAt
   * (R3-P3-3): the first defined value's consumption window still
   * contains a late early bar, so its window-maximum availableAt
   * is that bar's late time, while the usable value's window has
   * already slid past it. The two markers use different windows
   * by definition (ADR-002); the row is annotated so the reversed
   * marker order is not misread as an error.
   */
  definedAfterUsable: boolean;
};

export type TimelineLayout = {
  domainStart: number;
  domainEnd: number;
  plotWidth: number;
  x: (time: number) => number;
  /** Bars before the evaluation window: warm-up history, not evaluated. */
  preWindow: { x0: number; x1: number } | null;
  /**
   * In-window span covering exactly the warm-up-lost bars
   * (evaluation bars with closeAt < signal.closeAt; FIX-T012-R
   * N15). kind "lost" when a signal bar exists; "all-no-signal"
   * when no signal bar exists and every evaluation bar is lost.
   * Null when nothing is lost.
   */
  warmupShadow: { x0: number; x1: number; kind: "lost" | "all-no-signal" } | null;
  windowStartX: number;
  windowEndX: number;
  rows: TimelineIndicatorRow[];
  gate: {
    effective: TimelineMarker | null;
    signal: (TimelineMarker & { index: number; closeAt: number }) | null;
    executable: (TimelineMarker & { index: number; openAt: number }) | null;
    /** Effective time precedes the signal bar close: the indicator is
     *  usable but the base bar has not closed yet (PROJECT_BOOK 4.2). */
    awaitingBarClose: boolean;
  };
  ticks: { time: number; x: number; baseIndex: number | null; label: string }[];
};

/** First base bar whose closeAt >= t (locate navigation only). */
export function baseIndexAtOrAfterClose(input: WarmupInput, t: number): number {
  const base = input.series.find((s) => s.id === input.baseSeriesId);
  if (!base || base.bars.length === 0) return 0;
  for (let i = 0; i < base.bars.length; i++) {
    if ((base.bars[i] as { closeAt: number }).closeAt >= t) return i;
  }
  return base.bars.length - 1;
}

export function buildTimelineLayout(
  input: WarmupInput,
  report: WarmupReport,
  plotWidth: number,
): TimelineLayout {
  const base = input.series.find((s) => s.id === input.baseSeriesId);
  const baseBars = base?.bars ?? [];

  // Domain: cover the evaluation window, all base bars and every
  // report marker time, so pre-window warm-up history stays visible.
  let domainStart = input.evaluation.start;
  let domainEnd = input.evaluation.end;
  for (const s of input.series) {
    const first = s.bars[0];
    const last = s.bars[s.bars.length - 1];
    if (first) domainStart = Math.min(domainStart, first.openAt);
    if (last) domainEnd = Math.max(domainEnd, last.closeAt);
  }
  const markerTimes: number[] = [];
  for (const r of report.indicatorResults) {
    if (r.firstDefinedAt !== null) markerTimes.push(r.firstDefinedAt);
    if (r.firstUsableAt !== null) markerTimes.push(r.firstUsableAt);
  }
  if (report.strategyEffectiveAt !== null) markerTimes.push(report.strategyEffectiveAt);
  if (report.firstSignalBar) markerTimes.push(report.firstSignalBar.closeAt);
  if (report.firstExecutableBar) markerTimes.push(report.firstExecutableBar.openAt);
  for (const t of markerTimes) {
    domainStart = Math.min(domainStart, t);
    domainEnd = Math.max(domainEnd, t);
  }
  if (domainEnd <= domainStart) domainEnd = domainStart + 1;

  const x = (time: number): number =>
    ((time - domainStart) / (domainEnd - domainStart)) * plotWidth;

  const rows: TimelineIndicatorRow[] = report.indicatorResults.map((r) => {
    const defined =
      r.firstDefinedAt !== null && r.firstDefinedIndex !== null
        ? {
            time: r.firstDefinedAt,
            x: x(r.firstDefinedAt),
            baseIndex: baseIndexAtOrAfterClose(input, r.firstDefinedAt),
            ownIndex: r.firstDefinedIndex,
          }
        : null;
    const usable =
      r.firstUsableAt !== null && r.usableIndex !== null
        ? {
            time: r.firstUsableAt,
            x: x(r.firstUsableAt),
            baseIndex: baseIndexAtOrAfterClose(input, r.firstUsableAt),
            ownIndex: r.usableIndex,
          }
        : null;
    return {
      id: r.id,
      kind: r.kind,
      timeframe: r.timeframe,
      status: r.status,
      requiredHistoryBars: r.requiredHistoryBars,
      defined,
      usable,
      hasStabilityGap:
        defined !== null && usable !== null && usable.time > defined.time,
      definedAfterUsable:
        defined !== null && usable !== null && defined.time > usable.time,
    };
  });

  const effective =
    report.strategyEffectiveAt !== null
      ? {
          time: report.strategyEffectiveAt,
          x: x(report.strategyEffectiveAt),
          baseIndex: baseIndexAtOrAfterClose(input, report.strategyEffectiveAt),
        }
      : null;
  const signal = report.firstSignalBar
    ? {
        time: report.firstSignalBar.closeAt,
        x: x(report.firstSignalBar.closeAt),
        baseIndex: report.firstSignalBar.index,
        index: report.firstSignalBar.index,
        closeAt: report.firstSignalBar.closeAt,
      }
    : null;
  const executable = report.firstExecutableBar
    ? {
        time: report.firstExecutableBar.openAt,
        x: x(report.firstExecutableBar.openAt),
        baseIndex: report.firstExecutableBar.index,
        index: report.firstExecutableBar.index,
        openAt: report.firstExecutableBar.openAt,
      }
    : null;

  // Axis ticks: window bounds plus evenly spaced base-bar anchors,
  // each labelled with the 0-based base index and its UTC time.
  const ticks: TimelineLayout["ticks"] = [];
  const evalIdx: number[] = [];
  baseBars.forEach((b, i) => {
    if (b.openAt >= input.evaluation.start && b.openAt < input.evaluation.end) {
      evalIdx.push(i);
    }
  });
  const anchorIdx = new Set<number>();
  if (evalIdx.length > 0) {
    for (const f of [0, 0.25, 0.5, 0.75, 1]) {
      anchorIdx.add(evalIdx[Math.min(evalIdx.length - 1, Math.floor(f * evalIdx.length))] as number);
    }
  }
  for (const i of [...anchorIdx].sort((a, b) => a - b)) {
    const bar = baseBars[i] as { openAt: number };
    ticks.push({
      time: bar.openAt,
      x: x(bar.openAt),
      baseIndex: i,
      label: `#${i} ${isoFromMs(bar.openAt)}`,
    });
  }
  if (!ticks.some((t) => Math.abs(t.time - input.evaluation.start) < 1)) {
    ticks.push({
      time: input.evaluation.start,
      x: x(input.evaluation.start),
      baseIndex: null,
      label: `窗口起点 ${isoFromMs(input.evaluation.start)}`,
    });
  }
  ticks.push({
    time: input.evaluation.end,
    x: x(input.evaluation.end),
    baseIndex: null,
    label: `窗口终点 ${isoFromMs(input.evaluation.end)}`,
  });

  // Warm-up shadow (FIX-T012-R N15): exactly the lost bars —
  // evaluation bars with closeAt < signal.closeAt — so the shaded
  // span [firstLost.openAt, lastLost.closeAt) never includes the
  // signal bar's own interval. With no signal bar every evaluation
  // bar is lost (C-LOSS-NOSIGNAL) and the shadow covers them all.
  const evalBars = baseBars.filter(
    (b) => b.openAt >= input.evaluation.start && b.openAt < input.evaluation.end,
  );
  const lostBars =
    signal !== null
      ? evalBars.filter((b) => b.closeAt < signal.closeAt)
      : evalBars;
  const warmupShadow: TimelineLayout["warmupShadow"] =
    lostBars.length === 0
      ? null
      : {
          x0: x((lostBars[0] as { openAt: number }).openAt),
          x1: x((lostBars[lostBars.length - 1] as { closeAt: number }).closeAt),
          kind: signal !== null ? "lost" : "all-no-signal",
        };

  return {
    domainStart,
    domainEnd,
    plotWidth,
    x,
    preWindow:
      domainStart < input.evaluation.start
        ? { x0: x(domainStart), x1: x(input.evaluation.start) }
        : null,
    warmupShadow,
    windowStartX: x(input.evaluation.start),
    windowEndX: x(input.evaluation.end),
    rows,
    gate: {
      effective,
      signal,
      executable,
      awaitingBarClose:
        effective !== null && signal !== null && effective.time < signal.closeAt,
    },
    ticks,
  };
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const VIEW_W = 960;
const GUTTER = 168;
const RIGHT = 12;
const PLOT_W = VIEW_W - GUTTER - RIGHT;
const AXIS_H = 42;
const ROW_H = 46;
const GATE_H = 58;

function fmtInt(n: number): string {
  return String(n).replace(/\B(?=(?:\d{3})+(?!\d))/g, ",");
}

/**
 * Status note distinguishing the two NO_EXECUTABLE_BAR shapes
 * (FIX-T012-R N16): F2 has a signal bar but nothing after it to
 * execute on; F3 has no signal bar at all (the Gate took effect
 * only after the last base bar closed). The F3 text must not
 * claim a signal bar exists.
 */
export function timelineStatusNote(report: WarmupReport): string | null {
  if (report.status === "INSUFFICIENT_HISTORY") {
    return "历史不足（INSUFFICIENT_HISTORY）：必需指标在数据内从未达到稳定门槛，无信号 bar，不编造标记。";
  }
  if (report.status === "NO_EXECUTABLE_BAR") {
    return report.firstSignalBar !== null
      ? "无可执行 bar（NO_EXECUTABLE_BAR）：信号 bar 已存在，但其后没有可执行的下一根 bar。"
      : "无信号 bar（NO_EXECUTABLE_BAR）：Strategy Gate 生效时间晚于最后一根 base bar 的收盘，数据内不存在信号 bar。";
  }
  if (report.status === "INVALID_INPUT") {
    return "输入无效（INVALID_INPUT）：请先修正校验错误。";
  }
  return null;
}

export function Timeline({
  input,
  report,
  selectedNodeId,
  onSelectNode,
  onLocateBar,
}: TimelineSlotProps) {
  if (report === null) {
    return (
      <section className="card slot" data-testid="timeline-slot">
        <h2>时间轴 Timeline</h2>
        <p className="muted" data-testid="timeline-slot-state">
          尚无报告（计算中或校验失败），时间轴将在报告就绪后渲染。
        </p>
      </section>
    );
  }

  const layout = buildTimelineLayout(input, report, PLOT_W);
  const gateY = AXIS_H + layout.rows.length * ROW_H;
  const height = gateY + GATE_H + 8;
  const gateSelected =
    selectedNodeId?.kind === "gate" && selectedNodeId.id === GATE_SELECTION_ID;

  const selectIndicator = (id: string) =>
    onSelectNode(
      selectedNodeId?.kind === "indicator" && selectedNodeId.id === id
        ? null
        : { kind: "indicator", id },
    );
  const selectGate = () =>
    onSelectNode(gateSelected ? null : { kind: "gate", id: GATE_SELECTION_ID });

  const statusNote = timelineStatusNote(report);

  return (
    <section className="card slot" data-testid="timeline-slot">
      <h2>时间轴 Timeline</h2>
      <p className="muted" data-testid="timeline-slot-state">
        评估窗口 [{isoFromMs(input.evaluation.start)},{" "}
        {isoFromMs(input.evaluation.end)}) UTC · status={report.status}
        {report.firstSignalBar
          ? ` · 第一根信号 bar #${fmtInt(report.firstSignalBar.index)}（closeAt ${isoFromMs(report.firstSignalBar.closeAt)}）`
          : " · 无信号 bar"}
        {report.firstExecutableBar
          ? ` · 第一根可执行 bar #${fmtInt(report.firstExecutableBar.index)}（openAt ${isoFromMs(report.firstExecutableBar.openAt)}）`
          : " · 无可执行 bar"}
      </p>
      {statusNote ? (
        <p className="timeline-status-note" data-testid="timeline-status-note">
          {statusNote}
        </p>
      ) : null}

      <div className="timeline-legend" data-testid="timeline-legend">
        <span>
          <svg width="14" height="14"><circle cx="7" cy="7" r="5" className="tl-defined" /></svg>
          首次有效 firstDefinedAt（公式首次有值）
        </span>
        <span>
          <svg width="14" height="14"><rect x="2.5" y="2.5" width="9" height="9" transform="rotate(45 7 7)" className="tl-usable" /></svg>
          稳定启动 firstUsableAt（达到 minHistoryBars）
        </span>
        <span>
          <svg width="14" height="14"><path d="M7 2 L12 11 L2 11 Z" className="tl-effective" /></svg>
          策略生效 strategyEffectiveAt
        </span>
        <span>
          <svg width="14" height="14"><rect x="2" y="2" width="10" height="10" className="tl-signal" /></svg>
          信号 bar（收盘评估）
        </span>
        <span>
          <svg width="14" height="14"><rect x="2" y="2" width="10" height="10" className="tl-exec" /></svg>
          可执行 bar（下一根开盘）
        </span>
      </div>

      {layout.rows.some((r) => r.definedAfterUsable) ? (
        <p className="timeline-status-note" data-testid="timeline-defined-after-usable-note">
          注：指标{" "}
          {layout.rows
            .filter((r) => r.definedAfterUsable)
            .map((r) => r.id)
            .join("、")}{" "}
          的「首次有效」时刻晚于「稳定启动」时刻——首次有效按其公式窗口内
          availableAt 的最大值计，窗口仍包含一根迟到的早期 bar；稳定启动的窗口已滑过该
          bar。两者是不同消费窗口的口径（ADR-002），标记顺序颠倒不是数据错误。
        </p>
      ) : null}

      <div className="timeline-scroll">
        <svg
          className="timeline-svg"
          data-testid="timeline-svg"
          viewBox={`0 0 ${VIEW_W} ${height}`}
          role="img"
          aria-label="预热时间轴"
        >
          {/* pre-window warm-up history */}
          {layout.preWindow ? (
            <g data-testid="timeline-prewindow">
              <rect
                x={GUTTER + layout.preWindow.x0}
                y={AXIS_H - 6}
                width={Math.max(0, layout.preWindow.x1 - layout.preWindow.x0)}
                height={height - AXIS_H}
                className="tl-prewindow"
              />
              <text
                x={GUTTER + layout.preWindow.x0 + 4}
                y={AXIS_H + 10}
                className="tl-region-label"
              >
                预热历史（窗口外，不计入评估）
              </text>
            </g>
          ) : null}
          {/* in-window warm-up shadow */}
          {layout.warmupShadow ? (
            <g data-testid="timeline-warmup-shadow" data-kind={layout.warmupShadow.kind}>
              <rect
                x={GUTTER + layout.warmupShadow.x0}
                y={AXIS_H - 6}
                width={Math.max(0, layout.warmupShadow.x1 - layout.warmupShadow.x0)}
                height={height - AXIS_H}
                className="tl-warmup-shadow"
              />
              <text
                x={GUTTER + layout.warmupShadow.x0 + 4}
                y={AXIS_H + 12}
                className="tl-region-label"
              >
                {layout.warmupShadow.kind === "lost"
                  ? "预热损失区（仅 lost bars：closeAt 早于信号 bar 收盘）"
                  : "预热损失区（无信号：全部评估 bars 均无法生成信号）"}
              </text>
            </g>
          ) : null}
          {/* window bounds */}
          <line x1={GUTTER + layout.windowStartX} y1={AXIS_H - 6} x2={GUTTER + layout.windowStartX} y2={height - 2} className="tl-window-bound" />
          <line x1={GUTTER + layout.windowEndX} y1={AXIS_H - 6} x2={GUTTER + layout.windowEndX} y2={height - 2} className="tl-window-bound" />

          {/* axis ticks: base index + UTC time */}
          {layout.ticks.map((t, i) => (
            <g key={i} data-testid="timeline-tick" data-base-index={t.baseIndex ?? ""}>
              <line x1={GUTTER + t.x} y1={AXIS_H - 6} x2={GUTTER + t.x} y2={AXIS_H} className="tl-tick" />
              <text
                x={GUTTER + t.x}
                y={i % 2 === 0 ? 12 : 25}
                textAnchor={i === 0 ? "start" : i === layout.ticks.length - 1 ? "end" : "middle"}
                className="tl-axis-label"
              >
                {t.label}
              </text>
            </g>
          ))}

          {/* indicator rows */}
          {layout.rows.map((row, ri) => {
            const y = AXIS_H + ri * ROW_H + ROW_H / 2;
            const selected =
              selectedNodeId?.kind === "indicator" && selectedNodeId.id === row.id;
            return (
              <g
                key={row.id}
                data-testid="timeline-row"
                data-node-id={row.id}
                data-selected={selected ? "true" : "false"}
              >
                <rect
                  x={0}
                  y={AXIS_H + ri * ROW_H + 2}
                  width={VIEW_W}
                  height={ROW_H - 4}
                  className={selected ? "tl-row-selected" : "tl-row"}
                  onClick={() => selectIndicator(row.id)}
                />
                <text x={6} y={y - 2} className="tl-row-label" onClick={() => selectIndicator(row.id)}>
                  {row.id}
                </text>
                <text x={6} y={y + 13} className="tl-row-sub">
                  {row.kind} · {row.timeframe} · 需 {row.requiredHistoryBars} 根
                </text>
                <line x1={GUTTER} y1={y} x2={GUTTER + PLOT_W} y2={y} className="tl-row-line" />
                {row.defined && row.usable && row.hasStabilityGap ? (
                  <line
                    x1={GUTTER + row.defined.x}
                    y1={y}
                    x2={GUTTER + row.usable.x}
                    y2={y}
                    className="tl-gap"
                    data-testid="timeline-stability-gap"
                    data-node-id={row.id}
                  />
                ) : null}
                {row.defined ? (
                  <g
                    data-testid="timeline-defined-marker"
                    data-node-id={row.id}
                    data-own-index={row.defined.ownIndex}
                    data-time={isoFromMs(row.defined.time)}
                    className="tl-marker"
                    onClick={() => {
                      selectIndicator(row.id);
                      onLocateBar(row.defined?.baseIndex ?? 0);
                    }}
                  >
                    <title>{`${row.id} 首次有效：本周期 #${row.defined.ownIndex} · ${isoFromMs(row.defined.time)}（消费窗口内 availableAt 最大值，含迟到 bar 时可晚于稳定启动）`}</title>
                    <circle cx={GUTTER + row.defined.x} cy={y} r={6} className="tl-defined" />
                    <text x={GUTTER + row.defined.x} y={y - 11} textAnchor="middle" className="tl-marker-label">
                      {`有效 #${row.defined.ownIndex} ${isoFromMs(row.defined.time)}`}
                    </text>
                  </g>
                ) : (
                  <text x={GUTTER + 4} y={y + 4} className="tl-marker-label" data-testid="timeline-no-defined" data-node-id={row.id}>
                    公式在数据内从未有值（{row.status}）
                  </text>
                )}
                {row.usable ? (
                  <g
                    data-testid="timeline-usable-marker"
                    data-node-id={row.id}
                    data-own-index={row.usable.ownIndex}
                    data-time={isoFromMs(row.usable.time)}
                    className="tl-marker"
                    onClick={() => {
                      selectIndicator(row.id);
                      onLocateBar(row.usable?.baseIndex ?? 0);
                    }}
                  >
                    <title>{`${row.id} 稳定启动：本周期 #${row.usable.ownIndex} · ${isoFromMs(row.usable.time)}（真实 availableAt）`}</title>
                    <rect
                      x={GUTTER + row.usable.x - 6}
                      y={y - 6}
                      width={12}
                      height={12}
                      transform={`rotate(45 ${GUTTER + row.usable.x} ${y})`}
                      className="tl-usable"
                    />
                    <text x={GUTTER + row.usable.x} y={y + 20} textAnchor="middle" className="tl-marker-label">
                      {`稳定 #${row.usable.ownIndex} ${isoFromMs(row.usable.time)}`}
                    </text>
                  </g>
                ) : row.defined ? (
                  <text x={GUTTER + row.defined.x + 10} y={y + 4} className="tl-marker-label" data-testid="timeline-no-usable" data-node-id={row.id}>
                    未达到稳定门槛（需 {row.requiredHistoryBars} 根）
                  </text>
                ) : null}
              </g>
            );
          })}

          {/* Strategy Gate row */}
          <g data-testid="timeline-gate-row" data-selected={gateSelected ? "true" : "false"}>
            <rect
              x={0}
              y={gateY + 2}
              width={VIEW_W}
              height={GATE_H - 4}
              className={gateSelected ? "tl-row-selected" : "tl-row"}
              onClick={selectGate}
            />
            <text x={6} y={gateY + GATE_H / 2 - 2} className="tl-row-label" onClick={selectGate}>
              Strategy Gate
            </text>
            <text x={6} y={gateY + GATE_H / 2 + 13} className="tl-row-sub">
              bar_close 信号 · next_bar_open 执行
            </text>
            <line x1={GUTTER} y1={gateY + GATE_H / 2} x2={GUTTER + PLOT_W} y2={gateY + GATE_H / 2} className="tl-row-line" />

            {layout.gate.effective ? (
              <g
                data-testid="timeline-effective-marker"
                data-time={isoFromMs(layout.gate.effective.time)}
                className="tl-marker"
                onClick={() => {
                  selectGate();
                  onLocateBar(layout.gate.effective?.baseIndex ?? 0);
                }}
              >
                <title>{`策略生效 strategyEffectiveAt = ${isoFromMs(layout.gate.effective.time)}`}</title>
                <path
                  d={`M ${GUTTER + layout.gate.effective.x} ${gateY + GATE_H / 2 - 9} L ${GUTTER + layout.gate.effective.x + 8} ${gateY + GATE_H / 2 + 7} L ${GUTTER + layout.gate.effective.x - 8} ${gateY + GATE_H / 2 + 7} Z`}
                  className="tl-effective"
                />
                <text x={GUTTER + layout.gate.effective.x - 11} y={gateY + 12} textAnchor="end" className="tl-marker-label">
                  {`生效 ${isoFromMs(layout.gate.effective.time)}`}
                </text>
              </g>
            ) : (
              <text x={GUTTER + 4} y={gateY + GATE_H / 2 + 4} className="tl-marker-label" data-testid="timeline-no-effective">
                策略从未生效（必需指标未全部稳定）
              </text>
            )}

            {layout.gate.awaitingBarClose && layout.gate.effective && layout.gate.signal ? (
              <g data-testid="timeline-awaiting-close">
                <line
                  x1={GUTTER + layout.gate.effective.x}
                  y1={gateY + GATE_H / 2}
                  x2={GUTTER + layout.gate.signal.x}
                  y2={gateY + GATE_H / 2}
                  className="tl-gap"
                />
                <text
                  x={GUTTER + layout.gate.effective.x - 11}
                  y={gateY + GATE_H - 5}
                  textAnchor="end"
                  className="tl-marker-label"
                >
                  指标已可用，等待 base bar 收盘
                </text>
              </g>
            ) : null}

            {layout.gate.effective && !layout.gate.signal ? (
              <text
                x={GUTTER + layout.gate.effective.x + 12}
                y={gateY + GATE_H / 2 + 4}
                className="tl-marker-label"
                data-testid="timeline-no-signal"
              >
                无信号 bar（Gate 生效晚于最后一根 base bar 收盘）
              </text>
            ) : null}

            {layout.gate.signal ? (
              <g
                data-testid="timeline-signal-marker"
                data-index={layout.gate.signal.index}
                data-time={isoFromMs(layout.gate.signal.closeAt)}
                className="tl-marker"
                onClick={() => {
                  selectGate();
                  onLocateBar(layout.gate.signal?.index ?? 0);
                }}
              >
                <title>{`第一根信号 bar #${layout.gate.signal.index} · closeAt ${isoFromMs(layout.gate.signal.closeAt)}（收盘评估，非成交）`}</title>
                <rect x={GUTTER + layout.gate.signal.x - 7} y={gateY + GATE_H / 2 - 7} width={14} height={14} className="tl-signal" />
                <text x={GUTTER + layout.gate.signal.x + 11} y={gateY + 12} textAnchor="start" className="tl-marker-label tl-marker-strong">
                  {`信号 #${fmtInt(layout.gate.signal.index)} · closeAt ${isoFromMs(layout.gate.signal.closeAt)}`}
                </text>
              </g>
            ) : null}

            {layout.gate.signal && layout.gate.executable ? (
              <g data-testid="timeline-exec-lag">
                <line
                  x1={GUTTER + layout.gate.signal.x}
                  y1={gateY + GATE_H / 2}
                  x2={GUTTER + layout.gate.executable.x}
                  y2={gateY + GATE_H / 2}
                  className="tl-exec-lag"
                />
                <text
                  x={GUTTER + layout.gate.executable.x + 11}
                  y={gateY + GATE_H - 5}
                  textAnchor="start"
                  className="tl-marker-label"
                >
                  next-bar-open 执行延迟（不计入预热损失）
                </text>
              </g>
            ) : null}

            {layout.gate.executable ? (
              <g
                data-testid="timeline-exec-marker"
                data-index={layout.gate.executable.index}
                data-time={isoFromMs(layout.gate.executable.openAt)}
                className="tl-marker"
                onClick={() => {
                  selectGate();
                  onLocateBar(layout.gate.executable?.index ?? 0);
                }}
              >
                <title>{`第一根可执行 bar #${layout.gate.executable.index} · openAt ${isoFromMs(layout.gate.executable.openAt)}（下一根开盘执行）`}</title>
                <rect x={GUTTER + layout.gate.executable.x - 7} y={gateY + GATE_H / 2 - 7} width={14} height={14} className="tl-exec" />
                <text x={GUTTER + layout.gate.executable.x + 11} y={gateY + GATE_H - 18} textAnchor="start" className="tl-marker-label tl-marker-strong">
                  {`执行 #${fmtInt(layout.gate.executable.index)} · openAt ${isoFromMs(layout.gate.executable.openAt)}`}
                </text>
              </g>
            ) : layout.gate.signal ? (
              <text x={GUTTER + layout.gate.signal.x + 12} y={gateY + GATE_H / 2 + 4} className="tl-marker-label" data-testid="timeline-no-exec">
                无可执行 bar（信号 bar 后无下一根）
              </text>
            ) : null}
          </g>
        </svg>
      </div>
      <p className="muted">
        点击行与依赖图共享选中态；点击标记定位到对应 base bar。信号在 bar
        收盘评估、订单在下一根 bar 开盘执行——信号 bar 不是成交 bar，执行延迟不计入预热损失。
      </p>
    </section>
  );
}
