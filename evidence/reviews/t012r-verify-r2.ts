// T012-R coordinator verification of Codex round-2 findings (local behavioral tests).
import { analyzeWarmup } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/analyze";
import { validateInput } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/validate";
import { parseInputJson, exportInput, exportReport } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/io/json";
import { computeIndicator } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/indicators";
import { buildWmA, buildWmB } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/fixtures/synthetic";
import type { Bar, IndicatorNode, WarmupInput } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/types";

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = "") {
  console.log(`${cond ? "CONFIRMED" : "NOT-CONFIRMED"} ${name} ${detail}`);
  cond ? pass++ : fail++;
}
const T0 = Date.UTC(2026, 0, 5, 9, 30);
const STEP = 1800_000;
function mkBars(closes: number[]): Bar[] {
  return closes.map((close, i) => {
    const openAt = T0 + i * STEP, closeAt = openAt + STEP;
    return { openAt, closeAt, availableAt: closeAt, close };
  });
}
const F = { type: "field", seriesId: "base", field: "close" } as const;
function mkInput(bars: Bar[], indicators: IndicatorNode[], required: string[]): WarmupInput {
  return {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: bars[0]!.openAt, end: bars[bars.length - 1]!.closeAt },
    series: [{ id: "base", timeframe: "30m", bars }],
    indicators,
    strategy: { requiredIndicators: required, signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
}
const ind = (id: string, kind: IndicatorNode["kind"], period: number, input: IndicatorNode["input"], minHistoryBars?: number): IndicatorNode =>
  ({ id, kind, period, input, ...(minHistoryBars !== undefined ? { minHistoryBars } : {}) });
const rawBar = { openAt: "2026-01-05T09:30:00Z", closeAt: "2026-01-05T10:00:00Z", close: 1 };
function rawDoc(indicators: unknown[], required = ["a"]) {
  return {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: "2026-01-05T09:30:00Z", end: "2026-01-05T10:00:00Z" },
    series: [{ id: "base", timeframe: "30m", bars: [rawBar] }],
    indicators,
    strategy: { requiredIndicators: required, signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
}

// R2-P1-1: overflow -> upstream DEFINED with Infinity/NaN, downstream INSUFFICIENT
{
  const bars = mkBars([1e308, 1e308, 1e308, 1e308, 1e308, 1e308]);
  const inds = [ind("up", "SMA", 2, F), ind("down", "SMA", 1, { type: "indicator", nodeId: "up" })];
  const r = analyzeWarmup(mkInput(bars, inds, ["down"]));
  const upVals = computeIndicator({ kind: "SMA", period: 2 }, bars.map(b => b.close));
  console.log("R2P1-1 upVals:", JSON.stringify(upVals), "up:", JSON.stringify(r.indicatorResults[0]), "down status:", r.indicatorResults[1]!.status, "report:", r.status, "lost:", r.warmupLostBars);
  check("R2P1-1 upstream DEFINED with Infinity values, downstream INSUFFICIENT, 100% loss",
    r.indicatorResults[0]!.status === "DEFINED" && upVals.some(v => v === Infinity) && r.indicatorResults[1]!.status === "INSUFFICIENT_HISTORY" && r.warmupLostBars === r.totalEvaluationBars);
  const emaVals = computeIndicator({ kind: "EMA", period: 2 }, [1e308, 1e308, 1e308]);
  const rsiVals = computeIndicator({ kind: "RSI_WILDER", period: 2 }, [-1e308, 1e308, -1e308, 1e308, -1e308]);
  console.log("R2P1-1 EMA2:", JSON.stringify(emaVals), "RSI2 alt:", JSON.stringify(rsiVals));
  check("R2P1-1 EMA seed overflows to Infinity; RSI alternating yields NaN/non-finite",
    emaVals.some(v => v === Infinity) && rsiVals.some(v => v !== null && !Number.isFinite(v)));
}

// R2-P1-2: child bypasses parent minHistoryBars
{
  const bars = mkBars([1, 2, 3, 4, 5, 6]);
  const inds = [ind("p", "SMA", 2, F, 5), ind("c", "SMA", 1, { type: "indicator", nodeId: "p" })];
  const r = analyzeWarmup(mkInput(bars, inds, ["c"]));
  const p = r.indicatorResults[0]!, c = r.indicatorResults[1]!;
  console.log("R2P1-2:", JSON.stringify({ pUsable: p.usableIndex, cUsable: c.usableIndex, sig: r.firstSignalBar?.index, lost: r.warmupLostBars }));
  check("R2P1-2 signal at 1 though parent declared usable at 4", p.usableIndex === 4 && c.usableIndex === 1 && r.firstSignalBar?.index === 1);
}

// R2-P1-3: chained minHist validation unit
{
  const bars30 = Array.from({ length: 30 }, (_, i) => ({
    openAt: new Date(T0 + i * STEP).toISOString(), closeAt: new Date(T0 + (i + 1) * STEP).toISOString(), close: 100 + i,
  }));
  const doc = {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: bars30[0]!.openAt, end: bars30[29]!.closeAt },
    series: [{ id: "base", timeframe: "30m", bars: bars30 }],
    indicators: [
      { id: "sma20", kind: "SMA", period: 20, input: { type: "field", seriesId: "base", field: "close" } },
      { id: "top", kind: "SMA", period: 10, input: { type: "indicator", nodeId: "sma20" }, minHistoryBars: 10 },
    ],
    strategy: { requiredIndicators: ["top"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
  const v = validateInput(doc);
  console.log("R2P1-3 validate ok:", v.ok, v.ok ? "" : JSON.stringify(v.errors));
  if (v.ok) {
    const r = analyzeWarmup(v.input!);
    const t = r.indicatorResults[1]!;
    console.log("R2P1-3:", JSON.stringify({ policy: t.stabilityPolicy, req: t.requiredHistoryBars, usable: t.usableIndex }));
    check("R2P1-3 minHist=10 accepted, USER_DECLARED label, root req 29, usable 28",
      t.stabilityPolicy === "USER_DECLARED_MIN_HISTORY" && t.requiredHistoryBars === 29 && t.usableIndex === 28);
  }
}

// R2-P1-4: malformed indicator inputs silently accepted?
{
  const cases: [string, unknown[]][] = [
    ["field ref type=ema", [{ id: "a", kind: "SMA", period: 1, input: { type: "ema", seriesId: "base", field: "close" } }]],
    ["node ref extra field=high", [
      { id: "b", kind: "SMA", period: 1, input: { type: "field", seriesId: "base", field: "close" } },
      { id: "a", kind: "SMA", period: 1, input: { type: "indicator", nodeId: "b", field: "high" } },
    ]],
    ["field ref extra nodeId", [{ id: "a", kind: "SMA", period: 1, input: { type: "field", seriesId: "base", field: "close", nodeId: "zzz" } }]],
    ["field ref wrong field=high", [{ id: "a", kind: "SMA", period: 1, input: { type: "field", seriesId: "base", field: "high" } }]],
    ["input missing type", [{ id: "a", kind: "SMA", period: 1, input: { seriesId: "base", field: "close" } }]],
  ];
  for (const [name, inds] of cases) {
    const v = validateInput(rawDoc(inds));
    console.log(`R2P1-4 ${name}: ok=${v.ok} ${v.ok ? "" : JSON.stringify(v.errors.map(e => e.code + "@" + e.path))}`);
  }
}

// R2-P1-6: one-arg exportReport nulls
{
  const r = analyzeWarmup(buildWmA());
  const one = JSON.parse(exportReport(r));
  const two = JSON.parse(exportReport(r, buildWmA()));
  console.log("R2P1-6 one-arg:", JSON.stringify({ baseSeriesId: one.baseSeriesId, evaluation: one.evaluation }), "two-arg baseSeriesId:", two.baseSeriesId);
  check("R2P1-6 documented one-arg export emits null baseSeriesId/evaluation", one.baseSeriesId === null && one.evaluation === null && two.baseSeriesId !== null);
}

// R2-P2-1: error path index after filtered declaration
{
  const doc = rawDoc([
    { id: "ok", kind: "SMA", period: 1, input: { type: "field", seriesId: "base", field: "close" } },
    { id: "bad", kind: "SMA", period: 0, input: { type: "field", seriesId: "base", field: "close" } },
    { id: "ref", kind: "SMA", period: 1, input: { type: "indicator", nodeId: "missing" } },
  ], ["ok"]);
  const v = validateInput(doc);
  console.log("R2P2-1 errors:", JSON.stringify(v.ok ? [] : v.errors.map(e => `${e.code}@${e.path}`)));
  check("R2P2-1 missing-ref error points at indicators[1] not [2]",
    !v.ok && v.errors.some(e => e.code === "MISSING_REFERENCE" && e.path.startsWith("indicators[1]")));
}

// R2-P2-5: WM-B evaluation window vs WM-A
{
  const a = buildWmA(), b = buildWmB();
  console.log("R2P2-5 WM-A eval:", new Date(a.evaluation.start).toISOString(), new Date(a.evaluation.end).toISOString(),
    "WM-B eval:", new Date(b.evaluation.start).toISOString(), new Date(b.evaluation.end).toISOString());
  const aBase = a.series.find(s => s.id === a.baseSeriesId)!;
  const bBase = b.series.find(s => s.id === b.baseSeriesId)!;
  const aDaily = a.series.find(s => s.id !== a.baseSeriesId)!;
  const bDaily = b.series.find(s => s.id !== b.baseSeriesId)!;
  console.log("R2P2-5 bars: A base", aBase.bars.length, "daily", aDaily.bars.length, "| B base", bBase.bars.length, "daily", bDaily.bars.length);
  check("R2P2-5 WM-B evaluation window differs from WM-A (spec: unchanged)", a.evaluation.start !== b.evaluation.start || a.evaluation.end !== b.evaluation.end);
}

// R2-P2-7: -0 round-trip
{
  const doc = rawDoc([{ id: "a", kind: "SMA", period: 1, input: { type: "field", seriesId: "base", field: "close" } }]);
  (doc.series[0]!.bars[0] as { close: number }).close = -0;
  const v = validateInput(doc);
  if (v.ok) {
    const before = v.input!.series[0]!.bars[0]!.close;
    const back = parseInputJson(exportInput(v.input!));
    const after = back.ok ? back.input!.series[0]!.bars[0]!.close : NaN;
    console.log("R2P2-7 Object.is before/after -0:", Object.is(before, -0), Object.is(after, -0));
    check("R2P2-7 -0 becomes +0 after round-trip", Object.is(before, -0) && !Object.is(after, -0) && after === 0);
  } else console.log("R2P2-7 validate failed", JSON.stringify(v.errors));
}

console.log(`\nTOTAL confirmed=${pass} not-confirmed=${fail}`);
