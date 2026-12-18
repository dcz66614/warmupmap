// T012-R3 adversarial memory shapes (bundled, run under heap caps).
// Usage: npx esbuild evidence/reviews/t012r3-memory.ts --bundle
//          --platform=node --format=esm --outfile=/tmp/r3-memory.mjs
//        node --max-old-space-size=512 --expose-gc /tmp/r3-memory.mjs <shape>
// Shapes (200k bars x 256 nodes unless noted):
//   wide255     1 parent SMA10000 mh15000 + 255 leaf children
//   wide127     1 parent + 127 children + 128 grandchildren (256 total)
//   dual128     two interleaved 128-chains, both tails required
//   binary255mh full binary tree, binding mh at every node (stable!=full)
//   holey-chain PROGRAMMATIC: SMA2 chain x256 over [h,h,1,1] pattern
//               (h=1.7e308): output holes -> ~50k valid-runs per node
//   holey-wide  PROGRAMMATIC: 128 holey parents + 128 children
//   digest500k  500k bars (3 series), 3 indicators: digest transient
//   legal500k   500k bars, binary85 trees per series (255 nodes)
// Output: one JSON line incl. validate-legality, estimator figures,
// retained heap, maxrss. Exit 0 iff report produced (READY or
// structured INVALID_INPUT); OOM abort (134) means P1-class failure.
import { analyzeWarmup } from "../../src/core/analyze";
import { estimateWorkingSetBytes, validRunsOf } from "../../src/core/availability";
import { buildGraph } from "../../src/core/graph";
import { computeIndicator } from "../../src/core/indicators";
import type { IndicatorNode, WarmupInput } from "../../src/core/types";
import { inputToRaw } from "../../src/io/json";
import { validateInput } from "../../src/core/validate";

const shape = process.argv[2] ?? "wide255";
const T0 = Date.UTC(2026, 0, 5, 9, 30);
const F = { type: "field", seriesId: "base", field: "close" } as const;
const node = (id: string, kind: IndicatorNode["kind"], period: number, input: IndicatorNode["input"], mh?: number): IndicatorNode =>
  ({ id, kind, period, input, ...(mh !== undefined ? { minHistoryBars: mh } : {}) });
const gc = () => { const g = (globalThis as { gc?: () => void }).gc; if (g) { g(); g(); } };
const mib = (b: number) => Math.round(b / 1048576);

function bars(n: number, closeFn: (i: number) => number) {
  return Array.from({ length: n }, (_, i) => {
    const openAt = T0 + i * 60_000; const closeAt = openAt + 60_000;
    return { openAt, closeAt, availableAt: closeAt + (i % 977 === 0 ? 3_600_000 : 0), close: closeFn(i) };
  });
}
function mk(series: WarmupInput["series"], indicators: IndicatorNode[], required: string[]): WarmupInput {
  const base = series[0] as { bars: ReturnType<typeof bars> };
  return {
    schema: "warmupmap.spec/1", baseSeriesId: series[0]!.id,
    evaluation: { start: base.bars[0]!.openAt, end: base.bars[base.bars.length - 1]!.closeAt },
    series, indicators,
    strategy: { requiredIndicators: required, signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
}

const B = 200_000;
const plain = () => bars(B, (i) => 100 + (i % 17));
let input: WarmupInput;
let extra: Record<string, unknown> = {};

if (shape === "wide255") {
  const inds: IndicatorNode[] = [node("p", "SMA", 10000, F, 15000)];
  for (let i = 0; i < 255; i++) inds.push(node(`c${i}`, "SMA", 2, { type: "indicator", nodeId: "p" }));
  input = mk([{ id: "base", timeframe: "1m", bars: plain() }], inds, ["c0"]);
} else if (shape === "wide127") {
  const inds: IndicatorNode[] = [node("p", "SMA", 10000, F, 15000)];
  for (let i = 0; i < 127; i++) inds.push(node(`c${i}`, "SMA", 2, { type: "indicator", nodeId: "p" }));
  for (let i = 0; i < 128; i++) inds.push(node(`g${i}`, "EMA", 3, { type: "indicator", nodeId: `c${i % 127}` }));
  input = mk([{ id: "base", timeframe: "1m", bars: plain() }], inds, ["g0"]);
} else if (shape === "dual128") {
  const inds: IndicatorNode[] = [];
  for (let i = 0; i < 128; i++) {
    inds.push(node(`a${i}`, "SMA", 100, i === 0 ? F : { type: "indicator", nodeId: `a${i - 1}` }, 100 + i * 100));
    inds.push(node(`b${i}`, "EMA", 50, i === 0 ? F : { type: "indicator", nodeId: `b${i - 1}` }, 100 + i * 50));
  }
  input = mk([{ id: "base", timeframe: "1m", bars: plain() }], inds, ["a127", "b127"]);
} else if (shape === "binary255mh") {
  const inds: IndicatorNode[] = [node("n0", "SMA", 2, F, 1000)];
  for (let i = 1; i < 255; i++) {
    const depth = Math.floor(Math.log2(i + 1));
    inds.push(node(`n${i}`, "SMA", 2, { type: "indicator", nodeId: `n${Math.floor((i - 1) / 2)}` }, (depth + 1) * 1000));
  }
  input = mk([{ id: "base", timeframe: "1m", bars: plain() }], inds, ["n254"]);
} else if (shape === "holey-chain" || shape === "holey-wide") {
  const h = 1.7e308;
  const holeyBars = bars(B, (i) => (i % 4 < 2 ? h : 1));
  // measure runs of the first SMA2 output (hole density evidence)
  const firstOut = computeIndicator({ kind: "SMA", period: 2 }, holeyBars.map((b) => b.close));
  const runs = validRunsOf(firstOut);
  extra = { firstNodeRuns: runs.starts.length, runsBytesPerNodeApprox: runs.starts.length * 3 * 4 };
  if (shape === "holey-chain") {
    const inds = Array.from({ length: 256 }, (_, i) =>
      node(`n${i}`, "SMA", 2, i === 0 ? F : { type: "indicator", nodeId: `n${i - 1}` }));
    input = mk([{ id: "base", timeframe: "1m", bars: holeyBars }], inds, ["n255"]);
  } else {
    const inds: IndicatorNode[] = [];
    for (let i = 0; i < 128; i++) inds.push(node(`p${i}`, "SMA", 2, F));
    for (let i = 0; i < 128; i++) inds.push(node(`c${i}`, "SMA", 2, { type: "indicator", nodeId: `p${i}` }));
    input = mk([{ id: "base", timeframe: "1m", bars: holeyBars }], inds, ["c0"]);
  }
} else if (shape === "digest500k") {
  const s = (id: string, n: number) => ({ id, timeframe: "1m", bars: bars(n, (i) => 100 + (i % 17)) });
  input = mk([s("base", B), s("s2", B), s("s3", 100_000)],
    [node("a", "SMA", 10, F), node("b", "EMA", 10, { type: "field", seriesId: "s2", field: "close" }), node("c", "SMA", 5, { type: "indicator", nodeId: "a" })],
    ["c", "b"]);
} else if (shape === "legal500k") {
  const s = (id: string, n: number) => ({ id, timeframe: "1m", bars: bars(n, (i) => 100 + (i % 17)) });
  const inds: IndicatorNode[] = [];
  for (const sid of ["base", "s2", "s3"]) {
    inds.push(node(`${sid}n0`, "SMA", 2, { type: "field", seriesId: sid, field: "close" }, 1000));
    for (let i = 1; i < 85; i++) {
      const depth = Math.floor(Math.log2(i + 1));
      inds.push(node(`${sid}n${i}`, "SMA", 2, { type: "indicator", nodeId: `${sid}n${Math.floor((i - 1) / 2)}` }, (depth + 1) * 1000));
    }
  }
  input = mk([s("base", B), s("s2", B), s("s3", 100_000)], inds, ["basen84", "s2n84", "s3n84"]);
} else {
  console.error("unknown shape", shape);
  process.exit(2);
}

// legality via the real validate boundary (raw round-trip).
// SKIP_LEGAL=1 skips it for cap-stepping runs (the round-trip's own
// transient would otherwise pollute the analyze peak measurement).
let legal: boolean | string = "skipped";
if (process.env.SKIP_LEGAL !== "1") try {
  const v = validateInput(inputToRaw(input));
  legal = v.ok ? true : v.errors.slice(0, 3).map((e) => e.code).join(",");
} catch (e) {
  legal = `validate-threw:${e instanceof Error ? e.message : String(e)}`;
}

const g = buildGraph(input);
const est = g.ok ? estimateWorkingSetBytes(input, g.graph) : null;
gc();
const heapBefore = process.memoryUsage().heapUsed;
const t0 = Date.now();
const r = analyzeWarmup(input);
const ms = Date.now() - t0;
const heapAfterNoGc = process.memoryUsage().heapUsed;
gc();
const mem = process.memoryUsage();
let vmHwmMiB: number | null = null;
try {
  const { readFileSync } = await import("node:fs");
  const m = readFileSync("/proc/self/status", "utf8").match(/VmHWM:\s*(\d+) kB/);
  vmHwmMiB = m ? Math.round(Number(m[1]) / 1024) : null;
} catch { vmHwmMiB = null; }
console.log(JSON.stringify({
  shape, nodes: input.indicators.length,
  bars: input.series.reduce((a, s) => a + s.bars.length, 0),
  legal, status: r.status, sig: r.firstSignalBar?.index ?? null, lost: r.warmupLostBars,
  warnings: r.warnings.slice(0, 1), ms,
  heapBeforeMiB: mib(heapBefore), heapAfterNoGcMiB: mib(heapAfterNoGc),
  heapUsedMiB: mib(mem.heapUsed), heapTotalMiB: mib(mem.heapTotal), rssMiB: mib(mem.rss),
  vmHwmMiB,
  estimateMiB: est ? mib(est.estimatedBytes) : null,
  peakValueArrays: est?.peakValueArrays ?? null,
  intervalKiB: est ? Math.round(est.intervalBytes / 1024) : null,
  ...extra,
}));
process.exit(r.status === "READY" || r.status === "INVALID_INPUT" ? 0 : 1);
