// WarmupMap core type contract (P051-T002).
//
// Two representations of the same input exist, with one explicit conversion
// boundary (see validate.ts `validateInput`):
//
//   RawWarmupInput  -- JSON exchange format `warmupmap.spec/1`.
//                      All times are ISO-8601 strings WITH a timezone
//                      (PROJECT_BOOK section 7.1). `availableAt` may be
//                      omitted and then defaults to `closeAt`
//                      (PROJECT_BOOK section 6.1).
//   WarmupInput     -- parsed core format. All times are UTC epoch
//                      milliseconds (integers). Core code never mixes
//                      string times, local time, or Date default timezones
//                      (IMPLEMENTATION_PLAN section 4.1).
//
// Indicator timeframe derivation rule: an indicator node's timeframe is the
// timeframe of the root series reached by following `input` links until a
// `field` input is found. Indicator-to-indicator edges are therefore
// same-timeframe by construction; a raw indicator object may redundantly
// declare `timeframe`, and validation rejects it when it differs from the
// derived timeframe (cross-timeframe edge, PROJECT_BOOK section 6.4).

export type IndicatorKind = "SMA" | "EMA" | "RSI_WILDER";

export type StabilityPolicy = "FORMULA_ONLY" | "USER_DECLARED_MIN_HISTORY";

// ---------------------------------------------------------------------------
// Parsed core types (epoch milliseconds). Shapes follow IMPLEMENTATION_PLAN
// section 4.1 verbatim, plus the PROJECT_BOOK section 6.3/7.3 additions
// noted on IndicatorResult.
// ---------------------------------------------------------------------------

export type Bar = {
  openAt: number; // UTC epoch ms
  closeAt: number; // UTC epoch ms, bar interval is [openAt, closeAt)
  availableAt: number; // UTC epoch ms, >= closeAt
  close: number;
};

export type Series = {
  id: string;
  timeframe: string; // label only; never infer calendar from this
  bars: Bar[];
};

export type IndicatorInput =
  | { type: "field"; seriesId: string; field: "close" }
  | { type: "indicator"; nodeId: string };

export type IndicatorNode = {
  id: string;
  kind: IndicatorKind;
  input: IndicatorInput;
  period: number;
  minHistoryBars?: number;
};

export type WarmupInput = {
  schema: "warmupmap.spec/1";
  baseSeriesId: string;
  evaluation: { start: number; end: number }; // UTC epoch ms, [start, end)
  series: Series[];
  indicators: IndicatorNode[];
  strategy: {
    requiredIndicators: string[];
    signalTiming: "bar_close";
    executionTiming: "next_bar_open";
  };
};

// ---------------------------------------------------------------------------
// Raw JSON exchange types (ISO-8601 strings). The raw indicator input uses
// the PROJECT_BOOK section 7.1 shape: { seriesId, field } for a series field
// or { nodeId } for an upstream indicator; the parser normalizes it into the
// discriminated IndicatorInput above.
// ---------------------------------------------------------------------------

export type RawBar = {
  openAt: string;
  closeAt: string;
  availableAt?: string; // defaults to closeAt when omitted
  close: number;
};

export type RawSeries = {
  id: string;
  timeframe: string;
  bars: RawBar[];
};

export type RawIndicatorInput =
  | { seriesId: string; field: "close" }
  | { nodeId: string };

export type RawIndicatorNode = {
  id: string;
  kind: IndicatorKind;
  input: RawIndicatorInput;
  period: number;
  minHistoryBars?: number;
  timeframe?: string; // redundant declaration; must equal derived timeframe
};

export type RawWarmupInput = {
  schema: "warmupmap.spec/1";
  baseSeriesId: string;
  evaluation: { start: string; end: string };
  series: RawSeries[];
  indicators: RawIndicatorNode[];
  strategy: {
    requiredIndicators: string[];
    signalTiming: "bar_close";
    executionTiming: "next_bar_open";
  };
};

// ---------------------------------------------------------------------------
// Core output (IMPLEMENTATION_PLAN section 4.2; PROJECT_BOOK section 7.3).
// Times are epoch milliseconds inside the core; report export (T007)
// serializes them as UTC ISO-8601 strings.
// ---------------------------------------------------------------------------

export type IndicatorResultStatus = "DEFINED" | "INSUFFICIENT_HISTORY";

export type IndicatorResult = {
  id: string;
  kind: IndicatorKind;
  timeframe: string;
  period: number;
  firstDefinedAt: number | null; // epoch ms: max availableAt over the root bars the first defined value consumes, depStart(firstDefinedIndex)..firstDefinedIndex (ADR-002 consumption-window max; the window at first definition is the full prefix 0..firstDefinedIndex, and on non-decreasing availableAt this equals that bar's availableAt)
  firstUsableAt: number | null; // epoch ms: max availableAt over the root bars the usable value consumes, depStart(usableIndex)..usableIndex (ADR-002 consumption-window max)
  firstDefinedIndex: number | null; // index within the indicator's own timeframe series
  usableIndex: number | null;
  requiredHistoryBars: number; // root-coordinate requirement: max(closed-form firstDefinedIndex+1 through the chain, declared minHistoryBars); equals usableIndex+1 when DEFINED (C-REQHIST)
  stabilityPolicy: StabilityPolicy;
  status: IndicatorResultStatus;
};

export type WarmupReport = {
  schema: "warmupmap.report/1";
  inputDigest: string;
  baseSeriesId: string; // section 7.3 report field, carried on the report itself (FIX-T012-R N6)
  evaluation: { start: number; end: number }; // UTC epoch ms [start, end), section 7.3 (FIX-T012-R N6)
  strategyEffectiveAt: number | null;
  firstSignalBar: { index: number; closeAt: number } | null;
  firstExecutableBar: { index: number; openAt: number } | null;
  totalEvaluationBars: number;
  warmupLostBars: number;
  warmupLostRate: number;
  signalEligibleBars: number;
  executableBars: number;
  executionLagBars: number | null;
  indicatorResults: IndicatorResult[];
  warnings: string[];
  status: "READY" | "INSUFFICIENT_HISTORY" | "NO_EXECUTABLE_BAR" | "INVALID_INPUT";
};

// ---------------------------------------------------------------------------
// Validation result (PROJECT_BOOK section 7.2: validateInput -> ValidationResult)
// ---------------------------------------------------------------------------

export type ValidationError = {
  code: string;
  path: string; // JSON-pointer-style location, e.g. "series[1].bars[3].closeAt"
  message: string;
};

export type ValidationResult = {
  ok: boolean;
  errors: ValidationError[];
  input?: WarmupInput; // parsed core input; present only when ok is true
};
