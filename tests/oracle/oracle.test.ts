// Fixed-assertion tests for the independent Oracle (P051-T003).
//
// Every expected number below is hand-derived in
// evidence/tests/ORACLE_EXPECTED.md (section 2 for the small sequence).
// Nothing here calls production code: expectations are literals, and the
// only implementation under test is tests/oracle/oracle.ts itself.

import { describe, expect, it } from "vitest";
import { SMALL_PRICES } from "../fixtures/generate";
import {
  analyzeOracle,
  oracleEMA,
  oracleFormulaRequiredBars,
  oracleRSI,
  oracleSMA,
} from "./oracle";
import type { WarmupInput } from "../../src/core/types";

// Hand-derived for SMALL_PRICES = [10,12,11,13,12,14,13,15,14,16,15,17,16,19,17].
const SMA5_EXPECTED: Array<number | null> = [
  null, null, null, null,
  11.6, 12.4, 12.6, 13.4, 13.6, 14.4, 14.6, 15.4, 15.6, 16.6, 16.8,
];
const EMA5_EXPECTED: Array<number | null> = [
  null, null, null, null,
  11.6, 12.4, 12.6, 13.4, 13.6, 14.4, 14.6, 15.4, 15.6,
  251 / 15, // 16.7333...
  757 / 45, // 16.8222...
];
const RSI5_EXPECTED: Array<number | null> = [
  null, null, null, null, null,
  75,
  2400 / 37, // 64.864864...
  7300 / 99, // 73.737373...
  58400 / 917, // 63.685932...
  179300 / 2459, // 72.915819...
  1434400 / 22797, // 62.920559...
  4431300 / 61219, // 72.384390...
  35450400 / 567877, // 62.426194...
  258989100 / 3443383, // 75.213561...
  517978200 / 8839891, // 58.595541...
];

function expectSeries(actual: Array<number | null>, expected: Array<number | null>): void {
  expect(actual.length).toBe(expected.length);
  expected.forEach((e, i) => {
    if (e === null) expect(actual[i], `index ${i}`).toBeNull();
    else expect(actual[i], `index ${i}`).toBeCloseTo(e, 9);
  });
}

describe("MATH-01 SMA complete window", () => {
  it("SMA5 on the small sequence matches the hand table, first defined at index 4", () => {
    const out = oracleSMA([...SMALL_PRICES], 5);
    expectSeries(out, SMA5_EXPECTED);
    expect(out.findIndex((v) => v !== null)).toBe(4); // p+N-1 = 0+5-1
  });

  it("leading undefined inputs shift the first defined index by p", () => {
    // p = 2 (first valid at index 2), N = 2 -> first defined at index 3.
    expectSeries(oracleSMA([null, null, 1, 2, 3, 4], 2), [null, null, null, 1.5, 2.5, 3.5]);
  });

  it("SMA(1) is the identity on valid inputs", () => {
    expectSeries(oracleSMA([3, null, 7], 1), [3, null, 7]);
  });

  it("period longer than the valid count stays undefined; empty stays empty", () => {
    expectSeries(oracleSMA([1, 2], 5), [null, null]);
    expect(oracleSMA([], 3)).toEqual([]);
  });
});

describe("MATH-02 EMA SMA seed", () => {
  it("EMA5 on the small sequence matches the hand table, seeded at index 4", () => {
    const out = oracleEMA([...SMALL_PRICES], 5);
    expectSeries(out, EMA5_EXPECTED);
    expect(out.findIndex((v) => v !== null)).toBe(4);
  });

  it("EMA3 on [1,2,4,8]: seed 7/3 at index 2, then 31/6 (alpha=1/2)", () => {
    expectSeries(oracleEMA([1, 2, 4, 8], 3), [null, null, 7 / 3, 31 / 6]);
  });

  it("EMA seed uses the first N VALID inputs when a prefix is undefined", () => {
    // valid = [2,4,6], N=3 -> seed (2+4+6)/3 = 4 at index 4 (p+N-1 = 2+3-1).
    expectSeries(oracleEMA([null, null, 2, 4, 6, 8], 3), [null, null, null, null, 4, 6]);
  });
});

describe("MATH-03 RSI-Wilder", () => {
  it("RSI5 on the small sequence matches the hand table, first defined at index 5", () => {
    const out = oracleRSI([...SMALL_PRICES], 5);
    expectSeries(out, RSI5_EXPECTED);
    expect(out.findIndex((v) => v !== null)).toBe(5); // p+N = 0+5
  });

  it("constant sequence gives RSI 50 (oracle convention C-RSI-CONST)", () => {
    expectSeries(oracleRSI([7, 7, 7, 7, 7, 7], 3), [null, null, null, 50, 50, 50]);
  });

  it("strictly increasing gives 100; strictly decreasing gives 0", () => {
    expectSeries(oracleRSI([1, 2, 3, 4, 5], 2), [null, null, 100, 100, 100]);
    expectSeries(oracleRSI([5, 4, 3, 2, 1], 2), [null, null, 0, 0, 0]);
  });

  it("RSI(1) on [5,7,6] is 100 then 0", () => {
    expectSeries(oracleRSI([5, 7, 6], 1), [null, 100, 0]);
  });

  it("formula history requirement is N+1 prices for RSI, N otherwise", () => {
    expect(oracleFormulaRequiredBars("RSI_WILDER", 14)).toBe(15);
    expect(oracleFormulaRequiredBars("SMA", 14)).toBe(14);
    expect(oracleFormulaRequiredBars("EMA", 14)).toBe(14);
  });
});

describe("MATH-04 SMA20 -> SMA10 chain", () => {
  const oneToForty = Array.from({ length: 40 }, (_, i) => i + 1);

  it("chain first defined at index 28 (the 29th raw input) with value 15", () => {
    const sma20 = oracleSMA(oneToForty, 20);
    expect(sma20[19]).toBeCloseTo(10.5, 12); // mean(1..20)
    expect(sma20[28]).toBeCloseTo(19.5, 12); // mean(10..29)
    const chain = oracleSMA(sma20, 10);
    expect(chain.findIndex((v) => v !== null)).toBe(28);
    expect(chain[28]).toBeCloseTo(15, 12); // mean(10.5, 11.5, ..., 19.5)
    expect(chain[29]).toBeCloseTo(16, 12); // mean(11.5, ..., 20.5)
  });

  it("an undefined prefix of 3 shifts the chain first-defined index to 31", () => {
    const shifted: Array<number | null> = [null, null, null, ...oneToForty];
    const chain = oracleSMA(oracleSMA(shifted, 20), 10);
    expect(chain.findIndex((v) => v !== null)).toBe(31);
    expect(chain[31]).toBeCloseTo(15, 12);
  });
});

function barsOf(closes: number[]): WarmupInput["series"][number]["bars"] {
  return closes.map((close, i) => {
    const openAt = Date.UTC(2026, 0, 5, 9, 30) + i * 30 * 60_000;
    const closeAt = openAt + 30 * 60_000;
    return { openAt, closeAt, availableAt: closeAt, close };
  });
}

function singleSeriesInput(
  closes: number[],
  indicators: WarmupInput["indicators"],
  required: string[],
): WarmupInput {
  const bars = barsOf(closes);
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base-30m",
    evaluation: { start: (bars[0] as { openAt: number }).openAt, end: (bars[bars.length - 1] as { closeAt: number }).closeAt },
    series: [{ id: "base-30m", timeframe: "30m", bars }],
    indicators,
    strategy: {
      requiredIndicators: required,
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

describe("MATH-05 minHistoryBars separates firstDefined from firstUsable", () => {
  const closes500 = Array.from({ length: 500 }, (_, i) => 100 + (i % 13));

  it("EMA100 with minHistoryBars=400: defined at 99, usable at 399 (400th input)", () => {
    const report = analyzeOracle(
      singleSeriesInput(
        closes500,
        [
          {
            id: "ema-100",
            kind: "EMA",
            input: { type: "field", seriesId: "base-30m", field: "close" },
            period: 100,
            minHistoryBars: 400,
          },
        ],
        ["ema-100"],
      ),
    );
    const r = report.indicatorResults[0] as NonNullable<(typeof report.indicatorResults)[0]>;
    expect(r.firstDefinedIndex).toBe(99);
    expect(r.usableIndex).toBe(399);
    expect(r.requiredHistoryBars).toBe(400);
    expect(r.rootBarsToFirstDefined).toBe(100);
    expect(r.rootBarsToUsable).toBe(400);
    expect(r.stabilityPolicy).toBe("USER_DECLARED_MIN_HISTORY");
    expect(r.status).toBe("DEFINED");
    const bars = barsOf(closes500);
    expect(r.firstDefinedAt).toBe((bars[99] as { availableAt: number }).availableAt);
    expect(r.firstUsableAt).toBe((bars[399] as { availableAt: number }).availableAt);
    expect(report.firstSignalBar?.index).toBe(399);
    expect(report.firstExecutableBar?.index).toBe(400);
  });

  it("minHistoryBars beyond the data: INSUFFICIENT_HISTORY, usableIndex kept, firstUsableAt null (C-USABLE-OOR)", () => {
    const report = analyzeOracle(
      singleSeriesInput(
        closes500.slice(0, 350),
        [
          {
            id: "ema-100",
            kind: "EMA",
            input: { type: "field", seriesId: "base-30m", field: "close" },
            period: 100,
            minHistoryBars: 400,
          },
        ],
        ["ema-100"],
      ),
    );
    const r = report.indicatorResults[0] as NonNullable<(typeof report.indicatorResults)[0]>;
    expect(r.firstDefinedIndex).toBe(99);
    expect(r.usableIndex).toBe(399);
    expect(r.firstUsableAt).toBeNull();
    expect(r.status).toBe("INSUFFICIENT_HISTORY");
    expect(report.status).toBe("INSUFFICIENT_HISTORY");
    expect(report.strategyEffectiveAt).toBeNull();
    expect(report.warmupLostBars).toBe(350); // C-LOSS-NOSIGNAL
  });

  it("without minHistoryBars, usableIndex equals firstDefinedIndex (FORMULA_ONLY)", () => {
    const report = analyzeOracle(
      singleSeriesInput(
        [1, 2, 3, 4, 5, 6],
        [
          {
            id: "rsi-3",
            kind: "RSI_WILDER",
            input: { type: "field", seriesId: "base-30m", field: "close" },
            period: 3,
          },
        ],
        ["rsi-3"],
      ),
    );
    const r = report.indicatorResults[0] as NonNullable<(typeof report.indicatorResults)[0]>;
    expect(r.firstDefinedIndex).toBe(3);
    expect(r.usableIndex).toBe(3);
    expect(r.requiredHistoryBars).toBe(4);
    expect(r.stabilityPolicy).toBe("FORMULA_ONLY");
    expect(r.values[3]).toBe(100);
  });
});

describe("chain through analyzeOracle (WM-E shape)", () => {
  it("SMA10-of-SMA20 reports firstDefinedIndex 28 and rootBarsToFirstDefined 29", () => {
    const closes = Array.from({ length: 40 }, (_, i) => i + 1);
    const report = analyzeOracle(
      singleSeriesInput(
        closes,
        [
          {
            id: "sma-20",
            kind: "SMA",
            input: { type: "field", seriesId: "base-30m", field: "close" },
            period: 20,
          },
          {
            id: "sma-10-of-sma-20",
            kind: "SMA",
            input: { type: "indicator", nodeId: "sma-20" },
            period: 10,
          },
        ],
        ["sma-10-of-sma-20"],
      ),
    );
    const chain = report.indicatorResults.find((r) => r.id === "sma-10-of-sma-20") as NonNullable<
      (typeof report.indicatorResults)[0]
    >;
    expect(chain.firstDefinedIndex).toBe(28);
    expect(chain.usableIndex).toBe(28);
    expect(chain.rootBarsToFirstDefined).toBe(29);
    // C-REQHIST (FIX-T012-3): requiredHistoryBars is the
    // root-coordinate requirement, 29 root bars for this chain.
    expect(chain.requiredHistoryBars).toBe(29);
    expect(chain.values[28]).toBeCloseTo(15, 12);
    expect(report.firstSignalBar?.index).toBe(28);
    expect(report.firstExecutableBar?.index).toBe(29);
    expect(report.warmupLostBars).toBe(28);
    expect(report.totalEvaluationBars).toBe(40);
  });
});
