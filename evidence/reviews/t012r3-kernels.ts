// T012-R3 streaming-kernel review probe.
// 1) Streaming kernels vs an independent materialized reference (valid
//    subsequence arrays, fresh-window DD sums, materialized EMA seed /
//    RSI changes) — bitwise equality over random + extreme series.
//    (Old-vs-new bitwise equality is covered separately by
//    t012r3-oldnew.ts run in both worktrees.)
// 2) DD sliding-sum accuracy vs exact rational arithmetic (BigInt):
//    ulp distance of SMA outputs from the correctly rounded exact
//    window mean, extreme exponent mixes; window-outside influence.
// 3) Kernel totality at huge programmatic periods (separate modes):
//    node ... huge-period <period> — run under a heap cap by the caller.
// Usage: npx vite-node evidence/reviews/t012r3-kernels.ts [huge-period N]
import { computeIndicator } from "../../src/core/indicators";

const mode = process.argv[2];
if (mode === "huge-period") {
  const period = Number(process.argv[3]);
  const input = [10, 20, 30, 40, 50];
  const t0 = Date.now();
  try {
    const out = computeIndicator({ kind: "SMA", period }, input);
    console.log(JSON.stringify({ period, ok: true, out, ms: Date.now() - t0, heapMiB: Math.round(process.memoryUsage().heapUsed / 1048576) }));
  } catch (e) {
    console.log(JSON.stringify({ period, ok: false, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e), ms: Date.now() - t0 }));
    process.exit(3);
  }
  process.exit(0);
}

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) pass++; else { fail++; failures.push(`${name} ${detail}`); }
}
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const dv = new DataView(new ArrayBuffer(8));
function bits(x: number): bigint { dv.setFloat64(0, x); return dv.getBigUint64(0); }
function sameBits(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return a === b;
  return bits(a) === bits(b);
}

// ---------- materialized reference kernels (independent structure) ----------
function twoSum(a: number, b: number): [number, number] {
  const s = a + b; const bb = s - a; const e = a - (s - bb) + (b - bb); return [s, e];
}
function ddAdd(s: number, e: number, x: number): [number, number] {
  const [t, err] = twoSum(s, x); const e2 = e + err; const s2 = t + e2; const e3 = e2 - (s2 - t); return [s2, e3];
}
function refSMA(values: (number | null)[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (period === 1) { values.forEach((v, i) => { if (v !== null && Number.isFinite(v)) out[i] = v; }); return out; }
  const validIdx: number[] = []; const validVal: number[] = [];
  values.forEach((v, i) => { if (v !== null && Number.isFinite(v)) { validIdx.push(i); validVal.push(v); } });
  let s = 0, e = 0;
  for (let j = 0; j < validVal.length; j++) {
    [s, e] = ddAdd(s, e, validVal[j] as number);
    if (j >= period) [s, e] = ddAdd(s, e, -(validVal[j - period] as number));
    if (j < period - 1) continue;
    if (!Number.isFinite(s) || !Number.isFinite(e)) {
      s = 0; e = 0;
      for (let t = j - period + 1; t <= j; t++) [s, e] = ddAdd(s, e, validVal[t] as number);
    }
    const mean = (s + e) / period;
    out[validIdx[j] as number] = Number.isFinite(mean) ? mean : null;
  }
  return out;
}
function refEMA(values: (number | null)[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  const validIdx: number[] = []; const validVal: number[] = [];
  values.forEach((v, i) => { if (v !== null && Number.isFinite(v)) { validIdx.push(i); validVal.push(v); } });
  if (validVal.length < period) return out;
  let s = 0, e = 0;
  for (let j = 0; j < period; j++) [s, e] = ddAdd(s, e, validVal[j] as number);
  let ema = (s + e) / period;
  out[validIdx[period - 1] as number] = Number.isFinite(ema) ? ema : null;
  const alpha = 2 / (period + 1);
  for (let j = period; j < validVal.length; j++) {
    ema = alpha * (validVal[j] as number) + (1 - alpha) * ema;
    out[validIdx[j] as number] = Number.isFinite(ema) ? ema : null;
  }
  return out;
}
function refRSI(values: (number | null)[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  const validIdx: number[] = []; const validVal: number[] = [];
  values.forEach((v, i) => { if (v !== null && Number.isFinite(v)) { validIdx.push(i); validVal.push(v); } });
  const rsi = (g: number, l: number) => (l === 0 ? (g > 0 ? 100 : 50) : 100 - 100 / (1 + g / l));
  let avgG = 0, avgL = 0;
  for (let j = 1; j < validVal.length; j++) {
    const ch = (validVal[j] as number) - (validVal[j - 1] as number);
    if (j <= period) {
      if (ch > 0) avgG += ch; else avgL -= ch;
      if (j === period) { avgG /= period; avgL /= period; const r = rsi(avgG, avgL); out[validIdx[j] as number] = Number.isFinite(r) ? r : null; }
    } else {
      const g = ch > 0 ? ch : 0, l = ch < 0 ? -ch : 0;
      avgG = (avgG * (period - 1) + g) / period;
      avgL = (avgL * (period - 1) + l) / period;
      const r = rsi(avgG, avgL);
      out[validIdx[j] as number] = Number.isFinite(r) ? r : null;
    }
  }
  return out;
}

{
  const rng = mulberry32(20261214);
  const pools: Array<[string, () => number]> = [
    ["plain", () => 100 + rng() * 20 - 10],
    ["extreme-mix", () => (rng() * 2 - 1) * 10 ** [-12, -6, -2, 0, 3, 8, 12, 15][Math.floor(rng() * 8)] * (1 + rng())],
    ["bounds", () => [1e15, -1e15, 1e15 - 0.125, 0, -0, 5e14][Math.floor(rng() * 6)] as number],
    ["overflow", () => [1.7e308, -1.7e308, 1, 8e307, 1.79e308][Math.floor(rng() * 5)] as number],
    ["subnormal", () => [5e-324, -5e-324, 1e-320, 0, 1e-310][Math.floor(rng() * 5)] as number],
  ];
  let mismatches = 0; let compared = 0;
  for (const [pname, gen] of pools) {
    for (let trial = 0; trial < 8; trial++) {
      const vals: (number | null)[] = [];
      for (let i = 0; i < 500; i++) vals.push(rng() < 0.1 ? null : gen());
      for (const period of [1, 2, 3, 7, 14, 50, 499]) {
        const pairs: Array<[(number | null)[], (number | null)[]]> = [
          [computeIndicator({ kind: "SMA", period }, vals), refSMA(vals, period)],
          [computeIndicator({ kind: "EMA", period }, vals), refEMA(vals, period)],
          [computeIndicator({ kind: "RSI_WILDER", period }, vals), refRSI(vals, period)],
        ];
        for (const [prod, ref] of pairs) {
          for (let i = 0; i < vals.length; i++) {
            compared++;
            if (!sameBits(prod[i] ?? null, ref[i] ?? null)) { mismatches++; if (mismatches <= 3) failures.push(`bitwise ${pname} p${period} i${i} prod=${prod[i]} ref=${ref[i]}`); }
          }
        }
      }
    }
  }
  check(`streaming vs materialized reference bitwise (${compared} values)`, mismatches === 0, `mismatches=${mismatches}`);
}

// ---------- exact rational DD bound ----------
function decompose(x: number): { m: bigint; e: number } {
  dv.setFloat64(0, x);
  const b = dv.getBigUint64(0);
  const sign = (b >> 63n) === 1n ? -1n : 1n;
  const exp = Number((b >> 52n) & 0x7ffn);
  const frac = b & ((1n << 52n) - 1n);
  if (exp === 0) return { m: sign * frac, e: -1074 };
  return { m: sign * ((1n << 52n) + frac), e: exp - 1075 };
}
function exactMean(values: number[], period: number): number {
  // correctly rounded (nearest-even via BigInt division) exact mean
  const parts = values.map(decompose);
  const minE = Math.min(...parts.map((p) => p.e));
  let sum = 0n;
  for (const p of parts) sum += p.m << BigInt(p.e - minE);
  // mean = sum * 2^minE / period; convert to double with correct rounding:
  // scale sum so quotient has ~60 bits, then round to 53.
  const neg = sum < 0n;
  let s = neg ? -sum : sum;
  // value = s * 2^minE / period. Compute integer q = floor(s * 2^k / period) with enough bits.
  const k = 200;
  const scaled = (s << BigInt(k)) / BigInt(period);
  const rem = (s << BigInt(k)) % BigInt(period);
  // scaled approximates mean * 2^(k-minE); round scaled to 53-bit mantissa
  const bitLen = scaled.toString(2).length;
  const shift = bitLen - 53;
  let mant: bigint; let exp2: number;
  if (shift > 0) {
    const sh = BigInt(shift);
    const dropped = scaled & ((1n << sh) - 1n);
    mant = scaled >> sh;
    const half = 1n << (sh - 1n);
    if (dropped > half || (dropped === half && (rem > 0n || (mant & 1n) === 1n))) mant += 1n;
    exp2 = shift;
  } else { mant = scaled; exp2 = 0; }
  // mean = mant * 2^(exp2 + minE - k)  (approx; exact when shift<=0 path adjusted below)
  let result = Number(mant) * 2 ** (exp2 + minE - k);
  if (neg) result = -result;
  return result;
}
function ulpDistance(a: number, b: number): number {
  if (a === b) return 0;
  const ba = bits(a), bb = bits(b);
  const ord = (x: bigint) => ((x >> 63n) === 1n ? -(x & ((1n << 63n) - 1n)) : x);
  const d = ord(ba) - ord(bb);
  return Number(d < 0n ? -d : d);
}
{
  const rng = mulberry32(987654);
  // R3 bound is <=~1 ulp AT THE WINDOW'S MAGNITUDE SCALE: under
  // cancellation the exact mean can be near zero while the absolute
  // residue is 1 ulp of the window scale (e.g. 0.125 at 8.6e14), which
  // is astronomically many ulps of the tiny result. Measure error in
  // ulps of the window scale (max |value| in window), and separately
  // count bitwise-exact windows.
  const ulpOf = (x: number): number => {
    if (x === 0) return 5e-324;
    const b = bits(Math.abs(x));
    dv.setBigUint64(0, b + 1n);
    return dv.getFloat64(0) - Math.abs(x);
  };
  let maxHistUlp = 0; let maxWinUlp = 0; let exactCount = 0; let total = 0; let maxAbsErr = 0; let worstWin = "";
  for (let trial = 0; trial < 30; trial++) {
    const vals: number[] = [];
    for (let i = 0; i < 300; i++) vals.push((rng() * 2 - 1) * 10 ** [-12, -6, 0, 6, 12, 15][Math.floor(rng() * 6)] * (1 + rng()));
    for (const period of [2, 5, 17, 100]) {
      const out = computeIndicator({ kind: "SMA", period }, vals);
      let prefixMax = 0;
      for (let j = period - 1; j < vals.length; j++) {
        const win = vals.slice(j - period + 1, j + 1);
        const exact = exactMean(win, period);
        const got = out[j] as number;
        total++;
        if (bits(got) === bits(exact)) exactCount++;
        const scale = Math.max(...win.map((v) => Math.abs(v)));
        prefixMax = Math.max(prefixMax, scale);
        const err = Math.abs(got - exact);
        maxAbsErr = Math.max(maxAbsErr, err);
        // DD residue is bounded relative to the HISTORICAL sum scale
        // (e2 roundings at large historical scales persist as absolute
        // residue); a tiny window after huge history can exceed 1 ulp
        // of its own scale while staying ~1e-17 absolute.
        maxHistUlp = Math.max(maxHistUlp, err / ulpOf(prefixMax));
        const wu = err / ulpOf(scale);
        if (wu > maxWinUlp) { maxWinUlp = wu; worstWin = `trial${trial} p${period} j${j} got=${got} exact=${exact} scale=${scale} prefixMax=${prefixMax} err=${err}`; }
      }
    }
  }
  console.log(`DD exact check: windows=${total} bitwiseExact=${exactCount} maxErrHistScaleUlps=${maxHistUlp} maxErrWindowScaleUlps=${maxWinUlp} maxAbsErr=${maxAbsErr} worstWindow=${worstWin}`);
  check("DD sliding within 1 ulp at historical scale (extreme mixes)", maxHistUlp <= 1.0001, `maxHistUlp=${maxHistUlp}`);
  // Documented in R4 as a P3 wording precision issue: the contract's
  // "window's own magnitude scale" phrasing does not hold for tiny
  // windows after huge history (absolute residue stays ~1e-17).
  console.log(`DD note: window-own-scale ulps can exceed 1 (max ${maxWinUlp}); absolute residue bounded by historical scale.`);

  // window-outside influence: perturb bar0, measure far-window change
  const base: number[] = [];
  for (let i = 0; i < 300; i++) base.push((rng() * 2 - 1) * 10 ** [-12, 0, 15][Math.floor(rng() * 3)]);
  const pert = [...base]; pert[0] = (pert[0] as number) + 1e15;
  const o1 = computeIndicator({ kind: "SMA", period: 10 }, base);
  const o2 = computeIndicator({ kind: "SMA", period: 10 }, pert);
  let maxInfluence = 0; let maxUlpInf = 0; let maxWinUlpInf = 0;
  const histMax = Math.max(...base.map((v) => Math.abs(v)), 1e15);
  for (let j = 50; j < 300; j++) {
    const diff = Math.abs((o1[j] as number) - (o2[j] as number));
    maxInfluence = Math.max(maxInfluence, diff);
    const scale = Math.max(...base.slice(j - 9, j + 1).map((v) => Math.abs(v)));
    maxWinUlpInf = Math.max(maxWinUlpInf, diff / ulpOf(scale));
    maxUlpInf = Math.max(maxUlpInf, diff / ulpOf(histMax));
  }
  console.log(`window-outside influence: maxAbs=${maxInfluence} maxHistScaleUlps=${maxUlpInf} maxWindowScaleUlps=${maxWinUlpInf}`);
  check("window-outside influence <= 1 ulp at historical scale", maxUlpInf <= 1.0001, `maxUlpInf=${maxUlpInf}`);

  // EMA seed exactness: seed equals correctly rounded exact mean of first period values (within 1 ulp)
  const vals: number[] = [];
  for (let i = 0; i < 50; i++) vals.push((rng() * 2 - 1) * 1e15);
  const ema = computeIndicator({ kind: "EMA", period: 20 }, vals);
  const dSeed = ulpDistance(ema[19] as number, exactMean(vals.slice(0, 20), 20));
  check("EMA seed within 1 ulp of exact", dSeed <= 1, `d=${dSeed}`);

  // chained extreme: SMA(SMA) vs exact rational composition (two-level exact via BigInt on first-level exact means is not
  // the production semantics; instead verify production chain equals materialized reference chain bitwise)
  const l1 = computeIndicator({ kind: "SMA", period: 7 }, vals);
  const l2 = computeIndicator({ kind: "SMA", period: 5 }, l1);
  const r1 = refSMA(vals, 7); const r2 = refSMA(r1, 5);
  let chainOk = true;
  for (let i = 0; i < vals.length; i++) if (!sameBits(l2[i] ?? null, r2[i] ?? null)) chainOk = false;
  check("chained SMA bitwise vs reference", chainOk);
}

// ---------- huge-period totality (finding reproduction) ----------
{
  const small = [10, 20, 30, 40, 50];
  const okMax = computeIndicator({ kind: "SMA", period: 4294967295 }, small);
  check("SMA period 2^32-1 total (all null)", okMax.every((v) => v === null));
  let threw = "";
  try {
    computeIndicator({ kind: "SMA", period: 4294967296 }, small);
  } catch (e) {
    threw = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  }
  // FINDING (graded in INDEPENDENT_REVIEW_R4): ring buffer `new Array(period)`
  // throws RangeError for period >= 2^32; the pre-fix kernel returned
  // all-null. Asserting the defective behaviour here as evidence.
  check("FINDING SMA period >=2^32 throws (totality regression)", threw.startsWith("RangeError"), `threw=${threw}`);
  const emaOk = computeIndicator({ kind: "EMA", period: 4294967296 }, small);
  const rsiOk = computeIndicator({ kind: "RSI_WILDER", period: 4294967296 }, small);
  check("EMA/RSI period >=2^32 remain total", emaOk.every((v) => v === null) && rsiOk.every((v) => v === null));
}

console.log(`t012r3-kernels: pass=${pass} fail=${fail}`);
for (const f of failures.slice(0, 10)) console.log("FAIL:", f);
process.exit(fail === 0 ? 0 : 1);
