// P051-T009: layout consistency between the Timeline/LossMap UI
// geometry and the core JSON report. The components must display
// report values verbatim; these tests pin the pure layout functions
// against the WM scenario reports (PROJECT_BOOK section 8).
import { describe, expect, it } from "vitest";
import { analyzeWarmup } from "../../src/core/analyze";
import { getPreset } from "../../src/fixtures/presets";
import { buildTimelineLayout } from "../../src/ui/Timeline";
import {
  buildLossColumns,
  buildLossSegments,
  evaluationBarIndices,
  MAX_LOSS_COLUMNS,
} from "../../src/ui/LossMap";

const PLOT = 780;

function scenario(id: string) {
  const preset = getPreset(id);
  if (!preset) throw new Error(`unknown preset ${id}`);
  const input = preset.build();
  const report = analyzeWarmup(input);
  return { input, report };
}

describe("WM-A timeline layout matches the report", () => {
  const { input, report } = scenario("WM-A");
  const layout = buildTimelineLayout(input, report, PLOT);

  it("signal marker is bar 1299 closing 2026-05-22T16:00:00Z", () => {
    expect(layout.gate.signal?.index).toBe(1299);
    expect(new Date(layout.gate.signal?.closeAt as number).toISOString()).toBe(
      "2026-05-22T16:00:00.000Z",
    );
  });

  it("executable marker is bar 1300, after the signal marker", () => {
    expect(layout.gate.executable?.index).toBe(1300);
    expect(layout.gate.executable?.x).toBeGreaterThan(layout.gate.signal?.x as number);
    expect(layout.gate.effective?.time).toBe(report.strategyEffectiveAt);
  });

  it("daily SMA100 defined and usable markers sit at the real availableAt", () => {
    const row = layout.rows.find((r) => r.id === "daily-sma-100");
    expect(row?.defined?.ownIndex).toBe(99);
    expect(row?.usable?.ownIndex).toBe(99);
    expect(new Date(row?.usable?.time as number).toISOString()).toBe(
      "2026-05-22T16:00:00.000Z",
    );
  });

  it("warm-up shadow covers exactly the lost bars, ending at bar 1298 close (N15)", () => {
    expect(layout.warmupShadow).not.toBeNull();
    expect(layout.warmupShadow?.kind).toBe("lost");
    expect(layout.warmupShadow?.x0).toBeCloseTo(layout.windowStartX, 6);
    // Ends at the last lost bar's close (bar 1298), strictly
    // before the signal marker — the signal bar is not shaded.
    const base = input.series.find((s2) => s2.id === input.baseSeriesId);
    const bar1298 = base?.bars[1298] as { closeAt: number };
    expect(layout.warmupShadow?.x1).toBeCloseTo(layout.x(bar1298.closeAt), 6);
    expect(layout.warmupShadow?.x1 as number).toBeLessThan(layout.gate.signal?.x as number);
    expect(layout.preWindow).toBeNull();
  });
});

describe("WM-B: warm-up history before the window, zero in-window loss", () => {
  const { input, report } = scenario("WM-B");
  const layout = buildTimelineLayout(input, report, PLOT);

  it("pre-window region exists and there is no in-window shadow", () => {
    expect(layout.preWindow).not.toBeNull();
    expect((layout.preWindow?.x1 as number) - (layout.preWindow?.x0 as number)).toBeGreaterThan(0);
    expect(layout.warmupShadow).toBeNull();
  });

  it("signal/exec markers still come from the report (1299/1300, pre-window)", () => {
    expect(layout.gate.signal?.index).toBe(1299);
    expect(layout.gate.executable?.index).toBe(1300);
    expect(layout.gate.signal?.x).toBeLessThan(layout.windowStartX);
  });
});

describe("WM-D15: 15-minute availability delay moves the signal to 1300", () => {
  const { input, report } = scenario("WM-D15");
  const layout = buildTimelineLayout(input, report, PLOT);

  it("signal marker index is 1300 and effective precedes its close", () => {
    expect(layout.gate.signal?.index).toBe(1300);
    expect(new Date(layout.gate.effective?.time as number).toISOString()).toBe(
      "2026-05-22T16:15:00.000Z",
    );
    expect(layout.gate.awaitingBarClose).toBe(true);
  });
});

describe("WM-F2: signal exists, no executable bar is invented", () => {
  const { input, report } = scenario("WM-F2");
  const layout = buildTimelineLayout(input, report, PLOT);

  it("signal marker present, executable marker null", () => {
    expect(report.status).toBe("NO_EXECUTABLE_BAR");
    expect(layout.gate.signal).not.toBeNull();
    expect(layout.gate.executable).toBeNull();
  });
});

describe("loss segments are the report counts verbatim", () => {
  it("WM-A: lost fraction is 1299/3380 and segments sum to the total", () => {
    const { report } = scenario("WM-A");
    const segs = buildLossSegments(report);
    expect(segs[0]?.count).toBe(1299);
    expect(segs[0]?.fraction).toBeCloseTo(1299 / 3380, 12);
    expect(segs.reduce((a, s) => a + s.count, 0)).toBe(3380);
    // The 1-bar next-bar-open lag is its own segment, never lost.
    expect(segs[1]?.count).toBe(report.signalEligibleBars - report.executableBars);
    expect(segs[1]?.count).toBe(1);
    expect(segs[2]?.count).toBe(2080);
  });

  it("WM-B: lost segment width is exactly 0", () => {
    const { report } = scenario("WM-B");
    const segs = buildLossSegments(report);
    expect(segs[0]?.count).toBe(0);
    expect(segs[0]?.fraction).toBe(0);
    expect(segs[2]?.count).toBe(3380);
  });

  it("WM-D15: lost is 1300 of 3380", () => {
    const { report } = scenario("WM-D15");
    expect(buildLossSegments(report)[0]?.fraction).toBeCloseTo(1300 / 3380, 12);
  });
});

describe("loss columns aggregate but stay anchored to real bars", () => {
  it("WM-A: columns capped, cover the window, locate real base indices", () => {
    const { input, report } = scenario("WM-A");
    const cols = buildLossColumns(input, report, 624);
    expect(cols.length).toBeLessThanOrEqual(MAX_LOSS_COLUMNS);
    expect(cols.length).toBeGreaterThan(100);
    expect(cols[0]?.from).toBe(0);
    expect(cols[cols.length - 1]?.to).toBe(3380);
    expect(cols[0]?.baseIndex).toBe(0);
    expect(cols[0]?.segments).toEqual([
      expect.objectContaining({ kind: "lost", from: 0 }),
    ]);
    const lastCol = cols[cols.length - 1];
    expect(lastCol?.segments[lastCol.segments.length - 1]?.kind).toBe("executable");
    // Column shares tile the window and reproduce the report
    // counts bar-for-bar (N17).
    const totals = { lost: 0, awaitingExec: 0, executable: 0 };
    for (const c of cols) {
      expect(c.segments[0]?.from).toBe(c.from);
      expect(c.segments[c.segments.length - 1]?.to).toBe(c.to);
      for (const share of c.segments) totals[share.kind] += share.to - share.from;
    }
    expect(totals.lost).toBe(report.warmupLostBars);
    expect(totals.awaitingExec).toBe(report.signalEligibleBars - report.executableBars);
    expect(totals.executable).toBe(report.executableBars);
    // Columns are contiguous and non-overlapping.
    for (let i = 1; i < cols.length; i++) {
      expect(cols[i]?.from).toBe(cols[i - 1]?.to);
    }
  });

  it("WM-B: first column locates the first in-window bar (base #1300)", () => {
    const { input, report } = scenario("WM-B");
    const evalIdx = evaluationBarIndices(input);
    expect(evalIdx.length).toBe(3380);
    expect(evalIdx[0]).toBe(1300);
    const cols = buildLossColumns(input, report, 624);
    expect(cols[0]?.baseIndex).toBe(1300);
    expect(cols.every((c) => c.segments.every((s2) => s2.kind !== "lost"))).toBe(true);
  });
});
