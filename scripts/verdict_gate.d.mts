// Type declarations for scripts/verdict_gate.mjs (FIX-T017),
// consumed by tests/core/fix-t017.test.ts under `tsc --noEmit`.
export interface AnchoredVerdict {
  p0: number;
  p1: number;
  p2: number | null;
  p3: number | null;
}

export interface VerdictEntry {
  file: string;
  verdict: AnchoredVerdict | null;
  recency: number;
}

export interface SelectedVerdict extends AnchoredVerdict {
  file: string;
  recency: number;
}

export const ANCHORED_VERDICT_RE: RegExp;

export function parseAnchoredVerdict(text: string): AnchoredVerdict | null;

export function recencyFromGitResult(
  gitResult: { status: number; out: string } | null | undefined,
  mtimeMs: number,
): number;

export function selectLatestVerdict(entries: VerdictEntry[]): {
  latest: SelectedVerdict | undefined;
  count: number;
};

export function verdictGateProblems(entries: VerdictEntry[]): string[];
