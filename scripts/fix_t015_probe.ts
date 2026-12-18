// FIX-T015 memory probe (Codex-confirmation F3): shapes that
// aborted a 512 MiB heap before the streaming digest. Run
// bundled, under the heap cap, by tests/core/fix-t015.test.ts:
//
//   node --max-old-space-size=512 fix_t015_probe.mjs worker500k
//   node --max-old-space-size=512 fix_t015_probe.mjs digest64
//
// worker500k: the legal maximum workload (500,000 bars over
// three series, three indicators) through the product Worker
// pipeline executeAnalysis must complete READY. Before FIX-T015
// this aborted (exit 134): the digest materialized the
// canonical string, a JS number[] of its bytes, and a padded
// copy on top of the raw/parsed input copies.
//
// digest64: a programmatic input with a 64 MiB timeframe label
// through analyzeWarmup directly (validation now rejects such
// labels with LABEL_TOO_LONG; the programmatic path is exercised
// to prove the streaming digest itself is constant-memory).
// Before FIX-T015 this aborted (exit 134) in utf8Bytes.
import { analyzeWarmup } from "../src/core/analyze";
import { executeAnalysis } from "../src/worker/protocol";
import type { WarmupInput } from "../src/core/types";

const mode = process.argv[2] ?? "";
const T0 = Date.UTC(2026, 0, 5, 9, 30);

function bars(n: number, closeAt: (i: number) => number) {
  return Array.from({ length: n }, (_, i) => {
    const openAt = T0 + i * 60_000;
    const closeAtMs = openAt + 60_000;
    return { openAt, closeAt: closeAtMs, availableAt: closeAtMs, close: closeAt(i) };
  });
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
  const status = outcome.ok ? outcome.report.status : "ERROR";
  const sig = outcome.ok ? outcome.report.firstSignalBar?.index : null;
  // Digest pinned by tests/core/fix-t016.test.ts (63a0a677…):
  // the streaming-escape rewrite must not move it.
  const digest = outcome.ok ? outcome.report.inputDigest : null;
  console.log(JSON.stringify({ mode, ok: outcome.ok, status, sig, digest }));
  process.exit(outcome.ok && status === "READY" ? 0 : 1);
} else if (mode === "digest64") {
  const bs = bars(2, (i) => i + 1);
  const input: WarmupInput = {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: bs[0]!.openAt, end: bs[bs.length - 1]!.closeAt },
    series: [{ id: "base", timeframe: "x".repeat(64 * 1024 * 1024), bars: bs }],
    indicators: [
      { id: "s", kind: "SMA", input: { type: "field", seriesId: "base", field: "close" }, period: 1 },
    ],
    strategy: {
      requiredIndicators: ["s"],
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
  const report = analyzeWarmup(input);
  console.log(
    JSON.stringify({
      mode,
      status: report.status,
      sig: report.firstSignalBar?.index ?? null,
      digest: report.inputDigest.slice(0, 16),
    }),
  );
  process.exit(report.status === "READY" ? 0 : 1);
} else {
  console.error(`unknown mode ${mode}`);
  process.exit(2);
}
