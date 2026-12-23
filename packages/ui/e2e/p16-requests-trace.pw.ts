import type { Server } from "node:http";
import type { TraceResponse } from "@nestrix-js/protocol";
import { expect, type Page, test } from "@playwright/test";

import { openMoreFilters, requestRows } from "./helpers.ts";
import type { MockApi } from "./mock-api.ts";
import { dbTrace } from "./mock-db-trace.ts";
import { BASE_PATH, startServer } from "./serve.ts";

// Phase 16: the request list first, and a request that says what is wrong.
let server: Server;
let origin: string;
let mock: MockApi;
const url = (hash: string) => `${origin}${BASE_PATH}/#/${hash}`;

test.beforeAll(async () => {
  ({ server, origin, mock } = await startServer());
});
test.afterAll(() => {
  server.close();
});
test.beforeEach(() => {
  mock.reset();
});

const timelineCalls = () =>
  mock.requests.filter((r) => r.startsWith("traces/timeline")).length;
const moreFilters = (page: Page) =>
  page.getByRole("button", { name: /^More filters/ });
const noSidewaysScroll = async (page: Page) =>
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    ),
  ).toBeLessThanOrEqual(0);

test("More filters is folded, and no timeline is asked for until it opens", async ({
  page,
}) => {
  await page.goto(url("requests"));
  await expect(requestRows(page)).toHaveCount(50);
  await expect(page.getByTestId("request-count")).toHaveText(
    "Newest 50 requests",
  );
  await expect(moreFilters(page)).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("more-filters")).toHaveCount(0);
  await expect(page.getByTestId("kpi-strip")).toHaveCount(0);
  expect(timelineCalls()).toBe(0);

  await moreFilters(page).click();
  await expect(page.getByTestId("timeline")).toHaveAttribute(
    "data-buckets",
    "15",
  );
  expect(timelineCalls()).toBeGreaterThan(0);
  await moreFilters(page).click();
  await expect(page.getByTestId("more-filters")).toHaveCount(0);
});

test("More filters opens from the URL and says how many filters are on", async ({
  page,
}) => {
  await page.goto(url("requests?method=GET&release=1.4.2&search=orders"));
  await expect(page.getByTestId("more-filters")).toBeVisible();
  await expect(page.getByTestId("filter-count")).toContainText("2");
  // Folding is the user's choice, and it keeps the filters and their count.
  await moreFilters(page).click();
  await expect(page.getByTestId("more-filters")).toHaveCount(0);
  await expect(page.getByTestId("filter-count")).toContainText("2");
});

test("Failed only sets hasErrors and does not open the panel", async ({
  page,
}) => {
  await page.goto(url("requests"));
  const toggle = page.getByRole("button", { name: "Failed only" });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(page).toHaveURL(/hasErrors=true/);
  await expect
    .poll(() => mock.traceRequests().at(-1)?.get("hasErrors"))
    .toBe("true");
  await expect(page.getByTestId("more-filters")).toHaveCount(0);
  await toggle.click();
  await expect(page).not.toHaveURL(/hasErrors/);
});

test("results are plain words with the code; 5xx is bold", async ({ page }) => {
  mock.reset(0);
  for (const statusCode of [200, 302, 401, 403, 404, 422, 500])
    mock.push(1, { statusCode, error: statusCode >= 500 });
  mock.push(1, { statusCode: undefined, error: false, type: "job" });
  await page.goto(url("requests"));
  const results = page.getByTestId("result");
  await expect(results).toHaveText([
    "Done",
    "Failed 500",
    "Rejected 422",
    "Not found 404",
    "Not allowed 403",
    "Not signed in 401",
    "Redirect 302",
    "OK 200",
  ]);
  await expect(results.nth(1)).toHaveCSS("font-weight", "600");
  await expect(results.nth(3)).toHaveCSS("font-weight", "400");
});

test("the time strip is coloured with times and neutral without them", async ({
  page,
}) => {
  mock.reset(0);
  mock.push(1, { durationMs: 100, timeByKind: { db: 3, app: 1 } });
  mock.push(1, { durationMs: 50, timeByKind: undefined });
  await page.goto(url("requests"));
  const strips = page.getByTestId("time-strip");
  await expect(strips.nth(1).locator("[data-category]")).toHaveCount(2);
  await expect(strips.nth(0).locator("[data-category]")).toHaveCount(0);
  await expect(strips.nth(0)).toHaveAttribute("data-pct", "50.0");
  await expect(page.getByTestId("time-legend")).toHaveText("DatabaseYour code");
});

/** The database trace as a failed request: the handler and its first query threw. */
const failedTrace: TraceResponse = {
  ...dbTrace,
  spans: dbTrace.spans.map((span, i) =>
    i === 0
      ? {
          ...span,
          status: { code: "error" },
          attributes: {
            ...span.attributes,
            "http.response.status_code": 500,
          },
        }
      : i === 2
        ? { ...span, status: { code: "error", message: "connection lost" } }
        : span,
  ),
};

async function openTrace(page: Page, trace: TraceResponse) {
  await page.route("**/api/v1/trace?*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(trace),
    }),
  );
  await page.goto(url(`traces/${trace.traceId}`));
  await expect(page.getByTestId("span-row").first()).toBeVisible();
}

test("a failed request says where it failed and selects that span", async ({
  page,
}) => {
  await openTrace(page, failedTrace);
  await expect(page.getByTestId("trace-status")).toHaveText("Failed 500");
  const banner = page.getByTestId("failed-banner");
  await expect(banner).toContainText("first in SELECT users");
  await expect(banner).toContainText("connection lost");
  await banner.getByRole("button", { name: "Show the span" }).click();
  await expect(page.getByTestId("detail-name")).toHaveText("SELECT users");
  await expect(
    page.locator('[data-testid="span-row"][aria-selected="true"]'),
  ).toHaveAttribute("data-span-id", dbTrace.spans[2]?.spanId ?? "");
});

test("a repeated SELECT is named and can be shown in the waterfall", async ({
  page,
}) => {
  await openTrace(page, dbTrace);
  await expect(page.getByTestId("failed-banner")).toHaveCount(0);
  const banner = page.getByTestId("repeated-banner");
  await expect(banner).toContainText(
    "The same query ran 3 times and took 30 ms of 400 ms",
  );
  await expect(banner).toContainText("One query could fetch them all.");
  const show = banner.getByRole("button", { name: "Show the 3 queries" });
  await show.click();
  await expect(
    page.locator('[data-testid="span-row"][data-highlighted="true"]'),
  ).toHaveCount(3);
  await expect(show).toHaveAttribute("aria-pressed", "true");
});

test("a repeated write promises nothing, and a clean request has no banner", async ({
  page,
}) => {
  await openTrace(page, {
    ...dbTrace,
    spans: dbTrace.spans.map((span) =>
      span.name === "SELECT users"
        ? {
            ...span,
            attributes: {
              ...span.attributes,
              "db.query.text": "UPDATE users SET seen = now()",
            },
          }
        : span,
    ),
  });
  const banner = page.getByTestId("repeated-banner");
  await expect(banner).toBeVisible();
  await expect(banner).not.toContainText("fetch them all");

  await page.unrouteAll();
  await openTrace(page, { ...dbTrace, spans: dbTrace.spans.slice(0, 2) });
  await page.reload();
  await expect(page.getByTestId("span-row")).toHaveCount(2);
  await expect(page.getByTestId("repeated-banner")).toHaveCount(0);
  await expect(page.getByTestId("failed-banner")).toHaveCount(0);
});

test("with one banner the waterfall starts above 420 px at 1440x900", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openTrace(page, dbTrace);
  await expect(page.getByTestId("repeated-banner")).toBeVisible();
  const box = await page.getByTestId("waterfall").boundingBox();
  expect(box?.y).toBeLessThan(420);
});

test("both pages fit 390 px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url("requests"));
  await expect(requestRows(page).first()).toBeVisible();
  await noSidewaysScroll(page);
  await openMoreFilters(page);
  await expect(page.getByTestId("timeline").locator("canvas")).toHaveCount(1);
  await noSidewaysScroll(page);
  await openTrace(page, failedTrace);
  await noSidewaysScroll(page);
});
