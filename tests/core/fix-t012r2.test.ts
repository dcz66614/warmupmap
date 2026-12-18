// FIX-T012-R2 (N8 memory structure) regression tests.
//
// The fix replaced three mechanisms without changing semantics:
// valid-index arrays -> interval run lists with iterative depStart
// walks, layer-order computation -> release-aware DFS scheduling,
// masked effective copies -> zero-copy masked views (plus streaming
// kernels in indicators.ts). These tests pin the equivalence:
//
//  - a brute-force reimplementation of the pre-fix availability
//    algorithm (materialized validIndices, depStart closure chains,
//    masked effective copies) must agree field-for-field with
//    analyzeWarmup on randomized holey inputs (programmatic
//    overflow holes, late bars, binding minHistoryBars);
//  - the DFS schedule interleaves layered parents with their
//    children and computes comb side leaves before the chain
//    descends, and the simulated live-array peak stays in single
//    digits for every adversarial shape;
//  - the working-set budget rejects an over-budget programmatic
//    shape with WORKING_SET_TOO_LARGE instead of computing;
//  - shared-parent results equal duplicated-parent results;
//  - BOM-prefixed JSON imports (R3-P3-6);
//  - the R3-P3-3 window case: firstDefinedAt later than
//    firstUsableAt when a late early bar leaves the usable window.
import { describe, expect, it } from "vitest";
import { analyzeWarmup } from "../../src/core/analyze";
import {
  computeSchedule,
  estimateWorkingSetBytes,
  WORKING_SET_BUDGET_BYTES,
} from "../../src/core/availability";
import { buildGraph } from "../../src/core/graph";
import { computeIndicator, findFirstDefinedIndex } from "../../src/core/indicators";
import type { IndicatorNode, WarmupInput } from "../../src/core/types";
import { parseInputJson } from "../../src/io/json";

const T0 = Date.UTC(2026, 0, 5, 9, 30);
const F = { type: "field", seriesId: "base", field: "close" } as const;

function mkBars(n: number, closeAt: (i: number) => number, lateAt?: (i: number) => number) {
  return Array.from({ length: n }, (_, i) => {
    const openAt = T0 + i * 60_000;
    const close = openAt + 60_000;
    return {
      openAt,
      closeAt: close,
      availableAt: close + (lateAt ? lateAt(i) : 0),
      close: closeAt(i),
    };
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
  mh?: number,
): IndicatorNode => ({ id, kind, period, input, ...(mh !== undefined ? { minHistoryBars: mh } : {}) });

// ---------------------------------------------------------------------------
// Brute-force pre-fix availability (materialized validIndices, depStart
// closure chains, masked effective copies). Independent of the new
// interval/DFS implementation except for the shared kernel, whose
// streaming form is pinned bit-identical by the Oracle parity suite.
// ---------------------------------------------------------------------------

type BruteResult = {
  firstDefinedIndex: number | null;
  usableIndex: number | null;
  firstDefinedAt: number | null;
  firstUsableAt: number | null;
  requiredHistoryBars: number;
  status: string;
};

function bruteAvailability(input: WarmupInput): Map<string, BruteResult> {
  const root = input.series[0]!;
  const closes = root.bars.map((b) => b.close);
  const avails = root.bars.map((b) => b.availableAt);
  const barCount = root.bars.length;
  const rangeMax = (l: number, r: number): number => {
    let best = Number.NEGATIVE_INFINITY;
    for (let i = l; i <= r; i += 1) best = Math.max(best, avails[i] as number);
    return best;
  };
  const validIndicesOf = (values: readonly (number | null)[]): number[] => {
    const out: number[] = [];
    values.forEach((v, i) => {
      if (typeof v === "number" && Number.isFinite(v)) out.push(i);
    });
    return out;
  };
  const posOf = (valid: readonly number[], k: number): number => valid.indexOf(k);
  type DepFn = (k: number) => number;
  const makeDepStart = (
    kind: IndicatorNode["kind"],
    period: number,
    valid: readonly number[],
    parentDep: DepFn | undefined,
  ): DepFn => (k) => {
    const j = posOf(valid, k);
    if (j < 0) return k;
    let start: number;
    if (kind === "SMA") start = valid[j - period + 1] as number;
    else if (period === 1) start = kind === "EMA" ? k : (valid[j - 1] as number);
    else start = valid[0] as number;
    return parentDep === undefined ? start : parentDep(start);
  };

  type Work = {
    fullValues: (number | null)[];
    stableValues: (number | null)[];
    effectiveValues: (number | null)[];
    effectiveEqualsFull: boolean;
    depStartFull: DepFn;
    depStartStable: DepFn;
    closedFdi: number;
    stableClosedUsable: number;
  };
  const work = new Map<string, Work>();
  const out = new Map<string, BruteResult>();

  for (const n of input.indicators) {
    const parentId = n.input.type === "indicator" ? n.input.nodeId : null;
    const parent = parentId !== null ? work.get(parentId) : undefined;
    const offset = n.kind === "RSI_WILDER" ? n.period : n.period - 1;
    const fullInput: readonly (number | null)[] = parent === undefined ? closes : parent.fullValues;
    const fullValues = computeIndicator(n, fullInput);
    const fdi = findFirstDefinedIndex(fullValues);
    const stableValues =
      parent === undefined || parent.effectiveEqualsFull
        ? fullValues
        : computeIndicator(n, parent.effectiveValues);
    const stableFdi = findFirstDefinedIndex(stableValues);
    const fullValid = validIndicesOf(fullInput);
    const closedFdi = (parent === undefined ? (fullValid[0] ?? 0) : parent.closedFdi) + offset;
    const stableClosedFdi = parent === undefined ? closedFdi : parent.stableClosedUsable + offset;
    const stableClosedUsable = Math.max(
      stableClosedFdi,
      n.minHistoryBars !== undefined ? n.minHistoryBars - 1 : Number.NEGATIVE_INFINITY,
    );
    const depStartFull = makeDepStart(n.kind, n.period, fullValid, parent?.depStartFull);
    const stableValid =
      parent === undefined || parent.effectiveEqualsFull
        ? fullValid
        : validIndicesOf(parent.effectiveValues);
    const depStartStable = makeDepStart(n.kind, n.period, stableValid, parent?.depStartStable);

    let usableIndex: number | null = null;
    let firstDefinedAt: number | null = null;
    let firstUsableAt: number | null = null;
    let status = "INSUFFICIENT_HISTORY";
    if (fdi !== null) {
      firstDefinedAt = rangeMax(depStartFull(fdi), fdi);
      const candidate = Math.max(
        stableFdi ?? stableClosedFdi,
        n.minHistoryBars !== undefined ? n.minHistoryBars - 1 : Number.NEGATIVE_INFINITY,
      );
      let found: number | null = null;
      for (let k = Math.max(candidate, 0); k < barCount; k += 1) {
        if (stableValues[k] !== null) {
          found = k;
          break;
        }
      }
      if (found !== null) {
        usableIndex = found;
        firstUsableAt = rangeMax(depStartStable(found), found);
        status = "DEFINED";
      } else {
        usableIndex = candidate;
      }
    }
    const requiredHistoryBars =
      status === "DEFINED" && usableIndex !== null
        ? usableIndex + 1
        : Math.max(stableClosedUsable + 1, barCount + 1);
    out.set(n.id, {
      firstDefinedIndex: fdi,
      usableIndex,
      firstDefinedAt,
      firstUsableAt,
      requiredHistoryBars,
      status,
    });

    let effectiveValues: (number | null)[];
    let effectiveEqualsFull: boolean;
    if (status !== "DEFINED" || usableIndex === null) {
      effectiveValues = new Array<number | null>(barCount).fill(null);
      effectiveEqualsFull = false;
    } else if (usableIndex === stableFdi) {
      effectiveValues = stableValues;
      effectiveEqualsFull = stableValues === fullValues;
    } else {
      effectiveValues = stableValues.map((v, i) => (i < (usableIndex as number) ? null : v));
      effectiveEqualsFull = false;
    }
    work.set(n.id, {
      fullValues,
      stableValues,
      effectiveValues,
      effectiveEqualsFull,
      depStartFull,
      depStartStable,
      closedFdi,
      stableClosedUsable,
    });
  }
  return out;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("FIX-T012-R2 interval/DFS availability equals brute-force pre-fix algorithm", () => {
  it("randomized holey inputs: every report field matches", () => {
    const closePool = [100, 101, 99, 100.5, 0, -3, 1e15, -1e15, 8e307, 1.7e308, -1.7e308, 5e307];
    const kinds: IndicatorNode["kind"][] = ["SMA", "EMA", "RSI_WILDER"];
    let casesWithHoles = 0;
    for (let seed = 1; seed <= 160; seed += 1) {
      const rng = mulberry32(seed * 7919);
      const nBars = 40 + Math.floor(rng() * 41);
      const bars = mkBars(
        nBars,
        () => closePool[Math.floor(rng() * closePool.length)] as number,
        () => (rng() < 0.15 ? Math.floor(rng() * 10 * 86_400_000) : 0),
      );
      const nNodes = 1 + Math.floor(rng() * 7);
      const indicators: IndicatorNode[] = [];
      for (let i = 0; i < nNodes; i += 1) {
        const useParent = i > 0 && rng() < 0.6;
        const input: IndicatorNode["input"] = useParent
          ? { type: "indicator", nodeId: `n${Math.floor(rng() * i)}` }
          : F;
        const mh = rng() < 0.35 ? 1 + Math.floor(rng() * 30) : undefined;
        indicators.push(
          node(`n${i}`, kinds[Math.floor(rng() * 3)] as IndicatorNode["kind"], 1 + Math.floor(rng() * 6), input, mh),
        );
      }
      const input = mkInput(bars, indicators, [`n${nNodes - 1}`]);
      const report = analyzeWarmup(input);
      const brute = bruteAvailability(input);
      expect(report.indicatorResults.length).toBe(nNodes);
      for (const r of report.indicatorResults) {
        const b = brute.get(r.id) as BruteResult;
        expect(
          {
            firstDefinedIndex: r.firstDefinedIndex,
            usableIndex: r.usableIndex,
            firstDefinedAt: r.firstDefinedAt,
            firstUsableAt: r.firstUsableAt,
            requiredHistoryBars: r.requiredHistoryBars,
            status: r.status,
          },
          `seed ${seed} node ${r.id}`,
        ).toEqual(b);
      }
      // Track that the random suite really exercised overflow holes:
      // a DEFINED node whose usable index skipped past its candidate
      // or an INSUFFICIENT node that still defined.
      if (
        report.indicatorResults.some(
          (r) => r.status === "INSUFFICIENT_HISTORY" && r.firstDefinedIndex !== null,
        )
      ) {
        casesWithHoles += 1;
      }
    }
    expect(casesWithHoles).toBeGreaterThan(0);
  });

  it("R3-P3-3 window case: late bar0 makes firstDefinedAt later than firstUsableAt", () => {
    const bars = mkBars(20, (i) => 100 + i, (i) => (i === 0 ? 10 * 86_400_000 : 0));
    const input = mkInput(bars, [node("s", "SMA", 5, F, 12)], ["s"]);
    const report = analyzeWarmup(input);
    const r = report.indicatorResults[0]!;
    expect(r.firstDefinedIndex).toBe(4);
    expect(r.usableIndex).toBe(11);
    // Defined window 0..4 still contains late bar0; usable window
    // 7..11 has slid past it.
    expect(r.firstDefinedAt).toBe(bars[0]!.availableAt);
    expect(r.firstUsableAt).toBe(bars[11]!.closeAt);
    expect(r.firstDefinedAt as number).toBeGreaterThan(r.firstUsableAt as number);
  });

  it("shared parent equals duplicated-parent graph (release correctness)", () => {
    const bars = mkBars(300, (i) => 100 + (i % 17));
    const shared: IndicatorNode[] = [node("P", "EMA", 10, F, 40)];
    for (let i = 0; i < 8; i += 1) {
      shared.push(node(`C${i}`, i % 2 ? "RSI_WILDER" : "SMA", 3 + i, { type: "indicator", nodeId: "P" }, i === 3 ? 80 : undefined));
      shared.push(node(`G${i}`, "SMA", 2, { type: "indicator", nodeId: `C${i}` }));
    }
    const dup: IndicatorNode[] = [];
    for (let i = 0; i < 8; i += 1) {
      dup.push(node(`P${i}`, "EMA", 10, F, 40));
      dup.push(node(`C${i}`, i % 2 ? "RSI_WILDER" : "SMA", 3 + i, { type: "indicator", nodeId: `P${i}` }, i === 3 ? 80 : undefined));
      dup.push(node(`G${i}`, "SMA", 2, { type: "indicator", nodeId: `C${i}` }));
    }
    const a = analyzeWarmup(mkInput(bars, shared, ["G0", "G3", "G7"]));
    const b = analyzeWarmup(mkInput(bars, dup, ["G0", "G3", "G7"]));
    expect(a.status).toBe(b.status);
    expect(a.firstSignalBar).toEqual(b.firstSignalBar);
    expect(a.warmupLostBars).toBe(b.warmupLostBars);
    for (let i = 0; i < 8; i += 1) {
      for (const id of [`C${i}`, `G${i}`]) {
        expect(a.indicatorResults.find((x) => x.id === id)).toEqual(
          b.indicatorResults.find((x) => x.id === id),
        );
      }
    }
  });
});

describe("FIX-T012-R2 release-aware schedule and working-set estimate", () => {
  const shapeInput = (indicators: IndicatorNode[], required: string[], nBars = 200_000) => {
    const bar = { openAt: T0, closeAt: T0 + 60_000, availableAt: T0 + 60_000, close: 100 };
    return mkInput(new Array(nBars).fill(bar), indicators, required);
  };

  it("layered: each parent is immediately followed by its child", () => {
    const indicators = [
      ...Array.from({ length: 128 }, (_, i) => node(`p${i}`, "SMA", 10000, F, 15000)),
      ...Array.from({ length: 128 }, (_, i) => node(`c${i}`, "SMA", 2, { type: "indicator", nodeId: `p${i}` })),
    ];
    const input = shapeInput(indicators, ["c0"]);
    const graph = buildGraph(input);
    if (!graph.ok) throw new Error("graph should build");
    const schedule = computeSchedule(graph.graph);
    const pos = new Map(schedule.map((id, i) => [id, i]));
    for (let i = 0; i < 128; i += 1) {
      expect(pos.get(`c${i}`)).toBe((pos.get(`p${i}`) as number) + 1);
    }
    const estimate = estimateWorkingSetBytes(input, graph.graph);
    expect(estimate.peakValueArrays).toBeLessThanOrEqual(6);
    expect(estimate.estimatedBytes).toBeLessThan(WORKING_SET_BUDGET_BYTES);
  });

  it("comb: side leaves compute before the chain descends; peak stays small", () => {
    const indicators = [
      ...Array.from({ length: 128 }, (_, i) =>
        node(`n${i}`, "SMA", 500, i === 0 ? F : { type: "indicator", nodeId: `n${i - 1}` }),
      ),
      ...Array.from({ length: 128 }, (_, i) => node(`L${i}`, "SMA", 2, { type: "indicator", nodeId: `n${i}` })),
    ];
    const input = shapeInput(indicators, ["L127"]);
    const graph = buildGraph(input);
    if (!graph.ok) throw new Error("graph should build");
    const schedule = computeSchedule(graph.graph);
    const pos = new Map(schedule.map((id, i) => [id, i]));
    for (let i = 0; i < 127; i += 1) {
      expect(pos.get(`L${i}`) as number).toBeLessThan(pos.get(`n${i + 1}`) as number);
    }
    const estimate = estimateWorkingSetBytes(input, graph.graph);
    expect(estimate.peakValueArrays).toBeLessThanOrEqual(8);
    expect(estimate.estimatedBytes).toBeLessThan(WORKING_SET_BUDGET_BYTES);
  });

  it("chain256mh and leaves256 estimates stay far below budget", () => {
    const chain = Array.from({ length: 256 }, (_, i) =>
      node(`n${i}`, "SMA", 100, i === 0 ? F : { type: "indicator", nodeId: `n${i - 1}` }, 100 + i * 100),
    );
    const leaves = Array.from({ length: 256 }, (_, i) => node(`n${i}`, "SMA", 10000, F));
    for (const [inds, req] of [
      [chain, ["n255"]],
      [leaves, ["n0"]],
    ] as const) {
      const input = shapeInput([...inds], [...req]);
      const graph = buildGraph(input);
      if (!graph.ok) throw new Error("graph should build");
      const estimate = estimateWorkingSetBytes(input, graph.graph);
      expect(estimate.peakValueArrays).toBeLessThanOrEqual(6);
      expect(estimate.estimatedBytes).toBeLessThan(WORKING_SET_BUDGET_BYTES / 4);
    }
  });

  it(
    "over-budget programmatic shape is rejected with WORKING_SET_TOO_LARGE",
    () => {
      // Full binary tree (2047 nodes, depth 10) over 400k bars:
      // simulated peak ~22 live arrays x 400k x 32B > 256MiB.
      const indicators: IndicatorNode[] = [node("n0", "SMA", 2, F)];
      for (let i = 1; i < 2047; i += 1) {
        indicators.push(
          node(`n${i}`, "SMA", 2, { type: "indicator", nodeId: `n${Math.floor((i - 1) / 2)}` }),
        );
      }
      const bars = mkBars(400_000, (i) => 100 + (i % 17));
      const input = mkInput(bars, indicators, ["n2046"]);
      const graph = buildGraph(input);
      if (!graph.ok) throw new Error("graph should build");
      const estimate = estimateWorkingSetBytes(input, graph.graph);
      expect(estimate.estimatedBytes).toBeGreaterThan(WORKING_SET_BUDGET_BYTES);

      const report = analyzeWarmup(input);
      expect(report.status).toBe("INVALID_INPUT");
      expect(report.indicatorResults).toEqual([]);
      expect(report.warnings).toHaveLength(1);
      expect(report.warnings[0]).toContain("WORKING_SET_TOO_LARGE");
      expect(report.warnings[0]).toContain(String(estimate.estimatedBytes));
      expect(report.warnings[0]).toContain(String(WORKING_SET_BUDGET_BYTES));
    },
    120_000,
  );
});

describe("FIX-T012-R2 P3 batch", () => {
  it("BOM-prefixed JSON imports cleanly (R3-P3-6)", () => {
    const bars = mkBars(5, (i) => 100 + i);
    const input = mkInput(bars, [node("s", "SMA", 2, F)], ["s"]);
    const raw = {
      schema: "warmupmap.spec/1",
      baseSeriesId: "base",
      evaluation: {
        start: new Date(bars[0]!.openAt).toISOString(),
        end: new Date(bars[4]!.closeAt).toISOString(),
      },
      series: [
        {
          id: "base",
          timeframe: "1m",
          bars: bars.map((b) => ({
            openAt: new Date(b.openAt).toISOString(),
            closeAt: new Date(b.closeAt).toISOString(),
            availableAt: new Date(b.availableAt).toISOString(),
            close: b.close,
          })),
        },
      ],
      indicators: [{ id: "s", kind: "SMA", period: 2, input: { seriesId: "base", field: "close" } }],
      strategy: {
        requiredIndicators: ["s"],
        signalTiming: "bar_close",
        executionTiming: "next_bar_open",
      },
    };
    const plain = parseInputJson(JSON.stringify(raw));
    expect(plain.ok).toBe(true);
    const bom = parseInputJson(`\uFEFF${JSON.stringify(raw)}`);
    expect(bom.ok).toBe(true);
    expect(bom.input).toEqual(plain.input);
    expect(input.indicators).toHaveLength(1); // mkInput sanity
  });
});
