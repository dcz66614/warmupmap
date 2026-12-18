// Truth probe for scripts/verify_release.mjs (P051-T013).
//
// Runs the shipped analyzeWarmup over the built-in WM presets
// and prints one JSON line with the report fields the release
// checklist asserts: WM-A/WM-B sample-loss truth (checklist
// item 4) and the no-lookahead / next-bar-open behaviour
// (item 5: delayed availability must postpone the signal, and
// the executable bar must be strictly after the signal bar).
// Bundled with esbuild by verify_release.mjs, like the memory
// gate probe. Expected values live in verify_release.mjs, not
// here — this probe only measures.
import { analyzeWarmup } from "../src/core/analyze";
import { getPreset } from "../src/fixtures/presets";

function summarize(id: string) {
  const preset = getPreset(id);
  if (!preset) throw new Error(`unknown preset ${id}`);
  const report = analyzeWarmup(preset.build());
  return {
    status: report.status,
    lost: report.warmupLostBars,
    total: report.totalEvaluationBars,
    rate: report.warmupLostRate,
    sig: report.firstSignalBar?.index ?? null,
    exec: report.firstExecutableBar?.index ?? null,
    lag: report.executionLagBars,
  };
}

console.log(
  JSON.stringify({
    wmA: summarize("WM-A"),
    wmB: summarize("WM-B"),
    wmD15: summarize("WM-D15"),
    wmDCross: summarize("WM-DCross"),
    wmE: summarize("WM-E"),
    wmF1: summarize("WM-F1"),
    wmF2: summarize("WM-F2"),
    wmF3: summarize("WM-F3"),
  }),
);
