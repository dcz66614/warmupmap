// WarmupMap application shell (P051-T008).
//
// Layout follows PROJECT_BOOK 4.2: a top project/data status bar, a
// left data & dependency configuration column (DataPanel), the
// central dependency graph (DependencyGraph) with the timeline slot
// below it, and a right report-summary column with the sample-loss
// map slot. The timeline and loss-map views themselves are T009's;
// this shell reserves their slots and fixes the props they will
// receive (see TimelineSlotProps / LossMapSlotProps below and the
// T008 handoff).
//
// Computation follows PROJECT_BOOK 4.3/9.1: every input change runs
// validateInput + analyzeWarmup in a single Dedicated Web Worker
// (src/worker/warmup.worker.ts) so the UI thread never blocks; the
// top bar shows progress and a cancel control while a run is in
// flight. Main-thread fallback: the identical pipeline
// (protocol.ts executeAnalysis) runs on the UI thread ONLY when no
// worker can run — the Worker constructor is unavailable or throws,
// the worker script fails to load, or the worker errors before
// answering. Every fallback result is labelled in the top bar and
// summary ("主线程回退"), never silently presented as worker output.
//
// State is plain React useState/useRef (no state library): the
// current WarmupInput is the single source of truth, and a report
// is only displayed while it belongs to that exact input object, so
// the graph and numbers can never show a stale input's results
// without a visible "computing" state. All times render as UTC
// ISO-8601 strings (isoFromMs); percentages are formatted only here
// in the display layer (PROJECT_BOOK 7.3). Nothing is persisted and
// no network request is made: imports live in memory, exports are
// user-triggered downloads of in-memory text.

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ValidationError,
  WarmupInput,
  WarmupReport,
} from "../core/types";
import { DEFAULT_PRESET_ID, getPreset } from "../fixtures/presets";
import { exportIndicatorResultsCsv } from "../io/csv";
import { exportReport, isoFromMs } from "../io/json";
import {
  executeAnalysis,
  type AnalyzeStage,
  type WorkerResponse,
} from "../worker/protocol";
import { DataPanel } from "./DataPanel";
import { DependencyGraph, type GraphSelection } from "./DependencyGraph";
import { Timeline } from "./Timeline";
import { LossMap } from "./LossMap";

// ---------------------------------------------------------------------------
// T009 slot contracts. T009 replaces the two placeholder components
// below with Timeline.tsx / LossMap.tsx receiving exactly these
// props (the handoff repeats this contract verbatim).
// ---------------------------------------------------------------------------

/** Props the T009 Timeline view will receive from this shell. */
export type TimelineSlotProps = {
  input: WarmupInput;
  report: WarmupReport | null;
  selectedNodeId: GraphSelection;
  onSelectNode: (selection: GraphSelection) => void;
  onLocateBar: (baseBarIndex: number) => void;
};

/** Props the T009 LossMap view will receive from this shell. */
export type LossMapSlotProps = {
  input: WarmupInput;
  report: WarmupReport | null;
  onLocateBar: (baseBarIndex: number) => void;
};

// ---------------------------------------------------------------------------
// Display formatting (display layer only; core values stay raw).
// ---------------------------------------------------------------------------

/** Thousands-grouped integer, locale-independent ("1,299"). */
function formatInt(n: number): string {
  const sign = n < 0 ? "-" : "";
  const digits = String(Math.abs(Math.trunc(n)));
  return sign + digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Warm-up loss rate as a two-decimal percentage ("38.43%"). */
function formatRate(rate: number): string {
  return `${(rate * 100).toFixed(2)}%`;
}

function isoOrDash(ms: number | null | undefined): string {
  return ms === null || ms === undefined ? "—" : isoFromMs(ms);
}

function downloadText(filename: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ---------------------------------------------------------------------------
// Worker management.
// ---------------------------------------------------------------------------

type WorkerMode = "worker" | "fallback";

type PendingRun = { requestId: number; input: WarmupInput };

export function App() {
  const [input, setInput] = useState<WarmupInput>(() => {
    const preset = getPreset(DEFAULT_PRESET_ID);
    if (preset === undefined) throw new Error("default preset WM-A missing");
    return preset.build();
  });
  const [presetId, setPresetId] = useState<string | null>(DEFAULT_PRESET_ID);
  const [sourceLabel, setSourceLabel] = useState<string>(
    () => getPreset(DEFAULT_PRESET_ID)?.name ?? DEFAULT_PRESET_ID,
  );
  const [analysis, setAnalysis] = useState<{
    input: WarmupInput;
    report: WarmupReport;
  } | null>(null);
  const [errors, setErrors] = useState<ValidationError[]>([]);
  const [computing, setComputing] = useState(false);
  const [computeStage, setComputeStage] = useState<AnalyzeStage | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const [workerMode, setWorkerMode] = useState<WorkerMode>("worker");
  const [workerNote, setWorkerNote] = useState("");
  const [selection, setSelection] = useState<GraphSelection>(null);
  const [locatedBar, setLocatedBar] = useState<number | null>(null);

  const workerRef = useRef<Worker | null>(null);
  const workerBrokenRef = useRef(false);
  const seqRef = useRef(0);
  const pendingRef = useRef<PendingRun | null>(null);
  const lastRunInputRef = useRef<WarmupInput | null>(null);

  // A report is displayed only while it belongs to the current
  // input object; a fresh input shows the computing state instead
  // of stale numbers.
  const report =
    analysis !== null && analysis.input === input ? analysis.report : null;

  const finishWithReport = useCallback((run: PendingRun, rep: WarmupReport) => {
    if (seqRef.current !== run.requestId) return;
    pendingRef.current = null;
    setAnalysis({ input: run.input, report: rep });
    setErrors([]);
    setComputing(false);
    setComputeStage(null);
  }, []);

  const finishWithErrors = useCallback(
    (run: PendingRun, errs: ValidationError[]) => {
      if (seqRef.current !== run.requestId) return;
      pendingRef.current = null;
      setErrors(errs);
      setComputing(false);
      setComputeStage(null);
    },
    [],
  );

  const runOnMainThread = useCallback(
    (run: PendingRun, reason: string) => {
      setWorkerMode("fallback");
      setWorkerNote(reason);
      // Defer so the computing state paints before the pipeline
      // starts. executeAnalysis is staged asynchronously
      // (validate -> yield -> analyze -> yield, FIX-T012-R N9), so
      // a Cancel click is serviced between stages: cancelRun bumps
      // seqRef, shouldCancel observes it at the next yield, and
      // the stale outcome is discarded.
      window.setTimeout(() => {
        if (seqRef.current !== run.requestId) return;
        void (async () => {
          try {
            const outcome = await executeAnalysis(
              run.input,
              (stage) => {
                if (seqRef.current === run.requestId) setComputeStage(stage);
              },
              () => seqRef.current !== run.requestId,
            );
            if (outcome.ok) finishWithReport(run, outcome.report);
            else finishWithErrors(run, outcome.errors);
          } catch (e) {
            finishWithErrors(run, [
              {
                code: "ANALYSIS_EXCEPTION",
                path: "",
                message: `analysis pipeline threw: ${e instanceof Error ? e.message : String(e)}`,
              },
            ]);
          }
        })();
      }, 0);
    },
    [finishWithErrors, finishWithReport],
  );

  const ensureWorker = useCallback((): Worker | null => {
    if (workerBrokenRef.current) return null;
    if (workerRef.current !== null) return workerRef.current;
    if (typeof Worker === "undefined") {
      workerBrokenRef.current = true;
      return null;
    }
    try {
      const worker = new Worker(
        new URL("../worker/warmup.worker.ts", import.meta.url),
        { type: "module" },
      );
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const msg = event.data;
        const pending = pendingRef.current;
        if (pending === null || msg.requestId !== pending.requestId) return;
        if (msg.type === "progress") {
          setComputeStage(msg.stage);
        } else if (msg.type === "result") {
          finishWithReport(pending, msg.report);
        } else {
          finishWithErrors(pending, msg.errors);
        }
      };
      worker.onerror = () => {
        workerBrokenRef.current = true;
        workerRef.current = null;
        const pending = pendingRef.current;
        if (pending !== null) {
          runOnMainThread(
            pending,
            "Worker 脚本加载或运行失败，已回退主线程计算",
          );
        } else {
          setWorkerMode("fallback");
          setWorkerNote("Worker 脚本加载或运行失败，已回退主线程计算");
        }
      };
      workerRef.current = worker;
      return worker;
    } catch {
      workerBrokenRef.current = true;
      return null;
    }
  }, [finishWithErrors, finishWithReport, runOnMainThread]);

  const runAnalysis = useCallback(
    (target: WarmupInput, force = false) => {
      if (!force && lastRunInputRef.current === target) return;
      lastRunInputRef.current = target;
      const requestId = seqRef.current + 1;
      seqRef.current = requestId;
      const run: PendingRun = { requestId, input: target };
      pendingRef.current = run;
      setComputing(true);
      setComputeStage(null);
      setCancelled(false);

      const worker = ensureWorker();
      if (worker === null) {
        runOnMainThread(run, "Dedicated Worker 不可用，已回退主线程计算");
        return;
      }
      try {
        worker.postMessage({ type: "analyze", requestId, input: target });
      } catch {
        workerBrokenRef.current = true;
        workerRef.current = null;
        runOnMainThread(run, "Worker 消息发送失败，已回退主线程计算");
      }
    },
    [ensureWorker, runOnMainThread],
  );

  // Every committed input change recomputes (PROJECT_BOOK 4.1/4.3);
  // the Compute button forces a re-run of the same input.
  useEffect(() => {
    runAnalysis(input);
  }, [input, runAnalysis]);

  useEffect(() => {
    return () => {
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, []);

  const cancelRun = () => {
    // Terminate is the only true cancel for a running worker task;
    // the next run lazily creates a fresh worker. The previous
    // report (if any) stays visible and the cancellation is labelled.
    seqRef.current += 1;
    pendingRef.current = null;
    lastRunInputRef.current = null;
    workerRef.current?.terminate();
    workerRef.current = null;
    setComputing(false);
    setComputeStage(null);
    setCancelled(true);
  };

  const loadPreset = (id: string) => {
    const preset = getPreset(id);
    if (preset === undefined) return;
    setInput(preset.build());
    setPresetId(id);
    setSourceLabel(preset.name);
    setErrors([]);
    setSelection(null);
    setLocatedBar(null);
  };

  const loadInput = (next: WarmupInput, label: string) => {
    setInput(next);
    setPresetId(null);
    setSourceLabel(label);
    setErrors([]);
    setSelection(null);
    setLocatedBar(null);
  };

  const reset = () => loadPreset(DEFAULT_PRESET_ID);

  const exportReportJson = () => {
    if (report === null) return;
    downloadText(
      "warmupmap-report.json",
      exportReport(report),
      "application/json",
    );
  };

  const exportMetricsCsv = () => {
    if (report === null) return;
    downloadText(
      "warmupmap-indicators.csv",
      exportIndicatorResultsCsv(report),
      "text/csv",
    );
  };

  const baseSeries = input.series.find((s) => s.id === input.baseSeriesId);
  const validationLabel =
    errors.length > 0
      ? `校验失败 ${errors.length} 项`
      : computing
        ? "计算中"
        : report !== null
          ? "校验通过"
          : "—";

  const renderLocatedBar = () => {
    if (locatedBar === null || baseSeries === undefined) return null;
    const bar = baseSeries.bars[locatedBar];
    if (bar === undefined) return null;
    let relation = "尚无报告，无法分类";
    if (report !== null) {
      if (report.firstSignalBar === null) {
        relation = "无信号 bar：该 bar 无法生成信号";
      } else if (locatedBar < report.firstSignalBar.index) {
        relation = "预热损失区（warm-up lost）";
      } else if (locatedBar === report.firstSignalBar.index) {
        relation = "第一根信号 bar（收盘评估，非成交）";
      } else if (
        report.firstExecutableBar === null ||
        locatedBar < report.firstExecutableBar.index
      ) {
        relation = "可生成信号，等待 next-bar-open 执行";
      } else if (locatedBar === report.firstExecutableBar.index) {
        relation = "第一根可执行 bar（开盘执行）";
      } else {
        relation = "可执行区";
      }
    }
    const inWindow =
      bar.openAt >= input.evaluation.start && bar.openAt < input.evaluation.end;
    return (
      <div className="located-bar" data-testid="located-bar">
        <strong>
          base bar #{locatedBar}
        </strong>{" "}
        · openAt {isoFromMs(bar.openAt)} · closeAt {isoFromMs(bar.closeAt)} ·
        availableAt {isoFromMs(bar.availableAt)} · close {bar.close} (UTC) ·{" "}
        {inWindow ? "评估窗口内" : "评估窗口外"} · {relation}
      </div>
    );
  };

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-title">
          <h1>预热窗 WarmupMap</h1>
          <p className="muted">
            多时间框架指标依赖、有效起点与回测样本损失分析
          </p>
        </div>
        <div className="topbar-status">
          <span className="chip" data-testid="case-name">
            {sourceLabel}
          </span>
          <span
            className={`chip ${errors.length > 0 ? "chip-error" : "chip-ok"}`}
            data-testid="validation-status"
          >
            {validationLabel}
          </span>
          <span className="chip" data-testid="base-timeframe">
            base {baseSeries ? `${baseSeries.id} · ${baseSeries.timeframe}` : input.baseSeriesId}
          </span>
          <span className="chip" data-testid="evaluation-window">
            评估窗口 [{isoFromMs(input.evaluation.start)},{" "}
            {isoFromMs(input.evaluation.end)}) UTC
          </span>
          <span
            className={`chip ${workerMode === "fallback" ? "chip-warn" : "chip-ok"}`}
            data-testid="worker-mode"
          >
            {workerMode === "worker"
              ? "Dedicated Worker"
              : `主线程回退（fallback）${workerNote ? `：${workerNote}` : ""}`}
          </span>
        </div>
        <div className="topbar-actions">
          <button
            type="button"
            className="btn btn-primary"
            data-testid="compute-button"
            onClick={() => runAnalysis(input, true)}
          >
            计算预热地图 Compute
          </button>
          {computing ? (
            <button
              type="button"
              className="btn"
              data-testid="cancel-button"
              onClick={cancelRun}
            >
              取消 Cancel
            </button>
          ) : null}
          <button type="button" className="btn" onClick={reset}>
            重置 Reset
          </button>
        </div>
      </header>

      {computing ? (
        <div className="compute-banner" data-testid="computing-banner" role="status">
          计算中{computeStage ? `（${computeStage === "validating" ? "校验输入" : "分析预热"}）` : ""}
          {workerMode === "worker"
            ? "…界面保持可操作，计算在 Worker 中执行。"
            : "…主线程回退计算中：界面可能短暂忙碌，取消将在当前阶段结束后生效。"}
        </div>
      ) : null}
      {cancelled && !computing ? (
        <div className="compute-banner" data-testid="cancelled-banner" role="status">
          上次计算已取消；显示的是此前报告（如有）。点“计算预热地图”重新运行。
        </div>
      ) : null}

      <main className="layout">
        <div className="col-left">
          <DataPanel
            input={input}
            report={report}
            presetId={presetId}
            sourceLabel={sourceLabel}
            errors={errors}
            onLoadPreset={loadPreset}
            onLoadInput={loadInput}
            onErrors={setErrors}
            onReset={reset}
            onExportReport={exportReportJson}
            onExportMetricsCsv={exportMetricsCsv}
          />
        </div>

        <div className="col-center">
          <DependencyGraph
            input={input}
            report={report}
            selection={selection}
            onSelect={setSelection}
          />
          <Timeline
            input={input}
            report={report}
            selectedNodeId={selection}
            onSelectNode={setSelection}
            onLocateBar={setLocatedBar}
          />
          {renderLocatedBar()}
        </div>

        <div className="col-right">
          <section className="card" data-testid="report-summary">
            <h2>报告摘要 Report summary</h2>
            {report === null ? (
              <p className="muted" data-testid="summary-empty">
                {errors.length > 0
                  ? "校验失败，无报告。修正左侧错误后重新计算。"
                  : "计算中…"}
              </p>
            ) : (
              <>
                <div className="summary-status">
                  <span
                    className={`chip ${report.status === "READY" ? "chip-ok" : "chip-warn"}`}
                    data-testid="summary-status"
                  >
                    {report.status}
                  </span>
                  <span className="muted">
                    {workerMode === "worker" ? "Worker 计算" : "主线程回退计算"}
                  </span>
                </div>
                <div className="summary-grid">
                  <div className="summary-cell">
                    <span className="summary-label">预热损失 bars</span>
                    <span className="summary-value" data-testid="summary-lost-bars">
                      {formatInt(report.warmupLostBars)}
                    </span>
                  </div>
                  <div className="summary-cell">
                    <span className="summary-label">评估总 bars</span>
                    <span className="summary-value" data-testid="summary-total-bars">
                      {formatInt(report.totalEvaluationBars)}
                    </span>
                  </div>
                  <div className="summary-cell">
                    <span className="summary-label">损失占比</span>
                    <span className="summary-value" data-testid="summary-lost-rate">
                      {formatRate(report.warmupLostRate)}
                    </span>
                  </div>
                  <div className="summary-cell">
                    <span className="summary-label">可信号 bars</span>
                    <span className="summary-value" data-testid="summary-signal-eligible">
                      {formatInt(report.signalEligibleBars)}
                    </span>
                  </div>
                  <div className="summary-cell">
                    <span className="summary-label">可执行 bars</span>
                    <span className="summary-value" data-testid="summary-executable">
                      {formatInt(report.executableBars)}
                    </span>
                  </div>
                  <div className="summary-cell">
                    <span className="summary-label">执行延迟 bars</span>
                    <span className="summary-value" data-testid="summary-exec-lag">
                      {report.executionLagBars === null
                        ? "—"
                        : formatInt(report.executionLagBars)}
                    </span>
                  </div>
                </div>
                <div className="detail-row">
                  <span className="detail-label">strategyEffectiveAt (UTC)</span>
                  <span className="detail-value" data-testid="summary-effective-at">
                    {isoOrDash(report.strategyEffectiveAt)}
                  </span>
                </div>
                <div className="detail-row">
                  <span className="detail-label">firstSignalBar</span>
                  <span className="detail-value" data-testid="summary-signal-bar">
                    {report.firstSignalBar
                      ? `index ${report.firstSignalBar.index} · closeAt ${isoOrDash(report.firstSignalBar.closeAt)}`
                      : "—"}
                  </span>
                </div>
                <div className="detail-row">
                  <span className="detail-label">firstExecutableBar</span>
                  <span className="detail-value" data-testid="summary-exec-bar">
                    {report.firstExecutableBar
                      ? `index ${report.firstExecutableBar.index} · openAt ${isoOrDash(report.firstExecutableBar.openAt)}`
                      : "—"}
                  </span>
                </div>
                <p className="muted">
                  执行约定：信号在 base bar 收盘时评估（bar_close），最早在下一根 base
                  bar 开盘执行（next_bar_open）。第一根信号 K 线不是第一笔成交；正常执行延迟不计入预热损失。
                </p>
                <div className="detail-row">
                  <span className="detail-label">inputDigest</span>
                  <span className="detail-value mono">
                    {report.inputDigest.slice(0, 16)}…
                  </span>
                </div>

                <h3>逐指标结果 Indicators</h3>
                <ul className="plain-list" data-testid="indicator-results">
                  {report.indicatorResults.map((r) => (
                    <li key={r.id} data-testid="indicator-result">
                      <strong>{r.id}</strong> {r.kind}({r.period}) · {r.timeframe} ·{" "}
                      {r.status} · firstUsableAt {isoOrDash(r.firstUsableAt)}
                    </li>
                  ))}
                </ul>

                <h3>警告 Warnings</h3>
                {report.warnings.length === 0 ? (
                  <p className="muted" data-testid="warnings-empty">
                    无警告。
                  </p>
                ) : (
                  <ul className="warning-list" data-testid="warnings-list">
                    {report.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                )}
              </>
            )}
            {errors.length > 0 ? (
              <>
                <h3>错误 Errors</h3>
                <ul className="error-list" data-testid="summary-errors">
                  {errors.map((e, i) => (
                    <li key={i}>
                      <code>{e.code}</code> <code>{e.path || "(root)"}</code> —{" "}
                      {e.message}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </section>

          <LossMap input={input} report={report} onLocateBar={setLocatedBar} />
        </div>
      </main>

      <footer className="footer muted">
        WarmupMap 1.0.0 · 本地优先、离线运行；样本损失只表示因预热无法生成信号的
        base bars，不表示收益损失。不构成投资建议。
      </footer>
    </div>
  );
}
