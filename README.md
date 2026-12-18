# WarmupMap （预热窗）

WarmupMap answers a question that usually surfaces too late in a
backtest: how much of your evaluation window does indicator
warm-up eat before the strategy can trade at all?

You describe the strategy's indicators — SMA, SMA-seeded EMA, and
RSI-Wilder, possibly chained, possibly on several timeframes —
and WarmupMap works out when each indicator first becomes
defined, when it becomes usable under its declared stability
requirement, when the strategy can first signal, when it can
first execute, and how many evaluation bars are lost in between.
The built-in WM-A case is the motivating example: a 30-minute
strategy gated on a daily SMA100, with no history before the
evaluation window, loses 1,299 of its 3,380 evaluation bars
(38.43%) to warm-up. The first signal bar is 1299 and the first
executable bar is 1300. Feed the same strategy 100 extra
sessions of history (WM-B) and the loss drops to zero — that is
the kind of difference this tool exists to make visible before
you trust a backtest's sample size.

Everything runs locally in your browser. There is no server, no
account, no upload, and no telemetry; your bars never leave the
page. The analysis itself runs in a Web Worker so the UI stays
responsive on large inputs.

## Quick start

You need Node 24 (the version this project is developed and
tested on) and npm. From a fresh checkout:

```bash
npm ci            # install the exact locked dependencies
npm run dev       # start the dev server, then open the printed URL
```

The app opens on the WM-A preset, already computed. Pick another
preset, edit the indicators, or import your own data from the
data panel.

For a production build (a static bundle you can serve from any
static host or open from disk through a local server):

```bash
npm run build
npm run preview   # serve the built bundle locally
```

## Checking the project

```bash
npm run typecheck      # tsc --noEmit
npm run test           # 380 unit / oracle-parity / property tests (Vitest)
npm run test:e2e       # 22 Playwright tests: flows, offline, screenshots
npm run memory:gate    # adversarial memory shapes under a 512 MiB heap cap
npm run verify:release # release checklist (see below)
node scripts/benchmark.mjs   # core performance benchmark (writes to a temp dir)
```

`verify:release` walks the 14-item release checklist from the
implementation plan and prints a PASS/FAIL line per item; it
exits non-zero if anything fails. The benchmark times the core
analysis on the two reference workloads (50k base + 10k
informative bars + 32 indicator nodes, and a 10k/2k/16 tier),
30 runs each after warm-up, and reports wall-clock and CPU time
side by side.

## What you see

Three linked views, all driven by one report object so they
cannot disagree with each other:

- **Dependency graph** — the indicator DAG from data sources
  through indicator nodes to the Strategy Gate. Selecting a node
  highlights its upstream chain and downstream dependents, so
  you can trace which branch is holding the gate back.
- **Timeline** — each indicator's first-defined and first-usable
  instants on the base series' clock, plus the gate-effective
  time, the first signal bar, and the first executable bar.
  Availability uses consumption-window maxima of `availableAt`
  (ADR-002): a late-arriving bar only postpones values that
  actually consume it.
- **Loss map** — the evaluation window bar by bar: bars lost to
  warm-up, signal-eligible bars, and executable bars. The
  normal next-bar-open execution lag is reported separately and
  is never counted as warm-up loss.

Signals are evaluated at a base bar's close; execution is the
next base bar's open. The Strategy Gate is an AND over the
indicators you mark as required — cross-timeframe combination
happens only there, never inside an indicator chain.

## Input formats

**JSON** is the full-fidelity format, schema `warmupmap.spec/1`:
series with bars (`openAt`, `closeAt`, optional `availableAt`,
`close`), indicator nodes, the required set, and the evaluation
window. All times are ISO-8601 with a timezone; timezone-less
timestamps are rejected rather than guessed. The complete
contract, including every error code and implementation limit,
is in `docs/INPUT_CONTRACT.md`. Reports export as
`warmupmap.report/1` JSON, and inputs round-trip: re-importing
an exported input reproduces the same report, digest included.

**CSV** import takes one file per series with columns
`open_at, close_at, available_at, close` (exact lowercase
headers, any order; `open/high/low/volume` are accepted and
ignored, since v1 indicators read only `close`). You state each
file's series id and timeframe yourself — nothing about a
file's meaning is inferred. Indicator and strategy declarations
stay in the JSON shapes, pasted alongside the CSV files.
Indicator results also export as a flat CSV table.

Nine synthetic presets ship with the app (WM-A through WM-F3):
the headline warm-up case, the same case with history, an AND
gate across timeframes, two delayed-availability cases, an
indicator chain, and three ways a strategy can fail to produce
an executable bar. They are the fastest way to learn what the
report fields mean.

## Privacy

WarmupMap is a static page. Imported files are read into browser
memory, analysed in a Worker, and dropped when you close the
tab. Nothing is written to localStorage or IndexedDB, no network
request is made at runtime (the E2E suite verifies this with
the network blocked), and exports are files you save yourself.
If you serve the built bundle yourself, it works fully offline.

## Limits, honestly stated

v1 computes SMA, EMA, and RSI-Wilder only; indicator chains are
same-timeframe; there is no resampling and no exchange calendar.
Inputs are bounded (64 series, 500,000 bars total, 256
indicators, periods up to 10,000, `|close| <= 1e15`, 128 MiB
import text) and analyses whose estimated working set exceeds
256 MiB are rejected with a structured error instead of running
the tab out of memory. Windows is NOT_TESTED — development and
CI here run on Linux, and the docs say so rather than implying
otherwise. The full list, including the RSI flat-market
convention (RSI = 50 when both averages are zero) and the
numeric bounds of the SMA kernel, is in
`docs/KNOWN_LIMITATIONS.md`. Architecture and the reasoning
behind the time semantics live in `docs/ARCHITECTURE.md` and
`docs/ADR/`.

## License

MIT — see `LICENSE`. Third-party packages and their licenses
are listed in `THIRD_PARTY_NOTICES.md` (generated from the
lockfile by `scripts/generate_notices.mjs`). The product
specification is `PROJECT_BOOK.md`; the build plan and release
checklist are in `IMPLEMENTATION_PLAN.md`.
