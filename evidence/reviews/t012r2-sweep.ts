// T012-R2 fresh-sweep probes (section H): new-defect hunt beyond R2 items.
// Run: npx vite-node evidence/reviews/t012r2-sweep.ts
import { analyzeWarmup } from "../../src/core/analyze";
import { computeIndicator } from "../../src/core/indicators";
import { validateInput } from "../../src/core/validate";
import { parseInputJson, exportInput } from "../../src/io/json";
import { parseSeriesCsv, exportSeriesCsv } from "../../src/io/csv";
import { buildLossSegments, buildLossColumns } from "../../src/ui/LossMap";
import { buildTimelineLayout } from "../../src/ui/Timeline";
import { oracleSMA, oracleEMA, oracleRSI } from "../../tests/oracle/oracle";
import type { Bar, IndicatorNode, WarmupInput } from "../../src/core/types";

let pass = 0, fail = 0;
const fails: string[] = [];
function check(name: string, cond: boolean, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name} ${detail}`);
  if (cond) pass++; else { fail++; fails.push(name); }
}
const T0 = Date.UTC(2026, 0, 5, 9, 30);
const STEP = 1800_000, DAY = 86400_000;
function mkBars(closes: number[], late: Record<number, number> = {}): Bar[] {
  return closes.map((close, i) => {
    const openAt = T0 + i * STEP, closeAt = openAt + STEP;
    return { openAt, closeAt, availableAt: closeAt + (late[i] ?? 0), close };
  });
}
const F = { type: "field", seriesId: "base", field: "close" } as const;
const ind = (id: string, kind: IndicatorNode["kind"], period: number, input: IndicatorNode["input"], mh?: number): IndicatorNode =>
  ({ id, kind, period, input, ...(mh !== undefined ? { minHistoryBars: mh } : {}) });
function mkInput(bars: Bar[], indicators: IndicatorNode[], required: string[]): WarmupInput {
  return {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: bars[0]!.openAt, end: bars[bars.length - 1]!.closeAt },
    series: [{ id: "base", timeframe: "30m", bars }],
    indicators,
    strategy: { requiredIndicators: required, signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
}
const res = (r: ReturnType<typeof analyzeWarmup>, id: string) => r.indicatorResults.find((x) => x.id === id)!;
let seed = 987654321;
function rnd(): number { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }

// H1: SMA exactness with mixed exponents + holes vs fresh-window bitwise
{
  let ok = true, worst = 0;
  for (let t = 0; t < 200; t++) {
    const len = 30 + Math.floor(rnd() * 40);
    const p = 2 + Math.floor(rnd() * 9);
    const xs: Array<number | null> = Array.from({ length: len }, () => {
      if (rnd() < 0.15) return null;
      const exp = [-300, -10, 0, 8, 15][Math.floor(rnd() * 5)]!;
      return (rnd() * 2 - 1) * 10 ** exp;
    });
    const full = computeIndicator({ kind: "SMA", period: p }, xs);
    const valid: Array<{ i: number; v: number }> = [];
    xs.forEach((v, i) => { if (typeof v === "number" && Number.isFinite(v)) valid.push({ i, v }); });
    for (let j = p - 1; j < valid.length; j++) {
      const win = valid.slice(j - p + 1, j + 1).map((e) => e.v);
      const fresh = computeIndicator({ kind: "SMA", period: p }, win)[p - 1]!;
      const got = full[valid[j]!.i]!;
      if (!Object.is(got, fresh)) { ok = false; console.log(`  H1 mismatch t=${t} j=${j} got=${got} fresh=${fresh}`); }
      worst = Math.max(worst, 0);
    }
  }
  check("H1 SMA mixed-exponent+hole windows bitwise == fresh", ok);
}
// H2: subnormal closes
{
  const out = computeIndicator({ kind: "SMA", period: 2 }, [5e-324, 5e-324, 1e-320, 0]);
  check("H2 SMA subnormals finite", out.every((v) => v === null || Number.isFinite(v)), JSON.stringify(out));
  const r = computeIndicator({ kind: "RSI_WILDER", period: 1 }, [5e-324, 1e-323, 5e-324, 1e-323]);
  check("H2 RSI subnormal changes in [0,100]", r.every((v) => v === null || (v >= 0 && v <= 100)), JSON.stringify(r));
  const input = mkInput(mkBars([5e-324, 1e-323, 2e-323, 3e-323, 4e-323]), [ind("s", "SMA", 2, F), ind("r", "RSI_WILDER", 2, F)], ["s", "r"]);
  const rep = analyzeWarmup(input);
  check("H2 subnormal input analyzes READY", rep.status === "READY", rep.status);
}
// H3: EMA/RSI production vs oracle long-run divergence (200k alternating extremes)
{
  const xs = Array.from({ length: 200_000 }, (_, i) => (i % 2 === 0 ? 1e15 : -1e15) + (i % 13));
  const emaP = computeIndicator({ kind: "EMA", period: 100 }, xs);
  const emaO = oracleEMA(xs, 100);
  let maxUlp = 0, maxAbs = 0;
  const dv = new DataView(new ArrayBuffer(8));
  const bits = (x: number) => { dv.setFloat64(0, x); const b = dv.getBigUint64(0); return b >= (1n << 63n) ? -(b - (1n << 63n)) : b; };
  for (let i = 99; i < xs.length; i += 997) {
    const a = emaP[i]!, b = emaO[i]!;
    maxAbs = Math.max(maxAbs, Math.abs(a - b));
    const d = bits(a) > bits(b) ? bits(a) - bits(b) : bits(b) - bits(a);
    maxUlp = Math.max(maxUlp, Number(d));
  }
  console.log(`  H3 EMA100 200k alt: maxAbs=${maxAbs.toExponential(3)} maxUlp=${maxUlp}`);
  check("H3 EMA vs oracle within 1e-9 rel", maxAbs <= 1e-9 * 1e15, `maxAbs=${maxAbs.toExponential(3)}`);
  const rsiP = computeIndicator({ kind: "RSI_WILDER", period: 14 }, xs);
  const rsiO = oracleRSI(xs, 14);
  let identical = true;
  for (let i = 0; i < xs.length; i++) if (!Object.is(rsiP[i], rsiO[i])) { identical = false; break; }
  check("H3 RSI production bitwise == oracle (same recurrence ops)", identical);
  const smaP = computeIndicator({ kind: "SMA", period: 1000 }, xs);
  const smaO = oracleSMA(xs, 1000);
  let smaMaxRel = 0;
  for (let i = 999; i < xs.length; i += 499) {
    smaMaxRel = Math.max(smaMaxRel, Math.abs(smaP[i]! - smaO[i]!) / Math.max(1, Math.abs(smaO[i]!)));
  }
  check("H3 SMA DD vs oracle Kahan rel <= 1e-9", smaMaxRel <= 1e-9, smaMaxRel.toExponential(3));
}
// H4: digest invariance: availableAt omitted vs explicit; key order
{
  const mkRaw = (withAvail: boolean) => ({
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: "2026-01-05T09:30:00Z", end: "2026-01-05T11:00:00Z" },
    series: [{ id: "base", timeframe: "30m", bars: [0, 1, 2].map((i) => ({
      openAt: new Date(T0 + i * STEP).toISOString(), closeAt: new Date(T0 + (i + 1) * STEP).toISOString(),
      ...(withAvail ? { availableAt: new Date(T0 + (i + 1) * STEP).toISOString() } : {}), close: 100 + i,
    })) }],
    indicators: [{ id: "s", kind: "SMA", input: { seriesId: "base", field: "close" }, period: 2 }],
    strategy: { requiredIndicators: ["s"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  });
  const a = validateInput(mkRaw(false)), b = validateInput(mkRaw(true));
  check("H4 omitted vs explicit availableAt same digest",
    a.ok && b.ok && analyzeWarmup(a.input!).inputDigest === analyzeWarmup(b.input!).inputDigest);
}
// H5: CSV export round-trip + CRLF + BOM
{
  const input = mkInput(mkBars([100.25, 101.5, 99.75]), [ind("s", "SMA", 1, F)], ["s"]);
  const csv = exportSeriesCsv(input.series[0]!);
  const back = parseSeriesCsv(csv, { seriesId: "base", timeframe: "30m" });
  check("H5 CSV export round-trips", back.ok && JSON.stringify(back.series) === JSON.stringify(input.series[0]), JSON.stringify(back.errors));
  const crlf = csv.replaceAll("\n", "\r\n");
  const backCrlf = parseSeriesCsv(crlf, { seriesId: "base", timeframe: "30m" });
  check("H5 CRLF CSV accepted", backCrlf.ok, JSON.stringify(backCrlf.errors));
  const bom = parseSeriesCsv("\uFEFF" + csv, { seriesId: "base", timeframe: "30m" });
  console.log(`  H5 BOM CSV ok=${bom.ok} errors=${JSON.stringify(bom.errors.map((e) => e.code))}`);
  check("H5 BOM CSV handled (ok or structured error, no crash)", bom.ok || bom.errors.length > 0);
  const bomJson = parseInputJson("\uFEFF" + exportInput(input));
  console.log(`  H5 BOM JSON ok=${bomJson.ok} errors=${JSON.stringify(bomJson.errors.map((e) => e.code))}`);
  check("H5 BOM JSON structured outcome", bomJson.ok || bomJson.errors.length > 0);
}
// H6: time-format boundaries
{
  const mkRawTime = (t: string) => ({
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: t, end: "2026-01-05T11:00:00Z" },
    series: [{ id: "base", timeframe: "30m", bars: [{ openAt: "2026-01-05T09:30:00Z", closeAt: "2026-01-05T10:00:00Z", close: 1 }] }],
    indicators: [{ id: "s", kind: "SMA", input: { seriesId: "base", field: "close" }, period: 1 }],
    strategy: { requiredIndicators: ["s"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  });
  check("H6 frac .123 accepted", validateInput(mkRawTime("2026-01-05T09:30:00.123Z")).ok);
  const f4 = validateInput(mkRawTime("2026-01-05T09:30:00.1234Z"));
  console.log(`  H6 frac .1234 ok=${f4.ok} codes=${JSON.stringify(f4.errors.map((e) => e.code))}`);
  const off15 = validateInput(mkRawTime("2026-01-05T09:30:00+15:00"));
  console.log(`  H6 offset +15 ok=${off15.ok} codes=${JSON.stringify(off15.errors.map((e) => e.code))}`);
  check("H6 offset +14 accepted", validateInput(mkRawTime("2026-01-05T09:30:00+14:00")).ok);
  check("H6 leap second :60 rejected", !validateInput(mkRawTime("2026-01-05T09:30:60Z")).ok);
  check("H6 close 1e400 (Infinity) rejected INVALID_CLOSE",
    parseInputJson(JSON.stringify(mkRawTime("2026-01-05T09:30:00Z")).replace('"close":1', '"close":1e400')).errors.some((e) => e.code === "INVALID_CLOSE"));
}
// H7: degenerate shapes
{
  const one = analyzeWarmup(mkInput(mkBars([42]), [ind("s", "SMA", 1, F)], ["s"]));
  check("H7 single bar SMA1: signal 0, NO_EXECUTABLE_BAR", one.firstSignalBar?.index === 0 && one.status === "NO_EXECUTABLE_BAR" && one.warmupLostBars === 0, one.status);
  const dup = mkInput(mkBars([1, 2, 3]), [ind("s", "SMA", 1, F), ind("s", "SMA", 2, F)], ["s"]);
  check("H7 programmatic duplicate ids -> INVALID_INPUT", analyzeWarmup(dup).status === "INVALID_INPUT");
  const noBase = mkInput(mkBars([1, 2, 3]), [ind("s", "SMA", 1, F)], ["s"]);
  noBase.baseSeriesId = "nope";
  const repNoBase = analyzeWarmup(noBase);
  check("H7 programmatic missing base -> INVALID_INPUT with fields", repNoBase.status === "INVALID_INPUT" && repNoBase.baseSeriesId === "nope" && repNoBase.totalEvaluationBars === 0);
  const mhMax = analyzeWarmup(mkInput(mkBars([1, 2, 3, 4, 5]), [ind("s", "SMA", 2, F, 200000)], ["s"]));
  check("H7 mh=200000 req=200000 INSUFFICIENT", res(mhMax, "s").requiredHistoryBars === 200000 && res(mhMax, "s").status === "INSUFFICIENT_HISTORY", JSON.stringify(res(mhMax, "s")));
  const nodeIsSeries = validateInput({
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: "2026-01-05T09:30:00Z", end: "2026-01-05T11:00:00Z" },
    series: [{ id: "base", timeframe: "30m", bars: [{ openAt: "2026-01-05T09:30:00Z", closeAt: "2026-01-05T10:00:00Z", close: 1 }] }],
    indicators: [{ id: "s", kind: "SMA", input: { nodeId: "base" }, period: 1 }],
    strategy: { requiredIndicators: ["s"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  });
  check("H7 nodeId naming a series -> MISSING_REFERENCE", nodeIsSeries.errors.some((e) => e.code === "MISSING_REFERENCE"));
}
// H8: declaration-order independence + results order
{
  const closes = Array.from({ length: 40 }, (_, i) => 100 + (i % 7));
  const nodes = [
    ind("a", "SMA", 5, F, 12),
    ind("b", "EMA", 3, { type: "indicator", nodeId: "a" }),
    ind("c", "RSI_WILDER", 4, { type: "indicator", nodeId: "b" }, 30),
    ind("d", "SMA", 2, F),
  ];
  const r1 = analyzeWarmup(mkInput(mkBars(closes, { 3: DAY }), nodes, ["c", "d"]));
  const shuffled = [nodes[2]!, nodes[0]!, nodes[3]!, nodes[1]!];
  const r2 = analyzeWarmup(mkInput(mkBars(closes, { 3: DAY }), shuffled, ["c", "d"]));
  let same = r1.status === r2.status && r1.warmupLostBars === r2.warmupLostBars && r1.strategyEffectiveAt === r2.strategyEffectiveAt;
  for (const n of nodes) {
    if (JSON.stringify(res(r1, n.id)) !== JSON.stringify(res(r2, n.id))) same = false;
  }
  check("H8 declaration order does not change per-node results", same);
  check("H8 indicatorResults follow declaration order", r2.indicatorResults.map((x) => x.id).join() === "c,a,d,b", r2.indicatorResults.map((x) => x.id).join());
  // hand-check: a usable11; b EMA3 stableFdi=13 usable13; c RSI4 stableFdi=17, mh30 -> usable29; d usable1; gate=c
  check("H8 hand-check usable 11/13/29/1", res(r1, "a").usableIndex === 11 && res(r1, "b").usableIndex === 13 && res(r1, "c").usableIndex === 29 && res(r1, "d").usableIndex === 1,
    `${res(r1, "a").usableIndex}/${res(r1, "b").usableIndex}/${res(r1, "c").usableIndex}/${res(r1, "d").usableIndex}`);
}
// H9: RSI(1) stable depStart hand-check
{
  const closes = Array.from({ length: 20 }, (_, i) => 100 + i);
  // p SMA2 mh5 usable4. c RSI1(p): stableFdi=4+1=5 usable5. c@5 consumes p@4,p@5; p@4 consumes bars3,4; p@5 consumes 4,5.
  // depStartStable(5): RSI1 start=stableValid[j-1]: stableValid=[4,5,...] j=1 -> start=4 -> p depStartStable(4)=3. Window 3..5.
  const rep = analyzeWarmup(mkInput(mkBars(closes, { 3: 4 * STEP }), [
    ind("p", "SMA", 2, F, 5), ind("c", "RSI_WILDER", 1, { type: "indicator", nodeId: "p" }),
  ], ["c"]));
  // avail3 = close3+4STEP = T0+8STEP; window max(3..5)=T0+8STEP; signal: first close>=T0+8STEP -> bar7
  check("H9 RSI1 stable window reaches bar3", res(rep, "c").usableIndex === 5 && res(rep, "c").firstUsableAt === T0 + 8 * STEP && rep.firstSignalBar?.index === 7,
    `usable=${res(rep, "c").usableIndex} fua=${res(rep, "c").firstUsableAt} sig=${rep.firstSignalBar?.index}`);
  const rep2 = analyzeWarmup(mkInput(mkBars(closes, { 2: 40 * STEP }), [
    ind("p", "SMA", 2, F, 5), ind("c", "RSI_WILDER", 1, { type: "indicator", nodeId: "p" }),
  ], ["c"]));
  check("H9 late bar2 outside stable window ignored", res(rep2, "c").firstUsableAt === T0 + 6 * STEP && rep2.firstSignalBar?.index === 5,
    `fua=${res(rep2, "c").firstUsableAt} sig=${rep2.firstSignalBar?.index}`);
}
// H10: LossMap tiling fuzz + exec-outside-window segments
{
  let ok = true;
  for (let t = 0; t < 100; t++) {
    const n = 3 + Math.floor(rnd() * 500);
    const closes = Array.from({ length: n }, () => 50 + rnd() * 100);
    const input = mkInput(mkBars(closes), [ind("s", "SMA", 1 + Math.floor(rnd() * 20), F)], ["s"]);
    const rep = analyzeWarmup(input);
    const segs = buildLossSegments(rep);
    const sum = segs.reduce((a, s) => a + s.count, 0);
    if (sum !== rep.totalEvaluationBars) ok = false;
    if (segs[0]!.from !== 0 || segs[2]!.to !== rep.totalEvaluationBars) ok = false;
    const cols = buildLossColumns(input, rep, 624);
    const shareSums: Record<string, number> = { lost: 0, awaitingExec: 0, executable: 0 };
    let covered = 0;
    for (const c of cols) {
      covered += c.to - c.from;
      let shareCovered = 0;
      for (const s of c.segments) { shareSums[s.kind]! += s.to - s.from; shareCovered += s.to - s.from; }
      if (shareCovered !== c.to - c.from) ok = false;
    }
    if (covered !== rep.totalEvaluationBars) ok = false;
    if (shareSums.lost !== rep.warmupLostBars || shareSums.executable !== rep.executableBars) ok = false;
    if (shareSums.awaitingExec !== Math.max(0, rep.signalEligibleBars - rep.executableBars)) ok = false;
  }
  check("H10 LossMap segments+columns tile report counts (100 fuzz)", ok);
  // exec outside window: eval window ends at signal bar close
  const bars = mkBars(Array.from({ length: 10 }, (_, i) => 100 + i));
  const input = mkInput(bars, [ind("s", "SMA", 3, F)], ["s"]);
  input.evaluation = { start: bars[0]!.openAt, end: bars[2]!.closeAt };
  const rep = analyzeWarmup(input);
  const segs = buildLossSegments(rep);
  check("H10 exec outside window: READY, executable 0, awaiting=eligible",
    rep.status === "READY" && rep.executableBars === 0 && segs[1]!.count === rep.signalEligibleBars && rep.signalEligibleBars === 1,
    `${rep.status} elig=${rep.signalEligibleBars} exec=${rep.executableBars}`);
  check("H10 EXECUTABLE_OUTSIDE_WINDOW warning present", rep.warnings.some((w) => w.includes("EXECUTABLE_OUTSIDE_WINDOW")));
}
// H11: Timeline layout shadow/markers
{
  const bars = mkBars(Array.from({ length: 10 }, (_, i) => 100 + i));
  const input = mkInput(bars, [ind("s", "SMA", 3, F), ind("t", "SMA", 50, F)], ["s"]);
  const rep = analyzeWarmup(input);
  const layout = buildTimelineLayout(input, rep, 780);
  check("H11 shadow ends at last lost close (bar1), starts bar0 open",
    layout.warmupShadow !== null && layout.warmupShadow.x1 === layout.x(bars[1]!.closeAt) && layout.warmupShadow.x0 === layout.x(bars[0]!.openAt),
    JSON.stringify(layout.warmupShadow));
  check("H11 shadow excludes signal bar interval", layout.warmupShadow!.x1 < layout.x(bars[2]!.closeAt));
  const noSig = analyzeWarmup(mkInput(bars, [ind("t", "SMA", 50, F)], ["t"]));
  const layout2 = buildTimelineLayout(mkInput(bars, [ind("t", "SMA", 50, F)], ["t"]), noSig, 780);
  check("H11 no-signal shadow kind all-no-signal covers eval span",
    layout2.warmupShadow?.kind === "all-no-signal" && layout2.warmupShadow.x0 === layout2.x(bars[0]!.openAt) && layout2.warmupShadow.x1 === layout2.x(bars[9]!.closeAt),
    JSON.stringify(layout2.warmupShadow));
  const rowsT = layout.rows.find((r) => r.id === "t");
  console.log(`  H11 insufficient row t: ${JSON.stringify(rowsT)}`);
  check("H11 INSUFFICIENT row has no usable marker time", rowsT !== undefined && (rowsT.usableAt === null || rowsT.usableAt === undefined), JSON.stringify(rowsT));
}
// H12: firstDefinedAt window semantics with late bar0 (EMA prefix vs SMA window)
{
  const closes = Array.from({ length: 20 }, (_, i) => 100 + i);
  const rep = analyzeWarmup(mkInput(mkBars(closes, { 0: 10 * DAY }), [
    ind("s", "SMA", 5, F, 12), ind("e", "EMA", 5, F, 12),
  ], ["s"]));
  // s fdi4: window 0..4 includes late bar0 -> fda=avail0. s usable11: window 7..11 -> fua=close11.
  check("H12 SMA fda includes late bar0, fua excludes it",
    res(rep, "s").firstDefinedAt === T0 + STEP + 10 * DAY && res(rep, "s").firstUsableAt === T0 + 12 * STEP,
    `fda=${res(rep, "s").firstDefinedAt} fua=${res(rep, "s").firstUsableAt}`);
  // e fdi4 fda=avail0; e usable11: EMA window=prefix 0..11 -> fua=avail0.
  check("H12 EMA fua still waits for late bar0 (seed prefix)",
    res(rep, "e").firstUsableAt === T0 + STEP + 10 * DAY, `fua=${res(rep, "e").firstUsableAt}`);
  check("H12 fda <= fua invariant", res(rep, "s").firstDefinedAt! <= res(rep, "s").firstUsableAt! && res(rep, "e").firstDefinedAt! <= res(rep, "e").firstUsableAt!);
}
// H13: gate with required indicator usable but signal before eval window
{
  const bars = mkBars(Array.from({ length: 20 }, (_, i) => 100 + i));
  const input = mkInput(bars, [ind("s", "SMA", 3, F)], ["s"]);
  input.evaluation = { start: bars[10]!.openAt, end: bars[19]!.closeAt };
  const rep = analyzeWarmup(input);
  check("H13 signal before window: lost 0, eligible=total=10, exec in window",
    rep.warmupLostBars === 0 && rep.signalEligibleBars === 10 && rep.executableBars === 10 && rep.firstSignalBar?.index === 2,
    `lost=${rep.warmupLostBars} elig=${rep.signalEligibleBars} exec=${rep.executableBars} sig=${rep.firstSignalBar?.index}`);
}
// H14: validate error accumulation sanity (multiple independent errors all reported)
{
  const v = validateInput({
    schema: "wrong", baseSeriesId: "base",
    evaluation: { start: "2026-01-05T09:30:00", end: "2026-01-05T08:00:00Z" },
    series: [{ id: "base", timeframe: "30m", bars: [{ openAt: "2026-01-05T09:30:00Z", closeAt: "2026-01-05T09:00:00Z", close: "x" }] }],
    indicators: [{ id: "s", kind: "MACD", input: { seriesId: "base", field: "close" }, period: 1 }],
    strategy: { requiredIndicators: ["s"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  });
  const codes = v.errors.map((e) => e.code);
  check("H14 multiple errors accumulated", codes.includes("SCHEMA_MISMATCH") && codes.includes("MISSING_TIMEZONE") && codes.includes("INVALID_KIND") && codes.includes("INVALID_CLOSE"), codes.join(","));
}

console.log(`\nTOTAL pass=${pass} fail=${fail}`);
if (fails.length) console.log("FAILS:", fails.join(" | "));
process.exit(fail > 0 ? 1 : 0);
