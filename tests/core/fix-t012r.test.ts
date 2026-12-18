// FIX-T012-R regression tests: one block per review item (N1..N19,
// P3-1, P3-2). Each test failed against d83eb57 (see handoff logs)
// and passes after the fix. Scenarios mirror the coordinator's
// reproduction scripts in evidence/reviews/t012r-verify-r*.ts.
import { describe, expect, it } from "vitest";
import { analyzeWarmup } from "../../src/core/analyze";
import { computeAvailability } from "../../src/core/availability";
import { buildGraph } from "../../src/core/graph";
import * as graphModule from "../../src/core/graph";
import { computeIndicator } from "../../src/core/indicators";
import type {
  Bar,
  IndicatorNode,
  WarmupInput,
} from "../../src/core/types";
import { validateInput } from "../../src/core/validate";
import { buildWmA, buildWmB } from "../../src/fixtures/synthetic";
import {
  exportInput,
  exportReport,
  inputToRaw,
  isoFromMs,
  parseInputJson,
} from "../../src/io/json";
import { buildLossColumns } from "../../src/ui/LossMap";
import { buildTimelineLayout } from "../../src/ui/Timeline";
import * as timelineModule from "../../src/ui/Timeline";
import * as lossMapModule from "../../src/ui/LossMap";
import * as depGraphModule from "../../src/ui/DependencyGraph";
import * as dataPanelModule from "../../src/ui/DataPanel";
import { executeAnalysis } from "../../src/worker/protocol";
import { computeInputDigest } from "../../src/core/report";

const T0 = Date.UTC(2026, 0, 5, 9, 30);
const STEP = 1800_000;
const DAY = 86400_000;

function mkBars(closes: number[], late: Record<number, number> = {}): Bar[] {
  return closes.map((close, i) => {
    const openAt = T0 + i * STEP;
    const closeAt = openAt + STEP;
    return { openAt, closeAt, availableAt: closeAt + (late[i] ?? 0), close };
  });
}

const F = { type: "field", seriesId: "base", field: "close" } as const;

function mkInput(
  bars: Bar[],
  indicators: IndicatorNode[],
  required: string[],
): WarmupInput {
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: bars[0]!.openAt, end: bars[bars.length - 1]!.closeAt },
    series: [{ id: "base", timeframe: "30m", bars }],
    indicators,
    strategy: {
      requiredIndicators: required,
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

const ind = (
  id: string,
  kind: IndicatorNode["kind"],
  period: number,
  input: IndicatorNode["input"],
  minHistoryBars?: number,
): IndicatorNode => ({
  id,
  kind,
  period,
  input,
  ...(minHistoryBars !== undefined ? { minHistoryBars } : {}),
});

function rawDoc(indicators: unknown[], bars: unknown[] = [
  { openAt: "2026-01-05T09:30:00Z", closeAt: "2026-01-05T10:00:00Z", close: 1 },
], required = ["a"]) {
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: "2026-01-05T09:30:00Z", end: "2026-01-05T10:00:00Z" },
    series: [{ id: "base", timeframe: "30m", bars }],
    indicators,
    strategy: {
      requiredIndicators: required,
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

const fieldInput = { seriesId: "base", field: "close" };

// ---------------------------------------------------------------- N1
describe("N1: SMA window sums are exact (TwoSum compensated)", () => {
  it("SMA(1) over [2^53, 1, 1] is 1 at idx1 and idx2, independent of bar0", () => {
    const a = computeIndicator({ kind: "SMA", period: 1 }, [2 ** 53, 1, 1]);
    const b = computeIndicator({ kind: "SMA", period: 1 }, [2 ** 53 - 1, 1, 1]);
    expect(a[1]).toBe(1);
    expect(a[2]).toBe(1);
    expect(b[1]).toBe(1);
    expect(b[2]).toBe(1);
  });

  it("chained SMA2(SMA1) carries no bar0 residue", () => {
    const inner = computeIndicator({ kind: "SMA", period: 1 }, [2 ** 53, 1, 1]);
    const chain = computeIndicator({ kind: "SMA", period: 2 }, inner);
    expect(chain[2]).toBe(1);
  });

  it("SMA3 window value ignores bars outside the window at 1e16 scale", () => {
    const a = computeIndicator({ kind: "SMA", period: 3 }, [1e16, 1, 1, 1]);
    const b = computeIndicator({ kind: "SMA", period: 3 }, [5e15, 1, 1, 1]);
    expect(a[3]).toBe(1);
    expect(b[3]).toBe(1);
  });

  it("gate at bar1 uses the uncontaminated SMA(1) value", () => {
    const bars = mkBars([2 ** 53, 1, 1, 1], { 0: 10 * DAY });
    const r = analyzeWarmup(mkInput(bars, [ind("s", "SMA", 1, F, 2)], ["s"]));
    expect(r.status).toBe("READY");
    expect(r.firstSignalBar?.index).toBe(1);
    const vals = computeIndicator({ kind: "SMA", period: 1 }, bars.map((b) => b.close));
    expect(vals[1]).toBe(1);
  });
});

// ---------------------------------------------------------------- N2
describe("N2: overflow bounds and finite-result defence", () => {
  it("validate rejects |close| > 1e15 with CLOSE_OUT_OF_RANGE, accepts 1e15", () => {
    const over = validateInput(rawDoc(
      [{ id: "a", kind: "SMA", period: 1, input: fieldInput }],
      [{ openAt: "2026-01-05T09:30:00Z", closeAt: "2026-01-05T10:00:00Z", close: 1e15 + 1 }],
    ));
    expect(over.ok).toBe(false);
    expect(over.errors.some((e) => e.code === "CLOSE_OUT_OF_RANGE" && e.path === "series[0].bars[0].close")).toBe(true);
    const atBound = validateInput(rawDoc(
      [{ id: "a", kind: "SMA", period: 1, input: fieldInput }],
      [{ openAt: "2026-01-05T09:30:00Z", closeAt: "2026-01-05T10:00:00Z", close: -1e15 }],
    ));
    expect(atBound.ok).toBe(true);
  });

  it("kernel maps non-finite results to null (SMA/EMA/RSI)", () => {
    expect(computeIndicator({ kind: "SMA", period: 2 }, [Number.MAX_VALUE, Number.MAX_VALUE])).toEqual([null, null]);
    const ema = computeIndicator({ kind: "EMA", period: 2 }, [1e308, 1e308, 1e308]);
    // FIX-T016 R2: the EMA seed sum (2e308) overflows, but the
    // seed mean itself is finite; the scaled-seed-mean guard
    // returns it instead of poisoning the recurrence with NaN.
    // The finite-result defence still maps genuinely non-finite
    // results to null (SMA above, RSI below).
    expect(ema).toEqual([null, 1e308, 1e308]);
    const rsi = computeIndicator({ kind: "RSI_WILDER", period: 2 }, [-1e308, 1e308, -1e308, 1e308, -1e308]);
    expect(rsi.every((v) => v === null || Number.isFinite(v))).toBe(true);
  });

  it("repro 1 (programmatic): usableIndex advances past null holes, never READY-at-null", () => {
    const closes = [1, 1, Number.MAX_VALUE, Number.MAX_VALUE, ...new Array(8).fill(1)];
    const bars = mkBars(closes, { 0: 10 * DAY });
    const inds = [ind("p", "SMA", 2, F), ind("c", "SMA", 2, { type: "indicator", nodeId: "p" }, 4)];
    const r = analyzeWarmup(mkInput(bars, inds, ["c"]));
    const c = r.indicatorResults[1]!;
    const parentVals = computeIndicator({ kind: "SMA", period: 2 }, closes);
    const childVals = computeIndicator({ kind: "SMA", period: 2 }, parentVals);
    expect(c.status).toBe("DEFINED");
    // Kernel semantics compact valid inputs: the child's stable
    // value at 4 averages the parent's valid values at 2 and 4
    // (parent value at 3 is null), so the first finite stable
    // value at/after the candidate 3 is index 4.
    expect(c.usableIndex).toBe(4);
    expect(childVals[c.usableIndex as number]).not.toBeNull();
    expect(c.requiredHistoryBars).toBe(5);
    expect(r.status).toBe("READY");
    // Stable window for index 4 is bars 1..4 (bar0's 10-day delay
    // is not consumed), so the signal is bar 4.
    expect(r.firstSignalBar?.index).toBe(4);
  });

  it("repro 2 (programmatic): all-overflow chain degrades to INSUFFICIENT_HISTORY", () => {
    const bars = mkBars([1e308, 1e308, 1e308, 1e308, 1e308, 1e308]);
    const inds = [ind("up", "SMA", 2, F), ind("down", "SMA", 1, { type: "indicator", nodeId: "up" })];
    const r = analyzeWarmup(mkInput(bars, inds, ["down"]));
    expect(r.indicatorResults[0]!.status).toBe("INSUFFICIENT_HISTORY");
    expect(r.indicatorResults[0]!.firstDefinedIndex).toBeNull();
    expect(r.indicatorResults[1]!.status).toBe("INSUFFICIENT_HISTORY");
    expect(r.status).toBe("INSUFFICIENT_HISTORY");
    expect(r.warmupLostBars).toBe(r.totalEvaluationBars);
  });

  it("bounded extremes (|close| = 1e15) stay finite through a 3-node chain", () => {
    const closes = Array.from({ length: 80 }, (_, i) => (i % 2 === 0 ? 1e15 : -1e15));
    const bars = mkBars(closes);
    const inds = [
      ind("s", "SMA", 20, F),
      ind("e", "EMA", 20, { type: "indicator", nodeId: "s" }),
      ind("r", "RSI_WILDER", 20, { type: "indicator", nodeId: "e" }),
    ];
    const r = analyzeWarmup(mkInput(bars, inds, ["r"]));
    expect(r.indicatorResults.every((x) => x.status === "DEFINED")).toBe(true);
    expect(r.status).toBe("READY");
    const sVals = computeIndicator({ kind: "SMA", period: 20 }, closes);
    const eVals = computeIndicator({ kind: "EMA", period: 20 }, sVals);
    const rVals = computeIndicator({ kind: "RSI_WILDER", period: 20 }, eVals);
    for (const vals of [sVals, eVals, rVals]) {
      expect(vals.every((v) => v === null || Number.isFinite(v))).toBe(true);
    }
  });
});

// ---------------------------------------------------------------- N3
describe("N3: EMA(1)/RSI(1) do not wait for the full prefix", () => {
  it("EMA(1) usable time ignores a late bar0 outside its window", () => {
    const bars = mkBars([10, 20, 30, 40, 50, 60], { 0: 10 * DAY });
    const r = analyzeWarmup(mkInput(bars, [ind("e", "EMA", 1, F, 3)], ["e"]));
    expect(r.indicatorResults[0]!.firstUsableAt).toBe(bars[2]!.availableAt);
    expect(r.status).toBe("READY");
    expect(r.firstSignalBar?.index).toBe(2);
    expect(r.warmupLostBars).toBe(2);
  });

  it("RSI(1) usable time depends only on bars k-1 and k", () => {
    const bars = mkBars([10, 20, 30, 40, 50, 60], { 0: 10 * DAY });
    const r = analyzeWarmup(mkInput(bars, [ind("r", "RSI_WILDER", 1, F, 3)], ["r"]));
    expect(r.indicatorResults[0]!.firstUsableAt).toBe(bars[2]!.availableAt);
    expect(r.status).toBe("READY");
    expect(r.firstSignalBar?.index).toBe(2);
    expect(r.warmupLostBars).toBe(2);
  });
});

// ---------------------------------------------------------------- N4
describe("N4: offset-crossed years are rejected, never exported unparseable", () => {
  const yearDoc = (start: string, end: string, bars: unknown[]) => ({
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start, end },
    series: [{ id: "base", timeframe: "30m", bars }],
    indicators: [{ id: "s", kind: "SMA", period: 1, input: fieldInput }],
    strategy: { requiredIndicators: ["s"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  });

  it("0000-01-01T00:30+01:00 (UTC year -1) is YEAR_OUT_OF_RANGE", () => {
    const v = validateInput(yearDoc(
      "0000-01-01T00:30:00+01:00",
      "0000-01-01T02:00:00+01:00",
      [
        { openAt: "0000-01-01T00:30:00+01:00", closeAt: "0000-01-01T01:00:00+01:00", close: 1 },
        { openAt: "0000-01-01T01:00:00+01:00", closeAt: "0000-01-01T01:30:00+01:00", close: 2 },
      ],
    ));
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => e.code === "YEAR_OUT_OF_RANGE")).toBe(true);
  });

  it("9999-12-31T23:00-02:00 (UTC year 10000) is YEAR_OUT_OF_RANGE", () => {
    const v = validateInput(yearDoc(
      "9999-12-31T23:00:00-02:00",
      "9999-12-31T23:59:00-02:00",
      [
        { openAt: "9999-12-31T23:00:00-02:00", closeAt: "9999-12-31T23:30:00-02:00", close: 1 },
        { openAt: "9999-12-31T23:30:00-02:00", closeAt: "9999-12-31T23:59:00-02:00", close: 2 },
      ],
    ));
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => e.code === "YEAR_OUT_OF_RANGE")).toBe(true);
  });

  it("in-range offset year crossing (2026-01-01T00:30+01:00) round-trips", () => {
    const v = validateInput(yearDoc(
      "2026-01-01T00:30:00+01:00",
      "2026-01-01T02:00:00+01:00",
      [
        { openAt: "2026-01-01T00:30:00+01:00", closeAt: "2026-01-01T01:00:00+01:00", close: 1 },
        { openAt: "2026-01-01T01:00:00+01:00", closeAt: "2026-01-01T01:30:00+01:00", close: 2 },
      ],
    ));
    expect(v.ok).toBe(true);
    const back = parseInputJson(exportInput(v.input!));
    expect(back.ok).toBe(true);
    expect(computeInputDigest(back.input!)).toBe(computeInputDigest(v.input!));
  });

  it("isoFromMs throws a structured YEAR_OUT_OF_RANGE error outside 0000-9999", () => {
    let caught: unknown = null;
    try {
      isoFromMs(Date.UTC(10000, 0, 1));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { code?: string }).code).toBe("YEAR_OUT_OF_RANGE");
  });

  it("executeAnalysis returns the structured error for a programmatic out-of-range input", async () => {
    const bars = mkBars([1, 2]);
    const input = mkInput(bars, [ind("s", "SMA", 1, F)], ["s"]);
    input.evaluation = { start: Date.UTC(10000, 0, 1), end: Date.UTC(10000, 0, 2) };
    const outcome = await executeAnalysis(input);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.errors[0]!.code).toBe("YEAR_OUT_OF_RANGE");
    }
  });
});

// ---------------------------------------------------------------- N5
describe("N5: parent minHistoryBars propagates to children (stable fdi)", () => {
  it("SMA1 child of SMA2(minHist 5): usable 4, signal 4, lost 4; fdi stays 1", () => {
    const bars = mkBars([1, 2, 3, 4, 5, 6, 7, 8]);
    const inds = [ind("p", "SMA", 2, F, 5), ind("c", "SMA", 1, { type: "indicator", nodeId: "p" })];
    const r = analyzeWarmup(mkInput(bars, inds, ["c"]));
    const c = r.indicatorResults[1]!;
    expect(c.firstDefinedIndex).toBe(1);
    expect(c.usableIndex).toBe(4);
    expect(c.requiredHistoryBars).toBe(5);
    expect(r.firstSignalBar?.index).toBe(4);
    expect(r.warmupLostBars).toBe(4);
    expect(r.firstExecutableBar?.index).toBe(5);
  });

  it("propagation is transitive: SMA2 grandchild usable at 5", () => {
    const bars = mkBars([1, 2, 3, 4, 5, 6, 7, 8]);
    const inds = [
      ind("p", "SMA", 2, F, 5),
      ind("c", "SMA", 1, { type: "indicator", nodeId: "p" }),
      ind("g", "SMA", 2, { type: "indicator", nodeId: "c" }),
    ];
    const r = analyzeWarmup(mkInput(bars, inds, ["g"]));
    const g = r.indicatorResults[2]!;
    expect(g.firstDefinedIndex).toBe(2);
    expect(g.usableIndex).toBe(5);
    expect(r.firstSignalBar?.index).toBe(5);
  });

  it("EMA child seeds stability from the parent's usable point", () => {
    const bars = mkBars([1, 2, 3, 4, 5, 6, 7, 8]);
    const inds = [ind("p", "SMA", 2, F, 5), ind("e", "EMA", 2, { type: "indicator", nodeId: "p" })];
    const r = analyzeWarmup(mkInput(bars, inds, ["e"]));
    const e = r.indicatorResults[1]!;
    expect(e.firstDefinedIndex).toBe(2);
    expect(e.usableIndex).toBe(5);
  });

  it("usable time uses the stable consumption window (late bar0 excluded)", () => {
    const bars = mkBars([1, 2, 3, 4, 5, 6, 7, 8], { 0: 10 * DAY });
    const inds = [ind("p", "SMA", 2, F, 5), ind("c", "SMA", 1, { type: "indicator", nodeId: "p" })];
    const r = analyzeWarmup(mkInput(bars, inds, ["c"]));
    expect(r.indicatorResults[1]!.firstUsableAt).toBe(bars[4]!.availableAt);
    expect(r.status).toBe("READY");
  });
});

// ---------------------------------------------------------------- N6
describe("N6: WarmupReport carries baseSeriesId and evaluation", () => {
  it("single-argument exportReport emits section 7.3 fields non-null", () => {
    const report = analyzeWarmup(buildWmA());
    expect((report as unknown as Record<string, unknown>).baseSeriesId).toBe("base-30m");
    const parsed = JSON.parse(exportReport(report)) as Record<string, unknown>;
    expect(parsed.baseSeriesId).toBe("base-30m");
    expect(parsed.evaluation).toEqual({
      start: "2026-01-05T09:30:00Z",
      end: "2027-01-01T16:00:00Z",
    });
    for (const key of [
      "schema", "inputDigest", "baseSeriesId", "evaluation", "indicatorResults",
      "strategyEffectiveAt", "firstSignalBar", "firstExecutableBar",
      "totalEvaluationBars", "warmupLostBars", "warmupLostRate",
      "signalEligibleBars", "executableBars", "executionLagBars", "warnings", "status",
    ]) {
      expect(parsed).toHaveProperty(key);
    }
  });
});

// ---------------------------------------------------------------- N9
describe("N9: executeAnalysis is staged and cancellable between stages", () => {
  it("cancel before analyze aborts with CANCELLED and never analyzes", async () => {
    const stages: string[] = [];
    const outcome = await executeAnalysis(
      buildWmA(),
      (s) => stages.push(s),
      () => true,
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.errors[0]!.code).toBe("CANCELLED");
    expect(stages).toEqual(["validating"]);
  });

  it("cancel raised during analyze discards the result", async () => {
    let cancel = false;
    const outcome = await executeAnalysis(
      buildWmA(),
      (s) => {
        if (s === "analyzing") cancel = true;
      },
      () => cancel,
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.errors[0]!.code).toBe("CANCELLED");
  });

  it("uncancelled run reports stages in order and succeeds", async () => {
    const stages: string[] = [];
    const outcome = await executeAnalysis(buildWmA(), (s) => stages.push(s));
    expect(outcome.ok).toBe(true);
    expect(stages).toEqual(["validating", "analyzing"]);
  });
});

// --------------------------------------------------------------- N10
describe("N10: minHistoryBars is validated in root coordinates", () => {
  const bars30 = Array.from({ length: 30 }, (_, i) => ({
    openAt: new Date(T0 + i * STEP).toISOString(),
    closeAt: new Date(T0 + (i + 1) * STEP).toISOString(),
    close: 100 + i,
  }));
  const chainDoc = (childMinHist: number, parentMinHist?: number) => ({
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: bars30[0]!.openAt, end: bars30[29]!.closeAt },
    series: [{ id: "base", timeframe: "30m", bars: bars30 }],
    indicators: [
      {
        id: "sma20", kind: "SMA", period: 20, input: fieldInput,
        ...(parentMinHist !== undefined ? { minHistoryBars: parentMinHist } : {}),
      },
      { id: "top", kind: "SMA", period: 10, input: { nodeId: "sma20" }, minHistoryBars: childMinHist },
    ],
    strategy: { requiredIndicators: ["top"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  });

  it("SMA10(SMA20) minHistoryBars 10 is rejected (root requirement 29)", () => {
    const v = validateInput(chainDoc(10));
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => e.code === "MIN_HISTORY_TOO_SMALL" && e.path === "indicators[1].minHistoryBars")).toBe(true);
  });

  it("SMA10(SMA20) minHistoryBars 29 is accepted", () => {
    expect(validateInput(chainDoc(29)).ok).toBe(true);
  });

  it("parent stability raises the child's root requirement", () => {
    const doc = {
      schema: "warmupmap.spec/1",
      baseSeriesId: "base",
      evaluation: { start: bars30[0]!.openAt, end: bars30[29]!.closeAt },
      series: [{ id: "base", timeframe: "30m", bars: bars30 }],
      indicators: [
        { id: "p", kind: "SMA", period: 2, input: fieldInput, minHistoryBars: 5 },
        { id: "c", kind: "SMA", period: 1, input: { nodeId: "p" }, minHistoryBars: 4 },
      ],
      strategy: { requiredIndicators: ["c"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
    };
    const v = validateInput(doc);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => e.code === "MIN_HISTORY_TOO_SMALL" && e.path === "indicators[1].minHistoryBars")).toBe(true);
  });
});

// --------------------------------------------------------------- N11
describe("N11: indicator input shape is strict", () => {
  it("type inconsistent with the discriminant is rejected", () => {
    const v = validateInput(rawDoc([
      { id: "a", kind: "SMA", period: 1, input: { type: "ema", seriesId: "base", field: "close" } },
    ]));
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => e.path === "indicators[0].input.type")).toBe(true);
  });

  it("node input with an extra field key is rejected", () => {
    const v = validateInput(rawDoc([
      { id: "b", kind: "SMA", period: 1, input: fieldInput },
      { id: "a", kind: "SMA", period: 1, input: { type: "indicator", nodeId: "b", field: "high" } },
    ]));
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => e.code === "UNSUPPORTED_FIELD" && e.path === "indicators[1].input.field")).toBe(true);
  });

  it("field input with an extra nodeId key is rejected", () => {
    const v = validateInput(rawDoc([
      { id: "a", kind: "SMA", period: 1, input: { type: "field", seriesId: "base", field: "close", nodeId: "zzz" } },
    ]));
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => e.code === "UNSUPPORTED_FIELD" && e.path === "indicators[0].input.nodeId")).toBe(true);
  });

  it("field must be close; missing type with a clear shape stays accepted", () => {
    const bad = validateInput(rawDoc([
      { id: "a", kind: "SMA", period: 1, input: { seriesId: "base", field: "high" } },
    ]));
    expect(bad.ok).toBe(false);
    const good = validateInput(rawDoc([
      { id: "a", kind: "SMA", period: 1, input: { seriesId: "base", field: "close" } },
    ]));
    expect(good.ok).toBe(true);
  });
});

// --------------------------------------------------------------- N14
describe("N14: validation error paths use original indicator indices", () => {
  it("missing reference in indicators[2] is reported at indicators[2]", () => {
    const v = validateInput(rawDoc([
      { id: "ok", kind: "SMA", period: 1, input: fieldInput },
      { id: "bad", kind: "SMA", period: 0, input: fieldInput },
      { id: "ref", kind: "SMA", period: 1, input: { nodeId: "missing" } },
    ], undefined, ["ok"]));
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => e.code === "INVALID_PERIOD" && e.path === "indicators[1].period")).toBe(true);
    expect(v.errors.some((e) => e.code === "MISSING_REFERENCE" && e.path === "indicators[2].input.nodeId")).toBe(true);
  });
});

// --------------------------------------------------------------- N15
describe("N15: timeline shadow covers lost bars only", () => {
  it("2-bar SMA1 (lost 0) has no shadow", () => {
    const input = mkInput(mkBars([1, 2]), [ind("s", "SMA", 1, F)], ["s"]);
    const report = analyzeWarmup(input);
    expect(report.warmupLostBars).toBe(0);
    const layout = buildTimelineLayout(input, report, 780);
    expect(layout.warmupShadow).toBeNull();
  });

  it("WM-A shadow ends at the last lost bar's close, before the signal bar", () => {
    const input = buildWmA();
    const report = analyzeWarmup(input);
    const layout = buildTimelineLayout(input, report, 780);
    const base = input.series.find((s) => s.id === "base-30m")!;
    expect(layout.warmupShadow).not.toBeNull();
    expect(layout.warmupShadow!.x1).toBeCloseTo(layout.x(base.bars[1298]!.closeAt), 6);
    expect(layout.warmupShadow!.x1).toBeLessThan(layout.gate.signal!.x);
  });

  it("no-signal report shadows all evaluation bars and labels the state", () => {
    const input = mkInput(mkBars([1, 2, 3]), [ind("s", "SMA", 5, F)], ["s"]);
    const report = analyzeWarmup(input);
    expect(report.firstSignalBar).toBeNull();
    const layout = buildTimelineLayout(input, report, 780);
    expect(layout.warmupShadow).not.toBeNull();
    expect((layout.warmupShadow as unknown as Record<string, unknown>).kind).toBe("all-no-signal");
    expect(layout.warmupShadow!.x0).toBeCloseTo(layout.windowStartX, 6);
    expect(layout.warmupShadow!.x1).toBeCloseTo(layout.x(input.series[0]!.bars[2]!.closeAt), 6);
  });
});

// --------------------------------------------------------------- N16
describe("N16: no-signal and no-executable states are distinguished", () => {
  it("timeline/loss notes name the actual missing step", () => {
    const timelineNote = (timelineModule as unknown as Record<string, unknown>).timelineStatusNote as
      | ((r: unknown) => string | null)
      | undefined;
    const lossNote = (lossMapModule as unknown as Record<string, unknown>).lossStatusNote as
      | ((r: unknown) => string | null)
      | undefined;
    expect(typeof timelineNote).toBe("function");
    expect(typeof lossNote).toBe("function");
    const f2 = analyzeWarmup(mkInput(mkBars([1, 2]), [ind("s", "SMA", 2, F)], ["s"]));
    expect(f2.status).toBe("NO_EXECUTABLE_BAR");
    expect(f2.firstSignalBar).not.toBeNull();
    expect(timelineNote!(f2)).toContain("信号 bar 已存在");
    const f3input = mkInput(mkBars([1, 2, 3], { 2: 10 * DAY }), [ind("s", "SMA", 3, F)], ["s"]);
    const f3 = analyzeWarmup(f3input);
    expect(f3.status).toBe("NO_EXECUTABLE_BAR");
    expect(f3.firstSignalBar).toBeNull();
    expect(timelineNote!(f3)).not.toContain("信号 bar 已存在");
    expect(timelineNote!(f3)).toContain("无信号");
    expect(lossNote!(f3)).toContain("无信号");
    expect(lossNote!(f2)).toContain("信号 bar 之后");
  });

  it("dependency gate is not painted blocked when the gate took effect", () => {
    const gateDisplay = (depGraphModule as unknown as Record<string, unknown>).gateDisplayStatus as
      | ((r: unknown) => { statusClass: string; label: string })
      | undefined;
    expect(typeof gateDisplay).toBe("function");
    const f2 = analyzeWarmup(mkInput(mkBars([1, 2]), [ind("s", "SMA", 2, F)], ["s"]));
    expect(gateDisplay!(f2).statusClass).not.toBe("st-gate-blocked");
    expect(gateDisplay!(f2).label).toContain("已生效");
    const f1 = analyzeWarmup(mkInput(mkBars([1, 2]), [ind("s", "SMA", 5, F)], ["s"]));
    expect(gateDisplay!(f1).statusClass).toBe("st-gate-blocked");
  });
});

// --------------------------------------------------------------- N17
describe("N17: loss-map columns split at segment boundaries", () => {
  it("column covering bars 198-199 splits lost/awaiting proportionally", () => {
    const closes = Array.from({ length: 520 }, (_, i) => 100 + (i % 7));
    const input = mkInput(mkBars(closes), [ind("s", "SMA", 200, F)], ["s"]);
    const report = analyzeWarmup(input);
    expect(report.warmupLostBars).toBe(199);
    expect(report.firstSignalBar?.index).toBe(199);
    const cols = buildLossColumns(input, report, 624);
    const boundary = cols.find((c) => c.from <= 198 && c.to > 199);
    expect(boundary).toBeDefined();
    const segments = (boundary as unknown as { segments?: Array<{ kind: string; from: number; to: number; width: number }> }).segments;
    expect(segments).toBeDefined();
    expect(segments!.map((s) => [s.kind, s.from, s.to])).toEqual([
      ["lost", 198, 199],
      ["awaitingExec", 199, 200],
    ]);
    const totalWidth = segments!.reduce((a, s) => a + s.width, 0);
    expect(totalWidth).toBeCloseTo(boundary!.width, 6);
    // Column sub-segments reproduce the report counts exactly.
    const totals = { lost: 0, awaitingExec: 0, executable: 0 };
    for (const c of cols) {
      const segs = (c as unknown as { segments: Array<{ kind: keyof typeof totals; from: number; to: number }> }).segments;
      for (const s of segs) totals[s.kind] += s.to - s.from;
    }
    expect(totals.lost).toBe(report.warmupLostBars);
    expect(totals.awaitingExec).toBe(report.signalEligibleBars - report.executableBars);
    expect(totals.executable).toBe(report.executableBars);
  });
});

// --------------------------------------------------------------- N18
describe("N18: WM-B keeps the WM-A evaluation window (section 8.2 literal)", () => {
  it("evaluation window identical to WM-A; warm-up history precedes it", () => {
    const a = buildWmA();
    const b = buildWmB();
    expect(b.evaluation).toEqual(a.evaluation);
    const base = b.series.find((s) => s.id === "base-30m")!;
    const daily = b.series.find((s) => s.id === "daily")!;
    expect(base.bars.length).toBe(4680);
    expect(daily.bars.length).toBe(360);
    const report = analyzeWarmup(b);
    expect(report.totalEvaluationBars).toBe(3380);
    expect(report.warmupLostBars).toBe(0);
    expect(report.firstSignalBar?.index).toBe(1299);
    expect(new Date(report.firstSignalBar!.closeAt).toISOString()).toBe("2026-01-02T16:00:00.000Z");
    expect(report.firstExecutableBar?.index).toBe(1300);
    expect(new Date(report.firstExecutableBar!.openAt).toISOString()).toBe("2026-01-05T09:30:00.000Z");
    expect(new Date(report.strategyEffectiveAt!).toISOString()).toBe("2026-01-02T16:00:00.000Z");
    // In-window bars are WM-A's bars (same calendar sessions, same closes).
    const aBase = a.series.find((s) => s.id === "base-30m")!;
    expect(base.bars[1300]!.openAt).toBe(aBase.bars[0]!.openAt);
    expect(base.bars[1300]!.close).toBe(aBase.bars[0]!.close);
    expect(base.bars[4679]!.closeAt).toBe(aBase.bars[3379]!.closeAt);
  });
});

// --------------------------------------------------------------- N13
describe("N13: CSV declarations paste is size-guarded with structured errors", () => {
  it("parseCsvDeclarations guards size before parsing and structures failures", () => {
    const parse = (dataPanelModule as unknown as Record<string, unknown>).parseCsvDeclarations as
      | ((text: string, limitBytes?: number) => { ok: boolean; errors?: Array<{ code: string }> })
      | undefined;
    expect(typeof parse).toBe("function");
    const tooLarge = parse!("{}", 1);
    expect(tooLarge.ok).toBe(false);
    expect(tooLarge.errors?.[0]!.code).toBe("INPUT_TOO_LARGE");
    const badJson = parse!("{nope");
    expect(badJson.ok).toBe(false);
    expect(badJson.errors?.[0]!.code).toBe("INVALID_JSON");
    const badShape = parse!("{}");
    expect(badShape.ok).toBe(false);
    expect(badShape.errors?.[0]!.code).toBe("INVALID_DECLARATIONS");
  });
});

// --------------------------------------------------------------- P3-1
describe("P3-1: -0 closes normalize to 0 on export", () => {
  it("inputToRaw emits +0 and the digest round-trips", () => {
    const bars = mkBars([-0, 2]);
    const input = mkInput(bars, [ind("s", "SMA", 1, F)], ["s"]);
    const raw = inputToRaw(input);
    expect(Object.is(raw.series[0]!.bars[0]!.close, -0)).toBe(false);
    expect(raw.series[0]!.bars[0]!.close).toBe(0);
    const back = parseInputJson(exportInput(input));
    expect(back.ok).toBe(true);
    expect(computeInputDigest(back.input!)).toBe(computeInputDigest(input));
  });
});

// --------------------------------------------------------------- P3-2
describe("P3-2: graph ancestors are computed on demand, not materialized", () => {
  it("256-node chain stores O(V+E) entries and ancestorsOf walks parents", () => {
    const bars = mkBars([1, 2, 3]);
    const indicators: IndicatorNode[] = [ind("n0", "SMA", 1, F)];
    for (let i = 1; i < 256; i += 1) {
      indicators.push(ind(`n${i}`, "SMA", 1, { type: "indicator", nodeId: `n${i - 1}` }));
    }
    const input = mkInput(bars, indicators, ["n255"]);
    const g = buildGraph(input);
    expect(g.ok).toBe(true);
    if (!g.ok) return;
    for (const entry of g.graph.ordered) {
      expect(entry).not.toHaveProperty("ancestors");
    }
    let childEntries = 0;
    for (const kids of g.graph.childrenOf.values()) childEntries += kids.length;
    expect(childEntries).toBe(255);
    const ancestorsOf = (graphModule as unknown as Record<string, unknown>).ancestorsOf as
      | ((byId: unknown, id: string) => string[])
      | undefined;
    expect(typeof ancestorsOf).toBe("function");
    const chain = ancestorsOf!(g.graph.byId, "n255");
    expect(chain.length).toBe(255);
    expect(chain[0]).toBe("n0");
    expect(chain[254]).toBe("n254");
  });
});

// ---------------------------------------------------------------- N8
describe("N8: availability does not retain value arrays", () => {
  it("NodeAvailability carries result + rootSeriesId only", () => {
    const input = mkInput(mkBars([1, 2, 3, 4]), [ind("s", "SMA", 2, F)], ["s"]);
    const g = buildGraph(input);
    expect(g.ok).toBe(true);
    if (!g.ok) return;
    const availability = computeAvailability(input, g.graph);
    const node = availability.byId.get("s")!;
    expect(node).not.toHaveProperty("values");
    expect(node.result.status).toBe("DEFINED");
    expect(node.rootSeriesId).toBe("base");
  });
});
