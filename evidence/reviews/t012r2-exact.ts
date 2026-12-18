// T012-R2 N1 residue quantification: production DD sliding SMA vs exact
// rational arithmetic (BigInt), mixed-exponent adversarial data.
// Run: npx vite-node evidence/reviews/t012r2-exact.ts
import { computeIndicator } from "../../src/core/indicators";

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
function exactSum(xs: number[]): { m: bigint; e: number } {
  let minE = Infinity;
  const parts = xs.map(decompose);
  for (const p of parts) if (p.m !== 0n && p.e < minE) minE = p.e;
  if (minE === Infinity) return { m: 0n, e: 0 };
  let m = 0n;
  for (const p of parts) m += p.m << BigInt(p.e - minE);
  return { m, e: minE };
}
function roundRational(m: bigint, e: number, d: bigint): number {
  if (m === 0n) return 0;
  const neg = m < 0n;
  const num = neg ? -m : m;
  const approxBits = num.toString(2).length - d.toString(2).length;
  const shift = 60 - approxBits;
  let q: bigint, rem: bigint, den: bigint;
  if (shift >= 0) { den = d; const scaled = num << BigInt(shift); q = scaled / den; rem = scaled % den; }
  else { den = d << BigInt(-shift); q = num / den; rem = num % den; }
  const qBits = q.toString(2).length;
  const drop = qBits - 53;
  let mant: bigint;
  let expAdjust = e - shift;
  if (drop > 0) {
    const dropped = q & ((1n << BigInt(drop)) - 1n);
    mant = q >> BigInt(drop);
    const half = 1n << BigInt(drop - 1);
    const lhs = dropped * den + rem;
    const rhs = half * den;
    if (lhs > rhs || (lhs === rhs && (mant & 1n) === 1n)) mant += 1n;
    expAdjust += drop;
  } else {
    mant = q << BigInt(-drop);
    expAdjust += drop;
    if (rem !== 0n) {
      const lhs = rem << BigInt(-drop);
      if (lhs * 2n > den || (lhs * 2n === den && (mant & 1n) === 1n)) mant += 1n;
    }
  }
  if (mant === (1n << 53n)) { mant >>= 1n; expAdjust += 1; }
  const biased = expAdjust + 1075;
  if (biased >= 2047) return neg ? -Infinity : Infinity;
  if (biased <= 0) return (neg ? -1 : 1) * Number(mant) * 2 ** expAdjust;
  const bits = (neg ? 1n << 63n : 0n) | (BigInt(biased) << 52n) | (mant - (1n << 52n));
  dv.setBigUint64(0, bits);
  return dv.getFloat64(0);
}
const exactMean = (xs: number[]) => { const s = exactSum(xs); return roundRational(s.m, s.e, BigInt(xs.length)); };
function ulpDist(a: number, b: number): number {
  if (Object.is(a, b)) return 0;
  dv.setFloat64(0, a); const ba = dv.getBigUint64(0);
  dv.setFloat64(0, b); const bb = dv.getBigUint64(0);
  const ia = ba >= (1n << 63n) ? -(ba - (1n << 63n)) : ba;
  const ib = bb >= (1n << 63n) ? -(bb - (1n << 63n)) : bb;
  return Number(ia > ib ? ia - ib : ib - ia);
}
let seed = 424242;
function rnd(): number { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }

// E1: long mixed-exponent runs: max abs/ulp error vs exact; outside-bar influence magnitude
{
  let maxAbsErr = 0, maxUlp = 0, maxRelToScale = 0, bitwise = 0, total = 0;
  let worstDesc = "";
  for (let t = 0; t < 60; t++) {
    const len = 400;
    const p = [2, 3, 5, 10, 50][t % 5]!;
    const xs = Array.from({ length: len }, () => {
      const exp = [-12, -3, 0, 6, 12, 15][Math.floor(rnd() * 6)]!;
      return (rnd() * 2 - 1) * 10 ** exp;
    });
    const out = computeIndicator({ kind: "SMA", period: p }, xs);
    for (let k = p - 1; k < len; k++) {
      const win = xs.slice(k - p + 1, k + 1);
      const ex = exactMean(win);
      const got = out[k]!;
      total++;
      if (Object.is(got, ex)) bitwise++;
      const ae = Math.abs(got - ex);
      const scale = Math.max(...win.map((v) => Math.abs(v)));
      if (ae > maxAbsErr) { maxAbsErr = ae; worstDesc = `t=${t} p=${p} k=${k} got=${got} exact=${ex}`; }
      maxUlp = Math.max(maxUlp, ulpDist(got, ex));
      maxRelToScale = Math.max(maxRelToScale, ae / scale);
    }
  }
  console.log(`E1 mixed-exponent SMA vs exact: bitwise ${bitwise}/${total}, maxAbsErr=${maxAbsErr.toExponential(3)}, maxUlp=${maxUlp}, maxRelToWindowScale=${maxRelToScale.toExponential(3)}`);
  console.log(`   worst: ${worstDesc}`);
}
// E2: outside-bar influence: perturb bar0, measure change at distant k (bitwise? magnitude?)
{
  let maxInfluence = 0, bitwiseSame = 0, total = 0;
  for (let t = 0; t < 60; t++) {
    const len = 400;
    const p = [2, 3, 5, 10, 50][t % 5]!;
    const xs = Array.from({ length: len }, () => {
      const exp = [-12, -3, 0, 6, 12, 15][Math.floor(rnd() * 6)]!;
      return (rnd() * 2 - 1) * 10 ** exp;
    });
    const out1 = computeIndicator({ kind: "SMA", period: p }, xs);
    const xs2 = xs.slice(); xs2[0] = -xs2[0]! * 0.5 + 1e15;
    const out2 = computeIndicator({ kind: "SMA", period: p }, xs2);
    for (let k = 200; k < len; k++) {
      total++;
      if (Object.is(out1[k], out2[k])) bitwiseSame++;
      maxInfluence = Math.max(maxInfluence, Math.abs(out1[k]! - out2[k]!));
    }
  }
  console.log(`E2 bar0 perturbation influence at k>=200: bitwiseSame ${bitwiseSame}/${total}, maxAbsInfluence=${maxInfluence.toExponential(3)}`);
}
// E3: 200k-slide accumulation at 1e15 scale with cancellation windows
{
  const N = 200_000, p = 100;
  const xs = Array.from({ length: N }, (_, i) => (i % 2 === 0 ? 1e15 : -1e15) + ((i * 37) % 11) * 1e-3);
  const out = computeIndicator({ kind: "SMA", period: p }, xs);
  let maxAbsErr = 0, maxUlp = 0;
  for (let k = p - 1; k < N; k += 733) {
    const ex = exactMean(xs.slice(k - p + 1, k + 1));
    maxAbsErr = Math.max(maxAbsErr, Math.abs(out[k]! - ex));
    maxUlp = Math.max(maxUlp, ulpDist(out[k]!, ex));
  }
  console.log(`E3 200k cancellation SMA100: maxAbsErr=${maxAbsErr.toExponential(3)} maxUlp=${maxUlp} (window scale 1e15, ulp(1e15)=0.125)`);
}
// E4: chained SMA3^3 vs exact rational composition (small case, exact fractions)
{
  // exact chain via fractions: level values are rationals m*2^e / 3^level
  type Frac = { m: bigint; e: number; d: bigint };
  const toFrac = (x: number): Frac => { const p = decompose(x); return { m: p.m, e: p.e, d: 1n }; };
  const meanFrac = (fs: Frac[]): Frac => {
    let minE = Infinity;
    for (const f of fs) if (f.m !== 0n && f.e < minE) minE = f.e;
    if (minE === Infinity) return { m: 0n, e: 0, d: 1n };
    let m = 0n;
    for (const f of fs) m += f.m << BigInt(f.e - minE);
    return { m, e: minE, d: fs[0]!.d * BigInt(fs.length) };
  };
  const smaFrac = (fs: Frac[], p: number): Array<Frac | null> =>
    fs.map((_, k) => (k < p - 1 ? null : meanFrac(fs.slice(k - p + 1, k + 1))));
  const xs = [1e15, -1e15, 1e-3, 1e12, -1e12, 7, 1e15, 3, -1e15, 1e-6, 5, 9, 1e14, -1e14, 2];
  const prod = computeIndicator({ kind: "SMA", period: 3 },
    computeIndicator({ kind: "SMA", period: 3 },
      computeIndicator({ kind: "SMA", period: 3 }, xs)));
  const exact = smaFrac(smaFrac(smaFrac(xs.map(toFrac), 3).filter((x): x is Frac => x !== null), 3).filter((x): x is Frac => x !== null), 3);
  // exact[] aligns to compacted indices: level3 first at original index 6
  let maxUlp = 0, maxAbs = 0;
  exact.forEach((f, j) => {
    if (f === null) return;
    const ex = roundRational(f.m, f.e, f.d);
    const got = prod[4 + j]!;
    maxUlp = Math.max(maxUlp, ulpDist(got, ex));
    maxAbs = Math.max(maxAbs, Math.abs(got - ex));
  });
  console.log(`E4 triple-chain vs exact rational composition: maxUlp=${maxUlp} maxAbs=${maxAbs.toExponential(3)}`);
}
console.log("done");
