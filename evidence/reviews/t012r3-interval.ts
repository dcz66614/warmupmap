// T012-R3 interval-arithmetic review probe.
// 1) validRunsOf unit fuzz vs naive run construction + suffix property.
// 2) Independent brute-force availability (materialized valid-index lists,
//    recursive depStart, linear window-max, masked copies) vs production
//    analyzeWarmup: 200 holey programmatic cases + 200 legal cases,
//    every report field compared.
// 3) Hand boundary cases: candidate inside a hole, usable at run start,
//    SMA window spanning holes, RSI(1) previous-valid across a hole,
//    EMA seed across holes, hole tail, all-hole, single valid bar,
//    fdi at run boundary, depStart landing exactly on run start/end.
// 4) Legal-domain hole freedom: random |close|<=1e15 extremes + SMA10000
//    over 200k alternating +-1e15 bars: every full/stable output is a
//    single defined suffix (runs <= 1).
// Usage: npx vite-node evidence/reviews/t012r3-interval.ts
import { analyzeWarmup } from "../../src/core/analyze";
import { validRunsOf } from "../../src/core/availability";
import { computeIndicator } from "../../src/core/indicators";
import type { IndicatorNode, WarmupInput } from "../../src/core/types";

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) { pass++; } else { fail++; failures.push(`${name} ${detail}`); }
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
function mkBars(closes: number[], late?: (i: number) => number) {
  return closes.map((close, i) => {
    const openAt = T0 + i * 60_000; const closeAt = openAt + 60_000;
    return { openAt, closeAt, availableAt: closeAt + (late ? late(i) : 0), close };
  });
}
function mkInput(bars: ReturnType<typeof mkBars>, indicators: IndicatorNode[], required: string[]): WarmupInput {
  return {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: bars[0]!.openAt, end: bars[bars.length - 1]!.closeAt },
    series: [{ id: "base", timeframe: "1m", bars }], indicators,
    strategy: { requiredIndicators: required, signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
}

// ---------- 1) validRunsOf fuzz ----------
{
  const rng = mulberry32(777);
  let okAll = true;
  for (let t = 0; t < 500; t++) {
    const n = Math.floor(rng() * 60);
    const vals: (number | null)[] = [];
    for (let i = 0; i < n; i++) {
      const r = rng();
      vals.push(r < 0.45 ? null : r < 0.5 ? Number.NaN : r < 0.55 ? Number.POSITIVE_INFINITY : rng() * 100 - 50);
    }
    const runs = validRunsOf(vals);
    // naive reconstruction
    const rebuilt: (number | null)[] = new Array(n).fill(null);
    let count = 0;
    for (let ri = 0; ri < runs.starts.length; ri++) {
      if (runs.prefix[ri] !== count) okAll = false;
      for (let k = runs.starts[ri] as number; k <= (runs.ends[ri] as number); k++) { rebuilt[k] = 1; count++; }
      if (ri > 0 && (runs.starts[ri] as number) <= (runs.ends[ri - 1] as number) + 1) okAll = false; // disjoint & non-adjacent (merged)
    }
    for (let i = 0; i < n; i++) {
      const valid = typeof vals[i] === "number" && Number.isFinite(vals[i] as number);
      if ((rebuilt[i] !== null) !== valid) okAll = false;
    }
  }
  check("validRunsOf fuzz 500 (reconstruction, prefix, merge)", okAll);
  const e = validRunsOf([]);
  check("validRunsOf empty", e.starts.length === 0);
  const one = validRunsOf([null, 5, null]);
  check("validRunsOf single", one.starts[0] === 1 && one.ends[0] === 1 && one.prefix[0] === 0);
  const edge = validRunsOf([1, 2, null, 3]);
  check("validRunsOf edges", edge.starts.join() === "0,3" && edge.ends.join() === "1,3" && edge.prefix.join() === "0,2");
}

// ---------- 2) independent brute availability ----------
type BruteNode = {
  firstDefinedIndex: number | null; usableIndex: number | null;
  firstDefinedAt: number | null; firstUsableAt: number | null;
  requiredHistoryBars: number; status: string;
};
function brute(input: WarmupInput): { nodes: Map<string, BruteNode>; gate: Record<string, unknown> } {
  const root = input.series[0]!;
  const closes = root.bars.map((b) => b.close);
  const avails = root.bars.map((b) => b.availableAt);
  const n = root.bars.length;
  const wmax = (l: number, r: number) => { let m = -Infinity; for (let i = l; i <= r; i++) m = Math.max(m, avails[i] as number); return m; };
  const validIdx = (vs: readonly (number | null)[]) => { const o: number[] = []; vs.forEach((v, i) => { if (typeof v === "number" && Number.isFinite(v)) o.push(i); }); return o; };
  type Dep = (k: number) => number;
  const mkDep = (kind: string, period: number, valid: number[], parentDep?: Dep): Dep => (k) => {
    const j = valid.indexOf(k);
    if (j < 0) return k;
    let s: number;
    if (kind === "SMA") s = valid[Math.max(j - period + 1, 0)] as number;
    else if (period === 1) s = kind === "EMA" ? k : (valid[Math.max(j - 1, 0)] as number);
    else s = valid[0] as number;
    return parentDep ? parentDep(s) : s;
  };
  type W = { full: (number | null)[]; stable: (number | null)[]; eff: (number | null)[]; eqFull: boolean; depF: Dep; depS: Dep; closedFdi: number; stableClosedUsable: number };
  const work = new Map<string, W>();
  const nodes = new Map<string, BruteNode>();
  // declaration order may not be topological in shuffled cases: iterate to fixpoint by dependency readiness
  const pending = [...input.indicators];
  let guard = 0;
  while (pending.length > 0 && guard++ < 1000) {
    const idx = pending.findIndex((nd) => nd.input.type === "field" || work.has(nd.input.nodeId));
    if (idx < 0) break;
    const nd = pending.splice(idx, 1)[0] as IndicatorNode;
    const parent = nd.input.type === "indicator" ? work.get(nd.input.nodeId) : undefined;
    const offset = nd.kind === "RSI_WILDER" ? nd.period : nd.period - 1;
    const fullIn: readonly (number | null)[] = parent ? parent.full : closes;
    const full = computeIndicator(nd, fullIn);
    const fdi = full.findIndex((v) => v !== null);
    const stable = !parent || parent.eqFull ? full : computeIndicator(nd, parent.eff);
    const sFdiRaw = stable.findIndex((v) => v !== null);
    const sFdi = sFdiRaw < 0 ? null : sFdiRaw;
    const fullValid = validIdx(fullIn);
    const closedFdi = (parent ? parent.closedFdi : (fullValid[0] ?? 0)) + offset;
    const stableClosedFdi = parent ? parent.stableClosedUsable + offset : closedFdi;
    const stableClosedUsable = Math.max(stableClosedFdi, nd.minHistoryBars !== undefined ? nd.minHistoryBars - 1 : -Infinity);
    const depF = mkDep(nd.kind, nd.period, fullValid, parent?.depF);
    const stableValid = !parent || parent.eqFull ? fullValid : validIdx(parent.eff);
    const depS = mkDep(nd.kind, nd.period, stableValid, parent?.depS);
    let usableIndex: number | null = null, firstDefinedAt: number | null = null, firstUsableAt: number | null = null, status = "INSUFFICIENT_HISTORY";
    if (fdi >= 0) {
      firstDefinedAt = wmax(depF(fdi), fdi);
      const candidate = Math.max(sFdi ?? stableClosedFdi, nd.minHistoryBars !== undefined ? nd.minHistoryBars - 1 : -Infinity);
      let found: number | null = null;
      for (let k = Math.max(candidate, 0); k < n; k++) if (stable[k] !== null) { found = k; break; }
      if (found !== null) { usableIndex = found; firstUsableAt = wmax(depS(found), found); status = "DEFINED"; }
      else usableIndex = candidate;
    }
    const req = status === "DEFINED" && usableIndex !== null ? usableIndex + 1 : Math.max(stableClosedUsable + 1, n + 1);
    nodes.set(nd.id, { firstDefinedIndex: fdi < 0 ? null : fdi, usableIndex, firstDefinedAt, firstUsableAt, requiredHistoryBars: req, status });
    let eff: (number | null)[], eqFull: boolean;
    if (status !== "DEFINED" || usableIndex === null) { eff = new Array(n).fill(null); eqFull = false; }
    else if (usableIndex === sFdi) { eff = stable; eqFull = stable === full; }
    else { eff = stable.map((v, i) => (i < (usableIndex as number) ? null : v)); eqFull = false; }
    work.set(nd.id, { full, stable, eff, eqFull, depF, depS, closedFdi, stableClosedUsable });
  }
  // gate brute (6.5-6.7)
  const reqNodes = input.strategy.requiredIndicators.map((id) => nodes.get(id) as BruteNode);
  const evalBars = root.bars.filter((b) => b.openAt >= input.evaluation.start && b.openAt < input.evaluation.end);
  let gate: Record<string, unknown>;
  if (reqNodes.some((r) => r.status !== "DEFINED" || r.firstUsableAt === null)) {
    gate = { status: "INSUFFICIENT_HISTORY", strategyEffectiveAt: null, warmupLostBars: evalBars.length, signalEligibleBars: 0, executableBars: 0, executionLagBars: null, sig: null, exec: null };
  } else {
    const tEff = Math.max(...reqNodes.map((r) => r.firstUsableAt as number));
    const sigIdx = root.bars.findIndex((b) => b.closeAt >= tEff);
    if (sigIdx < 0) {
      gate = { status: "NO_EXECUTABLE_BAR", strategyEffectiveAt: tEff, warmupLostBars: evalBars.length, signalEligibleBars: 0, executableBars: 0, executionLagBars: null, sig: null, exec: null };
    } else {
      const lost = evalBars.filter((b) => b.closeAt < (root.bars[sigIdx] as { closeAt: number }).closeAt).length;
      const execIdx = root.bars.findIndex((b) => b.openAt >= (root.bars[sigIdx] as { closeAt: number }).closeAt);
      if (execIdx < 0) {
        gate = { status: "NO_EXECUTABLE_BAR", strategyEffectiveAt: tEff, warmupLostBars: lost, signalEligibleBars: evalBars.length - lost, executableBars: 0, executionLagBars: null, sig: sigIdx, exec: null };
      } else {
        const execBars = evalBars.filter((b) => b.openAt >= (root.bars[execIdx] as { openAt: number }).openAt).length;
        gate = { status: "READY", strategyEffectiveAt: tEff, warmupLostBars: lost, signalEligibleBars: evalBars.length - lost, executableBars: execBars, executionLagBars: execIdx - sigIdx, sig: sigIdx, exec: execIdx };
      }
    }
  }
  return { nodes, gate };
}

function compareCase(name: string, input: WarmupInput): void {
  const report = analyzeWarmup(input);
  const b = brute(input);
  for (const r of report.indicatorResults) {
    const bn = b.nodes.get(r.id) as BruteNode;
    const same = r.firstDefinedIndex === bn.firstDefinedIndex && r.usableIndex === bn.usableIndex &&
      r.firstDefinedAt === bn.firstDefinedAt && r.firstUsableAt === bn.firstUsableAt &&
      r.requiredHistoryBars === bn.requiredHistoryBars && r.status === bn.status;
    check(`${name} node ${r.id}`, same, `prod=${JSON.stringify(r)} brute=${JSON.stringify(bn)}`);
  }
  const g = b.gate;
  check(`${name} gate`, report.status === g.status && report.strategyEffectiveAt === g.strategyEffectiveAt &&
    report.warmupLostBars === g.warmupLostBars && report.signalEligibleBars === g.signalEligibleBars &&
    report.executableBars === g.executableBars && report.executionLagBars === g.executionLagBars &&
    (report.firstSignalBar?.index ?? null) === g.sig && (report.firstExecutableBar?.index ?? null) === g.exec,
    `prod status=${report.status} sig=${report.firstSignalBar?.index} lost=${report.warmupLostBars} brute=${JSON.stringify(g)}`);
}

{
  const kinds: IndicatorNode["kind"][] = ["SMA", "EMA", "RSI_WILDER"];
  let holeyCases = 0, definedWithHoleSkip = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const rng = mulberry32(seed * 31337);
    const nBars = 25 + Math.floor(rng() * 90);
    const pool = [100, 101, 99, 100.5, 1.7e308, -1.7e308, 8e307, -8e307, 1.79e308, 1e15, -1e15, 1, 2];
    const closes = Array.from({ length: nBars }, () => pool[Math.floor(rng() * pool.length)] as number);
    const bars = mkBars(closes, () => (rng() < 0.18 ? Math.floor(rng() * 8 * 86_400_000) : 0));
    const nNodes = 1 + Math.floor(rng() * 8);
    const indicators: IndicatorNode[] = [];
    for (let i = 0; i < nNodes; i++) {
      const useParent = i > 0 && rng() < 0.65;
      indicators.push(node(`n${i}`, kinds[Math.floor(rng() * 3)] as IndicatorNode["kind"], 1 + Math.floor(rng() * 7),
        useParent ? { type: "indicator", nodeId: `n${Math.floor(rng() * i)}` } : F,
        rng() < 0.4 ? 1 + Math.floor(rng() * 35) : undefined));
    }
    for (let i = indicators.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [indicators[i], indicators[j]] = [indicators[j] as IndicatorNode, indicators[i] as IndicatorNode]; }
    const input = mkInput(bars, indicators, [`n${nNodes - 1}`]);
    compareCase(`holey seed${seed}`, input);
    const rep = analyzeWarmup(input);
    if (rep.indicatorResults.some((r) => r.status === "INSUFFICIENT_HISTORY" && r.firstDefinedIndex !== null)) holeyCases++;
    if (rep.indicatorResults.some((r) => r.status === "DEFINED" && r.usableIndex !== null && r.firstDefinedIndex !== null && r.usableIndex > r.firstDefinedIndex)) definedWithHoleSkip++;
  }
  check("holey suite exercised holes", holeyCases > 0, `holeyCases=${holeyCases}`);
  console.log(`holey: casesWithInsufficientDefined=${holeyCases} definedWithSkip=${definedWithHoleSkip}`);

  for (let seed = 1; seed <= 200; seed++) {
    const rng = mulberry32(seed * 99991);
    const nBars = 25 + Math.floor(rng() * 90);
    const pool = [100, 101, 99, 100.5, 0, -3, 1e15, -1e15, 1e-12, -1e-12, 5e14, -5e14, 999999999999999];
    const closes = Array.from({ length: nBars }, () => pool[Math.floor(rng() * pool.length)] as number);
    const bars = mkBars(closes, () => (rng() < 0.18 ? Math.floor(rng() * 8 * 86_400_000) : 0));
    const nNodes = 1 + Math.floor(rng() * 8);
    const indicators: IndicatorNode[] = [];
    for (let i = 0; i < nNodes; i++) {
      const useParent = i > 0 && rng() < 0.65;
      indicators.push(node(`n${i}`, kinds[Math.floor(rng() * 3)] as IndicatorNode["kind"], 1 + Math.floor(rng() * 7),
        useParent ? { type: "indicator", nodeId: `n${Math.floor(rng() * i)}` } : F,
        rng() < 0.4 ? 1 + Math.floor(rng() * 35) : undefined));
    }
    compareCase(`legal seed${seed}`, mkInput(bars, indicators, [`n${nNodes - 1}`]));
  }
}

// ---------- 3) hand boundary cases ----------
{
  // candidate inside hole: SMA2 over [h,h,1,1,...] h=1.7e308: fdi=2 (h+1)/2; mh pushes candidate to hole index 4? build pattern with hole at candidate
  const h = 1.7e308;
  const closes = [h, h, 1, 1, h, h, 1, 1, 1, 1, 1, 1];
  const bars = mkBars(closes, (i) => (i === 5 ? 5 * 86_400_000 : 0));
  // SMA2 outputs: idx2 (h+1)/2 finite, idx3 1, idx4 (1+h)/2 finite, idx5 h+h Inf->null hole, idx6 (h+1)/2...
  const rep = analyzeWarmup(mkInput(bars, [node("s", "SMA", 2, F, 6)], ["s"]));
  const r = rep.indicatorResults[0] as { firstDefinedIndex: number | null; usableIndex: number | null; status: string; firstUsableAt: number | null };
  check("boundary candidate-in-hole advances", r.firstDefinedIndex === 2 && r.usableIndex === 6 && r.status === "DEFINED", JSON.stringify(r));
  // usable window at k=6 is inputs 5..6 (bar5 close is finite; the hole is
  // in the OUTPUT at 5), so late bar5 correctly postpones fua.
  check("boundary fua window includes late input bar5", r.firstUsableAt === (bars[5] as { availableAt: number }).availableAt, `fua=${r.firstUsableAt}`);
  compareCase("boundary candidate-in-hole brute", mkInput(bars, [node("s", "SMA", 2, F, 6)], ["s"]));

  // SMA window spanning holes: parent SMA2 holey, child SMA3 window over valid subsequence crossing hole
  const bars2 = mkBars([h, h, 1, 1, h, h, 1, 1, 1, 1, 1, 1, 1, 1], (i) => (i === 4 ? 3 * 86_400_000 : 0));
  compareCase("boundary window-spans-hole", mkInput(bars2, [node("p", "SMA", 2, F), node("c", "SMA", 3, { type: "indicator", nodeId: "p" })], ["c"]));

  // RSI(1) previous-valid across hole: parent holey then RSI1 child
  compareCase("boundary rsi1-across-hole", mkInput(bars2, [node("p", "SMA", 2, F), node("c", "RSI_WILDER", 1, { type: "indicator", nodeId: "p" })], ["c"]));

  // EMA seed across holes + EMA(1) identity across holes
  compareCase("boundary ema-seed-hole", mkInput(bars2, [node("p", "SMA", 2, F), node("c", "EMA", 4, { type: "indicator", nodeId: "p" })], ["c"]));
  compareCase("boundary ema1-hole", mkInput(bars2, [node("p", "SMA", 2, F), node("c", "EMA", 1, { type: "indicator", nodeId: "p" })], ["c"]));

  // hole tail: defined early, all later windows overflow -> INSUFFICIENT with candidate kept
  const bars3 = mkBars([1, 1, h, h, h, h, h, h]);
  const rep3 = analyzeWarmup(mkInput(bars3, [node("s", "SMA", 2, F, 6)], ["s"]));
  const r3 = rep3.indicatorResults[0] as { status: string; usableIndex: number | null; requiredHistoryBars: number; firstUsableAt: number | null };
  check("boundary hole-tail", r3.status === "INSUFFICIENT_HISTORY" && r3.firstUsableAt === null && r3.requiredHistoryBars >= 9, JSON.stringify(r3));
  compareCase("boundary hole-tail brute", mkInput(bars3, [node("s", "SMA", 2, F, 6)], ["s"]));

  // all-hole: SMA2 over [h,h,h] never defines
  const rep4 = analyzeWarmup(mkInput(mkBars([h, h, h]), [node("s", "SMA", 2, F)], ["s"]));
  const r4 = rep4.indicatorResults[0] as { firstDefinedIndex: null; usableIndex: null; status: string };
  check("boundary all-hole", r4.firstDefinedIndex === null && r4.usableIndex === null && r4.status === "INSUFFICIENT_HISTORY", JSON.stringify(r4));

  // single valid bar / fdi at last index (run start == run end == n-1)
  const rep5 = analyzeWarmup(mkInput(mkBars([10, 20, 30]), [node("s", "SMA", 3, F)], ["s"]));
  const r5 = rep5.indicatorResults[0] as { firstDefinedIndex: number | null; usableIndex: number | null; status: string };
  check("boundary single-run-at-end", r5.firstDefinedIndex === 2 && r5.usableIndex === 2 && r5.status === "DEFINED", JSON.stringify(r5));

  // depStart exactly on run start: late bar at run start inside window vs just outside
  const bars6 = mkBars([100, 100, 100, 100, 100, 100, 100, 100], (i) => (i === 2 ? 2 * 86_400_000 : 0));
  const rep6 = analyzeWarmup(mkInput(bars6, [node("s", "SMA", 3, F, 6)], ["s"]));
  const r6 = rep6.indicatorResults[0] as { firstDefinedAt: number | null; firstUsableAt: number | null };
  check("boundary depStart run-start late inside fdi window", r6.firstDefinedAt === (bars6[2] as { availableAt: number }).availableAt, JSON.stringify(r6));
  check("boundary depStart late outside usable window", r6.firstUsableAt === (bars6[5] as { closeAt: number }).closeAt, JSON.stringify(r6));
  compareCase("boundary depStart brute", mkInput(bars6, [node("s", "SMA", 3, F, 6)], ["s"]));

  // usable exactly at run start after hole: mh candidate lands on first index of a run
  compareCase("boundary usable-at-run-start", mkInput(bars, [node("s", "SMA", 2, F, 7)], ["s"]));
}

// ---------- 4) legal hole freedom ----------
{
  const kinds: IndicatorNode["kind"][] = ["SMA", "EMA", "RSI_WILDER"];
  let maxRuns = 0; let suffixOk = true;
  for (let seed = 1; seed <= 120; seed++) {
    const rng = mulberry32(seed * 5557);
    const nBars = 200;
    const pool = [1e15, -1e15, 1e-12, -1e-12, 0, 5e14, -5e14, 999999999999999, -999999999999999, 1, -1, 123456789.123];
    const closes = Array.from({ length: nBars }, () => pool[Math.floor(rng() * pool.length)] as number);
    // manual chain: full series per node, stable via masked effective
    type W = { full: (number | null)[]; stable: (number | null)[]; eff: (number | null)[]; eqFull: boolean };
    const work = new Map<string, W>();
    const nNodes = 6;
    for (let i = 0; i < nNodes; i++) {
      const kind = kinds[Math.floor(rng() * 3)] as IndicatorNode["kind"];
      const period = 1 + Math.floor(rng() * 30);
      const parentId = i > 0 && rng() < 0.7 ? `n${Math.floor(rng() * i)}` : null;
      const nd = node(`n${i}`, kind, period, parentId ? { type: "indicator", nodeId: parentId } : F, rng() < 0.4 ? 50 : undefined);
      const parent = parentId ? work.get(parentId) : undefined;
      const full = computeIndicator(nd, parent ? parent.full : closes);
      const stable = !parent || parent.eqFull ? full : computeIndicator(nd, parent.eff);
      for (const s of [full, stable]) {
        const runs = validRunsOf(s);
        maxRuns = Math.max(maxRuns, runs.starts.length);
        if (runs.starts.length > 1) suffixOk = false;
        if (runs.starts.length === 1 && (runs.ends[0] as number) !== nBars - 1) suffixOk = false;
      }
      const sFdi = stable.findIndex((v) => v !== null);
      let eff: (number | null)[], eqFull: boolean;
      const candidate = Math.max(sFdi, nd.minHistoryBars !== undefined ? nd.minHistoryBars - 1 : -Infinity);
      let found: number | null = null;
      for (let k = Math.max(candidate, 0); k < nBars; k++) if (stable[k] !== null) { found = k; break; }
      if (found === null) { eff = new Array(nBars).fill(null); eqFull = false; }
      else if (found === sFdi) { eff = stable; eqFull = stable === full; }
      else { eff = stable.map((v, ix) => (ix < (found as number) ? null : v)); eqFull = false; }
      work.set(nd.id, { full, stable, eff, eqFull });
    }
  }
  check("legal hole freedom 120 chains (runs<=1 suffix)", suffixOk && maxRuns <= 1, `maxRuns=${maxRuns}`);

  // SMA10000 over 200k alternating +-1e15
  const big: number[] = [];
  for (let i = 0; i < 200_000; i++) big.push(i % 2 ? -1e15 : 1e15);
  const s = computeIndicator({ kind: "SMA", period: 10000 }, big);
  const runs = validRunsOf(s);
  check("legal SMA10000 200k alt-1e15 single suffix", runs.starts.length === 1 && runs.starts[0] === 9999 && runs.ends[0] === 199_999, JSON.stringify(runs.starts));
  const e = computeIndicator({ kind: "EMA", period: 10000 }, big);
  const er = validRunsOf(e);
  check("legal EMA10000 200k alt-1e15 single suffix", er.starts.length === 1 && er.ends[0] === 199_999);
  const rs = computeIndicator({ kind: "RSI_WILDER", period: 10000 }, big);
  const rr = validRunsOf(rs);
  check("legal RSI10000 200k alt-1e15 single suffix", rr.starts.length === 1 && rr.starts[0] === 10000 && rr.ends[0] === 199_999, JSON.stringify(rr.starts));
}

console.log(`t012r3-interval: pass=${pass} fail=${fail}`);
for (const f of failures.slice(0, 20)) console.log("FAIL:", f);
process.exit(fail === 0 ? 0 : 1);
