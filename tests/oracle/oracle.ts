// Independent mathematical Oracle for WarmupMap (P051-T003).
//
// Written directly from the frozen formulas in PROJECT_BOOK section 6 and the
// task card in IMPLEMENTATION_PLAN section 6 (P051-T003). It shares no logic
// with any production implementation: the only import from src/ is the type
// contract in src/core/types.ts (types only, erased at runtime). Production
// code (T005/T006) must match this Oracle; this file must never be adjusted
// to match production output.
//
// Precondition: inputs are assumed to have passed validateInput (T002) —
// unique ids, existing references, acyclic same-timeframe indicator graph,
// ordered non-overlapping bars. The Oracle throws on a cycle or a missing
// reference rather than guessing.
//
// Formulas (PROJECT_BOOK 6.2), over the subsequence of VALID inputs (null =
// undefined upstream value; p = index of the first valid input):
//   SMA(N):  arithmetic mean of the last N valid inputs; first defined at
//            valid position N-1, i.e. original index p+N-1.
//   EMA(N):  alpha = 2/(N+1); seeded with the SMA of the first N valid
//            inputs at valid position N-1 (index p+N-1), then
//            ema <- alpha*v + (1-alpha)*ema. Computed in
//            bounded-precision BigInt arithmetic (4096-bit
//            mantissa cap; FIX-T015, wording corrected by
//            FIX-T017): the recurrence runs on BigInt fractions
//            (doubles are integer multiples of 2^-1074),
//            converted to double only for reporting, so the
//            Oracle shares no floating-point recurrence with
//            production and cannot decay a subnormal constant.
//   RSI_WILDER(N): price changes between consecutive valid inputs; initial
//            avgGain/avgLoss are the simple means of the gains/losses of the
//            first N changes, first RSI at valid position N (index p+N);
//            afterwards avgGain <- (avgGain*(N-1)+gain)/N (likewise loss).
//            RSI = 100 - 100/(1 + avgGain/avgLoss). Also computed in
//            bounded-precision BigInt arithmetic (FIX-T015 F2):
//            changes are exact BigInt differences and the Wilder
//            averages are BigInt mantissa x power-of-two rationals
//            (mantissa capped at 4096 bits, < 2^-4000 relative
//            error per step), so a flat tail of any length holds
//            its ratio instead of underflowing to the 0/0
//            convention — the failure the previous
//            double-precision Oracle shared with production and
//            parity could not see.
//
// Oracle conventions where the specification is silent (each is stated in
// evidence/tests/ORACLE_EXPECTED.md and binds T005/T006 parity):
//   C-RSI-CONST:  avgGain = avgLoss = 0 (constant input) -> RSI = 50.
//                 (avgLoss = 0 < avgGain -> 100; avgGain = 0 < avgLoss -> 0.)
//   C-LOSS-NOSIGNAL: when no signal bar exists, warmupLostBars = N_eval and
//                 warmupLostRate = 1 (no evaluation bar could signal). This
//                 is the continuous extension of the section 6.7 formula,
//                 which yields N_eval whenever B_signal closes after every
//                 evaluation bar.
//   C-STATUS-NOSIGNAL: indicators defined but no base bar with
//                 closeAt >= T_effective -> status NO_EXECUTABLE_BAR with
//                 firstSignalBar = null. (Indicator history itself being
//                 short is INSUFFICIENT_HISTORY.)
//   C-USABLE-OOR: if firstDefinedIndex exists but usableIndex (from
//                 minHistoryBars) lies beyond the series end, status is
//                 INSUFFICIENT_HISTORY, usableIndex reports the computed
//                 index, and firstUsableAt is null.
//   C-EXEC-SCOPE: B_signal and B_exec are searched over the WHOLE base
//                 series (section 6.6 defines them over base bars, not over
//                 the evaluation window). NO_EXECUTABLE_BAR only when no
//                 executable bar exists in the series at all; an executable
//                 bar after the evaluation window still yields READY with
//                 executableBars counting only in-window bars.
//   C-AVAIL-WINDOWMAX (FIX-T012-1, ADR-002; supersedes
//                 C-AVAIL-PREFIXMAX of FIX-T010-1/ADR-001):
//                 firstDefinedAt and firstUsableAt are the maximum
//                 availableAt over the root-series bars the value
//                 actually consumes — depStart(k)..k for index k,
//                 where depStart recurses over the consumption
//                 window: SMA(N) starts at the first bar of its
//                 N-valid-input window, EMA(N>1)/RSI_WILDER(N>1)
//                 start at their first valid input, EMA(1) starts
//                 at k itself (alpha = 1: the value is the current
//                 input), RSI_WILDER(1) starts at the previous
//                 valid input (its single change), chained nodes
//                 recurse into the parent's depStart at that start
//                 index, and a field input starts at the bar
//                 itself. (Period-1 windows: FIX-T012-R N3.) A
//                 value cannot be visible before every bar it is
//                 computed from is visible (PROJECT_BOOK section
//                 11, no lookahead), and a bar it does not consume
//                 cannot postpone it (sections 6.2/6.5). At the
//                 first-defined index the window is the full prefix
//                 0..k; when availableAt is non-decreasing the
//                 window maximum equals the last bar's availableAt,
//                 i.e. the literal section 6.5 rule. The convention
//                 differs from the literal rule only on
//                 non-monotonic availableAt, which remains valid
//                 input. firstDefinedAt reads the FULL series'
//                 window; firstUsableAt reads the STABLE series'
//                 window (C-STABLE-PROPAGATION).
//   C-REQHIST (FIX-T012-3, updated FIX-T012-R N2/N5/N20):
//                 requiredHistoryBars is the root-coordinate
//                 requirement. When DEFINED it equals
//                 usableIndex+1 (the first finite usable value).
//                 Otherwise it is max(stableClosedUsableIndex+1,
//                 rootBarCount+1), where the closed-form stable
//                 usable index propagates through the chain with
//                 upstream stability (SMA10 on SMA20: 29 root
//                 bars), so overflow holes that postpone the first
//                 finite value never under-report the requirement.
//   C-STABLE-PROPAGATION (FIX-T012-R N5): a node's usable index
//                 is computed on the parent's EFFECTIVE series —
//                 parent stable values masked before the parent's
//                 usableIndex. The child's stable first-defined
//                 index is the formula point on that masked input;
//                 usableIndex = first finite stable value at/after
//                 max(stableFdi, minHistoryBars-1). firstDefinedIndex
//                 stays the formula口径 on the full (unmasked)
//                 input. Section 6.3's "truly allowed to use"
//                 therefore cannot be bypassed by wrapping a
//                 stability-declared parent in an identity child.
//   C-FINITE-RESULT (FIX-T012-R N2): a kernel result that is not
//                 finite (overflow/NaN) is undefined (null), and
//                 usableIndex advances past null holes to the next
//                 finite value; status is DEFINED only when a
//                 finite value exists at usableIndex. Validated
//                 inputs (|close| <= 1e15) never produce holes;
//                 the convention binds programmatic parity.

import type {
  Bar,
  IndicatorNode,
  Series,
  StabilityPolicy,
  WarmupInput,
} from "../../src/core/types";

export type OracleValue = number | null;

type ValidEntry = { index: number; value: number };

function validEntries(values: readonly OracleValue[]): ValidEntry[] {
  const out: ValidEntry[] = [];
  values.forEach((v, index) => {
    if (v !== null) out.push({ index, value: v });
  });
  return out;
}

function blankLike(values: readonly OracleValue[]): OracleValue[] {
  return values.map(() => null);
}

/**
 * Kahan-compensated sum of valid[lo..hi] values (independent of
 * the production TwoSum sliding sum; both are exact to the window
 * so bars outside a window cannot influence its value, N1).
 */
function kahanWindowSum(valid: readonly ValidEntry[], lo: number, hi: number): number {
  let sum = 0;
  let c = 0;
  for (let j = lo; j <= hi; j += 1) {
    const y = (valid[j] as ValidEntry).value - c;
    const t = sum + y;
    c = t - sum - y;
    sum = t;
  }
  return sum;
}

/** SMA(period) over the valid-input subsequence; null where undefined. Each window is summed directly (no sliding residue). */
export function oracleSMA(values: readonly OracleValue[], period: number): OracleValue[] {
  const out = blankLike(values);
  const valid = validEntries(values);
  valid.forEach((entry, j) => {
    if (j < period - 1) return;
    const mean = kahanWindowSum(valid, j - period + 1, j) / period;
    out[entry.index] = Number.isFinite(mean) ? mean : null; // C-FINITE-RESULT
  });
  return out;
}

/** SMA-seeded EMA(period) over the valid-input subsequence. */
export function oracleEMA(values: readonly OracleValue[], period: number): OracleValue[] {
  const out = blankLike(values);
  const valid = validFiniteEntries(values);
  if (valid.length < period) return out;
  // Exact rational recurrence (FIX-T015): ema is carried as a
  // BigInt mantissa times a power of two (ScaledRational below)
  // in units of 2^-1074 — every finite double is an integer
  // multiple of 2^-1074, so the seed sum is exact and the step
  // ema <- ((period-1)*ema + 2*v)/(period+1) (alpha = 2/(period+1))
  // runs in the rational domain, converted to a double only for
  // reporting. No floating-point recurrence — and no subnormal
  // underflow — is shared with the production kernel.
  let seedSum = 0n;
  for (let j = 0; j < period; j += 1) {
    seedSum += doubleToScaledInt((valid[j] as ValidEntry).value);
  }
  let ema = divideRational(normalizeRational(seedSum, 0), period);
  const seed = rationalToDouble(ema);
  out[(valid[period - 1] as ValidEntry).index] = Number.isFinite(seed) ? seed : null;
  for (let j = period; j < valid.length; j += 1) {
    const entry = valid[j] as ValidEntry;
    const scaled = multiplyRationalInt(ema, period - 1);
    const withInput = addRationalInt(scaled, 2n * doubleToScaledInt(entry.value));
    ema = divideRational(withInput, period + 1);
    const value = rationalToDouble(ema);
    out[entry.index] = Number.isFinite(value) ? value : null; // C-FINITE-RESULT
  }
  return out;
}

// ---------------------------------------------------------------------------
// Bounded-precision BigInt arithmetic for the RSI/EMA Oracles
// (FIX-T015 F2; heading corrected by FIX-T017 — the mantissa
// cap below makes this high-precision approximation, not
// unbounded exact rational arithmetic).
//
// The previous Oracle ran the same double-precision Wilder
// recurrence as production, so parity was blind to the flat-tail
// underflow both implementations shared (averages decaying into
// the subnormal range, ratio eroded, then 0/0 -> RSI 50). The
// Oracle now computes RSI (and EMA) in bounded-precision BigInt
// arithmetic: every finite double is an integer multiple of
// 2^-1074 (subnormals included), price changes are exact BigInt
// differences of those integers, and the Wilder averages are
// carried as BigInt mantissa x power-of-two rationals
// (ScaledRational). No rounding occurs in the seed or in any
// step whose exact mantissa fits the working precision; the
// mantissa is capped at RATIONAL_PRECISION_BITS (4096) with
// round-to-nearest renormalization — a relative error below
// 2^-4000 per step, eleven orders of magnitude inside parity
// tolerance — while the separately tracked exponent makes
// underflow impossible: a flat tail of any length holds its
// ratio (RSI 100 stays 100, RSI 75 stays 75) and the seed mean
// of subnormal gains cannot round to zero. (An uncapped
// num/den fraction has denominator period^steps, whose
// bit-length grows without bound on long series; the capped
// mantissa keeps every step O(4096-bit) while preserving exact
// semantics whenever the mantissa stays below the cap, as in
// every shipped fixture.)
// ---------------------------------------------------------------------------

/** Valid entries with finite values (non-finite inputs are invalid, as in the production kernel). */
function validFiniteEntries(values: readonly OracleValue[]): ValidEntry[] {
  const out: ValidEntry[] = [];
  values.forEach((v, index) => {
    if (v !== null && Number.isFinite(v)) out.push({ index, value: v });
  });
  return out;
}

const SCALED_INT_VIEW = new DataView(new ArrayBuffer(8));

/**
 * Exact integer representation of a finite double in units of
 * 2^-1074: value = doubleToScaledInt(v) * 2^-1074, exactly, for
 * normals and subnormals alike.
 */
function doubleToScaledInt(v: number): bigint {
  SCALED_INT_VIEW.setFloat64(0, v);
  const bits = SCALED_INT_VIEW.getBigUint64(0);
  const sign = bits >> 63n === 1n ? -1n : 1n;
  const exp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  if (exp === 0) return sign * frac; // subnormal (or zero): frac * 2^-1074
  // Normal: (2^52 + frac) * 2^(exp-1023-52); in 2^-1074 units the
  // shift is exp-1023-52+1074 = exp-1.
  return sign * (((1n << 52n) + frac) << BigInt(exp - 1));
}

function bigintBitLength(x: bigint): number {
  return x.toString(2).length;
}

/**
 * Exact rational in 2^-1074 units: value = m * 2^e * 2^-1074,
 * with BigInt mantissa m (signed) and integer exponent e. The
 * mantissa is normalized to at most RATIONAL_PRECISION_BITS
 * bits; the exponent is unbounded, so magnitudes far outside
 * the double range (a Wilder average after a 100,000-step flat
 * tail) stay representable and ratios never underflow.
 */
type ScaledRational = { m: bigint; e: number };

const RATIONAL_PRECISION_BITS = 4096;

function normalizeRational(m: bigint, e: number): ScaledRational {
  if (m === 0n) return { m: 0n, e: 0 };
  let mantissa = m;
  let exp = e;
  // Strip trailing zero bits exactly (lowbit trick: one shift,
  // not a per-bit loop — division results can carry thousands
  // of trailing zeros).
  const absMantissa = mantissa < 0n ? -mantissa : mantissa;
  const lowbit = absMantissa & -absMantissa;
  const trailingZeros = bigintBitLength(lowbit) - 1;
  if (trailingZeros > 0) {
    mantissa >>= BigInt(trailingZeros);
    exp += trailingZeros;
  }
  const bits = bigintBitLength(mantissa < 0n ? -mantissa : mantissa);
  if (bits > RATIONAL_PRECISION_BITS) {
    const shift = bits - RATIONAL_PRECISION_BITS;
    const half = 1n << BigInt(shift - 1);
    mantissa =
      mantissa >= 0n
        ? (mantissa + half) >> BigInt(shift)
        : -((-mantissa + half) >> BigInt(shift));
    exp += shift;
  }
  return { m: mantissa, e: exp };
}

/** Multiply a rational by a small integer (exact up to the precision cap). */
function multiplyRationalInt(r: ScaledRational, k: number): ScaledRational {
  return normalizeRational(r.m * BigInt(k), r.e);
}

/** Divide a rational by a small positive integer. */
function divideRational(r: ScaledRational, k: number): ScaledRational {
  if (r.m === 0n) return r;
  // Shift the mantissa up so the quotient keeps ~precision bits.
  const shift = RATIONAL_PRECISION_BITS;
  const m = (r.m << BigInt(shift)) / BigInt(k);
  return normalizeRational(m, r.e - shift);
}

/** Add an exact scaled integer (units of 2^-1074, exponent 0) to a rational. */
function addRationalInt(r: ScaledRational, addend: bigint): ScaledRational {
  if (addend === 0n) return r;
  if (r.m === 0n) return normalizeRational(addend, 0);
  // Align exponents; a term more than precision+64 bits below
  // the other cannot affect the capped mantissa.
  const gap = r.e; // addend exponent is 0
  if (gap > RATIONAL_PRECISION_BITS + 2100) return r;
  if (gap < -(RATIONAL_PRECISION_BITS + 2100)) return normalizeRational(addend, 0);
  if (gap >= 0) {
    return normalizeRational((r.m << BigInt(gap)) + addend, 0);
  }
  return normalizeRational(r.m + (addend << BigInt(-gap)), gap);
}

/** Convert a ScaledRational to the nearest double (within a couple of ulp). */
function rationalToDouble(r: ScaledRational): number {
  if (r.m === 0n) return 0;
  const sign = r.m < 0n ? -1 : 1;
  const absM = r.m < 0n ? -r.m : r.m;
  const bits = bigintBitLength(absM);
  const shift = bits > 64 ? bits - 64 : 0;
  const top = Number(absM >> BigInt(shift));
  // value = top * 2^(shift + e - 1074); split the exponent so
  // no intermediate over/underflows.
  const total = shift + r.e - 1074;
  const half = Math.trunc(total / 2);
  return sign * top * 2 ** half * 2 ** (total - half);
}

/**
 * RSI percentage 100 * g / (g + l) from two non-negative
 * rationals (gNum/lNum in the old fraction form): aligns the
 * mantissas and converts through doubles at 64-bit precision.
 */
function rsiPercent(gain: ScaledRational, loss: ScaledRational): number {
  if (loss.m === 0n) return gain.m > 0n ? 100 : 50; // C-RSI-CONST
  if (gain.m === 0n) return 0;
  const gap = gain.e - loss.e;
  if (gap > RATIONAL_PRECISION_BITS + 64) return 100;
  if (gap < -(RATIONAL_PRECISION_BITS + 64)) return 0;
  let g = gain.m;
  let l = loss.m;
  if (gap >= 0) g <<= BigInt(gap);
  else l <<= BigInt(-gap);
  const total = g + l;
  const bits = bigintBitLength(total);
  const shift = bits > 64 ? BigInt(bits - 64) : 0n;
  return (100 * Number(g >> shift)) / Number(total >> shift);
}

/** Wilder RSI(period) over the valid-input subsequence, in bounded-precision BigInt arithmetic (FIX-T015 F2; wording corrected FIX-T017). */
export function oracleRSI(values: readonly OracleValue[], period: number): OracleValue[] {
  const out = blankLike(values);
  const valid = validFiniteEntries(values);
  if (valid.length < period + 1) return out;
  const scaled = valid.map((entry) => doubleToScaledInt(entry.value));
  const changeAt = (j: number): bigint =>
    (scaled[j] as bigint) - (scaled[j - 1] as bigint);
  // Seed averages: exact gain/loss sums (2^-1074 units) divided
  // by the period, as rationals.
  let gainSum = 0n;
  let lossSum = 0n;
  for (let j = 1; j <= period; j += 1) {
    const change = changeAt(j);
    if (change > 0n) gainSum += change;
    else lossSum -= change;
  }
  let avgGain = divideRational(normalizeRational(gainSum, 0), period);
  let avgLoss = divideRational(normalizeRational(lossSum, 0), period);
  const firstRsi = rsiPercent(avgGain, avgLoss);
  out[(valid[period] as ValidEntry).index] = Number.isFinite(firstRsi) ? firstRsi : null;
  for (let j = period + 1; j < valid.length; j += 1) {
    const change = changeAt(j);
    const gain = change > 0n ? change : 0n;
    const loss = change < 0n ? -change : 0n;
    avgGain = divideRational(
      addRationalInt(multiplyRationalInt(avgGain, period - 1), gain),
      period,
    );
    avgLoss = divideRational(
      addRationalInt(multiplyRationalInt(avgLoss, period - 1), loss),
      period,
    );
    const rsi = rsiPercent(avgGain, avgLoss);
    out[(valid[j] as ValidEntry).index] = Number.isFinite(rsi) ? rsi : null; // C-FINITE-RESULT
  }
  return out;
}

/** Bars of own-formula history a kind needs (PROJECT_BOOK 6.2 table). */
export function oracleFormulaRequiredBars(kind: IndicatorNode["kind"], period: number): number {
  return kind === "RSI_WILDER" ? period + 1 : period;
}

export type OracleIndicatorResult = {
  id: string;
  kind: IndicatorNode["kind"];
  timeframe: string;
  period: number;
  /** Indicator values aligned to the root series bars; null = undefined. */
  values: OracleValue[];
  firstDefinedIndex: number | null;
  usableIndex: number | null;
  firstDefinedAt: number | null;
  firstUsableAt: number | null;
  /** Root-coordinate requirement (C-REQHIST): max(closed-form firstDefinedIndex+1, declared minHistoryBars). */
  requiredHistoryBars: number;
  /** Root-series bars consumed up to firstDefinedIndex (firstDefinedIndex+1). */
  rootBarsToFirstDefined: number | null;
  /** Root-series bars consumed up to usableIndex (usableIndex+1). */
  rootBarsToUsable: number | null;
  stabilityPolicy: StabilityPolicy;
  status: "DEFINED" | "INSUFFICIENT_HISTORY";
};

export type OracleReport = {
  baseSeriesId: string;
  evaluation: { start: number; end: number };
  status: "READY" | "INSUFFICIENT_HISTORY" | "NO_EXECUTABLE_BAR";
  strategyEffectiveAt: number | null;
  firstSignalBar: { index: number; closeAt: number } | null;
  firstExecutableBar: { index: number; openAt: number } | null;
  totalEvaluationBars: number;
  warmupLostBars: number;
  warmupLostRate: number;
  signalEligibleBars: number;
  executableBars: number;
  executionLagBars: number | null;
  indicatorResults: OracleIndicatorResult[];
};

type Resolved = {
  rootSeries: Series;
  result: OracleIndicatorResult;
  /** Stable values masked before usableIndex (C-STABLE-PROPAGATION input for children). */
  effectiveValues: OracleValue[];
  /** Earliest root bar consumed by this node's FULL value at index k (C-AVAIL-WINDOWMAX). */
  consumedStartFullAt: (k: number) => number;
  /** Earliest root bar consumed by this node's STABLE value at index k. */
  consumedStartStableAt: (k: number) => number;
  /** Closed-form first-defined index in root coordinates (propagates even when undefined in the data). */
  closedFirstDefinedIndex: number;
  /** Closed-form stable usable index in root coordinates. */
  stableClosedUsableIndex: number;
};

function resolveIndicator(
  input: WarmupInput,
  nodeId: string,
  memo: Map<string, Resolved>,
  visiting: Set<string>,
): Resolved {
  const cached = memo.get(nodeId);
  if (cached) return cached;
  if (visiting.has(nodeId)) throw new Error(`oracle: indicator cycle at "${nodeId}"`);
  const node = input.indicators.find((n) => n.id === nodeId);
  if (!node) throw new Error(`oracle: missing indicator "${nodeId}"`);
  visiting.add(nodeId);

  let rootSeries: Series;
  let inputValues: OracleValue[];
  let upstream: Resolved | null = null;
  if (node.input.type === "field") {
    const series = input.series.find((s) => s.id === (node.input as { seriesId: string }).seriesId);
    if (!series) throw new Error(`oracle: missing series "${node.input.seriesId}"`);
    rootSeries = series;
    inputValues = series.bars.map((b) => b.close);
  } else {
    upstream = resolveIndicator(input, node.input.nodeId, memo, visiting);
    rootSeries = upstream.rootSeries;
    inputValues = upstream.result.values;
  }
  visiting.delete(nodeId);

  // Consumption-window start (C-AVAIL-WINDOWMAX), derived here by
  // direct inspection of a valid-input subsequence: an SMA(N)
  // value at valid position j reads valid inputs j-N+1..j; an
  // EMA(N>1)/RSI(N>1) value reads every valid input from the
  // first one (seed and recurrences depend on all of them);
  // EMA(1) reads only input j; RSI(1) reads inputs j-1 and j.
  // Chained nodes recurse into the upstream node's consumed start
  // at that index; a field input's window starts at the bar
  // itself. Two variants: over the full input (for
  // firstDefinedAt) and over the upstream effective input (for
  // firstUsableAt, C-STABLE-PROPAGATION).
  const makeConsumedStart = (
    valid: ValidEntry[],
    upstreamStart: ((k: number) => number) | null,
  ): ((k: number) => number) => {
    return (k: number): number => {
      let j = -1;
      for (let t = 0; t < valid.length; t += 1) {
        if ((valid[t] as ValidEntry).index === k) {
          j = t;
          break;
        }
      }
      if (j < 0) throw new Error(`oracle: consumedStart(${k}) for undefined value of "${nodeId}"`);
      let startPos: number;
      if (node.kind === "SMA") startPos = j - node.period + 1;
      else if (node.period === 1) startPos = node.kind === "EMA" ? j : j - 1;
      else startPos = 0;
      const startIndex = (valid[startPos] as ValidEntry).index;
      return upstreamStart === null ? startIndex : upstreamStart(startIndex);
    };
  };
  const valid = validEntries(inputValues);
  const consumedStartFullAt = makeConsumedStart(
    valid,
    upstream === null ? null : upstream.consumedStartFullAt,
  );
  const stableInputValues = upstream === null ? inputValues : upstream.effectiveValues;
  const consumedStartStableAt = makeConsumedStart(
    validEntries(stableInputValues),
    upstream === null ? null : upstream.consumedStartStableAt,
  );

  // Closed-form indices (PROJECT_BOOK 6.2): the input's first
  // valid index plus this node's offset. Chained nodes take the
  // upstream closed form, so requirements propagate even when the
  // upstream node never defines within the data. The stable
  // closed form propagates the upstream stable usable index.
  const offset = node.kind === "RSI_WILDER" ? node.period : node.period - 1;
  const inputFirstValid =
    upstream === null
      ? ((valid[0] as ValidEntry | undefined)?.index ?? 0)
      : upstream.closedFirstDefinedIndex;
  const closedFirstDefinedIndex = inputFirstValid + offset;
  const stableClosedFdi =
    upstream === null ? closedFirstDefinedIndex : upstream.stableClosedUsableIndex + offset;
  const stableClosedUsableIndex = Math.max(
    stableClosedFdi,
    node.minHistoryBars !== undefined ? node.minHistoryBars - 1 : Number.NEGATIVE_INFINITY,
  );

  const kernel = (vals: readonly OracleValue[]): OracleValue[] =>
    node.kind === "SMA"
      ? oracleSMA(vals, node.period)
      : node.kind === "EMA"
        ? oracleEMA(vals, node.period)
        : oracleRSI(vals, node.period);
  const values = kernel(inputValues);
  const stableValues = upstream === null ? values : kernel(stableInputValues);

  const firstNonNull = (vals: readonly OracleValue[]): number | null => {
    for (let i = 0; i < vals.length; i += 1) {
      if (vals[i] !== null) return i;
    }
    return null;
  };
  const firstDefinedIndex = firstNonNull(values);
  const stableFdi = firstNonNull(stableValues);

  let usableIndex: number | null = null;
  let firstDefinedAt: number | null = null;
  let firstUsableAt: number | null = null;
  let status: OracleIndicatorResult["status"] = "INSUFFICIENT_HISTORY";
  if (firstDefinedIndex !== null) {
    // C-AVAIL-WINDOWMAX: the value at index k is computed from
    // root bars consumedStart(k)..k, so it becomes visible at the
    // latest availableAt among them. Derived here by direct scan
    // of the consumed window, independently of any production
    // implementation.
    const visibleAt = (k: number, startAt: (k: number) => number): number => {
      let latest = Number.NEGATIVE_INFINITY;
      for (let i = startAt(k); i <= k; i += 1) {
        const at = (rootSeries.bars[i] as Bar).availableAt;
        if (at > latest) latest = at;
      }
      return latest;
    };
    firstDefinedAt = visibleAt(firstDefinedIndex, consumedStartFullAt);
    // C-STABLE-PROPAGATION + C-FINITE-RESULT: usable is the first
    // finite stable value at/after the candidate.
    const candidate = Math.max(
      stableFdi ?? stableClosedFdi,
      node.minHistoryBars !== undefined ? node.minHistoryBars - 1 : Number.NEGATIVE_INFINITY,
    );
    let found: number | null = null;
    for (let k = Math.max(candidate, 0); k < rootSeries.bars.length; k += 1) {
      if (stableValues[k] !== null) {
        found = k;
        break;
      }
    }
    if (found !== null) {
      usableIndex = found;
      firstUsableAt = visibleAt(found, consumedStartStableAt);
      status = "DEFINED";
    } else {
      // C-USABLE-OOR / hole-tail: candidate reported, firstUsableAt null.
      usableIndex = candidate;
    }
  }

  // C-REQHIST: root-coordinate requirement.
  const requiredHistoryBars =
    status === "DEFINED" && usableIndex !== null
      ? usableIndex + 1
      : Math.max(stableClosedUsableIndex + 1, rootSeries.bars.length + 1);

  const result: OracleIndicatorResult = {
    id: node.id,
    kind: node.kind,
    timeframe: rootSeries.timeframe,
    period: node.period,
    values,
    firstDefinedIndex,
    usableIndex,
    firstDefinedAt,
    firstUsableAt,
    requiredHistoryBars,
    rootBarsToFirstDefined: firstDefinedIndex === null ? null : firstDefinedIndex + 1,
    rootBarsToUsable: usableIndex === null ? null : usableIndex + 1,
    stabilityPolicy:
      node.minHistoryBars !== undefined ? "USER_DECLARED_MIN_HISTORY" : "FORMULA_ONLY",
    status,
  };
  const effectiveValues: OracleValue[] =
    status === "DEFINED" && usableIndex !== null
      ? stableValues.map((v, i) => (i < (usableIndex as number) ? null : v))
      : stableValues.map(() => null);
  const resolved: Resolved = {
    rootSeries,
    result,
    effectiveValues,
    consumedStartFullAt,
    consumedStartStableAt,
    closedFirstDefinedIndex,
    stableClosedUsableIndex,
  };
  memo.set(nodeId, resolved);
  return resolved;
}

/** Full warm-up analysis from first principles (PROJECT_BOOK 6.5-6.7). */
export function analyzeOracle(input: WarmupInput): OracleReport {
  const base = input.series.find((s) => s.id === input.baseSeriesId);
  if (!base) throw new Error(`oracle: missing base series "${input.baseSeriesId}"`);

  const memo = new Map<string, Resolved>();
  const indicatorResults = input.indicators.map(
    (n) => resolveIndicator(input, n.id, memo, new Set()).result,
  );
  const byId = new Map(indicatorResults.map((r) => [r.id, r]));

  const evalBars = base.bars.filter(
    (b) => b.openAt >= input.evaluation.start && b.openAt < input.evaluation.end,
  );
  const totalEvaluationBars = evalBars.length;

  const required = input.strategy.requiredIndicators.map((id) => {
    const r = byId.get(id);
    if (!r) throw new Error(`oracle: missing required indicator "${id}"`);
    return r;
  });

  if (required.some((r) => r.status !== "DEFINED" || r.firstUsableAt === null)) {
    return {
      baseSeriesId: input.baseSeriesId,
      evaluation: { start: input.evaluation.start, end: input.evaluation.end },
      status: "INSUFFICIENT_HISTORY",
      strategyEffectiveAt: null,
      firstSignalBar: null,
      firstExecutableBar: null,
      totalEvaluationBars,
      warmupLostBars: totalEvaluationBars, // C-LOSS-NOSIGNAL
      warmupLostRate: totalEvaluationBars === 0 ? 0 : 1,
      signalEligibleBars: 0,
      executableBars: 0,
      executionLagBars: null,
      indicatorResults,
    };
  }

  const strategyEffectiveAt = Math.max(...required.map((r) => r.firstUsableAt as number));

  const signalIndex = base.bars.findIndex((b) => b.closeAt >= strategyEffectiveAt);
  if (signalIndex === -1) {
    return {
      baseSeriesId: input.baseSeriesId,
      evaluation: { start: input.evaluation.start, end: input.evaluation.end },
      status: "NO_EXECUTABLE_BAR", // C-STATUS-NOSIGNAL
      strategyEffectiveAt,
      firstSignalBar: null,
      firstExecutableBar: null,
      totalEvaluationBars,
      warmupLostBars: totalEvaluationBars, // C-LOSS-NOSIGNAL
      warmupLostRate: totalEvaluationBars === 0 ? 0 : 1,
      signalEligibleBars: 0,
      executableBars: 0,
      executionLagBars: null,
      indicatorResults,
    };
  }
  const signalBar = base.bars[signalIndex] as Bar;
  const execIndex = base.bars.findIndex((b) => b.openAt >= signalBar.closeAt);

  const warmupLostBars = evalBars.filter((b) => b.closeAt < signalBar.closeAt).length;
  const signalEligibleBars = evalBars.filter((b) => b.closeAt >= signalBar.closeAt).length;

  if (execIndex === -1) {
    return {
      baseSeriesId: input.baseSeriesId,
      evaluation: { start: input.evaluation.start, end: input.evaluation.end },
      status: "NO_EXECUTABLE_BAR",
      strategyEffectiveAt,
      firstSignalBar: { index: signalIndex, closeAt: signalBar.closeAt },
      firstExecutableBar: null,
      totalEvaluationBars,
      warmupLostBars,
      warmupLostRate: totalEvaluationBars === 0 ? 0 : warmupLostBars / totalEvaluationBars,
      signalEligibleBars,
      executableBars: 0,
      executionLagBars: null,
      indicatorResults,
    };
  }
  const execBar = base.bars[execIndex] as Bar;
  const executableBars = evalBars.filter((b) => b.openAt >= execBar.openAt).length;

  return {
    baseSeriesId: input.baseSeriesId,
    evaluation: { start: input.evaluation.start, end: input.evaluation.end },
    status: "READY",
    strategyEffectiveAt,
    firstSignalBar: { index: signalIndex, closeAt: signalBar.closeAt },
    firstExecutableBar: { index: execIndex, openAt: execBar.openAt },
    totalEvaluationBars,
    warmupLostBars,
    warmupLostRate: totalEvaluationBars === 0 ? 0 : warmupLostBars / totalEvaluationBars,
    signalEligibleBars,
    executableBars,
    executionLagBars: execIndex - signalIndex,
    indicatorResults,
  };
}
