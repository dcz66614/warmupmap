// Release-gate verdict selection (FIX-T017): pure helpers for
// verify_release.mjs item 11 ("all P0/P1 closed; P2s
// registered"), shared with tests/core/fix-t017.test.ts.
//
// FIX-T017 P1: the pre-T017 item-11 predicate scanned review
// Markdown with an UNANCHORED verdict regex and took the last
// match per file, so a prose quotation of a zero-count verdict
// placed after a file's real verdict line overrode that verdict
// and the gate false-greened (Codex second opinion on FIX-T015,
// reproduced in memory: latest verdict P1=1 -> FAIL, then a
// later prose quotation of P0=0 P1=0 -> PASS again).
//
// The predicate now counts only ANCHORED verdict lines (the
// line begins with "VERDICT:"); mid-line quotations are prose
// and never match. Recency falls back to file mtime whenever
// the git log probe does not produce a clean timestamp (the
// pre-T017 code parsed Number("") / Number(<stderr text>) and
// could sort by NaN in a non-git checkout). No anchored
// verdict anywhere is a gate failure (fail-closed).

/** Anchored verdict line: "VERDICT: P0=<n> P1=<n> [P2=<n>] [P3=<n>]" at line start. */
export const ANCHORED_VERDICT_RE =
  /^VERDICT:\s*P0=(\d+)\s+P1=(\d+)(?:\s+P2=(\d+))?(?:\s+P3=(\d+))?/gm;

/**
 * Parse a review file's verdict: the LAST anchored verdict line
 * in the text (a file's own final verdict follows any earlier
 * anchored mentions), or null when the file carries no anchored
 * verdict line. Prose quotations (mid-line) never match.
 */
export function parseAnchoredVerdict(text) {
  const matches = [...text.matchAll(ANCHORED_VERDICT_RE)];
  if (matches.length === 0) return null;
  const last = matches[matches.length - 1];
  return {
    p0: Number(last[1]),
    p1: Number(last[2]),
    p2: last[3] === undefined ? null : Number(last[3]),
    p3: last[4] === undefined ? null : Number(last[4]),
  };
}

/**
 * Recency (epoch seconds) for one review file from a git-log
 * probe result ({status, out}) plus the file's mtime. The git
 * timestamp counts only when the probe succeeded AND printed a
 * plain integer; any failure (non-git checkout, untracked file,
 * stderr noise folded into `out`) falls back to mtime.
 */
export function recencyFromGitResult(gitResult, mtimeMs) {
  if (gitResult && gitResult.status === 0) {
    const text = String(gitResult.out ?? "").trim();
    if (/^\d+$/.test(text)) return Number(text);
  }
  return Math.floor(mtimeMs / 1000);
}

/**
 * Select the latest verdict from entries of
 * {file, verdict, recency} (verdict from parseAnchoredVerdict,
 * possibly null). Entries without an anchored verdict are
 * ignored. Ordering: recency ascending, file path as the
 * deterministic tie-break; the last entry is the latest.
 * Returns {latest, count} with latest undefined when no entry
 * carries an anchored verdict.
 */
export function selectLatestVerdict(entries) {
  const verdicts = entries
    .filter((e) => e.verdict !== null && e.verdict !== undefined)
    .map((e) => ({
      file: e.file,
      p0: e.verdict.p0,
      p1: e.verdict.p1,
      p2: e.verdict.p2,
      p3: e.verdict.p3,
      recency: e.recency,
    }));
  verdicts.sort((a, b) => a.recency - b.recency || (a.file < b.file ? -1 : 1));
  return { latest: verdicts[verdicts.length - 1], count: verdicts.length };
}

/**
 * Gate problems for the verdict predicate: fail-closed when no
 * anchored verdict exists; fail when the latest verdict still
 * records open P0/P1.
 */
export function verdictGateProblems(entries) {
  const { latest } = selectLatestVerdict(entries);
  if (latest === undefined) {
    return ["no anchored VERDICT line found under evidence/reviews/"];
  }
  if (latest.p0 !== 0 || latest.p1 !== 0) {
    return [
      `latest verdict ${latest.file} is P0=${latest.p0} P1=${latest.p1} (open P0/P1 remain)`,
    ];
  }
  return [];
}
