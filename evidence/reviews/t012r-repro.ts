// T012-R coordinator independent local behavioral tests (read-only).
// Verifies FIX-T012 closures from first principles, not via the test suite.
import { analyzeWarmup } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/analyze";
import { validateInput, importTextSizeError, LIMITS } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/validate";
import { parseInputJson, exportInput, isoFromMs } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/io/json";
import { computeIndicator } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/indicators";
import type { Bar, IndicatorNode, WarmupInput } from "/home/hatch/workspace/p051-establishment/P051-WarmupMap/src/core/types";

const iso = (ms: number) => new Date(ms).toISOString();
let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name} ${detail}`);
  cond ? pass++ : fail++;
}
const T0 = Date.UTC(2026, 0, 5, 9, 30);
const STEP = 1800_000, DAY = 86400_000;
function mkBars(n: number, late: Record<number, number> = {}): Bar[] {
  return Array.from({ length: n }, (_, i) => {
    const openAt = T0 + i * STEP, closeAt = openAt + STEP;
    return { openAt, closeAt, availableAt: closeAt + (late[i] ?? 0), close: 100 + i };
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

// V1: depth-3 SMA chain. SMA3(SMA3(SMA3)) value at k consumes root bars k-6..k.
// minHist=20 -> usable k=19, true window 13..19.
const chain3 = (minHist?: number) => [
  ind("a", "SMA", 3, F), ind("b", "SMA", 3, { type: "indicator", nodeId: "a" }),
  ind("c", "SMA", 3, { type: "indicator", nodeId: "b" }, minHist),
];
{
  const bars = mkBars(40, { 5: 10 * DAY }); // late bar5: outside window 13..19
  const r = analyzeWarmup(mkInput(bars, chain3(20), ["c"]));
  const c = r.indicatorResults[2]!;
  console.log("V1a depth3 late-outside:", JSON.stringify({ fua: iso(c.firstUsableAt!), b19: iso(bars[19]!.availableAt), fda: iso(c.firstDefinedAt!), sig: r.firstSignalBar?.index, lost: r.warmupLostBars, status: r.status }));
  check("V1a late bar outside depth-3 window does not delay", c.firstUsableAt === bars[19]!.availableAt);
  check("V1a firstDefinedAt still sees late bar5 (window 0..6)", c.firstDefinedAt === bars[5]!.availableAt);
  check("V1a gate uses firstUsableAt not firstDefinedAt", r.strategyEffectiveAt === c.firstUsableAt && (c.firstDefinedAt as number) > (c.firstUsableAt as number));
  check("V1a signal at 19, lost 19", r.firstSignalBar?.index === 19 && r.warmupLostBars === 19);
}
{
  const bars = mkBars(40, { 15: 2 * DAY }); // late bar15: inside window 13..19
  const r = analyzeWarmup(mkInput(bars, chain3(20), ["c"]));
  const c = r.indicatorResults[2]!;
  console.log("V1b depth3 late-inside:", JSON.stringify({ fua: iso(c.firstUsableAt!), b15: iso(bars[15]!.availableAt), sig: r.firstSignalBar?.index, lost: r.warmupLostBars }));
  check("V1b late bar inside depth-3 window delays to its availableAt", c.firstUsableAt === bars[15]!.availableAt);
  // signal = first bar with closeAt >= bar15.avail = bar15.closeAt+2d -> bar index 15+96=111 > 39 -> none
  check("V1b no signal within 40 bars", r.firstSignalBar === null && r.status === "NO_EXECUTABLE_BAR");
}

// V2: SMA5(RSI5): RSI consumes full prefix -> SMA window start recurses to 0.
{
  const bars = mkBars(60, { 0: 10 * DAY });
  const inds = [ind("rsi", "RSI_WILDER", 5, F), ind("sma", "SMA", 5, { type: "indicator", nodeId: "rsi" }, 30)];
  const r = analyzeWarmup(mkInput(bars, inds, ["sma"]));
  const s = r.indicatorResults[1]!;
  console.log("V2 SMA(RSI) late bar0:", JSON.stringify({ fua: iso(s.firstUsableAt!), b0: iso(bars[0]!.availableAt), usable: s.usableIndex }));
  check("V2 SMA-of-RSI keeps full prefix (late bar0 delays)", s.firstUsableAt === bars[0]!.availableAt);
}
// V3: RSI5(SMA5) and EMA5(SMA5): recurrence starts at parent's first value (idx4, window 0..4) -> depStart 0.
for (const kind of ["RSI_WILDER", "EMA"] as const) {
  const bars = mkBars(60, { 0: 10 * DAY });
  const inds = [ind("sma", "SMA", 5, F), ind("top", kind, 5, { type: "indicator", nodeId: "sma" }, 30)];
  const r = analyzeWarmup(mkInput(bars, inds, ["top"]));
  const t = r.indicatorResults[1]!;
  console.log(`V3 ${kind}(SMA) late bar0:`, JSON.stringify({ fua: iso(t.firstUsableAt!), usable: t.usableIndex }));
  check(`V3 ${kind}-of-SMA keeps full prefix`, t.firstUsableAt === bars[0]!.availableAt);
}
// V4: SMA(1) window = current bar only; EMA(1) production = full prefix (conservative).
{
  const bars = mkBars(40, { 0: 10 * DAY });
  const rS = analyzeWarmup(mkInput(bars, [ind("s", "SMA", 1, F, 11)], ["s"]));
  check("V4 SMA1 window is current bar only", rS.indicatorResults[0]!.firstUsableAt === bars[10]!.availableAt);
  const rE = analyzeWarmup(mkInput(bars, [ind("e", "EMA", 1, F, 11)], ["e"]));
  const ema1vals = computeIndicator({ kind: "EMA", period: 1 }, bars.map(b => b.close));
  console.log("V4 EMA1:", JSON.stringify({ fua: iso(rE.indicatorResults[0]!.firstUsableAt!), val10: ema1vals[10], close10: bars[10]!.close }));
  check("V4 EMA1 value equals current input (math)", ema1vals[10] === bars[10]!.close);
  console.log(`  EMA1 firstUsableAt dragged by bar0? ${rE.indicatorResults[0]!.firstUsableAt === bars[0]!.availableAt} (conservative full-prefix per ADR-002)`);
}
// V5: monotonic equivalence: firstUsableAt == bars[usable].availableAt
{
  const bars = mkBars(50).map((b, i) => ({ ...b, availableAt: b.closeAt + i * 1000 })); // non-decreasing, increasing
  const r = analyzeWarmup(mkInput(bars, chain3(25), ["c"]));
  const c = r.indicatorResults[2]!;
  check("V5 monotonic: window max == last element", c.firstUsableAt === bars[c.usableIndex as number]!.availableAt && c.firstDefinedAt === bars[c.firstDefinedIndex as number]!.availableAt);
}
// V6: single bar / segment tree n=1
{
  const bars = mkBars(1);
  const r = analyzeWarmup(mkInput(bars, [ind("s", "SMA", 1, F)], ["s"]));
  check("V6 n=1 SMA1 defined at bar0", r.indicatorResults[0]!.firstDefinedAt === bars[0]!.availableAt && r.indicatorResults[0]!.status === "DEFINED");
}

// V7: year domain
function rawWithOpen(openAt: string, closeAt: string) {
  return {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: openAt, end: closeAt },
    series: [{ id: "base", timeframe: "30m", bars: [{ openAt, closeAt, close: 1 }] }],
    indicators: [{ id: "s", kind: "SMA", period: 1, input: { type: "field", seriesId: "base", field: "close" } }],
    strategy: { requiredIndicators: ["s"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
}
{
  const v = validateInput(rawWithOpen("0000-01-01T00:30:00+01:00", "0000-01-01T01:00:00+01:00"));
  // 0000-01-01T00:30+01:00 = -1 day +23:30 in year -1... = epoch ms of 0000-01-01T00:00Z minus 30min
  const expected = -62167219200000 - 1800000;
  console.log("V7a:", JSON.stringify(v.ok ? { ms: v.input!.series[0]!.bars[0]!.openAt, expected } : v.errors));
  check("V7a offset crossing into previous year", v.ok && v.input!.series[0]!.bars[0]!.openAt === expected);
  const v2 = validateInput(rawWithOpen("0099-12-31T23:00:00-02:00", "0100-01-01T02:00:00-02:00"));
  const exp2 = -59042995200000 + 364 * DAY + 23 * 3600000 + 2 * 3600000; // 0099-01-01Z +364d +25h = 0100-01-01T01:00Z
  console.log("V7b:", JSON.stringify(v2.ok ? { ms: v2.input!.series[0]!.bars[0]!.openAt, exp2 } : v2.errors));
  check("V7b offset crossing into year 0100", v2.ok && v2.input!.series[0]!.bars[0]!.openAt === exp2);
  const v3 = validateInput(rawWithOpen("0000-02-29T00:00:00Z", "0000-02-29T00:30:00Z"));
  check("V7c year 0 leap Feb29 accepted, ms=-62162121600000", v3.ok && v3.input!.series[0]!.bars[0]!.openAt === -62162121600000);
  const v4 = validateInput(rawWithOpen("0099-02-29T00:00:00Z", "0099-02-29T00:30:00Z"));
  check("V7d 0099 Feb29 rejected", !v4.ok);
  // round-trip: export a 0099 input and reparse
  const v5 = validateInput(rawWithOpen("0099-06-15T12:00:00Z", "0099-06-15T12:30:00Z"));
  if (v5.ok) {
    const text = exportInput(v5.input!);
    const back = parseInputJson(text);
    console.log("V7e export contains 0099:", text.includes("0099"), "contains 1999:", text.includes("1999"), "isoFromMs:", isoFromMs(v5.input!.series[0]!.bars[0]!.openAt));
    check("V7e round-trip deep equal", back.ok && JSON.stringify(back.input) === JSON.stringify(v5.input!));
  } else check("V7e setup valid", false);
}

// V8: requiredHistoryBars boundaries
{
  const bars5 = mkBars(5);
  const r = analyzeWarmup(mkInput(bars5, chain3(), ["c"]));
  console.log("V8a undefined depth3 on 5 bars:", JSON.stringify(r.indicatorResults.map(x => ({ id: x.id, req: x.requiredHistoryBars, st: x.status }))));
  check("V8a undefined chain req propagates 3/5/7", r.indicatorResults.map(x => x.requiredHistoryBars).join(",") === "3,5,7");
  const bars40 = mkBars(40);
  const r2 = analyzeWarmup(mkInput(bars40, [ind("s", "SMA", 5, F, 30)], ["s"]));
  const s2 = r2.indicatorResults[0]!;
  check("V8b minHist dominates: req=30=usable+1", s2.requiredHistoryBars === 30 && s2.usableIndex === 29 && s2.status === "DEFINED");
  const r3 = analyzeWarmup(mkInput(bars40, [ind("s", "SMA", 5, F, 50)], ["s"]));
  const s3 = r3.indicatorResults[0]!;
  console.log("V8c minHist beyond data:", JSON.stringify({ req: s3.requiredHistoryBars, usable: s3.usableIndex, st: s3.status, fua: s3.firstUsableAt }));
  check("V8c OOR: req=50, usable=49, INSUFFICIENT, fua null", s3.requiredHistoryBars === 50 && s3.usableIndex === 49 && s3.status === "INSUFFICIENT_HISTORY" && s3.firstUsableAt === null);
  // chained minHist below root requirement but >= own formula: SMA10(SMA20) minHist=15
  const raw = {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: iso(T0), end: iso(T0 + 40 * STEP) },
    series: [{ id: "base", timeframe: "30m", bars: mkBars(40).map(b => ({ openAt: iso(b.openAt), closeAt: iso(b.closeAt), close: b.close })) }],
    indicators: [
      { id: "sma20", kind: "SMA", period: 20, input: { type: "field", seriesId: "base", field: "close" } },
      { id: "top", kind: "SMA", period: 10, input: { type: "indicator", nodeId: "sma20" }, minHistoryBars: 15 },
    ],
    strategy: { requiredIndicators: ["top"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
  const v = validateInput(raw);
  console.log("V8d chained minHist=15 validate:", v.ok ? "ok" : JSON.stringify(v.errors));
  if (v.ok) {
    const rr = analyzeWarmup(v.input!);
    const t = rr.indicatorResults[1]!;
    console.log("V8d:", JSON.stringify({ req: t.requiredHistoryBars, usable: t.usableIndex }));
    check("V8d req stays root 29 despite minHist 15", t.requiredHistoryBars === 29 && t.usableIndex === 28);
  }
  const rawBad = JSON.parse(JSON.stringify(raw)); rawBad.indicators[1].minHistoryBars = 5;
  const vb = validateInput(rawBad);
  check("V8e minHist below own formula (5<10) rejected", !vb.ok);
}

// V9: import guard byte counting
{
  const limit = LIMITS.maxImportTextBytes;
  // 2-byte chars: len*3 > limit but bytes = 2*len <= limit -> must pass (exact-count path)
  const n = Math.floor(limit / 3) + 1000;
  const t2 = "é".repeat(n);
  check("V9a 2-byte text under byte limit passes", importTextSizeError(t2) === null, `units=${t2.length} bytes=${2 * n}`);
  const nOver = Math.floor(limit / 2) + 1000;
  const tOver = "é".repeat(nOver);
  const e = importTextSizeError(tOver);
  check("V9b 2-byte text over byte limit rejected with byte count", e !== null && e.code === "INPUT_TOO_LARGE" && e.message.includes(String(2 * nOver)));
  // surrogate pairs: 4 bytes / 2 units; fast-path bound 3/unit = 6 >= 4 OK
  const tPair = "😀".repeat(Math.floor(limit / 3) + 1000);
  const ePair = importTextSizeError(tPair);
  console.log("V9c surrogate-pair text:", JSON.stringify({ units: tPair.length, bytes: new TextEncoder().encode(tPair).length, err: ePair?.code ?? null }));
  check("V9c surrogate pairs counted exactly (bytes>limit here)", ePair !== null);
  const tPairOk = "😀".repeat(Math.floor(limit / 4) - 1000);
  check("V9d surrogate pairs under limit pass", importTextSizeError(tPairOk) === null);
  // lone surrogate: TextEncoder -> U+FFFD 3 bytes; bound 3/unit exact
  const tLone = "\uD800".repeat(Math.floor(limit / 3) + 1000);
  check("V9e lone surrogates over limit rejected", importTextSizeError(tLone) !== null);
  // exact boundary ASCII
  check("V9f exactly at limit passes", importTextSizeError("a".repeat(limit)) === null);
  check("V9g one over limit rejected", importTextSizeError("a".repeat(limit + 1)) !== null);
}
// V10: worst-case valid input size estimate (500k bars, verbose)
{
  const bar = JSON.stringify({ openAt: "2026-01-05T09:30:00.000Z", closeAt: "2026-01-05T10:00:00.000Z", availableAt: "2026-01-05T10:00:00.000Z", close: 123456789.123456789 });
  const est = bar.length * 500000;
  console.log(`V10 verbose bar=${bar.length}B x500k=${est}B limit=${LIMITS.maxImportTextBytes}`);
  check("V10 max valid input fits under cap", est < LIMITS.maxImportTextBytes);
}

console.log(`\nTOTAL pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
