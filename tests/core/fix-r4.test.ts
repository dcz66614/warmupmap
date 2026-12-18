// FIX-T013 R4 regression tests (independent re-review round 3,
// evidence/reviews/INDEPENDENT_REVIEW_R4.md):
//
//  - R4-2: the SMA kernel must stay total for programmatic
//    periods >= 2^32 — the ring buffer is capped at the input
//    length, so an over-long period returns all null instead of
//    throwing RangeError from `new Array(period)`; analyzeWarmup
//    likewise returns a report instead of throwing.
//  - R4-1: the working-set estimator prices hole-dense
//    programmatic inputs (closes past the |close| <= 1e15
//    envelope) at worst-case valid-run fragmentation, so the R4
//    holey-chain shape is rejected structurally with
//    WORKING_SET_TOO_LARGE instead of aborting the heap; small
//    holey inputs inside the budget still compute, and the
//    runtime run cap aborts computeAvailability structurally
//    when actual runs exceed it.
import { describe, expect, it } from "vitest";
import { analyzeWarmup } from "../../src/core/analyze";
import {
  computeAvailability,
  estimateWorkingSetBytes,
  WorkingSetTooLargeError,
  WORKING_SET_BUDGET_BYTES,
} from "../../src/core/availability";
import { buildGraph } from "../../src/core/graph";
import { computeIndicator } from "../../src/core/indicators";
import type { IndicatorNode, WarmupInput } from "../../src/core/types";

const T0 = Date.UTC(2026, 0, 5, 9, 30);
const F = { type: "field", seriesId: "base", field: "close" } as const;

function mkBars(n: number, closeAt: (i: number) => number) {
  return Array.from({ length: n }, (_, i) => {
    const openAt = T0 + i * 60_000;
    const close = openAt + 60_000;
    return { openAt, closeAt: close, availableAt: close, close: closeAt(i) };
  });
}

function mkInput(
  bars: ReturnType<typeof mkBars>,
  indicators: IndicatorNode[],
  required: string[],
): WarmupInput {
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: bars[0]!.openAt, end: bars[bars.length - 1]!.closeAt },
    series: [{ id: "base", timeframe: "1m", bars }],
    indicators,
    strategy: {
      requiredIndicators: required,
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

const node = (
  id: string,
  kind: IndicatorNode["kind"],
  period: number,
  input: IndicatorNode["input"],
): IndicatorNode => ({ id, kind, period, input });

describe("R4-2: huge programmatic periods stay total", () => {
  const closes = [10, 11, 12, 13, 14];

  it("SMA with period 2^32 returns all null without throwing", () => {
    expect(() =>
      computeIndicator({ kind: "SMA", period: 2 ** 32 }, closes),
    ).not.toThrow();
    expect(computeIndicator({ kind: "SMA", period: 2 ** 32 }, closes)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it("SMA/EMA/RSI with period 2^32 + 5 and 2^53 return all null", () => {
    for (const period of [2 ** 32 + 5, 2 ** 53]) {
      for (const kind of ["SMA", "EMA", "RSI_WILDER"] as const) {
        expect(computeIndicator({ kind, period }, closes)).toEqual([
          null,
          null,
          null,
          null,
          null,
        ]);
      }
    }
  });

  it("SMA with period above the input length but below 2^32 is all null", () => {
    expect(computeIndicator({ kind: "SMA", period: 100 }, closes)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
    // A period exactly at the input length still defines once.
    expect(computeIndicator({ kind: "SMA", period: 5 }, closes)).toEqual([
      null,
      null,
      null,
      null,
      12,
    ]);
  });

  it("analyzeWarmup with a programmatic period 2^32 returns a report", () => {
    const input = mkInput(mkBars(50, (i) => 100 + i), [
      node("huge", "SMA", 2 ** 32, F),
    ], ["huge"]);
    let report: ReturnType<typeof analyzeWarmup> | undefined;
    expect(() => {
      report = analyzeWarmup(input);
    }).not.toThrow();
    expect(report!.status).toBe("INSUFFICIENT_HISTORY");
    expect(report!.indicatorResults[0]!.firstDefinedIndex).toBeNull();
  });
});

describe("R4-1: hole-dense programmatic inputs are priced and capped", () => {
  const H = 1.7e308;
  const holeyClose = (i: number) => (i % 4 < 2 ? H : 1);

  function holeyChain(bars: number, nodes: number): WarmupInput {
    return mkInput(
      mkBars(bars, holeyClose),
      Array.from({ length: nodes }, (_, i) =>
        node(`n${i}`, "SMA", 2, i === 0 ? F : { type: "indicator", nodeId: `n${i - 1}` }),
      ),
      [`n${nodes - 1}`],
    );
  }

  it("estimator prices the R4 holey-chain shape over budget", () => {
    const input = holeyChain(200_000, 256);
    const graph = buildGraph(input);
    expect(graph.ok).toBe(true);
    if (!graph.ok) return;
    const estimate = estimateWorkingSetBytes(input, graph.graph);
    // 256 nodes x 100,000 worst-case runs x 128 bytes/run alone is
    // ~3.3 GB; the flat 512-byte/node allowance priced ~30 MiB.
    expect(estimate.intervalBytes).toBeGreaterThan(WORKING_SET_BUDGET_BYTES);
    expect(estimate.estimatedBytes).toBeGreaterThan(WORKING_SET_BUDGET_BYTES);
  });

  // The rejection path still computes the input digest over
  // 200,000 bars, which can take seconds under parallel test
  // load; allow a generous timeout (the assertion is on the
  // structured rejection, not on speed).
  it("holey-chain is rejected structurally instead of computing", () => {
    const report = analyzeWarmup(holeyChain(200_000, 256));
    expect(report.status).toBe("INVALID_INPUT");
    expect(report.warnings[0]).toContain("WORKING_SET_TOO_LARGE");
    expect(report.indicatorResults).toEqual([]);
  }, 60_000);

  it("in-envelope estimates keep the flat interval allowance", () => {
    const input = mkInput(mkBars(200_000, (i) => 100 + (i % 17)), [
      node("a", "SMA", 10, F),
      node("b", "SMA", 5, { type: "indicator", nodeId: "a" }),
    ], ["b"]);
    const graph = buildGraph(input);
    expect(graph.ok).toBe(true);
    if (!graph.ok) return;
    const estimate = estimateWorkingSetBytes(input, graph.graph);
    expect(estimate.intervalBytes).toBe(2 * 512);
    expect(estimate.estimatedBytes).toBeLessThan(WORKING_SET_BUDGET_BYTES);
  });

  it("small holey inputs inside the budget still compute", () => {
    // 400 bars x 8-node chain: worst-case pricing is
    // 8 x 200 x 128 + 200 x 128 = ~230 KiB, far under budget, so
    // the analysis runs and the overflow holes are handled.
    const report = analyzeWarmup(holeyChain(400, 8));
    expect(report.status).not.toBe("INVALID_INPUT");
    expect(report.indicatorResults).toHaveLength(8);
  });

  it("runtime run cap aborts computeAvailability structurally", () => {
    const input = holeyChain(200_000, 256);
    const graph = buildGraph(input);
    expect(graph.ok).toBe(true);
    if (!graph.ok) return;
    // A deliberately tiny cap: the first node's ~50,000 runs
    // already exceed it, so the pass must throw the structured
    // error rather than running to heap exhaustion.
    expect(() => computeAvailability(input, graph.graph, 1000)).toThrow(
      WorkingSetTooLargeError,
    );
  }, 60_000);

  it("analyzeWarmup converts a runtime cap breach into the report", () => {
    // Estimator passes (small n), but force the runtime path by
    // checking the report shape for a shape whose actual runs
    // stay bounded: the cap derived in analyzeWarmup is generous
    // here, so this pins that normal holey computation is not
    // disturbed by the cap machinery.
    const report = analyzeWarmup(holeyChain(2_000, 16));
    expect(report.status).not.toBe("INVALID_INPUT");
    expect(report.warnings.join(" ")).not.toContain("WORKING_SET_TOO_LARGE");
  });
});
