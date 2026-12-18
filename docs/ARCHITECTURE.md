# Architecture

WarmupMap is a pure static local web application: React 19 +
TypeScript 5 + Vite 7, one Dedicated Web Worker for analysis,
and hand-drawn SVG for the dependency graph, timeline, and
sample-loss map. There is no backend, no database, and no
remote API; the shipped bundle makes no network requests and
persists nothing. This document describes how the pieces fit
together and why the time semantics work the way they do. The
frozen product contract is `PROJECT_BOOK.md`; the input
boundary is documented in `docs/INPUT_CONTRACT.md`.

## Module map

```
src/
  core/     pure analysis: no DOM, no clock, no I/O, no network
    types.ts        core + raw type contract (epoch-ms core form)
    validate.ts     the single validation boundary (raw -> core)
    graph.ts        dependency DAG: build, cycle/ref checks, layers
    indicators.ts   SMA / EMA / RSI-Wilder streaming kernels
    availability.ts first-defined/usable propagation, scheduling,
                    working-set estimation and budget
    analyze.ts      Strategy Gate, signal/execution bars, sample loss
    report.ts       canonical input digest (SHA-256)
  io/
    json.ts         warmupmap.spec/1 import, report/input export
    csv.ts          per-series CSV import, CSV exports
  fixtures/
    synthetic.ts    deterministic bar generators
    presets.ts      the nine WM-A..WM-F3 presets
  worker/
    protocol.ts     message types + executeAnalysis pipeline
    warmup.worker.ts  Dedicated Worker entry (thin shell)
  ui/
    App.tsx         shell, worker management, report summary
    DataPanel.tsx   import/edit/export controls
    DependencyGraph.tsx  SVG DAG view
    Timeline.tsx    SVG availability timeline
    LossMap.tsx     SVG sample-loss map
```

The dependency direction is one-way: `ui` and `worker` depend
on `io` and `core`; `io` depends on `core` (validation);
`core` depends on nothing outside itself. The core never sees
string times, the DOM, or `Date` defaults — all times inside
the core are UTC epoch milliseconds, converted exactly once in
`validateInput`.

## Data flow

1. **Import.** A JSON document goes through `parseInputJson`
   (128 MiB text cap, BOM tolerated), a CSV set through
   `buildInputFromCsv`. Both end at `validateInput`, the single
   place where schema rules, limits, time parsing, and the
   raw-to-core conversion live. Invalid input comes back as
   structured `{code, path, message}` errors; nothing is
   repaired or guessed.
2. **Dispatch.** The App posts `{type:"analyze", requestId,
   input}` to the Worker. `executeAnalysis` re-validates the
   parsed input through `inputToRaw -> validateInput` (so the
   worker can never analyse data the import path would reject),
   then calls `analyzeWarmup`. Progress stages
   (`validating`, `analyzing`) and a cancellation flag are
   checked between stages.
3. **Analysis.** `analyzeWarmup` builds the dependency graph,
   estimates the working set (below), computes per-node
   availability, then applies the Strategy Gate: `T_effective`
   is the maximum `firstUsableAt` over the required indicators;
   the signal bar is the first base bar closing at or after it;
   the executable bar is the first base bar opening at or after
   the signal bar's close. Sample loss counts evaluation bars
   closing before the signal bar. Every report carries the
   SHA-256 digest of the canonical parsed input, including
   `INVALID_INPUT` reports, so a rejected input stays
   identifiable.
4. **Render.** The App renders the dependency graph, timeline,
   and loss map from the single returned report object. The UI
   never recomputes indicator values or times; what the views
   show is what the exported JSON says. Exports are
   `warmupmap.report/1` JSON and a flat indicator-results CSV.

## The three availability series

Each indicator node carries three value series, and keeping
them separate is what makes the report's two times honest
(ADR-003):

- **full** — the kernel over the parent's full series. Its
  first non-null index is `firstDefinedIndex`, the pure formula
  reading of PROJECT_BOOK section 6.2, unaffected by stability
  declarations anywhere upstream.
- **stable** — the kernel over the parent's *effective* series.
  `usableIndex` is the first finite stable value at or after
  `max(stableFirstDefinedIndex, minHistoryBars - 1)`.
- **effective** — the stable series masked before the node's
  own `usableIndex`. This is what children consume, so a child
  cannot become usable on parent values the parent itself
  declares not-yet-stable; an identity wrapper (SMA1) cannot
  bypass a parent's `minHistoryBars`. The effective series is
  never materialised as a masked copy: children read it through
  a zero-copy masked view, and its valid set is an interval
  intersection (below).

`requiredHistoryBars` is root-coordinate: `usableIndex + 1`
when the node is DEFINED (SMA10 of SMA20 reports 29, not 10),
otherwise the stable closed-form requirement. Validation uses
the same quantity, so a declared `minHistoryBars` below the
stable requirement is rejected instead of silently meaning
nothing.

## Availability times: consumption-window maxima

`firstDefinedAt` and `firstUsableAt` are not simply the
`availableAt` of the bar at the index. A value at root index k
consumes a window of root bars — for SMA the last N valid
inputs, for EMA/RSI the full prefix since their recurrences
depend on every input — and it becomes visible only when the
latest-arriving consumed bar arrives:

```
firstDefinedAt = max(availableAt[depStart(firstDefinedIndex)..firstDefinedIndex])
firstUsableAt  = max(availableAt[depStart(usableIndex)..usableIndex])
```

`depStart(k)` walks the chain recursively: an SMA link starts
at its window start, an EMA/RSI link at the first valid input,
a field input at the bar itself. This is ADR-002, and it is the
only reading consistent with all three specification anchors
at once: the finite SMA window (6.2), the usable bar's
availability (6.5), and no-lookahead (section 11). The literal
single-bar reading looks ahead when a consumed bar arrives
late; the earlier prefix-maximum reading (ADR-001, retained as
history) over-postpones pure-SMA chains when a late bar falls
outside the window. On inputs whose `availableAt` is
non-decreasing — every WM fixture — all three readings
coincide, so no frozen truth depends on the distinction. One
visible consequence: `firstDefinedAt` can be *later* than
`firstUsableAt`, because the first defined value consumes the
full prefix while a later usable value may consume a window
that excludes an early late bar. The timeline annotates this
case instead of hiding it.

Range maxima are answered by an O(n)-build, O(log n)-query
segment tree per root series; `depStart` is an iterative walk
over compact per-node descriptors (kind, period, parent, two
valid-run sets) at O(log runs) per level.

## Memory structure: intervals, DFS scheduling, budget

The maximum legal workload is 200,000 bars × 256 indicators,
and a naive implementation that keeps every node's value
arrays alive needs gigabytes. Three mechanisms keep the peak
structural instead of heap-dependent:

- **Interval valid sets.** A node's set of defined indices is
  stored as disjoint ascending runs (`ValidRuns`: starts,
  ends, prefix counts), not as an index array. In the
  validated domain every kernel output is a single defined
  suffix, so each set is one run; programmatic inputs that
  overflow into holes get exactly as many runs as they have
  holes, and all index arithmetic (ordinal lookup, first valid
  at-or-after, mask intersection) is O(log runs).
- **Release-aware DFS scheduling.** Nodes compute in a
  depth-first preorder of the dependency forest, child subtrees
  ordered smallest-frontier-first, and a node's value arrays
  are dropped the moment its last child is computed. The peak
  number of live value arrays is the schedule's frontier —
  O(depth) for chains and layered graphs alike, independent of
  layer width. (Layer-by-layer computation retained 128 parent
  arrays at the layer boundary; that was the original N8
  defect.) The kernels stream through accessor views and never
  materialise valid subsequences, so a masked parent costs no
  copy.
- **Working-set budget.** Before computing, `analyzeWarmup`
  simulates the schedule's exact live-array peak and prices
  it: value arrays at 32 bytes/element, per-series auxiliaries
  at 8 bytes/element, intervals at 512 bytes/node inside the
  `|close| <= 1e15` envelope and at worst-case run
  fragmentation (ceil(n/2) runs × 128 bytes) outside it. An
  estimate over 256 MiB returns `INVALID_INPUT` with a
  `WORKING_SET_TOO_LARGE` warning; a runtime cap on actual
  valid-runs created is the second line of defence. No
  validate-legal input comes close: the adversarial shapes in
  `npm run memory:gate` peak at 1–5 live arrays and 12–30 MiB
  estimated, and the gate asserts each shape's signal index,
  lost bars, estimate, peak, and legality under a 512 MiB heap
  cap.

The SMA kernel deserves one note: its sliding sum is a
double-double (TwoSum compensated) accumulator, so a bar that
has left the window contributes exactly nothing to the value —
a plain running sum leaves floating-point residue that breaks
the window-independence premise ADR-002 relies on. The
residue bound is stated precisely in
`docs/INPUT_CONTRACT.md` (absolute error within ~0.5 ulp at
the history scale; report fields unaffected).

## Worker protocol and fallback

The protocol is four message shapes: `analyze` (App → Worker,
carrying a `requestId` and the parsed input), `progress`,
`result`, and `error` (Worker → App). Requests are
distinguished by `requestId`; the App keeps one analysis in
flight and offers cancellation, which the pipeline honours
between stages (a cancelled run returns a structured
`CANCELLED` error and never starts, or discards, the analysis
stage). Validation failures travel as structured errors, not
exceptions; graph-structural failures that survive validation
come back as a normal report with status `INVALID_INPUT`.

If no Worker can run — the constructor is unavailable, the
script fails to load, or it errors — the App falls back to
running the identical `executeAnalysis` pipeline on the main
thread, yielding between stages so the UI stays responsive.
The fallback is labelled in the top bar with its reason, and
because both routes share one pipeline function, a fallback
result is byte-identical to the worker result for the same
input.

## Determinism

The core is a pure function of its input: no clock, no
randomness, no mutation of the input, no I/O. Ordering is
fully determined — the DFS schedule's sort keys are total
orders, results are emitted in input declaration order, and
report export uses a fixed key order, so exporting the same
report twice is byte-identical. The same input therefore
always yields a deep-equal report with the same digest
(MATH-07, pinned by the property tests). The independent
Oracle in `tests/oracle/` re-derives every fixed scenario from
the specification formulas without sharing production code,
and the parity suite compares production output against it
field by field; the frozen WM-A truth (1,299 lost bars of
3,380, 38.43%) is asserted by unit tests, the Oracle, and the
browser tests alike.
