// Interactive SVG dependency graph (P051-T008).
//
// Renders the indicator DAG exactly as core graph.ts builds it
// (buildGraph): Series nodes -> Indicator nodes (layered by
// topological depth) -> Strategy Gate. Node and edge sets come from
// the graph object (layers, parentId, seriesChildrenOf,
// requiredIndicators); this component computes no indicator values
// and derives no times of its own — every status and timestamp shown
// is read from the WarmupReport produced by the worker
// (IMPLEMENTATION_PLAN section 6 task card T008: "不计算指标，不更改
// core 输出").
//
// Display status mapping (presentation only; the core status stays
// visible in the detail panel):
//   no result yet                     -> UNKNOWN     未计算
//   firstDefinedIndex === null        -> NOT_DEFINED 未定义
//   INSUFFICIENT_HISTORY (defines but
//     usableIndex beyond the data)    -> INSUFFICIENT 历史不足
//   DEFINED + USER_DECLARED_MIN_HISTORY -> STABLE    已达声明稳定门槛
//   DEFINED + FORMULA_ONLY            -> READY       可用
// A required indicator that is not DEFINED also carries the
// "阻塞 Gate" (blocks the gate) marker — PROJECT_BOOK 4.2's BLOCKED.
//
// Selection highlights the node's full upstream chain (ancestors +
// root series) and downstream closure (descendants, plus the Gate
// when the node feeds it). Selecting the Gate highlights the
// determining branch: the required indicator(s) whose firstUsableAt
// equals strategyEffectiveAt, with their ancestor chains — the
// branch a user traces to find what delayed the strategy
// (PROJECT_BOOK 4.3). Determining indicators are badged at all
// times, not only while the Gate is selected.
//
// Every rendered node carries data-testid="graph-node" (with
// data-node-kind / data-node-id / data-highlighted / data-critical)
// and every edge data-testid="graph-edge" (data-from / data-to), so
// tests can assert node/edge counts against the DAG. The SVG uses
// a viewBox at natural 1-unit = 1px scale inside a horizontally
// scrolling container: on narrow screens the graph scrolls instead
// of shrinking text below readable size.

import { useMemo } from "react";
import { ancestorsOf, buildGraph, type IndicatorGraph } from "../core/graph";
import type {
  IndicatorResult,
  ValidationError,
  WarmupInput,
  WarmupReport,
} from "../core/types";
import { isoFromMs } from "../io/json";

/** Selection shared with the App (and, later, the T009 views). */
export type GraphSelection =
  | { kind: "series" | "indicator" | "gate"; id: string }
  | null;

/** Selection id used for the Strategy Gate node. */
export const GATE_SELECTION_ID = "strategy-gate";

export type DependencyGraphProps = {
  input: WarmupInput;
  report: WarmupReport | null;
  selection: GraphSelection;
  onSelect: (selection: GraphSelection) => void;
};

const NODE_W = 200;
const NODE_H = 68;
const GAP_X = 76;
const GAP_Y = 28;
const PAD = 16;

type NodeKind = "series" | "indicator" | "gate";

type LayoutNode = {
  key: string;
  kind: NodeKind;
  id: string;
  x: number;
  y: number;
  line1: string;
  line2: string;
  line3: string;
  statusClass: string;
  required: boolean;
  critical: boolean;
};

type LayoutEdge = {
  fromKey: string;
  toKey: string;
  fromId: string;
  toId: string;
};

type Layout = {
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  width: number;
  height: number;
  criticalIds: string[];
};

function nodeKey(kind: NodeKind, id: string): string {
  return `${kind}:${id}`;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function isoOrDash(ms: number | null | undefined): string {
  return ms === null || ms === undefined ? "—" : isoFromMs(ms);
}

/** Display status for one indicator result (see header mapping). */
function indicatorDisplay(
  result: IndicatorResult | undefined,
  required: boolean,
): { statusClass: string; label: string } {
  if (result === undefined) {
    return { statusClass: "st-unknown", label: "UNKNOWN 未计算" };
  }
  const blocked = required && result.status !== "DEFINED";
  const suffix = blocked ? " · 阻塞 Gate" : "";
  if (result.firstDefinedIndex === null) {
    return {
      statusClass: blocked ? "st-blocked" : "st-notdefined",
      label: `NOT_DEFINED 未定义${suffix}`,
    };
  }
  if (result.status === "INSUFFICIENT_HISTORY") {
    return {
      statusClass: blocked ? "st-blocked" : "st-insufficient",
      label: `INSUFFICIENT_HISTORY 历史不足${suffix}`,
    };
  }
  if (result.stabilityPolicy === "USER_DECLARED_MIN_HISTORY") {
    return { statusClass: "st-stable", label: "READY · STABLE 已达稳定门槛" };
  }
  return { statusClass: "st-ready", label: "READY 可用" };
}

/**
 * Display status for the Strategy Gate node (FIX-T012-R N16).
 * The Gate is "blocked" only when it never took effect
 * (INSUFFICIENT_HISTORY / INVALID_INPUT). A NO_EXECUTABLE_BAR
 * report whose Gate DID take effect is not blocked: with a signal
 * bar only execution is missing (F2); without one, the Gate took
 * effect after the last base bar closed (F3).
 */
export function gateDisplayStatus(
  report: WarmupReport | null,
): { statusClass: string; label: string } {
  if (report === null) return { statusClass: "st-unknown", label: "UNKNOWN 未计算" };
  if (report.status === "READY") {
    return { statusClass: "st-gate-ready", label: `READY · ${isoOrDash(report.strategyEffectiveAt)}` };
  }
  if (report.status === "NO_EXECUTABLE_BAR" && report.strategyEffectiveAt !== null) {
    return report.firstSignalBar !== null
      ? {
          statusClass: "st-gate-effective",
          label: `Gate 已生效 · 信号已生成 · 无可执行 bar · ${isoOrDash(report.strategyEffectiveAt)}`,
        }
      : {
          statusClass: "st-gate-effective",
          label: `Gate 已生效 · 无信号 bar · ${isoOrDash(report.strategyEffectiveAt)}`,
        };
  }
  return {
    statusClass: "st-gate-blocked",
    label: `${report.status} · ${isoOrDash(report.strategyEffectiveAt)}`,
  };
}

function buildLayout(
  input: WarmupInput,
  graph: IndicatorGraph,
  report: WarmupReport | null,
): Layout {
  const resultById = new Map<string, IndicatorResult>();
  for (const r of report?.indicatorResults ?? []) resultById.set(r.id, r);
  const requiredSet = new Set(graph.requiredIndicators);

  // Determining branch: required indicators whose firstUsableAt is
  // the gate time itself (PROJECT_BOOK 6.5: max over required).
  const criticalIds: string[] = [];
  if (report !== null && report.strategyEffectiveAt !== null) {
    for (const id of graph.requiredIndicators) {
      const r = resultById.get(id);
      if (r !== undefined && r.firstUsableAt === report.strategyEffectiveAt) {
        criticalIds.push(id);
      }
    }
  }
  const criticalSet = new Set(criticalIds);

  const layerCount = graph.layers.length;
  const gateCol = layerCount + 1;
  const colX = (col: number) => PAD + col * (NODE_W + GAP_X);

  const colHeights: number[] = [];
  const columnHeight = (count: number) =>
    count === 0 ? 0 : count * NODE_H + (count - 1) * GAP_Y;
  colHeights.push(columnHeight(input.series.length));
  for (const layer of graph.layers) colHeights.push(columnHeight(layer.length));
  colHeights.push(columnHeight(1));
  const maxColH = Math.max(...colHeights, NODE_H);
  const height = maxColH + PAD * 2;
  const width = PAD * 2 + (gateCol + 1) * NODE_W + gateCol * GAP_X;
  const colStartY = (col: number) =>
    PAD + (maxColH - (colHeights[col] as number)) / 2;

  const nodes: LayoutNode[] = [];
  const posByKey = new Map<string, LayoutNode>();

  input.series.forEach((s, i) => {
    const node: LayoutNode = {
      key: nodeKey("series", s.id),
      kind: "series",
      id: s.id,
      x: colX(0),
      y: colStartY(0) + i * (NODE_H + GAP_Y),
      line1: truncate(s.id, 26),
      line2: `${s.timeframe} · ${s.bars.length} bars${s.id === input.baseSeriesId ? " · BASE" : ""}`,
      line3: s.id === input.baseSeriesId ? "执行周期 base series" : "informative series",
      statusClass: "st-series",
      required: false,
      critical: false,
    };
    nodes.push(node);
    posByKey.set(node.key, node);
  });

  graph.layers.forEach((layer, depth) => {
    const col = depth + 1;
    layer.forEach((entry, i) => {
      const result = resultById.get(entry.node.id);
      const required = requiredSet.has(entry.node.id);
      const display = indicatorDisplay(result, required);
      const node: LayoutNode = {
        key: nodeKey("indicator", entry.node.id),
        kind: "indicator",
        id: entry.node.id,
        x: colX(col),
        y: colStartY(col) + i * (NODE_H + GAP_Y),
        line1: truncate(entry.node.id, 26),
        line2: `${entry.node.kind}(${entry.node.period}) · ${entry.timeframe}${required ? " · 必需" : ""}`,
        line3: display.label,
        statusClass: display.statusClass,
        required,
        critical: criticalSet.has(entry.node.id),
      };
      nodes.push(node);
      posByKey.set(node.key, node);
    });
  });

  // Gate sits at the vertical centre of its required indicators so
  // the determining branch reads as a straight trace.
  const requiredYs = graph.requiredIndicators
    .map((id) => posByKey.get(nodeKey("indicator", id)))
    .filter((n): n is LayoutNode => n !== undefined)
    .map((n) => n.y + NODE_H / 2);
  const gateCenterY =
    requiredYs.length > 0
      ? requiredYs.reduce((a, b) => a + b, 0) / requiredYs.length
      : height / 2;
  const gateNode: LayoutNode = {
    key: nodeKey("gate", GATE_SELECTION_ID),
    kind: "gate",
    id: GATE_SELECTION_ID,
    x: colX(gateCol),
    y: gateCenterY - NODE_H / 2,
    line1: "Strategy Gate",
    line2: `AND · ${graph.requiredIndicators.length} 必需指标`,
    line3: gateDisplayStatus(report).label,
    statusClass: gateDisplayStatus(report).statusClass,
    required: false,
    critical: false,
  };
  nodes.push(gateNode);
  posByKey.set(gateNode.key, gateNode);

  const edges: LayoutEdge[] = [];
  for (const entry of graph.ordered) {
    if (entry.parentId !== null) {
      edges.push({
        fromKey: nodeKey("indicator", entry.parentId),
        toKey: nodeKey("indicator", entry.node.id),
        fromId: entry.parentId,
        toId: entry.node.id,
      });
    } else {
      edges.push({
        fromKey: nodeKey("series", entry.rootSeriesId),
        toKey: nodeKey("indicator", entry.node.id),
        fromId: entry.rootSeriesId,
        toId: entry.node.id,
      });
    }
  }
  for (const id of graph.requiredIndicators) {
    edges.push({
      fromKey: nodeKey("indicator", id),
      toKey: gateNode.key,
      fromId: id,
      toId: GATE_SELECTION_ID,
    });
  }

  return { nodes, edges, width, height, criticalIds };
}

/** All indicator ids downstream of a starting set (BFS over childrenOf). */
function descendantsOf(
  graph: IndicatorGraph,
  starts: readonly string[],
): Set<string> {
  const out = new Set<string>();
  const queue = [...starts];
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head] as string;
    for (const child of graph.childrenOf.get(id) ?? []) {
      if (!out.has(child)) {
        out.add(child);
        queue.push(child);
      }
    }
  }
  return out;
}

/**
 * Node keys highlighted for a selection: the node itself, its full
 * upstream chain, its downstream closure, and the Gate when the
 * selection feeds it. Gate selection highlights the determining
 * branch (or, when nothing can determine the gate yet, every
 * required branch that blocks it).
 */
function highlightKeys(
  graph: IndicatorGraph,
  layout: Layout,
  selection: GraphSelection,
): Set<string> {
  const keys = new Set<string>();
  if (selection === null) return keys;
  const gateKey = nodeKey("gate", GATE_SELECTION_ID);

  const addBranch = (indicatorId: string) => {
    const entry = graph.byId.get(indicatorId);
    if (entry === undefined) return;
    keys.add(nodeKey("indicator", indicatorId));
    for (const ancestor of ancestorsOf(graph.byId, indicatorId)) {
      keys.add(nodeKey("indicator", ancestor));
    }
    keys.add(nodeKey("series", entry.rootSeriesId));
  };

  if (selection.kind === "gate") {
    keys.add(gateKey);
    const branchIds =
      layout.criticalIds.length > 0
        ? layout.criticalIds
        : graph.requiredIndicators;
    for (const id of branchIds) addBranch(id);
    return keys;
  }

  if (selection.kind === "series") {
    keys.add(nodeKey("series", selection.id));
    const starts = graph.seriesChildrenOf.get(selection.id) ?? [];
    const down = descendantsOf(graph, starts);
    for (const id of starts) keys.add(nodeKey("indicator", id));
    for (const id of down) keys.add(nodeKey("indicator", id));
    const feedsGate = [...starts, ...down].some((id) =>
      graph.requiredIndicators.includes(id),
    );
    if (feedsGate) keys.add(gateKey);
    return keys;
  }

  // Indicator selection.
  addBranch(selection.id);
  const down = descendantsOf(graph, [selection.id]);
  for (const id of down) keys.add(nodeKey("indicator", id));
  const feedsGate =
    graph.requiredIndicators.includes(selection.id) ||
    [...down].some((id) => graph.requiredIndicators.includes(id));
  if (feedsGate) keys.add(gateKey);
  return keys;
}

function edgePath(from: LayoutNode, to: LayoutNode): string {
  const x1 = from.x + NODE_W;
  const y1 = from.y + NODE_H / 2;
  const x2 = to.x;
  const y2 = to.y + NODE_H / 2;
  const bend = Math.max(28, (x2 - x1) / 2);
  return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="detail-row">
      <span className="detail-label">{label}</span>
      <span className="detail-value">{value}</span>
    </div>
  );
}

export function DependencyGraph({
  input,
  report,
  selection,
  onSelect,
}: DependencyGraphProps) {
  const graphResult = useMemo(() => buildGraph(input), [input]);

  const layout = useMemo<Layout | null>(() => {
    if (!graphResult.ok) return null;
    return buildLayout(input, graphResult.graph, report);
  }, [graphResult, input, report]);

  const highlighted = useMemo<Set<string>>(() => {
    if (!graphResult.ok || layout === null) return new Set();
    return highlightKeys(graphResult.graph, layout, selection);
  }, [graphResult, layout, selection]);

  if (!graphResult.ok || layout === null) {
    const errors: ValidationError[] = graphResult.ok ? [] : graphResult.errors;
    return (
      <section className="card" data-testid="dependency-graph">
        <h2>指标依赖图 Dependency graph</h2>
        <p className="muted">
          依赖图校验失败，无法绘制。环、缺失引用与跨周期指标链在此明确标注，不会被静默忽略。
        </p>
        <ul className="error-list" data-testid="graph-errors">
          {errors.map((e, i) => (
            <li key={i} data-testid="graph-error">
              <code>{e.code}</code> <code>{e.path}</code> — {e.message}
            </li>
          ))}
        </ul>
      </section>
    );
  }

  const graph = graphResult.graph;
  const nodeByKey = new Map(layout.nodes.map((n) => [n.key, n]));
  const resultById = new Map<string, IndicatorResult>();
  for (const r of report?.indicatorResults ?? []) resultById.set(r.id, r);
  const hasSelection = selection !== null;

  const isHighlighted = (key: string) => highlighted.has(key);
  const edgeClass = (edge: LayoutEdge): string => {
    if (!hasSelection) return "edge";
    if (isHighlighted(edge.fromKey) && isHighlighted(edge.toKey)) {
      const criticalEdge =
        selection.kind === "gate" &&
        layout.criticalIds.some(
          (id) => edge.toId === id || edge.fromId === id,
        );
      return criticalEdge ? "edge highlighted critical-edge" : "edge highlighted";
    }
    return "edge dimmed";
  };

  const selectNode = (node: LayoutNode) => {
    if (
      selection !== null &&
      selection.kind === node.kind &&
      selection.id === node.id
    ) {
      onSelect(null);
    } else {
      onSelect({ kind: node.kind, id: node.id });
    }
  };

  const renderDetail = () => {
    if (selection === null) {
      return (
        <div data-testid="node-detail">
          <p className="muted">
            点击任意节点查看详情并高亮其上下游依赖；点击 Strategy Gate
            可追溯决定 strategyEffectiveAt 的最晚分支。
          </p>
          {layout.criticalIds.length > 0 && report !== null ? (
            <p data-testid="critical-branch-summary">
              决定性分支（determining branch）：
              {layout.criticalIds.join(", ")} — firstUsableAt ={" "}
              {isoOrDash(report.strategyEffectiveAt)}（UTC），即
              strategyEffectiveAt。
            </p>
          ) : null}
        </div>
      );
    }

    if (selection.kind === "series") {
      const s = input.series.find((x) => x.id === selection.id);
      if (s === undefined) return null;
      const first = s.bars[0];
      const last = s.bars[s.bars.length - 1];
      return (
        <div data-testid="node-detail">
          <h3>Series · {s.id}</h3>
          <DetailRow label="timeframe" value={s.timeframe} />
          <DetailRow
            label="role"
            value={s.id === input.baseSeriesId ? "base（执行周期）" : "informative"}
          />
          <DetailRow label="bars" value={String(s.bars.length)} />
          <DetailRow label="first openAt (UTC)" value={isoOrDash(first?.openAt)} />
          <DetailRow label="last closeAt (UTC)" value={isoOrDash(last?.closeAt)} />
          <DetailRow
            label="直接下游指标"
            value={(graph.seriesChildrenOf.get(s.id) ?? []).join(", ") || "—"}
          />
        </div>
      );
    }

    if (selection.kind === "gate") {
      return (
        <div data-testid="node-detail">
          <h3>Strategy Gate（AND）</h3>
          <DetailRow label="status" value={report?.status ?? "—（未计算）"} />
          <DetailRow
            label="strategyEffectiveAt (UTC)"
            value={isoOrDash(report?.strategyEffectiveAt)}
          />
          <DetailRow
            label="决定性分支"
            value={layout.criticalIds.join(", ") || "—（尚无可用分支）"}
          />
          {graph.requiredIndicators.map((id) => {
            const r = resultById.get(id);
            return (
              <DetailRow
                key={id}
                label={`必需 ${id}`}
                value={
                  r === undefined
                    ? "未计算"
                    : `${r.status} · firstUsableAt ${isoOrDash(r.firstUsableAt)}`
                }
              />
            );
          })}
          <DetailRow
            label="firstSignalBar"
            value={
              report?.firstSignalBar
                ? `index ${report.firstSignalBar.index} · closeAt ${isoOrDash(report.firstSignalBar.closeAt)}`
                : "—"
            }
          />
          <DetailRow
            label="firstExecutableBar"
            value={
              report?.firstExecutableBar
                ? `index ${report.firstExecutableBar.index} · openAt ${isoOrDash(report.firstExecutableBar.openAt)}`
                : "—"
            }
          />
          <p className="muted">
            信号在 base bar 收盘时评估（bar_close），最早在下一根 base bar
            开盘执行（next_bar_open）；第一根信号 K 线不是第一笔成交。
          </p>
        </div>
      );
    }

    const entry = graph.byId.get(selection.id);
    const result = resultById.get(selection.id);
    if (entry === undefined) return null;
    const node = entry.node;
    const inputText =
      node.input.type === "field"
        ? `${node.input.seriesId}.close`
        : `← ${node.input.nodeId}`;
    return (
      <div data-testid="node-detail">
        <h3>Indicator · {node.id}</h3>
        <DetailRow label="kind / period" value={`${node.kind}(${node.period})`} />
        <DetailRow label="timeframe" value={entry.timeframe} />
        <DetailRow label="input" value={inputText} />
        <DetailRow label="root series" value={entry.rootSeriesId} />
        <DetailRow
          label="必需指标"
          value={graph.requiredIndicators.includes(node.id) ? "是（Strategy Gate）" : "否"}
        />
        <DetailRow
          label="决定性分支"
          value={layout.criticalIds.includes(node.id) ? "是（决定 strategyEffectiveAt）" : "否"}
        />
        <DetailRow label="status" value={result?.status ?? "—（未计算）"} />
        <DetailRow
          label="firstDefinedAt (UTC)"
          value={isoOrDash(result?.firstDefinedAt)}
        />
        <DetailRow
          label="firstUsableAt (UTC)"
          value={isoOrDash(result?.firstUsableAt)}
        />
        <DetailRow
          label="firstDefinedIndex"
          value={result?.firstDefinedIndex?.toString() ?? "—"}
        />
        <DetailRow label="usableIndex" value={result?.usableIndex?.toString() ?? "—"} />
        <DetailRow
          label="requiredHistoryBars"
          value={result?.requiredHistoryBars?.toString() ?? "—"}
        />
        <DetailRow label="stabilityPolicy" value={result?.stabilityPolicy ?? "—"} />
        <DetailRow
          label="上游链"
          value={
            ancestorsOf(graph.byId, node.id).length > 0
              ? `${entry.rootSeriesId} → ${ancestorsOf(graph.byId, node.id).join(" → ")} → ${node.id}`
              : `${entry.rootSeriesId} → ${node.id}`
          }
        />
      </div>
    );
  };

  return (
    <section
      className="card"
      data-testid="dependency-graph"
      data-node-count={layout.nodes.length}
      data-edge-count={layout.edges.length}
    >
      <div className="card-head">
        <h2>指标依赖图 Dependency graph</h2>
        <span className="muted" data-testid="graph-counts">
          节点 {layout.nodes.length} · 边 {layout.edges.length}
        </span>
      </div>
      <p className="muted">
        数据源 → 指标 → Strategy Gate。节点状态来自报告的 indicatorResults；紫色描边为决定
        strategyEffectiveAt 的必需指标。点击节点高亮上下游，再次点击取消。
      </p>
      <div className="graph-scroll">
        <svg
          className="graph-svg"
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          width={layout.width}
          height={layout.height}
          role="img"
          aria-label="Indicator dependency graph"
          onClick={(e) => {
            if (e.target === e.currentTarget) onSelect(null);
          }}
        >
          <defs>
            <marker
              id="wm-arrow"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" className="arrow-head" />
            </marker>
          </defs>
          {layout.edges.map((edge) => {
            const from = nodeByKey.get(edge.fromKey) as LayoutNode;
            const to = nodeByKey.get(edge.toKey) as LayoutNode;
            const hl =
              hasSelection &&
              isHighlighted(edge.fromKey) &&
              isHighlighted(edge.toKey);
            return (
              <path
                key={`${edge.fromKey}->${edge.toKey}`}
                d={edgePath(from, to)}
                className={edgeClass(edge)}
                markerEnd="url(#wm-arrow)"
                data-testid="graph-edge"
                data-from={edge.fromId}
                data-to={edge.toId}
                data-highlighted={hl ? "true" : "false"}
              />
            );
          })}
          {layout.nodes.map((node) => {
            const hl = isHighlighted(node.key);
            const selected =
              selection !== null &&
              selection.kind === node.kind &&
              selection.id === node.id;
            const cls = [
              "graph-node",
              node.statusClass,
              node.critical ? "critical" : "",
              hasSelection ? (hl ? "highlighted" : "dimmed") : "",
              selected ? "selected" : "",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <g
                key={node.key}
                className={cls}
                data-testid="graph-node"
                data-node-kind={node.kind}
                data-node-id={node.id}
                data-highlighted={hl ? "true" : "false"}
                data-critical={node.critical ? "true" : "false"}
                data-selected={selected ? "true" : "false"}
                role="button"
                tabIndex={0}
                aria-pressed={selected}
                aria-label={`${node.kind} ${node.id}`}
                onClick={() => selectNode(node)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    selectNode(node);
                  }
                }}
              >
                <title>{`${node.id} — ${node.line2} — ${node.line3}`}</title>
                <rect x={node.x} y={node.y} width={NODE_W} height={NODE_H} rx={8} />
                <text x={node.x + 10} y={node.y + 22} className="node-title">
                  {node.line1}
                </text>
                <text x={node.x + 10} y={node.y + 40} className="node-sub">
                  {node.line2}
                </text>
                <text x={node.x + 10} y={node.y + 57} className="node-status">
                  {node.line3}
                </text>
                {node.critical ? (
                  <text
                    x={node.x + NODE_W - 10}
                    y={node.y + 22}
                    className="node-badge"
                    textAnchor="end"
                  >
                    决定性
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
      </div>
      <div className="graph-detail">{renderDetail()}</div>
    </section>
  );
}
