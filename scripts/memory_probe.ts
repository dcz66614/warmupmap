// Memory-gate probe (FIX-T012-R2 N8): adversarial graph shapes at
// the maximum legal workload (200,000 bars x 256 indicators),
// driven by scripts/memory_gate.mjs under --max-old-space-size=512.
//
// Shapes:
//   leaves256   256 field-input SMA10000 leaves (R2 original shape)
//   chain256    256-node SMA10000 chain
//   chain256mh  256-node SMA100 chain, every node declares a
//               binding minHistoryBars (stable != full throughout)
//   layered     128 SMA10000 parents with minHistoryBars 15000,
//               each with one SMA2 child (layer-boundary shape)
//   comb        128-node SMA500 chain, each node with an SMA2 side
//               leaf (release-order shape)
//   shared      correctness only (300 bars): one shared parent with
//               8 children + grandchildren vs the duplicated-parent
//               graph; results must be identical
//   holey-chain PROGRAMMATIC (FIX-T013 R4-1): 256-node SMA2 chain
//               over a [1.7e308, 1.7e308, 1, 1] close pattern —
//               ~50,000 valid-runs per node. validateInput
//               rejects the closes (CLOSE_OUT_OF_RANGE), so the
//               shape is legal=false by design; analyzeWarmup
//               must reject it structurally with
//               WORKING_SET_TOO_LARGE under the heap cap instead
//               of aborting (the R4 probe OOMed at 512MiB before
//               the envelope-aware estimator pricing).
//
// Output: one JSON line {shape, nodes, bars, status, sig, lost, ms,
// heapUsedMiB, heapTotalMiB, rssMiB, estimateMiB,
// peakValueArrays, legal, legalError, warning0}. `legal` is the
// probe's own verdict from the real validation boundary
// (inputToRaw -> validateInput), so the gate never has to trust
// that a shape is validate-legal. heapUsed is measured after a
// forced GC when the gate runs node with --expose-gc, so it
// reports retained heap rather than uncollected garbage; the
// gate asserts per-shape expected sig/lost/estimate/peak values
// (FIX-T013 R4-4), heapUsed <= 256MiB, and the legality verdict.
import { analyzeWarmup } from "../src/core/analyze";
import { estimateWorkingSetBytes } from "../src/core/availability";
import { buildGraph } from "../src/core/graph";
import { validateInput } from "../src/core/validate";
import { inputToRaw } from "../src/io/json";
import type { IndicatorNode, WarmupInput } from "../src/core/types";

const shape = process.argv[2] ?? "leaves256";
const BARS = shape === "shared" ? 300 : 200_000;
const T0 = Date.UTC(2026, 0, 5, 9, 30);
const bars = Array.from({ length: BARS }, (_, i) => {
  const openAt = T0 + i * 60_000;
  const closeAt = openAt + 60_000;
  // holey-chain (R4-1): [h, h, 1, 1] with h = 1.7e308 drives the
  // SMA2 kernel into overflow holes (~50,000 valid-runs/node).
  const close = shape === "holey-chain" ? (i % 4 < 2 ? 1.7e308 : 1) : 100 + (i % 17);
  return { openAt, closeAt, availableAt: closeAt + (i % 977 === 0 ? 3_600_000 : 0), close };
});
const F = { type: "field", seriesId: "base", field: "close" } as const;
const node = (id: string, kind: IndicatorNode["kind"], period: number, input: IndicatorNode["input"], mh?: number): IndicatorNode =>
  ({ id, kind, period, input, ...(mh !== undefined ? { minHistoryBars: mh } : {}) });
const mk = (inds: IndicatorNode[], req: string[]): WarmupInput => ({
  schema: "warmupmap.spec/1", baseSeriesId: "base",
  evaluation: { start: bars[0]!.openAt, end: bars[BARS - 1]!.closeAt },
  series: [{ id: "base", timeframe: "1m", bars }],
  indicators: inds,
  strategy: { requiredIndicators: req, signalTiming: "bar_close", executionTiming: "next_bar_open" },
});
const collectGarbage = (): void => {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc === "function") {
    gc();
    gc();
  }
};

// Legality self-proof (FIX-T013 R4-4): run the shape through the
// real validation boundary and report the verdict, so the gate
// asserts legality instead of assuming it.
const legalityOf = (input: WarmupInput): { legal: boolean; legalError: string | null } => {
  try {
    const v = validateInput(inputToRaw(input));
    return v.ok
      ? { legal: true, legalError: null }
      : { legal: false, legalError: v.errors[0]?.code ?? "UNKNOWN" };
  } catch (e) {
    return { legal: false, legalError: `validate-threw:${e instanceof Error ? e.message : String(e)}` };
  }
};

if (shape === "shared") {
  // Correctness: shared parent P with 8 children + grandchildren vs duplicated-parent graph.
  const shared: IndicatorNode[] = [node("P", "EMA", 10, F, 40)];
  for (let i = 0; i < 8; i++) {
    shared.push(node(`C${i}`, i % 2 ? "RSI_WILDER" : "SMA", 3 + i, { type: "indicator", nodeId: "P" }, i === 3 ? 80 : undefined));
    shared.push(node(`G${i}`, "SMA", 2, { type: "indicator", nodeId: `C${i}` }));
  }
  const dup: IndicatorNode[] = [];
  for (let i = 0; i < 8; i++) {
    dup.push(node(`P${i}`, "EMA", 10, F, 40));
    dup.push(node(`C${i}`, i % 2 ? "RSI_WILDER" : "SMA", 3 + i, { type: "indicator", nodeId: `P${i}` }, i === 3 ? 80 : undefined));
    dup.push(node(`G${i}`, "SMA", 2, { type: "indicator", nodeId: `C${i}` }));
  }
  const rShared = analyzeWarmup(mk(shared, ["G0", "G3", "G7"]));
  const rDup = analyzeWarmup(mk(dup, ["G0", "G3", "G7"]));
  let ok = rShared.status === rDup.status && rShared.warmupLostBars === rDup.warmupLostBars
    && rShared.firstSignalBar?.index === rDup.firstSignalBar?.index;
  for (let i = 0; i < 8; i++) {
    for (const id of [`C${i}`, `G${i}`]) {
      const a = rShared.indicatorResults.find((x) => x.id === id)!;
      const b = rDup.indicatorResults.find((x) => x.id === id)!;
      if (JSON.stringify(a) !== JSON.stringify(b)) { ok = false; console.log("MISMATCH", id, JSON.stringify(a), JSON.stringify(b)); }
    }
  }
  const pA = rShared.indicatorResults.find((x) => x.id === "P")!;
  const pB = rDup.indicatorResults.find((x) => x.id === "P0")!;
  if (pA.usableIndex !== pB.usableIndex || pA.firstUsableAt !== pB.firstUsableAt) ok = false;
  const sharedInput = mk(shared, ["G0", "G3", "G7"]);
  const sharedGraph = buildGraph(sharedInput);
  const sharedEstimate = sharedGraph.ok
    ? estimateWorkingSetBytes(sharedInput, sharedGraph.graph)
    : null;
  collectGarbage();
  const mem = process.memoryUsage();
  console.log(JSON.stringify({
    shape, sharedEqualsDuplicated: ok, status: rShared.status,
    sig: rShared.firstSignalBar?.index, lost: rShared.warmupLostBars,
    heapUsedMiB: Math.round(mem.heapUsed / 1048576),
    rssMiB: Math.round(mem.rss / 1048576),
    estimateMiB: sharedEstimate ? Math.round(sharedEstimate.estimatedBytes / 1048576) : null,
    peakValueArrays: sharedEstimate ? sharedEstimate.peakValueArrays : null,
    ...legalityOf(sharedInput),
    warning0: rShared.warnings[0] ?? null,
  }));
  process.exit(ok ? 0 : 1);
}

let indicators: IndicatorNode[] = [];
let required: string[] = [];
if (shape === "leaves256") {
  indicators = Array.from({ length: 256 }, (_, i) => node(`n${i}`, "SMA", 10000, F));
  required = ["n0"];
} else if (shape === "chain256") {
  indicators = Array.from({ length: 256 }, (_, i) =>
    node(`n${i}`, "SMA", 10000, i === 0 ? F : { type: "indicator", nodeId: `n${i - 1}` }));
  required = ["n0"];
} else if (shape === "chain256mh") {
  indicators = Array.from({ length: 256 }, (_, i) =>
    node(`n${i}`, "SMA", 100, i === 0 ? F : { type: "indicator", nodeId: `n${i - 1}` }, 100 + i * 100));
  required = ["n255"];
} else if (shape === "layered") {
  indicators = [
    ...Array.from({ length: 128 }, (_, i) => node(`p${i}`, "SMA", 10000, F, 15000)),
    ...Array.from({ length: 128 }, (_, i) => node(`c${i}`, "SMA", 2, { type: "indicator", nodeId: `p${i}` })),
  ];
  required = ["c0"];
} else if (shape === "comb") {
  indicators = [
    ...Array.from({ length: 128 }, (_, i) =>
      node(`n${i}`, "SMA", 500, i === 0 ? F : { type: "indicator", nodeId: `n${i - 1}` })),
    ...Array.from({ length: 128 }, (_, i) => node(`L${i}`, "SMA", 2, { type: "indicator", nodeId: `n${i}` })),
  ];
  required = ["L127"];
} else if (shape === "holey-chain") {
  indicators = Array.from({ length: 256 }, (_, i) =>
    node(`n${i}`, "SMA", 2, i === 0 ? F : { type: "indicator", nodeId: `n${i - 1}` }));
  required = ["n255"];
} else {
  console.error("unknown shape", shape);
  process.exit(2);
}

const input = mk(indicators, required);
const graphResult = buildGraph(input);
const estimate = graphResult.ok ? estimateWorkingSetBytes(input, graphResult.graph) : null;
const t0 = Date.now();
const r = analyzeWarmup(input);
const ms = Date.now() - t0;
collectGarbage();
const mem = process.memoryUsage();
console.log(JSON.stringify({
  shape, nodes: indicators.length, bars: BARS, status: r.status,
  sig: r.firstSignalBar?.index ?? null, lost: r.warmupLostBars,
  ms,
  heapUsedMiB: Math.round(mem.heapUsed / 1048576),
  heapTotalMiB: Math.round(mem.heapTotal / 1048576),
  rssMiB: Math.round(mem.rss / 1048576),
  estimateMiB: estimate ? Math.round(estimate.estimatedBytes / 1048576) : null,
  peakValueArrays: estimate ? estimate.peakValueArrays : null,
  ...legalityOf(input),
  warning0: r.warnings[0] ?? null,
}));
