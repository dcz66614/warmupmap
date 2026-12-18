import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ancestorsOf as graphAncestorsOf,
  buildGraph,
  topologicalSort,
  validateGraph,
  type GraphIndicatorNode,
} from "../../src/core/graph";
import type { IndicatorNode, Series, WarmupInput } from "../../src/core/types";
import { validateInput } from "../../src/core/validate";

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

function makeSeries(id: string, timeframe: string): Series {
  return {
    id,
    timeframe,
    bars: [{ openAt: 0, closeAt: 60_000, availableAt: 60_000, close: 100 }],
  };
}

const field = (seriesId: string): IndicatorNode["input"] => ({
  type: "field",
  seriesId,
  field: "close",
});
const fromNode = (nodeId: string): IndicatorNode["input"] => ({ type: "indicator", nodeId });

function makeNode(
  id: string,
  input: IndicatorNode["input"],
  extra: Partial<GraphIndicatorNode> = {},
): GraphIndicatorNode {
  return { id, kind: "SMA", input, period: 2, ...extra };
}

function makeInput(
  indicators: GraphIndicatorNode[],
  requiredIndicators: string[],
  series: Series[] = [makeSeries("base-30m", "30m"), makeSeries("daily", "1D")],
  baseSeriesId = "base-30m",
): WarmupInput {
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId,
    evaluation: { start: 0, end: 60_000 },
    series,
    indicators,
    strategy: {
      requiredIndicators,
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

const ids = (ordered: Array<{ node: { id: string } }>): string[] => ordered.map((o) => o.node.id);

function expectErrorShape(errors: Array<{ code: string; path: string; message: string }>): void {
  for (const e of errors) {
    expect(Object.keys(e).sort()).toEqual(["code", "message", "path"]);
    expect(e.code.length).toBeGreaterThan(0);
    expect(e.path.length).toBeGreaterThan(0);
    expect(e.message.length).toBeGreaterThan(0);
  }
}

describe("buildGraph: valid DAGs and stable order", () => {
  it("orders a chain parent-first with depths, ancestors, and derived timeframe", () => {
    const input = makeInput(
      [
        makeNode("a", field("daily")),
        makeNode("b", fromNode("a")),
        makeNode("c", fromNode("b"), { kind: "EMA" }),
      ],
      ["c"],
    );
    const result = buildGraph(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const g = result.graph;
    expect(ids(g.ordered)).toEqual(["a", "b", "c"]);
    expect(g.ordered.map((o) => o.depth)).toEqual([0, 1, 2]);
    expect(g.ordered.map((o) => o.index)).toEqual([0, 1, 2]);
    expect(graphAncestorsOf(g.byId, "c")).toEqual(["a", "b"]);
    expect(g.byId.get("c")?.parentId).toBe("b");
    expect(g.byId.get("a")?.parentId).toBeNull();
    expect(graphAncestorsOf(g.byId, "a")).toEqual([]);
    for (const o of g.ordered) {
      expect(o.rootSeriesId).toBe("daily");
      expect(o.timeframe).toBe("1D");
    }
    expect(g.layers.map((l) => ids(l))).toEqual([["a"], ["b"], ["c"]]);
    expect(g.childrenOf.get("a")).toEqual(["b"]);
    expect(g.childrenOf.get("c")).toEqual([]);
    expect(g.seriesChildrenOf.get("daily")).toEqual(["a"]);
    expect(g.seriesChildrenOf.get("base-30m")).toEqual([]);
    expect(g.requiredIndicators).toEqual(["c"]);
  });

  it("breaks same-layer ties by declaration order, not alphabetically", () => {
    // Declared scrambled: child first, then two roots (z before a on purpose).
    const input = makeInput(
      [
        makeNode("child", fromNode("z-root")),
        makeNode("z-root", field("daily")),
        makeNode("a-root", field("base-30m")),
        makeNode("child-2", fromNode("z-root")),
      ],
      ["child", "a-root"],
    );
    const result = buildGraph(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Layer 0 in declaration order: z-root (decl 1), a-root (decl 2).
    // Layer 1 in declaration order: child (decl 0), child-2 (decl 3).
    expect(ids(result.graph.ordered)).toEqual(["z-root", "a-root", "child", "child-2"]);
    expect(result.graph.layers.map((l) => ids(l))).toEqual([
      ["z-root", "a-root"],
      ["child", "child-2"],
    ]);
    expect(result.graph.byId.get("a-root")?.timeframe).toBe("30m");
    expect(result.graph.byId.get("child-2")?.rootSeriesId).toBe("daily");
    expect(result.graph.childrenOf.get("z-root")).toEqual(["child", "child-2"]);
  });

  it("is deterministic: repeated runs produce identical order and metadata", () => {
    const input = makeInput(
      [
        makeNode("n3", fromNode("n1")),
        makeNode("n1", field("daily")),
        makeNode("n2", field("base-30m")),
        makeNode("n4", fromNode("n3")),
        makeNode("n5", fromNode("n1")),
      ],
      ["n4", "n2"],
    );
    const first = buildGraph(input);
    const second = buildGraph(input);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(ids(first.graph.ordered)).toEqual(ids(second.graph.ordered));
    expect(
      first.graph.ordered.map((o) => [o.depth, graphAncestorsOf(first.graph.byId, o.node.id).join(",")]),
    ).toEqual(
      second.graph.ordered.map((o) => [o.depth, graphAncestorsOf(second.graph.byId, o.node.id).join(",")]),
    );
    expect(ids(first.graph.ordered)).toEqual(["n1", "n2", "n3", "n5", "n4"]);
  });

  it("accepts a Strategy Gate combining indicators from different timeframes", () => {
    const input = makeInput(
      [makeNode("daily-sma", field("daily")), makeNode("intra-sma", field("base-30m"))],
      ["daily-sma", "intra-sma"],
    );
    const result = buildGraph(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.graph.byId.get("daily-sma")?.timeframe).toBe("1D");
    expect(result.graph.byId.get("intra-sma")?.timeframe).toBe("30m");
  });

  it("agrees with validateInput on the valid_minimal fixture", () => {
    const raw: unknown = JSON.parse(readFileSync(join(fixturesDir, "valid_minimal.json"), "utf8"));
    const validated = validateInput(raw);
    expect(validated.ok).toBe(true);
    if (!validated.ok || !validated.input) return;
    const result = buildGraph(validated.input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ids(result.graph.ordered)).toEqual(["daily-sma-2", "intraday-rsi-2", "daily-sma-chain"]);
    const chain = result.graph.byId.get("daily-sma-chain");
    expect(chain?.timeframe).toBe("1D");
    expect(chain?.rootSeriesId).toBe("daily");
    expect(chain?.depth).toBe(1);
    expect(graphAncestorsOf(result.graph.byId, "daily-sma-chain")).toEqual(["daily-sma-2"]);
    expect(validateGraph(validated.input)).toEqual([]);
  });

  it("topologicalSort returns the same order without a strategy gate", () => {
    const result = topologicalSort(
      [makeNode("b", fromNode("a")), makeNode("a", field("daily"))],
      [makeSeries("daily", "1D")],
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ids(result.ordered)).toEqual(["a", "b"]);
    expect(result.errors).toEqual([]);
  });

  it("topologicalSort accepts an empty indicator list", () => {
    const result = topologicalSort([], [makeSeries("daily", "1D")]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ordered).toEqual([]);
    expect(result.layers).toEqual([]);
  });
});

describe("buildGraph: cycle rejection", () => {
  it("rejects a self-loop", () => {
    const result = buildGraph(makeInput([makeNode("a", fromNode("a"))], ["a"]));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expectErrorShape(result.errors);
    const hit = result.errors.find((e) => e.code === "CYCLE_DETECTED");
    expect(hit).toBeDefined();
    expect(hit?.path).toBe("indicators[0].input");
    expect(hit?.message).toContain("a -> a");
  });

  it("rejects a two-node cycle", () => {
    const result = buildGraph(
      makeInput([makeNode("a", fromNode("b")), makeNode("b", fromNode("a"))], ["a"]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const hit = result.errors.find((e) => e.code === "CYCLE_DETECTED");
    expect(hit).toBeDefined();
    expect(hit?.message).toContain("a");
    expect(hit?.message).toContain("b");
  });

  it("rejects a long cycle and names its members, even with acyclic nodes present", () => {
    const result = buildGraph(
      makeInput(
        [
          makeNode("ok-root", field("daily")),
          makeNode("a", fromNode("c")),
          makeNode("b", fromNode("a")),
          makeNode("c", fromNode("b")),
          makeNode("downstream", fromNode("a")),
        ],
        ["ok-root"],
      ),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const hits = result.errors.filter((e) => e.code === "CYCLE_DETECTED");
    expect(hits.length).toBe(1);
    for (const member of ["a", "b", "c"]) {
      expect(hits[0]?.message).toContain(member);
    }
    expect(hits[0]?.message).not.toContain("ok-root");
  });

  it("topologicalSort reports cycles as structured errors, not throws", () => {
    const result = topologicalSort(
      [makeNode("a", fromNode("b")), makeNode("b", fromNode("a"))],
      [makeSeries("daily", "1D")],
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expectErrorShape(result.errors);
    expect(result.errors[0]?.code).toBe("CYCLE_DETECTED");
  });
});

describe("buildGraph: missing references and duplicate ids", () => {
  it("rejects an indicator input pointing at a missing node", () => {
    const result = buildGraph(makeInput([makeNode("a", fromNode("ghost"))], ["a"]));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const hit = result.errors.find((e) => e.code === "MISSING_REFERENCE");
    expect(hit?.path).toBe("indicators[0].input.nodeId");
  });

  it("rejects a field input pointing at a missing series", () => {
    const result = buildGraph(makeInput([makeNode("a", field("ghost-series"))], ["a"]));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const hit = result.errors.find((e) => e.code === "MISSING_REFERENCE");
    expect(hit?.path).toBe("indicators[0].input.seriesId");
  });

  it("rejects a missing base series and a missing required indicator", () => {
    const result = buildGraph(
      makeInput([makeNode("a", field("daily"))], ["ghost-required"], undefined, "ghost-base"),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.code === "MISSING_REFERENCE" && e.path === "baseSeriesId")).toBe(true);
    expect(
      result.errors.some(
        (e) => e.code === "MISSING_REFERENCE" && e.path === "strategy.requiredIndicators[0]",
      ),
    ).toBe(true);
  });

  it("rejects duplicate indicator ids", () => {
    const result = buildGraph(
      makeInput([makeNode("a", field("daily")), makeNode("a", field("base-30m"))], ["a"]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const hit = result.errors.find((e) => e.code === "DUPLICATE_ID");
    expect(hit?.path).toBe("indicators[1].id");
  });

  it("rejects duplicate series ids and indicator/series id collisions", () => {
    const dupSeries = buildGraph(
      makeInput(
        [makeNode("a", field("daily"))],
        ["a"],
        [makeSeries("daily", "1D"), makeSeries("daily", "4h"), makeSeries("base-30m", "30m")],
      ),
    );
    expect(dupSeries.ok).toBe(false);
    if (!dupSeries.ok) {
      expect(dupSeries.errors.some((e) => e.code === "DUPLICATE_ID" && e.path === "series[1].id")).toBe(true);
    }
    const collision = buildGraph(makeInput([makeNode("daily", field("base-30m"))], ["daily"]));
    expect(collision.ok).toBe(false);
    if (!collision.ok) {
      expect(collision.errors.some((e) => e.code === "DUPLICATE_ID")).toBe(true);
    }
  });

  it("rejects an empty Strategy Gate and duplicate required entries", () => {
    const empty = buildGraph(makeInput([makeNode("a", field("daily"))], []));
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.errors.some((e) => e.code === "EMPTY_REQUIRED_INDICATORS")).toBe(true);
    }
    const dup = buildGraph(makeInput([makeNode("a", field("daily"))], ["a", "a"]));
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(
        dup.errors.some((e) => e.code === "DUPLICATE_ID" && e.path === "strategy.requiredIndicators[1]"),
      ).toBe(true);
    }
  });

  it("collects multiple independent errors in one pass", () => {
    const result = buildGraph(
      makeInput(
        [makeNode("a", fromNode("ghost")), makeNode("a", field("daily"))],
        ["missing-required"],
      ),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const codes = result.errors.map((e) => e.code);
    expect(codes).toContain("MISSING_REFERENCE");
    expect(codes).toContain("DUPLICATE_ID");
    expectErrorShape(result.errors);
  });
});

describe("buildGraph: cross-timeframe edges", () => {
  it("rejects a declared timeframe that disagrees with the derived root timeframe", () => {
    const result = buildGraph(
      makeInput(
        [
          makeNode("daily-sma", field("daily")),
          makeNode("chain", fromNode("daily-sma"), { timeframe: "30m" }),
        ],
        ["chain"],
      ),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const hit = result.errors.find((e) => e.code === "CROSS_TIMEFRAME_EDGE");
    expect(hit?.path).toBe("indicators[1].timeframe");
    expect(hit?.message).toContain("1D");
  });

  it("rejects a mismatched declaration on a direct field input too", () => {
    const result = buildGraph(
      makeInput([makeNode("a", field("base-30m"), { timeframe: "1D" })], ["a"]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.code === "CROSS_TIMEFRAME_EDGE")).toBe(true);
  });

  it("accepts a declared timeframe equal to the derived one, at any chain depth", () => {
    const result = buildGraph(
      makeInput(
        [
          makeNode("a", field("daily"), { timeframe: "1D" }),
          makeNode("b", fromNode("a"), { timeframe: "1D" }),
          makeNode("c", fromNode("b")),
        ],
        ["c"],
      ),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.graph.byId.get("c")?.timeframe).toBe("1D");
  });
});

// --- randomized property tests (fixed seeds) --------------------------------

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type RandomDag = {
  indicators: GraphIndicatorNode[];
  parentOf: Map<string, string | null>;
};

function randomDag(rand: () => number): RandomDag {
  const n = 1 + Math.floor(rand() * 24);
  const parentOf = new Map<string, string | null>();
  const nodes: GraphIndicatorNode[] = [];
  for (let i = 0; i < n; i++) {
    const id = `n${i}`;
    // Parent index < child index guarantees acyclicity before shuffling.
    if (i > 0 && rand() < 0.6) {
      const parent = `n${Math.floor(rand() * i)}`;
      parentOf.set(id, parent);
      nodes.push(makeNode(id, fromNode(parent)));
    } else {
      parentOf.set(id, null);
      nodes.push(makeNode(id, field(rand() < 0.5 ? "daily" : "base-30m")));
    }
  }
  // Shuffle declaration order so tie-breaking is genuinely exercised.
  for (let i = nodes.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = nodes[i] as GraphIndicatorNode;
    nodes[i] = nodes[j] as GraphIndicatorNode;
    nodes[j] = tmp;
  }
  return { indicators: nodes, parentOf };
}

function ancestorsOf(id: string, parentOf: Map<string, string | null>): string[] {
  const out: string[] = [];
  let cur = parentOf.get(id) ?? null;
  while (cur !== null) {
    out.push(cur);
    cur = parentOf.get(cur) ?? null;
  }
  return out;
}

describe("buildGraph: randomized DAG property tests (fixed seeds)", () => {
  it("produces a legal stable topological order for 250 random DAGs", () => {
    for (let seed = 1; seed <= 250; seed++) {
      const rand = mulberry32(seed * 7919);
      const { indicators, parentOf } = randomDag(rand);
      const required = [indicators[indicators.length - 1]?.id as string];
      const input = makeInput(indicators, required);
      const result = buildGraph(input);
      expect(result.ok, `seed ${seed}: ${JSON.stringify(result.ok ? [] : result.errors)}`).toBe(true);
      if (!result.ok) return;
      const g = result.graph;

      // Permutation of all ids.
      expect(new Set(ids(g.ordered)).size).toBe(indicators.length);
      expect([...ids(g.ordered)].sort()).toEqual(indicators.map((n) => n.id).sort());

      // Every edge: parent strictly before child; depth = parent depth + 1.
      for (const [child, parent] of parentOf) {
        if (parent === null) continue;
        const childEntry = g.byId.get(child);
        const parentEntry = g.byId.get(parent);
        expect(childEntry && parentEntry).toBeTruthy();
        expect((parentEntry as { index: number }).index).toBeLessThan(
          (childEntry as { index: number }).index,
        );
        expect(childEntry?.depth).toBe((parentEntry?.depth as number) + 1);
        expect(graphAncestorsOf(g.byId, child)).toEqual([...ancestorsOf(child, parentOf)].reverse());
        expect(childEntry?.timeframe).toBe(parentEntry?.timeframe);
        expect(childEntry?.rootSeriesId).toBe(parentEntry?.rootSeriesId);
      }

      // Same-layer declaration order: filtering `ordered` by depth equals
      // filtering the declaration sequence by depth.
      const declarationOrder = indicators.map((n) => n.id);
      for (const layer of g.layers) {
        const layerIds = new Set(ids(layer));
        expect(ids(layer)).toEqual(declarationOrder.filter((id) => layerIds.has(id)));
      }
      // Depths are non-decreasing along the order.
      const depths = g.ordered.map((o) => o.depth);
      expect(depths).toEqual([...depths].sort((x, y) => x - y));

      // Determinism.
      const again = buildGraph(input);
      expect(again.ok).toBe(true);
      if (again.ok) expect(ids(again.graph.ordered)).toEqual(ids(g.ordered));
    }
  });

  it("rejects every random DAG after a cycle is injected (150 seeds)", () => {
    for (let seed = 1; seed <= 150; seed++) {
      const rand = mulberry32(seed * 104729 + 13);
      const { indicators, parentOf } = randomDag(rand);
      const victim = indicators[Math.floor(rand() * indicators.length)] as GraphIndicatorNode;
      // Rewire an ancestor of `victim` (or victim itself) to depend on
      // victim: creates a cycle victim -> ... -> ancestor -> victim.
      const candidates = [victim.id, ...ancestorsOf(victim.id, parentOf)];
      const ancestor = candidates[Math.floor(rand() * candidates.length)] as string;
      const rewired = indicators.map((n) =>
        n.id === ancestor ? makeNode(n.id, fromNode(victim.id)) : n,
      );
      const result = buildGraph(makeInput(rewired, [victim.id]));
      expect(result.ok, `seed ${seed}`).toBe(false);
      if (result.ok) return;
      expect(
        result.errors.some((e) => e.code === "CYCLE_DETECTED"),
        `seed ${seed}: ${JSON.stringify(result.errors)}`,
      ).toBe(true);
    }
  });

  it("rejects random DAGs with a dangling reference after node removal (100 seeds)", () => {
    let checked = 0;
    for (let seed = 1; seed <= 100; seed++) {
      const rand = mulberry32(seed * 31 + 7);
      const { indicators, parentOf } = randomDag(rand);
      const withChildren = indicators.filter((n) =>
        [...parentOf.values()].includes(n.id),
      );
      if (withChildren.length === 0) continue;
      const removed = withChildren[Math.floor(rand() * withChildren.length)] as GraphIndicatorNode;
      const remaining = indicators.filter((n) => n.id !== removed.id);
      const required = remaining[0]?.id as string;
      const result = buildGraph(makeInput(remaining, [required]));
      expect(result.ok, `seed ${seed}`).toBe(false);
      if (result.ok) return;
      expect(result.errors.some((e) => e.code === "MISSING_REFERENCE")).toBe(true);
      checked++;
    }
    expect(checked).toBeGreaterThan(50);
  });
});
