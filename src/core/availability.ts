// Availability propagation: per-node first-defined / first-usable times
// (P051-T006; consumption-window semantics FIX-T012-1, root-coordinate
// requiredHistoryBars FIX-T012-3; stable propagation, finite-result
// usability, period-1 windows and refcount value release
// FIX-T012-R N2/N3/N5/N8; interval valid-sets, release-aware DFS
// scheduling and the working-set budget FIX-T012-R2 N8).
//
// Contract (PROJECT_BOOK sections 6.3, 6.5, 7.3; IMPLEMENTATION_PLAN
// section 6 task card T006):
//
//   computeAvailability(input, graph) -> AvailabilityComputation
//
// Nodes are computed in a release-aware depth-first preorder of the
// dependency forest (computeSchedule below): a parent is computed
// immediately before the first child subtree that needs it, child
// subtrees are ordered smallest-frontier-first, and a node's value
// arrays are dropped as soon as its last child has been computed.
// The order is a valid topological order (parents before children);
// `graph.ordered` remains the stable depth order used for layers
// and reporting. Two value series are tracked per node:
//
//   - FULL series: the kernel over the parent's full series (or the
//     root closes). `firstDefinedIndex` is its ground-truth first
//     non-null index — the formula口径 of section 6.2, unchanged by
//     stability declarations anywhere upstream.
//   - STABLE series: the kernel over the parent's EFFECTIVE series
//     (the parent's stable series with every index before the
//     parent's usableIndex masked to null). Stability therefore
//     propagates (FIX-T012-R N5, Oracle convention
//     C-STABLE-PROPAGATION): a child cannot become usable on parent
//     values the parent itself declares not-yet-usable, so an
//     identity wrapper (SMA1) cannot bypass a parent's
//     minHistoryBars. For a field input the stable series is the
//     full series. When the parent's effective series equals its
//     full series (no stability gap upstream), the stable series
//     reuses the full computation. The effective series itself is
//     never materialized as a masked copy: children consume it
//     through a zero-copy masked view over the parent's stable
//     array (indicators.ts maskedInputView), and its valid set is
//     the interval intersection of the parent's stable valid runs
//     with [usableIndex, n) (FIX-T012-R2 N8).
//
// Per node:
//   - `stableFirstDefinedIndex`: first non-null index of the stable
//     series (the formula point on stability-masked input).
//   - `usableIndex`: the first index >= max(stableFirstDefinedIndex,
//     minHistoryBars - 1) at which the stable series holds a finite
//     value (FIX-T012-R N2). Non-finite kernel results are null
//     (indicators.ts finite-result defence), so a formula point
//     that lands on a null hole advances to the next finite index;
//     usableIndex never points at a valueless index while status is
//     DEFINED. If no finite stable value exists at/after the
//     candidate, status is INSUFFICIENT_HISTORY, firstUsableAt is
//     null, and usableIndex keeps the candidate (C-USABLE-OOR);
//     when the full series never defines, usableIndex is null.
//   - `requiredHistoryBars`: when DEFINED, usableIndex + 1 — the
//     root bars actually consumed before the first finite usable
//     value. Otherwise max(stableClosedUsableIndex + 1,
//     rootBarCount + 1), where the closed-form stable usable index
//     propagates parent stability through the chain
//     (stableClosedFdi = parentStableClosedUsable + offset;
//     stableClosedUsable = max(stableClosedFdi, minHistoryBars-1)),
//     so "needs N bars" never under-reports after overflow holes
//     postpone the first finite value (FIX-T012-R N20).
//   - `firstDefinedAt` / `firstUsableAt` are CONSUMPTION-WINDOW
//     MAXIMA of `availableAt` (FIX-T012-1, ADR-002, Oracle
//     convention C-AVAIL-WINDOWMAX): the value at root index k is
//     visible at `max(availableAt[depStart(k)..k])`, where
//     depStart(k) is the earliest root bar the value consumes,
//     defined recursively over the node's valid inputs:
//       * SMA(N): the window start — the (validCount(k)-N+1)-th
//         valid input's root index — recursed through the parent
//         node's depStart at that index (a field input starts at
//         the bar itself);
//       * EMA(N>1) / RSI_WILDER(N>1): the first valid input index
//         (the seed and recurrences weight every input from there);
//       * EMA(1): k itself (alpha = 1: the value IS the current
//         input, prior state weight is zero);
//       * RSI_WILDER(1): the previous valid input's root index
//         (the single change compares k-1 and k only).
//     Period-1 windows are FIX-T012-R N3: with the full-prefix rule
//     EMA(1)/RSI(1) waited for bar0 although their values never
//     consume it. firstDefinedAt uses the full-series depStart at
//     firstDefinedIndex (the window there is still the full prefix
//     0..k); firstUsableAt uses the stable-series depStart at
//     usableIndex, whose window starts inside the parent's stable
//     region by construction. Section 6.5 step 3 names the usable
//     bar's `availableAt`; read with section 11 (no use of data
//     before its `availableAt`), the consistent reading is the
//     latest `availableAt` among the bars the value actually
//     consumes. A late bar inside the window postpones the value; a
//     late bar outside it does not. On monotonic availableAt the
//     window maximum IS the last element, i.e. the literal 6.5 rule.
//     Valid-input sets are stored as interval run lists
//     (ValidRuns: in the validated domain every kernel output is a
//     single defined suffix, so one run; overflow holes in
//     programmatic inputs add runs only where holes actually are),
//     and depStart maps between root indices and valid ordinals by
//     interval arithmetic in O(log runs) per level, walking compact
//     per-node descriptors iteratively up the ancestor chain
//     (FIX-T012-R2 N8). No full valid-index array is ever retained,
//     so releasing a parent's value arrays really releases them —
//     the earlier closure-chain depStart kept every ancestor's
//     index array alive through its descendants.
//   - `stabilityPolicy` is `USER_DECLARED_MIN_HISTORY` when
//     `minHistoryBars` is declared, else `FORMULA_ONLY`.
//     validateInput (FIX-T012-R N10) guarantees a declared
//     minHistoryBars meets the root-coordinate stable requirement,
//     so the label never marks an inert sub-formula declaration.
//
// Status semantics (IndicatorResultStatus):
//   - DEFINED: a finite stable value exists at usableIndex inside
//     the root series, so `firstUsableAt` is a real time.
//   - INSUFFICIENT_HISTORY: the full series never defines
//     (`firstDefinedIndex = usableIndex = null`), or no finite
//     stable value exists at/after the candidate (usableIndex
//     keeps the candidate, `firstUsableAt = null`,
//     `firstDefinedAt` still reported when defined). No time is
//     ever invented for a bar that does not exist.
//
// Memory (FIX-T012-R N8, FIX-T012-R2 N8): a node's working entry
// (full + stable value arrays; the effective series is a masked
// view, not a copy) is dropped as soon as its last child has been
// computed, and leaves retain nothing. Under the release-aware DFS
// schedule the number of simultaneously live value arrays is the
// schedule's frontier — O(depth) for chains and layered shapes
// alike, independent of layer width: the 128-parent layered shape
// peaks at a handful of arrays (one parent plus its current child),
// not 128. Per-node depStart descriptors and valid-run lists are
// O(runs) each (one run per node in the validated domain), and the
// per-series closes / range-max structures are released once the
// last node rooted at that series is computed.
// estimateWorkingSetBytes simulates the schedule's exact live-array
// peak and prices it (value arrays at a conservative per-element
// allowance, packed-double auxiliaries at 8 bytes/element, plus an
// envelope-aware interval allowance: flat per node inside the
// |close| <= 1e15 envelope where valid sets are single runs,
// worst-case run fragmentation outside it — FIX-T013 R4-1);
// analyzeWarmup rejects inputs whose estimate exceeds
// WORKING_SET_BUDGET_BYTES (256 MiB) with the structured
// WORKING_SET_TOO_LARGE error instead of risking a heap abort,
// and computeAvailability additionally enforces a cumulative
// valid-run cap on actual runs at runtime. Every validate-legal
// input (at most 256 indicators, 500,000 total bars) estimates
// far below the budget — the budget is a safety net for
// programmatic inputs past the validated envelope. The automated
// gate scripts/memory_gate.mjs exercises the adversarial shapes
// (including the hole-dense programmatic shape) under a 512 MiB
// heap cap.
//
// Preconditions: `input` passed validateInput and `graph` is the
// successful buildGraph result for the same input (analyze.ts
// guarantees both, and enforces the working-set budget before
// calling). Programmatic callers bypassing validation still get
// coherent results: the kernel's finite-result defence turns
// overflow into null holes, which the usable-index advance
// handles, and valid-run lists represent holes exactly.
//
// `results` is emitted in input declaration order (the order a
// reader meets the nodes in the input document, and the order the
// Oracle reports), while computation follows the DFS schedule.
//
// Complexity: O(sum over nodes of root-series length) time — each
// node is one or two O(n) streaming kernel passes plus O(n)
// valid-run scans; the window maximum is an O(log n) segment-tree
// range query after an O(n) build per root series, and depStart
// walks O(chain depth) levels at O(log runs) each (two queries per
// node). Pure function: the input is not mutated and no clock,
// randomness, or I/O is involved.

import type { IndicatorGraph } from "./graph";
import {
  arrayInputView,
  computeIndicatorView,
  maskedInputView,
  type IndicatorSeries,
} from "./indicators";
import type {
  IndicatorKind,
  IndicatorResult,
  IndicatorResultStatus,
  Series,
  WarmupInput,
} from "./types";

/** One node's availability result (report-shaped; no value series retained). */
export type NodeAvailability = {
  /** The report-shaped result (types.ts IndicatorResult, verbatim). */
  result: IndicatorResult;
  /** Id of the series reached by following `input` links to a field. */
  rootSeriesId: string;
};

/** Availability for every indicator node in a validated graph. */
export type AvailabilityComputation = {
  /** Per-node results in input declaration order. */
  results: IndicatorResult[];
  /** Lookup by indicator id (results only; values are released). */
  byId: ReadonlyMap<string, NodeAvailability>;
};

/**
 * Range-maximum queries over one series' availableAt values
 * (iterative segment tree: O(n) build, O(log n) query). The
 * consumption-window maximum is a range maximum over
 * [depStart(k), k], which a prefix-max array cannot answer.
 */
function buildRangeMax(values: readonly number[]): (l: number, r: number) => number {
  let size = 1;
  while (size < values.length) size *= 2;
  const tree = new Array<number>(size * 2).fill(Number.NEGATIVE_INFINITY);
  values.forEach((v, i) => {
    tree[size + i] = v;
  });
  for (let i = size - 1; i >= 1; i -= 1) {
    tree[i] = Math.max(tree[2 * i] as number, tree[2 * i + 1] as number);
  }
  return (l: number, r: number): number => {
    let left = l + size;
    let right = r + size;
    let best = Number.NEGATIVE_INFINITY;
    while (left <= right) {
      if (left % 2 === 1) {
        best = Math.max(best, tree[left] as number);
        left += 1;
      }
      if (right % 2 === 0) {
        best = Math.max(best, tree[right] as number);
        right -= 1;
      }
      left = Math.floor(left / 2);
      right = Math.floor(right / 2);
    }
    return best;
  };
}

// ---------------------------------------------------------------------------
// Valid-index sets as interval run lists (FIX-T012-R2 N8).
//
// A ValidRuns value is the set of root indices holding a finite
// value, stored as disjoint ascending inclusive runs [start, end]
// with `prefix[i]` = number of valid indices in runs before run i.
// In the validated domain a kernel output is defined on a single
// suffix (no holes: bounded sums stay finite), so one run suffices;
// programmatic overflow holes add exactly one run per contiguous
// defined segment. Ordinal <-> index mapping is binary search over
// runs: O(log runs), O(1) for the single-run case.
// ---------------------------------------------------------------------------

/** Valid-index set as interval runs (see section comment above). */
export type ValidRuns = {
  /** Inclusive run starts, ascending. */
  starts: number[];
  /** Inclusive run ends, aligned with `starts`. */
  ends: number[];
  /** prefix[i] = valid count in runs[0..i-1]. */
  prefix: number[];
};

/** Shared empty valid set (never mutated; run lists are immutable). */
const EMPTY_RUNS: ValidRuns = { starts: [], ends: [], prefix: [] };

/** Valid runs of a value series (finite entries), in one O(n) scan. */
export function validRunsOf(values: readonly (number | null)[]): ValidRuns {
  const starts: number[] = [];
  const ends: number[] = [];
  const prefix: number[] = [];
  let runStart = -1;
  let countBefore = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    const valid = typeof v === "number" && Number.isFinite(v);
    if (valid && runStart < 0) runStart = i;
    if (!valid && runStart >= 0) {
      starts.push(runStart);
      ends.push(i - 1);
      prefix.push(countBefore);
      countBefore += i - runStart;
      runStart = -1;
    }
  }
  if (runStart >= 0) {
    starts.push(runStart);
    ends.push(values.length - 1);
    prefix.push(countBefore);
  }
  return { starts, ends, prefix };
}

/** First valid index, or null when the set is empty. */
function firstValidOf(runs: ValidRuns): number | null {
  return runs.starts.length > 0 ? (runs.starts[0] as number) : null;
}

/**
 * Ordinal (0-based position among valid indices) of root index k,
 * or -1 when k is not valid. Binary search over runs.
 */
function ordinalOf(runs: ValidRuns, k: number): number {
  let lo = 0;
  let hi = runs.starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (k < (runs.starts[mid] as number)) hi = mid - 1;
    else if (k > (runs.ends[mid] as number)) lo = mid + 1;
    else return (runs.prefix[mid] as number) + (k - (runs.starts[mid] as number));
  }
  return -1;
}

/** Root index of the valid entry at ordinal `ord` (must be in range). */
function indexAtOrdinal(runs: ValidRuns, ord: number): number {
  let lo = 0;
  let hi = runs.starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((runs.prefix[mid] as number) <= ord) lo = mid;
    else hi = mid - 1;
  }
  return (runs.starts[lo] as number) + (ord - (runs.prefix[lo] as number));
}

/** First valid index at or after `from`, or null when none exists. */
function firstValidAtOrAfter(runs: ValidRuns, from: number): number | null {
  // First run whose end reaches `from`.
  let lo = 0;
  let hi = runs.starts.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((runs.ends[mid] as number) >= from) {
      found = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (found < 0) return null;
  return Math.max(runs.starts[found] as number, from);
}

/** Interval intersection of a valid set with [from, +infinity). */
function intersectRunsFrom(runs: ValidRuns, from: number): ValidRuns {
  const starts: number[] = [];
  const ends: number[] = [];
  const prefix: number[] = [];
  let countBefore = 0;
  for (let i = 0; i < runs.starts.length; i += 1) {
    const end = runs.ends[i] as number;
    if (end < from) continue;
    const start = Math.max(runs.starts[i] as number, from);
    starts.push(start);
    ends.push(end);
    prefix.push(countBefore);
    countBefore += end - start + 1;
  }
  return { starts, ends, prefix };
}

/**
 * Compact per-node depStart descriptor (FIX-T012-R2 N8): everything
 * depStart needs about one node, with no reference to value arrays.
 * Descriptors for all nodes together cost O(V x runs) — negligible
 * next to one value array — so they are retained for the whole
 * computation while value arrays are released by reference count.
 */
type DepDescriptor = {
  kind: IndicatorKind;
  period: number;
  parentId: string | null;
  /** Valid runs of the full input (parent full output, or root closes). */
  fullInputRuns: ValidRuns;
  /** Valid runs of the stable input (parent effective runs, or root closes). */
  stableInputRuns: ValidRuns;
};

/**
 * depStart(k): earliest root bar consumed by node `id`'s value at
 * root index k, over the full or stable input variant. Walks the
 * descriptor chain iteratively: each level maps k to its window
 * start by interval arithmetic over that level's input runs, then
 * recurses into the parent at that start index. k must be a
 * defined index of the corresponding output series; an invalid k
 * (unreachable for defined k) returns k itself, keeping the
 * function total.
 */
function depStartAt(
  descriptors: ReadonlyMap<string, DepDescriptor>,
  id: string,
  variant: "full" | "stable",
  k: number,
): number {
  let curId = id;
  let curK = k;
  for (;;) {
    const d = descriptors.get(curId) as DepDescriptor;
    const runs = variant === "full" ? d.fullInputRuns : d.stableInputRuns;
    const j = ordinalOf(runs, curK);
    if (j < 0) return curK;
    let start: number;
    if (d.kind === "SMA") {
      start = indexAtOrdinal(runs, Math.max(j - d.period + 1, 0));
    } else if (d.period === 1) {
      // EMA(1): value is the current input. RSI(1): the single
      // change compares the previous valid input with k.
      start = d.kind === "EMA" ? curK : indexAtOrdinal(runs, Math.max(j - 1, 0));
    } else {
      start = runs.starts[0] as number;
    }
    if (d.parentId === null) return start;
    curK = start;
    curId = d.parentId;
  }
}

// ---------------------------------------------------------------------------
// Release-aware DFS schedule and working-set estimate (FIX-T012-R2 N8).
// ---------------------------------------------------------------------------

/**
 * Subtree frontier estimate ("need"): the maximum number of value
 * arrays live inside the subtree rooted at a node, counting the
 * node's own arrays while its children are processed (the node is
 * released the moment its last child is computed, so the last
 * child's subtree runs without it). Children are ordered by
 * ascending need — largest frontier last — which minimizes the
 * peak: every earlier child's subtree peaks with the parent live,
 * the last child's peaks without it.
 */
function subtreeNeeds(graph: IndicatorGraph): Map<string, { need: number; size: number }> {
  const info = new Map<string, { need: number; size: number }>();
  // graph.ordered is depth-ascending, so reverse order visits every
  // child (depth = parent depth + 1) before its parent.
  for (let i = graph.ordered.length - 1; i >= 0; i -= 1) {
    const entry = graph.ordered[i] as (typeof graph.ordered)[number];
    const children = graph.childrenOf.get(entry.node.id) ?? [];
    if (children.length === 0) {
      info.set(entry.node.id, { need: 1, size: 1 });
      continue;
    }
    const childNeeds = children
      .map((c) => (info.get(c) as { need: number; size: number }).need)
      .sort((a, b) => a - b);
    let need = childNeeds[childNeeds.length - 1] as number;
    for (let c = 0; c < childNeeds.length - 1; c += 1) {
      need = Math.max(need, (childNeeds[c] as number) + 1);
    }
    let size = 1;
    for (const c of children) size += (info.get(c) as { need: number; size: number }).size;
    info.set(entry.node.id, { need, size });
  }
  return info;
}

/**
 * Release-aware computation order (FIX-T012-R2 N8): depth-first
 * preorder of the dependency forest. Roots (field-input nodes) are
 * visited in declaration order; each node's children are visited
 * smallest-frontier-first (ascending subtree need, then ascending
 * subtree size, then declaration order), so a parent's last child
 * — the computation that releases the parent — is the subtree
 * whose own peak is largest, and side leaves are computed (and
 * release their parent reference) before a long chain descends.
 * The result is a valid topological order whose live-array peak is
 * the forest frontier, independent of layer width.
 */
export function computeSchedule(graph: IndicatorGraph): string[] {
  const info = subtreeNeeds(graph);
  const sortedChildren = (id: string): string[] => {
    const children = [...(graph.childrenOf.get(id) ?? [])];
    children.sort((a, b) => {
      const ia = info.get(a) as { need: number; size: number };
      const ib = info.get(b) as { need: number; size: number };
      if (ia.need !== ib.need) return ia.need - ib.need;
      if (ia.size !== ib.size) return ia.size - ib.size;
      const da = (graph.byId.get(a) as { declarationIndex: number }).declarationIndex;
      const db = (graph.byId.get(b) as { declarationIndex: number }).declarationIndex;
      return da - db;
    });
    return children;
  };
  const order: string[] = [];
  const stack: string[] = [];
  for (let i = graph.ordered.length - 1; i >= 0; i -= 1) {
    const entry = graph.ordered[i] as (typeof graph.ordered)[number];
    if (entry.parentId === null) stack.push(entry.node.id);
  }
  while (stack.length > 0) {
    const id = stack.pop() as string;
    order.push(id);
    const children = sortedChildren(id);
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push(children[i] as string);
    }
  }
  return order;
}

/** Working-set budget enforced by analyzeWarmup (256 MiB). */
export const WORKING_SET_BUDGET_BYTES = 256 * 1024 * 1024;

/**
 * Conservative per-element allowance for a (number | null) value
 * array: an 8-byte element slot plus the boxed HeapNumber a
 * non-integer double occupies, with GC headroom. Packed-double
 * auxiliaries (closes, segment trees) are priced at 8 bytes.
 */
const VALUE_BYTES_PER_ELEMENT = 32;
const PACKED_BYTES_PER_ELEMENT = 8;
/** Per-node allowance for depStart descriptors and valid-run lists. */
const INTERVAL_BYTES_PER_NODE = 512;

/**
 * Conservative price of one valid-run (interval) in a retained
 * ValidRuns object (FIX-T013 R4-1). A ValidRuns stores three
 * packed-double arrays (starts/ends/prefix), measured at ~24.5
 * bytes/run in Node 24; a node retains up to two such objects
 * (full-output runs and effective runs, both referenced by child
 * descriptors for the whole analysis) plus a transient stable
 * runs object. 128 bytes/run covers all three with GC headroom.
 */
export const RUN_BYTES_PER_RUN = 128;

/**
 * Close-magnitude envelope inside which every kernel output is a
 * single defined suffix (at most one valid run per node): with
 * all closes finite and |close| <= 1e15, SMA sums stay below
 * n * 1e15 (finite for any allocatable n), EMA is a convex
 * combination bounded by the input magnitude, and RSI output
 * lies in [0, 100] — by induction no node can produce a hole.
 * Mirrors LIMITS.maxAbsClose in validate.ts; duplicated here to
 * keep availability free of a validate import (validate already
 * depends on graph/types only, but the estimator must also judge
 * programmatic inputs that never passed validation).
 */
const CLOSE_ENVELOPE_MAX_ABS = 1e15;

/**
 * Thrown by computeAvailability when the cumulative number of
 * valid-runs created during an analysis exceeds the run cap
 * (FIX-T013 R4-1, second line of defence behind the estimator's
 * envelope pricing). analyzeWarmup catches this and returns the
 * structured WORKING_SET_TOO_LARGE report, so the core's
 * never-throws contract at the analyzeWarmup boundary is kept.
 * Direct computeAvailability callers see the throw instead of a
 * heap abort.
 */
export class WorkingSetTooLargeError extends Error {
  readonly totalRuns: number;
  readonly runCap: number;
  constructor(totalRuns: number, runCap: number) {
    super(
      `valid-run count ${totalRuns} exceeds the working-set run cap ${runCap}`,
    );
    this.name = "WorkingSetTooLargeError";
    this.totalRuns = totalRuns;
    this.runCap = runCap;
  }
}

/**
 * Default cumulative valid-run cap: the whole 256 MiB budget
 * priced at RUN_BYTES_PER_RUN. analyzeWarmup passes a tighter
 * cap derived from its estimate (budget minus the value-array
 * and series allowances).
 */
export const DEFAULT_RUN_CAP = Math.floor(
  WORKING_SET_BUDGET_BYTES / RUN_BYTES_PER_RUN,
);

/** Peak working-set estimate for one analysis (see estimateWorkingSetBytes). */
export type WorkingSetEstimate = {
  /** Total estimated peak bytes (value arrays + auxiliaries + intervals). */
  estimatedBytes: number;
  /** Simulated peak of simultaneously live value arrays. */
  peakValueArrays: number;
  /** Peak bytes of live value arrays at the per-element allowance. */
  peakValueBytes: number;
  /** Bytes of per-series closes + range-max auxiliaries. */
  seriesBytes: number;
  /** Bytes allowed for descriptors and valid-run lists. */
  intervalBytes: number;
  /** The budget the estimate is checked against. */
  budgetBytes: number;
};

/**
 * Estimate the peak working set of computeAvailability for a
 * validated graph (FIX-T012-R2 N8). The schedule's live-array peak
 * is simulated exactly: a node retains its full and stable arrays
 * (counted as two arrays for indicator-input nodes — conservative,
 * since the stable array is often the full array reused — and one
 * for field-input nodes) from its computation until its last child
 * is computed, and its own computation transiently holds the same
 * arrays on top of the currently live set. Per-series auxiliaries
 * (closes array + segment tree, priced as packed doubles for every
 * series that roots at least one node — an over-estimate, since
 * they are released series by series) and a per-node interval
 * allowance are added. The caller's input bars are not counted:
 * they exist before the analysis starts.
 *
 * Interval pricing is envelope-aware (FIX-T013 R4-1). Inside the
 * close envelope (all closes of the root series finite and
 * |close| <= 1e15) every kernel output is a single defined
 * suffix, so each node costs the flat INTERVAL_BYTES_PER_NODE
 * allowance. Outside the envelope — programmatic inputs whose
 * closes overflow the kernels into null holes, or non-finite
 * closes the kernels skip — a node's valid set can fragment
 * into up to ceil(n/2) runs, so nodes rooted at such a series
 * are priced at that worst-case run count times
 * RUN_BYTES_PER_RUN, plus the same worst case for the series'
 * own root runs. The estimate therefore stays an upper bound on
 * the retained interval memory on both sides of the envelope,
 * and hole-dense programmatic shapes (the R4 holey-chain probe:
 * 256 SMA2 nodes over a 200,000-bar [1.7e308, 1.7e308, 1, 1]
 * pattern, ~50,000 runs per node) are rejected structurally
 * instead of aborting the heap. As a second line of defence,
 * computeAvailability enforces a cumulative run cap at runtime
 * (WorkingSetTooLargeError) in case actual runs ever outgrow
 * this pricing. The input digest is not priced here: since
 * FIX-T015 F3 it is computed by streaming (report.ts) with a
 * constant transient under 64 KiB at any input size, and
 * analyzeWarmup runs this budget check before computing it on
 * the main path, so digest memory needs no estimate allowance.
 */
export function estimateWorkingSetBytes(
  input: WarmupInput,
  graph: IndicatorGraph,
): WorkingSetEstimate {
  const barsOf = new Map<string, number>();
  for (const s of input.series) barsOf.set(s.id, s.bars.length);

  let seriesBytes = 0;
  const rootedSeries = new Set<string>();
  for (const entry of graph.ordered) rootedSeries.add(entry.rootSeriesId);
  for (const seriesId of rootedSeries) {
    const n = barsOf.get(seriesId) ?? 0;
    let size = 1;
    while (size < n) size *= 2;
    seriesBytes += n * PACKED_BYTES_PER_ELEMENT + 2 * size * PACKED_BYTES_PER_ELEMENT;
  }

  const remaining = new Map<string, number>();
  const retainedArrays = new Map<string, number>();
  for (const entry of graph.ordered) {
    remaining.set(entry.node.id, graph.childrenOf.get(entry.node.id)?.length ?? 0);
  }
  let liveArrays = 0;
  let liveBytes = 0;
  let peakValueArrays = 0;
  let peakValueBytes = 0;
  for (const id of computeSchedule(graph)) {
    const entry = graph.byId.get(id) as (typeof graph.ordered)[number];
    const n = barsOf.get(entry.rootSeriesId) ?? 0;
    const arrays = entry.parentId === null ? 1 : 2;
    const bytes = arrays * n * VALUE_BYTES_PER_ELEMENT;
    peakValueArrays = Math.max(peakValueArrays, liveArrays + arrays);
    peakValueBytes = Math.max(peakValueBytes, liveBytes + bytes);
    if ((remaining.get(id) as number) > 0) {
      retainedArrays.set(id, arrays);
      liveArrays += arrays;
      liveBytes += bytes;
    }
    if (entry.parentId !== null) {
      const left = (remaining.get(entry.parentId) as number) - 1;
      remaining.set(entry.parentId, left);
      if (left <= 0) {
        const parentEntry = graph.byId.get(entry.parentId) as (typeof graph.ordered)[number];
        const parentN = barsOf.get(parentEntry.rootSeriesId) ?? 0;
        const parentArrays = retainedArrays.get(entry.parentId) ?? 0;
        liveArrays -= parentArrays;
        liveBytes -= parentArrays * parentN * VALUE_BYTES_PER_ELEMENT;
        retainedArrays.delete(entry.parentId);
      }
    }
  }

  // Envelope-aware interval pricing (FIX-T013 R4-1): a root
  // series is inside the envelope when every close is finite and
  // |close| <= CLOSE_ENVELOPE_MAX_ABS. Inside, valid sets are
  // single runs (flat allowance). Outside, price the worst-case
  // fragmentation ceil(n/2) runs per node plus the root runs.
  const seriesById = new Map<string, Series>();
  for (const s of input.series) seriesById.set(s.id, s);
  const inEnvelope = new Map<string, boolean>();
  for (const seriesId of rootedSeries) {
    const series = seriesById.get(seriesId);
    let ok = true;
    if (series !== undefined) {
      for (const bar of series.bars) {
        if (!Number.isFinite(bar.close) || Math.abs(bar.close) > CLOSE_ENVELOPE_MAX_ABS) {
          ok = false;
          break;
        }
      }
    }
    inEnvelope.set(seriesId, ok);
  }
  let intervalBytes = 0;
  for (const entry of graph.ordered) {
    if (inEnvelope.get(entry.rootSeriesId)) {
      intervalBytes += INTERVAL_BYTES_PER_NODE;
    } else {
      const n = barsOf.get(entry.rootSeriesId) ?? 0;
      intervalBytes += Math.max(
        INTERVAL_BYTES_PER_NODE,
        Math.ceil(n / 2) * RUN_BYTES_PER_RUN,
      );
    }
  }
  for (const seriesId of rootedSeries) {
    if (!inEnvelope.get(seriesId)) {
      const n = barsOf.get(seriesId) ?? 0;
      intervalBytes += Math.ceil(n / 2) * RUN_BYTES_PER_RUN;
    }
  }
  return {
    estimatedBytes: peakValueBytes + seriesBytes + intervalBytes,
    peakValueArrays,
    peakValueBytes,
    seriesBytes,
    intervalBytes,
    budgetBytes: WORKING_SET_BUDGET_BYTES,
  };
}

/** Working state retained only until the last child consumes it (N8). */
type WorkingNode = {
  /** Full series (formula口径 values). */
  fullValues: IndicatorSeries;
  /** Stable series (kernel over the parent's effective series). */
  stableValues: IndicatorSeries;
  /** Effective mask: stable values before this index read as null. */
  effectiveMaskStart: number;
  /** True when the effective series is element-identical to fullValues. */
  effectiveEqualsFull: boolean;
  /** Valid runs of fullValues (children's full-input runs). */
  fullOutputRuns: ValidRuns;
  /** Valid runs of the effective series (children's stable-input runs). */
  effectiveRuns: ValidRuns;
  /** Closed-form full first-defined index (root coordinates). */
  closedFdi: number;
  /** Closed-form stable usable index (root coordinates). */
  stableClosedUsable: number;
  /** Children not yet computed; entry is dropped at zero. */
  remainingChildren: number;
};

/**
 * Compute first-defined / first-usable availability for every node of
 * a validated indicator graph (PROJECT_BOOK 6.3/6.5).
 *
 * `runCap` bounds the cumulative number of valid-runs created
 * during the computation (FIX-T013 R4-1): retained run lists are
 * the one working-set component whose size depends on the data's
 * hole structure, so the cap is enforced on actual runs as they
 * are created. Exceeding it throws WorkingSetTooLargeError;
 * analyzeWarmup converts that into the structured
 * WORKING_SET_TOO_LARGE report. The default cap prices the full
 * budget at RUN_BYTES_PER_RUN; analyzeWarmup passes a tighter
 * cap net of its value-array and series allowances. Inside the
 * close envelope each node creates at most a handful of runs, so
 * the cap is unreachable for validated inputs.
 */
export function computeAvailability(
  input: WarmupInput,
  graph: IndicatorGraph,
  runCap: number = DEFAULT_RUN_CAP,
): AvailabilityComputation {
  let totalRuns = 0;
  const countRuns = (runs: ValidRuns): ValidRuns => {
    totalRuns += runs.starts.length;
    if (totalRuns > runCap) throw new WorkingSetTooLargeError(totalRuns, runCap);
    return runs;
  };
  const seriesById = new Map<string, Series>();
  for (const s of input.series) seriesById.set(s.id, s);

  // Range-maximum structure over availableAt per root series
  // (ADR-002 / C-AVAIL-WINDOWMAX), built once per series; closes
  // arrays and root valid runs are likewise shared across
  // field-input nodes (N8). Each structure is released once the
  // last node rooted at its series has been computed.
  const rangeMaxBySeries = new Map<string, (l: number, r: number) => number>();
  const closesBySeries = new Map<string, number[]>();
  const rootRunsBySeries = new Map<string, ValidRuns>();
  const rangeMaxOf = (series: Series): ((l: number, r: number) => number) => {
    let query = rangeMaxBySeries.get(series.id);
    if (query === undefined) {
      query = buildRangeMax(series.bars.map((b) => b.availableAt));
      rangeMaxBySeries.set(series.id, query);
    }
    return query;
  };
  const closesOf = (series: Series): number[] => {
    let closes = closesBySeries.get(series.id);
    if (closes === undefined) {
      closes = series.bars.map((b) => b.close);
      closesBySeries.set(series.id, closes);
    }
    return closes;
  };
  const rootRunsOf = (series: Series): ValidRuns => {
    let runs = rootRunsBySeries.get(series.id);
    if (runs === undefined) {
      runs = countRuns(validRunsOf(closesOf(series)));
      rootRunsBySeries.set(series.id, runs);
    }
    return runs;
  };
  const nodesLeftPerSeries = new Map<string, number>();
  for (const entry of graph.ordered) {
    nodesLeftPerSeries.set(
      entry.rootSeriesId,
      (nodesLeftPerSeries.get(entry.rootSeriesId) ?? 0) + 1,
    );
  }

  const byId = new Map<string, NodeAvailability>();
  const working = new Map<string, WorkingNode>();
  const descriptors = new Map<string, DepDescriptor>();

  for (const id of computeSchedule(graph)) {
    const entry = graph.byId.get(id) as (typeof graph.ordered)[number];
    const node = entry.node;
    // buildGraph guarantees the root series and any parent exist.
    const root = seriesById.get(entry.rootSeriesId) as Series;
    const rangeMax = rangeMaxOf(root);
    const barCount = root.bars.length;
    const offset = node.kind === "RSI_WILDER" ? node.period : node.period - 1;

    const parentId = entry.parentId;
    const parent = parentId !== null ? (working.get(parentId) as WorkingNode) : undefined;

    const fullValues = computeIndicatorView(
      node,
      parent === undefined
        ? arrayInputView(closesOf(root))
        : arrayInputView(parent.fullValues),
    );
    const fullOutputRuns = countRuns(validRunsOf(fullValues));
    const firstDefinedIndex = firstValidOf(fullOutputRuns);

    // Stable series (C-STABLE-PROPAGATION): kernel over the
    // parent's effective series, consumed as a zero-copy masked
    // view. Reuse the full computation when the parent's effective
    // series equals its full series.
    const stableValues =
      parent === undefined || parent.effectiveEqualsFull
        ? fullValues
        : computeIndicatorView(
            node,
            maskedInputView(parent.stableValues, parent.effectiveMaskStart),
          );
    const stableOutputRuns =
      stableValues === fullValues
        ? fullOutputRuns
        : countRuns(validRunsOf(stableValues));
    const stableFdi = firstValidOf(stableOutputRuns);

    // Closed forms (root coordinates). The full closed form
    // propagates the parent's closed form; the stable closed form
    // propagates the parent's closed stable usable index.
    const fullInputRuns = parent === undefined ? rootRunsOf(root) : parent.fullOutputRuns;
    const inputFirstValidClosed =
      parent === undefined ? (firstValidOf(fullInputRuns) ?? 0) : parent.closedFdi;
    const closedFdi = inputFirstValidClosed + offset;
    const stableClosedFdi =
      parent === undefined ? closedFdi : parent.stableClosedUsable + offset;
    const stableClosedUsable = Math.max(
      stableClosedFdi,
      node.minHistoryBars !== undefined ? node.minHistoryBars - 1 : Number.NEGATIVE_INFINITY,
    );

    descriptors.set(node.id, {
      kind: node.kind,
      period: node.period,
      parentId,
      fullInputRuns,
      stableInputRuns: parent === undefined ? fullInputRuns : parent.effectiveRuns,
    });

    // Usable index: first finite stable value at/after the
    // candidate max(stableFdi, minHistoryBars - 1) (N2 advance),
    // located by interval search over the stable valid runs.
    let usableIndex: number | null = null;
    let firstDefinedAt: number | null = null;
    let firstUsableAt: number | null = null;
    let status: IndicatorResultStatus = "INSUFFICIENT_HISTORY";

    if (firstDefinedIndex !== null) {
      firstDefinedAt = rangeMax(
        depStartAt(descriptors, node.id, "full", firstDefinedIndex),
        firstDefinedIndex,
      );
      const candidate = Math.max(
        stableFdi ?? stableClosedFdi,
        node.minHistoryBars !== undefined ? node.minHistoryBars - 1 : Number.NEGATIVE_INFINITY,
      );
      const found = firstValidAtOrAfter(stableOutputRuns, Math.max(candidate, 0));
      if (found !== null) {
        usableIndex = found;
        firstUsableAt = rangeMax(depStartAt(descriptors, node.id, "stable", found), found);
        status = "DEFINED";
      } else {
        // C-USABLE-OOR / hole-tail: no finite stable value at or
        // after the candidate — status stays INSUFFICIENT_HISTORY
        // and usableIndex reports the computed candidate (never
        // READY-at-null: DEFINED requires a finite value there).
        usableIndex = candidate;
      }
    }

    const requiredHistoryBars =
      status === "DEFINED" && usableIndex !== null
        ? usableIndex + 1
        : Math.max(stableClosedUsable + 1, barCount + 1);

    const result: IndicatorResult = {
      id: node.id,
      kind: node.kind,
      timeframe: entry.timeframe,
      period: node.period,
      firstDefinedAt,
      firstUsableAt,
      firstDefinedIndex,
      usableIndex,
      requiredHistoryBars,
      stabilityPolicy:
        node.minHistoryBars !== undefined
          ? "USER_DECLARED_MIN_HISTORY"
          : "FORMULA_ONLY",
      status,
    };
    byId.set(node.id, { result, rootSeriesId: entry.rootSeriesId });

    // Effective series for children: stable values from usableIndex
    // onward, represented as a mask start plus the interval
    // intersection of the stable valid runs — no masked copy. When
    // usableIndex equals the stable first-defined index, masking
    // removes only nulls and the stable series is already
    // effective; it equals the full series exactly when the stable
    // computation reused it. A non-DEFINED node exposes the
    // all-null effective series (mask at barCount).
    let effectiveMaskStart: number;
    let effectiveRuns: ValidRuns;
    let effectiveEqualsFull: boolean;
    if (status !== "DEFINED" || usableIndex === null) {
      effectiveMaskStart = barCount;
      effectiveRuns = EMPTY_RUNS;
      effectiveEqualsFull = false;
    } else {
      effectiveMaskStart = usableIndex;
      effectiveRuns = countRuns(intersectRunsFrom(stableOutputRuns, usableIndex));
      effectiveEqualsFull = stableValues === fullValues && usableIndex === stableFdi;
    }

    const childCount = graph.childrenOf.get(node.id)?.length ?? 0;
    if (childCount > 0) {
      working.set(node.id, {
        fullValues,
        stableValues,
        effectiveMaskStart,
        effectiveEqualsFull,
        fullOutputRuns,
        effectiveRuns,
        closedFdi,
        stableClosedUsable,
        remainingChildren: childCount,
      });
    }
    // Release the parent's working entry once its last child has
    // consumed it (N8); leaves were never retained. The parent's
    // depStart descriptor and run lists stay (O(runs) each), so
    // descendants' depStart walks remain valid after release.
    if (parent !== undefined && parentId !== null) {
      parent.remainingChildren -= 1;
      if (parent.remainingChildren <= 0) working.delete(parentId);
    }
    // Release per-series auxiliaries after the series' last node.
    const leftInSeries = (nodesLeftPerSeries.get(entry.rootSeriesId) as number) - 1;
    nodesLeftPerSeries.set(entry.rootSeriesId, leftInSeries);
    if (leftInSeries <= 0) {
      rangeMaxBySeries.delete(entry.rootSeriesId);
      closesBySeries.delete(entry.rootSeriesId);
      rootRunsBySeries.delete(entry.rootSeriesId);
    }
  }

  const results = input.indicators.map(
    (n) => (byId.get(n.id) as NodeAvailability).result,
  );
  return { results, byId };
}
