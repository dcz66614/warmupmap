// P051 FIX-T015 targeted re-confirmation probes (coordinator's own
// reproduction pass; Codex sol unavailable this round — workspace
// out of credits, two probes). Authorized defensive
// responsible-disclosure review, read-only local analysis,
// synthetic data only. Run from the repo root:
//   npx vite-node evidence/reviews/codex-reconfirm-probes.ts
import { createHash } from "node:crypto";
import { computeIndicator } from "../../src/core/indicators";
import { analyzeWarmup } from "../../src/core/analyze";
import { validateInput } from "../../src/core/validate";
import {
  Sha256,
  canonicalInputJson,
  computeInputDigest,
  sha256Hex,
} from "../../src/core/report";
import { executeAnalysis } from "../../src/worker/protocol";
import { exportReport, isoFromMs, IsoOutOfRangeError } from "../../src/io/json";
import { getPreset } from "../../src/fixtures/presets";
import { oracleEMA, oracleRSI } from "../../tests/oracle/oracle";
import type { WarmupInput } from "../../src/core/types";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) pass += 1;
  else fail += 1;
  console.log(`${cond ? "PASS" : "FAIL"} ${name} ${detail}`);
}
function info(name: string, detail: string): void {
  console.log(`INFO ${name} ${detail}`);
}

const RSI2 = { kind: "RSI_WILDER", period: 2 } as const;
const RSI5 = { kind: "RSI_WILDER", period: 5 } as const;
const RSI1 = { kind: "RSI_WILDER", period: 1 } as const;
const MIN = Number.MIN_VALUE;

// ---------- 1. F2 RSI rescaling ----------
{
  const closes = [100, 101, ...new Array<number>(1099).fill(101)];
  const r = computeIndicator(RSI2, closes);
  check("F2a RSI(2) idx1075=100", r[1075] === 100, `got ${r[1075]}`);
  check("F2a RSI(2) idx1076=100 (was 50)", r[1076] === 100, `got ${r[1076]}`);
  check("F2a RSI(2) last=100", r[r.length - 1] === 100, `got ${r[r.length - 1]}`);
}
{
  // Seed changes +2,-1,+2,-1,+2 -> avgGain 6/5, avgLoss 2/5 -> RSI 75.
  const head = [100, 102, 101, 103, 102, 104];
  const closes = [...head, ...new Array<number>(6000).fill(104)];
  const r = computeIndicator(RSI5, closes);
  check("F2b RSI(5) idx3306=75 (was 74.987739)", Math.abs((r[3306] as number) - 75) < 1e-9, `got ${r[3306]}`);
  check("F2b RSI(5) last=75 (was 50)", Math.abs((r[r.length - 1] as number) - 75) < 1e-9, `got ${r[r.length - 1]}`);
}
{
  const closes = [100, 101, ...new Array<number>(100_000).fill(101)];
  const r = computeIndicator(RSI2, closes);
  let all100 = true;
  for (let i = 2; i < r.length; i += 1) if (r[i] !== 100) all100 = false;
  check("F2c 100k flat tail RSI(2) constant 100", all100);
  const head = [100, 102, 101, 103, 102, 104];
  const closes5 = [...head, ...new Array<number>(100_000).fill(104)];
  const r5 = computeIndicator(RSI5, closes5);
  let maxDev = 0;
  for (let i = 5; i < r5.length; i += 1) {
    const v = r5[i] as number;
    maxDev = Math.max(maxDev, Math.abs(v - 75));
  }
  check("F2c 100k flat tail RSI(5) maxDev<1e-9", maxDev < 1e-9, `maxDev=${maxDev}`);
}
{
  const r = computeIndicator(RSI2, [0, MIN, MIN]);
  check("F2d subnormal seed RSI(2)=100 (was 50)", r[2] === 100, `got ${JSON.stringify(r)}`);
  const rLoss = computeIndicator(RSI2, [MIN, 0, 0]);
  check("F2d subnormal seed loss side RSI(2)=0", rLoss[2] === 0, `got ${JSON.stringify(rLoss)}`);
  // Changes +3MIN, -MIN -> ratio 3 -> 75. Old code: 3MIN/2->2MIN, MIN/2->0 -> 100.
  const rMix = computeIndicator(RSI2, [0, 3 * MIN, 2 * MIN]);
  check("F2d subnormal mixed seed RSI(2)=75", Math.abs((rMix[2] as number) - 75) < 1e-9, `got ${rMix[2]}`);
  // Seed with a long subnormal-scale flat tail after ratio-3 seed.
  const closes = [0, 3 * MIN, 2 * MIN, ...new Array<number>(5000).fill(2 * MIN)];
  const rTail = computeIndicator(RSI2, closes);
  check("F2d subnormal seed + 5k tail stays 75", Math.abs((rTail[rTail.length - 1] as number) - 75) < 1e-9, `got ${rTail[rTail.length - 1]}`);
}
{
  // Scale-down side: ratio-3 seed, 20k flat (scaleExp grows), a
  // moderate loss, 20k flat; then a huge gain, 20k flat. Compare
  // every point against the exact-rational Oracle.
  const head = [100, 102, 101, 103, 102, 104];
  const closes = [
    ...head,
    ...new Array<number>(20_000).fill(104),
    103, // moderate loss after long flat tail
    ...new Array<number>(20_000).fill(103),
    1e12, // huge gain: forces scale-down of stored averages
    ...new Array<number>(20_000).fill(1e12),
    1e12 - 5e11, // huge loss
    ...new Array<number>(20_000).fill(1e12 - 5e11),
  ];
  const prod = computeIndicator(RSI5, closes);
  const orc = oracleRSI(closes, 5);
  let maxErr = 0;
  let nullMismatch = 0;
  for (let i = 0; i < closes.length; i += 1) {
    const p = prod[i];
    const o = orc[i];
    if (p === null || o === null) {
      if (p !== o) nullMismatch += 1;
      continue;
    }
    maxErr = Math.max(maxErr, Math.abs(p - o));
  }
  check("F2e scale-down path vs exact Oracle maxErr<1e-9", maxErr < 1e-9 && nullMismatch === 0, `maxErr=${maxErr} nullMismatch=${nullMismatch}`);
  info("F2e checkpoints", `afterLoss=${prod[20006]} afterHugeGain=${prod[40007]} last=${prod[prod.length - 1]} oracleLast=${orc[orc.length - 1]}`);
}
{
  const r = computeIndicator(RSI1, [100, 101, 101, 99, 99, 100]);
  check("F2f RSI(1) sequence", JSON.stringify(r) === JSON.stringify([null, 100, 50, 0, 50, 100]), `got ${JSON.stringify(r)}`);
  // RSI(1) with subnormal changes and a long flat tail.
  const closes = [0, MIN, MIN, 0, ...new Array<number>(3000).fill(0), MIN];
  const r1 = computeIndicator(RSI1, closes);
  check("F2f RSI(1) subnormal + tail", r1[1] === 100 && r1[2] === 50 && r1[3] === 0 && r1[r1.length - 1] === 100, `got ${r1[1]},${r1[2]},${r1[3]},${r1[r1.length - 1]}`);
}
{
  // Production vs exact-rational Oracle error bound on scale-jump data.
  const closes: number[] = [];
  let v = 1e-280;
  for (let i = 0; i < 4000; i += 1) {
    if (i % 500 === 499) v *= 1e60; // scale jumps up
    if (i % 977 === 976) v *= 1e-90; // and down
    closes.push(v * (1 + ((i * 37) % 11) * 0.001));
  }
  closes.push(...new Array<number>(5000).fill(closes[closes.length - 1] as number));
  for (const period of [2, 5, 14]) {
    const prod = computeIndicator({ kind: "RSI_WILDER", period }, closes);
    const orc = oracleRSI(closes, period);
    let maxErr = 0;
    for (let i = 0; i < closes.length; i += 1) {
      const p = prod[i];
      const o = orc[i];
      if (p !== null && o !== null) maxErr = Math.max(maxErr, Math.abs(p - o));
    }
    check(`F2g RSI(${period}) scale-jump vs Oracle maxErr<1e-9`, maxErr < 1e-9, `maxErr=${maxErr}`);
  }
  // Mixed extreme seed: +1e-300 then -1e15 (RSI ~0), and mirror.
  const rA = computeIndicator(RSI2, [0, 1e-300, 1e-300 - 1e15]);
  const oA = oracleRSI([0, 1e-300, 1e-300 - 1e15], 2);
  check("F2g extreme mixed seed A", Math.abs((rA[2] as number) - (oA[2] as number)) < 1e-9, `prod=${rA[2]} oracle=${oA[2]}`);
  const rB = computeIndicator(RSI2, [0, 1e15, 1e15 - 1e-300]);
  const oB = oracleRSI([0, 1e15, 1e15 - 1e-300], 2);
  check("F2g extreme mixed seed B", Math.abs((rB[2] as number) - (oB[2] as number)) < 1e-9, `prod=${rB[2]} oracle=${oB[2]}`);
  // RSI(1000) subnormal-scale seed vs Oracle.
  const closes1000: number[] = [0];
  for (let i = 1; i <= 1500; i += 1) closes1000.push(i % 2 === 1 ? MIN : 0);
  const p1000 = computeIndicator({ kind: "RSI_WILDER", period: 1000 }, closes1000);
  const o1000 = oracleRSI(closes1000, 1000);
  let e1000 = 0;
  for (let i = 0; i < closes1000.length; i += 1) {
    const p = p1000[i];
    const o = o1000[i];
    if (p !== null && o !== null) e1000 = Math.max(e1000, Math.abs(p - o));
  }
  check("F2g RSI(1000) subnormal seed vs Oracle", e1000 < 1e-9, `maxErr=${e1000} seedVal=${p1000[1000]}`);
}
{
  // Finiteness interaction: programmatic overflow regime stays total.
  const r = computeIndicator(RSI2, [1e308, -1e308, 1e308, -1e308, 1e308]);
  const allOk = r.every((x) => x === null || Number.isFinite(x));
  check("F2h RSI overflow regime total (no NaN/Inf out)", allOk, `got ${JSON.stringify(r)}`);
  const e = computeIndicator({ kind: "EMA", period: 2 }, [1.7e308, 1.7e308, -1.7e308]);
  info("F2h EMA stable-form extreme", `got ${JSON.stringify(e)} (two-product form would give ~-5.67e307 at idx2)`);
  const eOk = e.every((x) => x === null || Number.isFinite(x));
  check("F2h EMA overflow regime total", eOk);
  const eMin = computeIndicator({ kind: "EMA", period: 3 }, [MIN, MIN, MIN, MIN, MIN]);
  check("N1 EMA(3) MIN constant preserved", JSON.stringify(eMin) === JSON.stringify([null, null, MIN, MIN, MIN]), `got ${JSON.stringify(eMin)}`);
  const eOrc = oracleEMA([MIN, MIN, MIN, MIN, MIN], 3);
  check("N1 Oracle EMA MIN agrees", JSON.stringify(eOrc) === JSON.stringify(eMin));
}

// ---------- 2. F3 streaming digest ----------
{
  const wmA = (getPreset("WM-A") as NonNullable<ReturnType<typeof getPreset>>).build();
  const d = computeInputDigest(wmA);
  check("F3a WM-A digest pinned 30bf02a8…", d === "30bf02a84973110737135dfba7598cf1c3f18490e23d9d57e73f99c67294c6fe", `got ${d}`);
  check("F3a streaming == sha256Hex(canonical)", d === sha256Hex(canonicalInputJson(wmA)));
  check("F3a canonical digest == node:crypto", d === createHash("sha256").update(canonicalInputJson(wmA), "utf8").digest("hex"));
}
{
  // SHA-256 block/padding boundaries vs node:crypto, incl. chunked updates.
  const cryptoHex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  let ok = true;
  const bad: string[] = [];
  for (const len of [0, 1, 54, 55, 56, 57, 63, 64, 65, 118, 119, 120, 127, 128, 129, 1000, 65536]) {
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) bytes[i] = (i * 31 + len) % 251;
    const oneShot = new Sha256();
    oneShot.update(bytes);
    if (oneShot.digestHex() !== cryptoHex(bytes)) { ok = false; bad.push(`len${len}-oneshot`); }
    for (const chunk of [1, 7, 63, 64, 65]) {
      const s = new Sha256();
      for (let off = 0; off < len; off += chunk) s.update(bytes.subarray(off, Math.min(len, off + chunk)));
      if (s.digestHex() !== cryptoHex(bytes)) { ok = false; bad.push(`len${len}-chunk${chunk}`); }
    }
  }
  check("F3b Sha256 boundaries 55/56/64 + chunking == crypto", ok, bad.join(","));
}
{
  // Streaming UTF-8 boundaries: multibyte + surrogate pairs straddling
  // the 8 KiB scratch, lone surrogates, pair at string end.
  const cases: Array<[string, string]> = [
    ["ascii-8191+3byte", "a".repeat(8191) + "中" + "b".repeat(100)],
    ["ascii-8190+3byte", "a".repeat(8190) + "中" + "b".repeat(100)],
    ["ascii-8192+3byte", "a".repeat(8192) + "中" + "b".repeat(100)],
    ["pair-at-8191", "a".repeat(8191) + "\u{1D11E}" + "b".repeat(100)],
    ["pair-at-8192", "a".repeat(8192) + "\u{1D11E}" + "b".repeat(100)],
    ["pair-only", "\u{1D11E}".repeat(5000)],
    ["lone-high-end", "abc" + "\uD800"],
    ["lone-low", "abc" + "\uDC00" + "def"],
    ["lone-high-mid", "abc" + "\uD800" + "def"],
    ["mixed-cjk-emoji", "指标📈".repeat(3000)],
    ["escapes", "\u0001\u001f\"\\".repeat(4000)],
    ["empty", ""],
  ];
  let ok = true;
  const bad: string[] = [];
  for (const [name, s] of cases) {
    const mine = sha256Hex(s);
    const ref = createHash("sha256").update(s, "utf8").digest("hex");
    if (mine !== ref) { ok = false; bad.push(name); }
  }
  check("F3c UTF-8 streaming boundaries == crypto", ok, bad.join(","));
  // Digest of an input whose labels carry pairs/CJK at cap length:
  // streaming must equal crypto over the materialized canonical form.
  const wmA = (getPreset("WM-A") as NonNullable<ReturnType<typeof getPreset>>).build();
  const uni: WarmupInput = JSON.parse(JSON.stringify(wmA)) as WarmupInput;
  (uni.series[0] as { timeframe: string }).timeframe = "指标📈".repeat(10); // 50 UTF-16 units
  const dStream = computeInputDigest(uni);
  const dRef = createHash("sha256").update(canonicalInputJson(uni), "utf8").digest("hex");
  check("F3c unicode-label input digest == crypto(canonical)", dStream === dRef, `${dStream} vs ${dRef}`);
}

// ---------- 3. Label caps ----------
const T0 = Date.UTC(2026, 0, 1);
function baseRaw(): Record<string, unknown> {
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: "2026-01-01T00:00:00Z", end: "2026-01-02T00:00:00Z" },
    series: [
      {
        id: "base",
        timeframe: "1h",
        bars: [0, 1, 2].map((i) => ({
          openAt: new Date(T0 + i * 3_600_000).toISOString(),
          closeAt: new Date(T0 + (i + 1) * 3_600_000).toISOString(),
          availableAt: new Date(T0 + (i + 1) * 3_600_000).toISOString(),
          close: 100 + i,
        })),
      },
    ],
    indicators: [
      { id: "sma1", kind: "SMA", period: 1, input: { type: "field", seriesId: "base", field: "close" } },
    ],
    strategy: { requiredIndicators: ["sma1"], signalTiming: "bar_close", executionTiming: "next_bar_open" },
  };
}
function codes(raw: Record<string, unknown>): string[] {
  const r = validateInput(raw);
  return r.ok ? [] : r.errors.map((e) => `${e.code}@${e.path}`);
}
function hasLabel(raw: Record<string, unknown>, path?: string): boolean {
  return codes(raw).some((c) => c.startsWith("LABEL_TOO_LONG") && (path === undefined || c.endsWith(`@${path}`)));
}
{
  check("L0 base raw valid", validateInput(baseRaw()).ok, codes(baseRaw()).join(","));
  // series.id 128 ok / 129 LABEL_TOO_LONG (baseSeriesId follows).
  {
    const raw = baseRaw();
    const id128 = "s".repeat(128);
    (raw.series as Array<Record<string, unknown>>)[0]!.id = id128;
    raw.baseSeriesId = id128;
    ((raw.indicators as Array<Record<string, unknown>>)[0]!.input as Record<string, unknown>).seriesId = id128;
    check("L1 series.id=128 valid", validateInput(raw).ok, codes(raw).join(","));
    const raw2 = baseRaw();
    const id129 = "s".repeat(129);
    (raw2.series as Array<Record<string, unknown>>)[0]!.id = id129;
    raw2.baseSeriesId = id129;
    check("L1 series.id=129 LABEL_TOO_LONG", hasLabel(raw2, "series[0].id"), codes(raw2).join(","));
  }
  // series.timeframe 64/65.
  {
    const raw = baseRaw();
    (raw.series as Array<Record<string, unknown>>)[0]!.timeframe = "t".repeat(64);
    check("L2 series.timeframe=64 valid", validateInput(raw).ok, codes(raw).join(","));
    const raw2 = baseRaw();
    (raw2.series as Array<Record<string, unknown>>)[0]!.timeframe = "t".repeat(65);
    check("L2 series.timeframe=65 LABEL_TOO_LONG", hasLabel(raw2, "series[0].timeframe"), codes(raw2).join(","));
  }
  // indicator id 128/129.
  {
    const raw = baseRaw();
    const id128 = "i".repeat(128);
    (raw.indicators as Array<Record<string, unknown>>)[0]!.id = id128;
    (raw.strategy as Record<string, unknown>).requiredIndicators = [id128];
    check("L3 indicator.id=128 valid", validateInput(raw).ok, codes(raw).join(","));
    const raw2 = baseRaw();
    (raw2.indicators as Array<Record<string, unknown>>)[0]!.id = "i".repeat(129);
    check("L3 indicator.id=129 LABEL_TOO_LONG", hasLabel(raw2, "indicators[0].id"), codes(raw2).join(","));
  }
  // indicator timeframe 64/65 (declared equal to series timeframe at cap).
  {
    const raw = baseRaw();
    const tf64 = "t".repeat(64);
    (raw.series as Array<Record<string, unknown>>)[0]!.timeframe = tf64;
    (raw.indicators as Array<Record<string, unknown>>)[0]!.timeframe = tf64;
    check("L4 indicator.timeframe=64 valid", validateInput(raw).ok, codes(raw).join(","));
    const raw2 = baseRaw();
    (raw2.indicators as Array<Record<string, unknown>>)[0]!.timeframe = "t".repeat(65);
    check("L4 indicator.timeframe=65 LABEL_TOO_LONG", hasLabel(raw2, "indicators[0].timeframe"), codes(raw2).join(","));
  }
  // Reference-field bypass attempts.
  {
    const raw = baseRaw();
    raw.baseSeriesId = "x".repeat(129);
    check("L5 baseSeriesId=129 LABEL_TOO_LONG (no bypass)", hasLabel(raw, "baseSeriesId"), codes(raw).join(","));
    const raw2 = baseRaw();
    ((raw2.indicators as Array<Record<string, unknown>>)[0]!.input as Record<string, unknown>).seriesId = "x".repeat(129);
    check("L5 input.seriesId=129 LABEL_TOO_LONG (no bypass)", hasLabel(raw2, "indicators[0].input.seriesId"), codes(raw2).join(","));
    const raw3 = baseRaw();
    (raw3.indicators as Array<Record<string, unknown>>)[0]!.input = { type: "indicator", nodeId: "x".repeat(129) };
    check("L5 input.nodeId=129 LABEL_TOO_LONG (no bypass)", hasLabel(raw3, "indicators[0].input.nodeId"), codes(raw3).join(","));
    const raw4 = baseRaw();
    (raw4.strategy as Record<string, unknown>).requiredIndicators = ["x".repeat(129)];
    check("L5 requiredIndicators[0]=129 LABEL_TOO_LONG (no bypass)", hasLabel(raw4, "strategy.requiredIndicators[0]"), codes(raw4).join(","));
  }
  // 256-cap label fields.
  {
    const raw = baseRaw();
    raw.schema = "x".repeat(257);
    check("L6 schema=257 LABEL_TOO_LONG", hasLabel(raw, "schema"), codes(raw).join(","));
    const raw2 = baseRaw();
    (raw2.indicators as Array<Record<string, unknown>>)[0]!.kind = "x".repeat(257);
    check("L6 kind=257 LABEL_TOO_LONG", hasLabel(raw2, "indicators[0].kind"), codes(raw2).join(","));
    const raw3 = baseRaw();
    ((raw3.indicators as Array<Record<string, unknown>>)[0]!.input as Record<string, unknown>).field = "x".repeat(257);
    check("L6 input.field=257 LABEL_TOO_LONG", hasLabel(raw3, "indicators[0].input.field"), codes(raw3).join(","));
    const raw4 = baseRaw();
    ((raw4.indicators as Array<Record<string, unknown>>)[0]!.input as Record<string, unknown>).type = "x".repeat(257);
    check("L6 input.type=257 LABEL_TOO_LONG", hasLabel(raw4, "indicators[0].input.type"), codes(raw4).join(","));
    const raw5 = baseRaw();
    (raw5.strategy as Record<string, unknown>).signalTiming = "x".repeat(257);
    check("L6 signalTiming=257 LABEL_TOO_LONG", hasLabel(raw5, "strategy.signalTiming"), codes(raw5).join(","));
    const raw6 = baseRaw();
    (raw6.strategy as Record<string, unknown>).executionTiming = "x".repeat(257);
    check("L6 executionTiming=257 LABEL_TOO_LONG", hasLabel(raw6, "strategy.executionTiming"), codes(raw6).join(","));
  }
  // 200 nodes at caps: validate + analyze + export.
  {
    const raw = baseRaw();
    const tf64 = "t".repeat(64);
    (raw.series as Array<Record<string, unknown>>)[0]!.timeframe = tf64;
    const inds: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 200; i += 1) {
      inds.push({
        id: `n${i}`.padEnd(128, "x"),
        kind: "SMA",
        period: 1,
        input: { type: "field", seriesId: "base", field: "close" },
      });
    }
    raw.indicators = inds;
    (raw.strategy as Record<string, unknown>).requiredIndicators = [inds[0]!.id];
    const v = validateInput(raw);
    check("L7 200 nodes at caps validate", v.ok, v.ok ? "" : v.errors.map((e) => e.code).join(","));
    if (v.ok) {
      const report = analyzeWarmup(v.input);
      let exported = "";
      let threw = "";
      try {
        exported = exportReport(report);
      } catch (e) {
        threw = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      }
      check("L7 exportReport no throw at caps", threw === "", threw);
      const parsed = threw === "" ? (JSON.parse(exported) as { indicatorResults: unknown[] }) : null;
      check("L7 export parses with 200 rows", parsed !== null && parsed.indicatorResults.length === 200, `len=${exported.length}`);
    }
  }
}

// ---------- 5. F6 programmatic timestamps ----------
await (async () => {
  const wmA = (getPreset("WM-A") as NonNullable<ReturnType<typeof getPreset>>).build();
  const clone = (): WarmupInput => JSON.parse(JSON.stringify(wmA)) as WarmupInput;
  const cases: Array<[string, (i: WarmupInput) => void, string]> = [
    ["eval.start=9e15", (i) => { i.evaluation.start = 9_000_000_000_000_000; }, "YEAR_OUT_OF_RANGE"],
    ["eval.end=-9e15", (i) => { i.evaluation.end = -9_000_000_000_000_000; }, "YEAR_OUT_OF_RANGE"],
    ["bar openAt=NaN", (i) => { (i.series[0]!.bars[0] as { openAt: number }).openAt = Number.NaN; }, "INVALID_TIME"],
    ["bar closeAt=fractional", (i) => { (i.series[0]!.bars[0] as { closeAt: number }).closeAt += 0.5; }, "INVALID_TIME"],
    ["bar availableAt=Infinity", (i) => { (i.series[0]!.bars[0] as { availableAt: number }).availableAt = Number.POSITIVE_INFINITY; }, "INVALID_TIME"],
    ["eval.start=fractional", (i) => { i.evaluation.start += 0.25; }, "INVALID_TIME"],
  ];
  for (const [name, mutate, want] of cases) {
    const input = clone();
    mutate(input);
    let outcome: string;
    try {
      const r = await executeAnalysis(input);
      outcome = r.ok ? "ok=true" : r.errors.map((e) => e.code).join(",");
    } catch (e) {
      outcome = `THREW ${e instanceof Error ? e.name : String(e)}`;
    }
    check(`F6 ${name} -> ${want}`, outcome.includes(want), outcome);
  }
  // isoFromMs direct + exportReport structured throw.
  let isoOutcome = "";
  try {
    isoFromMs(Number.NaN);
    isoOutcome = "no throw";
  } catch (e) {
    isoOutcome = e instanceof IsoOutOfRangeError ? `IsoOutOfRangeError:${(e as IsoOutOfRangeError).code}` : `other:${e instanceof Error ? e.name : String(e)}`;
  }
  check("F6 isoFromMs(NaN) structured", isoOutcome.startsWith("IsoOutOfRangeError"), isoOutcome);
  const report = analyzeWarmup(clone());
  const badReport = { ...report, evaluation: { start: 9_000_000_000_000_000, end: report.evaluation.end } };
  let expOutcome = "";
  try {
    exportReport(badReport);
    expOutcome = "no throw";
  } catch (e) {
    expOutcome = e instanceof IsoOutOfRangeError ? "IsoOutOfRangeError" : e instanceof RangeError ? "RangeError" : `other:${e instanceof Error ? e.name : String(e)}`;
  }
  check("F6 exportReport out-of-range structured (not RangeError)", expOutcome === "IsoOutOfRangeError", expOutcome);
  // Boundary years still work.
  check("F6 isoFromMs year 9999 ok", isoFromMs(Date.UTC(9999, 11, 31)).startsWith("9999-12-31"));
  check("F6 isoFromMs year 0000 ok", isoFromMs(Date.UTC(0, 0, 1)).startsWith("0000-01-01") || isoFromMs(-62167219200000).startsWith("0000-01-01"), isoFromMs(-62167219200000));
})();

console.log(`SUMMARY pass=${pass} fail=${fail}`);
if (fail > 0) process.exitCode = 1;
