// T012-R3 old-vs-new equivalence probe (run in BOTH worktrees; outputs must diff-clean).
// Uses only APIs present at 46d66ed and b25c60b: analyzeWarmup, buildGraph,
// computeIndicator. Emits canonical JSON: per-case report digests, kernel
// float64-bit hashes, graph.ordered/layers fingerprints.
// Usage: npx vite-node evidence/reviews/t012r3-oldnew.ts > /tmp/out.json
import { analyzeWarmup } from "../../src/core/analyze";
import { buildGraph } from "../../src/core/graph";
import { computeIndicator } from "../../src/core/indicators";
import type { IndicatorNode, WarmupInput } from "../../src/core/types";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const T0 = Date.UTC(2026, 0, 5, 9, 30);
const F = { type: "field", seriesId: "base", field: "close" } as const;
const node = (id: string, kind: IndicatorNode["kind"], period: number, input: IndicatorNode["input"], mh?: number): IndicatorNode =>
  ({ id, kind, period, input, ...(mh !== undefined ? { minHistoryBars: mh } : {}) });

// float64 bit hash (FNV-1a over bits + null markers)
const dv = new DataView(new ArrayBuffer(8));
function seriesHash(series: readonly (number | null)[]): string {
  let h = 0x811c9dc5;
  const mix = (x: number) => { h ^= x & 0xff; h = Math.imul(h, 0x01000193); };
  for (const v of series) {
    if (v === null) { mix(0xee); continue; }
    dv.setFloat64(0, v);
    for (let i = 0; i < 8; i++) mix(dv.getUint8(i));
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

const out: Record<string, unknown> = {};

// ---- A: kernel bit hashes over adversarial series ----
const kernelCases: Array<{ name: string; values: (number | null)[] }> = [];
{
  const rng = mulberry32(424242);
  const pools: Array<[string, () => number]> = [
    ["plain", () => 100 + rng() * 20 - 10],
    ["extreme-mix", () => {
      const exps = [-12, -6, -2, 0, 3, 8, 12, 15];
      const e = exps[Math.floor(rng() * exps.length)] as number;
      return (rng() * 2 - 1) * 10 ** e * (1 + rng());
    }],
    ["bounds", () => [1e15, -1e15, 1e15 - 0.125, -1e15 + 0.125, 0, -0, 5e14, -5e14][Math.floor(rng() * 8)] as number],
    ["overflow", () => [1.7e308, -1.7e308, 1, 8e307, -8e307, 1.79e308, 2][Math.floor(rng() * 7)] as number],
    ["subnormal", () => [5e-324, -5e-324, 1e-320, 0, 1e-310, -1e-310][Math.floor(rng() * 6)] as number],
    ["classic", () => [2 ** 53, 1, 1, -(2 ** 53), 1, 1][Math.floor(rng() * 6)] as number],
  ];
  for (const [pname, gen] of pools) {
    const vals: (number | null)[] = [];
    for (let i = 0; i < 600; i++) vals.push(rng() < 0.08 ? null : gen());
    kernelCases.push({ name: pname, values: vals });
  }
  // deterministic extreme-exponent staircase (window-independence stress)
  const stair: (number | null)[] = [];
  for (let i = 0; i < 400; i++) stair.push((i % 2 ? -1 : 1) * 10 ** (-12 + (i % 28)));
  kernelCases.push({ name: "staircase", values: stair });
  const alt: (number | null)[] = [];
  for (let i = 0; i < 400; i++) alt.push(i % 2 ? -1e15 : 1e15);
  kernelCases.push({ name: "alt-1e15", values: alt });
}
const kernelHashes: Record<string, string> = {};
for (const kc of kernelCases) {
  for (const kind of ["SMA", "EMA", "RSI_WILDER"] as const) {
    for (const period of [1, 2, 3, 5, 14, 100, 397]) {
      const s = computeIndicator({ kind, period }, kc.values);
      kernelHashes[`${kc.name}/${kind}${period}`] = seriesHash(s);
    }
  }
}
out.kernelHashes = kernelHashes;

// ---- B: 200 random graphs: report + ordered fingerprint ----
const cases: unknown[] = [];
for (let seed = 1; seed <= 200; seed++) {
  const rng = mulberry32(seed * 104729);
  const holey = seed % 2 === 0;
  const nBars = 30 + Math.floor(rng() * 120);
  const closePool = holey
    ? [100, 101, 99, 1.7e308, -1.7e308, 8e307, 1e15, -1e15, 1, 1.79e308]
    : [100, 101, 99, 100.5, 0, -3, 1e15, -1e15, 1e-12, 5e14];
  const bars = Array.from({ length: nBars }, (_, i) => {
    const openAt = T0 + i * 60_000;
    const closeAt = openAt + 60_000;
    return {
      openAt, closeAt,
      availableAt: closeAt + (rng() < 0.15 ? Math.floor(rng() * 5 * 86_400_000) : 0),
      close: closePool[Math.floor(rng() * closePool.length)] as number,
    };
  });
  const nNodes = 1 + Math.floor(rng() * 9);
  const kinds: IndicatorNode["kind"][] = ["SMA", "EMA", "RSI_WILDER"];
  const indicators: IndicatorNode[] = [];
  for (let i = 0; i < nNodes; i++) {
    const useParent = i > 0 && rng() < 0.65;
    const input: IndicatorNode["input"] = useParent
      ? { type: "indicator", nodeId: `n${Math.floor(rng() * i)}` }
      : F;
    const mh = rng() < 0.4 ? 1 + Math.floor(rng() * 40) : undefined;
    indicators.push(node(`n${i}`, kinds[Math.floor(rng() * 3)] as IndicatorNode["kind"], 1 + Math.floor(rng() * 8), input, mh));
  }
  // shuffle declaration order (parents may be declared after children)
  for (let i = indicators.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [indicators[i], indicators[j]] = [indicators[j] as IndicatorNode, indicators[i] as IndicatorNode];
  }
  const required = [`n${nNodes - 1}`];
  if (nNodes > 2 && rng() < 0.5) required.push("n0");
  const input: WarmupInput = {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: bars[0]!.openAt, end: bars[nBars - 1]!.closeAt },
    series: [{ id: "base", timeframe: "1m", bars }],
    indicators,
    strategy: { requiredIndicators: required, signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
  const report = analyzeWarmup(input);
  const g = buildGraph(input);
  cases.push({
    seed,
    report: {
      status: report.status,
      strategyEffectiveAt: report.strategyEffectiveAt,
      firstSignalBar: report.firstSignalBar,
      firstExecutableBar: report.firstExecutableBar,
      totalEvaluationBars: report.totalEvaluationBars,
      warmupLostBars: report.warmupLostBars,
      warmupLostRate: report.warmupLostRate,
      signalEligibleBars: report.signalEligibleBars,
      executableBars: report.executableBars,
      executionLagBars: report.executionLagBars,
      warnings: report.warnings,
      indicatorResults: report.indicatorResults,
    },
    ordered: g.ok ? g.graph.ordered.map((e) => `${e.node.id}@${e.depth}`) : null,
    layers: g.ok ? g.graph.layers.map((l) => l.map((e) => e.node.id)) : null,
  });
}
out.cases = cases;

// ---- C: shared-parent wide graph (32 children + grandchildren) ----
{
  const bars = Array.from({ length: 400 }, (_, i) => {
    const openAt = T0 + i * 60_000; const closeAt = openAt + 60_000;
    return { openAt, closeAt, availableAt: closeAt + (i % 37 === 0 ? 3_600_000 : 0), close: 100 + (i % 23) };
  });
  const mk = (inds: IndicatorNode[], req: string[]): WarmupInput => ({
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: bars[0]!.openAt, end: bars[399]!.closeAt },
    series: [{ id: "base", timeframe: "1m", bars }], indicators: inds,
    strategy: { requiredIndicators: req, signalTiming: "bar_close", executionTiming: "next_bar_open" },
  });
  const shared: IndicatorNode[] = [node("P", "EMA", 10, F, 40)];
  const dup: IndicatorNode[] = [];
  for (let i = 0; i < 32; i++) {
    shared.push(node(`C${i}`, i % 3 === 0 ? "RSI_WILDER" : i % 3 === 1 ? "SMA" : "EMA", 2 + (i % 7), { type: "indicator", nodeId: "P" }, i % 5 === 0 ? 90 : undefined));
    shared.push(node(`G${i}`, "SMA", 2, { type: "indicator", nodeId: `C${i}` }));
    dup.push(node(`P${i}`, "EMA", 10, F, 40));
    dup.push(node(`C${i}`, i % 3 === 0 ? "RSI_WILDER" : i % 3 === 1 ? "SMA" : "EMA", 2 + (i % 7), { type: "indicator", nodeId: `P${i}` }, i % 5 === 0 ? 90 : undefined));
    dup.push(node(`G${i}`, "SMA", 2, { type: "indicator", nodeId: `C${i}` }));
  }
  const a = analyzeWarmup(mk(shared, ["G0", "G7", "G31"]));
  const b = analyzeWarmup(mk(dup, ["G0", "G7", "G31"]));
  let equal = a.status === b.status && a.warmupLostBars === b.warmupLostBars && a.strategyEffectiveAt === b.strategyEffectiveAt;
  for (let i = 0; i < 32; i++) {
    for (const id of [`C${i}`, `G${i}`]) {
      const ra = a.indicatorResults.find((x) => x.id === id);
      const rb = b.indicatorResults.find((x) => x.id === id);
      if (JSON.stringify(ra) !== JSON.stringify(rb)) equal = false;
    }
  }
  out.sharedWide = { equal, status: a.status, sig: a.firstSignalBar?.index, lost: a.warmupLostBars };
}

console.log(JSON.stringify(out));
