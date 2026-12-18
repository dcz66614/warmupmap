// FIX-T016 probe (re-confirmation R1/R2): shapes that break the
// programmatic-path promises before the fix. Run bundled, under
// the heap cap, by tests/core/fix-t016.test.ts:
//
//   node --max-old-space-size=512 fix_t016_probe.mjs escape96
//   node fix_t016_probe.mjs ema-extreme
//
// escape96: a programmatic analyzeWarmup input whose timeframe
// label is 96 MiB of U+0001 control characters. The canonical
// string token for that label escapes to 576 MiB, past the
// maximum JS string length, so the pre-T016 digest (one
// JSON.stringify per token) throws RangeError instead of
// returning a report (re-confirmation P2 R1). After the fix the
// token is emitted through a streaming JSON escaper and the
// analysis completes READY in constant digest transient memory.
// The expected digest is recomputed independently here with
// node:crypto, feeding the escaped label in bounded chunks, so
// the probe also pins the streamed bytes at scale.
//
// ema-extreme: EMA(2) over [1.7e308, 1.7e308, -1.7e308]. Before
// the fix the seed sum overflows to a non-finite state and the
// stable recurrence reports null at index 2 (re-confirmation
// P3 R2); after the fix the seed falls back to a scaled mean
// and a non-finite x-ema falls back to the direct form, giving
// the finite convex-combination value.
import { createHash } from "node:crypto";
import { analyzeWarmup } from "../src/core/analyze";
import { computeIndicator } from "../src/core/indicators";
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

if (mode === "escape96") {
  const bs = bars(2, (i) => i + 1);
  const label = "\u0001".repeat(96 * 1024 * 1024);
  const input: WarmupInput = {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: bs[0]!.openAt, end: bs[bs.length - 1]!.closeAt },
    series: [{ id: "base", timeframe: label, bars: bs }],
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
  // Independent expected digest: canonical bytes built by hand
  // for this fixed input shape, with the escaped label fed to
  // node:crypto in bounded chunks (never materializing the
  // 576 MiB token).
  const hash = createHash("sha256");
  const barJson = bs
    .map(
      (b) =>
        `{"openAt":${b.openAt},"closeAt":${b.closeAt},"availableAt":${b.availableAt},"close":${b.close}}`,
    )
    .join(",");
  hash.update(
    `{"schema":"warmupmap.spec/1","baseSeriesId":"base","evaluation":{"start":${input.evaluation.start},"end":${input.evaluation.end}},"series":[{"id":"base","timeframe":"`,
    "utf8",
  );
  const escapeChunk = "\\u0001".repeat(8192);
  let remaining = 96 * 1024 * 1024;
  while (remaining > 0) {
    const take = Math.min(remaining, 8192);
    hash.update(escapeChunk.slice(0, take * 6), "utf8");
    remaining -= take;
  }
  hash.update(
    `","bars":[${barJson}]}],"indicators":[{"id":"s","kind":"SMA","input":{"type":"field","seriesId":"base","field":"close"},"period":1}],"strategy":{"requiredIndicators":["s"],"signalTiming":"bar_close","executionTiming":"next_bar_open"}}`,
    "utf8",
  );
  const expectedDigest = hash.digest("hex");
  const digestOk = report.inputDigest === expectedDigest;
  console.log(
    JSON.stringify({
      mode,
      status: report.status,
      sig: report.firstSignalBar?.index ?? null,
      digest: report.inputDigest,
      digestOk,
    }),
  );
  process.exit(report.status === "READY" && digestOk ? 0 : 1);
} else if (mode === "ema-extreme") {
  const out = computeIndicator({ kind: "EMA", period: 2 }, [1.7e308, 1.7e308, -1.7e308]);
  const alpha = 2 / 3;
  const expected = alpha * -1.7e308 + (1 - alpha) * 1.7e308;
  const finite = typeof out[2] === "number" && Number.isFinite(out[2]);
  const close = finite && Math.abs((out[2] as number) - expected) <= Math.abs(expected) * 1e-12;
  console.log(JSON.stringify({ mode, out, expected, finite, close }));
  process.exit(finite && close ? 0 : 1);
} else {
  console.error(`unknown mode ${mode}`);
  process.exit(2);
}
