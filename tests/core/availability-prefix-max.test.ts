// Regression tests for FIX-T010-1, retained under FIX-T012-1
// consumption-window semantics (ADR-002 supersedes ADR-001; Oracle
// convention C-AVAIL-WINDOWMAX).
//
// An indicator value at root index k is visible at the latest
// availableAt among the root bars it consumes —
// max(availableAt[depStart(k)..k]) — not the single availableAt of
// bar k. Under non-monotonic availableAt the literal single-bar
// rule would mark a value usable before one of its constituent
// bars is visible (lookahead, PROJECT_BOOK section 11). The T010
// counterexample property-seed20261216-group148 exercises exactly
// that: its late bar 12 lies inside the SMA13 window at every
// usable index tested here (windows 0..12, 2..14, 7..19), so the
// FIX-T010-1 expectations below are unchanged under window
// semantics. Cases where a late bar falls OUTSIDE the window (and
// therefore no longer postpones the value, ADR-001's overreach)
// are covered in tests/core/availability-window-max.test.ts.
// When availableAt is non-decreasing, the window maximum equals
// the usable bar's availableAt and every result is identical to
// the literal section 6.5 rule.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { analyzeWarmup } from "../../src/core/analyze";
import type {
  Bar,
  IndicatorNode,
  IndicatorResult,
  Series,
  WarmupInput,
  WarmupReport,
} from "../../src/core/types";
import { analyzeOracle } from "../oracle/oracle";

const HOUR = 3_600_000;
const MIN = 60_000;
const T0 = Date.UTC(2026, 0, 5, 9, 30);

function resultOf(report: WarmupReport, id: string): IndicatorResult {
  const r = report.indicatorResults.find((x) => x.id === id);
  if (!r) throw new Error(`no indicator result "${id}"`);
  return r;
}

/** Hourly bars; availOffsetsMin[i] = availableAt - closeAt in minutes. */
function hourlyBars(availOffsetsMin: number[]): Bar[] {
  return availOffsetsMin.map((off, i) => {
    const openAt = T0 + i * HOUR;
    const closeAt = openAt + 30 * MIN;
    return { openAt, closeAt, availableAt: closeAt + off * MIN, close: 100 + i };
  });
}

function inputOf(
  series: Series[],
  indicators: IndicatorNode[],
  required: string[],
  baseBars: Bar[],
): WarmupInput {
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: {
      start: (baseBars[0] as Bar).openAt,
      end: (baseBars[baseBars.length - 1] as Bar).closeAt,
    },
    series,
    indicators,
    strategy: {
      requiredIndicators: required,
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

function expectOracleParity(input: WarmupInput): void {
  const prod = analyzeWarmup(input);
  const oracle = analyzeOracle(input);
  expect(prod.status).toBe(oracle.status);
  expect(prod.strategyEffectiveAt).toBe(oracle.strategyEffectiveAt);
  expect(prod.firstSignalBar).toEqual(oracle.firstSignalBar);
  prod.indicatorResults.forEach((r, i) => {
    const o = oracle.indicatorResults[i] as (typeof oracle.indicatorResults)[number];
    expect(r.firstDefinedAt).toBe(o.firstDefinedAt);
    expect(r.firstUsableAt).toBe(o.firstUsableAt);
    expect(r.firstDefinedIndex).toBe(o.firstDefinedIndex);
    expect(r.usableIndex).toBe(o.usableIndex);
  });
}

describe("FIX-T010-1 regression: T010 counterexample group148", () => {
  const path = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "evidence",
    "tests",
    "counterexamples",
    "property-seed20261216-group148.json",
  );
  const fixture = JSON.parse(readFileSync(path, "utf8")) as {
    seed: number;
    group: number;
    input: WarmupInput;
  };

  it("replays the preserved counterexample input (seed 20261216, group 148)", () => {
    expect(fixture.seed).toBe(20261216);
    expect(fixture.group).toBe(148);
    const input = fixture.input;
    const bars = (input.series[0] as Series).bars;
    // Hand-computed prefix maxima of availableAt (see ADR-001):
    // prefixMax[12] = 1767643200000 (bar 12 itself),
    // prefixMax[14] = 1767643200000 (bar 14's own 1767478500000 is earlier),
    // prefixMax[19] = 1767744000000 (bar 19).
    const prefixMax = (k: number): number =>
      Math.max(...bars.slice(0, k + 1).map((b) => b.availableAt));
    expect(prefixMax(12)).toBe(1767643200000);
    expect(prefixMax(14)).toBe(1767643200000);
    expect(prefixMax(19)).toBe(1767744000000);
    expect((bars[14] as Bar).availableAt).toBe(1767478500000);

    const before = analyzeWarmup(input);
    const ind1 = resultOf(before, "ind-1"); // SMA13, required
    expect(ind1.firstDefinedIndex).toBe(12);
    expect(ind1.firstDefinedAt).toBe(1767643200000);
    expect(ind1.firstUsableAt).toBe(1767643200000);
    expect(before.strategyEffectiveAt).toBe(1767643200000);

    // The exact T010 failure: raising minHistoryBars to 15 moves
    // usableIndex to 14, whose own availableAt (1767478500000) is
    // EARLIER than the gate at usableIndex 12. The SMA13 value at
    // 14 consumes bars 2..14, which includes the late bar 12, so
    // the consumption-window maximum keeps the gate at
    // 1767643200000 (FIX-T012-1: same value as the prefix maximum
    // here, because the late bar is inside the window).
    const bumped = JSON.parse(JSON.stringify(input)) as WarmupInput;
    (bumped.indicators.find((n) => n.id === "ind-1") as IndicatorNode).minHistoryBars = 15;
    const after = analyzeWarmup(bumped);
    const ind1After = resultOf(after, "ind-1");
    expect(ind1After.usableIndex).toBe(14);
    expect(ind1After.firstUsableAt).toBe(1767643200000);
    expect(after.strategyEffectiveAt).toBeGreaterThanOrEqual(
      before.strategyEffectiveAt as number,
    );
    expect(after.strategyEffectiveAt).toBe(1767643200000);
    if (before.firstSignalBar !== null && after.firstSignalBar !== null) {
      expect(after.firstSignalBar.index).toBeGreaterThanOrEqual(before.firstSignalBar.index);
    }
    expect(after.warmupLostBars).toBeGreaterThanOrEqual(before.warmupLostBars);

    // Raising further to 20 (usableIndex 19) moves the gate to the
    // window maximum over bars 7..19, which is bar 19's own
    // availableAt 1767744000000 — the same value as the prefix
    // maximum at 19, since the maximum is attained inside the
    // window.
    const bumped20 = JSON.parse(JSON.stringify(input)) as WarmupInput;
    (bumped20.indicators.find((n) => n.id === "ind-1") as IndicatorNode).minHistoryBars = 20;
    const after20 = analyzeWarmup(bumped20);
    expect(resultOf(after20, "ind-1").usableIndex).toBe(19);
    expect(resultOf(after20, "ind-1").firstUsableAt).toBe(1767744000000);
    expect(after20.strategyEffectiveAt).toBe(1767744000000);

    expectOracleParity(input);
    expectOracleParity(bumped);
    expectOracleParity(bumped20);
  });
});

describe("FIX-T010-1: non-monotonic availableAt scenarios", () => {
  // Bar 1 becomes visible 10h after its close; bars 2.. are on time.
  // avail: [c0, c1+600m, c2, c3, c4+300m, c5]
  // c1+600m = T0+11.5h dominates every prefix up to index 5
  // (c4+300m = T0+9.5h), so prefixMax[k] = T0+11.5h for k >= 1.
  // Under consumption-window semantics (FIX-T012-1) a value whose
  // window starts after bar 1 is governed by its window maximum
  // instead (T0+9.5h below).
  const bars = hourlyBars([0, 600, 0, 0, 300, 0]);
  const lateBar1 = (bars[1] as Bar).availableAt;
  expect(lateBar1).toBe(T0 + 11.5 * HOUR);

  it("single indicator: firstDefinedAt waits for the late constituent bar", () => {
    const input = inputOf(
      [{ id: "base", timeframe: "1H", bars }],
      [
        {
          id: "sma3",
          kind: "SMA",
          input: { type: "field", seriesId: "base", field: "close" },
          period: 3,
        },
      ],
      ["sma3"],
      bars,
    );
    const report = analyzeWarmup(input);
    const r = resultOf(report, "sma3");
    expect(r.firstDefinedIndex).toBe(2);
    // Literal rule would report bars[2].availableAt = T0+2.5h, before
    // bar 1 (a constituent of the SMA3 window) is visible at T0+11.5h.
    expect((bars[2] as Bar).availableAt).toBe(T0 + 2.5 * HOUR);
    expect(r.firstDefinedAt).toBe(lateBar1);
    expect(r.firstUsableAt).toBe(lateBar1);
    expect(report.strategyEffectiveAt).toBe(lateBar1);
    // First base bar closing at/after T0+11.5h is index 11 — beyond
    // this 6-bar series, so no signal bar exists.
    expect(report.status).toBe("NO_EXECUTABLE_BAR");
    expectOracleParity(input);
  });

  it("single indicator: larger minHistoryBars slides the window past the late bar", () => {
    // FIX-T012-1: the SMA3 value at usableIndex 4 consumes bars
    // 2..4 and at usableIndex 5 consumes bars 3..5; neither window
    // contains the late bar 1, so the usable time is the window
    // maximum T0+9.5h (bar 4), not the prefix maximum T0+11.5h.
    // (ADR-001 expected lateBar1 here; that expectation is the
    // overreach T012 corrected. The no-lookahead direction is
    // unchanged: the usable time is still at/after every consumed
    // bar's availableAt.)
    const mk = (minHistoryBars: number): WarmupInput =>
      inputOf(
        [{ id: "base", timeframe: "1H", bars }],
        [
          {
            id: "sma3",
            kind: "SMA",
            input: { type: "field", seriesId: "base", field: "close" },
            period: 3,
            minHistoryBars,
          },
        ],
        ["sma3"],
        bars,
      );
    const windowMaxAt4 = T0 + 9.5 * HOUR; // bar 4 (close T0+4.5h + 300m)
    expect((bars[4] as Bar).availableAt).toBe(windowMaxAt4);
    const r5 = resultOf(analyzeWarmup(mk(5)), "sma3");
    expect(r5.usableIndex).toBe(4);
    expect(r5.firstUsableAt).toBe(windowMaxAt4); // window bars 2..4
    expect(r5.firstUsableAt as number).toBeLessThan(lateBar1);
    const r6 = resultOf(analyzeWarmup(mk(6)), "sma3");
    expect(r6.usableIndex).toBe(5);
    expect(r6.firstUsableAt).toBe(windowMaxAt4); // window bars 3..5
    // Without minHistoryBars the usable value is at index 2 and
    // its window 0..2 still contains the late bar.
    const r3 = resultOf(analyzeWarmup(mk(3)), "sma3");
    expect(r3.usableIndex).toBe(2);
    expect(r3.firstUsableAt).toBe(lateBar1);
    expectOracleParity(mk(3));
    expectOracleParity(mk(5));
    expectOracleParity(mk(6));
  });

  it("chained indicator: availability follows the root-series prefix", () => {
    const input = inputOf(
      [{ id: "base", timeframe: "1H", bars }],
      [
        {
          id: "sma2",
          kind: "SMA",
          input: { type: "field", seriesId: "base", field: "close" },
          period: 2,
        },
        {
          id: "sma2of2",
          kind: "SMA",
          input: { type: "indicator", nodeId: "sma2" },
          period: 2,
        },
      ],
      ["sma2of2"],
      bars,
    );
    const report = analyzeWarmup(input);
    const inner = resultOf(report, "sma2");
    expect(inner.firstDefinedIndex).toBe(1);
    expect(inner.firstDefinedAt).toBe(lateBar1); // prefixMax[1]
    const outer = resultOf(report, "sma2of2");
    // Chain first defines at root index 2, consuming root bars 0..2.
    expect(outer.firstDefinedIndex).toBe(2);
    expect(outer.firstDefinedAt).toBe(lateBar1); // prefixMax[2], not bars[2].availableAt
    expect(outer.firstUsableAt).toBe(lateBar1);
    expect(report.strategyEffectiveAt).toBe(lateBar1);
    expectOracleParity(input);
  });

  it("WM-D-style mixed delay: late daily bar postpones the base signal", () => {
    // 48 hourly base bars, all available at close. Daily series:
    // d0 available at T0+40h (very late), d1 at T0+31h, d2 at T0+55h.
    // Daily SMA2 first defines at daily index 1, consuming d0..d1, so
    // its usable time is max(40h, 31h) = T0+40h. The literal rule
    // would use d1's T0+31h and signal 9 base bars too early.
    const baseBars = hourlyBars(Array.from({ length: 48 }, () => 0));
    const dailyBars: Bar[] = [
      { openAt: T0, closeAt: T0 + 6.5 * HOUR, availableAt: T0 + 40 * HOUR, close: 10 },
      {
        openAt: T0 + 24 * HOUR,
        closeAt: T0 + 30.5 * HOUR,
        availableAt: T0 + 31 * HOUR,
        close: 11,
      },
      {
        openAt: T0 + 48 * HOUR,
        closeAt: T0 + 54.5 * HOUR,
        availableAt: T0 + 55 * HOUR,
        close: 12,
      },
    ];
    const mk = (d0avail: number): WarmupInput => {
      const daily = dailyBars.map((b, i) => (i === 0 ? { ...b, availableAt: d0avail } : b));
      return inputOf(
        [
          { id: "base", timeframe: "1H", bars: baseBars },
          { id: "daily", timeframe: "1D", bars: daily },
        ],
        [
          {
            id: "dsma2",
            kind: "SMA",
            input: { type: "field", seriesId: "daily", field: "close" },
            period: 2,
          },
        ],
        ["dsma2"],
        baseBars,
      );
    };

    const report = analyzeWarmup(mk(T0 + 40 * HOUR));
    const r = resultOf(report, "dsma2");
    expect(r.firstDefinedIndex).toBe(1);
    expect(r.firstUsableAt).toBe(T0 + 40 * HOUR);
    expect(report.strategyEffectiveAt).toBe(T0 + 40 * HOUR);
    // Base bar i closes at T0+(i+0.5)h; first close >= T0+40h is i=40
    // (close T0+40.5h); i=39 closes at T0+39.5h < T0+40h.
    expect(report.firstSignalBar).toEqual({ index: 40, closeAt: T0 + 40.5 * HOUR });
    expect(report.firstExecutableBar).toEqual({ index: 41, openAt: T0 + 41 * HOUR });
    expect(report.status).toBe("READY");
    expectOracleParity(mk(T0 + 40 * HOUR));

    // WM-D15 flavour: d0 delayed a further 15 minutes past the base
    // bar close at T0+40.5h costs exactly one more base bar.
    const delayed = analyzeWarmup(mk(T0 + 40 * HOUR + 45 * MIN));
    expect(delayed.strategyEffectiveAt).toBe(T0 + 40 * HOUR + 45 * MIN);
    expect(delayed.firstSignalBar).toEqual({ index: 41, closeAt: T0 + 41.5 * HOUR });
    expect(delayed.warmupLostBars).toBe(report.warmupLostBars + 1);
    expectOracleParity(mk(T0 + 40 * HOUR + 45 * MIN));
  });

  it("monotonic availableAt: window maximum equals the literal bar time", () => {
    const mono = hourlyBars([0, 0, 0, 0, 0, 0]);
    const input = inputOf(
      [{ id: "base", timeframe: "1H", bars: mono }],
      [
        {
          id: "sma3",
          kind: "SMA",
          input: { type: "field", seriesId: "base", field: "close" },
          period: 3,
          minHistoryBars: 5,
        },
      ],
      ["sma3"],
      mono,
    );
    const r = resultOf(analyzeWarmup(input), "sma3");
    expect(r.firstDefinedAt).toBe((mono[2] as Bar).availableAt);
    expect(r.firstUsableAt).toBe((mono[4] as Bar).availableAt);
    expectOracleParity(input);
  });
});
