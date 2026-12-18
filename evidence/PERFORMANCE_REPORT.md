# WarmupMap performance report (P051-T011)

Targets (PROJECT_BOOK §9.3): 50k base + 10k informative + 32 nodes,
core analysis p95 ≤ 2 s; 10k + 2k + 16 nodes, p95 ≤ 500 ms.
30 timed runs per tier after 3 warmup runs; percentiles nearest-rank.

## Environment

- Node: v24.22.1
- Platform: linux x64
- CPU: AMD EPYC 9D25 126-Core Processor (4 cores visible)
- Memory: 7.81 GiB total
- Browser (E2E): Chromium 160.0.8195.19 (Playwright, E2E browser)
- Measured: 2026-12-16T00:42:16.620Z
- Load average at start (1/5/15 min): 4.96 / 5.98 / 4.96 on 4 visible cores — wall-clock percentiles on a shared VM move with load; CPU-time percentiles are the load-insensitive companion
- Method: esbuild bundle of scripts/benchmark-core.ts importing src/core/analyze.ts; 3 warmup + 30 timed analyzeWarmup runs per tier; wall = performance.now, CPU = process.cpuUsage (user+system); percentiles nearest-rank; large tier also times the executeAnalysis worker pipeline (2 warmup + 10 runs, wall p50/max, informational)

## Results

| Tier | Wall p50 (ms) | Wall p95 (ms) | Wall max (ms) | CPU p50 (ms) | CPU p95 (ms) | CPU max (ms) | Target p95 (ms) | Verdict |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| 50,000 base + 10,000 informative + 32 indicator nodes | 365.96 | 789.80 | 805.47 | 329.89 | 400.43 | 433.67 | 2000 | PASS |
| 10,000 base + 2,000 informative + 16 indicator nodes | 72.36 | 182.49 | 194.20 | 64.58 | 77.56 | 163.42 | 500 | PASS |

### 50,000 base + 10,000 informative + 32 indicator nodes

- Report status: READY; input digest: f467b1fa3c2d42e43a3f7d23bd440f567300aa5ce3ec9a1b1b37c4b5727ed946
- Raw wall-clock ms (30): 652.74, 558.04, 381.28, 324.93, 407.99, 365.96, 424.15, 318.17, 315.30, 327.43, 356.46, 376.29, 403.89, 335.52, 317.20, 313.78, 316.65, 763.10, 789.80, 311.42, 349.26, 658.90, 805.47, 779.98, 391.71, 336.95, 707.84, 399.31, 329.01, 329.55
- Raw CPU ms (30): 400.43, 346.02, 341.34, 329.30, 381.12, 372.79, 324.89, 318.47, 320.66, 335.25, 343.63, 341.57, 433.67, 326.09, 321.18, 323.88, 323.20, 337.42, 329.89, 320.33, 339.89, 339.34, 328.75, 319.33, 323.45, 328.38, 316.96, 344.26, 331.32, 337.00
- Worker pipeline executeAnalysis wall-clock (10 runs after 2 warmup): p50 866.53 ms, max 1695.20 ms (raw: 1136.35, 1309.48, 1695.20, 1120.20, 757.24, 746.04, 797.81, 866.53, 740.65, 1292.89)

### 10,000 base + 2,000 informative + 16 indicator nodes

- Report status: READY; input digest: d0db41367efd91d8610cae8e971512330e17fea2f804c5504224be9af63172c8
- Raw wall-clock ms (30): 77.91, 90.60, 59.33, 88.63, 70.27, 72.36, 60.79, 182.49, 109.06, 69.61, 73.77, 67.58, 70.78, 96.62, 106.05, 194.20, 81.54, 57.19, 57.97, 57.39, 65.50, 87.21, 68.60, 73.61, 69.32, 74.37, 67.83, 65.88, 74.28, 89.89
- Raw CPU ms (30): 73.75, 61.33, 55.49, 55.97, 57.10, 57.56, 61.97, 163.42, 77.56, 70.45, 66.94, 65.28, 69.42, 67.37, 66.83, 67.85, 56.63, 56.43, 58.31, 57.41, 64.58, 64.49, 66.86, 70.86, 67.62, 69.20, 64.25, 64.09, 69.59, 59.43

## Scope of these numbers (FR-12)

The §9.3 gate object is the core analysis `analyzeWarmup` (the tiers
above), and FR-12's 2 s budget is stated against that core analysis
excluding file-selection time. The shipped worker pipeline
`executeAnalysis` additionally re-validates its input
(`inputToRaw -> validateInput`) before analyzing; its large-tier
wall-clock p50/max in this same Node process are recorded in the
large-tier section above as information. Neither number is a
browser end-to-end latency: Worker message transfer (structured
clone of input and report), file reading, JSON parsing, and
rendering are not measured here, so the latency a user feels in
the browser will be higher than the core figures, by an amount
this benchmark does not claim to bound. What the numbers do
establish is that the analysis itself — the part that scales
with bars x indicators — sits well inside its budget on this
machine, with the raw timings above available for re-measurement.

Both tiers meet the §9.3 p95 targets on this machine.
