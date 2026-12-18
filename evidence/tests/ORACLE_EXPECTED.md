# ORACLE_EXPECTED — WarmupMap independent Oracle truth table (P051-T003)

This document is the hand-derived ground truth for the WarmupMap mathematical
contract. The Oracle in `tests/oracle/oracle.ts` was written from the frozen
formulas in PROJECT_BOOK section 6; the numbers below were derived by hand
(fractions shown where they matter) and are asserted literally in
`tests/oracle/oracle.test.ts` and `tests/oracle/wm-scenarios.test.ts`.
Production code (T005 indicators, T006 time alignment) must match this table.
If production output disagrees, the production code is wrong until a spec
amendment says otherwise — this file is never edited to fit production output
(IMPLEMENTATION_PLAN P051-T003 failure fallback).

Machine-readable copy of the scenario truths: `evidence/tests/oracle_outputs.json`
(regenerated deterministically by the scenario tests; includes the SHA-256 of
each fixed input in its raw `warmupmap.spec/1` JSON form).

## 1. Formulas and conventions

Notation: an indicator consumes a sequence of inputs in which some entries may
be *undefined* (an upstream indicator that is not yet defined). The *valid
inputs* are the defined entries, in order; `p` is the original index of the
first valid input. All indices below are 0-based original indices.

- **SMA(N)** — arithmetic mean of the last N valid inputs, full window
  required. First defined at valid position N-1, original index `p+N-1`.
- **EMA(N)** — `alpha = 2/(N+1)`. Seeded at valid position N-1 (index
  `p+N-1`) with the SMA of the first N valid inputs; afterwards
  `ema <- alpha*v + (1-alpha)*ema`.
- **RSI_WILDER(N)** — changes are taken between consecutive valid inputs.
  Initial `avgGain`/`avgLoss` are the simple means of the gains/losses of the
  first N changes; the first RSI sits at valid position N (index `p+N`).
  Afterwards Wilder smoothing: `avgGain <- (avgGain*(N-1)+gain)/N`, likewise
  for `avgLoss`. `RSI = 100 - 100/(1 + avgGain/avgLoss)`.
- **Chaining** — an indicator fed by another indicator sees the upstream
  undefined prefix as invalid input, so its valid sequence starts at the
  upstream first-defined index and the formulas above apply unchanged.
- **minHistoryBars** (section 6.3) —
  `usableIndex = max(firstDefinedIndex, minHistoryBars-1)`;
  `firstUsableAt` is the consumption-window maximum of `availableAt` over
  root bars `depStart(usableIndex)..usableIndex`, and `firstDefinedAt`
  the window maximum over `depStart(firstDefinedIndex)..firstDefinedIndex`
  (convention C-AVAIL-WINDOWMAX below; at first definition the window is
  the full prefix, and on non-decreasing `availableAt` both equal the
  `availableAt` of the bars at those indices, the literal section 6.5
  reading). `requiredHistoryBars` is the root-coordinate requirement
  `max(closedFormFirstDefinedIndex+1, minHistoryBars)` (C-REQHIST).
- **Strategy Gate** (section 6.5) — `T_effective = max(firstUsableAt)` over
  the required indicators.
- **Signal / execution bars** (section 6.6) —
  `B_signal = min{b : b.closeAt >= T_effective}` over the base series;
  `B_exec = min{b : b.openAt >= B_signal.closeAt}`.
- **Sample loss** (section 6.7) —
  `N_eval = #{b : evaluationStart <= b.openAt < evaluationEnd}`;
  `N_lost = #{b in eval : b.closeAt < B_signal.closeAt}`;
  `LossRate = N_lost / N_eval`. `signalEligibleBars` counts evaluation bars
  with `closeAt >= B_signal.closeAt`; `executableBars` counts evaluation bars
  with `openAt >= B_exec.openAt`; `executionLagBars = execIndex - signalIndex`
  (base-series indices).

### Oracle conventions (specification silent; binding on T005/T006 parity)

| ID | Situation | Convention |
|---|---|---|
| C-RSI-CONST | RSI with `avgGain = avgLoss = 0` (constant input) | `RSI = 50`. (`avgLoss=0<avgGain` gives 100; `avgGain=0<avgLoss` gives 0 by the formula.) The specification does not name this case; 50 is the neutral midpoint and keeps RSI defined from index `p+N` on constant data. T005 must produce 50 here; the final-review brief discloses this convention. |
| C-LOSS-NOSIGNAL | No signal bar exists | `warmupLostBars = N_eval`, `warmupLostRate = 1`, `signalEligibleBars = executableBars = 0`. This is the continuous extension of section 6.7, which already yields `N_eval` whenever `B_signal` closes after every evaluation bar. |
| C-STATUS-NOSIGNAL | Indicators defined but no base bar has `closeAt >= T_effective` | Status `NO_EXECUTABLE_BAR` with `firstSignalBar = null` (the data cannot execute anything). `INSUFFICIENT_HISTORY` is reserved for indicator history itself being short. |
| C-USABLE-OOR | `firstDefinedIndex` exists but `usableIndex` (from `minHistoryBars`) is beyond the series end | Status `INSUFFICIENT_HISTORY`; `usableIndex` reports the computed index; `firstUsableAt = null`; `firstDefinedAt` still reported. |
| C-EXEC-SCOPE | Where `B_signal`/`B_exec` are searched | Over the whole base series (section 6.6 defines them over base bars, not the evaluation window). `NO_EXECUTABLE_BAR` only when no executable bar exists in the series at all; an executable bar after the window still yields `READY` with `executableBars` counting in-window bars only. |
| C-REQHIST | `requiredHistoryBars` on a chained node | Root-coordinate stable requirement (FIX-T012-3, restated by FIX-T012-R N5/N10): `stableFirstDefinedIndex+1` raised by a declared `minHistoryBars`, the stable closed form propagating through the chain — 29 for an SMA10 chained on an SMA20 (its own formula requirement is 10, but the root series must supply 29 bars), and at least a stability-declared parent's `minHistoryBars` for its child. When DEFINED it equals `usableIndex+1` (also reported as `rootBarsToUsable`), where `usableIndex` is the first finite stable value at or after the requirement (C-FINITE-RESULT); otherwise it is the stable closed-form requirement, at least `rootBarCount+1`. Basis: section 6.3's `minHistoryBars` is a count of history bars in the node's timeframe and `usableIndex` is a root-coordinate index, so the reported requirement must be in root coordinates to be comparable with the series length. |
| C-AVAIL-WINDOWMAX | `availableAt` non-monotonic within a series (a later bar visible before an earlier one; valid input, `validateInput` requires only `availableAt >= closeAt` per bar) | `firstDefinedAt = max(availableAt[depStart(firstDefinedIndex)..firstDefinedIndex])` and `firstUsableAt = max(availableAt[depStart(usableIndex)..usableIndex])` over the node's root series, where `depStart(k)` is the earliest root bar the value at k consumes, defined recursively over the node's valid inputs: SMA(N) starts at its window start (the (validCount(k)-N+1)-th valid input's root index) recursed through the parent's depStart; EMA/RSI_WILDER start at their first valid input index p recursed the same way (so any chain with an EMA/RSI link consumes the full prefix, depStart = 0); a field input starts at the bar itself. Basis (FIX-T012-1 adjudication, `docs/ADR/ADR-002-availableat-consumption-window-max.md`, superseding ADR-001/C-AVAIL-PREFIXMAX): sections 6.2 (SMA is a finite window), 6.5 step 3, and 11 (no use of data before its `availableAt`) jointly require the latest `availableAt` among the bars the value actually consumes — the literal 6.5 reading looks ahead when a consumed bar is late, the ADR-001 prefix maximum over-postpones when an unconsumed bar is late (T012 R3: SMA5 + minHistoryBars 11 + bar 0 late by 10 days was misreported NO_EXECUTABLE_BAR). At the first-defined index depStart is always 0, so `firstDefinedAt` equals the old prefix maximum there. Monotonic equivalence: if `availableAt` is non-decreasing, the window maximum at k is `availableAt[k]` itself, so every WM-A..WM-F truth below is unchanged; the convention bites only on non-monotonic input. Raising `minHistoryBars` slides the window and may move `firstUsableAt` earlier when the window passes a late bar — correct, since the new usable value does not consume it (the T010 counterexample `property-seed20261216-group148`, whose late bar lies inside the window, is unchanged). No monotonicity validation is added — non-monotonic input stays legal. Period-1 refinement (FIX-T012-R N3): EMA(1) at k consumes only input k, and RSI(1) at k consumes inputs k-1 and k (its previous valid input), so their depStart does not reach back to the first valid input; EMA/RSI with period > 1 keep the full-prefix rule above. |
| C-STABLE-PROPAGATION | A parent declares `minHistoryBars` beyond its formula requirement (FIX-T012-R N5) | A node's usable values are computed on its parent's *effective* series (parent values from the parent's `usableIndex` on; masked before). The node's stable series is its kernel over that effective input; `usableIndex` is the first finite stable value at or after `max(stableFirstDefinedIndex, minHistoryBars-1)`, and `firstUsableAt` is the consumption-window maximum over the stable dependency window. `firstDefinedIndex`/`firstDefinedAt` keep the full-series (formula) reading. Basis: section 6.3's stability declaration means parent values before the parent's usable index are not yet stable, so a child consuming them would inherit instability the parent explicitly disclaimed (T012-R N5: parent SMA2 `minHistoryBars: 5`, child SMA1 was reported usable at index 1). When every parent's `minHistoryBars` equals its formula requirement the stable and full readings coincide, so WM-A..WM-F truths are unchanged. |
| C-FINITE-RESULT | Indicator arithmetic overflows to a non-finite result (FIX-T012-R N2) | A non-finite kernel result (SMA/EMA/RSI) is undefined (`null`), never a usable value: `usableIndex` advances to the next finite stable value, and a node with no finite stable value at or after its candidate is `INSUFFICIENT_HISTORY` (never READY-at-null). Validation additionally bounds `|close| <= 1e15` (`CLOSE_OUT_OF_RANGE`), so accepted inputs keep every chain finite; the kernel rule governs programmatically constructed inputs beyond that bound. |

## 2. Small-sequence hand derivation (SMA5 / EMA5 / RSI5)

Prices (15 values, index 0..14):

```
10, 12, 11, 13, 12, 14, 13, 15, 14, 16, 15, 17, 16, 19, 17
```

Changes (index 1..14): `+2, -1, +2, -1, +2, -1, +2, -1, +2, -1, +2, -1, +3, -2`.

### SMA5 — window sums / 5

| index | window | sum | SMA5 |
|---|---|---|---|
| 4 | 10,12,11,13,12 | 58 | 11.6 |
| 5 | 12,11,13,12,14 | 62 | 12.4 |
| 6 | 11,13,12,14,13 | 63 | 12.6 |
| 7 | 13,12,14,13,15 | 67 | 13.4 |
| 8 | 12,14,13,15,14 | 68 | 13.6 |
| 9 | 14,13,15,14,16 | 72 | 14.4 |
| 10 | 13,15,14,16,15 | 73 | 14.6 |
| 11 | 15,14,16,15,17 | 77 | 15.4 |
| 12 | 14,16,15,17,16 | 78 | 15.6 |
| 13 | 16,15,17,16,19 | 83 | 16.6 |
| 14 | 15,17,16,19,17 | 84 | 16.8 |

First defined at index 4 = `p+N-1 = 0+5-1`. Indices 0..3 undefined.

### EMA5 — alpha = 2/6 = 1/3, seed = SMA of first 5 = 58/5 = 11.6 at index 4

Recurrence `ema <- ema + (v - ema)/3`:

| index | v | derivation | EMA5 |
|---|---|---|---|
| 4 | 12 | seed 58/5 | 11.6 |
| 5 | 14 | 11.6 + 2.4/3 | 12.4 |
| 6 | 13 | 12.4 + 0.6/3 | 12.6 |
| 7 | 15 | 12.6 + 2.4/3 | 13.4 |
| 8 | 14 | 13.4 + 0.6/3 | 13.6 |
| 9 | 16 | 13.6 + 2.4/3 | 14.4 |
| 10 | 15 | 14.4 + 0.6/3 | 14.6 |
| 11 | 17 | 14.6 + 2.4/3 | 15.4 |
| 12 | 16 | 15.4 + 0.6/3 | 15.6 |
| 13 | 19 | 15.6 + 3.4/3 = 251/15 | 16.733333… |
| 14 | 17 | 251/15 + (17-251/15)/3 = 757/45 | 16.822222… |

(The alternating +2/-1 pattern makes EMA5 track SMA5 exactly until index 12;
the +3 change at index 13 breaks the symmetry and the two recursions diverge,
which is what makes this sequence a useful cross-check rather than a
coincidence to hide behind. A second, asymmetric EMA check is asserted in the
tests: EMA3 on `[1,2,4,8]` seeds at `7/3` (index 2) and gives
`8/2 + (7/3)/2 = 31/6` at index 3.)

### RSI5 (Wilder) — exact fractions

Initial averages over the first 5 changes (`+2,-1,+2,-1,+2`):
`avgGain = (2+0+2+0+2)/5 = 6/5`, `avgLoss = (0+1+0+1+0)/5 = 2/5`,
`RS = 3`, `RSI = 100 - 100/4 = 75` at index 5 (`p+N = 0+5`).

Each later step applies `avg <- (avg*4 + x)/5` with the new change's
gain/loss:

| index | change | avgGain | avgLoss | RS | RSI |
|---|---|---|---|---|---|
| 5 | — (initial) | 6/5 = 1.2 | 2/5 = 0.4 | 3 | 75 |
| 6 | -1 | 24/25 = 0.96 | 13/25 = 0.52 | 24/13 | 2400/37 ≈ 64.864865 |
| 7 | +2 | 146/125 = 1.168 | 52/125 = 0.416 | 73/26 | 7300/99 ≈ 73.737374 |
| 8 | -1 | 584/625 = 0.9344 | 333/625 = 0.5328 | 584/333 | 58400/917 ≈ 63.685932 |
| 9 | +2 | 3586/3125 = 1.14752 | 1332/3125 = 0.42624 | 1793/666 | 179300/2459 ≈ 72.915819 |
| 10 | -1 | 14344/15625 = 0.918016 | 8453/15625 = 0.540992 | 14344/8453 | 1434400/22797 ≈ 62.920560 |
| 11 | +2 | 88626/78125 = 1.1344128 | 33812/78125 = 0.4327936 | 44313/16906 | 4431300/61219 ≈ 72.384390 |
| 12 | -1 | 354504/390625 = 0.90753024 | 213373/390625 = 0.54623488 | 354504/213373 | 35450400/567877 ≈ 62.426194 |
| 13 | +3 | 2589891/1953125 = 1.32602419 | 853492/1953125 = 0.4369879 | 2589891/853492 | 258989100/3443383 ≈ 75.213562 |
| 14 | -2 | 10359564/9765625 = 1.06081935 | 7320218/9765625 = 0.74959032 | 5179782/3660109 | 517978200/8839891 ≈ 58.595542 |

Edge truths (asserted): constant sequence → RSI 50 everywhere defined
(C-RSI-CONST); strictly increasing → 100; strictly decreasing → 0;
RSI(1) on `[5,7,6]` → `[undefined, 100, 0]`.

Offset truths (asserted): SMA2 on `[null,null,1,2,3,4]` is first defined at
index 3 with 1.5 (`p=2`); EMA3 on `[null,null,2,4,6,8]` seeds 4 at index 4.

## 3. Chain derivation: SMA20 -> SMA10 first defined at the 29th input

SMA20 on raw inputs first defines at index `0+20-1 = 19`; its outputs at
indices 0..18 are undefined. SMA10 fed by SMA20 therefore has `p = 19` and
first defines at index `19+10-1 = 28` — the 29th raw input bar (acceptance
wording: 「第 29 根」). In general a chain's first-defined index is
`sum(periods) - (links)`-style accumulation: each link adds `period-1` to the
upstream first-defined index (RSI links add `period`).

Value check on inputs `1..40`: SMA20 at index `i` is `mean(i-18 .. i+1)`
(values are index+1), i.e. `i - 8.5`; at index 19 that is 10.5, at index 28
it is 19.5. SMA10-of-SMA20 at index 28 is
`mean(10.5, 11.5, …, 19.5) = 15`; at index 29, `mean(11.5,…,20.5) = 16`.
With a 3-bar undefined prefix the chain first defines at index 31 with the
same value 15 (asserted).

## 4. minHistoryBars derivation (MATH-05)

EMA100 with `minHistoryBars = 400` on a 500-bar series:
`firstDefinedIndex = 99` (100th input), `usableIndex = max(99, 400-1) = 399`
(400th input), `requiredHistoryBars = 400`, policy
`USER_DECLARED_MIN_HISTORY`; the signal bar is index 399 and the executable
bar index 400. On a 350-bar series the same node is `INSUFFICIENT_HISTORY`
with `usableIndex = 399`, `firstUsableAt = null`, `firstDefinedAt` still set
(C-USABLE-OOR).

## 5. Synthetic session timetable (WM-A..WM-D, WM-F)

Sessions are consecutive weekdays from Monday 2026-01-05, 09:30–16:00 UTC,
13 bars of 30 minutes; one daily bar per session (09:30–16:00). WM-B adds
100 warm-up sessions at calendar indices −100..−1 before session 0
(FIX-T012-R N18, §8.2 literal). Key dates (hand-counted weekdays;
asserted in tests):

| session index | date (UTC) | note |
|---|---|---|
| 0 | 2026-01-05 (Mon) | first session |
| 1 | 2026-01-06 (Tue) | base bar 19 closes 13:00 (WM-C) |
| 99 | 2026-05-22 (Fri) | 100th session; daily bar 99 closes 16:00 |
| 100 | 2026-05-25 (Mon) | 101st session; first bar opens 09:30 |
| 259 | 2027-01-01 (Fri) | last WM-A session |
| -100 | 2025-08-18 (Mon) | first WM-B warm-up session (100 sessions before session 0) |
| -1 | 2026-01-02 (Fri) | last WM-B warm-up session; daily bar 99 of WM-B closes 16:00 |

Base-bar index arithmetic: session `s`, intra-session bar `k` (0..12) has
global index `13s + k`, opens at `09:30 + 30k` minutes and closes 30 minutes
later; the last bar of a session closes at 16:00.

Close prices are deterministic and irrelevant to index truth:
`baseClose(i) = round2(100 + 4*sin(i/9) + (i mod 97)*0.07)`; the daily close
of session `s` is `baseClose(13s+12)`. Generators live in
`tests/fixtures/generate.ts`; fixture digests (SHA-256 of the raw JSON form)
are recorded in `oracle_outputs.json` and reproduced in section 9.

## 6. WM-A derivation: 1299 / 3380 / 38.43%

Setup: 260 sessions → 3,380 base bars, 260 daily bars; required indicator is
daily SMA100 only; evaluation window `[2026-01-05T09:30Z, 2027-01-01T16:00Z)`
covers every base bar (`openAt` in window for all 3,380).

1. Daily SMA100 first defines at daily index `0+100-1 = 99` — the 100th daily
   bar, session 99, closing **2026-05-22T16:00:00Z**. No `minHistoryBars`, so
   `usableIndex = 99` and `firstUsableAt = 2026-05-22T16:00:00Z`.
2. `T_effective = 2026-05-22T16:00:00Z` (single required indicator).
3. `B_signal = min{b : closeAt >= 16:00 on 2026-05-22}`. Session 99's bars
   close at 10:00, 10:30, …, 16:00; only the last (k=12) reaches 16:00.
   Index `99*13+12 = 1287+12 = 1299`, closeAt 2026-05-22T16:00:00Z.
4. `B_exec = min{b : openAt >= 2026-05-22T16:00Z}` — the next session's first
   bar, index 1300, opens 2026-05-25T09:30:00Z. `executionLagBars = 1`.
5. `N_eval = 3380`. `N_lost = #{eval bars with closeAt < 2026-05-22T16:00Z}`:
   every bar before index 1299, i.e. `99*13 + 12 = 1299` bars (99 full
   sessions plus the 12 bars of session 99 that close before 16:00).
   `LossRate = 1299/3380 = 0.38431952… ≈ 38.43%`.
6. `signalEligibleBars = 3380 - 1299 = 2081`;
   `executableBars = 3380 - 1300 = 2080`.

Status `READY`. The daily SMA100 value at index 99 is asserted against a
plain in-test mean of daily closes 0..99.

## 7. WM-B, WM-C, WM-D derivations

### WM-B — 100 warm-up sessions before the window

360 sessions (calendar −100..259); evaluation is the WM-A window
`[2026-01-05T09:30Z, 2027-01-01T16:00Z)` (sessions 0..259), 3,380 bars —
§8.2 literal (FIX-T012-R N18): the 100 warm-up sessions are history
*before* the window, not a shifted window. Daily SMA100 first defines
at daily index 99 = calendar session −1, closing **2026-01-02T16:00:00Z**,
so `T_effective = 2026-01-02T16:00:00Z` and `B_signal` is global index
1299 (session −1's last bar) — *before* the window. `N_lost = #{eval
bars with closeAt < 2026-01-02T16:00:00Z} = 0`;
`signalEligibleBars = executableBars = 3380`; `B_exec` is index 1300,
the window's first bar (opens 2026-01-05T09:30:00Z); lag 1; status
`READY`. In-window bars are identical to WM-A's (closes keyed by
calendar session). This is LOSS-02 and LOSS-03 (signal bar before the
window ⇒ zero loss; the normal next-bar-open lag is reported
separately and is not warm-up loss).

### WM-C — two required indicators, gate takes the latest (MATH-06)

Required: daily SMA100 and 30m SMA20. SMA20 first defines at base index 19
(session 1, k=6, closes 2026-01-06T13:00:00Z), so its `firstUsableAt` is
2026-01-06T13:00:00Z. The gate takes
`max(2026-01-06T13:00Z, 2026-05-22T16:00Z) = 2026-05-22T16:00Z` — the daily
indicator dominates. Signal bar (1299), executable bar (1300), and every
sample count are identical to WM-A; the tests assert field-by-field equality
with the WM-A report plus both `firstUsableAt` values.

### WM-D15 — daily availableAt = closeAt + 15min (TIME-02)

Daily bar 99 now becomes available at **2026-05-22T16:15:00Z**, so
`T_effective = 16:15`. Session 99's last base bar closes at 16:00 < 16:15 and
cannot signal (TIME-01: no use before availability). The first base bar with
`closeAt >= 16:15` is session 100's first bar, closing 2026-05-25T10:00:00Z:
`B_signal` = index 1300. `B_exec` = index 1301 (opens 10:00).
`N_lost = #{closeAt < 2026-05-25T10:00Z} = 1300`; rate `1300/3380 ≈ 38.46%`;
`signalEligibleBars = 2080`; `executableBars = 2079`; lag 1.

### WM-DCross — daily availableAt = next session 10:15

Daily bar 99 becomes available **2026-05-25T10:15:00Z**. Session 100's bars
close at 10:00 (k=0, too early), 10:30 (k=1, first satisfying
`closeAt >= 10:15`): `B_signal` = index 1301 (closeAt 10:30), `B_exec` =
index 1302 (opens 10:30). `N_lost = 1301`; rate `1301/3380 ≈ 38.49%`;
`signalEligibleBars = 2079`; `executableBars = 2078`; lag 1. The 15-minute
availability delay past a bar close costs exactly one extra base bar versus
WM-D15 — availability is compared against `closeAt`, never rounded to the
session.

## 8. WM-E and WM-F truths

### WM-E — chain on the generated fixture

40 base bars (closes 1..40), required SMA10-of-SMA20. Per section 3:
`firstDefinedIndex = usableIndex = 28`, value 15 at index 28, undefined at
27. `requiredHistoryBars` (root-coordinate, C-REQHIST) is 29 for the chain
and 20 for the SMA20. `T_effective` is bar 28's close; `B_signal` = 28,
`B_exec` = 29, `N_eval = 40`, `N_lost = 28`, rate 0.7,
`signalEligibleBars = 12`, `executableBars = 11`, lag 1, status `READY`.

### WM-F1 — insufficient indicator history (TIME-05)

50 sessions (650 base bars, 50 daily bars), required daily SMA100. The
formula needs 100 daily bars: `firstDefinedIndex = usableIndex = null`,
`firstDefinedAt = firstUsableAt = null`, indicator status
`INSUFFICIENT_HISTORY`. Report: status `INSUFFICIENT_HISTORY`,
`strategyEffectiveAt = null`, signal/executable bars null (no invented
times), `N_eval = 650`, `N_lost = 650`, rate 1 (C-LOSS-NOSIGNAL),
eligible/executable 0, lag null.

### WM-F2 — signal bar is the last bar (LOSS-04)

100 sessions (1,300 base bars, 100 daily bars). Daily SMA100 usable at
2026-05-22T16:00Z; `B_signal` = index 1299, which is also the final base
bar, so no bar satisfies `openAt >= B_signal.closeAt`. Report: status
`NO_EXECUTABLE_BAR`, `firstSignalBar = 1299`, `firstExecutableBar = null`,
`N_eval = 1300`, `N_lost = 1299`, rate `1299/1300 ≈ 99.92%`,
`signalEligibleBars = 1`, `executableBars = 0`, lag null.

### WM-F3 — T_effective after the base series ends

WM-F2 data with cross-session daily delay: `T_effective =
2026-05-25T10:15:00Z`, after the last base close (2026-05-22T16:00Z). No
signal bar exists. Report: status `NO_EXECUTABLE_BAR`
(C-STATUS-NOSIGNAL), `strategyEffectiveAt = 2026-05-25T10:15:00Z`, signal
and executable bars null, `N_eval = N_lost = 1300`, rate 1, eligible /
executable 0, lag null.

Validation-class negatives (cycle, missing reference, duplicate timestamps,
missing timezone, cross-timeframe edge, …) are T002's territory and are
asserted in `tests/core/validate.test.ts` against the fixtures in
`tests/fixtures/invalid/`; the Oracle assumes validated input and throws on a
cycle or missing reference rather than fabricating a report.

## 9. Scenario truth table (summary)

| scenario | status | T_effective | signal idx | exec idx | N_eval | N_lost | rate | eligible | executable | lag |
|---|---|---|---|---|---|---|---|---|---|---|
| WM-A | READY | 2026-05-22T16:00:00Z | 1299 | 1300 | 3380 | 1299 | 1299/3380 ≈ 38.43% | 2081 | 2080 | 1 |
| WM-B | READY | 2026-01-02T16:00:00Z | 1299 | 1300 | 3380 | 0 | 0 | 3380 | 3380 | 1 |
| WM-C | READY | 2026-05-22T16:00:00Z | 1299 | 1300 | 3380 | 1299 | 1299/3380 ≈ 38.43% | 2081 | 2080 | 1 |
| WM-D15 | READY | 2026-05-22T16:15:00Z | 1300 | 1301 | 3380 | 1300 | 1300/3380 ≈ 38.46% | 2080 | 2079 | 1 |
| WM-DCross | READY | 2026-05-25T10:15:00Z | 1301 | 1302 | 3380 | 1301 | 1301/3380 ≈ 38.49% | 2079 | 2078 | 1 |
| WM-E | READY | bar 28 close | 28 | 29 | 40 | 28 | 0.7 | 12 | 11 | 1 |
| WM-F1 | INSUFFICIENT_HISTORY | null | null | null | 650 | 650 | 1 | 0 | 0 | null |
| WM-F2 | NO_EXECUTABLE_BAR | 2026-05-22T16:00:00Z | 1299 | null | 1300 | 1299 | 1299/1300 | 1 | 0 | null |
| WM-F3 | NO_EXECUTABLE_BAR | 2026-05-25T10:15:00Z | null | null | 1300 | 1300 | 1 | 0 | 0 | null |

Fixture input digests (SHA-256 of `JSON.stringify(toRaw(input))`, raw
`warmupmap.spec/1` form; regeneration must reproduce these exactly):

| scenario | inputSha256 |
|---|---|
| WM-A | `98d49cae0bb8c6f81e984c787233260b1fd181d92817c5c3e89e2d565a78bc9f` |
| WM-B | `e9f1892747f7357164dad7096d17f497d4ab497cf3b03cf99f9ffa86fc100621` |
| WM-C | `51922241cc6148713a15c4e483b85160333718d3a4376f07321707b085434ec5` |
| WM-D15 | `390f7e796d01de5af2d0aa317f27aafd406b157d0ca3f84981eb9eb17ec459ae` |
| WM-DCross | `33e5bd1c225e73c7580ee62d5a589804bf521bcc64260a708c446bccf04a827c` |
| WM-E | `7ade0f0d1bc8ecd90392f67c5db1ba8e3cb3548fa7e4d31f168a65249770b1fd` |
| WM-F1 | `739d9ae6a1b9cc16127d2499bfe55d7766872af4e6f8bac0427062d41f1a9ac5` |
| WM-F2 | `6e029cb910b751a0575772bde6ea9493001ea564bfe08940383775bb46974c93` |
| WM-F3 | `1df7c9a8a19423816ce702d29759177236568d72d2f3a96dbe3509c3ee46338e` |

## 10. Acceptance mapping

| plan item | where asserted |
|---|---|
| MATH-01 SMA first defined at Nth valid input | `oracle.test.ts` SMA5 table + offset case |
| MATH-02 EMA SMA seed at Nth valid input | `oracle.test.ts` EMA5 table + EMA3 [1,2,4,8] |
| MATH-03 RSI after N changes (N+1 prices) | `oracle.test.ts` RSI5 table + edges |
| MATH-04 SMA20→SMA10 at 29th raw input | `oracle.test.ts` chain + `wm-scenarios.test.ts` WM-E |
| MATH-05 minHistoryBars 400 + EMA100 split | `oracle.test.ts` MATH-05 (incl. C-USABLE-OOR) |
| MATH-06 gate takes latest | `wm-scenarios.test.ts` WM-C |
| MATH-07 deterministic rerun | `wm-scenarios.test.ts` digest + report equality |
| TIME-01 availability respected | WM-D15 previous-bar assertions |
| TIME-02 +15min delay postpones signal | WM-D15 |
| TIME-03 exec is the next bar | WM-A lag = 1, exec index 1300 ≠ signal 1299 |
| TIME-04 pre-window warm-up ⇒ 0 lost | WM-B |
| TIME-05 insufficient history, no invented times | WM-F1 |
| LOSS-01 WM-A 1299/3380/38.43% | WM-A |
| LOSS-02 WM-B 0 lost | WM-B |
| LOSS-03 signal before window ⇒ 0 lost | WM-B |
| LOSS-04 no executable bar | WM-F2, WM-F3 |

Assertion count: 160 `expect(...)` calls across the two Oracle test files
(48 in `oracle.test.ts`, 112 in `wm-scenarios.test.ts`), plus per-index
series comparisons inside `expectSeries` (each table row is an individual
assertion). The T003 completion bar (≥20 fixed assertions producible by the
Oracle alone) is met several times over; every expectation above is a
hand-derived literal, not an Oracle output copied back into the tests.
