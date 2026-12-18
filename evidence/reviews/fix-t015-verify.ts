// P051 FIX-T015 post-fix verification probes: the Codex-confirmation
// findings re-checked against the fixed code (the original
// codex-confirm-repro2/3 scripts assert the defects are present;
// this script asserts they are closed). Local behavioral test
// script, synthetic data only. Run from the repo root:
//   npx vite-node evidence/reviews/fix-t015-verify.ts
import { computeIndicator } from "../../src/core/indicators";
import { analyzeWarmup } from "../../src/core/analyze";
import { validateInput } from "../../src/core/validate";
import { executeAnalysis } from "../../src/worker/protocol";
import { exportReport } from "../../src/io/json";
import type { WarmupInput } from "../../src/core/types";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) pass += 1;
  else fail += 1;
  console.log(`${cond ? "PASS" : "FAIL"} ${name} ${detail}`);
}
function info(name: string, detail: string): void {
  console.log(`INFO ${name} ${detail}`);
}

const FIELD = { type: "field", seriesId: "base", field: "close" } as const;
const T0 = Date.UTC(2026, 0, 1, 0, 0);

function hourlyBars(closes: number[]) {
  return closes.map((close, i) => {
    const openAt = T0 + i * 3_600_000;
    const closeAt = openAt + 3_600_000;
    return { openAt, closeAt, availableAt: closeAt, close };
  });
}

function mkInput(
  bars: ReturnType<typeof hourlyBars>,
  indicators: WarmupInput["indicators"],
  required: string[],
  timeframe = "1h",
): WarmupInput {
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: bars[0]!.openAt, end: bars[bars.length - 1]!.closeAt },
    series: [{ id: "base", timeframe, bars }],
    indicators,
    strategy: {
      requiredIndicators: required,
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

function toRaw(input: WarmupInput): unknown {
  const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
  return {
    schema: input.schema,
    baseSeriesId: input.baseSeriesId,
    evaluation: { start: iso(input.evaluation.start), end: iso(input.evaluation.end) },
    series: input.series.map((s) => ({
      id: s.id,
      timeframe: s.timeframe,
      bars: s.bars.map((b) => ({
        openAt: iso(b.openAt),
        closeAt: iso(b.closeAt),
        availableAt: iso(b.availableAt),
        close: b.close,
      })),
    })),
    indicators: input.indicators.map((n) => ({
      id: n.id,
      kind: n.kind,
      input:
        n.input.type === "field"
          ? { seriesId: n.input.seriesId, field: n.input.field }
          : { nodeId: n.input.nodeId },
      period: n.period,
      ...(n.minHistoryBars !== undefined ? { minHistoryBars: n.minHistoryBars } : {}),
    })),
    strategy: input.strategy,
  };
}

// ---------- F2: RSI flat-tail underflow closed ----------
{
  const closes = [100, 101, ...Array.from({ length: 1099 }, () => 101)];
  const vals = computeIndicator({ id: "r", kind: "RSI_WILDER", input: FIELD, period: 2 }, closes);
  info("F2 RSI at 1075/1076/1100", `${vals[1075]} ${vals[1076]} ${vals[1100]}`);
  check("F2 RSI(2) stays 100 at index 1076 (was 50)", vals[1076] === 100 && vals[1100] === 100, "");

  const closes2 = [100, 102, 101, 103, 102, 104, ...Array.from({ length: 6000 }, () => 104)];
  const vals2 = computeIndicator({ id: "r5", kind: "RSI_WILDER", input: FIELD, period: 5 }, closes2);
  info("F2b RSI5 at 3306 / last", `${vals2[3306]} ${vals2[vals2.length - 1]}`);
  check(
    "F2b RSI(5) holds 75 on flat tail (was 74.987739 at 3306, 50 at end)",
    Math.abs((vals2[3306] as number) - 75) <= 1e-9 &&
      Math.abs((vals2[vals2.length - 1] as number) - 75) <= 1e-9,
    "",
  );

  const seed = computeIndicator({ id: "r", kind: "RSI_WILDER", input: FIELD, period: 2 }, [
    0,
    Number.MIN_VALUE,
    Number.MIN_VALUE,
  ]);
  check("F2c subnormal seed RSI(2) = 100 (was 50)", seed[2] === 100, JSON.stringify(seed));

  const tail100k = computeIndicator(
    { id: "r", kind: "RSI_WILDER", input: FIELD, period: 2 },
    [100, 101, ...Array.from({ length: 100_000 }, () => 101)],
  );
  check("F2d 100k-step flat tail stays 100", tail100k[tail100k.length - 1] === 100, "");
}

// ---------- N1: EMA stable form ----------
{
  const vals = computeIndicator(
    { id: "e", kind: "EMA", input: FIELD, period: 3 },
    Array.from({ length: 5 }, () => Number.MIN_VALUE),
  );
  info("N1 EMA3 MIN values", JSON.stringify(vals));
  check("N1 EMA(3) preserves MIN_VALUE (was [.., MIN, 0, 0])", vals[3] === Number.MIN_VALUE && vals[4] === Number.MIN_VALUE, "");
}

// ---------- F3/N2: label caps ----------
{
  const bars = hourlyBars([1, 2]);
  const bigLabel = "x".repeat(64 * 1024 * 1024);
  const input = mkInput(bars, [{ id: "s", kind: "SMA", input: FIELD, period: 1 }], ["s"], bigLabel);
  const v = validateInput(toRaw(input));
  check(
    "F3 64MiB timeframe rejected LABEL_TOO_LONG (was validate-legal)",
    !v.ok && v.errors.some((e) => e.code === "LABEL_TOO_LONG" && e.path === "series[0].timeframe"),
    v.ok ? "ok" : v.errors.map((e) => e.code).join(","),
  );
  // Programmatic path still completes (streaming digest).
  const report = analyzeWarmup(input);
  check("F3 programmatic 64MiB-label analysis READY (streaming digest)", report.status === "READY", report.status);

  const indicators = Array.from({ length: 200 }, (_, k) => ({
    id: `s${k}`.padEnd(128, "x"),
    kind: "SMA" as const,
    input: FIELD,
    period: 1,
  }));
  const capped = mkInput(bars, indicators, [indicators[0]!.id], "t".repeat(64));
  const v2 = validateInput(toRaw(capped));
  check("N2 200 nodes at label caps validate", v2.ok, v2.ok ? "" : JSON.stringify(v2.errors).slice(0, 200));
  const report2 = analyzeWarmup(capped);
  let exported: string | null = null;
  try {
    exported = exportReport(report2);
  } catch {
    exported = null;
  }
  check(
    "N2 exportReport succeeds and parses at label caps (was RangeError)",
    exported !== null && (JSON.parse(exported) as { indicatorResults: unknown[] }).indicatorResults.length === 200,
    exported === null ? "threw" : `length=${exported.length}`,
  );
}

// ---------- F6: programmatic timestamps ----------
{
  const input = mkInput(hourlyBars([1, 2, 3]), [{ id: "s", kind: "SMA", input: FIELD, period: 1 }], ["s"]);
  const broken: WarmupInput = {
    ...input,
    evaluation: { start: 9_000_000_000_000_000, end: input.evaluation.end },
  };
  const out = await executeAnalysis(broken);
  info("F6 executeAnalysis outcome", JSON.stringify(out).slice(0, 200));
  check(
    "F6 structured YEAR_OUT_OF_RANGE (was RangeError throw)",
    !out.ok && out.errors[0]!.code === "YEAR_OUT_OF_RANGE",
    "",
  );
  const nanInput: WarmupInput = {
    ...input,
    series: [
      {
        ...input.series[0]!,
        bars: input.series[0]!.bars.map((b, i) => (i === 0 ? { ...b, openAt: Number.NaN } : b)),
      },
    ],
  };
  const outNan = await executeAnalysis(nanInput);
  check(
    "F6 NaN openAt structured INVALID_TIME",
    !outNan.ok && outNan.errors[0]!.code === "INVALID_TIME",
    JSON.stringify(outNan).slice(0, 160),
  );
  const frac: WarmupInput = {
    ...input,
    evaluation: { start: input.evaluation.start + 0.5, end: input.evaluation.end },
  };
  const outFrac = await executeAnalysis(frac);
  check(
    "F6 fractional epoch structured INVALID_TIME (was silent truncation)",
    !outFrac.ok && outFrac.errors[0]!.code === "INVALID_TIME",
    "",
  );
}

console.log(`SUMMARY pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
