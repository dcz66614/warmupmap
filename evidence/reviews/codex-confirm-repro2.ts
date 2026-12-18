// P051 Codex-confirmation round-1 finding reproduction probes.
// Local behavioral test scripts, synthetic data only. Run from repo root:
//   npx vite-node evidence/reviews/codex-confirm-repro2.ts [digest]
// The optional "digest" mode runs only the F3 heap-shape probe (run it
// under NODE_OPTIONS=--max-old-space-size=512 to test the gate cap).
import { computeIndicator } from "../../src/core/indicators";
import { analyzeWarmup } from "../../src/core/analyze";
import { validateInput } from "../../src/core/validate";
import { executeAnalysis } from "../../src/worker/protocol";
import type { RawWarmupInput, WarmupInput } from "../../src/core/types";

const mode = process.argv[2] ?? "all";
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

function hourlyBars(closes: number[], delay0Ms = 0) {
  const t0 = Date.UTC(2026, 0, 1, 0, 0);
  return closes.map((close, i) => {
    const openAt = t0 + i * 3_600_000;
    const closeAt = openAt + 3_600_000;
    return {
      openAt,
      closeAt,
      availableAt: closeAt + (i === 0 ? delay0Ms : 0),
      close,
    };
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

function toRaw(input: WarmupInput): RawWarmupInput {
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

if (mode === "all") {
  // ---------- F1: SMA sliding-sum residue vs window-local mean ----------
  {
    const closes = [1e15, 0.3, 1e-25, 0, 1e-25];
    const node = { id: "s", kind: "SMA" as const, input: FIELD, period: 2, minHistoryBars: 4 };
    const vals = computeIndicator(node, closes);
    const exactAt3 = (1e-25 + 0) / 2;
    info("F1 SMA2 values", JSON.stringify(vals));
    info("F1 exact window mean at 3", String(exactAt3));
    check("F1 kernel value at 3 differs from exact window mean", vals[3] !== exactAt3, `kernel=${vals[3]} exact=${exactAt3}`);
    check("F1 abs error within documented history-scale bound 0.0625", Math.abs((vals[3] ?? 0) - exactAt3) <= 0.0625, `err=${Math.abs((vals[3] ?? 0) - exactAt3)}`);
    const vals0 = computeIndicator(node, [0, 0.3, 1e-25, 0, 1e-25]);
    check("F1 bar0 perturbation changes kernel value at 3", vals0[3] === exactAt3 && vals[3] !== vals0[3], `with0=${vals0[3]}`);

    const delayed = hourlyBars(closes, 9 * 3_600_000); // bar0 available 10:00Z
    const input = mkInput(delayed, [node], ["s"]);
    const v = validateInput(toRaw(input));
    check("F1 input validate-legal", v.ok, v.ok ? "" : JSON.stringify(v.errors).slice(0, 200));
    const report = analyzeWarmup(input);
    const input0 = mkInput(hourlyBars([0, 0.3, 1e-25, 0, 1e-25], 9 * 3_600_000), [node], ["s"]);
    const report0 = analyzeWarmup(input0);
    const fields = (r: typeof report) =>
      JSON.stringify({
        status: r.status,
        gate: r.strategyEffectiveAt,
        sig: r.firstSignalBar?.index ?? null,
        exec: r.firstExecutableBar?.index ?? null,
        lost: r.warmupLostBars,
        results: r.indicatorResults.map((x) => [x.status, x.firstDefinedAt, x.firstUsableAt]),
      });
    info("F1 report fields (bar0=1e15)", fields(report));
    check("F1 report fields invariant under bar0 perturbation", fields(report) === fields(report0), fields(report0));
    check("F1 gate at 04:00Z sig=3 exec=4", report.firstSignalBar?.index === 3 && report.firstExecutableBar?.index === 4, "");
  }

  // ---------- F2: RSI Wilder underflow ----------
  {
    const closes = [100, 101, ...Array.from({ length: 1099 }, () => 101)];
    const node = { id: "r", kind: "RSI_WILDER" as const, input: FIELD, period: 2 };
    const vals = computeIndicator(node, closes);
    info("F2 RSI at 2/1075/1076/1100", `${vals[2]} ${vals[1075]} ${vals[1076]} ${vals[1100]}`);
    check("F2 RSI starts at 100", vals[2] === 100, "");
    check("F2 RSI flips to 50 by index 1100 (underflow)", vals[1100] === 50, `v1100=${vals[1100]}`);
    // Exact-arithmetic expectation: avgGain = 0.5 * (1/2)^(k) > 0, avgLoss = 0 => RSI 100.
    // Report-level invariance: RSI node required; compare against a rescaled
    // expectation only through report fields (definedness-driven).
    const bars = hourlyBars(closes);
    const report = analyzeWarmup(mkInput(bars, [node], ["r"]));
    info("F2 report", `status=${report.status} sig=${report.firstSignalBar?.index} lost=${report.warmupLostBars} rsiStatus=${report.indicatorResults[0]?.status}`);
    check("F2 report READY with signal at first defined index 2", report.status === "READY" && report.firstSignalBar?.index === 2, "");
    // Ratio-preservation variant: RS=3 initially (RSI 75), then flat.
    const closes2 = [100, 102, 101, 103, 102, 104, ...Array.from({ length: 6000 }, () => 104)];
    const node5 = { id: "r5", kind: "RSI_WILDER" as const, input: FIELD, period: 5 };
    const vals2 = computeIndicator(node5, closes2);
    info("F2b RSI5 at 5 / last", `${vals2[5]} ${vals2[vals2.length - 1]}`);
    check("F2b RSI5 initial 75", vals2[5] === 75, "");
    check("F2b RSI5 decays to 50 on flat tail (ratio lost)", vals2[vals2.length - 1] === 50, `last=${vals2[vals2.length - 1]}`);
  }

  // ---------- F5: period-1 depStart refinement vs ADR-002 wording ----------
  {
    const closes = [10, 11, 12, 13, 14, 15];
    for (const kind of ["EMA", "RSI_WILDER"] as const) {
      const node = { id: "p1", kind, input: FIELD, period: 1, minHistoryBars: 4 };
      const report = analyzeWarmup(mkInput(hourlyBars(closes, 9 * 3_600_000), [node], ["p1"]));
      info(`F5 ${kind}(1)`, `status=${report.status} sig=${report.firstSignalBar?.index} exec=${report.firstExecutableBar?.index} lost=${report.warmupLostBars} fua=${report.indicatorResults[0]?.firstUsableAt}`);
      check(`F5 ${kind}(1) gate ignores late bar0 (N3 refinement)`, report.firstSignalBar?.index === 3 && report.warmupLostBars === 3, "");
    }
    // Contrast: EMA(2) keeps full-prefix rule -> postponed by late bar0.
    const node2 = { id: "e2", kind: "EMA" as const, input: FIELD, period: 2, minHistoryBars: 4 };
    const report2 = analyzeWarmup(mkInput(hourlyBars(closes, 9 * 3_600_000), [node2], ["e2"]));
    info("F5 EMA(2) contrast", `status=${report2.status} sig=${report2.firstSignalBar?.index} lost=${report2.warmupLostBars}`);
    check("F5 EMA(2) postponed by late bar0 (full prefix)", report2.firstSignalBar?.index === undefined || report2.firstSignalBar === null || report2.warmupLostBars === 6, `sig=${report2.firstSignalBar?.index}`);
  }

  // ---------- F6: programmatic Worker timestamp RangeError ----------
  {
    const bars = hourlyBars([1, 2, 3]);
    const input = mkInput(bars, [{ id: "s", kind: "SMA", input: FIELD, period: 1 }], ["s"]);
    const broken: WarmupInput = {
      ...input,
      evaluation: { start: 9_000_000_000_000_000, end: input.evaluation.end },
    };
    try {
      const out = await executeAnalysis(broken);
      info("F6 executeAnalysis outcome", JSON.stringify(out).slice(0, 300));
      check("F6 structured outcome (no throw)", true, "");
    } catch (e) {
      info("F6 executeAnalysis threw", `${(e as Error).name}: ${(e as Error).message}`);
      check("F6 structured outcome (no throw)", false, `${(e as Error).name}: ${(e as Error).message}`);
    }
    // Raw JSON path cannot reach it: validate rejects year-out-of-range text.
    const raw = toRaw(input);
    raw.evaluation.start = "9999-12-31T23:00:00-02:00";
    const v = validateInput(raw);
    check("F6 raw year-overflow rejected by validate", !v.ok && v.errors.some((e) => e.code === "YEAR_OUT_OF_RANGE"), v.ok ? "ok" : v.errors.map((e) => e.code).join(","));
  }
}

if (mode === "digest" || mode === "all") {
  // ---------- F3: digest transient on accepted JSON (64 MiB timeframe) ----------
  const bars = hourlyBars([1, 2]);
  const bigLabel = "x".repeat(64 * 1024 * 1024);
  const input = mkInput(bars, [{ id: "s", kind: "SMA", input: FIELD, period: 1 }], ["s"], bigLabel);
  const v = validateInput(toRaw(input));
  check("F3 input validate-legal (64MiB timeframe label)", v.ok, v.ok ? "" : JSON.stringify(v.errors).slice(0, 200));
  const t0 = Date.now();
  const report = analyzeWarmup(input);
  info("F3 analyzeWarmup", `status=${report.status} sig=${report.firstSignalBar?.index} exec=${report.firstExecutableBar?.index} ms=${Date.now() - t0}`);
  check("F3 READY report produced", report.status === "READY" && report.firstSignalBar?.index === 0 && report.firstExecutableBar?.index === 1, report.status);
}

console.log(`SUMMARY pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
