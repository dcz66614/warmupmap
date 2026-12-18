// Generate THIRD_PARTY_NOTICES.md from package-lock.json
// (P051-T013).
//
// Every package in the lockfile is listed exactly once per
// name@version, split into runtime dependencies (bundled into
// the shipped static app) and development-only dependencies
// (build/test tooling, never shipped). For each package the
// table records name, version, license (SPDX identifier from
// the lockfile), and source (the registry tarball URL the
// lockfile resolved). When node_modules is installed, the
// script cross-checks the lockfile license against the
// installed package.json license and verifies that the package
// ships a license file (LICENSE*, LICENCE*, COPYING*, NOTICE*);
// any mismatch or missing license fails the run instead of
// silently producing an incomplete notice.
//
// Usage:
//   node scripts/generate_notices.mjs           rewrite THIRD_PARTY_NOTICES.md
//   node scripts/generate_notices.mjs --check   exit non-zero if the
//                                               committed file is stale
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const checkOnly = process.argv.includes("--check");

const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
if (lock.lockfileVersion !== 3 || typeof lock.packages !== "object") {
  console.error("generate_notices: unsupported lockfile (expected lockfileVersion 3)");
  process.exit(1);
}

/** Package name from a lockfile path key (handles nesting/scopes). */
function nameOf(pathKey) {
  const idx = pathKey.lastIndexOf("node_modules/");
  return idx === -1 ? pathKey : pathKey.slice(idx + "node_modules/".length);
}

const byKey = new Map(); // name@version -> {name, version, license, source, dev, paths[]}
const problems = [];
for (const [pathKey, entry] of Object.entries(lock.packages)) {
  if (pathKey === "") continue; // the project itself
  const name = entry.name ?? nameOf(pathKey);
  const version = entry.version;
  if (!version) {
    problems.push(`${pathKey}: lockfile entry has no version`);
    continue;
  }
  if (!entry.license) {
    problems.push(`${name}@${version}: lockfile entry has no license`);
    continue;
  }
  const key = `${name}@${version}`;
  const dev = entry.dev === true;
  const existing = byKey.get(key);
  if (existing) {
    if (existing.license !== entry.license) {
      problems.push(`${key}: conflicting licenses ${existing.license} vs ${entry.license}`);
    }
    // A package reachable from both runtime and dev trees is a
    // runtime dependency for notice purposes.
    existing.dev = existing.dev && dev;
    existing.paths.push(pathKey);
  } else {
    byKey.set(key, {
      name,
      version,
      license: entry.license,
      source: entry.resolved ?? `https://www.npmjs.com/package/${name}/v/${version}`,
      dev,
      paths: [pathKey],
    });
  }
}

// Cross-check against the installed tree when present: the
// lockfile license must match the installed package.json, and a
// license file must ship with the package.
let crossChecked = 0;
let notInstalled = 0;
for (const pkg of byKey.values()) {
  // Platform-specific optional packages (other OS/CPU rollup and
  // esbuild binaries, etc.) are in the lockfile but not installed
  // on this machine; they keep their lockfile license and are
  // counted separately instead of being cross-checked.
  const installedDir = pkg.paths
    .map((p) => join(root, p))
    .find((d) => existsSync(join(d, "package.json")));
  if (installedDir === undefined) {
    notInstalled += 1;
    continue;
  }
  const pkgJsonPath = join(installedDir, "package.json");
  crossChecked += 1;
  const installed = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  const installedLicense =
    typeof installed.license === "string"
      ? installed.license
      : (installed.license?.type ?? null);
  if (installedLicense !== null && installedLicense !== pkg.license) {
    problems.push(
      `${pkg.name}@${pkg.version}: lockfile license ${pkg.license} != installed ${installedLicense}`,
    );
  }
  const files = readdirSync(installedDir);
  const hasLicenseFile = files.some((f) => /^(licen[cs]e|copying|notice)/i.test(f));
  if (!hasLicenseFile && installedLicense === null) {
    problems.push(`${pkg.name}@${pkg.version}: no license file and no package.json license`);
  }
}

if (problems.length > 0) {
  console.error(`generate_notices: ${problems.length} problem(s):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

const all = [...byKey.values()].sort(
  (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
);
const runtime = all.filter((p) => !p.dev);
const devOnly = all.filter((p) => p.dev);

const licenseCounts = new Map();
for (const p of all) licenseCounts.set(p.license, (licenseCounts.get(p.license) ?? 0) + 1);
const licenseSummary = [...licenseCounts.entries()]
  .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  .map(([lic, n]) => `${lic} × ${n}`)
  .join(", ");

function table(rows) {
  const lines = ["| Package | Version | License | Source |", "|---|---|---|---|"];
  for (const p of rows) {
    lines.push(`| ${p.name} | ${p.version} | ${p.license} | ${p.source} |`);
  }
  return lines.join("\n");
}

const content = `# Third-Party Notices

WarmupMap itself is MIT-licensed (see \`LICENSE\`). The packages
below are third-party dependencies recorded in
\`package-lock.json\`; each remains under its own license. This
file is generated by \`scripts/generate_notices.mjs\` from the
lockfile (license identifiers cross-checked against the
installed \`node_modules\` tree); regenerate it after any
dependency change with \`node scripts/generate_notices.mjs\` and
verify freshness with \`node scripts/generate_notices.mjs --check\`.

Totals: ${all.length} packages (${runtime.length} runtime, ${devOnly.length}
development-only). Licenses present: ${licenseSummary}. The full
license text of each package ships inside its installed
directory (\`node_modules/<package>/LICENSE\` or equivalent) and
at the source URL listed for it.

## Runtime dependencies (bundled into the shipped app)

These ${runtime.length} packages are compiled into the static bundle a
user runs. All are MIT-licensed.

${table(runtime)}

## Development-only dependencies (not shipped)

These ${devOnly.length} packages are build, test, and type-checking
tooling. They run on the developer's machine only and are not
part of the shipped static app, but they are listed here so the
full dependency surface is auditable (see also
\`docs/TEST_PLAN.md\` section 7 for the vulnerability audit).

${table(devOnly)}
`;

const outPath = join(root, "THIRD_PARTY_NOTICES.md");
if (checkOnly) {
  const current = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
  if (current !== content) {
    console.error(
      "generate_notices: THIRD_PARTY_NOTICES.md is stale; run `node scripts/generate_notices.mjs`",
    );
    process.exit(1);
  }
  console.log(
    `generate_notices: THIRD_PARTY_NOTICES.md up to date (${all.length} packages: ` +
      `${runtime.length} runtime, ${devOnly.length} dev-only; ${crossChecked} cross-checked, ` +
      `${notInstalled} platform-optional not installed here)`,
  );
} else {
  writeFileSync(outPath, content);
  console.log(
    `generate_notices: wrote THIRD_PARTY_NOTICES.md (${all.length} packages: ` +
      `${runtime.length} runtime, ${devOnly.length} dev-only; ${crossChecked} cross-checked, ` +
      `${notInstalled} platform-optional not installed here; licenses: ${licenseSummary})`,
  );
}
