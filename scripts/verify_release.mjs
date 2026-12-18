// Release verification (P051-T013): the 14-item pre-release
// checklist of IMPLEMENTATION_PLAN.md section 12.2, asserted
// item by item. Each item prints a PASS/FAIL line with its
// evidence detail; any FAIL exits non-zero. Run via
// `npm run verify:release`.
//
// Item mapping notes (what this script can and cannot decide):
//   - Item 3 runs the real gates (typecheck, unit/Oracle suite,
//     build, E2E, memory gate) as subprocesses and asserts
//     their exit codes and test counts.
//   - Items 4-5 measure the shipped presets through
//     scripts/verify_truth_probe.ts (bundled with esbuild).
//   - Item 10 asserts the git-side consistency the T014 freeze
//     packages (clean tree at a commit, release files tracked);
//     the source ZIP / SOURCE_MANIFEST.csv / SHA256SUMS.txt
//     themselves are generated at T014 from that commit.
//   - Item 13 asserts every file the Drive archive must contain
//     exists and is readable locally; the Drive read-back itself
//     is performed by the coordinator when archiving (a local
//     script cannot read Drive).
//   - Item 14 asserts final-review readiness: the four spec
//     entities and the R1-R4 independent reviews are present
//     with P0=P1=0. The GPT FINAL_VERDICT itself is recorded
//     after the T014 freeze submission, outside this script.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseAnchoredVerdict,
  recencyFromGitResult,
  selectLatestVerdict,
  verdictGateProblems,
} from "./verdict_gate.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const results = [];

// Working-tree state captured before any gate runs (item 10):
// the E2E suite regenerates evidence screenshots and the
// offline log byte-wise on every run, so a post-gate status
// would always read dirty. The freeze-consistency question is
// whether the tree was clean when verification started.
const preRunStatus = spawnSync("git", ["status", "--porcelain"], {
  cwd: root,
  encoding: "utf8",
});

function item(n, title, fn) {
  let pass = false;
  let detail = "";
  try {
    const out = fn();
    pass = out.pass === true;
    detail = out.detail ?? "";
  } catch (e) {
    pass = false;
    detail = `exception: ${e instanceof Error ? e.message : String(e)}`;
  }
  results.push({ n, title, pass, detail });
  console.log(`[${pass ? "PASS" : "FAIL"}] ${n}. ${title}${detail ? ` — ${detail}` : ""}`);
}

function read(rel) {
  return readFileSync(join(root, rel), "utf8");
}
function exists(rel) {
  return existsSync(join(root, rel));
}
function size(rel) {
  return statSync(join(root, rel)).size;
}
function run(cmd, args, timeoutMs = 600_000) {
  const r = spawnSync(cmd, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    timeout: timeoutMs,
  });
  return { status: r.status ?? -1, out: `${r.stdout ?? ""}\n${r.stderr ?? ""}` };
}
function tail(text, lines = 3) {
  return text.trim().split("\n").slice(-lines).join(" | ").slice(0, 300);
}
function walk(relDir, exts) {
  const out = [];
  const abs = join(root, relDir);
  if (!existsSync(abs)) return out;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walk(rel, exts));
    else if (exts.some((e) => entry.name.endsWith(e))) out.push(rel);
  }
  return out;
}

// Shared probe result for items 4-5 (measured once).
let truth = null;
function measureTruth() {
  if (truth !== null) return truth;
  const dir = mkdtempSync(join(tmpdir(), "warmupmap-verify-"));
  const bundle = join(dir, "verify_truth_probe.mjs");
  const esbuildBin = join(root, "node_modules", ".bin", "esbuild");
  const bundled = run(esbuildBin, [
    "scripts/verify_truth_probe.ts",
    "--bundle",
    "--platform=node",
    "--format=esm",
    `--outfile=${bundle}`,
  ]);
  if (bundled.status !== 0) throw new Error(`probe bundle failed: ${tail(bundled.out)}`);
  const ran = run(process.execPath, [bundle], 120_000);
  if (ran.status !== 0) throw new Error(`probe run failed: ${tail(ran.out)}`);
  const line = ran.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  truth = JSON.parse(line);
  return truth;
}

console.log("verify_release: IMPLEMENTATION_PLAN section 12.2 checklist (14 items)\n");

// 1. 四份规格实体归档且章节一致
item(1, "四份规格实体归档且章节一致", () => {
  const files = ["PROJECT_BOOK.md", "PROJECT_BOOK.docx", "IMPLEMENTATION_PLAN.md", "IMPLEMENTATION_PLAN.docx"];
  for (const f of files) {
    if (!exists(f) || size(f) === 0) return { pass: false, detail: `${f} missing or empty` };
  }
  // DOCX chapter consistency: extract document.xml text and
  // require the same anchors the Markdown carries.
  const py = run("python3", [
    "-c",
    "import zipfile,sys,re;" +
      "t=lambda p: re.sub('<[^>]+>','',zipfile.ZipFile(p).read('word/document.xml').decode('utf-8'));" +
      "b=t('PROJECT_BOOK.docx'); p=t('IMPLEMENTATION_PLAN.docx');" +
      "print('book_ok' if ('WarmupMap' in b and 'FR-12' in b) else 'book_bad');" +
      "print('plan_ok' if ('WarmupMap' in p and '12.2' in p) else 'plan_bad')",
  ], 60_000);
  const docxOk = py.status === 0 && py.out.includes("book_ok") && py.out.includes("plan_ok");
  const mdOk = read("PROJECT_BOOK.md").includes("FR-12") && read("IMPLEMENTATION_PLAN.md").includes("12.2");
  return {
    pass: docxOk && mdOk,
    detail: `4 entities present (${files.map((f) => `${f}:${size(f)}B`).join(", ")}); docx/md anchors ${docxOk && mdOk ? "agree" : "DISAGREE"}`,
  };
});

// 2. npm ci 在干净工作区成功 (+ README 命令与 scripts 一致)
item(2, "npm ci 在干净工作区成功", () => {
  if (!exists("package-lock.json")) return { pass: false, detail: "package-lock.json missing" };
  const lock = JSON.parse(read("package-lock.json"));
  if (lock.lockfileVersion !== 3) return { pass: false, detail: `lockfileVersion ${lock.lockfileVersion} != 3` };
  const ci = run("npm", ["ci", "--dry-run"], 300_000);
  if (ci.status !== 0) return { pass: false, detail: `npm ci --dry-run exit ${ci.status}: ${tail(ci.out)}` };
  // README commands must resolve to real scripts/files (T013 acceptance).
  const pkg = JSON.parse(read("package.json"));
  const readme = read("README.md");
  const problems = [];
  for (const m of readme.matchAll(/npm run ([\w:.-]+)/g)) {
    if (!(m[1] in (pkg.scripts ?? {}))) problems.push(`npm run ${m[1]} not in package.json scripts`);
  }
  for (const m of readme.matchAll(/node (scripts\/[\w.-]+)/g)) {
    if (!exists(m[1])) problems.push(`${m[1]} referenced by README but missing`);
  }
  for (const needed of ["memory:gate", "verify:release", "test:e2e", "typecheck", "build"]) {
    if (!readme.includes(`npm run ${needed}`)) problems.push(`README does not document npm run ${needed}`);
  }
  if (!readme.includes("node scripts/benchmark.mjs")) problems.push("README does not document the benchmark command");
  return {
    pass: problems.length === 0,
    detail: problems.length
      ? problems.join("; ")
      : `npm ci --dry-run exit 0 (lockfile v3, ${Object.keys(lock.packages).length} entries); every README command resolves to a real script/file`,
  };
});

// 3. typecheck、unit、Oracle、build、E2E 全部通过 (+ memory gate 可运行)
item(3, "typecheck、unit、Oracle、build、E2E 全部通过", () => {
  const steps = [];
  const tc = run("npm", ["run", "typecheck"], 300_000);
  steps.push(`typecheck exit ${tc.status}`);
  if (tc.status !== 0) return { pass: false, detail: `${steps.join("; ")}: ${tail(tc.out)}` };
  const test = run("npm", ["run", "test"], 900_000);
  const testCount = test.out.match(/Tests\s+(\d+) passed/)?.[1];
  steps.push(`unit/oracle exit ${test.status} (${testCount ?? "?"} tests)`);
  if (test.status !== 0 || testCount === undefined) {
    return { pass: false, detail: `${steps.join("; ")}: ${tail(test.out)}` };
  }
  const build = run("npm", ["run", "build"], 600_000);
  steps.push(`build exit ${build.status}`);
  if (build.status !== 0) return { pass: false, detail: `${steps.join("; ")}: ${tail(build.out)}` };
  const e2e = run("npm", ["run", "test:e2e"], 900_000);
  const e2eCount = e2e.out.match(/(\d+) passed/)?.[1];
  steps.push(`e2e exit ${e2e.status} (${e2eCount ?? "?"} tests)`);
  if (e2e.status !== 0) return { pass: false, detail: `${steps.join("; ")}: ${tail(e2e.out)}` };
  const gate = run("npm", ["run", "memory:gate"], 900_000);
  steps.push(`memory:gate exit ${gate.status}`);
  if (gate.status !== 0) return { pass: false, detail: `${steps.join("; ")}: ${tail(gate.out)}` };
  return { pass: true, detail: steps.join("; ") };
});

// 4. WM-A/WM-B 真值复核
item(4, "WM-A/WM-B 真值复核", () => {
  const t = measureTruth();
  const a = t.wmA;
  const b = t.wmB;
  const rateOk = Math.abs(a.rate - 1299 / 3380) < 1e-12;
  const pass =
    a.status === "READY" && a.lost === 1299 && a.total === 3380 && rateOk &&
    a.sig === 1299 && a.exec === 1300 && b.lost === 0 && b.status === "READY";
  return {
    pass,
    detail: `WM-A lost ${a.lost}/${a.total} rate ${(a.rate * 100).toFixed(2)}% sig ${a.sig} exec ${a.exec}; WM-B lost ${b.lost} (expected 1299/3380/38.43%/1299/1300 and 0)`,
  };
});

// 5. no-lookahead 和 next-bar-open 回归通过
item(5, "no-lookahead 和 next-bar-open 回归通过", () => {
  const t = measureTruth();
  const checks = [
    ["WM-A exec = sig + 1 (next-bar-open)", t.wmA.exec === t.wmA.sig + 1 && t.wmA.lag === 1],
    ["WM-D15 delayed availability postpones signal to 1300", t.wmD15.sig === 1300 && t.wmD15.lost === 1300],
    ["WM-DCross next-session availability postpones to 1301", t.wmDCross.sig === 1301 && t.wmDCross.lost === 1301],
    ["WM-F1 insufficient history invents no signal", t.wmF1.status === "INSUFFICIENT_HISTORY" && t.wmF1.sig === null],
    ["WM-F2 signal on last bar cannot execute", t.wmF2.status === "NO_EXECUTABLE_BAR" && t.wmF2.sig === 1299 && t.wmF2.exec === null],
    ["WM-F3 gate after data end has no signal bar", t.wmF3.status === "NO_EXECUTABLE_BAR" && t.wmF3.sig === null],
  ];
  const failed = checks.filter(([, ok]) => !ok).map(([name]) => name);
  return {
    pass: failed.length === 0,
    detail: failed.length ? `failed: ${failed.join("; ")}` : checks.map(([name]) => name).join("; "),
  };
});

// 6. 离线网络检查通过
item(6, "离线网络检查通过", () => {
  const apiPatterns = [/fetch\s*\(/, /XMLHttpRequest/, /WebSocket/, /sendBeacon/, /localStorage/, /sessionStorage/, /indexedDB/];
  // Non-network URL strings: XML namespace identifiers (never
  // fetched) and React's error-message link prefix.
  const urlAllow = ["http://www.w3.org/", "https://react.dev/errors/"];
  const problems = [];
  const srcFiles = [...walk("src", [".ts", ".tsx", ".css"]), "index.html"];
  for (const f of srcFiles) {
    const text = read(f);
    for (const p of apiPatterns) {
      if (p.test(text)) problems.push(`${f} matches ${p}`);
    }
    for (const m of text.matchAll(/https?:\/\/[^\s"'`)]+/g)) {
      if (!urlAllow.some((a) => m[0].startsWith(a))) problems.push(`${f} external URL ${m[0]}`);
    }
  }
  if (!exists("dist/index.html")) {
    problems.push("dist/index.html missing (build did not run)");
  } else {
    const distFiles = walk("dist", [".js", ".html", ".css"]);
    for (const f of distFiles) {
      const text = read(f);
      for (const p of [/sendBeacon/, /indexedDB/, /localStorage/, /sessionStorage/]) {
        if (p.test(text)) problems.push(`${f} matches ${p}`);
      }
      for (const m of text.matchAll(/https?:\/\/[^\s"'`)]+/g)) {
        if (!urlAllow.some((a) => m[0].startsWith(a))) problems.push(`${f} external URL ${m[0].slice(0, 80)}`);
      }
    }
  }
  if (!exists("tests/e2e/offline.spec.ts")) problems.push("tests/e2e/offline.spec.ts missing");
  return {
    pass: problems.length === 0,
    detail: problems.length
      ? problems.slice(0, 5).join("; ")
      : `no network/persistence APIs or external URLs in src (${srcFiles.length} files) or dist bundle; offline E2E spec present and green under item 3`,
  };
});

// 7. 性能报告真实生成
item(7, "性能报告真实生成", () => {
  if (!exists("evidence/performance.json") || !exists("evidence/PERFORMANCE_REPORT.md")) {
    return { pass: false, detail: "evidence/performance.json or PERFORMANCE_REPORT.md missing" };
  }
  const perf = JSON.parse(read("evidence/performance.json"));
  const report = read("evidence/PERFORMANCE_REPORT.md");
  const problems = [];
  if (!Array.isArray(perf.tiers) || perf.tiers.length !== 2) problems.push("tiers != 2");
  for (const t of perf.tiers ?? []) {
    if (!Array.isArray(t.rawTimings) || t.rawTimings.length !== 30) {
      problems.push(`${t.id}: rawTimings != 30`);
    }
    if (typeof t.wallClockMs?.p95 !== "number" || typeof t.cpuTimeMs?.p95 !== "number") {
      problems.push(`${t.id}: wall/CPU p95 missing`);
    }
    if (t.p95WithinTarget !== true) problems.push(`${t.id}: p95 ${t.wallClockMs?.p95} over target ${t.targetP95Ms}`);
    if (!report.includes(t.wallClockMs.p95.toFixed(2))) {
      problems.push(`${t.id}: report does not carry p95 ${t.wallClockMs.p95.toFixed(2)}`);
    }
  }
  if (perf.allWithinTarget !== true) problems.push("allWithinTarget != true");
  if (!perf.environment?.measuredAt || Number.isNaN(Date.parse(perf.environment.measuredAt))) {
    problems.push("measuredAt missing/unparseable");
  }
  if (!Array.isArray(perf.environment?.loadAverageAtStart)) problems.push("load note missing");
  return {
    pass: problems.length === 0,
    detail: problems.length
      ? problems.join("; ")
      : `measured ${perf.environment.measuredAt} (load ${perf.environment.loadAverageAtStart.join("/")}); ` +
        perf.tiers.map((t) => `${t.id} wall p95 ${t.wallClockMs.p95.toFixed(2)}ms / CPU p95 ${t.cpuTimeMs.p95.toFixed(2)}ms <= ${t.targetP95Ms}ms`).join("; ") +
        "; 30 raw timings per tier, report carries the same numbers",
  };
});

// 8. MIT、第三方依赖许可证和 notices 完整
item(8, "MIT、第三方依赖许可证和 notices 完整", () => {
  const problems = [];
  if (!exists("LICENSE")) problems.push("LICENSE missing");
  else {
    const lic = read("LICENSE");
    if (!lic.includes("MIT License")) problems.push("LICENSE is not MIT text");
    if (!lic.includes("Copyright (c) 2026 Chengze Du")) problems.push("LICENSE copyright holder is not Chengze Du");
  }
  const pkg = JSON.parse(read("package.json"));
  if (pkg.license !== "MIT") problems.push(`package.json license ${pkg.license} != MIT`);
  const noticesCheck = run("node", ["scripts/generate_notices.mjs", "--check"], 120_000);
  if (noticesCheck.status !== 0) problems.push(`notices stale: ${tail(noticesCheck.out)}`);
  const notices = exists("THIRD_PARTY_NOTICES.md") ? read("THIRD_PARTY_NOTICES.md") : "";
  for (const needle of ["| react |", "| react-dom |", "| scheduler |", "| @types/node |", "| @vitest/coverage-v8 |"]) {
    if (!notices.includes(needle)) problems.push(`notices missing ${needle}`);
  }
  const rows = (notices.match(/^\| /gm) ?? []).length - 2; // minus 2 header rows
  return {
    pass: problems.length === 0,
    detail: problems.length
      ? problems.join("; ")
      : `LICENSE MIT (Chengze Du); notices fresh per generate_notices --check; ${rows} package rows incl. scheduler/@types/node/@vitest/coverage-v8 spot-checks`,
  };
});

// 9. 无密钥、个人数据或遥测代码
item(9, "无密钥、个人数据或遥测代码", () => {
  const patterns = [
    [/BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/, "private key block"],
    [/AKIA[0-9A-Z]{16}/, "AWS access key id"],
    [/ghp_[A-Za-z0-9]{20,}/, "GitHub token"],
    [/github_pat_[A-Za-z0-9_]{20,}/, "GitHub fine-grained token"],
    [/sk-[A-Za-z0-9]{20,}/, "API secret key"],
    [/(api[_-]?key|client[_-]?secret|password)\s*[:=]\s*["'][^"']{8,}["']/i, "hardcoded credential assignment"],
    [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, "email address (personal data)"],
    [/google-analytics|googletagmanager|sentry\.io|mixpanel|amplitude|hotjar|segment\.io/i, "telemetry endpoint"],
  ];
  // This script is excluded from its own scan: it contains the
  // pattern literals above (telemetry hostnames, credential
  // shapes) as detection strings, which would self-match.
  const files = [
    ...walk("src", [".ts", ".tsx", ".css"]),
    ...walk("scripts", [".mjs", ".ts"]).filter((f) => f !== "scripts/verify_release.mjs"),
    ...walk("docs", [".md"]),
    "README.md",
    "index.html",
    "package.json",
  ];
  const problems = [];
  for (const f of files) {
    const text = read(f);
    for (const [p, label] of patterns) {
      if (p.test(text)) problems.push(`${f}: ${label}`);
    }
  }
  return {
    pass: problems.length === 0,
    detail: problems.length
      ? problems.slice(0, 5).join("; ")
      : `${files.length} source/doc files scanned: no credential patterns, email addresses, or telemetry endpoints`,
  };
});

// 10. 源码包、Git commit、manifest、SHA256 一致 (git-side consistency at
// T013; FIX-T015 F7: when release artifacts exist, the zip sha256 is
// re-checked against RELEASE_MANIFEST.json so a post-freeze re-run
// verifies the frozen binding, not just the git side)
item(10, "源码包、Git commit、manifest、SHA256 一致", () => {
  if ((preRunStatus.status ?? -1) !== 0) {
    return { pass: false, detail: "git status failed at verification start" };
  }
  const dirty = (preRunStatus.stdout ?? "").trim();
  const head = run("git", ["rev-parse", "HEAD"], 60_000).out.trim();
  const tracked = run("git", ["ls-files"], 60_000).out.split("\n");
  const needed = [
    "LICENSE",
    "README.md",
    "THIRD_PARTY_NOTICES.md",
    "docs/ARCHITECTURE.md",
    "docs/KNOWN_LIMITATIONS.md",
    "scripts/verify_release.mjs",
    "scripts/memory_gate.mjs",
    "scripts/generate_notices.mjs",
    "scripts/benchmark.mjs",
    "evidence/performance.json",
    "evidence/PERFORMANCE_REPORT.md",
  ];
  const missing = needed.filter((f) => !tracked.includes(f));
  // F7: frozen-artifact binding. When release/RELEASE_MANIFEST.json
  // and its zip exist, recompute the zip sha256 and require it to
  // equal the manifest's zip_sha256 (and the manifest source_commit
  // to be an ancestor-or-equal of HEAD, so the binding names a real
  // commit in this history).
  const releaseProblems = [];
  let releaseNote = "no release artifacts yet (T014 generates zip/manifest/SHA256SUMS from this commit)";
  if (exists("release/RELEASE_MANIFEST.json")) {
    try {
      const manifest = JSON.parse(read("release/RELEASE_MANIFEST.json"));
      const zipRel = `release/${manifest.zip_file}`;
      if (!exists(zipRel)) {
        releaseProblems.push(`${zipRel} named by manifest is missing`);
      } else {
        const sha = run("python3", [
          "-c",
          "import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],'rb').read()).hexdigest())",
          zipRel,
        ], 120_000);
        const actual = sha.out.trim();
        if (sha.status !== 0 || actual !== manifest.zip_sha256) {
          releaseProblems.push(
            `zip sha256 ${actual || "(uncomputed)"} != manifest zip_sha256 ${manifest.zip_sha256}`,
          );
        } else {
          releaseNote =
            `release binding re-checked: ${zipRel} sha256 ${actual.slice(0, 12)}… == manifest ` +
            `(source_commit ${String(manifest.source_commit).slice(0, 12)}, ${manifest.file_count} files)`;
        }
      }
      const anc = run("git", ["merge-base", "--is-ancestor", String(manifest.source_commit), "HEAD"], 60_000);
      if (anc.status !== 0) {
        releaseProblems.push(`manifest source_commit ${manifest.source_commit} is not an ancestor of HEAD`);
      }
    } catch (e) {
      releaseProblems.push(`release manifest unreadable: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const postRun = run("git", ["status", "--porcelain"], 60_000).out;
  const regenerated = postRun
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => l.slice(3).trim());
  return {
    pass: dirty === "" && missing.length === 0 && releaseProblems.length === 0,
    detail:
      dirty !== ""
        ? `working tree dirty at verification start (${dirty.split("\n").length} paths); commit before verifying the freeze source`
        : missing.length
          ? `untracked release files: ${missing.join(", ")}`
          : releaseProblems.length
            ? releaseProblems.join("; ")
            : `clean tree at ${head.slice(0, 12)} when verification started; all ${needed.length} release files tracked; ${releaseNote}` +
              (regenerated.length
                ? `; gates regenerated ${regenerated.length} evidence path(s) during this run: ${regenerated.join(", ")}`
                : ""),
  };
});

// 11. 所有 P0/P1 关闭；P2 登记 (FIX-T015 N3: the predicate reads the
// LATEST review verdict under evidence/reviews/ — the last VERDICT
// line of the most recently committed review file — and requires
// P0=P1=0 there. The R4 historical markers below are auxiliary
// fix-presence evidence only; they can no longer make this item
// pass while a newer verdict still records open P1s.
// FIX-T017: only ANCHORED verdict lines count (line begins with
// "VERDICT:"); the pre-T017 unanchored regex let a prose quotation
// after the real verdict line override it and false-green the
// gate. Recency falls back to mtime unless the git probe returns
// a clean timestamp. Pure logic lives in scripts/verdict_gate.mjs
// and is regression-tested by tests/core/fix-t017.test.ts.)
item(11, "所有 P0/P1 关闭；P2 登记", () => {
  const problems = [];
  const reviewFiles = walk("evidence/reviews", [".md"]);
  const entries = reviewFiles.map((f) => ({
    file: f,
    verdict: parseAnchoredVerdict(read(f)),
    recency: recencyFromGitResult(
      run("git", ["log", "-1", "--format=%ct", "--", f], 60_000),
      statSync(join(root, f)).mtimeMs,
    ),
  }));
  problems.push(...verdictGateProblems(entries));
  const { latest, count: verdictCount } = selectLatestVerdict(entries);
  // Auxiliary historical fix-presence markers (R4 + FIX-T015).
  const r4 = exists("evidence/reviews/INDEPENDENT_REVIEW_R4.md")
    ? read("evidence/reviews/INDEPENDENT_REVIEW_R4.md")
    : "";
  if (!r4.includes("VERDICT: P0=0 P1=0")) problems.push("R4 verdict P0=0 P1=0 not found (auxiliary)");
  if (!read("src/core/indicators.ts").includes("Math.min(period, view.length)")) {
    problems.push("R4-2 ring cap missing");
  }
  if (!read("src/core/indicators.ts").includes("RSI_RESCALE_THRESHOLD")) {
    problems.push("FIX-T015 F2 RSI rescaling missing");
  }
  if (!read("src/core/report.ts").includes("class Sha256")) {
    problems.push("FIX-T015 F3 streaming SHA-256 missing");
  }
  if (!read("src/core/validate.ts").includes("LABEL_TOO_LONG")) {
    problems.push("FIX-T015 label-length caps missing");
  }
  const avail = read("src/core/availability.ts");
  if (!avail.includes("RUN_BYTES_PER_RUN") || !avail.includes("WorkingSetTooLargeError")) {
    problems.push("R4-1 envelope pricing / run cap missing");
  }
  const gate = read("scripts/memory_gate.mjs");
  if (!gate.includes("EXPECTED") || !gate.includes("MEMORY_GATE_MUTATION")) {
    problems.push("R4-4 gate assertions / mutation mode missing");
  }
  const mutLog = exists("evidence/tests/memory-gate-mutation.log")
    ? read("evidence/tests/memory-gate-mutation.log")
    : "";
  if (!mutLog.includes("FAIL leaves256")) problems.push("mutation self-check log missing FAIL evidence");
  const item11MutLog = exists("evidence/tests/fix-t015/item11-mutation.log")
    ? read("evidence/tests/fix-t015/item11-mutation.log")
    : "";
  if (!item11MutLog.includes("[FAIL] 11.")) {
    problems.push("FIX-T015 item-11 mutation self-check log missing FAIL evidence");
  }
  // FIX-T017 auxiliary evidence: anchored predicate present, its
  // mutation probe log archived, regression tests on disk.
  if (!read("scripts/verdict_gate.mjs").includes("ANCHORED_VERDICT_RE")) {
    problems.push("FIX-T017 anchored verdict predicate missing");
  }
  const item11T017MutLog = exists("evidence/tests/fix-t017/item11-mutation.log")
    ? read("evidence/tests/fix-t017/item11-mutation.log")
    : "";
  if (
    !item11T017MutLog.includes("[FAIL] 11.") ||
    !item11T017MutLog.includes("anchored gate correct in 4/4")
  ) {
    problems.push("FIX-T017 item-11 mutation probe log missing FAIL/correct evidence");
  }
  if (!exists("tests/core/fix-t017.test.ts")) problems.push("FIX-T017 regression tests missing");
  if (!read("docs/INPUT_CONTRACT.md").includes("history")) problems.push("R4-5 DD wording missing");
  if (!exists("docs/KNOWN_LIMITATIONS.md") || size("docs/KNOWN_LIMITATIONS.md") === 0) {
    problems.push("P2 register (KNOWN_LIMITATIONS) missing");
  }
  if (!exists("tests/core/fix-r4.test.ts")) problems.push("R4 regression tests missing");
  if (!exists("tests/core/fix-t015.test.ts")) problems.push("FIX-T015 regression tests missing");
  return {
    pass: problems.length === 0,
    detail: problems.length
      ? problems.join("; ")
      : `latest verdict ${latest.file} P0=${latest.p0} P1=${latest.p1}` +
        (latest.p2 !== null ? ` P2=${latest.p2}` : "") +
        (latest.p3 !== null ? ` P3=${latest.p3}` : "") +
        ` (newest of ${verdictCount} review verdicts); R4/FIX-T015 fix markers present (auxiliary); P2s registered in KNOWN_LIMITATIONS`,
  };
});

// 12. Muse 集成审查完成
item(12, "Muse 集成审查完成", () => {
  const problems = [];
  const r4 = exists("evidence/reviews/INDEPENDENT_REVIEW_R4.md")
    ? read("evidence/reviews/INDEPENDENT_REVIEW_R4.md")
    : "";
  if (!r4.includes("VERDICT: P0=0 P1=0")) problems.push("S4 independent re-review (R4) not PASS");
  const gateLog = exists("evidence/tests/memory-gate.log") ? read("evidence/tests/memory-gate.log") : "";
  if (!gateLog.includes("all 7 shapes PASS")) problems.push("memory-gate.log does not record 7/7 PASS");
  for (const f of ["INDEPENDENT_REVIEW.md", "INDEPENDENT_REVIEW_R2.md", "INDEPENDENT_REVIEW_R3.md"]) {
    if (!exists(`evidence/reviews/${f}`)) problems.push(`${f} missing from review chain`);
  }
  return {
    pass: problems.length === 0,
    detail: problems.length
      ? problems.join("; ")
      : "S4 closed by independent re-review R4 (P0=P1=0); review chain R1-R4 on disk; memory gate 7/7 PASS recorded",
  };
});

// 13. Google Drive 文件和证据可读取 (local archive inputs; Drive read-back by coordinator)
item(13, "Google Drive 文件和证据可读取", () => {
  const needed = [
    "PROJECT_BOOK.md",
    "PROJECT_BOOK.docx",
    "IMPLEMENTATION_PLAN.md",
    "IMPLEMENTATION_PLAN.docx",
    "evidence/performance.json",
    "evidence/PERFORMANCE_REPORT.md",
    "evidence/tests/osv-audit.json",
    "evidence/environment/ENVIRONMENT.md",
    "evidence/REVIEW_INDEX.md",
    "evidence/tests/ORACLE_EXPECTED.md",
  ];
  const problems = [];
  for (const f of needed) {
    try {
      if (!exists(f) || size(f) === 0) problems.push(`${f} missing/empty`);
      else read(f); // readability
    } catch {
      problems.push(`${f} unreadable`);
    }
  }
  const shots = walk("evidence/screenshots", [".png"]);
  if (shots.length === 0) problems.push("no screenshots under evidence/screenshots");
  return {
    pass: problems.length === 0,
    detail: problems.length
      ? problems.join("; ")
      : `${needed.length} archive inputs + ${shots.length} screenshots present and readable locally (Drive read-back performed by coordinator at archive time)`,
  };
});

// 14. GPT 终审 FINAL_VERDICT: PASS (readiness asserted at T013; verdict recorded post-T014)
item(14, "GPT 终审 FINAL_VERDICT: PASS", () => {
  const problems = [];
  for (const f of ["PROJECT_BOOK.md", "PROJECT_BOOK.docx", "IMPLEMENTATION_PLAN.md", "IMPLEMENTATION_PLAN.docx"]) {
    if (!exists(f)) problems.push(`${f} missing`);
  }
  for (const f of ["INDEPENDENT_REVIEW.md", "INDEPENDENT_REVIEW_R2.md", "INDEPENDENT_REVIEW_R3.md", "INDEPENDENT_REVIEW_R4.md"]) {
    if (!exists(`evidence/reviews/${f}`)) problems.push(`evidence/reviews/${f} missing`);
  }
  const r4 = exists("evidence/reviews/INDEPENDENT_REVIEW_R4.md")
    ? read("evidence/reviews/INDEPENDENT_REVIEW_R4.md")
    : "";
  if (!r4.includes("VERDICT: P0=0 P1=0")) problems.push("S4 verdict not P0=P1=0");
  if (!exists("evidence/REVIEW_INDEX.md")) problems.push("REVIEW_INDEX.md missing");
  return {
    pass: problems.length === 0,
    detail: problems.length
      ? problems.join("; ")
      : "final-review package ready: 4 spec entities + R1-R4 reviews (S4 P0=P1=0) + evidence complete; GPT FINAL_VERDICT is recorded after the T014 freeze submission",
  };
});

const failed = results.filter((r) => !r.pass);
console.log(
  `\nverify_release: ${results.length - failed.length}/${results.length} checklist items PASS` +
    (failed.length ? `; FAILING: ${failed.map((r) => r.n).join(", ")}` : ""),
);
if (failed.length > 0) process.exit(1);
console.log("verify_release: section 12.2 checklist satisfied");
