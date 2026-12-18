// Production time-alignment and sample-loss tests (P051-T006).
//
// Evidence layers:
//   1. Hand-derived literals for WM-A..WM-F from
//      evidence/tests/ORACLE_EXPECTED.md sections 4-9, asserted
//      against analyzeWarmup directly (indices, UTC times, counts).
//   2. Full-report parity against the independent Oracle
//      (tests/oracle/oracle.ts, imported for comparison only) on
//      every WM scenario and on fixed-seed randomized inputs.
//   3. TIME-01..05 / LOSS-01..04 / MATH-05..07 mapping, including
//      micro-cases for the boundaries the big scenarios cannot
//      isolate (1ms availability delay, executable bar outside the
//      window, empty window, minHistoryBars overflow).
//   4. No-lookahead property tests: random delays of availableAt
//      must never move a signal earlier, and every signal/execution
//      bar must be the first bar satisfying its time predicate.
//   5. Digest evidence: FIPS 180-4 vectors, node:crypto
//      cross-checks, determinism and sensitivity of inputDigest.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { analyzeWarmup } from "../../src/core/analyze";
import { computeAvailability } from "../../src/core/availability";
import { buildGraph } from "../../src/core/graph";
import { computeIndicator, firstDefinedIndex } from "../../src/core/indicators";
import {
  canonicalInputJson,
  computeInputDigest,
  sha256Hex,
} from "../../src/core/report";
import type {
  Bar,
  IndicatorNode,
  IndicatorResult,
  Series,
  WarmupInput,
  WarmupReport,
} from "../../src/core/types";
import { validateInput } from "../../src/core/validate";
import {
  buildWmA,
  buildWmB,
  buildWmC,
  buildWmD15,
  buildWmDCross,
  buildWmE,
  buildWmF1,
  buildWmF2,
  buildWmF3,
  MINUTE_MS,
  toRaw,
} from "../fixtures/generate";
import { analyzeOracle } from "../oracle/oracle";

const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.000Z$/, "Z");

function resultOf(report: WarmupReport, id: string): IndicatorResult {
  const r = report.indicatorResults.find((x) => x.id === id);
  if (!r) throw new Error(`no indicator result "${id}"`);
  return r;
}

function baseOf(input: WarmupInput): Series {
  return input.series.find((s) => s.id === input.baseSeriesId) as Series;
}

/**
 * Field-by-field parity with the independent Oracle. Every report
 * field the Oracle produces must match exactly (rate included: both
 * compute the same division). Oracle-only extras (values,
 * rootBarsTo*) are checked for consistency with the indices.
 */
function expectOracleParity(input: WarmupInput): WarmupReport {
  const prod = analyzeWarmup(input);
  const oracle = analyzeOracle(input);
  expect(prod.status).toBe(oracle.status);
  expect(prod.strategyEffectiveAt).toBe(oracle.strategyEffectiveAt);
  expect(prod.firstSignalBar).toEqual(oracle.firstSignalBar);
  expect(prod.firstExecutableBar).toEqual(oracle.firstExecutableBar);
  expect(prod.baseSeriesId).toBe(oracle.baseSeriesId);
  expect(prod.evaluation).toEqual(oracle.evaluation);
  expect(prod.totalEvaluationBars).toBe(oracle.totalEvaluationBars);
  expect(prod.warmupLostBars).toBe(oracle.warmupLostBars);
  expect(prod.warmupLostRate).toBe(oracle.warmupLostRate);
  expect(prod.signalEligibleBars).toBe(oracle.signalEligibleBars);
  expect(prod.executableBars).toBe(oracle.executableBars);
  expect(prod.executionLagBars).toBe(oracle.executionLagBars);
  expect(prod.indicatorResults.length).toBe(oracle.indicatorResults.length);
  prod.indicatorResults.forEach((r, i) => {
    const o = oracle.indicatorResults[i] as NonNullable<(typeof oracle.indicatorResults)[number]>;
    expect(r.id).toBe(o.id);
    expect(r.kind).toBe(o.kind);
    expect(r.timeframe).toBe(o.timeframe);
    expect(r.period).toBe(o.period);
    expect(r.firstDefinedIndex).toBe(o.firstDefinedIndex);
    expect(r.usableIndex).toBe(o.usableIndex);
    expect(r.firstDefinedAt).toBe(o.firstDefinedAt);
    expect(r.firstUsableAt).toBe(o.firstUsableAt);
    expect(r.requiredHistoryBars).toBe(o.requiredHistoryBars);
    expect(r.stabilityPolicy).toBe(o.stabilityPolicy);
    expect(r.status).toBe(o.status);
    expect(o.rootBarsToFirstDefined).toBe(
      r.firstDefinedIndex === null ? null : r.firstDefinedIndex + 1,
    );
    expect(o.rootBarsToUsable).toBe(r.usableIndex === null ? null : r.usableIndex + 1);
  });
  return prod;
}

// ---------------------------------------------------------------------------
// Micro-fixture builders for boundary cases.
// ---------------------------------------------------------------------------

const T0 = Date.UTC(2026, 0, 5, 9, 30); // 2026-01-05T09:30:00Z

function makeBars(
  count: number,
  opts: {
    startMs?: number;
    stepMin?: number;
    closes?: readonly number[];
    delayMs?: number;
  } = {},
): Bar[] {
  const start = opts.startMs ?? T0;
  const step = (opts.stepMin ?? 30) * MINUTE_MS;
  const bars: Bar[] = [];
  for (let i = 0; i < count; i += 1) {
    const openAt = start + i * step;
    const closeAt = openAt + step;
    bars.push({
      openAt,
      closeAt,
      availableAt: closeAt + (opts.delayMs ?? 0),
      close: opts.closes?.[i] ?? 100 + i,
    });
  }
  return bars;
}

function makeSeries(id: string, timeframe: string, bars: Bar[]): Series {
  return { id, timeframe, bars };
}

function makeInput(args: {
  series: Series[];
  indicators: IndicatorNode[];
  requiredIndicators: string[];
  evaluation?: { start: number; end: number };
  baseSeriesId?: string;
}): WarmupInput {
  const base = args.series.find((s) => s.id === (args.baseSeriesId ?? "base-30m"));
  const evaluation =
    args.evaluation ??
    (() => {
      const b = base as Series;
      const first = b.bars[0] as Bar;
      const last = b.bars[b.bars.length - 1] as Bar;
      return { start: first.openAt, end: last.closeAt };
    })();
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: args.baseSeriesId ?? "base-30m",
    evaluation,
    series: args.series,
    indicators: args.indicators,
    strategy: {
      requiredIndicators: args.requiredIndicators,
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

const smaOnBase = (id: string, period: number, minHistoryBars?: number): IndicatorNode => ({
  id,
  kind: "SMA",
  input: { type: "field", seriesId: "base-30m", field: "close" },
  period,
  ...(minHistoryBars !== undefined ? { minHistoryBars } : {}),
});

// ---------------------------------------------------------------------------
// WM scenarios: hand-derived literals + Oracle parity.
// ---------------------------------------------------------------------------

describe("WM-A / LOSS-01: 1299 / 3380 / 38.43%", () => {
  const input = buildWmA();
  const report = analyzeWarmup(input);

  it("daily SMA100: firstDefinedIndex 99, usable 2026-05-22T16:00:00Z", () => {
    const daily = resultOf(report, "daily-sma-100");
    expect(daily.kind).toBe("SMA");
    expect(daily.timeframe).toBe("1D");
    expect(daily.period).toBe(100);
    expect(daily.firstDefinedIndex).toBe(99);
    expect(daily.usableIndex).toBe(99);
    expect(iso(daily.firstDefinedAt as number)).toBe("2026-05-22T16:00:00Z");
    expect(iso(daily.firstUsableAt as number)).toBe("2026-05-22T16:00:00Z");
    expect(daily.requiredHistoryBars).toBe(100);
    expect(daily.stabilityPolicy).toBe("FORMULA_ONLY");
    expect(daily.status).toBe("DEFINED");
  });

  it("signal bar 1299, executable bar 1300, lag 1 (TIME-03)", () => {
    expect(report.schema).toBe("warmupmap.report/1");
    expect(report.status).toBe("READY");
    expect(iso(report.strategyEffectiveAt as number)).toBe("2026-05-22T16:00:00Z");
    expect(report.firstSignalBar?.index).toBe(1299);
    expect(iso(report.firstSignalBar?.closeAt as number)).toBe("2026-05-22T16:00:00Z");
    expect(report.firstExecutableBar?.index).toBe(1300);
    expect(iso(report.firstExecutableBar?.openAt as number)).toBe("2026-05-25T09:30:00Z");
    expect(report.executionLagBars).toBe(1);
    // TIME-01: the bar before the signal closes strictly before T_effective.
    const base = baseOf(input);
    expect((base.bars[1298] as Bar).closeAt).toBeLessThan(report.strategyEffectiveAt as number);
    expect((base.bars[1299] as Bar).closeAt).toBe(report.strategyEffectiveAt);
  });

  it("sample loss 1299 of 3380 = 38.43%, eligible 2081, executable 2080", () => {
    expect(report.totalEvaluationBars).toBe(3380);
    expect(report.warmupLostBars).toBe(1299);
    expect(report.warmupLostRate).toBe(1299 / 3380);
    expect((report.warmupLostRate * 100).toFixed(2)).toBe("38.43");
    expect(report.signalEligibleBars).toBe(2081);
    expect(report.executableBars).toBe(2080);
    expect(report.warmupLostBars + report.signalEligibleBars).toBe(report.totalEvaluationBars);
    expect(report.warnings).toEqual([]);
    expect(report.inputDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("matches the Oracle field by field", () => {
    expectOracleParity(buildWmA());
  });
});

describe("WM-B / LOSS-02 + LOSS-03 + TIME-04: pre-window warm-up loses 0", () => {
  it("signal bar precedes the window; lost 0, eligible = executable = 3380", () => {
    const input = buildWmB();
    const report = analyzeWarmup(input);
    expect(report.status).toBe("READY");
    // §8.2 literal (FIX-T012-R N18): window = WM-A window; the
    // gate took effect at the close of calendar session -1.
    expect(iso(report.strategyEffectiveAt as number)).toBe("2026-01-02T16:00:00Z");
    expect(report.firstSignalBar?.index).toBe(1299);
    expect(report.firstSignalBar?.closeAt as number).toBeLessThan(input.evaluation.start);
    expect(report.firstExecutableBar?.index).toBe(1300);
    expect(report.firstExecutableBar?.openAt).toBe(input.evaluation.start);
    expect(report.totalEvaluationBars).toBe(3380);
    expect(report.warmupLostBars).toBe(0);
    expect(report.warmupLostRate).toBe(0);
    expect(report.signalEligibleBars).toBe(3380);
    expect(report.executableBars).toBe(3380);
    expect(report.executionLagBars).toBe(1);
    expect(report.warnings).toEqual([]);
    expectOracleParity(buildWmB());
  });
});

describe("WM-C / MATH-06: Strategy Gate takes the latest firstUsableAt", () => {
  it("daily dominates; every gate/loss field equals WM-A", () => {
    const reportC = analyzeWarmup(buildWmC());
    const reportA = analyzeWarmup(buildWmA());
    const intraday = resultOf(reportC, "intraday-sma-20");
    const daily = resultOf(reportC, "daily-sma-100");
    expect(intraday.firstDefinedIndex).toBe(19);
    expect(intraday.usableIndex).toBe(19);
    expect(iso(intraday.firstUsableAt as number)).toBe("2026-01-06T13:00:00Z");
    expect(intraday.timeframe).toBe("30m");
    expect(iso(daily.firstUsableAt as number)).toBe("2026-05-22T16:00:00Z");
    expect(reportC.strategyEffectiveAt).toBe(daily.firstUsableAt);
    expect(reportC.strategyEffectiveAt as number).toBeGreaterThan(intraday.firstUsableAt as number);
    // Field-by-field equality with WM-A (digest differs: inputs differ).
    expect(reportC.status).toBe(reportA.status);
    expect(reportC.strategyEffectiveAt).toBe(reportA.strategyEffectiveAt);
    expect(reportC.firstSignalBar).toEqual(reportA.firstSignalBar);
    expect(reportC.firstExecutableBar).toEqual(reportA.firstExecutableBar);
    expect(reportC.totalEvaluationBars).toBe(reportA.totalEvaluationBars);
    expect(reportC.warmupLostBars).toBe(reportA.warmupLostBars);
    expect(reportC.warmupLostRate).toBe(reportA.warmupLostRate);
    expect(reportC.signalEligibleBars).toBe(reportA.signalEligibleBars);
    expect(reportC.executableBars).toBe(reportA.executableBars);
    expect(reportC.executionLagBars).toBe(reportA.executionLagBars);
    expect(daily).toEqual(resultOf(reportA, "daily-sma-100"));
    expect(reportC.inputDigest).not.toBe(reportA.inputDigest);
    expect(reportC.warnings).toEqual([]);
    expectOracleParity(buildWmC());
  });

  it("gate takes the intraday indicator when it is the later one", () => {
    // 30m SMA5 usable at bar 4; daily SMA2 usable at daily bar 1 whose
    // availableAt equals base bar 1's close: the intraday gate dominates.
    const base = makeSeries("base-30m", "30m", makeBars(20));
    const dailyBars = makeBars(5, { stepMin: 30 });
    const daily = makeSeries("daily", "1D", dailyBars);
    const input = makeInput({
      series: [base, daily],
      indicators: [
        { id: "d-sma2", kind: "SMA", input: { type: "field", seriesId: "daily", field: "close" }, period: 2 },
        smaOnBase("b-sma5", 5),
      ],
      requiredIndicators: ["d-sma2", "b-sma5"],
    });
    const report = analyzeWarmup(input);
    expect(report.strategyEffectiveAt).toBe(resultOf(report, "b-sma5").firstUsableAt);
    expect(report.firstSignalBar?.index).toBe(4);
    expect(report.firstExecutableBar?.index).toBe(5);
    expectOracleParity(input);
  });
});

describe("WM-D / TIME-01 + TIME-02: delayed availability postpones the signal", () => {
  it("WM-D15 (+15min): T_effective 16:15, signal 1300, lost 1300", () => {
    const input = buildWmD15();
    const report = analyzeWarmup(input);
    expect(report.status).toBe("READY");
    expect(iso(report.strategyEffectiveAt as number)).toBe("2026-05-22T16:15:00Z");
    expect(report.firstSignalBar?.index).toBe(1300);
    expect(iso(report.firstSignalBar?.closeAt as number)).toBe("2026-05-25T10:00:00Z");
    expect(report.firstExecutableBar?.index).toBe(1301);
    expect(iso(report.firstExecutableBar?.openAt as number)).toBe("2026-05-25T10:00:00Z");
    expect(report.totalEvaluationBars).toBe(3380);
    expect(report.warmupLostBars).toBe(1300);
    expect(report.warmupLostRate).toBe(1300 / 3380);
    expect(report.signalEligibleBars).toBe(2080);
    expect(report.executableBars).toBe(2079);
    expect(report.executionLagBars).toBe(1);
    // TIME-01: bar 1299 closes at 16:00, before the 16:15 availability.
    const base = baseOf(input);
    expect((base.bars[1299] as Bar).closeAt).toBeLessThan(report.strategyEffectiveAt as number);
    expectOracleParity(buildWmD15());
  });

  it("WM-DCross (next session 10:15): signal 1301, lost 1301", () => {
    const report = analyzeWarmup(buildWmDCross());
    expect(report.status).toBe("READY");
    expect(iso(report.strategyEffectiveAt as number)).toBe("2026-05-25T10:15:00Z");
    expect(report.firstSignalBar?.index).toBe(1301);
    expect(iso(report.firstSignalBar?.closeAt as number)).toBe("2026-05-25T10:30:00Z");
    expect(report.firstExecutableBar?.index).toBe(1302);
    expect(iso(report.firstExecutableBar?.openAt as number)).toBe("2026-05-25T10:30:00Z");
    expect(report.warmupLostBars).toBe(1301);
    expect(report.warmupLostRate).toBe(1301 / 3380);
    expect(report.signalEligibleBars).toBe(2079);
    expect(report.executableBars).toBe(2078);
    expect(report.executionLagBars).toBe(1);
    expectOracleParity(buildWmDCross());
  });

  it("TIME-01/02 micro: visible exactly at closeAt; +1ms costs one bar", () => {
    const base = makeSeries("base-30m", "30m", makeBars(10));
    // Daily SMA1 defines at daily bar 0, closing exactly at base bar 2's close.
    const dailyBar: Bar = {
      openAt: T0,
      closeAt: T0 + 3 * 30 * MINUTE_MS,
      availableAt: T0 + 3 * 30 * MINUTE_MS,
      close: 101,
    };
    const mk = (availableAt: number): WarmupInput =>
      makeInput({
        series: [base, makeSeries("daily", "1D", [{ ...dailyBar, availableAt }])],
        indicators: [
          { id: "d-sma1", kind: "SMA", input: { type: "field", seriesId: "daily", field: "close" }, period: 1 },
        ],
        requiredIndicators: ["d-sma1"],
      });
    const atClose = analyzeWarmup(mk(dailyBar.closeAt));
    expect(atClose.firstSignalBar?.index).toBe(2); // closeAt >= T_effective, equality signals
    expect(atClose.firstExecutableBar?.index).toBe(3);
    expect(atClose.warmupLostBars).toBe(2);
    const plus1ms = analyzeWarmup(mk(dailyBar.closeAt + 1));
    expect(plus1ms.firstSignalBar?.index).toBe(3); // 1ms late: bar 2 can no longer signal
    expect(plus1ms.firstExecutableBar?.index).toBe(4);
    expect(plus1ms.warmupLostBars).toBe(3);
    expectOracleParity(mk(dailyBar.closeAt));
    expectOracleParity(mk(dailyBar.closeAt + 1));
  });
});

describe("WM-E / MATH-04: SMA20 -> SMA10 chain first defines at index 28", () => {
  it("chain indices, gate and loss match the hand derivation", () => {
    const input = buildWmE();
    const report = analyzeWarmup(input);
    const sma20 = resultOf(report, "sma-20");
    const chain = resultOf(report, "sma-10-of-sma-20");
    expect(sma20.firstDefinedIndex).toBe(19);
    expect(chain.firstDefinedIndex).toBe(28); // 29th raw input
    expect(chain.usableIndex).toBe(28);
    expect(chain.requiredHistoryBars).toBe(29); // root-coordinate requirement (C-REQHIST, FIX-T012-3)
    expect(sma20.requiredHistoryBars).toBe(20);
    expect(chain.status).toBe("DEFINED");
    const base = baseOf(input);
    expect(chain.firstUsableAt).toBe((base.bars[28] as Bar).availableAt);
    expect(report.status).toBe("READY");
    expect(report.firstSignalBar?.index).toBe(28);
    expect(report.firstExecutableBar?.index).toBe(29);
    expect(report.totalEvaluationBars).toBe(40);
    expect(report.warmupLostBars).toBe(28);
    expect(report.warmupLostRate).toBe(0.7);
    expect(report.signalEligibleBars).toBe(12);
    expect(report.executableBars).toBe(11);
    expect(report.executionLagBars).toBe(1);
    expectOracleParity(buildWmE());
  });

  it("availability releases values (N8); chain value is 15 at index 28 via the kernel", () => {
    const input = buildWmE();
    const graphResult = buildGraph(input);
    if (!graphResult.ok) throw new Error("graph should build");
    const availability = computeAvailability(input, graphResult.graph);
    const chain = availability.byId.get("sma-10-of-sma-20") as NonNullable<
      ReturnType<typeof availability.byId.get>
    >;
    expect(chain).not.toHaveProperty("values");
    const base = input.series[0] as NonNullable<(typeof input.series)[0]>;
    const sma20 = computeIndicator({ kind: "SMA", period: 20 }, base.bars.map((b) => b.close));
    const chainValues = computeIndicator({ kind: "SMA", period: 10 }, sma20);
    expect(chainValues[27]).toBeNull();
    expect(chainValues[28]).toBeCloseTo(15, 12);
    expect(chainValues[29]).toBeCloseTo(16, 12);
    // Closed form agrees with the ground-truth scan for kernel series.
    expect(firstDefinedIndex({ kind: "SMA", period: 10 }, 19)).toBe(28);
    // Results are in declaration order, computation in topological order.
    expect(availability.results.map((r) => r.id)).toEqual(["sma-20", "sma-10-of-sma-20"]);
  });
});

describe("WM-F / TIME-05 + LOSS-04: insufficient data statuses", () => {
  it("WM-F1: INSUFFICIENT_HISTORY, no invented times, lost = N_eval", () => {
    const report = analyzeWarmup(buildWmF1());
    expect(report.status).toBe("INSUFFICIENT_HISTORY");
    expect(report.strategyEffectiveAt).toBeNull();
    expect(report.firstSignalBar).toBeNull();
    expect(report.firstExecutableBar).toBeNull();
    expect(report.totalEvaluationBars).toBe(650);
    expect(report.warmupLostBars).toBe(650);
    expect(report.warmupLostRate).toBe(1);
    expect(report.signalEligibleBars).toBe(0);
    expect(report.executableBars).toBe(0);
    expect(report.executionLagBars).toBeNull();
    const daily = resultOf(report, "daily-sma-100");
    expect(daily.status).toBe("INSUFFICIENT_HISTORY");
    expect(daily.firstDefinedIndex).toBeNull();
    expect(daily.usableIndex).toBeNull();
    expect(daily.firstDefinedAt).toBeNull();
    expect(daily.firstUsableAt).toBeNull();
    expect(daily.requiredHistoryBars).toBe(100);
    expect(report.warnings.some((w) => w.startsWith("[INSUFFICIENT_REQUIRED]"))).toBe(true);
    expectOracleParity(buildWmF1());
  });

  it("WM-F2: signal bar is the last bar -> NO_EXECUTABLE_BAR", () => {
    const report = analyzeWarmup(buildWmF2());
    expect(report.status).toBe("NO_EXECUTABLE_BAR");
    expect(iso(report.strategyEffectiveAt as number)).toBe("2026-05-22T16:00:00Z");
    expect(report.firstSignalBar?.index).toBe(1299);
    expect(report.firstExecutableBar).toBeNull();
    expect(report.totalEvaluationBars).toBe(1300);
    expect(report.warmupLostBars).toBe(1299);
    expect(report.warmupLostRate).toBe(1299 / 1300);
    expect(report.signalEligibleBars).toBe(1);
    expect(report.executableBars).toBe(0);
    expect(report.executionLagBars).toBeNull();
    expect(report.warnings.some((w) => w.startsWith("[NO_EXECUTABLE_BAR]"))).toBe(true);
    expectOracleParity(buildWmF2());
  });

  it("WM-F3: T_effective after the series ends -> NO_EXECUTABLE_BAR, signal null", () => {
    const report = analyzeWarmup(buildWmF3());
    expect(report.status).toBe("NO_EXECUTABLE_BAR");
    expect(iso(report.strategyEffectiveAt as number)).toBe("2026-05-25T10:15:00Z");
    expect(report.firstSignalBar).toBeNull();
    expect(report.firstExecutableBar).toBeNull();
    expect(report.totalEvaluationBars).toBe(1300);
    expect(report.warmupLostBars).toBe(1300);
    expect(report.warmupLostRate).toBe(1);
    expect(report.signalEligibleBars).toBe(0);
    expect(report.executableBars).toBe(0);
    expect(report.executionLagBars).toBeNull();
    expect(report.warnings.some((w) => w.startsWith("[NO_SIGNAL_BAR]"))).toBe(true);
    expectOracleParity(buildWmF3());
  });
});

describe("TIME-03: execution is the next bar, never the signal bar", () => {
  it("contiguous bars: exec index = signal index + 1, exec opens at signal close", () => {
    const input = makeInput({
      series: [makeSeries("base-30m", "30m", makeBars(10))],
      indicators: [smaOnBase("sma3", 3)],
      requiredIndicators: ["sma3"],
    });
    const report = analyzeWarmup(input);
    expect(report.firstSignalBar?.index).toBe(2);
    expect(report.firstExecutableBar?.index).toBe(3);
    expect(report.firstExecutableBar?.openAt).toBe(report.firstSignalBar?.closeAt);
    expect(report.executionLagBars).toBe(1);
    expect(report.warmupLostBars).toBe(2);
    expect(report.signalEligibleBars).toBe(8);
    expect(report.executableBars).toBe(7);
    expectOracleParity(input);
  });

  it("session gap: exec is still the immediate successor bar (WM-A 1299 -> 1300)", () => {
    const report = analyzeWarmup(buildWmA());
    expect((report.firstExecutableBar?.index as number) - (report.firstSignalBar?.index as number)).toBe(1);
    expect(report.firstExecutableBar?.openAt as number).toBeGreaterThan(
      report.firstSignalBar?.closeAt as number,
    );
  });
});

describe("minHistoryBars / MATH-05: first-defined vs first-usable split", () => {
  it("EMA100 + minHistoryBars 400 on 500 bars: usable at index 399", () => {
    const input = makeInput({
      series: [makeSeries("base-30m", "30m", makeBars(500))],
      indicators: [
        {
          id: "ema100",
          kind: "EMA",
          input: { type: "field", seriesId: "base-30m", field: "close" },
          period: 100,
          minHistoryBars: 400,
        },
      ],
      requiredIndicators: ["ema100"],
    });
    const report = analyzeWarmup(input);
    const ema = resultOf(report, "ema100");
    expect(ema.firstDefinedIndex).toBe(99);
    expect(ema.usableIndex).toBe(399);
    expect(ema.requiredHistoryBars).toBe(400);
    expect(ema.stabilityPolicy).toBe("USER_DECLARED_MIN_HISTORY");
    expect(ema.status).toBe("DEFINED");
    expect(ema.firstUsableAt).toBe((baseOf(input).bars[399] as Bar).availableAt);
    expect(report.status).toBe("READY");
    expect(report.firstSignalBar?.index).toBe(399);
    expect(report.firstExecutableBar?.index).toBe(400);
    expect(report.warmupLostBars).toBe(399);
    expectOracleParity(input);
  });

  it("EMA100 + minHistoryBars 400 on 350 bars: C-USABLE-OOR keeps usableIndex 399", () => {
    const input = makeInput({
      series: [makeSeries("base-30m", "30m", makeBars(350))],
      indicators: [
        {
          id: "ema100",
          kind: "EMA",
          input: { type: "field", seriesId: "base-30m", field: "close" },
          period: 100,
          minHistoryBars: 400,
        },
      ],
      requiredIndicators: ["ema100"],
    });
    const report = analyzeWarmup(input);
    const ema = resultOf(report, "ema100");
    expect(ema.firstDefinedIndex).toBe(99);
    expect(ema.usableIndex).toBe(399); // computed index retained
    expect(ema.firstDefinedAt).toBe((baseOf(input).bars[99] as Bar).availableAt);
    expect(ema.firstUsableAt).toBeNull();
    expect(ema.status).toBe("INSUFFICIENT_HISTORY");
    expect(report.status).toBe("INSUFFICIENT_HISTORY");
    expect(report.strategyEffectiveAt).toBeNull();
    expect(report.warmupLostBars).toBe(350);
    expect(report.warmupLostRate).toBe(1);
    expect(report.warnings.some((w) => w.startsWith("[INSUFFICIENT_REQUIRED]"))).toBe(true);
    expectOracleParity(input);
  });

  it("SMA5 + minHistoryBars 8: usable index 7 delays the signal", () => {
    const input = makeInput({
      series: [makeSeries("base-30m", "30m", makeBars(20))],
      indicators: [smaOnBase("sma5", 5, 8)],
      requiredIndicators: ["sma5"],
    });
    const report = analyzeWarmup(input);
    const sma = resultOf(report, "sma5");
    expect(sma.firstDefinedIndex).toBe(4);
    expect(sma.usableIndex).toBe(7);
    expect(sma.requiredHistoryBars).toBe(8);
    expect(report.firstSignalBar?.index).toBe(7);
    expect(report.firstExecutableBar?.index).toBe(8);
    expect(report.warmupLostBars).toBe(7);
    expectOracleParity(input);
  });

  it("minHistoryBars equal to the formula requirement still declares the policy", () => {
    const input = makeInput({
      series: [makeSeries("base-30m", "30m", makeBars(20))],
      indicators: [smaOnBase("sma5", 5, 5)],
      requiredIndicators: ["sma5"],
    });
    const sma = resultOf(analyzeWarmup(input), "sma5");
    expect(sma.usableIndex).toBe(4);
    expect(sma.requiredHistoryBars).toBe(5);
    expect(sma.stabilityPolicy).toBe("USER_DECLARED_MIN_HISTORY");
    expectOracleParity(input);
  });

  it("RSI_WILDER(5) first defines at index 5 (N+1 prices)", () => {
    const input = makeInput({
      series: [makeSeries("base-30m", "30m", makeBars(20))],
      indicators: [
        {
          id: "rsi5",
          kind: "RSI_WILDER",
          input: { type: "field", seriesId: "base-30m", field: "close" },
          period: 5,
        },
      ],
      requiredIndicators: ["rsi5"],
    });
    const report = analyzeWarmup(input);
    expect(resultOf(report, "rsi5").firstDefinedIndex).toBe(5);
    expect(resultOf(report, "rsi5").requiredHistoryBars).toBe(6);
    expect(report.firstSignalBar?.index).toBe(5);
    expect(report.firstExecutableBar?.index).toBe(6);
    expectOracleParity(input);
  });
});

describe("C-EXEC-SCOPE and window boundaries", () => {
  it("executable bar after the window: READY with 0 executable in-window", () => {
    // SMA3 signals at bar 2; exec is bar 3. Window [bar0.open, bar3.open)
    // contains bars 0..2, so the executable bar sits outside it.
    const bars = makeBars(5);
    const input = makeInput({
      series: [makeSeries("base-30m", "30m", bars)],
      indicators: [smaOnBase("sma3", 3)],
      requiredIndicators: ["sma3"],
      evaluation: { start: (bars[0] as Bar).openAt, end: (bars[3] as Bar).openAt },
    });
    const report = analyzeWarmup(input);
    expect(report.status).toBe("READY");
    expect(report.firstSignalBar?.index).toBe(2);
    expect(report.firstExecutableBar?.index).toBe(3);
    expect(report.totalEvaluationBars).toBe(3);
    expect(report.warmupLostBars).toBe(2);
    expect(report.signalEligibleBars).toBe(1);
    expect(report.executableBars).toBe(0);
    expect(report.executionLagBars).toBe(1);
    expect(report.warnings.some((w) => w.startsWith("[EXECUTABLE_OUTSIDE_WINDOW]"))).toBe(true);
    expectOracleParity(input);
  });

  it("LOSS-03 micro: window starting after the signal bar loses 0", () => {
    const bars = makeBars(10);
    const input = makeInput({
      series: [makeSeries("base-30m", "30m", bars)],
      indicators: [smaOnBase("sma3", 3)],
      requiredIndicators: ["sma3"],
      evaluation: { start: (bars[5] as Bar).openAt, end: (bars[9] as Bar).closeAt },
    });
    const report = analyzeWarmup(input);
    expect(report.status).toBe("READY");
    expect(report.firstSignalBar?.index).toBe(2);
    expect(report.totalEvaluationBars).toBe(5);
    expect(report.warmupLostBars).toBe(0);
    expect(report.signalEligibleBars).toBe(5);
    expect(report.executableBars).toBe(5);
    expectOracleParity(input);
  });

  it("empty evaluation window: counts 0, rate defined as 0, status READY", () => {
    const bars = makeBars(10);
    const last = bars[9] as Bar;
    const input = makeInput({
      series: [makeSeries("base-30m", "30m", bars)],
      indicators: [smaOnBase("sma3", 3)],
      requiredIndicators: ["sma3"],
      evaluation: { start: last.closeAt, end: last.closeAt + 60 * MINUTE_MS },
    });
    const report = analyzeWarmup(input);
    expect(report.status).toBe("READY");
    expect(report.totalEvaluationBars).toBe(0);
    expect(report.warmupLostBars).toBe(0);
    expect(report.warmupLostRate).toBe(0);
    expect(Number.isNaN(report.warmupLostRate)).toBe(false);
    expect(report.signalEligibleBars).toBe(0);
    expect(report.executableBars).toBe(0);
    expect(report.firstSignalBar?.index).toBe(2);
    expect(report.warnings.some((w) => w.startsWith("[EMPTY_EVALUATION_WINDOW]"))).toBe(true);
    expectOracleParity(input);
  });

  it("empty window with insufficient history: rate is 0, not 1", () => {
    const bars = makeBars(10);
    const last = bars[9] as Bar;
    const input = makeInput({
      series: [makeSeries("base-30m", "30m", bars)],
      indicators: [smaOnBase("sma50", 50)],
      requiredIndicators: ["sma50"],
      evaluation: { start: last.closeAt, end: last.closeAt + 60 * MINUTE_MS },
    });
    const report = analyzeWarmup(input);
    expect(report.status).toBe("INSUFFICIENT_HISTORY");
    expect(report.totalEvaluationBars).toBe(0);
    expect(report.warmupLostBars).toBe(0);
    expect(report.warmupLostRate).toBe(0);
    expectOracleParity(input);
  });

  it("a non-required insufficient indicator does not block the gate", () => {
    const input = buildWmA();
    input.indicators.push({
      id: "daily-sma-1000",
      kind: "SMA",
      input: { type: "field", seriesId: "daily", field: "close" },
      period: 1000,
    });
    const report = analyzeWarmup(input);
    expect(report.status).toBe("READY");
    expect(report.warmupLostBars).toBe(1299);
    expect(resultOf(report, "daily-sma-1000").status).toBe("INSUFFICIENT_HISTORY");
    expect(report.warnings.some((w) => w.startsWith("[INSUFFICIENT_INDICATOR]"))).toBe(true);
    expect(report.warnings.some((w) => w.startsWith("[INSUFFICIENT_REQUIRED]"))).toBe(false);
    expectOracleParity(input);
  });
});

describe("INVALID_INPUT: graph failures become reports, never throws", () => {
  const baseSeries = makeSeries("base-30m", "30m", makeBars(10));

  function expectInvalid(input: WarmupInput, code: string): WarmupReport {
    const report = analyzeWarmup(input);
    expect(report.status).toBe("INVALID_INPUT");
    expect(report.strategyEffectiveAt).toBeNull();
    expect(report.firstSignalBar).toBeNull();
    expect(report.firstExecutableBar).toBeNull();
    expect(report.indicatorResults).toEqual([]);
    expect(report.signalEligibleBars).toBe(0);
    expect(report.executableBars).toBe(0);
    expect(report.executionLagBars).toBeNull();
    expect(report.warmupLostBars).toBe(report.totalEvaluationBars);
    expect(report.inputDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(report.warnings.some((w) => w.startsWith(`${code} at `))).toBe(true);
    return report;
  }

  it("dependency cycle", () => {
    const input = makeInput({
      series: [baseSeries],
      indicators: [
        { id: "a", kind: "SMA", input: { type: "indicator", nodeId: "b" }, period: 2 },
        { id: "b", kind: "SMA", input: { type: "indicator", nodeId: "a" }, period: 2 },
      ],
      requiredIndicators: ["a"],
    });
    const report = expectInvalid(input, "CYCLE_DETECTED");
    expect(report.totalEvaluationBars).toBe(10);
    expect(report.warmupLostRate).toBe(1);
  });

  it("missing required indicator reference", () => {
    const input = makeInput({
      series: [baseSeries],
      indicators: [smaOnBase("sma3", 3)],
      requiredIndicators: ["ghost"],
    });
    expectInvalid(input, "MISSING_REFERENCE");
  });

  it("missing series reference from a field input", () => {
    const input = makeInput({
      series: [baseSeries],
      indicators: [
        { id: "x", kind: "SMA", input: { type: "field", seriesId: "nope", field: "close" }, period: 2 },
      ],
      requiredIndicators: ["x"],
    });
    expectInvalid(input, "MISSING_REFERENCE");
  });

  it("empty Strategy Gate", () => {
    const input = makeInput({
      series: [baseSeries],
      indicators: [smaOnBase("sma3", 3)],
      requiredIndicators: [],
    });
    expectInvalid(input, "EMPTY_REQUIRED_INDICATORS");
  });

  it("duplicate required indicator", () => {
    const input = makeInput({
      series: [baseSeries],
      indicators: [smaOnBase("sma3", 3)],
      requiredIndicators: ["sma3", "sma3"],
    });
    expectInvalid(input, "DUPLICATE_ID");
  });

  it("missing base series: N_eval is 0 and the rate is 0", () => {
    const input = makeInput({
      series: [baseSeries],
      indicators: [smaOnBase("sma3", 3)],
      requiredIndicators: ["sma3"],
      baseSeriesId: "missing-base",
      evaluation: { start: T0, end: T0 + 60 * MINUTE_MS },
    });
    const report = expectInvalid(input, "MISSING_REFERENCE");
    expect(report.totalEvaluationBars).toBe(0);
    expect(report.warmupLostBars).toBe(0);
    expect(report.warmupLostRate).toBe(0);
  });
});

describe("report shape (types.ts verbatim)", () => {
  it("WarmupReport and IndicatorResult carry exactly the contract keys", () => {
    const report = analyzeWarmup(buildWmA());
    expect(Object.keys(report).sort()).toEqual(
      [
        "schema",
        "inputDigest",
        "strategyEffectiveAt",
        "firstSignalBar",
        "firstExecutableBar",
        "totalEvaluationBars",
        "warmupLostBars",
        "warmupLostRate",
        "signalEligibleBars",
        "executableBars",
        "executionLagBars",
        "indicatorResults",
        "warnings",
        "status",
        "baseSeriesId",
        "evaluation",
      ].sort(),
    );
    expect(Object.keys(resultOf(report, "daily-sma-100")).sort()).toEqual(
      [
        "id",
        "kind",
        "timeframe",
        "period",
        "firstDefinedAt",
        "firstUsableAt",
        "firstDefinedIndex",
        "usableIndex",
        "requiredHistoryBars",
        "stabilityPolicy",
        "status",
      ].sort(),
    );
  });

  it("analyzeWarmup does not mutate its input", () => {
    const input = buildWmC();
    const before = JSON.stringify(input);
    analyzeWarmup(input);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe("inputDigest: synchronous SHA-256 over the canonical input", () => {
  it("matches the FIPS 180-4 test vectors", () => {
    expect(sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
    expect(sha256Hex("a".repeat(1_000_000))).toBe(
      "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
    );
  });

  it("agrees with node:crypto on Unicode text and real canonical inputs", () => {
    const samples = ["预热窗 WarmupMap", "📈 RSI-Wilder ✓", "line1\nline2\t", "x".repeat(4097)];
    for (const s of samples) {
      expect(sha256Hex(s)).toBe(createHash("sha256").update(s, "utf8").digest("hex"));
    }
    const input = buildWmA();
    expect(computeInputDigest(input)).toBe(
      createHash("sha256").update(canonicalInputJson(input), "utf8").digest("hex"),
    );
  });

  it("MATH-07: same input twice -> deep-equal reports and identical digest", () => {
    const input = buildWmC();
    const a = analyzeWarmup(input);
    const b = analyzeWarmup(input);
    expect(a).toEqual(b);
    expect(a.inputDigest).toBe(b.inputDigest);
    const rebuilt = analyzeWarmup(buildWmC());
    expect(rebuilt).toEqual(a);
  });

  it("digest ignores object key construction order", () => {
    const reverseKeys = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reverseKeys);
      if (typeof value === "object" && value !== null) {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(value).reverse()) {
          out[key] = reverseKeys((value as Record<string, unknown>)[key]);
        }
        return out;
      }
      return value;
    };
    const input = buildWmE();
    const shuffled = reverseKeys(JSON.parse(JSON.stringify(input))) as WarmupInput;
    expect(computeInputDigest(shuffled)).toBe(computeInputDigest(input));
    expect(analyzeWarmup(shuffled).inputDigest).toBe(analyzeWarmup(input).inputDigest);
  });

  it("digest is sensitive to values, availability, and declared history", () => {
    const input = buildWmE();
    const digest = computeInputDigest(input);

    const flippedClose = buildWmE();
    (baseOf(flippedClose).bars[0] as Bar).close += 1;
    expect(computeInputDigest(flippedClose)).not.toBe(digest);

    const delayed = buildWmE();
    (baseOf(delayed).bars[0] as Bar).availableAt += 1;
    expect(computeInputDigest(delayed)).not.toBe(digest);

    const declared = buildWmE();
    (declared.indicators[0] as IndicatorNode).minHistoryBars = 25;
    expect(computeInputDigest(declared)).not.toBe(digest);
  });
});

// ---------------------------------------------------------------------------
// No-lookahead property tests (fixed seeds).
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS: IndicatorNode["kind"][] = ["SMA", "EMA", "RSI_WILDER"];

function randomInput(rng: () => number): WarmupInput {
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)] as T;
  const delays = [0, 5, 15, 45, 120].map((m) => m * MINUTE_MS);

  // Base series: 30m bars with random inter-bar gaps.
  const nBase = 15 + Math.floor(rng() * 100);
  const baseBars: Bar[] = [];
  let t = T0;
  let price = 100;
  for (let i = 0; i < nBase; i += 1) {
    price += (rng() - 0.48) * 2;
    const closeAt = t + 30 * MINUTE_MS;
    baseBars.push({ openAt: t, closeAt, availableAt: closeAt + pick(delays), close: price });
    t = closeAt + pick([0, 0, 30, 60, 300]) * MINUTE_MS;
  }
  const series: Series[] = [makeSeries("base-30m", "30m", baseBars)];

  // Optional informative series: longer bars, independent alignment.
  let infoBars: Bar[] | null = null;
  if (rng() < 0.75) {
    const nInfo = 5 + Math.floor(rng() * 40);
    infoBars = [];
    let it = T0;
    let ip = 100;
    for (let i = 0; i < nInfo; i += 1) {
      ip += (rng() - 0.48) * 3;
      const closeAt = it + 390 * MINUTE_MS;
      infoBars.push({
        openAt: it,
        closeAt,
        availableAt: closeAt + pick([...delays, 20 * 60 * MINUTE_MS]),
        close: ip,
      });
      it = closeAt + pick([0, 60, 1050]) * MINUTE_MS;
    }
    series.push(makeSeries("daily", "1D", infoBars));
  }

  // Indicators: roots on either series, chains on earlier nodes.
  const indicators: IndicatorNode[] = [];
  const roots: string[] = [];
  // Stable-propagation bookkeeping (FIX-T012-R N5/N10): declared
  // minHistoryBars must meet the root-coordinate stable
  // requirement stableFdi+1 or validateInput rejects the input.
  const usables: number[] = [];
  const nInd = 1 + Math.floor(rng() * 4);
  for (let i = 0; i < nInd; i += 1) {
    const kind = pick(KINDS);
    const period = 1 + Math.floor(rng() * 30);
    let input: IndicatorNode["input"];
    let root: string;
    let parentUsable = 0;
    if (i > 0 && rng() < 0.4) {
      const parent = Math.floor(rng() * i);
      input = { type: "indicator", nodeId: `ind-${parent}` };
      root = roots[parent] as string;
      parentUsable = usables[parent] as number;
    } else {
      root = infoBars !== null && rng() < 0.5 ? "daily" : "base-30m";
      input = { type: "field", seriesId: root, field: "close" };
    }
    roots.push(root);
    const offset = kind === "RSI_WILDER" ? period : period - 1;
    const stableFdi = parentUsable + offset;
    const node: IndicatorNode = { id: `ind-${i}`, kind, input, period };
    if (rng() < 0.4) {
      node.minHistoryBars = stableFdi + 1 + Math.floor(rng() * 50);
    }
    usables.push(Math.max(stableFdi, (node.minHistoryBars ?? 1) - 1));
    indicators.push(node);
  }

  const requiredIndicators = indicators
    .map((n) => n.id)
    .filter(() => rng() < 0.7);
  if (requiredIndicators.length === 0) {
    requiredIndicators.push((indicators[0] as IndicatorNode).id);
  }

  // Evaluation window: usually a base-bar-aligned slice, sometimes empty.
  const first = baseBars[0] as Bar;
  const last = baseBars[baseBars.length - 1] as Bar;
  let evaluation: { start: number; end: number };
  if (rng() < 0.12) {
    evaluation = { start: last.closeAt, end: last.closeAt + 60 * MINUTE_MS };
  } else {
    const a = Math.floor(rng() * nBase);
    const b = a + Math.floor(rng() * (nBase - a));
    evaluation = {
      start: (baseBars[a] as Bar).openAt,
      end: b < nBase ? (baseBars[b] as Bar).closeAt : last.closeAt,
    };
    if (evaluation.start >= evaluation.end) {
      evaluation = { start: first.openAt, end: last.closeAt };
    }
  }

  return makeInput({ series, indicators, requiredIndicators, evaluation });
}

function delayAvailability(input: WarmupInput, delayMs: number, onlySeriesId?: string): WarmupInput {
  const clone = JSON.parse(JSON.stringify(input)) as WarmupInput;
  for (const s of clone.series) {
    if (onlySeriesId !== undefined && s.id !== onlySeriesId) continue;
    for (const b of s.bars) b.availableAt += delayMs;
  }
  return clone;
}

/** Invariants every report must satisfy, whatever the input. */
function expectNoLookahead(input: WarmupInput, report: WarmupReport): void {
  const base = baseOf(input);
  const required = input.strategy.requiredIndicators.map((id) => resultOf(report, id));

  expect(report.warmupLostRate).toBe(
    report.totalEvaluationBars === 0
      ? 0
      : report.warmupLostBars / report.totalEvaluationBars,
  );
  expect(report.executableBars).toBeLessThanOrEqual(report.signalEligibleBars);

  if (report.status === "INSUFFICIENT_HISTORY") {
    expect(required.some((r) => r.status !== "DEFINED")).toBe(true);
    expect(report.strategyEffectiveAt).toBeNull();
    expect(report.firstSignalBar).toBeNull();
    expect(report.warmupLostBars).toBe(report.totalEvaluationBars);
    return;
  }
  if (report.status === "INVALID_INPUT") return; // generator never produces these

  // Gate is exactly the latest required usability.
  expect(report.strategyEffectiveAt).toBe(
    Math.max(...required.map((r) => r.firstUsableAt as number)),
  );
  const tEff = report.strategyEffectiveAt as number;

  if (report.firstSignalBar === null) {
    expect(report.status).toBe("NO_EXECUTABLE_BAR");
    expect(base.bars.every((b) => b.closeAt < tEff)).toBe(true);
    expect(report.warmupLostBars).toBe(report.totalEvaluationBars);
    return;
  }

  const sig = report.firstSignalBar;
  // No look-ahead: the signal bar is the FIRST bar closing at/after
  // T_effective, and no required indicator is used before its
  // firstUsableAt.
  expect(sig.closeAt).toBeGreaterThanOrEqual(tEff);
  expect((base.bars[sig.index] as Bar).closeAt).toBe(sig.closeAt);
  for (let j = 0; j < sig.index; j += 1) {
    expect((base.bars[j] as Bar).closeAt).toBeLessThan(tEff);
  }
  for (const r of required) {
    expect(r.firstUsableAt as number).toBeLessThanOrEqual(sig.closeAt);
  }
  expect(report.warmupLostBars + report.signalEligibleBars).toBe(report.totalEvaluationBars);

  if (report.firstExecutableBar === null) {
    expect(report.status).toBe("NO_EXECUTABLE_BAR");
    expect(base.bars.every((b) => b.openAt < sig.closeAt)).toBe(true);
    expect(report.executionLagBars).toBeNull();
    return;
  }
  const exec = report.firstExecutableBar;
  expect(report.status).toBe("READY");
  expect(exec.openAt).toBeGreaterThanOrEqual(sig.closeAt);
  expect((base.bars[exec.index] as Bar).openAt).toBe(exec.openAt);
  for (let j = 0; j < exec.index; j += 1) {
    expect((base.bars[j] as Bar).openAt).toBeLessThan(sig.closeAt);
  }
  // Non-overlapping bars: the successor always opens at/after the
  // signal close, so the executable bar is the immediate successor.
  expect(exec.index).toBe(sig.index + 1);
  expect(report.executionLagBars).toBe(exec.index - sig.index);
}

describe("no-lookahead property tests (fixed seeds)", () => {
  it("150 random inputs: generator validity, Oracle parity, invariants", () => {
    const rng = mulberry32(20261214);
    let ready = 0;
    let insufficient = 0;
    let noExec = 0;
    for (let c = 0; c < 150; c += 1) {
      const input = randomInput(rng);
      // The generator must produce genuinely valid inputs.
      expect(validateInput(toRaw(input)).ok).toBe(true);
      const report = expectOracleParity(input);
      expectNoLookahead(input, report);
      if (report.status === "READY") ready += 1;
      else if (report.status === "INSUFFICIENT_HISTORY") insufficient += 1;
      else if (report.status === "NO_EXECUTABLE_BAR") noExec += 1;
    }
    // The sweep must actually exercise all three live statuses.
    expect(ready).toBeGreaterThan(20);
    expect(insufficient).toBeGreaterThan(5);
    expect(noExec).toBeGreaterThan(0);
  });

  it("delaying every availableAt shifts the gate by the delay and never advances the signal", () => {
    const rng = mulberry32(987654321);
    const DELAY = 37 * MINUTE_MS;
    for (let c = 0; c < 60; c += 1) {
      const input = randomInput(rng);
      const before = analyzeWarmup(input);
      const delayedInput = delayAvailability(input, DELAY);
      const after = analyzeWarmup(delayedInput);
      expectOracleParity(delayedInput);
      expectNoLookahead(delayedInput, after);

      // Indices and statuses are availability-independent.
      expect(after.status === "INSUFFICIENT_HISTORY").toBe(
        before.status === "INSUFFICIENT_HISTORY",
      );
      after.indicatorResults.forEach((r, i) => {
        const b = before.indicatorResults[i] as IndicatorResult;
        expect(r.firstDefinedIndex).toBe(b.firstDefinedIndex);
        expect(r.usableIndex).toBe(b.usableIndex);
        expect(r.status).toBe(b.status);
        if (b.firstUsableAt !== null) expect(r.firstUsableAt).toBe(b.firstUsableAt + DELAY);
      });
      if (before.strategyEffectiveAt !== null) {
        expect(after.strategyEffectiveAt).toBe(before.strategyEffectiveAt + DELAY);
      }
      // Signal monotonicity: later or gone, never earlier; loss never shrinks.
      if (before.firstSignalBar !== null && after.firstSignalBar !== null) {
        expect(after.firstSignalBar.index).toBeGreaterThanOrEqual(before.firstSignalBar.index);
      }
      if (before.firstSignalBar === null) expect(after.firstSignalBar).toBeNull();
      expect(after.warmupLostBars).toBeGreaterThanOrEqual(before.warmupLostBars);
    }
  });

  it("delaying only the informative series never advances the gate or signal", () => {
    const rng = mulberry32(424242);
    let exercised = 0;
    for (let c = 0; c < 80; c += 1) {
      const input = randomInput(rng);
      if (!input.series.some((s) => s.id === "daily")) continue;
      exercised += 1;
      const before = analyzeWarmup(input);
      const delayedInput = delayAvailability(input, 3 * 60 * MINUTE_MS, "daily");
      const after = analyzeWarmup(delayedInput);
      expectNoLookahead(delayedInput, after);
      if (before.strategyEffectiveAt !== null && after.strategyEffectiveAt !== null) {
        expect(after.strategyEffectiveAt).toBeGreaterThanOrEqual(before.strategyEffectiveAt);
      }
      if (before.firstSignalBar !== null && after.firstSignalBar !== null) {
        expect(after.firstSignalBar.index).toBeGreaterThanOrEqual(before.firstSignalBar.index);
        expect(after.firstSignalBar.closeAt).toBeGreaterThanOrEqual(before.firstSignalBar.closeAt);
      }
      expect(after.warmupLostBars).toBeGreaterThanOrEqual(before.warmupLostBars);
    }
    expect(exercised).toBeGreaterThan(20);
  });
});

describe("Oracle parity sweep over all WM scenarios", () => {
  it("WM-A..WM-F match the Oracle on every comparable field", () => {
    for (const build of [buildWmA, buildWmB, buildWmC, buildWmD15, buildWmDCross, buildWmE, buildWmF1, buildWmF2, buildWmF3]) {
      expectOracleParity(build());
    }
  });
});
