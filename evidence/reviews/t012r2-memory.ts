// T012-R2 memory adversarial shapes (N8 re-review).
// Usage: npx esbuild evidence/reviews/t012r2-memory.ts --bundle --platform=node
//          --format=esm --outfile=/tmp/t012r2-memory.mjs
//        node --max-old-space-size=512 /tmp/t012r2-memory.mjs <shape>
// Shapes: leaves256 | chain256 | layered (128 parents mh + 128 children)
//         comb (128 chain + 128 side leaves) | shared (correctness, small)
import { analyzeWarmup } from "../../src/core/analyze";
import type { IndicatorNode, WarmupInput } from "../../src/core/types";

const shape = process.argv[2] ?? "leaves256";
const BARS = shape === "shared" ? 300 : 200_000;
const T0 = Date.UTC(2026, 0, 5, 9, 30);
const bars = Array.from({ length: BARS }, (_, i) => {
  const openAt = T0 + i * 60_000;
  const closeAt = openAt + 60_000;
  return { openAt, closeAt, availableAt: closeAt + (i % 977 === 0 ? 3_600_000 : 0), close: 100 + (i % 17) };
});
const F = { type: "field", seriesId: "base", field: "close" } as const;
const node = (id: string, kind: IndicatorNode["kind"], period: number, input: IndicatorNode["input"], mh?: number): IndicatorNode =>
  ({ id, kind, period, input, ...(mh !== undefined ? { minHistoryBars: mh } : {}) });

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
  // chain where every node declares minHist beyond formula -> stable != full, effective masked copies
  indicators = Array.from({ length: 256 }, (_, i) =>
    node(`n${i}`, "SMA", 100, i === 0 ? F : { type: "indicator", nodeId: `n${i - 1}` }, 100 + i * 100));
  required = ["n255"];
} else if (shape === "layered") {
  // 128 field parents with minHist (effective = masked copy) + 128 children.
  // Layer-bucketed topo computes all depth-0 parents before any child,
  // so all 128 parent working entries are live at the layer boundary.
  indicators = [
    ...Array.from({ length: 128 }, (_, i) => node(`p${i}`, "SMA", 10000, F, 15000)),
    ...Array.from({ length: 128 }, (_, i) => node(`c${i}`, "SMA", 2, { type: "indicator", nodeId: `p${i}` })),
  ];
  required = ["c0"];
} else if (shape === "layered-ema") {
  indicators = [
    ...Array.from({ length: 128 }, (_, i) => node(`p${i}`, "EMA", 10000, F, 15000)),
    ...Array.from({ length: 128 }, (_, i) => node(`c${i}`, "RSI_WILDER", 14, { type: "indicator", nodeId: `p${i}` })),
  ];
  required = ["c0"];
} else if (shape === "comb") {
  indicators = [
    ...Array.from({ length: 128 }, (_, i) =>
      node(`n${i}`, "SMA", 500, i === 0 ? F : { type: "indicator", nodeId: `n${i - 1}` })),
    ...Array.from({ length: 128 }, (_, i) => node(`L${i}`, "SMA", 2, { type: "indicator", nodeId: `n${i}` })),
  ];
  required = ["L127"];
} else if (shape === "shared") {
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
  const mk = (inds: IndicatorNode[], req: string[]): WarmupInput => ({
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: bars[0]!.openAt, end: bars[BARS - 1]!.closeAt },
    series: [{ id: "base", timeframe: "1m", bars }],
    indicators: inds,
    strategy: { requiredIndicators: req, signalTiming: "bar_close", executionTiming: "next_bar_open" },
  });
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
  console.log(JSON.stringify({ shape, sharedEqualsDuplicated: ok, status: rShared.status, sig: rShared.firstSignalBar?.index, lost: rShared.warmupLostBars }));
  process.exit(ok ? 0 : 1);
} else {
  console.error("unknown shape", shape);
  process.exit(2);
}

const input: WarmupInput = {
  schema: "warmupmap.spec/1", baseSeriesId: "base",
  evaluation: { start: bars[0]!.openAt, end: bars[BARS - 1]!.closeAt },
  series: [{ id: "base", timeframe: "1m", bars }],
  indicators,
  strategy: { requiredIndicators: required, signalTiming: "bar_close", executionTiming: "next_bar_open" },
};
const t0 = Date.now();
const r = analyzeWarmup(input);
const mem = process.memoryUsage();
console.log(JSON.stringify({
  shape, nodes: indicators.length, bars: BARS, status: r.status,
  sig: r.firstSignalBar?.index ?? null, lost: r.warmupLostBars,
  ms: Date.now() - t0,
  heapUsedMiB: Math.round(mem.heapUsed / 1048576),
  heapTotalMiB: Math.round(mem.heapTotal / 1048576),
  rssMiB: Math.round(mem.rss / 1048576),
}));
