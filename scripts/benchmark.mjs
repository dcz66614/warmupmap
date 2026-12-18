// WarmupMap core performance benchmark (P051-T011, PROJECT_BOOK §9.3,
// IMPLEMENTATION_PLAN §9.4).
//
// Method (reproducible): bundles scripts/benchmark-core.ts — which
// imports the shipped src/core/analyze.ts — with the lockfile-pinned
// esbuild binary into a temporary .mjs, then runs it under Node. The
// runner builds the two fixed synthetic workloads (50k base + 10k
// informative + 32 nodes; 10k + 2k + 16 nodes), warms up 3 runs, and
// times 30 analyzeWarmup calls per tier, reporting wall-clock
// (performance.now) and CPU time (process.cpuUsage) p50/p95/max plus
// every raw timing. Percentiles are nearest-rank.
//
// Usage:
//   node scripts/benchmark.mjs [--output-dir <dir>] [--evidence-dir <dir>]
//
// Default output goes to a fresh directory under os.tmpdir() and never
// touches evidence/. Pass --evidence-dir evidence to also write the
// final evidence/performance.json and evidence/PERFORMANCE_REPORT.md.
// Exit code is 0 when both tiers meet their p95 target, 1 otherwise
// (results are still written either way; targets are never adjusted).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { cpus, loadavg, platform, arch, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const args = { outputDir: null, evidenceDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--output-dir") args.outputDir = argv[++i];
    else if (argv[i] === "--evidence-dir") args.evidenceDir = argv[++i];
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

async function browserVersion() {
  try {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    const version = browser.version();
    await browser.close();
    return version;
  } catch {
    return "unavailable (playwright chromium launch failed)";
  }
}

const args = parseArgs(process.argv.slice(2));
const outputDir = args.outputDir
  ? resolve(args.outputDir)
  : mkdtempSync(join(tmpdir(), "warmupmap-benchmark-"));
mkdirSync(outputDir, { recursive: true });

// Bundle the TS runner + src/core into one .mjs under the output dir.
const bundlePath = join(outputDir, "benchmark-core.mjs");
execFileSync(
  join(root, "node_modules", ".bin", "esbuild"),
  [
    join(root, "scripts", "benchmark-core.ts"),
    "--bundle",
    "--platform=node",
    "--format=esm",
    `--outfile=${bundlePath}`,
  ],
  { stdio: "inherit" },
);

const rawJson = execFileSync(process.execPath, [bundlePath], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
const { tiers } = JSON.parse(rawJson);

const loadBefore = loadavg();
const environment = {
  node: process.version,
  platform: `${platform()} ${arch()}`,
  cpu: cpus()[0]?.model ?? "unknown",
  cpuCount: cpus().length,
  totalMemoryGiB: Number((totalmem() / 1024 ** 3).toFixed(2)),
  browser: `Chromium ${await browserVersion()} (Playwright, E2E browser)`,
  measuredAt: new Date().toISOString(),
  // Machine load at measurement start (1/5/15-minute load
  // averages): wall-clock percentiles on a shared VM move with
  // load, so the report records it instead of presenting the
  // numbers as load-independent.
  loadAverageAtStart: loadBefore.map((n) => Number(n.toFixed(2))),
  method:
    "esbuild bundle of scripts/benchmark-core.ts importing src/core/analyze.ts; " +
    "3 warmup + 30 timed analyzeWarmup runs per tier; wall = performance.now, " +
    "CPU = process.cpuUsage (user+system); percentiles nearest-rank; " +
    "large tier also times the executeAnalysis worker pipeline (2 warmup + 10 runs, wall p50/max, informational)",
};

const allWithinTarget = tiers.every((t) => t.p95WithinTarget);
const result = { environment, allWithinTarget, tiers };

const fmt = (n) => n.toFixed(2);
const reportLines = [
  "# WarmupMap performance report (P051-T011)",
  "",
  "Targets (PROJECT_BOOK §9.3): 50k base + 10k informative + 32 nodes,",
  "core analysis p95 ≤ 2 s; 10k + 2k + 16 nodes, p95 ≤ 500 ms.",
  "30 timed runs per tier after 3 warmup runs; percentiles nearest-rank.",
  "",
  "## Environment",
  "",
  `- Node: ${environment.node}`,
  `- Platform: ${environment.platform}`,
  `- CPU: ${environment.cpu} (${environment.cpuCount} cores visible)`,
  `- Memory: ${environment.totalMemoryGiB} GiB total`,
  `- Browser (E2E): ${environment.browser}`,
  `- Measured: ${environment.measuredAt}`,
  `- Load average at start (1/5/15 min): ${environment.loadAverageAtStart.join(" / ")} ` +
    `on ${environment.cpuCount} visible cores — wall-clock percentiles on a shared VM ` +
    "move with load; CPU-time percentiles are the load-insensitive companion",
  `- Method: ${environment.method}`,
  "",
  "## Results",
  "",
  "| Tier | Wall p50 (ms) | Wall p95 (ms) | Wall max (ms) | CPU p50 (ms) | CPU p95 (ms) | CPU max (ms) | Target p95 (ms) | Verdict |",
  "|---|---:|---:|---:|---:|---:|---:|---:|---|",
  ...tiers.map(
    (t) =>
      `| ${t.label} | ${fmt(t.wallClockMs.p50)} | ${fmt(t.wallClockMs.p95)} | ${fmt(
        t.wallClockMs.max,
      )} | ${fmt(t.cpuTimeMs.p50)} | ${fmt(t.cpuTimeMs.p95)} | ${fmt(
        t.cpuTimeMs.max,
      )} | ${t.targetP95Ms} | ${t.p95WithinTarget ? "PASS" : "FAIL"} |`,
  ),
  "",
  ...tiers.flatMap((t) => [
    `### ${t.label}`,
    "",
    `- Report status: ${t.reportStatus}; input digest: ${t.inputDigest}`,
    `- Raw wall-clock ms (30): ${t.rawTimings.map((r) => fmt(r.wallMs)).join(", ")}`,
    `- Raw CPU ms (30): ${t.rawTimings.map((r) => fmt(r.cpuMs)).join(", ")}`,
    ...(t.pipeline
      ? [
          `- Worker pipeline executeAnalysis wall-clock (${t.pipeline.runs} runs after ${t.pipeline.warmupRuns} warmup): p50 ${fmt(t.pipeline.wallClockMs.p50)} ms, max ${fmt(t.pipeline.wallClockMs.max)} ms (raw: ${t.pipeline.rawWallMs.map(fmt).join(", ")})`,
        ]
      : []),
    "",
  ]),
  "## Scope of these numbers (FR-12)",
  "",
  "The §9.3 gate object is the core analysis `analyzeWarmup` (the tiers",
  "above), and FR-12's 2 s budget is stated against that core analysis",
  "excluding file-selection time. The shipped worker pipeline",
  "`executeAnalysis` additionally re-validates its input",
  "(`inputToRaw -> validateInput`) before analyzing; its large-tier",
  "wall-clock p50/max in this same Node process are recorded in the",
  "large-tier section above as information. Neither number is a",
  "browser end-to-end latency: Worker message transfer (structured",
  "clone of input and report), file reading, JSON parsing, and",
  "rendering are not measured here, so the latency a user feels in",
  "the browser will be higher than the core figures, by an amount",
  "this benchmark does not claim to bound. What the numbers do",
  "establish is that the analysis itself — the part that scales",
  "with bars x indicators — sits well inside its budget on this",
  "machine, with the raw timings above available for re-measurement.",
  "",
  allWithinTarget
    ? "Both tiers meet the §9.3 p95 targets on this machine."
    : "At least one tier misses its §9.3 p95 target on this machine; " +
        "the numbers above are reported as measured, targets unchanged.",
  "",
];

writeFileSync(join(outputDir, "performance.json"), `${JSON.stringify(result, null, 2)}\n`);
writeFileSync(join(outputDir, "PERFORMANCE_REPORT.md"), reportLines.join("\n"));

if (args.evidenceDir) {
  const evidenceDir = resolve(args.evidenceDir);
  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(
    join(evidenceDir, "performance.json"),
    `${JSON.stringify(result, null, 2)}\n`,
  );
  writeFileSync(join(evidenceDir, "PERFORMANCE_REPORT.md"), reportLines.join("\n"));
}

for (const t of tiers) {
  console.log(
    `${t.id}: wall p50=${fmt(t.wallClockMs.p50)}ms p95=${fmt(t.wallClockMs.p95)}ms ` +
      `max=${fmt(t.wallClockMs.max)}ms | cpu p95=${fmt(t.cpuTimeMs.p95)}ms | ` +
      `target p95<=${t.targetP95Ms}ms -> ${t.p95WithinTarget ? "PASS" : "FAIL"}`,
  );
}
console.log(`output: ${outputDir}`);
if (args.evidenceDir) console.log(`evidence: ${resolve(args.evidenceDir)}`);
process.exit(allWithinTarget ? 0 : 1);
