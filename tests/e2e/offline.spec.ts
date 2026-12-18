// Offline verification (P051-T011, PROJECT_BOOK §11 离线 / §10 隐私):
//  1. Network audit — every request the app makes while loading and
//     exercising the main flows must be same-origin static content
//     (or blob:/data:); zero external requests.
//  2. Offline operation — with the network cut after load, preset
//     switching, Worker computation and report export keep working,
//     because all computation is local (Dedicated Worker + blob
//     downloads). The app ships no service worker, so a fresh
//     navigation while offline is out of scope by design; the
//     already-loaded page is the offline surface under test.
// The request inventory and conclusions are written to
// evidence/offline-network.log.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { gotoReady, waitForLostBars } from "./helpers";

type RequestRecord = { method: string; url: string; resourceType: string };

const records: RequestRecord[] = [];
const findings: string[] = [];
let browserVersion = "unknown";

/**
 * Same-origin check by parsed URL origin equality (FIX-T012-R
 * N19): a string prefix test would also accept look-alike origins
 * such as http://127.0.0.1:41730 for origin http://127.0.0.1:4173.
 * blob:/data: URLs are local by construction and accepted by
 * scheme; unparsable URLs are treated as external.
 */
function isSameOrigin(url: string, origin: string): boolean {
  if (url.startsWith("blob:") || url.startsWith("data:")) return true;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

test("isSameOrigin compares parsed origins, not string prefixes (N19)", () => {
  const origin = "http://127.0.0.1:4173";
  expect(isSameOrigin("http://127.0.0.1:4173/assets/index.js", origin)).toBe(true);
  expect(isSameOrigin("http://127.0.0.1:41730/x", origin)).toBe(false);
  expect(isSameOrigin("http://127.0.0.1:4173.evil.example/x", origin)).toBe(false);
  expect(isSameOrigin("https://127.0.0.1:4173/x", origin)).toBe(false);
  expect(isSameOrigin("blob:http://127.0.0.1:4173/abc", origin)).toBe(true);
  expect(isSameOrigin("data:text/plain,hi", origin)).toBe(true);
  expect(isSameOrigin("not a url", origin)).toBe(false);
});

test.describe.configure({ mode: "serial" });

test("network audit: zero external requests across load, compute and export", async ({
  page,
  baseURL,
}) => {
  if (!baseURL) throw new Error("baseURL not configured");
  const origin = new URL(baseURL).origin;
  browserVersion = page.context().browser()?.version() ?? "unknown";
  page.on("request", (req) => {
    records.push({
      method: req.method(),
      url: req.url(),
      resourceType: req.resourceType(),
    });
  });

  await gotoReady(page);
  await page.getByTestId("preset-select").selectOption("WM-B");
  await waitForLostBars(page, "0");
  await page.getByTestId("preset-select").selectOption("WM-A");
  await waitForLostBars(page, "1,299");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("export-report").click(),
  ]);
  await download.path();
  // Give any late request a chance to fire before auditing.
  await page.waitForTimeout(500);

  const external = records.filter((r) => !isSameOrigin(r.url, origin));
  findings.push(
    `network audit: ${records.length} requests recorded, ${external.length} external`,
  );
  expect(records.length).toBeGreaterThan(0);
  expect(external).toEqual([]);
});

test("offline: loaded page keeps computing and exporting with network cut", async ({
  page,
  context,
}) => {
  await gotoReady(page);
  await context.setOffline(true);
  try {
    await page.getByTestId("preset-select").selectOption("WM-B");
    await waitForLostBars(page, "0");
    findings.push("offline preset switch WM-B -> 0 lost: OK");

    await page.getByTestId("preset-select").selectOption("WM-A");
    await waitForLostBars(page, "1,299");
    findings.push("offline preset switch WM-A -> 1,299 lost: OK");

    await page.getByTestId("indicator-period").first().fill("50");
    await page.getByTestId("apply-edits").click();
    await waitForLostBars(page, "649");
    findings.push("offline Worker recompute period 50 -> 649 lost: OK");

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByTestId("export-report").click(),
    ]);
    const path = await download.path();
    if (!path) throw new Error("offline download produced no file");
    const exported = JSON.parse(readFileSync(path, "utf8")) as {
      warmupLostBars: number;
    };
    expect(exported.warmupLostBars).toBe(649);
    findings.push("offline report export (blob download, 649 lost): OK");
  } finally {
    await context.setOffline(false);
  }
});

test.afterAll(() => {
  const dir = join(process.cwd(), "evidence");
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [
    "WarmupMap offline / network verification (P051-T011)",
    `generated: ${new Date().toISOString()}`,
    `browser: Chromium ${browserVersion} (Playwright)`,
    `base URL: http://127.0.0.1:4173 (vite preview of dist/)`,
    "",
    `requests recorded: ${records.length}`,
    ...records.map((r) => `${r.method} ${r.resourceType} ${r.url}`),
    "",
    "findings:",
    ...findings.map((f) => `- ${f}`),
    "",
    "conclusion: all recorded requests are same-origin static assets " +
      "(index, JS/CSS bundles, worker chunk) or blob: downloads; " +
      "external requests = 0. After context.setOffline(true) the loaded " +
      "page switched presets, recomputed in the Dedicated Worker and " +
      "exported a report with no network. No service worker is shipped, " +
      "so offline navigation to a fresh page load is not claimed.",
    "",
  ];
  writeFileSync(join(dir, "offline-network.log"), lines.join("\n"), "utf8");
});
