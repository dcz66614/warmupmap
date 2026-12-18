// Worker message protocol for WarmupMap analysis (P051-T008).
//
// Contract (PROJECT_BOOK sections 4.3, 7.2, 9.1; IMPLEMENTATION_PLAN
// section 6 task card T008):
//
//   App  --{ type: "analyze", requestId, input }-->  Worker
//   App  <--{ type: "progress", requestId, stage }-- Worker
//   App  <--{ type: "result", requestId, report }--- Worker
//   App  <--{ type: "error", requestId, errors }---- Worker
//
// `input` is a parsed WarmupInput (epoch-millisecond core form). The
// analysis pipeline (`executeAnalysis`) re-validates it through the
// single validation boundary — inputToRaw -> validateInput — before
// calling analyzeWarmup, so the worker never analyzes data that the
// JSON import path would have rejected, and validation failures come
// back as structured { code, path, message } errors instead of a
// thrown exception. Graph-structural failures that survive
// validation are not protocol errors: analyzeWarmup reports them as
// a WarmupReport with status INVALID_INPUT (see analyze.ts).
//
// `executeAnalysis` is shared verbatim by the Dedicated Worker
// (warmup.worker.ts) and by the App's main-thread fallback, so both
// routes produce identical reports for identical inputs. The
// fallback is used only when no worker can run (see App.tsx); the UI
// labels every fallback result as such.
//
// Pure and deterministic: no clock, no randomness, no I/O, no
// network. WarmupInput and WarmupReport are plain structured-clone
// data, so they cross the worker boundary unchanged.

import { analyzeWarmup } from "../core/analyze";
import type {
  ValidationError,
  WarmupInput,
  WarmupReport,
} from "../core/types";
import { validateInput } from "../core/validate";
import { inputToRaw, IsoOutOfRangeError } from "../io/json";

/** Analysis request: one parsed input, identified by requestId. */
export type AnalyzeRequest = {
  type: "analyze";
  requestId: number;
  input: WarmupInput;
};

/** Pipeline stages reported while an analysis runs (PROJECT_BOOK 4.3). */
export type AnalyzeStage = "validating" | "analyzing";

/** Progress notification for an in-flight request. */
export type AnalyzeProgress = {
  type: "progress";
  requestId: number;
  stage: AnalyzeStage;
};

/** Successful analysis: the warmupmap.report/1 core report. */
export type AnalyzeResult = {
  type: "result";
  requestId: number;
  report: WarmupReport;
};

/**
 * Failed analysis: validation errors (code/path/message) or a
 * WORKER_EXCEPTION entry when the pipeline itself threw. The App
 * renders these verbatim; it never invents a report for them.
 */
export type AnalyzeError = {
  type: "error";
  requestId: number;
  errors: ValidationError[];
};

/** Every message the worker can send back to the App. */
export type WorkerResponse = AnalyzeProgress | AnalyzeResult | AnalyzeError;

/** Outcome of the shared validate-then-analyze pipeline. */
export type AnalysisOutcome =
  | { ok: true; report: WarmupReport }
  | { ok: false; errors: ValidationError[] };

/** Yield to the event loop so queued UI work (e.g. Cancel) can run. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function cancelledOutcome(): AnalysisOutcome {
  return {
    ok: false,
    errors: [
      {
        code: "CANCELLED",
        path: "",
        message: "analysis cancelled between pipeline stages",
      },
    ],
  };
}

/**
 * Run validateInput + analyzeWarmup for one parsed input, staged
 * asynchronously (FIX-T012-R N9): validate -> yield -> analyze ->
 * yield. The yields let a main-thread fallback service a Cancel
 * click between stages instead of occupying the event loop for
 * the whole pipeline; `shouldCancel`, when provided, is consulted
 * after each yield and a true result aborts with a structured
 * CANCELLED error (the analyze stage never starts, or its result
 * is discarded). In the Worker the same staging is harmless.
 *
 * Validation goes through the raw exchange shape (inputToRaw ->
 * validateInput) so there is exactly one validation implementation;
 * the T007 round-trip contract guarantees a valid parsed input
 * re-validates to a deep-equal parse with the same inputDigest, so
 * the report is identical to analyzing the caller's object directly.
 * `onStage` fires before each step so callers can show progress.
 * A programmatic input whose instants fall outside the
 * representable year range surfaces as a structured
 * YEAR_OUT_OF_RANGE error (FIX-T012-R N4), and a non-finite or
 * fractional epoch as INVALID_TIME (FIX-T015 F6) — never a throw.
 */
export async function executeAnalysis(
  input: WarmupInput,
  onStage?: (stage: AnalyzeStage) => void,
  shouldCancel?: () => boolean,
): Promise<AnalysisOutcome> {
  onStage?.("validating");
  let raw: ReturnType<typeof inputToRaw> | null = null;
  try {
    raw = inputToRaw(input);
  } catch (e) {
    if (e instanceof IsoOutOfRangeError) {
      return {
        ok: false,
        errors: [{ code: e.code, path: "", message: e.message }],
      };
    }
    throw e;
  }
  const validation = validateInput(raw);
  // Release the raw exchange copy before analysis (FIX-T015 F3):
  // at the 500,000-bar maximum the raw form (a bar object plus
  // three ISO strings per bar) is the pipeline's largest
  // transient, and holding it across analyzeWarmup — on top of
  // the caller's input and the parsed copy — is what pushed the
  // Worker path over a 512 MiB heap. Dropping the reference lets
  // the collector reclaim it while the analysis runs.
  raw = null;
  await yieldToEventLoop();
  if (shouldCancel?.()) return cancelledOutcome();
  if (!validation.ok || validation.input === undefined) {
    return { ok: false, errors: validation.errors };
  }
  onStage?.("analyzing");
  const report = analyzeWarmup(validation.input);
  await yieldToEventLoop();
  if (shouldCancel?.()) return cancelledOutcome();
  return { ok: true, report };
}

/** Type guard for messages arriving at the worker. */
export function isAnalyzeRequest(value: unknown): value is AnalyzeRequest {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.type === "analyze" &&
    typeof v.requestId === "number" &&
    typeof v.input === "object" &&
    v.input !== null
  );
}
