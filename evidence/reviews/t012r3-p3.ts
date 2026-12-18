// T012-R3 P3-batch verification probe.
// R3-P3-6 BOM JSON (+ CSV declarations BOM), R3-P3-4 editor select
// fixes (source-level assertions; the select logic is component-local),
// R3-P3-3 fda>fua Timeline annotation (buildTimelineLayout + source),
// R3-P3-5 time-format strictness vs INPUT_CONTRACT documentation,
// R3-P3-1 DD numeric note + R3-P3-2/P3-7 registrations (doc presence),
// plus analyzeWarmup huge-period throw reproduction (R4 finding).
// Usage: npx vite-node evidence/reviews/t012r3-p3.ts
import { readFileSync } from "node:fs";
import { analyzeWarmup } from "../../src/core/analyze";
import type { WarmupInput } from "../../src/core/types";
import { parseInputJson } from "../../src/io/json";
import { parseCsvDeclarations } from "../../src/ui/DataPanel";
import { buildTimelineLayout } from "../../src/ui/Timeline";

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) pass++; else { fail++; failures.push(`${name} ${detail}`); }
}
const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

const rawDoc = {
  schema: "warmupmap.spec/1",
  baseSeriesId: "base",
  evaluation: { start: "2026-01-05T09:30:00Z", end: "2026-01-05T10:30:00Z" },
  series: [{
    id: "base", timeframe: "1m",
    bars: [
      { openAt: "2026-01-05T09:30:00Z", closeAt: "2026-01-05T09:31:00Z", availableAt: "2026-01-05T09:31:00Z", close: 100 },
      { openAt: "2026-01-05T09:31:00Z", closeAt: "2026-01-05T09:32:00Z", close: 101 },
      { openAt: "2026-01-05T09:32:00Z", closeAt: "2026-01-05T09:33:00Z", close: 102 },
    ],
  }],
  indicators: [{ id: "s", kind: "SMA", period: 2, input: { seriesId: "base", field: "close" } }],
  strategy: { requiredIndicators: ["s"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
};
const plainText = JSON.stringify(rawDoc);

// --- R3-P3-6 BOM JSON ---
{
  const plain = parseInputJson(plainText);
  check("BOM: plain parses", plain.ok === true);
  const bom = parseInputJson(`\uFEFF${plainText}`);
  check("BOM: BOM-prefixed parses", bom.ok === true, JSON.stringify(bom.errors));
  check("BOM: BOM input deep-equals plain", JSON.stringify(bom.input) === JSON.stringify(plain.input));
  const bomSpace = parseInputJson(`\uFEFF  ${plainText}`);
  check("BOM: BOM+whitespace parses", bomSpace.ok === true);
  const doubleBom = parseInputJson(`\uFEFF\uFEFF${plainText}`);
  check("BOM: double BOM structured INVALID_JSON", doubleBom.ok === false && doubleBom.errors.some((e) => e.code === "INVALID_JSON"), JSON.stringify(doubleBom.errors));
  const decl = JSON.stringify([{ id: "base", timeframe: "1m" }]);
  const declPlain = parseCsvDeclarations(decl);
  const declBom = parseCsvDeclarations(`\uFEFF${decl}`);
  check("BOM: CSV declarations BOM parses like plain", declBom.ok === declPlain.ok && JSON.stringify(declBom) === JSON.stringify(declPlain), `plain=${JSON.stringify(declPlain)} bom=${JSON.stringify(declBom)}`);
}

// --- R3-P3-5 time-format strictness vs documentation ---
{
  const withTime = (t: string) => {
    const doc = structuredClone(rawDoc);
    (doc.series[0]!.bars[0] as { openAt: string }).openAt = t;
    return parseInputJson(JSON.stringify(doc));
  };
  const codes = (r: ReturnType<typeof parseInputJson>) => r.errors.map((e) => e.code).join(",");
  check("time: 3 fractional digits accepted", withTime("2026-01-05T09:30:00.123Z").ok === true, codes(withTime("2026-01-05T09:30:00.123Z")));
  const f4 = withTime("2026-01-05T09:30:00.1234Z");
  check("time: 4 fractional digits INVALID_TIME", f4.ok === false && f4.errors.some((e) => e.code === "INVALID_TIME"), codes(f4));
  const f1 = withTime("2026-01-05T09:30:00.1Z");
  check("time: 1 fractional digit accepted", f1.ok === true, codes(f1));
  // offset +14:59 largest accepted spelling (doc); keep UTC ordering valid by shifting evaluation too
  const withOffset = (off: string) => {
    const doc = structuredClone(rawDoc);
    doc.evaluation = { start: `2026-01-05T09:30:00${off}`, end: `2026-01-05T10:30:00${off}` };
    doc.series[0]!.bars = doc.series[0]!.bars.map((b, i) => ({
      openAt: `2026-01-05T09:3${i}:00${off}`, closeAt: `2026-01-05T09:3${i + 1}:00${off}`, close: 100 + i,
    }));
    return parseInputJson(JSON.stringify(doc));
  };
  check("time: offset +14:59 accepted (doc bound)", withOffset("+14:59").ok === true, codes(withOffset("+14:59")));
  check("time: offset +14:00 accepted", withOffset("+14:00").ok === true, codes(withOffset("+14:00")));
  const o15 = withOffset("+15:00");
  check("time: offset +15:00 INVALID_TIME", o15.ok === false && o15.errors.some((e) => e.code === "INVALID_TIME"), codes(o15));
  const o1460 = withOffset("+14:60");
  check("time: offset +14:60 INVALID_TIME", o1460.ok === false && o1460.errors.some((e) => e.code === "INVALID_TIME"), codes(o1460));
  const contract = read("docs/INPUT_CONTRACT.md");
  check("doc: fractional/offset strictness documented", contract.includes("1–3 digits") && contract.includes("+14:59") && contract.includes("+15:00"));
  check("doc: DD numeric note documented", contract.includes("Numeric note: SMA window independence bound") && contract.includes("1.4e-17"));
  check("doc: working-set budget documented", contract.includes("Working-set budget") && contract.includes("WORKING_SET_TOO_LARGE") && contract.includes("256 MiB"));
  check("doc: BOM documented", contract.includes("byte-order mark"));
  const known = read("docs/KNOWN_LIMITATIONS.md");
  check("doc: extended years registered (P3-2)", known.includes("Extended-year") && known.includes("YEAR_OUT_OF_RANGE"));
  check("doc: programmatic rebuild registered (P3-7)", known.includes("O(n · period)") || known.includes("O(n"));
  check("doc: working-set rejection registered", known.includes("WORKING_SET_TOO_LARGE"));
}

// --- R3-P3-3 fda>fua Timeline annotation ---
{
  const T0 = Date.UTC(2026, 0, 5, 9, 30);
  const bars = Array.from({ length: 20 }, (_, i) => {
    const openAt = T0 + i * 60_000; const closeAt = openAt + 60_000;
    return { openAt, closeAt, availableAt: closeAt + (i === 0 ? 10 * 86_400_000 : 0), close: 100 + i };
  });
  const input: WarmupInput = {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: bars[0]!.openAt, end: bars[19]!.closeAt },
    series: [{ id: "base", timeframe: "1m", bars }],
    indicators: [{ id: "s", kind: "SMA", period: 5, input: { type: "field", seriesId: "base", field: "close" }, minHistoryBars: 12 }],
    strategy: { requiredIndicators: ["s"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
  const report = analyzeWarmup(input);
  const layout = buildTimelineLayout(input, report);
  const row = layout.rows[0] as { definedAfterUsable: boolean; hasStabilityGap: boolean };
  check("timeline: definedAfterUsable true for late-bar0 case", row.definedAfterUsable === true && row.hasStabilityGap === false, JSON.stringify(row));
  // normal case: no annotation flag
  const bars2 = bars.map((b) => ({ ...b, availableAt: b.closeAt }));
  const input2: WarmupInput = { ...input, series: [{ id: "base", timeframe: "1m", bars: bars2 }] };
  const layout2 = buildTimelineLayout(input2, analyzeWarmup(input2));
  const row2 = layout2.rows[0] as { definedAfterUsable: boolean };
  check("timeline: definedAfterUsable false for monotonic case", row2.definedAfterUsable === false);
  const timelineSrc = read("src/ui/Timeline.tsx");
  check("timeline: annotation rendered with testid", timelineSrc.includes("timeline-defined-after-usable-note") && timelineSrc.includes("ADR-002"));
  check("timeline: defined tooltip states window-maximum basis", timelineSrc.includes("消费窗口内 availableAt 最大值"));
}

// --- R3-P3-4 editor select fixes (source assertions) ---
{
  const src = read("src/ui/DataPanel.tsx");
  check("editor: node options keyed by draft.key", src.includes("key={`node:${d.key}`}"));
  check("editor: no id-keyed node option remains", !src.includes("key={`node:${d.id}`}"));
  check("editor: missing-input placeholder option", src.includes("inputMissing") && src.includes("不存在/已删除") && src.includes("disabled"));
  check("editor: placeholder carries real draft value", src.includes("<option value={inputValue} disabled>"));
  check("editor: CSV declarations BOM strip", src.includes("0xfeff"));
}

// --- analyzeWarmup huge-period throw (R4 finding reproduction) ---
{
  const T0 = Date.UTC(2026, 0, 5, 9, 30);
  const bars = Array.from({ length: 5 }, (_, i) => {
    const openAt = T0 + i * 60_000; const closeAt = openAt + 60_000;
    return { openAt, closeAt, availableAt: closeAt, close: 100 + i };
  });
  const input: WarmupInput = {
    schema: "warmupmap.spec/1", baseSeriesId: "base",
    evaluation: { start: bars[0]!.openAt, end: bars[4]!.closeAt },
    series: [{ id: "base", timeframe: "1m", bars }],
    indicators: [{ id: "s", kind: "SMA", period: 4294967296, input: { type: "field", seriesId: "base", field: "close" } }],
    strategy: { requiredIndicators: ["s"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
  let threw = "";
  try { analyzeWarmup(input); } catch (e) { threw = e instanceof Error ? `${e.name}: ${e.message}` : String(e); }
  check("FINDING analyzeWarmup period>=2^32 throws RangeError (not structured)", threw.startsWith("RangeError"), `threw=${threw}`);
  const okInput: WarmupInput = { ...input, indicators: [{ ...input.indicators[0]!, period: 4294967295 }] };
  const rep = analyzeWarmup(okInput);
  check("analyzeWarmup period 2^32-1 structured INSUFFICIENT", rep.status === "INSUFFICIENT_HISTORY", rep.status);
}

console.log(`t012r3-p3: pass=${pass} fail=${fail}`);
for (const f of failures.slice(0, 20)) console.log("FAIL:", f);
process.exit(fail === 0 ? 0 : 1);
