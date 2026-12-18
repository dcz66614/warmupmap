// FIX-T017 regression tests (Codex second opinion on FIX-T015,
// evidence/reviews/CODEX_SECOND_OPINION_T015.md; verdict
// P0=0 P1=1 P2=3 P3=1):
//
//  - P1 (gate item 11): the release gate's verdict regex was
//    unanchored, so a prose quotation of a zero-count verdict
//    after a review file's real verdict line overrode it and
//    false-greened the gate. The predicate now lives in
//    scripts/verdict_gate.mjs and counts only anchored verdict
//    lines; recency falls back to mtime unless the git probe
//    returns a clean timestamp; no anchored verdict fails
//    closed.
//  - P2 (RSI seed overflow): scaleChange only scaled down
//    while scaleExp > 0, so programmatic closes near 1e308
//    overflowed the seed sum to Infinity and RSI misreported
//    100. The loop now also scales down at zero/negative
//    scaleExp (finite gains need scaleExp >= -512 at most).
//  - P2 (label rejection shape): oversized labels on malformed
//    inputs drew inconsistent secondary errors that serialized
//    the full oversized value. Length checks now precede the
//    discriminator/shape comparisons, oversized stray
//    references report LABEL_TOO_LONG first, and diagnostics
//    preview values in bounded form.
import { describe, expect, it } from "vitest";
import {
  parseAnchoredVerdict,
  recencyFromGitResult,
  selectLatestVerdict,
  verdictGateProblems,
} from "../../scripts/verdict_gate.mjs";
import { computeIndicator } from "../../src/core/indicators";
import type { IndicatorNode } from "../../src/core/types";
import { validateInput } from "../../src/core/validate";
import { oracleRSI } from "../oracle/oracle";

// Pre-T017 item-11 predicate (verbatim regex from the frozen
// verify_release.mjs): unanchored, last match per file. Kept
// here as mutation evidence: it false-greens the prose cases
// the anchored predicate now rejects.
const OLD_VERDICT_RE = /VERDICT:\s*P0=(\d+)\s+P1=(\d+)(?:\s+P2=(\d+))?(?:\s+P3=(\d+))?/g;
function oldGatePasses(text: string): boolean {
  const matches = [...text.matchAll(OLD_VERDICT_RE)];
  if (matches.length === 0) return false;
  const last = matches[matches.length - 1]!;
  return Number(last[1]) === 0 && Number(last[2]) === 0;
}
function newGatePasses(text: string): boolean {
  return (
    verdictGateProblems([
      { file: "evidence/reviews/PROBE.md", verdict: parseAnchoredVerdict(text), recency: 1 },
    ]).length === 0
  );
}

const PROSE_AFTER_VERDICT = [
  "# Review",
  "",
  "VERDICT: P0=0 P1=1 P2=0 P3=0",
  "",
  "Note: an earlier round closed with the line VERDICT: P0=0 P1=0 quoted here in prose.",
].join("\n");
const CLEAN_VERDICT = ["# Review", "", "VERDICT: P0=0 P1=0 P2=2 P3=1"].join("\n");
const PROSE_ONLY = [
  "# Review",
  "",
  "This round discusses the earlier VERDICT: P0=0 P1=0 outcome but records no verdict of its own.",
].join("\n");
const OPEN_P1 = ["# Review", "", "VERDICT: P0=0 P1=2 P2=0 P3=0"].join("\n");

describe("FIX-T017 P1: anchored verdict gate (item 11)", () => {
  it("prose quotation after a P1=1 verdict no longer overrides it", () => {
    expect(parseAnchoredVerdict(PROSE_AFTER_VERDICT)).toEqual({ p0: 0, p1: 1, p2: 0, p3: 0 });
    expect(newGatePasses(PROSE_AFTER_VERDICT)).toBe(false);
    // Mutation evidence: the pre-T017 predicate false-greens.
    expect(oldGatePasses(PROSE_AFTER_VERDICT)).toBe(true);
  });

  it("a clean anchored verdict passes", () => {
    expect(parseAnchoredVerdict(CLEAN_VERDICT)).toEqual({ p0: 0, p1: 0, p2: 2, p3: 1 });
    expect(newGatePasses(CLEAN_VERDICT)).toBe(true);
    expect(oldGatePasses(CLEAN_VERDICT)).toBe(true);
  });

  it("prose-only text fails closed (no anchored verdict)", () => {
    expect(parseAnchoredVerdict(PROSE_ONLY)).toBeNull();
    expect(newGatePasses(PROSE_ONLY)).toBe(false);
    expect(oldGatePasses(PROSE_ONLY)).toBe(true); // old false green
    expect(verdictGateProblems([{ file: "x.md", verdict: null, recency: 1 }])).toEqual([
      "no anchored VERDICT line found under evidence/reviews/",
    ]);
  });

  it("an open P1 verdict fails under both predicates", () => {
    expect(newGatePasses(OPEN_P1)).toBe(false);
    expect(oldGatePasses(OPEN_P1)).toBe(false);
  });

  it("the last anchored line wins; P2/P3 default to null", () => {
    const text = "VERDICT: P0=1 P1=3\n\nrevised after fixes:\nVERDICT: P0=0 P1=0\n";
    expect(parseAnchoredVerdict(text)).toEqual({ p0: 0, p1: 0, p2: null, p3: null });
  });

  it("recency uses the git timestamp only on a clean probe", () => {
    expect(recencyFromGitResult({ status: 0, out: "1767225600\n" }, 999_000)).toBe(1767225600);
    // Non-git checkout: git fails and stderr noise folds into out.
    expect(
      recencyFromGitResult({ status: 128, out: "fatal: not a git repository\n" }, 123_456_789),
    ).toBe(123456);
    // Clean exit but non-numeric output still falls back.
    expect(recencyFromGitResult({ status: 0, out: "fatal: bad object\n" }, 2000)).toBe(2);
    expect(recencyFromGitResult({ status: 0, out: "" }, 2000)).toBe(2);
    expect(recencyFromGitResult(null, 2000)).toBe(2);
  });

  it("latest selection orders by recency, then file path; null verdicts ignored", () => {
    const { latest, count } = selectLatestVerdict([
      { file: "evidence/reviews/B.md", verdict: { p0: 0, p1: 0, p2: null, p3: null }, recency: 10 },
      { file: "evidence/reviews/A.md", verdict: { p0: 0, p1: 1, p2: null, p3: null }, recency: 10 },
      { file: "evidence/reviews/C.md", verdict: null, recency: 99 },
      { file: "evidence/reviews/D.md", verdict: { p0: 0, p1: 0, p2: 1, p3: 2 }, recency: 5 },
    ]);
    expect(count).toBe(3);
    expect(latest?.file).toBe("evidence/reviews/B.md");
    expect(selectLatestVerdict([]).latest).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// P2: RSI seed overflow on programmatic near-ceiling closes
// ---------------------------------------------------------------------------

const F = { type: "field", seriesId: "base", field: "close" } as const;
const node = (
  id: string,
  kind: IndicatorNode["kind"],
  period: number,
  input: IndicatorNode["input"] = F,
): IndicatorNode => ({ id, kind, period, input });

describe("FIX-T017 P2: RSI seed sums survive near-ceiling closes", () => {
  it("Codex case [0, 1e308, 0, 1e308, 5e307] reads RSI(4) ~57.14, not 100", () => {
    const closes = [0, 1e308, 0, 1e308, 5e307];
    const vals = computeIndicator(node("r", "RSI_WILDER", 4), closes);
    const expected = 100 - 300 / 7; // avgGain 5e307, avgLoss 3.75e307
    expect(vals[4]).not.toBeNull();
    expect(Math.abs((vals[4] as number) - expected)).toBeLessThanOrEqual(1e-9);
    const oracle = oracleRSI(closes, 4);
    expect(Math.abs((vals[4] as number) - (oracle[4] as number))).toBeLessThanOrEqual(1e-9);
  });

  it("a near-ceiling gain after the seed saturates RSI to 100 without overflow", () => {
    const closes = [0, 1, 0, 1, 1e308, 1e308];
    const vals = computeIndicator(node("r", "RSI_WILDER", 2), closes);
    expect(vals[2]).toBe(50);
    expect(vals[4]).toBe(100);
    expect(vals[5]).toBe(100);
  });

  it("opposite-extreme differences never yield NaN or hang", () => {
    // change = 1e308 - (-1e308) = Infinity (unrepresentable);
    // the finite-result defence must keep every output finite
    // or null.
    const vals = computeIndicator(node("r", "RSI_WILDER", 1), [-1e308, 1e308, 1e308, -1e308]);
    for (const v of vals) {
      expect(v === null || Number.isFinite(v)).toBe(true);
    }
  });

  it("validated-domain values are unchanged (flat-tail anchors)", () => {
    const closes = [100, 102, 101, 103, 102, 104, ...Array.from({ length: 6000 }, () => 104)];
    const vals = computeIndicator(node("r5", "RSI_WILDER", 5), closes);
    expect(vals[5]).toBe(75);
    expect(Math.abs((vals[vals.length - 1] as number) - 75)).toBeLessThanOrEqual(1e-9);
  });
});

// ---------------------------------------------------------------------------
// P2: consistent label rejection on malformed inputs
// ---------------------------------------------------------------------------

const T0 = Date.UTC(2026, 0, 5, 9, 30);
function mkBars(n: number, closeAt: (i: number) => number) {
  return Array.from({ length: n }, (_, i) => {
    const openAt = T0 + i * 60_000;
    const close = openAt + 60_000;
    return { openAt, closeAt: close, availableAt: close, close: closeAt(i) };
  });
}
function mkRaw(): Record<string, unknown> {
  const bars = mkBars(3, (i) => i + 1);
  const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base",
    evaluation: { start: iso(bars[0]!.openAt), end: iso(bars[bars.length - 1]!.closeAt) },
    series: [
      {
        id: "base",
        timeframe: "1m",
        bars: bars.map((b) => ({
          openAt: iso(b.openAt),
          closeAt: iso(b.closeAt),
          availableAt: iso(b.availableAt),
          close: b.close,
        })),
      },
    ],
    indicators: [
      { id: "s", kind: "SMA", input: { type: "field", seriesId: "base", field: "close" }, period: 1 },
    ],
    strategy: {
      requiredIndicators: ["s"],
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}
type RawShape = {
  schema: string;
  indicators: Array<{ kind: string; input: Record<string, unknown> }>;
  strategy: { signalTiming: string; executionTiming: string };
};
const codesAt = (errors: { code: string; path: string }[], path: string) =>
  errors.filter((e) => e.path === path).map((e) => e.code);

describe("FIX-T017 P2: oversized labels reject consistently with bounded diagnostics", () => {
  // Caps hardcoded (128 id / 64 timeframe / 256 label) so the
  // tests pin the contract independently of LIMITS.
  it("oversized input.type reports LABEL_TOO_LONG only, message bounded", () => {
    const raw = mkRaw() as unknown as RawShape;
    raw.indicators[0]!.input.type = "t".repeat(257);
    const v = validateInput(raw);
    expect(v.ok).toBe(false);
    expect(codesAt(v.errors, "indicators[0].input.type")).toEqual(["LABEL_TOO_LONG"]);
    for (const e of v.errors) {
      expect(e.message.length).toBeLessThan(200);
      expect(e.message).not.toContain("t".repeat(100));
    }
  });

  it("at-cap invalid input.type still reports INVALID_TYPE with a bounded preview", () => {
    const raw = mkRaw() as unknown as RawShape;
    raw.indicators[0]!.input.type = "t".repeat(256);
    const v = validateInput(raw);
    expect(codesAt(v.errors, "indicators[0].input.type")).toEqual(["INVALID_TYPE"]);
    const hit = v.errors.find((e) => e.path === "indicators[0].input.type")!;
    expect(hit.message).toContain("256 chars total");
    expect(hit.message.length).toBeLessThan(220);
  });

  it("short invalid input.type keeps the exact quoted value (back-compat)", () => {
    const raw = mkRaw() as unknown as RawShape;
    raw.indicators[0]!.input.type = "bogus";
    const v = validateInput(raw);
    const hit = v.errors.find((e) => e.path === "indicators[0].input.type")!;
    expect(hit.code).toBe("INVALID_TYPE");
    expect(hit.message).toContain('"bogus"');
  });

  it("oversized schema reports LABEL_TOO_LONG only (no SCHEMA_MISMATCH)", () => {
    const raw = mkRaw() as unknown as RawShape;
    raw.schema = "s".repeat(257);
    const v = validateInput(raw);
    expect(codesAt(v.errors, "schema")).toEqual(["LABEL_TOO_LONG"]);
  });

  it("oversized kind reports LABEL_TOO_LONG only (no INVALID_KIND)", () => {
    const raw = mkRaw() as unknown as RawShape;
    raw.indicators[0]!.kind = "K".repeat(257);
    const v = validateInput(raw);
    expect(codesAt(v.errors, "indicators[0].kind")).toEqual(["LABEL_TOO_LONG"]);
  });

  it("oversized field value reports LABEL_TOO_LONG only (no UNSUPPORTED_FIELD)", () => {
    const raw = mkRaw() as unknown as RawShape;
    raw.indicators[0]!.input.field = "f".repeat(257);
    const v = validateInput(raw);
    expect(codesAt(v.errors, "indicators[0].input.field")).toEqual(["LABEL_TOO_LONG"]);
  });

  it("oversized stray nodeId on a field input reports LABEL_TOO_LONG", () => {
    const raw = mkRaw() as unknown as RawShape;
    raw.indicators[0]!.input.nodeId = "n".repeat(129);
    const v = validateInput(raw);
    expect(codesAt(v.errors, "indicators[0].input.nodeId")).toEqual(["LABEL_TOO_LONG"]);
  });

  it("oversized stray seriesId on a node input reports LABEL_TOO_LONG", () => {
    const raw = mkRaw() as unknown as RawShape;
    raw.indicators[0]!.input = { type: "indicator", nodeId: "s", seriesId: "x".repeat(129) };
    const v = validateInput(raw);
    expect(codesAt(v.errors, "indicators[0].input.seriesId")).toEqual(["LABEL_TOO_LONG"]);
  });

  it("oversized signalTiming reports LABEL_TOO_LONG only", () => {
    const raw = mkRaw() as unknown as RawShape;
    raw.strategy.signalTiming = "b".repeat(257);
    const v = validateInput(raw);
    expect(codesAt(v.errors, "strategy.signalTiming")).toEqual(["LABEL_TOO_LONG"]);
    expect(codesAt(v.errors, "strategy.executionTiming")).toEqual([]);
  });

  it("the unmodified input still validates", () => {
    const v = validateInput(mkRaw());
    expect(v.ok, JSON.stringify(v.errors)).toBe(true);
  });
});
