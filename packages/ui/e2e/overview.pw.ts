import type { Server } from "node:http";
import type { Slo } from "@nestrix-js/protocol";
import { expect, test } from "@playwright/test";

import { recordViolations, requestRows, violations, watch } from "./helpers.ts";
import type { MockApi } from "./mock-api.ts";
import {
  degraded,
  degradedErrors,
  degradedQueries,
  empty,
  healthy,
  REPEATED_TRACE_ID,
  routeAnswers,
  uncovered,
} from "./mock-overview.ts";
import { BASE_PATH, startServer } from "./serve.ts";

let server: Server;
let origin: string;
let mock: MockApi;
const url = (hash = "") => `${origin}${BASE_PATH}/#/${hash}`;
const SHOTS = "test-results";

test.beforeAll(async () => {
  ({ server, origin, mock } = await startServer());
});
test.afterAll(() => {
  server.close();
});
test.beforeEach(() => {
  mock.reset(0);
  const routes = routeAnswers();
  mock.routeStats = routes.stats;
  mock.routeCompare = (q) =>
    routes.compare(Number(q.get("windowMinutes") ?? 15));
});

/** An app with a failing route, slower routes and a repeated query. */
function needsFixing() {
  mock.overview = (w) => degraded(w);
  mock.errorGroups = (w) => degradedErrors(w);
  mock.queryStats = (w) => degradedQueries(w);
}

test("something to fix: the verdict, the list in order, the charts and the routes", async ({
  page,
}) => {
  needsFixing();
  const problems = watch(page);
  await recordViolations(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url());

  // The verdict counts what is listed.
  await expect(
    page.getByRole("heading", {
      name: "Two routes are failing. Three could be faster.",
    }),
  ).toBeVisible();
  const items = page.getByTestId("fix-item");
  await expect(items.getByRole("heading")).toHaveText([
    "POST /orders fails 2.8% of the time",
    "GET /reports/archive fails every time",
    "POST /orders got slower",
    "api.stripe.com got slower",
    "GET /products/:id runs one query 6 times in one request",
  ]);
  await expect(items.nth(1)).toHaveAttribute("data-kind", "failing");
  await expect(items.nth(1)).toContainText(
    "The table archived_orders does not exist in the database. 26 of 26 requests failed.",
  );
  await expect(items.nth(1)).toContainText("42P01");
  await expect(items.nth(2)).toContainText(
    "The slowest 5% went from 412 ms to 680 ms.",
  );
  await expect(items.nth(4)).toContainText("One query could fetch them all.");
  await expect(
    items.nth(4).getByRole("link", { name: "Open a request" }),
  ).toHaveAttribute("href", new RegExp(`#/traces/${REPEATED_TRACE_ID}$`));
  // What to fix is on the first screen, without scrolling.
  await expect(items.nth(1)).toBeInViewport({ ratio: 1 });

  // What got better is one line that opens.
  const better = page.getByTestId("better");
  await expect(better).toContainText("1 thing got better");
  await expect(better.getByRole("link")).toBeHidden();
  await better.locator("summary").click();
  await expect(better.getByRole("link")).toHaveText(
    "GET /products/:id p95 133 ms → 96 ms",
  );

  // Charts: the figures in words, two lines and the grey one before, the release marker.
  await expect(page.getByTestId("card-throughput")).toContainText("19,260");
  await expect(page.getByTestId("card-throughput")).toContainText("1.9%");
  await expect(page.getByTestId("throughput-bar")).toHaveCount(15);
  const time = page.getByTestId("card-latency");
  await expect(time).toContainText("84 ms typical");
  await expect(time).toContainText("412 ms slowest 5%");
  await expect(time.getByTestId("delta")).toHaveText("+18%");
  await expect(time.getByTestId("delta")).toHaveAttribute("data-tone", "worse");
  for (const line of ["p50", "p95", "prev"])
    await expect(time.locator(`[data-line=${line}]`)).toHaveCount(1);
  await expect(page.getByTestId("release-label")).toContainText("v1.8.2");

  // Routes: slowest first, with the split where the backend sends one.
  const rows = page.getByTestId("overview-route");
  await expect(rows.getByRole("link")).toHaveText([
    "POST /orders",
    "GET /search",
    "GET /products/:id",
    "GET /reports/archive",
  ]);
  await expect(rows.first().getByTestId("delta")).toHaveText("+65%");
  await expect(rows.last()).toContainText("100%");

  expect(await violations(page)).toEqual([]);
  expect(problems).toEqual([]);

  // The button of the failing route leads to its errors.
  await items.nth(1).getByRole("link", { name: "See the error" }).click();
  await expect
    .poll(() => page.evaluate(() => location.hash))
    .toMatch(/^#\/errors\?view=all&route=%2Freports%2Farchive/);
  await expect(
    page.getByRole("button", { name: "Every event" }),
  ).toHaveAttribute("aria-pressed", "true");
});

for (const scheme of ["dark", "light"] as const) {
  for (const [name, width] of [
    ["", 1440],
    ["-phone", 390],
  ] as const) {
    test(`something to fix in ${scheme} mode at ${width} px reads well (screenshot)`, async ({
      page,
    }) => {
      needsFixing();
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: 900 });
      await page.goto(url());
      await expect(page.getByTestId("fix-item")).toHaveCount(5);
      await expect(page.getByTestId("overview-route")).toHaveCount(4);
      const [background, scroll, inner] = await page.evaluate(() => [
        getComputedStyle(document.body).backgroundColor,
        document.documentElement.scrollWidth,
        window.innerWidth,
      ]);
      // Dark and light really differ; the tokens switch with the scheme.
      expect(background).toBe(
        scheme === "dark" ? "oklch(0.175 0.024 262)" : "oklch(0.972 0.006 258)",
      );
      expect(scroll).toBeLessThanOrEqual(inner as number);
      await page.screenshot({
        path: `${SHOTS}/overview-${scheme}${name}.png`,
        fullPage: true,
      });
    });
  }
}

test("healthy: says so, lists nothing, keeps the charts", async ({ page }) => {
  mock.overview = (w) => healthy(w);
  mock.routeStats = null;
  mock.routeCompare = null;
  await page.goto(url());
  await expect(
    page.getByRole("heading", { name: "Nothing needs fixing" }),
  ).toBeVisible();
  await expect(page.getByTestId("fix-list")).toHaveCount(0);
  await expect(page.getByTestId("better")).toContainText("2 things got better");
  await expect(page.getByTestId("card-throughput")).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/overview-healthy.png` });
});

test("a deploy's label stays inside its chart, wherever the deploy was", async ({
  page,
}) => {
  const commit = "2fc8c44a25672cc25f52958ee6d774ac8308a977";
  for (const [width, version, shown] of [
    [1440, commit, "2fc8c44a2567 deployed"],
    [390, `10.24.13-preview.${commit}`, "10.24.13-preview."],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    for (const at of [0.02, 0.5, 0.69, 0.98]) {
      mock.overview = (w) => {
        const answer = degraded(w);
        const { fromUnixMs, toUnixMs } = answer.current;
        const firstSeenUnixMs = fromUnixMs + at * (toUnixMs - fromUnixMs);
        return { ...answer, releases: [{ version, firstSeenUnixMs }] };
      };
      await page.goto("about:blank");
      await page.goto(url());
      const label = page.getByTestId("release-label");
      await expect(label).toContainText(shown);
      const inner = await label.boundingBox();
      const outer = await page.getByTestId("latency-chart").boundingBox();
      if (!inner || !outer) throw new Error("not drawn");
      expect(inner.x).toBeGreaterThanOrEqual(outer.x - 1);
      expect(inner.x + inner.width).toBeLessThanOrEqual(
        outer.x + outer.width + 1,
      );
    }
    await page
      .getByTestId("card-latency")
      .screenshot({ path: `${SHOTS}/release-label-${width}.png` });
  }
});

test("a check that fails is said, and never reads as healthy", async ({
  page,
}) => {
  mock.overview = (w) => healthy(w);
  mock.routeStats = null;
  mock.routeCompare = null;
  await page.route("**/api/v1/errors/groups*", (route) =>
    route.fulfill({ status: 500, json: {} }),
  );
  await page.goto(url());
  await expect(page.getByTestId("overview-incomplete")).toBeVisible({
    timeout: 20_000,
  });
  await expect(
    page.getByRole("heading", { name: "Some checks could not run" }),
  ).toBeVisible();
  await expect(page.getByText("Nothing needs fixing")).toHaveCount(0);
});

test("a new window never shows the old window's verdict while it is checked", async ({
  page,
}) => {
  mock.overview = (w) => healthy(w);
  mock.routeStats = null;
  mock.routeCompare = null;
  await page.goto(url());
  const healthyVerdict = page.getByRole("heading", {
    name: "Nothing needs fixing",
  });
  await expect(healthyVerdict).toBeVisible();
  let answer = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route("**/api/v1/errors/groups?*windowMinutes=60*", async (r) => {
    await held;
    await r.continue();
  });
  await page.getByRole("button", { name: "60 min", exact: true }).click();
  await expect(page.getByTestId("overview-loading")).toBeVisible();
  await expect(healthyVerdict).toHaveCount(0);
  answer();
  await expect(healthyVerdict).toBeVisible();
});

test("no traffic: a friendly empty state, no cards", async ({ page }) => {
  // The default answer of the mock has no requests.
  await page.goto(url());
  await expect(page.getByTestId("overview-empty")).toContainText(
    "No requests in the last 15 min",
  );
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await expect(page.getByTestId("card-throughput")).toHaveCount(0);

  mock.overview = (w) => empty(w);
  await page.getByRole("button", { name: "60 min", exact: true }).click();
  await expect(page.getByTestId("overview-empty")).toContainText(
    "No requests in the last 60 min",
  );
});

test("previous window not kept: no changes are drawn, and the page says why", async ({
  page,
}) => {
  mock.overview = (w) => uncovered(w);
  await page.goto(url());
  await expect(page.getByTestId("page-header")).toContainText(
    "Comparisons start once the 15 min before are kept too",
  );
  await expect(page.getByTestId("overview-route").first()).toBeVisible();
  await expect(page.getByTestId("delta")).toHaveCount(0);
  await expect(
    page.getByTestId("latency-chart").locator("[data-line=prev]"),
  ).toHaveCount(0);
  await expect(page.getByRole("columnheader", { name: "Change" })).toHaveCount(
    0,
  );
});

test("the window toggle asks for 60 minutes and keeps it in the URL", async ({
  page,
}) => {
  mock.overview = (w) => degraded(w);
  await page.goto(url());
  const toggle = (minutes: number) =>
    page.getByRole("button", { name: `${minutes} min`, exact: true });
  await expect(toggle(15)).toHaveAttribute("aria-pressed", "true");
  await toggle(60).click();
  await expect(toggle(60)).toHaveAttribute("aria-pressed", "true");
  await expect(page).toHaveURL(/windowMinutes=60/);
  await expect
    .poll(() =>
      mock.requests.some(
        (r) => r.startsWith("overview?") && r.includes("windowMinutes=60"),
      ),
    )
    .toBe(true);
  await expect(page.getByTestId("throughput-bar")).toHaveCount(12);
  await expect(page.getByTestId("fix-list")).toBeVisible();
  // It is still the Overview, not a redirect to the request list.
  expect(await page.evaluate(() => location.hash)).toMatch(
    /^#\/\?windowMinutes=60/,
  );
});

test("an old deep link to the request list is redirected to /requests with its params", async ({
  page,
}) => {
  mock.push(60);
  const problems = watch(page);
  await page.goto(url("?status=error&minDurationMs=100"));
  await expect(requestRows(page).first()).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => location.hash))
    .toBe("#/requests?status=error&minDurationMs=100");
  await expect(page.getByLabel("Minimum duration (ms)")).toHaveValue("100");
  await expect
    .poll(() =>
      mock
        .traceRequests()
        .some(
          (q) =>
            q.get("status") === "error" && q.get("minDurationMs") === "100",
        ),
    )
    .toBe(true);
  // The back button does not return to the redirecting address.
  await page.goBack();
  expect(await page.evaluate(() => location.hash)).not.toBe(
    "#/?status=error&minDurationMs=100",
  );

  // Other request-list params, and a link made while the page is already open, are redirected too.
  await page.goto(url("?search=users"));
  await expect
    .poll(() => page.evaluate(() => location.hash))
    .toBe("#/requests?search=users");
  await page.evaluate(() => {
    location.hash = "#/?route=%2Forders&method=GET";
  });
  await expect
    .poll(() => page.evaluate(() => location.hash))
    .toBe("#/requests?route=%2Forders&method=GET");

  // The home page with only its own params stays the Overview.
  await page.goto(url("?windowMinutes=60"));
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  expect(await page.evaluate(() => location.hash)).toBe("#/?windowMinutes=60");
  expect(problems.filter((p) => !p.includes("HTTP"))).toEqual([]);
});

test("navigation: Overview is first and active at home, Requests is its own page", async ({
  page,
}) => {
  mock.push(5);
  mock.overview = (w) => degraded(w);
  await page.goto(url());
  const links = page
    .getByRole("navigation", { name: "Sections" })
    .getByRole("link");
  await expect(links.nth(0)).toHaveText("Overview");
  await expect(links.nth(1)).toHaveText("Requests");
  await expect(links.nth(0)).toHaveAttribute("aria-current", "page");
  await links.nth(1).click();
  await expect(requestRows(page).first()).toBeVisible();
  expect(await page.evaluate(() => location.hash)).toBe("#/requests");
  await expect(links.nth(1)).toHaveAttribute("aria-current", "page");
  await expect(links.nth(0)).not.toHaveAttribute("aria-current", "page");
  await links.nth(0).click();
  await expect(page.getByTestId("fix-list")).toBeVisible();
});

test("standalone: the service is sent and the SLO budget rings show", async ({
  page,
}) => {
  mock.mode = "standalone";
  mock.services = ["billing", "orders"];
  mock.overview = (w) => degraded(w);
  const slo = (id: string, name: string, remaining: number): Slo => ({
    id,
    name,
    service: "orders",
    environment: null,
    route: null,
    kind: "availability",
    latencyThresholdMs: null,
    objective: 0.999,
    windowDays: 30,
    createdAtUnixMs: 0,
    updatedAtUnixMs: 0,
    status: {
      totalRequests: 1000,
      goodRequests: 999,
      badRequests: 1,
      attainment: 0.999,
      errorBudget: {
        totalRequests: 1,
        remainingRequests: remaining,
        remainingFraction: remaining,
      },
      burnRate: { "1h": 0.5, "6h": 0.5 },
      breached: remaining < 0,
    },
  });
  mock.slos = [
    slo("1", "Checkout availability", 0.94),
    slo("2", "Search latency", 0.1),
    slo("3", "Login availability", -0.4),
  ];
  await page.goto(url("?service=orders"));
  await expect(page.getByTestId("fix-list")).toBeVisible();
  await expect
    .poll(() =>
      mock.requests.some(
        (r) => r.startsWith("overview?") && r.includes("service=orders"),
      ),
    )
    .toBe(true);
  const rings = page.getByTestId("slo-ring");
  await expect(rings).toHaveCount(3);
  await expect(rings.nth(0)).toHaveAttribute("data-state", "ok");
  await expect(rings.nth(1)).toHaveAttribute("data-state", "low");
  await expect(rings.nth(2)).toHaveAttribute("data-state", "spent");
  // An overspent budget shows the overspend, not a clamped 0%.
  await expect(rings.nth(2)).toContainText("\u221240%");
  await expect(rings.nth(2)).toContainText("over budget");
});
