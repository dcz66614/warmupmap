// WarmupMap end-to-end coverage (P051-T011): the §11 acceptance rows and
// the T011 task card exercised against `vite preview` of the built app.
// Assertions use the data-testid surface frozen by the T008/T009
// handoffs; expected values are the hand-derived WM-A..WM-F truths
// (PROJECT_BOOK §8 / §11), not values read back from the implementation.
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { analyzeWarmup } from "../../src/core/analyze";
import { getPreset } from "../../src/fixtures/presets";
import { exportSeriesCsv } from "../../src/io/csv";
import { exportInput } from "../../src/io/json";
import { gotoReady, selectPreset, waitForLostBars } from "./helpers";

function presetInput(id: string) {
  const preset = getPreset(id);
  if (!preset) throw new Error(`preset ${id} missing`);
  return preset.build();
}

test.describe("WM-A default load (§11 sample statistics, execution semantics)", () => {
  test("shows 1,299 / 3,380 / 38.43%, signal 1299, exec 1300, Dedicated Worker", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(`pageerror: ${err.message}`));

    await gotoReady(page);

    await expect(page.getByTestId("summary-total-bars")).toHaveText("3,380");
    await expect(page.getByTestId("summary-lost-rate")).toHaveText("38.43%");
    await expect(page.getByTestId("summary-status")).toContainText("READY");
    await expect(page.getByTestId("summary-signal-bar")).toContainText("index 1299");
    await expect(page.getByTestId("summary-signal-bar")).toContainText(
      "2026-05-22T16:00:00Z",
    );
    await expect(page.getByTestId("summary-exec-bar")).toContainText("index 1300");
    await expect(page.getByTestId("summary-exec-bar")).toContainText(
      "2026-05-25T09:30:00Z",
    );
    // Signal and execution are separate bars; the 1-bar lag is not warm-up loss.
    await expect(page.getByTestId("summary-exec-lag")).toHaveText("1");

    const workerMode = page.getByTestId("worker-mode");
    await expect(workerMode).toContainText("Dedicated Worker");
    await expect(workerMode).not.toContainText("回退");

    // Dependency graph: 2 series + 1 indicator + gate; 2 edges.
    const graph = page.getByTestId("dependency-graph");
    await expect(graph).toHaveAttribute("data-node-count", "4");
    await expect(graph).toHaveAttribute("data-edge-count", "2");
    await expect(page.getByTestId("graph-node")).toHaveCount(4);
    await expect(page.getByTestId("graph-edge")).toHaveCount(2);

    // Timeline markers carry the exact report indices/times.
    const signalMarker = page.getByTestId("timeline-signal-marker");
    await expect(signalMarker).toHaveAttribute("data-index", "1299");
    await expect(signalMarker).toHaveAttribute("data-time", "2026-05-22T16:00:00Z");
    await expect(page.getByTestId("timeline-exec-marker")).toHaveAttribute(
      "data-index",
      "1300",
    );
    await expect(page.getByTestId("timeline-exec-lag")).toHaveCount(1);
    await expect(page.getByTestId("timeline-warmup-shadow")).toHaveCount(1);

    // Loss map counts match the report verbatim.
    await expect(page.getByTestId("lossmap-total")).toHaveText("3,380");
    await expect(page.getByTestId("lossmap-lost")).toHaveText("1,299");
    await expect(page.getByTestId("lossmap-lost-rate")).toHaveText("38.43%");
    await expect(page.getByTestId("lossmap-legend-lost")).toHaveAttribute(
      "data-count",
      "1299",
    );
    await expect(page.getByTestId("lossmap-legend-awaitingExec")).toHaveAttribute(
      "data-count",
      "1",
    );
    const columnCount = Number(
      await page.getByTestId("lossmap-columns").getAttribute("data-column-count"),
    );
    expect(columnCount).toBeGreaterThan(0);
    expect(columnCount).toBeLessThanOrEqual(260);

    expect(consoleErrors).toEqual([]);
  });

  test("is deterministic across reload (§11 determinism)", async ({ page }) => {
    await gotoReady(page);
    const digestBefore = await page.getByTestId("report-summary").textContent();
    await page.reload();
    await waitForLostBars(page, "1,299");
    const digestAfter = await page.getByTestId("report-summary").textContent();
    expect(digestAfter).toBe(digestBefore);
    // The displayed digest prefix equals the core digest for WM-A.
    const expectedDigest = analyzeWarmup(presetInput("WM-A")).inputDigest;
    expect(digestAfter).toContain(expectedDigest.slice(0, 16));
  });
});

test.describe("preset switching", () => {
  test("WM-B: 0 lost bars inside the evaluation window (§11 warm-up history)", async ({
    page,
  }) => {
    await gotoReady(page);
    await selectPreset(page, "WM-B", "0");
    await expect(page.getByTestId("summary-lost-rate")).toHaveText("0.00%");
    await expect(page.getByTestId("lossmap-lost")).toHaveText("0");
    // §8.2 literal (FIX-T012-R N18): same window as WM-A; the
    // signal bar is the last warm-up bar before the window.
    await expect(page.getByTestId("summary-signal-bar")).toContainText("index 1299");
    await expect(page.getByTestId("summary-signal-bar")).toContainText(
      "2026-01-02T16:00:00Z",
    );
    await expect(page.getByTestId("summary-exec-bar")).toContainText(
      "2026-01-05T09:30:00Z",
    );
    await expect(page.getByTestId("timeline-prewindow")).toHaveCount(1);
    await expect(page.getByTestId("timeline-warmup-shadow")).toHaveCount(0);
    await expect(
      page.locator('[data-testid="lossmap-column-segment"][data-segment="lost"]'),
    ).toHaveCount(0);
  });

  test("WM-D15: delayed availability moves the signal to bar 1300", async ({
    page,
  }) => {
    await gotoReady(page);
    await selectPreset(page, "WM-D15", "1,300");
    await expect(page.getByTestId("summary-signal-bar")).toContainText("index 1300");
    await expect(page.getByTestId("timeline-signal-marker")).toHaveAttribute(
      "data-index",
      "1300",
    );
    await expect(page.getByTestId("timeline-effective-marker")).toHaveAttribute(
      "data-time",
      "2026-05-22T16:15:00Z",
    );
    await expect(page.getByTestId("timeline-awaiting-close")).toHaveCount(1);
  });

  test("WM-F1: INSUFFICIENT_HISTORY with no invented dates", async ({ page }) => {
    await gotoReady(page);
    await page.getByTestId("preset-select").selectOption("WM-F1");
    await expect(page.getByTestId("summary-status")).toContainText(
      "INSUFFICIENT_HISTORY",
      { timeout: 20_000 },
    );
    await expect(page.getByTestId("summary-signal-bar")).toHaveText("—");
    await expect(page.getByTestId("summary-exec-bar")).toHaveText("—");
    await expect(page.getByTestId("summary-effective-at")).toHaveText("—");
    await expect(page.getByTestId("timeline-signal-marker")).toHaveCount(0);
    await expect(page.getByTestId("timeline-exec-marker")).toHaveCount(0);
    await expect(page.getByTestId("timeline-status-note")).toContainText(
      "INSUFFICIENT_HISTORY",
    );
    await expect(page.getByTestId("warnings-list")).toContainText(
      "INSUFFICIENT_REQUIRED",
    );
    const nodeClass = await page
      .locator('[data-testid="graph-node"][data-node-id="daily-sma-100"]')
      .getAttribute("class");
    expect(nodeClass).toContain("st-blocked");
  });
});

test.describe("imports (§11 input correctness)", () => {
  test("imports a valid JSON file and recomputes (WM-E: 28 lost)", async ({
    page,
  }) => {
    await gotoReady(page);
    const json = exportInput(presetInput("WM-E"));
    await page.getByTestId("json-file-input").setInputFiles({
      name: "wm-e.json",
      mimeType: "application/json",
      buffer: Buffer.from(json, "utf8"),
    });
    await waitForLostBars(page, "28");
    await expect(page.getByTestId("summary-total-bars")).toHaveText("40");
    await expect(page.getByTestId("validation-errors")).toHaveCount(0);
    await expect(page.getByTestId("case-name")).toContainText("wm-e.json");
  });

  test("rejects an invalid JSON file with itemized code/path/message errors", async ({
    page,
  }) => {
    await gotoReady(page);
    const bad = readFileSync("tests/fixtures/invalid/missing_timezone.json", "utf8");
    await page.getByTestId("json-file-input").setInputFiles({
      name: "missing_timezone.json",
      mimeType: "application/json",
      buffer: Buffer.from(bad, "utf8"),
    });
    const errors = page.getByTestId("validation-errors");
    await expect(errors).toBeVisible({ timeout: 10_000 });
    const items = page.getByTestId("validation-error");
    expect(await items.count()).toBeGreaterThanOrEqual(1);
    await expect(errors).toContainText("MISSING_TIMEZONE");
    // Each item carries a field path, not just a code.
    await expect(items.first()).toContainText(/evaluation|series/);
    // The current input is unchanged after a failed import.
    await expect(page.getByTestId("summary-lost-bars")).toHaveText("1,299");

    // A second, structurally different failure is also itemized.
    const dup = readFileSync(
      "tests/fixtures/invalid/duplicate_series_id.json",
      "utf8",
    );
    await page.getByTestId("json-paste").fill(dup);
    await page.getByTestId("json-paste-load").click();
    await expect(errors).toContainText("DUPLICATE_ID", { timeout: 10_000 });
    await expect(page.getByTestId("summary-lost-bars")).toHaveText("1,299");
  });

  test("assembles WM-A from two CSV files (1299 lost)", async ({ page }) => {
    await gotoReady(page);
    const input = presetInput("WM-A");
    const files = input.series.map((s) => ({
      name: `csv-${s.id}.csv`,
      mimeType: "text/csv",
      buffer: Buffer.from(exportSeriesCsv(s), "utf8"),
    }));
    await page.getByTestId("csv-file-input").setInputFiles(files);
    await expect(page.getByTestId("csv-series-row")).toHaveCount(2);
    const idInputs = page.getByTestId("csv-series-id");
    await idInputs.nth(0).fill("base-30m");
    await idInputs.nth(1).fill("daily");
    const tfInputs = page.getByTestId("csv-timeframe");
    await tfInputs.nth(0).fill("30m");
    await tfInputs.nth(1).fill("1D");
    await page.getByTestId("csv-build").click();
    await expect(page.getByTestId("case-name")).toContainText("CSV", {
      timeout: 20_000,
    });
    await waitForLostBars(page, "1,299");
    await expect(page.getByTestId("validation-errors")).toHaveCount(0);
  });
});

test.describe("graph interaction (§4.3)", () => {
  test("clicking a node highlights its upstream series and downstream Gate", async ({
    page,
  }) => {
    await gotoReady(page);
    await page
      .locator('[data-testid="graph-node"][data-node-id="daily-sma-100"]')
      .click();
    const detail = page.getByTestId("node-detail");
    await expect(detail).toBeVisible();
    await expect(detail).toContainText("firstUsableAt");
    await expect(detail).toContainText(/requiredHistoryBars\s*100/);
    await expect(
      page.locator('[data-testid="graph-node"][data-node-id="daily-sma-100"]'),
    ).toHaveAttribute("data-highlighted", "true");
    await expect(
      page.locator('[data-testid="graph-node"][data-node-id="daily"]'),
    ).toHaveAttribute("data-highlighted", "true");
    await expect(
      page.locator('[data-testid="graph-node"][data-node-kind="gate"]'),
    ).toHaveAttribute("data-highlighted", "true");
    await expect(
      page.locator('[data-testid="graph-node"][data-node-id="base-30m"]'),
    ).toHaveAttribute("data-highlighted", "false");
  });

  test("clicking the Gate traces the determining branch", async ({ page }) => {
    await gotoReady(page);
    // The determining branch is named even before any selection.
    await expect(page.getByTestId("critical-branch-summary")).toContainText(
      "daily-sma-100",
    );
    await page.locator('[data-testid="graph-node"][data-node-kind="gate"]').click();
    const sma = page.locator(
      '[data-testid="graph-node"][data-node-id="daily-sma-100"]',
    );
    await expect(sma).toHaveAttribute("data-critical", "true");
    await expect(sma).toHaveAttribute("data-highlighted", "true");
    await expect(page.getByTestId("node-detail")).toContainText("daily-sma-100");
  });
});

test.describe("timeline and loss-map location (§4.3)", () => {
  test("clicking the signal marker locates bar 1299", async ({ page }) => {
    await gotoReady(page);
    await page.getByTestId("timeline-signal-marker").click();
    await expect(page.getByTestId("located-bar")).toContainText("#1299");
  });

  test("clicking loss-map columns locates bars in each segment", async ({
    page,
  }) => {
    await gotoReady(page);
    await page
      .locator('[data-testid="lossmap-column-segment"][data-segment="lost"]')
      .first()
      .click();
    await expect(page.getByTestId("located-bar")).toContainText("#0");
    await page
      .locator('[data-testid="lossmap-column-segment"][data-segment="executable"]')
      .first()
      .click();
    await expect(page.getByTestId("located-bar")).toContainText("#1300");
  });
});

test.describe("editing and export", () => {
  test("editing period 100 -> 50 recomputes to 649 lost", async ({ page }) => {
    await gotoReady(page);
    await page.getByTestId("indicator-period").first().fill("50");
    await page.getByTestId("apply-edits").click();
    await waitForLostBars(page, "649");
  });

  test("exports the report JSON with fields matching the page and digest", async ({
    page,
  }) => {
    await gotoReady(page);
    const summaryText = await page.getByTestId("report-summary").textContent();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByTestId("export-report").click(),
    ]);
    const path = await download.path();
    if (!path) throw new Error("download produced no file");
    const exported = JSON.parse(readFileSync(path, "utf8")) as Record<
      string,
      unknown
    >;
    expect(exported.schema).toBe("warmupmap.report/1");
    expect(exported.status).toBe("READY");
    expect(exported.warmupLostBars).toBe(1299);
    expect(exported.totalEvaluationBars).toBe(3380);
    expect(exported.warmupLostRate).toBeCloseTo(1299 / 3380, 10);
    expect(exported.firstSignalBar).toEqual({
      index: 1299,
      closeAt: "2026-05-22T16:00:00Z",
    });
    expect(exported.firstExecutableBar).toEqual({
      index: 1300,
      openAt: "2026-05-25T09:30:00Z",
    });
    expect(exported.strategyEffectiveAt).toBe("2026-05-22T16:00:00Z");
    expect(exported.baseSeriesId).toBe("base-30m");
    expect(exported.evaluation).toEqual({
      start: "2026-01-05T09:30:00Z",
      end: "2027-01-01T16:00:00Z",
    });
    const digest = exported.inputDigest;
    expect(typeof digest).toBe("string");
    expect(digest as string).toMatch(/^[0-9a-f]{64}$/);
    // Digest agrees with both the page display and the core computation.
    expect(summaryText).toContain((digest as string).slice(0, 16));
    expect(digest).toBe(analyzeWarmup(presetInput("WM-A")).inputDigest);
    const indicators = exported.indicatorResults as Array<Record<string, unknown>>;
    expect(indicators).toHaveLength(1);
    expect(indicators[0]?.id).toBe("daily-sma-100");
    expect(indicators[0]?.firstUsableAt).toBe("2026-05-22T16:00:00Z");
    expect(indicators[0]?.usableIndex).toBe(99);
  });

  test("exports the indicator metrics CSV", async ({ page }) => {
    await gotoReady(page);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByTestId("export-metrics-csv").click(),
    ]);
    const path = await download.path();
    if (!path) throw new Error("download produced no file");
    const csv = readFileSync(path, "utf8");
    expect(csv).toContain("daily-sma-100,SMA,1D,100");
    expect(csv).toContain("2026-05-22T16:00:00Z");
    expect(csv.trimEnd().split("\n")).toHaveLength(2); // header + 1 indicator
  });
});

test.describe("indicator editor CRUD (FIX-T012-R N7)", () => {
  test("create SMA10(daily-sma-100), switch kind to EMA, delete restores WM-A", async ({
    page,
  }) => {
    await gotoReady(page);

    // Create a new indicator on top of daily-sma-100.
    await page.getByTestId("add-indicator").click();
    await expect(page.getByTestId("indicator-row")).toHaveCount(2);
    await page.getByTestId("new-indicator-id").fill("sma10-of-100");
    await page.getByTestId("indicator-kind").nth(1).selectOption("SMA");
    await page
      .getByTestId("indicator-input")
      .nth(1)
      .selectOption("node:daily-sma-100");
    await page.getByTestId("indicator-period").nth(1).fill("10");
    await page.getByTestId("indicator-required").nth(1).check();
    await page.getByTestId("apply-edits").click();

    // Daily fdi moves 99 -> 108, so the signal moves 1299 -> 1416.
    await waitForLostBars(page, "1,416");
    await expect(page.getByTestId("summary-signal-bar")).toContainText("index 1416");
    await expect(
      page.locator(
        '[data-testid="timeline-row"][data-node-id="sma10-of-100"] [data-testid="timeline-defined-marker"]',
      ),
    ).toHaveAttribute("data-own-index", "108");
    await expect(page.getByTestId("dependency-graph")).toHaveAttribute(
      "data-node-count",
      "5",
    );
    await expect(page.getByTestId("critical-branch-summary")).toContainText(
      "sma10-of-100",
    );

    // Switching the kind to EMA keeps fdi 108 (seeded at 99+9).
    await page.getByTestId("indicator-kind").nth(1).selectOption("EMA");
    await page.getByTestId("apply-edits").click();
    await expect(page.getByTestId("computing-banner")).toHaveCount(0, {
      timeout: 20_000,
    });
    await expect(page.getByTestId("summary-lost-bars")).toHaveText("1,416");
    await expect(
      page.locator(
        '[data-testid="timeline-row"][data-node-id="sma10-of-100"] [data-testid="timeline-defined-marker"]',
      ),
    ).toHaveAttribute("data-own-index", "108");

    // Deleting the indicator returns the Gate to daily-sma-100.
    await page.getByTestId("indicator-delete").nth(1).click();
    await expect(page.getByTestId("indicator-row")).toHaveCount(1);
    await page.getByTestId("apply-edits").click();
    await waitForLostBars(page, "1,299");
    await expect(page.getByTestId("summary-signal-bar")).toContainText("index 1299");
    await expect(page.getByTestId("dependency-graph")).toHaveAttribute(
      "data-node-count",
      "4",
    );
    await expect(page.getByTestId("critical-branch-summary")).toContainText(
      "daily-sma-100",
    );
  });
});

test.describe("main-thread fallback (FIX-T012-R N9)", () => {
  test("fallback computes correctly and Cancel takes effect between stages", async ({
    page,
  }) => {
    // Force the fallback: no Worker constructor in this page.
    await page.addInitScript(() => {
      Object.defineProperty(window, "Worker", {
        value: undefined,
        configurable: true,
      });
    });
    await gotoReady(page);
    await expect(page.getByTestId("worker-mode")).toContainText("主线程回退");
    await expect(page.getByTestId("summary-lost-bars")).toHaveText("1,299");

    // A large import keeps the validate stage busy long enough
    // for the Cancel click to land between stages. Per-series
    // limit is 200k bars, so use two 200k-bar series (400k
    // total, under the 500k cap).
    const iso = (ms: number): string =>
      new Date(ms).toISOString().replace(/\.000Z$/, "Z");
    const t0 = Date.UTC(2020, 0, 1, 0, 0);
    const baseBars: string[] = [];
    for (let i = 0; i < 200_000; i += 1) {
      baseBars.push(
        `{"openAt":"${iso(t0 + i * 30 * 60_000)}","closeAt":"${iso(t0 + (i + 1) * 30 * 60_000)}","close":${100 + (i % 7)}}`,
      );
    }
    const dailyBars: string[] = [];
    for (let i = 0; i < 200_000; i += 1) {
      const open = t0 + i * 24 * 60 * 60_000 + 570 * 60_000;
      dailyBars.push(
        `{"openAt":"${iso(open)}","closeAt":"${iso(open + 390 * 60_000)}","close":${100 + (i % 5)}}`,
      );
    }
    const doc =
      `{"schema":"warmupmap.spec/1","baseSeriesId":"base",` +
      `"evaluation":{"start":"${iso(t0)}","end":"${iso(t0 + 200_000 * 30 * 60_000)}"},` +
      `"series":[{"id":"base","timeframe":"30m","bars":[${baseBars.join(",")}]},` +
      `{"id":"daily","timeframe":"1D","bars":[${dailyBars.join(",")}]}],` +
      `"indicators":[{"id":"d","kind":"SMA","period":100,"input":{"seriesId":"daily","field":"close"}},` +
      `{"id":"s","kind":"SMA","period":20,"input":{"seriesId":"base","field":"close"}}],` +
      `"strategy":{"requiredIndicators":["d","s"],"signalTiming":"bar_close","executionTiming":"next_bar_open"}}`;
    await page.getByTestId("json-file-input").setInputFiles({
      name: "large.json",
      mimeType: "application/json",
      buffer: Buffer.from(doc, "utf8"),
    });

    // The fallback run blocks the main thread stage by stage, so
    // an external poll can miss the banner entirely. Click Cancel
    // from inside the page the moment the button renders (the
    // click lands before or between stages — both cancel), and
    // capture the banner text at that instant.
    const bannerText = await page.evaluate(
      () =>
        new Promise<string>((resolve) => {
          const tryClick = (): void => {
            const btn = document.querySelector<HTMLButtonElement>(
              '[data-testid="cancel-button"]',
            );
            if (btn) {
              const text =
                document.querySelector('[data-testid="computing-banner"]')
                  ?.textContent ?? "";
              btn.click();
              resolve(text);
            } else {
              setTimeout(tryClick, 0);
            }
          };
          tryClick();
        }),
    );
    expect(bannerText).toContain("主线程回退计算中");
    expect(bannerText).toContain("取消将在当前阶段结束后生效");

    await expect(page.getByTestId("cancelled-banner")).toBeVisible({
      timeout: 60_000,
    });
    // No result from the cancelled run is presented: the fresh
    // input has no report until a run completes.
    await expect(page.getByTestId("summary-empty")).toBeVisible();
    await expect(page.getByTestId("summary-lost-bars")).toHaveCount(0);

    // Re-running to completion produces the large input's report:
    // daily SMA100 usable at day-99 close (2020-04-09T16:00Z),
    // signal base bar 4783, so 4,783 of 200,000 bars are lost.
    await page.getByTestId("compute-button").click();
    await waitForLostBars(page, "4,783");
    await expect(page.getByTestId("summary-total-bars")).toHaveText("200,000");
    await expect(page.getByTestId("summary-signal-bar")).toContainText("index 4783");
  });
});

test.describe("narrow viewport", () => {
  test("400px wide: key numbers and nodes stay reachable, graph scrolls", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 400, height: 800 });
    await gotoReady(page);
    const lost = page.getByTestId("summary-lost-bars");
    await expect(lost).toBeVisible();
    await expect(lost).toHaveText("1,299");
    const box = await lost.boundingBox();
    if (!box) throw new Error("summary-lost-bars has no bounding box");
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(401);

    const gate = page.locator('[data-testid="graph-node"][data-node-kind="gate"]');
    await gate.scrollIntoViewIfNeeded();
    await expect(gate).toBeVisible();
    const scrollable = await page.evaluate(() => {
      const el = document.querySelector(".graph-scroll");
      return el !== null && el.scrollWidth >= el.clientWidth;
    });
    expect(scrollable).toBe(true);
  });
});
