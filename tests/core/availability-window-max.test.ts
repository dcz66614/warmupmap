// Regression tests for FIX-T012-1 (consumption-window availability,
// ADR-002, Oracle convention C-AVAIL-WINDOWMAX) and FIX-T012-3
// (root-coordinate requiredHistoryBars, convention C-REQHIST).
//
// A value at root index k is visible at the latest availableAt among
// the root bars it actually consumes: max(availableAt[depStart(k)..k]),
// where depStart recurses over the consumption window — SMA(N) starts
// at the first bar of its N-valid-input window, EMA/RSI-Wilder start
// at their first valid input (recursively, the root prefix), and a
// field input starts at the bar itself. A late bar outside the
// consumption window therefore does not postpone the value (the
// T012 R3 finding: prefix-max semantics reported NO_EXECUTABLE_BAR
// for a value that never consumed the late bar), while a late bar
// inside the window still does (PROJECT_BOOK section 11, no
// lookahead). At the first-defined index the consumption window is
// always the full prefix 0..k, so firstDefinedAt is unchanged from
// ADR-001; on non-decreasing availableAt the window maximum equals
// the usable bar's own availableAt, so all WM-A..WM-F truths stand.

import { describe, expect, it } from "vitest";
import { analyzeWarmup } from "../../src/core/analyze";
import type {
  Bar,
  IndicatorNode,
  IndicatorResult,
  WarmupInput,
  WarmupReport,
} from "../../src/core/types";
import { analyzeOracle } from "../oracle/oracle";

const HALF_HOUR = 1_800_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 5, 9, 30); // bar i closes at T0 + (i+1)*30m

function resultOf(report: WarmupReport, id: string): IndicatorResult {
  const r = report.indicatorResults.find((x) => x.id === id);
  if (!r) throw new Error(`no indicator result "${id}"`);
  return r;
}

/** 30-minute bars, closes 100+i; one bar may carry a late availableAt. */
function bars30m(n: number, lateIdx = -1, lateDelayMs = 0): Bar[] {
  return Array.from({ length: n }, (_, i) => {
    const openAt = T0 + i * HALF_HOUR;
    const closeAt = openAt + HALF_HOUR;
    return {
      openAt,
      closeAt,
      availableAt: closeAt + (i === lateIdx ? lateDelayMs : 0),
      close: 100 + i,
    };
  });
}

function inputOf(bars: Bar[], indicators: IndicatorNode[], required: string[]): WarmupInput {
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: {
      start: (bars[0] as Bar).openAt,
      end: (bars[bars.length - 1] as Bar).closeAt,
    },
    series: [{ id: "base", timeframe: "30m", bars }],
    indicators,
    strategy: {
      requiredIndicators: required,
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

const fieldNode = (
  id: string,
  kind: IndicatorNode["kind"],
  period: number,
  minHistoryBars?: number,
): IndicatorNode => ({
  id,
  kind,
  input: { type: "field", seriesId: "base", field: "close" },
  period,
  ...(minHistoryBars !== undefined ? { minHistoryBars } : {}),
});

const chainNode = (
  id: string,
  kind: IndicatorNode["kind"],
  nodeId: string,
  period: number,
  minHistoryBars?: number,
): IndicatorNode => ({
  id,
  kind,
  input: { type: "indicator", nodeId },
  period,
  ...(minHistoryBars !== undefined ? { minHistoryBars } : {}),
});

function expectOracleParity(input: WarmupInput): void {
  const prod = analyzeWarmup(input);
  const oracle = analyzeOracle(input);
  expect(prod.status).toBe(oracle.status);
  expect(prod.strategyEffectiveAt).toBe(oracle.strategyEffectiveAt);
  expect(prod.firstSignalBar).toEqual(oracle.firstSignalBar);
  expect(prod.firstExecutableBar).toEqual(oracle.firstExecutableBar);
  expect(prod.warmupLostBars).toBe(oracle.warmupLostBars);
  prod.indicatorResults.forEach((r, i) => {
    const o = oracle.indicatorResults[i] as (typeof oracle.indicatorResults)[number];
    expect(r.firstDefinedAt).toBe(o.firstDefinedAt);
    expect(r.firstUsableAt).toBe(o.firstUsableAt);
    expect(r.firstDefinedIndex).toBe(o.firstDefinedIndex);
    expect(r.usableIndex).toBe(o.usableIndex);
    expect(r.requiredHistoryBars).toBe(o.requiredHistoryBars);
    expect(r.status).toBe(o.status);
  });
}

describe("FIX-T012-1: consumption-window availability (T012 R3)", () => {
  it("SMA5 + minHistoryBars 11: late bar 0 is outside the usable window and does not postpone", () => {
    const bars = bars30m(40, 0, 10 * DAY); // bar0 visible 2026-01-15T10:00Z
    const input = inputOf(bars, [fieldNode("sma5", "SMA", 5, 11)], ["sma5"]);
    const report = analyzeWarmup(input);
    const r = resultOf(report, "sma5");
    expect(r.firstDefinedIndex).toBe(4);
    expect(r.usableIndex).toBe(10);
    // The value at index 4 consumes bars 0..4, so firstDefinedAt
    // still waits for the late bar 0 (window = full prefix there).
    expect(r.firstDefinedAt).toBe((bars[0] as Bar).availableAt);
    // The value at index 10 consumes bars 6..10 only; all are
    // visible by bar 10's availableAt (2026-01-05T15:00Z).
    expect(r.firstUsableAt).toBe((bars[10] as Bar).availableAt);
    expect(report.strategyEffectiveAt).toBe((bars[10] as Bar).availableAt);
    expect(report.status).toBe("READY");
    expect(report.firstSignalBar?.index).toBe(10);
    expect(report.firstExecutableBar?.index).toBe(11);
    expect(report.warmupLostBars).toBe(10);
    expect(report.totalEvaluationBars).toBe(40);
    expectOracleParity(input);
  });

  it("SMA5 + minHistoryBars 11: late bar inside the window still postpones (no lookahead)", () => {
    const bars = bars30m(40, 8, 3 * HOUR); // bar8 visible 17:00, inside window 6..10
    const input = inputOf(bars, [fieldNode("sma5", "SMA", 5, 11)], ["sma5"]);
    const report = analyzeWarmup(input);
    const r = resultOf(report, "sma5");
    expect(r.firstDefinedAt).toBe((bars[4] as Bar).availableAt); // window 0..4, on time
    expect(r.firstUsableAt).toBe((bars[8] as Bar).availableAt);
    expect(report.strategyEffectiveAt).toBe((bars[8] as Bar).availableAt);
    // First close at/after 17:00 is bar 14 (closes 17:00).
    expect(report.firstSignalBar?.index).toBe(14);
    expect(report.firstExecutableBar?.index).toBe(15);
    expect(report.warmupLostBars).toBe(14);
    expect(report.status).toBe("READY");
    expectOracleParity(input);
  });

  it("EMA5 on the same late-bar-0 input keeps full-prefix behaviour", () => {
    const bars = bars30m(40, 0, 10 * DAY);
    const input = inputOf(bars, [fieldNode("ema5", "EMA", 5, 11)], ["ema5"]);
    const report = analyzeWarmup(input);
    const r = resultOf(report, "ema5");
    // EMA consumes every input from the first valid one, so the
    // late bar 0 is a constituent at every index.
    expect(r.firstDefinedAt).toBe((bars[0] as Bar).availableAt);
    expect(r.firstUsableAt).toBe((bars[0] as Bar).availableAt);
    expect(report.strategyEffectiveAt).toBe((bars[0] as Bar).availableAt);
    expect(report.status).toBe("NO_EXECUTABLE_BAR");
    expect(report.warmupLostBars).toBe(40);
    expectOracleParity(input);
  });

  it("RSI5 on the same late-bar-0 input keeps full-prefix behaviour", () => {
    const bars = bars30m(40, 0, 10 * DAY);
    const input = inputOf(bars, [fieldNode("rsi5", "RSI_WILDER", 5, 11)], ["rsi5"]);
    const report = analyzeWarmup(input);
    const r = resultOf(report, "rsi5");
    expect(r.firstDefinedIndex).toBe(5);
    expect(r.firstUsableAt).toBe((bars[0] as Bar).availableAt);
    expect(report.status).toBe("NO_EXECUTABLE_BAR");
    expect(report.warmupLostBars).toBe(40);
    expectOracleParity(input);
  });

  it("SMA10(SMA20) + minHistoryBars 40: late bar 0 outside the chained window does not postpone", () => {
    const bars = bars30m(200, 0, 10 * DAY);
    const input = inputOf(
      bars,
      [fieldNode("sma20", "SMA", 20), chainNode("sma10of20", "SMA", "sma20", 10, 40)],
      ["sma10of20"],
    );
    const report = analyzeWarmup(input);
    const chain = resultOf(report, "sma10of20");
    expect(chain.firstDefinedIndex).toBe(28);
    expect(chain.usableIndex).toBe(39);
    // Value at 28 consumes root bars 0..28 (chain window reaches 0).
    expect(chain.firstDefinedAt).toBe((bars[0] as Bar).availableAt);
    // Value at 39 consumes SMA20 values 30..39, whose earliest root
    // bar is 11 (SMA20 window 11..30): root window 11..39.
    expect(chain.firstUsableAt).toBe((bars[39] as Bar).availableAt);
    expect(report.status).toBe("READY");
    expect(report.firstSignalBar?.index).toBe(39);
    expect(report.warmupLostBars).toBe(39);
    expectOracleParity(input);
  });

  it("SMA10(SMA20) + minHistoryBars 40: late bar inside the chained window postpones", () => {
    const bars = bars30m(200, 15, 2 * DAY); // bar15 visible 2026-01-07T17:30Z, inside 11..39
    const input = inputOf(
      bars,
      [fieldNode("sma20", "SMA", 20), chainNode("sma10of20", "SMA", "sma20", 10, 40)],
      ["sma10of20"],
    );
    const report = analyzeWarmup(input);
    const chain = resultOf(report, "sma10of20");
    expect(chain.firstUsableAt).toBe((bars[15] as Bar).availableAt);
    // First close at/after 2026-01-07T17:30Z is bar 111.
    expect(report.firstSignalBar?.index).toBe(111);
    expect(report.firstExecutableBar?.index).toBe(112);
    expect(report.warmupLostBars).toBe(111);
    expect(report.status).toBe("READY");
    expectOracleParity(input);
  });

  it("SMA10(SMA20) without minHistoryBars: first usable value consumes the full prefix", () => {
    const bars = bars30m(200, 0, 10 * DAY);
    const input = inputOf(
      bars,
      [fieldNode("sma20", "SMA", 20), chainNode("sma10of20", "SMA", "sma20", 10)],
      ["sma10of20"],
    );
    const report = analyzeWarmup(input);
    const chain = resultOf(report, "sma10of20");
    expect(chain.usableIndex).toBe(28);
    expect(chain.firstUsableAt).toBe((bars[0] as Bar).availableAt);
    expect(report.status).toBe("NO_EXECUTABLE_BAR");
    expect(report.warmupLostBars).toBe(200);
    expectOracleParity(input);
  });

  it("mixed chain SMA5(EMA5): an EMA link makes the whole chain consume the prefix", () => {
    const bars = bars30m(40, 0, 10 * DAY);
    const input = inputOf(
      bars,
      [fieldNode("ema5", "EMA", 5), chainNode("sma5ofema", "SMA", "ema5", 5, 20)],
      ["sma5ofema"],
    );
    const report = analyzeWarmup(input);
    const outer = resultOf(report, "sma5ofema");
    expect(outer.firstDefinedIndex).toBe(8);
    expect(outer.usableIndex).toBe(19);
    // SMA window at 19 reads EMA values 15..19; each EMA value
    // consumes root bars from 0, so bar 0 remains a constituent.
    expect(outer.firstUsableAt).toBe((bars[0] as Bar).availableAt);
    expect(report.status).toBe("NO_EXECUTABLE_BAR");
    expect(report.warmupLostBars).toBe(40);
    expectOracleParity(input);
  });

  it("monotonic availableAt: window maximum equals the usable bar's availableAt", () => {
    const bars = bars30m(40);
    const input = inputOf(bars, [fieldNode("sma5", "SMA", 5, 11)], ["sma5"]);
    const r = resultOf(analyzeWarmup(input), "sma5");
    expect(r.firstDefinedAt).toBe((bars[4] as Bar).availableAt);
    expect(r.firstUsableAt).toBe((bars[10] as Bar).availableAt);
    expectOracleParity(input);
  });
});

describe("FIX-T012-3: requiredHistoryBars is the root-coordinate requirement", () => {
  it("SMA10(SMA20) reports 29 root bars, not the node's own 10", () => {
    const bars = bars30m(40);
    const input = inputOf(
      bars,
      [fieldNode("sma20", "SMA", 20), chainNode("sma10of20", "SMA", "sma20", 10)],
      ["sma10of20"],
    );
    const report = analyzeWarmup(input);
    expect(resultOf(report, "sma20").requiredHistoryBars).toBe(20);
    const chain = resultOf(report, "sma10of20");
    expect(chain.firstDefinedIndex).toBe(28);
    expect(chain.requiredHistoryBars).toBe(29);
    expect(chain.requiredHistoryBars).toBe((chain.usableIndex as number) + 1);
    expectOracleParity(input);
  });

  it("declared minHistoryBars raises the root requirement to usableIndex+1", () => {
    const bars = bars30m(200);
    const input = inputOf(
      bars,
      [fieldNode("sma20", "SMA", 20), chainNode("sma10of20", "SMA", "sma20", 10, 40)],
      ["sma10of20"],
    );
    const chain = resultOf(analyzeWarmup(input), "sma10of20");
    expect(chain.usableIndex).toBe(39);
    expect(chain.requiredHistoryBars).toBe(40);
    expectOracleParity(input);
  });

  it("an undefined chain still reports its closed-form root requirement", () => {
    const bars = bars30m(10);
    const input = inputOf(
      bars,
      [fieldNode("sma20", "SMA", 20), chainNode("sma10of20", "SMA", "sma20", 10)],
      ["sma10of20"],
    );
    const report = analyzeWarmup(input);
    const chain = resultOf(report, "sma10of20");
    expect(chain.firstDefinedIndex).toBeNull();
    expect(chain.status).toBe("INSUFFICIENT_HISTORY");
    expect(chain.requiredHistoryBars).toBe(29);
    expect(resultOf(report, "sma20").requiredHistoryBars).toBe(20);
    expect(report.status).toBe("INSUFFICIENT_HISTORY");
    expectOracleParity(input);
  });

  it("RSI14(SMA20) reports 34 root bars (first defined at index 33)", () => {
    const bars = bars30m(60);
    const input = inputOf(
      bars,
      [fieldNode("sma20", "SMA", 20), chainNode("rsi14of20", "RSI_WILDER", "sma20", 14)],
      ["rsi14of20"],
    );
    const r = resultOf(analyzeWarmup(input), "rsi14of20");
    expect(r.firstDefinedIndex).toBe(33);
    expect(r.requiredHistoryBars).toBe(34);
    expectOracleParity(input);
  });

  it("field nodes keep max(formula requirement, minHistoryBars)", () => {
    const bars = bars30m(40);
    const input = inputOf(bars, [fieldNode("sma5", "SMA", 5, 11)], ["sma5"]);
    const r = resultOf(analyzeWarmup(input), "sma5");
    expect(r.requiredHistoryBars).toBe(11);
    expect(r.requiredHistoryBars).toBe((r.usableIndex as number) + 1);
    expectOracleParity(input);
  });
});
