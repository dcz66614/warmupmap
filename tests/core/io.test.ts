// JSON/CSV I/O, report export, and WM presets (P051-T007).
//
// Anchors:
//   - JSON round-trip: PROJECT_BOOK 7.1/7.3 + IMPLEMENTATION_PLAN
//     T007 acceptance (round-trip, deterministic digest, unsupported
//     fields rejected explicitly).
//   - CSV rules: PROJECT_BOOK 7.1 (one file per timeframe; required
//     open_at,close_at,available_at,close; optional
//     open,high,low,volume; explicit series id/timeframe) and 6.1
//     (timezone-mandatory times, availableAt defaults to closeAt).
//   - Report fields: PROJECT_BOOK 7.3 checklist, asserted field by
//     field; values against the Oracle truth table
//     (evidence/tests/oracle_outputs.json): WM-A 1299/3380, signal
//     bar 1299 closing 2026-05-22T16:00:00Z, executable bar 1300
//     opening 2026-05-25T09:30:00Z.
//   - Presets: PROJECT_BOOK section 8 scenario truths.

import { describe, expect, it } from "vitest";
import { analyzeWarmup } from "../../src/core/analyze";
import { computeInputDigest } from "../../src/core/report";
import type { Series, WarmupInput } from "../../src/core/types";
import { LIMITS, validateInput } from "../../src/core/validate";
import { PRESETS, DEFAULT_PRESET_ID, getPreset } from "../../src/fixtures/presets";
import { buildWmA, toRaw } from "../../src/fixtures/synthetic";
import { buildWmA as buildWmAViaShim } from "../fixtures/generate";
import {
  buildInputFromCsv,
  exportIndicatorResultsCsv,
  exportReportCsv,
  exportSeriesCsv,
  parseSeriesCsv,
} from "../../src/io/csv";
import { exportInput, exportReport, isoFromMs, parseInputJson } from "../../src/io/json";

function presetInput(id: string): WarmupInput {
  const preset = getPreset(id);
  if (preset === undefined) throw new Error(`unknown preset ${id}`);
  return preset.build();
}

function seriesById(input: WarmupInput, id: string): Series {
  const found = input.series.find((s) => s.id === id);
  if (found === undefined) throw new Error(`series ${id} missing`);
  return found;
}

describe("synthetic migration: one generation implementation (T007)", () => {
  it("tests/fixtures/generate.ts re-exports the identical functions", () => {
    expect(buildWmAViaShim).toBe(buildWmA);
  });

  it("preset catalogue lists WM-A..WM-F variants with WM-A as default", () => {
    expect(PRESETS.map((p) => p.id)).toEqual([
      "WM-A",
      "WM-B",
      "WM-C",
      "WM-D15",
      "WM-DCross",
      "WM-E",
      "WM-F1",
      "WM-F2",
      "WM-F3",
    ]);
    expect(DEFAULT_PRESET_ID).toBe("WM-A");
    for (const preset of PRESETS) {
      expect(preset.name.length).toBeGreaterThan(0);
      expect(preset.description.length).toBeGreaterThan(0);
    }
  });
});

describe("presets validate and match Oracle truths (PROJECT_BOOK section 8)", () => {
  const truths: Record<
    string,
    {
      status: string;
      total: number;
      lost: number;
      signal: number | null;
      executable: number | null;
    }
  > = {
    "WM-A": { status: "READY", total: 3380, lost: 1299, signal: 1299, executable: 1300 },
    "WM-B": { status: "READY", total: 3380, lost: 0, signal: 1299, executable: 1300 },
    "WM-C": { status: "READY", total: 3380, lost: 1299, signal: 1299, executable: 1300 },
    "WM-D15": { status: "READY", total: 3380, lost: 1300, signal: 1300, executable: 1301 },
    "WM-DCross": { status: "READY", total: 3380, lost: 1301, signal: 1301, executable: 1302 },
    "WM-E": { status: "READY", total: 40, lost: 28, signal: 28, executable: 29 },
    "WM-F1": { status: "INSUFFICIENT_HISTORY", total: 650, lost: 650, signal: null, executable: null },
    "WM-F2": { status: "NO_EXECUTABLE_BAR", total: 1300, lost: 1299, signal: 1299, executable: null },
    "WM-F3": { status: "NO_EXECUTABLE_BAR", total: 1300, lost: 1300, signal: null, executable: null },
  };

  for (const preset of PRESETS) {
    it(`${preset.id} passes validateInput and analyze matches the truth table`, () => {
      const input = preset.build();
      const validation = validateInput(toRaw(input));
      expect(validation.ok).toBe(true);
      expect(validation.input).toEqual(input);

      const truth = truths[preset.id] as (typeof truths)[string];
      const report = analyzeWarmup(input);
      expect(report.status).toBe(truth.status);
      expect(report.totalEvaluationBars).toBe(truth.total);
      expect(report.warmupLostBars).toBe(truth.lost);
      expect(report.firstSignalBar?.index ?? null).toBe(truth.signal);
      expect(report.firstExecutableBar?.index ?? null).toBe(truth.executable);
    });
  }

  it("preset factories are deterministic and independent per call", () => {
    const a = presetInput("WM-A");
    const b = presetInput("WM-A");
    expect(b).toEqual(a);
    expect(computeInputDigest(b)).toBe(computeInputDigest(a));
    (a.series[0] as Series).bars.pop();
    expect(presetInput("WM-A")).toEqual(b);
  });
});

describe("JSON round-trip (T007 acceptance)", () => {
  for (const preset of PRESETS) {
    it(`${preset.id}: export -> parse deep-equals, digest and report agree`, () => {
      const input = preset.build();
      const text = exportInput(input);
      const parsed = parseInputJson(text);
      expect(parsed.ok).toBe(true);
      expect(parsed.errors).toEqual([]);
      expect(parsed.input).toEqual(input);
      expect(computeInputDigest(parsed.input as WarmupInput)).toBe(computeInputDigest(input));
      expect(analyzeWarmup(parsed.input as WarmupInput)).toEqual(analyzeWarmup(input));
      // Serialization is a fixed point: re-exporting the re-parse is
      // byte-identical to the first export.
      expect(exportInput(parsed.input as WarmupInput)).toBe(text);
    });
  }

  it("round-trip preserves minHistoryBars and delayed availability", () => {
    const input = presetInput("WM-DCross");
    (input.indicators[0] as { minHistoryBars?: number }).minHistoryBars = 120;
    const parsed = parseInputJson(exportInput(input));
    expect(parsed.ok).toBe(true);
    expect(parsed.input).toEqual(input);
    expect(computeInputDigest(parsed.input as WarmupInput)).toBe(computeInputDigest(input));
  });

  it("exported input uses the warmupmap.spec/1 shape with UTC ISO times", () => {
    const raw = JSON.parse(exportInput(presetInput("WM-A"))) as Record<string, unknown>;
    expect(raw.schema).toBe("warmupmap.spec/1");
    const series = raw.series as Array<{ bars: Array<Record<string, unknown>> }>;
    expect((series[0] as { bars: unknown[] }).bars[0]).toEqual({
      openAt: "2026-01-05T09:30:00Z",
      closeAt: "2026-01-05T10:00:00Z",
      availableAt: "2026-01-05T10:00:00Z",
      close: expect.any(Number),
    });
  });
});

describe("parseInputJson structured errors", () => {
  it("malformed JSON yields INVALID_JSON, not a throw", () => {
    for (const text of ["", "{", "not json", '{"schema":}']) {
      const result = parseInputJson(text);
      expect(result.ok).toBe(false);
      expect(result.input).toBeUndefined();
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.code).toBe("INVALID_JSON");
    }
  });

  it("valid JSON of the wrong shape passes validate errors through verbatim", () => {
    const result = parseInputJson("42");
    expect(result.ok).toBe(false);
    expect(result.errors[0]?.code).toBe("INVALID_TYPE");
  });

  it("unsupported fields are rejected with validate's UNSUPPORTED_FIELD", () => {
    const raw = toRaw(presetInput("WM-E")) as unknown as Record<string, unknown>;
    raw.surprise = true;
    const result = parseInputJson(JSON.stringify(raw));
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "UNSUPPORTED_FIELD" && e.path === "surprise")).toBe(true);
  });

  it("timezone-less times are rejected with MISSING_TIMEZONE", () => {
    const raw = toRaw(presetInput("WM-E"));
    (raw.series[0]?.bars[0] as { openAt: string }).openAt = "2026-01-05T09:30:00";
    const result = parseInputJson(JSON.stringify(raw));
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "MISSING_TIMEZONE")).toBe(true);
  });
});

describe("import size guard (FIX-T012-5): oversized text is rejected before parsing", () => {
  const limit = 128 * 1024 * 1024; // 128 MiB, aligned with LIMITS.maxTotalBars

  it("LIMITS records the 128 MiB import text limit", () => {
    expect(LIMITS.maxImportTextBytes).toBe(limit);
  });

  it("parseInputJson rejects text over 128 MiB with INPUT_TOO_LARGE and the actual byte count", () => {
    // The oversized text is also invalid JSON: INPUT_TOO_LARGE
    // (not INVALID_JSON) proves the guard runs before JSON.parse.
    const text = "x".repeat(limit + 1);
    const result = parseInputJson(text);
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.code).toBe("INPUT_TOO_LARGE");
    expect(result.errors[0]?.message).toContain(String(limit + 1));
    expect(result.errors[0]?.message).toContain(String(limit));
  }, 60_000);

  it("parseInputJson counts UTF-8 bytes, not UTF-16 code units", () => {
    // "é" is 2 UTF-8 bytes but 1 code unit: this text is under
    // the limit in code units and over it in bytes.
    const units = limit / 2 + 1;
    const result = parseInputJson("é".repeat(units));
    expect(result.ok).toBe(false);
    expect(result.errors[0]?.code).toBe("INPUT_TOO_LARGE");
    expect(result.errors[0]?.message).toContain(String(units * 2));
  }, 60_000);

  it("parseSeriesCsv rejects text over 128 MiB with INPUT_TOO_LARGE before line splitting", () => {
    const text = "x".repeat(limit + 1);
    const result = parseSeriesCsv(text, { seriesId: "base", timeframe: "30m" });
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.code).toBe("INPUT_TOO_LARGE");
    expect(result.errors[0]?.message).toContain(String(limit + 1));
  }, 60_000);

  it("text at or under the limit still reaches the parser", () => {
    const result = parseInputJson(exportInput(presetInput("WM-E")));
    expect(result.ok).toBe(true);
    expect(result.input).toBeDefined();
  });
});

describe("year 0099 round-trip (FIX-T012-2)", () => {
  it("export keeps the 0099 year and re-parsing reproduces the same epoch ms", () => {
    const raw = {
      schema: "warmupmap.spec/1",
      baseSeriesId: "b",
      evaluation: { start: "0099-01-01T00:00:00Z", end: "0099-01-02T00:00:00Z" },
      series: [
        {
          id: "b",
          timeframe: "1D",
          bars: [{ openAt: "0099-01-01T00:00:00Z", closeAt: "0099-01-01T12:00:00Z", close: 1 }],
        },
      ],
      indicators: [
        { id: "i", kind: "SMA", input: { seriesId: "b", field: "close" }, period: 1 },
      ],
      strategy: {
        requiredIndicators: ["i"],
        signalTiming: "bar_close",
        executionTiming: "next_bar_open",
      },
    };
    const parsed = parseInputJson(JSON.stringify(raw));
    expect(parsed.ok).toBe(true);
    const exported = exportInput(parsed.input as WarmupInput);
    expect(exported).toContain('"0099-01-01T00:00:00Z"');
    expect(exported).not.toContain("1999");
    const reparsed = parseInputJson(exported);
    expect(reparsed.ok).toBe(true);
    expect(reparsed.input?.series[0]?.bars[0]?.openAt).toBe(-59042995200000);
    expect(reparsed.input).toEqual(parsed.input);
  });
});

describe("exportReport: warmupmap.report/1 (PROJECT_BOOK 7.3)", () => {
  it("WM-A export carries every section 7.3 field with Oracle values", () => {
    const input = presetInput("WM-A");
    const report = analyzeWarmup(input);
    const parsed = JSON.parse(exportReport(report)) as Record<string, unknown>;

    expect(parsed.schema).toBe("warmupmap.report/1");
    expect(parsed.inputDigest).toBe(computeInputDigest(input));
    expect(parsed.inputDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.baseSeriesId).toBe("base-30m");
    expect(parsed.evaluation).toEqual({
      start: "2026-01-05T09:30:00Z",
      end: isoFromMs(input.evaluation.end),
    });

    const results = parsed.indicatorResults as Array<Record<string, unknown>>;
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      id: "daily-sma-100",
      kind: "SMA",
      timeframe: "1D",
      period: 100,
      firstDefinedAt: "2026-05-22T16:00:00Z",
      firstUsableAt: "2026-05-22T16:00:00Z",
      firstDefinedIndex: 99,
      usableIndex: 99,
      requiredHistoryBars: 100,
      stabilityPolicy: "FORMULA_ONLY",
      status: "DEFINED",
    });

    expect(parsed.strategyEffectiveAt).toBe("2026-05-22T16:00:00Z");
    expect(parsed.firstSignalBar).toEqual({ index: 1299, closeAt: "2026-05-22T16:00:00Z" });
    expect(parsed.firstExecutableBar).toEqual({ index: 1300, openAt: "2026-05-25T09:30:00Z" });
    expect(parsed.totalEvaluationBars).toBe(3380);
    expect(parsed.warmupLostBars).toBe(1299);
    expect(parsed.warmupLostRate).toBeCloseTo(1299 / 3380, 12);
    expect(parsed.signalEligibleBars).toBe(3380 - 1299);
    expect(parsed.executableBars).toBe(3380 - 1300);
    expect(parsed.executionLagBars).toBe(1);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.status).toBe("READY");
  });

  it("counts are integers and timestamps are UTC ISO-8601 strings", () => {
    const input = presetInput("WM-C");
    const parsed = JSON.parse(exportReport(analyzeWarmup(input))) as Record<string, unknown>;
    for (const key of [
      "totalEvaluationBars",
      "warmupLostBars",
      "signalEligibleBars",
      "executableBars",
      "executionLagBars",
    ]) {
      expect(Number.isInteger(parsed[key])).toBe(true);
    }
    const isoZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
    expect(parsed.strategyEffectiveAt).toMatch(isoZ);
    for (const r of parsed.indicatorResults as Array<Record<string, unknown>>) {
      expect(r.firstDefinedAt).toMatch(isoZ);
      expect(r.firstUsableAt).toMatch(isoZ);
    }
  });

  it("null times serialize as JSON null (WM-F1 insufficient history)", () => {
    const input = presetInput("WM-F1");
    const parsed = JSON.parse(exportReport(analyzeWarmup(input))) as Record<string, unknown>;
    expect(parsed.status).toBe("INSUFFICIENT_HISTORY");
    expect(parsed.strategyEffectiveAt).toBeNull();
    expect(parsed.firstSignalBar).toBeNull();
    expect(parsed.firstExecutableBar).toBeNull();
    expect(parsed.executionLagBars).toBeNull();
    const results = parsed.indicatorResults as Array<Record<string, unknown>>;
    expect(results[0]?.status).toBe("INSUFFICIENT_HISTORY");
    expect(results[0]?.firstDefinedAt).toBeNull();
    expect((parsed.warnings as string[]).length).toBeGreaterThan(0);
  });

  it("export is deterministic: same report twice is byte-identical", () => {
    const input = presetInput("WM-DCross");
    const report = analyzeWarmup(input);
    const first = exportReport(report);
    expect(exportReport(report)).toBe(first);
    // A separately built equal input/report exports identically too.
    const input2 = presetInput("WM-DCross");
    expect(exportReport(analyzeWarmup(input2))).toBe(first);
    expect(first.endsWith("\n")).toBe(true);
  });

  it("single-argument export carries baseSeriesId/evaluation from the report (N6)", () => {
    const report = analyzeWarmup(presetInput("WM-A"));
    const parsed = JSON.parse(exportReport(report)) as Record<string, unknown>;
    expect(parsed.baseSeriesId).toBe("base-30m");
    expect(parsed.evaluation).toEqual({
      start: "2026-01-05T09:30:00Z",
      end: "2027-01-01T16:00:00Z",
    });
    expect(parsed.inputDigest).toBe(report.inputDigest);
    expect(parsed.warmupLostBars).toBe(1299);
  });
});

describe("CSV import: WM-A two-file assembly (T007 acceptance)", () => {
  it("daily + 30m CSVs assemble and analyze to 1299/3380", () => {
    const input = presetInput("WM-A");
    const result = buildInputFromCsv({
      series: [
        { text: exportSeriesCsv(seriesById(input, "base-30m")), seriesId: "base-30m", timeframe: "30m" },
        { text: exportSeriesCsv(seriesById(input, "daily")), seriesId: "daily", timeframe: "1D" },
      ],
      baseSeriesId: "base-30m",
      evaluation: { start: isoFromMs(input.evaluation.start), end: isoFromMs(input.evaluation.end) },
      indicators: [
        { id: "daily-sma-100", kind: "SMA", input: { seriesId: "daily", field: "close" }, period: 100 },
      ],
      strategy: {
        requiredIndicators: ["daily-sma-100"],
        signalTiming: "bar_close",
        executionTiming: "next_bar_open",
      },
    });
    expect(result.ok).toBe(true);
    expect(result.input).toEqual(input);
    const report = analyzeWarmup(result.input as WarmupInput);
    expect(report.warmupLostBars).toBe(1299);
    expect(report.totalEvaluationBars).toBe(3380);
    expect(report.firstSignalBar?.index).toBe(1299);
    expect(report.firstExecutableBar?.index).toBe(1300);
    expect(report.inputDigest).toBe(computeInputDigest(input));
  });

  it("exportSeriesCsv round-trips through parseSeriesCsv (incl. delayed availability)", () => {
    const input = presetInput("WM-DCross");
    for (const series of input.series) {
      const parsed = parseSeriesCsv(exportSeriesCsv(series), {
        seriesId: series.id,
        timeframe: series.timeframe,
      });
      expect(parsed.ok).toBe(true);
      expect(parsed.series).toEqual(series);
    }
  });

  it("optional open/high/low/volume columns are accepted and ignored by the core", () => {
    const input = presetInput("WM-A");
    const withOptional = (series: Series): string => {
      const rows = series.bars.map(
        (b) =>
          `${isoFromMs(b.openAt)},${isoFromMs(b.closeAt)},${isoFromMs(b.availableAt)},${b.close},1,2,0.5,1000`,
      );
      return `open_at,close_at,available_at,close,open,high,low,volume\n${rows.join("\n")}\n`;
    };
    const result = buildInputFromCsv({
      series: [
        { text: withOptional(seriesById(input, "base-30m")), seriesId: "base-30m", timeframe: "30m" },
        { text: withOptional(seriesById(input, "daily")), seriesId: "daily", timeframe: "1D" },
      ],
      baseSeriesId: "base-30m",
      evaluation: { start: isoFromMs(input.evaluation.start), end: isoFromMs(input.evaluation.end) },
      indicators: [
        { id: "daily-sma-100", kind: "SMA", input: { seriesId: "daily", field: "close" }, period: 100 },
      ],
      strategy: {
        requiredIndicators: ["daily-sma-100"],
        signalTiming: "bar_close",
        executionTiming: "next_bar_open",
      },
    });
    expect(result.ok).toBe(true);
    expect(result.input).toEqual(input);
    expect(analyzeWarmup(result.input as WarmupInput).warmupLostBars).toBe(1299);
  });

  it("column order is free and CRLF/BOM are accepted", () => {
    const text =
      "\uFEFFclose,available_at,close_at,open_at\r\n" +
      "101.25,2026-01-05T10:00:00Z,2026-01-05T10:00:00Z,2026-01-05T09:30:00Z\r\n" +
      "102.5,2026-01-05T10:30:00Z,2026-01-05T10:30:00Z,2026-01-05T10:00:00Z\r\n";
    const parsed = parseSeriesCsv(text, { seriesId: "s", timeframe: "30m" });
    expect(parsed.ok).toBe(true);
    expect(parsed.series?.bars).toHaveLength(2);
    expect(parsed.series?.bars[0]?.close).toBe(101.25);
  });

  it("empty available_at cell defaults to closeAt (PROJECT_BOOK 6.1)", () => {
    const text =
      "open_at,close_at,available_at,close\n" +
      "2026-01-05T09:30:00Z,2026-01-05T10:00:00Z,,101.25\n";
    const parsed = parseSeriesCsv(text, { seriesId: "s", timeframe: "30m" });
    expect(parsed.ok).toBe(true);
    expect(parsed.series?.bars[0]?.availableAt).toBe(parsed.series?.bars[0]?.closeAt);
  });

  it("explicit timezone offsets are honored, not converted by guessing", () => {
    const text =
      "open_at,close_at,available_at,close\n" +
      "2026-01-05T10:30:00+01:00,2026-01-05T11:00:00+01:00,2026-01-05T11:00:00+01:00,101.25\n";
    const parsed = parseSeriesCsv(text, { seriesId: "s", timeframe: "30m" });
    expect(parsed.ok).toBe(true);
    expect(isoFromMs(parsed.series?.bars[0]?.openAt as number)).toBe("2026-01-05T09:30:00Z");
  });
});

describe("CSV import: located errors (T007 acceptance)", () => {
  const header = "open_at,close_at,available_at,close\n";
  const goodRow = "2026-01-05T09:30:00Z,2026-01-05T10:00:00Z,2026-01-05T10:00:00Z,101.25\n";
  const parse = (text: string) => parseSeriesCsv(text, { seriesId: "s", timeframe: "30m" });

  it("missing required column -> CSV_MISSING_COLUMN at the header line", () => {
    const result = parse("open_at,close_at,available_at\n2026-01-05T09:30:00Z,2026-01-05T10:00:00Z,2026-01-05T10:00:00Z\n");
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "CSV_MISSING_COLUMN" && e.path === "line 1")).toBe(true);
  });

  it("unknown column -> CSV_UNKNOWN_COLUMN (rejected, never dropped)", () => {
    const result = parse(`open_at,close_at,available_at,close,adj_close\n${goodRow.trim()},1\n`);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "CSV_UNKNOWN_COLUMN")).toBe(true);
  });

  it("duplicate column -> CSV_DUPLICATE_COLUMN", () => {
    const result = parse(`open_at,close_at,available_at,close,close\n${goodRow.trim()},1\n`);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "CSV_DUPLICATE_COLUMN")).toBe(true);
  });

  it("non-numeric close -> CSV_INVALID_NUMBER located at its line", () => {
    const result = parse(
      header +
        goodRow +
        "2026-01-05T10:00:00Z,2026-01-05T10:30:00Z,2026-01-05T10:30:00Z,abc\n",
    );
    expect(result.ok).toBe(false);
    const err = result.errors.find((e) => e.code === "CSV_INVALID_NUMBER");
    expect(err?.path).toBe("line 3");
    expect(err?.message).toContain("close");
  });

  it("NaN, Infinity, empty and grouped numbers are all rejected as close", () => {
    for (const bad of ["NaN", "Infinity", "-Infinity", "", "1,000", "0x10", "12a"]) {
      const row = `2026-01-05T09:30:00Z,2026-01-05T10:00:00Z,2026-01-05T10:00:00Z,${bad.includes(",") ? `"${bad}"` : bad}\n`;
      const result = parse(header + row);
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => e.code === "CSV_INVALID_NUMBER")).toBe(true);
    }
  });

  it("bad number in an optional column is rejected; empty optional cell is fine", () => {
    const bad = parse(
      "open_at,close_at,available_at,close,volume\n" +
        "2026-01-05T09:30:00Z,2026-01-05T10:00:00Z,2026-01-05T10:00:00Z,101.25,lots\n",
    );
    expect(bad.ok).toBe(false);
    expect(bad.errors.some((e) => e.code === "CSV_INVALID_NUMBER" && e.message.includes("volume"))).toBe(true);

    const okEmpty = parse(
      "open_at,close_at,available_at,close,volume\n" +
        "2026-01-05T09:30:00Z,2026-01-05T10:00:00Z,2026-01-05T10:00:00Z,101.25,\n",
    );
    expect(okEmpty.ok).toBe(true);
  });

  it("timezone-less time -> validate's MISSING_TIMEZONE at the data line", () => {
    const result = parse(header + "2026-01-05T09:30:00,2026-01-05T10:00:00Z,2026-01-05T10:00:00Z,101.25\n");
    expect(result.ok).toBe(false);
    const err = result.errors.find((e) => e.code === "MISSING_TIMEZONE");
    expect(err?.path).toBe("line 2");
  });

  it("impossible calendar date -> INVALID_TIME at the data line", () => {
    const result = parse(header + "2026-02-30T09:30:00Z,2026-02-30T10:00:00Z,2026-02-30T10:00:00Z,101.25\n");
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "INVALID_TIME" && e.path === "line 2")).toBe(true);
  });

  it("available_at before close_at -> TIME_ORDER at the data line", () => {
    const result = parse(header + "2026-01-05T09:30:00Z,2026-01-05T10:00:00Z,2026-01-05T09:45:00Z,101.25\n");
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "TIME_ORDER" && e.path === "line 2")).toBe(true);
  });

  it("overlapping bars -> BARS_OVERLAP; non-increasing -> BARS_NOT_INCREASING", () => {
    const overlap = parse(
      header +
        goodRow +
        "2026-01-05T09:45:00Z,2026-01-05T10:15:00Z,2026-01-05T10:15:00Z,102\n",
    );
    expect(overlap.ok).toBe(false);
    expect(overlap.errors.some((e) => e.code === "BARS_OVERLAP" && e.path === "line 3")).toBe(true);

    const backwards = parse(
      header +
        goodRow +
        "2026-01-05T09:00:00Z,2026-01-05T09:30:00Z,2026-01-05T09:30:00Z,102\n",
    );
    expect(backwards.ok).toBe(false);
    expect(backwards.errors.some((e) => e.code === "BARS_NOT_INCREASING")).toBe(true);
  });

  it("wrong cell count -> CSV_CELL_COUNT at the line", () => {
    const result = parse(header + "2026-01-05T09:30:00Z,2026-01-05T10:00:00Z,101.25\n");
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "CSV_CELL_COUNT" && e.path === "line 2")).toBe(true);
  });

  it("empty text and header-only text -> CSV_EMPTY", () => {
    expect(parse("").errors[0]?.code).toBe("CSV_EMPTY");
    expect(parse(header).errors[0]?.code).toBe("CSV_EMPTY");
  });

  it("blank lines are skipped but physical line numbers are preserved", () => {
    const result = parse(
      header + "\n" + goodRow + "\n" + "2026-01-05T10:00:00Z,2026-01-05T10:30:00Z,2026-01-05T10:30:00Z,oops\n",
    );
    expect(result.ok).toBe(false);
    expect(result.errors.find((e) => e.code === "CSV_INVALID_NUMBER")?.path).toBe("line 5");
  });

  it("assembly errors keep JSON paths; CSV errors name their file", () => {
    const input = presetInput("WM-A");
    const badRef = buildInputFromCsv({
      series: [{ text: exportSeriesCsv(seriesById(input, "base-30m")), seriesId: "base-30m", timeframe: "30m" }],
      baseSeriesId: "base-30m",
      evaluation: { start: isoFromMs(input.evaluation.start), end: isoFromMs(input.evaluation.end) },
      indicators: [
        { id: "daily-sma-100", kind: "SMA", input: { seriesId: "daily", field: "close" }, period: 100 },
      ],
      strategy: {
        requiredIndicators: ["daily-sma-100"],
        signalTiming: "bar_close",
        executionTiming: "next_bar_open",
      },
    });
    expect(badRef.ok).toBe(false);
    expect(badRef.errors.some((e) => e.code === "MISSING_REFERENCE" && e.path.startsWith("indicators["))).toBe(true);

    const badCsv = buildInputFromCsv({
      series: [{ text: header + "2026-01-05T09:30:00,2026-01-05T10:00:00Z,2026-01-05T10:00:00Z,1\n", seriesId: "base-30m", timeframe: "30m" }],
      baseSeriesId: "base-30m",
      evaluation: { start: "2026-01-05T09:30:00Z", end: "2026-01-06T09:30:00Z" },
      indicators: [{ id: "sma-1", kind: "SMA", input: { seriesId: "base-30m", field: "close" }, period: 1 }],
      strategy: { requiredIndicators: ["sma-1"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
    });
    expect(badCsv.ok).toBe(false);
    expect(badCsv.errors.some((e) => e.code === "MISSING_TIMEZONE" && e.path === "base-30m:line 2")).toBe(true);
  });
});

describe("CSV report export (additional export; JSON stays authoritative)", () => {
  it("indicatorResults table carries WM-A truth values deterministically", () => {
    const report = analyzeWarmup(presetInput("WM-A"));
    const csv = exportReportCsv(report);
    expect(csv).toBe(exportIndicatorResultsCsv(report));
    expect(exportReportCsv(report)).toBe(csv);
    const lines = csv.trimEnd().split("\n");
    expect(lines[0]).toBe(
      "id,kind,timeframe,period,first_defined_at,first_usable_at,first_defined_index,usable_index,required_history_bars,stability_policy,status",
    );
    expect(lines[1]).toBe(
      "daily-sma-100,SMA,1D,100,2026-05-22T16:00:00Z,2026-05-22T16:00:00Z,99,99,100,FORMULA_ONLY,DEFINED",
    );
  });

  it("nulls become empty cells (WM-F1)", () => {
    const csv = exportReportCsv(analyzeWarmup(presetInput("WM-F1")));
    expect(csv).toContain("daily-sma-100,SMA,1D,100,,,");
    expect(csv).toContain("INSUFFICIENT_HISTORY");
  });
});
