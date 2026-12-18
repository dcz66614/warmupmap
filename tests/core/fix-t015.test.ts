// FIX-T015 regression tests (Codex confirmation review,
// evidence/reviews/CODEX_CONFIRMATION.md; verdict P0=0 P1=4
// P2=1 P3=5 on the frozen candidate):
//
//  - F2 (P1): Wilder RSI averages underflowed on flat tails —
//    RSI(2) over [100,101,101,...] flipped 100 -> 50 at index
//    1076, RSI(5) decayed 75 -> 50, and the subnormal seed
//    [0, MIN_VALUE, MIN_VALUE] read 50 instead of 100. The
//    kernel now keeps the averages under a power-of-two
//    rescaling, and the Oracle computes RSI/EMA in exact
//    rational arithmetic (BigInt fractions), so parity is no
//    longer blind to the shared double-recurrence failure.
//  - N1 (P3): EMA uses the stable form ema + alpha*(x - ema),
//    preserving subnormal constants exactly.
//  - F3 (P1): the input digest materialized the canonical
//    string, a JS number[] of its UTF-8 bytes, and a padded
//    copy; a 64 MiB label and the legal 500,000-bar Worker
//    workload aborted a 512 MiB heap. The digest now streams
//    (incremental SHA-256, token-at-a-time canonical emission)
//    with identical digest values, the budget check runs
//    before the digest, and the Worker pipeline releases its
//    raw copy before analysis.
//  - F3/N2 (P1): label lengths were unbounded, so a legal
//    READY report could fail JSON export with RangeError.
//    validateInput now caps ids/references at 128 characters,
//    timeframe labels at 64, other label-class strings at 256
//    (LABEL_TOO_LONG).
//  - F6 (P2): programmatic out-of-range / fractional /
//    non-finite epochs threw a bare RangeError from Date;
//    they now surface as structured IsoOutOfRangeError codes
//    through executeAnalysis.
//  - F8 (P3): the runtime run-cap rejection claimed the
//    estimate "exceeds" the budget even when it was within
//    it; the two rejection paths now word the estimate and
//    the cumulative-created-runs counting basis accurately.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { analyzeWarmup } from "../../src/core/analyze";
import { computeIndicator } from "../../src/core/indicators";
import {
  canonicalInputJson,
  computeInputDigest,
  Sha256,
  sha256Hex,
} from "../../src/core/report";
import type { IndicatorNode, WarmupInput } from "../../src/core/types";
import { LIMITS, validateInput } from "../../src/core/validate";
import { getPreset } from "../../src/fixtures/presets";
import { exportReport, isoFromMs, IsoOutOfRangeError } from "../../src/io/json";
import { executeAnalysis } from "../../src/worker/protocol";
import { oracleEMA, oracleRSI } from "../oracle/oracle";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const T0 = Date.UTC(2026, 0, 5, 9, 30);
const F = { type: "field", seriesId: "base", field: "close" } as const;

function mkBars(n: number, closeAt: (i: number) => number) {
  return Array.from({ length: n }, (_, i) => {
    const openAt = T0 + i * 60_000;
    const close = openAt + 60_000;
    return { openAt, closeAt: close, availableAt: close, close: closeAt(i) };
  });
}

function mkInput(
  bars: ReturnType<typeof mkBars>,
  indicators: IndicatorNode[],
  required: string[],
  timeframe = "1m",
): WarmupInput {
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: bars[0]!.openAt, end: bars[bars.length - 1]!.closeAt },
    series: [{ id: "base", timeframe, bars }],
    indicators,
    strategy: {
      requiredIndicators: required,
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

const node = (
  id: string,
  kind: IndicatorNode["kind"],
  period: number,
  input: IndicatorNode["input"] = F,
): IndicatorNode => ({ id, kind, period, input });

function toRaw(input: WarmupInput): unknown {
  const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
  return {
    schema: input.schema,
    baseSeriesId: input.baseSeriesId,
    evaluation: { start: iso(input.evaluation.start), end: iso(input.evaluation.end) },
    series: input.series.map((s) => ({
      id: s.id,
      timeframe: s.timeframe,
      bars: s.bars.map((b) => ({
        openAt: iso(b.openAt),
        closeAt: iso(b.closeAt),
        availableAt: iso(b.availableAt),
        close: b.close,
      })),
    })),
    indicators: input.indicators.map((n) => ({
      id: n.id,
      kind: n.kind,
      input:
        n.input.type === "field"
          ? { seriesId: n.input.seriesId, field: n.input.field }
          : { nodeId: n.input.nodeId },
      period: n.period,
      ...(n.minHistoryBars !== undefined ? { minHistoryBars: n.minHistoryBars } : {}),
    })),
    strategy: input.strategy,
  };
}

// ---------------------------------------------------------------------------
// F2: RSI flat-tail underflow
// ---------------------------------------------------------------------------

describe("F2: RSI Wilder averages survive flat tails (rescaling)", () => {
  it("RSI(2) over [100,101,101,...] stays 100 past the old underflow index 1076", () => {
    const closes = [100, 101, ...Array.from({ length: 1099 }, () => 101)];
    const vals = computeIndicator(node("r", "RSI_WILDER", 2), closes);
    expect(vals[2]).toBe(100);
    expect(vals[1075]).toBe(100);
    expect(vals[1076]).toBe(100); // was 50 before FIX-T015
    expect(vals[1100]).toBe(100);
  });

  it("RSI(5) flat tail holds 75 (ratio preserved, no subnormal erosion)", () => {
    const closes = [100, 102, 101, 103, 102, 104, ...Array.from({ length: 6000 }, () => 104)];
    const vals = computeIndicator(node("r5", "RSI_WILDER", 5), closes);
    expect(vals[5]).toBe(75);
    // Was 74.987739 at index 3306 and 50 at the end before the fix.
    expect(Math.abs((vals[3306] as number) - 75)).toBeLessThanOrEqual(1e-9);
    expect(Math.abs((vals[vals.length - 1] as number) - 75)).toBeLessThanOrEqual(1e-9);
  });

  it("subnormal seed [0, MIN_VALUE, MIN_VALUE] reads RSI(2) = 100, not 50", () => {
    const vals = computeIndicator(node("r", "RSI_WILDER", 2), [
      0,
      Number.MIN_VALUE,
      Number.MIN_VALUE,
    ]);
    expect(vals[2]).toBe(100);
  });

  it("100,000-step flat tails hold their RSI (RSI2 exact, RSI5 within 1e-9)", () => {
    const closes2 = [100, 101, ...Array.from({ length: 100_000 }, () => 101)];
    const vals2 = computeIndicator(node("r", "RSI_WILDER", 2), closes2);
    let bad2 = 0;
    for (let i = 2; i < vals2.length; i += 1) {
      if (vals2[i] !== 100) bad2 += 1;
    }
    expect(bad2).toBe(0);
    const closes5 = [100, 102, 101, 103, 102, 104, ...Array.from({ length: 100_000 }, () => 104)];
    const vals5 = computeIndicator(node("r5", "RSI_WILDER", 5), closes5);
    // Division by 5 rounds each step, so the ratio walks by a
    // few 1e-13 over 100k steps — inside the 1e-9 parity
    // tolerance, and 11 orders of magnitude from the old
    // 50-point failure.
    let maxDev5 = 0;
    for (let i = 5; i < vals5.length; i += 1) {
      maxDev5 = Math.max(maxDev5, Math.abs((vals5[i] as number) - 75));
    }
    expect(maxDev5).toBeLessThanOrEqual(1e-9);
  });

  it("a large gain after a long flat tail re-enters at the right scale", () => {
    // 5,000 flat bars (averages rescaled many times), then a
    // jump: RSI must saturate to 100 from the new gain, proving
    // the scale-down path keeps incoming changes correctly
    // weighted against the rescaled averages.
    const closes = [
      100, 101,
      ...Array.from({ length: 5000 }, () => 101),
      201,
      ...Array.from({ length: 100 }, () => 201),
    ];
    const vals = computeIndicator(node("r", "RSI_WILDER", 2), closes);
    expect(vals[5001]).toBe(100);
    expect(vals[5002]).toBe(100);
    expect(vals[vals.length - 1]).toBe(100);
    // Mirror: a large loss after the tail drives RSI to 0.
    const closesDown = [
      200, 199,
      ...Array.from({ length: 5000 }, () => 199),
      99,
      ...Array.from({ length: 100 }, () => 99),
    ];
    const valsDown = computeIndicator(node("r", "RSI_WILDER", 2), closesDown);
    expect(valsDown[valsDown.length - 1]).toBe(0);
  });

  it("exact-rational Oracle agrees on the flat-tail cases", () => {
    const closes = [100, 101, ...Array.from({ length: 1099 }, () => 101)];
    expect(oracleRSI(closes, 2)[1076]).toBe(100);
    const closes5 = [100, 102, 101, 103, 102, 104, ...Array.from({ length: 6000 }, () => 104)];
    expect(Math.abs((oracleRSI(closes5, 5)[closes5.length - 1] as number) - 75)).toBeLessThanOrEqual(1e-12);
    expect(oracleRSI([0, Number.MIN_VALUE, Number.MIN_VALUE], 2)[2]).toBe(100);
    // Production vs Oracle across the tail, tolerance parity.
    const prod = computeIndicator(node("r5", "RSI_WILDER", 5), closes5);
    const oracle = oracleRSI(closes5, 5);
    for (let i = 5; i < closes5.length; i += 1) {
      expect(Math.abs((prod[i] as number) - (oracle[i] as number)), `index ${i}`).toBeLessThanOrEqual(1e-9);
    }
  });

  it("report fields on the F2 shape are unchanged (READY, signal at 2)", () => {
    const closes = [100, 101, ...Array.from({ length: 1099 }, () => 101)];
    const report = analyzeWarmup(mkInput(mkBars(closes.length, (i) => closes[i] as number), [node("r", "RSI_WILDER", 2)], ["r"]));
    expect(report.status).toBe("READY");
    expect(report.firstSignalBar?.index).toBe(2);
    expect(report.warmupLostBars).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// N1: EMA stable form
// ---------------------------------------------------------------------------

describe("N1: EMA stable recurrence form", () => {
  it("EMA(3) on constant MIN_VALUE stays MIN_VALUE (was [.., MIN, 0, 0])", () => {
    const vals = computeIndicator(
      node("e", "EMA", 3),
      Array.from({ length: 5 }, () => Number.MIN_VALUE),
    );
    expect(vals).toEqual([null, null, Number.MIN_VALUE, Number.MIN_VALUE, Number.MIN_VALUE]);
    expect(oracleEMA(Array.from({ length: 5 }, () => Number.MIN_VALUE), 3)).toEqual(vals);
  });

  it("EMA hand table is unchanged by the stable form", () => {
    const small = [10, 12, 11, 13, 12, 14, 13, 15, 14, 16, 15, 17, 16, 19, 17];
    const vals = computeIndicator(node("e", "EMA", 5), small);
    expect(vals[13]).toBeCloseTo(251 / 15, 12);
    expect(vals[14]).toBeCloseTo(757 / 45, 12);
    expect(computeIndicator(node("e", "EMA", 3), [1, 2, 4, 8])[3]).toBeCloseTo(31 / 6, 12);
  });
});

// ---------------------------------------------------------------------------
// F3: streaming digest
// ---------------------------------------------------------------------------

describe("F3: streaming SHA-256 digest (values unchanged)", () => {
  it("sha256Hex matches node:crypto on Unicode, surrogate, and long inputs", () => {
    const samples = [
      "",
      "abc",
      "预热窗🙂",
      "\uD800x\uDC00",
      "\uD83D",
      "a\uD83D\uDE00b",
      "x".repeat(5000) + "🙂" + "y".repeat(5000),
      "a".repeat(100_000),
    ];
    for (const s of samples) {
      expect(sha256Hex(s), JSON.stringify(s.slice(0, 16))).toBe(
        createHash("sha256").update(s, "utf8").digest("hex"),
      );
    }
  });

  it("incremental Sha256 matches one-shot at block boundaries", () => {
    const enc = new TextEncoder();
    for (const len of [0, 1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000]) {
      const bytes = enc.encode("a".repeat(len));
      const sha = new Sha256();
      for (let i = 0; i < bytes.length; i += 7) sha.update(bytes.subarray(i, i + 7));
      expect(sha.digestHex(), `len ${len}`).toBe(
        createHash("sha256").update(bytes).digest("hex"),
      );
    }
  });

  it("computeInputDigest equals crypto(canonicalInputJson) and WM digests are pinned", () => {
    for (const id of ["WM-A", "WM-B", "WM-C", "WM-E"]) {
      const preset = getPreset(id);
      expect(preset, id).toBeDefined();
      const input = (preset as NonNullable<typeof preset>).build();
      expect(computeInputDigest(input), id).toBe(
        createHash("sha256").update(canonicalInputJson(input), "utf8").digest("hex"),
      );
    }
    // Pinned WM-A digest: the streaming rewrite must not move it.
    const wmA = (getPreset("WM-A") as NonNullable<ReturnType<typeof getPreset>>).build();
    expect(computeInputDigest(wmA)).toBe(
      "30bf02a84973110737135dfba7598cf1c3f18490e23d9d57e73f99c67294c6fe",
    );
  });

  it("digest is identical for a Unicode-labelled input (streamed UTF-8)", () => {
    const input = mkInput(mkBars(3, (i) => i + 1), [node("s", "SMA", 1)], ["s"], "预热🙂");
    expect(computeInputDigest(input)).toBe(
      createHash("sha256").update(canonicalInputJson(input), "utf8").digest("hex"),
    );
  });
});

describe("F3: 512 MiB heap-cap subprocess shapes", () => {
  let bundle = "";
  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "warmupmap-t015-"));
    bundle = join(dir, "fix_t015_probe.mjs");
    const esbuildBin = join(root, "node_modules", ".bin", "esbuild");
    const bundled = spawnSync(
      esbuildBin,
      ["scripts/fix_t015_probe.ts", "--bundle", "--platform=node", "--format=esm", `--outfile=${bundle}`],
      { cwd: root, encoding: "utf8" },
    );
    expect(bundled.status, bundled.stderr).toBe(0);
  });

  // Async spawn (FIX-T016): a synchronous wait blocks this
  // worker's event loop for the child's whole runtime and can
  // trip Vitest's RPC heartbeat under load.
  function runProbe(args: string[], timeoutMs: number): Promise<{ status: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, args, { cwd: root });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
      child.on("error", (e) => { clearTimeout(timer); reject(e); });
      child.on("close", (code) => { clearTimeout(timer); resolve({ status: code ?? -1, stdout, stderr }); });
    });
  }

  it("Worker pipeline completes the legal 500k-bar workload READY under 512 MiB", async () => {
    const child = await runProbe(["--max-old-space-size=512", bundle, "worker500k"], 300_000);
    expect(child.status, `${child.stdout}\n${child.stderr}`.slice(-500)).toBe(0);
    expect(child.stdout).toContain('"status":"READY"');
  }, 320_000);

  it("streaming digest completes a 64 MiB-label programmatic input under 512 MiB", async () => {
    const child = await runProbe(["--max-old-space-size=512", bundle, "digest64"], 300_000);
    expect(child.status, `${child.stdout}\n${child.stderr}`.slice(-500)).toBe(0);
    expect(child.stdout).toContain('"status":"READY"');
  }, 320_000);
});

// ---------------------------------------------------------------------------
// F3/N2: label-length caps
// ---------------------------------------------------------------------------

describe("F3/N2: label-length caps (LABEL_TOO_LONG)", () => {
  const base = mkInput(mkBars(3, (i) => i + 1), [node("s", "SMA", 1)], ["s"]);

  it("a 64 MiB timeframe label is rejected (was validate-legal)", () => {
    const raw = toRaw({ ...base, series: [{ id: "base", timeframe: "x".repeat(64 * 1024 * 1024), bars: base.series[0]!.bars }] }) as {
      series: Array<{ timeframe: string }>;
    };
    const v = validateInput(raw);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => e.code === "LABEL_TOO_LONG" && e.path === "series[0].timeframe")).toBe(true);
  });

  it("ids over 128 chars and timeframes over 64 chars are rejected per field", () => {
    const longId = "i".repeat(LIMITS.maxIdLength + 1);
    const rawId = toRaw(base) as { series: Array<{ id: string }> };
    rawId.series[0]!.id = longId;
    const vId = validateInput(rawId);
    expect(vId.errors.some((e) => e.code === "LABEL_TOO_LONG" && e.path === "series[0].id")).toBe(true);

    const rawTf = toRaw(base) as { series: Array<{ timeframe: string }> };
    rawTf.series[0]!.timeframe = "t".repeat(LIMITS.maxTimeframeLength + 1);
    const vTf = validateInput(rawTf);
    expect(vTf.errors.some((e) => e.code === "LABEL_TOO_LONG" && e.path === "series[0].timeframe")).toBe(true);

    const rawBase = toRaw(base) as { baseSeriesId: string };
    rawBase.baseSeriesId = longId;
    const vBase = validateInput(rawBase);
    expect(vBase.errors.some((e) => e.code === "LABEL_TOO_LONG" && e.path === "baseSeriesId")).toBe(true);

    const rawReq = toRaw(base) as { strategy: { requiredIndicators: string[] } };
    rawReq.strategy.requiredIndicators = [longId];
    const vReq = validateInput(rawReq);
    expect(vReq.errors.some((e) => e.code === "LABEL_TOO_LONG" && e.path === "strategy.requiredIndicators[0]")).toBe(true);

    const rawKind = toRaw(base) as { indicators: Array<{ kind: string }> };
    rawKind.indicators[0]!.kind = "K".repeat(LIMITS.maxLabelLength + 1);
    const vKind = validateInput(rawKind);
    expect(vKind.errors.some((e) => e.code === "LABEL_TOO_LONG" && e.path === "indicators[0].kind")).toBe(true);
  });

  it("at-cap labels (128-char id, 64-char timeframe) validate and analyze", () => {
    const id128 = "s".repeat(LIMITS.maxIdLength);
    const input: WarmupInput = {
      ...base,
      baseSeriesId: id128,
      series: [{ id: id128, timeframe: "t".repeat(LIMITS.maxTimeframeLength), bars: base.series[0]!.bars }],
      indicators: [node("n", "SMA", 1, { type: "field", seriesId: id128, field: "close" })],
      strategy: { ...base.strategy, requiredIndicators: ["n"] },
    };
    const v = validateInput(toRaw(input));
    expect(v.ok, JSON.stringify(v.errors)).toBe(true);
    expect(analyzeWarmup(input).status).toBe("READY");
  });

  it("200 nodes at label caps export a parseable report (N2 shape)", () => {
    const timeframe = "t".repeat(LIMITS.maxTimeframeLength);
    const indicators = Array.from({ length: 200 }, (_, k) =>
      node(`n${k}`.padEnd(LIMITS.maxIdLength, "x"), "SMA", 1),
    );
    const input = mkInput(mkBars(2, (i) => i + 1), indicators, [indicators[0]!.id], timeframe);
    const v = validateInput(toRaw(input));
    expect(v.ok, JSON.stringify(v.errors).slice(0, 300)).toBe(true);
    const report = analyzeWarmup(input);
    expect(report.status).toBe("READY");
    const json = exportReport(report); // threw RangeError before the caps
    const parsed = JSON.parse(json) as { indicatorResults: unknown[] };
    expect(parsed.indicatorResults.length).toBe(200);
  });

  it("ordinary inputs are unaffected (WM-A validates)", () => {
    const wmA = (getPreset("WM-A") as NonNullable<ReturnType<typeof getPreset>>).build();
    const v = validateInput(toRaw(wmA));
    expect(v.ok, JSON.stringify(v.errors).slice(0, 300)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// F6: programmatic timestamps
// ---------------------------------------------------------------------------

describe("F6: programmatic timestamps reject structurally", () => {
  const base = mkInput(mkBars(3, (i) => i + 1), [node("s", "SMA", 1)], ["s"]);

  it("executeAnalysis with NaN openAt returns a structured error, no throw", async () => {
    const broken: WarmupInput = {
      ...base,
      series: [
        {
          ...base.series[0]!,
          bars: base.series[0]!.bars.map((b, i) => (i === 0 ? { ...b, openAt: Number.NaN } : b)),
        },
      ],
    };
    const outcome = await executeAnalysis(broken);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.errors[0]!.code).toBe("INVALID_TIME");
  });

  it("executeAnalysis with evaluation.start = 9e15 is YEAR_OUT_OF_RANGE, not RangeError", async () => {
    const broken: WarmupInput = {
      ...base,
      evaluation: { start: 9_000_000_000_000_000, end: base.evaluation.end },
    };
    const outcome = await executeAnalysis(broken);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.errors[0]!.code).toBe("YEAR_OUT_OF_RANGE");
  });

  it("fractional epochs are rejected instead of silently truncated", async () => {
    const frac: WarmupInput = {
      ...base,
      evaluation: { start: base.evaluation.start + 0.5, end: base.evaluation.end },
    };
    const outcome = await executeAnalysis(frac);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.errors[0]!.code).toBe("INVALID_TIME");
  });

  it("isoFromMs throws IsoOutOfRangeError (never RangeError) for NaN / 9e15 / fractional", () => {
    for (const [ms, code] of [
      [Number.NaN, "INVALID_TIME"],
      [Number.POSITIVE_INFINITY, "INVALID_TIME"],
      [9_000_000_000_000_000, "YEAR_OUT_OF_RANGE"],
      [1767605400000.5, "INVALID_TIME"],
    ] as const) {
      let caught: unknown = null;
      try {
        isoFromMs(ms);
      } catch (e) {
        caught = e;
      }
      expect(caught, `ms=${ms}`).toBeInstanceOf(IsoOutOfRangeError);
      expect((caught as IsoOutOfRangeError).code).toBe(code);
      expect(caught).not.toBeInstanceOf(RangeError);
    }
  });

  it("exportReport on an out-of-range report throws the structured error", () => {
    const broken: WarmupInput = {
      ...base,
      evaluation: { start: 9_000_000_000_000_000, end: base.evaluation.end },
    };
    const report = analyzeWarmup(broken);
    let caught: unknown = null;
    try {
      exportReport(report);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(IsoOutOfRangeError);
    expect(caught).not.toBeInstanceOf(RangeError);
  });
});

// ---------------------------------------------------------------------------
// F8: run-cap warning wording
// ---------------------------------------------------------------------------

describe("F8: working-set rejection wording matches the counting basis", () => {
  const holey = (i: number) => (i % 4 < 2 ? 1.7e308 : 1);

  it("runtime-cap rejection states the estimate is within budget and names cumulative created runs", () => {
    const indicators: IndicatorNode[] = [];
    for (let k = 0; k < 160; k += 1) {
      indicators.push({
        id: `m${k}`,
        kind: "SMA",
        period: 2,
        minHistoryBars: 50,
        input: k === 0 ? F : { type: "indicator", nodeId: `m${k - 1}` },
      });
    }
    const report = analyzeWarmup(mkInput(mkBars(20_000, holey), indicators, ["m159"]));
    expect(report.status).toBe("INVALID_INPUT");
    const warning = report.warnings[0] as string;
    expect(warning).toContain("WORKING_SET_TOO_LARGE");
    expect(warning).toContain("is within the");
    expect(warning).toContain("cumulative created valid-runs");
    expect(warning).not.toMatch(/estimated peak working set .* exceeds the/);
    // Explicit timeout (FIX-T016): CPU-heavy hole-dense shape;
    // the 5s default is load-sensitive under parallel workers.
  }, 180_000);

  it("pre-check rejection still states the estimate exceeds the budget", () => {
    const indicators: IndicatorNode[] = [];
    for (let k = 0; k < 256; k += 1) {
      indicators.push({
        id: `n${k}`,
        kind: "SMA",
        period: 2,
        input: k === 0 ? F : { type: "indicator", nodeId: `n${k - 1}` },
      });
    }
    const report = analyzeWarmup(mkInput(mkBars(200_000, holey), indicators, ["n255"]));
    expect(report.status).toBe("INVALID_INPUT");
    const warning = report.warnings[0] as string;
    expect(warning).toMatch(/estimated peak working set .* exceeds the/);
    expect(warning).toContain("rejected before any indicator computation");
    // Explicit timeout (FIX-T016): 200k-bar hole-dense shape;
    // the 5s default is load-sensitive under parallel workers.
  }, 180_000);
});
