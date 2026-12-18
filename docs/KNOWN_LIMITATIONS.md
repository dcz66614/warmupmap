# Known Limitations (v1.0.0)

This page is the honest boundary of what WarmupMap 1.0.0 does.
Anything not listed as supported here should be assumed
unsupported, and anything rejected at the input boundary is
rejected with a named, structured error — never silently
truncated, rounded, or guessed. The input boundary itself is
specified in `docs/INPUT_CONTRACT.md`.

## Scope limits (by design)

- **Indicators:** SMA, SMA-seeded EMA, and RSI-Wilder only.
  There is no MACD, Bollinger, ATR, or custom-formula support,
  and indicators read the `close` field only.
- **Chains are same-timeframe.** An indicator may consume
  another indicator only within the same timeframe (the
  timeframe is derived from the root series, so a
  cross-timeframe edge cannot even be expressed).
  Cross-timeframe combination happens once, at the Strategy
  Gate, which is an AND over the required indicators — there
  are no OR branches, weights, or conditional gates.
- **No resampling, no calendar.** Bars are taken exactly as
  supplied, with explicit timezone-carrying timestamps.
  WarmupMap does not aggregate timeframes, infer sessions, or
  know about exchange holidays or DST; if your daily bars close
  at 21:00 UTC in winter and 20:00 in summer, that is what the
  input must say.
- **Sample loss is a bar count, not a P&L estimate.** It counts
  evaluation bars that cannot signal because warm-up has not
  finished. It says nothing about whether the surviving sample
  is profitable or representative.
- **Signals and execution are fixed:** signal at the base bar's
  close, execution at the next base bar's open. There is no
  same-bar execution, limit-price logic, or slippage model.

## Platform

- **Windows: NOT_TESTED.** Development, unit tests, E2E tests,
  and benchmarks for this release ran on Linux (Node 24,
  Chromium via Playwright; see
  `evidence/environment/ENVIRONMENT.md`). The code has no
  platform-specific paths and is expected to run on Windows,
  but no Windows run is recorded for v1.0.0, and this document
  does not claim one.
- The app needs a browser with Dedicated Web Worker support
  for the normal route; without one it falls back to the
  main-thread pipeline (labelled in the UI) with identical
  results.

## Input limits (implementation boundaries)

Inputs beyond these bounds are rejected with `LIMIT_EXCEEDED`
(or the more specific code named in `docs/INPUT_CONTRACT.md`).
They are implementation boundaries of this build, declared
explicitly — not specification promises that every conceivable
spec-shaped input is accepted.

| Limit | Value |
|---|---|
| Series count | 64 |
| Bars per series | 200,000 |
| Total bars (all series) | 500,000 |
| Indicator count | 256 |
| `period` | 1 .. 10,000 |
| `minHistoryBars` | stable requirement .. 200,000 |
| `|close|` | <= 1e15 |
| Import text (one JSON document, one CSV file, or the CSV declarations JSON) | 128 MiB of UTF-8 |
| Id / id-reference length | <= 128 characters |
| Timeframe label length | <= 64 characters |
| Other label-class string length | <= 256 characters |
| UTC year after timezone conversion | 0000 .. 9999 |
| Estimated analysis working set | 256 MiB (see below) |

Two of these deserve a sentence each:

- **Extended years are rejected.** A timestamp whose UTC year
  falls outside 0000–9999 after offset conversion fails with
  `YEAR_OUT_OF_RANGE`, because the exchange format carries
  four-digit years only and could not round-trip anything
  else. Signed extended-year ISO-8601 (`+010000-…`) is not
  parsed. Supporting it would require the parser and exporter
  to change together; registered as an optional enhancement,
  not planned for v1.
- **Working-set budget.** Before computing, the analysis
  estimates its peak memory from the dependency schedule and
  rejects estimates over 256 MiB with `WORKING_SET_TOO_LARGE`
  instead of risking a heap abort; a runtime cap on cumulative
  created valid-runs (full, stable, and effective run lists
  counted as created) is the second line of defence, and its
  rejection message states that counting basis. The input
  digest streams in constant memory and is computed after the
  budget check, so it needs no allowance. Every input inside
  the table above estimates far below the budget (the
  adversarial maximum shapes estimate 12–30 MiB), so in
  practice the budget only fires for programmatic inputs past
  the validated envelope, including hole-dense ones. The
  caller's own input bars are not counted in the estimate.

## Numeric conventions and bounds

- **RSI on a flat market is 50** (Oracle convention
  C-RSI-CONST): when both Wilder averages are zero the RSI is
  defined as the neutral 50; gains with no losses give 100,
  losses with no gains give 0. Other platforms make different
  choices for the 0/0 case, so expect a one-point difference
  against tools that report 0 or leave it undefined there. The
  Wilder averages are kept under a power-of-two rescaling
  (FIX-T015 F2), so a flat tail after real gains or losses
  holds its ratio within floating-point tolerance
  indefinitely — RSI 100 stays 100 over a 100,000-bar flat
  tail instead of decaying to the 0/0 convention through
  floating-point underflow. EMA uses the
  stable recurrence form `ema + alpha*(x - ema)`, so a constant
  subnormal input is preserved exactly; on programmatic
  near-ceiling inputs an overflowed difference (or seed sum)
  falls back to the direct form (or a scaled seed mean) so
  the finite convex-combination value is still returned
  (FIX-T016 R2).
- **SMA window residue.** The compensated (double-double)
  sliding sum keeps each window value independent of bars
  outside the window to double-double accuracy. On
  exponent-mixed data the residual absolute error is bounded
  at the *history* scale — measured maximum 0.125 absolute
  (1 ulp at 8.6e14), within ~0.5 ulp of the largest magnitude
  the sum has carried — which can be many ulp of a small
  current window's own scale. It cannot flip any reported
  field (finiteness, indices, times) inside the validated
  domain; only the last bits of a mean on such data can differ
  from the exactly rounded value. The precise statement and
  the measured counterexample are in
  `docs/INPUT_CONTRACT.md`, "Numeric note".
- **Programmatic overflow regime.** Inputs that bypass
  validation with `|close|` past 1e15 can drive the SMA
  kernel's compensated sum non-finite; each affected window is
  then rebuilt from scratch at O(period) cost, worst case
  O(n · period) for a direct `analyzeWarmup`/`computeIndicator`
  call. Results stay correct (non-finite values report as
  undefined), only slower. The UI and Worker paths re-validate,
  so this regime is unreachable there — and the working-set
  budget rejects the hole-dense shapes before they compute.
- **Non-finite results are undefined, never numbers.** An
  overflowed kernel value is reported as `null`, so a usable
  index can only ever point at a finite value. Inside the
  validated domain this path is unreachable by construction.

## Performance evidence scope

The benchmark (`node scripts/benchmark.mjs`, report in
`evidence/PERFORMANCE_REPORT.md`) times the **core analysis**
(`analyzeWarmup`) under Node on the two reference workloads —
50k base + 10k informative bars + 32 nodes (p95 target 2 s)
and 10k + 2k + 16 (p95 target 500 ms) — with 30 timed runs
after 3 warm-up runs, reporting wall-clock and CPU percentiles
plus every raw timing. It also records, informationally, the
large-tier wall time of the shipped worker pipeline
(`executeAnalysis`, which additionally re-validates its input)
in the same Node process.

What the benchmark does **not** measure: browser rendering,
Worker message transfer (structured clone of the input and
report), file reading, or JSON parsing of an imported
document. FR-12's 2 s budget excludes file-selection time, and
the §9.3 gate object is the core analysis; the browser
end-to-end latency a user feels will be somewhat higher than
the core numbers, dominated on very large inputs by transfer
and rendering rather than by the analysis itself. The report
states its machine, load conditions, and raw timings so the
numbers can be re-measured rather than taken on faith.

## Programmatic digest token residual — fixed (FIX-T016 R1)

The FIX-T015 re-confirmation registered a P2 residual: the
streaming SHA-256 digest retained constant state, but
canonical string tokens were produced with `JSON.stringify`
one token at a time, so a hand-built programmatic
`analyzeWarmup` input with an escape-heavy label far past the
caps (96 MiB of control characters; the escaped token exceeds
the maximum JS string length) threw `RangeError` instead of
returning a report. FIX-T016 closed it: canonical strings are
now emitted through a streaming JSON escaper (character by
character into a bounded buffer, byte-identical to
`JSON.stringify`), and the 96 MiB shape completes with a
READY report under a 512 MiB heap cap. The digest transient
is constant (under 64 KiB) at any input size and any label
content; digest values are unchanged (WM-A `30bf02a8…`, the
500k Worker shape `63a0a677…`, and a 100-case random sweep
against the pre-T016 reference all hold). No residual
remains in this area.

## EMA stable-form extreme-magnitude null — fixed (FIX-T016 R2)

The re-confirmation also registered a P3: the EMA stable form
`ema + alpha*(x - ema)` (FIX-T015 N1) overflowed `x - ema` to
Infinity on opposite-sign near-ceiling programmatic inputs
(`[1.7e308, 1.7e308, -1.7e308]`, period 2), reporting the
value as undefined where the true convex combination is
finite (~-5.67e307); the compensated seed sum overflowed to
NaN on the same shape. FIX-T016 added overflow guards: a
non-finite difference falls back to the direct form
`alpha*x + (1-alpha)*ema`, and an overflowed seed sum falls
back to a max-magnitude-scaled mean, so the measured shape
now returns the finite value. Inside the validated domain
(|close| <= 1e15) neither guard can trigger and EMA values
are bit-identical to the unguarded stable recurrence (parity
against the bounded-precision BigInt Oracle unchanged).

## Release-gate verdict predicate — fixed (FIX-T017)

The pre-release gate (verify_release item 11) reads the latest
review verdict under `evidence/reviews/` and requires P0=P1=0.
The pre-T017 predicate used an unanchored verdict regex, so a
prose quotation of a zero-count verdict placed after a file's
real verdict line could override it and false-green the gate
(Codex second opinion on FIX-T015, reproduced in memory). The
predicate now counts only anchored verdict lines (the line
begins with the verdict marker), falls back to file mtime
unless the git probe returns a clean timestamp, and fails
closed when no anchored verdict exists; the logic lives in
`scripts/verdict_gate.mjs` with regression and mutation
evidence in `tests/core/fix-t017.test.ts` and
`evidence/tests/fix-t017/item11-mutation.log`. The same fix
round closed three P2s: RSI seed-sum overflow on programmatic
near-ceiling closes (the rescaling now also scales down at
zero/negative scale), inconsistent label-rejection shapes on
malformed inputs (length checks now precede discriminator and
shape errors, and diagnostics preview oversized values instead
of serializing them in full), and Oracle precision wording
(the Oracle is bounded-precision BigInt arithmetic with a
4096-bit mantissa cap, not unbounded exact rational
arithmetic; per-step relative error stays below 2^-4000).

## Dependency audit status

Runtime dependencies (react, react-dom, scheduler) have zero
known vulnerabilities. Six development-only packages in the
test toolchain carry OSV advisories (8 unique GHSA entries:
vitest 3.2.7, @vitest/mocker 3.2.7, tinypool 1.1.1, glob
10.5.0, minimatch 9.0.9 and 10.2.6); they run only on the
developer's machine during `npm run test`, are never shipped
in the static bundle, and the vitest findings concern the
optional UI server this project does not run. Details and the
raw audit output are in `docs/TEST_PLAN.md` section 7 and
`evidence/tests/osv-audit.json`. Upgrading the dev toolchain
past these advisories is a maintenance item, not a release
blocker for the shipped bundle; `THIRD_PARTY_NOTICES.md` lists
every package and license so the surface stays auditable.
