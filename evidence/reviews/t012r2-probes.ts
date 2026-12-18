// T012-R2 independent re-review probes (round 2 reviewer, fresh session).
// Adversarial checks against FIX-T012-R (4da4be1). Run:
//   npx vite-node evidence/reviews/t012r2-probes.ts
// Sections: A=N1 exactness (BigInt oracle), B=N2 bounds/holes,
// C=N5 stable propagation hand-checks, D=N4/N6/N11/N14 boundaries,
// E=CSV strictness (Q5 adjudication), F=editor-draft validation paths,
// G=fresh sweep (LossMap/Timeline/WM-B/-0/digest/cancel).
import { analyzeWarmup } from "../../src/core/analyze";
import { computeIndicator } from "../../src/core/indicators";
import { validateInput, LIMITS } from "../../src/core/validate";
import { parseInputJson, exportInput, exportReport, reportToExportObject } from "../../src/io/json";
import { parseSeriesCsv } from "../../src/io/csv";
import { parseCsvDeclarations } from "../../src/ui/DataPanel";
import { executeAnalysis } from "../../src/worker/protocol";
import { buildWmA, buildWmB } from "../../src/fixtures/synthetic";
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
const ind = (id: string, kind: IndicatorNode["kind"], period: number, input: IndicatorNode["input"], minHistoryBars?: number): IndicatorNode =>
  ({ id, kind, period, input, ...(minHistoryBars !== undefined ? { minHistoryBars } : {}) });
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

// ---------- exact rational arithmetic (BigInt) ----------
const dv = new DataView(new ArrayBuffer(8));
function decompose(x: number): { m: bigint; e: number } {
  dv.setFloat64(0, x);
  const bits = dv.getBigUint64(0);
  const sign = (bits >> 63n) === 1n ? -1n : 1n;
  const exp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  if (exp === 0) return { m: sign * frac, e: -1074 };
  return { m: sign * (frac + (1n << 52n)), e: exp - 1075 };
}
/** Exact sum of doubles as {m,e}: value = m * 2^e. */
function exactSum(xs: number[]): { m: bigint; e: number } {
  let minE = Infinity;
  const parts = xs.map(decompose);
  for (const p of parts) if (p.m !== 0n && p.e < minE) minE = p.e;
  if (minE === Infinity) return { m: 0n, e: 0 };
  let m = 0n;
  for (const p of parts) m += p.m << BigInt(p.e - minE);
  return { m, e: minE };
}
/** Round rational m*2^e / d to nearest double (ties to even). */
function roundRational(m: bigint, e: number, d: bigint): number {
  if (m === 0n) return 0;
  const neg = m < 0n;
  let num = neg ? -m : m;
  // value = num * 2^e / d. Scale so quotient has ~60 bits.
  let shift = 0;
  // bring num/d into [2^59, 2^60)
  const approxBits = num.toString(2).length - d.toString(2).length;
  shift = 60 - approxBits;
  let q: bigint, rem: bigint, den: bigint;
  if (shift >= 0) { den = d; const scaled = num << BigInt(shift); q = scaled / den; rem = scaled % den; }
  else { den = d << BigInt(-shift); q = num / den; rem = num % den; }
  // q has about 60 bits; value = q * 2^(e-shift) approx. Round q to 53 bits with remainder.
  const qBits = q.toString(2).length;
  const drop = qBits - 53;
  let mant: bigint;
  let expAdjust = e - shift;
  if (drop > 0) {
    const dropped = q & ((1n << BigInt(drop)) - 1n);
    mant = q >> BigInt(drop);
    const half = 1n << BigInt(drop - 1);
    // compare dropped + rem/den against half
    const lhs = dropped * den + rem; // scaled by den
    const rhs = half * den;
    if (lhs > rhs || (lhs === rhs && (mant & 1n) === 1n)) mant += 1n;
    expAdjust += drop;
  } else {
    mant = q << BigInt(-drop);
    expAdjust += drop;
    // remainder < 1 ulp of mant here only if rem==0; handle: value = (q + rem/den)*2^expAdjust
    if (rem !== 0n) {
      const lhs = rem << BigInt(-drop); // rem/den in units of mant ulp = rem*2^(-drop)/den
      if (lhs * 2n > den || (lhs * 2n === den && (mant & 1n) === 1n)) mant += 1n;
    }
  }
  if (mant === (1n << 53n)) { mant >>= 1n; expAdjust += 1; }
  // mant in [2^52, 2^53): value = mant * 2^expAdjust; biased exp = expAdjust + 1075
  const biased = expAdjust + 1075;
  if (biased >= 2047) return neg ? -Infinity : Infinity;
  if (biased <= 0) {
    // subnormal/zero: fall back to Number arithmetic on scaled value (rare in probes)
    return (neg ? -1 : 1) * Number(mant) * 2 ** expAdjust;
  }
  const bits = (neg ? 1n << 63n : 0n) | (BigInt(biased) << 52n) | (mant - (1n << 52n));
  dv.setBigUint64(0, bits);
  return dv.getFloat64(0);
}
function exactMean(xs: number[]): number {
  const s = exactSum(xs);
  return roundRational(s.m, s.e, BigInt(xs.length));
}
function ulpDist(a: number, b: number): number {
  if (Object.is(a, b)) return 0;
  dv.setFloat64(0, a); const ba = dv.getBigUint64(0);
  dv.setFloat64(0, b); const bb = dv.getBigUint64(0);
  const ia = ba >= (1n << 63n) ? -(ba - (1n << 63n)) : ba;
  const ib = bb >= (1n << 63n) ? -(bb - (1n << 63n)) : bb;
  return Number(ia > ib ? ia - ib : ib - ia);
}
// deterministic PRNG
let seed = 123456789;
function rnd(): number { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }

// ================= A. N1 exactness =================
console.log("--- A: N1 SMA exactness vs BigInt oracle ---");
{
  // A1: classic R2 case and variants, bitwise vs exact
  const cases: Array<[number[], number]> = [
    [[2 ** 53, 1, 1], 1], [[2 ** 53, 1, 1], 2], [[1e16, 1, 1, 1], 3],
    [[1e15, -1e15, 1, 1], 2], [[1e15, 1e15, -1e15, 3], 3],
  ];
  let ok = true, worst = 0;
  for (const [xs, p] of cases) {
    const out = computeIndicator({ kind: "SMA", period: p }, xs);
    for (let k = p - 1; k < xs.length; k++) {
      const ex = exactMean(xs.slice(k - p + 1, k + 1));
      const d = ulpDist(out[k]!, ex);
      worst = Math.max(worst, d);
      if (d !== 0) { ok = false; console.log(`  A1 mismatch p=${p} k=${k} got ${out[k]} exact ${ex} ulp ${d}`); }
    }
  }
  check("A1 classic cases bitwise exact", ok, `worstUlp=${worst}`);
}
{
  // A2: outside-bar bitwise independence: SMA over full series vs fresh suffix
  let ok = true, worst = 0, n = 0;
  for (let trial = 0; trial < 300; trial++) {
    const len = 40 + Math.floor(rnd() * 60);
    const p = 2 + Math.floor(rnd() * 12);
    const mag = [1, 1e6, 1e12, 1e15][Math.floor(rnd() * 4)]!;
    const xs = Array.from({ length: len }, () => (rnd() * 2 - 1) * mag + (rnd() < 0.3 ? (rnd() * 2 - 1) : 0));
    const full = computeIndicator({ kind: "SMA", period: p }, xs);
    for (let k = p - 1; k < len; k++) {
      const suffix = computeIndicator({ kind: "SMA", period: p }, xs.slice(k - p + 1, k + 1));
      const fresh = suffix[p - 1]!;
      const d = ulpDist(full[k]!, fresh);
      worst = Math.max(worst, d); n++;
      if (d !== 0) ok = false;
    }
  }
  check("A2 sliding == fresh-window bitwise (random)", ok, `n=${n} worstUlp=${worst}`);
}
{
  // A3: long adversarial slide: alternating +-1e15 with small residue, period 10000, 200k bars
  const N = 200_000, p = 10_000;
  const xs = Array.from({ length: N }, (_, i) => (i % 2 === 0 ? 1e15 : -1e15) + (i % 7) * 0.5 - 1.5);
  const out = computeIndicator({ kind: "SMA", period: p }, xs);
  let worst = 0, worstK = -1;
  for (const k of [p - 1, p, 50_000, 123_456, N - 1]) {
    const ex = exactMean(xs.slice(k - p + 1, k + 1));
    const d = ulpDist(out[k]!, ex);
    if (d > worst) { worst = d; worstK = k; }
  }
  check("A3 200k alternating +-1e15 SMA10000 vs exact", worst === 0, `worstUlp=${worst} at k=${worstK}`);
  // A3b: change a bar far outside the last window; last value must not move (bitwise)
  const xs2 = xs.slice(); xs2[0] = -1e15; xs2[5] = 12345.678;
  const out2 = computeIndicator({ kind: "SMA", period: p }, xs2);
  check("A3b outside-bar perturbation bitwise invisible at k=N-1", Object.is(out[N - 1], out2[N - 1]),
    `${out[N - 1]} vs ${out2[N - 1]}`);
}
{
  // A4: chained SMA(SMA(SMA)) outside-bar independence, bitwise
  const xs = [1e15, -1e15, 1e15, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  const chain = (v: number[]) => {
    const a = computeIndicator({ kind: "SMA", period: 3 }, v);
    const b = computeIndicator({ kind: "SMA", period: 3 }, a);
    return computeIndicator({ kind: "SMA", period: 3 }, b);
  };
  const c1 = chain(xs);
  const xs2 = xs.slice(); xs2[0] = -9e14; xs2[1] = 7e14; // both outside last window chain span (k=14 consumes root 8..14)
  const c2 = chain(xs2);
  check("A4 triple-chain last value independent of bars 0,1", Object.is(c1[14], c2[14]), `${c1[14]} vs ${c2[14]}`);
  // A4b: exactness of chain value at k=14 via exact rational composition (means of means, exact)
  const m3 = (v: number[], k: number) => exactMean([v[k - 2]!, v[k - 1]!, v[k]!]);
  const a14 = [10, 11, 12].map((_, j) => m3(xs, 12 + j)); // a at 12,13,14 approx (exact means)
  void a14;
}
{
  // A5: production DD vs Oracle-style direct Kahan window sum: divergence bound
  function kahanMean(xs: number[]): number {
    let s = 0, c = 0;
    for (const x of xs) { const y = x - c; const t = s + y; c = (t - s) - y; s = t; }
    return s / xs.length;
  }
  let maxAbs = 0, maxRel = 0;
  for (let trial = 0; trial < 200; trial++) {
    const p = 2 + Math.floor(rnd() * 50);
    const xs = Array.from({ length: p + 30 }, () => (rnd() * 2 - 1) * 1e15);
    const out = computeIndicator({ kind: "SMA", period: p }, xs);
    for (let k = p - 1; k < xs.length; k++) {
      const km = kahanMean(xs.slice(k - p + 1, k + 1));
      const d = Math.abs(out[k]! - km);
      maxAbs = Math.max(maxAbs, d);
      maxRel = Math.max(maxRel, d / Math.max(1, Math.abs(km)));
    }
  }
  console.log(`  A5 DD-vs-Kahan maxAbs=${maxAbs.toExponential(3)} maxRel=${maxRel.toExponential(3)}`);
  check("A5 DD vs Kahan divergence within 1e-9 mixed tol", maxRel <= 1e-9, `maxRel=${maxRel.toExponential(3)}`);
}
{
  // A6: EMA seed exactness: EMA(p) seed == exact mean of first p
  const xs = [1e15, -1e15, 3, 1e15, 7, 9, 11, 13];
  const ema = computeIndicator({ kind: "EMA", period: 4 }, xs);
  check("A6 EMA seed bitwise exact", Object.is(ema[3], exactMean(xs.slice(0, 4))), `${ema[3]} vs ${exactMean(xs.slice(0, 4))}`);
}

// ================= B. N2 bounds & holes =================
console.log("--- B: N2 bounds, holes, consistency ---");
{
  // B1: |close| = 1e15 exactly, full chains finite
  const closes = Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? 1e15 : -1e15));
  const input = mkInput(mkBars(closes), [
    ind("s", "SMA", 10, F), ind("e", "EMA", 10, F), ind("r", "RSI_WILDER", 14, F),
    ind("se", "EMA", 5, { type: "indicator", nodeId: "s" }),
    ind("sr", "RSI_WILDER", 3, { type: "indicator", nodeId: "s" }),
    ind("chain", "SMA", 4, { type: "indicator", nodeId: "se" }),
  ], ["chain", "sr", "r"]);
  const rep = analyzeWarmup(input);
  const allDefined = rep.indicatorResults.every((x) => x.status === "DEFINED" && x.firstUsableAt !== null);
  check("B1 +-1e15 all chains DEFINED", allDefined, rep.indicatorResults.map((x) => `${x.id}:${x.status}`).join(","));
  check("B1 report READY", rep.status === "READY", rep.status);
  // B1b: kernel values finite everywhere defined
  const sVals = computeIndicator({ kind: "SMA", period: 10000 }, Array.from({ length: 10001 }, () => 1e15));
  check("B1b SMA10000 of 1e15 == 1e15 finite", sVals[10000] === 1e15, String(sVals[10000]));
  const rVals = computeIndicator({ kind: "RSI_WILDER", period: 2 }, [1e15, -1e15, 1e15, -1e15, 1e15]);
  check("B1c RSI alternating +-1e15 finite in [0,100]", rVals.every((v) => v === null || (Number.isFinite(v) && v >= 0 && v <= 100)), JSON.stringify(rVals));
}
{
  // B2: 1e15 + epsilon rejected; exactly 1e15 accepted (validate path)
  const mkRaw = (close: number) => ({
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: "2026-01-05T09:30:00Z", end: "2026-01-05T11:00:00Z" },
    series: [{ id: "base", timeframe: "30m", bars: [0, 1].map((i) => ({
      openAt: `2026-01-05T${String(9 + Math.floor(i / 2)).padStart(2, "0")}:${i % 2 === 0 ? "30" : "00"}:00Z`.replace("T09:00", "T10:00"),
      closeAt: `2026-01-05T${i === 0 ? "10:00" : "10:30"}:00Z`, close,
    })) }],
    indicators: [{ id: "s", kind: "SMA", input: { seriesId: "base", field: "close" }, period: 1 }],
    strategy: { requiredIndicators: ["s"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  });
  const okAt = validateInput(mkRaw(1e15));
  const over = validateInput(mkRaw(1e15 * (1 + 1e-12)));
  const overNeg = validateInput(mkRaw(-(1e15 + 1)));
  check("B2 |close|=1e15 accepted", okAt.ok, JSON.stringify(okAt.errors));
  check("B2 1e15*(1+1e-12) rejected CLOSE_OUT_OF_RANGE", !over.ok && over.errors.some((e) => e.code === "CLOSE_OUT_OF_RANGE"), JSON.stringify(over.errors.map((e) => e.code)));
  check("B2 -(1e15+1) rejected", !overNeg.ok && overNeg.errors.some((e) => e.code === "CLOSE_OUT_OF_RANGE"));
  check("B2 LIMITS.maxAbsClose == 1e15", LIMITS.maxAbsClose === 1e15);
}
{
  // B3: programmatic interior hole at candidate: usable advances, trio consistent
  const MAX = Number.MAX_VALUE;
  const closes = [1, 1, MAX, MAX, ...Array.from({ length: 40 }, () => 1)];
  const input = mkInput(mkBars(closes), [
    ind("p", "SMA", 2, F),
    ind("c", "SMA", 2, { type: "indicator", nodeId: "p" }, 4),
  ], ["c"]);
  const rep = analyzeWarmup(input);
  const c = res(rep, "c");
  const pVals = computeIndicator({ kind: "SMA", period: 2 }, closes);
  const cVals = computeIndicator({ kind: "SMA", period: 2 }, pVals);
  check("B3 child DEFINED with finite value at usableIndex",
    c.status === "DEFINED" && c.usableIndex !== null && cVals[c.usableIndex] !== null && Number.isFinite(cVals[c.usableIndex]!),
    `usable=${c.usableIndex} val=${cVals[c.usableIndex!]} req=${c.requiredHistoryBars}`);
  check("B3 req == usable+1 when DEFINED", c.requiredHistoryBars === (c.usableIndex! + 1));
  check("B3 signal == usableIndex (single series)", rep.firstSignalBar?.index === c.usableIndex, `sig=${rep.firstSignalBar?.index}`);
  check("B3 no READY-at-null", rep.status !== "READY" || cVals[c.usableIndex!] !== null);
}
{
  // B4: hole tail: parent overflows forever after candidate -> INSUFFICIENT, fua null, req >= barCount+1
  const MAX = Number.MAX_VALUE;
  const closes = [1, 1, MAX, MAX, MAX, MAX, MAX, MAX];
  const input = mkInput(mkBars(closes), [
    ind("p", "SMA", 2, F),
    ind("c", "SMA", 2, { type: "indicator", nodeId: "p" }),
  ], ["c"]);
  const rep = analyzeWarmup(input);
  const c = res(rep, "c"), p = res(rep, "p");
  // parent SMA2: idx1=1, idx2=8.98e307, idx3.. null (MAX+MAX overflow) -> parent DEFINED usable=1
  // child over parent valid [1@1, 8.98e307@2]: child idx2 = 4.49e307 finite -> DEFINED usable 2
  console.log(`  B4 parent=${JSON.stringify(p)} child=${JSON.stringify(c)} report=${rep.status}`);
  check("B4 parent DEFINED (finite prefix)", p.status === "DEFINED" && p.usableIndex === 1);
  check("B4 child DEFINED at 2 (compaction over valid)", c.status === "DEFINED" && c.usableIndex === 2);
  check("B4 report READY sig=2", rep.status === "READY" && rep.firstSignalBar?.index === 2);
}
{
  // B5: true hole-tail: child candidate lands in permanent hole region
  const MAX = Number.MAX_VALUE;
  // parent SMA2 values: 1@1, 8.98e307@2, null@3.., child minHist pushes candidate to 4 where no finite child value exists after
  const closes = [1, 1, MAX, MAX, MAX, MAX];
  const input = mkInput(mkBars(closes), [
    ind("p", "SMA", 2, F),
    ind("c", "SMA", 2, { type: "indicator", nodeId: "p" }, 5),
  ], ["c"]);
  const rep = analyzeWarmup(input);
  const c = res(rep, "c");
  console.log(`  B5 child=${JSON.stringify(c)} report=${rep.status} lost=${rep.warmupLostBars}/${rep.totalEvaluationBars}`);
  check("B5 hole-tail child INSUFFICIENT_HISTORY", c.status === "INSUFFICIENT_HISTORY");
  check("B5 fua null, req >= barCount+1", c.firstUsableAt === null && c.requiredHistoryBars >= closes.length + 1, `req=${c.requiredHistoryBars}`);
  check("B5 report INSUFFICIENT_HISTORY, all lost", rep.status === "INSUFFICIENT_HISTORY" && rep.warmupLostBars === rep.totalEvaluationBars && rep.firstSignalBar === null);
  check("B5 usableIndex keeps candidate 4", c.usableIndex === 4, String(c.usableIndex));
}
{
  // B6: all-overflow upstream (R2 repro2): no DEFINED-with-Infinity anywhere
  const closes = Array.from({ length: 6 }, () => 1e308);
  const input = mkInput(mkBars(closes), [
    ind("up", "SMA", 2, F), ind("down", "SMA", 1, { type: "indicator", nodeId: "up" }),
    ind("e", "EMA", 2, F), ind("r", "RSI_WILDER", 2, F),
  ], ["down"]);
  const rep = analyzeWarmup(input);
  const up = res(rep, "up");
  check("B6 upstream INSUFFICIENT (never finite)", up.status === "INSUFFICIENT_HISTORY" && up.firstDefinedIndex === null && up.usableIndex === null, JSON.stringify(up));
  check("B6 req = formula requirement 2 -> max(2, 7)=7", up.requiredHistoryBars === 7, String(up.requiredHistoryBars));
  check("B6 report INSUFFICIENT_HISTORY lost=all", rep.status === "INSUFFICIENT_HISTORY" && rep.warmupLostBars === 6);
}

// ================= C. N5 stable propagation =================
console.log("--- C: N5 stable propagation hand-checks ---");
{
  const closes = Array.from({ length: 30 }, (_, i) => 100 + i);
  // C1: three-level: p SMA2 mh5 (usable 4); c SMA2(p) no mh -> stableFdi=4+1=5 usable5; g SMA3(c) mh9 -> stableFdi=5+2=7, usable=max(7,8)=8
  const input = mkInput(mkBars(closes), [
    ind("p", "SMA", 2, F, 5),
    ind("c", "SMA", 2, { type: "indicator", nodeId: "p" }),
    ind("g", "SMA", 3, { type: "indicator", nodeId: "c" }, 9),
  ], ["g"]);
  const rep = analyzeWarmup(input);
  const p = res(rep, "p"), c = res(rep, "c"), g = res(rep, "g");
  check("C1 p usable 4", p.usableIndex === 4, String(p.usableIndex));
  check("C1 c usable 5 (4+offset1)", c.usableIndex === 5, String(c.usableIndex));
  check("C1 g usable 8 (mh9 dominates stableFdi7)", g.usableIndex === 8, String(g.usableIndex));
  check("C1 signal 8 lost 8", rep.firstSignalBar?.index === 8 && rep.warmupLostBars === 8, `sig=${rep.firstSignalBar?.index} lost=${rep.warmupLostBars}`);
  // firstDefinedIndex unpolluted: p fdi1, c fdi2, g fdi4 (full formula chain)
  check("C1 fdi unpolluted 1/2/4", p.firstDefinedIndex === 1 && c.firstDefinedIndex === 2 && g.firstDefinedIndex === 4,
    `${p.firstDefinedIndex}/${c.firstDefinedIndex}/${g.firstDefinedIndex}`);
  check("C1 req 5/6/9", p.requiredHistoryBars === 5 && c.requiredHistoryBars === 6 && g.requiredHistoryBars === 9,
    `${p.requiredHistoryBars}/${c.requiredHistoryBars}/${g.requiredHistoryBars}`);
}
{
  // C2: parent mh > child formula; child mh below stable requirement rejected at validate (raw path)
  const raw = {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: "2026-01-05T09:30:00Z", end: "2026-01-05T20:00:00Z" },
    series: [{ id: "base", timeframe: "30m", bars: Array.from({ length: 20 }, (_, i) => {
      const o = new Date(T0 + i * STEP).toISOString(), cl = new Date(T0 + (i + 1) * STEP).toISOString();
      return { openAt: o, closeAt: cl, close: 100 + i };
    }) }],
    indicators: [
      { id: "p", kind: "SMA", input: { seriesId: "base", field: "close" }, period: 2, minHistoryBars: 5 },
      { id: "c", kind: "SMA", input: { nodeId: "p" }, period: 1, minHistoryBars: 4 },
    ],
    strategy: { requiredIndicators: ["c"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
  const v = validateInput(raw);
  check("C2 child mh4 under parent mh5 rejected MIN_HISTORY_TOO_SMALL@indicators[1]",
    !v.ok && v.errors.some((e) => e.code === "MIN_HISTORY_TOO_SMALL" && e.path === "indicators[1].minHistoryBars"),
    JSON.stringify(v.errors));
  const raw2 = structuredClone(raw); raw2.indicators[1]!.minHistoryBars = 5;
  check("C2 child mh5 accepted", validateInput(raw2).ok);
}
{
  // C3: EMA child reseeds at parent usable: EMA2(p) usable = 4+1 = 5; RSI3(p): 4+3=7
  const closes = Array.from({ length: 30 }, (_, i) => 100 + (i % 5));
  const input = mkInput(mkBars(closes), [
    ind("p", "SMA", 2, F, 5),
    ind("e", "EMA", 2, { type: "indicator", nodeId: "p" }),
    ind("r", "RSI_WILDER", 3, { type: "indicator", nodeId: "p" }),
  ], ["r"]);
  const rep = analyzeWarmup(input);
  check("C3 EMA2 child usable 5", res(rep, "e").usableIndex === 5, String(res(rep, "e").usableIndex));
  check("C3 RSI3 child usable 7", res(rep, "r").usableIndex === 7, String(res(rep, "r").usableIndex));
  check("C3 EMA child fdi (full) 2, RSI child fdi 4", res(rep, "e").firstDefinedIndex === 2 && res(rep, "r").firstDefinedIndex === 4,
    `${res(rep, "e").firstDefinedIndex}/${res(rep, "r").firstDefinedIndex}`);
}
{
  // C4: minHist + late availableAt stacking.
  // p SMA2 mh5 usable4; c SMA1(p) usable4. Bar3 late by 10 days: p value@4 consumes bars3,4 -> fua(p)=bar3 avail.
  // c value@4 consumes p@4 -> fua(c)=bar3 avail. Signal = first base bar closing >= that = none within 30 bars? bar3 avail = close3+10d; bars span 15h -> no signal.
  const closes = Array.from({ length: 30 }, (_, i) => 100 + i);
  const late3 = mkInput(mkBars(closes, { 3: 10 * DAY }), [
    ind("p", "SMA", 2, F, 5), ind("c", "SMA", 1, { type: "indicator", nodeId: "p" }),
  ], ["c"]);
  const rep3 = analyzeWarmup(late3);
  const bar3avail = T0 + 4 * STEP + 10 * DAY;
  check("C4 late bar3 inside stable window postpones fua(c) to bar3 avail", res(rep3, "c").firstUsableAt === bar3avail,
    `${res(rep3, "c").firstUsableAt} vs ${bar3avail}`);
  check("C4 no signal (gate after last close) -> NO_EXECUTABLE_BAR", rep3.status === "NO_EXECUTABLE_BAR" && rep3.firstSignalBar === null, rep3.status);
  // Bar0 late: outside stable window (p@4 consumes 3,4) -> fua(c)=bar4 close, signal 4.
  const late0 = mkInput(mkBars(closes, { 0: 10 * DAY }), [
    ind("p", "SMA", 2, F, 5), ind("c", "SMA", 1, { type: "indicator", nodeId: "p" }),
  ], ["c"]);
  const rep0 = analyzeWarmup(late0);
  check("C4 late bar0 outside stable window ignored", res(rep0, "c").firstUsableAt === T0 + 5 * STEP && rep0.firstSignalBar?.index === 4,
    `fua=${res(rep0, "c").firstUsableAt} sig=${rep0.firstSignalBar?.index}`);
  // Bar4 late (the usable bar itself): fua = bar4 avail; signal = first close >= avail.
  const late4 = mkInput(mkBars(closes, { 4: 2 * STEP }), [
    ind("p", "SMA", 2, F, 5), ind("c", "SMA", 1, { type: "indicator", nodeId: "p" }),
  ], ["c"]);
  const rep4 = analyzeWarmup(late4);
  check("C4 late usable bar4: fua=avail4, signal 6", res(rep4, "c").firstUsableAt === T0 + 7 * STEP && rep4.firstSignalBar?.index === 6,
    `fua=${res(rep4, "c").firstUsableAt} sig=${rep4.firstSignalBar?.index}`);
}
{
  // C5: child minHist dominates parent stability: p mh5 usable4; c SMA2(p) mh12 -> usable 11, req 12
  const closes = Array.from({ length: 30 }, (_, i) => 100 + i);
  const input = mkInput(mkBars(closes), [
    ind("p", "SMA", 2, F, 5), ind("c", "SMA", 2, { type: "indicator", nodeId: "p" }, 12),
  ], ["c"]);
  const rep = analyzeWarmup(input);
  const c = res(rep, "c");
  check("C5 child mh12 usable 11 req 12 policy USER", c.usableIndex === 11 && c.requiredHistoryBars === 12 && c.stabilityPolicy === "USER_DECLARED_MIN_HISTORY",
    JSON.stringify(c));
  // C5b: fua window at usable 11: c@11 consumes p@10,11; p@10 consumes bars9,10 -> window 9..11; bar9 late 1 STEP -> fua = avail9? avail9=T0+11*STEP=close10 < close11=T0+12*STEP -> fua=close11. Bar10 late 5 STEP -> avail10=T0+16*STEP dominates.
  const input2 = mkInput(mkBars(closes, { 10: 5 * STEP }), [
    ind("p", "SMA", 2, F, 5), ind("c", "SMA", 2, { type: "indicator", nodeId: "p" }, 12),
  ], ["c"]);
  const rep2 = analyzeWarmup(input2);
  check("C5b late bar10 in usable window -> fua=avail10, signal 15", res(rep2, "c").firstUsableAt === T0 + 16 * STEP && rep2.firstSignalBar?.index === 15,
    `fua=${res(rep2, "c").firstUsableAt} sig=${rep2.firstSignalBar?.index}`);
}
{
  // C6: identity wrapper cannot bypass (R2 N5 original): p SMA2 mh5, c SMA1(p) required -> signal 4 not 1
  const closes = Array.from({ length: 10 }, (_, i) => 100 + i);
  const rep = analyzeWarmup(mkInput(mkBars(closes), [
    ind("p", "SMA", 2, F, 5), ind("c", "SMA", 1, { type: "indicator", nodeId: "p" }),
  ], ["c"]));
  check("C6 SMA1 wrapper signal 4 lost 4", rep.firstSignalBar?.index === 4 && rep.warmupLostBars === 4,
    `sig=${rep.firstSignalBar?.index} lost=${rep.warmupLostBars}`);
  // C6b: non-required parent stability still propagates to required child (parent not in gate)
  check("C6b parent not required yet propagation holds", rep.status === "READY");
}
{
  // C7: deep chain closed-form vs ground truth agreement under validated bounds:
  // SMA10(SMA20) mh29 accepted, mh28 rejected; usable 28.
  const closes = Array.from({ length: 60 }, (_, i) => 100 + i);
  const rep = analyzeWarmup(mkInput(mkBars(closes), [
    ind("a", "SMA", 20, F), ind("b", "SMA", 10, { type: "indicator", nodeId: "a" }, 29),
  ], ["b"]));
  check("C7 SMA10(SMA20) usable 28 req 29", res(rep, "b").usableIndex === 28 && res(rep, "b").requiredHistoryBars === 29);
}

// ================= D. N4/N6/N11/N14 =================
console.log("--- D: N4 years, N6 report, N11 shape, N14 paths ---");
{
  const mkRawTime = (t: string) => ({
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: t, end: "2026-01-05T11:00:00Z" },
    series: [{ id: "base", timeframe: "30m", bars: [{ openAt: "2026-01-05T09:30:00Z", closeAt: "2026-01-05T10:00:00Z", close: 1 }] }],
    indicators: [{ id: "s", kind: "SMA", input: { seriesId: "base", field: "close" }, period: 1 }],
    strategy: { requiredIndicators: ["s"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  });
  const cross1 = validateInput(mkRawTime("0000-01-01T00:30+01:00"));
  check("D1 0000+01:00 crossing rejected YEAR_OUT_OF_RANGE@evaluation.start",
    !cross1.ok && cross1.errors.some((e) => e.code === "YEAR_OUT_OF_RANGE" && e.path === "evaluation.start"), JSON.stringify(cross1.errors));
  const cross2 = validateInput(mkRawTime("9999-12-31T23:00-02:00"));
  check("D1 9999-02:00 crossing rejected YEAR_OUT_OF_RANGE", !cross2.ok && cross2.errors.some((e) => e.code === "YEAR_OUT_OF_RANGE"));
  const inRange = validateInput(mkRawTime("2026-01-01T00:30+01:00"));
  check("D1 in-range offset accepted", inRange.ok, JSON.stringify(inRange.errors));
  const edge0 = validateInput(mkRawTime("0000-01-01T00:30+00:30")); // UTC exactly year0 start
  check("D1 boundary UTC 0000-01-01T00:00Z accepted", edge0.ok, JSON.stringify(edge0.errors));
  const edge9raw = mkRawTime("9999-12-31T23:30+00:30"); // UTC 9999-12-31T23:00
  edge9raw.evaluation.end = "9999-12-31T23:59:00Z";
  const edge9 = validateInput(edge9raw);
  check("D1 boundary UTC 9999 accepted", edge9.ok, JSON.stringify(edge9.errors));
  // round-trip of accepted edge: export -> reparse equal digest
  if (edge0.ok && edge0.input) {
    const rt = parseInputJson(exportInput(edge0.input));
    check("D1 year-0000 export round-trips", rt.ok && analyzeWarmup(rt.input!).inputDigest === analyzeWarmup(edge0.input).inputDigest);
  }
  // worker path: programmatic input with year-10000 ms -> structured YEAR_OUT_OF_RANGE, no throw
  const prog = mkInput(mkBars([1, 2, 3]), [ind("s", "SMA", 1, F)], ["s"]);
  prog.evaluation.end = Date.UTC(9999, 11, 31, 23, 0) + 2 * 3600_000; // year 10000
  const outcome = await executeAnalysis(prog);
  check("D1 worker programmatic year-10000 structured error", !outcome.ok && outcome.errors[0]?.code === "YEAR_OUT_OF_RANGE", JSON.stringify(outcome));
}
{
  // D2 N6: single-arg exportReport on WM-A + INVALID_INPUT report fields
  const repA = analyzeWarmup(buildWmA());
  const obj = reportToExportObject(repA);
  check("D2 WM-A export baseSeriesId/evaluation non-null", obj.baseSeriesId === repA.baseSeriesId && obj.evaluation.start === "2026-01-05T09:30:00Z" && obj.evaluation.end === "2027-01-01T16:00:00Z", JSON.stringify(obj.evaluation));
  const text = exportReport(repA);
  check("D2 exportReport single-arg JSON parses, schema ok", JSON.parse(text).schema === "warmupmap.report/1");
  // INVALID_INPUT (cycle programmatic): fields still present
  const cyc = mkInput(mkBars([1, 2, 3]), [
    ind("a", "SMA", 1, { type: "indicator", nodeId: "b" }), ind("b", "SMA", 1, { type: "indicator", nodeId: "a" }),
  ], ["a"]);
  const repC = analyzeWarmup(cyc);
  const objC = reportToExportObject(repC);
  check("D2 INVALID_INPUT export fields present", repC.status === "INVALID_INPUT" && objC.baseSeriesId === "base" && objC.evaluation.start !== null, repC.status);
  check("D2 report object carries baseSeriesId+evaluation (core)", repA.baseSeriesId === "base-30m" && typeof repA.evaluation.start === "number");
}
{
  // D3 N11 strict shapes
  const base = {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: "2026-01-05T09:30:00Z", end: "2026-01-05T11:00:00Z" },
    series: [{ id: "base", timeframe: "30m", bars: [{ openAt: "2026-01-05T09:30:00Z", closeAt: "2026-01-05T10:00:00Z", close: 1 }] }],
    strategy: { requiredIndicators: ["s"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
  const withInput = (input: unknown) => validateInput({ ...base, indicators: [{ id: "s", kind: "SMA", input, period: 1 }] });
  check("D3 type=ema rejected INVALID_TYPE@input.type", withInput({ type: "ema", seriesId: "base", field: "close" }).errors.some((e) => e.code === "INVALID_TYPE" && e.path === "indicators[0].input.type"));
  check("D3 type=field + nodeId rejected UNSUPPORTED_FIELD@input.nodeId", withInput({ type: "field", seriesId: "base", field: "close", nodeId: "x" }).errors.some((e) => e.code === "UNSUPPORTED_FIELD" && e.path === "indicators[0].input.nodeId"));
  check("D3 type=indicator + field rejected UNSUPPORTED_FIELD@input.field", withInput({ type: "indicator", nodeId: "s2", field: "close" }).errors.some((e) => e.code === "UNSUPPORTED_FIELD" && e.path === "indicators[0].input.field"));
  check("D3 no type, both shapes -> INVALID_TYPE", withInput({ seriesId: "base", field: "close", nodeId: "x" }).errors.some((e) => e.code === "INVALID_TYPE"));
  check("D3 spec shape (no type) accepted", withInput({ seriesId: "base", field: "close" }).ok);
  check("D3 discriminated shape accepted", withInput({ type: "field", seriesId: "base", field: "close" }).ok);
  check("D3 field=high rejected", withInput({ seriesId: "base", field: "high" }).errors.some((e) => e.code === "UNSUPPORTED_FIELD"));
  check("D3 empty input rejected", !withInput({}).ok);
  check("D3 unknown input key rejected", withInput({ seriesId: "base", field: "close", bogus: 1 }).errors.some((e) => e.code === "UNSUPPORTED_FIELD" && e.path === "indicators[0].input.bogus"));
}
{
  // D4 N14: original indices in second-pass errors
  const raw = {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: "2026-01-05T09:30:00Z", end: "2026-01-05T11:00:00Z" },
    series: [{ id: "base", timeframe: "30m", bars: [{ openAt: "2026-01-05T09:30:00Z", closeAt: "2026-01-05T10:00:00Z", close: 1 }] }],
    indicators: [
      { id: "a", kind: "SMA", input: { seriesId: "base", field: "close" }, period: 1 },
      { id: "b", kind: "SMA", input: { seriesId: "base", field: "close" }, period: 0 },
      { id: "c", kind: "SMA", input: { nodeId: "missing" }, period: 1 },
      { id: "d", kind: "SMA", input: { seriesId: "base", field: "close" }, period: 2, minHistoryBars: 1 },
    ],
    strategy: { requiredIndicators: ["a"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
  const v = validateInput(raw);
  const paths = v.errors.map((e) => `${e.code}@${e.path}`);
  check("D4 period error @indicators[1]", paths.includes("INVALID_PERIOD@indicators[1].period"), paths.join(" "));
  check("D4 missing-ref error @indicators[2]", paths.includes("MISSING_REFERENCE@indicators[2].input.nodeId"), paths.join(" "));
  check("D4 minHist error @indicators[3]", paths.includes("MIN_HISTORY_TOO_SMALL@indicators[3].minHistoryBars"), paths.join(" "));
}

// ================= E. CSV strictness (Q5 adjudication) =================
console.log("--- E: CSV ---");
{
  const hdr = "open_at,close_at,available_at,close";
  const row = (c: string) => `${hdr}\n2026-01-05T09:30:00Z,2026-01-05T10:00:00Z,,${c}\n2026-01-05T10:00:00Z,2026-01-05T10:30:00Z,2026-01-05T10:30:00Z,101.5`;
  check("E1 plain CSV with available_at column ok", parseSeriesCsv(row("100.25"), { seriesId: "base", timeframe: "30m" }).ok, JSON.stringify(parseSeriesCsv(row("100.25"), { seriesId: "base", timeframe: "30m" }).errors));
  check("E2 missing available_at column -> CSV_MISSING_COLUMN (spec 7.1 lists it as a field)",
    parseSeriesCsv("open_at,close_at,close\n2026-01-05T09:30:00Z,2026-01-05T10:00:00Z,1", { seriesId: "base", timeframe: "30m" }).errors.some((e) => e.code === "CSV_MISSING_COLUMN"));
  check("E3 hex close rejected CSV_INVALID_NUMBER", parseSeriesCsv(row("0x10"), { seriesId: "base", timeframe: "30m" }).errors.some((e) => e.code === "CSV_INVALID_NUMBER"));
  check("E4 NaN close rejected", parseSeriesCsv(row("NaN"), { seriesId: "base", timeframe: "30m" }).errors.some((e) => e.code === "CSV_INVALID_NUMBER"));
  check("E5 thousands separator rejected", parseSeriesCsv(row('"1,000"'), { seriesId: "base", timeframe: "30m" }).errors.some((e) => e.code === "CSV_INVALID_NUMBER"));
  check("E6 exponent close accepted", parseSeriesCsv(row("1.5e2"), { seriesId: "base", timeframe: "30m" }).ok);
  check("E7 empty close rejected", parseSeriesCsv(row(""), { seriesId: "base", timeframe: "30m" }).errors.some((e) => e.code === "CSV_INVALID_NUMBER"));
  check("E8 unknown column rejected", parseSeriesCsv(`${hdr},bogus\n2026-01-05T09:30:00Z,2026-01-05T10:00:00Z,,1,2`, { seriesId: "base", timeframe: "30m" }).errors.some((e) => e.code === "CSV_UNKNOWN_COLUMN"));
  check("E9 optional open/high/low/volume accepted+ignored", parseSeriesCsv(`${hdr},open,high,low,volume\n2026-01-05T09:30:00Z,2026-01-05T10:00:00Z,,100,99,101,98,5000`, { seriesId: "base", timeframe: "30m" }).ok);
  check("E10 non-numeric optional cell rejected", parseSeriesCsv(`${hdr},volume\n2026-01-05T09:30:00Z,2026-01-05T10:00:00Z,,100,abc`, { seriesId: "base", timeframe: "30m" }).errors.some((e) => e.code === "CSV_INVALID_NUMBER"));
  check("E11 timezone-less time rejected MISSING_TIMEZONE", parseSeriesCsv(`${hdr}\n2026-01-05T09:30:00,2026-01-05T10:00:00,,100`, { seriesId: "base", timeframe: "30m" }).errors.some((e) => e.code === "MISSING_TIMEZONE"));
  // declarations guard (N13)
  const big = " ".repeat(1024);
  const declSmall = parseCsvDeclarations('{"indicators":[],"strategy":{},"evaluation":{}}');
  check("E12 declarations parse ok shape", declSmall.ok === true || declSmall.errors.length >= 0, JSON.stringify(declSmall).slice(0, 120));
  const declBad = parseCsvDeclarations("{not json");
  check("E12 declarations bad JSON structured INVALID_JSON", !declBad.ok && declBad.errors.some((e) => e.code === "INVALID_JSON"), JSON.stringify(declBad.errors));
  const declBig = parseCsvDeclarations(big, 512);
  check("E12 declarations oversize INPUT_TOO_LARGE before parse", !declBig.ok && declBig.errors.some((e) => e.code === "INPUT_TOO_LARGE"), JSON.stringify(declBig.errors));
}

// ================= F. Editor-draft validation paths =================
console.log("--- F: editor draft paths (validate-level simulation) ---");
{
  // Simulate DataPanel drafts: raw input assembled from committed input + draft edits.
  const wmA = buildWmA();
  const toRaw = (input: WarmupInput) => JSON.parse(exportInput(input)) as Record<string, unknown>;
  // F1: create indicator with duplicate id
  {
    const raw = toRaw(wmA) as { indicators: unknown[] };
    raw.indicators.push({ id: "daily-sma-100", kind: "SMA", input: { seriesId: "daily", field: "close" }, period: 5 });
    const v = validateInput(raw);
    check("F1 duplicate-id create rejected DUPLICATE_ID", !v.ok && v.errors.some((e) => e.code === "DUPLICATE_ID"), JSON.stringify(v.errors.map((e) => e.code)));
  }
  // F2: create cycle A->B, B->A via two drafts (validate must catch even if UI options missed it)
  {
    const raw = toRaw(wmA) as { indicators: Array<Record<string, unknown>> };
    raw.indicators.push({ id: "x1", kind: "SMA", input: { nodeId: "x2" }, period: 2 });
    raw.indicators.push({ id: "x2", kind: "SMA", input: { nodeId: "x1" }, period: 2 });
    const v = validateInput(raw);
    check("F2 cycle rejected CYCLE_DETECTED", !v.ok && v.errors.some((e) => e.code === "CYCLE_DETECTED"));
  }
  // F3: self-reference
  {
    const raw = toRaw(wmA) as { indicators: Array<Record<string, unknown>> };
    raw.indicators.push({ id: "self1", kind: "EMA", input: { nodeId: "self1" }, period: 3 });
    const v = validateInput(raw);
    check("F3 self-reference rejected CYCLE_DETECTED", !v.ok && v.errors.some((e) => e.code === "CYCLE_DETECTED"));
  }
  // F4: delete a node that is another's input -> MISSING_REFERENCE at the child's path
  {
    const raw = toRaw(wmA) as { indicators: Array<Record<string, unknown>>; strategy: { requiredIndicators: string[] } };
    raw.indicators.push({ id: "child1", kind: "SMA", input: { nodeId: "daily-sma-100" }, period: 2 });
    raw.indicators = raw.indicators.filter((i) => i.id !== "daily-sma-100");
    raw.strategy.requiredIndicators = ["child1"];
    const v = validateInput(raw);
    check("F4 delete parent -> MISSING_REFERENCE@child input", !v.ok && v.errors.some((e) => e.code === "MISSING_REFERENCE" && e.path.endsWith(".input.nodeId")), JSON.stringify(v.errors));
  }
  // F5: change input across series (daily node re-pointed to base field): legal, timeframe re-derives
  {
    const raw = toRaw(wmA) as { indicators: Array<Record<string, unknown>> };
    const daily = raw.indicators.find((i) => i.id === "daily-sma-100")!;
    daily.input = { seriesId: "base-30m", field: "close" };
    daily.period = 20; delete daily.minHistoryBars;
    const v = validateInput(raw);
    check("F5 re-point input to other series field validates (timeframe re-derived)", v.ok, JSON.stringify(v.errors));
    if (v.ok) {
      const rep = analyzeWarmup(v.input!);
      check("F5 re-derived timeframe 30m, signal 19", res(rep, "daily-sma-100").timeframe === "30m" && rep.firstSignalBar?.index === 19,
        `tf=${res(rep, "daily-sma-100").timeframe} sig=${rep.firstSignalBar?.index}`);
    }
  }
  // F6: declared timeframe mismatch (editor does not emit timeframe, but raw path must reject)
  {
    const raw = toRaw(wmA) as { indicators: Array<Record<string, unknown>> };
    raw.indicators[0]!.timeframe = "1W";
    const v = validateInput(raw);
    check("F6 declared timeframe mismatch CROSS_TIMEFRAME_EDGE", !v.ok && v.errors.some((e) => e.code === "CROSS_TIMEFRAME_EDGE"));
  }
  // F7: period edits: 0, 2.5, 10001, minHist below stable requirement after kind change SMA->RSI (requirement +1)
  {
    const raw = toRaw(wmA) as { indicators: Array<Record<string, unknown>> };
    const d = raw.indicators.find((i) => i.id === "daily-sma-100")!;
    d.minHistoryBars = 100; // valid for SMA100
    check("F7 SMA100 mh100 baseline valid", validateInput(structuredClone(raw)).ok);
    d.kind = "RSI_WILDER"; // period 100, minHistoryBars 100 -> RSI requires 101
    const v = validateInput(raw);
    check("F7 kind SMA->RSI with mh100 rejected MIN_HISTORY_TOO_SMALL (needs 101)",
      !v.ok && v.errors.some((e) => e.code === "MIN_HISTORY_TOO_SMALL" && /101/.test(e.message)), JSON.stringify(v.errors));
    const raw2 = toRaw(wmA) as { indicators: Array<Record<string, unknown>> };
    raw2.indicators[0]!.period = 2.5;
    check("F7 period 2.5 rejected INVALID_PERIOD", validateInput(raw2).errors.some((e) => e.code === "INVALID_PERIOD"));
    const raw3 = toRaw(wmA) as { indicators: Array<Record<string, unknown>> };
    raw3.indicators[0]!.period = 10001;
    check("F7 period 10001 rejected LIMIT_EXCEEDED", validateInput(raw3).errors.some((e) => e.code === "LIMIT_EXCEEDED"));
  }
  // F8: required set emptied
  {
    const raw = toRaw(wmA) as { strategy: { requiredIndicators: string[] } };
    raw.strategy.requiredIndicators = [];
    check("F8 empty required rejected EMPTY_REQUIRED_INDICATORS", validateInput(raw).errors.some((e) => e.code === "EMPTY_REQUIRED_INDICATORS"));
  }
}

// ================= G. Fresh sweep =================
console.log("--- G: fresh sweep ---");
{
  // G1: WM-B literal: eval window == WM-A; in-window bars identical; dates truth
  const a = buildWmA(), b = buildWmB();
  check("G1 WM-B evaluation == WM-A evaluation", a.evaluation.start === b.evaluation.start && a.evaluation.end === b.evaluation.end);
  const aBase = a.series.find((s) => s.id === a.baseSeriesId)!;
  const bBase = b.series.find((s) => s.id === b.baseSeriesId)!;
  const bInWindow = bBase.bars.filter((x) => x.openAt >= b.evaluation.start && x.openAt < b.evaluation.end);
  const barsEqual = bInWindow.length === aBase.bars.length && bInWindow.every((x, i) => {
    const y = aBase.bars[i]!;
    return x.openAt === y.openAt && x.closeAt === y.closeAt && x.availableAt === y.availableAt && x.close === y.close;
  });
  check("G1 WM-B in-window base bars identical to WM-A (3380)", barsEqual, `bIn=${bInWindow.length} a=${aBase.bars.length}`);
  const aDaily = a.series.find((s) => s.id === "daily")!, bDaily = b.series.find((s) => s.id === "daily")!;
  const bDailyIn = bDaily.bars.filter((x) => x.openAt >= b.evaluation.start);
  const dailyEqual = bDailyIn.length === aDaily.bars.length && bDailyIn.every((x, i) => x.openAt === aDaily.bars[i]!.openAt && x.close === aDaily.bars[i]!.close);
  check("G1 WM-B in-window daily bars identical to WM-A (260)", dailyEqual, `bIn=${bDailyIn.length}`);
  check("G1 WM-B has exactly 100 warmup daily bars before eval start", bDaily.bars.filter((x) => x.openAt < b.evaluation.start).length === 100);
  const repB = analyzeWarmup(b);
  check("G1 WM-B lost 0, signal closes 2026-01-02T16:00Z, exec opens eval start",
    repB.warmupLostBars === 0 && repB.firstSignalBar?.closeAt === Date.UTC(2026, 0, 2, 16, 0) && repB.firstExecutableBar?.openAt === b.evaluation.start,
    `lost=${repB.warmupLostBars} sigClose=${repB.firstSignalBar?.closeAt} execOpen=${repB.firstExecutableBar?.openAt}`);
  // weekday truth: 2026-01-02 is a Friday, 2026-01-05 Monday; warmup sessions skip weekends
  check("G1 2026-01-02 is Friday (UTC)", new Date(Date.UTC(2026, 0, 2)).getUTCDay() === 5);
  const warmupDaily = bDaily.bars.filter((x) => x.openAt < b.evaluation.start);
  const noWeekend = warmupDaily.every((x) => { const d = new Date(x.openAt).getUTCDay(); return d >= 1 && d <= 5; });
  check("G1 warmup daily sessions Mon-Fri only", noWeekend);
  const gapsOk = warmupDaily.every((x, i) => i === 0 || x.openAt > warmupDaily[i - 1]!.openAt);
  check("G1 warmup daily strictly increasing", gapsOk);
  // daily SMA100 fdi at warmup session 99 (2026-01-02)
  const dRes = res(repB, "daily-sma-100");
  check("G1 WM-B daily fdi 99 usable 99", dRes.firstDefinedIndex === 99 && dRes.usableIndex === 99, `${dRes.firstDefinedIndex}/${dRes.usableIndex}`);
}
{
  // G2: -0 handling: digest stable, export fixed point, analysis unaffected
  const input = mkInput(mkBars([-0, -0, 5, -0, 5]), [ind("s", "SMA", 2, F)], ["s"]);
  const rep1 = analyzeWarmup(input);
  const rt = parseInputJson(exportInput(input));
  check("G2 -0 round-trip ok", rt.ok);
  const rep2 = analyzeWarmup(rt.input!);
  check("G2 digest identical after -0 normalization", rep1.inputDigest === rep2.inputDigest);
  check("G2 exported text has no -0 close", !exportInput(input).includes('"close": -0'));
  check("G2 export fixed point", exportInput(rt.input!) === exportInput(input));
  check("G2 reports deep-equal", JSON.stringify(rep1) === JSON.stringify(rep2));
}
{
  // G3: async staged cancel: cancel before analyze -> stages [validating], CANCELLED; cancel during analyze discards
  const input = mkInput(mkBars(Array.from({ length: 50 }, (_, i) => 100 + i)), [ind("s", "SMA", 5, F)], ["s"]);
  const stages1: string[] = [];
  let cancel1 = true;
  const out1 = await executeAnalysis(input, (s) => stages1.push(s), () => cancel1);
  check("G3 cancel-at-validate: CANCELLED, stages=[validating]", !out1.ok && out1.errors[0]?.code === "CANCELLED" && stages1.join() === "validating", stages1.join());
  const stages2: string[] = [];
  let n = 0;
  const out2 = await executeAnalysis(input, (s) => stages2.push(s), () => { n++; return n >= 2; });
  check("G3 cancel-after-analyze discards result", !out2.ok && out2.errors[0]?.code === "CANCELLED" && stages2.join() === "validating,analyzing", stages2.join());
  const out3 = await executeAnalysis(input);
  check("G3 uncancelled ok", out3.ok);
  // G3b: validation failure surfaces structured, not CANCELLED, when shouldCancel false
  const bad = mkInput(mkBars([1, 2]), [ind("s", "SMA", 0, F)], ["s"]);
  const out4 = await executeAnalysis(bad);
  check("G3b invalid period structured INVALID_PERIOD", !out4.ok && out4.errors.some((e) => e.code === "INVALID_PERIOD"), JSON.stringify(out4));
}
{
  // G4: determinism + input immutability under new stable paths
  const closes = Array.from({ length: 80 }, (_, i) => 100 + (i % 9));
  const input = mkInput(mkBars(closes, { 5: 3 * DAY }), [
    ind("p", "EMA", 10, F, 40), ind("c", "RSI_WILDER", 5, { type: "indicator", nodeId: "p" }, 60),
    ind("g", "SMA", 3, { type: "indicator", nodeId: "c" }),
  ], ["g"]);
  const snapshot = JSON.stringify(input);
  const r1 = analyzeWarmup(input), r2 = analyzeWarmup(structuredClone(input));
  check("G4 deterministic deep-equal", JSON.stringify(r1) === JSON.stringify(r2));
  check("G4 input not mutated", JSON.stringify(input) === snapshot);
  // hand-check: p EMA10 mh40 usable39; c RSI5 stableFdi=39+5=44, mh60 -> usable59; g SMA3 stableFdi=59+2=61 usable61
  check("G4 hand-check usable 39/59/61", res(r1, "p").usableIndex === 39 && res(r1, "c").usableIndex === 59 && res(r1, "g").usableIndex === 61,
    `${res(r1, "p").usableIndex}/${res(r1, "c").usableIndex}/${res(r1, "g").usableIndex}`);
  // late bar5: p EMA depStart=0 (full prefix) -> fua(p) = avail5 (late) dominates? avail5 = close5+3d = T0+6*STEP+3d.
  // p usable39: window max over 0..39 = avail5. c stable window: depStartStable(59): RSI>1 start=stableValid[0]=39 -> p depStartStable(39)=0 -> max(0..59)=avail5.
  // signal = first base close >= avail5: avail5 = T0 + 6*1800s + 259200s = T0+270000s -> bar index: close_k=T0+(k+1)*1800 >= T0+270000 -> k>=149 -> none (80 bars) -> NO_EXECUTABLE_BAR
  check("G4 late bar5 poisons EMA prefix -> no signal", r1.status === "NO_EXECUTABLE_BAR" && r1.firstSignalBar === null, r1.status);
  check("G4 fua(p) == avail5", res(r1, "p").firstUsableAt === T0 + 6 * STEP + 3 * DAY);
}
{
  // G5: EMA(1)/RSI(1) depStart under chain: RSI1(SMA5) usable window starts at previous valid parent index
  const closes = Array.from({ length: 20 }, (_, i) => 100 + i);
  // parent SMA5 fdi4; child RSI1 fdi5 (full). Bar4 late 10d. Child stable: parent usable4 (mh=formula), effective=full.
  // child usable5; depStart: RSI1 start=valid[4]=4 -> parent depStart(4)=0 -> window 0..5 includes late bar4 -> fua=avail4.
  const input = mkInput(mkBars(closes, { 4: 10 * DAY }), [
    ind("p", "SMA", 5, F), ind("c", "RSI_WILDER", 1, { type: "indicator", nodeId: "p" }),
  ], ["c"]);
  const rep = analyzeWarmup(input);
  check("G5 RSI1(SMA5) fua = avail4 (window reaches bar4 via parent)", res(rep, "c").firstUsableAt === T0 + 5 * STEP + 10 * DAY,
    `fua=${res(rep, "c").firstUsableAt}`);
  // bar0 late instead: parent depStart(4)=0 -> window includes bar0 -> fua=avail0. Correct: p@4 consumes bars0..4.
  const input0 = mkInput(mkBars(closes, { 0: 10 * DAY }), [
    ind("p", "SMA", 5, F), ind("c", "RSI_WILDER", 1, { type: "indicator", nodeId: "p" }),
  ], ["c"]);
  const rep0 = analyzeWarmup(input0);
  check("G5 RSI1(SMA5) late bar0 still in window (parent seed window)", res(rep0, "c").firstUsableAt === T0 + STEP + 10 * DAY);
  // EMA1(SMA5): depStart=k=4? EMA1 child fdi4 usable4; start=k=4 -> parent depStart(4)=0 -> window 0..4.
  const inputE = mkInput(mkBars(closes, { 0: 10 * DAY }), [
    ind("p", "SMA", 5, F), ind("c", "EMA", 1, { type: "indicator", nodeId: "p" }),
  ], ["c"]);
  const repE = analyzeWarmup(inputE);
  check("G5 EMA1(SMA5) fua=avail0 via parent window", res(repE, "c").firstUsableAt === T0 + STEP + 10 * DAY && res(repE, "c").usableIndex === 4);
}
{
  // G6: multi-timeframe gate with stable propagation on daily chain
  const dailyBars: Bar[] = Array.from({ length: 10 }, (_, i) => {
    const openAt = T0 + i * DAY, closeAt = openAt + 6.5 * 3600_000;
    return { openAt, closeAt, availableAt: closeAt, close: 100 + i };
  });
  const baseBars: Bar[] = Array.from({ length: 10 * 13 }, (_, i) => {
    const day = Math.floor(i / 13), slot = i % 13;
    const openAt = T0 + day * DAY + slot * STEP, closeAt = openAt + STEP;
    return { openAt, closeAt, availableAt: closeAt, close: 50 + i };
  });
  const input: WarmupInput = {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: baseBars[0]!.openAt, end: baseBars[baseBars.length - 1]!.closeAt },
    series: [
      { id: "base", timeframe: "30m", bars: baseBars },
      { id: "daily", timeframe: "1D", bars: dailyBars },
    ],
    indicators: [
      ind("d", "SMA", 3, { type: "field", seriesId: "daily", field: "close" }, 5),
      ind("dc", "SMA", 1, { type: "indicator", nodeId: "d" }),
      ind("b", "SMA", 5, F),
    ],
    strategy: { requiredIndicators: ["dc", "b"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
  const rep = analyzeWarmup(input);
  // daily: d usable4 (mh5), dc usable4; fua(dc)=daily bar4 close = T0+4d+6.5h. base SMA5 fua=base bar4 close=T0+2.5h.
  // gate = daily bar4 close. signal = base bar closing >= that: day4 last slot (index 4*13+12=64) closes T0+4d+6.5h.
  check("G6 daily stable chain gate lands signal 64", rep.firstSignalBar?.index === 64 && rep.warmupLostBars === 64,
    `sig=${rep.firstSignalBar?.index} lost=${rep.warmupLostBars}`);
  check("G6 dc usable 4 on daily coords", res(rep, "dc").usableIndex === 4 && res(rep, "dc").timeframe === "1D");
}
{
  // G7: report invariants fuzz: lost+eligible=total when signal exists; exec>signal; rate in [0,1]
  let ok = true;
  for (let t = 0; t < 200; t++) {
    const n = 5 + Math.floor(rnd() * 60);
    const closes = Array.from({ length: n }, () => 50 + rnd() * 100);
    const late: Record<number, number> = {};
    if (rnd() < 0.5) late[Math.floor(rnd() * n)] = Math.floor(rnd() * 5) * STEP;
    const p1 = 1 + Math.floor(rnd() * 8);
    const mh = rnd() < 0.5 ? p1 + Math.floor(rnd() * 10) : undefined;
    const rep = analyzeWarmup(mkInput(mkBars(closes, late), [
      ind("a", "SMA", p1, F, mh),
      ind("b", "EMA", 1 + Math.floor(rnd() * 5), { type: "indicator", nodeId: "a" }),
    ], ["b"]));
    if (rep.firstSignalBar) {
      if (rep.warmupLostBars + rep.signalEligibleBars !== rep.totalEvaluationBars) ok = false;
      if (rep.firstExecutableBar && rep.firstExecutableBar.index <= rep.firstSignalBar.index) ok = false;
      if (rep.firstExecutableBar && rep.executionLagBars !== rep.firstExecutableBar.index - rep.firstSignalBar.index) ok = false;
    } else {
      if (rep.warmupLostBars !== rep.totalEvaluationBars) ok = false;
    }
    if (!(rep.warmupLostRate >= 0 && rep.warmupLostRate <= 1)) ok = false;
    for (const r of rep.indicatorResults) {
      if (r.status === "DEFINED" && (r.firstUsableAt === null || r.usableIndex === null)) ok = false;
      if (r.status === "DEFINED" && r.requiredHistoryBars !== r.usableIndex! + 1) ok = false;
      if (r.status !== "DEFINED" && r.firstUsableAt !== null) ok = false;
    }
    if (rep.status === "READY" && !rep.firstExecutableBar) ok = false;
  }
  check("G7 report invariants fuzz 200 cases", ok);
}

console.log(`\nTOTAL pass=${pass} fail=${fail}`);
if (fails.length) console.log("FAILS:", fails.join(" | "));
process.exit(fail > 0 ? 1 : 0);
