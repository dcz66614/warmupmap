// Screenshot evidence (P051-T011): at least six captures written to
// evidence/screenshots/ — WM-A full page, dependency graph, timeline,
// loss map, WM-B full page, WM-F1 full page. Each capture asserts the
// file exists and is non-trivial in size so a blank render fails loudly.
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { gotoReady, selectPreset } from "./helpers";

const DIR = join(process.cwd(), "evidence", "screenshots");

function expectScreenshot(name: string): void {
  const path = join(DIR, name);
  expect(existsSync(path), `${name} should exist`).toBe(true);
  expect(statSync(path).size, `${name} should be non-trivial`).toBeGreaterThan(
    10_000,
  );
}

test("captures the six required screenshots", async ({ page }) => {
  mkdirSync(DIR, { recursive: true });
  await page.setViewportSize({ width: 1600, height: 1100 });
  await gotoReady(page);

  await page.screenshot({ path: join(DIR, "wm-a-full.png"), fullPage: true });
  expectScreenshot("wm-a-full.png");

  const graph = page.getByTestId("dependency-graph");
  await graph.scrollIntoViewIfNeeded();
  await graph.screenshot({ path: join(DIR, "wm-a-dependency-graph.png") });
  expectScreenshot("wm-a-dependency-graph.png");

  const timeline = page.getByTestId("timeline-slot");
  await timeline.scrollIntoViewIfNeeded();
  await timeline.screenshot({ path: join(DIR, "wm-a-timeline.png") });
  expectScreenshot("wm-a-timeline.png");

  const lossmap = page.getByTestId("lossmap-slot");
  await lossmap.scrollIntoViewIfNeeded();
  await lossmap.screenshot({ path: join(DIR, "wm-a-lossmap.png") });
  expectScreenshot("wm-a-lossmap.png");

  await selectPreset(page, "WM-B", "0");
  await page.screenshot({ path: join(DIR, "wm-b-full.png"), fullPage: true });
  expectScreenshot("wm-b-full.png");

  await page.getByTestId("preset-select").selectOption("WM-F1");
  await expect(page.getByTestId("summary-status")).toContainText(
    "INSUFFICIENT_HISTORY",
    { timeout: 20_000 },
  );
  await page.screenshot({ path: join(DIR, "wm-f1-full.png"), fullPage: true });
  expectScreenshot("wm-f1-full.png");
});
