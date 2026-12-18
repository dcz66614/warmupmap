// FIX-T016 regression tests (FIX-T015 re-confirmation,
// evidence/reviews/CODEX_RECONFIRMATION.md; verdict P0=0 P1=0
// P2=1 P3=3):
//
//  - R1 (P2): canonical string tokens were materialized with
//    one JSON.stringify per token, so a programmatic
//    analyzeWarmup input carrying an escape-heavy label far
//    past the validation caps (96 MiB of control characters;
//    the escaped token exceeds the maximum JS string length)
//    threw RangeError instead of returning a report, breaking
//    the constant-transient digest statement. String tokens
//    now stream through a JSON escaper that is byte-identical
//    to JSON.stringify, so every digest value is unchanged:
//    WM-A stays 30bf02a8…, the 500k Worker shape stays
//    63a0a677…, and 100 seeded random inputs match the
//    pre-T016 (JSON.stringify-token) reference digest.
//  - R2 (P3): the EMA stable recurrence ema + alpha*(x - ema)
//    overflowed x - ema to Infinity on opposite-sign
//    near-ceiling programmatic inputs ([1.7e308, 1.7e308,
//    -1.7e308] reported null at index 2; the compensated seed
//    sum overflowed to NaN even earlier). A non-finite
//    difference now falls back to the direct form
//    alpha*x + (1-alpha)*ema and an overflowed seed sum to a
//    scaled mean, giving the finite convex-combination value.
//    Inside the validated domain (|close| <= 1e15) neither
//    guard can trigger: recurrence steps stay bit-identical
//    to the stable form and parity against the exact-rational
//    Oracle is unchanged.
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
  sha256Hex,
} from "../../src/core/report";
import type { IndicatorNode, WarmupInput } from "../../src/core/types";
import { getPreset } from "../../src/fixtures/presets";
import { oracleEMA } from "../oracle/oracle";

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
  seriesId = "base",
): WarmupInput {
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: seriesId,
    evaluation: { start: bars[0]!.openAt, end: bars[bars.length - 1]!.closeAt },
    series: [{ id: seriesId, timeframe, bars }],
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

// Pre-T016 canonical emission, replicated as the reference:
// every scalar token through JSON.stringify, collected whole.
function oldCanonicalInputJson(input: WarmupInput): string {
  const str = (v: string): string => JSON.stringify(v);
  const num = (v: number): string => JSON.stringify(v);
  let out = `{"schema":${str(input.schema)},"baseSeriesId":${str(input.baseSeriesId)},"evaluation":{"start":${num(input.evaluation.start)},"end":${num(input.evaluation.end)}},"series":[`;
  out += input.series
    .map(
      (s) =>
        `{"id":${str(s.id)},"timeframe":${str(s.timeframe)},"bars":[${s.bars
          .map(
            (b) =>
              `{"openAt":${num(b.openAt)},"closeAt":${num(b.closeAt)},"availableAt":${num(b.availableAt)},"close":${num(b.close)}}`,
          )
          .join(",")}]}`,
    )
    .join(",");
  out += `],"indicators":[`;
  out += input.indicators
    .map((n) => {
      const inp =
        n.input.type === "field"
          ? `{"type":"field","seriesId":${str(n.input.seriesId)},"field":${str(n.input.field)}}`
          : `{"type":"indicator","nodeId":${str(n.input.nodeId)}}`;
      const mh = n.minHistoryBars !== undefined ? `,"minHistoryBars":${num(n.minHistoryBars)}` : "";
      return `{"id":${str(n.id)},"kind":${str(n.kind)},"input":${inp},"period":${num(n.period)}${mh}}`;
    })
    .join(",");
  out += `],"strategy":{"requiredIndicators":[${input.strategy.requiredIndicators.map(str).join(",")}],"signalTiming":${str(input.strategy.signalTiming)},"executionTiming":${str(input.strategy.executionTiming)}}}`;
  return out;
}

// Deterministic PRNG (mulberry32) for the random-input sweep.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LABEL_PIECES = [
  "a", "Z", "0", "-", "_", " ", '"', "\\", "/", "\b", "\t", "\n", "\f", "\r",
  "\u0000", "\u0001", "\u001f", "\u007f", "é", "预", "热", "🙂", "😀",
  "\uD800", "\uDC00", "\uD83D", "\uDE00", "\u2028", "\u2029", "e\u0301",
  "1m", "15m", "daily", "\u0001\u0001\u0001",
];

function randomLabel(rand: () => number, maxPieces: number): string {
  const n = 1 + Math.floor(rand() * maxPieces);
  let s = "";
  for (let i = 0; i < n; i += 1) {
    s += LABEL_PIECES[Math.floor(rand() * LABEL_PIECES.length)];
  }
  return s;
}

const CLOSE_POOL = [
  0, -0, 1, -1, 100.5, -273.15, Number.MIN_VALUE, -Number.MIN_VALUE,
  1e15, -1e15, 1e-300, 5e-324, 123456789.123456789, 1e21, 0.1, 2.5e-7,
];

describe("R1: streaming JSON escape emission (digest values unchanged)", () => {
  it("canonical bytes are byte-identical to the JSON.stringify-token reference on adversarial labels", () => {
    const labels = [
      "\u0000\u0001\u0002\u001f",
      'quote"and\\backslash',
      "\b\t\n\f\r",
      "\u007f\u0080\u00ff",
      "\uD800 lone high",
      "lone low \uDC00",
      "\uD83D\uDE00 pair",
      "pair at end \uD83D\uDE00",
      "\uDE00\uD83D reversed",
      "预热窗🙂mixed\u0001",
      "\u2028\u2029 separators",
      "x".repeat(5000) + "\u0001" + "y".repeat(5000),
      "\u0001".repeat(3000),
      "",
      "plain",
    ];
    for (const label of labels) {
      const input = mkInput(mkBars(3, (i) => i + 1), [node("s", "SMA", 1)], ["s"], label);
      expect(canonicalInputJson(input), JSON.stringify(label.slice(0, 12))).toBe(
        oldCanonicalInputJson(input),
      );
      expect(computeInputDigest(input)).toBe(sha256Hex(oldCanonicalInputJson(input)));
      expect(computeInputDigest(input)).toBe(
        createHash("sha256").update(oldCanonicalInputJson(input), "utf8").digest("hex"),
      );
    }
  });

  it("every C0 control and every surrogate code unit escapes exactly as JSON.stringify", () => {
    let all = "";
    for (let c = 0; c < 0x20; c += 1) all += String.fromCharCode(c);
    for (let c = 0xd800; c <= 0xdfff; c += 7) all += String.fromCharCode(c) + "x";
    const input = mkInput(mkBars(2, (i) => i + 1), [node("s", "SMA", 1)], ["s"], all);
    expect(canonicalInputJson(input)).toContain(JSON.stringify(all));
    expect(computeInputDigest(input)).toBe(sha256Hex(oldCanonicalInputJson(input)));
  });

  it("100 seeded random inputs: new digest equals pre-T016 reference digest", () => {
    const rand = mulberry32(20261215);
    for (let k = 0; k < 100; k += 1) {
      const barCount = 1 + Math.floor(rand() * 8);
      const bars = mkBars(
        barCount,
        () => CLOSE_POOL[Math.floor(rand() * CLOSE_POOL.length)] as number,
      );
      const seriesId = `s${k}`;
      const indCount = 1 + Math.floor(rand() * 3);
      const indicators: IndicatorNode[] = [];
      for (let j = 0; j < indCount; j += 1) {
        const kind = (["SMA", "EMA", "RSI_WILDER"] as const)[Math.floor(rand() * 3)] as IndicatorNode["kind"];
        const ind: IndicatorNode = {
          id: randomLabel(rand, 6) + `#${j}`,
          kind,
          period: 1 + Math.floor(rand() * 5),
          input:
            j === 0 || rand() < 0.5
              ? { type: "field", seriesId, field: "close" }
              : { type: "indicator", nodeId: (indicators[0] as IndicatorNode).id },
        };
        if (rand() < 0.3) ind.minHistoryBars = 1 + Math.floor(rand() * 20);
        indicators.push(ind);
      }
      const input = mkInput(
        bars,
        indicators,
        [(indicators[0] as IndicatorNode).id],
        randomLabel(rand, 40),
        seriesId,
      );
      const reference = sha256Hex(oldCanonicalInputJson(input));
      expect(computeInputDigest(input), `case ${k}`).toBe(reference);
      expect(canonicalInputJson(input), `case ${k}`).toBe(oldCanonicalInputJson(input));
    }
  });

  it("pinned digests hold: WM-A 30bf02a8… and WM-B/C/E match crypto(canonical)", () => {
    for (const id of ["WM-A", "WM-B", "WM-C", "WM-E"]) {
      const preset = getPreset(id);
      expect(preset, id).toBeDefined();
      const input = (preset as NonNullable<typeof preset>).build();
      expect(computeInputDigest(input), id).toBe(
        createHash("sha256").update(canonicalInputJson(input), "utf8").digest("hex"),
      );
    }
    const wmA = (getPreset("WM-A") as NonNullable<ReturnType<typeof getPreset>>).build();
    expect(computeInputDigest(wmA)).toBe(
      "30bf02a84973110737135dfba7598cf1c3f18490e23d9d57e73f99c67294c6fe",
    );
  });

  it("escape-heavy programmatic label analyzes in-process (2 MiB controls)", () => {
    const input = mkInput(
      mkBars(2, (i) => i + 1),
      [node("s", "SMA", 1)],
      ["s"],
      "\u0001".repeat(2 * 1024 * 1024),
    );
    const report = analyzeWarmup(input);
    expect(report.status).toBe("READY");
    expect(report.inputDigest).toBe(
      createHash("sha256").update(canonicalInputJson(input), "utf8").digest("hex"),
    );
  }, 60_000);
});

describe("R1/R2: 512 MiB heap-cap subprocess shapes", () => {
  let bundle016 = "";
  let bundle015 = "";
  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "warmupmap-t016-"));
    const esbuildBin = join(root, "node_modules", ".bin", "esbuild");
    bundle016 = join(dir, "fix_t016_probe.mjs");
    const b1 = spawnSync(
      esbuildBin,
      ["scripts/fix_t016_probe.ts", "--bundle", "--platform=node", "--format=esm", `--outfile=${bundle016}`],
      { cwd: root, encoding: "utf8" },
    );
    expect(b1.status, b1.stderr).toBe(0);
    bundle015 = join(dir, "fix_t015_probe.mjs");
    const b2 = spawnSync(
      esbuildBin,
      ["scripts/fix_t015_probe.ts", "--bundle", "--platform=node", "--format=esm", `--outfile=${bundle015}`],
      { cwd: root, encoding: "utf8" },
    );
    expect(b2.status, b2.stderr).toBe(0);
  });

  // Async spawn (not spawnSync): the escape96 child runs for
  // tens of seconds, and a synchronous wait would block this
  // worker's event loop long enough to trip Vitest's RPC
  // heartbeat under parallel load.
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

  it("96 MiB control-character label completes READY under 512 MiB with the independently computed digest (was RangeError)", async () => {
    const child = await runProbe(["--max-old-space-size=512", bundle016, "escape96"], 300_000);
    expect(child.status, `${child.stdout}\n${child.stderr}`.slice(-500)).toBe(0);
    expect(child.stdout).toContain('"status":"READY"');
    expect(child.stdout).toContain('"digestOk":true');
  }, 320_000);

  it("EMA extreme probe returns the finite convex-combination value", async () => {
    const child = await runProbe([bundle016, "ema-extreme"], 60_000);
    expect(child.status, `${child.stdout}\n${child.stderr}`.slice(-500)).toBe(0);
    expect(child.stdout).toContain('"finite":true');
  }, 90_000);

  it("500k Worker shape digest stays 63a0a677… under 512 MiB", async () => {
    const child = await runProbe(["--max-old-space-size=512", bundle015, "worker500k"], 300_000);
    expect(child.status, `${child.stdout}\n${child.stderr}`.slice(-500)).toBe(0);
    expect(child.stdout).toContain('"status":"READY"');
    expect(child.stdout).toContain(
      '"digest":"63a0a6773269d5ff88e7436ac259d4487de007ffc282f4002256e1708b77a960"',
    );
  }, 320_000);
});

describe("R2: EMA overflow guard", () => {
  it("[1.7e308, 1.7e308, -1.7e308] EMA(2) is finite at every defined index", () => {
    const out = computeIndicator({ kind: "EMA", period: 2 }, [1.7e308, 1.7e308, -1.7e308]);
    expect(out[0]).toBeNull();
    expect(out[1]).toBe(1.7e308); // scaled seed mean, exact
    const alpha = 2 / 3;
    const expected = alpha * -1.7e308 + (1 - alpha) * 1.7e308;
    expect(out[2]).not.toBeNull();
    expect(Number.isFinite(out[2] as number)).toBe(true);
    expect(Math.abs((out[2] as number) - expected)).toBeLessThanOrEqual(Math.abs(expected) * 1e-12);
  });

  it("seed-overflow and sign-flip chains stay finite", () => {
    const out3 = computeIndicator({ kind: "EMA", period: 3 }, [1.7e308, 1.7e308, 1.7e308, -1.7e308, 1.7e308]);
    expect(out3[2]).toBe(1.7e308);
    expect(Number.isFinite(out3[3] as number)).toBe(true);
    expect(Number.isFinite(out3[4] as number)).toBe(true);
    // EMA(1) is the identity even across opposite extremes.
    const out1 = computeIndicator({ kind: "EMA", period: 1 }, [1.7e308, -1.7e308, 1.7e308]);
    expect(out1).toEqual([1.7e308, -1.7e308, 1.7e308]);
    // Mixed-magnitude seed whose sum overflows only in aggregate.
    const outMix = computeIndicator({ kind: "EMA", period: 2 }, [1.7e308, 1.7e308, 1.7e308]);
    expect(outMix[2]).toBe(1.7e308);
  });

  it("validated domain: recurrence steps bit-identical to the stable form, parity vs exact Oracle holds", () => {
    const rand = mulberry32(987654321);
    for (const period of [1, 2, 3, 5, 14, 50]) {
      const values = Array.from({ length: 400 }, () => {
        const scale = [1e15, 1e6, 1, 1e-6, 1e-12][Math.floor(rand() * 5)] as number;
        return (rand() * 2 - 1) * scale;
      });
      const out = computeIndicator({ kind: "EMA", period }, values);
      // Bit-identity: from the production seed value onward, the
      // unguarded stable recurrence must reproduce every step
      // exactly (the guard cannot trigger for |x| <= 1e15).
      const alpha = 2 / (period + 1);
      let ema = out[period - 1] as number;
      expect(Number.isFinite(ema)).toBe(true);
      for (let i = period; i < values.length; i += 1) {
        ema = ema + alpha * ((values[i] as number) - ema);
        expect(out[i], `period ${period} index ${i}`).toBe(ema);
      }
      // Parity against the exact-rational Oracle, on a
      // scale-homogeneous series (the suite's parity definition:
      // |a-b| <= 1e-9 * max(1, |a|, |b|), nulls exact). The
      // exponent-mixed series above is used for the bit-identity
      // assertion only: there the stable form itself carries a
      // history-scale residue (pre-existing FIX-T015 N1
      // behaviour, e.g. EMA(1) across a 1e15 -> 1e-12 jump),
      // which the guard neither introduces nor changes.
      const scale = [1e15, 1e6, 1, 1e-6, 1e-12][Math.floor(rand() * 5)] as number;
      const homo = Array.from({ length: 400 }, () => (rand() * 2 - 1) * scale);
      const homoOut = computeIndicator({ kind: "EMA", period }, homo);
      const oracle = oracleEMA(homo, period);
      for (let i = 0; i < homo.length; i += 1) {
        const o = oracle[i];
        if (o === null) {
          expect(homoOut[i], `period ${period} index ${i}`).toBeNull();
        } else {
          const diff = Math.abs((homoOut[i] as number) - o);
          expect(diff, `period ${period} index ${i}`).toBeLessThanOrEqual(
            1e-9 * Math.max(1, Math.abs(homoOut[i] as number), Math.abs(o)),
          );
        }
      }
    }
  });

  it("subnormal constant still preserved exactly (FIX-T015 N1 intact)", () => {
    const vals = computeIndicator(
      { kind: "EMA", period: 3 },
      Array.from({ length: 5 }, () => Number.MIN_VALUE),
    );
    expect(vals).toEqual([null, null, Number.MIN_VALUE, Number.MIN_VALUE, Number.MIN_VALUE]);
  });
});
