// T012 independent-review local behavioral tests (read-only).
import { analyzeWarmup } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/analyze";
import { validateInput } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/validate";
import { computeIndicator } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/indicators";
import { computeInputDigest } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/report";
import { executeAnalysis } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/worker/protocol";
import { buildWmA, buildWmB, buildWmE } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/fixtures/synthetic";
import type { Bar, WarmupInput } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/types";

const iso = (ms: number) => new Date(ms).toISOString();
let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name} ${detail}`);
  cond ? pass++ : fail++;
}

// ---- R1: WM-A production numbers (hand calc done separately in Python) ----
const wmA = analyzeWarmup(buildWmA());
console.log("WM-A:", JSON.stringify({ total: wmA.totalEvaluationBars, lost: wmA.warmupLostBars, rate: wmA.warmupLostRate, sig: wmA.firstSignalBar, exec: wmA.firstExecutableBar, lag: wmA.executionLagBars, status: wmA.status, eff: wmA.strategyEffectiveAt && iso(wmA.strategyEffectiveAt) }));
check("WM-A total=3380", wmA.totalEvaluationBars === 3380);
check("WM-A lost=1299", wmA.warmupLostBars === 1299);
check("WM-A rate~38.43%", Math.abs(wmA.warmupLostRate * 100 - 38.43195266272189) < 1e-9, String(wmA.warmupLostRate * 100));
check("WM-A signal idx 1299", wmA.firstSignalBar?.index === 1299);
check("WM-A exec idx 1300 lag 1", wmA.firstExecutableBar?.index === 1300 && wmA.executionLagBars === 1);
check("WM-A lost+eligible=total", wmA.warmupLostBars + wmA.signalEligibleBars === wmA.totalEvaluationBars);

const wmB = analyzeWarmup(buildWmB());
console.log("WM-B:", JSON.stringify({ total: wmB.totalEvaluationBars, lost: wmB.warmupLostBars, sig: wmB.firstSignalBar?.index, exec: wmB.firstExecutableBar?.index }));
check("WM-B lost=0", wmB.warmupLostBars === 0);

const wmE = analyzeWarmup(buildWmE());
console.log("WM-E:", JSON.stringify(wmE.indicatorResults));
check("WM-E chain firstDefined=28", wmE.indicatorResults.some(r => r.firstDefinedIndex === 28));

// ---- R2: indicator first-defined indices + EMA seed + RSI ----
const closes = Array.from({ length: 60 }, (_, i) => 100 + i);
const sma = computeIndicator({ kind: "SMA", period: 5 }, closes);
check("SMA5 firstDefined=4 val=102", sma[4] === 102 && sma[3] === null);
const ema = computeIndicator({ kind: "EMA", period: 5 }, closes);
check("EMA5 seed=SMA5=102 at idx4", ema[4] === 102);
const alpha = 2 / 6; const emaExpected5 = alpha * 105 + (1 - alpha) * 102;
check("EMA5 idx5 recursion", Math.abs((ema[5] as number) - emaExpected5) < 1e-12, `${ema[5]} vs ${emaExpected5}`);
const rsiUp = computeIndicator({ kind: "RSI_WILDER", period: 14 }, closes);
check("RSI14 rising firstDefined=14 val=100", rsiUp[14] === 100 && rsiUp[13] === null);
const rsiFlat = computeIndicator({ kind: "RSI_WILDER", period: 14 }, new Array(30).fill(7));
check("RSI14 flat=50 at idx14", rsiFlat[14] === 50);
// chained: RSI14 on SMA20 output -> p=19 -> firstDefined 33
const sma20 = computeIndicator({ kind: "SMA", period: 20 }, closes);
const rsiChain = computeIndicator({ kind: "RSI_WILDER", period: 14 }, sma20);
check("RSI14(SMA20) firstDefined=33", rsiChain[33] !== null && rsiChain[32] === null);

// ---- R3: prefix-max overshoot for pure-SMA with minHistoryBars (FINDING probe) ----
const T0 = Date.UTC(2026, 0, 5, 9, 30);
function mkBars(n: number, lateIdx: number, lateDelayMs: number): Bar[] {
  return Array.from({ length: n }, (_, i) => {
    const openAt = T0 + i * 1800_000, closeAt = openAt + 1800_000;
    return { openAt, closeAt, availableAt: closeAt + (i === lateIdx ? lateDelayMs : 0), close: 100 + i };
  });
}
function mkInput(bars: Bar[], kind: "SMA" | "EMA", period: number, minHist?: number): WarmupInput {
  return {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: bars[0]!.openAt, end: bars[bars.length - 1]!.closeAt },
    series: [{ id: "base", timeframe: "30m", bars }],
    indicators: [{ id: "ind", kind, input: { type: "field", seriesId: "base", field: "close" }, period, ...(minHist ? { minHistoryBars: minHist } : {}) }],
    strategy: { requiredIndicators: ["ind"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
}
const DAY = 86400_000;
const barsLate0 = mkBars(40, 0, 10 * DAY); // bar0 available 10 days late; all others at close
const repSMA = analyzeWarmup(mkInput(barsLate0, "SMA", 5, 11));
const rSMA = repSMA.indicatorResults[0]!;
console.log("SMA5/minHist11/late-bar0:", JSON.stringify({ firstDefinedAt: iso(rSMA.firstDefinedAt!), firstUsableAt: iso(rSMA.firstUsableAt!), usableIndex: rSMA.usableIndex, gate: iso(repSMA.strategyEffectiveAt!), signal: repSMA.firstSignalBar?.index, lost: repSMA.warmupLostBars, status: repSMA.status }));
console.log("  bar10.availableAt =", iso(barsLate0[10]!.availableAt), " bar0.availableAt =", iso(barsLate0[0]!.availableAt));
console.log("  SMA5 value at idx10 uses closes[6..10] =", closes.slice(6, 11).join(","), "mean", closes.slice(6, 11).reduce((a, b) => a + b) / 5);
check("FINDING: SMA firstUsableAt == bar0 late time (prefix-max)", rSMA.firstUsableAt === barsLate0[0]!.availableAt);
check("FINDING: window-max would be bar10.availableAt (earlier)", barsLate0[10]!.availableAt < (rSMA.firstUsableAt as number));
const repEMA = analyzeWarmup(mkInput(barsLate0, "EMA", 5, 11));
console.log("EMA5/minHist11/late-bar0 firstUsableAt:", iso(repEMA.indicatorResults[0]!.firstUsableAt!), "(EMA consumes 0..10, prefix-max correct here)");
// no-lookahead direction: late bar INSIDE window must delay (prefix-max does; literal 6.5 would not)
const barsLate8 = mkBars(40, 8, 2 * DAY);
const repIn = analyzeWarmup(mkInput(barsLate8, "SMA", 5, 11));
console.log("SMA5/minHist11/late-bar8 firstUsableAt:", iso(repIn.indicatorResults[0]!.firstUsableAt!), "bar8.avail:", iso(barsLate8[8]!.availableAt), "bar10.avail:", iso(barsLate8[10]!.availableAt));
check("no-lookahead: late in-window bar delays usable", repIn.indicatorResults[0]!.firstUsableAt === barsLate8[8]!.availableAt);

// ---- R4: chained requiredHistoryBars semantics (FINDING probe) ----
const chainInput: WarmupInput = {
  schema: "warmupmap.spec/1", baseSeriesId: "base",
  evaluation: { start: T0, end: T0 + 40 * 1800_000 },
  series: [{ id: "base", timeframe: "30m", bars: mkBars(40, -1, 0) }],
  indicators: [
    { id: "sma20", kind: "SMA", input: { type: "field", seriesId: "base", field: "close" }, period: 20 },
    { id: "sma10of20", kind: "SMA", input: { type: "indicator", nodeId: "sma20" }, period: 10 },
  ],
  strategy: { requiredIndicators: ["sma10of20"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
};
const repChain = analyzeWarmup(chainInput);
console.log("CHAIN:", JSON.stringify(repChain.indicatorResults.map(r => ({ id: r.id, req: r.requiredHistoryBars, fd: r.firstDefinedIndex, usable: r.usableIndex }))));
check("FINDING: chained requiredHistoryBars=10 but usableIndex+1=29 root bars", repChain.indicatorResults[1]!.requiredHistoryBars === 10 && repChain.indicatorResults[1]!.usableIndex === 28);

// ---- R5: validate year<100 (FINDING probe) ----
const rawYear = {
  schema: "warmupmap.spec/1", baseSeriesId: "b",
  evaluation: { start: "0099-01-01T00:00:00Z", end: "0099-01-02T00:00:00Z" },
  series: [{ id: "b", timeframe: "1D", bars: [{ openAt: "0099-01-01T00:00:00Z", closeAt: "0099-01-01T12:00:00Z", close: 1 }] }],
  indicators: [{ id: "i", kind: "SMA", input: { seriesId: "b", field: "close" }, period: 1 }],
  strategy: { requiredIndicators: ["i"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
};
const vy = validateInput(rawYear);
console.log("YEAR0099:", JSON.stringify({ ok: vy.ok, openAtMs: vy.input?.series[0]?.bars[0]?.openAt, asIso: vy.input ? iso(vy.input.series[0]!.bars[0]!.openAt) : null }));
check("FINDING: year 0099 parsed as 1999 (Date.UTC 0-99 mapping)", vy.ok && iso(vy.input!.series[0]!.bars[0]!.openAt).startsWith("1999"));

// ---- R6: validate spot checks ----
function rawWith(mut: (r: any) => void) {
  const r: any = JSON.parse(JSON.stringify({
    schema: "warmupmap.spec/1", baseSeriesId: "b",
    evaluation: { start: "2026-01-05T09:30:00Z", end: "2026-01-06T09:30:00Z" },
    series: [
      { id: "b", timeframe: "30m", bars: [{ openAt: "2026-01-05T09:30:00Z", closeAt: "2026-01-05T10:00:00Z", close: 1 }, { openAt: "2026-01-05T10:00:00Z", closeAt: "2026-01-05T10:30:00Z", close: 2 }] },
      { id: "d", timeframe: "1D", bars: [{ openAt: "2026-01-05T09:30:00Z", closeAt: "2026-01-05T16:00:00Z", close: 1 }] },
    ],
    indicators: [{ id: "i", kind: "SMA", input: { seriesId: "d", field: "close" }, period: 1 }],
    strategy: { requiredIndicators: ["i"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  }));
  mut(r); return r;
}
const codes = (r: any) => validateInput(r).errors.map(e => e.code);
check("cross-tf declared rejected", codes(rawWith(r => { r.indicators[0].timeframe = "30m"; })).includes("CROSS_TIMEFRAME_EDGE"));
check("missing tz rejected", codes(rawWith(r => { r.series[0].bars[0].openAt = "2026-01-05T09:30:00"; })).includes("MISSING_TIMEZONE"));
check("overlap rejected", codes(rawWith(r => { r.series[0].bars[1].openAt = "2026-01-05T09:45:00Z"; })).includes("BARS_OVERLAP"));
check("dup openAt rejected", codes(rawWith(r => { r.series[0].bars[1].openAt = "2026-01-05T09:30:00Z"; r.series[0].bars[1].closeAt = "2026-01-05T11:00:00Z"; })).includes("BARS_NOT_INCREASING"));
check("avail<close rejected", codes(rawWith(r => { r.series[0].bars[0].availableAt = "2026-01-05T09:45:00Z"; })).includes("TIME_ORDER"));
check("minHist<formula rejected", codes(rawWith(r => { r.indicators[0].period = 5; r.indicators[0].minHistoryBars = 3; })).includes("MIN_HISTORY_TOO_SMALL"));
check("cycle rejected", codes(rawWith(r => { r.indicators.push({ id: "j", kind: "SMA", input: { nodeId: "j" }, period: 2 }); })).includes("CYCLE_DETECTED"));
check("Feb30 rejected", codes(rawWith(r => { r.series[0].bars[0].openAt = "2026-02-30T09:30:00Z"; })).includes("INVALID_TIME"));
check("offset +01:00 == Z ms", (() => { const a = validateInput(rawWith(() => {})); const b = validateInput(rawWith(r => { r.series[0].bars[0].openAt = "2026-01-05T10:30:00+01:00"; })); return a.ok && b.ok && a.input!.series[0]!.bars[0]!.openAt === b.input!.series[0]!.bars[0]!.openAt; })());

// ---- R7: digest determinism + tz-spelling invariance ----
const inA = buildWmA();
check("digest deterministic", computeInputDigest(inA) === computeInputDigest(structuredClone(inA)));
const d1 = validateInput(rawWith(() => {})); const d2 = validateInput(rawWith(r => { r.series[0].bars[0].openAt = "2026-01-05T10:30:00+01:00"; }));
check("digest tz-spelling invariant", d1.ok && d2.ok && computeInputDigest(d1.input!) === computeInputDigest(d2.input!));

// ---- R8: worker pipeline identity (executeAnalysis vs analyzeWarmup direct) ----
const out = executeAnalysis(buildWmA());
check("executeAnalysis ok", out.ok);
if (out.ok) check("executeAnalysis report == analyzeWarmup report", JSON.stringify(out.report) === JSON.stringify(analyzeWarmup(buildWmA())));
const outNM = executeAnalysis(mkInput(barsLate0, "SMA", 5, 11));
check("executeAnalysis non-monotonic == direct", outNM.ok && JSON.stringify(outNM.report) === JSON.stringify(repSMA));

// ---- R9: signal/exec edge cases ----
const repLast = analyzeWarmup(mkInput(mkBars(11, -1, 0), "SMA", 5, 11)); // usable idx10 = last bar
console.log("SIGNAL-LAST:", JSON.stringify({ status: repLast.status, sig: repLast.firstSignalBar?.index, exec: repLast.firstExecutableBar, lost: repLast.warmupLostBars, elig: repLast.signalEligibleBars }));
check("signal on last bar -> NO_EXECUTABLE_BAR, lost=10", repLast.status === "NO_EXECUTABLE_BAR" && repLast.warmupLostBars === 10 && repLast.signalEligibleBars === 1);
// eval window boundaries: openAt==end excluded, openAt==start included
const b40 = mkBars(40, -1, 0);
const winInput = mkInput(b40, "SMA", 5); winInput.evaluation = { start: b40[5]!.openAt, end: b40[10]!.openAt };
const repWin = analyzeWarmup(winInput);
console.log("WINDOW:", JSON.stringify({ total: repWin.totalEvaluationBars, lost: repWin.warmupLostBars, sig: repWin.firstSignalBar?.index }));
check("window [open5,open10) total=5, signal idx4 pre-window -> lost 0", repWin.totalEvaluationBars === 5 && repWin.warmupLostBars === 0 && repWin.firstSignalBar?.index === 4);

// ---- R10: executeAnalysis vs analyzeWarmup timing on 50k workload ----
function buildWorkload() {
  const MIN = 60000; const t0 = Date.UTC(2026, 0, 5, 9, 30);
  const mk = (count: number, ratio: number, id: string, tf: string) => ({ id, timeframe: tf, bars: Array.from({ length: count }, (_, i) => { const o = t0 + i * ratio * 30 * MIN; return { openAt: o, closeAt: o + ratio * 30 * MIN, availableAt: o + ratio * 30 * MIN, close: 100 + (i % 97) }; }) });
  const base = mk(50000, 1, "base-30m", "30m"); const inf = mk(10000, 5, "informative", "1D");
  const kinds = ["SMA", "EMA", "RSI_WILDER"] as const; const inds: any[] = []; const req: string[] = [];
  for (let c = 0; c < 4; c++) { const sid = c % 2 === 0 ? "informative" : "base-30m"; for (let i = 0; i < 8; i++) inds.push({ id: `chain-${c}-${i}`, kind: kinds[i % 3], input: i === 0 ? { type: "field", seriesId: sid, field: "close" } : { type: "indicator", nodeId: `chain-${c}-${i - 1}` }, period: [200, 100, 50, 20, 14, 10, 5, 5][i] }); req.push(`chain-${c}-7`); }
  return { schema: "warmupmap.spec/1", baseSeriesId: "base-30m", evaluation: { start: base.bars[0]!.openAt, end: base.bars[base.bars.length - 1]!.closeAt }, series: [base, inf], indicators: inds, strategy: { requiredIndicators: req, signalTiming: "bar_close", executionTiming: "next_bar_open" } } as WarmupInput;
}
const wl = buildWorkload();
function timeit(label: string, fn: () => void, runs = 10) {
  fn(); fn(); const ts: number[] = [];
  for (let i = 0; i < runs; i++) { const s = performance.now(); fn(); ts.push(performance.now() - s); }
  ts.sort((a, b) => a - b); console.log(`TIMING ${label}: p50=${ts[5]!.toFixed(1)}ms p95~max=${ts[ts.length - 1]!.toFixed(1)}ms all=[${ts.map(t => t.toFixed(0)).join(",")}]`);
}
timeit("analyzeWarmup 50k", () => analyzeWarmup(wl));
timeit("executeAnalysis 50k (worker pipeline incl. revalidate)", () => executeAnalysis(wl));

console.log(`\nTOTAL: ${pass} pass, ${fail} fail`);
