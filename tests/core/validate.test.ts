import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { formulaRequiredHistoryBars, LIMITS, validateInput } from "../../src/core/validate";

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const load = (rel: string): unknown => JSON.parse(readFileSync(join(fixturesDir, rel), "utf8"));

const INVALID_CASES: Array<{ file: string; code: string; pathIncludes: string }> = [
  { file: "schema_mismatch", code: "SCHEMA_MISMATCH", pathIncludes: "schema" },
  { file: "duplicate_series_id", code: "DUPLICATE_ID", pathIncludes: "series[2].id" },
  { file: "duplicate_indicator_id", code: "DUPLICATE_ID", pathIncludes: ".id" },
  { file: "missing_base_series", code: "MISSING_REFERENCE", pathIncludes: "baseSeriesId" },
  { file: "missing_indicator_series_ref", code: "MISSING_REFERENCE", pathIncludes: "input.seriesId" },
  { file: "missing_indicator_node_ref", code: "MISSING_REFERENCE", pathIncludes: "input.nodeId" },
  { file: "missing_required_ref", code: "MISSING_REFERENCE", pathIncludes: "requiredIndicators[0]" },
  { file: "missing_timezone", code: "MISSING_TIMEZONE", pathIncludes: "bars[0].openAt" },
  { file: "invalid_time_format", code: "INVALID_TIME", pathIncludes: "bars[0].openAt" },
  { file: "available_before_close", code: "TIME_ORDER", pathIncludes: "availableAt" },
  { file: "open_not_before_close", code: "TIME_ORDER", pathIncludes: "bars[0]" },
  { file: "bars_not_increasing", code: "BARS_NOT_INCREASING", pathIncludes: "bars[1].openAt" },
  { file: "bars_overlap", code: "BARS_OVERLAP", pathIncludes: "bars[1].openAt" },
  { file: "close_not_number", code: "INVALID_CLOSE", pathIncludes: "bars[0].close" },
  { file: "period_zero", code: "INVALID_PERIOD", pathIncludes: "period" },
  { file: "period_fraction", code: "INVALID_PERIOD", pathIncludes: "period" },
  { file: "period_too_large", code: "LIMIT_EXCEEDED", pathIncludes: "period" },
  { file: "min_history_too_small", code: "MIN_HISTORY_TOO_SMALL", pathIncludes: "minHistoryBars" },
  { file: "cross_timeframe_edge", code: "CROSS_TIMEFRAME_EDGE", pathIncludes: "timeframe" },
  { file: "bad_signal_timing", code: "INVALID_STRATEGY_TIMING", pathIncludes: "signalTiming" },
  { file: "bad_execution_timing", code: "INVALID_STRATEGY_TIMING", pathIncludes: "executionTiming" },
  { file: "empty_required", code: "EMPTY_REQUIRED_INDICATORS", pathIncludes: "requiredIndicators" },
  { file: "evaluation_inverted", code: "TIME_ORDER", pathIncludes: "evaluation" },
  { file: "empty_bars", code: "EMPTY_BARS", pathIncludes: "bars" },
  { file: "unsupported_field", code: "UNSUPPORTED_FIELD", pathIncludes: "extraField" },
  { file: "duplicate_required", code: "DUPLICATE_ID", pathIncludes: "requiredIndicators[1]" },
  { file: "invalid_kind", code: "INVALID_KIND", pathIncludes: "kind" },
  { file: "unsupported_input_field", code: "UNSUPPORTED_FIELD", pathIncludes: "input.field" },
  { file: "indicator_cycle", code: "CYCLE_DETECTED", pathIncludes: "input" },
  { file: "too_many_series", code: "LIMIT_EXCEEDED", pathIncludes: "series" },
];

describe("validateInput: valid fixture", () => {
  it("accepts the minimal valid input and parses times to epoch ms", () => {
    const result = validateInput(load("valid_minimal.json"));
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    const input = result.input;
    expect(input).toBeDefined();
    expect(input?.evaluation.start).toBe(Date.UTC(2026, 0, 5, 9, 30, 0));
    expect(input?.evaluation.end).toBe(Date.UTC(2026, 0, 7, 16, 0, 0));
    const base = input?.series.find((s) => s.id === "base-30m");
    // availableAt omitted in the fixture defaults to closeAt.
    expect(base?.bars[0]?.availableAt).toBe(base?.bars[0]?.closeAt);
    expect(base?.bars[0]?.openAt).toBe(Date.UTC(2026, 0, 5, 9, 30, 0));
    // Raw {seriesId, field} normalizes to the discriminated core input.
    const sma = input?.indicators.find((i) => i.id === "daily-sma-2");
    expect(sma?.input).toEqual({ type: "field", seriesId: "daily", field: "close" });
    const chain = input?.indicators.find((i) => i.id === "daily-sma-chain");
    expect(chain?.input).toEqual({ type: "indicator", nodeId: "daily-sma-2" });
  });

  it("accepts explicit UTC offsets and converts them to the same instant", () => {
    const raw = load("valid_minimal.json") as { evaluation: { start: string } };
    raw.evaluation.start = "2026-01-05T10:30:00+01:00";
    const result = validateInput(raw);
    expect(result.ok).toBe(true);
    expect(result.input?.evaluation.start).toBe(Date.UTC(2026, 0, 5, 9, 30, 0));
  });
});

describe("validateInput: invalid fixtures", () => {
  for (const c of INVALID_CASES) {
    it(`rejects ${c.file} with ${c.code} at a locatable path`, () => {
      const result = validateInput(load(`invalid/${c.file}.json`));
      expect(result.ok).toBe(false);
      expect(result.input).toBeUndefined();
      const hit = result.errors.find((e) => e.code === c.code);
      expect(hit, `expected a ${c.code} error, got ${JSON.stringify(result.errors)}`).toBeDefined();
      expect(hit?.path).toContain(c.pathIncludes);
      expect(hit?.message.length).toBeGreaterThan(0);
      for (const e of result.errors) {
        expect(e.path.length).toBeGreaterThan(0);
        expect(e.message.length).toBeGreaterThan(0);
      }
    });
  }

  it("rejects non-object input", () => {
    const result = validateInput([1, 2, 3]);
    expect(result.ok).toBe(false);
    expect(result.errors[0]?.code).toBe("INVALID_TYPE");
  });

  it("rejects NaN and Infinity closes (not representable in JSON fixtures)", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const raw = load("valid_minimal.json") as { series: Array<{ bars: Array<{ close: number }> }> };
      const first = raw.series[0]?.bars[0];
      if (first) first.close = bad;
      const result = validateInput(raw);
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => e.code === "INVALID_CLOSE")).toBe(true);
    }
  });

  it("rejects bar counts above the per-series limit", () => {
    const raw = load("valid_minimal.json") as {
      series: Array<{ bars: Array<Record<string, unknown>> }>;
    };
    const daily = raw.series[1];
    if (daily) {
      // Bar contents are irrelevant here: an over-limit series is rejected
      // on count before per-bar checks run.
      daily.bars = Array.from({ length: LIMITS.maxBarsPerSeries + 1 }, () => ({
        openAt: "2026-01-05T09:30:00Z",
        closeAt: "2026-01-05T10:00:00Z",
        close: 100,
      }));
    }
    const result = validateInput(raw);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "LIMIT_EXCEEDED" && e.path.includes("bars"))).toBe(true);
  });
});

describe("validateInput: years 0000-0099 (FIX-T012-2)", () => {
  // Epoch-ms literals below were derived with civil-from-days
  // arithmetic (proleptic Gregorian calendar), independently of
  // Date.UTC — whose 0..99 year mapping to 1900..1999 is the
  // defect under test.
  const rawYear = (openAt: string, closeAt: string, end: string) => ({
    schema: "warmupmap.spec/1",
    baseSeriesId: "b",
    evaluation: { start: openAt, end },
    series: [
      { id: "b", timeframe: "1D", bars: [{ openAt, closeAt, close: 1 }] },
    ],
    indicators: [
      { id: "i", kind: "SMA", input: { seriesId: "b", field: "close" }, period: 1 },
    ],
    strategy: {
      requiredIndicators: ["i"],
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  });

  it("parses 0099-01-01T00:00:00Z to the year-99 epoch ms, not 1999", () => {
    const result = validateInput(
      rawYear("0099-01-01T00:00:00Z", "0099-01-01T12:00:00Z", "0099-01-02T00:00:00Z"),
    );
    expect(result.ok).toBe(true);
    expect(result.input?.series[0]?.bars[0]?.openAt).toBe(-59042995200000);
    expect(result.input?.evaluation.start).toBe(-59042995200000);
    expect(new Date(result.input?.series[0]?.bars[0]?.openAt as number).toISOString()).toBe(
      "0099-01-01T00:00:00.000Z",
    );
  });

  it("parses 0001-01-01 and leap day 0000-02-29 (year 0 is a leap year)", () => {
    const y1 = validateInput(
      rawYear("0001-01-01T00:00:00Z", "0001-01-01T12:00:00Z", "0001-01-02T00:00:00Z"),
    );
    expect(y1.ok).toBe(true);
    expect(y1.input?.series[0]?.bars[0]?.openAt).toBe(-62135596800000);

    const y0 = validateInput(
      rawYear("0000-02-29T00:00:00Z", "0000-02-29T12:00:00Z", "0000-03-01T00:00:00Z"),
    );
    expect(y0.ok).toBe(true);
    expect(y0.input?.series[0]?.bars[0]?.openAt).toBe(-62162121600000);
    expect(new Date(y0.input?.series[0]?.bars[0]?.openAt as number).toISOString()).toBe(
      "0000-02-29T00:00:00.000Z",
    );
  });

  it("rejects 0099-02-29 (0099 is not a leap year) and honors offsets below year 100", () => {
    const bad = validateInput(
      rawYear("0099-02-29T00:00:00Z", "0099-02-29T12:00:00Z", "0099-03-01T00:00:00Z"),
    );
    expect(bad.ok).toBe(false);
    expect(bad.errors.some((e) => e.code === "INVALID_TIME")).toBe(true);

    const offset = validateInput(
      rawYear("0099-01-01T01:00:00+01:00", "0099-01-01T13:00:00+01:00", "0099-01-02T01:00:00+01:00"),
    );
    expect(offset.ok).toBe(true);
    expect(offset.input?.series[0]?.bars[0]?.openAt).toBe(-59042995200000);
  });

  it("orders year-0099 bars before year-2026 bars", () => {
    const raw = rawYear("0099-01-01T00:00:00Z", "0099-01-01T12:00:00Z", "2026-01-06T00:00:00Z");
    (raw.series[0]?.bars as Array<Record<string, unknown>>).push({
      openAt: "2026-01-05T09:30:00Z",
      closeAt: "2026-01-05T10:00:00Z",
      close: 2,
    });
    const result = validateInput(raw);
    expect(result.ok).toBe(true);
    const bars = result.input?.series[0]?.bars as Array<{ openAt: number }>;
    expect((bars[0] as { openAt: number }).openAt).toBeLessThan(
      (bars[1] as { openAt: number }).openAt,
    );
  });
});

describe("formulaRequiredHistoryBars", () => {
  it("matches PROJECT_BOOK 6.2: SMA/EMA need period, RSI_WILDER needs period+1", () => {
    expect(formulaRequiredHistoryBars("SMA", 20)).toBe(20);
    expect(formulaRequiredHistoryBars("EMA", 100)).toBe(100);
    expect(formulaRequiredHistoryBars("RSI_WILDER", 14)).toBe(15);
  });
});
