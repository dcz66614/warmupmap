// P051 Codex-confirmation round-2 new-finding reproduction probes.
// Local behavioral test scripts, synthetic data only. Run from repo root:
//   npx vite-node evidence/reviews/codex-confirm-repro3.ts [worker500k]
// "worker500k" mode runs only the F3 Worker-path 500k-bar probe (run it
// under NODE_OPTIONS=--max-old-space-size=512 to test the gate cap).
import { computeIndicator } from "../../src/core/indicators";
import { analyzeWarmup } from "../../src/core/analyze";
import { validateInput } from "../../src/core/validate";
import { executeAnalysis } from "../../src/worker/protocol";
import { exportReport } from "../../src/io/json";
import type { WarmupInput } from "../../src/core/types";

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
const T0 = Date.UTC(2026, 0, 5, 9, 30);

function bars(n: number, closeAt: (i: number) => number, stepMs = 60_000) {
  return Array.from({ length: n }, (_, i) => {
    const openAt = T0 + i * stepMs;
    const closeAtMs = openAt + stepMs;
    return { openAt, closeAt: closeAtMs, availableAt: closeAtMs, close: closeAt(i) };
  });
}

function mk(
  bs: ReturnType<typeof bars>,
  indicators: WarmupInput["indicators"],
  required: string[],
  timeframe = "1m",
): WarmupInput {
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: bs[0]!.openAt, end: bs[bs.length - 1]!.closeAt },
    series: [{ id: "base", timeframe, bars: bs }],
    indicators,
    strategy: {
      requiredIndicators: required,
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

if (mode === "all") {
  // ---------- N1: EMA(3) on constant Number.MIN_VALUE ----------
  {
    const node = { id: "e", kind: "EMA" as const, input: FIELD, period: 3 };
    const vals = computeIndicator(node, Array.from({ length: 5 }, () => Number.MIN_VALUE));
    info("N1 EMA3 MIN values", JSON.stringify(vals));
    check("N1 EMA3 seed is MIN", vals[2] === Number.MIN_VALUE, `v2=${vals[2]}`);
    check("N1 EMA3 decays to 0 (finding reproduced)", vals[3] === 0 && vals[4] === 0, `v3=${vals[3]} v4=${vals[4]}`);
    // Stable formulation comparison: ema += alpha*(v-ema) preserves MIN.
    const alpha = 2 / (3 + 1);
    let ema = Number.MIN_VALUE;
    ema += alpha * (Number.MIN_VALUE - ema);
    check("N1 stable formulation preserves MIN", ema === Number.MIN_VALUE, `ema=${ema}`);
    // Report invariance.
    const report = analyzeWarmup(mk(bars(5, () => Number.MIN_VALUE), [node], ["e"]));
    check("N1 report READY sig=2", report.status === "READY" && report.firstSignalBar?.index === 2, report.status);
    // RSI seed subnormal case from round 2: [0, MIN, MIN] RSI(2) should be 100.
    const rsi = computeIndicator(
      { id: "r", kind: "RSI_WILDER", input: FIELD, period: 2 },
      [0, Number.MIN_VALUE, Number.MIN_VALUE],
    );
    info("N1b RSI2 seed MIN", JSON.stringify(rsi));
    check("N1b RSI2 seed rounds gain to 0 -> 50 (finding reproduced)", rsi[2] === 50, `rsi2=${rsi[2]}`);
  }

  // ---------- N2: exportReport RangeError on legal input ----------
  {
    const label = "x".repeat(3 * 1024 * 1024);
    const indicators = Array.from({ length: 200 }, (_, k) => ({
      id: `s${k}`,
      kind: "SMA" as const,
      input: FIELD,
      period: 1,
    }));
    const input = mk(bars(2, (i) => i + 1), indicators, ["s0"], label);
    const raw = {
      schema: input.schema,
      baseSeriesId: input.baseSeriesId,
      evaluation: {
        start: new Date(input.evaluation.start).toISOString(),
        end: new Date(input.evaluation.end).toISOString(),
      },
      series: input.series.map((s) => ({
        id: s.id,
        timeframe: s.timeframe,
        bars: s.bars.map((b) => ({
          openAt: new Date(b.openAt).toISOString(),
          closeAt: new Date(b.closeAt).toISOString(),
          availableAt: new Date(b.availableAt).toISOString(),
          close: b.close,
        })),
      })),
      indicators: indicators.map((n) => ({
        id: n.id,
        kind: n.kind,
        input: { seriesId: "base", field: "close" as const },
        period: n.period,
      })),
      strategy: input.strategy,
    };
    const v = validateInput(raw);
    check("N2 input validate-legal (3MiB label, 200 nodes)", v.ok, v.ok ? "" : JSON.stringify(v.errors).slice(0, 200));
    const report = analyzeWarmup(input);
    check("N2 analysis READY", report.status === "READY", report.status);
    try {
      const json = exportReport(report);
      info("N2 exportReport", `ok length=${json.length}`);
      check("N2 exportReport throws RangeError (finding reproduced)", false, "export succeeded");
    } catch (e) {
      info("N2 exportReport threw", `${(e as Error).name}: ${(e as Error).message}`);
      check("N2 exportReport throws RangeError (finding reproduced)", (e as Error).name === "RangeError", (e as Error).message);
    }
  }

  // ---------- F6 siblings: exportReport throw + fractional epoch ----------
  {
    const input = mk(bars(3, (i) => i + 1), [{ id: "s", kind: "SMA", input: FIELD, period: 1 }], ["s"]);
    const broken: WarmupInput = {
      ...input,
      evaluation: { start: 9_000_000_000_000_000, end: input.evaluation.end },
    };
    const report = analyzeWarmup(broken);
    info("F6b analyzeWarmup direct", `status=${report.status}`);
    try {
      exportReport(report);
      check("F6b exportReport throws on out-of-range epoch (finding reproduced)", false, "export succeeded");
    } catch (e) {
      check("F6b exportReport throws on out-of-range epoch (finding reproduced)", (e as Error).name === "RangeError", (e as Error).message);
    }
    const frac: WarmupInput = {
      ...input,
      evaluation: { start: input.evaluation.start + 0.5, end: input.evaluation.end },
    };
    const out = await executeAnalysis(frac);
    info("F6c fractional epoch via Worker", JSON.stringify(out).slice(0, 240));
  }
}

if (mode === "worker500k" || mode === "all") {
  // ---------- F3 scope: legal 500k bars (3 series) through Worker ----------
  const bs = bars(200_000, (i) => 100 + (i % 17));
  const bs2 = bars(150_000, (i) => 50 + (i % 13));
  const bs3 = bars(150_000, (i) => 25 + (i % 7));
  const indicators = [
    { id: "a", kind: "SMA" as const, input: FIELD, period: 20 },
    { id: "b", kind: "EMA" as const, input: { type: "field" as const, seriesId: "s2", field: "close" as const }, period: 20 },
    { id: "c", kind: "RSI_WILDER" as const, input: { type: "field" as const, seriesId: "s3", field: "close" as const }, period: 14 },
  ];
  const input: WarmupInput = {
    ...mk(bs, indicators, ["a", "b", "c"]),
    series: [
      { id: "base", timeframe: "1m", bars: bs },
      { id: "s2", timeframe: "5m", bars: bs2 },
      { id: "s3", timeframe: "15m", bars: bs3 },
    ],
  };
  const t0 = Date.now();
  const direct = analyzeWarmup(input);
  info("F3w direct analyzeWarmup 500k", `status=${direct.status} sig=${direct.firstSignalBar?.index} ms=${Date.now() - t0}`);
  check("F3w direct completes READY", direct.status === "READY", direct.status);
  const t1 = Date.now();
  const viaWorker = await executeAnalysis(input);
  info("F3w executeAnalysis 500k", `${JSON.stringify(viaWorker).slice(0, 200)} ms=${Date.now() - t1}`);
  check("F3w Worker pipeline completes", typeof viaWorker === "object" && viaWorker !== null, "");
}

console.log(`SUMMARY pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
