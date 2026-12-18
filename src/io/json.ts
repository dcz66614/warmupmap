// JSON import/export for WarmupMap (P051-T007).
//
// Boundary rules (PROJECT_BOOK sections 7.1-7.3; IMPLEMENTATION_PLAN
// section 6 task card T007):
//
//   - `parseInputJson(text)` is the only JSON entry point. Text over
//     the 128 MiB import cap is rejected with INPUT_TOO_LARGE before
//     any parsing (FIX-T012-5, validate.ts importTextSizeError). A
//     JSON.parse failure returns a structured INVALID_JSON error; a
//     parsed value goes through core `validateInput` unchanged, so
//     every schema
//     rule (unknown fields, missing timezones, cycles, limits, ...)
//     keeps exactly one implementation and its error codes/paths are
//     passed through verbatim. This layer adds no validation of its
//     own and never guesses: no timezone inference, no field repair.
//   - `exportInput(input)` serializes a parsed core input back to the
//     raw `warmupmap.spec/1` exchange shape with a fixed key order and
//     UTC ISO-8601 timestamps. Round-trip contract: for every valid
//     input x, parseInputJson(exportInput(x)) succeeds, its parsed
//     input deep-equals x, and computeInputDigest agrees on both
//     sides (the digest is defined over the parsed form, report.ts).
//     `availableAt` is always emitted explicitly, so a delayed
//     availability survives the round trip even though the raw format
//     would allow omitting it when it equals closeAt.
//   - `exportReport(report)` serializes a WarmupReport as
//     `warmupmap.report/1` JSON (section 7.3): timestamps become UTC
//     ISO-8601 strings, bar indices stay 0-based integers, counts stay
//     integers, warmupLostRate stays a raw fraction (percent
//     formatting is a display concern). Key order is fixed by
//     construction, so exporting the same report twice is
//     byte-identical. The report itself carries the section 7.3
//     fields `baseSeriesId` and `evaluation` (FIX-T012-R N6), so the
//     documented single-argument call emits every required field
//     with its real value.
//   - `-0` closes normalize to `0` on export (FIX-T012-R P3-1): the
//     exchange format has one zero spelling in this implementation,
//     the numeric value is unchanged, and the input digest (defined
//     over JSON.stringify numbers, where -0 already serializes as
//     0) is unaffected.
//
// Pure and deterministic: no clock, no randomness, no I/O, no network.

import type {
  IndicatorResult,
  RawWarmupInput,
  ValidationError,
  WarmupInput,
  WarmupReport,
} from "../core/types";
import { importTextSizeError, validateInput } from "../core/validate";

/** Result of parsing a `warmupmap.spec/1` JSON document. */
export type ParseInputResult = {
  ok: boolean;
  /** Parsed core input; present only when ok is true. */
  input?: WarmupInput;
  errors: ValidationError[];
};

/**
 * Structured error thrown by isoFromMs for instants that cannot
 * be represented in the exchange format: UTC year outside
 * 0000-9999 (FIX-T012-R N4, code YEAR_OUT_OF_RANGE), non-finite
 * or out-of-Date-range epoch values, and non-integer epoch
 * milliseconds (FIX-T015 F6, code INVALID_TIME — a fractional
 * epoch would otherwise be silently truncated by Date, making
 * the Worker round-trip disagree with direct analysis). Carries
 * the same codes validateInput reports, so pipeline boundaries
 * can convert it into a ValidationError without string matching.
 * This replaces the bare RangeError Date throws for invalid
 * instants (getUTCFullYear() is NaN there, which slipped past
 * the year comparisons into toISOString()).
 */
export class IsoOutOfRangeError extends Error {
  readonly code: string;
  constructor(ms: number, code = "YEAR_OUT_OF_RANGE") {
    super(
      code === "INVALID_TIME"
        ? `epoch ms ${ms} is not a finite integer millisecond instant and cannot be ` +
            `represented in the warmupmap.spec/1 exchange format`
        : `epoch ms ${ms} resolves to a UTC year outside 0000-9999 and cannot be ` +
            `represented in the warmupmap.spec/1 four-digit-year format`,
    );
    this.name = "IsoOutOfRangeError";
    this.code = code;
  }
}

/**
 * Format epoch milliseconds as a UTC ISO-8601 string. Whole-second
 * instants omit the fractional part ("2026-01-05T09:30:00Z");
 * sub-second instants keep millisecond precision. Both spellings are
 * accepted by validateInput's time rule, so the format round-trips.
 * Instants with UTC year outside 0000-9999 throw IsoOutOfRangeError
 * instead of emitting a signed extended year the parser rejects
 * (FIX-T012-R N4); validateInput rejects such instants upstream, so
 * this only fires for programmatic inputs.
 */
export function isoFromMs(ms: number): string {
  // FIX-T015 F6: reject non-integer / non-finite epochs
  // structurally (Date would silently truncate fractions), and
  // guard the NaN year of an invalid Date (epoch magnitude past
  // the ±8.64e15 Date range) before it can reach toISOString()
  // and throw a bare RangeError.
  if (!Number.isInteger(ms)) {
    throw new IsoOutOfRangeError(ms, "INVALID_TIME");
  }
  const year = new Date(ms).getUTCFullYear();
  if (Number.isNaN(year) || year < 0 || year > 9999) {
    throw new IsoOutOfRangeError(ms);
  }
  return new Date(ms).toISOString().replace(/\.000Z$/, "Z");
}

function isoOrNull(ms: number | null): string | null {
  return ms === null ? null : isoFromMs(ms);
}

/**
 * Parse a `warmupmap.spec/1` JSON document into a validated core
 * input. Oversized text yields one INPUT_TOO_LARGE error before
 * parsing (FIX-T012-5); JSON syntax errors yield one INVALID_JSON
 * error; schema errors are validateInput's errors verbatim
 * (UNSUPPORTED_FIELD for unknown fields, MISSING_TIMEZONE for
 * timezone-less times, ...).
 */
export function parseInputJson(text: string): ParseInputResult {
  const sizeError = importTextSizeError(text);
  if (sizeError !== null) return { ok: false, errors: [sizeError] };
  // A leading UTF-8 BOM (common in Windows-editor output) is
  // stripped before parsing (FIX-T012-R2 R3-P3-6); JSON.parse
  // rejects it, and the BOM carries no document content.
  const jsonText = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      errors: [
        {
          code: "INVALID_JSON",
          path: "",
          message: `input is not valid JSON: ${detail}`,
        },
      ],
    };
  }
  const result = validateInput(parsed);
  return result.ok
    ? { ok: true, input: result.input, errors: [] }
    : { ok: false, errors: result.errors };
}

/**
 * Convert a parsed core input to the raw `warmupmap.spec/1` exchange
 * shape (ISO-8601 strings, PROJECT_BOOK 7.1 indicator input shape).
 * Key order is fixed here, field by field, so serialization is
 * deterministic regardless of how the input object was constructed.
 */
export function inputToRaw(input: WarmupInput): RawWarmupInput {
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: input.baseSeriesId,
    evaluation: {
      start: isoFromMs(input.evaluation.start),
      end: isoFromMs(input.evaluation.end),
    },
    series: input.series.map((s) => ({
      id: s.id,
      timeframe: s.timeframe,
      bars: s.bars.map((b) => ({
        openAt: isoFromMs(b.openAt),
        closeAt: isoFromMs(b.closeAt),
        availableAt: isoFromMs(b.availableAt),
        // -0 normalizes to 0 on export (FIX-T012-R P3-1).
        close: b.close === 0 ? 0 : b.close,
      })),
    })),
    indicators: input.indicators.map((n) => ({
      id: n.id,
      kind: n.kind,
      input:
        n.input.type === "field"
          ? { seriesId: n.input.seriesId, field: "close" as const }
          : { nodeId: n.input.nodeId },
      period: n.period,
      ...(n.minHistoryBars !== undefined
        ? { minHistoryBars: n.minHistoryBars }
        : {}),
    })),
    strategy: {
      requiredIndicators: [...input.strategy.requiredIndicators],
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

/**
 * Serialize a parsed core input as `warmupmap.spec/1` JSON text
 * (2-space indent, trailing newline). Deterministic: the same input
 * always exports byte-identical text, and re-exporting a re-parsed
 * export is a fixed point.
 */
export function exportInput(input: WarmupInput): string {
  return `${JSON.stringify(inputToRaw(input), null, 2)}\n`;
}

/** One indicator row of the exported `warmupmap.report/1` document. */
export type ExportedIndicatorResult = {
  id: string;
  kind: IndicatorResult["kind"];
  timeframe: string;
  period: number;
  firstDefinedAt: string | null;
  firstUsableAt: string | null;
  firstDefinedIndex: number | null;
  usableIndex: number | null;
  requiredHistoryBars: number;
  stabilityPolicy: IndicatorResult["stabilityPolicy"];
  status: IndicatorResult["status"];
};

/**
 * The exported `warmupmap.report/1` document shape (PROJECT_BOOK
 * 7.3). All timestamps are UTC ISO-8601 strings; `baseSeriesId` and
 * `evaluation` always carry the report's real values
 * (FIX-T012-R N6).
 */
export type ExportedReport = {
  schema: "warmupmap.report/1";
  inputDigest: string;
  baseSeriesId: string;
  evaluation: { start: string; end: string };
  indicatorResults: ExportedIndicatorResult[];
  strategyEffectiveAt: string | null;
  firstSignalBar: { index: number; closeAt: string } | null;
  firstExecutableBar: { index: number; openAt: string } | null;
  totalEvaluationBars: number;
  warmupLostBars: number;
  warmupLostRate: number;
  signalEligibleBars: number;
  executableBars: number;
  executionLagBars: number | null;
  warnings: string[];
  status: WarmupReport["status"];
};

/**
 * Build the exported report object (fixed key order). Exported for
 * consumers that need the object form (e.g. the UI preview); the
 * JSON text form is exportReport.
 */
export function reportToExportObject(report: WarmupReport): ExportedReport {
  return {
    schema: "warmupmap.report/1",
    inputDigest: report.inputDigest,
    baseSeriesId: report.baseSeriesId,
    evaluation: {
      start: isoFromMs(report.evaluation.start),
      end: isoFromMs(report.evaluation.end),
    },
    indicatorResults: report.indicatorResults.map((r) => ({
      id: r.id,
      kind: r.kind,
      timeframe: r.timeframe,
      period: r.period,
      firstDefinedAt: isoOrNull(r.firstDefinedAt),
      firstUsableAt: isoOrNull(r.firstUsableAt),
      firstDefinedIndex: r.firstDefinedIndex,
      usableIndex: r.usableIndex,
      requiredHistoryBars: r.requiredHistoryBars,
      stabilityPolicy: r.stabilityPolicy,
      status: r.status,
    })),
    strategyEffectiveAt: isoOrNull(report.strategyEffectiveAt),
    firstSignalBar:
      report.firstSignalBar === null
        ? null
        : {
            index: report.firstSignalBar.index,
            closeAt: isoFromMs(report.firstSignalBar.closeAt),
          },
    firstExecutableBar:
      report.firstExecutableBar === null
        ? null
        : {
            index: report.firstExecutableBar.index,
            openAt: isoFromMs(report.firstExecutableBar.openAt),
          },
    totalEvaluationBars: report.totalEvaluationBars,
    warmupLostBars: report.warmupLostBars,
    warmupLostRate: report.warmupLostRate,
    signalEligibleBars: report.signalEligibleBars,
    executableBars: report.executableBars,
    executionLagBars: report.executionLagBars,
    warnings: [...report.warnings],
    status: report.status,
  };
}

/**
 * Serialize a WarmupReport as `warmupmap.report/1` JSON text
 * (2-space indent, trailing newline). Deterministic: the same
 * report always exports byte-identical text, and the section 7.3
 * fields `baseSeriesId` and `evaluation` carry their real values
 * from the report itself (FIX-T012-R N6).
 */
export function exportReport(report: WarmupReport): string {
  return `${JSON.stringify(reportToExportObject(report), null, 2)}\n`;
}
