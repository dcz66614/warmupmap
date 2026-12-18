// Item-11 mutation probe (FIX-T017): runs the pre-T017
// unanchored verdict predicate and the anchored predicate
// (scripts/verdict_gate.mjs) over synthetic review texts and
// prints verify-style lines. Exit 0 only when the anchored
// gate is correct on every case AND the old predicate
// false-greens on the prose cases (the mutation evidence that
// the P1 was real). Output is archived as
// evidence/tests/fix-t017/item11-mutation.log and asserted by
// verify_release.mjs item 11.
import {
  parseAnchoredVerdict,
  verdictGateProblems,
} from "./verdict_gate.mjs";

// Pre-T017 predicate (verbatim regex from the frozen
// verify_release.mjs item 11): unanchored, last match per file.
const OLD_RE = /VERDICT:\s*P0=(\d+)\s+P1=(\d+)(?:\s+P2=(\d+))?(?:\s+P3=(\d+))?/g;
function oldGatePasses(text) {
  const matches = [...text.matchAll(OLD_RE)];
  if (matches.length === 0) return false;
  const last = matches[matches.length - 1];
  return Number(last[1]) === 0 && Number(last[2]) === 0;
}
function newGatePasses(text) {
  return (
    verdictGateProblems([
      { file: "evidence/reviews/PROBE.md", verdict: parseAnchoredVerdict(text), recency: 1 },
    ]).length === 0
  );
}

const cases = [
  {
    name: "A prose-after-verdict",
    text: [
      "# Review",
      "",
      "VERDICT: P0=0 P1=1 P2=0 P3=0",
      "",
      "Note: an earlier round closed with the line VERDICT: P0=0 P1=0 quoted here in prose.",
    ].join("\n"),
    expectNew: false,
    expectOld: true, // false green: the P1
  },
  {
    name: "B clean verdict",
    text: ["# Review", "", "VERDICT: P0=0 P1=0 P2=2 P3=1"].join("\n"),
    expectNew: true,
    expectOld: true,
  },
  {
    name: "C prose-only, no anchored verdict",
    text: [
      "# Review",
      "",
      "This round discusses the earlier VERDICT: P0=0 P1=0 outcome but records no verdict of its own.",
    ].join("\n"),
    expectNew: false, // fail-closed
    expectOld: true, // false green
  },
  {
    name: "D open P1, no prose",
    text: ["# Review", "", "VERDICT: P0=0 P1=2 P2=0 P3=0"].join("\n"),
    expectNew: false,
    expectOld: false,
  },
];

let oldFalseGreen = 0;
let newCorrect = 0;
for (const c of cases) {
  const oldPass = oldGatePasses(c.text);
  const newPass = newGatePasses(c.text);
  const oldOk = oldPass === c.expectOld;
  const newOk = newPass === c.expectNew;
  if (oldPass && !c.expectNew) oldFalseGreen += 1;
  if (newOk) newCorrect += 1;
  const tag = newPass ? "[PASS]" : "[FAIL]";
  console.log(
    `${tag} 11. mutation case ${c.name}: pre-T017 unanchored gate ${oldPass ? "PASS" : "FAIL"}` +
      `${oldPass && !c.expectNew ? " (false green)" : ""}; anchored gate ${newPass ? "PASS" : "FAIL"}` +
      ` (${newOk ? "correct" : "WRONG"}; old predicate ${oldOk ? "as recorded" : "UNEXPECTED"})`,
  );
}
console.log(
  `item11 mutation probe: old gate false-green in ${oldFalseGreen}/${cases.length} cases; anchored gate correct in ${newCorrect}/${cases.length}`,
);
const ok = newCorrect === cases.length && oldFalseGreen === 2;
console.log(ok ? "item11 mutation probe: OK" : "item11 mutation probe: MISMATCH");
process.exit(ok ? 0 : 1);
