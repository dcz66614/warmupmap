// Indicator computation kernel: SMA, SMA-seeded EMA, RSI-Wilder
// (P051-T005).
//
// Contract (PROJECT_BOOK sections 6.2-6.3, 7.2; IMPLEMENTATION_PLAN
// section 6 task card T005, section 9.1 MATH-01..MATH-04):
//
//   computeIndicator(node, inputSeries) -> IndicatorSeries
//   firstDefinedIndex(node, inputFirstValidIndex) -> number | null
//
// An IndicatorSeries is `(number | null)[]` with exactly the same length
// as the input series: entry i holds the indicator value at input index
// i, or null where the indicator is not yet defined. Inputs use the same
// convention: a finite number is a valid input; null / undefined marks
// "no value at this index" (for a chained node, the upstream indicator's
// undefined prefix). Computation runs over the subsequence of valid
// inputs in order, so chained first-defined indices propagate in
// original indices (SMA20 -> SMA10 first defines at original index 28,
// the 29th raw input; PROJECT_BOOK 6.2, ORACLE_EXPECTED section 3).
//
// Formulas (PROJECT_BOOK 6.2; p = original index of the first valid
// input, N = node.period):
//
//   SMA(N):  arithmetic mean of the most recent N valid inputs, full
//            window required. First defined at valid position N-1
//            (original index p+N-1).
//   EMA(N):  alpha = 2/(N+1). Seeded at valid position N-1 (index
//            p+N-1) with the SMA of the first N valid inputs, then
//            EMA_t = alpha*x_t + (1-alpha)*EMA_{t-1}, computed in
//            the algebraically identical stable form
//            EMA_{t-1} + alpha*(x_t - EMA_{t-1}) (FIX-T015 N1),
//            with overflow guards for the programmatic
//            extreme-magnitude regime (FIX-T016 R2, see
//            computeEMA): a non-finite x_t - EMA_{t-1} falls
//            back to the direct form, and a seed sum that
//            overflows falls back to a scaled mean. Inside the
//            validated domain neither guard can trigger, so
//            values there are bit-identical to the unguarded
//            stable recurrence.
//   RSI_WILDER(N): price changes between consecutive valid inputs.
//            Initial avgGain/avgLoss are the simple means of the
//            gains/losses of the first N changes; the first RSI sits
//            at valid position N (index p+N). Afterwards Wilder
//            smoothing avg <- (avg*(N-1) + x)/N for gain and loss, and
//            RSI = 100 - 100/(1 + avgGain/avgLoss). The averages
//            are kept under a common power-of-two rescaling so a
//            flat tail can never underflow them to the 0/0 case
//            (FIX-T015 F2, see computeRSI). Degenerate
//            averages follow Oracle convention C-RSI-CONST
//            (ORACLE_EXPECTED section 1, binding on parity):
//            avgGain = avgLoss = 0 -> RSI 50; avgLoss = 0 < avgGain
//            -> RSI 100; avgGain = 0 < avgLoss -> RSI 0 (the formula's
//            own limit).
//
// Boundary behaviour (total function: this module never throws):
//   - empty input -> empty output; all-invalid input -> all null.
//   - fewer valid inputs than the formula needs (period longer than
//     the valid count; RSI needs period+1) -> all null.
//   - period 1: SMA and EMA are the identity on valid inputs (EMA
//     alpha = 1); RSI(1) reports 100/0/50 per single change.
//   - constant input: SMA/EMA equal the constant once defined;
//     RSI is 50 once defined (C-RSI-CONST).
//   - negative inputs are ordinary values (no price-sign assumption).
//   - non-finite entries (NaN, +/-Infinity) count as invalid inputs
//     and are skipped like null. validateInput rejects non-finite
//     closes before the core runs, so this only hardens programmatic
//     use; parity is defined over finite inputs.
//   - an invalid period (not a positive integer) yields an all-null
//     series. validateInput rejects such periods upstream
//     (INVALID_PERIOD); the kernel stays total rather than throwing.
//   - a positive-integer period of any magnitude (including
//     >= 2^32, reachable only programmatically) is equally total:
//     the SMA ring buffer is capped at the input length, so an
//     over-long period simply never defines (all null) instead of
//     throwing RangeError (FIX-T013 R4-2).
//   - interior invalid entries are skipped: windows, seeds and price
//     changes are taken over the valid subsequence, and each output
//     lands on the original index of the valid input that produced it.
//
// Finite-result defence (FIX-T012-R N2): a computed value that is
// not finite (overflow to +/-Infinity, or NaN from Infinity
// arithmetic on programmatic inputs beyond validateInput's
// |close| <= 1e15 bound) is reported as null — undefined — never as
// a number. Availability therefore never sees a non-finite value,
// and a node's usable index can only point at a finite value.
//
// Complexity: O(n) time and O(n) output space for an n-entry input,
// with O(period) auxiliary space (FIX-T012-R2 N8): the kernels
// stream over the input through an accessor view and never
// materialize the valid subsequence (no index/value arrays), so a
// masked parent series can be consumed through a zero-copy view
// instead of a full-length masked copy. SMA uses an error-free
// TwoSum compensated sliding sum (FIX-T012-R N1, below); EMA and
// RSI are single-pass recurrences. The streaming order of every
// floating-point operation matches the earlier materialized form
// operation for operation, so results are bit-identical.

import type { IndicatorKind, IndicatorNode } from "./types";

/** One input slot: a finite number, or null/undefined for "no value". */
export type IndicatorInputValue = number | null | undefined;

/**
 * Indicator output aligned to the input: same length, `null` where the
 * indicator is undefined at that index.
 */
export type IndicatorSeries = Array<number | null>;

/** The part of an indicator node the kernel reads. */
export type IndicatorSpec = Pick<IndicatorNode, "kind" | "period">;

function isUsablePeriod(period: number): boolean {
  return Number.isInteger(period) && period >= 1;
}

function isValidInput(value: IndicatorInputValue): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Valid inputs needed before the formula can first produce a value
 * (PROJECT_BOOK 6.2 table): N for SMA/EMA, N+1 prices (N changes) for
 * RSI_WILDER. Returns 0 for an invalid period, which never defines.
 */
export function formulaRequiredBars(kind: IndicatorKind, period: number): number {
  if (!isUsablePeriod(period)) return 0;
  return kind === "RSI_WILDER" ? period + 1 : period;
}

/**
 * Original index of the first valid (finite) input, or null when the
 * series has none. This is the `p` of PROJECT_BOOK 6.2.
 */
export function firstValidIndex(
  inputSeries: readonly IndicatorInputValue[],
): number | null {
  for (let i = 0; i < inputSeries.length; i += 1) {
    if (isValidInput(inputSeries[i])) return i;
  }
  return null;
}

/**
 * First-defined original index for `node` given the input's first valid
 * index `p` (PROJECT_BOOK 6.2): p+N-1 for SMA/EMA, p+N for RSI_WILDER.
 * Returns null when there is no valid input or the period is invalid.
 *
 * This is the closed-form index: it assumes at least the formula's
 * required number of valid inputs exists and that valid inputs from p
 * onward are contiguous. Both hold for series produced by this kernel
 * (an upstream indicator is defined at every index from its own
 * first-defined index onward), which is the chained case T006
 * propagates. For arbitrary sparse inputs use `findFirstDefinedIndex`
 * on the computed series, which is the ground truth.
 */
export function firstDefinedIndex(
  node: IndicatorSpec,
  inputFirstValidIndex: number | null,
): number | null {
  if (inputFirstValidIndex === null || !isUsablePeriod(node.period)) return null;
  return node.kind === "RSI_WILDER"
    ? inputFirstValidIndex + node.period
    : inputFirstValidIndex + node.period - 1;
}

/**
 * First index at which a computed series is defined (non-null), or
 * null when it never defines. Ground truth for any input shape.
 */
export function findFirstDefinedIndex(series: readonly (number | null)[]): number | null {
  for (let i = 0; i < series.length; i += 1) {
    if (series[i] !== null) return i;
  }
  return null;
}

function blankSeries(length: number): IndicatorSeries {
  return new Array<number | null>(length).fill(null);
}

/**
 * Read-only accessor over one kernel input series (FIX-T012-R2 N8).
 * The kernels consume inputs exclusively through this view, so a
 * stability-masked parent series is presented as a zero-copy masked
 * view over the parent's stable array instead of a materialized
 * full-length copy.
 */
export type IndicatorInputView = {
  /** Number of input slots (same as the output length). */
  length: number;
  /** Input at an original index: a finite number, or null/undefined. */
  at: (index: number) => IndicatorInputValue;
};

/** View over a plain input array. */
export function arrayInputView(
  inputSeries: readonly IndicatorInputValue[],
): IndicatorInputView {
  return { length: inputSeries.length, at: (i) => inputSeries[i] };
}

/**
 * View over `source` with every index before `maskStart` masked to
 * null (the stability-effective series of a parent node). No copy
 * is made; `maskStart >= source.length` yields the all-null view.
 */
export function maskedInputView(
  source: IndicatorSeries,
  maskStart: number,
): IndicatorInputView {
  return {
    length: source.length,
    at: (i) => (i < maskStart ? null : source[i]),
  };
}

// ---------------------------------------------------------------------------
// Error-free TwoSum compensated summation (FIX-T012-R N1).
//
// The plain running window sum (add incoming, subtract outgoing)
// leaves floating-point residue from bars that have left the
// window: over closes [2^53, 1, 1] an SMA(1) computed 0 at index 1
// (2^53 + 1 rounds to 2^53, then 2^53 - 2^53 = 0), so a bar outside
// the consumption window changed the value inside it — breaking
// the ADR-002 premise that an SMA value depends only on its window.
//
// The compensated sum keeps the window total as a double-double
// pair (s, e) with s + e equal to the exact window sum to
// double-double accuracy (~2^-106 relative). Each slide adds the
// incoming value and subtracts the outgoing one through TwoSum,
// which recovers the exact rounding error of each addition into e;
// the window value is (s + e) / period with a single final
// rounding. Bars outside the window therefore contribute nothing
// beyond a double-double residue bounded at the *history* scale
// (FIX-T015 F1 wording; see the INPUT_CONTRACT numeric note):
// ddAdd's renormalization folds the correction term back into the
// head with one rounding at the scale of the largest partial sums
// carried so far, so after an abrupt scale drop (large bars
// leaving the window) a residue of up to roughly 0.5 ulp of that
// history scale can remain and dominate a tiny current window
// mean in relative terms, while staying inside the documented
// absolute bound. Over [2^53, 1, 1] SMA(1) still yields exactly 1
// at indices 1 and 2 (the identity path above), and inside the
// validated domain the residue cannot flip finiteness or any
// reported field (kernel sums stay below 1e19).
// ---------------------------------------------------------------------------

/** TwoSum: s = fl(a+b), e = exact error (a+b) - s (Knuth). */
function twoSum(a: number, b: number): [number, number] {
  const s = a + b;
  const bb = s - a;
  const e = a - (s - bb) + (b - bb);
  return [s, e];
}

/** Add x into the double-double accumulator (s, e), renormalized. */
function ddAdd(s: number, e: number, x: number): [number, number] {
  const [t, err] = twoSum(s, x);
  const e2 = e + err;
  // Renormalize: fold e2 back into the head with one rounding.
  const s2 = t + e2;
  const e3 = e2 - (s2 - t);
  return [s2, e3];
}

function computeSMA(view: IndicatorInputView, period: number): IndicatorSeries {
  const out = blankSeries(view.length);

  if (period === 1) {
    // SMA(1) is the identity on valid inputs; emit the value itself
    // so no summation residue can ever appear.
    for (let i = 0; i < view.length; i += 1) {
      const value = view.at(i);
      if (isValidInput(value)) out[i] = value;
    }
    return out;
  }

  // Compensated sliding sum of the window values[j-period+1 .. j]
  // over the valid subsequence, streamed through a ring buffer of
  // the last `period` valid values (FIX-T012-R2 N8). The ddAdd
  // sequence — incoming, then negated outgoing, with an in-order
  // rebuild on a non-finite state — is operation-identical to the
  // materialized form, so every window mean is bit-identical.
  //
  // The ring length is capped at the view length (FIX-T013 R4-2):
  // a programmatic period >= 2^32 must not throw RangeError from
  // `new Array(period)` — this module never throws. When
  // period > view.length every slot index j % period equals j
  // (j < view.length < period), the outgoing/rebuild branches are
  // unreachable, and the result is all null, exactly as a full
  // ring would produce.
  const ring = new Array<number>(Math.min(period, view.length));
  let s = 0;
  let e = 0;
  let j = -1; // ordinal of the current valid input
  for (let i = 0; i < view.length; i += 1) {
    const value = view.at(i);
    if (!isValidInput(value)) continue;
    j += 1;
    const slot = j % period;
    const outgoing = j >= period ? (ring[slot] as number) : 0;
    ring[slot] = value;
    [s, e] = ddAdd(s, e, value);
    if (j >= period) [s, e] = ddAdd(s, e, -outgoing);
    if (j < period - 1) continue;
    if (!Number.isFinite(s) || !Number.isFinite(e)) {
      // Overflow regime (only reachable on programmatic inputs past
      // validateInput's |close| bound): rebuild the window sum from
      // scratch so a non-finite state cannot stick after the huge
      // values leave the window. If the true window sum still
      // overflows, the value is null (finite-result defence) and
      // the next window rebuilds again. The rebuild sums the ring
      // in chronological order, exactly as a fresh window sum would.
      s = 0;
      e = 0;
      for (let t = j - period + 1; t <= j; t += 1) {
        [s, e] = ddAdd(s, e, ring[t % period] as number);
      }
    }
    const mean = (s + e) / period;
    out[i] = Number.isFinite(mean) ? mean : null;
  }
  return out;
}

/**
 * Seed mean recomputed under a max-magnitude scaling
 * (FIX-T016 R2). Only reached when the compensated seed sum
 * overflowed — programmatic inputs near the double ceiling,
 * e.g. [1.7e308, 1.7e308], whose true mean 1.7e308 is finite
 * but whose sum is not. The view is random-access, so the
 * first `period` valid inputs are re-scanned: each is divided
 * by the largest magnitude among them (scaled values lie in
 * [-1, 1], so their compensated sum cannot overflow), and the
 * scaled mean is multiplied back. The result is the true seed
 * mean to double-double accuracy at the scaled magnitude.
 */
function scaledSeedMean(view: IndicatorInputView, period: number): number {
  let maxAbs = 0;
  let seen = 0;
  for (let i = 0; i < view.length && seen < period; i += 1) {
    const value = view.at(i);
    if (!isValidInput(value)) continue;
    seen += 1;
    const abs = Math.abs(value);
    if (abs > maxAbs) maxAbs = abs;
  }
  if (maxAbs === 0) return 0;
  let s = 0;
  let e = 0;
  seen = 0;
  for (let i = 0; i < view.length && seen < period; i += 1) {
    const value = view.at(i);
    if (!isValidInput(value)) continue;
    seen += 1;
    [s, e] = ddAdd(s, e, value / maxAbs);
  }
  return ((s + e) / period) * maxAbs;
}

function computeEMA(view: IndicatorInputView, period: number): IndicatorSeries {
  const out = blankSeries(view.length);
  const alpha = 2 / (period + 1);
  // Seed with the compensated (TwoSum) mean of the first `period`
  // valid inputs, matching SMA's exactness (FIX-T012-R N1/N2). The
  // seed accumulates through ddAdd in input order, exactly as a
  // fresh window sum over the first `period` values would.
  let seedS = 0;
  let seedE = 0;
  let seen = 0;
  let ema = 0;
  let seeded = false;
  for (let i = 0; i < view.length; i += 1) {
    const value = view.at(i);
    if (!isValidInput(value)) continue;
    if (!seeded) {
      [seedS, seedE] = ddAdd(seedS, seedE, value);
      seen += 1;
      if (seen === period) {
        ema = (seedS + seedE) / period;
        // Overflow guard (FIX-T016 R2): the seed sum can
        // overflow to a non-finite state on programmatic inputs
        // near the double ceiling even though the seed mean
        // itself is finite; recompute it under scaling instead
        // of poisoning the recurrence with NaN. Unreachable in
        // the validated domain (seed sums stay below 1e19).
        if (!Number.isFinite(ema)) ema = scaledSeedMean(view, period);
        out[i] = Number.isFinite(ema) ? ema : null;
        seeded = true;
      }
      continue;
    }
    // Stable recurrence form (FIX-T015 N1): ema + alpha*(x - ema)
    // is algebraically alpha*x + (1-alpha)*ema but rounds once
    // instead of twice and preserves subnormal constants exactly
    // (a constant Number.MIN_VALUE input stays MIN_VALUE instead
    // of decaying to 0 through two separately rounded products).
    // Values can differ from the two-product form by at most a
    // few ulp; parity against the bounded-precision BigInt
    // Oracle is tolerance-based and hand-truth tables are
    // unaffected.
    //
    // Overflow guard (FIX-T016 R2): when x and ema sit near the
    // double ceiling with opposite signs, x - ema overflows to
    // Infinity and the stable form would report null where the
    // true convex combination is finite (EMA(2) over
    // [1.7e308, 1.7e308, -1.7e308] must give ~-5.67e307). A
    // non-finite difference therefore falls back to the direct
    // form alpha*x + (1-alpha)*ema, whose products and sum stay
    // within the operands' magnitude. In the validated domain
    // |x|, |ema| <= 1e15, so the difference is always finite and
    // the guarded recurrence is bit-identical to the stable
    // form there.
    const diff = value - ema;
    ema = Number.isFinite(diff)
      ? ema + alpha * diff
      : alpha * value + (1 - alpha) * ema;
    // Finite-result defence: a non-finite recurrence state (only
    // reachable if a guard above still produced one) yields
    // null, never Infinity.
    out[i] = Number.isFinite(ema) ? ema : null;
  }
  return out;
}

function rsiFromAverages(avgGain: number, avgLoss: number): number {
  // C-RSI-CONST: a flat market (both averages 0) is neutral 50; gains
  // with no losses saturate at 100. avgGain = 0 < avgLoss needs no
  // special case: RS = 0 and the formula yields 0.
  if (avgLoss === 0) return avgGain > 0 ? 100 : 50;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

// ---------------------------------------------------------------------------
// Wilder average rescaling (FIX-T015 F2).
//
// On a flat tail both Wilder averages decay geometrically toward
// zero. In plain double arithmetic they eventually cross into the
// subnormal range, where the gain/loss ratio is first eroded by
// subnormal rounding and then lost entirely when both averages
// underflow to 0 — at which point C-RSI-CONST misfires and a
// series that must read RSI 100 (or 75) reads 50. The seed has
// the same defect in miniature: [0, MIN_VALUE, MIN_VALUE] sums a
// gain of MIN_VALUE whose mean MIN_VALUE/2 rounds to 0.
//
// Fix: keep the two averages (and the seed sums) under a common
// power-of-two scale. Stored averages equal the true averages
// times 2^scaleExp; multiplication by a power of two is exact in
// binary floating point (no mantissa change) as long as the
// result stays in the normal range, and the RSI depends only on
// the ratio, so rescaling changes no RSI value. After every seed
// addition and every recurrence step, if the larger average is
// positive but below RSI_RESCALE_THRESHOLD (2^-900, far above the
// subnormal boundary 2^-1022, so full 53-bit precision is still
// intact), both averages are multiplied by 2^512 and scaleExp
// grows by 512. Incoming gains/losses are multiplied by the same
// 2^scaleExp before entering the recurrence; when an incoming
// change is so large that scaling it up would overflow, the
// stored averages are scaled back down by 2^-512 steps first
// (exact while they stay normal; if a scale-down ever pushed
// them subnormal, the incoming change would outweigh them by
// more than 2^500, so their contribution is below 2^-500
// relative and the ratio error is far inside parity tolerance).
// A flat tail of any length therefore holds its ratio (up to
// ordinary recurrence rounding): the averages are renormalized
// long before subnormal erosion can begin, and a 100,000-step
// flat tail reads a constant RSI within tolerance.
// ---------------------------------------------------------------------------

/** Rescale the Wilder averages up when their max falls below this. */
const RSI_RESCALE_THRESHOLD = 2 ** -900;
/** Power-of-two rescale step (exact in binary floating point). */
const RSI_RESCALE_FACTOR = 2 ** 512;
/** Scaled incoming changes are kept at or below this magnitude. */
const RSI_SCALED_CHANGE_CEILING = 2 ** 512;

function computeRSI(view: IndicatorInputView, period: number): IndicatorSeries {
  const out = blankSeries(view.length);

  // Per-change gain/loss over consecutive valid inputs. Initial
  // averages are the simple means over the first `period` changes
  // (accumulated in change order, as in the materialized form);
  // later steps apply Wilder smoothing. Both phases run under the
  // FIX-T015 F2 power-of-two rescaling described above: avgGain /
  // avgLoss hold the seed sums first and the averages afterwards,
  // always scaled by 2^scaleExp.
  let avgGain = 0;
  let avgLoss = 0;
  let scaleExp = 0;
  let prev: number | null = null;
  let changes = 0;
  let initialized = false;

  // Bring one true-scale gain/loss pair into the stored scale,
  // scaling the stored averages back down first if the scaled
  // change would overflow the ceiling.
  const scaleChange = (gain: number, loss: number): [number, number] => {
    // A zero change needs no scaling (and must not form
    // 0 * 2^scaleExp, which is NaN once scaleExp exceeds the
    // finite exponent range on a very long flat tail).
    if (gain === 0 && loss === 0) return [0, 0];
    // Scale down until the scaled change fits the ceiling.
    // FIX-T017: the loop must also run at scaleExp === 0 (and
    // below): with programmatic closes near 1e308 a seed sum
    // otherwise overflows to Infinity and RSI misreports 100
    // (Codex case [0, 1e308, 0, 1e308, 5e307], RSI(4) ~57.14).
    // Finite gains are < 2^1024, so scaleExp >= -512 always
    // suffices and every scaled term stays <= 2^512; a
    // non-finite change (difference of opposite extremes)
    // cannot be scaled into range and is left to the
    // finite-result defence, hence the finiteness guard.
    while (
      (Number.isFinite(gain) && gain > RSI_SCALED_CHANGE_CEILING / 2 ** scaleExp) ||
      (Number.isFinite(loss) && loss > RSI_SCALED_CHANGE_CEILING / 2 ** scaleExp)
    ) {
      avgGain /= RSI_RESCALE_FACTOR;
      avgLoss /= RSI_RESCALE_FACTOR;
      scaleExp -= 512;
    }
    const factor = 2 ** scaleExp;
    return [gain * factor, loss * factor];
  };
  // Renormalize after an update: while the larger average is
  // positive, finite, and below the threshold, scale both up.
  // (A zero max is the genuine flat-market C-RSI-CONST case and
  // is left alone; a non-finite max is the programmatic-overflow
  // regime handled by the finite-result defence.)
  const renormalize = (): void => {
    let max = Math.max(avgGain, avgLoss);
    while (max > 0 && Number.isFinite(max) && max < RSI_RESCALE_THRESHOLD) {
      avgGain *= RSI_RESCALE_FACTOR;
      avgLoss *= RSI_RESCALE_FACTOR;
      scaleExp += 512;
      max = Math.max(avgGain, avgLoss);
    }
  };

  for (let i = 0; i < view.length; i += 1) {
    const value = view.at(i);
    if (!isValidInput(value)) continue;
    if (prev === null) {
      prev = value;
      continue;
    }
    const change = value - prev;
    prev = value;
    changes += 1;
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    if (!initialized) {
      const [scaledGain, scaledLoss] = scaleChange(gain, loss);
      avgGain += scaledGain;
      avgLoss += scaledLoss;
      renormalize();
      if (changes === period) {
        avgGain /= period;
        avgLoss /= period;
        renormalize();
        const firstRsi = rsiFromAverages(avgGain, avgLoss);
        out[i] = Number.isFinite(firstRsi) ? firstRsi : null;
        initialized = true;
      }
      continue;
    }
    const [scaledGain, scaledLoss] = scaleChange(gain, loss);
    avgGain = (avgGain * (period - 1) + scaledGain) / period;
    avgLoss = (avgLoss * (period - 1) + scaledLoss) / period;
    renormalize();
    // Finite-result defence: overflowed changes (programmatic
    // inputs past the |close| bound) can drive the averages to
    // Infinity and the ratio to NaN; report null, never NaN.
    const rsi = rsiFromAverages(avgGain, avgLoss);
    out[i] = Number.isFinite(rsi) ? rsi : null;
  }
  return out;
}

/**
 * Compute one indicator over an input view (FIX-T012-R2 N8). The
 * result has the view's length; the view's backing data is not
 * mutated. Invalid entries (null/undefined, or non-finite numbers)
 * are skipped per the module contract above.
 */
export function computeIndicatorView(
  node: IndicatorSpec,
  view: IndicatorInputView,
): IndicatorSeries {
  if (!isUsablePeriod(node.period)) return blankSeries(view.length);
  switch (node.kind) {
    case "SMA":
      return computeSMA(view, node.period);
    case "EMA":
      return computeEMA(view, node.period);
    case "RSI_WILDER":
      return computeRSI(view, node.period);
  }
}

/**
 * Compute one indicator over an input series (PROJECT_BOOK 7.2).
 * `inputSeries` is either a root series' close values or an upstream
 * indicator's IndicatorSeries; invalid entries (null/undefined, or
 * non-finite numbers) are skipped per the module contract above.
 * The result has the input's length; the input is not mutated.
 */
export function computeIndicator(
  node: IndicatorSpec,
  inputSeries: readonly IndicatorInputValue[],
): IndicatorSeries {
  return computeIndicatorView(node, arrayInputView(inputSeries));
}
