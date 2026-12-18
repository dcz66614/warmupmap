// Warm-up analysis: Strategy Gate, signal/execution bars, and
// sample loss (P051-T006).
//
// Contract (PROJECT_BOOK sections 6.5-6.7, 7.2-7.3;
// IMPLEMENTATION_PLAN section 4.2, section 6 task card T006):
//
//   analyzeWarmup(input) -> WarmupReport
//
// `input` is a parsed WarmupInput that passed validateInput; raw
// JSON failures are the caller's ValidationResult, not this
// function's. Graph-structural failures that can still reach here
// (programmatically built inputs bypassing validateInput: cycles,
// missing references, duplicate ids, an empty Strategy Gate) return
// a report with status INVALID_INPUT whose warnings carry the graph
// errors verbatim (`CODE at path: message`), so no caller ever has
// to catch an exception from the core.
//
// Semantics, mirroring the independent Oracle conventions
// (evidence/tests/ORACLE_EXPECTED.md section 1):
//
//   - T_effective = max(firstUsableAt) over the required indicators
//     (6.5, AND gate). If any required indicator is not DEFINED,
//     status is INSUFFICIENT_HISTORY and T_effective is null — the
//     gate has no honest time.
//   - B_signal = first base bar with closeAt >= T_effective, searched
//     over the WHOLE base series (6.6; C-EXEC-SCOPE). A bar whose
//     close precedes T_effective can never signal: availability is
//     compared against closeAt, never rounded (TIME-01/02).
//   - B_exec = first base bar with openAt >= B_signal.closeAt, also
//     over the whole series. Because bars satisfy openAt < closeAt
//     and do not overlap, B_exec is always a strictly later bar than
//     B_signal (TIME-03); executionLagBars = execIndex - signalIndex
//     >= 1 whenever both exist.
//   - Sample loss (6.7): N_eval counts base bars with
//     start <= openAt < end; N_lost counts evaluation bars with
//     closeAt < B_signal.closeAt; signalEligibleBars counts
//     evaluation bars with closeAt >= B_signal.closeAt (so
//     N_lost + signalEligibleBars = N_eval whenever a signal bar
//     exists); executableBars counts evaluation bars with
//     openAt >= B_exec.openAt. The normal next-bar-open lag is
//     reported as executionLagBars and is never counted as warm-up
//     loss.
//   - No-signal convention (C-LOSS-NOSIGNAL): when no signal bar
//     exists (insufficient history, invalid input, or T_effective
//     after the last base close), warmupLostBars = N_eval and
//     signalEligibleBars = executableBars = 0 — every evaluation bar
//     was unable to signal. warmupLostRate = N_lost / N_eval, with
//     the N_eval = 0 case DEFINED as 0 (an empty window loses
//     nothing; 0/0 is never reported as NaN).
//   - Status (C-STATUS-NOSIGNAL): indicators DEFINED but no signal
//     bar, or a signal bar with no executable bar after it, is
//     NO_EXECUTABLE_BAR. READY requires an executable bar somewhere
//     in the series; if it falls after the evaluation window the
//     status stays READY with executableBars counting in-window
//     bars only (C-EXEC-SCOPE), flagged by a warning.
//
// Warnings (deterministic order: indicator warnings in declaration
// order, then gate/signal/execution/window warnings; each starts
// with a stable bracketed tag):
//
//   [INSUFFICIENT_REQUIRED]   a required indicator is not DEFINED
//                             (never defines, or minHistoryBars
//                             pushes usableIndex past the data).
//   [INSUFFICIENT_INDICATOR]  a non-required indicator is not
//                             DEFINED; the gate is unaffected.
//   [NO_SIGNAL_BAR]           T_effective is after the last base
//                             bar's closeAt.
//   [NO_EXECUTABLE_BAR]       a signal bar exists but no base bar
//                             opens at or after its closeAt.
//   [EXECUTABLE_OUTSIDE_WINDOW] READY, but the first executable bar
//                             opens at or after evaluation end, so
//                             executableBars is 0 in-window.
//   [EMPTY_EVALUATION_WINDOW] no base bar opens inside the window;
//                             counts are 0 and the rate is 0.
//
// `inputDigest` is the SHA-256 of the canonical parsed input (see
// report.ts); it is computed for every status, including
// INVALID_INPUT, so a rejected input is still identifiable.
//
// Pure and deterministic: no clock, no randomness, no mutation of
// the input; the same input always yields a deep-equal report
// (MATH-07). Complexity O(V * n + n_base): one availability pass
// plus linear scans of the base series. Before the availability
// pass, the schedule's peak working set is estimated
// (availability.ts estimateWorkingSetBytes); an estimate over the
// 256 MiB WORKING_SET_BUDGET_BYTES returns INVALID_INPUT with a
// WORKING_SET_TOO_LARGE warning naming the estimate and the limit
// (FIX-T012-R2 N8) — a structured rejection in place of a possible
// heap abort. The estimator prices hole-dense programmatic inputs
// (closes past the |close| <= 1e15 envelope) at worst-case
// valid-run fragmentation, and the availability pass enforces a
// cumulative run cap on actual runs as a second line of defence
// (FIX-T013 R4-1). No validate-legal input reaches the budget.

import {
  computeAvailability,
  estimateWorkingSetBytes,
  RUN_BYTES_PER_RUN,
  WorkingSetTooLargeError,
  WORKING_SET_BUDGET_BYTES,
} from "./availability";
import { buildGraph } from "./graph";
import { computeInputDigest } from "./report";
import type {
  Bar,
  IndicatorResult,
  Series,
  WarmupInput,
  WarmupReport,
} from "./types";

/** Evaluation bars: base bars with start <= openAt < end (6.7). */
function evaluationBars(input: WarmupInput, base: Series): Bar[] {
  return base.bars.filter(
    (b) => b.openAt >= input.evaluation.start && b.openAt < input.evaluation.end,
  );
}

/** N_lost / N_eval with the empty-window rate defined as 0. */
function lossRate(lost: number, total: number): number {
  return total === 0 ? 0 : lost / total;
}

function insufficientWarning(
  result: IndicatorResult,
  rootBarCount: number,
  required: boolean,
): string {
  const tag = required ? "[INSUFFICIENT_REQUIRED]" : "[INSUFFICIENT_INDICATOR]";
  const gateNote = required
    ? "the Strategy Gate cannot become effective"
    : "it is not required, so the Strategy Gate is unaffected";
  if (result.firstDefinedIndex === null) {
    return (
      `${tag} indicator "${result.id}" (${result.kind}${result.period} on ${result.timeframe}) ` +
      `never defines: it needs ${result.requiredHistoryBars} bars of history but its series has ` +
      `${rootBarCount}; ${gateNote}.`
    );
  }
  if (result.usableIndex !== null && result.usableIndex < rootBarCount) {
    // Defines, but no finite usable value exists at/after the
    // usable candidate within the data (non-finite results are
    // undefined; FIX-T012-R N2). The usable index is inside the
    // series yet unusable — say so instead of claiming it is
    // beyond the data.
    return (
      `${tag} indicator "${result.id}" (${result.kind}${result.period} on ${result.timeframe}) ` +
      `defines at index ${result.firstDefinedIndex} but has no finite usable value at or after ` +
      `index ${result.usableIndex} within its series of ${rootBarCount} bars ` +
      `(requiredHistoryBars ${result.requiredHistoryBars}); ${gateNote}.`
    );
  }
  return (
    `${tag} indicator "${result.id}" (${result.kind}${result.period} on ${result.timeframe}) ` +
    `defines at index ${result.firstDefinedIndex} but its usable index ${result.usableIndex} ` +
    `(requiredHistoryBars ${result.requiredHistoryBars}) is beyond its series of ${rootBarCount} bars; ` +
    `${gateNote}.`
  );
}

/**
 * Analyze indicator warm-up for a validated input (PROJECT_BOOK 7.2).
 * Returns a WarmupReport for every input shape the graph layer can
 * judge; graph failures yield status INVALID_INPUT, never a throw.
 */
export function analyzeWarmup(input: WarmupInput): WarmupReport {
  // The digest is computed lazily (FIX-T015 F3): the working-set
  // budget check below runs before any digest work on the main
  // path, and the streaming digest itself retains only constant
  // transient memory (report.ts), so no input shape can abort
  // the heap through digest transients. Every return path still
  // carries the digest, computed on first use.
  let inputDigestCache: string | null = null;
  const inputDigest = (): string => {
    if (inputDigestCache === null) inputDigestCache = computeInputDigest(input);
    return inputDigestCache;
  };
  const graphResult = buildGraph(input);

  if (!graphResult.ok) {
    const base = input.series.find((s) => s.id === input.baseSeriesId);
    const totalEvaluationBars = base ? evaluationBars(input, base).length : 0;
    return {
      schema: "warmupmap.report/1",
      inputDigest: inputDigest(),
      baseSeriesId: input.baseSeriesId,
      evaluation: { start: input.evaluation.start, end: input.evaluation.end },
      strategyEffectiveAt: null,
      firstSignalBar: null,
      firstExecutableBar: null,
      totalEvaluationBars,
      warmupLostBars: totalEvaluationBars, // C-LOSS-NOSIGNAL: no bar could signal
      warmupLostRate: lossRate(totalEvaluationBars, totalEvaluationBars),
      signalEligibleBars: 0,
      executableBars: 0,
      executionLagBars: null,
      indicatorResults: [],
      warnings: graphResult.errors.map(
        (e) => `${e.code} at ${e.path}: ${e.message}`,
      ),
      status: "INVALID_INPUT",
    };
  }

  const graph = graphResult.graph;
  const base = input.series.find((s) => s.id === input.baseSeriesId) as Series;

  // Working-set budget (FIX-T012-R2 N8, FIX-T013 R4-1): the
  // release-aware schedule keeps every validate-legal workload's
  // peak far below the budget, so this only fires for
  // programmatic inputs past the validated envelope. Reject
  // structurally — naming the estimate and the limit — instead
  // of risking a heap abort mid-analysis. The estimator prices
  // hole-dense programmatic inputs at worst-case valid-run
  // fragmentation; the runtime run cap below is the second line
  // of defence on actual runs.
  const workingSet = estimateWorkingSetBytes(input, graph);
  // Two rejection wordings (FIX-T015 F8): the pre-check rejection
  // names an estimate over budget; the runtime-cap rejection
  // names a within-budget estimate whose cumulative created
  // valid-runs (full + stable + effective run lists, counted as
  // created) exceeded the run cap. The cap path must not claim
  // the estimate exceeds the budget when it does not.
  const workingSetRejection = (detail: string, estimateOverBudget: boolean): WarmupReport => {
    const totalEvaluationBars = evaluationBars(input, base).length;
    const mib = (bytes: number): string => (bytes / 1048576).toFixed(1);
    const estimateClause = estimateOverBudget
      ? `estimated peak working set ${workingSet.estimatedBytes} bytes ` +
        `(${mib(workingSet.estimatedBytes)} MiB; ${workingSet.peakValueArrays} live value arrays at peak) ` +
        `exceeds the ${WORKING_SET_BUDGET_BYTES}-byte (${mib(WORKING_SET_BUDGET_BYTES)} MiB) working-set budget`
      : `estimated peak working set ${workingSet.estimatedBytes} bytes ` +
        `(${mib(workingSet.estimatedBytes)} MiB; ${workingSet.peakValueArrays} live value arrays at peak) ` +
        `is within the ${WORKING_SET_BUDGET_BYTES}-byte (${mib(WORKING_SET_BUDGET_BYTES)} MiB) working-set budget, ` +
        `but the runtime valid-run cap was exceeded`;
    return {
      schema: "warmupmap.report/1",
      inputDigest: inputDigest(),
      baseSeriesId: input.baseSeriesId,
      evaluation: { start: input.evaluation.start, end: input.evaluation.end },
      strategyEffectiveAt: null,
      firstSignalBar: null,
      firstExecutableBar: null,
      totalEvaluationBars,
      warmupLostBars: totalEvaluationBars, // C-LOSS-NOSIGNAL: no bar could signal
      warmupLostRate: lossRate(totalEvaluationBars, totalEvaluationBars),
      signalEligibleBars: 0,
      executableBars: 0,
      executionLagBars: null,
      indicatorResults: [],
      warnings: [
        `WORKING_SET_TOO_LARGE at indicators: ${estimateClause}; ${detail} instead of risking a heap abort`,
      ],
      status: "INVALID_INPUT",
    };
  };
  if (workingSet.estimatedBytes > WORKING_SET_BUDGET_BYTES) {
    return workingSetRejection(
      "the analysis was rejected before any indicator computation",
      true,
    );
  }

  // Runtime run cap: the budget left after the value-array and
  // series allowances, priced per valid-run. Actual runs are
  // counted as they are created; exceeding the cap aborts the
  // availability pass structurally (FIX-T013 R4-1).
  const runCap = Math.max(
    0,
    Math.floor(
      (WORKING_SET_BUDGET_BYTES - workingSet.peakValueBytes - workingSet.seriesBytes) /
        RUN_BYTES_PER_RUN,
    ),
  );
  let availability;
  try {
    availability = computeAvailability(input, graph, runCap);
  } catch (e) {
    if (e instanceof WorkingSetTooLargeError) {
      return workingSetRejection(
        `the analysis was aborted after ${e.totalRuns} cumulative created valid-runs ` +
          `(full, stable, and effective run lists counted as created) exceeded the ` +
          `${e.runCap}-run working-set cap`,
        false,
      );
    }
    throw e;
  }
  const evalBars = evaluationBars(input, base);
  const totalEvaluationBars = evalBars.length;

  const warnings: string[] = [];
  const requiredIds = new Set(graph.requiredIndicators);
  const rootBarCountOf = (id: string): number => {
    const entry = graph.byId.get(id) as { rootSeriesId: string };
    const root = input.series.find((s) => s.id === entry.rootSeriesId) as Series;
    return root.bars.length;
  };
  for (const result of availability.results) {
    if (result.status !== "DEFINED") {
      warnings.push(
        insufficientWarning(result, rootBarCountOf(result.id), requiredIds.has(result.id)),
      );
    }
  }
  if (totalEvaluationBars === 0) {
    warnings.push(
      "[EMPTY_EVALUATION_WINDOW] no base bar opens inside the evaluation window; " +
        "all counts are 0 and warmupLostRate is defined as 0.",
    );
  }

  const requiredResults = graph.requiredIndicators.map(
    (id) => (availability.byId.get(id) as { result: IndicatorResult }).result,
  );

  const baseReport = {
    schema: "warmupmap.report/1" as const,
    inputDigest: inputDigest(),
    baseSeriesId: input.baseSeriesId,
    evaluation: { start: input.evaluation.start, end: input.evaluation.end },
    totalEvaluationBars,
    indicatorResults: availability.results,
  };

  if (requiredResults.some((r) => r.status !== "DEFINED" || r.firstUsableAt === null)) {
    return {
      ...baseReport,
      strategyEffectiveAt: null,
      firstSignalBar: null,
      firstExecutableBar: null,
      warmupLostBars: totalEvaluationBars, // C-LOSS-NOSIGNAL
      warmupLostRate: lossRate(totalEvaluationBars, totalEvaluationBars),
      signalEligibleBars: 0,
      executableBars: 0,
      executionLagBars: null,
      warnings,
      status: "INSUFFICIENT_HISTORY",
    };
  }

  const strategyEffectiveAt = Math.max(
    ...requiredResults.map((r) => r.firstUsableAt as number),
  );

  const signalIndex = base.bars.findIndex((b) => b.closeAt >= strategyEffectiveAt);
  if (signalIndex === -1) {
    warnings.push(
      "[NO_SIGNAL_BAR] the Strategy Gate becomes effective after the last base bar closes, " +
        "so no base bar can signal in this data.",
    );
    return {
      ...baseReport,
      strategyEffectiveAt,
      firstSignalBar: null,
      firstExecutableBar: null,
      warmupLostBars: totalEvaluationBars, // C-LOSS-NOSIGNAL
      warmupLostRate: lossRate(totalEvaluationBars, totalEvaluationBars),
      signalEligibleBars: 0,
      executableBars: 0,
      executionLagBars: null,
      warnings,
      status: "NO_EXECUTABLE_BAR", // C-STATUS-NOSIGNAL
    };
  }
  const signalBar = base.bars[signalIndex] as Bar;

  const warmupLostBars = evalBars.filter((b) => b.closeAt < signalBar.closeAt).length;
  const signalEligibleBars = totalEvaluationBars - warmupLostBars;

  const execIndex = base.bars.findIndex((b) => b.openAt >= signalBar.closeAt);
  if (execIndex === -1) {
    warnings.push(
      `[NO_EXECUTABLE_BAR] signal bar ${signalIndex} is the last base bar that can signal, ` +
        "and no base bar opens at or after its close, so nothing can execute.",
    );
    return {
      ...baseReport,
      strategyEffectiveAt,
      firstSignalBar: { index: signalIndex, closeAt: signalBar.closeAt },
      firstExecutableBar: null,
      warmupLostBars,
      warmupLostRate: lossRate(warmupLostBars, totalEvaluationBars),
      signalEligibleBars,
      executableBars: 0,
      executionLagBars: null,
      warnings,
      status: "NO_EXECUTABLE_BAR",
    };
  }
  const execBar = base.bars[execIndex] as Bar;
  const executableBars = evalBars.filter((b) => b.openAt >= execBar.openAt).length;

  if (execBar.openAt >= input.evaluation.end) {
    warnings.push(
      `[EXECUTABLE_OUTSIDE_WINDOW] the first executable bar (index ${execIndex}) opens at or after ` +
        "the evaluation window end, so no evaluation bar is executable even though the series can execute.",
    );
  }

  return {
    ...baseReport,
    strategyEffectiveAt,
    firstSignalBar: { index: signalIndex, closeAt: signalBar.closeAt },
    firstExecutableBar: { index: execIndex, openAt: execBar.openAt },
    warmupLostBars,
    warmupLostRate: lossRate(warmupLostBars, totalEvaluationBars),
    signalEligibleBars,
    executableBars,
    executionLagBars: execIndex - signalIndex,
    warnings,
    status: "READY",
  };
}
