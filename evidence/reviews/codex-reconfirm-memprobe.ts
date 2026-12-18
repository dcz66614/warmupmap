// P051 FIX-T015 re-confirmation memory probes (512 MiB heap cap).
// Authorized defensive review, local synthetic shapes only.
// Bundle + run:
//   esbuild evidence/reviews/codex-reconfirm-memprobe.ts --bundle \
//     --platform=node --format=esm --outfile=/tmp/rc-memprobe.mjs
//   node --max-old-space-size=512 /tmp/rc-memprobe.mjs <mode>
import { analyzeWarmup } from "../../src/core/analyze";
import { executeAnalysis } from "../../src/worker/protocol";
import type { IndicatorNode, WarmupInput } from "../../src/core/types";

const mode = process.argv[2] ?? "";
const T0 = Date.UTC(2026, 0, 5, 9, 30);

function bars(n: number, closeAt: (i: number) => number) {
  return Array.from({ length: n }, (_, i) => {
    const openAt = T0 + i * 60_000;
    const closeAtMs = openAt + 60_000;
    return { openAt, closeAt: closeAtMs, availableAt: closeAtMs, close: closeAt(i) };
  });
}

function smallInput(timeframe: string): WarmupInput {
  const bs = bars(2, (i) => i + 1);
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: bs[0]!.openAt, end: bs[bs.length - 1]!.closeAt },
    series: [{ id: "base", timeframe, bars: bs }],
    indicators: [
      { id: "s", kind: "SMA", input: { type: "field", seriesId: "base", field: "close" }, period: 1 },
    ],
    strategy: {
      requiredIndicators: ["s"],
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

if (mode === "worker500k") {
  const bs = bars(200_000, (i) => 100 + (i % 17));
  const bs2 = bars(150_000, (i) => 50 + (i % 13));
  const bs3 = bars(150_000, (i) => 25 + (i % 7));
  const input: WarmupInput = {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: bs[0]!.openAt, end: bs[bs.length - 1]!.closeAt },
    series: [
      { id: "base", timeframe: "1m", bars: bs },
      { id: "s2", timeframe: "5m", bars: bs2 },
      { id: "s3", timeframe: "15m", bars: bs3 },
    ],
    indicators: [
      { id: "a", kind: "SMA", input: { type: "field", seriesId: "base", field: "close" }, period: 20 },
      { id: "b", kind: "EMA", input: { type: "field", seriesId: "s2", field: "close" }, period: 20 },
      { id: "c", kind: "RSI_WILDER", input: { type: "field", seriesId: "s3", field: "close" }, period: 14 },
    ],
    strategy: {
      requiredIndicators: ["a", "b", "c"],
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
  const outcome = await executeAnalysis(input);
  console.log(JSON.stringify({
    mode,
    ok: outcome.ok,
    status: outcome.ok ? outcome.report.status : "ERROR",
    sig: outcome.ok ? outcome.report.firstSignalBar?.index : null,
    digest: outcome.ok ? outcome.report.inputDigest : null,
  }));
  process.exit(outcome.ok && outcome.report.status === "READY" ? 0 : 1);
} else if (mode === "digest64x" || mode === "digest64esc" || mode === "digest16esc" || mode === "digest96esc" || mode === "digest128x") {
  const mib = mode === "digest16esc" ? 16 : mode === "digest96esc" ? 96 : mode === "digest128x" ? 128 : 64;
  const ch = mode.endsWith("x") ? "x" : "\u0001";
  const input = smallInput(ch.repeat(mib * 1024 * 1024));
  const report = analyzeWarmup(input);
  console.log(JSON.stringify({
    mode,
    status: report.status,
    sig: report.firstSignalBar?.index ?? null,
    digest: report.inputDigest.slice(0, 16),
  }));
  process.exit(report.status === "READY" ? 0 : 1);
} else if (mode === "overbudget") {
  // Holey-chain estimate > budget (R4-1 shape) + an 8 MiB
  // escape-heavy label: the rejection must be structural and the
  // rejection report's digest must not abort the heap.
  const bs = bars(200_000, (i) => (i % 4 < 2 ? 1.7e308 : 1));
  const indicators: IndicatorNode[] = Array.from({ length: 256 }, (_, i) => ({
    id: `n${i}`,
    kind: "SMA",
    period: 2,
    input: i === 0
      ? { type: "field", seriesId: "base", field: "close" }
      : { type: "indicator", nodeId: `n${i - 1}` },
  }));
  const input: WarmupInput = {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: bs[0]!.openAt, end: bs[bs.length - 1]!.closeAt },
    series: [{ id: "base", timeframe: "\u0001".repeat(8 * 1024 * 1024), bars: bs }],
    indicators,
    strategy: {
      requiredIndicators: ["n255"],
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
  const report = analyzeWarmup(input);
  console.log(JSON.stringify({
    mode,
    status: report.status,
    warning0: (report.warnings[0] ?? "").slice(0, 120),
    digest: report.inputDigest.slice(0, 16),
  }));
  process.exit(report.status === "INVALID_INPUT" ? 0 : 1);
} else {
  console.error(`unknown mode ${mode}`);
  process.exit(2);
}
