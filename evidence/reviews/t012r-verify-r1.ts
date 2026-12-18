// T012-R coordinator verification of Codex round-1 findings (local behavioral tests).
import { analyzeWarmup } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/analyze";
import { validateInput } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/validate";
import { parseInputJson, exportInput, isoFromMs } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/io/json";
import { computeIndicator } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/indicators";
import { executeAnalysis } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/worker/protocol";
import type { Bar, IndicatorNode, WarmupInput } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/types";

const iso = (ms: number) => new Date(ms).toISOString();
let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = "") {
  console.log(`${cond ? "CONFIRMED" : "NOT-CONFIRMED"} ${name} ${detail}`);
  cond ? pass++ : fail++;
}
const T0 = Date.UTC(2026, 0, 5, 9, 30);
const STEP = 1800_000, DAY = 86400_000;
function mkBarsFromCloses(closes: number[], late: Record<number, number> = {}): Bar[] {
  return closes.map((close, i) => {
    const openAt = T0 + i * STEP, closeAt = openAt + STEP;
    return { openAt, closeAt, availableAt: closeAt + (late[i] ?? 0), close };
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

// ---- R1-P0: SMA(1) rolling-sum retains bar0 dependence ----
{
  const vA = computeIndicator({ kind: "SMA", period: 1 }, [2 ** 53 - 1, 1, 1]);
  const vB = computeIndicator({ kind: "SMA", period: 1 }, [2 ** 53, 1, 1]);
  console.log("P0 SMA1 values:", JSON.stringify({ A: vA, B: vB }));
  check("P0 SMA(1) value at idx1 depends on bar0 close", vA[1] === 1 && vB[1] === 0);
  // gate: bar0 late, minHist=2 -> usable idx1, window = {1}; gate opens at bar1 avail
  const bars = mkBarsFromCloses([2 ** 53, 1, 1, 1], { 0: 10 * DAY });
  const r = analyzeWarmup(mkInput(bars, [ind("s", "SMA", 1, F, 2)], ["s"]));
  const s = r.indicatorResults[0]!;
  console.log("P0 gate:", JSON.stringify({ fua: iso(s.firstUsableAt!), b1: iso(bars[1]!.availableAt), b0: iso(bars[0]!.availableAt), status: r.status, sig: r.firstSignalBar?.index }));
  check("P0 gate opens at bar1 while SMA1 value at 1 is contaminated by bar0", s.firstUsableAt === bars[1]!.availableAt && vB[1] === 0);
  // downstream visibility: SMA1 -> SMA2 chain value at idx2 uses SMA1[1]=0 vs 1
  const chain = computeIndicator({ kind: "SMA", period: 2 }, vB);
  const chainA = computeIndicator({ kind: "SMA", period: 2 }, vA);
  console.log("P0 chained SMA2(SMA1) idx2:", chain[2], "vs uncontaminated", chainA[2]);
  check("P0 contamination propagates to chained values", chain[2] !== chainA[2]);
}

// ---- R1-P1a: EMA(1)/RSI(1) unnecessary prefix wait ----
{
  const bars = mkBarsFromCloses([10, 20, 30, 40, 50, 60], { 0: 10 * DAY });
  const rE = analyzeWarmup(mkInput(bars, [ind("e", "EMA", 1, F, 3)], ["e"]));
  const rR = analyzeWarmup(mkInput(bars, [ind("r", "RSI_WILDER", 1, F, 3)], ["r"]));
  console.log("P1a EMA1:", JSON.stringify({ fua: iso(rE.indicatorResults[0]!.firstUsableAt!), b0: iso(bars[0]!.availableAt), b2: iso(bars[2]!.availableAt), status: rE.status, lost: rE.warmupLostBars }));
  console.log("P1a RSI1:", JSON.stringify({ fua: iso(rR.indicatorResults[0]!.firstUsableAt!), status: rR.status, lost: rR.warmupLostBars }));
  check("P1a EMA(1) waits for bar0 though value=input", rE.indicatorResults[0]!.firstUsableAt === bars[0]!.availableAt);
  check("P1a RSI(1) waits for bar0 though it needs only bars k-1,k", rR.indicatorResults[0]!.firstUsableAt === bars[0]!.availableAt);
  const rsi1 = computeIndicator({ kind: "RSI_WILDER", period: 1 }, [10, 20, 30, 40]);
  const rsi1b = computeIndicator({ kind: "RSI_WILDER", period: 1 }, [999, 20, 30, 40]);
  console.log("P1a RSI1 values:", JSON.stringify({ a: rsi1, b: rsi1b }));
  check("P1a RSI(1) value at idx2 independent of bar0", rsi1[2] === rsi1b[2] && rsi1[2] === 100);
}

// ---- R1-P1b: overflow interior gap -> READY with null usable value ----
{
  const closes = [1, 1, Number.MAX_VALUE, Number.MAX_VALUE, ...new Array(1024).fill(1)];
  const bars = mkBarsFromCloses(closes, { 0: 10 * DAY });
  const inds = [ind("p", "SMA", 2, F), ind("c", "SMA", 2, { type: "indicator", nodeId: "p" }, 4)];
  const r = analyzeWarmup(mkInput(bars, inds, ["c"]));
  const c = r.indicatorResults[1]!, p = r.indicatorResults[0]!;
  const parentVals = computeIndicator({ kind: "SMA", period: 2 }, closes);
  const childVals = computeIndicator({ kind: "SMA", period: 2 }, parentVals);
  console.log("P1b parent[1..5]:", JSON.stringify(parentVals.slice(1, 6)), "child[2..5]:", JSON.stringify(childVals.slice(2, 6)));
  console.log("P1b:", JSON.stringify({ pStatus: p.status, cStatus: c.status, cUsable: c.usableIndex, cFua: c.firstUsableAt && iso(c.firstUsableAt), reportStatus: r.status, sig: r.firstSignalBar?.index, childValAtUsable: childVals[c.usableIndex as number] }));
  check("P1b child value at usableIndex is null yet status DEFINED/READY",
    childVals[c.usableIndex as number] === null && c.status === "DEFINED" && r.status === "READY");
}

// ---- R1-P2a: requiredHistoryBars underreport after overflow ----
{
  const closes = [Number.MAX_VALUE, Number.MAX_VALUE, ...new Array(1024).fill(1)];
  const bars = mkBarsFromCloses(closes);
  const inds = [ind("p", "SMA", 2, F), ind("c", "SMA", 2, { type: "indicator", nodeId: "p" }, 4)];
  const r = analyzeWarmup(mkInput(bars, inds, ["c"]));
  const c = r.indicatorResults[1]!;
  console.log("P2a:", JSON.stringify({ cStatus: c.status, usable: c.usableIndex, req: c.requiredHistoryBars, fdi: c.firstDefinedIndex }));
  check("P2a DEFINED with usableIndex=1025 but requiredHistoryBars=4", c.status === "DEFINED" && c.usableIndex === 1025 && c.requiredHistoryBars === 4);
}

// ---- R1-P1c: year-zero offset round-trip ----
{
  const raw = {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: "0000-01-01T00:30:00+01:00", end: "0000-01-01T02:00:00+01:00" },
    series: [{ id: "base", timeframe: "30m", bars: [
      { openAt: "0000-01-01T00:30:00+01:00", closeAt: "0000-01-01T01:00:00+01:00", close: 1 },
      { openAt: "0000-01-01T01:00:00+01:00", closeAt: "0000-01-01T01:30:00+01:00", close: 2 },
    ] }],
    indicators: [{ id: "s", kind: "SMA", period: 1, input: { type: "field", seriesId: "base", field: "close" } }],
    strategy: { requiredIndicators: ["s"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
  const v = validateInput(raw);
  console.log("P1c validate ok:", v.ok, v.ok ? "" : JSON.stringify(v.errors));
  if (v.ok) {
    const ms = v.input!.series[0]!.bars[0]!.openAt;
    console.log("P1c ms:", ms, "isoFromMs:", isoFromMs(ms));
    const text = exportInput(v.input!);
    const back = parseInputJson(text);
    console.log("P1c reimport ok:", back.ok, back.ok ? "" : JSON.stringify(back.errors));
    check("P1c export emits signed year parser rejects", !back.ok);
    const exec = executeAnalysis(v.input!);
    console.log("P1c executeAnalysis ok:", exec.ok, exec.ok ? "" : JSON.stringify(exec.errors));
    check("P1c worker revalidation rejects valid parsed input", !exec.ok);
  }
  // upper end: year 10000 crossing
  const raw2 = JSON.parse(JSON.stringify(raw));
  raw2.evaluation = { start: "9999-12-31T23:00:00-02:00", end: "9999-12-31T23:59:00-02:00" };
  raw2.series[0].bars = [
    { openAt: "9999-12-31T23:00:00-02:00", closeAt: "9999-12-31T23:30:00-02:00", close: 1 },
    { openAt: "9999-12-31T23:30:00-02:00", closeAt: "9999-12-31T23:59:00-02:00", close: 2 },
  ];
  const v2 = validateInput(raw2);
  console.log("P1c-9999 validate ok:", v2.ok);
  if (v2.ok) {
    const text2 = exportInput(v2.input!);
    const back2 = parseInputJson(text2);
    console.log("P1c-9999 iso:", isoFromMs(v2.input!.series[0]!.bars[0]!.openAt), "reimport ok:", back2.ok);
    check("P1c year-10000 crossing also breaks round-trip", !back2.ok);
  }
}

// ---- R1-P1d: byte cap vs schema-valid documents ----
{
  const doc = JSON.stringify({
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: "2026-01-05T09:30:00Z", end: "2026-01-05T10:00:00Z" },
    series: [{ id: "base", timeframe: "30m", bars: [{ openAt: "2026-01-05T09:30:00Z", closeAt: "2026-01-05T10:00:00Z", close: 1 }] }],
    indicators: [{ id: "s", kind: "SMA", period: 1, input: { type: "field", seriesId: "base", field: "close" } }],
    strategy: { requiredIndicators: ["s"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  });
  const limit = 128 * 1024 * 1024;
  const padded = doc + " ".repeat(limit - doc.length);
  const rOk = parseInputJson(padded);
  const rOver = parseInputJson(padded + " ");
  console.log("P1d at-limit ok:", rOk.ok, "over-limit:", rOver.ok ? "ok" : JSON.stringify(rOver.errors));
  check("P1d whitespace-padded valid doc rejected over cap", rOk.ok && !rOver.ok && rOver.errors[0]!.code === "INPUT_TOO_LARGE");
  // realistic max-size: 500k bars pretty-printed 2-space with explicit availableAt and 24-char closes
  const barObj = { openAt: "2026-01-05T09:30:00.000Z", closeAt: "2026-01-05T10:00:00.000Z", availableAt: "2026-01-05T10:00:00.000Z", close: 123456789.123456789 };
  const prettyBar = JSON.stringify(barObj, null, 2);
  const est2 = (prettyBar.length + 8) * 500000; // + indent/comma approx
  const barObj4 = JSON.stringify(barObj, null, 4);
  const est4 = (barObj4.length + 12) * 500000;
  console.log(`P1d pretty bar 2sp=${prettyBar.length}B est500k=${(est2/1048576).toFixed(1)}MiB; 4sp=${barObj4.length}B est=${(est4/1048576).toFixed(1)}MiB; cap=128MiB`);
}

console.log(`\nTOTAL confirmed=${pass} not-confirmed=${fail}`);
