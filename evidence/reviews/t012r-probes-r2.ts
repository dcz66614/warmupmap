// T012-R coordinator round-2 area probes (local behavioral tests).
import { analyzeWarmup } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/analyze";
import { validateInput } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/validate";
import { computeInputDigest } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/report";
import { parseSeriesCsv } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/io/csv";
import { exportReport } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/io/json";
import type { Bar, IndicatorNode, WarmupInput } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/types";

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name} ${detail}`);
  cond ? pass++ : fail++;
}
const T0 = Date.UTC(2026, 0, 5, 9, 30);
const STEP = 1800_000;
function mkBars(n: number, close = (i: number) => 100 + i): Bar[] {
  return Array.from({ length: n }, (_, i) => {
    const openAt = T0 + i * STEP, closeAt = openAt + STEP;
    return { openAt, closeAt, availableAt: closeAt, close: close(i) };
  });
}
const F = { type: "field", seriesId: "base", field: "close" } as const;
function mkInput(bars: Bar[], indicators: IndicatorNode[], required: string[], evalWin?: { start: number; end: number }): WarmupInput {
  return {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: evalWin ?? { start: bars[0]!.openAt, end: bars[bars.length - 1]!.closeAt },
    series: [{ id: "base", timeframe: "30m", bars }],
    indicators,
    strategy: { requiredIndicators: required, signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
}
const ind = (id: string, kind: IndicatorNode["kind"], period: number, input: IndicatorNode["input"], minHistoryBars?: number): IndicatorNode =>
  ({ id, kind, period, input, ...(minHistoryBars !== undefined ? { minHistoryBars } : {}) });

// Q1 digest timezone-spelling invariance
{
  const mk = (tz: string, offH: number) => ({
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: `2026-01-05T${String(9 + offH).padStart(2, "0")}:30:00${tz}`, end: `2026-01-05T${String(10 + offH).padStart(2, "0")}:00:00${tz}` },
    series: [{ id: "base", timeframe: "30m", bars: [{ openAt: `2026-01-05T${String(9 + offH).padStart(2, "0")}:30:00${tz}`, closeAt: `2026-01-05T${String(10 + offH).padStart(2, "0")}:00:00${tz}`, close: 1 }] }],
    indicators: [{ id: "s", kind: "SMA", period: 1, input: { type: "field", seriesId: "base", field: "close" } }],
    strategy: { requiredIndicators: ["s"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  });
  const a = validateInput(mk("Z", 0)), b = validateInput(mk("+02:00", 2));
  check("Q1 both spellings validate", a.ok && b.ok);
  if (a.ok && b.ok) {
    const da = computeInputDigest(a.input!), db = computeInputDigest(b.input!);
    console.log("Q1 digests:", da, db);
    check("Q1 digest invariant to timezone spelling", da === db);
  }
}
// Q2 cycle + unknown required id + duplicate ids rejected
{
  const base = {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: "2026-01-05T09:30:00Z", end: "2026-01-05T10:00:00Z" },
    series: [{ id: "base", timeframe: "30m", bars: [{ openAt: "2026-01-05T09:30:00Z", closeAt: "2026-01-05T10:00:00Z", close: 1 }] }],
    indicators: [
      { id: "a", kind: "SMA", period: 2, input: { type: "indicator", nodeId: "b" } },
      { id: "b", kind: "SMA", period: 2, input: { type: "indicator", nodeId: "a" } },
    ],
    strategy: { requiredIndicators: ["a"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
  const v = validateInput(base);
  console.log("Q2 cycle validate ok:", v.ok, v.ok ? "" : JSON.stringify(v.errors.map(e => e.code)));
  if (v.ok) {
    const r = analyzeWarmup(v.input!);
    console.log("Q2 cycle analyze status:", r.status, JSON.stringify(r.indicatorResults));
    check("Q2 cycle yields INVALID_INPUT not a plausible report", r.status === "INVALID_INPUT" && r.indicatorResults.length === 0);
  } else check("Q2 cycle rejected at validate", true);
  const bad = JSON.parse(JSON.stringify(base));
  bad.indicators = [{ id: "a", kind: "SMA", period: 1, input: { type: "field", seriesId: "base", field: "close" } }];
  bad.strategy.requiredIndicators = ["nope"];
  const vb = validateInput(bad);
  check("Q2 unknown required indicator rejected", !vb.ok, vb.ok ? "" : JSON.stringify(vb.errors.map(e => e.code)));
  const dup = JSON.parse(JSON.stringify(bad));
  dup.strategy.requiredIndicators = ["a"];
  dup.indicators.push({ id: "a", kind: "EMA", period: 2, input: { type: "field", seriesId: "base", field: "close" } });
  check("Q2 duplicate indicator id rejected", !validateInput(dup).ok);
  const emptyReq = JSON.parse(JSON.stringify(bad));
  emptyReq.strategy.requiredIndicators = [];
  const ve = validateInput(emptyReq);
  console.log("Q2 empty requiredIndicators ok:", ve.ok, ve.ok ? "" : JSON.stringify(ve.errors.map(e => e.code)));
}
// Q3 evaluation window partially outside data / empty intersection
{
  const bars = mkBars(20);
  const r = analyzeWarmup(mkInput(bars, [ind("s", "SMA", 5, F)], ["s"], { start: bars[15]!.openAt, end: bars[19]!.closeAt + 10 * STEP }));
  console.log("Q3 partial window:", JSON.stringify({ total: r.totalEvaluationBars, lost: r.warmupLostBars, status: r.status, sig: r.firstSignalBar?.index }));
  check("Q3 eval bars counted by openAt in [start,end)", r.totalEvaluationBars === 5);
  const r2 = analyzeWarmup(mkInput(bars, [ind("s", "SMA", 5, F)], ["s"], { start: bars[19]!.closeAt + STEP, end: bars[19]!.closeAt + 2 * STEP }));
  console.log("Q3 empty window:", JSON.stringify({ total: r2.totalEvaluationBars, lost: r2.warmupLostBars, rate: r2.warmupLostRate, status: r2.status }));
  check("Q3 empty eval window: total 0, rate finite", r2.totalEvaluationBars === 0 && Number.isFinite(r2.warmupLostRate));
}
// Q4 signal at last bar -> NO_EXECUTABLE_BAR, eligible=1
{
  const bars = mkBars(10);
  const r = analyzeWarmup(mkInput(bars, [ind("s", "SMA", 5, F, 10)], ["s"]));
  console.log("Q4:", JSON.stringify({ sig: r.firstSignalBar?.index, exec: r.firstExecutableBar, lost: r.warmupLostBars, elig: r.signalEligibleBars, status: r.status }));
  check("Q4 signal at last bar: NO_EXECUTABLE, eligible 1", r.status === "NO_EXECUTABLE_BAR" && r.signalEligibleBars === 1 && r.warmupLostBars === 9);
}
// Q5 CSV strictness spot checks
{
  const hdr = "open_at,close_at,close\n";
  const row = "2026-01-05T09:30:00Z,2026-01-05T10:00:00Z,";
  for (const [name, csv, shouldOk] of [
    ["hex close", hdr + row + "0x10\n", false],
    ["NaN close", hdr + row + "NaN\n", false],
    ["thousands sep", hdr + row + "\"1,000\"\n", false],
    ["unknown column", "open_at,close_at,close,volume\n" + row + "1,5\n", false],
    ["plain ok", hdr + row + "1.5\n", true],
    ["empty available_at col", "open_at,close_at,available_at,close\n2026-01-05T09:30:00Z,2026-01-05T10:00:00Z,,1.5\n", true],
  ] as const) {
    const r = parseSeriesCsv(csv, { seriesId: "base", timeframe: "30m" });
    check(`Q5 CSV ${name}`, r.ok === shouldOk, r.ok ? "" : JSON.stringify(r.errors.map(e => e.code)));
  }
}
// Q6 report export completeness spot check (§7.3 fields)
{
  const bars = mkBars(30);
  const input = mkInput(bars, [ind("s", "SMA", 5, F)], ["s"]);
  const r = analyzeWarmup(input);
  const text = exportReport(r, input);
  const parsed = JSON.parse(text);
  const keys = Object.keys(parsed).sort();
  console.log("Q6 report keys:", keys.join(","));
  console.log("Q6 indicatorResult keys:", Object.keys(parsed.indicatorResults[0]).sort().join(","));
  check("Q6 rate is raw fraction", typeof parsed.warmupLostRate === "number" && parsed.warmupLostRate >= 0 && parsed.warmupLostRate <= 1);
  check("Q6 export deterministic", exportReport(r, input) === text);
}
// Q7 determinism + input not mutated
{
  const bars = mkBars(50);
  const input = mkInput(bars, [ind("a", "SMA", 5, F), ind("b", "RSI_WILDER", 5, { type: "indicator", nodeId: "a" })], ["b"]);
  const before = JSON.stringify(input);
  const r1 = analyzeWarmup(input), r2 = analyzeWarmup(input);
  check("Q7 deterministic + no input mutation", JSON.stringify(r1) === JSON.stringify(r2) && JSON.stringify(input) === before);
}
// Q8 multi-series: indicator on daily root, base 30m (WM-A shape mini)
{
  const base = mkBars(26); // two sessions of 13
  const daily: Bar[] = [0, 1].map(s => ({
    openAt: T0 + s * 13 * STEP, closeAt: T0 + (s * 13 + 13) * STEP, availableAt: T0 + (s * 13 + 13) * STEP, close: 100 + s,
  }));
  const input: WarmupInput = {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: base[0]!.openAt, end: base[25]!.closeAt },
    series: [{ id: "base", timeframe: "30m", bars: base }, { id: "daily", timeframe: "1D", bars: daily }],
    indicators: [{ id: "d", kind: "SMA", period: 2, input: { type: "field", seriesId: "daily", field: "close" } }],
    strategy: { requiredIndicators: ["d"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
  const r = analyzeWarmup(input);
  console.log("Q8:", JSON.stringify({ sig: r.firstSignalBar?.index, exec: r.firstExecutableBar?.index, lost: r.warmupLostBars, status: r.status, tf: r.indicatorResults[0]!.timeframe }));
  // daily SMA2 first defined at daily bar1 close = base bar25 closeAt -> signal 25, no exec
  check("Q8 daily gate lands on last base bar", r.firstSignalBar?.index === 25 && r.status === "NO_EXECUTABLE_BAR" && r.warmupLostBars === 25);
}
console.log(`\nTOTAL pass=${pass} fail=${fail}`);
