// Benchmark core runner (P051-T011): builds the two §9.3 synthetic
// workloads and times `analyzeWarmup` directly. This file is TypeScript
// and is bundled to a temporary .mjs by scripts/benchmark.mjs (esbuild,
// lockfile-pinned via Vite) so the measured code is exactly src/core —
// no reimplementation. Timing uses performance.now() for wall-clock and
// process.cpuUsage() deltas for CPU time; both are reported per run.
// Input generation is outside the timed region and identical for every
// run (analyzeWarmup is pure and does not mutate its input). The
// large tier additionally times the shipped worker pipeline
// (executeAnalysis, which re-validates before analyzing) as an
// informational p50/max pair; the §9.3 gate object remains the
// core analysis (FIX-T012 P3).
import { analyzeWarmup } from "../src/core/analyze";
import type {
  Bar,
  IndicatorKind,
  IndicatorNode,
  Series,
  WarmupInput,
} from "../src/core/types";
import { executeAnalysis } from "../src/worker/protocol";

const MINUTE_MS = 60_000;
const T0 = Date.UTC(2026, 0, 5, 9, 30, 0);

function close(i: number): number {
  return Math.round((100 + 4 * Math.sin(i / 9) + (i % 97) * 0.07) * 100) / 100;
}

/** Contiguous 30-minute base bars starting at T0. */
function buildBase(count: number): Series {
  const bars: Bar[] = [];
  for (let i = 0; i < count; i += 1) {
    const openAt = T0 + i * 30 * MINUTE_MS;
    const closeAt = openAt + 30 * MINUTE_MS;
    bars.push({ openAt, closeAt, availableAt: closeAt, close: close(i) });
  }
  return { id: "base-30m", timeframe: "30m", bars };
}

/** Informative bars each spanning `ratio` base bars, available at close. */
function buildInformative(count: number, ratio: number): Series {
  const bars: Bar[] = [];
  for (let i = 0; i < count; i += 1) {
    const openAt = T0 + i * ratio * 30 * MINUTE_MS;
    const closeAt = openAt + ratio * 30 * MINUTE_MS;
    bars.push({
      openAt,
      closeAt,
      availableAt: closeAt,
      close: close(i * ratio + ratio - 1),
    });
  }
  return { id: "informative", timeframe: "1D", bars };
}

const KINDS: IndicatorKind[] = ["SMA", "EMA", "RSI_WILDER"];

/** One indicator chain: field input, then indicator-to-indicator links. */
function buildChain(
  prefix: string,
  seriesId: string,
  length: number,
  periods: number[],
): IndicatorNode[] {
  const nodes: IndicatorNode[] = [];
  for (let i = 0; i < length; i += 1) {
    nodes.push({
      id: `${prefix}-${i}`,
      kind: KINDS[i % KINDS.length] as IndicatorKind,
      input:
        i === 0
          ? { type: "field", seriesId, field: "close" }
          : { type: "indicator", nodeId: `${prefix}-${i - 1}` },
      period: periods[i % periods.length] as number,
    });
  }
  return nodes;
}

function buildWorkload(
  baseBars: number,
  informativeBars: number,
  chainCount: number,
): WarmupInput {
  const ratio = baseBars / informativeBars;
  const base = buildBase(baseBars);
  const informative = buildInformative(informativeBars, ratio);
  const indicators: IndicatorNode[] = [];
  const required: string[] = [];
  for (let c = 0; c < chainCount; c += 1) {
    const onInformative = c % 2 === 0;
    const chain = buildChain(
      `chain-${c}`,
      onInformative ? "informative" : "base-30m",
      8,
      onInformative ? [200, 100, 50, 20, 14, 10, 5, 5] : [500, 200, 100, 50, 20, 14, 10, 5],
    );
    indicators.push(...chain);
    required.push(`chain-${c}-7`);
  }
  const first = base.bars[0] as Bar;
  const last = base.bars[base.bars.length - 1] as Bar;
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base-30m",
    evaluation: { start: first.openAt, end: last.closeAt },
    series: [base, informative],
    indicators,
    strategy: {
      requiredIndicators: required,
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

type RunTiming = { wallMs: number; cpuMs: number };

function timeRuns(input: WarmupInput, warmupRuns: number, runs: number) {
  for (let i = 0; i < warmupRuns; i += 1) analyzeWarmup(input);
  const timings: RunTiming[] = [];
  let status = "";
  let digest = "";
  for (let i = 0; i < runs; i += 1) {
    const cpuStart = process.cpuUsage();
    const wallStart = performance.now();
    const report = analyzeWarmup(input);
    const wallMs = performance.now() - wallStart;
    const cpu = process.cpuUsage(cpuStart);
    timings.push({ wallMs, cpuMs: (cpu.user + cpu.system) / 1000 });
    status = report.status;
    digest = report.inputDigest;
  }
  return { timings, status, digest };
}

function stats(values: number[]): { p50: number; p95: number; max: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q: number): number =>
    sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] as number;
  return { p50: pick(0.5), p95: pick(0.95), max: sorted[sorted.length - 1] as number };
}

const tiers = [
  {
    id: "large-50k",
    label: "50,000 base + 10,000 informative + 32 indicator nodes",
    baseBars: 50_000,
    informativeBars: 10_000,
    chains: 4,
    targetP95Ms: 2000,
  },
  {
    id: "medium-10k",
    label: "10,000 base + 2,000 informative + 16 indicator nodes",
    baseBars: 10_000,
    informativeBars: 2_000,
    chains: 2,
    targetP95Ms: 500,
  },
];

/**
 * Worker-pipeline timing (FIX-T012 P3 observation): executeAnalysis
 * re-validates the input (inputToRaw -> validateInput) before
 * analyzeWarmup, so the shipped pipeline costs slightly more than
 * the core analysis the §9.3 gate measures. Informational only —
 * the gate object stays analyzeWarmup. 2 warmup + 10 timed runs,
 * wall-clock only.
 */
async function timePipeline(input: WarmupInput, warmupRuns: number, runs: number) {
  for (let i = 0; i < warmupRuns; i += 1) await executeAnalysis(input);
  const wallMs: number[] = [];
  let ok = false;
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    const outcome = await executeAnalysis(input);
    wallMs.push(performance.now() - start);
    ok = outcome.ok;
  }
  const s = stats(wallMs);
  return {
    warmupRuns,
    runs,
    ok,
    wallClockMs: { p50: s.p50, max: s.max },
    rawWallMs: wallMs,
  };
}

const results = await Promise.all(tiers.map(async (tier) => {
  const genStart = performance.now();
  const input = buildWorkload(tier.baseBars, tier.informativeBars, tier.chains);
  const genMs = performance.now() - genStart;
  const runsStart = performance.now();
  const { timings, status, digest } = timeRuns(input, 3, 30);
  const runsMs = performance.now() - runsStart;
  const wall = stats(timings.map((t) => t.wallMs));
  const cpu = stats(timings.map((t) => t.cpuMs));
  // Pipeline timing on the large tier only (one tier, FIX-T012 P3).
  const pipeline = tier.id === "large-50k" ? await timePipeline(input, 2, 10) : null;
  return {
    id: tier.id,
    label: tier.label,
    baseBars: tier.baseBars,
    informativeBars: tier.informativeBars,
    indicatorNodes: input.indicators.length,
    requiredIndicators: input.strategy.requiredIndicators.length,
    targetP95Ms: tier.targetP95Ms,
    reportStatus: status,
    inputDigest: digest,
    warmupRuns: 3,
    runs: 30,
    wallClockMs: wall,
    cpuTimeMs: cpu,
    p95WithinTarget: wall.p95 <= tier.targetP95Ms,
    rawTimings: timings,
    pipeline,
    note:
      `input generation excluded from timing (workload built once in ${genMs.toFixed(0)} ms; ` +
      `timed region is analyzeWarmup only, ${runsMs.toFixed(0)} ms total incl. warmup and timed runs)`,
  };
}));

process.stdout.write(`${JSON.stringify({ tiers: results }, null, 2)}\n`);
