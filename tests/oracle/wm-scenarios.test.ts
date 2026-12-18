// WM-A..WM-F fixed-scenario assertions (P051-T003).
//
// Expected values are hand-derived in evidence/tests/ORACLE_EXPECTED.md
// sections 3-8. The scenario outputs are also written to
// evidence/tests/oracle_outputs.json (deterministic content; regenerated
// identically on every run) as the machine-readable truth table for T005/T006
// parity tests.

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildWmA,
  buildWmB,
  buildWmC,
  buildWmD15,
  buildWmDCross,
  buildWmE,
  buildWmF1,
  buildWmF2,
  buildWmF3,
  sessionTimeMs,
  SESSION_OPEN_MINUTES,
  toRaw,
} from "../fixtures/generate";
import { analyzeOracle, type OracleReport } from "./oracle";
import type { WarmupInput } from "../../src/core/types";

const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.000Z$/, "Z");

const SCENARIOS: Array<{ name: string; build: () => WarmupInput }> = [
  { name: "WM-A", build: buildWmA },
  { name: "WM-B", build: buildWmB },
  { name: "WM-C", build: buildWmC },
  { name: "WM-D15", build: buildWmD15 },
  { name: "WM-DCross", build: buildWmDCross },
  { name: "WM-E", build: buildWmE },
  { name: "WM-F1", build: buildWmF1 },
  { name: "WM-F2", build: buildWmF2 },
  { name: "WM-F3", build: buildWmF3 },
];

function inputDigest(input: WarmupInput): string {
  return createHash("sha256").update(JSON.stringify(toRaw(input))).digest("hex");
}

function summarize(report: OracleReport): Record<string, unknown> {
  return {
    status: report.status,
    baseSeriesId: report.baseSeriesId,
    evaluation: { start: iso(report.evaluation.start), end: iso(report.evaluation.end) },
    strategyEffectiveAt:
      report.strategyEffectiveAt === null ? null : iso(report.strategyEffectiveAt),
    firstSignalBar:
      report.firstSignalBar === null
        ? null
        : { index: report.firstSignalBar.index, closeAt: iso(report.firstSignalBar.closeAt) },
    firstExecutableBar:
      report.firstExecutableBar === null
        ? null
        : { index: report.firstExecutableBar.index, openAt: iso(report.firstExecutableBar.openAt) },
    totalEvaluationBars: report.totalEvaluationBars,
    warmupLostBars: report.warmupLostBars,
    warmupLostRate: report.warmupLostRate,
    signalEligibleBars: report.signalEligibleBars,
    executableBars: report.executableBars,
    executionLagBars: report.executionLagBars,
    indicatorResults: report.indicatorResults.map((r) => ({
      id: r.id,
      kind: r.kind,
      timeframe: r.timeframe,
      period: r.period,
      firstDefinedIndex: r.firstDefinedIndex,
      usableIndex: r.usableIndex,
      firstDefinedAt: r.firstDefinedAt === null ? null : iso(r.firstDefinedAt),
      firstUsableAt: r.firstUsableAt === null ? null : iso(r.firstUsableAt),
      requiredHistoryBars: r.requiredHistoryBars,
      rootBarsToFirstDefined: r.rootBarsToFirstDefined,
      rootBarsToUsable: r.rootBarsToUsable,
      stabilityPolicy: r.stabilityPolicy,
      status: r.status,
    })),
  };
}

beforeAll(() => {
  const out: Record<string, unknown> = {
    generatedBy: "tests/oracle/wm-scenarios.test.ts (P051-T003)",
    conventions: [
      "C-RSI-CONST",
      "C-LOSS-NOSIGNAL",
      "C-STATUS-NOSIGNAL",
      "C-USABLE-OOR",
      "C-EXEC-SCOPE",
      "C-REQHIST",
      "C-AVAIL-WINDOWMAX",
      "C-STABLE-PROPAGATION",
      "C-FINITE-RESULT",
    ],
    scenarios: Object.fromEntries(
      SCENARIOS.map(({ name, build }) => {
        const input = build();
        return [name, { inputSha256: inputDigest(input), report: summarize(analyzeOracle(input)) }];
      }),
    ),
  };
  const path = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "evidence",
    "tests",
    "oracle_outputs.json",
  );
  writeFileSync(path, `${JSON.stringify(out, null, 2)}\n`, "utf8");
});

describe("fixture structure and determinism (MATH-07)", () => {
  it("WM-A has 260 sessions x 13 base bars and 260 daily bars", () => {
    const input = buildWmA();
    const base = input.series.find((s) => s.id === "base-30m") as NonNullable<
      (typeof input.series)[0]
    >;
    const daily = input.series.find((s) => s.id === "daily") as NonNullable<
      (typeof input.series)[0]
    >;
    expect(base.bars.length).toBe(3380);
    expect(daily.bars.length).toBe(260);
    expect(iso((base.bars[0] as { openAt: number }).openAt)).toBe("2026-01-05T09:30:00Z");
    expect(iso((daily.bars[99] as { closeAt: number }).closeAt)).toBe("2026-05-22T16:00:00Z");
  });

  it("regenerating every fixture yields identical digests and identical reports", () => {
    for (const { build } of SCENARIOS) {
      const a = build();
      const b = build();
      expect(inputDigest(a)).toBe(inputDigest(b));
      expect(JSON.stringify(summarize(analyzeOracle(a)))).toBe(
        JSON.stringify(summarize(analyzeOracle(b))),
      );
    }
  });

  it("session 100 (index 100) opens 2026-05-25T09:30:00Z", () => {
    expect(iso(sessionTimeMs(100, SESSION_OPEN_MINUTES))).toBe("2026-05-25T09:30:00Z");
  });
});

describe("WM-A / LOSS-01: 1299 / 3380 / 38.43%", () => {
  const report = analyzeOracle(buildWmA());

  it("daily SMA100 first defined at daily index 99, usable 2026-05-22T16:00:00Z", () => {
    const daily = report.indicatorResults[0] as NonNullable<(typeof report.indicatorResults)[0]>;
    expect(daily.firstDefinedIndex).toBe(99);
    expect(daily.usableIndex).toBe(99);
    expect(daily.rootBarsToFirstDefined).toBe(100);
    expect(iso(daily.firstUsableAt as number)).toBe("2026-05-22T16:00:00Z");
  });

  it("daily SMA100 value at index 99 equals the plain mean of daily closes 0..99", () => {
    const input = buildWmA();
    const dailySeries = input.series.find((s) => s.id === "daily") as NonNullable<
      (typeof input.series)[0]
    >;
    let sum = 0;
    for (let i = 0; i < 100; i += 1) sum += (dailySeries.bars[i] as { close: number }).close;
    const daily = report.indicatorResults[0] as NonNullable<(typeof report.indicatorResults)[0]>;
    expect(daily.values[99]).toBeCloseTo(sum / 100, 9);
    expect(daily.values[98]).toBeNull();
  });

  it("signal bar is index 1299 (99*13+12), executable bar is index 1300", () => {
    expect(report.status).toBe("READY");
    expect(iso(report.strategyEffectiveAt as number)).toBe("2026-05-22T16:00:00Z");
    expect(report.firstSignalBar?.index).toBe(1299);
    expect(iso(report.firstSignalBar?.closeAt as number)).toBe("2026-05-22T16:00:00Z");
    expect(report.firstExecutableBar?.index).toBe(1300);
    expect(iso(report.firstExecutableBar?.openAt as number)).toBe("2026-05-25T09:30:00Z");
    expect(report.executionLagBars).toBe(1); // TIME-03: next bar, not the signal bar
  });

  it("sample loss is 1299 of 3380 (38.43%)", () => {
    expect(report.totalEvaluationBars).toBe(3380);
    expect(report.warmupLostBars).toBe(1299);
    expect(report.warmupLostRate).toBeCloseTo(1299 / 3380, 12);
    expect((report.warmupLostRate * 100).toFixed(2)).toBe("38.43");
    expect(report.signalEligibleBars).toBe(2081);
    expect(report.executableBars).toBe(2080);
  });
});

describe("WM-B / LOSS-02 + LOSS-03: warm-up history before the window loses 0", () => {
  const report = analyzeOracle(buildWmB());

  it("signal and executable bars precede or open the window; lost = 0", () => {
    // §8.2 literal (FIX-T012-R N18): the evaluation window is the
    // WM-A window (sessions 0..259 from 2026-01-05); the 100
    // warm-up sessions are calendar sessions -100..-1 before it.
    const input = buildWmB();
    expect(iso(input.evaluation.start)).toBe("2026-01-05T09:30:00Z");
    expect(report.status).toBe("READY");
    expect(report.totalEvaluationBars).toBe(3380);
    expect(report.warmupLostBars).toBe(0);
    expect(report.warmupLostRate).toBe(0);
    expect(report.firstSignalBar?.index).toBe(1299);
    expect(iso(report.firstSignalBar?.closeAt as number)).toBe("2026-01-02T16:00:00Z");
    expect(report.firstExecutableBar?.index).toBe(1300);
    expect(iso(report.firstExecutableBar?.openAt as number)).toBe("2026-01-05T09:30:00Z");
    expect(report.signalEligibleBars).toBe(3380);
    expect(report.executableBars).toBe(3380);
    expect(report.executionLagBars).toBe(1);
    // T_effective is the close of calendar session -1 (the Friday
    // before the window), so the gate is already effective when
    // the window opens.
    expect(iso(report.strategyEffectiveAt as number)).toBe("2026-01-02T16:00:00Z");
    const daily = report.indicatorResults[0] as NonNullable<(typeof report.indicatorResults)[0]>;
    expect(daily.firstDefinedIndex).toBe(99);
    expect(iso(daily.firstUsableAt as number)).toBe("2026-01-02T16:00:00Z");
  });
});

describe("WM-C / MATH-06: Strategy Gate takes the latest firstUsableAt", () => {
  const report = analyzeOracle(buildWmC());

  it("30m SMA20 is usable 2026-01-06T13:00:00Z, daily dominates the gate", () => {
    const intraday = report.indicatorResults.find((r) => r.id === "intraday-sma-20") as NonNullable<
      (typeof report.indicatorResults)[0]
    >;
    const daily = report.indicatorResults.find((r) => r.id === "daily-sma-100") as NonNullable<
      (typeof report.indicatorResults)[0]
    >;
    expect(intraday.firstDefinedIndex).toBe(19);
    expect(iso(intraday.firstUsableAt as number)).toBe("2026-01-06T13:00:00Z");
    expect(iso(daily.firstUsableAt as number)).toBe("2026-05-22T16:00:00Z");
    expect(report.strategyEffectiveAt).toBe(daily.firstUsableAt);
    expect(report.strategyEffectiveAt as number).toBeGreaterThan(intraday.firstUsableAt as number);
  });

  it("signal, execution and loss equal WM-A exactly", () => {
    const a = analyzeOracle(buildWmA());
    expect(report.firstSignalBar).toEqual(a.firstSignalBar);
    expect(report.firstExecutableBar).toEqual(a.firstExecutableBar);
    expect(report.warmupLostBars).toBe(1299);
    expect(report.totalEvaluationBars).toBe(3380);
    expect(report.signalEligibleBars).toBe(2081);
    expect(report.executableBars).toBe(2080);
  });
});

describe("WM-D / TIME-01 + TIME-02: delayed daily availability postpones the signal", () => {
  it("WM-D15 (+15min): signal moves to index 1300, lost 1300", () => {
    const input = buildWmD15();
    const report = analyzeOracle(input);
    expect(iso(report.strategyEffectiveAt as number)).toBe("2026-05-22T16:15:00Z");
    expect(report.firstSignalBar?.index).toBe(1300);
    expect(iso(report.firstSignalBar?.closeAt as number)).toBe("2026-05-25T10:00:00Z");
    expect(report.firstExecutableBar?.index).toBe(1301);
    expect(iso(report.firstExecutableBar?.openAt as number)).toBe("2026-05-25T10:00:00Z");
    expect(report.warmupLostBars).toBe(1300);
    expect(report.warmupLostRate).toBeCloseTo(1300 / 3380, 12);
    expect(report.signalEligibleBars).toBe(2080);
    expect(report.executableBars).toBe(2079);
    // No look-ahead: the previous base bar closes before T_effective.
    const base = input.series.find((s) => s.id === "base-30m") as NonNullable<
      (typeof input.series)[0]
    >;
    expect((base.bars[1299] as { closeAt: number }).closeAt).toBeLessThan(
      report.strategyEffectiveAt as number,
    );
    expect((base.bars[1300] as { closeAt: number }).closeAt).toBeGreaterThanOrEqual(
      report.strategyEffectiveAt as number,
    );
  });

  it("WM-DCross (next session 10:15): signal moves to index 1301, lost 1301", () => {
    const report = analyzeOracle(buildWmDCross());
    expect(iso(report.strategyEffectiveAt as number)).toBe("2026-05-25T10:15:00Z");
    expect(report.firstSignalBar?.index).toBe(1301);
    expect(iso(report.firstSignalBar?.closeAt as number)).toBe("2026-05-25T10:30:00Z");
    expect(report.firstExecutableBar?.index).toBe(1302);
    expect(iso(report.firstExecutableBar?.openAt as number)).toBe("2026-05-25T10:30:00Z");
    expect(report.warmupLostBars).toBe(1301);
    expect(report.signalEligibleBars).toBe(2079);
    expect(report.executableBars).toBe(2078);
    expect(report.executionLagBars).toBe(1);
  });
});

describe("WM-E / MATH-04: SMA20 -> SMA10 chain on the generated fixture", () => {
  it("chain first defined at index 28 with value 15; signal 28, exec 29, lost 28/40", () => {
    const report = analyzeOracle(buildWmE());
    const chain = report.indicatorResults.find((r) => r.id === "sma-10-of-sma-20") as NonNullable<
      (typeof report.indicatorResults)[0]
    >;
    expect(chain.firstDefinedIndex).toBe(28);
    // C-REQHIST (FIX-T012-3): root-coordinate requirement is 29.
    expect(chain.requiredHistoryBars).toBe(29);
    expect(chain.values[28]).toBeCloseTo(15, 12);
    expect(chain.values[27]).toBeNull();
    expect(report.status).toBe("READY");
    expect(report.firstSignalBar?.index).toBe(28);
    expect(report.firstExecutableBar?.index).toBe(29);
    expect(report.totalEvaluationBars).toBe(40);
    expect(report.warmupLostBars).toBe(28);
    expect(report.warmupLostRate).toBeCloseTo(0.7, 12);
    expect(report.signalEligibleBars).toBe(12);
    expect(report.executableBars).toBe(11);
  });
});

describe("WM-F: report-status truths for insufficient data", () => {
  it("WM-F1 / TIME-05: 50 daily bars for SMA100 -> INSUFFICIENT_HISTORY, no invented times", () => {
    const report = analyzeOracle(buildWmF1());
    expect(report.status).toBe("INSUFFICIENT_HISTORY");
    expect(report.strategyEffectiveAt).toBeNull();
    expect(report.firstSignalBar).toBeNull();
    expect(report.firstExecutableBar).toBeNull();
    expect(report.totalEvaluationBars).toBe(650);
    expect(report.warmupLostBars).toBe(650); // C-LOSS-NOSIGNAL
    expect(report.warmupLostRate).toBe(1);
    expect(report.signalEligibleBars).toBe(0);
    expect(report.executableBars).toBe(0);
    expect(report.executionLagBars).toBeNull();
    const daily = report.indicatorResults[0] as NonNullable<(typeof report.indicatorResults)[0]>;
    expect(daily.status).toBe("INSUFFICIENT_HISTORY");
    expect(daily.firstDefinedIndex).toBeNull();
    expect(daily.usableIndex).toBeNull();
    expect(daily.firstDefinedAt).toBeNull();
    expect(daily.firstUsableAt).toBeNull();
  });

  it("WM-F2 / LOSS-04: signal bar is the last bar -> NO_EXECUTABLE_BAR", () => {
    const report = analyzeOracle(buildWmF2());
    expect(report.status).toBe("NO_EXECUTABLE_BAR");
    expect(iso(report.strategyEffectiveAt as number)).toBe("2026-05-22T16:00:00Z");
    expect(report.firstSignalBar?.index).toBe(1299);
    expect(report.firstExecutableBar).toBeNull();
    expect(report.totalEvaluationBars).toBe(1300);
    expect(report.warmupLostBars).toBe(1299);
    expect(report.warmupLostRate).toBeCloseTo(1299 / 1300, 12);
    expect(report.signalEligibleBars).toBe(1);
    expect(report.executableBars).toBe(0);
    expect(report.executionLagBars).toBeNull();
  });

  it("WM-F3: T_effective after the base series ends -> NO_EXECUTABLE_BAR, signal null", () => {
    const report = analyzeOracle(buildWmF3());
    expect(report.status).toBe("NO_EXECUTABLE_BAR"); // C-STATUS-NOSIGNAL
    expect(iso(report.strategyEffectiveAt as number)).toBe("2026-05-25T10:15:00Z");
    expect(report.firstSignalBar).toBeNull();
    expect(report.firstExecutableBar).toBeNull();
    expect(report.totalEvaluationBars).toBe(1300);
    expect(report.warmupLostBars).toBe(1300);
    expect(report.warmupLostRate).toBe(1);
    expect(report.signalEligibleBars).toBe(0);
    expect(report.executableBars).toBe(0);
  });
});
