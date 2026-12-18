# Input Contract — `warmupmap.spec/1` (P051-T002)

This document records the input boundary implemented in `src/core/validate.ts`.
The frozen specification is `PROJECT_BOOK.md` sections 6–7 and
`IMPLEMENTATION_PLAN.md` section 4; where this document states a numeric
limit, it is an **implementation boundary**, not a specification value.

## Two representations, one conversion boundary

- **Raw (JSON exchange):** all times are ISO-8601 strings **with a timezone**
  (`Z` or an explicit offset such as `+01:00`). Times without a timezone are
  rejected (`MISSING_TIMEZONE`). `availableAt` may be omitted and then
  defaults to `closeAt` (PROJECT_BOOK 6.1).
- **Core:** all times are UTC epoch milliseconds (integers). Conversion
  happens exactly once, inside `validateInput`; core modules never see
  string times.
- Raw indicator inputs use the PROJECT_BOOK 7.1 shape
  (`{"seriesId": ..., "field": "close"}` or `{"nodeId": ...}`); the parser
  normalizes them to the discriminated core `IndicatorInput`
  (`{type: "field", ...}` / `{type: "indicator", ...}`). The discriminated
  shape is also accepted in raw input.

## Indicator timeframe derivation

An indicator's timeframe is the timeframe of the root series reached by
following `input` links to a `field` input. Indicator-to-indicator edges are
therefore same-timeframe by construction (PROJECT_BOOK 6.4). A raw indicator
may redundantly declare `timeframe`; validation rejects it with
`CROSS_TIMEFRAME_EDGE` when it differs from the derived timeframe.

## Validation rules (error codes)

`validateInput` returns `{ ok, errors, input? }`; every error carries
`code`, a locatable `path` (e.g. `series[1].bars[3].closeAt`), and a
human-readable `message`.

| Code | Rule |
|---|---|
| `SCHEMA_MISMATCH` | `schema` must be exactly `warmupmap.spec/1` |
| `INVALID_TYPE` / `MISSING_FIELD`-class | structural type checks on every field |
| `UNSUPPORTED_FIELD` | unknown fields rejected at every level; indicator `field` must be `close`; an indicator `input` object carrying keys of the other shape (`nodeId` in a series-field input, `seriesId`/`field` in an indicator-node input) is rejected at the offending key (FIX-T012-R N11) |
| `DUPLICATE_ID` | ids unique across series and indicators; no duplicate required indicators |
| `MISSING_REFERENCE` | `baseSeriesId`, indicator `seriesId`/`nodeId`, and every `requiredIndicators` entry must exist |
| `MISSING_TIMEZONE` / `INVALID_TIME` | ISO-8601 with timezone; real calendar dates only (e.g. Feb 30 rejected); years `0000`–`0099` are taken literally (FIX-T012-2: `0099-01-01T00:00:00Z` is year 99, epoch ms `-59042995200000`, never 1999). Time-format strictness (FIX-T012-R2 R3-P3-5, current behaviour): fractional seconds carry 1–3 digits — a fourth fractional digit is rejected with `INVALID_TIME`, never truncated (core times are millisecond integers, PROJECT_BOOK 6.1); the UTC offset's hour component must be at most 14 and its minute component at most 59, so `+14:59` is the largest accepted spelling and `+15:00` is rejected with `INVALID_TIME` (real-world offsets never exceed `+14:00`; the parser bound is component-wise) |
| `YEAR_OUT_OF_RANGE` | after timezone-offset conversion the UTC year must lie in `0000`–`9999`; e.g. `0000-01-01T00:30+01:00` (UTC year −1) and `9999-12-31T23:00-02:00` (UTC year 10000) are rejected, because the report/export ISO format cannot represent them (FIX-T012-R N4) |
| `CLOSE_OUT_OF_RANGE` | `|close| <= 1e15` (`LIMITS.maxAbsClose`); a close beyond the bound is rejected so indicator arithmetic stays finite for every accepted input (FIX-T012-R N2) |
| `INPUT_TOO_LARGE` | import text over 128 MiB (UTF-8 bytes), rejected by the io entry points before parsing with the actual byte count (FIX-T012-5) |
| `TIME_ORDER` | `openAt < closeAt`, `availableAt >= closeAt`, `evaluation.start < evaluation.end` |
| `BARS_NOT_INCREASING` / `BARS_OVERLAP` | within a series, `openAt` strictly increases and `[openAt, closeAt)` intervals do not overlap |
| `INVALID_CLOSE` | `close` must be a finite number (NaN/Infinity/non-number rejected) |
| `EMPTY_BARS` / `EMPTY_SERIES_LIST` | at least one series; every series has at least one bar |
| `INVALID_KIND` | `kind` in `SMA`, `EMA`, `RSI_WILDER` |
| `INVALID_PERIOD` | `period` and `minHistoryBars` are positive integers |
| `MIN_HISTORY_TOO_SMALL` | `minHistoryBars` >= the root-coordinate stable requirement `stableFirstDefinedIndex + 1` (PROJECT_BOOK 6.3 read with stable propagation, FIX-T012-R N5/N10): the node's own formula requirement (SMA/EMA `period`, RSI_WILDER `period + 1`) for a series-field input; for a chained input, the parent's stable usable index plus this node's offset — e.g. SMA10-of-SMA20 requires 29, and a child of a parent declaring `minHistoryBars: 5` requires at least 5 |
| `CROSS_TIMEFRAME_EDGE` | declared indicator timeframe differs from the derived timeframe |
| `CYCLE_DETECTED` | indicator dependency cycle (defensive; T004 owns graph checks) |
| `INVALID_STRATEGY_TIMING` | `signalTiming` = `bar_close`, `executionTiming` = `next_bar_open` |
| `EMPTY_REQUIRED_INDICATORS` | at least one required indicator |
| `LABEL_TOO_LONG` | label-length caps (FIX-T015 F3/N2): ids and id references (`series[].id`, `indicators[].id`, `baseSeriesId`, `indicators[].input.seriesId` / `.nodeId`, `strategy.requiredIndicators[]`) at most 128 characters; timeframe labels (`series[].timeframe`, `indicators[].timeframe`) at most 64; other label-class strings (`schema`, `kind`, `input.type`, `input.field`, strategy timings) at most 256, checked before their enum validation. Lengths are UTF-16 code units |
| `LIMIT_EXCEEDED` | implementation limits below |

## Implementation limits (not specification values)

| Limit | Value |
|---|---|
| Series count | 64 |
| Bars per series | 200,000 |
| Total bars | 500,000 |
| Indicator count | 256 |
| `period` | 1 .. 10,000 |
| `minHistoryBars` | root-coordinate stable requirement .. 200,000 |
| `|close|` | <= 1e15 (`LIMITS.maxAbsClose`) |
| Import text (JSON document, one CSV file, or the CSV declarations JSON) | 128 MiB of UTF-8 |
| Id / id-reference length | <= 128 characters (`LIMITS.maxIdLength`, `LABEL_TOO_LONG`) |
| Timeframe label length | <= 64 characters (`LIMITS.maxTimeframeLength`, `LABEL_TOO_LONG`) |
| Other label-class string length | <= 256 characters (`LIMITS.maxLabelLength`, `LABEL_TOO_LONG`) |

Inputs above a limit are rejected with `LIMIT_EXCEEDED` naming the limit;
nothing is silently truncated. The label-length caps (FIX-T015 F3/N2)
exist because a label is repeated into derived artifacts: a timeframe
label enters the canonical digest input and every exported indicator
row of its series, so an unbounded label let a validate-legal
document abort the digest heap (64 MiB label under a 512 MiB cap) or
exceed the maximum JSON string length on report export (200 nodes
sharing a 3 MiB label). With the caps, the largest label expansion
in any accepted input is bounded by 256 indicators x 192 label
characters, and export of every accepted input is representable.
The import-text cap is enforced before
parsing (`INPUT_TOO_LARGE`, FIX-T012-5): `parseInputJson` and
`parseSeriesCsv` check the text size first, and the UI rejects an
oversized file by its byte size before reading it. The CSV
declarations JSON pasted in the UI is guarded by the same 128 MiB cap
before `JSON.parse`, and parse/shape failures there are reported as
structured `INVALID_JSON` / `INVALID_DECLARATIONS` errors
(FIX-T012-R N13).

**Implementation-boundary declaration (FIX-T012-R N12).** The limits in
this table — including the 128 MiB import-text cap, the bar/indicator
counts, and the `|close| <= 1e15` bound — are implementation
boundaries of this build, declared here explicitly. An input beyond a
boundary is rejected with the named error; this document makes no
claim that every conceivable spec-shaped input is accepted. The
boundaries are aligned with the §9.3 operating envelope (500,000 total
bars); a maximally verbose document inside the bar limits stays well
under the text cap.

## `minHistoryBars` validation and the report's `requiredHistoryBars`

Both use one root-coordinate quantity (FIX-T012-R N5/N10, Oracle
conventions C-STABLE-PROPAGATION / C-REQHIST). A node's stable series
is its kernel over the parent's effective series (parent values from
the parent's `usableIndex` on), so its stable first-defined index is
`parentUsable + offset` (offset: SMA/EMA `period - 1`, RSI_WILDER
`period`; a series-field input's parent usable index is 0). The
root-coordinate stable requirement is `stableFirstDefinedIndex + 1`:
29 for SMA10-of-SMA20, and at least the parent's declared
`minHistoryBars` for a child of a stability-declared parent.
Validation rejects a declared `minHistoryBars` below that requirement
(`MIN_HISTORY_TOO_SMALL`), so a declared value always denotes a real
stability demand beyond the formula. The report field
`requiredHistoryBars` is `usableIndex + 1` when the node is DEFINED
(the first finite stable value at or after the requirement), and the
stable closed-form requirement (at least `rootBarCount + 1`)
otherwise.

## Numeric export note

A `close` of `-0` is normalized to `0` on export (`inputToRaw`), so
exported JSON never carries `-0` and round-trips compare equal
(FIX-T012-R P3-1). The input digest is unaffected: `JSON.stringify`
already renders `-0` as `0`.

A leading UTF-8 byte-order mark in JSON import text is stripped
before parsing (`parseInputJson`, and the CSV declarations JSON in
the UI), so BOM-carrying files from Windows editors import cleanly
(FIX-T012-R2 R3-P3-6). The BOM carries no document content; all
other JSON strictness is unchanged.

## Working-set budget (implementation boundary)

Analysis memory is bounded structurally, not by heap size
(FIX-T012-R2 N8). Indicator nodes are computed in a release-aware
depth-first order: a node's value arrays are released as soon as
its last child is computed, valid-index sets are stored as
interval run lists (one run per node in the validated domain,
where every kernel output is a single defined suffix), stability
masking is a zero-copy view rather than a masked copy, and the
kernels stream without materializing valid subsequences. The
peak number of live value arrays is therefore the dependency
forest's frontier — O(depth) for chains and layered graphs alike,
independent of layer width.

Before computing, `analyzeWarmup` simulates that schedule's exact
live-array peak and prices it: value arrays at a conservative
32 bytes/element allowance (element slot plus boxed double plus
GC headroom), per-series closes/segment-tree auxiliaries at
8 bytes/element, and an envelope-aware interval allowance.
Inside the close envelope (every close of the root series
finite and `|close| <= 1e15`) each kernel output is a single
defined suffix, so interval descriptors cost a flat
512 bytes/node. Outside the envelope — programmatic inputs
whose closes overflow the kernels into null holes, or
non-finite closes — a node's valid set can fragment into up to
ceil(n/2) runs, so such nodes are priced at that worst-case run
count times 128 bytes/run (a retained run list measures
~24.5 bytes/run; a node retains up to two lists plus a
transient third), plus the same worst case for the root
series' own run list (FIX-T013 R4-1). An estimate over the
**256 MiB** working-set budget (`WORKING_SET_BUDGET_BYTES`) is
rejected with status `INVALID_INPUT` and a
`WORKING_SET_TOO_LARGE` warning naming the estimated bytes,
the peak live-array count, and the budget — a structured
rejection in place of a possible heap abort. As a second line
of defence the availability pass counts cumulative created
valid-runs (full, stable, and effective run lists, counted as
created — a conservative cumulative basis, not retained runs)
and aborts with the same structured rejection if they exceed
the budget left after the value-array and series allowances,
priced at 128 bytes/run; the cap rejection's warning states
this counting basis and does not claim the estimate exceeds
the budget when the estimate is within it (FIX-T015 F8). The
input digest is outside this estimate by construction: it is
computed by streaming canonical tokens through an incremental
SHA-256 whose retained state is constant (one 64-byte block plus
an 8 KiB UTF-8 scratch), and the budget check runs before the
digest on the main path (FIX-T015 F3). Canonical string tokens
are emitted through a streaming JSON escaper (FIX-T016 R1):
characters are escaped one at a time into a bounded buffer,
byte-identical to `JSON.stringify`, and no token is ever
materialized whole. The digest transient is therefore under
64 KiB at any input size and any label content — including a
hand-built programmatic `analyzeWarmup` input carrying an
escape-heavy label far past the caps (measured: 96 MiB of
control characters, whose escaped token exceeds the maximum
JS string length, completes with a READY report under a
512 MiB heap cap; the pre-T016 per-token `JSON.stringify`
threw `RangeError` on that shape). Every input inside
the limits table above estimates far below the budget (the
adversarial maximum-workload shapes — 200,000 bars x
256 indicators as leaves, chains, minHistory chains, layered
parents, and combs — peak at 1–4 live value arrays, 12–30 MiB
estimated, and measure 27–29 MiB retained heap under a 512 MiB
cap; see `npm run memory:gate`), so the budget only fires for
programmatic inputs past the validated envelope — including
hole-dense ones, which the memory gate exercises as its
`holey-chain` shape. The caller's input bars are not counted
in the estimate.

The same structural bound covers the digest and the Worker
pipeline at the validated maximum (FIX-T015 F3): the SHA-256
digest streams (constant transient, above), and the Worker
pipeline releases its raw exchange copy before analysis, so a
500,000-bar three-series input completes `executeAnalysis`
under a 512 MiB heap cap with a READY report — the shape that
previously aborted on digest transients. Programmatic inputs
past the validated envelope (including labels past the caps,
which validation now rejects) remain the budget's concern, not
the heap's.

## Numeric note: SMA window independence bound

The SMA kernel's compensated (double-double) sliding sum makes
each window value depend only on its window to double-double
accuracy. The residue is bounded in **absolute** terms at the
*history* scale — the largest magnitude the sliding sum has
carried — not at the current window's own scale: the
double-double correction term rounds at the scale of the
largest partial sums seen so far, so after large-magnitude bars
leave the window a residue of up to roughly 0.5 ulp of that
history scale can remain. Review measurement (FIX-T012-R2 R3,
re-measured in R4 against exact BigInt rational arithmetic over
32,400 exponent-mixed windows): maximum absolute error 0.125
(= 1 ulp at 8.6e14), within 0.5 ulp at the history scale in
every window; the sharpest illustration is a window of scale
6.3e-13 following history of scale 1.8e15, where the absolute
error was 2.7e-17 — 2.7e11 ulp of the window's own scale, but
inside 0.5 ulp of the history scale. Stating the bound as
"1 ulp at the window's own scale" would therefore be wrong for
exponent-mixed data (magnitudes spanning 1e-12..1e15 in one
series; the validated domain allows it, since only
`|close| <= 1e15` is bounded).

Within the validated domain this residue cannot flip any
reported field: kernel sums stay below 1e19, roughly 289 orders
of magnitude from overflow, so finiteness, defined/usable
indices, and all report times are unaffected; only the last
bits of a reported mean on exponent-mixed data can differ from
the exactly rounded window mean, by the absolute bound above
(FIX-T012-R2 R3-P3-1, wording corrected in FIX-T013 R4-5;
registered as a bounded numeric note rather than chased to
bit-exact window independence).
