// Shared helpers for the WarmupMap Playwright E2E suite (P051-T011).
// Everything here drives the built app through its public data-testid
// assertion surface (frozen by T008/T009 handoffs); no business code is
// imported except the deterministic preset/io fixtures used to build
// import payloads and the core digest oracle for export cross-checks.
import { expect, type Page } from "@playwright/test";

/** Wait until the report summary shows the given lost-bars text. */
export async function waitForLostBars(page: Page, text: string): Promise<void> {
  await expect(page.getByTestId("summary-lost-bars")).toHaveText(text, {
    timeout: 20_000,
  });
}

/** Open the app and wait for the default WM-A report to be computed. */
export async function gotoReady(page: Page): Promise<void> {
  await page.goto("/");
  await waitForLostBars(page, "1,299");
}

/** Select a built-in preset and wait for its lost-bars value. */
export async function selectPreset(
  page: Page,
  presetId: string,
  lostBarsText: string,
): Promise<void> {
  await page.getByTestId("preset-select").selectOption(presetId);
  await waitForLostBars(page, lostBarsText);
}
