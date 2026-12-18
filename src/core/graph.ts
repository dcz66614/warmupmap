// Indicator dependency DAG: validation, stable topological sort, and
// per-node graph metadata (P051-T004).
//
// Contract (PROJECT_BOOK section 6.4, IMPLEMENTATION_PLAN sections 4, 6
// task card T004, 9.3):
//
//   buildGraph(input: WarmupInput) -> GraphBuildResult
//   topologicalSort(indicators, series) -> TopologicalSortResult
//   validateGraph(input: WarmupInput) -> GraphError[]
//
// Error-shape decision (for T005/T006): graph failures are returned as
// structured results, never thrown. Every error is a ValidationError
// { code, path, message } with the same codes and JSON-pointer-style paths
// validate.ts uses, so T006 can merge graph errors into an INVALID_INPUT
// report without translation. `topologicalSort` realizes the PROJECT_BOOK
// 7.2 signature `topologicalSort(indicators) -> OrderedIndicator[]` as
// `result.ordered` on the ok branch; the wrapper exists so cycle, missing
// reference, duplicate id, and cross-timeframe failures are data, matching
// validateInput's ValidationResult pattern.
//
// Checks performed (all errors are collected, like validateInput):
//   - duplicate ids: series ids, indicator ids, indicator-vs-series id
//     collisions, duplicate requiredIndicators entries (DUPLICATE_ID);
//   - reference existence: field-input seriesId, indicator-input nodeId,
//     baseSeriesId, requiredIndicators entries (MISSING_REFERENCE);
//   - dependency cycles, including self-loops (CYCLE_DETECTED, one error
//     per cycle, message lists the cycle members in dependency order);
//   - cross-timeframe indicator edges (CROSS_TIMEFRAME_EDGE): each node's
//     timeframe is independently derived here by walking `input` links to
//     the root series (types.ts derivation rule); a node that redundantly
//     declares `timeframe` (raw shape, see GraphIndicatorNode) is rejected
//     when the declaration differs from the derived timeframe, and every
//     indicator-to-indicator edge is asserted to join equal derived
//     timeframes and equal root series. Under the v1 single-input core
//     types an undeclared edge is same-timeframe by construction, so the
//     declared-timeframe mismatch is the violable case (same interpretation
//     as validate.ts / docs/INPUT_CONTRACT.md); the edge assertion is kept
//     as an invariant guard for programmatically built inputs and future
//     multi-input nodes. Cross-timeframe combination remains legal at the
//     Strategy Gate, which is where timeframes meet (PROJECT_BOOK 6.4);
//   - Strategy Gate: at least one required indicator
//     (EMPTY_REQUIRED_INDICATORS), all of them existing.
//
// Preconditions and division of labour: the input is expected to have
// passed validateInput (bar ordering, periods, limits, time parsing are
// validate's job and are not rechecked here). The structural checks above
// are nevertheless repeated defensively so programmatically constructed
// WarmupInput values that bypass validateInput are still rejected. This
// module computes no indicator values and reads no bar contents.
//
// Ordering: stable topological order defined as (depth asc, declaration
// index asc), where depth is the longest dependency chain from a series
// field (0 = direct field input, parent depth + 1 otherwise). Same-layer
// nodes therefore always appear in input declaration order, and repeated
// runs on the same input produce identical output. A parent always has a
// strictly smaller depth than its child, so the order is a valid
// topological order.
//
// Complexity: validation, cycle detection (iterative DFS coloring),
// timeframe derivation (memoized root walk), depth computation (Kahn), and
// layer bucketing are each O(V + E) for V indicator nodes and E dependency
// edges (E <= V in v1 because each node has one input; the algorithms do
// not rely on that bound except where noted). Ancestor chains are NOT
// materialized (FIX-T012-R P3-2): entries store only parentId + depth,
// and `ancestorsOf` walks parent links on demand in O(depth), so stored
// graph state stays O(V + E) even for a 256-node chain (whose
// materialized ancestor lists totalled 32,640 entries). Memory is
// O(V + E).

import type { IndicatorNode, Series, ValidationError, WarmupInput } from "./types";

/** Graph validation error: identical shape to validate.ts errors. */
export type GraphError = ValidationError;

/**
 * Indicator node as accepted by the graph layer. Core `IndicatorNode` has
 * no `timeframe` field (it is derived); the optional declaration mirrors
 * the raw JSON shape (`RawIndicatorNode.timeframe`) so the graph layer can
 * independently reject a declaration that disagrees with the derived
 * timeframe. Core nodes satisfy this type unchanged.
 */
export type GraphIndicatorNode = IndicatorNode & { timeframe?: string };

/** One indicator node placed in topological order, with graph metadata. */
export type OrderedIndicator = {
  /** The original node object (not cloned; treat as read-only). */
  node: IndicatorNode;
  /** Position in the topological order, 0-based. */
  index: number;
  /** Position in the input `indicators` array, 0-based. */
  declarationIndex: number;
  /** Id of the series reached by following `input` links to a field. */
  rootSeriesId: string;
  /** Timeframe label of the root series (derived, never declared). */
  timeframe: string;
  /**
   * Topological depth: 0 for a direct field input, otherwise
   * parent depth + 1 (longest chain from a series field). Equals the
   * index of this node's layer in `layers`.
   */
  depth: number;
  /** Immediate upstream indicator id, or null for a field input. */
  parentId: string | null;
};

/**
 * All upstream indicator ids of `id` in topological (computation)
 * order: root-most ancestor first, immediate parent last. Empty for
 * a direct field input or an unknown id. Computed on demand by
 * walking parentId links (FIX-T012-R P3-2): O(depth) time and
 * output, no stored ancestor lists.
 */
export function ancestorsOf(
  byId: ReadonlyMap<string, OrderedIndicator>,
  id: string,
): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  let cur = byId.get(id);
  while (cur !== undefined && cur.parentId !== null && !seen.has(cur.parentId)) {
    seen.add(cur.parentId);
    chain.push(cur.parentId);
    cur = byId.get(cur.parentId);
  }
  return chain.reverse();
}

/** A validated indicator DAG, ready for T005/T006 consumption. */
export type IndicatorGraph = {
  /** All indicators in stable topological order (parents before children). */
  ordered: OrderedIndicator[];
  /** Lookup by indicator id. */
  byId: ReadonlyMap<string, OrderedIndicator>;
  /**
   * Nodes grouped by depth (layer 0 first); within a layer, declaration
   * order. `ordered` is the concatenation of `layers`.
   */
  layers: OrderedIndicator[][];
  /**
   * Downstream indicator ids per indicator id, in declaration order.
   * Every indicator id is present; leaves map to an empty array.
   */
  childrenOf: ReadonlyMap<string, string[]>;
  /**
   * Indicator ids that read a series field directly, per series id, in
   * declaration order. Every series id is present.
   */
  seriesChildrenOf: ReadonlyMap<string, string[]>;
  /** Validated Strategy Gate ids, in strategy declaration order. */
  requiredIndicators: string[];
};

export type GraphBuildResult =
  | { ok: true; errors: []; graph: IndicatorGraph }
  | { ok: false; errors: GraphError[] };

export type TopologicalSortResult =
  | {
      ok: true;
      errors: [];
      ordered: OrderedIndicator[];
      byId: ReadonlyMap<string, OrderedIndicator>;
      layers: OrderedIndicator[][];
      childrenOf: ReadonlyMap<string, string[]>;
      seriesChildrenOf: ReadonlyMap<string, string[]>;
    }
  | { ok: false; errors: GraphError[] };

type DerivedRoot = { rootSeriesId: string; timeframe: string };

type CoreAnalysis = {
  errors: GraphError[];
  // Present only when errors is empty.
  ordered?: OrderedIndicator[];
  byId?: ReadonlyMap<string, OrderedIndicator>;
  layers?: OrderedIndicator[][];
  childrenOf?: ReadonlyMap<string, string[]>;
  seriesChildrenOf?: ReadonlyMap<string, string[]>;
};

function analyzeCore(
  indicators: readonly GraphIndicatorNode[],
  series: readonly Series[],
): CoreAnalysis {
  const errors: GraphError[] = [];
  const err = (code: string, path: string, message: string) => {
    errors.push({ code, path, message });
  };

  // --- id registration: duplicates (first occurrence wins) ----------------
  const seriesById = new Map<string, Series>();
  series.forEach((s, si) => {
    if (seriesById.has(s.id)) {
      err("DUPLICATE_ID", `series[${si}].id`, `duplicate series id "${s.id}"`);
      return;
    }
    seriesById.set(s.id, s);
  });

  const nodeById = new Map<string, GraphIndicatorNode>();
  const declarationIndexOf = new Map<string, number>();
  indicators.forEach((node, ii) => {
    if (nodeById.has(node.id) || seriesById.has(node.id)) {
      err(
        "DUPLICATE_ID",
        `indicators[${ii}].id`,
        `duplicate id "${node.id}" (ids must be unique across series and indicators)`,
      );
      return;
    }
    nodeById.set(node.id, node);
    declarationIndexOf.set(node.id, ii);
  });

  // Unique nodes in declaration order; every later pass works on these so a
  // duplicated id is reported once and never double-counted.
  const uniqueNodes: GraphIndicatorNode[] = [];
  const seenIds = new Set<string>();
  for (const node of indicators) {
    if (seenIds.has(node.id) || !nodeById.has(node.id)) continue;
    seenIds.add(node.id);
    uniqueNodes.push(node);
  }

  // --- reference existence -------------------------------------------------
  for (const node of uniqueNodes) {
    const ii = declarationIndexOf.get(node.id) as number;
    if (node.input.type === "field") {
      if (!seriesById.has(node.input.seriesId)) {
        err(
          "MISSING_REFERENCE",
          `indicators[${ii}].input.seriesId`,
          `series "${node.input.seriesId}" does not exist`,
        );
      }
    } else if (!nodeById.has(node.input.nodeId)) {
      err(
        "MISSING_REFERENCE",
        `indicators[${ii}].input.nodeId`,
        `indicator "${node.input.nodeId}" does not exist`,
      );
    }
  }

  // Dependency edges node -> parent (existing parents only). v1 nodes have
  // at most one parent; the passes below treat parents as a list so a
  // future multi-input node would not change the algorithms.
  const parentsOf = new Map<string, string[]>();
  for (const node of uniqueNodes) {
    parentsOf.set(
      node.id,
      node.input.type === "indicator" && nodeById.has(node.input.nodeId)
        ? [node.input.nodeId]
        : [],
    );
  }

  // --- cycle detection: iterative DFS coloring, O(V + E) -------------------
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  for (const node of uniqueNodes) color.set(node.id, WHITE);
  const cycleMembers = new Set<string>();
  const reportedCycles: string[][] = [];

  for (const start of uniqueNodes) {
    if (color.get(start.id) !== WHITE) continue;
    // Stack entries: [nodeId, nextParentIndex]. `path` mirrors the gray
    // stack so a back edge can report the exact cycle members.
    const stack: Array<[string, number]> = [[start.id, 0]];
    const path: string[] = [start.id];
    color.set(start.id, GRAY);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1] as [string, number];
      const [id, nextParent] = frame;
      const parents = parentsOf.get(id) as string[];
      if (nextParent >= parents.length) {
        color.set(id, BLACK);
        stack.pop();
        path.pop();
        continue;
      }
      frame[1] = nextParent + 1;
      const parent = parents[nextParent] as string;
      const parentColor = color.get(parent);
      if (parentColor === GRAY) {
        const cycleStart = path.indexOf(parent);
        const cycle = [...path.slice(cycleStart), parent];
        reportedCycles.push(cycle);
        for (const member of cycle) cycleMembers.add(member);
      } else if (parentColor === WHITE) {
        color.set(parent, GRAY);
        stack.push([parent, 0]);
        path.push(parent);
      }
    }
  }

  for (const cycle of reportedCycles) {
    const first = cycle[0] as string;
    const ii = declarationIndexOf.get(first) as number;
    err(
      "CYCLE_DETECTED",
      `indicators[${ii}].input`,
      `dependency cycle detected: ${cycle.join(" -> ")}`,
    );
  }

  // --- timeframe derivation: memoized walk to the root series --------------
  // Returns null when the chain hits a missing reference or a cycle; those
  // cases already carry their own errors, so derivation stays silent.
  const derivedCache = new Map<string, DerivedRoot | null>();
  const deriveRoot = (startId: string): DerivedRoot | null => {
    const cached = derivedCache.get(startId);
    if (cached !== undefined) return cached;
    const chain: string[] = [];
    const inChain = new Set<string>();
    let result: DerivedRoot | null = null;
    let cur: GraphIndicatorNode | undefined = nodeById.get(startId);
    while (cur !== undefined) {
      const hit = derivedCache.get(cur.id);
      if (hit !== undefined) {
        result = hit;
        break;
      }
      if (inChain.has(cur.id)) {
        result = null;
        break;
      }
      inChain.add(cur.id);
      chain.push(cur.id);
      if (cur.input.type === "field") {
        const root = seriesById.get(cur.input.seriesId);
        result = root ? { rootSeriesId: root.id, timeframe: root.timeframe } : null;
        break;
      }
      cur = nodeById.get(cur.input.nodeId);
      if (cur === undefined) result = null;
    }
    for (const id of chain) derivedCache.set(id, result);
    return result;
  };

  // --- cross-timeframe rejection -------------------------------------------
  for (const node of uniqueNodes) {
    const ii = declarationIndexOf.get(node.id) as number;
    const derived = deriveRoot(node.id);
    if (derived === null) continue;
    if (node.timeframe !== undefined && node.timeframe !== derived.timeframe) {
      err(
        "CROSS_TIMEFRAME_EDGE",
        `indicators[${ii}].timeframe`,
        `indicator "${node.id}" declares timeframe "${node.timeframe}" but its input chain derives "${derived.timeframe}"; cross-timeframe indicator edges are not supported`,
      );
    }
    if (node.input.type === "indicator") {
      const parentDerived = deriveRoot(node.input.nodeId);
      if (
        parentDerived !== null &&
        (parentDerived.timeframe !== derived.timeframe ||
          parentDerived.rootSeriesId !== derived.rootSeriesId)
      ) {
        err(
          "CROSS_TIMEFRAME_EDGE",
          `indicators[${ii}].input`,
          `indicator "${node.id}" (${derived.timeframe}, series "${derived.rootSeriesId}") depends on "${node.input.nodeId}" (${parentDerived.timeframe}, series "${parentDerived.rootSeriesId}"); indicator-to-indicator edges must stay within one timeframe`,
        );
      }
    }
  }

  if (errors.length > 0) return { errors };

  // --- depths via Kahn's algorithm, O(V + E) -------------------------------
  const childrenLists = new Map<string, string[]>();
  for (const node of uniqueNodes) childrenLists.set(node.id, []);
  for (const node of uniqueNodes) {
    for (const parent of parentsOf.get(node.id) as string[]) {
      (childrenLists.get(parent) as string[]).push(node.id);
    }
  }

  const indegree = new Map<string, number>();
  const depthOf = new Map<string, number>();
  const queue: string[] = [];
  for (const node of uniqueNodes) {
    const deg = (parentsOf.get(node.id) as string[]).length;
    indegree.set(node.id, deg);
    depthOf.set(node.id, 0);
    if (deg === 0) queue.push(node.id);
  }
  let processed = 0;
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head] as string;
    processed++;
    for (const child of childrenLists.get(id) as string[]) {
      const childDepth = Math.max(depthOf.get(child) as number, (depthOf.get(id) as number) + 1);
      depthOf.set(child, childDepth);
      const remaining = (indegree.get(child) as number) - 1;
      indegree.set(child, remaining);
      if (remaining === 0) queue.push(child);
    }
  }
  // Cycles were rejected above, so every node must have been processed.
  if (processed !== uniqueNodes.length) {
    err("CYCLE_DETECTED", "indicators", "dependency cycle detected");
    return { errors };
  }

  // --- stable order: bucket by depth, declaration order inside a layer ----
  let maxDepth = -1;
  for (const node of uniqueNodes) {
    maxDepth = Math.max(maxDepth, depthOf.get(node.id) as number);
  }
  const layerIds: string[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const node of uniqueNodes) {
    (layerIds[depthOf.get(node.id) as number] as string[]).push(node.id);
  }

  const ordered: OrderedIndicator[] = [];
  const byId = new Map<string, OrderedIndicator>();
  const layers: OrderedIndicator[][] = [];
  for (const ids of layerIds) {
    const layer: OrderedIndicator[] = [];
    for (const id of ids) {
      const node = nodeById.get(id) as GraphIndicatorNode;
      const derived = deriveRoot(id) as DerivedRoot;
      const parentId = node.input.type === "indicator" ? node.input.nodeId : null;
      const entry: OrderedIndicator = {
        node,
        index: ordered.length,
        declarationIndex: declarationIndexOf.get(id) as number,
        rootSeriesId: derived.rootSeriesId,
        timeframe: derived.timeframe,
        depth: depthOf.get(id) as number,
        parentId,
      };
      ordered.push(entry);
      byId.set(id, entry);
      layer.push(entry);
    }
    layers.push(layer);
  }

  const seriesChildrenOf = new Map<string, string[]>();
  for (const s of series) {
    if (!seriesChildrenOf.has(s.id)) seriesChildrenOf.set(s.id, []);
  }
  for (const node of uniqueNodes) {
    if (node.input.type === "field") {
      (seriesChildrenOf.get(node.input.seriesId) as string[]).push(node.id);
    }
  }

  return { errors: [], ordered, byId, layers, childrenOf: childrenLists, seriesChildrenOf };
}

/**
 * Stable topological sort of indicator nodes against their series.
 * Checks duplicate ids, reference existence, cycles, and cross-timeframe
 * edges, but not the Strategy Gate (see buildGraph). On success,
 * `ordered` lists every parent before its children, same-depth nodes in
 * declaration order.
 */
export function topologicalSort(
  indicators: readonly GraphIndicatorNode[],
  series: readonly Series[],
): TopologicalSortResult {
  const core = analyzeCore(indicators, series);
  if (core.errors.length > 0 || !core.ordered || !core.byId || !core.layers || !core.childrenOf || !core.seriesChildrenOf) {
    return { ok: false, errors: core.errors };
  }
  return {
    ok: true,
    errors: [],
    ordered: core.ordered,
    byId: core.byId,
    layers: core.layers,
    childrenOf: core.childrenOf,
    seriesChildrenOf: core.seriesChildrenOf,
  };
}

/**
 * Full graph validation and construction for a parsed WarmupInput:
 * everything topologicalSort checks, plus base-series existence and the
 * Strategy Gate (at least one required indicator, all existing, no
 * duplicates). This is the entry point T006 should consume.
 */
export function buildGraph(input: WarmupInput): GraphBuildResult {
  const errors: GraphError[] = [];
  const err = (code: string, path: string, message: string) => {
    errors.push({ code, path, message });
  };

  const core = analyzeCore(input.indicators, input.series);
  errors.push(...core.errors);

  const seriesIds = new Set(input.series.map((s) => s.id));
  if (!seriesIds.has(input.baseSeriesId)) {
    err(
      "MISSING_REFERENCE",
      "baseSeriesId",
      `baseSeriesId "${input.baseSeriesId}" does not match any series id`,
    );
  }

  const indicatorIds = new Set(input.indicators.map((n) => n.id));
  const required = input.strategy.requiredIndicators;
  if (required.length === 0) {
    err(
      "EMPTY_REQUIRED_INDICATORS",
      "strategy.requiredIndicators",
      "at least one required indicator is needed",
    );
  }
  const seenRequired = new Set<string>();
  required.forEach((rid, ri) => {
    const rp = `strategy.requiredIndicators[${ri}]`;
    if (seenRequired.has(rid)) {
      err("DUPLICATE_ID", rp, `duplicate required indicator "${rid}"`);
      return;
    }
    seenRequired.add(rid);
    if (!indicatorIds.has(rid)) {
      err("MISSING_REFERENCE", rp, `required indicator "${rid}" does not exist`);
    }
  });

  if (errors.length > 0 || !core.ordered || !core.byId || !core.layers || !core.childrenOf || !core.seriesChildrenOf) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    errors: [],
    graph: {
      ordered: core.ordered,
      byId: core.byId,
      layers: core.layers,
      childrenOf: core.childrenOf,
      seriesChildrenOf: core.seriesChildrenOf,
      requiredIndicators: [...required],
    },
  };
}

/** Graph errors for a WarmupInput ([] when valid). Convenience wrapper. */
export function validateGraph(input: WarmupInput): GraphError[] {
  return buildGraph(input).errors;
}
