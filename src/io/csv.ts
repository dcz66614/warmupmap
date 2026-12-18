// CSV import/export for WarmupMap (P051-T007).
//
// Format (PROJECT_BOOK section 7.1): one CSV file per timeframe
// series. The user explicitly supplies the series id and timeframe
// label at import time; nothing about the file's meaning is inferred
// (no timezone guessing, no column-name guessing, no unit guessing).
//
// Columns (header row, exact lowercase names, any order):
//   required: open_at, close_at, available_at, close
//   optional: open, high, low, volume
// Optional columns are accepted and validated as numbers, then
// IGNORED: the core consumes only `close` (v1 indicators read the
// close field only). An unknown column is an error
// (CSV_UNKNOWN_COLUMN), never silently dropped, so a misspelled
// header cannot masquerade as data.
//
// Cell rules:
//   - Times are passed to core validation as written. They must be
//     ISO-8601 WITH a timezone; a timezone-less time fails with
//     validateInput's MISSING_TIMEZONE, an impossible calendar date
//     with INVALID_TIME. There is exactly one time rule in the
//     codebase (validate.ts); this module never parses times itself.
//   - An empty available_at cell means "omitted" and defaults to
//     close_at, mirroring the JSON contract (PROJECT_BOOK 6.1). The
//     column itself is required.
//   - Numbers are strict: an optional sign, digits with an optional
//     fraction/exponent. Empty close, "NaN", "Infinity", thousands
//     separators, and any non-numeric text fail with
//     CSV_INVALID_NUMBER at the offending line. An empty cell in an
//     optional numeric column is allowed (the value is ignored
//     anyway); a non-empty non-numeric cell still fails, which
//     catches column misalignment instead of hiding it.
//
// Validation architecture: parseSeriesCsv checks CSV structure
// (header, cell counts, number syntax), builds a RawSeries, then
// runs the series through validateInput inside a minimal probe
// input (the series as base, one SMA1 probe indicator, evaluation
// spanning the first open to the last close). Every semantic rule —
// time format and timezone, openAt < closeAt, availableAt >=
// closeAt, strictly increasing non-overlapping bars, bar-count
// limits — is therefore enforced by the same code path as JSON
// import, with the same error codes. Probe errors are remapped to
// CSV line numbers: path "line N", message prefixed with the line
// and naming the original validate path. The returned core Series
// is the probe's parsed series, so epoch-millisecond conversion also
// happens exactly once, inside validateInput.
//
// Assembly (buildInputFromCsv): the UI (T008/T009) collects one CSV
// text per series plus its seriesId/timeframe labels, and keeps the
// indicator/strategy/evaluation declarations in the JSON shapes of
// section 7.1 (RawIndicatorNode etc.). buildInputFromCsv parses each
// CSV, assembles a RawWarmupInput, and runs validateInput once over
// the whole document; on success the parsed WarmupInput goes to the
// worker's analyzeWarmup exactly like a JSON import.
//
// Exports: exportSeriesCsv writes a core series back to the import
// format (round-trips through parseSeriesCsv). exportReportCsv is
// an ADDITIONAL tabular export of report.indicatorResults; the
// authoritative report format remains the warmupmap.report/1 JSON
// of section 7.3 (src/io/json.ts).
//
// Lexical scope: RFC-4180-style quoting within a line is supported
// (quoted commas, "" escapes); a quoted field spanning multiple
// physical lines is rejected (CSV_PARSE) because every field in
// this format is a timestamp or a number and line numbers must stay
// exact for error reporting. A UTF-8 BOM and CRLF line endings are
// accepted. Blank lines are skipped; reported line numbers are
// always physical (header = line 1 when it is the first line).
//
// Size guard (FIX-T012-5): text over the 128 MiB import cap is
// rejected with INPUT_TOO_LARGE before line splitting, exactly as
// on the JSON path (validate.ts importTextSizeError).
//
// Pure and deterministic: no clock, no randomness, no I/O, no network.

import type {
  RawBar,
  RawIndicatorNode,
  RawSeries,
  RawWarmupInput,
  Series,
  ValidationError,
  WarmupInput,
  WarmupReport,
} from "../core/types";
import { importTextSizeError, validateInput } from "../core/validate";
import { isoFromMs } from "./json";

const REQUIRED_COLUMNS = ["open_at", "close_at", "available_at", "close"] as const;
const OPTIONAL_COLUMNS = ["open", "high", "low", "volume"] as const;
const KNOWN_COLUMNS: readonly string[] = [...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS];

// Strict decimal number: sign?, digits with optional fraction, or a
// bare fraction; optional exponent. Rejects "", "NaN", "Infinity",
// hex, thousands separators, and trailing junk that Number() would
// otherwise swallow or misread.
const NUMBER_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

export type ParseSeriesCsvResult = {
  ok: boolean;
  /** Parsed core series (epoch ms); present only when ok is true. */
  series?: Series;
  /** Raw series as written in the file; present only when ok is true. */
  rawSeries?: RawSeries;
  errors: ValidationError[];
};

export type BuildInputFromCsvResult = {
  ok: boolean;
  /** Parsed core input; present only when ok is true. */
  input?: WarmupInput;
  errors: ValidationError[];
};

/** One CSV file's contribution to a multi-series input. */
export type CsvSeriesPart = {
  text: string;
  seriesId: string;
  timeframe: string;
};

/**
 * Everything needed to assemble a WarmupInput from CSV series files
 * plus JSON-shaped declarations (the T008/T009 UI combination):
 * series come from CSV, indicators/strategy/evaluation keep the
 * section 7.1 JSON shapes.
 */
export type CsvInputParts = {
  series: CsvSeriesPart[];
  baseSeriesId: string;
  evaluation: { start: string; end: string };
  indicators: RawIndicatorNode[];
  strategy: RawWarmupInput["strategy"];
};

function csvError(code: string, line: number, message: string): ValidationError {
  return { code, path: `line ${line}`, message: `line ${line}: ${message}` };
}

type SplitLine = { ok: true; cells: string[] } | { ok: false; message: string };

/** Split one physical CSV line, honoring in-line quoted fields. */
function splitCsvLine(line: string): SplitLine {
  const cells: string[] = [];
  let i = 0;
  for (;;) {
    let cell = "";
    // Skip leading spaces before deciding quoted vs unquoted.
    let j = i;
    while (j < line.length && line[j] === " ") j += 1;
    if (line[j] === '"') {
      j += 1;
      let closed = false;
      while (j < line.length) {
        const ch = line[j] as string;
        if (ch === '"') {
          if (line[j + 1] === '"') {
            cell += '"';
            j += 2;
          } else {
            closed = true;
            j += 1;
            break;
          }
        } else {
          cell += ch;
          j += 1;
        }
      }
      if (!closed) {
        return { ok: false, message: "unterminated quoted field (multi-line quoted fields are not supported)" };
      }
      while (j < line.length && line[j] === " ") j += 1;
      if (j < line.length && line[j] !== ",") {
        return { ok: false, message: `unexpected character "${line[j]}" after quoted field` };
      }
      i = j;
    } else {
      while (i < line.length && line[i] !== ",") {
        cell += line[i];
        i += 1;
      }
      cell = cell.trim();
    }
    cells.push(cell);
    if (i >= line.length) break;
    i += 1; // consume the comma
    if (i >= line.length) {
      cells.push("");
      break;
    }
  }
  return { ok: true, cells };
}

type PhysicalLine = { lineNo: number; text: string };

function physicalLines(text: string): PhysicalLine[] {
  const withoutBom = text.startsWith("\uFEFF") ? text.slice(1) : text;
  return withoutBom
    .split("\n")
    .map((raw, idx) => ({ lineNo: idx + 1, text: raw.endsWith("\r") ? raw.slice(0, -1) : raw }))
    .filter((l) => l.text.trim() !== "");
}

/** Parse a strict CSV number cell; null when the text is not one. */
function parseStrictNumber(text: string): number | null {
  if (!NUMBER_RE.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/**
 * Parse one timeframe's CSV text into a validated core series.
 * `seriesId` and `timeframe` are the user-supplied labels for this
 * file (PROJECT_BOOK 7.1); they are never inferred from content.
 * Oversized text yields one INPUT_TOO_LARGE error before any line
 * splitting (FIX-T012-5).
 */
export function parseSeriesCsv(
  text: string,
  options: { seriesId: string; timeframe: string },
): ParseSeriesCsvResult {
  const sizeError = importTextSizeError(text);
  if (sizeError !== null) return { ok: false, errors: [sizeError] };
  const errors: ValidationError[] = [];
  const { seriesId, timeframe } = options;
  if (typeof seriesId !== "string" || seriesId.length === 0) {
    errors.push({ code: "INVALID_ARGUMENT", path: "seriesId", message: "seriesId must be a non-empty string" });
  }
  if (typeof timeframe !== "string" || timeframe.length === 0) {
    errors.push({ code: "INVALID_ARGUMENT", path: "timeframe", message: "timeframe must be a non-empty string label" });
  }
  if (errors.length > 0) return { ok: false, errors };

  const lines = physicalLines(text);
  const headerLine = lines[0];
  if (headerLine === undefined) {
    return { ok: false, errors: [csvError("CSV_EMPTY", 1, "CSV text is empty; a header row is required")] };
  }

  const headerSplit = splitCsvLine(headerLine.text);
  if (!headerSplit.ok) {
    return { ok: false, errors: [csvError("CSV_PARSE", headerLine.lineNo, headerSplit.message)] };
  }
  const columns = headerSplit.cells;
  const columnIndex = new Map<string, number>();
  columns.forEach((name, idx) => {
    if (!KNOWN_COLUMNS.includes(name)) {
      errors.push(
        csvError(
          "CSV_UNKNOWN_COLUMN",
          headerLine.lineNo,
          `unknown column "${name}"; supported columns are ${KNOWN_COLUMNS.join(", ")} (unknown columns are rejected, never silently dropped)`,
        ),
      );
    } else if (columnIndex.has(name)) {
      errors.push(csvError("CSV_DUPLICATE_COLUMN", headerLine.lineNo, `column "${name}" appears more than once`));
    } else {
      columnIndex.set(name, idx);
    }
  });
  for (const required of REQUIRED_COLUMNS) {
    if (!columnIndex.has(required)) {
      errors.push(csvError("CSV_MISSING_COLUMN", headerLine.lineNo, `required column "${required}" is missing`));
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const dataLines = lines.slice(1);
  if (dataLines.length === 0) {
    return {
      ok: false,
      errors: [csvError("CSV_EMPTY", headerLine.lineNo, "CSV has a header but no data rows; a series needs at least one bar")],
    };
  }

  const col = (name: string): number => columnIndex.get(name) as number;
  const rawBars: RawBar[] = [];
  const barLineNos: number[] = [];

  for (const { lineNo, text: lineText } of dataLines) {
    const split = splitCsvLine(lineText);
    if (!split.ok) {
      errors.push(csvError("CSV_PARSE", lineNo, split.message));
      continue;
    }
    const cells = split.cells;
    if (cells.length !== columns.length) {
      errors.push(
        csvError("CSV_CELL_COUNT", lineNo, `expected ${columns.length} cells (one per header column), got ${cells.length}`),
      );
      continue;
    }
    const cell = (name: string): string => cells[col(name)] as string;

    const closeText = cell("close");
    const close = parseStrictNumber(closeText);
    if (close === null) {
      errors.push(
        csvError(
          "CSV_INVALID_NUMBER",
          lineNo,
          closeText === ""
            ? 'column "close" is empty; a finite number is required'
            : `column "close" value "${closeText}" is not a finite number`,
        ),
      );
    }
    for (const optional of OPTIONAL_COLUMNS) {
      if (!columnIndex.has(optional)) continue;
      const valueText = cell(optional);
      if (valueText !== "" && parseStrictNumber(valueText) === null) {
        errors.push(
          csvError("CSV_INVALID_NUMBER", lineNo, `column "${optional}" value "${valueText}" is not a finite number`),
        );
      }
    }
    if (close === null) continue;

    const availableText = cell("available_at");
    rawBars.push({
      openAt: cell("open_at"),
      closeAt: cell("close_at"),
      // Empty available_at = omitted, defaults to closeAt (6.1).
      ...(availableText !== "" ? { availableAt: availableText } : {}),
      close,
    });
    barLineNos.push(lineNo);
  }
  if (errors.length > 0) return { ok: false, errors };

  const rawSeries: RawSeries = { id: seriesId, timeframe, bars: rawBars };

  // Semantic validation via validateInput on a minimal probe input,
  // so CSV and JSON share every time/bar rule and error code.
  let probeId = "__csv_probe__";
  while (probeId === seriesId) probeId += "_";
  const firstBar = rawBars[0] as RawBar;
  const lastBar = rawBars[rawBars.length - 1] as RawBar;
  const probe: RawWarmupInput = {
    schema: "warmupmap.spec/1",
    baseSeriesId: seriesId,
    evaluation: { start: firstBar.openAt, end: lastBar.closeAt },
    series: [rawSeries],
    indicators: [
      { id: probeId, kind: "SMA", input: { seriesId, field: "close" }, period: 1 },
    ],
    strategy: {
      requiredIndicators: [probeId],
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
  const probeResult = validateInput(probe);
  if (!probeResult.ok) {
    const mapped: ValidationError[] = [];
    for (const e of probeResult.errors) {
      const barMatch = /^series\[0\]\.bars\[(\d+)\]/.exec(e.path);
      if (barMatch !== null) {
        const lineNo = barLineNos[Number(barMatch[1])] as number;
        mapped.push(csvError(e.code, lineNo, `${e.message} (${e.path})`));
      } else if (e.path.startsWith("series[0]") || e.path === "series") {
        mapped.push(csvError(e.code, headerLine.lineNo, `${e.message} (${e.path})`));
      }
      // Probe-only paths (evaluation/indicators/strategy/baseSeriesId)
      // cannot fail for reasons attributable to this CSV file: the
      // evaluation echoes the file's own first/last times, whose
      // validity is already reported per-bar above.
    }
    if (mapped.length > 0) return { ok: false, errors: mapped };
    // Defensive: a probe failure with no series-attributable error
    // should be impossible; surface it verbatim rather than passing.
    return { ok: false, errors: probeResult.errors };
  }

  const series = (probeResult.input as WarmupInput).series[0] as Series;
  return { ok: true, series, rawSeries, errors: [] };
}

/**
 * Assemble a WarmupInput from per-series CSV texts plus JSON-shaped
 * indicator/strategy/evaluation declarations, validating the whole
 * document once through validateInput. CSV errors are reported with
 * the series id prefixed to the path ("base-30m:line 5") so the UI
 * can point at the right file; assembly errors keep their JSON
 * paths (e.g. "indicators[0].input.seriesId").
 */
export function buildInputFromCsv(parts: CsvInputParts): BuildInputFromCsvResult {
  const errors: ValidationError[] = [];
  const rawSeriesList: RawSeries[] = [];
  for (const part of parts.series) {
    const parsed = parseSeriesCsv(part.text, {
      seriesId: part.seriesId,
      timeframe: part.timeframe,
    });
    if (!parsed.ok || parsed.rawSeries === undefined) {
      for (const e of parsed.errors) {
        errors.push({ ...e, path: `${part.seriesId}:${e.path}` });
      }
    } else {
      rawSeriesList.push(parsed.rawSeries);
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const raw: RawWarmupInput = {
    schema: "warmupmap.spec/1",
    baseSeriesId: parts.baseSeriesId,
    evaluation: { start: parts.evaluation.start, end: parts.evaluation.end },
    series: rawSeriesList,
    indicators: parts.indicators,
    strategy: parts.strategy,
  };
  const result = validateInput(raw);
  return result.ok
    ? { ok: true, input: result.input, errors: [] }
    : { ok: false, errors: result.errors };
}

/**
 * Serialize a core series in the CSV import format
 * (open_at,close_at,available_at,close; UTC ISO-8601 times).
 * Round-trips: parseSeriesCsv(exportSeriesCsv(s)) yields a series
 * deep-equal to s. Numbers use JSON.stringify formatting (shortest
 * round-trip), so closes survive exactly.
 */
export function exportSeriesCsv(series: Series): string {
  const rows = series.bars.map(
    (b) =>
      `${isoFromMs(b.openAt)},${isoFromMs(b.closeAt)},${isoFromMs(b.availableAt)},${JSON.stringify(b.close)}`,
  );
  return `open_at,close_at,available_at,close\n${rows.join("\n")}\n`;
}

function escapeCsvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/**
 * Tabular CSV export of a report's indicatorResults (additional
 * export; the authoritative report is the section 7.3 JSON from
 * exportReport). One row per indicator, UTC ISO-8601 times, empty
 * cells for nulls. Deterministic for a given report.
 */
export function exportIndicatorResultsCsv(report: WarmupReport): string {
  const header =
    "id,kind,timeframe,period,first_defined_at,first_usable_at,first_defined_index,usable_index,required_history_bars,stability_policy,status";
  const rows = report.indicatorResults.map((r) =>
    [
      r.id,
      r.kind,
      r.timeframe,
      String(r.period),
      r.firstDefinedAt === null ? "" : isoFromMs(r.firstDefinedAt),
      r.firstUsableAt === null ? "" : isoFromMs(r.firstUsableAt),
      r.firstDefinedIndex === null ? "" : String(r.firstDefinedIndex),
      r.usableIndex === null ? "" : String(r.usableIndex),
      String(r.requiredHistoryBars),
      r.stabilityPolicy,
      r.status,
    ]
      .map(escapeCsvCell)
      .join(","),
  );
  return `${header}\n${rows.length > 0 ? `${rows.join("\n")}\n` : ""}`;
}

/** Alias matching the task-card name; see exportIndicatorResultsCsv. */
export const exportReportCsv = exportIndicatorResultsCsv;
