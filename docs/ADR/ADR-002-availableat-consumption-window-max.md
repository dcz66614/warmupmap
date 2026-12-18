# ADR-002 — Availability times are consumption-window maxima of `availableAt`

Status: accepted (FIX-T012-1 adjudication, 2026-12-14)
Supersedes: ADR-001 (prefix maxima) — ADR-001 is retained as the
historical record of the FIX-T010-1 adjudication; its no-lookahead
requirement stands, its "consumes bars 0..k" premise is corrected
below.
Scope: `src/core/availability.ts`, `src/core/types.ts`,
`tests/oracle/oracle.ts`, Oracle convention C-AVAIL-WINDOWMAX
(`evidence/tests/ORACLE_EXPECTED.md`), and C-REQHIST
(root-coordinate `requiredHistoryBars`, FIX-T012-3).

## Context

WarmupMap reports, per indicator node, `firstDefinedAt` and
`firstUsableAt`: the instants at which the node's first defined
value and its first usable (post-`minHistoryBars`) value become
visible. The strategy gate is `T_effective = max(firstUsableAt)`
over the required indicators (PROJECT_BOOK section 6.5).

ADR-001 set both times to the prefix maximum
`max(availableAt[0..k])`, on the premise that "an indicator value
at root index k consumes root bars 0..k". That premise holds for
EMA and RSI-Wilder (their recurrences depend on every input from
the first valid one) but not for SMA: section 6.2 defines SMA(N)
as the mean of the most recent N valid inputs — a finite window.
A pure SMA chain at root index k consumes only
`k - sum(N_i - 1) .. k`, not the full prefix.

## Counterexample (T012 independent review, R3)

40 bars of 30 minutes; bar 0's `availableAt` is 10 days after its
close (a late correction), every other bar is available at its
close. SMA5 with `minHistoryBars = 11` has `usableIndex = 10`;
the value at index 10 is the mean of closes 6..10, all visible by
bar 10's `availableAt` (2026-01-05T15:00Z). Prefix-max semantics
reported `firstUsableAt` = bar 0's `availableAt`
(2026-01-15T10:00Z), no signal bar, `warmupLostBars = 40`,
status `NO_EXECUTABLE_BAR` — a READY strategy misreported as
unexecutable because of a bar its usable value never consumed.
The same input under EMA5 is correctly postponed by bar 0 (EMA
does consume it), and a late bar inside the SMA window (bar 8)
was already handled correctly by both rules. The defect is
one-sided: over-postponement of pure-SMA chains under
non-monotonic `availableAt` when `minHistoryBars` pushes the
usable window past a late bar. `firstDefinedAt` is unaffected
(at first definition the consumption window is the full prefix),
and monotonic-`availableAt` inputs (all WM-A..WM-F) are
unaffected.

The T012 review also identified why the gates missed this: the
Oracle shared the C-AVAIL-PREFIXMAX convention and the property
tests asserted the prefix-max invariant itself, so parity could
not detect the deviation. The specification anchor is the joint
reading of sections 6.2 (SMA is a finite window), 6.5 step 3
(the usable bar's `availableAt`), and 11 (no use of data before
its `availableAt`): the only consistent semantics is the latest
`availableAt` among the bars the value actually consumes. The
literal 6.5 reading (usable bar only) would look ahead when a
consumed bar arrives late; the prefix maximum over-postpones
when an unconsumed bar arrives late.

## Decision

`firstDefinedAt` and `firstUsableAt` are **consumption-window
maxima** of `availableAt`:

```
firstDefinedAt = max(availableAt[depStart(firstDefinedIndex)..firstDefinedIndex])
firstUsableAt  = max(availableAt[depStart(usableIndex)..usableIndex])
```

where `depStart(k)`, the earliest root bar consumed by the value
at root index k, is defined recursively over the node's valid
inputs (the subsequence the kernel computes over):

- **SMA(N):** the window start — the (validCount(k)-N+1)-th valid
  input's root index — recursed through the parent node's
  depStart at that index.
- **EMA / RSI_WILDER (period > 1):** the first valid input index
  p, recursed the same way. Any chain containing an EMA/RSI link
  of period > 1 therefore consumes the full root prefix
  (depStart = 0), recovering ADR-001 behaviour for those chains.
- **EMA(1) / RSI_WILDER(1) (FIX-T012-R N3, recorded here in
  FIX-T015 F5):** period-1 recurrences do not consume the full
  prefix. EMA(1) has alpha = 1, so its value at k is the current
  input alone — depStart(k) = k. RSI_WILDER(1) reads the single
  change between the previous valid input and k — depStart(k) =
  the previous valid input's root index. Both then recurse
  through the parent node's depStart at that index. This
  refinement postdates this ADR's original text (which stated
  the EMA/RSI rule unconditionally); behaviour was already
  implemented and recorded as C-AVAIL-WINDOWMAX's period-1
  clause in `ORACLE_EXPECTED.md`, and is verified by the
  Codex-confirmation F5 probes: EMA(1)/RSI(1) with
  `minHistoryBars = 4` and a late bar 0 signal at index 3
  (lost 3), while the EMA(2) contrast keeps the full-prefix rule
  and is postponed by bar 0.
- **Field input:** the bar itself (depStart(k) = k at the leaf).

`validateInput` is unchanged: non-monotonic `availableAt` remains
legal input. Its effect is to postpone a value to the latest
`availableAt` among the bars it consumes — never to reject the
input, never to leak future data, and never to postpone for a
bar outside the consumption window.

`requiredHistoryBars` becomes root-coordinate in the same fix
(FIX-T012-3, C-REQHIST): `max(closedFormFirstDefinedIndex + 1,
minHistoryBars ?? 0)`, the closed form propagating through the
chain (SMA10 on SMA20 reports 29, not 10). When the node is
DEFINED this equals `usableIndex + 1`.

## Equivalence on monotonic input (proof)

Claim: if `availableAt[0..n-1]` is non-decreasing, then for
every k and every window start s <= k,
`max(availableAt[s..k]) = availableAt[k]`.

Proof: non-decreasing means `availableAt[i] <= availableAt[k]`
for all i <= k, so `availableAt[k]` is an upper bound of the
window and is attained at i = k; hence it is the maximum. ∎

Consequently the window-max rule, the ADR-001 prefix-max rule,
and the literal section 6.5 rule all coincide on monotonic
input. All WM-A..WM-F fixtures have non-decreasing `availableAt`,
so every hand-derived truth in `ORACLE_EXPECTED.md` sections 6–9
is unchanged; the only `oracle_outputs.json` change is the
FIX-T012-3 `requiredHistoryBars` field (WM-E chain 10 -> 29) and
the conventions list. This is verified by the WM test suites
passing against both production code and the Oracle after the
change, with the before/after diff recorded in the FIX-T012
handoff.

## Consequences on the full domain

- **No lookahead at the constituent level.** For every node,
  `firstUsableAt >= availableAt[i]` for all consumed bars
  `depStart(usableIndex) <= i <= usableIndex`, by construction
  of the maximum. Section 11 holds for arbitrary (not just
  monotonic) availability — the ADR-001 guarantee is preserved.
- **No over-postponement.** A bar outside the consumption window
  cannot delay the value: delaying `availableAt[i]` for
  `i < depStart(usableIndex)` leaves `firstUsableAt` unchanged.
  This is the T012 correction.
- **Window sliding replaces gate monotonicity.** Raising
  `minHistoryBars` slides the consumption window later; when the
  window slides past a late bar, `firstUsableAt` (and possibly
  the gate) moves earlier. ADR-001 treated gate monotonicity in
  `minHistoryBars` as a restored property; it is not a
  specification requirement — section 6.3 defines `usableIndex`
  only — and under window semantics an earlier gate is correct,
  because the new usable value does not consume the late bar.
  The property suite asserts the window invariant and
  `usableIndex` monotonicity instead. Group 148 (the FIX-T010-1
  counterexample) still passes unchanged: its late bar 12 lies
  inside the SMA13 window at every tested usable index.
- **Delay monotonicity.** Increasing any bar's `availableAt`
  can only increase (or keep) every window maximum covering it,
  so delaying availability never advances a signal; a uniform
  delay d shifts each window maximum by exactly d.
- **`firstDefinedAt` may exceed `firstUsableAt`.** The first
  defined value consumes the full prefix (depStart = 0 there),
  while the usable value may consume a later window that
  excludes an early late bar. The two fields describe different
  values' visibility; the gate reads `firstUsableAt`, whose
  window is the usable value's own consumption.

## Relation to the section 6.5 text

Section 6.5 step 3 describes the usable time via the usable
bar's `availableAt`. Read together with section 6.2's finite SMA
window and section 11's no-lookahead rule, that description
presupposes the consumed bars are already visible at that
instant — true exactly when `availableAt` is non-decreasing.
This ADR records the interpretation that satisfies all three
sections on all legal input: the usable bar's `availableAt`
generalised to the latest `availableAt` among the bars the value
consumes. On the domain section 6.5's wording covers literally,
the readings coincide (proof above), so no frozen WM truth is
revised.

## Impact

- Only non-monotonic-`availableAt` inputs with pure-SMA (sub)chains
  change behaviour: availability moves earlier, from the prefix
  maximum to the consumption-window maximum, exactly when the
  latest-arriving prefix bar lies outside the window. Monotonic
  inputs are byte-identical in output except the FIX-T012-3
  `requiredHistoryBars` field on chained nodes.
- Indices (`firstDefinedIndex`, `usableIndex`), indicator
  values, and statuses' definitions are unaffected; statuses
  change only through the corrected gate (e.g. the R3 case
  NO_EXECUTABLE_BAR -> READY).
- Cost: one O(n) segment-tree build per root series in
  production (`availability.ts`), O(log n) per window query, and
  an O(chain depth) depStart recursion per query; the Oracle
  derives the same quantity by an independent direct scan of
  the consumed window.

## Regression evidence

`tests/core/availability-window-max.test.ts` formalises the R3
case (SMA5 + minHistoryBars 11 + late bar 0 ->
`firstUsableAt` = bar 10's `availableAt`, READY, lost 10), the
in-window late-bar direction, EMA/RSI full-prefix contrasts,
SMA10(SMA20) window-outside/window-inside chained cases, the
mixed SMA(EMA) chain, and the FIX-T012-3 root-requirement cases,
each with Oracle parity. `tests/core/availability-prefix-max.test.ts`
retains group 148 and the FIX-T010-1 scenarios (one expectation
updated: the minHistoryBars 5/6 case now reads the window
maximum T0+9.5h instead of the prefix maximum T0+11.5h).
The property suites (`tests/core/property.test.ts`, seeds
20261215/20261216/20261217, 600 + 150 + 150 groups) assert the
consumption-window invariant, `depStart(firstDefinedIndex) = 0`,
window maximum <= prefix maximum, root-coordinate
`requiredHistoryBars`, and that the window semantics bite
(window maximum strictly below prefix maximum) somewhere in the
600-group sweep.
