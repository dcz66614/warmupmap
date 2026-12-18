// Input validation and the Raw -> core conversion boundary (P051-T002).
//
// validateInput(raw) checks an untrusted `warmupmap.spec/1` JSON value and,
// when valid, returns the parsed WarmupInput with all times converted to UTC
// epoch milliseconds. Every failure is a locatable { code, path, message }.
//
// Implementation limits (documented in docs/INPUT_CONTRACT.md; these are
// implementation boundaries, not specification values): at most 64 series,
// 200_000 bars per series, 500_000 bars in total, 256 indicators, period in
// [1, 10_000], minHistoryBars in [root-coordinate stable requirement,
// 200_000] (FIX-T012-R N10), |close| at most 1e15 (FIX-T012-R N2: with
// period <= 10_000 every kernel sum then stays below 1e19, far from
// double overflow, so validated inputs never produce non-finite
// indicator values), UTC years within 0000-9999 after offset conversion
// (FIX-T012-R N4), import text at most 128 MiB of UTF-8 (FIX-T012-5:
// the text-size guard derived from the 500_000-bar cap, enforced by the
// io entry points before any parsing — see importTextSizeError below),
// and label-length caps (FIX-T015 F3/N2: ids and id references at most
// 128 characters, timeframe labels at most 64, other label-class
// strings at most 256 — an unbounded label is repeated into the
// canonical digest input and into every exported indicator row, so
// without a cap a validate-legal document could abort the digest
// heap or exceed the maximum JSON string length on export).
// These bounds are implementation boundaries anchored to PROJECT_BOOK
// section 9.3 (over-limit inputs are rejected with structured errors,
// never truncated); a schema-shaped document past a bound is rejected
// even though its content is otherwise well-formed.

import type {
  Bar,
  IndicatorInput,
  IndicatorKind,
  IndicatorNode,
  Series,
  ValidationError,
  ValidationResult,
  WarmupInput,
} from "./types";

export const LIMITS = {
  maxSeries: 64,
  maxBarsPerSeries: 200_000,
  maxTotalBars: 500_000,
  maxIndicators: 256,
  maxPeriod: 10_000,
  maxMinHistoryBars: 200_000,
  /** Largest accepted |close| (FIX-T012-R N2); see header. */
  maxAbsClose: 1e15,
  /** Import text cap in UTF-8 bytes (128 MiB); see importTextSizeError. */
  maxImportTextBytes: 128 * 1024 * 1024,
  /**
   * Label-length caps in characters (UTF-16 code units;
   * FIX-T015 F3/N2). maxIdLength covers every id and id
   * reference: series[].id, indicators[].id, baseSeriesId,
   * indicators[].input.seriesId / .nodeId, and
   * strategy.requiredIndicators[]. maxTimeframeLength covers
   * series[].timeframe and the redundant indicators[].timeframe
   * declaration. maxLabelLength is the ceiling for the remaining
   * label-class strings (schema, kind, input.type, input.field,
   * strategy timings), checked before their enum validation.
   * Violations are LABEL_TOO_LONG.
   */
  maxIdLength: 128,
  maxTimeframeLength: 64,
  maxLabelLength: 256,
} as const;

/**
 * Pre-parse import size guard (FIX-T012-5). Returns a structured
 * INPUT_TOO_LARGE error naming the actual UTF-8 byte count when
 * `text` exceeds LIMITS.maxImportTextBytes, else null. The io entry
 * points (parseInputJson, parseSeriesCsv) call this before any
 * JSON.parse / line splitting, so an oversized import is rejected
 * without paying the parse cost (or its memory peak) first. The
 * 128 MiB cap is an implementation boundary aligned with the
 * 500_000 total-bar limit (a maximally verbose in-limit document
 * stays well under it); text past the cap is rejected with
 * INPUT_TOO_LARGE even when its content would otherwise parse
 * (FIX-T012-R N12: the boundary is declared, not claimed away).
 */
export function importTextSizeError(text: string): ValidationError | null {
  const limit = LIMITS.maxImportTextBytes;
  // UTF-8 byte length is at least the UTF-16 code-unit count and
  // at most three times it (BMP characters take 1-3 bytes;
  // surrogate pairs take 4 bytes per 2 units). Texts short enough
  // that even the 3x bound fits need no exact count.
  if (text.length * 3 <= limit) return null;
  const bytes = new TextEncoder().encode(text).length;
  if (bytes <= limit) return null;
  return {
    code: "INPUT_TOO_LARGE",
    path: "",
    message:
      `input text is ${bytes} bytes, exceeding the ${limit}-byte (128 MiB) ` +
      `import limit; the text was rejected before parsing`,
  };
}

const KINDS: readonly string[] = ["SMA", "EMA", "RSI_WILDER"];

/** Bars of own-timeframe history the formula itself needs (PROJECT_BOOK 6.2/6.3). */
export function formulaRequiredHistoryBars(kind: IndicatorKind, period: number): number {
  return kind === "RSI_WILDER" ? period + 1 : period;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

// ISO-8601 with mandatory timezone. Captures components so calendar validity
// (e.g. Feb 30) is checked by round-trip instead of relying on Date.parse
// normalization behaviour.
const TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}(?::?\d{2})?)$/;
const TIME_NO_TZ_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/;

type TimeParse =
  | { ok: true; ms: number }
  | { ok: false; code: "MISSING_TIMEZONE" | "INVALID_TIME" | "YEAR_OUT_OF_RANGE" };

function parseTime(value: unknown): TimeParse {
  if (typeof value !== "string") return { ok: false, code: "INVALID_TIME" };
  const m = TIME_RE.exec(value);
  if (!m) {
    if (TIME_NO_TZ_RE.test(value)) return { ok: false, code: "MISSING_TIMEZONE" };
    return { ok: false, code: "INVALID_TIME" };
  }
  const [, y, mo, d, h, mi, s, frac, tz] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = s === undefined ? 0 : Number(s);
  const millis = frac === undefined ? 0 : Number(frac.padEnd(3, "0"));
  let offsetMinutes = 0;
  if (tz !== "Z") {
    const sign = tz.startsWith("-") ? -1 : 1;
    const digits = tz.slice(1).replace(":", "");
    const oh = Number(digits.slice(0, 2));
    const om = digits.length > 2 ? Number(digits.slice(2, 4)) : 0;
    if (oh > 14 || om > 59) return { ok: false, code: "INVALID_TIME" };
    offsetMinutes = sign * (oh * 60 + om);
  }
  // Arithmetic calendar validation (rejects overflow dates such as
  // 2026-02-30 or 24:00 without relying on Date.parse normalization).
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    daysInMonth === undefined ||
    day > daysInMonth ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return { ok: false, code: "INVALID_TIME" };
  }
  // Date.UTC maps years 0..99 to 1900..1999 (ECMAScript legacy
  // behaviour), which silently turned e.g. 0099 into 1999
  // (FIX-T012-2). Build the instant in the leap year 2000 first —
  // so a validated Feb 29 exists in the base year — then set the
  // true year with setUTCFullYear, which takes the year literally.
  // The calendar check above has already rejected dates that do
  // not exist in the true year (Feb 29 of 0099, Feb 30, ...), so
  // the year swap cannot normalize a valid date into a neighbour.
  let utcMs: number;
  if (year >= 0 && year <= 99) {
    const d = new Date(Date.UTC(2000, month - 1, day, hour, minute, second, millis));
    d.setUTCFullYear(year);
    utcMs = d.getTime() - offsetMinutes * 60_000;
  } else {
    utcMs =
      Date.UTC(year, month - 1, day, hour, minute, second, millis) - offsetMinutes * 60_000;
  }
  // FIX-T012-R N4: the literal year is four digits, but applying
  // the timezone offset can push the UTC instant into year -1 or
  // 10000 (e.g. 0000-01-01T00:30+01:00, 9999-12-31T23:00-02:00).
  // Such instants cannot be written back in the section 7.1
  // four-digit-year format (export produced signed extended years
  // the parser rejects), so they are rejected here, after offset
  // conversion, with YEAR_OUT_OF_RANGE.
  const utcYear = new Date(utcMs).getUTCFullYear();
  if (utcYear < 0 || utcYear > 9999) return { ok: false, code: "YEAR_OUT_OF_RANGE" };
  return { ok: true, ms: utcMs };
}

export function validateInput(raw: unknown): ValidationResult {
  const errors: ValidationError[] = [];
  const err = (code: string, path: string, message: string) => {
    errors.push({ code, path, message });
  };
  const checkFields = (obj: Record<string, unknown>, allowed: string[], path: string) => {
    for (const key of Object.keys(obj)) {
      if (!allowed.includes(key)) {
        err("UNSUPPORTED_FIELD", path ? `${path}.${key}` : key, `unsupported field ${preview(key)}`);
      }
    }
  };
  const timeMessage = (field: string, code: string): string =>
    code === "YEAR_OUT_OF_RANGE"
      ? `${field} resolves to a UTC year outside 0000-9999 after timezone-offset conversion; ` +
        `such instants cannot be represented in the warmupmap.spec/1 four-digit-year format`
      : `${field} must be an ISO-8601 time with timezone`;
  // Label-length caps (FIX-T015 F3/N2): ids and references at
  // most LIMITS.maxIdLength characters, timeframe labels at most
  // LIMITS.maxTimeframeLength, other label-class strings at most
  // LIMITS.maxLabelLength. Returns true (after recording a
  // LABEL_TOO_LONG error) when the cap is exceeded.
  const labelTooLong = (value: string, cap: number, path: string, what: string): boolean => {
    if (value.length <= cap) return false;
    err(
      "LABEL_TOO_LONG",
      path,
      `${what} is ${value.length} characters, exceeding the ${cap}-character label limit`,
    );
    return true;
  };
  // Bounded diagnostic preview (FIX-T017): error messages must
  // never serialize an oversized label in full (a rejected
  // 64 MiB label would otherwise be copied into the error
  // payload). Strings preview at 64 characters with the true
  // length noted; other JSON values preview at 80 serialized
  // characters.
  const preview = (value: unknown): string => {
    if (typeof value === "string") {
      return value.length <= 64
        ? JSON.stringify(value)
        : `${JSON.stringify(value.slice(0, 64))}… (${value.length} chars total)`;
    }
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return String(value);
    return serialized.length <= 80
      ? serialized
      : `${serialized.slice(0, 80)}… (${serialized.length} chars serialized)`;
  };

  if (!isRecord(raw)) {
    err("INVALID_TYPE", "", "input must be a JSON object");
    return { ok: false, errors };
  }
  checkFields(raw, ["schema", "baseSeriesId", "evaluation", "series", "indicators", "strategy"], "");

  // FIX-T017: an oversized schema label reports LABEL_TOO_LONG
  // only; the mismatch diagnostic (which previews the value)
  // is skipped so rejection shape stays consistent.
  const schemaTooLong =
    typeof raw.schema === "string" &&
    labelTooLong(raw.schema, LIMITS.maxLabelLength, "schema", "schema");
  if (!schemaTooLong && raw.schema !== "warmupmap.spec/1") {
    err("SCHEMA_MISMATCH", "schema", `schema must be "warmupmap.spec/1", got ${preview(raw.schema)}`);
  }

  // --- evaluation window -------------------------------------------------
  let evalStart: number | null = null;
  let evalEnd: number | null = null;
  if (!isRecord(raw.evaluation)) {
    err("INVALID_TYPE", "evaluation", "evaluation must be an object with start and end");
  } else {
    checkFields(raw.evaluation, ["start", "end"], "evaluation");
    const s = parseTime(raw.evaluation.start);
    if (!s.ok) err(s.code, "evaluation.start", timeMessage("evaluation.start", s.code));
    else evalStart = s.ms;
    const e = parseTime(raw.evaluation.end);
    if (!e.ok) err(e.code, "evaluation.end", timeMessage("evaluation.end", e.code));
    else evalEnd = e.ms;
    if (evalStart !== null && evalEnd !== null && !(evalStart < evalEnd)) {
      err("TIME_ORDER", "evaluation", "evaluation.start must be strictly before evaluation.end");
    }
  }

  // --- series ------------------------------------------------------------
  const seriesById = new Map<string, Series>();
  const seriesList: Series[] = [];
  let totalBars = 0;
  if (!Array.isArray(raw.series)) {
    err("INVALID_TYPE", "series", "series must be an array");
  } else {
    if (raw.series.length === 0) err("EMPTY_SERIES_LIST", "series", "at least one series is required");
    if (raw.series.length > LIMITS.maxSeries) {
      err("LIMIT_EXCEEDED", "series", `series count ${raw.series.length} exceeds limit ${LIMITS.maxSeries}`);
    }
    raw.series.forEach((rawSeries, si) => {
      const sp = `series[${si}]`;
      if (!isRecord(rawSeries)) {
        err("INVALID_TYPE", sp, "series entry must be an object");
        return;
      }
      checkFields(rawSeries, ["id", "timeframe", "bars"], sp);
      if (!isNonEmptyString(rawSeries.id)) {
        err("INVALID_TYPE", `${sp}.id`, "series id must be a non-empty string");
        return;
      }
      if (labelTooLong(rawSeries.id, LIMITS.maxIdLength, `${sp}.id`, "series id")) return;
      const id = rawSeries.id;
      if (seriesById.has(id)) {
        err("DUPLICATE_ID", `${sp}.id`, `duplicate series id "${id}"`);
        return;
      }
      if (!isNonEmptyString(rawSeries.timeframe)) {
        err("INVALID_TYPE", `${sp}.timeframe`, "timeframe must be a non-empty string label");
        return;
      }
      if (labelTooLong(rawSeries.timeframe, LIMITS.maxTimeframeLength, `${sp}.timeframe`, "timeframe")) return;
      if (!Array.isArray(rawSeries.bars)) {
        err("INVALID_TYPE", `${sp}.bars`, "bars must be an array");
        return;
      }
      if (rawSeries.bars.length === 0) {
        err("EMPTY_BARS", `${sp}.bars`, `series "${id}" must contain at least one bar`);
        return;
      }
      totalBars += rawSeries.bars.length;
      if (rawSeries.bars.length > LIMITS.maxBarsPerSeries) {
        // Rejected on size alone; per-bar checks are skipped for this series
        // because the input is already invalid (nothing is truncated).
        err("LIMIT_EXCEEDED", `${sp}.bars`, `bar count ${rawSeries.bars.length} exceeds limit ${LIMITS.maxBarsPerSeries} for series "${id}"`);
        return;
      }
      const bars: Bar[] = [];
      let prev: Bar | null = null;
      let seriesOk = true;
      rawSeries.bars.forEach((rawBar, bi) => {
        const bp = `${sp}.bars[${bi}]`;
        if (!isRecord(rawBar)) {
          err("INVALID_TYPE", bp, "bar must be an object");
          seriesOk = false;
          return;
        }
        checkFields(rawBar, ["openAt", "closeAt", "availableAt", "close"], bp);
        const open = parseTime(rawBar.openAt);
        if (!open.ok) err(open.code, `${bp}.openAt`, timeMessage("openAt", open.code));
        const closeT = parseTime(rawBar.closeAt);
        if (!closeT.ok) err(closeT.code, `${bp}.closeAt`, timeMessage("closeAt", closeT.code));
        let avail: TimeParse = closeT;
        if (rawBar.availableAt !== undefined) {
          avail = parseTime(rawBar.availableAt);
          if (!avail.ok) err(avail.code, `${bp}.availableAt`, timeMessage("availableAt", avail.code));
        }
        if (typeof rawBar.close !== "number" || !Number.isFinite(rawBar.close)) {
          err("INVALID_CLOSE", `${bp}.close`, "close must be a finite number");
        } else if (Math.abs(rawBar.close) > LIMITS.maxAbsClose) {
          // FIX-T012-R N2 implementation bound (section 9.3): past
          // 1e15, kernel sums can overflow to non-finite indicator
          // values; reject structurally instead of computing them.
          err(
            "CLOSE_OUT_OF_RANGE",
            `${bp}.close`,
            `close ${rawBar.close} exceeds the implementation bound |close| <= ${LIMITS.maxAbsClose}`,
          );
        }
        if (
          !open.ok ||
          !closeT.ok ||
          !avail.ok ||
          typeof rawBar.close !== "number" ||
          !Number.isFinite(rawBar.close) ||
          Math.abs(rawBar.close) > LIMITS.maxAbsClose
        ) {
          seriesOk = false;
          return;
        }
        const bar: Bar = { openAt: open.ms, closeAt: closeT.ms, availableAt: avail.ms, close: rawBar.close };
        if (!(bar.openAt < bar.closeAt)) {
          err("TIME_ORDER", bp, "openAt must be strictly before closeAt");
          seriesOk = false;
        }
        if (bar.availableAt < bar.closeAt) {
          err("TIME_ORDER", `${bp}.availableAt`, "availableAt must be >= closeAt");
          seriesOk = false;
        }
        if (prev !== null) {
          if (!(bar.openAt > prev.openAt)) {
            err("BARS_NOT_INCREASING", `${bp}.openAt`, "openAt must strictly increase within a series");
            seriesOk = false;
          } else if (bar.openAt < prev.closeAt) {
            err("BARS_OVERLAP", `${bp}.openAt`, "bar intervals [openAt, closeAt) must not overlap");
            seriesOk = false;
          }
        }
        prev = bar;
        bars.push(bar);
      });
      if (seriesOk) {
        const series: Series = { id, timeframe: rawSeries.timeframe, bars };
        seriesById.set(id, series);
        seriesList.push(series);
      }
    });
    if (totalBars > LIMITS.maxTotalBars) {
      err("LIMIT_EXCEEDED", "series", `total bar count ${totalBars} exceeds limit ${LIMITS.maxTotalBars}`);
    }
  }

  // --- base series reference ----------------------------------------------
  if (!isNonEmptyString(raw.baseSeriesId)) {
    err("INVALID_TYPE", "baseSeriesId", "baseSeriesId must be a non-empty string");
  } else if (labelTooLong(raw.baseSeriesId, LIMITS.maxIdLength, "baseSeriesId", "baseSeriesId")) {
    // LABEL_TOO_LONG recorded; the reference cannot match a
    // capped series id, so no further reference check.
  } else if (!seriesById.has(raw.baseSeriesId)) {
    err("MISSING_REFERENCE", "baseSeriesId", `baseSeriesId "${raw.baseSeriesId}" does not match any series id`);
  }

  // --- indicators ----------------------------------------------------------
  const indicatorById = new Map<string, IndicatorNode>();
  const declaredTimeframe = new Map<string, string>();
  const indicatorList: IndicatorNode[] = [];
  // Original declaration index per indicator id (FIX-T012-R N14):
  // second-pass error paths must name the raw document position,
  // not the position in the filtered list of accepted nodes.
  const indicatorIndexById = new Map<string, number>();
  if (!Array.isArray(raw.indicators)) {
    err("INVALID_TYPE", "indicators", "indicators must be an array");
  } else {
    if (raw.indicators.length > LIMITS.maxIndicators) {
      err("LIMIT_EXCEEDED", "indicators", `indicator count ${raw.indicators.length} exceeds limit ${LIMITS.maxIndicators}`);
    }
    // First pass: ids, kinds, periods, inputs (references resolved below).
    raw.indicators.forEach((rawInd, ii) => {
      const ip = `indicators[${ii}]`;
      if (!isRecord(rawInd)) {
        err("INVALID_TYPE", ip, "indicator entry must be an object");
        return;
      }
      checkFields(rawInd, ["id", "kind", "input", "period", "minHistoryBars", "timeframe"], ip);
      if (!isNonEmptyString(rawInd.id)) {
        err("INVALID_TYPE", `${ip}.id`, "indicator id must be a non-empty string");
        return;
      }
      if (labelTooLong(rawInd.id, LIMITS.maxIdLength, `${ip}.id`, "indicator id")) return;
      const id = rawInd.id;
      if (indicatorById.has(id) || seriesById.has(id)) {
        err("DUPLICATE_ID", `${ip}.id`, `duplicate id "${id}" (ids must be unique across series and indicators)`);
        return;
      }
      if (
        typeof rawInd.kind === "string" &&
        labelTooLong(rawInd.kind, LIMITS.maxLabelLength, `${ip}.kind`, "kind")
      ) {
        return;
      }
      if (typeof rawInd.kind !== "string" || !KINDS.includes(rawInd.kind)) {
        err("INVALID_KIND", `${ip}.kind`, `kind must be one of ${KINDS.join(", ")}`);
        return;
      }
      const kind = rawInd.kind as IndicatorKind;
      if (typeof rawInd.period !== "number" || !Number.isInteger(rawInd.period) || rawInd.period < 1) {
        err("INVALID_PERIOD", `${ip}.period`, "period must be a positive integer");
        return;
      }
      if (rawInd.period > LIMITS.maxPeriod) {
        err("LIMIT_EXCEEDED", `${ip}.period`, `period ${rawInd.period} exceeds limit ${LIMITS.maxPeriod}`);
        return;
      }
      const period = rawInd.period;
      let minHistoryBars: number | undefined;
      if (rawInd.minHistoryBars !== undefined) {
        if (typeof rawInd.minHistoryBars !== "number" || !Number.isInteger(rawInd.minHistoryBars) || rawInd.minHistoryBars < 1) {
          err("INVALID_PERIOD", `${ip}.minHistoryBars`, "minHistoryBars must be a positive integer");
          return;
        }
        if (rawInd.minHistoryBars > LIMITS.maxMinHistoryBars) {
          err("LIMIT_EXCEEDED", `${ip}.minHistoryBars`, `minHistoryBars ${rawInd.minHistoryBars} exceeds limit ${LIMITS.maxMinHistoryBars}`);
          return;
        }
        // The lower-bound check runs in the second pass
        // (FIX-T012-R N10): section 6.3's "below the formula
        // requirement" is a ROOT-coordinate requirement — the
        // closed-form stable first-defined index through the chain
        // (including upstream stability, N5) plus one — which is
        // only computable once references resolve. Comparing
        // against the node's own period here accepted declarations
        // like minHistoryBars 10 on SMA10(SMA20) whose root
        // requirement is 29.
        minHistoryBars = rawInd.minHistoryBars;
      }
      if (rawInd.timeframe !== undefined) {
        if (!isNonEmptyString(rawInd.timeframe)) {
          err("INVALID_TYPE", `${ip}.timeframe`, "timeframe must be a non-empty string label");
          return;
        }
        if (labelTooLong(rawInd.timeframe, LIMITS.maxTimeframeLength, `${ip}.timeframe`, "timeframe")) return;
        declaredTimeframe.set(id, rawInd.timeframe);
      }
      if (!isRecord(rawInd.input)) {
        err("INVALID_TYPE", `${ip}.input`, "input must be an object");
        return;
      }
      checkFields(rawInd.input, ["type", "seriesId", "field", "nodeId"], `${ip}.input`);
      const inp = rawInd.input;
      let input: IndicatorInput | null = null;
      // Strict discriminated shape (FIX-T012-R N11, section 7.1):
      // the shape is decided by which reference keys are present;
      // a `type` discriminator, when present, must agree with that
      // shape, and keys belonging to the other shape are rejected
      // instead of silently ignored.
      // FIX-T017: the discriminator's length check runs BEFORE
      // the discriminator comparison, so an oversized type
      // reports LABEL_TOO_LONG only (previously it also drew
      // INVALID_TYPE serializing the full value).
      if (
        typeof inp.type === "string" &&
        labelTooLong(inp.type, LIMITS.maxLabelLength, `${ip}.input.type`, "input type")
      ) {
        return;
      }
      if (inp.type !== undefined && inp.type !== "field" && inp.type !== "indicator") {
        err("INVALID_TYPE", `${ip}.input.type`, `input type must be "field" or "indicator", got ${preview(inp.type)}`);
        return;
      }
      const hasFieldKeys = inp.seriesId !== undefined || inp.field !== undefined;
      const hasNodeKeys = inp.nodeId !== undefined;
      if (inp.type === undefined && hasFieldKeys && hasNodeKeys) {
        err("INVALID_TYPE", `${ip}.input`, "input must reference either a series field or an indicator node, not both");
        return;
      }
      // A present discriminator decides the shape; keys of the
      // other shape are then rejected as unsupported fields at
      // their own paths below.
      const wantsField = inp.type !== undefined ? inp.type === "field" : hasFieldKeys;
      const wantsNode = inp.type !== undefined ? inp.type === "indicator" : hasNodeKeys;
      if (wantsField) {
        if (inp.nodeId !== undefined) {
          // FIX-T017: an oversized stray nodeId reports
          // LABEL_TOO_LONG before the shape rejection.
          if (
            typeof inp.nodeId === "string" &&
            labelTooLong(inp.nodeId, LIMITS.maxIdLength, `${ip}.input.nodeId`, "nodeId")
          ) {
            return;
          }
          err("UNSUPPORTED_FIELD", `${ip}.input.nodeId`, `unsupported field "nodeId" in a series-field input`);
          return;
        }
        if (!isNonEmptyString(inp.seriesId)) {
          err("INVALID_TYPE", `${ip}.input.seriesId`, "seriesId must be a non-empty string");
          return;
        }
        if (labelTooLong(inp.seriesId, LIMITS.maxIdLength, `${ip}.input.seriesId`, "seriesId")) return;
        if (
          typeof inp.field === "string" &&
          labelTooLong(inp.field, LIMITS.maxLabelLength, `${ip}.input.field`, "field")
        ) {
          return;
        }
        if (inp.field !== "close") {
          err("UNSUPPORTED_FIELD", `${ip}.input.field`, `only field "close" is supported, got ${preview(inp.field)}`);
          return;
        }
        input = { type: "field", seriesId: inp.seriesId, field: "close" };
      } else if (wantsNode) {
        if (inp.seriesId !== undefined) {
          if (
            typeof inp.seriesId === "string" &&
            labelTooLong(inp.seriesId, LIMITS.maxIdLength, `${ip}.input.seriesId`, "seriesId")
          ) {
            return;
          }
          err("UNSUPPORTED_FIELD", `${ip}.input.seriesId`, `unsupported field "seriesId" in an indicator-node input`);
          return;
        }
        if (inp.field !== undefined) {
          if (
            typeof inp.field === "string" &&
            labelTooLong(inp.field, LIMITS.maxLabelLength, `${ip}.input.field`, "field")
          ) {
            return;
          }
          err("UNSUPPORTED_FIELD", `${ip}.input.field`, `unsupported field "field" in an indicator-node input`);
          return;
        }
        if (!isNonEmptyString(inp.nodeId)) {
          err("INVALID_TYPE", `${ip}.input.nodeId`, "nodeId must be a non-empty string");
          return;
        }
        if (labelTooLong(inp.nodeId, LIMITS.maxIdLength, `${ip}.input.nodeId`, "nodeId")) return;
        input = { type: "indicator", nodeId: inp.nodeId };
      } else {
        err("INVALID_TYPE", `${ip}.input`, "input must contain seriesId+field or nodeId");
        return;
      }
      const node: IndicatorNode = { id, kind, input, period, ...(minHistoryBars !== undefined ? { minHistoryBars } : {}) };
      indicatorById.set(id, node);
      indicatorIndexById.set(id, ii);
      indicatorList.push(node);
    });

    // Second pass: references, timeframe derivation, cross-timeframe edges.
    type Derivation =
      | { status: "ok"; timeframe: string }
      | { status: "cycle" }
      | { status: "missing" };
    const deriveTimeframe = (start: IndicatorNode): Derivation => {
      const seen = new Set<string>();
      let cur: IndicatorNode | undefined = start;
      while (cur !== undefined) {
        if (seen.has(cur.id)) return { status: "cycle" };
        seen.add(cur.id);
        if (cur.input.type === "field") {
          const tf = seriesById.get(cur.input.seriesId)?.timeframe;
          return tf === undefined ? { status: "missing" } : { status: "ok", timeframe: tf };
        }
        cur = indicatorById.get(cur.input.nodeId);
      }
      return { status: "missing" };
    };
    // Closed-form stable usable index per node (root coordinates,
    // FIX-T012-R N10 + N5): stableFdi(node) = (field ? 0 :
    // stableUsable(parent)) + offset; stableUsable(node) =
    // max(stableFdi, minHistoryBars - 1). The minHistoryBars lower
    // bound is stableFdi + 1. Cycles/missing references yield null
    // (those carry their own errors; the bound check is skipped).
    const stableUsableMemo = new Map<string, number | null>();
    const stableClosedUsable = (start: IndicatorNode): number | null => {
      const cached = stableUsableMemo.get(start.id);
      if (cached !== undefined) return cached;
      const seen = new Set<string>();
      const chain: IndicatorNode[] = [];
      let cur: IndicatorNode | undefined = start;
      let base: number | null = null;
      while (cur !== undefined) {
        const hit = stableUsableMemo.get(cur.id);
        if (hit !== undefined) {
          base = hit;
          break;
        }
        if (seen.has(cur.id)) {
          base = null;
          break;
        }
        seen.add(cur.id);
        chain.push(cur);
        if (cur.input.type === "field") {
          base = 0;
          break;
        }
        cur = indicatorById.get(cur.input.nodeId);
        if (cur === undefined) base = null;
      }
      // Fold from the root-most chain element back to `start`.
      let acc: number | null = base;
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        const n = chain[i] as IndicatorNode;
        if (acc === null) {
          stableUsableMemo.set(n.id, null);
          continue;
        }
        const offset = n.kind === "RSI_WILDER" ? n.period : n.period - 1;
        const stableFdi = (n.input.type === "field" ? 0 : acc) + offset;
        acc = Math.max(stableFdi, n.minHistoryBars !== undefined ? n.minHistoryBars - 1 : Number.NEGATIVE_INFINITY);
        stableUsableMemo.set(n.id, acc);
      }
      return stableUsableMemo.get(start.id) ?? null;
    };
    const stableRequirement = (node: IndicatorNode): number | null => {
      // stableFdi(node) + 1, with the parent's stable usable index
      // (which already includes the parent's own declaration).
      const offset = node.kind === "RSI_WILDER" ? node.period : node.period - 1;
      if (node.input.type === "field") return offset + 1;
      const parent = indicatorById.get(node.input.nodeId);
      if (parent === undefined) return null;
      const parentUsable = stableClosedUsable(parent);
      return parentUsable === null ? null : parentUsable + offset + 1;
    };

    indicatorList.forEach((node) => {
      const ip = `indicators[${indicatorIndexById.get(node.id) as number}]`;
      if (node.minHistoryBars !== undefined) {
        const required = stableRequirement(node);
        if (required !== null && node.minHistoryBars < required) {
          err(
            "MIN_HISTORY_TOO_SMALL",
            `${ip}.minHistoryBars`,
            `minHistoryBars ${node.minHistoryBars} is below the root-coordinate requirement of ${required} ` +
              `(closed-form stable first-defined index through the chain, including upstream stability)`,
          );
        }
      }
      if (node.input.type === "field") {
        if (!seriesById.has(node.input.seriesId)) {
          err("MISSING_REFERENCE", `${ip}.input.seriesId`, `series "${node.input.seriesId}" does not exist`);
        }
      } else if (!indicatorById.has(node.input.nodeId)) {
        err("MISSING_REFERENCE", `${ip}.input.nodeId`, `indicator "${node.input.nodeId}" does not exist`);
      }
      const derivation = deriveTimeframe(node);
      const derived = derivation.status === "ok" ? derivation.timeframe : null;
      if (derivation.status === "cycle") {
        err("CYCLE_DETECTED", `${ip}.input`, `indicator "${node.id}" is part of a dependency cycle`);
      }
      const declared = declaredTimeframe.get(node.id);
      if (declared !== undefined && derived !== null && declared !== derived) {
        err("CROSS_TIMEFRAME_EDGE", `${ip}.timeframe`, `indicator "${node.id}" declares timeframe "${declared}" but its input chain derives "${derived}"; cross-timeframe indicator edges are not supported`);
      }
    });
  }

  // --- strategy ------------------------------------------------------------
  let requiredIndicators: string[] = [];
  if (!isRecord(raw.strategy)) {
    err("INVALID_TYPE", "strategy", "strategy must be an object");
  } else {
    checkFields(raw.strategy, ["requiredIndicators", "signalTiming", "executionTiming"], "strategy");
    // FIX-T017: oversized timing labels report LABEL_TOO_LONG
    // only; the timing diagnostic is skipped for that field.
    const signalTooLong =
      typeof raw.strategy.signalTiming === "string" &&
      labelTooLong(raw.strategy.signalTiming, LIMITS.maxLabelLength, "strategy.signalTiming", "signalTiming");
    const executionTooLong =
      typeof raw.strategy.executionTiming === "string" &&
      labelTooLong(raw.strategy.executionTiming, LIMITS.maxLabelLength, "strategy.executionTiming", "executionTiming");
    if (!signalTooLong && raw.strategy.signalTiming !== "bar_close") {
      err("INVALID_STRATEGY_TIMING", "strategy.signalTiming", `signalTiming must be "bar_close", got ${preview(raw.strategy.signalTiming)}`);
    }
    if (!executionTooLong && raw.strategy.executionTiming !== "next_bar_open") {
      err("INVALID_STRATEGY_TIMING", "strategy.executionTiming", `executionTiming must be "next_bar_open", got ${preview(raw.strategy.executionTiming)}`);
    }
    if (!Array.isArray(raw.strategy.requiredIndicators)) {
      err("INVALID_TYPE", "strategy.requiredIndicators", "requiredIndicators must be an array");
    } else {
      if (raw.strategy.requiredIndicators.length === 0) {
        err("EMPTY_REQUIRED_INDICATORS", "strategy.requiredIndicators", "at least one required indicator is needed");
      }
      const seen = new Set<string>();
      raw.strategy.requiredIndicators.forEach((rid, ri) => {
        const rp = `strategy.requiredIndicators[${ri}]`;
        if (!isNonEmptyString(rid)) {
          err("INVALID_TYPE", rp, "required indicator id must be a non-empty string");
          return;
        }
        if (labelTooLong(rid, LIMITS.maxIdLength, rp, "required indicator id")) return;
        if (seen.has(rid)) {
          err("DUPLICATE_ID", rp, `duplicate required indicator "${rid}"`);
          return;
        }
        seen.add(rid);
        if (!indicatorById.has(rid)) {
          err("MISSING_REFERENCE", rp, `required indicator "${rid}" does not exist`);
          return;
        }
        requiredIndicators.push(rid);
      });
    }
  }

  if (errors.length > 0 || evalStart === null || evalEnd === null) {
    return { ok: false, errors };
  }
  const input: WarmupInput = {
    schema: "warmupmap.spec/1",
    baseSeriesId: raw.baseSeriesId as string,
    evaluation: { start: evalStart, end: evalEnd },
    series: seriesList,
    indicators: indicatorList,
    strategy: {
      requiredIndicators,
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
  return { ok: true, errors: [], input };
}
