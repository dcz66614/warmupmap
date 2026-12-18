// Built-in synthetic presets WM-A..WM-F (P051-T007).
//
// Each preset is a factory for a parsed WarmupInput produced by the
// deterministic generators in src/fixtures/synthetic.ts — the same code
// the independent Oracle fixtures use (tests/fixtures/generate.ts
// re-exports it), so a preset input is byte-identical to the T003
// fixture of the same name and its analyzeWarmup report matches the
// hand-derived truth table in evidence/tests/ORACLE_EXPECTED.md /
// oracle_outputs.json (asserted in tests/core/io.test.ts).
//
// Scenario set (PROJECT_BOOK section 8): WM-D and WM-F each have the
// variants the Oracle pins separately — WM-D15 (15-minute availability
// delay), WM-DCross (next-session availability), WM-F1 (insufficient
// history), WM-F2 (signal bar is the last bar, nothing to execute on),
// WM-F3 (gate effective only after the data ends, no signal bar).
//
// Factories build a fresh input on every call; callers may mutate the
// result without affecting later builds. (The synthetic builders
// share module-level indicator node objects between builds, so each
// factory deep-clones its result — values and digests are unchanged,
// object identity is per-call.) No randomness, no clock, no network:
// the same preset always yields a deep-equal input with the same
// inputDigest.

import type { WarmupInput } from "../core/types";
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
} from "./synthetic";

export type Preset = {
  /** Scenario id, matching evidence/tests/oracle_outputs.json keys. */
  id: string;
  /** Short display name for the preset picker. */
  name: string;
  /** One-line explanation of what the scenario demonstrates. */
  description: string;
  /** Build a fresh parsed input for this scenario. */
  build: () => WarmupInput;
};

/** Deep-clone a built input so preset factories are mutation-independent. */
function fresh(build: () => WarmupInput): () => WarmupInput {
  return () => structuredClone(build());
}

/** Preset loaded by default when the app opens (PROJECT_BOOK 4.1). */
export const DEFAULT_PRESET_ID = "WM-A";

export const PRESETS: readonly Preset[] = [
  {
    id: "WM-A",
    name: "WM-A · 30m + 1D SMA100, no warm-up history",
    description:
      "260 sessions of 30m base bars with a required daily SMA100 and no extra history: 1,299 of 3,380 evaluation bars (38.43%) are lost to warm-up; first signal bar 1299, first executable bar 1300.",
    build: fresh(buildWmA),
  },
  {
    id: "WM-B",
    name: "WM-B · WM-A with 100 warm-up sessions",
    description:
      "Same strategy as WM-A but 100 extra sessions precede the evaluation window, so warm-up loss inside the window is 0 bars (the next-bar-open execution lag is still reported separately).",
    build: fresh(buildWmB),
  },
  {
    id: "WM-C",
    name: "WM-C · Daily SMA100 + intraday SMA20 (AND gate)",
    description:
      "Two required indicators from different timeframes (1D SMA100 and 30m SMA20); the Strategy Gate takes the latest usable time, which is the daily branch, so the loss matches WM-A.",
    build: fresh(buildWmC),
  },
  {
    id: "WM-D15",
    name: "WM-D15 · Daily bars available 15 min after close",
    description:
      "Every daily bar becomes available 15 minutes after its close; the signal moves one base bar later than WM-A (1,300 lost bars), proving availability is never rounded to the bar grid.",
    build: fresh(buildWmD15),
  },
  {
    id: "WM-DCross",
    name: "WM-DCross · Daily bars available next session 10:15",
    description:
      "Each daily bar becomes available at 10:15 on the next session; the signal moves to bar 1301 (1,301 lost bars), proving a high-timeframe value is never used before its availableAt.",
    build: fresh(buildWmDCross),
  },
  {
    id: "WM-E",
    name: "WM-E · Indicator chain SMA20 → SMA10",
    description:
      "A chained SMA10 of an SMA20 on a 40-bar series: lookback propagates through the chain, first signal at bar 28, 28 of 40 bars lost.",
    build: fresh(buildWmE),
  },
  {
    id: "WM-F1",
    name: "WM-F1 · Insufficient history (50 daily bars, SMA100)",
    description:
      "Only 50 daily bars for a required daily SMA100: status INSUFFICIENT_HISTORY, every evaluation bar counts as lost, and no signal date is invented.",
    build: fresh(buildWmF1),
  },
  {
    id: "WM-F2",
    name: "WM-F2 · Signal bar is the last bar",
    description:
      "Data ends exactly at the first signal bar (index 1299 of 1,300): a signal exists but no next bar can execute, so status is NO_EXECUTABLE_BAR.",
    build: fresh(buildWmF2),
  },
  {
    id: "WM-F3",
    name: "WM-F3 · Gate effective after the data ends",
    description:
      "The defining daily bar becomes available only after the base series ends: no signal bar exists, status NO_EXECUTABLE_BAR with firstSignalBar null.",
    build: fresh(buildWmF3),
  },
];

/** Look up a preset by scenario id; undefined when the id is unknown. */
export function getPreset(id: string): Preset | undefined {
  return PRESETS.find((p) => p.id === id);
}
