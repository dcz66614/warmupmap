// Property tests for the WarmupMap core (P051-T010).
//
// Fixed-seed randomized inputs (multi-series, random DAG indicator
// chains, random minHistoryBars, random availableAt delays, random
// evaluation windows) checked against invariants derived directly
// from PROJECT_BOOK sections 6.2-6.7 / IMPLEMENTATION_PLAN section 9:
//
//   1. Determinism (MATH-07): the same input analyzed twice yields
//      deep-equal reports with identical inputDigest, and the input
//      is not mutated.
//   2. No-lookahead: firstSignalBar.closeAt >= strategyEffectiveAt and
//      it is the FIRST such base bar; firstExecutableBar.openAt >=
//      signal closeAt, its index is strictly greater than the signal
//      index, and it is the first such bar.
//   3. Counting conservation: warmupLostBars + signalEligibleBars =
//      totalEvaluationBars (also under C-LOSS-NOSIGNAL, where
//      eligible = 0); executableBars <= signalEligibleBars;
//      executionLagBars = exec.index - signal.index; the loss rate
//      is lost/total with the empty window defined as 0.
//   4. Indicator indices: firstDefinedIndex equals the propagated
//      closed form (SMA/EMA add period-1, RSI_WILDER adds period,
//      chained from the parent's first-defined index on the same
//      root series). usableIndex follows stable propagation
//      (C-STABLE-PROPAGATION, FIX-T012-R N5): a node's stable
//      series is the kernel over its parent's effective series
//      (parent values from the parent's usableIndex on), so
//      stableFdi = parentUsable + offset and usableIndex =
//      max(stableFdi, minHistoryBars-1) on this hole-free domain.
//      firstDefinedAt / firstUsableAt are the consumption-window
//      maxima of availableAt (C-AVAIL-WINDOWMAX, ADR-002) over the
//      full / stable dependency windows respectively; depStart
//      recurses over the bars the value at k consumes (SMA: its
//      N-input window start; EMA(1): k itself; RSI(1): the
//      previous valid input; EMA/RSI_Wilder period > 1: their
//      first valid input). Null exactly when out of range; never
//      earlier than any consumed bar's availableAt, and never
//      later than the ADR-001 prefix maximum.
//      requiredHistoryBars = usableIndex+1 when DEFINED, else
//      max(stableClosedUsable+1, rootBarCount+1) (C-REQHIST).
//   5. Oracle parity: a sampled subset (>= 100 groups) matches the
//      independent Oracle field by field, including indicator
//      values.
//   6. Window sliding and delay monotonicity: increasing a
//      required indicator's minHistoryBars slides its consumption
//      window later (usableIndex never decreases); the gate may
//      move earlier when the window slides past a late bar — that
//      is the FIX-T012-1 semantics, not a lookahead, because the
//      gate still waits for every consumed bar (invariant 4).
//      Delaying availableAt never makes the signal earlier
//      (delaying ALL series shifts the gate by exactly the delay:
//      a window maximum of uniformly delayed values shifts by the
//      same amount).
//
// Seeds and group counts are recorded in docs/TEST_PLAN.md. On any
// failure the offending input is written to
// evidence/tests/counterexamples/ as JSON (seed + group + input) so
// the case can be replayed exactly; the failing assertion is then
// rethrown with the file path in its message.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { analyzeWarmup } from "../../src/core/analyze";
import { computeIndicator } from "../../src/core/indicators";
import { buildGraph } from "../../src/core/graph";
import type {
  Bar,
  IndicatorNode,
  IndicatorResult,
  Series,
  WarmupInput,
  WarmupReport,
} from "../../src/core/types";
import { validateInput } from "../../src/core/validate";
import { MINUTE_MS, toRaw } from "../fixtures/generate";
import { analyzeOracle } from "../oracle/oracle";

// ---------------------------------------------------------------------------
// Deterministic PRNG (mulberry32) and random input generator.
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const T0 = Date.UTC(2026, 0, 5, 9, 30);
const KINDS: IndicatorNode["kind"][] = ["SMA", "EMA", "RSI_WILDER"];
const formulaOf = (kind: IndicatorNode["kind"], period: number): number =>
  kind === "RSI_WILDER" ? period + 1 : period;

function randomSeries(
  rng: () => number,
  id: string,
  timeframe: string,
  barMinutes: number,
  count: number,
): Series {
  const delaysMin = [0, 0, 1, 5, 15, 45, 120, 720, 2880];
  const gapsMin = [0, 0, 0, barMinutes, barMinutes * 3, 1440];
  const bars: Bar[] = [];
  let t = T0 - Math.floor(rng() * 5) * 1440 * MINUTE_MS;
  let price = 50 + rng() * 100;
  // availableAt is deliberately NOT constrained to be
  // non-decreasing (FIX-T010-1): each bar draws an independent
  // delay, so out-of-order availability is sampled across the full
  // domain. Under consumption-window semantics
  // (C-AVAIL-WINDOWMAX, ADR-002) the no-lookahead invariant —
  // firstUsableAt at/after every consumed bar's availableAt — is a
  // theorem on this whole domain, while the gate may move earlier
  // when a larger minHistoryBars slides the window past a late
  // bar (FIX-T012-1). The T010 counterexample
  // (seed 20261216, group 148) is preserved as a regression case
  // in tests/core/availability-prefix-max.test.ts. Seeds and group
  // counts are unchanged from T010.
  for (let i = 0; i < count; i += 1) {
    // Mix of trends, flat stretches and jumps so RSI degenerate
    // branches (C-RSI-CONST) are exercised too.
    const mode = rng();
    if (mode < 0.15) {
      // flat: price unchanged
    } else if (mode < 0.25) {
      price += (rng() - 0.5) * 20;
    } else {
      price += (rng() - 0.48) * 2;
    }
    const closeAt = t + barMinutes * MINUTE_MS;
    const delay = (delaysMin[Math.floor(rng() * delaysMin.length)] as number) * MINUTE_MS;
    const availableAt = closeAt + delay;
    bars.push({ openAt: t, closeAt, availableAt, close: price });
    t = closeAt + (gapsMin[Math.floor(rng() * gapsMin.length)] as number) * MINUTE_MS;
  }
  return { id, timeframe, bars };
}

function randomInput(rng: () => number): WarmupInput {
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)] as T;

  const nBase = 8 + Math.floor(rng() * 160);
  const series: Series[] = [randomSeries(rng, "base", "30m", 30, nBase)];
  const nExtra = Math.floor(rng() * 3); // 0..2 informative series
  const extraShapes: Array<[string, string, number]> = [
    ["daily", "1D", 390],
    ["hourly", "1H", 60],
  ];
  for (let s = 0; s < nExtra; s += 1) {
    const [id, tf, mins] = extraShapes[s] as [string, string, number];
    series.push(randomSeries(rng, id, tf, mins, 4 + Math.floor(rng() * 60)));
  }

  // Random DAG: each node roots on a random series or chains onto an
  // earlier node (depth capped at 4 by construction order).
  const indicators: IndicatorNode[] = [];
  const roots: string[] = [];
  const depths: number[] = [];
  // Stable-propagation bookkeeping (FIX-T012-R N5/N10): declared
  // minHistoryBars must meet the root-coordinate stable
  // requirement stableFdi+1 or validateInput rejects the input.
  const stableFdis: number[] = [];
  const usables: number[] = [];
  const nInd = 1 + Math.floor(rng() * 6);
  for (let i = 0; i < nInd; i += 1) {
    const kind = pick(KINDS);
    const period = 1 + Math.floor(rng() * 40);
    let input: IndicatorNode["input"];
    let root: string;
    let depth: number;
    let parentUsable = 0;
    const chainCandidates = depths
      .map((d, j) => (d < 4 ? j : -1))
      .filter((j) => j >= 0);
    if (i > 0 && chainCandidates.length > 0 && rng() < 0.45) {
      const parent = pick(chainCandidates);
      input = { type: "indicator", nodeId: `ind-${parent}` };
      root = roots[parent] as string;
      depth = (depths[parent] as number) + 1;
      parentUsable = usables[parent] as number;
    } else {
      root = (pick(series) as Series).id;
      input = { type: "field", seriesId: root, field: "close" };
      depth = 0;
    }
    roots.push(root);
    depths.push(depth);
    const offset = kind === "RSI_WILDER" ? period : period - 1;
    const stableFdi = parentUsable + offset;
    stableFdis.push(stableFdi);
    const node: IndicatorNode = { id: `ind-${i}`, kind, input, period };
    if (rng() < 0.45) {
      // At or above the stable requirement; sometimes beyond the
      // root series length (C-USABLE-OOR).
      node.minHistoryBars = stableFdi + 1 + Math.floor(rng() * 120);
    }
    usables.push(Math.max(stableFdi, (node.minHistoryBars ?? 1) - 1));
    indicators.push(node);
  }

  const requiredIndicators = indicators.map((n) => n.id).filter(() => rng() < 0.7);
  if (requiredIndicators.length === 0) {
    requiredIndicators.push((indicators[0] as IndicatorNode).id);
  }

  const base = series[0] as Series;
  const first = base.bars[0] as Bar;
  const last = base.bars[base.bars.length - 1] as Bar;
  const windowMode = rng();
  let evaluation: { start: number; end: number };
  if (windowMode < 0.1) {
    // Empty window after the series ends.
    evaluation = { start: last.closeAt, end: last.closeAt + 60 * MINUTE_MS };
  } else if (windowMode < 0.2) {
    // Window entirely before the series starts.
    evaluation = { start: first.openAt - 1440 * MINUTE_MS, end: first.openAt };
  } else if (windowMode < 0.35) {
    // Whole series.
    evaluation = { start: first.openAt, end: last.closeAt };
  } else {
    const a = Math.floor(rng() * nBase);
    const b = a + Math.floor(rng() * (nBase - a));
    evaluation = {
      start: (base.bars[a] as Bar).openAt,
      end: b < nBase ? (base.bars[b] as Bar).closeAt : last.closeAt + 30 * MINUTE_MS,
    };
    if (evaluation.start >= evaluation.end) {
      evaluation = { start: first.openAt, end: last.closeAt };
    }
  }

  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation,
    series,
    indicators,
    strategy: {
      requiredIndicators,
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

// ---------------------------------------------------------------------------
// Counterexample capture: seed + group + full input JSON on failure.
// ---------------------------------------------------------------------------

const counterexamplesDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "evidence",
  "tests",
  "counterexamples",
);

function withCounterexample<T>(
  seed: number,
  group: number,
  input: WarmupInput,
  fn: () => T,
): T {
  try {
    return fn();
  } catch (error) {
    mkdirSync(counterexamplesDir, { recursive: true });
    const path = join(counterexamplesDir, `property-seed${seed}-group${group}.json`);
    writeFileSync(
      path,
      JSON.stringify({ seed, group, input, error: String(error) }, null, 2),
      "utf8",
    );
    throw new Error(
      `property failure (seed=${seed}, group=${group}); counterexample at ${path}: ${String(error)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Invariant checks.
// ---------------------------------------------------------------------------

function resultOf(report: WarmupReport, id: string): IndicatorResult {
  const r = report.indicatorResults.find((x) => x.id === id);
  if (!r) throw new Error(`no indicator result "${id}"`);
  return r;
}

function baseOf(input: WarmupInput): Series {
  return input.series.find((s) => s.id === input.baseSeriesId) as Series;
}

/** Expected first-defined index per node, propagated from the root (p = 0). */
function expectedFirstDefined(input: WarmupInput): Map<string, number> {
  const expected = new Map<string, number>();
  for (const node of input.indicators) {
    const parentFirst =
      node.input.type === "field" ? 0 : (expected.get(node.input.nodeId) as number);
    const offset = node.kind === "RSI_WILDER" ? node.period : node.period - 1;
    expected.set(node.id, parentFirst + offset);
  }
  return expected;
}

function expectIndicatorInvariants(input: WarmupInput, report: WarmupReport): void {
  const expected = expectedFirstDefined(input);
  const seriesById = new Map(input.series.map((s) => [s.id, s]));
  const nodeById = new Map(input.indicators.map((n) => [n.id, n]));
  const rootOf = (node: IndicatorNode): Series => {
    let cur: IndicatorNode = node;
    while (cur.input.type === "indicator") {
      cur = input.indicators.find(
        (n) => n.id === (cur.input as { nodeId: string }).nodeId,
      ) as IndicatorNode;
    }
    return seriesById.get((cur.input as { seriesId: string }).seriesId) as Series;
  };

  // Stable-propagation expectations (C-STABLE-PROPAGATION,
  // FIX-T012-R N5), derived here from the specification text:
  // stableFdi = parentUsable + offset (field parentUsable = 0),
  // usable = max(stableFdi, minHistoryBars-1); the closed form
  // folds the same way without the data bound.
  const offsetOf = (node: IndicatorNode): number =>
    node.kind === "RSI_WILDER" ? node.period : node.period - 1;
  const stableFdiOf = new Map<string, number>();
  const usableOf = new Map<string, number>();
  const closedUsableOf = new Map<string, number>();
  for (const node of input.indicators) {
    const parentUsable =
      node.input.type === "field" ? 0 : (usableOf.get(node.input.nodeId) as number);
    const parentClosed =
      node.input.type === "field" ? 0 : (closedUsableOf.get(node.input.nodeId) as number);
    const stableFdi = parentUsable + offsetOf(node);
    stableFdiOf.set(node.id, stableFdi);
    usableOf.set(node.id, Math.max(stableFdi, (node.minHistoryBars ?? 1) - 1));
    closedUsableOf.set(
      node.id,
      Math.max(parentClosed + offsetOf(node), (node.minHistoryBars ?? 1) - 1),
    );
  }

  // Consumption-window start in root coordinates (C-AVAIL-WINDOWMAX,
  // ADR-002), derived here from the specification text: valid
  // inputs are contiguous from the basis first-valid index (the
  // parent's full first-defined index for firstDefinedAt, the
  // parent's usableIndex for the stable firstUsableAt), so an
  // SMA(N) value at k starts its window at input index k-N+1,
  // EMA(1) consumes only k, RSI(1) consumes the previous valid
  // input k-1, and EMA/RSI_WILDER with period > 1 start at their
  // first valid input; the parent's own depStart at that start
  // index gives the root start. A field input starts at the bar
  // itself.
  const depStartWith = (
    basisFirstOf: (node: IndicatorNode) => number,
  ): ((nodeId: string, k: number) => number) => {
    const depStart = (nodeId: string, k: number): number => {
      const node = nodeById.get(nodeId) as IndicatorNode;
      const first = basisFirstOf(node);
      const start =
        node.kind === "SMA"
          ? k - (node.period - 1)
          : node.period === 1
            ? node.kind === "EMA"
              ? k
              : k - 1
            : first;
      return node.input.type === "field" ? start : depStart(node.input.nodeId, start);
    };
    return depStart;
  };
  const depStart = depStartWith((node) =>
    node.input.type === "field" ? 0 : (expected.get(node.input.nodeId) as number),
  );
  const stableDepStart = depStartWith((node) =>
    node.input.type === "field" ? 0 : (usableOf.get(node.input.nodeId) as number),
  );

  for (const node of input.indicators) {
    const r = resultOf(report, node.id);
    const root = rootOf(node);
    const exp = expected.get(node.id) as number;

    // C-REQHIST: usableIndex+1 when DEFINED; otherwise the stable
    // closed-form requirement (at least rootBarCount+1).
    const stableUsable = usableOf.get(node.id) as number;
    const isDefined = exp < root.bars.length && stableUsable < root.bars.length;
    expect(r.requiredHistoryBars).toBe(
      isDefined
        ? stableUsable + 1
        : Math.max((closedUsableOf.get(node.id) as number) + 1, root.bars.length + 1),
    );
    expect(r.stabilityPolicy).toBe(
      node.minHistoryBars !== undefined ? "USER_DECLARED_MIN_HISTORY" : "FORMULA_ONLY",
    );

    if (exp >= root.bars.length) {
      // Formula never defines within the data.
      expect(r.firstDefinedIndex).toBeNull();
      expect(r.usableIndex).toBeNull();
      expect(r.firstDefinedAt).toBeNull();
      expect(r.firstUsableAt).toBeNull();
      expect(r.status).toBe("INSUFFICIENT_HISTORY");
      continue;
    }
    expect(r.firstDefinedIndex).toBe(exp);
    // C-AVAIL-WINDOWMAX: availability at index k is the latest
    // availableAt among the root bars the value consumes,
    // depStart(k)..k. At the first-defined index the window is
    // always the full prefix (depStart(exp) = 0), so firstDefinedAt
    // still equals the prefix maximum there.
    const windowMax = (k: number): number => {
      let latest = Number.NEGATIVE_INFINITY;
      for (let i = depStart(node.id, k); i <= k; i += 1) {
        latest = Math.max(latest, (root.bars[i] as Bar).availableAt);
      }
      return latest;
    };
    const prefixMax = (k: number): number => {
      let latest = Number.NEGATIVE_INFINITY;
      for (let i = 0; i <= k; i += 1) {
        latest = Math.max(latest, (root.bars[i] as Bar).availableAt);
      }
      return latest;
    };
    expect(depStart(node.id, exp)).toBe(0);
    expect(r.firstDefinedAt).toBe(windowMax(exp));
    expect(r.firstDefinedAt).toBe(prefixMax(exp));
    const usable = stableUsable;
    // C-USABLE-OOR: usableIndex reports the computed candidate
    // even when it lies beyond the data (status carries the
    // insufficiency); it is null only when the formula never
    // defines.
    expect(r.usableIndex).toBe(usable);
    expect(usable).toBeGreaterThanOrEqual(exp);
    if (isDefined) {
      // firstUsableAt is the STABLE consumption-window maximum
      // (C-STABLE-PROPAGATION): bars consumed by the stable value.
      const stableWindowMax = (k: number): number => {
        let latest = Number.NEGATIVE_INFINITY;
        for (let i = stableDepStart(node.id, k); i <= k; i += 1) {
          latest = Math.max(latest, (root.bars[i] as Bar).availableAt);
        }
        return latest;
      };
      expect(r.firstUsableAt).toBe(stableWindowMax(usable));
      // The window maximum never exceeds the ADR-001 prefix
      // maximum, and equals it exactly when the latest-arriving
      // bar of the prefix lies inside the window.
      expect(r.firstUsableAt as number).toBeLessThanOrEqual(prefixMax(usable));
      // No-lookahead at the constituent level: the usable time is
      // at/after every consumed bar's availableAt.
      for (let i = stableDepStart(node.id, usable); i <= usable; i += 1) {
        expect(r.firstUsableAt as number).toBeGreaterThanOrEqual(
          (root.bars[i] as Bar).availableAt,
        );
      }
      expect(r.status).toBe("DEFINED");
    } else {
      expect(r.firstUsableAt).toBeNull();
      expect(r.status).toBe("INSUFFICIENT_HISTORY");
    }
  }
}

function expectReportInvariants(input: WarmupInput, report: WarmupReport): void {
  const base = baseOf(input);
  const evalBars = base.bars.filter(
    (b) => b.openAt >= input.evaluation.start && b.openAt < input.evaluation.end,
  );

  // Counting conservation and rate definition (6.7).
  expect(report.totalEvaluationBars).toBe(evalBars.length);
  expect(report.warmupLostBars + report.signalEligibleBars).toBe(
    report.totalEvaluationBars,
  );
  expect(report.executableBars).toBeLessThanOrEqual(report.signalEligibleBars);
  expect(report.warmupLostRate).toBe(
    report.totalEvaluationBars === 0
      ? 0
      : report.warmupLostBars / report.totalEvaluationBars,
  );
  for (const n of [
    report.totalEvaluationBars,
    report.warmupLostBars,
    report.signalEligibleBars,
    report.executableBars,
  ]) {
    expect(Number.isInteger(n)).toBe(true);
    expect(n).toBeGreaterThanOrEqual(0);
  }

  const required = input.strategy.requiredIndicators.map((id) => resultOf(report, id));

  if (required.some((r) => r.status !== "DEFINED")) {
    expect(report.status).toBe("INSUFFICIENT_HISTORY");
    expect(report.strategyEffectiveAt).toBeNull();
    expect(report.firstSignalBar).toBeNull();
    expect(report.firstExecutableBar).toBeNull();
    expect(report.warmupLostBars).toBe(report.totalEvaluationBars);
    expect(report.signalEligibleBars).toBe(0);
    expect(report.executableBars).toBe(0);
    expect(report.executionLagBars).toBeNull();
    return;
  }

  // AND gate: exactly the latest required usability (MATH-06).
  const tEff = Math.max(...required.map((r) => r.firstUsableAt as number));
  expect(report.strategyEffectiveAt).toBe(tEff);

  const sigIdx = base.bars.findIndex((b) => b.closeAt >= tEff);
  if (sigIdx === -1) {
    expect(report.status).toBe("NO_EXECUTABLE_BAR");
    expect(report.firstSignalBar).toBeNull();
    expect(report.firstExecutableBar).toBeNull();
    expect(report.warmupLostBars).toBe(report.totalEvaluationBars);
    expect(report.executionLagBars).toBeNull();
    return;
  }

  // No-lookahead: signal is the first bar closing at/after T_effective.
  const sig = report.firstSignalBar as { index: number; closeAt: number };
  expect(sig.index).toBe(sigIdx);
  expect(sig.closeAt).toBe((base.bars[sigIdx] as Bar).closeAt);
  expect(sig.closeAt).toBeGreaterThanOrEqual(tEff);
  for (const r of required) {
    expect(r.firstUsableAt as number).toBeLessThanOrEqual(sig.closeAt);
  }
  expect(report.warmupLostBars).toBe(
    evalBars.filter((b) => b.closeAt < sig.closeAt).length,
  );
  expect(report.signalEligibleBars).toBe(
    evalBars.filter((b) => b.closeAt >= sig.closeAt).length,
  );

  const execIdx = base.bars.findIndex((b) => b.openAt >= sig.closeAt);
  if (execIdx === -1) {
    expect(report.status).toBe("NO_EXECUTABLE_BAR");
    expect(report.firstExecutableBar).toBeNull();
    expect(report.executableBars).toBe(0);
    expect(report.executionLagBars).toBeNull();
    return;
  }
  const exec = report.firstExecutableBar as { index: number; openAt: number };
  expect(report.status).toBe("READY");
  expect(exec.index).toBe(execIdx);
  expect(exec.index).toBeGreaterThan(sig.index);
  expect(exec.openAt).toBe((base.bars[execIdx] as Bar).openAt);
  expect(exec.openAt).toBeGreaterThanOrEqual(sig.closeAt);
  expect(report.executionLagBars).toBe(exec.index - sig.index);
  expect(report.executionLagBars as number).toBeGreaterThanOrEqual(1);
  expect(report.executableBars).toBe(
    evalBars.filter((b) => b.openAt >= exec.openAt).length,
  );
}

function expectOracleParity(input: WarmupInput, report: WarmupReport): void {
  const oracle = analyzeOracle(input);
  expect(report.status).toBe(oracle.status);
  expect(report.strategyEffectiveAt).toBe(oracle.strategyEffectiveAt);
  expect(report.firstSignalBar).toEqual(oracle.firstSignalBar);
  expect(report.firstExecutableBar).toEqual(oracle.firstExecutableBar);
  expect(report.totalEvaluationBars).toBe(oracle.totalEvaluationBars);
  expect(report.warmupLostBars).toBe(oracle.warmupLostBars);
  expect(report.warmupLostRate).toBe(oracle.warmupLostRate);
  expect(report.signalEligibleBars).toBe(oracle.signalEligibleBars);
  expect(report.executableBars).toBe(oracle.executableBars);
  expect(report.executionLagBars).toBe(oracle.executionLagBars);
  expect(report.indicatorResults.length).toBe(oracle.indicatorResults.length);
  report.indicatorResults.forEach((r, i) => {
    const o = oracle.indicatorResults[i] as (typeof oracle.indicatorResults)[number];
    expect(r.id).toBe(o.id);
    expect(r.kind).toBe(o.kind);
    expect(r.timeframe).toBe(o.timeframe);
    expect(r.period).toBe(o.period);
    expect(r.firstDefinedIndex).toBe(o.firstDefinedIndex);
    expect(r.usableIndex).toBe(o.usableIndex);
    expect(r.firstDefinedAt).toBe(o.firstDefinedAt);
    expect(r.firstUsableAt).toBe(o.firstUsableAt);
    expect(r.requiredHistoryBars).toBe(o.requiredHistoryBars);
    expect(r.stabilityPolicy).toBe(o.stabilityPolicy);
    expect(r.status).toBe(o.status);
  });

  // Indicator values: production full-series values (recomputed
  // here through the kernel in graph order, since availability
  // releases value arrays — FIX-T012-R N8) vs Oracle values.
  const graphResult = buildGraph(input);
  expect(graphResult.ok).toBe(true);
  if (!graphResult.ok) return;
  const seriesById = new Map(input.series.map((s) => [s.id, s]));
  const fullValues = new Map<string, (number | null)[]>();
  for (const entry of graphResult.graph.ordered) {
    const node = entry.node;
    const parentValues =
      node.input.type === "field"
        ? (seriesById.get(node.input.seriesId) as Series).bars.map((b) => b.close)
        : (fullValues.get(node.input.nodeId) as (number | null)[]);
    fullValues.set(node.id, computeIndicator({ kind: node.kind, period: node.period }, parentValues));
  }
  for (const o of oracle.indicatorResults) {
    const values = fullValues.get(o.id) as (number | null)[];
    expect(values.length).toBe(o.values.length);
    values.forEach((v, i) => {
      const ov = o.values[i] as number | null;
      if (ov === null) {
        expect(v).toBeNull();
      } else {
        expect(v).not.toBeNull();
        const diff = Math.abs((v as number) - ov);
        expect(diff).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(ov)));
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Property suites. Seeds: main 20261215, monotonicity 20261216/20261217.
// ---------------------------------------------------------------------------

const MAIN_SEED = 20261215;
const MAIN_GROUPS = 600;
const PARITY_EVERY = 4; // 150 parity groups >= 100 required

describe("property: 600 fixed-seed random inputs (P051-T010)", () => {
  it("determinism, no-lookahead, counting, indices, sampled Oracle parity", () => {
    const rng = mulberry32(MAIN_SEED);
    const statusCounts = { READY: 0, INSUFFICIENT_HISTORY: 0, NO_EXECUTABLE_BAR: 0 };
    let parityGroups = 0;
    let nonMonotonicGroups = 0;
    let windowBiteGroups = 0;

    for (let g = 0; g < MAIN_GROUPS; g += 1) {
      const input = randomInput(rng);
      // FIX-T010-1 domain coverage: the sweep must actually sample
      // out-of-order availability, not just permit it in principle.
      if (
        input.series.some((s) =>
          s.bars.some((b, i) => i > 0 && b.availableAt < (s.bars[i - 1] as Bar).availableAt),
        )
      ) {
        nonMonotonicGroups += 1;
      }
      withCounterexample(MAIN_SEED, g, input, () => {
        // The generator must produce genuinely valid inputs.
        expect(validateInput(toRaw(input)).ok).toBe(true);

        const inputJsonBefore = JSON.stringify(input);
        const report1 = analyzeWarmup(input);
        const report2 = analyzeWarmup(input);
        // Determinism (MATH-07) and input immutability.
        expect(report2).toEqual(report1);
        expect(report2.inputDigest).toBe(report1.inputDigest);
        expect(JSON.stringify(report2)).toBe(JSON.stringify(report1));
        expect(JSON.stringify(input)).toBe(inputJsonBefore);

        expectIndicatorInvariants(input, report1);
        expectReportInvariants(input, report1);

        // FIX-T012-1 domain coverage: the window semantics must
        // actually bite somewhere in the sweep — some DEFINED
        // node's firstUsableAt strictly below the ADR-001 prefix
        // maximum at its usableIndex (a late bar outside its
        // consumption window that prefix-max would have waited
        // for). Without this, the window invariant above could be
        // vacuous on this domain.
        const seriesById = new Map(input.series.map((s) => [s.id, s]));
        const rootOfNode = (node: IndicatorNode): Series => {
          let cur: IndicatorNode = node;
          while (cur.input.type === "indicator") {
            cur = input.indicators.find(
              (n) => n.id === (cur.input as { nodeId: string }).nodeId,
            ) as IndicatorNode;
          }
          return seriesById.get((cur.input as { seriesId: string }).seriesId) as Series;
        };
        const bites = input.indicators.some((node) => {
          const r = resultOf(report1, node.id);
          if (r.status !== "DEFINED" || r.usableIndex === null || r.firstUsableAt === null) {
            return false;
          }
          const root = rootOfNode(node);
          let prefix = Number.NEGATIVE_INFINITY;
          for (let i = 0; i <= r.usableIndex; i += 1) {
            prefix = Math.max(prefix, (root.bars[i] as Bar).availableAt);
          }
          return r.firstUsableAt < prefix;
        });
        if (bites) windowBiteGroups += 1;

        if (g % PARITY_EVERY === 0) {
          parityGroups += 1;
          expectOracleParity(input, report1);
        }
        statusCounts[report1.status as keyof typeof statusCounts] += 1;
      });
    }

    // The sweep must exercise every live status substantially.
    expect(parityGroups).toBeGreaterThanOrEqual(100);
    expect(nonMonotonicGroups).toBeGreaterThan(100);
    expect(windowBiteGroups).toBeGreaterThan(0);
    expect(statusCounts.READY).toBeGreaterThan(100);
    expect(statusCounts.INSUFFICIENT_HISTORY).toBeGreaterThan(20);
    expect(statusCounts.NO_EXECUTABLE_BAR).toBeGreaterThan(5);
  }, 180_000);
});

describe("property: monotonicity (P051-T010, window semantics FIX-T012-1)", () => {
  it("increasing a required minHistoryBars slides the consumption window; the gate still waits for every consumed bar (150 groups)", () => {
    const seed = 20261216;
    const rng = mulberry32(seed);
    let exercised = 0;
    for (let g = 0; g < 150; g += 1) {
      const input = randomInput(rng);
      withCounterexample(seed, g, input, () => {
        const before = analyzeWarmup(input);
        // Bump the first required indicator's declared history.
        const targetId = input.strategy.requiredIndicators[0] as string;
        const bumped = JSON.parse(JSON.stringify(input)) as WarmupInput;
        const node = bumped.indicators.find((n) => n.id === targetId) as IndicatorNode;
        const floor = Math.max(
          formulaOf(node.kind, node.period),
          node.minHistoryBars ?? 0,
        );
        node.minHistoryBars = floor + 1 + Math.floor(rng() * 60);
        const after = analyzeWarmup(bumped);
        exercised += 1;

        // Full window invariants on the bumped input: firstUsableAt
        // equals the consumption-window maximum and is at/after
        // every consumed bar's availableAt (no lookahead), whatever
        // direction the gate moved.
        expectIndicatorInvariants(bumped, after);
        expectReportInvariants(bumped, after);

        // The window slides later: the target's usableIndex never
        // decreases, and its root requirement tracks usableIndex+1
        // while defined.
        const beforeR = resultOf(before, targetId);
        const afterR = resultOf(after, targetId);
        if (beforeR.usableIndex !== null && afterR.usableIndex !== null) {
          expect(afterR.usableIndex).toBeGreaterThanOrEqual(beforeR.usableIndex);
        }
        if (afterR.status === "DEFINED") {
          expect(afterR.requiredHistoryBars).toBe((afterR.usableIndex as number) + 1);
        }
        // Under window semantics the bumped node's firstUsableAt
        // may legitimately move earlier (its window slid past a
        // late bar the new usable value does not consume) — the
        // ADR-001 gate-monotonicity assertion is therefore gone.
        // Whether the gate moves earlier in a given group depends
        // on the other required nodes (the gate is their max) and
        // on closeAt progression across the slide, so this suite
        // asserts the invariants that must hold either way; the
        // deterministic slide cases live in
        // availability-window-max.test.ts, and the main sweep
        // asserts the window semantics bite (window maximum
        // strictly below the prefix maximum) on this domain.
      });
    }
    expect(exercised).toBe(150);
  }, 120_000);

  it("delaying availableAt never advances the signal; uniform delay shifts the gate exactly (150 groups)", () => {
    const seed = 20261217;
    const rng = mulberry32(seed);
    for (let g = 0; g < 150; g += 1) {
      const input = randomInput(rng);
      withCounterexample(seed, g, input, () => {
        const before = analyzeWarmup(input);
        const delayMs = (1 + Math.floor(rng() * 2000)) * MINUTE_MS;

        // Uniform delay on every series.
        const uniform = JSON.parse(JSON.stringify(input)) as WarmupInput;
        for (const s of uniform.series) {
          for (const b of s.bars) b.availableAt += delayMs;
        }
        const afterUniform = analyzeWarmup(uniform);
        expectReportInvariants(uniform, afterUniform);
        // Indices/statuses are availability-independent.
        afterUniform.indicatorResults.forEach((r, i) => {
          const b = before.indicatorResults[i] as IndicatorResult;
          expect(r.firstDefinedIndex).toBe(b.firstDefinedIndex);
          expect(r.usableIndex).toBe(b.usableIndex);
          expect(r.status).toBe(b.status);
        });
        if (before.strategyEffectiveAt !== null) {
          expect(afterUniform.strategyEffectiveAt).toBe(
            before.strategyEffectiveAt + delayMs,
          );
        } else {
          expect(afterUniform.strategyEffectiveAt).toBeNull();
        }
        if (before.firstSignalBar !== null && afterUniform.firstSignalBar !== null) {
          expect(afterUniform.firstSignalBar.index).toBeGreaterThanOrEqual(
            before.firstSignalBar.index,
          );
        }
        expect(afterUniform.warmupLostBars).toBeGreaterThanOrEqual(before.warmupLostBars);

        // Delay on one randomly chosen series only.
        const single = JSON.parse(JSON.stringify(input)) as WarmupInput;
        const target = single.series[
          Math.floor(rng() * single.series.length)
        ] as Series;
        for (const b of target.bars) b.availableAt += delayMs;
        const afterSingle = analyzeWarmup(single);
        expectReportInvariants(single, afterSingle);
        if (
          before.strategyEffectiveAt !== null &&
          afterSingle.strategyEffectiveAt !== null
        ) {
          expect(afterSingle.strategyEffectiveAt).toBeGreaterThanOrEqual(
            before.strategyEffectiveAt,
          );
        }
        if (before.firstSignalBar !== null && afterSingle.firstSignalBar !== null) {
          expect(afterSingle.firstSignalBar.index).toBeGreaterThanOrEqual(
            before.firstSignalBar.index,
          );
        }
        expect(afterSingle.warmupLostBars).toBeGreaterThanOrEqual(before.warmupLostBars);
      });
    }
  }, 120_000);
});
