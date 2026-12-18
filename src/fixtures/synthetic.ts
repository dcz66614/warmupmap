// Deterministic synthetic scenario generators for WM-A..WM-F.
//
// Provenance: written as tests/fixtures/generate.ts in P051-T003 (the
// independent-Oracle fixture set) and migrated verbatim into
// src/fixtures/synthetic.ts in P051-T007 so the shipped presets
// (src/fixtures/presets.ts) and the Oracle tests share ONE generation
// implementation. tests/fixtures/generate.ts is now a pure re-export of
// this module; there is no second copy of the generation logic, so preset
// inputs are byte-identical to the T003 fixtures by construction (the
// SHA-256 digests in evidence/tests/oracle_outputs.json still pin them).
//
// Every fixture is a pure function of the constants below: no randomness, no
// clock, no I/O. Regenerating a fixture always yields byte-identical JSON
// (asserted in tests/oracle/wm-scenarios.test.ts via SHA-256 digests recorded
// in evidence/tests/oracle_outputs.json).
//
// Synthetic session timetable (PROJECT_BOOK section 8.1): sessions are
// consecutive weekdays (Mon-Fri) starting Monday 2026-01-05, 09:30-16:00 UTC,
// 13 bars of 30 minutes per session, one daily bar per session spanning
// 09:30-16:00. No holidays, no DST; the timetable is a synthetic scaffold,
// not an exchange calendar.
//
// Close prices (index truth does not depend on them; they exist so numeric
// indicator values are well defined):
//   baseClose(i) = round2(100 + 4*sin(i/9) + (i mod 97)*0.07),  i = global
//                  30m bar index within the fixture's base series.
//   dailyClose(s) = baseClose(s*13 + 12)  (the session's last 30m close).

import type {
  Bar,
  IndicatorNode,
  RawWarmupInput,
  Series,
  WarmupInput,
} from "../core/types";

export const MINUTE_MS = 60_000;
export const BARS_PER_SESSION = 13;
export const SESSION_OPEN_MINUTES = 9 * 60 + 30; // 09:30 UTC
export const SESSION_CLOSE_MINUTES = 16 * 60; // 16:00 UTC

const FIRST_SESSION_DAY_UTC = Date.UTC(2026, 0, 5); // Monday 2026-01-05
const DAY_MS = 24 * 60 * MINUTE_MS;

// Memoized session-day table (P051-T007): sessionDayMs is a pure
// function of `s`, so caching changes no value — generated fixtures
// stay byte-identical (oracle digests unchanged) — but avoids
// re-walking the calendar from 2026-01-05 on every call, which made
// repeated fixture builds quadratic.
const sessionDayCache: number[] = [];
let nextCandidateDay = FIRST_SESSION_DAY_UTC;
// Sessions before session 0 (FIX-T012-R N18: WM-B warm-up history
// precedes the unchanged WM-A window). negSessionDayCache[k] is
// session -(k+1).
const negSessionDayCache: number[] = [];
let prevCandidateDay = FIRST_SESSION_DAY_UTC;

/** UTC midnight (epoch ms) of synthetic session `s` (0-based, weekdays only; negative s counts sessions before session 0). */
export function sessionDayMs(s: number): number {
  if (s >= 0) {
    while (sessionDayCache.length <= s) {
      const weekday = new Date(nextCandidateDay).getUTCDay(); // 0=Sun .. 6=Sat
      if (weekday >= 1 && weekday <= 5) sessionDayCache.push(nextCandidateDay);
      nextCandidateDay += DAY_MS;
    }
    return sessionDayCache[s] as number;
  }
  const k = -s - 1;
  while (negSessionDayCache.length <= k) {
    prevCandidateDay -= DAY_MS;
    const weekday = new Date(prevCandidateDay).getUTCDay();
    if (weekday >= 1 && weekday <= 5) negSessionDayCache.push(prevCandidateDay);
  }
  return negSessionDayCache[k] as number;
}

/** Epoch ms of `minutesOfDay` UTC on synthetic session `s`. */
export function sessionTimeMs(s: number, minutesOfDay: number): number {
  return sessionDayMs(s) + minutesOfDay * MINUTE_MS;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

/** Deterministic synthetic 30m close for global base-bar index `i` (negative i = warm-up bars before session 0; the modulo is Euclidean so i >= 0 values are unchanged). */
export function baseClose(i: number): number {
  return round2(100 + 4 * Math.sin(i / 9) + (((i % 97) + 97) % 97) * 0.07);
}

export type DailyAvailability = (session: number, closeAt: number) => number;

const dailyAvailableAtClose: DailyAvailability = (_s, closeAt) => closeAt;

function buildSessionSeries(
  sessionCount: number,
  dailyAvailability: DailyAvailability,
  firstSessionIndex = 0,
): { base: Series; daily: Series } {
  const baseBars: Bar[] = [];
  const dailyBars: Bar[] = [];
  for (let s = 0; s < sessionCount; s += 1) {
    // Calendar session index (0 = 2026-01-05); negative values are
    // warm-up sessions before the WM-A window (FIX-T012-R N18).
    // Closes key off the calendar index, so WM-B's in-window bars
    // are identical to WM-A's.
    const rel = firstSessionIndex + s;
    for (let k = 0; k < BARS_PER_SESSION; k += 1) {
      const i = rel * BARS_PER_SESSION + k;
      const openAt = sessionTimeMs(rel, SESSION_OPEN_MINUTES + 30 * k);
      const closeAt = openAt + 30 * MINUTE_MS;
      baseBars.push({ openAt, closeAt, availableAt: closeAt, close: baseClose(i) });
    }
    const dailyOpenAt = sessionTimeMs(rel, SESSION_OPEN_MINUTES);
    const dailyCloseAt = sessionTimeMs(rel, SESSION_CLOSE_MINUTES);
    dailyBars.push({
      openAt: dailyOpenAt,
      closeAt: dailyCloseAt,
      availableAt: dailyAvailability(s, dailyCloseAt),
      close: baseClose(rel * BARS_PER_SESSION + (BARS_PER_SESSION - 1)),
    });
  }
  return {
    base: { id: "base-30m", timeframe: "30m", bars: baseBars },
    daily: { id: "daily", timeframe: "1D", bars: dailyBars },
  };
}

const dailySma100: IndicatorNode = {
  id: "daily-sma-100",
  kind: "SMA",
  input: { type: "field", seriesId: "daily", field: "close" },
  period: 100,
};

const intradaySma20: IndicatorNode = {
  id: "intraday-sma-20",
  kind: "SMA",
  input: { type: "field", seriesId: "base-30m", field: "close" },
  period: 20,
};

function makeInput(args: {
  series: Series[];
  indicators: IndicatorNode[];
  requiredIndicators: string[];
  evaluation: { start: number; end: number };
}): WarmupInput {
  return {
    schema: "warmupmap.spec/1",
    baseSeriesId: "base-30m",
    evaluation: args.evaluation,
    series: args.series,
    indicators: args.indicators,
    strategy: {
      requiredIndicators: args.requiredIndicators,
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}

function fullWindow(base: Series): { start: number; end: number } {
  const first = base.bars[0] as Bar;
  const last = base.bars[base.bars.length - 1] as Bar;
  return { start: first.openAt, end: last.closeAt };
}

/** WM-A: 260 sessions, daily SMA100 required, evaluation covers all 3,380 bars. */
export function buildWmA(): WarmupInput {
  const { base, daily } = buildSessionSeries(260, dailyAvailableAtClose);
  return makeInput({
    series: [base, daily],
    indicators: [dailySma100],
    requiredIndicators: ["daily-sma-100"],
    evaluation: fullWindow(base),
  });
}

/**
 * WM-B (PROJECT_BOOK 8.2 literal, FIX-T012-R N18): the evaluation
 * window is UNCHANGED from WM-A (sessions 0..259, from 2026-01-05);
 * 100 warm-up sessions (calendar sessions -100..-1) precede it, so
 * the daily SMA100 is already defined before the window opens.
 * Global indices: signal bar 1299 (session -1's last bar, closing
 * 2026-01-02T16:00:00Z), executable bar 1300 (2026-01-05 open),
 * warm-up loss inside the window 0 of 3,380.
 */
export function buildWmB(): WarmupInput {
  const { base, daily } = buildSessionSeries(360, dailyAvailableAtClose, -100);
  return makeInput({
    series: [base, daily],
    indicators: [dailySma100],
    requiredIndicators: ["daily-sma-100"],
    evaluation: {
      start: sessionTimeMs(0, SESSION_OPEN_MINUTES),
      end: sessionTimeMs(259, SESSION_CLOSE_MINUTES),
    },
  });
}

/** WM-C: WM-A plus a required 30m SMA20; the Strategy Gate takes the latest. */
export function buildWmC(): WarmupInput {
  const { base, daily } = buildSessionSeries(260, dailyAvailableAtClose);
  return makeInput({
    series: [base, daily],
    indicators: [dailySma100, intradaySma20],
    requiredIndicators: ["daily-sma-100", "intraday-sma-20"],
    evaluation: fullWindow(base),
  });
}

/** WM-D variant 1: every daily bar becomes available 15 minutes after close. */
export function buildWmD15(): WarmupInput {
  const { base, daily } = buildSessionSeries(260, (_s, closeAt) => closeAt + 15 * MINUTE_MS);
  return makeInput({
    series: [base, daily],
    indicators: [dailySma100],
    requiredIndicators: ["daily-sma-100"],
    evaluation: fullWindow(base),
  });
}

/**
 * WM-D variant 2 (cross-session delay): daily bar of session s becomes
 * available at 10:15 UTC on session s+1.
 */
export function buildWmDCross(): WarmupInput {
  const { base, daily } = buildSessionSeries(260, (s) => sessionTimeMs(s + 1, 10 * 60 + 15));
  return makeInput({
    series: [base, daily],
    indicators: [dailySma100],
    requiredIndicators: ["daily-sma-100"],
    evaluation: fullWindow(base),
  });
}

/**
 * WM-E: indicator chain SMA20 -> SMA10 on a single 40-bar 30m series
 * (contiguous 30-minute steps from 2026-01-05T09:30Z; closes are the
 * arithmetic sequence 1..40 so chain values are hand-checkable).
 */
export function buildWmE(): WarmupInput {
  const bars: Bar[] = [];
  for (let i = 0; i < 40; i += 1) {
    const openAt = sessionTimeMs(0, SESSION_OPEN_MINUTES) + i * 30 * MINUTE_MS;
    const closeAt = openAt + 30 * MINUTE_MS;
    bars.push({ openAt, closeAt, availableAt: closeAt, close: i + 1 });
  }
  const base: Series = { id: "base-30m", timeframe: "30m", bars };
  return makeInput({
    series: [base],
    indicators: [
      {
        id: "sma-20",
        kind: "SMA",
        input: { type: "field", seriesId: "base-30m", field: "close" },
        period: 20,
      },
      {
        id: "sma-10-of-sma-20",
        kind: "SMA",
        input: { type: "indicator", nodeId: "sma-20" },
        period: 10,
      },
    ],
    requiredIndicators: ["sma-10-of-sma-20"],
    evaluation: fullWindow(base),
  });
}

/** WM-F1: only 50 daily bars for a required daily SMA100 (insufficient history). */
export function buildWmF1(): WarmupInput {
  const { base, daily } = buildSessionSeries(50, dailyAvailableAtClose);
  return makeInput({
    series: [base, daily],
    indicators: [dailySma100],
    requiredIndicators: ["daily-sma-100"],
    evaluation: fullWindow(base),
  });
}

/**
 * WM-F2: WM-A truncated so the first signal bar (index 1299) is the last base
 * bar: 100 sessions of base bars, 100 daily bars. No next bar exists to
 * execute on.
 */
export function buildWmF2(): WarmupInput {
  const { base, daily } = buildSessionSeries(100, dailyAvailableAtClose);
  return makeInput({
    series: [base, daily],
    indicators: [dailySma100],
    requiredIndicators: ["daily-sma-100"],
    evaluation: fullWindow(base),
  });
}

/**
 * WM-F3: like WM-F2 but the defining daily bar is available only on the next
 * session (10:15), after the base series has ended: no signal bar exists.
 */
export function buildWmF3(): WarmupInput {
  const { base, daily } = buildSessionSeries(100, (s) => sessionTimeMs(s + 1, 10 * 60 + 15));
  return makeInput({
    series: [base, daily],
    indicators: [dailySma100],
    requiredIndicators: ["daily-sma-100"],
    evaluation: fullWindow(base),
  });
}

/** Hand-computed small price sequence for SMA5 / EMA5 / RSI5 (see ORACLE_EXPECTED.md). */
export const SMALL_PRICES: readonly number[] = [
  10, 12, 11, 13, 12, 14, 13, 15, 14, 16, 15, 17, 16, 19, 17,
];

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.000Z$/, "Z");
}

/**
 * Serialize a generated core input back to the raw `warmupmap.spec/1` JSON
 * exchange shape. Formatting only (epoch ms -> ISO-8601); no validation or
 * production logic is involved, so digests over this form pin the fixtures
 * independently of validate.ts.
 */
export function toRaw(input: WarmupInput): RawWarmupInput {
  return {
    schema: "warmupmap.spec/1",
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
          ? { seriesId: n.input.seriesId, field: "close" as const }
          : { nodeId: n.input.nodeId },
      period: n.period,
      ...(n.minHistoryBars !== undefined ? { minHistoryBars: n.minHistoryBars } : {}),
    })),
    strategy: {
      requiredIndicators: [...input.strategy.requiredIndicators],
      signalTiming: "bar_close",
      executionTiming: "next_bar_open",
    },
  };
}
