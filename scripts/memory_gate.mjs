// Automated memory gate (FIX-T012-R2 N8; assertions strengthened
// in FIX-T013 R4-4).
//
// Bundles scripts/memory_probe.ts and runs every adversarial shape
// in a child process capped at --max-old-space-size=512 (with
// --expose-gc so the probe can report retained heap). Each shape
// must exit 0 and match its EXPECTED row exactly: report status,
// first-signal index, warm-up lost bars, working-set estimate
// (MiB, rounded as the probe reports it), peak live value
// arrays, and the probe's own validateInput legality verdict.
// READY shapes must additionally estimate at or under the
// 256 MiB working-set budget; the programmatic `holey-chain`
// shape (FIX-T013 R4-1) must instead be rejected structurally
// (status INVALID_INPUT, WORKING_SET_TOO_LARGE warning, estimate
// over budget, legal=false/CLOSE_OUT_OF_RANGE). Every shape's
// retained heapUsed must stay at or under 256 MiB, and `shared`
// must prove shared-parent results identical to the
// duplicated-parent graph. Raw child output is printed verbatim
// before the summary table. Exits non-zero on any failure. Run
// via `npm run memory:gate`.
//
// Mutation self-check (R4-4): MEMORY_GATE_MUTATION=1 deliberately
// corrupts one expected value (leaves256 sig + 1); the gate must
// then FAIL with a non-zero exit. The self-check evidence is
// kept in evidence/tests/memory-gate-mutation.log (regenerate:
// `MEMORY_GATE_MUTATION=1 npm run memory:gate > evidence/tests/memory-gate-mutation.log 2>&1`).
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const HEAP_CAP_MIB = 512;
const HEAP_USED_LIMIT_MIB = 256;
const BUDGET_MIB = 256;

// Expected values are pinned constants (R4-4): sig/lost are the
// hand-checkable gate outcomes of each fixed shape, estimateMiB
// and peakValueArrays are the estimator's deterministic outputs.
// An estimator regression that changes any of them without
// OOMing must fail this gate, not pass silently.
const EXPECTED = {
  leaves256: { status: "READY", sig: 9999, lost: 9999, estimateMiB: 12, peakValueArrays: 1, legal: true },
  chain256: { status: "READY", sig: 9999, lost: 9999, estimateMiB: 30, peakValueArrays: 4, legal: true },
  chain256mh: { status: "READY", sig: 25599, lost: 25599, estimateMiB: 30, peakValueArrays: 4, legal: true },
  layered: { status: "READY", sig: 15000, lost: 15000, estimateMiB: 24, peakValueArrays: 3, legal: true },
  comb: { status: "READY", sig: 63873, lost: 63873, estimateMiB: 30, peakValueArrays: 4, legal: true },
  shared: { status: "READY", sig: 80, lost: 80, estimateMiB: 0, peakValueArrays: 5, legal: true },
  "holey-chain": {
    status: "INVALID_INPUT",
    sig: null,
    lost: 200000,
    estimateMiB: 3167,
    peakValueArrays: 4,
    legal: false,
    legalError: "CLOSE_OUT_OF_RANGE",
    warningIncludes: "WORKING_SET_TOO_LARGE",
  },
};
const SHAPES = Object.keys(EXPECTED);

if (process.env.MEMORY_GATE_MUTATION === "1") {
  EXPECTED.leaves256.sig += 1;
  console.log(
    "memory_gate: MUTATION ACTIVE — expected leaves256 sig deliberately " +
      `corrupted to ${EXPECTED.leaves256.sig}; this run MUST fail (R4-4 self-check)`,
  );
}

const bundleDir = mkdtempSync(join(tmpdir(), "warmupmap-memory-gate-"));
const bundle = join(bundleDir, "memory_probe.mjs");
const esbuildBin = join(root, "node_modules", ".bin", "esbuild");
const bundleCmd = existsSync(esbuildBin) ? esbuildBin : "npx";
const bundleArgs = existsSync(esbuildBin)
  ? ["scripts/memory_probe.ts", "--bundle", "--platform=node", "--format=esm", `--outfile=${bundle}`]
  : ["esbuild", "scripts/memory_probe.ts", "--bundle", "--platform=node", "--format=esm", `--outfile=${bundle}`];
const bundled = spawnSync(bundleCmd, bundleArgs, { cwd: root, encoding: "utf8" });
process.stdout.write(bundled.stdout ?? "");
process.stderr.write(bundled.stderr ?? "");
if (bundled.status !== 0) {
  console.error(`memory_gate: esbuild bundling failed (exit ${bundled.status})`);
  process.exit(1);
}

let failures = 0;
const rows = [];
for (const shape of SHAPES) {
  console.log(`\n=== memory_gate: ${shape} (--max-old-space-size=${HEAP_CAP_MIB}) ===`);
  const child = spawnSync(
    process.execPath,
    [`--max-old-space-size=${HEAP_CAP_MIB}`, "--expose-gc", bundle, shape],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 600_000 },
  );
  process.stdout.write(child.stdout ?? "");
  process.stderr.write(child.stderr ?? "");
  const exit = child.status ?? -1;
  let parsed = null;
  const lines = (child.stdout ?? "").trim().split("\n").filter((l) => l.startsWith("{"));
  if (lines.length > 0) {
    try {
      parsed = JSON.parse(lines[lines.length - 1]);
    } catch {
      parsed = null;
    }
  }
  const expected = EXPECTED[shape];
  const problems = [];
  if (exit !== 0) problems.push(`exit ${exit} != 0`);
  if (parsed === null) {
    problems.push("no JSON result line");
  } else {
    if (parsed.status !== expected.status) {
      problems.push(`status ${parsed.status} != expected ${expected.status}`);
    }
    if (parsed.sig !== expected.sig) {
      problems.push(`sig ${parsed.sig} != expected ${expected.sig}`);
    }
    if (parsed.lost !== expected.lost) {
      problems.push(`lost ${parsed.lost} != expected ${expected.lost}`);
    }
    if (parsed.estimateMiB !== expected.estimateMiB) {
      problems.push(`estimateMiB ${parsed.estimateMiB} != expected ${expected.estimateMiB}`);
    }
    if (expected.status === "READY" && !(parsed.estimateMiB <= BUDGET_MIB)) {
      problems.push(`estimateMiB ${parsed.estimateMiB} > budget ${BUDGET_MIB}MiB`);
    }
    if (parsed.peakValueArrays !== expected.peakValueArrays) {
      problems.push(
        `peakValueArrays ${parsed.peakValueArrays} != expected ${expected.peakValueArrays}`,
      );
    }
    if (parsed.legal !== expected.legal) {
      problems.push(`legal ${parsed.legal} != expected ${expected.legal}`);
    }
    if (expected.legalError !== undefined && parsed.legalError !== expected.legalError) {
      problems.push(`legalError ${parsed.legalError} != expected ${expected.legalError}`);
    }
    if (
      expected.warningIncludes !== undefined &&
      !(typeof parsed.warning0 === "string" && parsed.warning0.includes(expected.warningIncludes))
    ) {
      problems.push(`warning0 does not include ${expected.warningIncludes}`);
    }
    if (shape === "shared" && parsed.sharedEqualsDuplicated !== true) {
      problems.push("shared != duplicated");
    }
    if (typeof parsed.heapUsedMiB !== "number" || parsed.heapUsedMiB > HEAP_USED_LIMIT_MIB) {
      problems.push(`heapUsed ${parsed.heapUsedMiB}MiB > ${HEAP_USED_LIMIT_MIB}MiB`);
    }
  }
  if (problems.length > 0) {
    failures += 1;
    console.error(`memory_gate: FAIL ${shape}: ${problems.join("; ")}`);
  }
  rows.push({
    shape,
    exit,
    status: parsed?.status ?? "-",
    sig: parsed?.sig ?? "-",
    lost: parsed?.lost ?? "-",
    heapUsedMiB: parsed?.heapUsedMiB ?? "-",
    rssMiB: parsed?.rssMiB ?? "-",
    estimateMiB: parsed?.estimateMiB ?? "-",
    peakValueArrays: parsed?.peakValueArrays ?? "-",
    ms: parsed?.ms ?? "-",
    verdict: problems.length === 0 ? "PASS" : "FAIL",
  });
}

console.log("\n=== memory_gate summary ===");
console.log(
  "shape        exit  status         sig     lost    heapUsedMiB  rssMiB  estimateMiB  peakArrays  ms      verdict",
);
for (const r of rows) {
  console.log(
    `${String(r.shape).padEnd(12)} ${String(r.exit).padEnd(5)} ${String(r.status).padEnd(14)} ` +
      `${String(r.sig).padEnd(7)} ${String(r.lost).padEnd(7)} ${String(r.heapUsedMiB).padEnd(12)} ` +
      `${String(r.rssMiB).padEnd(7)} ${String(r.estimateMiB).padEnd(12)} ` +
      `${String(r.peakValueArrays).padEnd(11)} ${String(r.ms).padEnd(7)} ${r.verdict}`,
  );
}
if (failures > 0) {
  console.error(`memory_gate: ${failures} shape(s) failed`);
  process.exit(1);
}
console.log(
  `memory_gate: all ${SHAPES.length} shapes PASS under --max-old-space-size=${HEAP_CAP_MIB} ` +
    `(heapUsed limit ${HEAP_USED_LIMIT_MIB}MiB, per-shape sig/lost/estimate/peak/legality asserted)`,
);
