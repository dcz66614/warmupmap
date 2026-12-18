// P051 Codex-confirmation coordinator repro probes (local behavioral
// test scripts, synthetic data only). Run from the repo root:
//   npx vite-node evidence/reviews/codex-confirm-repro.ts
// Covers: R4-2 kernel totality at extreme periods; R4-1 estimator
// envelope pricing + structured rejection; runtime run-cap reachability
// on a moderate hole-dense programmatic shape; envelope boundary.
import { computeIndicator } from "../../src/core/indicators";
import { analyzeWarmup } from "../../src/core/analyze";
import {
  estimateWorkingSetBytes,
  WORKING_SET_BUDGET_BYTES,
} from "../../src/core/availability";
import { buildGraph } from "../../src/core/graph";
import type { WarmupInput } from "../../src/core/types";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    pass += 1;
    console.log(`PASS ${name} ${detail}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name} ${detail}`);
  }
}

function bars(n: number, closeAt: (i: number) => number) {
  const out = [];
  const t0 = Date.UTC(2026, 0, 5, 9, 30);
  for (let i = 0; i < n; i += 1) {
    const openAt = t0 + i * 1_800_000;
    const closeAtMs = openAt + 1_800_000;
    out.push({ openAt, closeAt: closeAtMs, availableAt: closeAtMs, close: closeAt(i) });
  }
  return out;
}

const FIELD = { type: "field", seriesId: "base", field: "close" } as const;

function chainInput(
  n: number,
  nodes: number,
  closeAt: (i: number) => number,
  period = 2,
): WarmupInput {
  const indicators = [];
  for (let k = 0; k < nodes; k += 1) {
    indicators.push({
      id: `n${k}`,
      kind: "SMA" as const,
      input: k === 0 ? FIELD : { type: "indicator" as const, nodeId: `n${k - 1}` },
      period,
    });
  }
  const bs = bars(n, closeAt);
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: bs[0]!.openAt, end: bs[n - 1]!.closeAt },
    series: [{ id: "base", timeframe: "30m", bars: bs }],
    indicators,
    strategy: {
      requiredIndicators: [`n${nodes - 1}`],
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  } as WarmupInput;
}

// --- R4-2: kernel totality at extreme periods ---
const small = [10, 20, 30, 40, 50];
for (const period of [4294967296, 4294967297, 1e12, Number.POSITIVE_INFINITY, Number.NaN, 7, 5, 1]) {
  try {
    const out = computeIndicator(
      { id: "x", kind: "SMA", input: { type: "field" as const, seriesId: "s", field: "close" as const }, period },
      small,
    );
    check(`SMA period=${period} no-throw`, Array.isArray(out) && out.length === 5, JSON.stringify(out));
  } catch (e) {
    check(`SMA period=${period} no-throw`, false, String(e));
  }
}
for (const kind of ["EMA", "RSI_WILDER"] as const) {
  try {
    const out = computeIndicator(
      { id: "x", kind, input: { type: "field" as const, seriesId: "s", field: "close" as const }, period: 4294967296 },
      small,
    );
    check(`${kind} period=2^32 no-throw`, out.length === 5, JSON.stringify(out));
  } catch (e) {
    check(`${kind} period=2^32 no-throw`, false, String(e));
  }
}
// SMA semantics unchanged when period <= length (ring cap inactive).
{
  const out = computeIndicator(
    { id: "x", kind: "SMA", input: { type: "field" as const, seriesId: "s", field: "close" as const }, period: 3 },
    small,
  );
  check("SMA3 values", JSON.stringify(out) === JSON.stringify([null, null, 20, 30, 40]), JSON.stringify(out));
}
// analyzeWarmup programmatic period=2^32 (bypasses validate): no throw.
{
  const input = chainInput(10, 1, (i) => 100 + i, 4294967296);
  try {
    const report = analyzeWarmup(input);
    check("analyzeWarmup period=2^32 no-throw", typeof report.status === "string", report.status);
  } catch (e) {
    check("analyzeWarmup period=2^32 no-throw", false, String(e));
  }
}

// --- R4-1: envelope pricing + structured rejection ---
const holey = (i: number) => (i % 4 < 2 ? 1.7e308 : 1);
{
  const input = chainInput(200000, 256, holey);
  const g = buildGraph(input);
  if (!g.ok) throw new Error(`graph build failed for holey shape: ${JSON.stringify(g.errors).slice(0, 400)}`);
  const est = estimateWorkingSetBytes(input, g.graph);
  check(
    "holey-chain estimate over budget",
    est.estimatedBytes > WORKING_SET_BUDGET_BYTES,
    `estimatedBytes=${est.estimatedBytes} intervalBytes=${est.intervalBytes}`,
  );
  const report = analyzeWarmup(input);
  check(
    "holey-chain structured rejection",
    report.status === "INVALID_INPUT" &&
      report.warnings.some((w) => w.startsWith("WORKING_SET_TOO_LARGE")),
    report.warnings[0]?.slice(0, 120) ?? "",
  );
}
// Envelope boundary: closes exactly 1e15 stay flat-priced; just above flips.
{
  const inside = chainInput(1000, 8, () => 1e15);
  const gIn = buildGraph(inside);
  if (!gIn.ok) throw new Error("graph build failed (inside)");
  const estIn = estimateWorkingSetBytes(inside, gIn.graph);
  check("envelope inside flat pricing", estIn.intervalBytes === 8 * 512, `intervalBytes=${estIn.intervalBytes}`);

  const outside = chainInput(1000, 8, (i) => (i === 500 ? 1e15 * 1.0000000001 : 1e15));
  const gOut = buildGraph(outside);
  if (!gOut.ok) throw new Error("graph build failed (outside)");
  const estOut = estimateWorkingSetBytes(outside, gOut.graph);
  const expected = 8 * Math.ceil(1000 / 2) * 128 + Math.ceil(1000 / 2) * 128;
  check("envelope outside worst-case pricing", estOut.intervalBytes === expected, `intervalBytes=${estOut.intervalBytes} expected=${expected}`);
}
// Legal maximum stays far under budget (binary tree 255 nodes, 200k bars).
{
  const n = 200000;
  const bs = bars(n, (i) => 100 + (i % 97));
  const indicators = [];
  for (let k = 0; k < 255; k += 1) {
    indicators.push({
      id: `t${k}`,
      kind: "SMA" as const,
      input: k === 0 ? FIELD : { type: "indicator" as const, nodeId: `t${Math.floor((k - 1) / 2)}` },
      period: 2,
      minHistoryBars: 10000,
    });
  }
  const input = {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: bs[0]!.openAt, end: bs[n - 1]!.closeAt },
    series: [{ id: "base", timeframe: "30m", bars: bs }],
    indicators,
    strategy: { requiredIndicators: ["t254"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  } as WarmupInput;
  const g = buildGraph(input);
  if (!g.ok) throw new Error("graph build failed (tree)");
  const est = estimateWorkingSetBytes(input, g.graph);
  check("legal tree estimate under budget", est.estimatedBytes < WORKING_SET_BUDGET_BYTES, `estimatedBytes=${est.estimatedBytes}`);
}

// --- Runtime run-cap reachability: moderate hole-dense shape whose
// estimate passes but cumulative created runs may exceed the cap ---
{
  const input = chainInput(20000, 200, holey);
  const g = buildGraph(input);
  if (!g.ok) throw new Error("graph build failed (moderate holey)");
  const est = estimateWorkingSetBytes(input, g.graph);
  console.log(`INFO moderate-holey estimatedBytes=${est.estimatedBytes} budget=${WORKING_SET_BUDGET_BYTES} peakValueBytes=${est.peakValueBytes} seriesBytes=${est.seriesBytes} intervalBytes=${est.intervalBytes}`);
  const report = analyzeWarmup(input);
  console.log(`INFO moderate-holey status=${report.status} warning0=${report.warnings[0] ?? ""}`);
  check("moderate-holey no abort (structured outcome)", typeof report.status === "string", report.status);
}

// SMA2 chain with binding minHistoryBars: stable != full, so each
// node creates full + stable + effective run objects; cumulative
// created runs may exceed the runtime cap while the estimate passes.
{
  const bs = bars(20000, holey);
  const indicators = [];
  for (let k = 0; k < 200; k += 1) {
    indicators.push({
      id: `m${k}`,
      kind: "SMA" as const,
      input: k === 0 ? FIELD : { type: "indicator" as const, nodeId: `m${k - 1}` },
      period: 2,
      minHistoryBars: 50,
    });
  }
  const input = {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: bs[0]!.openAt, end: bs[19999]!.closeAt },
    series: [{ id: "base", timeframe: "30m", bars: bs }],
    indicators,
    strategy: { requiredIndicators: ["m199"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  } as WarmupInput;
  const g = buildGraph(input);
  if (!g.ok) throw new Error(`graph build failed (sma2mh chain): ${JSON.stringify(g.errors).slice(0, 300)}`);
  const est = estimateWorkingSetBytes(input, g.graph);
  console.log(`INFO sma2mh-chain estimatedBytes=${est.estimatedBytes} budget=${WORKING_SET_BUDGET_BYTES} intervalBytes=${est.intervalBytes}`);
  const report = analyzeWarmup(input);
  console.log(`INFO sma2mh-chain status=${report.status} warning0=${report.warnings[0] ?? ""}`);
  check("sma2mh-chain structured outcome (no abort/throw)", typeof report.status === "string", report.status);
}

// SMA1 identity chain with binding minHistoryBars: runs stay dense at
// every node and stable != full, so cumulative created runs (full +
// stable + effective objects) can exceed the runtime cap even when
// the estimate passes. Record the outcome either way.
{
  const bs = bars(20000, holey);
  const indicators = [];
  for (let k = 0; k < 200; k += 1) {
    indicators.push({
      id: `s${k}`,
      kind: "SMA" as const,
      input: k === 0 ? FIELD : { type: "indicator" as const, nodeId: `s${k - 1}` },
      period: 1,
      minHistoryBars: 50,
    });
  }
  const input = {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: bs[0]!.openAt, end: bs[19999]!.closeAt },
    series: [{ id: "base", timeframe: "30m", bars: bs }],
    indicators,
    strategy: { requiredIndicators: ["s199"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  } as WarmupInput;
  const g = buildGraph(input);
  if (!g.ok) throw new Error(`graph build failed (sma1 chain): ${JSON.stringify(g.errors).slice(0, 300)}`);
  const est = estimateWorkingSetBytes(input, g.graph);
  console.log(`INFO sma1-chain estimatedBytes=${est.estimatedBytes} budget=${WORKING_SET_BUDGET_BYTES} intervalBytes=${est.intervalBytes}`);
  const report = analyzeWarmup(input);
  console.log(`INFO sma1-chain status=${report.status} warning0=${report.warnings[0] ?? ""}`);
  check("sma1-chain structured outcome (no abort/throw)", typeof report.status === "string", report.status);
}

console.log(`SUMMARY pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
