# ADR-001 — Availability times are prefix maxima of `availableAt`

Status: accepted (FIX-T010-1 adjudication, 2026-12-14);
superseded by ADR-002 (FIX-T012-1, 2026-12-14) — the
no-lookahead requirement below stands, but the "consumes bars
0..k" premise is corrected to the consumption window for SMA
chains. This file is retained as the historical record.
Scope: `src/core/availability.ts`, `tests/oracle/oracle.ts`,
Oracle convention C-AVAIL-PREFIXMAX
(`evidence/tests/ORACLE_EXPECTED.md`)

## Context

WarmupMap reports, per indicator node, `firstDefinedAt` and
`firstUsableAt`: the instants at which the node's first defined value
and its first usable (post-`minHistoryBars`) value become visible.
The strategy gate is `T_effective = max(firstUsableAt)` over the
required indicators (PROJECT_BOOK section 6.5), and the first signal
bar is the first base bar closing at or after `T_effective`.

The original implementation read section 6.5 step 3 literally: the
time reported for index `k` was `availableAt` of the single root bar
at index `k`. That reading is correct only while `availableAt` is
non-decreasing within a series. `validateInput` requires
`availableAt >= closeAt` per bar but imposes no ordering between
bars, so out-of-order availability (a later bar visible before an
earlier one — late corrections, vendor replays, merged feeds) is
legal input.

## Counterexample (T010 property testing)

`evidence/tests/counterexamples/property-seed20261216-group148.json`
(seed 20261216, group 148) is a single 25-bar base series whose
`availableAt` sequence is non-monotonic; e.g. bar 12 becomes
available at `1767643200000` while bar 14 is available at
`1767478500000`. The required indicator `ind-1` (SMA13) first defines
at index 12, so the literal rule set the gate to `1767643200000`.
Raising `ind-1.minHistoryBars` to 15 moved `usableIndex` to 14 and
the literal rule moved the gate *earlier*, to `1767478500000` —
demanding more history made the strategy effective sooner. Worse,
the SMA13 value at index 14 is computed from bars 2..14, including
bar 12, which is not visible until `1767643200000`; marking it
usable at `1767478500000` uses data before its `availableAt`,
violating PROJECT_BOOK section 11 (no use of data that only becomes
visible later).

## Decision

`firstDefinedAt` and `firstUsableAt` are **prefix maxima** of
`availableAt` over the root-series bars the value consumes:

```
firstDefinedAt = max(availableAt[0..firstDefinedIndex])
firstUsableAt  = max(availableAt[0..usableIndex])
```

An indicator value at root index `k` consumes root bars `0..k`. For
a chained node the consumed prefix is the root series' bars `0..k`
where `k` is the node's index in root coordinates (the same
coordinate `usableIndex` already uses), because every upstream value
feeding it is itself computed from that root prefix. The value is
visible at the moment its last-arriving constituent bar becomes
visible — and not before.

`validateInput` is unchanged: non-monotonic `availableAt` remains
legal input. Its effect is now only to postpone availability to the
prefix maximum, never to reject the input or to leak future data.

## Equivalence on monotonic input (proof)

Claim: if `availableAt[0..n-1]` is non-decreasing, then for every
`k`, `max(availableAt[0..k]) = availableAt[k]`.

Proof: non-decreasing means `availableAt[i] <= availableAt[k]` for
all `i <= k`, so `availableAt[k]` is an upper bound of the prefix
and is attained at `i = k`; hence it is the maximum. ∎

Consequently, on monotonic input the prefix-max rule reproduces the
literal section 6.5 rule exactly — same `firstDefinedAt`,
`firstUsableAt`, gate, signal/executable bars and sample-loss
counts. All WM-A..WM-F fixtures have non-decreasing `availableAt`
(their delays are uniform per series), so every hand-derived truth
in `ORACLE_EXPECTED.md` sections 6–9 is unchanged; this is verified
by the unchanged WM test suites passing against both production
code and the Oracle after the change.

## Consequences restored on the full domain

- **No lookahead at the constituent level.** For every node,
  `firstUsableAt >= availableAt[i]` for all consumed bars
  `i <= usableIndex`, by construction of the maximum. Section 11
  holds for arbitrary (not just monotonic) availability.
- **Gate monotonicity in `minHistoryBars`.** Prefix maxima are
  non-decreasing in `k`; raising `minHistoryBars` can only raise
  `usableIndex`, so `firstUsableAt` and `T_effective` never move
  earlier. This is the property whose failure produced group 148;
  it is now a theorem on the whole input domain, and the property
  generator no longer constrains `availableAt` to be
  non-decreasing.
- **Delay monotonicity.** Increasing any bar's `availableAt` can
  only increase (or keep) every prefix maximum covering it, so
  delaying availability never advances a signal; a uniform delay
  `d` shifts each prefix maximum by exactly `d`.

## Relation to the section 6.5 text

Section 6.5 step 3 describes the usable time via the usable bar's
`availableAt`. Read together with section 11's no-lookahead rule,
that description presupposes the consumed prefix is already visible
at that instant — true exactly when `availableAt` is
non-decreasing. This ADR records the interpretation that satisfies
both sections on all legal input: the usable bar's `availableAt`
generalised to the latest `availableAt` among the bars the value
consumes. On the domain section 6.5's wording covers literally, the
two readings coincide (proof above), so no frozen WM truth is
revised; the change is a completion of the model on input the
literal wording did not address, not a revision of derived truths.

## Impact

- Only non-monotonic-`availableAt` inputs change behaviour:
  availability (and hence gates, signals and loss counts) moves
  later, to the prefix maximum. Monotonic inputs are byte-identical
  in output.
- Indices (`firstDefinedIndex`, `usableIndex`), indicator values,
  statuses and `requiredHistoryBars` are unaffected.
- Cost: one O(n) prefix-max pass per root series in production
  (`availability.ts` caches it per series); the Oracle derives the
  same quantity by an independent direct scan of the consumed
  prefix.
- The alternative — rejecting non-monotonic `availableAt` in
  validation — was not adopted: out-of-order arrival is a real
  property of market data feeds, and the adjudication keeps such
  input legal with correct (postponed) availability instead of
  shrinking the input domain.

## Regression evidence

`tests/core/availability-prefix-max.test.ts` replays group 148
(gate stays at `1767643200000` when `minHistoryBars` rises to 15;
moves to the prefix maximum `1767744000000` at 20) and covers
single-indicator, chained and WM-D-style mixed-delay
non-monotonic scenarios against hand-computed prefix maxima, with
Oracle parity on each. The property suites
(`tests/core/property.test.ts`, seeds 20261215/20261216/20261217,
600 + 150 + 150 groups) now sample non-monotonic `availableAt`
across the full domain and assert the prefix-max invariant and
gate monotonicity throughout.
