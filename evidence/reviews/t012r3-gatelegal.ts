// T012-R3: are the memory_gate probe shapes validate-legal?
// Rebuilds scripts/memory_probe.ts shapes and runs them through the
// real validate boundary (inputToRaw + validateInput).
// Usage: npx vite-node evidence/reviews/t012r3-gatelegal.ts
import type { IndicatorNode, WarmupInput } from "../../src/core/types";
import { validateInput } from "../../src/core/validate";
import { inputToRaw } from "../../src/io/json";

const T0 = Date.UTC(2026, 0, 5, 9, 30);
const F = { type: "field", seriesId: "base", field: "close" } as const;
const node = (id: string, kind: IndicatorNode["kind"], period: number, input: IndicatorNode["input"], mh?: number): IndicatorNode =>
  ({ id, kind, period, input, ...(mh !== undefined ? { minHistoryBars: mh } : {}) });
function bars(n: number) {
  return Array.from({ length: n }, (_, i) => {
    const openAt = T0 + i * 60_000; const closeAt = openAt + 60_000;
    return { openAt, closeAt, availableAt: closeAt + (i % 977 === 0 ? 3_600_000 : 0), close: 100 + (i % 17) };
  });
}
function mk(inds: IndicatorNode[], req: string[], nBars: number): WarmupInput {
  const b = bars(nBars);
  return {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: b[0]!.openAt, end: b[nBars - 1]!.closeAt },
    series: [{ id: "base", timeframe: "1m", bars: b }], indicators: inds,
    strategy: { requiredIndicators: req, signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
}
const shapes: Array<[string, WarmupInput]> = [
  ["leaves256", mk(Array.from({ length: 256 }, (_, i) => node(`n${i}`, "SMA", 10000, F)), ["n0"], 200_000)],
  ["chain256", mk(Array.from({ length: 256 }, (_, i) => node(`n${i}`, "SMA", 10000, i === 0 ? F : { type: "indicator", nodeId: `n${i - 1}` })), ["n0"], 200_000)],
  ["chain256mh", mk(Array.from({ length: 256 }, (_, i) => node(`n${i}`, "SMA", 100, i === 0 ? F : { type: "indicator", nodeId: `n${i - 1}` }, 100 + i * 100)), ["n255"], 200_000)],
  ["layered", mk([
    ...Array.from({ length: 128 }, (_, i) => node(`p${i}`, "SMA", 10000, F, 15000)),
    ...Array.from({ length: 128 }, (_, i) => node(`c${i}`, "SMA", 2, { type: "indicator", nodeId: `p${i}` })),
  ], ["c0"], 200_000)],
  ["comb", mk([
    ...Array.from({ length: 128 }, (_, i) => node(`n${i}`, "SMA", 500, i === 0 ? F : { type: "indicator", nodeId: `n${i - 1}` })),
    ...Array.from({ length: 128 }, (_, i) => node(`L${i}`, "SMA", 2, { type: "indicator", nodeId: `n${i}` })),
  ], ["L127"], 200_000)],
];
let fail = 0;
for (const [name, input] of shapes) {
  const v = validateInput(inputToRaw(input));
  console.log(`${name}: legal=${v.ok}${v.ok ? "" : ` errors=${v.errors.slice(0, 3).map((e) => `${e.code}@${e.path}`).join(",")}`}`);
  if (!v.ok) fail++;
}
// shared shape (300 bars)
{
  const shared: IndicatorNode[] = [node("P", "EMA", 10, F, 40)];
  for (let i = 0; i < 8; i++) {
    shared.push(node(`C${i}`, i % 2 ? "RSI_WILDER" : "SMA", 3 + i, { type: "indicator", nodeId: "P" }, i === 3 ? 80 : undefined));
    shared.push(node(`G${i}`, "SMA", 2, { type: "indicator", nodeId: `C${i}` }));
  }
  const v = validateInput(inputToRaw(mk(shared, ["G0", "G3", "G7"], 300)));
  console.log(`shared: legal=${v.ok}${v.ok ? "" : ` errors=${v.errors.slice(0, 3).map((e) => `${e.code}@${e.path}`).join(",")}`}`);
  if (!v.ok) fail++;
}
console.log(`t012r3-gatelegal: fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
