# Test Plan

Unit and property tests run under Vitest (`tests/core/`), the independent
mathematical oracle lives in `tests/oracle/`, and Playwright covers the user
flow, offline behaviour, and performance (`tests/e2e/`, P051-T011). The gate
order is `npm ci`, `npm run typecheck`, `npm run test`, `npm run build`,
`npm run test:e2e`, `npm run verify:release`.

This document is the P051-T010 coverage record: every scenario group in
`IMPLEMENTATION_PLAN.md` section 9.1–9.3 is mapped to the test file(s) and
assertions that cover it. "Oracle" below is `tests/oracle/oracle.ts`
(`analyzeOracle`, `oracleSMA/EMA/RSI`), written independently in T003;
production results are compared against it, never the reverse.

## 1. Section 9.1 — mathematical tests (MATH-01..07)

| ID | Scenario | Covering tests | Assertion要点 |
|---|---|---|---|
| MATH-01 | SMA(N) full window, first defined at Nth valid input | `tests/core/indicators.test.ts` "MATH-01 SMA complete window"; `tests/oracle/oracle.test.ts` "MATH-01"; property index invariants in `tests/core/property.test.ts` | Hand table values; firstDefinedIndex = p+N-1 incl. undefined prefixes and interior invalid entries; property: propagated closed form equals reported index on 600 random DAGs |
| MATH-02 | EMA(N) SMA seed | `indicators.test.ts` "MATH-02 EMA SMA seed"; `oracle.test.ts` "MATH-02"; mutation M3 (below) | Seed = SMA of first N valid inputs at index p+N-1; EMA3 [1,2,4,8] seed 7/3 then 31/6; EMA(1) identity |
| MATH-03 | RSI-Wilder(N), first defined after N changes (N+1 prices) | `indicators.test.ts` "MATH-03 RSI-Wilder"; `oracle.test.ts` "MATH-03"; `analyze.test.ts` "RSI_WILDER(5) first defines at index 5" | First defined at p+N; C-RSI-CONST: flat→50, rising→100, falling→0; Wilder smoothing hand table |
| MATH-04 | SMA20→SMA10 chain first defines at 29th raw input | `indicators.test.ts` "MATH-04" (index 28, value 15); `analyze.test.ts` WM-E; `oracle.test.ts` "MATH-04"; property propagation invariant | Chained first-defined indices land on original root indices; undefined prefix of 3 shifts to 31; EMA/RSI chains propagate by their own offsets |
| MATH-05 | minHistoryBars=400 + EMA100: defined vs usable split | `analyze.test.ts` "minHistoryBars / MATH-05"; `oracle.test.ts` "MATH-05"; property usable-index invariant | firstDefinedIndex 99, usableIndex 399 (400th input); C-USABLE-OOR keeps usableIndex with firstUsableAt null; stabilityPolicy USER_DECLARED_MIN_HISTORY |
| MATH-06 | Multiple required indicators: gate = latest firstUsableAt | `analyze.test.ts` WM-C (daily dominates, intraday dominates); property gate invariant (exact max on 600 groups) | strategyEffectiveAt equals max of required firstUsableAt in both dominance directions |
| MATH-07 | Same input twice → identical report | `analyze.test.ts` "MATH-07: same input twice"; `wm-scenarios.test.ts` determinism; property determinism invariant | Deep-equal reports, identical inputDigest, byte-identical JSON, input not mutated |

Indicator value parity with the Oracle is additionally swept in
`indicators.test.ts` "randomized Oracle parity" (240 single + 80 chained +
large-period groups) and in `property.test.ts` (150 full-report parity
groups including per-node values, mixed tolerance 1e-9).

## 2. Section 9.2 — time and sample-loss tests (TIME-01..05, LOSS-01..04)

| ID | Scenario | Covering tests | Assertion要点 |
|---|---|---|---|
| TIME-01 | availableAt = closeAt: visible only at/after that instant | `analyze.test.ts` WM-D "TIME-01/02 micro"; property no-lookahead invariant | Signal bar is the first base bar with closeAt >= T_effective; every earlier bar has closeAt < T_effective |
| TIME-02 | availableAt delayed 15 min postpones the signal | `analyze.test.ts` WM-D15 (signal 1300), WM-DCross (1301), +1ms micro-case; property delay monotonicity (150 groups) | Delay shifts gate by exactly the delay (uniform) and never advances the signal; +1ms costs exactly one bar at the boundary |
| TIME-03 | Execution is the next bar open, never the signal bar | `analyze.test.ts` "TIME-03" (contiguous + session gap); property invariant | exec.index > signal.index, exec.openAt >= signal.closeAt, exec is the first such bar, executionLagBars = exec.index − signal.index |
| TIME-04 | Pre-window warm-up history → 0 lost | `analyze.test.ts` WM-B; property counting invariant | Signal bar precedes the window; warmupLostBars = 0, eligible = executable = total |
| TIME-05 | Insufficient history → INSUFFICIENT_HISTORY, no invented times | `analyze.test.ts` WM-F1; property status invariant | strategyEffectiveAt/firstSignalBar null, lost = N_eval, [INSUFFICIENT_REQUIRED] warning |
| LOSS-01 | WM-A: 1299 / 3380 / 38.43% | `analyze.test.ts` WM-A; `wm-scenarios.test.ts` WM-A; `io.test.ts` presets + CSV assembly | Signal 1299, exec 1300, lost 1299, eligible 2081, executable 2080, rate 38.43% |
| LOSS-02 | WM-B: 0 lost bars | `analyze.test.ts` WM-B; `wm-scenarios.test.ts` WM-B | lost = 0 with full pre-window history |
| LOSS-03 | First signal bar before the window → window loss 0 | `analyze.test.ts` WM-B + "LOSS-03 micro"; property counting invariant | Window starting after the signal bar loses 0; lost + eligible = total on all 600 groups |
| LOSS-04 | No next executable bar | `analyze.test.ts` WM-F2 (signal = last bar), WM-F3 (gate after series end), C-EXEC-SCOPE cases; property status invariant | NO_EXECUTABLE_BAR with signal present (F2) or null (F3); executable bar after window → READY with 0 in-window executable + warning |

## 3. Section 9.3 — structural and safety tests

| Requirement | Covering tests | Assertion要点 |
|---|---|---|
| Cycle, duplicate ID, missing reference | `validate.test.ts` fixtures (indicator_cycle, duplicate_*, missing_*); `graph.test.ts` cycle/missing/duplicate describes; `analyze.test.ts` INVALID_INPUT reports | Locatable error codes; graph failures become INVALID_INPUT reports, never throws; randomized: 250 DAGs legal order, 150 cycle-injected rejected, 100 dangling rejected |
| Cross-timeframe indicator chain | `validate.test.ts` cross_timeframe_edge; `graph.test.ts` "cross-timeframe edges" | Declared timeframe must equal derived root timeframe at any chain depth |
| Timezone-less timestamps | `validate.test.ts` missing_timezone; `io.test.ts` JSON + CSV MISSING_TIMEZONE; `spec-matrix.test.ts` INVALID_TIME shapes | MISSING_TIMEZONE for ISO without offset; INVALID_TIME for unparseable/non-string times; explicit offsets convert to the same instant |
| Duplicate times, time inversion, overlapping bars | `validate.test.ts` bars_not_increasing, bars_overlap, open_not_before_close, available_before_close, evaluation_inverted; `io.test.ts` CSV BARS_OVERLAP/BARS_NOT_INCREASING/TIME_ORDER at data lines | [openAt, closeAt) non-overlap and availableAt >= closeAt enforced with paths |
| Over-limit inputs | `validate.test.ts` too_many_series, period_too_large, per-series bar limit; `spec-matrix.test.ts` "9.3 limits" | LIMIT_EXCEEDED at every boundary: 65 series, 200001 bars/series, 600000 total bars, 257 indicators, period 10001, minHistoryBars 200001 |
| NaN / Infinity | `validate.test.ts` NaN/Infinity closes; `indicators.test.ts` non-finite entries skipped; `spec-matrix.test.ts` -Infinity close, NaN/Infinity period & minHistoryBars | INVALID_CLOSE / INVALID_PERIOD; kernel stays total (skips non-finite) for programmatic use |
| Non-number close | `validate.test.ts` close_not_number; `spec-matrix.test.ts` null/string/boolean/array/object closes; `io.test.ts` CSV non-numeric, NaN, Infinity, grouped numbers | INVALID_CLOSE at bars[i].close; CSV_INVALID_NUMBER at the physical line |
| Period out of range | `validate.test.ts` period_zero/period_fraction/period_too_large; `spec-matrix.test.ts` negative/fractional/NaN/Infinity periods and minHistoryBars | INVALID_PERIOD / LIMIT_EXCEEDED / MIN_HISTORY_TOO_SMALL with paths |
| Malformed structure (non-object entries, wrong types) | `spec-matrix.test.ts` "9.3 structure" (21 mutations + CSV quote/argument cases) | INVALID_TYPE / EMPTY_SERIES_LIST / CSV_PARSE / INVALID_ARGUMENT, always locatable, input undefined on failure |
| Imported content never executed | `spec-matrix.test.ts` "9.3 imports"; `io.test.ts` structured import errors | Script-like ids/timeframes/CSV labels round-trip as opaque data; `__proto__` key rejected (UNSUPPORTED_FIELD) with no prototype pollution; CSV formula cells (=2+5, <script>, 1e999, 0x10) are CSV_INVALID_NUMBER; globalThis execution marker never set |
| No telemetry endpoints / CDN / localStorage / IndexedDB in source | `spec-matrix.test.ts` "9.3 source scan" | Recursive scan of src/ (ts/tsx/css/html): no localStorage/sessionStorage/indexedDB, no fetch/XHR/WebSocket/EventSource/sendBeacon, no eval/Function/innerHTML sinks, no http(s) URL literals (allowlist empty, see §6); index.html loads only /src/main.tsx; runtime deps exactly react + react-dom |
| npm audit recorded; no unexplained high-severity runtime dependency | `evidence/tests/npm-audit.json`, `evidence/tests/osv-audit.json` | See §7: runtime dependencies have zero known vulnerabilities; dev-only findings documented |

## 4. Property tests (P051-T010)

File: `tests/core/property.test.ts`. Generator: 1–3 series with random bar
durations, gaps and per-bar availability delays (availableAt deliberately
NOT constrained to be non-decreasing since FIX-T010-1, see §8; the main
sweep asserts >100 of its 600 groups sample out-of-order availability),
random indicator DAGs (1–6 nodes, chains to depth 4,
periods 1–40, minHistoryBars sometimes beyond the data), random required
sets and evaluation windows (full / slice / pre-window / empty / after-end).
Every generated input is asserted to pass `validateInput`.

| Suite | Seed | Groups | Invariants |
|---|---|---|---|
| Main sweep | 20261215 | 600 | Determinism + digest + input immutability; indicator index closed-form propagation (SMA/EMA +N−1, RSI +N), usableIndex = max(firstDefined, minHistoryBars−1), firstDefinedAt/firstUsableAt = consumption-window maxima of root availableAt (C-AVAIL-WINDOWMAX, ADR-002) and ≥ every consumed bar's availableAt, depStart(firstDefinedIndex) = 0, window maximum ≤ prefix maximum, requiredHistoryBars = root-coordinate requirement (C-REQHIST); counting conservation lost+eligible=total, executable<=eligible, rate definition; no-lookahead (signal/exec are first bars satisfying their predicates); Oracle full-field parity incl. values on every 4th group (150 groups ≥ 100); >100 groups sample non-monotonic availableAt; ≥1 group where the window maximum is strictly below the prefix maximum (window semantics bite) |
| Window sliding: minHistoryBars | 20261216 | 150 | Increasing a required node's minHistoryBars slides its consumption window later (usableIndex never decreases, requiredHistoryBars = usableIndex+1 while DEFINED); the bumped report still satisfies every window/no-lookahead invariant — the gate may move earlier when the window slides past a late bar (FIX-T012-1), which is correct because the new usable value does not consume it |
| Monotonicity: availableAt delay | 20261217 | 150 | Uniform delay shifts the gate by exactly the delay, indices/statuses unchanged; single-series delay never advances gate/signal |

On failure the seed, group index and full input JSON are written to
`evidence/tests/counterexamples/property-seed<seed>-group<group>.json` and
the error message names the file. Status distribution of the main sweep is
asserted (READY > 100, INSUFFICIENT_HISTORY > 20, NO_EXECUTABLE_BAR > 5) so
the sweep cannot silently degenerate.

## 5. Mutation sensitivity (lightweight, P051-T010)

Three semantic mutants were applied as temporary patches, the core suites
(analyze + indicators + property + oracle WM scenarios) were run, and the
code was restored with `git checkout`. Raw results:
`evidence/tests/mutation-results.json`.

| Mutant | Change | Result |
|---|---|---|
| M1 signal uses openAt | `analyze.ts`: signal search `closeAt >= T_effective` → `openAt >= T_effective` | KILLED — 27 tests failed |
| M2 lost uses <= | `analyze.ts`: lost filter `closeAt < signal.closeAt` → `<=` | KILLED — 22 tests failed |
| M3 EMA seed = first value | `indicators.ts`: `ema = seedSum / period` → `ema = values[0]` | KILLED — 10 tests failed |

No mutant survived; no additional assertions were needed. No mutation
remains in the tree (working copy clean apart from T010 files).

## 6. Source-scan allowlist

`ALLOWED_URL_LITERALS` in `tests/core/spec-matrix.test.ts` is empty: the
source contains no `http://` or `https://` literals at all (verified by
the scan). Any future exception must be added there with a written
justification in this section and must not be a network endpoint.

## 7. Dependency audit

`npm audit` cannot reach the registry audit endpoint from this VM (egress
policy returns 403 `policy_denied`); the raw response is preserved in
`evidence/tests/npm-audit.json`. The equivalent check was run against the
OSV database (`api.osv.dev/v1/querybatch`) for all 215 unique packages in
`package-lock.json`; results in `evidence/tests/osv-audit.json`
(2026-12-14):

- **Runtime dependencies (react, react-dom, scheduler): 0 known
  vulnerabilities.** The release-blocking rule (no unexplained
  high-severity runtime dependency) is satisfied.
- Dev-only findings (test toolchain, never shipped): vitest 3.2.7 /
  @vitest/mocker (GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8), tinypool 1.1.1
  (GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr), glob 10.5.0 and minimatch
  9.0.9/10.2.6 (GHSA-3g3m-2fjr-6pw4, GHSA-c6wh-w8c3-cv3g, GHSA-c859-jr93-m5j4,
  GHSA-g3hv-75wg-m249). These affect local test tooling only (the vitest
  findings concern the optional UI server, which this project does not
  run); upgrading the dev toolchain is a T013 maintenance item, not a
  release blocker for the shipped static bundle.

## 8. Spec ambiguity found by property testing — resolved by FIX-T010-1

With **out-of-order availability** (a later bar's `availableAt` earlier
than a previous bar's, which `validateInput` permits — it only requires
`availableAt >= closeAt` per bar), the literal PROJECT_BOOK §6.5 rule
(firstUsableAt = availableAt of the usable bar) can make
strategyEffectiveAt move *earlier* when minHistoryBars increases, because
the new usable bar may carry a smaller delay; the indicator value at that
bar is computed from earlier closes whose own availableAt may be later,
which is a lookahead hole in the spec model. Minimal counterexample (seed
20261216, group 148):
`evidence/tests/counterexamples/property-seed20261216-group148.json`.

**Resolution (FIX-T010-1, ADR-001):** the coordinator adjudicated the
second of the two candidate resolutions — `firstDefinedAt` /
`firstUsableAt` are prefix maxima of `availableAt` over the consumed root
bars (Oracle convention C-AVAIL-PREFIXMAX), with no new monotonicity
validation. Production and the Oracle both implement prefix-max
semantics; on non-decreasing `availableAt` the prefix maximum equals the
last element, so all WM-A..WM-F truths are unchanged. Group 148 is now a
permanent regression case in `tests/core/availability-prefix-max.test.ts`
(fail-before/pass-after logs in the FIX-T010-1 handoff), and the property
generator samples non-monotonic `availableAt` across the full domain
(§4), where gate monotonicity is again a theorem.

**Superseded in part (FIX-T012-1, ADR-002):** the T012 independent
review showed ADR-001's premise "a value at k consumes bars 0..k" is
false for SMA (section 6.2: finite window): prefix maxima over-postpone
pure-SMA chains when a late bar falls outside the usable window (R3:
SMA5 + minHistoryBars 11 + bar 0 late by 10 days reported
NO_EXECUTABLE_BAR instead of READY with lost 10). Availability is now
the consumption-window maximum `max(availableAt[depStart(k)..k])`
(C-AVAIL-WINDOWMAX), with `depStart` recursing over the bars each value
consumes (SMA: window start; EMA/RSI: first valid input). The
no-lookahead guarantee is preserved; gate monotonicity in
`minHistoryBars` is not a specification requirement and no longer
holds (the window slides past late bars). Group 148 is unchanged (its
late bar is inside the window); the new deterministic cases are in
`tests/core/availability-window-max.test.ts`, and the property suites
assert the window invariant plus window-bite coverage (§4).

## 9. Coverage

Command: `npx vitest run --coverage --coverage.provider=v8
--coverage.include='src/core/**' --coverage.include='src/io/**'
--coverage.include='src/fixtures/**'` (`@vitest/coverage-v8` 3.2.7 added
as a devDependency). Summary: `evidence/tests/coverage/coverage-summary.json`.

| File | Lines | Branch | Notes |
|---|---|---|---|
| core/analyze.ts | 100% | 100% | |
| core/availability.ts | 100% | 100% | |
| core/indicators.ts | 100% | 100% | |
| core/report.ts | 100% | 100% | lone-surrogate UTF-8 branch covered by spec-matrix digest tests |
| core/validate.ts | 99.5% | 95.6% | remaining: defensive time-parse fallthrough |
| core/graph.ts | 97.2% | 98.4% | remaining: cross-timeframe mismatch via derived root (unreachable by construction — derived timeframe comes from the parent chain) and the post-cycle processed-count guard (defensive; cycles are rejected earlier) |
| io/json.ts | 100% | 96.7% | |
| io/csv.ts | 97.1% | 92.4% | remaining: defensive probe-error remapping for series-level errors |
| fixtures/presets.ts, synthetic.ts | 100% | 100% | |
| **Total (core+io+fixtures)** | **99.0%** | **96.9%** | types.ts is type-only (no runtime lines) |

All P0 paths (indicator formulas, index propagation, gate/signal/exec
selection, loss counting, validation rejections, import parsing) are
covered; the uncovered lines above are defensive branches documented
here rather than forced with artificial inputs.
