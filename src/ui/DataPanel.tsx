// Data & dependency configuration panel (P051-T008).
//
// Left column of PROJECT_BOOK 4.2: synthetic-case picker, JSON / CSV
// import, series cards, indicator list with a light editor, the
// Strategy Gate card, evaluation-window editor, and report export.
// Everything here edits *input state only* — computation happens in
// the worker (App.tsx) and this panel never calculates indicator
// values. Edits are applied by rebuilding the raw exchange shape
// and running the single validateInput boundary, so an invalid edit
// (period 0, minHistoryBars below the formula requirement, an empty
// required set, a backwards evaluation window, ...) is rejected
// with the same field-path errors as a bad import file, and the
// previous valid input stays in place.
//
// Import rules (PROJECT_BOOK 4.3, 7.1, 10): files are read in the
// browser and processed in memory only — nothing is uploaded,
// persisted, or sent anywhere. JSON goes through parseInputJson
// (no column/timezone guessing). CSV is one file per series; the
// user supplies each seriesId and timeframe explicitly (the file
// name only pre-fills an editable seriesId field) and the
// indicator/strategy/evaluation declarations as JSON text, then
// buildInputFromCsv assembles and validates the whole document.
// The indicator editor covers the full PROJECT_BOOK 4.1 step 4
// surface (FIX-T012-R N7): create indicators (kind, input — a
// series close field or a same-chain upstream indicator — and
// period), delete them, and change kind/input/period/
// minHistoryBars/required membership of existing ones. Every edit
// is a draft until "应用编辑" rebuilds the raw document and runs
// the single validateInput boundary; series structure changes
// still arrive via JSON/CSV import.

import { useEffect, useState } from "react";
import type {
  IndicatorKind,
  RawWarmupInput,
  ValidationError,
  WarmupInput,
  WarmupReport,
} from "../core/types";
import { importTextSizeError, LIMITS, validateInput } from "../core/validate";
import { PRESETS } from "../fixtures/presets";
import { buildInputFromCsv } from "../io/csv";
import { inputToRaw, isoFromMs, parseInputJson } from "../io/json";

export type DataPanelProps = {
  input: WarmupInput;
  report: WarmupReport | null;
  presetId: string | null;
  sourceLabel: string;
  errors: ValidationError[];
  onLoadPreset: (id: string) => void;
  onLoadInput: (input: WarmupInput, label: string) => void;
  onErrors: (errors: ValidationError[]) => void;
  onReset: () => void;
  onExportReport: () => void;
  onExportMetricsCsv: () => void;
};

type IndicatorDraft = {
  /** Stable React/draft key (existing id, or `new-<seq>`). */
  key: string;
  id: string;
  isNew: boolean;
  kind: IndicatorKind;
  inputType: "field" | "indicator";
  seriesId: string;
  nodeId: string;
  period: string;
  minHistoryBars: string;
  required: boolean;
};

const INDICATOR_KINDS: readonly IndicatorKind[] = ["SMA", "EMA", "RSI_WILDER"];

type CsvDraft = {
  key: number;
  fileName: string;
  text: string;
  seriesId: string;
  timeframe: string;
  isBase: boolean;
};

function draftsFromInput(input: WarmupInput): IndicatorDraft[] {
  const required = new Set(input.strategy.requiredIndicators);
  return input.indicators.map((n) => ({
    key: n.id,
    id: n.id,
    isNew: false,
    kind: n.kind,
    inputType: n.input.type,
    seriesId: n.input.type === "field" ? n.input.seriesId : input.baseSeriesId,
    nodeId: n.input.type === "indicator" ? n.input.nodeId : "",
    period: String(n.period),
    minHistoryBars: n.minHistoryBars === undefined ? "" : String(n.minHistoryBars),
    required: required.has(n.id),
  }));
}

/** Timeframe a draft derives from its (draft) input chain; "—" when unresolvable. */
function draftTimeframe(
  draft: IndicatorDraft,
  drafts: readonly IndicatorDraft[],
  seriesTimeframe: ReadonlyMap<string, string>,
): string {
  const seen = new Set<string>();
  let cur: IndicatorDraft | undefined = draft;
  while (cur !== undefined) {
    if (seen.has(cur.key)) return "—";
    seen.add(cur.key);
    if (cur.inputType === "field") return seriesTimeframe.get(cur.seriesId) ?? "—";
    cur = drafts.find((d) => d.id === cur?.nodeId);
  }
  return "—";
}

/** Draft ids downstream of `draftId` (choosing one as input would cycle). */
function descendantDraftIds(
  draftId: string,
  drafts: readonly IndicatorDraft[],
): Set<string> {
  const out = new Set<string>();
  const queue = [draftId];
  while (queue.length > 0) {
    const cur = queue.pop() as string;
    for (const d of drafts) {
      if (d.inputType === "indicator" && d.nodeId === cur && !out.has(d.id)) {
        out.add(d.id);
        queue.push(d.id);
      }
    }
  }
  return out;
}

export type CsvDeclarations = {
  evaluation: RawWarmupInput["evaluation"];
  indicators: RawWarmupInput["indicators"];
  strategy: RawWarmupInput["strategy"];
};

export type CsvDeclarationsResult =
  | { ok: true; value: CsvDeclarations }
  | { ok: false; errors: ValidationError[] };

/**
 * Parse the CSV declaration textarea (FIX-T012-R N13): the 128 MiB
 * import-text guard runs BEFORE JSON.parse, exactly like the file
 * paths, and every failure is a structured { code, path, message }
 * error. `limitBytes` exists for tests; production uses the
 * shared importTextSizeError guard.
 */
export function parseCsvDeclarations(
  text: string,
  limitBytes?: number,
): CsvDeclarationsResult {
  const sizeError =
    limitBytes === undefined
      ? importTextSizeError(text)
      : (() => {
          const bytes = new TextEncoder().encode(text).length;
          return bytes > limitBytes
            ? {
                code: "INPUT_TOO_LARGE",
                path: "",
                message:
                  `input text is ${bytes} bytes, exceeding the ${limitBytes}-byte ` +
                  `import limit; the text was rejected before parsing`,
              }
            : null;
        })();
  if (sizeError !== null) return { ok: false, errors: [sizeError] };
  let decl: unknown;
  try {
    // Strip a leading UTF-8 BOM like parseInputJson (R3-P3-6).
    decl = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (e) {
    return {
      ok: false,
      errors: [
        {
          code: "INVALID_JSON",
          path: "csvDeclarations",
          message: `declarations are not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
        },
      ],
    };
  }
  const d = decl as Partial<RawWarmupInput> | null;
  if (
    d === null ||
    typeof d !== "object" ||
    d.evaluation === undefined ||
    !Array.isArray(d.indicators) ||
    d.strategy === undefined
  ) {
    return {
      ok: false,
      errors: [
        {
          code: "INVALID_DECLARATIONS",
          path: "csvDeclarations",
          message:
            "declarations must be a JSON object with evaluation, indicators and strategy (warmupmap.spec/1 shapes)",
        },
      ],
    };
  }
  return {
    ok: true,
    value: {
      evaluation: d.evaluation,
      indicators: d.indicators,
      strategy: d.strategy,
    },
  };
}

function declarationsText(input: WarmupInput): string {
  const raw = inputToRaw(input);
  return JSON.stringify(
    {
      evaluation: raw.evaluation,
      indicators: raw.indicators,
      strategy: raw.strategy,
    },
    null,
    2,
  );
}

function fileError(fileName: string, e: unknown): ValidationError {
  return {
    code: "FILE_READ_ERROR",
    path: fileName,
    message: `could not read file "${fileName}": ${e instanceof Error ? e.message : String(e)}`,
  };
}

export function DataPanel({
  input,
  report,
  presetId,
  sourceLabel,
  errors,
  onLoadPreset,
  onLoadInput,
  onErrors,
  onReset,
  onExportReport,
  onExportMetricsCsv,
}: DataPanelProps) {
  const [pasteText, setPasteText] = useState("");
  const [csvDrafts, setCsvDrafts] = useState<CsvDraft[]>([]);
  const [declarations, setDeclarations] = useState(() => declarationsText(input));
  const [indicatorDrafts, setIndicatorDrafts] = useState<IndicatorDraft[]>(() =>
    draftsFromInput(input),
  );
  const [evalStart, setEvalStart] = useState(() => isoFromMs(input.evaluation.start));
  const [evalEnd, setEvalEnd] = useState(() => isoFromMs(input.evaluation.end));

  // Drafts always mirror the committed input: loading a preset or an
  // import re-seeds the editor, and a successful edit commit does
  // the same, so drafts can never silently diverge from the input
  // the worker analyzed.
  useEffect(() => {
    setIndicatorDrafts(draftsFromInput(input));
    setEvalStart(isoFromMs(input.evaluation.start));
    setEvalEnd(isoFromMs(input.evaluation.end));
    setDeclarations(declarationsText(input));
  }, [input]);

  const currentPreset = PRESETS.find((p) => p.id === presetId);

  const loadJsonText = (text: string, label: string) => {
    const result = parseInputJson(text);
    if (result.ok && result.input !== undefined) {
      onLoadInput(result.input, label);
    } else {
      onErrors(result.errors);
    }
  };

  // Import size precheck (FIX-T012-5): reject oversized files by
  // their byte size before reading them into memory; the io entry
  // points enforce the same cap on the text itself.
  const fileTooLarge = (file: File): ValidationError | null =>
    file.size > LIMITS.maxImportTextBytes
      ? {
          code: "INPUT_TOO_LARGE",
          path: "",
          message:
            `file "${file.name}" is ${file.size} bytes, exceeding the ` +
            `${LIMITS.maxImportTextBytes}-byte (128 MiB) import limit; ` +
            `the file was rejected before reading`,
        }
      : null;

  const onJsonFile = async (file: File | undefined) => {
    if (file === undefined) return;
    const sizeError = fileTooLarge(file);
    if (sizeError !== null) {
      onErrors([sizeError]);
      return;
    }
    try {
      loadJsonText(await file.text(), `JSON 导入 · ${file.name}`);
    } catch (e) {
      onErrors([fileError(file.name, e)]);
    }
  };

  const onCsvFiles = async (files: FileList | null) => {
    if (files === null || files.length === 0) return;
    const drafts: CsvDraft[] = [];
    const readErrors: ValidationError[] = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i] as File;
      const sizeError = fileTooLarge(file);
      if (sizeError !== null) {
        readErrors.push(sizeError);
        continue;
      }
      try {
        const text = await file.text();
        drafts.push({
          key: i,
          fileName: file.name,
          text,
          // Editable pre-fill only; the user confirms the id and
          // must type the timeframe — nothing is inferred from
          // file content (PROJECT_BOOK 7.1).
          seriesId: file.name.replace(/\.[^.]*$/, ""),
          timeframe: "",
          isBase: i === 0,
        });
      } catch (e) {
        readErrors.push(fileError(file.name, e));
      }
    }
    if (readErrors.length > 0) {
      onErrors(readErrors);
      return;
    }
    setCsvDrafts(drafts);
    onErrors([]);
  };

  const buildFromCsv = () => {
    if (csvDrafts.length === 0) {
      onErrors([
        {
          code: "CSV_NO_FILES",
          path: "csv",
          message: "choose at least one CSV file before building an input",
        },
      ]);
      return;
    }
    const base = csvDrafts.find((d) => d.isBase);
    if (base === undefined) {
      onErrors([
        {
          code: "CSV_NO_BASE",
          path: "csv",
          message: "mark exactly one CSV series as the base (execution) series",
        },
      ]);
      return;
    }
    const parsed = parseCsvDeclarations(declarations);
    if (!parsed.ok) {
      onErrors(parsed.errors);
      return;
    }
    const d = parsed.value;
    const result = buildInputFromCsv({
      series: csvDrafts.map((draft) => ({
        text: draft.text,
        seriesId: draft.seriesId,
        timeframe: draft.timeframe,
      })),
      baseSeriesId: base.seriesId,
      evaluation: d.evaluation,
      indicators: d.indicators,
      strategy: d.strategy,
    });
    if (result.ok && result.input !== undefined) {
      onLoadInput(result.input, `CSV 导入 · ${csvDrafts.length} 个序列`);
    } else {
      onErrors(result.errors);
    }
  };

  const applyEdits = () => {
    const raw = inputToRaw(input);
    // Drafts are the full indicator list (FIX-T012-R N7): creates,
    // deletions, kind/input changes all flow through here and the
    // single validateInput boundary judges the result.
    raw.indicators = indicatorDrafts.map((draft) => ({
      id: draft.id,
      kind: draft.kind,
      input:
        draft.inputType === "field"
          ? { seriesId: draft.seriesId, field: "close" as const }
          : { nodeId: draft.nodeId },
      period: Number(draft.period),
      ...(draft.minHistoryBars.trim() === ""
        ? {}
        : { minHistoryBars: Number(draft.minHistoryBars) }),
    }));
    raw.strategy = {
      ...raw.strategy,
      requiredIndicators: indicatorDrafts.filter((d) => d.required).map((d) => d.id),
    };
    raw.evaluation = { start: evalStart, end: evalEnd };
    const result = validateInput(raw);
    if (result.ok && result.input !== undefined) {
      onLoadInput(result.input, `${sourceLabel} · 已编辑`);
    } else {
      onErrors(result.errors);
    }
  };

  const updateDraft = (key: string, patch: Partial<IndicatorDraft>) => {
    setIndicatorDrafts((prev) =>
      prev.map((d) => (d.key === key ? { ...d, ...patch } : d)),
    );
  };

  const [newDraftSeq, setNewDraftSeq] = useState(0);
  const addIndicatorDraft = () => {
    const seq = newDraftSeq + 1;
    setNewDraftSeq(seq);
    const taken = new Set([
      ...indicatorDrafts.map((d) => d.id),
      ...input.series.map((s) => s.id),
    ]);
    let id = `indicator-${seq}`;
    let bump = seq;
    while (taken.has(id)) {
      bump += 1;
      id = `indicator-${bump}`;
    }
    setIndicatorDrafts((prev) => [
      ...prev,
      {
        key: `new-${seq}`,
        id,
        isNew: true,
        kind: "SMA",
        inputType: "field",
        seriesId: input.baseSeriesId,
        nodeId: "",
        period: "10",
        minHistoryBars: "",
        required: false,
      },
    ]);
  };

  const deleteDraft = (key: string) => {
    setIndicatorDrafts((prev) => prev.filter((d) => d.key !== key));
  };

  const updateCsvDraft = (key: number, patch: Partial<CsvDraft>) => {
    setCsvDrafts((prev) =>
      prev.map((d) => {
        if (patch.isBase === true) {
          return { ...d, isBase: d.key === key };
        }
        return d.key === key ? { ...d, ...patch } : d;
      }),
    );
  };

  return (
    <div className="panel-stack">
      {errors.length > 0 ? (
        <section className="card card-error" data-testid="validation-errors">
          <h2>校验错误 Validation errors（{errors.length}）</h2>
          <p className="muted">
            导入或编辑未通过校验，当前输入保持不变。每条错误给出字段路径与原因；不会自动猜测列名或时间单位。
          </p>
          <ul className="error-list">
            {errors.map((e, i) => (
              <li key={i} data-testid="validation-error">
                <code>{e.code}</code> <code>{e.path || "(root)"}</code> — {e.message}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="card">
        <h2>合成案例 Synthetic cases</h2>
        <label className="field">
          <span>载入合成案例（WM-A…WM-F）</span>
          <select
            data-testid="preset-select"
            value={presetId ?? ""}
            onChange={(e) => onLoadPreset(e.target.value)}
          >
            {presetId === null ? (
              <option value="" disabled>
                自定义导入（custom import）
              </option>
            ) : null}
            {PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        {currentPreset !== undefined ? (
          <p className="muted" data-testid="preset-description">
            {currentPreset.description}
          </p>
        ) : (
          <p className="muted">当前输入来自导入：{sourceLabel}</p>
        )}
        <div className="btn-row">
          <button type="button" className="btn" onClick={onReset} data-testid="reset-button">
            重置 Reset（WM-A）
          </button>
        </div>
        <p className="muted">
          数据只在当前页面内存中处理；刷新页面不保证保留导入数据。不上传、不遥测。
        </p>
      </section>

      <section className="card">
        <h2>导入 JSON Import JSON</h2>
        <label className="field">
          <span>warmupmap.spec/1 JSON 文件</span>
          <input
            type="file"
            accept=".json,application/json"
            data-testid="json-file-input"
            onChange={(e) => void onJsonFile(e.target.files?.[0])}
          />
        </label>
        <label className="field">
          <span>或粘贴 JSON 文本</span>
          <textarea
            data-testid="json-paste"
            rows={5}
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder='{"schema":"warmupmap.spec/1", …}'
          />
        </label>
        <div className="btn-row">
          <button
            type="button"
            className="btn"
            data-testid="json-paste-load"
            onClick={() => loadJsonText(pasteText, "JSON 粘贴导入")}
          >
            载入粘贴的 JSON
          </button>
        </div>
      </section>

      <section className="card">
        <h2>导入 CSV Import CSV</h2>
        <p className="muted">
          每个周期一个 CSV 文件（列：open_at, close_at, available_at,
          close）。为每个文件指定 seriesId 与 timeframe，并标记 base
          序列；指标/策略/评估窗口声明使用下方 JSON（warmupmap.spec/1 形状）。
        </p>
        <label className="field">
          <span>CSV 文件（可多选）</span>
          <input
            type="file"
            accept=".csv,text/csv"
            multiple
            data-testid="csv-file-input"
            onChange={(e) => void onCsvFiles(e.target.files)}
          />
        </label>
        {csvDrafts.map((draft) => (
          <div className="csv-row" key={draft.key} data-testid="csv-series-row">
            <div className="csv-file-name">{draft.fileName}</div>
            <label className="field">
              <span>seriesId</span>
              <input
                type="text"
                value={draft.seriesId}
                data-testid="csv-series-id"
                onChange={(e) => updateCsvDraft(draft.key, { seriesId: e.target.value })}
              />
            </label>
            <label className="field">
              <span>timeframe</span>
              <input
                type="text"
                value={draft.timeframe}
                placeholder="例如 30m / 1D"
                data-testid="csv-timeframe"
                onChange={(e) => updateCsvDraft(draft.key, { timeframe: e.target.value })}
              />
            </label>
            <label className="check-field">
              <input
                type="radio"
                name="csv-base"
                checked={draft.isBase}
                data-testid="csv-is-base"
                onChange={() => updateCsvDraft(draft.key, { isBase: true })}
              />
              base 序列
            </label>
          </div>
        ))}
        <label className="field">
          <span>声明 JSON（evaluation / indicators / strategy）</span>
          <textarea
            data-testid="csv-declarations"
            rows={8}
            value={declarations}
            onChange={(e) => setDeclarations(e.target.value)}
          />
        </label>
        <div className="btn-row">
          <button
            type="button"
            className="btn"
            onClick={() => setDeclarations(declarationsText(input))}
          >
            从当前输入重置声明
          </button>
          <button
            type="button"
            className="btn btn-primary"
            data-testid="csv-build"
            onClick={buildFromCsv}
          >
            由 CSV 构建输入
          </button>
        </div>
      </section>

      <section className="card">
        <h2>数据与依赖配置 Data &amp; dependencies</h2>
        {input.series.map((s) => {
          const first = s.bars[0];
          const last = s.bars[s.bars.length - 1];
          return (
            <div className="series-card" key={s.id} data-testid="series-card">
              <div className="series-head">
                <strong>{s.id}</strong>
                <span className="chip">{s.timeframe}</span>
                {s.id === input.baseSeriesId ? (
                  <span className="chip chip-base">BASE</span>
                ) : (
                  <span className="chip">informative</span>
                )}
              </div>
              <div className="muted">
                {s.bars.length} bars · {first ? isoFromMs(first.openAt) : "—"} →{" "}
                {last ? isoFromMs(last.closeAt) : "—"} (UTC)
              </div>
            </div>
          );
        })}

        <h3>指标节点 Indicators</h3>
        <p className="muted">
          可新建指标、删除指标，并修改类型（kind）、输入（序列 close 字段或同链上游指标）、
          period / minHistoryBars / 必需成员；点“应用编辑”后经统一校验，校验通过即重新计算。
          minHistoryBars 留空表示仅按公式首次定义（FORMULA_ONLY）。
        </p>
        {indicatorDrafts.map((draft) => {
          const seriesTimeframe = new Map(input.series.map((s) => [s.id, s.timeframe]));
          const descendants = descendantDraftIds(draft.id, indicatorDrafts);
          const inputValue =
            draft.inputType === "field" ? `field:${draft.seriesId}` : `node:${draft.nodeId}`;
          const nodeOptions = indicatorDrafts.filter(
            (d) => d.key !== draft.key && !descendants.has(d.id),
          );
          // R3-P3-4: when the draft input points at a deleted (or
          // otherwise unlisted) draft, the select would silently
          // display its first option while the draft value stays
          // the missing id. Render a disabled placeholder carrying
          // the real value so display and state agree; applying the
          // edit still reports MISSING_REFERENCE readably.
          const inputMissing =
            !input.series.some((s) => `field:${s.id}` === inputValue) &&
            !nodeOptions.some((d) => `node:${d.id}` === inputValue);
          return (
            <div className="indicator-row" key={draft.key} data-testid="indicator-row">
              <div className="indicator-head">
                {draft.isNew ? (
                  <label className="field field-inline">
                    <span>id</span>
                    <input
                      type="text"
                      value={draft.id}
                      data-testid="new-indicator-id"
                      onChange={(e) => updateDraft(draft.key, { id: e.target.value })}
                    />
                  </label>
                ) : (
                  <strong>{draft.id}</strong>
                )}
                <span className="muted">
                  {draft.kind} · {draftTimeframe(draft, indicatorDrafts, seriesTimeframe)} ·
                  input{" "}
                  {draft.inputType === "field"
                    ? `${draft.seriesId}.close`
                    : `← ${draft.nodeId}`}
                </span>
                <button
                  type="button"
                  className="btn btn-danger"
                  data-testid="indicator-delete"
                  onClick={() => deleteDraft(draft.key)}
                >
                  删除 Delete
                </button>
              </div>
              <div className="indicator-fields">
                <label className="field field-inline">
                  <span>kind</span>
                  <select
                    value={draft.kind}
                    data-testid="indicator-kind"
                    onChange={(e) =>
                      updateDraft(draft.key, { kind: e.target.value as IndicatorKind })
                    }
                  >
                    {INDICATOR_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {k}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field field-inline">
                  <span>input</span>
                  <select
                    value={inputValue}
                    data-testid="indicator-input"
                    onChange={(e) => {
                      const v = e.target.value;
                      if (v.startsWith("field:")) {
                        updateDraft(draft.key, {
                          inputType: "field",
                          seriesId: v.slice("field:".length),
                        });
                      } else {
                        updateDraft(draft.key, {
                          inputType: "indicator",
                          nodeId: v.slice("node:".length),
                        });
                      }
                    }}
                  >
                    {inputMissing ? (
                      <option value={inputValue} disabled>
                        {draft.inputType === "indicator"
                          ? `← ${draft.nodeId}（不存在/已删除）`
                          : `${draft.seriesId}.close（不存在）`}
                      </option>
                    ) : null}
                    {input.series.map((s) => (
                      <option key={`field:${s.id}`} value={`field:${s.id}`}>
                        {s.id}.close · {s.timeframe}
                      </option>
                    ))}
                    {nodeOptions.map((d) => (
                      // Keyed by the unique draft key, not the id:
                      // two drafts may transiently share an id
                      // (R3-P3-4 duplicate React key).
                      <option key={`node:${d.key}`} value={`node:${d.id}`}>
                        ← {d.id} · {draftTimeframe(d, indicatorDrafts, seriesTimeframe)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field field-inline">
                  <span>period</span>
                  <input
                    type="number"
                    min={1}
                    value={draft.period}
                    data-testid="indicator-period"
                    onChange={(e) => updateDraft(draft.key, { period: e.target.value })}
                  />
                </label>
                <label className="field field-inline">
                  <span>minHistoryBars</span>
                  <input
                    type="number"
                    min={1}
                    value={draft.minHistoryBars}
                    placeholder="公式要求"
                    data-testid="indicator-min-history"
                    onChange={(e) =>
                      updateDraft(draft.key, { minHistoryBars: e.target.value })
                    }
                  />
                </label>
                <label className="check-field">
                  <input
                    type="checkbox"
                    checked={draft.required}
                    data-testid="indicator-required"
                    onChange={(e) => updateDraft(draft.key, { required: e.target.checked })}
                  />
                  必需（Gate）
                </label>
              </div>
            </div>
          );
        })}
        <div className="btn-row">
          <button
            type="button"
            className="btn"
            data-testid="add-indicator"
            onClick={addIndicatorDraft}
          >
            新建指标 Add indicator
          </button>
        </div>

        <h3>评估窗口 Evaluation window [start, end)</h3>
        <label className="field">
          <span>start（UTC ISO-8601，带时区）</span>
          <input
            type="text"
            value={evalStart}
            data-testid="evaluation-start"
            onChange={(e) => setEvalStart(e.target.value)}
          />
        </label>
        <label className="field">
          <span>end（UTC ISO-8601，带时区）</span>
          <input
            type="text"
            value={evalEnd}
            data-testid="evaluation-end"
            onChange={(e) => setEvalEnd(e.target.value)}
          />
        </label>
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            data-testid="apply-edits"
            onClick={applyEdits}
          >
            应用编辑 Apply edits
          </button>
        </div>

        <h3>Strategy Gate</h3>
        <div className="gate-card" data-testid="strategy-gate-card">
          <div className="muted">
            AND：全部必需指标可用后才可生成信号。signalTiming=bar_close，
            executionTiming=next_bar_open（下一根 bar 开盘执行）。
          </div>
          <ul className="plain-list">
            {input.strategy.requiredIndicators.map((id) => (
              <li key={id}>{id}</li>
            ))}
          </ul>
        </div>
      </section>

      <section className="card">
        <h2>导出 Export</h2>
        <p className="muted">
          导出由用户主动触发，内容只包含当前输入与计算结果（warmupmap.report/1）。
        </p>
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            data-testid="export-report"
            disabled={report === null}
            onClick={onExportReport}
          >
            导出报告 JSON
          </button>
          <button
            type="button"
            className="btn"
            data-testid="export-metrics-csv"
            disabled={report === null}
            onClick={onExportMetricsCsv}
          >
            导出指标 CSV
          </button>
        </div>
        {report === null ? <p className="muted">尚无报告可导出（计算中或校验失败）。</p> : null}
      </section>
    </div>
  );
}
