// T012-R memory scaling probe: N SMA(10000) nodes x 200k bars.
import { analyzeWarmup } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/analyze";
import type { WarmupInput } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/types";

const N = Number(process.argv[2] ?? 64);
const BARS = 200000;
const T0 = Date.UTC(2026, 0, 5, 9, 30);
const bars = Array.from({ length: BARS }, (_, i) => {
  const openAt = T0 + i * 60000, closeAt = openAt + 60000;
  return { openAt, closeAt, availableAt: closeAt, close: 100 + (i % 17) };
});
const input: WarmupInput = {
  schema: "warmupmap.spec/1", baseSeriesId: "base",
  evaluation: { start: bars[0]!.openAt, end: bars[BARS - 1]!.closeAt },
  series: [{ id: "base", timeframe: "1m", bars }],
  indicators: Array.from({ length: N }, (_, i) => ({
    id: `n${i}`, kind: "SMA" as const, period: 10000,
    input: { type: "field" as const, seriesId: "base", field: "close" as const },
  })),
  strategy: { requiredIndicators: ["n0"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
};
const t0 = Date.now();
const r = analyzeWarmup(input);
const mem = process.memoryUsage();
console.log(JSON.stringify({ nodes: N, status: r.status, sig: r.firstSignalBar?.index, ms: Date.now() - t0, heapUsedMiB: Math.round(mem.heapUsed / 1048576), rssMiB: Math.round(mem.rss / 1048576) }));
