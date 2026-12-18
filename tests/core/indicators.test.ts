// Production indicator kernel tests (P051-T005).
//
// Three layers of evidence:
//   1. Hand-derived literals from evidence/tests/ORACLE_EXPECTED.md
//      section 2-3 (SMA5 / EMA5 / RSI5 tables, WM-E chain) asserted
//      against the production kernel directly.
//   2. Boundary behaviour: empty, all-invalid, constant, monotone,
//      negative, period 1, period longer than the data, sparse
//      (interior-null) inputs, invalid periods, non-finite entries.
//   3. Randomized parity against the independent Oracle
//      (tests/oracle/oracle.ts, imported for comparison only — no
//      Oracle code is copied into production): fixed-seed random
//      series and two-stage chains compared value by value.
//
// Parity tolerance: values agree when |a-b| <= 1e-9 * max(1, |a|, |b|)
// (mixed absolute/relative 1e-9). The null pattern — which indices
// are defined — is compared EXACTLY with no tolerance: an index
// error must never be masked by the value tolerance
// (IMPLEMENTATION_PLAN P051-T005 failure fallback).

import { describe, expect, it } from "vitest";
import {
  computeIndicator,
  findFirstDefinedIndex,
  firstDefinedIndex,
  firstValidIndex,
  formulaRequiredBars,
  type IndicatorInputValue,
  type IndicatorSeries,
} from "../../src/core/indicators";
import type { IndicatorKind } from "../../src/core/types";
import { SMALL_PRICES } from "../fixtures/generate";
import { oracleEMA, oracleRSI, oracleSMA, type OracleValue } from "../oracle/oracle";

const KINDS: IndicatorKind[] = ["SMA", "EMA", "RSI_WILDER"];

function node(kind: IndicatorKind, period: number): { kind: IndicatorKind; period: number } {
  return { kind, period };
}

function oracleCompute(
  kind: IndicatorKind,
  values: readonly OracleValue[],
  period: number,
): OracleValue[] {
  if (kind === "SMA") return oracleSMA(values, period);
  if (kind === "EMA") return oracleEMA(values, period);
  return oracleRSI(values, period);
}

/** Mixed 1e-9 tolerance for VALUES only; nulls are compared exactly. */
function valuesClose(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

type ParityStats = {
  groups: number;
  comparisons: number;
  definedComparisons: number;
  maxAbsErr: number;
  maxRelErr: number;
};

const parityStats: ParityStats = {
  groups: 0,
  comparisons: 0,
  definedComparisons: 0,
  maxAbsErr: 0,
  maxRelErr: 0,
};

/**
 * Exact null-pattern equality + tolerant value equality, with stats.
 * Mismatches are collected in a plain loop and asserted once per
 * group (per-element expect() calls would dominate the runtime);
 * the failure message still names the first offending index.
 */
function expectParity(actual: IndicatorSeries, expected: readonly OracleValue[], label: string): void {
  expect(actual.length, `${label}: length`).toBe(expected.length);
  parityStats.groups += 1;
  let firstMismatch = "";
  for (let i = 0; i < expected.length; i += 1) {
    parityStats.comparisons += 1;
    const a = actual[i] as number | null;
    const e = expected[i] as number | null;
    if (e === null) {
      if (a !== null && firstMismatch === "") {
        firstMismatch = `index ${i}: expected undefined, got ${a}`;
      }
    } else if (a === null) {
      if (firstMismatch === "") firstMismatch = `index ${i}: expected ${e}, got undefined`;
    } else {
      parityStats.definedComparisons += 1;
      const absErr = Math.abs(a - e);
      const relErr = absErr / Math.max(1, Math.abs(a), Math.abs(e));
      if (absErr > parityStats.maxAbsErr) parityStats.maxAbsErr = absErr;
      if (relErr > parityStats.maxRelErr) parityStats.maxRelErr = relErr;
      if (!valuesClose(a, e) && firstMismatch === "") {
        firstMismatch = `index ${i}: ${a} vs oracle ${e}`;
      }
    }
  }
  expect(firstMismatch, label).toBe("");
}

/** Literal series check (hand truths); nulls exact, values to 1e-9. */
function expectSeries(actual: IndicatorSeries, expected: Array<number | null>): void {
  expect(actual.length).toBe(expected.length);
  expected.forEach((e, i) => {
    if (e === null) expect(actual[i], `index ${i}`).toBeNull();
    else expect(actual[i], `index ${i}`).toBeCloseTo(e, 9);
  });
}

// ---------------------------------------------------------------------------
// Hand-derived truths (ORACLE_EXPECTED.md section 2)
// SMALL_PRICES = [10,12,11,13,12,14,13,15,14,16,15,17,16,19,17]
// ---------------------------------------------------------------------------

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
  2400 / 37,
  7300 / 99,
  58400 / 917,
  179300 / 2459,
  1434400 / 22797,
  4431300 / 61219,
  35450400 / 567877,
  258989100 / 3443383,
  517978200 / 8839891,
];

describe("MATH-01 SMA complete window (production)", () => {
  it("SMA5 on the small sequence matches the hand table, first defined at index 4", () => {
    const out = computeIndicator(node("SMA", 5), [...SMALL_PRICES]);
    expectSeries(out, SMA5_EXPECTED);
    expect(findFirstDefinedIndex(out)).toBe(4); // p+N-1 = 0+5-1
  });

  it("leading undefined inputs shift the first defined index by p", () => {
    expectSeries(computeIndicator(node("SMA", 2), [null, null, 1, 2, 3, 4]), [
      null, null, null, 1.5, 2.5, 3.5,
    ]);
  });

  it("undefined entries count as invalid like null", () => {
    expectSeries(computeIndicator(node("SMA", 2), [undefined, 1, 2, undefined, 3]), [
      null, null, 1.5, null, 2.5,
    ]);
  });

  it("interior invalid entries are skipped; windows run over the valid subsequence", () => {
    // valid = [1,2,3] at indices 0,2,3 -> SMA2 defines at index 2 (1.5), then 2.5.
    expectSeries(computeIndicator(node("SMA", 2), [1, null, 2, 3]), [null, null, 1.5, 2.5]);
  });
});

describe("MATH-02 EMA SMA seed (production)", () => {
  it("EMA5 on the small sequence matches the hand table, seeded at index 4", () => {
    const out = computeIndicator(node("EMA", 5), [...SMALL_PRICES]);
    expectSeries(out, EMA5_EXPECTED);
    expect(findFirstDefinedIndex(out)).toBe(4);
  });

  it("EMA3 on [1,2,4,8]: seed 7/3 at index 2, then 31/6 (alpha=1/2)", () => {
    expectSeries(computeIndicator(node("EMA", 3), [1, 2, 4, 8]), [null, null, 7 / 3, 31 / 6]);
  });

  it("EMA seed uses the first N valid inputs when a prefix is undefined", () => {
    expectSeries(computeIndicator(node("EMA", 3), [null, null, 2, 4, 6, 8]), [
      null, null, null, null, 4, 6,
    ]);
  });

  it("EMA(1) is the identity on valid inputs (alpha = 1)", () => {
    expectSeries(computeIndicator(node("EMA", 1), [3, null, 7, -2]), [3, null, 7, -2]);
  });
});

describe("MATH-03 RSI-Wilder (production)", () => {
  it("RSI5 on the small sequence matches the hand table, first defined at index 5", () => {
    const out = computeIndicator(node("RSI_WILDER", 5), [...SMALL_PRICES]);
    expectSeries(out, RSI5_EXPECTED);
    expect(findFirstDefinedIndex(out)).toBe(5); // p+N = 0+5
  });

  it("constant sequence gives RSI 50 (C-RSI-CONST)", () => {
    expectSeries(computeIndicator(node("RSI_WILDER", 3), [7, 7, 7, 7, 7, 7]), [
      null, null, null, 50, 50, 50,
    ]);
  });

  it("strictly increasing gives 100; strictly decreasing gives 0", () => {
    expectSeries(computeIndicator(node("RSI_WILDER", 2), [1, 2, 3, 4, 5]), [
      null, null, 100, 100, 100,
    ]);
    expectSeries(computeIndicator(node("RSI_WILDER", 2), [5, 4, 3, 2, 1]), [
      null, null, 0, 0, 0,
    ]);
  });

  it("RSI(1) on [5,7,6] is 100 then 0; a flat step gives 50", () => {
    expectSeries(computeIndicator(node("RSI_WILDER", 1), [5, 7, 6]), [null, 100, 0]);
    expectSeries(computeIndicator(node("RSI_WILDER", 1), [5, 5, 9]), [null, 50, 100]);
  });

  it("RSI changes skip invalid entries (changes between consecutive valid inputs)", () => {
    // valid = [10,12,11] -> changes +2,-1 -> RSI(2): avgGain=1, avgLoss=0.5, RS=2 -> 200/3.
    const out = computeIndicator(node("RSI_WILDER", 2), [10, null, 12, 11]);
    expectSeries(out, [null, null, null, 200 / 3]);
  });
});

describe("MATH-04 SMA20 -> SMA10 chain (WM-E, production)", () => {
  const oneToForty = Array.from({ length: 40 }, (_, i) => i + 1);

  it("chain first defined at original index 28 (29th raw input) with value 15", () => {
    const sma20 = computeIndicator(node("SMA", 20), oneToForty);
    expect(sma20[19]).toBeCloseTo(10.5, 12);
    expect(sma20[28]).toBeCloseTo(19.5, 12);
    const chain = computeIndicator(node("SMA", 10), sma20);
    expect(chain[27]).toBeNull();
    expect(findFirstDefinedIndex(chain)).toBe(28);
    expect(chain[28]).toBeCloseTo(15, 12); // mean(10.5, 11.5, ..., 19.5)
    expect(chain[29]).toBeCloseTo(16, 12); // mean(11.5, ..., 20.5)
  });

  it("an undefined prefix of 3 shifts the chain first-defined index to 31", () => {
    const shifted: IndicatorInputValue[] = [null, null, null, ...oneToForty];
    const chain = computeIndicator(
      node("SMA", 10),
      computeIndicator(node("SMA", 20), shifted),
    );
    expect(findFirstDefinedIndex(chain)).toBe(31);
    expect(chain[31]).toBeCloseTo(15, 12);
  });

  it("EMA and RSI chains propagate first-defined indices by their own offsets", () => {
    // SMA5 defines at 4; EMA5 on it defines at 4+5-1 = 8; RSI5 on SMA5 at 4+5 = 9.
    const base = computeIndicator(node("SMA", 5), [...SMALL_PRICES]);
    expect(findFirstDefinedIndex(computeIndicator(node("EMA", 5), base))).toBe(8);
    expect(findFirstDefinedIndex(computeIndicator(node("RSI_WILDER", 5), base))).toBe(9);
  });
});

describe("firstDefinedIndex / formulaRequiredBars (T006 contract)", () => {
  it("closed form: p+N-1 for SMA/EMA, p+N for RSI_WILDER", () => {
    expect(firstDefinedIndex(node("SMA", 20), 0)).toBe(19);
    expect(firstDefinedIndex(node("SMA", 10), 19)).toBe(28); // WM-E propagation
    expect(firstDefinedIndex(node("EMA", 100), 0)).toBe(99);
    expect(firstDefinedIndex(node("RSI_WILDER", 14), 0)).toBe(14);
    expect(firstDefinedIndex(node("RSI_WILDER", 5), 3)).toBe(8);
    expect(firstDefinedIndex(node("SMA", 1), 7)).toBe(7);
  });

  it("no valid input or invalid period -> null", () => {
    expect(firstDefinedIndex(node("SMA", 5), null)).toBeNull();
    expect(firstDefinedIndex(node("SMA", 0), 0)).toBeNull();
    expect(firstDefinedIndex(node("EMA", -2), 0)).toBeNull();
  });

  it("formula requirement is N valid inputs, N+1 prices for RSI", () => {
    expect(formulaRequiredBars("SMA", 14)).toBe(14);
    expect(formulaRequiredBars("EMA", 14)).toBe(14);
    expect(formulaRequiredBars("RSI_WILDER", 14)).toBe(15);
    expect(formulaRequiredBars("SMA", 0)).toBe(0);
  });

  it("firstValidIndex finds p; null when nothing is valid", () => {
    expect(firstValidIndex([null, undefined, 4, 5])).toBe(2);
    expect(firstValidIndex([null, null])).toBeNull();
    expect(firstValidIndex([])).toBeNull();
  });

  it("closed form agrees with the computed series on contiguous inputs", () => {
    for (const kind of KINDS) {
      for (const period of [1, 2, 5, 14]) {
        const input: IndicatorInputValue[] = [null, null, ...SMALL_PRICES];
        const out = computeIndicator(node(kind, period), input);
        expect(findFirstDefinedIndex(out), `${kind}(${period})`).toBe(
          firstDefinedIndex(node(kind, period), firstValidIndex(input)),
        );
      }
    }
  });
});

describe("boundary behaviour (production)", () => {
  it("empty input -> empty output for every kind", () => {
    for (const kind of KINDS) {
      expect(computeIndicator(node(kind, 5), [])).toEqual([]);
    }
  });

  it("all-invalid input -> all null, same length", () => {
    for (const kind of KINDS) {
      expect(computeIndicator(node(kind, 3), [null, undefined, null])).toEqual([
        null, null, null,
      ]);
    }
  });

  it("period longer than the valid count stays undefined", () => {
    expectSeries(computeIndicator(node("SMA", 5), [1, 2]), [null, null]);
    expectSeries(computeIndicator(node("EMA", 5), [1, 2, 3, 4]), [null, null, null, null]);
    // RSI(3) needs 4 prices; 3 prices give only 2 changes.
    expectSeries(computeIndicator(node("RSI_WILDER", 3), [1, 2, 3]), [null, null, null]);
    // Exactly enough: RSI(3) on 4 prices defines at index 3.
    expectSeries(computeIndicator(node("RSI_WILDER", 3), [1, 2, 3, 4]), [null, null, null, 100]);
  });

  it("period exactly equal to the valid count defines only at the last valid index", () => {
    expectSeries(computeIndicator(node("SMA", 3), [null, 3, 6, 9]), [null, null, null, 6]);
    expectSeries(computeIndicator(node("EMA", 3), [3, 6, 9]), [null, null, 6]);
  });

  it("SMA(1) is the identity on valid inputs", () => {
    expectSeries(computeIndicator(node("SMA", 1), [3, null, 7]), [3, null, 7]);
  });

  it("constant sequence: SMA/EMA equal the constant once defined", () => {
    expectSeries(computeIndicator(node("SMA", 4), [2.5, 2.5, 2.5, 2.5, 2.5]), [
      null, null, null, 2.5, 2.5,
    ]);
    expectSeries(computeIndicator(node("EMA", 4), [2.5, 2.5, 2.5, 2.5, 2.5]), [
      null, null, null, 2.5, 2.5,
    ]);
  });

  it("negative values are ordinary inputs", () => {
    expectSeries(computeIndicator(node("SMA", 2), [-5, -3, -10]), [null, -4, -6.5]);
    expectSeries(computeIndicator(node("EMA", 2), [-4, -2, -8]), [null, -3, -19 / 3]);
    // changes +2, -7: avgGain=1, avgLoss=3.5 -> RSI = 100 - 100/(1+2/7) = 200/9.
    expectSeries(computeIndicator(node("RSI_WILDER", 2), [-5, -3, -10]), [null, null, 200 / 9]);
  });

  it("invalid periods yield all null and never throw", () => {
    for (const period of [0, -3, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      for (const kind of KINDS) {
        expect(computeIndicator(node(kind, period), [1, 2, 3])).toEqual([null, null, null]);
      }
    }
  });

  it("non-finite entries are skipped as invalid (documented hardening)", () => {
    expectSeries(
      computeIndicator(node("SMA", 2), [1, Number.NaN, 3, Number.POSITIVE_INFINITY, 5]),
      [null, null, 2, null, 4],
    );
  });

  it("the input series is not mutated", () => {
    const input: IndicatorInputValue[] = [null, 1, 2, 3, 4, 5];
    const snapshot = [...input];
    computeIndicator(node("RSI_WILDER", 2), input);
    expect(input).toEqual(snapshot);
  });

  it("same input twice gives identical output (determinism)", () => {
    const input = [...SMALL_PRICES];
    for (const kind of KINDS) {
      expect(computeIndicator(node(kind, 5), input)).toEqual(
        computeIndicator(node(kind, 5), input),
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Randomized Oracle parity (fixed seeds, >= 200 groups)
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

type SeriesShape = "walk" | "uniform" | "constant" | "monotone" | "alternating";

function randomSeries(rand: () => number, shape: SeriesShape): OracleValue[] {
  const length = Math.floor(rand() * 301); // 0..300
  const leadingNulls = Math.floor(rand() * 11); // 0..10
  const sparse = rand() < 0.3;
  const values: OracleValue[] = [];
  let level = (rand() - 0.5) * 40; // start anywhere in [-20, 20)
  const drift = (rand() - 0.5) * 2;
  for (let i = 0; i < length; i += 1) {
    if (i < leadingNulls || (sparse && rand() < 0.08)) {
      values.push(null);
      continue;
    }
    switch (shape) {
      case "walk":
        level += (rand() - 0.5) * 6 + drift;
        values.push(level);
        break;
      case "uniform":
        values.push((rand() - 0.5) * 200);
        break;
      case "constant":
        values.push(17.25);
        break;
      case "monotone":
        level += rand() * 3;
        values.push(level);
        break;
      case "alternating":
        values.push(i % 2 === 0 ? level : level + 5 + rand() * 5);
        break;
    }
  }
  return values;
}

describe("randomized Oracle parity (fixed seeds)", () => {
  it("240 single-indicator groups match the Oracle value by value", () => {
    const rand = mulberry32(20261214);
    const shapes: SeriesShape[] = ["walk", "uniform", "constant", "monotone", "alternating"];
    for (let g = 0; g < 240; g += 1) {
      const kind = KINDS[g % KINDS.length] as IndicatorKind;
      const shape = shapes[g % shapes.length] as SeriesShape;
      const period = 1 + Math.floor(rand() * 30); // 1..30
      const input = randomSeries(rand, shape);
      const actual = computeIndicator(node(kind, period), input);
      const expected = oracleCompute(kind, input, period);
      expectParity(actual, expected, `single g=${g} ${kind}(${period}) ${shape}`);
    }
    // Explicit timeout (FIX-T016): 240-group sweep; the 5s
    // default is load-sensitive under parallel workers.
  }, 180_000);

  it("80 two-stage chain groups match the Oracle chained value by value", () => {
    const rand = mulberry32(987654321);
    const shapes: SeriesShape[] = ["walk", "uniform", "monotone", "alternating"];
    for (let g = 0; g < 80; g += 1) {
      const kindA = KINDS[Math.floor(rand() * KINDS.length)] as IndicatorKind;
      const kindB = KINDS[Math.floor(rand() * KINDS.length)] as IndicatorKind;
      const periodA = 1 + Math.floor(rand() * 20);
      const periodB = 1 + Math.floor(rand() * 20);
      const input = randomSeries(rand, shapes[g % shapes.length] as SeriesShape);
      const actual = computeIndicator(
        node(kindB, periodB),
        computeIndicator(node(kindA, periodA), input),
      );
      const expected = oracleCompute(kindB, oracleCompute(kindA, input, periodA), periodB);
      expectParity(actual, expected, `chain g=${g} ${kindA}(${periodA})->${kindB}(${periodB})`);
    }
    // Explicit timeout (FIX-T016): 80-group chain sweep; the 5s
    // default is load-sensitive under parallel workers.
  }, 180_000);

  it("large-period and long-series groups stay within tolerance", () => {
    const rand = mulberry32(424242);
    const long: OracleValue[] = [];
    let level = 100;
    for (let i = 0; i < 5000; i += 1) {
      level += (rand() - 0.5) * 4;
      long.push(level);
    }
    for (const kind of KINDS) {
      for (const period of [100, 250]) {
        expectParity(
          computeIndicator(node(kind, period), long),
          oracleCompute(kind, long, period),
          `long ${kind}(${period})`,
        );
      }
    }
    // Explicit timeout (FIX-T016): long-series sweep; the 5s
    // default is load-sensitive under parallel workers.
  }, 180_000);

  it("parity summary: >= 200 groups, max error within 1e-9 mixed tolerance", () => {
    // eslint-disable-next-line no-console
    console.log(
      `PARITY groups=${parityStats.groups} comparisons=${parityStats.comparisons} ` +
        `defined=${parityStats.definedComparisons} maxAbsErr=${parityStats.maxAbsErr.toExponential(3)} ` +
        `maxRelErr=${parityStats.maxRelErr.toExponential(3)}`,
    );
    expect(parityStats.groups).toBeGreaterThanOrEqual(200);
    expect(parityStats.maxRelErr).toBeLessThanOrEqual(1e-9);
  });
});
