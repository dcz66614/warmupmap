// T012-R3 DFS-schedule + estimator review probe.
// 1) Schedule properties on 200 random forests: permutation, parent
//    before child (topological), determinism, roots in declaration
//    order, children smallest-frontier-first ordering property
//    (recomputed independently), parent released exactly at last child.
// 2) Estimator vs independent live-array simulation of the schedule
//    (retained = full+stable arrays, field=1 / indicator=2 priced
//    arrays; transient = live + own): peak arrays/bytes must match
//    estimateWorkingSetBytes exactly; series/interval pricing checked
//    against the documented formula.
// 3) Legal-max estimate search: adversarial legal shapes (balanced
//    binary/ternary trees, wide, dual chain, multi-series at the
//    500k-bar envelope, 500 random legal forests) — every estimate
//    must stay below WORKING_SET_BUDGET_BYTES; report the maximum.
// 4) Budget boundary: over-budget programmatic shape rejected with
//    WORKING_SET_TOO_LARGE before computation; just-under shape runs.
// Usage: npx vite-node evidence/reviews/t012r3-schedule.ts
import { analyzeWarmup } from "../../src/core/analyze";
import {
  computeSchedule,
  estimateWorkingSetBytes,
  WORKING_SET_BUDGET_BYTES,
} from "../../src/core/availability";
import { buildGraph, type IndicatorGraph } from "../../src/core/graph";
import type { IndicatorNode, WarmupInput } from "../../src/core/types";

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) pass++; else { fail++; failures.push(`${name} ${detail}`); }
}
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const T0 = Date.UTC(2026, 0, 5, 9, 30);
const F = { type: "field", seriesId: "base", field: "close" } as const;
const node = (id: string, kind: IndicatorNode["kind"], period: number, input: IndicatorNode["input"], mh?: number): IndicatorNode =>
  ({ id, kind, period, input, ...(mh !== undefined ? { minHistoryBars: mh } : {}) });
function barsOf(n: number) {
  return Array.from({ length: n }, (_, i) => {
    const openAt = T0 + i * 60_000; const closeAt = openAt + 60_000;
    return { openAt, closeAt, availableAt: closeAt, close: 100 + (i % 17) };
  });
}
function mkInput(indicators: IndicatorNode[], required: string[], nBars = 64, seriesBars?: Array<{ id: string; n: number }>): WarmupInput {
  const series = seriesBars
    ? seriesBars.map((s) => ({ id: s.id, timeframe: "1m", bars: barsOf(s.n) }))
    : [{ id: "base", timeframe: "1m", bars: barsOf(nBars) }];
  const base = series[0] as { bars: ReturnType<typeof barsOf> };
  return {
    schema: "warmupmap.spec/1", baseSeriesId: series[0]!.id,
    evaluation: { start: base.bars[0]!.openAt, end: base.bars[base.bars.length - 1]!.closeAt },
    series, indicators,
    strategy: { requiredIndicators: required, signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
}
function graphOf(input: WarmupInput): IndicatorGraph {
  const g = buildGraph(input);
  if (!g.ok) throw new Error(`graph should build: ${JSON.stringify(g.errors)}`);
  return g.graph;
}

// independent subtree need (same recurrence, recomputed from children lists)
function needsOf(graph: IndicatorGraph): Map<string, { need: number; size: number }> {
  const info = new Map<string, { need: number; size: number }>();
  const visit = (id: string): { need: number; size: number } => {
    const hit = info.get(id);
    if (hit) return hit;
    const children = graph.childrenOf.get(id) ?? [];
    if (children.length === 0) { const v = { need: 1, size: 1 }; info.set(id, v); return v; }
    const childNeeds = children.map((c) => visit(c).need).sort((a, b) => a - b);
    let need = childNeeds[childNeeds.length - 1] as number;
    for (let c = 0; c < childNeeds.length - 1; c++) need = Math.max(need, (childNeeds[c] as number) + 1);
    let size = 1;
    for (const c of children) size += visit(c).size;
    const v = { need, size };
    info.set(id, v);
    return v;
  };
  for (const e of graph.ordered) visit(e.node.id);
  return info;
}

// independent live-array simulation over a given schedule
function simulatePeak(input: WarmupInput, graph: IndicatorGraph, schedule: string[]): { peakArrays: number; peakBytes: number } {
  const barsOfSeries = new Map(input.series.map((s) => [s.id, s.bars.length]));
  const remaining = new Map<string, number>();
  for (const e of graph.ordered) remaining.set(e.node.id, graph.childrenOf.get(e.node.id)?.length ?? 0);
  const live = new Map<string, number>(); // id -> retained arrays
  let liveArrays = 0, liveBytes = 0, peakArrays = 0, peakBytes = 0;
  for (const id of schedule) {
    const entry = graph.byId.get(id) as { parentId: string | null; rootSeriesId: string };
    const n = barsOfSeries.get(entry.rootSeriesId) ?? 0;
    const arrays = entry.parentId === null ? 1 : 2;
    peakArrays = Math.max(peakArrays, liveArrays + arrays);
    peakBytes = Math.max(peakBytes, liveBytes + arrays * n * 32);
    if ((remaining.get(id) as number) > 0) { live.set(id, arrays); liveArrays += arrays; liveBytes += arrays * n * 32; }
    if (entry.parentId !== null) {
      const left = (remaining.get(entry.parentId) as number) - 1;
      remaining.set(entry.parentId, left);
      if (left <= 0 && live.has(entry.parentId)) {
        const pEntry = graph.byId.get(entry.parentId) as { rootSeriesId: string };
        const pn = barsOfSeries.get(pEntry.rootSeriesId) ?? 0;
        liveArrays -= live.get(entry.parentId) as number;
        liveBytes -= (live.get(entry.parentId) as number) * pn * 32;
        live.delete(entry.parentId);
      }
    }
  }
  return { peakArrays, peakBytes };
}

// ---------- 1+2) random forests ----------
{
  const kinds: IndicatorNode["kind"][] = ["SMA", "EMA", "RSI_WILDER"];
  let schedOk = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const rng = mulberry32(seed * 2467);
    const nNodes = 1 + Math.floor(rng() * 40);
    const indicators: IndicatorNode[] = [];
    for (let i = 0; i < nNodes; i++) {
      const useParent = i > 0 && rng() < 0.7;
      indicators.push(node(`n${i}`, kinds[Math.floor(rng() * 3)] as IndicatorNode["kind"], 1 + Math.floor(rng() * 5),
        useParent ? { type: "indicator", nodeId: `n${Math.floor(rng() * i)}` } : F,
        rng() < 0.3 ? 10 : undefined));
    }
    for (let i = indicators.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [indicators[i], indicators[j]] = [indicators[j] as IndicatorNode, indicators[i] as IndicatorNode]; }
    const input = mkInput(indicators, ["n0"], 80);
    const graph = graphOf(input);
    const schedule = computeSchedule(graph);
    const schedule2 = computeSchedule(graph);
    const pos = new Map(schedule.map((id, i) => [id, i]));
    let ok = schedule.length === nNodes && new Set(schedule).size === nNodes && JSON.stringify(schedule) === JSON.stringify(schedule2);
    // topological
    for (const e of graph.ordered) {
      if (e.parentId !== null && (pos.get(e.parentId) as number) > (pos.get(e.node.id) as number)) ok = false;
    }
    // DFS contiguity: each subtree occupies a contiguous block starting at its root
    const needs = needsOf(graph);
    for (const e of graph.ordered) {
      const size = (needs.get(e.node.id) as { size: number }).size;
      const start = pos.get(e.node.id) as number;
      // collect subtree ids
      const sub = new Set<string>();
      const stack = [e.node.id];
      while (stack.length) { const cur = stack.pop() as string; sub.add(cur); for (const c of graph.childrenOf.get(cur) ?? []) stack.push(c); }
      if (sub.size !== size) ok = false;
      for (const id of sub) { const p = pos.get(id) as number; if (p < start || p >= start + size) ok = false; }
      // children blocks ordered by (need, size, declarationIndex) ascending
      const children = graph.childrenOf.get(e.node.id) ?? [];
      const sorted = [...children].sort((a, b) => {
        const ia = needs.get(a) as { need: number; size: number }, ib = needs.get(b) as { need: number; size: number };
        if (ia.need !== ib.need) return ia.need - ib.need;
        if (ia.size !== ib.size) return ia.size - ib.size;
        return (graph.byId.get(a) as { declarationIndex: number }).declarationIndex - (graph.byId.get(b) as { declarationIndex: number }).declarationIndex;
      });
      for (let c = 1; c < sorted.length; c++) {
        if ((pos.get(sorted[c] as string) as number) < (pos.get(sorted[c - 1] as string) as number)) ok = false;
      }
    }
    // roots in declaration order
    const roots = graph.ordered.filter((e) => e.parentId === null).map((e) => e.node.id);
    const rootPositions = roots.map((id) => pos.get(id) as number);
    // root subtrees appear in declaration order: positions of roots ascending with declaration order of roots
    const rootsByDecl = [...roots].sort((a, b) => (graph.byId.get(a) as { declarationIndex: number }).declarationIndex - (graph.byId.get(b) as { declarationIndex: number }).declarationIndex);
    for (let i = 1; i < rootsByDecl.length; i++) {
      if ((pos.get(rootsByDecl[i] as string) as number) < (pos.get(rootsByDecl[i - 1] as string) as number)) ok = false;
    }
    void rootPositions;
    // estimator vs independent simulation
    const est = estimateWorkingSetBytes(input, graph);
    const sim = simulatePeak(input, graph, schedule);
    if (est.peakValueArrays !== sim.peakArrays || est.peakValueBytes !== sim.peakBytes) ok = false;
    // series pricing: sum over rooted series n*8 + 2*pow2(n)*8
    let seriesBytes = 0;
    for (const sid of new Set(graph.ordered.map((e) => e.rootSeriesId))) {
      const n = input.series.find((s) => s.id === sid)?.bars.length ?? 0;
      let size = 1; while (size < n) size *= 2;
      seriesBytes += n * 8 + 2 * size * 8;
    }
    if (est.seriesBytes !== seriesBytes) ok = false;
    if (est.intervalBytes !== nNodes * 512) ok = false;
    if (est.estimatedBytes !== est.peakValueBytes + est.seriesBytes + est.intervalBytes) ok = false;
    if (est.budgetBytes !== WORKING_SET_BUDGET_BYTES) ok = false;
    if (ok) schedOk++;
    else failures.push(`random forest seed${seed} schedule/estimator mismatch est=${JSON.stringify(est)} sim=${JSON.stringify(sim)}`);
  }
  check("200 random forests: schedule properties + estimator==simulation", schedOk === 200, `ok=${schedOk}/200`);
}

// ---------- 3) legal-max estimate search ----------
{
  const shapes: Array<[string, WarmupInput]> = [];
  const B = 200_000;
  const binary = (count: number, mhDepth?: (d: number) => number): IndicatorNode[] => {
    const inds: IndicatorNode[] = [node("n0", "SMA", 2, F, mhDepth ? mhDepth(0) : undefined)];
    for (let i = 1; i < count; i++) {
      const depth = Math.floor(Math.log2(i + 1));
      inds.push(node(`n${i}`, "SMA", 2, { type: "indicator", nodeId: `n${Math.floor((i - 1) / 2)}` }, mhDepth ? mhDepth(depth) : undefined));
    }
    return inds;
  };
  shapes.push(["binary255", mkInput(binary(255), ["n254"], B)]);
  shapes.push(["binary256", mkInput(binary(256), ["n255"], B)]);
  shapes.push(["binary255mh", mkInput(binary(255, (d) => (d + 1) * 1000), ["n254"], B)]);
  // ternary tree 256 nodes
  {
    const inds: IndicatorNode[] = [node("n0", "SMA", 2, F)];
    for (let i = 1; i < 256; i++) inds.push(node(`n${i}`, "SMA", 2, { type: "indicator", nodeId: `n${Math.floor((i - 1) / 3)}` }));
    shapes.push(["ternary256", mkInput(inds, ["n255"], B)]);
  }
  // root with two binary subtrees 127+127
  {
    const inds: IndicatorNode[] = [node("r", "SMA", 2, F)];
    for (const side of ["a", "b"]) {
      inds.push(node(`${side}0`, "SMA", 2, { type: "indicator", nodeId: "r" }));
      for (let i = 1; i < 127; i++) inds.push(node(`${side}${i}`, "SMA", 2, { type: "indicator", nodeId: `${side}${Math.floor((i - 1) / 2)}` }));
    }
    shapes.push(["root+2xbinary127", mkInput(inds, ["a126"], B)]);
  }
  // wide: 1 parent + 255 children
  {
    const inds: IndicatorNode[] = [node("p", "SMA", 10000, F, 15000)];
    for (let i = 0; i < 255; i++) inds.push(node(`c${i}`, "SMA", 2, { type: "indicator", nodeId: "p" }));
    shapes.push(["wide255", mkInput(inds, ["c0"], B)]);
  }
  // multi-series: 2 series 200k each, binary127 each (254 nodes, 400k bars)
  {
    const inds: IndicatorNode[] = [];
    for (const s of ["base", "s2"]) {
      inds.push(node(`${s}n0`, "SMA", 2, { type: "field", seriesId: s, field: "close" }));
      for (let i = 1; i < 127; i++) inds.push(node(`${s}n${i}`, "SMA", 2, { type: "indicator", nodeId: `${s}n${Math.floor((i - 1) / 2)}` }));
    }
    shapes.push(["2series-binary127", mkInput(inds, ["basen126"], 0, [{ id: "base", n: B }, { id: "s2", n: B }])]);
  }
  // 3 series 200k+200k+100k binary85 each (255 nodes, 500k bars)
  {
    const inds: IndicatorNode[] = [];
    for (const s of ["base", "s2", "s3"]) {
      inds.push(node(`${s}n0`, "SMA", 2, { type: "field", seriesId: s, field: "close" }));
      for (let i = 1; i < 85; i++) inds.push(node(`${s}n${i}`, "SMA", 2, { type: "indicator", nodeId: `${s}n${Math.floor((i - 1) / 2)}` }));
    }
    shapes.push(["3series-binary85-500k", mkInput(inds, ["basen84"], 0, [{ id: "base", n: B }, { id: "s2", n: B }, { id: "s3", n: 100_000 }])]);
  }
  // 64 series, 500k bars total, 4 nodes each (256 nodes)
  {
    const seriesBars = Array.from({ length: 64 }, (_, i) => ({ id: i === 0 ? "base" : `s${i}`, n: i < 32 ? 7813 : 7812 }));
    const inds: IndicatorNode[] = [];
    for (const sb of seriesBars) {
      inds.push(node(`${sb.id}a`, "SMA", 2, { type: "field", seriesId: sb.id, field: "close" }));
      inds.push(node(`${sb.id}b`, "SMA", 2, { type: "indicator", nodeId: `${sb.id}a` }));
      inds.push(node(`${sb.id}c`, "SMA", 2, { type: "indicator", nodeId: `${sb.id}a` }));
      inds.push(node(`${sb.id}d`, "SMA", 2, { type: "indicator", nodeId: `${sb.id}b` }));
    }
    shapes.push(["64series-500k", mkInput(inds, ["basea"], 0, seriesBars)]);
  }
  let maxEst = 0; let maxName = "";
  for (const [name, input] of shapes) {
    const graph = graphOf(input);
    const est = estimateWorkingSetBytes(input, graph);
    console.log(`legal shape ${name}: estimateMiB=${(est.estimatedBytes / 1048576).toFixed(1)} peakArrays=${est.peakValueArrays} seriesMiB=${(est.seriesBytes / 1048576).toFixed(1)}`);
    check(`legal shape ${name} under budget`, est.estimatedBytes <= WORKING_SET_BUDGET_BYTES, `est=${est.estimatedBytes}`);
    if (est.estimatedBytes > maxEst) { maxEst = est.estimatedBytes; maxName = name; }
  }
  console.log(`legal-max adversarial estimate: ${maxName} ${(maxEst / 1048576).toFixed(1)}MiB (budget 256MiB, margin ${(WORKING_SET_BUDGET_BYTES / maxEst).toFixed(2)}x)`);

  // 500 random legal forests (256 nodes, 200k bars): estimate distribution
  let randMax = 0;
  for (let seed = 1; seed <= 500; seed++) {
    const rng = mulberry32(seed * 13579);
    const indicators: IndicatorNode[] = [];
    for (let i = 0; i < 256; i++) {
      const useParent = i > 0 && rng() < 0.85;
      indicators.push(node(`n${i}`, "SMA", 2, useParent ? { type: "indicator", nodeId: `n${Math.floor(rng() * i)}` } : F));
    }
    const input = mkInput(indicators, ["n0"], B);
    const est = estimateWorkingSetBytes(input, graphOf(input));
    randMax = Math.max(randMax, est.estimatedBytes);
    if (est.estimatedBytes > WORKING_SET_BUDGET_BYTES) failures.push(`random legal seed${seed} over budget`);
  }
  console.log(`random legal forests (500): max estimate ${(randMax / 1048576).toFixed(1)}MiB`);
  check("500 random legal forests under budget", randMax <= WORKING_SET_BUDGET_BYTES, `max=${randMax}`);
}

// ---------- 4) budget boundary ----------
{
  // over-budget: 2047-node binary tree over 400k bars (programmatic)
  const inds: IndicatorNode[] = [node("n0", "SMA", 2, F)];
  for (let i = 1; i < 2047; i++) inds.push(node(`n${i}`, "SMA", 2, { type: "indicator", nodeId: `n${Math.floor((i - 1) / 2)}` }));
  const input = mkInput(inds, ["n2046"], 400_000);
  const est = estimateWorkingSetBytes(input, graphOf(input));
  const t0 = Date.now();
  const rep = analyzeWarmup(input);
  const ms = Date.now() - t0;
  check("over-budget rejected structurally", rep.status === "INVALID_INPUT" && rep.indicatorResults.length === 0 &&
    (rep.warnings[0] ?? "").includes("WORKING_SET_TOO_LARGE") && (rep.warnings[0] ?? "").includes(String(est.estimatedBytes)),
    `status=${rep.status} warn=${rep.warnings[0]}`);
  console.log(`over-budget: estimateMiB=${(est.estimatedBytes / 1048576).toFixed(1)} rejected in ${ms}ms (digest+graph only)`);
  // just-under: binary255 on 200k runs and is READY
  const inds2: IndicatorNode[] = [node("n0", "SMA", 2, F)];
  for (let i = 1; i < 255; i++) inds2.push(node(`n${i}`, "SMA", 2, { type: "indicator", nodeId: `n${Math.floor((i - 1) / 2)}` }));
  const rep2 = analyzeWarmup(mkInput(inds2, ["n254"], 200_000));
  check("just-under binary255 computes READY", rep2.status === "READY", `status=${rep2.status}`);
}

console.log(`t012r3-schedule: pass=${pass} fail=${fail}`);
for (const f of failures.slice(0, 10)) console.log("FAIL:", f);
process.exit(fail === 0 ? 0 : 1);
