# ADR-003 — Stability propagates: usable values consume only stable parent values

Status: accepted (FIX-T012-R N5 adjudication, 2026-12-14)
Scope: `src/core/availability.ts`, `src/core/validate.ts`,
`tests/oracle/oracle.ts`, Oracle conventions C-STABLE-PROPAGATION /
C-REQHIST / C-FINITE-RESULT (`evidence/tests/ORACLE_EXPECTED.md`),
`docs/INPUT_CONTRACT.md` (`minHistoryBars` section).

## Context

PROJECT_BOOK section 6.3 lets a node declare `minHistoryBars` beyond
its formula requirement: the node's values before `usableIndex` are
defined but not yet *stable* (e.g. an EMA still dominated by its
seed). Before this ADR, a child node's `usableIndex` was computed
from its own formula and its own `minHistoryBars` only, over the
parent's full value series. A parent could therefore declare "my
values are not stable before index 4" while its child was reported
usable at index 1 — consuming exactly the unstable parent values
the declaration disclaimed (T012-R review N5: parent SMA2
`minHistoryBars: 5`, required child SMA1 reported usable at 1,
signal at bar 1 instead of bar 4).

## Decision

Each node carries three series:

- **full** — the kernel over the parent's full series. Drives
  `firstDefinedIndex` / `firstDefinedAt` (the formula reading,
  unchanged).
- **stable** — the kernel over the parent's *effective* series.
- **effective** — the stable series masked before the node's own
  `usableIndex`; this is what children consume.

`usableIndex` is the first finite stable value at or after
`max(stableFirstDefinedIndex, minHistoryBars - 1)`, where
`stableFirstDefinedIndex = parentUsable + offset` (offset: SMA/EMA
`period - 1`, RSI_WILDER `period`). `firstUsableAt` is the
consumption-window maximum (ADR-002) over the *stable* dependency
window. Non-finite kernel results are undefined, so the usable
index advances past overflow holes and a node with no finite
stable value is `INSUFFICIENT_HISTORY` (C-FINITE-RESULT).

Validation uses the same root-coordinate quantity: a declared
`minHistoryBars` below `stableFirstDefinedIndex + 1` is rejected
(`MIN_HISTORY_TOO_SMALL`, FIX-T012-R N10), so the
`USER_DECLARED_MIN_HISTORY` policy label always denotes a real
stability demand. `requiredHistoryBars` is `usableIndex + 1` when
DEFINED, else the stable closed-form requirement (at least
`rootBarCount + 1`).

## Consequences

- When every parent's `minHistoryBars` equals its formula
  requirement, stable and full readings coincide: WM-A..WM-F
  truths are unchanged (verified by the oracle diff for
  FIX-T012-R, which lists only the N6/N18 field changes).
- An EMA child of a stability-declared parent seeds from the
  parent's usable point, not from the parent's first defined
  value; its stable first-defined index shifts accordingly.
- `firstDefinedIndex` remains a pure formula quantity, so the
  report still shows where the formula starts producing values,
  separately from where they become usable.
