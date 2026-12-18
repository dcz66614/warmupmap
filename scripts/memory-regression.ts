// Memory regression probe (FIX-T012-R N8): N SMA(10000) nodes over a
// 200,000-bar series — the maximum legal workload shape (200k bars,
// 256 indicators). Run outside vitest under a heap cap, e.g.:
//
//   npx esbuild scripts/memory-regression.ts --bundle --platform=node \
//     --format=esm --outfile=/tmp/memory-regression.mjs
//   node --max-old-space-size=512 /tmp/memory-regression.mjs 256
//
// Success = a report is produced under the cap (exit 0). Before the
// refcount-release fix, 256 nodes aborted with heap OOM (exit 134)
// even at --max-old-space-size=1650, and 64 nodes used ~755 MiB heap.
import { analyzeWarmup } from "../src/core/analyze";
import type { WarmupInput } from "../src/core/types";

const N = Number(process.argv[2] ?? 256);
const BARS = 200_000;
const T0 = Date.UTC(2026, 0, 5, 9, 30);
const bars = Array.from({ length: BARS }, (_, i) => {
  const openAt = T0 + i * 60_000;
  const closeAt = openAt + 60_000;
  return { openAt, closeAt, availableAt: closeAt, close: 100 + (i % 17) };
});
const input: WarmupInput = {
  schema: "warmupmap.spec/1",
  baseSeriesId: "base",
  evaluation: { start: bars[0]!.openAt, end: bars[BARS - 1]!.closeAt },
  series: [{ id: "base", timeframe: "1m", bars }],
  indicators: Array.from({ length: N }, (_, i) => ({
    id: `n${i}`,
    kind: "SMA" as const,
    period: 10_000,
    input: { type: "field" as const, seriesId: "base", field: "close" as const },
  })),
  strategy: {
    requiredIndicators: ["n0"],
    signalTiming: "bar_close",
    executionTiming: "next_bar_open",
  },
};
const t0 = Date.now();
const report = analyzeWarmup(input);
const mem = process.memoryUsage();
console.log(
  JSON.stringify({
    nodes: N,
    bars: BARS,
    status: report.status,
    signal: report.firstSignalBar?.index ?? null,
    lost: report.warmupLostBars,
    ms: Date.now() - t0,
    heapUsedMiB: Math.round(mem.heapUsed / 1048576),
    heapTotalMiB: Math.round(mem.heapTotal / 1048576),
    rssMiB: Math.round(mem.rss / 1048576),
  }),
);
